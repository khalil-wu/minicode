"use strict";
const { desktopRoot, requireDesktop } = require("../support/desktop");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const http = require("node:http");
const { RemoteDesktop } = require("../../remote-desktop");
const { IPC_CAPABILITIES } = require("../../security");

test("personalization lists only real connected hosts and keeps per-host tokens in main", async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-personalization-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const remote = new RemoteDesktop({ userData: directory, windowManager: { getMainWindows: () => [] } });
  const actualRuntime = { apiBaseUrl: "http://127.0.0.1:9911", runtimeToken: "private-connected-token" };
  const localRuntime = { apiBaseUrl: "http://127.0.0.1:9912", runtimeToken: "private-local-token" };
  remote.hosts.hosts.set("remote-a", { closed: false, status: "connected", connection: { id: "remote-a", displayName: "Lab", kind: "ssh", color: "blue" }, runtime: () => actualRuntime });
  remote.hosts.hosts.set("offline-b", { closed: false, status: "disconnected", connection: { id: "offline-b", displayName: "Offline", kind: "wsl" } });
  remote.hosts.connect = () => { throw new Error("Preferences must never connect or authenticate a host"); };
  const hosts = remote.settingsHosts();
  assert.deepEqual(hosts, [{ id: "local", displayName: "Local", kind: "local" }, { id: "remote-a", displayName: "Lab", kind: "ssh", color: "blue" }]);
  assert.equal(JSON.stringify(hosts).includes("private-"), false);
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    requests.push({ url: String(url), ...init });
    return Response.json({ feature_enabled: true, memories: { generate_memories: true, use_memories: true, disable_on_external_context: false } });
  });
  const payload = await remote.settingsRequest("remote-a", "update-memory", { enabled: true }, localRuntime);
  await remote.settingsRequest("local", "read-memory", undefined, localRuntime);
  assert.equal(payload.feature_enabled, true);
  assert.equal(requests[0].url, "http://127.0.0.1:9911/api/settings/memory");
  assert.equal(requests[0].headers["X-MiniCode-Token"], "private-connected-token");
  assert.deepEqual(JSON.parse(requests[0].body), { enabled: true });
  assert.equal(requests[1].headers["X-MiniCode-Token"], "private-local-token");
  assert.equal(JSON.stringify(payload).includes("private-"), false);
  await assert.rejects(remote.settingsRequest("offline-b", "read-memory", undefined, localRuntime), /disconnected/);
  await assert.rejects(remote.settingsRequest("remote-a", "/api/llm/settings", undefined, localRuntime), /Unknown settings/);
  assert.equal(requests.length, 2);
});

test("preload forwards selected-host operations without replacing the window runtime", async () => {
  const owned = { apiBaseUrl: "http://127.0.0.1:8000", wsBaseUrl: "ws://127.0.0.1:8000", runtimeToken: "owned-window-token" };
  const invokes = [];
  let exposed;
  const electron = {
    ipcRenderer: { sendSync: () => owned, on() {}, removeListener() {}, invoke: async (...args) => { invokes.push(args); return {}; } },
    contextBridge: { exposeInMainWorld: (_key, value) => { exposed = value; } },
  };
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "preload.js"), "utf8"), {
    require: name => name === "electron" ? electron : requireDesktop(name), process: { ...process, contextIsolated: true, argv: ["electron"], env: {} },
    console, Buffer, URL, setTimeout, clearTimeout, crypto: require("node:crypto").webcrypto,
  });
  await exposed.desktop.settings.listHosts();
  await exposed.desktop.settings.request("remote-a", "update-instructions", { instructions: "owned draft" });
  assert.deepEqual(invokes, [["minicode:settings:listHosts"], ["minicode:settings:request", "remote-a", "update-instructions", { instructions: "owned draft" }]]);
  assert.equal(exposed.apiBaseUrl, owned.apiBaseUrl);
  assert.equal(exposed.runtimeToken, owned.runtimeToken);
  assert.equal(IPC_CAPABILITIES.has("minicode:settings:listHosts"), true);
  assert.equal(IPC_CAPABILITIES.has("minicode:settings:request"), true);
  assert.equal(exposed.desktop.personalizations, undefined);
  assert.equal(IPC_CAPABILITIES.has("minicode:personalizations:request"), false);
});

