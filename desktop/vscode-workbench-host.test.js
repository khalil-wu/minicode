"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const net = require("node:net");
const { EventEmitter } = require("node:events");
const { spawn } = require("node:child_process");
const { createVSCodeWorkbenchHost } = require("./vscode-workbench-host");

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const bounds = { x: 12, y: 44, width: 900, height: 650 };

function draftAdmission(workspace) {
  return { ownerId: "stable-window", requestOwner: { session_id: "source-session", conversation_id: "source-task" }, candidates: [
    { path: path.join(workspace, "notes.txt"), legacyPath: "notes.txt", attemptId: "source-attempt", fingerprint: "a".repeat(64), allowFirstApply: true, receiptState: "reserved" },
  ] };
}

// This fixture is deliberately a real loopback process, not a substitute for
// source-workbench acceptance. It verifies the host's process/HTTP contract.
const serverFixture = `
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const args = process.argv.slice(2);
const arg = name => args[args.indexOf(name) + 1];
const data = arg('--server-data-dir');
const token = fs.readFileSync(arg('--connection-token-file'), 'utf8');
const config = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'fixture.json'), 'utf8'));
const descendant = spawn(process.execPath, ['-e', (config.ignoreDescendantTerm ? 'process.on("SIGTERM", () => {});' : '') + 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
fs.writeFileSync(path.join(data, 'fixture-record.json'), JSON.stringify({
  args, pid: process.pid, descendant: descendant.pid, env: {
    VSCODE_DEV: process.env.VSCODE_DEV, NODE_ENV: process.env.NODE_ENV,
    ELECTRON_RUN_AS_NODE: process.env.ELECTRON_RUN_AS_NODE, NODE_OPTIONS: process.env.NODE_OPTIONS,
  },
}));
const server = http.createServer((request, response) => {
  response.writeHead(new URL(request.url, 'http://127.0.0.1').searchParams.get('tkn') === token ? 200 : 403);
  response.end('fixture workbench');
});
server.on('error', error => { process.stderr.write(error.code); process.exit(1); });
setTimeout(() => server.listen(Number(arg('--port')), arg('--host'), () => {
  process.stdout.write('Web UI available at http://localhost:' + server.address().port + '?tkn=' + token + '\\n');
}), config.startupDelay || 0);
`;

