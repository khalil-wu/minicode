"use strict";

const { randomUUID } = require("node:crypto");
const { spawn } = require("node:child_process");
const readline = require("node:readline");
const { sourceZod: rs } = require("./source-access-inputs-dependencies");

// Native app-server-host.js IV / IG / IY / bf schemas.
const workspaceRouting = rs.Ikc({ chatgptAccountId: rs.YjP().min(1), backendOrigin: rs.YjP().refine(value => { const url = URL.parse(value); return url?.protocol === "https:" && url.origin === value; }), accountRoutingOverride: rs.k5n(["NO_CONSTRAINT", "us", "us_cr", "eu_cr"]) });
const discoveryAccount = rs.Ikc({ account: rs.Ikc({ type: rs.YjP() }).nullable(), workspaceRouting: workspaceRouting.nullable().optional() });
const discoveryRequirements = rs.Ikc({ requirements: rs.Ikc({ chatgptBaseUrl: rs.YjP().nullable().optional(), enforceResidency: rs.YjP().nullable().optional(), application: rs.Ikc({ network: rs.L5J().optional() }).nullable().optional() }).nullable() });
const governmentWorkspaceError = rs.Ikc({ data: rs.Ikc({ reason: rs.euz("governmentWorkspaceRequired"), action: rs.euz("relogin") }) });

// Codex Desktop app-server-host.js: Ij, IH, IW and auth-token methods.
// Source spans and hashes are retained in output/continue-parity-20261208.
function tokenPayload(token) {
  const payload = token?.split(".", 3)[1];
  if (payload == null) return null;
  try { return JSON.parse(Buffer.from(payload, "base64url").toString("utf8")); }
  catch { return null; }
}

function tokenExpiresAtMs(token) {
  const payload = tokenPayload(token);
  return typeof payload?.exp === "number" && Number.isFinite(payload.exp)
    ? payload.exp * 1000 : null;
}

function tokenPrincipal(token) {
  const payload = tokenPayload(token);
  const claims = payload?.["https://api.openai.com/auth"];
  if (!Number.isInteger(payload?.exp) || payload.exp <= 0 || !claims || typeof claims !== "object") return null;
  for (const key of ["account_id", "chatgpt_account_id", "chatgpt_user_id", "user_id"]) {
    if (claims[key] !== undefined && (typeof claims[key] !== "string" || !claims[key])) return null;
  }
  const accountId = claims.chatgpt_account_id ?? claims.account_id;
  const userId = claims.user_id ?? claims.chatgpt_user_id;
  return accountId == null || userId == null ? null : { accountId, userId, expiresAtMs: payload.exp * 1000 };
}

function freshTokenExpiry(expiresAtMs) {
  return expiresAtMs == null || Date.now() + 300000 < expiresAtMs;
}

function samePrincipal(left, right) {
  return left != null && left.accountId === right?.accountId && left.userId === right.userId;
}

function awaitWithSignal(value, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => { signal.removeEventListener("abort", abort); reject(signal.reason); };
    signal.addEventListener("abort", abort, { once: true });
    Promise.resolve(value).then(result => {
      signal.removeEventListener("abort", abort);
      if (signal.aborted) reject(signal.reason); else resolve(result);
    }, error => { signal.removeEventListener("abort", abort); reject(error); });
  });
}

// Verbatim behavior of native Qjw/tN. Each consumer captures its local object;
// replacing the registry entry retires reads from the previous object.
class AppServerConnectionRegistry {
  connections = new Map();
  isSystemSuspended = false;
  subscribers = new Set();
  addConnection(hostId, connection) {
    const previous = this.connections.get(hostId);
    if (previous !== connection) {
      if (previous != null) {
        this.connections.delete(hostId);
        this.notifySubscribers({ type: "removed", hostId, connection: previous });
      }
      this.connections.set(hostId, connection);
      if (this.isSystemSuspended) connection.setSystemSuspended(true);
      this.notifySubscribers({ type: "added", hostId, connection });
    }
  }
  removeConnection(hostId) {
    const connection = this.connections.get(hostId);
    if (connection != null) {
      this.connections.delete(hostId);
      this.notifySubscribers({ type: "removed", hostId, connection });
    }
  }
  getMaybeConnection(hostId) { return this.connections.get(hostId) ?? null; }
  getConnection(hostId) {
    const connection = this.getMaybeConnection(hostId);
    if (!connection) throw new Error(`Connection for host ID ${hostId} not found`);
    return connection;
  }
  getAllHostIds() { return Array.from(this.connections.keys()); }
  setSystemSuspended(suspended) {
    this.isSystemSuspended = suspended;
    for (const connection of this.connections.values()) connection.setSystemSuspended(suspended);
  }
  subscribe(callback) {
    for (const [hostId, connection] of this.connections) callback({ type: "added", hostId, connection });
    this.subscribers.add(callback);
    return () => { this.subscribers.delete(callback); };
  }
  notifySubscribers(event) { for (const callback of this.subscribers) callback(event); }
}

