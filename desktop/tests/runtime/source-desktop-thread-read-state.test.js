"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { createDesktopThreadReadState, registerThreadReadStateIpc } = require("../../source-desktop-thread-read-state");
const { LocalAccessContext } = require("../../source-access-context");
const { AppServerConnectionRegistry, AppServerAuthOwner } = require("../../source-app-server-auth");
const { OWNER_ATOMS_PREFIX, CLEAR_UNREADS_CONFIRMATION_KEY } = require("../../source-thread-read-state-content-owner");

function fixture(authStatus = { authMethod: "apikey" }) {
  const state = new Map(), registry = new AppServerConnectionRegistry(), deliveries = [];
  const connection = new AppServerAuthOwner({ transport: { ensureReady: async () => {}, sendInternalRequest: async request => {
    assert.equal(request.method, "getAuthStatus"); return { result: authStatus };
  } } });
  registry.addConnection("local", connection);
  const context = new LocalAccessContext(registry, connection);
  const service = createDesktopThreadReadState({ registry, context, connection, globalState: {
    get: key => state.get(key) ?? null, set: (key, value) => state.set(key, value), update: (key, update) => state.set(key, update(state.get(key) ?? null)),
    getClearConfirmation: key => state.get(`${OWNER_ATOMS_PREFIX}${key}`)?.[CLEAR_UNREADS_CONFIRMATION_KEY] === true,
    setClearConfirmation: (key, value) => state.set(`${OWNER_ATOMS_PREFIX}${key}`, { [CLEAR_UNREADS_CONFIRMATION_KEY]: value }) } });
  const sender = id => { const value = new EventEmitter(); return Object.assign(value, { id, isDestroyed: () => value.destroyed === true, send: (channel, event) => deliveries.push({ id, channel, event }) }); };
  return { service, context, registry, connection, state, deliveries, a: sender(1), b: sender(2),
    auth(value) { authStatus = value; connection.handleNotification({ method: "account/updated", params: { authMode: value.authMethod } }); return Promise.all([context.identityRefresh, service.owner.identityRefresh]); },
    dispose() { service.dispose(); context.dispose(); } };
}

test("native context and sessions project only unread IDs, share changes between windows and retire on destruction", async () => {
  const f = fixture();
  try {
    assert.deepEqual(await f.service.subscribe(f.a), { status: "ready", unreadThreadIds: [] });
    await f.service.subscribe(f.b);
    assert.deepEqual(await f.service.set(f.a, "owned", true), { status: "ok" });
    assert.deepEqual(await f.service.read(f.b), { status: "ready", unreadThreadIds: ["owned"] });
    assert.deepEqual(f.deliveries.slice(-2).map(x => [x.id, x.event.origin]), [[1, "self"], [2, "external"]]);
    assert.equal(f.service.owner.sessions.size, 2);
    f.a.destroyed = true; f.a.emit("destroyed"); assert.equal(f.service.owner.sessions.size, 1);
    assert.equal(f.a.listenerCount("destroyed"), 0);
    for (const operation of [() => f.service.read(f.a), () => f.service.subscribe(f.a), () => f.service.set(f.a, "late", true)]) assert.deepEqual(await operation(), { status: "unavailable" });
    assert.equal(f.a.listenerCount("destroyed"), 0);
    f.service.unsubscribe(f.b); assert.equal(f.service.owner.sessions.size, 0);
    assert.equal(JSON.stringify(f.deliveries).includes("apikey"), false);
  } finally { f.dispose(); }
});

test("local host replacement retires sessions and cannot write to another execution owner", async () => {
  const f = fixture();
  try {
    await f.service.subscribe(f.a);
    f.registry.addConnection("local", new AppServerAuthOwner({ transport: {} }));
    assert.equal(f.deliveries.at(-1).event.type, "retired");
    assert.deepEqual(await f.service.set(f.a, "late", true), { status: "unavailable" });
    assert.equal(f.state.size, 0);
  } finally { f.dispose(); }
});

