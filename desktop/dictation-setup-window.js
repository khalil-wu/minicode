"use strict";

const path = require("node:path");
const { pathToFileURL } = require("node:url");

function createDictationSetupWindow({ BrowserWindow, screen, hotkeys, getFrontendTarget, getLocale, onError, isAppQuitting = () => false, nativeTheme }) {
  let window;
  let opening;
  let allowClose = false;
  const owns = sender => window && !window.isDestroyed() && sender === window.webContents ? window : null;
  const focused = (current, value) => void hotkeys.setSetupFocused(value).catch(reason => {
    onError(reason);
    if (window === current && !current.isDestroyed()) current.webContents.send("minicode:dictation:setup-error", reason.message);
  });
  const setupTarget = () => {
    const frontend = getFrontendTarget();
    return frontend.type === "url" ? new URL("dictation-setup.html", frontend.value).toString()
      : pathToFileURL(path.join(path.dirname(frontend.value), "dictation-setup.html")).toString();
  };
  const bounds = () => {
    const area = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
    const width = Math.min(600, area.width), height = Math.min(900, area.height);
    return { x: Math.round(area.x + (area.width - width) / 2), y: Math.round(area.y + (area.height - height) / 2), width, height };
  };
  const sendLocale = current => { if (current && !current.isDestroyed()) current.webContents.send("minicode:dictation:locale", getLocale()); };
  const show = current => { sendLocale(current); current.setBounds(bounds()); current.show(); current.focus(); };
  return {
    getWindowForSender: owns,
    syncLocale() { sendLocale(window); },
    prepareClose() { allowClose = true; },
    cancelClose() { allowClose = false; },
    dispose() {
      allowClose = true;
      const current = window;
      window = undefined;
      hotkeys.setSetupWindow(undefined);
      if (current && !current.isDestroyed()) current.destroy();
    },
    async open() {
      allowClose = false;
      if (opening) { const current = await opening; show(current); return; }
      if (window && !window.isDestroyed()) { show(window); return; }
      opening = (async () => {
        const backgroundColor = nativeTheme?.shouldUseDarkColors ? "#111317" : "#ffffff";
        const current = window = new BrowserWindow({ ...bounds(), show: false, resizable: false, minimizable: false, maximizable: false, fullscreenable: false,
          title: "Dictate anywhere", titleBarStyle: "hiddenInset", trafficLightPosition: { x: 10, y: 10 }, backgroundColor,
          webPreferences: { preload: path.join(__dirname, "dictation-setup-preload.js"), contextIsolation: true, sandbox: true, nodeIntegration: false,
            additionalArguments: ["--minicode-dictation-locale=" + getLocale()] } });
        const senderId = current.webContents.id;
        hotkeys.setSetupWindow(current);
        const target = setupTarget();
        current.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
        for (const eventName of ["will-navigate", "will-redirect"]) current.webContents.on(eventName, (event, destination) => {
          if (destination !== target) event.preventDefault();
        });
        current.on("focus", () => focused(current, true));
        current.on("blur", () => focused(current, false));
        current.on("hide", () => focused(current, false));
        current.on("close", event => {
          if (allowClose || isAppQuitting()) return;
          event.preventDefault();
          current.hide();
        });
        current.on("closed", () => {
          focused(current, false); hotkeys.releaseWindow(senderId);
          if (window === current) { window = undefined; hotkeys.setSetupWindow(undefined); }
        });
        current.webContents.on("did-start-navigation", (_event, _url, isInPlace, isMainFrame) => {
          if (isMainFrame && !isInPlace) { focused(current, false); hotkeys.releaseWindow(senderId); }
        });
        current.webContents.on("did-finish-load", () => { if (current.isFocused()) focused(current, true); });
        current.webContents.on("render-process-gone", () => { focused(current, false); hotkeys.releaseWindow(senderId); current.destroy(); });
        try { await current.loadURL(target); }
        catch (reason) { if (!current.isDestroyed()) current.destroy(); throw reason; }
        show(current);
        return current;
      })().finally(() => { opening = undefined; });
      await opening;
    },
    close(sender) { const current = owns(sender); if (current) current.close(); },
  };
}

module.exports = { createDictationSetupWindow };
