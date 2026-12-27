import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { AppBridge } from "@modelcontextprotocol/ext-apps/app-bridge";
import { ChevronDown, ChevronLeft, ChevronRight, ChevronUp, Code2, Copy, Maximize2, Minimize2, RotateCw, ShieldAlert } from "../../lib/icons";
import { useI18n } from "../../i18n";
import { desktop, isDesktop, openExternal } from "../../desktop/runtime";
import { showConfirm } from "../../overlays/DialogService";
import { copyText } from "../../lib/clipboard";
import type { McpAppDeepLinkIntent } from "../../lib/settings-navigation";
import type { McpAppReceipt } from "../../protocol/mcp-app-types";
import { attachMcpAppOverlayAnchor, ensureMcpAppGlobalHost, hideOverlayHost } from "./app-container";
import { useEscapeKey, useFocusTrap } from "../../hooks/useFocusTrap";
import { useWorkbenchFocusGuard } from "../../hooks/useWorkbenchFocusGuard";
import { AppFrameTransport, AppWebviewTransport, appHostContext, appHostRequest, createAppBridge, type McpAppView, type McpAppWebview } from "./app-host";
import "./mcp-apps.css";

const MCP_APP_TEARDOWN_TIMEOUT_MS = 500;
export const MCP_APP_INIT_TIMEOUT_MS = 5_000;
export const MCP_APP_MAX_WIDGET_STATE_BYTES = 32 * 1024;

type InitHandshakePhase =
  | "opening_view"
  | "preparing_sandbox"
  | "connecting_transport"
  | "awaiting_ui_initialize"
  | "sending_tool_payload"
  | "ready";

interface PendingFollowUpState {
  initialPrompt: string;
  initialWidgetStateJson: string;
  resolve: (result: { accepted: boolean; prompt: string; widgetStateChanged: boolean; widgetState?: unknown }) => void;
}

function utf8ByteLength(value: string): number {
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(value).length;
  }
  return value.length;
}

export interface McpAppRendererProps {
  app: McpAppReceipt;
  conversationId: string;
  inlineContainer?: HTMLElement | null;
  /** Connected container in the existing right panel; null keeps the App inline. */
  fullscreenContainer?: HTMLElement | null;
  onDisplayModeChange?: (mode: "inline" | "fullscreen", app: McpAppReceipt) => void;
  /** Called only after the human accepts the visible follow-up preview. */
  onFollowUpMessage?: (text: string) => Promise<boolean>;
  onHostReady?: (host: HTMLDivElement | null, parking: HTMLDivElement | null) => void;
  reloadNonce?: number;
  onStateChange?: (state: { loading: boolean; error?: string; closed: boolean }) => void;
  fallback?: ReactNode;
}

