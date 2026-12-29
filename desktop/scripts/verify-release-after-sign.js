"use strict";

const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { Arch } = require("builder-util");
const { hostTarget, resolveAppServerRuntime } = require("./prepare-app-server-runtime");
const { verifyMacUnpackedAssets, verifyMacWorkbenchBuildPaths, verifyPackagedWorkbench } = require("./release-identity");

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
  verifyPackagedWorkbench(resourcesPath, context);
  if (platform === "darwin") {
    verifyMacUnpackedAssets(resourcesPath);
    verifyMacWorkbenchBuildPaths(path.join(resourcesPath, "vscode-workbench"));
    require("./prepare-mac-icon").verifyPackagedMacIcon(context.packager, resourcesPath);
    require("./verify-release-after-pack").verifyPackagedMacPty(resourcesPath, arch);
    const bundle = path.join(resourcesPath, "native-app-server-runtime", target, "CodexCLI.app");
    execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", bundle]);
    execFileSync("/usr/bin/codesign", ["--verify", "--strict", host]);
  }
};
