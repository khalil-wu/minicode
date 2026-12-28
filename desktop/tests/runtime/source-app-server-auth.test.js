"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { AppServerAuthOwner, AppServerConnectionRegistry, awaitWithSignal, tokenPrincipal, tokenExpiresAtMs } = require("../../source-app-server-auth");

const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const token = (claims = {}, exp = Math.floor(Date.now() / 1000) + 3600) => `test.${Buffer.from(JSON.stringify({ exp, "https://api.openai.com/auth": { chatgpt_account_id: "fixture-account", user_id: "fixture-user", ...claims } })).toString("base64url")}.fixture`;
function fixture(responses = []) {
  const requests = [];
  const transport = { ensureReady: async () => {}, sendInternalRequest: async (request, options) => {
    requests.push({ request, options });
    const response = responses.shift();
    return typeof response === "function" ? response() : await response;
  } };
  const backendAuth = { hasPendingAccountChange: false, changes: [], handlePrincipalChange(previous, current) { this.changes.push({ previous, current }); } };
  return { owner: new AppServerAuthOwner({ transport, backendAuth }), requests, backendAuth };
}

test("native principal parses account/user claims with source precedence and never uses profile email", () => {
  const value = token({ account_id: "alternate-account", chatgpt_user_id: "alternate-user" });
  assert.deepEqual(tokenPrincipal(value), { accountId: "fixture-account", userId: "fixture-user", expiresAtMs: tokenExpiresAtMs(value) });
  assert.equal(tokenPrincipal(`test.${Buffer.from(JSON.stringify({ exp: 123, "https://api.openai.com/profile": { email: "fixture@example.test" } })).toString("base64url")}.fixture`), null);
  for (const value of [null, "invalid", token({ user_id: 0 }), token({}, -1), token({}, 0.5), token({ chatgpt_account_id: "" })]) assert.equal(tokenPrincipal(value), null);
});

test("concurrent source auth reads use one native getAuthStatus and a cached fresh token", async () => {
  const pending = deferred();
  const value = token();
  const { owner, requests } = fixture([pending.promise]);
  const first = owner.getAuthToken({ refreshToken: false });
  const second = owner.getAuthToken({ refreshToken: false });
  await Promise.resolve(); await Promise.resolve();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].request.method, "getAuthStatus");
  assert.match(requests[0].request.id, /^desktop-auth:/);
  assert.deepEqual(requests[0].request.params, { includeToken: true, refreshToken: false });
  assert.deepEqual(requests[0].options, { timeoutMs: 30000 });
  pending.resolve({ result: { authMethod: "chatgpt", authToken: value } });
  assert.deepEqual(await Promise.all([first, second]), [value, value]);
  assert.equal(await owner.getAuthToken({ refreshToken: false }), value);
  assert.equal(requests.length, 1);
});

test("native API-key and signed-out modes cannot become desktop ChatGPT identity", async () => {
  for (const authMethod of ["apikey", "personalAccessToken", null]) {
    const { owner } = fixture([{ result: { authMethod, authToken: token() } }]);
    assert.equal(await owner.getAuthToken({ refreshToken: false }), null);
    assert.equal(owner.getCachedAuthenticatedPrincipal(), null);
  }
});

test("auth generation retires late token responses without overwriting the replacement owner", async () => {
  const pending = deferred();
  const { owner } = fixture([pending.promise]);
  const oldRead = owner.getAuthToken({ refreshToken: false });
  await Promise.resolve(); await Promise.resolve();
  owner.resetCachedAuthToken();
  const replacement = token({ user_id: "replacement-user" });
  owner.setAuthTokenCache({ expiresAtMs: tokenExpiresAtMs(replacement), value: replacement });
  pending.resolve({ result: { authMethod: "chatgpt", authToken: token() } });
  assert.equal(await oldRead, null);
  assert.equal(owner.getCachedAuthToken(), replacement);
  assert.equal(owner.authTokenGeneration, 1);
});

test("near-expiry token returns immediately and coalesces native background refresh", async () => {
  const pending = deferred();
  const { owner, requests } = fixture([pending.promise]);
  const expiring = token({}, Math.floor(Date.now() / 1000) + 100);
  owner.setAuthTokenCache({ value: expiring, expiresAtMs: tokenExpiresAtMs(expiring) });
  assert.equal(owner.getCachedAuthToken(), undefined);
  assert.equal(await owner.getAuthToken({ refreshToken: false }), expiring);
  assert.equal(await owner.getAuthToken({ refreshToken: false }), expiring);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].request.params.refreshToken, true);
  const refreshed = token();
  const refresh = owner.eagerAuthTokenRefreshPromise;
  pending.resolve({ result: { authMethod: "chatgptAuthTokens", authToken: refreshed } });
  await refresh;
  assert.equal(owner.getCachedAuthToken(), refreshed);
});

test("expired and explicit refresh reads await one forced native refresh", async () => {
  const pending = deferred();
  const { owner, requests } = fixture([pending.promise]);
  const expired = token({}, Math.floor(Date.now() / 1000) - 10);
  owner.setAuthTokenCache({ value: expired, expiresAtMs: tokenExpiresAtMs(expired) });
  const first = owner.getAuthToken({ refreshToken: false });
  const second = owner.getAuthToken({ refreshToken: true });
  await Promise.resolve(); await Promise.resolve();
  assert.equal(requests.length, 1);
  const value = token();
  pending.resolve({ result: { authMethod: "chatgpt", authToken: value } });
  assert.deepEqual(await Promise.all([first, second]), [value, value]);
});

