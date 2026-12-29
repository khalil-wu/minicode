"use strict";

const { tokenPayload, tokenPrincipal, awaitWithSignal } = require("./source-app-server-auth");
const { AuthenticatedFetchError } = require("./source-access-inputs");
const { sourceZod: rs } = require("./source-access-inputs-dependencies");

// Native early-bootstrap.js nv / nb, preserving envelope and field precedence.
const errorValue = rs.KCZ([rs.Ikc({ error_code: rs.YjP().min(1) }).transform(({ error_code }) => error_code), rs.Ikc({ file_parse_error_code: rs.YjP().min(1) }).transform(({ file_parse_error_code }) => file_parse_error_code), rs.Ikc({ code: rs.YjP().min(1) }).transform(({ code }) => code)]);
const errorEnvelope = rs.KCZ([rs.Ikc({ extra: errorValue }).transform(({ extra }) => extra), errorValue, rs.Ikc({ error: errorValue }).transform(({ error }) => error), rs.Ikc({ detail: errorValue }).transform(({ detail }) => detail), rs.Ikc({ detail: rs.Ikc({ error: errorValue }) }).transform(({ detail }) => detail.error), rs.Ikc({ error: rs.Ikc({ error: errorValue }) }).transform(({ error }) => error.error)]);
const bearerClaims = rs.Ikc({ "https://api.openai.com/auth": rs.Ikc({ chatgpt_account_id: rs.YjP().optional(), chatgpt_account_is_fedramp: rs.zMY().optional() }) });

const ATTACH_AUTH = "X-OpenAI-Attach-Auth";
const ATTACH_SURFACE = "X-OpenAI-Attach-Desktop-Surface";
const ATTACH_DEVICE = "X-OpenAI-Attach-DeviceCheck-Token";
const findHeader = (headers, name) => Object.keys(headers).find(key => key.toLowerCase() === name.toLowerCase());
const hasHeader = (headers, name) => findHeader(headers, name) != null;
function deleteHeader(headers, name) { for (const key of Object.keys(headers)) if (key.toLowerCase() === name.toLowerCase()) delete headers[key]; }
function setHeader(headers, name, value) { deleteHeader(headers, name); headers[name] = value; }
function consumeFlag(headers, name) {
  const key = findHeader(headers, name);
  if (key == null) return false;
  const value = headers[key]; delete headers[key];
  return value !== "0" && value.toLowerCase() !== "false";
}
function consumeExpectedAccount(headers) { const key = findHeader(headers, "X-OpenAI-Expected-Account-Id"); if (key == null) return undefined; const value = headers[key]; delete headers[key]; return value; }
function errorCode(text) {
  if (text == null) return undefined;
  try {
    const parsed = errorEnvelope.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : undefined;
  } catch { return undefined; }
}
async function workspaceIpError(response) {
  if (response.status !== 401) return null;
  try {
    const error = (await response.clone().json())?.error;
    if (!error || (error.message != null && typeof error.message !== "string") || (error.type != null && typeof error.type !== "string") || (error.code != null && typeof error.code !== "string")) return null;
    if (error.type !== "ip_not_authorized" && !["ip_not_authorized", "validate_whitelist_failed", "workspace_ip_not_authorized"].includes(error.code)) return null;
    return { errorCode: "ip_not_authorized", message: error.message || "Your current IP address is not authorized for this workspace. Connect from an approved network or contact your workspace administrator for access." };
  } catch { return null; }
}
class DesktopFetchTransportError extends Error {
  constructor(message, status, cause, code) { super(message); this.status = status; this.cause = cause; this.errorCode = code; }
}
function attachBearer(headers, token) {
  const parsed = bearerClaims.safeParse(tokenPayload(token));
  if (!parsed.success && parsed.error.issues.some(({ path }) => path[0] === "https://api.openai.com/auth" && path[1] === "chatgpt_account_is_fedramp")) throw new Error("Invalid ChatGPT FedRAMP account claim");
  const claim = parsed.success ? parsed.data["https://api.openai.com/auth"] : null;
  setHeader(headers, "Authorization", `Bearer ${token}`);
  if (claim?.chatgpt_account_id) setHeader(headers, "ChatGPT-Account-Id", claim.chatgpt_account_id);
  if (claim?.chatgpt_account_is_fedramp === true) setHeader(headers, "X-OpenAI-Fedramp", "true");
  else deleteHeader(headers, "X-OpenAI-Fedramp");
}
function sameTokenOwner(token, principal) { const current = tokenPrincipal(token); return current?.accountId === principal?.accountId && current?.userId === principal?.userId; }
function assertMatchingTokens(token, auth) {
  if (token == null || token === auth.token) return;
  const first = tokenPrincipal(token), second = tokenPrincipal(auth.token);
  if (first == null || second == null || first.accountId !== second.accountId || first.userId !== second.userId) throw new DOMException("Authenticated workspace changed", "AbortError");
}
function routeWorkspace(url, headers, auth) {
  auth.signal.throwIfAborted();
  deleteHeader(headers, "X-OpenAI-Account-Routing-Override");
  if (auth.routing.kind !== "workspace") return url;
  const workspace = auth.routing.workspace;
  if (workspace.accountRoutingOverride !== "NO_CONSTRAINT") headers["X-OpenAI-Account-Routing-Override"] = workspace.accountRoutingOverride;
  const parsed = new URL(url);
  return `${workspace.backendOrigin}${parsed.pathname}${parsed.search}`;
}

