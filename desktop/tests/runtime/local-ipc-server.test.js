"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { localIpcPath } = require("../../local-ipc-server");
const { createCodexAppPipe, sendCodexAppPipeRpc } = require("../../codex-app-pipe");
const { createArtifactSessionHost, sendArtifactSessionRpc } = require("../../artifact-session-host");

const unix = process.platform === "win32" ? test.skip : test;
const services = [
  ["pipePath", createCodexAppPipe],
  ["socketPath", createArtifactSessionHost],
];

function directory(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ipc-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("local IPC counts complete UTF-8 addresses and preserves named pipes", () => {
  const options = { platform: "darwin", unixPrefix: "mc-app", pipeName: "app-tools" };
  const boundary = "/" + "界".repeat(34);
  assert.equal(Buffer.byteLength(boundary), 103);
  assert.equal(localIpcPath({ ...options, socketPath: boundary, socketDir: "" }), boundary);
  assert.throws(() => localIpcPath({ ...options, socketPath: boundary + "x" }), { code: "ERR_IPC_PATH_TOO_LONG" });
  assert.throws(() => localIpcPath({ ...options, socketDir: boundary }), { code: "ERR_IPC_PATH_TOO_LONG" });
  for (const socketDir of ["", null, "relative", "/bad\0path"]) {
    assert.throws(() => localIpcPath({ ...options, socketDir }), { code: "ERR_INVALID_IPC_PATH" });
  }
  const win = { ...options, platform: "win32", socketDir: "" };
  assert.match(localIpcPath(win), /^\\\\\.\\pipe\\minicode-app-tools-\d+-[0-9a-f]{8}$/);
  assert.equal(localIpcPath({ ...win, socketPath: "\\\\.\\pipe\\kept" }), "\\\\.\\pipe\\kept");
  assert.ok(require("../../package.json").build.files.includes("local-ipc-server.js"));
});

unix("parallel starts share one listener per service in the requested long directory", async (t) => {
  const root = directory(t);
  const socketDir = path.join(root, "d".repeat(Math.max(1, 84 - Buffer.byteLength(root) - 1)));
  fs.mkdirSync(socketDir);
  const logs = [];
  const options = { socketDir, logger: message => logs.push(message) };
  const pipe = createCodexAppPipe(options);
  const host = createArtifactSessionHost(options);
  try {
    const [app, artifact, appAgain, artifactAgain] = await Promise.all([
      pipe.start(), host.start(), pipe.start(), host.start(),
    ]);
    assert.equal(app.pipePath, appAgain.pipePath);
    assert.equal(artifact.socketPath, artifactAgain.socketPath);
    assert.equal(logs.length, 2);
    assert.equal(fs.readdirSync(socketDir).length, 2);
    for (const address of [app.pipePath, artifact.socketPath]) {
      assert.equal(path.dirname(address), socketDir);
      assert.ok(Buffer.byteLength(address) < 104);
      assert.ok(logs.some(line => line.includes("listening on " + address)));
      assert.equal(fs.statSync(address).mode & 0o777, 0o600);
    }
    const env = { ...pipe.getBackendEnv(), ...host.getBackendEnv() };
    const [ping, stats] = await Promise.all([
      sendCodexAppPipeRpc({ pipePath: env.MINICODE_APP_TOOLS_PIPE, token: env.MINICODE_APP_TOOLS_TOKEN, method: "ping" }),
      sendArtifactSessionRpc({ socketPath: env.MINICODE_ARTIFACT_SESSION_SOCKET, token: env.MINICODE_ARTIFACT_SESSION_MCP_TOKEN,
        generation: env.MINICODE_ARTIFACT_SESSION_GENERATION, method: "host.ping" }),
    ]);
    assert.equal(ping.ok, true);
    assert.equal(stats.role, "mcp");
  } finally {
    await Promise.all([pipe.dispose(), host.dispose()]);
  }
  assert.deepEqual(pipe.getBackendEnv(), {});
  assert.deepEqual(host.getBackendEnv(), {});
  assert.deepEqual(fs.readdirSync(socketDir), []);
});

unix("default paths use the selected temporary directory and support a 103-byte macOS address", async (t) => {
  const root = directory(t);
  const prefix = path.join(root, "界");
  const socketPath = prefix + "x".repeat(103 - Buffer.byteLength(prefix));
  const host = createArtifactSessionHost({ socketPath, platform: "darwin" });
  const pipe = createCodexAppPipe();
  try {
    assert.equal((await host.start()).socketPath, socketPath);
    assert.equal(Buffer.byteLength(socketPath), 103);
    assert.ok(fs.statSync(socketPath).isSocket());
    const { pipePath } = await pipe.start();
    assert.equal(path.dirname(pipePath), os.tmpdir());
  } finally {
    await Promise.all([host.dispose(), pipe.dispose()]);
  }
  assert.deepEqual(fs.readdirSync(root), []);
});

for (const [key, create] of services) {
  unix(key + " refuses occupied paths, preserves files and supports retry", async (t) => {
    const dir = directory(t);
    const address = path.join(dir, "owned");
    const options = { [key]: address, socketDir: "" };
    fs.writeFileSync(address, "kept");
    const first = create(options);
    const second = create(options);
    try {
      await assert.rejects(first.start(), { code: "EADDRINUSE" });
      assert.equal(fs.readFileSync(address, "utf8"), "kept");
      assert.deepEqual(first.getBackendEnv(), {});
      fs.unlinkSync(address);
      assert.equal((await first.start())[key], address);
      await assert.rejects(second.start(), { code: "EADDRINUSE" });
      await second.dispose();
      assert.ok(fs.lstatSync(address).isSocket());
    } finally {
      await Promise.all([first.dispose(), second.dispose()]);
    }
    assert.deepEqual(fs.readdirSync(dir), []);
  });

  unix(key + " preserves an overlong explicit path without touching it", async (t) => {
    const dir = directory(t);
    const address = path.join(dir, "中".repeat(40));
    fs.writeFileSync(address, "untouched");
    const service = create({ [key]: address });
    try {
      await assert.rejects(service.start(), { code: "ERR_IPC_PATH_TOO_LONG" });
    } finally {
      await service.dispose();
    }
    assert.equal(fs.readFileSync(address, "utf8"), "untouched");
  });

  unix(key + " waits for an in-flight start when disposed and cleans a failed startup", async (t) => {
    const socketDir = directory(t);
    const service = create({ socketDir });
    const opening = service.start();
    await Promise.all([
      assert.rejects(opening, { code: "ERR_DISPOSED" }),
      service.dispose(), service.dispose(),
    ]);
    await assert.rejects(service.start(), { code: "ERR_DISPOSED" });
    assert.deepEqual(service.getBackendEnv(), {});
    assert.deepEqual(fs.readdirSync(socketDir), []);

    const failed = create({ socketDir, logger() { throw new Error("diagnostic write failed"); } });
    try {
      await assert.rejects(failed.start(), /diagnostic write failed/);
      assert.deepEqual(failed.getBackendEnv(), {});
      assert.deepEqual(fs.readdirSync(socketDir), []);
    } finally {
      await failed.dispose();
    }
  });
}
