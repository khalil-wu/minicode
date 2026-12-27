"use strict";

const path = require("node:path");
const fs = require("node:fs");
const { isIP } = require("node:net");
const { randomUUID, createHash } = require("node:crypto");
const {
  MCP_ANNOTATION_BINDING_NAME,
  MCP_ANNOTATION_WORLD_NAME,
  SITE_AUTH_WINDOW_MS,
  buildMcpAnnotationRuntimeScript,
} = require("./mcp-annotation-runtime");
const {
  isManagedBlockedUrl,
  readManagedBlockedHosts,
  markManagedNetworkSession,
} = require("./managed-network-policy");

const MCP_APP_SCHEME = "minicode-mcp-host";
const MCP_APP_PARTITION = "persist:minicode-mcp-apps";
const MCP_APP_CONNECTOR_PARTITION_PREFIX = "persist:minicode-mcp-conn-";
const MCP_APP_ISOLATED_PARTITION_PREFIX = "persist:minicode-mcp-app-";
const MCP_APP_PARTITION_DIR_RE = /^minicode-mcp-(?:apps|conn-[a-f0-9]{48}|app-[a-f0-9]{32})$/;
const MCP_APP_PARTITIONS_REGISTRY_FILE = "mcp-app-partitions.json";
const persistedPartitionsBySession = new WeakMap();

function isPersistentMcpAppPartition(partition) {
  if (typeof partition !== "string" || !partition.startsWith("persist:")) return false;
  return MCP_APP_PARTITION_DIR_RE.test(partition.slice("persist:".length));
}
const MAX_DIAGNOSTIC_ENTRIES = 50;
const MAX_CONSOLE_DIAGNOSTIC_ENTRIES = 50;
const MAX_CONSOLE_MESSAGE_CHARS = 4096;
const VISUALIZATION_SCHEME = "minicode-visualization";
const VISUALIZATION_PARTITION_PREFIX = "minicode-visualization-sandbox:";
const LOCAL_NETWORK_VISUALIZATION_PREFIX = "local-network-visualization-";
const VISUALIZATION_GUEST_CHANNEL = "minicode:visualization:guest-init";
const VISUALIZATION_HOST_CHANNEL = "minicode:visualization:host-init";
const REQUIRED_PORTS = ["navigate", "notifyMcpAppsHostContext", "notifyMcpAppsToolCancelled",
  "notifyMcpAppsToolInput", "notifyMcpAppsToolResult", "requestMcpAppsResourceTeardown",
  "runWidgetCode", "setAdditionalGlobals", "setSafeArea", "setTheme", "setWidgetData", "setWidgetView"];
const ALLOWED_PORTS = new Set([...REQUIRED_PORTS, "applyAutofillCandidate", "getCurrentPath",
  "notifyMcpAppsMcpNotification", "prepareEnvironment", "runUserCode", "screenshot", "stop"]);
const VISUALIZATION_RESOURCES = ["blob:", "data:", "https://persistent.oaistatic.com/plugins/visualize/",
  "https://cdnjs.cloudflare.com", "https://cdn.jsdelivr.net", "https://cdn.tailwindcss.com",
  "https://esm.sh", "https://fonts.bunny.net", "https://fonts.googleapis.com",
  "https://fonts.gstatic.com", "https://unpkg.com"].join(" ");
const VISUALIZATION_PARENT_CSP = ["default-src 'none'", "base-uri 'none'", "object-src 'none'", "form-action 'none'",
  `script-src 'self' 'unsafe-inline' 'unsafe-eval' ${VISUALIZATION_RESOURCES}`,
  `style-src 'unsafe-inline' ${VISUALIZATION_RESOURCES}`, `img-src ${VISUALIZATION_RESOURCES}`,
  `font-src ${VISUALIZATION_RESOURCES}`, `media-src ${VISUALIZATION_RESOURCES}`,
  "frame-src about: blob:", "connect-src blob: data:", "worker-src blob:"].join("; ");
const VISUALIZATION_OFFLINE_PARENT_CSP = ["default-src 'none'", "base-uri 'none'", "object-src 'none'", "form-action 'none'",
  "script-src 'self' 'unsafe-inline' 'unsafe-eval' blob: data:",
  "style-src 'unsafe-inline' blob: data:", "img-src blob: data:",
  "font-src blob: data:", "media-src blob: data:",
  "frame-src about: blob:", "connect-src blob: data:", "worker-src blob:"].join("; ");

const SANDBOX_PRIVILEGED_SCHEMES = Object.freeze([MCP_APP_SCHEME, VISUALIZATION_SCHEME].map(scheme => ({
  scheme,
  privileges: { standard: true, secure: true, supportFetchAPI: true },
})));

function registerSandboxSchemes(protocol, extraSchemes = []) {
  const extras = Array.isArray(extraSchemes) ? extraSchemes.filter(Boolean) : [];
  protocol.registerSchemesAsPrivileged([...SANDBOX_PRIVILEGED_SCHEMES, ...extras]);
}

