import { useI18n } from "../i18n";
import { TemporaryChatIndicator, TurnOffTemporaryChatButton, useTemporaryChatTitle } from "./TemporaryChat";
import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type React from "react";
import { createPortal } from "react-dom";
import { ArrowLeft, Check, Code2, Columns2, Folder, History, List, Maximize2, MessageCircle, Minimize2, MoreHorizontal, Plus, Search, SlidersHorizontal, PanelRightOpen, X } from "../lib/icons";
import { useAppStore } from "../stores";
import type { PanelSlot } from "../stores/types";
import { ChatPane } from "../chat/ChatPane";
import { useArchivedPreviewStore } from "../chat/archived-preview-store";
import { ContextMenu, type ContextMenuItem } from "../components/ContextMenu";
import { Tip } from "../components/Tooltip";
import { workspaceRootsEqual } from "../lib/workspace-path";
import { threadSummaryDisplayMode, threadSummarySurface } from "../chat/thread-summary-layout";
import { openNewBrowserTab, returnToBrowserPage } from "../chat/open-web-in-browser";
import { currentNewConversationOptions } from "../lib/new-conversation";
import { PanelSkeleton } from "./PanelSkeleton";
import { ChunkErrorBoundary, SafeBoundary } from "./ChunkErrorBoundary";
import { PanelErrorFallback } from "../components/PanelErrorFallback";
import { ChatErrorFallback } from "../components/ChatErrorFallback";
import { fileWorkspaceScope } from "../protocol/file-workspace";
import { isCompactWorkbenchViewport } from "../stores/shared-helpers";
import { PanelVisibilityContext, usePanelVisible } from "./panel-visibility";
import { setCodeMainChatVisible, type CodeMainChatVisibility } from "./code-main-chat";

const loadEditorPanel = () => import("../panels/EditorPanel").then((module) => ({ default: module.EditorPanel }));

const LazyEditorPanel = lazy(loadEditorPanel);
const LazyFileViewerPanel = lazy(() => import("../panels/file-viewer/FileViewerPanel").then(module => ({ default: module.FileViewerPanel })));
const LazyImagePreviewOverlayHost = lazy(() => import("../components/image-preview/ImagePreviewOverlayHost"));
const LazyLocalEnvironmentActions = lazy(() => import("./LocalEnvironmentActions").then(module => ({ default: module.LocalEnvironmentActions })));
const LazyChatActionsButton = lazy(() => import("./ChatActionsButton").then(module => ({ default: module.ChatActionsButton })));
const LazyWorkspaceFileTabs = lazy(() => import("./WorkspaceFileTabs").then(module => ({ default: module.WorkspaceFileTabs })));
const COMPACT_MAIN_WIDTH = 900;

interface MainSlotsProps {
  mode?: "split" | "tabs";
  forceChat?: boolean;
  floating?: boolean;
  bottomDock?: React.ReactNode;
  titlebarActions?: HTMLDivElement | null;
  rightSidebarInline?: boolean;
  onCodeChatVisibilityChange?: (visibility: CodeMainChatVisibility) => void;
}