async function setup(t, options = {}) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "minicode-source-host-")));
  const sourceRoot = path.join(root, "source");
  const stateRoot = path.join(root, "state");
  const workspaceA = path.join(root, "workspace-a");
  const workspaceB = path.join(root, "workspace-b");
  await Promise.all([fs.mkdir(path.join(sourceRoot, "out"), { recursive: true }),
    fs.mkdir(workspaceA), fs.mkdir(workspaceB)]);
  await fs.writeFile(path.join(sourceRoot, "out", "server-main.js"), serverFixture);
  await fs.writeFile(path.join(sourceRoot, "fixture.json"), JSON.stringify(options.fixture || {}));
  const views = [], processes = [], hosts = [], owners = [], logs = [];
  class WebContentsView {
    constructor(config) {
      this.config = config;
      this.visible = false;
      this.webContents = new EventEmitter();
      const contents = this.webContents;
      contents.session = { protocol: { handle() {}, unhandle() {} }, webRequest: { onBeforeRequest() {} } };
      this.webContents.destroyed = false;
      this.webContents.isDestroyed = () => contents.destroyed;
      this.webContents.setWindowOpenHandler = handler => { this.openHandler = handler; };
      this.webContents.loadURL = async url => {
        this.url = url;
        const response = await fetch(url);
        assert.equal(response.status, 200);
        await response.text();
        if (options.afterLoad) await options.afterLoad(this, processes);
      };
      this.scripts = [];
      this.webContents.executeJavaScript = async script => {
        this.scripts.push(script);
        return options.executeJavaScript?.(this, script);
      };
      this.webContents.close = () => contents.destroy();
      this.webContents.destroy = () => {
        contents.destroyed = true;
        if (options.releaseContentsOnDestroy) this.webContents = undefined;
        contents.emit("destroyed");
      };
      this.webContents.focus = () => { this.focused = true; this.focusCalls = (this.focusCalls || 0) + 1; contents.emit("focus"); };
      views.push(this);
    }
    setVisible(value) { this.visible = value; }
    setBounds(value) { this.bounds = value; }
  }
  const runtime = { sourceRoot, nodeExecutable: process.execPath };
  function newOwner() {
    const owner = new EventEmitter();
    owner.destroyed = false;
    owner.isDestroyed = () => owner.destroyed;
    owner.children = new Set();
    owner.contentView = { addChildView: view => owner.children.add(view), removeChildView: view => owner.children.delete(view) };
    owners.push(owner);
    return owner;
  }
  function newHost(overrides = {}) {
    const host = createVSCodeWorkbenchHost({ WebContentsView, getRuntime: () => runtime,
      getStateRoot: () => stateRoot, shutdownTimeoutMs: 35, startupTimeoutMs: 5000,
      log: message => logs.push(message), spawn: (...args) => {
        const child = spawn(...args); processes.push(child); return child;
      }, ...overrides });
    hosts.push(host);
    return host;
  }
  t.after(async () => {
    await Promise.all(hosts.flatMap(host => owners.map(owner => host.dispose(owner))));
    await fs.rm(root, { recursive: true, force: true });
  });
  const host = newHost(options.host);
  const owner = newOwner();
  const show = (workspaceRoot = workspaceA, extra = {}) => host.show(owner, { workspaceRoot, bounds, windowKey: "stable-window", ...extra });
  const recordFor = async child => {
    const args = child.spawnargs;
    return JSON.parse(await fs.readFile(path.join(args[args.indexOf("--server-data-dir") + 1], "fixture-record.json"), "utf8"));
  };
  return { root, runtime, stateRoot, workspaceA, workspaceB, host, owner, views, processes, logs, show, newHost, newOwner, recordFor };
}

test("migration boot contains only immutable admission metadata and an unattested source cannot start that consumer", async t => {
  const f = await setup(t), migration = draftAdmission(f.workspaceA);
  await assert.rejects(f.show(f.workspaceA, { migration, admissionCurrent: () => true }), /prepared Code OSS draft recovery/);
  assert.equal(f.processes.length, 0); assert.equal(f.views.length, 0);
});

test("a verified formal runtime uses the original built environment and the facade exported by the same workbench bundle", async t => {
  const f = await setup(t, { executeJavaScript: () => true });
  f.runtime.isBuilt = true;
  f.runtime.migrationReady = true;
  f.runtime.facadeModule = "out/vs/code/browser/workbench/workbench.js";
  await f.show(f.workspaceA, { migration: draftAdmission(f.workspaceA), admissionCurrent: () => true });
  const processRecord = await f.recordFor(f.processes[0]);
  assert.equal(processRecord.env.VSCODE_DEV, undefined);
  assert.equal(processRecord.env.NODE_ENV, "production");
  const liveScript = f.views[0].scripts.at(-1);
  assert.match(liveScript, /out\/vs\/code\/browser\/workbench\/workbench\.js/);
  assert.doesNotMatch(liveScript, /web\.factory\.js/);
  assert.match(liveScript, /_minicode\.activateLegacyDraftScope/);
  await f.host.openFile(f.owner, { workspaceRoot: f.workspaceA, path: path.join(f.workspaceA, "file.txt") });
  assert.match(f.views[0].scripts.at(-1), /out\/vs\/code\/browser\/workbench\/workbench\.js/);
  assert.match(f.views[0].scripts.at(-1), /_workbench\.open/);
});

