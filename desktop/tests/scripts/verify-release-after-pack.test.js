"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { WinPackager } = require("app-builder-lib");
const { MacTargetHelper } = require("app-builder-lib/out/mac/MacTargetHelper");
const { FileMatcher, copyFiles, getFileMatchers, getMainFileMatchers, getNodeModuleFileMatcher } = require("app-builder-lib/out/fileMatcher");
const { NodeModuleCopyHelper } = require("app-builder-lib/out/util/NodeModuleCopyHelper");
const { excludeLocalAppDependencies, verifyAppDependencies, verifyMacWorkbenchBuildPaths } = require("../../scripts/release-identity");
const { doMergeConfigs } = require("app-builder-lib/out/util/config/config");
const { preparePackagedMacPty, verifyPackagedMacPty } = require("../../scripts/verify-release-after-pack");
const { prepareWindowsCodeMode, verifyCodeModeRuntime } = require("../../scripts/prepare-code-mode-runtime");
const { isWindowsOnlyResource } = require("../../scripts/verify-release-before-pack");
const { resolveSwiftCompiler } = require("../../scripts/compile-swift-helper");
const { makeMacIcon, prepareMacIcon, verifyPackagedMacIcon } = require("../../scripts/prepare-mac-icon");
const reference = require("../../source-app-server-runtime.json");
const { build } = require("../../package.json");
const { desktopRoot } = require("../support/desktop");

function releaseInventory(root, extraResources) {
  const scripts = path.join(root, "scripts");
  fs.mkdirSync(scripts, { recursive: true });
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ build: { files: [], extraResources } }));
  fs.writeFileSync(path.join(root, "package-lock.json"), "{}");
  const script = path.join(desktopRoot, "scripts", "release-identity.js");
  const box = { exports: {} };
  require("node:vm").runInNewContext(fs.readFileSync(script, "utf8"), {
    module: box, __dirname: scripts, process, Buffer, require: require("node:module").createRequire(script),
  });
  return box.exports;
}

test("macOS workbench releases reject local native build paths without rewriting or logging them", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "workbench-paths-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const release = { targets: [{ name: "dmg" }] };
  const local = { targets: [] };
  const signed = { ...local, packager: { forceCodeSigning: true } };
  const reject = error => /without local build paths/.test(error.message) && !error.message.includes("private-builder");
  for (const [name, prefix, suffix] of [
    ["extensions/git/node_modules/fs-copyfile/build/Release/vscode_fs.node", "/Users", "src/"],
    ["node_modules/node-pty/build/Release/spawn-helper", "/Volumes", "build/Release/helper.o"],
    ["node_modules/native-watchdog/build/Release/watchdog.node", "/private/var/folders", "src/"],
  ]) {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const bytes = Buffer.from("symbols\0" + prefix + "/private-builder/vendor/vscode/node_modules/.pnpm/pkg/" + suffix + "\0");
    fs.writeFileSync(file, bytes);
    assert.doesNotThrow(() => verifyMacWorkbenchBuildPaths(root, local));
    for (const context of [release, signed, undefined]) {
      assert.throws(() => verifyMacWorkbenchBuildPaths(root, context), reject);
    }
    assert.deepEqual(fs.readFileSync(file), bytes);
    fs.writeFileSync(file, "node_modules/relative/file.o\0/Users/Shared/\0/Volumes/Data\0/src/node_modules/example/");
    assert.doesNotThrow(() => verifyMacWorkbenchBuildPaths(root, release));
  }
});

test("release receipts reject changes to each Vite desktop renderer entry during compilation", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "release-entry-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const desktop = path.join(root, "desktop");
  const frontend = path.join(root, "frontend");
  const identity = releaseInventory(desktop, []);
  for (const directory of ["src", "public", ".tmp/desktop-release"]) {
    fs.mkdirSync(path.join(frontend, directory), { recursive: true });
  }
  const entries = ["index.html", "dictation-setup.html", "mini-quick-chat.html", "browser-comment-editor.html"];
  for (const name of [...entries, "package.json", "package-lock.json", "vite.config.ts", "postcss.config.js",
    "tailwind.config.js", "tsconfig.json", "unrelated.html"]) {
    fs.writeFileSync(path.join(frontend, name), name);
  }
  identity.recordFrontend("frontend-before");
  for (const name of entries) {
    const file = path.join(frontend, name);
    fs.appendFileSync(file, "<!-- changed -->");
    assert.throws(() => identity.recordFrontend("frontend-after"), /Frontend source differs/);
    fs.writeFileSync(file, name);
  }
  const receipt = JSON.parse(fs.readFileSync(path.join(desktop, ".tmp", "frontend-build-identity.json"), "utf8"));
  assert.equal(receipt.source["frontend/unrelated.html"], undefined);
  assert.equal(receipt.output, undefined);
});