export const MainSlots = ({
  mode = "split",
  forceChat: requestedForceChat = false,
  floating: floatingProp,
  bottomDock,
  titlebarActions,
  rightSidebarInline: rightSidebarInlineProp,
  onCodeChatVisibilityChange,
}: MainSlotsProps) => {
  const { t: tr, locale } = useI18n();
  const isEn = locale === "en-US";
  const parentVisible = usePanelVisible();
  const nativeTitlebar = titlebarActions !== undefined;
  const storeFloating = useAppStore((s) => s.rightPanelExpanded && s.rightPanelOpen);
  const floating = floatingProp ?? storeFloating;
  const forceChat = requestedForceChat || floating;
  const allPanelSlots = useAppStore((s) => s.panelSlots);
  const fileTabs = useAppStore((s) => s.workspaceFileTabs);
  const fileScope = useAppStore(fileWorkspaceScope);
  const lastAuxiliarySlot = useRef<string | null>(null);
  const slotDeckRef = useRef<HTMLDivElement>(null);
  const panelSlots = useMemo(() => allPanelSlots.filter(slot => slot.kind !== "file"
    || fileTabs.some(tab => tab.id === slot.fileTabId && (tab.owner.scopeId === fileScope
      || tab.owner.conversationId === null && (slot.focused || slot.id === lastAuxiliarySlot.current)))), [allPanelSlots, fileTabs, fileScope]);
  const appMode = useAppStore((s) => s.appMode);
  const focusPanel = useAppStore((s) => s.focusPanel);
  const togglePanelMaximized = useAppStore((s) => s.togglePanelMaximized);
  const resizePanel = useAppStore((s) => s.resizePanel);
  const hasOpenEditor = useAppStore((s) => s.editorTabs.length > 0);
  const conversationId = useAppStore((s) => s.conversationId);
  const pendingConversationSwitchId = useAppStore((s) => s.pendingConversationSwitchId);
  const conversations = useAppStore((s) => s.conversations);
  const workingDirectory = useAppStore((s) => s.workingDirectory);
  const activeChatId = pendingConversationSwitchId || conversationId;
  const temporaryTitle = useTemporaryChatTitle();
  const conversationTitle = activeChatId ? temporaryTitle ?? conversations.find(item => item.id === activeChatId)?.title : undefined;
  const [codeChatHistoryOpen, setCodeChatHistoryOpen] = useState(false);
  const codeChatHistoryAnchorRef = useRef<HTMLButtonElement>(null);
  const codeChatHistoryItems = useMemo<ContextMenuItem[]>(() => {
    const activeList = conversations.filter((item) => !item.ephemeral && !item.archived);
    if (activeList.length === 0) {
      return [{ label: isEn ? "No recent chats" : "暂无历史对话", disabled: true, onClick: () => {} }];
    }
    const sorted = [...activeList].sort((a, b) => {
      const aMatch = workingDirectory && a.workspaceRoot && workspaceRootsEqual(a.workspaceRoot, workingDirectory) ? 1 : 0;
      const bMatch = workingDirectory && b.workspaceRoot && workspaceRootsEqual(b.workspaceRoot, workingDirectory) ? 1 : 0;
      if (aMatch !== bMatch) return bMatch - aMatch;
      return (Date.parse(b.updatedAt || "") || 0) - (Date.parse(a.updatedAt || "") || 0);
    }).slice(0, 20);
    return sorted.map((item) => ({
      label: item.title?.trim() || (isEn ? "Untitled chat" : tr("未命名会话")),
      icon: item.id === activeChatId ? <Check size={14} aria-hidden="true" /> : <MessageCircle size={14} aria-hidden="true" />,
      checked: item.id === activeChatId,
      onClick: () => {
        setCodeChatHistoryOpen(false);
        if (item.id !== activeChatId) {
          useAppStore.getState().requestConversationSwitch(item.id);
        }
      },
    }));
  }, [activeChatId, conversations, isEn, tr, workingDirectory]);
  const previewReturnTarget = useAppStore((s) => s.diffReview?.conversationId === s.conversationId
    && s.diffReview?.previewReturnTarget?.conversationId === s.conversationId ? s.diffReview.previewReturnTarget : undefined);
  const setRightStackTab = useAppStore((s) => s.setRightStackTab);
  const rightStackTab = useAppStore((s) => s.rightStackTab);
  const rightPanelOpen = useAppStore((s) => s.rightPanelOpen);
  const toggleRightPanel = useAppStore((s) => s.toggleRightPanel);
  const contextCardCollapsed = useAppStore((s) => s.contextCardCollapsed);
  const contextCardPinned = useAppStore((s) => s.contextCardPinned);
  const toggleContextCard = useAppStore((s) => s.toggleContextCard);
  const surfaceRef = useRef<HTMLDivElement>(null);
  const [compact, setCompact] = useState(false);
  const [summaryDisplayMode, setSummaryDisplayMode] = useState(() => threadSummaryDisplayMode(window.innerWidth));

  const rightSidebarInline = rightSidebarInlineProp ?? (rightPanelOpen && !floating && !isCompactWorkbenchViewport());
  const rightToolSidebarInline = appMode === "code" && !forceChat && rightSidebarInline;
  const chatSlot = panelSlots.find((slot) => slot.kind === "chat") ?? { id: "main-chat", kind: "chat" as const, label: tr("对话") };
  const focusedSlot = panelSlots.find((slot) => slot.focused) ?? chatSlot;
  const editorSlot = panelSlots.find((slot) => slot.kind === "editor") ?? null;
  const fileSlots = panelSlots.filter(slot => slot.kind === "file");
  if (focusedSlot.kind === "file" || focusedSlot.kind === "editor") lastAuxiliarySlot.current = focusedSlot.id;
  const auxiliarySlot = panelSlots.find(slot => slot.id === lastAuxiliarySlot.current) ?? editorSlot ?? fileSlots[0];
  const showEditorLayout = Boolean(auxiliarySlot) && !forceChat;
  const home = !conversationId && !pendingConversationSwitchId && !showEditorLayout && !floating;
  const maximizedSlot = panelSlots.find((slot) => slot.maximized) ?? null;
  const effectiveMaximizedSlot = forceChat ? null : maximizedSlot;
  const tabbed = mode === "tabs";
  const effectiveCompactChat = compact && !tabbed && !effectiveMaximizedSlot && !rightToolSidebarInline && focusedSlot.kind === "chat";
  const activeSlot = forceChat
    ? chatSlot
    : effectiveMaximizedSlot
      ?? (effectiveCompactChat
        ? chatSlot
        : ((tabbed || compact || rightToolSidebarInline) && auxiliarySlot ? auxiliarySlot : focusedSlot));
  const visibleSlots = useMemo(() => {
    if (forceChat) return [chatSlot];
    if (effectiveMaximizedSlot) return [effectiveMaximizedSlot];
    if (tabbed || compact || rightToolSidebarInline || !auxiliarySlot) return [activeSlot];
    return [auxiliarySlot, chatSlot];
  }, [activeSlot, auxiliarySlot, chatSlot, compact, effectiveMaximizedSlot, forceChat, rightToolSidebarInline, tabbed]);
  const dockTargetSlotId = useMemo(() => {
    if (!bottomDock) return null;
    const visibleEditorSlot = visibleSlots.find((slot) => slot.kind === "editor");
    const visibleAuxiliarySlot = auxiliarySlot
      ? visibleSlots.find((slot) => slot.id === auxiliarySlot.id)
      : undefined;
    if (appMode === "code") {
      return visibleEditorSlot?.id ?? visibleAuxiliarySlot?.id ?? visibleSlots[0]?.id ?? null;
    }
    return visibleAuxiliarySlot?.id ?? null;
  }, [appMode, auxiliarySlot, bottomDock, visibleSlots]);
  const chatVisible = visibleSlots.some(slot => slot.kind === "chat");
  useLayoutEffect(() => {
    onCodeChatVisibilityChange?.({ visible: chatVisible, auxiliarySlotId: auxiliarySlot?.id });
  }, [auxiliarySlot?.id, chatVisible, onCodeChatVisibilityChange]);
  const previousAppModeRef = useRef(appMode);
  useLayoutEffect(() => {
    const prevMode = previousAppModeRef.current;
    previousAppModeRef.current = appMode;
    if (prevMode !== "code" && appMode === "code") {
      if (rightPanelOpen && !floating) {
        useAppStore.getState().setRightPanelOpen(false);
      }
      if (tabbed) {
        setCodeMainChatVisible(true, { auxiliarySlotId: auxiliarySlot?.id, preserveFocus: true });
      }
    }
  }, [appMode, auxiliarySlot?.id, floating, rightPanelOpen, tabbed]);
  const editorVisited = useRef(false);
  if (visibleSlots.some((slot) => slot.kind === "editor")) editorVisited.current = true;
  const keepEditorMounted = hasOpenEditor || editorVisited.current;
  // Keep the chat tree mounted behind an active Code editor. Conversation
  // history, virtual-row measurements, composer state, and scroll position
  // then survive switching between the chat and Code rail entries.
  const mountedSlots = useMemo(() => {
    return [chatSlot, ...editorSlot && keepEditorMounted ? [editorSlot] : [],
      ...allPanelSlots.filter(slot => slot.kind === "file")];
  }, [chatSlot, editorSlot, keepEditorMounted, allPanelSlots]);

  useLayoutEffect(() => {
    const surface = surfaceRef.current!;
    const chatFrame = surface.querySelector<HTMLElement>('.mc-main-slot-frame[data-panel-slot-kind="chat"]')!;
    const updateWidth = () => {
      setCompact(surface.getBoundingClientRect().width < COMPACT_MAIN_WIDTH);
      setSummaryDisplayMode(threadSummaryDisplayMode(chatFrame.clientWidth));
    };
    updateWidth();
    const observer = new ResizeObserver(updateWidth);
    observer.observe(surface);
    observer.observe(chatFrame);
    return () => observer.disconnect();
  }, []);

  const showChatSearch = appMode === "code" && conversationTitle && !pendingConversationSwitchId && activeSlot.kind === "chat";
  const search = showChatSearch && <button
    type="button"
    className="btn-ghost mc-icon-button"
    aria-label={tr("搜索当前对话")}
    title={tr("搜索当前对话")}
    onClick={() => window.dispatchEvent(new Event("chat:request-search"))}
  ><Search size={16} /></button>;
  const previewingArchive = useArchivedPreviewStore(state => state.conversation != null);
  // HeaderBar owns the only trigger for named native Workbench threads.
  // Preserve the overflow for untitled and temporary chats, and for Code/web.
  const showChatOverflow = !nativeTitlebar || appMode !== "cowork"
    || (!previewingArchive && activeChatId && (temporaryTitle != null || !conversationTitle?.trim()));
  const taskActions = temporaryTitle && !activeChatId ? <TurnOffTemporaryChatButton /> : !home && <>
    <Suspense fallback={null}>
      <LazyLocalEnvironmentActions />
      {showChatOverflow && <LazyChatActionsButton />}
    </Suspense>
    {visibleSlots.some((slot) => slot.kind === "chat") && <Tip content={tr("切换摘要")} delayDuration={250}>
      <button type="button" className="btn-ghost mc-icon-button" aria-label={tr("切换摘要")}
        aria-pressed={threadSummarySurface(summaryDisplayMode, contextCardPinned, !contextCardCollapsed) !== null} aria-controls="thread-summary-panel" onClick={() => {
          const chatFrame = surfaceRef.current!.querySelector<HTMLElement>('.mc-main-slot-frame[data-panel-slot-kind="chat"]')!;
          toggleContextCard(chatFrame.clientWidth);
        }}>{nativeTitlebar ? <List size={16} /> : <SlidersHorizontal size={17} />}</button>
    </Tip>}
  </>;
  const codeChromeTitlebarClean = appMode === "code" && showEditorLayout && nativeTitlebar;
  const codeWorkspaceClean = appMode === "code" && showEditorLayout;
  const toggleCodeSplitLayout = () => {
    if (rightToolSidebarInline) {
      toggleRightPanel();
      setCodeMainChatVisible(true, { auxiliarySlotId: auxiliarySlot?.id, preserveFocus: true });
      return;
    }
    setCodeMainChatVisible(tabbed || Boolean(effectiveMaximizedSlot), { auxiliarySlotId: auxiliarySlot?.id, preserveFocus: true });
  };
  const toggleCompactCodePane = () => {
    setCodeMainChatVisible(!chatVisible, { auxiliarySlotId: auxiliarySlot?.id, preserveSplitLayout: true });
  };
  const hasCodeCompactControls = Boolean(
    codeWorkspaceClean && (
      (activeSlot.kind === "editor" && previewReturnTarget)
      || (compact && !rightToolSidebarInline)
      || Boolean(effectiveMaximizedSlot)
    ),
  );
  const codeCompactLayoutActions = hasCodeCompactControls && (
    <div className="mc-workbench-layout-actions" role="group" aria-label={tr("工作区布局")}>
      {activeSlot.kind === "editor" && previewReturnTarget && <button
        type="button"
        className="btn-ghost mc-icon-button"
        aria-label={tr("返回预览")}
        title={previewReturnTarget.url ? tr("返回预览 · {url}", { url: previewReturnTarget.url }) : tr("返回预览")}
        onClick={() => {
          if (previewReturnTarget.tab === "browser" && previewReturnTarget.targetId && previewReturnTarget.url) {
            returnToBrowserPage({ conversationId: previewReturnTarget.conversationId, targetId: previewReturnTarget.targetId, url: previewReturnTarget.url });
          } else setRightStackTab(previewReturnTarget.tab);
        }}
      ><ArrowLeft size={15} /></button>}
      {compact && !rightToolSidebarInline && <button
        type="button"
        className="btn-ghost mc-icon-button"
        aria-label={chatVisible ? tr("切换到编辑器") : tr("切换到主聊天")}
        title={chatVisible ? tr("切换到编辑器") : tr("切换到主聊天")}
        aria-pressed={chatVisible}
        onClick={toggleCompactCodePane}
      >{chatVisible ? <Code2 size={15} /> : <MessageCircle size={15} />}</button>}
      {effectiveMaximizedSlot && <button
        type="button"
        className="btn-ghost mc-icon-button"
        aria-label={tr("退出专注模式")}
        title={tr("退出专注模式")}
        aria-pressed={true}
        onClick={() => togglePanelMaximized(activeSlot.id)}
      ><Minimize2 size={15} /></button>}
    </div>
  );
  const layoutActions = showEditorLayout && (
    <div className="mc-workbench-layout-actions" role="group" aria-label={tr("工作区布局")}>
      {activeSlot.kind === "editor" && previewReturnTarget && <button
        type="button"
        className="btn-ghost mc-icon-button"
        aria-label={tr("返回预览")}
        title={previewReturnTarget.url ? tr("返回预览 · {url}", { url: previewReturnTarget.url }) : tr("返回预览")}
        onClick={() => {
          if (previewReturnTarget.tab === "browser" && previewReturnTarget.targetId && previewReturnTarget.url) {
            returnToBrowserPage({ conversationId: previewReturnTarget.conversationId, targetId: previewReturnTarget.targetId, url: previewReturnTarget.url });
          } else setRightStackTab(previewReturnTarget.tab);
        }}
      ><ArrowLeft size={15} /></button>}
      {!compact ? <button
        type="button"
        className="btn-ghost mc-icon-button"
        aria-label={tabbed || effectiveMaximizedSlot || rightToolSidebarInline ? tr("并排显示对话与文件") : tr("切换为单页显示")}
        title={tabbed || effectiveMaximizedSlot || rightToolSidebarInline ? tr("并排显示对话与文件") : tr("切换为单页显示")}
        aria-pressed={!tabbed && !effectiveMaximizedSlot && !rightToolSidebarInline}
        onClick={toggleCodeSplitLayout}
      ><Columns2 size={15} /></button> : !rightToolSidebarInline && <button
        type="button"
        className="btn-ghost mc-icon-button"
        aria-label={chatVisible ? tr("切换到编辑器") : tr("切换到主聊天")}
        title={chatVisible ? tr("切换到编辑器") : tr("切换到主聊天")}
        aria-pressed={chatVisible}
        onClick={toggleCompactCodePane}
      >{chatVisible ? <Code2 size={15} /> : <MessageCircle size={15} />}</button>}
      <button
        type="button"
        className="btn-ghost mc-icon-button"
        aria-label={effectiveMaximizedSlot ? tr("退出专注模式") : tr("专注当前面板")}
        title={effectiveMaximizedSlot ? tr("退出专注模式") : tr("专注当前面板")}
        aria-pressed={Boolean(effectiveMaximizedSlot)}
        onClick={() => togglePanelMaximized(activeSlot.id)}
      >{effectiveMaximizedSlot ? <Minimize2 size={15} /> : <Maximize2 size={15} />}</button>
    </div>
  );
  const maximizedRightAction = effectiveMaximizedSlot && effectiveMaximizedSlot.kind !== "chat" && (
    <button
      type="button"
      className="btn-ghost mc-icon-button"
      aria-label={appMode === "code" ? tr("打开工具面板") : tr("新建标签页")}
      title={appMode === "code" ? tr("打开工具面板") : tr("新建标签页")}
      aria-controls="workbench-right-sidebar"
      onClick={() => {
        togglePanelMaximized(effectiveMaximizedSlot.id);
        if (appMode === "code") setRightStackTab(rightStackTab === "tasks" ? "newtab" : rightStackTab);
        else openNewBrowserTab();
      }}
    ><PanelRightOpen size={17} /></button>
  );
  const retainedToolLabel = rightStackTab !== "tasks" ? (
    rightStackTab === "diff" ? tr("变更")
      : rightStackTab === "terminal" ? tr("终端")
        : rightStackTab === "browser" ? tr("浏览器")
          : rightStackTab === "preview" ? tr("预览")
            : rightStackTab === "files" ? tr("打开文件")
              : rightStackTab === "artifacts" ? tr("产物")
                : rightStackTab === "subagents" ? tr("子智能体")
                  : rightStackTab === "sidechat" ? tr("侧边聊天")
                    : rightStackTab === "goal" ? tr("编辑目标")
                      : rightStackTab === "newtab" ? tr("新标签页")
                        : rightStackTab === "inspector" ? tr("运行详情")
                          : rightStackTab === "diagnostics" ? tr("运行状态")
                            : rightStackTab.startsWith("sources:") ? tr("来源")
                              : rightStackTab.startsWith("file:") ? tr("文件")
                                : undefined
  ) : undefined;

  return (
    <div
      ref={surfaceRef}
      className="mc-main-surface"
      data-app-mode={appMode}
      data-home={home || undefined}
      style={{ ...mainCanvasStyle, position: "relative", background: "var(--surface-base)" }}
    >
      {titlebarActions && createPortal(<>{!codeChromeTitlebarClean && search}{codeChromeTitlebarClean ? codeCompactLayoutActions : layoutActions}{!codeChromeTitlebarClean && taskActions}{maximizedRightAction}</>, titlebarActions)}
      <main style={mainCanvasStyle}>
        {!nativeTitlebar && !codeWorkspaceClean && (conversationTitle || showEditorLayout || activeSlot.kind === "chat") && (
          <div className="mc-workbench-toolbar" data-home={home || undefined} data-code-workspace={showEditorLayout || undefined}>
            {temporaryTitle && activeChatId ? <span className="mc-workbench-title"><TemporaryChatIndicator title={temporaryTitle} /></span>
              : conversationTitle && <span className="mc-workbench-title" title={conversationTitle}><Folder size={17} aria-hidden="true" />{conversationTitle}</span>}
            {search}
            {layoutActions}
            <div className="mc-workbench-task-actions">
              {taskActions}
              {(!rightPanelOpen || Boolean(maximizedRightAction)) && (maximizedRightAction ?? <button
                type="button" className="btn-ghost mc-icon-button" aria-label={tr("新建标签页")} title={tr("新建标签页")}
                aria-controls="workbench-right-sidebar" onClick={() => openNewBrowserTab()}><PanelRightOpen size={17} /></button>)}
            </div>
          </div>
        )}
        {!nativeTitlebar && codeWorkspaceClean && (hasCodeCompactControls || Boolean(maximizedRightAction)) && (
          <div className="mc-workbench-toolbar" data-code-workspace="true">
            {codeCompactLayoutActions}
            <div className="mc-workbench-task-actions">{maximizedRightAction}</div>
          </div>
        )}
        {fileSlots.length > 0 && !forceChat && (
          <Suspense fallback={null}>
            <LazyWorkspaceFileTabs pane="left" activeTabId={auxiliarySlot?.kind === "file" ? auxiliarySlot.fileTabId : undefined} />
          </Suspense>
        )}
        <div ref={slotDeckRef} className="mc-slot-deck" data-code-islands={codeWorkspaceClean ? "true" : undefined} style={slotDeckStyle}>
          {mountedSlots.map((slot) => {
            const visibleIndex = visibleSlots.findIndex((candidate) => candidate.id === slot.id);
            const visible = visibleIndex >= 0;
            const neighborSlot = visible ? visibleSlots[visibleIndex + 1] : undefined;
            const isAuxiliarySlot = Boolean(auxiliarySlot && slot.id === auxiliarySlot.id);
            const focusSlot = () => floating && slot.kind === "chat"
              ? focusPanel(slot.id, { preserveRightPanelExpanded: true })
              : focusPanel(slot.id);
            return (
              <div
                key={slot.id}
                className="mc-main-slot-frame"
                id={slot.kind === "chat" ? "workbench-main-chat" : undefined}
                data-panel-slot-id={slot.id}
                data-panel-slot-kind={slot.kind}
                data-slot-visible={visible ? "true" : "false"}
                style={{
                  ...slotFrameStyle,
                  display: visible ? "flex" : "none",
                  order: visible ? visibleIndex : mountedSlots.length,
                  flex: visibleSlots.length === 1
                    ? "1 1 0px"
                    : `${Math.max(slot.size ?? 1, 0.45)} 1 0px`,
                  borderRight: !codeWorkspaceClean && !tabbed && visible && visibleIndex < visibleSlots.length - 1
                    ? "1px solid var(--border-subtle)"
                    : "0",
                }}
                onMouseDown={focusSlot}
                onFocusCapture={() => { if (!slot.focused) focusSlot(); }}
              >
                {appMode === "code" && showEditorLayout && slot.kind === "chat" && (
                  <div className="mc-code-chat-header">
                    <span className="mc-code-chat-title mc-code-chat-tab" title={conversationTitle?.trim() || (isEn ? "Chat" : "聊天")}>
                      <span className="mc-code-chat-tab-label">{isEn ? "Chat" : "聊天"}</span>
                      {conversationTitle?.trim() && <span className="sr-only">{conversationTitle.trim()}</span>}
                    </span>
                    <div className="mc-code-chat-actions">
                      {retainedToolLabel && (
                        <button
                          type="button"
                          className="btn-ghost mc-code-chat-tool-return"
                          aria-label={retainedToolLabel}
                          title={retainedToolLabel}
                          onClick={() => setRightStackTab(rightStackTab)}
                        >{retainedToolLabel}</button>
                      )}
                      <button
                        type="button"
                        className="btn-ghost mc-icon-button"
                        aria-label={tr("新聊天")}
                        title={tr("新聊天")}
                        onClick={() => {
                          const state = useAppStore.getState();
                          state.startConversationDraft(currentNewConversationOptions(state));
                        }}
                      ><Plus size={14} aria-hidden="true" /></button>
                      <button
                        ref={codeChatHistoryAnchorRef}
                        type="button"
                        className="btn-ghost mc-icon-button"
                        aria-label={isEn ? "Chat history" : "历史对话"}
                        title={isEn ? "Chat history" : "历史对话"}
                        aria-haspopup="menu"
                        aria-expanded={codeChatHistoryOpen}
                        onClick={() => setCodeChatHistoryOpen((open) => !open)}
                      ><History size={14} aria-hidden="true" /></button>
                      {codeChatHistoryOpen && (
                        <ContextMenu
                          position={{
                            x: codeChatHistoryAnchorRef.current?.getBoundingClientRect().left ?? 0,
                            y: (codeChatHistoryAnchorRef.current?.getBoundingClientRect().bottom ?? 0) + 4,
                          }}
                          anchor={codeChatHistoryAnchorRef.current ?? undefined}
                          align="end"
                          items={codeChatHistoryItems}
                          ariaLabel={isEn ? "Chat history" : "历史对话"}
                          onClose={() => setCodeChatHistoryOpen(false)}
                        />
                      )}
                      {conversationId ? (
                        <Suspense fallback={null}>
                          <LazyChatActionsButton />
                        </Suspense>
                      ) : (
                        <button
                          type="button"
                          className="btn-ghost mc-icon-button"
                          aria-label={isEn ? "More actions" : "更多操作"}
                          title={isEn ? "More actions" : "更多操作"}
                          onClick={() => setCodeChatHistoryOpen((open) => !open)}
                        ><MoreHorizontal size={14} aria-hidden="true" /></button>
                      )}
                      <button
                        type="button"
                        className="btn-ghost mc-icon-button"
                        aria-label={effectiveMaximizedSlot?.id === slot.id ? (isEn ? "Restore Chat" : "还原聊天栏") : (isEn ? "Maximize Chat" : "最大化聊天栏")}
                        title={effectiveMaximizedSlot?.id === slot.id ? (isEn ? "Restore Chat" : "还原聊天栏") : (isEn ? "Maximize Chat" : "最大化聊天栏")}
                        aria-pressed={effectiveMaximizedSlot?.id === slot.id}
                        onClick={() => togglePanelMaximized(slot.id)}
                      >{effectiveMaximizedSlot?.id === slot.id ? <Minimize2 size={13} aria-hidden="true" /> : <Maximize2 size={13} aria-hidden="true" />}</button>
                      {!compact && (
                        <button
                          type="button"
                          className="btn-ghost mc-icon-button"
                          aria-label={tr("关闭主聊天")}
                          title={isEn ? "Hide Secondary Side Bar" : "关闭辅助侧栏"}
                          onClick={() => setCodeMainChatVisible(false, { auxiliarySlotId: auxiliarySlot?.id })}
                        ><X size={14} aria-hidden="true" /></button>
                      )}
                    </div>
                  </div>
                )}
                <PanelVisibilityContext.Provider value={parentVisible && visible}>
                  <PanelContent slot={slot} active={visible} />
                </PanelVisibilityContext.Provider>
                {Boolean(bottomDock && dockTargetSlotId === slot.id && visible) && (
                  <div className="mc-code-slot-dock">{bottomDock}</div>
                )}
                {!tabbed && visible && visibleIndex < visibleSlots.length - 1 && (
                  <ResizeHandle
                    slotId={slot.id}
                    currentSize={slot.size ?? 1}
                    neighborSize={neighborSlot?.size ?? 1}
                    neighborId={neighborSlot?.id}
                    measurePairWidth={neighborSlot ? () => {
                      const deck = slotDeckRef.current;
                      if (!deck) return 0;
                      let firstWidth = 0;
                      let secondWidth = 0;
                      for (const child of deck.children) {
                        if (!(child instanceof HTMLElement)) continue;
                        if (child.dataset.panelSlotId === slot.id) firstWidth = child.getBoundingClientRect().width;
                        else if (child.dataset.panelSlotId === neighborSlot.id) secondWidth = child.getBoundingClientRect().width;
                      }
                      return firstWidth + secondWidth;
                    } : undefined}
                    onResize={resizePanel}
                  />
                )}
              </div>
            );
          })}
        </div>
        {Boolean(bottomDock && !dockTargetSlotId) && bottomDock}
      </main>
      <Suspense fallback={null}>
        <LazyImagePreviewOverlayHost />
      </Suspense>
    </div>
  );
};

