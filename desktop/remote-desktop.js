"use strict";

const { RemoteHosts, isSshAuthenticationError } = require("./remote-host");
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
    this.systemSuspended = false;
    this.closingAll = false;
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
    return list.map(item => (
      this.sshAuthPausedIds.has(item.id) && item.status === "disconnected"
        ? {
            ...item,
            status: "disconnected",
            disconnectReason: "ssh_authentication_paused",
            authPaused: true,
            error: this.sshAuthPausedErrors.get(item.id) || "SSH authentication failed",
          }
        : item
    ));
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

  scheduleReconnect(id, { immediate = false } = {}) {
    if (this.closingAll || this.manualDisconnects.has(id) || this.sshAuthPausedIds.has(id)) return false;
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
      if (this.closingAll || this.systemSuspended || this.manualDisconnects.has(id) || this.sshAuthPausedIds.has(id)) return;
      void this.connectHost(id, { isReconnect: true }).catch((error) => {
        if (isSshAuthenticationError(error)) {
          this.markSshAuthPaused(id, error);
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
    this.clearReconnect(id);
    this.clearSshAuthPaused(id);
    this.manualDisconnects.delete(id);
    await this.hosts.remove(id);
    this.broadcast();
  }

  async connect(id) {
    await this.refresh();
    return this.connectHost(id);
  }

  async connectHost(id, { isReconnect = false } = {}) {
    this.manualDisconnects.delete(id);
    this.clearSshAuthPaused(id);
    this.clearReconnect(id);
    try {
      const connecting = this.hosts.connect(id);
      this.broadcast();
      const host = await connecting;
      if (!host.desktopBound) {
        host.desktopBound = true;
        this.bridge.registerRemoteHost(id, host);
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
            } else if (error && !this.closingAll && !this.manualDisconnects.has(id)) {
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
      }
      throw error;
    } finally { this.broadcast(); }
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
    this.manualDisconnects.add(id);
    this.clearSshAuthPaused(id);
    this.clearReconnect(id);
    const host = this.hosts.hosts.get(id);
    if (host) await this.closeHost(host);
    this.notifyHostDisconnected(id, null);
    this.broadcast();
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
    const operations = {
      "read-memory": ["GET", "/api/settings/memory"], "update-memory": ["PUT", "/api/settings/memory"],
      "read-instructions": ["GET", "/api/settings/personalization"], "update-instructions": ["PUT", "/api/settings/personalization"],
      "reset-memory": ["POST", "/api/settings/memory/reset"],
      "read-config": ["GET", "/api/settings/agent-config"], "update-config": ["PUT", "/api/settings/agent-config"],
      "read-code-navigation": ["GET", "/api/settings/code-navigation"],
      "update-code-navigation": ["PUT", "/api/settings/code-navigation"],
      "stop-code-navigation-server": ["POST", "/api/settings/code-navigation/servers/stop"],
      "read-viewer-catalog": ["GET", "/api/settings/file-type-handlers/catalog"],
      "open-plugin-viewer": ["POST", "/api/mcp/apps/viewer/open"],
      "read-hooks": ["GET", "/api/settings/hooks"],
      "update-hooks": ["PUT", "/api/settings/hooks"],
    };
    if (!Object.hasOwn(operations, action)) throw new Error("Unknown settings operation");
    const runtime = this.settingsRuntime(hostId, localRuntime);
    const [method, path] = operations[action];
    const url = new URL(path, runtime.apiBaseUrl);
    if (action === "read-config" && payload?.workspace_root !== null && payload?.workspace_root !== undefined) {
      url.searchParams.set("workspace_root", payload.workspace_root);
    }
    if (action === "read-code-navigation") {
      url.searchParams.set("host_id", "local");
      if (payload?.workspace_root) url.searchParams.set("workspace_root", payload.workspace_root);
    }
    if (action === "read-viewer-catalog") {
      url.searchParams.set("host_id", hostId);
      if (payload?.workspace_root) url.searchParams.set("workspace_root", payload.workspace_root);
    }
    const bodyPayload = (action === "update-code-navigation" || action === "stop-code-navigation-server")
      ? { ...(payload && typeof payload === "object" ? payload : {}), host_id: "local" }
      : payload;
    const response = await fetch(url, { method,
      headers: { "X-MiniCode-Token": runtime.runtimeToken, "content-type": "application/json" },
      ...method !== "GET" ? { body: JSON.stringify(bodyPayload) } : {}, signal: AbortSignal.timeout(30_000), cache: "no-store" });
    if (!response.ok) {
      const text = await response.text();
      let detail;
      try { detail = JSON.parse(text).detail; } catch { detail = text; }
      throw new Error(typeof detail === "string" ? detail : JSON.stringify(detail));
    }
    return response.json();
  }
}

module.exports = { RemoteDesktop };
