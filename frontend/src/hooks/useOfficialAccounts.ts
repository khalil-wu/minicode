import { useEffect, useSyncExternalStore } from "react";
import { focusDesktopWindow } from "../desktop/runtime";
import { pushToast } from "../overlays/ToastContainer";
import { apiBase, runtimeToken } from "../protocol/api";
import { openAuthWebLink } from "../lib/open-preferred-target";
import {
  officialAccountsChangedEvent, notifyOfficialAccountsChanged, requestOfficialAccounts,
  type OfficialAgentAccounts, type OfficialAgentConnection, type OfficialAgentModel, type OfficialAgentProvider,
} from "../protocol/official-agents";

export { notifyOfficialAccountsChanged } from "../protocol/official-agents";
export type OfficialAccountLoginIntent = { id: number; provider: string; connectionId?: string; baselineOpId?: string; busy: boolean; error?: string };
type Snapshot = {
  connections: OfficialAgentConnection[];
  providers: OfficialAgentProvider[];
  modelsByConnection: Record<string, OfficialAgentModel[]>;
  loading: boolean;
  error: string;
  loginIntent: OfficialAccountLoginIntent | null;
  busyConnectionIds: string[];
};
const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error);
const ownerKey = () => JSON.stringify([apiBase(), runtimeToken()]);
const connectionsSignature = (connections: OfficialAgentConnection[]) => JSON.stringify(connections.map(connection => ({
  id: connection.id,
  provider: connection.provider,
  name: connection.name,
  enabled: connection.enabled,
  can_run: connection.can_run,
  state: connection.state,
  authStatus: connection.auth.status,
  plan: connection.auth.plan ?? null,
  quota: connection.quota ?? null,
  operationStatus: connection.operation?.status ?? null,
  models: (connection.models ?? []).map(model => [model.id, model.name, model.reasoning_efforts ?? [], model.default_reasoning_effort ?? null]),
})));
const pollDelay = 1500;
const stores = new Map<string, OfficialAccountsStore>();

/** One cache, read owner and poll loop for the rail, account page and composer. */
class OfficialAccountsStore {
  private snapshot: Snapshot = { connections: [], providers: [], modelsByConnection: {}, loading: false, error: "", loginIntent: null, busyConnectionIds: [] };
  private listeners = new Set<() => void>();
  private activeConsumers = 0;
  private loaded = false;
  private reads = new Map<string, { controller: AbortController; promise: Promise<void>; version: number }>();
  private readVersion = 0;
  private refreshQueued = false;
  private pendingFullRefresh = false;
  private poll?: ReturnType<typeof setTimeout>;
  private writes = new Map<string, { controller: AbortController; promise: Promise<OfficialAgentConnection | undefined> }>();
  private intentId = 0;
  private openedAuthorization = new Set<string>();
  private openedOperations = new Set<string>();
  private handledLoginResults = new Set<string>();
  private dispatchingChange = false;

