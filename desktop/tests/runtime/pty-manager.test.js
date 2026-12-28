"use strict";
const { desktopRoot, requireDesktop } = require("../support/desktop");

const test = require("node:test");
const assert = require("node:assert/strict");
const manager = require("../../pty-manager");
const utils = require("../../utils");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const vm = require("node:vm");
const preferences = require("../../preferences");

function isolatedShellModules() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-pty-shell-test-"));
  const bin = path.join(directory, "bin");
  fs.mkdirSync(bin);
  const env = { Path: bin, LOCALAPPDATA: path.join(directory, "local"), ProgramFiles: path.join(directory, "programs") };
  const preferenceBox = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "preferences.js"), "utf8"), {
    module: preferenceBox, process: { platform: "win32", env }, console,
    require(name) { return name === "./open-targets" ? { FILE_OPEN_TARGET_IDS: ["minicode", "system"], fileOpenTargets: () => [] } : requireDesktop(name); },
  });
  const prefs = preferenceBox.exports;
  const file = path.join(directory, "preferences.json");
  prefs.init(file);
  const managerBox = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "pty-manager.js"), "utf8"), {
    module: managerBox, process: { platform: "win32", env, cwd: () => directory }, console, setTimeout, clearTimeout,
    require(name) { return name === "./preferences" ? prefs : requireDesktop(name); },
  });
  for (const executable of ["pwsh.exe", "powershell.exe", "cmd.exe", "git-bash.exe", "wsl.exe"]) {
    fs.writeFileSync(path.join(bin, executable), "fixture executable");
  }
  return { directory, bin, file, prefs, manager: managerBox.exports };
}

test("native terminal inherits the desktop GitHub runtime while excluding authentication secrets", () => {
  const path = require("node:path");
  const pathKey = Object.keys(process.env).find((name) => name.toLowerCase() === "path") || "PATH";
  const previousPath = process.env[pathKey];
  const previousCommand = process.env.MINICODE_GH_COMMAND;
  const previousToken = process.env.GH_TOKEN;
  const githubDirectory = path.resolve(desktopRoot, "github-runtime", "bin");
  let spawnEnvironment;
  let onExit;
  process.env[pathKey] = [githubDirectory, previousPath].filter(Boolean).join(path.delimiter);
  process.env.MINICODE_GH_COMMAND = path.join(githubDirectory, "gh.exe");
  process.env.GH_TOKEN = "not-forwarded-to-shell";
  manager.init({
    pty: { spawn: (_shell, _args, options) => {
      spawnEnvironment = options.env;
      return { pid: 0, process: "powershell", write: () => {}, resize: () => {}, kill: () => {},
        onData: () => {}, onExit: (callback) => { onExit = callback; } };
    } },
    sanitizedPtyEnv: utils.sanitizedPtyEnv,
    assertTrustedPath: (cwd) => cwd,
    getWindowByInstanceId: () => ({ isDestroyed: () => false, webContents: { send() {} } }),
  });
  try {
    const session = manager.spawnSession(process.cwd(), "conv_github_runtime", "fixture-window");
    assert.equal(spawnEnvironment[pathKey].split(path.delimiter)[0], githubDirectory);
    assert.equal(spawnEnvironment.MINICODE_GH_COMMAND, path.join(githubDirectory, "gh.exe"));
    assert.equal(spawnEnvironment.GH_TOKEN, undefined);
    onExit({ exitCode: 0 });
    manager.acknowledgeExitedSession(session.session_id, "conv_github_runtime", "fixture-window");
  } finally {
    if (previousPath === undefined) delete process.env[pathKey]; else process.env[pathKey] = previousPath;
    if (previousCommand === undefined) delete process.env.MINICODE_GH_COMMAND; else process.env.MINICODE_GH_COMMAND = previousCommand;
    if (previousToken === undefined) delete process.env.GH_TOKEN; else process.env.GH_TOKEN = previousToken;
  }
});

test("pty snapshots expose monotonic cursors for lossless renderer hydration", () => {
  let onData;
  let onExit;
  const sent = [];
  manager.init({
    pty: {
      spawn: () => ({
        pid: 42,
        process: "pwsh",
        write: () => {},
        resize: () => {},
        kill: () => {},
        onData: (callback) => { onData = callback; },
        onExit: (callback) => { onExit = callback; },
      }),
    },
    sanitizedPtyEnv: () => ({}),
    assertTrustedPath: (cwd) => cwd,
    getWindowByInstanceId: () => ({
      isDestroyed: () => false,
      webContents: { send: (channel, payload) => sent.push({ channel, payload }) },
    }),
  });

  const conversationId = "conv_terminal_owner";
  const spawned = manager.spawnSession("C:\\workspace", conversationId, "fixture-window");
  onData("hello");
  onData(" world");

  assert.deepEqual(manager.listActiveSessions(), [{
    session_id: spawned.session_id,
    conversation_id: conversationId,
    window_instance_id: "fixture-window",
  }]);

  const snapshot = manager.snapshotSession(spawned.session_id, 7, conversationId, "fixture-window");
  assert.equal(snapshot.output, "o world");
  assert.equal(snapshot.output_start_cursor, 4);
  assert.equal(snapshot.output_end_cursor, 11);
  assert.equal(snapshot.total_output_chars, 11);
  assert.deepEqual(sent.filter((entry) => entry.channel === "minicode:pty:data").map((entry) => entry.payload), [
    { sessionId: spawned.session_id, conversationId, data: "hello", startCursor: 0, endCursor: 5 },
    { sessionId: spawned.session_id, conversationId, data: " world", startCursor: 5, endCursor: 11 },
  ]);

  assert.deepEqual(manager.clearSession(spawned.session_id, "conv-other", "fixture-window"), {
    cleared: false,
    outputCursor: 0,
  });
  assert.deepEqual(manager.clearSession(spawned.session_id, conversationId, "fixture-window"), {
    cleared: true,
    outputCursor: 11,
  });
  const cleared = manager.snapshotSession(spawned.session_id, undefined, conversationId, "fixture-window");
  assert.equal(cleared.output, "");
  assert.equal(cleared.output_start_cursor, 11);
  assert.equal(cleared.output_end_cursor, 11);
  onData("next");
  const afterClear = manager.snapshotSession(spawned.session_id, undefined, conversationId, "fixture-window");
  assert.equal(afterClear.output, "next");
  assert.equal(afterClear.output_start_cursor, 11);
  assert.equal(afterClear.output_end_cursor, 15);

  onExit({ exitCode: 0 });
  assert.deepEqual(manager.listActiveSessions(), []);
  const exited = manager.snapshotSession(spawned.session_id, undefined, conversationId, "fixture-window");
  assert.equal(exited.is_alive, false);
  assert.equal(exited.exit_code, 0);
  assert.match(exited.output, /Process exited with code 0/);
  assert.deepEqual(sent.filter((entry) => entry.channel === "minicode:pty:exit").map((entry) => entry.payload), [
    {
      sessionId: spawned.session_id,
      conversationId,
      exitCode: 0,
      exitSignal: null,
      exitedAt: exited.exited_at,
    },
  ]);
  assert.equal(manager.listSessions(conversationId, undefined, "fixture-window").some((session) => session.session_id === spawned.session_id), true);
  assert.equal(manager.acknowledgeExitedSession(spawned.session_id, conversationId, "fixture-window"), true);
  assert.equal(manager.snapshotSession(spawned.session_id, undefined, conversationId, "fixture-window"), null);
});

