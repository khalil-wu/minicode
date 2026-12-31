"use strict";

const { contextBridge, ipcRenderer } = require("electron");

const listen = (channel, callback) => {
  const receive = (_event, value) => callback(value);
  ipcRenderer.on(channel, receive);
  return () => ipcRenderer.removeListener(channel, receive);
};
const runtime = ipcRenderer.sendSync("minicode:miniQuickChat:runtime");
ipcRenderer.on("minicode:runtime:changed", (_event, next) => {
  if (next.revision > runtime.revision) window.location.reload();
});
const desktop = {
  platformInfo: { isDesktop: true, platform: process.platform, arch: process.arch },
  preferences: { get: () => ipcRenderer.invoke("minicode:miniQuickChat:preferences"),
    onChanged: callback => listen("minicode:preferences:changed", callback) },
  windowControls: {
    captureUnloadIntent: () => ipcRenderer.sendSync("minicode:miniQuickChat:unload:capture"),
    resumeUnload: id => ipcRenderer.invoke("minicode:miniQuickChat:unload:resume", id),
  },
  miniQuickChat: {
    hide: () => ipcRenderer.invoke("minicode:miniQuickChat:hide"),
    resize: bounds => ipcRenderer.invoke("minicode:miniQuickChat:resize", bounds),
    markRead: conversationId => ipcRenderer.invoke("minicode:miniQuickChat:markRead", conversationId),
    openInMain: request => ipcRenderer.invoke("minicode:miniQuickChat:openInMain", request),
    onFocus: callback => listen("minicode:miniQuickChat:focus", callback),
    onVisibilityChanged: callback => listen("minicode:miniQuickChat:visibility", callback),
    onOverlayAction: callback => listen("minicode:miniQuickChat:overlayAction", callback),
  },
  appshots: {
    get: () => ipcRenderer.invoke("minicode:miniQuickChat:appshots:get"),
    publishRoute: route => ipcRenderer.invoke("minicode:miniQuickChat:appshots:route", route),
    frontmostWindow: () => ipcRenderer.invoke("minicode:miniQuickChat:appshots:frontmostWindow"),
    capture: async request => {
      const result = await ipcRenderer.invoke("minicode:miniQuickChat:appshots:capture", request);
      if (result.error) {
        const error = new Error(result.error);
        if (result.abandoned) error.name = "AbortError";
        throw error;
      }
      return result.context;
    },
    cancelCapture: id => ipcRenderer.invoke("minicode:miniQuickChat:appshots:cancelCapture", id),
    onStateChanged: callback => listen("minicode:appshots:stateChanged", callback),
    onShortcut: callback => listen("minicode:appshots:shortcut", callback),
    onCaptureEvent: callback => listen("minicode:appshots:captureEvent", callback),
  },
};
contextBridge.exposeInMainWorld("__MINICODE_RUNTIME__", { ...runtime, windowKind: "mini-quick-chat", desktop });
