"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createVisualizationRuntime, runVisualizationProbe } = require("../support/visualization-runtime");

test("real Electron 43.8.6 IPC test: minicode:visualization:setLifecycle CDP attach/freeze/resume/detach, ePe/ePo, cross-origin IPC rejection, and zero leftover sockets", async (t) => {
  const runtime = createVisualizationRuntime(t, "vl-");
  const { rtDir, userDataDir, diskCacheDir } = runtime;
  const reportFile = path.join(rtDir, "report.json");
  const probeFile = path.join(rtDir, "probe.cjs");
  const subframePreloadFile = path.join(rtDir, "subframe-preload.cjs");

  fs.writeFileSync(
    subframePreloadFile,
    `const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("__TEST_IPC__", {
  invoke: (channel, ...args) => ipcRenderer.invoke(channel, ...args),
});
`,
    "utf8",
  );

  const sandboxServicesPath = require.resolve("../../sandbox-services");
  const ipcHandlersPath = require.resolve("../../ipc-handlers");
  const preloadPath = require.resolve("../../preload");

  fs.writeFileSync(probeFile, `
const fs = require("node:fs");
const http = require("node:http");
const { app, BrowserWindow, session, protocol, ipcMain } = require("electron");
const { createSandboxServices, registerSandboxSchemes } = require(${JSON.stringify(sandboxServicesPath)});
const ipcHandlers = require(${JSON.stringify(ipcHandlersPath)});

const reportFile = ${JSON.stringify(reportFile)};
const report = {
  electronVersion: process.versions.electron,
  userData: "",
  exceptions: [],
  logs: [],
  steps: {},
};
const writeReport = () => fs.writeFileSync(reportFile, JSON.stringify(report, null, 2));
process.on("uncaughtException", err => {
  report.exceptions.push(String(err && err.stack || err));
  writeReport();
});

const capturedHandlers = new Map();
const origHandle = ipcMain.handle.bind(ipcMain);
ipcMain.handle = (channel, listener) => {
  capturedHandlers.set(channel, listener);
  return origHandle(channel, listener);
};

app.setPath("userData", ${JSON.stringify(userDataDir)});
app.setPath("sessionData", ${JSON.stringify(userDataDir)});
app.setPath("cache", ${JSON.stringify(diskCacheDir)});
registerSandboxSchemes(protocol);

app.whenReady().then(async () => {
  report.userData = app.getPath("userData");
  const server = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end("<!doctype html><html><body>cross-origin-iframe</body></html>");
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = server.address().port;
  const crossOriginUrl = "http://127.0.0.1:" + port + "/cross-origin-frame";

  const services = createSandboxServices({
    session,
    ipcMain,
    userDataDir: report.userData,
    logger: msg => { report.logs.push(msg); writeReport(); },
  });

  const win = new BrowserWindow({
    show: false,
    webPreferences: {
      preload: ${JSON.stringify(preloadPath)},
      webviewTag: true,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  const secondaryWin = new BrowserWindow({
    show: false,
    webPreferences: {
      preload: ${JSON.stringify(preloadPath)},
      webviewTag: true,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  const subframeWin = new BrowserWindow({
    show: false,
    webPreferences: {
      preload: ${JSON.stringify(subframePreloadFile)},
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: true,
      sandbox: true,
    },
  });

  ipcHandlers.init({
    getWindowForSender: sender => (
      sender === win.webContents ? win
      : sender === secondaryWin.webContents ? secondaryWin
      : sender === subframeWin.webContents ? subframeWin
      : null
    ),
    getWindowRecord: () => ({ windowInstanceId: "viz-lifecycle-ipc-test" }),
    getRuntimeConfig: () => ({ apiBaseUrl: "http://127.0.0.1:8799", wsBaseUrl: "ws://127.0.0.1:8799" }),
    getMcpAppSandbox: () => services.mcpAppSandbox,
    getVisualizationSandbox: () => services.visualizations,
  });
  ipcHandlers.registerIpcHandlers();

  services.attachOwner(win.webContents);
  services.attachOwner(secondaryWin.webContents);
  services.attachOwner(subframeWin.webContents);

  try {
    let attachedGuest = null;
    const loadedPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("webview load timeout")), 15000);
      win.webContents.on("did-attach-webview", (_event, guest) => {
        attachedGuest = guest;
        guest.on("did-finish-load", () => {
          clearTimeout(timer);
          resolve(guest);
        });
        guest.on("did-fail-load", (_event, code, desc, url, isMainFrame) => {
          if (isMainFrame) {
            clearTimeout(timer);
            reject(new Error("did-fail-load " + code + " " + desc + " " + url));
          }
        });
      });
    });

    await win.loadURL("data:text/html,<!doctype html><html><body>viz-lifecycle-host</body></html>");
    await secondaryWin.loadURL("data:text/html,<!doctype html><html><body>viz-lifecycle-other</body></html>");
    await subframeWin.loadURL("data:text/html,<!doctype html><html><body>viz-lifecycle-subframe-host</body></html>");

    // 1) ePe validation via real IPC: legacy/malformed sandboxId must be rejected
    const invalidSandboxIds = [
      "codex-inline-visualization-0123456789abcdef",
      "sb-legacy",
      "visualization-0123456789ABCDEF",
      "visualization-short",
    ];
    report.steps.invalidPrepareResults = [];
    for (const sandboxId of invalidSandboxIds) {
      const res = await win.webContents.executeJavaScript(\`
        window.__MINICODE_RUNTIME__.desktop.visualizationSandbox.prepare({
          sandboxId: \${JSON.stringify(sandboxId)},
          initId: "init-epe-check",
          scopeId: "thread-epe",
          locale: "en-US",
        }).then(() => ({ ok: true }), err => ({ ok: false, message: String(err && err.message || err) }))
      \`);
      report.steps.invalidPrepareResults.push({ sandboxId, ...res });
    }

    // 2) Prepare valid visualization & mount real <webview>
    const viz = await win.webContents.executeJavaScript(\`
      window.__MINICODE_RUNTIME__.desktop.visualizationSandbox.prepare({
        sandboxId: "visualization-0123456789abcdef",
        initId: "init-real-ipc-1",
        scopeId: "thread-real-ipc-1",
        locale: "en-US",
      })
    \`);
    report.steps.prepared = { id: viz.id, sandboxId: viz.sandboxId, origin: viz.origin };

    await win.webContents.executeJavaScript(\`
      const wv = document.createElement("webview");
      wv.id = "viz-wv";
      wv.setAttribute("partition", \${JSON.stringify(viz.partition)});
      wv.setAttribute("src", \${JSON.stringify(viz.src)});
      document.body.appendChild(wv);
    \`);

    const guest = await loadedPromise;
    report.steps.guestLoadedUrl = guest.getURL();
    report.steps.attachedBeforeFreeze = guest.debugger.isAttached();

    // 3) Invalid lifecycle state via real IPC must reject
    report.steps.invalidState = await win.webContents.executeJavaScript(\`
      window.__MINICODE_RUNTIME__.desktop.visualizationSandbox.setLifecycle(\${JSON.stringify(viz.id)}, "paused")
        .then(() => ({ ok: true }), err => ({ ok: false, message: String(err && err.message || err) }))
    \`);

    // 4) Cross-window ownership check: secondaryWin cannot freeze win's visualization
    report.steps.otherWindowFreeze = await secondaryWin.webContents.executeJavaScript(\`
      window.__MINICODE_RUNTIME__.desktop.visualizationSandbox.setLifecycle(\${JSON.stringify(viz.id)}, "frozen")
    \`);
    report.steps.attachedAfterOtherWindow = guest.debugger.isAttached();

    // 4b) Cross-origin iframe sender rejection (ERR_UNTRUSTED_IPC_SENDER) inside real Electron window
    const loadIframe = (targetWin, src) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("iframe load timeout for " + src)), 10000);
      const cleanup = () => {
        clearTimeout(timer);
        targetWin.webContents.removeListener("did-frame-finish-load", onLoad);
        targetWin.webContents.removeListener("did-fail-load", onFail);
      };
      const onLoad = (_event, isMainFrame, frameProcessId, frameRoutingId) => {
        if (!isMainFrame) {
          cleanup();
          const frame = targetWin.webContents.mainFrame.frames.find(
            f => f.processId === frameProcessId && f.routingId === frameRoutingId,
          ) || targetWin.webContents.mainFrame.frames.find(f => f.url === src);
          resolve(frame || null);
        }
      };
      const onFail = (_event, code, desc, url, isMainFrame) => {
        if (!isMainFrame) {
          cleanup();
          reject(new Error("iframe did-fail-load " + code + " " + desc + " " + url));
        }
      };
      targetWin.webContents.on("did-frame-finish-load", onLoad);
      targetWin.webContents.on("did-fail-load", onFail);
      targetWin.webContents.executeJavaScript(\`
        const f = document.createElement("iframe");
        f.src = \${JSON.stringify(src)};
        document.body.appendChild(f);
      \`).catch(err => {
        cleanup();
        reject(err);
      });
    });

    const prodSubframe = await loadIframe(win, crossOriginUrl);
    if (!prodSubframe) throw new Error("Failed to locate cross-origin iframe in main window");
    const prodBridgeType = await prodSubframe.executeJavaScript("typeof window.__MINICODE_RUNTIME__");
    const setLifecycleHandler = capturedHandlers.get("minicode:visualization:setLifecycle");
    if (typeof setLifecycleHandler !== "function") {
      throw new Error("Missing captured minicode:visualization:setLifecycle handler");
    }
    let directReject = null;
    try {
      await setLifecycleHandler({ sender: win.webContents, senderFrame: prodSubframe }, viz.id, "frozen");
      directReject = { ok: true };
    } catch (err) {
      directReject = {
        ok: false,
        code: err && err.code || null,
        message: String(err && err.message || err),
      };
    }
    const attachedAfterDirectSubframe = guest.debugger.isAttached();

    const ipcSubframe = await loadIframe(subframeWin, crossOriginUrl);
    if (!ipcSubframe) throw new Error("Failed to locate cross-origin iframe in subframeWin");
    const ownedSubframeViz = await subframeWin.webContents.executeJavaScript(\`
      window.__TEST_IPC__.invoke("minicode:visualization:prepare", {
        sandboxId: "visualization-1111222233334444",
        initId: "init-xo-subframe",
        scopeId: "thread-xo-subframe",
        locale: "en-US",
      })
    \`);
    const wireSubframeReject = await ipcSubframe.executeJavaScript(\`
      window.__TEST_IPC__.invoke("minicode:visualization:setLifecycle", \${JSON.stringify(ownedSubframeViz.id)}, "frozen")
        .then(() => ({ ok: true }), err => ({ ok: false, message: String(err && err.message || err) }))
    \`);
    const attachedAfterWireSubframe = guest.debugger.isAttached();
    await subframeWin.webContents.executeJavaScript(
      \`window.__TEST_IPC__.invoke("minicode:visualization:release", \${JSON.stringify(ownedSubframeViz.id)})\`,
    );

    report.steps.crossOriginSubframeCheck = {
      mainOrigin: win.webContents.mainFrame.origin,
      prodSubframeOrigin: prodSubframe.origin,
      prodSubframeUrl: prodSubframe.url,
      prodSubframeIsMainFrame: prodSubframe === win.webContents.mainFrame,
      prodBridgeType,
      directReject,
      attachedAfterDirectSubframe,
      ipcSubframeOrigin: ipcSubframe.origin,
      ipcSubframeIsMainFrame: ipcSubframe === subframeWin.webContents.mainFrame,
      wireSubframeReject,
      attachedAfterWireSubframe,
    };

    // 5) Real CDP freeze -> idempotent freeze -> resume (active) detaches debugger
    const dbgDetachEvents = [];
    guest.debugger.on("detach", (_e, reason) => dbgDetachEvents.push(reason));

    report.steps.freeze1 = await win.webContents.executeJavaScript(\`
      window.__MINICODE_RUNTIME__.desktop.visualizationSandbox.setLifecycle(\${JSON.stringify(viz.id)}, "frozen")
    \`);
    report.steps.attachedAfterFreeze1 = guest.debugger.isAttached();

    report.steps.freeze2 = await win.webContents.executeJavaScript(\`
      window.__MINICODE_RUNTIME__.desktop.visualizationSandbox.setLifecycle(\${JSON.stringify(viz.id)}, "frozen")
    \`);
    report.steps.attachedAfterFreeze2 = guest.debugger.isAttached();

    report.steps.active1 = await win.webContents.executeJavaScript(\`
      window.__MINICODE_RUNTIME__.desktop.visualizationSandbox.setLifecycle(\${JSON.stringify(viz.id)}, "active")
    \`);
    report.steps.attachedAfterActive1 = guest.debugger.isAttached();

    // 6) Second cycle: re-freeze and resume cleanly
    report.steps.freeze3 = await win.webContents.executeJavaScript(\`
      window.__MINICODE_RUNTIME__.desktop.visualizationSandbox.setLifecycle(\${JSON.stringify(viz.id)}, "frozen")
    \`);
    report.steps.attachedAfterFreeze3 = guest.debugger.isAttached();
    report.steps.active2 = await win.webContents.executeJavaScript(\`
      window.__MINICODE_RUNTIME__.desktop.visualizationSandbox.setLifecycle(\${JSON.stringify(viz.id)}, "active")
    \`);
    report.steps.attachedAfterActive2 = guest.debugger.isAttached();

    // 7) ePo validation against real loaded guest: spoofed getURL must be rejected without attaching CDP
    const realGetURL = guest.getURL.bind(guest);
    guest.getURL = () => viz.src.replace("initId=init-real-ipc-1", "initId=spoofed-init");
    report.steps.spoofedInitIdFreeze = await win.webContents.executeJavaScript(\`
      window.__MINICODE_RUNTIME__.desktop.visualizationSandbox.setLifecycle(\${JSON.stringify(viz.id)}, "frozen")
    \`);
    report.steps.attachedAfterSpoofedInitId = guest.debugger.isAttached();

    guest.getURL = () => viz.src.replace("app=skybridge", "app=other");
    report.steps.spoofedAppFreeze = await win.webContents.executeJavaScript(\`
      window.__MINICODE_RUNTIME__.desktop.visualizationSandbox.setLifecycle(\${JSON.stringify(viz.id)}, "frozen")
    \`);
    report.steps.attachedAfterSpoofedApp = guest.debugger.isAttached();
    guest.getURL = realGetURL;

    // 8) Re-freeze once more and destroy guest/windows cleanly
    report.steps.freezeBeforeDestroy = await win.webContents.executeJavaScript(\`
      window.__MINICODE_RUNTIME__.desktop.visualizationSandbox.setLifecycle(\${JSON.stringify(viz.id)}, "frozen")
    \`);
    report.steps.attachedBeforeDestroy = guest.debugger.isAttached();

    // 9) Also verify local-network-visualization-<16hex> passes ePe + ePo check on real prepare/release
    const localViz = await win.webContents.executeJavaScript(\`
      window.__MINICODE_RUNTIME__.desktop.visualizationSandbox.prepare({
        sandboxId: "local-network-visualization-abcdef0123456789",
        initId: "init-local-ipc",
        scopeId: "thread-local-ipc",
        locale: "en-US",
      })
    \`);
    report.steps.localVizPrepared = { sandboxId: localViz.sandboxId, ok: Boolean(localViz.id) };
    await win.webContents.executeJavaScript(\`window.__MINICODE_RUNTIME__.desktop.visualizationSandbox.release(\${JSON.stringify(localViz.id)})\`);

    report.steps.detachEventCount = dbgDetachEvents.length;
    report.steps.diagnostics = await win.webContents.executeJavaScript(\`
      window.__MINICODE_RUNTIME__.desktop.visualizationSandbox.getDiagnostics(\${JSON.stringify(viz.id)})
    \`);

    await win.webContents.executeJavaScript(\`window.__MINICODE_RUNTIME__.desktop.visualizationSandbox.release(\${JSON.stringify(viz.id)})\`);
    report.steps.activeSessionsAfterRelease = services.visualizations.getActiveSessionCount();
    writeReport();
  } finally {
    await new Promise(resolve => server.close(() => resolve()));
    if (!subframeWin.isDestroyed()) subframeWin.destroy();
    if (!secondaryWin.isDestroyed()) secondaryWin.destroy();
    if (!win.isDestroyed()) win.destroy();
  }
  app.quit();
}).catch(err => {
  report.exceptions.push(String(err && err.stack || err));
  writeReport();
  app.exit(1);
});
`, "utf8");

  const { report } = await runVisualizationProbe(runtime, probeFile, reportFile);
  assert.equal(report.electronVersion, "43.8.6");
  assert.equal(report.userData, userDataDir);
  assert.deepEqual(report.exceptions, []);
  assert.equal(report.logs.some(msg => msg.includes("attach_unmatched")), false, JSON.stringify(report.logs));

  // ePe validation
  assert.equal(report.steps.invalidPrepareResults.length, 4);
  for (const item of report.steps.invalidPrepareResults) {
    assert.equal(item.ok, false, `prepare should reject ${item.sandboxId}`);
  }
  assert.equal(report.steps.localVizPrepared.ok, true);
  assert.equal(report.steps.localVizPrepared.sandboxId, "local-network-visualization-abcdef0123456789");

  // Guest loaded real minicode-visualization:// origin
  assert.match(report.steps.guestLoadedUrl, /^minicode-visualization:\/\/codex-inline-visualization-[0-9a-f]{16}\//);
  assert.equal(report.steps.attachedBeforeFreeze, false);

  // Invalid state + cross-window rejection
  assert.equal(report.steps.invalidState.ok, false);
  assert.deepEqual(report.steps.otherWindowFreeze, { ok: false, reason: "not_found" });
  assert.equal(report.steps.attachedAfterOtherWindow, false);

  // Cross-origin iframe sender rejection (ERR_UNTRUSTED_IPC_SENDER)
  const xo = report.steps.crossOriginSubframeCheck;
  assert.ok(xo, "expected crossOriginSubframeCheck report");
  assert.equal(xo.prodSubframeIsMainFrame, false);
  assert.notEqual(xo.prodSubframeOrigin, xo.mainOrigin);
  assert.match(xo.prodSubframeUrl, /^http:\/\/127\.0\.0\.1:\d+\/cross-origin-frame$/);
  assert.equal(xo.prodBridgeType, "undefined", "production window must not expose __MINICODE_RUNTIME__ to cross-origin iframe");
  assert.deepEqual(xo.directReject.ok, false);
  assert.equal(xo.directReject.code, "ERR_UNTRUSTED_IPC_SENDER");
  assert.match(xo.directReject.message, /Untrusted IPC sender for minicode:visualization:setLifecycle/);
  assert.equal(xo.attachedAfterDirectSubframe, false);
  assert.equal(xo.ipcSubframeIsMainFrame, false);
  assert.notEqual(xo.ipcSubframeOrigin, xo.mainOrigin);
  assert.equal(xo.wireSubframeReject.ok, false);
  assert.match(xo.wireSubframeReject.message, /Untrusted IPC sender for minicode:visualization:setLifecycle/);
  assert.equal(xo.attachedAfterWireSubframe, false);

  // Real CDP attach/freeze/idempotent-freeze/active-detach cycles
  assert.deepEqual(report.steps.freeze1, { ok: true, state: "frozen" });
  assert.equal(report.steps.attachedAfterFreeze1, true);
  assert.deepEqual(report.steps.freeze2, { ok: true, state: "frozen" });
  assert.equal(report.steps.attachedAfterFreeze2, true);
  assert.deepEqual(report.steps.active1, { ok: true, state: "active" });
  assert.equal(report.steps.attachedAfterActive1, false);

  assert.deepEqual(report.steps.freeze3, { ok: true, state: "frozen" });
  assert.equal(report.steps.attachedAfterFreeze3, true);
  assert.deepEqual(report.steps.active2, { ok: true, state: "active" });
  assert.equal(report.steps.attachedAfterActive2, false);

  // ePo validation against real guest URL
  assert.deepEqual(report.steps.spoofedInitIdFreeze, { ok: false, reason: "untrusted_guest", state: "frozen" });
  assert.equal(report.steps.attachedAfterSpoofedInitId, false);
  assert.deepEqual(report.steps.spoofedAppFreeze, { ok: false, reason: "untrusted_guest", state: "frozen" });
  assert.equal(report.steps.attachedAfterSpoofedApp, false);

  // Clean destroy + detach events + release
  assert.deepEqual(report.steps.freezeBeforeDestroy, { ok: true, state: "frozen" });
  assert.equal(report.steps.attachedBeforeDestroy, true);
  assert.equal(report.steps.detachEventCount, 2, "expected 2 CDP detach events (active1 + active2)");
  assert.equal(report.steps.activeSessionsAfterRelease, 0);
});
