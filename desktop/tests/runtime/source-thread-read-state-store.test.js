"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { ThreadReadStateGlobalStore } = require("../../source-thread-read-state-store");
const { THREAD_READ_STATE_KEY, ATOM_STATE_KEY } = require("../../source-thread-read-state");
const { contentOwnerKey, OWNER_ATOMS_PREFIX, CLEAR_UNREADS_CONFIRMATION_KEY } = require("../../source-thread-read-state-content-owner");

test("captured SQLite settings schema persists unread identity namespaces and opaque atoms across cold restart", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "source-unread-store-"));
  let store;
  try {
    store = new ThreadReadStateGlobalStore({ directory }); await store.ready();
    const state = { version: 1, unreadByIdentity: { account: { host: ["thread"] } } };
    store.set(THREAD_READ_STATE_KEY, state); store.set(ATOM_STATE_KEY, { keep: { source: "untouched" } });
    await store.close(); store = null;
    const db = new DatabaseSync(path.join(directory, ".codex-global-state.sqlite"));
    assert.equal(db.prepare("PRAGMA user_version").get().user_version, 1);
    assert.deepEqual(db.prepare("SELECT scope, key FROM settings ORDER BY scope, key").all().map(row => ({ ...row })), [
      { scope: "atom", key: "keep" }, { scope: "global", key: ATOM_STATE_KEY }, { scope: "global", key: THREAD_READ_STATE_KEY }]);
    db.close();
    store = new ThreadReadStateGlobalStore({ directory }); await store.ready();
    assert.deepEqual(store.get(THREAD_READ_STATE_KEY), state);
    assert.deepEqual(store.get(ATOM_STATE_KEY), { keep: { source: "untouched" } });
  } finally { await store?.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});

test("native JSON import uses a valid backup and never overwrites an existing database with later legacy edits", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "source-unread-import-"));
  let store;
  try {
    const file = path.join(directory, ".codex-global-state.json"), value = { version: 1, unreadByIdentity: { imported: { local: ["old"] } } };
    fs.writeFileSync(file, "invalid"); fs.writeFileSync(`${file}.bak`, JSON.stringify({ [THREAD_READ_STATE_KEY]: value, unrelated: "preserved" }));
    store = new ThreadReadStateGlobalStore({ directory }); await store.ready(); assert.deepEqual(store.get(THREAD_READ_STATE_KEY), value);
    await store.close(); store = null;
    fs.writeFileSync(file, JSON.stringify({ [THREAD_READ_STATE_KEY]: { version: 1, unreadByIdentity: {} } }));
    store = new ThreadReadStateGlobalStore({ directory }); await store.ready();
    assert.deepEqual(store.get(THREAD_READ_STATE_KEY), value); assert.equal(store.get("unrelated"), "preserved");
  } finally { await store?.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});

test("failed native SQLite writes retain dirty changes for a real retry and flushOrThrow exposes disk failure", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "source-unread-locked-"));
  let store, lock;
  try {
    store = new ThreadReadStateGlobalStore({ directory }); await store.ready();
    lock = new DatabaseSync(store.filePath); lock.exec("BEGIN IMMEDIATE");
    store.set(THREAD_READ_STATE_KEY, { version: 1, unreadByIdentity: {} });
    store.setClearConfirmation("signed-out", true);
    await assert.rejects(store.flushOrThrow(), /locked/);
    assert.equal(store.dirty.has(THREAD_READ_STATE_KEY), true);
    assert.equal(store.dirty.has(`${OWNER_ATOMS_PREFIX}signed-out`), true);
    lock.exec("ROLLBACK"); lock.close(); lock = null;
    await store.flushOrThrow(); assert.equal(store.dirty.size, 0);
    assert.equal(store.getClearConfirmation("signed-out"), true);
  } finally { if (lock) { lock.exec("ROLLBACK"); lock.close(); } await store?.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});

test("native content owner isolates the clear confirmation atom, preserves other owner atoms, and restores it after cold restart", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "source-unread-confirmation-"));
  let store;
  try {
    const a = contentOwnerKey({ accountId: "account-a", userId: "user-a" }), b = contentOwnerKey({ accountId: "account-a", userId: "user-b" });
    assert.equal(contentOwnerKey(null), "signed-out"); assert.notEqual(a, b);
    fs.writeFileSync(path.join(directory, ".codex-global-state.json"), JSON.stringify({ [`${OWNER_ATOMS_PREFIX}${a}`]: { keep: "owned" } }));
    store = new ThreadReadStateGlobalStore({ directory }); await store.ready();
    store.setClearConfirmation(a, true); store.setClearConfirmation("signed-out", true);
    assert.equal(store.getClearConfirmation(a), true); assert.equal(store.getClearConfirmation(b), false);
    await store.close(); store = new ThreadReadStateGlobalStore({ directory }); await store.ready();
    assert.equal(store.getClearConfirmation(a), true); assert.equal(store.getClearConfirmation(b), false);
    assert.deepEqual(store.get(`${OWNER_ATOMS_PREFIX}${a}`), { keep: "owned", [CLEAR_UNREADS_CONFIRMATION_KEY]: true });
    const db = new DatabaseSync(store.filePath);
    assert.equal(db.prepare("SELECT value FROM settings WHERE scope = ? AND key = ?").get(`${OWNER_ATOMS_PREFIX}${a}`, CLEAR_UNREADS_CONFIRMATION_KEY).value, "true"); db.close();
  } finally { await store?.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});

test("a dead native worker rejects future calls and close retires it without hanging", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "source-unread-dead-"));
  const store = new ThreadReadStateGlobalStore({ directory });
  try {
    await store.ready(); await store.worker.terminate();
    await assert.rejects(store.call("write", { changes: new Map(), atoms: new Map() }), /exited/);
    await assert.rejects(store.close(), /exited/); assert.equal(store.closed, true); assert.equal(store.worker.threadId, -1);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});
