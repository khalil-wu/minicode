"use strict";
const { desktopRoot } = require("../support/desktop");
const { isolatedElectronArgs } = require("../support/isolated-electron");

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");

if (process.env.MINICODE_UNLOAD_TEST_CHILD === "1") {
  const { app, BrowserWindow, WebContentsView, screen } = require("electron"), http = require("node:http"), vm = require("node:vm");
  const windows = require("../../window-manager"), ipc = require("../../ipc-handlers");
  const { createVSCodeWorkbenchHost } = require("../../vscode-workbench-host");
  const { resolveVSCodeWorkbenchRuntime } = require("../../vscode-workbench-runtime");
  const { createPetManager } = require("../../pet-manager");
  const browserHistory = require("../../browser-history");
  const { createMiniQuickChat } = require("../../mini-quick-chat");
  const profile = process.env.MINICODE_UNLOAD_TEST_PROFILE;
  const reading = process.env.MINICODE_UNLOAD_TEST_MODE === "read";
  app.setPath("userData", profile);
  // The actual main close consumer disposes this real controller even when
  // the window never entered Code mode. Preserve its real owner graph here.
  const vscodeWorkbenchHost = createVSCodeWorkbenchHost({ WebContentsView,
    getRuntime: () => resolveVSCodeWorkbenchRuntime({ appRoot: path.resolve(desktopRoot, ".."), packaged: app.isPackaged }),
    getStateRoot: () => app.getPath("userData"),
  });
  app.whenReady().then(async () => {
    process.stdout.write(`[unload] ${reading ? "read" : "write"} process ready\n`);
    const commits = [], captures = [], resumes = [];
    let closedCount = 0, verified = false, backendStopped = false, popoutDisposed = false;
    let mainWindowClosed, miniWindow, miniVisibleAtQuit;
    const windowCleanupTasks = new Map(), releasedWindowIds = [];
    const pets = createPetManager({ configRoot: path.join(profile, "config"),
      builtinAssetRoot: path.join(desktopRoot, "../frontend/public/pets"),
      getMainWindow: windows.getFocusedMainWindow, onStateChanged() {},
    });
    const runtime = { revision: 0, apiBaseUrl: "", wsBaseUrl: "", runtimeToken: "unload-oracle-token" };
    browserHistory.init(path.join(profile, "browser-history.json"));
    const miniQuickChat = createMiniQuickChat({ BrowserWindow, screen, windowManager: windows,
      readFeatureGate: () => false, getRuntimeConfig: () => runtime,
      getAppshotState: () => ({}), frontmostWindow: async () => null,
      onRouteReleased() {}, onClosed() {}, onError(error) { throw error; },
    });
    const source = fs.readFileSync(path.join(desktopRoot, "../frontend/src/stores/index.ts"), "utf8");
    const unload = source.match(/window.addEventListener\("beforeunload", event => \{[\s\S]*?\n  \}\);/)[0];
    const html = `<!doctype html><title>MiniCode draft unload oracle</title><script>
      let pending = false, text = '', attachment;
      const database = new Promise((resolve, reject) => {
        const request = indexedDB.open('native-unload-drafts', 1);
        request.onupgradeneeded = () => request.result.createObjectStore('drafts');
        request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
      });
      const composerRecovery = database;
      const hasPendingEditorDrafts = () => false;
      const hasPendingComposerDrafts = () => pending;
      const useAppStore = { getState: () => ({ composerDraftsReady: true }) };
      // This oracle has editor/composer drafts and no active recording.
      const dictationController = { hasPendingAudio: () => false, settle: async () => {} };
      const flushEditorDrafts = async () => {};
      const flushComposerDrafts = async () => {
        if (!pending) return;
        const db = await database;
        await new Promise((resolve, reject) => {
          const tx = db.transaction('drafts', 'readwrite');
          tx.objectStore('drafts').put({ text, attachment }, 'primary');
          tx.oncomplete = () => { pending = false; resolve(); }; tx.onabort = () => reject(tx.error);
        });
        await fetch('/committed', { method:'POST', body:JSON.stringify({ text, size:attachment.size }) });
      };
      ${unload}
      window.oracle = {
        ready: database,
        prepare(value) { text = value; attachment = new Blob(['x'.repeat(2*1024*1024)], {type:'application/octet-stream'}); pending = true; },
        async read() {
          const db = await database;
          const draft = await new Promise((resolve, reject) => {
            const request = db.transaction('drafts').objectStore('drafts').get('primary');
            request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
          });
          return draft ? { text:draft.text, size:draft.attachment.size } : null;
        }
      };
    </script>`;
    const server = http.createServer((request, response) => {
      if (request.url === "/committed") {
        let body = ""; request.on("data", (chunk) => { body += chunk; });
        request.on("end", () => { commits.push(JSON.parse(body)); process.stdout.write(`[unload] committed ${commits.at(-1).text}\n`); response.end("committed"); });
      } else { response.writeHead(200, { "content-type": "text/html; charset=utf-8" }); response.end(html); }
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    // Keep the origin stable for the second process's cold IndexedDB read.
    const origin = reading ? fs.readFileSync(path.join(profile, "oracle-origin"), "utf8") : `http://127.0.0.1:${server.address().port}`;
    if (reading) {
      const port = Number(new URL(origin).port); await new Promise((resolve) => server.close(resolve));
      await new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", resolve); });
    } else fs.writeFileSync(path.join(profile, "oracle-origin"), origin, "utf8");
    process.stdout.write(`[unload] ${reading ? "read" : "write"} IndexedDB origin ready\n`);
    runtime.apiBaseUrl = origin; runtime.wsBaseUrl = origin.replace("http:", "ws:");
    windows.init({ frontendDevUrl: origin, preloadFile: path.join(desktopRoot, "preload.js"),
      onMainWindowCreated(window) { const area = screen.getPrimaryDisplay().workArea; window.setPosition(area.x + area.width - 24, area.y); },
      onMainWindowClosed(window, record) {
        closedCount++; process.stdout.write("[unload] native window closed\n"); mainWindowClosed(window, record);
      },
    });
    ipc.init({ getWindowForSender: windows.getWindowForSender, getWindowRecord: windows.getWindowRecord,
      getRuntimeConfig: (window) => ({ ...runtime, windowOwnerId: windows.getWindowRecord(window).windowOwnerId,
        windowInstanceId: windows.getWindowRecord(window).windowInstanceId, windowBindingToken: windows.getWindowRecord(window).windowBindingToken }),
      captureUnloadIntent(window) { const intent = windows.captureUnloadIntent(window); captures.push(intent); process.stdout.write(`[unload] captured ${intent.action}\n`); return intent; },
      resumeUnload(window, id) { resumes.push(id); process.stdout.write("[unload] resuming committed native intent\n"); return windows.resumeUnload(window, id); },
    });
    ipc.registerIpcHandlers();
    const mainSource = fs.readFileSync(path.join(desktopRoot, "main.js"), "utf8");
    const quit = mainSource.match(/app.on\("before-quit", \(event\) => \{[\s\S]*?\n\}\);/)[0];
    const allClosed = mainSource.match(/app.on\("window-all-closed", \(\) => \{[\s\S]*?\n\}\);/)[0];
    const drain = mainSource.slice(mainSource.indexOf("async function drainDesktopResources()"), mainSource.indexOf("async function prepareAutomaticRollback()"));
    const closeStart = mainSource.indexOf("  onMainWindowClosed:");
    const closedOwner = mainSource.slice(closeStart, mainSource.indexOf("  onMainWindowCloseCancelled:", closeStart)).trim().replace(/,$/, "");
    mainWindowClosed = vm.runInNewContext(`${drain}\n${quit}\n${allClosed}\n({${closedOwner}}).onMainWindowClosed;`, {
      app, windowManager: windows, vscodeWorkbenchHost, process, quitCleanupComplete: false, quitCleanupStarted: false, appQuitRequested: false, quitCodeWindow: null,
      rollbackPreparationInProgress: false, startupRetryInFlight: false, desktopCleanupFailed: false,
      hideTabDragPreview() {},
      popoutWindow: { dispose() { popoutDisposed = true; process.stdout.write("[unload] Popout ownership disposed\n"); } },
      dockIcon: { dispose() {} }, taskPresence: { dispose() {}, releaseOwner() {} },
      appshots: { async dispose() {}, releaseWindow() {} },
      dictationHotkeys: { async dispose() {}, releaseWindow() {} }, updater: { unregisterWindow() {} },
      petActionBridge: { release() {} }, pendingDeepLink: null,
      generalMaintenance: null, petManager: pets, petInitialization: null,
      dictationSetup: { dispose() {} },
      browserHistory, browserBookmarks: { flushSync() {} }, miniQuickChat,
      utils: { flushDesktopLogSync() {} },
      windowCleanupTasks, ptyManager: { async killAllSessions() {} },
      releaseWindowResources(record) {
        const task = Promise.resolve().then(() => { releasedWindowIds.push(record.windowInstanceId); });
        windowCleanupTasks.set(record, task); return task;
      },
      remoteDesktop: { async close() { assert.equal(backendStopped, false); } },
      backendSidecar: { requestBackendStop() {}, async stopBackendSidecar() {
        assert.equal(popoutDisposed, true);
        assert.equal(closedCount, 1); assert.equal(releasedWindowIds.length, 1); assert.equal(miniWindow.isDestroyed(), true);
        if (!reading) assert.deepEqual(commits.at(-1), { text: "native-close-content", size: 2 * 1024 * 1024 });
        backendStopped = true; process.stdout.write("[unload] committed window released before backend stop\n"); server.close();
      }, getBackendProcess: () => null }, embeddedBrowserBridge: { async stop() {} }, embeddedBrowserManager: { disposeAll() {}, persistWindowSnapshots() {} },
      appendDesktopLog(message) { throw new Error(message); },
      async createStartupFailureWindow(error) { throw error; }, serializeError: error => error,
    });
    app.on("will-quit", () => {
      // beforeunload captures both the pending-draft barrier and its successful
      // native replay. Only the barrier's own intent is acknowledged/resumed.
      const committedIntents = resumes.map(id => captures.find(intent => intent.id === id));
      fs.writeFileSync(path.join(profile, `unload-${reading ? "read" : "write"}-receipt.json`), JSON.stringify({
        verified, backendStopped, popoutDisposed, closedCount, actions: captures.map((intent) => intent.action),
        miniOpened: Boolean(miniWindow), miniVisibleAtQuit, miniDisposed: miniWindow.isDestroyed(), releasedWindowIds,
        ignoreCache: captures.map((intent) => intent.ignoreCache),
        captures, resumes, committedIntents,
        resumedOwnIntents: new Set(resumes).size === resumes.length
          && committedIntents.every((intent, index) => intent?.id === resumes[index]),
        committed: commits.at(-1),
      }), "utf8");
      assert.equal(verified, true); assert.equal(backendStopped, true); assert.equal(popoutDisposed, true); assert.equal(closedCount, 1);
      assert.equal(miniWindow.isDestroyed(), true); assert.equal(releasedWindowIds.length, 1);
      if (!reading) {
        assert.deepEqual(captures.map((intent) => intent.action), ["reload", "reload", "reload", "reload", "close", "close"]);
        assert.deepEqual(captures.map((intent) => intent.ignoreCache), [false, false, true, true, false, false]);
        assert.equal(new Set(captures.map(intent => intent.id)).size, 6);
        assert.equal(new Set(resumes).size, 3);
        assert.deepEqual(resumes, [captures[0].id, captures[2].id, captures[4].id]);
        assert.deepEqual(committedIntents.map(intent => intent.action), ["reload", "reload", "close"]);
        assert.deepEqual(committedIntents.map(intent => intent.ignoreCache), [false, true, false]);
        assert.deepEqual(committedIntents.map(intent => intent.id), resumes);
      }
      process.stdout.write(reading ? "Cold process read preserved the committed 2 MiB attachment and authored close content.\n"
        : "Real runtime-change reload and native cache-bypassing reload each committed a pending 2 MiB draft without closing; native Quit committed before backend stop and exited normally.\n");
    });
    try {
      const window = await windows.createMainWindow(); window.hide();
      process.stdout.write("[unload] native renderer loaded\n");
      await pets.initialize();
      await (reading ? pets.restoreMini() : pets.toggleMini());
      miniWindow = BrowserWindow.getAllWindows().find(candidate => candidate.getTitle() === "Mini");
      assert.ok(miniWindow); assert.equal(pets.getState().miniOpen, true);
      if (reading) await pets.toggleMini();
      assert.equal(miniWindow.isDestroyed(), false);
      miniVisibleAtQuit = miniWindow.isVisible();
      assert.equal(miniVisibleAtQuit, !reading);
      process.stdout.write(`[unload] real Mini retained ${miniVisibleAtQuit ? "visible" : "hidden"} until native Quit\n`);
      await window.webContents.executeJavaScript("window.oracle.ready.then(() => true)");
      process.stdout.write("[unload] renderer IndexedDB ready\n");
      if (reading) {
        assert.deepEqual(await window.webContents.executeJavaScript("window.oracle.read()"), { text: "native-close-content", size: 2 * 1024 * 1024 });
        process.stdout.write("[unload] cold persisted attachment verified\n");
      } else {
        for (const trigger of ["runtime", "native"]) {
          await window.webContents.executeJavaScript(`window.oracle.prepare(${JSON.stringify(trigger + "-reload-content")})`, true);
          process.stdout.write(`[unload] ${trigger} draft prepared\n`);
          const loaded = new Promise((resolve) => window.webContents.once("did-finish-load", resolve));
          if (trigger === "runtime") window.webContents.send("minicode:runtime:changed", { revision: ++runtime.revision });
          // Ctrl+R belongs to the native browser-page menu. Exercise the
          // actual window reload authority, including its cache-bypass intent.
          else windows.reloadWindow(window, true);
          await loaded;
          assert.equal(closedCount, 0); assert.equal(windows.getMainWindows()[0], window);
          assert.deepEqual(await window.webContents.executeJavaScript("window.oracle.read()"), { text: trigger + "-reload-content", size: 2 * 1024 * 1024 });
          assert.equal(backendStopped, false);
          process.stdout.write(`[unload] ${trigger} reload preserved the native window and committed attachment\n`);
        }
        await window.webContents.executeJavaScript("window.oracle.prepare('native-close-content')", true);
      }
      verified = true;
      process.stdout.write("[unload] requesting normal native Quit\n");
      app.quit();
    } catch (error) {
      process.stderr.write(`${error.stack || error}\n`);
      server.close(); app.exit(1);
    }
  });
} else {
  const { test } = require("node:test"), { spawn } = require("node:child_process");
  test("pending native drafts replay reload or close and survive a cold process", { timeout: 60000 }, async () => {
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-native-unload-"));
    let output = "";
    try {
      for (const mode of ["write", "read"]) {
        const env = { ...process.env, MINICODE_UNLOAD_TEST_CHILD: "1", MINICODE_UNLOAD_TEST_PROFILE: profile, MINICODE_UNLOAD_TEST_MODE: mode };
        delete env.ELECTRON_RUN_AS_NODE;
        const child = spawn(require("electron"), isolatedElectronArgs(__filename, profile), { cwd: desktopRoot, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
        child.stdout.on("data", (chunk) => { output += chunk; process.stdout.write(chunk); }); child.stderr.on("data", (chunk) => { output += chunk; process.stderr.write(chunk); });
        const timer = setTimeout(() => child.kill("SIGKILL"), 25000);
        try {
          const code = await new Promise((resolve, reject) => { child.once("error", reject); child.once("exit", resolve); });
          assert.equal(code, 0, output);
          const receipt = JSON.parse(fs.readFileSync(path.join(profile, `unload-${mode}-receipt.json`), "utf8"));
          assert.equal(receipt.verified, true); assert.equal(receipt.backendStopped, true); assert.equal(receipt.popoutDisposed, true); assert.equal(receipt.closedCount, 1);
          assert.equal(receipt.miniOpened, true); assert.equal(receipt.miniVisibleAtQuit, mode === "write");
          assert.equal(receipt.miniDisposed, true); assert.equal(receipt.releasedWindowIds.length, 1);
          if (mode === "write") {
            assert.deepEqual(receipt.actions, ["reload", "reload", "reload", "reload", "close", "close"]);
            assert.deepEqual(receipt.ignoreCache, [false, false, true, true, false, false]);
            assert.equal(new Set(receipt.captures.map(intent => intent.id)).size, 6);
            assert.equal(new Set(receipt.resumes).size, 3);
            assert.deepEqual(receipt.resumes, [receipt.captures[0].id, receipt.captures[2].id, receipt.captures[4].id]);
            assert.deepEqual(receipt.committedIntents.map(intent => intent.action), ["reload", "reload", "close"]);
            assert.deepEqual(receipt.committedIntents.map(intent => intent.ignoreCache), [false, true, false]);
            assert.deepEqual(receipt.committedIntents.map(intent => intent.id), receipt.resumes);
            assert.equal(receipt.resumedOwnIntents, true);
            assert.deepEqual(receipt.committed, { text: "native-close-content", size: 2 * 1024 * 1024 });
          }
        } finally { clearTimeout(timer); }
      }
    } finally {
      assert.equal(path.dirname(path.resolve(profile)), path.resolve(os.tmpdir()));
      fs.rmSync(profile, { recursive: true, force: true });
    }
  });
}
