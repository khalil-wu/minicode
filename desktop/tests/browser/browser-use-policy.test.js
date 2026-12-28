"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const vm = require("node:vm");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { browserUseDocument } = require("../support/browser-use-fixtures");
const { parseOriginPattern, matchesOriginPattern, permissionDocument, browserUseDecision,
  browserUseState, updateBrowserUsePermissions, readBrowserUseRequirements } = require("../../browser-use-permissions");
const { createBrowserCaptureSigner, publicBrowserCommand } = require("../../browser-command-capture");
const { assertRawCdpMethod, rawCdpSubjectUrls } = require("../../browser-cdp-policy");
const { webMcpExpression } = require("../../browser-webmcp");

test("permission patterns canonicalize origins and preserve actual wildcard scope", () => {
  assert.equal(parseOriginPattern("https://EXAMPLE.com:443").canonicalPattern, "https://example.com");
  assert.equal(parseOriginPattern("https://例子.测试").canonicalPattern, "https://xn--fsqu00a.xn--0zwm56d");
  for (const invalid of [" https://example.com", "https://example.com/path", "https://user@example.com",
    "file://example.com", "https://example.com:bad", "https://example.com#fragment"]) {
    assert.equal(parseOriginPattern(invalid), null, invalid);
  }
  assert.equal(matchesOriginPattern("https://*.example.com", "https://example.com/"), false);
  assert.equal(matchesOriginPattern("https://*.example.com", "https://one.two.example.com/"), true);
  assert.equal(matchesOriginPattern("https://**.example.com", "https://example.com/"), true);
  assert.equal(matchesOriginPattern("https://api?.example.com", "https://api1.example.com/"), true);
  assert.equal(matchesOriginPattern("https://api?.example.com", "https://api10.example.com/"), false);
  assert.equal(matchesOriginPattern("https://example.com:8443", "https://example.com/"), false);
});

test("origin denies override transfer and website-tool grants while raw CDP keeps its own gate", () => {
  const document = browserUseDocument();
  const url = "https://example.com/page";
  assert.equal(browserUseDecision(document, url, "download"), "ask");
  assert.equal(browserUseDecision(document, url, "webMcp"), "allow");
  assert.equal(browserUseDecision(document, url, "fullCdp"), "deny");
  document.fullCdpAccessEnabled = true;
  assert.equal(browserUseDecision(document, url, "fullCdp"), "ask");
  document.rules.download.allowed.push("https://example.com");
  document.origins["https://example.com"] = { access: "deny" };
  for (const resource of ["origin", "download", "upload", "webMcp", "fullCdp"]) {
    assert.equal(browserUseDecision(document, url, resource), "deny", resource);
  }
});

test("ambiguous canonical origin grants cannot bypass approval and matching denies remain authoritative", () => {
  const document = browserUseDocument();
  document.origins["https://EXAMPLE.com:443"] = { downloads: "allow" };
  document.origins["https://example.com"] = { downloads: "allow" };
  assert.equal(browserUseDecision(document, "https://example.com/file", "download"), "ask");
  document.rules.download.allowed.push("https://example.com");
  document.rules.download.denied.push("https://**.example.com");
  assert.equal(browserUseDecision(document, "https://example.com/file", "download"), "deny");
});

