"use strict";

const { spawnSync } = require("node:child_process");
const path = require("node:path");

const desktopDir = path.resolve(__dirname, "..");
const args = new Set(process.argv.slice(2));
const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
const env = { ...process.env };

function runNpmBuild() {
  const buildEnv = { ...env, MINICODE_VITE_RELATIVE_BASE: "1" };
  const result = spawnSync(npmCmd, ["--prefix", "../frontend", "run", "build"], {
    cwd: desktopDir,
    env: buildEnv,
    stdio: "inherit",
    shell: process.platform === "win32",
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

if (args.has("--build-frontend-only")) {
  if (env.MINICODE_DESKTOP_DRY_RUN === "1") {
    console.log(JSON.stringify({
      command: npmCmd,
      args: ["--prefix", "../frontend", "run", "build"],
      cwd: desktopDir,
      MINICODE_VITE_RELATIVE_BASE: "1",
    }));
    process.exit(0);
  }
  runNpmBuild();
  process.exit(0);
}

if (args.has("--build-frontend") && env.MINICODE_DESKTOP_DRY_RUN !== "1") {
  runNpmBuild();
}

env.PYTHONUTF8 = "1";
env.PYTHONIOENCODING = "utf-8";
delete env.ELECTRON_RUN_AS_NODE;

if (args.has("--devfrontend")) {
  env.MINICODE_FRONTEND_URL = "http://127.0.0.1:5173";
}
if (args.has("--figma")) {
  env.MINICODE_ENABLE_FIGMA_CAPTURE = "1";
  env.MINICODE_FRONTEND_URL = "http://127.0.0.1:5173";
}

if (env.MINICODE_DESKTOP_DRY_RUN === "1") {
  console.log(JSON.stringify({
    command: "electron",
    args: ["."],
    cwd: desktopDir,
    env: {
      PYTHONUTF8: env.PYTHONUTF8,
      PYTHONIOENCODING: env.PYTHONIOENCODING,
      MINICODE_FRONTEND_URL: env.MINICODE_FRONTEND_URL ?? null,
      MINICODE_ENABLE_FIGMA_CAPTURE: env.MINICODE_ENABLE_FIGMA_CAPTURE ?? null,
      ELECTRON_RUN_AS_NODE_PRESENT: Object.prototype.hasOwnProperty.call(env, "ELECTRON_RUN_AS_NODE"),
    },
  }));
  process.exit(0);
}

if (process.platform === "win32") {
  spawnSync("chcp.com", ["65001"], { stdio: "ignore", windowsHide: true });
}

// Packaged builds run this in beforePack. A fresh development checkout has
// no native helper yet, and appshots.initialize() starts as Electron boots.
if (process.platform === "darwin" && !require("node:fs").existsSync(path.join(desktopDir, "appshot-runtime", "appshot-macos"))) {
  try {
    require("./prepare-appshot-runtime").prepareAppshotRuntime();
  } catch (error) {
    console.warn("[appshots] Could not prepare the macOS helper. Continuing without Appshots.", error.message);
  }
}

const electronBin = require("electron");
const result = spawnSync(electronBin, ["."], {
  cwd: desktopDir,
  env,
  stdio: "inherit",
});
if (result.error) throw result.error;
process.exit(result.status ?? (result.signal ? 1 : 0));
