"use strict";
const { desktopRoot, requireDesktop } = require("../support/desktop");

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { spawnSync } = require("node:child_process");
const { EventEmitter } = require("node:events");

const assetRoot = path.resolve(desktopRoot, "../frontend/public/pets");
const spriteFixture = path.join(assetRoot, "codex.webp");

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, { timeoutMs = 4000, intervalMs = 20, message = "Timed out waiting for condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await wait(intervalMs);
  }
  assert.fail(message);
}

function writeAtomicCustomPet(petDir, folder, manifest, { withTempNoise = true } = {}) {
  const targetDir = path.join(petDir, folder);
  fs.mkdirSync(targetDir, { recursive: true });
  const sheetTarget = path.join(targetDir, "spritesheet.webp");
  const manifestTarget = path.join(targetDir, "pet.json");
  if (withTempNoise) {
    const tmpSheet = path.join(targetDir, ".spritesheet.stage.webp.tmp");
    fs.copyFileSync(spriteFixture, tmpSheet);
    fs.renameSync(tmpSheet, sheetTarget);
    const tmpManifest = path.join(targetDir, ".pet.stage.json.tmp");
    fs.writeFileSync(tmpManifest, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    fs.renameSync(tmpManifest, manifestTarget);
  } else {
    fs.copyFileSync(spriteFixture, sheetTarget);
    fs.writeFileSync(manifestTarget, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  }
  return targetDir;
}

function createHarness(t, { missingConfigRoot = false, watchDebounceMs = 80, fsProxy = null } = {}) {
  const baseRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mc-pet-watch-"));
  const configRoot = missingConfigRoot ? path.join(baseRoot, "nested-missing-config") : baseRoot;
  const handles = new Map();
  const changes = [];
  const moduleValue = { exports: {} };
  const electron = {
    BrowserWindow: class extends EventEmitter {
      isDestroyed() { return true; }
    },
    app: { getLocale: () => "en-US" },
    ipcMain: {
      handle: (name, fn) => handles.set(name, fn),
      removeHandler: (name) => handles.delete(name),
    },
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
      if ((name === "node:fs" || name === "fs") && fsProxy) return fsProxy;
      return requireDesktop(name);
    },
  });

  const manager = moduleValue.exports.createPetManager({
    configRoot,
    builtinAssetRoot: assetRoot,
    watchDebounceMs,
    getMainWindow: () => null,
    onOpenSettings() {},
    onOpenMain() {},
    onOpenTask() {},
    onTaskAction: async () => {},
    onTaskFollowup: async () => {},
    onStateChanged: (state) => changes.push(state),
  });

  t.after(() => {
    manager.dispose();
    fs.rmSync(baseRoot, { recursive: true, force: true });
  });

  return { manager, baseRoot, configRoot, petDir: path.join(configRoot, "pets"), changes, handles };
}

test("construction does not auto-watch until startWatching() or initialize()", (t) => {
  let watchCalls = 0;
  const wrappedFs = {
    ...fs,
    watch: (...args) => {
      watchCalls += 1;
      return fs.watch(...args);
    },
  };
  const h = createHarness(t, { fsProxy: wrappedFs });
  assert.equal(watchCalls, 0, "createPetManager must not start fs.watch during pure construction");
  assert.equal(h.manager.startWatching(), true);
  assert.equal(watchCalls, 1, "startWatching must attach a watcher explicitly");
  h.manager.stopWatching();
});

