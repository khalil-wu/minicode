"use strict";

const {
  RemoteHosts,
  isSshAuthenticationError,
  isRemoteLoginRequiredError,
  validateRemoteProjectPath,
} = require("./remote-host");
const { releaseEditorWindow } = require("./window-lifecycle");

const RECONNECT_INITIAL_DELAY_MS = 1_000;
const RECONNECT_MAX_DELAY_MS = 30_000;
const RECONNECT_MAX_ATTEMPTS = 10;

const NATIVE_CHANNELS = new Set([
  "minicode:workspace:trust", "minicode:workspace:directoryEntries", "minicode:openPreferredPath", "minicode:openPath", "minicode:revealPath",
  "minicode:attachments:importRemoteFile", "minicode:attachments:countFolderFiles",
  "minicode:fs:listTree", "minicode:fs:readFile", "minicode:fs:searchFiles", "minicode:fs:deletePath",
  "minicode:pty:spawn", "minicode:pty:write", "minicode:pty:resize", "minicode:pty:kill", "minicode:pty:restart",
  "minicode:pty:killConversation", "minicode:pty:list", "minicode:pty:snapshot", "minicode:pty:clear", "minicode:pty:ackExit",
  "minicode:env:detect",
]);

class RemoteDesktop {
  constructor({ userData, bridgeEndpoint, windowManager, browserBridge, log, spawnTransport,
    reconnectInitialDelayMs = RECONNECT_INITIAL_DELAY_MS, reconnectMaxDelayMs = RECONNECT_MAX_DELAY_MS,
    maxReconnectAttempts = RECONNECT_MAX_ATTEMPTS }) {
    this.windows = windowManager;
    this.bridge = browserBridge;
    this.log = log ?? (() => {});
    this.hosts = new RemoteHosts(userData, { bridgeEndpoint, spawnTransport, log });
    this.windowReleases = new WeakMap();
    this.reconnectInitialDelayMs = reconnectInitialDelayMs;
    this.reconnectMaxDelayMs = reconnectMaxDelayMs;
    this.maxReconnectAttempts = maxReconnectAttempts;
    this.reconnectStates = new Map();
    this.manualDisconnects = new Set();
    this.sshAuthPausedIds = new Set();
    this.sshAuthPausedErrors = new Map();
    this.connectionFailures = new Map();
    this.authRequiredStates = new Map();
    this.busyOperations = new Map();
    this.systemSuspended = false;
    this.closingAll = false;
  }

  markConnectionFailure(id, error) {
    const message = error instanceof Error ? error.message : String(error || "Connection failed");
    const code = error?.code || "ERR_REMOTE_CONNECTION_FAILED";
    const updateRequired = code === "ERR_REMOTE_APP_SERVER_UPDATE_REQUIRED";
    const authRequired = code === "ERR_REMOTE_LOGIN_REQUIRED" || isRemoteLoginRequiredError(error);
    this.connectionFailures.set(id, {
      code,
      message,
      updateRequired,
      ...(updateRequired && error?.details ? { upgradeGuidance: error.details } : {}),
      authRequired,
      failedAt: Date.now(),
    });
    if (authRequired) {
      this.authRequiredStates.set(id, {
        status: "login_required",
        message,
      });
    }
  }

  clearConnectionFailure(id) {
    this.connectionFailures.delete(id);
  }

  beginBusy(id, operation) {
    const existing = this.busyOperations.get(id);
    if (existing) {
      const error = new Error(`Connection is busy (${existing.operation})`);
      error.code = "ERR_REMOTE_CONNECTION_BUSY";
      throw error;
    }
    const token = { operation, startedAt: Date.now() };
    this.busyOperations.set(id, token);
    this.broadcast();
    return () => {
      if (this.busyOperations.get(id) === token) {
        this.busyOperations.delete(id);
      }
    };
  }

  markSshAuthPaused(id, error) {
    this.sshAuthPausedIds.add(id);
    const message = error instanceof Error ? error.message : String(error || "").trim();
    this.sshAuthPausedErrors.set(id, message || "SSH authentication failed");
  }

