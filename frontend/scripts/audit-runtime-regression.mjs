// Run with node --test frontend/scripts/audit-runtime-regression.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { auditTempDirectory } from "./audit-runtime.mjs";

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
  const isolated = process.platform === "darwin" && mode !== "external";
  if (args.includes("--use-mock-keychain") !== isolated || args.includes("--user-data-dir=" + profile) !== isolated) {
    throw new Error("Wrong Electron keychain scope for " + mode);
  }
  const stores = ["MINICODE_CREDENTIALS_STORE", "CODEX_CREDENTIALS_STORE", "PYTHON_KEYRING_BACKEND"];
  if (mode === "external") {
    for (const key of [...stores, "CODEX_HOME", "GIT_ALLOW_PROTOCOL", "GIT_TERMINAL_PROMPT"]) {
      if (env[key] !== process.env[key]) throw new Error("Changed external profile setting " + key);
    }
  } else {
    const path = require("node:path");
    const home = fs.realpathSync(env.HOME);
    const expected = mode === "isolated-runner" ? process.env.CODEX_HOME : path.join(home, ".codex");
    if (env.CODEX_HOME !== expected || fs.realpathSync(env.CODEX_HOME) !== expected) {
      throw new Error("Temporary desktop used an unrelated Codex home");
    }
    if (env.GIT_ALLOW_PROTOCOL !== (mode === "profiling" ? "" : "file") || env.GIT_TERMINAL_PROMPT !== "0") {
      throw new Error("Unrestricted audit Git transport");
    }
    if (isolated && (env.MINICODE_CREDENTIALS_STORE !== "ephemeral" || env.CODEX_CREDENTIALS_STORE !== "ephemeral"
      || env.PYTHON_KEYRING_BACKEND !== "keyring.backends.null.Keyring")) {
      throw new Error("Temporary desktop must not use a system keychain");
    }
  }
  if (process.cwd().startsWith("/Volumes/")) {
    const path = require("node:path");
    const home = fs.realpathSync(env.HOME);
    if (![profile, process.env.TMPDIR].includes(path.dirname(home)) || env.CFFIXED_USER_HOME !== home || env.USERPROFILE !== home) {
      throw new Error("Desktop inherited a user home");
    }
    if (env.TMP !== process.env.TMPDIR || env.TEMP !== env.TMP || env.TMPDIR !== env.TMP) throw new Error("Wrong desktop temp");
  }
  const entry = args.at(-1);
  const expected = mode === "external" ? "desktop/main.js" : "desktop/tests/support/audit-desktop.cjs";
  if (mode !== "profiling" && entry !== require("node:path").join(process.cwd(), expected)) {
    throw new Error("Wrong desktop entry for " + mode);
  }
  if (mode === "profiling" && !fs.readFileSync(entry, "utf8").includes(JSON.stringify(require("node:path").join(process.cwd(), expected)))) {
    throw new Error("Wrong profiling desktop entry");
  }
  const workspace = JSON.parse(fs.readFileSync(profile + "/data/active_workspace.json")).root;
  if (mode === "profiling") {
    const path = require("node:path");
    const scripts = path.dirname(entry);
    if (path.dirname(scripts) !== process.env.TMPDIR) throw new Error("profile scripts outside temporary directory");
    const worker = path.join(scripts, "profile-worker.py");
    if (!fs.readFileSync(entry, "utf8").includes(JSON.stringify(worker))) throw new Error("missing worker path");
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
  if (mode.startsWith("plugin-")) {
    const { execFileSync } = require("node:child_process");
    const directory = env.CODEX_HOME + "/.tmp/plugins";
    fs.mkdirSync(directory, { recursive: true });
    const git = (...args) => execFileSync("git", args, { cwd: directory, encoding: "utf8", env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: env.HOME,
      TMPDIR: env.TMPDIR, TMP: env.TMP, TEMP: env.TEMP,
      GIT_CONFIG_NOSYSTEM: "1", GIT_ALLOW_PROTOCOL: "", GIT_TERMINAL_PROMPT: "0",
    } });
    git("init", "-q", "--template=");
    git("-c", "user.email=test@example.invalid", "-c", "user.name=test", "commit", "-q", "--allow-empty", "-m", "test");
    const head = git("rev-parse", "HEAD").trim();
    fs.writeFileSync(directory + ".sha", mode === "plugin-stale" ? "0".repeat(40) : head);
    if (mode === "plugin-dirty") fs.writeFileSync(directory + "/draft", "preserve");
    if (mode === "plugin-worktree") fs.mkdirSync(directory + "/.git/worktrees");
    if (mode === "plugin-nested") fs.mkdirSync(directory + "/nested/.git", { recursive: true });
    if (mode === "plugin-link") fs.symlinkSync(workspace, directory + "/external", "junction");
    fs.writeFileSync("plugins.path", directory);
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
    process() {
      if (mode === "missing-child") throw new Error("Unavailable child process");
      // The real Playwright dispatcher no longer exists after app.close().
      if (child.exitCode != null || child.signalCode != null) throw new Error("Dispatcher already disposed");
      return mode === "unknown-child" ? new Proxy(child, {
        get: (target, key) => key === "exitCode" || key === "signalCode" ? null : target[key],
      }) : child;
    },
    evaluate() {},
    async close() {
      if (mode === "stuck-close") return new Promise(() => {});
      child.stdin.end();
      if (mode === "missing-child") await once(child, "exit");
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

const rejected = {
  "missing-temp": /Set TMPDIR/,
  "long-temp": /Set TMPDIR/,
  "unmounted": /Audit volume is not mounted/,
  "other-device": /Unexpected audit directory/,
  "output-device": /Unexpected audit directory/,
  "existing-output-link": /Unexpected audit output/,
  "new-output-link": /Unexpected audit directory/,
  "external-profile-link": /Unexpected audit directory/,
};

async function fixture(t, mode) {
  const base = await realpath(auditTempDirectory());
  const root = await mkdtemp(path.join(base, "audit-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const ui = ["deadline", "launch-error", "setup-error"].includes(mode) || (rejected[mode] && mode !== "external-profile-link");
  const directory = path.join(root, "frontend/scripts");
  // Leave room for the legacy desktop socket path even in a mounted test checkout.
  const tmp = await mkdtemp(path.join(base, path.sep));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const evidence = path.join(root, ui ? "evidence" : "output/playwright/interaction-performance-20261024/close-check");
  const external = path.join(root, "external");
  const put = async (file, value) => {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, value);
  };
  await mkdir(directory, { recursive: true });
  const helper = "desktop/tests/support/isolated-electron.js";
  await mkdir(path.dirname(path.join(root, helper)), { recursive: true });
  await copyFile(new URL("../../" + helper, import.meta.url), path.join(root, helper));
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
  let output = evidence;
  if (rejected[mode]) {
    if (mode === "existing-output-link") await symlink("prior", path.join(evidence, "wire.json"));
    if (mode === "new-output-link") {
      await symlink(evidence, path.join(root, "alias"), "dir");
      await mkdir(path.join(evidence, "existing"));
      output = path.join(root, "alias", "existing", "new", "nested");
    }
    if (mode === "external-profile-link") {
      await symlink(evidence, external, "dir");
      args.push(external);
    }
    // Stub the device and unsafe defaults in memory. Even a regression must
    // never attempt a real write outside this fixture, including a failure report.
    const guard = path.join(root, "guard.cjs");
    await put(guard, `
const fs = require("node:fs");
const mode = process.env.SCENARIO;
if (mode === "missing-temp") process.env = { ...process.env, TMPDIR: "" };
if (mode === "long-temp") require("node:os").tmpdir = () => process.env.TMPDIR + "/".padEnd(66, "x");
const stat = fs.lstatSync;
fs.lstatSync = (file, options) => {
  const info = stat(file, options);
  if (mode === "unmounted" && file === "/Volumes") info.dev = stat(process.cwd()).dev;
  if (mode === "other-device" && file === process.env.TMPDIR) info.dev = -1;
  if (mode === "output-device" && file === process.env.MINICODE_UI_AUDIT_OUTPUT) info.dev = -1;
  return info;
};
for (const op of ["mkdtemp", "mkdir", "writeFile"]) fs.promises[op] = () => {
  throw new Error("Unexpected audit write: " + op);
};
require("node:module").syncBuiltinESMExports();
`);
    args.unshift("--require", guard);
  }
  const { MINICODE_E2E_ISOLATION_ROOT, ...parent } = process.env;
  const codexHome = path.join(root, "fixture-codex");
  await mkdir(codexHome);
  const result = spawnSync(process.execPath, args, {
    cwd: root, timeout: 12000, killSignal: "SIGKILL", encoding: "utf8",
    env: { ...parent, CI: "true", TMPDIR: tmp, TEMP: tmp, TMP: tmp, MINICODE_UI_AUDIT_OUTPUT: output, SCENARIO: mode,
      MINICODE_CREDENTIALS_STORE: "fixture-store", CODEX_CREDENTIALS_STORE: "fixture-store",
      PYTHON_KEYRING_BACKEND: "fixture.keyring", CODEX_HOME: codexHome,
      ...(mode === "isolated-runner" ? { MINICODE_E2E_ISOLATION_ROOT: base } : {}),
      GIT_ALLOW_PROTOCOL: mode === "profiling" ? "" : "file", GIT_TERMINAL_PROMPT: "1",
      MINICODE_PERF_PROFILE_BACKEND: mode === "profiling" ? "1" : "0",
      ...(mode === "setup-error" ? { PATH: tmp } : {}) },
  });
  assert.ifError(result.error);
  assert.deepEqual(await readdir(codexHome), []);
  const read = file => readFile(path.join(evidence, file), "utf8");
  assert.equal(await read("prior"), "preserve");
  if (rejected[mode]) {
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, rejected[mode]);
    assert.doesNotMatch(result.stderr, /Unexpected audit write/);
    assert.deepEqual(await readdir(tmp), []);
    return;
  }
  if (mode === "profiling") {
    assert.equal(await read("timings.jsonl"), "fixture");
    assert.deepEqual((await readdir(evidence)).filter(file => file.startsWith("profile-")), []);
  }
  if (mode === "backend-drain") {
    assert.equal(await readFile(path.join(root, "sidecar-stop"), "utf8"), "ok");
    const pid = Number(await readFile(path.join(root, "sidecar.pid"), "utf8"));
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  }
  if (mode.startsWith("plugin-")) {
    const directory = await readFile(path.join(root, "plugins.path"), "utf8");
    if (mode === "plugin-clean") {
      await assert.rejects(readdir(directory), { code: "ENOENT" });
      assert.deepEqual(await readdir(tmp), []);
    } else {
      assert.match(result.stderr, /Unexpected repository|Modified plugin cache|Linked plugin cache/);
      assert((await readdir(directory)).includes(".git"));
      if (mode === "plugin-dirty") assert.equal(await readFile(path.join(directory, "draft"), "utf8"), "preserve");
    }
  } else if (mode === "unknown-child" || mode === "missing-child") {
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

if (new URL(import.meta.url).pathname.startsWith("/Volumes/")) {
  for (const mode of Object.keys(rejected)) test(`reject ${mode} before any audit writes`, t => fixture(t, mode));
}

for (const [mode, status] of Object.entries({
  "plugin-clean": 0, "plugin-stale": 1, "plugin-dirty": 1, "plugin-worktree": 1, "plugin-nested": 1, "plugin-link": 1,
  success: 0, profiling: 0, "isolated-runner": 0, "backend-drain": 0, "unknown-child": 1, "missing-child": 1, external: 0, unrelated: 1, failure: 1, "write-error": 1, "launch-error": 1,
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
    assert.equal(JSON.parse(await read("close.json")).closed, mode !== "stuck-close" && mode !== "unknown-child" && mode !== "missing-child");
    if (mode === "write-error") return assert.match(result.stderr, /results.json/);
    const report = JSON.parse(await read("results.json"));
    assert.equal(report.label, "close-check");
    assert.equal(report.errors.length, status ? 1 : 0);
  });
}
