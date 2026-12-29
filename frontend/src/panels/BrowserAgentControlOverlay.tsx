import { useCallback, useEffect, useRef, useState } from "react";
import { EyeOff, Hand, MonitorPlay, MousePointer2, PanelRightOpen, PawPrint, PictureInPicture2, RotateCw, X } from "../lib/icons";
import { useI18n } from "../i18n";
import {
  desktop,
  type BrowserUseCursorState,
  type CuaPipPosition,
  type CuaPipState,
} from "../desktop/runtime";
import { useAppStore } from "../stores";
import { pushToast } from "../overlays/ToastContainer";
import { hasActiveFocusTrap, isImeComposingEvent } from "../hooks/useFocusTrap";

export interface BrowserAgentViewportLock {
  width: number;
  height: number;
  locked: boolean;
}

export interface BrowserAgentControlBarProps {
  conversationId: string;
  aiViewport: BrowserAgentViewportLock | null;
  agentControlled: boolean;
  cursorVisible: boolean;
  onAgentReleased: () => void;
}

/**
 * W10FW4-03: Interactive Agent control bar rendered OUTSIDE `surfaceRef` as a sibling
 * above the native WebContentsView so it is never occluded by Electron's native layer.
 */
export function BrowserAgentControlBar({
  conversationId,
  aiViewport,
  agentControlled,
  cursorVisible,
  onAgentReleased,
}: BrowserAgentControlBarProps) {
  const { locale } = useI18n();
  const isEn = locale === "en-US";
  const [releasing, setReleasing] = useState(false);

  const visible = Boolean(agentControlled || aiViewport?.locked || cursorVisible);
  if (!visible) return null;

  const handleRelease = async () => {
    const releaseFn = desktop()?.embeddedBrowser?.releaseAgentControl;
    if (!releaseFn || releasing) return;
    setReleasing(true);
    try {
      await releaseFn({ conversation_id: conversationId });
      onAgentReleased();
      pushToast(isEn ? "Took over browser control" : "已接管浏览器控制权", "success");
    } catch (reason) {
      pushToast(reason instanceof Error ? reason.message : String(reason), "error");
    } finally {
      setReleasing(false);
    }
  };

  return (
    <div
      className="mc-browser-agent-control-bar"
      role="status"
      data-browser-agent-control-bar="true"
    >
      <span className="mc-browser-agent-control-pill">
        <MonitorPlay size={13} aria-hidden="true" />
        <span>{isEn ? "Agent is controlling this page" : "Agent 正在操控此页面"}</span>
        {aiViewport?.locked && (
          <code data-browser-ai-viewport={`${aiViewport.width}x${aiViewport.height}`}>
            {aiViewport.width}×{aiViewport.height}
          </code>
        )}
      </span>
      {desktop()?.embeddedBrowser?.releaseAgentControl && (
        <button
          type="button"
          className="mc-browser-agent-takeover-btn"
          data-browser-takeover-control="true"
          disabled={releasing}
          onClick={() => void handleRelease()}
        >
          <Hand size={13} aria-hidden="true" />
          <span>{isEn ? "Take over" : "接管控制"}</span>
        </button>
      )}
    </div>
  );
}

export interface BrowserAgentCursorLayerProps {
  conversationId: string;
  tabId: string;
  resetSignal?: number;
  onCursorVisibleChange?: (visible: boolean) => void;
}

/**
 * Pure non-interactive (`pointer-events: none`) DOM fallback virtual cursor layer
 * that subscribes to `embeddedBrowser.onCursorState` and ACKs `cursorArrived(moveSequence)`.
 */
