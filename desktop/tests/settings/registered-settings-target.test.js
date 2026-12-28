"use strict";
const { desktopRoot, requireDesktop } = require("../support/desktop");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const http = require("node:http");
const vm = require("node:vm");
const security = require("../../security");
const { RemoteDesktop } = require("../../remote-desktop");

async function settingsFixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-registered-settings-"));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    fs.rmSync(directory, { recursive: true });
  });
  const projectRoot = path.join(directory, "repository");
  const workspace = path.join(projectRoot, "child");
  const projectConfig = path.join(projectRoot, ".minicode", "config.toml");
  const projectScopeId = `project:${projectRoot}`;
  const settingsPath = path.join(directory, "profile", "settings.json");
  const dataPath = path.join(directory, "profile", "data");
  const profileHook = path.join(directory, "profile", "audit.config.toml");
  const managedConfig = path.join(directory, "managed-settings.json");
  const pluginHook = path.join(directory, "installed", "fixture-plugin", ".minicode-plugin", "plugin.json");
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(path.dirname(projectConfig));
  fs.writeFileSync(projectConfig, "# authored project\n");
  fs.mkdirSync(dataPath, { recursive: true });
  fs.mkdirSync(path.dirname(pluginHook), { recursive: true });
  for (const target of [settingsPath, profileHook, pluginHook, managedConfig]) fs.writeFileSync(target, "fixture");
  const projectHook = path.join(projectRoot, ".minicode", "hooks.json");
  fs.writeFileSync(projectHook, JSON.stringify({ hooks: {} }));
  const hooks = new Map([
    ["profile-key", { path: profileHook, workspace_root: "" }],
    ["plugin-key", { path: pluginHook, workspace_root: "" }],
    ["project-key", { path: projectHook, workspace_root: projectRoot }],
  ]);
  const configs = new Map([["user", { path: profileHook, workspace_root: "" }], ["managed", { path: managedConfig, workspace_root: "" }],
    [projectScopeId, { path: projectConfig, workspace_root: projectRoot }]]);
  const importedFiles = new Map([["actual-import\0actual-item", { path: profileHook, workspace_root: "" }]]);
  security.init({ initialRoots: [workspace], readOnlyRoots: [], userOutputRoots: [] });
  const requests = [];
  const opened = [];
  const preferredOwners = [], preferredOpened = [];
  const state = { status: 200, detail: "Settings catalog rejected this action", shellError: "", shellException: null,
    fileTarget: "cursor", targetException: null };
  const server = http.createServer((request, response) => {
    const url = new URL(request.url, "http://fixture");
    requests.push({ url, token: request.headers["x-minicode-token"], cache: request.headers["cache-control"] });
    response.setHeader("Content-Type", "application/json");
    if (request.headers["x-minicode-token"] !== "owned-runtime-token") {
      response.writeHead(401).end(JSON.stringify({ detail: "Wrong runtime token" }));
      return;
    }
    if (state.status !== 200) {
      response.writeHead(state.status).end(JSON.stringify({ detail: state.detail }));
      return;
    }
    const kind = url.searchParams.get("kind");
    const requestedWorkspace = url.searchParams.get("workspace_root") || "";
    if (kind === "workspace") {
      if (requestedWorkspace && requestedWorkspace !== workspace) {
        response.writeHead(403).end(JSON.stringify({ detail: "Workspace folder is not registered or trusted." }));
        return;
      }
      response.end(JSON.stringify({ path: workspace }));
      return;
    }
    const target = kind === "config" ? url.searchParams.has("scope_id") ? configs.get(url.searchParams.get("scope_id")) : { path: settingsPath }
      : kind === "import-item" ? importedFiles.get(`${url.searchParams.get("import_id")}\0${url.searchParams.get("item_id")}`)
      : kind === "data" ? { path: dataPath } : hooks.get(url.searchParams.get("hook_key")) ?? null;
    if (!target) response.writeHead(404).end(JSON.stringify({ detail: kind === "config" ? "Configuration scope is no longer available."
      : kind === "import-item" ? "This file is not registered in a successful import result." : "Hook is no longer registered; reload its configuration." }));
    else response.end(JSON.stringify(target));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const apiBaseUrl = `http://127.0.0.1:${server.address().port}`;
  const handlers = new Map();
  const mainFrame = {};
  const webContents = { mainFrame };
  const window = { webContents, isDestroyed: () => false };
  const record = { windowInstanceId: "settings-window" };
  const sender = { event: { sender: webContents, senderFrame: mainFrame } };
  const runtimeOwners = [], backendRuntimeReads = [], createdWindows = [], focusedWindows = [];
  const localRuntime = { apiBaseUrl, runtimeToken: "owned-runtime-token" };
  const remoteDesktop = new RemoteDesktop({ userData: directory, windowManager: { getMainWindows: () => [window] } });
  remoteDesktop.hosts.connect = () => { throw new Error("Settings opening must not connect or authenticate a host"); };
  async function addRemote({ id = "connected-host", platform = "linux", file = "/home/lab/.minicode/audit.config.toml", includeWorkspaceRoot = true } = {}) {
    const remoteServer = http.createServer((request, response) => {
      const url = new URL(request.url, "http://remote-fixture");
      requests.push({ url, token: request.headers["x-minicode-token"], host: id });
      response.setHeader("Content-Type", "application/json");
      if (request.headers["x-minicode-token"] !== "actual-connected-host-token") {
        response.writeHead(401).end(JSON.stringify({ detail: "Wrong remote runtime token" }));
        return;
      }
      const isSupportedConfig = url.pathname === "/api/settings/open-target" && url.searchParams.get("scope_id") === "user";
      const isSupportedHook = url.pathname === "/api/settings/open-target" && url.searchParams.get("kind") === "hook" && url.searchParams.get("hook_key") === "profile-key";
      if (!isSupportedConfig && !isSupportedHook) {
        response.writeHead(404).end(JSON.stringify({ detail: "Remote configuration scope is no longer available." }));
        return;
      }
      response.end(JSON.stringify(includeWorkspaceRoot ? { path: file, workspace_root: "" } : { path: file }));
    });
    await new Promise(resolve => remoteServer.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise(resolve => remoteServer.close(resolve)));
    const remoteRuntime = { apiBaseUrl: `http://127.0.0.1:${remoteServer.address().port}`, runtimeToken: "actual-connected-host-token",
      remoteHost: { id, displayName: "Connected Lab", kind: "ssh", platform, home: platform === "win32" ? "C:\\Users\\Lab" : "/home/lab", generation: "actual-host-generation" } };
    remoteDesktop.hosts.hosts.set(id, { closed: false, status: "connected", connection: { id, displayName: "Connected Lab", kind: "ssh" }, runtime: () => remoteRuntime });
    return remoteRuntime;
  }
  const moduleBox = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "ipc-handlers.js"), "utf8"), {
    module: moduleBox, process, console, URL, fetch,
    require: name => name === "electron" ? {
      ipcMain: { on() {}, handle: (name, handler) => handlers.set(name, handler) },
      shell: { openPath: async target => {
        opened.push(target);
        if (state.shellException) throw state.shellException;
        return state.shellError;
      } },
    } : name === "./open-targets" ? { openInTarget: async (opener, target) => {
      preferredOpened.push({ id: opener.id, path: target });
      if (state.targetException) throw state.targetException;
    } } : requireDesktop(name),
  });
  moduleBox.exports.init({
    getWindowForSender: contents => contents === webContents ? window : null,
    getWindowRecord: owner => { assert.equal(owner, window); return record; },
    getRemoteDesktop: () => remoteDesktop,
    getBackendRuntimeConfig: () => { backendRuntimeReads.push(localRuntime); return localRuntime; },
    createNewWindow: async options => { createdWindows.push(options); return { id: "actual-target-window" }; },
    focusMainWindow: target => { focusedWindows.push(target); },
    desktopPreferences: {
      preferredFileOpenTarget: owner => { preferredOwners.push(owner); return state.fileTarget; },
      fileOpenTarget: async id => [{ id: "cursor", kind: "editor" }, { id: "system", kind: "systemDefault" }].find(target => target.id === id),
    },
    getRuntimeConfig: owner => {
      runtimeOwners.push(owner);
      return localRuntime;
    },
  });
  moduleBox.exports.registerIpcHandlers();
  let runtime;
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "preload.js"), "utf8"), {
    require: () => ({
      ipcRenderer: { on() {}, removeListener() {}, sendSync: () => ({}),
        invoke: async (channel, ...args) => handlers.get(channel)(sender.event, ...args) },
      contextBridge: { exposeInMainWorld: (_key, value) => { runtime = value; } },
    }),
    process: { env: {}, argv: [], contextIsolated: true, platform: "win32", arch: "x64" }, window: {}, console,
  });
  return { directory, workspace, settingsPath, dataPath, profileHook, pluginHook, projectHook, hooks, requests, opened,
    managedConfig, projectRoot, projectConfig, projectScopeId, configs, importedFiles, preferredOwners, preferredOpened,
    state, sender, record, window, runtimeOwners, backendRuntimeReads, remoteDesktop, addRemote, createdWindows, focusedWindows, open: request => runtime.desktop.settings.openTarget(request) };
}

