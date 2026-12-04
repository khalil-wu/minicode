"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { execFile } = require("node:child_process");

const DEV_POLLUTED_ENV_NAMES = new Set([
  "INIT_CWD",
  "npm_command",
  "npm_execpath",
  "npm_node_execpath",
  "PNPM_PACKAGE_NAME",
  "PNPM_SCRIPT_SRC_DIR",
]);
const DEV_POLLUTED_ENV_PREFIXES = [
  "npm_config_",
  "npm_lifecycle_",
  "npm_package_",
];

function sanitizeProcessEnv(env = process.env) {
  const removed = [];
  if (!env || typeof env !== "object") return removed;
  for (const key of Object.keys(env)) {
    const lower = key.toLowerCase();
    if (
      DEV_POLLUTED_ENV_NAMES.has(key)
      || DEV_POLLUTED_ENV_PREFIXES.some(prefix => lower.startsWith(prefix))
    ) {
      delete env[key];
      removed.push(key);
    }
  }
  return removed;
}

function mergePathValues(primaryPath, secondaryPath, delimiter = path.delimiter) {
  const entries = [];
  const seen = new Set();
  for (const raw of [primaryPath, secondaryPath]) {
    if (typeof raw !== "string" || !raw) continue;
    for (const segment of raw.split(delimiter)) {
      const trimmed = segment.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      entries.push(trimmed);
    }
  }
  return entries.join(delimiter);
}

function resolveLoginShellExecutable(platform = process.platform, env = process.env) {
  const configured = typeof env?.SHELL === "string" ? env.SHELL.trim() : "";
  if (configured && path.isAbsolute(configured)) {
    try {
      fs.accessSync(configured, fs.constants.X_OK);
      return configured;
    } catch {
      // Fall through to standard platform shell candidates.
    }
  }
  const candidates = platform === "darwin"
    ? ["/bin/zsh", "/bin/bash", "/bin/sh"]
    : ["/bin/bash", "/bin/zsh", "/bin/sh"];
  for (const candidate of candidates) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // Try next fallback shell.
    }
  }
  return "/bin/sh";
}

function parseMarkedNullDelimitedEnv(stdout, marker) {
  const text = typeof stdout === "string" ? stdout : Buffer.from(stdout || "").toString("utf8");
  const start = text.indexOf(marker);
  if (start < 0) return null;
  const end = text.indexOf(marker, start + marker.length);
  if (end < 0) return null;
  const block = text.slice(start + marker.length, end);
  const entries = block.includes("\0") ? block.split("\0") : block.split(/\r?\n/);
  const parsed = {};
  for (const entry of entries) {
    if (!entry) continue;
    const eq = entry.indexOf("=");
    if (eq <= 0) continue;
    const key = entry.slice(0, eq);
    const value = entry.slice(eq + 1);
    parsed[key] = value;
  }
  return parsed;
}

function appendCommaSeparatedSwitch(commandLine, switchName, values) {
  if (!commandLine || typeof commandLine.appendSwitch !== "function") return "";
  const existing = typeof commandLine.getSwitchValue === "function"
    ? String(commandLine.getSwitchValue(switchName) || "")
    : "";
  const merged = new Set(existing.split(",").map(item => item.trim()).filter(Boolean));
  for (const value of values || []) {
    const trimmed = typeof value === "string" ? value.trim() : "";
    if (trimmed) merged.add(trimmed);
  }
  const joined = [...merged].join(",");
  if (!joined) return "";
  if (typeof commandLine.removeSwitch === "function") {
    commandLine.removeSwitch(switchName);
  }
  commandLine.appendSwitch(switchName, joined);
  return joined;
}

function applyCodexChromiumSwitches(commandLine) {
  appendCommaSeparatedSwitch(commandLine, "enable-features", [
    "DevToolsWebMCPSupport",
    "DocumentPolicyIncludeJSCallStacksInCrashReports",
  ]);
  appendCommaSeparatedSwitch(commandLine, "enable-blink-features", [
    "WebMCP",
    "FocusgroupV2",
  ]);
  appendCommaSeparatedSwitch(commandLine, "disable-blink-features", [
    "ReplacedNormalFlowStackingInlinePaint",
  ]);
}

