"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");
const { NativeStdioTransport, AppServerAuthOwner, BackendAuthOwner } = require("../../source-app-server-auth");
const turn = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
function wireFixture(t, initializeError = false) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "source-app-server-wire-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const script = path.join(directory, "server.cjs");
  fs.writeFileSync(script, `const rl=require('readline').createInterface({input:process.stdin});rl.on('line',line=>{const m=JSON.parse(line);if(m.method==='initialize')console.log(JSON.stringify({id:m.id,${initializeError ? "error:{code:-1,message:'Fixture initialize rejected'}" : "result:{userAgent:'fixture-wire',capabilities:m.params.capabilities,clientInfo:m.params.clientInfo}"}}));else if(m.method==='wait')return;else if(m.method==='exit')process.exit(19);else if(m.method==='notify')console.log(JSON.stringify({method:'account/updated',params:{authMode:null}}));else if(m.id!=null)console.log(JSON.stringify({id:m.id,result:m.params}));});rl.on('close',()=>process.exit(0));`);
  const events = [];
  const transport = new NativeStdioTransport({ executablePath: process.execPath, args: [script], cwd: directory, env: { PATH: process.env.PATH }, clientInfo: { name: "Codex Desktop", title: "Codex Desktop", version: "fixture" }, onNotification: event => events.push(event), onConnectionState: state => events.push(state) });
  t.after(() => transport.dispose());
  return { transport, events, directory };
}

test("stdio initialize coalesces, preserves source client identity and forwards real wire notifications", async t => {
  const { transport, events } = wireFixture(t);
  const first = transport.ensureReady(), second = transport.ensureReady();
  assert.equal(first, second);
  await first;
  assert.deepEqual(transport.initializeResult.clientInfo, { name: "Codex Desktop", title: "Codex Desktop", version: "fixture" });
  assert.deepEqual(transport.initializeResult.capabilities, { explicitGatewayOauth: true, experimentalApi: true, requiredHumanApproval: true });
  assert.deepEqual(await transport.sendInternalRequest({ id: 1, method: "echo", params: { owned: true } }), { id: 1, result: { owned: true } });
  await transport.sendInternalRequest({ id: "notify", method: "notify" }, { timeoutMs: 10 }).catch(() => {});
  assert.deepEqual(events.slice(0, 2), ["connecting", "connected"]);
  assert.deepEqual(events.at(-1), { method: "account/updated", params: { authMode: null } });
  await transport.dispose();
  assert.deepEqual(transport.lastExit, { code: 0, signal: null });
  assert.equal(transport.pending.size, 0);
  await assert.rejects(transport.ensureReady(), /closed/);
});

test("failed initialization retires and kills its child before a new owned connection can succeed", async t => {
  const { transport, events } = wireFixture(t, true);
  const ready = transport.ensureReady();
  const child = transport.child;
  const exited = new Promise(resolve => child.once("exit", (code, signal) => resolve({ code, signal })));
  await assert.rejects(ready, /initialize rejected/);
  assert.equal(transport.child, null);
  assert.equal(transport.pending.size, 0);
  assert.equal(events.at(-1), "disconnected");
  const result = await exited;
  assert.equal(result.signal, "SIGTERM");
  assert.equal(transport.ready, null);
});

test("a missing executable has no exit event and does not hold shutdown or a new connection open", async t => {
  const { transport, events, directory } = wireFixture(t);
  transport.executablePath = path.join(directory, "missing-executable");
  await assert.rejects(transport.ensureReady(), { code: "ENOENT" });
  assert.equal(transport.children.size, 0);
  assert.equal(transport.pending.size, 0);
  assert.equal(transport.child, null);
  transport.executablePath = process.execPath;
  await transport.ensureReady();
  await transport.dispose();
  assert.deepEqual(events, ["connecting", "disconnected", "connecting", "connected", "disconnected"]);
});

test("exit before stdout EOF preserves a trailing response and account event, rejecting only unanswered work", async () => {
  const events = [];
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
  });
  const transport = new NativeStdioTransport({
    executablePath: process.execPath, spawnProcess: () => child,
    onNotification: message => events.push(message.method), onConnectionState: state => events.push(state),
  });
  const ready = transport.ensureReady();
  const init = JSON.parse(child.stdin.read().toString());
  child.stdout.write(JSON.stringify({ id: init.id, result: {} }) + "\n");
  await ready;
  const reply = transport.sendInternalRequest({ id: "final", method: "account/read" });
  const unanswered = assert.rejects(transport.sendInternalRequest({ id: "missing", method: "getAuthStatus" }), /closed/);
  child.emit("exit", 19, null);
  child.stdout.end('{"id":"final","result":{"account":null}}\n{"method":"account/updated","params":{"authMode":null}}\n');
  assert.deepEqual(await reply, { id: "final", result: { account: null } });
  await unanswered;
  assert.deepEqual(events, ["connecting", "connected", "account/updated", "disconnected"]);
  assert.equal(transport.lastExit.code, 19);
  assert.equal(transport.pending.size, 0);
  assert.equal(transport.children.size, 0);
  await transport.dispose();
});