  constructor(private readonly owner: string, private readonly base: string) {}
  getSnapshot = () => this.snapshot;
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  private publish(patch: Partial<Snapshot>) {
    this.snapshot = { ...this.snapshot, ...patch };
    this.listeners.forEach(listener => listener());
  }
  private currentOwner = () => this.activeConsumers > 0 && ownerKey() === this.owner;
  private onChanged = () => {
    if (this.dispatchingChange || !this.currentOwner()) return;
    // A connection change invalidates both startup discovery and single-account
    // reads. Reusing either response can restore a removed account or stale IDs.
    this.abortRead();
    if (this.refreshQueued) return;
    this.refreshQueued = true;
    queueMicrotask(() => {
      this.refreshQueued = false;
      // refresh checks ownership again and waits for pending account writes.
      void this.refresh();
    });
  };
  activate = () => {
    this.activeConsumers += 1;
    if (this.activeConsumers === 1) {
      window.addEventListener(officialAccountsChangedEvent, this.onChanged);
      void this.refresh();
    }
    return () => {
      this.activeConsumers -= 1;
      if (this.activeConsumers > 0) return;
      window.removeEventListener(officialAccountsChangedEvent, this.onChanged);
      this.stopPoll();
      this.pendingFullRefresh = false;
      this.abortRead();
      for (const write of this.writes.values()) write.controller.abort();
      this.writes.clear();
      this.publish({ loading: false, busyConnectionIds: [], loginIntent: this.snapshot.loginIntent ? { ...this.snapshot.loginIntent, busy: false } : null });
    };
  };
  private abortRead() {
    this.readVersion += 1;
    for (const read of this.reads.values()) read.controller.abort();
    this.reads.clear();
  }
  private stopPoll() { if (this.poll !== undefined) clearTimeout(this.poll); this.poll = undefined; }
  private schedulePoll() {
    this.stopPoll();
    if (!this.currentOwner() || !this.snapshot.connections.some(connection => connection.operation?.status === "pending")) return;
    this.poll = setTimeout(() => { this.poll = undefined; void this.refresh(); }, pollDelay);
  }
  private changed() {
    this.dispatchingChange = true;
    try { notifyOfficialAccountsChanged(); } finally { this.dispatchingChange = false; }
  }
  private handleLoginStateTransition(connections: OfficialAgentConnection[]) {
    const intent = this.snapshot.loginIntent;
    if (!intent?.connectionId) return;
    const tracked = connections.find(row => row.id === intent.connectionId);
    const op = tracked?.operation;
    if (!op || op.type !== "login") return;
    if (op.status !== "completed" && op.status !== "error") return;
    const opKey = `${tracked.id}:${op.id}`;
    const isFresh = !intent.baselineOpId || op.id !== intent.baselineOpId || this.openedOperations.has(opKey);
    if (!isFresh || this.handledLoginResults.has(opKey)) return;
    this.handledLoginResults.add(opKey);
    if (this.openedOperations.has(opKey)) {
      this.openedOperations.delete(opKey);
      void focusDesktopWindow();
    }
    if (op.status === "completed") {
      pushToast(`${tracked.name} 登录成功`, "success", 3500);
    } else if (op.message) {
      pushToast(op.message, "error", 5000);
    }
    this.publish({ loginIntent: null });
  }
  private updateConnections(connections: OfficialAgentConnection[], notify = false) {
    const modelsByConnection = Object.fromEntries(connections.map(connection => [connection.id, connection.models ?? []]));
    this.publish({ connections, modelsByConnection });
    this.handleLoginStateTransition(connections);
    void this.openLoginAuthorization();
    if (notify) this.changed();
    this.schedulePoll();
  }
  private updateConnection(connection: OfficialAgentConnection) {
    const rows = this.snapshot.connections;
    this.updateConnections(rows.some(row => row.id === connection.id)
      ? rows.map(row => row.id === connection.id ? connection : row) : [...rows, connection], true);
  }
  refresh = (connectionId?: string): Promise<void> => {
    if (!this.currentOwner()) return Promise.resolve();
    const scope = connectionId ?? "*";
    const existingScopeRead = this.reads.get(scope);
    if (existingScopeRead) return existingScopeRead.promise;
    if (scope !== "*" && this.reads.has("*")) return this.reads.get("*")!.promise;
    if (connectionId) {
      if (this.writes.has(connectionId)) {
        this.schedulePoll();
        return Promise.resolve();
      }
    } else if (this.writes.size > 0) {
      this.pendingFullRefresh = true;
      this.schedulePoll();
      return Promise.resolve();
    }
    const controller = new AbortController(), version = ++this.readVersion;
    this.publish({ loading: !this.loaded, error: "" });
    const promise = (async () => {
      try {
        if (connectionId) {
          const result = await requestOfficialAccounts<{ connection: OfficialAgentConnection }>(`/${encodeURIComponent(connectionId)}`, { signal: controller.signal }, this.base);
          if (controller.signal.aborted || !this.currentOwner() || this.reads.get(scope)?.version !== version) return;
          this.updateConnection(result.connection);
        } else {
          const result = await requestOfficialAccounts<OfficialAgentAccounts>("", { signal: controller.signal }, this.base);
          if (controller.signal.aborted || !this.currentOwner() || this.reads.get(scope)?.version !== version) return;
          const nextConnections = result.connections ?? [];
          const changed = connectionsSignature(this.snapshot.connections) !== connectionsSignature(nextConnections);
          this.publish({ providers: result.providers ?? [] });
          this.updateConnections(nextConnections, changed);
        }
        this.loaded = true;
      } catch (error) {
        if (!controller.signal.aborted && this.reads.get(scope)?.version === version && this.currentOwner()) this.publish({ error: messageOf(error) });
      } finally {
        if (this.reads.get(scope)?.controller === controller) {
          this.reads.delete(scope);
          if (this.reads.size === 0) this.publish({ loading: false });
          this.schedulePoll();
        }
      }
    })();
    this.reads.set(scope, { controller, version, promise });
    return promise;
  };
  private intentPatch(id: number, patch: Partial<OfficialAccountLoginIntent>) {
    if (this.snapshot.loginIntent?.id === id) this.publish({ loginIntent: { ...this.snapshot.loginIntent, ...patch } });
  }
  private async openLoginAuthorization(force = false) {
    const intent = this.snapshot.loginIntent;
    if (!intent?.connectionId || !this.currentOwner()) return false;
    const connection = this.snapshot.connections.find(row => row.id === intent.connectionId), operation = connection?.operation;
    if (!operation || operation.type !== "login" || operation.status !== "pending" || !operation.authorization_url || operation.requires_consent) return false;
    const key = JSON.stringify([connection!.id, operation.id, operation.authorization_url]);
    if (!force && this.openedAuthorization.has(key)) return true;
    this.openedAuthorization.add(key);
    const url = operation.authorization_url;
    try {
      const opened = await openAuthWebLink(url);
      if (!this.currentOwner() || this.snapshot.loginIntent?.id !== intent.id || this.snapshot.connections.find(row => row.id === intent.connectionId)?.operation?.id !== operation.id) return false;
      if (opened) this.openedOperations.add(`${connection!.id}:${operation.id}`);
      else this.intentPatch(intent.id, { error: "无法打开登录页面，请重试。" });
      return opened;
    } catch (error) {
      if (this.currentOwner()) this.intentPatch(intent.id, { error: messageOf(error) });
      return false;
    }
  }
  private mutate = (key: string, path: string, body?: unknown, method = "POST", intentId?: number): Promise<OfficialAgentConnection | undefined> => {
    const pending = this.writes.get(key);
    if (pending) return pending.promise;
    if (!this.currentOwner()) return Promise.resolve(undefined);
    this.abortRead(); this.stopPoll();
    const controller = new AbortController();
    const promise = (async () => {
      try {
        const result = await requestOfficialAccounts<{ connection?: OfficialAgentConnection }>(path, {
          method, signal: controller.signal, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }, this.base);
        if (controller.signal.aborted || !this.currentOwner() || this.writes.get(key)?.controller !== controller) return undefined;
        if (intentId !== undefined && result.connection) {
          this.intentPatch(intentId, { connectionId: result.connection.id, error: undefined });
        }
        if (result.connection) this.updateConnection(result.connection);
        if (intentId !== undefined && result.connection) {
          void this.openLoginAuthorization();
        }
        return result.connection;
      } catch (error) {
        if (!controller.signal.aborted && this.currentOwner() && this.writes.get(key)?.controller === controller) {
          this.publish({ error: messageOf(error) });
          if (intentId !== undefined) this.intentPatch(intentId, { error: messageOf(error) });
        }
        return undefined;
      } finally {
        if (this.writes.get(key)?.controller === controller) {
          this.writes.delete(key);
          this.publish({ busyConnectionIds: [...this.writes.keys()] });
          if (intentId !== undefined) this.intentPatch(intentId, { busy: false });
          if (this.writes.size === 0 && this.pendingFullRefresh) {
            this.pendingFullRefresh = false;
            void this.refresh();
          } else {
            this.schedulePoll();
          }
        }
      }
    })();
    this.writes.set(key, { controller, promise });
    this.publish({ busyConnectionIds: [...this.writes.keys()] });
    return promise;
  };
  login = (provider: string) => {
    const existing = this.snapshot.loginIntent;
    const pending = this.writes.get(`connect:${provider}`);
    if (existing?.provider === provider && pending) return pending.promise;
    const connection = this.snapshot.connections.find(row => row.provider === provider && row.operation?.type === "login" && row.operation.status === "pending");
    const existingConn = connection ?? this.snapshot.connections.find(row => row.provider === provider);
    const id = ++this.intentId;
    this.publish({
      loginIntent: {
        id,
        provider,
        connectionId: connection?.id,
        baselineOpId: existingConn?.operation?.status === "pending" ? undefined : existingConn?.operation?.id,
        busy: !connection,
      },
      error: "",
    });
    if (connection) { void this.openLoginAuthorization(); this.schedulePoll(); return Promise.resolve(connection); }
    return this.mutate(`connect:${provider}`, "/connect", { provider }, "POST", id);
  };
  loginConnection = (connectionId: string) => {
    const pending = this.writes.get(connectionId);
    if (pending) return pending.promise;
    const connection = this.snapshot.connections.find(row => row.id === connectionId);
    const id = ++this.intentId;
    if (connection) {
      this.publish({
        loginIntent: {
          id,
          provider: connection.provider,
          connectionId,
          baselineOpId: connection.operation?.status === "pending" ? undefined : connection.operation?.id,
          busy: true,
        },
        error: "",
      });
    }
    return this.mutate(connectionId, `/${encodeURIComponent(connectionId)}/login`, undefined, "POST", id);
  };
  addAccount = async (provider: string): Promise<OfficialAgentConnection | undefined> => {
    const created = await this.mutate(`add:${provider}`, "", { provider }, "POST");
    if (!created || !this.currentOwner()) return created;
    const meta = this.snapshot.providers.find(row => row.id === provider);
    if (meta?.login_mode === "browser") {
      return await this.loginConnection(created.id) ?? created;
    }
    if (provider !== "acp") {
      return await this.verify(created.id) ?? created;
    }
    return created;
  };
  startLogin = this.login;
  installRuntime = (connectionId: string) => {
    this.publish({ error: "" });
    return this.mutate(connectionId, `/${encodeURIComponent(connectionId)}/install`, undefined, "POST");
  };
  installProviderRuntime = (provider: string) => {
    this.publish({ error: "" });
    return this.mutate(`install:${provider}`, `/providers/${encodeURIComponent(provider)}/install`, undefined, "POST");
  };
  uninstallRuntime = (connectionId: string) => {
    this.publish({ error: "" });
    return this.mutate(connectionId, `/${encodeURIComponent(connectionId)}/uninstall`, undefined, "POST");
  };
  saveEnvSecrets = (connectionId: string, env: Record<string, string>) => {
    this.publish({ error: "" });
    return this.mutate(connectionId, `/${encodeURIComponent(connectionId)}/env`, { env }, "POST");
  };
  saveProviderEnvSecrets = async (provider: string, env: Record<string, string>): Promise<OfficialAgentConnection | undefined> => {
    const existing = this.snapshot.connections.find(row => row.provider === provider);
    if (existing) {
      return await this.saveEnvSecrets(existing.id, env);
    }
    this.publish({ error: "" });
    const created = await this.mutate(`add:${provider}`, "", { provider }, "POST");
    if (!created || !this.currentOwner()) return created;
    return await this.saveEnvSecrets(created.id, env) ?? created;
  };
  verify = (connectionId: string) => {
    this.publish({ error: "" });
    return this.mutate(connectionId, `/${encodeURIComponent(connectionId)}/refresh`, undefined, "POST",
      this.snapshot.loginIntent?.connectionId === connectionId ? this.snapshot.loginIntent.id : undefined);
  };
  refreshQuota = (connectionId: string) => {
    this.publish({ error: "" });
    return this.mutate(`quota:${connectionId}`, `/${encodeURIComponent(connectionId)}/quota/refresh`, undefined, "POST");
  };
  refreshAllQuotas = async (): Promise<void> => {
    if (!this.currentOwner() || this.writes.has("quotas:all")) return;
    const controller = new AbortController();
    const promise = (async () => {
      try {
        const result = await requestOfficialAccounts<OfficialAgentAccounts>("/quotas/refresh", { method: "POST", signal: controller.signal }, this.base);
        if (controller.signal.aborted || !this.currentOwner()) return undefined;
        const nextConnections = result.connections ?? [];
        const changed = connectionsSignature(this.snapshot.connections) !== connectionsSignature(nextConnections);
        if (Array.isArray(result.providers) && result.providers.length > 0) {
          this.publish({ providers: result.providers });
        }
        this.updateConnections(nextConnections, changed);
        return nextConnections[0];
      } catch (error) {
        if (!controller.signal.aborted && this.currentOwner()) this.publish({ error: messageOf(error) });
        return undefined;
      } finally {
        if (this.writes.get("quotas:all")?.controller === controller) {
          this.writes.delete("quotas:all");
          this.publish({ busyConnectionIds: [...this.writes.keys()] });
          if (this.writes.size === 0 && this.pendingFullRefresh) {
            this.pendingFullRefresh = false;
            void this.refresh();
          } else {
            this.schedulePoll();
          }
        }
      }
    })();
    this.writes.set("quotas:all", { controller, promise });
    this.publish({ busyConnectionIds: [...this.writes.keys()] });
    await promise;
  };
  logout = (connectionId: string) => this.mutate(connectionId, `/${encodeURIComponent(connectionId)}/logout`);
  remove = async (connectionId: string): Promise<boolean> => {
    if (this.writes.has(connectionId) || !this.currentOwner()) return false;
    this.abortRead();
    this.stopPoll();
    this.publish({ error: "" });
    const controller = new AbortController();
    let deleted = false;
    const promise = (async () => {
      try {
        await requestOfficialAccounts<unknown>(`/${encodeURIComponent(connectionId)}`, {
          method: "DELETE",
          signal: controller.signal,
        }, this.base);
        if (controller.signal.aborted || !this.currentOwner() || this.writes.get(connectionId)?.controller !== controller) {
          return undefined;
        }
        deleted = true;
        return undefined;
      } catch (error) {
        if (!controller.signal.aborted && this.currentOwner() && this.writes.get(connectionId)?.controller === controller) {
          this.publish({ error: messageOf(error) });
        }
        return undefined;
      } finally {
        if (this.writes.get(connectionId)?.controller === controller) {
          this.writes.delete(connectionId);
          this.publish({ busyConnectionIds: [...this.writes.keys()] });
          if (this.writes.size === 0 && this.pendingFullRefresh) {
            this.pendingFullRefresh = false;
            void this.refresh();
          } else {
            this.schedulePoll();
          }
        }
      }
    })();
    this.writes.set(connectionId, { controller, promise });
    this.publish({ busyConnectionIds: [...this.writes.keys()] });
    await promise;
    if (!deleted || !this.currentOwner()) return false;
    this.updateConnections(this.snapshot.connections.filter(row => row.id !== connectionId), true);
    if (this.snapshot.loginIntent?.connectionId === connectionId) this.dismissLogin();
    return true;
  };
  loginWithMethod = (connectionId: string, methodId: string) => {
    const pending = this.writes.get(connectionId);
    if (pending) return pending.promise;
    const connection = this.snapshot.connections.find(row => row.id === connectionId);
    if (!connection?.auth.methods?.some(method => method.id === methodId && method.type === "agent")) return Promise.resolve(undefined);
    const id = this.snapshot.loginIntent?.connectionId === connectionId ? this.snapshot.loginIntent.id : ++this.intentId;
    this.publish({
      loginIntent: {
        id,
        provider: connection.provider,
        connectionId,
        baselineOpId: connection.operation?.status === "pending" ? undefined : connection.operation?.id,
        busy: true,
      },
    });
    return this.mutate(connectionId, `/${encodeURIComponent(connectionId)}/login`, { method_id: methodId }, "POST", id);
  };
  submitCode = (connectionId: string, operationId: string, code: string) => {
    const connection = this.snapshot.connections.find(row => row.id === connectionId);
    if (connection?.operation?.id !== operationId || !connection.operation.requires_code || connection.operation.status !== "pending" || !code.trim()) return Promise.resolve(undefined);
    return this.mutate(connectionId, `/${encodeURIComponent(connectionId)}/login/${encodeURIComponent(operationId)}/submit`, { code: code.trim() }, "POST", this.snapshot.loginIntent?.id);
  };
  respondLogin = async (connectionId: string, operationId: string, interactionId: string, action: "accept" | "decline") => {
    const connection = this.snapshot.connections.find(row => row.id === connectionId), operation = connection?.operation;
    if (this.writes.has(connectionId) || operation?.id !== operationId || operation.status !== "pending" || !operation.requires_consent || operation.interaction_id !== interactionId) return;
    if (action === "decline" && operation.authorization_url) {
      this.openedAuthorization.add(JSON.stringify([connectionId, operationId, operation.authorization_url]));
    }
    if (action === "accept") {
      if (!operation.authorization_url) return;
      const opened = await openAuthWebLink(operation.authorization_url);
      const latest = this.snapshot.connections.find(row => row.id === connectionId)?.operation;
      if (!opened || !this.currentOwner() || latest?.id !== operationId || latest.interaction_id !== interactionId || latest.status !== "pending") return;
      this.openedAuthorization.add(JSON.stringify([connectionId, operationId, operation.authorization_url]));
      this.openedOperations.add(`${connectionId}:${operationId}`);
    }
    return this.mutate(connectionId, `/${encodeURIComponent(connectionId)}/login/${encodeURIComponent(operationId)}/respond`, { interaction_id: interactionId, action }, "POST", this.snapshot.loginIntent?.id);
  };
  cancelLogin = async (connectionId: string, operationId: string) => {
    const operation = this.snapshot.connections.find(row => row.id === connectionId)?.operation;
    if (operation?.id !== operationId || operation.status !== "pending" || operation.type !== "login") return;
    const pending = this.writes.get(connectionId);
    if (pending) { pending.controller.abort(); this.writes.delete(connectionId); }
    return this.mutate(connectionId, `/${encodeURIComponent(connectionId)}/login/${encodeURIComponent(operationId)}/cancel`, undefined, "POST", this.snapshot.loginIntent?.id);
  };
  dismissLogin = () => { this.publish({ loginIntent: null }); };
  retryOpenLogin = () => this.openLoginAuthorization(true);
}

export function useOfficialAccounts(active: boolean) {
  const owner = ownerKey();
  let store = stores.get(owner);
  if (!store) { store = new OfficialAccountsStore(owner, apiBase()); stores.set(owner, store); }
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  useEffect(() => { if (active) return store.activate(); }, [active, store]);
  return {
    ...snapshot, getLatestError: () => store.getSnapshot().error,
    refresh: store.refresh, login: store.login, loginConnection: store.loginConnection, addAccount: store.addAccount,
    installRuntime: store.installRuntime, installProviderRuntime: store.installProviderRuntime,
    uninstallRuntime: store.uninstallRuntime, saveEnvSecrets: store.saveEnvSecrets, saveProviderEnvSecrets: store.saveProviderEnvSecrets,
    startLogin: store.startLogin, verify: store.verify, refreshQuota: store.refreshQuota, refreshAllQuotas: store.refreshAllQuotas,
    logout: store.logout, remove: store.remove,
    loginWithMethod: store.loginWithMethod, submitCode: store.submitCode,
    respondLogin: store.respondLogin, cancelLogin: store.cancelLogin, dismissLogin: store.dismissLogin, retryOpenLogin: store.retryOpenLogin,
  };
}
