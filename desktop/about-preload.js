"use strict";

const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("minicodeAboutBridge", {
  copyBuildInfo: () => ipcRenderer.invoke("minicode:about:copyBuildInfo"),
  close: () => ipcRenderer.invoke("minicode:about:close"),
  onTaskMetrics: (callback) => {
    const listener = (_event, snapshot) => callback(snapshot);
    ipcRenderer.on("minicode:taskManager:metrics", listener);
    return () => ipcRenderer.removeListener("minicode:taskManager:metrics", listener);
  },
});