test("draft body admission is single use and new candidates reuse the original source view, command facade and session", async t => {
  const calls = [];
  const f = await setup(t, { executeJavaScript(_view, script) {
    calls.push(script);
    if (script.includes('_minicode.restoreLegacyDraft')) return { status: "applied-backed-up", legacyRetained: true };
    return true;
  } });
  f.runtime.migrationReady = true;
  const migration = draftAdmission(f.workspaceA);
  const first = await f.show(f.workspaceA, { migration, admissionCurrent: () => true });
  const boot = JSON.parse(new URL(f.views[0].url).searchParams.get("payload")).minicodeLegacyDraftRecovery;
  assert.equal(boot.windowKey, "stable-window"); assert.equal(boot.epoch, first.migrationScope.epoch);
  assert.equal("snapshotJson" in boot.candidates[0], false);
  const request = { workspaceRoot: f.workspaceA, epoch: first.migrationScope.epoch, path: migration.candidates[0].path,
    attemptId: "source-attempt", fingerprint: "a".repeat(64), snapshotJson: '{"path":"notes.txt","content":"legacy fixture body"}' };
  assert.equal((await f.host.restoreLegacyDraft(f.owner, request)).status, "applied-backed-up");
  assert.equal((await f.host.restoreLegacyDraft(f.owner, request)).status, "retained");
  assert.equal(calls.filter(script => script.includes('_minicode.restoreLegacyDraft')).length, 1);
  assert.match(calls.find(script => script.includes('_minicode.restoreLegacyDraft')), /web\.factory\.js/);
  assert.equal(calls.find(script => script.includes('_minicode.restoreLegacyDraft')).includes("legacy fixture body"), true);
  const newer = { ...migration, candidates: [...migration.candidates.map(candidate => ({ ...candidate, allowFirstApply: false })),
    { path: path.join(f.workspaceA, "new.txt"), legacyPath: "new.txt", attemptId: "new-attempt", fingerprint: "b".repeat(64), allowFirstApply: true, receiptState: "reserved" }] };
  const updated = await f.host.updateMigrationScope(f.owner, { workspaceRoot: f.workspaceA, migration: newer, admissionCurrent: () => true });
  assert.equal(updated.migrationScope.epoch > first.migrationScope.epoch, true);
  assert.equal(f.views.length, 1); assert.equal(f.processes.length, 1); assert.equal(updated.serverPid, first.serverPid);
  await assert.rejects(f.host.restoreLegacyDraft(f.owner, request), /owner is no longer active/);
});

test("task invalidation during source startup reaches the original cancellation consumer before the hidden workbench is retained", async t => {
  const loading = deferred(), release = deferred();
  let current = true;
  const f = await setup(t, { afterLoad: async () => { loading.resolve(); await release.promise; }, executeJavaScript: () => true });
  f.runtime.migrationReady = true;
  const show = f.show(f.workspaceA, { migration: draftAdmission(f.workspaceA), admissionCurrent: () => current });
  const rejected = assert.rejects(show, /owner is no longer active/);
  await loading.promise;
  current = false;
  f.host.setMigrationOwner(f.owner, { sessionId: "source-session", activeConversationId: "new-task" });
  f.host.hide(f.owner);
  assert.equal(f.views[0].scripts.length, 0);
  release.resolve();
  await rejected;
  assert.equal(f.views[0].visible, false);
  assert.equal(f.views[0].scripts.length, 1);
  assert.match(f.views[0].scripts[0], /_minicode\.cancelLegacyDrafts/);
  assert.doesNotMatch(f.views[0].scripts[0], /_minicode\.activateLegacyDraftScope|_minicode\.restoreLegacyDraft/);
  assert.equal(f.processes.length, 1);
});

