// Run with node --test frontend/scripts/audit-runtime-regression.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

// A real child closes its stdin before exiting. The profile must still exist then.
const playwright = `
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const fs = require("node:fs");
const { connect } = require("node:net");
const mode = process.env.SCENARIO;
if (mode === "deadline" || mode === "stuck-close") {
  const schedule = setTimeout;
  global.setTimeout = (fn, ms, ...args) => schedule(fn, ms === (mode === "deadline" ? 180000 : 30000) ? 200 : ms, ...args);
}
exports._electron = { async launch({ env, args }) {
  process.on("SIGINT", () => process.exit(130));
  const profile = env.MINICODE_USER_DATA_DIR;
  const workspace = JSON.parse(fs.readFileSync(profile + "/data/active_workspace.json")).root;
  if (mode === "profiling") {
    const path = require("node:path");
    const scripts = path.dirname(args[0]);
    if (path.dirname(scripts) !== process.env.TMPDIR) throw new Error("profile scripts outside temporary directory");
    const worker = path.join(scripts, "profile-worker.py");
    if (!fs.readFileSync(args[0], "utf8").includes(JSON.stringify(worker))) throw new Error("missing worker path");
    const destination = JSON.parse(fs.readFileSync(worker, "utf8").match(/destination = pathlib.Path\\((.*)\\)/)[1]);
    fs.writeFileSync(path.join(destination, "timings.jsonl"), "fixture");
  }
  if (mode === "backend-drain") {
    const sidecar = spawn(process.execPath, ["-e", [
      "const fs = require('node:fs');",
      "const server = require('node:net').createServer();",
      "server.listen(+process.env.PORT, '127.0.0.1', () => {",
      "  fs.writeFileSync('sidecar.pid', String(process.pid));",
      "  setTimeout(() => { fs.accessSync(process.env.PROFILE); fs.writeFileSync('sidecar-stop', 'ok'); server.close(); }, 220);",
      "});",
    ].join("\\n")], { stdio: "ignore", env: { ...process.env, PROFILE: profile, PORT: env.MINICODE_BACKEND_PORT } });
    sidecar.unref();
    while (!fs.existsSync("sidecar.pid") && sidecar.exitCode == null) await new Promise(resolve => setTimeout(resolve, 10));
  }
  const { port } = new URL(env.CUSTOM_BASE_URL);
  const socket = connect(Number(port), "127.0.0.1");
  await once(socket, "connect");
  socket.on("error", error => { if (error.code !== "ECONNRESET") throw error; });
  socket.write("GET / HTTP/1.1\\r\\n"); // keep a provider connection open
  if (mode === "launch-error") {
    void Promise.reject(new Error("debugger wait failed"));
    throw new Error("failed launch");
  }
  if (mode === "unexpected-git") {
    fs.mkdirSync(workspace + "/.git");
    fs.writeFileSync(workspace + "/.git/marker", "preserve");
  }
  if (mode === "replaced") {
    fs.renameSync(profile, profile + "-original");
    fs.mkdirSync(workspace, { recursive: true });
    fs.writeFileSync(workspace + "/marker", "preserve");
  }
  const child = spawn(process.execPath, ["-e", [
    "const fs = require('node:fs');",
    "process.stdin.on('end', () => setTimeout(() => {",
    "  fs.accessSync(process.env.PROFILE); fs.accessSync(process.env.WORKSPACE);",
    "  fs.writeFileSync('stopped', 'ok');",
    "}, 20)).resume()",
  ].join("\\n")], { env: { ...process.env, PROFILE: profile, WORKSPACE: workspace } });
  fs.writeFileSync("started", String(child.pid));
  if (mode === "late-launch") {
    process.kill(process.pid, "SIGTERM");
    await new Promise(resolve => setTimeout(resolve, 40));
  }
  return {
    process: () => mode === "unknown-child" ? new Proxy(child, {
      get: (target, key) => key === "exitCode" || key === "signalCode" ? null : target[key],
    }) : child,
    evaluate() {},
    async close() {
      if (mode === "stuck-close") return new Promise(() => {});
      child.stdin.end();
    },
    async firstWindow() {
      if (mode === "failure") throw new Error("failed window");
      if (mode === "interrupt") {
        setTimeout(() => fs.accessSync(profile), 120);
        process.kill(process.pid, "SIGINT");
      }
      if (mode === "interrupt" || mode === "deadline") return new Promise(() => {});
      return { on() {}, waitForFunction() {} };
    },
  };
} };
`;

