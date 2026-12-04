"use strict";

const fs = require("node:fs");
const path = require("node:path");

const RESOURCES = ["origin", "download", "upload", "fullCdp", "webMcp"];
const POLICY_KEYS = { origin: "access", download: "downloads", upload: "uploads", fullCdp: "full_cdp_access" };
const APPROVAL_KEYS = { origin: "approvalMode", download: "downloadApprovalMode", upload: "uploadApprovalMode" };
const HISTORY_APPROVAL_MODES = ["alwaysAsk", "neverAsk", "disabled"];
const ACTION_APPROVAL_MODES = ["alwaysAsk", "neverAsk"];

function defaultBrowserUsePermissions() {
  return {
    approvalMode: "alwaysAsk", downloadApprovalMode: "alwaysAsk", uploadApprovalMode: "alwaysAsk",
    iabHistoryApprovalMode: "alwaysAsk", chromeHistoryApprovalMode: "alwaysAsk",
    fullCdpAccessEnabled: false, fullCdpApprovalMode: "alwaysAsk", webMcpEnabled: true,
    defaultOriginPolicy: {}, origins: {},
    rules: Object.fromEntries(RESOURCES.map(resource => [resource, { allowed: [], denied: [] }])),
  };
}

function readBrowserUseRequirements({
  env = process.env,
  managedSettingsDir = env?.MINICODE_MANAGED_SETTINGS_DIR || "",
  requirementsFile = env?.MINICODE_REQUIREMENTS_FILE || "",
} = {}) {
  let allowGlobalPersistentApproval = true;
  let allowFullCdp = true;

  if (typeof managedSettingsDir === "string" && managedSettingsDir.trim()) {
    const dir = managedSettingsDir.trim();
    for (const fileName of ["managed-settings.json", "settings.json", "requirements.json"]) {
      const candidate = path.join(dir, fileName);
      if (!fs.existsSync(candidate)) continue;
      try {
        const parsed = JSON.parse(fs.readFileSync(candidate, "utf8"));
        if (!parsed || typeof parsed !== "object") continue;
        const section = parsed.browserUse ?? parsed.browser_use ?? parsed.requirements?.browserUse ?? parsed.requirements?.browser_use ?? parsed;
        if (section?.allowGlobalPersistentApproval === false || section?.allow_global_persistent_approval === false) {
          allowGlobalPersistentApproval = false;
        }
        if (section?.allowFullCdp === false || section?.allow_full_cdp === false || section?.allow_full_cdp_access === false) {
          allowFullCdp = false;
        }
      } catch {
        // Ignore unreadable/malformed managed policy file
      }
    }
  }

  if (typeof requirementsFile === "string" && requirementsFile.trim() && fs.existsSync(requirementsFile.trim())) {
    try {
      const raw = fs.readFileSync(requirementsFile.trim(), "utf8");
      if (/^\s*allow_global_persistent_approval\s*=\s*false\b/m.test(raw)) {
        allowGlobalPersistentApproval = false;
      }
      if (/^\s*(?:allow_full_cdp|allow_full_cdp_access)\s*=\s*false\b/m.test(raw)) {
        allowFullCdp = false;
      }
    } catch {
      // Ignore unreadable requirements file
    }
  }

  return { allowGlobalPersistentApproval, allowFullCdp };
}

function normalizeBrowserUseRequirements(requirements) {
  if (!requirements || typeof requirements !== "object") {
    return { allowGlobalPersistentApproval: true, allowFullCdp: true };
  }
  const section = requirements.browserUse ?? requirements.browser_use ?? requirements;
  return {
    allowGlobalPersistentApproval:
      section?.allowGlobalPersistentApproval !== false
      && section?.allow_global_persistent_approval !== false,
    allowFullCdp:
      section?.allowFullCdp !== false
      && section?.allow_full_cdp !== false
      && section?.allow_full_cdp_access !== false,
  };
}

function assertGlobalPersistentApprovalAllowed(policy) {
  if (!policy.allowGlobalPersistentApproval) {
    throw new Error("Global persistent Browser Use approvals are disabled by enterprise policy.");
  }
}

