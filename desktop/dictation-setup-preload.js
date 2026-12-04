"use strict";

const { contextBridge, ipcRenderer } = require("electron");
const subscribe = (channel, callback) => {
  const listener = (_event, value) => callback(value);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
};

let currentLocale = (process.argv.find(value => value.startsWith("--minicode-dictation-locale=")) || "").slice("--minicode-dictation-locale=".length);
const localeListeners = new Set();
ipcRenderer.on("minicode:dictation:locale", (_event, value) => {
  if (typeof value === "string") currentLocale = value;
  for (const callback of localeListeners) callback(value);
});
const subscribeLocale = (callback) => {
  localeListeners.add(callback);
  return () => { localeListeners.delete(callback); };
};

contextBridge.exposeInMainWorld("__MINICODE_DICTATION_SETUP__", {
  get locale() { return currentLocale; },
  getLocale: () => currentLocale,
  get: () => ipcRenderer.invoke("minicode:dictation:get"),
  getSetup: () => ipcRenderer.invoke("minicode:dictation:getSetup"),
  getPreferences: () => ipcRenderer.invoke("minicode:dictation:getPreferences"),
  getLocalRuntime: () => ipcRenderer.invoke("minicode:dictation:getLocalRuntime"),
  openProviderSettings: () => ipcRenderer.invoke("minicode:dictation:openProviderSettings"),
  requestPermission: permission => ipcRenderer.invoke("minicode:dictation:requestPermission", permission),
  enable: () => ipcRenderer.invoke("minicode:dictation:enable"),
  trialPress: value => ipcRenderer.invoke("minicode:dictation:trialPress", value),
  trialCancel: () => ipcRenderer.invoke("minicode:dictation:trialCancel"),
  started: token => ipcRenderer.invoke("minicode:dictation:started", token),
  insert: (token, text) => ipcRenderer.invoke("minicode:dictation:insert", token, text),
  complete: token => ipcRenderer.invoke("minicode:dictation:complete", token),
  close: () => ipcRenderer.invoke("minicode:dictation:closeSetup"),
  onEvent: callback => subscribe("minicode:dictation:event", callback),
  onState: callback => subscribe("minicode:dictation:state", callback),
  onError: callback => subscribe("minicode:dictation:setup-error", callback),
  onLocale: subscribeLocale,
  onLocaleChanged: subscribeLocale,
});