test("permission mutations preserve independent resources and remove an all-default exception", () => {
  let document = browserUseDocument();
  const original = structuredClone(document);
  document = updateBrowserUsePermissions(document, { operation: "preferences", iabHistoryApprovalMode: "disabled",
    fullCdpAccessEnabled: true, webMcpEnabled: false });
  assert.deepEqual(original, browserUseDocument());
  assert.equal(browserUseDecision(document, "", "history"), "deny");
  assert.equal(browserUseDecision(document, "https://example.com", "webMcp"), "deny");
  assert.equal(browserUseDecision(document, "https://example.com", "fullCdp"), "ask");
  document = updateBrowserUsePermissions(document, { operation: "site", origin: "https://EXAMPLE.com:443",
    values: { origin: "ask", download: "block", upload: "allow", webMcp: "allow", fullCdp: "allow" } });
  assert.deepEqual(browserUseState(document).sites[0], { origin: "https://example.com",
    values: { origin: "ask", download: "block", upload: "allow", webMcp: "allow", fullCdp: "allow" } });
  document = updateBrowserUsePermissions(document, { operation: "site", origin: "https://example.com",
    values: { origin: "default", download: "default", upload: "default", webMcp: "default", fullCdp: "default" } });
  assert.deepEqual(browserUseState(document).sites, []);
  document = updateBrowserUsePermissions(document, { operation: "default", resource: "origin", value: "allow" });
  assert.equal(browserUseDecision(document, "https://other.example", "origin"), "allow");
  // Per-site "ask" override must be allowed even when global default is "neverAsk" ("allow")
  document = updateBrowserUsePermissions(document, { operation: "site", origin: "https://example.com",
    values: { origin: "ask" } });
  assert.equal(browserUseDecision(document, "https://example.com/pay", "origin"), "ask");
  assert.equal(browserUseState(document).sites.find(s => s.origin === "https://example.com").values.origin, "ask");
  assert.equal(browserUseDecision(document, "https://other.example", "origin"), "allow");
  assert.throws(() => permissionDocument({ browserUse: { ...document, iabHistoryApprovalMode: "invented" } }), /Saved Browser Use/);
  assert.throws(() => permissionDocument({ browserUse: { ...document, chromeHistoryApprovalMode: "invented" } }), /Saved Browser Use/);
});

test("fullCdp UI aligns with decision, chromeHistoryApprovalMode works, and managed requirements enforce enterprise policy", (t) => {
  // 1. fullCdp UI defaults align with runtime decisions across disabled/enabled/allow/block/site-ask
  let doc = browserUseDocument();
  assert.equal(browserUseState(doc).defaults.fullCdp, "block");
  assert.equal(browserUseDecision(doc, "https://example.com", "fullCdp"), "deny");

  doc = updateBrowserUsePermissions(doc, { operation: "preferences", fullCdpAccessEnabled: true });
  assert.equal(browserUseState(doc).defaults.fullCdp, "ask");
  assert.equal(browserUseDecision(doc, "https://example.com", "fullCdp"), "ask");

  doc = updateBrowserUsePermissions(doc, { operation: "default", resource: "fullCdp", value: "allow" });
  assert.equal(browserUseState(doc).defaults.fullCdp, "allow");
  assert.equal(browserUseDecision(doc, "https://example.com", "fullCdp"), "allow");

  doc = updateBrowserUsePermissions(doc, { operation: "site", origin: "https://sensitive.example", values: { fullCdp: "ask" } });
  assert.equal(browserUseDecision(doc, "https://sensitive.example/app", "fullCdp"), "ask");
  assert.equal(browserUseState(doc).sites.find(s => s.origin === "https://sensitive.example").values.fullCdp, "ask");
  assert.equal(browserUseDecision(doc, "https://other.example/app", "fullCdp"), "allow");

  // 2. chromeHistoryApprovalMode controls chromeHistory decisions independently of iabHistoryApprovalMode
  assert.equal(browserUseDecision(doc, "", "chromeHistory"), "ask");
  doc = updateBrowserUsePermissions(doc, { operation: "preferences", chromeHistoryApprovalMode: "neverAsk", iabHistoryApprovalMode: "disabled" });
  assert.equal(browserUseDecision(doc, "", "chromeHistory"), "allow");
  assert.equal(browserUseDecision(doc, "", "history"), "deny");
  assert.equal(browserUseState(doc).chromeHistoryApprovalMode, "neverAsk");

  // Legacy saved document without chromeHistoryApprovalMode or fullCdpApprovalMode still validates safely
  const legacy = structuredClone(browserUseDocument());
  delete legacy.chromeHistoryApprovalMode;
  delete legacy.fullCdpApprovalMode;
  const normalizedLegacy = permissionDocument({ browserUse: legacy });
  assert.equal(normalizedLegacy.chromeHistoryApprovalMode, "alwaysAsk");
  assert.equal(normalizedLegacy.fullCdpApprovalMode, "alwaysAsk");

  // 3. Managed requirements.browserUse blocks setting neverAsk/global allow and downgrades saved neverAsk at runtime
  const restricted = { browserUse: { allowGlobalPersistentApproval: false } };
  assert.throws(() => updateBrowserUsePermissions(browserUseDocument(), { operation: "preferences", iabHistoryApprovalMode: "neverAsk" }, restricted), /enterprise policy/);
  assert.throws(() => updateBrowserUsePermissions(browserUseDocument(), { operation: "preferences", chromeHistoryApprovalMode: "neverAsk" }, restricted), /enterprise policy/);
  assert.throws(() => updateBrowserUsePermissions(browserUseDocument(), { operation: "default", resource: "origin", value: "allow" }, restricted), /enterprise policy/);
  assert.throws(() => updateBrowserUsePermissions(browserUseDocument(), { operation: "default", resource: "fullCdp", value: "allow" }, restricted), /enterprise policy/);
  assert.equal(browserUseDecision(doc, "", "chromeHistory", restricted), "ask");
  assert.equal(browserUseDecision(doc, "https://other.example/app", "fullCdp", restricted), "ask");
  assert.equal(browserUseState(doc, restricted).chromeHistoryApprovalMode, "alwaysAsk");
  assert.equal(browserUseState(doc, restricted).defaults.fullCdp, "ask");

  const noCdp = { browserUse: { allowFullCdp: false } };
  assert.throws(() => updateBrowserUsePermissions(browserUseDocument(), { operation: "preferences", fullCdpAccessEnabled: true }, noCdp), /enterprise policy/);
  assert.equal(browserUseDecision(doc, "https://other.example/app", "fullCdp", noCdp), "deny");
  assert.equal(browserUseState(doc, noCdp).defaults.fullCdp, "block");

  // 4. readBrowserUseRequirements parses requirements.toml accurately
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-browser-req-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const reqFile = path.join(tmpDir, "requirements.toml");
  fs.writeFileSync(reqFile, "[browser_use]\nallow_global_persistent_approval = false\nallow_full_cdp = false\n", "utf8");
  const parsedReq = readBrowserUseRequirements({ requirementsFile: reqFile, managedSettingsDir: "" });
  assert.deepEqual(parsedReq, { allowGlobalPersistentApproval: false, allowFullCdp: false });
});

