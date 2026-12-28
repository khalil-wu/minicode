"use strict";
const { desktopRoot, requireDesktop } = require("../support/desktop");

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { spawn } = require("node:child_process");
const { once, EventEmitter } = require("node:events");
const { RemoteDesktop } = require("../../remote-desktop");
const { RemoteHost } = require("../../remote-host");
const { RealtimeVoiceManager } = require("../../realtime-voice-manager");

test("plugin registry file reads keep the selected host's real token and workspace without creating a local fallback", async t => {
  const http = require("node:http"), requests = [];
  const server = http.createServer((request, response) => {
    requests.push({ url: new URL(request.url, "http://fixture"), method: request.method, token: request.headers["x-minicode-token"] });
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ content: "actual registry" }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-plugin-registry-host-"));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const remote = new RemoteDesktop({ userData: profile, windowManager: { getMainWindows: () => [] } });
  const apiBaseUrl = `http://127.0.0.1:${server.address().port}`;
  remote.hosts.hosts.set("registry-owner", { closed: false, status: "connected", runtime: () => ({ apiBaseUrl, runtimeToken: "remote-registry-token" }) });
  const payload = { plugin_id: "browser@minicode-bundled", path: "scripts/extension-ids.json", workspace_root: "/actual remote/工程" };
  assert.deepEqual(await remote.settingsRequest("registry-owner", "read-plugin-file", payload, { apiBaseUrl, runtimeToken: "local-token" }), { content: "actual registry" });
  await remote.settingsRequest("registry-owner", "read-plugins", { workspace_root: payload.workspace_root }, { apiBaseUrl, runtimeToken: "local-token" });
  assert.equal(requests[0].url.pathname, "/api/plugins/browser%40minicode-bundled/files/content");
  assert.deepEqual(Object.fromEntries(requests[0].url.searchParams), { path: "scripts/extension-ids.json", workspace_root: "/actual remote/工程" });
  assert.equal(requests[1].url.pathname, "/api/plugins");
  assert.equal(requests[1].url.searchParams.get("workspace_root"), payload.workspace_root);
  assert.deepEqual(requests.map(request => [request.method, request.token]), [["GET", "remote-registry-token"], ["GET", "remote-registry-token"]]);
  for (const plugin_id of ["", "browser/fake", "browser\\fake"]) await assert.rejects(remote.settingsRequest("registry-owner", "read-plugin-file", { ...payload, plugin_id }, { apiBaseUrl, runtimeToken: "local-token" }), /Invalid plugin_id/);
  await assert.rejects(remote.settingsRequest("disconnected-owner", "read-plugin-file", payload, { apiBaseUrl, runtimeToken: "local-token" }), /disconnected/);
  assert.equal(requests.length, 2);
});

test("hook project scopes keep every cwd and the selected host token across real HTTP reads and writes", async t => {
  const requests = [];
  const server = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    requests.push({ url: new URL(request.url, "http://fixture"), method: request.method,
      token: request.headers["x-minicode-token"], body: chunks.length ? JSON.parse(Buffer.concat(chunks)) : undefined });
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ projects: [], hooks: [], warnings: [] }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-hooks-root-host-"));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const remote = new RemoteDesktop({ userData: profile, windowManager: { getMainWindows: () => [] } });
  const apiBaseUrl = `http://127.0.0.1:${server.address().port}`;
  const localRuntime = { apiBaseUrl, runtimeToken: "local-token" };
  remote.hosts.hosts.set("hooks-owner", { closed: false, status: "connected", runtime: () => ({ apiBaseUrl, runtimeToken: "hooks-owner-token" }) });
  const cwds = ["/remote/first folder", "/remote/工程"];
  await remote.settingsRequest("hooks-owner", "read-projects", undefined, localRuntime);
  await remote.settingsRequest("hooks-owner", "read-hooks", { cwds }, localRuntime);
  await remote.settingsRequest("hooks-owner", "update-hooks", { cwds, updates: [{ key: "owned-hook", enabled: false }] }, localRuntime);
  await remote.settingsRequest("local", "read-hooks", { workspace_root: "/local/legacy root" }, localRuntime);
  assert.equal(requests[0].url.pathname, "/api/projects");
  assert.deepEqual(requests[1].url.searchParams.getAll("cwds"), cwds);
  assert.deepEqual(requests[2].body, { cwds, updates: [{ key: "owned-hook", enabled: false }] });
  assert.equal(requests[3].url.searchParams.get("workspace_root"), "/local/legacy root");
  assert.deepEqual(requests.map(request => request.token), ["hooks-owner-token", "hooks-owner-token", "hooks-owner-token", "local-token"]);
  await assert.rejects(remote.settingsRequest("disconnected", "read-projects", undefined, localRuntime), /disconnected/);
  assert.equal(requests.length, 4);
});

test("closing an offline window persists cleanup and the same daemon can receive it under a new connection", async (t) => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-remote-release-"));
  const calls = [];
  const backend = http.createServer(async (request, response) => {
    const parts = [];
    for await (const part of request) parts.push(part);
    const body = JSON.parse(Buffer.concat(parts));
    calls.push({ path: request.url, headers: request.headers, body });
    assert.equal(request.headers["x-minicode-token"], "actual-runtime");
    assert.equal(request.headers["x-minicode-desktop-lifecycle-token"], "private-lifecycle");
    response.setHeader("content-type", "application/json"); response.end('{"released":true}');
  });
  backend.listen(0, "127.0.0.1");
  await once(backend, "listening");
  t.after(async () => { await new Promise(resolve => backend.close(resolve)); });
  const deps = { userData: profile, bridgeEndpoint: "http://127.0.0.1:12345", windowManager: { getMainWindows: () => [] }, browserBridge: {}, log() {} };
  const first = new RemoteDesktop(deps);
  const record = { remoteHostId: "old-connection", windowOwnerId: "secondary-2", windowInstanceId: "original-closed-window",
    runtime: { remoteHost: { generation: "same-real-daemon" } } };
  assert.deepEqual(await first.releaseWindow(record), { pending: true });
  assert.equal(calls.length, 0);
  const cold = new RemoteDesktop(deps);
  assert.equal(cold.hosts.saved.releasedWindows[0].windowInstanceId, "original-closed-window");
  const host = new RemoteHost({ id: "new-connection" }, "owned");
  host.ready = { runtime_token: "actual-runtime", bridge_token: "private-lifecycle", generation: "same-real-daemon" };
  host.runtime = () => ({ apiBaseUrl: `http://127.0.0.1:${backend.address().port}`, runtimeToken: "actual-runtime" });
  await cold.flushReleasedWindows("new-connection", host);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map(call => call.path).sort(), ["/api/desktop-host/native", "/api/workspace/language/lifecycle"]);
  for (const call of calls) assert.equal(call.body.window_instance_id, record.windowInstanceId);
  assert.equal(cold.hosts.saved.releasedWindows.length, 0);
  assert.equal(new RemoteDesktop(deps).hosts.saved.releasedWindows.length, 0);
});