for (const [name, nativeExit, exitCode, exitSignal] of [
  ["TERM with node-pty's default zero code", { exitCode: 0, signal: 15 }, null, 15],
  ["KILL with node-pty's default zero code", { exitCode: 0, signal: 9 }, null, 9],
  ["named signal with a zero code", { exitCode: 0, signal: "SIGTERM" }, null, "SIGTERM"],
  ["normal success", { exitCode: 0, signal: 0 }, 0, null],
  ["normal failure", { exitCode: 7, signal: 0 }, 7, null],
  ["signal without a code", { exitCode: null, signal: 15 }, null, 15],
  ["missing native reason", {}, null, "unknown"],
  ["non-finite native code", { exitCode: NaN, signal: 0 }, null, "unknown"],
]) {
  test(`native PTY exit preserves ${name} in output, event and snapshot`, () => {
    let onExit;
    const sent = [];
    const managerBox = { exports: {} };
    vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "pty-manager.js"), "utf8"), {
      module: managerBox, process, console, setTimeout, clearTimeout,
      require(name) {
        return name === "./preferences"
          ? { resolveTerminalShell: () => ({ executable: "/fixture/shell", args: [] }) }
          : requireDesktop(name);
      },
    });
    const isolated = managerBox.exports;
    isolated.init({
      pty: { spawn: () => ({ pid: 0, process: "fixture", onData() {}, onExit(callback) { onExit = callback; } }) },
      assertTrustedPath: value => value,
      sanitizedPtyEnv: () => ({}),
      getWindowByInstanceId: () => ({ isDestroyed: () => false, webContents: {
        send(channel, payload) { sent.push({ channel, payload }); },
      } }),
    });
    const session = isolated.spawnSession(desktopRoot, "signal-owner", "signal-window");
    onExit(nativeExit);
    const snapshot = isolated.snapshotSession(session.session_id, 1000, "signal-owner", "signal-window");
    const event = sent.find(entry => entry.channel === "minicode:pty:exit").payload;
    const label = exitCode === null ? `signal ${exitSignal}` : `code ${exitCode}`;
    assert.equal(snapshot.is_alive, false);
    assert.equal(snapshot.exit_code, exitCode);
    assert.equal(snapshot.exit_signal, exitSignal);
    assert.equal(snapshot.output, `\r\n[Process exited with ${label}]\r\n`);
    assert.equal(event.exitCode, exitCode);
    assert.equal(event.exitSignal, exitSignal);
    assert.equal(event.sessionId, session.session_id);
    assert.equal(event.conversationId, "signal-owner");
    assert.equal(event.exitedAt, snapshot.exited_at);
    onExit({ exitCode: 0, signal: 0 });
    assert.equal(sent.filter(entry => entry.channel === "minicode:pty:exit").length, 1);
    assert.equal(isolated.snapshotSession(session.session_id, 1000, "wrong-owner", "signal-window"), null);
    assert.equal(isolated.acknowledgeExitedSession(session.session_id, "signal-owner", "wrong-window"), false);
    assert.equal(isolated.acknowledgeExitedSession(session.session_id, "signal-owner", "signal-window"), true);
    assert.equal(isolated.snapshotSession(session.session_id, 1000, "signal-owner", "signal-window"), null);
  });
}

test("pty tombstones expire and stay bounded", () => {
  const exits = [];
  const originalNow = Date.now;
  let now = 1_000;
  Date.now = () => now;
  manager.init({
    pty: {
      spawn: () => ({
        pid: 43,
        process: "pwsh",
        write: () => {},
        resize: () => {},
        kill: () => {},
        onData: () => {},
        onExit: (callback) => exits.push(callback),
      }),
    },
    sanitizedPtyEnv: () => ({}),
    assertTrustedPath: (cwd) => cwd,
    getWindowByInstanceId: () => ({ isDestroyed: () => false, webContents: { send() {} } }),
  });
  try {
    const ids = [];
    for (let index = 0; index < 27; index += 1) {
      ids.push(manager.spawnSession("C:\\workspace", "conv_tombstones", "fixture-window").session_id);
      now += 1;
      exits[index]({ exitCode: index });
    }
    assert.equal(manager.listSessions("conv_tombstones", undefined, "fixture-window").length, 24);
    assert.equal(manager.snapshotSession(ids[0], undefined, "conv_tombstones", "fixture-window"), null);
    assert.notEqual(manager.snapshotSession(ids.at(-1), undefined, "conv_tombstones", "fixture-window"), null);

    now += 31 * 60 * 1000;
    manager.pruneExitedSessions(now);
    assert.equal(manager.listSessions("conv_tombstones", undefined, "fixture-window").length, 0);
  } finally {
    Date.now = originalNow;
  }
});

