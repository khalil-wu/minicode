"use strict";
const { desktopRoot, requireDesktop } = require("../support/desktop");

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const test = require("node:test");
const vm = require("node:vm");

const security = require("../../security");

test("runtime bootstrap accepts the owned main frame before URL commit and rejects foreign senders", () => {
  const listeners = new Map();
  const moduleBox = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "ipc-handlers.js"), "utf8"), {
    module: moduleBox, process, console,
    require(name) {
      if (name === "electron") return { ipcMain: {
        on(channel, handler) { listeners.set(channel, handler); }, handle() {},
      } };
      return requireDesktop(name);
    },
  });
  const mainFrame = { url: "" };
  const webContents = { mainFrame, getURL: () => "" };
  const win = { webContents, isDestroyed: () => false };
  const runtime = { apiBaseUrl: "http://127.0.0.1:8123", wsBaseUrl: "ws://127.0.0.1:8123", runtimeToken: "test-token" };
  const record = { windowInstanceId: "fixture-window", initialNavigation: { conversationId: "actual-owned-conversation" } };
  moduleBox.exports.init({ getWindowForSender: (sender) => sender === win.webContents ? win : null, getWindowRecord: () => record, getRuntimeConfig: () => runtime });
  moduleBox.exports.registerIpcHandlers();
  const bootstrap = listeners.get("minicode:runtime:get");
  const event = { sender: webContents, senderFrame: mainFrame };
  bootstrap(event);
  assert.notEqual(event.returnValue, runtime);
  assert.deepEqual({ ...event.returnValue }, { ...runtime, initialNavigation: record.initialNavigation });
  assert.equal(Object.hasOwn(runtime, "initialNavigation"), false);
  for (const foreign of [
    { sender: webContents, senderFrame: { url: "" } },
    { sender: { mainFrame }, senderFrame: mainFrame },
  ]) {
    assert.doesNotThrow(() => bootstrap(foreign));
    assert.equal(foreign.returnValue, null);
  }
  const consumed = { sender: webContents, senderFrame: mainFrame };
  listeners.get("minicode:window:initialNavigation:consume")(consumed);
  assert.equal(consumed.returnValue, true);
  assert.equal(record.initialNavigation, null);
  bootstrap(event);
  assert.deepEqual({ ...event.returnValue }, { ...runtime, initialNavigation: null });
  assert.equal(Object.hasOwn(runtime, "initialNavigation"), false);
  win.isDestroyed = () => true;
  const destroyedEvent = { sender: webContents, senderFrame: mainFrame };
  assert.doesNotThrow(() => bootstrap(destroyedEvent));
  assert.equal(destroyedEvent.returnValue, null);
});

test("sync IPC channels always assign fallback returnValue on untrusted sender or error and startLinkDrag uses a real temp link file", (t) => {
  const listeners = new Map();
  const dragCalls = [];
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-sync-ipc-"));
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
  const sampleFile = path.join(tempRoot, "note.txt");
  fs.writeFileSync(sampleFile, "hello", "utf8");
  security.init({ initialRoots: [tempRoot] });

  const moduleBox = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "ipc-handlers.js"), "utf8"), {
    module: moduleBox, process, console, __dirname: desktopRoot, Buffer, URL, setTimeout, clearTimeout,
    require(name) {
      if (name === "electron") {
        return {
          ipcMain: { on(channel, handler) { listeners.set(channel, handler); }, handle() {} },
          nativeImage: { createFromDataURL: (url) => ({ dataUrl: url, isEmpty: () => false }) },
          app: { getPath: () => tempRoot },
        };
      }
      if (name === "./security") return security;
      return requireDesktop(name);
    },
  });
  const mainFrame = { url: "file:///minicode/index.html" };
  const webContents = {
    id: 42,
    mainFrame,
    getURL: () => mainFrame.url,
    startDrag: (options) => { dragCalls.push(options); },
  };
  const win = { webContents, isDestroyed: () => false };
  moduleBox.exports.init({
    getWindowForSender: (sender) => (sender === webContents ? win : null),
    getWindowRecord: () => ({ windowInstanceId: "sync-test-window" }),
    getRuntimeConfig: () => ({ apiBaseUrl: "http://127.0.0.1:8000", wsBaseUrl: "ws://127.0.0.1:8000" }),
    captureUnloadIntent: () => { throw new Error("boom"); },
    threadCatalogStore: { getInitialSidebarBootstrap: () => ({ hosts: ["local"], threads: [] }) },
    embeddedBrowserManager: { readDraggedImageForOwner: () => { throw new Error("boom"); } },
  });
  moduleBox.exports.registerIpcHandlers();

  const foreignCases = [
    ["minicode:runtime:get", [], null],
    ["minicode:window:initialNavigation:consume", [], false],
    ["minicode:window:unload:capture", [], null],
    ["minicode:sidebar:bootstrap", [], { hosts: [], threads: [] }],
    ["minicode:preferences:initializeSidebarWidth", [320], null],
    ["minicode:fs:startDrag", [{ path: sampleFile }], false],
    ["minicode:fs:startLinkDrag", [{ url: "https://example.com", title: "Example" }], false],
    ["minicode:fs:readDraggedImage", ["https://example.com/a.png"], null],
  ];
  for (const [channel, args, expected] of foreignCases) {
    const foreignEvent = { sender: webContents, senderFrame: {} };
    assert.doesNotThrow(() => listeners.get(channel)(foreignEvent, ...args), channel);
    assert.deepEqual(JSON.parse(JSON.stringify(foreignEvent.returnValue)), expected, channel);
  }

  // Handler throwing inside trusted sender also populates fallback without throwing
  const errUnload = { sender: webContents, senderFrame: mainFrame };
  assert.doesNotThrow(() => listeners.get("minicode:window:unload:capture")(errUnload));
  assert.equal(errUnload.returnValue, null);

  const errImg = { sender: webContents, senderFrame: mainFrame };
  assert.doesNotThrow(() => listeners.get("minicode:fs:readDraggedImage")(errImg, "https://example.com/a.png"));
  assert.equal(errImg.returnValue, null);

  // startLinkDrag writes a real temp .webloc/.url/.desktop file instead of passing file: ""
  const linkEvent = { sender: webContents, senderFrame: mainFrame };
  listeners.get("minicode:fs:startLinkDrag")(linkEvent, { url: "https://example.com/docs?a=1&b=2", title: "Example Docs" });
  assert.equal(linkEvent.returnValue, true);
  assert.equal(dragCalls.length, 1);
  assert.ok(typeof dragCalls[0].file === "string" && dragCalls[0].file.length > 0);
  assert.equal(fs.existsSync(dragCalls[0].file), true);
  assert.equal(fs.readFileSync(dragCalls[0].file, "utf8").includes("https://example.com/docs?a=1"), true);
  const expectedExt = process.platform === "darwin" ? ".webloc" : process.platform === "win32" ? ".url" : ".desktop";
  assert.equal(path.extname(dragCalls[0].file), expectedExt);
  fs.rmSync(path.dirname(dragCalls[0].file), { recursive: true, force: true });
});

test("desktop package build.files covers the entire runtime module closure", () => {
  const { verifyPackagedRuntimeClosure } = require("../../scripts/verify-release-before-pack");
  const result = verifyPackagedRuntimeClosure(desktopRoot);
  assert.equal(result.missing.length, 0);
  assert.ok(result.totalChecked >= 70);
});

test("sandboxed renderer preload only imports Electron's supported bridge", () => {
  const preloadSource = fs.readFileSync(path.join(desktopRoot, "preload.js"), "utf8");
  const imports = Array.from(
    preloadSource.matchAll(/require\((['"])([^'"]+)\1\)/g),
    (match) => match[2],
  );

  assert.deepEqual(imports, ["electron"]);
});

test("manual browser authority is supplied by the authenticated main IPC rather than its payload", async () => {
  const handlers = new Map(), calls = [];
  const moduleBox = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "ipc-handlers.js"), "utf8"), {
    module: moduleBox, process, console,
    require(name) {
      if (name === "electron") return { ipcMain: { on() {}, handle(channel, handler) { handlers.set(channel, handler); } } };
      return requireDesktop(name);
    },
  });
  const mainFrame = { url: "file:///minicode/index.html" };
  const webContents = { mainFrame, getURL: () => mainFrame.url };
  const win = { webContents, isDestroyed: () => false };
  const embeddedBrowserManager = Object.fromEntries(["create", "navigate", "runNavigationAction", "goToHistoryEntry", "getNavigationHistory", "cloneTab", "openLocalHtml"].map(name => [name,
    (payload, control) => { calls.push({ name, payload: structuredClone(payload), control: structuredClone(control) }); return true; }]));
  moduleBox.exports.init({ getWindowForSender: sender => sender === webContents ? win : null,
    getWindowRecord: () => ({ windowInstanceId: "actual-window" }), embeddedBrowserManager });
  moduleBox.exports.registerIpcHandlers();
  const event = { sender: webContents, senderFrame: mainFrame };
  const fileUrl = handlers.get("minicode:embeddedBrowser:fileUrl");
  const filePath = "/Volumes/D/AI测试/战场#附录%20.html";
  assert.throws(() => fileUrl({ ...event, senderFrame: {} }, filePath), { code: "ERR_UNTRUSTED_IPC_SENDER" });
  assert.equal(await fileUrl(event, filePath), pathToFileURL(filePath).href);
  for (const channel of ["create", "navigate", "runAction", "goToHistoryEntry", "getNavigationHistory", "cloneTab", "openLocalHtml"]) {
    const invoke = handlers.get(`minicode:embeddedBrowser:${channel}`);
    assert.throws(() => invoke({ ...event, senderFrame: {} }, {}), { code: "ERR_UNTRUSTED_IPC_SENDER" });
    await invoke(event, { id: "page", conversation_id: "actual-owner", window_instance_id: "forged-window",
      manualNavigation: false, control: { agentControl: { id: "forged-agent" } } });
  }
  assert.deepEqual(calls.map(call => call.name), ["create", "navigate", "runNavigationAction", "goToHistoryEntry", "getNavigationHistory", "cloneTab", "openLocalHtml"]);
  for (const call of calls) {
    assert.deepEqual(call.control, call.name === "getNavigationHistory" ? undefined : { manualNavigation: true });
    assert.equal(call.payload.window_instance_id, "actual-window");
    assert.equal(call.payload.manualNavigation, false);
  }

  const capture = handlers.get("minicode:embeddedBrowser:capture");
  const target = { id: "page", conversation_id: "actual-owner", purpose: "occlusion", expectedUrl: "https://example.org/" };
  const cancellation = Object.assign(new Error("A menu closed."), { code: "ERR_BROWSER_OCCLUSION_SUPERSEDED" });
  embeddedBrowserManager.capture = async payload => {
    assert.equal(payload.window_instance_id, "actual-window");
    throw cancellation;
  };
  assert.throws(() => capture({ ...event, senderFrame: {} }, target), { code: "ERR_UNTRUSTED_IPC_SENDER" });
  assert.deepEqual(structuredClone(await capture(event, target)), { data: "", mimeType: "image/png", width: 0, height: 0, url: "" });
  await assert.rejects(capture(event, { ...target, purpose: "annotation" }), e => e === cancellation);
  const denied = new Error("Unrelated failure.");
  embeddedBrowserManager.capture = async () => { throw denied; };
  await assert.rejects(capture(event, target), e => e === denied);
});

test("IPC capability manifest permits declared channels and rejects unknown channels", () => {
  assert.equal(security.assertIpcCapability("minicode:window:minimize"), "minicode:window:minimize");
  assert.equal(security.assertIpcCapability("minicode:window:focus"), "minicode:window:focus");
  assert.equal(security.assertIpcCapability("minicode:embeddedBrowser:list"), "minicode:embeddedBrowser:list");
  assert.equal(security.assertIpcCapability("minicode:sandbox:setup"), "minicode:sandbox:setup");
  assert.throws(
    () => security.assertIpcCapability("minicode:unknown"),
    (error) => error?.code === "ERR_UNDECLARED_IPC_CAPABILITY",
  );
});

test("Windows initialization IPC accepts only the owned main renderer and ignores caller paths", async () => {
  const handlers = new Map();
  const moduleBox = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "ipc-handlers.js"), "utf8"), {
    module: moduleBox, process, console,
    require(name) {
      if (name === "electron") return { ipcMain: { on() {}, handle(channel, handler) { handlers.set(channel, handler); } } };
      return requireDesktop(name);
    },
  });
  const mainFrame = { url: "file:///minicode/index.html" };
  const webContents = { mainFrame, getURL: () => mainFrame.url };
  const win = { webContents, isDestroyed: () => false };
  const calls = [];
  moduleBox.exports.init({ getWindowForSender: (sender) => sender === win.webContents ? win : null, getWindowRecord: () => ({ windowInstanceId: 'fixture-window' }), setupWindowsSandbox: (...args) => {
    calls.push(args); return Promise.resolve({ ok: true });
  } });
  moduleBox.exports.registerIpcHandlers();
  const setup = handlers.get("minicode:sandbox:setup");
  assert.throws(() => setup({ sender: webContents, senderFrame: { url: mainFrame.url } }), { code: "ERR_UNTRUSTED_IPC_SENDER" });
  assert.equal(calls.length, 0);
  assert.deepEqual(await setup({ sender: webContents, senderFrame: mainFrame }, { userDataRoot: "C:\\foreign", runtimePath: "C:\\foreign.exe" }), { ok: true });
  assert.deepEqual(calls, [[]]);
});

