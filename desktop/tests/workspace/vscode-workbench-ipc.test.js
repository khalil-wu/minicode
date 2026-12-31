"use strict";
const { desktopRoot, requireDesktop } = require("../support/desktop");

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const crypto = require("node:crypto");
const security = require("../../security");

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "minicode-vscode-ipc-")));
  const workspace = path.join(root, "workspace");
  const outside = path.join(root, "outside");
  fs.mkdirSync(workspace); fs.mkdirSync(outside);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  security.init({ initialRoots: [workspace] });
  const handlers = new Map(), calls = [], dialog = {};
  const moduleBox = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "ipc-handlers.js"), "utf8"), {
    module: moduleBox, process, console,
    require(name) {
      if (name === "electron") return { dialog, ipcMain: { on() {}, handle(channel, handler) { handlers.set(channel, handler); } } };
      return requireDesktop(name);
    },
  });
  const mainFrame = { url: "file:///fixture.html" };
  const webContents = { mainFrame, getURL: () => mainFrame.url };
  const win = { webContents, isDestroyed: () => false };
  const event = { sender: webContents, senderFrame: mainFrame };
  const record = { windowOwnerId: "main-owned-window", windowInstanceId: "owned-instance", remoteHostId: null };
  const nativeState = { status: "ready", visible: true, workspaceRoot: workspace };
  const menuState = { sessionId: "owned-session", activeConversationId: "owned-conversation", workspaceRoot: workspace, newProjectEnabled: true };
  const host = {
    show(owner, payload) {
      calls.push({ action: "show", owner, payload });
      if (payload.migration) nativeState.migrationScope = { version: 1, windowKey: record.windowOwnerId, workspaceRoot: payload.workspaceRoot,
        epoch: 1, requestOwner: payload.migration.requestOwner, candidates: payload.migration.candidates };
      return { status: "ready", workspaceRoot: payload.workspaceRoot };
    },
    hide(owner) { calls.push({ action: "hide", owner }); },
    resize(owner, bounds) { calls.push({ action: "resize", owner, bounds }); },
    getState(owner) { calls.push({ action: "getState", owner }); return nativeState; },
    openFile(owner, payload) { calls.push({ action: "openFile", owner, payload }); return nativeState; },
    setInputSurface(owner, surface) { calls.push({ action: "setInputSurface", owner, surface }); },
    setShellState(owner, state) { calls.push({ action: "setShellState", owner, state }); return nativeState; },
    updateMigrationScope(owner, payload) { calls.push({ action: "updateMigrationScope", owner, payload }); return nativeState; },
    restoreLegacyDraft(owner, payload) { calls.push({ action: "restoreLegacyDraft", owner, payload }); return { status: "applied-backed-up", legacyRetained: true }; },
    ackMigrationEvents(owner, events) { calls.push({ action: "ackMigrationEvents", owner, events }); return true; },
    claimWorkspaceFolderRequest(owner, requestId) { calls.push({ action: "claimWorkspaceFolderRequest", owner, requestId }); return { requestId }; },
    finishWorkspaceFolderRequest(owner, requestId) { calls.push({ action: "finishWorkspaceFolderRequest", owner, requestId }); return true; },
  };
  moduleBox.exports.init({ getWindowForSender: sender => sender === webContents ? win : null,
    getWindowRecord: () => record, getWindowMenuState: () => menuState, vscodeWorkbenchHost: host, getRemoteDesktop: () => ({ invokes: () => false }) });
  moduleBox.exports.registerIpcHandlers();
  const invoke = (action, payload, sender = event) => handlers.get(`minicode:vscodeWorkbench:${action}`)(sender, payload);
  const pick = (options, sender = event) => handlers.get("minicode:workspace:pickDirectory")(sender, options);
  const trust = (target, options) => handlers.get("minicode:workspace:trust")(event, target, options);
  const sources = (method, value, sender = event) => handlers.get("minicode:projectSources:" + method)(sender, value);
  return { root, workspace, outside, win, event, record, nativeState, menuState, calls, invoke, host, dialog, pick, trust, sources };
}

