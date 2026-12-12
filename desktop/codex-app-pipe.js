"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { parseSafeHttpUrl } = require("./deep-link");

const MAX_FRAME_BYTES = 8 * 1024 * 1024;
const DEFAULT_RELAY_TIMEOUT_MS = 15_000;
const MIN_RELAY_TIMEOUT_MS = 50;
const MAX_RELAY_TIMEOUT_MS = 120_000;

const ALLOWED_NOTIFICATION_KINDS = new Set(["completion", "permission", "question", "dot"]);

const MAIN_PROCESS_TOOLS = Object.freeze([
  "list_windows",
  "focus_window",
  "get_active_context",
  "show_notification",
  "show_mini_overlay",
  "open_settings",
  "open_browser_url",
  "toggle_sidebar",
  "open_review_tab",
  "toggle_workspace_tabs",
  "focus_tab",
]);

function makePipeError(message, code, details = null) {
  const err = new Error(message);
  err.code = code;
  if (details) err.details = details;
  return err;
}

function timingSafeEquals(aStr, bStr) {
  if (typeof aStr !== "string" || typeof bStr !== "string" || !aStr || !bStr) return false;
  const a = Buffer.from(aStr, "utf8");
  const b = Buffer.from(bStr, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function defaultPipePath({ platform = process.platform, socketDir = os.tmpdir() } = {}) {
  const shortId = crypto.randomBytes(4).toString("hex");
  if (platform === "win32") {
    return `\\\\.\\pipe\\minicode-app-tools-${process.pid}-${shortId}`;
  }
  const dir = socketDir && socketDir.length <= 64 ? socketDir : "/tmp";
  return path.join(dir, `mc-app-${process.pid}-${shortId}.sock`);
}

function encodeFrame(payload, framingMode) {
  const jsonBuf = Buffer.from(JSON.stringify(payload), "utf8");
  if (framingMode === "length-prefixed") {
    const header = Buffer.alloc(4);
    header.writeUInt32LE(jsonBuf.length, 0);
    return Buffer.concat([header, jsonBuf]);
  }
  return Buffer.concat([jsonBuf, Buffer.from("\n", "utf8")]);
}

function extractBearerToken(request) {
  if (!request || typeof request !== "object") return "";
  if (typeof request.token === "string" && request.token.trim()) return request.token.trim();
  if (typeof request.authToken === "string" && request.authToken.trim()) return request.authToken.trim();
  const authHeader = request.headers?.authorization || request.headers?.Authorization || "";
  if (typeof authHeader === "string") {
    const match = authHeader.trim().match(/^Bearer\s+(.+)$/i);
    if (match) return match[1].trim();
  }
  return "";
}

function createCodexAppPipe({
  pipePath = null,
  socketDir = os.tmpdir(),
  platform = process.platform,
  defaultRelayTimeoutMs = DEFAULT_RELAY_TIMEOUT_MS,
  getMainWindows = () => [],
  getWindowRecord = () => null,
  getWindowByInstanceId = () => null,
  getFocusedMainWindow = () => null,
  focusMainWindow = () => {},
  getWindowMenuState = () => null,
  showDesktopNotification = () => false,
  dispatchDeepLink = () => false,
  openMiniOverlay = async () => ({ shown: false }),
  sendMenuEvent = (channel, win, payload) => {
    if (win && !win.isDestroyed?.() && typeof win.webContents?.send === "function") {
      if (payload !== undefined) win.webContents.send(channel, payload);
      else win.webContents.send(channel);
      return true;
    }
    return false;
  },
  logger = () => {},
} = {}) {
  const sockets = new Set();
  const pendingRelays = new Map();
  let server = null;
  let boundPipePath = null;
  let disposed = false;
  let authToken = crypto.randomBytes(32).toString("hex");

  const resolveTargetWindow = (args = {}) => {
    if (typeof args.windowInstanceId === "string" && args.windowInstanceId.trim()) {
      const byId = getWindowByInstanceId(args.windowInstanceId.trim());
      if (byId && !byId.isDestroyed?.()) return byId;
    }
    if (typeof args.windowOwnerId === "string" && args.windowOwnerId.trim()) {
      const targetOwner = args.windowOwnerId.trim();
      const byOwner = getMainWindows().find((w) => !w.isDestroyed?.() && getWindowRecord(w)?.windowOwnerId === targetOwner);
      if (byOwner) return byOwner;
    }
    const focused = getFocusedMainWindow();
    if (focused && !focused.isDestroyed?.()) return focused;
    return getMainWindows().find((w) => w && !w.isDestroyed?.()) || null;
  };

  const describeWindow = (win) => {
    const record = getWindowRecord(win) || {};
    const menuState = getWindowMenuState(win) || {};
    return {
      windowInstanceId: record.windowInstanceId || null,
      windowOwnerId: record.windowOwnerId || null,
      title: record.title || (typeof win.getTitle === "function" ? win.getTitle() : "MiniCode"),
      focused: typeof win.isFocused === "function" ? Boolean(win.isFocused()) : false,
      detached: Boolean(record.detached),
      remoteHostId: record.remoteHostId ?? null,
      workspaceRoot: typeof menuState.workspaceRoot === "string" ? menuState.workspaceRoot : "",
      activeConversationId: typeof menuState.activeConversationId === "string" ? menuState.activeConversationId : null,
    };
  };

  const relayToRenderer = (toolName, args, meta, { targetWindow = null, timeoutMs = defaultRelayTimeoutMs, sourceSocket = null } = {}) => {
    const win = targetWindow || resolveTargetWindow(args);
    if (!win || win.isDestroyed?.() || typeof win.webContents?.send !== "function") {
      return Promise.reject(makePipeError("No active MiniCode window is available for app-tools relay.", "ERR_NO_TARGET_WINDOW"));
    }
    const record = getWindowRecord(win) || {};
    const senderWebContentsId = win.webContents.id;
    const clampedTimeout = Math.max(
      MIN_RELAY_TIMEOUT_MS,
      Math.min(MAX_RELAY_TIMEOUT_MS, Number.isFinite(Number(timeoutMs)) ? Math.floor(Number(timeoutMs)) : defaultRelayTimeoutMs),
    );
    const requestId = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!pendingRelays.has(requestId)) return;
        pendingRelays.delete(requestId);
        reject(makePipeError(`Renderer relay for '${toolName}' timed out after ${clampedTimeout}ms.`, "ERR_RELAY_TIMEOUT"));
      }, clampedTimeout);
      timer.unref?.();

      pendingRelays.set(requestId, {
        requestId,
        toolName,
        windowInstanceId: record.windowInstanceId || null,
        senderWebContentsId,
        sourceSocket,
        resolve,
        reject,
        timer,
      });

      try {
        win.webContents.send("minicode:appTools:request", {
          requestId,
          tool: toolName,
          args: args && typeof args === "object" ? args : {},
          meta: meta && typeof meta === "object" ? meta : {},
          windowInstanceId: record.windowInstanceId || null,
        });
      } catch (err) {
        clearTimeout(timer);
        pendingRelays.delete(requestId);
        reject(makePipeError(`Failed to send app-tools relay to window: ${err instanceof Error ? err.message : String(err)}`, "ERR_RELAY_SEND_FAILED"));
      }
    });
  };

  const handleRendererResponse = (senderWebContentsId, payload = {}) => {
    const requestId = typeof payload?.requestId === "string" ? payload.requestId.trim() : "";
    if (!requestId) return false;
    const pending = pendingRelays.get(requestId);
    if (!pending) return false;
    // Security: only the exact target window's webContents may fulfill this relay request.
    if (pending.senderWebContentsId !== undefined && senderWebContentsId !== pending.senderWebContentsId) {
      throw makePipeError("Unauthorized window attempted to respond to app-tools relay request.", "ERR_UNAUTHORIZED_RELAY_SENDER");
    }
    clearTimeout(pending.timer);
    pendingRelays.delete(requestId);
    if (payload.ok === false || payload.error) {
      const msg = typeof payload.error === "string"
        ? payload.error
        : (payload.error?.message || "Renderer app-tools relay failed.");
      pending.reject(makePipeError(msg, payload.error?.code || "ERR_RELAY_FAILED"));
    } else {
      pending.resolve(payload.result ?? null);
    }
    return true;
  };

  const cancelRelayById = (requestId, reason = "Cancelled by caller", code = "ERR_CANCELLED") => {
    const pending = pendingRelays.get(requestId);
    if (!pending) return false;
    clearTimeout(pending.timer);
    pendingRelays.delete(requestId);
    pending.reject(makePipeError(reason, code));
    return true;
  };

  const cancelRelaysForWindow = (windowInstanceId) => {
    const targetId = typeof windowInstanceId === "string" ? windowInstanceId.trim() : "";
    if (!targetId) return 0;
    let cancelled = 0;
    for (const [reqId, pending] of Array.from(pendingRelays.entries())) {
      if (pending.windowInstanceId === targetId) {
        if (cancelRelayById(reqId, "Target window closed before app-tools relay completed.", "ERR_WINDOW_CLOSED")) {
          cancelled += 1;
        }
      }
    }
    return cancelled;
  };

  const executeMainTool = async (tool, args = {}, meta = {}, sourceSocket = null) => {
    switch (tool) {
      case "read_thread_terminal": {
        // The source host binds the terminal service to the issuing renderer.
        // Window selection is executor metadata, never part of this tool's
        // strict empty arguments. Do not fall back from a missing bound window.
        const windowId = typeof meta.windowId === "string" ? meta.windowId.trim() : "";
        const target = windowId ? getWindowByInstanceId(windowId) : resolveTargetWindow();
        if (!target || target.isDestroyed?.()) {
          return { contentItems: [{ type: "inputText", text: "Failed to read the app terminal for this thread." }], success: false };
        }
        return relayToRenderer(tool, args, meta, { targetWindow: target, sourceSocket });
      }
      case "list_windows": {
        const list = getMainWindows().filter((w) => w && !w.isDestroyed?.()).map((w) => describeWindow(w));
        return { windows: list, count: list.length };
      }
      case "focus_window": {
        const target = resolveTargetWindow(args);
        if (!target) throw makePipeError("Target window not found.", "ERR_WINDOW_NOT_FOUND");
        focusMainWindow(target);
        return { focused: true, window: describeWindow(target) };
      }
      case "get_active_context": {
        const target = resolveTargetWindow(args);
        if (!target) return { active: false, window: null };
        return { active: true, window: describeWindow(target) };
      }
      case "show_notification": {
        const kind = ALLOWED_NOTIFICATION_KINDS.has(args.kind) ? args.kind : "completion";
        const title = typeof args.title === "string" && args.title.trim() ? args.title.trim().slice(0, 200) : "MiniCode";
        const body = typeof args.body === "string" ? args.body.slice(0, 1000) : "";
        const target = resolveTargetWindow(args);
        const delivered = Boolean(await showDesktopNotification({
          kind,
          title,
          body,
          ...(typeof args.conversationId === "string" && args.conversationId.trim() ? { conversationId: args.conversationId.trim() } : {}),
          ...(typeof args.dotId === "string" && args.dotId.trim() ? { dotId: args.dotId.trim() } : {}),
          ...(typeof args.taskId === "string" && args.taskId.trim() ? { taskId: args.taskId.trim() } : {}),
        }, target));
        return { delivered, kind };
      }
      case "show_mini_overlay": {
        const res = await openMiniOverlay(args);
        return { shown: true, state: res ?? null };
      }
      case "open_settings": {
        const target = resolveTargetWindow(args);
        if (!target) throw makePipeError("No active window to open settings.", "ERR_NO_TARGET_WINDOW");
        focusMainWindow(target);
        const tab = typeof args.tab === "string" && /^[a-z0-9_-]{1,64}$/i.test(args.tab.trim()) ? args.tab.trim() : undefined;
        sendMenuEvent("minicode:menu:settings", target, tab ? { tab } : {});
        return { opened: true, ...(tab ? { tab } : {}) };
      }
      case "open_browser_url": {
        const safeUrl = parseSafeHttpUrl(args.url);
        if (!safeUrl) {
          throw makePipeError("open_browser_url requires a valid HTTP(S) URL without credentials.", "ERR_INVALID_URL");
        }
        const target = resolveTargetWindow(args);
        if (!target) throw makePipeError("No active window to open browser URL.", "ERR_NO_TARGET_WINDOW");
        focusMainWindow(target);
        dispatchDeepLink({ kind: "browser", url: safeUrl }, target);
        return { opened: true, url: safeUrl, windowInstanceId: getWindowRecord(target)?.windowInstanceId || null };
      }
      case "toggle_sidebar": {
        const target = resolveTargetWindow(args);
        if (!target) throw makePipeError("No active window.", "ERR_NO_TARGET_WINDOW");
        sendMenuEvent("minicode:menu:toggle-sidebar", target);
        return { dispatched: true };
      }
      case "open_review_tab": {
        const target = resolveTargetWindow(args);
        if (!target) throw makePipeError("No active window.", "ERR_NO_TARGET_WINDOW");
        sendMenuEvent("minicode:menu:open-review-tab", target);
        return { dispatched: true };
      }
      case "toggle_workspace_tabs": {
        const target = resolveTargetWindow(args);
        if (!target) throw makePipeError("No active window.", "ERR_NO_TARGET_WINDOW");
        sendMenuEvent("minicode:menu:toggle-workspace-tabs", target);
        return { dispatched: true };
      }
      case "focus_tab": {
        const idx = Number(args.index);
        if (!Number.isInteger(idx) || idx < 1 || idx > 9) {
          throw makePipeError("focus_tab requires an integer index between 1 and 9.", "ERR_INVALID_ARGS");
        }
        const target = resolveTargetWindow(args);
        if (!target) throw makePipeError("No active window.", "ERR_NO_TARGET_WINDOW");
        sendMenuEvent("minicode:menu:focus-tab", target, { index: idx });
        sendMenuEvent(`minicode:menu:focus-tab-${idx}`, target);
        return { dispatched: true, index: idx };
      }
      case "renderer_relay": {
        const relayedTool = typeof args.tool === "string" && args.tool.trim() ? args.tool.trim() : "";
        if (!relayedTool) throw makePipeError("renderer_relay requires a tool name.", "ERR_INVALID_ARGS");
        return relayToRenderer(relayedTool, args.args || {}, meta, {
          targetWindow: resolveTargetWindow(args),
          timeoutMs: args.timeoutMs ?? defaultRelayTimeoutMs,
          sourceSocket,
        });
      }
      default: {
        // Forward non-main-process codex_app tools (e.g. list_threads, sidebar, worktree, panel queries)
        // through the bounded, authenticated renderer relay.
        return relayToRenderer(tool, args, meta, {
          targetWindow: resolveTargetWindow(args),
          timeoutMs: args?.timeoutMs ?? defaultRelayTimeoutMs,
          sourceSocket,
        });
      }
    }
  };

  const handleRequest = async (request, sourceSocket = null) => {
    if (!request || typeof request !== "object") {
      throw makePipeError("Invalid app-tools pipe request.", "ERR_INVALID_REQUEST");
    }
    const provided = extractBearerToken(request);
    if (!timingSafeEquals(provided, authToken)) {
      throw makePipeError("Unauthorized: missing or invalid codex_app pipe bearer token.", "ERR_UNAUTHORIZED");
    }
    const method = String(request.method || "");
    const params = request.params && typeof request.params === "object" ? request.params : {};
    const meta = request._meta && typeof request._meta === "object" ? request._meta : (params._meta || {});

    if (method === "ping") {
      return { ok: true, tools: MAIN_PROCESS_TOOLS };
    }
    if (method === "tools/list") {
      return { mainProcessTools: MAIN_PROCESS_TOOLS, relaySupported: true };
    }
    if (method === "cancel" && typeof params.requestId === "string") {
      return { cancelled: cancelRelayById(params.requestId) };
    }
    if (method === "tools/call" || method === "invoke") {
      const tool = String(params.name || params.tool || "").trim();
      if (!tool) throw makePipeError("Tool name is required.", "ERR_INVALID_ARGS");
      const args = params.arguments && typeof params.arguments === "object"
        ? params.arguments
        : (params.args && typeof params.args === "object" ? params.args : {});
      return executeMainTool(tool, args, meta, sourceSocket);
    }
    // Convenience: allow calling a tool directly by method name
    if (method) {
      return executeMainTool(method, params, meta, sourceSocket);
    }
    throw makePipeError("Request method is required.", "ERR_METHOD_NOT_FOUND");
  };

  const start = async () => {
    if (disposed) throw makePipeError("codex_app pipe has been disposed.", "ERR_DISPOSED");
    if (server && boundPipePath) return getInternalConnectionInfo();
    authToken = crypto.randomBytes(32).toString("hex");
    const targetPath = pipePath || defaultPipePath({ platform, socketDir });
    if (platform !== "win32") {
      try { fs.unlinkSync(targetPath); } catch { /* ignore ENOENT */ }
    }
    await new Promise((resolve, reject) => {
      const nextServer = net.createServer((socket) => {
        sockets.add(socket);
        let buffer = Buffer.alloc(0);
        let framingMode = null; // "ndjson" | "length-prefixed"

        const cleanupSocket = () => {
          sockets.delete(socket);
          for (const [reqId, pending] of Array.from(pendingRelays.entries())) {
            if (pending.sourceSocket === socket) {
              cancelRelayById(reqId, "Client pipe disconnected before relay completed.");
            }
          }
        };
        socket.on("close", cleanupSocket);
        socket.on("error", cleanupSocket);

        const processMessageText = (rawText, mode) => {
          const trimmed = rawText.trim();
          if (!trimmed) return;
          let reqId = null;
          let parsed;
          try {
            parsed = JSON.parse(trimmed);
            reqId = parsed?.id ?? null;
          } catch (err) {
            if (!socket.destroyed && socket.writable) {
              socket.write(encodeFrame({
                id: null,
                ok: false,
                error: { code: "ERR_PARSE", message: `Invalid JSON: ${err instanceof Error ? err.message : String(err)}` },
              }, mode));
            }
            return;
          }
          void handleRequest(parsed, socket).then(
            (result) => {
              if (!socket.destroyed && socket.writable) {
                socket.write(encodeFrame({ id: reqId, ok: true, result }, mode));
              }
            },
            (err) => {
              if (!socket.destroyed && socket.writable) {
                socket.write(encodeFrame({
                  id: reqId,
                  ok: false,
                  error: {
                    code: err?.code || "ERR_INTERNAL",
                    message: err instanceof Error ? err.message : String(err),
                    ...(err?.details ? { details: err.details } : {}),
                  },
                }, mode));
              }
            },
          );
        };

        socket.on("data", (chunk) => {
          buffer = Buffer.concat([buffer, chunk]);
          if (buffer.length > MAX_FRAME_BYTES + 4) {
            socket.destroy();
            return;
          }
          if (!framingMode && buffer.length > 0) {
            // W10DW8-05: Collision-free dual-frame detection.
            // Any valid 4-byte UInt32LE frame <= 8 MiB (0x00800000) ALWAYS has byte[3] === 0x00,
            // whereas valid UTF-8 JSON NDJSON text never contains a NUL byte at index 3.
            if (buffer.length < 4) {
              if (buffer[0] === 0x7b && buffer.includes(0x0a)) {
                framingMode = "ndjson";
              } else {
                return;
              }
            } else {
              const candidateLen = buffer.readUInt32LE(0);
              const isValidLengthPrefixed = buffer[3] === 0x00
                && candidateLen >= 2
                && candidateLen <= MAX_FRAME_BYTES
                && (buffer.length < 5
                  || buffer[4] === 0x7b
                  || buffer[4] === 0x20
                  || buffer[4] === 0x09
                  || buffer[4] === 0x0d
                  || buffer[4] === 0x0a);
              framingMode = isValidLengthPrefixed ? "length-prefixed" : "ndjson";
            }
          }
          if (framingMode === "length-prefixed") {
            while (buffer.length >= 4) {
              const frameLen = buffer.readUInt32LE(0);
              if (frameLen === 0 || frameLen > MAX_FRAME_BYTES) {
                socket.destroy();
                return;
              }
              if (buffer.length < 4 + frameLen) break;
              const body = buffer.subarray(4, 4 + frameLen).toString("utf8");
              buffer = buffer.subarray(4 + frameLen);
              processMessageText(body, "length-prefixed");
            }
          } else {
            let nl = buffer.indexOf(0x0a);
            while (nl !== -1) {
              const line = buffer.subarray(0, nl).toString("utf8");
              buffer = buffer.subarray(nl + 1);
              processMessageText(line, "ndjson");
              nl = buffer.indexOf(0x0a);
            }
          }
        });
      });
      nextServer.once("error", reject);
      nextServer.listen(targetPath, () => {
        nextServer.removeListener("error", reject);
        if (platform !== "win32") {
          try { fs.chmodSync(targetPath, 0o600); } catch (err) {
            logger(`[codex-app-pipe] failed to chmod 0o600 on ${targetPath}: ${err.message}`);
          }
        }
        server = nextServer;
        boundPipePath = targetPath;
        resolve();
      });
    });
    logger(`[codex-app-pipe] listening on ${boundPipePath}`);
    return getInternalConnectionInfo();
  };

  const getInternalConnectionInfo = () => ({
    running: Boolean(server && boundPipePath && !disposed),
    pipePath: boundPipePath,
    token: authToken,
    mainProcessTools: MAIN_PROCESS_TOOLS,
  });

  const getPublicStatus = () => ({
    running: Boolean(server && boundPipePath && !disposed),
    toolCount: MAIN_PROCESS_TOOLS.length,
    relaySupported: true,
    pendingRelays: pendingRelays.size,
  });

  const getBackendEnv = () => (boundPipePath && !disposed ? {
    MINICODE_APP_TOOLS_PIPE: boundPipePath,
    MINICODE_APP_TOOLS_TOKEN: authToken,
  } : {});

  const dispose = async () => {
    if (disposed) return;
    disposed = true;
    for (const [reqId] of Array.from(pendingRelays.entries())) {
      cancelRelayById(reqId, "codex_app pipe shutting down.");
    }
    for (const sock of Array.from(sockets)) {
      try { sock.destroy(); } catch { /* ignore */ }
    }
    sockets.clear();
    const activeServer = server;
    const activePath = boundPipePath;
    server = null;
    boundPipePath = null;
    if (activeServer) {
      await new Promise((resolve) => {
        try { activeServer.close(() => resolve()); } catch { resolve(); }
      });
    }
    if (activePath && platform !== "win32") {
      try { fs.unlinkSync(activePath); } catch { /* ignore */ }
    }
  };

  return {
    start,
    dispose,
    getInternalConnectionInfo,
    getPublicStatus,
    getBackendEnv,
    handleRequest,
    handleRendererResponse,
    cancelRelayById,
    cancelRelaysForWindow,
  };
}