test("connection configuration does not persist caller supplied live status or expose runtime secrets", async () => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-remote-config-"));
  const remote = new RemoteDesktop({ userData: profile, windowManager: { getMainWindows: () => [] } });
  await remote.save({ id: "actual-config", kind: "ssh", displayName: "My server", sshHost: "user@host", status: "connected", runtimeToken: "untrusted-token" });
  const listed = (await remote.list())[0];
  assert.equal(listed.status, "disconnected");
  assert.equal(listed.runtimeToken, undefined);
  const stored = JSON.parse(fs.readFileSync(path.join(profile, "remote-hosts.json"), "utf8"));
  assert.equal(stored.connections[0].status, undefined);
  assert.equal(stored.connections[0].runtimeToken, undefined);
});

function desktopFixture(t) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-remote-catalog-"));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const broadcasts = [], logs = [], registered = new Map();
  const record = { remoteHostId: "live", windowInstanceId: "same-window", windowOwnerId: "same-owner", windowBindingToken: "same-binding",
    runtime: { revision: 1, remoteHost: { generation: "old-generation" } } };
  const window = { webContents: { send: (...args) => broadcasts.push(args) } };
  let reloads = 0;
  const remote = new RemoteDesktop({ userData: profile, log: message => logs.push(message),
    windowManager: { getMainWindows: () => [window], getWindowRecord: () => record,
      reloadWindow: () => { reloads++; } },
    browserBridge: { registerRemoteHost: (id, host) => registered.set(id, host),
      unregisterRemoteHost: (id, host) => { if (registered.get(id) === host) registered.delete(id); } } });
  remote.hosts.dependencies.homeDirectory = profile;
  return { remote, broadcasts, logs, registered, record, profile, reloads: () => reloads };
}

test("desktop batch saves once, refreshes metadata once and broadcasts only the usable catalog", async t => {
  const { remote, broadcasts, profile } = desktopFixture(t);
  let probes = 0, writes = 0, changed = false;
  const persist = remote.hosts.persist.bind(remote.hosts);
  remote.hosts.persist = saved => { writes++; persist(saved); };
  remote.hosts.dependencies.execFile = async (_program, args) => {
    probes++;
    const alias = args.at(-1);
    return { stdout: `hostname ${alias === "github" ? "github.com" : changed ? "changed.example" : alias + ".example"}\nport 2202\nidentityfile none\n` };
  };
  remote.hosts.connect = async () => { throw new Error("Metadata refresh must not invent a live connection"); };
  const inputs = ["alpha", "beta", "github"].map(alias => ({ id: alias, kind: "ssh", displayName: alias, source: "discovered", alias }));
  inputs.push({ id: "manual", kind: "ssh", displayName: "Manual", sshHost: "manual.example" });
  const available = await remote.saveMany(inputs);
  assert.deepEqual(available.map(connection => connection.id), ["alpha", "beta", "manual"]);
  assert.equal(available[0].sshHost, "alpha.example");
  assert.equal(available[0].sshPort, 2202);
  assert.equal(writes, 1);
  assert.equal(probes, 3);
  assert.equal(broadcasts.length, 1);
  assert.deepEqual(broadcasts[0], ["minicode:connections:changed", available]);
  const file = path.join(profile, "remote-hosts.json"), before = fs.readFileSync(file, "utf8");
  const saved = JSON.parse(before).connections;
  assert.equal(saved[0].sshHost, "alpha");
  assert.equal(saved[0].sshPort, null);
  assert.equal(saved[0].identity, null);
  await assert.rejects(remote.saveMany([{ id: "new", kind: "ssh", displayName: "New", sshHost: "new" },
    { id: "invalid", kind: "ssh", displayName: "alpha", sshHost: "invalid" }]), /display name already exists/);
  assert.equal(writes, 1);
  assert.equal(probes, 3);
  assert.equal(broadcasts.length, 1);
  assert.equal(fs.readFileSync(file, "utf8"), before);
  assert.equal(await remote.save({ ...inputs[2], displayName: "Unavailable" }), null);
  changed = true;
  assert.equal((await remote.list()).find(connection => connection.id === "alpha").sshHost, "changed.example");
  assert.ok(Array.isArray(remote.hosts.list()));
});

function ownedHost(connection, generation) {
  const host = new RemoteHost(connection, "owned");
  Object.assign(host, { connection, closed: false, status: "connected", backendPort: 1, nativeCalls: [], closes: 0,
    ready: { generation, version: "actual-server-0.2.0", platform: "windows", home: "C:\\Owned", runtime_token: "runtime", bridge_token: "lifecycle" },
    runtime: RemoteHost.prototype.runtime });
  host.native = async (...args) => { host.nativeCalls.push(args); return { released: true }; };
  host.close = async () => { host.closes++; host.closed = true; host.status = "disconnected"; host.emit("status", "disconnected"); };
  host.connecting = Promise.resolve(host);
  return host;
}

