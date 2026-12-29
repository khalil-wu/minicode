"use strict";

const { app } = require("electron");
const { configureIsolatedElectron } = require("./isolated-electron");

// Exercise the real UI without registering the disposable desktop as the
// operating system's handler for minicode://. Keep normal window behavior.
configureIsolatedElectron(app);
require("../../main.js");