test("desktop release identity and packaging exclude stale renderer leftovers and the manifest list itself", async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "release-renderer-list-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const desktop = path.join(root, "desktop");
  const frontend = path.join(root, "frontend");
  const releaseDir = path.join(frontend, ".tmp", "desktop-release");
  const out = path.join(root, "resources");
  const frontendResource = { from: "../frontend/.tmp/desktop-release", to: "frontend/dist" };
  const identity = releaseInventory(desktop, [frontendResource]);
  fs.mkdirSync(path.join(desktop, "native"));
  for (const directory of ["src", "public", ".tmp/desktop-release"]) {
    fs.mkdirSync(path.join(frontend, directory), { recursive: true });
  }
  const entries = ["index.html", "dictation-setup.html", "mini-quick-chat.html", "browser-comment-editor.html"];
  for (const name of [...entries, "package.json", "package-lock.json", "vite.config.ts", "postcss.config.js",
    "tailwind.config.js", "tsconfig.json"]) {
    fs.writeFileSync(path.join(frontend, name), name);
  }
  const publicFiles = ["favicon.svg", "locales/en.json"];
  for (const name of publicFiles) {
    for (const base of [path.join(frontend, "public"), releaseDir]) {
      const file = path.join(base, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, "public:" + name);
    }
  }
  const emitted = [...entries, "assets/current.js", "assets/chunk[with](meta)*?.js"];
  for (const name of emitted) {
    const file = path.join(releaseDir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "emitted:" + name);
  }
  const stale = ["assets/stale-old.js", "stale-old.html", "stale-dir/old.js"];
  for (const name of stale) {
    const file = path.join(releaseDir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "stale:" + name);
  }
  const listPath = path.join(releaseDir, ".minicode-renderer-files.json");
  const writeList = items => fs.writeFileSync(listPath, JSON.stringify([...items].sort()));
  identity.recordFrontend("frontend-before");
  writeList(emitted);
  identity.recordFrontend("frontend-after");
  const receipt = JSON.parse(fs.readFileSync(path.join(desktop, ".tmp", "frontend-build-identity.json"), "utf8"));
  const expectedRel = [...emitted, ...publicFiles].sort();
  const expectedOutputKeys = expectedRel.map(name => "frontend/.tmp/desktop-release/" + name).sort();
  assert.deepEqual(Object.keys(receipt.output).sort(), expectedOutputKeys);
  const { payload } = identity.packageInputs("darwin", undefined, receipt.output);
  assert.deepEqual(Object.keys(payload).sort(), expectedRel.map(name => "resources/frontend/dist/" + name).sort());

  const config = doMergeConfigs([{ extraResources: [structuredClone(frontendResource)] }]);
  identity.excludeLocalResources(config.extraResources, receipt.output);
  await copyFiles(getFileMatchers(config, "extraResources", out, {
    defaultSrc: desktop, customBuildOptions: {}, macroExpander: x => x, globalOutDir: path.join(root, "release"),
  }));
  const copied = fs.readdirSync(out, { recursive: true }).filter(name => fs.statSync(path.join(out, name)).isFile());
  assert.deepEqual(copied.map(name => name.replaceAll("\\", "/")).sort(), expectedRel.map(name => "frontend/dist/" + name).sort());
  for (const name of [...stale, ".minicode-renderer-files.json"]) {
    assert.equal(fs.existsSync(path.join(out, "frontend/dist", name)), false);
  }

  // Listing the manifest itself must be rejected.
  writeList([...emitted, ".minicode-renderer-files.json"]);
  assert.throws(() => identity.recordFrontend("frontend-after"), /Invalid desktop renderer output set/);
  // Missing a declared entry HTML must be rejected.
  writeList(emitted.filter(name => name !== "mini-quick-chat.html"));
  assert.throws(() => identity.recordFrontend("frontend-after"), /Missing desktop renderer entry/);
  // Restoring a valid list but deleting a public/ copy must be rejected.
  writeList(emitted);
  fs.unlinkSync(path.join(releaseDir, "locales/en.json"));
  assert.throws(() => identity.recordFrontend("frontend-after"), /Invalid desktop renderer output set/);
  if (process.platform !== "win32") {
    const externalList = path.join(root, "external-list.json");
    fs.writeFileSync(externalList, JSON.stringify([...emitted].sort()));
    fs.unlinkSync(listPath);
    fs.symlinkSync(externalList, listPath);
    assert.throws(() => identity.recordFrontend("frontend-after"), /Invalid desktop renderer file list/);
  }

  // excludeLocalResources validates resource source, non-empty output, and safe relative paths.
  assert.throws(() => identity.excludeLocalResources([structuredClone(frontendResource)], {}), /Unexpected desktop renderer resource/);
  assert.throws(() => identity.excludeLocalResources([{ from: "../other", to: "frontend/dist" }], receipt.output), /Unexpected desktop renderer resource/);
  for (const badPath of [
    "other/index.html",
    "frontend/.tmp/desktop-release/../index.html",
    "frontend/.tmp/desktop-release/assets\\bad.js",
    "frontend/.tmp/desktop-release/!negated.js",
    "frontend/.tmp/desktop-release/#comment.js",
    "frontend/.tmp/desktop-release/assets/{a,b}.js",
    "frontend/.tmp/desktop-release/assets/a:b.js",
    "frontend/.tmp/desktop-release/./index.html",
  ]) {
    assert.throws(() => identity.excludeLocalResources([structuredClone(frontendResource)], { [badPath]: "0".repeat(64) }), /Invalid desktop renderer output path/);
  }
});

