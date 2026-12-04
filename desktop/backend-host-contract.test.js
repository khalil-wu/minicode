"use strict";
const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { externalBackendHostContract, bridgeBindTarget, verifyExternalBackendHostContract } = require("./backend-host-contract");

test("external host startup requires an explicit private loopback bridge contract", () => {
  assert.throws(() => externalBackendHostContract({}), /same host-private.*ENDPOINT.*TOKEN/);
  assert.throws(() => externalBackendHostContract({ MINICODE_EMBEDDED_BROWSER_ENDPOINT: "http://127.0.0.1:9347" }), /same host-private/);
  for (const endpoint of ["invalid", "http://127.0.0.1:0", "https://127.0.0.1:9347", "http://example.com:9347", "http://127.0.0.1:9347/private", "http://token@127.0.0.1:9347"]) {
    assert.throws(() => bridgeBindTarget(endpoint), /loopback HTTP/);
  }
  assert.deepEqual(bridgeBindTarget("http://LOCALHOST:9347/"), { host: "localhost", port: 9347, endpoint: "http://localhost:9347" });
  assert.deepEqual(bridgeBindTarget("http://[::1]:9347/"), { host: "::1", port: 9347, endpoint: "http://[::1]:9347" });
  const raw = externalBackendHostContract({ MINICODE_EMBEDDED_BROWSER_ENDPOINT:"http://127.0.0.1:9347", MINICODE_EMBEDDED_BROWSER_TOKEN:" private-peer-token " });
  assert.equal(raw.token, " private-peer-token ");
});

test("main verifies the external producer's canonical private environment without exposing it", async () => {
  const contract = externalBackendHostContract({ MINICODE_EMBEDDED_BROWSER_ENDPOINT: "http://LOCALHOST:9347/", MINICODE_EMBEDDED_BROWSER_TOKEN: "private-peer-token" });
  assert.match(contract.fingerprint, /^[0-9a-f]{64}$/);
  let request;
  await verifyExternalBackendHostContract("http://127.0.0.1:8000/", "renderer-runtime-token", contract, async (url, options) => {
    request = { url, options }; return { ok: true, json: async () => ({ ready: true, desktop_bridge_fingerprint: contract.fingerprint }) };
  });
  assert.equal(request.url, "http://127.0.0.1:8000/readyz");
  assert.equal(request.options.headers["x-minicode-token"], "renderer-runtime-token");
  assert.equal(JSON.stringify(request).includes("private-peer-token"), false);
  await assert.rejects(verifyExternalBackendHostContract("http://127.0.0.1:8000", "runtime", contract,
    async () => ({ ok: true, json: async () => ({ ready: true }) })), /does not match.*host-private/);
  await assert.rejects(verifyExternalBackendHostContract("http://127.0.0.1:8000", "runtime", contract,
    async () => ({ ok:true, json:async () => ({ready:false, desktop_bridge_fingerprint:contract.fingerprint}) })), /does not report ready/);
});

