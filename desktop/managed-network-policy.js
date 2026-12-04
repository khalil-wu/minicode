"use strict";

const fs = require("node:fs");
const path = require("node:path");

// Track dedicated external-egress sessions (embedded browser, MCP App, in-memory
// visualization sandboxes) that enforce managed network policy inside their own
// webRequest.onBeforeRequest chain, so global session-created hooks never overwrite them.
const managedNetworkSessions = new WeakSet();

function markManagedNetworkSession(ses) {
  if (ses && (typeof ses === "object" || typeof ses === "function")) {
    managedNetworkSessions.add(ses);
  }
}

function isManagedNetworkSession(ses) {
  if (!ses || (typeof ses !== "object" && typeof ses !== "function")) return false;
  return managedNetworkSessions.has(ses);
}

function normalizeHostnameForPolicy(rawHost) {
  let host = String(rawHost || "").trim();
  if (!host) return "";
  if (host.startsWith("[") && host.endsWith("]")) {
    host = host.slice(1, -1).trim();
  }
  host = host.replace(/\.+$/, "").toLowerCase();
  return host;
}

function isLoopbackHost(rawHost) {
  const host = normalizeHostnameForPolicy(rawHost);
  if (!host) return false;
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host === "::1" || host === "0:0:0:0:0:0:0:1") return true;
  if (host.startsWith("::ffff:")) {
    const mapped = host.slice("::ffff:".length);
    if (/^7f[0-9a-f]{2}:[0-9a-f]{1,4}$/.test(mapped)) return true;
    return isLoopbackHost(mapped);
  }
  const parts = host.split(".");
  if (parts.length === 4 && parts.every(part => /^\d+$/.test(part) && Number(part) >= 0 && Number(part) <= 255)) {
    return Number(parts[0]) === 127;
  }
  return false;
}

function normalizeManagedRule(rawRule) {
  const trimmed = String(rawRule || "").trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("*.")) {
    const suffix = normalizeHostnameForPolicy(trimmed.slice(2));
    return suffix ? `*.${suffix}` : "";
  }
  return normalizeHostnameForPolicy(trimmed);
}

function hostMatchesManagedDenyRule(rawHost, rawRule) {
  const host = normalizeHostnameForPolicy(rawHost);
  const pattern = normalizeManagedRule(rawRule);
  if (!host || !pattern) return false;
  if (pattern.startsWith("*.")) {
    const suffix = pattern.slice(2);
    return host === suffix || host.endsWith(`.${suffix}`);
  }
  return host === pattern;
}

function isManagedBlockedUrl(rawUrl, blockedRules) {
  if (!rawUrl || !blockedRules) return false;
  const rules = Array.isArray(blockedRules)
    ? blockedRules
    : (blockedRules instanceof Set ? Array.from(blockedRules) : []);
  if (rules.length === 0) return false;
  let parsed;
  try {
    parsed = typeof rawUrl === "string" ? new URL(rawUrl) : rawUrl;
  } catch {
    return false;
  }
  if (!parsed || !["http:", "https:", "ws:", "wss:"].includes(parsed.protocol)) {
    return false;
  }
  if (isLoopbackHost(parsed.hostname)) {
    return false;
  }
  for (const rule of rules) {
    if (hostMatchesManagedDenyRule(parsed.hostname, rule)) {
      return true;
    }
  }
  return false;
}

function readManagedBlockedHosts({ userDataDir = "", env = process.env } = {}) {
  const hosts = new Set();
  const envRaw = String(env?.MINICODE_MANAGED_BLOCKED_HOSTS || "");
  for (const raw of envRaw.split(/[\s,;]+/)) {
    const normalized = normalizeManagedRule(raw);
    if (normalized) hosts.add(normalized);
  }
  if (userDataDir) {
    try {
      const policyFile = path.join(userDataDir, "managed-network-policy.json");
      if (fs.existsSync(policyFile)) {
        const parsed = JSON.parse(fs.readFileSync(policyFile, "utf8"));
        const denied = Array.isArray(parsed?.blockedHosts)
          ? parsed.blockedHosts
          : (Array.isArray(parsed?.deniedHosts) ? parsed.deniedHosts : []);
        for (const raw of denied) {
          if (typeof raw !== "string") continue;
          const normalized = normalizeManagedRule(raw);
          if (normalized) hosts.add(normalized);
        }
      }
    } catch {
      // Ignore unreadable managed network policy file
    }
  }
  return hosts;
}

module.exports = {
  normalizeHostnameForPolicy,
  isLoopbackHost,
  hostMatchesManagedDenyRule,
  isManagedBlockedUrl,
  readManagedBlockedHosts,
  markManagedNetworkSession,
  isManagedNetworkSession,
};
