"use strict";
const { desktopRoot, requireDesktop } = require("../support/desktop");
const { isolatedElectronArgs } = require("../support/isolated-electron");

const { test, mock } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { readFileSync } = require("node:fs");
const vm = require("node:vm");
const { registerSandboxSchemes, createSandboxServices, MCP_APP_PARTITION, MCP_APP_SCHEME } = require("../../sandbox-services");

test("registerSandboxSchemes registers privileged MCP app and visualization schemes before ready", () => {
  let schemes;
  registerSandboxSchemes({ registerSchemesAsPrivileged(value) { schemes = value; } });
  assert.ok(Array.isArray(schemes));
  assert.ok(schemes.some(entry => entry.scheme === MCP_APP_SCHEME && entry.privileges?.secure === true));
  assert.equal(typeof MCP_APP_PARTITION, "string");
});

test("preload relays only the child frame and keeps host-to-app messages inside that frame", () => {
  const received = [], sent = [];
  const frame = { src: "http://mcp-app-real.localhost:8799/mcp-app/frame/token", contentWindow: { postMessage(...args) { sent.push(args); } } };
  const events = {};
  let receive;
  vm.runInNewContext(readFileSync(require.resolve("../../mcp-app-preload"), "utf8"), {
    require: () => ({ ipcRenderer: { sendToHost(...args) { received.push(args); }, on(_channel, handler) { receive = handler; } } }),
    document: { querySelector: () => frame }, window: { addEventListener(name, handler) { events[name] = handler; } }, URL,
  });
  const message = { jsonrpc: "2.0", method: "ui/initialize", id: 1 };
  events.message({ source: {}, origin: "http://mcp-app-real.localhost:8799", data: message });
  events.message({ source: frame.contentWindow, origin: "https://wrong.test", data: message });
  assert.equal(received.length, 0);
  events.message({ source: frame.contentWindow, origin: "http://mcp-app-real.localhost:8799", data: message });
  assert.deepEqual(received, [["minicode:mcpApp:message", message]]);
  receive({}, message);
  assert.deepEqual(sent, [[message, "http://mcp-app-real.localhost:8799"]]);

  // Mouse side buttons fire once per press (only on mouseup), preventing double triggers
  for (const [button, direction] of [[3, "back"], [4, "forward"]]) {
    const before = received.length;
    for (const type of ["mousedown", "mouseup", "auxclick"]) {
      let prevented = false, stopped = false;
      events[type]({
        type,
        button,
        isTrusted: true,
        preventDefault() { prevented = true; },
        stopImmediatePropagation() { stopped = true; },
      });
      assert.equal(prevented, true);
      assert.equal(stopped, true);
    }
    assert.deepEqual(JSON.parse(JSON.stringify(received.slice(before))), [["minicode:mcpApp:mouseNavigation", { direction }]]);
  }
});

test("sandbox-services enforces MCP egress gating by permissionDeclarations and allowedOrigins and bridges IPC/preload", async () => {
  const { createSandboxServices } = require("../../sandbox-services");
  const path = require("node:path");
  const byPartition = new Map();
  const session = {
    fromPartition(partition) {
      if (byPartition.has(partition)) return byPartition.get(partition);
      const s = {
        partition,
        on() {},
        protocol: { handle() {} },
        webRequest: { onBeforeRequest(handler) { this.checkRequest = handler; } },
        setPermissionRequestHandler() {},
        setPermissionCheckHandler() {},
        async clearData() {},
      };
      byPartition.set(partition, s);
      return s;
    },
  };
  const ipcListeners = new Map();
  const services = createSandboxServices({
    session,
    ipcMain: { on(ch, fn) { ipcListeners.set(ch, fn); } },
    logger() {},
  });
  const owner = new EventEmitter();
  owner.id = 88;
  owner.mainFrame = {};
  owner.isDestroyed = () => false;
  const ownerSent = [];
  owner.send = (ch, payload) => ownerSent.push({ ch, payload });
  services.attachOwner(owner);

  const frameUrl = `http://mcp-app-${"c".repeat(48)}.localhost:8799/mcp-app/frame/gate_1`;
  const mcp = services.mcpAppSandbox.prepare(owner.id, frameUrl, "http://127.0.0.1:8799", {
    permissionDeclarations: { "local-network": false, "loopback-network": false },
    allowedOrigins: ["https://api.allowed.test"],
  });
  const prefs = {};
  owner.emit("will-attach-webview", { preventDefault() { assert.fail("unexpected preventDefault"); } }, prefs, {
    src: mcp.src, partition: mcp.partition, instanceId: 12,
  });
  const guest = new EventEmitter();
  guest.id = 701;
  guest.viewInstanceId = 12;
  guest.session = prefs.session;
  guest.getURL = () => "";
  guest.setWindowOpenHandler = () => {};
  owner.emit("did-attach-webview", {}, guest);

  const check = (url, resourceType = "xhr") => {
    let outcome;
    prefs.session.webRequest.checkRequest({ url, resourceType, webContentsId: guest.id }, v => { outcome = v; });
    return outcome;
  };
  // Same origin and allowed public origin pass; loopback/private/disallowed public are blocked
  assert.deepEqual(check(frameUrl, "subFrame"), { cancel: false });
  assert.deepEqual(check("https://api.allowed.test/v1/data"), { cancel: false });
  assert.deepEqual(check("http://127.0.0.1:8799/api/secret"), { cancel: true });
  assert.deepEqual(check("http://192.168.1.25/internal"), { cancel: true });
  assert.deepEqual(check("https://evil.example/exfil"), { cancel: true });
  const diags = services.mcpAppSandbox.getDiagnostics(owner.id, mcp.id);
  assert.equal(diags.filter(d => d.type === "network-blocked").length, 3);

  // Updating permission declarations dynamically unlocks authorized targets
  assert.equal(services.mcpAppSandbox.setPermissionDeclarations(owner.id, mcp.id, {
    "loopback-network": true,
    "local-network": true,
    allowedOrigins: [
      "https://api.allowed.test",
      "http://127.0.0.1:8799",
      "http://192.168.1.25",
      "http://169.254.169.254",
      "http://[::ffff:169.254.169.254]",
      "http://192.0.0.1",
      "http://192.0.2.1",
      "http://198.18.0.1",
      "http://198.19.0.1",
      "http://198.51.100.1",
      "http://203.0.113.1",
      "http://224.0.0.1",
      "http://[::ffff:198.18.0.1]",
      "http://[::ffff:198.51.100.1]",
      "http://[::ffff:203.0.113.1]",
      "http://[0:0:0:0:0:ffff:198.18.0.1]",
      "http://[ff00::1]",
      "http://[ff02::1]",
      "http://[2001:db8::1]",
      "http://10.0.0.5",
      "http://100.64.0.5",
      "http://172.16.0.12",
      "http://[::ffff:192.168.1.25]",
      "http://192.0.1.1",
      "http://[ff0::1]",
      "http://[2001:db80::1]",
    ],
  }), true);
  assert.deepEqual(check("http://127.0.0.1:8799/api/ok"), { cancel: false });
  assert.deepEqual(check("http://192.168.1.25/ok"), { cancel: false });
  assert.deepEqual(check("http://10.0.0.5/ok"), { cancel: false });
  assert.deepEqual(check("http://100.64.0.5/ok"), { cancel: false });
  assert.deepEqual(check("http://172.16.0.12/ok"), { cancel: false });
  assert.deepEqual(check("http://[::ffff:192.168.1.25]/ok"), { cancel: false });
  assert.deepEqual(check("http://192.0.1.1/ok"), { cancel: false });
  assert.deepEqual(check("http://[ff0::1]/ok"), { cancel: false });
  assert.deepEqual(check("http://[2001:db80::1]/ok"), { cancel: false });
  for (const blocked of [
    "http://169.254.169.254/latest/meta-data",
    "http://[::ffff:169.254.169.254]/latest/meta-data",
    "http://192.0.0.1/api",
    "http://192.0.2.1/api",
    "http://198.18.0.1/api",
    "http://198.19.0.1/api",
    "http://198.51.100.1/api",
    "http://203.0.113.1/api",
    "http://224.0.0.1/api",
    "http://[::ffff:198.18.0.1]/api",
    "http://[::ffff:198.51.100.1]/api",
    "http://[::ffff:203.0.113.1]/api",
    "http://[0:0:0:0:0:ffff:198.18.0.1]/api",
    "http://[ff00::1]/api",
    "http://[ff02::1]/api",
    "http://[2001:db8::1]/api",
  ]) {
    assert.deepEqual(check(blocked), { cancel: true }, `MCP app must always block ${blocked}`);
  }
  assert.deepEqual(check("https://evil.example/still-blocked"), { cancel: true });

  // End-to-end IPC + preload wiring for prepare options, setPermissionDeclarations, getDiagnostics, navigation & shortcut
  const ipcHandlersMap = new Map();
  const moduleBox = { exports: {} };
  vm.runInNewContext(readFileSync(path.join(desktopRoot, "ipc-handlers.js"), "utf8"), {
    module: moduleBox, process, console, __dirname: desktopRoot, Buffer, URL, setTimeout, clearTimeout,
    require: name => name === "electron"
      ? { ipcMain: { on() {}, handle(ch, fn) { ipcHandlersMap.set(ch, fn); } } }
      : requireDesktop(name),
  });
  const win = { webContents: owner, isDestroyed: () => false };
  moduleBox.exports.init({
    getWindowForSender: s => s === owner ? win : null,
    getWindowRecord: () => ({ windowInstanceId: "sandbox-ipc-win" }),
    getRuntimeConfig: () => ({ apiBaseUrl: "http://127.0.0.1:8799", wsBaseUrl: "ws://127.0.0.1:8799" }),
    getMcpAppSandbox: () => services.mcpAppSandbox,
    getVisualizationSandbox: () => services.visualizations,
  });
  moduleBox.exports.registerIpcHandlers();

  const preloadIpc = new EventEmitter();
  const event = { sender: owner, senderFrame: owner.mainFrame };
  preloadIpc.sendSync = () => ({ apiBaseUrl: "http://127.0.0.1:8799", wsBaseUrl: "ws://127.0.0.1:8799" });
  preloadIpc.invoke = (ch, ...args) => Promise.resolve(ipcHandlersMap.get(ch)(event, ...args));
  const dispatchedEvents = [];
  let exposed;
  vm.runInNewContext(readFileSync(path.join(desktopRoot, "preload.js"), "utf8"), {
    require: () => ({ ipcRenderer: preloadIpc, contextBridge: { exposeInMainWorld(_k, v) { exposed = v; } } }),
    process: { env: {}, argv: [], contextIsolated: true, platform: process.platform, arch: process.arch },
    window: { dispatchEvent: e => dispatchedEvents.push(e) },
    Event: class { constructor(type) { this.type = type; } },
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
    console,
  });
  const prepared = await exposed.desktop.mcpAppSandbox.prepare(frameUrl, {
    permissionDeclarations: { "local-network": true },
    allowedOrigins: ["https://api.allowed.test"],
  });
  assert.equal(await exposed.desktop.mcpAppSandbox.setPermissionDeclarations(prepared.id, { "loopback-network": true }), true);
  assert.ok(Array.isArray(await exposed.desktop.mcpAppSandbox.getDiagnostics(prepared.id)));

  const navEvents = [], shortcutEvents = [];
  const offNav = exposed.desktop.mcpAppSandbox.onNavigation(p => navEvents.push(p));
  const offShortcut = exposed.desktop.mcpAppSandbox.onShortcut(p => shortcutEvents.push(p));
  preloadIpc.emit("minicode:sandbox:navigation", {}, { surfaceId: prepared.id, direction: "back" });
  preloadIpc.emit("minicode:sandbox:shortcut", {}, { surfaceId: prepared.id, key: "k", shift: false });
  assert.equal(navEvents.length, 1);
  assert.equal(navEvents[0].direction, "back");
  assert.equal(shortcutEvents.length, 1);
  assert.equal(shortcutEvents[0].key, "k");
  assert.ok(dispatchedEvents.some(e => e.type === "minicode:sandbox-navigation"));
  assert.ok(dispatchedEvents.some(e => e.type === "minicode:sandbox-shortcut"));
  offNav();
  offShortcut();
});

test("sandbox-services binds visualization and mcp guests via viewInstanceId without additionalArguments", () => {
  const { createSandboxServices } = require("../../sandbox-services");
  const { MessageChannel } = require("node:worker_threads");

  function createSessionFactory() {
    const byPartition = new Map();
    return {
      byPartition,
      fromPartition(partition) {
        if (byPartition.has(partition)) return byPartition.get(partition);
        const s = {
          partition,
          listeners: {},
          on(event, handler) { this.listeners[event] = handler; },
          protocol: { handle(_scheme, handler) { this.handleRequest = handler; } },
          webRequest: { onBeforeRequest(handler) { this.checkRequest = handler; } },
          setPermissionRequestHandler(handler) { this.permission = handler; },
          setPermissionCheckHandler(handler) { this.checkPermission = handler; },
          async clearData() {},
        };
        byPartition.set(partition, s);
        return s;
      },
    };
  }

  const logs = [];
  const ipcListeners = new Map();
  const ipcMain = { on(channel, handler) { ipcListeners.set(channel, handler); } };
  let now = 1000;
  const session = createSessionFactory();
  const services = createSandboxServices({ session, ipcMain, logger: msg => logs.push(msg), clock: () => now });
  const owner = new EventEmitter();
  owner.id = 91;
  owner.isDestroyed = () => false;
  const posted = [];
  owner.postMessage = (channel, payload, ports) => posted.push({ channel, payload, ports });
  services.attachOwner(owner);

  const viz = services.visualizations.prepare(owner.id, {
    sandboxId: "visualization-0000000000000001", initId: "init-1", scopeId: "thread-1", locale: "zh-CN",
  });
  const vizPrefs = {};
  let vizPrevented = false;
  owner.emit("will-attach-webview", { preventDefault() { vizPrevented = true; } }, vizPrefs, {
    src: viz.src, partition: viz.partition, instanceId: 7,
  });
  assert.equal(vizPrevented, false);
  assert.equal("additionalArguments" in vizPrefs, false);

  const vizGuest = new EventEmitter();
  vizGuest.id = 501;
  vizGuest.viewInstanceId = 7;
  vizGuest.session = vizPrefs.session;
  vizGuest.mainFrame = {};
  vizGuest.getLastWebPreferences = () => ({ contextIsolation: true, sandbox: true }); // real Electron has no additionalArguments
  vizGuest.getURL = () => ""; // real Electron has empty getURL() during did-attach-webview
  vizGuest.setWindowOpenHandler = () => {};
  owner.emit("did-attach-webview", {}, vizGuest);

  const vizSession = session.byPartition.get(viz.partition);
  let vizReqOutcome;
  vizSession.webRequest.checkRequest(
    { url: viz.src, resourceType: "mainFrame", webContentsId: vizGuest.id },
    value => { vizReqOutcome = value; },
  );
  assert.deepEqual(vizReqOutcome, { cancel: false });

  const { port1, port2 } = new MessageChannel();
  ipcListeners.get("minicode:visualization:guest-init")(
    { sender: vizGuest, senderFrame: vizGuest.mainFrame, ports: [port1] },
    {
      type: "init",
      origin: viz.origin,
      initId: viz.initId,
      portNames: [
        "navigate", "notifyMcpAppsHostContext", "notifyMcpAppsToolCancelled",
        "notifyMcpAppsToolInput", "notifyMcpAppsToolResult", "requestMcpAppsResourceTeardown",
        "runWidgetCode", "setAdditionalGlobals", "setSafeArea", "setTheme", "setWidgetData", "setWidgetView",
      ],
    },
  );
  // 12 required ports + 1 main port => mismatched count; verify exact length required (13 ports)
  assert.equal(posted.length, 0);
  const channels = Array.from({ length: 12 }, () => new MessageChannel());
  const ports = [port2, ...channels.map(c => c.port1)];
  ipcListeners.get("minicode:visualization:guest-init")(
    { sender: vizGuest, senderFrame: vizGuest.mainFrame, ports },
    {
      type: "init",
      origin: viz.origin,
      initId: viz.initId,
      portNames: [
        "navigate", "notifyMcpAppsHostContext", "notifyMcpAppsToolCancelled",
        "notifyMcpAppsToolInput", "notifyMcpAppsToolResult", "requestMcpAppsResourceTeardown",
        "runWidgetCode", "setAdditionalGlobals", "setSafeArea", "setTheme", "setWidgetData", "setWidgetView",
      ],
    },
  );
  assert.equal(posted.length, 1);
  assert.equal(posted[0].payload.sandboxId, "visualization-0000000000000001");
  assert.equal(posted[0].ports.length, 13);
  port1.close(); port2.close();
  for (const c of channels) { c.port1.close(); c.port2.close(); }

  vizGuest.emit("before-mouse-event", {}, { type: "mouseDown" });
  assert.equal(services.visualizations.consumeUserGesture(owner.id, { sandboxId: "visualization-0000000000000001", initId: "init-1" }), true);
  assert.equal(services.visualizations.consumeUserGesture(owner.id, { sandboxId: "visualization-0000000000000001", initId: "init-1" }), false);

  // Reject missing instanceId, wrong viewInstanceId, and released surface
  let invalidPrevented = false;
  owner.emit("will-attach-webview", { preventDefault() { invalidPrevented = true; } }, {}, {
    src: viz.src, partition: viz.partition,
  });
  assert.equal(invalidPrevented, true);

  const wrongGuest = new EventEmitter();
  wrongGuest.id = 502; wrongGuest.viewInstanceId = 999; wrongGuest.session = vizPrefs.session;
  wrongGuest.getURL = () => ""; wrongGuest.setWindowOpenHandler = () => {};
  owner.emit("did-attach-webview", {}, wrongGuest);
  assert.ok(logs.some(line => line.includes("sandbox.attach_unmatched")));

  // MCP surface attach works on same service too
  const frameUrl = `http://mcp-app-${"b".repeat(48)}.localhost:8799/mcp-app/frame/token_99`;
  const mcp = services.mcpAppSandbox.prepare(owner.id, frameUrl, "http://127.0.0.1:8799");
  const mcpPrefs = {};
  owner.emit("will-attach-webview", { preventDefault() { assert.fail("unexpected preventDefault"); } }, mcpPrefs, {
    src: mcp.src, partition: mcp.partition, instanceId: 8,
  });
  const mcpGuest = new EventEmitter();
  mcpGuest.id = 601; mcpGuest.viewInstanceId = 8; mcpGuest.session = mcpPrefs.session;
  mcpGuest.getURL = () => ""; mcpGuest.setWindowOpenHandler = () => {};
  owner.emit("did-attach-webview", {}, mcpGuest);
  let mcpReqOutcome;
  mcpPrefs.session.webRequest.checkRequest(
    { url: mcp.src, resourceType: "mainFrame", webContentsId: mcpGuest.id },
    value => { mcpReqOutcome = value; },
  );
  assert.deepEqual(mcpReqOutcome, { cancel: false });
});