test("missing pets directory is watched via ancestor, promotes on create, and refreshes on atomic publish", async (t) => {
  const h = createHarness(t, { missingConfigRoot: true, watchDebounceMs: 80 });
  assert.equal(fs.existsSync(h.configRoot), false);
  assert.equal(fs.existsSync(h.petDir), false);

  assert.equal(h.manager.startWatching(), true, "startWatching should attach to nearest existing ancestor without throwing");
  assert.equal(fs.existsSync(h.petDir), false, "startWatching must not eagerly create a missing pets directory");

  writeAtomicCustomPet(h.petDir, "hatchling-one", {
    id: "hatchling-one",
    displayName: "Hatchling One",
    description: "Published live",
    spriteVersionNumber: 2,
    spritesheetPath: "spritesheet.webp",
  });

  await waitFor(
    () => h.manager.getState().pets.some((pet) => pet.id === "custom:hatchling-one"),
    { message: "Expected custom:hatchling-one to appear via live watch after missing dir was created" },
  );

  const published = h.manager.getState().pets.find((pet) => pet.id === "custom:hatchling-one");
  assert.equal(published.displayName, "Hatchling One");
  assert.equal(published.description, "Published live");
  assert.equal(published.spriteVersionNumber, 2);
  assert.ok(h.changes.some((s) => s.pets.some((pet) => pet.id === "custom:hatchling-one")));

  const spriteDataUrl = await h.manager.getSprite("custom:hatchling-one");
  assert.match(spriteDataUrl, /^data:image\/webp;base64,/);
});

test("rapid atomic writes coalesce into a single debounced refresh with latest metadata", async (t) => {
  const h = createHarness(t, { watchDebounceMs: 120 });
  await h.manager.initialize();
  const baselineChanges = h.changes.length;

  writeAtomicCustomPet(h.petDir, "rapid-pet", {
    id: "rapid-pet",
    displayName: "Rapid V1",
    description: "First write",
    spriteVersionNumber: 2,
    spritesheetPath: "spritesheet.webp",
  });
  await wait(25);
  writeAtomicCustomPet(h.petDir, "rapid-pet", {
    id: "rapid-pet",
    displayName: "Rapid V2",
    description: "Second write",
    spriteVersionNumber: 2,
    spritesheetPath: "spritesheet.webp",
  });

  await waitFor(
    () => h.manager.getState().pets.some((pet) => pet.id === "custom:rapid-pet" && pet.displayName === "Rapid V2"),
    { message: "Expected rapid double write to refresh to Rapid V2" },
  );
  // Wait past one extra debounce interval to confirm no trailing redundant refresh fires
  await wait(200);
  const delta = h.changes.length - baselineChanges;
  assert.equal(delta, 1, `Expected rapid double write to coalesce into 1 refresh, got ${delta}`);
  assert.equal(h.manager.getState().pets.find((pet) => pet.id === "custom:rapid-pet").description, "Second write");
});

test("deleting pets directory clears custom pets without recreating directory or throwing", async (t) => {
  const h = createHarness(t, { watchDebounceMs: 80 });
  await h.manager.initialize();
  writeAtomicCustomPet(h.petDir, "temp-pet", {
    id: "temp-pet",
    displayName: "Temp Pet",
    description: "Will be deleted",
    spriteVersionNumber: 2,
    spritesheetPath: "spritesheet.webp",
  });
  await waitFor(
    () => h.manager.getState().pets.some((pet) => pet.id === "custom:temp-pet"),
    { message: "Expected custom:temp-pet to be loaded before deletion" },
  );

  fs.rmSync(h.petDir, { recursive: true, force: true });
  await waitFor(
    () => !h.manager.getState().pets.some((pet) => pet.id === "custom:temp-pet"),
    { message: "Expected custom:temp-pet to clear when pets directory is removed" },
  );
  assert.equal(fs.existsSync(h.petDir), false, "Background watcher refresh must not recreate a deleted pets directory");
});