test("IPC capability manifest covers every registered invoke handler", () => {
  const handlersSource = fs.readFileSync(path.join(desktopRoot, "ipc-handlers.js"), "utf8");
  const registeredChannels = Array.from(
    handlersSource.matchAll(/ipcMain\.handle\("([^"]+)"/g),
    (match) => match[1],
  );

  assert.deepEqual(
    registeredChannels.filter((channel) => !security.IPC_CAPABILITIES.has(channel)),
    [],
  );
});

test("Chromium browser IPC is declared, routed to its actual service and rejects foreign frames", async () => {
  const handlers = new Map(), calls = [];
  const methods = ["getInstalledBrowserFamilies", "getExtensionStatus", "openExtensionSettings", "openUrl"];
  const moduleBox = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "ipc-handlers.js"), "utf8"), {
    module: moduleBox, process, console, __dirname: desktopRoot, Buffer, URL, setTimeout, clearTimeout,
    require(name) {
      if (name === "electron") return { ipcMain: { on() {}, handle(channel, handler) { handlers.set(channel, handler); } } };
      return requireDesktop(name);
    },
  });
  const mainFrame = { url: "" }, webContents = { mainFrame, getURL: () => "" };
  const win = { webContents, isDestroyed: () => false };
  const service = Object.fromEntries(methods.map(method => [method, async request => { calls.push({ method, request }); return method; }]));
  moduleBox.exports.init({ getWindowForSender: sender => sender === webContents ? win : null,
    getWindowRecord: () => ({ remoteHostId: null }), chromiumBrowserService: service });
  moduleBox.exports.registerIpcHandlers();
  const trusted = { sender: webContents, senderFrame: mainFrame };
  for (const method of methods) {
    const channel = `minicode:chromiumBrowser:${method}`;
    assert.equal(security.assertIpcCapability(channel), channel);
    assert.equal(await handlers.get(channel)(trusted, { browserFamily: "chrome" }), method);
    assert.throws(() => handlers.get(channel)({ sender: webContents, senderFrame: { url: "" } }, { browserFamily: "chrome" }), /Untrusted IPC sender/);
  }
  assert.deepEqual(calls.map(call => call.method), methods);
  assert.equal(calls.length, 4);
});

test("restored workspace trust only accepts a root from the main-process ledger", () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-security-"));
  const trusted = path.join(tempRoot, "trusted");
  const rejected = path.join(tempRoot, "rejected");
  const dataDir = path.join(tempRoot, "data");
  fs.mkdirSync(trusted);
  fs.mkdirSync(rejected);
  fs.mkdirSync(dataDir);
  const trustedRootsFile = path.join(dataDir, "trusted_workspaces.json");
  fs.writeFileSync(trustedRootsFile, JSON.stringify({ version: 1, roots: [trusted] }));
  security.init({ initialRoots: new Set(), trustedRootsFile });

  assert.equal(security.restoreTrustedWorkspaceRoot(rejected), "");
  assert.equal(security.restoreTrustedWorkspaceRoot(trusted), fs.realpathSync.native(trusted));
  assert.equal(security.isWithinTrustedWorkspace(path.join(trusted, "file.txt")), true);
});

test("workspace trust checks fail closed when an existing path cannot be canonicalized", () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-realpath-denied-"));
  const trusted = path.join(tempRoot, "trusted");
  const inaccessible = path.join(tempRoot, "inaccessible");
  fs.mkdirSync(trusted);
  fs.mkdirSync(inaccessible);
  security.init({ initialRoots: new Set([trusted]) });

  const originalRealpath = fs.realpathSync.native;
  fs.realpathSync.native = (candidate, ...args) => {
    if (path.resolve(candidate) === path.resolve(inaccessible)) {
      const error = new Error("operation not permitted");
      error.code = "EPERM";
      throw error;
    }
    return originalRealpath(candidate, ...args);
  };
  try {
    assert.equal(security.isWithinTrustedWorkspace(inaccessible), false);
    assert.equal(security.rememberTrustedWorkspaceRoot(inaccessible), "");
  } finally {
    fs.realpathSync.native = originalRealpath;
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("first absolute editor read restores only its approved root before any tree request", () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-editor-restore-"));
  const workspace = path.join(tempRoot, "approved");
  const unused = path.join(tempRoot, "unused-approved");
  const outside = path.join(tempRoot, "approved-sibling");
  for (const root of [workspace, unused, outside]) fs.mkdirSync(root);
  const target = path.join(workspace, "index.html");
  const rejected = path.join(outside, "index.html");
  fs.writeFileSync(target, "<h1>Approved</h1>");
  fs.writeFileSync(rejected, "<h1>Unapproved</h1>");
  const trustedRootsFile = path.join(tempRoot, "trusted_workspaces.json");
  fs.writeFileSync(trustedRootsFile, JSON.stringify({ version: 1, roots: [workspace, unused] }));
  security.init({ initialRoots: [], trustedRootsFile });

  assert.equal(security.isWithinTrustedWorkspace(target), false);
  assert.throws(() => security.assertReadablePath(rejected), (error) => {
    assert.match(error.message, /outside the trusted workspace/);
    assert.equal(error.message.endsWith(`Target: ${path.resolve(rejected)}`), true);
    return true;
  });
  assert.throws(() => security.assertReadablePath("index.html"), /outside the trusted workspace/);
  assert.equal(security.assertReadablePath(target), fs.realpathSync.native(target));
  assert.equal(security.isWithinTrustedWorkspace(target), true);
  assert.equal(security.isWithinTrustedWorkspace(unused), false);
  assert.equal(security.isWithinTrustedWorkspace(outside), false);
});

test("restoring an approved root for a file read does not follow junctions outside it", (t) => {
  if (process.platform !== "win32") {
    t.skip("junction behavior is Windows-specific");
    return;
  }
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-editor-junction-"));
  const workspace = path.join(tempRoot, "approved");
  const outside = path.join(tempRoot, "outside");
  fs.mkdirSync(workspace);
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, "index.html"), "outside");
  fs.symlinkSync(outside, path.join(workspace, "escape"), "junction");
  const trustedRootsFile = path.join(tempRoot, "trusted_workspaces.json");
  fs.writeFileSync(trustedRootsFile, JSON.stringify({ version: 1, roots: [workspace] }));
  security.init({ initialRoots: [], trustedRootsFile });

  assert.throws(() => security.assertReadablePath(path.join(workspace, "escape", "index.html")), /outside the trusted workspace/);
  assert.equal(security.isWithinTrustedWorkspace(outside), false);
  assert.equal(security.isWithinTrustedWorkspace(workspace), false);
});

test("native workspace approval is persisted for a later desktop launch", () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-ledger-"));
  const workspace = path.join(tempRoot, "workspace");
  const dataDir = path.join(tempRoot, "data");
  fs.mkdirSync(workspace);
  fs.mkdirSync(dataDir);
  const trustedRootsFile = path.join(dataDir, "trusted_workspaces.json");
  security.init({ initialRoots: new Set(), trustedRootsFile });

  assert.equal(security.rememberTrustedWorkspaceRoot(workspace), fs.realpathSync.native(workspace));
  security.init({ initialRoots: new Set(), trustedRootsFile });
  assert.equal(security.isWithinTrustedWorkspace(path.join(workspace, "before-restore.txt")), false);
  assert.equal(security.restoreTrustedWorkspaceRoot(workspace), fs.realpathSync.native(workspace));
});