test("desktop live edits preserve a renamed owner, replace a changed transport and never release an old generation on its new target", async t => {
  const { remote, registered, record, reloads } = desktopFixture(t);
  const input = { id: "live", kind: "ssh", displayName: "Original", sshHost: "old.example" };
  await remote.save(input);
  const created = [];
  remote.hosts.connect = async id => {
    const existing = remote.hosts.hosts.get(id);
    if (existing && !existing.closed) return existing;
    const connection = remote.hosts.catalog.find(item => item.id === id);
    const host = ownedHost(connection, connection.sshHost === "old.example" ? "old-generation" : "new-generation");
    created.push(host); remote.hosts.hosts.set(id, host); return host;
  };
  const original = await remote.connect("live");
  const previousReloads = reloads();
  const taskOwner = { generation: original.ready.generation, windowOwnerId: record.windowOwnerId };
  const renamed = await remote.save({ ...input, displayName: "Renamed" });
  assert.equal(renamed.appServerVersion, "actual-server-0.2.0");
  assert.equal(original.connection.displayName, "Renamed");
  assert.equal(original.closes, 0);
  assert.equal(registered.get("live"), original);
  assert.equal(reloads(), previousReloads);
  remote.hosts.saved.releasedWindows = [{ remoteHostId: "live", remoteGeneration: "old-generation",
    windowInstanceId: "closed-old-window", windowOwnerId: "old-owner" }];
  remote.hosts.persist();
  await remote.save({ ...input, displayName: "Renamed", sshHost: "new.example" });
  const replacement = created[1];
  assert.equal(original.closes, 1);
  assert.equal(original.nativeCalls.length, 0, "detaching the old transport must not send remote stop/release operations");
  assert.equal(replacement.nativeCalls.length, 0, "a new target must not receive the old generation's release");
  assert.equal(registered.get("live"), replacement);
  assert.equal(reloads(), previousReloads + 1, "replacement uses windowManager.reloadWindow and its unload protection");
  assert.equal(record.windowOwnerId, taskOwner.windowOwnerId);
  assert.equal(record.windowBindingToken, "same-binding");
  assert.equal(record.runtime.remoteHost.generation, "new-generation");
  assert.equal(record.runtime.remoteHost.platform, "win32");
  assert.equal(taskOwner.generation, "old-generation");
  assert.equal(remote.hosts.saved.releasedWindows[0].remoteGeneration, "old-generation");
  remote.hosts.dependencies.execFile = async () => ({ stdout: "hostname github.com\n" });
  assert.equal(await remote.save({ ...input, source: "discovered", alias: "github" }), null);
  assert.equal(replacement.closes, 1);
  assert.equal(created.length, 2, "a filtered target must not acquire a fabricated connection");
  assert.equal(registered.has("live"), false);
  assert.equal(remote.hosts.saved.releasedWindows.length, 1);
});

test("same-host reattach updates runtime in-place without reload and ssh auth pause keeps status disconnected with metadata", async t => {
  const { remote, broadcasts, record, reloads } = desktopFixture(t);
  await remote.save({ id: "live", kind: "ssh", displayName: "Reattach Host", sshHost: "reattach.example" });
  let nextPort = 9001;
  remote.hosts.connect = async id => {
    const connection = remote.hosts.catalog.find(item => item.id === id);
    const host = ownedHost(connection, "old-generation");
    host.backendPort = nextPort++;
    remote.hosts.hosts.set(id, host);
    return host;
  };
  const beforeReloads = reloads();
  await remote.connectHost("live", { isReconnect: true });
  assert.equal(reloads(), beforeReloads, "same-host reattach must not call reloadWindow");
  const runtimeChangedMsg = broadcasts.find(([channel]) => channel === "minicode:runtime:changed");
  assert.ok(runtimeChangedMsg, "same-host reattach sends minicode:runtime:changed");
  assert.equal(runtimeChangedMsg[1].reattach, true);
  assert.equal(runtimeChangedMsg[1].revision, 2);

  // Verify preload.js handles reattach without window.location.reload() and dispatches minicode:runtime-updated
  const ipc = new EventEmitter();
  ipc.sendSync = () => ({ revision: 1, apiBaseUrl: "http://127.0.0.1:9000", wsBaseUrl: "ws://127.0.0.1:9000", runtimeToken: "t0" });
  ipc.invoke = async () => null;
  let preloadReloads = 0;
  const windowEvents = [];
  let exposed;
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "preload.js"), "utf8"), {
    require: () => ({ ipcRenderer: ipc, contextBridge: { exposeInMainWorld(_k, v) { exposed = v; } } }),
    process: { env: {}, argv: [], contextIsolated: true, platform: process.platform, arch: process.arch },
    window: {
      location: { reload() { preloadReloads += 1; } },
      dispatchEvent(evt) { windowEvents.push(evt); },
    },
    Event: class { constructor(type) { this.type = type; } },
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
    console,
  });
  const callbackUpdates = [];
  const off = exposed.desktop.onRuntimeUpdated(detail => callbackUpdates.push(detail));
  ipc.emit("minicode:runtime:changed", {}, runtimeChangedMsg[1]);
  assert.equal(preloadReloads, 0, "reattach must NOT reload the window");
  assert.equal(windowEvents.length, 1);
  assert.equal(windowEvents[0].type, "minicode:runtime-updated");
  assert.equal(windowEvents[0].detail.apiBaseUrl, runtimeChangedMsg[1].apiBaseUrl);
  assert.equal(callbackUpdates.length, 1);
  assert.equal(exposed.desktop.getRuntimeConfig().revision, 2);
  assert.equal(exposed.desktop.getRuntimeConfig().apiBaseUrl, runtimeChangedMsg[1].apiBaseUrl);
  // Explicit forceReload or non-reattach revision bump still triggers reload
  ipc.emit("minicode:runtime:changed", {}, { revision: 3, apiBaseUrl: "http://127.0.0.1:9999" });
  assert.equal(preloadReloads, 1);
  off();

  // Verify SSH authentication pause keeps status: "disconnected" while exposing disconnectReason/authPaused/error
  const pausedProfile = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-ssh-auth-pause-"));
  t.after(() => fs.rmSync(pausedProfile, { recursive: true, force: true }));
  const pausedBroadcasts = [];
  const pausedRemote = new RemoteDesktop({
    userData: pausedProfile,
    log() {},
    windowManager: { getMainWindows: () => [{ webContents: { send: (...args) => pausedBroadcasts.push(args) } }], getWindowRecord: () => ({ remoteHostId: null }) },
    browserBridge: { registerRemoteHost() {}, unregisterRemoteHost() {} },
  });
  await pausedRemote.save({ id: "auth-fail", kind: "ssh", displayName: "Auth Fail Host", sshHost: "auth.example" });
  pausedRemote.hosts.connect = async () => { throw new Error("Permission denied (publickey)."); };
  await assert.rejects(pausedRemote.connect("auth-fail"), /Permission denied/);
  const lastConnections = pausedBroadcasts.filter(([ch]) => ch === "minicode:connections:changed").at(-1)[1];
  const entry = lastConnections.find(c => c.id === "auth-fail");
  assert.equal(entry.status, "disconnected");
  assert.equal(entry.disconnectReason, "ssh_authentication_paused");
  assert.equal(entry.authPaused, true);
  assert.match(entry.error, /Permission denied/);
  // Must remain removable because status is "disconnected"
  await pausedRemote.remove("auth-fail");
  assert.equal((await pausedRemote.list()).length, 0);
});