test("large pty writes are chunked without truncating pasted input", async () => {
  const writes = [];
  let onExit;
  manager.init({
    pty: {
      spawn: () => ({
        pid: 0,
        process: "pwsh",
        write: (value) => writes.push(value),
        resize: () => {},
        kill: () => onExit({ exitCode: 0 }),
        onData: () => {},
        onExit: (callback) => { onExit = callback; },
      }),
    },
    sanitizedPtyEnv: () => ({}),
    assertTrustedPath: (cwd) => cwd,
    getWindowByInstanceId: () => ({ isDestroyed: () => false, webContents: { send() {} } }),
  });

  const conversationId = "conv_large_write";
  const spawned = manager.spawnSession("C:\\workspace", conversationId, "fixture-window");
  const pasted = "x".repeat(20_000);
  assert.equal(manager.writeToSession(spawned.session_id, pasted, conversationId, "fixture-window"), true);
  assert.deepEqual(writes.map((value) => value.length), [8192, 8192, 3616]);
  assert.equal(writes.join(""), pasted);
  await manager.killConversation(conversationId, undefined, "fixture-window");
});

test("pty ownership is fail-closed for list, snapshot, input, resize, kill, and ack", async () => {
  const writes = [];
  const resizes = [];
  const exits = [];
  manager.init({
    pty: {
      spawn: () => ({
        pid: 0,
        process: "pwsh",
        write: (value) => writes.push(value),
        resize: (cols, rows) => resizes.push([cols, rows]),
        kill: () => {},
        onData: () => {},
        onExit: (callback) => exits.push(callback),
      }),
    },
    sanitizedPtyEnv: () => ({}),
    assertTrustedPath: (cwd) => cwd,
    getWindowByInstanceId: () => ({ isDestroyed: () => false, webContents: { send() {} } }),
  });

  assert.throws(
    () => manager.spawnSession("C:\\workspace", "", "fixture-window"),
    /conversation owner is required/i,
  );

  const owned = manager.spawnSession("C:\\workspace", "conv_owner_a", "fixture-window");
  assert.equal(manager.listSessions("", undefined, "fixture-window").length, 0);
  assert.equal(manager.listSessions("conv_owner_b", undefined, "fixture-window").length, 0);
  assert.equal(manager.snapshotSession(owned.session_id, undefined, "conv_owner_b", "fixture-window"), null);
  assert.equal(manager.writeToSession(owned.session_id, "blocked", "conv_owner_b", "fixture-window"), false);
  manager.resizeSession(owned.session_id, 120, 40, "conv_owner_b", "fixture-window");
  assert.deepEqual(writes, []);
  assert.deepEqual(resizes, []);
  assert.equal(await manager.killSession(owned.session_id, "conv_owner_b", "fixture-window"), false);
  assert.equal(manager.listSessions("conv_owner_a", undefined, "fixture-window").length, 1);

  exits[0]({ exitCode: 0 });
  assert.equal(manager.acknowledgeExitedSession(owned.session_id, "conv_owner_b", "fixture-window"), false);
  assert.equal(manager.acknowledgeExitedSession(owned.session_id, "conv_owner_a", "fixture-window"), true);
});

test("killConversation terminates only sessions owned by that conversation", async () => {
  const killed = [];
  let pid = 0;
  manager.init({
    pty: {
      spawn: () => {
        const current = pid++;
        let onExit;
        return {
          pid: 0,
          process: "pwsh",
          write: () => {},
          resize: () => {},
          kill: () => {
            killed.push(current);
            onExit({ exitCode: 0 });
          },
          onData: () => {},
          onExit: (callback) => { onExit = callback; },
        };
      },
    },
    sanitizedPtyEnv: () => ({}),
    assertTrustedPath: (cwd) => cwd,
    getWindowByInstanceId: () => ({ isDestroyed: () => false, webContents: { send() {} } }),
  });

  manager.spawnSession("C:\\workspace", "conv_cleanup_a", "fixture-window");
  manager.spawnSession("C:\\workspace", "conv_cleanup_a", "fixture-window");
  manager.spawnSession("C:\\workspace", "conv_cleanup_b", "fixture-window");

  assert.equal(await manager.killConversation("conv_cleanup_a", undefined, "fixture-window"), 2);
  assert.deepEqual(killed, [0, 1]);
  assert.equal(manager.listSessions("conv_cleanup_a", undefined, "fixture-window").length, 0);
  assert.equal(manager.listSessions("conv_cleanup_b", undefined, "fixture-window").length, 1);

  assert.equal(await manager.killConversation("conv_cleanup_b", undefined, "fixture-window"), 1);
  assert.deepEqual(killed, [0, 1, 2]);
});

test("archive termination retains exited PTY output and the other conversation's live shell", async () => {
  const callbacks = [];
  manager.init({
    pty: { spawn: () => {
      const listeners = {};
      callbacks.push(listeners);
      return { pid: 0, process: "pwsh", write() {}, resize() {},
        kill() { listeners.exit({ exitCode: 0 }); },
        onData(callback) { listeners.data = callback; },
        onExit(callback) { listeners.exit = callback; },
      };
    } },
    sanitizedPtyEnv: () => ({}), assertTrustedPath: (cwd) => cwd, getWindowByInstanceId: () => ({ isDestroyed: () => false, webContents: { send() {} } }),
  });
  const archived = manager.spawnSession("C:\\workspace", "archive-native-owner", "fixture-window");
  const other = manager.spawnSession("C:\\workspace", "other-native-owner", "fixture-window");
  callbacks[0].data("Previous command output\r\n");
  assert.equal(await manager.killConversation("archive-native-owner", true, "fixture-window"), 1);
  const snapshot = manager.snapshotSession(archived.session_id, 8000, "archive-native-owner", "fixture-window");
  assert.equal(snapshot.is_alive, false);
  assert.match(snapshot.output, /Previous command output/);
  assert.equal(manager.listSessions("other-native-owner", undefined, "fixture-window")[0].is_alive, true);
  manager.acknowledgeExitedSession(archived.session_id, "archive-native-owner", "fixture-window");
  await manager.killConversation("other-native-owner", undefined, "fixture-window");
  assert.equal(manager.snapshotSession(other.session_id, 100, "other-native-owner", "fixture-window"), null);
});

