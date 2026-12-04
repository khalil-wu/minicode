"use strict";

const DEFAULT_WEBMCP_MAX_TOOLS = 64;
const DEFAULT_WEBMCP_MAX_TOTAL_DESCRIPTOR_BYTES = 262_144;

async function webMcpPageRequest(request) {
  const stale = "The original WebMCP registration changed. Call webmcp_list_tools again.";
  if (location.href !== request.frameUrl) throw new Error(stale);
  const policy = request.policy && typeof request.policy === "object" ? request.policy : null;
  if (policy && policy.enabled === false) return [];
  const limits = (policy && policy.limits && typeof policy.limits === "object")
    ? policy.limits
    : (request.limits && typeof request.limits === "object" ? request.limits : {});
  const maxTools = Number.isInteger(limits.maxTools) && limits.maxTools > 0 ? limits.maxTools : 64;
  const maxTotalDescriptorBytes = Number.isInteger(limits.maxTotalDescriptorBytes) && limits.maxTotalDescriptorBytes > 0
    ? limits.maxTotalDescriptorBytes
    : 262144;
  const context = document.modelContext;
  if (request.action === "list" && (!context || typeof context.getTools !== "function" || globalThis.origin === "null")) return [];
  const stateKey = "__miniCodeNativeWebMcpState";
  const describe = tool => ({ name: tool.name, title: tool.title, description: tool.description,
    input_schema: typeof tool.inputSchema === "string" ? JSON.parse(tool.inputSchema) : tool.inputSchema ?? null,
    annotations: tool.annotations, origin: tool.origin });
  const descriptor = tool => JSON.stringify(describe(tool));
  const byteLength = text => {
    if (typeof TextEncoder !== "undefined") return new TextEncoder().encode(text).length;
    return unescape(encodeURIComponent(text)).length;
  };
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
    let totalBytes = 0;
    for (const tool of tools.filter(tool => tool.window === window && tool.origin !== "null")) {
      if (results.length >= maxTools) break;
      const metadata = describe(tool), fingerprint = descriptor(tool);
      const entryBytes = byteLength(fingerprint);
      if (totalBytes + entryBytes > maxTotalDescriptorBytes) continue;
      totalBytes += entryBytes;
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
};
