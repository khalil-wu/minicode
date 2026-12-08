"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const security = require("./security");

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "minicode-vscode-ipc-")));
  const workspace = path.join(root, "workspace");
  const outside = path.join(root, "outside");
  fs.mkdirSync(workspace); fs.mkdirSync(outside);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  security.init({ initialRoots: [workspace] });
  const handlers = new Map(), calls = [];
  const moduleBox = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "ipc-handlers.js"), "utf8"), {
    module: moduleBox, process, console,
    require(name) {
      if (name === "electron") return { ipcMain: { on() {}, handle(channel, handler) { handlers.set(channel, handler); } } };
      return require(name);
    },
  });
  const mainFrame = { url: "file:///fixture.html" };
  const webContents = { mainFrame, getURL: () => mainFrame.url };
  const win = { webContents, isDestroyed: () => false };
  const event = { sender: webContents, senderFrame: mainFrame };
  const record = { windowOwnerId: "main-owned-window", windowInstanceId: "owned-instance", remoteHostId: null };
  const nativeState = { status: "ready", visible: true, workspaceRoot: workspace };
  const host = {
    show(owner, payload) { calls.push({ action: "show", owner, payload }); return { status: "ready", workspaceRoot: payload.workspaceRoot }; },
    hide(owner) { calls.push({ action: "hide", owner }); },
    resize(owner, bounds) { calls.push({ action: "resize", owner, bounds }); },
    getState(owner) { calls.push({ action: "getState", owner }); return nativeState; },
    openFile(owner, payload) { calls.push({ action: "openFile", owner, payload }); return nativeState; },
    setInputSurface(owner, surface) { calls.push({ action: "setInputSurface", owner, surface }); },
  };
  moduleBox.exports.init({ getWindowForSender: sender => sender === webContents ? win : null,
    getWindowRecord: () => record, vscodeWorkbenchHost: host, getRemoteDesktop: () => ({ invokes: () => false }) });
  moduleBox.exports.registerIpcHandlers();
  const invoke = (action, payload, sender = event) => handlers.get(`minicode:vscodeWorkbench:${action}`)(sender, payload);
  return { root, workspace, outside, win, event, record, nativeState, calls, invoke };
}

test("source workbench IPC uses admitted canonical workspace and main-process owner identity", async t => {
  const f = fixture(t), bounds = { x: 0, y: 40, width: 800, height: 600 };
  const alias = path.join(f.workspace, "alias");
  fs.symlinkSync(f.workspace, alias, "dir");
  const state = await f.invoke("show", { workspaceRoot: alias, bounds, windowKey: "renderer-forgery" });
  assert.equal(state.workspaceRoot, f.workspace);
  assert.equal(f.calls[0].owner, f.win);
  assert.equal(f.calls[0].payload.windowKey, "main-owned-window");
  assert.deepEqual({ ...f.calls[0].payload.bounds }, bounds);
  for (const action of ["hide", "resize", "getState"]) {
    assert.equal(f.invoke(action, bounds).status, "ready");
  }
  assert.ok(f.calls.every(call => call.owner === f.win));
});

test("the original empty window needs no workspace grant and retains main-owner and connected-host boundaries", async t => {
  const f = fixture(t), bounds = { x: 0, y: 40, width: 800, height: 600 };
  security.init({ initialRoots: [] });
  const state = await f.invoke("show", { workspaceRoot: "", bounds, windowKey: "renderer-forgery" });
  assert.equal(state.workspaceRoot, "");
  assert.equal(f.calls[0].payload.windowKey, "main-owned-window");
  assert.equal(f.calls[0].owner, f.win);
  for (const workspaceRoot of [undefined, null, " ", "."]) {
    await assert.rejects(f.invoke("show", { workspaceRoot, bounds }), /absolute directory/);
  }
  for (const foreign of [{ sender: f.event.sender, senderFrame: {} }, { sender: {}, senderFrame: f.event.senderFrame }]) {
    assert.throws(() => f.invoke("show", { workspaceRoot: "", bounds }, foreign), { code: "ERR_UNTRUSTED_IPC_SENDER" });
  }
  f.record.remoteHostId = "remote-host";
  await assert.rejects(f.invoke("show", { workspaceRoot: "", bounds }), /not prepared for this connected host/);
  assert.equal(f.calls.length, 1);
});

