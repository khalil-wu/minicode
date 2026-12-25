import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

// Exercise the real supervisor with two small processes, without opening Electron.
const vite = `
  const fs = require("node:fs");
  setTimeout(() => process.exit(95), 10_000).unref();
  const cache = process.env.MINICODE_E2E_VITE_CACHE_DIR;
  if (process.argv[process.argv.indexOf("--configLoader") + 1] !== "runner") process.exit(66);
  fs.mkdirSync(cache, { recursive: true });
  fs.writeFileSync("vite.pid", String(process.pid));
  if (process.env.SCENARIO === "early") process.exit(6);
  process.on("SIGTERM", () => setTimeout(() => {
    fs.writeFileSync("vite.closed", String(fs.existsSync(cache)));
    process.exit();
  }, 80));
  const port = Number(process.argv[process.argv.indexOf("--port") + 1]);
  require("node:http").createServer((_, res) => res.end("ready")).listen(port, "127.0.0.1",
    () => console.log("Local: http://127.0.0.1:" + port));
`;
const playwright = `
  const fs = require("node:fs"), path = require("node:path");
  const arg = process.argv.findIndex(item => item === "--output" || item.startsWith("--output="));
  const out = process.argv[arg] === "--output" ? process.argv[arg + 1] : process.argv[arg].slice(9);
  fs.mkdirSync(process.env.PWTEST_CACHE_DIR, { recursive: true });
  fs.writeFileSync(path.join(process.env.PWTEST_CACHE_DIR, "hit"), "ok");
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, "result"), "ok");
  fs.writeFileSync("output", out);
  if (process.env.SCENARIO === "cancel") {
    process.on("SIGINT", () => setTimeout(() => { fs.writeFileSync("runner.closed", "ok"); process.exit(); }, 80));
    setTimeout(() => process.exit(95), 10_000);
    console.log("runner ready");
  } else if (process.env.SCENARIO === "failure") process.exit(7);
`;

for (const [scenario, code] of [
  ["success", 0], ["failure", 7], ["early", 1],
  ...(process.platform === "win32" ? [] : [["cancel", 143]]),
  ["ci", 0], ["separate", 0], ["equals", 0], ["symlink", 1], ["cache-link", 1], ["file", 1], ["duplicate", 1], ["trailing", 1],
]) {
  test("Electron E2E cleanup / " + scenario, async (t) => {
    const parent = await realpath(tmpdir());
    if (import.meta.dirname.startsWith("/Volumes/")) {
      assert.equal((await lstat(parent)).dev, (await lstat(import.meta.dirname)).dev);
    }
    const root = await mkdtemp(path.join(parent, "e2e-runner-"));
    t.after(() => rm(root, { recursive: true, maxRetries: 4 }));
    const temp = path.join(root, "tmp");
    const evidence = path.join(root, scenario === "ci" ? "test-results" : "external");
    for (const dir of [temp, evidence, "scripts", "node_modules/vite/bin", "node_modules/@playwright/test"]) {
      await mkdir(path.resolve(root, dir), { recursive: true });
    }
    await copyFile(new URL("./run-electron-e2e.mjs", import.meta.url), path.join(root, "scripts/run-electron-e2e.mjs"));
    await writeFile(path.join(root, "node_modules/vite/bin/vite.js"), vite);
    await writeFile(path.join(root, "node_modules/@playwright/test/cli.js"), playwright);
    await writeFile(path.join(evidence, "keep"), "original");
    const args = ["scripts/run-electron-e2e.mjs"];
    if (scenario === "separate") args.push("--output", evidence);
    if (scenario === "equals") args.push("--output=" + evidence);
    if (scenario === "duplicate") args.push("--output=" + evidence, "--", "--output=ignored");
    if (scenario === "trailing") args.push("--", "--output=" + evidence);
    if (scenario === "file") args.push("--output", path.join(evidence, "keep"));
    let cache = scenario === "equals" ? evidence : "";
    if (scenario === "symlink" || scenario === "cache-link") {
      const link = path.join(root, "alias");
      await symlink(evidence, link, "junction");
      if (scenario === "cache-link") cache = path.join(link, "cache");
      else args.push("--output", path.join(link, "new"));
    }
    const child = spawn(process.execPath, args, {
      cwd: root, stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, SCENARIO: scenario, CI: scenario === "ci" ? "1" : "",
        TMPDIR: temp, TMP: temp, TEMP: temp, MINICODE_E2E_PORT: "", MINICODE_E2E_FRONTEND_FILE: "", PWTEST_CACHE_DIR: cache },
    });
    let log = "";
    child.stdout.on("data", (chunk) => {
      log += chunk;
      if (scenario === "cancel" && log.includes("runner ready")) child.kill("SIGTERM");
    });
    child.stderr.on("data", (chunk) => { log += chunk; });
    const timer = setTimeout(() => child.kill("SIGTERM"), 8_000);
    try {
      const [status] = await once(child, "close");
      assert.equal(status, code, log);
    } finally {
      clearTimeout(timer);
    }
    const read = (file) => readFile(path.join(root, file), "utf8");
    assert.deepEqual(await readdir(temp), []);
    assert.equal(await readFile(path.join(evidence, "keep"), "utf8"), "original");
    if (scenario === "equals") assert.equal(await readFile(path.join(evidence, "hit"), "utf8"), "ok");
    if (["file", "symlink", "cache-link", "duplicate", "trailing"].includes(scenario)) {
      assert.match(log, /directory|ENOTDIR|Pass --output once/);
      return;
    }
    const pid = await read("vite.pid");
    assert.throws(() => process.kill(Number(pid), 0), { code: "ESRCH" });
    if (scenario === "early") return;
    if (process.platform !== "win32") {
      assert.equal(await read("vite.closed"), "true");
      if (scenario === "cancel") assert.equal(await read("runner.closed"), "ok");
    }
    const output = await read("output");
    if (["ci", "separate", "equals"].includes(scenario)) {
      assert.equal(path.dirname(output), evidence);
      assert.ok(log.includes(output));
      assert.equal(await readFile(path.join(output, "result"), "utf8"), "ok");
    } else {
      assert.equal(path.dirname(path.dirname(output)), temp);
    }
  });
}