test("real preload opens registered profile and installed settings without granting generic roots or accepting renderer paths", async t => {
  const fixture = await settingsFixture(t);
  const originalRoots = [...security.getTrustedWorkspaceRoots()];
  const cases = [
    [{ kind: "config", workspaceRoot: fixture.workspace }, fixture.profileHook],
    [{ kind: "config", scopeId: "user", workspaceRoot: fixture.workspace }, fixture.profileHook],
    [{ kind: "config", scopeId: "managed", workspaceRoot: fixture.workspace }, fixture.managedConfig],
    [{ kind: "data" }, fixture.dataPath],
    [{ kind: "hook", hookKey: "profile-key", workspaceRoot: fixture.workspace }, fixture.profileHook],
    [{ kind: "hook", hookKey: "plugin-key" }, fixture.pluginHook],
  ];
  for (const [request, target] of cases) {
    assert.equal(security.isReadablePath(target), false);
    assert.equal(await fixture.open({ ...request, path: path.join(fixture.workspace, "forged.json"),
      apiBaseUrl: "http://untrusted.invalid", runtimeToken: "renderer-token", runtime: { runtimeToken: "forged" } }), true);
    const receipt = fixture.requests.at(-1);
    assert.equal(receipt.url.pathname, "/api/settings/open-target");
    assert.equal(receipt.token, "owned-runtime-token");
    assert.equal(receipt.url.searchParams.get("workspace_root"), request.workspaceRoot ?? "");
    assert.equal(receipt.url.searchParams.get("kind"), request.kind);
    assert.equal(receipt.url.searchParams.get("hook_key"), request.hookKey ?? null);
    assert.equal(receipt.url.searchParams.get("scope_id"), request.kind === "config" ? request.scopeId ?? "user" : null);
    assert.equal(receipt.url.searchParams.has("path"), false);
    assert.equal(receipt.url.searchParams.has("runtimeToken"), false);
    assert.equal(["config", "hook"].includes(request.kind) ? fixture.preferredOpened.at(-1).path : fixture.opened.at(-1), target);
    assert.equal(security.isReadablePath(target), false);
  }
  assert.deepEqual(fixture.runtimeOwners, cases.filter(([request]) => request.kind !== "config").map(() => fixture.window));
  assert.equal(fixture.backendRuntimeReads.length, cases.filter(([request]) => request.kind === "config").length);
  assert.deepEqual(fixture.preferredOwners, [undefined, undefined, undefined, undefined, undefined]);
  assert.deepEqual([...security.getTrustedWorkspaceRoots()], originalRoots);
  assert.throws(() => security.assertTrustedPath(fixture.settingsPath), /outside the trusted workspace/);
});

