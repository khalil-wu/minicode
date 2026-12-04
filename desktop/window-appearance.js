"use strict";

const os = require("node:os");
const { app, nativeTheme, screen } = require("electron");

const appearances = new Map();

// Source main-C4DYk222 DI/I9/L9/u3e/d3e/l3e. Stock Electron exposes
// setBackgroundMaterial on Windows 11 22H2+, rather than Source's private
// BrowserWindow.isSystemBackdropSupported capability query.
function supportsTranslucency() {
  if (process.platform === "darwin") return true;
  if (process.platform !== "win32") return false;
  return Number(os.release().split(".")[2]) >= 22621
    && app.getGPUFeatureStatus().gpu_compositing === "enabled";
}

function getSystemThemeVariant() {
  return nativeTheme.shouldUseDarkColors ? "dark" : "light";
}

function appearanceState(window, options) {
  const supported = supportsTranslucency();
  const systemThemeVariant = getSystemThemeVariant();
  const dark = options.themeMode === "system" ? nativeTheme.shouldUseDarkColors : options.themeMode === "dark";
  const bounds = window && typeof window.getBounds === "function"
    ? window.getBounds()
    : { x: 0, y: 0, width: 1200, height: 800 };
  const scale = process.platform === "darwin" ? screen.getDisplayMatching(bounds).scaleFactor : 1;
  const largeMacWindow = process.platform === "darwin"
    && Math.max(bounds.width, bounds.height) * scale >= 3840
    && Math.min(bounds.width, bounds.height) * scale >= 2160;
  const focused = window && typeof window.isFocused === "function" ? window.isFocused() : true;
  return {
    supportsTranslucency: supported,
    opaque: options.opaqueWindows || !supported
      || process.platform === "darwin" && (!focused || largeMacWindow),
    theme: dark ? "dark" : "light",
    systemThemeVariant,
  };
}

function getInitialAppearanceSnapshot(window, preferences = {}) {
  const record = window ? appearances.get(window) : null;
  const options = record?.options ?? {
    themeMode: ["system", "light", "dark"].includes(preferences?.themeMode) ? preferences.themeMode : "system",
    opaqueWindows: Boolean(preferences?.opaqueWindows),
  };
  const state = appearanceState(window, options);
  return {
    theme: state.theme,
    systemThemeVariant: state.systemThemeVariant,
    opaque: state.opaque,
    opaqueWindowSurfaceEnabled: state.opaque,
    supportsTranslucency: state.supportsTranslucency,
    reducedMotionPreference: Boolean(preferences?.reducedMotion || nativeTheme.prefersReducedTransparency),
    platform: process.platform,
    arch: process.arch || "",
  };
}

function apply(window) {
  const record = appearances.get(window);
  if (!record || !window || window.isDestroyed?.()) return null;
  const state = appearanceState(window, record.options);
  const prevState = record.state;
  if (prevState && prevState.opaque === state.opaque
    && prevState.theme === state.theme
    && prevState.systemThemeVariant === state.systemThemeVariant
    && prevState.supportsTranslucency === state.supportsTranslucency) return state;
  window.setBackgroundColor(state.opaque ? state.theme === "dark" ? "#000000" : "#f9f9f9" : "#00000000");
  if (process.platform === "win32") window.setBackgroundMaterial(state.opaque ? "none" : "mica");
  if (process.platform === "darwin") window.setVibrancy(state.opaque ? null : "menu");
  record.state = state;
  window.webContents.send("minicode:window:appearance", state);
  if (!prevState || prevState.theme !== state.theme || prevState.systemThemeVariant !== state.systemThemeVariant) {
    window.webContents.send("minicode:window:systemThemeVariantUpdated", {
      theme: state.theme,
      systemThemeVariant: state.systemThemeVariant,
      opaque: state.opaque,
      supportsTranslucency: state.supportsTranslucency,
    });
  }
  return state;
}

function set(window, options) {
  if (!["system", "light", "dark"].includes(options.themeMode) || typeof options.opaqueWindows !== "boolean") {
    throw new Error("Invalid window appearance");
  }
  if (!appearances.has(window)) {
    appearances.set(window, { options, state: null });
    const update = () => apply(window);
    window.on("focus", update);
    window.on("blur", update);
    window.on("resize", update);
    nativeTheme.on("updated", update);
    window.once("closed", () => {
      nativeTheme.off("updated", update);
      appearances.delete(window);
    });
  }
  appearances.get(window).options = options;
  // The theme preference is shared by every window, and the native frame,
  // Mica backdrop, menus and scrollbars only follow nativeTheme.
  nativeTheme.themeSource = options.themeMode;
  return apply(window);
}

function get(window) {
  return appearanceState(window, appearances.get(window)?.options ?? { themeMode: "system", opaqueWindows: false });
}

module.exports = { set, get, getSystemThemeVariant, getInitialAppearanceSnapshot };
