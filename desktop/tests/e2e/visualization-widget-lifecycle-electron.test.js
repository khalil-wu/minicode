"use strict";
const { desktopRoot } = require("../support/desktop");

const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const electronPath = require("electron");

function assertDVolumePath(targetPath, label) {
  const resolved = path.resolve(targetPath);
  let checkPath = resolved;
  while (!fs.existsSync(checkPath)) {
    const parent = path.dirname(checkPath);
    if (parent === checkPath) break;
    checkPath = parent;
  }
  const realCheck = fs.realpathSync(checkPath);
  const realResolved = checkPath === resolved
    ? realCheck
    : path.join(realCheck, path.relative(checkPath, resolved));
  if (!realResolved.startsWith("/Volumes/D/")) {
    throw new Error(`${label} must reside on /Volumes/D/ (refusing ${realResolved}). Set MINICODE_TEST_RT or TMPDIR to a short ASCII directory on /Volumes/D/.`);
  }
  return realResolved;
}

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

function createUniqueShortDir(base, maxLen) {
  const available = maxLen - base.length - 1;
  if (available < 1) {
    throw new Error(`TMPDIR base is too long to create a unique subdir <= ${maxLen} chars: ${base}`);
  }
  const hexLen = Math.min(4, Math.max(1, available - 1));
  const prefix = available >= 2 ? "s" : "";
  for (let i = 0; i < 64; i += 1) {
    const suffix = crypto.randomBytes(Math.ceil(hexLen / 2)).toString("hex").slice(0, hexLen);
    const candidate = path.join(base, `${prefix}${suffix}`);
    try {
      fs.mkdirSync(candidate, { recursive: false });
      return candidate;
    } catch (err) {
      if (!err || err.code !== "EEXIST") throw err;
    }
  }
  throw new Error(`Failed to create unique short temp dir under ${base}`);
}

function makeRuntimeDir() {
  const rawBase = process.env.MINICODE_TEST_RT || process.env.TMPDIR || os.tmpdir();
  if (!rawBase) {
    throw new Error("Missing runtime base directory: set MINICODE_TEST_RT or TMPDIR to a short ASCII directory on /Volumes/D/.");
  }
  const base = assertDVolumePath(rawBase, "MINICODE_TEST_RT/TMPDIR");
  const createdParents = [];
  let cursor = base;
  while (!fs.existsSync(cursor)) {
    createdParents.push(cursor);
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  fs.mkdirSync(base, { recursive: true });
  const rtDir = fs.mkdtempSync(path.join(base, "vw-"));
  for (const sub of ["t", "u", "d", "home", "xdg-config", "xdg-cache", "xdg-data"]) {
    fs.mkdirSync(path.join(rtDir, sub), { recursive: true });
  }
  const nestedTmp = path.join(rtDir, "t");
  const isNestedValid = Buffer.byteLength(nestedTmp, "utf8") <= 64 && /^[\x20-\x7e]+$/.test(nestedTmp);
  const tmpDir = isNestedValid ? nestedTmp : createUniqueShortDir(base, 64);
  const ownTmpDir = !isNestedValid;
  return { rtDir, tmpDir, ownTmpDir, createdParents };
}

function findSocketFiles(rootDir) {
  const found = [];
  if (!rootDir || !fs.existsSync(rootDir)) return found;
  const stack = [rootDir];
  while (stack.length > 0) {
    const current = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      if (entry.isSocket() || entry.name.endsWith(".sock")) {
        found.push(fullPath);
      } else if (entry.isDirectory() && !entry.isSymbolicLink()) {
        stack.push(fullPath);
      }
    }
  }
  return found;
}