async function releaseHttpFixture(t) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-release-disconnect-"));
  const connection = { id: "release-owner", kind: "ssh", displayName: "Release owner", sshHost: "owned.example" };
  const remote = new RemoteDesktop({ userData: profile, log() {}, windowManager: { getMainWindows: () => [] },
    browserBridge: { registerRemoteHost() {}, unregisterRemoteHost() {} } });
  remote.hosts.save(connection);
  await remote.hosts.refresh();
  const host = new RemoteHost(connection, remote.hosts.saved.desktopId);
  const nativeStarts = [], nativeRequest = host.native.bind(host);
  host.native = (...args) => { nativeStarts.push(args); return nativeRequest(...args); };
  host.ready = { generation: "current-daemon", runtime_token: "actual-runtime", bridge_token: "actual-lifecycle", platform: "windows" };
  host.status = "connected";
  remote.hosts.hosts.set(connection.id, host);
  const oldRelease = { remoteHostId: connection.id, remoteGeneration: "offline-old-daemon",
    windowInstanceId: "old-generation-window", windowOwnerId: "old-owner" };
  remote.hosts.saved.releasedWindows = [oldRelease];
  remote.hosts.persist();
  const arrivals = new EventEmitter(), requests = [];
  const backend = http.createServer((request, response) => {
    const parts = [];
    request.on("data", part => parts.push(part));
    request.once("end", () => {
      const body = JSON.parse(Buffer.concat(parts));
      const call = { path: request.url, body, response, headers: request.headers };
      requests.push(call);
      arrivals.emit("request", call);
    });
  });
  let streamId = 0;
  // These are real HTTP sockets owned by the production closeTransport path.
  backend.on("connection", socket => { host.streams.set(++streamId, { socket }); });
  backend.listen(0, "127.0.0.1");
  await once(backend, "listening");
  host.backendPort = backend.address().port;
  host.servers.set("owned-http", backend);
  t.after(async () => { backend.closeAllConnections(); await host.close(); });
  const record = id => ({ remoteHostId: connection.id, windowInstanceId: id, windowOwnerId: `owner-${id}`,
    runtime: { remoteHost: { generation: host.ready.generation } } });
  const requestFor = async (id, endpoint, after) => {
    let call = requests.slice(after).find(item => item.body.window_instance_id === id && item.path === endpoint);
    while (!call) {
      await once(arrivals, "request");
      call = requests.slice(after).find(item => item.body.window_instance_id === id && item.path === endpoint);
    }
    return call;
  };
  const releasesFor = (id, after = 0) => Promise.all([
    requestFor(id, "/api/desktop-host/native", after), requestFor(id, "/api/workspace/language/lifecycle", after),
  ]);
  const respond = (call, status = 200) => {
    call.response.writeHead(status, { "content-type": "application/json" });
    call.response.end(status === 200 ? '{"released":true}' : '{"detail":"actual release rejected"}');
  };
  const outcome = promise => promise.then(value => ({ value }), error => ({ error }));
  return { remote, host, oldRelease, nativeStarts, requests, record, requestFor, releasesFor, respond, outcome, profile };
}

for (const action of ["disconnect", "refresh", "close"]) {
  test(`${action} waits for both actual window release acknowledgements before closing the transport`, { timeout: 10_000 }, async t => {
    const { remote, host, oldRelease, record, releasesFor, respond, outcome, profile } = await releaseHttpFixture(t);
    const release = outcome(remote.releaseWindow(record("closed-current-window")));
    const [native, editor] = await releasesFor("closed-current-window");
    if (action === "refresh") {
      remote.hosts.save({ ...host.connection, sshHost: "replacement.example" });
      remote.hosts.connect = async id => {
        const replacement = ownedHost(remote.hosts.catalog.find(item => item.id === id), "replacement-daemon");
        remote.hosts.hosts.set(id, replacement);
        return replacement;
      };
    }
    const detached = outcome(action === "disconnect" ? remote.disconnect(host.connection.id) : remote[action]());
    await new Promise(setImmediate);
    assert.equal(host.closed, false, "detach overtook the two in-flight cleanup HTTP requests");
    respond(native);
    await new Promise(setImmediate);
    assert.equal(host.closed, false, "the editor release acknowledgement is still outstanding");
    respond(editor);
    assert.deepEqual(await release, { value: { pending: false } });
    assert.equal((await detached).error, undefined);
    assert.equal(host.closed, true);
    assert.deepEqual(remote.hosts.saved.releasedWindows, [oldRelease]);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(profile, "remote-hosts.json"), "utf8")).releasedWindows, [oldRelease]);
    assert.equal(native.headers["x-minicode-desktop-lifecycle-token"], "actual-lifecycle");
    assert.equal(editor.headers["x-minicode-desktop-lifecycle-token"], "actual-lifecycle");
  });
}

test("concurrent closed windows share one release queue without duplicating the first owner", { timeout: 10_000 }, async t => {
  const { remote, host, oldRelease, nativeStarts, requests, record, releasesFor, respond, outcome } = await releaseHttpFixture(t);
  const firstRecord = record("first-window");
  const first = outcome(remote.releaseWindow(firstRecord));
  const firstCalls = await releasesFor(firstRecord.windowInstanceId);
  const repeated = outcome(remote.releaseWindow(firstRecord));
  const second = outcome(remote.releaseWindow(record("second-window")));
  assert.equal(nativeStarts.length, 1, "the first window has exactly one native release while its acknowledgements are pending");
  firstCalls.forEach(call => respond(call));
  const secondCalls = await releasesFor("second-window");
  const detached = outcome(remote.disconnect(host.connection.id));
  assert.equal(host.closed, false);
  secondCalls.forEach(call => respond(call));
  for (const released of await Promise.all([first, repeated, second])) assert.deepEqual(released, { value: { pending: false } });
  assert.equal((await detached).error, undefined);
  assert.equal(requests.length, 4);
  assert.deepEqual(remote.hosts.saved.releasedWindows, [oldRelease]);
});

test("detach also waits for a new closed window queued when the previous release owner completes", { timeout: 10_000 }, async t => {
  const { remote, host, oldRelease, requests, record, releasesFor, respond, outcome } = await releaseHttpFixture(t);
  const first = outcome(remote.releaseWindow(record("first-owner")));
  const firstCalls = await releasesFor("first-owner");
  let second;
  const queued = remote.flushReleasedWindows(host.connection.id, host).then(() => {
    second = outcome(remote.releaseWindow(record("next-owner")));
  });
  const detached = outcome(remote.disconnect(host.connection.id));
  firstCalls.forEach(call => respond(call));
  await queued;
  assert.equal(host.closed, false, "detach must observe the new owner before closing its transport");
  const secondCalls = await releasesFor("next-owner");
  secondCalls.forEach(call => respond(call));
  assert.deepEqual(await first, { value: { pending: false } });
  assert.deepEqual(await second, { value: { pending: false } });
  assert.equal((await detached).error, undefined);
  assert.equal(requests.length, 4);
  assert.deepEqual(remote.hosts.saved.releasedWindows, [oldRelease]);
});

