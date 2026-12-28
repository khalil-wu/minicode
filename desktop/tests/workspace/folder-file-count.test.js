"use strict";
const { desktopRoot, requireDesktop } = require("../support/desktop");

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const { countFolderFiles, FOLDER_FILE_COUNT_LIMIT } = require("../../folder-file-count");
const security = require("../../security");

function temporaryDirectory(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-folder-count-"));
  t.after(() => fs.rmSync(directory, { recursive: true }));
  return directory;
}

function countWithMetadata(metadata) {
  const moduleBox = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "folder-file-count.js"), "utf8"), {
    module: moduleBox,
    require: name => name === "node:fs/promises" ? metadata : requireDesktop(name),
  });
  return moduleBox.exports.countFolderFiles;
}

test("counts recursive regular files including hidden files and dependency directories without reading contents", async t => {
  const directory = temporaryDirectory(t);
  const contents = new Map([
    ["top.bin", Buffer.from([0, 127, 255])], [".hidden", Buffer.from("hidden")],
    ["nested/deeper/source.txt", Buffer.from("nested source")], [".git/config", Buffer.from("git metadata")],
    ["node_modules/package/index.js", Buffer.from("module.exports = 1;")],
  ]);
  for (const [relative, bytes] of contents) {
    const file = path.join(directory, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, bytes);
  }
  const count = countWithMetadata({ ...fs.promises,
    readFile() { assert.fail("Counting a folder must not read file contents"); },
    open() { assert.fail("Counting a folder must not open file contents"); },
  });
  assert.equal(await count(directory), 5);
  for (const [relative, bytes] of contents) assert.deepEqual(fs.readFileSync(path.join(directory, relative)), bytes);
  const empty = path.join(directory, "empty"); fs.mkdirSync(empty);
  assert.equal(await countFolderFiles(empty), 0);
});

test("does not follow file, directory or cyclic symbolic links", {
  skip: process.platform === "win32" ? "Creating symbolic links requires Windows host privileges" : false,
}, async t => {
  const directory = temporaryDirectory(t), folder = path.join(directory, "folder"), outside = path.join(directory, "outside");
  fs.mkdirSync(folder); fs.mkdirSync(outside);
  fs.writeFileSync(path.join(folder, "regular.txt"), "regular");
  fs.writeFileSync(path.join(outside, "outside.txt"), "outside");
  fs.symlinkSync(path.join(outside, "outside.txt"), path.join(folder, "file-link"));
  fs.symlinkSync(outside, path.join(folder, "directory-link"), "dir");
  fs.symlinkSync(folder, path.join(folder, "cycle"), "dir");
  assert.equal(await countFolderFiles(folder), 1);
});

test("caps the combined recursive count at 1,000 regular files", async t => {
  const directory = temporaryDirectory(t);
  for (const name of ["first", "second"]) {
    const child = path.join(directory, name); fs.mkdirSync(child);
    for (let index = 0; index < 505; index++) fs.writeFileSync(path.join(child, String(index)), "unchanged");
  }
  assert.equal(await countFolderFiles(directory), FOLDER_FILE_COUNT_LIMIT);
  assert.equal(fs.readdirSync(path.join(directory, "second")).length, 505);
});

test("returns null rather than an incomplete count when the shared 1,000-directory budget is exhausted", async t => {
  const directory = temporaryDirectory(t);
  fs.writeFileSync(path.join(directory, "000-file"), "one regular file");
  for (let index = 0; index < 1000; index++) fs.mkdirSync(path.join(directory, "directory-" + String(index).padStart(4, "0")));
  assert.equal(await countFolderFiles(directory), 1);
  fs.mkdirSync(path.join(directory, "directory-1000"));
  assert.equal(await countFolderFiles(directory), null);
});