async function runWidgetLifecycleProbe(t, { initialVisible, domToggle = null, sandboxId, initId, scopeId }) {
  const { rtDir, tmpDir, ownTmpDir, createdParents } = makeRuntimeDir();
  const reportFile = path.join(rtDir, "report.json");
  const probeFile = path.join(rtDir, "probe.cjs");
  const hostHtmlFile = path.join(rtDir, "host.html");
  const sbProfilePath = path.join(rtDir, "electron.sb");
  const userDataDir = path.join(rtDir, "u");
  const diskCacheDir = path.join(rtDir, "d");
  const homeDir = path.join(rtDir, "home");

  assert.ok(Buffer.byteLength(tmpDir, "utf8") <= 64, `TMPDIR must be <= 64 bytes for macOS sockets, got ${Buffer.byteLength(tmpDir, "utf8")}: ${tmpDir}`);
  assert.ok(/^[\x20-\x7e]+$/.test(tmpDir), `TMPDIR must be ASCII, got: ${tmpDir}`);
  assert.ok(rtDir.startsWith("/Volumes/D/"), `runtime dir must be on /Volumes/D, got ${rtDir}`);

  t.after(() => {
    fs.rmSync(rtDir, { recursive: true, force: true });
    if (ownTmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
    for (const dir of createdParents) {
      try {
        fs.rmdirSync(dir);
      } catch {
        break;
      }
    }
  });

  // Minimal host page that accepts the real minicode:visualization:host-init MessageChannel ports,
  // mounts an interactive widget via runWidgetCode, and records widget heartbeats/events.
  fs.writeFileSync(hostHtmlFile, `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Viz Widget Host</title></head>
<body>
<script>
window.__widgetTicks = [];
window.__widgetEvents = [];
window.__widgetRunEvents = [];
window.__widgetInitReady = null;
window.__widgetPortMap = null;

function callPort(port, methodArgs) {
  port.start();
  return new Promise((resolve, reject) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = ev => {
      const [kind, val] = ev.data;
      port1.close();
      if (kind === "RESOLVE") resolve(val);
      else reject(val);
    };
    port.postMessage(["CALL", ...methodArgs], [port2]);
  });
}

function makeGeneratorEndpoints() {
  const names = ["next", "return", "throw", "asyncDispose"];
  const local = {};
  const remote = {};
  for (const name of names) {
    const ch = new MessageChannel();
    local[name] = ch.port1;
    remote[name] = ch.port2;
  }
  return { local, remote };
}

window.__startWidget = (widgetHtml) => new Promise((resolve, reject) => {
  const runPort = window.__widgetPortMap?.runWidgetCode;
  if (!runPort) { reject(new Error("Missing runWidgetCode port")); return; }
  const { local, remote } = makeGeneratorEndpoints();
  runPort.start();
  runPort.postMessage(["GENERATOR_GENERATE", remote, {
    widgetId: "w8-interactive-widget",
    html: widgetHtml,
    displayMode: "inline",
    maxWidth: 640,
    maxHeight: 400,
    theme: "dark",
    disableNetwork: true,
    disableNetworkRequests: true,
    disableExternalNavigation: true,
  }], Object.values(remote));

  let finished = false;
  const pump = async () => {
    try {
      while (true) {
        const res = await callPort(local.next, []);
        if (res.done) break;
        window.__widgetRunEvents.push(res.value);
        if (res.value && res.value.type === "run_complete" && !finished) {
          finished = true;
          resolve(res.value);
        }
      }
      if (!finished) {
        finished = true;
        resolve({ type: "done" });
      }
    } catch (err) {
      if (!finished) {
        finished = true;
        reject(err);
      }
    }
  };
  void pump();
});

window.addEventListener("message", event => {
  const data = event.data;
  if (!data || data.type !== "init" || !Array.isArray(data.portNames)) return;
  const ports = event.ports || [];
  if (ports.length !== data.portNames.length + 1) return;
  const map = {};
  data.portNames.forEach((name, idx) => { map[name] = ports[idx]; });
  const replyPort = ports[data.portNames.length];

  const updateCh = new MessageChannel();
  updateCh.port1.onmessage = ev => {
    const [kind, _widgetId, state] = ev.data || [];
    const responsePort = ev.ports && ev.ports[0];
    if (kind === "CALL") {
      if (state && typeof state === "object") {
        window.__widgetTicks.push({ hostTs: Date.now(), ...state });
        if (state.event) window.__widgetEvents.push({ hostTs: Date.now(), ...state });
      }
      if (responsePort) {
        responsePort.postMessage(["RESOLVE", undefined]);
        responsePort.close();
      }
    }
  };
  updateCh.port1.start();
  replyPort.postMessage({ updateWidgetState: updateCh.port2 }, [updateCh.port2]);
  replyPort.close();

  window.__widgetPortMap = map;
  window.__widgetInitReady = { sandboxId: data.sandboxId, initId: data.initId, portCount: data.portNames.length };
});
</script>
</body>
</html>`, "utf8");

  const sandboxServicesPath = require.resolve("../../sandbox-services");
  const ipcHandlersPath = require.resolve("../../ipc-handlers");
  const preloadPath = require.resolve("../../preload");

  const widgetHtml = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>W8 Lifecycle Widget</title></head>
<body>
  <button id="inc" type="button">Inc</button>
  <span id="out">0</span>
  <script>
    let clicks = 0;
    let intervalCount = 0;
    let rafCount = 0;
    let timeoutCount = 0;
    let freezeEvents = 0;
    let resumeEvents = 0;

    function report(kind, extra) {
      try {
        window.openai.setWidgetState(Object.assign({
          kind,
          clicks,
          intervalCount,
          rafCount,
          timeoutCount,
          freezeEvents,
          resumeEvents,
          visibilityState: document.visibilityState,
          perfNow: Math.round(performance.now()),
        }, extra || {})).catch(() => {});
      } catch {}
    }

    document.addEventListener("visibilitychange", () => {
      report("visibilitychange", { event: "visibilitychange" });
    });

    document.getElementById("inc").addEventListener("click", () => {
      clicks += 1;
      document.getElementById("out").textContent = String(clicks);
      report("click", { event: "click" });
    });

    document.addEventListener("freeze", () => {
      freezeEvents += 1;
      report("lifecycle", { event: "freeze" });
    });

    document.addEventListener("resume", () => {
      resumeEvents += 1;
      report("lifecycle", { event: "resume" });
    });

    setInterval(() => {
      intervalCount += 1;
      report("interval");
    }, 25);

    const onFrame = () => {
      rafCount += 1;
      if (rafCount % 2 === 0 || rafCount <= 4) {
        report("raf");
      }
      requestAnimationFrame(onFrame);
    };
    requestAnimationFrame(onFrame);

    window.addEventListener("message", ev => {
      if (ev.data === "schedule-timeout") {
        setTimeout(() => {
          timeoutCount += 1;
          report("timeout", { event: "timeout" });
        }, 80);
      } else if (ev.data === "click-inc") {
        document.getElementById("inc").click();
      }
    });

    // Self-click once on startup and emit one real console.warn to exercise Electron 43 console-message listener.
    queueMicrotask(() => {
      console.warn("w8-console-probe-${initId}");
      document.getElementById("inc").click();
    });
  </script>
</body>
</html>`;

  fs.writeFileSync(probeFile, `
const fs = require("node:fs");
const { app, BrowserWindow, session, protocol, ipcMain } = require("electron");
const { createSandboxServices, registerSandboxSchemes } = require(${JSON.stringify(sandboxServicesPath)});
const ipcHandlers = require(${JSON.stringify(ipcHandlersPath)});

const reportFile = ${JSON.stringify(reportFile)};
const widgetHtml = ${JSON.stringify(widgetHtml)};
const initialVisible = ${JSON.stringify(initialVisible)};
const domToggle = ${JSON.stringify(domToggle)};
const sandboxId = ${JSON.stringify(sandboxId)};
const initId = ${JSON.stringify(initId)};
const scopeId = ${JSON.stringify(scopeId)};
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const report = {
  electronVersion: process.versions.electron,
  initialVisible,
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
    width: 800,
    height: 600,
    opacity: 0,
    focusable: false,
    skipTaskbar: true,
    webPreferences: {
      preload: ${JSON.stringify(preloadPath)},
      webviewTag: true,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });

  ipcHandlers.init({
    getWindowForSender: sender => (sender === win.webContents ? win : null),
    getWindowRecord: () => ({ windowInstanceId: "viz-widget-lifecycle-test" }),
    getRuntimeConfig: () => ({ apiBaseUrl: "http://127.0.0.1:8799", wsBaseUrl: "ws://127.0.0.1:8799" }),
    getMcpAppSandbox: () => services.mcpAppSandbox,
    getVisualizationSandbox: () => services.visualizations,
  });
  ipcHandlers.registerIpcHandlers();
  services.attachOwner(win.webContents);

  try {
    let guest = null;
    const loadedPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("webview load timeout")), 15000);
      win.webContents.on("did-attach-webview", (_event, attachedGuest) => {
        guest = attachedGuest;
        attachedGuest.on("did-finish-load", () => {
          clearTimeout(timer);
          resolve(attachedGuest);
        });
        attachedGuest.on("did-fail-load", (_event, code, desc, url, isMainFrame) => {
          if (isMainFrame) {
            clearTimeout(timer);
            reject(new Error("did-fail-load " + code + " " + desc + " " + url));
          }
        });
      });
    });

    await win.loadFile(${JSON.stringify(hostHtmlFile)});
    if (initialVisible) {
      win.showInactive();
    }

    const viz = await win.webContents.executeJavaScript(\`
      window.__MINICODE_RUNTIME__.desktop.visualizationSandbox.prepare({
        sandboxId: \${JSON.stringify(sandboxId)},
        initId: \${JSON.stringify(initId)},
        scopeId: \${JSON.stringify(scopeId)},
        locale: "en-US",
        disableNetwork: true,
      })
    \`);
    report.steps.prepared = { id: viz.id, sandboxId: viz.sandboxId, origin: viz.origin, initialVisible, windowVisible: win.isVisible() };

    await win.webContents.executeJavaScript(\`
      const wv = document.createElement("webview");
      wv.id = "viz-wv";
      wv.style.width = "640px";
      wv.style.height = "400px";
      wv.setAttribute("partition", \${JSON.stringify(viz.partition)});
      wv.setAttribute("src", \${JSON.stringify(viz.src)});
      document.body.appendChild(wv);
    \`);

    await loadedPromise;
    // Wait for bootstrap.js -> visualization-preload -> IPC -> host-init MessageChannel handshake
    const initDeadline = Date.now() + 10000;
    let initReady = null;
    while (Date.now() < initDeadline) {
      initReady = await win.webContents.executeJavaScript("window.__widgetInitReady");
      if (initReady) break;
      await sleep(25);
    }
    if (!initReady) throw new Error("Timed out waiting for visualization host-init MessageChannel handshake");
    report.steps.initReady = initReady;

    // Launch real interactive widget payload via runWidgetCode generator RPC
    const runComplete = await win.webContents.executeJavaScript(
      \`window.__startWidget(\${JSON.stringify(widgetHtml)})\`,
    );
    report.steps.runComplete = runComplete;

    // Wait for live ticks (click + interval + RAF) before freezing
    const preFreezeDeadline = Date.now() + 8000;
    let preTicks = [];
    while (Date.now() < preFreezeDeadline) {
      preTicks = await win.webContents.executeJavaScript("window.__widgetTicks.slice()");
      const maxInterval = preTicks.reduce((m, t) => Math.max(m, t.intervalCount || 0), 0);
      const maxRaf = preTicks.reduce((m, t) => Math.max(m, t.rafCount || 0), 0);
      const maxClicks = preTicks.reduce((m, t) => Math.max(m, t.clicks || 0), 0);
      if (maxInterval >= 3 && maxRaf >= 3 && maxClicks >= 1) break;
      await sleep(25);
    }

    // Schedule an 80ms setTimeout right before freezing so we can observe it paused during freeze.
    const preFreezeLast = preTicks[preTicks.length - 1] || {};
    report.steps.preFreezeWaitCounts = {
      total: preTicks.length,
      maxInterval: preTicks.reduce((m, t) => Math.max(m, t.intervalCount || 0), 0),
      maxRaf: preTicks.reduce((m, t) => Math.max(m, t.rafCount || 0), 0),
      maxClicks: preTicks.reduce((m, t) => Math.max(m, t.clicks || 0), 0),
      visibilityState: preFreezeLast.visibilityState || null,
    };
    const scheduledTimeout = await guest.executeJavaScript(\`
      (() => {
        const f = document.querySelector("iframe");
        if (!f || !f.contentWindow) return false;
        f.contentWindow.postMessage("schedule-timeout", "*");
        return true;
      })()
    \`);
    report.steps.scheduledTimeout = scheduledTimeout;

    const countBeforeFreeze = preTicks.length;
    const lastBeforeFreeze = preTicks[preTicks.length - 1] || {};
    const freezeRes = await win.webContents.executeJavaScript(\`
      window.__MINICODE_RUNTIME__.desktop.visualizationSandbox.setLifecycle(\${JSON.stringify(viz.id)}, "frozen")
    \`);
    const freezeAt = Date.now();
    const attachedDuringFreeze = guest.debugger.isAttached();

    // Wait 450ms while frozen (18x the 25ms interval and >5x the 80ms setTimeout).
    await sleep(450);

    const ticksAfterFrozenWait = await win.webContents.executeJavaScript("window.__widgetTicks.slice()");
    const ticksDuringFreezeAll = ticksAfterFrozenWait.slice(countBeforeFreeze);
    // Allow a brief 40ms grace window strictly for already-in-flight IPC/MessageChannel frames.
    const ticksInQuietFrozenWindow = ticksDuringFreezeAll.filter(t => t.hostTs >= freezeAt + 40);
    const maxTimeoutDuringFrozen = ticksAfterFrozenWait.reduce((m, t) => Math.max(m, t.timeoutCount || 0), 0);
    const attachedStillFrozen = guest.debugger.isAttached();

    // Resume via real IPC setLifecycle("active") -> detaches debugger
    const activeAt = Date.now();
    const activeRes = await win.webContents.executeJavaScript(\`
      window.__MINICODE_RUNTIME__.desktop.visualizationSandbox.setLifecycle(\${JSON.stringify(viz.id)}, "active")
    \`);
    const attachedAfterActive = guest.debugger.isAttached();

    // Wait for timers and the pre-freeze 80ms timeout to resume after setLifecycle("active").
    const throttledResumeDeadline = Date.now() + 2000;
    let postTicks = [];
    while (Date.now() < throttledResumeDeadline) {
      postTicks = await win.webContents.executeJavaScript("window.__widgetTicks.slice()");
      const maxInterval = postTicks.reduce((m, t) => Math.max(m, t.intervalCount || 0), 0);
      const maxTimeout = postTicks.reduce((m, t) => Math.max(m, t.timeoutCount || 0), 0);
      if (maxInterval >= (lastBeforeFreeze.intervalCount || 0) + 1 && maxTimeout >= 1) {
        break;
      }
      await sleep(25);
    }
    const throttledRafCount = postTicks.reduce((m, t) => Math.max(m, t.rafCount || 0), 0);
    const throttledIntervalCount = postTicks.reduce((m, t) => Math.max(m, t.intervalCount || 0), 0);
    const postActiveLast = postTicks[postTicks.length - 1] || {};
    const visibilityAfterActive = postActiveLast.visibilityState || null;

    // Optional DOM visibility toggle probe on <webview> right after Page.setWebLifecycleState("active"):
    // measures whether display:none->block or visibility:hidden->visible restores visibilityState="visible",
    // resumeEvents, and full-rate timer/rAF delivery WITHOUT calling win.hide()/win.showInactive().
    let domToggleResult = null;
    if (domToggle === "display" || domToggle === "visibility") {
      const baselineTickCount = postTicks.length;
      const baselineInterval = throttledIntervalCount;
      const baselineRaf = throttledRafCount;
      const baselineFreezeEvents = postActiveLast.freezeEvents || 0;
      const baselineResumeEvents = postActiveLast.resumeEvents || 0;
      const baselineVisibility = visibilityAfterActive;
      if (domToggle === "display") {
        await win.webContents.executeJavaScript(\`
          (() => {
            const wv = document.getElementById("viz-wv");
            wv.style.display = "none";
            wv.getBoundingClientRect();
          })()
        \`);
        await sleep(80);
        await win.webContents.executeJavaScript(\`
          (() => {
            const wv = document.getElementById("viz-wv");
            wv.style.display = "block";
            wv.getBoundingClientRect();
          })()
        \`);
      } else {
        await win.webContents.executeJavaScript(\`
          (() => {
            const wv = document.getElementById("viz-wv");
            wv.style.visibility = "hidden";
            wv.getBoundingClientRect();
          })()
        \`);
        await sleep(80);
        await win.webContents.executeJavaScript(\`
          (() => {
            const wv = document.getElementById("viz-wv");
            wv.style.visibility = "visible";
            wv.getBoundingClientRect();
          })()
        \`);
      }
      const domToggleDeadline = Date.now() + 1200;
      while (Date.now() < domToggleDeadline) {
        postTicks = await win.webContents.executeJavaScript("window.__widgetTicks.slice()");
        const maxInterval = postTicks.reduce((m, t) => Math.max(m, t.intervalCount || 0), 0);
        const maxRaf = postTicks.reduce((m, t) => Math.max(m, t.rafCount || 0), 0);
        if (maxRaf >= baselineRaf + 3 && maxInterval >= baselineInterval + 3) break;
        await sleep(25);
      }
      const domLast = postTicks[postTicks.length - 1] || {};
      const domTicks = postTicks.slice(baselineTickCount);
      const domMaxInterval = postTicks.reduce((m, t) => Math.max(m, t.intervalCount || 0), 0);
      const domMaxRaf = postTicks.reduce((m, t) => Math.max(m, t.rafCount || 0), 0);
      const domEvents = await win.webContents.executeJavaScript("window.__widgetEvents.slice()");
      domToggleResult = {
        mode: domToggle,
        visibilityBefore: baselineVisibility,
        visibilityAfter: domLast.visibilityState || null,
        observedVisibilityStates: [...new Set(domTicks.map(t => t.visibilityState).filter(Boolean))],
        intervalBefore: baselineInterval,
        intervalAfter: domMaxInterval,
        rafBefore: baselineRaf,
        rafAfter: domMaxRaf,
        freezeEventsBefore: baselineFreezeEvents,
        freezeEventsAfter: domLast.freezeEvents || 0,
        resumeEventsBefore: baselineResumeEvents,
        resumeEventsAfter: domLast.resumeEvents || 0,
        restoredVisibility: domLast.visibilityState === "visible",
        restoredRaf: domMaxRaf >= baselineRaf + 3,
        restoredInterval: domMaxInterval >= baselineInterval + 3,
        eventNames: domEvents.map(e => e && e.event),
      };
    }

    // Electron 43.8.6 leaves a <webview>'s sandboxed srcdoc iframe in visibilityState="hidden"
    // (pausing rAF and throttling timers to ~1Hz, resumeEvents=0) after Page.setWebLifecycleState("active")
    // BOTH when show:false AND when the host window is already visible (opacity:0, focusable:false).
    // A real host visibility transition (showInactive() from hidden, or hide()->showInactive() from visible)
    // restores visibilityState="visible" and full-rate timer & rAF delivery.
    const currentRafCount = postTicks.reduce((m, t) => Math.max(m, t.rafCount || 0), 0);
    const currentLast = postTicks[postTicks.length - 1] || {};
    let unthrottledAfterActive = false;
    let recoveryMethod = "none";
    let visibilityAfterShowInactive = currentLast.visibilityState || visibilityAfterActive;
    if (currentRafCount < (lastBeforeFreeze.rafCount || 0) + 3) {
      unthrottledAfterActive = true;
      if (initialVisible) {
        recoveryMethod = "hide-then-showInactive";
        win.hide();
        await sleep(50);
        win.showInactive();
      } else {
        recoveryMethod = "showInactive";
        win.showInactive();
      }
      const rafResumeDeadline = Date.now() + 3000;
      while (Date.now() < rafResumeDeadline) {
        postTicks = await win.webContents.executeJavaScript("window.__widgetTicks.slice()");
        const maxInterval = postTicks.reduce((m, t) => Math.max(m, t.intervalCount || 0), 0);
        const maxRaf = postTicks.reduce((m, t) => Math.max(m, t.rafCount || 0), 0);
        const maxTimeout = postTicks.reduce((m, t) => Math.max(m, t.timeoutCount || 0), 0);
        if (
          maxInterval >= (lastBeforeFreeze.intervalCount || 0) + 3
          && maxRaf >= (lastBeforeFreeze.rafCount || 0) + 3
          && maxTimeout >= 1
        ) {
          break;
        }
        await sleep(25);
      }
      const recoveredLast = postTicks[postTicks.length - 1] || {};
      visibilityAfterShowInactive = recoveredLast.visibilityState || null;
    } else if (domToggleResult) {
      recoveryMethod = domToggle === "display" ? "dom-display-toggle" : "dom-visibility-toggle";
    }

    // Trigger an interactive click after resume to confirm DOM event handlers still respond.
    await guest.executeJavaScript(\`
      (() => {
        const f = document.querySelector("iframe");
        if (f && f.contentWindow) f.contentWindow.postMessage("click-inc", "*");
      })()
    \`);
    const clickDeadline = Date.now() + 2000;
    let finalTicks = [];
    while (Date.now() < clickDeadline) {
      finalTicks = await win.webContents.executeJavaScript("window.__widgetTicks.slice()");
      if (finalTicks.reduce((m, t) => Math.max(m, t.clicks || 0), 0) >= 2) break;
      await sleep(20);
    }
    const clickAfterResumeCount = finalTicks.reduce((m, t) => Math.max(m, t.clicks || 0), 0);
    const events = await win.webContents.executeJavaScript("window.__widgetEvents.slice()");
    const lastFinal = finalTicks[finalTicks.length - 1] || {};
    const runEvents = await win.webContents.executeJavaScript("window.__widgetRunEvents.slice()");

    report.steps.beforeFreeze = {
      tickCount: countBeforeFreeze,
      clicks: lastBeforeFreeze.clicks || 0,
      intervalCount: lastBeforeFreeze.intervalCount || 0,
      rafCount: lastBeforeFreeze.rafCount || 0,
      timeoutCount: lastBeforeFreeze.timeoutCount || 0,
      visibilityState: report.steps.preFreezeWaitCounts.visibilityState,
    };
    report.steps.frozen = {
      freezeRes,
      attachedDuringFreeze,
      attachedStillFrozen,
      ticksDuringFreezeTotal: ticksDuringFreezeAll.length,
      ticksInQuietFrozenWindow: ticksInQuietFrozenWindow.length,
      maxTimeoutDuringFrozen,
    };
    report.steps.resumed = {
      activeRes,
      attachedAfterActive,
      throttledIntervalCount,
      throttledRafCount,
      visibilityAfterActive,
      visibilityAfterShowInactive,
      domToggleResult,
      unthrottledAfterActive,
      recoveryMethod,
      freezeEventsAfterActive: postActiveLast.freezeEvents || 0,
      resumeEventsAfterActive: postActiveLast.resumeEvents || 0,
      finalTickCount: finalTicks.length,
      intervalCount: lastFinal.intervalCount || 0,
      rafCount: lastFinal.rafCount || 0,
      timeoutCount: lastFinal.timeoutCount || 0,
      clickAfterResumeCount,
      freezeEvents: lastFinal.freezeEvents || 0,
      resumeEvents: lastFinal.resumeEvents || 0,
      finalVisibilityState: lastFinal.visibilityState || null,
      timeoutArrivedAfterResume: events.some(e => e.event === "timeout" && e.hostTs >= activeAt),
      eventNames: events.map(e => e && e.event),
      runEventTypes: runEvents.map(e => e && e.type),
    };
    report.steps.diagnostics = await win.webContents.executeJavaScript(\`
      window.__MINICODE_RUNTIME__.desktop.visualizationSandbox.getDiagnostics(\${JSON.stringify(viz.id)})
    \`);

    await win.webContents.executeJavaScript(\`
      window.__MINICODE_RUNTIME__.desktop.visualizationSandbox.release(\${JSON.stringify(viz.id)})
    \`);
    report.steps.activeSessionsAfterRelease = services.visualizations.getActiveSessionCount();
    writeReport();
  } finally {
    if (!win.isDestroyed()) win.destroy();
  }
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
    cwd: desktopRoot,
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

  const leftoverSockets = [
    ...findSocketFiles(rtDir),
    ...(ownTmpDir ? findSocketFiles(tmpDir) : []),
  ];
  assert.deepEqual(leftoverSockets, [], `Expected zero leftover *.sock files after Electron exit, found: ${JSON.stringify(leftoverSockets)}`);

  assert.ok(fs.existsSync(reportFile), `Electron exited ${code} without reportFile; stdout=${stdout} stderr=${stderr}`);
  const report = JSON.parse(fs.readFileSync(reportFile, "utf8"));
  assert.equal(code, 0, `Electron exited ${code}: ${JSON.stringify(report, null, 2)}\nstderr=${stderr}`);
  assert.equal(report.electronVersion, "43.8.6");
  assert.equal(report.userData, userDataDir);
  assert.deepEqual(report.exceptions, []);

  // Verify real widget mounted and executed before freeze
  assert.equal(report.steps.initReady.sandboxId, sandboxId);
  assert.equal(report.steps.initReady.portCount, 12);
  assert.equal(report.steps.runComplete.type, "run_complete");
  assert.equal(report.steps.runComplete.wasFatalError, false);
  assert.ok(report.steps.beforeFreeze.clicks >= 1, "widget click handler should run before freeze");
  assert.ok(report.steps.beforeFreeze.intervalCount >= 3, "widget setInterval should run before freeze");
  assert.ok(report.steps.beforeFreeze.rafCount >= 3, "widget requestAnimationFrame should run before freeze");

  // Verify real console.warn was captured via single-arg Electron 43 object listener with NO deprecation warning.
  assert.equal(
    /console-message[\s\S]*deprecat/i.test(stderr),
    false,
    `Unexpected Electron console-message deprecation warning on stderr:\n${stderr}`,
  );
  assert.ok(
    report.steps.diagnostics.some(d => d.type === "console" && d.level === "warning" && d.message === `w8-console-probe-${initId}`),
    `Expected console warning in diagnostics: ${JSON.stringify(report.steps.diagnostics)}`,
  );

  // Verify frozen state truly stops timers, timeout, and RAF
  assert.deepEqual(report.steps.frozen.freezeRes, { ok: true, state: "frozen" });
  assert.equal(report.steps.frozen.attachedDuringFreeze, true);
  assert.equal(report.steps.frozen.attachedStillFrozen, true);
  assert.equal(
    report.steps.frozen.ticksInQuietFrozenWindow,
    0,
    `Expected zero widget ticks during quiet frozen window, got ${JSON.stringify(report.steps.frozen)}`,
  );
  assert.equal(report.steps.frozen.maxTimeoutDuringFrozen, 0, "80ms setTimeout must not fire while frozen");

  // Verify active state detaches debugger and cleanly resumes timers, RAF, and pending timeout
  assert.deepEqual(report.steps.resumed.activeRes, { ok: true, state: "active" });
  assert.equal(report.steps.resumed.attachedAfterActive, false);
  assert.ok(
    report.steps.resumed.intervalCount >= report.steps.beforeFreeze.intervalCount + 3,
    `Expected intervalCount to resume and grow: ${JSON.stringify(report.steps)}`,
  );
  assert.ok(
    report.steps.resumed.rafCount >= report.steps.beforeFreeze.rafCount + 3,
    `Expected rafCount to resume and grow: ${JSON.stringify(report.steps)}`,
  );
  assert.equal(report.steps.resumed.timeoutCount, 1, "pre-freeze setTimeout must fire after resume");
  assert.equal(report.steps.resumed.timeoutArrivedAfterResume, true);
  assert.ok(report.steps.resumed.freezeEvents >= 1, `Expected freeze event to fire inside widget iframe: ${JSON.stringify(report.steps)}`);
  assert.ok(report.steps.resumed.clickAfterResumeCount >= 2, `Expected interactive button click to run after resume: ${JSON.stringify(report.steps)}`);
  assert.equal(report.steps.activeSessionsAfterRelease, 0);

  t.diagnostic(JSON.stringify({
    mode: domToggle
      ? `already-visible-dom-${domToggle}-toggle`
      : initialVisible
        ? "already-visible-showInactive"
        : "hidden-show-false",
    windowVisibleBeforeFreeze: report.steps.prepared.windowVisible,
    beforeFreeze: report.steps.beforeFreeze,
    frozen: report.steps.frozen,
    resumed: {
      visibilityAfterActive: report.steps.resumed.visibilityAfterActive,
      visibilityAfterShowInactive: report.steps.resumed.visibilityAfterShowInactive,
      domToggleResult: report.steps.resumed.domToggleResult,
      unthrottledAfterActive: report.steps.resumed.unthrottledAfterActive,
      recoveryMethod: report.steps.resumed.recoveryMethod,
      throttledIntervalCount: report.steps.resumed.throttledIntervalCount,
      throttledRafCount: report.steps.resumed.throttledRafCount,
      intervalCount: report.steps.resumed.intervalCount,
      rafCount: report.steps.resumed.rafCount,
      timeoutCount: report.steps.resumed.timeoutCount,
      clickAfterResumeCount: report.steps.resumed.clickAfterResumeCount,
      freezeEvents: report.steps.resumed.freezeEvents,
      resumeEvents: report.steps.resumed.resumeEvents,
      finalVisibilityState: report.steps.resumed.finalVisibilityState,
      eventNames: report.steps.resumed.eventNames,
    },
    consoleWarnCaptured: report.steps.diagnostics.some(d => d.type === "console" && d.message === `w8-console-probe-${initId}`),
    stderrHasConsoleMessageDeprecation: /console-message[\s\S]*deprecat/i.test(stderr),
  }));
}

test("real Electron 43.8.6 widget lifecycle (show:false hidden): interactive widget runs over MessageChannel, timers/RAF freeze under CDP setLifecycle('frozen'), resume cleanly under setLifecycle('active'), zero leftover sockets", async (t) => {
  await runWidgetLifecycleProbe(t, {
    initialVisible: false,
    sandboxId: "visualization-2222333344445555",
    initId: "init-widget-freeze-1",
    scopeId: "thread-widget-freeze-1",
  });
});

test("real Electron 43.8.6 widget lifecycle (already-visible opacity:0 showInactive): frozen->active visibilityState, freeze/resume events, and timer/RAF recovery under Electron 43.8.6", async (t) => {
  await runWidgetLifecycleProbe(t, {
    initialVisible: true,
    sandboxId: "visualization-2222333344446666",
    initId: "init-widget-freeze-2",
    scopeId: "thread-widget-freeze-2",
  });
});

test("real Electron 43.8.6 widget lifecycle (DOM display:none->block toggle on <webview> after active): measure visibilityState, freeze/resume events, and timer/RAF recovery", async (t) => {
  await runWidgetLifecycleProbe(t, {
    initialVisible: true,
    domToggle: "display",
    sandboxId: "visualization-2222333344447777",
    initId: "init-widget-freeze-3",
    scopeId: "thread-widget-freeze-3",
  });
});

test("real Electron 43.8.6 widget lifecycle (DOM visibility:hidden->visible toggle on <webview> after active): measure visibilityState, freeze/resume events, and timer/RAF recovery", async (t) => {
  await runWidgetLifecycleProbe(t, {
    initialVisible: true,
    domToggle: "visibility",
    sandboxId: "visualization-2222333344448888",
    initId: "init-widget-freeze-4",
    scopeId: "thread-widget-freeze-4",
  });
});

test("real Electron 43.8.6 widget-runtime inside bootstrap.html blocks 198.18.0.1, 2001:db8::1, and compressed mapped IPv6 via rendered CSP meta + live securitypolicyviolation events", async (t) => {
  const { rtDir, tmpDir, ownTmpDir, createdParents } = makeRuntimeDir();
  const reportFile = path.join(rtDir, "report-csp.json");
  const probeFile = path.join(rtDir, "probe-csp.cjs");
  const hostHtmlFile = path.join(rtDir, "host-csp.html");
  const sbProfilePath = path.join(rtDir, "electron-csp.sb");
  const userDataDir = path.join(rtDir, "u");
  const diskCacheDir = path.join(rtDir, "d");
  const homeDir = path.join(rtDir, "home");

  assert.ok(Buffer.byteLength(tmpDir, "utf8") <= 64);
  assert.ok(/^[\x20-\x7e]+$/.test(tmpDir));
  assert.ok(rtDir.startsWith("/Volumes/D/"));

  t.after(() => {
    fs.rmSync(rtDir, { recursive: true, force: true });
    if (ownTmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    for (const dir of createdParents) {
      try { fs.rmdirSync(dir); } catch { break; }
    }
  });

  const connectCandidates = [
    "https://example.com",
    "http://[1::ffff:10.0.0.1]",
    "http://198.18.0.1",
    "http://[2001:db8::1]",
    "http://[2001:0db8::1]",
    "http://[0::ffff:127.0.0.1]",
    "http://[::0:ffff:127.0.0.1]",
    "http://[0:0::ffff:198.18.0.1]",
    "http://[0:0:0::ffff:7f00:1]",
    "http://[0000::ffff:a9fe:a9fe]",
    "http://[0::ffff:10.0.0.1]",
    "http://[0:0::ffff:192.168.1.1]",
  ];
  const ordinaryFetchTargets = [
    "http://198.18.0.1/",
    "http://[2001:db8::1]/",
    "http://[2001:0db8::1]/",
    "http://[0::ffff:127.0.0.1]/",
    "http://[::0:ffff:127.0.0.1]/",
    "http://[0:0::ffff:198.18.0.1]/",
    "http://[0:0:0::ffff:7f00:1]/",
    "http://[0000::ffff:a9fe:a9fe]/",
    "http://[0::ffff:10.0.0.1]/",
    "http://[0:0::ffff:192.168.1.1]/",
  ];
  const optInFetchTargets = [
    "http://198.18.0.1/",
    "http://[2001:db8::1]/",
    "http://[2001:0db8::1]/",
    "http://[0::ffff:127.0.0.1]/",
    "http://[::0:ffff:127.0.0.1]/",
    "http://[0:0::ffff:198.18.0.1]/",
    "http://[0:0:0::ffff:7f00:1]/",
    "http://[0000::ffff:a9fe:a9fe]/",
  ];

  fs.writeFileSync(hostHtmlFile, `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Viz CSP Probe Host</title></head>
<body>
<script>
window.__sessions = {};
function callPort(port, methodArgs) {
  port.start();
  return new Promise((resolve, reject) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = ev => {
      const [kind, val] = ev.data;
      port1.close();
      if (kind === "RESOLVE") resolve(val);
      else reject(val);
    };
    port.postMessage(["CALL", ...methodArgs], [port2]);
  });
}
function makeGeneratorEndpoints() {
  const names = ["next", "return", "throw", "asyncDispose"];
  const local = {};
  const remote = {};
  for (const name of names) {
    const ch = new MessageChannel();
    local[name] = ch.port1;
    remote[name] = ch.port2;
  }
  return { local, remote };
}
window.__startCspWidget = (initId, html, csp) => new Promise((resolve, reject) => {
  const sess = window.__sessions[initId];
  if (!sess || !sess.portMap?.runWidgetCode) { reject(new Error("Missing session " + initId)); return; }
  const { local, remote } = makeGeneratorEndpoints();
  sess.portMap.runWidgetCode.start();
  sess.portMap.runWidgetCode.postMessage(["GENERATOR_GENERATE", remote, {
    widgetId: "csp-probe-" + initId,
    html,
    csp,
    displayMode: "inline",
    maxWidth: 640,
    maxHeight: 400,
    theme: "dark",
    disableNetwork: false,
    disableNetworkRequests: false,
    allowPrivateNetwork: true,
    disableExternalNavigation: true,
  }], Object.values(remote));
  let finished = false;
  (async () => {
    try {
      while (true) {
        const res = await callPort(local.next, []);
        if (res.done) break;
        if (res.value && res.value.type === "run_complete" && !finished) {
          finished = true;
          resolve(res.value);
        }
      }
      if (!finished) { finished = true; resolve({ type: "done" }); }
    } catch (err) {
      if (!finished) { finished = true; reject(err); }
    }
  })();
});
window.addEventListener("message", event => {
  const data = event.data;
  if (!data || data.type !== "init" || !Array.isArray(data.portNames)) return;
  const ports = event.ports || [];
  if (ports.length !== data.portNames.length + 1) return;
  const portMap = {};
  data.portNames.forEach((name, idx) => { portMap[name] = ports[idx]; });
  const replyPort = ports[data.portNames.length];
  const violations = [];
  let done = false;
  const updateCh = new MessageChannel();
  updateCh.port1.onmessage = ev => {
    const [kind, _widgetId, state] = ev.data || [];
    const responsePort = ev.ports && ev.ports[0];
    if (kind === "CALL" && state && typeof state === "object") {
      if (state.kind === "spv") {
        violations.push({
          blockedURI: state.blockedURI,
          violatedDirective: state.violatedDirective,
          originalPolicy: state.originalPolicy,
        });
      }
      if (state.kind === "done") done = true;
    }
    if (responsePort) {
      responsePort.postMessage(["RESOLVE", undefined]);
      responsePort.close();
    }
  };
  updateCh.port1.start();
  replyPort.postMessage({ updateWidgetState: updateCh.port2 }, [updateCh.port2]);
  replyPort.close();
  window.__sessions[data.initId] = { sandboxId: data.sandboxId, portMap, violations, isDone: () => done };
});
</script>
</body>
</html>`, "utf8");

  const sandboxServicesPath = require.resolve("../../sandbox-services");
  const ipcHandlersPath = require.resolve("../../ipc-handlers");
  const preloadPath = require.resolve("../../preload");

  const makeProbeHtml = (targets) => `<!doctype html>