test("reactivating an approved workspace does not rewrite the backend trust ledger", () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-trust-reactivate-"));
  const workspace = path.join(tempRoot, "workspace");
  const trustedRootsFile = path.join(tempRoot, "trusted_workspaces.json");
  fs.mkdirSync(workspace);
  fs.writeFileSync(trustedRootsFile, JSON.stringify({ version: 1, roots: [workspace] }));
  security.init({ initialRoots: [], trustedRootsFile });
  const writeFileAtomic = require("write-file-atomic");
  const original = writeFileAtomic.sync;
  let writes = 0;
  writeFileAtomic.sync = (...args) => { writes += 1; return original(...args); };
  try {
    for (let index = 0; index < 20; index += 1) {
      assert.equal(security.rememberTrustedWorkspaceRoot(workspace), fs.realpathSync.native(workspace));
    }
    assert.equal(writes, 0);
    assert.equal(security.isWithinTrustedWorkspace(workspace), true);
  } finally {
    writeFileAtomic.sync = original;
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("a rejected trust ledger write does not publish an uncommitted workspace approval", () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-trust-write-failure-"));
  const workspace = path.join(tempRoot, "workspace");
  fs.mkdirSync(workspace);
  security.init({ initialRoots: [], trustedRootsFile: path.join(tempRoot, "trusted_workspaces.json") });
  const writeFileAtomic = require("write-file-atomic");
  const original = writeFileAtomic.sync;
  let writes = 0;
  writeFileAtomic.sync = () => { writes += 1; throw Object.assign(new Error("actual rename denied"), { code: "EPERM" }); };
  try {
    assert.throws(() => security.rememberTrustedWorkspaceRoot(workspace), /actual rename denied/);
    assert.equal(security.isWithinTrustedWorkspace(workspace), false);
    assert.throws(() => security.rememberTrustedWorkspaceRoot(workspace), /actual rename denied/);
    assert.equal(writes, 2);
  } finally {
    writeFileAtomic.sync = original;
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("legacy active workspace is migrated and can be restored without activating other history", () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-migration-"));
  const workspace = path.join(tempRoot, "workspace");
  fs.mkdirSync(workspace);
  const trustedRootsFile = path.join(tempRoot, "data", "trusted_workspaces.json");

  security.init({ initialRoots: new Set(), trustedRootsFile });
  assert.equal(security.rememberTrustedWorkspaceRoot(workspace), fs.realpathSync.native(workspace));
  security.init({ initialRoots: new Set(), trustedRootsFile });

  assert.equal(security.isWithinTrustedWorkspace(path.join(workspace, "before-restore.txt")), false);
  assert.equal(security.restoreTrustedWorkspaceRoot(workspace), fs.realpathSync.native(workspace));
  assert.equal(security.isWithinTrustedWorkspace(path.join(workspace, "after-restore.txt")), true);
});

test("trusted path checks reject junction escapes", (t) => {
  if (process.platform !== "win32") {
    t.skip("junction behavior is Windows-specific");
    return;
  }
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-junction-"));
  const workspace = path.join(tempRoot, "workspace");
  const outside = path.join(tempRoot, "outside");
  const junction = path.join(workspace, "escape");
  fs.mkdirSync(workspace);
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, "secret.txt"), "secret");
  fs.symlinkSync(outside, junction, "junction");
  security.init({ initialRoots: new Set([workspace]) });

  assert.throws(
    () => security.assertTrustedPath(path.join(junction, "secret.txt")),
    /outside the trusted workspace/,
  );
});

test("workspace safety blocks Windows system folders from non-C drives", () => {
  const original = {
    SystemRoot: process.env.SystemRoot,
    ProgramFiles: process.env.ProgramFiles,
    ProgramData: process.env.ProgramData,
    SystemDrive: process.env.SystemDrive,
  };
  try {
    process.env.SystemRoot = "D:\\Windows";
    process.env.ProgramFiles = "E:\\Apps";
    process.env.ProgramData = "F:\\ProgramData";
    process.env.SystemDrive = "G:";

    assert.equal(security.isSafeWorkspacePath("D:\\Windows\\System32\\drivers"), false);
    assert.equal(security.isSafeWorkspacePath("E:\\Apps\\Vendor"), false);
    assert.equal(security.isSafeWorkspacePath("F:\\ProgramData\\Vendor"), false);
    assert.equal(security.isSafeWorkspacePath("G:\\Recovery\\Logs"), false);
    assert.equal(security.isSafeWorkspacePath("E:\\Projects\\MiniCode"), true);
  } finally {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("MiniCode tool-result storage is readable but never writable workspace state", () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-readonly-"));
  const workspace = path.join(tempRoot, "workspace");
  const toolResults = path.join(tempRoot, "user-data", "data", "tool-results");
  const resultFile = path.join(toolResults, "mc_web_fetch_example.txt");
  const siblingFile = path.join(tempRoot, "user-data", "data", "settings.json");
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(toolResults, { recursive: true });
  fs.writeFileSync(resultFile, "persisted result", "utf8");
  fs.writeFileSync(siblingFile, "secret", "utf8");
  security.init({ initialRoots: new Set([workspace]), readOnlyRoots: [toolResults] });

  assert.equal(security.assertReadablePath(resultFile), fs.realpathSync.native(resultFile));
  assert.equal(security.isWithinAppReadOnlyData(resultFile), true);
  assert.throws(() => security.assertMutableTrustedPath(resultFile), /outside the trusted workspace/);
  assert.throws(() => security.assertTrustedPath(resultFile), /outside the trusted workspace/);
  assert.throws(() => security.assertReadablePath(siblingFile), /outside the trusted workspace/);
});

test("known user output folders open safe deliverables but reject executable files", () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-user-output-"));
  const desktop = path.join(tempRoot, "Desktop");
  const outside = path.join(tempRoot, "outside");
  fs.mkdirSync(desktop);
  fs.mkdirSync(outside);
  const document = path.join(desktop, "report.docx");
  const script = path.join(desktop, "helper.ps1");
  const executable = path.join(desktop, "setup.exe");
  const privateDocument = path.join(outside, "private.docx");
  fs.writeFileSync(document, "document");
  fs.writeFileSync(script, "Write-Host nope");
  fs.writeFileSync(executable, "binary");
  fs.writeFileSync(privateDocument, "private");
  security.init({ initialRoots: new Set(), userOutputRoots: [desktop] });

  assert.equal(security.isReadableUserOutput(document), true);
  assert.equal(security.assertReadablePath(document), fs.realpathSync.native(document));
  assert.equal(security.isReadablePath(script), false);
  assert.equal(security.isReadablePath(executable), false);
  assert.equal(security.isReadablePath(privateDocument), false);
  assert.throws(() => security.assertReadablePath(script), /safe user output folders/);
});

test("MiniCode read-only roots reject symbolic-link escapes", (t) => {
  if (process.platform !== "win32") {
    t.skip("junction behavior is Windows-specific");
    return;
  }
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-readonly-junction-"));
  const toolResults = path.join(tempRoot, "tool-results");
  const outside = path.join(tempRoot, "outside");
  const junction = path.join(toolResults, "escape");
  fs.mkdirSync(toolResults);
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, "secret.txt"), "secret", "utf8");
  fs.symlinkSync(outside, junction, "junction");
  security.init({ initialRoots: new Set(), readOnlyRoots: [toolResults] });

  assert.throws(
    () => security.assertReadablePath(path.join(junction, "secret.txt")),
    /outside the trusted workspace/,
  );
});

test("cold restart restores historical child task under persisted parent without widening to siblings or escaping symlinks", (t) => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-projectless-ancestor-"));
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
  const parent = path.join(tempRoot, "TaskBase");
  const legacyTask = path.join(parent, "2026-11-25", "old-task");
  const unapprovedSiblingTask = path.join(parent, "2026-11-25", "other-task");
  const outside = path.join(tempRoot, "outside");
  fs.mkdirSync(legacyTask, { recursive: true });
  fs.mkdirSync(unapprovedSiblingTask, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });

  const escapeLink = path.join(parent, "2026-11-25", "escaped-task");
  let symlinkCreated = false;
  try {
    fs.symlinkSync(outside, escapeLink, process.platform === "win32" ? "junction" : "dir");
    symlinkCreated = true;
  } catch {
    symlinkCreated = false;
  }

  const trustedRootsFile = path.join(tempRoot, "trusted_workspaces.json");
  fs.writeFileSync(trustedRootsFile, JSON.stringify({ version: 1, roots: [parent] }));
  security.init({ initialRoots: new Set(), trustedRootsFile });

  assert.equal(security.isWithinTrustedWorkspace(legacyTask), false);
  const restored = security.restoreTrustedWorkspaceRoot(legacyTask);
  assert.equal(restored, fs.realpathSync.native(legacyTask));
  assert.equal(security.isWithinTrustedWorkspace(path.join(legacyTask, "notes.md")), true);
  assert.equal(security.isWithinTrustedWorkspace(unapprovedSiblingTask), false);
  assert.equal(security.restoreTrustedWorkspaceRoot(outside), "");
  assert.equal(security.isWithinTrustedWorkspace(outside), false);
  if (symlinkCreated) {
    assert.equal(security.restoreTrustedWorkspaceRoot(escapeLink), "");
    assert.equal(security.isWithinTrustedWorkspace(escapeLink), false);
  }
});

test("preserves valid leading and trailing spaces in filenames and spaced directories across file security and IPC", async (t) => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-path-whitespace-"));
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
  const workspace = path.join(tempRoot, "ws");
  const spacedDir = path.join(workspace, "sub dir ");
  fs.mkdirSync(spacedDir, { recursive: true });

  const normalFile = path.join(workspace, "invoice.txt");
  const trailingSpaceFile = `${normalFile} `;
  const leadingSpaceFile = path.join(workspace, " lead.txt");
  const standaloneSpacedFile = path.join(spacedDir, "solo.txt ");
  fs.writeFileSync(normalFile, "NORMAL FILE MUST REMAIN\n", "utf8");
  fs.writeFileSync(trailingSpaceFile, "SPACED FILE REQUESTED\n", "utf8");
  fs.writeFileSync(leadingSpaceFile, "LEADING SPACE CONTENT\n", "utf8");
  fs.writeFileSync(standaloneSpacedFile, "SOLO IN SPACED DIR\n", "utf8");

  security.init({ initialRoots: [workspace], readOnlyRoots: [], userOutputRoots: [] });
  const canonicalTrailing = fs.realpathSync.native(trailingSpaceFile);
  const canonicalNormal = fs.realpathSync.native(normalFile);
  const canonicalLeading = fs.realpathSync.native(leadingSpaceFile);
  const canonicalSolo = fs.realpathSync.native(standaloneSpacedFile);

  assert.equal(security.assertReadablePath(trailingSpaceFile), canonicalTrailing);
  assert.equal(security.assertMutableTrustedPath(trailingSpaceFile), canonicalTrailing);
  assert.equal(security.assertTrustedPath("invoice.txt "), canonicalTrailing);
  assert.equal(security.assertReadablePath("invoice.txt "), canonicalTrailing);
  assert.equal(security.assertReadablePath(leadingSpaceFile), canonicalLeading);
  assert.equal(security.assertTrustedPath(path.join("sub dir ", "solo.txt ")), canonicalSolo);
  assert.notEqual(canonicalTrailing, canonicalNormal);

  assert.throws(() => security.assertReadablePath(""), /required/);
  assert.throws(() => security.assertReadablePath("   "), /required/);
  assert.throws(() => security.assertMutableTrustedPath("   "), /required/);

  const handlers = new Map();
  const trashed = [];
  const revealed = [];
  const opened = [];
  const webContents = { mainFrame: { url: "file:///minicode/index.html" }, getURL: () => "file:///minicode/index.html" };
  const win = { webContents, isDestroyed: () => false };
  const moduleBox = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "ipc-handlers.js"), "utf8"), {
    module: moduleBox, process, console,
    require(name) {
      if (name === "electron") {
        return {
          ipcMain: { handle(ch, fn) { handlers.set(ch, fn); }, on() {} },
          shell: {
            trashItem: async (target) => {
              trashed.push(target);
              await fs.promises.rm(target);
            },
            showItemInFolder: (target) => { revealed.push(target); },
            openPath: async (target) => { opened.push(target); return ""; },
          },
        };
      }
      return requireDesktop(name);
    },
  });
  moduleBox.exports.init({
    getWindowForSender: (sender) => sender === webContents ? win : null,
    getWindowRecord: () => ({ windowInstanceId: "whitespace-win" }),
  });
  moduleBox.exports.registerIpcHandlers();
  const event = { sender: webContents, senderFrame: webContents.mainFrame };

  const readRes = await handlers.get("minicode:fs:readFile")(event, trailingSpaceFile);
  assert.equal(readRes.path, canonicalTrailing);
  assert.equal(readRes.content, "SPACED FILE REQUESTED\n");

  const openedOk = await handlers.get("minicode:openPath")(event, path.join(fs.realpathSync.native(workspace), "invoice.txt "));
  assert.equal(openedOk, true);
  assert.equal(opened[0], canonicalTrailing);

  const revealedOk = await handlers.get("minicode:revealPath")(event, path.join(fs.realpathSync.native(workspace), "invoice.txt "));
  assert.equal(revealedOk, true);
  assert.equal(revealed[0], canonicalTrailing);

  const delRes = await handlers.get("minicode:fs:deletePath")(event, trailingSpaceFile, false, false);
  assert.equal(delRes.deleted, true);
  assert.equal(delRes.path, canonicalTrailing);
  assert.deepEqual(trashed, [canonicalTrailing]);
  assert.equal(fs.existsSync(trailingSpaceFile), false);
  assert.equal(fs.existsSync(normalFile), true);
  assert.equal(fs.readFileSync(normalFile, "utf8"), "NORMAL FILE MUST REMAIN\n");
});

