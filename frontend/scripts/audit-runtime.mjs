import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createServer as createPortServer } from "node:net";
import { constants, devNull, tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isMainThread, parentPort, Worker } from "node:worker_threads";
import { isolatedCredentialEnv } from "../../desktop/tests/support/isolated-electron.js";

// macOS mounts removable volumes below /Volumes. Keep normal CI's system
// temporary directory, but never fall back to it for a mounted checkout.
const project = path.resolve(fileURLToPath(new URL("../../", import.meta.url)));
const volume = project.match(/^\/Volumes\/[^/]+/)?.[0];

export function auditTempDirectory(evidence, externalProfile) {
  if (!volume) return tmpdir();
  const mount = lstatSync(volume);
  if (!mount.isDirectory() || mount.dev === lstatSync(path.dirname(volume)).dev) {
    throw new Error(`Audit volume is not mounted: ${volume}`);
  }
  const temporary = tmpdir();
  // Older desktop socket helpers fall back to the system temp path above 64 characters.
  if (!process.env.TMPDIR || !path.isAbsolute(temporary) || !/^[\x20-\x7e]{1,64}$/.test(temporary)) {
    throw new Error("Set TMPDIR to a short absolute directory on the audit volume");
  }
  function check(directory, { create = false, outputs = false } = {}) {
    const target = path.resolve(directory);
    if (!target.startsWith(volume + path.sep)) throw new Error(`Outside audit volume: ${target}`);
    let existing = target;
    // lstat also sees a dangling symlink at a not-yet-created destination.
    while (create && !lstatSync(existing, { throwIfNoEntry: false })) existing = path.dirname(existing);
    const info = lstatSync(existing);
    if (!info.isDirectory() || info.dev !== mount.dev || realpathSync.native(create ? existing : directory) !== existing) {
      throw new Error(`Unexpected audit directory: ${existing}`);
    }
    if (outputs && existing === target) {
      for (const name of readdirSync(target)) {
        const file = path.join(target, name);
        const stats = lstatSync(file);
        if (stats.isSymbolicLink() || stats.dev !== mount.dev) throw new Error(`Unexpected audit output: ${file}`);
      }
    }
  }
  check(project);
  check(temporary);
  if (evidence) check(evidence, { create: true, outputs: true });
  if (externalProfile) check(externalProfile, { outputs: true });
  return path.resolve(temporary);
}

// Playwright's Electron launcher installs a SIGINT listener that calls process.exit.
// Only the CLI thread receives OS signals. Let the audit finish its own finally.
async function supervise(entry) {
  const worker = new Worker(new URL(entry), { argv: process.argv.slice(2) });
  let release;
  worker.once("message", message => { release = message; });
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"];
  function cancel(signal) {
    process.exitCode = 128 + constants.signals[signal];
    worker.postMessage(signal);
  }
  for (const signal of signals) process.on(signal, cancel);
  try {
    const [code] = await once(worker, "exit");
    process.exitCode ||= code;
    if (!release) throw new Error("Audit did not confirm shutdown. Its directories were retained.");
    // Any interrupted renderer callbacks and filesystem writes are now finished.
    if (release.backendPort) await waitForBackendStop(release.backendPort);
    for (const record of release.owned) {
      try {
        await verifyOwned(record);
        await rm(record.directory, { recursive: true, maxRetries: 3 });
      } catch (error) {
        console.error(error);
        process.exitCode ||= 1;
      }
    }
  } finally {
    for (const signal of signals) process.off(signal, cancel);
  }
}

function identity(directory) {
  const stats = lstatSync(directory, { bigint: true });
  if (!stats.isDirectory() || realpathSync(directory) !== directory) throw new Error(`Unexpected directory: ${directory}`);
  return `${stats.dev}:${stats.ino}`;
}

// The bundled app-server materializes this local cache even with network
// transports disabled. Only the fresh home created by this audit owns it.
function verifyPluginCache(cache, repository) {
  const directory = path.join(cache.directory, ".tmp", "plugins");
  const stamp = directory + ".sha";
  const marker = lstatSync(stamp, { throwIfNoEntry: false });
  if (repository !== path.join(directory, ".git")
    || !marker?.isFile() || marker.size > 66 || realpathSync(stamp) !== stamp
    || ["worktrees", "commondir", "modules", "objects/info/alternates"].some(name =>
      lstatSync(path.join(repository, name), { throwIfNoEntry: false }))) {
    throw new Error(`Unexpected repository in ${cache.directory}`);
  }
  const id = identity(repository);
  const head = readFileSync(stamp, "utf8").trim();
  const git = (...args) => {
    const result = spawnSync("git", ["--git-dir=" + repository, "--work-tree=" + directory,
      "-c", "core.fsmonitor=false", "-c", "core.hooksPath=" + devNull, ...args], {
      cwd: directory, timeout: 5000, encoding: "utf8",
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TMPDIR: tmpdir(), TEMP: tmpdir(), TMP: tmpdir(),
        GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: "1", GIT_OPTIONAL_LOCKS: "0", GIT_ALLOW_PROTOCOL: "", GIT_TERMINAL_PROMPT: "0" },
    });
    if (result.status !== 0) throw new Error(`Cannot verify plugin cache in ${directory}`);
    return result.stdout.trim();
  };
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(head)
    || (cache.repository && (cache.repository !== id || cache.head !== head))
    || git("rev-parse", "HEAD") !== head
    || git("status", "--porcelain=v1", "--untracked-files=all", "--ignored")) {
    throw new Error(`Modified plugin cache in ${directory}`);
  }
  // Pin the exact clean repository across worker shutdown and supervision.
  cache.repository = id;
  cache.head = head;
}

