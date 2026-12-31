"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { atomicWriteTextSync } = require("./utils");

const ABOUT_WINDOW_WIDTH = 380;
const ABOUT_WINDOW_HEIGHT = 360;
const STARTUP_TRACE_REQUEST_FILE = "startup-trace-request.json";
const STARTUP_TRACE_MAX_AGE_MS = 120_000;

const TRACE_STATES = Object.freeze([
  "idle",
  "awaitingStart",
  "recording",
  "saving",
  "awaitingDetails",
  "uploading",
]);

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function isChineseLocale(locale) {
  return String(locale || "").toLowerCase().startsWith("zh");
}

function loadAppIconDataUrl(iconPath = path.join(__dirname, "build", "icon.png")) {
  try {
    if (iconPath && fs.existsSync(iconPath)) {
      const bytes = fs.readFileSync(iconPath);
      if (bytes.length > 0) return `data:image/png;base64,${bytes.toString("base64")}`;
    }
  } catch {
    // Fallback to inline SVG badge.
  }
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="72" height="72" viewBox="0 0 72 72"><rect width="72" height="72" rx="16" fill="#111827"/><path d="M20 48V24h6l10 14 10-14h6v24h-6V33.5L36 47 26 33.5V48z" fill="#f9fafb"/></svg>';
  return `data:image/svg+xml;base64,${Buffer.from(svg, "utf8").toString("base64")}`;
}