// Native fY authenticated JSON path and performDesktopFetch request ownership.
// Device/surface support is supplied by its real application-network owner;
// codex request profiles use bearer authentication without those capabilities.
class HttpFetch {
  constructor(options) { this.options = options; }
  getAppServerConnection(hostId) { return this.options.appServerConnectionRegistry.getConnection(hostId); }
  ensureAbsoluteUrl(path) {
    if (/^https?:\/\//i.test(path) || path.startsWith("data:")) return path;
    const override = (this.options.env ?? process.env).CODEX_API_BASE_URL;
    let base = override?.trim() ? override.replace(/\/+$/, "") : ((this.options.env ?? process.env).CODEX_API_ENDPOINT ?? "").toLowerCase() === "localhost" ? this.options.devApiBaseUrl : this.options.prodApiBaseUrl;
    base = base.replace(/\/+$/, "");
    let relative = path.replace(/^\/+/, "");
    if (relative.startsWith("public-api/")) {
      if (base.endsWith("/backend-api")) base = base.slice(0, -12);
      else if (base.endsWith("/api")) { base = base.slice(0, -4); relative = relative.replace(/^public-api\//, "public/"); }
    }
    return `${base}/${relative}`;
  }
  isDesktopAuthAllowedUrl(url) {
    let parsed;
    try { parsed = new URL(url); } catch { return false; }
    if (!["http:", "https:"].includes(parsed.protocol)) return false;
    const host = parsed.host.toLowerCase();
    if (host === "localhost" || host === "localhost:8000") return true;
    if (host === "status.openai.com") return false;
    if (host === "openai.com" || host.endsWith(".openai.com")) return true;
    if (host === "chatgpt.com" || (host.endsWith(".chatgpt.com") && !host.startsWith("ab."))) return true;
    if (this.options.isAllowedStagingCuaUrl?.(parsed, this.ensureAbsoluteUrl(""))) return true;
    const registry = this.options.cloudExecutorRegistryUrl;
    if (registry) {
      try { const allowed = new URL(registry); if (parsed.origin === allowed.origin && parsed.pathname.startsWith(`${allowed.pathname.replace(/\/$/, "")}/cloud/environment/`) && parsed.pathname.endsWith("/status")) return true; } catch {}
    }
    return false;
  }
  shouldInferCodexApiAuth(url) {
    if (!this.isDesktopAuthAllowedUrl(url)) return false;
    let parsed;
    try { parsed = new URL(url); } catch { return false; }
    const path = parsed.pathname.replace(/\/+$/, "");
    return ["/wham", "/api/wham", "/backend-api/wham", "/backend-api/estuary/content"].some(prefix => path === prefix || path.startsWith(`${prefix}/`));
  }
  isWorkspaceBackendUrl(url) {
    let parsed, base;
    try { parsed = new URL(url); base = new URL(this.ensureAbsoluteUrl("")); } catch { return false; }
    return parsed.origin === base.origin && (parsed.pathname.startsWith(base.pathname) || parsed.pathname.startsWith("/public-api/"));
  }
  async fetchAuthenticatedJson(path, options) {
    const { response, signal } = await this.fetchAuthenticatedOkResponse(path, options);
    const data = await response.json();
    signal.throwIfAborted();
    return data;
  }
  async fetchAuthenticatedOkResponse(path, options, parseError) {
    const result = await this.fetchAuthenticatedResponse(path, options);
    if (!result.response.ok) {
      const text = await result.response.text().catch(() => null);
      result.signal.throwIfAborted();
      throw new AuthenticatedFetchError(result.response.status, result.workspaceIpAuthorizationError?.errorCode ?? errorCode(text) ?? (text == null ? undefined : parseError?.(text)), result.response.headers.get("Retry-After") ?? undefined);
    }
    return result;
  }
  async fetchAuthenticatedResponse(path, options) {
    if (options.segment != null) throw new Error("Invalid authenticated recording segment");
    const headers = { ...options.headers, [ATTACH_AUTH]: "1", "Content-Type": "application/json" };
    if (options.surface != null) headers["X-Codex-Surface"] = options.surface;
    const profile = options.requestProfile;
    if (profile != null) {
      headers["OAI-Language"] = profile.language;
      headers.originator = this.options.desktopOriginator;
      if (profile.kind !== "codex") {
        headers["oai-did"] = profile.deviceId;
        if (profile.accountId != null) headers["ChatGPT-Account-ID"] = profile.accountId;
        if (profile.kind === "chatgpt-native") headers[ATTACH_SURFACE] = "1";
      }
      if ((options.method ?? "GET") === "GET" && options.body == null) deleteHeader(headers, "Content-Type");
    }
    // CodexRequest.safeGet/safePatch explicitly use boolean false for
    // extension settings. Native account reads keep their normal refresh.
    const retry = options.retry === false ? "never" : undefined;
    return this.performDesktopFetch({ body: options.body == null ? undefined : JSON.stringify(options.body), expectedPrincipal: options.expectedPrincipal, headers, method: options.method ?? "GET", onDispatch: options.onDispatch, redirect: options.redirect, resolvedUrl: this.ensureAbsoluteUrl(path), retry, signal: options.signal });
  }
  async performDesktopFetch({ body, cache, expectedPrincipal, headers, method, onDispatch, redirect, resolvedUrl, retry, signal, isStandaloneDecision = false }) {
    let requestSignal = signal;
    requestSignal.throwIfAborted();
    for (const name of ["X-OpenAI-Account-Routing-Override", "X-OpenAI-Attach-Integrity-State", "X-OAI-IS", "X-OAI-IS-Pending-Updates", "X-OAI-IS-Client-Observation"]) deleteHeader(headers, name);
    const attachSurface = consumeFlag(headers, ATTACH_SURFACE);
    const attachDevice = consumeFlag(headers, ATTACH_DEVICE);
    const explicitlyAttachAuth = consumeFlag(headers, ATTACH_AUTH);
    let authState = { attachAuth: (explicitlyAttachAuth || this.shouldInferCodexApiAuth(resolvedUrl)) && !hasHeader(headers, "authorization"), expectedAccountId: consumeExpectedAccount(headers), tokenSource: "pending", token: null };
    const workspaceBackend = this.isWorkspaceBackendUrl(resolvedUrl) && (authState.attachAuth || hasHeader(headers, "authorization"));
    let workspaceAuth = null;
    if (!workspaceBackend) this.options.applicationNetwork.assertAllowed(resolvedUrl);
    if (authState.attachAuth && !isStandaloneDecision && !this.isDesktopAuthAllowedUrl(resolvedUrl)) throw new DesktopFetchTransportError("Refusing to attach authentication to non-OpenAI URL", 400, null);
    if (attachSurface && !this.isDesktopAuthAllowedUrl(resolvedUrl)) throw new DesktopFetchTransportError("Refusing to attach desktop surface to non-OpenAI URL", 400, null);
    if (attachDevice && !attachSurface) throw new DesktopFetchTransportError("Refusing to attach DeviceCheck token without desktop surface", 400, null);
    if (attachDevice && !this.isDesktopAuthAllowedUrl(resolvedUrl)) throw new DesktopFetchTransportError("Refusing to attach DeviceCheck token to non-OpenAI URL", 400, null);
    const pathname = new URL(resolvedUrl).pathname;
    const roomPost = method === "POST" && /^\/(?:backend-api|api)\/messaging\/rooms\/[^/]+\/messages$/.test(pathname);
    const attestation = pathname.endsWith("/ios/attestation_challenge");
    if (attachDevice && !attestation && !roomPost) throw new DesktopFetchTransportError("Refusing to attach DeviceCheck token to unexpected URL", 400, null);
    if (hasHeader(headers, "OAI-Client-Session")) {
      const url = new URL(resolvedUrl), base = new URL(this.ensureAbsoluteUrl(""));
      if (!(url.origin === base.origin && /^\/(backend-api|backend-anon|public-api|api|__codex-api)\//.test(url.pathname)) || /^\/api\/auth(?:\/|$)/.test(url.pathname) || /^\/api\/library\/files\/[^/]+\/(?:content|download|thumbnail|project-content)(?:\/|$)/.test(url.pathname) || /\/(?:content_redirect|download_redirect|thumbnail_redirect|project_content)(?:\/|$)/.test(url.pathname)) deleteHeader(headers, "OAI-Client-Session");
    }
    const loadAuth = async (refreshToken, status, message) => {
      const local = this.getAppServerConnection("local");
      requestSignal.throwIfAborted();
      if (!workspaceBackend || refreshToken) this.options.applicationNetwork.assertAllowed(workspaceAuth == null ? resolvedUrl : routeWorkspace(resolvedUrl, {}, workspaceAuth));
      if (!authState.attachAuth) return authState;
      if (!refreshToken) {
        const cached = local.getCachedAuthToken?.();
        if (cached !== undefined) return { ...authState, token: cached, tokenSource: "cached" };
      }
      try { return { ...authState, token: await local.getAuthToken({ refreshToken }), tokenSource: refreshToken ? "refreshed" : "loaded" }; }
      catch (error) { throw new DesktopFetchTransportError(message, status, error); }
    };
    authState = await loadAuth(false, 432, "Failed to retrieve authentication token");
    if (workspaceBackend) {
      try {
        workspaceAuth = await awaitWithSignal(this.getAppServerConnection("local").getBackendRequestAuth({ refreshToken: false }), requestSignal);
        if (workspaceAuth == null) {
          if (expectedPrincipal != null) throw new DOMException("Authenticated principal changed", "AbortError");
          throw new Error("No authenticated workspace is available");
        }
        const authorizationKey = findHeader(headers, "authorization");
        const explicitToken = authorizationKey == null ? null : headers[authorizationKey]?.replace(/^Bearer /i, "");
        assertMatchingTokens(authState.attachAuth ? authState.token : explicitToken, workspaceAuth);
        requestSignal = AbortSignal.any([requestSignal, workspaceAuth.signal]);
        requestSignal.throwIfAborted();
      } catch (error) {
        if (error instanceof Error && error.name === "AbortError") throw error;
        throw new DesktopFetchTransportError("Workspace routing is unavailable", 432, error);
      }
    }
    const capturedPrincipal = expectedPrincipal ?? tokenPrincipal(authState.token);
    const dispatch = async state => {
      requestSignal.throwIfAborted();
      const sentHeaders = { ...headers };
      const url = workspaceAuth == null ? resolvedUrl : routeWorkspace(resolvedUrl, sentHeaders, workspaceAuth);
      this.options.applicationNetwork.assertAllowed(url);
      if (state.attachAuth && state.token != null) {
        if (state.expectedAccountId != null && tokenPayload(state.token)?.["https://api.openai.com/auth"]?.chatgpt_account_id !== state.expectedAccountId) throw new DesktopFetchTransportError("The authenticated account changed before the request could be sent.", 409, null, "account_changed");
        attachBearer(sentHeaders, state.token);
      }
      if (attachSurface) {
        if (!hasHeader(sentHeaders, "originator")) sentHeaders.originator = this.options.desktopOriginator;
        if (!hasHeader(sentHeaders, "User-Agent") && this.options.desktopUserAgent) sentHeaders["User-Agent"] = this.options.desktopUserAgent;
        this.options.applicationNetwork.assertAllowed(url);
        if (!this.options.deviceCheckCookieManager) throw new Error("Desktop surface authentication owner is unavailable");
        await this.options.deviceCheckCookieManager.ensureCookie(sentHeaders, workspaceAuth, requestSignal);
      } else {
        const platform = process.platform === "darwin" ? "macOS" : process.platform === "win32" ? "Windows" : "Linux";
        const chromium = this.options.chromeVersion ?? process.versions.chrome;
        const hints = { "sec-ch-ua-mobile": "?0", "sec-ch-ua-platform": JSON.stringify(platform) };
        if (chromium) hints["sec-ch-ua"] = `"Chromium";v="${chromium.split(".")[0]}"`;
        for (const [key, value] of Object.entries(hints)) if (!hasHeader(sentHeaders, key)) sentHeaders[key] = value;
      }
      if (attachDevice) {
        this.options.applicationNetwork.assertAllowed(url);
        const deviceSignal = attestation && method === "GET" ? requestSignal : AbortSignal.any([requestSignal, AbortSignal.timeout(1000)]);
        await this.options.deviceCheckCookieManager.attachToken(sentHeaders, deviceSignal);
      }
      requestSignal.throwIfAborted();
      if (capturedPrincipal != null) {
        let current;
        if (expectedPrincipal != null) {
          const local = this.getAppServerConnection("local");
          current = local.getCachedAuthenticatedPrincipal();
          if (current === undefined && workspaceAuth != null) { current = await awaitWithSignal(local.getRequestAuthenticatedPrincipal(), requestSignal); requestSignal.throwIfAborted(); }
        }
        if (!sameTokenOwner(state.token, capturedPrincipal) || (expectedPrincipal != null && (current?.accountId !== expectedPrincipal.accountId || current?.userId !== expectedPrincipal.userId))) throw new DOMException("Authenticated principal changed", "AbortError");
      }
      let sentBody = body;
      if (body != null && typeof body !== "string") { const bytes = new Uint8Array(body.byteLength); bytes.set(body); sentBody = bytes.buffer; }
      const init = { method, cache, headers: sentHeaders, body: sentBody, redirect: workspaceAuth == null ? redirect : "error", signal: requestSignal, credentials: attachSurface ? "include" : "same-origin" };
      if (isStandaloneDecision || (!attachSurface && this.options.shouldOmitCredentials?.(url, method))) init.credentials = "omit";
      requestSignal.throwIfAborted();
      onDispatch?.();
      const response = await this.options.applicationNetwork.fetch(url, init);
      requestSignal.throwIfAborted();
      return response;
    };
    let response = await dispatch(authState);
    let ipError = authState.attachAuth || hasHeader(headers, "authorization") ? await workspaceIpError(response) : null;
    const canRetry = retry !== "never" && !(method === "POST" && pathname.endsWith("/flora/browser/form-fill")) && ipError == null && authState.attachAuth && authState.token != null && response.status === 401;
    if (canRetry) {
      await response.body?.cancel();
      authState = await loadAuth(true, 401, "Failed to refresh authentication token");
      response = await dispatch(authState);
      ipError = await workspaceIpError(response);
    }
    requestSignal.throwIfAborted();
    if (workspaceAuth != null && response.body != null) response = new Response(response.body.pipeThrough(new TransformStream(), { signal: requestSignal }), { status: response.status, statusText: response.statusText, headers: response.headers });
    return { response, signal: requestSignal, workspaceIpAuthorizationError: ipError };
  }
}

module.exports = { HttpFetch, DesktopFetchTransportError, errorCode, workspaceIpError, attachBearer, routeWorkspace };
