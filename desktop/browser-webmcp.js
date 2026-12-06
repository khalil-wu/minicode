"use strict";

const DEFAULT_WEBMCP_MAX_TOOLS = 100;
const DEFAULT_WEBMCP_MAX_TOTAL_DESCRIPTOR_BYTES = 65_536;
const DEFAULT_WEBMCP_MAX_REGISTRATION_CHANGES = 10;
const WEBMCP_DISABLED_ERROR = "WebMCP is disabled for this page because the site\u2019s WebMCP configuration exceeds supported limits. After correcting the configuration, reset NodeREPL and refresh the browser tab to retry.";

function normalizeWebMcpLimits(rawLimits) {
  const src = rawLimits && typeof rawLimits === "object" ? rawLimits : {};
  const maxTools = Number.isInteger(src.maxTools) && src.maxTools > 0
    ? src.maxTools
    : (Number.isInteger(src.max_tools) && src.max_tools > 0 ? src.max_tools : DEFAULT_WEBMCP_MAX_TOOLS);
  const maxTotalDescriptorBytes = Number.isInteger(src.maxTotalDescriptorBytes) && src.maxTotalDescriptorBytes > 0
    ? src.maxTotalDescriptorBytes
    : (Number.isInteger(src.max_total_descriptor_bytes) && src.max_total_descriptor_bytes > 0
      ? src.max_total_descriptor_bytes
      : DEFAULT_WEBMCP_MAX_TOTAL_DESCRIPTOR_BYTES);
  const maxRegistrationChanges = Number.isInteger(src.maxRegistrationChanges) && src.maxRegistrationChanges >= 0
    ? src.maxRegistrationChanges
    : (Number.isInteger(src.max_registration_changes) && src.max_registration_changes >= 0
      ? src.max_registration_changes
      : DEFAULT_WEBMCP_MAX_REGISTRATION_CHANGES);
  return { maxTools, maxTotalDescriptorBytes, maxRegistrationChanges };
}

function createWebMcpPageState() {
  return {
    disabled: false,
    disabledReason: null,
    registrationChanges: 0,
    snapshot: null,
  };
}

function canonicalSortValue(value) {
  if (Array.isArray(value)) return value.map(canonicalSortValue);
  if (value && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      const v = value[key];
      if (v !== undefined) out[key] = canonicalSortValue(v);
    }
    return out;
  }
  return value;
}

function normalizeWebMcpDescriptorForQuota(tool) {
  if (!tool || typeof tool !== "object") return {};
  return {
    name: tool.name,
    title: tool.title,
    description: tool.description,
    input_schema: tool.input_schema !== undefined ? tool.input_schema : (tool.inputSchema ?? null),
    annotations: tool.annotations,
    origin: tool.origin,
  };
}

function computeWebMcpDescriptorBytes(tools) {
  const payload = (Array.isArray(tools) ? tools : []).map(normalizeWebMcpDescriptorForQuota);
  return Buffer.byteLength(JSON.stringify(payload), "utf8");
}

function canonicalWebMcpToolsFingerprint(tools, excludedOrigins = null) {
  const excluded = excludedOrigins instanceof Set ? excludedOrigins : new Set();
  const normalized = (Array.isArray(tools) ? tools : [])
    .filter(tool => tool && tool.origin != null && !excluded.has(tool.origin))
    .map(tool => canonicalSortValue(normalizeWebMcpDescriptorForQuota(tool)));
  normalized.sort((a, b) => {
    const keyA = JSON.stringify(a);
    const keyB = JSON.stringify(b);
    return keyA < keyB ? -1 : (keyA > keyB ? 1 : 0);
  });
  return JSON.stringify(normalized);
}

function createWebMcpDisabledError(reason) {
  const error = new Error(WEBMCP_DISABLED_ERROR);
  error.code = "ERR_WEBMCP_DISABLED";
  if (reason) error.reason = reason;
  return error;
}

