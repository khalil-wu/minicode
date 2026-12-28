import { useMemo } from "react";
import { AlertTriangle, ExternalLink, Globe, X } from "../lib/icons";
import { useI18n } from "../i18n";
import { openWebInBrowser, resumeBrowserTab } from "../chat/open-web-in-browser";
import { useStandaloneRouteStore } from "../lib/standalone-routes";
import { useAppStore } from "../stores";

export interface BrowserHandoffPageProps {
  threadId?: string;
  tabId?: string;
  connectionThreadId?: string;
  url?: string;
  title?: string;
  onClose?: () => void;
}

export function BrowserHandoffPage({
  threadId,
  tabId,
  connectionThreadId,
  url,
  title,
  onClose,
}: BrowserHandoffPageProps) {
  const { locale } = useI18n();
  const isEn = locale === "en-US";
  const closeStandaloneRoute = useStandaloneRouteStore((s) => s.closeStandaloneRoute);
  const conversations = useAppStore((s) => s.conversations);

  const effectiveThreadId = threadId || connectionThreadId || "";
  const matchedConversation = useMemo(
    () => (effectiveThreadId ? conversations.find((c) => c.id === effectiveThreadId) : undefined),
    [conversations, effectiveThreadId],
  );

  const safeUrl = useMemo(() => {
    if (!url) return "";
    try {
      const parsed = new URL(url);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") return parsed.href;
    } catch {
      return "";
    }
    return "";
  }, [url]);

  const isValidHandoff = Boolean(effectiveThreadId || tabId || safeUrl);

  const handleClose = () => {
    if (onClose) onClose();
    else closeStandaloneRoute();
  };

  const handleContinueInChat = () => {
    const state = useAppStore.getState();
    if (effectiveThreadId) {
      state.requestConversationSwitch(effectiveThreadId);
    }
    handleClose();
  };

  const handleOpenInBrowser = () => {
    const state = useAppStore.getState();
    if (tabId) {
      const resumed = resumeBrowserTab(tabId, safeUrl || undefined, effectiveThreadId || undefined);
      if (!resumed && safeUrl) {
        openWebInBrowser(safeUrl, { disposition: "new-tab" });
      }
    } else if (safeUrl) {
      openWebInBrowser(safeUrl, { disposition: "new-tab" });
    } else {
      state.setRightStackTab("browser");
      if (!state.rightPanelOpen) state.toggleRightPanel();
    }
    handleClose();
  };

  return (
    <div
      data-testid="browser-handoff-page"
      data-handoff-valid={isValidHandoff ? "true" : "false"}
      style={{
        position: "fixed",
        inset: 0,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: 24,
        background: "var(--bg-primary)",
        zIndex: 9060,
      }}
    >
      <section
        aria-label={isEn ? "Browser handoff" : "浏览器交接页面"}
        className="settings-card"
        style={{ width: "min(520px, 100%)", padding: 24, display: "grid", gap: 14 }}
      >
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            {isValidHandoff ? <Globe size={18} /> : <AlertTriangle size={18} />}
            <h1 style={{ margin: 0, fontSize: 18 }}>
              {isValidHandoff
                ? (isEn ? "Continue in MiniCode" : "在 MiniCode 中继续")
                : (isEn ? "Link unavailable" : "链接不可用")}
            </h1>
          </div>
          <button
            type="button"
            className="settings-icon-button"
            aria-label={isEn ? "Close" : "关闭"}
            onClick={handleClose}
          >
            <X size={16} />
          </button>
        </div>

        {!isValidHandoff ? (
          <p style={{ margin: 0, fontSize: 13, color: "var(--text-secondary)" }} data-testid="browser-handoff-unavailable">
            {isEn
              ? "This browser handoff link is missing a valid thread, tab, or web URL parameter."
              : "该浏览器交接链接缺少有效的会话、标签页或网址参数，无法恢复上下文。"}
          </p>
        ) : (
          <>
            <div style={{ display: "grid", gap: 6, fontSize: 13, color: "var(--text-secondary)" }}>
              {title && <div><strong>{title}</strong></div>}
              {safeUrl && <div style={{ wordBreak: "break-all" }}>{safeUrl}</div>}
              {effectiveThreadId && (
                <div>
                  {isEn ? "Linked chat: " : "关联对话："}
                  <span>{matchedConversation?.title || effectiveThreadId}</span>
                </div>
              )}
              {tabId && (
                <div>
                  {isEn ? "Browser tab ID: " : "浏览器标签 ID："}
                  <code>{tabId}</code>
                </div>
              )}
            </div>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              {effectiveThreadId && (
                <button
                  type="button"
                  className="settings-action-button"
                  data-testid="browser-handoff-continue-chat"
                  onClick={handleContinueInChat}
                >
                  {isEn ? "Continue in chat" : "回到关联聊天"}
                </button>
              )}
              {(tabId || safeUrl) && (
                <button
                  type="button"
                  className="settings-action-button"
                  data-testid="browser-handoff-open-browser"
                  onClick={handleOpenInBrowser}
                >
                  <ExternalLink size={14} /> {isEn ? "Open in embedded browser" : "在内置浏览器中打开"}
                </button>
              )}
            </div>
          </>
        )}
      </section>
    </div>
  );
}