export function McpAppRenderer(props: McpAppRendererProps) {
  const { locale } = useI18n();
  const isEn = locale === "en-US";
  const { app, conversationId, fullscreenContainer = null, inlineContainer = null, reloadNonce = 0 } = props;
  const latest = useRef(props); latest.current = props;
  const inline = useRef<HTMLDivElement>(null);
  const live = useRef<{ host: HTMLDivElement; frame: HTMLIFrameElement | McpAppWebview; bridge: AppBridge; view: McpAppView; sandboxId?: string }>();
  const lastContextSignature = useRef("");
  const [readyHost, setReadyHost] = useState<HTMLDivElement | null>(null);
  const [inlineHeight, setInlineHeight] = useState(320);
  const [error, setError] = useState<string>();
  const [timedOut, setTimedOut] = useState(false);
  const [timeoutDetailsOpen, setTimeoutDetailsOpen] = useState(false);
  const [handshakePhase, setHandshakePhase] = useState<InitHandshakePhase>("opening_view");
  const [loading, setLoading] = useState(true);
  const [closed, setClosed] = useState(false);
  const [showRawOutput, setShowRawOutput] = useState(false);
  const [rawSnapshot, setRawSnapshot] = useState<{ toolInput?: unknown; toolResult?: unknown; widgetState?: unknown; frameOrigin?: string } | null>(null);
  const [activeDeepLink, setActiveDeepLink] = useState<McpAppDeepLinkIntent | null>(null);
  const [pendingFollowUp, setPendingFollowUp] = useState<PendingFollowUpState | null>(null);
  const pendingFollowUpRef = useRef<PendingFollowUpState | null>(null);
  const [followUpPrompt, setFollowUpPrompt] = useState("");
  const [followUpWidgetState, setFollowUpWidgetState] = useState("{}");
  const [followUpStateOpen, setFollowUpStateOpen] = useState(false);
  const followUpTitleId = useId();
  const settleFollowUpRef = useRef<(accepted: boolean) => void>(() => {});
  const closeFollowUp = useCallback(() => {
    settleFollowUpRef.current(false);
  }, []);
  const followUpOpen = Boolean(pendingFollowUp);
  const followUpTrapRef = useFocusTrap(followUpOpen);
  useWorkbenchFocusGuard(followUpOpen);
  useEscapeKey(closeFollowUp, followUpOpen, followUpTrapRef);
  const [localReloadNonce, setLocalReloadNonce] = useState(0);
  const effectiveReloadNonce = reloadNonce + localReloadNonce;
  const handleReload = () => {
    setTimedOut(false);
    setTimeoutDetailsOpen(false);
    setShowRawOutput(false);
    setLocalReloadNonce(value => value + 1);
  };
  const navigateFrameHistory = (direction: "back" | "forward") => {
    const frame = live.current?.frame;
    if (!frame) return;
    const webview = frame as McpAppWebview & { goBack?: () => void; goForward?: () => void; canGoBack?: () => boolean; canGoForward?: () => boolean };
    try {
      if (direction === "back") {
        if (typeof webview.goBack === "function") {
          if (!webview.canGoBack || webview.canGoBack()) webview.goBack();
        } else {
          (frame as HTMLIFrameElement).contentWindow?.history.back();
        }
      } else if (typeof webview.goForward === "function") {
        if (!webview.canGoForward || webview.canGoForward()) webview.goForward();
      } else {
        (frame as HTMLIFrameElement).contentWindow?.history.forward();
      }
    } catch {
      // Cross-origin iframes may disallow direct history navigation.
    }
  };

  useEffect(() => {
    latest.current.onStateChange?.({ loading, error, closed });
  }, [loading, error, closed]);

  useEffect(() => {
    let active = true;
    const matchesApp = (intent: McpAppDeepLinkIntent | null | undefined): intent is McpAppDeepLinkIntent => {
      if (!intent?.server) return false;
      if (intent.server.toLowerCase() !== app.server.toLowerCase()) return false;
      if (intent.toolName && intent.toolName.toLowerCase() !== app.tool.toLowerCase()) return false;
      return true;
    };
    const applyDeepLink = (intent: McpAppDeepLinkIntent) => {
      if (!active) return;
      setActiveDeepLink(intent);
      const current = live.current;
      if (current && (intent.view || intent.tab || intent.params || intent.pluginId || intent.hostId)) {
        void appHostRequest(app.id, "request", {
          conversation_id: conversationId,
          view_id: current.view.viewId,
          method: "ui/update-model-context",
          params: {
            structuredContent: {
              deepLink: {
                ...(intent.view ? { view: intent.view } : {}),
                ...(intent.tab ? { tab: intent.tab } : {}),
                ...(intent.params ? { params: intent.params } : {}),
                ...(intent.pluginId ? { pluginId: intent.pluginId } : {}),
                ...(intent.hostId ? { hostId: intent.hostId } : {}),
              },
            },
          },
        }).catch(() => {});
      }
    };
    void import("../../lib/settings-navigation")
      .then(({ consumePendingMcpAppDeepLink }) => {
        if (!active) return;
        const initial = consumePendingMcpAppDeepLink(matchesApp);
        if (initial) applyDeepLink(initial);
      })
      .catch(() => {});
    const onDeepLink = (event: Event) => {
      const detail = (event as CustomEvent<McpAppDeepLinkIntent | undefined>).detail;
      if (!matchesApp(detail)) return;
      applyDeepLink(detail);
      void import("../../lib/settings-navigation")
        .then(({ consumePendingMcpAppDeepLink }) => {
          consumePendingMcpAppDeepLink(matchesApp);
        })
        .catch(() => {});
    };
    window.addEventListener("mcp-app:deep-link", onDeepLink);
    return () => {
      active = false;
      window.removeEventListener("mcp-app:deep-link", onDeepLink);
    };
  }, [app.id, app.server, app.tool, conversationId, readyHost]);

  const syncHostContext = (sizeOverride?: { width: number; height: number }) => {
    const current = live.current;
    if (!current) return;
    const isFullscreen = Boolean(latest.current.fullscreenContainer);
    const anchor = latest.current.fullscreenContainer || latest.current.inlineContainer || inline.current || current.host;
    const context = appHostContext(current.view, anchor, isFullscreen);
    if (sizeOverride) {
      context.containerDimensions = isFullscreen
        ? { width: sizeOverride.width, height: sizeOverride.height }
        : { width: sizeOverride.width, maxHeight: 600 };
    }
    const dimensions = context.containerDimensions;
    const signature = [
      context.displayMode,
      dimensions && "width" in dimensions ? dimensions.width : "",
      dimensions && "height" in dimensions ? dimensions.height : "",
      dimensions && "maxHeight" in dimensions ? dimensions.maxHeight : "",
      context.theme,
      context.locale,
    ].join(":");
    if (signature === lastContextSignature.current) return;
    lastContextSignature.current = signature;
    current.bridge.setHostContext(context);
  };

  useEffect(() => {
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let theme: MutationObserver | undefined;
    let active: typeof live.current;
    let pendingView: McpAppView | undefined;
    let pendingSandboxId: string | undefined;
    let closePromise: Promise<void> | undefined;
    const failed = (reason: unknown) => {
      if (!disposed) { setError(reason instanceof Error ? reason.message : String(reason)); setLoading(false); }
    };
    const updateContext = () => syncHostContext();
    const close = () => {
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      theme?.disconnect();
      theme = undefined;
      return closePromise ||= (() => {
        if (!active) {
          return (async () => {
            if (pendingSandboxId) await desktop()?.mcpAppSandbox?.release(pendingSandboxId).catch(() => {});
            if (pendingView) await appHostRequest(app.id, "close", { conversation_id: conversationId, view_id: pendingView.viewId }).catch(() => {});
          })();
        }
        const closingActive = active;
        if (live.current === closingActive) live.current = undefined;
        // 1. Hide the body-level overlay synchronously so an unresponsive guest
        //    cannot keep intercepting pointer events or visually occluding content.
        hideOverlayHost(closingActive.host);
        // 2. Dispatch ui/resource-teardown synchronously BEFORE removing host from
        //    DOM or destroying the webview so iframe.contentWindow / webview IPC
        //    is still live when the teardown request is sent.
        let teardownPromise: Promise<unknown>;
        try {
          teardownPromise = Promise.resolve(
            closingActive.bridge.teardownResource({}, { timeout: MCP_APP_TEARDOWN_TIMEOUT_MS }),
          ).catch(() => {});
        } catch {
          teardownPromise = Promise.resolve();
        }
        return (async () => {
          let teardownTimeout: ReturnType<typeof setTimeout> | undefined;
          try {
            await Promise.race([
              teardownPromise,
              new Promise<void>(resolve => {
                teardownTimeout = setTimeout(resolve, MCP_APP_TEARDOWN_TIMEOUT_MS);
              }),
            ]);
          } finally {
            if (teardownTimeout) clearTimeout(teardownTimeout);
            if (live.current === closingActive) live.current = undefined;
            await Promise.resolve().then(() => closingActive.bridge.close()).catch(() => {});
            if (!(closingActive.frame instanceof HTMLIFrameElement)) {
              try {
                (closingActive.frame as McpAppWebview & { destroy?: () => void }).destroy?.();
              } catch {
                // Best-effort guest webview teardown.
              }
            }
            closingActive.host.remove();
            if (closingActive.sandboxId) await desktop()?.mcpAppSandbox?.release(closingActive.sandboxId).catch(() => {});
            await appHostRequest(app.id, "close", { conversation_id: conversationId, view_id: closingActive.view.viewId }).catch(() => {});
          }
        })();
      })();
    };
    lastContextSignature.current = "";
    setReadyHost(null); setInlineHeight(320);
    setError(undefined); setTimedOut(false); setHandshakePhase("opening_view"); setLoading(true); setClosed(false);
    void (async () => {
      const view = await appHostRequest<McpAppView>(app.id, "open", { conversation_id: conversationId });
      if (disposed) {
        await appHostRequest(app.id, "close", { conversation_id: conversationId, view_id: view.viewId });
        return;
      }
      pendingView = view;
      setRawSnapshot({
        toolInput: view.toolInput,
        toolResult: view.toolResult,
        widgetState: view.widgetState,
        frameOrigin: view.frameOrigin,
      });
      setHandshakePhase("preparing_sandbox");
      const host = document.createElement("div");
      host.className = `mc-mcp-app-frame-host${view.prefersBorder ? " mc-mcp-app-bordered" : ""}`;
      host.dataset.mcpAppId = app.id;
      host.dataset.mcpAppOverlay = "true";
      const sandbox = isDesktop() ? await desktop()!.mcpAppSandbox.prepare(view.frameUrl) : undefined;
      pendingSandboxId = sandbox?.id;
      if (disposed) {
        if (sandbox) await desktop()!.mcpAppSandbox.release(sandbox.id);
        await appHostRequest(app.id, "close", { conversation_id: conversationId, view_id: view.viewId });
        return;
      }
      const frame = sandbox ? document.createElement("webview") as McpAppWebview : document.createElement("iframe");
      frame.title = app.title;
      if (sandbox) {
        frame.setAttribute("partition", sandbox.partition);
        frame.setAttribute("webpreferences", "contextIsolation=yes,sandbox=yes,nodeIntegration=no");
        frame.addEventListener("did-fail-load", event => {
          const failure = event as Event & { errorCode: number; errorDescription: string; isMainFrame: boolean };
          if (failure.isMainFrame && failure.errorCode !== -3) failed(new Error(failure.errorDescription));
        });
        frame.addEventListener("render-process-gone", () => failed(new Error("MCP App renderer process has exited")));
      } else {
        const iframe = frame as HTMLIFrameElement;
        iframe.sandbox.add("allow-scripts", "allow-same-origin");
        iframe.referrerPolicy = "no-referrer";
        iframe.allow = "fullscreen *; encrypted-media *; clipboard-write *; camera 'none'; microphone 'none'; geolocation 'none'";
        iframe.allowFullscreen = true;
      }
      frame.style.height = "100%";
      host.appendChild(frame);
      // Mount once into the persistent body-level overlay host so the guest never reparents.
      ensureMcpAppGlobalHost(document).appendChild(host);
      const initialAnchor = latest.current.fullscreenContainer || latest.current.inlineContainer || inline.current || host;
      const bridge = createAppBridge(app, conversationId, view, appHostContext(view, initialAnchor, Boolean(latest.current.fullscreenContainer)));
      active = { host, frame, bridge, view, sandboxId: sandbox?.id }; live.current = active;
      pendingView = undefined; pendingSandboxId = undefined;
      latest.current.onHostReady?.(host, inline.current);
      if (!disposed) setReadyHost(host);
      bridge.oninitialized = () => {
        if (timer) clearTimeout(timer);
        if (!disposed) setHandshakePhase("sending_tool_payload");
        void (async () => {
          await bridge.sendToolInput({ arguments: view.toolInput });
          await bridge.sendToolResult(view.toolResult);
          if (!disposed) {
            setHandshakePhase("ready");
            setLoading(false);
          }
        })().catch(failed);
      };
      bridge.onsizechange = ({ height }) => {
        if (height !== undefined && !disposed) {
          setInlineHeight(Math.max(1, Math.min(height, 600)));
        }
      };
      bridge.onrequestdisplaymode = async ({ mode }) => {
        const next = mode === "fullscreen" && latest.current.onDisplayModeChange ? "fullscreen" : "inline";
        latest.current.onDisplayModeChange?.(next, app);
        return { mode: next };
      };
      bridge.onopenlink = async ({ url }) => {
        const parsed = new URL(url);
        if (parsed.protocol !== "https:") return { isError: true };
        const accepted = await showConfirm({
          title: app.title,
          message: isEn ? `Open this link?\n${url}` : `打开此链接？\n${url}`,
          confirmLabel: isEn ? "Open" : "打开",
        });
        if (!accepted) return { isError: true };
        if (isDesktop()) return { isError: !(await openExternal(url)) };
        return { isError: !window.open(url, "_blank", "noopener,noreferrer") };
      };
      bridge.onmessage = async ({ content }) => {
        if (disposed || view.readOnly || !latest.current.onFollowUpMessage || content.some(block => block.type !== "text")) return { isError: true };
        const text = content.map(block => block.type === "text" ? block.text : "").join("\n");
        const initialWidgetStateJson = view.widgetState !== undefined
          ? JSON.stringify(view.widgetState, null, 2)
          : "{}";
        const decision = await new Promise<{ accepted: boolean; prompt: string; widgetStateChanged: boolean; widgetState?: unknown }>((resolve) => {
          const entry: PendingFollowUpState = { initialPrompt: text, initialWidgetStateJson, resolve };
          pendingFollowUpRef.current = entry;
          setFollowUpPrompt(text);
          setFollowUpWidgetState(initialWidgetStateJson);
          setFollowUpStateOpen(false);
          setPendingFollowUp(entry);
        });
        if (disposed || !decision.accepted || !decision.prompt.trim()) return { isError: true };
        if (decision.widgetStateChanged) {
          try {
            await appHostRequest(app.id, "request", {
              conversation_id: conversationId,
              view_id: view.viewId,
              method: "ui/legacy/set-widget-state",
              params: { state: decision.widgetState },
            });
            if (disposed) return { isError: true };
            await appHostRequest(app.id, "request", {
              conversation_id: conversationId,
              view_id: view.viewId,
              method: "ui/update-model-context",
              params: { structuredContent: { widgetState: decision.widgetState } },
            });
          } catch (reason) {
            if (!disposed) {
              setError(reason instanceof Error ? reason.message : String(reason));
            }
            return { isError: true };
          }
          if (disposed) return { isError: true };
          view.widgetState = decision.widgetState;
          setRawSnapshot((current) => current ? { ...current, widgetState: decision.widgetState } : current);
        }
        return { isError: !await latest.current.onFollowUpMessage(decision.prompt) };
      };
      bridge.ondownloadfile = async ({ contents }) => {
        if (!await showConfirm({
          title: app.title,
          message: isEn ? "Allow this App to download files?" : "允许此 App 下载文件？",
          confirmLabel: isEn ? "Download" : "下载",
        })) return { isError: true };
        for (const item of contents) {
          const resources = item.type === "resource" ? [item.resource] : (await appHostRequest<{ contents: Array<{ uri: string; mimeType?: string; text?: string; blob?: string }> }>(app.id, "request", {
            conversation_id: conversationId, view_id: view.viewId, method: "resources/read", params: { uri: item.uri },
          })).contents;
          for (const resource of resources) {
            const body = "blob" in resource && resource.blob !== undefined
              ? Uint8Array.from(atob(resource.blob), character => character.charCodeAt(0)) : "text" in resource ? resource.text || "" : "";
            const url = URL.createObjectURL(new Blob([body], { type: resource.mimeType || "application/octet-stream" }));
            const anchor = document.createElement("a"); anchor.href = url;
            anchor.download = item.type === "resource_link" ? item.name : resource.uri.split("/").at(-1) || "download";
            anchor.click(); URL.revokeObjectURL(url);
          }
        }
        return {};
      };
      bridge.onrequestteardown = () => { void close().then(() => { if (!disposed) setClosed(true); }).catch(failed); };
      bridge.onloggingmessage = params => console.info(`[MCP App ${app.server}]`, params.data);
      setHandshakePhase("connecting_transport");
      await bridge.connect(sandbox ? new AppWebviewTransport(frame as McpAppWebview) : new AppFrameTransport(frame as HTMLIFrameElement, view.frameOrigin));
      if (disposed) return;
      setHandshakePhase("awaiting_ui_initialize");
      timer = setTimeout(() => {
        if (disposed) return;
        setTimedOut(true);
        failed(new Error(isEn
          ? "MCP App initialization timed out after 5 seconds (waiting for ui/initialize -> ui/notifications/initialized)"
          : "MCP App 初始化超时（5 秒内未完成 ui/initialize → ui/notifications/initialized 握手）"));
      }, MCP_APP_INIT_TIMEOUT_MS);
      theme = new MutationObserver(updateContext); theme.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "lang"] });
      frame.src = sandbox ? sandbox.src : view.frameUrl;
      if (!latest.current.fullscreenContainer && app.displayMode === "fullscreen") latest.current.onDisplayModeChange?.("fullscreen", app);
    })().catch(reason => {
      failed(reason);
      if (!active) void close().catch(error => console.error("MCP App setup teardown", error));
    });
    return () => {
      disposed = true; latest.current.onHostReady?.(null, null);
      const pending = pendingFollowUpRef.current;
      if (pending) {
        pendingFollowUpRef.current = null;
        setPendingFollowUp(null);
        pending.resolve({ accepted: false, prompt: "", widgetStateChanged: false });
      }
      live.current = undefined; void close().catch(reason => console.error("MCP App teardown", reason));
    };
  }, [app.id, conversationId, effectiveReloadNonce]);

  useLayoutEffect(() => {
    const current = live.current;
    if (!current || current.host !== readyHost) return;
    const anchor = fullscreenContainer || inlineContainer || inline.current;
    current.host.classList.toggle("mc-mcp-app-fullscreen", Boolean(fullscreenContainer));
    const detach = attachMcpAppOverlayAnchor(current.host, anchor, {
      fullscreen: Boolean(fullscreenContainer),
      visible: !error && !closed && !showRawOutput,
      onGeometryChange: size => syncHostContext(size),
    });
    syncHostContext();
    return detach;
  }, [readyHost, fullscreenContainer, inlineContainer, error, closed, inlineHeight, showRawOutput]);

  const widgetStateBytes = utf8ByteLength(followUpWidgetState);
  let widgetStateParseError = "";
  let parsedWidgetState: unknown = undefined;
  if (pendingFollowUp) {
    if (widgetStateBytes >= MCP_APP_MAX_WIDGET_STATE_BYTES) {
      widgetStateParseError = isEn
        ? `Widget state exceeds 32 KB limit (${(widgetStateBytes / 1024).toFixed(1)} KB).`
        : `小组件状态超过 32 KB 上限（当前 ${(widgetStateBytes / 1024).toFixed(1)} KB）。`;
    } else if (followUpWidgetState.trim()) {
      try {
        parsedWidgetState = JSON.parse(followUpWidgetState);
      } catch (reason) {
        widgetStateParseError = isEn
          ? `Invalid JSON: ${reason instanceof Error ? reason.message : String(reason)}`
          : `JSON 语法无效：${reason instanceof Error ? reason.message : String(reason)}`;
      }
    }
  }
  const canConfirmFollowUp = Boolean(pendingFollowUp && followUpPrompt.trim() && !widgetStateParseError);
  const settleFollowUp = (accepted: boolean) => {
    const activeFollowUp = pendingFollowUpRef.current ?? pendingFollowUp;
    if (!activeFollowUp) return;
    pendingFollowUpRef.current = null;
    setPendingFollowUp(null);
    activeFollowUp.resolve({
      accepted,
      prompt: followUpPrompt,
      widgetStateChanged: followUpWidgetState !== activeFollowUp.initialWidgetStateJson,
      widgetState: parsedWidgetState,
    });
  };
  settleFollowUpRef.current = settleFollowUp;
  const formattedRawOutput = JSON.stringify(rawSnapshot ?? { server: app.server, tool: app.tool, resourceUri: app.resourceUri }, null, 2);

  const showHeader = !closed && !error && (!loading || Boolean(props.onDisplayModeChange));

  return <div className="mc-mcp-app" data-app-id={app.id}>
    {loading && !closed && !error && (
      <div className="mc-mcp-app-status">
        {isEn ? `Loading ${app.title}…` : `正在加载 ${app.title}…`}
      </div>
    )}
    {error && (
      <div className="mc-mcp-app-status mc-mcp-app-status-error" role="alert" style={{ flexDirection: "column", alignItems: "stretch", gap: "8px" }}>
        <span>{isEn ? `${app.title} could not be displayed: ${error}` : `${app.title} 无法显示：${error}`}</span>
        <div className="mc-mcp-app-status-actions" style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
          <button
            type="button"
            className="mc-mcp-app-action-btn"
            onClick={handleReload}
          >
            <RotateCw size={13} aria-hidden="true" />
            <span>{isEn ? "Try again" : "重试"}</span>
          </button>
          {timedOut && (
            <button
              type="button"
              className="mc-mcp-app-action-btn"
              aria-expanded={timeoutDetailsOpen}
              data-mcp-timeout-details-toggle="true"
              onClick={() => setTimeoutDetailsOpen((value) => !value)}
            >
              {timeoutDetailsOpen ? <ChevronUp size={13} aria-hidden="true" /> : <ChevronDown size={13} aria-hidden="true" />}
              <span>{isEn ? "Timeout details" : "超时诊断详情"}</span>
            </button>
          )}
          <button
            type="button"
            className="mc-mcp-app-action-btn"
            onClick={() => { void import("../../lib/settings-navigation").then(({ openSettings }) => openSettings("connectors", { integrationSearch: app.server })); }}
          >
            <ShieldAlert size={13} aria-hidden="true" />
            <span>{isEn ? "Review permissions" : "检查权限"}</span>
          </button>
          {fullscreenContainer && props.onDisplayModeChange && (
            <button
              type="button"
              className="mc-mcp-app-action-btn"
              onClick={() => props.onDisplayModeChange?.("inline", app)}
            >
              <Minimize2 size={13} aria-hidden="true" />
              <span>{isEn ? "Return inline" : "切回内联"}</span>
            </button>
          )}
        </div>
        {timedOut && timeoutDetailsOpen && (
          <div
            data-mcp-timeout-diagnostics="true"
            style={{
              padding: "8px 10px",
              borderRadius: "8px",
              border: "1px solid var(--border-subtle)",
              background: "var(--surface-base)",
              fontSize: "12px",
              color: "var(--text-secondary)",
              fontFamily: "var(--font-mono)",
            }}
          >
            <div>handshake_phase: {handshakePhase}</div>
            <div>expected_sequence: ui/initialize → ui/notifications/initialized (5000ms)</div>
            <div>server: {app.server} · tool: {app.tool}</div>
            <div>resource_uri: {app.resourceUri}</div>
            {rawSnapshot?.frameOrigin && <div>frame_origin: {rawSnapshot.frameOrigin}</div>}
          </div>
        )}
      </div>
    )}
    {closed && !error && (
      <div className="mc-mcp-app-status mc-mcp-app-status-error">
        <span>{isEn ? `${app.title} was closed.` : `${app.title} 已关闭。`}</span>
        <div className="mc-mcp-app-status-actions">
          <button
            type="button"
            className="mc-mcp-app-action-btn"
            onClick={handleReload}
          >
            <RotateCw size={13} aria-hidden="true" />
            <span>{isEn ? "Reload" : "重新加载"}</span>
          </button>
        </div>
      </div>
    )}
    {error && props.fallback}
    {showHeader && <div className="mc-mcp-app-header">
      {!loading ? <div className="mc-mcp-app-attribution">{app.server} · {app.title}</div> : <span />}
      <div className="mc-mcp-app-header-actions">
        <button
          type="button"
          className="mc-mcp-app-expand"
          title={isEn ? "Back" : "后退"}
          aria-label={isEn ? `Back in ${app.title}` : `${app.title} 后退`}
          disabled={loading || showRawOutput}
          onClick={() => navigateFrameHistory("back")}
        >
          <ChevronLeft size={14} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="mc-mcp-app-expand"
          title={isEn ? "Forward" : "前进"}
          aria-label={isEn ? `Forward in ${app.title}` : `${app.title} 前进`}
          disabled={loading || showRawOutput}
          onClick={() => navigateFrameHistory("forward")}
        >
          <ChevronRight size={14} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="mc-mcp-app-expand"
          title={isEn ? "Toggle raw JSON output" : "切换原始 JSON 输出"}
          aria-label={isEn ? `Raw output for ${app.title}` : `查看 ${app.title} 原始输出`}
          aria-pressed={showRawOutput}
          data-mcp-raw-toggle="true"
          onClick={() => setShowRawOutput((value) => !value)}
        >
          <Code2 size={14} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="mc-mcp-app-expand"
          title={isEn ? "Reload" : "重新加载"}
          aria-label={isEn ? `Reload ${app.title}` : `重新加载 ${app.title}`}
          onClick={handleReload}
        >
          <RotateCw size={14} aria-hidden="true" />
        </button>
        {props.onDisplayModeChange && (
          fullscreenContainer ? (
            <button
              type="button"
              className="mc-mcp-app-expand"
              title={isEn ? "Return to inline" : "切回内联"}
              aria-label={isEn ? `Return ${app.title} to inline` : `切回内联 ${app.title}`}
              onClick={() => props.onDisplayModeChange?.("inline", app)}
            >
              <Minimize2 size={14} aria-hidden="true" />
            </button>
          ) : (
            <button
              type="button"
              className="mc-mcp-app-expand"
              title={isEn ? "Open in side panel" : "在侧面板打开"}
              aria-label={isEn ? `Open ${app.title} in side panel` : `在侧面板打开 ${app.title}`}
              onClick={() => props.onDisplayModeChange?.("fullscreen", app)}
            >
              <Maximize2 size={14} aria-hidden="true" />
            </button>
          )
        )}
      </div>
    </div>}
    {activeDeepLink && !closed && (
      <div
        data-mcp-app-deeplink="true"
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "8px",
          padding: "6px 10px",
          fontSize: "12px",
          borderTop: "1px solid var(--border-subtle)",
          background: "var(--surface-subtle, var(--surface-base))",
          color: "var(--text-secondary)",
        }}
      >
        <span>
          {isEn ? "Deep link" : "深链上下文"}:{" "}
          {[
            activeDeepLink.view ? `view=${activeDeepLink.view}` : "",
            activeDeepLink.tab ? `tab=${activeDeepLink.tab}` : "",
            activeDeepLink.params ? `params=${activeDeepLink.params}` : "",
            activeDeepLink.pluginId ? `plugin=${activeDeepLink.pluginId}` : "",
            activeDeepLink.hostId ? `host=${activeDeepLink.hostId}` : "",
          ].filter(Boolean).join(" · ") || activeDeepLink.server}
        </span>
        <button
          type="button"
          className="mc-mcp-app-action-btn"
          onClick={() => setActiveDeepLink(null)}
        >
          {isEn ? "Dismiss" : "关闭"}
        </button>
      </div>
    )}
    {showRawOutput && !error && !closed && (
      <div
        data-mcp-raw-output="true"
        style={{
          padding: "10px",
          borderTop: "1px solid var(--border-subtle)",
          background: "var(--surface-base)",
          maxHeight: "360px",
          overflow: "auto",
          display: "flex",
          flexDirection: "column",
          gap: "8px",
        }}
      >
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: "12px", color: "var(--text-muted)" }}>
          <span>{isEn ? "Raw MCP tool output" : "原始 MCP 工具输出 (JSON)"}</span>
          <button type="button" className="mc-mcp-app-action-btn" onClick={() => void copyText(formattedRawOutput, isEn ? "Raw JSON output" : "原始 JSON 输出")}>
            <Copy size={12} aria-hidden="true" />
            <span>{isEn ? "Copy JSON" : "复制 JSON"}</span>
          </button>
        </div>
        <pre style={{ margin: 0, fontSize: "11px", fontFamily: "var(--font-mono)", whiteSpace: "pre-wrap", wordBreak: "break-word" }}>
          {formattedRawOutput}
        </pre>
      </div>
    )}
    <div ref={inline} className="mc-mcp-app-inline" style={{ height: `${inlineHeight}px` }} hidden={Boolean(error) || closed || Boolean(fullscreenContainer) || showRawOutput} />
    {pendingFollowUp && createPortal(
      <div
        ref={followUpTrapRef}
        tabIndex={-1}
        role="presentation"
        className="mc-dialog-backdrop mc-service-dialog-backdrop"
        onClick={() => settleFollowUp(false)}
      >
        <form
          role="dialog"
          aria-modal="true"
          aria-labelledby={followUpTitleId}
          className="mc-dialog-panel mc-service-dialog-panel"
          style={{ maxWidth: "520px" }}
          data-mcp-followup-modal="true"
          onClick={(event) => event.stopPropagation()}
          onSubmit={(event) => {
            event.preventDefault();
            if (canConfirmFollowUp) settleFollowUp(true);
          }}
        >
          <h2 id={followUpTitleId} className="mc-service-dialog-title">
            {isEn ? `Confirm follow-up from ${app.title}` : `确认来自 ${app.title} 的追问`}
          </h2>
          <label style={{ display: "flex", flexDirection: "column", gap: "6px", marginBottom: "12px", fontSize: "12px" }}>
            <span style={{ fontWeight: 500 }}>{isEn ? "Follow-up prompt" : "可编辑追问内容 (Prompt)"}</span>
            <textarea
              aria-label={isEn ? "Follow-up prompt" : "追问内容"}
              rows={4}
              value={followUpPrompt}
              onChange={(event) => setFollowUpPrompt(event.target.value)}
              style={{
                width: "100%",
                padding: "8px",
                borderRadius: "8px",
                border: "1px solid var(--border-subtle)",
                background: "var(--surface-base)",
                color: "var(--text-primary)",
                fontSize: "13px",
                resize: "vertical",
              }}
            />
          </label>
          <div style={{ marginBottom: "12px" }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "6px" }}>
              <button
                type="button"
                className="mc-dialog-btn"
                data-variant="ghost"
                aria-expanded={followUpStateOpen}
                style={{ padding: "3px 8px", fontSize: "12px" }}
                onClick={() => setFollowUpStateOpen((value) => !value)}
              >
                {followUpStateOpen ? <ChevronUp size={13} aria-hidden="true" /> : <ChevronDown size={13} aria-hidden="true" />}
                <span>{isEn ? "Widget State (JSON)" : "查看小组件状态 (Widget State JSON)"}</span>
              </button>
              <span
                data-widget-state-bytes={widgetStateBytes}
                style={{
                  fontSize: "11px",
                  fontFamily: "var(--font-mono)",
                  color: widgetStateBytes >= MCP_APP_MAX_WIDGET_STATE_BYTES ? "var(--text-danger, #ef4444)" : "var(--text-muted)",
                }}
              >
                {(widgetStateBytes / 1024).toFixed(1)} KB / 32 KB
              </span>
            </div>
            {followUpStateOpen && (
              <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
                <textarea
                  aria-label={isEn ? "Widget State JSON" : "Widget State JSON"}
                  rows={6}
                  value={followUpWidgetState}
                  onChange={(event) => setFollowUpWidgetState(event.target.value)}
                  style={{
                    width: "100%",
                    padding: "8px",
                    borderRadius: "8px",
                    border: `1px solid ${widgetStateParseError ? "var(--text-danger, #ef4444)" : "var(--border-subtle)"}`,
                    background: "var(--surface-base)",
                    color: "var(--text-primary)",
                    fontSize: "12px",
                    fontFamily: "var(--font-mono)",
                    resize: "vertical",
                  }}
                />
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  {widgetStateParseError
                    ? <span role="alert" style={{ fontSize: "11px", color: "var(--text-danger, #ef4444)" }}>{widgetStateParseError}</span>
                    : <span style={{ fontSize: "11px", color: "var(--text-muted)" }}>{isEn ? "Valid JSON (< 32 KB)" : "JSON 校验通过 (< 32 KB)"}</span>}
                  <button
                    type="button"
                    className="mc-dialog-btn"
                    data-variant="ghost"
                    style={{ padding: "3px 8px", fontSize: "11px" }}
                    onClick={() => setFollowUpWidgetState(pendingFollowUp.initialWidgetStateJson)}
                  >
                    {isEn ? "Reset" : "重置状态"}
                  </button>
                </div>
              </div>
            )}
          </div>
          <div className="mc-service-dialog-actions">
            <button type="button" className="mc-dialog-btn" data-variant="ghost" onClick={() => settleFollowUp(false)}>
              {isEn ? "Cancel" : "取消"}
            </button>
            <button type="submit" className="mc-dialog-btn" data-variant="primary" disabled={!canConfirmFollowUp}>
              {isEn ? "Send follow-up" : "发送追问"}
            </button>
          </div>
        </form>
      </div>,
      document.body,
    )}
  </div>;
}
