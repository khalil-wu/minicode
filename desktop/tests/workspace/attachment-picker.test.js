"use strict";
const { desktopRoot, requireDesktop } = require("../support/desktop");

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const security = require("../../security");

test("native attachment picker owns one mixed dialog and returns only chosen file bytes", async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-attachment-picker-"));
  t.after(() => fs.rmSync(directory, { recursive: true }));
  const file = path.join(directory, "keep.bin"), folder = path.join(directory, "assets");
  const original = Buffer.from([0, 127, 255]);
  fs.writeFileSync(file, original); fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, "do-not-upload.bin"), Buffer.from([9, 8]));
  const unselected = path.join(directory, "unselected.txt"); fs.writeFileSync(unselected, "not selected");
  const trustLedger = path.join(directory, "trusted-workspaces.json"), ledgerBytes = Buffer.from(JSON.stringify({ version: 1, roots: [] }));
  fs.writeFileSync(trustLedger, ledgerBytes);
  const desktopLogs = [];
  security.init({ initialRoots: [], readOnlyRoots: [], userOutputRoots: [], trustedRootsFile: trustLedger });
  t.after(() => security.init({ initialRoots: [], readOnlyRoots: [], userOutputRoots: [] }));
  assert.equal(security.isReadablePath(folder), false);
  const frame = {}, contents = { id: 117, mainFrame: frame };
  const window = { webContents: contents, isDestroyed: () => false };
  const event = { sender: contents, senderFrame: frame };
  const handlers = new Map(), calls = [];
  const revealedPaths = [], openedPaths = [];
  let revealFailure;
  let response = { canceled: false, filePaths: [file, folder] };
  let statFailure;
  const pickerFs = { ...fs, promises: { ...fs.promises, stat: async target => {
    if (statFailure) throw statFailure;
    return fs.promises.stat(target);
  } } };
  const moduleBox = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "ipc-handlers.js"), "utf8"), {
    module: moduleBox, process: { env: process.env, platform: "darwin" }, console,
    require: name => name === "electron" ? { ipcMain: { on() {}, handle: (channel, handler) => handlers.set(channel, handler) },
      dialog: { showOpenDialog: async (...args) => { calls.push(args); return response; } },
      shell: { showItemInFolder: target => { if (revealFailure) throw revealFailure; revealedPaths.push(target); },
        openPath: async target => { openedPaths.push(target); return ""; } } } : name === "node:fs" ? pickerFs : requireDesktop(name),
  });
  moduleBox.exports.init({ getWindowForSender: sender => sender === contents ? window : null, getWindowRecord: () => ({}),
    appendDesktopLog: line => desktopLogs.push(line) });
  moduleBox.exports.registerIpcHandlers();
  let runtime;
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "preload.js"), "utf8"), {
    require: () => ({ ipcRenderer: { on() {}, sendSync: () => ({}), invoke: async (channel, ...args) => handlers.get(channel)(event, ...args) },
      contextBridge: { exposeInMainWorld: (_key, value) => { runtime = value; } } }),
    process: { env: {}, argv: [], contextIsolated: true, platform: "darwin", arch: "arm64" }, window: {}, console,
  });
  const picked = await runtime.desktop.attachments.pickFiles("Files and folders");
  assert.equal(calls.length, 1); assert.equal(calls[0][0], window);
  assert.deepEqual([...calls[0][1].properties], ["openFile", "openDirectory", "multiSelections"]);
  assert.equal(calls[0][1].title, "Files and folders");
  assert.equal(picked.length, 2); assert.equal(picked[0].kind, "file");
  assert.equal(picked[0].name, "keep.bin"); assert.deepEqual(picked[0].bytes, original);
  assert.equal(picked[0].lastModified, fs.statSync(file).mtimeMs);
  assert.equal(picked[1].kind, "folder"); assert.equal(picked[1].path, `${folder}${path.sep}`);
  assert.equal("bytes" in picked[1], false); assert.equal("progress" in picked[1], false);
  assert.equal(security.isReadablePath(file), false); assert.equal(security.isReadablePath(folder), false);
  assert.equal(security.isWithinTrustedWorkspace(folder), false);
  assert.equal(security.isReadablePath(path.join(folder, "do-not-upload.bin")), false);
  assert.equal(security.isReadablePath(unselected), false);
  assert.throws(() => security.assertTrustedPath(folder), /outside the trusted workspace/);
  assert.equal(await runtime.desktop.revealPath(picked[1].path), true);
  assert.deepEqual(revealedPaths, [path.resolve(folder)]);
  assert.equal(await runtime.desktop.openPath(picked[1].path), false); assert.deepEqual(openedPaths, []);
  await assert.rejects(runtime.desktop.fs.readFile(file), /outside the trusted workspace/);
  await assert.rejects(runtime.desktop.fs.readFile(path.join(folder, "do-not-upload.bin")), /outside the trusted workspace/);
  assert.deepEqual(fs.readFileSync(trustLedger), ledgerBytes);
  security.init({ initialRoots: [], readOnlyRoots: [], userOutputRoots: [], trustedRootsFile: trustLedger });
  assert.equal(await runtime.desktop.revealPath(picked[1].path), true);
  assert.equal(security.isReadablePath(folder), false); assert.equal(security.isWithinTrustedWorkspace(folder), false);
  assert.deepEqual(fs.readFileSync(trustLedger), ledgerBytes);
  await t.test("reveal preserves real false results and main-frame ownership", async () => {
    revealFailure = new Error("NATIVE_REVEAL_REFUSED");
    assert.equal(await runtime.desktop.revealPath(picked[1].path), false);
    assert.ok(desktopLogs.at(-1).includes("NATIVE_REVEAL_REFUSED"));
    revealFailure = undefined;
    assert.throws(() => handlers.get("minicode:revealPath")({ sender: contents, senderFrame: {} }, folder), { code: "ERR_UNTRUSTED_IPC_SENDER" });
    assert.throws(() => handlers.get("minicode:revealPath")({ sender: { id: 999 }, senderFrame: frame }, folder), { code: "ERR_UNTRUSTED_IPC_SENDER" });
    assert.deepEqual(fs.readFileSync(trustLedger), ledgerBytes);
  });
  await t.test("stat races keep existing choices and reject when none remain", async () => {
    const vanished = path.join(directory, "vanished.txt"), notDirectory = path.join(file, "child.txt");
    fs.writeFileSync(vanished, "removed after selection"); fs.unlinkSync(vanished);
    response = { canceled: false, filePaths: [vanished, file, notDirectory, folder] };
    const remaining = await runtime.desktop.attachments.pickFiles("Files and folders");
    assert.equal(remaining.length, 2); assert.equal(remaining[0].name, "keep.bin"); assert.equal(remaining[1].name, "assets");
    assert.deepEqual(remaining[0].bytes, original);
    assert.equal(security.isReadablePath(vanished), false); assert.equal(security.isReadablePath(notDirectory), false);
    response = { canceled: false, filePaths: [vanished, notDirectory] };
    await assert.rejects(runtime.desktop.attachments.pickFiles("Files and folders"), /No selected paths exist/);
  });
  await t.test("other stat errors propagate unchanged", async () => {
    statFailure = Object.assign(new Error("EACCES: stat refused"), { code: "EACCES" });
    response = { canceled: false, filePaths: [file] };
    await assert.rejects(runtime.desktop.attachments.pickFiles("Files and folders"), error => error === statFailure);
    statFailure = undefined;
  });
  response = { canceled: true, filePaths: [file, folder] };
  assert.equal((await runtime.desktop.attachments.pickFiles("Files and folders")).length, 0);
  response = { canceled: false, filePaths: [] };
  assert.equal((await runtime.desktop.attachments.pickFiles("Files and folders")).length, 0);
  assert.equal(security.isReadablePath(unselected), false);
  assert.throws(() => handlers.get("minicode:attachments:pickFiles")({ sender: contents, senderFrame: {} }, "Files and folders"), { code: "ERR_UNTRUSTED_IPC_SENDER" });
  assert.deepEqual(fs.readFileSync(file), original);
  assert.deepEqual(fs.readFileSync(path.join(folder, "do-not-upload.bin")), Buffer.from([9, 8]));
});
