"use strict";

// No network, windows, microphones, native control, or product writes.
// Reads unchanged backend producer AST and desktop modules; all effects are fixtures.
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const crypto = require("node:crypto");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const root = path.resolve(__dirname, "../../../..");
const sha = value => crypto.createHash("sha256").update(value).digest("hex");
const backend = JSON.parse(execFileSync(path.join(root, ".venv/bin/python"), ["-B", path.join(__dirname, "desk016-backend-payload.py")], {
  cwd: root, encoding: "utf8", env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
}));
const source = fs.readFileSync(path.join(root, "desktop/realtime-voice-manager.js"), "utf8");
const timers = new Map();
let nextTimer = 0;
const moduleBox = { exports: {} };
vm.runInNewContext(source, {
  module: moduleBox, require: name => { assert.equal(name, "node:crypto"); return crypto; },
  URL, Buffer, AbortController, console,
  setTimeout: callback => { const id = ++nextTimer; timers.set(id, callback); return id; },
  clearTimeout: id => timers.delete(id),
});
const { stopBackendRealtimeViaWebSocket, stopBackendRealtimeSession } = moduleBox.exports;
const flush = () => new Promise(resolve => setImmediate(resolve));

async function localCase(name, frame, httpStatus = null) {
  let socket;
  const logs = [];
  class MemoryWebSocket {
    constructor(url, protocols) { this.url = url; this.protocols = protocols; this.readyState = 0; this.handlers = new Map(); socket = this; }
    addEventListener(type, handler) { this.handlers.set(type, handler); }
    removeEventListener(type) { this.handlers.delete(type); }
    send(text) { this.command = JSON.parse(text); }
    close() { this.readyState = 3; }
    emit(type, value) { this.handlers.get(type)?.(value); }
  }
  let state = "pending", resolution;
  const options = { apiBaseUrl: "http://memory.invalid", threadId: "memory-thread", WebSocketImpl: MemoryWebSocket, logger: text => logs.push(text) };
  const pending = (httpStatus === null
    ? stopBackendRealtimeViaWebSocket(options)
    : stopBackendRealtimeSession({ ...options, fetchImpl: async () => ({ ok: false, status: httpStatus }) }))
    .then(value => { state = "fulfilled"; resolution = value; }, error => { state = "rejected"; resolution = error.message; });
  await flush();
  socket.readyState = 1;
  socket.emit("open", {});
  const payload = structuredClone(frame);
  payload.client_command_id = socket.command.client_command_id;
  socket.emit("message", { data: JSON.stringify(payload) });
  await flush();
  const afterReceipt = state;
  if (state === "pending") {
    for (const callback of [...timers.values()]) callback();
  }
  await pending;
  return { name, afterReceipt, finalState: state, resolution, logs, sent: socket.command, received: payload };
}

function asarRead(archive, internal) {
  const fd = fs.openSync(archive, "r");
  try {
    const header = Buffer.alloc(16); fs.readSync(fd, header, 0, 16, 0);
    const json = Buffer.alloc(header.readUInt32LE(12)); fs.readSync(fd, json, 0, json.length, 16);
    let entry = JSON.parse(json.toString());
    for (const part of internal.split("/")) entry = entry.files[part];
    const data = Buffer.alloc(entry.size);
    fs.readSync(fd, data, 0, data.length, 8 + header.readUInt32LE(4) + Number(entry.offset));
    return data.toString();
  } finally { fs.closeSync(fd); }
}

async function referenceCase(shouldReject) {
  const main = asarRead("/Applications/ChatGPT.app/Contents/Resources/app.asar", ".vite/build/early-bootstrap-916-a10132c76362bf99.js");
  const start = main.indexOf("class eTx extends tu.TF{");
  const end = main.indexOf("class eTP extends", start);
  assert.ok(start >= 0 && end > start);
  const warnings = [], requests = [], releases = [];
  const callbackStart = main.indexOf("async({hostId:e,conversationId:t})=>{await this.appServerConnectionRegistry.getConnection(e).sendAppServerRequest(\"thread/realtime/stop\",{threadId:t})}");
  assert.ok(callbackStart >= 0);
  const callbackEnd = main.indexOf('},"darwin"', callbackStart) + 1;
  assert.ok(callbackEnd > callbackStart);
  const callback = vm.runInNewContext(`(${main.slice(callbackStart, callbackEnd)})`, {
    appServerConnectionRegistry: { getConnection: hostId => ({ sendAppServerRequest: async (method, params) => {
      requests.push({ hostId, method, params });
      if (shouldReject) throw new Error("memory-backend-refusal");
      return {};
    } }) },
  });
  const Coordinator = vm.runInNewContext(`(${main.slice(start, end)})`, {
    tu: { TF: class {} }, ty: { vB9: () => () => ({ warning: (message, details) => warnings.push({ message, error: details.sensitive.error.message }) }) },
    rR: crypto, eTC: { phase: "inactive" },
  });
  let broken;
  const controller = { dup() { return this; }, onRpcBroken(fn) { broken = fn; }, [Symbol.dispose]() {} };
  const source = { subscribe: () => () => {}, prepareLocalSession() {}, releaseLocalSession: (...args) => releases.push(args) };
  const { rpc } = Coordinator.create(source, callback);
  rpc.claim({ hostId: "local", conversationId: "memory-thread" }, controller, null, false);
  broken();
  await flush();
  assert.equal(requests.length, 1);
  assert.equal(releases.length, 1);
  assert.equal(warnings.length, shouldReject ? 1 : 0);
  return { shouldReject, requests, warnings, releases, classRangeUtf16: [start, end], callbackRangeUtf16: [callbackStart, callbackEnd], mainSha256: sha(main) };
}

(async () => {
  const success = backend.success.frames[0];
  const failure = backend.missingThread.frames[0];
  const cases = [
    await localCase("actual-success", success),
    await localCase("actual-error", failure),
    await localCase("http-404-actual-success", success, 404),
    await localCase("legacy-test-wrapper-control", { type: "command.result", data: { command: "thread/realtime/stop", level: "info", message: "", data: { conversation_id: "memory-thread" } } }),
  ];
  for (const row of cases.slice(0, 3)) {
    assert.equal(row.afterReceipt, "pending");
    assert.equal(row.finalState, "rejected");
    assert.match(row.resolution, /Timed out/);
  }
  assert.equal(cases[3].afterReceipt, "fulfilled");
  const httpSuccessControl = await stopBackendRealtimeSession({ apiBaseUrl: "http://memory.invalid", threadId: "memory-thread",
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ stopped: true, threadId: "memory-thread" }) }), WebSocketImpl: null });
  assert.equal(httpSuccessControl.ok, true);
  assert.equal(httpSuccessControl.transport, "http");
  assert.equal(timers.size, 0);
  const reference = [await referenceCase(false), await referenceCase(true)];
  console.log(JSON.stringify({ backend, cases, httpSuccessControl, reference, localSha256: sha(source), boundary: "Actual backend producer/serializer functions and full desktop module; memory runtime, socket, timer, and original RPC boundary. No audio/network/HTTP/Electron E2E. Successful backend close is not claimed to fail." }, null, 2));
})().catch(error => { console.error(error); process.exitCode = 1; });