test("original task invalidation cancels the source epoch while old metadata events remain bound to their original attempt until ack", async t => {
  let current = true, sourceEvents = [], cancellations = 0, acknowledgements = 0;
  const f = await setup(t, { executeJavaScript(_view, script) {
    if (script.includes('_minicode.cancelLegacyDrafts')) { cancellations += 1; return true; }
    if (script.includes('_minicode.legacyDraftState')) return { events: sourceEvents };
    if (script.includes('_minicode.ackLegacyDraftEvents')) { acknowledgements += 1; return true; }
    return true;
  } });
  f.runtime.migrationReady = true;
  const migration = draftAdmission(f.workspaceA);
  const first = await f.show(f.workspaceA, { migration, admissionCurrent: () => current });
  const event = { id: "source-attempt:1", windowKey: "stable-window", workspaceRoot: f.workspaceA, epoch: first.migrationScope.epoch,
    path: migration.candidates[0].path, legacyPath: "notes.txt", attemptId: "source-attempt", fingerprint: "a".repeat(64), state: "owned", producer: "original-bulk-text-edit" };
  sourceEvents = [event];
  assert.deepEqual(await f.host.getMigrationState(f.owner), [event]); assert.equal(acknowledgements, 0);
  current = false; f.host.setMigrationOwner(f.owner, { sessionId: "source-session", activeConversationId: "new-task" });
  await delay(0); assert.equal(cancellations, 1);
  await assert.rejects(f.host.restoreLegacyDraft(f.owner, { workspaceRoot: f.workspaceA, epoch: first.migrationScope.epoch,
    path: event.path, attemptId: event.attemptId, fingerprint: event.fingerprint, snapshotJson: "old body" }), /owner is no longer active/);
  assert.equal(await f.host.ackMigrationEvents(f.owner, [event]), true); assert.equal(acknowledgements, 1);
  sourceEvents = [{ ...event, fingerprint: "c".repeat(64) }];
  await assert.rejects(f.host.getMigrationState(f.owner), /event identity changed/);
  assert.equal(await f.host.ackMigrationEvents(f.owner, sourceEvents), false);
});

function assertDead(pid) {
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
}

test("the original empty window omits default-folder, uses ew and retains its source session beside folder sessions", async t => {
  const f = await setup(t);
  const empty = await f.show("");
  assert.equal(empty.workspaceRoot, "");
  assert.equal(empty.status, "ready");
  const view = f.views[0], record = await f.recordFor(f.processes[0]);
  assert.equal(record.args.includes("--default-folder"), false);
  assert.equal(new URL(view.url).searchParams.get("ew"), "true");
  view.unsavedMarker = "retained original untitled working copy";
  await f.show(f.workspaceA);
  assert.equal(new URL(f.views[1].url).searchParams.has("ew"), false);
  assert.notEqual(view.config.webPreferences.partition, f.views[1].config.webPreferences.partition);
  const restored = await f.show("");
  assert.equal(restored.serverPid, empty.serverPid);
  assert.equal(restored.reused, true);
  assert.equal(view.unsavedMarker, "retained original untitled working copy");
  assert.equal(f.processes.length, 2);
  await assert.rejects(f.show(" "), /absolute directory/);
});

test("file intents use the original live embedder command with source URI and selection options", async t => {
  const f = await setup(t);
  const state = await f.show(), view = f.views[0], originalURL = view.url;
  const filename = path.join(f.workspaceA, "quoted ' and spaces.txt");
  f.host.setInputSurface(f.owner, "chat");
  const opened = await f.host.openFile(f.owner, { workspaceRoot: f.workspaceA, path: filename,
    line: 4, column: 2, endLine: 5, endColumn: 7, preview: false, preserveFocus: true });
  assert.equal(opened.serverPid, state.serverPid);
  assert.equal(view.url, originalURL);
  assert.equal(view.focusCalls, 1);
  assert.equal(f.host.getInputSurface(f.owner), "chat");
  assert.match(view.scripts[0], /browser\/web\.factory\.js/);
  assert.ok(view.scripts[0].includes("source.commands.executeCommand('_workbench.open'"));
  assert.ok(view.scripts[0].includes("scheme: 'vscode-remote', authority: config.remoteAuthority"));
  assert.ok(view.scripts[0].includes(JSON.stringify(filename)));
  assert.ok(view.scripts[0].includes(JSON.stringify({ pinned: true, preserveFocus: true,
    selection: { startLineNumber: 4, startColumn: 2, endLineNumber: 5, endColumn: 7 } })));
  await f.host.openFile(f.owner, { workspaceRoot: f.workspaceA, path: filename });
  assert.equal(f.host.getInputSurface(f.owner), "workbench");
  assert.equal(view.focusCalls, 2);
  await assert.rejects(f.host.openFile(f.owner, { workspaceRoot: f.workspaceB, path: filename }), /owner is no longer active/);
  f.host.hide(f.owner);
  await assert.rejects(f.host.openFile(f.owner, { workspaceRoot: f.workspaceA, path: filename }), /owner is no longer active/);
});

