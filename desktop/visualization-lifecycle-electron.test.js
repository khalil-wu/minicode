"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const electronPath = require("electron");

const DEFAULT_RT_ROOT = "/Volumes/D/MiniCode-worktrees/.minicode-runtime/b17/w8";

function buildSeatbeltProfile(rtDir, tmpDir) {
  const esc = value => String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  const rules = [
    "(version 1)",
    "(allow default)",
    "(deny user-preference-write)",
    '(deny file-write* (subpath "/Users"))',
    '(deny file-write* (subpath "/private/tmp"))',
    '(deny file-write* (subpath "/tmp"))',
    '(deny file-write* (subpath "/var/folders"))',
    `(allow file-write* (subpath "${esc(rtDir)}"))`,
  ];
  if (tmpDir && tmpDir !== path.join(rtDir, "t")) {
    rules.push(`(allow file-write* (subpath "${esc(tmpDir)}"))`);
  }
  rules.push('(allow file-write* (subpath "/dev"))', "");
  return rules.join("\n");
}

function makeRuntimeDir() {
  const base = process.env.MINICODE_TEST_RT || DEFAULT_RT_ROOT;
  fs.mkdirSync(base, { recursive: true });
  const rtDir = fs.mkdtempSync(path.join(base, "v"));
  for (const sub of ["t", "u", "d", "home", "xdg-config", "xdg-cache", "xdg-data"]) {
    fs.mkdirSync(path.join(rtDir, sub), { recursive: true });
  }
  const shortTmp = path.join(rtDir, "t").length <= 64 ? path.join(rtDir, "t") : path.join(base, "t");
  fs.mkdirSync(shortTmp, { recursive: true });
  return { rtDir, tmpDir: shortTmp };
}

test("real Electron 43.8.6 IPC test: minicode:visualization:setLifecycle CDP attach/freeze/resume/detach and ePe/ePo validation", async (t) => {
  const { rtDir, tmpDir } = makeRuntimeDir();
  const reportFile = path.join(rtDir, "report.json");
  const probeFile = path.join(rtDir, "probe.cjs");
  const sbProfilePath = path.join(rtDir, "electron.sb");
  const userDataDir = path.join(rtDir, "u");
  const diskCacheDir = path.join(rtDir, "d");
  const homeDir = path.join(rtDir, "home");

  assert.ok(tmpDir.length <= 64, `TMPDIR must be <= 64 chars for macOS sockets, got ${tmpDir.length}: ${tmpDir}`);
  assert.ok(rtDir.startsWith("/Volumes/D/"), `runtime dir must be on /Volumes/D, got ${rtDir}`);

  t.after(() => {
    fs.rmSync(rtDir, { recursive: true, force: true });
  });

  const sandboxServicesPath = require.resolve("./sandbox-services");
  const ipcHandlersPath = require.resolve("./ipc-handlers");
  const preloadPath = require.resolve("./preload");

  fs.writeFileSync(probeFile, `
const fs = require("node:fs");
const path = require("node:path");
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

app.setPath("userData", ${JSON.stringify(userDataDir)});
app.setPath("sessionData", ${JSON.stringify(userDataDir)});
app.setPath("cache", ${JSON.stringify(diskCacheDir)});
registerSandboxSchemes(protocol);

app.whenReady().then(async () => {
  report.userData = app.getPath("userData");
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

  ipcHandlers.init({
    getWindowForSender: sender => sender === win.webContents ? win : sender === secondaryWin.webContents ? secondaryWin : null,
    getWindowRecord: () => ({ windowInstanceId: "viz-lifecycle-ipc-test" }),
    getRuntimeConfig: () => ({ apiBaseUrl: "http://127.0.0.1:8799", wsBaseUrl: "ws://127.0.0.1:8799" }),
    getMcpAppSandbox: () => services.mcpAppSandbox,
    getVisualizationSandbox: () => services.visualizations,
  });
  ipcHandlers.registerIpcHandlers();

  services.attachOwner(win.webContents);
  services.attachOwner(secondaryWin.webContents);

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
  secondaryWin.destroy();
  win.destroy();
  app.quit();
}).catch(err => {
  report.exceptions.push(String(err && err.stack || err));
  writeReport();
  app.exit(1);
});
`, "utf8");

  const env = {
    ...process.env,
    HOME: homeDir,
    CFFIXED_USER_HOME: homeDir,
    TMPDIR: tmpDir,
    TMP: tmpDir,
    TEMP: tmpDir,
    XDG_CONFIG_HOME: path.join(rtDir, "xdg-config"),
    XDG_CACHE_HOME: path.join(rtDir, "xdg-cache"),
    XDG_DATA_HOME: path.join(rtDir, "xdg-data"),
    MINICODE_USER_DATA_DIR: userDataDir,
    MINICODE_CREDENTIALS_STORE: "file",
    CODEX_CREDENTIALS_STORE: "file",
    PYTHON_KEYRING_BACKEND: "keyring.backends.null.Keyring",
    ELECTRON_ENABLE_LOGGING: "1",
  };
  delete env.ELECTRON_RUN_AS_NODE;

  const electronArgs = [
    "--disable-gpu",
    "--no-sandbox",
    `--user-data-dir=${userDataDir}`,
    `--disk-cache-dir=${diskCacheDir}`,
    probeFile,
  ];

  let spawnCmd = electronPath;
  let spawnArgs = electronArgs;
  if (process.platform === "darwin" && fs.existsSync("/usr/bin/sandbox-exec")) {
    fs.writeFileSync(sbProfilePath, buildSeatbeltProfile(rtDir, tmpDir), "utf8");
    spawnCmd = "/usr/bin/sandbox-exec";
    spawnArgs = ["-f", sbProfilePath, electronPath, ...electronArgs];
  }

  const child = spawn(spawnCmd, spawnArgs, {
    cwd: __dirname,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => {
    if (child.exitCode === null) {
      try { child.kill("SIGKILL"); } catch {}
    }
  });

  let stderr = "";
  let stdout = "";
  child.stdout.on("data", chunk => { stdout += chunk.toString(); });
  child.stderr.on("data", chunk => { stderr += chunk.toString(); });

  const [code] = await once(child, "close");
  assert.ok(fs.existsSync(reportFile), `Electron exited ${code} without reportFile; stdout=${stdout} stderr=${stderr}`);
  const report = JSON.parse(fs.readFileSync(reportFile, "utf8"));
  assert.equal(code, 0, `Electron exited ${code}: ${JSON.stringify(report, null, 2)}\nstderr=${stderr}`);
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
