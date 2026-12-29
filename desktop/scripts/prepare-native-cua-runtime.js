"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { compileSwiftHelper } = require("./compile-swift-helper");

function normalizeMacArchitecture(architecture = process.arch) {
  const normalized = typeof architecture === "string" ? architecture.trim().toLowerCase() : "";
  if (normalized === "arm64" || normalized === "aarch64") return "arm64";
  if (normalized === "x64" || normalized === "x86_64") return "x64";
  if (normalized === "universal") return "universal";
  throw new RangeError(`Unsupported macOS architecture for native CUA runtime: ${String(architecture)}`);
}

function verifyCompiledBinary(binaryPath) {
  const stat = fs.statSync(binaryPath);
  if (!stat.isFile() || stat.size <= 0) {
    throw new Error(`Compiled native CUA binary is empty or missing: ${binaryPath}`);
  }
  const sha256 = crypto.createHash("sha256").update(fs.readFileSync(binaryPath)).digest("hex");
  return { path: binaryPath, size: stat.size, sha256 };
}

function compileCuaSlice(desktopRoot, arch) {
  const nativeArchitecture = arch === "arm64" ? "aarch64" : "x86_64";
  const runtimeRoot = path.resolve(desktopRoot, "../backend/mcp/resources", `${nativeArchitecture}-apple-darwin`);
  const outputPath = path.join(runtimeRoot, "cua-macos");
  fs.mkdirSync(runtimeRoot, { recursive: true });
  compileSwiftHelper(desktopRoot, arch, "cua-macos.swift", outputPath);
  return verifyCompiledBinary(outputPath);
}

function prepareNativeCuaRuntime(rawArchitecture = process.arch) {
  const architecture = normalizeMacArchitecture(rawArchitecture);
  if (process.platform !== "darwin") return null;
  const desktopRoot = path.resolve(__dirname, "..");
  if (architecture === "universal") {
    return {
      architecture,
      outputs: [
        compileCuaSlice(desktopRoot, "arm64"),
        compileCuaSlice(desktopRoot, "x64"),
      ],
    };
  }
  return {
    architecture,
    outputs: [compileCuaSlice(desktopRoot, architecture)],
  };
}

if (require.main === module) prepareNativeCuaRuntime();
module.exports = { prepareNativeCuaRuntime, normalizeMacArchitecture };