  clearSshAuthPaused(id) {
    this.sshAuthPausedIds.delete(id);
    this.sshAuthPausedErrors.delete(id);
  }

  decorateConnections(list) {
    return list.map(item => {
      const busyOp = this.busyOperations.get(item.id);
      const failure = this.connectionFailures.get(item.id);
      const host = this.hosts.hosts.get(item.id);
      const authState = this.authRequiredStates.get(item.id)
        || (host?.authState === "login_required" ? { status: "login_required", message: host.authMessage } : null);
      const sshPaused = this.sshAuthPausedIds.has(item.id) && item.status === "disconnected";
      const hasFailure = Boolean(failure && item.status === "disconnected");
      const hasAuthRequired = Boolean(authState && authState.status === "login_required");
      const hasBusy = Boolean(busyOp);
      if (!sshPaused && !hasFailure && !hasAuthRequired && !hasBusy) {
        return item;
      }
      const next = { ...item };
      if (hasBusy) {
        next.busy = true;
        next.busyOperation = busyOp.operation;
      }
      if (sshPaused) {
        next.status = "disconnected";
        next.disconnectReason = "ssh_authentication_paused";
        next.authPaused = true;
        next.error = this.sshAuthPausedErrors.get(item.id) || "SSH authentication failed";
      } else if (hasFailure) {
        next.connectionFailed = true;
        next.disconnectReason = failure.updateRequired
          ? "update_required"
          : (failure.authRequired ? "login_required" : "connection_failed");
        next.error = failure.message;
        if (failure.updateRequired) {
          next.updateRequired = true;
          if (failure.upgradeGuidance) next.upgradeGuidance = failure.upgradeGuidance;
        }
      }
      if (hasAuthRequired) {
        next.authRequired = true;
        next.authStatus = "login_required";
        if (authState.message) next.authMessage = authState.message;
      }
      return next;
    });
  }

  broadcast() {
    const connections = this.decorateConnections(this.hosts.list());
    for (const window of this.windows.getMainWindows()) window.webContents.send("minicode:connections:changed", connections);
  }

  clearReconnect(id) {
    const state = this.reconnectStates.get(id);
    if (state?.timer) clearTimeout(state.timer);
    this.reconnectStates.delete(id);
  }

  isReconnectBlocked(id) {
    if (this.closingAll || this.manualDisconnects.has(id) || this.sshAuthPausedIds.has(id)) return true;
    const failure = this.connectionFailures.get(id);
    if (failure?.updateRequired || failure?.authRequired) return true;
    if (this.authRequiredStates.get(id)?.status === "login_required") return true;
    return false;
  }

  scheduleReconnect(id, { immediate = false } = {}) {
    if (this.isReconnectBlocked(id)) {
      this.clearReconnect(id);
      return false;
    }
    if (!this.hosts.catalog.some(item => item.id === id)) return false;
    const current = this.hosts.hosts.get(id);
    if (current && !current.closed && (current.status === "connecting" || current.status === "connected")) return false;
    const prev = this.reconnectStates.get(id) || { attempts: 0, timer: null };
    if (prev.timer) clearTimeout(prev.timer);
    if (!immediate && prev.attempts >= this.maxReconnectAttempts) {
      this.reconnectStates.delete(id);
      return false;
    }
    const attempts = immediate ? 0 : prev.attempts + 1;
    const delay = immediate
      ? 0
      : Math.min(this.reconnectInitialDelayMs * (2 ** Math.max(0, attempts - 1)), this.reconnectMaxDelayMs);
    const state = { attempts, timer: null };
    state.timer = setTimeout(() => {
      state.timer = null;
      if (this.systemSuspended || this.isReconnectBlocked(id)) {
        if (this.isReconnectBlocked(id)) this.clearReconnect(id);
        return;
      }
      void this.connectHost(id, { isReconnect: true }).catch((error) => {
        if (isSshAuthenticationError(error)) {
          this.markSshAuthPaused(id, error);
          this.clearReconnect(id);
          this.broadcast();
          return;
        }
        if (
          error?.code === "ERR_REMOTE_APP_SERVER_UPDATE_REQUIRED"
          || error?.code === "ERR_REMOTE_LOGIN_REQUIRED"
          || isRemoteLoginRequiredError(error)
        ) {
          this.markConnectionFailure(id, error);
          this.clearReconnect(id);
          this.broadcast();
          return;
        }
        this.log(`[desktop] remote reconnect ${id} attempt ${attempts} failed: ${error?.message || error}`);
        this.scheduleReconnect(id);
      });
    }, delay);
    state.timer.unref?.();
    this.reconnectStates.set(id, state);
    return true;
  }