function folderPickerFixture(t) {
  const f = fixture(t), ledger = path.join(f.root, "trusted-workspaces.json");
  fs.writeFileSync(ledger, JSON.stringify({ version: 1, roots: [f.workspace] }));
  security.init({ initialRoots: [f.workspace], trustedRootsFile: ledger });
  const request = { requestId: "folder-1", workspaceRoot: f.outside, windowKey: f.record.windowOwnerId };
  f.host.getWorkspaceFolderSelectionOwner = (win, id) => win === f.win && request.requestId === id ? request : null;
  f.nativeState.presentationId = "original";
  const options = { requestId: request.requestId, workspaceRoot: request.workspaceRoot };
  let resolve;
  const opened = [];
  f.dialog.showOpenDialog = (win, config) => new Promise(done => {
    opened.push({ win, config }); resolve = done;
    setImmediate(() => done({ canceled: true, filePaths: [] }));
  });
  const close = (...filePaths) => resolve({ canceled: !filePaths.length, filePaths });
  const roots = () => JSON.parse(fs.readFileSync(ledger, "utf8")).roots;
  return { ...f, options, opened, close, roots };
}

test("Code folder selection binds one native confirmation to the active window and path without changing ordinary trust", async t => {
  const f = folderPickerFixture(t);
  assert.equal(await f.trust(f.outside), "");
  assert.equal(f.opened.length, 0);
  for (const options of [{}, null, { ...f.options, workspaceRoot: f.root }, { ...f.options, requestId: "expired" }]) {
    assert.equal(await f.pick(options), "");
  }
  assert.throws(() => f.pick(f.options, { ...f.event, senderFrame: {} }), { code: "ERR_UNTRUSTED_IPC_SENDER" });
  assert.equal(f.opened.length, 0);
  const pending = f.pick(f.options);
  assert.equal(f.opened[0].win, f.win);
  assert.equal(f.opened[0].config.defaultPath, f.outside);
  assert.deepEqual([...f.opened[0].config.properties], ["openDirectory"]);
  assert.deepEqual(f.roots(), [f.workspace]);
  assert.equal(await f.pick(f.options), "");
  f.close(f.outside);
  assert.equal(await pending, f.outside);
  assert.deepEqual(f.roots(), [f.outside, f.workspace].sort());
  assert.equal(await f.trust(f.outside), f.outside);
  assert.equal(f.opened.length, 1);
});

test("Code folder selection rejects cancellation, a changed directory, an expired request and a replaced frame before writing trust", async t => {
  for (const change of ["cancel", "different", "expired", "frame", "closed", "moved"]) {
    const f = folderPickerFixture(t);
    const pending = f.pick(f.options);
    assert.equal(f.opened.length, 1);
    if (change === "expired") f.host.getWorkspaceFolderSelectionOwner = () => null;
    if (change === "frame") f.win.webContents.mainFrame = {};
    if (change === "closed") f.win.isDestroyed = () => true;
    if (change === "moved") {
      fs.rmdirSync(f.outside);
      fs.symlinkSync(f.root, f.outside, "dir");
    }
    if (change === "cancel") f.close();
    else f.close(change === "different" ? f.root : f.outside);
    assert.equal(await pending, change === "cancel" ? null : "", change);
    assert.deepEqual(f.roots(), [f.workspace], change);
    assert.equal(security.isWithinTrustedWorkspace(f.root), false, change);
  }
});