async function fixture(t, mode) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "audit-test-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const ui = ["deadline", "launch-error", "setup-error"].includes(mode);
  const directory = path.join(root, "frontend/scripts");
  const tmp = path.join(root, "temp");
  const evidence = path.join(root, ui ? "evidence" : "output/playwright/interaction-performance-20261024/close-check");
  const external = path.join(root, "external");
  const put = async (file, value) => {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, value);
  };
  await mkdir(directory, { recursive: true });
  await mkdir(tmp);
  for (const file of await readdir(new URL(".", import.meta.url))) {
    if (file !== "audit-runtime-regression.mjs" && /^audit-[\w-]+\.mjs$/.test(file)) {
      await copyFile(new URL(file, import.meta.url), path.join(directory, file));
    }
  }
  await put(path.join(root, "node_modules/playwright/index.js"), playwright);
  await put(path.join(root, "node_modules/@playwright/test/index.js"), "exports.expect = null;");
  await put(path.join(root, "node_modules/electron/index.js"), "module.exports = 'unused';");
  await put(path.join(evidence, "prior"), "preserve");
  const script = path.join(directory, ui ? "audit-ui-alignment.mjs" : "audit-interaction-performance.mjs");
  const args = [script, "close-check", "existing/dist"];
  if (mode === "write-error") await mkdir(path.join(evidence, "results.json"));
  const files = {
    "workspace/example.ts": "export function sum(a: number, b: number) { return a + b; }\n",
    "data/active_workspace.json": JSON.stringify({ root: path.join(external, mode === "unrelated" ? "other" : "workspace") }),
    "data/trusted_workspaces.json": JSON.stringify({ version: 1, roots: [path.join(external, "workspace")] }),
    "settings.json": "{\"custom\":true}", "desktop-preferences.json": "{}", "draft": "keep",
  };
  if (mode === "external" || mode === "unrelated") {
    args.push(external);
    for (const [name, value] of Object.entries(files)) await put(path.join(external, name), value);
  }
  const result = spawnSync(process.execPath, args, {
    cwd: root, timeout: 12000, killSignal: "SIGKILL", encoding: "utf8",
    env: { ...process.env, CI: "true", TMPDIR: tmp, TEMP: tmp, TMP: tmp, MINICODE_UI_AUDIT_OUTPUT: evidence, SCENARIO: mode,
      MINICODE_PERF_PROFILE_BACKEND: mode === "profiling" ? "1" : "0",
      ...(mode === "setup-error" ? { PATH: tmp } : {}) },
  });
  assert.ifError(result.error);
  const read = file => readFile(path.join(evidence, file), "utf8");
  assert.equal(await read("prior"), "preserve");
  if (mode === "profiling") {
    assert.equal(await read("timings.jsonl"), "fixture");
    assert.deepEqual((await readdir(evidence)).filter(file => file.startsWith("profile-")), []);
  }
  if (mode === "backend-drain") {
    assert.equal(await readFile(path.join(root, "sidecar-stop"), "utf8"), "ok");
    const pid = Number(await readFile(path.join(root, "sidecar.pid"), "utf8"));
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  }
  if (mode === "unknown-child") {
    const { profile } = JSON.parse(await read("results.json"));
    assert((await readdir(profile)).includes("settings.json"));
    assert.match(result.stderr, /Desktop exit unconfirmed/);
  } else if (mode === "replaced" || mode === "unexpected-git") {
    const { workspace } = JSON.parse(await read("results.json"));
    const marker = mode === "replaced" ? "marker" : ".git/marker";
    assert.equal(await readFile(path.join(workspace, marker), "utf8"), "preserve");
    assert.match(result.stderr, /Replaced audit directory|Unexpected repository/);
  } else {
    assert.deepEqual(await readdir(tmp), [], result.stderr);
  }
  if (args.includes(external)) {
    for (const [name, value] of Object.entries(files)) assert.equal(await readFile(path.join(external, name), "utf8"), value);
  }
  if (["unrelated", "launch-error", "setup-error"].includes(mode)) {
    await assert.rejects(readFile(path.join(root, "started")), { code: "ENOENT" });
  } else {
    const pid = Number(await readFile(path.join(root, "started"), "utf8"));
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    if (mode !== "stuck-close") assert.equal(await readFile(path.join(root, "stopped"), "utf8"), "ok");
  }
  return { result, read };
}

for (const [mode, status] of Object.entries({
  success: 0, profiling: 0, "backend-drain": 0, "unknown-child": 1, external: 0, unrelated: 1, failure: 1, "write-error": 1, "launch-error": 1,
  "setup-error": 1, replaced: 1, "unexpected-git": 1, deadline: 1, "stuck-close": 1, ...(process.platform === "win32" ? {} : { interrupt: 130, "late-launch": 143 }),
})) {
  test(`desktop audit cleanup on ${mode}`, async t => {
    const { result, read } = await fixture(t, mode);
    assert.equal(result.status, status, result.stderr);
    if (mode === "unrelated") return assert.match(result.stderr, /Expected the performance workspace/);
    assert.deepEqual(JSON.parse(await read("wire.json")), []);
    if (mode === "setup-error") return assert.match(JSON.parse(await read("receipt.json")).error, /git ENOENT/);
    if (mode === "deadline") return assert.equal(JSON.parse(await read("receipt.json")).deadlineExceeded, true);
    if (mode === "launch-error") return assert.match(JSON.parse(await read("receipt.json")).error, /failed launch/);
    assert.equal(JSON.parse(await read("close.json")).closed, mode !== "stuck-close" && mode !== "unknown-child");
    if (mode === "write-error") return assert.match(result.stderr, /results.json/);
    const report = JSON.parse(await read("results.json"));
    assert.equal(report.label, "close-check");
    assert.equal(report.errors.length, status ? 1 : 0);
  });
}