function sendCodexAppPipeRpc({
  pipePath,
  token,
  method,
  params = {},
  meta = {},
  framing = "ndjson",
  timeoutMs = 5_000,
}) {
  return new Promise((resolve, reject) => {
    const id = crypto.randomUUID();
    const socket = net.createConnection(pipePath);
    let buffer = Buffer.alloc(0);
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(makePipeError(`codex_app pipe RPC '${method}' timed out after ${timeoutMs}ms`, "ERR_TIMEOUT"));
    }, timeoutMs);
    timer.unref?.();

    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.end();
      if (err) reject(err);
      else resolve(val);
    };

    const handleParsed = (msg) => {
      if (msg.ok) finish(null, msg.result);
      else finish(makePipeError(msg.error?.message || "Pipe error", msg.error?.code || "ERR_RPC", msg.error?.details || null));
    };

    socket.once("error", (err) => finish(err));
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (framing === "length-prefixed") {
        if (buffer.length < 4) return;
        const len = buffer.readUInt32LE(0);
        if (buffer.length < 4 + len) return;
        try {
          handleParsed(JSON.parse(buffer.subarray(4, 4 + len).toString("utf8")));
        } catch (err) {
          finish(err);
        }
      } else {
        const nl = buffer.indexOf(0x0a);
        if (nl === -1) return;
        try {
          handleParsed(JSON.parse(buffer.subarray(0, nl).toString("utf8")));
        } catch (err) {
          finish(err);
        }
      }
    });
    socket.once("connect", () => {
      const payload = { id, token, method, params, _meta: meta };
      socket.write(encodeFrame(payload, framing));
    });
  });
}

module.exports = {
  createCodexAppPipe,
  sendCodexAppPipeRpc,
  MAIN_PROCESS_TOOLS,
  MAX_FRAME_BYTES,
};
