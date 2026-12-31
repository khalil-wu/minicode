import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { BrowserCommentEditor } from "./BrowserCommentEditor";
import { BrowserCommentAdjustments } from "./BrowserCommentAdjustments";
import { useBrowserCommentAdjustments } from "./use-browser-comment-adjustments";
import { useBrowserCommentView } from "./use-browser-comment-view";
import { isMacShortcutPlatform } from "../lib/shortcut-context";
import type { BrowserCommentDelivery } from "../chat/browser-comment-submit";
import { ArrowUp, Crosshair, LoaderCircle, MessageSquarePlus, RefreshCw, Scan, Trash2, X } from "../lib/icons";
import { useI18n } from "../i18n";
import {
  desktop,
  onEmbeddedBrowserEvent,
  type BrowserCommentOverlaySession,
  type BrowserOverlayAnchor,
  type BrowserSavedComment,
} from "../desktop/runtime";
import { pushToast } from "../overlays/ToastContainer";

export interface BrowserCommentOverlayProps {
  conversationId: string;
  tabId: string;
  stage: RefObject<HTMLElement | null>;
  navigationGeneration?: number;
  markerRequest: RefObject<string | null>;
  url: string;
  canSubmitToChat: boolean;
  inline?: boolean;

  initialSelection?: {
    anchors: Partial<BrowserOverlayAnchor>[];
    viewport: { width: number; height: number };
    text: string;
  };
  onPickElement: () => Promise<BrowserOverlayAnchor | null>;
  onPickRegion: () => Promise<BrowserOverlayAnchor | null>;
  onSubmitComment: (comment: BrowserSavedComment, mode: BrowserCommentDelivery) => Promise<void> | void;
  onClose: () => void;
}

