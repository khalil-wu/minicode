"use strict";
const { desktopRoot, requireDesktop } = require("../support/desktop");

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const test = require("node:test");
const bookmarks = require("../../browser-bookmarks");

function fixture(t, initial) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-source-bookmarks-"));
  const file = path.join(directory, "browser-bookmarks.json");
  if (initial !== undefined) fs.writeFileSync(file, JSON.stringify(initial, null, 2));
  bookmarks.init(file);
  t.after(() => { bookmarks.init(""); fs.rmSync(directory, { recursive: true, force: true }); });
  return { directory, file };
}
async function act(request) {
  const result = await bookmarks.action(request);
  assert.equal(result.ok, true, JSON.stringify(result));
  return result.value;
}
const folder = title => act({ type: "create-folder", title });
const save = (title, folderId) => act({ type: "save", title, url: `https://${title}.example/`, folderId });
function byId(id, nodes = bookmarks.getLibrary().tree) {
  for (const node of nodes) { if (node.id === id) return node; const found = node.children && byId(id, node.children); if (found) return found; }
}

test("source actions migrate the existing file only on mutation, retain legacy IDs/metadata/paths and reload the same hierarchy", async t => {
  const legacy = [
    { id: "old-work", title: "Work", url: "https://work.example/", folder: "Bookmarks Bar/Work", source: "chrome", addedAt: 12, importNote: "preserved" },
    { id: "old-root", title: "Root", url: "https://root.example/", folder: "", source: "manual", addedAt: 24 },
    { id: "empty-part", title: "Nested", url: "https://nested.example/", folder: "A//B", source: "chrome", addedAt: 20 },
  ];
  const { file } = fixture(t, legacy), initialBytes = fs.readFileSync(file, "utf8");
  assert.deepEqual(bookmarks.list(), legacy.map(({ importNote, ...item }) => item));
  assert.equal(bookmarks.getLibrary().bookmarks[0].id, "old-root");
  assert.equal(fs.readFileSync(file, "utf8"), initialBytes);
  await act({ type: "update", id: "old-work", expectedUrl: legacy[0].url, title: "Renamed work" });
  const persisted = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(persisted.version, 2);
  assert.equal(byId("old-work", persisted.tree).importNote, "preserved");
  const beforeRestart = bookmarks.getLibrary();
  bookmarks.init(file);
  assert.deepEqual(bookmarks.getLibrary(), beforeRestart);
  assert.equal(bookmarks.list()[0].folder, "Bookmarks Bar/Work");
  assert.equal(bookmarks.list()[2].folder, "A//B");
});

test("source save deduplicates URLs globally while legacy import retains folder identities and ordering", async t => {
  fixture(t);
  const a = await folder("A"), b = await folder("B");
  const first = await save("shared", a.id);
  assert.deepEqual(await act({ type: "save", title: "Ignored", url: first.url, folderId: b.id }), first);
  assert.equal(bookmarks.getLibrary().bookmarks.length, 1);
  const imported = bookmarks.importBookmarks([{ id: "imported", title: "Second folder", url: first.url, folder: "B", addedAt: 30 }]);
  assert.equal(imported.imported, 1);
  assert.equal(bookmarks.list()[0].id, "imported");
  assert.equal(bookmarks.importBookmarks([{ url: first.url, folder: "B" }]).skippedExisting, 1);
  assert.deepEqual(await bookmarks.action({ type: "save", title: "Bad", url: "javascript:alert(1)" }), { ok: false, reason: "invalid-url" });
  assert.deepEqual(await bookmarks.action({ type: "update", id: first.id, expectedUrl: first.url, title: "  " }), { ok: false, reason: "invalid-title" });
  assert.deepEqual(await bookmarks.action({ type: "create-folder", title: " " }), { ok: false, reason: "invalid-title" });
  assert.deepEqual(await bookmarks.action({ type: "rename-folder", id: a.id, title: " " }), { ok: false, reason: "invalid-title" });
});