<html>
<head><meta charset="utf-8"><title>CSP Probe</title></head>
<body>
<script>
  document.addEventListener("securitypolicyviolation", ev => {
    try {
      window.openai.setWidgetState({
        kind: "spv",
        blockedURI: ev.blockedURI,
        violatedDirective: ev.violatedDirective,
        originalPolicy: ev.originalPolicy,
      }).catch(() => {});
    } catch {}
  });
  queueMicrotask(async () => {
    const targets = ${JSON.stringify(targets)};
    for (const url of targets) {
      try {
        await fetch(url, { mode: "no-cors" });
      } catch {}
    }
    setTimeout(() => {
      try { window.openai.setWidgetState({ kind: "done" }).catch(() => {}); } catch {}
    }, 150);
  });
</script>
</body>
</html>`;

  fs.writeFileSync(probeFile, `
const fs = require("node:fs");
const { app, BrowserWindow, session, protocol, ipcMain } = require("electron");
const { createSandboxServices, registerSandboxSchemes } = require(${JSON.stringify(sandboxServicesPath)});
const ipcHandlers = require(${JSON.stringify(ipcHandlersPath)});

const reportFile = ${JSON.stringify(reportFile)};
const connectCandidates = ${JSON.stringify(connectCandidates)};
const ordinaryHtml = ${JSON.stringify(makeProbeHtml(ordinaryFetchTargets))};
const optInHtml = ${JSON.stringify(makeProbeHtml(optInFetchTargets))};
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const report = { electronVersion: process.versions.electron, exceptions: [], results: {} };
const writeReport = () => fs.writeFileSync(reportFile, JSON.stringify(report, null, 2));
process.on("uncaughtException", err => { report.exceptions.push(String(err && err.stack || err)); writeReport(); });