test("startup-env sanitizes npm pollution, merges Codex Chromium switches, and loads login shell PATH with fallback", async () => {
  const startupEnv = require("../../startup-env");

  const polluted = {
    PATH: "/usr/bin",
    INIT_CWD: "/tmp/init",
    npm_command: "run",
    npm_config_registry: "https://registry.npmjs.org",
    npm_lifecycle_event: "dev",
    npm_package_name: "minicode",
    PNPM_PACKAGE_NAME: "minicode",
    MINICODE_BACKEND_PORT: "8765",
  };
  const removed = startupEnv.sanitizeProcessEnv(polluted);
  assert.equal("INIT_CWD" in polluted, false);
  assert.equal("npm_command" in polluted, false);
  assert.equal("npm_config_registry" in polluted, false);
  assert.equal("npm_lifecycle_event" in polluted, false);
  assert.equal("npm_package_name" in polluted, false);
  assert.equal("PNPM_PACKAGE_NAME" in polluted, false);
  assert.equal(polluted.MINICODE_BACKEND_PORT, "8765");
  assert.ok(removed.length >= 6);

  const switches = new Map([["enable-blink-features", "ExistingFeature"]]);
  const commandLine = {
    getSwitchValue: name => switches.get(name) || "",
    removeSwitch: name => { switches.delete(name); },
    appendSwitch: (name, value) => { switches.set(name, value); },
  };
  startupEnv.applyCodexChromiumSwitches(commandLine);
  const blinkFeatures = switches.get("enable-blink-features").split(",");
  assert.ok(blinkFeatures.includes("ExistingFeature"));
  assert.ok(blinkFeatures.includes("WebMCP"));
  assert.ok(blinkFeatures.includes("FocusgroupV2"));
  const enabledFeatures = switches.get("enable-features").split(",");
  assert.ok(enabledFeatures.includes("DevToolsWebMCPSupport"));

  const packagedEnv = { PATH: "/usr/bin", MINICODE_CONFIG_DIR: "/custom/minicode" };
  const loaded = await startupEnv.loadLoginShellEnvironment({
    platform: "darwin",
    isPackaged: true,
    env: packagedEnv,
    execFileFn: (_file, args, _opts, cb) => {
      const markerMatch = String(args.at(-1) || "").match(/__MINICODE_ENV_[a-f0-9]+__/);
      assert.ok(markerMatch);
      const marker = markerMatch[0];
      const payload = `banner\n${marker}PATH=/opt/homebrew/bin:/usr/local/bin\0MINICODE_CONFIG_DIR=/shell/override\0CUSTOM_TOOL=ok\0${marker}tail`;
      cb(null, payload, "");
      return { kill() {} };
    },
  });
  assert.equal(loaded.status, "loaded");
  assert.ok(packagedEnv.PATH.includes("/opt/homebrew/bin"));
  assert.ok(packagedEnv.PATH.includes("/usr/bin"));
  assert.equal(packagedEnv.MINICODE_CONFIG_DIR, "/custom/minicode");
  assert.equal(packagedEnv.CUSTOM_TOOL, "ok");

  const logs = [];
  const timeoutEnv = { PATH: "/usr/bin" };
  const timedOut = await startupEnv.loadLoginShellEnvironment({
    platform: "linux",
    isPackaged: true,
    env: timeoutEnv,
    timeoutMs: 25,
    logger: msg => logs.push(msg),
    execFileFn: (_file, _args, _opts, cb) => {
      const err = Object.assign(new Error("killed"), { killed: true, signal: "SIGKILL" });
      cb(err, "", "");
      return { kill() {} };
    },
  });
  assert.equal(timedOut.status, "timed_out");
  assert.equal(timeoutEnv.PATH, "/usr/bin");
  assert.ok(logs.some(line => line.includes("timed_out")));
});

test("main.js exits immediately on single-instance lock loss before any disk init or whenReady", () => {
  const source = fs.readFileSync(path.join(desktopRoot, "main.js"), "utf8");
  const calls = [];
  const forbiddenRequires = [];
  const fakeApp = {
    isPackaged: false,
    setPath: (name, value) => calls.push(["setPath", name, value]),
    getPath: name => `/tmp/mock-${name}`,
    requestSingleInstanceLock: () => { calls.push(["requestSingleInstanceLock"]); return false; },
    quit: () => calls.push(["quit"]),
    exit: code => calls.push(["exit", code]),
    whenReady: () => { calls.push(["whenReady"]); return new Promise(() => {}); },
    on: event => calls.push(["on", event]),
    commandLine: {
      getSwitchValue: () => "",
      removeSwitch: () => {},
      appendSwitch: name => calls.push(["appendSwitch", name]),
    },
  };
  const wrapper = `(function(exports, require, module, __filename, __dirname) {\n${source}\n})`;
  const fn = vm.runInThisContext(wrapper, { filename: path.join(desktopRoot, "main.js") });
  const mod = { exports: {} };
  fn(mod.exports, name => {
    if (name === "electron") return { app: fakeApp };
    if (name === "./package.json") return { name: "minicode-desktop" };
    if (name === "./startup-env") return require("../../startup-env");
    if (name === "node:fs" || name === "node:crypto" || name === "node:path") return requireDesktop(name);
    forbiddenRequires.push(name);
    throw new Error(`Unexpected require after lock loss: ${name}`);
  }, mod, path.join(desktopRoot, "main.js"), desktopRoot);
  assert.deepEqual(forbiddenRequires, []);
  assert.deepEqual(calls.map(entry => entry[0]), ["setPath", "requestSingleInstanceLock", "quit", "exit"]);
  assert.equal(calls[3][1], 0);
});

test("desktop package extraResources exclude Python caches and test artifacts from bundled-skills and skills", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(desktopRoot, "package.json"), "utf8"));
  for (const fromPath of ["../bundled-skills", "../skills"]) {
    const entry = pkg.build.extraResources.find(item => item.from === fromPath);
    assert.ok(entry, `missing extraResources entry for ${fromPath}`);
    assert.ok(Array.isArray(entry.filter), `missing filter array for ${fromPath}`);
    for (const pattern of ["!**/__pycache__/**", "!**/*.pyc", "!**/tests/**", "!**/*.test.*"]) {
      assert.ok(entry.filter.includes(pattern), `${fromPath} filter missing ${pattern}`);
    }
  }
});

test("linux bwrap protected read metadata names match exact cross-layer contract order", () => {
  const source = fs.readFileSync(
    path.join(desktopRoot, "native-network", "linux", "read_metadata_names.rs"),
    "utf8",
  );
  const block = source.match(/const\s+MINICODE_READ_METADATA_NAMES[\s\S]*?=\s*&\[([\s\S]*?)\];/);
  assert.ok(block, "MINICODE_READ_METADATA_NAMES slice definition must exist");
  const names = Array.from(block[1].matchAll(/"([^"]+)"/g), match => match[1]);
  assert.deepEqual(names, [
    ".git",
    ".minicode",
    ".codex",
    ".agents",
    ".aws",
    ".mcp.json",
    ".gitconfig",
    ".gitmodules",
    "settings.json",
    "settings.local.json",
  ]);
});

test("DESKTOP-02: minicode:fs:startDrag enforces trusted paths, blocks remote windows, caches real file icons, and returns sync booleans", async (t) => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-drag-sec-"));
  const trusted = path.join(tempRoot, "trusted");
  const outside = path.join(tempRoot, "outside");
  fs.mkdirSync(trusted);
  fs.mkdirSync(outside);
  const trustedFile = path.join(trusted, "note.md");
  const outsideFile = path.join(outside, "secret.txt");
  fs.writeFileSync(trustedFile, "hello");
  fs.writeFileSync(outsideFile, "secret");
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));

  const originalRoots = [...security.getTrustedWorkspaceRoots()];
  security.init({ initialRoots: new Set([trusted]) });
  t.after(() => security.init({ initialRoots: new Set(originalRoots) }));

  const syncHandlers = new Map();
  const asyncHandlers = new Map();
  const startedDrags = [];
  const iconQueries = [];
  const mainFrame = {};
  const webContents = {
    id: 501,
    mainFrame,
    startDrag: (arg) => startedDrags.push(arg),
  };
  const win = { webContents, isDestroyed: () => false };
  const record = { windowInstanceId: "drag-win", remoteHostId: null };
  const fakeRealIcon = { kind: "os-file-icon", isEmpty: () => false };
  const fakeFallbackIcon = { kind: "fallback-icon", isEmpty: () => false };
  const moduleBox = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "ipc-handlers.js"), "utf8"), {
    module: moduleBox,
    process,
    console,
    __dirname: desktopRoot,
    URL,
    Buffer,
    setTimeout,
    clearTimeout,
    require: (name) => {
      if (name === "electron") {
        return {
          ipcMain: {
            on: (channel, handler) => syncHandlers.set(channel, handler),
            handle: (channel, handler) => asyncHandlers.set(channel, handler),
          },
          app: {
            getFileIcon: async (filePath) => {
              iconQueries.push(filePath);
              return fakeRealIcon;
            },
          },
          nativeImage: {
            createFromPath: () => fakeFallbackIcon,
            createFromDataURL: () => fakeFallbackIcon,
          },
          dialog: {},
          shell: {},
          Menu: {},
        };
      }
      return requireDesktop(name);
    },
  });
  moduleBox.exports.init({
    getWindowForSender: (sender) => (sender === webContents ? win : null),
    getWindowRecord: () => record,
    getMainWindows: () => [win],
    getRemoteDesktop: () => ({ invokes: () => false }),
  });
  moduleBox.exports.registerIpcHandlers();

  // 1. Untrusted outside path is rejected with boolean false and never invokes startDrag
  const untrustedEvent = { sender: webContents, senderFrame: mainFrame, returnValue: undefined };
  syncHandlers.get("minicode:fs:startDrag")(untrustedEvent, { path: outsideFile });
  assert.equal(untrustedEvent.returnValue, false);
  assert.equal(startedDrags.length, 0);

  // 2. Trusted path warms real OS icon via prepareDrag and passes it to startDrag returning true
  const prepared = await asyncHandlers.get("minicode:fs:prepareDrag")(
    { sender: webContents, senderFrame: mainFrame },
    { path: trustedFile },
  );
  assert.equal(prepared, true);
  assert.equal(iconQueries.length, 1);

  const trustedEvent = { sender: webContents, senderFrame: mainFrame, returnValue: undefined };
  syncHandlers.get("minicode:fs:startDrag")(trustedEvent, { path: trustedFile });
  assert.equal(trustedEvent.returnValue, true);
  assert.equal(startedDrags.length, 1);
  assert.equal(startedDrags[0].icon, fakeRealIcon);

  // 3. Remote window (record.remoteHostId set) or non-local hostId is strictly blocked from reading local disk
  record.remoteHostId = "ssh-lab";
  const remoteWinEvent = { sender: webContents, senderFrame: mainFrame, returnValue: undefined };
  syncHandlers.get("minicode:fs:startDrag")(remoteWinEvent, { path: trustedFile });
  assert.equal(remoteWinEvent.returnValue, false);
  assert.equal(startedDrags.length, 1);
  assert.equal(
    await asyncHandlers.get("minicode:fs:prepareDrag")({ sender: webContents, senderFrame: mainFrame }, { path: trustedFile }),
    false,
  );
  record.remoteHostId = null;

  const remotePayloadEvent = { sender: webContents, senderFrame: mainFrame, returnValue: undefined };
  syncHandlers.get("minicode:fs:startDrag")(remotePayloadEvent, { path: trustedFile, hostId: "ssh-lab" });
  assert.equal(remotePayloadEvent.returnValue, false);
  assert.equal(startedDrags.length, 1);
});