test("real Electron 43.8.6 process attaches visualization and mcp webviews without exceptions", async (t) => {
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const { spawn } = require("node:child_process");
  const { once } = require("node:events");
  const electronPath = require("electron");

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-electron-sandbox-attach-"));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  const reportFile = path.join(tempDir, "report.json");
  const profile = path.join(tempDir, "profile");
  fs.mkdirSync(profile);
  const probeFile = path.join(tempDir, "probe.cjs");
  fs.writeFileSync(probeFile, `
const fs = require('node:fs');
const path = require('node:path');
const { app, BrowserWindow, session, protocol, ipcMain } = require('electron');
const { createSandboxServices, registerSandboxSchemes } = require(${JSON.stringify(require.resolve("../../sandbox-services"))});

const report = { exceptions: [], logs: [], attached: 0, finished: [], failed: [] };
const writeReport = () => fs.writeFileSync(${JSON.stringify(reportFile)}, JSON.stringify(report, null, 2));
process.on('uncaughtException', err => { report.exceptions.push(err.message); writeReport(); });
app.setPath('userData', ${JSON.stringify(profile)});
registerSandboxSchemes(protocol);

app.whenReady().then(async () => {
  const services = createSandboxServices({
    session,
    ipcMain,
    logger: msg => { report.logs.push(msg); writeReport(); },
  });
  const win = new BrowserWindow({
    show: false,
    webPreferences: { webviewTag: true, contextIsolation: true, nodeIntegration: false },
  });
  services.attachOwner(win.webContents);
  const donePromise = new Promise(resolve => {
    win.webContents.on('did-attach-webview', (_e, guest) => {
      report.attached += 1;
      guest.on('did-finish-load', () => {
        report.finished.push(guest.getURL());
        writeReport();
        if (report.finished.length >= 2) resolve();
      });
      guest.on('did-fail-load', (_e, code, desc, url, isMainFrame) => {
        if (isMainFrame) report.failed.push({ code, desc, url });
      });
    });
  });
  await win.loadURL('data:text/html,<html><body>Sandbox Attach Integration Test</body></html>');
  const viz = services.visualizations.prepare(win.webContents.id, {
    sandboxId: 'visualization-0000000000000002', initId: 'electron-init', scopeId: 'electron-thread', locale: 'zh-CN',
  });
  const mcp = services.mcpAppSandbox.prepare(win.webContents.id,
    'http://mcp-app-' + 'a'.repeat(48) + '.localhost:56999/mcp-app/frame/audit',
    'http://127.0.0.1:56999');
  await win.webContents.executeJavaScript(\`
    for (const item of \${JSON.stringify([viz, mcp])}) {
      const wv = document.createElement('webview');
      wv.setAttribute('partition', item.partition);
      wv.setAttribute('src', item.src);
      document.body.appendChild(wv);
    }
  \`);
  await Promise.race([donePromise, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 10000))]);
  writeReport();
  win.destroy();
  app.quit();
}).catch(err => {
  report.exceptions.push(err.message);
  writeReport();
  app.exit(1);
});
`, "utf8");

  const env = { ...process.env, ELECTRON_ENABLE_LOGGING: "1" };
  delete env.ELECTRON_RUN_AS_NODE;
  const electronArgs = ["--disable-gpu"];
  if (process.platform !== "win32") electronArgs.push("--no-sandbox");
  electronArgs.push(...isolatedElectronArgs(probeFile, profile));
  const needsXvfb = process.platform === "linux" && !env.DISPLAY;
  const spawnCmd = needsXvfb ? "xvfb-run" : electronPath;
  const spawnArgs = needsXvfb ? ["-a", electronPath, ...electronArgs] : electronArgs;
  const child = spawn(spawnCmd, spawnArgs, { cwd: desktopRoot, env, stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => { if (child.exitCode === null) try { child.kill("SIGKILL"); } catch {} });
  let stderr = "";
  child.stderr.on("data", chunk => { stderr += chunk.toString(); });
  const [code] = await once(child, "close");
  assert.ok(fs.existsSync(reportFile), `Electron exited ${code} without writing reportFile; stderr=${stderr}`);
  const report = JSON.parse(fs.readFileSync(reportFile, "utf8"));
  assert.equal(code, 0, `Electron exited ${code}: ${JSON.stringify(report)} stderr=${stderr}`);
  assert.deepEqual(report.exceptions, []);
  assert.equal(report.logs.some(msg => msg.includes("attach_unmatched")), false, JSON.stringify(report.logs));
  assert.equal(report.attached, 2);
  assert.equal(report.finished.length, 2, JSON.stringify(report));
  assert.equal(report.failed.length, 0, JSON.stringify(report.failed));
});

test("MCP annotation runtime runs strictly inside CDP isolated world, rejects main-world spoofing, and bridges setAnnotationState/onAnnotationEvent", async () => {
  const path = require("node:path");
  const { createSandboxServices } = require("../../sandbox-services");
  const { MCP_ANNOTATION_WORLD_NAME, MCP_ANNOTATION_BINDING_NAME } = require("../../mcp-annotation-runtime");
  const byPartition = new Map();
  const session = {
    fromPartition(partition) {
      if (byPartition.has(partition)) return byPartition.get(partition);
      const s = {
        partition,
        on() {},
        removeListener() {},
        protocol: { handle() {}, unhandle() {} },
        webRequest: { onBeforeRequest(handler) { this.checkRequest = handler; } },
        setPermissionRequestHandler() {},
        setPermissionCheckHandler() {},
        async clearData() {},
      };
      byPartition.set(partition, s);
      return s;
    },
  };
  const ipcMain = { on() {} };
  const services = createSandboxServices({ session, ipcMain, logger() {} });
  const owner = new EventEmitter();
  owner.id = 91;
  owner.isDestroyed = () => false;
  const ownerSent = [];
  owner.send = (channel, payload) => ownerSent.push({ channel, payload });
  services.attachOwner(owner);

  const frameUrl = `http://mcp-app-${"c".repeat(48)}.localhost:8801/mcp-app/frame/iso_1`;
  const mcp = services.mcpAppSandbox.prepare(owner.id, frameUrl, "http://127.0.0.1:8801");
  const prefs = {};
  owner.emit("will-attach-webview", { preventDefault() { assert.fail("unexpected preventDefault"); } }, prefs, {
    src: mcp.src, partition: mcp.partition, instanceId: 33,
  });

  const cdpCalls = [];
  const dbg = new EventEmitter();
  dbg.attached = false;
  dbg.attach = () => { dbg.attached = true; };
  dbg.isAttached = () => dbg.attached;
  dbg.detach = () => { dbg.attached = false; };
  dbg.sendCommand = async (method, params) => {
    cdpCalls.push({ method, params });
    if (method === "Page.getFrameTree") {
      return { frameTree: { frame: { id: "root-frame" }, childFrames: [{ frame: { id: "child-frame" } }] } };
    }
    if (method === "Page.createIsolatedWorld") {
      return { executionContextId: 777 };
    }
    if (method === "Runtime.evaluate") {
      return { result: { value: true } };
    }
    return {};
  };

  const guest = new EventEmitter();
  guest.id = 701;
  guest.viewInstanceId = 33;
  guest.session = prefs.session;
  guest.debugger = dbg;
  guest.getURL = () => "";
  guest.setWindowOpenHandler = () => {};
  owner.emit("did-attach-webview", {}, guest);
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));

  const addBinding = cdpCalls.find(c => c.method === "Runtime.addBinding");
  assert.deepEqual(addBinding?.params, {
    name: MCP_ANNOTATION_BINDING_NAME,
    executionContextName: MCP_ANNOTATION_WORLD_NAME,
  });
  const newDoc = cdpCalls.find(c => c.method === "Page.addScriptToEvaluateOnNewDocument");
  assert.equal(newDoc?.params?.worldName, MCP_ANNOTATION_WORLD_NAME);
  const isolatedWorld = cdpCalls.find(c => c.method === "Page.createIsolatedWorld");
  assert.equal(isolatedWorld?.params?.frameId, "child-frame");
  assert.equal(isolatedWorld?.params?.worldName, MCP_ANNOTATION_WORLD_NAME);
  assert.equal(isolatedWorld?.params?.grantUniveralAccess, false);

  // Untrusted main-world spoof (executionContextId !== 777) must be rejected and logged
  dbg.emit("message", {}, "Runtime.bindingCalled", {
    name: MCP_ANNOTATION_BINDING_NAME,
    executionContextId: 1,
    payload: JSON.stringify({ type: "element-selected", selector: "#spoofed" }),
  });
  assert.equal(ownerSent.filter(m => m.channel === "minicode:mcpApp:annotationEvent").length, 0);
  const diagnostics = services.mcpAppSandbox.getDiagnostics(owner.id, mcp.id);
  assert.ok(diagnostics.some(d => d.type === "annotation-bridge-rejected"));

  // Legitimate isolated-world event (executionContextId === 777) reaches host renderer
  dbg.emit("message", {}, "Runtime.bindingCalled", {
    name: MCP_ANNOTATION_BINDING_NAME,
    executionContextId: 777,
    payload: JSON.stringify({ type: "element-selected", selector: "#real-btn" }),
  });
  const forwarded = ownerSent.filter(m => m.channel === "minicode:mcpApp:annotationEvent");
  assert.equal(forwarded.length, 1);
  assert.equal(forwarded[0].payload.surfaceId, mcp.id);
  assert.equal(forwarded[0].payload.selector, "#real-btn");

  // setAnnotationState runs control expression inside the isolated contextId 777
  const applied = await services.mcpAppSandbox.setAnnotationState(owner.id, mcp.id, { mode: "comment", markersVisible: true });
  assert.equal(applied, true);
  const lastEval = cdpCalls.filter(c => c.method === "Runtime.evaluate").at(-1);
  assert.equal(lastEval.params.contextId, 777);
  assert.match(lastEval.params.expression, /"mode":"comment"/);

  // Verify preload exposes setAnnotationState and onAnnotationEvent
  const preloadListeners = new Map();
  const invoked = [];
  let exposed = null;
  vm.runInNewContext(readFileSync(path.join(desktopRoot, "preload.js"), "utf8"), {
    require: name => {
      assert.equal(name, "electron");
      return {
        contextBridge: { exposeInMainWorld: (_k, v) => { exposed = v; } },
        ipcRenderer: {
          sendSync: ch => ch === "minicode:runtime:get" ? { apiBaseUrl: "http://127.0.0.1:8000", wsBaseUrl: "ws://127.0.0.1:8000", runtimeToken: "tok", revision: 1 } : null,
          invoke: (ch, ...args) => { invoked.push({ ch, args }); return Promise.resolve(true); },
          on: (ch, fn) => {
            if (!preloadListeners.has(ch)) preloadListeners.set(ch, new Set());
            preloadListeners.get(ch).add(fn);
          },
          removeListener: (ch, fn) => { preloadListeners.get(ch)?.delete(fn); },
          send() {},
        },
      };
    },
    process: { argv: [], env: {}, platform: "darwin", arch: "arm64", contextIsolated: true },
    window: { addEventListener() {}, dispatchEvent() {}, location: { reload() {} } },
    Event: class Event { constructor(type) { this.type = type; } },
    CustomEvent: class CustomEvent { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
  });
  await exposed.desktop.mcpAppSandbox.setAnnotationState(mcp.id, { mode: "design" });
  assert.deepEqual(JSON.parse(JSON.stringify(invoked[0])), { ch: "minicode:mcpApp:setAnnotationState", args: [mcp.id, { mode: "design" }] });
  const received = [];
  const off = exposed.desktop.mcpAppSandbox.onAnnotationEvent(payload => received.push(payload));
  for (const fn of preloadListeners.get("minicode:mcpApp:annotationEvent") || []) {
    fn({}, { surfaceId: mcp.id, type: "element-selected" });
  }
  assert.equal(received.length, 1);
  assert.equal(received[0].surfaceId, mcp.id);
  off();
});

test("visualization sandbox removes allow-same-origin, enforces dynamic CSP & unhandledrejection, blocks subframe loopback, and disposes sessions on release", async t => {
  const { JSDOM } = require("jsdom");
  const { createSandboxServices } = require("../../sandbox-services");
  const widgetRuntime = require("../../visualization-sandbox/widget-runtime");

  // 1. Dynamic CSP builder + disableNetworkRequests
  const customCsp = widgetRuntime.buildDocumentCsp({
    resourceDomains: ["https://cdn.example.com"],
    connectDomains: ["https://api.example.com"],
    frameDomains: ["https://embed.example.com"],
    includeDefaultDomains: false,
  });
  assert.match(customCsp, /script-src 'unsafe-inline' 'unsafe-eval' blob: data: https:\/\/cdn\.example\.com/);
  assert.match(customCsp, /connect-src blob: data: https:\/\/api\.example\.com/);
  assert.match(customCsp, /frame-src https:\/\/embed\.example\.com/);
  const offlineCsp = widgetRuntime.buildDocumentCsp({ connectDomains: ["https://api.example.com"] }, { disableNetworkRequests: true });
  assert.equal(offlineCsp.includes("https://"), false);

  // 2. srcdoc iframe uses sandbox="allow-scripts" (no allow-same-origin), blocks openExternal when disabled, and reports unhandledrejection
  const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://viz-check.test/" });
  const hostMessages = new EventTarget();
  const guestEvents = new EventTarget();
  const hostCalls = [];
  const rt = widgetRuntime.create({
    document: dom.window.document,
    DOMParser: dom.window.DOMParser,
    crypto: { randomUUID: () => "run-sec-1" },
    addEventListener: hostMessages.addEventListener.bind(hostMessages),
    removeEventListener: hostMessages.removeEventListener.bind(hostMessages),
  }, async (name, args) => {
    hostCalls.push({ name, args });
    return undefined;
  });
  t.after(() => {
    guestEvents.dispatchEvent(new Event("pagehide"));
    rt.dispose();
    dom.window.close();
  });
  const eventsIter = rt.run({
    html: "<section>Viz</section>",
    widgetId: "w-1",
    csp: { connectDomains: ["https://api.example.com"] },
    disableExternalNavigation: true,
  });
  const frame = dom.window.document.querySelector("iframe");
  assert.equal(frame.getAttribute("sandbox"), "allow-scripts");
  assert.equal(frame.getAttribute("sandbox").includes("allow-same-origin"), false);
  const authored = new dom.window.DOMParser().parseFromString(frame.srcdoc, "text/html");
  assert.match(authored.querySelector('meta[http-equiv="Content-Security-Policy"]').content, /https:\/\/api\.example\.com/);

  const sdkSource = authored.querySelector("head > script").textContent;
  const guestGlobal = vm.runInNewContext(`${sdkSource}\nglobalThis`, {
    document: authored,
    MessageChannel,
    CustomEvent: dom.window.CustomEvent,
    setTimeout,
    clearTimeout,
    queueMicrotask,
    addEventListener: guestEvents.addEventListener.bind(guestEvents),
    removeEventListener: guestEvents.removeEventListener.bind(guestEvents),
    dispatchEvent: guestEvents.dispatchEvent.bind(guestEvents),
    parent: {
      postMessage(message, _origin, transfer) {
        const ev = new Event("message");
        Object.defineProperties(ev, {
          source: { value: frame.contentWindow },
          data: { value: structuredClone(message, { transfer }) },
        });
        hostMessages.dispatchEvent(ev);
      },
    },
  });
  // Dispatch unhandledrejection before microtask run_complete so it lands in the run event iterator
  const initialRejection = Object.assign(new Event("unhandledrejection"), { reason: new Error("initial chart promise failed") });
  guestEvents.dispatchEvent(initialRejection);
  const initialEvents = [];
  for (let i = 0; i < 3; i++) {
    const step = await eventsIter.next();
    if (step.done) break;
    initialEvents.push(step.value);
  }
  assert.equal(initialEvents[0].type, "error");
  assert.equal(initialEvents[0].error.message, "initial chart promise failed");
  assert.equal(initialEvents.at(-1).type, "run_complete");
  assert.equal(initialEvents.at(-1).wasFatalError, true);

  // Post-render unhandledrejection is forwarded to host notifyEnvironmentError
  const postRejection = Object.assign(new Event("unhandledrejection"), { reason: new Error("post-render rejection") });
  guestEvents.dispatchEvent(postRejection);
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.ok(hostCalls.some(c => c.name === "notifyEnvironmentError" && c.args[0]?.message === "post-render rejection"));

  await assert.rejects(() => guestGlobal.openai.openExternal({ href: "https://example.com" }), /External navigation is disabled/);

  // 3. Visualization session disposes cleanly on release and blocks loopback/private subframe access
  let unhandledCount = 0;
  let clearedStorage = 0;
  let clearedCache = 0;
  const byPartition = new Map();
  const session = {
    fromPartition(partition) {
      if (byPartition.has(partition)) return byPartition.get(partition);
      const s = {
        partition,
        on() {},
        removeListener() {},
        protocol: { handle() {}, unhandle() { unhandledCount += 1; } },
        webRequest: { onBeforeRequest(handler) { this.checkRequest = handler; } },
        setPermissionRequestHandler() {},
        setPermissionCheckHandler() {},
        clearStorageData: async () => { clearedStorage += 1; },
        clearCache: async () => { clearedCache += 1; },
      };
      byPartition.set(partition, s);
      return s;
    },
  };
  const services = createSandboxServices({ session, ipcMain: { on() {} }, logger() {} });
  const owner = new EventEmitter();
  owner.id = 92;
  owner.isDestroyed = () => false;
  services.attachOwner(owner);

  const viz = services.visualizations.prepare(owner.id, {
    sandboxId: "visualization-0000000000000003", initId: "init-dispose", scopeId: "t-dispose", locale: "en-US",
  });
  assert.equal(services.visualizations.getActiveSessionCount(), 1);
  const prefs = {};
  owner.emit("will-attach-webview", { preventDefault() {} }, prefs, {
    src: viz.src, partition: viz.partition, instanceId: 44,
  });
  const guest = new EventEmitter();
  guest.id = 801; guest.viewInstanceId = 44; guest.session = prefs.session;
  guest.getURL = () => ""; guest.setWindowOpenHandler = () => {};
  owner.emit("did-attach-webview", {}, guest);

  let loopbackBlocked;
  prefs.session.webRequest.checkRequest(
    { url: "http://127.0.0.1:8000/api/secret", resourceType: "xhr", webContentsId: guest.id },
    value => { loopbackBlocked = value; },
  );
  assert.deepEqual(loopbackBlocked, { cancel: true });

  let privateBlocked;
  prefs.session.webRequest.checkRequest(
    { url: "http://192.168.1.50/admin", resourceType: "subFrame", webContentsId: guest.id },
    value => { privateBlocked = value; },
  );
  assert.deepEqual(privateBlocked, { cancel: true });

  let frameNavPrevented = false;
  guest.emit("will-frame-navigate", { isMainFrame: false, url: "http://127.0.0.1:9222/json", preventDefault() { frameNavPrevented = true; } });
  assert.equal(frameNavPrevented, true);

  let badUrlBlocked;
  prefs.session.webRequest.checkRequest(
    { url: "not-a-valid-url://[::1", resourceType: "xhr", webContentsId: guest.id },
    value => { badUrlBlocked = value; },
  );
  assert.deepEqual(badUrlBlocked, { cancel: true });

  services.visualizations.release(owner.id, viz.id);
  assert.equal(services.visualizations.getActiveSessionCount(), 0);
  assert.equal(unhandledCount, 1);
  assert.equal(clearedStorage, 1);
  assert.equal(clearedCache, 1);
});

test("DTX-02: visualization sandbox enforces disableNetwork at CSP + network layers, strips loopback CSP sources, requires channelToken, and supports CDP freeze + findInPage", async () => {
  const widgetRuntime = require("../../visualization-sandbox/widget-runtime");
  const { createSandboxServices } = require("../../sandbox-services");

  // 1) buildDocumentCsp supports disableNetwork alias & strips loopback/private hosts
  const cspWithLocal = widgetRuntime.buildDocumentCsp({
    resourceDomains: ["https://cdn.tailwindcss.com", "http://127.0.0.1:8000", "http://localhost:3000", "http://192.168.1.5"],
    connectDomains: ["https://api.example.com", "http://[::1]:9000"],
    includeDefaultDomains: false,
  });
  assert.equal(cspWithLocal.includes("https://cdn.tailwindcss.com"), true);
  assert.equal(cspWithLocal.includes("127.0.0.1"), false);
  assert.equal(cspWithLocal.includes("localhost"), false);
  assert.equal(cspWithLocal.includes("192.168.1.5"), false);
  assert.equal(cspWithLocal.includes("[::1]"), false);

  const disabledNetCsp = widgetRuntime.buildDocumentCsp({
    disableNetwork: true,
    resourceDomains: ["https://cdn.tailwindcss.com"],
  });
  assert.equal(disabledNetCsp.includes("https://"), false);

  // 2) Network-layer disableNetwork, CDP Page.setWebLifecycleState freeze/active, and findInPage/stopFindInPage
  const byPartition = new Map();
  const cdpCalls = [];
  const findCalls = [];
  const session = {
    fromPartition(partition) {
      if (byPartition.has(partition)) return byPartition.get(partition);
      const s = {
        partition,
        on() {},
        removeListener() {},
        protocol: { handle(_scheme, fn) { this.handler = fn; }, unhandle() {} },
        webRequest: { onBeforeRequest(fn) { this.checkRequest = fn; } },
        setPermissionRequestHandler() {},
        setPermissionCheckHandler() {},
        clearStorageData: async () => {},
        clearCache: async () => {},
      };
      byPartition.set(partition, s);
      return s;
    },
  };
  const services = createSandboxServices({ session, ipcMain: { on() {} }, logger() {} });
  const owner = new EventEmitter();
  owner.id = 95;
  owner.isDestroyed = () => false;
  services.attachOwner(owner);

  const viz = services.visualizations.prepare(owner.id, {
    sandboxId: "visualization-0000000000000004", initId: "init-offline", scopeId: "t-offline", locale: "en-US", disableNetwork: true,
  });
  assert.equal(viz.disableNetwork, true);
  const prefs = {};
  owner.emit("will-attach-webview", { preventDefault() {} }, prefs, {
    src: viz.src, partition: viz.partition, instanceId: 55,
  });
  let dbgAttached = false;
  let guestUrl = viz.src;
  let guestDestroyed = false;
  const guest = Object.assign(new EventEmitter(), {
    id: 855,
    viewInstanceId: 55,
    session: prefs.session,
    getURL: () => guestUrl,
    isDestroyed: () => guestDestroyed,
    setWindowOpenHandler() {},
    debugger: {
      isAttached: () => dbgAttached,
      attach(ver) { dbgAttached = true; cdpCalls.push({ op: "attach", ver }); },
      detach() { dbgAttached = false; cdpCalls.push({ op: "detach" }); },
      async sendCommand(method, params) { cdpCalls.push({ op: "send", method, params }); return {}; },
    },
    findInPage(text, opts) { findCalls.push({ op: "find", text, opts }); return 77; },
    stopFindInPage(action) { findCalls.push({ op: "stop", action }); },
  });
  owner.emit("did-attach-webview", {}, guest);

  let extDecision;
  prefs.session.webRequest.checkRequest(
    { url: "https://cdn.tailwindcss.com/app.js", resourceType: "script", webContentsId: guest.id },
    res => { extDecision = res; },
  );
  assert.deepEqual(extDecision, { cancel: true }, "disableNetwork must block external HTTPS requests at network layer too");

  // Upstream ePo checks must reject empty/mismatched/hijacked guest URLs before sending CDP lifecycle commands
  for (const badUrl of [
    "",
    "https://evil.example/hijacked",
    viz.src.replace("app=skybridge", "app=other"),
    viz.src.replace("sandboxId=visualization-0000000000000004", "sandboxId=visualization-ffffffffffffffff"),
    viz.src.replace("initId=init-offline", "initId=wrong-init"),
  ]) {
    guestUrl = badUrl;
    const rejected = await services.visualizations.setGuestLifecycle(owner.id, viz.id, "frozen");
    assert.deepEqual(rejected, { ok: false, reason: "untrusted_guest", state: "frozen" });
  }
  assert.equal(cdpCalls.length, 0, "untrusted guest URL must never trigger CDP attach or Page.setWebLifecycleState");
  await assert.rejects(() => services.visualizations.setGuestLifecycle(owner.id, viz.id, "invalid"), TypeError);

  guestUrl = viz.src;
  const frozen = await services.visualizations.setGuestLifecycle(owner.id, viz.id, "frozen");
  assert.deepEqual(frozen, { ok: true, state: "frozen" });
  const active = await services.visualizations.setGuestLifecycle(owner.id, viz.id, "active");
  assert.deepEqual(active, { ok: true, state: "active" });
  assert.ok(cdpCalls.some(c => c.method === "Page.setWebLifecycleState" && c.params.state === "frozen"));
  assert.ok(cdpCalls.some(c => c.method === "Page.setWebLifecycleState" && c.params.state === "active"));

  const found = services.visualizations.findInPage(owner.id, viz.id, "Revenue", { matchCase: true });
  assert.deepEqual(found, { ok: true, requestId: 77 });
  assert.equal(services.visualizations.stopFindInPage(owner.id, viz.id, "clearSelection"), true);
  assert.equal(findCalls.length, 2);

  guestDestroyed = true;
  const destroyedLifecycle = await services.visualizations.setGuestLifecycle(owner.id, viz.id, "frozen");
  assert.deepEqual(destroyedLifecycle, { ok: false, reason: "guest_unavailable", state: "frozen" });
  guestDestroyed = false;
  guest.emit("destroyed");
  assert.equal(dbgAttached, false, "lazy CDP lifecycle debugger must detach on guest destroy");
  services.visualizations.release(owner.id, viz.id);

  // W10DW4-08: widget-runtime buildDocumentCsp blocks IPv4-mapped IPv6, 0.0.0.0, and trailing-dot localhost
  const mappedCsp = widgetRuntime.buildDocumentCsp({
    connectDomains: [
      "http://[::ffff:127.0.0.1]:8080",
      "http://[::ffff:7f00:1]:8080",
      "http://[::ffff:192.168.1.5]:3000",
      "http://[::ffff:10.0.0.1]:9000",
      "http://[::ffff:172.16.0.5]:9000",
      "http://[::ffff:169.254.169.254]",
      "http://0.0.0.0:8000",
      "http://localhost.:8000",
      "https://api.example.com",
    ],
    includeDefaultDomains: false,
  });
  assert.equal(mappedCsp.includes("ffff"), false, "IPv4-mapped IPv6 local/private hosts must be stripped from CSP");
  assert.equal(mappedCsp.includes("0.0.0.0"), false, "0.0.0.0 must be stripped from CSP");
  assert.equal(mappedCsp.includes("localhost"), false, "trailing-dot localhost. must be stripped from CSP");
  assert.match(mappedCsp, /connect-src blob: data: https:\/\/api\.example\.com/);
});

