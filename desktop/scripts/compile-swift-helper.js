"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

// xcrun may refresh its own system cache even with --no-cache. Isolated
// builders can select the compiler and SDK directly and supply an existing
// module cache. Never fall back to tool discovery after an explicit choice.
function resolveSwiftCompiler(env = process.env) {
  if (env.MINICODE_SWIFTC === undefined) return { command: "/usr/bin/xcrun", args: ["swiftc"] };
  const command = env.MINICODE_SWIFTC;
  if (!path.isAbsolute(command) || !fs.statSync(command, { throwIfNoEntry: false })?.isFile()) {
    throw new Error("MINICODE_SWIFTC must point to an existing compiler executable");
  }
  fs.accessSync(command, fs.constants.X_OK);
  for (const name of ["SDKROOT", "SWIFT_MODULECACHE_PATH"]) {
    const dir = env[name] || "";
    if (!path.isAbsolute(dir) || !fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error(`${name} must point to an existing directory when MINICODE_SWIFTC is set`);
    }
  }
  const cache = env.SWIFT_MODULECACHE_PATH;
  fs.accessSync(cache, fs.constants.W_OK);
  return { command, args: [
    "-tools-directory", path.dirname(command), "-sdk", env.SDKROOT,
    "-module-cache-path", cache, "-clang-scanner-module-cache-path", cache, "-sdk-module-cache-path", cache,
  ] };
}

function compileSwiftHelper(desktopRoot, arch, source, outputPath) {
  const { command, args } = resolveSwiftCompiler();
  const targetArch = arch === "arm64" ? "arm64" : "x86_64";
  execFileSync(command, [...args, "-O", "-target", `${targetArch}-apple-macosx14.0`,
    path.join(desktopRoot, "native", "native-window-support.swift"),
    path.join(desktopRoot, "native", source), "-o", outputPath], { stdio: "inherit" });
}

module.exports = { compileSwiftHelper, resolveSwiftCompiler };