test("foreign frames and workspaces cannot start an original source server", async t => {
  const f = fixture(t), payload = { workspaceRoot: f.workspace, bounds: { x: 0, y: 0, width: 800, height: 600 } };
  for (const foreign of [{ sender: f.event.sender, senderFrame: {} }, { sender: {}, senderFrame: f.event.senderFrame }]) {
    for (const action of ["show", "hide", "resize", "getState", "setInputSurface", "openFile"]) {
      assert.throws(() => f.invoke(action, payload, foreign), { code: "ERR_UNTRUSTED_IPC_SENDER" });
    }
  }
  await assert.rejects(f.invoke("show", { ...payload, workspaceRoot: f.outside }), /outside the trusted workspace/);
  const symlink = path.join(f.workspace, "escape"); fs.symlinkSync(f.outside, symlink, "dir");
  await assert.rejects(f.invoke("show", { ...payload, workspaceRoot: symlink }), /outside the trusted workspace/);
  const file = path.join(f.workspace, "file.txt"); fs.writeFileSync(file, "fixture");
  await assert.rejects(f.invoke("show", { ...payload, workspaceRoot: file }), /must be a directory/);
  await assert.rejects(f.invoke("show", { ...payload, workspaceRoot: "." }), /must be an absolute directory/);
  f.record.remoteHostId = "remote-host";
  await assert.rejects(f.invoke("show", payload), /not prepared for this connected host/);
  assert.equal(f.calls.length, 0);
});

test("original file intents admit canonical files and only the narrow source editor options", async t => {
  const f = fixture(t), filename = path.join(f.workspace, " spaces.txt ");
  fs.writeFileSync(filename, "actual admitted file");
  const alias = path.join(f.workspace, "alias"); fs.symlinkSync(f.workspace, alias, "dir");
  await f.invoke("openFile", { workspaceRoot: alias, path: " spaces.txt ", line: 3, column: 2, endLine: 4, endColumn: 8,
    preview: false, preserveFocus: true, command: "renderer-forgery", options: { arbitrary: true } });
  const call = f.calls.find(item => item.action === "openFile");
  assert.equal(call.owner, f.win);
  assert.deepEqual({ ...call.payload }, { workspaceRoot: f.workspace, path: filename, line: 3, column: 2, endLine: 4, endColumn: 8, preview: false, preserveFocus: true });
  for (const [key, value] of [["line", 0], ["column", 1.5], ["endLine", -1], ["endColumn", "2"], ["preview", 1], ["preserveFocus", "true"]]) {
    await assert.rejects(f.invoke("openFile", { workspaceRoot: f.workspace, path: filename, [key]: value }), /selection|option/);
  }
  await assert.rejects(f.invoke("openFile", { workspaceRoot: f.workspace, path: f.outside }), /outside the trusted workspace/);
  const escape = path.join(f.workspace, "escape"); fs.symlinkSync(f.outside, escape, "dir");
  await assert.rejects(f.invoke("openFile", { workspaceRoot: f.workspace, path: escape }), /outside the trusted workspace/);
  await assert.rejects(f.invoke("openFile", { workspaceRoot: f.workspace, path: f.workspace }), /identify a file/);
  f.nativeState.visible = false;
  await assert.rejects(f.invoke("openFile", { workspaceRoot: f.workspace, path: filename }), /no longer belongs/);
  f.nativeState.visible = true; f.nativeState.workspaceRoot = "";
  await assert.rejects(f.invoke("openFile", { workspaceRoot: "", path: " spaces.txt " }), /absolute without a workspace/);
  await f.invoke("openFile", { workspaceRoot: "", path: filename });
  f.record.remoteHostId = "remote-host";
  await assert.rejects(f.invoke("openFile", { workspaceRoot: "", path: filename }), /not prepared for this connected host/);
  assert.equal(f.calls.filter(item => item.action === "openFile").length, 2);
});

test("input-surface admission updates only its main-process window owner with a supported surface", t => {
  const f = fixture(t);
  f.invoke("setInputSurface", "chat");
  f.invoke("setInputSurface", "workbench");
  assert.deepEqual(f.calls.filter(call => call.action === "setInputSurface"), [
    { action: "setInputSurface", owner: f.win, surface: "chat" },
    { action: "setInputSurface", owner: f.win, surface: "workbench" },
  ]);
  for (const surface of [undefined, null, "foreign", { surface: "chat" }]) {
    assert.throws(() => f.invoke("setInputSurface", surface), /input surface/i);
  }
  assert.equal(f.calls.filter(call => call.action === "setInputSurface").length, 2);
});

test("a cold source-workbench open restores only its existing approved workspace ledger entry", async t => {
  const f = fixture(t), ledger = path.join(f.root, "trusted-workspaces.json");
  fs.writeFileSync(ledger, JSON.stringify({ version: 1, roots: [f.workspace] }));
  security.init({ initialRoots: [], trustedRootsFile: ledger });
  const payload = { workspaceRoot: f.workspace, bounds: { x: 0, y: 40, width: 800, height: 600 } };
  const state = await f.invoke("show", payload);
  assert.equal(state.workspaceRoot, f.workspace);
  assert.equal(f.calls.length, 1);
  await assert.rejects(f.invoke("show", { ...payload, workspaceRoot: f.outside }), /outside the trusted workspace/);
  assert.deepEqual(JSON.parse(fs.readFileSync(ledger, "utf8")).roots, [f.workspace]);
});
