"use strict";

const { contextBridge, ipcRenderer } = require("electron");

const FRAME_CHANNEL = "minicode:cuaPip:frame";
const STATE_CHANNEL = "minicode:cuaPip:state";
const CONTROL_CHANNEL = "minicode:cuaPip:control";

contextBridge.exposeInMainWorld("minicodeCuaPipBridge", Object.freeze({
  onFrame: (callback) => {
    if (typeof callback !== "function") return () => {};
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on(FRAME_CHANNEL, listener);
    return () => ipcRenderer.removeListener(FRAME_CHANNEL, listener);
  },
  onState: (callback) => {
    if (typeof callback !== "function") return () => {};
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on(STATE_CHANNEL, listener);
    return () => ipcRenderer.removeListener(STATE_CHANNEL, listener);
  },
  control: (action, payload = {}) => ipcRenderer.invoke(CONTROL_CHANNEL, { action, ...payload }),
}));
