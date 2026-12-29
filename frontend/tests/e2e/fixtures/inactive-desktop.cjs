const { app, BrowserWindow } = require("electron");
const path = require("node:path");
const { configureIsolatedElectron } = require("../../../../desktop/tests/support/isolated-electron");

configureIsolatedElectron(app);
app.commandLine.appendSwitch("disable-renderer-backgrounding");
BrowserWindow.prototype.show = function () { this.showInactive(); };
BrowserWindow.prototype.focus = function () {};
if (process.env.MINICODE_E2E_ISOLATION_ROOT) {
  app.on("browser-window-created", (_, window) => {
    window.setPosition(-16000, -16000);
    window.setFocusable(false);
  });
}
require(path.resolve(__dirname, "../../../../desktop/main.js"));