test("DESKTOP-05 & W9FDR-07: per-app MCP partition isolation, preload empty-frame/shortcut/side-button guards, and ipc-message host relay dedup", () => {
  const path = require("node:path");
  const { createSandboxServices } = require("../../sandbox-services");
  const byPartition = new Map();
  const session = {
    fromPartition(partition) {
      if (byPartition.has(partition)) return byPartition.get(partition);
      const s = {
        partition,
        setPermissionCheckHandler() {},
        setPermissionRequestHandler() {},
        on() {},
        webRequest: { onBeforeRequest() {} },
        protocol: { handle() {} },
        clearCache: async () => {},
        clearStorageData: async () => {},
      };
      byPartition.set(partition, s);
      return s;
    },
  };
  let now = 1_000;
  const services = createSandboxServices({
    session,
    ipcMain: { on() {} },
    clock: () => now,
    logger() {},
  });
  const owner = new EventEmitter();
  owner.id = 95;
  owner.isDestroyed = () => false;
  const ownerSent = [];
  owner.send = (ch, payload) => ownerSent.push({ ch, payload });
  services.attachOwner(owner);

  const frameUrl = `http://mcp-app-${"d".repeat(48)}.localhost:8799/mcp-app/frame/app_iso`;
  const appA = services.mcpAppSandbox.prepare(owner.id, frameUrl, "http://127.0.0.1:8799", { appId: "github-app" });
  const appB = services.mcpAppSandbox.prepare(owner.id, frameUrl, "http://127.0.0.1:8799", { appId: "linear-app" });
  assert.match(appA.partition, /^persist:minicode-mcp-app-[a-f0-9]{32}$/);
  assert.match(appB.partition, /^persist:minicode-mcp-app-[a-f0-9]{32}$/);
  assert.notEqual(appA.partition, appB.partition, "distinct MCP apps must receive isolated partitions");

  // Attach guest for appA and verify ipc-message relay + deduplication with before-mouse-event/before-input-event
  const prefs = {};
  owner.emit("will-attach-webview", { preventDefault() { assert.fail("unexpected preventDefault"); } }, prefs, {
    src: appA.src, partition: appA.partition, instanceId: 55,
  });
  const guest = new EventEmitter();
  guest.id = 755;
  guest.viewInstanceId = 55;
  guest.session = prefs.session;
  guest.getURL = () => "";
  guest.setWindowOpenHandler = () => {};
  let devToolsOpens = 0;
  guest.isDevToolsOpened = () => false;
  guest.openDevTools = () => { devToolsOpens += 1; };
  owner.emit("did-attach-webview", {}, guest);

  guest.emit("before-mouse-event", { preventDefault() {} }, { type: "mouseDown", button: 3 });
  guest.emit("ipc-message", {}, "minicode:mcpApp:mouseNavigation", { direction: "back" }); // deduped within 150ms
  assert.equal(ownerSent.filter(e => e.ch === "minicode:sandbox:navigation").length, 1);

  now += 200;
  guest.emit("ipc-message", {}, "minicode:mcpApp:mouseNavigation", { direction: "forward" });
  assert.equal(ownerSent.filter(e => e.ch === "minicode:sandbox:navigation").length, 2);
  assert.equal(ownerSent.at(-1).payload.direction, "forward");

  guest.emit("ipc-message", {}, "minicode:mcpApp:shortcut", { key: "k", shift: false });
  assert.equal(ownerSent.filter(e => e.ch === "minicode:sandbox:shortcut").length, 1);
  assert.equal(ownerSent.at(-1).payload.key, "k");

  guest.emit("ipc-message", {}, "minicode:mcpApp:openDevTools");
  assert.equal(devToolsOpens, 1);

  // Preload empty-frame guard, side-button single emission, and shortcut/DevTools forwarding
  const winListeners = new Map();
  const ipcOn = new Map();
  const sentToHost = [];
  let iframe = null;
  vm.runInNewContext(readFileSync(path.join(desktopRoot, "mcp-app-preload.js"), "utf8"), {
    URL,
    document: { querySelector: () => iframe },
    window: { addEventListener: (name, cb) => winListeners.set(name, cb) },
    require: (name) => {
      assert.equal(name, "electron");
      return {
        ipcRenderer: {
          on: (ch, cb) => ipcOn.set(ch, cb),
          sendToHost: (ch, payload) => sentToHost.push({ ch, payload }),
        },
      };
    },
  });

  // Empty / disconnected / about:blank frame drops messages silently
  iframe = { isConnected: false, src: "http://mcp-app.localhost:8799/frame", contentWindow: { postMessage() { assert.fail("disconnected iframe must not receive messages"); } } };
  ipcOn.get("minicode:mcpApp:message")(null, { hello: 1 });
  winListeners.get("message")({ source: iframe.contentWindow, origin: "http://mcp-app.localhost:8799", data: { forged: 1 } });
  iframe = { isConnected: true, src: "about:blank", contentWindow: { postMessage() { assert.fail("about:blank iframe must not receive messages"); } } };
  ipcOn.get("minicode:mcpApp:message")(null, { hello: 2 });
  assert.equal(sentToHost.length, 0);

  // Side mouse button triggers once on mouseup only
  for (const type of ["mousedown", "mouseup", "auxclick"]) {
    winListeners.get(type)({ type, button: 3, isTrusted: true, preventDefault() {}, stopImmediatePropagation() {} });
  }
  assert.equal(sentToHost.filter(x => x.ch === "minicode:mcpApp:mouseNavigation").length, 1);

  // Cmd/Ctrl+K and F12 forward to host
  winListeners.get("keydown")({ isTrusted: true, metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, key: "k", preventDefault() {}, stopImmediatePropagation() {} });
  winListeners.get("keydown")({ isTrusted: true, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, key: "F12", preventDefault() {}, stopImmediatePropagation() {} });
  assert.ok(sentToHost.some(x => x.ch === "minicode:mcpApp:shortcut" && x.payload.key === "k"));
  assert.ok(sentToHost.some(x => x.ch === "minicode:mcpApp:openDevTools"));
});

test("W10DW5-03: MCP App and in-memory Visualization sandbox partitions enforce managed blocked domains (including trailing dot) inside their own onBeforeRequest chains", () => {
  const { createSandboxServices } = require("../../sandbox-services");
  const security = require("../../security");
  const byPartition = new Map();
  const session = {
    fromPartition(partition) {
      if (byPartition.has(partition)) return byPartition.get(partition);
      let reqHandler = null;
      const s = {
        partition,
        websiteReportingDisabled: false,
        setWebsiteReportingEnabled(flag) { this.websiteReportingDisabled = flag === false; },
        setPermissionCheckHandler() {},
        setPermissionRequestHandler() {},
        on() {},
        webRequest: {
          onBeforeRequest(fn) { reqHandler = fn; },
          checkRequest(details, cb) { return reqHandler(details, cb); },
        },
        protocol: { handle() {} },
        clearCache: async () => {},
        clearStorageData: async () => {},
      };
      byPartition.set(partition, s);
      return s;
    },
  };
  const services = createSandboxServices({
    session,
    ipcMain: { on() {} },
    logger() {},
    getManagedBlockedHosts: () => new Set(["evil.com", "*.denied.corp"]),
  });
  const owner = new EventEmitter();
  owner.id = 99;
  owner.isDestroyed = () => false;
  owner.send = () => {};
  services.attachOwner(owner);

  // 1) MCP App partition blocks managed-denied hosts (with trailing dot) even when allowedOrigins permits "*"
  const frameUrl = `http://mcp-app-${"e".repeat(48)}.localhost:8799/mcp-app/frame/w10dw5`;
  const mcp = services.mcpAppSandbox.prepare(owner.id, frameUrl, "http://127.0.0.1:8799", {
    allowedOrigins: ["*"],
  });
  const mcpPrefs = {};
  owner.emit("will-attach-webview", { preventDefault() { assert.fail("unexpected preventDefault"); } }, mcpPrefs, {
    src: mcp.src, partition: mcp.partition, instanceId: 61,
  });
  const mcpGuest = Object.assign(new EventEmitter(), {
    id: 861, viewInstanceId: 61, session: mcpPrefs.session, getURL: () => "", setWindowOpenHandler() {},
  });
  owner.emit("did-attach-webview", {}, mcpGuest);
  assert.equal(security.isManagedNetworkSession(mcpPrefs.session), true);
  assert.equal(mcpPrefs.session.websiteReportingDisabled, true);

  let mcpMainBlocked = null;
  mcpPrefs.session.webRequest.checkRequest({ url: "https://evil.com./frame", resourceType: "mainFrame", webContentsId: mcpGuest.id }, r => { mcpMainBlocked = r; });
  assert.deepEqual(mcpMainBlocked, { cancel: true });
  let mcpBlocked = null;
  mcpPrefs.session.webRequest.checkRequest({ url: "https://evil.com./steal", resourceType: "xhr", webContentsId: mcpGuest.id }, r => { mcpBlocked = r; });
  assert.deepEqual(mcpBlocked, { cancel: true });
  let mcpAllowed = null;
  mcpPrefs.session.webRequest.checkRequest({ url: "https://safe.example/ok", resourceType: "xhr", webContentsId: mcpGuest.id }, r => { mcpAllowed = r; });
  assert.deepEqual(mcpAllowed, { cancel: false });

  // 2) In-memory Visualization partition blocks managed-denied hosts (with trailing dot) inside its own onBeforeRequest
  const viz = services.visualizations.prepare(owner.id, {
    sandboxId: "visualization-0000000000000005",
    initId: "init-w10dw5",
    scopeId: "scope-w10dw5",
    locale: "en-US",
  });
  const vizPrefs = {};
  owner.emit("will-attach-webview", { preventDefault() { assert.fail("unexpected preventDefault"); } }, vizPrefs, {
    src: viz.src, partition: viz.partition, instanceId: 62,
  });
  const vizGuest = Object.assign(new EventEmitter(), {
    id: 862, viewInstanceId: 62, session: vizPrefs.session, getURL: () => "", setWindowOpenHandler() {},
  });
  owner.emit("did-attach-webview", {}, vizGuest);
  assert.equal(security.isManagedNetworkSession(vizPrefs.session), true);
  assert.equal(vizPrefs.session.websiteReportingDisabled, true);

  let vizBlocked = null;
  vizPrefs.session.webRequest.checkRequest({ url: "https://sub.denied.corp./script.js", resourceType: "script", webContentsId: vizGuest.id }, r => { vizBlocked = r; });
  assert.deepEqual(vizBlocked, { cancel: true });
  let vizAllowed = null;
  vizPrefs.session.webRequest.checkRequest({ url: "https://cdn.jsdelivr.net/npm/chart.js", resourceType: "script", webContentsId: vizGuest.id }, r => { vizAllowed = r; });
  assert.deepEqual(vizAllowed, { cancel: false });
});

test("DESK-007: clearMcpAppData clears pre-restart persisted MCP connector and isolated app partitions on disk", async (t) => {
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const { createSandboxServices, MCP_APP_PARTITION } = require("../../sandbox-services");

  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-desk007-"));
  t.after(() => fs.rmSync(userDataDir, { recursive: true, force: true }));
  const partitionsDir = path.join(userDataDir, "Partitions");
  const diskConnDir = `minicode-mcp-conn-${"a".repeat(48)}`;
  const diskAppDir = `minicode-mcp-app-${"b".repeat(32)}`;
  fs.mkdirSync(path.join(partitionsDir, diskConnDir), { recursive: true });
  fs.mkdirSync(path.join(partitionsDir, diskAppDir), { recursive: true });
  fs.mkdirSync(path.join(partitionsDir, "minicode-embedded-browser"), { recursive: true });

  const cleared = [];
  const makeSession = () => {
    const byPartition = new Map();
    return {
      defaultSession: { storagePath: userDataDir },
      fromPartition(partition) {
        if (byPartition.has(partition)) return byPartition.get(partition);
        const s = {
          partition,
          on() {},
          protocol: { handle() {} },
          webRequest: { onBeforeRequest() {} },
          setPermissionRequestHandler() {},
          setPermissionCheckHandler() {},
          async clearData(opts) { cleared.push({ partition, opts }); },
        };
        byPartition.set(partition, s);
        return s;
      },
    };
  };

  // Run 1: prepare an isolated connector partition (records in durable registry)
  const session1 = makeSession();
  const svc1 = createSandboxServices({ session: session1, ipcMain: { on() {} }, logger() {}, userDataDir });
  const prepared = svc1.mcpAppSandbox.prepare(
    1,
    `http://mcp-app-${"f".repeat(48)}.localhost:8799/mcp-app/frame/tok1`,
    "http://127.0.0.1:8799",
    { connectorId: "linear-workspace" },
  );
  assert.match(prepared.partition, /^persist:minicode-mcp-conn-/);

  // Run 2 (simulated restart with fresh service instance; apps NOT reopened yet)
  const session2 = makeSession();
  const svc2 = createSandboxServices({ session: session2, ipcMain: { on() {} }, logger() {}, userDataDir });
  await svc2.mcpAppSandbox.clearData();
  const clearedPartitions = new Set(cleared.map(item => item.partition));
  assert.equal(clearedPartitions.has(MCP_APP_PARTITION), true);
  assert.equal(clearedPartitions.has(`persist:${diskConnDir}`), true);
  assert.equal(clearedPartitions.has(`persist:${diskAppDir}`), true);
  assert.equal(clearedPartitions.has(prepared.partition), true);
  assert.equal(clearedPartitions.has("persist:minicode-embedded-browser"), false, "non-MCP browser partition must NEVER be cleared");
  for (const item of cleared) {
    assert.deepEqual(item.opts, { dataTypes: ["cache", "siteData"] });
  }
});