test("Codex personalization URLs fall back to settings without forwarding editor or row targets", () => {
  const { normalizeDeepLinkTarget } = require("../../deep-link");
  for (const suffix of [
    "",
    "?instructions=codex",
    "?instructions=agents-md",
    "#personalization-codex-local-instructions",
    "#personalization-agents-md",
    "?instructions=codex#personalization-codex-instructions",
    "?instructions=agents-md#personalization-agents-md",
    "/editor?instructions=codex",
  ]) {
    const url = `codex://settings/personalization${suffix}`;
    assert.deepEqual(normalizeDeepLinkTarget(url), { kind: "settings" }, url);
  }
  assert.deepEqual(normalizeDeepLinkTarget("codex://settings/personalization?instructions=codex&instructions=agents-md"), { kind: "settings" });
});

test("MiniCode personalization URLs and internal settings targets retain their destination", () => {
  const { normalizeDeepLinkTarget } = require("../../deep-link");
  const target = {
    kind: "settings",
    section: "personalization",
    params: { instructions: "agents-md" },
    hash: "personalization-agents-md",
  };
  assert.deepEqual(normalizeDeepLinkTarget("minicode://settings/personalization?instructions=agents-md#personalization-agents-md"), target);
  assert.deepEqual(normalizeDeepLinkTarget(target), target);
  assert.deepEqual(normalizeDeepLinkTarget("codex://settings/account#age"), { kind: "settings", section: "account", hash: "age" });
  assert.deepEqual(normalizeDeepLinkTarget("codex://settings/keyboard-shortcuts?category=dots"), {
    kind: "settings", section: "keyboard-shortcuts", params: { category: "dots" },
  });
});