test("migration preserves existing bookmark IDs that collide with adapter root names", async t => {
  const { file } = fixture(t, [
    { id: "root", title: "Root-named bookmark", url: "https://root.example/", addedAt: 1 },
    { id: "bookmarks-bar", title: "Bar-named bookmark", url: "https://bar.example/", addedAt: 2 },
  ]);
  assert.deepEqual(bookmarks.list().map(item => item.id), ["root", "bookmarks-bar"]);
  assert.notEqual(bookmarks.getLibrary().defaultFolderId, "bookmarks-bar");
  await folder("Persist"); bookmarks.init(file);
  assert.deepEqual(bookmarks.list().map(item => item.id), ["root", "bookmarks-bar"]);
});

test("source move uses beforeId ordering, preserves same-position no-op and rejects folder cycles", async t => {
  const { file } = fixture(t), a = await folder("A"), b = await folder("B");
  const one = await save("one", a.id), two = await save("two", a.id), three = await save("three", a.id);
  await act({ type: "move", id: one.id, parentId: a.id, beforeId: three.id });
  assert.deepEqual(byId(a.id).children.map(item => item.id), [two.id, one.id, three.id]);
  const snapshot = fs.readFileSync(file, "utf8");
  await act({ type: "move", id: one.id, parentId: a.id, beforeId: three.id });
  assert.equal(fs.readFileSync(file, "utf8"), snapshot);
  await act({ type: "move", id: three.id, parentId: a.id, beforeId: two.id });
  assert.deepEqual(byId(a.id).children.map(item => item.id), [three.id, two.id, one.id]);
  await act({ type: "move", id: a.id, parentId: b.id });
  assert.deepEqual(await bookmarks.action({ type: "move", id: b.id, parentId: a.id }), { ok: false, reason: "invalid-destination" });
  assert.deepEqual(await bookmarks.action({ type: "move", id: one.id, parentId: a.id, beforeId: "missing" }), { ok: false, reason: "invalid-destination" });
  assert.deepEqual(await bookmarks.action({ type: "move", id: one.id, parentId: one.id }), { ok: false, reason: "missing-folder" });
  assert.deepEqual(await bookmarks.action({ type: "move", id: "missing", parentId: a.id }), { ok: false, reason: "missing-bookmark" });
  assert.equal(bookmarks.list().find(item => item.id === one.id).folder, "B/A");
});

test("source removing a folder appends its children to the parent, preserves all URLs and empty folders across restart", async t => {
  const { file } = fixture(t), container = await folder("Container"), sibling = await folder("Sibling"), inner = await folder("Inner");
  await act({ type: "move", id: inner.id, parentId: container.id });
  const one = await save("one", container.id), two = await save("two", inner.id);
  await act({ type: "remove-folder", id: container.id });
  const bar = byId(bookmarks.getLibrary().defaultFolderId);
  assert.deepEqual(bar.children.map(item => item.id), [sibling.id, inner.id, one.id]);
  assert.equal(bookmarks.getLibrary().bookmarks.length, 2);
  assert.equal(bookmarks.list().find(item => item.id === two.id).folder, "Inner");
  await act({ type: "rename-folder", id: inner.id, title: "  Renamed  " });
  assert.equal(bookmarks.list().find(item => item.id === two.id).folder, "Renamed");
  bookmarks.init(file);
  assert.equal(bookmarks.getLibrary().folders.find(item => item.id === sibling.id).title, "Sibling");
  assert.equal(bookmarks.getLibrary().bookmarks.length, 2);
});

test("source editability rejects roots, protected child moves and folders containing protected children", async t => {
  const { file } = fixture(t), a = await folder("A"), one = await save("one", a.id);
  const persisted = JSON.parse(fs.readFileSync(file, "utf8"));
  byId(one.id, persisted.tree).editable = false;
  fs.writeFileSync(file, JSON.stringify(persisted)); bookmarks.init(file);
  for (const request of [{ type: "remove", id: one.id, expectedUrl: one.url }, { type: "update", id: one.id, expectedUrl: one.url, title: "Changed" },
    { type: "remove-folder", id: a.id }, { type: "rename-folder", id: "bookmarks-bar", title: "Changed" },
    { type: "move", id: a.id, parentId: "root" }, { type: "remove-folder", id: "bookmarks-bar" }]) {
    assert.deepEqual(await bookmarks.action(request), { ok: false, reason: "not-editable" });
  }
  assert.equal(bookmarks.getLibrary().bookmarks[0].title, "one");
});