function resolveReleaseDate({ app, packageDir = __dirname, env = process.env } = {}) {
  if (typeof env?.MINICODE_RELEASE_DATE === "string" && env.MINICODE_RELEASE_DATE.trim()) {
    return env.MINICODE_RELEASE_DATE.trim();
  }
  try {
    const pkgPath = path.join(packageDir, "package.json");
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    if (typeof pkg.releaseDate === "string" && pkg.releaseDate.trim()) {
      return pkg.releaseDate.trim();
    }
    const stat = fs.statSync(pkgPath);
    return stat.mtime.toISOString().slice(0, 10);
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
}

function formatBuildInfo({ app, releaseDate = "", versions = process.versions, platform = process.platform, arch = process.arch } = {}) {
  const appName = typeof app?.getName === "function" ? app.getName() : "MiniCode";
  const version = typeof app?.getVersion === "function" ? app.getVersion() : "0.0.0";
  const lines = [
    `${appName} ${version}`,
    ...(releaseDate ? [`Release Date: ${releaseDate}`] : []),
    `Electron: ${versions?.electron || "unknown"}`,
    `Chromium: ${versions?.chrome || "unknown"}`,
    `Node.js: ${versions?.node || "unknown"}`,
    `V8: ${versions?.v8 || "unknown"}`,
    `OS: ${platform} ${arch} (${os.release()})`,
  ];
  return lines.join("\n");
}

function buildAboutHtml({
  appName,
  version,
  releaseDate,
  buildInfo,
  iconDataUrl,
  darkMode = false,
  locale = "en-US",
  showOkButton = true,
}) {
  const zh = isChineseLocale(locale);
  const versionLine = releaseDate
    ? (zh ? `版本 ${version} • 发布于 ${releaseDate}` : `Version ${version} • Released ${releaseDate}`)
    : (zh ? `版本 ${version}` : `Version ${version}`);
  const titleText = zh ? `关于 ${appName}` : `About ${appName}`;
  const buildLabel = zh ? "构建信息" : "Build info";
  const copyLabel = zh ? "复制" : "Copy";
  const copiedLabel = zh ? "已复制" : "Copied";
  const okLabel = zh ? "确定" : "OK";
  const bg = darkMode ? "#16181d" : "#ffffff";
  const surface = darkMode ? "#1f232b" : "#f3f4f6";
  const border = darkMode ? "#2f3542" : "#e5e7eb";
  const fg = darkMode ? "#f3f4f6" : "#111827";
  const muted = darkMode ? "#9ca3af" : "#6b7280";
  const btnBg = darkMode ? "#2a303c" : "#e5e7eb";
  const primaryBg = darkMode ? "#f3f4f6" : "#111827";
  const primaryFg = darkMode ? "#111827" : "#ffffff";

  return `<!DOCTYPE html>
<html lang="${zh ? "zh-CN" : "en"}">
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline';" />
<title>${escapeHtml(titleText)}</title>
<style>
  * { box-sizing: border-box; }
  html, body {
    margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    background: ${bg}; color: ${fg};
    -webkit-font-smoothing: antialiased;
  }
  .root {
    display: flex; flex-direction: column; align-items: center;
    padding: 20px 22px 16px; height: 100%;
  }
  .icon { width: 72px; height: 72px; border-radius: 16px; margin-bottom: 10px; }
  h1 { margin: 0; font-size: 18px; font-weight: 600; line-height: 1.3; }
  .version { margin: 4px 0 14px; font-size: 12px; color: ${muted}; text-align: center; }
  .card {
    width: 100%; flex: 1; display: flex; flex-direction: column;
    background: ${surface}; border: 1px solid ${border}; border-radius: 10px;
    padding: 10px 12px; min-height: 0;
  }
  .card-header {
    display: flex; align-items: center; justify-content: space-between;
    margin-bottom: 6px; font-size: 11px; font-weight: 600; color: ${muted};
    text-transform: uppercase; letter-spacing: 0.04em;
  }
  pre {
    margin: 0; flex: 1; overflow: auto; user-select: text;
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 11px; line-height: 1.45; color: ${fg}; white-space: pre-wrap;
  }
  .btn {
    border: none; border-radius: 6px; cursor: pointer; font-size: 12px;
    padding: 4px 10px; background: ${btnBg}; color: ${fg};
  }
  .btn:hover { opacity: 0.88; }
  .footer {
    width: 100%; display: flex; justify-content: flex-end; margin-top: 12px;
  }
  .btn-primary {
    background: ${primaryBg}; color: ${primaryFg}; padding: 6px 18px; font-weight: 500;
  }
</style>
</head>
<body>
  <div class="root">
    <img class="icon" src="${escapeHtml(iconDataUrl)}" alt="${escapeHtml(appName)}" />
    <h1>${escapeHtml(appName)}</h1>
    <div class="version">${escapeHtml(versionLine)}</div>
    <div class="card">
      <div class="card-header">
        <span>${escapeHtml(buildLabel)}</span>
        <button id="copy-btn" class="btn" type="button">${escapeHtml(copyLabel)}</button>
      </div>
      <pre id="build-info">${escapeHtml(buildInfo)}</pre>
    </div>
    ${showOkButton ? `<div class="footer"><button id="ok-btn" class="btn btn-primary" type="button">${escapeHtml(okLabel)}</button></div>` : ""}
  </div>
  <script>
    (function () {
      var copyBtn = document.getElementById("copy-btn");
      var okBtn = document.getElementById("ok-btn");
      var bridge = window.minicodeAboutBridge;
      if (copyBtn) {
        copyBtn.addEventListener("click", function () {
          if (bridge && typeof bridge.copyBuildInfo === "function") {
            Promise.resolve(bridge.copyBuildInfo()).then(function (ok) {
              if (ok !== false) {
                copyBtn.textContent = ${JSON.stringify(copiedLabel)};
                setTimeout(function () { copyBtn.textContent = ${JSON.stringify(copyLabel)}; }, 1400);
              }
            }).catch(function () {});
          }
        });
      }
      var closeDialog = function () {
        if (bridge && typeof bridge.close === "function") {
          Promise.resolve(bridge.close()).catch(function () { window.close(); });
        } else {
          window.close();
        }
      };
      if (okBtn) {
        okBtn.addEventListener("click", closeDialog);
      }
      window.addEventListener("keydown", function (event) {
        if (event.key === "Escape") closeDialog();
      });
    })();
  </script>
</body>
</html>`;
}

function createAboutWindowController({
  BrowserWindow,
  app,
  clipboard = null,
  ipcMain = null,
  nativeTheme = null,
  getLocale = () => "en-US",
  getParentWindow = () => null,
  iconPath = path.join(__dirname, "build", "icon.png"),
  preloadPath = path.join(__dirname, "about-preload.js"),
  platform = process.platform,
} = {}) {
  let aboutWin = null;
  let themeListener = null;
  let ipcRegistered = false;

  const resolveIpcMain = () => {
    if (ipcMain) return ipcMain;
    try { return require("electron").ipcMain || null; } catch { return null; }
  };

  const currentMetadata = () => {
    const appName = typeof app?.getName === "function" ? app.getName() : "MiniCode";
    const version = typeof app?.getVersion === "function" ? app.getVersion() : "0.0.0";
    const releaseDate = resolveReleaseDate({ app });
    const buildInfo = formatBuildInfo({ app, releaseDate });
    return { appName, version, releaseDate, buildInfo };
  };

  const copyBuildInfo = () => {
    const info = currentMetadata().buildInfo;
    if (clipboard && typeof clipboard.writeText === "function") {
      clipboard.writeText(info);
    }
    return info;
  };

  const ensureIpcHandlers = () => {
    if (ipcRegistered) return;
    const ipc = resolveIpcMain();
    if (!ipc || typeof ipc.handle !== "function") return;
    ipcRegistered = true;
    const assertAboutSender = (event) => {
      if (!aboutWin || aboutWin.isDestroyed?.() || !event?.sender || event.sender !== aboutWin.webContents) {
        const error = new Error("Untrusted About dialog IPC sender.");
        error.code = "ERR_UNTRUSTED_IPC_SENDER";
        throw error;
      }
    };
    ipc.handle("minicode:about:copyBuildInfo", (event) => {
      assertAboutSender(event);
      copyBuildInfo();
      return true;
    });
    ipc.handle("minicode:about:close", (event) => {
      assertAboutSender(event);
      if (aboutWin && !aboutWin.isDestroyed?.()) aboutWin.close?.();
      return true;
    });
  };

  const removeIpcHandlers = () => {
    if (!ipcRegistered) return;
    ipcRegistered = false;
    const ipc = resolveIpcMain();
    if (ipc && typeof ipc.removeHandler === "function") {
      try { ipc.removeHandler("minicode:about:copyBuildInfo"); } catch { /* ignore */ }
      try { ipc.removeHandler("minicode:about:close"); } catch { /* ignore */ }
    }
  };

  const renderInto = (win) => {
    if (!win || win.isDestroyed?.()) return;
    const meta = currentMetadata();
    const html = buildAboutHtml({
      ...meta,
      iconDataUrl: loadAppIconDataUrl(iconPath),
      darkMode: Boolean(nativeTheme?.shouldUseDarkColors),
      locale: getLocale(),
      showOkButton: platform !== "darwin",
    });
    void win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
  };

  const open = () => {
    if (aboutWin && !aboutWin.isDestroyed?.()) {
      aboutWin.focus?.();
      return aboutWin;
    }
    ensureIpcHandlers();
    const parent = getParentWindow?.();
    const hasParent = Boolean(parent && !parent.isDestroyed?.());
    const locale = getLocale();
    const meta = currentMetadata();
    const win = new BrowserWindow({
      width: ABOUT_WINDOW_WIDTH,
      height: ABOUT_WINDOW_HEIGHT,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      modal: platform !== "darwin" && hasParent,
      parent: hasParent ? parent : undefined,
      show: true,
      title: isChineseLocale(locale) ? `关于 ${meta.appName}` : `About ${meta.appName}`,
      backgroundColor: nativeTheme?.shouldUseDarkColors ? "#16181d" : "#ffffff",
      autoHideMenuBar: true,
      webPreferences: {
        preload: preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webviewTag: false,
      },
    });
    aboutWin = win;
    win.setMenuBarVisibility?.(false);
    win.webContents?.setWindowOpenHandler?.(() => ({ action: "deny" }));
    win.webContents?.on?.("will-navigate", (event, url) => {
      if (!String(url || "").startsWith("data:text/html;")) event.preventDefault();
    });
    if (nativeTheme && typeof nativeTheme.on === "function") {
      themeListener = () => renderInto(win);
      nativeTheme.on("updated", themeListener);
    }
    win.on("closed", () => {
      if (themeListener && nativeTheme && typeof nativeTheme.removeListener === "function") {
        nativeTheme.removeListener("updated", themeListener);
      }
      themeListener = null;
      if (aboutWin === win) aboutWin = null;
      removeIpcHandlers();
    });
    renderInto(win);
    return win;
  };

  const dispose = () => {
    if (themeListener && nativeTheme && typeof nativeTheme.removeListener === "function") {
      nativeTheme.removeListener("updated", themeListener);
      themeListener = null;
    }
    if (aboutWin && !aboutWin.isDestroyed?.()) {
      aboutWin.destroy?.();
    }
    aboutWin = null;
    removeIpcHandlers();
  };

  return {
    open,
    getWindow: () => aboutWin,
    getMetadata: currentMetadata,
    copyBuildInfo,
    dispose,
  };
}

function createTaskManagerWindowController({
  BrowserWindow,
  app,
  nativeTheme = null,
  getLocale = () => "en-US",
  getParentWindow = () => null,
  getSidecarProcessInfo = () => null,
  preloadPath = path.join(__dirname, "about-preload.js"),
} = {}) {
  let taskWin = null;
  let refreshTimer = null;

  const getMetricsSnapshot = () => {
    const raw = typeof app?.getAppMetrics === "function" ? app.getAppMetrics() : [];
    const processes = (Array.isArray(raw) ? raw : []).map(item => ({
      pid: Number(item?.pid) || 0,
      type: String(item?.type || "Unknown"),
      name: String(item?.name || item?.serviceName || item?.type || "Process"),
      cpuPercent: Number.isFinite(Number(item?.cpu?.percentCPUUsage))
        ? Math.round(Number(item.cpu.percentCPUUsage) * 10) / 10
        : 0,
      memoryMB: Number.isFinite(Number(item?.memory?.workingSetSize))
        ? Math.round((Number(item.memory.workingSetSize) / 1024) * 10) / 10
        : 0,
      sandboxed: Boolean(item?.sandboxed),
    }));
    const sidecar = typeof getSidecarProcessInfo === "function" ? getSidecarProcessInfo() : null;
    if (sidecar && Number.isInteger(sidecar.pid) && sidecar.pid > 0 && !processes.some(p => p.pid === sidecar.pid)) {
      processes.push({
        pid: sidecar.pid,
        type: "BackendSidecar",
        name: sidecar.name || "MiniCode Backend",
        cpuPercent: 0,
        memoryMB: 0,
        sandboxed: false,
      });
    }
    return {
      capturedAt: new Date().toISOString(),
      mainPid: process.pid,
      processes,
    };
  };

  const renderHtml = (snapshot) => {
    const zh = isChineseLocale(getLocale());
    const dark = Boolean(nativeTheme?.shouldUseDarkColors);
    const bg = dark ? "#16181d" : "#ffffff";
    const fg = dark ? "#f3f4f6" : "#111827";
    const border = dark ? "#2f3542" : "#e5e7eb";
    const headBg = dark ? "#1f232b" : "#f9fafb";
    const rows = snapshot.processes.map(proc => `<tr data-pid="${escapeHtml(proc.pid)}">
      <td>${escapeHtml(proc.name)}</td>
      <td>${escapeHtml(proc.type)}</td>
      <td class="num">${escapeHtml(proc.pid)}</td>
      <td class="num">${escapeHtml(proc.cpuPercent.toFixed(1))}%</td>
      <td class="num">${escapeHtml(proc.memoryMB.toFixed(1))} MB</td>
    </tr>`).join("");
    return `<!DOCTYPE html>
<html lang="${zh ? "zh-CN" : "en"}">
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline';" />
<title>${escapeHtml(zh ? "任务管理器" : "Task Manager")}</title>
<style>
  html, body { margin: 0; padding: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: ${bg}; color: ${fg}; font-size: 12px; }
  table { width: 100%; border-collapse: collapse; }
  th, td { padding: 8px 10px; border-bottom: 1px solid ${border}; text-align: left; }
  th { background: ${headBg}; font-weight: 600; position: sticky; top: 0; }
  .num { text-align: right; font-variant-numeric: tabular-nums; }
</style>
</head>
<body>
  <table>
    <thead>
      <tr>
        <th>${escapeHtml(zh ? "进程" : "Process")}</th>
        <th>${escapeHtml(zh ? "类型" : "Type")}</th>
        <th class="num">PID</th>
        <th class="num">CPU</th>
        <th class="num">${escapeHtml(zh ? "内存" : "Memory")}</th>
      </tr>
    </thead>
    <tbody id="metrics-body">${rows}</tbody>
  </table>
  <script>
    (function () {
      var tbody = document.getElementById("metrics-body");
      function renderRows(snapshot) {
        if (!tbody || !snapshot || !Array.isArray(snapshot.processes)) return;
        var existingByPid = new Map();
        for (var i = 0; i < tbody.children.length; i++) {
          var tr = tbody.children[i];
          existingByPid.set(tr.getAttribute("data-pid"), tr);
        }
        var seen = new Set();
        snapshot.processes.forEach(function (proc) {
          var key = String(proc.pid);
          seen.add(key);
          var row = existingByPid.get(key);
          if (!row) {
            row = document.createElement("tr");
            row.setAttribute("data-pid", key);
            for (var c = 0; c < 5; c++) {
              var td = document.createElement("td");
              if (c >= 2) td.className = "num";
              row.appendChild(td);
            }
            tbody.appendChild(row);
          }
          var cells = row.children;
          var vals = [
            String(proc.name || ""),
            String(proc.type || ""),
            String(proc.pid || 0),
            Number(proc.cpuPercent || 0).toFixed(1) + "%",
            Number(proc.memoryMB || 0).toFixed(1) + " MB"
          ];
          for (var j = 0; j < 5; j++) {
            if (cells[j].textContent !== vals[j]) cells[j].textContent = vals[j];
          }
        });
        existingByPid.forEach(function (row, key) {
          if (!seen.has(key) && row.parentNode === tbody) tbody.removeChild(row);
        });
      }
      if (window.minicodeAboutBridge && typeof window.minicodeAboutBridge.onTaskMetrics === "function") {
        window.minicodeAboutBridge.onTaskMetrics(renderRows);
      }
      window.addEventListener("keydown", function (e) { if (e.key === "Escape") window.close(); });
    })();
  </script>
</body>
</html>`;
  };

  const pushMetricsUpdate = () => {
    if (!taskWin || taskWin.isDestroyed?.()) return;
    // W10DW3-03: Push incremental metrics over IPC instead of reloading the entire
    // data:text/html document every 2s (preserves scroll position & text selection).
    taskWin.webContents?.send?.("minicode:taskManager:metrics", getMetricsSnapshot());
  };

  const open = () => {
    if (taskWin && !taskWin.isDestroyed?.()) {
      taskWin.focus?.();
      pushMetricsUpdate();
      return taskWin;
    }
    const parent = getParentWindow?.();
    const hasParent = Boolean(parent && !parent.isDestroyed?.());
    const zh = isChineseLocale(getLocale());
    const win = new BrowserWindow({
      width: 640,
      height: 420,
      minWidth: 480,
      minHeight: 300,
      parent: hasParent ? parent : undefined,
      show: true,
      title: zh ? "任务管理器" : "Task Manager",
      backgroundColor: nativeTheme?.shouldUseDarkColors ? "#16181d" : "#ffffff",
      autoHideMenuBar: true,
      webPreferences: {
        preload: preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webviewTag: false,
      },
    });
    taskWin = win;
    win.setMenuBarVisibility?.(false);
    win.webContents?.setWindowOpenHandler?.(() => ({ action: "deny" }));
    win.webContents?.on?.("will-navigate", (event, url) => {
      if (!String(url || "").startsWith("data:text/html;")) event.preventDefault();
    });
    win.on("closed", () => {
      if (refreshTimer) { clearInterval(refreshTimer); refreshTimer = null; }
      if (taskWin === win) taskWin = null;
    });
    const html = renderHtml(getMetricsSnapshot());
    void win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
    refreshTimer = setInterval(pushMetricsUpdate, 2_000);
    refreshTimer.unref?.();
    return win;
  };

  const dispose = () => {
    if (refreshTimer) { clearInterval(refreshTimer); refreshTimer = null; }
    if (taskWin && !taskWin.isDestroyed?.()) taskWin.destroy?.();
    taskWin = null;
  };

  return { open, getWindow: () => taskWin, getMetricsSnapshot, pushMetricsUpdate, dispose };
}

function traceMenuDescriptorForState(state, locale = "en-US") {
  const zh = isChineseLocale(locale);
  // Codex 49173 early-bootstrap-601: electron.appMenu.trace.* menu labels.
  switch (state) {
    case "awaitingStart":
      return { state, label: zh ? "等待开始跟踪…" : "Waiting to Start Trace…", enabled: false };
    case "recording":
      return { state, label: zh ? "停止性能跟踪" : "Stop Performance Trace", enabled: true };
    case "saving":
      return { state, label: zh ? "正在保存跟踪…" : "Saving Trace…", enabled: false };
    case "awaitingDetails":
      return { state, label: zh ? "正在等待跟踪详情…" : "Waiting for Trace Details…", enabled: true };
    case "uploading":
      return { state, label: zh ? "正在上传跟踪…" : "Uploading Trace…", enabled: false };
    case "idle":
    default:
      return { state: "idle", label: zh ? "开始性能跟踪" : "Start Performance Trace", enabled: true };
  }
}

function createTraceRecordingController({
  contentTracing = null,
  app = null,
  shell = null,
  exportTrace = null,
  getMainWindows = () => [],
  onStateChanged = () => {},
  logger = () => {},
  now = Date.now,
} = {}) {
  let state = "idle";
  let startedAt = null;
  let lastTracePath = null;
  let lastError = null;
  let startupTraceActive = false;

  const tracesDir = () => {
    const base = typeof app?.getPath === "function" ? app.getPath("userData") : os.tmpdir();
    return path.join(base, "traces");
  };
  const startupRequestPath = () => {
    const base = typeof app?.getPath === "function" ? app.getPath("userData") : os.tmpdir();
    return path.join(base, STARTUP_TRACE_REQUEST_FILE);
  };

  const getSnapshot = () => ({
    state,
    startedAt,
    lastTracePath,
    lastError,
    startupTraceActive,
  });

  const setState = (nextState, extra = {}) => {
    if (!TRACE_STATES.includes(nextState)) throw new Error(`Invalid trace recording state: ${nextState}`);
    state = nextState;
    if ("startedAt" in extra) startedAt = extra.startedAt;
    if ("lastTracePath" in extra) lastTracePath = extra.lastTracePath;
    if ("lastError" in extra) lastError = extra.lastError;
    const snapshot = getSnapshot();
    for (const window of getMainWindows()) {
      if (window && !window.isDestroyed?.()) {
        try { window.webContents?.send?.("minicode:trace:stateChanged", snapshot); } catch { /* ignore */ }
      }
    }
    try { onStateChanged(snapshot); } catch { /* ignore */ }
    return snapshot;
  };

  const startRecording = async ({ startup = false } = {}) => {
    if (state !== "idle") return getSnapshot();
    if (!contentTracing || typeof contentTracing.startRecording !== "function") {
      return setState("idle", { lastError: "Electron contentTracing is unavailable." });
    }
    startupTraceActive = Boolean(startup);
    setState("awaitingStart", { lastError: null });
    try {
      await contentTracing.startRecording({
        included_categories: ["*"],
      });
      return setState("recording", { startedAt: new Date(now()).toISOString(), lastError: null });
    } catch (error) {
      startupTraceActive = false;
      const message = error instanceof Error ? error.message : String(error || "unknown");
      logger(`[trace] failed to start recording: ${message}`);
      return setState("idle", { startedAt: null, lastError: message });
    }
  };

  const finalizeExport = async ({ reveal = true, cancel = false } = {}) => {
    if (state !== "awaitingDetails") return getSnapshot();
    if (cancel) {
      return setState("idle", { lastError: null });
    }
    const targetPath = lastTracePath;
    setState("uploading", { lastTracePath: targetPath, lastError: null });
    try {
      if (typeof exportTrace === "function" && targetPath) {
        await exportTrace(targetPath);
      }
      if (reveal && targetPath && shell && typeof shell.showItemInFolder === "function") {
        try { shell.showItemInFolder(targetPath); } catch { /* ignore */ }
      }
      logger(`[trace] finalized performance trace export at ${targetPath || "(unknown)"}`);
      return setState("idle", { lastTracePath: targetPath, lastError: null });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error || "unknown");
      logger(`[trace] failed to finalize trace export: ${message}`);
      return setState("idle", { lastTracePath: targetPath, lastError: message });
    }
  };

  const stopRecording = async ({ autoFinalize = false, reveal = true } = {}) => {
    if (state !== "recording") return getSnapshot();
    if (!contentTracing || typeof contentTracing.stopRecording !== "function") {
      return setState("idle", { lastError: "Electron contentTracing is unavailable." });
    }
    setState("saving", { lastError: null });
    try {
      const dir = tracesDir();
      await fs.promises.mkdir(dir, { recursive: true });
      const stamp = new Date(now()).toISOString().replace(/[:.]/g, "-");
      const prefix = startupTraceActive ? "startup-trace" : "trace";
      const targetPath = path.join(dir, `minicode-${prefix}-${stamp}.json`);
      const savedPath = await contentTracing.stopRecording(targetPath);
      const finalPath = typeof savedPath === "string" && savedPath ? savedPath : targetPath;
      startupTraceActive = false;
      // W10DW3-03: Pause cleanly at `awaitingDetails` so user/UI can confirm export
      // (or cancel) via `finalizeExport()` / `toggle()` rather than tearing through
      // `awaitingDetails -> uploading -> idle` synchronously in one microtask.
      setState("awaitingDetails", { lastTracePath: finalPath, startedAt: null, lastError: null });
      logger(`[trace] saved performance trace to ${finalPath}; awaiting export confirmation`);
      if (autoFinalize) {
        return finalizeExport({ reveal });
      }
      return getSnapshot();
    } catch (error) {
      startupTraceActive = false;
      const message = error instanceof Error ? error.message : String(error || "unknown");
      logger(`[trace] failed to stop/save recording: ${message}`);
      return setState("idle", { startedAt: null, lastError: message });
    }
  };

  const toggle = async () => {
    if (state === "idle") return startRecording({ startup: false });
    if (state === "recording") return stopRecording({ autoFinalize: false });
    if (state === "awaitingDetails") return finalizeExport({ reveal: true });
    return getSnapshot();
  };

  const restartAndRecordStartup = () => {
    const markerPath = startupRequestPath();
    try {
      fs.mkdirSync(path.dirname(markerPath), { recursive: true });
      atomicWriteTextSync(markerPath, JSON.stringify({ requestedAt: now() }));
    } catch (error) {
      logger(`[trace] failed to write startup trace marker: ${error?.message || error}`);
    }
    if (app && typeof app.relaunch === "function") {
      const existingArgs = Array.isArray(process.argv) ? process.argv.slice(1).filter(arg => arg !== "--record-startup-trace") : [];
      app.relaunch({ args: [...existingArgs, "--record-startup-trace"] });
    }
    if (app && typeof app.quit === "function") {
      app.quit();
    }
    return { scheduled: true, markerPath };
  };

  const consumePendingStartupTrace = (argv = process.argv) => {
    let shouldRecord = Array.isArray(argv) && argv.includes("--record-startup-trace");
    const markerPath = startupRequestPath();
    try {
      if (fs.existsSync(markerPath)) {
        const parsed = JSON.parse(fs.readFileSync(markerPath, "utf8"));
        fs.rmSync(markerPath, { force: true });
        if (Number.isFinite(Number(parsed?.requestedAt)) && now() - Number(parsed.requestedAt) <= STARTUP_TRACE_MAX_AGE_MS) {
          shouldRecord = true;
        }
      }
    } catch {
      try { fs.rmSync(markerPath, { force: true }); } catch { /* ignore */ }
    }
    return shouldRecord;
  };

  const maybeStartPendingStartupTrace = async (argv = process.argv) => {
    if (!consumePendingStartupTrace(argv)) return false;
    await startRecording({ startup: true });
    return state === "recording";
  };

  return {
    getState: getSnapshot,
    setState,
    getMenuItemDescriptor: (locale) => traceMenuDescriptorForState(state, locale),
    startRecording,
    stopRecording,
    finalizeExport,
    toggle,
    restartAndRecordStartup,
    consumePendingStartupTrace,
    maybeStartPendingStartupTrace,
  };
}

module.exports = {
  ABOUT_WINDOW_WIDTH,
  ABOUT_WINDOW_HEIGHT,
  TRACE_STATES,
  formatBuildInfo,
  resolveReleaseDate,
  buildAboutHtml,
  traceMenuDescriptorForState,
  createAboutWindowController,
  createTaskManagerWindowController,
  createTraceRecordingController,
};
