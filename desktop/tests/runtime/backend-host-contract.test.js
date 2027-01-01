"use strict";
const { desktopRoot } = require("../support/desktop");
const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { externalBackendHostContract, bridgeBindTarget, verifyExternalBackendHostContract } = require("../../backend-host-contract");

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
  const source = fs.readFileSync(path.join(desktopRoot, "main.js"), "utf8")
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
  } = require("../../artifact-session-host");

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

  const child = spawn(process.execPath, [path.join(desktopRoot, "artifact-template-picker-mcp.mjs"), "--root", skillsDir], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  t.after(() => { try { child.kill(); } catch {} });

  const responses = new Map();
  const serverRequests = [];
  let onServerRequest = null;
  let buf = "";
  child.stdout.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    const lines = buf.split("\n");
    buf = lines.pop() || "";
    for (const line of lines) {
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      if (typeof msg.method === "string") {
        serverRequests.push(msg);
        if (typeof onServerRequest === "function") onServerRequest(msg);
        continue;
      }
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

  const replyToServer = (id, result) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
  };

  // Without client form/elicitation capability, choose_artifact_template MUST return unsupported instead of silently selecting
  const initNoCaps = await rpc(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1.0" } });
  assert.equal(initNoCaps.result.serverInfo.name, "minicode_artifact_template_picker");

  const listTools = await rpc(2, "tools/list");
  assert.deepEqual(listTools.result.tools.map((tool) => tool.name), ["list_artifact_templates", "choose_artifact_template"]);

  const presList = await rpc(3, "tools/call", { name: "list_artifact_templates", arguments: { artifactType: "presentation" } });
  assert.equal(presList.result.structuredContent.templates.length, 1);
  assert.equal(presList.result.structuredContent.templates[0].id, "artifact-template-quarterly-deck");

  const allList = await rpc(4, "tools/call", { name: "list_artifact_templates", arguments: {} });
  const ids = allList.result.structuredContent.templates.map((item) => item.id);
  assert.deepEqual(ids.sort(), ["artifact-template-budget-sheet", "artifact-template-quarterly-deck"]);
  assert.equal(ids.includes("artifact-template-symlink-escape"), false, "symlink escaping root must be filtered out");

  const unsupportedRes = await rpc(5, "tools/call", {
    name: "choose_artifact_template",
    arguments: { artifactKind: "presentation", templates: [{ skillName: "artifact-template-quarterly-deck" }] },
  });
  assert.equal(unsupportedRes.result.structuredContent.status, "unsupported");
  assert.equal(serverRequests.length, 0);

  // Re-initialize with openai/elicitation form capability and verify preview select, cancel, and upload roundtrips
  await rpc(6, "initialize", {
    protocolVersion: "2025-06-18",
    capabilities: { extensions: { "openai/elicitation": { form: {} } } },
    clientInfo: { name: "test", version: "1.0" },
  });

  // 1) User selects offered template from preview prompt
  onServerRequest = (req) => {
    assert.equal(req.method, "openai/elicitation/create");
    const selectionProp = req.params.requestedSchema.properties.selection;
    assert.equal(selectionProp["x-openai-input"].options.length, 1);
    assert.deepEqual(selectionProp["x-openai-input"].userOptions.accept, [".pptx"]);
    replyToServer(req.id, {
      action: "accept",
      content: { selection: selectionProp["x-openai-input"].options[0].uri },
    });
  };
  const chosen = await rpc(7, "tools/call", {
    name: "choose_artifact_template",
    arguments: { artifactKind: "presentation", templates: [{ skillName: "artifact-template-quarterly-deck" }] },
  });
  assert.equal(chosen.result.structuredContent.status, "selected");
  assert.equal(chosen.result.structuredContent.skillName, "artifact-template-quarterly-deck");
  assert.equal(chosen.result.structuredContent.selected.artifactType, "presentation");
  assert.ok(chosen.result.structuredContent.selected.templateFile.endsWith("deck.pptx"));

  // 2) User cancels picker
  onServerRequest = (req) => {
    replyToServer(req.id, { action: "cancel" });
  };
  const cancelled = await rpc(8, "tools/call", {
    name: "choose_artifact_template",
    arguments: { artifactKind: "presentation", templates: [{ skillName: "artifact-template-quarterly-deck" }] },
  });
  assert.equal(cancelled.result.structuredContent.status, "cancelled");

  // 3) User uploads a local .pptx reference and declines saving for future reuse
  let step = 0;
  const uploadPath = path.join(root, "board-deck.pptx");
  const { pathToFileURL } = require("node:url");
  onServerRequest = (req) => {
    step += 1;
    if (step === 1) {
      replyToServer(req.id, { action: "accept", content: { selection: pathToFileURL(uploadPath).href } });
    } else {
      assert.equal(req.params.requestedSchema.properties.displayName.default, "Board Deck");
      replyToServer(req.id, { action: "decline" });
    }
  };
  const uploaded = await rpc(9, "tools/call", {
    name: "choose_artifact_template",
    arguments: { artifactKind: "presentation", templates: [{ skillName: "artifact-template-quarterly-deck" }] },
  });
  assert.equal(uploaded.result.structuredContent.status, "uploaded");
  assert.equal(uploaded.result.structuredContent.path, uploadPath);
  assert.equal(uploaded.result.structuredContent.saveForFutureUse, false);

  // 4) Traversal skillName is rejected
  onServerRequest = null;
  const traversal = await rpc(10, "tools/call", {
    name: "choose_artifact_template",
    arguments: { artifactKind: "presentation", templates: [{ skillName: "../outside-secret" }] },
  });
  assert.equal(traversal.error.code, -32602);
  child.kill();
});