  setSystemSuspended(suspended) {
    this.systemSuspended = Boolean(suspended);
    for (const host of this.hosts.hosts.values()) {
      host.setSystemSuspended?.(this.systemSuspended);
    }
    if (!this.systemSuspended) {
      this.onNetworkOnline();
      this.retrySshAuthenticationPausedConnections();
    }
  }

  onNetworkOnline() {
    if (this.closingAll || this.systemSuspended) return;
    for (const [id] of [...this.reconnectStates]) {
      if (this.isReconnectBlocked(id)) {
        this.clearReconnect(id);
        continue;
      }
      this.scheduleReconnect(id, { immediate: true });
    }
  }

  retrySshAuthenticationPausedConnections() {
    if (this.closingAll || this.systemSuspended) return;
    for (const id of [...this.sshAuthPausedIds]) {
      this.clearSshAuthPaused(id);
      this.scheduleReconnect(id, { immediate: true });
    }
  }

  isSshAuthenticationPaused(id) {
    return this.sshAuthPausedIds.has(id);
  }

  async refresh() {
    await this.hosts.refresh();
    for (const [id, host] of [...this.hosts.hosts]) {
      if (host.closed) continue;
      const connection = this.hosts.catalog.find(item => item.id === id);
      if (connection && ["kind", "alias", "sshHost", "sshPort", "identity", "distribution"]
        .every(field => host.connection[field] === connection[field])) {
        host.connection = connection;
        continue;
      }
      const reconnect = host.status === "connecting" || host.status === "connected";
      await this.closeHost(host);
      await this.hosts.refreshing;
      if (reconnect && this.hosts.catalog.some(item => item.id === id)) await this.connectHost(id);
    }
    return this.decorateConnections(this.hosts.list());
  }
  async list() { const connections = await this.refresh(); this.broadcast(); return connections; }
  discover(kind) { return this.hosts.discover(kind); }
  async save(connection) { return (await this.saveMany([connection]))[0] ?? null; }
  async saveMany(connections) {
    const entries = this.hosts.saveMany(connections);
    const ids = new Set(entries.map(entry => entry.id));
    const available = await this.refresh();
    this.broadcast();
    return available.filter(connection => ids.has(connection.id));
  }
  async remove(id) {
    if (this.windows.getMainWindows().some((window) => this.windows.getWindowRecord(window).remoteHostId === id)) {
      throw new Error("Close this connection's windows before removing it");
    }
    const endBusy = this.beginBusy(id, "remove");
    try {
      this.clearReconnect(id);
      this.clearSshAuthPaused(id);
      this.clearConnectionFailure(id);
      this.authRequiredStates.delete(id);
      this.manualDisconnects.delete(id);
      await this.hosts.remove(id);
    } finally {
      endBusy();
      this.broadcast();
    }
  }

  async connect(id) {
    await this.refresh();
    return this.connectHost(id);
  }