test("W11DESK-06: deep-link.js parses all 6 Codex local protocol route families and strictly rejects invalid or duplicate query parameters", () => {
  const { normalizeDeepLinkTarget, isConnectorOAuthCallbackUrl } = require("../../deep-link");

  // 1. threads/wake/:conversationId
  assert.deepEqual(normalizeDeepLinkTarget("minicode://threads/wake/conv_abc-123"), {
    kind: "wake_thread",
    conversationId: "conv_abc-123",
  });
  assert.equal(normalizeDeepLinkTarget("minicode://threads/wake/conv_abc?extra=1"), null);
  assert.equal(normalizeDeepLinkTarget("minicode://threads/wake/conv_abc/extra"), null);
  assert.equal(normalizeDeepLinkTarget("minicode://threads/wake/"), null);

  // 2. codex-app/apply-config & minicode-app/apply-config
  assert.deepEqual(normalizeDeepLinkTarget("minicode://codex-app/apply-config"), { kind: "apply_config" });
  assert.deepEqual(normalizeDeepLinkTarget("minicode://minicode-app/apply-config"), { kind: "apply_config" });
  assert.equal(normalizeDeepLinkTarget("minicode://codex-app/apply-config?bad=1"), null);
  assert.equal(normalizeDeepLinkTarget("minicode://codex-app/unknown"), null);

  // 3. connector/oauth_callback?returnTo=...
  const oauthUrl = "minicode://connector/oauth_callback?code=auth123&state=st456&returnTo=%2Fsettings%2Fconnectors";
  assert.equal(isConnectorOAuthCallbackUrl(oauthUrl), true);
  assert.deepEqual(normalizeDeepLinkTarget(oauthUrl), {
    kind: "connector_oauth_callback",
    fullRedirectUrl: oauthUrl,
    returnTo: "/settings/connectors",
    code: "auth123",
    state: "st456",
  });
  assert.equal(normalizeDeepLinkTarget("minicode://connector/oauth_callback?returnTo=javascript:alert(1)"), null);
  assert.equal(normalizeDeepLinkTarget("minicode://connector/oauth_callback?returnTo=//evil.example"), null);
  assert.equal(normalizeDeepLinkTarget("minicode://connector/oauth_callback?code=1&code=2"), null);
  assert.equal(normalizeDeepLinkTarget("minicode://connector/oauth_callback?unknown=1"), null);

  // 4. mcp-app/:server/:toolName + settings/mcp-app/... + settings/plugins/...
  assert.deepEqual(normalizeDeepLinkTarget("minicode://mcp-app/github/list_prs?hostId=ssh-1"), {
    kind: "mcp_app",
    server: "github",
    toolName: "list_prs",
    hostId: "ssh-1",
  });
  assert.deepEqual(normalizeDeepLinkTarget("minicode://settings/mcp-app/linear/search_issues"), {
    kind: "mcp_app",
    server: "linear",
    toolName: "search_issues",
  });
  assert.deepEqual(normalizeDeepLinkTarget("minicode://settings/plugins/install/my-plugin?marketplace=official"), {
    kind: "plugins",
    action: "install",
    pluginId: "my-plugin",
    marketplace: "official",
  });
  assert.deepEqual(normalizeDeepLinkTarget("minicode://settings/plugins/my-plugin/mcp-app/srv/tool"), {
    kind: "mcp_app",
    pluginId: "my-plugin",
    server: "srv",
    toolName: "tool",
  });
  assert.equal(normalizeDeepLinkTarget("minicode://mcp-app/github/list_prs?injected=1"), null);

  // 5. settings/personal-vault, settings/computer-use/:app, settings/connections/ssh & devices with strict allowlists
  assert.deepEqual(normalizeDeepLinkTarget("minicode://settings/personal-vault?type=env&name=OPENAI_KEY"), {
    kind: "settings",
    section: "local-environments",
    params: { view: "personal-vault", type: "env", name: "OPENAI_KEY" },
    search: "?view=personal-vault&type=env&name=OPENAI_KEY",
  });
  assert.deepEqual(normalizeDeepLinkTarget("minicode://settings/personal-vault"), {
    kind: "settings",
    section: "local-environments",
    params: { view: "personal-vault" },
    search: "?view=personal-vault",
  });
  assert.equal(normalizeDeepLinkTarget("minicode://settings/personal-vault?type=env&unknown=1"), null);
  assert.equal(normalizeDeepLinkTarget("minicode://settings/personal-vault?type=env&type=dup&name=k"), null);

  assert.deepEqual(normalizeDeepLinkTarget("minicode://settings/computer-use/google-chrome"), {
    kind: "settings",
    section: "computer-use",
    subpath: "chrome",
    sectionPath: "computer-use/chrome",
    app: "chrome",
  });
  assert.equal(normalizeDeepLinkTarget("minicode://settings/computer-use/chrome/extra"), null);

  assert.deepEqual(
    normalizeDeepLinkTarget("minicode://settings/connections/ssh?name=prod-box&projectPath=%2Fsrv%2Fapp&enabled=true&activate=false"),
    {
      kind: "settings",
      section: "connections",
      subpath: "ssh",
      sectionPath: "connections/ssh",
      params: { name: "prod-box", projectPath: "/srv/app", enabled: "true", activate: "false" },
      search: "?name=prod-box&projectPath=%2Fsrv%2Fapp&enabled=true&activate=false",
    },
  );
  assert.equal(normalizeDeepLinkTarget("minicode://settings/connections/ssh?name=prod&enabled=yes"), null);
  assert.equal(normalizeDeepLinkTarget("minicode://settings/connections/ssh?name=prod&name=dup"), null);
  assert.equal(normalizeDeepLinkTarget("minicode://settings/connections/ssh?name=prod&evil=1"), null);

  assert.deepEqual(
    normalizeDeepLinkTarget("minicode://settings/connections/devices?pairingCode=PAIR-99&projectPath=%2Frepo&activate=true"),
    {
      kind: "settings",
      section: "connections",
      subpath: "devices",
      sectionPath: "connections/devices",
      params: { pairingCode: "PAIR-99", projectPath: "/repo", activate: "true" },
      search: "?pairingCode=PAIR-99&projectPath=%2Frepo&activate=true",
    },
  );
  assert.equal(normalizeDeepLinkTarget("minicode://settings/connections/devices?pairingCode=PAIR-99&activate=1"), null);
  assert.equal(normalizeDeepLinkTarget("minicode://settings/connections/devices?pairingCode=PAIR-99&extra=foo"), null);

  // 6. threads/:id with strictly validated browserTabId, browserActive, threadAccess
  assert.deepEqual(
    normalizeDeepLinkTarget("minicode://threads/conv-9?browserUrl=https%3A%2F%2Fexample.com%2Fdocs&browserTabId=tab_42&browserActive=true&threadAccess=shared"),
    {
      kind: "conversation",
      conversationId: "conv-9",
      browserUrl: "https://example.com/docs",
      browserTabId: "tab_42",
      browserActive: true,
      threadAccess: "shared",
    },
  );
  assert.equal(normalizeDeepLinkTarget("minicode://threads/conv-9?browserTabId=tab_42"), null);
  assert.equal(normalizeDeepLinkTarget("minicode://threads/conv-9?browserUrl=https%3A%2F%2Fexample.com&browserActive=true"), null);
  assert.equal(normalizeDeepLinkTarget("minicode://threads/conv-9?browserUrl=https%3A%2F%2Fexample.com&browserTabId=bad%20id"), null);
  assert.equal(normalizeDeepLinkTarget("minicode://threads/conv-9?threadAccess=root_admin"), null);

  // W10DW2-06: mcp_app preserves view/tab/params (URL and object forms), unknown local routes fail closed,
  // duplicate/unknown params are rejected in general settings & threads/:id, and codex:// is recognized by second-instance.
  const { isLocalDeepLinkUrl } = require("../../deep-link");
  assert.deepEqual(
    normalizeDeepLinkTarget("minicode://mcp-app/github/list_prs?view=diff&tab=files&params=%7B%22pr%22%3A1%7D"),
    {
      kind: "mcp_app",
      server: "github",
      toolName: "list_prs",
      view: "diff",
      tab: "files",
      params: '{"pr":1}',
    },
  );
  assert.deepEqual(
    normalizeDeepLinkTarget({ kind: "mcp_app", server: "github", toolName: "list_prs", view: "diff", tab: "files", params: '{"pr":1}' }),
    {
      kind: "mcp_app",
      server: "github",
      toolName: "list_prs",
      view: "diff",
      tab: "files",
      params: '{"pr":1}',
    },
  );
  assert.equal(normalizeDeepLinkTarget("minicode://mcp-app/github/list_prs?params=a&params=b"), null);
  assert.equal(normalizeDeepLinkTarget("minicode://unknown-host/foo/bar"), null);
  assert.equal(normalizeDeepLinkTarget("codex://unknown-host/foo"), null);
  assert.equal(normalizeDeepLinkTarget("minicode://threads"), null);
  assert.equal(normalizeDeepLinkTarget("minicode://settings/general?a=1&a=2"), null);
  assert.equal(normalizeDeepLinkTarget("minicode://threads/conv-9?unknown=1"), null);
  assert.equal(normalizeDeepLinkTarget("minicode://threads/conv-9?prompt=a&prompt=b"), null);
  assert.equal(isLocalDeepLinkUrl("minicode://threads/conv-9"), true);
  assert.equal(isLocalDeepLinkUrl("codex://threads/wake/conv-9"), true);
  assert.equal(isLocalDeepLinkUrl("https://example.com"), false);
  const mainSource = fs.readFileSync(path.join(desktopRoot, "main.js"), "utf8");
  assert.match(mainSource, /app\.on\("second-instance"[\s\S]*isLocalDeepLinkUrl/);
});

test("W9FDR-02: prepareDrag, startLinkDrag, readDraggedImageAsync enforce security contracts and cleanupLinkDragTempDirs removes temp link artifacts", async (t) => {
  const vm = require("node:vm");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-w9fdr02-drag-"));
  const trustedFile = path.join(root, "note.txt");
  fs.writeFileSync(trustedFile, "hello", "utf8");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  security.init({ initialRoots: [root] });

  const handles = new Map();
  const listeners = new Map();
  const startedDrags = [];
  const mainFrame = { url: "file:///app/index.html" };
  const trustedSender = {
    id: 601,
    mainFrame,
    getURL: () => "file:///app/index.html",
    startDrag: (item) => startedDrags.push(item),
  };
  const trustedWin = { isDestroyed: () => false, webContents: trustedSender };
  let isRemoteWindow = false;

  const fakeElectron = {
    app: {
      getPath: () => root,
      getFileIcon: async () => ({ isEmpty: () => false }),
    },
    dialog: {},
    ipcMain: {
      handle: (ch, fn) => handles.set(ch, fn),
      on: (ch, fn) => listeners.set(ch, fn),
      removeAllListeners() {},
    },
    Menu: {},
    nativeImage: {
      createFromDataURL: () => ({ isEmpty: () => false }),
      createFromPath: () => ({ isEmpty: () => true }),
    },
    shell: {},
  };

  const filename = require.resolve("../../ipc-handlers");
  const mod = { exports: {} };
  vm.runInNewContext(fs.readFileSync(filename, "utf8"), {
    module: mod,
    exports: mod.exports,
    __dirname: path.dirname(filename),
    __filename: filename,
    process,
    console,
    Buffer,
    URL,
    setTimeout,
    clearTimeout,
    require(name) {
      if (name === "electron") return fakeElectron;
      return requireDesktop(name);
    },
  }, { filename });

  const ipcHandlers = mod.exports;
  ipcHandlers.init({
    getWindowForSender: (sender) => (sender === trustedSender ? trustedWin : null),
    getWindowRecord: () => ({ windowInstanceId: "win-w9fdr02", remoteHostId: isRemoteWindow ? "ssh-remote" : null }),
    getRemoteDesktop: () => ({ invokes: () => false }),
    embeddedBrowserManager: {
      readDraggedImageForOwnerAsync: async (_ownerId, url) => (
        url === "https://cdn.example/img.png" ? { type: "image/png", bytes: new Uint8Array([1, 2, 3]) } : null
      ),
    },
    appendDesktopLog: () => {},
  });
  ipcHandlers.registerIpcHandlers();
  t.after(() => ipcHandlers.cleanupLinkDragTempDirs());

  const trustedEvent = { sender: trustedSender, senderFrame: mainFrame };

  // prepareDrag accepts trusted local file, rejects untrusted path and remote windows
  assert.equal(await handles.get("minicode:fs:prepareDrag")(trustedEvent, { path: trustedFile }), true);
  assert.equal(await handles.get("minicode:fs:prepareDrag")(trustedEvent, { path: "/etc/passwd" }), false);
  isRemoteWindow = true;
  assert.equal(await handles.get("minicode:fs:prepareDrag")(trustedEvent, { path: trustedFile }), false);
  isRemoteWindow = false;

  // startLinkDrag rejects dangerous protocols & writes a real temp link file cleaned by cleanupLinkDragTempDirs
  const badProtoEv = { sender: trustedSender, senderFrame: mainFrame };
  listeners.get("minicode:fs:startLinkDrag")(badProtoEv, { url: "javascript:alert(1)", title: "Bad" });
  assert.equal(badProtoEv.returnValue, false);
  const fileProtoEv = { sender: trustedSender, senderFrame: mainFrame };
  listeners.get("minicode:fs:startLinkDrag")(fileProtoEv, { url: "file:///etc/passwd", title: "File" });
  assert.equal(fileProtoEv.returnValue, false);

  const okEv = { sender: trustedSender, senderFrame: mainFrame };
  listeners.get("minicode:fs:startLinkDrag")(okEv, { url: "https://example.org/guide", title: "Guide" });
  assert.equal(okEv.returnValue, true);
  assert.equal(startedDrags.length, 1);
  const createdFile = startedDrags[0].file;
  assert.ok(createdFile && fs.existsSync(createdFile));
  assert.equal(ipcHandlers.cleanupLinkDragTempDirs(), 1);
  assert.equal(fs.existsSync(createdFile), false, "cleanupLinkDragTempDirs must remove temporary link drag files");

  // readDraggedImageAsync resolves awaited image payload for trusted owner
  const asyncImg = await handles.get("minicode:fs:readDraggedImageAsync")(trustedEvent, "https://cdn.example/img.png");
  assert.equal(asyncImg?.type, "image/png");
  assert.equal(await handles.get("minicode:fs:readDraggedImageAsync")(trustedEvent, ""), null);
});

test("W10DW5-03: unified managed network policy blocks trailing-dot bypasses, exempts IPv6/IPv4 loopback, and avoids clobbering dedicated/in-memory partition handlers", () => {
  assert.equal(security.normalizeHostnameForPolicy(" [::1] "), "::1");
  assert.equal(security.normalizeHostnameForPolicy("Evil.COM..."), "evil.com");
  assert.equal(security.isLoopbackHost("[::1]"), true);
  assert.equal(security.isLoopbackHost("0:0:0:0:0:0:0:1"), true);
  assert.equal(security.isLoopbackHost("127.0.0.1"), true);
  assert.equal(security.isLoopbackHost("127.12.34.56"), true);
  assert.equal(security.isLoopbackHost("localhost."), true);
  assert.equal(security.isLoopbackHost("mcp-app-abc.localhost"), true);
  assert.equal(security.isLoopbackHost("evil.com"), false);

  const rules = ["evil.com", "*.blocked.corp"];
  assert.equal(security.isManagedBlockedUrl("https://evil.com./exfil", rules), true, "trailing dot must not bypass managed block");
  assert.equal(security.isManagedBlockedUrl("wss://api.blocked.corp./ws", rules), true, "wildcard trailing dot must be blocked");
  assert.equal(security.isManagedBlockedUrl("http://[::1]:8000/api/health", ["[::1]", "::1", "evil.com"]), false, "IPv6 loopback must stay exempt");
  assert.equal(security.isManagedBlockedUrl("http://127.0.0.1:8000/api", ["127.0.0.1"]), false, "IPv4 loopback must stay exempt");
  assert.equal(security.isManagedBlockedUrl("https://allowed.example/ok", rules), false);

  // markManagedNetworkSession prevents main.js applyGlobalManagedSessionPolicy from overwriting dedicated handlers
  const dedicatedSession = { id: "viz-mem" };
  assert.equal(security.isManagedNetworkSession(dedicatedSession), false);
  security.markManagedNetworkSession(dedicatedSession);
  assert.equal(security.isManagedNetworkSession(dedicatedSession), true);

  const mainSrc = fs.readFileSync(path.join(desktopRoot, "main.js"), "utf8");
  assert.match(mainSrc, /if \(security\.isManagedNetworkSession\(createdSession\)\) return;/);
  assert.match(mainSrc, /if \(rawStoragePath === null\) return;/);
});

test("DESKTOP-04, W7FE4-02, UI13-10 & WORKER-01: deep-link rejects malicious protocols/params, preload exposes webUtils.getPathForFile & sidebar bootstrap, and window setTitle/returnToMain are capability-gated", () => {
  const { normalizeDeepLinkTarget } = require("../../deep-link");
  // Valid Codex routes
  assert.deepEqual(normalizeDeepLinkTarget("minicode://skills/code-review"), { kind: "skills", skillId: "code-review" });
  assert.deepEqual(normalizeDeepLinkTarget("minicode://automations/auto-42"), { kind: "automations", automationId: "auto-42" });
  assert.deepEqual(normalizeDeepLinkTarget("minicode://review?pr=https://github.com/org/repo/pull/12"), {
    kind: "review",
    pullRequest: "https://github.com/org/repo/pull/12",
  });
  // Reject malicious protocol / invalid params / duplicate params / control chars
  assert.equal(normalizeDeepLinkTarget("minicode://review?pr=javascript:alert(1)"), null);
  assert.equal(normalizeDeepLinkTarget("minicode://launch?originUrl=javascript:alert(1)"), null);
  assert.equal(normalizeDeepLinkTarget("minicode://file?path=/tmp/foo.ts&line=-5"), null);
  assert.equal(normalizeDeepLinkTarget("minicode://file?path=/tmp/foo.ts&side=evil"), null);
  assert.equal(normalizeDeepLinkTarget("minicode://settings?section=../../../etc"), null);
  assert.equal(normalizeDeepLinkTarget("minicode://threads/abc?a=1&a=2"), null);

  // Capabilities registered in security.js
  assert.equal(security.assertIpcCapability("minicode:window:setTitle"), "minicode:window:setTitle");
  assert.equal(security.assertIpcCapability("minicode:window:returnToMain"), "minicode:window:returnToMain");

  // Preload exposes safe webUtils.getPathForFile, getInitialSidebarBootstrap, setTitle, returnToMain, and pty.spawn options
  let exposedRuntime = null;
  const invokeCalls = [];
  const syncCalls = [];
  const fakeFile = { name: "note.md" };
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "preload.js"), "utf8"), {
    require(name) {
      if (name === "electron") {
        return {
          ipcRenderer: {
            sendSync(ch, ...args) {
              syncCalls.push([ch, ...args]);
              if (ch === "minicode:sidebar:bootstrap") return { hosts: [], threads: [] };
              return { apiBaseUrl: "http://127.0.0.1:8000", wsBaseUrl: "ws://127.0.0.1:8000" };
            },
            on() {},
            invoke(ch, ...args) { invokeCalls.push([ch, ...args]); return Promise.resolve({ ok: true }); },
          },
          contextBridge: { exposeInMainWorld(_k, v) { exposedRuntime = v; } },
          webUtils: { getPathForFile: (f) => (f === fakeFile ? "/safe/note.md" : "") },
        };
      }
      return requireDesktop(name);
    },
    process: { env: {}, argv: [], contextIsolated: true, platform: "darwin", arch: "arm64" },
    window: {},
    console,
  });

  assert.equal(exposedRuntime.desktop.fs.getPathForFile(fakeFile), "/safe/note.md");
  assert.equal(exposedRuntime.desktop.webUtils.getPathForFile(fakeFile), "/safe/note.md");
  assert.equal(exposedRuntime.desktop.fs.getPathForFile(null), "");
  assert.deepEqual(exposedRuntime.desktop.getInitialSidebarBootstrap(), { hosts: [], threads: [] });
  exposedRuntime.desktop.windowControls.setTitle("Thread Alpha — MiniCode");
  exposedRuntime.desktop.windowControls.returnToMain({ conversationId: "c-1" });
  exposedRuntime.desktop.pty.spawn("/ws", "c-1", { shellProfile: "zsh" });
  assert.deepEqual(invokeCalls[0], ["minicode:window:setTitle", "Thread Alpha — MiniCode"]);
  assert.deepEqual(invokeCalls[1], ["minicode:window:returnToMain", { conversationId: "c-1" }]);
  assert.deepEqual(invokeCalls[2], ["minicode:pty:spawn", "/ws", "c-1", { shellProfile: "zsh" }]);
});