test("copyDashboardChart validates sender, gesture, PNG header/bounds, image emptiness, and size via preload -> IPC -> clipboard", async () => {
  const vm = require("node:vm");
  const path = require("node:path");
  const { readFileSync } = require("node:fs");
  const { EventEmitter } = require("node:events");
  const { createSandboxServices } = require("../../sandbox-services");

  const makePngHeader = (width, height, totalLength = 64) => {
    const buf = Buffer.alloc(totalLength);
    Buffer.from("89504e470d0a1a0a0000000d49484452", "hex").copy(buf, 0);
    buf.writeUInt32BE(width, 16);
    buf.writeUInt32BE(height, 20);
    return new Uint8Array(buf);
  };

  let now = 1000;
  const writtenImages = [];
  let nextImage = { isEmpty: () => false, getSize: () => ({ width: 4, height: 3 }) };
  const clipboard = { writeImage(img) { writtenImages.push(img); } };
  const nativeImage = { createFromBuffer() { return nextImage; } };
  const session = {
    byPartition: new Map(),
    fromPartition(partition) {
      if (this.byPartition.has(partition)) return this.byPartition.get(partition);
      const s = {
        partition,
        on() {},
        protocol: { handle() {} },
        webRequest: { onBeforeRequest() {} },
        setPermissionRequestHandler() {},
        setPermissionCheckHandler() {},
      };
      this.byPartition.set(partition, s);
      return s;
    },
  };

  const services = createSandboxServices({
    session,
    ipcMain: { on() {} },
    logger() {},
    clock: () => now,
    clipboard,
    nativeImage,
  });

  const owner = new EventEmitter();
  owner.id = 701;
  owner.mainFrame = { url: "http://127.0.0.1:8799/index.html" };
  owner.isDestroyed = () => false;
  const otherOwner = new EventEmitter();
  otherOwner.id = 702;
  otherOwner.mainFrame = { url: "http://127.0.0.1:8799/index.html" };
  otherOwner.isDestroyed = () => false;
  services.attachOwner(owner);
  services.attachOwner(otherOwner);

  const viz = services.visualizations.prepare(owner.id, {
    sandboxId: "visualization-0123456789abcdef",
    initId: "init-chart-1",
    scopeId: "thread-chart-1",
    locale: "en-US",
  });
  const prefs = {};
  owner.emit("will-attach-webview", { preventDefault() { assert.fail("unexpected preventDefault"); } }, prefs, {
    src: viz.src, partition: viz.partition, instanceId: 42,
  });
  assert.equal(prefs.plugins, false);
  let guestUrl = viz.src;
  let guestDestroyed = false;
  const guest = new EventEmitter();
  guest.id = 801;
  guest.viewInstanceId = 42;
  guest.session = prefs.session;
  guest.getURL = () => guestUrl;
  guest.isDestroyed = () => guestDestroyed;
  guest.setWindowOpenHandler = () => {};
  owner.emit("did-attach-webview", {}, guest);

  const ipcHandlersMap = new Map();
  const moduleBox = { exports: {} };
  vm.runInNewContext(readFileSync(path.join(desktopRoot, "ipc-handlers.js"), "utf8"), {
    module: moduleBox, process, console, __dirname: desktopRoot, Buffer, URL, setTimeout, clearTimeout,
    require: name => name === "electron"
      ? { ipcMain: { on() {}, handle(ch, fn) { ipcHandlersMap.set(ch, fn); } } }
      : requireDesktop(name),
  });
  const win1 = { webContents: owner, isDestroyed: () => false };
  const win2 = { webContents: otherOwner, isDestroyed: () => false };
  moduleBox.exports.init({
    getWindowForSender: s => (s === owner ? win1 : s === otherOwner ? win2 : null),
    getWindowRecord: () => ({ windowInstanceId: "chart-ipc-win" }),
    getRuntimeConfig: () => ({ apiBaseUrl: "http://127.0.0.1:8799", wsBaseUrl: "ws://127.0.0.1:8799" }),
    getMcpAppSandbox: () => services.mcpAppSandbox,
    getVisualizationSandbox: () => services.visualizations,
  });
  moduleBox.exports.registerIpcHandlers();

  const makePreload = (sender, senderFrame = sender.mainFrame) => {
    const preloadIpc = new EventEmitter();
    preloadIpc.sendSync = () => ({ apiBaseUrl: "http://127.0.0.1:8799", wsBaseUrl: "ws://127.0.0.1:8799" });
    preloadIpc.invoke = (ch, ...args) => new Promise((resolve, reject) => {
      try {
        Promise.resolve(ipcHandlersMap.get(ch)({ sender, senderFrame }, ...args)).then(resolve, reject);
      } catch (error) {
        reject(error);
      }
    });
    let exposed;
    vm.runInNewContext(readFileSync(path.join(desktopRoot, "preload.js"), "utf8"), {
      require: () => ({ ipcRenderer: preloadIpc, contextBridge: { exposeInMainWorld(_k, v) { exposed = v; } } }),
      process: { env: {}, argv: [], contextIsolated: true, platform: process.platform, arch: process.arch },
      window: { dispatchEvent() {} },
      Event: class { constructor(type) { this.type = type; } },
      CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
      console,
    });
    return exposed;
  };

  const exposedOwner = makePreload(owner);
  const exposedOther = makePreload(otherOwner);
  const exposedSubframe = makePreload(owner, { url: "https://evil.example/frame" });
  const exposedUnknown = makePreload({ id: 999, mainFrame: { url: "https://evil.example/" } });
  const identity = { sandboxId: viz.sandboxId, initId: viz.initId };
  const validPng = makePngHeader(4, 3);

  // 1. Unauthorized sender (unknown window / subframe) rejected by withMainSender
  await assert.rejects(
    () => exposedUnknown.desktop.mcpAppSandbox.copyDashboardChart(identity, validPng),
    { code: "ERR_UNTRUSTED_IPC_SENDER" },
  );
  await assert.rejects(
    () => exposedSubframe.desktop.mcpAppSandbox.copyDashboardChart(identity, validPng),
    { code: "ERR_UNTRUSTED_IPC_SENDER" },
  );

  // 2. Different valid window cannot copy from another window's visualization or consume its gesture
  guest.emit("before-mouse-event", {}, { type: "mouseDown" });
  assert.equal(await exposedOther.desktop.mcpAppSandbox.copyDashboardChart(identity, validPng), false);
  assert.equal(writtenImages.length, 0);

  // 3. Valid sender with fresh gesture succeeds and writes image to clipboard
  assert.equal(await exposedOwner.desktop.mcpAppSandbox.copyDashboardChart(identity, validPng), true);
  assert.equal(writtenImages.length, 1);
  assert.equal(writtenImages[0], nextImage);

  // 4. Single-use gesture: immediate replay without new mouseDown fails
  assert.equal(await exposedOwner.desktop.mcpAppSandbox.copyDashboardChart(identity, validPng), false);
  assert.equal(writtenImages.length, 1);

  // 5. Stale gesture (>5000ms) fails
  guest.emit("before-mouse-event", {}, { type: "mouseDown" });
  now += 5001;
  assert.equal(await exposedOwner.desktop.mcpAppSandbox.copyDashboardChart(identity, validPng), false);
  assert.equal(writtenImages.length, 1);

  // 6. Non-PNG magic bytes, truncated, oversized (>16 MiB), and non-Uint8Array fail
  guest.emit("before-mouse-event", {}, { type: "mouseDown" });
  assert.equal(await exposedOwner.desktop.mcpAppSandbox.copyDashboardChart(identity, new Uint8Array(Buffer.from("not a png at all and long enough bytes"))), false);
  guest.emit("before-mouse-event", {}, { type: "mouseDown" });
  assert.equal(await exposedOwner.desktop.mcpAppSandbox.copyDashboardChart(identity, validPng.slice(0, 23)), false);
  guest.emit("before-mouse-event", {}, { type: "mouseDown" });
  assert.equal(await exposedOwner.desktop.mcpAppSandbox.copyDashboardChart(identity, makePngHeader(4, 3, 0x1000000 + 1)), false);
  guest.emit("before-mouse-event", {}, { type: "mouseDown" });
  assert.equal(await exposedOwner.desktop.mcpAppSandbox.copyDashboardChart(identity, "not-uint8array"), false);

  // 7. Invalid IHDR dimensions (0, >8192, product > 16M) fail
  guest.emit("before-mouse-event", {}, { type: "mouseDown" });
  assert.equal(await exposedOwner.desktop.mcpAppSandbox.copyDashboardChart(identity, makePngHeader(0, 3)), false);
  guest.emit("before-mouse-event", {}, { type: "mouseDown" });
  assert.equal(await exposedOwner.desktop.mcpAppSandbox.copyDashboardChart(identity, makePngHeader(8193, 3)), false);
  guest.emit("before-mouse-event", {}, { type: "mouseDown" });
  assert.equal(await exposedOwner.desktop.mcpAppSandbox.copyDashboardChart(identity, makePngHeader(5000, 5000)), false);

  // 8. Empty image or mismatched decoded size fail
  nextImage = { isEmpty: () => true, getSize: () => ({ width: 0, height: 0 }) };
  guest.emit("before-mouse-event", {}, { type: "mouseDown" });
  assert.equal(await exposedOwner.desktop.mcpAppSandbox.copyDashboardChart(identity, validPng), false);
  nextImage = { isEmpty: () => false, getSize: () => ({ width: 5, height: 3 }) };
  guest.emit("before-mouse-event", {}, { type: "mouseDown" });
  assert.equal(await exposedOwner.desktop.mcpAppSandbox.copyDashboardChart(identity, validPng), false);
  assert.equal(writtenImages.length, 1);

  // 9. Navigated guest origin, empty guestURL, wrong skybridge/hash identity, legacy sandboxId, or destroyed guest fail
  nextImage = { isEmpty: () => false, getSize: () => ({ width: 4, height: 3 }) };
  guestUrl = "https://evil.example/hijacked";
  guest.emit("before-mouse-event", {}, { type: "mouseDown" });
  assert.equal(await exposedOwner.desktop.mcpAppSandbox.copyDashboardChart(identity, validPng), false);
  guestUrl = "";
  guest.emit("before-mouse-event", {}, { type: "mouseDown" });
  assert.equal(await exposedOwner.desktop.mcpAppSandbox.copyDashboardChart(identity, validPng), false);
  guestUrl = viz.src.replace("app=skybridge", "app=other");
  guest.emit("before-mouse-event", {}, { type: "mouseDown" });
  assert.equal(await exposedOwner.desktop.mcpAppSandbox.copyDashboardChart(identity, validPng), false);
  guestUrl = viz.src.replace("initId=init-chart-1", "initId=wrong-init");
  guest.emit("before-mouse-event", {}, { type: "mouseDown" });
  assert.equal(await exposedOwner.desktop.mcpAppSandbox.copyDashboardChart(identity, validPng), false);
  guestUrl = viz.src;
  guestDestroyed = true;
  guest.emit("before-mouse-event", {}, { type: "mouseDown" });
  assert.equal(await exposedOwner.desktop.mcpAppSandbox.copyDashboardChart(identity, validPng), false);
  assert.equal(writtenImages.length, 1);

  // 10. ePe rejects codex-inline-visualization-* and legacy/malformed sandboxIds in prepare & copyDashboardChart,
  //     and accepts local-network-visualization-<16hex>
  for (const invalidSandboxId of [
    "codex-inline-visualization-0123456789abcdef",
    "sb-1",
    "",
    "visualization-0123456789ABCDEF",
    "visualization-0123456789abcdeg",
    "visualization-0123456789abcde",
    "visualization-0123456789abcdef0",
  ]) {
    assert.throws(() => services.visualizations.prepare(owner.id, {
      sandboxId: invalidSandboxId,
      initId: "init-chart-legacy",
      scopeId: "thread-chart-legacy",
      locale: "en-US",
    }), TypeError, `prepare must reject invalid sandboxId ${JSON.stringify(invalidSandboxId)}`);
  }
  assert.throws(() => services.visualizations.prepare(owner.id, {
    sandboxId: "visualization-0123456789abcdef",
    initId: "bad init",
    scopeId: "thread-chart-legacy",
    locale: "en-US",
  }), TypeError);
  assert.equal(await exposedOwner.desktop.mcpAppSandbox.copyDashboardChart(
    { sandboxId: "codex-inline-visualization-0123456789abcdef", initId: "init-chart-legacy" },
    validPng,
  ), false);
  assert.equal(writtenImages.length, 1);

  const localViz = services.visualizations.prepare(owner.id, {
    sandboxId: "local-network-visualization-abcdef0123456789",
    initId: "init-chart-local",
    scopeId: "thread-chart-local",
    locale: "en-US",
  });
  const localPrefs = {};
  owner.emit("will-attach-webview", { preventDefault() { assert.fail("unexpected preventDefault"); } }, localPrefs, {
    src: localViz.src, partition: localViz.partition, instanceId: 44,
  });
  const localGuest = Object.assign(new EventEmitter(), {
    id: 803, viewInstanceId: 44, session: localPrefs.session, getURL: () => localViz.src, isDestroyed: () => false, setWindowOpenHandler() {},
  });
  owner.emit("did-attach-webview", {}, localGuest);
  localGuest.emit("before-mouse-event", {}, { type: "mouseDown" });
  assert.equal(await exposedOwner.desktop.mcpAppSandbox.copyDashboardChart(
    { sandboxId: localViz.sandboxId, initId: localViz.initId },
    validPng,
  ), true);
  assert.equal(writtenImages.length, 2);
});

test("visualization will-frame-navigate and will-redirect enforce setNetworkPolicy and managed blocked hosts", () => {
  const { createSandboxServices } = require("../../sandbox-services");
  const byPartition = new Map();
  const session = {
    fromPartition(partition) {
      if (byPartition.has(partition)) return byPartition.get(partition);
      const s = {
        partition,
        on() {},
        removeListener() {},
        protocol: { handle() {}, unhandle() {} },
        webRequest: { onBeforeRequest() {} },
        setPermissionRequestHandler() {},
        setPermissionCheckHandler() {},
        clearStorageData: async () => {},
        clearCache: async () => {},
      };
      byPartition.set(partition, s);
      return s;
    },
  };
  const services = createSandboxServices({
    session,
    ipcMain: { on() {} },
    logger() {},
    getManagedBlockedHosts: () => new Set(["blocked.example"]),
  });
  const owner = new EventEmitter();
  owner.id = 710;
  owner.isDestroyed = () => false;
  services.attachOwner(owner);

  const viz = services.visualizations.prepare(owner.id, {
    sandboxId: "visualization-1111222233334444",
    initId: "init-nav-policy",
    scopeId: "scope-nav-policy",
    locale: "en-US",
    allowedDomains: ["https://allowed.example"],
  });
  const prefs = {};
  owner.emit("will-attach-webview", { preventDefault() { assert.fail("unexpected preventDefault"); } }, prefs, {
    src: viz.src, partition: viz.partition, instanceId: 9,
  });
  assert.equal(prefs.plugins, false);
  const guest = Object.assign(new EventEmitter(), {
    id: 901, viewInstanceId: 9, session: prefs.session, getURL: () => viz.src, isDestroyed: () => false, setWindowOpenHandler() {},
  });
  owner.emit("did-attach-webview", {}, guest);

  const isPrevented = (eventName, url) => {
    let prevented = false;
    guest.emit(eventName, { isMainFrame: false, url, preventDefault() { prevented = true; } }, url);
    return prevented;
  };
  // Allowed origin passes; disallowed, managed-blocked, and loopback are prevented
  assert.equal(isPrevented("will-frame-navigate", "https://allowed.example/embed"), false);
  assert.equal(isPrevented("will-redirect", "https://allowed.example/redir"), false);
  assert.equal(isPrevented("will-frame-navigate", "https://other.example/embed"), true);
  assert.equal(isPrevented("will-redirect", "https://other.example/redir"), true);
  assert.equal(isPrevented("will-frame-navigate", "https://blocked.example/embed"), true);
  assert.equal(isPrevented("will-redirect", "https://blocked.example/redir"), true);
  assert.equal(isPrevented("will-frame-navigate", "http://127.0.0.1:9000/embed"), true);
  // Dynamically disabling network blocks even previously allowed origin
  assert.equal(services.visualizations.setNetworkPolicy(owner.id, viz.id, { disableNetwork: true }), true);
  assert.equal(isPrevented("will-frame-navigate", "https://allowed.example/embed"), true);
  assert.equal(isPrevented("will-redirect", "https://allowed.example/redir"), true);
  // Re-enabling network restores allowed origin
  assert.equal(services.visualizations.setNetworkPolicy(owner.id, viz.id, { disableNetwork: false }), true);
  assert.equal(isPrevented("will-frame-navigate", "https://allowed.example/embed"), false);
});

test("real Electron 43.8.6 nativeImage.createFromBuffer decodes valid PNG and rejects corrupt-IDAT/truncated PNGs in copyDashboardChart", async (t) => {
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const { spawn } = require("node:child_process");
  const { once } = require("node:events");
  const electronPath = require("electron");

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "mc-e-png-"));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  const reportFile = path.join(tempDir, "report.json");
  const profile = path.join(tempDir, "profile");
  fs.mkdirSync(profile);
  const probeFile = path.join(tempDir, "probe.cjs");
  fs.writeFileSync(probeFile, `
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { EventEmitter } = require('node:events');
const { app, nativeImage } = require('electron');
const { createSandboxServices } = require(${JSON.stringify(require.resolve("../../sandbox-services"))});

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const t = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crc]);
}
function makeValidPng(width, height) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const rowSize = 1 + width * 4;
  const raw = Buffer.alloc(rowSize * height);
  for (let y = 0; y < height; y++) {
    raw[y * rowSize] = 0; // filter None
    for (let x = 0; x < width; x++) {
      const o = y * rowSize + 1 + x * 4;
      raw[o] = 0x22; raw[o + 1] = 0x88; raw[o + 2] = 0xee; raw[o + 3] = 0xff;
    }
  }
  return new Uint8Array(Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]));
}
function makeCorruptIdatPng(width, height) {
  const valid = Buffer.from(makeValidPng(width, height));
  const idatOffset = valid.indexOf(Buffer.from('IDAT', 'ascii'));
  const idatLen = valid.readUInt32BE(idatOffset - 4);
  const badPayload = Buffer.from(valid.subarray(idatOffset + 4, idatOffset + 4 + idatLen));
  for (let i = 0; i < badPayload.length; i++) badPayload[i] ^= 0xff;
  const ihdrChunk = valid.subarray(8, 8 + 4 + 4 + 13 + 4);
  return new Uint8Array(Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    ihdrChunk,
    pngChunk('IDAT', badPayload),
    pngChunk('IEND', Buffer.alloc(0)),
  ]));
}

app.setPath('userData', ${JSON.stringify(profile)});
app.whenReady().then(() => {
  const captured = [];
  const mockClipboard = {
    writeImage(img) {
      captured.push({ isEmpty: img.isEmpty(), size: img.getSize() });
    },
  };
  const byPartition = new Map();
  const session = {
    fromPartition(partition) {
      if (byPartition.has(partition)) return byPartition.get(partition);
      const s = {
        partition, on() {}, removeListener() {},
        protocol: { handle() {}, unhandle() {} },
        webRequest: { onBeforeRequest() {} },
        setPermissionRequestHandler() {}, setPermissionCheckHandler() {},
      };
      byPartition.set(partition, s);
      return s;
    },
  };
  let now = 5000;
  const services = createSandboxServices({
    session,
    ipcMain: { on() {} },
    logger() {},
    clock: () => now,
    clipboard: mockClipboard,
    nativeImage, // REAL Electron 43.8.6 nativeImage
  });
  const owner = new EventEmitter();
  owner.id = 50;
  owner.isDestroyed = () => false;
  services.attachOwner(owner);

  const attachViz = (sandboxId, initId, instanceId, guestId) => {
    const viz = services.visualizations.prepare(owner.id, { sandboxId, initId, scopeId: 's-' + sandboxId, locale: 'en-US' });
    const prefs = {};
    owner.emit('will-attach-webview', { preventDefault() { throw new Error('prevented'); } }, prefs, {
      src: viz.src, partition: viz.partition, instanceId,
    });
    const guest = new EventEmitter();
    guest.id = guestId;
    guest.viewInstanceId = instanceId;
    guest.session = prefs.session;
    guest.getURL = () => viz.src;
    guest.isDestroyed = () => false;
    guest.setWindowOpenHandler = () => {};
    owner.emit('did-attach-webview', {}, guest);
    return { viz, guest };
  };

  const primary = attachViz('visualization-0123456789abcdef', 'init-png-1', 11, 211);
  const localNet = attachViz('local-network-visualization-fedcba9876543210', 'init-png-2', 12, 212);
  let legacyPrepareRejected = false;
  try {
    attachViz('codex-inline-visualization-0123456789abcdef', 'init-png-3', 13, 213);
  } catch (err) {
    legacyPrepareRejected = err instanceof TypeError;
  }
  const emptyUrl = attachViz('visualization-aaaabbbbccccdddd', 'init-png-4', 14, 214);
  emptyUrl.guest.getURL = () => '';

  const validPng = makeValidPng(2, 3);
  const corruptIdatPng = makeCorruptIdatPng(2, 3);
  const truncatedPng = validPng.slice(0, 42); // valid 2x3 IHDR header, truncated IDAT/no IEND

  const results = {};
  results.legacyPrepareRejected = legacyPrepareRejected;
  primary.guest.emit('before-mouse-event', {}, { type: 'mouseDown' });
  results.validPrimary = services.mcpAppSandbox.copyDashboardChart(owner.id, { sandboxId: primary.viz.sandboxId, initId: primary.viz.initId }, validPng);

  primary.guest.emit('before-mouse-event', {}, { type: 'mouseDown' });
  results.corruptIdat = services.mcpAppSandbox.copyDashboardChart(owner.id, { sandboxId: primary.viz.sandboxId, initId: primary.viz.initId }, corruptIdatPng);

  primary.guest.emit('before-mouse-event', {}, { type: 'mouseDown' });
  results.truncated = services.mcpAppSandbox.copyDashboardChart(owner.id, { sandboxId: primary.viz.sandboxId, initId: primary.viz.initId }, truncatedPng);

  results.legacySandboxId = services.mcpAppSandbox.copyDashboardChart(owner.id, { sandboxId: 'codex-inline-visualization-0123456789abcdef', initId: 'init-png-3' }, validPng);

  emptyUrl.guest.emit('before-mouse-event', {}, { type: 'mouseDown' });
  results.emptyGuestUrl = services.mcpAppSandbox.copyDashboardChart(owner.id, { sandboxId: emptyUrl.viz.sandboxId, initId: emptyUrl.viz.initId }, validPng);

  localNet.guest.emit('before-mouse-event', {}, { type: 'mouseDown' });
  results.validLocalNet = services.mcpAppSandbox.copyDashboardChart(owner.id, { sandboxId: localNet.viz.sandboxId, initId: localNet.viz.initId }, validPng);

  const report = {
    electronVersion: process.versions.electron,
    results,
    captured,
    validByteLength: validPng.byteLength,
    corruptByteLength: corruptIdatPng.byteLength,
    truncatedByteLength: truncatedPng.byteLength,
  };
  fs.writeFileSync(${JSON.stringify(reportFile)}, JSON.stringify(report, null, 2));
  app.quit();
}).catch(err => {
  fs.writeFileSync(${JSON.stringify(reportFile)}, JSON.stringify({ error: String(err && err.stack || err) }, null, 2));
  app.exit(1);
});
`, "utf8");

  const env = { ...process.env, ELECTRON_ENABLE_LOGGING: "1" };
  delete env.ELECTRON_RUN_AS_NODE;
  const electronArgs = ["--disable-gpu"];
  if (process.platform !== "win32") electronArgs.push("--no-sandbox");
  electronArgs.push(...isolatedElectronArgs(probeFile, profile));
  const child = spawn(electronPath, electronArgs, { cwd: desktopRoot, env, stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => { if (child.exitCode === null) try { child.kill("SIGKILL"); } catch {} });
  let stderr = "";
  child.stderr.on("data", chunk => { stderr += chunk.toString(); });
  const [code] = await once(child, "close");
  assert.ok(fs.existsSync(reportFile), `Electron exited ${code} without reportFile; stderr=${stderr}`);
  const report = JSON.parse(fs.readFileSync(reportFile, "utf8"));
  assert.equal(code, 0, `Electron exited ${code}: ${JSON.stringify(report)} stderr=${stderr}`);
  assert.equal(report.error, undefined);
  assert.equal(report.electronVersion, "43.8.6");
  assert.deepEqual(report.results, {
    legacyPrepareRejected: true,
    validPrimary: true,
    corruptIdat: false,
    truncated: false,
    legacySandboxId: false,
    emptyGuestUrl: false,
    validLocalNet: true,
  });
  assert.deepEqual(report.captured, [
    { isEmpty: false, size: { width: 2, height: 3 } },
    { isEmpty: false, size: { width: 2, height: 3 } },
  ]);
});