  async connectHost(id, { isReconnect = false } = {}) {
    const existingBusy = this.busyOperations.get(id);
    if (existingBusy && existingBusy.operation !== "connect") {
      const error = new Error(`Connection is busy (${existingBusy.operation})`);
      error.code = "ERR_REMOTE_CONNECTION_BUSY";
      throw error;
    }
    const releaseBusy = existingBusy ? () => {} : this.beginBusy(id, "connect");
    this.manualDisconnects.delete(id);
    this.clearSshAuthPaused(id);
    this.clearConnectionFailure(id);
    if (!isReconnect) {
      this.clearReconnect(id);
    } else {
      const existingReconnect = this.reconnectStates.get(id);
      if (existingReconnect?.timer) {
        clearTimeout(existingReconnect.timer);
        existingReconnect.timer = null;
      }
    }
    try {
      const connecting = this.hosts.connect(id);
      this.broadcast();
      const host = await connecting;
      this.clearReconnect(id);
      if (host.authState === "login_required") {
        this.authRequiredStates.set(id, {
          status: "login_required",
          message: host.authMessage || "Login required: Authenticate the MiniCode CLI on this remote machine to continue.",
        });
      } else {
        this.authRequiredStates.delete(id);
      }
      if (!host.desktopBound) {
        host.desktopBound = true;
        this.bridge.registerRemoteHost(id, host);
        host.on("authChanged", (snapshot) => {
          if (snapshot?.loginRequired) {
            this.authRequiredStates.set(id, { status: "login_required", message: snapshot.message || "" });
          } else {
            this.authRequiredStates.delete(id);
          }
          this.broadcast();
        });
        host.on("nativeEvent", (event) => {
          const record = this.windows.getWindowRecordByInstanceId(event.windowInstanceId);
          if (record && record.remoteHostId === id && ["minicode:pty:data", "minicode:pty:exit"].includes(event.channel)) {
            record.webContents.send(event.channel, event.payload);
          }
        });
        host.on("status", (_status, error) => {
          if (host.closed) {
            this.bridge.unregisterRemoteHost(id, host);
            this.notifyHostDisconnected(id, error);
            if (host.sshAuthPaused || (error && isSshAuthenticationError(error))) {
              this.markSshAuthPaused(id, error);
              this.clearReconnect(id);
            } else if (error?.code === "ERR_REMOTE_APP_SERVER_UPDATE_REQUIRED") {
              this.markConnectionFailure(id, error);
              this.clearReconnect(id);
            } else if (error && isRemoteLoginRequiredError(error)) {
              this.markConnectionFailure(id, error);
              this.clearReconnect(id);
            } else if (error && !this.closingAll && !this.manualDisconnects.has(id)) {
              this.markConnectionFailure(id, error);
              this.scheduleReconnect(id);
            }
          }
          if (error) this.log(`[desktop] remote connection ${id}: ${error.message}`);
          this.broadcast();
        });
        await this.flushReleasedWindows(id, host);
        for (const window of this.windows.getMainWindows()) {
          const record = this.windows.getWindowRecord(window);
          if (record.remoteHostId !== id) continue;
          const previousGeneration = record.runtime?.remoteHost?.generation;
          const nextRuntime = { ...host.runtime(), revision: (record.runtime?.revision || 0) + 1 };
          const sameHostReattach = isReconnect
            || (previousGeneration && nextRuntime.remoteHost?.generation && previousGeneration === nextRuntime.remoteHost.generation);
          record.runtime = nextRuntime;
          if (sameHostReattach && typeof window.webContents?.send === "function") {
            // Codex parity: reattach same remote daemon without destroying drafts via full reload.
            window.webContents.send("minicode:runtime:changed", {
              ...nextRuntime,
              reattach: true,
              windowOwnerId: record.windowOwnerId,
              windowInstanceId: record.windowInstanceId,
              windowBindingToken: record.windowBindingToken,
            });
          } else {
            this.windows.reloadWindow(window);
          }
        }
      }
      return host;
    } catch (error) {
      if (isSshAuthenticationError(error)) {
        this.markSshAuthPaused(id, error);
      } else {
        this.markConnectionFailure(id, error);
      }
      throw error;
    } finally {
      releaseBusy();
      this.broadcast();
    }
  }

