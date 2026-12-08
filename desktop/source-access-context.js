"use strict";

const { createHash } = require("node:crypto");
const { tokenPrincipal } = require("./source-app-server-auth");
const { sameReadIdentity } = require("./source-access-inputs");

// Native 404 tD: the actual stdio local execution host has no websocket URL.
function localExecutionHostKey(hostConfig, websocketUrl = hostConfig.websocket_url ?? null) {
  if (hostConfig.kind !== "local") throw new Error("Local access-input context requires the captured local host");
  return `${hostConfig.id}:${createHash("sha256").update(JSON.stringify([hostConfig.kind, hostConfig.id, websocketUrl])).digest("hex")}`;
}
function identityKey(identity) {
  const parts = identity.kind === "chatgpt" ? [identity.kind, identity.accountId, identity.userId] : [identity.kind, identity.authMode];
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

// Native 404 tL / 916 eMp captureContext. This port exposes only the context
// reader consumed by accessInputs; unread thread persistence has its own owner.
class LocalAccessContext {
  generation = 0;
  disposed = false;
  identity = null;
  identityRefresh = undefined;
  loggingOutIdentityKey = null;
  constructor(registry, localConnection) {
    this.registry = registry;
    this.localConnection = localConnection;
    this.disposeIdentity = this.subscribeIdentity(event => this.handleIdentityEvent(event));
    this.disposeHost = registry.subscribe(({ hostId, type, connection }) => {
      if (hostId === localConnection.hostId && (type === "removed" || connection !== localConnection)) this.retire();
    });
  }
  getHostKey(hostId) {
    const connection = this.registry.getMaybeConnection(hostId);
    return hostId === this.localConnection.hostId && connection?.hostConfig.kind === "local" ? localExecutionHostKey(connection.hostConfig) : null;
  }
  subscribeIdentity(callback) {
    const connection = this.localConnection;
    const disposers = [
      connection.registerInternalAuthenticatedPrincipalChangeHandler(({ current }) => callback(current == null ? { type: "refresh" } : { type: "identity", identity: { kind: "chatgpt", ...current } })),
      connection.registerInternalNotificationHandler(event => { if (event.method === "account/updated") callback(event.params?.authMode === null ? { type: "logout" } : { type: "refresh" }); }, { methods: ["account/updated"] }),
    ];
    return () => { for (const dispose of disposers) dispose(); };
  }
  async readIdentity() {
    const connection = this.localConnection;
    if (this.registry.getMaybeConnection(connection.hostId) !== connection) return null;
    let changed = false;
    const dispose = this.subscribeIdentity(() => { changed = true; });
    try {
      await connection.ensureReady();
      const status = await connection.requestAuthStatus(false, true);
      if (changed || status == null || this.registry.getMaybeConnection(connection.hostId) !== connection) return null;
      if (status.authMethod === "chatgpt" || status.authMethod === "chatgptAuthTokens") {
        const principal = tokenPrincipal(status.authToken);
        return principal == null ? null : { kind: "chatgpt", accountId: principal.accountId, userId: principal.userId };
      }
      if (status.authMethod == null && status.requiresOpenaiAuth !== false) return null;
      return { kind: "execution-storage", authMode: status.authMethod ?? "none" };
    } finally { dispose(); }
  }
  handleIdentityEvent(event) {
    if (event.type === "logout") {
      if (this.identity != null) this.loggingOutIdentityKey = identityKey(this.identity);
      this.retire();
      return;
    }
    if (event.type === "identity") {
      this.generation += 1;
      this.loggingOutIdentityKey = null;
      this.acceptIdentity(event.identity);
      return;
    }
    const generation = ++this.generation;
    const refresh = Promise.resolve().then(() => generation !== this.generation || this.disposed ? null : this.readIdentity()).then(identity => {
      if (!this.disposed && generation === this.generation) {
        if (identity == null) this.retire();
        else {
          const initiallyLoaded = this.identity == null;
          this.loggingOutIdentityKey = null;
          this.acceptIdentity(identity);
          if (initiallyLoaded) return this.generation;
        }
      }
    }, () => { if (!this.disposed && generation === this.generation) this.retire(); }).finally(() => { if (this.identityRefresh === refresh) this.identityRefresh = undefined; });
    this.identityRefresh = refresh;
  }
  acceptIdentity(identity) { if (this.identity == null || !sameReadIdentity(this.identity, identity)) { this.identity = identity; this.retire(); } }
  retire() { this.generation += 1; }
  async captureContext(hostId) {
    let generation = this.generation;
    const hostKey = this.getHostKey(hostId);
    if (this.disposed || hostKey == null) return null;
    while (this.identityRefresh != null) {
      const refreshed = await this.identityRefresh;
      if (refreshed === generation + 1) generation = refreshed;
    }
    if (this.disposed || generation !== this.generation) return null;
    let identity;
    try { identity = await this.readIdentity(); } catch { return null; }
    if (identity == null) return null;
    const isCurrent = () => !this.disposed && generation === this.generation && identityKey(identity) !== this.loggingOutIdentityKey && this.getHostKey(hostId) === hostKey;
    return isCurrent() ? { context: { identity, executionHostKey: hostKey }, isCurrent } : null;
  }
  async getContext(hostId) { const captured = await this.captureContext(hostId); return captured?.isCurrent() ? captured.context : null; }
  dispose() { if (!this.disposed) { this.disposed = true; this.disposeIdentity(); this.disposeHost(); this.retire(); } }
}

module.exports = { LocalAccessContext, localExecutionHostKey, identityKey };