test("release receipts bind the full ordered build environment without disclosing its keys or paths", () => {
  const { buildEnvironment, equal } = require("../../scripts/release-identity");
  const env = {
    VITE_CACHE_DIR: path.join(os.tmpdir(), "build-cache"), VITE_UNUSED_SENTINEL: "build-only",
    NODE_ENV: "production", VITEST: "", MINICODE_API_BASE_URL: "https://api.example.test",
    MINICODE_WS_BASE_URL: "wss://events.example.test",
  };
  const receipt = buildEnvironment(env);
  assert.deepEqual(Object.keys(receipt), ["sha256"]);
  assert.match(receipt.sha256, /^[0-9a-f]{64}$/);
  const reordered = Object.fromEntries(Object.entries(env).reverse());
  assert.deepEqual(buildEnvironment({ ...reordered, UNRELATED: "anything" }), receipt);
  const rejects = next => assert.throws(() => equal(buildEnvironment(next), receipt, "Frontend build environment"),
    /Frontend build environment differs/);
  for (const name of Object.keys(env)) {
    rejects({ ...env, [name]: env[name] + "changed" });
    const { [name]: value, ...rest } = env;
    rejects(rest);
    rejects({ ...rest, VITE_RENAMED: value });
  }
  rejects({ ...env, VITE_ADDED: "" });
});

test("each package inventory rechecks changed bytes beyond the first read buffer", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "identity-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const native = path.join(root, "native");
  fs.mkdirSync(native);
  const resource = { from: "native", to: "bin", filter: ["**/*", "!*.tmp"] };
  const identity = releaseInventory(root, [resource]);
  fs.writeFileSync(path.join(native, ".empty"), "");
  fs.writeFileSync(path.join(native, "ignore.tmp"), "ignored");
  const binary = Buffer.alloc(1024 * 1024 + 1);
  for (const last of [0, 1]) {
    binary[binary.length - 1] = last;
    fs.writeFileSync(path.join(native, "host"), binary);
    const { inputs, payload } = identity.packageInputs();
    const digest = require("node:crypto").createHash("sha256").update(binary).digest("hex");
    assert.deepEqual(Object.keys(payload).sort(), ["resources/bin/.empty", "resources/bin/host"]);
    assert.equal(payload["resources/bin/.empty"], require("node:crypto").createHash("sha256").digest("hex"));
    assert.equal(payload["resources/bin/host"], digest);
    assert.equal(Object.entries(inputs).find(([name]) => name.endsWith("/native/host"))[1], digest);
  }
});

test("electron-builder and the release receipt omit local credentials and retain production resources", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "resource-filter-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const desktop = path.join(root, "desktop");
  const out = path.join(root, "resources");
  const keep = {
    backend: ["plugins/bundled/.minicode-plugin/marketplace.json", "plugins/bundled/test/.mcp.json",
      "mcp/resources/aarch64-apple-darwin/cua-macos", "official_agents/node/node_modules/sdk/index.js"],
    skills: ["helper/agents/openai.yaml"],
    "bundled-skills": ["hatch-pet/LICENSE.txt", "hatch-pet/SKILL.md"],
    "frontend/dist": ["index.html", "assets/app.js"],
    "github-runtime": ["bin/gh.exe"],
    "language-services": ["clangd/bin/clangd.exe"],
    "language-services/node_modules": ["typescript/lib/typescript.js"],
    "python-runtime": ["python.exe", "Lib/site-packages/certifi/cacert.pem"],
    "vscode-workbench": ["extensions/debug-auto-launch/.vscode/launch.json"],
    // electron-builder skips node_modules at the root of each copy source.
    "vscode-workbench/node_modules": ["@vscode/vsce-sign/package.json", "@vscode/vsce-sign/bin/vsce-sign.exe", "@vscode/vsce-sign/LICENSE.txt"],
  };
  const common = build.extraResources.filter(r => Object.hasOwn(keep, r.to));
  const win = build.win.extraResources.filter(r => Object.hasOwn(keep, r.to));
  const resources = [...common, ...win];
  const identity = releaseInventory(desktop, resources);
  const config = doMergeConfigs([{ extraResources: structuredClone(common), win: { extraResources: structuredClone(win) } }]);
  identity.excludeLocalResources(config.extraResources);
  identity.excludeLocalResources(config.win.extraResources);
  const privateFiles = [".env.local", "nested/.ENV", "agent/.codex/auth.json", ".minicode/state.db", ".git/config",
    "draft/config.local.toml", "nested/.npmrc", "id_ed25519", "signing/cert.PFX", "private.PEM", "user.sqlite-wal"];
  for (const { from, to } of resources) {
    for (const name of [...keep[to], ...privateFiles]) {
      const file = path.resolve(desktop, from, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, name);
    }
  }
  const { inputs, payload } = identity.packageInputs();
  const expected = Object.entries(keep).flatMap(([dir, files]) => files.map(file => dir + "/" + file)).sort();
  assert.deepEqual(Object.keys(payload).map(name => name.slice("resources/".length)).sort(), expected);
  assert.equal(Object.keys(inputs).length, expected.length + 2);
  await copyFiles(getFileMatchers(config, "extraResources", out, {
    defaultSrc: desktop, customBuildOptions: config.win, macroExpander: x => x, globalOutDir: path.join(root, "release"),
  }));
  const copied = fs.readdirSync(out, { recursive: true }).filter(name => fs.statSync(path.join(out, name)).isFile());
  assert.deepEqual(copied.map(name => name.replaceAll("\\", "/")).sort(), expected);
  for (const name of expected) {
    const hash = require("node:crypto").createHash("sha256").update(fs.readFileSync(path.join(out, name))).digest("hex");
    assert.equal(payload["resources/" + name], hash);
  }
});

