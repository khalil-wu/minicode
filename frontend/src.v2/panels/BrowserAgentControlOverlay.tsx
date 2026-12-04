import { useCallback, useEffect, useRef, useState } from "react";
import { EyeOff, Hand, MonitorPlay, MousePointer2, PictureInPicture2, RotateCw, X } from "../lib/icons";
import { useI18n } from "../i18n";
import {
  desktop,
  type BrowserUseCursorState,
  type CuaPipPosition,
  type CuaPipState,
} from "../desktop/runtime";
import { pushToast } from "../overlays/ToastContainer";

export interface BrowserAgentViewportLock {
  width: number;
  height: number;
  locked: boolean;
}

export interface BrowserAgentCursorOverlayProps {
  conversationId: string;
  tabId: string;
  aiViewport: BrowserAgentViewportLock | null;
  agentControlled: boolean;
  onAgentReleased: () => void;
}

export function BrowserAgentCursorOverlay({
  conversationId,
  tabId,
  aiViewport,
  agentControlled,
  onAgentReleased,
}: BrowserAgentCursorOverlayProps) {
  const { locale } = useI18n();
  const isEn = locale === "en-US";
  const [cursor, setCursor] = useState<BrowserUseCursorState | null>(null);
  const [releasing, setReleasing] = useState(false);
  const lastAckedSeqRef = useRef<number>(-1);

  useEffect(() => {
    setCursor(null);
    lastAckedSeqRef.current = -1;
  }, [conversationId, tabId]);

  useEffect(() => {
    const api = desktop()?.embeddedBrowser;
    if (!api?.onCursorState) return;
    const unsub = api.onCursorState((next) => {
      if (!next) return;
      if (next.conversationId && next.conversationId !== conversationId) return;
      if (next.id && next.id !== tabId) return;
      setCursor(next);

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

  const handleRelease = async () => {
    const releaseFn = desktop()?.embeddedBrowser?.releaseAgentControl;
    if (!releaseFn || releasing) return;
    setReleasing(true);
    try {
      await releaseFn({ conversation_id: conversationId });
      setCursor(null);
      onAgentReleased();
      pushToast(isEn ? "Took over browser control" : "已接管浏览器控制权", "success");
    } catch (reason) {
      pushToast(reason instanceof Error ? reason.message : String(reason), "error");
    } finally {
      setReleasing(false);
    }
  };

  const showControlBar = Boolean(agentControlled || aiViewport?.locked || cursor?.visible);
  const showCursor = Boolean(cursor?.visible);

  if (!showControlBar && !showCursor) return null;

  return (
    <>
      {showControlBar && (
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
      )}

      {showCursor && cursor && (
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
      )}
    </>
  );
}

const PIP_POSITION_LABELS: Record<CuaPipPosition, { zh: string; en: string }> = {
  "bottom-right": { zh: "右下角", en: "Bottom right" },
  "bottom-left": { zh: "左下角", en: "Bottom left" },
  "top-right": { zh: "右上角", en: "Top right" },
  "top-left": { zh: "左上角", en: "Top left" },
};

export function BrowserCuaPipControl({
  conversationId,
  onPopoverChange,
}: {
  conversationId: string;
  onPopoverChange?: (open: boolean) => void;
}) {
  const { locale } = useI18n();
  const isEn = locale === "en-US";
  const pipApi = desktop()?.cuaPip;
  const [state, setState] = useState<CuaPipState | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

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
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [onPopoverChange, open]);

  const runPip = useCallback(async (task: () => Promise<CuaPipState | void>) => {
    setBusy(true);
    try {
      const next = await task();
      if (next && typeof next === "object") setState(next);
    } catch (reason) {
      pushToast(reason instanceof Error ? reason.message : String(reason), "error");
    } finally {
      setBusy(false);
    }
  }, []);

  if (!pipApi) return null;

  const visible = Boolean(state?.visible);
  const position: CuaPipPosition = state?.position ?? "bottom-right";
  const positionLabel = isEn ? PIP_POSITION_LABELS[position].en : PIP_POSITION_LABELS[position].zh;
  const hiddenForChat = Boolean(conversationId && state?.hiddenConversations?.includes(conversationId));
  const hiddenGlobally = Boolean(state?.hiddenGlobally);

  return (
    <div ref={rootRef} className="mc-browser-cua-pip-wrap">
      <button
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
            <button type="button" aria-label={isEn ? "Close PiP controls" : "关闭画中画控制"} onClick={() => setOpen(false)}>
              <X size={13} />
            </button>
          </header>

          <div className="mc-browser-cua-pip-actions">
            <button
              type="button"
              className="mc-browser-cua-pip-primary"
              disabled={busy}
              onClick={() => void runPip(() => (
                visible ? pipApi.hide() : pipApi.show({ conversationId })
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
