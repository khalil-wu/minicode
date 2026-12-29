"use strict";
const { desktopRoot, requireDesktop } = require("../support/desktop");

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { EventEmitter } = require("node:events");

test("timed-out PTY termination retains its session, permits retry and blocks restart", async () => {
  let exitHandler;
  let killCalls = 0;
  let spawnCalls = 0;
  const fakePty = {
    pid: 123456,
    onData() {},
    onExit(fn) { exitHandler = fn; },
    kill() { killCalls += 1; },
    forceKill() { return this.kill(); },
  };
  const moduleBox = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "pty-manager.js"), "utf8"), {
    module: moduleBox,
    require(name) {
      if (name === "node:child_process") return {
        spawn() {
          const proc = new EventEmitter();
          queueMicrotask(() => proc.emit("close", 0));
          return proc;
        },
      };
      return requireDesktop(name);
    },
    process: { platform: "win32", env: {}, cwd: () => desktopRoot },
    setTimeout, clearTimeout, console,
  });
  const manager = moduleBox.exports;
  manager.init({
    pty: { spawn() { spawnCalls += 1; return fakePty; } },
    assertTrustedPath: (value) => value,
    killExitTimeoutMs: 1,
    forceKillExitTimeoutMs: 1,
    appendDesktopLog() {},
    getWindowByInstanceId: () => ({ isDestroyed: () => false, webContents: { send() {} } }),
  });
  const session = manager.spawnSession(desktopRoot, "owned-fixture", "fixture-window");
  assert.equal(await manager.killSession(session.session_id, "other-owner", "fixture-window"), false);
  assert.equal(await manager.killSession(session.session_id, "owned-fixture", "other-window"), false);
  assert.equal(killCalls, 0);
  assert.equal(await manager.killSession(session.session_id, "owned-fixture", "fixture-window"), false);
  assert.notEqual(manager.snapshotSession(session.session_id, 10, "owned-fixture", "fixture-window"), null);
  assert.equal(await manager.restartSession(session.session_id, "owned-fixture", "fixture-window"), null);
  assert.equal(spawnCalls, 1);
  assert.equal(killCalls, 4);
  await assert.rejects(manager.killAllSessions(), /Terminal cleanup did not finish/);
  assert.equal(manager.listActiveSessions().length, 1);
  fakePty.kill = () => { throw new Error("Native PTY stop failure"); };
  await assert.rejects(manager.killSession(session.session_id, "owned-fixture", "fixture-window"), /Native PTY stop failure/);
  assert.notEqual(manager.snapshotSession(session.session_id, 10, "owned-fixture", "fixture-window"), null);
  fakePty.kill = () => exitHandler({ exitCode: 0 });
  await manager.killAllSessions();
  assert.equal(manager.snapshotSession(session.session_id, 10, "owned-fixture", "fixture-window"), null);
});


test("linux force kill signals the whole process group with SIGKILL", async () => {
  const signals = [];
  let exitHandler;
  let groupAlive = true;
  const fakePty = {
    pid: 424242,
    onData() {},
    onExit(listener) { exitHandler = listener; },
    kill(signal) { signals.push("leader:" + (signal || "SIGHUP")); },
    forceKill() { return this.kill("SIGKILL"); },
    write() { return true; },
    resize() {},
  };
  const moduleBox = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "pty-manager.js"), "utf8"), {
    module: moduleBox,
    require(name) {
      if (name === "node:path") return path.posix;
      if (name === "./preferences") return { resolveTerminalShell: () => ({ executable: "/audit/fake-shell", args: [] }) };
      return requireDesktop(name);
    },
    process: {
      platform: "linux", env: {}, cwd: () => "/audit/workspace",
      kill(pid, signal) {
        if (signal === 0) {
          if (!groupAlive) {
            const err = new Error("ESRCH");
            err.code = "ESRCH";
            throw err;
          }
          return;
        }
        signals.push(pid + ":" + signal);
        if (signal === "SIGKILL") {
          groupAlive = false;
          exitHandler({ exitCode: null, signal: "SIGKILL" });
        }
      },
    },
    setTimeout, clearTimeout, console,
  });
  const manager = moduleBox.exports;
  manager.init({ pty: { spawn: () => fakePty },
    getWindowByInstanceId: () => ({ isDestroyed: () => false, webContents: { send() {} } }),
    sanitizedPtyEnv: () => ({}), assertTrustedPath: value => value, appendDesktopLog() {},
    killExitTimeoutMs: 1, forceKillExitTimeoutMs: 1 });
  const session = manager.spawnSession("/audit/workspace", "audit-conversation", "audit-window");
  assert.equal(await manager.killSession(session.session_id, "audit-conversation", "audit-window"), true);
  assert.deepEqual(signals, ["-424242:SIGTERM", "-424242:SIGKILL"]);
  assert.equal(manager.listActiveSessions().length, 0);
});