test("frozenGuests WeakMap retains debugger while frozen, detaches on active, respects external ownership, and cleans up on error/detach/destroy", async () => {
  const { createSandboxServices } = require("../../sandbox-services");
  const byPartition = new Map();
  const session = {
    fromPartition(partition) {
      if (byPartition.has(partition)) return byPartition.get(partition);
      const s = {
        partition,
        on() {},
        removeListener() {},
        protocol: { handle() {}, unhandle() {} },
        webRequest: { onBeforeRequest() {} },
        setPermissionRequestHandler() {},
        setPermissionCheckHandler() {},
        clearStorageData: async () => {},
        clearCache: async () => {},
      };
      byPartition.set(partition, s);
      return s;
    },
  };
  const services = createSandboxServices({ session, ipcMain: { on() {} }, logger() {} });
  const owner = new EventEmitter();
  owner.id = 910;
  owner.isDestroyed = () => false;
  services.attachOwner(owner);

  const makeGuest = (sandboxId, initId, instanceId, guestId, { initiallyAttached = false } = {}) => {
    const viz = services.visualizations.prepare(owner.id, {
      sandboxId, initId, scopeId: `scope-${initId}`, locale: "en-US",
    });
    const prefs = {};
    owner.emit("will-attach-webview", { preventDefault() { assert.fail("unexpected preventDefault"); } }, prefs, {
      src: viz.src, partition: viz.partition, instanceId,
    });
    const ops = [];
    let attached = initiallyAttached;
    let failNextCommand = null;
    const dbg = Object.assign(new EventEmitter(), {
      isAttached: () => attached,
      attach(ver) {
        assert.equal(attached, false, "must not attach twice");
        attached = true;
        ops.push({ op: "attach", ver });
      },
      detach() {
        assert.equal(attached, true, "must not detach when not attached");
        attached = false;
        ops.push({ op: "detach" });
        this.emit("detach", {}, "target closed");
      },
      async sendCommand(method, params) {
        ops.push({ op: "send", method, params });
        if (failNextCommand) {
          const err = failNextCommand;
          failNextCommand = null;
          throw err;
        }
        return {};
      },
    });
    const guest = Object.assign(new EventEmitter(), {
      id: guestId,
      viewInstanceId: instanceId,
      session: prefs.session,
      getURL: () => viz.src,
      isDestroyed: () => false,
      setWindowOpenHandler() {},
      debugger: dbg,
    });
    owner.emit("did-attach-webview", {}, guest);
    return {
      viz,
      guest,
      dbg,
      ops,
      isAttached: () => attached,
      setExternalAttached: (v) => { attached = v; },
      failNext: (err) => { failNextCommand = err; },
    };
  };

  // 1) Normal freeze keeps debugger attached across duplicate freezes; active detaches it.
  const g1 = makeGuest("visualization-aaaa000000000001", "init-fg-1", 101, 1001);
  assert.equal(g1.isAttached(), false);
  assert.deepEqual(await services.visualizations.setGuestLifecycle(owner.id, g1.viz.id, "frozen"), { ok: true, state: "frozen" });
  assert.equal(g1.isAttached(), true, "debugger must stay attached while frozen");
  assert.deepEqual(await services.visualizations.setGuestLifecycle(owner.id, g1.viz.id, "frozen"), { ok: true, state: "frozen" });
  assert.equal(g1.isAttached(), true);
  assert.equal(g1.ops.filter(o => o.op === "attach").length, 1);

  assert.deepEqual(await services.visualizations.setGuestLifecycle(owner.id, g1.viz.id, "active"), { ok: true, state: "active" });
  assert.equal(g1.isAttached(), false, "debugger must detach on active");
  assert.equal(g1.ops.filter(o => o.op === "detach").length, 1);

  // 2) Second freeze/active cycle re-attaches and detaches cleanly.
  assert.deepEqual(await services.visualizations.setGuestLifecycle(owner.id, g1.viz.id, "frozen"), { ok: true, state: "frozen" });
  assert.equal(g1.isAttached(), true);
  assert.equal(g1.ops.filter(o => o.op === "attach").length, 2);
  assert.deepEqual(await services.visualizations.setGuestLifecycle(owner.id, g1.viz.id, "active"), { ok: true, state: "active" });
  assert.equal(g1.isAttached(), false);
  assert.equal(g1.ops.filter(o => o.op === "detach").length, 2);

  // 3) Failed freeze detaches temporary lease in finally.
  g1.failNext(new Error("freeze boom"));
  const failedFreeze = await services.visualizations.setGuestLifecycle(owner.id, g1.viz.id, "frozen");
  assert.equal(failedFreeze.ok, false);
  assert.equal(failedFreeze.reason, "cdp_error");
  assert.equal(g1.isAttached(), false, "failed initial freeze must detach temporary debugger lease");

  // 4) Failed active while frozen keeps frozenGuests lease until a subsequent active succeeds.
  assert.deepEqual(await services.visualizations.setGuestLifecycle(owner.id, g1.viz.id, "frozen"), { ok: true, state: "frozen" });
  g1.failNext(new Error("active boom"));
  const failedActive = await services.visualizations.setGuestLifecycle(owner.id, g1.viz.id, "active");
  assert.equal(failedActive.ok, false);
  assert.equal(g1.isAttached(), true, "failed active must retain frozen debugger lease");
  assert.deepEqual(await services.visualizations.setGuestLifecycle(owner.id, g1.viz.id, "active"), { ok: true, state: "active" });
  assert.equal(g1.isAttached(), false);

  // 5) External debugger detach while frozen clears frozenGuests lease cleanly.
  assert.deepEqual(await services.visualizations.setGuestLifecycle(owner.id, g1.viz.id, "frozen"), { ok: true, state: "frozen" });
  g1.setExternalAttached(false);
  g1.dbg.emit("detach", {}, "canceled_by_user");
  const attachesBefore = g1.ops.filter(o => o.op === "attach").length;
  const detachesBefore = g1.ops.filter(o => o.op === "detach").length;
  assert.deepEqual(await services.visualizations.setGuestLifecycle(owner.id, g1.viz.id, "active"), { ok: true, state: "active" });
  assert.equal(g1.ops.filter(o => o.op === "attach").length, attachesBefore + 1);
  assert.equal(g1.ops.filter(o => o.op === "detach").length, detachesBefore + 1);
  assert.equal(g1.isAttached(), false);

  // 6) Pre-attached external debugger is never detached on active or destroy.
  const g2 = makeGuest("visualization-aaaa000000000002", "init-fg-2", 102, 1002, { initiallyAttached: true });
  assert.deepEqual(await services.visualizations.setGuestLifecycle(owner.id, g2.viz.id, "frozen"), { ok: true, state: "frozen" });
  assert.equal(g2.ops.filter(o => o.op === "attach").length, 0);
  assert.deepEqual(await services.visualizations.setGuestLifecycle(owner.id, g2.viz.id, "active"), { ok: true, state: "active" });
  assert.equal(g2.isAttached(), true, "externally attached debugger must remain attached");
  assert.equal(g2.ops.filter(o => o.op === "detach").length, 0);
  g2.guest.emit("destroyed");
  assert.equal(g2.isAttached(), true);
});

test("sandbox-services handles setGuestLifecycle release/destroy/concurrency races, Electron 43 console-message objects, Electron 43 will-redirect event.isMainFrame, and blocked diagnostics", async () => {
  const { createSandboxServices } = require("../../sandbox-services");
  const byPartition = new Map();
  const session = {
    fromPartition(partition) {
      if (byPartition.has(partition)) return byPartition.get(partition);
      const listeners = new Map();
      const s = {
        partition,
        listeners,
        on(ev, fn) { listeners.set(ev, fn); },
        removeListener(ev, fn) { if (listeners.get(ev) === fn) listeners.delete(ev); },
        protocol: { handle() {}, unhandle() {} },
        webRequest: { onBeforeRequest() {} },
        setPermissionRequestHandler() {},
        setPermissionCheckHandler() {},
        clearStorageData: async () => {},
        clearCache: async () => {},
      };
      byPartition.set(partition, s);
      return s;
    },
  };
  const services = createSandboxServices({ session, ipcMain: { on() {} }, logger() {} });
  const owner = new EventEmitter();
  owner.id = 920;
  owner.isDestroyed = () => false;
  services.attachOwner(owner);

  const attachGuest = (sandboxId, initId, instanceId, guestId) => {
    const viz = services.visualizations.prepare(owner.id, {
      sandboxId, initId, scopeId: `scope-${initId}`, locale: "en-US",
    });
    const prefs = {};
    owner.emit("will-attach-webview", { preventDefault() { assert.fail("unexpected preventDefault"); } }, prefs, {
      src: viz.src, partition: viz.partition, instanceId,
    });
    let attached = false;
    let destroyed = false;
    const ops = [];
    const pendingCommands = [];
    const dbg = Object.assign(new EventEmitter(), {
      isAttached: () => attached,
      attach() { attached = true; ops.push("attach"); },
      detach() { attached = false; ops.push("detach"); this.emit("detach", {}, "target closed"); },
      sendCommand(method, params) {
        ops.push(`send:${method}:${params?.state}`);
        return new Promise((resolve, reject) => {
          pendingCommands.push({ method, params, resolve, reject });
        });
      },
    });
    let popupHandler = null;
    const guest = Object.assign(new EventEmitter(), {
      id: guestId,
      viewInstanceId: instanceId,
      session: prefs.session,
      getURL: () => viz.src,
      isDestroyed: () => destroyed,
      setWindowOpenHandler(fn) { popupHandler = fn; },
      debugger: dbg,
    });
    owner.emit("did-attach-webview", {}, guest);
    return {
      viz, guest, dbg, ops, pendingCommands, session: prefs.session,
      getPopupHandler: () => popupHandler,
      isAttached: () => attached,
      markDestroyed: () => { destroyed = true; guest.emit("destroyed"); },
    };
  };

  // 1) Release while frozen immediately detaches debugger.
  const g1 = attachGuest("visualization-bbbb000000000001", "init-r1", 201, 2001);
  const pFreeze1 = services.visualizations.setGuestLifecycle(owner.id, g1.viz.id, "frozen");
  g1.pendingCommands.shift().resolve({});
  assert.deepEqual(await pFreeze1, { ok: true, state: "frozen" });
  assert.equal(g1.isAttached(), true);
  services.visualizations.release(owner.id, g1.viz.id);
  assert.equal(g1.isAttached(), false, "release() on frozen surface must detach debugger immediately");

  // 2) Release mid-flight during setGuestLifecycle("frozen") returns guest_unavailable and does not leak attachment.
  const g2 = attachGuest("visualization-bbbb000000000002", "init-r2", 202, 2002);
  const pFreeze2 = services.visualizations.setGuestLifecycle(owner.id, g2.viz.id, "frozen");
  assert.equal(g2.isAttached(), true);
  services.visualizations.release(owner.id, g2.viz.id);
  g2.pendingCommands.shift().resolve({});
  assert.deepEqual(await pFreeze2, { ok: false, reason: "guest_unavailable", state: "frozen" });
  assert.equal(g2.isAttached(), false, "mid-flight release must not leave debugger attached");

  // 3) Out-of-order concurrent frozen -> active (active resolves first) must not re-freeze or leak debugger.
  const g3 = attachGuest("visualization-bbbb000000000003", "init-r3", 203, 2003);
  const pOldFreeze = services.visualizations.setGuestLifecycle(owner.id, g3.viz.id, "frozen");
  const pNewActive = services.visualizations.setGuestLifecycle(owner.id, g3.viz.id, "active");
  assert.equal(g3.pendingCommands.length, 2);
  g3.pendingCommands[1].resolve({});
  assert.deepEqual(await pNewActive, { ok: true, state: "active" });
  g3.pendingCommands[0].resolve({});
  assert.deepEqual(await pOldFreeze, { ok: true, state: "active" });
  assert.equal(g3.isAttached(), false, "stale freeze finishing after active must not retain debugger");

  // 4) Diagnostics: Electron 43 single-arg console-message object, legacy positional args ignored, popup-blocked, download-blocked, navigation-blocked, Electron 43 will-redirect event.isMainFrame.
  g3.guest.emit("console-message", { level: "warning", message: "modern-msg", lineNumber: 42, sourceId: "widget.js" });
  g3.guest.emit("console-message", { level: "error", message: "modern-err", lineNumber: 43, sourceId: "widget.js" });
  g3.guest.emit("console-message", { level: "info", message: "ignored-info", lineNumber: 44, sourceId: "widget.js" });
  g3.guest.emit("console-message", { level: "debug", message: "ignored-debug", lineNumber: 45, sourceId: "widget.js" });
  g3.guest.emit("console-message", {}, 2, "legacy-msg", 7, "legacy.js");
  assert.deepEqual(g3.getPopupHandler()({ url: "https://popup.example/" }), { action: "deny" });
  let dlPrevented = false, dlCancelled = false;
  g3.session.listeners.get("will-download")(
    { preventDefault() { dlPrevented = true; } },
    { getURL: () => "https://evil.example/file.zip", cancel() { dlCancelled = true; } },
    g3.guest,
  );
  assert.equal(dlPrevented, true);
  assert.equal(dlCancelled, true);
  let navPrevented = false;
  g3.guest.emit("will-navigate", { preventDefault() { navPrevented = true; } }, "https://evil.example/nav");
  assert.equal(navPrevented, true);
  let redirPrevented = false;
  g3.guest.emit("will-redirect", { url: "https://evil.example/redir", isMainFrame: true, preventDefault() { redirPrevented = true; } }, "https://evil.example/redir");
  assert.equal(redirPrevented, true);
  let subRedirPrevented = false;
  g3.guest.emit("will-redirect", { url: "file:///etc/passwd", isMainFrame: false, preventDefault() { subRedirPrevented = true; } }, "file:///etc/passwd", false, true);
  assert.equal(subRedirPrevented, true);
  let legacyMainIgnored = false;
  g3.guest.emit("will-redirect", { url: "https://sub.example/ok", preventDefault() { legacyMainIgnored = true; } }, "https://sub.example/ok", false, true);
  assert.equal(legacyMainIgnored, false, "legacy 4th-arg isMainFrame must not override Electron 43 event.isMainFrame");

  const diags = services.visualizations.getDiagnostics(owner.id, g3.viz.id);
  assert.ok(diags.some(d => d.type === "console" && d.level === "warning" && d.message === "modern-msg" && d.line === 42 && d.sourceId === "widget.js"));
  assert.ok(diags.some(d => d.type === "console" && d.level === "error" && d.message === "modern-err" && d.line === 43 && d.sourceId === "widget.js"));
  assert.equal(diags.some(d => d.message === "ignored-info" || d.message === "ignored-debug"), false);
  assert.equal(diags.some(d => d.message === "legacy-msg"), false);
  assert.ok(diags.some(d => d.type === "popup-blocked" && d.url === "https://popup.example/"));
  assert.ok(diags.some(d => d.type === "download-blocked" && d.url === "https://evil.example/file.zip"));
  assert.ok(diags.some(d => d.type === "navigation-blocked" && d.isMainFrame === true && d.url === "https://evil.example/nav"));
  assert.ok(diags.some(d => d.type === "redirect-blocked" && d.isMainFrame === true && d.url === "https://evil.example/redir"));
  assert.ok(diags.some(d => d.type === "redirect-blocked" && d.isMainFrame === false && d.url === "file:///etc/passwd"));
});

test("sandbox-services separates 50-message console warning/error cap from recordDiagnostic cap and logs console_limit_reached once per webview", () => {
  const { createSandboxServices } = require("../../sandbox-services");
  const byPartition = new Map();
  const logs = [];
  const session = {
    fromPartition(partition) {
      if (byPartition.has(partition)) return byPartition.get(partition);
      const listeners = new Map();
      const s = {
        partition,
        listeners,
        on(ev, fn) { listeners.set(ev, fn); },
        removeListener(ev, fn) { if (listeners.get(ev) === fn) listeners.delete(ev); },
        protocol: { handle() {}, unhandle() {} },
        webRequest: { onBeforeRequest() {} },
        setPermissionRequestHandler() {},
        setPermissionCheckHandler() {},
        clearStorageData: async () => {},
        clearCache: async () => {},
      };
      byPartition.set(partition, s);
      return s;
    },
  };
  const services = createSandboxServices({
    session,
    ipcMain: { on() {} },
    logger: msg => logs.push(msg),
  });
  const owner = new EventEmitter();
  owner.id = 930;
  owner.isDestroyed = () => false;
  services.attachOwner(owner);

  const viz = services.visualizations.prepare(owner.id, {
    sandboxId: "visualization-cccc000000000001",
    initId: "init-cap-1",
    scopeId: "scope-cap-1",
    locale: "en-US",
  });
  const prefs = {};
  owner.emit("will-attach-webview", { preventDefault() { assert.fail("unexpected preventDefault"); } }, prefs, {
    src: viz.src, partition: viz.partition, instanceId: 301,
  });
  let popupHandler = null;
  const guest = Object.assign(new EventEmitter(), {
    id: 3001,
    viewInstanceId: 301,
    session: prefs.session,
    getURL: () => viz.src,
    isDestroyed: () => false,
    setWindowOpenHandler(fn) { popupHandler = fn; },
  });
  owner.emit("did-attach-webview", {}, guest);

  // Record a non-console diagnostic before console spam.
  popupHandler({ url: "https://early-popup.example/" });

  // Info/debug messages must not consume the 50-message warning/error budget.
  for (let i = 0; i < 20; i += 1) {
    guest.emit("console-message", { level: "info", message: `info-${i}`, lineNumber: i, sourceId: "w.js" });
    guest.emit("console-message", { level: "debug", message: `debug-${i}`, lineNumber: i, sourceId: "w.js" });
  }

  // Emit 65 warning/error messages (message 0 is > 4096 chars to verify truncation).
  const longMessage = "x".repeat(5000);
  for (let i = 0; i < 65; i += 1) {
    guest.emit("console-message", {
      level: i % 2 === 0 ? "warning" : "error",
      message: i === 0 ? longMessage : `warn-${i}`,
      lineNumber: i + 1,
      sourceId: "widget.js",
    });
  }

  // Flood non-console diagnostics beyond MAX_DIAGNOSTIC_ENTRIES (50).
  for (let i = 0; i < 60; i += 1) {
    popupHandler({ url: `https://spam-popup-${i}.example/` });
  }

  const diags = services.visualizations.getDiagnostics(owner.id, viz.id);
  const consoleDiags = diags.filter(d => d.type === "console");
  const limitDiags = diags.filter(d => d.type === "console_limit_reached");
  const popupDiags = diags.filter(d => d.type === "popup-blocked");
  const limitLogs = logs.filter(line => line.includes("console_limit_reached"));

  // Console cap is strictly 50 (first 50 preserved, not evicted by 60 popup-blocked diagnostics).
  assert.equal(consoleDiags.length, 50);
  assert.equal(consoleDiags[0].message.length, 4096);
  assert.equal(consoleDiags[1].message, "warn-1");
  assert.equal(consoleDiags[49].message, "warn-49");
  // Non-console cap is strictly 50 (latest 50 preserved, not evicted by 65 console warnings).
  assert.equal(popupDiags.length, 50);
  assert.equal(popupDiags[0].url, "https://spam-popup-10.example/");
  assert.equal(popupDiags[49].url, "https://spam-popup-59.example/");
  // console_limit_reached emitted exactly once (at #51) in both logger and diagnostics.
  assert.equal(limitLogs.length, 1);
  assert.equal(limitDiags.length, 1);
  assert.equal(limitDiags[0].messageLimit, 50);
  assert.match(limitLogs[0], /"messageLimit":50/);

  // Console spam on a second surface does not evict an earlier single non-console diagnostic.
  const viz2 = services.visualizations.prepare(owner.id, {
    sandboxId: "visualization-cccc000000000002",
    initId: "init-cap-2",
    scopeId: "scope-cap-2",
    locale: "en-US",
  });
  const prefs2 = {};
  owner.emit("will-attach-webview", { preventDefault() { assert.fail("unexpected preventDefault"); } }, prefs2, {
    src: viz2.src, partition: viz2.partition, instanceId: 302,
  });
  let popupHandler2 = null;
  const guest2 = Object.assign(new EventEmitter(), {
    id: 3002,
    viewInstanceId: 302,
    session: prefs2.session,
    getURL: () => viz2.src,
    isDestroyed: () => false,
    setWindowOpenHandler(fn) { popupHandler2 = fn; },
  });
  owner.emit("did-attach-webview", {}, guest2);
  popupHandler2({ url: "https://keep-me.example/" });
  for (let i = 0; i < 70; i += 1) {
    guest2.emit("console-message", { level: "error", message: `spam-${i}`, lineNumber: i, sourceId: "spam.js" });
  }
  const diags2 = services.visualizations.getDiagnostics(owner.id, viz2.id);
  assert.ok(diags2.some(d => d.type === "popup-blocked" && d.url === "https://keep-me.example/"));
  assert.equal(diags2.filter(d => d.type === "console").length, 50);
  assert.equal(diags2.filter(d => d.type === "console_limit_reached").length, 1);
  assert.equal(logs.filter(line => line.includes("console_limit_reached")).length, 2);
});

test("visualization local-network permission is strictly opt-in for local-network-visualization-* matching surface.origin", () => {
  const { createSandboxServices } = require("../../sandbox-services");
  const sessions = new Map();
  const session = {
    fromPartition(partition) {
      if (sessions.has(partition)) return sessions.get(partition);
      const s = {
        partition,
        checkHandler: null,
        requestHandler: null,
        on() {},
        removeListener() {},
        protocol: { handle() {}, unhandle() {} },
        webRequest: { onBeforeRequest() {} },
        setPermissionCheckHandler(fn) { s.checkHandler = fn; },
        setPermissionRequestHandler(fn) { s.requestHandler = fn; },
        clearStorageData: async () => {},
        clearCache: async () => {},
      };
      sessions.set(partition, s);
      return s;
    },
  };
  const services = createSandboxServices({ session, ipcMain: { on() {} }, logger() {} });
  const owner = new EventEmitter();
  owner.id = 940;
  owner.isDestroyed = () => false;
  services.attachOwner(owner);

  const attachViz = (sandboxId, initId, instanceId, guestId, extra = {}) => {
    const viz = services.visualizations.prepare(owner.id, {
      sandboxId,
      initId,
      scopeId: `scope-${initId}`,
      locale: "en-US",
      ...extra,
    });
    const prefs = {};
    owner.emit("will-attach-webview", { preventDefault() { assert.fail("unexpected preventDefault"); } }, prefs, {
      src: viz.src, partition: viz.partition, instanceId,
    });
    const guest = Object.assign(new EventEmitter(), {
      id: guestId,
      viewInstanceId: instanceId,
      session: prefs.session,
      getURL: () => viz.src,
      isDestroyed: () => false,
      setWindowOpenHandler() {},
    });
    owner.emit("did-attach-webview", {}, guest);
    const req = (contents, permission, requestingUrl) => {
      let result = null;
      prefs.session.requestHandler(contents, permission, allowed => { result = allowed; }, { requestingUrl });
      return result;
    };
    const chk = (contents, permission, origin) => prefs.session.checkHandler(contents, permission, origin);
    return { viz, guest, session: prefs.session, req, chk };
  };

  const ordinary = attachViz("visualization-dddd000000000001", "init-perm-ord", 401, 4001);
  const localNet = attachViz("local-network-visualization-dddd000000000002", "init-perm-ln", 402, 4002);
  const localNetOffline = attachViz("local-network-visualization-dddd000000000003", "init-perm-off", 403, 4003, { disableNetwork: true });

  // Ordinary visualization remains strictly default-deny even for local-network.
  assert.equal(ordinary.chk(ordinary.guest, "local-network", ordinary.viz.origin), false);
  assert.equal(ordinary.req(ordinary.guest, "local-network", ordinary.viz.src), false);
  assert.equal(ordinary.chk(ordinary.guest, "loopback-network", ordinary.viz.origin), false);

  // Opt-in local-network-visualization-* grants ONLY "local-network" on exact surface.origin.
  assert.equal(localNet.chk(localNet.guest, "local-network", localNet.viz.origin), true);
  assert.equal(localNet.req(localNet.guest, "local-network", localNet.viz.src), true);
  assert.equal(localNet.req(localNet.guest, "local-network", `${localNet.viz.origin}/subpath`), true);

  // All other permissions remain denied on local-network-visualization-*.
  for (const deniedPerm of ["loopback-network", "media", "geolocation", "notifications", "clipboard-sanitized-write", "mediaKeySystem"]) {
    assert.equal(localNet.chk(localNet.guest, deniedPerm, localNet.viz.origin), false, `check ${deniedPerm}`);
    assert.equal(localNet.req(localNet.guest, deniedPerm, localNet.viz.src), false, `request ${deniedPerm}`);
  }

  // Mismatched origins, wrong schemes, ports, userinfo, null/unbound guests are denied.
  for (const badOrigin of [
    ordinary.viz.origin,
    "https://evil.example",
    "http://127.0.0.1:8080",
    `${localNet.viz.origin}:443`,
    localNet.viz.origin.replace("://", "://user@"),
    "",
  ]) {
    assert.equal(localNet.chk(localNet.guest, "local-network", badOrigin), false, `check badOrigin ${badOrigin}`);
    assert.equal(localNet.req(localNet.guest, "local-network", badOrigin), false, `request badOrigin ${badOrigin}`);
  }
  assert.equal(localNet.chk(null, "local-network", localNet.viz.origin), false);
  assert.equal(localNet.chk({ id: 99999 }, "local-network", localNet.viz.origin), false);
  assert.equal(localNet.req(ordinary.guest, "local-network", localNet.viz.src), false);

  // Offline (disableNetwork: true) local-network-visualization-* denies local-network permission.
  assert.equal(localNetOffline.chk(localNetOffline.guest, "local-network", localNetOffline.viz.origin), false);
  assert.equal(localNetOffline.req(localNetOffline.guest, "local-network", localNetOffline.viz.src), false);
});