export function BrowserAgentCursorLayer({
  conversationId,
  tabId,
  resetSignal = 0,
  onCursorVisibleChange,
}: BrowserAgentCursorLayerProps) {
  const [cursor, setCursor] = useState<BrowserUseCursorState | null>(null);
  const lastAckedSeqRef = useRef<number>(-1);
  const onVisibleChangeRef = useRef(onCursorVisibleChange);
  onVisibleChangeRef.current = onCursorVisibleChange;

  useEffect(() => {
    setCursor(null);
    lastAckedSeqRef.current = -1;
    onVisibleChangeRef.current?.(false);
  }, [conversationId, tabId, resetSignal]);

  useEffect(() => {
    const api = desktop()?.embeddedBrowser;
    if (!api?.onCursorState) return;
    const unsub = api.onCursorState((next) => {
      if (!next) return;
      if (next.conversationId && next.conversationId !== conversationId) return;
      if (next.id && next.id !== tabId) return;
      setCursor(next);
      onVisibleChangeRef.current?.(Boolean(next.visible));

      const moveSequence = Number(next.moveSequence);
      if (
        Number.isInteger(moveSequence)
        && moveSequence >= 0
        && moveSequence !== lastAckedSeqRef.current
        && typeof api.cursorArrived === "function"
      ) {
        lastAckedSeqRef.current = moveSequence;
        const acknowledge = () => {
          void api.cursorArrived?.({
            id: next.id || tabId,
            conversation_id: next.conversationId || conversationId,
            moveSequence,
          }).catch(() => {});
        };
        if (next.animateMovement) {
          window.requestAnimationFrame(acknowledge);
        } else {
          acknowledge();
        }
      }
    });
    return () => {
      unsub?.();
    };
  }, [conversationId, tabId]);

  if (!cursor?.visible) return null;

  return (
    <div
      className="mc-browser-ai-cursor"
      data-browser-ai-cursor="true"
      data-cursor-action={cursor.action || "move"}
      data-move-sequence={cursor.moveSequence}
      data-animated={cursor.animateMovement ? "true" : "false"}
      aria-hidden="true"
      style={{
        transform: `translate3d(${Math.round(cursor.x)}px, ${Math.round(cursor.y)}px, 0)`,
      }}
    >
      <MousePointer2 size={18} className="mc-browser-ai-cursor-glyph" />
      {cursor.label && <span className="mc-browser-ai-cursor-label">{cursor.label}</span>}
    </div>
  );
}

const PIP_POSITION_LABELS: Record<CuaPipPosition, { zh: string; en: string }> = {
  "bottom-right": { zh: "右下角", en: "Bottom right" },
  "bottom-left": { zh: "左下角", en: "Bottom left" },
  "top-right": { zh: "右上角", en: "Top right" },
  "top-left": { zh: "左上角", en: "Top left" },
};

