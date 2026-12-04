"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

function compileCuaSlice(desktopRoot, arch) {
  const targetArch = arch === "arm64" ? "arm64" : "x86_64";
  const nativeArchitecture = arch === "arm64" ? "aarch64" : "x86_64";
  const runtimeRoot = path.resolve(desktopRoot, "../backend/mcp/resources", `${nativeArchitecture}-apple-darwin`);
  fs.mkdirSync(runtimeRoot, { recursive: true });
  execFileSync("/usr/bin/xcrun", ["swiftc", "-O", "-target",
    `${targetArch}-apple-macosx14.0`,
    path.join(desktopRoot, "native", "native-window-support.swift"),
    path.join(desktopRoot, "native", "cua-macos.swift"), "-o", path.join(runtimeRoot, "cua-macos")], { stdio: "inherit" });
}

function prepareNativeCuaRuntime(architecture = process.arch) {
  if (process.platform !== "darwin") return;
  const desktopRoot = path.resolve(__dirname, "..");
  if (architecture === "universal") {
    compileCuaSlice(desktopRoot, "arm64");
    compileCuaSlice(desktopRoot, "x64");
    return;
  }
  compileCuaSlice(desktopRoot, architecture);
}

if (require.main === module) prepareNativeCuaRuntime();
module.exports = { prepareNativeCuaRuntime };
