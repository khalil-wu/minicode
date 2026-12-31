import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useAppStore } from "../stores";
import { readLS, writeLS } from "../stores/shared-helpers";
import { setThreadReadState } from "../chat/thread-read-state";
import { useWebSocketConnection } from "../hooks/useWebSocket";
import { useI18n } from "../i18n";
import { ArrowUp, ChevronLeft, History, Minimize2, MoreHorizontal, Plus, X } from "../lib/icons";
import { ComposerTextarea } from "../composer/ComposerTextarea";
import { ToastContainer, pushToast } from "../overlays/ToastContainer";
import { applyComposerAppshotEvent } from "../composer/uploads";
import { useAppshotsAvailability, useAppshotsState } from "./appshots";
import { createMiniQuickChatOwner } from "./mini-quick-chat-owner";
import type { MiniQuickChatDesktop } from "./runtime";

export function MiniQuickChat({ api }: { api: MiniQuickChatDesktop }) {
  useWebSocketConnection();
  const { t, formatMessage, locale } = useI18n();
  const input = useAppStore(state => state.draft);
  const attachments = useAppStore(state => state.attachments);
  const appshotCapturePending = attachments.some(item => Boolean(item.capturePhase));
  const ready = useAppStore(state => state.composerDraftsReady);
  const connected = useAppStore(state => state.isConnected);
  const model = useAppStore(state => state.currentModel);
  const draftId = useAppStore(state => state.activeConversationDraftId);
  const conversations = useAppStore(state => state.conversations);
  const storeConversationId = useAppStore(state => state.conversationId);
  const conversationStreaming = useAppStore(state => state.conversationStreaming);
  const conversationMessages = useAppStore(state => state.conversationMessages);
  const messages = useAppStore(state => state.messages);
  const isStreaming = useAppStore(state => state.isStreaming);
  const availability = useAppshotsAvailability();
  const appshots = useAppshotsState();
  const owner = useMemo(() => createMiniQuickChatOwner(api.appshots), [api]);
  const submission = useSyncExternalStore(owner.subscribe, owner.getSnapshot);
  const root = useRef<HTMLDivElement>(null);
  const wasWorkingRef = useRef(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [minimized, setMinimized] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [responseStatus, setResponseStatus] = useState<"idle" | "working" | "ready">("idle");
  const [dismissed, setDismissed] = useState<Record<string, string>>({});

  const trackedId = submission.conversationId;
  const trackedConversation = trackedId ? conversations.find(item => item.id === trackedId) : undefined;
  const trackedTitle = trackedConversation?.title || formatMessage({ id: "quickChat.newChatTitle", defaultMessage: "New chat" });
  const trackedIsCurrent = Boolean(trackedId && trackedId === storeConversationId);
  const trackedStreaming = trackedId
    ? (trackedIsCurrent ? isStreaming : Boolean(conversationStreaming[trackedId]))
    : false;
  const trackedMessages = trackedId
    ? (trackedIsCurrent ? messages : conversationMessages[trackedId] ?? [])
    : [];
  const latestAssistant = useMemo(() => {
    for (let index = trackedMessages.length - 1; index >= 0; index -= 1) {
      const message = trackedMessages[index];
      if (message.role === "assistant" && (message.content || "").trim()) return message;
    }
    return undefined;
  }, [trackedMessages]);
  const responseText = (latestAssistant?.content || "").trim();
  const working = submission.submitting || trackedStreaming;
  const previewKey = trackedId ? `minicode.quickChat.readResponse.${trackedId}` : "";
  const responseId = latestAssistant?.id;
  const previewDismissed = Boolean(responseId && (dismissed[previewKey] ?? readLS(previewKey)) === responseId);
  const dismissResponse = async () => {
    if (!trackedId || !responseId || previewDismissed) return;
    // The completion belongs to a specific turn, including when history is reopened.
    setDismissed(current => ({ ...current, [previewKey]: responseId }));
    try {
      if (api.miniQuickChat.markRead) {
        if (!await api.miniQuickChat.markRead(trackedId)) throw new Error(locale === "zh-CN" ? "无法标记为已读" : "Could not mark this reply as read");
      } else if (trackedConversation?.readState) {
        const result = await setThreadReadState(trackedId, false, trackedConversation.readState.revision);
        if (result.level === "error") throw new Error(result.message);
      }
      writeLS(previewKey, responseId);
    } catch (error) {
      setDismissed(current => current[previewKey] === responseId ? { ...current, [previewKey]: "" } : current);
      pushToast(error instanceof Error ? error.message : String(error), "error");
    }
  };
  const showResponsePreview = Boolean(trackedId)
    && !working
    && Boolean(responseText)
    && !previewDismissed;

  const canAccept = ready && connected && Boolean(model) && appshots.state?.quickChatEnabled === true;
  const canSend = canAccept && input.trim().length > 0 && !submission.submitting && !submission.queued
    && !attachments.some(item => item.status === "error");

  useEffect(() => { owner.start(); return owner.stop; }, [owner]);
  useEffect(() => {
    if (!trackedId) {
      wasWorkingRef.current = false;
      setResponseStatus("idle");
      return;
    }
    if (working) {
      wasWorkingRef.current = true;
      setResponseStatus("working");
    } else if (wasWorkingRef.current || responseStatus === "working") {
      wasWorkingRef.current = false;
      setResponseStatus(responseText ? "ready" : "idle");
    }
  }, [trackedId, working, responseText, responseStatus]);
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
      if (menuOpen || historyOpen) {
        event.preventDefault();
        setMenuOpen(false);
        setHistoryOpen(false);
        return;
      }
      event.preventDefault(); void api.miniQuickChat.hide();
    };
    window.addEventListener("keydown", escape);
    return () => { stopFocus(); stopVisibility(); stopOverlayAction?.(); window.removeEventListener("keydown", escape); };
  }, [api, menuOpen, historyOpen]);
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
    const textarea = element.querySelector<HTMLTextAreaElement>("textarea");
    if (textarea) {
      textarea.style.height = "0px";
      textarea.style.height = `${Math.min(80, Math.max(20, textarea.scrollHeight))}px`;
    }
    const resize = () => {
      const bounds = element.getBoundingClientRect();
      void api.miniQuickChat.resize({ width: bounds.width, height: bounds.height }).catch(console.error);
    };
    resize();
    const observer = new ResizeObserver(resize); observer.observe(element);
    return () => observer.disconnect();
  }, [api, input, attachments, minimized, collapsed, historyOpen, menuOpen, showResponsePreview]);

  const recentConversations = useMemo(
    () => conversations.filter(conversation => !conversation.ephemeral && !conversation.archived).slice(0, 8),
    [conversations],
  );
  const openInMain = (target: "right-panel" | "tab") => {
    setMenuOpen(false);
    const conversationId = trackedId;
    if (!conversationId) return;
    const openInMainApi = api.miniQuickChat.openInMain;
    if (typeof openInMainApi === "function") {
      const failed = () => pushToast(locale === "zh-CN" ? "无法打开聊天" : "Could not open this chat", "error");
      void openInMainApi({ conversationId, target }).then(async opened => {
        if (!opened) { failed(); return; }
        await dismissResponse();
        await api.miniQuickChat.hide();
      }).catch(failed);
      return;
    }
    useAppStore.getState().requestConversationSwitch(conversationId);
    void api.miniQuickChat.hide().catch(() => {});
  };
  const startNewChat = () => {
    if (submission.submitting) return;
    setHistoryOpen(false);
    setMenuOpen(false);
    setCollapsed(false);
    setResponseStatus("idle");
    wasWorkingRef.current = false;
    owner.selectConversation(null);
    for (const item of useAppStore.getState().attachments) owner.removeAttachment(item.id);
    useAppStore.getState().setDraft("");
  };
  const selectRecentConversation = (conversationId: string) => {
    owner.selectConversation(conversationId);
    setHistoryOpen(false);
    setResponseStatus("idle");
    wasWorkingRef.current = false;
  };
  const statusText = working
    ? formatMessage({ id: "quickChat.responseWorking", defaultMessage: "Working…" })
    : trackedId && responseText && !previewDismissed
      ? formatMessage({ id: "quickChat.responseReady", defaultMessage: "Response ready" })
      : null;

  if (minimized) {
    return <div className="mini-quick-chat-root" ref={root} data-minimized="true">
      <ToastContainer />
      <button type="button" className="mini-quick-chat-restore"
        aria-label={formatMessage({ id: "quickChat.restoreFloatingChat", defaultMessage: "Restore floating chat: {title}" }, { title: trackedTitle })}
        onClick={() => setMinimized(false)}>
        <Minimize2 size={14} aria-hidden="true" />
        <span className="mini-quick-chat-restore-label">{formatMessage({ id: "quickChat.mainConversation", defaultMessage: "Chat" })}</span>
        {working && <span className="mini-quick-chat-restore-dot" data-working="true" aria-hidden="true" />}
      </button>
    </div>;
  }

  return <div className="mini-quick-chat-root" ref={root}>
    <ToastContainer />
    <div className="mini-quick-chat-header">
      <button type="button" className="mini-quick-chat-icon-btn"
        aria-label={formatMessage({ id: "quickChat.newChat", defaultMessage: "New chat" })}
        title={formatMessage({ id: "quickChat.newChat", defaultMessage: "New chat" })}
        onClick={startNewChat}>
        <Plus size={14} aria-hidden="true" />
      </button>
      <button type="button" className="mini-quick-chat-title-btn"
        aria-label={formatMessage({ id: "quickChat.history.open", defaultMessage: "View chat history, current chat: {title}" }, { title: trackedTitle })}
        title={formatMessage({ id: "quickChat.history.title", defaultMessage: "History" })}
        aria-expanded={historyOpen}
        onClick={() => { setHistoryOpen(open => !open); setMenuOpen(false); }}>
        <History size={14} aria-hidden="true" />
        <span className="mini-quick-chat-title">{trackedTitle}</span>
        {statusText && <span className="mini-quick-chat-status" data-testid="mini-quick-chat-status" data-status={working ? "working" : "ready"}>{statusText}</span>}
      </button>
      <button type="button" className="mini-quick-chat-icon-btn"
        aria-label={formatMessage({ id: "quickChat.moreOptions", defaultMessage: "Chat options" })}
        title={formatMessage({ id: "quickChat.moreOptions", defaultMessage: "Chat options" })}
        aria-expanded={menuOpen}
        onClick={() => { setMenuOpen(open => !open); setHistoryOpen(false); }}>
        <MoreHorizontal size={14} aria-hidden="true" />
      </button>
    </div>
    {menuOpen && <div className="mini-quick-chat-menu" role="menu" aria-label={formatMessage({ id: "quickChat.moreOptions", defaultMessage: "Chat options" })}>
      <button type="button" role="menuitem" disabled={!trackedId} onClick={() => openInMain("right-panel")}>
        {formatMessage({ id: "quickChat.dock.openInRightPanel", defaultMessage: "Open chat in right panel" })}
      </button>
      <button type="button" role="menuitem" disabled={!trackedId} onClick={() => openInMain("tab")}>
        {formatMessage({ id: "quickChat.dock.openTab", defaultMessage: "Open in full view" })}
      </button>
      <button type="button" role="menuitem" onClick={() => { setMenuOpen(false); setMinimized(true); }}>
        {formatMessage({ id: "quickChat.minimizeToCorner", defaultMessage: "Minimize chat to corner" })}
      </button>
      <button type="button" role="menuitem" onClick={() => { setMenuOpen(false); setCollapsed(value => !value); }}>
        {formatMessage({ id: "quickChat.collapse", defaultMessage: "Collapse chat" })}
      </button>
    </div>}
    {historyOpen ? <div className="mini-quick-chat-history" role="region" aria-label={formatMessage({ id: "quickChat.history.title", defaultMessage: "History" })}>
      <div className="mini-quick-chat-history-head">
        <button type="button" className="mini-quick-chat-icon-btn"
          aria-label={formatMessage({ id: "quickChat.history.back", defaultMessage: "Back to chat" })}
          onClick={() => setHistoryOpen(false)}>
          <ChevronLeft size={14} aria-hidden="true" />
        </button>
        <span>{formatMessage({ id: "quickChat.history.title", defaultMessage: "History" })}</span>
      </div>
      {recentConversations.length === 0
        ? <div className="mini-quick-chat-empty">{formatMessage({ id: "quickChat.emptyState.recentChats", defaultMessage: "Recent chats" })}</div>
        : recentConversations.map(conversation => <button key={conversation.id} type="button" className="mini-quick-chat-history-row"
          aria-current={conversation.id === trackedId ? "true" : undefined}
          disabled={submission.submitting} onClick={() => selectRecentConversation(conversation.id)}>
          {conversation.title || formatMessage({ id: "quickChat.newChatTitle", defaultMessage: "New chat" })}
        </button>)}
    </div> : !collapsed && <>
      {showResponsePreview && <div className="mini-quick-chat-response" data-testid="mini-quick-chat-response">
        <div className="mini-quick-chat-response-head">
          <span className="mini-quick-chat-response-label">{formatMessage({ id: "quickChat.unreadResponse", defaultMessage: "Unread response" })}</span>
          <button type="button" className="mini-quick-chat-icon-btn"
            aria-label={formatMessage({ id: "quickChat.dismissCompletedResponse", defaultMessage: "Dismiss and mark as read" })}
            title={formatMessage({ id: "quickChat.dismissResponsePreview", defaultMessage: "Hide response preview" })}
            onClick={() => void dismissResponse()}>
            <X size={14} aria-hidden="true" />
          </button>
        </div>
        <button type="button" className="mini-quick-chat-response-open"
          aria-label={formatMessage({ id: "quickChat.openCompletedResponse", defaultMessage: "Open completed response: {title}" }, { title: trackedTitle })}
          onClick={() => openInMain("tab")}>
          <span className="mini-quick-chat-response-title">{trackedTitle}</span>
          <span className="mini-quick-chat-response-preview">{responseText.slice(0, 180)}</span>
        </button>
      </div>}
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
    </>}
  </div>;
}