test("Swift helper builds use default discovery or explicit SDK and module cache paths", t => {
  const cache = fs.mkdtempSync(path.join(os.tmpdir(), "swift modules-"));
  t.after(() => fs.rmSync(cache, { recursive: true, force: true }));
  assert.deepEqual(resolveSwiftCompiler({}), { command: "/usr/bin/xcrun", args: ["swiftc"] });
  const env = { MINICODE_SWIFTC: process.execPath, SDKROOT: desktopRoot, SWIFT_MODULECACHE_PATH: cache };
  const { command, args } = resolveSwiftCompiler(env);
  assert.equal(command, process.execPath);
  assert.deepEqual(args, ["-tools-directory", path.dirname(command), "-sdk", desktopRoot,
    "-module-cache-path", cache, "-clang-scanner-module-cache-path", cache, "-sdk-module-cache-path", cache]);
  for (const name of Object.keys(env)) {
    for (const invalid of ["", "relative", path.join(cache, "missing")]) {
      assert.throws(() => resolveSwiftCompiler({ ...env, [name]: invalid }), new RegExp(name));
    }
  }
});

test("macOS packages do not require or copy the Windows Python and GitHub CLI distributions", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "platform-resources-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const config = doMergeConfigs([structuredClone(build)]);
  const desktop = path.join(root, "desktop");
  const output = path.join(root, "resources");
  const names = ["github-runtime", "python-runtime"];
  const selected = platform => getFileMatchers(config, "extraResources", output, {
    defaultSrc: desktop, customBuildOptions: config[platform], macroExpander: x => x, globalOutDir: output,
  }).map(item => path.basename(item.to)).filter(name => names.includes(name)).sort();
  assert.deepEqual(selected("win"), names);
  assert.deepEqual(selected("mac"), []);
  const identity = releaseInventory(desktop, build.extraResources.filter(r => names.includes(r.to)));
  fs.mkdirSync(path.join(desktop, "native"));
  assert.deepEqual(Object.keys(identity.packageInputs("darwin").payload), []);
});

test("release inventory rejects aliases of excluded or external files", { skip: process.platform === "win32" }, t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "resource-link-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const desktop = path.join(root, "desktop");
  const identity = releaseInventory(desktop, [{ from: "../skills", to: "skills" }]);
  const source = path.join(root, "skills");
  fs.mkdirSync(source);
  for (const target of [".env.local", "../local.txt"]) {
    fs.writeFileSync(path.join(source, target), "fixture");
    const alias = path.join(source, "public.txt");
    fs.symlinkSync(target, alias);
    assert.throws(() => identity.packageInputs(), /links outside its selected files/);
    fs.unlinkSync(alias);
  }
});

test("the release packages only its own verified native app-server files and platform helpers", () => {
  const mac = [...build.extraResources, ...build.mac.extraResources];
  const win = [...build.extraResources, ...build.win.extraResources];
  assert.equal(mac.some(isWindowsOnlyResource), false);
  assert.ok(win.some(r => r.to === "windows-sandbox/setup-desktop-user-sandbox.ps1"));
  assert.deepEqual(win.find(r => r.to === "windows-sandbox").filter.filter(f => f.endsWith(".exe")).sort(),
    ["codex-command-runner.exe", "codex-windows-sandbox-setup.exe", "codex.exe"]);
  for (const [resources, target] of [[mac, "aarch64-apple-darwin"], [win, "x86_64-pc-windows-msvc"]]) {
    const runtime = resources.filter(r => r.to === "native-app-server-runtime");
    assert.equal(runtime.length, 1);
    const pin = reference.targets[target];
    const paths = [pin.binary, pin.packageManifest, "runtime.json",
      ...Object.keys(pin.bundleFiles ?? {}).map(name => `${pin.bundle}/${name}`)];
    assert.deepEqual([...runtime[0].filter].sort(), paths.map(name => `${target}/${name}`).sort());
  }
});

