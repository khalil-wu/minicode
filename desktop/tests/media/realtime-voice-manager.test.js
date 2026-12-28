"use strict";
const { desktopRoot, requireDesktop } = require("../support/desktop");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const {
  RealtimeVoiceManager,
  VOICE_CONTROL_CHANNEL,
  resolveBackendWsUrl,
  buildBackendWsSubprotocols,
  stopBackendRealtimeViaWebSocket,
  stopBackendRealtimeSession,
} = require("../../realtime-voice-manager");
const bridge = require("../../embedded-browser-bridge");

function fixture() {
  const sent = [], waiters = [], records = [], connections = [];
  let focused = null;
  const add = (id, remoteHostId = null) => {
    const record = { windowInstanceId: id, windowOwnerId: id + "-owner", windowBindingToken: id + "-binding", remoteHostId };
    record.window = { destroyed: false, isDestroyed() { return this.destroyed; }, isFocused: () => focused === record,
      webContents: { send(channel, request) {
        sent.push({ record, channel, request });
        const index = waiters.findIndex(waiter => waiter.record === record && waiter.type === request.type);
        if (index >= 0) waiters.splice(index, 1)[0].resolve(request);
      } } };
    records.push(record);
    return record;
  };
  const original = add("window-A"); focused = original;
  const windows = {
    getMainWindows: () => records.filter(record => !record.window.destroyed).map(record => record.window),
    getWindowRecord: window => records.find(record => record.window === window),
    getFocusedMainWindow: () => focused?.window || original.window,
    focusMainWindow: window => { focused = windows.getWindowRecord(window); },
    async createNewWindow(options) {
      const record = add("created-" + records.length, options.remoteHostId);
      record.runtime = options.runtime;
      queueMicrotask(() => manager.ready(record, { connected: true }));
      return record.window;
    },
  };
  const manager = new RealtimeVoiceManager({ windowManager: windows, platform: "win32",
    getRemoteDesktop: () => ({ async connect(id) { connections.push(id); return { runtime: () => ({ host: id }) }; } }) });
  manager.ready(original, { connected: true });
  const claim = manager.claim(original, { threadId: "A" });
  manager.update(original, { claimId: claim.claimId, phase: "active" });
  const payload = (tool, args = {}, value = claim) => ({ tool, arguments: args, call_id: "model-request",
    claim_id: value.claimId, host_id: value.hostId, conversation_id: manager.active.threadId });
  const next = (record, type) => {
    const existing = sent.find(entry => entry.record === record && entry.request.type === type && !entry.read);
    if (existing) { existing.read = true; return Promise.resolve(existing.request); }
    return new Promise(resolve => waiters.push({ record, type, resolve(request) {
      sent.find(entry => entry.request === request).read = true; resolve(request);
    } }));
  };
  const reply = (record, request, value, error) => manager.reply(record, { ...request, value, error });
  return { manager, original, claim, records, connections, sent, next, reply, payload, add,
    focus: record => { focused = record; } };
}

test("capture requires the exact live claim and actual foreground before and after the renderer reply", { timeout: 5000 }, async () => {
  const f = fixture(), signal = new AbortController().signal;
  await assert.rejects(f.manager.executeControl({ ...f.payload("capture_screen_context"), conversation_id: "B" }, f.original, signal), /original active task/);
  f.focus(null);
  await assert.rejects(f.manager.executeControl(f.payload("capture_screen_context"), f.original, signal), /foreground/);
  f.focus(f.original);
  const capture = f.manager.executeControl(f.payload("capture_screen_context"), f.original, signal);
  const request = await f.next(f.original, "capture");
  const page = { page: "settings", rightSidebarVisible: false, rightPanelTabs: [] };
  assert.throws(() => f.reply(f.original, { ...request, callId: "wrong-request" }, page), /original request/);
  const foreign = f.add("foreign");
  assert.throws(() => f.reply(foreign, request, page), /original request/);
  f.focus(null);
  f.reply(f.original, request, page);
  await assert.rejects(capture, /foreground page changed/);
  f.focus(f.original);
  const actual = f.manager.executeControl(f.payload("capture_screen_context"), f.original, signal);
  f.reply(f.original, await f.next(f.original, "capture"), page);
  assert.deepEqual(await actual, page);
});

for (const action of ["stop", "cancel", "window"]) test(`capture rejects late results after actual ${action}`, { timeout: 5000 }, async () => {
  const f = fixture(), abort = new AbortController();
  const capture = f.manager.executeControl(f.payload("capture_screen_context"), f.original, abort.signal);
  const checked = assert.rejects(capture, /ended|cancelled|available/);
  const request = await f.next(f.original, "capture");
  if (action === "stop") f.manager.update(f.original, { claimId: f.claim.claimId, phase: "stopping" });
  if (action === "cancel") abort.abort(new Error("Original request cancelled"));
  if (action === "window") f.manager.releaseWindow(f.original.windowInstanceId);
  await checked;
  assert.equal(f.reply(f.original, request, { page: "thread" }), false);
  assert.equal(f.manager.requests.size, 0);
});

