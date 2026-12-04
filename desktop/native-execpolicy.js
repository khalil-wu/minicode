"use strict";

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

// Complete 6-platform architecture triple matrix (NAT-03)
const ARCH_TRIPLE_MATRIX = Object.freeze({
  "darwin-arm64": Object.freeze({
    archTriple: "darwin-arm64",
    platform: "darwin",
    arch: "arm64",
    rustTarget: "aarch64-apple-darwin",
    binaryName: "minicode-execpolicy",
  }),
  "darwin-x64": Object.freeze({
    archTriple: "darwin-x64",
    platform: "darwin",
    arch: "x64",
    rustTarget: "x86_64-apple-darwin",
    binaryName: "minicode-execpolicy",
  }),
  "linux-x64": Object.freeze({
    archTriple: "linux-x64",
    platform: "linux",
    arch: "x64",
    rustTarget: "x86_64-unknown-linux-gnu",
    binaryName: "minicode-execpolicy",
  }),
  "linux-arm64": Object.freeze({
    archTriple: "linux-arm64",
    platform: "linux",
    arch: "arm64",
    rustTarget: "aarch64-unknown-linux-gnu",
    binaryName: "minicode-execpolicy",
  }),
  "win32-x64": Object.freeze({
    archTriple: "win32-x64",
    platform: "win32",
    arch: "x64",
    rustTarget: "x86_64-pc-windows-msvc",
    binaryName: "minicode-execpolicy.exe",
  }),
  "win32-arm64": Object.freeze({
    archTriple: "win32-arm64",
    platform: "win32",
    arch: "arm64",
    rustTarget: "aarch64-pc-windows-msvc",
    binaryName: "minicode-execpolicy.exe",
  }),
});

const SUPPORTED_ARCH_TRIPLES = Object.freeze(Object.keys(ARCH_TRIPLE_MATRIX));
const DEFAULT_INVOKE_TIMEOUT_MS = 10_000;

function resolveArchSpec(platform = process.platform, arch = process.arch) {
  const key = `${String(platform || "").trim().toLowerCase()}-${String(arch || "").trim().toLowerCase()}`;
  return ARCH_TRIPLE_MATRIX[key] || null;
}

function resolveTargetSpec(rawTarget) {
  const text = String(rawTarget || "").trim();
  if (!text) return null;
  if (ARCH_TRIPLE_MATRIX[text]) return ARCH_TRIPLE_MATRIX[text];
  const lower = text.toLowerCase();
  return Object.values(ARCH_TRIPLE_MATRIX).find((spec) => spec.rustTarget.toLowerCase() === lower) || null;
}

