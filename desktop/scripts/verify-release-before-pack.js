"use strict";
const fs = require("node:fs");
const path = require("node:path");

function verifyPackagedRuntimeClosure(desktopDir = path.resolve(__dirname, "..")) {
  const pkg = JSON.parse(fs.readFileSync(path.join(desktopDir, "package.json"), "utf8"));
  const filesList = new Set((pkg.build?.files || []).filter(entry => typeof entry === "string" && !entry.startsWith("!")));
  const extraResourceEntries = [
    ...(pkg.build?.extraResources || []),
    ...(pkg.build?.mac?.extraResources || []),
    ...(pkg.build?.win?.extraResources || []),
    ...(pkg.build?.linux?.extraResources || []),
  ];
  const extraResourceSources = new Set(
    extraResourceEntries
      .map(entry => (typeof entry === "string" ? entry : entry?.from))
      .filter(Boolean)
      .map(src => src.replace(/\\/g, "/")),
  );
  const entrypoints = [
    pkg.main || "main.js",
    "preload.js",
    "startup-error-preload.js",
    "startup-error.js",
    "browser-password-preload.js",
    "mcp-app-preload.js",
    "visualization-preload.js",
    "dictation-setup-preload.js",
    "mini-quick-chat-preload.js",
    "pet-preload.js",
    "pet-window.js",
    "presentation-slideshow-preload.js",
    "workspace-search-worker.js",
    "chat-search-worker.js",
    "thread-catalog-worker.js",
    "visualization-sandbox/bootstrap.js",
    "visualization-sandbox/widget-runtime.js",
  ];
  const visited = new Set();
  const resolveLocal = (fromFile, spec) => {
    const baseDir = path.dirname(path.join(desktopDir, fromFile));
    for (const candidate of [
      path.resolve(baseDir, spec),
      path.resolve(baseDir, `${spec}.js`),
      path.resolve(baseDir, `${spec}.mjs`),
      path.resolve(baseDir, `${spec}.cjs`),
      path.resolve(baseDir, `${spec}.json`),
      path.resolve(baseDir, spec, "index.js"),
    ]) {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        const rel = path.relative(desktopDir, candidate).split(path.sep).join("/");
        if (!rel.startsWith("..") && !rel.startsWith("node_modules/")) return rel;
      }
    }
    return null;
  };
  const scan = relFile => {
    if (visited.has(relFile)) return;
    visited.add(relFile);
    const fullPath = path.join(desktopDir, relFile);
    if (!fs.existsSync(fullPath)) return;
    const content = fs.readFileSync(fullPath, "utf8");
    const discovered = new Set();
    for (const match of content.matchAll(/require(?:\.resolve)?\(\s*["'](\.[^"']+)["']\s*\)/g)) {
      const resolved = resolveLocal(relFile, match[1]);
      if (resolved) discovered.add(resolved);
    }
    for (const match of content.matchAll(/path\.join\(\s*__dirname\s*,([^)]+)\)/g)) {
      const parts = [];
      let allLiterals = true;
      for (const arg of match[1].split(",")) {
        const literal = arg.trim().match(/^["']([^"']+)["']$/);
        if (literal) parts.push(literal[1]);
        else { allLiterals = false; break; }
      }
      if (allLiterals && parts.length > 0) {
        const resolved = resolveLocal(relFile, `./${parts.join("/")}`);
        if (resolved) discovered.add(resolved);
      }
    }
    for (const match of content.matchAll(/runWorkerTask\(\s*["']([^"']+)["']/g)) {
      const resolved = resolveLocal(relFile, `./${match[1]}`);
      if (resolved) discovered.add(resolved);
    }
    for (const next of discovered) {
      if (next.endsWith(".js") || next.endsWith(".cjs")) scan(next);
      else visited.add(next);
    }
  };
  for (const entry of entrypoints) scan(entry);
  const missing = [...visited].filter(rel => !filesList.has(rel) && !extraResourceSources.has(rel)).sort();
  if (missing.length > 0) {
    throw new Error(`desktop/package.json build.files is missing runtime closure files: ${missing.join(", ")}`);
  }
  return { totalChecked: visited.size, missing };
}