test("restartSession atomically replaces an exited owned session", async () => {
  const exits = [];
  let pid = 40;
  manager.init({
    pty: {
      spawn: () => ({
        pid: pid++,
        process: "pwsh",
        write: () => {},
        resize: () => {},
        kill: () => {},
        onData: () => {},
        onExit: (callback) => exits.push(callback),
      }),
    },
    sanitizedPtyEnv: () => ({}),
    assertTrustedPath: (cwd) => cwd,
    getWindowByInstanceId: () => ({ isDestroyed: () => false, webContents: { send() {} } }),
  });

  const original = manager.spawnSession("C:\\workspace", "conv_restart", "fixture-window");
  exits[0]({ exitCode: 0 });

  assert.equal(await manager.restartSession(original.session_id, "conv_other", "fixture-window"), null);
  const replacement = await manager.restartSession(original.session_id, "conv_restart", "fixture-window");

  assert.notEqual(replacement.session_id, original.session_id);
  assert.equal(replacement.cwd, "C:\\workspace");
  assert.deepEqual(
    manager.listSessions("conv_restart", undefined, "fixture-window").map((session) => session.session_id),
    [replacement.session_id],
  );
});

test("cold saved shell choices feed exact executable and Source args to the owned PTY", () => {
  const { directory, bin, file, prefs, manager: isolated } = isolatedShellModules();
  const calls = [];
  let exit;
  isolated.init({
    pty: { spawn(shell, args, options) {
      calls.push({ shell, args: Array.from(args), cwd: options.cwd });
      return { pid: 0, process: shell, write() {}, resize() {}, kill() {}, onData() {}, onExit(callback) { exit = callback; } };
    } },
    sanitizedPtyEnv: () => ({}), assertTrustedPath: value => value,
    getWindowByInstanceId: () => ({ isDestroyed: () => false, webContents: { send() {} } }),
  });
  const expected = {
    powershell: { shell: path.join(bin, "pwsh.exe"), args: [] },
    cmd: { shell: path.join(bin, "cmd.exe"), args: [] },
    gitBash: { shell: path.join(bin, "git-bash.exe"), args: ["--login", "-i"] },
    wsl: { shell: path.join(bin, "wsl.exe"), args: [] },
    pwsh: { shell: path.join(bin, "pwsh.exe"), args: [] },
    system: { shell: path.join(bin, "cmd.exe"), args: [] },
  };
  for (const [choice, command] of Object.entries(expected)) {
    prefs.setPreferences({ terminalShell: choice });
    prefs.init(file);
    const session = isolated.spawnSession(directory, "owned-shell-choice", "owned-window");
    assert.deepEqual(calls.at(-1), { ...command, cwd: directory });
    assert.equal(session.shell, command.shell);
    assert.equal(prefs.getPreferences().terminalShell, choice);
    exit({ exitCode: 0 });
    isolated.acknowledgeExitedSession(session.session_id, "owned-shell-choice", "owned-window");
  }
  prefs.setPreferences({ terminalShell: "gitBash" });
  fs.unlinkSync(path.join(bin, "git-bash.exe"));
  const replacement = isolated.spawnSession(directory, "owned-shell-choice", "owned-window");
  assert.deepEqual(calls.at(-1), { shell: path.join(bin, "pwsh.exe"), args: [], cwd: directory });
  assert.equal(prefs.getPreferences().terminalShell, "gitBash");
  exit({ exitCode: 0 });
  isolated.acknowledgeExitedSession(replacement.session_id, "owned-shell-choice", "owned-window");
  prefs.setPreferences({ terminalShell: "pwsh" });
  fs.unlinkSync(path.join(bin, "pwsh.exe"));
  assert.throws(() => isolated.spawnSession(directory, "owned-shell-choice", "owned-window"), /selected terminal shell is no longer installed/);
  assert.equal(calls.length, 7);
});

test("Windows natural exit retains its native owner's real tombstone without killing an exited PID", async () => {
  const { directory, manager: isolated } = isolatedShellModules();
  const exits = [];
  let nativeKills = 0;
  const sent = [];
  isolated.init({ pty: { spawn() {
    let onExit;
    return { pid: 0, write() {}, resize() {}, onData() {},
      kill() { nativeKills += 1; onExit({ exitCode: 0 }); },
      onExit(callback) { onExit = callback; exits.push(callback); } };
  } }, sanitizedPtyEnv: () => ({}), assertTrustedPath: value => value,
  getWindowByInstanceId: () => ({ isDestroyed: () => false, webContents: { send(channel, value) { sent.push({ channel, value }); } } }) });
  const natural = isolated.spawnSession(directory, "natural-owner", "window");
  exits[0]({ exitCode: 7 });
  assert.equal(nativeKills, 0);
  assert.equal(isolated.snapshotSession(natural.session_id, undefined, "natural-owner", "window").exit_code, 7);
  assert.equal(sent.filter(event => event.channel === "minicode:pty:exit").length, 1);
  assert.equal(sent.find(event => event.channel === "minicode:pty:exit").value.exitCode, 7);
  await isolated.killSession(natural.session_id, "natural-owner", "window");
  assert.equal(nativeKills, 0);
  const requested = isolated.spawnSession(directory, "requested-owner", "window");
  await isolated.killSession(requested.session_id, "requested-owner", "window");
  assert.equal(nativeKills, 1);
  assert.equal(isolated.snapshotSession(requested.session_id, undefined, "requested-owner", "window"), null);
});