  async open(id) {
    const host = await this.connect(id);
    const window = await this.windows.createNewWindow({ remoteHostId: id, runtime: host.runtime() });
    this.windows.focusMainWindow(window);
  }

  async closeHost(host) {
    let release;
    while ((release = this.windowReleases.get(host))) await release.task;
    await host.close();
  }

  onHostDisconnected(listener) {
    if (!this.disconnectListeners) this.disconnectListeners = new Set();
    if (typeof listener !== "function") return () => {};
    this.disconnectListeners.add(listener);
    return () => { this.disconnectListeners.delete(listener); };
  }

  notifyHostDisconnected(id, error = null) {
    if (!this.disconnectListeners) return;
    for (const listener of Array.from(this.disconnectListeners)) {
      try { listener(id, error); } catch { /* ignore listener errors */ }
    }
  }

  async disconnect(id) {
    const endBusy = this.beginBusy(id, "disconnect");
    try {
      this.manualDisconnects.add(id);
      this.clearSshAuthPaused(id);
      this.clearConnectionFailure(id);
      this.clearReconnect(id);
      const host = this.hosts.hosts.get(id);
      if (host) await this.closeHost(host);
      this.notifyHostDisconnected(id, null);
    } finally {
      endBusy();
      this.broadcast();
    }
  }

  async logout(id, options = {}) {
    const endBusy = this.beginBusy(id, "logout");
    try {
      this.manualDisconnects.add(id);
      this.clearReconnect(id);
      this.clearSshAuthPaused(id);
      this.clearConnectionFailure(id);
      const host = this.hosts.hosts.get(id);
      let result = { id, loggedOut: true, authStatus: "login_required" };
      if (host && typeof host.logout === "function") {
        result = await host.logout(options);
      } else if (host) {
        await this.closeHost(host);
      }
      this.authRequiredStates.set(id, {
        status: "login_required",
        message: "Logged out from remote host. Authenticate the MiniCode CLI to reconnect.",
      });
      this.notifyHostDisconnected(id, null);
      return result;
    } finally {
      endBusy();
      this.broadcast();
    }
  }

  async authStatus(id) {
    const host = this.hosts.hosts.get(id);
    if (host && !host.closed && host.status === "connected" && typeof host.checkAuthStatus === "function") {
      const snapshot = await host.checkAuthStatus();
      if (snapshot.loginRequired) {
        this.authRequiredStates.set(id, { status: "login_required", message: snapshot.message || "" });
      } else {
        this.authRequiredStates.delete(id);
      }
      this.broadcast();
      return { id, connected: true, ...snapshot };
    }
    const recorded = this.authRequiredStates.get(id);
    const loginRequired = recorded?.status === "login_required" || host?.authState === "login_required";
    return {
      id,
      connected: false,
      authenticated: false,
      loginRequired,
      status: loginRequired ? "login_required" : "disconnected",
      ...(loginRequired ? { message: recorded?.message || host?.authMessage || "Login required: Authenticate the MiniCode CLI on this remote machine to continue." } : {}),
    };
  }

  validatePath(id, remotePath) {
    const host = this.hosts.hosts.get(id);
    const connected = Boolean(host && !host.closed && host.status === "connected" && host.ready);
    const platform = host?.ready?.platform || "linux";
    const home = host?.ready?.home || "";
    return validateRemoteProjectPath(remotePath, { platform, connected, home });
  }

  host(record) {
    const host = this.hosts.hosts.get(record.remoteHostId);
    if (!host || host.closed) throw new Error("This remote desktop connection is disconnected");
    return host;
  }

  invokes(channel) { return NATIVE_CHANNELS.has(channel); }
  invoke(record, channel, args) { return this.host(record).native(record, channel, args); }
  mapUrl(record, url) { return this.host(record).mapUrl(url); }

