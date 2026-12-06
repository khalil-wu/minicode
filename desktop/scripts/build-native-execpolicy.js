#!/usr/bin/env node
"use strict";

/**
 * Cross-platform builder & multi-architecture staging script for native-execpolicy (NAT-03).
 * Supports all 6 platform/arch triples via --target <triple> or MINICODE_EXECPOLICY_TARGET:
 *   darwin-arm64 (aarch64-apple-darwin)
 *   darwin-x64   (x86_64-apple-darwin)
 *   linux-x64    (x86_64-unknown-linux-gnu)
 *   linux-arm64  (aarch64-unknown-linux-gnu)
 *   win32-x64    (x86_64-pc-windows-msvc)
 *   win32-arm64  (aarch64-pc-windows-msvc)
 */

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  SUPPORTED_ARCH_TRIPLES,
  resolveArchSpec,
  resolveTargetSpec,
} = require("../native-execpolicy");

function parseCliArgs(argv = process.argv.slice(2), env = process.env) {
  const parsed = {
    target: env?.MINICODE_EXECPOLICY_TARGET || "",
    outputDir: "",
    cargo: env?.MINICODE_EXECPOLICY_CARGO || "",
    python: env?.MINICODE_PYTHON || (process.platform === "win32" ? "python" : "python3"),
    dryRun: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--target" && argv[i + 1]) {
      parsed.target = argv[++i];
    } else if (arg.startsWith("--target=")) {
      parsed.target = arg.slice("--target=".length);
    } else if ((arg === "--output-dir" || arg === "--output-directory") && argv[i + 1]) {
      parsed.outputDir = argv[++i];
    } else if (arg === "--cargo" && argv[i + 1]) {
      parsed.cargo = argv[++i];
    } else if (arg === "--python" && argv[i + 1]) {
      parsed.python = argv[++i];
    } else if (arg === "--dry-run") {
      parsed.dryRun = true;
    }
  }
  return parsed;
}

function resolveBuildPlan(options = {}, { desktopDir = path.resolve(__dirname, ".."), platform = process.platform, arch = process.arch } = {}) {
  const spec = options.target
    ? resolveTargetSpec(options.target)
    : resolveArchSpec(platform, arch);
  if (!spec) {
    throw new Error(
      `Unsupported native-execpolicy target '${options.target || `${platform}-${arch}`}'. Supported: ${SUPPORTED_ARCH_TRIPLES.join(", ")}`,
    );
  }
  const outputDirectory = options.outputDir
    ? path.resolve(options.outputDir)
    : path.resolve(desktopDir, "..", "backend", "permissions", "resources", "execpolicy", spec.rustTarget);
  const cargoPath = options.cargo
    ? path.resolve(options.cargo)
    : path.join(os.homedir(), ".cargo", "bin", process.platform === "win32" ? "cargo.exe" : "cargo");
  const prepareScript = path.join(desktopDir, "scripts", "prepare-execpolicy-runtime.py");
  return {
    archTriple: spec.archTriple,
    rustTarget: spec.rustTarget,
    binaryName: spec.binaryName,
    outputDirectory,
    binaryOutputPath: path.join(outputDirectory, spec.binaryName),
    cargoPath,
    prepareScript,
    pythonCommand: options.python || (process.platform === "win32" ? "python" : "python3"),
  };
}

function runBuild(argv = process.argv.slice(2), env = process.env) {
  const cli = parseCliArgs(argv, env);
  const plan = resolveBuildPlan(cli);
  if (cli.dryRun) {
    return plan;
  }
  if (!fs.existsSync(plan.cargoPath)) {
    throw new Error(`Pinned cargo binary not found at ${plan.cargoPath}. Pass --cargo <path> or set MINICODE_EXECPOLICY_CARGO.`);
  }
  const args = [
    plan.prepareScript,
    "--cargo",
    plan.cargoPath,
    "--output-directory",
    plan.outputDirectory,
    "--target",
    plan.rustTarget,
  ];
  execFileSync(plan.pythonCommand, args, { stdio: "inherit" });
  return plan;
}

if (require.main === module) {
  try {
    const plan = runBuild();
    if (process.argv.includes("--dry-run")) {
      console.log(JSON.stringify(plan, null, 2));
    }
  } catch (error) {
    console.error(`[build-native-execpolicy] ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}

module.exports = {
  parseCliArgs,
  resolveBuildPlan,
  runBuild,
};