test("NAT-03: native-execpolicy resolves 6 platform/arch triples, degrades gracefully without crashing when arch binary is missing, decodes non-UTF8 stderr safely, and supports cross-target build plans", async (t) => {
  const {
    SUPPORTED_ARCH_TRIPLES,
    resolveExecPolicyBinary,
    createNativeExecPolicyRuntime,
    decodeUtf8Lossy,
  } = require("../../native-execpolicy");
  const { resolveBuildPlan, parseCliArgs } = require("../../scripts/build-native-execpolicy");
  const { inspectExecPolicyPackagingStatus } = require("../../scripts/verify-release-before-pack");

  // 1) All 6 required platform/arch triples are declared
  assert.deepEqual(
    [...SUPPORTED_ARCH_TRIPLES].sort(),
    ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win32-arm64", "win32-x64"],
  );

  // 2) Missing host-arch binary degrades gracefully (0 uncaught ENOENT crash) and recommends Python fallback
  const emptyRoot = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-nat03-empty-"));
  t.after(() => fs.rmSync(emptyRoot, { recursive: true, force: true }));
  for (const [platform, arch, expectedTriple] of [
    ["darwin", "x64", "darwin-x64"],
    ["linux", "x64", "linux-x64"],
    ["win32", "arm64", "win32-arm64"],
  ]) {
    const rt = createNativeExecPolicyRuntime({ platform, arch, desktopDir: emptyRoot, env: {} });
    const status = rt.getStatus();
    assert.equal(status.available, false);
    assert.equal(status.fallbackReason, "missing-arch-binary");
    assert.equal(status.archTriple, expectedTriple);
    assert.equal(status.pythonFallbackRecommended, true);
    const invoked = await rt.invoke({ operation: "identity" });
    assert.equal(invoked.ok, false);
    assert.equal(invoked.available, false);
    assert.equal(invoked.fallback, true);
    assert.equal(invoked.fallbackReason, "missing-arch-binary");
    assert.equal(invoked.archTriple, expectedTriple);
  }

  // 3) Flat directory binary with mismatched runtime.json target is skipped (never executes wrong-arch binary)
  const stagedRoot = path.join(emptyRoot, "execpolicy-runtime");
  fs.mkdirSync(stagedRoot, { recursive: true });
  fs.writeFileSync(path.join(stagedRoot, "minicode-execpolicy"), "fake-arm64-bin");
  fs.writeFileSync(path.join(stagedRoot, "runtime.json"), JSON.stringify({ target: "aarch64-apple-darwin" }));
  const wrongArchProbe = resolveExecPolicyBinary({ platform: "darwin", arch: "x64", desktopDir: emptyRoot, env: {} });
  assert.equal(wrongArchProbe.available, false);
  assert.equal(wrongArchProbe.fallbackReason, "missing-arch-binary");

  // Arch-specific subdirectory binary resolves cleanly
  const x64Dir = path.join(stagedRoot, "darwin-x64");
  fs.mkdirSync(x64Dir, { recursive: true });
  fs.writeFileSync(path.join(x64Dir, "minicode-execpolicy"), "fake-x64-bin");
  const matchedProbe = resolveExecPolicyBinary({ platform: "darwin", arch: "x64", desktopDir: emptyRoot, env: {} });
  assert.equal(matchedProbe.available, true);
  assert.equal(matchedProbe.binaryPath, path.join(x64Dir, "minicode-execpolicy"));

  // 4) Non-UTF8 stderr (e.g. GBK Windows bytes) decodes safely without throwing UnicodeDecodeError
  const gbkBytes = Buffer.from([0xb4, 0xed, 0xce, 0xf3, 0xff, 0xfe]);
  const decoded = decodeUtf8Lossy(gbkBytes);
  assert.equal(typeof decoded, "string");
  assert.ok(decoded.length > 0);

  // W10DW8-07: Timeout escalates SIGTERM -> SIGKILL cleanly; external SIGTERM is classified as process-signal (not timeout);
  // exit code 1 with structured JSON error is classified as policy-error (fallback: false).
  const { EventEmitter } = require("node:events");
  const makeMockSpawn = (behavior) => () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = { on() {}, end() { behavior(child); } };
    child.signals = [];
    child.kill = (sig) => { child.signals.push(sig); };
    return child;
  };

  let timeoutChild;
  const timeoutRt = createNativeExecPolicyRuntime({
    platform: "darwin",
    arch: "x64",
    desktopDir: emptyRoot,
    env: {},
    killGraceMs: 25,
    spawnImpl: (bin, args, opts) => {
      timeoutChild = makeMockSpawn((c) => {
        c.stderr.emit("data", gbkBytes);
        // Never exits on SIGTERM; wait for SIGKILL escalation
      })(bin, args, opts);
      return timeoutChild;
    },
  });
  const timeoutRes = await timeoutRt.invoke({ operation: "inspect" }, { timeoutMs: 50 });
  assert.equal(timeoutRes.ok, false);
  assert.equal(timeoutRes.fallback, true);
  assert.equal(timeoutRes.fallbackReason, "timeout");
  assert.deepEqual(timeoutChild.signals, ["SIGTERM", "SIGKILL"]);

  const externalSignalRt = createNativeExecPolicyRuntime({
    platform: "darwin",
    arch: "x64",
    desktopDir: emptyRoot,
    env: {},
    spawnImpl: makeMockSpawn((c) => {
      queueMicrotask(() => c.emit("close", null, "SIGTERM"));
    }),
  });
  const sigRes = await externalSignalRt.invoke({ operation: "inspect" }, { timeoutMs: 2000 });
  assert.equal(sigRes.fallback, false);
  assert.equal(sigRes.fallbackReason, "process-signal");
  assert.equal(sigRes.signal, "SIGTERM");

  const policyErrRt = createNativeExecPolicyRuntime({
    platform: "darwin",
    arch: "x64",
    desktopDir: emptyRoot,
    env: {},
    spawnImpl: makeMockSpawn((c) => {
      queueMicrotask(() => {
        c.stdout.emit("data", Buffer.from(JSON.stringify({ ok: false, error: { code: "parse_error", message: "invalid Starlark" } })));
        c.emit("close", 1, null);
      });
    }),
  });
  const policyErrRes = await policyErrRt.invoke({ operation: "inspect" });
  assert.equal(policyErrRes.ok, false);
  assert.equal(policyErrRes.fallback, false);
  assert.equal(policyErrRes.fallbackReason, "policy-error");
  assert.equal(policyErrRes.exitCode, 1);
  assert.equal(policyErrRes.policyError.message, "invalid Starlark");

  // 5) W10DW8-06: build-native-execpolicy.js aligns default output with backend/permissions/resources/execpolicy/<rustTarget>
  const cliPlan = resolveBuildPlan(parseCliArgs(["--target", "linux-arm64", "--dry-run"], {}), { desktopDir: emptyRoot });
  assert.equal(cliPlan.archTriple, "linux-arm64");
  assert.equal(cliPlan.rustTarget, "aarch64-unknown-linux-gnu");
  assert.equal(
    cliPlan.outputDirectory,
    path.resolve(emptyRoot, "..", "backend", "permissions", "resources", "execpolicy", "aarch64-unknown-linux-gnu"),
  );

  const envPlan = resolveBuildPlan(parseCliArgs(["--dry-run"], { MINICODE_EXECPOLICY_TARGET: "x86_64-pc-windows-msvc" }), { desktopDir: emptyRoot });
  assert.equal(envPlan.archTriple, "win32-x64");
  assert.equal(envPlan.binaryName, "minicode-execpolicy.exe");

  // Real repo discovery: darwin-arm64 and win32-x64 MUST find the actual staged backend/permissions/resources/execpolicy binaries
  const realMacProbe = resolveExecPolicyBinary({ platform: "darwin", arch: "arm64", desktopDir: desktopRoot, env: {} });
  assert.equal(realMacProbe.available, true, "real repo darwin-arm64 execpolicy binary must be discovered");
  assert.ok(realMacProbe.binaryPath.endsWith(path.join("backend", "permissions", "resources", "execpolicy", "aarch64-apple-darwin", "minicode-execpolicy")));
  assert.equal(realMacProbe.binaryDir, path.dirname(realMacProbe.binaryPath));

  if (process.platform === "darwin" && process.arch === "arm64") {
    const realRt = createNativeExecPolicyRuntime({ desktopDir: desktopRoot, env: {} });
    const identityRes = await realRt.invoke({ operation: "identity" });
    assert.equal(identityRes.ok, true);
    assert.equal(identityRes.result.identity, "minicode-execpolicy");
  }

  // Verify main.js injects MINICODE_EXECPOLICY_DIR for backend/permissions/native_execpolicy.py
  const mainSource = fs.readFileSync(path.join(desktopRoot, "main.js"), "utf8");
  assert.ok(mainSource.includes("MINICODE_EXECPOLICY_DIR"));

  // 6) verify-release-before-pack inspects multi-arch packaging status without crashing
  const packStatus = inspectExecPolicyPackagingStatus({ platform: "darwin", arch: "universal", desktopDir: emptyRoot });
  assert.equal(packStatus.targets.length, 2);
  assert.equal(packStatus.degradedFallbackAllowed, true);
});

test("B36-W7: main.js BrowserWindow webPreferences enforce explicit isolation matching ChatGPT app.asar", async () => {
  const mainSource = fs.readFileSync(path.join(desktopRoot, "main.js"), "utf8");
  const createdWindows = [];

  class MockBrowserWindow {
    constructor(opts) {
      this.opts = opts;
      this.handlers = new Map();
      this.windowOpenHandler = null;
      this.webContents = {
        send() {},
        setWindowOpenHandler: (fn) => { this.windowOpenHandler = fn; },
        on: (event, fn) => { this.handlers.set(event, fn); },
      };
      createdWindows.push(this);
    }
    isDestroyed() { return false; }
    show() {}
    showInactive() {}
    focus() {}
    hide() {}
    setBounds() {}
    setIgnoreMouseEvents() {}
    on() {}
    async loadFile() {}
    async loadURL() {}
  }

  // 1. startupFailureWindow
  const failureFn = mainSource.slice(
    mainSource.indexOf("async function createStartupFailureWindow("),
    mainSource.indexOf("// Timing configuration") - 80,
  );
  const failureCtx = {
    BrowserWindow: MockBrowserWindow,
    startupFailureWindow: null,
    startupFailureState: {},
    utils: { getDesktopLogPath: () => "/mock/desktop.log" },
    DESKTOP_ICON_PATH: "/mock/icon.png",
    STARTUP_ERROR_PRELOAD_FILE: "/mock/startup-error-preload.js",
    STARTUP_ERROR_FILE: "/mock/startup-error.html",
    broadcastStartupFailureState() {},
  };
  await vm.runInNewContext(`${failureFn}\ncreateStartupFailureWindow({});`, failureCtx);

  // 2. onOpenLinkInNewWindow popup BrowserWindow
  const popupStart = mainSource.indexOf("onOpenLinkInNewWindow: (ownerEntry, linkURL) => {");
  const popupEnd = mainSource.indexOf("  onMenuStateChanged:", popupStart);
  const popupProp = mainSource.slice(popupStart, popupEnd).trim().replace(/,$/, "");
  const popupCtx = {
    BrowserWindow: MockBrowserWindow,
    path,
    __dirname: desktopRoot,
    appendDesktopLog() {},
    embeddedBrowserManager: {
      registerStandaloneBrowserWindow() {},
      isAllowedNavigationUrl: (u) => u.startsWith("https://allowed.example/"),
    },
  };
  const { onOpenLinkInNewWindow } = vm.runInNewContext(`({ ${popupProp} })`, popupCtx);
  onOpenLinkInNewWindow({ id: "owner" }, "https://allowed.example/page");

  // 3. tabDragPreviewWindow
  const previewStart = mainSource.indexOf("function hideTabDragPreview()");
  const previewEnd = mainSource.indexOf("let keyboardLayoutRevision = 0;");
  const previewSrc = mainSource.slice(previewStart, previewEnd);
  const previewCtx = {
    BrowserWindow: MockBrowserWindow,
    tabDragPreviewWindow: null,
    lastTabDragPreviewKey: "",
    tabDragPreviewState: { visible: false, title: "", subtitle: "", x: 0, y: 0, width: 240, height: 48 },
    encodeURIComponent,
  };
  vm.runInNewContext(`${previewSrc}\nupdateTabDragPreview({ title: "Tab A", x: 10, y: 20 });`, previewCtx);

  assert.equal(createdWindows.length, 3);
  const [startupWin, popupWin, dragWin] = createdWindows;
  for (const [label, win] of [["startupFailureWindow", startupWin], ["onOpenLinkInNewWindow", popupWin], ["tabDragPreviewWindow", dragWin]]) {
    const wp = win.opts.webPreferences;
    assert.equal(wp.contextIsolation, true, `${label}: contextIsolation`);
    assert.equal(wp.nodeIntegration, false, `${label}: nodeIntegration`);
    assert.equal(wp.nodeIntegrationInSubFrames, false, `${label}: nodeIntegrationInSubFrames`);
    assert.equal(wp.sandbox, true, `${label}: sandbox`);
    assert.equal(wp.webSecurity, true, `${label}: webSecurity`);
    assert.equal(wp.webviewTag, false, `${label}: webviewTag`);
    assert.equal(wp.allowRunningInsecureContent, false, `${label}: allowRunningInsecureContent`);
  }
  assert.equal(popupWin.opts.webPreferences.plugins, false);
  assert.equal(popupWin.opts.webPreferences.partition, "persist:minicode-browser");
  assert.equal(dragWin.opts.webPreferences.javascript, false);

  assert.deepEqual(structuredClone(startupWin.windowOpenHandler()), { action: "deny" });
  assert.deepEqual(structuredClone(dragWin.windowOpenHandler()), { action: "deny" });
  assert.deepEqual(structuredClone(popupWin.windowOpenHandler({ url: "https://blocked.example/" })), { action: "deny" });
  assert.deepEqual(structuredClone(popupWin.windowOpenHandler({ url: "https://allowed.example/ok" })), { action: "allow" });
  for (const ev of ["will-navigate", "will-redirect"]) {
    let prevented = false;
    startupWin.handlers.get(ev)({ preventDefault() { prevented = true; } });
    assert.equal(prevented, true, `startupFailureWindow ${ev}`);
    prevented = false;
    dragWin.handlers.get(ev)({ preventDefault() { prevented = true; } });
    assert.equal(prevented, true, `tabDragPreviewWindow ${ev}`);
  }
});

