import { useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { useAppStore } from "../stores";
import { useWebSocketConnection } from "../hooks/useWebSocket";
import { useI18n } from "../i18n";
import { ArrowUp, X } from "../lib/icons";
import { ComposerTextarea } from "../composer/ComposerTextarea";
import { ToastContainer } from "../overlays/ToastContainer";
import { applyComposerAppshotEvent } from "../composer/uploads";
import { useAppshotsAvailability, useAppshotsState } from "./appshots";
import { createMiniQuickChatOwner } from "./mini-quick-chat-owner";
import type { MiniQuickChatDesktop } from "./runtime";

export function MiniQuickChat({ api }: { api: MiniQuickChatDesktop }) {
  useWebSocketConnection();
  const { t } = useI18n();
  const input = useAppStore(state => state.draft);
  const attachments = useAppStore(state => state.attachments);
  const appshotCapturePending = attachments.some(item => Boolean(item.capturePhase));
  const ready = useAppStore(state => state.composerDraftsReady);
  const connected = useAppStore(state => state.isConnected);
  const model = useAppStore(state => state.currentModel);
  const draftId = useAppStore(state => state.activeConversationDraftId);
  const availability = useAppshotsAvailability();
  const appshots = useAppshotsState();
  const owner = useMemo(() => createMiniQuickChatOwner(api.appshots), [api]);
  const submission = useSyncExternalStore(owner.subscribe, owner.getSnapshot);
  const root = useRef<HTMLDivElement>(null);
  const canAccept = ready && connected && Boolean(model) && appshots.state?.quickChatEnabled === true;
  const canSend = canAccept && input.trim().length > 0 && !submission.submitting && !submission.queued
    && !attachments.some(item => item.status === "error");
  useEffect(() => { owner.start(); return owner.stop; }, [owner]);
  useEffect(() => {
    const focus = () => window.dispatchEvent(new Event("composer:focus"));
    const stopFocus = api.miniQuickChat.onFocus(focus);
    const stopVisibility = api.miniQuickChat.onVisibilityChanged(visible => { if (visible) focus(); });
    const stopOverlayAction = api.miniQuickChat.onOverlayAction?.((event) => {
      if (!event?.action) return;
      if (event.action === "focus-quick-chat") {
        focus();
        return;
      }
      if (event.action === "toggle-quick-chat") {
        return;
      }
      if (event.prompt && typeof event.prompt === "string") {
        useAppStore.getState().setDraft(event.prompt);
      }
      if (event.action === "continue-in-main" || event.action === "open-thread") {
        if (event.conversationId) {
          useAppStore.getState().requestConversationSwitch(event.conversationId);
        }
        void api.miniQuickChat.hide().catch(() => {});
      }
    });
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
      event.preventDefault(); void api.miniQuickChat.hide();
    };
    window.addEventListener("keydown", escape);
    return () => { stopFocus(); stopVisibility(); stopOverlayAction?.(); window.removeEventListener("keydown", escape); };
  }, [api]);
  useEffect(() => {
    const route = { allowed: availability.allowed === true, canAccept, isNewChatRoute: true,
      conversationId: null, draftId, workspaceRoot: "", appMode: "cowork" as const };
    void api.appshots.publishRoute(route).catch(console.error);
    const stopEvents = api.appshots.onCaptureEvent(applyComposerAppshotEvent);
    const stopShortcut = api.appshots.onShortcut(request => {
      if (route.allowed && route.canAccept) void owner.attachShortcut(request).catch(console.error);
    });
    return () => {
      stopEvents(); stopShortcut();
      void api.appshots.publishRoute({ ...route, canAccept: false }).catch(console.error);
    };
  }, [api, owner, availability.allowed, canAccept, draftId]);
  useLayoutEffect(() => {
    const element = root.current!;
    const textarea = element.querySelector<HTMLTextAreaElement>("textarea")!;
    textarea.style.height = "0px";
    textarea.style.height = `${Math.min(80, Math.max(20, textarea.scrollHeight))}px`;
    const resize = () => {
      const bounds = element.getBoundingClientRect();
      void api.miniQuickChat.resize({ width: bounds.width, height: bounds.height }).catch(console.error);
    };
    resize();
    const observer = new ResizeObserver(resize); observer.observe(element);
    return () => observer.disconnect();
  }, [api, input, attachments]);
  return <div className="mini-quick-chat-root" ref={root}>
    <ToastContainer />
    <div className="mini-quick-chat-composer">
      {attachments.length > 0 && <div className="mini-quick-chat-attachments">
        {attachments.map(item => <div className="mini-quick-chat-attachment" key={item.id} title={item.error || item.name}
          data-appshot={item.captureId ? true : undefined} data-capture-phase={item.capturePhase} data-upload-phase={item.uploadPhase}>
          {item.dataUrl ? <img src={item.dataUrl} alt={item.name} draggable={false} /> : <span>{item.name}</span>}
          {item.error && <span className="mini-quick-chat-attachment-error">{item.error}</span>}
          {(!item.captureId || !appshotCapturePending) && <button type="button" aria-label={t("移除 {name}", { name: item.name })} onClick={() => owner.removeAttachment(item.id)}
            className="mini-quick-chat-remove"><X size={16} /></button>}
        </div>)}
      </div>}
      <div className="mini-quick-chat-input">
        <ComposerTextarea value={input} onChange={text => useAppStore.getState().setDraft(text)}
          onSubmit={() => { if (canAccept) return Promise.resolve(owner.requestSubmit()).then(() => {}); }}
          onDropFiles={files => owner.addFiles(files)} minimal documentKey={draftId ?? undefined}
          placeholder={t("开始新聊天")} ariaLabel={t("消息输入")} />
        <button type="button" className="mini-quick-chat-send" aria-label={t("发送消息")} disabled={!canSend}
          onMouseDown={event => event.preventDefault()} onClick={() => { void owner.requestSubmit(); }}><ArrowUp size={16} /></button>
      </div>
    </div>
  </div>;
}