test("a retired claim cannot release the replacement call", () => {
  const f = fixture();
  f.manager.release(f.original, { claimId: f.claim.claimId });
  const replacement = f.manager.claim(f.original, { threadId: "B" });
  assert.throws(() => f.manager.release(f.original, { claimId: f.claim.claimId }), /no longer active/);
  assert.equal(f.manager.active.claimId, replacement.claimId);
});

async function finishTransfer(f, promise, record, threadId) {
  const prepare = await f.next(record, "prepare");
  f.reply(record, prepare, { prepared: true, capability: { model: "actual-target-model" } });
  const stop = await f.next(f.manager.active.record, "stop");
  const old = f.manager.active;
  f.manager.update(old.record, { claimId: old.claimId, phase: "stopping" });
  f.manager.release(old.record, { claimId: old.claimId });
  f.reply(old.record, stop, { stopped: true, mediaReleased: true });
  const start = await f.next(record, "start");
  assert.equal(start.threadId, threadId);
  assert.deepEqual(start.capability, { model: "actual-target-model" });
  const targetClaim = f.manager.claim(record, { threadId, transferId: start.transferId });
  f.manager.update(record, { claimId: targetClaim.claimId, phase: "active" });
  f.reply(record, start, { started: true });
  assert.deepEqual(await promise, { transferred: true, hostId: record.remoteHostId || "local", threadId });
  return { targetClaim, start };
}

test("transfer waits for media/stop and actual target start; return restores the original locator", { timeout: 5000 }, async () => {
  const f = fixture(), signal = new AbortController().signal;
  let complete = false;
  const transfer = f.manager.executeControl(f.payload("transfer_voice_call", { threadId: "B", context: "Actual handoff" }), f.original, signal)
    .then(value => { complete = true; return value; });
  const prepare = await f.next(f.original, "prepare");
  assert.equal(f.manager.active.threadId, "A"); assert.equal(complete, false);
  f.reply(f.original, prepare, { prepared: true, capability: {} });
  const stop = await f.next(f.original, "stop");
  assert.equal(f.sent.some(entry => entry.request.type === "start"), false);
  f.manager.release(f.original, { claimId: f.claim.claimId });
  f.reply(f.original, stop, { stopped: true, mediaReleased: true });
  const start = await f.next(f.original, "start");
  assert.equal(start.context, "Actual handoff"); assert.equal(complete, false);
  const targetClaim = f.manager.claim(f.original, { threadId: "B", transferId: start.transferId });
  assert.equal(complete, false);
  f.manager.update(f.original, { claimId: targetClaim.claimId, phase: "active" });
  f.reply(f.original, start, { started: true });
  assert.deepEqual(await transfer, { transferred: true, hostId: "local", threadId: "B" });
  const returning = f.manager.executeControl(f.payload("transfer_voice_call", { return: true }, targetClaim), f.original, signal);
  await finishTransfer(f, returning, f.original, "A");
  assert.equal(f.manager.active.previous, null);
});

for (const failure of ["prepare", "stop", "start"]) test(`real ${failure} failure never becomes transferred success`, { timeout: 5000 }, async () => {
  const f = fixture(), signal = new AbortController().signal;
  const transfer = f.manager.executeControl(f.payload("transfer_voice_call", { threadId: "B" }), f.original, signal);
  const checked = assert.rejects(transfer, /Actual .* failure|no media release/);
  const prepare = await f.next(f.original, "prepare");
  f.reply(f.original, prepare, failure === "prepare" ? undefined : { prepared: true, capability: {} }, failure === "prepare" ? "Actual prepare failure" : undefined);
  if (failure !== "prepare") {
    const stop = await f.next(f.original, "stop");
    if (failure === "stop") f.reply(f.original, stop, { stopped: false, mediaReleased: true });
    else {
      f.manager.release(f.original, { claimId: f.claim.claimId });
      f.reply(f.original, stop, { stopped: true, mediaReleased: true });
      const start = await f.next(f.original, "start");
      f.reply(f.original, start, undefined, "Actual start failure");
    }
  }
  await checked;
  assert.equal(f.manager.transfer, null);
  if (failure === "prepare") assert.equal(f.manager.active.claimId, f.claim.claimId);
  if (failure === "stop") assert.equal(f.sent.some(entry => entry.request.type === "start"), false);
});

test("a start reply alone cannot fabricate a target active receipt", { timeout: 5000 }, async () => {
  const f = fixture(), signal = new AbortController().signal;
  const transfer = f.manager.executeControl(f.payload("transfer_voice_call", { threadId: "B" }), f.original, signal);
  const checked = assert.rejects(transfer, /did not start/);
  f.reply(f.original, await f.next(f.original, "prepare"), { prepared: true, capability: {} });
  const stop = await f.next(f.original, "stop");
  f.manager.release(f.original, { claimId: f.claim.claimId });
  f.reply(f.original, stop, { stopped: true, mediaReleased: true });
  f.reply(f.original, await f.next(f.original, "start"), { started: true });
  await checked;
});