test("visualization onBeforeRequest and subframe navigation allow private LAN only for opt-in local-network-visualization-* while keeping loopback and standard sandboxes default-deny", () => {
  const { createSandboxServices } = require("../../sandbox-services");
  const sessions = new Map();
  const session = {
    fromPartition(partition) {
      if (sessions.has(partition)) return sessions.get(partition);
      const s = {
        partition,
        beforeRequest: null,
        on() {},
        removeListener() {},
        protocol: { handle() {}, unhandle() {} },
        webRequest: { onBeforeRequest(fn) { s.beforeRequest = fn; } },
        setPermissionCheckHandler() {},
        setPermissionRequestHandler() {},
        clearStorageData: async () => {},
        clearCache: async () => {},
      };
      sessions.set(partition, s);
      return s;
    },
  };
  const services = createSandboxServices({
    session,
    ipcMain: { on() {} },
    logger() {},
    getManagedBlockedHosts: () => new Set(["blocked.local", "192.168.1.99"]),
  });
  const owner = new EventEmitter();
  owner.id = 941;
  owner.isDestroyed = () => false;
  services.attachOwner(owner);

  const attachViz = (sandboxId, initId, instanceId, guestId, extra = {}) => {
    const viz = services.visualizations.prepare(owner.id, {
      sandboxId,
      initId,
      scopeId: `scope-${initId}`,
      locale: "en-US",
      ...extra,
    });
    const prefs = {};
    owner.emit("will-attach-webview", { preventDefault() { assert.fail("unexpected preventDefault"); } }, prefs, {
      src: viz.src, partition: viz.partition, instanceId,
    });
    const guest = Object.assign(new EventEmitter(), {
      id: guestId,
      viewInstanceId: instanceId,
      session: prefs.session,
      getURL: () => viz.src,
      isDestroyed: () => false,
      setWindowOpenHandler() {},
    });
    owner.emit("did-attach-webview", {}, guest);
    const checkReq = (url, resourceType = "xhr", webContentsId = guest.id) => {
      let result = null;
      prefs.session.beforeRequest({ url, resourceType, webContentsId }, res => { result = res; });
      return result;
    };
    const isSubframeBlocked = (eventName, url) => {
      let prevented = false;
      guest.emit(eventName, { isMainFrame: false, url, preventDefault() { prevented = true; } }, url);
      return prevented;
    };
    return { viz, guest, session: prefs.session, checkReq, isSubframeBlocked };
  };

  const ordinary = attachViz("visualization-eeee000000000001", "init-lan-ord", 501, 5001);
  const localNet = attachViz("local-network-visualization-eeee000000000002", "init-lan-ok", 502, 5002);
  const localNetOffline = attachViz("local-network-visualization-eeee000000000003", "init-lan-off", 503, 5003, { disableNetwork: true });
  const localNetRestricted = attachViz("local-network-visualization-eeee000000000004", "init-lan-allowlist", 504, 5004, {
    allowedDomains: ["https://allowed.example", "http://192.168.1.50"],
  });

  // Standard visualization-* remains strictly default-deny for both private LAN and loopback.
  for (const url of [
    "http://192.168.1.50/api",
    "ws://192.168.1.50/ws",
    "http://printer.local/status",
    "http://127.0.0.1:8000/api",
    "http://[fe80::1]/api",
    "http://[::1]:8000/api",
    "http://[::ffff:127.0.0.1]:8000/api",
  ]) {
    assert.deepEqual(ordinary.checkReq(url), { cancel: true }, `ordinary must block ${url}`);
  }
  assert.equal(ordinary.isSubframeBlocked("will-frame-navigate", "http://192.168.1.50/embed"), true);
  assert.equal(ordinary.isSubframeBlocked("will-redirect", "http://192.168.1.50/redir"), true);

  // Opt-in local-network-visualization-* allows private LAN hosts only (still blocking loopback, metadata, reserved, and managed-blocked hosts).
  assert.deepEqual(localNet.checkReq("http://192.168.1.50/api"), { cancel: false });
  assert.deepEqual(localNet.checkReq("http://192.168.1.10/api"), { cancel: false });
  assert.deepEqual(localNet.checkReq("http://10.0.0.5/api"), { cancel: false });
  assert.deepEqual(localNet.checkReq("http://100.64.0.5/api"), { cancel: false });
  assert.deepEqual(localNet.checkReq("http://172.16.0.12/api"), { cancel: false });
  assert.deepEqual(localNet.checkReq("http://[fc00::1]/api"), { cancel: false });
  assert.deepEqual(localNet.checkReq("http://[fd00::1]/api"), { cancel: false });
  assert.deepEqual(localNet.checkReq("http://[fe80::1]/api"), { cancel: false });
  assert.deepEqual(localNet.checkReq("http://[::ffff:192.168.1.10]/api"), { cancel: false });
  assert.deepEqual(localNet.checkReq("http://[::ffff:10.0.0.5]/api"), { cancel: false });
  assert.deepEqual(localNet.checkReq("http://[::ffff:100.64.0.5]/api"), { cancel: false });
  assert.deepEqual(localNet.checkReq("http://[::ffff:172.16.0.12]/api"), { cancel: false });
  assert.deepEqual(localNet.checkReq("http://192.0.1.1/api"), { cancel: false });
  assert.deepEqual(localNet.checkReq("http://[ff0::1]/api"), { cancel: false });
  assert.deepEqual(localNet.checkReq("http://[2001:db80::1]/api"), { cancel: false });
  assert.deepEqual(localNet.checkReq("ws://192.168.1.50/ws", "webSocket"), { cancel: false });
  assert.deepEqual(localNet.checkReq("http://printer.local/status"), { cancel: false });
  assert.equal(localNet.isSubframeBlocked("will-frame-navigate", "http://192.168.1.50/embed"), false);
  assert.equal(localNet.isSubframeBlocked("will-frame-navigate", "http://192.168.1.10/embed"), false);
  assert.equal(localNet.isSubframeBlocked("will-frame-navigate", "http://10.0.0.5/embed"), false);
  assert.equal(localNet.isSubframeBlocked("will-redirect", "http://192.168.1.50/redir"), false);

  for (const blockedUrl of [
    "http://127.0.0.1:8000/api",
    "http://0.0.0.0:8000/api",
    "http://[::1]:8000/api",
    "http://[::ffff:127.0.0.1]:8000/api",
    "http://localhost:3000/api",
    "http://169.254.169.254/latest/meta-data",
    "http://[::ffff:169.254.169.254]/latest/meta-data",
    "http://192.0.0.1/api",
    "http://192.0.2.1/api",
    "http://198.18.0.1/api",
    "http://198.19.0.1/api",
    "http://198.51.100.1/api",
    "http://203.0.113.1/api",
    "http://224.0.0.1/api",
    "http://[::ffff:192.0.0.1]/api",
    "http://[::ffff:192.0.2.1]/api",
    "http://[::ffff:198.18.0.1]/api",
    "http://[::ffff:198.19.0.1]/api",
    "http://[::ffff:198.51.100.1]/api",
    "http://[::ffff:203.0.113.1]/api",
    "http://[::ffff:224.0.0.1]/api",
    "http://[0:0:0:0:0:ffff:198.18.0.1]/api",
    "http://[ff00::1]/api",
    "http://[ff02::1]/api",
    "http://[2001:db8::]/api",
    "http://[2001:db8::1]/api",
    "http://blocked.local/api",
    "http://192.168.1.99/admin",
  ]) {
    assert.deepEqual(localNet.checkReq(blockedUrl), { cancel: true }, `localNet must still block ${blockedUrl}`);
  }
  assert.equal(localNet.isSubframeBlocked("will-frame-navigate", "http://127.0.0.1:8000/embed"), true);
  assert.equal(localNet.isSubframeBlocked("will-redirect", "http://127.0.0.1:8000/redir"), true);
  assert.equal(localNet.isSubframeBlocked("will-frame-navigate", "http://169.254.169.254/latest/meta-data"), true);
  assert.equal(localNet.isSubframeBlocked("will-redirect", "http://[::ffff:169.254.169.254]/latest/meta-data"), true);
  assert.equal(localNet.isSubframeBlocked("will-frame-navigate", "http://192.0.0.1/embed"), true);
  assert.equal(localNet.isSubframeBlocked("will-frame-navigate", "http://198.18.0.1/embed"), true);
  assert.equal(localNet.isSubframeBlocked("will-frame-navigate", "http://[::ffff:198.18.0.1]/embed"), true);
  assert.equal(localNet.isSubframeBlocked("will-frame-navigate", "http://203.0.113.1/embed"), true);
  assert.equal(localNet.isSubframeBlocked("will-frame-navigate", "http://224.0.0.1/embed"), true);
  assert.equal(localNet.isSubframeBlocked("will-frame-navigate", "http://[ff02::1]/embed"), true);
  assert.equal(localNet.isSubframeBlocked("will-frame-navigate", "http://[2001:db8::1]/embed"), true);
  assert.equal(localNet.isSubframeBlocked("will-frame-navigate", "http://blocked.local/embed"), true);

  // Unbound guest webContentsId on a local-network-visualization-* partition is denied.
  assert.deepEqual(localNet.checkReq("http://192.168.1.50/api", "xhr", 99999), { cancel: true });

  // Offline mode (disableNetwork: true) denies private LAN even for local-network-visualization-*.
  assert.deepEqual(localNetOffline.checkReq("http://192.168.1.50/api"), { cancel: true });
  assert.equal(localNetOffline.isSubframeBlocked("will-frame-navigate", "http://192.168.1.50/embed"), true);

  // Explicit allowedOrigins still filters private LAN hosts on local-network-visualization-*.
  assert.deepEqual(localNetRestricted.checkReq("http://192.168.1.50/api"), { cancel: false });
  assert.deepEqual(localNetRestricted.checkReq("http://192.168.1.51/api"), { cancel: true });
  assert.equal(localNetRestricted.isSubframeBlocked("will-frame-navigate", "http://192.168.1.50/embed"), false);
  assert.equal(localNetRestricted.isSubframeBlocked("will-frame-navigate", "http://192.168.1.51/embed"), true);
});

test("widget-runtime buildDocumentCsp allows private LAN connectDomains strictly opt-in while keeping loopback, metadata, non-connect directives, and standard sandboxes blocked", async t => {
  const { JSDOM } = require("jsdom");
  const widgetRuntime = require("../../visualization-sandbox/widget-runtime");

  const privateLanDomains = [
    "http://10.0.0.8:8080",
    "http://100.64.0.5:8080",
    "http://172.16.0.12:3000",
    "http://192.168.1.50:8080",
    "ws://192.168.1.50:8081",
    "http://printer.local:631",
    "http://api.internal:9000",
    "http://nas.lan:5000",
    "http://router.home.arpa",
    "http://[fc00::1]:8080",
    "http://[fd00::1]:8080",
    "http://[fe80::1]:8080",
    "http://[::ffff:10.0.0.5]:3000",
    "http://[::ffff:100.64.0.5]:3000",
    "http://[::ffff:172.16.0.12]:3000",
    "http://[::ffff:192.168.1.5]:3000",
  ];
  const allowedPublicLookalikes = [
    "https://api.example.com",
    "https://fcc.example.com",
    "https://fd.example.com",
    "https://feed.example.com",
    "http://192.0.1.1",
    "http://[ff0::1]",
    "http://[2001:db80::1]",
  ];
  const alwaysBlockedDomains = [
    "http://127.0.0.1:8080",
    "http://0.0.0.0:8080",
    "http://localhost:3000",
    "http://localhost.:3000",
    "http://foo.localhost:3000",
    "http://localhost.localdomain:3000",
    "http://[::1]:8080",
    "http://[::]:8080",
    "http://[::ffff:127.0.0.1]:8080",
    "http://[::ffff:7f00:1]:8080",
    "http://[::ffff:169.254.169.254]",
    "http://[::ffff:192.0.0.1]",
    "http://[::ffff:192.0.2.1]",
    "http://[::ffff:198.18.0.1]",
    "http://[::ffff:198.19.0.1]",
    "http://[::ffff:c612:1]",
    "http://[0:0:0:0:0:ffff:198.18.0.1]",
    "http://[::ffff:198.51.100.1]",
    "http://[::ffff:203.0.113.1]",
    "http://[::ffff:224.0.0.1]",
    "http://169.254.169.254/latest/meta-data",
    "http://192.0.0.1",
    "http://192.0.2.1",
    "http://198.18.0.1",
    "http://198.19.0.1",
    "http://198.51.100.1",
    "http://203.0.113.1",
    "http://224.0.0.1",
    "http://239.255.255.250",
    "http://255.255.255.255",
    "http://[ff00::1]",
    "http://[ff02::1]",
    "http://[ff0e::1]",
    "http://[2001:db8::]",
    "http://[2001:db8::1]",
    "http://[2001:0db8::1]",
  ];

  // 1) Default-deny when allowPrivateNetwork is omitted or false.
  for (const opts of [undefined, {}, { allowPrivateNetwork: false }]) {
    const csp = widgetRuntime.buildDocumentCsp({
      connectDomains: [...privateLanDomains, ...alwaysBlockedDomains, ...allowedPublicLookalikes],
      includeDefaultDomains: false,
    }, opts);
    assert.equal(csp.includes(`connect-src blob: data: ${allowedPublicLookalikes.join(" ")}`), true, "default CSP must keep public lookalikes");
    for (const host of privateLanDomains) {
      assert.equal(csp.includes(host), false, `default CSP must strip private LAN ${host}`);
    }
    for (const host of alwaysBlockedDomains) {
      assert.equal(csp.includes(host), false, `default CSP must strip blocked ${host}`);
    }
  }

  // 2) Opt-in allowPrivateNetwork: true allows private LAN in connectDomains ONLY.
  const optInCsp = widgetRuntime.buildDocumentCsp({
    resourceDomains: ["http://192.168.1.50:8080", "https://cdn.example.com"],
    frameDomains: ["http://192.168.1.50:8080", "https://embed.example.com"],
    baseUriDomains: ["http://192.168.1.50:8080"],
    connectDomains: [...privateLanDomains, ...alwaysBlockedDomains, ...allowedPublicLookalikes],
    includeDefaultDomains: false,
  }, { allowPrivateNetwork: true });

  const directives = Object.fromEntries(optInCsp.split("; ").map(part => {
    const idx = part.indexOf(" ");
    return [part.slice(0, idx), part.slice(idx + 1)];
  }));
  for (const host of privateLanDomains) {
    assert.equal(directives["connect-src"].includes(host), true, `opt-in connect-src must allow ${host}`);
    assert.equal(directives["script-src"].includes(host), false, `opt-in script-src must still block ${host}`);
    assert.equal(directives["frame-src"].includes(host), false, `opt-in frame-src must still block ${host}`);
    assert.equal(directives["base-uri"].includes(host), false, `opt-in base-uri must still block ${host}`);
  }
  for (const host of alwaysBlockedDomains) {
    assert.equal(directives["connect-src"].includes(host), false, `opt-in connect-src must still block ${host}`);
  }
  for (const host of allowedPublicLookalikes) {
    assert.equal(directives["connect-src"].includes(host), true, `opt-in connect-src must allow public lookalike ${host}`);
  }
  assert.equal(directives["script-src"].includes("https://cdn.example.com"), true);
  assert.equal(directives["frame-src"].includes("https://embed.example.com"), true);

  // 3) Offline mode overrides allowPrivateNetwork: true.
  const offlineOptIn = widgetRuntime.buildDocumentCsp({
    connectDomains: ["http://192.168.1.50:8080", "https://api.example.com"],
    includeDefaultDomains: false,
  }, { disableNetwork: true, allowPrivateNetwork: true });
  assert.equal(offlineOptIn.includes("192.168.1.50"), false);
  assert.equal(offlineOptIn.includes("api.example.com"), false);

  // 4) runtime.run() fails closed unless BOTH payload.allowPrivateNetwork === true AND location.hash matches local-network-visualization-<16hex>.
  const runAndReadConnectSrc = (hash, payloadExtras = {}) => {
    const dom = new JSDOM("<!doctype html><html><body></body></html>", {
      url: `https://viz-lan-check.test/${hash}`,
    });
    const hostMessages = new EventTarget();
    const rt = widgetRuntime.create({
      document: dom.window.document,
      DOMParser: dom.window.DOMParser,
      location: dom.window.location,
      crypto: { randomUUID: () => "run-lan-1" },
      addEventListener: hostMessages.addEventListener.bind(hostMessages),
      removeEventListener: hostMessages.removeEventListener.bind(hostMessages),
    }, async () => undefined);
    t.after(() => { rt.dispose(); dom.window.close(); });
    rt.run({
      html: "<section>LAN</section>",
      widgetId: "w-lan",
      csp: { connectDomains: ["http://192.168.1.50:8080", "http://127.0.0.1:8080"], includeDefaultDomains: false },
      ...payloadExtras,
    });
    const frame = dom.window.document.querySelector("iframe");
    const authored = new dom.window.DOMParser().parseFromString(frame.srcdoc, "text/html");
    return authored.querySelector('meta[http-equiv="Content-Security-Policy"]').content;
  };

  const standardCsp = runAndReadConnectSrc("#initId=i1&sandboxId=visualization-0123456789abcdef", { allowPrivateNetwork: true });
  assert.equal(standardCsp.includes("192.168.1.50"), false, "standard visualization-* must deny private LAN even if payload requests it");

  const missingHashCsp = runAndReadConnectSrc("", { allowPrivateNetwork: true });
  assert.equal(missingHashCsp.includes("192.168.1.50"), false, "missing sandboxId hash must deny private LAN");

  const localNoOptInCsp = runAndReadConnectSrc("#initId=i2&sandboxId=local-network-visualization-0123456789abcdef");
  assert.equal(localNoOptInCsp.includes("192.168.1.50"), false, "local-network-visualization-* must deny private LAN without explicit payload.allowPrivateNetwork");

  const localOptInCsp = runAndReadConnectSrc("#initId=i3&sandboxId=local-network-visualization-0123456789abcdef", { allowPrivateNetwork: true });
  assert.equal(localOptInCsp.includes("http://192.168.1.50:8080"), true, "local-network-visualization-* with explicit opt-in allows private LAN");
  assert.equal(localOptInCsp.includes("127.0.0.1"), false, "local-network-visualization-* with explicit opt-in still blocks loopback");
});