async function verifyOwned({ directory, id, repository, cache }) {
  if (identity(directory) !== id) throw new Error(`Replaced audit directory: ${directory}`);
  if (cache && identity(cache.directory) !== cache.id) throw new Error(`Replaced Codex home in ${directory}`);
  const plugins = cache && path.join(cache.directory, ".tmp", "plugins");
  let cacheRepository;
  for (const entry of await readdir(directory, { recursive: true, withFileTypes: true })) {
    const file = path.join(entry.parentPath, entry.name);
    if (plugins && entry.isSymbolicLink() && (file === path.dirname(plugins) || file === plugins || file.startsWith(plugins + path.sep))) {
      throw new Error(`Linked plugin cache in ${directory}`);
    }
    if (entry.name !== ".git") continue;
    if (plugins && entry.parentPath === plugins && entry.isDirectory()) cacheRepository = file;
    else if (entry.parentPath !== directory || identity(file) !== repository) {
      throw new Error(`Unexpected repository in ${directory}`);
    }
  }
  if (cacheRepository) verifyPluginCache(cache, cacheRepository);
  else if (plugins && (cache.repository || existsSync(plugins))) throw new Error(`Incomplete plugin cache in ${directory}`);
}

async function listen(server, port = 0) {
  const ready = once(server, "listening");
  server.listen(port, "127.0.0.1");
  await ready;
  return server.address().port;
}

async function closeServer(server) {
  if (!server?.listening) return;
  const closed = once(server, "close");
  server.close();
  server.closeAllConnections?.();
  await closed;
}

// On forced desktop exit the backend receives EOF on its parent pipe. Give
// its own shutdown handler time to release the port. Never kill by port number.
async function waitForBackendStop(port) {
  const probe = createPortServer(socket => socket.destroy());
  for (let attempt = 0; ; attempt++) {
    try {
      await listen(probe, port);
      return await closeServer(probe);
    } catch (error) {
      if (error.code !== "EADDRINUSE" || attempt === 100) throw error;
      await delay(100);
    }
  }
}