test("removed hook registration rejects through the preload without opening its old source", async t => {
  const fixture = await settingsFixture(t);
  fixture.hooks.delete("plugin-key");
  await assert.rejects(fixture.open({ kind: "hook", hookKey: "plugin-key" }), /Hook is no longer registered/);
  assert.equal(fixture.requests.length, 1);
  assert.deepEqual(fixture.opened, []);
});

test("the authenticated settings catalog's refusal reaches the preload caller", async t => {
  const fixture = await settingsFixture(t);
  fixture.state.status = 403;
  await assert.rejects(fixture.open({ kind: "config" }), /Settings catalog rejected this action/);
  assert.deepEqual(fixture.opened, []);
});

test("a wrong frame cannot reach the settings catalog or shell", async t => {
  const fixture = await settingsFixture(t);
  fixture.sender.event = { ...fixture.sender.event, senderFrame: {} };
  await assert.rejects(fixture.open({ kind: "config" }), { code: "ERR_UNTRUSTED_IPC_SENDER" });
  assert.deepEqual(fixture.requests, []);
  assert.deepEqual(fixture.opened, []);
  assert.deepEqual(fixture.runtimeOwners, []);
});

test("the real remote channel policy rejects local opening before any fetch or shell action", async t => {
  const fixture = await settingsFixture(t);
  assert.equal(RemoteDesktop.prototype.invokes("minicode:settings:openTarget"), false);
  fixture.record.remoteHostId = "connected-host";
  await assert.rejects(fixture.open({ kind: "data" }), /Remote settings paths cannot be opened/);
  assert.deepEqual(fixture.requests, []);
  assert.deepEqual(fixture.opened, []);
});