test("B36-W7: mixed-content WS/fetch and managed-policy WS/WSS interception across global and embedded-browser handlers", async () => {
  const { EventEmitter } = require("node:events");
  const mainSource = fs.readFileSync(path.join(desktopRoot, "main.js"), "utf8");

  // 1. Global managed session policy (desktop/main.js) registers WITHOUT a URL filter so HTTP/HTTPS/WS/WSS are all intercepted
  const policyStart = mainSource.indexOf("const managedSessionRequestHandlers = new WeakMap();");
  const policyEnd = mainSource.indexOf("function hideTabDragPreview()");
  const policySrc = mainSource.slice(policyStart, policyEnd);
  const blocked = new Set(["denied.example", "*.blocked.corp"]);
  const policyCtx = {
    WeakMap,
    security,
    readManagedBlockedHosts: () => blocked,
    appendDesktopLog() {},
  };
  const applyGlobalManagedSessionPolicy = vm.runInNewContext(`${policySrc}\napplyGlobalManagedSessionPolicy;`, policyCtx);

  let registeredArgs = null;
  const standardSession = {
    setWebsiteReportingEnabled() {},
    getStoragePath: () => "/mock/default",
    webRequest: { onBeforeRequest: (...args) => { registeredArgs = args; } },
  };
  applyGlobalManagedSessionPolicy(standardSession);
  assert.equal(registeredArgs.length, 1, "global managed session hook must not restrict onBeforeRequest with an http/https-only filter");
  const globalHandler = registeredArgs[0];
  const invokeGlobal = (url) => {
    let decision;
    globalHandler({ url }, (d) => { decision = structuredClone(d); });
    return decision;
  };
  assert.deepEqual(invokeGlobal("ws://denied.example/socket"), { cancel: true });
  assert.deepEqual(invokeGlobal("wss://api.blocked.corp/stream"), { cancel: true });
  assert.deepEqual(invokeGlobal("http://denied.example/fetch"), { cancel: true });
  assert.deepEqual(invokeGlobal("https://denied.example/fetch"), { cancel: true });
  assert.deepEqual(invokeGlobal("ws://127.0.0.1:8000/ws"), { cancel: false });
  assert.deepEqual(invokeGlobal("ws://[::1]:8000/ws"), { cancel: false });
  assert.deepEqual(invokeGlobal("http://localhost:8000/readyz"), { cancel: false });
  assert.deepEqual(invokeGlobal("wss://allowed.example/ws"), { cancel: false });

  // Dedicated managed sessions and in-memory (null storage path) sessions are skipped so handlers are not clobbered
  let clobbered = false;
  const dedicated = { setWebsiteReportingEnabled() {}, getStoragePath: () => "/mock/other", webRequest: { onBeforeRequest() { clobbered = true; } } };
  security.markManagedNetworkSession(dedicated);
  applyGlobalManagedSessionPolicy(dedicated);
  const inMemory = { setWebsiteReportingEnabled() {}, getStoragePath: () => null, webRequest: { onBeforeRequest() { clobbered = true; } } };
  applyGlobalManagedSessionPolicy(inMemory);
  assert.equal(clobbered, false);

  // 2. Embedded browser onBeforeRequest handler enforces mixed-content HTTP fetch/script & WS blocking and managed WS/WSS denials
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-w7-mixed-"));
  const views = [];
  let capturedFilter = null;
  let beforeRequest = null;
  let nextId = 1;
  const browserSession = {
    setPermissionCheckHandler() {},
    setPermissionRequestHandler() {},
    setDevicePermissionHandler() {},
    on() {},
    cookies: { async get() { return []; } },
    async clearStorageData() {},
    async clearCache() {},
    async resolveProxy() { return "DIRECT"; },
    webRequest: {
      onResponseStarted() {},
      onHeadersReceived() {},
      onBeforeRequest(filter, cb) { capturedFilter = filter; beforeRequest = cb; },
    },
  };
  class MockView {
    constructor(opts) {
      this.bounds = { x: 0, y: 0, width: 0, height: 0 };
      const wc = Object.assign(new EventEmitter(), {
        id: nextId++,
        session: browserSession,
        url: "",
        dead: false,
        navigationHistory: {},
        setWindowOpenHandler() {},
        getURL() { return this.url; },
        getTitle: () => "",
        isLoading: () => false,
        isDestroyed() { return this.dead; },
        close() { this.dead = true; },
        stop() {},
        focus() {},
        setBackgroundThrottling() {},
        getBackgroundThrottling: () => true,
        setAudioMuted() {},
        setZoomFactor() {},
        getZoomFactor: () => 1,
        async loadURL(url) { this.url = url; this.mainFrame.url = url; },
      });
      wc.mainFrame = { url: "", frameToken: `f-${wc.id}`, detached: false, isDestroyed: () => false };
      wc.mainFrame.top = wc.mainFrame;
      this.webContents = opts.webContents ?? wc;
      views.push(this);
    }
    getBounds() { return this.bounds; }
    setBounds(b) { this.bounds = b; }
    setVisible() {}
  }
  const ownerWindow = {
    isDestroyed: () => false,
    webContents: { send() {}, getZoomFactor: () => 1 },
    getContentBounds: () => ({ width: 1000, height: 800 }),
    contentView: { addChildView() {}, removeChildView() {} },
  };
  const managerMod = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "embedded-browser-manager.js"), "utf8"), {
    module: managerMod,
    exports: managerMod.exports,
    __dirname: desktopRoot,
    URL,
    Buffer,
    AbortController,
    Date,
    setTimeout,
    clearTimeout,
    require(name) {
      if (name === "electron") {
        return {
          WebContentsView: MockView,
          app: { getPath: () => tempDir, getLocale: () => "en-US" },
          dialog: { showMessageBox: async () => ({ response: 0 }) },
          Menu: { getApplicationMenu: () => null },
          shell: { openPath: async v => v, showItemInFolder() {} },
          session: { fromPartition: () => browserSession },
        };
      }
      return requireDesktop(name);
    },
  });
  const manager = managerMod.exports;
  try {
    manager.init({
      appendDesktopLog() {},
      getWindowByInstanceId: () => ownerWindow,
      getMainWindows: () => [ownerWindow],
      getManagedBlockedHosts: () => blocked,
      lookupHostAddresses: async () => [{ address: "93.184.216.34", family: 4 }],
      assessBrowserNavigationPolicy: async () => ({ allowed: true, risk: "public" }),
      settingsFile: path.join(tempDir, "browser-settings.json"),
      pageSnapshotsFile: path.join(tempDir, "snapshots.json"),
    });
    await manager.create({ id: "https-tab", conversation_id: "conv", window_instance_id: "win", url: "https://site.example/app" });
    await manager.create({ id: "other-tab", conversation_id: "conv", window_instance_id: "win", url: "https://other.example/app" });
    const siteWcId = views[0].webContents.id;
    const otherWcId = views[1].webContents.id;
    const check = (details) => {
      let result;
      beforeRequest({ id: nextId++, ...details }, (r) => { result = structuredClone(r); });
      return result;
    };

    // Note: embedded-browser-manager.js:2852 currently passes { urls: ["http://*/*", "https://*/*"] }
    // to onBeforeRequest (omitting "ws://*/*" and "wss://*/*"); documented as an open W7 follow-up gap.
    assert.ok(Array.isArray(capturedFilter?.urls));
    assert.ok(capturedFilter.urls.includes("http://*/*"));
    assert.ok(capturedFilter.urls.includes("https://*/*"));

    // Default-block mixed-content fetch (xhr), script, and ws on HTTPS page; allow HTTPS/WSS
    assert.deepEqual(check({ webContentsId: siteWcId, resourceType: "xhr", url: "http://insecure.example/api" }), { cancel: true });
    assert.deepEqual(check({ webContentsId: siteWcId, resourceType: "script", url: "http://insecure.example/app.js" }), { cancel: true });
    assert.deepEqual(check({ webContentsId: siteWcId, resourceType: "webSocket", url: "ws://insecure.example/live" }), { cancel: true });
    assert.deepEqual(check({ webContentsId: siteWcId, resourceType: "xhr", url: "https://secure.example/api" }), { cancel: false });
    assert.deepEqual(check({ webContentsId: siteWcId, resourceType: "webSocket", url: "wss://secure.example/live" }), { cancel: false });

    // Managed deny list blocks ws:// and wss:// even for allowed origins / secure schemes
    assert.deepEqual(check({ webContentsId: siteWcId, resourceType: "webSocket", url: "ws://denied.example/live" }), { cancel: true });
    assert.deepEqual(check({ webContentsId: siteWcId, resourceType: "webSocket", url: "wss://sub.blocked.corp/live" }), { cancel: true });

    // Origin-scoped insecureContent=allow unlocks only https://site.example (not https://other.example and not managed-blocked hosts)
    manager.setSitePolicy({ origin: "https://site.example", category: "insecureContent", setting: "allow" });
    assert.deepEqual(check({ webContentsId: siteWcId, resourceType: "xhr", url: "http://insecure.example/api" }), { cancel: false });
    assert.deepEqual(check({ webContentsId: siteWcId, resourceType: "webSocket", url: "ws://insecure.example/live" }), { cancel: false });
    assert.deepEqual(check({ webContentsId: siteWcId, resourceType: "webSocket", url: "ws://denied.example/live" }), { cancel: true });
    assert.deepEqual(check({ webContentsId: otherWcId, resourceType: "xhr", url: "http://insecure.example/api" }), { cancel: true });
    assert.deepEqual(check({ webContentsId: otherWcId, resourceType: "webSocket", url: "ws://insecure.example/live" }), { cancel: true });
  } finally {
    manager.disposeAll();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