  async releaseWindow(record, retry = false) {
    const pending = this.hosts.saved.releasedWindows || (this.hosts.saved.releasedWindows = []);
    if (!pending.some((item) => item.windowInstanceId === record.windowInstanceId)) {
      pending.push({ remoteHostId: record.remoteHostId, remoteGeneration: record.runtime.remoteHost.generation,
        windowOwnerId: record.windowOwnerId, windowInstanceId: record.windowInstanceId });
      this.hosts.persist();
    }
    const host = this.hosts.hosts.get(record.remoteHostId);
    if (host) {
      const active = this.windowReleases.get(host);
      if (retry && active?.failed) this.windowReleases.delete(host);
      if (!host.closed) await this.flushReleasedWindows(record.remoteHostId, host);
    }
    return { pending: this.hosts.saved.releasedWindows.some((item) => item.windowInstanceId === record.windowInstanceId) };
  }

  flushReleasedWindows(id, host) {
    const active = this.windowReleases.get(host);
    if (active) return active.task;
    const release = { task: null, failed: false };
    release.task = Promise.resolve().then(async () => {
      let record;
      while ((record = (this.hosts.saved.releasedWindows || []).find(item => item.remoteGeneration === host.ready.generation))) {
        await host.waitForNativeRequests(record.windowInstanceId);
        const results = await Promise.allSettled([
          host.native(record, "minicode:window:release", [], { lifecycle: true }),
          releaseEditorWindow({ ...host.runtime(), ...record, desktopLifecycleToken: host.ready.bridge_token }),
        ]);
        const errors = results.filter(result => result.status === "rejected").map(result => result.reason);
        if (errors.length === 1) throw errors[0];
        if (errors.length > 1) throw new AggregateError(errors, errors.map(error => error.message).join("; "));
        this.hosts.saved.releasedWindows = this.hosts.saved.releasedWindows.filter(item => item.windowInstanceId !== record.windowInstanceId);
        this.hosts.persist();
      }
    }).then(() => {
      this.windowReleases.delete(host);
    }, error => {
      // Only main's existing explicit cleanup retry can retire this failure.
      release.failed = true;
      throw error;
    });
    this.windowReleases.set(host, release);
    return release.task;
  }

  async close() {
    this.closingAll = true;
    for (const id of [...this.reconnectStates.keys()]) this.clearReconnect(id);
    this.sshAuthPausedIds.clear();
    this.sshAuthPausedErrors.clear();
    await Promise.all([...this.hosts.hosts.values()].map(host => this.closeHost(host)));
  }

  settingsHosts() {
    return [{ id: "local", displayName: "Local", kind: "local" },
      ...[...this.hosts.hosts.values()].filter(host => !host.closed && host.status === "connected").map(host => ({
        id: host.connection.id, displayName: host.connection.displayName, kind: host.connection.kind, color: host.connection.color,
      }))];
  }

  settingsRuntime(hostId, localRuntime) {
    const host = hostId === "local" ? null : this.hosts.hosts.get(hostId);
    if (hostId !== "local" && (!host || host.closed || host.status !== "connected")) throw new Error("This settings host is disconnected");
    return host ? host.runtime() : localRuntime;
  }