test("an OS shell error string rejects the registered data folder through the dedicated preload method", async t => {
  const fixture = await settingsFixture(t);
  fixture.state.shellError = "Windows could not open the registered data folder";
  await assert.rejects(fixture.open({ kind: "data" }), /Windows could not open the registered data folder/);
  assert.deepEqual(fixture.opened, [fixture.dataPath]);
});

test("an OS shell exception retains its actual error through the dedicated preload method", async t => {
  const fixture = await settingsFixture(t);
  const error = new Error("Shell bridge disconnected");
  fixture.state.shellException = error;
  await assert.rejects(fixture.open({ kind: "data" }), error);
  assert.deepEqual(fixture.opened, [fixture.dataPath]);
});

test("hook opening routes through preferredFileOpenTarget across MiniCode editor, project opener, and projectless external targets", async t => {
  const fixture = await settingsFixture(t);
  const roots = [...security.getTrustedWorkspaceRoots()];

  // 1. MiniCode internal editor returns { openInEditor: true, path, workspaceRoot } with captured owner params.
  fixture.state.fileTarget = "minicode";
  const builtIn = await fixture.open({
    kind: "hook", hookKey: "profile-key",
    editorWorkspaceRoot: fixture.workspace, sessionId: "hook-editor-session", conversationId: "",
  });
  assert.equal(builtIn.openInEditor, true);
  assert.equal(builtIn.path, fixture.profileHook);
  assert.equal(builtIn.workspaceRoot, fixture.workspace);
  const editorReq = fixture.requests.at(-1).url;
  assert.equal(editorReq.searchParams.get("hook_key"), "profile-key");
  assert.equal(editorReq.searchParams.get("editor_workspace_root"), fixture.workspace);
  assert.equal(editorReq.searchParams.get("session_id"), "hook-editor-session");
  assert.equal(editorReq.searchParams.get("conversation_id"), "");
  assert.deepEqual(fixture.opened, []);
  assert.deepEqual(fixture.preferredOpened, []);

  // 2. MiniCode target requires an editor workspace owner when window has no active workspace.
  await assert.rejects(
    fixture.open({ kind: "hook", hookKey: "profile-key", editorWorkspaceRoot: "", sessionId: "hook-editor-session", conversationId: "" }),
    /editor workspace owner is required/i,
  );
  const noOwnerReq = fixture.requests.at(-1).url;
  assert.equal(noOwnerReq.searchParams.has("editor_workspace_root"), false);
  assert.equal(noOwnerReq.searchParams.has("session_id"), false);

  // 3. External opener (even without editorWorkspaceRoot) routes via openInTarget using project owner for project hooks.
  fixture.state.fileTarget = "cursor";
  assert.equal(await fixture.open({ kind: "hook", hookKey: "project-key", editorWorkspaceRoot: "", sessionId: "hook-editor-session", conversationId: "" }), true);
  assert.equal(fixture.preferredOwners.at(-1), fixture.projectRoot);
  assert.deepEqual(fixture.preferredOpened.at(-1), { id: "cursor", path: fixture.projectHook });
  assert.deepEqual(fixture.opened, []);

  // 4. System default target also flows through fileOpenTarget("system") -> openInTarget rather than bypassing preferences.
  fixture.state.fileTarget = "system";
  assert.equal(await fixture.open({ kind: "hook", hookKey: "profile-key" }), true);
  assert.deepEqual(fixture.preferredOpened.at(-1), { id: "system", path: fixture.profileHook });
  assert.deepEqual(fixture.opened, []);

  // 5. Remote window still rejects local hook opening before fetching.
  fixture.record.remoteHostId = "connected-host";
  await assert.rejects(fixture.open({ kind: "hook", hookKey: "profile-key" }), /Remote settings paths cannot be opened/);
  assert.equal(security.isReadablePath(fixture.profileHook), false);
  assert.deepEqual([...security.getTrustedWorkspaceRoots()], roots);
});