test("a late source file result cannot restore focus after its native owner is hidden", async t => {
  const gate = deferred();
  const f = await setup(t, { executeJavaScript: () => gate.promise });
  await f.show();
  const pending = f.host.openFile(f.owner, { workspaceRoot: f.workspaceA, path: path.join(f.workspaceA, "a.ts") });
  f.host.hide(f.owner);
  gate.resolve();
  await assert.rejects(pending, /owner is no longer active/);
  assert.equal(f.views[0].focusCalls, 1);
  assert.equal(f.views[0].visible, false);
});

test("source server is authenticated and reused across canonical workspace hide/switch without closing its view", async t => {
  const f = await setup(t);
  const state = await f.show();
  assert.equal(state.status, "ready");
  assert.equal(state.reused, false);
  assert.equal(state.visible, true);
  assert.deepEqual(Object.keys(state).sort(), ["reused", "serverPid", "status", "visible", "workspaceRoot"]);
  const first = f.views[0];
  const firstRecord = await f.recordFor(f.processes[0]);
  const args = firstRecord.args;
  const value = name => args[args.indexOf(name) + 1];
  assert.equal(value("--host"), "127.0.0.1");
  assert.ok(Number(value("--port")) > 0);
  assert.equal(value("--default-folder"), f.workspaceA);
  assert.equal(firstRecord.env.VSCODE_DEV, "1");
  assert.equal(firstRecord.env.NODE_ENV, "development");
  assert.equal(firstRecord.env.ELECTRON_RUN_AS_NODE, undefined);
  assert.equal(firstRecord.env.NODE_OPTIONS, undefined);
  const tokenFile = value("--connection-token-file");
  const token = await fs.readFile(tokenFile, "utf8");
  assert.match(token, /^[a-f0-9]{64}$/);
  if (process.platform !== "win32") assert.equal((await fs.stat(tokenFile)).mode & 0o777, 0o600);
  assert.equal(new URL(first.url).searchParams.get("tkn"), token);
  assert.equal(first.config.webPreferences.nodeIntegration, false);
  assert.equal(first.config.webPreferences.sandbox, true);
  first.unsavedMarker = "keep the live editor";
  f.host.hide(f.owner);
  assert.equal(first.visible, false);
  assert.equal(first.webContents.isDestroyed(), false);
  const alias = path.join(f.root, "workspace-alias");
  await fs.symlink(f.workspaceA, alias, "dir");
  assert.equal((await f.show(alias)).reused, true);
  assert.equal(f.views.length, 1);
  await f.show(f.workspaceB);
  assert.equal(first.visible, false);
  assert.equal(f.views[1].visible, true);
  assert.notEqual(first.config.webPreferences.partition, f.views[1].config.webPreferences.partition);
  const secondRecord = await f.recordFor(f.processes[1]);
  const secondValue = name => secondRecord.args[secondRecord.args.indexOf(name) + 1];
  assert.equal(value("--extensions-dir"), secondValue("--extensions-dir"));
  assert.notEqual(value("--server-data-dir"), secondValue("--server-data-dir"));
  await f.show(f.workspaceA);
  assert.equal(f.views.length, 2);
  assert.equal(first.unsavedMarker, "keep the live editor");
  f.host.resize(f.owner, { x: 1.3, y: -2, width: 0, height: 100 });
  assert.deepEqual(first.bounds, { x: 1, y: 0, width: 0, height: 100 });
  assert.equal(first.visible, false);
  assert.ok(!JSON.stringify({ state, logs: f.logs }).includes(token));
  await f.host.dispose(f.owner);
  assert.equal(f.owner.children.size, 0);
  for (const record of [firstRecord, secondRecord]) {
    assertDead(record.pid);
    if (process.platform !== "win32") assertDead(record.descendant);
  }
  assert.equal(await fs.readFile(tokenFile, "utf8"), token, "recovery directory is retained");
});

