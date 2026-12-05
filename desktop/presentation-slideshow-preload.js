"use strict";

const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("__MINICODE_SLIDESHOW__", {
  onSlideshowState(callback) {
    if (typeof callback !== "function") return () => {};
    const listener = (_event, state) => callback(state);
    ipcRenderer.on("minicode:artifactSession:slideshowState", listener);
    return () => ipcRenderer.removeListener("minicode:artifactSession:slideshowState", listener);
  },
});