test("cross-host transfer uses the connected host runtime and target's real renderer", { timeout: 5000 }, async () => {
  const f = fixture();
  const transfer = f.manager.executeControl(f.payload("transfer_voice_call", { threadId: "remote-task", hostId: "ssh-actual" }), f.original, new AbortController().signal);
  await new Promise(setImmediate);
  const target = f.records[1];
  assert.deepEqual(f.connections, ["ssh-actual"]);
  assert.deepEqual(target.runtime, { host: "ssh-actual" });
  await finishTransfer(f, transfer, target, "remote-task");
  assert.equal(f.manager.active.hostId, "ssh-actual");
});

test("cancelled transfer never starts its prepared destination", { timeout: 5000 }, async () => {
  const f = fixture(), abort = new AbortController();
  const transfer = f.manager.executeControl(f.payload("transfer_voice_call", { threadId: "B" }), f.original, abort.signal);
  const checked = assert.rejects(transfer, /cancelled/);
  await f.next(f.original, "prepare");
  abort.abort(new Error("Original request cancelled"));
  await checked;
  assert.equal(f.manager.active.claimId, f.claim.claimId);
  assert.equal(f.sent.some(entry => entry.request.type === "stop" || entry.request.type === "start"), false);
});

test("starting transfer revokes pending capture and blocks new capture throughout target preflight", { timeout: 5000 }, async () => {
  const f = fixture(), signal = new AbortController().signal;
  const capture = f.manager.executeControl(f.payload("capture_screen_context"), f.original, signal);
  const revoked = assert.rejects(capture, /before screen context arrived/);
  await f.next(f.original, "capture");
  const transfer = f.manager.executeControl(f.payload("transfer_voice_call", { threadId: "B" }), f.original, signal);
  const failed = assert.rejects(transfer, /actual preflight rejected/);
  await revoked;
  const prepare = await f.next(f.original, "prepare");
  await assert.rejects(f.manager.executeControl(f.payload("capture_screen_context"), f.original, signal), /during voice transfer/);
  f.reply(f.original, prepare, undefined, "actual preflight rejected");
  await failed;
});

test("original window retirement cancels a transfer waiting for the target renderer to become ready", { timeout: 5000 }, async () => {
  const f = fixture(), target = f.add("not-ready-target", "ssh-pending");
  const transfer = f.manager.executeControl(f.payload("transfer_voice_call", { threadId: "remote-task", hostId: "ssh-pending" }), f.original, new AbortController().signal);
  const checked = assert.rejects(transfer, /no longer available/);
  await new Promise(setImmediate);
  assert.equal(f.manager.readyWaiters.size, 1);
  f.manager.releaseWindow(f.original.windowInstanceId);
  await checked;
  f.manager.ready(target, { connected: true });
  assert.equal(f.manager.readyWaiters.size, 0);
  assert.equal(f.sent.some(entry => entry.request.type === "prepare"), false);
});

test("a native renderer send error leaves no pending request behind", async () => {
  const f = fixture();
  f.original.window.webContents.send = () => { throw new Error("Actual renderer gone"); };
  await assert.rejects(f.manager.executeControl(f.payload("capture_screen_context"), f.original, new AbortController().signal), /Actual renderer gone/);
  assert.equal(f.manager.requests.size, 0);
});

test("voice control uses the authenticated original bridge window and remote-host token", { timeout: 5000 }, async () => {
  const f = fixture();
  const remote = f.add("remote", "ssh-real");
  const calls = [];
  bridge.init({ token: "local-private", getWindowRecordByInstanceId: id => f.records.find(record => record.windowInstanceId === id),
    voiceManager: { executeControl(payload, record, signal) { signal.throwIfAborted(); calls.push({ payload, record }); return { page: "home" }; } } });
  const host = { ready: { bridge_token: "remote-private" } };
  bridge.registerRemoteHost("ssh-real", host);
  const endpoint = await bridge.start();
  const request = (token, binding = remote.windowBindingToken) => fetch(endpoint + "/v1/voice-control", { method: "POST",
    headers: { authorization: "Bearer " + token }, body: JSON.stringify({ window_instance_id: remote.windowInstanceId,
      window_owner_id: remote.windowOwnerId, window_binding_token: binding, tool: "capture_screen_context" }) });
  try {
    assert.equal((await request("renderer-token")).status, 401);
    assert.equal((await request("local-private")).status, 403);
    assert.equal((await request("remote-private", "other-window")).status, 403);
    assert.equal(calls.length, 0);
    const response = await request("remote-private");
    assert.deepEqual(await response.json(), { ok: true, value: { page: "home" } });
    assert.equal(calls[0].record, remote);
  } finally { bridge.unregisterRemoteHost("ssh-real", host); await bridge.stop(); }
});

