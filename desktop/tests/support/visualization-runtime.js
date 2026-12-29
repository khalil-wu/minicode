"use strict";
const { desktopRoot } = require("./desktop");
const { isolatedElectronArgs } = require("./isolated-electron");

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const electronPath = require("electron");

function assertDVolumePath(targetPath, label) {
  const resolved = path.resolve(targetPath);
  let checkPath = resolved;
  while (!fs.existsSync(checkPath)) {
    const parent = path.dirname(checkPath);
    if (parent === checkPath) break;
    checkPath = parent;
  }
  const realCheck = fs.realpathSync(checkPath);
  const realResolved = checkPath === resolved
    ? realCheck
    : path.join(realCheck, path.relative(checkPath, resolved));
  if (!realResolved.startsWith("/Volumes/D/")) {
    throw new Error(`${label} must reside on /Volumes/D/ (refusing ${realResolved}). Set MINICODE_TEST_RT or TMPDIR to a short ASCII directory on /Volumes/D/.`);
  }
  return realResolved;
}

function buildSeatbeltProfile(rtDir, tmpDir) {
  const esc = value => String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  const rules = [
    "(version 1)",
    "(allow default)",
    "(deny user-preference-write)",
    "(deny file-write*)",
    `(allow file-write* (subpath "${esc(rtDir)}"))`,
  ];
  if (tmpDir && tmpDir !== path.join(rtDir, "t")) {
    rules.push(`(allow file-write* (subpath "${esc(tmpDir)}"))`);
  }
  rules.push('(allow file-write* (subpath "/dev"))', "");
  return rules.join("\n");
}

function createUniqueShortDir(base, maxLen) {
  const available = maxLen - base.length - 1;
  if (available < 1) {
    throw new Error(`TMPDIR base is too long to create a unique subdir <= ${maxLen} chars: ${base}`);
  }
  const hexLen = Math.min(4, Math.max(1, available - 1));
  const prefix = available >= 2 ? "s" : "";
  for (let i = 0; i < 64; i += 1) {
    const suffix = crypto.randomBytes(Math.ceil(hexLen / 2)).toString("hex").slice(0, hexLen);
    const candidate = path.join(base, `${prefix}${suffix}`);
    try {
      fs.mkdirSync(candidate, { recursive: false });
      return candidate;
    } catch (err) {
      if (!err || err.code !== "EEXIST") throw err;
    }
  }
  throw new Error(`Failed to create unique short temp dir under ${base}`);
}

function createVisualizationRuntime(t, prefix) {
  const rawBase = process.env.MINICODE_TEST_RT || process.env.TMPDIR || os.tmpdir();
  if (!rawBase) {
    throw new Error("Missing runtime base directory: set MINICODE_TEST_RT or TMPDIR to a short ASCII directory on /Volumes/D/.");
  }
  const base = assertDVolumePath(rawBase, "MINICODE_TEST_RT/TMPDIR");
  const createdParents = [];
  let cursor = base;
  while (!fs.existsSync(cursor)) {
    createdParents.push(cursor);
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  fs.mkdirSync(base, { recursive: true });
  const rtDir = fs.mkdtempSync(path.join(base, prefix));
  const runtime = { rtDir, userDataDir: path.join(rtDir, "u"), diskCacheDir: path.join(rtDir, "d") };
  let separateTmp;
  t.after(async () => {
    try {
      await runtime.stopProbe?.();
    } finally {
      const directories = separateTmp ? [rtDir, separateTmp] : [rtDir];
      const results = await Promise.allSettled(directories.map(dir =>
        fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 3 })));
      for (const dir of createdParents) {
        try { fs.rmdirSync(dir); } catch (error) {
          if (error.code === "ENOTEMPTY" || error.code === "ENOENT") break;
          throw error;
        }
      }
      const errors = results.filter(result => result.status === "rejected").map(result => result.reason);
      if (errors.length) throw new AggregateError(errors, "Failed to clean up the visualization test");
    }
  });
  for (const sub of ["t", "u", "d", "home", "xdg-config", "xdg-cache", "xdg-data"]) {
    fs.mkdirSync(path.join(rtDir, sub), { recursive: true });
  }
  const nestedTmp = path.join(rtDir, "t");
  const isNestedValid = Buffer.byteLength(nestedTmp, "utf8") <= 64 && /^[\x20-\x7e]+$/.test(nestedTmp);
  if (!isNestedValid) separateTmp = createUniqueShortDir(base, 64);
  const tmpDir = separateTmp || nestedTmp;
  assert.ok(Buffer.byteLength(tmpDir, "utf8") <= 64, `TMPDIR must be <= 64 bytes for macOS sockets, got ${Buffer.byteLength(tmpDir, "utf8")}: ${tmpDir}`);
  assert.ok(/^[\x20-\x7e]+$/.test(tmpDir), `TMPDIR must be ASCII, got: ${tmpDir}`);
  assert.ok(rtDir.startsWith("/Volumes/D/"), `runtime dir must be on /Volumes/D, got ${rtDir}`);

  runtime.tmpDir = tmpDir;
  return runtime;
}