const originOf = url => `${url.protocol}//${url.host}`;
const safeParseUrl = value => {
  if (typeof value !== "string" || !value) return null;
  try { return new URL(value); } catch { return null; }
};
// Upstream app.asar:.vite/build/early-bootstrap.js @272998 (module 17984 mn.J) adapted to MiniCode's scheme/host.
const visualizationOrigin = value => {
  const parsed = safeParseUrl(value);
  if (
    !parsed
    || parsed.protocol !== `${VISUALIZATION_SCHEME}:`
    || parsed.port !== ""
    || parsed.username !== ""
    || parsed.password !== ""
    || !VISUALIZATION_HOST_RE.test(parsed.hostname)
  ) {
    return null;
  }
  return originOf(parsed);
};
const normalizeHostname = value => {
  let host = String(value || "").trim();
  if (!host) return "";
  if (host.startsWith("[") && host.endsWith("]")) {
    host = host.slice(1, -1).trim();
  }
  return host.replace(/\.+$/, "").toLowerCase();
};
const parseIpv4Host = host => {
  if (isIP(host) !== 4) return null;
  const parts = host.split(".").map(part => Number(part));
  if (parts.length !== 4 || parts.some(part => !Number.isInteger(part) || part < 0 || part > 255)) return null;
  return parts;
};
const parseIpv6Hextets = host => {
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
        const ipv4 = parseIpv4Host(seg);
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
};
const isLoopbackIpv6Hextets = h => (
  h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0
  && h[4] === 0 && h[5] === 0 && h[6] === 0 && (h[7] === 0 || h[7] === 1)
);
const isAlwaysBlockedNonLoopbackIpv6Hextets = h => (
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
const isPrivateLanIpv6Hextets = h => (
  // ULA fc00::/7 or link-local fe80::/10
  (h[0] & 0xfe00) === 0xfc00 || (h[0] & 0xffc0) === 0xfe80
);
const extractIpv4FromMappedIpv6 = (normalized, hextets) => {
  const h = hextets === undefined ? parseIpv6Hextets(normalized) : hextets;
  if (!h) return null;
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0xffff) {
    return [(h[6] >> 8) & 0xff, h[6] & 0xff, (h[7] >> 8) & 0xff, h[7] & 0xff];
  }
  return null;
};
const isLoopbackIpv4 = ipv4 => ipv4[0] === 127 || ipv4[0] === 0;
const isPrivateLanIpv4 = ipv4 => {
  const [a, b] = ipv4;
  return a === 10
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168);
};
const isAlwaysBlockedIpv4 = ipv4 => {
  const [a, b, c] = ipv4;
  return isLoopbackIpv4(ipv4)
    || (a === 169 && b === 254)
    || (a === 192 && b === 0 && (c === 0 || c === 2))
    || (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100)))
    || (a === 203 && b === 0 && c === 113)
    || a >= 224;
};
const isLoopbackHost = hostname => {
  const normalized = normalizeHostname(hostname);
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
  const ipv4 = parseIpv4Host(normalized);
  return ipv4 ? isLoopbackIpv4(ipv4) : false;
};
const isAlwaysBlockedNonLoopbackHost = hostname => {
  const normalized = normalizeHostname(hostname);
  if (!normalized || isLoopbackHost(hostname)) return false;
  if (isIP(normalized) === 6) {
    const hextets = parseIpv6Hextets(normalized);
    if (!hextets) return false;
    const mapped = extractIpv4FromMappedIpv6(normalized, hextets);
    if (mapped) return isAlwaysBlockedIpv4(mapped);
    return isAlwaysBlockedNonLoopbackIpv6Hextets(hextets);
  }
  const ipv4 = parseIpv4Host(normalized);
  return ipv4 ? isAlwaysBlockedIpv4(ipv4) : false;
};
const isAlwaysBlockedHost = hostname => (
  isLoopbackHost(hostname) || isAlwaysBlockedNonLoopbackHost(hostname)
);
const isPrivateNetworkHost = hostname => {
  const normalized = normalizeHostname(hostname);
  if (!normalized || isAlwaysBlockedHost(hostname)) return false;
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
  const ipv4 = parseIpv4Host(normalized);
  return ipv4 ? isPrivateLanIpv4(ipv4) : false;
};
const normalizePermissionDeclarations = input => {
  const src = input && typeof input === "object"
    ? (input.permissionDeclarations && typeof input.permissionDeclarations === "object"
      ? input.permissionDeclarations
      : input.permissions && typeof input.permissions === "object"
        ? input.permissions
        : input)
    : {};
  return {
    "local-network": Boolean(src["local-network"] ?? src.localNetwork),
    "loopback-network": Boolean(src["loopback-network"] ?? src.loopbackNetwork),
  };
};
const normalizeAllowedOrigins = input => {
  const rawList = Array.isArray(input)
    ? input
    : Array.isArray(input?.allowedOrigins)
      ? input.allowedOrigins
      : Array.isArray(input?.permissionDeclarations?.allowedOrigins)
        ? input.permissionDeclarations.allowedOrigins
        : Array.isArray(input?.permissions?.allowedOrigins)
          ? input.permissions.allowedOrigins
          : null;
  if (!rawList) return null;
  const normalized = [];
  for (const entry of rawList) {
    if (typeof entry !== "string") continue;
    const trimmed = entry.trim();
    if (!trimmed) continue;
    if (trimmed === "*") {
      normalized.push({ wildcardAll: true });
      continue;
    }
    const wildcardMatch = /^(https?|wss?):\/\/\*\.([a-z0-9.-]+)(?::(\d+))?$/i.exec(trimmed);
    if (wildcardMatch) {
      normalized.push({
        protocol: `${wildcardMatch[1].toLowerCase()}:`,
        hostSuffix: `.${wildcardMatch[2].toLowerCase()}`,
        port: wildcardMatch[3] || "",
      });
      continue;
    }
    const parsed = safeParseUrl(trimmed);
    if (parsed && ["http:", "https:", "ws:", "wss:"].includes(parsed.protocol)) {
      normalized.push({
        protocol: parsed.protocol,
        origin: originOf(parsed),
        hostname: normalizeHostname(parsed.hostname),
        port: parsed.port || "",
      });
    }
  }
  return normalized;
};
const protocolsCompatible = (ruleProtocol, requestProtocol) => {
  if (ruleProtocol === requestProtocol) return true;
  if (ruleProtocol === "https:" && requestProtocol === "wss:") return true;
  if (ruleProtocol === "http:" && requestProtocol === "ws:") return true;
  return false;
};
const isOriginAllowedByList = (url, allowedOrigins) => {
  if (!Array.isArray(allowedOrigins)) return true;
  const reqHost = normalizeHostname(url.hostname);
  const reqPort = url.port || "";
  for (const rule of allowedOrigins) {
    if (rule.wildcardAll) return true;
    if (!protocolsCompatible(rule.protocol, url.protocol)) continue;
    if (rule.hostSuffix) {
      if (reqHost.endsWith(rule.hostSuffix) && (!rule.port || rule.port === reqPort)) return true;
      continue;
    }
    if (rule.hostname === reqHost && rule.port === reqPort) return true;
  }
  return false;
};
const isSameFrameOrigin = (url, frameOrigin) => {
  const frameUrl = safeParseUrl(frameOrigin);
  if (!frameUrl) return false;
  if (originOf(url) === frameOrigin) return true;
  return protocolsCompatible(frameUrl.protocol, url.protocol) && url.host === frameUrl.host;
};
const sameDocument = (left, right) => {
  const a = safeParseUrl(left), b = safeParseUrl(right);
  return a !== null && b !== null && a.protocol === b.protocol && a.host === b.host
    && a.pathname === b.pathname && a.search === b.search;
};
const parseViewInstanceId = value => {
  if (typeof value === "number") return Number.isSafeInteger(value) && value >= 0 ? value : null;
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    const parsed = Number(value.trim());
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
  }
  return null;
};
const visualizationInitIdFromUrl = value => {
  const url = safeParseUrl(value);
  if (!url || url.protocol !== `${VISUALIZATION_SCHEME}:`) return null;
  const initId = new URLSearchParams(url.hash.replace(/^#/, "")).get("initId");
  return initId && /^[A-Za-z0-9_-]{1,128}$/.test(initId) ? initId : null;
};
const validPortNames = names => Array.isArray(names) && names.every(name => typeof name === "string")
  && new Set(names).size === names.length && REQUIRED_PORTS.every(name => names.includes(name))
  && names.every(name => ALLOWED_PORTS.has(name));

/** Native Nh13.D iterates Unicode code points, not encoded bytes. */
function visualizationScopeHash(value) {
  let hash = 0xcbf29ce484222325n;
  for (const character of value) {
    hash ^= BigInt(character.codePointAt(0));
    hash = BigInt.asUintN(64, 1099511628211n * hash);
  }
  return hash.toString(16).padStart(16, "0").slice(0, 16);
}

// Upstream app.asar:.vite/build/early-bootstrap-601-123723b3f74b8be0.js @3295576 (ePe), @3307526 (copyDashboardChart)
const VISUALIZATION_SANDBOX_ID_RE = /^(?:local-network-)?visualization-[0-9a-f]{16}$/;
const VISUALIZATION_HOST_RE = /^codex-inline-visualization-[0-9a-f]{16}$/;
const MAX_DASHBOARD_CHART_BYTES = 0x1000000;
const MAX_DASHBOARD_CHART_DIMENSION = 8192;
const MAX_DASHBOARD_CHART_PIXELS = 0x1000000;
const PNG_IHDR_HEADER_HEX = "89504e470d0a1a0a0000000d49484452";

/** One registered guest attachment chain owns both kinds, as in native main. */
function createSandboxServices({
  session,
  ipcMain,
  logger,
  clock = () => performance.now(),
  Menu = null,
  clipboard = null,
  nativeImage = null,
  userDataDir = "",
  getManagedBlockedHosts = null,
}) {
  const resolveManagedBlockedHosts = () => (
    typeof getManagedBlockedHosts === "function"
      ? getManagedBlockedHosts()
      : readManagedBlockedHosts({ userDataDir })
  );
  const surfaces = new Map();
  const owners = new Map();
  const pendingGuests = new Map();
  const guests = new Map();
  const userActivations = new WeakMap();
  const debuggerAttachments = new WeakMap();
  const frozenGuests = new WeakMap();
  const visualizationSessions = new Map();
  const mcpSessions = new Map();
  const surfaceDiagnostics = new Map();
  let diagnosticSeq = 0;
  const getDiagnosticBucket = (surfaceId) => {
    let bucket = surfaceDiagnostics.get(surfaceId);
    if (!bucket) {
      bucket = { entries: [], consoleEntries: [], consoleLimitNotice: null };
      surfaceDiagnostics.set(surfaceId, bucket);
    }
    return bucket;
  };
  const report = (reason, details) => logger(`visualization_sandbox.init_rejected ${JSON.stringify({ reason, ...details })}`);
  const guestSurface = contents => guests.get(contents.id)?.surface;
  const partitionsRegistryPath = userDataDir ? path.join(userDataDir, MCP_APP_PARTITIONS_REGISTRY_FILE) : "";

  const getSessionPartitionRegistry = () => {
    if (!session || (typeof session !== "object" && typeof session !== "function")) return null;
    let set = persistedPartitionsBySession.get(session);
    if (!set) {
      set = new Set();
      persistedPartitionsBySession.set(session, set);
    }
    return set;
  };

  const readPersistedPartitionRegistry = () => {
    const partitions = new Set();
    if (!partitionsRegistryPath || typeof fs.readFileSync !== "function") return partitions;
    try {
      const raw = JSON.parse(fs.readFileSync(partitionsRegistryPath, "utf8"));
      const items = Array.isArray(raw) ? raw : (Array.isArray(raw?.partitions) ? raw.partitions : []);
      for (const item of items) {
        if (isPersistentMcpAppPartition(item)) partitions.add(item);
      }
    } catch { /* missing or malformed registry is non-fatal */ }
    return partitions;
  };

  const writePersistedPartitionRegistry = (partitions) => {
    if (!partitionsRegistryPath || typeof fs.writeFileSync !== "function") return;
    try {
      if (typeof fs.mkdirSync === "function") {
        fs.mkdirSync(path.dirname(partitionsRegistryPath), { recursive: true });
      }
      const list = Array.from(partitions).filter(isPersistentMcpAppPartition).sort();
      fs.writeFileSync(partitionsRegistryPath, `${JSON.stringify({ version: 1, partitions: list }, null, 2)}\n`, "utf8");
    } catch { /* best-effort persistence */ }
  };

  const recordPersistentMcpPartition = (partition) => {
    if (!isPersistentMcpAppPartition(partition)) return;
    getSessionPartitionRegistry()?.add(partition);
    if (partitionsRegistryPath) {
      const saved = readPersistedPartitionRegistry();
      if (!saved.has(partition)) {
        saved.add(partition);
        writePersistedPartitionRegistry(saved);
      }
    }
  };

  const recordDiagnostic = (surfaceId, entry) => {
    const bucket = getDiagnosticBucket(surfaceId);
    bucket.entries.push({ seq: diagnosticSeq++, at: Date.now(), ...entry });
    if (bucket.entries.length > MAX_DIAGNOSTIC_ENTRIES) {
      bucket.entries.splice(0, bucket.entries.length - MAX_DIAGNOSTIC_ENTRIES);
    }
  };
  const recordConsoleDiagnostic = (surfaceId, entry) => {
    const bucket = getDiagnosticBucket(surfaceId);
    bucket.consoleEntries.push({ seq: diagnosticSeq++, at: Date.now(), ...entry });
    if (bucket.consoleEntries.length > MAX_CONSOLE_DIAGNOSTIC_ENTRIES) {
      bucket.consoleEntries.splice(0, bucket.consoleEntries.length - MAX_CONSOLE_DIAGNOSTIC_ENTRIES);
    }
  };
  const recordConsoleLimitNotice = (surfaceId, entry) => {
    const bucket = getDiagnosticBucket(surfaceId);
    bucket.consoleLimitNotice = { seq: diagnosticSeq++, at: Date.now(), ...entry };
  };

  function getMcpSession(partition) {
    if (mcpSessions.has(partition)) {
      recordPersistentMcpPartition(partition);
      return mcpSessions.get(partition);
    }
    const isolated = session.fromPartition(partition);
    recordPersistentMcpPartition(partition);
    markManagedNetworkSession(isolated);
    try { isolated.setWebsiteReportingEnabled?.(false); } catch {}
    isolated.setPermissionCheckHandler((contents, permission, origin) => {
      const surface = contents && guestSurface(contents);
      const parsedOrigin = safeParseUrl(origin);
      if (!surface || surface.kind !== "mcp" || !parsedOrigin || originOf(parsedOrigin) !== surface.frameOrigin) return false;
      if (permission === "mediaKeySystem") return true;
      if (permission === "local-network" || permission === "loopback-network") {
        return Boolean(surface.permissionDeclarations?.[permission]);
      }
      return false;
    });
    isolated.setPermissionRequestHandler((contents, permission, callback, details) => {
      const surface = guestSurface(contents);
      const parsedReq = safeParseUrl(details?.requestingUrl);
      const sameFrame = surface?.kind === "mcp" && parsedReq !== null && originOf(parsedReq) === surface.frameOrigin;
      let allowed = sameFrame && permission === "mediaKeySystem";
      if (sameFrame && (permission === "local-network" || permission === "loopback-network")) {
        allowed = Boolean(surface.permissionDeclarations?.[permission]);
      }
      if (sameFrame && permission === "clipboard-sanitized-write") {
        const activation = userActivations.get(contents);
        userActivations.delete(contents);
        allowed = activation !== undefined && clock() - activation.at <= 5000;
      }
      callback(Boolean(allowed));
    });
    isolated.on("will-download", (event, item, contents) => {
      const surface = contents ? guestSurface(contents) : null;
      if (surface?.id) {
        recordDiagnostic(surface.id, {
          type: "download-blocked",
          url: String(item?.getURL?.() || "").slice(0, 300),
        });
      }
      event.preventDefault();
      item?.cancel?.();
    });
    isolated.webRequest.onBeforeRequest((request, callback) => {
      const url = safeParseUrl(request.url);
      if (!url) { callback({ cancel: true }); return; }
      const supported = ["http:", "https:", "ws:", "wss:", "data:", "blob:", "about:", `${MCP_APP_SCHEME}:`].includes(url.protocol);
      const surface = guests.get(request.webContentsId)?.surface;
      if (!supported) {
        callback({ cancel: true });
        return;
      }
      if (isManagedBlockedUrl(request.url, resolveManagedBlockedHosts())) {
        if (surface?.id) {
          recordDiagnostic(surface.id, {
            type: "network-blocked",
            reason: "managed-network-policy-denied",
            url: request.url.slice(0, 300),
          });
        }
        callback({ cancel: true });
        return;
      }
      if (request.resourceType === "mainFrame") {
        callback({ cancel: surface?.kind !== "mcp" || !sameDocument(surface.src, request.url) });
        return;
      }
      if (["http:", "https:", "ws:", "wss:"].includes(url.protocol)) {
        if (!surface || surface.kind !== "mcp") {
          callback({ cancel: true });
          return;
        }
        if (isSameFrameOrigin(url, surface.frameOrigin)) {
          callback({ cancel: false });
          return;
        }
        if (isLoopbackHost(url.hostname)) {
          if (!surface.permissionDeclarations?.["loopback-network"]) {
            recordDiagnostic(surface.id, {
              type: "network-blocked",
              reason: "loopback-network-denied",
              url: request.url.slice(0, 300),
            });
            callback({ cancel: true });
            return;
          }
        } else if (isAlwaysBlockedNonLoopbackHost(url.hostname)
          || (isPrivateNetworkHost(url.hostname) && !surface.permissionDeclarations?.["local-network"])) {
          recordDiagnostic(surface.id, {
            type: "network-blocked",
            reason: "local-network-denied",
            url: request.url.slice(0, 300),
          });
          callback({ cancel: true });
          return;
        }
        if (surface.allowedOrigins !== null && !isOriginAllowedByList(url, surface.allowedOrigins)) {
          recordDiagnostic(surface.id, {
            type: "network-blocked",
            reason: "origin-not-allowed",
            url: request.url.slice(0, 300),
          });
          callback({ cancel: true });
          return;
        }
      }
      callback({ cancel: false });
    });
    isolated.protocol.handle(MCP_APP_SCHEME, request => {
      const url = safeParseUrl(request.url);
      if (!url) return new Response("Invalid MCP App URL", { status: 400 });
      const surface = surfaces.get(url.pathname.slice(1));
      if (url.hostname !== "view" || surface?.kind !== "mcp" || surface.partition !== partition) {
        return new Response("MCP App has closed", { status: 410 });
      }
      const html = `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;width:100%;height:100%;overflow:hidden;background:transparent}iframe{width:100%;height:100%;border:0;display:block}</style></head><body><iframe sandbox="allow-scripts allow-same-origin" referrerpolicy="no-referrer" allow="fullscreen *; encrypted-media *; clipboard-write *; camera 'none'; microphone 'none'; geolocation 'none'" allowfullscreen src="${surface.frameUrl}"></iframe></body></html>`;
      return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline'; frame-src ${surface.frameOrigin}`,
        "Cache-Control": "no-store" } });
    });
    mcpSessions.set(partition, isolated);
    return isolated;
  }

  function visualizationSession(partition) {
    if (visualizationSessions.has(partition)) return visualizationSessions.get(partition).session;
    const isolated = session.fromPartition(partition);
    markManagedNetworkSession(isolated);
    try { isolated.setWebsiteReportingEnabled?.(false); } catch {}
    const onWillDownload = (event, item, contents) => {
      const surface = contents ? guestSurface(contents) : null;
      if (surface?.id) {
        recordDiagnostic(surface.id, {
          type: "download-blocked",
          url: String(item?.getURL?.() || "").slice(0, 300),
        });
      }
      event.preventDefault();
      item?.cancel?.();
    };
    // Upstream app.asar:.vite/build/early-bootstrap-601-123723b3f74b8be0.js @956586 (mk), @4451812 (n):
    // Only partitions starting with `<prefix>:local-network-visualization-` use `permissionHandling: "electron"`
    // and allow `local-network` when requestingUrl origin matches surface.origin. Standard Electron 43.8.6
    // lacks the custom Owl `FromPartitionOptions.permissionHandling` option, so we track it here.
    // All other visualization sandboxes and all other permissions remain strictly default-deny.
    const permissionHandling = partition.startsWith(`${VISUALIZATION_PARTITION_PREFIX}${LOCAL_NETWORK_VISUALIZATION_PREFIX}`)
      ? "electron"
      : "browser";
    const isLocalNetworkVizSurface = (surface) => (
      permissionHandling === "electron"
      && isLocalNetworkVisualizationAllowed(surface)
    );
    const isVisualizationPermissionAllowed = (contents, permission, requestingUrl) => {
      const surface = contents ? guestSurface(contents) : null;
      return permission === "local-network"
        && isLocalNetworkVizSurface(surface)
        && visualizationOrigin(requestingUrl) === surface.origin;
    };
    isolated.setPermissionCheckHandler((contents, permission, requestingOrigin) => (
      isVisualizationPermissionAllowed(contents, permission, requestingOrigin)
    ));
    isolated.setPermissionRequestHandler((contents, permission, callback, details) => {
      callback(isVisualizationPermissionAllowed(contents, permission, details?.requestingUrl));
    });
    isolated.on("will-download", onWillDownload);
    isolated.webRequest.onBeforeRequest((request, callback) => {
      const url = safeParseUrl(request.url);
      if (!url) { callback({ cancel: true }); return; }
      const supported = ["http:", "https:", "ws:", "wss:", "data:", "blob:", "about:", `${VISUALIZATION_SCHEME}:`].includes(url.protocol);
      const surface = guests.get(request.webContentsId)?.surface;
      if (!supported) {
        callback({ cancel: true });
        return;
      }
      if (isManagedBlockedUrl(request.url, resolveManagedBlockedHosts())) {
        if (surface?.id) {
          recordDiagnostic(surface.id, {
            type: "network-blocked",
            reason: "managed-network-policy-denied",
            url: request.url.slice(0, 300),
          });
        }
        callback({ cancel: true });
        return;
      }
      if (request.resourceType === "mainFrame") {
        callback({ cancel: surface?.kind !== "visualization" || !sameDocument(surface.src, request.url) });
        return;
      }
      if (["http:", "https:", "ws:", "wss:"].includes(url.protocol)) {
        if (surface?.disableNetwork === true) {
          recordDiagnostic(surface.id, {
            type: "network-blocked",
            reason: "visualization-network-disabled",
            url: request.url.slice(0, 300),
          });
          callback({ cancel: true });
          return;
        }
        if (isAlwaysBlockedHost(url.hostname)) {
          if (surface?.id) {
            recordDiagnostic(surface.id, {
              type: "network-blocked",
              reason: "visualization-local-network-denied",
              url: request.url.slice(0, 300),
            });
          }
          callback({ cancel: true });
          return;
        }
        // Upstream app.asar:.vite/build/early-bootstrap-601-123723b3f74b8be0.js @4451812 (n), @4452216 (addSessionRestriction):
        // Opt-in local-network-visualization-* grants ONLY "local-network" (private LAN, not loopback or reserved/metadata).
        // Standard visualization-* sandboxes remain strictly default-deny for private network hosts.
        if (isPrivateNetworkHost(url.hostname) && !isLocalNetworkVizSurface(surface)) {
          if (surface?.id) {
            recordDiagnostic(surface.id, {
              type: "network-blocked",
              reason: "visualization-local-network-denied",
              url: request.url.slice(0, 300),
            });
          }
          callback({ cancel: true });
          return;
        }
        if (surface?.allowedOrigins !== null && Array.isArray(surface?.allowedOrigins)
          && !isOriginAllowedByList(url, surface.allowedOrigins)) {
          recordDiagnostic(surface.id, {
            type: "network-blocked",
            reason: "visualization-origin-not-allowed",
            url: request.url.slice(0, 300),
          });
          callback({ cancel: true });
          return;
        }
      }
      callback({ cancel: false });
    });
    isolated.protocol.handle(VISUALIZATION_SCHEME, request => {
      const url = safeParseUrl(request.url);
      if (!url) return new Response("Invalid Visualization URL", { status: 400 });
      const surface = [...surfaces.values()].find(entry => entry.kind === "visualization"
        && entry.partition === partition && entry.origin === originOf(url));
      if (!surface) return new Response("Visualization has closed", { status: 410 });
      const files = { "/": "bootstrap.html", "/bootstrap.js": "bootstrap.js", "/widget-runtime.js": "widget-runtime.js" };
      const filename = files[url.pathname];
      if (!filename) return new Response(null, { status: 404 });
      const content = fs.readFileSync(path.join(__dirname, "visualization-sandbox", filename));
      return new Response(content, { headers: {
        "Content-Type": filename.endsWith(".html") ? "text/html; charset=utf-8" : "text/javascript; charset=utf-8",
        // srcdoc inherits this policy. The authored document adds the narrower
        // native ordinary CSP; offline mode locks the HTTP header too.
        "Content-Security-Policy": surface.disableNetwork ? VISUALIZATION_OFFLINE_PARENT_CSP : VISUALIZATION_PARENT_CSP,
        "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
        "Permissions-Policy": "camera=(), microphone=(), geolocation=(), clipboard-write=()",
      } });
    });
    visualizationSessions.set(partition, { session: isolated, onWillDownload });
    return isolated;
  }

  function disposeVisualizationSession(partition) {
    const entry = visualizationSessions.get(partition);
    if (!entry) return;
    const stillInUse = [...surfaces.values()].some(
      surface => surface.kind === "visualization" && surface.partition === partition,
    );
    if (stillInUse) return;
    visualizationSessions.delete(partition);
    const { session: isolated, onWillDownload } = entry;
    try { isolated.removeListener?.("will-download", onWillDownload); } catch {}
    try { isolated.webRequest?.onBeforeRequest?.(null); } catch {}
    try { isolated.setPermissionCheckHandler?.(null); } catch {}
    try { isolated.setPermissionRequestHandler?.(null); } catch {}
    try { isolated.protocol?.unhandle?.(VISUALIZATION_SCHEME); } catch {}
    try { void isolated.clearStorageData?.()?.catch?.(() => {}); } catch {}
    try { void isolated.clearCache?.()?.catch?.(() => {}); } catch {}
  }

  function prepareMcpApp(ownerId, frameUrl, backendUrl, options = {}) {
    const url = safeParseUrl(frameUrl), backend = safeParseUrl(backendUrl);
    const hostMatch = url ? /^mcp-app-([a-f0-9]{48})\.localhost$/.exec(url.hostname) : null;
    if (!url || !backend || url.protocol !== "http:" || !hostMatch
      || url.port !== backend.port || !/^\/mcp-app\/frame\/[A-Za-z0-9_-]+$/.test(url.pathname)
      || url.username || url.password || url.search || url.hash) {
      throw new TypeError("MCP App frame must belong to the connected local backend.");
    }
    const connectorHash = hostMatch[1];
    const rawAppId = typeof options?.appId === "string"
      ? options.appId.trim()
      : (typeof options?.app_id === "string" ? options.app_id.trim() : "");
    const rawPartitionScope = typeof options?.origin === "string" ? options.origin.trim() : "";
    const partition = rawAppId || rawPartitionScope
      ? `${MCP_APP_ISOLATED_PARTITION_PREFIX}${createHash("sha256").update(`${connectorHash}:${rawAppId}:${rawPartitionScope}`).digest("hex").slice(0, 32)}`
      : `${MCP_APP_CONNECTOR_PARTITION_PREFIX}${connectorHash}`;
    const isolatedSession = getMcpSession(partition);
    const permissionDeclarations = normalizePermissionDeclarations(options);
    const allowedOrigins = normalizeAllowedOrigins(options);
    const id = randomUUID(), src = `${MCP_APP_SCHEME}://view/${id}`;
    surfaces.set(id, { kind: "mcp", id, ownerId, connectorHash, frameUrl: url.href,
      frameOrigin: originOf(url), src, partition, session: isolatedSession,
      permissionDeclarations, allowedOrigins, annotationState: null });
    return { id, src, partition };
  }

  function buildAnnotationControlExpression(state) {
    if (!state || typeof state !== "object") return null;
    if (state.action === "prepareScreenshot") {
      return "globalThis.__minicodeMcpAnnotationControl?.prepareScreenshot?.() ?? false";
    }
    if (state.action === "clearScreenshot") {
      return "globalThis.__minicodeMcpAnnotationControl?.clearScreenshot?.() ?? false";
    }
    const sanitized = {};
    if ("mode" in state) sanitized.mode = state.mode === "comment" || state.mode === "design" ? state.mode : "off";
    if ("markersVisible" in state) sanitized.markersVisible = Boolean(state.markersVisible);
    if (Array.isArray(state.markers)) sanitized.markers = state.markers;
    return `(() => { const ctrl = globalThis.__minicodeMcpAnnotationControl; if (!ctrl) return false; ctrl.setState(${JSON.stringify(sanitized)}); return true; })()`;
  }

  async function setMcpAnnotationState(ownerId, id, state = {}) {
    const surface = surfaces.get(id);
    if (!surface || surface.kind !== "mcp" || surface.ownerId !== ownerId) return false;
    if (!state || typeof state !== "object") return false;
    surface.annotationState = { ...(surface.annotationState || {}), ...state };
    const bound = [...guests.values()].find(entry => entry.surface === surface);
    if (!bound || typeof bound.applyAnnotationState !== "function") {
      return true;
    }
    return bound.applyAnnotationState(state);
  }

  function setMcpPermissionDeclarations(ownerId, id, declarations = {}) {
    const surface = surfaces.get(id);
    if (!surface || surface.kind !== "mcp" || surface.ownerId !== ownerId) return false;
    surface.permissionDeclarations = normalizePermissionDeclarations(declarations);
    const hasAllowedOrigins = Boolean(
      declarations && typeof declarations === "object" && (
        Object.prototype.hasOwnProperty.call(declarations, "allowedOrigins")
        || Object.prototype.hasOwnProperty.call(declarations.permissionDeclarations || {}, "allowedOrigins")
        || Object.prototype.hasOwnProperty.call(declarations.permissions || {}, "allowedOrigins")
      )
    );
    if (hasAllowedOrigins) {
      surface.allowedOrigins = normalizeAllowedOrigins(declarations);
    }
    return true;
  }

  function getSurfaceDiagnostics(ownerId, id) {
    const surface = surfaces.get(id);
    if (surface && surface.ownerId !== ownerId) return [];
    const bucket = surfaceDiagnostics.get(id);
    if (!bucket) return [];
    const combined = [...bucket.entries, ...bucket.consoleEntries];
    if (bucket.consoleLimitNotice) combined.push(bucket.consoleLimitNotice);
    combined.sort((a, b) => a.seq - b.seq);
    return combined.map(({ seq: _seq, ...entry }) => entry);
  }

  function prepareVisualization(ownerId, {
    sandboxId,
    initId,
    scopeId,
    locale,
    disableNetwork = false,
    disableNetworkRequests = false,
    allowedDomains = null,
    csp = null,
  }) {
    if (
      typeof sandboxId !== "string" || !VISUALIZATION_SANDBOX_ID_RE.test(sandboxId)
      || typeof initId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(initId)
    ) {
      throw new TypeError("Invalid visualization sandbox identity");
    }
    const id = randomUUID();
    const hostname = `codex-inline-visualization-${visualizationScopeHash(scopeId)}`;
    const url = new URL(`${VISUALIZATION_SCHEME}://${hostname}/`);
    url.search = new URLSearchParams({ app: "skybridge", locale, deviceType: "desktop", backgroundMode: "transparent" }).toString();
    url.hash = new URLSearchParams({ initId, sandboxId }).toString();
    const partition = `${VISUALIZATION_PARTITION_PREFIX}${sandboxId}`;
    const networkDisabled = Boolean(
      disableNetwork || disableNetworkRequests || csp?.disableNetwork || csp?.disableNetworkRequests,
    );
    const allowedOrigins = normalizeAllowedOrigins(allowedDomains);
    const surface = { kind: "visualization", id, ownerId, sandboxId, initId, src: url.href,
      origin: originOf(url), partition, session: visualizationSession(partition),
      disableNetwork: networkDisabled, allowedOrigins, lifecycleState: "active", lifecycleSeq: 0 };
    surfaces.set(id, surface);
    return { id, sandboxId, initId, src: surface.src, origin: surface.origin, partition, disableNetwork: networkDisabled };
  }

  function setVisualizationNetworkPolicy(ownerId, id, { disableNetwork, disableNetworkRequests, allowedDomains } = {}) {
    const surface = surfaces.get(id);
    if (!surface || surface.kind !== "visualization" || surface.ownerId !== ownerId) return false;
    if (disableNetwork !== undefined || disableNetworkRequests !== undefined) {
      surface.disableNetwork = Boolean(disableNetwork || disableNetworkRequests);
    }
    if (allowedDomains !== undefined) {
      surface.allowedOrigins = allowedDomains === null ? null : normalizeAllowedOrigins(allowedDomains);
    }
    return true;
  }

  // Upstream app.asar:.vite/build/early-bootstrap-601-123723b3f74b8be0.js @943584 (mp/mc), @3296609 (frozenGuests)
  const acquireGuestDebuggerLease = (guest) => {
    const dbg = guest?.debugger;
    if (!dbg || typeof dbg.sendCommand !== "function") return null;
    let attachment = debuggerAttachments.get(guest);
    if (!attachment) {
      const ownsAttachment = typeof dbg.isAttached === "function" ? !dbg.isAttached() : true;
      if (ownsAttachment && typeof dbg.attach === "function") {
        dbg.attach("1.3");
      }
      attachment = { users: new Set(), ownsAttachment, onDestroyed: null, onDetached: null };
      const detachIfOwned = () => {
        if (!attachment.ownsAttachment || guest.isDestroyed?.() || !dbg.isAttached?.() || typeof dbg.detach !== "function") {
          return;
        }
        try {
          dbg.detach();
        } catch (error) {
          logger(`visualization_sandbox.debugger_detach_failed ${JSON.stringify({ guestId: guest.id, error: error?.message || String(error) })}`);
        }
      };
      const clearAttachment = (shouldDetach) => {
        if (debuggerAttachments.get(guest) !== attachment) return;
        debuggerAttachments.delete(guest);
        frozenGuests.delete(guest);
        guest.removeListener?.("destroyed", attachment.onDestroyed);
        dbg.removeListener?.("detach", attachment.onDetached);
        if (shouldDetach) detachIfOwned();
      };
      attachment.onDestroyed = () => clearAttachment(true);
      attachment.onDetached = () => clearAttachment(false);
      debuggerAttachments.set(guest, attachment);
      guest.once?.("destroyed", attachment.onDestroyed);
      dbg.once?.("detach", attachment.onDetached);
    }
    const token = Symbol();
    let disposed = false;
    attachment.users.add(token);
    return {
      [Symbol.dispose]() {
        if (disposed) return;
        disposed = true;
        attachment.users.delete(token);
        if (debuggerAttachments.get(guest) !== attachment || attachment.users.size > 0) return;
        debuggerAttachments.delete(guest);
        guest.removeListener?.("destroyed", attachment.onDestroyed);
        dbg.removeListener?.("detach", attachment.onDetached);
        if (attachment.ownsAttachment && !guest.isDestroyed?.() && dbg.isAttached?.() && typeof dbg.detach === "function") {
          try {
            dbg.detach();
          } catch (error) {
            logger(`visualization_sandbox.debugger_detach_failed ${JSON.stringify({ guestId: guest.id, error: error?.message || String(error) })}`);
          }
        }
      },
    };
  };

  async function setVisualizationGuestLifecycle(ownerId, id, state) {
    const normalized = state === "frozen" ? "frozen" : state === "active" ? "active" : null;
    if (!normalized) throw new TypeError("Visualization lifecycle state must be 'frozen' or 'active'.");
    const surface = surfaces.get(id);
    if (!surface || surface.kind !== "visualization" || surface.ownerId !== ownerId) return { ok: false, reason: "not_found" };
    // Enforce upstream ePe + ePo trust check before invoking CDP Page.setWebLifecycleState.
    const bound = verifyTrustedVisualizationGuest(ownerId, { sandboxId: surface.sandboxId, initId: surface.initId });
    if (!bound || bound.surface !== surface) {
      const rawBound = [...guests.values()].find(entry => entry.surface === surface);
      if (!rawBound || rawBound.guest.isDestroyed?.()) return { ok: false, reason: "guest_unavailable", state: normalized };
      return { ok: false, reason: "untrusted_guest", state: normalized };
    }
    const guest = bound.guest;
    const dbg = guest.debugger;
    if (!dbg || typeof dbg.sendCommand !== "function") return { ok: false, reason: "debugger_unavailable", state: normalized };
    const seq = (surface.lifecycleSeq = (surface.lifecycleSeq || 0) + 1);
    let lease = null;
    try {
      lease = acquireGuestDebuggerLease(guest);
      await dbg.sendCommand("Page.setWebLifecycleState", { state: normalized });
      if (guest.isDestroyed?.() || !surfaces.has(surface.id)) {
        const heldLease = frozenGuests.get(guest);
        if (heldLease) {
          frozenGuests.delete(guest);
          heldLease[Symbol.dispose]();
        }
        return { ok: false, reason: "guest_unavailable", state: normalized };
      }
      if (surface.lifecycleSeq !== seq) {
        return { ok: true, state: surface.lifecycleState };
      }
      if (normalized === "frozen") {
        if (!frozenGuests.has(guest)) {
          const heldLease = acquireGuestDebuggerLease(guest);
          if (heldLease) frozenGuests.set(guest, heldLease);
        }
      } else {
        const heldLease = frozenGuests.get(guest);
        if (heldLease) {
          frozenGuests.delete(guest);
          heldLease[Symbol.dispose]();
        }
      }
      surface.lifecycleState = normalized;
      return { ok: true, state: normalized };
    } catch (error) {
      recordDiagnostic(surface.id, { type: "lifecycle-error", state: normalized, message: error?.message || String(error) });
      return { ok: false, reason: "cdp_error", state: normalized, error: error?.message || String(error) };
    } finally {
      lease?.[Symbol.dispose]();
    }
  }

  function findInVisualization(ownerId, id, text, options = {}) {
    const surface = surfaces.get(id);
    if (!surface || surface.kind !== "visualization" || surface.ownerId !== ownerId) return { ok: false, requestId: null };
    const bound = [...guests.values()].find(entry => entry.surface === surface);
    if (!bound || bound.guest.isDestroyed?.() || typeof bound.guest.findInPage !== "function") {
      return { ok: false, requestId: null };
    }
    const query = typeof text === "string" ? text : "";
    if (!query) {
      try { bound.guest.stopFindInPage?.("clearSelection"); } catch {}
      return { ok: true, requestId: null };
    }
    const requestId = bound.guest.findInPage(query, {
      forward: options.forward !== false,
      findNext: Boolean(options.findNext),
      matchCase: Boolean(options.matchCase),
    });
    return { ok: true, requestId };
  }

  function stopFindInVisualization(ownerId, id, action = "clearSelection") {
    const surface = surfaces.get(id);
    if (!surface || surface.kind !== "visualization" || surface.ownerId !== ownerId) return false;
    const bound = [...guests.values()].find(entry => entry.surface === surface);
    if (!bound || bound.guest.isDestroyed?.() || typeof bound.guest.stopFindInPage !== "function") return false;
    const safeAction = ["clearSelection", "keepSelection", "activateSelection"].includes(action) ? action : "clearSelection";
    bound.guest.stopFindInPage(safeAction);
    return true;
  }

  const removePending = (sessionObj, target) => {
    const queue = pendingGuests.get(sessionObj);
    if (!queue) return false;
    const index = queue.indexOf(target);
    if (index < 0) return false;
    queue.splice(index, 1);
    clearTimeout(target.timer);
    if (queue.length === 0) pendingGuests.delete(sessionObj);
    return true;
  };

  function release(ownerId, id) {
    const surface = surfaces.get(id);
    if (surface?.ownerId !== ownerId) return;
    surfaces.delete(id);
    surfaceDiagnostics.delete(id);
    const queue = pendingGuests.get(surface.session);
    if (queue) {
      for (let i = queue.length - 1; i >= 0; i--) {
        if (queue[i].surface === surface) removePending(surface.session, queue[i]);
      }
    }
    if (surface.kind === "visualization") {
      const bound = [...guests.values()].find(entry => entry.surface === surface);
      if (bound) {
        const heldLease = frozenGuests.get(bound.guest);
        if (heldLease) {
          frozenGuests.delete(bound.guest);
          heldLease[Symbol.dispose]();
        }
      }
      disposeVisualizationSession(surface.partition);
    }
  }

  function consumeUserGesture(ownerId, { sandboxId, initId }) {
    const bound = [...guests.values()].find(entry => entry.surface.kind === "visualization"
      && entry.owner.id === ownerId && entry.surface.sandboxId === sandboxId && entry.surface.initId === initId);
    if (!bound || !surfaces.has(bound.surface.id)) return false;
    const activation = userActivations.get(bound.guest);
    userActivations.delete(bound.guest);
    return activation !== undefined && activation.sandboxId === sandboxId
      && activation.initId === initId && clock() - activation.at <= 5000;
  }

  const isLocalNetworkVisualizationAllowed = (surface) => Boolean(
    surface
    && surface.kind === "visualization"
    && typeof surface.sandboxId === "string"
    && surface.sandboxId.startsWith(LOCAL_NETWORK_VISUALIZATION_PREFIX)
    && surface.disableNetwork !== true,
  );

  const isVisualizationSubframeUrlAllowed = (surface, parsed) => {
    if (!parsed) return false;
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return true;
    if (surface.disableNetwork === true) return false;
    if (isManagedBlockedUrl(parsed.href, resolveManagedBlockedHosts())) return false;
    if (isAlwaysBlockedHost(parsed.hostname)) return false;
    if (isPrivateNetworkHost(parsed.hostname) && !isLocalNetworkVisualizationAllowed(surface)) return false;
    if (surface.allowedOrigins !== null && Array.isArray(surface.allowedOrigins)
      && !isOriginAllowedByList(parsed, surface.allowedOrigins)) {
      return false;
    }
    return true;
  };

  /** Upstream app.asar:.vite/build/early-bootstrap-601-123723b3f74b8be0.js @3295576 (ePe), @3307526 (copyDashboardChart), @3308152 (ePo) */
  function verifyTrustedVisualizationGuest(ownerId, identity) {
    if (!identity || typeof identity !== "object") return null;
    const { sandboxId, initId } = identity;
    if (typeof sandboxId !== "string" || !VISUALIZATION_SANDBOX_ID_RE.test(sandboxId)) return null;
    if (typeof initId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(initId)) return null;
    const bound = [...guests.values()].find(entry => entry.surface.kind === "visualization"
      && entry.owner.id === ownerId && entry.surface.sandboxId === sandboxId && entry.surface.initId === initId);
    if (!bound || !surfaces.has(bound.surface.id)) return null;
    if (bound.owner.isDestroyed?.() || bound.guest.isDestroyed?.()) return null;
    const currentUrl = typeof bound.guest.getURL === "function" ? bound.guest.getURL() : "";
    const parsed = safeParseUrl(currentUrl);
    if (!parsed || parsed.protocol !== `${VISUALIZATION_SCHEME}:` || originOf(parsed) !== bound.surface.origin
      || !VISUALIZATION_HOST_RE.test(parsed.hostname) || parsed.pathname !== "/"
      || parsed.port !== "" || parsed.username !== "" || parsed.password !== ""
      || parsed.searchParams.get("app") !== "skybridge") {
      return null;
    }
    const hashParams = new URLSearchParams(parsed.hash.replace(/^#/, ""));
    if (hashParams.get("sandboxId") !== sandboxId || hashParams.get("initId") !== initId) {
      return null;
    }
    return bound;
  }

  /** Upstream app.asar:.vite/build/early-bootstrap-601-123723b3f74b8be0.js @3307526 */
  function copyDashboardChart(ownerId, identity, bytes) {
    const bound = verifyTrustedVisualizationGuest(ownerId, identity);
    if (!bound) return false;
    if (!consumeUserGesture(ownerId, { sandboxId: identity.sandboxId, initId: identity.initId })) return false;
    const isUint8Array = bytes instanceof Uint8Array
      || (ArrayBuffer.isView(bytes) && Object.prototype.toString.call(bytes) === "[object Uint8Array]");
    if (!isUint8Array || bytes.byteLength < 24 || bytes.byteLength > MAX_DASHBOARD_CHART_BYTES) {
      return false;
    }
    const buffer = Buffer.from(bytes);
    if (buffer.length < 24 || buffer.toString("hex", 0, 16) !== PNG_IHDR_HEADER_HEX) return false;
    const width = buffer.readUInt32BE(16);
    const height = buffer.readUInt32BE(20);
    if (!width || !height || width > MAX_DASHBOARD_CHART_DIMENSION || height > MAX_DASHBOARD_CHART_DIMENSION
      || width * height > MAX_DASHBOARD_CHART_PIXELS) {
      return false;
    }
    let electronNativeImage = nativeImage;
    let electronClipboard = clipboard;
    if (!electronNativeImage || !electronClipboard) {
      try {
        const electron = require("electron");
        electronNativeImage = electronNativeImage || electron.nativeImage;
        electronClipboard = electronClipboard || electron.clipboard;
      } catch {
        // Non-Electron unit test context
      }
    }
    if (!electronNativeImage || typeof electronNativeImage.createFromBuffer !== "function"
      || !electronClipboard || typeof electronClipboard.writeImage !== "function") {
      return false;
    }
    try {
      const image = electronNativeImage.createFromBuffer(buffer);
      if (!image || typeof image.isEmpty !== "function" || image.isEmpty()) return false;
      const size = typeof image.getSize === "function" ? image.getSize() : null;
      if (!size || size.width !== width || size.height !== height) return false;
      electronClipboard.writeImage(image);
      return true;
    } catch {
      return false;
    }
  }

  function attachOwner(owner) {
    if (owners.has(owner.id)) return;
    owners.set(owner.id, owner);
    const onWillAttachWebview = (event, preferences, parameters) => {
      const surface = [...surfaces.values()].find(entry => entry.ownerId === owner.id
        && entry.src === parameters.src && entry.partition === parameters.partition);
      const viewInstanceId = parseViewInstanceId(parameters.instanceId);
      if (!surface || viewInstanceId === null) {
        if (surface) {
          logger(`sandbox.attach_rejected ${JSON.stringify({ ownerId: owner.id, surfaceId: surface.id, reason: "invalid_view_instance_id" })}`);
        }
        event.preventDefault();
        return;
      }
      const pendingEntry = { viewInstanceId, owner, surface, timer: null };
      pendingEntry.timer = setTimeout(() => {
        if (removePending(surface.session, pendingEntry)) {
          logger(`sandbox.attach_expired ${JSON.stringify({ ownerId: owner.id, surfaceId: surface.id })}`);
        }
      }, 30_000);
      pendingEntry.timer.unref?.();
      const queue = pendingGuests.get(surface.session) ?? [];
      queue.push(pendingEntry);
      pendingGuests.set(surface.session, queue);
      preferences.preload = path.join(__dirname, surface.kind === "mcp" ? "mcp-app-preload.js" : "visualization-preload.js");
      preferences.session = surface.session;
      preferences.partition = surface.partition;
      preferences.contextIsolation = true;
      preferences.nodeIntegration = false;
      preferences.nodeIntegrationInSubFrames = false;
      preferences.sandbox = true;
      preferences.webviewTag = false;
      preferences.webSecurity = true;
      preferences.plugins = false;
      preferences.allowRunningInsecureContent = false;
      preferences.disableDialogs = true;
    };
    const onDidAttachWebview = (_event, guest) => {
      const viewInstanceId = parseViewInstanceId(guest.viewInstanceId);
      const guestUrl = typeof guest.getURL === "function" ? String(guest.getURL() || "") : "";
      const guestInitId = visualizationInitIdFromUrl(guestUrl);
      const queue = pendingGuests.get(guest.session);
      const index = viewInstanceId === null || !queue ? -1 : queue.findIndex(entry => (
        entry.owner === owner
        && entry.owner.id === owner.id
        && entry.viewInstanceId === viewInstanceId
        && surfaces.has(entry.surface.id)
        && (entry.surface.kind === "visualization"
          ? (guestInitId === null || entry.surface.initId === guestInitId) && (!guestUrl || sameDocument(entry.surface.src, guestUrl))
          : !guestUrl || sameDocument(entry.surface.src, guestUrl))
      ));
      const pending = index >= 0 ? queue[index] : null;
      if (pending) removePending(guest.session, pending);
      if (!pending || guests.has(guest.id)) {
        logger(`sandbox.attach_unmatched ${JSON.stringify({ ownerId: owner.id, guestId: guest.id })}`);
        return;
      }
      const { surface } = pending;
      const bound = { owner, guest, surface, initialized: false };
      guests.set(guest.id, bound);
      const recordGesture = () => userActivations.set(guest, {
        at: clock(), sandboxId: surface.sandboxId, initId: surface.initId,
      });
      let lastNavRelay = { direction: "", at: 0 };
      let lastShortcutRelay = { key: "", shift: false, at: 0 };
      const relayNavigation = (direction) => {
        if (direction !== "back" && direction !== "forward") return;
        const nowTs = clock();
        if (lastNavRelay.direction === direction && nowTs - lastNavRelay.at < 150) return;
        lastNavRelay = { direction, at: nowTs };
        if (!owner.isDestroyed?.()) {
          owner.send?.("minicode:sandbox:navigation", {
            surfaceId: surface.id,
            kind: surface.kind,
            direction,
          });
        }
      };
      const relayShortcut = (key, shift) => {
        const normalizedKey = String(key || "").toLowerCase();
        if (!["k", "w", ",", "p"].includes(normalizedKey)) return;
        const nowTs = clock();
        if (lastShortcutRelay.key === normalizedKey && lastShortcutRelay.shift === Boolean(shift) && nowTs - lastShortcutRelay.at < 150) return;
        lastShortcutRelay = { key: normalizedKey, shift: Boolean(shift), at: nowTs };
        if (!owner.isDestroyed?.()) {
          owner.send?.("minicode:sandbox:shortcut", {
            surfaceId: surface.id,
            kind: surface.kind,
            key: normalizedKey,
            shift: Boolean(shift),
          });
        }
      };
      guest.on("ipc-message", (_ipcEvent, channel, ...args) => {
        if (surface.kind !== "mcp") return;
        if (channel === "minicode:mcpApp:mouseNavigation") {
          relayNavigation(args[0]?.direction);
        } else if (channel === "minicode:mcpApp:shortcut") {
          relayShortcut(args[0]?.key, args[0]?.shift);
        } else if (channel === "minicode:mcpApp:openDevTools") {
          if (typeof guest.isDevToolsOpened === "function" && guest.isDevToolsOpened()) {
            guest.closeDevTools?.();
          } else {
            guest.openDevTools?.({ mode: "detach" });
          }
        }
      });
      guest.on("before-mouse-event", (event, input) => {
        if (input.type === "mouseDown") recordGesture();
        const isBack = input.button === "back" || input.button === 3;
        const isForward = input.button === "forward" || input.button === 4;
        if ((isBack || isForward) && input.type === "mouseDown") {
          event?.preventDefault?.();
          relayNavigation(isBack ? "back" : "forward");
        }
      });
      guest.on("before-input-event", (event, input) => {
        if (input.type === "keyDown" && input.isAutoRepeat !== true && ["Enter", " "].includes(input.key)) recordGesture();
        if (input.type !== "keyDown") return;
        const mod = Boolean(input.meta || input.control);
        const key = String(input.key || "").toLowerCase();
        if (input.key === "F12" || (mod && input.shift && key === "i")) {
          event?.preventDefault?.();
          if (typeof guest.isDevToolsOpened === "function" && guest.isDevToolsOpened()) {
            guest.closeDevTools?.();
          } else {
            guest.openDevTools?.({ mode: "detach" });
          }
          return;
        }
        if (mod && !input.alt && ["k", "w", ",", "p"].includes(key)) {
          event?.preventDefault?.();
          relayShortcut(key, Boolean(input.shift));
        }
      });
      guest.on("context-menu", (_ctxEvent, params) => {
        let electronMenu = Menu;
        let electronClipboard = clipboard;
        if (!electronMenu || !electronClipboard) {
          try {
            const electron = require("electron");
            electronMenu = electronMenu || electron.Menu;
            electronClipboard = electronClipboard || electron.clipboard;
          } catch {
            // Non-Electron unit test context
          }
        }
        if (!electronMenu || typeof electronMenu.buildFromTemplate !== "function") return;
        const template = [];
        if (params?.selectionText && String(params.selectionText).trim()) {
          template.push({
            label: "Copy",
            click: () => { try { electronClipboard?.writeText?.(String(params.selectionText)); } catch {} },
          });
        }
        if (params?.linkURL) {
          template.push({
            label: "Copy link address",
            click: () => { try { electronClipboard?.writeText?.(String(params.linkURL)); } catch {} },
          });
        }
        if (template.length > 0) template.push({ type: "separator" });
        template.push({
          label: "Inspect",
          click: () => {
            if (typeof guest.inspectElement === "function" && Number.isFinite(params?.x) && Number.isFinite(params?.y)) {
              guest.inspectElement(params.x, params.y);
            } else {
              guest.openDevTools?.({ mode: "detach" });
            }
          },
        });
        template.push({
          label: "Toggle DevTools",
          click: () => {
            if (typeof guest.isDevToolsOpened === "function" && guest.isDevToolsOpened()) {
              guest.closeDevTools?.();
            } else {
              guest.openDevTools?.({ mode: "detach" });
            }
          },
        });
        try {
          electronMenu.buildFromTemplate(template).popup();
        } catch {
          // Ignore popup errors when window is closing
        }
      });
      // Upstream app.asar:.vite/build/early-bootstrap-601-123723b3f74b8be0.js @4455761 (x=0,P=e=>...):
      // Single-arg Electron 35+/43 Event<WebContentsConsoleMessageEventParams> listener with a dedicated
      // 50-message warning/error cap per sandbox webview (separate from recordDiagnostic).
      let consoleWarnErrorCount = 0;
      guest.on("console-message", (details) => {
        if (!details || typeof details !== "object") return;
        const { level, message, lineNumber, sourceId } = details;
        if (level !== "warning" && level !== "error") return;
        consoleWarnErrorCount += 1;
        if (consoleWarnErrorCount > MAX_CONSOLE_DIAGNOSTIC_ENTRIES) {
          if (consoleWarnErrorCount === MAX_CONSOLE_DIAGNOSTIC_ENTRIES + 1) {
            const description = `Stopped capturing console warnings and errors after ${MAX_CONSOLE_DIAGNOSTIC_ENTRIES} messages for this sandbox webview; capture resumes when a new webview is created.`;
            recordConsoleLimitNotice(surface.id, {
              type: "console_limit_reached",
              messageLimit: MAX_CONSOLE_DIAGNOSTIC_ENTRIES,
              description,
            });
            logger(`sandbox.console_limit_reached ${JSON.stringify({
              surfaceId: surface.id,
              kind: surface.kind,
              sandboxId: surface.sandboxId,
              messageLimit: MAX_CONSOLE_DIAGNOSTIC_ENTRIES,
              description,
            })}`);
          }
          return;
        }
        recordConsoleDiagnostic(surface.id, {
          type: "console",
          level,
          message: String(message || "").slice(0, MAX_CONSOLE_MESSAGE_CHARS),
          line: Number(lineNumber) || 0,
          sourceId: String(sourceId || "").slice(0, 200),
        });
      });
      guest.on("preload-error", (_pEvent, preloadPath, error) => {
        const entry = {
          type: "preload-error",
          preloadPath: String(preloadPath || ""),
          message: error instanceof Error ? error.message : String(error || ""),
        };
        recordDiagnostic(surface.id, entry);
        logger(`sandbox.preload_error ${JSON.stringify({ surfaceId: surface.id, kind: surface.kind, ...entry })}`);
      });
      guest.on("render-process-gone", (_rEvent, details) => {
        const entry = {
          type: "render-process-gone",
          reason: details?.reason || "unknown",
          exitCode: details?.exitCode ?? null,
        };
        recordDiagnostic(surface.id, entry);
        logger(`sandbox.render_process_gone ${JSON.stringify({ surfaceId: surface.id, kind: surface.kind, ...entry })}`);
      });
      guest.setWindowOpenHandler((details) => {
        recordDiagnostic(surface.id, {
          type: "popup-blocked",
          url: String(details?.url || "").slice(0, 300),
        });
        return { action: "deny" };
      });
      guest.on("will-navigate", (event, target) => {
        const url = event?.url ?? target;
        if (!sameDocument(surface.src, url)) {
          recordDiagnostic(surface.id, {
            type: "navigation-blocked",
            isMainFrame: true,
            url: String(url || "").slice(0, 300),
          });
          event.preventDefault();
        }
      });
      guest.on("will-frame-navigate", event => {
        const url = event?.url;
        const isMainFrame = Boolean(event?.isMainFrame);
        const parsed = safeParseUrl(url);
        const protocol = parsed?.protocol;
        let allowed = isMainFrame ? sameDocument(surface.src, url)
          : protocol !== undefined && ["about:", "blob:", "data:", "http:", "https:"].includes(protocol);
        if (allowed && !isMainFrame && surface.kind === "visualization") {
          allowed = isVisualizationSubframeUrlAllowed(surface, parsed);
        }
        if (!allowed) {
          recordDiagnostic(surface.id, {
            type: "navigation-blocked",
            isMainFrame,
            url: String(url || "").slice(0, 300),
          });
          event.preventDefault();
        }
      });
      // Upstream app.asar:.vite/build/early-bootstrap-601-123723b3f74b8be0.js @4454975 (b):
      // Electron 43.8.6 guarantees Event<WebContentsWillRedirectEventParams> with event.url and event.isMainFrame.
      guest.on("will-redirect", (event, target) => {
        const url = event?.url ?? target;
        const isMainFrame = Boolean(event?.isMainFrame);
        const parsed = safeParseUrl(url);
        const protocol = parsed?.protocol;
        let allowed = isMainFrame ? sameDocument(surface.src, url)
          : protocol !== undefined && ["about:", "blob:", "data:", "http:", "https:"].includes(protocol);
        if (allowed && !isMainFrame && surface.kind === "visualization") {
          allowed = isVisualizationSubframeUrlAllowed(surface, parsed);
        }
        if (!allowed) {
          recordDiagnostic(surface.id, {
            type: "redirect-blocked",
            isMainFrame,
            url: String(url || "").slice(0, 300),
          });
          event.preventDefault();
        }
      });
      let debuggerAttached = false;
      const isolatedContextIds = new Set();
      const isolatedContextByFrame = new Map();
      const attachMcpAnnotationRuntime = () => {
        if (surface.kind !== "mcp" || guest.isDestroyed?.()) return;
        let dbg = null;
        try { dbg = guest.debugger; } catch { return; }
        if (!dbg || typeof dbg.attach !== "function") return;
        try {
          if (!dbg.isAttached?.()) dbg.attach("1.3");
          debuggerAttached = true;
          const scriptSource = buildMcpAnnotationRuntimeScript();
          const sendCmd = (method, params) => {
            if (guest.isDestroyed?.()) return Promise.resolve(null);
            try { return Promise.resolve(dbg.sendCommand(method, params)); } catch { return Promise.resolve(null); }
          };
          const selectTargetFrameId = (frameTree) => {
            if (!frameTree || typeof frameTree !== "object") return null;
            const child = Array.isArray(frameTree.childFrames) ? frameTree.childFrames[0] : null;
            return child?.frame?.id || frameTree.frame?.id || null;
          };
          const injectIntoFrameIsolatedWorld = async (frameId) => {
            if (!frameId || guest.isDestroyed?.()) return null;
            const created = await sendCmd("Page.createIsolatedWorld", {
              frameId,
              worldName: MCP_ANNOTATION_WORLD_NAME,
              grantUniveralAccess: false,
            });
            const contextId = created?.executionContextId;
            if (typeof contextId !== "number") return null;
            isolatedContextIds.add(contextId);
            isolatedContextByFrame.set(frameId, contextId);
            await sendCmd("Runtime.evaluate", {
              expression: scriptSource,
              contextId,
              includeCommandLineAPI: false,
            });
            if (surface.annotationState) {
              const expr = buildAnnotationControlExpression(surface.annotationState);
              if (expr) {
                await sendCmd("Runtime.evaluate", {
                  expression: expr,
                  contextId,
                  includeCommandLineAPI: false,
                  returnByValue: true,
                });
              }
            }
            return contextId;
          };
          const ensureIsolatedContext = async () => {
            if (isolatedContextIds.size > 0) {
              return [...isolatedContextIds].at(-1);
            }
            const treeRes = await sendCmd("Page.getFrameTree");
            const frameId = selectTargetFrameId(treeRes?.frameTree);
            if (!frameId) return null;
            return injectIntoFrameIsolatedWorld(frameId);
          };
          bound.applyAnnotationState = async (state) => {
            const expr = buildAnnotationControlExpression(state);
            if (!expr || guest.isDestroyed?.()) return false;
            const contextId = await ensureIsolatedContext();
            if (typeof contextId !== "number") return false;
            const evalRes = await sendCmd("Runtime.evaluate", {
              expression: expr,
              contextId,
              includeCommandLineAPI: false,
              returnByValue: true,
            });
            return Boolean(evalRes?.result?.value ?? true);
          };
          void Promise.resolve()
            .then(() => sendCmd("Runtime.enable"))
            .then(() => sendCmd("Runtime.addBinding", {
              name: MCP_ANNOTATION_BINDING_NAME,
              executionContextName: MCP_ANNOTATION_WORLD_NAME,
            }))
            .then(() => sendCmd("Page.enable"))
            .then(() => sendCmd("Page.addScriptToEvaluateOnNewDocument", {
              source: scriptSource,
              worldName: MCP_ANNOTATION_WORLD_NAME,
            }))
            .then(() => sendCmd("Page.getFrameTree"))
            .then(treeRes => {
              const frameId = selectTargetFrameId(treeRes?.frameTree);
              return frameId ? injectIntoFrameIsolatedWorld(frameId) : null;
            })
            .catch(() => {});
          dbg.on("message", (_dbgEvent, method, params) => {
            if (method === "Runtime.executionContextCreated") {
              const ctx = params?.context;
              if (ctx && ctx.name === MCP_ANNOTATION_WORLD_NAME && typeof ctx.id === "number") {
                isolatedContextIds.add(ctx.id);
                const frameId = ctx.auxData?.frameId;
                if (frameId) isolatedContextByFrame.set(frameId, ctx.id);
              }
              return;
            }
            if (method === "Runtime.executionContextDestroyed") {
              const destroyedId = params?.executionContextId;
              if (typeof destroyedId === "number") {
                isolatedContextIds.delete(destroyedId);
                for (const [fId, cId] of isolatedContextByFrame) {
                  if (cId === destroyedId) isolatedContextByFrame.delete(fId);
                }
              }
              return;
            }
            if (method === "Runtime.executionContextsCleared") {
              isolatedContextIds.clear();
              isolatedContextByFrame.clear();
              return;
            }
            if (method === "Page.frameNavigated") {
              const frameId = params?.frame?.id;
              if (frameId && params?.frame?.parentId) {
                void injectIntoFrameIsolatedWorld(frameId).catch(() => {});
              }
              return;
            }
            if (method !== "Runtime.bindingCalled" || params?.name !== MCP_ANNOTATION_BINDING_NAME) return;
            // Enforce isolated-world provenance so untrusted main-world page code cannot forge host events.
            if (
              typeof params?.executionContextId !== "number"
              || !isolatedContextIds.has(params.executionContextId)
            ) {
              recordDiagnostic(surface.id, {
                type: "annotation-bridge-rejected",
                reason: "non_isolated_execution_context",
                executionContextId: params?.executionContextId ?? null,
              });
              return;
            }
            let parsed;
            try { parsed = JSON.parse(String(params.payload || "{}")); } catch { return; }
            if (!parsed || typeof parsed !== "object") return;
            const activation = userActivations.get(guest);
            const hostAuthorized = activation !== undefined && clock() - activation.at <= SITE_AUTH_WINDOW_MS;
            if (!owner.isDestroyed?.()) {
              owner.send("minicode:mcpApp:annotationEvent", {
                surfaceId: surface.id,
                hostAuthorized,
                ...parsed,
              });
            }
          });
        } catch {
          debuggerAttached = false;
        }
      };
      attachMcpAnnotationRuntime();
      guest.once("destroyed", () => {
        isolatedContextIds.clear();
        isolatedContextByFrame.clear();
        const frozenLease = frozenGuests.get(guest);
        if (frozenLease) {
          frozenGuests.delete(guest);
          frozenLease[Symbol.dispose]();
        }
        if (debuggerAttached) {
          try {
            if (!guest.isDestroyed?.() && guest.debugger?.isAttached?.()) {
              guest.debugger.detach();
            }
          } catch {}
        }
        guests.delete(guest.id);
        userActivations.delete(guest);
        if (surface.kind === "visualization" && !surfaces.has(surface.id)) {
          disposeVisualizationSession(surface.partition);
        }
      });
    };
    owner.on("will-attach-webview", onWillAttachWebview);
    owner.on("did-attach-webview", onDidAttachWebview);
    owner.once("destroyed", () => {
      owner.removeListener?.("will-attach-webview", onWillAttachWebview);
      owner.removeListener?.("did-attach-webview", onDidAttachWebview);
      owners.delete(owner.id);
      for (const [id, surface] of surfaces) if (surface.ownerId === owner.id) release(owner.id, id);
    });
  }

  ipcMain.on(VISUALIZATION_GUEST_CHANNEL, (event, message) => {
    const bound = guests.get(event.sender.id);
    if (!bound || bound.surface.kind !== "visualization") { report("unknown_guest", { guestId: event.sender.id }); return; }
    const { surface, owner } = bound;
    const reason = !message || message.type !== "init" ? "invalid_message"
      : bound.initialized ? "already_initialized"
      : !surfaces.has(surface.id) ? "surface_released"
      : message.origin !== surface.origin ? "origin_mismatch"
      : message.initId !== surface.initId ? "init_id_mismatch"
      : !validPortNames(message.portNames) ? "invalid_port_names"
      : event.ports.length !== message.portNames.length + 1 ? "port_count_mismatch"
      : event.senderFrame !== event.sender.mainFrame ? "non_main_frame"
      : owner.isDestroyed() ? "owner_destroyed" : null;
    if (reason !== null) { report(reason, { guestId: event.sender.id, sandboxId: surface.sandboxId }); return; }
    bound.initialized = true;
    owner.postMessage(VISUALIZATION_HOST_CHANNEL, {
      type: "init", sandboxId: surface.sandboxId, initId: surface.initId,
      origin: surface.origin, portNames: message.portNames,
    }, event.ports);
  });

  async function discoverPersistedMcpPartitions(defaultSession) {
    const discovered = new Set([MCP_APP_PARTITION]);
    for (const partition of mcpSessions.keys()) {
      if (isPersistentMcpAppPartition(partition)) discovered.add(partition);
    }
    const sessionRegistry = getSessionPartitionRegistry();
    if (sessionRegistry) {
      for (const partition of sessionRegistry) {
        if (isPersistentMcpAppPartition(partition)) discovered.add(partition);
      }
    }
    for (const partition of readPersistedPartitionRegistry()) {
      discovered.add(partition);
    }
    const partitionDirs = new Set();
    const defaultStoragePath = typeof defaultSession?.storagePath === "string" && defaultSession.storagePath.trim()
      ? defaultSession.storagePath.trim()
      : "";
    if (defaultStoragePath) {
      partitionDirs.add(path.dirname(defaultStoragePath));
    }
    if (userDataDir) {
      partitionDirs.add(path.join(userDataDir, "Partitions"));
    }
    if (typeof fs.promises?.readdir === "function") {
      for (const dir of partitionDirs) {
        let entries;
        try {
          entries = await fs.promises.readdir(dir, { withFileTypes: true });
        } catch (error) {
          if (error && typeof error === "object" && error.code === "ENOENT") {
            continue;
          }
          throw error;
        }
        for (const entry of entries || []) {
          if (!entry || typeof entry.name !== "string") continue;
          if (typeof entry.isDirectory === "function" && !entry.isDirectory()) continue;
          const candidate = `persist:${entry.name}`;
          if (isPersistentMcpAppPartition(candidate)) {
            discovered.add(candidate);
          }
        }
      }
    }
    return discovered;
  }

  async function clearSessionData(target) {
    if (!target) return;
    if (typeof target.clearData === "function") {
      await target.clearData({ dataTypes: ["cache", "siteData"] });
      return;
    }
    if (typeof target.clearStorageData === "function") {
      await target.clearStorageData();
    }
    if (typeof target.clearCache === "function") {
      await target.clearCache();
    }
  }

  async function clearMcpAppData() {
    const defaultSession = session.fromPartition(MCP_APP_PARTITION);
    const partitions = await discoverPersistedMcpPartitions(defaultSession);
    const targets = new Set(mcpSessions.values());
    targets.add(defaultSession);
    for (const partition of partitions) {
      if (partition === MCP_APP_PARTITION) continue;
      const target = mcpSessions.get(partition) || session.fromPartition(partition);
      if (target) targets.add(target);
    }
    await Promise.all(Array.from(targets, target => clearSessionData(target)));
    const activePartitions = new Set(
      [...surfaces.values()]
        .filter(surface => surface.kind === "mcp" && isPersistentMcpAppPartition(surface.partition))
        .map(surface => surface.partition),
    );
    const sessionRegistry = getSessionPartitionRegistry();
    if (sessionRegistry) {
      sessionRegistry.clear();
      for (const partition of activePartitions) sessionRegistry.add(partition);
    }
    writePersistedPartitionRegistry(activePartitions);
  }

  return {
    attachOwner,
    mcpAppSandbox: {
      prepare: prepareMcpApp,
      release,
      clearData: clearMcpAppData,
      setPermissionDeclarations: setMcpPermissionDeclarations,
      setAnnotationState: setMcpAnnotationState,
      getDiagnostics: getSurfaceDiagnostics,
      copyDashboardChart,
    },
    visualizations: {
      prepare: prepareVisualization,
      release,
      consumeUserGesture,
      setNetworkPolicy: setVisualizationNetworkPolicy,
      setGuestLifecycle: setVisualizationGuestLifecycle,
      findInPage: findInVisualization,
      stopFindInPage: stopFindInVisualization,
      getDiagnostics: getSurfaceDiagnostics,
      getActiveSessionCount: () => visualizationSessions.size,
      registration: () => ({ messagePorts: true, ordinaryVisualization: true }),
    },
  };
}

module.exports = { createSandboxServices, registerSandboxSchemes, isPersistentMcpAppPartition, SANDBOX_PRIVILEGED_SCHEMES, MCP_APP_SCHEME, MCP_APP_PARTITION,
  MCP_APP_CONNECTOR_PARTITION_PREFIX, MCP_APP_ISOLATED_PARTITION_PREFIX, VISUALIZATION_SCHEME, VISUALIZATION_GUEST_CHANNEL,
  VISUALIZATION_HOST_CHANNEL, REQUIRED_PORTS, visualizationScopeHash,
  isLoopbackHost, isAlwaysBlockedNonLoopbackHost, isAlwaysBlockedHost, isPrivateNetworkHost };