test("the upstream CLI and V1 host keep their pinned bytes when electron-builder signs MiniCode", async () => {
  const mac = new MacTargetHelper({ config: {}, resourceList: [], platformSpecificBuildOptions: build.mac });
  const app = "/output/MiniCode.app";
  const options = await mac.buildSignOptions(app, null, "distribution", false, build.mac, null, 3);
  const resources = app + "/Contents/Resources";
  const bundle = resources + "/native-app-server-runtime/aarch64-apple-darwin/CodexCLI.app";
  assert.equal(options.ignore(bundle), true);
  assert.equal(options.ignore(bundle + "/Contents/MacOS/codex"), true);
  assert.equal(options.ignore(bundle + ".other"), false);
  const codeHost = resources + "/backend/agent/code_mode_resources/aarch64-apple-darwin/codex-code-mode-host";
  assert.equal(options.ignore(codeHost), true);
  assert.equal(options.ignore(codeHost + ".other"), false);
  assert.equal(options.ignore(app), false);
  assert.equal(options.ignore(resources + "/app.asar.unpacked/node_modules/node-pty/build/Release/spawn-helper"), false);

  const win = { platformSpecificBuildOptions: build.win, shouldSignFile: WinPackager.prototype.shouldSignFile };
  const transform = WinPackager.prototype.createTransformerForExtraFiles.call(win, { appOutDir: "/output" });
  const binary = "/desktop/native-app-server-runtime/x86_64-pc-windows-msvc/bin/codex.exe";
  assert.equal(transform(binary), null);
  assert.equal(transform("D:" + binary.replaceAll("/", "\\")), null);
  assert.ok(transform("/desktop/windows-sandbox-runtime/codex.exe"));
  assert.ok(win.shouldSignFile("/output/MiniCode.exe"));
  assert.ok(win.shouldSignFile("/output/MiniCode-setup.exe"));
});

test("packaging selects the native backend resources for one target and keeps their license files", () => {
  const base = build.extraResources.find(r => r.to === "backend");
  for (const [platform, target] of [["mac", "aarch64-apple-darwin"], ["win", "x86_64-pc-windows-msvc"]]) {
    for (const dir of ["agent/code_mode_resources", "network/resources", "permissions/resources/execpolicy"]) {
      assert.ok(base.filter.includes("!" + dir + "/**"));
      const selected = build[platform].extraResources.filter(r => r.to.startsWith("backend/" + dir + "/"));
      assert.deepEqual(selected.map(r => r.to), ["backend/" + dir + "/" + target]);
      for (const name of ["LICENSE.openai-codex", "NOTICE.openai-codex", "runtime.json"]) {
        assert.ok(selected[0].filter.includes(name));
      }
    }
  }
  const source = path.resolve(desktopRoot, "../backend/agent/code_mode_resources/aarch64-apple-darwin");
  assert.equal(verifyCodeModeRuntime(source, "aarch64-apple-darwin"), path.join(source, "codex-code-mode-host"));
  assert.throws(() => verifyCodeModeRuntime(source, "x86_64-pc-windows-msvc"), /receipt/);
});

test("an unverified Windows Code Mode archive is rejected before extraction and leaves no staging files", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mode-input-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const archive = path.join(root, "bad.tgz");
  fs.writeFileSync(archive, "different package");
  assert.throws(() => prepareWindowsCodeMode({ root, archive }), /archive identity mismatch/);
  assert.deepEqual(fs.readdirSync(root), ["bad.tgz"]);
});

test("the afterSign hook requires the packaged CLI receipt and refuses a different payload", async t => {
  const appOutDir = fs.mkdtempSync(path.join(os.tmpdir(), "postsign-"));
  t.after(() => fs.rmSync(appOutDir, { recursive: true, force: true }));
  const afterSign = require(path.join(desktopRoot, build.afterSign));
  const ctx = { appOutDir, electronPlatformName: "win32", arch: "x64" };
  const target = "x86_64-pc-windows-msvc";
  const dir = path.join(appOutDir, "resources", "native-app-server-runtime", target);
  await assert.rejects(afterSign(ctx), /runtime\.json/);
  const pin = reference.targets[target];
  fs.mkdirSync(path.dirname(path.join(dir, pin.binary)), { recursive: true });
  fs.writeFileSync(path.join(dir, "runtime.json"), JSON.stringify({
    identity: "codex-app-server", target, binary: pin.binary, sha256: pin.sha256,
    version: reference.version, sourceGitRevision: reference.sourceGitRevision, referenceBuild: pin.referenceBuild,
  }));
  fs.writeFileSync(path.join(dir, pin.binary), "unexpected replacement");
  await assert.rejects(afterSign(ctx), /runtime identity mismatch/);
});