test("Code folder selection on first open belongs to the new window's own live projectless draft, even during startup", async t => {
  for (const change of ["session", "draft", "task", "pending", "presentation", "owner", "ok"]) {
    const f = folderPickerFixture(t), draft = { session_id: f.menuState.sessionId, draft_id: "first-draft" };
    Object.assign(f.menuState, { workspaceRoot: "", activeConversationId: null, activeConversationDraftId: draft.draft_id });
    Object.assign(f.nativeState, { workspaceRoot: "", presentationId: "initial", visible: false, status: "starting" });
    f.record.initialSavedWorkspace = { root: f.outside, file: null, draft };
    await f.invoke("show", { workspaceRoot: "", bounds: { x: 0, y: 40, width: 800, height: 600 } });
    const scope = f.calls.at(-1).payload.folderNavigation;
    f.host.getWorkspaceFolderSelectionOwner = (win, id) => win === f.win && id === undefined && scope.isCurrent() ? scope.draftOwner : null;
    const options = { initialDraft: { ...draft }, workspaceRoot: f.outside };
    assert.equal(await f.pick({ ...options, initialDraft: { ...draft, draft_id: "other" } }), "");
    const pending = f.pick(options);
    assert.equal(f.opened.length, 1);
    f.nativeState.status = "ready";
    if (change === "session") f.menuState.sessionId = "other";
    if (change === "draft") f.menuState.activeConversationDraftId = "other";
    if (change === "task") f.menuState.activeConversationId = "other";
    if (change === "pending") f.menuState.newProjectEnabled = false;
    if (change === "presentation") f.nativeState.presentationId = "other";
    if (change === "owner") f.record.initialSavedWorkspace = { ...f.record.initialSavedWorkspace };
    f.close(f.outside);
    assert.equal(await pending, change === "ok" ? f.outside : "", change);
    assert.deepEqual(f.roots(), change === "ok" ? [f.outside, f.workspace].sort() : [f.workspace], change);
  }
});

test("an ordinary project picker returns its selection without granting trust until ProjectFolderConsentDialog confirms", async t => {
  const f = folderPickerFixture(t);
  const pending = f.pick();
  assert.equal(f.opened[0].config.defaultPath, undefined);
  assert.equal(f.opened[0].config.title, "新建或选择项目文件夹");
  assert.equal(f.opened[0].config.buttonLabel, "选择项目");
  f.close(f.outside);
  assert.equal(await pending, f.outside);
  // Codex picks a folder first and asks in ProjectFolderConsentDialog; the
  // native selection alone never writes the workspace trust ledger.
  assert.deepEqual(f.roots(), [f.workspace]);
  assert.equal(await f.trust(f.outside), "");
  assert.deepEqual(f.roots(), [f.workspace]);
  assert.equal(await f.trust(f.outside, { consent: true }), f.outside);
  assert.deepEqual(f.roots(), [f.outside, f.workspace].sort());
});

test("state IPC rereads the current source after the shell drain crosses a presentation change", async t => {
  const f = fixture(t);
  let finish, entered;
  const waiting = new Promise(resolve => { entered = resolve; });
  const identity = { workspaceRoot: f.workspace, serverPid: 42, presentationId: "first", status: "ready", visible: true };
  Object.assign(f.nativeState, identity, { chrome: { height: 35, theme: { type: "light", colors: {} } } });
  f.host.getState = () => ({ ...f.nativeState });
  f.host.getMigrationState = async () => [{ owner: "independent migration receipt" }];
  f.host.getShellState = () => new Promise(resolve => { finish = resolve; entered(); });
  const pending = f.invoke("getState");
  await waiting;
  const current = { ...identity, presentationId: "successor", chrome: { height: 35, theme: { type: "dark", colors: {} } } };
  Object.assign(f.nativeState, current);
  finish({ chrome: { height: 47, theme: { type: "light", colors: {} } }, shellActions: [{ kind: "toggle-chat", presentationId: "first" }] });
  const result = await pending;
  assert.deepEqual(result.chrome, current.chrome);
  assert.equal(result.presentationId, "successor");
  assert.equal(result.shellActions, undefined);
  assert.deepEqual(result.migrationEvents, [{ owner: "independent migration receipt" }]);
});

function migrationFixture(f) {
  const filename = path.join(f.workspace, "notes.txt"), snapshot = { id: "original-id", path: "notes.txt", content: "unsaved legacy\n",
    original: "disk baseline\n", loading: false, encoding: "utf8", lastActivated: 42 };
  fs.writeFileSync(filename, snapshot.original);
  const snapshotJson = JSON.stringify(snapshot), fingerprint = crypto.createHash("sha256").update(snapshotJson).digest("hex");
  const requestOwner = { session_id: f.menuState.sessionId, conversation_id: f.menuState.activeConversationId };
  const migration = { ownerId: f.record.windowOwnerId, requestOwner, candidates: [{ path: snapshot.path, legacyPath: snapshot.path,
    fingerprint, attemptId: "original-attempt", allowFirstApply: true, receiptState: "reserved" }] };
  return { filename, snapshot, snapshotJson, fingerprint, requestOwner, migration,
    show: { workspaceRoot: f.workspace, bounds: { x: 0, y: 40, width: 800, height: 600 }, migration },
    restore: { workspaceRoot: f.workspace, epoch: 1, path: filename, attemptId: "original-attempt", fingerprint, snapshotJson,
      ownerId: f.record.windowOwnerId, requestOwner } };
}