function capturedCommand() {
  const payload = { action: "evaluate", target_id: "original-page", expression: "document.title",
    conversation_id: "original-conversation", window_instance_id: "original-window", window_binding_token: "original-binding",
    agent_control_id: "original-control", agent_turn_id: "original-turn", operation_id: "original-operation" };
  const capture = { conversationId: payload.conversation_id, windowInstanceId: payload.window_instance_id,
    windowBindingToken: payload.window_binding_token, remoteHostId: null, command: publicBrowserCommand(payload),
    agentControl: { id: payload.agent_control_id, turnId: payload.agent_turn_id }, workspaceNavigation: false,
    target: { id: "original-page", frameToken: "original-frame", navigationVersion: 2, documentVersion: 3 },
    subjects: [{ resource: "origin", url: "https://example.com/", decision: "ask" }], decision: "ask" };
  return { payload, capture };
}

test("actual HMAC capture rejects a changed command, owner, host, page envelope, or signer", () => {
  const { payload, capture } = capturedCommand();
  const signer = createBrowserCaptureSigner();
  const envelope = signer.issue(capture);
  assert.deepEqual(signer.verify(envelope, payload, null), capture);
  for (const patch of [{ expression: "fetch('/different')" }, { target_id: "other-page" },
    { conversation_id: "other-conversation" }, { window_instance_id: "other-window" },
    { window_binding_token: "other-binding" }, { agent_control_id: "other-control" }, { agent_turn_id: "other-turn" }]) {
    assert.throws(() => signer.verify(envelope, { ...payload, ...patch }, null), /command or its original owner changed/);
  }
  assert.throws(() => signer.verify(envelope, payload, "other-host"), /original owner changed/);
  assert.throws(() => signer.verify({ ...envelope, body: JSON.stringify({ ...capture, decision: "allow" }) }, payload, null), /capture is invalid/);
  assert.throws(() => createBrowserCaptureSigner().verify(envelope, payload, null), /capture is invalid/);
  assert.throws(() => signer.verify(null, payload, null), /original captured request/);
  capture.target.frameToken = "later-frame";
  assert.equal(signer.verify(envelope, payload, null).target.frameToken, "original-frame");
});

