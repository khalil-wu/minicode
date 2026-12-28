"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { AppServerAuthOwner, AppServerConnectionRegistry } = require("../../source-app-server-auth");
const { LocalAccessContext, localExecutionHostKey } = require("../../source-access-context");
const deferred = () => { let resolve; const promise = new Promise(yes => { resolve = yes; }); return { promise, resolve }; };
const token = (accountId = "source-account", userId = "source-user") => `test.${Buffer.from(JSON.stringify({ exp: 9999999999, "https://api.openai.com/auth": { chatgpt_account_id: accountId, user_id: userId } })).toString("base64url")}.fixture`;
function fixture(read = async () => ({ authMethod: "chatgpt", authToken: token(), requiresOpenaiAuth: true })) {
  const requests = [];
  const owner = new AppServerAuthOwner({ transport: { ensureReady: async () => {}, sendInternalRequest: async message => { requests.push(message); return { result: await read() }; } } });
  const registry = new AppServerConnectionRegistry(); registry.addConnection("local", owner);
  const context = new LocalAccessContext(registry, owner);
  return { owner, registry, context, requests };
}

test("native local host key uses exact source hash and context identity is native getAuthStatus without loading another token cache", async () => {
  const f = fixture();
  try {
    const key = `local:${createHash("sha256").update('["local","local",null]').digest("hex")}`;
    assert.equal(localExecutionHostKey({ kind: "local", id: "local" }), key);
    assert.deepEqual(await f.context.getContext("local"), { identity: { kind: "chatgpt", accountId: "source-account", userId: "source-user" }, executionHostKey: key });
    assert.deepEqual(f.requests[0].params, { refreshToken: false, includeToken: true });
    assert.equal(f.owner.authTokenCache, null);
    assert.equal(await f.context.getContext("remote"), null);
  } finally { f.context.dispose(); }
});

test("source tL admits actual execution storage auth and rejects signed out or malformed ChatGPT claims", async () => {
  for (const [status, expected] of [
    [{ authMethod: "apikey" }, { kind: "execution-storage", authMode: "apikey" }],
    [{ authMethod: null, requiresOpenaiAuth: false }, { kind: "execution-storage", authMode: "none" }],
    [{ authMethod: null, requiresOpenaiAuth: true }, null],
    [{ authMethod: "chatgpt", authToken: "broken" }, null],
  ]) {
    const f = fixture(async () => status);
    try { assert.deepEqual((await f.context.getContext("local"))?.identity ?? null, expected); } finally { f.context.dispose(); }
  }
});

test("identity notification, captured-local replacement and disposal retire a response that arrives late", async () => {
  for (const retire of [f => f.owner.handleNotification({ method: "account/updated", params: { authMode: null } }), f => f.registry.addConnection("local", new AppServerAuthOwner({ transport: {} })), f => f.context.dispose()]) {
    const response = deferred(), f = fixture(() => response.promise);
    const read = f.context.getContext("local");
    await new Promise(resolve => setImmediate(resolve));
    retire(f);
    response.resolve({ authMethod: "chatgpt", authToken: token() });
    assert.equal(await read, null);
    f.context.dispose();
  }
});

test("captured context isCurrent retires on new identity or changed actual local transport key", async () => {
  const f = fixture();
  try {
    const captured = await f.context.captureContext("local");
    assert.equal(captured.isCurrent(), true);
    f.owner.setAuthTokenCache({ value: token("replacement-account"), expiresAtMs: 9999999999000 });
    assert.equal(captured.isCurrent(), false);
    const current = await f.context.captureContext("local");
    f.owner.hostConfig = { kind: "local", id: "local", websocket_url: "ws://localhost:1222" };
    assert.equal(current.isCurrent(), false);
  } finally { f.context.dispose(); }
});