test("a failed release waits for the other actual request, retains its owner and rejects detach without retrying", { timeout: 10_000 }, async t => {
  const { remote, host, oldRelease, requests, record, releasesFor, respond, outcome } = await releaseHttpFixture(t);
  let nativeSettled;
  const settled = new Promise(resolve => { nativeSettled = resolve; });
  const nativeRequest = host.native.bind(host);
  host.native = (...args) => {
    const request = nativeRequest(...args);
    void request.then(nativeSettled, nativeSettled);
    return request;
  };
  let releaseSettled = false;
  const release = outcome(remote.releaseWindow(record("rejected-window"))).then(result => { releaseSettled = true; return result; });
  const [native, editor] = await releasesFor("rejected-window");
  respond(native, 503);
  await settled;
  await new Promise(setImmediate);
  assert.equal(releaseSettled, false, "the editor request still belongs to this cleanup operation");
  const detached = outcome(remote.disconnect(host.connection.id));
  assert.equal(host.closed, false);
  respond(editor);
  const failure = (await release).error;
  assert.match(failure.message, /HTTP 503.*actual release rejected/);
  assert.equal((await detached).error, failure);
  assert.equal(host.closed, false, "failed cleanup cannot be reported as a successful disconnect");
  assert.equal(requests.length, 2, "disconnect does not retry failed release requests");
  assert.deepEqual(remote.hosts.saved.releasedWindows.map(item => item.windowInstanceId), [oldRelease.windowInstanceId, "rejected-window"]);
});

for (const transport of ["connected", "closed"]) {
  test(`actual main explicit second cleanup handles the failed remote owner when transport is ${transport}`, { timeout: 10_000 }, async t => {
    const { remote, host, oldRelease, nativeStarts, requests, record, releasesFor, respond, outcome } = await releaseHttpFixture(t);
    const source = fs.readFileSync(path.join(desktopRoot, "main.js"), "utf8");
    const releaseCode = source.slice(source.indexOf("const windowCleanupTasks ="), source.indexOf("async function launchManagedBackend"));
    const drainCode = source.slice(source.indexOf("async function drainDesktopResources()"), source.indexOf("async function prepareAutomaticRollback()"));
    const events = [], logs = [];
    const context = { module: { exports: {} }, Promise, RealtimeVoiceManager, remoteDesktop: remote, EMBEDDED_BROWSER_TOKEN: "local-lifecycle",
      dockIcon: { dispose() { events.push("dock-icon-stopped"); } },
      popoutWindow: { dispose() { events.push("popout-stopped"); } },
      taskPresence: { dispose() { events.push("task-presence-stopped"); } },
      dictationHotkeys: { async dispose() { events.push("dictation-stopped"); } },
      appshots: { async dispose() { events.push("appshots-stopped"); } },
      miniQuickChat: { async dispose() { events.push("mini-quick-chat-stopped"); } },
      generalMaintenance: null, petManager: null, petInitialization: null,
      appendDesktopLog: message => logs.push(message),
      windowManager: { clearWindowStateSaveTimer() {}, persistWindowState() {} },
      embeddedBrowserBridge: { releaseWindow() {}, async stop() { events.push("bridge-stopped"); } },
      embeddedBrowserManager: { releaseWindow() {}, disposeAll() {} },
      ptyManager: { async killAllSessions() { events.push("local-terminals-stopped"); } },
      vscodeWorkbenchHost: { async disposeAll() { events.push("source-workbenches-stopped"); } },
      backendSidecar: { async stopBackendSidecar() { events.push("backend-stopped"); }, getBackendProcess: () => null },
    };
    vm.runInNewContext(`${releaseCode}\n${drainCode}\nmodule.exports={releaseWindowResources,drainDesktopResources,windowCleanupTasks};`, context);
    const lifecycle = context.module.exports, window = record("failed-main-window");
    const first = outcome(lifecycle.releaseWindowResources(window));
    const firstCalls = await releasesFor(window.windowInstanceId);
    respond(firstCalls[0], 503);
    respond(firstCalls[1]);
    const failure = (await first).error;
    assert.match(failure.message, /HTTP 503.*actual release rejected/);
    await assert.rejects(lifecycle.drainDesktopResources(), error => error === failure);
    assert.equal(events.filter(event => event === "popout-stopped").length, 1, "Popout shortcuts stop even when an owned remote cleanup rejects");
    assert.equal(events.filter(event => event === "dock-icon-stopped").length, 1);
    assert.equal(events.filter(event => event === "task-presence-stopped").length, 1);
    assert.equal(requests.length, 2, "the first failed shutdown does not retry");
    assert.equal(events.includes("backend-stopped"), false);
    assert.equal(events.includes("source-workbenches-stopped"), false, "the first failed remote cleanup retains source owners");
    assert.equal(lifecycle.windowCleanupTasks.size, 1);
    if (transport === "closed") await host.close();
    const draining = outcome(lifecycle.drainDesktopResources());
    await new Promise(setImmediate);
    if (transport === "connected") {
      assert.equal(nativeStarts.length, 2, "only the existing explicit retry starts a new release owner");
      const retried = outcome(remote.releaseWindow(window, true));
      const retryCalls = await releasesFor(window.windowInstanceId, 2);
      assert.equal(nativeStarts.length, 2, "an explicit retry joins the active retry owner");
      assert.equal(host.closed, false);
      retryCalls.forEach(call => respond(call));
      assert.deepEqual(await retried, { value: { pending: false } });
    }
    assert.equal((await draining).error, undefined);
    assert.equal(events.filter(event => event === "popout-stopped").length, 2, "the explicit retry drains Popout ownership again");
    assert.equal(events.filter(event => event === "dock-icon-stopped").length, 2);
    assert.equal(events.filter(event => event === "task-presence-stopped").length, 2);
    assert.equal(lifecycle.windowCleanupTasks.size, 0);
    assert.equal(host.closed, true);
    assert.equal(events.includes("backend-stopped"), true);
    assert.ok(events.indexOf("source-workbenches-stopped") < events.indexOf("backend-stopped"));
    assert.ok(logs.some(message => message.includes("cleanup failed") && message.includes("actual release rejected")), "the first actual failure remains in the desktop log");
    if (transport === "connected") {
      assert.equal(requests.length, 4);
      assert.deepEqual(remote.hosts.saved.releasedWindows, [oldRelease]);
    } else {
      assert.equal(requests.length, 2, "offline explicit Quit cannot replay release requests");
      assert.deepEqual(remote.hosts.saved.releasedWindows.map(item => item.windowInstanceId), [oldRelease.windowInstanceId, window.windowInstanceId]);
    }
  });
}