function readRuntimeManifestSafe(dirPath) {
  try {
    const manifestPath = path.join(dirPath, "runtime.json");
    if (!fs.existsSync(manifestPath)) return null;
    const parsed = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function isRegularFileSafe(filePath) {
  try {
    return fs.existsSync(filePath) && fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function resolveExecPolicyBinary({
  platform = process.platform,
  arch = process.arch,
  desktopDir = __dirname,
  resourcesDir = null,
  runtimeDir = null,
  env = process.env,
} = {}) {
  const archTriple = `${String(platform || "")}-${String(arch || "")}`;
  const spec = resolveArchSpec(platform, arch);
  if (!spec) {
    return {
      available: false,
      fallbackReason: "unsupported-arch",
      archTriple,
      rustTarget: null,
      binaryPath: null,
      manifest: null,
      searchedPaths: [],
      pythonFallbackRecommended: true,
    };
  }

  const searchedPaths = [];
  const envBinaryOverride = typeof env?.MINICODE_EXECPOLICY_BINARY === "string" ? env.MINICODE_EXECPOLICY_BINARY.trim() : "";
  if (envBinaryOverride) {
    const resolvedOverride = path.resolve(envBinaryOverride);
    searchedPaths.push(resolvedOverride);
    if (isRegularFileSafe(resolvedOverride)) {
      const binaryDir = path.dirname(resolvedOverride);
      return {
        available: true,
        fallbackReason: null,
        archTriple: spec.archTriple,
        rustTarget: spec.rustTarget,
        binaryPath: resolvedOverride,
        binaryDir,
        manifest: readRuntimeManifestSafe(binaryDir),
        searchedPaths,
        pythonFallbackRecommended: false,
      };
    }
  }

  const candidateDirs = [];
  const envDirOverride = typeof env?.MINICODE_EXECPOLICY_DIR === "string" ? env.MINICODE_EXECPOLICY_DIR.trim() : "";
  if (envDirOverride) {
    candidateDirs.push(path.resolve(envDirOverride));
    candidateDirs.push(path.join(path.resolve(envDirOverride), spec.rustTarget));
  }
  if (typeof runtimeDir === "string" && runtimeDir.trim()) {
    const resolvedRuntime = path.resolve(runtimeDir.trim());
    candidateDirs.push(path.join(resolvedRuntime, spec.rustTarget));
    candidateDirs.push(path.join(resolvedRuntime, spec.archTriple));
    candidateDirs.push(resolvedRuntime);
  }
  // W10DW8-06: Align with actual staged backend resource layout (packaged & dev):
  //   packaged: <resourcesDir>/backend/permissions/resources/execpolicy/<rustTarget>/<binary>
  //   dev:      <desktopDir>/../backend/permissions/resources/execpolicy/<rustTarget>/<binary>
  if (typeof resourcesDir === "string" && resourcesDir.trim()) {
    const resBase = path.resolve(resourcesDir.trim());
    candidateDirs.push(path.join(resBase, "backend", "permissions", "resources", "execpolicy", spec.rustTarget));
    candidateDirs.push(path.join(resBase, "execpolicy", spec.rustTarget));
    candidateDirs.push(path.join(resBase, "execpolicy", spec.archTriple));
    candidateDirs.push(path.join(resBase, "execpolicy"));
  }
  if (typeof desktopDir === "string" && desktopDir.trim()) {
    const base = path.resolve(desktopDir.trim());
    candidateDirs.push(path.resolve(base, "..", "backend", "permissions", "resources", "execpolicy", spec.rustTarget));
    candidateDirs.push(path.join(base, "execpolicy-runtime", spec.rustTarget));
    candidateDirs.push(path.join(base, "execpolicy-runtime", spec.archTriple));
    candidateDirs.push(path.join(base, "execpolicy-runtime"));
    candidateDirs.push(path.join(base, "native-execpolicy", "target", spec.rustTarget, "release"));
  }

  for (const dir of candidateDirs) {
    const candidateFile = path.join(dir, spec.binaryName);
    searchedPaths.push(candidateFile);
    if (!isRegularFileSafe(candidateFile)) continue;
    const manifest = readRuntimeManifestSafe(dir);
    // If a directory ships a runtime.json for a DIFFERENT target triple, never launch the wrong-arch binary.
    if (manifest && typeof manifest.target === "string" && manifest.target.trim() && manifest.target.trim() !== spec.rustTarget) {
      continue;
    }
    return {
      available: true,
      fallbackReason: null,
      archTriple: spec.archTriple,
      rustTarget: spec.rustTarget,
      binaryPath: candidateFile,
      binaryDir: dir,
      manifest,
      searchedPaths,
      pythonFallbackRecommended: false,
    };
  }

  return {
    available: false,
    fallbackReason: "missing-arch-binary",
    archTriple: spec.archTriple,
    rustTarget: spec.rustTarget,
    binaryPath: null,
    binaryDir: null,
    manifest: null,
    searchedPaths,
    pythonFallbackRecommended: true,
  };
}

function decodeUtf8Lossy(chunk) {
  if (chunk == null) return "";
  if (typeof chunk === "string") return chunk;
  const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
  return new TextDecoder("utf-8", { fatal: false }).decode(buf);
}

const MAX_EXECPOLICY_IO_BYTES = 8 * 1024 * 1024;
const KILL_GRACE_MS = 200;

function createNativeExecPolicyRuntime({
  platform = process.platform,
  arch = process.arch,
  desktopDir = __dirname,
  resourcesDir = null,
  runtimeDir = null,
  env = process.env,
  timeoutMs = DEFAULT_INVOKE_TIMEOUT_MS,
  killGraceMs = KILL_GRACE_MS,
  spawnImpl = spawn,
  logger = () => {},
} = {}) {
  const probe = () => resolveExecPolicyBinary({ platform, arch, desktopDir, resourcesDir, runtimeDir, env });
  let cachedStatus = probe();
  if (!cachedStatus.available) {
    logger(`[native-execpolicy] degraded (${cachedStatus.fallbackReason}) for ${cachedStatus.archTriple}; falling back to Python policy engine`);
  }

  const getStatus = ({ refresh = false } = {}) => {
    if (refresh) cachedStatus = probe();
    return { ...cachedStatus, searchedPaths: [...cachedStatus.searchedPaths] };
  };

  const invoke = (payload, options = {}) => {
    const status = getStatus({ refresh: Boolean(options.refresh) });
    if (!status.available || !status.binaryPath) {
      return Promise.resolve({
        ok: false,
        available: false,
        fallback: true,
        fallbackReason: status.fallbackReason,
        archTriple: status.archTriple,
        rustTarget: status.rustTarget,
      });
    }
    const effectiveTimeout = Math.max(
      50,
      Number.isFinite(Number(options.timeoutMs)) ? Math.floor(Number(options.timeoutMs)) : timeoutMs,
    );
    const effectiveGrace = Math.max(
      10,
      Number.isFinite(Number(options.killGraceMs)) ? Math.floor(Number(options.killGraceMs)) : killGraceMs,
    );
    const inputText = JSON.stringify(payload ?? {});

    return new Promise((resolve) => {
      let settled = false;
      let timedOut = false;
      let timeoutTimer = null;
      let forceKillTimer = null;
      const stdoutChunks = [];
      const stderrChunks = [];
      let stdoutLen = 0;
      let stderrLen = 0;

      const clearTimers = () => {
        if (timeoutTimer) { clearTimeout(timeoutTimer); timeoutTimer = null; }
        if (forceKillTimer) { clearTimeout(forceKillTimer); forceKillTimer = null; }
      };
      const finish = (value) => {
        if (settled) return;
        settled = true;
        clearTimers();
        resolve(value);
      };

      let child;
      try {
        child = spawnImpl(status.binaryPath, [], {
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
        });
      } catch (spawnErr) {
        return finish({
          ok: false,
          available: false,
          fallback: true,
          fallbackReason: spawnErr?.code === "ENOENT" ? "missing-arch-binary" : "spawn-error",
          archTriple: status.archTriple,
          stderr: spawnErr instanceof Error ? spawnErr.message : String(spawnErr),
        });
      }

      timeoutTimer = setTimeout(() => {
        timedOut = true;
        try { child.kill?.("SIGTERM"); } catch { /* ignore */ }
        forceKillTimer = setTimeout(() => {
          try { child.kill?.("SIGKILL"); } catch { /* ignore */ }
          finish({
            ok: false,
            available: true,
            fallback: true,
            fallbackReason: "timeout",
            archTriple: status.archTriple,
            stderr: `minicode-execpolicy timed out after ${effectiveTimeout}ms (escalated to SIGKILL)`,
          });
        }, effectiveGrace);
        forceKillTimer.unref?.();
      }, effectiveTimeout);
      timeoutTimer.unref?.();

      child.stdout?.on("data", (chunk) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (stdoutLen + buf.length <= MAX_EXECPOLICY_IO_BYTES) {
          stdoutChunks.push(buf);
          stdoutLen += buf.length;
        }
      });
      child.stderr?.on("data", (chunk) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (stderrLen + buf.length <= MAX_EXECPOLICY_IO_BYTES) {
          stderrChunks.push(buf);
          stderrLen += buf.length;
        }
      });

      child.once("error", (error) => {
        if (error?.code === "ENOENT" || error?.code === "EACCES") {
          cachedStatus = {
            ...status,
            available: false,
            fallbackReason: "missing-arch-binary",
            pythonFallbackRecommended: true,
          };
          return finish({
            ok: false,
            available: false,
            fallback: true,
            fallbackReason: "missing-arch-binary",
            archTriple: status.archTriple,
            stderr: error.message,
          });
        }
        return finish({
          ok: false,
          available: true,
          fallback: true,
          fallbackReason: "spawn-error",
          archTriple: status.archTriple,
          stderr: error instanceof Error ? error.message : String(error),
        });
      });

      child.once("close", (code, signal) => {
        const outText = decodeUtf8Lossy(Buffer.concat(stdoutChunks)).trim();
        const errText = decodeUtf8Lossy(Buffer.concat(stderrChunks)).trim();
        if (timedOut) {
          return finish({
            ok: false,
            available: true,
            fallback: true,
            fallbackReason: "timeout",
            archTriple: status.archTriple,
            exitCode: code,
            signal: signal || null,
            stderr: errText || `minicode-execpolicy timed out after ${effectiveTimeout}ms`,
          });
        }
        // W10DW8-07: Distinguish external signal termination from timeout.
        if (signal) {
          return finish({
            ok: false,
            available: true,
            fallback: false,
            fallbackReason: "process-signal",
            archTriple: status.archTriple,
            exitCode: code,
            signal,
            stderr: errText,
          });
        }
        // W10DW8-07: Exit code 1 with structured JSON {"ok":false,"error":{...}} is a valid protocol policy error.
        if (code === 1 && outText) {
          try {
            const parsed = JSON.parse(outText);
            if (parsed && typeof parsed === "object" && parsed.error) {
              return finish({
                ok: false,
                available: true,
                fallback: false,
                fallbackReason: "policy-error",
                archTriple: status.archTriple,
                exitCode: 1,
                policyError: parsed.error,
                result: parsed,
                stderr: errText,
              });
            }
          } catch { /* fall through to process-error */ }
        }
        if (code !== 0) {
          return finish({
            ok: false,
            available: true,
            fallback: false,
            fallbackReason: "process-error",
            archTriple: status.archTriple,
            exitCode: code,
            stderr: errText,
            stdout: outText,
          });
        }
        try {
          const parsed = outText ? JSON.parse(outText) : {};
          return finish({
            ok: true,
            available: true,
            fallback: false,
            archTriple: status.archTriple,
            result: parsed,
          });
        } catch (parseErr) {
          return finish({
            ok: false,
            available: true,
            fallback: true,
            fallbackReason: "invalid-json-output",
            archTriple: status.archTriple,
            stderr: parseErr.message,
            stdout: outText,
          });
        }
      });

      if (child.stdin) {
        child.stdin.on("error", () => {});
        child.stdin.end(inputText, "utf8");
      }
    });
  };

  return {
    getStatus,
    invoke,
  };
}

module.exports = {
  ARCH_TRIPLE_MATRIX,
  SUPPORTED_ARCH_TRIPLES,
  DEFAULT_INVOKE_TIMEOUT_MS,
  resolveArchSpec,
  resolveTargetSpec,
  resolveExecPolicyBinary,
  decodeUtf8Lossy,
  createNativeExecPolicyRuntime,
};