export function BrowserCommentOverlay({
  conversationId,
  tabId,
  stage,
  navigationGeneration,
  markerRequest,
  url,
  canSubmitToChat,
  inline = false,

  initialSelection,
  onPickElement,
  onPickRegion,
  onSubmitComment,
  onClose,
}: BrowserCommentOverlayProps) {
  const { locale, t, formatMessage } = useI18n();
  const isEn = locale === "en-US";
  const [session, setSession] = useState<BrowserCommentOverlaySession | null>(null);
  const [savedComments, setSavedComments] = useState<BrowserSavedComment[]>([]);
  const [draftText, setDraftText] = useState("");
  const [manualSelector, setManualSelector] = useState("");
  const tweaks = useBrowserCommentAdjustments({ conversationId, tabId, navigationGeneration, session, inline });
  const [busy, setBusy] = useState<string | null>("opening");
  const [error, setError] = useState("");
  const finalizing = useRef(false);
  // zaJQ.K (49173, 88952:10859) warns once per failed capture without
  // disabling the editor or treating a text-only comment as a failed send.
  const warnedScreenshot = useRef<string>();
  useEffect(() => {
    if (!inline || !session || session.editCommentId || session.previewDataUrl !== null
      || !session.primaryAnchor.rect || warnedScreenshot.current === session.sessionId) return;
    warnedScreenshot.current = session.sessionId;
    pushToast(formatMessage({ id: "browserSidebarCommentOverlay.snapshotFailed" }), "error");
  }, [formatMessage, inline, session]);

  const callOverlay = useCallback(async (payload: Omit<Parameters<NonNullable<NonNullable<ReturnType<typeof desktop>>["embeddedBrowser"]["commentOverlay"]>>[0], "id" | "conversationId" | "expectedUrl">) => {
    const fn = desktop()?.embeddedBrowser?.commentOverlay;
    if (!fn) throw new Error(isEn ? "Comment overlay IPC is unavailable." : "当前环境不支持页面评论气泡 IPC。");
    const result = await fn({ id: tabId, conversationId, expectedUrl: url, navigationGeneration, ...payload });
    if (result?.sourceUnavailable) throw new Error(isEn ? "The source chat is unavailable. Your comment is still here." : "原聊天窗口不可用，已保留评论。");
    if (result?.ok === false) throw new Error(isEn ? "The page changed. Select the target again." : "浏览器页面已经变化，请重新选择批注位置。");
    return result;
  }, [conversationId, isEn, navigationGeneration, tabId, url]);

  // 49173 zaJQ.j receives anchorState.anchor plus additionalAnchors and the
  // body from the original selection. Read it only when opening the editor.
  const [selection] = useState(initialSelection);
  useEffect(() => {
    let active = true;
    let receivedSession = false;
    const restore = (next: BrowserCommentOverlaySession) => {
      if (!active || next.url !== url) return;
      setSession(next);
      setDraftText(next.text || "");
    };
    const unsubscribe = onEmbeddedBrowserEvent((event) => {
      if (event.id !== tabId || event.conversationId !== conversationId || event.url !== url || event.navigationGeneration !== navigationGeneration) return;
      if (event.fromMarker && event.markerRequestId !== markerRequest.current) return;
      if (event.type === "comment-overlay-opened" || event.type === "comment-overlay-updated") {
        if (!event.commentOverlay || event.commentOverlay.url !== url) return;
        receivedSession = true;
        restore(event.commentOverlay);
      } else if (event.type === "comment-overlay-saved" || event.type === "comment-overlay-direct-submit") {
        if (Array.isArray(event.comments)) setSavedComments(event.comments);
        setSession((cur) => (cur && event.comment && cur.sessionId === event.comment.id ? null : cur));
      } else if (event.type === "comment-overlay-deleted") {
        if (Array.isArray(event.comments)) setSavedComments(event.comments);
        setSession(cur => cur && event.commentId && cur.editCommentId === event.commentId
          ? { ...cur, editCommentId: undefined } : cur);
      } else if (event.type === "comment-overlay-closed") {
        setSession((cur) => (cur && (!event.sessionId || cur.sessionId === event.sessionId) ? null : cur));
      }
    });
    const resumeOrOpen = async () => {
      const res = await callOverlay({ action: "list" });
      if (!active || receivedSession) return;
      const sessions = Array.isArray(res.sessions) ? res.sessions as BrowserCommentOverlaySession[] : [];
      const comments = Array.isArray(res.comments) ? res.comments as BrowserSavedComment[] : [];
      setSavedComments(comments.filter(comment => comment.url === url));
      const latest = sessions.filter(item => item.url === url).at(-1);
      if (latest) return restore(latest);
      if (!selection?.anchors.length) return;
      const [primaryAnchor, ...additionalAnchors] = selection.anchors;
      const opened = await callOverlay({
        action: "open", primaryAnchor, additionalAnchors, text: selection.text, viewport: selection.viewport,
      });
      if (!receivedSession && typeof opened.sessionId === "string") restore(opened as unknown as BrowserCommentOverlaySession);
    };
    void resumeOrOpen().catch(() => {
      if (active) setError(isEn ? "Couldn’t open the comment. Try again." : "无法打开评论，请重试。");
    }).finally(() => { if (active) setBusy(null); });
    return () => {
      active = false;
      unsubscribe?.();
    };
  }, [callOverlay, conversationId, isEn, markerRequest, navigationGeneration, selection, tabId, url]);

  const openOrAddAnchor = async (picker: "element" | "region") => {
    setBusy(picker);
    setError("");
    try {
      const picked = picker === "element" ? await onPickElement() : await onPickRegion();
      if (!picked) return;
      if (!session) {
        const opened = await callOverlay({ action: "open", primaryAnchor: picked, text: draftText });
        if (opened && typeof opened.sessionId === "string") {
          setSession(opened as unknown as BrowserCommentOverlaySession);
        }
      } else {
        const updated = await callOverlay({ action: "add-anchor", sessionId: session.sessionId, anchor: picked });
        if (updated && typeof updated.sessionId === "string") {
          setSession(updated as unknown as BrowserCommentOverlaySession);
        }
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(null);
    }
  };

  const openFromManualSelector = async () => {
    const selector = manualSelector.trim();
    if (!selector) return;
    setBusy("selector");
    setError("");
    try {
      const anchor: Partial<BrowserOverlayAnchor> = { id: `sel-${Date.now().toString(36)}`, selector, text: selector };
      if (!session) {
        const opened = await callOverlay({ action: "open", primaryAnchor: anchor, text: draftText });
        if (opened && typeof opened.sessionId === "string") {
          setSession(opened as unknown as BrowserCommentOverlaySession);
        }
      } else {
        const updated = await callOverlay({ action: "add-anchor", sessionId: session.sessionId, anchor });
        if (updated && typeof updated.sessionId === "string") {
          setSession(updated as unknown as BrowserCommentOverlaySession);
        }
      }
      setManualSelector("");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(null);
    }
  };

  const handleDraftChange = (nextText: string) => {
    setDraftText(nextText);
    if (session) {
      void callOverlay({ action: "update-text", sessionId: session.sessionId, text: nextText }).catch(() => {});
    }
  };

  const handleHoverAnchor = (anchor: BrowserOverlayAnchor | null) => {
    if (anchor) {
      void callOverlay({ action: "hover-anchor", anchor }).catch(() => {});
    } else {
      void callOverlay({ action: "clear-highlight" }).catch(() => {});
    }
  };

  const handleRemoveAnchor = async (anchor: BrowserOverlayAnchor) => {
    if (!session) return;
    setError("");
    try {
      const updated = await callOverlay({
        action: "remove-anchor",
        sessionId: session.sessionId,
        anchorId: anchor.id,
        selector: anchor.selector,
      });
      if (updated && typeof updated.sessionId === "string") {
        setSession(updated as unknown as BrowserCommentOverlaySession);
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    }
  };

  const handleRefreshPreview = async () => {
    if (!session) return;
    setBusy("preview");
    setError("");
    try {
      const updated = await callOverlay({ action: "capture-preview", sessionId: session.sessionId });
      if (updated && typeof updated.sessionId === "string") {
        setSession(updated as unknown as BrowserCommentOverlaySession);
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(null);
    }
  };

  const handleFinalize = async (mode: "save" | "submit-direct", body = draftText) => {
    if (!session || busy || finalizing.current || (mode === "submit-direct" && !canSubmitToChat)) return;
    const text = body.trim();
    if (tweaks.blocked || (!text && !tweaks.changed)) return;
    finalizing.current = true;
    setBusy(mode);
    setError("");
    try {
      const result = await callOverlay({
        action: mode,
        sessionId: session.sessionId,
        text,
        designRevision: tweaks.state?.revision,
        submitDirectly: mode === "submit-direct",
        ...(inline && mode === "save" ? { annotationFlow: "batch" as const } : {}),
      });
      const comment = result.comment as BrowserSavedComment | undefined;
      if (Array.isArray(result.comments)) {
        setSavedComments(result.comments as BrowserSavedComment[]);
      }
      setSession(null);
      setDraftText("");
      if (comment) {
        if (mode === "submit-direct") {
          onClose();
          if (!result.routedToSource) await onSubmitComment(comment, "send");
        } else {
          if (comment.annotationFlow === "batch" && !result.routedToSource) await onSubmitComment(comment, "sync");
          if (inline || session.editCommentId) onClose();
          else pushToast(isEn ? "Comment pinned on page." : "已在页面中固定评论气泡。", "success");
        }
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      finalizing.current = false;
      setBusy(null);
    }
  };

  const handleCancelSession = async (close = false) => {
    if (!session) {
      onClose();
      return;
    }
    setBusy("cancel");
    try {
      await callOverlay({ action: "cancel", sessionId: session.sessionId });
      setSession(null);
      setDraftText("");
      if (close) onClose();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(null);
    }
  };



  const handleAttach = async (item: BrowserSavedComment) => {
    if (busy || !canSubmitToChat || finalizing.current) return;
    finalizing.current = true;
    setBusy("attach");
    setError("");
    try {
      const result = await callOverlay({ action: "attach", commentId: item.id });
      if (!result.routedToSource && result.comment) await onSubmitComment(result.comment as BrowserSavedComment, "attach");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      finalizing.current = false;
      setBusy(null);
    }
  };

  const handleDeleteSaved = async (commentId: string) => {
    if (busy) return;
    setBusy("delete");
    setError("");
    try {
      const res = await callOverlay({ action: "delete-comment", commentId });
      if (Array.isArray(res.comments)) setSavedComments(res.comments as BrowserSavedComment[]);
      if (res.deleted && res.comment && !res.routedToSource) await onSubmitComment(res.comment as BrowserSavedComment, "remove");
      if (session?.editCommentId === commentId) onClose();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(null);
    }
  };

  const saved = savedComments.find(comment => comment.id === session?.editCommentId);
  const offset = useRef({ x: 0, y: 0 });
  const nativeEditor = useBrowserCommentView({
    conversationId, tabId, navigationGeneration, session, saved, tweaks, offset, text: draftText,
    busy: busy !== null, error: error || tweaks.error, canSend: canSubmitToChat,
    onText: handleDraftChange, onSubmit: handleFinalize, onDelete: handleDeleteSaved,
    onCancel: () => void handleCancelSession(true),
  });
  const anchors: Array<{ item: BrowserOverlayAnchor; primary: boolean }> = session
    ? [
        { item: session.primaryAnchor, primary: true },
        ...session.additionalAnchors.map((item) => ({ item, primary: false })),
      ]
    : [];

  return (
    <section
      className="mc-browser-comment-overlay"
      role="region"
      aria-label={isEn ? "Page comment bubbles" : "页内评论气泡"}
      data-browser-comment-overlay="true"
      data-comment-active={Boolean(session)}
      data-inline={inline}
      data-editing={Boolean(session?.editCommentId)}
      data-guest-pick={busy === "region" || busy === "element" || busy === "preview"}
    >
      {!nativeEditor && (error || tweaks.error) && <div className="mc-browser-comment-error" role="alert">{error || tweaks.error}</div>}
      {session && !nativeEditor && (
        <BrowserCommentEditor
          key={session.sessionId}
          session={session}
          stage={stage}
          inline={inline}
          edits={tweaks.state?.edits}
          saved={saved}
          formatMessage={formatMessage}
          mac={isMacShortcutPlatform()}
          initialOffset={offset.current}
          onMove={position => { offset.current = position; }}
          value={draftText}
          busy={busy !== null}
          canSend={canSubmitToChat}
          onChange={handleDraftChange}
          onSubmit={handleFinalize}
          onCancel={() => void handleCancelSession(true)}
          onDelete={() => { if (session.editCommentId) void handleDeleteSaved(session.editCommentId); }}
          onAdjust={tweaks.toggle}
          changed={tweaks.changed}
          blocked={tweaks.blocked}
          adjustments={tweaks.expanded && tweaks.state ? (
            <BrowserCommentAdjustments formatMessage={formatMessage} state={tweaks.state} values={tweaks.values} onChange={tweaks.change} disabled={busy !== null} />
          ) : null}
          onHover={handleHoverAnchor}
          onRemove={handleRemoveAnchor}
        />
      )}
      <details className="mc-browser-element-details" hidden={!!session?.editCommentId || (inline && !error)} open={!session || undefined}>
        <summary>{t("高级元素信息")}</summary>
        <div className="mc-browser-comment-overlay-header">
          <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
            <MessageSquarePlus size={14} aria-hidden="true" />
            <strong>{isEn ? "Comment Bubbles" : "页内评论气泡"}</strong>
            {savedComments.length > 0 && (
              <span className="mc-browser-comment-count" data-comment-count={savedComments.length}>
                {savedComments.length}
              </span>
            )}
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: "4px" }}>
            <button
              type="button"
              className="mc-browser-comment-btn"
              disabled={busy !== null}
              onClick={() => void openOrAddAnchor("element")}
            >
              {busy === "element" ? <LoaderCircle size={13} className="mc-browser-spin" /> : <Crosshair size={13} />}
              <span>{session ? (isEn ? "Add element" : "追加元素") : (isEn ? "Pick element" : "选点评论")}</span>
            </button>
            <button
              type="button"
              className="mc-browser-comment-btn"
              disabled={busy !== null}
              onClick={() => void openOrAddAnchor("region")}
            >
              {busy === "region" ? <LoaderCircle size={13} className="mc-browser-spin" /> : <Scan size={13} />}
              <span>{session ? (isEn ? "Add region" : "追加区域") : (isEn ? "Select region" : "框选区域")}</span>
            </button>
            <button
              type="button"
              className="mc-browser-comment-close"
              aria-label={isEn ? "Close comment bubbles" : "关闭评论气泡"}
              onClick={onClose}
            >
              <X size={14} />
            </button>
          </div>
        </div>

        <form
          className="mc-browser-comment-selector-form"
          onSubmit={(event) => {
            event.preventDefault();
            void openFromManualSelector();
          }}
        >
          <input
            type="text"
            value={manualSelector}
            onChange={(event) => setManualSelector(event.target.value)}
            placeholder={isEn ? "Add CSS selector anchor (e.g. .hero-cta)" : "输入 CSS 选择器添加锚点（例如 .hero-cta）"}
            aria-label={isEn ? "Comment anchor selector" : "评论锚点选择器"}
            spellCheck={false}
          />
          <button type="submit" disabled={!manualSelector.trim() || busy !== null}>
            {session ? (isEn ? "Add anchor" : "添加锚点") : (isEn ? "Start bubble" : "创建气泡")}
          </button>
        </form>

        {session && (
          <div className="mc-browser-comment-session" data-comment-session-id={session.sessionId}>
            <div className="mc-browser-comment-anchors" role="list" aria-label={isEn ? "Comment anchors" : "评论锚点列表"}>
              {anchors.map(({ item, primary }) => (
                <span
                  key={item.id || item.selector}
                  role="listitem"
                  className="mc-browser-comment-anchor-chip"
                  data-primary-anchor={primary ? "true" : undefined}
                  onMouseEnter={() => handleHoverAnchor(item)}
                  onMouseLeave={() => handleHoverAnchor(null)}
                >
                  <Crosshair size={11} aria-hidden="true" />
                  <span>{item.text || item.selector}</span>
                  {!primary && (
                    <button
                      type="button"
                      disabled={busy !== null}
                      aria-label={isEn ? `Remove anchor ${item.selector}` : `移除锚点 ${item.selector}`}
                      onClick={() => void handleRemoveAnchor(item)}
                    >
                      <X size={11} />
                    </button>
                  )}
                </span>
              ))}
            </div>

            {(session.previewDataUrl || session.primaryAnchor.rect) && (
              <div className="mc-browser-comment-session-preview" data-comment-preview="true">
                {session.previewDataUrl && <img src={session.previewDataUrl} alt={isEn ? "Region preview" : "区域截图预览"} />}
                <button
                  type="button"
                  className="mc-browser-comment-btn"
                  disabled={busy !== null}
                  onClick={() => void handleRefreshPreview()}
                >
                  <RefreshCw size={12} className={busy === "preview" ? "mc-browser-spin" : undefined} />
                  <span>{isEn ? "Retake preview" : "重新截图"}</span>
                </button>
              </div>
            )}

            <div className="mc-browser-comment-session-actions">
              <button type="button" className="mc-browser-comment-btn" disabled={busy !== null} onClick={() => void handleCancelSession()}>
                {isEn ? "Cancel" : "取消"}
              </button>
              <button
                type="button"
                className="mc-browser-comment-btn"
                disabled={!draftText.trim() || busy !== null}
                onClick={() => void handleFinalize("save")}
              >
                {isEn ? "Pin bubble" : "保存气泡"}
              </button>
              <button
                type="button"
                className="mc-browser-comment-btn mc-browser-comment-btn-primary"
                disabled={!draftText.trim() || !canSubmitToChat || busy !== null}
                onClick={() => void handleFinalize("submit-direct")}
              >
                <ArrowUp size={13} />
                <span>{isEn ? "Send to chat" : "立即发送到聊天"}</span>
              </button>
            </div>
          </div>
        )}
      </details>

      {!session?.editCommentId && savedComments.length > 0 && (
        <div className="mc-browser-comment-saved-list" data-saved-comments="true">
          {savedComments.map((comment) => {
            const commentText = comment.text || comment.designChange?.comment || "";
            const previewText = commentText.length > 0
              ? commentText
              : comment.designChange
                ? formatMessage(
                    {
                      id: "browserSidebarCommentOverlay.previewTweaksCount",
                      defaultMessage: "{count, plural, one {# adjustment} other {# adjustments}}",
                    },
                    { count: Math.max(comment.designChange.declarations.length + (comment.designChange.text != null ? 1 : 0), 1) },
                  )
                : "";
            return (
              <div key={comment.id} className="mc-browser-comment-saved-item">
                <div className="mc-browser-comment-saved-copy">
                  <strong>{comment.primaryAnchor?.selector || comment.url}</strong>
                  <p>{previewText}</p>
                </div>
                <div className="mc-browser-comment-saved-actions">
                  <button
                    type="button"
                    className="mc-browser-comment-btn"
                    disabled={!canSubmitToChat || busy !== null}
                    onClick={() => void handleAttach(comment)}
                  >
                    {isEn ? "Add to chat" : "加入对话"}
                  </button>
                  <button
                    type="button"
                    className="mc-browser-comment-btn"
                    aria-label={isEn ? "Delete comment bubble" : "删除评论气泡"}
                    onClick={() => void handleDeleteSaved(comment.id)}
                  >
                    <Trash2 size={12} />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