test("refresh() serializes concurrent calls without dropping trailing writes", async (t) => {
  let inFlightReads = 0;
  let maxConcurrentReads = 0;
  let firstReadGateResolve;
  let firstReadStarted = false;
  const firstReadGate = new Promise((resolve) => { firstReadGateResolve = resolve; });

  const realReaddir = fs.promises.readdir.bind(fs.promises);
  const wrappedFs = {
    ...fs,
    promises: {
      ...fs.promises,
      async readdir(...args) {
        inFlightReads += 1;
        maxConcurrentReads = Math.max(maxConcurrentReads, inFlightReads);
        try {
          if (!firstReadStarted) {
            firstReadStarted = true;
            await firstReadGate;
          }
          return await realReaddir(...args);
        } finally {
          inFlightReads -= 1;
        }
      },
    },
  };

  const h = createHarness(t, { fsProxy: wrappedFs, watchDebounceMs: 250 });
  fs.mkdirSync(h.petDir, { recursive: true });
  const first = h.manager.refresh();
  await waitFor(() => firstReadStarted, { message: "Expected first readdir to start" });

  // While the first refresh is paused mid-readdir, add a pet and trigger another refresh.
  writeAtomicCustomPet(h.petDir, "queued-pet", {
    id: "queued-pet",
    displayName: "Queued Pet",
    description: "Added during in-flight refresh",
    spriteVersionNumber: 2,
    spritesheetPath: "spritesheet.webp",
  }, { withTempNoise: false });
  const second = h.manager.refresh();

  firstReadGateResolve();
  const [s1, s2] = await Promise.all([first, second]);
  assert.equal(maxConcurrentReads, 1, "refresh() must never run overlapping readdir passes");
  assert.ok(s1.pets.some((pet) => pet.id === "custom:queued-pet"), "Trailing refresh must pick up pet written during first pass");
  assert.ok(s2.pets.some((pet) => pet.id === "custom:queued-pet"));
});

test("no-op refreshes after initialize() suppress spurious onStateChanged emissions while real updates still emit", async (t) => {
  const h = createHarness(t, { watchDebounceMs: 60 });
  await h.manager.initialize();
  const initialCount = h.changes.length;
  assert.equal(initialCount, 1, "initialize() should emit once");

  // Wait past multiple debounce windows with no writes to verify macOS FSEvents mkdir noise is suppressed.
  await wait(360);
  await h.manager.refresh();
  assert.equal(h.changes.length, initialCount, "Unchanged empty pets snapshot must not emit spurious onStateChanged");

  writeAtomicCustomPet(h.petDir, "sig-pet", {
    id: "sig-pet",
    displayName: "Sig Pet",
    description: "First",
    spriteVersionNumber: 2,
    spritesheetPath: "spritesheet.webp",
  });
  await waitFor(
    () => h.manager.getState().pets.some((pet) => pet.id === "custom:sig-pet"),
    { message: "Expected custom:sig-pet addition to emit" },
  );
  const afterAdd = h.changes.length;
  assert.equal(afterAdd, initialCount + 1);

  // Calling refresh() with unchanged custom pet must suppress no-op emission.
  await h.manager.refresh();
  assert.equal(h.changes.length, afterAdd, "Unchanged custom pet snapshot must not emit");

  // Updating sprite content in place (different valid 1536x2288 spritesheet) must emit.
  const altSprite = path.join(assetRoot, "dewey.webp");
  fs.copyFileSync(altSprite, path.join(h.petDir, "sig-pet", "spritesheet.webp"));
  await waitFor(
    () => h.changes.length > afterAdd,
    { message: "Expected in-place spritesheet change to emit onStateChanged" },
  );
  const afterSpriteChange = h.changes.length;

  // Deleting the custom pet must emit.
  fs.rmSync(path.join(h.petDir, "sig-pet"), { recursive: true, force: true });
  await waitFor(
    () => !h.manager.getState().pets.some((pet) => pet.id === "custom:sig-pet"),
    { message: "Expected custom:sig-pet deletion to emit" },
  );
  assert.ok(h.changes.length > afterSpriteChange);
});