test("normal transport close owns the native response until its complete JSON body is parsed", { timeout: 10_000 }, async t => {
  const { remote, host, record, requestFor, outcome } = await releaseHttpFixture(t);
  const window = record("body-owner"), ordinary = outcome(remote.invoke(window, "minicode:pty:list", ["body-conversation"]));
  const request = await requestFor(window.windowInstanceId, "/api/desktop-host/native", 0);
  request.response.writeHead(200, { "content-type": "application/json" });
  request.response.write('{"body":');
  const closing = outcome(host.close());
  await new Promise(setImmediate);
  assert.equal(host.closed, false, "HTTP headers and a partial body are not a completed native operation");
  await assert.rejects(remote.invoke(window, "minicode:pty:list", []), /attachment is disconnecting/);
  request.response.end('"complete"}');
  assert.deepEqual(await ordinary, { value: { body: "complete" } });
  assert.equal((await closing).error, undefined);
  assert.equal(host.closed, true);
  assert.equal(host.nativeRequests.size, 0);
});

test("an actual transport error interrupts a normal close that is draining native HTTP", { timeout: 10_000 }, async t => {
  const { remote, host, record, requestFor, outcome } = await releaseHttpFixture(t);
  const window = record("interrupted-owner"), ordinary = outcome(remote.invoke(window, "minicode:pty:list", ["interrupted-conversation"]));
  await requestFor(window.windowInstanceId, "/api/desktop-host/native", 0);
  const statuses = [];
  host.on("status", (status, error) => statuses.push({ status, error }));
  const closing = outcome(host.close());
  assert.equal(host.closed, false);
  const failure = new Error("actual attachment I/O failure during native drain");
  const interrupted = outcome(host.close(failure));
  assert.match((await ordinary).error.message, /fetch failed/);
  assert.equal((await closing).error, undefined);
  assert.equal((await interrupted).error, undefined);
  assert.equal(host.nativeRequests.size, 0);
  assert.deepEqual(statuses, [{ status: "disconnected", error: failure }]);
});

