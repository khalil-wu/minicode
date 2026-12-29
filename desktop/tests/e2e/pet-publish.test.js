"use strict";
const { desktopRoot, requireDesktop } = require("../support/desktop");

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { spawn, spawnSync } = require("node:child_process");
const { EventEmitter } = require("node:events");

const PYTHON_BIN = process.env.MINICODE_TEST_PYTHON || process.env.MINICODE_PYTHON || (process.platform === "win32" ? "python" : "python3");
const PUBLISH_SCRIPT = path.resolve(desktopRoot, "../bundled-skills/hatch-pet/scripts/publish_pet.py");
const ASSET_ROOT = path.resolve(desktopRoot, "../frontend/public/pets");
const SPRITE_FIXTURE = path.join(ASSET_ROOT, "codex.webp");
const EXPECTED_DIRECTION_LABELS = [
  "000", "022.5", "045", "067.5",
  "090", "112.5", "135", "157.5",
  "180", "202.5", "225", "247.5",
  "270", "292.5", "315", "337.5",
];

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, { timeoutMs = 15000, intervalMs = 25, message = "Timed out waiting for condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await wait(intervalMs);
  }
  assert.fail(message);
}

function buildIsolatedEnv(baseRoot, configRoot) {
  const homeDir = path.join(baseRoot, "home");
  const tmpDir = path.join(baseRoot, "t");
  const xdgConfig = path.join(baseRoot, "xc");
  const xdgCache = path.join(baseRoot, "xh");
  const xdgData = path.join(baseRoot, "xd");
  for (const dir of [homeDir, tmpDir, xdgConfig, xdgCache, xdgData]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return {
    PATH: process.env.PATH || "/usr/bin:/bin",
    HOME: homeDir,
    CFFIXED_USER_HOME: homeDir,
    PYTHONDONTWRITEBYTECODE: "1",
    TMPDIR: tmpDir,
    TMP: tmpDir,
    TEMP: tmpDir,
    XDG_CONFIG_HOME: xdgConfig,
    XDG_CACHE_HOME: xdgCache,
    XDG_DATA_HOME: xdgData,
    MINICODE_CONFIG_DIR: configRoot,
    MINICODE_CREDENTIALS_STORE: "file",
    CODEX_CREDENTIALS_STORE: "file",
    PYTHON_KEYRING_BACKEND: "keyring.backends.null.Keyring",
    LANG: process.env.LANG || "en_US.UTF-8",
  };
}

function createValidRunDir(baseRoot, petId, displayName, description) {
  const runDir = path.join(baseRoot, `run-${petId}`);
  fs.mkdirSync(path.join(runDir, "final"), { recursive: true });
  fs.mkdirSync(path.join(runDir, "qa"), { recursive: true });

  const spriteBytes = fs.readFileSync(SPRITE_FIXTURE);
  const sha256 = crypto.createHash("sha256").update(spriteBytes).digest("hex");

  fs.writeFileSync(path.join(runDir, "final", "spritesheet-extended.webp"), spriteBytes);
  fs.writeFileSync(
    path.join(runDir, "pet_request.json"),
    `${JSON.stringify({ pet_id: petId, display_name: displayName, description }, null, 2)}\n`,
    "utf8",
  );
  fs.writeFileSync(
    path.join(runDir, "qa", "review.json"),
    `${JSON.stringify({ ok: true, errors: [] }, null, 2)}\n`,
    "utf8",
  );
  fs.writeFileSync(
    path.join(runDir, "qa", "direction-semantics.json"),
    `${JSON.stringify({
      ok: true,
      directions: EXPECTED_DIRECTION_LABELS.map((label) => ({ label, verdict: "pass" })),
    }, null, 2)}\n`,
    "utf8",
  );
  fs.writeFileSync(
    path.join(runDir, "qa", "direction-blind-answer-key.json"),
    `${JSON.stringify({ atlas_sha256: sha256, pairs: [] }, null, 2)}\n`,
    "utf8",
  );
  fs.writeFileSync(
    path.join(runDir, "qa", "direction-blind-validation.json"),
    `${JSON.stringify({
      ok: true,
      atlas_sha256: sha256,
      errors: [],
      unconfirmed: [],
      pairs: [],
    }, null, 2)}\n`,
    "utf8",
  );
  return { runDir, spriteBytes, sha256 };
}

function runPublishPet(runDir, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(PYTHON_BIN, [PUBLISH_SCRIPT, "--run-dir", runDir], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
    child.on("error", reject);
    child.on("close", (code, signal) => {
      resolve({ code, signal, stdout, stderr });
    });
  });
}