test("a late start after hide cannot show; competing starts only present the latest workspace and latest bounds", async t => {
  const firstGate = deferred(), secondGate = deferred();
  let calls = 0;
  const f = await setup(t);
  const host = f.newHost({ getRuntime: async () => { await (++calls === 1 ? firstGate.promise : secondGate.promise); return f.runtime; } });
  const show = workspaceRoot => host.show(f.owner, { workspaceRoot, bounds, windowKey: "racing-window" });
  const one = show(f.workspaceA);
  while (calls < 1) await delay(1);
  host.hide(f.owner);
  firstGate.resolve();
  assert.equal((await one).visible, false);
  const two = show(f.workspaceB);
  while (calls < 2) await delay(1);
  host.resize(f.owner, { ...bounds, width: 451 });
  const three = show(f.workspaceA);
  assert.equal((await three).visible, true);
  secondGate.resolve();
  assert.equal((await two).visible, false);
  assert.equal(host.getState(f.owner).workspaceRoot, f.workspaceA);
  assert.equal(f.views.filter(view => view.visible).length, 1);
  host.hide(f.owner);
  assert.equal(f.views.filter(view => view.visible).length, 0);
});

test("owner close interrupts preparation without waiting for an unresolved runtime or spawning a server", async t => {
  const entered = deferred(), runtime = deferred();
  const f = await setup(t, { host: { getRuntime: () => { entered.resolve(); return runtime.promise; } } });
  const pending = f.show();
  const rejected = assert.rejects(pending, /owner has closed/);
  await entered.promise;
  f.owner.destroyed = true;
  f.owner.emit("closed");
  await rejected;
  await f.host.dispose(f.owner);
  runtime.resolve(f.runtime);
  await delay(10);
  assert.equal(f.processes.length, 0);
  assert.equal(f.views.length, 0);
});

test("owner cleanup retains the destroyed event owner after Electron releases the child view's webContents", async t => {
  const f = await setup(t, { releaseContentsOnDestroy: true });
  await f.show();
  const contents = f.host.getActiveWebContents(f.owner);
  const record = await f.recordFor(f.processes[0]);
  await f.host.disposeAll();
  assert.equal(f.views[0].webContents, undefined);
  assert.equal(contents.isDestroyed(), true);
  assert.equal(f.host.getActiveWebContents(f.owner), null);
  assertDead(record.pid);
  if (process.platform !== "win32") assertDead(record.descendant);
});

test("resizing and restoring a mode menu preserve the chat input owner until the source workbench is actually focused", async t => {
  const f = await setup(t);
  await f.show();
  const view = f.views[0], contents = f.host.getActiveWebContents(f.owner);
  assert.equal(view.focusCalls, 1);
  f.host.setInputSurface(f.owner, "chat");
  f.host.resize(f.owner, { ...bounds, width: 700 });
  assert.equal(view.focusCalls, 1);
  f.host.hide(f.owner);
  await f.show();
  assert.equal(view.focusCalls, 1);
  assert.equal(f.host.getInputSurface(f.owner), "chat");
  contents.emit("focus");
  assert.equal(f.host.getInputSurface(f.owner), "workbench");
  f.host.hide(f.owner);
  await f.show();
  assert.equal(view.focusCalls, 2);
});

test("a chat focus recorded during source startup is retained when the prepared workbench becomes visible", async t => {
  const f = await setup(t);
  f.host.setInputSurface(f.owner, "chat");
  await f.show();
  assert.equal(f.views[0].focusCalls, undefined);
  assert.equal(f.host.getInputSurface(f.owner), "chat");
  assert.throws(() => f.host.setInputSurface(f.owner, "foreign"), /input surface/);
});