test("dispose() closes watcher, clears pending timer, and blocks refreshes after dispose", async (t) => {
  let closeCount = 0;
  const wrappedFs = {
    ...fs,
    watch: (...args) => {
      const watcher = fs.watch(...args);
      const originalClose = watcher.close.bind(watcher);
      watcher.close = () => {
        closeCount += 1;
        return originalClose();
      };
      return watcher;
    },
  };

  const h = createHarness(t, { fsProxy: wrappedFs, watchDebounceMs: 80 });
  await h.manager.initialize();
  const beforeDisposeChanges = h.changes.length;

  // Trigger a write and dispose immediately before debounce elapses.
  writeAtomicCustomPet(h.petDir, "after-dispose-1", {
    id: "after-dispose-1",
    displayName: "Should Not Emit 1",
    description: "",
    spriteVersionNumber: 2,
    spritesheetPath: "spritesheet.webp",
  });
  h.manager.dispose();
  assert.ok(closeCount >= 1, "dispose() must call watcher.close()");

  // Write another pet after dispose.
  writeAtomicCustomPet(h.petDir, "after-dispose-2", {
    id: "after-dispose-2",
    displayName: "Should Not Emit 2",
    description: "",
    spriteVersionNumber: 2,
    spritesheetPath: "spritesheet.webp",
  });
  await wait(220);
  assert.equal(h.changes.length, beforeDisposeChanges, "No state changes may emit after dispose()");
  await h.manager.refresh();
  assert.equal(h.changes.length, beforeDisposeChanges, "Calling refresh() after dispose() must be a safe no-op");
});

test("Node process exits cleanly after initialize(), live refresh, and dispose()", () => {
  const baseRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mc-pet-exit-"));
  try {
    const script = `
      "use strict";
      const fs = require("node:fs");
      const path = require("node:path");
      const vm = require("node:vm");
      const { EventEmitter } = require("node:events");
      const configRoot = ${JSON.stringify(baseRoot)};
      const assetRoot = ${JSON.stringify(assetRoot)};
      const petManagerPath = ${JSON.stringify(path.resolve(desktopRoot, "pet-manager.js"))};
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
      vm.runInNewContext(fs.readFileSync(petManagerPath, "utf8"), {
        module: moduleValue,
        __dirname: path.dirname(petManagerPath),
        Buffer,
        Date,
        setTimeout,
        clearTimeout,
        require: (name) => name === "electron" ? electron
          : name === "./utils" ? { atomicWriteTextSync(f, v) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, v); } }
          : require(name),
      });
      (async () => {
        let seen = false;
        const mgr = moduleValue.exports.createPetManager({
          configRoot,
          builtinAssetRoot: assetRoot,
          watchDebounceMs: 40,
          getMainWindow: () => null,
          onOpenSettings() {},
          onOpenMain() {},
          onOpenTask() {},
          onTaskAction: async () => {},
          onTaskFollowup: async () => {},
          onStateChanged(state) {
            if (state.pets.some((p) => p.id === "custom:exit-pet")) seen = true;
          },
        });
        await mgr.initialize();
        const dir = path.join(configRoot, "pets", "exit-pet");
        fs.mkdirSync(dir, { recursive: true });
        fs.copyFileSync(path.join(assetRoot, "codex.webp"), path.join(dir, "spritesheet.webp"));
        fs.writeFileSync(path.join(dir, "pet.json"), JSON.stringify({
          id: "exit-pet",
          displayName: "Exit Pet",
          description: "",
          spriteVersionNumber: 2,
          spritesheetPath: "spritesheet.webp",
        }));
        const deadline = Date.now() + 3000;
        while (!seen && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 20));
        }
        mgr.dispose();
        if (!seen) process.exit(2);
      })();
    `;
    const result = spawnSync(process.execPath, ["-e", script], {
      timeout: 5000,
      encoding: "utf8",
      env: {
        ...process.env,
        MINICODE_CREDENTIALS_STORE: "file",
        CODEX_CREDENTIALS_STORE: "file",
        PYTHON_KEYRING_BACKEND: "keyring.backends.null.Keyring",
      },
    });
    assert.equal(result.error, undefined, `Child process should exit without timeout/error: ${result.error}`);
    assert.equal(result.status, 0, `Expected clean exit 0, got ${result.status}; stderr=${result.stderr}`);
  } finally {
    fs.rmSync(baseRoot, { recursive: true, force: true });
  }
});