function runShellEnvProbe(shellPath, args, { timeoutMs, env, execFileFn }) {
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const finish = result => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };
    let child = null;
    try {
      child = execFileFn(
        shellPath,
        args,
        {
          timeout: timeoutMs,
          killSignal: "SIGKILL",
          maxBuffer: 2 * 1024 * 1024,
          encoding: "utf8",
          env,
          windowsHide: true,
        },
        (error, stdout) => {
          if (error) {
            const timedOut = Boolean(error.killed && (error.signal === "SIGKILL" || error.signal === "SIGTERM"));
            finish({ status: timedOut ? "timed_out" : "failed", error });
            return;
          }
          finish({ status: "loaded", stdout: String(stdout || "") });
        },
      );
    } catch (error) {
      finish({ status: "failed", error });
      return;
    }
    timer = setTimeout(() => {
      try { child?.kill?.("SIGKILL"); } catch {}
      finish({ status: "timed_out", error: new Error(`Login shell env timed out after ${timeoutMs}ms`) });
    }, timeoutMs + 250);
    timer.unref?.();
  });
}

async function loadLoginShellEnvironment({
  platform = process.platform,
  isPackaged = false,
  env = process.env,
  timeoutMs = 5_000,
  execFileFn = execFile,
  logger = () => {},
} = {}) {
  const removed = !isPackaged ? sanitizeProcessEnv(env) : [];
  if (!isPackaged || (platform !== "darwin" && platform !== "linux")) {
    return { status: "skipped", removed, path: env?.PATH ?? null };
  }
  if (env?.MINICODE_LOADING_SHELL_ENV === "1") {
    return { status: "skipped", removed, path: env?.PATH ?? null };
  }

  const shellPath = resolveLoginShellExecutable(platform, env);
  const marker = `__MINICODE_ENV_${crypto.randomBytes(12).toString("hex")}__`;
  const shellName = path.basename(shellPath).toLowerCase();
  const envDumpCommand = `printf '%s' '${marker}'; env -0 2>/dev/null || env; printf '%s' '${marker}'`;
  const shellArgs = shellName === "csh" || shellName === "tcsh"
    ? ["-i", "-c", envDumpCommand]
    : ["-l", "-i", "-c", envDumpCommand];
  const probeEnv = { ...env, MINICODE_LOADING_SHELL_ENV: "1" };

  const probe = await runShellEnvProbe(shellPath, shellArgs, { timeoutMs, env: probeEnv, execFileFn });
  if (probe.status !== "loaded") {
    logger(`[desktop] login shell env ${probe.status}: ${probe.error?.message || "unknown error"}`);
    return { status: probe.status, removed, path: env?.PATH ?? null };
  }

  const parsed = parseMarkedNullDelimitedEnv(probe.stdout, marker);
  if (!parsed) {
    logger("[desktop] login shell env parse failed: missing marker delimiters");
    return { status: "failed", removed, path: env?.PATH ?? null };
  }

  const preservedMinicode = {};
  for (const [key, value] of Object.entries(env)) {
    if (key.startsWith("MINICODE_")) preservedMinicode[key] = value;
  }

  const mergedPath = mergePathValues(parsed.PATH, env.PATH, path.delimiter);
  for (const [key, value] of Object.entries(parsed)) {
    if (key === "PATH" || key === "MINICODE_LOADING_SHELL_ENV" || key === "PWD" || key === "SHLVL" || key === "_") continue;
    if (env[key] === undefined) env[key] = value;
  }
  if (mergedPath) env.PATH = mergedPath;
  for (const [key, value] of Object.entries(preservedMinicode)) {
    env[key] = value;
  }
  delete env.MINICODE_LOADING_SHELL_ENV;
  sanitizeProcessEnv(env);
  return { status: "loaded", removed, path: env.PATH ?? null, shell: shellPath };
}

module.exports = {
  DEV_POLLUTED_ENV_NAMES,
  DEV_POLLUTED_ENV_PREFIXES,
  sanitizeProcessEnv,
  mergePathValues,
  resolveLoginShellExecutable,
  parseMarkedNullDelimitedEnv,
  appendCommaSeparatedSwitch,
  applyCodexChromiumSwitches,
  loadLoginShellEnvironment,
};