async function realShellRoundtrip(t, choice) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), `minicode-pty-real-${choice}-`));
  const file = path.join(directory, "preferences.json");
  preferences.init(file);
  const target = preferences.terminalShellTargets().find(target => target.id === choice);
  if (!target) {
    t.skip(`${choice} is not installed on this test host`);
    return;
  }
  preferences.setPreferences({ terminalShell: choice });
  preferences.init(file);
  const nativePty = process.platform === "win32"
    ? require("../../windows-pty").createWindowsPty(path.join(desktopRoot, "windows-sandbox-runtime", "codex.exe"))
    : require("node-pty");
  let spawned;
  let settleExit;
  let acceptOutput;
  let rejectOutput;
  let output = "";
  const exited = new Promise(resolve => { settleExit = resolve; });
  const received = new Promise((resolve, reject) => { acceptOutput = resolve; rejectOutput = reject; });
  const marker = `MINICODE_PTY_REAL_${choice}_${Date.now()}`;
  const expected = choice === "powershell" ? `终端中文|${marker}` : `${marker}_EXECUTED`;
  const capture = { isDestroyed: () => false, webContents: { send(channel, value) {
    if (channel === "minicode:pty:data") {
      output += value.data;
      if (output.includes(expected)) acceptOutput();
    }
    if (channel === "minicode:pty:exit") settleExit(value);
  } } };
  manager.init({ pty: { spawn(shell, args, options) {
    spawned = { shell, args: Array.from(args) };
    return nativePty.spawn(shell, args, options);
  } }, sanitizedPtyEnv: () => ({ ...utils.sanitizedPtyEnv(),
    HOME: directory.replaceAll("\\", "/"), USERPROFILE: directory,
    APPDATA: path.join(directory, "appdata"), LOCALAPPDATA: path.join(directory, "local"),
    HISTFILE: path.join(directory, "shell-history"), XDG_CONFIG_HOME: path.join(directory, "config") }),
  assertTrustedPath: value => value, getWindowByInstanceId: () => capture });
  const owner = `real-shell-${choice}`;
  const window = `real-window-${choice}`;
  const session = manager.spawnSession(directory, owner, window);
  const timer = setTimeout(() => rejectOutput(new Error(`No actual ${choice} output: ${output.slice(-1000)}`)), 15000);
  try {
    assert.deepEqual(spawned, { shell: target.executable, args: Array.from(target.args) });
    assert.equal(preferences.getPreferences().terminalShell, choice);
    const command = choice === "powershell"
      ? `[Console]::WriteLine((-join [char[]](0x7EC8,0x7AEF,0x4E2D,0x6587)) + '|${marker}')\r`
      : choice === "cmd" ? `set MINICODE_PTY_QA_SUFFIX=EXECUTED\recho ${marker}_%MINICODE_PTY_QA_SUFFIX%\r`
        : `unset HISTFILE; printf '%s_%s\\n' '${marker}' 'EXECUTED'\r`;
    assert.equal(manager.writeToSession(session.session_id, command, owner, window), true);
    await received;
    assert.equal(manager.snapshotSession(session.session_id, 20000, owner, window).output.includes(expected), true);
    clearTimeout(timer);
    manager.writeToSession(session.session_id, "exit\r", owner, window);
    let exitTimer;
    let exit;
    try {
      exit = await Promise.race([exited, new Promise((_, reject) => { exitTimer = setTimeout(() => reject(new Error(`${choice} did not exit`)), 5000); })]);
    } finally {
      clearTimeout(exitTimer);
    }
    assert.equal(exit.exitCode, 0);
    assert.equal(manager.acknowledgeExitedSession(session.session_id, owner, window), true);
  } finally {
    clearTimeout(timer);
    const remaining = manager.snapshotSession(session.session_id, 100, owner, window);
    if (remaining) await manager.killSession(session.session_id, owner, window);
  }
}

test("actual PowerShell PTY uses the cold preference and emits Unicode without injected initialization", { skip: process.platform !== "win32" }, async (t) => {
  await realShellRoundtrip(t, "powershell");
});

test("actual Command Prompt PTY executes input from the cold selected setting", { skip: process.platform !== "win32" }, async (t) => {
  await realShellRoundtrip(t, "cmd");
});

test("actual Git Bash PTY executes Source login interactive command from the cold setting", { skip: process.platform !== "win32" }, async (t) => {
  await realShellRoundtrip(t, "gitBash");
});