function findSocketFiles(rootDir) {
  const found = [];
  if (!rootDir || !fs.existsSync(rootDir)) return found;
  const stack = [rootDir];
  while (stack.length > 0) {
    const current = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      if (entry.isSocket() || entry.name.endsWith(".sock")) {
        found.push(fullPath);
      } else if (entry.isDirectory() && !entry.isSymbolicLink()) {
        stack.push(fullPath);
      }
    }
  }
  return found;
}

async function runVisualizationProbe(runtime, probeFile, reportFile) {
  const { rtDir, tmpDir, userDataDir, diskCacheDir } = runtime;
  const homeDir = path.join(rtDir, "home");
  const sbProfilePath = path.join(rtDir, "electron.sb");
  const env = {
    ...process.env,
    HOME: homeDir,
    CFFIXED_USER_HOME: homeDir,
    MAC_CHROMIUM_TMPDIR: tmpDir,
    TMPDIR: tmpDir,
    TMP: tmpDir,
    TEMP: tmpDir,
    XDG_CONFIG_HOME: path.join(rtDir, "xdg-config"),
    XDG_CACHE_HOME: path.join(rtDir, "xdg-cache"),
    XDG_DATA_HOME: path.join(rtDir, "xdg-data"),
    MINICODE_USER_DATA_DIR: userDataDir,
    MINICODE_CREDENTIALS_STORE: "file",
    CODEX_CREDENTIALS_STORE: "file",
    PYTHON_KEYRING_BACKEND: "keyring.backends.null.Keyring",
    ELECTRON_ENABLE_LOGGING: "1",
    ELECTRON_LOG_FILE: path.join(rtDir, "electron.log"),
  };
  delete env.ELECTRON_RUN_AS_NODE;

  const electronArgs = [
    "--disable-gpu",
    "--no-sandbox",
    ...(process.platform === "darwin" ? [] : [`--user-data-dir=${userDataDir}`]),
    `--disk-cache-dir=${diskCacheDir}`,
    ...isolatedElectronArgs(probeFile, userDataDir),
  ];

  let spawnCmd = electronPath;
  let spawnArgs = electronArgs;
  if (process.platform === "darwin") {
    fs.writeFileSync(sbProfilePath, buildSeatbeltProfile(rtDir, tmpDir), "utf8");
    spawnCmd = "/usr/bin/sandbox-exec";
    spawnArgs = ["-f", sbProfilePath, electronPath, ...electronArgs];
  }

  const child = spawn(spawnCmd, spawnArgs, {
    cwd: desktopRoot,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const closed = once(child, "close");
  runtime.stopProbe = async () => {
    if (child.exitCode === null && child.signalCode === null && child.pid) {
      child.kill("SIGKILL");
      await closed;
    }
  };

  let stderr = "";
  let stdout = "";
  child.stdout.on("data", chunk => { stdout += chunk.toString(); });
  child.stderr.on("data", chunk => { stderr += chunk.toString(); });

  const [code] = await closed;

  // Explicit post-exit socket scan before runtime dir cleanup
  const leftoverSockets = [
    ...findSocketFiles(rtDir),
    ...(tmpDir === path.join(rtDir, "t") ? [] : findSocketFiles(tmpDir)),
  ];
  assert.deepEqual(leftoverSockets, [], `Expected zero leftover *.sock files after Electron exit, found: ${JSON.stringify(leftoverSockets)}`);

  assert.ok(fs.existsSync(reportFile), `Electron exited ${code} without reportFile; stdout=${stdout} stderr=${stderr}`);
  const report = JSON.parse(fs.readFileSync(reportFile, "utf8"));
  assert.equal(code, 0, `Electron exited ${code}: ${JSON.stringify(report, null, 2)}\nstderr=${stderr}`);
  return { report, stderr };
}

module.exports = { createVisualizationRuntime, runVisualizationProbe };
