"use strict";

const path = require("node:path");

const LOCAL_DEEP_LINK_PROTOCOLS = new Set(["minicode:", "codex:"]);
const SAFE_SEGMENT_RE = /^[A-Za-z0-9._~-]{1,128}$/;
const BROWSER_TAB_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const COMPUTER_USE_APP_RE = /^[a-z0-9-]{1,64}$/;
const THREAD_ACCESS_ALLOWED = new Set(["shared", "read", "write", "full", "default"]);

const PERSONAL_VAULT_ALLOWED_PARAMS = new Set(["type", "name"]);
const CONNECTIONS_SSH_ALLOWED_PARAMS = new Set(["name", "alias", "projectPath", "enabled", "activate"]);
const CONNECTIONS_DEVICES_ALLOWED_PARAMS = new Set(["pairingCode", "projectPath", "activate"]);
const OAUTH_CALLBACK_ALLOWED_PARAMS = new Set([
  "code",
  "state",
  "error",
  "error_description",
  "returnTo",
  "connectorId",
  "provider",
  "scope",
]);
const MCP_APP_ALLOWED_PARAMS = new Set(["hostId", "pluginId", "conversationId", "view", "tab", "params"]);
const THREAD_ALLOWED_PARAMS = new Set(["hostId", "browserUrl", "browserTabId", "browserActive", "threadAccess", "prompt"]);
const PLUGIN_INSTALL_ALLOWED_PARAMS = new Set(["marketplace"]);
const PLUGIN_LOCAL_ALLOWED_PARAMS = new Set(["marketplacePath", "mode"]);
const PLUGIN_DETAIL_ALLOWED_PARAMS = new Set(["hostId"]);
const COMPUTER_USE_APP_ALIASES = {
  "google-chrome": "chrome",
};

const REMOTE_FILE_URI_SCHEMES = new Set(["ssh:", "wsl:", "remote:", "vscode-remote:", "minicode-remote:"]);

function isRemoteFileUri(rawPath) {
  if (typeof rawPath !== "string") return false;
  const trimmed = rawPath.trim();
  if (!trimmed || /[\0\r\n]/.test(trimmed)) return false;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  const protocol = parsed.protocol.toLowerCase();
  if (REMOTE_FILE_URI_SCHEMES.has(protocol)) {
    return Boolean(parsed.hostname || parsed.pathname);
  }
  if (protocol === "file:") {
    const host = (parsed.hostname || "").toLowerCase();
    return Boolean(host && host !== "localhost" && host !== "127.0.0.1");
  }
  return false;
}

function normalizeRemoteOrLocalFilePath(rawPath, { isRemote = false, remotePlatform = null } = {}) {
  if (typeof rawPath !== "string") return null;
  const trimmed = rawPath.trim();
  if (!trimmed || /[\0\r\n]/.test(trimmed)) return null;
  if (isRemoteFileUri(trimmed)) {
    return { path: trimmed, isRemote: true };
  }
  if (isRemote) {
    const useWin32 = remotePlatform === "win32" || (!remotePlatform && /^[A-Za-z]:[\\/]/.test(trimmed));
    const api = useWin32 ? path.win32 : path.posix;
    if (!api.isAbsolute(trimmed)) return null;
    return { path: api.normalize(trimmed), isRemote: true };
  }
  if (!path.isAbsolute(trimmed)) return null;
  return { path: path.resolve(trimmed), isRemote: false };
}