test("unix leader exit on SIGTERM still escalates to SIGKILL when process group remains alive", async () => {
  const signals = [];
  let exitHandler;
  let groupAlive = true;
  let releaseOnKill = true;
  const fakePty = {
    pid: 626262,
    onData() {},
    onExit(listener) { exitHandler = listener; },
    kill(signal) { signals.push("leader:" + (signal || "SIGHUP")); },
    forceKill() { return this.kill("SIGKILL"); },
    write() { return true; },
    resize() {},
  };
  const moduleBox = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "pty-manager.js"), "utf8"), {
    module: moduleBox,
    require(name) {
      if (name === "node:path") return path.posix;
      if (name === "./preferences") return { resolveTerminalShell: () => ({ executable: "/audit/fake-shell", args: [] }) };
      return requireDesktop(name);
    },
    process: {
      platform: "darwin", env: {}, cwd: () => "/audit/workspace",
      kill(pid, signal) {
        if (signal === 0) {
          if (!groupAlive) {
            const err = new Error("ESRCH");
            err.code = "ESRCH";
            throw err;
          }
          return;
        }
        signals.push(pid + ":" + signal);
        if (signal === "SIGTERM") exitHandler({ exitCode: null, signal: "SIGTERM" });
        if (signal === "SIGKILL" && releaseOnKill) groupAlive = false;
      },
    },
    setTimeout, clearTimeout, console,
  });
  const manager = moduleBox.exports;
  manager.init({ pty: { spawn: () => fakePty },
    getWindowByInstanceId: () => ({ isDestroyed: () => false, webContents: { send() {} } }),
    sanitizedPtyEnv: () => ({}), assertTrustedPath: value => value, appendDesktopLog() {},
    killExitTimeoutMs: 10, forceKillExitTimeoutMs: 10 });

  // Resistant descendant forces group SIGKILL after leader exited on SIGTERM.
  const first = manager.spawnSession("/audit/workspace", "conv-group", "audit-window");
  assert.equal(await manager.killSession(first.session_id, "conv-group", "audit-window"), true);
  assert.deepEqual(signals, ["-626262:SIGTERM", "-626262:SIGKILL"]);
  assert.equal(manager.snapshotSession(first.session_id, 10, "conv-group", "audit-window"), null);

  // If process group survives forced SIGKILL, killSession must report false and retain the record.
  signals.length = 0;
  groupAlive = true;
  releaseOnKill = false;
  const second = manager.spawnSession("/audit/workspace", "conv-group", "audit-window");
  assert.equal(await manager.killSession(second.session_id, "conv-group", "audit-window"), false);
  assert.deepEqual(signals, ["-626262:SIGTERM", "-626262:SIGKILL"]);
  assert.notEqual(manager.snapshotSession(second.session_id, 10, "conv-group", "audit-window"), null);
  groupAlive = false;
  assert.equal(await manager.killSession(second.session_id, "conv-group", "audit-window"), true);
});

