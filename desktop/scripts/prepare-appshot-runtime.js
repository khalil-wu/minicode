"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

function normalizeMacArchitecture(architecture = process.arch) {
  const normalized = typeof architecture === "string" ? architecture.trim().toLowerCase() : "";
  if (normalized === "arm64" || normalized === "aarch64") return "arm64";
  if (normalized === "x64" || normalized === "x86_64") return "x64";
  if (normalized === "universal") return "universal";
  throw new RangeError(`Unsupported macOS architecture for appshot runtime: ${String(architecture)}`);
}

function verifyCompiledBinary(binaryPath) {
  const stat = fs.statSync(binaryPath);
  if (!stat.isFile() || stat.size <= 0) {
    throw new Error(`Compiled appshot binary is empty or missing: ${binaryPath}`);
  }
  const sha256 = crypto.createHash("sha256").update(fs.readFileSync(binaryPath)).digest("hex");
  return { path: binaryPath, size: stat.size, sha256 };
}

function compileAppshotSlice(desktopRoot, arch, outputPath) {
  const targetArch = arch === "arm64" ? "arm64" : "x86_64";
  execFileSync("/usr/bin/xcrun", ["swiftc", "-O", "-target",
    `${targetArch}-apple-macosx14.0`,
    path.join(desktopRoot, "native", "native-window-support.swift"),
    path.join(desktopRoot, "native", "appshot-macos.swift"), "-o", outputPath], { stdio: "inherit" });
}

function prepareAppshotRuntime(rawArchitecture = process.arch) {
  const architecture = normalizeMacArchitecture(rawArchitecture);
  if (process.platform !== "darwin") return null;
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
    return { architecture, outputs: [verifyCompiledBinary(finalBinary)] };
  }
  compileAppshotSlice(desktopRoot, architecture, finalBinary);
  return { architecture, outputs: [verifyCompiledBinary(finalBinary)] };
}

if (require.main === module) prepareAppshotRuntime();
module.exports = { prepareAppshotRuntime, normalizeMacArchitecture };