function parseSafeHttpUrl(raw) {
  const text = typeof raw === "string" ? raw.trim() : "";
  if (!text) return null;
  try {
    const parsed = new URL(text);
    const protocol = parsed.protocol.toLowerCase();
    if (protocol !== "http:" && protocol !== "https:") return null;
    if (parsed.username || parsed.password) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

function parseSafeReturnTo(raw) {
  const text = typeof raw === "string" ? raw.trim() : "";
  if (!text) return null;
  if (text.startsWith("/") && !text.startsWith("//") && !/[\r\n]/.test(text)) {
    return text;
  }
  const httpHref = parseSafeHttpUrl(text);
  if (httpHref) return httpHref;
  try {
    const parsed = new URL(text);
    if (LOCAL_DEEP_LINK_PROTOCOLS.has(parsed.protocol.toLowerCase())) {
      return parsed.href;
    }
  } catch {
    // fall through
  }
  return null;
}

function hasOnlyAllowedParams(sp, allowedSet) {
  for (const key of sp.keys()) {
    if (!allowedSet.has(key)) return false;
  }
  return true;
}

function hasDuplicateParams(sp) {
  const seen = new Set();
  for (const key of sp.keys()) {
    if (seen.has(key)) return true;
    seen.add(key);
  }
  return false;
}

function parseSingleNonEmptyParam(sp, key) {
  const values = sp.getAll(key);
  if (values.length === 0) return { present: false, valid: true, value: null };
  if (values.length > 1) return { present: true, valid: false, value: null };
  const trimmed = String(values[0] || "").trim();
  if (!trimmed) return { present: true, valid: false, value: null };
  return { present: true, valid: true, value: trimmed };
}

function parseStrictBooleanParam(sp, key) {
  const values = sp.getAll(key);
  if (values.length === 0) return { present: false, valid: true, value: undefined };
  if (values.length > 1) return { present: true, valid: false, value: undefined };
  const raw = String(values[0] || "").trim();
  if (raw === "true") return { present: true, valid: true, value: true };
  if (raw === "false") return { present: true, valid: true, value: false };
  return { present: true, valid: false, value: undefined };
}

function parseThreadBrowserParams(sp) {
  const browserUrlValues = sp.getAll("browserUrl");
  if (browserUrlValues.length > 1) return null;
  let browserUrl;
  if (browserUrlValues.length === 1) {
    const parsedUrl = parseSafeHttpUrl(browserUrlValues[0]);
    if (!parsedUrl) return null;
    browserUrl = parsedUrl;
  }

  const browserTabIdParam = parseSingleNonEmptyParam(sp, "browserTabId");
  if (!browserTabIdParam.valid) return null;
  let browserTabId;
  if (browserTabIdParam.present) {
    if (!BROWSER_TAB_ID_RE.test(browserTabIdParam.value)) return null;
    browserTabId = browserTabIdParam.value;
  }

  const browserActiveParam = parseStrictBooleanParam(sp, "browserActive");
  if (!browserActiveParam.valid) return null;
  const browserActive = browserActiveParam.present ? browserActiveParam.value : undefined;

  if ((browserTabId !== undefined || browserActive !== undefined) && !browserUrl) {
    return null;
  }
  if (browserActive !== undefined && !browserTabId) {
    return null;
  }

  return {
    ...(browserUrl ? { browserUrl } : {}),
    ...(browserTabId ? { browserTabId } : {}),
    ...(browserActive !== undefined ? { browserActive } : {}),
  };
}

function parseMcpAppRoute(segments, sp, { pluginId: defaultPluginId = null } = {}) {
  if (!hasOnlyAllowedParams(sp, MCP_APP_ALLOWED_PARAMS) || hasDuplicateParams(sp)) return null;
  if (segments.length < 1 || segments.length > 2) return null;
  const server = String(segments[0] || "").trim();
  const toolName = segments.length >= 2 ? String(segments[1] || "").trim() : "";
  if (!server || !SAFE_SEGMENT_RE.test(server)) return null;
  if (segments.length >= 2 && (!toolName || !SAFE_SEGMENT_RE.test(toolName))) return null;

  const hostId = parseSingleNonEmptyParam(sp, "hostId");
  const pluginId = parseSingleNonEmptyParam(sp, "pluginId");
  const conversationId = parseSingleNonEmptyParam(sp, "conversationId");
  const view = parseSingleNonEmptyParam(sp, "view");
  const tab = parseSingleNonEmptyParam(sp, "tab");
  const params = parseSingleNonEmptyParam(sp, "params");
  if (!hostId.valid || !pluginId.valid || !conversationId.valid || !view.valid || !tab.valid || !params.valid) {
    return null;
  }
  const resolvedPluginId = pluginId.value || defaultPluginId || null;
  return {
    kind: "mcp_app",
    server,
    ...(toolName ? { toolName } : {}),
    ...(resolvedPluginId ? { pluginId: resolvedPluginId } : {}),
    ...(hostId.value ? { hostId: hostId.value } : {}),
    ...(conversationId.value ? { conversationId: conversationId.value } : {}),
    ...(view.value ? { view: view.value } : {}),
    ...(tab.value ? { tab: tab.value } : {}),
    ...(params.value ? { params: params.value } : {}),
  };
}

function parsePluginsRoute(segments, sp) {
  // Support `plugins/:pluginId/mcp-app/:server/:toolName` or `plugins/mcp-app/:server/:toolName`.
  if (segments[0]?.toLowerCase() === "mcp-app") {
    return parseMcpAppRoute(segments.slice(1), sp);
  }
  if (segments[1]?.toLowerCase() === "mcp-app" && SAFE_SEGMENT_RE.test(String(segments[0] || ""))) {
    return parseMcpAppRoute(segments.slice(2), sp, { pluginId: segments[0] });
  }
  if (segments.length === 0) {
    if (hasDuplicateParams(sp) || !hasOnlyAllowedParams(sp, PLUGIN_DETAIL_ALLOWED_PARAMS)) return null;
    const hostId = parseSingleNonEmptyParam(sp, "hostId");
    if (!hostId.valid) return null;
    return {
      kind: "plugins",
      action: "open",
      ...(hostId.value ? { hostId: hostId.value } : {}),
    };
  }
  if (segments[0]?.toLowerCase() === "install") {
    if (segments.length !== 2) return null;
    const pluginId = String(segments[1] || "").trim();
    if (!pluginId || !SAFE_SEGMENT_RE.test(pluginId)) return null;
    if (!hasOnlyAllowedParams(sp, PLUGIN_INSTALL_ALLOWED_PARAMS) || hasDuplicateParams(sp)) return null;
    const marketplace = parseSingleNonEmptyParam(sp, "marketplace");
    if (!marketplace.valid) return null;
    return {
      kind: "plugins",
      action: "install",
      pluginId,
      ...(marketplace.value ? { marketplace: marketplace.value } : {}),
    };
  }
  if (segments.length !== 1) return null;
  const pluginId = String(segments[0] || "").trim();
  if (!pluginId || !SAFE_SEGMENT_RE.test(pluginId)) return null;
  if (sp.has("marketplacePath") || sp.has("mode")) {
    if (!hasOnlyAllowedParams(sp, PLUGIN_LOCAL_ALLOWED_PARAMS) || hasDuplicateParams(sp)) return null;
    const marketplacePath = parseSingleNonEmptyParam(sp, "marketplacePath");
    const mode = parseSingleNonEmptyParam(sp, "mode");
    if (!marketplacePath.present || !marketplacePath.valid || !mode.valid) return null;
    if (mode.present && mode.value !== "share") return null;
    return {
      kind: "plugins",
      action: "open",
      pluginId,
      marketplacePath: marketplacePath.value,
      ...(mode.value ? { mode: mode.value } : {}),
    };
  }
  if (!hasOnlyAllowedParams(sp, PLUGIN_DETAIL_ALLOWED_PARAMS) || hasDuplicateParams(sp)) return null;
  const hostId = parseSingleNonEmptyParam(sp, "hostId");
  if (!hostId.valid) return null;
  return {
    kind: "plugins",
    action: "open",
    pluginId,
    ...(hostId.value ? { hostId: hostId.value } : {}),
  };
}

function parseSettingsRoute(segments, sp, hash) {
  const normalizedHash = hash ? hash.replace(/^#/, "") : "";
  const joined = segments.join("/");
  const first = (segments[0] || "").toLowerCase();

  if (first === "mcp-app") {
    return parseMcpAppRoute(segments.slice(1), sp);
  }
  if (first === "plugins") {
    return parsePluginsRoute(segments.slice(1), sp);
  }

  // Codex parity: settings/personal-vault?type=&name= -> section: "local-environments", view: "personal-vault"
  if (joined === "personal-vault") {
    if (!hasOnlyAllowedParams(sp, PERSONAL_VAULT_ALLOWED_PARAMS) || hasDuplicateParams(sp)) return null;
    const type = parseSingleNonEmptyParam(sp, "type");
    const name = parseSingleNonEmptyParam(sp, "name");
    if (!type.valid || !name.valid) return null;
    if (type.present !== name.present) return null;
    const search = new URLSearchParams({ view: "personal-vault" });
    const params = { view: "personal-vault" };
    if (type.present && name.present) {
      params.type = type.value;
      params.name = name.value;
      search.set("type", type.value);
      search.set("name", name.value);
    }
    return {
      kind: "settings",
      section: "local-environments",
      params,
      search: `?${search.toString()}`,
      ...(normalizedHash ? { hash: normalizedHash } : {}),
    };
  }

  // Codex parity: settings/computer-use/:app (normalizes google-chrome -> chrome)
  if (first === "computer-use" && segments.length >= 2) {
    if (segments.length !== 2 || sp.size > 0) return null;
    const rawApp = String(segments[1] || "").trim().toLowerCase();
    if (!rawApp || !COMPUTER_USE_APP_RE.test(rawApp)) return null;
    const normalizedApp = COMPUTER_USE_APP_ALIASES[rawApp] || rawApp;
    return {
      kind: "settings",
      section: "computer-use",
      subpath: normalizedApp,
      sectionPath: `computer-use/${normalizedApp}`,
      app: normalizedApp,
      ...(normalizedHash ? { hash: normalizedHash } : {}),
    };
  }

  // Codex parity: settings/connections/ssh(& /add)?name=&projectPath=&enabled=&activate=
  if (joined === "connections/ssh" || joined === "connections/ssh/add") {
    if (!hasOnlyAllowedParams(sp, CONNECTIONS_SSH_ALLOWED_PARAMS) || hasDuplicateParams(sp)) return null;
    const name = parseSingleNonEmptyParam(sp, "name");
    const alias = parseSingleNonEmptyParam(sp, "alias");
    const projectPath = parseSingleNonEmptyParam(sp, "projectPath");
    const enabled = parseStrictBooleanParam(sp, "enabled");
    const activate = parseStrictBooleanParam(sp, "activate");
    if (!name.valid || !alias.valid || !projectPath.valid || !enabled.valid || !activate.valid) return null;
    if (name.present && alias.present && name.value !== alias.value) return null;
    const resolvedName = name.value || alias.value || null;
    if (joined === "connections/ssh/add" && !resolvedName) return null;
    if ((projectPath.present || enabled.present || activate.present) && !resolvedName) return null;
    const params = {};
    const search = new URLSearchParams();
    if (resolvedName) {
      params.name = resolvedName;
      search.set("name", resolvedName);
    }
    if (projectPath.present) {
      params.projectPath = projectPath.value;
      search.set("projectPath", projectPath.value);
    }
    if (enabled.present) {
      params.enabled = String(enabled.value);
      search.set("enabled", String(enabled.value));
    }
    if (activate.present) {
      params.activate = String(activate.value);
      search.set("activate", String(activate.value));
    }
    return {
      kind: "settings",
      section: "connections",
      subpath: segments.slice(1).join("/"),
      sectionPath: joined,
      ...(Object.keys(params).length ? { params, search: `?${search.toString()}` } : {}),
      ...(normalizedHash ? { hash: normalizedHash } : {}),
    };
  }

  // Codex parity: settings/connections/devices (& remoteControl/add)?pairingCode=&projectPath=&activate=
  if (joined === "connections/devices" || joined === "connections/remoteControl/add") {
    if (!hasOnlyAllowedParams(sp, CONNECTIONS_DEVICES_ALLOWED_PARAMS) || hasDuplicateParams(sp)) return null;
    const pairingCode = parseSingleNonEmptyParam(sp, "pairingCode");
    const projectPath = parseSingleNonEmptyParam(sp, "projectPath");
    const activate = parseStrictBooleanParam(sp, "activate");
    if (!pairingCode.valid || !projectPath.valid || !activate.valid) return null;
    if (joined === "connections/remoteControl/add" && !pairingCode.present) return null;
    if ((projectPath.present || activate.present) && !pairingCode.present) return null;
    const params = {};
    const search = new URLSearchParams();
    if (pairingCode.present) {
      params.pairingCode = pairingCode.value;
      search.set("pairingCode", pairingCode.value);
    }
    if (projectPath.present) {
      params.projectPath = projectPath.value;
      search.set("projectPath", projectPath.value);
    }
    if (activate.present) {
      params.activate = String(activate.value);
      search.set("activate", String(activate.value));
    }
    return {
      kind: "settings",
      section: "connections",
      subpath: segments.slice(1).join("/"),
      sectionPath: joined,
      ...(Object.keys(params).length ? { params, search: `?${search.toString()}` } : {}),
      ...(normalizedHash ? { hash: normalizedHash } : {}),
    };
  }

  if (hasDuplicateParams(sp)) return null;
  if (sp.has("section")) {
    const querySection = String(sp.get("section") || "").trim();
    if (!querySection || !SAFE_SEGMENT_RE.test(querySection)) return null;
  }
  const section = segments[0] || (sp.has("section") ? String(sp.get("section") || "").trim() : "general");
  if (!SAFE_SEGMENT_RE.test(section)) return null;
  const subpath = segments.slice(1).join("/");
  const params = {};
  for (const [k, v] of sp.entries()) {
    if (k === "section" && segments.length === 0) continue;
    params[k] = v;
  }
  return {
    kind: "settings",
    section,
    ...(subpath ? { subpath } : {}),
    ...(Object.keys(params).length ? { params } : {}),
    ...(normalizedHash ? { hash: normalizedHash } : {}),
  };
}

function normalizeDeepLinkTarget(target, { allowedHosts = null } = {}) {
  if (!target) return null;

  if (typeof target === "object") {
    if (target.kind === "conversation") {
      const conversationId = String(target.conversationId || "").trim();
      if (!conversationId) return null;
      const browserUrl = target.browserUrl ? parseSafeHttpUrl(target.browserUrl) : null;
      if (target.browserUrl && !browserUrl) return null;
      const browserTabId = target.browserTabId !== undefined ? String(target.browserTabId).trim() : undefined;
      if (browserTabId !== undefined && (!BROWSER_TAB_ID_RE.test(browserTabId) || !browserUrl)) return null;
      if (target.browserActive !== undefined && (typeof target.browserActive !== "boolean" || !browserTabId || !browserUrl)) {
        return null;
      }
      const threadAccess = target.threadAccess !== undefined ? String(target.threadAccess).trim() : undefined;
      if (threadAccess !== undefined && !THREAD_ACCESS_ALLOWED.has(threadAccess)) return null;
      return {
        kind: "conversation",
        conversationId,
        ...(target.hostId ? { hostId: String(target.hostId).trim() } : {}),
        ...(browserUrl ? { browserUrl } : {}),
        ...(browserTabId ? { browserTabId } : {}),
        ...(target.browserActive !== undefined ? { browserActive: target.browserActive } : {}),
        ...(threadAccess ? { threadAccess } : {}),
        ...(target.prompt ? { prompt: String(target.prompt) } : {}),
      };
    }
    if (target.kind === "wake_thread") {
      const conversationId = String(target.conversationId || "").trim();
      return conversationId && SAFE_SEGMENT_RE.test(conversationId)
        ? { kind: "wake_thread", conversationId }
        : null;
    }
    if (target.kind === "apply_config") {
      return { kind: "apply_config" };
    }
    if (target.kind === "connector_oauth_callback") {
      const returnTo = target.returnTo ? parseSafeReturnTo(target.returnTo) : null;
      if (target.returnTo && !returnTo) return null;
      return {
        kind: "connector_oauth_callback",
        ...(target.fullRedirectUrl ? { fullRedirectUrl: String(target.fullRedirectUrl) } : {}),
        ...(returnTo ? { returnTo } : {}),
        ...(target.code ? { code: String(target.code) } : {}),
        ...(target.state ? { state: String(target.state) } : {}),
        ...(target.error ? { error: String(target.error) } : {}),
        ...(target.errorDescription ? { errorDescription: String(target.errorDescription) } : {}),
        ...(target.connectorId ? { connectorId: String(target.connectorId) } : {}),
      };
    }
    if (target.kind === "mcp_app") {
      const server = String(target.server || "").trim();
      const toolName = target.toolName ? String(target.toolName).trim() : "";
      if (!server || !SAFE_SEGMENT_RE.test(server)) return null;
      if (toolName && !SAFE_SEGMENT_RE.test(toolName)) return null;
      const view = target.view !== undefined ? String(target.view).trim() : "";
      const tab = target.tab !== undefined ? String(target.tab).trim() : "";
      const params = target.params !== undefined ? String(target.params).trim() : "";
      return {
        kind: "mcp_app",
        server,
        ...(toolName ? { toolName } : {}),
        ...(target.pluginId ? { pluginId: String(target.pluginId).trim() } : {}),
        ...(target.hostId ? { hostId: String(target.hostId).trim() } : {}),
        ...(target.conversationId ? { conversationId: String(target.conversationId).trim() } : {}),
        ...(view ? { view } : {}),
        ...(tab ? { tab } : {}),
        ...(params ? { params } : {}),
      };
    }
    if (target.kind === "file") {
      const normalized = normalizeRemoteOrLocalFilePath(target.path, {
        isRemote: Boolean(target.isRemote),
        remotePlatform: typeof target.remotePlatform === "string" ? target.remotePlatform : null,
      });
      if (!normalized) return null;
      return {
        kind: "file",
        path: normalized.path,
        ...(normalized.isRemote ? { isRemote: true } : {}),
        ...(Number.isInteger(target.line) && target.line > 0 ? { line: target.line } : {}),
        ...(target.side === "left" || target.side === "right" ? { side: target.side } : {}),
      };
    }
    if (target.kind === "browser") {
      const href = parseSafeHttpUrl(target.url);
      return href ? { kind: "browser", url: href, ...(target.viewId ? { viewId: String(target.viewId) } : {}) } : null;
    }
    if (
      ["new_thread", "settings", "plugins", "skills", "automations", "review", "launch", "pets"].includes(target.kind)
    ) {
      return { ...target };
    }
  }

  const urlStr = String(target);
  const configuredDeepLinkHosts = allowedHosts instanceof Set
    ? allowedHosts
    : new Set(
      String(process.env.MINICODE_DEEP_LINK_ALLOWED_HOSTS || "")
        .split(",")
        .map((host) => host.trim().toLowerCase())
        .filter(Boolean),
    );

  let parsed;
  try {
    parsed = new URL(urlStr);
    const protocol = parsed.protocol.toLowerCase();
    if (!LOCAL_DEEP_LINK_PROTOCOLS.has(protocol) && protocol !== "https:") {
      return null;
    }
    if (protocol === "https:" && !configuredDeepLinkHosts.has(parsed.hostname.toLowerCase())) {
      return null;
    }
  } catch {
    return null;
  }

  if (LOCAL_DEEP_LINK_PROTOCOLS.has(parsed.protocol.toLowerCase())) {
    if (parsed.username || parsed.password || parsed.port) return null;
    const host = parsed.hostname.toLowerCase();
    const rawSegments = parsed.pathname.split("/").filter(Boolean);
    const segments = [];
    for (const seg of rawSegments) {
      let decoded;
      try { decoded = decodeURIComponent(seg); } catch { return null; }
      if (decoded === "." || decoded === "..") return null;
      segments.push(decoded);
    }
    const route = [host, ...segments].filter(Boolean);
    const sp = parsed.searchParams;

    if (host === "file") {
      if (hasDuplicateParams(sp)) return null;
      const filePath = String(sp.get("path") || "").trim();
      const remoteFlag = sp.get("remote") === "true" || sp.get("isRemote") === "true" || Boolean(sp.get("hostId"));
      const normalized = normalizeRemoteOrLocalFilePath(filePath, {
        isRemote: remoteFlag,
        remotePlatform: sp.get("remotePlatform") || null,
      });
      if (!normalized) return null;
      const rawLine = sp.get("line");
      let lineNum = NaN;
      if (rawLine !== null) {
        if (!/^\d+$/.test(rawLine.trim())) return null;
        lineNum = Number.parseInt(rawLine.trim(), 10);
        if (!Number.isInteger(lineNum) || lineNum <= 0) return null;
      }
      const rawSide = sp.get("side");
      if (rawSide !== null && rawSide !== "left" && rawSide !== "right") return null;
      return {
        kind: "file",
        path: normalized.path,
        ...(normalized.isRemote ? { isRemote: true } : {}),
        ...(Number.isInteger(lineNum) && lineNum > 0 ? { line: lineNum } : {}),
        ...(rawSide ? { side: rawSide } : {}),
      };
    }
    if (host === "browser") {
      const href = parseSafeHttpUrl(sp.get("url") || "");
      return href ? { kind: "browser", url: href } : null;
    }
    if (host === "launch") {
      if (segments.length !== 0 || hasDuplicateParams(sp)) return null;
      if (sp.has("originUrl")) {
        const originUrl = parseSafeHttpUrl(sp.get("originUrl") || "");
        if (!originUrl) return null;
        return { kind: "launch", originUrl };
      }
      return { kind: "launch" };
    }
    if (host === "codex-app" || host === "minicode-app") {
      if (segments.length !== 1 || segments[0] !== "apply-config" || parsed.search || parsed.hash) {
        return null;
      }
      return { kind: "apply_config" };
    }
    if (host === "connector") {
      if (segments.length !== 1 || segments[0] !== "oauth_callback" || parsed.hash) {
        return null;
      }
      if (!hasOnlyAllowedParams(sp, OAUTH_CALLBACK_ALLOWED_PARAMS) || hasDuplicateParams(sp)) {
        return null;
      }
      const returnToParam = parseSingleNonEmptyParam(sp, "returnTo");
      if (!returnToParam.valid) return null;
      let returnTo = null;
      if (returnToParam.present) {
        returnTo = parseSafeReturnTo(returnToParam.value);
        if (!returnTo) return null;
      }
      const code = parseSingleNonEmptyParam(sp, "code");
      const state = parseSingleNonEmptyParam(sp, "state");
      const error = parseSingleNonEmptyParam(sp, "error");
      const errorDescription = parseSingleNonEmptyParam(sp, "error_description");
      const connectorId = parseSingleNonEmptyParam(sp, "connectorId");
      const provider = parseSingleNonEmptyParam(sp, "provider");
      const scope = parseSingleNonEmptyParam(sp, "scope");
      if (!code.valid || !state.valid || !error.valid || !errorDescription.valid || !connectorId.valid || !provider.valid || !scope.valid) {
        return null;
      }
      return {
        kind: "connector_oauth_callback",
        fullRedirectUrl: urlStr,
        ...(returnTo ? { returnTo } : {}),
        ...(code.value ? { code: code.value } : {}),
        ...(state.value ? { state: state.value } : {}),
        ...(error.value ? { error: error.value } : {}),
        ...(errorDescription.value ? { errorDescription: errorDescription.value } : {}),
        ...(connectorId.value ? { connectorId: connectorId.value } : {}),
        ...(provider.value ? { provider: provider.value } : {}),
        ...(scope.value ? { scope: scope.value } : {}),
      };
    }
    if (host === "mcp-app") {
      return parseMcpAppRoute(segments, sp);
    }
    if (host === "threads" && segments[0]?.toLowerCase() === "wake") {
      if (segments.length !== 2 || parsed.search || parsed.hash) return null;
      const conversationId = String(segments[1] || "").trim();
      if (!conversationId || !SAFE_SEGMENT_RE.test(conversationId)) return null;
      return { kind: "wake_thread", conversationId };
    }
    if (host === "new" || (host === "threads" && segments[0]?.toLowerCase() === "new")) {
      if (hasDuplicateParams(sp)) return null;
      const browserParams = parseThreadBrowserParams(sp);
      if (!browserParams) return null;
      let originUrl = null;
      if (sp.has("originUrl")) {
        originUrl = parseSafeHttpUrl(sp.get("originUrl") || "");
        if (!originUrl) return null;
      }
      const rawPath = sp.get("path");
      if (rawPath !== null && /[\0\r\n]/.test(rawPath)) return null;
      return {
        kind: "new_thread",
        ...(sp.get("prompt") ? { prompt: sp.get("prompt") } : {}),
        ...(rawPath ? { path: rawPath } : {}),
        ...(sp.get("mode") ? { mode: sp.get("mode") } : {}),
        ...(sp.get("projectId") ? { projectId: sp.get("projectId") } : {}),
        ...browserParams,
        ...(originUrl ? { originUrl } : {}),
      };
    }
    if (host === "threads" && segments[0]) {
      if (!hasOnlyAllowedParams(sp, THREAD_ALLOWED_PARAMS) || hasDuplicateParams(sp)) return null;
      const browserParams = parseThreadBrowserParams(sp);
      if (!browserParams) return null;
      const threadAccessParam = parseSingleNonEmptyParam(sp, "threadAccess");
      if (!threadAccessParam.valid) return null;
      if (threadAccessParam.present && !THREAD_ACCESS_ALLOWED.has(threadAccessParam.value)) return null;
      const hostIdParam = parseSingleNonEmptyParam(sp, "hostId");
      if (!hostIdParam.valid) return null;
      const promptParam = parseSingleNonEmptyParam(sp, "prompt");
      if (!promptParam.valid) return null;
      return {
        kind: "conversation",
        conversationId: segments[0],
        ...(hostIdParam.value ? { hostId: hostIdParam.value } : {}),
        ...browserParams,
        ...(threadAccessParam.value ? { threadAccess: threadAccessParam.value } : {}),
        ...(promptParam.value ? { prompt: promptParam.value } : {}),
      };
    }
    if (host === "settings") {
      return parseSettingsRoute(segments, sp, parsed.hash);
    }
    if (host === "plugins") {
      return parsePluginsRoute(segments, sp);
    }
    if (host === "skills") {
      if (hasDuplicateParams(sp) || segments.length > 1) return null;
      const skillId = segments[0] ? String(segments[0]).trim() : "";
      if (skillId && !SAFE_SEGMENT_RE.test(skillId)) return null;
      return {
        kind: "skills",
        ...(skillId ? { skillId } : {}),
        ...(sp.get("category") ? { category: sp.get("category") } : {}),
      };
    }
    if (host === "automations") {
      if (hasDuplicateParams(sp) || segments.length > 1) return null;
      const automationId = segments[0] ? String(segments[0]).trim() : "";
      if (automationId && !SAFE_SEGMENT_RE.test(automationId)) return null;
      const editParam = parseStrictBooleanParam(sp, "edit");
      if (!editParam.valid) return null;
      return {
        kind: "automations",
        ...(automationId ? { automationId } : {}),
        ...(sp.get("automationSource") ? { automationSource: sp.get("automationSource") } : {}),
        ...(editParam.value === true ? { edit: true } : {}),
      };
    }
    if (host === "review" || host === "code-review") {
      if (hasDuplicateParams(sp)) return null;
      const rawPr = sp.get("pullRequest") ?? sp.get("pr");
      let prUrl = null;
      if (rawPr !== null) {
        prUrl = parseSafeHttpUrl(rawPr);
        if (!prUrl) return null;
      }
      const rawLine = sp.get("line");
      let lineNum = NaN;
      if (rawLine !== null) {
        if (!/^\d+$/.test(rawLine.trim())) return null;
        lineNum = Number.parseInt(rawLine.trim(), 10);
        if (!Number.isInteger(lineNum) || lineNum <= 0) return null;
      }
      const rawSide = sp.get("side");
      if (rawSide !== null && rawSide !== "left" && rawSide !== "right") return null;
      const rawPath = sp.get("path");
      if (rawPath !== null && /[\0\r\n]/.test(rawPath)) return null;
      return {
        kind: "review",
        ...(prUrl ? { pullRequest: prUrl } : {}),
        ...(rawPath ? { path: rawPath } : {}),
        ...(Number.isInteger(lineNum) && lineNum > 0 ? { line: lineNum } : {}),
        ...(rawSide ? { side: rawSide } : {}),
      };
    }
    if (host === "pets") {
      const params = {};
      for (const [k, v] of sp.entries()) params[k] = v;
      return {
        kind: "pets",
        action: segments[0] || "open",
        ...(Object.keys(params).length ? { params } : {}),
      };
    }

    const conversationIndex = route.findIndex((part) => part === "conversation" || part === "task");
    const conversationId = sp.get("conversation_id") || sp.get("task_id") ||
      (conversationIndex >= 0 ? route[conversationIndex + 1] : "");
    if (conversationId) return { kind: "conversation", conversationId };
    // Fail closed on unknown or malformed local custom-protocol routes (minicode:// / codex://).
    return null;
  }

  return { kind: "url", url: urlStr };
}

function isLocalDeepLinkUrl(rawUrl) {
  if (typeof rawUrl !== "string") return false;
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase();
  return lower.startsWith("minicode://") || lower.startsWith("codex://");
}

function isConnectorOAuthCallbackUrl(rawUrl) {
  if (!isLocalDeepLinkUrl(rawUrl)) return false;
  const parsed = normalizeDeepLinkTarget(rawUrl.trim());
  return Boolean(parsed && parsed.kind === "connector_oauth_callback");
}

module.exports = {
  normalizeDeepLinkTarget,
  parseSafeHttpUrl,
  isLocalDeepLinkUrl,
  isConnectorOAuthCallbackUrl,
  isRemoteFileUri,
  normalizeRemoteOrLocalFilePath,
};