test("high-throughput PTY output batches IPC chunks, preserves exact cursor continuity, bounds chunked scrollback, and flushes cleanly on exit", async (t) => {
  let onData;
  let onExit;
  let pausedCount = 0;
  let resumedCount = 0;
  const sent = [];
  manager.init({
    pty: {
      spawn: () => ({
        pid: 8842,
        process: "sh",
        write: () => {},
        resize: () => {},
        kill: () => { onExit?.({ exitCode: 0 }); },
        pause: () => { pausedCount += 1; },
        resume: () => { resumedCount += 1; },
        onData: (cb) => { onData = cb; },
        onExit: (cb) => { onExit = cb; },
      }),
    },
    sanitizedPtyEnv: () => ({}),
    assertTrustedPath: (cwd) => cwd,
    getWindowByInstanceId: () => ({
      isDestroyed: () => false,
      webContents: { send: (channel, payload) => sent.push({ channel, payload }) },
    }),
    outputBatchMs: 20,
    outputBatchFlushChars: 64 * 1024,
    immediateBurstChunks: 2,
  });

  const conversationId = "conv_perf12_batch";
  const spawned = manager.spawnSession(process.cwd(), conversationId, "perf-window");
  t.after(async () => {
    await manager.killSession(spawned.session_id, conversationId, "perf-window");
  });

  // Emit 300 rapid chunks (each 100 chars = 30,000 chars total)
  let expected = "";
  for (let i = 0; i < 300; i += 1) {
    const chunk = `L${String(i).padStart(4, "0")}:${"x".repeat(94)}`;
    expected += chunk;
    onData(chunk);
  }
  // Before the 20ms batch timer fires, only the 2 immediate burst chunks should have been sent (dramatic IPC reduction)
  const sentBeforeFlush = sent.filter(entry => entry.channel === "minicode:pty:data");
  assert.equal(sentBeforeFlush.length, 2);

  // Wait for 16-20ms batch flush
  await new Promise(resolve => setTimeout(resolve, 45));
  const dataEvents = sent.filter(entry => entry.channel === "minicode:pty:data").map(entry => entry.payload);
  assert.ok(dataEvents.length <= 5, `expected <= 5 batched IPC messages for 300 chunks, got ${dataEvents.length}`);
  let reassembled = "";
  let cursor = 0;
  for (const event of dataEvents) {
    assert.equal(event.startCursor, cursor);
    assert.equal(event.endCursor, cursor + event.data.length);
    cursor = event.endCursor;
    reassembled += event.data;
  }
  assert.equal(reassembled, expected);

  // Trigger high-water backpressure (> 256KB = 262,144 chars) and verify genuine async pause/drain/resume
  const huge = "Z".repeat(270_000) + "TAIL_MARKER";
  const countBeforeHuge = sent.filter(entry => entry.channel === "minicode:pty:data").length;
  onData(huge);
  // pause() must remain active synchronously rather than being immediately undone by a full sync flush
  assert.equal(pausedCount, 1);
  assert.equal(resumedCount, 0);
  assert.equal(sent.filter(entry => entry.channel === "minicode:pty:data").length, countBeforeHuge);

  // Wait for frame-capped (64KB/tick) async draining to bring pendingChars <= lowWater (64KB) and complete
  const drainDeadline = Date.now() + 2000;
  while (Date.now() < drainDeadline) {
    const currentData = sent.filter(entry => entry.channel === "minicode:pty:data").map(entry => entry.payload);
    const totalCursor = currentData.length ? currentData.at(-1).endCursor : 0;
    if (totalCursor >= expected.length + huge.length && resumedCount >= 1) break;
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  assert.equal(pausedCount, 1);
  assert.equal(resumedCount, 1);
  const allAfterHuge = sent.filter(entry => entry.channel === "minicode:pty:data").map(entry => entry.payload);
  const hugeFrames = allAfterHuge.slice(countBeforeHuge);
  assert.ok(hugeFrames.length >= 4, `expected multi-frame 64KB draining for 270KB payload, got ${hugeFrames.length}`);
  assert.ok(hugeFrames.every(frame => frame.data.length <= 64 * 1024), "every async frame must stay within 64KB cap");
  let fullCursor = 0;
  let fullStream = "";
  for (const frame of allAfterHuge) {
    assert.equal(frame.startCursor, fullCursor);
    assert.equal(frame.endCursor, fullCursor + frame.data.length);
    fullCursor = frame.endCursor;
    fullStream += frame.data;
  }
  assert.equal(fullStream, expected + huge);

  const snap = manager.snapshotSession(spawned.session_id, 200_000, conversationId, "perf-window");
  assert.equal(snap.output.length, 200_000);
  assert.equal(snap.output.endsWith("TAIL_MARKER"), true);
  assert.equal(snap.output_end_cursor, expected.length + huge.length);

  // Queued output emitted right before onExit must flush strictly BEFORE the exit banner and minicode:pty:exit
  onData("pre-exit-1");
  onData("pre-exit-2");
  onData("pre-exit-3");
  onExit({ exitCode: 0 });
  const exitIndex = sent.findIndex(entry => entry.channel === "minicode:pty:exit");
  assert.ok(exitIndex > 0);
  const allDataBeforeExit = sent.slice(0, exitIndex).filter(e => e.channel === "minicode:pty:data").map(e => e.payload.data).join("");
  assert.ok(allDataBeforeExit.includes("pre-exit-1pre-exit-2pre-exit-3\r\n[Process exited with code 0]\r\n"));
  assert.equal(manager.acknowledgeExitedSession(spawned.session_id, conversationId, "perf-window"), true);
});

test("restartSession accepts an optional cwd override, validates directory existence before replacing, and preserves 2-arg compatibility", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-pty-restart-cwd-"));
  const oldDir = path.join(root, "deleted-worktree");
  const restoredDir = path.join(root, "restored-worktree");
  const secondDir = path.join(root, "second-worktree");
  const notADir = path.join(root, "regular-file.txt");
  fs.mkdirSync(oldDir);
  fs.mkdirSync(restoredDir);
  fs.mkdirSync(secondDir);
  fs.writeFileSync(notADir, "file");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const spawnedCwds = [];
  manager.init({
    pty: {
      spawn: (_shell, _args, opts) => {
        spawnedCwds.push(opts.cwd);
        let onExitCb;
        return {
          pid: 0,
          process: "sh",
          write: () => {},
          resize: () => {},
          kill: () => { onExitCb?.({ exitCode: 0 }); },
          onData: () => {},
          onExit: (cb) => { onExitCb = cb; },
        };
      },
    },
    sanitizedPtyEnv: () => ({}),
    assertTrustedPath: (cwd) => {
      if (cwd.includes("untrusted")) throw new Error("Untrusted cwd");
      return cwd;
    },
    getWindowByInstanceId: () => ({ isDestroyed: () => false, webContents: { send() {} } }),
  });

  const conv = "conv_restart_override";
  const initial = manager.spawnSession(oldDir, conv, "win-restart");
  t.after(async () => {
    await manager.killConversation(conv, false, "win-restart");
  });

  // Simulate old worktree deleted on disk
  fs.rmSync(oldDir, { recursive: true, force: true });

  // Missing directory or file path rejects BEFORE killing the existing session
  await assert.rejects(
    () => manager.restartSession(initial.session_id, conv, "win-restart", { cwd: path.join(root, "missing-dir") }),
    /does not exist/,
  );
  await assert.rejects(
    () => manager.restartSession(initial.session_id, conv, "win-restart", notADir),
    /not a directory/,
  );
  await assert.rejects(
    () => manager.restartSession(initial.session_id, conv, "win-restart", { cwd: path.join(root, "untrusted") }),
    /Untrusted cwd/,
  );
  assert.deepEqual(
    manager.listSessions(conv, undefined, "win-restart").map(s => s.session_id),
    [initial.session_id],
  );

  // Valid { cwd } override switches to restored worktree
  const replaced = await manager.restartSession(initial.session_id, conv, "win-restart", { cwd: restoredDir });
  assert.notEqual(replaced.session_id, initial.session_id);
  assert.equal(replaced.cwd, restoredDir);

  // Valid string cwd override also works
  const replacedAgain = await manager.restartSession(replaced.session_id, conv, "win-restart", secondDir);
  assert.equal(replacedAgain.cwd, secondDir);

  // Legacy 2-arg call (no options) preserves current session cwd
  const kept = await manager.restartSession(replacedAgain.session_id, conv, "win-restart");
  assert.equal(kept.cwd, secondDir);
  assert.deepEqual(spawnedCwds, [oldDir, restoredDir, secondDir, secondDir]);

  // Preload + IPC wiring forwards optional 3rd restart parameter while preserving 2-arg invocation
  const preloadSrc = fs.readFileSync(path.join(desktopRoot, "preload.js"), "utf8");
  const ipcSrc = fs.readFileSync(path.join(desktopRoot, "ipc-handlers.js"), "utf8");
  assert.match(preloadSrc, /restart:\s*\(sessionId,\s*conversationId,\s*options\)\s*=>/);
  assert.match(ipcSrc, /ipcMain\.handle\("minicode:pty:restart",[\s\S]*?\(_event,\s*sessionId,\s*conversationId,\s*options\)\s*=>/);
});

test("PERF-12: ackOutput enforces renderer-driven backpressure with immediate low-water resume and auto-timeout safety fallback", async (t) => {
  let onData;
  let onExit;
  let pausedCount = 0;
  let resumedCount = 0;
  const sent = [];

  manager.init({
    pty: {
      spawn: () => ({
        pid: 0,
        process: "sh",
        write: () => true,
        resize: () => {},
        pause: () => { pausedCount += 1; },
        resume: () => { resumedCount += 1; },
        kill: () => { onExit?.({ exitCode: 0 }); },
        onData: (cb) => { onData = cb; },
        onExit: (cb) => { onExit = cb; },
      }),
    },
    assertTrustedPath: (target) => path.resolve(target),
    getWindowByInstanceId: () => ({
      isDestroyed: () => false,
      webContents: { send: (channel, payload) => sent.push({ channel, payload }) },
    }),
    outputBatchMs: 0,
    outputBatchFlushChars: 16 * 1024,
    backpressureHighWaterChars: 32 * 1024,
    backpressureLowWaterChars: 8 * 1024,
    backpressureAckTimeoutMs: 120,
    legacyAckTimeoutMs: 80,
  });

  const conv = "conv_perf12_ack";
  const win = "win_perf12_ack";
  const spawned = manager.spawnSession(process.cwd(), conv, win);
  t.after(async () => {
    await manager.killSession(spawned.session_id, conv, win);
  });

  // Activate explicit renderer ack flow and verify cross-owner rejection
  assert.equal(manager.ackOutput(spawned.session_id, 10, "wrong-conv", win).ok, false);
  assert.equal(manager.ackOutput(spawned.session_id, 10, conv, "wrong-win").ok, false);
  const initialAck = manager.ackOutput(spawned.session_id, 0, conv, win);
  assert.equal(initialAck.ok, true);
  assert.equal(initialAck.paused, false);

  // Send 40KB directly to renderer (exceeding 32KB high water even with pendingChars=0)
  onData("A".repeat(40 * 1024));
  assert.equal(pausedCount, 1, "unackedChars >= highWater must pause PTY");
  assert.equal(resumedCount, 0);

  // Partial ack (16KB) leaves 24KB unacked (> 8KB lowWater), so PTY stays paused
  const partial = manager.ackOutput(spawned.session_id, 16 * 1024, conv, win);
  assert.equal(partial.ok, true);
  assert.equal(partial.paused, true);
  assert.equal(partial.unackedChars, 24 * 1024);
  assert.equal(resumedCount, 0);

  // Cursor ack up to 36KB leaves 4KB unacked (<= 8KB lowWater), resuming immediately
  const resumed = manager.ackOutput(spawned.session_id, { endCursor: 36 * 1024 }, conv, win);
  assert.equal(resumed.ok, true);
  assert.equal(resumed.paused, false);
  assert.equal(resumed.unackedChars, 4 * 1024);
  assert.equal(resumedCount, 1);

  // Second burst without any ack must auto-resume after backpressureAckTimeoutMs (no deadlock)
  onData("B".repeat(40 * 1024));
  assert.equal(pausedCount, 2);
  assert.equal(resumedCount, 1);
  await new Promise((resolve) => setTimeout(resolve, 180));
  assert.equal(resumedCount, 2, "stalled renderer must auto-resume via safety timer without deadlocking");

  // Verify IPC + preload + security wiring
  const preloadSrc = fs.readFileSync(path.join(desktopRoot, "preload.js"), "utf8");
  const ipcSrc = fs.readFileSync(path.join(desktopRoot, "ipc-handlers.js"), "utf8");
  assert.match(preloadSrc, /ackOutput:\s*\(sessionId,\s*ack,\s*conversationId\)\s*=>\s*ipcRenderer\.invoke\("minicode:pty:ackOutput"/);
  assert.match(ipcSrc, /ipcMain\.handle\("minicode:pty:ackOutput"/);
});

test("TERMINAL-08: pty-manager honors explicit shellProfile override and preserves it across restartSession", async () => {
  const spawnedCalls = [];
  const resolvedOverrides = [];
  const managerBox = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "pty-manager.js"), "utf8"), {
    module: managerBox, process, console, setTimeout, clearTimeout,
    require(name) {
      if (name === "./preferences") {
        return {
          resolveTerminalShell(profileOverride) {
            resolvedOverrides.push(profileOverride ?? null);
            if (profileOverride === "bash") return { id: "bash", executable: "/bin/bash", args: ["-l"] };
            return { id: "zsh", executable: "/bin/zsh", args: ["-l"] };
          },
        };
      }
      return requireDesktop(name);
    },
  });
  const isolated = managerBox.exports;
  isolated.init({
    pty: {
      spawn(executable, args) {
        spawnedCalls.push({ executable, args });
        let exitCb = null;
        return {
          pid: 100 + spawnedCalls.length,
          process: path.basename(executable),
          write() {},
          resize() {},
          kill() { exitCb?.({ exitCode: 0, signal: 0 }); },
          onData() {},
          onExit(cb) { exitCb = cb; },
        };
      },
    },
    assertTrustedPath: v => v,
    sanitizedPtyEnv: () => ({}),
    getWindowByInstanceId: () => ({ isDestroyed: () => false, webContents: { send() {} } }),
  });

  const s1 = isolated.spawnSession(desktopRoot, "conv_shell_profile", "win_shell_profile", { shellProfile: "bash" });
  assert.equal(s1.shell_profile, "bash");
  assert.equal(spawnedCalls[0].executable, "/bin/bash");
  assert.deepEqual(spawnedCalls[0].args, ["-l"]);

  const restarted = await isolated.restartSession(s1.session_id, "conv_shell_profile", "win_shell_profile");
  assert.equal(restarted.shell_profile, "bash");
  assert.equal(spawnedCalls[1].executable, "/bin/bash");
  assert.deepEqual(resolvedOverrides, ["bash", "bash"]);

  // W10DW6-06: session.shell_profile records the actually resolved target.id (never a bogus unvalidated string)
  const s2 = isolated.spawnSession(desktopRoot, "conv_shell_profile", "win_shell_profile", { shellProfile: "default" });
  assert.equal(s2.shell_profile, "zsh", "shell_profile must record resolved target.id rather than raw alias");
});