test("dedicated bridge rejects nonlocal windows and forwards exact local operations", async () => {
  const f = fixture(), handlers = new Map();
  registerThreadReadStateIpc({ ipcMain: { handle: (name, handler) => handlers.set(name, handler) }, withMainSender: (_name, handler) => handler,
    isLocalSender: event => event.sender === f.a, getThreadReadState: () => f.service });
  try {
    for (const method of ["read", "set", "subscribe", "unsubscribe", "markRead", "readClearConfirmation", "setClearConfirmation"]) assert.deepEqual(await handlers.get(`minicode:threadReadState:${method}`)({ sender: f.b }), { status: "unavailable" });
    await handlers.get("minicode:threadReadState:subscribe")({ sender: f.a });
    assert.deepEqual(await handlers.get("minicode:threadReadState:set")({ sender: f.a }, "owned", true), { status: "ok" });
    await assert.rejects(f.service.set(f.a, "owned", "true"), TypeError);
  } finally { f.dispose(); }
});

test("global local clear includes uncatalogued IDs and cannot write after its captured identity generation retires", async () => {
  const f = fixture();
  try {
    const preference = await f.service.readClearConfirmation(f.a);
    assert.equal(preference.status, "ready"); assert.equal(preference.skipConfirmation, false);
    await f.service.set(f.a, "cold-outside-catalog", true);
    assert.equal((await f.service.setClearConfirmation(f.a, true, preference.generation)).skipConfirmation, true);
    const snapshot = await f.service.read(f.a, preference.generation);
    assert.deepEqual(snapshot, { status: "ready", unreadThreadIds: ["cold-outside-catalog"] });
    assert.deepEqual(await f.service.markRead(f.a, snapshot.unreadThreadIds, preference.generation), { status: "ok" });
    assert.deepEqual(await f.service.read(f.a), { status: "ready", unreadThreadIds: [] });
    f.connection.handleNotification({ method: "account/updated", params: { authMode: null } });
    assert.deepEqual(await f.service.markRead(f.a, ["late"], preference.generation), { status: "retired" });
    assert.deepEqual(await f.service.setClearConfirmation(f.a, false, preference.generation), { status: "unavailable" });
  } finally { f.dispose(); }
});

test("captured native ChatGPT account/user changes isolate confirmation atoms and logout retires unread writes", async () => {
  const token = (accountId, userId) => `fixture.${Buffer.from(JSON.stringify({ exp: 4_000_000_000, "https://api.openai.com/auth": { chatgpt_account_id: accountId, user_id: userId } })).toString("base64url")}.source-only`;
  const status = (account, user) => ({ authMethod: "chatgpt", authToken: token(account, user) });
  const f = fixture(status("account-a", "user-a"));
  try {
    await f.service.subscribe(f.a);
    const a = await f.service.readClearConfirmation(f.a);
    await f.service.setClearConfirmation(f.a, true, a.generation);
    await f.service.set(f.a, "account-a-unread", true);
    await f.auth(status("account-a", "user-b"));
    const b = await f.service.readClearConfirmation(f.a);
    assert.equal(b.status, "ready"); assert.equal(b.skipConfirmation, false);
    assert.deepEqual(await f.service.read(f.a), { status: "ready", unreadThreadIds: [] });
    assert.deepEqual(await f.service.setClearConfirmation(f.a, false, a.generation), { status: "unavailable" });
    await f.auth(status("account-b", "user-a"));
    assert.equal((await f.service.readClearConfirmation(f.a)).skipConfirmation, false);
    await f.auth(status("account-a", "user-a"));
    const restored = await f.service.readClearConfirmation(f.a);
    assert.equal(restored.skipConfirmation, true);
    assert.deepEqual(await f.service.read(f.a), { status: "ready", unreadThreadIds: ["account-a-unread"] });
    await f.auth({ authMethod: null, requiresOpenaiAuth: true });
    assert.deepEqual(await f.service.set(f.a, "after-logout", true), { status: "unavailable" });
    assert.deepEqual(await f.service.setClearConfirmation(f.a, false, restored.generation), { status: "unavailable" });
    assert.ok(f.deliveries.some(item => item.event.type === "retired"));
    assert.equal(JSON.stringify(f.deliveries).includes("source-only"), false);
  } finally { f.dispose(); }
});
