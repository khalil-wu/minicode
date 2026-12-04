import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { AppBridge } from "@modelcontextprotocol/ext-apps/app-bridge";
import { Maximize2, Minimize2, RotateCw } from "../../lib/icons";
import { useI18n } from "../../i18n";
import { desktop, isDesktop, openExternal } from "../../desktop/runtime";
import { showConfirm } from "../../overlays/DialogService";
import type { McpAppReceipt } from "../../protocol/mcp-app-types";
import { attachMcpAppOverlayAnchor, ensureMcpAppGlobalHost, hideOverlayHost } from "./app-container";
import { AppFrameTransport, AppWebviewTransport, appHostContext, appHostRequest, createAppBridge, type McpAppView, type McpAppWebview } from "./app-host";
import "./mcp-apps.css";

const MCP_APP_TEARDOWN_TIMEOUT_MS = 500;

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
  const [loading, setLoading] = useState(true);
  const [closed, setClosed] = useState(false);
  const [localReloadNonce, setLocalReloadNonce] = useState(0);
  const effectiveReloadNonce = reloadNonce + localReloadNonce;
  const handleReload = () => {
    setLocalReloadNonce(value => value + 1);
  };

  useEffect(() => {
    latest.current.onStateChange?.({ loading, error, closed });
  }, [loading, error, closed]);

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
      if (active) {
        // Hide and detach the body-level overlay synchronously so an unresponsive
        // guest can never keep intercepting pointer events across thread/panel closes.
        hideOverlayHost(active.host);
        active.host.remove();
        if (live.current === active) live.current = undefined;
      }
      return closePromise ||= (async () => {
        if (!active) {
          if (pendingSandboxId) await desktop()!.mcpAppSandbox.release(pendingSandboxId).catch(() => {});
          if (pendingView) await appHostRequest(app.id, "close", { conversation_id: conversationId, view_id: pendingView.viewId }).catch(() => {});
          return;
        }
        const closingActive = active;
        let teardownTimeout: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            Promise.resolve()
              .then(() => closingActive.bridge.teardownResource({}, { timeout: MCP_APP_TEARDOWN_TIMEOUT_MS }))
              .catch(() => {}),
            new Promise<void>(resolve => {
              teardownTimeout = setTimeout(resolve, MCP_APP_TEARDOWN_TIMEOUT_MS);
            }),
          ]);
        } finally {
          if (teardownTimeout) clearTimeout(teardownTimeout);
          if (live.current === closingActive) live.current = undefined;
          await Promise.resolve().then(() => closingActive.bridge.close()).catch(() => {});
          closingActive.host.remove();
          if (closingActive.sandboxId) await desktop()!.mcpAppSandbox.release(closingActive.sandboxId).catch(() => {});
          await appHostRequest(app.id, "close", { conversation_id: conversationId, view_id: closingActive.view.viewId }).catch(() => {});
        }
      })();
    };
    lastContextSignature.current = "";
    setReadyHost(null); setInlineHeight(320);
    setError(undefined); setLoading(true); setClosed(false);
    void (async () => {
      const view = await appHostRequest<McpAppView>(app.id, "open", { conversation_id: conversationId });
      if (disposed) {
        await appHostRequest(app.id, "close", { conversation_id: conversationId, view_id: view.viewId });
        return;
      }
      pendingView = view;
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
        void (async () => {
          await bridge.sendToolInput({ arguments: view.toolInput });
          await bridge.sendToolResult(view.toolResult);
          if (!disposed) setLoading(false);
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
        if (view.readOnly || !latest.current.onFollowUpMessage || content.some(block => block.type !== "text")) return { isError: true };
        const text = content.map(block => block.type === "text" ? block.text : "").join("\n");
        if (!await showConfirm({ title: app.title, message: text, confirmLabel: isEn ? "Send message" : "发送消息" })) return { isError: true };
        return { isError: !await latest.current.onFollowUpMessage(text) };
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
      await bridge.connect(sandbox ? new AppWebviewTransport(frame as McpAppWebview) : new AppFrameTransport(frame as HTMLIFrameElement, view.frameOrigin));
      timer = setTimeout(() => failed(new Error("MCP App initialization timed out after 20 seconds")), 20_000);
      theme = new MutationObserver(updateContext); theme.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "lang"] });
      frame.src = sandbox ? sandbox.src : view.frameUrl;
      if (!latest.current.fullscreenContainer && app.displayMode === "fullscreen") latest.current.onDisplayModeChange?.("fullscreen", app);
    })().catch(reason => {
      failed(reason);
      if (!active) void close().catch(error => console.error("MCP App setup teardown", error));
    });
    return () => {
      disposed = true; latest.current.onHostReady?.(null, null);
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
      visible: !error && !closed,
      onGeometryChange: size => syncHostContext(size),
    });
    syncHostContext();
    return detach;
  }, [readyHost, fullscreenContainer, inlineContainer, error, closed, inlineHeight]);

  const showHeader = !closed && !error && (!loading || Boolean(props.onDisplayModeChange));

  return <div className="mc-mcp-app" data-app-id={app.id}>
    {loading && !closed && !error && (
      <div className="mc-mcp-app-status">
        {isEn ? `Loading ${app.title}…` : `正在加载 ${app.title}…`}
      </div>
    )}
    {error && (
      <div className="mc-mcp-app-status mc-mcp-app-status-error" role="alert">
        <span>{isEn ? `${app.title} could not be displayed: ${error}` : `${app.title} 无法显示：${error}`}</span>
        <div className="mc-mcp-app-status-actions">
          <button
            type="button"
            className="mc-mcp-app-action-btn"
            onClick={handleReload}
          >
            <RotateCw size={13} aria-hidden="true" />
            <span>{isEn ? "Try again" : "重试"}</span>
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
    <div ref={inline} className="mc-mcp-app-inline" style={{ height: `${inlineHeight}px` }} hidden={Boolean(error) || closed || Boolean(fullscreenContainer)} />
  </div>;
}