test("project opening uses the catalog file and its workspace preference without granting its ancestor directory", async t => {
  const fixture = await settingsFixture(t);
  const roots = [...security.getTrustedWorkspaceRoots()];
  const original = fs.readFileSync(fixture.projectConfig, "utf8");
  assert.equal(security.isReadablePath(fixture.projectConfig), false);
  assert.equal(await fixture.open({ kind: "config", scopeId: fixture.projectScopeId, workspaceRoot: fixture.workspace,
    path: fixture.profileHook, targetId: "system", projectWorkspaceRoot: fixture.directory }), true);
  assert.deepEqual(fixture.preferredOwners, [fixture.projectRoot]);
  assert.deepEqual(fixture.preferredOpened, [{ id: "cursor", path: fixture.projectConfig }]);
  assert.deepEqual(fixture.opened, []);
  assert.equal(fs.readFileSync(fixture.projectConfig, "utf8"), original);
  assert.equal(fixture.requests[0].url.searchParams.get("workspace_root"), fixture.workspace);
  assert.equal(fixture.requests[0].url.searchParams.get("scope_id"), fixture.projectScopeId);
  assert.equal(fixture.requests[0].url.searchParams.has("path"), false);
  assert.equal(security.isReadablePath(fixture.projectConfig), false);
  assert.deepEqual([...security.getTrustedWorkspaceRoots()], roots);
});

test("a built-in project target returns only the registered file and owner for the existing editor consumer", async t => {
  const fixture = await settingsFixture(t);
  fixture.state.fileTarget = "minicode";
  const opened = await fixture.open({ kind: "config", scopeId: fixture.projectScopeId, workspaceRoot: fixture.workspace,
    editorWorkspaceRoot: fixture.workspace, sessionId: "actual-editor-session", conversationId: "" });
  assert.equal(opened.openInEditor, true);
  assert.equal(opened.path, fixture.projectConfig);
  assert.equal(opened.workspaceRoot, fixture.workspace);
  assert.deepEqual(fixture.opened, []);
  assert.deepEqual(fixture.preferredOpened, []);
  assert.equal(security.isReadablePath(fixture.projectConfig), false);
  assert.equal(fixture.requests[0].url.searchParams.get("editor_workspace_root"), fixture.workspace);
  assert.equal(fixture.requests[0].url.searchParams.get("session_id"), "actual-editor-session");
  assert.equal(fixture.requests[0].url.searchParams.get("conversation_id"), "");
});

test("removed or arbitrary project identities cannot reach a file opener", async t => {
  const fixture = await settingsFixture(t);
  fixture.configs.delete(fixture.projectScopeId);
  for (const scopeId of [fixture.projectScopeId, `project:${fixture.directory}`]) {
    await assert.rejects(fixture.open({ kind: "config", scopeId, workspaceRoot: fixture.workspace }), /scope is no longer available/);
  }
  assert.deepEqual(fixture.preferredOwners, []);
  assert.deepEqual(fixture.preferredOpened, []);
  assert.deepEqual(fixture.opened, []);
});

test("a missing preferred application is an error rather than a different target", async t => {
  const fixture = await settingsFixture(t);
  fixture.state.fileTarget = "removed-editor";
  await assert.rejects(fixture.open({ kind: "config", scopeId: fixture.projectScopeId, workspaceRoot: fixture.workspace }), /application is no longer installed/);
  assert.deepEqual(fixture.preferredOpened, []);
  assert.deepEqual(fixture.opened, []);
});

test("project opener failures retain the original error", async t => {
  const fixture = await settingsFixture(t);
  fixture.state.targetException = new Error("Configured editor could not start");
  await assert.rejects(fixture.open({ kind: "config", scopeId: fixture.projectScopeId, workspaceRoot: fixture.workspace }), fixture.state.targetException);
  assert.deepEqual(fixture.preferredOpened, [{ id: "cursor", path: fixture.projectConfig }]);
  assert.deepEqual(fixture.opened, []);
});

