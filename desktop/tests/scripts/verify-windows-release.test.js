"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const crypto = require("node:crypto");
const { WinPackager } = require("app-builder-lib");
const { Arch, serializeToYaml } = require("builder-util");
const { WindowsSignToolManager } = require("app-builder-lib/out/codeSign/windowsSignToolManager");
const { getAppUpdatePublishConfiguration } = require("app-builder-lib/out/publish/PublishManager");
const { createUpdateInfoTasks, writeUpdateInfoFiles } = require("app-builder-lib/out/publish/updateInfoBuilder");
const { buildBlockMap } = require("app-builder-lib/out/targets/blockmap/blockmap");
const { copyFiles, getFileMatchers } = require("app-builder-lib/out/fileMatcher");
const { doMergeConfigs, validateConfiguration } = require("app-builder-lib/out/util/config/config");
const { windowsUpdateMarker, verifyWindowsUpdateMarker } = require("../../scripts/release-identity");
const { deferResourceSigning, signPackagedRuntimes, projectExecutables } = require("../../scripts/windows-release-signing");
const { verifyWindowsRelease } = require("../../scripts/verify-windows-release");
const { desktopRoot } = require("../support/desktop");
const pkg = require("../../package.json");

function loadReleaseConfig(signed) {
  const file = require.resolve("../../release-build.config.cjs");
  const prior = process.env.MINICODE_CODE_SIGNING;
  try {
    process.env.MINICODE_CODE_SIGNING = signed ? "1" : "0";
    delete require.cache[file];
    return require(file);
  } finally {
    delete require.cache[file];
    if (prior === undefined) delete process.env.MINICODE_CODE_SIGNING;
    else process.env.MINICODE_CODE_SIGNING = prior;
  }
}

test("signed, unsigned and offline installers have independent validated update policies", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "policy-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const base = structuredClone(pkg.build);
  const signed = doMergeConfigs([loadReleaseConfig(true)]);
  const unsigned = doMergeConfigs([loadReleaseConfig(false)]);
  const offline = doMergeConfigs([require("../../unsigned-build.config.cjs")]);
  assert.deepEqual(pkg.build, base);
  assert.equal(signed.win.forceCodeSigning, true);
  assert.deepEqual(offline.publish, []);
  assert.deepEqual(unsigned.publish, signed.publish);
  for (const command of ["pack:dir", "dist:win", "dist:win:unsigned"]) {
    assert.match(pkg.scripts[command], /--publish never$/);
  }
  for (const [config, marker] of [[signed, null], [unsigned, "UNSIGNED_BUILD"], [offline, "UNSIGNED_TEST_BUILD"]]) {
    await validateConfiguration(config, { isEnabled: false });
    assert.equal(windowsUpdateMarker(config), marker);
    for (const platform of ["win", "mac"]) {
      const resources = path.join(root, "copied", marker || "signed", platform, "resources");
      fs.mkdirSync(resources, { recursive: true });
      const matchers = getFileMatchers(config, "extraResources", resources, {
        defaultSrc: desktopRoot, customBuildOptions: config[platform], macroExpander: x => x, globalOutDir: resources,
      }).filter(m => ["UNSIGNED_BUILD", "UNSIGNED_TEST_BUILD"].includes(path.basename(m.to)));
      await copyFiles(matchers);
      // Authenticode applies only to Windows. Manual installers must stay
      // offline on every target, even with a runtime feed override.
      const expected = platform === "win" || config === offline ? marker : null;
      assert.deepEqual(fs.readdirSync(resources), expected ? [expected] : [], platform);
      if (platform === "win") verifyWindowsUpdateMarker(resources, config);
    }
    if (marker) {
      const output = path.join(root, marker);
      assert.throws(() => verifyWindowsUpdateMarker(root, config), /packaged Windows update marker/);
      fs.writeFileSync(output, "wrong");
      assert.throws(() => verifyWindowsUpdateMarker(root, config), /packaged Windows update marker/);
      fs.copyFileSync(path.join(desktopRoot, "build", marker), output);
    }
    verifyWindowsUpdateMarker(root, config);
    const stale = path.join(root, marker === "UNSIGNED_BUILD" ? "UNSIGNED_TEST_BUILD" : "UNSIGNED_BUILD");
    fs.writeFileSync(stale, "stale");
    assert.throws(() => verifyWindowsUpdateMarker(root, config), /packaged Windows update marker/);
    fs.unlinkSync(stale);
    if (marker) fs.unlinkSync(path.join(root, marker));
  }
  assert.throws(() => windowsUpdateMarker({ ...signed, win: { ...signed.win, extraResources: unsigned.win.extraResources } }), /update marker/);
  assert.throws(() => windowsUpdateMarker({ ...unsigned, extraResources: offline.extraResources }), /update marker/);
  const leaked = unsigned.win.extraResources.find(resource => resource.to === "UNSIGNED_BUILD");
  assert.throws(() => windowsUpdateMarker({ ...signed, extraResources: [...signed.extraResources, leaked] }), /update marker/);
  assert.throws(() => windowsUpdateMarker({ ...signed, win: { ...signed.win, verifyUpdateCodeSignature: false } }), /Conflicting/);
});