test("real unix PTY process group kills SIGTERM/SIGHUP-resistant orphan descendants and clears normal trees", { skip: process.platform === "win32" }, async () => {
  const os = require("node:os");
  const nativePty = require(path.join(desktopRoot, "node_modules", "node-pty"));
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-pty-pgid-test-"));
  const trackedPids = new Set();

  const waitUntil = async (predicate, timeoutMs, message) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (predicate()) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(message);
  };

  const isPidAlive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      return err && err.code === "EPERM";
    }
  };

  const runCase = async (mode) => {
    const caseDir = path.join(tmpDir, mode);
    fs.mkdirSync(caseDir, { recursive: true });
    const fixtureScript = path.join(caseDir, "tree.py");
    fs.writeFileSync(
      fixtureScript,
      [
        "import json, os, pathlib, signal, subprocess, sys, time",
        "mode, out_dir = sys.argv[1], pathlib.Path(sys.argv[2])",
        "if len(sys.argv) > 3 and sys.argv[3] == 'child':",
        "    if mode == 'resistant-child':",
        "        signal.signal(signal.SIGTERM, signal.SIG_IGN)",
        "        signal.signal(signal.SIGHUP, signal.SIG_IGN)",
        "    (out_dir / 'child.json').write_text(json.dumps({'pid': os.getpid(), 'pgid': os.getpgrp()}))",
        "    while True:",
        "        (out_dir / 'heartbeat.txt').write_text(str(time.time()))",
        "        time.sleep(0.05)",
        "child = subprocess.Popen([sys.executable, __file__, mode, str(out_dir), 'child'], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)",
        "(out_dir / 'leader.json').write_text(json.dumps({'pid': os.getpid(), 'pgid': os.getpgrp(), 'childPid': child.pid}))",
        "child.wait()",
      ].join("\n"),
      "utf8",
    );

    const moduleBox = { exports: {} };
    vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "pty-manager.js"), "utf8"), {
      module: moduleBox,
      require(name) {
        if (name === "./preferences") {
          return { resolveTerminalShell: () => ({ executable: "python3", args: [fixtureScript, mode, caseDir] }) };
        }
        return requireDesktop(name);
      },
      process,
      setTimeout,
      clearTimeout,
      console,
    });
    const manager = moduleBox.exports;
    manager.init({
      pty: nativePty,
      sanitizedPtyEnv: () => ({ ...process.env }),
      assertTrustedPath: (value) => value,
      appendDesktopLog() {},
      getWindowByInstanceId: () => ({ isDestroyed: () => false, webContents: { send() {} } }),
      killExitTimeoutMs: 150,
      forceKillExitTimeoutMs: 1500,
    });

    const spawned = manager.spawnSession(caseDir, `owner-${mode}`, "audit-window");
    await waitUntil(
      () => fs.existsSync(path.join(caseDir, "leader.json")) && fs.existsSync(path.join(caseDir, "child.json")) && fs.existsSync(path.join(caseDir, "heartbeat.txt")),
      5000,
      `${mode}: timed out waiting for parent and child to start`,
    );
    const leaderInfo = JSON.parse(fs.readFileSync(path.join(caseDir, "leader.json"), "utf8"));
    const childInfo = JSON.parse(fs.readFileSync(path.join(caseDir, "child.json"), "utf8"));
    trackedPids.add(leaderInfo.pid);
    trackedPids.add(childInfo.pid);
    assert.equal(leaderInfo.pgid, leaderInfo.pid);
    assert.equal(childInfo.pgid, leaderInfo.pgid);

    const closed = await manager.killSession(spawned.session_id, `owner-${mode}`, "audit-window");
    assert.equal(closed, true);
    assert.equal(manager.snapshotSession(spawned.session_id, 100, `owner-${mode}`, "audit-window"), null);
    assert.equal(isPidAlive(leaderInfo.pid), false);
    assert.equal(isPidAlive(childInfo.pid), false);

    const beatAfterClose = fs.readFileSync(path.join(caseDir, "heartbeat.txt"), "utf8");
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(fs.readFileSync(path.join(caseDir, "heartbeat.txt"), "utf8"), beatAfterClose);
  };

  try {
    await runCase("resistant-child");
    await runCase("normal-child");
  } finally {
    for (const pid of trackedPids) {
      try { process.kill(pid, "SIGKILL"); } catch {}
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("linux force kill falls back to a leader SIGKILL when the group signal fails", async () => {
  const signals = [];
  let exitHandler;
  const fakePty = {
    pid: 515151,
    onData() {},
    onExit(listener) { exitHandler = listener; },
    kill(signal) {
      signals.push("leader:" + (signal || "SIGHUP"));
      if ((signal || "SIGHUP") === "SIGKILL") exitHandler({ exitCode: null, signal: "SIGKILL" });
    },
    forceKill() { return this.kill("SIGKILL"); },
    write() { return true; },
    resize() {},
  };
  const moduleBox = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "pty-manager.js"), "utf8"), {
    module: moduleBox,
    require(name) {
      if (name === "node:path") return path.posix;
      if (name === "./preferences") return { resolveTerminalShell: () => ({ executable: "/audit/fake-shell", args: [] }) };
      return requireDesktop(name);
    },
    process: {
      platform: "linux", env: {}, cwd: () => "/audit/workspace",
      kill() { throw new Error("EPERM"); },
    },
    setTimeout, clearTimeout, console,
  });
  const manager = moduleBox.exports;
  manager.init({ pty: { spawn: () => fakePty },
    getWindowByInstanceId: () => ({ isDestroyed: () => false, webContents: { send() {} } }),
    sanitizedPtyEnv: () => ({}), assertTrustedPath: value => value, appendDesktopLog() {},
    killExitTimeoutMs: 1, forceKillExitTimeoutMs: 1 });
  const session = manager.spawnSession("/audit/workspace", "audit-conversation", "audit-window");
  assert.equal(await manager.killSession(session.session_id, "audit-conversation", "audit-window"), true);
  assert.deepEqual(signals, ["leader:SIGHUP", "leader:SIGKILL"]);
  assert.equal(manager.listActiveSessions().length, 0);
});

