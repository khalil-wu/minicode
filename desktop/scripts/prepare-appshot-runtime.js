"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

function compileAppshotSlice(desktopRoot, arch, outputPath) {
  const targetArch = arch === "arm64" ? "arm64" : "x86_64";
  execFileSync("/usr/bin/xcrun", ["swiftc", "-O", "-target",
    `${targetArch}-apple-macosx14.0`,
    path.join(desktopRoot, "native", "native-window-support.swift"),
    path.join(desktopRoot, "native", "appshot-macos.swift"), "-o", outputPath], { stdio: "inherit" });
}

function prepareAppshotRuntime(architecture = process.arch) {
  if (process.platform !== "darwin") return;
  const desktopRoot = path.resolve(__dirname, "..");
  const runtimeRoot = path.join(desktopRoot, "appshot-runtime");
  fs.mkdirSync(runtimeRoot, { recursive: true });
  const finalBinary = path.join(runtimeRoot, "appshot-macos");
  if (architecture === "universal") {
    const arm64Binary = path.join(runtimeRoot, "appshot-macos.arm64");
    const x64Binary = path.join(runtimeRoot, "appshot-macos.x86_64");
    try {
      compileAppshotSlice(desktopRoot, "arm64", arm64Binary);
      compileAppshotSlice(desktopRoot, "x64", x64Binary);
      execFileSync("/usr/bin/lipo", ["-create", arm64Binary, x64Binary, "-output", finalBinary], { stdio: "inherit" });
    } finally {
      fs.rmSync(arm64Binary, { force: true });
      fs.rmSync(x64Binary, { force: true });
    }
    return;
  }
  compileAppshotSlice(desktopRoot, architecture, finalBinary);
}

if (require.main === module) prepareAppshotRuntime();
module.exports = { prepareAppshotRuntime };