test("workspace navigation capture keeps the original source and treats transport fields as authority", () => {
  const { payload, capture } = capturedCommand();
  Object.assign(payload, { action: "navigate", url: "http://127.0.0.1:49123/preview/index.html", source_url: "index.html" });
  delete payload.expression;
  capture.command = { action: "navigate", target_id: "original-page", url: "index.html" };
  capture.workspaceNavigation = true;
  const signer = createBrowserCaptureSigner();
  const envelope = signer.issue(capture);
  assert.deepEqual(signer.verify(envelope, { ...payload, operation_timeout_ms: 5000,
    controller_file_paths: ["/original/path"] }, null), capture);
  assert.throws(() => signer.verify(envelope, { ...payload, source_url: "different.html" }, null), /command or its original owner changed/);
});

test("raw CDP exposes affected origins and keeps browser navigation, uploads, and private debugger controls on their actual routes", () => {
  assert.deepEqual(rawCdpSubjectUrls("Network.setCookies", { cookies: [
    { name: "one", value: "1", url: "https://one.example/", partitionKey: { topLevelSite: "https://partition.example" } },
    { name: "two", value: "2", url: "https://two.example/" },
  ] }), ["https://one.example/", "https://partition.example", "https://two.example/"]);
  assert.deepEqual(rawCdpSubjectUrls("Fetch.fulfillRequest", { responseHeaders: [
    { name: "Location", value: "https://redirect.example/" }, { name: "content-type", value: "text/plain" },
  ] }), ["https://redirect.example/"]);
  assert.deepEqual(rawCdpSubjectUrls("Network.getCookies", { urls: ["https://one.example", "https://two.example"] }), ["https://one.example", "https://two.example"]);
  assert.throws(() => rawCdpSubjectUrls("Network.getCookies", {}), /at least one URL/);
  assert.throws(() => rawCdpSubjectUrls("Network.setCookie", { domain: ".example.com", url: "https://example.com" }), /not supported; use url/);
  assert.throws(() => rawCdpSubjectUrls("Network.setCookie", { url: null }), /must be a string/);
  assert.throws(() => assertRawCdpMethod("DOM.setFileInputFiles"), /Use upload_files/);
  assert.throws(() => assertRawCdpMethod("Page.navigate"), /Use navigate/);
  for (const method of ["Input.dispatchKeyEvent", "Browser.setDownloadBehavior", "Network.getAllCookies"]) {
    assert.throws(() => assertRawCdpMethod(method), /not supported through raw CDP/);
  }
  assert.throws(() => assertRawCdpMethod("Fetch.enable", { patterns: [] }), /non-Document/);
  assert.throws(() => assertRawCdpMethod("Fetch.enable", { patterns: [{ resourceType: "", urlPattern: "*" }] }), /non-Document/);
  assert.throws(() => assertRawCdpMethod("Fetch.enable", { patterns: [{ urlPattern: "*" }] }), /non-Document/);
  assert.doesNotThrow(() => assertRawCdpMethod("Fetch.enable", { patterns: [{ resourceType: "Image", urlPattern: "*" }] }));
  assert.throws(() => assertRawCdpMethod("Page.setDocumentContent", { frameId: "1", html: "<p>x</p>" }), /not supported/);
  assert.throws(() => assertRawCdpMethod("Network.getResponseBody", { requestId: "1" }), /not supported/);
  assert.throws(() => assertRawCdpMethod("Fetch.continueRequest", { requestId: "1", headers: [{ name: "Cookie", value: "a=b" }] }), /not supported/);
  assert.doesNotThrow(() => assertRawCdpMethod("Fetch.continueRequest", { requestId: "1", url: "https://example.com/ok" }));
  assert.throws(() => assertRawCdpMethod("Tracing.start", { traceConfig: { enableSystrace: true } }), /not supported/);
  assert.throws(() => assertRawCdpMethod("Page.reload", { scriptToEvaluateOnLoad: "original" }), /not supported/);
  assert.doesNotThrow(() => assertRawCdpMethod("Runtime.evaluate", { expression: "document.title" }));

  // fullCdp default UI state aligns with fullCdpAccessEnabled === false
  const disabledDoc = browserUseDocument();
  assert.equal(disabledDoc.fullCdpAccessEnabled, false);
  assert.equal(browserUseState(disabledDoc).defaults.fullCdp, "block");
});