test("preserves real readDirectory and lstat errors as rejected requests", async t => {
  const directory = temporaryDirectory(t), child = path.join(directory, "child"); fs.mkdirSync(child);
  const readError = Object.assign(new Error("EIO: directory read refused"), { code: "EIO" });
  await assert.rejects(countWithMetadata({ ...fs.promises, readdir: async () => { throw readError; } })(directory), error => error === readError);
  const statError = Object.assign(new Error("EACCES: child metadata refused"), { code: "EACCES" });
  await assert.rejects(countWithMetadata({ ...fs.promises, lstat: async () => { throw statError; } })(directory), error => error === statError);
  await assert.rejects(countFolderFiles(path.join(directory, "missing")), { code: "ENOENT" });
});

test("skips a directory that becomes a symlink between enumeration and lstat", {
  skip: process.platform === "win32" ? "Creating symbolic links requires Windows host privileges" : false,
}, async t => {
  const directory = temporaryDirectory(t), folder = path.join(directory, "folder"), child = path.join(folder, "child");
  const outside = path.join(directory, "outside");
  fs.mkdirSync(child, { recursive: true }); fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, "unrelated.txt"), "unrelated");
  const count = countWithMetadata({ ...fs.promises, lstat: async target => {
    if (target === child) { fs.rmdirSync(child); fs.symlinkSync(outside, child, "dir"); }
    return fs.promises.lstat(target);
  } });
  assert.equal(await count(folder), 0);
});