test("disposeAll awaits owners already removed by a window close and drains every source process group", async t => {
  const f = await setup(t);
  await f.show();
  const otherOwner = f.newOwner();
  await f.host.show(otherOwner, { workspaceRoot: f.workspaceB, bounds, windowKey: "other-window" });
  const records = await Promise.all(f.processes.map(f.recordFor));
  f.owner.destroyed = true;
  f.owner.emit("closed");
  await f.host.disposeAll();
  assert.equal(f.owner.children.size, 0);
  assert.equal(otherOwner.children.size, 0);
  assert.equal(f.host.getState(f.owner).status, "idle");
  assert.equal(f.host.getState(otherOwner).status, "idle");
  for (const record of records) {
    assertDead(record.pid);
    if (process.platform !== "win32") assertDead(record.descendant);
  }
  await f.host.disposeAll();
});

test("owner cleanup terminates a surviving extension child after its server leader exits", { skip: process.platform === "win32" }, async t => {
  const f = await setup(t, { fixture: { ignoreDescendantTerm: true } });
  await f.show();
  const child = f.processes[0], record = await f.recordFor(child);
  // Let the descendant install its handler before terminating the leader.
  await delay(100);
  const exited = new Promise(resolve => child.once("exit", resolve));
  child.kill("SIGTERM");
  await exited;
  await f.host.disposeAll();
  assertDead(record.pid);
  assertDead(record.descendant);
  assert.equal(f.views[0].webContents.isDestroyed(), true);
});

test("restart retains the remote authority and browser partition; occupied saved port is an explicit recoverable error", async t => {
  const f = await setup(t);
  await f.show();
  const originalURL = new URL(f.views[0].url);
  const originalPartition = f.views[0].config.webPreferences.partition;
  await f.host.dispose(f.owner);
  const blocker = net.createServer();
  await new Promise((resolve, reject) => { blocker.once("error", reject); blocker.listen(Number(originalURL.port), "127.0.0.1", resolve); });
  t.after(() => new Promise(resolve => blocker.close(resolve)));
  const next = f.newHost(), owner = f.newOwner();
  const request = { workspaceRoot: f.workspaceA, windowKey: "stable-window", bounds };
  await assert.rejects(next.show(owner, request), /saved port is occupied/);
  assert.equal(f.processes.length, 1);
  await new Promise(resolve => blocker.close(resolve));
  await next.show(owner, request);
  assert.equal(new URL(f.views[1].url).origin, originalURL.origin);
  assert.equal(f.views[1].config.webPreferences.partition, originalPartition);
  assert.notEqual(new URL(f.views[1].url).search, originalURL.search, "connection credentials rotate while authority remains stable");
});

test("server exit during page load never becomes ready and removes its child view", async t => {
  const f = await setup(t, { afterLoad: async (_view, processes) => {
    const child = processes[0];
    await new Promise(resolve => { child.once("exit", resolve); child.kill("SIGTERM"); });
  } });
  await assert.rejects(f.show(), /server exited while loading/);
  assert.equal(f.host.getState(f.owner).status, "failed");
  assert.equal(f.owner.children.size, 0);
  assert.equal(f.views[0].webContents.isDestroyed(), true);
});

test("startup timeout terminates the complete process group and returns a stable error", async t => {
  const f = await setup(t, { fixture: { startupDelay: 2000 }, host: { startupTimeoutMs: 500 } });
  await assert.rejects(f.show(), /server startup timed out/);
  const record = await f.recordFor(f.processes[0]);
  assertDead(record.pid);
  if (process.platform !== "win32") assertDead(record.descendant);
  assert.equal(f.views.length, 0);
});

test("an invalid saved authority fails without silently replacing recovery identity", async t => {
  const f = await setup(t);
  await f.show();
  const args = f.processes[0].spawnargs;
  const portFile = path.join(args[args.indexOf("--server-data-dir") + 1], "server-port");
  await f.host.dispose(f.owner);
  await fs.writeFile(portFile, "0");
  const host = f.newHost(), owner = f.newOwner();
  await assert.rejects(host.show(owner, { workspaceRoot: f.workspaceA, windowKey: "stable-window", bounds }), /saved port is invalid/);
  assert.equal(await fs.readFile(portFile, "utf8"), "0");
  assert.equal(f.processes.length, 1);
});