async function closeDesktop(launch) {
  if (!launch) return;
  const { app, child } = launch;
  if (child.exitCode != null || child.signalCode != null) return;
  const exited = once(child, "exit");
  let timer;
  try {
    await Promise.race([
      Promise.all([app.close(), exited]),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Desktop shutdown timed out")), 30000); }),
    ]);
  } catch (error) {
    if (child.exitCode == null && child.signalCode == null) child.kill("SIGKILL");
    await exited;
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export async function runAudit(entry, { evidence, externalProfile, setup, exercise, diagnose, report, timeoutMs }) {
  // Do this before setup and its failure report, both of which can write evidence.
  const temporary = auditTempDirectory(evidence, externalProfile);
  if (isMainThread) return supervise(entry);

  const owned = [], failures = [];
  let provider, backendPort, desktop, launched, interruption, interrupt, deadline, closed = false;
  const cancelled = new Promise(resolve => { interrupt = resolve; });
  function abort(error) {
    interruption ??= error instanceof Error ? error : new Error(String(error));
    interrupt();
  }
  // Early launch failure can also reject Playwright's pending debugger waits.
  process.on("unhandledRejection", abort);
  parentPort.on("message", signal => abort(new Error(`Audit cancelled by ${signal}`))).unref();
  async function interruptible(operation) {
    if (interruption) throw interruption;
    await Promise.race([operation(), cancelled]);
    if (interruption) throw interruption;
  }
  async function attempt(operation) {
    try { await operation(); } catch (error) { failures.push(error); }
  }

  const audit = {
    async temp(prefix, { git = false } = {}) {
      if (interruption) throw interruption;
      const directory = await mkdtemp(path.join(volume ? temporary : realpathSync(temporary), prefix));
      const record = { directory, id: identity(directory) };
      owned.push(record);
      if (git) {
        const { GIT_DIR, GIT_COMMON_DIR, GIT_WORK_TREE, GIT_OBJECT_DIRECTORY, ...env } = process.env;
        const result = spawnSync("git", ["init", "-q", "--template=", directory], { encoding: "utf8", env });
        const repository = path.join(directory, ".git");
        if (existsSync(repository)) record.repository = identity(repository);
        if (result.status !== 0) throw result.error ?? new Error(result.stderr);
      }
      return directory;
    },
    async launchEnvironment(profile, home) {
      const { ELECTRON_RUN_AS_NODE, ...env } = process.env;
      if (volume || !externalProfile) {
        home ??= await audit.temp("minicode-audit-home-");
        Object.assign(env, {
          TMPDIR: temporary, TMP: temporary, TEMP: temporary, CFFIXED_USER_HOME: home,
          XDG_CACHE_HOME: path.join(home, ".cache"), XDG_CONFIG_HOME: path.join(home, ".config"),
          XDG_DATA_HOME: path.join(home, ".local/share"), XDG_STATE_HOME: path.join(home, ".local/state"),
          XDG_RUNTIME_DIR: home, MINICODE_STATE_ROOT: profile, MINICODE_CONFIG_DIR: path.join(home, ".minicode"),
          MINICODE_DEFAULT_TASK_DIRECTORY: path.join(home, "Documents/MiniCode"),
        });
      }
      if (home) Object.assign(env, { HOME: home, USERPROFILE: home });
      if (!externalProfile) {
        // Do not inherit a developer's Codex home. A runner may instead supply
        // a validated directory inside its own explicit isolation root.
        const root = env.MINICODE_E2E_ISOLATION_ROOT;
        const provided = root === undefined ? undefined : env.CODEX_HOME;
        const owner = owned.find(record => home === record.directory || home.startsWith(record.directory + path.sep));
        if (!owner || identity(owner.directory) !== owner.id || realpathSync(home) !== home
          || (provided === undefined && lstatSync(path.join(home, ".codex"), { throwIfNoEntry: false }))) {
          throw new Error("Expected a fresh audit home");
        }
        Object.assign(env, isolatedCredentialEnv({
          ...env, MINICODE_E2E_ISOLATION_ROOT: root ?? realpathSync(temporary), CODEX_HOME: provided,
        }));
        if (process.platform === "darwin") env.MAC_CHROMIUM_TMPDIR = temporary;
        if (provided === undefined) owner.cache = { directory: env.CODEX_HOME, id: identity(env.CODEX_HOME) };
      }
      return env;
    },
    async serve(handle) {
      if (interruption) throw interruption;
      provider = createServer((request, response) => handle(request, response).catch(error => {
        response.destroy();
        abort(error);
      }));
      const port = await listen(provider);
      const probe = createPortServer(socket => socket.destroy());
      try {
        backendPort = await listen(probe);
        return { providerUrl: `http://127.0.0.1:${port}`, backendPort };
      } finally {
        await closeServer(probe);
      }
    },
    async launch(start) {
      // Serialize DPI relaunches. Shutdown also waits for an in-flight launch.
      desktop = Promise.resolve(desktop).then(async previous => {
        await closeDesktop(previous);
        if (interruption) throw interruption;
        // Playwright disposes the Electron dispatcher when the app closes.
        // Keep the original process handle for both shutdown and verification.
        launched = { app: await start() };
        try {
          launched.child = launched.app.process();
          if (!launched.child) throw new Error("Missing desktop child process");
        } catch (error) {
          await launched.app.close();
          throw error;
        }
        return launched;
      });
      const launch = await desktop;
      if (interruption) throw interruption;
      return launch.app;
    },
  };

  try {
    await setup(audit);
    if (timeoutMs) deadline = setTimeout(() => abort(new Error(`Current UI audit exceeded its ${timeoutMs / 1000}-second execution window`, { cause: "deadline" })), timeoutMs);
    await interruptible(() => exercise(audit));
  } catch (error) {
    failures.push(error);
  } finally {
    if (diagnose) await attempt(() => Promise.race([diagnose(failures[0], Boolean(interruption)), cancelled]));
    clearTimeout(deadline);
    await attempt(async () => {
      const launch = await desktop?.catch(() => undefined);
      await closeDesktop(launch);
      closed = Boolean(launch);
    });
    await attempt(() => closeServer(provider));
    const releasable = [];
    await attempt(async () => {
      const child = launched?.child;
      if (launched && child?.exitCode == null && child?.signalCode == null) {
        closed = false;
        throw new Error(`Desktop exit unconfirmed. Retaining ${owned.map(record => record.directory).join(", ")}`);
      }
      for (const record of owned) await attempt(async () => {
        await verifyOwned(record);
        releasable.push(record);
      });
    });
    if (interruption && !failures.includes(interruption)) failures.push(interruption);
    await attempt(() => report(failures[0], closed));
    process.off("unhandledRejection", abort);
    parentPort.postMessage({ owned: releasable, backendPort });
  }
  if (failures.length) {
    for (const error of failures) console.error(error);
    process.exitCode = 1;
  }
}