function assertFullCdpAllowed(policy) {
  if (!policy.allowFullCdp) {
    throw new Error("Full CDP access is disabled by enterprise policy.");
  }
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
  const raw = settings.browserUse ?? defaultBrowserUsePermissions();
  const document = (raw.chromeHistoryApprovalMode === undefined || raw.fullCdpApprovalMode === undefined)
    ? {
      ...raw,
      chromeHistoryApprovalMode: raw.chromeHistoryApprovalMode ?? "alwaysAsk",
      fullCdpApprovalMode: raw.fullCdpApprovalMode ?? "alwaysAsk",
    }
    : raw;
  for (const key of [...Object.values(APPROVAL_KEYS), "fullCdpApprovalMode", "iabHistoryApprovalMode", "chromeHistoryApprovalMode"]) {
    const values = key.endsWith("HistoryApprovalMode") ? HISTORY_APPROVAL_MODES : ACTION_APPROVAL_MODES;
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
      !Object.values(POLICY_KEYS).includes(key) || !["allow", "deny", "ask"].includes(value))) {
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
  let askMatched = false;
  let permissive;
  for (const entry of entries) {
    if (!matchesOriginPattern(entry.pattern, value)) continue;
    if (entry.policy[key] === "deny") return "deny";
    if (entry.policy[key] === "ask") {
      askMatched = true;
      continue;
    }
    if (counts.get(entry.canonicalKey) === 1 && entry.policy[key] != null) permissive = entry.policy[key];
  }
  if (askMatched) return "ask";
  return permissive ?? document.defaultOriginPolicy[key] ?? null;
}

function historyDecision(mode, policy) {
  if (mode === "disabled") return "deny";
  if (mode === "neverAsk") return policy.allowGlobalPersistentApproval ? "allow" : "ask";
  return "ask";
}

function browserUseDecision(document, value, resource, requirements) {
  const policy = normalizeBrowserUseRequirements(requirements);
  if (resource === "history") return historyDecision(document.iabHistoryApprovalMode, policy);
  if (resource === "chromeHistory") return historyDecision(document.chromeHistoryApprovalMode ?? "alwaysAsk", policy);
  if (!RESOURCES.includes(resource)) throw new Error("Unsupported Browser Use permission resource.");
  if (!URL.parse(value) || !["http:", "https:"].includes(new URL(value).protocol)) return "deny";
  if (configuredPolicy(document, value, "origin") === "deny") return "deny";
  if (resource === "fullCdp" && (!document.fullCdpAccessEnabled || !policy.allowFullCdp)) return "deny";
  const rules = document.rules[resource];
  if (rules.denied.some(pattern => matchesOriginPattern(pattern, value))) return "deny";
  const sitePolicy = configuredPolicy(document, value, resource);
  if (sitePolicy === "deny") return "deny";
  if (rules.allowed.some(pattern => matchesOriginPattern(pattern, value))) return "allow";
  if (resource === "webMcp") return document.webMcpEnabled ? "allow" : "deny";
  if (sitePolicy === "ask") return "ask";
  if (resource === "fullCdp") {
    return document.fullCdpApprovalMode === "neverAsk" && policy.allowGlobalPersistentApproval ? "allow" : "ask";
  }
  return document[APPROVAL_KEYS[resource]] === "neverAsk" && policy.allowGlobalPersistentApproval ? "allow" : "ask";
}

function defaultValue(document, resource, requirements) {
  const policy = normalizeBrowserUseRequirements(requirements);
  if (resource === "webMcp") return document.webMcpEnabled ? "allow" : "block";
  if (resource === "fullCdp" && (!document.fullCdpAccessEnabled || !policy.allowFullCdp)) return "block";
  if (document.defaultOriginPolicy[POLICY_KEYS[resource]] === "deny") return "block";
  if (resource === "fullCdp") {
    return document.fullCdpApprovalMode === "neverAsk" && policy.allowGlobalPersistentApproval ? "allow" : "ask";
  }
  return document[APPROVAL_KEYS[resource]] === "neverAsk" && policy.allowGlobalPersistentApproval ? "allow" : "ask";
}

function siteValue(document, pattern, resource) {
  const rules = document.rules[resource];
  if (rules.denied.includes(pattern) || document.origins[pattern]?.[POLICY_KEYS[resource]] === "deny") return "block";
  if (rules.allowed.includes(pattern)) return "allow";
  if (["ask", "allow"].includes(document.origins[pattern]?.[POLICY_KEYS[resource]])) return "ask";
  return "default";
}

