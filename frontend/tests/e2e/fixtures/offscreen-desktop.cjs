const { app } = require("electron");
const path = require("node:path");

const { configureIsolatedElectron } = require("../../../../desktop/tests/support/isolated-electron");
configureIsolatedElectron(app);

// Exercise the production desktop without showing or focusing its test window.
app.commandLine.appendSwitch("disable-renderer-backgrounding");
app.on("browser-window-created", (_, window) => {
  window.show = () => {};
  window.showInactive = () => {};
  window.setBounds({ x: -16000, y: -16000, width: 1246, height: 911 });
  window.webContents.setBackgroundThrottling(false);
});
require(path.resolve(__dirname, "../../../../desktop/main.js"));