test("ASAR dependency collection omits local data but preserves licenses, templates, and runtime configuration", async t => {
  const asar = require("@electron/asar");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "app-deps-"));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  const name = "@test/fixture";
  const modulePath = path.join("node_modules", name);
  const app = path.join(root, "app"), source = path.join(app, modulePath);
  const kept = ["LICENSE", "NOTICE.md", "data/cacert.pem", "lib/index.js", "package.json",
    "templates/config.json", "templates/auth.schema.json", "templates/prompt.md"];
  const local = [".env", "sub/.ENV.development", ".npmrc", ".ssh/id_rsa", "state.db", "cache.sqlite-wal",
    "user/auth.json", "Credentials.JSON", "config.local.toml", "cert.key", "secret.pem"];
  for (const file of [...kept, ...local]) {
    const target = path.join(source, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, file.endsWith(".json") ? "{}" : "fixture");
  }
  const raw = path.join(root, "raw.asar");
  await asar.createPackage(app, raw);
  assert.throws(() => verifyAppDependencies(raw), /packaged dependency contains local data/);
  for (const platform of ["darwin", "win32"]) {
    const out = path.join(root, platform), dest = path.join(out, modulePath);
    const config = doMergeConfigs([structuredClone(build)]);
    const info = { config, debugLogger: { isEnabled: false }, appInfo: { type: "commonjs" }, getWorkspaceRoot: async () => app };
    excludeLocalAppDependencies(config);
    const options = platform === "darwin" ? config.mac : config.win;
    const expand = s => s.replaceAll("${platform}", platform).replaceAll("${arch}", platform === "darwin" ? "arm64" : "x64");
    const patterns = getNodeModuleFileMatcher(app, out, expand, options, info).patterns;
    const copier = new NodeModuleCopyHelper(new FileMatcher(source, dest, expand, patterns), info);
    const files = await copier.collectNodeModules({ dir: source, name }, [], modulePath);
    assert.deepEqual(files.map(file => path.relative(source, file).replaceAll("\\", "/")).sort(), [...kept].sort());
    for (const file of files) {
      const target = path.join(dest, path.relative(source, file));
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(file, target);
    }
    await asar.createPackage(out, out + ".asar");
    verifyAppDependencies(out + ".asar");
  }
});

test("electron-builder keeps the active PTY binary and helper without broadening the application file list", () => {
  const config = doMergeConfigs([structuredClone(build)]);
  excludeLocalAppDependencies(config);
  const info = { projectDir: desktopRoot, buildResourcesDir: "build", config, debugLogger: { isEnabled: false } };
  const out = path.join(desktopRoot, "release");
  const stat = { isDirectory: () => false };
  for (const [platform, arch, options] of [["darwin", "arm64", config.mac], ["win32", "x64", config.win]]) {
    const expand = s => s.replaceAll("${platform}", platform).replaceAll("${arch}", arch);
    const filter = getNodeModuleFileMatcher(desktopRoot, out, expand, options, info).createFilter();
    const includes = file => filter(path.join(desktopRoot, "node_modules/node-pty/prebuilds", file), stat);
    assert.equal(includes(`${platform}-${arch}/pty.node`), true);
    assert.equal(includes("darwin-arm64/spawn-helper"), platform === "darwin");
    assert.equal(includes("win32-x64/conpty.node"), platform === "win32");
    assert.equal(includes("win32-arm64/conpty.node"), false);
    if (platform === "win32") {
      for (const binary of ["conpty.dll", "OpenConsole.exe"]) {
        assert.equal(filter(path.join(desktopRoot, "node_modules/node-pty/third_party/conpty/v/win10-x64", binary), stat), true);
      }
    }
    assert.equal(filter(path.join(desktopRoot, "node_modules/node-pty/.env.local"), stat), false);
    const matchers = getMainFileMatchers(desktopRoot, out, expand, options, { info }, out, false);
    const packaged = file => matchers.some(m => m.createFilter()(path.join(desktopRoot, file), stat));
    assert.equal(packaged("main.js"), true);
    assert.equal(packaged("build/icon.ico"), true);
    assert.equal(packaged("tests/shell/utils.test.js"), false);
    assert.equal(packaged(".env"), false);
    assert.equal(packaged("native-app-server-runtime/other/runtime.json"), false);
  }
});