async function nativeBindingDaemon(t) {
  const root = path.resolve(desktopRoot, ".."), state = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-binding-owner-"));
  const bundled = path.join(desktopRoot, "python-runtime", "python.exe");
  const python = process.env.MINICODE_TEST_PYTHON || process.env.MINICODE_PYTHON || (fs.existsSync(bundled) ? bundled : "python");
  const environment = { ...process.env, MINICODE_CONFIG_DIR: path.join(state, "config"),
    MINICODE_MANAGED_SETTINGS_DIR: path.join(state, "managed"), MINICODE_REQUIREMENTS_FILE: path.join(state, "requirements.toml"),
    MINICODE_SYSTEM_CONFIG_FILE: path.join(state, "system.toml"), PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" };
  const bindings = [], arrivals = new EventEmitter();
  const bridge = http.createServer((request, response) => {
    const parts = [];
    request.on("data", part => parts.push(part));
    request.once("end", () => {
      bindings.push({ path: request.url, headers: request.headers, body: JSON.parse(Buffer.concat(parts)), response });
      arrivals.emit("binding");
    });
  });
  let remote, daemon, daemonClosed, watcher;
  let setupComplete = false;
  t.after(async () => {
    if (setupComplete) return;
    watcher?.close();
    try {
      if (daemon?.pid && daemon.exitCode === null && daemon.signalCode === null) daemon.kill();
      if (daemonClosed) await daemonClosed.catch(error => t.diagnostic(`daemon setup failed: ${error.message}`));
      if (remote) await remote.close();
    } finally {
      bridge.closeAllConnections();
      if (bridge.listening) await new Promise(resolve => bridge.close(resolve));
    }
  });
  bridge.listen(0, "127.0.0.1");
  await once(bridge, "listening");
  remote = new RemoteDesktop({ userData: state, bridgeEndpoint: `http://127.0.0.1:${bridge.address().port}`,
    windowManager: { getMainWindows: () => [] }, browserBridge: { registerRemoteHost() {}, unregisterRemoteHost() {} }, log() {},
    spawnTransport: (_program, args, options) => spawn(python, ["-X", "dev", "-X", "utf8", "-m", "backend.desktop_remote", "proxy",
      "--desktop-id", remote.hosts.saved.desktopId, "--marker", args.at(-1), "--state-root", state], { ...options, cwd: root, env: environment }),
  });
  const id = remote.hosts.saved.desktopId, daemonDir = path.join(state, "desktop-hosts", id), daemonFile = path.join(daemonDir, "daemon.json");
  fs.mkdirSync(daemonDir, { recursive: true });
  const ready = new Promise(resolve => {
    watcher = fs.watch(daemonDir, (_event, name) => {
      if (name === "daemon.json" && fs.existsSync(daemonFile)) { watcher.close(); resolve(); }
    });
  });
  const logFile = path.join(daemonDir, "host.log"), logFd = fs.openSync(logFile, "a");
  daemon = spawn(python, ["-X", "dev", "-X", "utf8", "-m", "backend.desktop_remote", "serve",
    "--desktop-id", id, "--state-root", state], { cwd: root, env: environment, windowsHide: true, stdio: ["ignore", logFd, logFd] });
  fs.closeSync(logFd);
  daemonClosed = once(daemon, "close");
  await Promise.race([ready, daemonClosed.then(([code, signal]) => {
    throw new Error(`Native binding daemon exited before readiness (${code ?? signal}): ${fs.readFileSync(logFile, "utf8")}`);
  })]);
  await remote.save({ id: "ordinary-native", kind: "wsl", distribution: "owned", displayName: "Ordinary native owner" });
  const host = await remote.connect("ordinary-native");
  let lifecycleStarts = 0;
  const native = host.native.bind(host);
  host.native = (...args) => { if (args[1] === "minicode:window:release") lifecycleStarts++; return native(...args); };
  const record = { remoteHostId: host.connection.id, windowOwnerId: "owned-surface", windowInstanceId: "closed-surface",
    windowBindingToken: "owned-binding", runtime: host.runtime() };
  const outcome = promise => promise.then(value => ({ value }), error => ({ error }));
  const waitForBindings = async count => { while (bindings.length < count) await once(arrivals, "binding"); };
  let answered = 0;
  const respond = status => {
    for (const binding of bindings.slice(answered)) {
      binding.response.writeHead(status, { "content-type": "application/json" });
      binding.response.end(JSON.stringify({ ok: status === 200 }));
    }
    answered = bindings.length;
  };
  let finishing;
  const finish = () => finishing || (finishing = (async () => {
    respond(403);
    await host.close();
    const stopping = spawn(python, ["-m", "backend.desktop_remote", "stop", "--desktop-id", id, "--state-root", state],
      { cwd: root, env: environment, windowsHide: true, stdio: "pipe" });
    let stderr = "";
    stopping.stderr.on("data", data => { stderr += data; });
    const [code] = await once(stopping, "close");
    assert.equal(code, 0, stderr);
    const [daemonCode] = await daemonClosed;
    assert.equal(daemonCode, 0);
    await new Promise(resolve => bridge.close(resolve));
    const log = fs.readFileSync(logFile, "utf8");
    t.diagnostic(JSON.stringify({ state, generation: host.ready.generation, daemonCode,
      asgiErrors: (log.match(/Exception in ASGI application/g) || []).length,
      httpxProtocolErrors: (log.match(/httpx\.RemoteProtocolError/g) || []).length,
      unclosedReceiveStreams: (log.match(/Unclosed <MemoryObjectReceiveStream/g) || []).length }));
    return log;
  })());
  t.after(finish);
  setupComplete = true;
  return { remote, host, record, bindings, waitForBindings, respond, outcome, finish, lifecycleStarts: () => lifecycleStarts };
}

for (const action of ["transport-close", "window-release-disconnect"]) {
  test(`real reverse binding requests finish before ${action}`, { timeout: 90_000 }, async t => {
    const fixture = await nativeBindingDaemon(t);
    const { remote, host, record, bindings, waitForBindings, respond, outcome, finish } = fixture;
    const ordinary = Array.from({ length: 5 }, () => outcome(remote.invoke(record, "minicode:pty:list", ["actual-conversation"])));
    await waitForBindings(5);
    for (const binding of bindings) {
      assert.equal(binding.path, "/v1/window-binding");
      assert.equal(binding.headers.authorization, `Bearer ${host.ready.bridge_token}`);
      assert.equal(binding.body.window_instance_id, record.windowInstanceId);
    }
    let release;
    if (action === "window-release-disconnect") release = outcome(remote.releaseWindow(record));
    const closing = outcome(action === "transport-close" ? host.close() : remote.disconnect(host.connection.id));
    await new Promise(setImmediate);
    const closedBeforeBindingAck = host.closed, lifecycleBeforeBindingAck = fixture.lifecycleStarts();
    respond(action === "transport-close" ? 200 : 403);
    const results = await Promise.all(ordinary);
    const released = release && await release, detached = await closing;
    const log = await finish();
    assert.equal(closedBeforeBindingAck, false, "transport closed while real Native._binding HTTPX calls were outstanding");
    assert.equal(lifecycleBeforeBindingAck, 0, "window resources were released before its accepted native requests finished");
    assert.equal(detached.error, undefined);
    if (release) assert.deepEqual(released, { value: { pending: false } });
    for (const result of results) {
      if (action === "transport-close") assert.deepEqual(result, { value: [] });
      else assert.match(result.error.message, /minicode:pty:list: HTTP 403.*binding is no longer active/);
    }
    assert.doesNotMatch(log, /Exception in ASGI application|httpx\.RemoteProtocolError|Unclosed <MemoryObjectReceiveStream|ResourceWarning|Traceback/);
  });
}

test("W11SET-08: RemoteDesktop exposes updateRequired, busy concurrency guard, authStatus/logout, and validatePath across IPC and preload", async (t) => {
  const { remote, broadcasts } = desktopFixture(t);
  await remote.save({ id: "wsl-old", kind: "wsl", displayName: "Ubuntu Old", distribution: "Ubuntu-24.04" });

  // 1) Busy concurrency guard rejects concurrent remove/logout while connect is in flight
  let finishConnect;
  remote.hosts.connect = async () => new Promise((_resolve, reject) => {
    finishConnect = reject;
  });
  const pendingConnect = remote.connect("wsl-old");
  await new Promise(setImmediate);
  const midList = remote.decorateConnections(remote.hosts.list());
  assert.equal(midList.find((c) => c.id === "wsl-old").busy, true);
  await assert.rejects(
    remote.logout("wsl-old"),
    (err) => err.code === "ERR_REMOTE_CONNECTION_BUSY",
  );
  const versionErr = Object.assign(new Error("CLI 0.0.5 < 0.1.0"), {
    code: "ERR_REMOTE_APP_SERVER_UPDATE_REQUIRED",
    details: { currentVersion: "0.0.5", minRequiredVersion: "0.1.0", wslTooltip: "Upgrade in Ubuntu-24.04" },
  });
  finishConnect(versionErr);
  await assert.rejects(pendingConnect, (err) => err.code === "ERR_REMOTE_APP_SERVER_UPDATE_REQUIRED");
  const failedRow = remote.decorateConnections(remote.hosts.list()).find((c) => c.id === "wsl-old");
  assert.equal(failedRow.connectionFailed, true);
  assert.equal(failedRow.updateRequired, true);
  assert.equal(failedRow.upgradeGuidance.minRequiredVersion, "0.1.0");
  assert.equal(failedRow.busy, undefined);

  // 2) validatePath requires connected host first, then validates POSIX/traversal rules
  assert.equal(remote.validatePath("wsl-old", "/home/ubuntu/repo").code, "connect_first");
  const liveHost = ownedHost(remote.hosts.catalog.find((c) => c.id === "wsl-old"), "gen-wsl");
  liveHost.ready.platform = "linux";
  liveHost.ready.home = "/home/ubuntu";
  liveHost.logout = async () => { await liveHost.close(); return { id: "wsl-old", loggedOut: true, authStatus: "login_required" }; };
  liveHost.checkAuthStatus = async () => ({ authenticated: false, loginRequired: true, status: "login_required", message: "Login required" });
  remote.hosts.hosts.set("wsl-old", liveHost);

  assert.equal(remote.validatePath("wsl-old", "/home/ubuntu/repo").valid, true);
  assert.equal(remote.validatePath("wsl-old", "/home/ubuntu/../etc").valid, false);
  const authSnap = await remote.authStatus("wsl-old");
  assert.equal(authSnap.loginRequired, true);
  const logoutRes = await remote.logout("wsl-old");
  assert.equal(logoutRes.loggedOut, true);
  assert.equal(remote.decorateConnections(remote.hosts.list()).find((c) => c.id === "wsl-old").authRequired, true);
  assert.ok(broadcasts.length > 0);
});

test("W10DW7-03: scheduleReconnect and onNetworkOnline permanently stop retrying on version-too-low and login-required failures", async (t) => {
  const { remote } = desktopFixture(t);
  remote.reconnectInitialDelayMs = 5;
  remote.reconnectMaxDelayMs = 10;
  remote.maxReconnectAttempts = 5;

  remote.hosts.catalog = [
    { id: "ssh-old-cli", kind: "ssh", name: "Old CLI", alias: "old-cli", status: "disconnected" },
    { id: "ssh-logged-out", kind: "ssh", name: "Logged Out", alias: "logged-out", status: "disconnected" },
  ];
  remote.hosts.refresh = async () => remote.hosts.catalog;

  let oldCliAttempts = 0;
  let loggedOutAttempts = 0;
  remote.hosts.connect = async (id) => {
    if (id === "ssh-old-cli") {
      oldCliAttempts += 1;
      const err = new Error("Remote minicode-host version 0.0.1 is below minimum 0.1.0");
      err.code = "ERR_REMOTE_APP_SERVER_UPDATE_REQUIRED";
      err.details = { minRequiredVersion: "0.1.0", detectedVersion: "0.0.1" };
      throw err;
    }
    loggedOutAttempts += 1;
    const err = new Error("Login required on remote host");
    err.code = "ERR_REMOTE_LOGIN_REQUIRED";
    throw err;
  };

  // Trigger initial scheduled reconnects for both hosts
  assert.equal(remote.scheduleReconnect("ssh-old-cli"), true);
  assert.equal(remote.scheduleReconnect("ssh-logged-out"), true);
  await new Promise((resolve) => setTimeout(resolve, 60));

  // Must have attempted only ONCE each and permanently cleared reconnect state
  assert.equal(oldCliAttempts, 1, "version-too-low must stop auto-reconnect after first failure");
  assert.equal(loggedOutAttempts, 1, "login-required must stop auto-reconnect after first failure");
  assert.equal(remote.reconnectStates.has("ssh-old-cli"), false);
  assert.equal(remote.reconnectStates.has("ssh-logged-out"), false);

  // Subsequent scheduleReconnect & onNetworkOnline must stay blocked (0 retries)
  assert.equal(remote.scheduleReconnect("ssh-old-cli"), false);
  assert.equal(remote.scheduleReconnect("ssh-logged-out"), false);
  remote.onNetworkOnline();
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(oldCliAttempts, 1, "onNetworkOnline must not retry update-required host");
  assert.equal(loggedOutAttempts, 1, "onNetworkOnline must not retry login-required host");
});

test("DESK-006: auto-reconnect preserves exponential backoff attempt count, enforces maxReconnectAttempts, and resets only after successful connect", async () => {
  const vm = require("node:vm");
  const queue = [];
  const scheduledDelays = [];
  let transportFailures = 0;
  let shouldSucceed = false;
  class MemoryRemoteHosts {
    constructor() {
      this.catalog = [{ id: "backoff-host" }];
      this.hosts = new Map();
    }
    list() { return []; }
    async connect(id) {
      if (!shouldSucceed) {
        transportFailures += 1;
        const err = new Error("fixture refused");
        err.code = "ECONNREFUSED";
        throw err;
      }
      const host = {
        id,
        closed: false,
        status: "connected",
        desktopBound: true,
        runtime: () => ({ apiBaseUrl: "http://127.0.0.1:9", wsBaseUrl: "ws://127.0.0.1:9", remoteHost: { id, generation: "g1" } }),
        on() {},
      };
      this.hosts.set(id, host);
      return host;
    }
  }
  const source = fs.readFileSync(path.join(desktopRoot, "remote-desktop.js"), "utf8");
  const moduleBox = { exports: {} };
  vm.runInNewContext(source, {
    module: moduleBox,
    exports: moduleBox.exports,
    process,
    Buffer,
    URL,
    setTimeout(callback, delay) {
      const timer = { callback, cancelled: false, unref() {} };
      queue.push(timer);
      scheduledDelays.push(delay);
      return timer;
    },
    clearTimeout(timer) {
      if (timer) timer.cancelled = true;
    },
    require(name) {
      if (name === "./remote-host") {
        return {
          RemoteHosts: MemoryRemoteHosts,
          isSshAuthenticationError: () => false,
          isRemoteLoginRequiredError: () => false,
          validateRemoteProjectPath: (v) => v,
        };
      }
      if (name === "./window-lifecycle") return { releaseEditorWindow() {} };
      return requireDesktop(name);
    },
  });

  const manager = new moduleBox.exports.RemoteDesktop({
    userData: "/audit/user-data",
    bridgeEndpoint: "fixture",
    windowManager: { getMainWindows: () => [] },
    browserBridge: { registerRemoteHost() {}, unregisterRemoteHost() {} },
    maxReconnectAttempts: 3,
    reconnectInitialDelayMs: 1000,
    reconnectMaxDelayMs: 30000,
  });

  assert.equal(manager.scheduleReconnect("backoff-host"), true);
  for (let i = 0; i < 5; i += 1) {
    const timer = queue.shift();
    if (!timer || timer.cancelled) break;
    timer.callback();
    for (let m = 0; m < 12; m += 1) await Promise.resolve();
  }
  assert.equal(transportFailures, 3, "must stop after maxReconnectAttempts=3");
  assert.deepEqual(scheduledDelays, [1000, 2000, 4000], "must apply exponential backoff");
  assert.equal(manager.reconnectStates.has("backoff-host"), false, "state must clear once cap reached");

  // Verify successful reconnect resets attempt counter so a later disconnect restarts from initial delay
  scheduledDelays.length = 0;
  transportFailures = 0;
  assert.equal(manager.scheduleReconnect("backoff-host"), true); // attempt 1 -> 1000
  queue.shift().callback();
  for (let m = 0; m < 12; m += 1) await Promise.resolve();
  assert.equal(scheduledDelays.at(-1), 2000); // attempt 2 -> 2000
  shouldSucceed = true;
  queue.shift().callback();
  for (let m = 0; m < 12; m += 1) await Promise.resolve();
  assert.equal(manager.reconnectStates.has("backoff-host"), false, "successful connect clears reconnect state");
  manager.hosts.hosts.clear();
  shouldSucceed = false;
  assert.equal(manager.scheduleReconnect("backoff-host"), true);
  assert.equal(scheduledDelays.at(-1), 1000, "after success, next disconnect restarts backoff at initial delay");
});
