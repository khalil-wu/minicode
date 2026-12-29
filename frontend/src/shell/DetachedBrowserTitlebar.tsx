import { useEffect, useState, useSyncExternalStore, type CSSProperties } from "react";
import { ThreadBubbleIcon } from "../components/ThreadBubbleIcon";
import { Tip } from "../components/Tooltip";
import { getMacTitlebarInset, isMacDesktop } from "../desktop/platform";
import { desktop, type DesktopWindowState } from "../desktop/runtime";
import { useI18n } from "../i18n";
import { useAppStore } from "../stores";
import { isNewChatPlaceholder } from "./conversation-title";
import { DesktopWindowControls } from "./DesktopWindowControls";
import { PinWindowIcon, RestoreWindowIcon } from "./DetachedWindowIcons";
import "./DetachedBrowserTitlebar.css";

type Action = "focus" | "pin" | "restore";

const controlsOverlay = () => (navigator as Navigator & { windowControlsOverlay?: EventTarget & { visible: boolean } }).windowControlsOverlay;
const hasOverlay = () => controlsOverlay()?.visible === true;
function watchOverlay(notify: () => void) {
  const overlay = controlsOverlay();
  overlay?.addEventListener("geometrychange", notify);
  return () => overlay?.removeEventListener("geometrychange", notify);
}

// Codex 26.1218.102019, 860372.ef7d37dcc3.js F/H and 509236 DWFW.P.
export function DetachedBrowserTitlebar({ title, restore }: { title: string; restore?: () => Promise<boolean> }) {
  const { t, locale } = useI18n();
  const english = locale === "en-US";
  const sourceId = window.__MINICODE_RUNTIME__?.initialNavigation?.conversationId;
  const sourceTitle = useAppStore(state => {
    const source = state.conversations.find(item => item.id === (sourceId || state.conversationId));
    return !source || isNewChatPlaceholder(source) ? t("新聊天") : source.title.trim() || t("新聊天");
  });
  const [pending, setPending] = useState({ focus: false, pin: false, restore: false });
  const [failed, setFailed] = useState<Action | null>(null);
  const [state, setState] = useState<DesktopWindowState>(() => ({
    isFocused: true, isMaximized: false, isFullScreen: Boolean(window.matchMedia?.("(display-mode: fullscreen)").matches), zoomFactor: 1,
  }));
  useEffect(() => {
    const controls = desktop()?.windowControls;
    if (!controls) return;
    let current = true;
    const update = (next: DesktopWindowState) => setState(previous => ({
      ...next, isAlwaysOnTop: next.isAlwaysOnTop ?? previous.isAlwaysOnTop ?? false,
    }));
    const unsubscribe = controls.onStateChanged(next => { current = false; update(next); });
    void controls.getState().then(next => { if (current) update(next); }).catch(() => {});
    return () => { current = false; unsubscribe(); };
  }, []);
  useEffect(() => {
    void desktop()?.windowControls.setTitle?.(title).catch(() => {});
  }, [title]);

  const pinned = Boolean(state.isAlwaysOnTop);
  const run = async (action: Action) => {
    setPending(previous => ({ ...previous, [action]: true }));
    setFailed(null);
    try {
      const controls = desktop()?.windowControls;
      if (action === "pin") {
        // This IPC returns the resulting state. False confirms a successful unpin.
        const next = await controls?.setAlwaysOnTop?.(!pinned);
        if (next === !pinned) setState(previous => ({ ...previous, isAlwaysOnTop: next }));
        else setFailed(action);
      } else if (!await (action === "focus" ? controls?.focusSource?.() : restore?.())) {
        setFailed(action);
      }
    } catch {
      setFailed(action);
    } finally {
      setPending(previous => ({ ...previous, [action]: false }));
    }
  };
  const error = failed && {
    focus: english ? "Couldn’t show chat" : "无法显示聊天",
    pin: english ? "Couldn’t change window order" : "无法更改窗口置顶状态",
    restore: english ? "Couldn’t return this tab to the main window" : "无法将此标签页移回主窗口",
  }[failed];
  const pin = english ? "Keep window on top" : "保持窗口置顶";
  const unpin = english ? "Stop keeping window on top" : "取消窗口置顶";
  const restoreLabel = english ? "Restore to main window" : "还原到主窗口";
  const platform = desktop()?.platformInfo?.platform;
  const mac = isMacDesktop();
  const overlay = useSyncExternalStore(watchOverlay, hasOverlay, () => false);
  const actions = <>
    {state.isAlwaysOnTop != null && typeof desktop()?.windowControls.setAlwaysOnTop === "function" && (
      <Tip side="bottom" content={pinned ? unpin : pin}>
        <button type="button" className="mc-panel-toolbar-button" data-browser-always-on-top="true" data-state={pinned ? "open" : "closed"}
          aria-label={pin} aria-pressed={pinned} disabled={pending.pin} onClick={() => void run("pin")}>
          <PinWindowIcon />
        </button>
      </Tip>
    )}
    <Tip side="bottom" content={restoreLabel}>
      <button type="button" className="mc-panel-toolbar-button" data-browser-move-to-sidebar="true"
        aria-label={restoreLabel} disabled={!restore || pending.restore} onClick={() => void run("restore")}>
        <RestoreWindowIcon />
      </button>
    </Tip>
  </>;
  const inset = mac ? getMacTitlebarInset(navigator.userAgent, state.isFullScreen) / (state.zoomFactor || 1) : 0;
  return (
    <header className="mc-detached-titlebar" data-window-titlebar="true" dir="ltr"
      data-window-controls-right={overlay && !mac || undefined}
      style={{ "--detached-window-inset": `${inset}px` } as CSSProperties}>
      {platform === "win32" && actions}
      <span className="mc-detached-page-title" title={title}>{title}</span>
      {error && <span role="status" title={error}>{error}</span>}
      <Tip side="bottom" content={english ? "Focus chat" : "聚焦聊天"}>
        <button type="button" className="mc-panel-toolbar-button" data-browser-focus-source="true"
          disabled={pending.focus || pending.restore} onClick={() => void run("focus")}>
          <ThreadBubbleIcon />
          <span>{sourceTitle}</span>
        </button>
      </Tip>
      {platform !== "win32" && actions}
      {!mac && !overlay && <DesktopWindowControls windowMaximized={state.isMaximized} />}
    </header>
  );
}