function createPetManagerHarness(configRoot, { watchDebounceMs = 150 } = {}) {
  const changes = [];
  const moduleValue = { exports: {} };
  const electron = {
    BrowserWindow: class extends EventEmitter {
      isDestroyed() { return true; }
    },
    app: { getLocale: () => "en-US" },
    ipcMain: { handle() {}, removeHandler() {} },
    screen: {
      getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1600, height: 1000 } }),
      getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1600, height: 1000 } }),
      getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1600, height: 1000 } }),
    },
    shell: { openPath: async () => "" },
    Menu: { buildFromTemplate: () => ({ popup() {} }) },
  };

  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "pet-manager.js"), "utf8"), {
    module: moduleValue,
    __dirname: desktopRoot,
    Buffer,
    Date,
    setTimeout,
    clearTimeout,
    require: (name) => {
      if (name === "electron") return electron;
      if (name === "./utils") {
        return {
          atomicWriteTextSync(file, value) {
            fs.mkdirSync(path.dirname(file), { recursive: true });
            fs.writeFileSync(file, value);
          },
        };
      }
      return requireDesktop(name);
    },
  });

  const manager = moduleValue.exports.createPetManager({
    configRoot,
    builtinAssetRoot: ASSET_ROOT,
    watchDebounceMs,
    getMainWindow: () => null,
    onOpenSettings() {},
    onOpenMain() {},
    onOpenTask() {},
    onTaskAction: async () => {},
    onTaskFollowup: async () => {},
    onStateChanged: (state) => changes.push(state),
  });

  return { manager, changes };
}

test("publish_pet.py atomically publishes a v2 pet into a live watched $MINICODE_CONFIG_DIR with a single debounced refresh and valid WebP bytes", async (t) => {
  const probe = spawnSync(PYTHON_BIN, ["--version"], { encoding: "utf8" });
  assert.equal(probe.status, 0, String(probe.error || probe.stderr));
  assert.ok(fs.existsSync(PUBLISH_SCRIPT), `Expected publish script at ${PUBLISH_SCRIPT}`);

  const baseRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mc-pet-e2e-"));
  const configRoot = path.join(baseRoot, "cfg");
  const env = buildIsolatedEnv(baseRoot, configRoot);
  const { manager, changes } = createPetManagerHarness(configRoot, { watchDebounceMs: 180 });

  t.after(() => {
    manager.dispose();
    fs.rmSync(baseRoot, { recursive: true, force: true });
  });

  await manager.initialize();
  const initialCount = changes.length;
  assert.equal(initialCount, 1, `Expected initialize() to emit once, got ${initialCount}`);
  const petId = "e2e-fox";
  const expectedId = `custom:${petId}`;
  const { runDir, spriteBytes, sha256 } = createValidRunDir(
    baseRoot,
    petId,
    "E2E Fox",
    "Published live by publish_pet.py",
  );

  const result = await runPublishPet(runDir, env);
  assert.equal(result.code, 0, `publish_pet.py failed: stdout=${result.stdout} stderr=${result.stderr}`);
  const receipt = JSON.parse(result.stdout.trim());
  assert.equal(receipt.ok, true);
  assert.equal(receipt.pet_id, expectedId);

  await waitFor(
    () => changes.slice(initialCount).some((state) => state.pets.some((pet) => pet.id === expectedId)),
    { message: "Timed out waiting for live watcher to publish custom pet state" },
  );

  // Wait beyond two debounce windows to confirm no trailing duplicate refresh fires.
  await wait(450);

  const emitted = changes.slice(initialCount);
  assert.equal(emitted.length, 1, `Expected 1 debounced onStateChanged emission, got ${emitted.length}`);

  const published = emitted[0].pets.find((pet) => pet.id === expectedId);
  assert.ok(published, "Expected custom pet in emitted state.pets");
  assert.equal(published.displayName, "E2E Fox");
  assert.equal(published.description, "Published live by publish_pet.py");
  assert.equal(published.spriteVersionNumber, 2);

  // Confirm atomic rename left no staging .tmp files behind.
  const publishedDir = path.join(configRoot, "pets", petId);
  assert.equal(fs.realpathSync(receipt.path), fs.realpathSync(publishedDir));
  const files = fs.readdirSync(publishedDir).sort();
  assert.deepEqual(files, ["pet.json", "spritesheet.webp"]);

  // Verify getSprite() returns a valid WebP data URL matching the published fixture bytes.
  const dataUrl = await manager.getSprite(expectedId);
  assert.ok(dataUrl.startsWith("data:image/webp;base64,"), `Expected image/webp data URL, got ${dataUrl.slice(0, 48)}`);
  const decoded = Buffer.from(dataUrl.slice("data:image/webp;base64,".length), "base64");
  assert.equal(decoded.subarray(0, 4).toString("ascii"), "RIFF");
  assert.equal(decoded.subarray(8, 12).toString("ascii"), "WEBP");
  assert.equal(decoded.length, spriteBytes.length);
  assert.equal(crypto.createHash("sha256").update(decoded).digest("hex"), sha256);
});

