"use strict";
const test = require("node:test");
const { mock } = require("node:test");
const assert = require("node:assert/strict");
const { AppServerConnectionRegistry } = require("../../source-app-server-auth");
const { AccessInputs, AuthenticatedFetchError } = require("../../source-access-inputs");
// The copied native cache owns 60s GC timers; mock the test clock while keeping
// its production timeout manager unchanged.
test.before(() => mock.timers.enable({ apis: ["setTimeout"] }));
test.after(() => mock.timers.reset());
const deferred = () => { let resolve; const promise = new Promise(yes => { resolve = yes; }); return { promise, resolve }; };
const context = (accountId = "source-account", userId = "source-user", executionHostKey = "source-local") => ({ identity: { kind: "chatgpt", accountId, userId }, executionHostKey });
function fixture(fetch = async () => ({ accounts: [], default_account_id: null })) {
  const listeners = { principal: new Set(), notification: new Set(), state: new Set() };
  const listen = (kind, callback) => { listeners[kind].add(callback); return () => listeners[kind].delete(callback); };
  const local = { registerInternalAuthenticatedPrincipalChangeHandler: callback => listen("principal", callback), registerInternalNotificationHandler: callback => listen("notification", callback), registerInternalConnectionStateHandler: callback => listen("state", callback), readLocalChatGptAuth: async () => ({ status: "ready", data: null }) };
  const registry = new AppServerConnectionRegistry(); registry.addConnection("local", local);
  let current = context();
  const calls = [];
  const access = new AccessInputs(registry, local, async () => current, async (path, request) => { calls.push({ path, request }); return fetch(path, request); });
  return { access, local, registry, listeners, calls, setContext: value => { current = value; } };
}

test("source accounts/check requests exact endpoint/profile and uses native owner-scoped cache", async () => {
  const f = fixture();
  try {
    assert.deepEqual(await f.access.readAccounts("zh-CN"), { status: "ready", data: { accounts: [], default_account_id: null } });
    assert.equal(f.calls[0].path, "/wham/accounts/check");
    assert.deepEqual(f.calls[0].request.requestProfile, { kind: "codex", language: "zh-CN" });
    assert.equal(f.calls[0].request.signal instanceof AbortSignal, true);
    await f.access.readAccounts("zh-CN"); assert.equal(f.calls.length, 1);
    await f.access.readAccounts("en-US"); assert.equal(f.calls.length, 2);
    await f.access.readAccounts("zh-CN", true); assert.equal(f.calls.length, 3);
  } finally { f.access.dispose(); }
});

test("concurrent reads coalesce through the original QueryClient", async () => {
  const waiting = deferred();
  const f = fixture(() => waiting.promise);
  try {
    const first = f.access.readAccounts("en"); const second = f.access.readAccounts("en");
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.calls.length, 1);
    waiting.resolve({ accounts: [] });
    assert.deepEqual(await Promise.all([first, second]), [{ status: "ready", data: { accounts: [] } }, { status: "ready", data: { accounts: [] } }]);
  } finally { f.access.dispose(); }
});

test("replacing captured local connection aborts old requests and rejects arbitrary new owner", async () => {
  const waiting = deferred();
  const f = fixture(() => waiting.promise);
  const read = f.access.readAccounts("en");
  await new Promise(resolve => setImmediate(resolve));
  const signal = f.calls[0].request.signal;
  f.registry.addConnection("local", { ...f.local });
  assert.equal(signal.aborted, true);
  assert.deepEqual(await read, { status: "unavailable", reason: "retired" });
  assert.deepEqual(await f.access.readAccounts("en"), { status: "unavailable", reason: "connection" });
  waiting.resolve({ accounts: [] }); f.access.dispose();
});

test("post-request identity or execution-host changes retire the response", async () => {
  for (const changed of [context("other-account"), context("source-account", "other-user"), context("source-account", "source-user", "other-host")]) {
    const waiting = deferred(); const f = fixture(() => waiting.promise);
    const read = f.access.readAccounts("en");
    await new Promise(resolve => setImmediate(resolve));
    f.setContext(changed); waiting.resolve({ accounts: [] });
    assert.deepEqual(await read, { status: "unavailable", reason: "retired" });
    assert.equal(f.access.queryClient.getQueryCache().getAll().length, 0); f.access.dispose();
  }
});