test("the default macOS app icon reuses the ICO PNGs at native dimensions", () => {
  const ico = fs.readFileSync(path.join(desktopRoot, "build/icon.ico"));
  const png = fs.readFileSync(path.join(desktopRoot, "build/icon.png"));
  const icon = makeMacIcon(ico, png);
  assert.equal(icon.toString("ascii", 0, 4), "icns");
  assert.equal(icon.readUInt32BE(4), icon.length);
  const slots = {};
  for (let offset = 8; offset < icon.length;) {
    const type = icon.toString("ascii", offset, offset + 4);
    const length = icon.readUInt32BE(offset + 4);
    assert.ok(length > 8 && offset + length <= icon.length);
    const frame = icon.subarray(offset + 8, offset + length);
    assert.ok(ico.includes(frame));
    slots[type] = frame.readUInt32BE(16);
    assert.equal(slots[type], frame.readUInt32BE(20));
    if (slots[type] === 256) assert.deepEqual(frame, png);
    offset += length;
  }
  assert.deepEqual(slots, { ic11: 32, ic12: 64, ic13: 256, ic07: 128, ic08: 256 });
  assert.throws(() => makeMacIcon(ico.subarray(0, 12), png), /directory/);
  assert.throws(() => makeMacIcon(ico.subarray(0, -1), png), /Invalid MiniCode ICO frame/);
  assert.throws(() => makeMacIcon(ico, png.subarray(1)), /differs/);
});

test("macOS packaging uses a disposable native icon and verifies the copy after packing", async t => {
  const { TmpDir } = require("builder-util");
  const { PlatformPackager } = require("app-builder-lib/out/platformPackager");
  const { convertIcon } = require("app-builder-lib/out/util/iconConverter");
  const tempDirManager = new TmpDir("app icon");
  const config = structuredClone(build);
  const mac = { config, platformSpecificBuildOptions: config.mac, info: { tempDirManager },
    getTempFile: PlatformPackager.prototype.getTempFile };
  const resources = fs.mkdtempSync(path.join(os.tmpdir(), "packaged-icon-"));
  t.after(() => fs.rmSync(resources, { recursive: true, force: true }));
  try {
    await Promise.all([prepareMacIcon(mac), prepareMacIcon(mac)]);
    const file = config.mac.icon;
    assert.equal(config.icon, "build/icon.ico");
    assert.deepEqual(config.win, build.win);
    const result = await convertIcon({ sources: [file], roots: [desktopRoot], fallbackSources: [],
      format: "icns", outDir: resources });
    assert.equal(result.isFallback, false);
    assert.equal(result.icons[0].file, file);
    const copy = path.join(resources, "icon.icns");
    fs.copyFileSync(file, copy);
    verifyPackagedMacIcon(mac, resources);
    fs.appendFileSync(copy, "unexpected");
    assert.throws(() => verifyPackagedMacIcon(mac, resources), /differs/);
  } finally {
    await tempDirManager.cleanup();
  }
  assert.equal(fs.existsSync(config.mac.icon), false);
  const explicit = { config: build, platformSpecificBuildOptions: { icon: "custom.icns" } };
  await prepareMacIcon(explicit);
  assert.equal(explicit.platformSpecificBuildOptions.icon, "custom.icns");
  verifyPackagedMacIcon(explicit, resources);
});

test("the macOS PTY gate requires an unpacked pair, fixes the packaged mode and refuses shared files", {
  skip: process.platform === "win32",
}, t => {
  const resources = fs.mkdtempSync(path.join(os.tmpdir(), "packaged-pty-"));
  t.after(() => fs.rmSync(resources, { recursive: true, force: true }));
  const dir = path.join(resources, "app.asar.unpacked/node_modules/node-pty/prebuilds/darwin-arm64");
  fs.mkdirSync(dir, { recursive: true });
  const verify = () => preparePackagedMacPty(resources, "arm64");
  assert.throws(verify, /node-pty addon/);
  fs.writeFileSync(path.join(dir, "pty.node"), "native");
  assert.throws(verify, /spawn-helper/);
  const helper = path.join(dir, "spawn-helper");
  const source = path.join(resources, "source");
  fs.writeFileSync(source, "helper");
  fs.chmodSync(source, 0o644);
  fs.linkSync(source, helper);
  assert.throws(verify, /linked/);
  fs.unlinkSync(helper);
  fs.symlinkSync(source, helper);
  assert.throws(verify, /linked/);
  fs.unlinkSync(helper);
  fs.copyFileSync(source, helper);
  verify();
  verify();
  assert.equal(fs.statSync(helper).mode & 0o777, 0o755);
  fs.chmodSync(helper, 0o600);
  verify();
  assert.equal(fs.statSync(helper).mode & 0o777, 0o755);
  assert.equal(fs.statSync(source).mode & 0o777, 0o644);
  assert.throws(() => preparePackagedMacPty(resources, "x64"), /node-pty addon/);
  // A present build/Release addon can still fail to load. node-pty next
  // tries lib/build/Release and later the platform prebuild.
  const root = path.resolve(dir, "../..");
  const fallbacks = [path.join(root, "build/Release"), path.join(root, "lib/build/Release"), dir];
  for (const location of fallbacks) {
    fs.mkdirSync(location, { recursive: true });
    fs.writeFileSync(path.join(location, "pty.node"), "native");
    fs.copyFileSync(source, path.join(location, "spawn-helper"));
  }
  fs.unlinkSync(helper);
  fs.symlinkSync(source, helper);
  assert.throws(verify, /linked/);
  assert.equal(fs.statSync(path.join(fallbacks[0], "spawn-helper")).mode & 0o777, 0o644);
  fs.unlinkSync(helper);
  fs.copyFileSync(source, helper);
  verify();
  for (const location of fallbacks) {
    assert.equal(fs.statSync(path.join(location, "spawn-helper")).mode & 0o7777, 0o755);
  }
});