test("disconnecting the actual HTTP request cancels its native renderer request", { timeout: 5000 }, async () => {
  const f = fixture(), abort = new AbortController();
  bridge.init({ token: "original-native", voiceManager: f.manager,
    getWindowRecordByInstanceId: id => f.records.find(record => record.windowInstanceId === id) });
  const endpoint = await bridge.start();
  try {
    const response = fetch(endpoint + "/v1/voice-control", { method: "POST", signal: abort.signal,
      headers: { authorization: "Bearer original-native" }, body: JSON.stringify({ ...f.payload("capture_screen_context"),
        window_instance_id: f.original.windowInstanceId, window_owner_id: f.original.windowOwnerId, window_binding_token: f.original.windowBindingToken }) });
    const rejected = assert.rejects(response, /abort/i);
    const capture = await f.next(f.original, "capture");
    abort.abort();
    const cancel = await f.next(f.original, "cancel");
    await rejected;
    assert.equal(cancel.requestId, capture.requestId);
    assert.equal(f.manager.requests.size, 0);
    assert.equal(f.reply(f.original, capture, { page: "thread" }), false);
  } finally { await bridge.stop(); }
});

test("real preload and declared main-frame IPC reach native claim, request, reply and cleanup", async () => {
  const f = fixture(), handlers = new Map(), listeners = new Map();
  f.manager.release(f.original, { claimId: f.claim.claimId });
  const contents = f.original.window.webContents;
  contents.mainFrame = { url: "" };
  const event = { sender: contents, senderFrame: contents.mainFrame };
  const moduleBox = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "ipc-handlers.js"), "utf8"), { module: moduleBox, process, console,
    require: name => name === "electron" ? { ipcMain: { on() {}, handle: (channel, handler) => handlers.set(channel, handler) } } : requireDesktop(name) });
  moduleBox.exports.init({ getWindowForSender: sender => sender === contents ? f.original.window : null,
    getWindowRecord: window => f.records.find(record => record.window === window), realtimeVoiceManager: f.manager });
  moduleBox.exports.registerIpcHandlers();
  let runtime;
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "preload.js"), "utf8"), { require: () => ({
    ipcRenderer: { on: (channel, listener) => listeners.set(channel, listener), removeListener: channel => listeners.delete(channel), sendSync: () => ({}),
      invoke: async (channel, ...args) => handlers.get(channel)(event, ...args) },
    contextBridge: { exposeInMainWorld: (_key, value) => { runtime = value; } } }),
    process: { env: {}, argv: [], contextIsolated: true, platform: "win32", arch: "x64" }, window: {}, console });
  const voice = runtime.desktop.realtimeVoice;
  const original = await voice.claim({ threadId: "A" });
  await voice.update({ claimId: original.claimId, phase: "active" });
  await voice.ready({ connected: true });
  const remove = voice.onRequest(request => {
    assert.equal(request.callId, "actual-preload-model-call");
    void voice.reply({ ...request, value: { page: "settings", rightSidebarVisible: false, rightPanelTabs: [] } });
  });
  contents.send = (channel, request) => listeners.get(channel)({}, request);
  const page = await f.manager.executeControl({ ...f.payload("capture_screen_context", {}, original), call_id: "actual-preload-model-call" }, f.original, new AbortController().signal);
  assert.deepEqual(page, { page: "settings", rightSidebarVisible: false, rightPanelTabs: [] });
  assert.throws(() => handlers.get("minicode:realtimeVoice:claim")({ sender: contents, senderFrame: {} }, { threadId: "foreign" }), { code: "ERR_UNTRUSTED_IPC_SENDER" });
  remove();
  await voice.update({ claimId: original.claimId, phase: "stopping" });
  await voice.release({ claimId: original.claimId });
  assert.equal(f.manager.active, null);
});


test("transfer with handoff context refuses a pre-v3 destination before stopping the original", { timeout: 5000 }, async () => {
  const f = fixture(), signal = new AbortController().signal;
  const transfer = f.manager.executeControl(f.payload("transfer_voice_call", { threadId: "B", context: "Actual handoff" }), f.original, signal);
  const checked = assert.rejects(transfer, /cannot receive handoff context/);
  f.reply(f.original, await f.next(f.original, "prepare"), { prepared: true, capability: { version: "v2" } });
  await checked;
  assert.equal(f.manager.transfer, null);
  assert.equal(f.manager.active.claimId, f.claim.claimId);
});

