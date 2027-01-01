const { app } = require("electron");
const { EventEmitter } = require("node:events");
const path = require("node:path");

const { configureIsolatedElectron } = require("../../../../desktop/tests/support/isolated-electron");
configureIsolatedElectron(app);

if (process.env.MINICODE_E2E_CANCEL_LOCAL_RESTORE === "1") {
  // The restored guest can ask for approval before firstWindow() resolves.
  // A native sheet on an invisible window blocks all later surface captures.
  const { dialog } = require("electron");
  const original = dialog.showMessageBox;
  module.exports.cancelledLocalRestores = 0;
  dialog.showMessageBox = (...args) => {
    const options = args.at(-1);
    if (options.title === "Open local browser target?" && options.cancelId === 0 && options.buttons?.[0] === "Cancel") {
      module.exports.cancelledLocalRestores++;
      return Promise.resolve({ response: options.cancelId, checkboxChecked: false });
    }
    return original.apply(dialog, args);
  };
}

// Hiding BrowserWindows does not hide a native Tray. Keep preference reads,
// persistence and menu construction live, isolating only the system icon.
const taskPresence = require("../../../../desktop/task-presence");
const { createTaskPresence } = taskPresence;
const trays = new Set();
class OffscreenTray extends EventEmitter {
  constructor() { super(); trays.add(this); }
  setToolTip() {}
  setContextMenu() {}
  setImage() {}
  popUpContextMenu() {}
  destroy() { this.removeAllListeners(); trays.delete(this); }
}
taskPresence.createTaskPresence = options => createTaskPresence({ ...options, Tray: OffscreenTray });
module.exports.activeTrayCount = () => trays.size;

// Exercise the production desktop without showing or focusing its test window.
app.commandLine.appendSwitch("disable-renderer-backgrounding");
if (process.platform === "darwin") app.setActivationPolicy("prohibited");
app.focus = () => {};
app.on("browser-window-created", (_, window) => {
  // Focusing a restored window can order it on screen without calling show().
  // Leave webContents.focus() alone for keyboard and cross-view tests.
  for (const method of ["show", "showInactive", "focus", "restore"]) window[method] = () => {};
  if (process.platform === "darwin") {
    window.setFocusable(false);
    window.setOpacity(0);
    window.setIgnoreMouseEvents(true);
  }
  const park = () => window.setBounds({ x: -16000, y: -16000, width: 1246, height: 911 });
  park();
  // macOS can still restore the native window after did-finish-load, bypassing
  // the JS methods. Keep it noninteractive even during the notification.
  window.on("show", () => {
    const exposed = process.platform === "darwin"
      && (window.isFocused() || window.isFocusable() || window.getOpacity() !== 0);
    window.hide();
    park();
    if (exposed || window.isVisible() || window.isFocused()) {
      throw new Error("Failed to keep the desktop test window hidden");
    }
  });
  window.on("move", () => {
    if (window.isDestroyed() || window.getParentWindow()) return;
    const { x, width } = window.getBounds();
    if (x + width > 0) window.setPosition(-16000, -16000);
  });
  window.webContents.setBackgroundThrottling(false);
});
require(path.resolve(__dirname, "../../../../desktop/main.js"));