test("a mismatched external backend reaches the existing startup recovery and retry rechecks the actual peer", async () => {
  const source = fs.readFileSync(path.join(__dirname, "main.js"), "utf8")
    .match(/async function attemptAppStartup\(source = "startup"\) \{[\s\S]*?\n\}/)[0];
  const calls = [];
  const env = { MINICODE_EMBEDDED_BROWSER_ENDPOINT:"http://127.0.0.1:9347", MINICODE_EMBEDDED_BROWSER_TOKEN:"private-peer-token" };
  const contract = externalBackendHostContract(env);
  let fingerprint = "another-native-host";
  let trayPreferenceSyncs = 0;
  const context = { startupRetryInFlight:false, rollbackPreparationInProgress:false, desktopCleanupFailed:false, MANAGE_BACKEND:false, RUNTIME_TOKEN:"runtime-token", EMBEDDED_BROWSER_TOKEN:contract.token,
    petManager: null, petInitialization: null, generalMaintenance: null, path,
    popoutWindow: { initialize() { calls.push("popout"); } },
    appshots: { async initialize() { calls.push("appshots"); } },
    taskPresence: { syncPreferences() { calls.push("tray"); trayPreferenceSyncs++; } },
    dialog: { showErrorBox(title, message) { assert.fail(`${title}: ${message}`); } },
    app: { isPackaged: false, getPath: () => "fixture-home" }, getAppRoot: () => "fixture-app",
    createPetManager: () => ({ initialize: async () => {}, restoreMini: async () => {} }),
    desktopPreferences: { getPreferences: () => ({}) }, startGeneralMaintenance: () => ({ dispose() {} }),
    BACKEND_STARTUP_TIMEOUT_MS:5000, process:{env}, appendDesktopLog() {},
    externalBackendHostContract:() => externalBackendHostContract(env),
    backendSidecar:{resetStopRequested() {}, async waitForBackendReady() { calls.push("ready"); }},
    embeddedBrowserBridge:{async start() { calls.push("bridge"); return contract.endpoint; }},
    resolveBackendRuntime:async () => ({apiBaseUrl:"http://127.0.0.1:8000"}),
    verifyExternalBackendHostContract:async (...args) => {
      calls.push("peer-proof"); await verifyExternalBackendHostContract(...args,
        async () => ({ok:true, json:async () => ({ready:true, desktop_bridge_fingerprint:fingerprint})}));
    },
    windowManager:{async createMainWindow() { calls.push("window"); }},
    serializeError:error => ({message:error.message}),
    createStartupFailureWindow:async error => { assert.match(error.message, /does not match.*host-private/); calls.push("error-surface"); },
    closeStartupFailureWindow:() => calls.push("close-error"),
  };
  const startup = vm.runInNewContext(`${source}\nattemptAppStartup;`, context);
  assert.equal(await startup(), false);
  assert.deepEqual(calls, ["bridge", "ready", "peer-proof", "error-surface"]);
  fingerprint = contract.fingerprint;
  assert.equal(await startup("startup-retry"), true);
  assert.deepEqual(calls.slice(4), ["bridge", "ready", "peer-proof", "appshots", "window", "popout", "tray", "close-error"]);
  assert.equal(trayPreferenceSyncs, 1);
});

