import { useI18n } from "../i18n";
import { lazy, memo, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { AlertTriangle, Archive, FolderOpen, RefreshCw, Trash2 } from "../lib/icons";
import { ArrowUpMedium, Plus } from "../lib/codex-source-icons";
import { listWorkspaceTree } from "../protocol/workspace";
import { MessageList, type MessageListHandle } from "./MessageList";
import { OrdinaryVisualizationSurface } from "./visualizations/OrdinaryVisualizationSurface";
import { Composer } from "../composer/Composer";
import type { ChatSearchHandle } from "./ChatSearch";
import { usePanelVisible } from "../shell/panel-visibility";
import { SafeBoundary } from "../shell/ChunkErrorBoundary";
import { ComposerErrorFallback } from "../components/ComposerErrorFallback";
import { ChatErrorFallback } from "../components/ChatErrorFallback";
import { ChatContextCard } from "./ChatContextCard";
import { TurnChangeSummary } from "./TurnChangeSummary";
import { ThreadHandoffInlineProgress } from "./ThreadHandoffInlineProgress";
import { WorktreeRestoreBanner } from "./WorktreeRestoreBanner";
import { SelectedTextOverlay } from "./SelectedTextOverlay";
import { buildParentDiffContextSnippet, openOrReuseSideChatWithPrompt } from "./open-side-chat";
import { consumePendingThreadAccessDeepLink, type ThreadAccessDeepLinkIntent } from "../lib/settings-navigation";
import { useAppStore } from "../stores";
import { hasActiveFocusTrap } from "../hooks/useFocusTrap";
import { TranscriptSearchContext } from "./TranscriptSearchContext";
import { threadSummaryDisplayMode, type ThreadSummaryDisplayMode } from "./thread-summary-layout";
import { selectPendingDraftUserMessage } from "../stores/conversation-drafts";
import { useComposerOverlayHeight } from "./ScrollToBottomButton";
import {
  closeArchivedConversationPreview,
  retryArchivedConversationPreview,
  useArchivedPreviewStore,
} from "./archived-preview-store";
import { setConversationArchived } from "./archive-conversation";
import { commandResultSucceeded, sendConversationDeleteCommand } from "../protocol/ws-outbox";
import { showConfirm } from "../overlays/DialogService";
import { pushToast } from "../overlays/ToastContainer";

const ChatSearch = lazy(() => import("./ChatSearch").then(module => ({ default: module.ChatSearch })));

const ThreadSummary = ({ pane }: { pane: HTMLDivElement }) => {
  const [displayMode, setDisplayMode] = useState<ThreadSummaryDisplayMode>(() => (
    pane.clientWidth > 0 ? threadSummaryDisplayMode(pane.clientWidth) : "overlay"
  ));
  useLayoutEffect(() => {
    let previous: ThreadSummaryDisplayMode | null = pane.clientWidth > 0
      ? threadSummaryDisplayMode(pane.clientWidth)
      : null;
    if (previous !== null) {
      setDisplayMode(previous);
      const store = useAppStore.getState();
      if (previous === "overlay" && store.contextCardPinned) store.setContextCardCollapsed(true);
    }
    const observer = new ResizeObserver(([entry]) => {
      const width = entry.contentRect.width;
      // Hidden mounted panes (display: none while Settings/Projects/Plugins are open)
      // report 0 width. Ignore hidden measurements so returning to the visible width
      // preserves the user's pinned summary state.
      if (width <= 0) return;
      const next = threadSummaryDisplayMode(width);
      // A pinned sidebar becoming a popover must not cover the conversation
      // without a click. Keep the pin preference and only close this surface.
      if (next === "overlay" && previous !== "overlay" && (previous !== null || useAppStore.getState().contextCardPinned)) {
        useAppStore.getState().setContextCardCollapsed(true);
      }
      previous = next;
      setDisplayMode(next);
    });
    observer.observe(pane);
    return () => observer.disconnect();
  }, [pane]);
  return <ChatContextCard displayMode={displayMode} />;
};

export const ChatPane = memo(function ChatPane({ active = true }: { active?: boolean }) {
  const { t: tr, locale, formatMessage } = useI18n();
  const isEn = locale === "en-US";
  const panelVisible = usePanelVisible();
  const [showSearch, setShowSearch] = useState(false);
  const [initialSearchQuery, setInitialSearchQuery] = useState("");
  const [unarchivingPreview, setUnarchivingPreview] = useState(false);
  const [deletingPreview, setDeletingPreview] = useState(false);
  const showSearchRef = useRef(showSearch);
  showSearchRef.current = showSearch;
  const activeRef = useRef(active);
  activeRef.current = active;
  const panelVisibleRef = useRef(panelVisible);
  panelVisibleRef.current = panelVisible;
  const searchComposingRef = useRef(false);
  const searchRef = useRef<ChatSearchHandle>(null);
  const messageListRef = useRef<MessageListHandle>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [pane, setPane] = useState<HTMLDivElement | null>(null);
  const attachPane = useCallback((element: HTMLDivElement | null) => {
    containerRef.current = element;
    setPane(element);
  }, []);
  const messageContainerRef = useRef<HTMLDivElement>(null);
  const [chatMainEl, setChatMainEl] = useState<HTMLDivElement | null>(null);
  const [composerRegionEl, setComposerRegionEl] = useState<HTMLDivElement | null>(null);
  useComposerOverlayHeight(composerRegionEl, chatMainEl);
  const conversationId = useAppStore((state) => state.conversationId);
  const workingDirectory = useAppStore((state) => state.workingDirectory);
  const isConnected = useAppStore((state) => state.isConnected);
  const [missingDirError, setMissingDirError] = useState<string | null>(null);
  const [dirCheckTick, setDirCheckTick] = useState(0);
  const pendingConversationSwitchId = useAppStore((state) => state.pendingConversationSwitchId);
  const floating = useAppStore((state) => state.rightPanelExpanded && state.rightPanelOpen);
  useEffect(() => { if (messageContainerRef.current) messageContainerRef.current.inert = floating; }, [floating]);
  const [threadAccessBanner, setThreadAccessBanner] = useState<string | null>(null);
  useEffect(() => {
    const applyAccess = (intent: ThreadAccessDeepLinkIntent | null) => {
      if (!intent || !conversationId || intent.conversationId !== conversationId) return;
      setThreadAccessBanner(intent.threadAccess);
    };
    setThreadAccessBanner(null);
    applyAccess(consumePendingThreadAccessDeepLink(conversationId));
    const onAccess = (event: Event) => {
      const detail = (event as CustomEvent<ThreadAccessDeepLinkIntent>).detail ?? null;
      if (detail && detail.conversationId === conversationId) {
        consumePendingThreadAccessDeepLink(conversationId);
        applyAccess(detail);
      }
    };
    window.addEventListener("conversation:deep-link-access", onAccess);
    return () => window.removeEventListener("conversation:deep-link-access", onAccess);
  }, [conversationId]);

  useEffect(() => {
    const trimmedRoot = (workingDirectory || "").trim();
    if (!trimmedRoot || !isConnected) {
      setMissingDirError(null);
      return;
    }
    let cancelled = false;
    void listWorkspaceTree(trimmedRoot, ".").then(() => {
      if (cancelled) return;
      setMissingDirError(null);
      window.dispatchEvent(new CustomEvent("workspace:directory-missing", { detail: { workspaceRoot: trimmedRoot, missing: false } }));
    }).catch((error: unknown) => {
      if (cancelled) return;
      const msg = error instanceof Error ? error.message : String(error ?? "");
      if (/\b(?:404|enoent)\b|not\s+found|does\s+not\s+exist|不存在|找不到/i.test(msg)) {
        setMissingDirError(msg || trimmedRoot);
        window.dispatchEvent(new CustomEvent("workspace:directory-missing", { detail: { workspaceRoot: trimmedRoot, missing: true } }));
      }
    });
    return () => { cancelled = true; };
  }, [workingDirectory, isConnected, dirCheckTick]);
  const isHydrating = useAppStore((state) => Boolean(
    conversationId && state.conversationHydration[conversationId]?.isHydrating,
  ));
  const hasMessages = useAppStore((state) => state.messages.length > 0);
  // A restored public page can already establish that the thread is empty
  // while the backend is still recovering its private execution context.
  const emptyPageReady = useAppStore((state) => Boolean(
    isHydrating && !hasMessages && conversationId
    && state.conversationMessages[conversationId]?.length === 0
    && state.conversations.find(item => item.id === conversationId)?.messageCount === 0,
  ));
  const archivedPreview = useArchivedPreviewStore((state) => state.conversation);
  const archivedPreviewLoading = useArchivedPreviewStore((state) => state.loading);
  const archivedPreviewError = useArchivedPreviewStore((state) => state.error);
  const hasCachedArchivedPreview = useAppStore((state) => Boolean(
    archivedPreview && (state.conversationMessages[archivedPreview.id]?.length ?? 0) > 0,
  ));
  const pendingDraftMessage = useAppStore(selectPendingDraftUserMessage);
  const hasCachedTarget = useAppStore(state => Boolean(state.pendingConversationSwitchId
    && state.conversationMessages[state.pendingConversationSwitchId]?.length));
  const switchPreviewId = !archivedPreview && !pendingDraftMessage && hasCachedTarget ? pendingConversationSwitchId ?? undefined : undefined;
  const previewConversationId = archivedPreview ? archivedPreview.id : switchPreviewId;
  useLayoutEffect(() => {
    const host = composerRegionEl?.closest<HTMLElement>(".workbench-stage")
      ?? (typeof document !== "undefined" ? document.documentElement : null);
    if (!host) return;
    if (!floating || !composerRegionEl || switchPreviewId) {
      host.style.removeProperty("--right-panel-composer-overlay-height");
      return;
    }
    const syncHeight = () => {
      const height = Math.ceil(composerRegionEl.getBoundingClientRect().height);
      host.style.setProperty("--right-panel-composer-overlay-height", `${height}px`);
    };
    syncHeight();
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(syncHeight) : null;
    observer?.observe(composerRegionEl);
    window.addEventListener("resize", syncHeight);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", syncHeight);
      host.style.removeProperty("--right-panel-composer-overlay-height");
    };
  }, [floating, composerRegionEl, switchPreviewId]);
  const showLoading = archivedPreview
    ? (archivedPreviewLoading && !hasCachedArchivedPreview)
    : (!pendingDraftMessage && !switchPreviewId && (Boolean(pendingConversationSwitchId) || (isHydrating && !hasMessages && !emptyPageReady)));
  const switching = showLoading || Boolean(switchPreviewId);

  const handleUnarchivePreview = useCallback(async () => {
    if (!archivedPreview || unarchivingPreview || deletingPreview) return;
    setUnarchivingPreview(true);
    try {
      const result = await setConversationArchived(archivedPreview.id, false);
      if (!commandResultSucceeded(result)) {
        pushToast(tr("恢复任务失败：{v0}", { v0: result.message || tr("后端未返回具体原因") }), "error");
        return;
      }
      closeArchivedConversationPreview();
      useAppStore.getState().requestConversationSwitch(archivedPreview.id);
      pushToast(formatMessage({ id: "settings.dataControls.archivedChats.unarchiveSuccessPlain", defaultMessage: "Unarchived chat" }), "success");
    } catch (reason) {
      pushToast(tr("恢复任务失败：{v0}", { v0: reason instanceof Error ? reason.message : String(reason) }), "error");
    } finally {
      setUnarchivingPreview(false);
    }
  }, [archivedPreview, unarchivingPreview, deletingPreview, tr, formatMessage]);

  const handleDeletePreview = useCallback(async () => {
    if (!archivedPreview || unarchivingPreview || deletingPreview) return;
    const confirmed = await showConfirm({
      title: formatMessage({ id: "settings.dataControls.archivedChats.deleteConfirm.title", defaultMessage: "Delete archived chat?" }),
      message: tr("此操作将永久删除该已归档聊天及其关联的侧边聊天"),
      confirmLabel: formatMessage({ id: "settings.dataControls.archivedChats.delete", defaultMessage: isEn ? "Delete" : "删除" }),
      danger: true,
    });
    if (!confirmed) return;
    setDeletingPreview(true);
    try {
      const deleted = await sendConversationDeleteCommand({
        type: "conversation.delete",
        conversation_id: archivedPreview.id,
        cleanup_worktree: Boolean(archivedPreview.gitIsolated),
        require_archived: true,
      });
      if (deleted) {
        closeArchivedConversationPreview();
      }
    } catch (reason) {
      pushToast(reason instanceof Error ? reason.message : formatMessage({ id: "settings.dataControls.archivedChats.deleteError", defaultMessage: isEn ? "Failed to delete archived chat" : "删除失败" }), "error");
    } finally {
      setDeletingPreview(false);
    }
  }, [archivedPreview, unarchivingPreview, deletingPreview, tr, formatMessage, isEn]);

  const handleCloseSearch = useCallback(() => {
    messageListRef.current?.captureSearchCloseAnchor();
    searchRef.current?.clearHighlights();
    setInitialSearchQuery("");
    setShowSearch(false);
  }, []);

  const readInitialSearchQuery = useCallback(() => {
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed) return "";
    let node: Node | null = selection.anchorNode;
    const container = containerRef.current;
    if (container && node) {
      let inside = false;
      while (node) {
        if (node === container) {
          inside = true;
          break;
        }
        if (node.parentNode) {
          node = node.parentNode;
        } else {
          const root = node.getRootNode();
          node = root instanceof ShadowRoot ? root.host : null;
        }
      }
      if (!inside) return "";
    }
    const text = selection.toString();
    if (!text || /[\r\n]/.test(text)) return "";
    return text.trim();
  }, []);

  const openOrFocusSearch = useCallback(() => {
    if (showSearchRef.current) {
      searchRef.current?.focusAndSelect();
      return;
    }
    setInitialSearchQuery(readInitialSearchQuery());
    setShowSearch(true);
  }, [readInitialSearchQuery]);

  useEffect(() => {
    searchComposingRef.current = false;
    searchRef.current?.clearHighlights();
    setInitialSearchQuery("");
    setShowSearch(false);
  }, [conversationId, pendingConversationSwitchId]);

  useEffect(() => {
    const isInsidePaneOrSearchBar = (target: EventTarget | null) => {
      if (!(target instanceof Node)) return true;
      if (target === document || target === document.body || target === document.documentElement) return true;
      if (containerRef.current?.contains(target)) return true;
      if (target instanceof Element && target.closest("[data-content-search-bar]")) return true;
      return false;
    };

    const onCaptureKeyDown = (e: KeyboardEvent) => {
      if (!activeRef.current || !panelVisibleRef.current) return;
      if (e.key.toLowerCase() === "f" && (e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey) {
        if (!isInsidePaneOrSearchBar(e.target)) return;
        const state = useAppStore.getState();
        if (state.appMode === "code" && state.panelSlots.find((slot) => slot.focused)?.kind === "editor") return;
        e.preventDefault();
        e.stopPropagation();
        openOrFocusSearch();
      }
    };

    const onEscapeKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || !activeRef.current || !panelVisibleRef.current || !showSearchRef.current) return;
      if (e.isComposing || e.keyCode === 229 || searchComposingRef.current) return;
      if (hasActiveFocusTrap()) return;
      if (e.target instanceof Element && e.target.closest('[role="dialog"][aria-modal="true"], [role="alertdialog"], [role="menu"], [role="listbox"]')) return;
      if (!isInsidePaneOrSearchBar(e.target)) return;
      handleCloseSearch();
    };

    const onRequestSearch = () => openOrFocusSearch();

    window.addEventListener("keydown", onCaptureKeyDown, true);
    window.addEventListener("keydown", onEscapeKeyDown, false);
    window.addEventListener("chat:request-search", onRequestSearch);
    return () => {
      window.removeEventListener("keydown", onCaptureKeyDown, true);
      window.removeEventListener("keydown", onEscapeKeyDown, false);
      window.removeEventListener("chat:request-search", onRequestSearch);
    };
  }, [handleCloseSearch, openOrFocusSearch]);

  return (
    <div
      ref={attachPane}
      className="chat-pane flex-1 min-h-0 overflow-hidden w-full"
      data-search-active={showSearch || undefined}
      data-switching={switching ? "true" : "false"}
      aria-busy={switching}
      style={{
        position: "relative",
        display: "grid",
        gridTemplateColumns: "minmax(0, 1fr)",
        gridTemplateRows: "minmax(0, 1fr)",
        flex: 1,
        minHeight: 0,
        overflow: "hidden",
        width: "100%",
        background: "var(--surface-base)",
      }}
    >
        {switching && (
          <div role="status" aria-live="polite" className="chat-pane-switch-status" data-thread-opening-pending=""
            data-preview={Boolean(previewConversationId) || undefined}>
            {formatMessage({ id: "localConversation.loadingTask", defaultMessage: "Loading chat…" })}
          </div>
        )}
        {showLoading && !archivedPreview && (
          <div data-thread-opening-composer="" aria-hidden="true" {...{ inert: "" }}>
            <span>{tr("和 MiniCode 一起工作")}</span>
            <div>
              <div><Plus size={18} /></div>
              <div><ArrowUpMedium size={18} /></div>
            </div>
          </div>
        )}
        <div
          className="chat-pane-layout"
          aria-hidden={showLoading || undefined}
          {...(showLoading ? { inert: "" } : {})}
          style={showLoading ? { visibility: "hidden" } : undefined}
        >
        <div ref={setChatMainEl} className="chat-pane-main">
          {showSearch && (
            <Suspense fallback={null}>
              <ChatSearch
                ref={searchRef}
                visible={active && panelVisible}
                initialQuery={initialSearchQuery}
                onClose={handleCloseSearch}
                containerRef={messageContainerRef}
                onCompositionChange={(composing) => { searchComposingRef.current = composing; }}
              />
            </Suspense>
          )}
          {isHydrating && hasMessages && !pendingConversationSwitchId && (
            <div
              className="chat-pane-hydration-status"
              role="status"
              aria-live="polite"
              style={{
                position: "absolute",
                width: 1,
                height: 1,
                margin: -1,
                padding: 0,
                overflow: "hidden",
                clip: "rect(0 0 0 0)",
                clipPath: "inset(50%)",
                whiteSpace: "nowrap",
                border: 0,
              }}
            >
              {tr("正在恢复会话上下文、运行状态和工具记录…")}</div>
          )}
          {!previewConversationId && <WorktreeRestoreBanner />}
          {!previewConversationId && missingDirError && workingDirectory && (
            <div
              role="alert"
              data-testid="missing-working-directory-banner"
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 8,
                padding: "8px 12px",
                borderBottom: "1px solid color-mix(in oklch, var(--state-danger) 35%, var(--border-subtle))",
                background: "color-mix(in oklch, var(--state-danger) 8%, var(--surface-elevated))",
                fontSize: 12,
                color: "var(--text-primary)",
              }}
            >
              <span style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                <AlertTriangle size={14} style={{ color: "var(--state-danger)", flexShrink: 0 }} aria-hidden="true" />
                <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {isEn
                    ? `Working directory not found: ${workingDirectory}`
                    : `当前工作目录不存在：${workingDirectory}`}
                </span>
              </span>
              <span style={{ display: "inline-flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
                <button
                  type="button"
                  className="chat-archived-banner-btn"
                  onClick={() => setDirCheckTick((n) => n + 1)}
                >
                  <RefreshCw size={12} aria-hidden="true" />
                  <span>{tr("重试")}</span>
                </button>
                <button
                  type="button"
                  className="chat-archived-banner-btn chat-archived-banner-btn-primary"
                  onClick={() => window.dispatchEvent(new CustomEvent("composer:open-project-picker"))}
                >
                  <FolderOpen size={12} aria-hidden="true" />
                  <span>{isEn ? "Switch folder" : "切换目录"}</span>
                </button>
              </span>
            </div>
          )}
          {!previewConversationId && threadAccessBanner && (
            <div
              role="status"
              data-thread-access-banner={threadAccessBanner}
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: "8px",
                padding: "6px 12px",
                borderBottom: "1px solid var(--border-subtle)",
                background: "var(--surface-elevated)",
                fontSize: "12px",
                color: "var(--text-secondary)",
              }}
            >
              <span>
                {isEn
                  ? `Opened via deep link · Thread access mode: ${threadAccessBanner}`
                  : `通过深链打开 · 会话访问模式：${threadAccessBanner}`}
              </span>
              <button type="button" className="chat-archived-banner-btn" onClick={() => setThreadAccessBanner(null)}>
                {isEn ? "Dismiss" : "关闭"}
              </button>
            </div>
          )}
          {archivedPreview && archivedPreviewError && (
            <div className="chat-archived-preview-error" role="alert" data-testid="archived-preview-error">
              <span>{archivedPreviewError}</span>
              <div className="chat-archived-preview-error-actions">
                <button type="button" className="chat-archived-banner-btn" onClick={() => void retryArchivedConversationPreview()}>
                  {tr("重试")}
                </button>
                <button type="button" className="chat-archived-banner-btn" onClick={closeArchivedConversationPreview}>
                  {isEn ? "Close" : "返回"}
                </button>
              </div>
            </div>
          )}
          <div ref={messageContainerRef} className="chat-pane-message-transition" data-hydrating={isHydrating ? "true" : "false"}>
            <SafeBoundary fallback={<ChatErrorFallback />}>
              <TranscriptSearchContext.Provider value={showSearch}>
              <OrdinaryVisualizationSurface id="main-chat" threadId={previewConversationId ?? conversationId}
                active={active && !switching && !floating}>
                <MessageList
                  ref={messageListRef}
                  searchActive={showSearch}
                  previewConversationId={previewConversationId}
                  archivedReadOnly={Boolean(archivedPreview)}
                />
              </OrdinaryVisualizationSurface>
              </TranscriptSearchContext.Provider>
            </SafeBoundary>
          </div>
          {!archivedPreview && (
            <SelectedTextOverlay
              containerRef={messageContainerRef}
              mode="chat"
              conversationId={conversationId}
              disabled={!active || !panelVisible || switching || floating}
              onAskInSideChat={(selectedText, anchor) => {
                const state = useAppStore.getState();
                const diffSnippet = buildParentDiffContextSnippet(state);
                const quoted = `> ${selectedText.replace(/\r?\n/g, "\n> ")}`;
                const prompt = [
                  anchor.sourceLabel ? `[${anchor.sourceLabel}]` : "",
                  quoted,
                  diffSnippet ? `\n${diffSnippet}` : "",
                ].filter(Boolean).join("\n");
                openOrReuseSideChatWithPrompt({
                  conversationId: state.conversationId || "",
                  workspaceRoot: state.workingDirectory,
                  permissionMode: state.permissionMode,
                  prompt,
                  autoSubmit: false,
                });
              }}
            />
          )}
          <div className="chat-pane-composer-region" ref={node => { setComposerRegionEl(node); if (node) node.inert = Boolean(switchPreviewId); }}
            data-thread-composer-backdrop={hasMessages || undefined}
            aria-hidden={Boolean(switchPreviewId) || undefined} style={switchPreviewId ? { visibility: "hidden" } : undefined}>
            {archivedPreview ? (
              <div
                className="chat-archived-readonly-banner"
                role="region"
                aria-label={formatMessage({ id: "localConversation.archived.title", defaultMessage: "This chat is archived" })}
                data-testid="archived-conversation-readonly-banner"
              >
                <div className="chat-archived-readonly-copy">
                  <Archive size={16} aria-hidden="true" />
                  <div className="chat-archived-readonly-text">
                    <strong className="chat-archived-readonly-title">
                      {archivedPreview.title || formatMessage({ id: "settings.dataControls.archivedChats.untitled", defaultMessage: "Untitled chat" })}
                    </strong>
                    <span className="chat-archived-readonly-desc">
                      {formatMessage({ id: "localConversation.archived.previewDescription", defaultMessage: "This chat is archived. To continue, unarchive it first" })}
                    </span>
                  </div>
                </div>
                <div className="chat-archived-readonly-actions">
                  <button
                    type="button"
                    className="chat-archived-banner-btn"
                    disabled={unarchivingPreview || deletingPreview}
                    onClick={closeArchivedConversationPreview}
                  >
                    {formatMessage({ id: "localConversation.archived.previewDone", defaultMessage: "Done" })}
                  </button>
                  <button
                    type="button"
                    className="chat-archived-banner-btn chat-archived-banner-btn-danger"
                    disabled={unarchivingPreview || deletingPreview}
                    onClick={() => void handleDeletePreview()}
                  >
                    <Trash2 size={14} aria-hidden="true" />
                    <span>{deletingPreview ? formatMessage({ id: "settings.dataControls.archivedChats.deleting", defaultMessage: isEn ? "Deleting…" : "删除中…" }) : formatMessage({ id: "settings.dataControls.archivedChats.delete", defaultMessage: isEn ? "Delete" : "删除" })}</span>
                  </button>
                  <button
                    type="button"
                    className="chat-archived-banner-btn chat-archived-banner-btn-primary"
                    disabled={unarchivingPreview || deletingPreview}
                    onClick={() => void handleUnarchivePreview()}
                  >
                    <span>{unarchivingPreview ? formatMessage({ id: "localConversation.archived.restoringDescription", defaultMessage: "Restoring chat…" }) : formatMessage({ id: "localConversation.archived.unarchive", defaultMessage: "Unarchive and open" })}</span>
                  </button>
                </div>
              </div>
            ) : (
              <>
                <ThreadHandoffInlineProgress conversationId={conversationId} />
                <TurnChangeSummary />
                <SafeBoundary fallback={<ComposerErrorFallback />}>
                  <Composer />
                </SafeBoundary>
              </>
            )}
          </div>
        </div>
        {pane && !previewConversationId && <ThreadSummary pane={pane} />}
        </div>
    </div>
  );
});