export function BrowserCuaPipControl({
  controlling = true,
  conversationId,
  onPopoverChange,
}: {
  conversationId: string;
  controlling?: boolean;
  onPopoverChange?: (open: boolean) => void;
}) {
  const { locale } = useI18n();
  const isEn = locale === "en-US";
  const pipApi = desktop()?.cuaPip;
  const [state, setState] = useState<CuaPipState | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const closePopover = useCallback(() => {
    setOpen(false);
    triggerRef.current?.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    const api = desktop()?.cuaPip;
    if (!api) return;
    let alive = true;
    void api.getState?.().then((next) => {
      if (alive && next) setState(next);
    }).catch(() => {});
    const unsub = api.onStateChanged?.((next) => {
      if (alive && next) setState(next);
    });
    return () => {
      alive = false;
      unsub?.();
    };
  }, []);

  useEffect(() => {
    onPopoverChange?.(open);
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || isImeComposingEvent(event) || hasActiveFocusTrap()) return;
      const target = event.target instanceof Node ? event.target : null;
      const active = document.activeElement instanceof Node ? document.activeElement : null;
      const inPopover = Boolean((target && rootRef.current?.contains(target)) || (active && rootRef.current?.contains(active)));
      const lostFocus = !active || active === document.body || active === document.documentElement;
      if (!inPopover && !lostFocus) return;
      event.preventDefault();
      event.stopPropagation();
      closePopover();
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [closePopover, onPopoverChange, open]);

  const runPip = useCallback(async (task: () => Promise<CuaPipState | { ok: boolean } | void>) => {
    setBusy(true);
    try {
      const next = await task();
      if (next && typeof next === "object" && "visible" in next) {
        setState(next as CuaPipState);
      }
    } catch (reason) {
      pushToast(reason instanceof Error ? reason.message : String(reason), "error");
    } finally {
      setBusy(false);
    }
  }, []);

  if (!pipApi) return null;
  // A normal page has no computer-use controls. Keep a live preview reachable
  // in its owning conversation, including when its viewport lock is released.
  if (!controlling && !open && !(state?.visible && state.conversationId === conversationId)) return null;

  const visible = Boolean(state?.visible);
  const position: CuaPipPosition = state?.position ?? "bottom-right";
  const positionLabel = isEn ? PIP_POSITION_LABELS[position].en : PIP_POSITION_LABELS[position].zh;
  const hiddenForChat = Boolean(conversationId && state?.hiddenConversations?.includes(conversationId));
  const hiddenGlobally = Boolean(state?.hiddenGlobally);

  const handleMoveToSidebar = () => {
    void runPip(async () => {
      const next = await pipApi.hide();
      const store = useAppStore.getState();
      if (!store.rightPanelOpen) store.toggleRightPanel();
      store.setRightStackTab("browser");
      setOpen(false);
      return next;
    });
  };

  const handleMoveToPet = () => {
    void runPip(async () => {
      if (typeof pipApi.moveToPet === "function") {
        const res = await pipApi.moveToPet({ conversationId });
        setOpen(false);
        return res;
      }
      const next = await pipApi.hide();
      const pets = desktop()?.pets;
      if (pets) {
        try {
          const petState = typeof pets.getState === "function" ? await pets.getState() : null;
          if (!petState?.miniOpen) {
            if (typeof pets.toggleMini === "function") {
              await pets.toggleMini();
            } else if (typeof pets.update === "function") {
              await pets.update({ petVisible: true });
            }
          }
        } catch {
          // Best-effort fallback to pets mini window
        }
      }
      setOpen(false);
      return next;
    });
  };

  return (
    <div ref={rootRef} className="mc-browser-cua-pip-wrap">
      <button
        ref={triggerRef}
        type="button"
        className="mc-browser-cua-pip-trigger"
        data-cua-pip-trigger="true"
        aria-label={isEn ? "Live PiP preview" : "画中画实时预览"}
        title={isEn ? "Computer-use Picture-in-Picture preview" : "电脑操作画中画实时预览"}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-pressed={visible}
        onClick={() => setOpen((prev) => !prev)}
      >
        <PictureInPicture2 size={15} />
      </button>

      {open && (
        <section
          className="mc-browser-cua-pip-popover"
          role="dialog"
          aria-label={isEn ? "Live PiP preview controls" : "画中画实时预览控制"}
          data-cua-pip-popover="true"
        >
          <header className="mc-browser-cua-pip-header">
            <strong>{isEn ? "Live PiP Preview" : "画中画实时预览"}</strong>
            <button type="button" aria-label={isEn ? "Close PiP controls" : "关闭画中画控制"} onClick={closePopover}>
              <X size={13} />
            </button>
          </header>

          <div className="mc-browser-cua-pip-actions">
            <button
              type="button"
              className="mc-browser-cua-pip-primary"
              disabled={busy}
              onClick={() => void runPip(() => (
                visible ? pipApi.hide() : pipApi.show({ conversationId, force: true })
              ))}
            >
              <PictureInPicture2 size={13} />
              <span>{visible ? (isEn ? "Hide PiP window" : "隐藏画中画窗口") : (isEn ? "Show PiP window" : "显示画中画窗口")}</span>
            </button>

            <button
              type="button"
              data-cua-pip-position={position}
              disabled={busy}
              onClick={() => void runPip(() => pipApi.togglePosition())}
            >
              <RotateCw size={13} />
              <span>{isEn ? `Corner: ${positionLabel}` : `停靠位置：${positionLabel}`}</span>
            </button>

            <button
              type="button"
              data-cua-pip-move-sidebar="true"
              disabled={busy}
              onClick={handleMoveToSidebar}
            >
              <PanelRightOpen size={13} />
              <span>{isEn ? "Move to sidebar" : "移至侧栏"}</span>
            </button>

            <button
              type="button"
              data-cua-pip-move-pet="true"
              disabled={busy}
              onClick={handleMoveToPet}
            >
              <PawPrint size={13} />
              <span>{isEn ? "Send to pet" : "发往宠物"}</span>
            </button>

            {conversationId && (
              <button
                type="button"
                role="switch"
                aria-checked={hiddenForChat}
                disabled={busy}
                onClick={() => void runPip(() => pipApi.setHiddenForChat(conversationId, !hiddenForChat))}
              >
                <EyeOff size={13} />
                <span>{isEn ? "Hide for this chat" : "本对话禁用画中画"}</span>
              </button>
            )}

            <button
              type="button"
              role="switch"
              aria-checked={hiddenGlobally}
              disabled={busy}
              onClick={() => void runPip(() => pipApi.setHiddenGlobally(!hiddenGlobally))}
            >
              <EyeOff size={13} />
              <span>{isEn ? "Hide PiP globally" : "全局隐藏画中画"}</span>
            </button>
          </div>
        </section>
      )}
    </div>
  );
}