test("DTX-08 & W11DESK-12: cross-platform screenContextEnabled, transfer stop rollback, orphan cleanup, remote disconnect, controlActive, and dictation auto-mute", { timeout: 5000 }, async () => {
  const sent = [];
  const orphanedStops = [];
  let screenContextEnabled = true;
  const records = [];
  let focused = null;
  const addWin = (id, remoteHostId = null) => {
    const record = { windowInstanceId: id, windowOwnerId: id + "-owner", windowBindingToken: id + "-tok", remoteHostId };
    record.window = {
      destroyed: false,
      isDestroyed() { return this.destroyed; },
      isFocused: () => focused === record,
      webContents: { send: (channel, payload) => sent.push({ record, channel, payload }) },
    };
    records.push(record);
    return record;
  };
  const macWin = addWin("mac-win-1");
  focused = macWin;
  const windows = {
    getMainWindows: () => records.filter(r => !r.window.destroyed).map(r => r.window),
    getWindowRecord: w => records.find(r => r.window === w),
    getFocusedMainWindow: () => focused?.window || null,
    focusMainWindow: w => { focused = records.find(r => r.window === w); },
  };
  // 1) macOS (darwin) supports capture_screen_context gated by screenContextEnabled preference
  const manager = new RealtimeVoiceManager({
    windowManager: windows,
    getRemoteDesktop: () => ({}),
    getPreferences: () => ({ screenContextEnabled }),
    stopBackendVoiceSession: async (info) => { orphanedStops.push(info); },
    platform: "darwin",
  });
  manager.ready(macWin, { connected: true });
  const claim = manager.claim(macWin, { threadId: "t-mac" });
  assert.equal(claim.captureScreenContext, true, "darwin must allow captureScreenContext when screenContextEnabled=true");
  manager.update(macWin, { claimId: claim.claimId, phase: "active" });

  screenContextEnabled = false;
  await assert.rejects(
    manager.executeControl({ tool: "capture_screen_context", call_id: "c1", claim_id: claim.claimId, host_id: "local", conversation_id: "t-mac" }, macWin, new AbortController().signal),
    /disabled in settings/,
  );
  screenContextEnabled = true;

  // 2) W11DESK-12 + W10DW3-01: controlActive forwards toggleMicrophoneMute/toggleOutputMute/endCall
  // on dedicated `minicode:realtimeVoice:control` channel (never polluting `minicode:realtimeVoice:request`)
  for (const [cmd, expectedAction] of [
    ["toggleMicrophoneMute", "toggle-microphone-mute"],
    ["toggleOutputMute", "toggle-output-mute"],
    ["endCall", "stop"],
  ]) {
    const res = manager.controlActive(cmd);
    assert.equal(res.handled, true);
    assert.equal(res.action, expectedAction);
    const ctrlMsg = sent.filter(m => m.channel === VOICE_CONTROL_CHANNEL).at(-1);
    assert.equal(ctrlMsg.payload.type, "control");
    assert.equal(ctrlMsg.payload.action, expectedAction);
  }
  assert.equal(
    sent.filter(m => m.channel === "minicode:realtimeVoice:request" && m.payload?.type === "control").length,
    0,
    "one-way control frames must NEVER be sent over minicode:realtimeVoice:request",
  );
  assert.ok(sent.some(m => m.channel === "minicode:realtimeVoice:controlState"));

  // 3) W11DESK-12 + W10DW3-01: dictation active auto-mutes mic and restores on end via dedicated control channel
  manager.setDictationActive(true);
  const muteReq = sent.filter(m => m.channel === VOICE_CONTROL_CHANNEL).at(-1);
  assert.equal(muteReq.payload.action, "set-dictation-mute");
  assert.equal(muteReq.payload.muted, true);
  assert.equal(manager.getState().mutedByDictation, true);

  manager.setDictationActive(false);
  const unmuteReq = sent.filter(m => m.channel === VOICE_CONTROL_CHANNEL).at(-1);
  assert.equal(unmuteReq.payload.action, "set-dictation-mute");
  assert.equal(unmuteReq.payload.muted, false);
  assert.equal(manager.getState().mutedByDictation, false);
  assert.equal(
    sent.filter(m => m.channel === "minicode:realtimeVoice:request" && m.payload?.type === "control").length,
    0,
  );

  // 4) DTX-08: transferCall stop rejection rolls back phase="active" instead of wedging voice permanently
  const transferPromise = manager.executeControl({
    tool: "transfer_voice_call",
    arguments: { threadId: "t-next" },
    call_id: "c-transfer",
    claim_id: claim.claimId,
    host_id: "local",
    conversation_id: "t-mac",
  }, macWin, new AbortController().signal);
  await new Promise(setImmediate);
  const prep = sent.filter(m => m.channel === "minicode:realtimeVoice:request" && m.payload.type === "prepare").at(-1);
  manager.reply(macWin, { ...prep.payload, value: { prepared: true, capability: { version: "v3" } } });
  await new Promise(setImmediate);
  const stopReq = sent.filter(m => m.channel === "minicode:realtimeVoice:request" && m.payload.type === "stop").at(-1);
  manager.reply(macWin, { ...stopReq.payload, error: "Renderer audio device busy" });
  await assert.rejects(transferPromise, /Renderer audio device busy/);
  assert.equal(manager.transfer, null);
  assert.equal(manager.active.claimId, claim.claimId);
  assert.equal(manager.active.phase, "active", "claim phase must roll back to active after stop failure");

  // 5) DTX-08: releaseWindow reaps orphaned backend voice session
  manager.releaseWindow(macWin.windowInstanceId);
  assert.equal(manager.active, null);
  assert.equal(orphanedStops.length, 1);
  assert.equal(orphanedStops[0].threadId, "t-mac");
  assert.equal(orphanedStops[0].reason, "window-released");

  // 6) DTX-08: remote host disconnect terminates active remote voice call and reaps backend session
  const remoteWin = addWin("remote-win-1", "ssh-prod");
  manager.ready(remoteWin, { connected: true });
  const remoteClaim = manager.claim(remoteWin, { threadId: "t-remote" });
  manager.update(remoteWin, { claimId: remoteClaim.claimId, phase: "active" });
  const affected = manager.handleHostDisconnected("ssh-prod");
  assert.equal(affected, true);
  assert.equal(manager.active, null);
  assert.equal(orphanedStops.at(-1).hostId, "ssh-prod");
  assert.equal(orphanedStops.at(-1).reason, "host-disconnected");
  const disconnectCtrl = sent.filter(m => m.channel === VOICE_CONTROL_CHANNEL && m.payload.reason === "host-disconnected");
  assert.equal(disconnectCtrl.length, 1);
  assert.equal(disconnectCtrl[0].payload.action, "stop");
  assert.equal(
    sent.filter(m => m.channel === "minicode:realtimeVoice:request" && m.payload?.type === "control").length,
    0,
  );
});