  async settingsRequest(hostId, action, payload, localRuntime) {
    if (action === "read-plugin-file" && (typeof payload?.plugin_id !== "string" || !payload.plugin_id.trim() || /[\/\\\x00-\x1f]/.test(payload.plugin_id))) throw new Error("Invalid plugin_id");
    const operations = {
      "read-memory": ["GET", "/api/settings/memory"], "update-memory": ["PUT", "/api/settings/memory"],
      "read-instructions": ["GET", "/api/settings/personalization"], "update-instructions": ["PUT", "/api/settings/personalization"],
      "reset-memory": ["POST", "/api/settings/memory/reset"],
      "read-config": ["GET", "/api/settings/agent-config"], "update-config": ["PUT", "/api/settings/agent-config"],
      "read-code-navigation": ["GET", "/api/settings/code-navigation"],
      "update-code-navigation": ["PUT", "/api/settings/code-navigation"],
      "stop-code-navigation-server": ["POST", "/api/settings/code-navigation/servers/stop"],
      "remove-code-navigation-server": ["POST", "/api/settings/code-navigation/servers/remove"],
      "read-viewer-catalog": ["GET", "/api/settings/file-type-handlers/catalog"],
      "open-plugin-viewer": ["POST", "/api/mcp/apps/viewer/open"],
      "read-projects": ["GET", "/api/projects"],
      "read-hooks": ["GET", "/api/settings/hooks"],
      "update-hooks": ["PUT", "/api/settings/hooks"],
      "read-worktrees": ["GET", "/api/settings/worktrees"],
      "read-worktrees-managed": ["GET", "/api/settings/worktrees/managed"],
      "read-worktrees-repositories": ["GET", "/api/settings/worktrees/repositories"],
      "update-worktrees": ["PUT", "/api/settings/worktrees"],
      "update-worktrees-repositories": ["PUT", "/api/settings/worktrees/repositories"],
      "remove-worktree": ["POST", "/api/settings/worktrees/remove"],
      "read-storage": ["GET", "/api/settings/storage"],
      "read-plugins": ["GET", "/api/plugins"],
      "read-plugin-file": ["GET", `/api/plugins/${encodeURIComponent(String(payload?.plugin_id || ""))}/files/content`],
    };
    if (!Object.hasOwn(operations, action)) throw new Error("Unknown settings operation");
    const runtime = this.settingsRuntime(hostId, localRuntime);
    const [method, path] = operations[action];
    const url = new URL(path, runtime.apiBaseUrl);
    if (action === "read-config" && payload?.workspace_root !== null && payload?.workspace_root !== undefined) {
      url.searchParams.set("workspace_root", payload.workspace_root);
    }
    if (action === "read-plugin-file") url.searchParams.set("path", String(payload?.path || ""));
    if (["read-plugins", "read-plugin-file"].includes(action) && payload?.workspace_root != null) {
      url.searchParams.set("workspace_root", String(payload.workspace_root));
    }
    if (action === "read-storage" && payload?.workspace_root !== null && payload?.workspace_root !== undefined) {
      url.searchParams.set("workspace_root", String(payload.workspace_root));
    }
    if (action === "read-code-navigation") {
      url.searchParams.set("host_id", "local");
      if (payload?.workspace_root) url.searchParams.set("workspace_root", payload.workspace_root);
    }
    if (action === "read-viewer-catalog") {
      url.searchParams.set("host_id", hostId);
      if (payload?.workspace_root) url.searchParams.set("workspace_root", payload.workspace_root);
    }
    if (action === "read-hooks") {
      if (payload?.workspace_root) url.searchParams.set("workspace_root", payload.workspace_root);
      for (const cwd of payload?.cwds ?? []) url.searchParams.append("cwds", cwd);
    }
    const bodyPayload = (action === "update-code-navigation" || action === "stop-code-navigation-server" || action === "remove-code-navigation-server")
      ? { ...(payload && typeof payload === "object" ? payload : {}), host_id: "local" }
      : payload;
    const response = await fetch(url, { method,
      headers: { "X-MiniCode-Token": runtime.runtimeToken, "content-type": "application/json" },
      ...method !== "GET" ? { body: JSON.stringify(bodyPayload) } : {}, signal: AbortSignal.timeout(30_000), cache: "no-store" });
    if (!response.ok) {
      const text = await response.text();
      if (hostId !== "local" && (response.status === 401 || isRemoteLoginRequiredError(text))) {
        this.authRequiredStates.set(hostId, {
          status: "login_required",
          message: text.trim() || "Login required: Authenticate the MiniCode CLI on this remote machine to continue.",
        });
        this.broadcast();
      }
      let detail;
      try { detail = JSON.parse(text).detail; } catch { detail = text; }
      const err = new Error(typeof detail === "string" ? detail : JSON.stringify(detail));
      if (response.status === 401 || isRemoteLoginRequiredError(text)) {
        err.code = "ERR_REMOTE_LOGIN_REQUIRED";
      }
      throw err;
    }
    return response.json();
  }
}

module.exports = { RemoteDesktop };