test("DESK-005: worktree setup shell environment delta is injected into local PTYs and skipped for remote hosts", async (t) => {
  const utils = require("../../utils");
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-desk005-pty-"));
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
  const stateRoot = path.join(tempRoot, "state");
  const worktreeRoot = path.join(tempRoot, "worktree");
  const nestedCwd = path.join(worktreeRoot, "packages", "app");
  fs.mkdirSync(path.join(stateRoot, "data"), { recursive: true });
  fs.mkdirSync(nestedCwd, { recursive: true });
  const key = utils.canonicalEnvPathKey(worktreeRoot);
  fs.writeFileSync(
    path.join(stateRoot, "data", "local-environment-shell.json"),
    JSON.stringify({
      [key]: {
        set: { VIRTUAL_ENV: "/opt/wt-venv", PATH: "/opt/wt-venv/bin:/usr/bin", CUSTOM_WT_FLAG: "enabled" },
        exclude: ["STALE_OLD_FLAG"],
      },
    }),
    "utf8",
  );

  const spawnedEnvs = [];
  manager.init({
    pty: {
      spawn(_shell, _args, opts) {
        spawnedEnvs.push({ cwd: opts.cwd, env: { ...opts.env } });
        let exitCb = null;
        return {
          pid: 500 + spawnedEnvs.length,
          process: "zsh",
          write() {},
          resize() {},
          kill() { exitCb?.({ exitCode: 0, signal: 0 }); },
          onData() {},
          onExit(cb) { exitCb = cb; },
        };
      },
    },
    assertTrustedPath: v => v,
    sanitizedPtyEnv: (opts) => utils.sanitizedPtyEnv({
      ...opts,
      baseEnv: { PATH: "/usr/bin", STALE_OLD_FLAG: "old-value", KEEP_ME: "ok" },
    }),
    getWorktreeShellEnvironmentForCwd: (cwd) => utils.readWorktreeShellEnvironmentForCwd(cwd, { stateRoots: [stateRoot] }),
    getWindowByInstanceId: () => ({ isDestroyed: () => false, webContents: { send() {} } }),
  });

  const localSession = manager.spawnSession(nestedCwd, "conv-desk005-local", "win-desk005", { hostId: "local" });
  assert.equal(spawnedEnvs[0].env.VIRTUAL_ENV, "/opt/wt-venv");
  assert.equal(spawnedEnvs[0].env.PATH, "/opt/wt-venv/bin:/usr/bin");
  assert.equal(spawnedEnvs[0].env.CUSTOM_WT_FLAG, "enabled");
  assert.equal("STALE_OLD_FLAG" in spawnedEnvs[0].env, false);
  assert.equal(spawnedEnvs[0].env.KEEP_ME, "ok");

  // Restart preserves worktree env injection
  const restarted = await manager.restartSession(localSession.session_id, "conv-desk005-local", "win-desk005");
  assert.ok(restarted);
  assert.equal(spawnedEnvs[1].env.VIRTUAL_ENV, "/opt/wt-venv");
  assert.equal("STALE_OLD_FLAG" in spawnedEnvs[1].env, false);

  // Remote host does NOT receive local worktree shell env delta
  manager.spawnSession(nestedCwd, "conv-desk005-remote", "win-desk005", { hostId: "ssh-prod" });
  assert.equal("VIRTUAL_ENV" in spawnedEnvs[2].env, false);
  assert.equal(spawnedEnvs[2].env.PATH, "/usr/bin");
  assert.equal(spawnedEnvs[2].env.STALE_OLD_FLAG, "old-value");
  await manager.killConversation("conv-desk005-local", undefined, "win-desk005");
  await manager.killConversation("conv-desk005-remote", undefined, "win-desk005");
});
