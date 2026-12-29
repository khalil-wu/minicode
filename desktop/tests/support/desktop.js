"use strict";

const { createRequire } = require("node:module");
const path = require("node:path");

// Source executed in vm contexts resolves relative imports from the desktop entry.
const desktopRoot = path.resolve(__dirname, "../..");
const fixturesRoot = path.resolve(__dirname, "../fixtures");
const scriptsRoot = path.join(desktopRoot, "scripts");
const requireDesktop = createRequire(path.join(desktopRoot, "main.js"));

module.exports = { desktopRoot, fixturesRoot, requireDesktop, scriptsRoot };