test("source update keeps omitted folder, null moves to default, and legacy consumers update the same library", async t => {
  fixture(t);
  const a = await folder("A"), one = await save("one", a.id);
  await act({ type: "update", id: one.id, expectedUrl: one.url, title: "First" });
  assert.equal(byId(one.id).parentId, a.id);
  await act({ type: "update", id: one.id, expectedUrl: one.url, folderId: null });
  assert.equal(bookmarks.getLibrary().bookmarks[0].folderId, undefined);
  const existing = bookmarks.add({ title: "From star", url: one.url });
  assert.equal(existing.id, one.id);
  assert.equal(bookmarks.getLibrary().bookmarks[0].title, "From star");
  bookmarks.update(one.id, { folder: "New/Nested", title: "Updated", url: "https://updated.example/" });
  assert.equal(bookmarks.getLibrary().bookmarks[0].url, "https://updated.example/");
  assert.equal(bookmarks.list()[0].folder, "New/Nested");
  assert.equal(bookmarks.remove([one.id]), true);
  assert.deepEqual(bookmarks.getLibrary().bookmarks, []);
  await save("clear", a.id);
  bookmarks.clear();
  assert.deepEqual(bookmarks.getLibrary().bookmarks, []);
  assert.ok(bookmarks.getLibrary().folders.some(item => item.id === a.id));
});

test("failed persistence returns source storage-unavailable and restores the last durable tree before retry", async t => {
  const { directory, file } = fixture(t);
  await save("first");
  const snapshot = bookmarks.getLibrary(), bytes = fs.readFileSync(file, "utf8"), backup = path.join(directory, "saved.json");
  fs.renameSync(file, backup); fs.mkdirSync(file);
  assert.deepEqual(await bookmarks.action({ type: "create-folder", title: "Failed" }), { ok: false, reason: "storage-unavailable" });
  assert.deepEqual(bookmarks.getLibrary(), snapshot);
  assert.equal(bookmarks.flushSync(), false);
  fs.rmdirSync(file); fs.renameSync(backup, file);
  assert.equal(fs.readFileSync(file, "utf8"), bytes);
  await folder("Retry"); bookmarks.init(file);
  assert.deepEqual(bookmarks.getLibrary().folders.map(item => item.title), ["Retry"]);
  assert.equal(bookmarks.getLibrary().bookmarks.length, 1);
});

test("source action queue retains simultaneous saves and no-storage reports unavailable", async t => {
  fixture(t);
  await Promise.all(Array.from({ length: 8 }, (_, index) => save(`queued-${index}`)));
  assert.equal(bookmarks.getLibrary().bookmarks.length, 8);
  bookmarks.init("");
  assert.equal(bookmarks.getLibrary(), null);
  assert.deepEqual(await bookmarks.action({ type: "create-folder", title: "No owner" }), { ok: false, reason: "storage-unavailable" });
});