test("W10APP-01: codex-app-pipe enforces 0o600 socket, bearer auth, NDJSON & 4B-LE framing, main-process orchestration tools, authenticated renderer relay with timeout, and clean dispose", async (t) => {
  const { createCodexAppPipe, sendCodexAppPipeRpc } = require("../../codex-app-pipe");
  const deepLinks = [];
  const menuEvents = [];
  const notifications = [];
  const focusedWins = [];
  const relayedRequests = [];
  let miniOverlayOpened = 0;
  let miniOverlayState = { open: true };
  let notificationResult = true;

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
    showDesktopNotification: (payload) => { notifications.push(payload); return notificationResult; },
    dispatchDeepLink: (target, w) => { deepLinks.push({ target, winId: w.id }); return true; },
    openMiniOverlay: async () => { miniOverlayOpened += 1; return miniOverlayState; },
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

  // A macOS staging wait can resolve to suppression. The real pipe consumer
  // must await that outcome instead of treating the Promise object as true.
  notificationResult = Promise.resolve(false);
  const suppressedNotification = await sendCodexAppPipeRpc({
    pipePath: info.pipePath, token: info.token, method: "tools/call",
    params: { name: "show_notification", arguments: { kind: "completion", title: "No longer visible" } },
  });
  assert.equal(suppressedNotification.delivered, false);

  const showMini = () => sendCodexAppPipeRpc({ pipePath: info.pipePath, token: info.token, method: "tools/call", params: { name: "show_mini_overlay" } });
  assert.equal((await showMini()).shown, true);
  assert.equal(miniOverlayOpened, 1);
  for (const [state, shown] of [[false, false], [true, true], [{ miniOpen: true }, true], [{ shown: false }, false]]) {
    miniOverlayState = state;
    assert.equal((await showMini()).shown, shown);
  }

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

test("W10DW8-01 & W10DW8-04: compound formulas, huge ranges, deep nested parens, atomic maxBytes/op rollback, CSS background sanitization, and PPTX notes rels", async (t) => {
  const os = require("node:os");
  const { execFileSync } = require("node:child_process");
  const { createArtifactSessionHost, sanitizeCssBackground } = require("../../artifact-session-host");

  const host = createArtifactSessionHost({ maxBytes: 65_536 });
  t.after(() => host.dispose());

  // 1) Compound formulas evaluate accurately (=SUM(D1:D2)+SUM(D1:D2) === 60)
  host.createSession({ sessionId: "wb-adv", artifactType: "spreadsheet", title: "Compound" });
  const r1 = host.applyOps({
    sessionId: "wb-adv",
    ops: [
      { type: "cell.set", cell: "D1", value: 10 },
      { type: "cell.set", cell: "D2", value: 20 },
      { type: "cell.set", cell: "D3", formula: "=SUM(D1:D2)+SUM(D1:D2)" },
      { type: "cell.set", cell: "D4", formula: "=SUM(D1:D2)*2 + AVERAGE(D1:D2)" },
    ],
  });
  assert.equal(r1.snapshot.state.sheets[0].cells.D3.computed, 60);
  assert.equal(r1.snapshot.state.sheets[0].cells.D4.computed, 75);

  // 2) Oversized formula range (=SUM(A1:Z99999)) & 15,000 nested parens produce safe error values without bricking workbook
  const deepParens = `=${"(".repeat(15_000)}1${")".repeat(15_000)}`;
  const r2 = host.applyOps({
    sessionId: "wb-adv",
    ops: [
      { type: "cell.set", cell: "E1", formula: "=SUM(A1:Z99999)" },
      { type: "cell.set", cell: "E2", formula: deepParens },
    ],
  });
  assert.equal(r2.snapshot.state.sheets[0].cells.E1.computed, "#LIMIT!");
  assert.equal(r2.snapshot.state.sheets[0].cells.E2.computed, "#ERROR!");

  // Workbook remains writable and exportable after hostile formulas
  const r3 = host.applyOps({
    sessionId: "wb-adv",
    ops: [{ type: "cell.set", cell: "F1", value: 99 }],
  });
  assert.equal(r3.snapshot.state.sheets[0].cells.F1.computed, 99);
  const xlsxOut = host.exportSession({ sessionId: "wb-adv", format: "xlsx" });
  assert.ok(xlsxOut.sizeBytes > 0);

  // 3) Invalid op in batch rolls back atomically; exceeding maxBytes rolls back state cleanly while pausing session
  const revBeforeBad = host.getSession("wb-adv").revision;
  assert.throws(
    () => host.applyOps({
      sessionId: "wb-adv",
      ops: [
        { type: "cell.set", cell: "G1", value: "should-rollback" },
        { type: "chart.upsert", chart: { type: "not_a_chart" } },
      ],
    }),
    (err) => err.code === "ERR_INVALID_OP",
  );
  assert.equal(host.getSession("wb-adv").state.sheets[0].cells.G1, undefined);
  assert.equal(host.getSession("wb-adv").revision, revBeforeBad);

  assert.throws(
    () => host.applyOps({
      sessionId: "wb-adv",
      ops: [{ type: "cell.set", cell: "H1", value: "X".repeat(70_000) }],
    }),
    (err) => err.code === "ERR_WRITE_LIMIT_EXCEEDED",
  );
  const pausedSnap = host.getSession("wb-adv");
  assert.equal(pausedSnap.paused, true);
  assert.equal(pausedSnap.state.sheets[0].cells.H1, undefined, "oversized write must be rolled back from session.state");

  // 4) W10DW8-04: CSS background sanitization & PPTX slideN.xml.rels relationship for speakerNotes
  assert.equal(sanitizeCssBackground("red; background-image: url(https://evil.example/leak)"), "#ffffff");
  assert.equal(sanitizeCssBackground("#1e293b"), "#1e293b");
  assert.equal(sanitizeCssBackground("linear-gradient(90deg, #111, #333)"), "linear-gradient(90deg, #111, #333)");

  host.createSession({ sessionId: "deck-sec", artifactType: "presentation", title: "Secure Deck" });
  host.applyOps({
    sessionId: "deck-sec",
    ops: [
      { type: "slide.updateBackground", slideId: "slide-1", background: "#fff; background-image: url(https://evil.example/x)" },
      { type: "slide.add", slideId: "slide-2", background: "#0f172a", speakerNotes: "Keep Q4 forecast confidential" },
    ],
  });
  const htmlExport = Buffer.from(host.exportSession({ sessionId: "deck-sec", format: "html" }).dataBase64, "base64").toString("utf8");
  assert.equal(htmlExport.includes("evil.example"), false, "HTML export must sanitize hostile CSS background");
  assert.ok(htmlExport.includes("background:#0f172a"));

  const pptxExport = host.exportSession({ sessionId: "deck-sec", format: "pptx" });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-w10dw8-pptx-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const pptxPath = path.join(tmpDir, "secure.pptx");
  fs.writeFileSync(pptxPath, Buffer.from(pptxExport.dataBase64, "base64"));
  const pythonBin = process.env.MINICODE_TEST_PYTHON || "python3";
  const relInspect = JSON.parse(execFileSync(pythonBin, [
    "-c",
    'import json,sys,zipfile\nwith zipfile.ZipFile(sys.argv[1]) as z:\n assert z.testzip() is None\n print(json.dumps({"names": z.namelist(), "rel2": z.read("ppt/slides/_rels/slide2.xml.rels").decode("utf-8")}))',
    pptxPath,
  ], { encoding: "utf8" }));
  assert.ok(relInspect.names.includes("ppt/slides/_rels/slide2.xml.rels"));
  assert.ok(relInspect.rel2.includes("../notesSlides/notesSlide2.xml"));
});

test("W10DW8-03: artifact-template-picker-mcp hides escaping symlink SKILL.md, parses multi-header Content-Length frames, and rejects oversized Content-Length", async (t) => {
  const os = require("node:os");
  const { spawn } = require("node:child_process");

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-w10dw8-mcp-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const skillsDir = path.join(root, "skills");
  const tplDir = path.join(skillsDir, "artifact-template-symlink-skillmd");
  fs.mkdirSync(tplDir, { recursive: true });
  const outsideMd = path.join(root, "outside-skill.md");
  fs.writeFileSync(outsideMd, "---\nname: Leaked\ndescription: Secret\n---\n");
  fs.symlinkSync(outsideMd, path.join(tplDir, "SKILL.md"));

  const child = spawn(process.execPath, [path.join(desktopRoot, "artifact-template-picker-mcp.mjs"), "--root", skillsDir], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  t.after(() => { try { child.kill(); } catch {} });

  const received = [];
  let buf = Buffer.alloc(0);
  const waiters = [];
  const notify = () => {
    while (waiters.length > 0 && received.length > 0) {
      waiters.shift()(received.shift());
    }
  };
  child.stdout.on("data", (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (true) {
      const headerEnd = buf.indexOf("\r\n\r\n");
      if (headerEnd === -1) break;
      const headerText = buf.subarray(0, headerEnd).toString("ascii");
      const m = headerText.match(/Content-Length:\s*(\d+)/i);
      if (!m) break;
      const len = Number.parseInt(m[1], 10);
      if (buf.length < headerEnd + 4 + len) break;
      const body = buf.subarray(headerEnd + 4, headerEnd + 4 + len).toString("utf8");
      buf = buf.subarray(headerEnd + 4 + len);
      received.push(JSON.parse(body));
      notify();
    }
  });
  const nextMessage = () => new Promise((resolve, reject) => {
    if (received.length > 0) return resolve(received.shift());
    const timer = setTimeout(() => reject(new Error("MCP multi-header response timed out")), 5000);
    timer.unref?.();
    waiters.push((msg) => { clearTimeout(timer); resolve(msg); });
  });

  // Send standard multi-header frame (Content-Type BEFORE Content-Length)
  const sendMultiHeader = (obj) => {
    const body = Buffer.from(JSON.stringify(obj), "utf8");
    const frame = `Content-Type: application/vscode-jsonrpc; charset=utf-8\r\nContent-Length: ${body.length}\r\n\r\n`;
    child.stdin.write(Buffer.concat([Buffer.from(frame, "ascii"), body]));
  };

  sendMultiHeader({ jsonrpc: "2.0", id: 101, method: "tools/call", params: { name: "list_artifact_templates", arguments: {} } });
  const listRes = await nextMessage();
  assert.equal(listRes.id, 101);
  const tpl = listRes.result.structuredContent.templates.find((item) => item.id === "artifact-template-symlink-skillmd");
  assert.ok(tpl);
  assert.equal(tpl.skillMdPath, null, "escaping symlink SKILL.md must NEVER be exposed in skillMdPath");

  // Oversized Content-Length header returns clean JSON-RPC error instead of OOM
  child.stdin.write("Content-Length: 999999999\r\n\r\n");
  const errRes = await nextMessage();
  assert.equal(errRes.error.code, -32600);
  child.kill();
});

test("W10DW8-05: codex-app-pipe handles critical 4-byte LE frame lengths (123, 266, 288, 379) collision-free and cancels relays immediately on window close", async (t) => {
  const net = require("node:net");
  const { createCodexAppPipe, sendCodexAppPipeRpc } = require("../../codex-app-pipe");

  const win1 = {
    isDestroyed: () => false,
    isFocused: () => true,
    getTitle: () => "Main",
    webContents: { id: 501, send: () => {} },
  };
  const pipe = createCodexAppPipe({
    defaultRelayTimeoutMs: 15_000,
    getMainWindows: () => [win1],
    getWindowRecord: () => ({ windowInstanceId: "win-critical", windowOwnerId: "primary", title: "Main" }),
    getWindowByInstanceId: (id) => (id === "win-critical" ? win1 : null),
    getFocusedMainWindow: () => win1,
  });
  t.after(() => pipe.dispose());
  const info = await pipe.start();

  // Verify all 4 critical byte lengths whose low byte equals '{'(123), '\n'(10->266), ' '(32->288), '{'(123->379)
  const sendExactLenFrame = (targetByteLen) => new Promise((resolve, reject) => {
    const baseObj = { id: targetByteLen, token: info.token, method: "ping" };
    const rawJson = JSON.stringify(baseObj);
    const delta = targetByteLen - Buffer.byteLength(rawJson, "utf8");
    assert.ok(delta >= 0, `baseLen ${Buffer.byteLength(rawJson, "utf8")} must be <= ${targetByteLen}`);
    // Pad with trailing JSON whitespace so frame payload is exact targetByteLen bytes while still valid JSON
    const body = Buffer.from(rawJson + " ".repeat(delta), "utf8");
    assert.equal(body.length, targetByteLen);
    const header = Buffer.alloc(4);
    header.writeUInt32LE(body.length, 0);

    const sock = net.createConnection(info.pipePath);
    let buf = Buffer.alloc(0);
    const timer = setTimeout(() => { sock.destroy(); reject(new Error(`Timed out on len=${targetByteLen}`)); }, 3000);
    timer.unref?.();
    sock.once("error", (err) => { clearTimeout(timer); reject(err); });
    sock.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (buf.length >= 4) {
        const respLen = buf.readUInt32LE(0);
        if (buf.length >= 4 + respLen) {
          clearTimeout(timer);
          sock.end();
          resolve(JSON.parse(buf.subarray(4, 4 + respLen).toString("utf8")));
        }
      }
    });
    sock.once("connect", () => sock.write(Buffer.concat([header, body])));
  });

  for (const criticalLen of [123, 266, 288, 379]) {
    const resp = await sendExactLenFrame(criticalLen);
    assert.equal(resp.ok, true, `4B-LE frame with exact length ${criticalLen} must succeed without misdetection`);
    assert.equal(resp.id, criticalLen);
  }

  // Closing the target window immediately rejects pending relays with ERR_WINDOW_CLOSED (does NOT wait 15s)
  const startedAt = Date.now();
  const relayPromise = sendCodexAppPipeRpc({
    pipePath: info.pipePath,
    token: info.token,
    method: "tools/call",
    params: { name: "list_threads", arguments: {} },
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(pipe.cancelRelaysForWindow("win-critical"), 1);
  await assert.rejects(relayPromise, (err) => err.code === "ERR_WINDOW_CLOSED");
  assert.ok(Date.now() - startedAt < 2000, "window close must fail relay immediately instead of waiting 15s");
});

test("DESK-008: XLSX and PPTX exporters preserve cell styles, images, charts, shapes, geometry, backgrounds, layouts, and valid OOXML XML parts", (t) => {
  const os = require("node:os");
  const { execFileSync } = require("node:child_process");
  const { createArtifactSessionHost } = require("../../artifact-session-host");
  const host = createArtifactSessionHost();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-desk008-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const pythonBin = process.env.MINICODE_TEST_PYTHON || "python3";

  const tinyPngB64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
  const wb = host.createSession({
    artifactType: "spreadsheet",
    title: "Revenue Model",
    initialState: {
      sheets: [{
        id: "sheet1",
        name: "Summary",
        columnWidths: { A: 24, B: 18 },
        rowHeights: { 1: 28 },
        mergedCells: ["A1:B1"],
        freeze: { rows: 1, cols: 0 },
        cells: {
          A1: { value: "Styled Header", style: { bold: true, italic: true, backgroundColor: "#ff0000", color: "#ffffff", align: "center", border: "thin #333333" } },
          B2: { value: 1234.5, style: { numberFormat: "currency", bold: true } },
          B3: { formula: "=B2*2", value: null, style: { numberFormat: "currency" } },
        },
        charts: [{
          id: "chart1",
          type: "bar",
          title: "Revenue chart",
          series: [{ name: "Q1-Q3", values: [10, 25, 40], color: "#3366cc" }],
          position: { x: 20, y: 80, width: 480, height: 300 },
        }],
        objects: [
          { id: "image1", kind: "image", src: `data:image/png;base64,${tinyPngB64}`, alt: "Logo", position: { x: 10, y: 20, width: 120, height: 60 } },
          { id: "tb1", kind: "textbox", text: "Notes box", position: { x: 200, y: 20, width: 160, height: 40 } },
          { id: "cb1", kind: "checkbox", label: "Approved", checked: true, position: { x: 200, y: 70, width: 120, height: 24 } },
        ],
      }],
    },
  });
  const xlsxOut = host.exportSession({ sessionId: wb.sessionId, format: "xlsx" });
  const xlsxPath = path.join(tmpDir, "rich.xlsx");
  fs.writeFileSync(xlsxPath, Buffer.from(xlsxOut.dataBase64, "base64"));

  const xlsxAudit = JSON.parse(execFileSync(pythonBin, [
    "-c",
    `import json, sys, zipfile, xml.etree.ElementTree as ET
with zipfile.ZipFile(sys.argv[1]) as z:
    assert z.testzip() is None
    names = z.namelist()
    xml_texts = {}
    for name in names:
        if name.endswith(".xml") or name.endswith(".rels"):
            raw = z.read(name).decode("utf-8")
            ET.fromstring(raw)
            xml_texts[name] = raw
    print(json.dumps({"names": names, "xml": xml_texts, "mediaSize": len(z.read("xl/media/image1.png"))}))`,
    xlsxPath,
  ], { encoding: "utf8" }));

  assert.ok(xlsxAudit.names.includes("xl/styles.xml"));
  assert.ok(xlsxAudit.names.includes("xl/drawings/drawing1.xml"));
  assert.ok(xlsxAudit.names.includes("xl/drawings/_rels/drawing1.xml.rels"));
  assert.ok(xlsxAudit.names.includes("xl/charts/chart1.xml"));
  assert.ok(xlsxAudit.names.includes("xl/media/image1.png"));
  assert.ok(xlsxAudit.names.includes("xl/worksheets/_rels/sheet1.xml.rels"));
  assert.ok(xlsxAudit.mediaSize > 0);
  const stylesXml = xlsxAudit.xml["xl/styles.xml"];
  assert.match(stylesXml, /<b\s*\/>/);
  assert.match(stylesXml, /<i\s*\/>/);
  assert.match(stylesXml, /FFFF0000/i);
  assert.ok(stylesXml.includes("$#,##0.00"));
  const sheetXml = xlsxAudit.xml["xl/worksheets/sheet1.xml"];
  assert.match(sheetXml, /<c r="A1" s="[1-9]\d*"/);
  assert.ok(sheetXml.includes("<cols>"));
  assert.ok(sheetXml.includes("<mergeCells"));
  assert.ok(sheetXml.includes("<pane"));
  assert.ok(sheetXml.includes("<drawing r:id=\"rIdDrawing1\""));
  assert.ok(xlsxAudit.xml["xl/charts/chart1.xml"].includes("Revenue chart"));
  assert.ok(xlsxAudit.xml["xl/drawings/drawing1.xml"].includes("<xdr:pic>"));
  assert.ok(xlsxAudit.xml["xl/drawings/drawing1.xml"].includes("<xdr:graphicFrame"));

  // Rich Presentation (.pptx + .html)
  const deck = host.createSession({
    artifactType: "presentation",
    title: "Launch Pitch",
    initialState: {
      aspectRatio: "16:9",
      slides: [{
        id: "slide1",
        background: "#ff0000",
        speakerNotes: "Fixture speaker notes",
        elements: [
          {
            id: "image1", kind: "image", src: `data:image/png;base64,${tinyPngB64}`, alt: "Picture alt",
            x: 123, y: 456, width: 300, height: 200,
            crop: { top: 0.1, right: 0.05, bottom: 0.1, left: 0.05 },
            border: { style: "dashed", color: "#222222", width: 2 },
          },
          { id: "shape1", kind: "shape", shape: "ellipse", fill: "#00ff00", x: 10, y: 20, width: 50, height: 50 },
          { id: "chart1", kind: "chart", chartType: "bar", title: "Revenue chart", x: 400, y: 50, width: 420, height: 260, series: [{ values: [1, 2, 3] }] },
          { id: "text1", kind: "text", text: "Headline", color: "#ffffff", fontSize: 28, bold: true, align: "center", x: 40, y: 30, width: 300, height: 60 },
        ],
      }],
    },
  });
  const pptxOut = host.exportSession({ sessionId: deck.sessionId, format: "pptx" });
  const pptxPath = path.join(tmpDir, "rich.pptx");
  fs.writeFileSync(pptxPath, Buffer.from(pptxOut.dataBase64, "base64"));

  const pptxAudit = JSON.parse(execFileSync(pythonBin, [
    "-c",
    `import json, sys, zipfile, xml.etree.ElementTree as ET
with zipfile.ZipFile(sys.argv[1]) as z:
    assert z.testzip() is None
    names = z.namelist()
    xml_texts = {}
    for name in names:
        if name.endswith(".xml") or name.endswith(".rels"):
            raw = z.read(name).decode("utf-8")
            ET.fromstring(raw)
            xml_texts[name] = raw
    print(json.dumps({"names": names, "xml": xml_texts, "mediaSize": len(z.read("ppt/media/image1.png"))}))`,
    pptxPath,
  ], { encoding: "utf8" }));

  assert.ok(pptxAudit.names.includes("ppt/media/image1.png"));
  assert.ok(pptxAudit.names.includes("ppt/charts/chart1.xml"));
  assert.ok(pptxAudit.names.includes("ppt/notesSlides/notesSlide1.xml"));
  assert.ok(pptxAudit.names.includes("ppt/slideMasters/slideMaster1.xml"));
  assert.ok(pptxAudit.names.includes("ppt/slideLayouts/slideLayout1.xml"));
  assert.ok(pptxAudit.names.includes("ppt/theme/theme1.xml"));
  assert.ok(pptxAudit.mediaSize > 0);

  const slide1Xml = pptxAudit.xml["ppt/slides/slide1.xml"];
  assert.ok(slide1Xml.includes("<p:bg>"));
  assert.match(slide1Xml, /FF0000/i);
  assert.ok(slide1Xml.includes("<p:pic>"));
  assert.ok(slide1Xml.includes("<a:srcRect"));
  assert.ok(slide1Xml.includes("<a:xfrm"));
  assert.ok(slide1Xml.includes('prst="ellipse"'));
  assert.match(slide1Xml, /00FF00/i);
  assert.ok(slide1Xml.includes("<p:graphicFrame>"));
  assert.equal(slide1Xml.includes("<a:t>Picture alt</a:t>"), false, "image alt must not be flattened into placeholder text");
  assert.equal(slide1Xml.includes("<a:t>[shape]</a:t>"), false, "empty shape must not emit [shape] placeholder text");
  assert.ok(slide1Xml.includes("<a:t>Headline</a:t>"));
  assert.ok(pptxAudit.xml["ppt/charts/chart1.xml"].includes("Revenue chart"));
  assert.ok(pptxAudit.xml["ppt/notesSlides/notesSlide1.xml"].includes("Fixture speaker notes"));
  assert.ok(pptxAudit.xml["ppt/presentation.xml"].includes("<p:sldSz"));

  const htmlOut = host.exportSession({ sessionId: deck.sessionId, format: "html" });
  const htmlText = Buffer.from(htmlOut.dataBase64, "base64").toString("utf8");
  assert.ok(htmlText.includes("<img "));
  assert.ok(htmlText.includes("<svg "));
  assert.ok(htmlText.includes("border-radius:50%"));
});

test("AUDIT261205-FE-004 & FE-006: artifact-session-host imports real XLSX/PPTX/TSV files from disk, writes back atomically on markSaved, detects external conflicts, and preserves edits across destroy/reopen", async (t) => {
  const os = require("node:os");
  const {
    createArtifactSessionHost,
    parseDelimitedRecords,
    buildSpreadsheetStateFromDelimited,
  } = require("../../artifact-session-host");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-fe004-roundtrip-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const host = createArtifactSessionHost();
  t.after(() => host.dispose());

  // 1) Seed a real XLSX file on disk via exporter
  const seedWb = host.createSession({ artifactType: "spreadsheet", title: "Seed" });
  host.applyOps({
    sessionId: seedWb.sessionId,
    ops: [
      { type: "cell.set", cell: "A1", value: "Item" },
      { type: "cell.set", cell: "B1", value: "Cost" },
      { type: "cell.set", cell: "A2", value: "GPU" },
      { type: "cell.set", cell: "B2", value: 120 },
      { type: "cell.set", cell: "K1", value: "BeyondJ" },
      { type: "cell.set", cell: "B3", formula: "=B2*2" },
    ],
  });
  const xlsxPath = path.join(tmpDir, "existing-model.xlsx");
  const exportedXlsx = host.exportSession({ sessionId: seedWb.sessionId, format: "xlsx" });
  fs.writeFileSync(xlsxPath, Buffer.from(exportedXlsx.dataBase64, "base64"));
  host.destroySession({ sessionId: seedWb.sessionId });

  // Open existing XLSX from disk -> verify real import -> edit -> save -> destroy -> reopen
  const openedWb = host.createSession({ artifactType: "spreadsheet", title: "existing-model.xlsx", filePath: xlsxPath });
  assert.equal(openedWb.state.sheets[0].cells.A2.value, "GPU");
  assert.equal(openedWb.state.sheets[0].cells.K1.value, "BeyondJ");
  assert.equal(openedWb.state.sheets[0].cells.B3.computed, 240);

  host.applyOps({
    sessionId: openedWb.sessionId,
    ops: [{ type: "cell.set", cell: "B2", value: 300 }],
  });
  const savedWb = host.markSaved({ sessionId: openedWb.sessionId });
  assert.equal(savedWb.dirty, false);
  host.destroySession({ sessionId: openedWb.sessionId });

  const reopenedWb = host.createSession({ artifactType: "spreadsheet", title: "existing-model.xlsx", filePath: xlsxPath });
  assert.equal(reopenedWb.state.sheets[0].cells.B2.value, 300);
  assert.equal(reopenedWb.state.sheets[0].cells.B3.computed, 600);

  // External disk modification must reject markSaved with ERR_EXTERNAL_CONFLICT and keep dirty=true
  host.applyOps({ sessionId: reopenedWb.sessionId, ops: [{ type: "cell.set", cell: "C1", value: "LocalEdit" }] });
  fs.writeFileSync(xlsxPath, Buffer.concat([fs.readFileSync(xlsxPath), Buffer.from(" ")]));
  assert.throws(
    () => host.markSaved({ sessionId: reopenedWb.sessionId }),
    (err) => err.code === "ERR_EXTERNAL_CONFLICT",
  );
  assert.equal(host.getSession(reopenedWb.sessionId).dirty, true);

  // 2) Real PPTX disk import -> edit -> atomic markSaved -> destroy -> reopen
  const seedDeck = host.createSession({ artifactType: "presentation", title: "Deck" });
  host.applyOps({
    sessionId: seedDeck.sessionId,
    ops: [
      { type: "slide.updateBackground", slideId: "slide-1", background: "#1e293b" },
      { type: "element.upsert", slideId: "slide-1", element: { id: "t1", kind: "text", x: 40, y: 50, width: 400, height: 60, text: "Original Slide", fontSize: 28, color: "#ffffff" } },
      { type: "slide.setSpeakerNotes", slideId: "slide-1", speakerNotes: "Initial notes" },
    ],
  });
  const pptxPath = path.join(tmpDir, "existing-deck.pptx");
  const exportedPptx = host.exportSession({ sessionId: seedDeck.sessionId, format: "pptx" });
  fs.writeFileSync(pptxPath, Buffer.from(exportedPptx.dataBase64, "base64"));
  host.destroySession({ sessionId: seedDeck.sessionId });

  const openedDeck = host.createSession({ artifactType: "presentation", title: "existing-deck.pptx", filePath: pptxPath });
  assert.equal(openedDeck.state.slides[0].background, "#1e293b");
  assert.equal(openedDeck.state.slides[0].elements[0].text, "Original Slide");
  assert.equal(openedDeck.state.slides[0].speakerNotes, "Initial notes");

  host.applyOps({
    sessionId: openedDeck.sessionId,
    ops: [{ type: "slide.setSpeakerNotes", slideId: "slide-1", speakerNotes: "Persisted presenter notes" }],
  });
  host.markSaved({ sessionId: openedDeck.sessionId });
  host.destroySession({ sessionId: openedDeck.sessionId });

  const reopenedDeck = host.createSession({ artifactType: "presentation", title: "existing-deck.pptx", filePath: pptxPath });
  assert.equal(reopenedDeck.state.slides[0].speakerNotes, "Persisted presenter notes");

  // 3) RFC-4180 TSV & multiline quoted CSV import with >200x40 support and TSV write-back
  const tsvPath = path.join(tmpDir, "table.tsv");
  fs.writeFileSync(tsvPath, 'name\tnote\nalpha\t"line1\nline2 ""q"""\n', "utf8");
  const tsvSess = host.createSession({ artifactType: "spreadsheet", title: "table.tsv", filePath: tsvPath });
  assert.equal(tsvSess.state.sheets[0].cells.A2.value, "alpha");
  assert.equal(tsvSess.state.sheets[0].cells.B2.value, 'line1\nline2 "q"');
  host.applyOps({ sessionId: tsvSess.sessionId, ops: [{ type: "cell.set", cell: "B2", value: "updated" }] });
  host.markSaved({ sessionId: tsvSess.sessionId });
  assert.ok(fs.readFileSync(tsvPath, "utf8").includes("alpha\tupdated"));

  assert.equal(parseDelimitedRecords("a\tb\n1\t2\n", "\t")[1][1], "2");
  const bigRows = Array.from({ length: 225 }, (_, r) => Array.from({ length: 45 }, (_, c) => `V${r + 1}_${c + 1}`).join(",")).join("\n");
  const bigState = buildSpreadsheetStateFromDelimited(bigRows, ",", "Big");
  assert.equal(bigState.sheets[0].cells.AS225.value, "V225_45");
});

test("AUDIT261205-FE-004: shared strings preserve empty positions and reject missing or broken references", (t) => {
  const host = require("../../artifact-session-host").createArtifactSessionHost();
  t.after(() => host.dispose());
  const { buildBoundedZipBuffer } = require("../../crash-reporter");
  function open(index, strings) {
    const files = {
      "xl/workbook.xml": '<workbook><sheets><sheet name="Data" r:id="sheet"/></sheets></workbook>',
      "xl/_rels/workbook.xml.rels": '<Relationships><Relationship Id="sheet" Type="test/worksheet" Target="worksheets/data.xml"/></Relationships>',
      "xl/worksheets/data.xml": `<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>${index}</v></c></row></sheetData></worksheet>`,
    };
    if (strings) files["xl/sharedStrings.xml"] = strings;
    const { buffer } = buildBoundedZipBuffer(Object.entries(files).map(([name, xml]) => ({ name, data: Buffer.from(xml) })));
    return host.createSession({ artifactType: "spreadsheet", sourceFormat: "xlsx", sourceBytesBase64: buffer.toString("base64") }).state.sheets[0].cells.A1.value;
  }
  const table = '<sst><si/><si><r><t>A&amp;</t></r><r><t>B</t></r><rPh><t>phonetic</t></rPh></si></sst>';
  assert.equal(open(1, table), "A&B");
  for (const [index, xml] of [[0, null], [1, table.slice(0, -1)], [2, table], ["1x", table]]) {
    assert.throws(() => open(index, xml), { code: "ERR_IMPORT_FAILED" });
  }
});

for (const [artifactType, format, edit] of [
  ["spreadsheet", "xlsx", { type: "cell.set", cell: "A1", value: "Local edit" }],
  ["presentation", "pptx", { type: "slide.setSpeakerNotes", slideId: "slide-1", speakerNotes: "Local edit" }],
]) {
  const logo = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
  const link = "https://example.org/logo.png";
  const graphics = [
    { id: "local", kind: "image", src: logo },
    { id: "linked", kind: "image", src: link },
    { id: "sales", kind: "chart", chartType: "bar", series: [{ values: [1, 2] }] },
  ].map(element => format === "pptx"
    ? { type: "element.upsert", slideId: "slide-1", element }
    : element.kind === "chart"
      ? { type: "chart.upsert", chart: { ...element, type: element.chartType } }
      : { type: "object.upsert", object: element });
  if (format === "xlsx") {
    for (const anchor of ["oneCellAnchor", "absoluteAnchor"]) {
      test(`FE-004 imports and resaves images and charts at ${anchor} offsets`, (t) => {
        const host = require("../../artifact-session-host").createArtifactSessionHost();
        t.after(() => host.dispose());
        const { sessionId } = host.createSession({ artifactType });
        host.applyOps({ sessionId, ops: graphics });
        const bytes = require("node:child_process").execFileSync(process.env.MINICODE_TEST_PYTHON || "python3", ["-c",
          `import io, re, sys, zipfile
out = io.BytesIO()
with zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())) as src, zipfile.ZipFile(out, "w") as dst:
    for name in src.namelist():
        data = src.read(name)
        if name == "xl/drawings/drawing1.xml":
            pos = b'<xdr:pos x="647700" y="219075"/>' if sys.argv[1] == 'absoluteAnchor' else b'<xdr:from><xdr:col>1</xdr:col><xdr:colOff>38100</xdr:colOff><xdr:row>1</xdr:row><xdr:rowOff>28575</xdr:rowOff></xdr:from>'
            data = re.sub(b'<xdr:from>.*?</xdr:to>', pos + b'<xdr:ext cx="381000" cy="257175"/>', data, flags=re.S)
            data = data.replace(b'twoCellAnchor', sys.argv[1].encode())
        dst.writestr(name, data)
sys.stdout.buffer.write(out.getvalue())`, anchor,
        ], { input: Buffer.from(host.exportSession({ sessionId, format }).dataBase64, "base64") });
        let sourceBytesBase64 = bytes.toString("base64");
        for (let pass = 0; pass < 2; pass++) {
          const imported = host.createSession({ artifactType, sourceBytesBase64 });
          const sheet = imported.state.sheets[0];
          assert.deepEqual(sheet.objects.map(item => item.src), [logo, link]);
          assert.equal(sheet.charts.length, 1);
          for (const item of [...sheet.objects, ...sheet.charts]) {
            assert.deepEqual(item.position, { x: 68, y: 23, width: 40, height: 27 });
          }
          sourceBytesBase64 = host.exportSession({ sessionId: imported.sessionId, format }).dataBase64;
        }
      });
      test(`FE-004 preserves custom grid and small graphics at ${anchor} offsets`, (t) => {
        const host = require("../../artifact-session-host").createArtifactSessionHost();
        t.after(() => host.dispose());
        const { sessionId } = host.createSession({ artifactType });
        host.applyOps({ sessionId, ops: graphics });
        const bytes = require("node:child_process").execFileSync(process.env.MINICODE_TEST_PYTHON || "python3", ["-c",
          `import io, re, sys, zipfile
out = io.BytesIO()
with zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())) as src, zipfile.ZipFile(out, "w") as dst:
    for name in src.namelist():
        data = src.read(name)
        if name == "xl/worksheets/sheet1.xml":
            data = data.replace(b'<sheetData>', b'<cols><col min="1" max="1" width="24" customWidth="1"/></cols><sheetData><row r="1" ht="30" customHeight="1"/>')
        if name == "xl/drawings/drawing1.xml":
            pos = b'<xdr:pos x="647700" y="219075"/>' if sys.argv[1] == 'absoluteAnchor' else b'<xdr:from><xdr:col>1</xdr:col><xdr:colOff>38100</xdr:colOff><xdr:row>1</xdr:row><xdr:rowOff>28575</xdr:rowOff></xdr:from>'
            data = re.sub(b'<xdr:from>.*?</xdr:to>', pos + b'<xdr:ext cx="95250" cy="47625"/>', data, flags=re.S)
            data = data.replace(b'twoCellAnchor', sys.argv[1].encode())
        dst.writestr(name, data)
sys.stdout.buffer.write(out.getvalue())`, anchor,
        ], { input: Buffer.from(host.exportSession({ sessionId, format }).dataBase64, "base64") });
        let sourceBytesBase64 = bytes.toString("base64");
        for (let pass = 0; pass < 2; pass++) {
          const imported = host.createSession({ artifactType, sourceBytesBase64 });
          const sheet = imported.state.sheets[0];
          assert.deepEqual(sheet.objects.map(item => item.src), [logo, link]);
          assert.equal(sheet.charts.length, 1);
          assert.equal(sheet.rowHeights[1], 30);
          assert.equal(sheet.columnWidths.A, 24);
          for (const item of [...sheet.objects, ...sheet.charts]) {
            assert.deepEqual(item.position, { x: 68, y: anchor === "absoluteAnchor" ? 23 : 43, width: 10, height: 5 });
          }
          host.applyOps({ sessionId: imported.sessionId, ops: [
            { type: "chart.upsert", chart: { ...sheet.charts[0], title: "Updated" } },
            { type: "object.upsert", object: { ...sheet.objects[0], alt: "Updated" } },
          ] });
          sourceBytesBase64 = host.exportSession({ sessionId: imported.sessionId, format }).dataBase64;
          const xml = require("node:child_process").execFileSync(process.env.MINICODE_TEST_PYTHON || "python3", ["-c",
            'import io, sys, zipfile; sys.stdout.buffer.write(zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())).read("xl/drawings/drawing1.xml"))',
          ], { input: Buffer.from(sourceBytesBase64, "base64"), encoding: "utf8" });
          assert.equal(xml.split("<xdr:" + anchor + ">").length - 1, 3);
          assert.equal(xml.split('<xdr:ext cx="95250" cy="47625"/>').length - 1, 3);
          const marker = anchor === "absoluteAnchor" ? '<xdr:pos x="647700" y="219075"/>' : '<xdr:col>1</xdr:col><xdr:colOff>38100</xdr:colOff><xdr:row>1</xdr:row><xdr:rowOff>28575</xdr:rowOff>';
          assert.equal(xml.split(marker).length - 1, 3);
          const moved = { x: 5, y: 38, width: 10, height: 5 };
          host.applyOps({ sessionId: imported.sessionId, ops: [
            { type: "chart.upsert", chart: { ...sheet.charts[0], position: moved } },
          ] });
          const changed = host.exportSession({ sessionId: imported.sessionId, format });
          const reopened = host.createSession({ artifactType, sourceBytesBase64: changed.dataBase64 });
          assert.deepEqual(reopened.state.sheets[0].charts[0].position, moved);
        }
      });
    }
  }
  for (const damage of ["missing chart", "broken chart", "missing image", "empty image", "missing graphic relationships", "missing body", "duplicate body",
    "empty disk file", "empty preview", "missing part", "missing relationship", "wrong target", "broken manifest", "broken XML", "duplicate reference", ...(format === "pptx" ? ["missing notes", "broken notes"] : ["missing drawing", "broken drawing", "missing drawing relationship"])]) {
    test(`AUDIT261205-FE-004: ${format} rejects ${damage} before registering an editable session`, (t) => {
      const host = require("../../artifact-session-host").createArtifactSessionHost();
      t.after(() => host.dispose());
      const dir = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "import-"));
      t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
      const filePath = path.join(dir, `source.${format}`);
      const { sessionId } = host.createSession({ artifactType, filePath });
      host.applyOps({ sessionId, ops: [edit, ...graphics, format === "xlsx"
        ? { type: "sheet.add", sheetId: "sheet-2", name: "Second" }
        : { type: "slide.add", slideId: "slide-2" }] });
      const valid = Buffer.from(host.exportSession({ sessionId, format }).dataBase64, "base64");
      let bytes = damage === "empty disk file" ? Buffer.alloc(0) : Buffer.from(valid);
      if (damage === "missing part") {
        // Rename just the second part in the ZIP directory, leaving the first readable.
        const offset = bytes.lastIndexOf(format === "xlsx" ? "xl/worksheets/sheet2.xml" : "ppt/slides/slide2.xml");
        assert.ok(offset > 0);
        bytes[offset] = 95;
      }
      if (!["empty preview", "empty disk file", "missing part"].includes(damage)) {
        // Repack so the ZIP directory and checksums are valid even when the XML is not.
        bytes = require("node:child_process").execFileSync(process.env.MINICODE_TEST_PYTHON || "python3", ["-c",
          `import io, sys, zipfile
damage, fmt = sys.argv[1:]
book = fmt == "xlsx"
main = "xl/workbook.xml" if book else "ppt/presentation.xml"
rels = "xl/_rels/workbook.xml.rels" if book else "ppt/_rels/presentation.xml.rels"
part = "xl/worksheets/sheet2.xml" if book else "ppt/slides/slide2.xml"
out = io.BytesIO()
with zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())) as src, zipfile.ZipFile(out, "w") as dst:
    for name in src.namelist():
        data = src.read(name)
        if name == part and damage in ("missing body", "duplicate body"):
            tag = b"sheetData" if book else b"p:spTree"
            if damage == "missing body": data = data.replace(tag, b"omitted")
            else: data = data.replace(b"<" + tag + b">", b"<" + tag + b"/><" + tag + b">")
        if name.endswith("/charts/chart1.xml"):
            if damage == "missing chart": continue
            if damage == "broken chart": data = data.rstrip()[:-1]
        if name.endswith("/media/image1.png"):
            if damage == "missing image": continue
            if damage == "empty image": data = b""
        if name == "xl/drawings/drawing1.xml":
            if damage == "missing drawing": continue
            if damage == "broken drawing": data = data.rstrip()[:-1]
        if damage == "missing drawing relationship" and name == "xl/worksheets/_rels/sheet1.xml.rels": continue
        if damage == "missing graphic relationships" and name in ("xl/drawings/_rels/drawing1.xml.rels", "ppt/slides/_rels/slide1.xml.rels"): continue
        if name == "ppt/notesSlides/notesSlide1.xml":
            if damage == "missing notes": continue
            if damage == "broken notes": data = data.rstrip()[:-1]
        if name == rels and damage == "missing relationship": data = data.replace(b'Id="rId2"', b'Id="unrelated"')
        if name == rels and damage == "wrong target": data = data.replace(part.split("/",1)[1].encode(), main.split("/")[1].encode())
        if name == main and damage == "duplicate reference": data = data.replace(b'r:id="rId2"', b'r:id="rId1"')
        if (name == main and damage == "broken manifest") or (name == part and damage == "broken XML"): data = data.rstrip()[:-1]
        dst.writestr(name, data)
sys.stdout.buffer.write(out.getvalue())`, damage, format,
        ], { input: valid });
      }
      fs.writeFileSync(filePath, bytes);
      const options = { sessionId: "import", artifactType, filePath };
      assert.throws(() => host.createSession({ ...options, sourceBytesBase64: damage === "empty preview" ? "" : undefined }),
        { code: "ERR_IMPORT_FAILED" });
      assert.deepEqual(fs.readFileSync(filePath), bytes);
      fs.writeFileSync(filePath, valid);
      const { state } = host.createSession(options);
      assert.equal((state.sheets ?? state.slides).length, 2);
      const items = state.sheets?.[0].objects ?? state.slides[0].elements;
      assert.deepEqual(items.filter(item => item.kind === "image").map(item => item.src), [logo, link]);
      assert.equal((state.sheets?.[0].charts ?? items.filter(item => item.kind === "chart")).length, 1);
    });
  }
  for (const failure of ["readonly", "EIO", "EACCES", "deleted", "changed", "changed during staging"]) {
    test(`AUDIT261205-FE-004: ${format} retains edits on ${failure} and can export and retry`, async (t) => {
      const { createArtifactSessionHost } = require("../../artifact-session-host");
      const dir = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "save-"));
      t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
      const host = createArtifactSessionHost();
      t.after(() => host.dispose());
      const seed = host.createSession({ artifactType });
      const sourceBytesBase64 = host.exportSession({ sessionId: seed.sessionId, format }).dataBase64;
      const filePath = path.join(dir, `source.${format}`);
      const original = Buffer.from(sourceBytesBase64, "base64");
      fs.writeFileSync(filePath, original);
      const { sessionId } = host.createSession({ artifactType, filePath, sourceBytesBase64 });
      host.applyOps({ sessionId, ops: [edit] });
      const edited = host.getSession(sessionId);
      const saves = [];
      host.onEvent((event) => { if (event.event === "session.saved") saves.push(event); });
      const external = Buffer.concat([original, Buffer.from("outside")]);
      let expectedCode = "ERR_EXTERNAL_CONFLICT";
      let hook;
      if (failure === "readonly") {
        expectedCode = "ERR_SAVE_FAILED";
        fs.chmodSync(filePath, 0o444);
      } else if (failure === "deleted") fs.unlinkSync(filePath);
      else if (failure === "changed") fs.writeFileSync(filePath, external);
      else if (failure === "changed during staging") {
        const write = fs.writeFileSync;
        hook = t.mock.method(fs, "writeFileSync", (target, ...args) => {
          write(target, ...args);
          if (typeof target === "string" && target.endsWith(".tmp")) write(filePath, external);
        });
      } else {
        expectedCode = "ERR_SAVE_FAILED";
        const read = fs.readFileSync;
        hook = t.mock.method(fs, "readFileSync", (target, ...args) => {
          if (target === filePath) throw Object.assign(new Error(failure), { code: failure });
          return read(target, ...args);
        });
      }
      try {
        assert.throws(() => host.markSaved({ sessionId }), { code: expectedCode });
      } finally {
        hook?.mock.restore();
        if (failure === "readonly") fs.chmodSync(filePath, 0o600);
      }
      assert.deepEqual(fs.readdirSync(dir), failure === "deleted" ? [] : [path.basename(filePath)]);
      if (failure !== "deleted") assert.deepEqual(fs.readFileSync(filePath), failure.startsWith("changed") ? external : original);
      assert.equal(saves.length, 0);
      assert.equal(edited.dirty, true);
      assert.deepEqual(host.getSession(sessionId), edited);
      const exported = host.exportSession({ sessionId, format });
      assert.ok(exported.sizeBytes > 0);
      fs.writeFileSync(filePath, original);
      assert.equal(host.markSaved({ sessionId }).dirty, false);
      assert.equal(saves.length, 1);
      const reopened = host.createSession({ artifactType, filePath });
      assert.equal(format === "xlsx" ? reopened.state.sheets[0].cells.A1.value : reopened.state.slides[0].speakerNotes, "Local edit");
    });
  }
}