test("live publish_pet.py + dispose() leaves zero dangling handles and exits Node cleanly", (t) => {
  const baseRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mc-pet-exit-"));
  const configRoot = path.join(baseRoot, "cfg");
  const env = buildIsolatedEnv(baseRoot, configRoot);
  const { runDir, sha256 } = createValidRunDir(
    baseRoot,
    "exit-owl",
    "Exit Owl",
    "Verifies clean process exit",
  );
  t.after(() => {
    fs.rmSync(baseRoot, { recursive: true, force: true });
  });

  const script = `
    "use strict";
    const assert = require("node:assert/strict");
    const crypto = require("node:crypto");
    const fs = require("node:fs");
    const path = require("node:path");
    const vm = require("node:vm");
    const { spawn } = require("node:child_process");
    const { EventEmitter } = require("node:events");

    const managerPath = ${JSON.stringify(path.join(desktopRoot, "pet-manager.js"))};
    const assetRoot = ${JSON.stringify(ASSET_ROOT)};
    const configRoot = ${JSON.stringify(configRoot)};
    const pythonBin = ${JSON.stringify(PYTHON_BIN)};
    const publishScript = ${JSON.stringify(PUBLISH_SCRIPT)};
    const runDir = ${JSON.stringify(runDir)};
    const expectedSha = ${JSON.stringify(sha256)};

    const moduleValue = { exports: {} };
    const electron = {
      BrowserWindow: class extends EventEmitter { isDestroyed() { return true; } },
      app: { getLocale: () => "en-US" },
      ipcMain: { handle() {}, removeHandler() {} },
      screen: {
        getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1600, height: 1000 } }),
        getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1600, height: 1000 } }),
        getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1600, height: 1000 } }),
      },
      shell: { openPath: async () => "" },
      Menu: { buildFromTemplate: () => ({ popup() {} }) },
    };
    vm.runInNewContext(fs.readFileSync(managerPath, "utf8"), {
      module: moduleValue,
      __dirname: path.dirname(managerPath),
      Buffer,
      Date,
      setTimeout,
      clearTimeout,
      require: (name) => {
        if (name === "electron") return electron;
        if (name === "./utils") return { atomicWriteTextSync: (f, v) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, v); } };
        return require(name);
      },
    });

    (async () => {
      let seen = 0;
      let resolved = false;
      let notifyPromiseResolve;
      const gotPet = new Promise((resolve) => { notifyPromiseResolve = resolve; });
      const manager = moduleValue.exports.createPetManager({
        configRoot,
        builtinAssetRoot: assetRoot,
        watchDebounceMs: 120,
        getMainWindow: () => null,
        onOpenSettings() {},
        onOpenMain() {},
        onOpenTask() {},
        onTaskAction: async () => {},
        onTaskFollowup: async () => {},
        onStateChanged: (state) => {
          if (state.pets.some((p) => p.id === "custom:exit-owl")) {
            seen += 1;
            if (!resolved) { resolved = true; notifyPromiseResolve(state); }
          }
        },
      });
      await manager.initialize();
      const child = spawn(pythonBin, [publishScript, "--run-dir", runDir], { stdio: ["ignore", "pipe", "pipe"] });
      let stderr = "";
      child.stderr.on("data", (c) => { stderr += c.toString("utf8"); });
      const exitCode = await new Promise((resolve, reject) => {
        child.on("error", reject);
        child.on("close", resolve);
      });
      assert.equal(exitCode, 0, stderr);
      await gotPet;
      const dataUrl = await manager.getSprite("custom:exit-owl");
      const bytes = Buffer.from(dataUrl.slice("data:image/webp;base64,".length), "base64");
      assert.equal(crypto.createHash("sha256").update(bytes).digest("hex"), expectedSha);
      assert.ok(seen >= 1);
      manager.dispose();
    })();
  `;

  const child = spawnSync(process.execPath, ["-e", script], {
    env,
    encoding: "utf8",
    timeout: 20000,
  });
  assert.equal(child.status, 0, `Child did not exit cleanly: status=${child.status} signal=${child.signal} stderr=${child.stderr}`);
  assert.equal(child.signal, null);
});