test("an imported file uses only its actual ledger identity and the global saved file target", async t => {
  const fixture = await settingsFixture(t);
  const roots = [...security.getTrustedWorkspaceRoots()];
  assert.equal(await fixture.open({ kind: "import-item", importId: "actual-import", itemId: "actual-item",
    workspaceRoot: fixture.workspace, sessionId: "actual-editor-session", conversationId: "",
    path: fixture.settingsPath, targetId: "system", projectWorkspaceRoot: fixture.directory }), true);
  const receipt = fixture.requests[0].url;
  assert.equal(receipt.searchParams.get("kind"), "import-item");
  assert.equal(receipt.searchParams.get("import_id"), "actual-import");
  assert.equal(receipt.searchParams.get("item_id"), "actual-item");
  assert.equal(receipt.searchParams.get("session_id"), "actual-editor-session");
  assert.equal(receipt.searchParams.get("conversation_id"), "");
  assert.equal(receipt.searchParams.has("path"), false);
  assert.deepEqual(fixture.preferredOwners, [undefined]);
  assert.deepEqual(fixture.preferredOpened, [{ id: "cursor", path: fixture.profileHook }]);
  assert.deepEqual([...security.getTrustedWorkspaceRoots()], roots);
  assert.equal(security.isReadablePath(fixture.profileHook), false);
});

test("an imported built-in file returns the same registered editor receipt while removed identities fail", async t => {
  const fixture = await settingsFixture(t);
  fixture.state.fileTarget = "minicode";
  const request = { kind: "import-item", importId: "actual-import", itemId: "actual-item", workspaceRoot: fixture.workspace,
    sessionId: "actual-editor-session", conversationId: "" };
  const opened = await fixture.open(request);
  assert.equal(opened.openInEditor, true);
  assert.equal(opened.path, fixture.profileHook);
  assert.equal(opened.workspaceRoot, "");
  fixture.importedFiles.clear();
  await assert.rejects(fixture.open(request), /not registered in a successful import result/);
  assert.deepEqual(fixture.preferredOpened, []);
  assert.deepEqual(fixture.opened, []);
});

test("a global built-in config registers its separate editor owner while config discovery remains projectless", async t => {
  const fixture = await settingsFixture(t);
  fixture.state.fileTarget = "minicode";
  const opened = await fixture.open({ kind: "config", hostId: "local", scopeId: "user", workspaceRoot: null,
    editorWorkspaceRoot: fixture.workspace, sessionId: "actual-editor-session", conversationId: "" });
  assert.equal(opened.openInEditor, true);
  assert.equal(opened.path, fixture.profileHook);
  assert.equal(opened.workspaceRoot, fixture.workspace);
  const receipt = fixture.requests[0].url;
  assert.equal(receipt.searchParams.has("workspace_root"), false);
  assert.equal(receipt.searchParams.get("editor_workspace_root"), fixture.workspace);
  assert.equal(receipt.searchParams.get("session_id"), "actual-editor-session");
  assert.equal(receipt.searchParams.get("conversation_id"), "");
  assert.deepEqual(fixture.preferredOwners, [undefined]);
  assert.deepEqual(fixture.opened, []); assert.deepEqual(fixture.preferredOpened, []);
  assert.equal(security.isReadablePath(fixture.profileHook), false);
});

for (const [platform, file] of [["linux", "/home/lab/.minicode/audit.config.toml"], ["win32", "C:\\Users\\Lab\\.minicode\\audit.config.toml"]]) {
  test(`a cross-host ${platform} config uses the connected runtime and opens only a scope intent in its target window`, async t => {
    const fixture = await settingsFixture(t);
    const remoteRuntime = await fixture.addRemote({ platform, file });
    const sourceConfig = fs.readFileSync(fixture.projectConfig, "utf8");
    const roots = [...security.getTrustedWorkspaceRoots()];
    const opened = await fixture.open({ kind: "config", hostId: "connected-host", scopeId: "user", workspaceRoot: null,
      editorWorkspaceRoot: fixture.workspace, sessionId: "source-editor-session", conversationId: "source-chat",
      apiBaseUrl: "http://forged.invalid", runtimeToken: "forged-token", path: fixture.projectConfig });
    assert.equal(opened, true);
    assert.equal(fixture.requests.length, 1);
    const receipt = fixture.requests[0];
    assert.equal(receipt.host, "connected-host");
    assert.equal(receipt.token, remoteRuntime.runtimeToken);
    assert.equal(receipt.url.searchParams.get("scope_id"), "user");
    for (const name of ["workspace_root", "editor_workspace_root", "session_id", "conversation_id", "path", "runtimeToken"]) assert.equal(receipt.url.searchParams.has(name), false);
    assert.deepEqual(JSON.parse(JSON.stringify(fixture.createdWindows)), [{ remoteHostId: "connected-host", runtime: remoteRuntime, initialSettingsTarget: { scopeId: "user" } }]);
    assert.deepEqual(fixture.focusedWindows, [{ id: "actual-target-window" }]);
    assert.deepEqual(fixture.preferredOwners, []); assert.deepEqual(fixture.preferredOpened, []); assert.deepEqual(fixture.opened, []);
    assert.equal(fs.readFileSync(fixture.projectConfig, "utf8"), sourceConfig);
    assert.deepEqual([...security.getTrustedWorkspaceRoots()], roots);
  });
}