test("builder copies exact resource inputs, signs only staged project helpers and records final bytes", async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "win-sign-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const resources = path.join(root, "win-unpacked/resources");
  const config = doMergeConfigs([loadReleaseConfig(true)]);
  const calls = [];
  const packager = new WinPackager({ config, metadata: pkg, projectDir: path.join(root, "desktop") });
  assert.equal(packager.forceCodeSigning, true);
  // Exercise the real signing filter, copy transformer and queue with no
  // certificate or operating system signer.
  packager._sign = async file => {
    calls.push(file);
    fs.appendFileSync(file, "simulated test transformation");
    return true;
  };
  const manifest = { inputs: {}, payload: {}, source_sha256: "source" };
  const hash = bytes => crypto.createHash("sha256").update(bytes).digest("hex");
  const mappings = [...config.extraResources, ...config.win.extraResources];
  function add(relative, bytes) {
    const mapping = mappings.find(m => relative.startsWith(m.to + "/"));
    const file = path.resolve(root, "desktop", mapping.from, relative.slice(mapping.to.length + 1));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, bytes);
    manifest.inputs[path.relative(root, file)] = manifest.payload["resources/" + relative] = hash(bytes);
  }
  const receipts = {};
  for (const name of projectExecutables) {
    add(name, name);
    const receipt = path.posix.dirname(name) + "/runtime.json";
    (receipts[receipt] ??= { files: {}, protocol: 1 }).files[path.basename(name)] = hash(name);
  }
  for (const [file, receipt] of Object.entries(receipts)) add(file, JSON.stringify(receipt));
  add("github-runtime/bin/gh.exe", "third-party");
  const matchers = getFileMatchers(config, "extraResources", resources, {
    defaultSrc: path.join(root, "desktop"), customBuildOptions: config.win, macroExpander: x => x, globalOutDir: resources,
  }).filter(m => fs.existsSync(m.from));
  const transform = packager.createTransformerForExtraFiles({ appOutDir: path.dirname(resources) });
  assert.ok(transform(path.join(root, "desktop/windows-sandbox-runtime/codex.exe")));
  deferResourceSigning(packager, root, manifest.inputs);
  assert.ok(packager.shouldSignFile(path.join(root, "win-unpacked/MiniCode.exe")));
  await copyFiles(matchers, transform);
  assert.deepEqual(calls, []);
  const identity = path.join(resources, "release-identity.json");
  fs.writeFileSync(identity, JSON.stringify(manifest));
  const binary = path.join(resources, projectExecutables[0]);
  fs.appendFileSync(binary, "unexpected");
  await assert.rejects(signPackagedRuntimes(packager, resources, manifest), /Changed release file/);
  fs.writeFileSync(binary, projectExecutables[0]);
  const shared = path.join(root, "shared.exe");
  fs.linkSync(binary, shared);
  await assert.rejects(signPackagedRuntimes(packager, resources, manifest), /linked release file/);
  fs.unlinkSync(shared);
  await assert.rejects(signPackagedRuntimes({ signIf: async () => false }, resources, manifest), /signature missing/);
  await assert.rejects(signPackagedRuntimes({ signIf: async () => true }, resources, manifest), /unchanged/);
  const final = await signPackagedRuntimes(packager, resources, manifest);
  assert.equal(calls.length, 5);
  assert.deepEqual(calls, projectExecutables.map(file => path.join(resources, file)));
  assert.deepEqual(JSON.parse(fs.readFileSync(identity)), { ...manifest, payload: final });
  for (const [key, digest] of Object.entries(final)) {
    assert.equal(hash(fs.readFileSync(path.join(root, "win-unpacked", key))), digest);
  }
  for (const [file, digest] of Object.entries(manifest.inputs)) {
    assert.equal(hash(fs.readFileSync(path.join(root, file))), digest);
  }
  for (const file of projectExecutables) {
    const receipt = JSON.parse(fs.readFileSync(path.join(resources, path.dirname(file), "runtime.json")));
    assert.equal(receipt.protocol, 1);
    assert.equal(receipt.files[path.basename(file)], final["resources/" + file]);
  }
  assert.equal(final["resources/github-runtime/bin/gh.exe"], hash("third-party"));
});