test("source account event invalidates query/profile and notifies subscribers", async () => {
  const f = fixture(); const seen = [];
  const unlisten = f.access.subscribe(event => seen.push(event));
  const profile = { kind: "chatgpt-native", language: "en", deviceId: "source-device", accountId: "source-account" };
  try {
    assert.equal(await f.access.publishChatGptRequestProfile({ accountId: "source-account", userId: "source-user", profile }), true);
    const old = f.access.getChatGptReadInputs(context().identity);
    assert.equal(old.connection, f.local);
    await f.access.readAccounts("en");
    for (const callback of f.listeners.notification) callback({ method: "account/updated", params: { authMode: null } });
    await Promise.resolve();
    assert.equal(old.signal.aborted, true);
    assert.equal(f.access.getChatGptReadInputs(context().identity), null);
    assert.deepEqual(seen, [{ type: "identity" }]);
    await f.access.readAccounts("en"); assert.equal(f.calls.length, 2);
  } finally { unlisten(); f.access.dispose(); }
});

test("native schemas reject guessed identity and malformed account response", async () => {
  const f = fixture(async () => ({ accounts: [{ id: "only-id" }] }));
  try {
    const result = await f.access.readAccounts("en");
    assert.equal(result.status, "error"); assert.equal(result.httpStatus, null);
    assert.throws(() => f.access.readAccounts(12));
    await assert.rejects(f.access.publishChatGptRequestProfile({ accountId: "source-account", userId: "source-user", profile: { kind: "codex", language: "en" } }));
    assert.equal(await f.access.publishChatGptRequestProfile({ accountId: "unrelated-account", userId: "source-user", profile: { kind: "chatgpt-browser", deviceId: "fixture", language: "en" } }), false);
  } finally { f.access.dispose(); }
});

test("unsupported auth and absent identity produce source unavailable reasons without HTTP", async () => {
  const f = fixture();
  try {
    f.setContext(null); assert.deepEqual(await f.access.readAccounts("en"), { status: "unavailable", reason: "identity" });
    f.setContext({ identity: { kind: "execution-storage", authMode: "apikey" }, executionHostKey: "source-local" });
    assert.deepEqual(await f.access.readAccounts("en"), { status: "unavailable", reason: "unsupported-auth" });
    assert.equal(f.calls.length, 0);
  } finally { f.access.dispose(); }
});

test("source HTTP errors retain status and error code", async () => {
  const f = fixture(async () => { throw new AuthenticatedFetchError(409, "account_changed"); });
  try { assert.deepEqual(await f.access.readAccounts("en"), { status: "error", message: "Authenticated desktop fetch failed (409)", httpStatus: 409, errorCode: "account_changed" }); }
  finally { f.access.dispose(); }
});

test("workspace settings use exact encoded account and profile key with scoped invalidation", async () => {
  const f = fixture(async () => ({ beta_settings: {}, extra: "preserved-by-source-loose-schema" }));
  const profile = { kind: "codex", language: "en" }, input = { accountId: "source/a?", profile };
  try {
    assert.equal((await f.access.readWorkspaceSettings(input)).status, "ready");
    assert.equal(f.calls[0].path, "/accounts/source%2Fa%3F/settings");
    assert.deepEqual(f.calls[0].request.requestProfile, profile);
    await f.access.readWorkspaceSettings(input); assert.equal(f.calls.length, 1);
    await f.access.readWorkspaceSettings(input, true); assert.equal(f.calls.length, 2);
    await f.access.invalidateWorkspaceSettings("source/a?");
    await f.access.readWorkspaceSettings(input); assert.equal(f.calls.length, 3);
  } finally { f.access.dispose(); }
});

test("local auth read and disposal retain exact retirement semantics", async () => {
  const f = fixture(); const waiting = deferred(); f.local.readLocalChatGptAuth = () => waiting.promise;
  const read = f.access.readLocalChatGptAuth(); f.access.dispose();
  assert.deepEqual(await read, { status: "unavailable", reason: "retired" });
  assert.deepEqual(await f.access.readAccounts("en"), { status: "unavailable", reason: "retired" });
  assert.throws(() => f.access.subscribe(() => {}), /disposed/); waiting.resolve({ status: "ready", data: null });
});