const ResizeHandle = ({
  slotId,
  currentSize,
  neighborSize,
  neighborId,
  measurePairWidth,
  onResize,
}: {
  slotId: string;
  currentSize: number;
  neighborSize: number;
  neighborId?: string;
  measurePairWidth?: () => number;
  onResize: (id: string, delta: number, neighborId?: string, pairPixelWidth?: number) => void;
}) => {
  const { t: tr } = useI18n();
  const resizeCleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => () => resizeCleanupRef.current?.(), []);
  const startResize = (event: React.PointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    resizeCleanupRef.current?.();
    const handle = event.currentTarget;
    const pointerId = event.pointerId;
    const previousCursor = document.body.style.cursor;
    const previousUserSelect = document.body.style.userSelect;
    let lastX = event.clientX;
    let nextX = lastX;
    let frame: number | null = null;
    const flushResize = () => {
      const delta = nextX - lastX;
      lastX = nextX;
      if (delta) onResize(slotId, delta, neighborId, measurePairWidth?.());
    };
    const onMove = (moveEvent: PointerEvent) => {
      if (moveEvent.pointerId !== pointerId) return;
      nextX = moveEvent.clientX;
      if (frame === null) frame = requestAnimationFrame(() => {
        frame = null;
        flushResize();
      });
    };
    const cleanup = () => {
      if (frame !== null) cancelAnimationFrame(frame);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      handle.removeEventListener("lostpointercapture", finishResize);
      if (handle.hasPointerCapture?.(pointerId)) handle.releasePointerCapture?.(pointerId);
      document.body.style.cursor = previousCursor;
      document.body.style.userSelect = previousUserSelect;
      resizeCleanupRef.current = null;
    };
    const finishResize = () => { flushResize(); cleanup(); };
    const onUp = (upEvent: PointerEvent) => {
      if (upEvent.pointerId !== pointerId) return;
      finishResize();
    };
    resizeCleanupRef.current = cleanup;
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    handle.setPointerCapture?.(pointerId);
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    handle.addEventListener("lostpointercapture", finishResize);
  };
  const totalSize = Math.max(currentSize + neighborSize, 0.9);
  const currentPercent = Math.round((currentSize / totalSize) * 100);
  const resizeToPercent = (percent: number) => {
    const targetSize = totalSize * (percent / 100);
    onResize(slotId, (targetSize - currentSize) * 360, neighborId);
  };
  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const step = event.shiftKey ? 10 : 3;
    let nextPercent: number | null = null;
    if (event.key === "ArrowLeft") nextPercent = currentPercent - step;
    else if (event.key === "ArrowRight") nextPercent = currentPercent + step;
    else if (event.key === "Home") nextPercent = 18;
    else if (event.key === "End") nextPercent = 82;
    else if (event.key === "Enter") nextPercent = 50;
    if (nextPercent == null) return;
    event.preventDefault();
    resizeToPercent(Math.max(18, Math.min(82, nextPercent)));
  };

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={tr("调整主面板宽度")}
      aria-valuemin={18}
      aria-valuemax={82}
      aria-valuenow={currentPercent}
      aria-valuetext={tr("左侧面板占 {percent}%", { percent: currentPercent })}
      tabIndex={0}
      onPointerDown={startResize}
      onDoubleClick={() => resizeToPercent(50)}
      onKeyDown={handleKeyDown}
      className="mc-main-resize-handle"
      style={resizeHandleStyle}
    />
  );
};