async function webMcpPageRequest(request) {
  const stale = "The original WebMCP registration changed. Call webmcp_list_tools again.";
  if (location.href !== request.frameUrl) throw new Error(stale);
  const policy = request.policy && typeof request.policy === "object" ? request.policy : null;
  if (policy && policy.enabled === false) return [];
  const limits = (policy && policy.limits && typeof policy.limits === "object")
    ? policy.limits
    : (request.limits && typeof request.limits === "object" ? request.limits : {});
  const maxTools = Number.isInteger(limits.maxTools) && limits.maxTools > 0 ? limits.maxTools : 100;
  // Never silently truncate a page to a valid subset inside a single frame:
  // collect at least maxTools + 1 items so page-level quota enforcement detects overflow.
  const hardFrameCollectionCap = Math.max(maxTools + 1, 512);
  const context = document.modelContext;
  if (request.action === "list" && (!context || typeof context.getTools !== "function" || globalThis.origin === "null")) return [];
  const stateKey = "__miniCodeNativeWebMcpState";
  const describe = tool => ({ name: tool.name, title: tool.title, description: tool.description,
    input_schema: typeof tool.inputSchema === "string" ? JSON.parse(tool.inputSchema) : tool.inputSchema ?? null,
    annotations: tool.annotations, origin: tool.origin });
  const descriptor = tool => JSON.stringify(describe(tool));
  let state = Reflect.get(globalThis, stateKey);
  if (request.action === "list") {
    state ??= { handles: new Map(), registrationIds: new Map(), generation: request.generation, listening: false };
    Reflect.set(globalThis, stateKey, state);
    if (state.generation !== request.generation) {
      if (state.generation > request.generation) throw new Error(stale);
      state.handles.clear(); state.registrationIds = new Map(); state.generation = request.generation;
    }
    if (!state.listening && typeof context.addEventListener === "function") {
      context.addEventListener("toolchange", () => {
        state.handles.clear();
        state.registrationIds = new Map();
        try {
          if (typeof document !== "undefined" && typeof document.dispatchEvent === "function") {
            const detail = {
              origin: typeof location !== "undefined" && location ? String(location.origin || "") : "",
              documentUrl: typeof location !== "undefined" && location ? String(location.href || "") : "",
            };
            const ev = typeof CustomEvent === "function"
              ? new CustomEvent("minicode:webmcp-toolchange", { detail })
              : Object.assign(typeof Event === "function" ? new Event("minicode:webmcp-toolchange") : { type: "minicode:webmcp-toolchange" }, { detail });
            document.dispatchEvent(ev);
          }
        } catch {}
      });
      state.listening = true;
    }
    const registrations = state.registrationIds;
    let tools;
    try { tools = await context.getTools(); }
    catch (error) {
      if (error?.name === "NotAllowedError" || error?.name === "SecurityError") return [];
      throw error;
    }
    if (location.href !== request.frameUrl || registrations !== state.registrationIds) throw new Error(stale);
    const results = [];
    for (const tool of tools.filter(tool => tool.window === window && tool.origin !== "null")) {
      if (results.length >= hardFrameCollectionCap) break;
      const metadata = describe(tool), fingerprint = descriptor(tool);
      let id = registrations.get(tool.name);
      if (id != null && state.handles.get(id)?.descriptor !== fingerprint) { state.handles.delete(id); id = undefined; }
      if (id == null) { id = crypto.randomUUID(); registrations.set(tool.name, id); }
      state.handles.set(id, { tool, descriptor: fingerprint });
      results.push({ ...metadata, registration_id: id, call_name: `${tool.name}__${id}`, pageUrl: request.pageUrl });
    }
    return results;
  }
  const handle = state?.handles.get(request.registrationId), tool = handle?.tool;
  if (!context || !state || !tool || state.generation !== request.generation) throw new Error(stale);
  if (globalThis.origin === "null" || tool.origin === "null") throw new Error("Opaque-origin WebMCP tools are not allowed.");
  const registrations = state.registrationIds;
  const tools = await context.getTools();
  if (location.href !== request.frameUrl || registrations !== state.registrationIds || !state.handles.has(request.registrationId)
    || !tools.some(current => current.window === window && current.window === tool.window && current.name === tool.name
      && current.origin === tool.origin && descriptor(current) === handle.descriptor)) throw new Error(stale);
  const arity = context.executeTool.length;
  if (arity !== 1 && arity !== 2) throw new Error("Unsupported native WebMCP executeTool signature.");
  const result = await context.executeTool(tool, arity === 2 ? JSON.stringify(request.input) : request.input,
    request.timeoutMs == null ? undefined : { signal: AbortSignal.timeout(request.timeoutMs) });
  if (result !== null && typeof result !== "string") throw new Error("WebMCP executeTool returned an invalid result.");
  return result;
}

function webMcpExpression(request) { return `(${webMcpPageRequest.toString()})(${JSON.stringify(request)})`; }

module.exports = {
  webMcpPageRequest,
  webMcpExpression,
  DEFAULT_WEBMCP_MAX_TOOLS,
  DEFAULT_WEBMCP_MAX_TOTAL_DESCRIPTOR_BYTES,
  DEFAULT_WEBMCP_MAX_REGISTRATION_CHANGES,
  WEBMCP_DISABLED_ERROR,
  normalizeWebMcpLimits,
  createWebMcpPageState,
  computeWebMcpDescriptorBytes,
  canonicalWebMcpToolsFingerprint,
  createWebMcpDisabledError,
};