function webMcpFrame(arity = 2) {
  const calls = [], listeners = new Map();
  const state = { tools: [], getError: null };
  const modelContext = { async getTools() { if (state.getError) throw state.getError; return state.tools; },
    addEventListener(name, listener) { listeners.set(name, listener); } };
  modelContext.executeTool = arity === 2 ? async function (tool, input) { calls.push({ tool, input }); return "original website result"; }
    : async function (tool) { calls.push({ tool, input: arguments[1] }); return "original website result"; };
  const frame = vm.createContext({ origin: "https://example.com", location: { href: "https://example.com/page" },
    document: { modelContext }, crypto: require("node:crypto"), AbortSignal });
  vm.runInContext("window = globalThis", frame);
  const window = vm.runInContext("window", frame);
  state.tools = [{ name: "original", title: "Original action", description: "Original registered descriptor",
    inputSchema: '{"type":"object"}', annotations: { readOnlyHint: false }, origin: "https://example.com", window }];
  const request = { action: "list", generation: 1, frameUrl: frame.location.href, pageUrl: frame.location.href };
  return { state, frame, calls, listeners, request, run: payload => vm.runInContext(webMcpExpression({ ...request, ...payload }), frame) };
}

for (const arity of [1, 2]) test(`WebMCP invokes the original registered descriptor and native input contract with arity ${arity}`, async () => {
  const h = webMcpFrame(arity);
  const tools = await h.run({});
  assert.equal(tools.length, 1);
  assert.equal(tools[0].description, "Original registered descriptor");
  assert.deepEqual(JSON.parse(JSON.stringify(tools[0].input_schema)), { type: "object" });
  const result = await h.run({ action: "invoke", registrationId: tools[0].registration_id, input: { quantity: 2 } });
  assert.equal(result, "original website result");
  assert.equal(h.calls[0].tool, h.state.tools[0]);
  assert.equal(arity === 2 ? h.calls[0].input : JSON.stringify(h.calls[0].input), '{"quantity":2}');
});

test("WebMCP toolchange, descriptor changes, page navigation, and generation changes invalidate original handles", async () => {
  const h = webMcpFrame();
  const [first] = await h.run({});
  h.state.tools[0].description = "Changed descriptor";
  await assert.rejects(h.run({ action: "invoke", registrationId: first.registration_id, input: {} }), /original WebMCP registration changed/);
  const [second] = await h.run({});
  assert.notEqual(second.registration_id, first.registration_id);
  h.listeners.get("toolchange")();
  await assert.rejects(h.run({ action: "invoke", registrationId: second.registration_id, input: {} }), /original WebMCP registration changed/);
  const [third] = await h.run({});
  await h.run({ generation: 2 });
  await assert.rejects(h.run({ action: "invoke", registrationId: third.registration_id, input: {} }), /original WebMCP registration changed/);
  h.frame.location.href = "https://example.com/next";
  await assert.rejects(h.run({}), /original WebMCP registration changed/);
  assert.deepEqual(h.calls, []);
});

test("WebMCP unavailable and opaque origins return their real capability while service errors remain visible", async () => {
  const h = webMcpFrame();
  h.frame.origin = "null";
  assert.equal((await h.run({})).length, 0);
  h.frame.origin = "https://example.com";
  h.state.tools.push({ ...h.state.tools[0], name: "opaque", origin: "null" }, { ...h.state.tools[0], name: "foreign", window: {} });
  assert.equal((await h.run({})).length, 1);
  h.state.getError = Object.assign(new Error("native frame access denied"), { name: "SecurityError" });
  assert.equal((await h.run({})).length, 0);
  const original = new Error("original WebMCP service failed");
  h.state.getError = original;
  await assert.rejects(h.run({}), error => error === original);
});
