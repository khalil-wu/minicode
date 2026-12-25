import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const host = "127.0.0.1";
const configuredPort = process.env.MINICODE_E2E_PORT?.trim();

function allocateLoopbackPort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, host, () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close((error) => error ? reject(error) : resolve(port));
    });
  });
}

const port = configuredPort ? Number(configuredPort) : await allocateLoopbackPort();
if (!Number.isInteger(port) || port <= 0 || port > 65_535) {
  throw new Error(`Invalid MINICODE_E2E_PORT: ${configuredPort}`);
}
const baseUrl = `http://${host}:${port}/`;
const playwrightArgs = process.argv.slice(2);
const testFile = playwrightArgs.length && !playwrightArgs[0].startsWith("-")
  ? playwrightArgs.shift() : "tests/e2e/electron-multi-agent.spec.ts";
const viteBin = path.join(frontendRoot, "node_modules", "vite", "bin", "vite.js");
// Serve the same production entry selected by Electron when the suite owns one.
const productionFrontendFile = process.env.MINICODE_E2E_FRONTEND_FILE;
const viteModeArgs = productionFrontendFile
  ? ["preview", "--outDir", path.dirname(path.resolve(frontendRoot, productionFrontendFile))]
  : [];
const playwrightCli = path.join(frontendRoot, "node_modules", "@playwright", "test", "cli.js");

const noProxy = new Set(
  `${process.env.NO_PROXY ?? ""},${process.env.no_proxy ?? ""}`
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean),
);
for (const value of [host, "localhost", "::1"]) noProxy.add(value);

async function waitForServer(signal) {
  for (;;) {
    signal.throwIfAborted();
    try {
      const status = await new Promise((resolve, reject) => {
        const request = http.get(baseUrl, { signal, headers: { connection: "close" } }, (response) => {
          response.resume();
          resolve(response.statusCode ?? 500);
        });
        request.once("error", reject);
        request.setTimeout(1_000, () => request.destroy(new Error("Vite readiness probe timed out")));
      });
      if (status < 500) return;
    } catch {
      signal.throwIfAborted();
    }
    await delay(100, undefined, { signal });
  }
}

const env = {
  ...process.env,
  NO_PROXY: Array.from(noProxy).join(","),
  no_proxy: Array.from(noProxy).join(","),
};
const shutdown = new AbortController();
const interrupted = new Promise((_, reject) => {
  shutdown.signal.addEventListener("abort", () => reject(shutdown.signal.reason), { once: true });
});
const exitCodes = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 };
function interrupt(signal) {
  process.exitCode = exitCodes[signal];
  shutdown.abort();
}

let scratch, identity;
async function configureOutput() {
  const index = playwrightArgs.findLastIndex((value) => value === "--output" || value.startsWith("--output="));
  if (index < 0 && !process.env.CI) {
    // Playwright deletes its output directory on startup. Keep a private parent
    // so cleanup can verify ownership even after Playwright recreates the leaf.
    scratch = await mkdtemp(path.join(await realpath(tmpdir()), "minicode-e2e-"));
    identity = await lstat(scratch);
    playwrightArgs.push("--output", path.join(scratch, "test-results"));
    return;
  }

  const separate = playwrightArgs[index] === "--output";
  const supplied = index < 0 ? "test-results" : separate ? playwrightArgs[index + 1] : playwrightArgs[index].slice(9);
  if (!supplied?.trim()) throw new Error("--output requires a directory");
  const requested = path.resolve(frontendRoot, supplied);
  const existing = await lstat(requested).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!existing || (existing.isDirectory() && !(await readdir(requested)).length)) return;
  const output = path.join(requested, "run-" + randomUUID());
  console.warn("Preserving existing Playwright output. This run will write to " + output);
  if (index < 0) playwrightArgs.push("--output", output);
  else if (separate) playwrightArgs[index + 1] = output;
  else playwrightArgs[index] = "--output=" + output;
}