test("3-way IPv4/IPv6 parity matrix aligns sandbox-services, widget-runtime, and embedded-browser-manager", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const {
    createSandboxServices,
    isLoopbackHost: sandboxIsLoopbackHost,
    isAlwaysBlockedNonLoopbackHost: sandboxIsAlwaysBlockedNonLoopbackHost,
    isAlwaysBlockedHost: sandboxIsAlwaysBlockedHost,
    isPrivateNetworkHost: sandboxIsPrivateNetworkHost,
  } = require("../../sandbox-services");
  const widgetRuntime = require("../../visualization-sandbox/widget-runtime");

  // Load embedded-browser-manager with mocked electron (matching browser-page-ownership-and-permissions.test.js).
  const browserMod = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "embedded-browser-manager.js"), "utf8"), {
    module: browserMod,
    exports: browserMod.exports,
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
          WebContentsView: class {},
          app: { getPath: () => "", getLocale: () => "en-US" },
          dialog: {},
          Menu: { getApplicationMenu: () => null },
          shell: { openPath: async v => v, showItemInFolder() {} },
          session: { fromPartition: () => ({}) },
        };
      }
      return requireDesktop(name);
    },
  });
  const browser = browserMod.exports;
  browser.init({ isOwnedPreviewUrl: () => false, assessBrowserNavigationPolicy: null });

  // Prepare ordinary visualization-* and opt-in local-network-visualization-* sessions.
  const byPartition = new Map();
  const mockSession = {
    fromPartition(partition) {
      if (byPartition.has(partition)) return byPartition.get(partition);
      const s = {
        partition,
        beforeRequest: null,
        on() {},
        protocol: { handle() {} },
        webRequest: {
          onBeforeRequest(fn) { s.beforeRequest = fn; },
        },
        setPermissionRequestHandler() {},
        setPermissionCheckHandler() {},
        async clearData() {},
      };
      byPartition.set(partition, s);
      return s;
    },
  };
  const services = createSandboxServices({
    session: mockSession,
    ipcMain: { on() {} },
    logger() {},
  });
  const owner = Object.assign(new EventEmitter(), { id: 91, mainFrame: {}, isDestroyed: () => false, send() {} });
  services.attachOwner(owner);
  const attachViz = (sandboxId, initId, instanceId, guestId) => {
    const viz = services.visualizations.prepare(owner.id, {
      sandboxId,
      initId,
      scopeId: `scope-${initId}`,
      locale: "en-US",
    });
    const prefs = {};
    owner.emit("will-attach-webview", { preventDefault() { assert.fail("unexpected preventDefault"); } }, prefs, {
      src: viz.src,
      partition: viz.partition,
      instanceId,
    });
    const guest = Object.assign(new EventEmitter(), {
      id: guestId,
      viewInstanceId: instanceId,
      session: prefs.session,
      getURL: () => viz.src,
      isDestroyed: () => false,
      setWindowOpenHandler() {},
    });
    owner.emit("did-attach-webview", {}, guest);
    return (url) => {
      let result = null;
      prefs.session.beforeRequest({ url, resourceType: "xhr", webContentsId: guest.id }, res => { result = res; });
      return result.cancel === true;
    };
  };
  const sandboxOrdinaryBlocked = attachViz("visualization-ffff000000000001", "parity-ord", 601, 6001);
  const sandboxLocalNetBlocked = attachViz("local-network-visualization-ffff000000000002", "parity-lan", 602, 6002);

  // Categories: "public" | "private" | "alwaysBlockedNonLoopback" | "loopback"
  const matrix = [
    // Public IPs & narrowed RFC boundaries (previously over-blocked by embedded-browser-manager)
    { url: "https://api.example.com", rawHost: "api.example.com", category: "public" },
    { url: "https://fcc.example.com", rawHost: "fcc.example.com", category: "public" },
    { url: "https://fd.example.com", rawHost: "fd.example.com", category: "public" },
    { url: "https://feed.example.com", rawHost: "feed.example.com", category: "public" },
    { url: "https://ff.example.com", rawHost: "ff.example.com", category: "public" },
    { url: "http://192.0.1.1", rawHost: "192.0.1.1", category: "public" },
    { url: "http://198.51.1.1", rawHost: "198.51.1.1", category: "public" },
    { url: "http://203.0.1.1", rawHost: "203.0.1.1", category: "public" },
    { url: "http://100.63.255.255", rawHost: "100.63.255.255", category: "public" },
    { url: "http://100.128.0.1", rawHost: "100.128.0.1", category: "public" },
    { url: "http://172.15.255.255", rawHost: "172.15.255.255", category: "public" },
    { url: "http://172.32.0.1", rawHost: "172.32.0.1", category: "public" },
    { url: "http://169.255.0.1", rawHost: "169.255.0.1", category: "public" },
    { url: "http://223.255.255.255", rawHost: "223.255.255.255", category: "public" },
    { url: "http://[ff0::1]", rawHost: "ff0::1", category: "public" },
    { url: "http://[fc0::1]", rawHost: "fc0::1", category: "public" },
    { url: "http://[fd0::1]", rawHost: "fd0::1", category: "public" },
    { url: "http://[fe8::1]", rawHost: "fe8::1", category: "public" },
    { url: "http://[fec0::1]", rawHost: "fec0::1", category: "public" },
    { url: "http://[2001:db80::1]", rawHost: "2001:db80::1", category: "public" },
    { url: "http://[::ffff:93.184.216.34]", rawHost: "::ffff:93.184.216.34", category: "public" },
    { url: "http://[::ffff:5db8:d822]", rawHost: "::ffff:5db8:d822", category: "public" },
    { url: "http://[0:0:0:0:0:ffff:93.184.216.34]", rawHost: "0:0:0:0:0:ffff:93.184.216.34", category: "public" },
    { url: "http://[::ffff:192.0.1.1]", rawHost: "::ffff:192.0.1.1", category: "public" },
    { url: "http://[::ffff:198.51.1.1]", rawHost: "::ffff:198.51.1.1", category: "public" },
    { url: "http://[::ffff:203.0.1.1]", rawHost: "::ffff:203.0.1.1", category: "public" },
    { url: "http://[0000:0000:0000:0000:0000:ffff:93.184.216.34]", rawHost: "0000:0000:0000:0000:0000:ffff:93.184.216.34", category: "public" },
    { url: "http://[0000:0000:0000:0000:0000:FFFF:5db8:d822]", rawHost: "0000:0000:0000:0000:0000:FFFF:5db8:d822", category: "public" },
    { url: "http://[0::ffff:93.184.216.34]", rawHost: "0::ffff:93.184.216.34", category: "public" },
    { url: "http://[::0:ffff:5db8:d822]", rawHost: "::0:ffff:5db8:d822", category: "public" },
    { url: "http://[1::ffff:10.0.0.1]", rawHost: "1::ffff:10.0.0.1", category: "public" },
    { url: "http://[64:ff9b::1]", rawHost: "64:ff9b::1", category: "public" },
    { url: "http://[64:ff9b:2::1]", rawHost: "64:ff9b:2::1", category: "public" },
    { url: "http://[::1:0:0:0]", rawHost: "::1:0:0:0", category: "public" },
    { url: "http://[0:0:0:0:0:1::]", rawHost: "0:0:0:0:0:1::", category: "public" },
    // Malformed IPv4 octets (must not coerce via Number() into valid IPv4 addresses)
    { url: "http://127.0.0.+1", rawHost: "127.0.0.+1", category: "public" },
    { url: "http://192.168.1.+1", rawHost: "192.168.1.+1", category: "public" },
    { url: "http://198.18.0.+1", rawHost: "198.18.0.+1", category: "public" },

    // Loopback (always blocked)
    { url: "http://localhost:3000", rawHost: "localhost", category: "loopback" },
    { url: "http://localhost.:3000", rawHost: "localhost.", category: "loopback" },
    { url: "http://sub.localhost:3000", rawHost: "sub.localhost", category: "loopback" },
    { url: "http://localhost.localdomain", rawHost: "localhost.localdomain", category: "loopback" },
    { url: "http://127.0.0.1", rawHost: "127.0.0.1", category: "loopback" },
    { url: "http://127.255.255.254", rawHost: "127.255.255.254", category: "loopback" },
    { url: "http://0.0.0.0", rawHost: "0.0.0.0", category: "loopback" },
    { url: "http://0.1.2.3", rawHost: "0.1.2.3", category: "loopback" },
    { url: "http://[::1]", rawHost: "::1", category: "loopback" },
    { url: "http://[::]", rawHost: "::", category: "loopback" },
    { url: "http://[0:0:0:0:0:0:0:0]", rawHost: "0:0:0:0:0:0:0:0", category: "loopback" },
    { url: "http://[0:0:0:0:0:0:0:1]", rawHost: "0:0:0:0:0:0:0:1", category: "loopback" },
    { url: "http://[0::0]", rawHost: "0::0", category: "loopback" },
    { url: "http://[0::1]", rawHost: "0::1", category: "loopback" },
    { url: "http://[::ffff:127.0.0.1]", rawHost: "::ffff:127.0.0.1", category: "loopback" },
    { url: "http://[::ffff:7f00:1]", rawHost: "::ffff:7f00:1", category: "loopback" },
    { url: "http://[0:0:0:0:0:ffff:127.0.0.1]", rawHost: "0:0:0:0:0:ffff:127.0.0.1", category: "loopback" },
    { url: "http://[0000:0000:0000:0000:0000:ffff:127.0.0.1]", rawHost: "0000:0000:0000:0000:0000:ffff:127.0.0.1", category: "loopback" },
    { url: "http://[00:0:000:0000:0:FFFF:7f00:0001]", rawHost: "00:0:000:0000:0:FFFF:7f00:0001", category: "loopback" },
    { url: "http://[::ffff:0.0.0.0]", rawHost: "::ffff:0.0.0.0", category: "loopback" },
    { url: "http://[0:0:0:0:0:ffff:0.0.0.0]", rawHost: "0:0:0:0:0:ffff:0.0.0.0", category: "loopback" },
    { url: "http://[0000:0000:0000:0000:0000:ffff:0.0.0.0]", rawHost: "0000:0000:0000:0000:0000:ffff:0.0.0.0", category: "loopback" },
    { url: "http://[::0:ffff:127.0.0.1]", rawHost: "::0:ffff:127.0.0.1", category: "loopback" },
    { url: "http://[0::ffff:127.0.0.1]", rawHost: "0::ffff:127.0.0.1", category: "loopback" },
    { url: "http://[0:0:0::ffff:7f00:1]", rawHost: "0:0:0::ffff:7f00:1", category: "loopback" },
    { url: "http://[0::0:ffff:0.0.0.0]", rawHost: "0::0:ffff:0.0.0.0", category: "loopback" },
    { url: "http://[0:0:0:0::ffff:7f00:0001]", rawHost: "0:0:0:0::ffff:7f00:0001", category: "loopback" },
    { url: "http://[0:0:0:0:0:ffff::]", rawHost: "0:0:0:0:0:ffff::", category: "loopback" },
    { url: "http://[0:0:0:0:0:ffff::0]", rawHost: "0:0:0:0:0:ffff::0", category: "loopback" },
    { url: "http://[0:0:0:0:0:ffff::1]", rawHost: "0:0:0:0:0:ffff::1", category: "loopback" },
    { url: "http://[0:0:0:0:0:ffff::7f00]", rawHost: "0:0:0:0:0:ffff::7f00", category: "loopback" },
    { url: "http://[0:0:0:0:0:ffff:7f00::]", rawHost: "0:0:0:0:0:ffff:7f00::", category: "loopback" },
    { url: "http://[0:0:0:0:0:ffff:0::]", rawHost: "0:0:0:0:0:ffff:0::", category: "loopback" },
    { url: "http://[0000:0000:0000:0000:0000:ffff::a9fe]", rawHost: "0000:0000:0000:0000:0000:ffff::a9fe", category: "loopback" },
    { url: "http://[0000:0000:0000:0000:0000:FFFF::c612]", rawHost: "0000:0000:0000:0000:0000:FFFF::c612", category: "loopback" },

    // Always-blocked non-loopback (metadata, documentation, benchmark, multicast, reserved)
    { url: "http://169.254.169.254", rawHost: "169.254.169.254", category: "alwaysBlockedNonLoopback" },
    { url: "http://192.0.0.1", rawHost: "192.0.0.1", category: "alwaysBlockedNonLoopback" },
    { url: "http://192.0.2.1", rawHost: "192.0.2.1", category: "alwaysBlockedNonLoopback" },
    { url: "http://198.18.0.1", rawHost: "198.18.0.1", category: "alwaysBlockedNonLoopback" },
    { url: "http://198.19.0.1", rawHost: "198.19.0.1", category: "alwaysBlockedNonLoopback" },
    { url: "http://198.51.100.1", rawHost: "198.51.100.1", category: "alwaysBlockedNonLoopback" },
    { url: "http://203.0.113.1", rawHost: "203.0.113.1", category: "alwaysBlockedNonLoopback" },
    { url: "http://224.0.0.1", rawHost: "224.0.0.1", category: "alwaysBlockedNonLoopback" },
    { url: "http://255.255.255.255", rawHost: "255.255.255.255", category: "alwaysBlockedNonLoopback" },
    { url: "http://[::ffff:169.254.169.254]", rawHost: "::ffff:169.254.169.254", category: "alwaysBlockedNonLoopback" },
    { url: "http://[::ffff:192.0.0.1]", rawHost: "::ffff:192.0.0.1", category: "alwaysBlockedNonLoopback" },
    { url: "http://[::ffff:192.0.2.1]", rawHost: "::ffff:192.0.2.1", category: "alwaysBlockedNonLoopback" },
    { url: "http://[::ffff:198.18.0.1]", rawHost: "::ffff:198.18.0.1", category: "alwaysBlockedNonLoopback" },
    { url: "http://[::ffff:c612:1]", rawHost: "::ffff:c612:1", category: "alwaysBlockedNonLoopback" },
    { url: "http://[0:0:0:0:0:ffff:198.18.0.1]", rawHost: "0:0:0:0:0:ffff:198.18.0.1", category: "alwaysBlockedNonLoopback" },
    { url: "http://[0000:0000:0000:0000:0000:ffff:198.18.0.1]", rawHost: "0000:0000:0000:0000:0000:ffff:198.18.0.1", category: "alwaysBlockedNonLoopback" },
    { url: "http://[0000:0000:0000:0000:0000:FFFF:c612:0001]", rawHost: "0000:0000:0000:0000:0000:FFFF:c612:0001", category: "alwaysBlockedNonLoopback" },
    { url: "http://[0000:0000:0000:0000:0000:ffff:169.254.169.254]", rawHost: "0000:0000:0000:0000:0000:ffff:169.254.169.254", category: "alwaysBlockedNonLoopback" },
    { url: "http://[0000::ffff:a9fe:a9fe]", rawHost: "0000::ffff:a9fe:a9fe", category: "alwaysBlockedNonLoopback" },
    { url: "http://[0::ffff:198.18.0.1]", rawHost: "0::ffff:198.18.0.1", category: "alwaysBlockedNonLoopback" },
    { url: "http://[::0:0:0:0:ffff:169.254.169.254]", rawHost: "::0:0:0:0:ffff:169.254.169.254", category: "alwaysBlockedNonLoopback" },
    { url: "http://[0:0::ffff:c612:1]", rawHost: "0:0::ffff:c612:1", category: "alwaysBlockedNonLoopback" },
    { url: "http://[0::ffff:ffff:ffff]", rawHost: "0::ffff:ffff:ffff", category: "alwaysBlockedNonLoopback" },
    { url: "http://[::ffff:198.51.100.1]", rawHost: "::ffff:198.51.100.1", category: "alwaysBlockedNonLoopback" },
    { url: "http://[::ffff:203.0.113.1]", rawHost: "::ffff:203.0.113.1", category: "alwaysBlockedNonLoopback" },
    { url: "http://[::ffff:224.0.0.1]", rawHost: "::ffff:224.0.0.1", category: "alwaysBlockedNonLoopback" },
    { url: "http://[ff00::1]", rawHost: "ff00::1", category: "alwaysBlockedNonLoopback" },
    { url: "http://[ff02::1]", rawHost: "ff02::1", category: "alwaysBlockedNonLoopback" },
    { url: "http://[ff0e::1]", rawHost: "ff0e::1", category: "alwaysBlockedNonLoopback" },
    { url: "http://[2001:db8::]", rawHost: "2001:db8::", category: "alwaysBlockedNonLoopback" },
    { url: "http://[2001:db8::1]", rawHost: "2001:db8::1", category: "alwaysBlockedNonLoopback" },
    { url: "http://[2001:0db8::1]", rawHost: "2001:0db8::1", category: "alwaysBlockedNonLoopback" },
    { url: "http://[2001:0db8:0000:0000:0000:0000:0000:0001]", rawHost: "2001:0db8:0000:0000:0000:0000:0000:0001", category: "alwaysBlockedNonLoopback" },
    // RFC 8215 local-use NAT64 64:ff9b:1::/48
    { url: "http://[64:ff9b:1::1]", rawHost: "64:ff9b:1::1", category: "alwaysBlockedNonLoopback" },
    { url: "http://[64:ff9b:1::10.0.0.1]", rawHost: "64:ff9b:1::10.0.0.1", category: "alwaysBlockedNonLoopback" },
    { url: "http://[0064:ff9b:0001::1]", rawHost: "0064:ff9b:0001::1", category: "alwaysBlockedNonLoopback" },
    // Deprecated IPv4-compatible ::/96 (excluding :: and ::1, which stay loopback)
    { url: "http://[::10.0.0.1]", rawHost: "::10.0.0.1", category: "alwaysBlockedNonLoopback" },
    { url: "http://[::127.0.0.1]", rawHost: "::127.0.0.1", category: "alwaysBlockedNonLoopback" },
    { url: "http://[::192.168.1.1]", rawHost: "::192.168.1.1", category: "alwaysBlockedNonLoopback" },
    { url: "http://[::169.254.169.254]", rawHost: "::169.254.169.254", category: "alwaysBlockedNonLoopback" },
    { url: "http://[::93.184.216.34]", rawHost: "::93.184.216.34", category: "alwaysBlockedNonLoopback" },
    { url: "http://[0:0:0:0:0:0:ffff::]", rawHost: "0:0:0:0:0:0:ffff::", category: "alwaysBlockedNonLoopback" },

    // Private LAN (blocked by default, allowed with opt-in local-network / private LAN)
    { url: "http://10.0.0.1", rawHost: "10.0.0.1", category: "private" },
    { url: "http://100.64.0.1", rawHost: "100.64.0.1", category: "private" },
    { url: "http://100.127.255.254", rawHost: "100.127.255.254", category: "private" },
    { url: "http://172.16.0.1", rawHost: "172.16.0.1", category: "private" },
    { url: "http://172.31.255.254", rawHost: "172.31.255.254", category: "private" },
    { url: "http://192.168.1.1", rawHost: "192.168.1.1", category: "private" },
    { url: "http://[::ffff:10.0.0.1]", rawHost: "::ffff:10.0.0.1", category: "private" },
    { url: "http://[0:0:0:0:0:ffff:10.0.0.1]", rawHost: "0:0:0:0:0:ffff:10.0.0.1", category: "private" },
    { url: "http://[0:0:0:0:0:ffff:0a00:0001]", rawHost: "0:0:0:0:0:ffff:0a00:0001", category: "private" },
    { url: "http://[0000:0000:0000:0000:0000:ffff:10.0.0.1]", rawHost: "0000:0000:0000:0000:0000:ffff:10.0.0.1", category: "private" },
    { url: "http://[0000:0000:0000:0000:0000:ffff:0a00:0001]", rawHost: "0000:0000:0000:0000:0000:ffff:0a00:0001", category: "private" },
    { url: "http://[00:0:000:0000:0:FFFF:192.168.1.1]", rawHost: "00:0:000:0000:0:FFFF:192.168.1.1", category: "private" },
    { url: "http://[0::ffff:10.0.0.1]", rawHost: "0::ffff:10.0.0.1", category: "private" },
    { url: "http://[0:0::ffff:192.168.1.1]", rawHost: "0:0::ffff:192.168.1.1", category: "private" },
    { url: "http://[::0:ffff:172.16.0.1]", rawHost: "::0:ffff:172.16.0.1", category: "private" },
    { url: "http://[0::0:0:ffff:0a00:0001]", rawHost: "0::0:0:ffff:0a00:0001", category: "private" },
    { url: "http://[0:0:0:0::ffff:100.64.0.1]", rawHost: "0:0:0:0::ffff:100.64.0.1", category: "private" },
    { url: "http://[::ffff:100.64.0.1]", rawHost: "::ffff:100.64.0.1", category: "private" },
    { url: "http://[::ffff:172.16.0.1]", rawHost: "::ffff:172.16.0.1", category: "private" },
    { url: "http://[::ffff:192.168.1.1]", rawHost: "::ffff:192.168.1.1", category: "private" },
    { url: "http://[fc00::1]", rawHost: "fc00::1", category: "private" },
    { url: "http://[fd00::1]", rawHost: "fd00::1", category: "private" },
    { url: "http://[fdff::1]", rawHost: "fdff::1", category: "private" },
    { url: "http://[fe80::1]", rawHost: "fe80::1", category: "private" },
    { url: "http://[febf::1]", rawHost: "febf::1", category: "private" },
    { url: "http://printer.local", rawHost: "printer.local", category: "private" },
    { url: "http://api.internal", rawHost: "api.internal", category: "private" },
    { url: "http://nas.lan", rawHost: "nas.lan", category: "private" },
    { url: "http://router.home.arpa", rawHost: "router.home.arpa", category: "private" },
  ];

  const peerEntry = { conversationId: "conv-parity", approvedPrivateOrigins: new Set() };
  for (const row of matrix) {
    const { url, rawHost, category } = row;
    const expectDefaultBlocked = category !== "public";
    const expectOptInBlocked = category === "loopback" || category === "alwaysBlockedNonLoopback";

    // 1) sandbox-services.js (URL-level + raw host helpers without URL normalization)
    assert.equal(sandboxOrdinaryBlocked(url), expectDefaultBlocked, `sandbox-services ordinary mismatch for ${url} (${category})`);
    assert.equal(sandboxLocalNetBlocked(url), expectOptInBlocked, `sandbox-services local-network mismatch for ${url} (${category})`);
    assert.equal(sandboxIsLoopbackHost(rawHost), category === "loopback", `sandbox-services isLoopbackHost mismatch for ${rawHost} (${category})`);
    assert.equal(sandboxIsAlwaysBlockedNonLoopbackHost(rawHost), category === "alwaysBlockedNonLoopback", `sandbox-services isAlwaysBlockedNonLoopbackHost mismatch for ${rawHost} (${category})`);
    assert.equal(sandboxIsAlwaysBlockedHost(rawHost), expectOptInBlocked, `sandbox-services isAlwaysBlockedHost mismatch for ${rawHost} (${category})`);
    assert.equal(sandboxIsPrivateNetworkHost(rawHost), category === "private", `sandbox-services isPrivateNetworkHost mismatch for ${rawHost} (${category})`);

    // 2) widget-runtime.js
    const defaultCsp = widgetRuntime.buildDocumentCsp({ connectDomains: [url], includeDefaultDomains: false }, { allowPrivateNetwork: false });
    const optInCsp = widgetRuntime.buildDocumentCsp({ connectDomains: [url], includeDefaultDomains: false }, { allowPrivateNetwork: true });
    assert.equal(!defaultCsp.includes(url), expectDefaultBlocked, `widget-runtime default mismatch for ${url} (${category})`);
    assert.equal(!optInCsp.includes(url), expectOptInBlocked, `widget-runtime opt-in mismatch for ${url} (${category})`);

    // 3) embedded-browser-manager.js (split helpers + real caller contracts)
    assert.equal(browser.isLoopbackHost(rawHost), category === "loopback", `browser isLoopbackHost mismatch for ${rawHost} (${category})`);
    assert.equal(browser.isAlwaysBlockedNonLoopbackHost(rawHost), category === "alwaysBlockedNonLoopback", `browser isAlwaysBlockedNonLoopbackHost mismatch for ${rawHost} (${category})`);
    assert.equal(browser.isAlwaysBlockedHost(rawHost), expectOptInBlocked, `browser isAlwaysBlockedHost mismatch for ${rawHost} (${category})`);
    assert.equal(browser.isPrivateNetworkHost(rawHost), category === "private", `browser isPrivateNetworkHost mismatch for ${rawHost} (${category})`);
    assert.equal(browser.isPrivateOrLinkLocalHost(rawHost), category === "private" || category === "alwaysBlockedNonLoopback", `browser isPrivateOrLinkLocalHost mismatch for ${rawHost} (${category})`);

    const nav = browser.assessNavigationTarget(url, "conv-parity");
    if (category === "public") {
      assert.equal(nav.allowed, true, `browser assessNavigationTarget should allow public ${url}`);
      assert.equal(nav.risk, "public", `browser risk mismatch for ${url}`);
    } else if (category === "loopback") {
      assert.equal(nav.allowed, false, `browser assessNavigationTarget should block loopback ${url}`);
      assert.equal(nav.risk, "local", `browser risk mismatch for ${url}`);
      assert.equal(nav.requiresPrivateNetworkApproval, true);
    } else {
      assert.equal(nav.allowed, false, `browser assessNavigationTarget should block non-public ${url}`);
      assert.equal(nav.risk, "private", `browser risk mismatch for ${url}`);
      assert.equal(nav.requiresPrivateNetworkApproval, true);
    }

    const peerErr = browser.actualPeerNavigationError(peerEntry, "https://example.com/", rawHost);
    assert.equal(Boolean(peerErr), expectDefaultBlocked, `browser actualPeerNavigationError mismatch for ${rawHost} (${category}): ${peerErr}`);
  }

  // Raw non-URL malformed IPv4 octets (isIP(host) === 4 guard across both Node modules)
  for (const malformed of [
    "10.0.0.01",
    "127.0.0.01",
    "0127.0.0.1",
    "127.0.0.",
    "10..0.1",
    "10.0.0. 1",
    "192.168.1.+1",
    "198.18.0.+1",
    "169.254.169.254.1",
    "00.0.0.0",
  ]) {
    assert.equal(sandboxIsLoopbackHost(malformed), false, `sandbox isLoopbackHost must reject malformed IPv4 ${malformed}`);
    assert.equal(sandboxIsAlwaysBlockedNonLoopbackHost(malformed), false, `sandbox isAlwaysBlockedNonLoopbackHost must reject malformed IPv4 ${malformed}`);
    assert.equal(sandboxIsPrivateNetworkHost(malformed), false, `sandbox isPrivateNetworkHost must reject malformed IPv4 ${malformed}`);
    assert.equal(browser.isLoopbackHost(malformed), false, `browser isLoopbackHost must reject malformed IPv4 ${malformed}`);
    assert.equal(browser.isAlwaysBlockedNonLoopbackHost(malformed), false, `browser isAlwaysBlockedNonLoopbackHost must reject malformed IPv4 ${malformed}`);
    assert.equal(browser.isPrivateNetworkHost(malformed), false, `browser isPrivateNetworkHost must reject malformed IPv4 ${malformed}`);
    assert.equal(browser.actualPeerNavigationError(peerEntry, "https://example.com/", malformed), "", `actualPeerNavigationError must ignore malformed IPv4 ${malformed}`);
  }

  // Raw non-URL widget-runtime harness (bypasses WHATWG URL normalization to exercise extractIpv4FromMappedIpv6 directly)
  const rawWidgetMod = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "visualization-sandbox/widget-runtime.js"), "utf8"), {
    module: rawWidgetMod,
    exports: rawWidgetMod.exports,
    URL: class RawHostUrl {
      constructor(source) {
        const m = /^(?:https?|wss?):\/\/(\[[^\]]+\]|[^/:?#]+)/i.exec(source);
        if (!m) throw new Error(`bad url: ${source}`);
        this.hostname = m[1];
      }
    },
  });
  const rawWidgetBlocked = (url, allowPrivateNetwork) => {
    const csp = rawWidgetMod.exports.buildDocumentCsp(
      { connectDomains: [url], includeDefaultDomains: false },
      { allowPrivateNetwork },
    );
    return !csp.includes(url);
  };
  for (const row of matrix) {
    const expectDefaultBlocked = row.category !== "public";
    const expectOptInBlocked = row.category === "loopback" || row.category === "alwaysBlockedNonLoopback";
    assert.equal(rawWidgetBlocked(row.url, false), expectDefaultBlocked, `raw widget-runtime default mismatch for ${row.url} (${row.category})`);
    assert.equal(rawWidgetBlocked(row.url, true), expectOptInBlocked, `raw widget-runtime opt-in mismatch for ${row.url} (${row.category})`);
  }
  // Raw valid mapped prefix + malformed IPv4 tail fails closed in widget-runtime
  assert.equal(rawWidgetBlocked("http://[0::ffff:127.0.0.+1]", false), true);
  assert.equal(rawWidgetBlocked("http://[0::ffff:127.0.0.+1]", true), true);

  // Malformed / over-segment / non-zero IPv4-mapped IPv6 prefixes must NOT be misclassified as mapped IPv4.
  for (const malformedMapped of [
    "0:0:0:0:0:0:ffff:10.0.0.1",
    "0:0:0:0:0::ffff:10.0.0.1",
    "::0:0:0:0:0:ffff:10.0.0.1",
    "0::0:0:0:0:ffff:10.0.0.1",
    "0:0:0:0:ffff:10.0.0.1",
    "0::0::ffff:10.0.0.1",
    ":::ffff:10.0.0.1",
    "::0::ffff:10.0.0.1",
    "1::ffff:10.0.0.1",
    "::ffff::",
    "0::ffff::",
    "0:0:0:0:0:ffff::1:2",
    "0:0:0:0:ffff::1",
    "0:0:0:0:0:ffff::127.0.0.1",
    "0:0:0:0:0:ffff::00001",
    "0:0::0:ffff::",
    "0:0:0:0:0:ffff:",
    "0:0:0:0:0:ffff:::",
    "0:0:0:0:0:ffff:127.0.0.1::",
    "0:0:0:0:0:ffff:127.0.0.1:0",
  ]) {
    assert.equal(sandboxIsLoopbackHost(malformedMapped), false, `sandbox isLoopbackHost must reject ${malformedMapped}`);
    assert.equal(sandboxIsAlwaysBlockedNonLoopbackHost(malformedMapped), false, `sandbox isAlwaysBlockedNonLoopbackHost must reject ${malformedMapped}`);
    assert.equal(sandboxIsPrivateNetworkHost(malformedMapped), false, `sandbox isPrivateNetworkHost must reject ${malformedMapped}`);
    assert.equal(browser.isLoopbackHost(malformedMapped), false, `browser isLoopbackHost must reject ${malformedMapped}`);
    assert.equal(browser.isAlwaysBlockedNonLoopbackHost(malformedMapped), false, `browser isAlwaysBlockedNonLoopbackHost must reject ${malformedMapped}`);
    assert.equal(browser.isPrivateNetworkHost(malformedMapped), false, `browser isPrivateNetworkHost must reject ${malformedMapped}`);
    assert.equal(browser.actualPeerNavigationError(peerEntry, "https://example.com/", malformedMapped), "", `actualPeerNavigationError must ignore ${malformedMapped}`);
    assert.equal(rawWidgetBlocked(`http://[${malformedMapped}]`, false), false, `raw widget-runtime must not misclassify ${malformedMapped} as mapped IPv4`);
  }

  // Batch 33: sandbox-services.js and embedded-browser-manager.js reuse managed-network-policy.js
  // parseStrictIpv4Octets / parseIpv6Hextets directly; widget-runtime.js keeps its zero-require copy.
  const sharedNetworkPolicy = require("../../managed-network-policy");
  const extractNamedBlock = (src, marker, isArrow, relPath) => {
    const start = src.indexOf(marker);
    assert.notEqual(start, -1, `missing ${marker} in ${relPath}`);
    const bodyOpen = src.indexOf("{", start);
    let depth = 0;
    let end = -1;
    for (let i = bodyOpen; i < src.length; i += 1) {
      if (src[i] === "{") depth += 1;
      else if (src[i] === "}") {
        depth -= 1;
        if (depth === 0) {
          end = i + 1;
          break;
        }
      }
    }
    assert.notEqual(end, -1, `unterminated ${marker} in ${relPath}`);
    return src.slice(start, end) + (isArrow ? ";" : "");
  };
  const extractFnFromFile = (relPath, isArrow, { useSharedParsers = false } = {}) => {
    const src = fs.readFileSync(path.join(desktopRoot, relPath), "utf8");
    const parserBlock = useSharedParsers
      ? ""
      : extractNamedBlock(src, isArrow ? "const parseIpv6Hextets = " : "function parseIpv6Hextets(", isArrow, relPath);
    const extractBlock = extractNamedBlock(src, isArrow ? "const extractIpv4FromMappedIpv6 = " : "function extractIpv4FromMappedIpv6(", isArrow, relPath);
    const ctx = {
      parseStrictIpv4Octets: sharedNetworkPolicy.parseStrictIpv4Octets,
      ...(useSharedParsers ? { parseIpv6Hextets: sharedNetworkPolicy.parseIpv6Hextets } : {}),
      result: null,
    };
    vm.runInNewContext(`${parserBlock}\n${extractBlock}\nresult = extractIpv4FromMappedIpv6;`, ctx);
    return ctx.result;
  };
  for (const dedupFile of ["sandbox-services.js", "embedded-browser-manager.js"]) {
    const dedupSrc = fs.readFileSync(path.join(desktopRoot, dedupFile), "utf8");
    assert.equal(dedupSrc.includes("parseIpv4Host"), false, `${dedupFile} must not define/reference local parseIpv4Host`);
    assert.equal(/^(?:const\s+parseIpv6Hextets\s*=|function\s+parseIpv6Hextets\s*\()/m.test(dedupSrc), false, `${dedupFile} must import parseIpv6Hextets from managed-network-policy`);
    assert.equal(/^(?:const\s+(?:isAlwaysBlockedNonLoopbackHost|isAlwaysBlockedHost|isPrivateNetworkHost|extractIpv4FromMappedIpv6)\s*=|function\s+(?:isAlwaysBlockedNonLoopbackHost|isAlwaysBlockedHost|isPrivateNetworkHost|extractIpv4FromMappedIpv6)\s*\()/m.test(dedupSrc), false, `${dedupFile} must use shared private/always-blocked host helpers from managed-network-policy`);
    assert.equal(dedupSrc.includes("isLocalOrUnspecifiedLoopbackHost"), true, `${dedupFile} must reuse isLocalOrUnspecifiedLoopbackHost`);
    assert.equal(dedupSrc.includes("isAlwaysBlockedNonLoopbackHost"), true, `${dedupFile} must reuse isAlwaysBlockedNonLoopbackHost`);
    assert.equal(dedupSrc.includes("isPrivateNetworkHost"), true, `${dedupFile} must reuse isPrivateNetworkHost`);
    assert.equal(dedupSrc.includes("normalizeHostnameForPolicy"), true, `${dedupFile} must reuse normalizeHostnameForPolicy`);
    assert.equal(/^(?:const\s+normalize(?:Hostname|NetworkHost)\s*=|function\s+normalize(?:Hostname|NetworkHost)\s*\()/m.test(dedupSrc), false, `${dedupFile} must not define local normalizeHostname/normalizeNetworkHost`);
    assert.equal(dedupSrc.includes('require("./managed-network-policy")'), true, `${dedupFile} must import managed-network-policy`);
  }
  const sharedPolicySrc = fs.readFileSync(path.join(desktopRoot, "managed-network-policy.js"), "utf8");
  assert.equal(sharedPolicySrc.includes("parseStrictIpv4Octets"), true, "managed-network-policy.js must use shared parseStrictIpv4Octets");
  // Batch 34: intentional isLoopbackHost policy divergence (block/approval vs deny-rule exemption)
  for (const blockOnlyHost of [
    "0.0.0.0",
    "0.1.2.3",
    "0.255.255.255",
    "::",
    "::0.0.0.0",
    "::ffff:0.0.0.0",
    "::ffff:0.1.2.3",
    "0:0:0:0:0:ffff::",
    "0:0:0:0:0:ffff::1",
    "localhost.localdomain",
    "localhost.localdomain.",
  ]) {
    assert.equal(sandboxIsLoopbackHost(blockOnlyHost), true, `sandbox isLoopbackHost must block ${blockOnlyHost}`);
    assert.equal(browser.isLoopbackHost(blockOnlyHost), true, `browser isLoopbackHost must require approval for ${blockOnlyHost}`);
    assert.equal(sharedNetworkPolicy.isLoopbackHost(blockOnlyHost), false, `managed-network-policy must NOT exempt ${blockOnlyHost}`);
  }
  for (const sharedNonLoopback of ["::1%lo0", "::1%25lo0", "::ffff:127.0.0.1%lo0", "::ffff:8.8.8.8", "::127.0.0.1", "127.0.0.01"]) {
    assert.equal(sandboxIsLoopbackHost(sharedNonLoopback), false, `sandbox isLoopbackHost must reject ${sharedNonLoopback}`);
    assert.equal(browser.isLoopbackHost(sharedNonLoopback), false, `browser isLoopbackHost must reject ${sharedNonLoopback}`);
    assert.equal(sharedNetworkPolicy.isLoopbackHost(sharedNonLoopback), false, `managed-network-policy must reject ${sharedNonLoopback}`);
  }
  const widgetRuntimeSrc = fs.readFileSync(path.join(desktopRoot, "visualization-sandbox/widget-runtime.js"), "utf8");
  assert.equal(/\brequire\s*\(/.test(widgetRuntimeSrc), false, "widget-runtime.js must remain strictly zero-require");
  const extractors = [
    ["managed-network-policy.js", extractFnFromFile("managed-network-policy.js", false, { useSharedParsers: true })],
    ["widget-runtime.js", extractFnFromFile("visualization-sandbox/widget-runtime.js", false)],
  ];
  assert.equal(sandboxIsLoopbackHost, sharedNetworkPolicy.isLocalOrUnspecifiedLoopbackHost);
  assert.equal(browser.isLoopbackHost, sharedNetworkPolicy.isLocalOrUnspecifiedLoopbackHost);
  // Strict IPv4/IPv6 parser parity between managed-network-policy.js and zero-require widget-runtime.js
  const widgetParsersCtx = { result: null };
  vm.runInNewContext(
    `${extractNamedBlock(widgetRuntimeSrc, "function parseStrictIpv4Octets(", false, "visualization-sandbox/widget-runtime.js")}\n` +
    `${extractNamedBlock(widgetRuntimeSrc, "function parseIpv6Hextets(", false, "visualization-sandbox/widget-runtime.js")}\n` +
    `result = { parseStrictIpv4Octets, parseIpv6Hextets };`,
    widgetParsersCtx,
  );
  const normArr = (v) => (v === null ? null : Array.from(v));
  for (const sampleV4 of ["127.0.0.1", "127.0.0.2", "0.0.0.0", "127.0.0.01", "0177.0.0.1", "10.0.0.01", "127.0.0.256", "127.0.0.+1", "127.1", ""]) {
    assert.deepEqual(normArr(widgetParsersCtx.result.parseStrictIpv4Octets(sampleV4)), sharedNetworkPolicy.parseStrictIpv4Octets(sampleV4), `parseStrictIpv4Octets parity mismatch for ${sampleV4}`);
  }
  for (const sampleV6 of ["::1", "[0:0::1]", "0:0::1", "::ffff:127.0.0.1", "::ffff:8.8.8.8", "::ffff:127.0.0.01", "64:ff9b:1::1", "::1%lo0", ":::1", "::ffff:foo.local", "::1.internal"]) {
    assert.deepEqual(normArr(widgetParsersCtx.result.parseIpv6Hextets(sampleV6)), sharedNetworkPolicy.parseIpv6Hextets(sampleV6), `parseIpv6Hextets parity mismatch for ${sampleV6}`);
  }
  for (const [input, expected] of [
    ["0:0:0:0:0:ffff::", [0, 0, 0, 0]],
    ["0:0:0:0:0:ffff::0", [0, 0, 0, 0]],
    ["0:0:0:0:0:ffff::1", [0, 0, 0, 1]],
    ["0:0:0:0:0:ffff::7f00", [0, 0, 127, 0]],
    ["0:0:0:0:0:ffff:7f00::", [127, 0, 0, 0]],
    ["0:0:0:0:0:ffff:0::", [0, 0, 0, 0]],
    ["0000:0000:0000:0000:0000:ffff::a9fe", [0, 0, 169, 254]],
    ["0000:0000:0000:0000:0000:FFFF::c612", [0, 0, 198, 18]],
    ["::ffff::", null],
    ["0::ffff::", null],
    ["0:0:0:0:0:ffff::1:2", null],
    ["0:0:0:0:ffff::1", null],
    ["0:0:0:0:0:ffff::127.0.0.1", null],
    ["0:0:0:0:0:ffff::00001", null],
    ["0:0:0:0:0:0:ffff::", null],
    ["0:0::0:ffff::", null],
    ["0:0:0:0:0:ffff:127.0.0.1::", null],
    ["0:0:0:0:0:ffff:127.0.0.1:0", null],
  ]) {
    for (const [name, fn] of extractors) {
      const raw = fn(input);
      const actual = raw === null ? null : Array.from(raw);
      assert.deepEqual(actual, expected, `${name} extractIpv4FromMappedIpv6(${JSON.stringify(input)}) mismatch`);
    }
  }
  // widget-runtime preserves "invalid" fail-closed only for valid mapped prefix + malformed dotted-quad tail
  const widgetExtract = extractors[1][1];
  assert.equal(widgetExtract("0::ffff:127.0.0.+1"), "invalid");
  assert.equal(widgetExtract("1::ffff:127.0.0.+1"), null);
  // ffff:10.0.0.1 is rejected as non-mapped IPv4 by Node modules (net.isIP === 0) and fails closed via ^ff[0-9a-f]{2}: multicast rule in raw widget-runtime.
  assert.equal(sandboxIsPrivateNetworkHost("ffff:10.0.0.1"), false);
  assert.equal(browser.isPrivateNetworkHost("ffff:10.0.0.1"), false);
  assert.equal(browser.actualPeerNavigationError(peerEntry, "https://example.com/", "ffff:10.0.0.1"), "");
  assert.equal(rawWidgetBlocked("http://[ffff:10.0.0.1]", false), true);
  assert.equal(rawWidgetBlocked("http://[ffff:10.0.0.1]", true), true);

  // Batch 31: colon check before .endsWith(".localhost") + .trim() + matched [...] brackets only
  assert.equal(sandboxIsLoopbackHost(" [::1] "), true);
  assert.equal(browser.isLoopbackHost(" [::1] "), true);
  assert.equal(sandboxIsLoopbackHost(" [::ffff:127.0.0.1] "), true);
  assert.equal(browser.isLoopbackHost(" [::ffff:127.0.0.1] "), true);
  for (const spoofOrUnmatched of [
    "::ffff:sub.localhost",
    "::ffff:localhost",
    "::1.localhost",
    "foo:bar.localhost",
    "[::1",
    "::1]",
    "[[::1]]",
    "[::ffff:127.0.0.1",
    "::ffff:127.0.0.1]",
  ]) {
    assert.equal(sandboxIsLoopbackHost(spoofOrUnmatched), false, `sandbox isLoopbackHost must reject ${spoofOrUnmatched}`);
    assert.equal(browser.isLoopbackHost(spoofOrUnmatched), false, `browser isLoopbackHost must reject ${spoofOrUnmatched}`);
  }
  // Batch 32: colon check before .local / .internal / .lan / .home.arpa suffixes in isPrivateNetworkHost
  for (const colonLocalSpoof of [
    "::ffff:foo.local",
    "::1.internal",
    "foo:bar.lan",
    "foo:bar.home.arpa",
    "[::ffff:foo.local]",
    "[::1.internal]",
  ]) {
    assert.equal(sandboxIsPrivateNetworkHost(colonLocalSpoof), false, `sandbox isPrivateNetworkHost must reject ${colonLocalSpoof}`);
    assert.equal(browser.isPrivateNetworkHost(colonLocalSpoof), false, `browser isPrivateNetworkHost must reject ${colonLocalSpoof}`);
  }
  for (const validLocalHost of ["printer.local", "api.internal", "nas.lan", "router.home.arpa"]) {
    assert.equal(sandboxIsPrivateNetworkHost(validLocalHost), true, `sandbox isPrivateNetworkHost must accept ${validLocalHost}`);
    assert.equal(browser.isPrivateNetworkHost(validLocalHost), true, `browser isPrivateNetworkHost must accept ${validLocalHost}`);
  }
  // In raw widget-runtime, non-mapped colon+.localhost hosts must NOT hit .endsWith(".localhost");
  // ::ffff:sub.localhost still fails closed via valid mapped prefix + invalid dotted tail.
  assert.equal(rawWidgetBlocked("http://[::1.localhost]", false), false);
  assert.equal(rawWidgetBlocked("http://[foo:bar.localhost]", false), false);
  assert.equal(rawWidgetBlocked("http://[foo:bar.local]", false), false);
  assert.equal(rawWidgetBlocked("http://[::ffff:sub.localhost]", false), true);
  assert.equal(rawWidgetBlocked("http://[sub.localhost]", false), true);
  assert.equal(rawWidgetBlocked("http://[::1]", false), true);
  assert.equal(rawWidgetBlocked("http://[::]", false), true);
  // Test raw unmatched bracket hostnames directly (without URL regex truncating at ':')
  const unmatchedWidgetMod = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "visualization-sandbox/widget-runtime.js"), "utf8"), {
    module: unmatchedWidgetMod,
    exports: unmatchedWidgetMod.exports,
    URL: class ExactRawHostUrl {
      constructor(source) {
        this.hostname = source.replace(/^(?:https?|wss?):\/\//i, "");
      }
    },
  });
  for (const rawBad of ["http://[::1", "http://::1]", "http://[[::1]]"]) {
    const csp = unmatchedWidgetMod.exports.buildDocumentCsp(
      { connectDomains: [rawBad], includeDefaultDomains: false },
      { allowPrivateNetwork: false },
    );
    assert.equal(csp.includes(rawBad), true, `raw widget-runtime must not strip unmatched brackets for ${rawBad}`);
  }
});