test("release verification consumes builder metadata, detects mismatches and cleans up on failure", async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "update-bundle-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const resources = path.join(root, "win-unpacked", "resources");
  fs.mkdirSync(resources, { recursive: true });
  fs.writeFileSync(path.join(root, "win-unpacked", pkg.build.productName + ".exe"), "application fixture");
  for (const file of projectExecutables) {
    fs.mkdirSync(path.dirname(path.join(resources, file)), { recursive: true });
    fs.writeFileSync(path.join(resources, file), "helper fixture");
  }
  const feed = "https://updates.example.com/minicode";
  for (const signed of [true, false]) {
    const config = doMergeConfigs([loadReleaseConfig(signed)]);
    config.publish[0].url = feed;
    const packager = new WinPackager({ config, metadata: pkg, projectDir: root });
    packager.info.appInfo = packager.appInfo;
    // Resolve the configured publisher without initializing a certificate store.
    packager.signingManager = { value: Promise.resolve(new WindowsSignToolManager(packager)) };
    packager.getResource = async () => null;
    const update = await getAppUpdatePublishConfiguration(packager, null, Arch.x64, false);
    const updatePath = path.join(resources, "app-update.yml");
    fs.writeFileSync(updatePath, serializeToYaml(update));
    if (!signed) fs.copyFileSync(path.join(desktopRoot, "build/UNSIGNED_BUILD"), path.join(resources, "UNSIGNED_BUILD"));
    const file = path.join(root, packager.expandArtifactNamePattern(config.nsis, "exe", Arch.x64));
    const body = Buffer.alloc(128 * 1024, signed ? 1 : 2);
    fs.writeFileSync(file, body);
    const map = file + ".blockmap";
    const updateInfo = await buildBlockMap(file, "gzip", map);
    const event = { file, updateInfo, target: { outDir: root }, arch: Arch.x64, packager };
    const tasks = await createUpdateInfoTasks(event, config.publish);
    await writeUpdateInfoFiles(tasks, { emitArtifactCreated: async () => {} });
    const latest = path.join(root, "latest.yml");
    fs.writeFileSync(path.join(root, "builder-debug.yml"), "internal: true");
    const verify = () => verifyWindowsRelease(root, config, feed);
    const result = await verify();
    assert.deepEqual(result.artifacts, [file, latest, map]);
    assert.equal(result.publisher, signed ? pkg.build.win.signtoolOptions.publisherName : null);
    assert.equal(result.binaries.length, 7);
    fs.writeFileSync(path.join(root, "stale.exe"), "other build");
    await assert.rejects(verify(), /one Windows installer/);
    fs.unlinkSync(path.join(root, "stale.exe"));
    await assert.rejects(verifyWindowsRelease(root, config, "https://wrong.example.com"), /feed/);
    fs.writeFileSync(updatePath, serializeToYaml({ ...update, publisherName: "Other Publisher" }));
    await assert.rejects(verify(), /publisher/);
    fs.writeFileSync(updatePath, serializeToYaml(update));
    const original = fs.readFileSync(latest, "utf8");
    fs.writeFileSync(latest, original.replace(pkg.version, "wrong"));
    await assert.rejects(verify(), /version/);
    fs.writeFileSync(latest, original);
    fs.writeFileSync(file, Buffer.alloc(body.length, 3));
    await assert.rejects(verify(), /SHA-512/);
    fs.writeFileSync(file, body);
    fs.appendFileSync(map, "stale blockmap");
    await assert.rejects(verify(), /blockmap/);
    assert.deepEqual(fs.readdirSync(root).filter(name => name.startsWith(".verify-")), []);
  }
});