test("guarded native IPC publishes full source library and legacy views to both owned windows, then reloads mutations", async t => {
  const { file } = fixture(t), handlers = new Map(), deliveries = [];
  const mainFrame = {}, sender = { mainFrame }, secondSender = {};
  sender.send = (channel, payload) => deliveries.push({ window: 1, channel, payload: structuredClone(payload) });
  secondSender.send = (channel, payload) => deliveries.push({ window: 2, channel, payload: structuredClone(payload) });
  const first = { webContents: sender, isDestroyed: () => false };
  const second = { webContents: secondSender, isDestroyed: () => false };
  const box = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "ipc-handlers.js"), "utf8"), {
    module: box, process, console, __dirname: desktopRoot, Buffer, URL, setTimeout, clearTimeout,
    require: name => name === "electron" ? { ipcMain: { on() {}, handle: (channel, callback) => handlers.set(channel, callback) } } : requireDesktop(name),
  });
  box.exports.init({ browserBookmarks: bookmarks, getMainWindows: () => [first, second],
    getWindowForSender: value => value === sender ? first : null, getWindowRecord: () => ({ windowInstanceId: "owned" }) });
  box.exports.registerIpcHandlers();
  const event = { sender, senderFrame: mainFrame }, action = handlers.get("minicode:browser:bookmarkAction");
  const created = await action(event, { type: "create-folder", title: "IPC Folder" });
  assert.equal(created.ok, true);
  assert.deepEqual(deliveries.map(item => [item.window, item.channel]), [
    [1, "minicode:browser:bookmarksChanged"], [1, "minicode:browser:bookmarkLibraryChanged"],
    [2, "minicode:browser:bookmarksChanged"], [2, "minicode:browser:bookmarkLibraryChanged"],
  ]);
  assert.equal(deliveries[1].payload.folders[0].id, created.value.id);
  assert.deepEqual(handlers.get("minicode:browser:bookmarkLibrary")(event), bookmarks.getLibrary());
  assert.throws(() => action({ sender, senderFrame: {} }, { type: "remove-folder", id: created.value.id }), { code: "ERR_UNTRUSTED_IPC_SENDER" });
  deliveries.length = 0;
  const added = handlers.get("minicode:browser:addBookmark")(event, { title: "Legacy IPC", url: "https://legacy.example/", folder: "IPC Folder" });
  assert.equal(deliveries[1].payload.bookmarks[0].id, added.id);
  assert.equal(deliveries[1].payload.bookmarks[0].folderId, created.value.id);
  deliveries.length = 0;
  assert.equal((await action(event, { type: "remove", id: "missing" })).ok, false);
  assert.deepEqual(deliveries, []);
  bookmarks.init(file);
  assert.equal(bookmarks.getLibrary().bookmarks[0].id, added.id);
});

test("bookmark edits normalize web URLs and keep the original file intact on invalid input or stale requests", async t => {
  const { file } = fixture(t), entry = await save("start"), folderId = (await folder("Research")).id;
  const stale = { id: entry.id, expectedUrl: entry.url };
  const original = fs.readFileSync(file);
  for (const url of ["", "missing scheme", "ftp://docs.example/"]) {
    assert.deepEqual(await bookmarks.action({ type: "update", ...stale, title: "Ignore", folderId, url }),
      { ok: false, reason: "invalid-url" });
    assert.deepEqual(fs.readFileSync(file), original);
  }
  const [saved, changed, removed] = await Promise.all([
    bookmarks.action({ type: "update", ...stale, title: " Final ", folderId, url: " HTTPS://Example.Test:443/new page " }),
    bookmarks.action({ type: "update", ...stale, url: "https://different.example/" }),
    bookmarks.action({ type: "remove", ...stale }),
  ]);
  assert.equal(saved.ok, true);
  assert.equal(saved.completedOperation, "edit-and-move");
  assert.deepEqual(saved.value, { ...entry, title: "Final", folderId, url: "https://example.test/new%20page" });
  for (const result of [changed, removed]) assert.deepEqual(result, { ok: false, reason: "url-conflict" });
  bookmarks.init(file);
  assert.deepEqual(bookmarks.getLibrary().bookmarks, [saved.value]);
  await act({ type: "remove", id: entry.id, expectedUrl: saved.value.url });
  assert.deepEqual(bookmarks.list(), []);
});

test("a move followed by a failed edit reports partial-update and retains the durable folder", async t => {
  const { file } = fixture(t), entry = await save("before"), destination = await folder("Moved");
  const { SourceBrowserBookmarkModel } = require("../../source-browser-bookmark-model");
  const owner = new SourceBrowserBookmarkModel({
    getTree: () => bookmarks.getLibrary().tree,
    move: async (id, { parentId }) => {
      await act({ type: "move", id, parentId });
      return byId(id);
    },
    update: () => { throw new Error("write failed after move"); },
  });
  assert.deepEqual(await owner.updateBookmark(entry.id, { expectedUrl: entry.url, title: "After", folderId: destination.id }),
    { ok: false, reason: "partial-update" });
  bookmarks.init(file);
  assert.deepEqual(bookmarks.getLibrary().bookmarks, [{ ...entry, folderId: destination.id }]);
});