class AppServerAuthOwner {
  authTokenGeneration = 0;
  authTokenCache = null;
  authTokenPromise = null;
  eagerAuthTokenRefreshPromise = null;
  forcedAuthTokenRefreshPromise = null;
  authenticatedPrincipalChangeHandlers = new Set();
  connectionStateHandlers = new Set();
  notificationHandlers = new Set();
  constructor({ transport, hostId = "local", hostConfig = { id: "local", kind: "local" }, backendAuth, onAuthTokenCacheChanged, onChatgptAuthTokenUnavailable, logger = {} }) {
    this.transport = transport;
    this.hostId = hostId;
    this.hostConfig = hostConfig;
    this.backendAuth = backendAuth ?? new BackendAuthOwner(this, () => this.resetCachedAuthToken());
    this.options = { hostId, hostConfig, onAuthTokenCacheChanged, onChatgptAuthTokenUnavailable };
    this.logger = logger;
  }
  ensureReady() { return this.transport.ensureReady(); }
  sendInternalRequest(request, options) {
    this.backendAuth.beginAccountChange?.(request.id, request.method);
    return this.transport.sendInternalRequest(request, options).finally(() => this.backendAuth.finishAccountChange?.(request.id));
  }
  async sendAppServerExtensionRequest(method, params) {
    await this.ensureReady();
    const response = await this.sendInternalRequest({ id: `desktop-request:${randomUUID()}`, method, params }, { timeoutMs: 30000 });
    if (response.error) {
      const error = new Error(response.error.message ?? `App server request failed (${response.error.code})`);
      error.code = response.error.code;
      error.data = response.error.data;
      throw error;
    }
    return response.result ?? null;
  }
  getBackendRequestAuth({ refreshToken }) { return this.backendAuth.get(refreshToken); }
  getBackendAuthSignal() { return this.backendAuth.signal; }
  getPendingAccountChange() { return this.backendAuth.getPendingAccountChange(); }
  getAccount() { return this.sendAppServerExtensionRequest("account/read", { refreshToken: false }); }
  async getAuthMethod() { return (await this.requestAuthStatus(false, false))?.authMethod ?? null; }
  getAuthStatusTimeoutMs() { return this.hostConfig.kind === "ssh" ? 90000 : 30000; }
  async requestAuthStatus(refreshToken, includeToken = true) {
    const response = await this.sendInternalRequest({ id: `desktop-auth:${randomUUID()}`, method: "getAuthStatus", params: { includeToken, refreshToken } }, { timeoutMs: this.getAuthStatusTimeoutMs() });
    if (response.error) throw new Error(response.error.message ?? `Failed to retrieve auth status (code ${response.error.code})`);
    return response.result ?? null;
  }
  async getAuthToken({ refreshToken }) {
    await this.ensureReady();
    if (!refreshToken && this.authTokenCache) {
      const cache = this.authTokenCache;
      if (freshTokenExpiry(cache.expiresAtMs)) return cache.value;
      if (cache.expiresAtMs != null && Date.now() >= cache.expiresAtMs) return this.fetchForcedAuthToken();
      this.refreshCachedAuthToken(cache);
      return cache.value;
    }
    if (refreshToken) return this.fetchForcedAuthToken();
    if (this.authTokenPromise) return this.authTokenPromise;
    const pending = this.fetchAuthToken(false).finally(() => { if (this.authTokenPromise === pending) this.authTokenPromise = null; });
    this.authTokenPromise = pending;
    return pending;
  }
  getCachedAuthToken() {
    return this.authTokenCache != null && freshTokenExpiry(this.authTokenCache.expiresAtMs) ? this.authTokenCache.value : undefined;
  }
  async fetchAuthToken(refreshToken, generation = this.authTokenGeneration) {
    try {
      const response = await this.requestAuthStatus(refreshToken);
      const token = response?.authMethod === "chatgpt" || response?.authMethod === "chatgptAuthTokens" ? response.authToken ?? null : null;
      const expiresAtMs = tokenExpiresAtMs(token);
      if (generation !== this.authTokenGeneration) return null;
      this.setAuthTokenCache({ expiresAtMs, value: token });
      return token;
    } catch (error) {
      if (generation === this.authTokenGeneration) this.setAuthTokenCache(null);
      throw error instanceof Error ? error : new Error(String(error));
    }
  }
  refreshCachedAuthToken(cache) {
    if (this.eagerAuthTokenRefreshPromise) return;
    const pending = this.refreshCachedAuthTokenAsync(cache).finally(() => { if (this.eagerAuthTokenRefreshPromise === pending) this.eagerAuthTokenRefreshPromise = null; });
    this.eagerAuthTokenRefreshPromise = pending;
  }
  async refreshCachedAuthTokenAsync(cache) {
    try {
      const response = await this.requestAuthStatus(true);
      const token = response?.authMethod === "chatgpt" || response?.authMethod === "chatgptAuthTokens" ? response.authToken ?? null : null;
      if (this.authTokenCache === cache) this.setAuthTokenCache({ expiresAtMs: tokenExpiresAtMs(token), value: token });
    } catch {
      if (this.authTokenCache === cache && cache.expiresAtMs != null && Date.now() < cache.expiresAtMs) {
        this.logger.warning?.("app_server_connection.auth_refresh_failed", { safe: {}, sensitive: {} });
      }
    }
  }
  fetchForcedAuthToken() {
    if (this.forcedAuthTokenRefreshPromise) return this.forcedAuthTokenRefreshPromise;
    const pending = this.fetchAuthToken(true).finally(() => { if (this.forcedAuthTokenRefreshPromise === pending) this.forcedAuthTokenRefreshPromise = null; });
    this.forcedAuthTokenRefreshPromise = pending;
    return pending;
  }
  resetCachedAuthToken() {
    this.authTokenGeneration += 1;
    this.setAuthTokenCache(null);
    this.authTokenPromise = null;
    this.eagerAuthTokenRefreshPromise = null;
    this.forcedAuthTokenRefreshPromise = null;
  }
  setAuthTokenCache(cache) {
    const initiallyLoaded = this.authTokenCache == null && cache != null;
    const previousToken = this.authTokenCache?.value ?? null;
    const nextToken = cache?.value ?? null;
    const previous = tokenPrincipal(previousToken);
    const current = tokenPrincipal(nextToken);
    if (cache != null) this.backendAuth?.handlePrincipalChange(previous, current);
    this.authTokenCache = cache;
    this.options.onAuthTokenCacheChanged?.(cache);
    if (previousToken != null && cache != null && nextToken == null) this.options.onChatgptAuthTokenUnavailable?.();
    if ((previous != null || current != null || initiallyLoaded) && !samePrincipal(previous, current)) {
      for (const callback of this.authenticatedPrincipalChangeHandlers) {
        try { callback({ previous, current }); } catch { this.logger.warning?.("app_server_connection.authenticated_principal_change_handler_failed", { safe: {}, sensitive: {} }); }
      }
    }
  }
  async getAuthenticatedPrincipal() { return tokenPrincipal(await this.getAuthToken({ refreshToken: false })); }
  getCachedAuthenticatedPrincipal() {
    const token = this.getCachedAuthToken();
    return token === undefined ? undefined : tokenPrincipal(token);
  }
  async getRequestAuthenticatedPrincipal() {
    if (this.backendAuth?.hasPendingAccountChange) return null;
    const principal = this.getCachedAuthenticatedPrincipal();
    if (principal !== undefined) return principal;
    const generation = this.authTokenGeneration;
    const loaded = await this.getAuthenticatedPrincipal();
    return generation !== this.authTokenGeneration || this.backendAuth?.hasPendingAccountChange ? null : loaded;
  }
  async readLocalChatGptAuth() {
    await this.ensureReady();
    if (this.backendAuth?.hasPendingAccountChange) return { status: "unavailable", reason: "identity" };
    const generation = this.authTokenGeneration;
    const response = await this.requestAuthStatus(false, true);
    if (generation !== this.authTokenGeneration || this.backendAuth?.hasPendingAccountChange) return { status: "unavailable", reason: "retired" };
    const expiresAtMs = response?.authMethod === "chatgpt" || response?.authMethod === "chatgptAuthTokens" ? tokenExpiresAtMs(response.authToken ?? null) : null;
    return { status: "ready", data: expiresAtMs != null && Number.isFinite(expiresAtMs) && expiresAtMs > Date.now() ? { expiresAtMs } : null };
  }
  registerInternalAuthenticatedPrincipalChangeHandler(callback) {
    this.authenticatedPrincipalChangeHandlers.add(callback);
    return () => { this.authenticatedPrincipalChangeHandlers.delete(callback); };
  }
  registerInternalConnectionStateHandler(callback) {
    this.connectionStateHandlers.add(callback);
    return () => { this.connectionStateHandlers.delete(callback); };
  }
  registerInternalNotificationHandler(callback, { methods } = {}) {
    const handler = { callback, methods };
    this.notificationHandlers.add(handler);
    return () => { this.notificationHandlers.delete(handler); };
  }
  handleNotification(notification) {
    if (notification.method === "account/updated") {
      this.backendAuth.invalidate?.();
      this.resetCachedAuthToken();
    }
    for (const handler of this.notificationHandlers) {
      if (!handler.methods || handler.methods.includes(notification.method)) handler.callback(notification);
    }
  }
  handleConnectionState(state) {
    this.connectionState = state;
    if (state !== "connected") {
      this.backendAuth.reset?.();
      this.resetCachedAuthToken();
    }
    for (const callback of this.connectionStateHandlers) callback(state);
  }
  getConnectionState() { return this.connectionState ?? "disconnected"; }
  setSystemSuspended(suspended) { this.transport.setSystemSuspended?.(suspended); }
  async dispose() {
    this.backendAuth.reset();
    this.resetCachedAuthToken();
    this.authenticatedPrincipalChangeHandlers.clear();
    this.notificationHandlers.clear();
    this.connectionStateHandlers.clear();
    await this.transport.dispose();
  }
}

