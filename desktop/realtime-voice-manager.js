"use strict";

const crypto = require("node:crypto");

const CONTROL_ACTION_ALIASES = Object.freeze({
  "toggle-microphone-mute": "toggle-microphone-mute",
  toggleMicrophoneMute: "toggle-microphone-mute",
  "toggle-output-mute": "toggle-output-mute",
  toggleOutputMute: "toggle-output-mute",
  stop: "stop",
  "end-call": "stop",
  endCall: "stop",
});

const VOICE_CONTROL_CHANNEL = "minicode:realtimeVoice:control";

function resolveBackendWsUrl({ wsBaseUrl = "", apiBaseUrl = "" } = {}) {
  const raw = String(wsBaseUrl || "").trim() || String(apiBaseUrl || "").trim();
  if (!raw) return "";
  const parsed = new URL(raw);
  if (parsed.protocol === "http:") parsed.protocol = "ws:";
  else if (parsed.protocol === "https:") parsed.protocol = "wss:";
  if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") return "";
  if (!parsed.pathname || parsed.pathname === "/") {
    parsed.pathname = "/ws";
  } else if (!parsed.pathname.endsWith("/ws")) {
    parsed.pathname = `${parsed.pathname.replace(/\/+$/, "")}/ws`;
  }
  return parsed.href;
}

function buildBackendWsSubprotocols(runtimeToken = "") {
  const token = String(runtimeToken || "").trim();
  if (!token) return ["minicode"];
  const encoded = Buffer.from(token, "utf8").toString("base64url");
  return ["minicode", `minicode-token.${encoded}`];
}

/**
 * Send a real `thread/realtime/stop` command over the backend's authenticated `/ws`
 * endpoint (`backend/ws/handlers/realtime.py`). Never calls a nonexistent HTTP route
 * and never silently swallows protocol or transport errors.
 */