test("macOS unpacked workers and sounds become readable only on verified app copies", {
  skip: process.platform === "win32",
}, async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "assets-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const resources = path.join(root, "MiniCode.app/Contents/Resources");
  const archive = path.join(resources, "app.asar");
  const source = path.join(root, "source");
  const packed = name => path.join(archive + ".unpacked", name);
  const digest = file => require("node:crypto").createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  const manifest = { inputs: { "desktop/package.json": digest(path.join(desktopRoot, "package.json")) }, payload: {} };
  fs.mkdirSync(resources, { recursive: true });
  const other = "extra.js";
  const names = build.asarUnpack;
  for (const name of [...names, other]) {
    const file = path.join(source, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, name, { mode: 0o600 });
    manifest.payload["asar/" + name] = digest(file);
  }
  await require("@electron/asar").createPackageWithOptions(source, archive, { unpack: "*" });
  const { verifyMacUnpackedAssets } = require("../../scripts/release-identity");
  const check = (prepare = false) => verifyMacUnpackedAssets(resources, { manifest, prepare });
  const mode = file => fs.statSync(file).mode & 0o7777;
  const last = names.at(-1), target = packed(last), original = path.join(source, last);
  for (const name of [...names, other]) fs.chmodSync(packed(name), 0o600);
  assert.throws(() => check(), /permissions/);
  for (const link of [fs.linkSync, fs.symlinkSync]) {
    fs.unlinkSync(target);
    link(original, target);
    assert.throws(() => check(true), /Invalid macOS unpacked asset/);
    assert.equal(mode(original), 0o600);
  }
  fs.unlinkSync(target);
  fs.writeFileSync(target, "x".repeat(last.length), { mode: 0o600 });
  assert.throws(() => check(true), /Invalid macOS unpacked asset/);
  assert.equal(mode(packed(names[0])), 0o600);
  fs.copyFileSync(original, target);
  check(true);
  check();
  for (const name of names) {
    assert.equal(mode(packed(name)), 0o644);
    assert.equal(digest(packed(name)), manifest.payload["asar/" + name]);
    assert.equal(mode(path.join(source, name)), 0o600);
  }
  assert.equal(mode(packed(other)), 0o600);
  fs.chmodSync(target, 0o600);
  assert.throws(() => check(), /permissions/);
  assert.equal(mode(target), 0o600);
  manifest.inputs["desktop/package.json"] = "changed";
  assert.throws(() => check(true), /asset source/);
  assert.equal(mode(target), 0o600);
});

test("the macOS PTY architecture and execution gate is read-only after packaging", {
  skip: process.platform !== "darwin",
}, t => {
  const resources = fs.mkdtempSync(path.join(os.tmpdir(), "signed-pty-check-"));
  t.after(() => fs.rmSync(resources, { recursive: true, force: true }));
  const moduleRoot = path.dirname(require.resolve("node-pty/package.json"));
  const dir = path.join(resources, "app.asar.unpacked/node_modules/node-pty/build/Release");
  fs.mkdirSync(dir, { recursive: true });
  const source = ["build/Release", "build/Debug", "prebuilds/darwin-" + process.arch]
    .map(folder => path.join(moduleRoot, folder)).find(folder => fs.existsSync(path.join(folder, "pty.node")));
  assert.ok(source, "Missing installed macOS node-pty binaries");
  const helper = path.join(dir, "spawn-helper");
  for (const name of ["pty.node", "spawn-helper"]) fs.copyFileSync(path.join(source, name), path.join(dir, name));
  const verify = () => verifyPackagedMacPty(resources, process.arch);
  preparePackagedMacPty(resources, process.arch);
  verify();
  fs.chmodSync(helper, 0o644);
  assert.throws(verify, /EACCES|permission denied/);
  assert.equal(fs.statSync(helper).mode & 0o777, 0o644);
  fs.unlinkSync(helper);
  fs.writeFileSync(helper, "invalid native binary");
  fs.chmodSync(helper, 0o755);
  assert.throws(verify, /Cannot verify node-pty architecture/);
});