class LoginChangedError extends DOMException {
  constructor(loginStarted = false) { super("Authenticated workspace changed", "AbortError"); this.loginStarted = loginStarted; }
}

const ACCOUNT_CHANGE_METHODS = new Set(["account/login/start", "account/logout", "account/sessions/add", "account/sessions/switch", "accountSession/switch", "account/sessions/logout"]);

// Native IK lifecycle. Discovery uses the actual account/read workspace routing;
// the pinned 0.174 runtime has no admissible pre-0.155 legacy-routing fallback.
class BackendAuthOwner {
  controller = new AbortController();
  confirmedLogin = null;
  discovery = null;
  accountChanges = new Map();
  constructor(client, clearAuthTokenCache, pendingChanged) { this.client = client; this.clearAuthTokenCache = clearAuthTokenCache; this.pendingChanged = pendingChanged; }
  get confirmedLoginSignal() { this.confirmedLogin ??= new AbortController(); return this.confirmedLogin.signal; }
  get signal() { return this.controller.signal; }
  get hasPendingAccountChange() { return this.accountChanges.size > 0; }
  getPendingAccountChange() { return this.accountChanges.size === 0 ? undefined : this.waitForAccountChanges(); }
  async waitForAccountChanges() { while (this.accountChanges.size > 0) await Promise.all([...this.accountChanges.values()].map(change => change.done.promise)); }
  async get(refreshToken) {
    const pending = this.getPendingAccountChange();
    if (pending != null) await pending;
    const signal = this.controller.signal;
    const token = await awaitWithSignal(this.client.getAuthToken({ refreshToken }), signal);
    signal.throwIfAborted();
    if (token == null) return null;
    if (this.discovery == null) {
      const discovery = this.discover(token).catch(error => { if (this.discovery === discovery && !governmentWorkspaceError.safeParse(error).success) this.discovery = null; throw error; });
      this.discovery = discovery;
    }
    const routing = await awaitWithSignal(this.discovery, signal);
    signal.throwIfAborted();
    if (routing == null) return null;
    if (routing.kind === "workspace" && routing.workspace.chatgptAccountId !== tokenPrincipal(token)?.accountId) throw new Error("Workspace routing does not match the authenticated account");
    return { token, routing, signal };
  }
  invalidate(error = new DOMException("Authenticated workspace changed", "AbortError")) {
    if (!(error instanceof LoginChangedError) || error.loginStarted) { this.confirmedLogin?.abort(); this.confirmedLogin = null; }
    const previous = this.controller;
    this.controller = new AbortController();
    this.discovery = null;
    previous.abort(error);
  }
  handlePrincipalChange(previous, current) { if (previous != null && !samePrincipal(previous, current)) this.invalidate(); }
  beginAccountChange(id, method) {
    if (!ACCOUNT_CHANGE_METHODS.has(method)) return;
    const login = method === "account/login/start";
    const alreadyPending = this.hasPendingAccountChange;
    let resolve;
    const promise = new Promise(yes => { resolve = yes; });
    this.accountChanges.set(id, { done: { promise, resolve }, login });
    if (!alreadyPending) this.pendingChanged?.(true);
    this.invalidate(login ? new LoginChangedError(true) : undefined);
    this.clearAuthTokenCache();
  }
  finishAccountChange(id) {
    const change = this.accountChanges.get(id);
    if (change != null) {
      this.accountChanges.delete(id);
      this.invalidate(change.login ? new LoginChangedError() : undefined);
      change.done.resolve();
      if (!this.hasPendingAccountChange) this.pendingChanged?.(false);
      this.clearAuthTokenCache();
    }
  }
  reset() {
    this.invalidate();
    for (const change of this.accountChanges.values()) change.done.resolve();
    const hadPending = this.hasPendingAccountChange;
    this.accountChanges.clear();
    if (hadPending) this.pendingChanged?.(false);
  }
  async discover() {
    const [account, requirements] = await Promise.all([
      this.client.sendAppServerExtensionRequest("account/read", { refreshToken: false }),
      this.client.sendAppServerExtensionRequest("configRequirements/read", {}),
    ]);
    const parsedAccount = discoveryAccount.safeParse(account);
    const parsedRequirements = discoveryRequirements.safeParse(requirements);
    if (!parsedAccount.success || !parsedRequirements.success) throw new Error("Invalid workspace routing discovery response");
    if (parsedAccount.data.account?.type !== "chatgpt") return null;
    const routing = parsedAccount.data.workspaceRouting;
    if (routing != null) {
      return { kind: "workspace", workspace: routing };
    }
    throw new Error("Workspace routing is unavailable for this account and app-server version");
  }
}

