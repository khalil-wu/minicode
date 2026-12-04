"use strict";

const RESOURCES = ["origin", "download", "upload", "fullCdp", "webMcp"];
const POLICY_KEYS = { origin: "access", download: "downloads", upload: "uploads", fullCdp: "full_cdp_access" };
const APPROVAL_KEYS = { origin: "approvalMode", download: "downloadApprovalMode", upload: "uploadApprovalMode" };

function defaultBrowserUsePermissions() {
  return {
    approvalMode: "alwaysAsk", downloadApprovalMode: "alwaysAsk", uploadApprovalMode: "alwaysAsk",
    iabHistoryApprovalMode: "alwaysAsk", fullCdpAccessEnabled: false, webMcpEnabled: true,
    defaultOriginPolicy: {}, origins: {},
    rules: Object.fromEntries(RESOURCES.map(resource => [resource, { allowed: [], denied: [] }])),
  };
}

function parseOriginPattern(value) {
  if (typeof value !== "string" || value !== value.trim() || /\s/u.test(value)) return null;
  const separator = value.indexOf("://");
  if (separator < 1) return null;
  const authority = value.slice(separator + 3);
  if (!authority || /[/#\\@]/u.test(authority)) return null;
  let host;
  if (authority.startsWith("[")) {
    const end = authority.indexOf("]");
    const suffix = authority.slice(end + 1);
    if (end < 2 || suffix && !/^:\d+$/u.test(suffix)) return null;
    host = authority.slice(0, end + 1);
  } else {
    const colon = authority.indexOf(":");
    if (colon !== authority.lastIndexOf(":")) return null;
    if (colon >= 0 && !/^\d+$/u.test(authority.slice(colon + 1))) return null;
    host = colon < 0 ? authority : authority.slice(0, colon);
    if (!host || host.includes("%") || host.endsWith("..") || host.replace(/\.$/u, "").split(".").some(label => !label
      || /[*?]/u.test(label) && /[^\p{ASCII}]/u.test(label))) return null;
  }
  try {
    const url = new URL(value.replaceAll("?", "*"));
    if (!["http:", "https:"].includes(url.protocol)) return null;
    const hostname = (host.includes("?") ? host.split(".").map(label => /[*?]/u.test(label)
      ? label.toLowerCase() : new URL(`https://${label}.invalid`).hostname.slice(0, -8)).join(".") : url.hostname)
      .toLowerCase().replace(/\.+$/u, "");
    const prefix = hostname.startsWith("**.") ? "**." : hostname.startsWith("*.") ? "*." : "";
    const pattern = hostname.slice(prefix.length);
    if (!pattern || pattern.includes("**") || /[{}\\/\s]/u.test(pattern)) return null;
    return { canonicalKey: JSON.stringify([url.protocol, hostname.replace(/^\[|\]$/gu, ""), url.port]),
      canonicalPattern: `${url.protocol}//${hostname}${url.port ? `:${url.port}` : ""}`,
      protocol: url.protocol, port: url.port, hostnamePattern: pattern, kind: prefix === "**." ? "apex-and-subdomains" : prefix ? "subdomains-only" : "exact" };
  } catch { return null; }
}

function matchesOriginPattern(pattern, value) {
  const parsed = parseOriginPattern(pattern);
  const url = URL.parse(value);
  if (!parsed || !url || parsed.protocol !== url.protocol || parsed.port !== url.port) return false;
  const hostname = url.hostname.toLowerCase().replace(/\.+$/u, "");
  const escaped = parsed.hostnamePattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*").replaceAll("?", ".");
  const exact = new RegExp(`^${escaped}$`, "u").test(hostname);
  const subdomain = new RegExp(`^.+\\.${escaped}$`, "u").test(hostname);
  return parsed.kind === "exact" ? exact : parsed.kind === "subdomains-only" ? subdomain : exact || subdomain;
}

function permissionDocument(settings) {
  const document = settings.browserUse ?? defaultBrowserUsePermissions();
  for (const key of [...Object.values(APPROVAL_KEYS), "iabHistoryApprovalMode"]) {
    const values = key === "iabHistoryApprovalMode" ? ["alwaysAsk", "neverAsk", "disabled"] : ["alwaysAsk", "neverAsk"];
    if (!values.includes(document[key])) throw new Error(`Saved Browser Use ${key} is invalid.`);
  }
  if (typeof document.fullCdpAccessEnabled !== "boolean" || typeof document.webMcpEnabled !== "boolean") {
    throw new Error("Saved Browser Use capability settings are invalid.");
  }
  for (const resource of RESOURCES) {
    const rules = document.rules?.[resource];
    if (!rules || ![rules.allowed, rules.denied].every(patterns => Array.isArray(patterns)
      && patterns.every(pattern => typeof pattern === "string" && parseOriginPattern(pattern)))) {
      throw new Error(`Saved Browser Use ${resource} permissions are invalid.`);
    }
  }
  for (const policy of [document.defaultOriginPolicy, ...Object.values(document.origins)]) {
    if (!policy || typeof policy !== "object" || Object.entries(policy).some(([key, value]) =>
      !Object.values(POLICY_KEYS).includes(key) || !["allow", "deny"].includes(value))) {
      throw new Error("Saved Browser Use origin policy is invalid.");
    }
  }
  if (Object.keys(document.origins).some(pattern => !parseOriginPattern(pattern))) {
    throw new Error("Saved Browser Use origin pattern is invalid.");
  }
  return document;
}

function configuredPolicy(document, value, resource) {
  const key = POLICY_KEYS[resource];
  if (!key) return null;
  const entries = Object.entries(document.origins).map(([pattern, policy]) => ({ pattern, policy,
    canonicalKey: parseOriginPattern(pattern).canonicalKey }));
  const counts = new Map();
  for (const { canonicalKey } of entries) counts.set(canonicalKey, (counts.get(canonicalKey) ?? 0) + 1);
  let permissive;
  for (const entry of entries) {
    if (!matchesOriginPattern(entry.pattern, value)) continue;
    if (entry.policy[key] === "deny") return "deny";
    if (counts.get(entry.canonicalKey) === 1 && entry.policy[key] != null) permissive = entry.policy[key];
  }
  return permissive ?? document.defaultOriginPolicy[key] ?? null;
}

function browserUseDecision(document, value, resource) {
  if (resource === "history") return document.iabHistoryApprovalMode === "disabled" ? "deny"
    : document.iabHistoryApprovalMode === "neverAsk" ? "allow" : "ask";
  if (!RESOURCES.includes(resource)) throw new Error("Unsupported Browser Use permission resource.");
  if (!URL.parse(value) || !["http:", "https:"].includes(new URL(value).protocol)) return "deny";
  if (configuredPolicy(document, value, "origin") === "deny") return "deny";
  if (resource === "fullCdp" && !document.fullCdpAccessEnabled) return "deny";
  const rules = document.rules[resource];
  if (rules.denied.some(pattern => matchesOriginPattern(pattern, value))) return "deny";
  if (configuredPolicy(document, value, resource) === "deny") return "deny";
  if (rules.allowed.some(pattern => matchesOriginPattern(pattern, value))) return "allow";
  if (resource === "webMcp") return document.webMcpEnabled ? "allow" : "deny";
  if (resource === "fullCdp") return "ask";
  return document[APPROVAL_KEYS[resource]] === "neverAsk" ? "allow" : "ask";
}

function defaultValue(document, resource) {
  if (resource === "webMcp") return document.webMcpEnabled ? "allow" : "block";
  if (resource === "fullCdp" && !document.fullCdpAccessEnabled) return "block";
  if (document.defaultOriginPolicy[POLICY_KEYS[resource]] === "deny") return "block";
  return resource === "fullCdp" ? "allow" : document[APPROVAL_KEYS[resource]] === "neverAsk" ? "allow" : "ask";
}

function siteValue(document, pattern, resource) {
  const rules = document.rules[resource];
  if (rules.denied.includes(pattern) || document.origins[pattern]?.[POLICY_KEYS[resource]] === "deny") return "block";
  if (rules.allowed.includes(pattern)) return "allow";
  if (document.origins[pattern]?.[POLICY_KEYS[resource]] === "allow") return resource === "fullCdp" ? "allow" : "ask";
  return "default";
}

function browserUseState(document) {
  const patterns = new Set(Object.keys(document.origins));
  for (const rules of Object.values(document.rules)) for (const pattern of [...rules.allowed, ...rules.denied]) patterns.add(pattern);
  return {
    iabHistoryApprovalMode: document.iabHistoryApprovalMode, fullCdpAccessEnabled: document.fullCdpAccessEnabled,
    webMcpEnabled: document.webMcpEnabled,
    defaults: Object.fromEntries(RESOURCES.map(resource => [resource, defaultValue(document, resource)])),
    sites: [...patterns].sort().map(origin => ({ origin, values: Object.fromEntries(RESOURCES.map(resource => [resource, siteValue(document, origin, resource)])) })),
  };
}

function updateBrowserUsePermissions(document, request) {
  const next = structuredClone(document);
  if (request.operation === "preferences") {
    for (const key of ["fullCdpAccessEnabled", "webMcpEnabled"]) if (request[key] !== undefined) {
      if (typeof request[key] !== "boolean") throw new Error(`${key} must be a boolean.`);
      next[key] = request[key];
    }
    if (request.iabHistoryApprovalMode !== undefined) {
      if (!["alwaysAsk", "neverAsk", "disabled"].includes(request.iabHistoryApprovalMode)) throw new Error("Unsupported browser history approval mode.");
      next.iabHistoryApprovalMode = request.iabHistoryApprovalMode;
    }
    return next;
  }
  if (request.operation === "default") {
    const { resource, value } = request;
    assertValue(resource, value, false);
    if (resource === "webMcp") next.webMcpEnabled = value === "allow";
    else {
      next.defaultOriginPolicy[POLICY_KEYS[resource]] = value === "block" ? "deny" : "allow";
      if (APPROVAL_KEYS[resource]) next[APPROVAL_KEYS[resource]] = value === "allow" ? "neverAsk" : "alwaysAsk";
    }
    return next;
  }
  const parsed = parseOriginPattern(request.origin);
  if (!parsed) throw new Error("Enter a valid HTTP or HTTPS origin, such as https://example.com or https://*.example.com.");
  const origin = parsed.canonicalPattern;
  if (request.operation === "remove") {
    delete next.origins[origin];
    for (const rules of Object.values(next.rules)) {
      rules.allowed = rules.allowed.filter(pattern => pattern !== origin);
      rules.denied = rules.denied.filter(pattern => pattern !== origin);
    }
    return next;
  }
  if (request.operation !== "site") throw new Error("Unsupported Browser Use permission operation.");
  for (const [resource, value] of Object.entries(request.values)) {
    assertValue(resource, value, true);
    if (value === "ask" && APPROVAL_KEYS[resource] && next[APPROVAL_KEYS[resource]] === "neverAsk") {
      throw new Error("A site cannot require approval while the default always allows this action.");
    }
    const rules = next.rules[resource];
    rules.allowed = rules.allowed.filter(pattern => pattern !== origin);
    rules.denied = rules.denied.filter(pattern => pattern !== origin);
    const key = POLICY_KEYS[resource];
    if (key) {
      next.origins[origin] ??= {};
      if (value === "default") delete next.origins[origin][key];
      else next.origins[origin][key] = value === "block" ? "deny" : "allow";
      if (!Object.keys(next.origins[origin]).length) delete next.origins[origin];
    }
    if (value === "allow") rules.allowed.push(origin);
    if (value === "block") rules.denied.push(origin);
  }
  return next;
}

function assertValue(resource, value, site) {
  if (!RESOURCES.includes(resource) || ![...(site ? ["default"] : []), "allow", "block", ...(APPROVAL_KEYS[resource] ? ["ask"] : [])].includes(value)) {
    throw new Error("Unsupported Browser Use permission setting.");
  }
}

module.exports = { RESOURCES, defaultBrowserUsePermissions, parseOriginPattern, matchesOriginPattern, permissionDocument,
  browserUseDecision, browserUseState, updateBrowserUsePermissions };