test("draft admission uses the original main task owner and canonical file while stripping body fields from boot metadata", async t => {
  const f = fixture(t), m = migrationFixture(f);
  m.migration.candidates[0].content = "must not enter URL"; m.migration.requestOwner.unrelatedBody = "must not enter owner metadata";
  await f.invoke("show", m.show);
  const admitted = f.calls[0].payload.migration;
  assert.equal(admitted.candidates[0].path, m.filename); assert.equal(admitted.candidates[0].legacyPath, "notes.txt");
  assert.equal("content" in admitted.candidates[0], false); assert.equal("unrelatedBody" in admitted.requestOwner, false);
  assert.equal(f.calls[0].payload.admissionCurrent(), true);
  await f.invoke("restoreLegacyDraft", m.restore);
  const body = f.calls.find(call => call.action === "restoreLegacyDraft").payload;
  assert.equal(body.snapshotJson, m.snapshotJson); assert.equal(body.fingerprint, m.fingerprint);
  assert.equal(fs.readFileSync(m.filename, "utf8"), m.snapshot.original);
  f.menuState.activeConversationId = "new-conversation";
  assert.equal(f.calls[0].payload.admissionCurrent(), false);
  await assert.rejects(f.invoke("restoreLegacyDraft", m.restore), /task owner/);
});

test("full snapshot metadata, source epoch, window identity and symlink changes cannot bypass the draft consumer", async t => {
  const f = fixture(t), m = migrationFixture(f);
  await f.invoke("show", m.show);
  const modified = JSON.stringify({ ...m.snapshot, lastActivated: 43 });
  await assert.rejects(f.invoke("restoreLegacyDraft", { ...m.restore, snapshotJson: modified }), /immutable snapshot/);
  await assert.rejects(f.invoke("restoreLegacyDraft", { ...m.restore, epoch: 2 }), /task owner/);
  await assert.rejects(f.invoke("restoreLegacyDraft", { ...m.restore, ownerId: "foreign-window" }), /task owner/);
  await assert.rejects(f.invoke("show", { ...m.show, migration: { ...m.migration, ownerId: "foreign-window" } }), /task owner/);
  fs.unlinkSync(m.filename); const outside = path.join(f.outside, "notes.txt"); fs.writeFileSync(outside, m.snapshot.original); fs.symlinkSync(outside, m.filename);
  await assert.rejects(f.invoke("restoreLegacyDraft", m.restore), /outside the trusted workspace/);
  assert.equal(f.calls.filter(call => call.action === "restoreLegacyDraft").length, 0);
});

test("migration metadata rejects duplicate canonical candidates and files from another admitted workspace", async t => {
  const f = fixture(t), m = migrationFixture(f);
  await assert.rejects(f.invoke("show", { ...m.show, migration: { ...m.migration, candidates: [...m.migration.candidates, ...m.migration.candidates] } }), /one file/);
  f.menuState.workspaceRoot = f.outside;
  await assert.rejects(f.invoke("show", m.show), /task owner/);
  assert.equal(f.calls.length, 0);
});

test("the original pending-switch menu producer invalidates both source admission and old-body delivery", async t => {
  const f = fixture(t), m = migrationFixture(f);
  await f.invoke("show", m.show);
  f.menuState.newProjectEnabled = false;
  await assert.rejects(f.invoke("show", m.show), /task owner/);
  await assert.rejects(f.invoke("restoreLegacyDraft", m.restore), /task owner/);
  assert.equal(f.calls.some(call => call.action === "restoreLegacyDraft"), false);
});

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