const PanelContent = ({ slot, active }: { slot: PanelSlot; active: boolean }) => {
  const { t: tr } = useI18n();
  return (
  <div key={slot.id} className="mc-slot-content anim-fade-in">
    {slot.kind === "chat" && (
      <SafeBoundary fallback={<ChatErrorFallback />}>
        <ChatPane active={active} />
      </SafeBoundary>
    )}
    {slot.kind === "editor" && (
      <ChunkErrorBoundary>
        <Suspense fallback={<PanelSkeleton kind={slot.kind} />}>
          <SafeBoundary fallback={<PanelErrorFallback panelName={tr("编辑器")} />}>
            {/* chrome="full" renders the multi-file tab strip (open many files
                like VSCode). The store already tracks multiple editorTabs; the
                strip is what lets the user see and switch between them. */}
            <LazyEditorPanel chrome="full" />
          </SafeBoundary>
        </Suspense>
      </ChunkErrorBoundary>
    )}
    {slot.kind === "file" && (
      <ChunkErrorBoundary>
        <Suspense fallback={<PanelSkeleton kind="file" />}>
          <SafeBoundary fallback={<PanelErrorFallback panelName={tr("文件")} />}>
            <LazyFileViewerPanel tabId={slot.fileTabId!} active={active} />
          </SafeBoundary>
        </Suspense>
      </ChunkErrorBoundary>
    )}
  </div>
);
};

const mainCanvasStyle: React.CSSProperties = {
  flex: 1,
  minWidth: 0,
  minHeight: 0,
  overflow: "hidden",
  display: "flex",
  flexDirection: "column",
};

const slotDeckStyle: React.CSSProperties = {
  flex: 1,
  minWidth: 0,
  minHeight: 0,
  display: "flex",
  overflow: "hidden",
};

const slotFrameStyle: React.CSSProperties = {
  position: "relative",
  minWidth: 0,
  minHeight: 0,
  display: "flex",
  flexDirection: "column",
  overflow: "hidden",
  background: "var(--surface-base)",
};

const resizeHandleStyle: React.CSSProperties = {
  position: "absolute",
  top: 0,
  right: -4,
  zIndex: "var(--z-content)",
  width: 8,
  height: "100%",
  cursor: "col-resize",
  touchAction: "none",
};