test("preload and native IPC enforce trusted path boundaries, route remote windows to remoteDesktop, and propagate unreadable subdirectories", async t => {
  const { RemoteDesktop } = require("../../remote-desktop");
  const directory = temporaryDirectory(t);
  const trusted = path.join(directory, "trusted-workspace");
  const outside = path.join(directory, "outside-workspace");
  const pickedOutside = path.join(directory, "picked-outside");
  const trustedFile = path.join(trusted, "allowed.bin");
  const outsideFile = path.join(outside, "private.bin");
  const pickedFile = path.join(pickedOutside, "picked.bin");
  fs.mkdirSync(trusted);
  fs.mkdirSync(outside);
  fs.mkdirSync(pickedOutside);
  const bytes = Buffer.from([13, 0, 255]);
  fs.writeFileSync(trustedFile, bytes);
  fs.writeFileSync(outsideFile, bytes);
  fs.writeFileSync(pickedFile, bytes);
  const ledger = path.join(directory, "trusted-workspaces.json");
  const ledgerBytes = Buffer.from(JSON.stringify({ version: 1, roots: [] }));
  fs.writeFileSync(ledger, ledgerBytes);
  security.init({ initialRoots: [trusted], readOnlyRoots: [], userOutputRoots: [], trustedRootsFile: ledger });
  t.after(() => security.init({ initialRoots: [], readOnlyRoots: [], userOutputRoots: [] }));

  const handlers = new Map(), invoked = [], remoteCalls = [];
  const frame = {}, contents = { id: 118, mainFrame: frame };
  const window = { webContents: contents, isDestroyed: () => false };
  const event = { sender: contents, senderFrame: frame };
  const windowRecord = { windowInstanceId: "count-win", remoteHostId: null };
  const remoteDesktop = new RemoteDesktop({ userData: directory, windowManager: { getMainWindows: () => [window] } });
  assert.equal(remoteDesktop.invokes("minicode:attachments:countFolderFiles"), true);
  remoteDesktop.invoke = async (record, channel, args) => {
    remoteCalls.push({ hostId: record.remoteHostId, channel, args });
    return 42;
  };
  const moduleBox = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "ipc-handlers.js"), "utf8"), {
    module: moduleBox, process, console,
    require: name => name === "electron" ? {
      ipcMain: { on() {}, handle: (channel, handler) => handlers.set(channel, handler) },
      dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: [pickedOutside] }) },
    } : requireDesktop(name),
  });
  moduleBox.exports.init({
    getWindowForSender: sender => sender === contents ? window : null,
    getWindowRecord: () => windowRecord,
    getRemoteDesktop: () => remoteDesktop,
  });
  moduleBox.exports.registerIpcHandlers();
  let runtime;
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "preload.js"), "utf8"), {
    require: () => ({ ipcRenderer: { on() {}, sendSync: () => ({}), invoke: async (channel, ...args) => {
      invoked.push({ channel, args }); return handlers.get(channel)(event, ...args);
    } }, contextBridge: { exposeInMainWorld: (_key, value) => { runtime = value; } } }),
    process: { env: {}, argv: [], contextIsolated: true, platform: process.platform, arch: process.arch }, window: {}, console,
  });

  // 1. Untrusted outside folder and relative paths are blocked
  await assert.rejects(runtime.desktop.attachments.countFolderFiles(outside), /outside the trusted workspace/);
  await assert.rejects(runtime.desktop.attachments.countFolderFiles("relative/path"), /absolute attachment folder path/i);
  assert.equal(security.isReadablePath(outside), false);
  assert.equal(security.isWithinTrustedWorkspace(outside), false);

  // 2. Trusted workspace folder counts accurately without altering ledger
  assert.equal(await runtime.desktop.attachments.countFolderFiles(trusted), 1);
  await assert.rejects(runtime.desktop.attachments.countFolderFiles(path.join(trusted, "missing")), { code: "ENOENT" });

  // 3. Folder explicitly chosen via native pickFiles dialog is authorized without widening workspace trust ledger
  const picked = await runtime.desktop.attachments.pickFiles("Pick folder");
  assert.equal(picked[0].kind, "folder");
  assert.equal(await runtime.desktop.attachments.countFolderFiles(pickedOutside), 1);
  assert.equal(security.isWithinTrustedWorkspace(pickedOutside), false);

  // 4. Remote window routes countFolderFiles through remoteDesktop instead of scanning local disk
  windowRecord.remoteHostId = "ssh-lab";
  assert.equal(await runtime.desktop.attachments.countFolderFiles("/home/lab/repo"), 42);
  assert.deepEqual(JSON.parse(JSON.stringify(remoteCalls)), [{ hostId: "ssh-lab", channel: "minicode:attachments:countFolderFiles", args: ["/home/lab/repo"] }]);
  windowRecord.remoteHostId = null;

  // 5. Sender ownership checks stay enforced
  const count = handlers.get("minicode:attachments:countFolderFiles");
  assert.throws(() => count({ sender: contents, senderFrame: {} }, trusted), { code: "ERR_UNTRUSTED_IPC_SENDER" });
  assert.throws(() => count({ sender: { id: 999 }, senderFrame: frame }, trusted), { code: "ERR_UNTRUSTED_IPC_SENDER" });

  // 6. Source module77757.$mc (i1) propagates child directory-read errors.
  const restrictedParent = path.join(trusted, "restricted-parent");
  const unreadableSub = path.join(restrictedParent, "denied-sub");
  fs.mkdirSync(unreadableSub, { recursive: true });
  fs.writeFileSync(path.join(restrictedParent, "ok.txt"), "ok");
  const readError = Object.assign(new Error("EACCES"), { code: "EACCES" });
  const countWithReadError = countWithMetadata({
    ...fs.promises,
    readdir: async (dir, opts) => {
      if (dir === unreadableSub) throw readError;
      return fs.promises.readdir(dir, opts);
    },
  });
  await assert.rejects(countWithReadError(restrictedParent), error => error === readError);
  if (process.platform !== "win32" && process.getuid?.() !== 0) {
    fs.chmodSync(unreadableSub, 0);
    try {
      const denied = error => error.code === "EACCES" || error.code === "EPERM";
      await assert.rejects(fs.promises.readdir(unreadableSub), denied);
      await assert.rejects(runtime.desktop.attachments.countFolderFiles(restrictedParent), denied);
    } finally {
      fs.chmodSync(unreadableSub, 0o700);
    }
  }

  assert.deepEqual(fs.readFileSync(trustedFile), bytes);
  assert.deepEqual(fs.readFileSync(pickedFile), bytes);
  assert.deepEqual(fs.readFileSync(outsideFile), bytes);
  assert.deepEqual(fs.readFileSync(ledger), ledgerBytes);
});