test("late background refresh cannot replace a new cache object after an account change", async () => {
  const pending = deferred();
  const { owner } = fixture([pending.promise]);
  const expiring = token({}, Math.floor(Date.now() / 1000) + 100);
  owner.setAuthTokenCache({ value: expiring, expiresAtMs: tokenExpiresAtMs(expiring) });
  await owner.getAuthToken({ refreshToken: false });
  const refresh = owner.eagerAuthTokenRefreshPromise;
  owner.resetCachedAuthToken();
  const replacement = token({ chatgpt_account_id: "replacement-account" });
  owner.setAuthTokenCache({ value: replacement, expiresAtMs: tokenExpiresAtMs(replacement) });
  pending.resolve({ result: { authMethod: "chatgpt", authToken: token() } });
  await refresh;
  assert.equal(owner.getCachedAuthToken(), replacement);
});

test("source request principal rejects pending changes and generation changes during load", async () => {
  const pending = deferred();
  const { owner, requests, backendAuth } = fixture([pending.promise]);
  backendAuth.hasPendingAccountChange = true;
  assert.equal(await owner.getRequestAuthenticatedPrincipal(), null);
  assert.equal(requests.length, 0);
  backendAuth.hasPendingAccountChange = false;
  const read = owner.getRequestAuthenticatedPrincipal();
  await Promise.resolve(); await Promise.resolve();
  owner.resetCachedAuthToken();
  pending.resolve({ result: { authMethod: "chatgpt", authToken: token() } });
  assert.equal(await read, null);
});

test("local authentication expiration read is token-free and generation-owned", async () => {
  const value = token();
  const { owner, requests } = fixture([{ result: { authMethod: "chatgpt", authToken: value } }]);
  assert.deepEqual(await owner.readLocalChatGptAuth(), { status: "ready", data: { expiresAtMs: tokenExpiresAtMs(value) } });
  assert.deepEqual(requests[0].request.params, { includeToken: true, refreshToken: false });
  assert.equal(owner.authTokenCache, null);
  const pending = deferred();
  const second = fixture([pending.promise]);
  const read = second.owner.readLocalChatGptAuth();
  await Promise.resolve(); await Promise.resolve();
  second.owner.resetCachedAuthToken();
  pending.resolve({ result: { authMethod: "chatgpt", authToken: value } });
  assert.deepEqual(await read, { status: "unavailable", reason: "retired" });
});

test("local authentication rejects unsupported mode and expired native auth", async () => {
  for (const result of [{ authMethod: "apikey", authToken: token() }, { authMethod: "chatgpt", authToken: token({}, 1) }, { authMethod: null }]) {
    const { owner } = fixture([{ result }]);
    assert.deepEqual(await owner.readLocalChatGptAuth(), { status: "ready", data: null });
  }
});

test("source auth notification invalidates before listeners and preserves account-mode event", () => {
  const { owner } = fixture();
  owner.setAuthTokenCache({ value: token(), expiresAtMs: Date.now() + 3600000 });
  const seen = [];
  owner.registerInternalNotificationHandler(event => { seen.push({ event, generation: owner.authTokenGeneration, token: owner.getCachedAuthToken() }); }, { methods: ["account/updated"] });
  owner.handleNotification({ method: "thread/started", params: {} });
  const event = { method: "account/updated", params: { authMode: null } };
  owner.handleNotification(event);
  assert.deepEqual(seen, [{ event, generation: 1, token: undefined }]);
});

test("source registry replacement reports removed then added and captured local remains distinct", () => {
  const registry = new AppServerConnectionRegistry();
  const local = { setSystemSuspended: suspended => { local.suspended = suspended; } };
  registry.addConnection("local", local);
  const events = [];
  const dispose = registry.subscribe(event => events.push(event));
  const remote = { setSystemSuspended() {} };
  registry.addConnection("remote", remote);
  const replacement = { setSystemSuspended: suspended => { replacement.suspended = suspended; } };
  registry.setSystemSuspended(true);
  registry.addConnection("local", replacement);
  assert.deepEqual(events.map(({ type, hostId }) => [type, hostId]), [["added", "local"], ["added", "remote"], ["removed", "local"], ["added", "local"]]);
  assert.equal(registry.getConnection("local"), replacement);
  assert.notEqual(registry.getConnection("local"), local);
  assert.equal(replacement.suspended, true);
  dispose(); registry.removeConnection("local");
  assert.equal(events.length, 4);
  assert.throws(() => registry.getConnection("local"), /not found/);
});

test("native signal wrapper retires an in-flight response on abort", async () => {
  const pending = deferred();
  const controller = new AbortController();
  const read = awaitWithSignal(pending.promise, controller.signal);
  controller.abort(new DOMException("Authenticated principal changed", "AbortError"));
  await assert.rejects(read, { name: "AbortError" });
  pending.resolve("late");
});