test("empty source navigation retains its current task without admitting a target folder or a legacy draft", async t => {
  const f = fixture(t);
  f.menuState.workspaceRoot = "";
  security.init({ initialRoots: [] });
  await f.invoke("show", { workspaceRoot: "", bounds: { x: 0, y: 40, width: 800, height: 600 } });
  const navigation = f.calls[0].payload.folderNavigation;
  assert.equal(navigation.ownerId, f.record.windowOwnerId);
  assert.deepEqual({ ...navigation.requestOwner }, { session_id: "owned-session", conversation_id: "owned-conversation" });
  assert.equal(navigation.isCurrent(), true);
  assert.equal(f.calls[0].payload.migration, undefined);
  await assert.rejects(f.invoke("show", { workspaceRoot: f.workspace }), /outside the trusted workspace/);
  for (const [key, value] of [["sessionId", "foreign-session"], ["activeConversationId", "foreign-task"],
    ["workspaceRoot", f.workspace], ["newProjectEnabled", false]]) {
    const before = f.menuState[key];
    f.menuState[key] = value; assert.equal(navigation.isCurrent(), false);
    f.menuState[key] = before; assert.equal(navigation.isCurrent(), true);
  }
});

test("first empty-source folder navigation is scoped to the connected composer draft without granting workspace access", async t => {
  const f = fixture(t);
  Object.assign(f.menuState, { workspaceRoot: "", activeConversationId: null, activeConversationDraftId: "owned-draft" });
  security.init({ initialRoots: [] });
  await f.invoke("show", { workspaceRoot: "", bounds: { x: 0, y: 40, width: 800, height: 600 } });
  const navigation = f.calls[0].payload.folderNavigation;
  assert.deepEqual({ ...navigation.draftOwner }, { session_id: "owned-session", draft_id: "owned-draft" });
  assert.equal(navigation.requestOwner, undefined);
  assert.equal(navigation.ownerId, f.record.windowOwnerId);
  assert.equal(navigation.isCurrent(), true);
  assert.equal(f.calls[0].payload.migration, undefined);
  await assert.rejects(f.invoke("show", { workspaceRoot: f.workspace }), /outside the trusted workspace/);
  for (const [object, key, value] of [
    [f.menuState, "sessionId", "foreign-session"], [f.menuState, "activeConversationDraftId", "next-draft"],
    [f.menuState, "activeConversationId", "new-task"], [f.menuState, "workspaceRoot", f.workspace],
    [f.menuState, "newProjectEnabled", false], [f.record, "windowOwnerId", "foreign-window"],
    [f.record, "remoteHostId", "remote-host"],
  ]) {
    const before = object[key];
    object[key] = value; assert.equal(navigation.isCurrent(), false, key);
    object[key] = before; assert.equal(navigation.isCurrent(), true, key);
  }
  for (const key of ["sessionId", "activeConversationDraftId"]) {
    const before = f.menuState[key]; f.menuState[key] = null;
    await f.invoke("show", { workspaceRoot: "", bounds: { x: 0, y: 40, width: 800, height: 600 } });
    assert.equal(f.calls.at(-1).payload.folderNavigation, undefined); f.menuState[key] = before;
  }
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

test("Explorer reveal admits only files and directories in the visible source workspace", async t => {
  const f = fixture(t), root = f.workspace;
  const folder = path.join(root, "src #100%"), file = path.join(folder, "no-extension");
  fs.mkdirSync(folder); fs.writeFileSync(file, "saved");
  const reveal = target => f.invoke("openFile", { workspaceRoot: root, path: target, revealInExplorer: true,
    command: "renderer-forgery", options: { arbitrary: true }, preview: true, line: 4 });
  for (const target of [root, folder, file]) {
    await reveal(path.relative(root, target) || ".");
    assert.deepEqual({ ...f.calls.at(-1).payload }, { workspaceRoot: root, path: target, revealInExplorer: true });
  }
  await assert.rejects(f.invoke("openFile", { workspaceRoot: root, path: folder }), /identify a file/);
  await assert.rejects(f.invoke("openFile", { workspaceRoot: root, path: file, revealInExplorer: "true" }), /option/);
  await assert.rejects(reveal(path.join(folder, "missing")), /ENOENT/);
  security.init({ initialRoots: [root, f.outside] });
  await assert.rejects(reveal(f.outside), /outside the Code workspace/);
  const link = path.join(root, "alias"); fs.symlinkSync(f.outside, link, "dir");
  await assert.rejects(reveal(link), /outside the Code workspace/);
  f.nativeState.visible = false;
  await assert.rejects(reveal(folder), /no longer belongs/);
  Object.assign(f.nativeState, { visible: true, workspaceRoot: "" });
  await assert.rejects(f.invoke("openFile", { workspaceRoot: "", path: file, revealInExplorer: true }), /Code workspace/);
  assert.equal(f.calls.filter(item => item.action === "openFile").length, 3);
});

test("Explorer reveal forwards preserveFocus without editor preview or selection options", async t => {
  const f = fixture(t), root = f.workspace;
  await f.invoke("openFile", { workspaceRoot: root, path: ".", revealInExplorer: true, preserveFocus: true, preview: true, line: 4 });
  assert.deepEqual({ ...f.calls.at(-1).payload }, { workspaceRoot: root, path: root, revealInExplorer: true, preserveFocus: true });
  await assert.rejects(f.invoke("openFile", { workspaceRoot: root, path: ".", revealInExplorer: true, preserveFocus: 1 }), /option/);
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

test("shell presentation reaches its declared IPC consumer with owned labels and no foreign payload fields", t => {
  const f = fixture(t), state = { chatOpen: false, labels: { mode: "切换工作模式", chat: "切换聊天面板", command: "forged" }, windowKey: "foreign" };
  assert.equal(f.invoke("setShellState", state), f.nativeState);
  assert.equal(f.calls[0].action, "setShellState");
  assert.equal(f.calls[0].owner, f.win);
  assert.deepEqual({ ...f.calls[0].state, labels: { ...f.calls[0].state.labels } },
    { chatOpen: false, labels: { mode: "切换工作模式", chat: "切换聊天面板" } });
  for (const foreign of [{ sender: f.event.sender, senderFrame: {} }, { sender: {}, senderFrame: f.event.senderFrame }]) {
    assert.throws(() => f.invoke("setShellState", state, foreign), { code: "ERR_UNTRUSTED_IPC_SENDER" });
  }
  for (const invalid of [null, {}, { ...state, chatOpen: 1 }, { ...state, labels: null },
    { ...state, labels: { mode: "x".repeat(129), chat: "chat" } }, { ...state, labels: { mode: "mode", chat: 1 } }]) {
    assert.throws(() => f.invoke("setShellState", invalid), /Invalid Code shell presentation/);
  }
  assert.equal(f.calls.length, 1);
});

test("folder-navigation claim and finish IPC are main-owner scoped, local-only, and forward only requestId", async t => {
  const f = fixture(t);
  const requestId = "navigation-request-1";
  assert.deepEqual(await f.invoke("claimWorkspaceFolderRequest", requestId), { requestId });
  assert.equal(await f.invoke("finishWorkspaceFolderRequest", requestId), true);
  assert.deepEqual(f.calls.filter(call => call.action === "claimWorkspaceFolderRequest" || call.action === "finishWorkspaceFolderRequest"), [
    { action: "claimWorkspaceFolderRequest", owner: f.win, requestId },
    { action: "finishWorkspaceFolderRequest", owner: f.win, requestId },
  ]);
  for (const invalid of [undefined, null, 1, {}, "x".repeat(257)]) {
    assert.equal(await f.invoke("claimWorkspaceFolderRequest", invalid), null);
    assert.equal(await f.invoke("finishWorkspaceFolderRequest", invalid), false);
  }
  for (const foreign of [{ sender: f.event.sender, senderFrame: {} }, { sender: {}, senderFrame: f.event.senderFrame }]) {
    assert.throws(() => f.invoke("claimWorkspaceFolderRequest", requestId, foreign), { code: "ERR_UNTRUSTED_IPC_SENDER" });
    assert.throws(() => f.invoke("finishWorkspaceFolderRequest", requestId, foreign), { code: "ERR_UNTRUSTED_IPC_SENDER" });
  }
  f.record.remoteHostId = "remote-host";
  assert.equal(await f.invoke("claimWorkspaceFolderRequest", requestId), null);
  assert.equal(await f.invoke("finishWorkspaceFolderRequest", requestId), false);
  assert.equal(f.calls.filter(call => call.action === "claimWorkspaceFolderRequest" || call.action === "finishWorkspaceFolderRequest").length, 2);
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

 test("original metadata await returns the current source profile state instead of an earlier closed renderer snapshot", async t => {
  const f = fixture(t);let finish;
  f.host.getState = () => ({ ...f.nativeState });
  f.host.getMigrationState = () => new Promise(resolve => { finish = resolve; });
  f.nativeState.serverPid = 42;
  const state = f.invoke("getState");
  f.nativeState.status = "starting";f.nativeState.serverPid = 43;
  finish([]);
  const result = await state;
  assert.equal(result.status, "starting");assert.equal(result.serverPid, 43);
});

test("Project source picker grants only an explicitly confirmed group from this window", async t => {
  const f = folderPickerFixture(t);
  const second = path.join(f.root, "second");
  fs.mkdirSync(second);
  const picked = f.sources("pick");
  assert.deepEqual([...f.opened[0].config.properties], ["openDirectory", "createDirectory", "multiSelections"]);
  f.close(f.outside, f.outside, second, path.join(f.root, "trusted-workspaces.json"));
  assert.deepEqual([...await picked], [f.outside, second]);
  assert.deepEqual(f.roots(), [f.workspace]);
  assert.equal(await f.trust(second, { consent: true }), "");
  assert.throws(() => f.sources("confirm", [second], { ...f.event, senderFrame: {} }), { code: "ERR_UNTRUSTED_IPC_SENDER" });
  assert.equal(f.sources("confirm", [f.outside, f.root]), false);
  fs.rmdirSync(second);
  assert.equal(f.sources("confirm", [f.outside, second]), false);
  assert.deepEqual(f.roots(), [f.workspace]);
  fs.mkdirSync(second);
  assert.equal(f.sources("confirm", [f.outside, second]), true);
  assert.deepEqual(f.roots(), [f.outside, second, f.workspace].sort());
  assert.equal(f.sources("confirm", [f.outside]), false);
});

test("Cancelled and stale selectors cannot grant trust to picked or dropped sources", async t => {
  const f = folderPickerFixture(t);
  const cancelled = f.sources("pick");
  f.close();
  assert.deepEqual([...await cancelled], []);
  assert.deepEqual([...await f.sources("dropped", [f.outside, "", "relative"])], [f.outside]);
  const late = f.sources("pick");
  f.sources("clear");
  f.close(f.outside);
  assert.deepEqual([...await late], []);
  assert.equal(f.sources("confirm", [f.outside]), false);
  f.record.remoteHostId = "remote";
  assert.throws(() => f.sources("pick"), /connected host/);
  assert.deepEqual(f.roots(), [f.workspace]);
});

test("Onboarding picks one source at a time and waits for confirmation of the selected set", async t => {
  const f = folderPickerFixture(t);
  const second = path.join(f.root, "second");
  fs.mkdirSync(second);
  const choose = async (...paths) => {
    const picked = f.sources("pick", { allowMultiple: false });
    f.close(...paths);
    return [...await picked];
  };
  assert.deepEqual(await choose(f.outside, second), []);
  assert.equal(f.sources("confirm", [f.outside, second]), false);
  assert.deepEqual(await choose(f.outside), [f.outside]);
  assert.deepEqual([...f.opened[0].config.properties], ["openDirectory", "createDirectory"]);
  assert.deepEqual(await choose(), []);
  assert.deepEqual(await choose(second), [second]);
  assert.deepEqual(f.roots(), [f.workspace]);
  assert.equal(f.sources("confirm", [f.outside, second]), true);
  assert.equal(f.sources("confirm", [f.outside]), false);
  assert.deepEqual(f.roots(), [f.outside, second, f.workspace].sort());
});