function isWindowsOnlyResource(resource) {
  const from = typeof resource === "string" ? resource : String(resource?.from || "");
  const to = typeof resource === "string" ? "" : String(resource?.to || "");
  const normalizedFrom = from.replace(/\\/g, "/");
  const normalizedTo = to.replace(/\\/g, "/");
  return (
    normalizedFrom.startsWith("windows-sandbox-runtime")
    || normalizedTo.startsWith("windows-sandbox")
    || normalizedFrom.endsWith(".ps1")
    || normalizedFrom.endsWith(".cs")
    || normalizedTo.endsWith(".ps1")
    || normalizedTo.endsWith(".cs")
  );
}

function resolveMacTargetArch(arch, ArchEnum) {
  if (typeof arch === "string" && arch.trim()) {
    const normalized = arch.trim().toLowerCase();
    if (normalized === "universal" || normalized === "arm64" || normalized === "x64" || normalized === "x86_64") {
      return normalized === "x86_64" ? "x64" : normalized;
    }
  }
  if (ArchEnum) {
    if (arch === ArchEnum.universal) return "universal";
    if (arch === ArchEnum.arm64) return "arm64";
    if (arch === ArchEnum.x64) return "x64";
    const mapped = ArchEnum[arch];
    if (typeof mapped === "string" && mapped) return mapped;
  }
  return process.arch;
}

function inspectExecPolicyPackagingStatus({
  platform = process.platform,
  arch = process.arch,
  desktopDir = path.resolve(__dirname, ".."),
} = {}) {
  const { resolveExecPolicyBinary, SUPPORTED_ARCH_TRIPLES } = require("../native-execpolicy");
  const targetArchs = arch === "universal" && platform === "darwin" ? ["arm64", "x64"] : [arch];
  const results = targetArchs.map((targetArch) => resolveExecPolicyBinary({ platform, arch: targetArch, desktopDir }));
  return {
    platform,
    arch,
    supportedArchTriples: SUPPORTED_ARCH_TRIPLES,
    targets: results,
    allAvailable: results.every((r) => r.available),
    degradedFallbackAllowed: true,
  };
}

module.exports = async context => {
  verifyPackagedRuntimeClosure();
  if (context.electronPlatformName === "darwin") {
    // resolvePythonCommand launches this external interpreter on macOS. The
    // Windows embedded Python distribution cannot run the packaged sidecar.
    require("node:child_process").execFileSync(process.env.MINICODE_PYTHON || "python3",
      ["-B", path.join(__dirname, "verify-macos-backend.py")], { stdio: "inherit" });
    await require("./prepare-mac-icon").prepareMacIcon(context.packager);
  }
  const { Arch: AppServerArch } = require("builder-util");
  const { hostTarget, validateRuntime } = require("./prepare-app-server-runtime");
  const appServerArch = typeof context.arch === "string" ? context.arch : AppServerArch[context.arch];
  const appServerTarget = hostTarget(context.electronPlatformName, appServerArch);
  validateRuntime(path.resolve(__dirname, "../native-app-server-runtime", appServerTarget), appServerTarget);
  const hostSource = context.packager.platformSpecificBuildOptions.extraResources
    .find(resource => resource.to === "backend/agent/code_mode_resources/" + appServerTarget);
  if (!hostSource) throw new Error("Missing Code Mode host for " + appServerTarget);
  require("./prepare-code-mode-runtime").verifyCodeModeRuntime(path.resolve(__dirname, "..", hostSource.from), appServerTarget);
  if (context.electronPlatformName === "darwin") {
    const { Arch } = require("builder-util");
    const targetArch = resolveMacTargetArch(context.arch, Arch);
    require("./prepare-appshot-runtime").prepareAppshotRuntime(targetArch);
    require("./prepare-dictation-runtime").prepareDictationRuntime(targetArch);
    require("./prepare-native-cua-runtime").prepareNativeCuaRuntime(targetArch);
    const execPolicyStatus = inspectExecPolicyPackagingStatus({ platform: "darwin", arch: targetArch });
    if (!execPolicyStatus.allAvailable) {
      console.warn(`[verify-release-before-pack] native-execpolicy binary missing for darwin-${targetArch}; runtime will degrade gracefully to Python policy engine.`);
    }
  }
  require("./prepare-official-agents").prepareOfficialAgents({ install: false });
  await require("./release-identity").beforePack(context);
};
module.exports.verifyPackagedRuntimeClosure = verifyPackagedRuntimeClosure;
module.exports.resolveMacTargetArch = resolveMacTargetArch;
module.exports.isWindowsOnlyResource = isWindowsOnlyResource;
module.exports.inspectExecPolicyPackagingStatus = inspectExecPolicyPackagingStatus;
