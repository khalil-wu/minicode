"use strict";

const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { Arch } = require("builder-util");
const { hostTarget, resolveAppServerRuntime } = require("./prepare-app-server-runtime");

// The packaged account reader requires the exact upstream executable and
// manifest at launch. Signing MiniCode must preserve those bytes and, on
// macOS, the original CodexCLI.app signature.
module.exports = async function verifyReleaseAfterSign(context) {
  const platform = context.electronPlatformName;
  if (platform !== "darwin" && platform !== "win32") return;
  const arch = typeof context.arch === "string" ? context.arch : Arch[context.arch];
  const target = hostTarget(platform, arch);
  const resourcesPath = platform === "darwin"
    ? path.join(context.appOutDir, context.packager.appInfo.productFilename + ".app", "Contents", "Resources")
    : path.join(context.appOutDir, "resources");
  resolveAppServerRuntime({ isPackaged: true, resourcesPath, target });
  const host = require("./prepare-code-mode-runtime").verifyCodeModeRuntime(
    path.join(resourcesPath, "backend/agent/code_mode_resources", target), target);
  // Signing must leave the editor's Node runtime and original extension
  // signature verifier admissible by the same checks used at startup.
  const { resolveProductionVSCodeWorkbenchRuntime } = require("../vscode-workbench-runtime");
  const workbench = resolveProductionVSCodeWorkbenchRuntime(path.join(resourcesPath, "vscode-workbench"),
    { platform, arch, verifyFullClosure: false });
  if (!workbench) throw new Error("Packaged VS Code workbench runtime failed admission after signing");
  if (platform === "darwin") {
    const bundle = path.join(resourcesPath, "native-app-server-runtime", target, "CodexCLI.app");
    execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", bundle]);
    execFileSync("/usr/bin/codesign", ["--verify", "--strict", host]);
  }
};