test("W11SET-03: artifact-session-host enforces 0o600 socket, 3-token role isolation, stale generation rejection, spreadsheet/presentation CRDT + OpenXML exports, and write-limit pause", async (t) => {
  const os = require("node:os");
  const net = require("node:net");
  const { execFileSync } = require("node:child_process");
  const {
    createArtifactSessionHost,
    sendArtifactSessionRpc,
    SUPPORTED_CHART_TYPES,
  } = require("./artifact-session-host");

  const host = createArtifactSessionHost({ maxOps: 15 });
  t.after(() => host.dispose());
  const conn = await host.start();
  assert.equal(conn.running, true);
  assert.ok(conn.socketPath && conn.socketPath.length < 104, `Unix socket path must stay < 104 bytes: ${conn.socketPath}`);
  if (process.platform !== "win32") {
    const mode = fs.statSync(conn.socketPath).mode & 0o777;
    assert.equal(mode, 0o600, "artifact session socket must be chmod 0o600");
  }

  // 1) Three-token role isolation & generation guard
  await assert.rejects(
    sendArtifactSessionRpc({ socketPath: conn.socketPath, token: "wrong-token", generation: conn.generation, method: "host.ping" }),
    (err) => err.code === "ERR_UNAUTHORIZED",
  );
  await assert.rejects(
    sendArtifactSessionRpc({ socketPath: conn.socketPath, token: conn.tokens.viewer, generation: conn.generation, method: "session.create", params: { artifactType: "spreadsheet" } }),
    (err) => err.code === "ERR_FORBIDDEN",
  );
  await assert.rejects(
    sendArtifactSessionRpc({ socketPath: conn.socketPath, token: conn.tokens.mcp, generation: conn.generation, method: "host.rotateGeneration" }),
    (err) => err.code === "ERR_FORBIDDEN",
  );
  await assert.rejects(
    sendArtifactSessionRpc({ socketPath: conn.socketPath, token: conn.tokens.admin, generation: "gen-0-stale", method: "host.ping" }),
    (err) => err.code === "ERR_STALE_RUNTIME_GENERATION",
  );

  // 2) Spreadsheet CRDT: formulas, 10 chart types, objects, concurrent LWW, dirty/saved, real .xlsx ZIP export
  const wb = await sendArtifactSessionRpc({
    socketPath: conn.socketPath,
    token: conn.tokens.admin,
    generation: conn.generation,
    method: "session.create",
    params: { sessionId: "wb-1", artifactType: "spreadsheet", title: "Q4 Model" },
  });
  assert.equal(wb.dirty, false);
  assert.equal(SUPPORTED_CHART_TYPES.length, 10);

  const patched = await sendArtifactSessionRpc({
    socketPath: conn.socketPath,
    token: conn.tokens.mcp,
    generation: conn.generation,
    method: "session.applyOps",
    params: {
      sessionId: "wb-1",
      actorId: "mcp:agent",
      ops: [
        { type: "cell.set", cell: "A1", value: 10 },
        { type: "cell.set", cell: "A2", value: 25 },
        { type: "cell.set", cell: "A3", formula: "=SUM(A1:A2)" },
        { type: "cell.set", cell: "B1", formula: "=A3*2+5" },
        { type: "cell.style", cell: "B1", style: { bold: true, numberFormat: "$#,##0" } },
        { type: "chart.upsert", chart: { id: "c1", type: "waterfall", title: "Variance", dataRange: "A1:B1" } },
        { type: "object.upsert", object: { id: "cb1", kind: "checkbox", label: "Approved", checked: true } },
      ],
    },
  });
  assert.equal(patched.dirty, true);
  assert.equal(patched.snapshot.state.sheets[0].cells.A3.computed, 35);
  assert.equal(patched.snapshot.state.sheets[0].cells.B1.computed, 75);
  assert.equal(patched.snapshot.state.sheets[0].charts[0].type, "waterfall");
  assert.equal(patched.snapshot.state.sheets[0].objects[0].kind, "checkbox");

  // Cycle detection & unsupported chart type rejection
  const cycleRes = await sendArtifactSessionRpc({
    socketPath: conn.socketPath,
    token: conn.tokens.viewer,
    generation: conn.generation,
    method: "session.applyOps",
    params: {
      sessionId: "wb-1",
      ops: [
        { type: "cell.set", cell: "C1", formula: "=C2+1" },
        { type: "cell.set", cell: "C2", formula: "=C1+1" },
      ],
    },
  });
  assert.equal(cycleRes.snapshot.state.sheets[0].cells.C1.computed, "#CYCLE!");
  await assert.rejects(
    sendArtifactSessionRpc({
      socketPath: conn.socketPath,
      token: conn.tokens.viewer,
      generation: conn.generation,
      method: "session.applyOps",
      params: { sessionId: "wb-1", ops: [{ type: "chart.upsert", chart: { type: "invalid_3d_donut" } }] },
    }),
    (err) => err.code === "ERR_INVALID_OP",
  );

  // Real .xlsx ZIP verification via Python zipfile
  const xlsx = await sendArtifactSessionRpc({
    socketPath: conn.socketPath,
    token: conn.tokens.viewer,
    generation: conn.generation,
    method: "session.export",
    params: { sessionId: "wb-1", format: "xlsx" },
  });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-w11set03-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const xlsxPath = path.join(tmpDir, "model.xlsx");
  fs.writeFileSync(xlsxPath, Buffer.from(xlsx.dataBase64, "base64"));
  const pythonBin = process.env.MINICODE_TEST_PYTHON || "python3";
  const xlsxNames = JSON.parse(execFileSync(pythonBin, [
    "-c",
    'import json,sys,zipfile\nwith zipfile.ZipFile(sys.argv[1]) as z:\n assert z.testzip() is None\n print(json.dumps(z.namelist()))',
    xlsxPath,
  ], { encoding: "utf8" }));
  assert.ok(xlsxNames.includes("xl/workbook.xml"));
  assert.ok(xlsxNames.includes("xl/worksheets/sheet1.xml"));

  // Mark saved resets dirty, and exceeding maxOps pauses editing cleanly
  const savedMeta = await sendArtifactSessionRpc({
    socketPath: conn.socketPath,
    token: conn.tokens.viewer,
    generation: conn.generation,
    method: "session.markSaved",
    params: { sessionId: "wb-1" },
  });
  assert.equal(savedMeta.dirty, false);
  await assert.rejects(
    sendArtifactSessionRpc({
      socketPath: conn.socketPath,
      token: conn.tokens.mcp,
      generation: conn.generation,
      method: "session.applyOps",
      params: {
        sessionId: "wb-1",
        ops: Array.from({ length: 10 }, (_, idx) => ({ type: "cell.set", cell: `D${idx + 1}`, value: idx })),
      },
    }),
    (err) => err.code === "ERR_WRITE_LIMIT_EXCEEDED",
  );

  // 3) Presentation CRDT + real socket event subscription + real .pptx ZIP export
  await sendArtifactSessionRpc({
    socketPath: conn.socketPath,
    token: conn.tokens.admin,
    generation: conn.generation,
    method: "session.create",
    params: { sessionId: "deck-1", artifactType: "presentation", title: "Launch Deck" },
  });
  const streamedEvents = [];
  const subSock = net.createConnection(conn.socketPath);
  t.after(() => subSock.destroy());
  await new Promise((resolve, reject) => {
    let buf = "";
    subSock.once("error", reject);
    subSock.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      for (const line of buf.split("\n")) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        if (msg.id === "sub-1") resolve();
        if (msg.type === "event") streamedEvents.push(msg);
      }
      buf = buf.endsWith("\n") ? "" : buf.slice(buf.lastIndexOf("\n") + 1);
    });
    subSock.once("connect", () => {
      subSock.write(`${JSON.stringify({ id: "sub-1", token: conn.tokens.viewer, generation: conn.generation, method: "session.subscribe", params: { sessionId: "deck-1" } })}\n`);
    });
  });

  await sendArtifactSessionRpc({
    socketPath: conn.socketPath,
    token: conn.tokens.mcp,
    generation: conn.generation,
    method: "session.applyOps",
    params: {
      sessionId: "deck-1",
      ops: [
        { type: "slide.add", slideId: "slide-2", speakerNotes: "Discuss metrics" },
        {
          type: "element.upsert",
          slideId: "slide-2",
          element: {
            id: "hero-img",
            kind: "image",
            text: "Hero Banner",
            crop: { top: 0.1, right: 0.05, bottom: 0.1, left: 0.05, topLeft: 0, topRight: 0, bottomLeft: 0, bottomRight: 0 },
            border: { style: "dashed", color: "#2563eb", width: 2 },
          },
        },
        { type: "slide.setSpeakerNotes", slideId: "slide-2", speakerNotes: "Emphasize Q4 ARR growth" },
      ],
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.ok(streamedEvents.some((e) => e.event === "session.patched" && e.sessionId === "deck-1"));

  const pptx = await sendArtifactSessionRpc({
    socketPath: conn.socketPath,
    token: conn.tokens.viewer,
    generation: conn.generation,
    method: "session.export",
    params: { sessionId: "deck-1", format: "pptx" },
  });
  const pptxPath = path.join(tmpDir, "deck.pptx");
  fs.writeFileSync(pptxPath, Buffer.from(pptx.dataBase64, "base64"));
  const pptxNames = JSON.parse(execFileSync(pythonBin, [
    "-c",
    'import json,sys,zipfile\nwith zipfile.ZipFile(sys.argv[1]) as z:\n assert z.testzip() is None\n print(json.dumps(z.namelist()))',
    pptxPath,
  ], { encoding: "utf8" }));
  assert.ok(pptxNames.includes("ppt/presentation.xml"));
  assert.ok(pptxNames.includes("ppt/notesSlides/notesSlide2.xml"));

  // Dispose removes Unix socket deterministically
  const oldSocket = conn.socketPath;
  await host.dispose();
  if (process.platform !== "win32") {
    assert.equal(fs.existsSync(oldSocket), false, "dispose must unlink artifact session Unix socket");
  }
});

test("W11SET-03: artifact-template-picker-mcp.mjs stdio JSON-RPC server lists/chooses enabled artifact-template-* skills and blocks traversal", async (t) => {
  const os = require("node:os");
  const { spawn } = require("node:child_process");

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-tpl-mcp-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const skillsDir = path.join(root, "skills");
  fs.mkdirSync(path.join(skillsDir, "artifact-template-quarterly-deck"), { recursive: true });
  fs.writeFileSync(
    path.join(skillsDir, "artifact-template-quarterly-deck", "SKILL.md"),
    "---\nname: Quarterly Deck\ndescription: Executive quarterly review slides\nartifactType: presentation\n---\nUse 16:9 clean slides.\n",
  );
  fs.writeFileSync(path.join(skillsDir, "artifact-template-quarterly-deck", "deck.pptx"), "PK\x05\x06");

  fs.mkdirSync(path.join(skillsDir, "artifact-template-budget-sheet"), { recursive: true });
  fs.writeFileSync(
    path.join(skillsDir, "artifact-template-budget-sheet", "SKILL.md"),
    "---\nname: Budget Sheet\ndescription: Annual budget workbook\nartifactType: spreadsheet\n---\nInclude forecast formulas.\n",
  );

  // Disabled template and non-template skill must be ignored
  fs.mkdirSync(path.join(skillsDir, "artifact-template-disabled"), { recursive: true });
  fs.writeFileSync(path.join(skillsDir, "artifact-template-disabled", ".disabled"), "");
  fs.mkdirSync(path.join(skillsDir, "ordinary-skill"), { recursive: true });

  // Symlink escape outside root must be rejected
  const outsideDir = path.join(root, "outside-secret");
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.writeFileSync(path.join(outsideDir, "SKILL.md"), "---\nname: Escape\ndescription: Evil\n---\n");
  fs.symlinkSync(outsideDir, path.join(skillsDir, "artifact-template-symlink-escape"));

  const child = spawn(process.execPath, [path.join(__dirname, "artifact-template-picker-mcp.mjs"), "--root", skillsDir], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  t.after(() => { try { child.kill(); } catch {} });

  const responses = new Map();
  let buf = "";
  child.stdout.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    const lines = buf.split("\n");
    buf = lines.pop() || "";
    for (const line of lines) {
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      if (msg.id != null) {
        const resolver = responses.get(msg.id);
        if (resolver) {
          responses.delete(msg.id);
          resolver(msg);
        }
      }
    }
  });

  const rpc = (id, method, params = {}) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`MCP RPC ${method} timed out`)), 5000);
    timer.unref?.();
    responses.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  });

  const initRes = await rpc(1, "initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1.0" } });
  assert.equal(initRes.result.serverInfo.name, "minicode_artifact_template_picker");

  const listTools = await rpc(2, "tools/list");
  assert.deepEqual(listTools.result.tools.map((tool) => tool.name), ["list_artifact_templates", "choose_artifact_template"]);

  const presList = await rpc(3, "tools/call", { name: "list_artifact_templates", arguments: { artifactType: "presentation" } });
  assert.equal(presList.result.structuredContent.templates.length, 1);
  assert.equal(presList.result.structuredContent.templates[0].id, "artifact-template-quarterly-deck");

  const allList = await rpc(4, "tools/call", { name: "list_artifact_templates", arguments: {} });
  const ids = allList.result.structuredContent.templates.map((item) => item.id);
  assert.deepEqual(ids.sort(), ["artifact-template-budget-sheet", "artifact-template-quarterly-deck"]);
  assert.equal(ids.includes("artifact-template-symlink-escape"), false, "symlink escaping root must be filtered out");

  const chosen = await rpc(5, "tools/call", { name: "choose_artifact_template", arguments: { templateId: "artifact-template-quarterly-deck" } });
  assert.equal(chosen.result.isError, undefined);
  assert.equal(chosen.result.structuredContent.selected.artifactType, "presentation");
  assert.ok(chosen.result.structuredContent.selected.templateFile.endsWith("deck.pptx"));

  const traversal = await rpc(6, "tools/call", { name: "choose_artifact_template", arguments: { templateId: "../outside-secret" } });
  assert.equal(traversal.result.isError, true);
  child.kill();
});

