"use strict";

const fs = require("node:fs");
const { isIP } = require("node:net");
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

function parseStrictIpv4Octets(host) {
  if (typeof host !== "string" || !/^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){3}$/.test(host)) {
    return null;
  }
  const parts = host.split(".").map(Number);
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) {
    return null;
  }
  return parts;
}

// Strict RFC 4291 8-hextet IPv6 parser (rejects zone IDs such as %lo0 / %25lo0,
// matching CodexCLI codex_network_proxy::policy, Batch 29 desktop parsers, and WHATWG URL).
function parseIpv6Hextets(host) {
  if (typeof host !== "string" || !host) return null;
  const compressionIndex = host.indexOf("::");
  let leftTokens;
  let rightTokens = null;
  if (compressionIndex !== -1) {
    if (host.indexOf("::", compressionIndex + 1) !== -1) return null;
    const leftRaw = host.slice(0, compressionIndex);
    const rightRaw = host.slice(compressionIndex + 2);
    leftTokens = leftRaw ? leftRaw.split(":") : [];
    rightTokens = rightRaw ? rightRaw.split(":") : [];
  } else {
    leftTokens = host.split(":");
  }
  const parseTokens = (tokens, allowIpv4Tail) => {
    const out = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const seg = tokens[i];
      if (!seg) return null;
      if (seg.includes(".")) {
        if (!allowIpv4Tail || i !== tokens.length - 1) return null;
        const ipv4 = parseStrictIpv4Octets(seg);
        if (!ipv4) return null;
        out.push((ipv4[0] << 8) | ipv4[1], (ipv4[2] << 8) | ipv4[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(seg)) return null;
        out.push(Number.parseInt(seg, 16));
      }
    }
    return out;
  };
  const left = parseTokens(leftTokens, rightTokens === null);
  if (!left) return null;
  if (rightTokens === null) return left.length === 8 ? left : null;
  const right = parseTokens(rightTokens, true);
  if (!right) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return null;
  return [...left, ...new Array(missing).fill(0), ...right];
}

// Strict loopback exemption predicate (RFC 4291 §2.5.3 ::1/128, RFC 1122 127.0.0.0/8,
// and IPv4-mapped ::ffff:127.0.0.0/104). Intentionally excludes unspecified (:: / 0.0.0.0)
// and deprecated IPv4-compatible ::/96 (::127.0.0.1 / ::7f00:1) so managed deny rules
// fail closed rather than exempting non-loopback addresses.
function isLoopbackHost(rawHost) {
  const host = normalizeHostnameForPolicy(rawHost);
  if (!host) return false;
  if (host.includes(":")) {
    const h = parseIpv6Hextets(host);
    if (!h) return false;
    if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0
      && h[4] === 0 && h[5] === 0 && h[6] === 0 && h[7] === 1) {
      return true;
    }
    if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0
      && h[4] === 0 && h[5] === 0xffff) {
      return ((h[6] >> 8) & 0xff) === 127;
    }
    return false;
  }
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  const parts = parseStrictIpv4Octets(host);
  return parts ? parts[0] === 127 : false;
}

function isLoopbackIpv6Hextets(h) {
  return h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0
    && h[4] === 0 && h[5] === 0 && h[6] === 0 && (h[7] === 0 || h[7] === 1);
}

function isAlwaysBlockedNonLoopbackIpv6Hextets(h) {
  return (
    // Deprecated IPv4-compatible ::/96 (excluding :: and ::1, handled as loopback)
    (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0
      && !(h[6] === 0 && (h[7] === 0 || h[7] === 1)))
    // RFC 8215 local-use NAT64 64:ff9b:1::/48
    || (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0x0001)
    // RFC 3849 documentation 2001:db8::/32
    || (h[0] === 0x2001 && h[1] === 0x0db8)
    // Multicast ff00::/8
    || ((h[0] & 0xff00) === 0xff00)
  );
}

function isPrivateLanIpv6Hextets(h) {
  // ULA fc00::/7 or link-local fe80::/10
  return (h[0] & 0xfe00) === 0xfc00 || (h[0] & 0xffc0) === 0xfe80;
}

function extractIpv4FromMappedIpv6(normalized, hextets) {
  const h = hextets === undefined ? parseIpv6Hextets(normalized) : hextets;
  if (!h) return null;
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0xffff) {
    return [(h[6] >> 8) & 0xff, h[6] & 0xff, (h[7] >> 8) & 0xff, h[7] & 0xff];
  }
  return null;
}