app.setPath("userData", ${JSON.stringify(userDataDir)});
app.setPath("sessionData", ${JSON.stringify(userDataDir)});
app.setPath("cache", ${JSON.stringify(diskCacheDir)});
registerSandboxSchemes(protocol);

app.whenReady().then(async () => {
  const services = createSandboxServices({
    session,
    ipcMain,
    userDataDir: app.getPath("userData"),
    logger() {},
  });
  const win = new BrowserWindow({
    show: false,
    width: 800,
    height: 600,
    opacity: 0,
    focusable: false,
    skipTaskbar: true,
    webPreferences: {
      preload: ${JSON.stringify(preloadPath)},
      webviewTag: true,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });
  ipcHandlers.init({
    getWindowForSender: sender => (sender === win.webContents ? win : null),
    getWindowRecord: () => ({ windowInstanceId: "viz-csp-probe-test" }),
    getRuntimeConfig: () => ({ apiBaseUrl: "http://127.0.0.1:8799", wsBaseUrl: "ws://127.0.0.1:8799" }),
    getMcpAppSandbox: () => services.mcpAppSandbox,
    getVisualizationSandbox: () => services.visualizations,
  });
  ipcHandlers.registerIpcHandlers();
  services.attachOwner(win.webContents);

  async function runOne({ key, sandboxId, initId, scopeId, html }) {
    let guest = null;
    const loaded = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("webview load timeout " + key)), 15000);
      const onAttach = (_ev, g) => {
        guest = g;
        g.once("did-finish-load", () => { clearTimeout(timer); win.webContents.removeListener("did-attach-webview", onAttach); resolve(g); });
        g.once("did-fail-load", (_ev2, code, desc, url, isMain) => {
          if (isMain) { clearTimeout(timer); win.webContents.removeListener("did-attach-webview", onAttach); reject(new Error("did-fail-load " + code + " " + desc + " " + url)); }
        });
      };
      win.webContents.on("did-attach-webview", onAttach);
    });
    const viz = await win.webContents.executeJavaScript(\`
      window.__MINICODE_RUNTIME__.desktop.visualizationSandbox.prepare({
        sandboxId: \${JSON.stringify(sandboxId)},
        initId: \${JSON.stringify(initId)},
        scopeId: \${JSON.stringify(scopeId)},
        locale: "en-US",
        disableNetwork: false,
      })
    \`);
    await win.webContents.executeJavaScript(\`
      (() => {
        const wv = document.createElement("webview");
        wv.id = \${JSON.stringify("wv-" + key)};
        wv.style.width = "640px";
        wv.style.height = "400px";
        wv.setAttribute("partition", \${JSON.stringify(viz.partition)});
        wv.setAttribute("src", \${JSON.stringify(viz.src)});
        document.body.appendChild(wv);
      })()
    \`);
    await loaded;
    const initDeadline = Date.now() + 10000;
    while (Date.now() < initDeadline) {
      const ready = await win.webContents.executeJavaScript(\`Boolean(window.__sessions[\${JSON.stringify(initId)}])\`);
      if (ready) break;
      await sleep(25);
    }
    const runComplete = await win.webContents.executeJavaScript(\`
      window.__startCspWidget(\${JSON.stringify(initId)}, \${JSON.stringify(html)}, \${JSON.stringify({ includeDefaultDomains: false, connectDomains: connectCandidates })})
    \`);
    const doneDeadline = Date.now() + 8000;
    while (Date.now() < doneDeadline) {
      const isDone = await win.webContents.executeJavaScript(\`window.__sessions[\${JSON.stringify(initId)}]?.isDone() === true\`);
      if (isDone) break;
      await sleep(25);
    }
    const metaCsp = await guest.executeJavaScript(\`
      (() => {
        const f = document.querySelector("iframe");
        if (!f) return null;
        const doc = new DOMParser().parseFromString(f.getAttribute("srcdoc") || "", "text/html");
        return doc.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute("content") || null;
      })()
    \`);
    const runtimeDirectCsp = await guest.executeJavaScript(\`
      ({
        defaultCsp: window.MiniCodeVisualizationRuntime.buildDocumentCsp(
          { includeDefaultDomains: false, connectDomains: \${JSON.stringify(connectCandidates)} },
          { allowPrivateNetwork: false },
        ),
        optInCsp: window.MiniCodeVisualizationRuntime.buildDocumentCsp(
          { includeDefaultDomains: false, connectDomains: \${JSON.stringify(connectCandidates)} },
          { allowPrivateNetwork: true },
        ),
      })
    \`);
    const violations = await win.webContents.executeJavaScript(\`window.__sessions[\${JSON.stringify(initId)}]?.violations || []\`);
    await win.webContents.executeJavaScript(\`document.getElementById(\${JSON.stringify("wv-" + key)})?.remove()\`);
    await win.webContents.executeJavaScript(\`window.__MINICODE_RUNTIME__.desktop.visualizationSandbox.release(\${JSON.stringify(viz.id)})\`);
    report.results[key] = { sandboxId, runComplete, metaCsp, runtimeDirectCsp, violations };
  }

  try {
    await win.loadFile(${JSON.stringify(hostHtmlFile)});
    await runOne({
      key: "ordinary",
      sandboxId: "visualization-9999000000000002",
      initId: "init-csp-ordinary",
      scopeId: "thread-csp-ordinary",
      html: ordinaryHtml,
    });
    await runOne({
      key: "localNetwork",
      sandboxId: "local-network-visualization-9999000000000001",
      initId: "init-csp-localnet",
      scopeId: "thread-csp-localnet",
      html: optInHtml,
    });
    writeReport();
    win.destroy();
    app.exit(0);
  } catch (err) {
    report.exceptions.push(String(err && err.stack || err));
    writeReport();
    app.exit(1);
  }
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

  const child = spawn(spawnCmd, spawnArgs, { cwd: desktopRoot, env, stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => { if (child.exitCode === null) { try { child.kill("SIGKILL"); } catch {} } });
  let stderr = "";
  let stdout = "";
  child.stdout.on("data", c => { stdout += c.toString(); });
  child.stderr.on("data", c => { stderr += c.toString(); });
  const [code] = await once(child, "close");

  const leftoverSockets = [...findSocketFiles(rtDir), ...(ownTmpDir ? findSocketFiles(tmpDir) : [])];
  assert.deepEqual(leftoverSockets, [], `Expected zero leftover *.sock files, found: ${JSON.stringify(leftoverSockets)}`);
  assert.ok(fs.existsSync(reportFile), `Electron exited ${code} without reportFile; stdout=${stdout} stderr=${stderr}`);
  const report = JSON.parse(fs.readFileSync(reportFile, "utf8"));
  assert.equal(code, 0, `Electron exited ${code}: ${JSON.stringify(report, null, 2)}\nstderr=${stderr}`);
  assert.deepEqual(report.exceptions, []);
  assert.equal(/console-message[\s\S]*deprecat/i.test(stderr), false, `Unexpected deprecation warning:\n${stderr}`);

  const connectSrcOf = (csp) => {
    const m = /(?:^|;\s*)connect-src\s+([^;]+)/.exec(String(csp || ""));
    return m ? m[1] : "";
  };

  // Ordinary sandbox: allowPrivateNetwork in payload MUST be ignored (only public + non-zero 1::ffff allowed)
  const ord = report.results.ordinary;
  assert.equal(ord.runComplete.type, "run_complete");
  const ordConnect = connectSrcOf(ord.metaCsp);
  const ordTokens = ordConnect.split(/\s+/).filter(Boolean);
  assert.deepEqual(
    ordTokens,
    ["blob:", "data:", "https://example.com", "http://[1::ffff:10.0.0.1]"],
    `unexpected ordinary connect-src tokens: ${ordConnect}`,
  );
  const ordMetaViolations = ord.violations.filter(v => String(v.originalPolicy || "").includes("https://example.com"));
  assert.equal(ordMetaViolations.length, ordinaryFetchTargets.length, `expected ${ordinaryFetchTargets.length} widget-runtime meta CSP violations in ordinary iframe, got ${JSON.stringify(ordMetaViolations)}`);
  assert.deepEqual(
    ordMetaViolations.map(v => v.blockedURI),
    [
      "http://198.18.0.1/",
      "http://[2001:db8::1]/",
      "http://[2001:db8::1]/",
      "http://[::ffff:7f00:1]/",
      "http://[::ffff:7f00:1]/",
      "http://[::ffff:c612:1]/",
      "http://[::ffff:7f00:1]/",
      "http://[::ffff:a9fe:a9fe]/",
      "http://[::ffff:a00:1]/",
      "http://[::ffff:c0a8:101]/",
    ],
  );
  for (const v of ord.violations) {
    assert.ok(String(v.violatedDirective || "").startsWith("connect-src"), `expected connect-src violation, got ${JSON.stringify(v)}`);
  }

  // Opt-in local-network-visualization-* sandbox: private LAN compressed mapped allowed, always-blocked/loopback STILL blocked
  const lan = report.results.localNetwork;
  assert.equal(lan.runComplete.type, "run_complete");
  const lanConnect = connectSrcOf(lan.metaCsp);
  const lanTokens = lanConnect.split(/\s+/).filter(Boolean);
  assert.deepEqual(
    lanTokens,
    ["blob:", "data:", "https://example.com", "http://[1::ffff:10.0.0.1]", "http://[0::ffff:10.0.0.1]", "http://[0:0::ffff:192.168.1.1]"],
    `unexpected opt-in connect-src tokens: ${lanConnect}`,
  );
  const lanMetaViolations = lan.violations.filter(v => String(v.originalPolicy || "").includes("https://example.com"));
  assert.equal(lanMetaViolations.length, optInFetchTargets.length, `expected ${optInFetchTargets.length} widget-runtime meta CSP violations in opt-in iframe, got ${JSON.stringify(lanMetaViolations)}`);
  assert.deepEqual(
    lanMetaViolations.map(v => v.blockedURI),
    [
      "http://198.18.0.1/",
      "http://[2001:db8::1]/",
      "http://[2001:db8::1]/",
      "http://[::ffff:7f00:1]/",
      "http://[::ffff:7f00:1]/",
      "http://[::ffff:c612:1]/",
      "http://[::ffff:7f00:1]/",
      "http://[::ffff:a9fe:a9fe]/",
    ],
  );
  for (const v of lan.violations) {
    assert.ok(String(v.violatedDirective || "").startsWith("connect-src"), `expected connect-src violation, got ${JSON.stringify(v)}`);
  }

  // Direct buildDocumentCsp inside bootstrap.html matches rendered srcdoc meta CSP
  assert.equal(connectSrcOf(ord.runtimeDirectCsp.defaultCsp), ordConnect);
  assert.equal(connectSrcOf(lan.runtimeDirectCsp.optInCsp), lanConnect);

  t.diagnostic(JSON.stringify({
    ordinaryConnectSrc: ordConnect,
    ordinaryTotalViolations: ord.violations.length,
    ordinaryMetaViolationCount: ordMetaViolations.length,
    ordinaryMetaViolationUris: ordMetaViolations.map(v => v.blockedURI),
    localNetworkConnectSrc: lanConnect,
    localNetworkTotalViolations: lan.violations.length,
    localNetworkMetaViolationCount: lanMetaViolations.length,
    localNetworkMetaViolationUris: lanMetaViolations.map(v => v.blockedURI),
  }));
});
