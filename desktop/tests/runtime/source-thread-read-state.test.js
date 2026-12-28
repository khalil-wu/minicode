"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { ThreadReadStateOwner, readStateIdentityKey, THREAD_READ_STATE_KEY, LEGACY_UNREAD_KEY, ATOM_STATE_KEY } = require("../../source-thread-read-state");

function fixture() {
  const state = new Map(), identities = new Set(), hosts = new Set();
  let identity = { kind: "chatgpt", accountId: "account-a", userId: "user-a" }, hostKeys = { local: "local:one", remote: "remote:one" };
  const globalState = { get: key => state.get(key) ?? null, set: (key, value) => state.set(key, value), update: (key, update) => state.set(key, update(state.get(key) ?? null)) };
  const owner = new ThreadReadStateOwner({ globalState, readIdentity: async () => identity, getHostKey: host => hostKeys[host] ?? null, listHostKeys: () => ({ ...hostKeys }),
    onIdentityChanged: callback => { identities.add(callback); return () => identities.delete(callback); },
    onHostsChanged: callback => { hosts.add(callback); return () => hosts.delete(callback); } });
  return { owner, state, globalState, identity(value, type = "identity") { identity = value; for (const callback of identities) callback(type === "identity" ? { type, identity: value } : { type }); },
    host(value) { hostKeys = value; for (const callback of hosts) callback(); } };
}

test("original owner isolates account/user and execution-host identity, retires old sessions and restores snapshots", async () => {
  const f = fixture(), events = [];
  try {
    const a = await f.owner.open(event => events.push(event));
    assert.equal(a.status, "ready");
    assert.deepEqual(await a.session.set({ hostId: "local", threadId: "thread-a", hasUnreadTurn: true }), { status: "ok" });
    const key = readStateIdentityKey(a.identity);
    assert.deepEqual(f.state.get(THREAD_READ_STATE_KEY), { version: 1, unreadByIdentity: { [key]: { "local:one": ["thread-a"] } } });
    const bEvents = [], b = await f.owner.open(event => bEvents.push(event));
    await b.session.set({ hostId: "local", threadId: "thread-a", hasUnreadTurn: false });
    assert.equal(events.at(-1).origin, "external"); assert.equal(bEvents.at(-1).origin, "self");
    await a.session.set({ hostId: "local", threadId: "thread-a", hasUnreadTurn: true });
    f.identity({ kind: "chatgpt", accountId: "account-a", userId: "user-b" });
    assert.equal(events.at(-1).type, "retired");
    assert.deepEqual(await a.session.set({ hostId: "local", threadId: "late", hasUnreadTurn: true }), { status: "retired" });
    const other = await f.owner.open(() => {}); assert.deepEqual(other.unreadThreadIdsByHostId.local, []);
    f.host({ local: "local:two", remote: "remote:one" });
    assert.deepEqual(await other.session.markRead({ local: ["thread-a"] }), { status: "retired" });
    f.identity(a.identity); f.host({ local: "local:one" });
    assert.deepEqual((await f.owner.open(() => {})).unreadThreadIdsByHostId.local, ["thread-a"]);
  } finally { f.owner.dispose(); }
});

test("original legacy adoption has one identity owner and clears its old atom without re-adopting after logout", async () => {
  const f = fixture();
  try {
    f.state.set(ATOM_STATE_KEY, { [LEGACY_UNREAD_KEY]: { local: ["legacy-a"], missing: ["legacy-b"] }, keep: "untouched" });
    const a = await f.owner.open(() => {});
    assert.deepEqual(a.unreadThreadIdsByHostId.local, ["legacy-a"]);
    assert.deepEqual(f.state.get(ATOM_STATE_KEY), { keep: "untouched" });
    f.identity({ kind: "chatgpt", accountId: "account-b", userId: "user-b" });
    assert.deepEqual((await f.owner.open(() => {})).unreadThreadIdsByHostId.local, []);
    f.identity(a.identity);
    const restored = await f.owner.open(() => {});
    await restored.session.clearForLogout();
    assert.equal(f.state.get(THREAD_READ_STATE_KEY).legacyMigration.cleared, true);
    assert.equal(f.owner.readForStartup(a.identity, "local"), undefined);
    f.identity(a.identity);
    assert.deepEqual((await f.owner.open(() => {})).unreadThreadIdsByHostId.local, []);
  } finally { f.owner.dispose(); }
});

test("original writer rejects another host and retire/dispose prevents queued writes", async () => {
  const f = fixture();
  try {
    const writer = f.owner.openWriter("local", () => {});
    assert.deepEqual(await writer.set({ hostId: "remote", threadId: "wrong-host", hasUnreadTurn: true }), { status: "unavailable" });
    assert.deepEqual(await writer.set({ hostId: "local", threadId: "owned", hasUnreadTurn: true }), { status: "ok" });
    f.host({ local: "local:two" });
    assert.deepEqual(await writer.set({ hostId: "local", threadId: "late", hasUnreadTurn: true }), { status: "retired" });
    assert.equal(f.owner.sessions.size, 0);
  } finally { f.owner.dispose(); }
});

test("original bulk read is atomic for unavailable hosts and emits a snapshot only after actual removal", async () => {
  const f = fixture(), events = [];
  try {
    const a = await f.owner.open(event => events.push(event));
    await a.session.set({ hostId: "local", threadId: "unread", hasUnreadTurn: true });
    assert.deepEqual(await a.session.markRead({ local: ["unread"], absent: ["other"] }), { status: "unavailable" });
    assert.deepEqual(f.owner.readForStartup(a.identity, "local"), ["unread"]);
    assert.deepEqual(await a.session.markRead({ local: ["unread"] }), { status: "ok" });
    assert.equal(events.at(-1).type, "snapshot");
    assert.deepEqual(events.at(-1).unreadThreadIdsByHostId.local, []);
  } finally { f.owner.dispose(); }
});