function isLoopbackIpv4(ipv4) {
  return ipv4[0] === 127 || ipv4[0] === 0;
}

function isPrivateLanIpv4(ipv4) {
  const [a, b] = ipv4;
  return a === 10
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168);
}

function isAlwaysBlockedIpv4(ipv4) {
  const [a, b, c] = ipv4;
  return isLoopbackIpv4(ipv4)
    || (a === 169 && b === 254)
    || (a === 192 && b === 0 && (c === 0 || c === 2))
    || (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100)))
    || (a === 203 && b === 0 && c === 113)
    || a >= 224;
}

// Intentionally broader than isLoopbackHost (deny-rule exemption):
// includes 0.0.0.0/8, ::, ::ffff:0.0.0.0/104, and localhost.localdomain so
// sandboxes and the embedded browser block or require explicit local approval.
function isLocalOrUnspecifiedLoopbackHost(rawHost) {
  const normalized = normalizeHostnameForPolicy(rawHost);
  if (!normalized) return false;
  if (normalized.includes(":")) {
    if (isIP(normalized) !== 6) return false;
    const hextets = parseIpv6Hextets(normalized);
    if (!hextets) return false;
    if (isLoopbackIpv6Hextets(hextets)) return true;
    const mapped = extractIpv4FromMappedIpv6(normalized, hextets);
    return mapped ? isLoopbackIpv4(mapped) : false;
  }
  if (normalized === "localhost" || normalized === "localhost.localdomain" || normalized.endsWith(".localhost")) return true;
  const ipv4 = parseStrictIpv4Octets(normalized);
  return ipv4 ? isLoopbackIpv4(ipv4) : false;
}

function isAlwaysBlockedNonLoopbackHost(rawHost) {
  const normalized = normalizeHostnameForPolicy(rawHost);
  if (!normalized || isLocalOrUnspecifiedLoopbackHost(rawHost)) return false;
  if (isIP(normalized) === 6) {
    const hextets = parseIpv6Hextets(normalized);
    if (!hextets) return false;
    const mapped = extractIpv4FromMappedIpv6(normalized, hextets);
    if (mapped) return isAlwaysBlockedIpv4(mapped);
    return isAlwaysBlockedNonLoopbackIpv6Hextets(hextets);
  }
  const ipv4 = parseStrictIpv4Octets(normalized);
  return ipv4 ? isAlwaysBlockedIpv4(ipv4) : false;
}

function isAlwaysBlockedHost(rawHost) {
  return isLocalOrUnspecifiedLoopbackHost(rawHost) || isAlwaysBlockedNonLoopbackHost(rawHost);
}

function isPrivateNetworkHost(rawHost) {
  const normalized = normalizeHostnameForPolicy(rawHost);
  if (!normalized || isAlwaysBlockedHost(rawHost)) return false;
  if (normalized.includes(":")) {
    if (isIP(normalized) !== 6) return false;
    const hextets = parseIpv6Hextets(normalized);
    if (!hextets) return false;
    const mapped = extractIpv4FromMappedIpv6(normalized, hextets);
    if (mapped) return isPrivateLanIpv4(mapped);
    return isPrivateLanIpv6Hextets(hextets);
  }
  if (
    normalized.endsWith(".local")
    || normalized.endsWith(".internal")
    || normalized.endsWith(".lan")
    || normalized.endsWith(".home.arpa")
  ) {
    return true;
  }
  const ipv4 = parseStrictIpv4Octets(normalized);
  return ipv4 ? isPrivateLanIpv4(ipv4) : false;
}

function isPrivateOrLinkLocalHost(rawHost) {
  return isAlwaysBlockedNonLoopbackHost(rawHost) || isPrivateNetworkHost(rawHost);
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
  parseStrictIpv4Octets,
  parseIpv6Hextets,
  isLoopbackHost,
  isLocalOrUnspecifiedLoopbackHost,
  isAlwaysBlockedNonLoopbackHost,
  isAlwaysBlockedHost,
  isPrivateNetworkHost,
  isPrivateOrLinkLocalHost,
  hostMatchesManagedDenyRule,
  isManagedBlockedUrl,
  readManagedBlockedHosts,
  markManagedNetworkSession,
  isManagedNetworkSession,
};