function createCsvSaveFixture(t) {
  const { createArtifactSessionHost } = require("../../artifact-session-host");
  const dir = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "csv-save-"));
  const host = createArtifactSessionHost();
  t.after(async () => {
    try { await host.dispose(); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  const saved = [];
  host.onEvent((event) => { if (event.event === "session.saved") saved.push(event.sessionId); });
  return {
    dir, host, saved,
    open: (filePath) => host.createSession({ artifactType: "spreadsheet", filePath }),
    edit: (sessionId, value) => host.applyOps({ sessionId, ops: [{ type: "cell.set", cell: "A1", value }] }),
  };
}

test("FE-004 acknowledges unchanged CSV bytes and only publishes a missing copy", (t) => {
  const { dir, host, saved, open, edit } = createCsvSaveFixture(t);
  const filePath = path.join(dir, "original.csv");
  fs.writeFileSync(filePath, "original\n");
  const original = fs.statSync(filePath, { bigint: true });
  const { sessionId } = open(filePath);
  edit(sessionId, "temporary");
  edit(sessionId, "original");
  const before = host.getSession(sessionId);
  assert.equal(before.dirty, true);

  const result = host.markSaved({ sessionId, expectedRevision: before.revision });
  assert.equal(result.dirty, false);
  assert.equal(result.lastSavedRevision, before.revision);
  assert.deepEqual(saved, [sessionId]);
  assert.deepEqual(fs.readdirSync(dir), ["original.csv"]);
  const preserved = fs.statSync(filePath, { bigint: true });
  assert.equal(preserved.ino, original.ino);
  assert.equal(preserved.mtimeNs, original.mtimeNs);
  assert.equal(fs.readFileSync(filePath, "utf8"), "original\n");

  fs.unlinkSync(filePath);
  assert.throws(() => host.markSaved({ sessionId }), { code: "ERR_EXTERNAL_CONFLICT" });
  assert.deepEqual(saved, [sessionId]);
  const copyPath = path.join(dir, "copy.csv");
  assert.equal(host.markSaved({ sessionId, filePath: copyPath }).filePath, copyPath);
  assert.deepEqual(fs.readdirSync(dir), ["copy.csv"]);
  assert.equal(fs.readFileSync(copyPath, "utf8"), "original\n");
});

test("FE-004 unchanged CSV saves preserve a write after reading the baseline", (t) => {
  const { dir, host, saved, open, edit } = createCsvSaveFixture(t);
  const filePath = path.join(dir, "shared.csv");
  fs.writeFileSync(filePath, "original\n");
  const unchanged = open(filePath).sessionId;
  const writer = open(filePath).sessionId;
  edit(writer, "winner");
  const read = fs.readFileSync;
  let interleaved = false;
  const hook = t.mock.method(fs, "readFileSync", (target, ...args) => {
    const bytes = read(target, ...args);
    if (!interleaved && target === filePath) {
      interleaved = true;
      host.markSaved({ sessionId: writer });
    }
    return bytes;
  });
  try {
    assert.equal(host.markSaved({ sessionId: unchanged }).dirty, false);
  } finally {
    hook.mock.restore();
  }
  assert.equal(interleaved, true);
  assert.equal(fs.readFileSync(filePath, "utf8"), "winner\n");
  assert.deepEqual(saved, [writer, unchanged]);
  assert.deepEqual(fs.readdirSync(dir), ["shared.csv"]);

  edit(unchanged, "draft");
  const stale = host.getSession(unchanged);
  assert.equal(stale.dirty, true);
  assert.throws(() => host.markSaved({ sessionId: unchanged }), { code: "ERR_EXTERNAL_CONFLICT" });
  assert.deepEqual(host.getSession(unchanged), stale);
  assert.deepEqual(saved, [writer, unchanged]);
  assert.equal(open(filePath).state.sheets[0].cells.A1.value, "winner");
  const draft = host.exportSession({ sessionId: unchanged, format: "csv" });
  assert.equal(Buffer.from(draft.dataBase64, "base64").toString(), "draft\n");
});

const fileSymlinkOptions = { skip: process.platform === "win32" };

test("FE-004 writes a CSV through its symbolic link and keeps both sessions on the same file", fileSymlinkOptions, (t) => {
  const { dir, host, saved, open, edit } = createCsvSaveFixture(t);
  const dataDir = path.join(dir, "data");
  fs.mkdirSync(dataDir);
  const target = path.join(dataDir, "original.csv");
  const alias = path.join(dir, "alias.csv");
  const link = path.relative(dir, target);
  fs.writeFileSync(target, "original\n", { mode: 0o600 });
  fs.symlinkSync(link, alias, "file");
  const linkIno = fs.lstatSync(alias).ino;
  const viaAlias = open(alias);
  const direct = open(target);
  assert.equal(viaAlias.state.sheets[0].cells.A1.value, "original");

  edit(viaAlias.sessionId, "winner");
  const receipt = host.markSaved({ sessionId: viaAlias.sessionId });
  assert.equal(receipt.filePath, alias);
  assert.equal(receipt.lastSavedRevision, 2);
  assert.equal(receipt.dirty, false);
  assert.equal(fs.readlinkSync(alias), link);
  assert.equal(fs.lstatSync(alias).ino, linkIno);
  assert.equal(fs.readFileSync(target, "utf8"), "winner\n");
  assert.equal(fs.statSync(target).mode & 0o777, 0o600);
  assert.equal(open(target).state.sheets[0].cells.A1.value, "winner");

  edit(direct.sessionId, "draft");
  const draft = host.getSession(direct.sessionId);
  assert.throws(() => host.markSaved({ sessionId: direct.sessionId }), { code: "ERR_EXTERNAL_CONFLICT" });
  assert.deepEqual(host.getSession(direct.sessionId), draft);
  assert.equal(fs.readFileSync(target, "utf8"), "winner\n");
  assert.deepEqual(saved, [viaAlias.sessionId]);
  assert.deepEqual(fs.readdirSync(dir).sort(), ["alias.csv", "data"]);
  assert.deepEqual(fs.readdirSync(dataDir), ["original.csv"]);
});

for (const change of ["before save", "during staging", "after reading the baseline"]) {
  test(`FE-004 keeps a CSV draft when a link points at a different file ${change}`, fileSymlinkOptions, (t) => {
    const { dir, host, saved, open, edit } = createCsvSaveFixture(t);
    const original = path.join(dir, "original.csv");
    const other = path.join(dir, "other.csv");
    const alias = path.join(dir, "alias.csv");
    const baseline = "original\n";
    fs.writeFileSync(original, baseline);
    fs.writeFileSync(other, baseline);
    fs.symlinkSync(original, alias, "file");
    // The preview entry supplies its own import bytes.
    const { sessionId } = change === "before save" ? open(alias) : host.createSession({
      artifactType: "spreadsheet", filePath: alias, sourceBytesBase64: Buffer.from(baseline).toString("base64"),
    });
    edit(sessionId, "draft");
    if (change === "after reading the baseline") edit(sessionId, "original");
    const draft = host.getSession(sessionId);
    const retarget = () => { fs.unlinkSync(alias); fs.symlinkSync(other, alias, "file"); };
    const write = fs.writeFileSync;
    let hook;
    if (change === "before save") retarget();
    else if (change === "during staging") {
      hook = t.mock.method(fs, "writeFileSync", (file, ...args) => {
        write(file, ...args);
        if (String(file).endsWith(".tmp")) retarget();
      });
    } else {
      const read = fs.readFileSync;
      hook = t.mock.method(fs, "readFileSync", (file, ...args) => {
        const bytes = read(file, ...args);
        if (file === original || file === alias) retarget();
        return bytes;
      });
    }
    try {
      assert.throws(() => host.markSaved({ sessionId }), { code: "ERR_EXTERNAL_CONFLICT" });
    } finally {
      hook?.mock.restore();
    }
    assert.equal(fs.readlinkSync(alias), other);
    assert.equal(fs.readFileSync(original, "utf8"), baseline);
    assert.equal(fs.readFileSync(other, "utf8"), baseline);
    assert.deepEqual(host.getSession(sessionId), draft);
    assert.deepEqual(saved, []);
    assert.deepEqual(fs.readdirSync(dir).sort(), ["alias.csv", "original.csv", "other.csv"]);
  });
}

test("FE-004 saves a CSV draft as a copy after the symbolic link target is deleted", fileSymlinkOptions, (t) => {
  const { dir, host, saved, open, edit } = createCsvSaveFixture(t);
  const target = path.join(dir, "original.data");
  const alias = path.join(dir, "alias.csv");
  const copy = path.join(dir, "copy.csv");
  fs.writeFileSync(target, "original\n");
  fs.symlinkSync(target, alias, "file");
  const { sessionId } = open(alias);
  assert.equal(host.getSession(sessionId).state.sheets[0].cells.A1.value, "original");
  edit(sessionId, "draft");
  const draft = host.getSession(sessionId);

  fs.unlinkSync(target);
  assert.throws(() => host.markSaved({ sessionId }), { code: "ERR_EXTERNAL_CONFLICT" });
  assert.deepEqual(host.getSession(sessionId), draft);
  assert.deepEqual(saved, []);
  assert.deepEqual(fs.readdirSync(dir), ["alias.csv"]);

  const receipt = host.markSaved({ sessionId, filePath: copy });
  assert.equal(receipt.filePath, copy);
  assert.equal(receipt.dirty, false);
  assert.equal(fs.readlinkSync(alias), target);
  assert.equal(fs.readFileSync(copy, "utf8"), "draft\n");
  edit(sessionId, "next");
  assert.equal(host.markSaved({ sessionId }).dirty, false);
  assert.equal(fs.readFileSync(copy, "utf8"), "next\n");
  assert.deepEqual(fs.readdirSync(dir).sort(), ["alias.csv", "copy.csv"]);
  assert.deepEqual(saved, [sessionId, sessionId]);
});

test("FE-004 does not publish a new CSV when its directory link changes during staging", fileSymlinkOptions, (t) => {
  const { dir, host, saved, open, edit } = createCsvSaveFixture(t);
  const firstDir = path.join(dir, "first");
  const secondDir = path.join(dir, "second");
  const alias = path.join(dir, "alias");
  const filePath = path.join(alias, "new.csv");
  fs.mkdirSync(firstDir);
  fs.mkdirSync(secondDir);
  fs.symlinkSync(firstDir, alias, "dir");
  const { sessionId } = open(filePath);
  edit(sessionId, "draft");
  const draft = host.getSession(sessionId);

  const write = fs.writeFileSync;
  const hook = t.mock.method(fs, "writeFileSync", (file, ...args) => {
    write(file, ...args);
    if (String(file).endsWith(".tmp")) {
      assert.equal(path.dirname(file), firstDir);
      fs.unlinkSync(alias);
      fs.symlinkSync(secondDir, alias, "dir");
    }
  });
  try {
    assert.throws(() => host.markSaved({ sessionId }), { code: "ERR_EXTERNAL_CONFLICT" });
  } finally {
    hook.mock.restore();
  }
  assert.equal(fs.readlinkSync(alias), secondDir);
  assert.deepEqual(host.getSession(sessionId), draft);
  assert.deepEqual(saved, []);
  assert.deepEqual(fs.readdirSync(firstDir), []);
  assert.deepEqual(fs.readdirSync(secondDir), []);

  assert.equal(host.markSaved({ sessionId }).filePath, filePath);
  assert.equal(fs.readFileSync(path.join(secondDir, "new.csv"), "utf8"), "draft\n");
  assert.deepEqual(saved, [sessionId]);
});

test("FE-004 first CSV save protects files created after open and still allows explicit force", (t) => {
  const { dir, host, saved, open } = createCsvSaveFixture(t);
  const filePath = path.join(dir, "new.csv");
  const { sessionId } = open(filePath);
  const pristine = host.getSession(sessionId);
  fs.writeFileSync(filePath, "outside\n");
  assert.throws(() => host.markSaved({ sessionId }), { code: "ERR_EXTERNAL_CONFLICT" });
  assert.deepEqual(host.getSession(sessionId), pristine);
  assert.equal(fs.readFileSync(filePath, "utf8"), "outside\n");
  assert.deepEqual(fs.readdirSync(dir), ["new.csv"]);
  assert.deepEqual(saved, []);

  host.markSaved({ sessionId, force: true });
  assert.equal(fs.statSync(filePath).size, 0);
  assert.deepEqual(saved, [sessionId]);
  assert.deepEqual(fs.readdirSync(dir), ["new.csv"]);
});

for (const initiallyEmpty of [false, true]) {
  const start = initiallyEmpty ? "an existing empty file" : "an absent file";
  test("FE-004 first CSV save protects the winning session for " + start, async (t) => {
    const { dir, host, saved, open, edit } = createCsvSaveFixture(t);
    const { sendArtifactSessionRpc } = require("../../artifact-session-host");
    const filePath = path.join(dir, "shared.csv");
    if (initiallyEmpty) fs.writeFileSync(filePath, "");
    const first = open(filePath).sessionId;
    const second = open(filePath).sessionId;
    const { socketPath, tokens, generation } = await host.start();
    const save = (sessionId) => sendArtifactSessionRpc({
      socketPath, token: tokens.viewer, generation, method: "session.markSaved", params: { sessionId },
    });

    edit(first, "winner_A");
    const firstSaved = await save(first);
    assert.equal(firstSaved.lastSavedRevision, firstSaved.revision);
    assert.equal(firstSaved.dirty, false);
    const winnerBytes = fs.readFileSync(filePath);
    assert.deepEqual(winnerBytes, Buffer.from(initiallyEmpty ? "winner_A" : "winner_A\n"));

    for (const hasEdits of [false, true]) {
      if (hasEdits) edit(second, "writer_B");
      const before = host.getSession(second);
      assert.equal(before.dirty, hasEdits);
      await assert.rejects(save(second), { code: "ERR_EXTERNAL_CONFLICT" });
      assert.deepEqual(host.getSession(second), before);
      assert.deepEqual(fs.readFileSync(filePath), winnerBytes);
      assert.deepEqual(fs.readdirSync(dir), ["shared.csv"]);
      assert.deepEqual(saved, [first]);
    }

    const reopened = open(filePath);
    assert.equal(reopened.state.sheets[0].cells.A1.value, "winner_A");
    edit(reopened.sessionId, "next_A");
    assert.equal((await save(reopened.sessionId)).dirty, false);
    assert.equal(fs.readFileSync(filePath, "utf8"), initiallyEmpty ? "next_A" : "next_A\n");
    assert.deepEqual(saved, [first, reopened.sessionId]);
  });
}

for (const [target, saveCopy, linkUnavailable] of [
  ["the original absent path", false, false],
  ["a new copy", true, false],
  ["a filesystem without hard links", false, true],
]) {
  test("FE-004 first CSV save protects a late arrival when publishing to " + target, (t) => {
    const { dir, host, saved, open, edit } = createCsvSaveFixture(t);
    const targetPath = path.join(dir, "target.csv");
    const sourcePath = saveCopy ? path.join(dir, "source.csv") : targetPath;
    if (saveCopy) fs.writeFileSync(sourcePath, "imported\n");
    const { sessionId } = open(sourcePath);
    edit(sessionId, "local");
    const before = host.getSession(sessionId);
    const save = () => host.markSaved({ sessionId, filePath: targetPath, expectedRevision: before.revision });
    const files = saveCopy ? ["source.csv", "target.csv"] : ["target.csv"];
    assert.throws(() => host.markSaved({ sessionId, filePath: targetPath, expectedRevision: before.revision - 1 }), {
      code: "ERR_REVISION_CONFLICT",
    });
    assert.equal(fs.existsSync(targetPath), false);

    if (linkUnavailable) {
      t.mock.method(fs, "linkSync", () => { throw Object.assign(new Error("Hard links are unavailable"), { code: "ENOTSUP" }); });
    }

    const methods = linkUnavailable ? ["copyFileSync"] : ["renameSync", "linkSync"];
    const hooks = methods.map((method) => {
      const publish = fs[method];
      return t.mock.method(fs, method, (staged, destination, ...options) => {
        if (destination === targetPath) {
          assert.equal(fs.readFileSync(staged, "utf8"), "local\n");
          fs.writeFileSync(destination, "late\n", { flag: "wx" });
        }
        return publish(staged, destination, ...options);
      });
    });
    try {
      assert.throws(save, { code: "ERR_EXTERNAL_CONFLICT" });
    } finally {
      for (const hook of hooks) hook.mock.restore();
    }
    assert.equal(fs.readFileSync(targetPath, "utf8"), "late\n");
    assert.deepEqual(host.getSession(sessionId), before);
    assert.deepEqual(saved, []);
    assert.deepEqual(fs.readdirSync(dir).sort(), files);

    fs.unlinkSync(targetPath);
    const persisted = save();
    assert.equal(persisted.filePath, targetPath);
    assert.equal(persisted.dirty, false);
    assert.equal(persisted.lastSavedRevision, before.revision);
    assert.equal(fs.readFileSync(targetPath, "utf8"), "local\n");
    if (saveCopy) assert.equal(fs.readFileSync(sourcePath, "utf8"), "imported\n");
    assert.deepEqual(fs.readdirSync(dir).sort(), files);
    assert.deepEqual(saved, [sessionId]);
  });
}

for (const [ext, source] of [
  ["csv", '\uFEFFold,"a\nb",\r\nsecond,row\r\n\r\n'],
  ["tsv", 'old\t"a\r\nb"\rsecond\trow'],
  ["csv", "old,a\r\nb,c\nd,e\r"],
  ["csv", "old"],
]) {
  test("FE-004 preserves delimited record boundaries " + JSON.stringify(source), (t) => {
    const dir = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "records-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const host = require("../../artifact-session-host").createArtifactSessionHost();
    t.after(() => host.dispose());
    const filePath = path.join(dir, "table." + ext);
    fs.writeFileSync(filePath, source);
    const { sessionId } = host.createSession({ artifactType: "spreadsheet", filePath });
    host.applyOps({ sessionId, ops: [{ type: "cell.set", cell: "A1", value: "new" }] });
    host.markSaved({ sessionId });
    assert.deepEqual(fs.readFileSync(filePath), Buffer.from(source.replace("old", "new")));
  });
}

for (const bytes of [Buffer.from([0xc3, 0x28]), Buffer.from('name\t"unfinished\n')]) {
  test("FE-004 rejects damaged delimited input " + bytes.toString("hex"), (t) => {
    const host = require("../../artifact-session-host").createArtifactSessionHost();
    t.after(() => host.dispose());
    assert.throws(() => host.createSession({
      artifactType: "spreadsheet", sourceFormat: "tsv", sourceBytesBase64: bytes.toString("base64"),
    }), { code: "ERR_IMPORT_FAILED" });
  });
}

for (const [ext, sep] of [["csv", ","], ["tsv", "\t"]]) {
  test("FE-004 keeps untouched fields across edits and save retries in " + ext, (t) => {
    const dir = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "codes-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const host = require("../../artifact-session-host").createArtifactSessionHost();
    t.after(() => host.dispose());
    const filePath = path.join(dir, "codes." + ext);
    const source = ["old", "00123", "9007199254740993", '" 34 "', "1.00", "=2+3", '"plain"', '=E1+2'].join(sep) + '\r\n""\r\n';
    fs.writeFileSync(filePath, source);
    const { sessionId } = host.createSession({ artifactType: "spreadsheet", filePath });
    const apply = (...ops) => host.applyOps({ sessionId, ops });
    assert.throws(() => apply({ type: "cell.clear", cell: "C1" }, { type: "cell.set", cell: "!" }), { code: "ERR_INVALID_OP" });
    apply({ type: "cell.set", cell: "A1", value: "new" }, { type: "cell.style", cell: "B1", style: { bold: true } });
    fs.writeFileSync(filePath, "outside");
    assert.throws(() => host.markSaved({ sessionId }), { code: "ERR_EXTERNAL_CONFLICT" });
    assert.equal(fs.readFileSync(filePath, "utf8"), "outside");
    fs.writeFileSync(filePath, source);
    host.markSaved({ sessionId });
    const first = source.replace("old", "new");
    assert.equal(fs.readFileSync(filePath, "utf8"), first);
    apply({ type: "cell.set", cell: "E1", value: 4 }, { type: "cell.clear", cell: "G1" });
    assert.equal(host.getSession(sessionId).state.sheets[0].cells.H1.computed, 6);
    host.markSaved({ sessionId });
    assert.equal(fs.readFileSync(filePath, "utf8"), first.replace("1.00", "4").replace('"plain"', ""));
  });
}

test("FE-004 Save As cannot acknowledge changes after export", (t) => {
  const host = require("../../artifact-session-host").createArtifactSessionHost();
  t.after(() => host.dispose());
  const { sessionId } = host.createSession({ artifactType: "spreadsheet" });
  const { revision } = host.exportSession({ sessionId, format: "xlsx" });
  host.applyOps({ sessionId, ops: [{ type: "cell.set", cell: "A1", value: "later" }] });
  assert.throws(() => host.markSaved({ sessionId, expectedRevision: revision }), { code: "ERR_REVISION_CONFLICT" });
  const current = host.getSession(sessionId);
  assert.equal(current.dirty, true);
  assert.equal(host.markSaved({ sessionId, expectedRevision: current.revision }).dirty, false);
});

for (const [format, sep] of [["csv", ","], ["tsv", "\t"]]) {
  test("FE-006 keeps all sheets unsaved when a workbook cannot fit in " + format, (t) => {
    const { dir, host, saved, open } = createCsvSaveFixture(t);
    const filePath = path.join(dir, "data." + format);
    fs.writeFileSync(filePath, "original");
    const { sessionId } = open(filePath);
    host.applyOps({ sessionId, ops: [
      { type: "cell.set", cell: "A1", value: "first" },
      { type: "sheet.add", sheetId: "second", name: "Budget" },
      { type: "cell.set", sheetId: "second", cell: "A1", value: "second" },
    ] });
    const before = host.getSession(sessionId);
    const copy = path.join(dir, "copy." + format.toUpperCase());
    for (const options of [{}, { filePath: copy, force: true }]) {
      assert.throws(() => host.markSaved({ sessionId, ...options }), { code: "ERR_UNSUPPORTED_FORMAT" });
    }
    assert.equal(fs.readFileSync(filePath, "utf8"), "original");
    assert.equal(fs.existsSync(copy), false);
    assert.deepEqual(host.getSession(sessionId), before);
    assert.deepEqual(saved, []);

    const workbookPath = path.join(dir, "both.xlsx");
    assert.equal(host.markSaved({ sessionId, filePath: workbookPath }).dirty, false);
    assert.deepEqual(open(workbookPath).state.sheets.map(sheet => sheet.cells.A1.value), ["first", "second"]);
    assert.deepEqual(saved, [sessionId]);
  });

  test("FE-006 saves edited formulas and exports their computed values in " + format, (t) => {
    const host = require("../../artifact-session-host").createArtifactSessionHost();
    t.after(() => host.dispose());
    const dir = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "formula-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const filePath = path.join(dir, "calc." + format);
    fs.writeFileSync(filePath, "4" + sep + "=A1+1");
    const open = () => host.createSession({ artifactType: "spreadsheet", filePath }).sessionId;
    const sessionId = open();
    host.applyOps({ sessionId, ops: [
      { type: "cell.set", cell: "B1", formula: "=A1+2" },
      { type: "cell.set", cell: "C1", value: "=B1+1" },
    ] });
    host.markSaved({ sessionId });
    assert.equal(fs.readFileSync(filePath, "utf8"), ["4", "=A1+2", "=B1+1"].join(sep));
    const restored = open();
    host.applyOps({ sessionId: restored, ops: [{ type: "cell.set", cell: "A1", value: 7 }] });
    const out = host.exportSession({ sessionId: restored, format });
    assert.equal(Buffer.from(out.dataBase64, "base64").toString(), ["7", "9", "10"].join(sep));
  });

  test("FE-006 exports the selected sheet without rounding identifiers or saving " + format, (t) => {
    const host = require("../../artifact-session-host").createArtifactSessionHost();
    t.after(() => host.dispose());
    const source = '\uFEFFold' + sep + '00123' + sep + '9007199254740993' + sep + '=1+2\r\n"last"';
    const { sessionId } = host.createSession({ artifactType: "spreadsheet", sourceFormat: format,
      sourceBytesBase64: Buffer.from(source).toString("base64") });
    host.applyOps({ sessionId, ops: [
      { type: "cell.set", cell: "A1", value: "new" },
      { type: "sheet.add", sheetId: "other" },
      { type: "cell.set", sheetId: "other", cell: "A1", value: "a,b\tc" },
    ] });
    const before = host.getSession(sessionId);
    const read = (sheetId, ext = format) => {
      const out = host.exportSession({ sessionId, sheetId, format: ext });
      assert.equal(out.format, ext);
      const bytes = Buffer.from(out.dataBase64, "base64");
      assert.equal(bytes.length, out.sizeBytes);
      return bytes.toString("utf8");
    };
    assert.equal(read("sheet-1"), source.replace("old", "new").replace("=1+2", "3"));
    assert.equal(read("other"), '"a,b\tc"\n');
    assert.equal(read("other", format === "csv" ? "tsv" : "csv"), '"a,b\tc"\n');
    assert.throws(() => read("gone"), { code: "ERR_SHEET_NOT_FOUND" });
    assert.equal(before.dirty, true);
    assert.deepEqual(host.getSession(sessionId), before);
  });
}

test("FE-004 empty custom-height rows and adjacent blank cells survive XLSX round trips", (t) => {
  const host = require("../../artifact-session-host").createArtifactSessionHost();
  t.after(() => host.dispose());
  const artifactType = "spreadsheet";
  const seed = host.createSession({ artifactType });
  const bytes = require("node:child_process").execFileSync(process.env.MINICODE_TEST_PYTHON || "python3", ["-c",
    `import io, re, sys, zipfile
out = io.BytesIO()
with zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())) as src, zipfile.ZipFile(out, "w") as dst:
    for name in src.namelist():
        data = src.read(name)
        if name == "xl/worksheets/sheet1.xml":
            rows = b'<row r="1" ht="30"/><row r="2" ht="42"><c r="A2"/><c r="B2"><v>37</v></c></row><row r="3" ht="22"/>'
            data = re.sub(b'<sheetData>.*?</sheetData>', b'<sheetData>' + rows + b'</sheetData>', data, flags=re.S)
        dst.writestr(name, data)
sys.stdout.buffer.write(out.getvalue())`,
  ], { input: Buffer.from(host.exportSession({ sessionId: seed.sessionId }).dataBase64, "base64") });
  let sourceBytesBase64 = bytes.toString("base64");
  for (let pass = 0; pass < 2; pass++) {
    const session = host.createSession({ artifactType, sourceBytesBase64 });
    const sheet = session.state.sheets[0];
    assert.deepEqual(sheet.rowHeights, { 1: 30, 2: 42, 3: 22 });
    assert.equal(sheet.cells.B2?.value, 37);
    assert.equal(sheet.cells.A2?.value ?? null, null);
    sourceBytesBase64 = host.exportSession({ sessionId: session.sessionId }).dataBase64;
  }
});

test("FE-006 keeps numeric source text from a renderer-provided initial sheet until edited", (t) => {
  const host = require("../../artifact-session-host").createArtifactSessionHost();
  t.after(() => host.dispose());
  const { sessionId } = host.createSession({ artifactType: "spreadsheet", initialState: {
    sheets: [{ id: "sheet-1", cells: { A1: { value: 123, numericSourceText: "00123" } } }],
  } });
  const read = () => Buffer.from(host.exportSession({ sessionId, format: "csv" }).dataBase64, "base64").toString();
  assert.equal(read(), "00123\n");
  host.applyOps({ sessionId, ops: [{ type: "cell.set", cell: "A1", value: 123 }] });
  assert.equal(read(), "123\n");
});

test("Batch 7: artifact-session-host exports multi-line speakerNotes as separate <a:p> paragraphs and round-trips via parsePptxBufferToState", (t) => {
  const { execFileSync } = require("node:child_process");
  const { createArtifactSessionHost, parsePptxBufferToState } = require("../../artifact-session-host");
  const host = createArtifactSessionHost();
  t.after(() => host.dispose());

  const rawNotes = "Line 1 & <tag>\n\nLine 3 \"quoted\" 'ok'\r\nLine 4";
  const expectedNotes = "Line 1 & <tag>\n\nLine 3 \"quoted\" 'ok'\nLine 4";
  const { sessionId } = host.createSession({ artifactType: "presentation", title: "Notes Fidelity" });
  host.applyOps({
    sessionId,
    ops: [
      { type: "slide.setSpeakerNotes", slideId: "slide-1", speakerNotes: rawNotes },
      { type: "slide.add", slideId: "slide-2", speakerNotes: "" },
    ],
  });

  const exported = host.exportSession({ sessionId, format: "pptx" });
  const pptxBuf = Buffer.from(exported.dataBase64, "base64");
  const pythonBin = process.env.MINICODE_TEST_PYTHON || "python3";
  const zipInfo = JSON.parse(execFileSync(pythonBin, [
    "-c",
    [
      "import io, json, sys, zipfile",
      "with zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())) as z:",
      "  assert z.testzip() is None",
      "  names = z.namelist()",
      "  notes1 = z.read('ppt/notesSlides/notesSlide1.xml').decode('utf-8')",
      "  print(json.dumps({'names': names, 'notes1': notes1}))",
    ].join("\n"),
  ], { input: pptxBuf, encoding: "utf8" }));

  assert.equal(zipInfo.names.includes("ppt/notesSlides/notesSlide1.xml"), true);
  assert.equal(zipInfo.names.includes("ppt/notesSlides/notesSlide2.xml"), false);

  const paragraphs = zipInfo.notes1.match(/<a:p>[\s\S]*?<\/a:p>/g) || [];
  assert.deepEqual(paragraphs, [
    "<a:p><a:r><a:t>Line 1 &amp; &lt;tag&gt;</a:t></a:r></a:p>",
    "<a:p><a:r><a:t></a:t></a:r></a:p>",
    "<a:p><a:r><a:t>Line 3 &quot;quoted&quot; &apos;ok&apos;</a:t></a:r></a:p>",
    "<a:p><a:r><a:t>Line 4</a:t></a:r></a:p>",
  ]);

  const parsed = parsePptxBufferToState(pptxBuf);
  assert.equal(parsed.slides[0].speakerNotes, expectedNotes);
  assert.equal(parsed.slides[1].speakerNotes, "");

  // Also verify multi-run <a:p> stays on one line during parsePptxBufferToState
  const multiRunBuf = execFileSync(pythonBin, [
    "-c",
    [
      "import io, re, sys, zipfile",
      "out = io.BytesIO()",
      "with zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())) as src, zipfile.ZipFile(out, 'w') as dst:",
      "  for name in src.namelist():",
      "    data = src.read(name)",
      "    if name == 'ppt/notesSlides/notesSlide1.xml':",
      "      data = re.sub(rb'<a:p>.*?</a:p>', b'<a:p><a:r><a:t>Hello </a:t></a:r><a:r><a:t>&amp; World</a:t></a:r></a:p>', data, count=1, flags=re.S)",
      "    dst.writestr(name, data)",
      "sys.stdout.buffer.write(out.getvalue())",
    ].join("\n"),
  ], { input: pptxBuf });
  const parsedMultiRun = parsePptxBufferToState(multiRunBuf);
  assert.equal(parsedMultiRun.slides[0].speakerNotes, "Hello & World\n\nLine 3 \"quoted\" 'ok'\nLine 4");
});

test("Batch 7: artifact-session-host buildPresentationHtmlExport maps 4:3, 16:10, and 16:9 aspect ratios to 720, 600, and 540px heights", (t) => {
  const { createArtifactSessionHost } = require("../../artifact-session-host");
  const host = createArtifactSessionHost();
  t.after(() => host.dispose());

  const cases = [
    { ratio: "4:3", expectedHeight: 720 },
    { ratio: "16:10", expectedHeight: 600 },
    { ratio: "16:9", expectedHeight: 540 },
    { ratio: undefined, expectedHeight: 540 },
    { ratio: "21:9", expectedHeight: 540 },
  ];

  for (const [idx, entry] of cases.entries()) {
    const initialState = {
      ...(entry.ratio !== undefined ? { aspectRatio: entry.ratio } : {}),
      slides: [{
        id: "slide-1",
        background: "#f8fafc",
        elements: [{ id: "t1", kind: "text", x: 10, y: 20, width: 200, height: 60, text: `Ratio ${entry.ratio ?? "default"}` }],
        speakerNotes: "Note <1> & 2",
      }],
    };
    const { sessionId } = host.createSession({
      sessionId: `html-ratio-${idx}`,
      artifactType: "presentation",
      title: `Deck ${idx}`,
      initialState,
    });
    const exported = host.exportSession({ sessionId, format: "html" });
    assert.equal(exported.format, "html");
    assert.equal(exported.mimeType, "text/html");
    const html = Buffer.from(exported.dataBase64, "base64").toString("utf8");
    assert.match(html, new RegExp(`<section class="slide" data-index="0" style="position:relative;width:960px;height:${entry.expectedHeight}px;overflow:hidden;background:#f8fafc">`));
    assert.ok(html.includes('<aside class="notes">Note &lt;1&gt; &amp; 2</aside>'));
  }
});

test("Batch 7: artifact-session-host document block.upsert rejects stale clocks and lower tie-breaking actors with lww_stale", (t) => {
  const { createArtifactSessionHost } = require("../../artifact-session-host");
  const host = createArtifactSessionHost();
  t.after(() => host.dispose());

  const { sessionId } = host.createSession({ artifactType: "document", title: "Spec Doc" });

  const initial = host.applyOps({
    sessionId,
    actorId: "actor-b",
    ops: [{ type: "block.upsert", id: "b1", kind: "heading", text: "v10", clock: 10 }],
  });
  assert.equal(initial.results[0].applied, true);
  assert.equal(initial.results[0].blockId, "b1");

  const staleClock = host.applyOps({
    sessionId,
    actorId: "actor-z",
    ops: [{ type: "block.upsert", id: "b1", kind: "paragraph", text: "stale-v5", clock: 5 }],
  });
  assert.equal(staleClock.results[0].applied, false);
  assert.equal(staleClock.results[0].reason, "lww_stale");
  assert.deepEqual(staleClock.snapshot.state.blocks, [
    { id: "b1", text: "v10", kind: "heading", _clock: 10, _actor: "actor-b" },
  ]);

  const staleTie = host.applyOps({
    sessionId,
    actorId: "actor-a",
    ops: [{ type: "block.upsert", id: "b1", kind: "paragraph", text: "tie-lose", clock: 10 }],
  });
  assert.equal(staleTie.results[0].applied, false);
  assert.equal(staleTie.results[0].reason, "lww_stale");
  assert.equal(staleTie.snapshot.state.blocks[0].text, "v10");

  const winTie = host.applyOps({
    sessionId,
    actorId: "actor-c",
    ops: [{ type: "block.upsert", id: "b1", kind: "paragraph", text: "tie-win", clock: 10 }],
  });
  assert.equal(winTie.results[0].applied, true);
  assert.deepEqual(winTie.snapshot.state.blocks[0], {
    id: "b1",
    text: "tie-win",
    kind: "paragraph",
    _clock: 10,
    _actor: "actor-c",
  });

  const newer = host.applyOps({
    sessionId,
    actorId: "actor-a",
    ops: [{ type: "block.upsert", id: "b1", kind: "paragraph", text: "v12", clock: 12 }],
  });
  assert.equal(newer.results[0].applied, true);
  assert.deepEqual(newer.snapshot.state.blocks[0], {
    id: "b1",
    text: "v12",
    kind: "paragraph",
    _clock: 12,
    _actor: "actor-a",
  });

  assert.throws(
    () => host.applyOps({ sessionId, ops: [{ type: "block.unknown" }] }),
    (err) => err.code === "ERR_INVALID_OP",
  );
});

test("parsePptxBufferToState preserves <a:t xml:space=\"preserve\"> leading/trailing whitespace and multi-run text", () => {
  const { parsePptxBufferToState } = require("../../artifact-session-host");
  const { buildBoundedZipBuffer } = require("../../crash-reporter");
  const files = {
    "ppt/presentation.xml":
      '<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldSz cx="9144000" cy="5143500"/><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>',
    "ppt/_rels/presentation.xml.rels":
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/></Relationships>',
    "ppt/slides/slide1.xml":
      '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
      '<p:cSld><p:spTree>' +
      '<p:sp><p:nvSpPr><p:cNvPr id="2" name="tb-spaced"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>' +
      '<p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="3810000" cy="952500"/></a:xfrm></p:spPr>' +
      '<p:txBody><a:bodyPr/><a:lstStyle/>' +
      '<a:p><a:r><a:t xml:space="preserve">  Lead &amp; </a:t></a:r><a:r><a:t>mid</a:t></a:r><a:r><a:t xml:space="preserve" lang="en-US"> trail  </a:t></a:r></a:p>' +
      '<a:p><a:r><a:t xml:space="preserve"> second </a:t></a:r><a:r><a:t xml:space="preserve">line </a:t></a:r></a:p>' +
      '</p:txBody></p:sp>' +
      '<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="3" name="chart-spaced"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>' +
      '<p:xfrm><a:off x="0" y="1000000"/><a:ext cx="3810000" cy="1905000"/></p:xfrm>' +
      '<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart r:id="rIdChart"/></a:graphicData></a:graphic></p:graphicFrame>' +
      '</p:spTree></p:cSld></p:sld>',
    "ppt/slides/_rels/slide1.xml.rels":
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rIdNotes" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide1.xml"/>' +
      '<Relationship Id="rIdChart" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart" Target="../charts/chart1.xml"/>' +
      '</Relationships>',
    "ppt/notesSlides/notesSlide1.xml":
      '<p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">' +
      '<p:cSld><p:spTree><p:sp><p:txBody>' +
      '<a:p><a:r><a:t xml:space="preserve">Note </a:t></a:r><a:r><a:t xml:space="preserve">&amp; context</a:t></a:r></a:p>' +
      '<a:p><a:r><a:t xml:space="preserve">Line 2</a:t></a:r></a:p>' +
      '</p:txBody></p:sp></p:spTree></p:cSld></p:notes>',
    "ppt/charts/chart1.xml":
      '<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">' +
      '<c:chart><c:title><c:tx><c:rich><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t xml:space="preserve">Q4 </a:t></a:r><a:r><a:t xml:space="preserve">Revenue</a:t></a:r></a:p></c:rich></c:tx></c:title>' +
      '<c:plotArea><c:barChart><c:ser><c:cat><c:strLit><c:pt idx="0"><c:v>A</c:v></c:pt></c:strLit></c:cat>' +
      '<c:val><c:numLit><c:pt idx="0"><c:v>10</c:v></c:pt></c:numLit></c:val></c:ser></c:barChart></c:plotArea></c:chart></c:chartSpace>',
  };
  const { buffer } = buildBoundedZipBuffer(
    Object.entries(files).map(([name, xml]) => ({ name, data: Buffer.from(xml, "utf8") })),
  );
  const parsed = parsePptxBufferToState(buffer);
  assert.equal(parsed.slides.length, 1);
  const tb = parsed.slides[0].elements.find((el) => el.id === "tb-spaced");
  assert.ok(tb, "expected tb-spaced text element");
  assert.equal(tb.text, "  Lead & mid trail  \n second line ");
  const chart = parsed.slides[0].elements.find((el) => el.id === "chart-spaced");
  assert.ok(chart, "expected chart-spaced element");
  assert.equal(chart.title, "Q4 Revenue");
  assert.equal(parsed.slides[0].speakerNotes, "Note & context\nLine 2");
});

function readZipEntriesForTest(buffer) {
  const zlib = require("node:zlib");
  let eocdOffset = -1;
  for (let i = buffer.length - 22; i >= 0; i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  assert.ok(eocdOffset >= 0, "Missing ZIP EOCD signature");
  const cdCount = buffer.readUInt16LE(eocdOffset + 10);
  let cdOffset = buffer.readUInt32LE(eocdOffset + 16);
  const out = new Map();
  for (let i = 0; i < cdCount; i += 1) {
    assert.equal(buffer.readUInt32LE(cdOffset), 0x02014b50, "Invalid central directory header");
    const method = buffer.readUInt16LE(cdOffset + 10);
    const compSize = buffer.readUInt32LE(cdOffset + 20);
    const nameLen = buffer.readUInt16LE(cdOffset + 28);
    const extraLen = buffer.readUInt16LE(cdOffset + 30);
    const commentLen = buffer.readUInt16LE(cdOffset + 32);
    const localOffset = buffer.readUInt32LE(cdOffset + 42);
    const name = buffer.toString("utf8", cdOffset + 46, cdOffset + 46 + nameLen);
    const localNameLen = buffer.readUInt16LE(localOffset + 26);
    const localExtraLen = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const raw = buffer.subarray(dataStart, dataStart + compSize);
    out.set(name, method === 0 ? Buffer.from(raw) : zlib.inflateRawSync(raw));
    cdOffset += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

test("host PPTX and XLSX exports emit <a:t xml:space=\"preserve\"> for whitespace-sensitive text and round-trip verbatim", () => {
  const { createArtifactSessionHost, parsePptxBufferToState, parseXlsxBufferToState } = require("../../artifact-session-host");
  const host = createArtifactSessionHost();

  const pptxSession = host.createSession({
    artifactType: "presentation",
    title: "Whitespace Deck",
    initialState: {
      activeSlideId: "slide-1",
      aspectRatio: "16:9",
      slides: [
        {
          id: "slide-1",
          background: "#FFFFFF",
          speakerNotes: "plain note\n  spaced  note\twith tab ",
          elements: [
            {
              id: "tb-ws",
              kind: "text",
              x: 40,
              y: 40,
              width: 320,
              height: 120,
              text: "plain\n  lead\nmid  double\ntab\there\ntrail ",
            },
            {
              id: "sh-ws",
              kind: "shape",
              shape: "rect",
              x: 40,
              y: 180,
              width: 240,
              height: 80,
              fill: "#2563EB",
              text: "  shape  text\t",
            },
          ],
        },
      ],
    },
  });
  const pptxBuf = Buffer.from(host.exportSession({ sessionId: pptxSession.sessionId, format: "pptx" }).dataBase64, "base64");
  const pptxEntries = readZipEntriesForTest(pptxBuf);
  const slideXml = pptxEntries.get("ppt/slides/slide1.xml").toString("utf8");
  const notesXml = pptxEntries.get("ppt/notesSlides/notesSlide1.xml").toString("utf8");

  assert.ok(slideXml.includes("<a:t>plain</a:t>"));
  assert.ok(slideXml.includes('<a:t xml:space="preserve">  lead</a:t>'));
  assert.ok(slideXml.includes('<a:t xml:space="preserve">mid  double</a:t>'));
  assert.ok(slideXml.includes('<a:t xml:space="preserve">tab\there</a:t>'));
  assert.ok(slideXml.includes('<a:t xml:space="preserve">trail </a:t>'));
  assert.ok(slideXml.includes('<a:t xml:space="preserve">  shape  text\t</a:t>'));
  assert.ok(notesXml.includes("<a:t>plain note</a:t>"));
  assert.ok(notesXml.includes('<a:t xml:space="preserve">  spaced  note\twith tab </a:t>'));

  const parsedPptx = parsePptxBufferToState(pptxBuf);
  assert.equal(parsedPptx.slides[0].elements.find((e) => e.id === "tb-ws").text, "plain\n  lead\nmid  double\ntab\there\ntrail ");
  assert.equal(parsedPptx.slides[0].elements.find((e) => e.id === "sh-ws").text, "  shape  text\t");
  assert.equal(parsedPptx.slides[0].speakerNotes, "plain note\n  spaced  note\twith tab ");

  const xlsxSession = host.createSession({
    artifactType: "spreadsheet",
    title: "Whitespace Sheet",
    initialState: {
      activeSheetId: "sheet-1",
      sheets: [
        {
          id: "sheet-1",
          name: "Sheet1",
          cells: {
            A1: { value: "Cat", formula: null, computed: "Cat", style: null },
            B1: { value: "Val", formula: null, computed: "Val", style: null },
            A2: { value: "X", formula: null, computed: "X", style: null },
            B2: { value: 10, formula: null, computed: 10, style: null },
          },
          charts: [
            {
              id: "ch-ws",
              type: "bar",
              title: "  Q4  Revenue\t2026 ",
              dataRange: "A1:B2",
              series: [{ name: "Val", categories: ["X"], values: [10] }],
              position: { x: 20, y: 20, width: 320, height: 200 },
              options: {},
            },
          ],
          objects: [
            {
              id: "tb-ws",
              kind: "textbox",
              text: "  Cell  Note\tLine 1\n  Line 2  ",
              position: { x: 40, y: 240, width: 200, height: 80 },
            },
            {
              id: "tb-plain",
              kind: "textbox",
              text: "plain box",
              position: { x: 40, y: 340, width: 200, height: 40 },
            },
          ],
        },
      ],
    },
  });
  const xlsxBuf = Buffer.from(host.exportSession({ sessionId: xlsxSession.sessionId, format: "xlsx" }).dataBase64, "base64");
  const xlsxEntries = readZipEntriesForTest(xlsxBuf);
  const drawingXml = xlsxEntries.get("xl/drawings/drawing1.xml").toString("utf8");
  const chartXml = xlsxEntries.get("xl/charts/chart1.xml").toString("utf8");

  assert.ok(drawingXml.includes('<a:t xml:space="preserve">  Cell  Note\tLine 1\n  Line 2  </a:t>'));
  assert.ok(drawingXml.includes("<a:t>plain box</a:t>"));
  assert.ok(chartXml.includes('<a:t xml:space="preserve">  Q4  Revenue\t2026 </a:t>'));

  const parsedXlsx = parseXlsxBufferToState(xlsxBuf);
  const sheet = parsedXlsx.sheets[0];
  assert.equal(sheet.objects.find((o) => o.id === "tb-ws").text, "  Cell  Note\tLine 1\n  Line 2  ");
  assert.equal(sheet.objects.find((o) => o.id === "tb-plain").text, "plain box");
  assert.equal(sheet.charts[0].title, "  Q4  Revenue\t2026 ");
});

test("parseXlsxBufferToState imports spreadsheet <xdr:sp> drawing <a:t xml:space=\"preserve\"> multi-run text verbatim", () => {
  const { parseXlsxBufferToState } = require("../../artifact-session-host");
  const { buildBoundedZipBuffer } = require("../../crash-reporter");
  const files = {
    "[Content_Types].xml":
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
      '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
      '<Override PartName="/xl/drawings/drawing1.xml" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/>' +
      "</Types>",
    "_rels/.rels":
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
      "</Relationships>",
    "xl/workbook.xml":
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
      '<sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets>' +
      "</workbook>",
    "xl/_rels/workbook.xml.rels":
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
      "</Relationships>",
    "xl/worksheets/sheet1.xml":
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
      '<sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>ok</t></is></c></row></sheetData>' +
      '<drawing r:id="rIdDraw"/>' +
      "</worksheet>",
    "xl/worksheets/_rels/sheet1.xml.rels":
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rIdDraw" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/drawing1.xml"/>' +
      "</Relationships>",
    "xl/drawings/drawing1.xml":
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">' +
      '<xdr:twoCellAnchor>' +
      '<xdr:from><xdr:col>0</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>1</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from>' +
      '<xdr:to><xdr:col>3</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>4</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:to>' +
      '<xdr:sp macro="" textlink="">' +
      '<xdr:nvSpPr><xdr:cNvPr id="2" name="tb-drawing-ws"/><xdr:cNvSpPr txBox="1"/></xdr:nvSpPr>' +
      '<xdr:txBody><a:bodyPr wrap="square"/><a:lstStyle/>' +
      '<a:p><a:r><a:t xml:space="preserve">  Lead &amp; </a:t></a:r><a:r><a:t>mid</a:t></a:r><a:r><a:t xml:space="preserve" lang="en-US">  trail\t</a:t></a:r></a:p>' +
      "</xdr:txBody></xdr:sp><xdr:clientData/></xdr:twoCellAnchor>" +
      '<xdr:twoCellAnchor>' +
      '<xdr:from><xdr:col>0</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>5</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from>' +
      '<xdr:to><xdr:col>2</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>6</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:to>' +
      '<xdr:sp macro="" textlink="">' +
      '<xdr:nvSpPr><xdr:cNvPr id="3" name="cb-drawing-ws"/><xdr:cNvSpPr txBox="1"/></xdr:nvSpPr>' +
      '<xdr:txBody><a:bodyPr wrap="square"/><a:lstStyle/>' +
      '<a:p><a:r><a:t xml:space="preserve">[x]  Checked item </a:t></a:r></a:p>' +
      "</xdr:txBody></xdr:sp><xdr:clientData/></xdr:twoCellAnchor>" +
      "</xdr:wsDr>",
  };
  const { buffer } = buildBoundedZipBuffer(
    Object.entries(files).map(([name, xml]) => ({ name, data: Buffer.from(xml, "utf8") })),
  );
  const parsed = parseXlsxBufferToState(buffer);
  assert.equal(parsed.sheets.length, 1);
  const tb = parsed.sheets[0].objects.find((o) => o.id === "tb-drawing-ws");
  assert.ok(tb, "expected tb-drawing-ws textbox");
  assert.equal(tb.kind, "textbox");
  assert.equal(tb.text, "  Lead & mid  trail\t");
  const cb = parsed.sheets[0].objects.find((o) => o.id === "cb-drawing-ws");
  assert.ok(cb, "expected cb-drawing-ws checkbox");
  assert.equal(cb.kind, "checkbox");
  assert.equal(cb.checked, true);
  assert.equal(cb.label, "Checked item");
});