test("pty listSessions and snapshotSession expose closing while killSession is pending and clear it on failure or exit", async () => {
  let exitHandler;
  const fakePty = {
    pid: 616161,
    onData() {},
    onExit(listener) { exitHandler = listener; },
    kill() {},
    forceKill() {},
    write() { return true; },
    resize() {},
  };
  const moduleBox = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "pty-manager.js"), "utf8"), {
    module: moduleBox,
    require(name) {
      if (name === "node:path") return path.posix;
      if (name === "./preferences") return { resolveTerminalShell: () => ({ executable: "/audit/fake-shell", args: [] }) };
      return requireDesktop(name);
    },
    process: {
      platform: "darwin", env: {}, cwd: () => "/audit/workspace",
      kill(_pid, signal) {
        if (signal === 0) {
          if (fakePty?.processExited) {
            throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
          }
          return;
        }
        if ((signal === "SIGTERM" || signal === "SIGKILL") && fakePty?.allowProcessExit && !fakePty.processExited) {
          fakePty.processExited = true;
          fakePty.kill();
        }
      },
    },
    setTimeout, clearTimeout, console,
  });
  const manager = moduleBox.exports;
  manager.init({
    pty: { spawn: () => fakePty },
    getWindowByInstanceId: () => ({ isDestroyed: () => false, webContents: { send() {} } }),
    sanitizedPtyEnv: () => ({}),
    assertTrustedPath: value => value,
    appendDesktopLog() {},
    killExitTimeoutMs: 40,
    forceKillExitTimeoutMs: 40,
  });

  const session = manager.spawnSession("/audit/workspace", "conv-closing", "win-closing");
  assert.equal(manager.snapshotSession(session.session_id, 100, "conv-closing", "win-closing").closing, false);

  const pendingKill = manager.killSession(session.session_id, "conv-closing", "win-closing");
  await new Promise((resolve) => setTimeout(resolve, 10));
  const midSnap = manager.snapshotSession(session.session_id, 100, "conv-closing", "win-closing");
  const midList = manager.listSessions("conv-closing", 100, "win-closing");
  assert.equal(midSnap.closing, true);
  assert.equal(midList[0].closing, true);

  assert.equal(await pendingKill, false);
  assert.equal(manager.snapshotSession(session.session_id, 100, "conv-closing", "win-closing").closing, false);

  fakePty.allowProcessExit = true;
  fakePty.kill = () => exitHandler({ exitCode: 0 });
  assert.equal(await manager.killSession(session.session_id, "conv-closing", "win-closing"), true);
  assert.equal(manager.listSessions("conv-closing", 100, "win-closing").length, 0);
});
