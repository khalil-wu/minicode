"use strict";

// Audit only. No Electron window, network, shell, user preferences, or disk writes.
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { createRequire } = require("node:module");
const root = path.resolve(__dirname, "../../../..");
const managerPath = path.join(root, "desktop/embedded-browser-manager.js");
const managerSource = fs.readFileSync(managerPath, "utf8");
const managerRequire = createRequire(managerPath);
const document = require(path.join(root, "desktop/tests/browser-use-fixtures.js")).browserUseDocument();
const referencePath = "/Applications/ChatGPT.app/Contents/Resources/cua_node/lib/node_modules/@oai/browser-desktop/scripts/browser-service-core.mjs";
const referenceSource = fs.readFileSync(referencePath, "utf8");
const referenceStart = referenceSource.indexOf("var cp={maxTools:100,");
const referenceEnd = referenceSource.indexOf("var yv=W(", referenceStart);
const descriptorStart = referenceSource.indexOf("function dl(e){");
const descriptorEnd = referenceSource.indexOf("function Mce(", descriptorStart);
assert(referenceStart > 0 && referenceEnd > referenceStart && descriptorStart > 0 && descriptorEnd > descriptorStart);

function descriptors(count, descriptionLength = 10, prefix = "tool") {
  return Array.from({ length: count }, (_, index) => ({
    name: `${prefix}_${index}`, title: `Tool ${index}`, description: "x".repeat(descriptionLength),
    inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true }, origin: "https://audit.invalid",
  }));
}

function localBrowser(groups) {
  let currentGroups = groups;
  const box = { exports: {} };
  vm.runInNewContext(managerSource + `
    module.exports.__auditInstall = (entry, policy) => {
      views.set(viewKey(entry.windowInstanceId, entry.id), entry);
      browserSettings = { ...DEFAULT_BROWSER_SETTINGS, browserUse: policy };
      browserSettingsLoaded = true;
      getBrowserUseRequirements = () => ({});
      getWindowByInstanceId = () => ({ isDestroyed: () => false });
    };`, {
    module: box, exports: box.exports, __dirname: path.dirname(managerPath),
    process, console, URL, Buffer, AbortController, Date, setTimeout, clearTimeout,
    require(name) {
      if (name === "electron") return { app: { getLocale: () => "en-US" } };
      if (name === "node:fs") return new Proxy({}, { get() { throw new Error("Unexpected filesystem use by browser probe"); } });
      return managerRequire(name);
    },
  }, { filename: managerPath });
  const frames = groups.map((_, index) => {
    const context = vm.createContext({ location: { href: `https://audit.invalid/frame${index}`, origin: "https://audit.invalid" },
      origin: "https://audit.invalid", crypto, TextEncoder, AbortSignal });
    vm.runInContext("window = globalThis", context);
    const frameWindow = vm.runInContext("window", context);
    context.document = { modelContext: {
      getTools: async () => currentGroups[index].map(tool => ({ ...tool, window: frameWindow })),
      addEventListener() {},
    } };
    return { url: context.location.href, frameToken: `frame_${index}`, detached: false,
      isDestroyed: () => false, executeJavaScript: expression => vm.runInContext(expression, context) };
  });
  const contents = { mainFrame: { framesInSubtree: frames }, isDestroyed: () => false,
    getURL: () => "https://audit.invalid/page", getTitle: () => "Audit", isLoading: () => false };
  const entry = { id: "audit_page", conversationId: "audit_conversation", windowInstanceId: "audit_window",
    view: { webContents: contents }, activeBrowserRequests: new Map(), webMcpGeneration: 1, webMcpRegistrations: new Map() };
  box.exports.__auditInstall(entry, document);
  return {
    update(nextGroups) { currentGroups = nextGroups; },
    async list() {
      const result = await box.exports.executeControlCommand({ action: "webmcp_list_tools", target_id: entry.id,
        conversation_id: entry.conversationId, window_instance_id: entry.windowInstanceId });
      return { count: result.value.tools.length, bytes: Buffer.byteLength(JSON.stringify(result.value.tools)),
        registered: entry.webMcpRegistrations.size };
    },
  };
}