async function removeScratch() {
  const current = await lstat(scratch);
  if (!current.isDirectory() || current.dev !== identity?.dev || current.ino !== identity?.ino ||
    await realpath(scratch) !== scratch) {
    throw new Error("Playwright scratch directory changed. Preserving " + scratch);
  }
  await rm(scratch, { recursive: true, maxRetries: 4 });
}

const grouped = process.platform !== "win32";
function launch(args, options) {
  const child = spawn(process.execPath, args, {
    cwd: frontendRoot, detached: grouped, windowsHide: true, ...options,
  });
  child.once("error", (error) => shutdown.abort(error));
  const closed = new Promise((resolve) => {
    child.once("close", (code, signal) => resolve(code ?? (signal ? 1 : 0)));
  });
  return { child, closed };
}

async function stop(task, signal) {
  if (!task) return;
  const { child, closed } = task;
  if (!(child.pid > 1)) return closed;
  if (!grouped) {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        execFileSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, timeout: 5_000 });
      } catch {
        child.kill();
      }
    }
    return closed;
  }

  // A leader can exit while a worker still owns a port or holds a pipe open.
  // Signal only the private process group created by launch().
  const send = (how) => {
    try { return process.kill(-child.pid, how); }
    catch (error) {
      if (error.code === "ESRCH") return false;
      throw error;
    }
  };
  const deadline = Date.now() + (signal === "SIGINT" ? 10_000 : 3_000);
  let forced = false;
  send(signal);
  while (send(0)) {
    if (!forced && Date.now() >= deadline) {
      send("SIGKILL");
      forced = true;
    }
    if (Date.now() > deadline + 3_000) throw new Error("Process group did not stop: " + child.pid);
    await delay(25);
  }
  return closed;
}

let vite, runner;
for (const signal of Object.keys(exitCodes)) process.on(signal, interrupt);
const startup = setTimeout(() => shutdown.abort(new Error("Timed out waiting for Vite")), 30_000);
try {
  vite = launch([viteBin, ...viteModeArgs, "--host", host, "--port", String(port), "--strictPort"], {
    env, stdio: ["ignore", "pipe", "pipe"],
  });
  const viteReady = new Promise((resolve) => {
    let output = "";
    vite.child.stdout?.on("data", (chunk) => {
      process.stdout.write("[vite] " + chunk);
      output = (output + chunk).slice(-8_192);
      if (/Local[\s\S]{0,200}http:\/\//.test(output)) resolve();
    });
  });
  vite.child.stderr?.on("data", (chunk) => process.stderr.write("[vite] " + chunk));
  vite.child.once("exit", (code, signal) => {
    shutdown.abort(new Error("Vite exited unexpectedly (code=" + code + ", signal=" + signal + ")"));
  });
  // A stale service can answer the HTTP probe with 200 while the Vite child
  // fails with EADDRINUSE. Require this exact child to announce readiness.
  await Promise.race([viteReady, interrupted]);
  await waitForServer(shutdown.signal);
  clearTimeout(startup);
  await configureOutput();
  shutdown.signal.throwIfAborted();

  runner = launch([playwrightCli, "test", testFile, "--config=playwright.config.ts", "--workers=1", ...playwrightArgs], {
    env: { ...env, MINICODE_E2E_EXTERNAL_SERVER: "1", MINICODE_E2E_PORT: String(port) },
    stdio: "inherit",
  });
  process.exitCode = await Promise.race([runner.closed, interrupted]);
} catch (error) {
  if (!process.exitCode) throw shutdown.signal.reason ?? error;
} finally {
  clearTimeout(startup);
  // Playwright handles SIGINT by interrupting tests and running fixture teardown.
  const results = await Promise.allSettled([stop(runner, "SIGINT"), stop(vite, "SIGTERM")]);
  if (scratch && results[0].status === "fulfilled") {
    try { await removeScratch(); }
    catch (reason) { results.push({ status: "rejected", reason }); }
  }
  for (const signal of Object.keys(exitCodes)) process.off(signal, interrupt);
  for (const result of results) {
    if (result.status === "rejected") {
      console.error(result.reason);
      process.exitCode ||= 1;
    }
  }
}