test("a same-host remote config returns the exact file to that window's own editor session", async t => {
  const fixture = await settingsFixture(t);
  await fixture.addRemote(); fixture.record.remoteHostId = "connected-host";
  const owner = "/home/lab/actual-editor-workspace";
  const opened = await fixture.open({ kind: "config", hostId: "connected-host", workspaceRoot: null, scopeId: "user",
    editorWorkspaceRoot: owner, sessionId: "actual-remote-session", conversationId: "" });
  assert.equal(opened.openInEditor, true);
  assert.equal(opened.path, "/home/lab/.minicode/audit.config.toml");
  assert.equal(opened.workspaceRoot, owner);
  const receipt = fixture.requests[0].url;
  assert.equal(receipt.searchParams.has("workspace_root"), false);
  assert.equal(receipt.searchParams.get("editor_workspace_root"), owner);
  assert.equal(receipt.searchParams.get("session_id"), "actual-remote-session");
  assert.equal(receipt.searchParams.get("conversation_id"), "");
  assert.deepEqual(fixture.createdWindows, []); assert.deepEqual(fixture.preferredOpened, []); assert.deepEqual(fixture.opened, []);
});

test("a disconnected settings host cannot fetch or open a config window and does not auto-connect", async t => {
  const fixture = await settingsFixture(t);
  fixture.remoteDesktop.hosts.hosts.set("offline-host", { closed: false, status: "disconnected", connection: { id: "offline-host", kind: "ssh" } });
  await assert.rejects(fixture.open({ kind: "config", hostId: "offline-host", workspaceRoot: null, scopeId: "user" }), /settings host is disconnected/);
  assert.deepEqual(fixture.requests, []); assert.deepEqual(fixture.createdWindows, []);
  assert.deepEqual(fixture.preferredOpened, []); assert.deepEqual(fixture.opened, []);
});

test("workspace folder opening uses the authenticated registered boundary and local shell only", async t => {
  const fixture = await settingsFixture(t);
  const originalRoots = [...security.getTrustedWorkspaceRoots()];

  assert.equal(await fixture.open({ kind: "workspace", workspaceRoot: fixture.workspace, path: fixture.settingsPath, runtimeToken: "forged" }), true);
  assert.equal(fixture.opened.at(-1), fixture.workspace);
  assert.equal(fixture.requests.at(-1).url.searchParams.get("kind"), "workspace");
  assert.equal(fixture.requests.at(-1).url.searchParams.get("workspace_root"), fixture.workspace);
  assert.equal(fixture.requests.at(-1).url.searchParams.has("path"), false);
  assert.deepEqual(fixture.preferredOpened, []);

  assert.equal(await fixture.open({ kind: "workspace" }), true);
  assert.equal(fixture.opened.at(-1), fixture.workspace);
  assert.equal(fixture.requests.at(-1).url.searchParams.get("workspace_root"), "");

  await assert.rejects(fixture.open({ kind: "workspace", workspaceRoot: fixture.directory }), /Workspace folder is not registered or trusted/);
  await assert.rejects(fixture.open({ kind: "workspace", workspaceRoot: null }), /A registered settings action is required/);
  await assert.rejects(fixture.open({ kind: "workspace", hostId: "local" }), /A registered settings action is required/);

  fixture.record.remoteHostId = "connected-host";
  await assert.rejects(fixture.open({ kind: "workspace", workspaceRoot: fixture.workspace }), /Remote settings paths cannot be opened/);
  fixture.record.remoteHostId = null;

  fixture.state.shellError = "Explorer failed to open workspace folder";
  await assert.rejects(fixture.open({ kind: "workspace", workspaceRoot: fixture.workspace }), /Explorer failed to open workspace folder/);
  assert.deepEqual([...security.getTrustedWorkspaceRoots()], originalRoots);
});