function stopBackendRealtimeViaWebSocket({
  wsBaseUrl = "",
  apiBaseUrl = "",
  runtimeToken = "",
  threadId = "",
  timeoutMs = 4_000,
  WebSocketImpl = globalThis.WebSocket,
  logger = () => {},
} = {}) {
  if (!threadId || typeof threadId !== "string") {
    return Promise.reject(new Error("threadId is required to stop a backend realtime session."));
  }
  const wsUrl = resolveBackendWsUrl({ wsBaseUrl, apiBaseUrl });
  if (!wsUrl) {
    return Promise.reject(new Error("Backend WebSocket URL is unavailable for realtime session cleanup."));
  }
  if (typeof WebSocketImpl !== "function") {
    return Promise.reject(new Error("WebSocket client implementation is unavailable in main process."));
  }
  const commandId = crypto.randomUUID();
  const protocols = buildBackendWsSubprotocols(runtimeToken);

  return new Promise((resolve, reject) => {
    let settled = false;
    let ws = null;
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (ws) {
        try {
          if (typeof ws.removeEventListener === "function") {
            ws.removeEventListener("open", onOpen);
            ws.removeEventListener("message", onMessage);
            ws.removeEventListener("error", onError);
            ws.removeEventListener("close", onClose);
          } else if (typeof ws.off === "function") {
            ws.off("open", onOpen);
            ws.off("message", onMessage);
            ws.off("error", onError);
            ws.off("close", onClose);
          } else if (typeof ws.removeListener === "function") {
            ws.removeListener("open", onOpen);
            ws.removeListener("message", onMessage);
            ws.removeListener("error", onError);
            ws.removeListener("close", onClose);
          }
          if (ws.readyState === 0 || ws.readyState === 1) {
            ws.close(1000, "realtime-stop-done");
          }
        } catch { /* ignore close cleanup errors */ }
      }
      if (error) {
        logger(`[voice] backend thread/realtime/stop failed for ${threadId}: ${error.message}`);
        reject(error);
      } else {
        resolve(result);
      }
    };

    const timer = setTimeout(() => {
      finish(new Error(`Timed out after ${timeoutMs}ms waiting for backend thread/realtime/stop receipt.`));
    }, timeoutMs);
    timer.unref?.();

    const onOpen = () => {
      try {
        ws.send(JSON.stringify({
          type: "thread/realtime/stop",
          threadId,
          conversation_id: threadId,
          client_command_id: commandId,
        }));
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)));
      }
    };

    const onMessage = (event) => {
      let msg;
      try {
        const raw = typeof event === "string" ? event : (event?.data ?? "");
        msg = JSON.parse(typeof raw === "string" ? raw : Buffer.from(raw).toString("utf8"));
      } catch {
        return;
      }
      if (!msg || typeof msg !== "object") return;
      const isCommandResult = msg.type === "command.result" || msg.type === "command_result";
      if (!isCommandResult) return;
      // Real backend `AgentEvent.command_result().to_ws_message()` flattens `command`,
      // `level`, and `message` at top level while `data` holds payload details
      // (`{ conversation_id, ... }`). Keep compatibility with legacy wrapped fixtures
      // where `msg.data` itself carries `{ command, level, message, data }`.
      const nested = msg.data && typeof msg.data === "object" ? msg.data : null;
      const resultObj = typeof msg.command === "string"
        ? msg
        : (nested && typeof nested.command === "string" ? nested : msg);
      if (resultObj.command !== "thread/realtime/stop") return;
      const receiptCommandId = msg.client_command_id ?? resultObj.client_command_id ?? nested?.client_command_id;
      if (typeof receiptCommandId === "string" && receiptCommandId && receiptCommandId !== commandId) return;
      const resultConvId =
        resultObj.data?.conversation_id
        ?? resultObj.conversation_id
        ?? nested?.conversation_id
        ?? msg.conversation_id;
      if (resultConvId && resultConvId !== threadId) return;
      if (resultObj.level === "error") {
        finish(new Error(String(resultObj.message || "Backend rejected thread/realtime/stop.")));
      } else {
        finish(null, { ok: true, threadId, message: String(resultObj.message || "") });
      }
    };

    const onError = (event) => {
      const reason = event?.message || event?.error?.message || "WebSocket transport error";
      finish(new Error(`Backend WS realtime stop failed: ${reason}`));
    };

    const onClose = (event) => {
      if (!settled) {
        const code = typeof event === "number" ? event : Number(event?.code);
        finish(new Error(`Backend WS closed before thread/realtime/stop receipt (code ${Number.isFinite(code) ? code : "unknown"}).`));
      }
    };

    try {
      ws = new WebSocketImpl(wsUrl, protocols);
      if (typeof ws.addEventListener === "function") {
        ws.addEventListener("open", onOpen);
        ws.addEventListener("message", onMessage);
        ws.addEventListener("error", onError);
        ws.addEventListener("close", onClose);
      } else if (typeof ws.on === "function") {
        ws.on("open", onOpen);
        ws.on("message", onMessage);
        ws.on("error", onError);
        ws.on("close", onClose);
      } else {
        finish(new Error("Unsupported WebSocket event interface."));
      }
    } catch (error) {
      finish(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

/**
 * Stop an orphaned backend realtime session using the Batch B5d-2 authenticated
 * `POST /api/realtime/stop` HTTP contract first (strictly checking `response.ok`
 * and passing `{ conversationId, threadId, sessionId, reason }`), automatically
 * falling back to the real `/ws` `thread/realtime/stop` command when the backend
 * returns 404/405 (pre-B5d-2 or older remote host). Never silently swallows
 * 4xx/5xx or transport errors.
 */
async function stopBackendRealtimeSession({
  apiBaseUrl = "",
  wsBaseUrl = "",
  runtimeToken = "",
  threadId = "",
  sessionId = "",
  reason = "cleanup",
  timeoutMs = 4_000,
  fetchImpl = globalThis.fetch,
  WebSocketImpl = globalThis.WebSocket,
  logger = () => {},
} = {}) {
  if (!threadId || typeof threadId !== "string") {
    throw new Error("threadId is required to stop a backend realtime session.");
  }
  const normalizedApiBase = String(apiBaseUrl || "").trim().replace(/\/+$/, "");
  const normalizedToken = String(runtimeToken || "").trim();
  const payload = {
    conversationId: threadId,
    threadId,
    sessionId: typeof sessionId === "string" ? sessionId : "",
    reason: typeof reason === "string" && reason.trim() ? reason.trim() : "cleanup",
  };

  let httpStatus = null;
  let httpFallbackReason = null;

  if (normalizedApiBase && typeof fetchImpl === "function") {
    const headers = { "Content-Type": "application/json" };
    if (normalizedToken) {
      headers.Authorization = `Bearer ${normalizedToken}`;
      headers["X-MiniCode-Token"] = normalizedToken;
    }
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
    timer?.unref?.();
    let response = null;
    try {
      response = await fetchImpl(`${normalizedApiBase}/api/realtime/stop`, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        ...(controller ? { signal: controller.signal } : {}),
      });
    } catch (error) {
      httpFallbackReason = `POST /api/realtime/stop transport error: ${error?.message || error}`;
      logger(`[voice] ${httpFallbackReason}`);
    } finally {
      if (timer) clearTimeout(timer);
    }

    if (response) {
      httpStatus = Number(response.status);
      if (response.ok) {
        let body = null;
        try {
          if (typeof response.json === "function") body = await response.json();
        } catch {
          body = null;
        }
        const stopped = body && typeof body.stopped === "boolean" ? body.stopped : true;
        const resolvedThreadId = typeof body?.threadId === "string" && body.threadId ? body.threadId : threadId;
        logger(`[voice] POST /api/realtime/stop succeeded (status=${httpStatus}, stopped=${stopped}, threadId=${resolvedThreadId})`);
        return {
          ok: true,
          transport: "http",
          status: httpStatus,
          stopped,
          threadId: resolvedThreadId,
        };
      }
      if (httpStatus === 404 || httpStatus === 405) {
        httpFallbackReason = `POST /api/realtime/stop returned HTTP ${httpStatus}`;
        logger(`[voice] ${httpFallbackReason} for ${threadId}; falling back to /ws thread/realtime/stop`);
      } else {
        let detail = "";
        try {
          if (typeof response.text === "function") {
            detail = String(await response.text()).trim().slice(0, 200);
          }
        } catch { /* ignore body read error */ }
        const msg = `POST /api/realtime/stop failed with HTTP ${httpStatus}${detail ? `: ${detail}` : ""}`;
        logger(`[voice] ${msg}`);
        const err = new Error(msg);
        err.status = httpStatus;
        err.stopped = false;
        throw err;
      }
    }
  }

  // Fallback to authenticated `/ws` `thread/realtime/stop` when HTTP route is unavailable (404/405/transport)
  // or only wsBaseUrl was provided.
  const wsUrl = resolveBackendWsUrl({ wsBaseUrl, apiBaseUrl: normalizedApiBase });
  if (wsUrl && typeof WebSocketImpl === "function") {
    try {
      const wsRes = await stopBackendRealtimeViaWebSocket({
        wsBaseUrl,
        apiBaseUrl: normalizedApiBase,
        runtimeToken: normalizedToken,
        threadId,
        timeoutMs,
        WebSocketImpl,
        logger,
      });
      return {
        ok: true,
        transport: httpStatus ? "ws-fallback" : "ws",
        ...(httpStatus ? { httpStatus } : {}),
        stopped: true,
        threadId,
        message: wsRes.message || "",
      };
    } catch (wsError) {
      const combined = httpFallbackReason
        ? `${httpFallbackReason}; WS fallback failed: ${wsError?.message || wsError}`
        : (wsError?.message || String(wsError));
      const err = new Error(combined);
      if (httpStatus) err.status = httpStatus;
      err.stopped = false;
      throw err;
    }
  }

  const finalMessage = httpFallbackReason || "No backend HTTP or WebSocket transport available for realtime stop.";
  logger(`[voice] ${finalMessage}`);
  return {
    ok: false,
    transport: "none",
    status: httpStatus ?? 0,
    stopped: false,
    threadId,
    error: finalMessage,
  };
}

// Media belongs to one renderer. The backend only receives this original
// claim, never authority to reassign another window's media or thread owner.
class RealtimeVoiceManager {
  constructor({
    windowManager,
    getRemoteDesktop,
    getPreferences = null,
    stopBackendVoiceSession = null,
    logger = () => {},
    platform = process.platform,
  }) {
    this.windows = windowManager;
    this.getRemoteDesktop = getRemoteDesktop;
    this.getPreferences = getPreferences;
    this.stopBackendVoiceSession = stopBackendVoiceSession;
    this.logger = logger;
    this.platform = platform;
    this.active = null;
    this.transfer = null;
    this.dictationActive = false;
    this.readyWindows = new Set();
    this.readyWaiters = new Set();
    this.requests = new Map();
  }

  host(record) { return record.remoteHostId || "local"; }
  locator(claim) { return { threadId: claim.threadId, hostId: claim.hostId }; }

  isScreenContextEnabled() {
    try {
      const prefs = typeof this.getPreferences === "function" ? this.getPreferences() : null;
      if (prefs && typeof prefs.screenContextEnabled === "boolean") {
        return prefs.screenContextEnabled;
      }
    } catch {
      // Fall back to enabled when preferences reader is unavailable.
    }
    return true;
  }

  getState() {
    if (!this.active) {
      return {
        active: false,
        claimId: null,
        threadId: null,
        hostId: null,
        phase: null,
        windowInstanceId: null,
        dictationActive: this.dictationActive,
        mutedByDictation: false,
        screenContextEnabled: this.isScreenContextEnabled(),
      };
    }
    return {
      active: true,
      claimId: this.active.claimId,
      threadId: this.active.threadId,
      hostId: this.active.hostId,
      phase: this.active.phase,
      windowInstanceId: this.active.record?.windowInstanceId || null,
      dictationActive: this.dictationActive,
      mutedByDictation: Boolean(this.active.mutedByDictation),
      screenContextEnabled: this.isScreenContextEnabled(),
    };
  }

  broadcastControlState(extra = {}) {
    if (!this.windows || typeof this.windows.getMainWindows !== "function") return;
    const payload = { ...this.getState(), ...extra };
    for (const window of this.windows.getMainWindows()) {
      if (window && !window.isDestroyed?.()) {
        try { window.webContents?.send?.("minicode:realtimeVoice:controlState", payload); } catch { /* ignore */ }
      }
    }
  }

  assertClaim(record, claimId) {
    const claim = this.active;
    if (!claim || claim.record !== record || claim.claimId !== claimId || record.window.isDestroyed()) {
      throw new Error("The original desktop voice claim is no longer active.");
    }
    return claim;
  }

  claim(record, payload) {
    if (typeof payload.threadId !== "string" || !payload.threadId) throw new Error("Voice requires its original task.");
    if (this.active) throw new Error("Another desktop voice chat is still active.");
    const transfer = this.transfer;
    if (transfer && (payload.transferId !== transfer.id || transfer.targetRecord !== record
      || transfer.target.threadId !== payload.threadId || transfer.target.hostId !== this.host(record))) {
      throw new Error("A voice transfer owns the next desktop voice start.");
    }
    if (!transfer && payload.transferId) throw new Error("The voice transfer is no longer active.");
    const claim = {
      record,
      threadId: payload.threadId,
      hostId: this.host(record),
      claimId: crypto.randomUUID(),
      phase: "starting",
      previous: transfer ? transfer.previous : null,
      mutedByDictation: false,
    };
    this.active = claim;
    this.broadcastControlState({ event: "claimed" });
    return {
      claimId: claim.claimId,
      hostId: claim.hostId,
      captureScreenContext: this.isScreenContextEnabled(),
      transferVoiceCall: true,
    };
  }

  update(record, payload) {
    const claim = this.assertClaim(record, payload.claimId);
    if (!["active", "stopping"].includes(payload.phase)) throw new Error("Unsupported desktop voice phase.");
    if (claim.phase === "stopping" && payload.phase !== "stopping") throw new Error("The original voice chat is stopping.");
    claim.phase = payload.phase;
    if (claim.phase === "stopping") {
      this.cancelCaptures(claim);
    } else if (claim.phase === "active" && this.dictationActive && !claim.mutedByDictation) {
      this.applyDictationMute(claim, true);
    }
    this.broadcastControlState({ event: "phase-changed" });
  }

  release(record, payload) {
    const claim = this.assertClaim(record, payload.claimId);
    this.active = null;
    this.cancelCaptures(claim);
    this.broadcastControlState({ event: "released" });
  }

  cancelCaptures(claim, reason = "The original voice chat ended before screen context arrived.") {
    for (const request of this.requests.values()) {
      if (request.claim === claim && request.type === "capture") request.reject(new Error(reason));
    }
  }

  ready(record, { connected }) {
    if (connected) {
      this.readyWindows.add(record.windowInstanceId);
      for (const waiter of this.readyWaiters) if (waiter.record === record) waiter.resolve();
    } else {
      const wasReady = this.readyWindows.delete(record.windowInstanceId);
      if (wasReady && this.transfer && (this.transfer.original.record === record || this.transfer.targetRecord === record)) {
        this.transfer.controller.abort(new Error("The desktop voice session disconnected during transfer."));
      }
      for (const request of this.requests.values()) if (request.record === record) request.reject(new Error("The desktop voice session disconnected."));
    }
  }

  waitReady(record, signal) {
    signal.throwIfAborted();
    if (record.window.isDestroyed()) throw new Error("The destination voice window is closed.");
    if (this.readyWindows.has(record.windowInstanceId)) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const finish = (error) => {
        this.readyWaiters.delete(waiter);
        signal.removeEventListener("abort", aborted);
        if (error) reject(error); else resolve();
      };
      const aborted = () => finish(signal.reason);
      const waiter = { record, resolve: () => finish(), reject: finish };
      this.readyWaiters.add(waiter);
      signal.addEventListener("abort", aborted, { once: true });
    });
  }

  request(record, claim, type, payload, signal) {
    signal.throwIfAborted();
    if (record.window.isDestroyed()) throw new Error("The desktop voice window is closed.");
    return new Promise((resolve, reject) => {
      const requestId = crypto.randomUUID();
      const finish = (error, value) => {
        this.requests.delete(requestId);
        signal.removeEventListener("abort", aborted);
        if (error) {
          if (this.readyWindows.has(record.windowInstanceId) && !record.window.isDestroyed()) record.window.webContents.send("minicode:realtimeVoice:request", { type: "cancel", requestId });
          reject(error);
        } else resolve(value);
      };
      const aborted = () => finish(signal.reason);
      this.requests.set(requestId, { record, claim, type, callId: payload.callId,
        resolve: value => finish(null, value), reject: error => finish(error) });
      signal.addEventListener("abort", aborted, { once: true });
      try { record.window.webContents.send("minicode:realtimeVoice:request", { ...payload, type, requestId, claimId: claim.claimId }); }
      catch (error) { this.requests.delete(requestId); signal.removeEventListener("abort", aborted); reject(error); }
    });
  }

  reply(record, payload) {
    const request = this.requests.get(payload.requestId);
    if (!request) return false;
    if (request.record !== record || payload.claimId !== request.claim.claimId || payload.callId !== request.callId) {
      throw new Error("The voice reply does not belong to its original request.");
    }
    if (payload.error) request.reject(new Error(payload.error));
    else request.resolve(payload.value);
    return true;
  }

  async targetRecord(original, target) {
    if (target.hostId === original.hostId) return original.record;
    const existing = this.windows.getMainWindows().map(window => this.windows.getWindowRecord(window))
      .find(record => this.host(record) === target.hostId);
    if (existing) return existing;
    const options = target.hostId === "local" ? {} : { remoteHostId: target.hostId,
      runtime: (await this.getRemoteDesktop().connect(target.hostId)).runtime() };
    const window = await this.windows.createNewWindow(options);
    return this.windows.getWindowRecord(window);
  }

  async capture(claim, callId, signal) {
    if (!this.isScreenContextEnabled()) {
      throw new Error("Screen context capture is disabled in settings.");
    }
    if (this.transfer) throw new Error("Screen context is unavailable during voice transfer.");
    const window = this.windows.getFocusedMainWindow();
    if (!window || !window.isFocused() || window.isDestroyed()) throw new Error("MiniCode must be foreground to read page and sidebar context.");
    const record = this.windows.getWindowRecord(window);
    const value = await this.request(record, claim, "capture", { callId }, signal);
    signal.throwIfAborted();
    if (this.active !== claim || claim.phase !== "active" || this.transfer || !window.isFocused() || window.isDestroyed()
      || this.windows.getFocusedMainWindow() !== window) throw new Error("The original voice or foreground page changed before screen context arrived.");
    return value;
  }

  async transferCall(claim, args, callId, signal) {
    if (this.transfer) throw new Error("A voice transfer is already in progress.");
    const returning = args.return === true;
    const allowed = returning ? ["return", "context"] : ["threadId", "hostId", "context"];
    if (Object.keys(args).some(key => !allowed.includes(key)) || (!returning && (typeof args.threadId !== "string" || !args.threadId))
      || (args.hostId !== undefined && (typeof args.hostId !== "string" || !args.hostId))
      || (args.context !== undefined && (typeof args.context !== "string" || args.context.length > 4000))) {
      throw new Error("Invalid voice transfer destination or context.");
    }
    const target = returning ? claim.previous : { threadId: args.threadId, hostId: args.hostId || claim.hostId };
    if (!target) throw new Error("There is no previous voice task to return to.");
    if (target.threadId === claim.threadId && target.hostId === claim.hostId) throw new Error("The voice chat already belongs to that task.");
    const transfer = { id: crypto.randomUUID(), original: claim, target, targetRecord: null, controller: new AbortController(),
      previous: returning ? null : claim.previous || this.locator(claim) };
    this.transfer = transfer;
    this.cancelCaptures(claim, "Voice transfer started before screen context arrived.");
    signal = AbortSignal.any([signal, transfer.controller.signal]);
    const previousPhase = claim.phase;
    let enteredStopPhase = false;
    let originalMediaReleased = false;
    try {
      const record = await this.targetRecord(claim, target);
      transfer.targetRecord = record;
      await this.waitReady(record, signal);
      const prepared = await this.request(record, claim, "prepare", { callId, threadId: target.threadId }, signal);
      signal.throwIfAborted();
      if (args.context && prepared.capability && prepared.capability.version && prepared.capability.version !== "v3") {
        // Only realtime v3 accepts handoff context (initial_items). Refuse
        // before the original call is stopped so a rejected transfer cannot
        // end both conversations.
        throw new Error("The destination voice task uses realtime " + prepared.capability.version + " and cannot receive handoff context; transfer without context or use a realtime v3 destination.");
      }
      if (this.active !== claim || claim.phase !== "active") throw new Error("The original voice chat changed before transfer.");
      claim.phase = "stopping";
      enteredStopPhase = true;
      const stopped = await this.request(claim.record, claim, "stop", { callId }, signal);
      originalMediaReleased = Boolean(stopped?.mediaReleased);
      if (!stopped.mediaReleased || !stopped.stopped || this.active === claim) throw new Error("The original voice chat has no media release and stop receipt.");
      signal.throwIfAborted();
      const started = await this.request(record, claim, "start", { callId, threadId: target.threadId,
        transferId: transfer.id, context: args.context, capability: prepared.capability }, signal);
      signal.throwIfAborted();
      if (!started.started || this.active?.record !== record || this.active.threadId !== target.threadId
        || this.active.hostId !== target.hostId || this.active.phase !== "active") throw new Error("The destination voice chat did not start.");
      this.windows.focusMainWindow(record.window);
      return { transferred: true, ...target };
    } catch (error) {
      // DTX-08: Never leave the original claim wedged permanently in phase="stopping"
      // when stop fails, times out, or rejects without releasing the active claim.
      if (enteredStopPhase && this.active === claim && claim.phase === "stopping") {
        if (originalMediaReleased) {
          this.active = null;
          this.cancelCaptures(claim);
          this.reapOrphanedSession(claim, "transfer-stop-incomplete");
        } else {
          claim.phase = previousPhase;
        }
        this.broadcastControlState({ event: "transfer-rollback" });
      }
      throw error;
    } finally {
      if (this.transfer === transfer) this.transfer = null;
    }
  }

  controlActive(command) {
    const rawType = typeof command === "string" ? command : command?.type || command?.action;
    const action = CONTROL_ACTION_ALIASES[String(rawType || "").trim()];
    if (!action) {
      throw new Error(`Unsupported realtime voice control command: ${String(rawType || "(empty)")}`);
    }
    const claim = this.active;
    if (!claim || !claim.record || claim.record.window?.isDestroyed?.()) {
      return { handled: false, active: false, action };
    }
    const reason = typeof command === "object" && command?.reason ? String(command.reason) : "user-command";
    try {
      // W10DW3-01: Dispatch one-way voice control frames on a dedicated channel
      // (`minicode:realtimeVoice:control`) so they never collide with the
      // bidirectional `minicode:realtimeVoice:request` RPC stream.
      claim.record.window.webContents.send(VOICE_CONTROL_CHANNEL, {
        type: "control",
        action,
        claimId: claim.claimId,
        threadId: claim.threadId,
        hostId: claim.hostId,
        reason,
      });
    } catch (error) {
      this.logger(`[voice] failed to dispatch controlActive(${action}): ${error?.message || error}`);
      return { handled: false, active: true, action, error: error?.message || String(error) };
    }
    this.broadcastControlState({ event: "control", action, reason });
    return {
      handled: true,
      active: true,
      action,
      claimId: claim.claimId,
      threadId: claim.threadId,
      hostId: claim.hostId,
    };
  }

  applyDictationMute(claim, muted) {
    if (!claim || !claim.record || claim.record.window?.isDestroyed?.()) return false;
    claim.mutedByDictation = Boolean(muted);
    try {
      claim.record.window.webContents.send(VOICE_CONTROL_CHANNEL, {
        type: "control",
        action: "set-dictation-mute",
        muted: Boolean(muted),
        claimId: claim.claimId,
        threadId: claim.threadId,
        hostId: claim.hostId,
      });
      return true;
    } catch (error) {
      this.logger(`[voice] failed to apply dictation mute (${muted}): ${error?.message || error}`);
      return false;
    }
  }

  setDictationActive(active) {
    const next = Boolean(active);
    if (this.dictationActive === next) return this.getState();
    this.dictationActive = next;
    const claim = this.active;
    if (claim && claim.phase === "active") {
      if (next && !claim.mutedByDictation) {
        this.applyDictationMute(claim, true);
      } else if (!next && claim.mutedByDictation) {
        this.applyDictationMute(claim, false);
      }
    }
    this.broadcastControlState({ event: "dictation-state", dictationActive: next });
    return this.getState();
  }

  reapOrphanedSession(claim, reason) {
    if (!claim || typeof this.stopBackendVoiceSession !== "function") return;
    try {
      const pending = this.stopBackendVoiceSession({
        threadId: claim.threadId,
        hostId: claim.hostId,
        claimId: claim.claimId,
        record: claim.record,
        reason,
      });
      if (pending && typeof pending.catch === "function") {
        pending.catch(error => {
          this.logger(`[voice] failed to stop orphaned backend voice session (${claim.threadId}): ${error?.message || error}`);
        });
      }
    } catch (error) {
      this.logger(`[voice] failed to trigger orphaned backend voice cleanup: ${error?.message || error}`);
    }
  }

  handleHostDisconnected(hostId) {
    if (!hostId || hostId === "local") return false;
    let affected = false;
    if (this.transfer && (this.transfer.original?.hostId === hostId || this.transfer.target?.hostId === hostId)) {
      this.transfer.controller.abort(new Error(`Remote host ${hostId} disconnected during voice transfer.`));
      affected = true;
    }
    for (const request of Array.from(this.requests.values())) {
      if (request.claim?.hostId === hostId || this.host(request.record) === hostId) {
        request.reject(new Error(`Remote host ${hostId} disconnected.`));
        affected = true;
      }
    }
    if (this.active && this.active.hostId === hostId) {
      const claim = this.active;
      this.active = null;
      affected = true;
      if (claim.record?.window && !claim.record.window.isDestroyed?.()) {
        try {
          claim.record.window.webContents.send(VOICE_CONTROL_CHANNEL, {
            type: "control",
            action: "stop",
            reason: "host-disconnected",
            hostId,
            claimId: claim.claimId,
            threadId: claim.threadId,
          });
        } catch { /* renderer may already be closed */ }
      }
      this.reapOrphanedSession(claim, "host-disconnected");
      this.broadcastControlState({ event: "host-disconnected", hostId });
    }
    return affected;
  }

  async executeControl(payload, record, signal) {
    const claim = this.assertClaim(record, payload.claim_id);
    if (claim.phase !== "active" || claim.threadId !== payload.conversation_id || claim.hostId !== payload.host_id
      || typeof payload.call_id !== "string" || !payload.call_id) throw new Error("Voice tools require the original active task, host and call request.");
    if (payload.tool === "capture_screen_context") return this.capture(claim, payload.call_id, signal);
    if (payload.tool === "transfer_voice_call") return this.transferCall(claim, payload.arguments, payload.call_id, signal);
    throw new Error("Unsupported desktop voice tool.");
  }

  releaseWindow(windowInstanceId) {
    this.readyWindows.delete(windowInstanceId);
    if (this.transfer && (this.transfer.original.record.windowInstanceId === windowInstanceId
      || this.transfer.targetRecord?.windowInstanceId === windowInstanceId)) {
      this.transfer.controller.abort(new Error("The voice window is no longer available during transfer."));
    }
    for (const waiter of this.readyWaiters) if (waiter.record.windowInstanceId === windowInstanceId) waiter.reject(new Error("The voice window is no longer available."));
    for (const request of this.requests.values()) {
      if (request.record.windowInstanceId === windowInstanceId || request.claim.record.windowInstanceId === windowInstanceId) request.reject(new Error("The original voice window is no longer available."));
    }
    if (this.active?.record.windowInstanceId === windowInstanceId) {
      const orphaned = this.active;
      this.active = null;
      this.reapOrphanedSession(orphaned, "window-released");
      this.broadcastControlState({ event: "window-released", windowInstanceId });
    }
  }

  getRestartBlockers() {
    const blockers = [];
    if (this.active) blockers.push("voice.session");
    if (this.transfer) blockers.push("voice.transfer");
    return blockers;
  }
}

module.exports = {
  RealtimeVoiceManager,
  CONTROL_ACTION_ALIASES,
  VOICE_CONTROL_CHANNEL,
  resolveBackendWsUrl,
  buildBackendWsSubprotocols,
  stopBackendRealtimeViaWebSocket,
  stopBackendRealtimeSession,
};
