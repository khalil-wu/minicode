import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createServer as createPortServer } from "node:net";
import { constants, tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isMainThread, parentPort, Worker } from "node:worker_threads";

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

async function verifyOwned({ directory, id, repository }) {
  if (identity(directory) !== id) throw new Error(`Replaced audit directory: ${directory}`);
  for (const entry of await readdir(directory, { recursive: true, withFileTypes: true })) {
    if (entry.name === ".git" && (entry.parentPath !== directory || identity(path.join(directory, ".git")) !== repository)) {
      throw new Error(`Unexpected repository in ${directory}`);
    }
  }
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

async function closeDesktop(app) {
  if (!app) return;
  const child = app.process();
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

export async function runAudit(entry, { setup, exercise, diagnose, report, timeoutMs }) {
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
      const directory = await mkdtemp(path.join(realpathSync(tmpdir()), prefix));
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
        launched = await start();
        return launched;
      });
      const app = await desktop;
      if (interruption) throw interruption;
      return app;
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
      const app = await desktop?.catch(() => undefined);
      await closeDesktop(app);
      closed = Boolean(app);
    });
    await attempt(() => closeServer(provider));
    const releasable = [];
    await attempt(async () => {
      const child = launched?.process();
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