test("remote hook and remote config targets never query the local backend or fall through to local shell.openPath", async t => {
  const fixture = await settingsFixture(t);
  const remoteRuntime = await fixture.addRemote({ platform: "linux", file: "/home/lab/.minicode/hooks.json" });

  // 1. Local window asking to open a connected remote host's hook opens the remote window via remote runtime
  assert.equal(
    await fixture.open({ kind: "hook", hookKey: "profile-key", hostId: "connected-host" }),
    true,
  );
  assert.equal(fixture.requests.at(-1).host, "connected-host");
  assert.equal(fixture.requests.at(-1).url.searchParams.get("kind"), "hook");
  assert.equal(fixture.requests.at(-1).url.searchParams.get("hook_key"), "profile-key");
  assert.equal(fixture.requests.at(-1).url.searchParams.has("editor_workspace_root"), false);
  assert.deepEqual(
    JSON.parse(JSON.stringify(fixture.createdWindows)),
    [{ remoteHostId: "connected-host", runtime: remoteRuntime, initialSettingsTarget: { kind: "hook", hookKey: "profile-key" } }],
  );
  assert.deepEqual(fixture.focusedWindows, [{ id: "actual-target-window" }]);
  assert.deepEqual(fixture.opened, []);
  assert.deepEqual(fixture.preferredOpened, []);

  // 2. Disconnected remote host reports disconnection rather than falling back to local
  const requestCountBeforeOffline = fixture.requests.length;
  fixture.remoteDesktop.hosts.hosts.set("offline-host", { closed: false, status: "disconnected", connection: { id: "offline-host", kind: "ssh" } });
  await assert.rejects(
    fixture.open({ kind: "hook", hookKey: "profile-key", hostId: "offline-host" }),
    /settings host is disconnected/,
  );
  assert.equal(fixture.requests.length, requestCountBeforeOffline);
  assert.deepEqual(fixture.opened, []);

  // 3. Same-host remote window with editorWorkspaceRoot opens remote hook in built-in editor via remote runtime
  fixture.record.remoteHostId = "connected-host";
  const remoteOpened = await fixture.open({
    kind: "hook",
    hookKey: "profile-key",
    hostId: "connected-host",
    editorWorkspaceRoot: "/home/lab/project",
    sessionId: "remote-editor-session",
    conversationId: "",
  });
  assert.equal(remoteOpened.openInEditor, true);
  assert.equal(remoteOpened.path, "/home/lab/.minicode/hooks.json");
  assert.equal(remoteOpened.workspaceRoot, "/home/lab/project");
  assert.equal(fixture.requests.at(-1).host, "connected-host");
  assert.deepEqual(fixture.opened, []);
  assert.deepEqual(fixture.preferredOpened, []);

  // 4. Remote window switching host back to "local" opens a local window for the hook without invoking local shell.openPath/openInTarget
  fixture.state.fileTarget = "cursor";
  const createdBeforeLocal = fixture.createdWindows.length;
  const focusedBeforeLocal = fixture.focusedWindows.length;
  assert.equal(
    await fixture.open({ kind: "hook", hookKey: "profile-key", hostId: "local" }),
    true,
  );
  assert.equal(fixture.requests.at(-1).host, undefined);
  assert.equal(fixture.requests.at(-1).token, "owned-runtime-token");
  assert.equal(fixture.requests.at(-1).url.searchParams.get("kind"), "hook");
  assert.equal(fixture.requests.at(-1).url.searchParams.get("hook_key"), "profile-key");
  assert.equal(fixture.requests.at(-1).url.searchParams.has("editor_workspace_root"), false);
  assert.deepEqual(
    JSON.parse(JSON.stringify(fixture.createdWindows.slice(createdBeforeLocal))),
    [{ remoteHostId: null, runtime: null, initialSettingsTarget: { kind: "hook", hookKey: "profile-key" } }],
  );
  assert.equal(fixture.focusedWindows.length, focusedBeforeLocal + 1);
  assert.deepEqual(fixture.opened, []);
  assert.deepEqual(fixture.preferredOpened, []);

  // 5. Remote config missing workspace_root never falls through to local shell.openPath
  await fixture.addRemote({ id: "no-ws-host", platform: "linux", file: "/home/lab/.minicode/no-ws.toml", includeWorkspaceRoot: false });
  fixture.record.remoteHostId = "no-ws-host";
  await assert.rejects(
    fixture.open({ kind: "config", hostId: "no-ws-host", workspaceRoot: null, scopeId: "user", editorWorkspaceRoot: "/home/lab/project" }),
    /Remote settings paths cannot be opened/,
  );
  assert.deepEqual(fixture.opened, []);
  assert.deepEqual(fixture.preferredOpened, []);
});