// JSON-RPC stdio adapter for the same native app-server binary and wire methods.
// Credentials stay in this main-process owner; renderer APIs receive projections.
class NativeStdioTransport {
  pending = new Map();
  children = new Map();
  child = null;
  ready = null;
  closed = false;
  constructor({ executablePath, cwd, env = process.env, args = ["app-server"], clientInfo, capabilities = { explicitGatewayOauth: true, experimentalApi: true, requiredHumanApproval: true }, onNotification = () => {}, onConnectionState = () => {}, spawnProcess = spawn }) {
    Object.assign(this, { executablePath, cwd, env, args, clientInfo, capabilities, onNotification, onConnectionState, spawnProcess });
  }
  ensureReady() {
    if (this.closed) return Promise.reject(new Error("App server connection closed"));
    if (!this.ready) {
      const ready = this.open().catch(error => { if (this.ready === ready) this.ready = null; throw error; });
      this.ready = ready;
    }
    return this.ready;
  }
  async open() {
    if (!this.executablePath) throw new Error("Native app-server runtime is unavailable");
    const child = this.spawnProcess(this.executablePath, this.args, { cwd: this.cwd, env: this.env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    this.child = child;
    let finishChild;
    this.children.set(child, new Promise(resolve => { finishChild = resolve; }));
    this.onConnectionState("connecting");
    child.stderr.on("data", () => {});
    const lines = readline.createInterface({ input: child.stdout });
    const failed = error => {
      if (this.child !== child) return;
      this.child = null;
      this.ready = null;
      for (const [id, pending] of this.pending) {
        if (pending.child !== child) continue;
        clearTimeout(pending.timer); this.pending.delete(id); pending.reject(error ?? new Error("App server connection closed"));
      }
      this.onConnectionState("disconnected");
      lines.close();
      if (error != null && child.pid != null) child.kill("SIGTERM");
    };
    lines.on("line", line => {
      if (this.child !== child) return;
      let message;
      try { message = JSON.parse(line); } catch { return; }
      if (message.id != null && !message.method) {
        const pending = this.pending.get(String(message.id));
        if (pending?.child === child) { clearTimeout(pending.timer); this.pending.delete(String(message.id)); pending.resolve(message); }
      } else if (message.method && message.id == null) this.onNotification(message);
      else if (message.method && message.id != null) {
        child.stdin.write(JSON.stringify({ id: message.id, error: { code: -32601, message: "Method not available in this desktop authentication connection" } }) + "\n");
      }
    });
    // 49173 app-server-host.js StdioConnection.finishProcessExitIfReady:
    // exit can precede the final JSONL response and account notifications.
    let processExit = null;
    let stdoutFinished = false;
    const finishExit = () => {
      if (!processExit || !stdoutFinished) return;
      this.children.delete(child);
      finishChild();
      if (this.child !== child) return;
      this.lastExit = processExit;
      failed();
    };
    lines.once("close", () => { stdoutFinished = true; finishExit(); });
    lines.once("error", failed);
    child.once("error", error => {
      // A failed spawn has no pid and never emits exit.
      if (child.pid == null) {
        this.children.delete(child);
        finishChild();
      }
      failed(error);
    });
    child.once("exit", (code, signal) => {
      processExit = { code, signal };
      finishExit();
    });
    child.stdin.on("error", failed);
    try {
      const response = await this.sendInternalRequest({ id: `desktop-initialize:${randomUUID()}`, method: "initialize", params: { clientInfo: this.clientInfo, capabilities: this.capabilities } }, { timeoutMs: 30000 });
      if (response.error) throw new Error(response.error.message ?? "App server initialization failed");
      if (this.closed || this.child !== child) throw new Error("App server connection closed");
      child.stdin.write(JSON.stringify({ method: "initialized" }) + "\n");
      this.initializeResult = response.result;
      this.onConnectionState("connected");
    } catch (error) {
      failed(error);
      throw error;
    }
  }
  sendInternalRequest(request, { timeoutMs = 30000 } = {}) {
    if (this.closed || !this.child) return Promise.reject(new Error("App server connection closed"));
    const id = String(request.id);
    if (this.pending.has(id)) return Promise.reject(new Error("Duplicate app-server request ID"));
    const child = this.child;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { if (this.pending.get(id)?.child === child) this.pending.delete(id); reject(new Error(`App server request timed out: ${request.method}`)); }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, child });
      child.stdin.write(JSON.stringify(request) + "\n", error => {
        if (error) { clearTimeout(timer); if (this.pending.get(id)?.child === child) this.pending.delete(id); reject(error); }
      });
    });
  }
  async dispose() {
    this.closed = true;
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(new Error("App server connection closed")); }
    this.pending.clear();
    await Promise.all([...this.children].map(async ([child, exited]) => {
      if (child.pid == null || child.exitCode != null || child.signalCode != null) return exited;
      child.stdin.end();
      let timer;
      const timeout = setTimeout(() => { child.kill("SIGTERM"); timer = setTimeout(() => child.kill("SIGKILL"), 1000); }, 5000);
      try { await exited; } finally { clearTimeout(timeout); clearTimeout(timer); }
    }));
  }
}

module.exports = { AppServerAuthOwner, AppServerConnectionRegistry, NativeStdioTransport, BackendAuthOwner, LoginChangedError, awaitWithSignal, tokenPayload, tokenExpiresAtMs, tokenPrincipal, freshTokenExpiry, samePrincipal };