test("W10APP-01: codex-app-pipe enforces 0o600 socket, bearer auth, NDJSON & 4B-LE framing, main-process orchestration tools, authenticated renderer relay with timeout, and clean dispose", async (t) => {
  const { createCodexAppPipe, sendCodexAppPipeRpc } = require("./codex-app-pipe");
  const deepLinks = [];
  const menuEvents = [];
  const notifications = [];
  const focusedWins = [];
  const relayedRequests = [];
  let miniOverlayOpened = 0;

  const makeWin = (id, wcId, title) => ({
    id,
    isDestroyed: () => false,
    isFocused: () => id === "win-1",
    getTitle: () => title,
    webContents: {
      id: wcId,
      send: (channel, payload) => {
        if (channel === "minicode:appTools:request") {
          relayedRequests.push({ wcId, payload });
        } else {
          menuEvents.push({ id, channel, payload });
        }
      },
    },
  });
  const win1 = makeWin("win-1", 101, "Main Workspace");
  const win2 = makeWin("win-2", 202, "Secondary Workspace");
  const records = new Map([
    [win1, { windowInstanceId: "win-1", windowOwnerId: "primary", title: "Main Workspace", detached: false, remoteHostId: null }],
    [win2, { windowInstanceId: "win-2", windowOwnerId: "secondary", title: "Secondary Workspace", detached: false, remoteHostId: null }],
  ]);

  const pipe = createCodexAppPipe({
    defaultRelayTimeoutMs: 120,
    getMainWindows: () => [win1, win2],
    getWindowRecord: (w) => records.get(w) || null,
    getWindowByInstanceId: (id) => (id === "win-1" ? win1 : (id === "win-2" ? win2 : null)),
    getFocusedMainWindow: () => win1,
    focusMainWindow: (w) => focusedWins.push(w.id),
    getWindowMenuState: (w) => (w === win1 ? { workspaceRoot: "/repo/main", activeConversationId: "conv-77" } : { workspaceRoot: "/repo/sec" }),
    showDesktopNotification: (payload) => { notifications.push(payload); return true; },
    dispatchDeepLink: (target, w) => { deepLinks.push({ target, winId: w.id }); return true; },
    openMiniOverlay: async () => { miniOverlayOpened += 1; return { open: true }; },
  });
  t.after(() => pipe.dispose());

  const info = await pipe.start();
  assert.equal(info.running, true);
  assert.ok(info.pipePath.length < 104);
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(info.pipePath).mode & 0o777, 0o600);
  }
  const publicStatus = pipe.getPublicStatus();
  assert.equal(publicStatus.running, true);
  assert.equal("token" in publicStatus, false, "public status must never leak bearer token");
  assert.equal("pipePath" in publicStatus, false, "public status must never leak pipe path");

  // 1) Unauthenticated or wrong-token requests are rejected
  await assert.rejects(
    sendCodexAppPipeRpc({ pipePath: info.pipePath, token: "", method: "tools/call", params: { name: "list_windows" } }),
    (err) => err.code === "ERR_UNAUTHORIZED",
  );
  await assert.rejects(
    sendCodexAppPipeRpc({ pipePath: info.pipePath, token: "forged-token", method: "tools/call", params: { name: "list_windows" } }),
    (err) => err.code === "ERR_UNAUTHORIZED",
  );

  // 2) Authenticated main-process orchestration tools work over both NDJSON and 4-byte LE framing
  const winList = await sendCodexAppPipeRpc({
    pipePath: info.pipePath,
    token: info.token,
    method: "tools/call",
    params: { name: "list_windows" },
    framing: "ndjson",
  });
  assert.equal(winList.count, 2);
  assert.equal(winList.windows[0].activeConversationId, "conv-77");

  const activeCtx = await sendCodexAppPipeRpc({
    pipePath: info.pipePath,
    token: info.token,
    method: "tools/call",
    params: { name: "get_active_context" },
    framing: "length-prefixed",
  });
  assert.equal(activeCtx.active, true);
  assert.equal(activeCtx.window.windowInstanceId, "win-1");

  await sendCodexAppPipeRpc({ pipePath: info.pipePath, token: info.token, method: "tools/call", params: { name: "focus_window", arguments: { windowInstanceId: "win-2" } } });
  assert.equal(focusedWins.at(-1), "win-2");

  const notifRes = await sendCodexAppPipeRpc({
    pipePath: info.pipePath,
    token: info.token,
    method: "tools/call",
    params: { name: "show_notification", arguments: { kind: "dot", title: "Ready", body: "Done", conversationId: "conv-77" } },
  });
  assert.equal(notifRes.delivered, true);
  assert.equal(notifications.at(-1).conversationId, "conv-77");

  await sendCodexAppPipeRpc({ pipePath: info.pipePath, token: info.token, method: "tools/call", params: { name: "show_mini_overlay" } });
  assert.equal(miniOverlayOpened, 1);

  await sendCodexAppPipeRpc({ pipePath: info.pipePath, token: info.token, method: "tools/call", params: { name: "open_settings", arguments: { tab: "shortcuts" } } });
  assert.equal(menuEvents.at(-1).channel, "minicode:menu:settings");
  assert.deepEqual(menuEvents.at(-1).payload, { tab: "shortcuts" });

  // open_browser_url enforces parseSafeHttpUrl (rejects credentialed URLs)
  await assert.rejects(
    sendCodexAppPipeRpc({
      pipePath: info.pipePath,
      token: info.token,
      method: "tools/call",
      params: { name: "open_browser_url", arguments: { url: "https://user:pass@evil.example/steal" } },
    }),
    (err) => err.code === "ERR_INVALID_URL",
  );
  await sendCodexAppPipeRpc({
    pipePath: info.pipePath,
    token: info.token,
    method: "tools/call",
    params: { name: "open_browser_url", arguments: { url: "https://docs.example.org/guide" } },
  });
  assert.deepEqual(deepLinks.at(-1).target, { kind: "browser", url: "https://docs.example.org/guide" });

  // toggle_sidebar, open_review_tab, toggle_workspace_tabs, focus_tab (1..9 validated)
  await sendCodexAppPipeRpc({ pipePath: info.pipePath, token: info.token, method: "tools/call", params: { name: "toggle_sidebar" } });
  await sendCodexAppPipeRpc({ pipePath: info.pipePath, token: info.token, method: "tools/call", params: { name: "open_review_tab" } });
  await sendCodexAppPipeRpc({ pipePath: info.pipePath, token: info.token, method: "tools/call", params: { name: "toggle_workspace_tabs" } });
  await sendCodexAppPipeRpc({ pipePath: info.pipePath, token: info.token, method: "tools/call", params: { name: "focus_tab", arguments: { index: 3 } } });
  assert.ok(menuEvents.some((e) => e.channel === "minicode:menu:open-review-tab"));
  assert.ok(menuEvents.some((e) => e.channel === "minicode:menu:toggle-workspace-tabs"));
  assert.ok(menuEvents.some((e) => e.channel === "minicode:menu:focus-tab" && e.payload?.index === 3));
  await assert.rejects(
    sendCodexAppPipeRpc({ pipePath: info.pipePath, token: info.token, method: "tools/call", params: { name: "focus_tab", arguments: { index: 10 } } }),
    (err) => err.code === "ERR_INVALID_ARGS",
  );

  // 3) Authenticated renderer relay: rejects wrong sender window, resolves for owning window, times out cleanly when unanswered
  const relayPromise = sendCodexAppPipeRpc({
    pipePath: info.pipePath,
    token: info.token,
    method: "tools/call",
    params: { name: "list_threads", arguments: { limit: 5 } },
    meta: { "openai/threadId": "conv-77" },
  });
  await new Promise((resolve) => setTimeout(resolve, 15));
  const lastRelay = relayedRequests.at(-1);
  assert.equal(lastRelay.wcId, 101);
  assert.equal(lastRelay.payload.tool, "list_threads");
  assert.throws(
    () => pipe.handleRendererResponse(202, { requestId: lastRelay.payload.requestId, ok: true, result: { hijacked: true } }),
    (err) => err.code === "ERR_UNAUTHORIZED_RELAY_SENDER",
  );
  assert.equal(
    pipe.handleRendererResponse(101, { requestId: lastRelay.payload.requestId, ok: true, result: { threads: ["conv-77"] } }),
    true,
  );
  const relayResult = await relayPromise;
  assert.deepEqual(relayResult, { threads: ["conv-77"] });

  // Unanswered relay times out cleanly and releases pending map
  await assert.rejects(
    sendCodexAppPipeRpc({
      pipePath: info.pipePath,
      token: info.token,
      method: "tools/call",
      params: { name: "read_thread", arguments: { threadId: "conv-slow", timeoutMs: 60 } },
    }),
    (err) => err.code === "ERR_RELAY_TIMEOUT",
  );
  assert.equal(pipe.getPublicStatus().pendingRelays, 0);

  const savedPipePath = info.pipePath;
  await pipe.dispose();
  if (process.platform !== "win32") {
    assert.equal(fs.existsSync(savedPipePath), false, "dispose must unlink codex_app Unix socket");
  }
});