test("duplicate IDs, request timeout, child death and disposal reject pending work without accepting stale responses", async t => {
  const { transport } = wireFixture(t);
  await transport.ensureReady();
  const pending = transport.sendInternalRequest({ id: "pending", method: "wait" });
  const rejected = assert.rejects(pending, /closed/);
  await assert.rejects(transport.sendInternalRequest({ id: "pending", method: "echo" }), /Duplicate/);
  await assert.rejects(transport.sendInternalRequest({ id: "short", method: "wait" }, { timeoutMs: 5 }), /timed out: wait/);
  const exit = transport.sendInternalRequest({ id: "death", method: "exit" });
  await assert.rejects(exit, /closed/); await rejected;
  assert.equal(transport.lastExit.code, 19);
  assert.equal(transport.pending.size, 0);
  await transport.ensureReady();
  const disposal = transport.sendInternalRequest({ id: "disposal", method: "wait" });
  const disposed = assert.rejects(disposal, /closed/);
  await transport.dispose(); await disposed;
  assert.deepEqual(transport.lastExit, { code: 0, signal: null });
});

test("native account changes retire auth before dispatch and release all waiters on failed completion or reset", async () => {
  const request = deferred(), responses = [];
  const transport = { ensureReady: async () => {}, sendInternalRequest: async message => { responses.push(message); return request.promise; } };
  const owner = new AppServerAuthOwner({ transport });
  const oldSignal = owner.getBackendAuthSignal();
  const login = owner.sendInternalRequest({ id: "native-login", method: "account/login/start", params: {} });
  assert.equal(owner.backendAuth.hasPendingAccountChange, true);
  assert.equal(oldSignal.aborted, true);
  assert.equal(oldSignal.reason.loginStarted, true);
  assert.equal(await owner.getRequestAuthenticatedPrincipal(), null);
  const waiter = owner.getPendingAccountChange();
  request.resolve({ error: { code: 401, message: "not available" } });
  await login; await waiter;
  assert.equal(owner.backendAuth.hasPendingAccountChange, false);
  assert.equal(owner.authTokenGeneration, 2);
  owner.backendAuth.beginAccountChange("switch", "account/sessions/switch");
  const resetting = owner.getPendingAccountChange();
  owner.backendAuth.reset(); await resetting;
  assert.equal(owner.backendAuth.hasPendingAccountChange, false);
  assert.deepEqual(responses.map(x => x.method), ["account/login/start"]);
});

test("source routing schemas accept eu_cr, strip unowned fields and reject non-origin backend routing", async () => {
  const token = `test.${Buffer.from(JSON.stringify({ exp: 9999999999, "https://api.openai.com/auth": { chatgpt_account_id: "source-account", user_id: "source-user" } })).toString("base64url")}.fixture`;
  let origin = "https://eu.chatgpt.com";
  const client = { getAuthToken: async () => token, sendAppServerExtensionRequest: async method => method === "account/read" ? { account: { type: "chatgpt", email: "display-only" }, workspaceRouting: { chatgptAccountId: "source-account", backendOrigin: origin, accountRoutingOverride: "eu_cr", guessedOwner: true } } : { requirements: null } };
  const owner = new BackendAuthOwner(client, () => {});
  assert.deepEqual((await owner.get(false)).routing.workspace, { chatgptAccountId: "source-account", backendOrigin: "https://eu.chatgpt.com", accountRoutingOverride: "eu_cr" });
  for (origin of ["http://localhost:8000", "https://eu.chatgpt.com/", "https://eu.chatgpt.com/backend-api"]) {
    owner.invalidate();
    await assert.rejects(owner.get(false), /Invalid workspace routing/);
  }
  owner.reset(); await turn();
});

test("native structured government-workspace discovery errors remain cached until the authentication owner retires", async () => {
  const token = `test.${Buffer.from(JSON.stringify({ exp: 9999999999, "https://api.openai.com/auth": { chatgpt_account_id: "source-account", user_id: "source-user" } })).toString("base64url")}.fixture`;
  const requests = [];
  const owner = new AppServerAuthOwner({ transport: { ensureReady: async () => {}, sendInternalRequest: async request => {
    requests.push(request.method);
    if (request.method === "getAuthStatus") return { result: { authMethod: "chatgpt", authToken: token } };
    if (request.method === "account/read") return { error: { code: 432, message: "Government workspace required", data: { reason: "governmentWorkspaceRequired", action: "relogin" } } };
    return { result: { requirements: null } };
  } } });
  const checkError = error => error.code === 432 && error.data?.reason === "governmentWorkspaceRequired";
  await assert.rejects(owner.getBackendRequestAuth({ refreshToken: false }), checkError);
  await assert.rejects(owner.getBackendRequestAuth({ refreshToken: false }), checkError);
  assert.equal(requests.filter(method => method === "account/read").length, 1);
  owner.backendAuth.invalidate();
  await assert.rejects(owner.getBackendRequestAuth({ refreshToken: false }), checkError);
  assert.equal(requests.filter(method => method === "account/read").length, 2);
  owner.backendAuth.reset();
});