function browserUseState(document, requirements) {
  const policy = normalizeBrowserUseRequirements(requirements);
  const patterns = new Set(Object.keys(document.origins));
  for (const rules of Object.values(document.rules)) for (const pattern of [...rules.allowed, ...rules.denied]) patterns.add(pattern);
  const effectiveHistoryMode = (mode) => mode === "neverAsk" && !policy.allowGlobalPersistentApproval ? "alwaysAsk" : mode;
  return {
    iabHistoryApprovalMode: effectiveHistoryMode(document.iabHistoryApprovalMode),
    chromeHistoryApprovalMode: effectiveHistoryMode(document.chromeHistoryApprovalMode ?? "alwaysAsk"),
    fullCdpAccessEnabled: Boolean(document.fullCdpAccessEnabled && policy.allowFullCdp),
    webMcpEnabled: document.webMcpEnabled,
    defaults: Object.fromEntries(RESOURCES.map(resource => [resource, defaultValue(document, resource, policy)])),
    sites: [...patterns].sort().map(origin => ({ origin, values: Object.fromEntries(RESOURCES.map(resource => [resource, siteValue(document, origin, resource)])) })),
  };
}

function updateBrowserUsePermissions(document, request, requirements) {
  const policy = normalizeBrowserUseRequirements(requirements);
  const next = structuredClone(permissionDocument({ browserUse: document }));
  if (request.operation === "preferences") {
    for (const key of ["fullCdpAccessEnabled", "webMcpEnabled"]) if (request[key] !== undefined) {
      if (typeof request[key] !== "boolean") throw new Error(`${key} must be a boolean.`);
      if (key === "fullCdpAccessEnabled" && request[key] === true) assertFullCdpAllowed(policy);
      next[key] = request[key];
    }
    for (const key of ["iabHistoryApprovalMode", "chromeHistoryApprovalMode"]) {
      if (request[key] !== undefined) {
        if (!HISTORY_APPROVAL_MODES.includes(request[key])) throw new Error("Unsupported browser history approval mode.");
        if (request[key] === "neverAsk") assertGlobalPersistentApprovalAllowed(policy);
        next[key] = request[key];
      }
    }
    return next;
  }
  if (request.operation === "default") {
    const { resource, value } = request;
    assertValue(resource, value, false);
    if (resource === "webMcp") next.webMcpEnabled = value === "allow";
    else {
      if (value === "allow") assertGlobalPersistentApprovalAllowed(policy);
      if (resource === "fullCdp" && value !== "block") assertFullCdpAllowed(policy);
      next.defaultOriginPolicy[POLICY_KEYS[resource]] = value === "block" ? "deny" : "allow";
      if (APPROVAL_KEYS[resource]) next[APPROVAL_KEYS[resource]] = value === "allow" ? "neverAsk" : "alwaysAsk";
      if (resource === "fullCdp") next.fullCdpApprovalMode = value === "allow" ? "neverAsk" : "alwaysAsk";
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
    const rules = next.rules[resource];
    rules.allowed = rules.allowed.filter(pattern => pattern !== origin);
    rules.denied = rules.denied.filter(pattern => pattern !== origin);
    const key = POLICY_KEYS[resource];
    if (key) {
      next.origins[origin] ??= {};
      if (value === "default") delete next.origins[origin][key];
      else if (value === "block") next.origins[origin][key] = "deny";
      else if (value === "ask") next.origins[origin][key] = "ask";
      else next.origins[origin][key] = "allow";
      if (!Object.keys(next.origins[origin]).length) delete next.origins[origin];
    }
    if (value === "allow") rules.allowed.push(origin);
    if (value === "block") rules.denied.push(origin);
  }
  return next;
}

function assertValue(resource, value, site) {
  if (!RESOURCES.includes(resource) || ![...(site ? ["default"] : []), "allow", "block", ...(resource !== "webMcp" ? ["ask"] : [])].includes(value)) {
    throw new Error("Unsupported Browser Use permission setting.");
  }
}

module.exports = { RESOURCES, defaultBrowserUsePermissions, parseOriginPattern, matchesOriginPattern, permissionDocument,
  browserUseDecision, browserUseState, updateBrowserUsePermissions, readBrowserUseRequirements, normalizeBrowserUseRequirements };