test("W10DW3-01 & W10DW3-02: preload exposes realtimeVoice.onControl on dedicated channel and stopBackendRealtimeViaWebSocket speaks real /ws thread/realtime/stop", { timeout: 5000 }, async () => {
  // 1) W10DW3-01: preload exposes realtimeVoice.onControl bound to minicode:realtimeVoice:control
  const listeners = new Map();
  let exposed = null;
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "preload.js"), "utf8"), {
    require: name => {
      if (name === "electron") {
        return {
          contextBridge: { exposeInMainWorld: (_k, api) => { exposed = api; } },
          ipcRenderer: {
            invoke: async () => null,
            send() {},
            sendSync: () => ({}),
            on: (channel, fn) => listeners.set(channel, fn),
            removeListener: (channel) => listeners.delete(channel),
          },
          webUtils: { getPathForFile: () => "" },
        };
      }
      return requireDesktop(name);
    },
    process: { env: {}, argv: [], contextIsolated: true, platform: "darwin", arch: "arm64" },
    window: {},
    console,
  });
  assert.equal(typeof exposed.desktop.realtimeVoice.onControl, "function");
  const receivedControls = [];
  const receivedRequests = [];
  const offControl = exposed.desktop.realtimeVoice.onControl(payload => receivedControls.push(payload));
  const offRequest = exposed.desktop.realtimeVoice.onRequest(payload => receivedRequests.push(payload));
  listeners.get(VOICE_CONTROL_CHANNEL)({}, { type: "control", action: "toggle-microphone-mute" });
  assert.equal(receivedControls.length, 1);
  assert.equal(receivedControls[0].action, "toggle-microphone-mute");
  assert.equal(receivedRequests.length, 0, "control event must NOT trigger onRequest RPC handler");
  offControl();
  offRequest();

  // 2) W10DW3-02: URL normalization, subprotocol auth encoding, and real /ws thread/realtime/stop protocol
  assert.equal(resolveBackendWsUrl({ apiBaseUrl: "http://127.0.0.1:8765" }), "ws://127.0.0.1:8765/ws");
  assert.equal(resolveBackendWsUrl({ wsBaseUrl: "wss://remote.example/prefix" }), "wss://remote.example/prefix/ws");
  assert.equal(resolveBackendWsUrl({ wsBaseUrl: "ws://127.0.0.1:9000/ws" }), "ws://127.0.0.1:9000/ws");
  const protos = buildBackendWsSubprotocols("tok+secret/==");
  assert.equal(protos[0], "minicode");
  assert.equal(protos[1], `minicode-token.${Buffer.from("tok+secret/==", "utf8").toString("base64url")}`);
  assert.equal(protos[1].includes("="), false);

  const mainSource = fs.readFileSync(path.join(desktopRoot, "main.js"), "utf8");
  assert.match(mainSource, /stopBackendRealtimeSession\(/, "main.js must wire stopBackendRealtimeSession for W10DW3-02");

  const sockets = [];
  class MockWebSocket {
    constructor(url, protocols) {
      this.url = url;
      this.protocols = protocols;
      this.readyState = 0;
      this.sent = [];
      this.closed = false;
      this.handlers = new Map();
      sockets.push(this);
    }
    addEventListener(type, fn) { this.handlers.set(type, fn); }
    removeEventListener(type) { this.handlers.delete(type); }
    send(data) { this.sent.push(JSON.parse(data)); }
    close() { this.closed = true; this.readyState = 3; }
    emit(type, evt) { this.handlers.get(type)?.(evt); }
  }

  // Success receipt path
  const okPromise = stopBackendRealtimeViaWebSocket({
    wsBaseUrl: "ws://127.0.0.1:8123",
    runtimeToken: "my-runtime-token",
    threadId: "conv-voice-1",
    WebSocketImpl: MockWebSocket,
  });
  const ws1 = sockets.at(-1);
  assert.equal(ws1.url, "ws://127.0.0.1:8123/ws");
  assert.deepEqual(ws1.protocols, buildBackendWsSubprotocols("my-runtime-token"));
  ws1.readyState = 1;
  ws1.emit("open", {});
  assert.equal(ws1.sent.length, 1);
  assert.equal(ws1.sent[0].type, "thread/realtime/stop");
  assert.equal(ws1.sent[0].threadId, "conv-voice-1");
  assert.equal(ws1.sent[0].conversation_id, "conv-voice-1");
  assert.ok(ws1.sent[0].client_command_id);
  ws1.emit("message", {
    data: JSON.stringify({
      type: "command.result",
      data: { command: "thread/realtime/stop", level: "info", message: "", data: { conversation_id: "conv-voice-1" } },
    }),
  });
  const okRes = await okPromise;
  assert.equal(okRes.ok, true);
  assert.equal(ws1.closed, true);

  // Error command.result must reject loudly (never silently swallowed)
  const errPromise = stopBackendRealtimeViaWebSocket({
    apiBaseUrl: "http://127.0.0.1:8123",
    runtimeToken: "tok",
    threadId: "conv-missing",
    WebSocketImpl: MockWebSocket,
  });
  const ws2 = sockets.at(-1);
  ws2.readyState = 1;
  ws2.emit("open", {});
  ws2.emit("message", {
    data: JSON.stringify({
      type: "command.result",
      data: { command: "thread/realtime/stop", level: "error", message: "The realtime thread was not found", data: { conversation_id: "conv-missing" } },
    }),
  });
  await assert.rejects(errPromise, /realtime thread was not found/);

  // Unexpected close before receipt must reject
  const closePromise = stopBackendRealtimeViaWebSocket({
    apiBaseUrl: "http://127.0.0.1:8123",
    runtimeToken: "tok",
    threadId: "conv-drop",
    WebSocketImpl: MockWebSocket,
  });
  const ws3 = sockets.at(-1);
  ws3.emit("close", { code: 1008 });
  await assert.rejects(closePromise, /closed before thread\/realtime\/stop receipt.*1008/);

  // 3) W10DW3-02 + Batch B5d-2 dual-protocol stopBackendRealtimeSession:
  // (a) HTTP 200 OK sends exact { conversationId, threadId, sessionId, reason } + auth headers and parses { stopped, threadId }
  const httpCalls = [];
  const logs = [];
  const httpOkRes = await stopBackendRealtimeSession({
    apiBaseUrl: "http://127.0.0.1:8123/",
    wsBaseUrl: "ws://127.0.0.1:8123",
    runtimeToken: "b5d2-token",
    threadId: "conv-http-1",
    sessionId: "claim-99",
    reason: "window-released",
    logger: (msg) => logs.push(msg),
    fetchImpl: async (url, init) => {
      httpCalls.push({ url, init, body: JSON.parse(init.body) });
      return { ok: true, status: 200, async json() { return { stopped: true, threadId: "conv-http-1" }; } };
    },
    WebSocketImpl: MockWebSocket,
  });
  assert.equal(httpCalls.length, 1);
  assert.equal(httpCalls[0].url, "http://127.0.0.1:8123/api/realtime/stop");
  assert.equal(httpCalls[0].init.headers.Authorization, "Bearer b5d2-token");
  assert.equal(httpCalls[0].init.headers["X-MiniCode-Token"], "b5d2-token");
  assert.deepEqual(httpCalls[0].body, {
    conversationId: "conv-http-1",
    threadId: "conv-http-1",
    sessionId: "claim-99",
    reason: "window-released",
  });
  assert.equal(httpOkRes.ok, true);
  assert.equal(httpOkRes.transport, "http");
  assert.equal(httpOkRes.stopped, true);
  assert.equal(httpOkRes.status, 200);

  // (b) HTTP 200 OK idempotent { stopped: false, threadId } preserves honest stopped: false
  const idempotentRes = await stopBackendRealtimeSession({
    apiBaseUrl: "http://127.0.0.1:8123",
    runtimeToken: "b5d2-token",
    threadId: "conv-idle",
    fetchImpl: async () => ({ ok: true, status: 200, async json() { return { stopped: false, threadId: "conv-idle" }; } }),
  });
  assert.equal(idempotentRes.ok, true);
  assert.equal(idempotentRes.stopped, false);
  assert.equal(idempotentRes.threadId, "conv-idle");

  // (c) HTTP 404 falls back cleanly to authenticated /ws thread/realtime/stop
  const socketsBeforeFallback = sockets.length;
  const fallbackPromise = stopBackendRealtimeSession({
    apiBaseUrl: "http://127.0.0.1:8123",
    wsBaseUrl: "ws://127.0.0.1:8123",
    runtimeToken: "b5d2-token",
    threadId: "conv-fallback",
    sessionId: "claim-fb",
    reason: "host-disconnected",
    logger: (msg) => logs.push(msg),
    fetchImpl: async () => ({ ok: false, status: 404, async text() { return "Not Found"; } }),
    WebSocketImpl: MockWebSocket,
  });
  await new Promise(setImmediate);
  assert.equal(sockets.length, socketsBeforeFallback + 1);
  const wsFallback = sockets.at(-1);
  wsFallback.readyState = 1;
  wsFallback.emit("open", {});
  wsFallback.emit("message", {
    data: JSON.stringify({
      type: "command.result",
      data: { command: "thread/realtime/stop", level: "info", message: "", data: { conversation_id: "conv-fallback" } },
    }),
  });
  const fallbackRes = await fallbackPromise;
  assert.equal(fallbackRes.ok, true);
  assert.equal(fallbackRes.transport, "ws-fallback");
  assert.equal(fallbackRes.httpStatus, 404);
  assert.equal(fallbackRes.stopped, true);

  // (d) HTTP 500 rejects loudly without silently swallowing failure
  await assert.rejects(
    stopBackendRealtimeSession({
      apiBaseUrl: "http://127.0.0.1:8123",
      runtimeToken: "b5d2-token",
      threadId: "conv-500",
      logger: (msg) => logs.push(msg),
      fetchImpl: async () => ({ ok: false, status: 500, async text() { return "internal failure"; } }),
      WebSocketImpl: MockWebSocket,
    }),
    /HTTP 500.*internal failure/,
  );

  // (e) HTTP 404 with no WS client returns honest { ok: false, stopped: false, status: 404 }
  const noWsRes = await stopBackendRealtimeSession({
    apiBaseUrl: "http://127.0.0.1:8123",
    runtimeToken: "b5d2-token",
    threadId: "conv-nows",
    logger: (msg) => logs.push(msg),
    fetchImpl: async () => ({ ok: false, status: 404, async text() { return "Not Found"; } }),
    WebSocketImpl: null,
  });
  assert.equal(noWsRes.ok, false);
  assert.equal(noWsRes.stopped, false);
  assert.equal(noWsRes.status, 404);

  // (f) DESK-016: real flattened backend AgentEvent.command_result().to_ws_message() frames settle immediately (success & error)
  const flatOkPromise = stopBackendRealtimeViaWebSocket({
    wsBaseUrl: "ws://127.0.0.1:8123",
    runtimeToken: "desk016-token",
    threadId: "conv-flat-ok",
    timeoutMs: 1500,
    WebSocketImpl: MockWebSocket,
  });
  const wsFlatOk = sockets.at(-1);
  wsFlatOk.readyState = 1;
  wsFlatOk.emit("open", {});
  const flatClientCmdId = wsFlatOk.sent[0].client_command_id;
  wsFlatOk.emit("message", {
    data: JSON.stringify({
      type: "command.result",
      command: "thread/realtime/stop",
      level: "info",
      message: "Realtime voice session stopped.",
      data: { conversation_id: "conv-flat-ok", stopped: true },
      client_command_id: flatClientCmdId,
    }),
  });
  const flatOkRes = await flatOkPromise;
  assert.equal(flatOkRes.ok, true);
  assert.equal(wsFlatOk.closed, true);

  const flatErrPromise = stopBackendRealtimeViaWebSocket({
    wsBaseUrl: "ws://127.0.0.1:8123",
    runtimeToken: "desk016-token",
    threadId: "conv-flat-err",
    timeoutMs: 1500,
    WebSocketImpl: MockWebSocket,
  });
  const wsFlatErr = sockets.at(-1);
  wsFlatErr.readyState = 1;
  wsFlatErr.emit("open", {});
  wsFlatErr.emit("message", {
    data: JSON.stringify({
      type: "command.result",
      command: "thread/realtime/stop",
      level: "error",
      message: "Unknown conversation",
      client_command_id: wsFlatErr.sent[0].client_command_id,
    }),
  });
  await assert.rejects(flatErrPromise, /Unknown conversation/);
  assert.equal(wsFlatErr.closed, true);
});