test("settings config transport reads and writes the actual connected server with null cwd and its own version", async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-settings-config-"));
  t.after(() => fs.rmSync(directory, { recursive: true }));
  const receipts = [], states = {
    local: { path: "/local/profile/config.toml", version: "local-v1", web_search: "cached" },
    remote: { path: "/remote/profile/config.toml", version: "remote-v1", web_search: "cached" },
  };
  async function serverRuntime(owner) {
    const token = `${owner}-actual-private-token`;
    const server = http.createServer((request, response) => {
      const url = new URL(request.url, "http://config-fixture");
      let body = "";
      request.on("data", chunk => { body += chunk; });
      request.on("end", () => {
        const payload = body ? JSON.parse(body) : undefined;
        receipts.push({ owner, url, method: request.method, token: request.headers["x-minicode-token"], payload });
        response.setHeader("Content-Type", "application/json");
        if (request.headers["x-minicode-token"] !== token) {
          response.writeHead(401).end(JSON.stringify({ detail: "Wrong settings host token" }));
          return;
        }
        if (url.pathname !== "/api/settings/agent-config") {
          response.writeHead(404).end(JSON.stringify({ detail: "Unknown registered settings route" }));
          return;
        }
        if (request.method === "PUT") {
          if (payload.scope_id !== "user" || payload.expected_version !== states[owner].version) {
            response.writeHead(409).end(JSON.stringify({ detail: "Connected config version changed" }));
            return;
          }
          states[owner] = { ...states[owner], web_search: payload.web_search, version: `${owner}-v2` };
        }
        const state = states[owner];
        response.end(JSON.stringify({ path: state.path, default_scope_id: "user", effective: { web_search: state.web_search },
          scopes: [{ id: "user", path: state.path, version: state.version }],
          ...request.method === "PUT" ? { write: { status: "applied", path: state.path, version: state.version } } : {} }));
      });
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    return { apiBaseUrl: `http://127.0.0.1:${server.address().port}`, runtimeToken: token };
  }
  const localRuntime = await serverRuntime("local"), connectedRuntime = await serverRuntime("remote");
  const remote = new RemoteDesktop({ userData: directory, windowManager: { getMainWindows: () => [] } });
  remote.hosts.hosts.set("remote-a", { closed: false, status: "connected", connection: { id: "remote-a", displayName: "Connected Lab", kind: "ssh" }, runtime: () => connectedRuntime });
  remote.hosts.hosts.set("offline-b", { closed: false, status: "disconnected", connection: { id: "offline-b", displayName: "Offline", kind: "wsl" } });
  remote.hosts.connect = () => { throw new Error("Settings must not connect or authenticate a host"); };
  const before = await remote.settingsRequest("remote-a", "read-config", { workspace_root: null }, localRuntime);
  await remote.settingsRequest("local", "read-config", { workspace_root: "/actual local/工程" }, localRuntime);
  const saved = await remote.settingsRequest("remote-a", "update-config", { workspace_root: null, scope_id: "user", expected_version: before.scopes[0].version, web_search: "live" }, localRuntime);
  assert.deepEqual(receipts.map(receipt => [receipt.owner, receipt.method, receipt.url.searchParams.get("workspace_root")]), [
    ["remote", "GET", null], ["local", "GET", "/actual local/工程"], ["remote", "PUT", null],
  ]);
  assert.equal(receipts[0].url.searchParams.has("workspace_root"), false);
  assert.equal(receipts[0].token, connectedRuntime.runtimeToken);
  assert.equal(receipts[1].token, localRuntime.runtimeToken);
  assert.deepEqual(receipts[2].payload, { workspace_root: null, scope_id: "user", expected_version: "remote-v1", web_search: "live" });
  assert.equal(saved.effective.web_search, "live");
  assert.equal(states.local.web_search, "cached");
  assert.equal(JSON.stringify(saved).includes("actual-private-token"), false);
  await assert.rejects(remote.settingsRequest("offline-b", "read-config", { workspace_root: null }, localRuntime), /disconnected/);
  assert.equal(receipts.length, 3);
  await assert.rejects(remote.settingsRequest("remote-a", "update-config", { workspace_root: null, scope_id: "user", expected_version: "stale-version", web_search: "disabled" }, localRuntime), /Connected config version changed/);
  assert.equal(states.remote.web_search, "live");
});

test("code-navigation host routing hits the selected host backend with its token and canonicalizes host_id=local", async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-codenav-host-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const receipts = [];
  const stateByHost = {
    local: { enabled: true, runningCount: 1 },
    remote: { enabled: true, runningCount: 2 },
  };
  async function startHost(owner) {
    const token = `${owner}-nav-secret-token`;
    const server = http.createServer((request, response) => {
      const url = new URL(request.url, "http://nav-fixture");
      let body = "";
      request.on("data", chunk => { body += chunk; });
      request.on("end", () => {
        const payload = body ? JSON.parse(body) : undefined;
        receipts.push({ owner, method: request.method, pathname: url.pathname, search: Object.fromEntries(url.searchParams), token: request.headers["x-minicode-token"], payload });
        response.setHeader("Content-Type", "application/json");
        if (request.headers["x-minicode-token"] !== token) {
          response.writeHead(401).end(JSON.stringify({ detail: "Wrong code-navigation token" }));
          return;
        }
        if (url.pathname === "/api/settings/code-navigation" && request.method === "PUT") {
          assert.equal(payload.host_id, "local");
          if (typeof payload.enabled === "boolean") stateByHost[owner].enabled = payload.enabled;
        } else if (url.pathname === "/api/settings/code-navigation/servers/stop" && request.method === "POST") {
          assert.equal(payload.host_id, "local");
          stateByHost[owner].runningCount = 0;
        } else if (url.pathname === "/api/settings/code-navigation" && request.method === "GET") {
          assert.equal(url.searchParams.get("host_id"), "local");
        } else {
          response.writeHead(404).end(JSON.stringify({ detail: "Not found" }));
          return;
        }
        response.end(JSON.stringify({
          host_id: "local",
          enabled: stateByHost[owner].enabled,
          projects: [],
          languages: [],
          servers: [{ id: "pyright", name: "Pyright", languages: ["Python"], version: "1.1.0", installed: true, status: stateByHost[owner].runningCount > 0 ? "running" : "installed", running_count: stateByHost[owner].runningCount, path: null, can_remove: false }],
        }));
      });
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    return { apiBaseUrl: `http://127.0.0.1:${server.address().port}`, runtimeToken: token };
  }
  const localRuntime = await startHost("local");
  const remoteRuntime = await startHost("remote");
  const remote = new RemoteDesktop({ userData: directory, windowManager: { getMainWindows: () => [] } });
  remote.hosts.hosts.set("ssh-b", { closed: false, status: "connected", connection: { id: "ssh-b", displayName: "Remote B", kind: "ssh" }, runtime: () => remoteRuntime });
  remote.hosts.hosts.set("offline-b", { closed: false, status: "disconnected", connection: { id: "offline-b", displayName: "Offline", kind: "wsl" } });

  const remoteBefore = await remote.settingsRequest("ssh-b", "read-code-navigation", { workspace_root: "/remote/repo" }, localRuntime);
  assert.equal(remoteBefore.servers[0].running_count, 2);
  const remoteDisabled = await remote.settingsRequest("ssh-b", "update-code-navigation", { host_id: "ssh-b", workspace_root: "/remote/repo", enabled: false }, localRuntime);
  assert.equal(remoteDisabled.enabled, false);
  const remoteStopped = await remote.settingsRequest("ssh-b", "stop-code-navigation-server", { server_id: "pyright", host_id: "ssh-b", workspace_root: "/remote/repo" }, localRuntime);
  assert.equal(remoteStopped.servers[0].running_count, 0);
  const localSnap = await remote.settingsRequest("local", "read-code-navigation", { workspace_root: "/local/repo" }, localRuntime);
  assert.equal(localSnap.enabled, true);
  assert.equal(localSnap.servers[0].running_count, 1);

  assert.deepEqual(receipts.map(r => [r.owner, r.method, r.pathname]), [
    ["remote", "GET", "/api/settings/code-navigation"],
    ["remote", "PUT", "/api/settings/code-navigation"],
    ["remote", "POST", "/api/settings/code-navigation/servers/stop"],
    ["local", "GET", "/api/settings/code-navigation"],
  ]);
  assert.equal(stateByHost.local.enabled, true);
  assert.equal(stateByHost.remote.enabled, false);
  await assert.rejects(remote.settingsRequest("offline-b", "read-code-navigation", { workspace_root: "" }, localRuntime), /disconnected/);
});

test("W10FW12B-01: settingsRequest proxies worktrees, storage, and code-navigation remove actions to the selected host with isolated tokens", async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-w10chk03-proxy-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const receipts = [];
  async function startHost(owner) {
    const token = `${owner}-proxy-secret-token`;
    const server = http.createServer((request, response) => {
      const url = new URL(request.url, "http://proxy-fixture");
      let body = "";
      request.on("data", chunk => { body += chunk; });
      request.on("end", () => {
        const payload = body ? JSON.parse(body) : undefined;
        receipts.push({ owner, method: request.method, pathname: url.pathname, search: Object.fromEntries(url.searchParams), token: request.headers["x-minicode-token"], payload });
        response.setHeader("Content-Type", "application/json");
        if (request.headers["x-minicode-token"] !== token) {
          response.writeHead(401).end(JSON.stringify({ detail: "Wrong host token" }));
          return;
        }
        if (url.pathname === "/api/settings/worktrees") {
          response.end(JSON.stringify({ default_creation_preference: payload?.default_creation_preference ?? "ask", confirm_before_delete: true, worktree_root: `/${owner}/wt`, default_worktree_root: `/${owner}/wt`, auto_cleanup_enabled: true, keep_count: 10, upstream_refresh_mode: "never" }));
        } else if (url.pathname === "/api/settings/worktrees/managed") {
          response.end(JSON.stringify({ worktrees: [{ path: `/${owner}/wt/t1`, repo_root: `/${owner}/repo`, branch: "main", pinned: false, conversation_ids: [], can_remove: true, protection_reason: "" }] }));
        } else if (url.pathname === "/api/settings/worktrees/repositories") {
          response.end(JSON.stringify({ repositories: [{ repository: { host_id: owner, common_dir: `/${owner}/repo/.git`, root: `/${owner}/repo` }, preference: payload?.preference ?? "always", cwd: `/${owner}/repo` }] }));
        } else if (url.pathname === "/api/settings/worktrees/remove") {
          response.end(JSON.stringify({ removed: true, path: payload?.path }));
        } else if (url.pathname === "/api/settings/storage") {
          response.end(JSON.stringify({ path: `/${owner}/data`, root_bytes: owner === "remote" ? 99_000 : 11_000, total_bytes: owner === "remote" ? 99_000 : 11_000, categories: [{ name: "chats", bytes: 5000 }] }));
        } else if (url.pathname === "/api/settings/code-navigation/servers/remove") {
          assert.equal(payload.host_id, "local");
          response.end(JSON.stringify({ host_id: "local", enabled: true, projects: [], languages: [], servers: [] }));
        } else {
          response.writeHead(404).end(JSON.stringify({ detail: "Not found" }));
        }
      });
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    return { apiBaseUrl: `http://127.0.0.1:${server.address().port}`, runtimeToken: token };
  }

  const localRuntime = await startHost("local");
  const remoteRuntime = await startHost("remote");
  const remote = new RemoteDesktop({ userData: directory, windowManager: { getMainWindows: () => [] } });
  remote.hosts.hosts.set("ssh-lab", { closed: false, status: "connected", connection: { id: "ssh-lab", displayName: "SSH Lab", kind: "ssh" }, runtime: () => remoteRuntime });
  remote.hosts.hosts.set("offline-node", { closed: false, status: "disconnected", connection: { id: "offline-node", displayName: "Offline", kind: "ssh" } });

  const wt = await remote.settingsRequest("ssh-lab", "read-worktrees", undefined, localRuntime);
  assert.equal(wt.worktree_root, "/remote/wt");
  const managed = await remote.settingsRequest("ssh-lab", "read-worktrees-managed", undefined, localRuntime);
  assert.equal(managed.worktrees[0].path, "/remote/wt/t1");
  const repos = await remote.settingsRequest("ssh-lab", "read-worktrees-repositories", undefined, localRuntime);
  assert.equal(repos.repositories[0].repository.root, "/remote/repo");
  const updatedWt = await remote.settingsRequest("ssh-lab", "update-worktrees", { default_creation_preference: "dirty" }, localRuntime);
  assert.equal(updatedWt.default_creation_preference, "dirty");
  const updatedRepo = await remote.settingsRequest("ssh-lab", "update-worktrees-repositories", { repository: repos.repositories[0].repository, cwd: "/remote/repo", preference: "never" }, localRuntime);
  assert.equal(updatedRepo.repositories[0].preference, "never");
  const removedWt = await remote.settingsRequest("ssh-lab", "remove-worktree", { path: "/remote/wt/t1", force: true }, localRuntime);
  assert.equal(removedWt.removed, true);
  const storage = await remote.settingsRequest("ssh-lab", "read-storage", { workspace_root: "/remote/ws" }, localRuntime);
  assert.equal(storage.total_bytes, 99_000);
  const removedServer = await remote.settingsRequest("ssh-lab", "remove-code-navigation-server", { server_id: "pyright", host_id: "ssh-lab", workspace_root: "/remote/ws" }, localRuntime);
  assert.equal(removedServer.enabled, true);

  assert.deepEqual(receipts.map(r => [r.owner, r.method, r.pathname]), [
    ["remote", "GET", "/api/settings/worktrees"],
    ["remote", "GET", "/api/settings/worktrees/managed"],
    ["remote", "GET", "/api/settings/worktrees/repositories"],
    ["remote", "PUT", "/api/settings/worktrees"],
    ["remote", "PUT", "/api/settings/worktrees/repositories"],
    ["remote", "POST", "/api/settings/worktrees/remove"],
    ["remote", "GET", "/api/settings/storage"],
    ["remote", "POST", "/api/settings/code-navigation/servers/remove"],
  ]);
  assert.equal(receipts[6].search.workspace_root, "/remote/ws");
  await assert.rejects(remote.settingsRequest("offline-node", "read-storage", undefined, localRuntime), /disconnected/);
});

test("cold start holds local settings reads for the existing launch without delaying connected hosts", async () => {
  const handlers = new Map(), moduleBox = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "ipc-handlers.js"), "utf8"), {
    module: moduleBox, process, console,
    require: name => name === "electron"
      ? { ipcMain: { on() {}, handle: (channel, handler) => handlers.set(channel, handler) } }
      : requireDesktop(name),
  });
  const contents = { id: 37, mainFrame: {} };
  const event = { sender: contents, senderFrame: contents.mainFrame };
  const window = { webContents: contents, isDestroyed: () => false };
  const requests = [];
  let ready, revision = 1;
  let pending = new Promise(resolve => { ready = resolve; });
  moduleBox.exports.init({
    getWindowForSender: sender => sender === contents ? window : null,
    getWindowRecord: () => ({ windowInstanceId: "settings-owner" }),
    getPendingBackendLaunch: () => pending,
    getBackendRuntimeConfig: () => ({ revision }),
    getRemoteDesktop: () => ({ settingsRequest(host, action, _payload, runtime) {
      requests.push([host, action, runtime.revision]);
      return action;
    } }),
  });
  moduleBox.exports.registerIpcHandlers();
  const request = handlers.get("minicode:settings:request");
  const memory = request(event, "local", "read-memory");
  const instructions = request(event, "local", "read-instructions");
  assert.equal(await request(event, "ssh-lab", "read-instructions"), "read-instructions");
  assert.deepEqual(requests, [["ssh-lab", "read-instructions", 1]]);
  revision = 2;
  ready();
  assert.deepEqual(await Promise.all([memory, instructions]), ["read-memory", "read-instructions"]);
  assert.deepEqual(requests.slice(1), [["local", "read-memory", 2], ["local", "read-instructions", 2]]);
  pending = Promise.reject(new Error("startup failed"));
  await assert.rejects(request(event, "local", "read-instructions"), /startup failed/);
  assert.equal(requests.length, 3);
  pending = null;
  assert.equal(await request(event, "local", "read-instructions"), "read-instructions");
  assert.equal(requests.length, 4);
});