function referenceBrowser(groups) {
  let currentGroups = groups;
  const generation = { generation: 1 };
  const events = [];
  const adapter = { cdp: { on() {} }, clientInfo: { type: "cdp" }, runtime: {},
    supportsTabCapability: async () => true,
    security: { assertWebMcpEnabled: async () => "https://audit.invalid/page", assertWebMcpOriginEnabled: async () => true } };
  const context = vm.createContext({ TextEncoder, structuredClone, URL, console,
    Ka() {}, xt() {}, Qt() {}, Rr() {},
    Le: class extends Error {}, Vm: { id: "webmcp" }, BW: () => undefined,
    pi: () => generation, Sn: (state, value) => { assert.equal(state.generation, value); },
    Qe: value => new URL(value).origin,
    MW: () => undefined, Dt: (_runtime, ...event) => events.push(event),
    oe: { WebMcpListTools: { commandType: "webmcp_list_tools", ResultSchema: { parse: value => value } } },
    VG: async () => ({ generation: 1, tools: currentGroups.flat().map((tool, index) => ({
      name: tool.name, title: tool.title, description: tool.description, input_schema: tool.inputSchema,
      annotations: tool.annotations, origin: tool.origin, pageUrl: "https://audit.invalid/page",
      registration_id: `registration_${index}`, call_name: `${tool.name}__registration_${index}`,
    })) }),
  });
  vm.runInContext(referenceSource.slice(descriptorStart, descriptorEnd) + referenceSource.slice(referenceStart, referenceEnd), context);
  const hv = vm.runInContext("hv", context);
  return {
    update(nextGroups) { currentGroups = nextGroups; },
    async list() {
      try { const value = await hv(adapter, 1); return { count: value.tools.length, disabled: false }; }
      catch (error) { return { error: error.message, disabled: true, reason: events.at(-1)?.[1] }; }
    },
  };
}

(async () => {
  const cases = [];
  for (const [name, groups] of [
    ["small_control", [descriptors(2)]],
    ["80_under_reference_limit", [descriptors(80)]],
    ["101_one_frame", [descriptors(101)]],
    ["120_across_two_frames", [descriptors(60, 10, "a"), descriptors(60, 10, "b")]],
    ["70000_descriptor_bytes", [descriptors(1, 70000)]],
  ]) {
    const local = localBrowser(groups), reference = referenceBrowser(groups);
    const row = { name, local: await local.list(), reference: await reference.list() };
    if (name === "small_control") { assert.equal(row.local.count, 2); assert.equal(row.reference.count, 2); }
    if (name === "80_under_reference_limit") { assert.equal(row.local.count, 64); assert.equal(row.reference.count, 80); }
    if (name === "101_one_frame") { assert.equal(row.local.count, 64); assert.equal(row.reference.reason, "tool_count"); }
    if (name === "120_across_two_frames") { assert.equal(row.local.count, 120); assert.equal(row.reference.reason, "tool_count"); }
    if (name === "70000_descriptor_bytes") {
      assert.equal(row.local.count, 1); assert.equal(row.reference.reason, "descriptor_bytes");
      local.update([descriptors(1)]); reference.update([descriptors(1)]);
      row.afterSiteShrinks = { local: await local.list(), reference: await reference.list() };
      assert.equal(row.afterSiteShrinks.local.count, 1); assert.equal(row.afterSiteShrinks.reference.disabled, true);
    }
    cases.push(row);
  }
  const local = localBrowser([descriptors(1)]), reference = referenceBrowser([descriptors(1)]);
  await local.list(); await reference.list();
  const changes = [];
  for (let index = 1; index <= 12; index++) {
    const groups = [descriptors(1, 10, `revision_${index}`)];
    local.update(groups); reference.update(groups);
    changes.push({ index, local: await local.list(), reference: await reference.list() });
  }
  assert.equal(changes[9].reference.disabled, false);
  assert.equal(changes[10].reference.reason, "registration_changes");
  assert.equal(changes[11].reference.disabled, true);
  assert.equal(changes[11].local.count, 1);
  process.stdout.write(JSON.stringify({
    sourceSha256: { manager: crypto.createHash("sha256").update(managerSource).digest("hex"),
      reference: crypto.createHash("sha256").update(referenceSource).digest("hex") },
    referenceRanges: { limitsAndConsumer: [referenceStart, referenceEnd], descriptor: [descriptorStart, descriptorEnd] },
    scope: "Complete unchanged local manager and page helper execute with in-memory window/frame/settings fixtures; reference unchanged quota/state consumer executes with native inventory and permission dependencies stubbed. No browser or authorization end-to-end claim.",
    cases, changes,
  }, null, 2) + "\n");
})().catch(error => { console.error(error); process.exitCode = 1; });
