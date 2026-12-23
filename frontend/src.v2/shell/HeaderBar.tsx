import { useI18n } from "../i18n";
import { TemporaryChatIndicator, useTemporaryChatTitle } from "./TemporaryChat";
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Code2,
  CornerDownLeft,
  Minus,
  LoaderCircle,
  Monitor,
  PanelLeft,
  PanelRight,
  Pin,
  Search,
  Settings,
  SidebarHidden,
  SidebarHiddenBadge,
  Square,
  Copy,
  SquarePen,
  WifiOff,
  X,
} from "../lib/icons";
import "./HeaderBar.css";
import { useEffect, useRef, useState, type ComponentPropsWithoutRef, type CSSProperties, type ReactElement, type ReactNode, type Ref } from "react";
import { desktop, isDesktop, runtime, type DesktopMenuKey, type DesktopWindowState } from "../desktop/runtime";
import { getMacTitlebarInset } from "../desktop/platform";
import { useAppStore } from "../stores";
import { LEFT_SIDEBAR_DEFAULT_WIDTH, readLS } from "../stores/shared-helpers";
import { getConnectionPresentation } from "./connectionPresentation";
import { ContextMenu, type ContextMenuItem } from "../components/ContextMenu";
import { Tip } from "../components/Tooltip";
import { ProjectMarkerIcon } from "../components/ProjectMarker";
import { Folder as SourceFolder } from "../lib/codex-source-icons";
import { formatShortcutForDisplay } from "../lib/keyboard-shortcuts";
import { openWorkspaceFolder } from "../workspace/openWorkspaceFolder";
import { pushToast } from "../overlays/ToastContainer";
import { navigatePageHistory, usePageHistory } from "../lib/page-navigation";
import { currentNewConversationOptions } from "../lib/new-conversation";
import { useDesktopPreferences } from "../hooks/useDesktopPreferences";
import { useArchivedPreviewStore } from "../chat/archivedPreviewStore";
import { useWorkbenchStatusStore } from "./workbenchStatusStore";
import { isCodeWorkbenchPage, useCodeWorkbenchPage } from "./workbench-page";
import { selectWorkbenchAppMode, SidebarModeMenu } from "./SidebarLeft";
import {
  SourceNavigationButton, SourceNavigationChevronLeft, SourceNavigationChevronRight, SourceNavigationNewChat, SourceNavigationSidebar,
} from "../components/SourceNavigationButton";

interface HeaderBarProps {
  sourceWorkbench?: boolean;
  onSourceWorkbenchOverlayChange?: (open: boolean) => void;
  nativeTitlebar?: boolean;
  leadingWidth?: number;
  showConversationTitle?: boolean;
  chatActionsRef?: Ref<HTMLDivElement>;
  rightTabsRef?: Ref<HTMLDivElement>;
  leftPanelControls?: string;
  leftPanelAvailable: boolean;
  leftPanelOpen: boolean;
  rightPanelControls?: string;
  rightPanelAvailable: boolean;
  sideChatFallbackButtonRef?: Ref<HTMLButtonElement>;
  rightPanelOpen: boolean;
  onToggleLeftPanel: () => void;
  onToggleRightPanel: () => void;
}

export const HeaderBar = ({
  sourceWorkbench = false,
  onSourceWorkbenchOverlayChange,
  nativeTitlebar = false,
  leadingWidth,
  showConversationTitle,
  chatActionsRef,
  rightTabsRef,
  leftPanelControls,
  leftPanelAvailable,
  leftPanelOpen,
  rightPanelControls,
  rightPanelAvailable,
  sideChatFallbackButtonRef,
  rightPanelOpen,
  onToggleLeftPanel,
  onToggleRightPanel,
}: HeaderBarProps) => {
  const { t: tr, locale } = useI18n();
  const isEn = locale === "en-US";
  const { preferences } = useDesktopPreferences();
  const isConnected = useAppStore((s) => s.isConnected);
  const connectionPhase = useAppStore((s) => s.connectionPhase);
  const reconnectAttempt = useAppStore((s) => s.reconnectAttempt);
  const reconnectMaxAttempts = useAppStore((s) => s.reconnectMaxAttempts);
  const connectionError = useAppStore((s) => s.connectionError);
  const workingDirectory = useAppStore((s) => s.workingDirectory);
  const appMode = useAppStore((state) => state.appMode);
  const shortcutBindings = useAppStore((state) => state.shortcutBindings);
  const [codeModeMenu, setCodeModeMenu] = useState<{ x: number; y: number } | null>(null);
  const codeModeTriggerRef = useRef<HTMLButtonElement>(null);
  const sidebarToggleRef = useRef<HTMLButtonElement>(null);
  const [customizeLayoutMenu, setCustomizeLayoutMenu] = useState<{ x: number; y: number } | null>(null);
  const customizeLayoutTriggerRef = useRef<HTMLButtonElement>(null);
  const settingsOpen = useAppStore((state) => state.settingsOpen);
  const modelsOpen = useAppStore((state) => state.modelsOpen);
  const settingsOrModelsOpen = settingsOpen || modelsOpen;
  const toggleQuickOpen = useAppStore((s) => s.toggleQuickOpen);
  const editorCanGoBack = useWorkbenchStatusStore((s) => Boolean(s.editorSnapshot?.canGoBack));
  const editorCanGoForward = useWorkbenchStatusStore((s) => Boolean(s.editorSnapshot?.canGoForward));
  const dockCollapsed = useAppStore((s) => s.dockCollapsed);
  const rightPanelExpanded = useAppStore((s) => s.rightPanelExpanded);
  const panelSlots = useAppStore((s) => s.panelSlots);
  const activeCodeSlot = panelSlots.find((slot) => slot.focused)
    ?? panelSlots.find((slot) => slot.kind !== "chat") ?? panelSlots.find((slot) => slot.kind === "chat");
  const mainPanelMaximized = Boolean(appMode === "code" && activeCodeSlot?.maximized && activeCodeSlot.kind !== "chat");
  const activeBottomTab = useAppStore((s) => s.activeBottomTab);
  const openBottomTab = useAppStore((s) => s.openBottomTab);
  const closeBottomDock = useAppStore((s) => s.closeBottomDock);
  const bottomPanelVisible = !rightPanelExpanded && !mainPanelMaximized && !dockCollapsed;
  const terminalVisible = bottomPanelVisible && activeBottomTab === "terminal";
  const isCodeChrome = useCodeWorkbenchPage();
  const nativeCodeChrome = isCodeChrome && nativeTitlebar;
  const quickOpenShortcut = formatShortcutForDisplay((shortcutBindings.globalSearch ?? ["Mod+P"]).filter(Boolean));

  const connection = getConnectionPresentation({
    isConnected,
    isDesktop: isDesktop(),
    hasRuntimeToken: Boolean(runtime()?.runtimeToken?.trim()),
    connectionPhase,
    reconnectAttempt,
    reconnectMaxAttempts,
    connectionError,
  }, tr);
  const projectName = workingDirectory.split(/[\\/]/).filter(Boolean).pop() || "MiniCode";
  const activeConversationId = useAppStore((state) => state.pendingConversationSwitchId || state.conversationId || null);
  const hasUnreadSidebarActivity = useAppStore((state) =>
    state.conversations.some((conversation) => (
      conversation.id !== (state.pendingConversationSwitchId || state.conversationId)
      && !conversation.ephemeral && !conversation.archived
      && (Boolean(conversation.hasUnreadTurn) || conversation.sessionStatus === "waiting")
    )),
  );
  const archivedPreviewTitle = useArchivedPreviewStore((state) => state.conversation?.title);
  const activeConversationTitle = useAppStore((state) =>
    state.conversations.find((item) => item.id === (state.pendingConversationSwitchId || state.conversationId))?.title);
  const temporaryTitle = useTemporaryChatTitle();
  const showTemporaryTitle = archivedPreviewTitle == null && temporaryTitle != null;
  const conversationTitle = archivedPreviewTitle ?? temporaryTitle ?? activeConversationTitle;
  const titleProjectName = useAppStore((state) => {
    const root = state.conversations.find((item) => item.id === (state.pendingConversationSwitchId || state.conversationId))?.workspaceRoot;
    return root ? state.recentWorkspaces.find((item) => item.path === root)?.name
      || root.split(/[\\/]/).filter(Boolean).pop() : undefined;
  });
  const titleProjectAppearance = useAppStore((state) => {
    const root = state.conversations.find((item) => item.id === (state.pendingConversationSwitchId || state.conversationId))?.workspaceRoot;
    return root ? state.recentWorkspaces.find((item) => item.path === root)?.appearance : undefined;
  });
  const computedWindowTitle = (() => {
    if (showTemporaryTitle) return `${temporaryTitle} — MiniCode`;
    const chatTitle = conversationTitle?.trim();
    const proj = (titleProjectName || projectName || "").trim();
    if (chatTitle && proj && proj !== "MiniCode") return `${chatTitle} — ${proj} — MiniCode`;
    if (chatTitle) return `${chatTitle} — MiniCode`;
    if (proj && proj !== "MiniCode") return `${proj} — MiniCode`;
    return "MiniCode";
  })();
  useEffect(() => {
    if (typeof document !== "undefined") document.title = computedWindowTitle;
    const setTitle = desktop()?.windowControls?.setTitle;
    if (isDesktop() && typeof setTitle === "function") {
      void setTitle(computedWindowTitle).catch(() => {});
    }
  }, [computedWindowTitle]);
  const { canGoBack, canGoForward } = usePageHistory();
  useEffect(() => {
    const back = () => {
      const state = useAppStore.getState();
      const isCode = isCodeWorkbenchPage(state);
      if (isCode && useWorkbenchStatusStore.getState().editorSnapshot?.canGoBack) {
        window.dispatchEvent(new Event("editor:navigate-back"));
        return;
      }
      navigatePageHistory(-1);
    };
    const forward = () => {
      const state = useAppStore.getState();
      const isCode = isCodeWorkbenchPage(state);
      if (isCode && useWorkbenchStatusStore.getState().editorSnapshot?.canGoForward) {
        window.dispatchEvent(new Event("editor:navigate-forward"));
        return;
      }
      navigatePageHistory(1);
    };
    window.addEventListener("navigate-back", back);
    window.addEventListener("navigate-forward", forward);
    return () => { window.removeEventListener("navigate-back", back); window.removeEventListener("navigate-forward", forward); };
  }, []);
  const [menu, setMenu] = useState<{ key: DesktopMenuKey; x: number; y: number } | null>(null);
  useEffect(() => {
    onSourceWorkbenchOverlayChange?.(Boolean(menu || codeModeMenu || customizeLayoutMenu));
    return () => onSourceWorkbenchOverlayChange?.(false);
  }, [menu, codeModeMenu, customizeLayoutMenu, onSourceWorkbenchOverlayChange]);
  const [windowState, setWindowState] = useState<DesktopWindowState>(() => ({
    isMaximized: false,
    isFocused: document.hasFocus(),
    isFullScreen: nativeTitlebar && window.matchMedia("(display-mode: fullscreen)").matches,
    zoomFactor: 1,
  }));
  useEffect(() => {
    if (!isDesktop()) return;
    const controls = desktop()!.windowControls;
    const unsubscribe = controls.onStateChanged(setWindowState);
    void controls.getState().then(setWindowState);
    return unsubscribe;
  }, []);
  const windowMaximized = windowState.isMaximized;
  const initialNav = runtime()?.initialNavigation;
  const isPopout = Boolean(
    runtime()?.windowOwnerId === "popout"
    || initialNav?.popout
    || (initialNav?.detached && (!initialNav.detachedKind || initialNav.detachedKind === "conversation"))
    || windowState.isPopout,
  );
  const [alwaysOnTop, setAlwaysOnTop] = useState(Boolean(windowState.isAlwaysOnTop));
  const alwaysOnTopToggledRef = useRef(false);
  useEffect(() => {
    if (typeof windowState.isAlwaysOnTop === "boolean" && !alwaysOnTopToggledRef.current) {
      setAlwaysOnTop(windowState.isAlwaysOnTop);
    }
  }, [windowState.isAlwaysOnTop]);
  const toggleAlwaysOnTop = () => {
    const fn = desktop()?.windowControls?.setAlwaysOnTop;
    if (!fn) return;
    alwaysOnTopToggledRef.current = true;
    void fn(!alwaysOnTop)
      .then((next) => {
        const pinned = Boolean(next);
        setAlwaysOnTop(pinned);
        setWindowState((prev) => ({ ...prev, isAlwaysOnTop: pinned }));
      })
      .catch((error: unknown) => pushToast(error instanceof Error ? error.message : String(error), "error"));
  };
  const returnPopoutToMain = () => {
    const fn = desktop()?.windowControls?.returnToMain;
    if (!fn) return;
    void fn({ conversationId: activeConversationId })
      .catch((error: unknown) => pushToast(error instanceof Error ? error.message : String(error), "error"));
  };
  const toggleCodeBottomPanel = () => {
    if (bottomPanelVisible) closeBottomDock();
    else openBottomTab(activeBottomTab || "terminal");
  };
  const browserEditTarget = useRef<HTMLElement | null>(null);
  const editSelection = (command: string) => {
    browserEditTarget.current?.focus({ preventScroll: true });
    document.execCommand(command);
  };

  const browserMenuItems = (key: DesktopMenuKey): ContextMenuItem[] => {
    const state = useAppStore.getState();
    if (key === "file") return [
      { label: tr("新聊天"), onClick: () => state.startConversationDraft(currentNewConversationOptions(state)) },
      { label: tr("打开文件夹…"), onClick: () => { void openWorkspaceFolder(); } },
      { label: tr("设置…"), onClick: () => { if (!state.settingsOpen) state.toggleSettings(); } },
    ];
    if (key === "edit") return [
      { label: tr("撤销"), onClick: () => editSelection("undo") },
      { label: tr("重做"), onClick: () => editSelection("redo") },
      { label: tr("复制"), onClick: () => editSelection("copy") },
      { label: tr("全选"), onClick: () => editSelection("selectAll") },
    ];
    if (key === "view") return [
      { label: leftPanelOpen ? tr("收起左侧栏") : tr("打开左侧栏"), onClick: onToggleLeftPanel },
      { label: rightPanelOpen ? tr("关闭右侧栏") : tr("打开右侧栏"), onClick: onToggleRightPanel },
      { label: tr("打开终端"), onClick: () => state.openTerminal() },
    ];
    return [{ label: tr("键盘快捷键"), onClick: () => { if (!state.shortcutsHelpOpen) state.toggleShortcutsHelp(); } }];
  };

  const effectiveLeadingWidth = nativeTitlebar && leadingWidth === LEFT_SIDEBAR_DEFAULT_WIDTH && readLS("minicode.layout.left-width") === null
    ? 232
    : leadingWidth;
  const nativeNavigation = nativeTitlebar && !isCodeChrome && !settingsOrModelsOpen;
  const showNewChat = nativeTitlebar && leftPanelAvailable && !leftPanelOpen && !isCodeChrome;
  const newChat = () => window.dispatchEvent(new Event("new-conversation"));
  const NavigationButton = isCodeChrome ? "button" : HeaderNavigationButton;
  const SidebarHeaderControl = isCodeChrome ? IconButton : SourceHeaderIconButton;
  const navGroupNode = !(nativeTitlebar && settingsOrModelsOpen) ? (
    <span className="mc-header-nav-group">
      <NavigationButton
        type="button"
        className="mc-titlebar-navigation"
        aria-label={tr("后退")}
        title={nativeNavigation ? (isEn ? "Back" : "返回") : tr("后退")}
        {...(nativeNavigation && { bindings: shortcutBindings.navigateBack })}
        disabled={isCodeChrome ? !(editorCanGoBack || canGoBack) : !canGoBack}
        onClick={() => {
          if (isCodeChrome && editorCanGoBack) {
            window.dispatchEvent(new Event("editor:navigate-back"));
            return;
          }
          navigatePageHistory(-1);
        }}
      >{isCodeChrome ? <ChevronLeft size={16} /> : <SourceNavigationChevronLeft size={16} />}</NavigationButton>
      <NavigationButton
        type="button"
        className="mc-titlebar-navigation"
        aria-label={tr("前进")}
        title={tr("前进")}
        {...(nativeNavigation && { bindings: shortcutBindings.navigateForward })}
        disabled={isCodeChrome ? !(editorCanGoForward || canGoForward) : !canGoForward}
        onClick={() => {
          if (isCodeChrome && editorCanGoForward) {
            window.dispatchEvent(new Event("editor:navigate-forward"));
            return;
          }
          navigatePageHistory(1);
        }}
      >{nativeNavigation ? <SourceNavigationChevronRight size={16} /> : <ChevronRight size={16} />}</NavigationButton>
    </span>
  ) : null;

  return (
    <header className="header-bar mc-header" data-code-titlebar={nativeCodeChrome || undefined} data-settings-open={settingsOrModelsOpen ? "true" : undefined} style={nativeTitlebar ? {
      "--spacing-token-safe-header-left": `${getMacTitlebarInset(navigator.userAgent, windowState.isFullScreen) / windowState.zoomFactor + 6}px`,
    } as CSSProperties : undefined}>
      <div className="mc-header-start" data-sidebar-controls={nativeNavigation && leftPanelAvailable ? (leftPanelOpen ? "expanded" : "collapsed") : undefined}
        style={nativeTitlebar && !nativeCodeChrome ? { minWidth: effectiveLeadingWidth } : undefined}>
        {leftPanelAvailable && !nativeCodeChrome && (
          <SidebarHeaderControl
            buttonRef={sidebarToggleRef}
            label={leftPanelOpen
              ? tr("收起左侧栏")
              : hasUnreadSidebarActivity
                ? (isEn ? "Open sidebar (unread activity)" : "打开左侧栏（有未读活动）")
                : tr("打开左侧栏")}
            onClick={onToggleLeftPanel}
            {...(nativeNavigation && {
              bindings: shortcutBindings.leftSidebar,
              tooltip: isEn ? "Toggle sidebar" : "显示/隐藏侧边栏",
              standalone: leftPanelOpen,
            })}
            active={leftPanelOpen}
            ariaControls={leftPanelControls}
            expanded={leftPanelOpen}
          >
            {leftPanelOpen
              ? nativeNavigation ? <SourceNavigationSidebar size={16} /> : <PanelLeft size={16} />
              : hasUnreadSidebarActivity
                ? <SidebarHiddenBadge size={16} />
                : <SidebarHidden size={16} />}
          </SidebarHeaderControl>
        )}
        {isCodeChrome && (sourceWorkbench || leftPanelControls === "workbench-code-explorer") && (
          <button
            ref={codeModeTriggerRef}
            type="button"
            className="btn-ghost mc-icon-button mc-header-icon-button"
            aria-label={tr("切换工作模式")}
            title={tr("切换工作模式")}
            aria-haspopup="menu"
            aria-expanded={Boolean(codeModeMenu)}
            onClick={(event) => {
              const bounds = event.currentTarget.getBoundingClientRect();
              setCodeModeMenu(codeModeMenu ? null : { x: bounds.left, y: bounds.bottom + 5 });
            }}
          >
            <Code2 size={15} />
          </button>
        )}
        {!isCodeChrome && navGroupNode}
        {showNewChat && (nativeNavigation ? (
          <HeaderShortcutTip title={tr("新聊天")} bindings={shortcutBindings.newConversation}>
            <button type="button" className="mc-header-new-chat" aria-label={tr("新聊天")} onClick={newChat}>
              <SourceNavigationNewChat size={16} />
            </button>
          </HeaderShortcutTip>
        ) : (
          <SourceHeaderIconButton label={tr("新聊天")} onClick={newChat}>
            <SquarePen />
          </SourceHeaderIconButton>
        ))}
      </div>

      <div className="mc-header-center">
        {!nativeTitlebar && <nav className="mc-titlebar-menus" aria-label={tr("应用菜单")}>
          {([['file', tr("文件")], ['edit', tr("编辑")], ['view', tr("视图")], ['help', tr("帮助")]] as const).map(([key, label]) => <button key={key} type="button" aria-haspopup="menu" aria-expanded={menu?.key === key} onMouseDown={(event) => event.preventDefault()} onClick={(event) => {
            const native = desktop();
            if (native) {
              setMenu(null);
              void native.menu.popup(key).catch((error: Error) => pushToast(error.message, "error"));
            } else {
              browserEditTarget.current = document.activeElement as HTMLElement;
              const bounds = event.currentTarget.getBoundingClientRect();
              setMenu(menu?.key === key ? null : { key, x: bounds.left, y: bounds.bottom + 4 });
            }
          }}>{label}</button>)}
        </nav>}
        {isCodeChrome && !sourceWorkbench ? (
          <div className="mc-code-command-center-wrap">
            {navGroupNode}
            <button
              type="button"
              ref={sideChatFallbackButtonRef}
              className="mc-code-command-center"
              data-testid="code-command-center"
              aria-label={isEn ? `Command Center (${projectName})` : `${tr("命令面板")}（${projectName}）`}
              title={
                quickOpenShortcut
                  ? (isEn
                    ? `Search ${projectName} (files, > commands, @ symbols, # workspace symbols, : line) · ${quickOpenShortcut}`
                    : `在 ${projectName} 中搜索文件，或输入 > 命令、@ 符号、# 项目符号、: 行号 · ${quickOpenShortcut}`)
                  : (isEn
                    ? `Search ${projectName} (files, > commands, @ symbols, # workspace symbols, : line)`
                    : `在 ${projectName} 中搜索文件，或输入 > 命令、@ 符号、# 项目符号、: 行号`)
              }
              onClick={() => toggleQuickOpen()}
            >
              <Search size={13} aria-hidden="true" />
              <span className="mc-code-command-center-label">{projectName}</span>
              {quickOpenShortcut && <kbd className="mc-code-command-center-kbd">{quickOpenShortcut}</kbd>}
            </button>
          </div>
        ) : nativeTitlebar && showConversationTitle && showTemporaryTitle ? (
          activeConversationId && <div className="mc-header-thread-title" data-static="true">
            <TemporaryChatIndicator title={temporaryTitle} />
          </div>
        ) : nativeTitlebar && showConversationTitle && (conversationTitle || rightPanelOpen) && (
          <div className="mc-header-thread-title" data-static="true" title={conversationTitle?.trim() || tr("聊天")}>
            {titleProjectName && (
              <span className="mc-header-thread-project" title={titleProjectName} aria-hidden="true">
                {titleProjectAppearance ? <ProjectMarkerIcon appearance={titleProjectAppearance} size={16} /> : <SourceFolder size={16} />}
              </span>
            )}
            <span className="mc-header-thread-title-text">{conversationTitle?.trim() || tr("聊天")}</span>
          </div>
        )}
        <span className="mc-header-project-accessible" aria-label={projectName} title={workingDirectory || "MiniCode"} />
        <div className="mc-header-drag-region" onDoubleClick={nativeTitlebar ? undefined : () => desktop()?.windowControls.maximize()} />
      </div>

      <div className="mc-header-end">
        {sourceWorkbench && rightPanelAvailable && <SourceHeaderIconButton
          label={rightPanelOpen ? tr("关闭右侧栏") : tr("打开右侧栏")}
          onClick={onToggleRightPanel}
          active={rightPanelOpen}
          ariaControls={rightPanelControls}
          expanded={rightPanelOpen}
          className="mc-header-right-toggle"
        ><PanelRight /></SourceHeaderIconButton>}
        {isCodeChrome && !sourceWorkbench && <>
        <span
          role="img"
          aria-label={connection.accessibleLabel}
          title={connection.accessibleLabel}
          className={`mc-connection-status${isConnected ? " mc-connected-status" : ""}`}
          data-connected={isConnected ? "true" : "false"}
          data-kind={connection.kind}
        >
          {connection.kind === "preview" && <Monitor aria-hidden="true" />}
          {(connection.kind === "connecting" || connection.kind === "reconnecting") && <LoaderCircle className="mc-connection-status-spinner" aria-hidden="true" />}
          {(connection.kind === "warning" || connection.kind === "failed") && <WifiOff aria-hidden="true" />}
          {connection.shortLabel && <span className="mc-connection-label">{connection.shortLabel}</span>}
        </span>
        {nativeTitlebar && <>
          <div ref={chatActionsRef} className="mc-header-chat-actions" />
          <div ref={rightTabsRef} className="mc-header-right-tabs" />
        </>}
        <div
          className="mc-header-layout-controls"
          role="group"
          aria-label={isEn ? "Layout Controls" : "布局控制"}
          data-testid="code-layout-controls"
        >
          {leftPanelAvailable && (
            <IconButton
              label={isEn ? "Toggle Primary Side Bar" : "切换主侧栏"}
              onClick={onToggleLeftPanel}
              active={leftPanelOpen}
              ariaControls={leftPanelControls}
              expanded={leftPanelOpen}
              className="mc-header-code-utility"
              testId="header-layout-primary-sidebar"
            >
              <VscodeLayoutIcon kind="primary-sidebar" active={leftPanelOpen} />
            </IconButton>
          )}
          {rightPanelAvailable && preferences?.showBottomPanel !== false && (
            <IconButton
              label={terminalVisible ? tr("关闭终端") : tr("打开终端")}
              onClick={toggleCodeBottomPanel}
              active={bottomPanelVisible}
              expanded={bottomPanelVisible}
              className="mc-header-code-utility"
              testId="header-layout-bottom-panel"
            >
              <VscodeLayoutIcon kind="panel" active={bottomPanelVisible} />
            </IconButton>
          )}
          {rightPanelAvailable && (
            <IconButton
              label={rightPanelOpen ? tr("关闭右侧栏") : tr("打开右侧栏")}
              onClick={onToggleRightPanel}
              active={rightPanelOpen}
              ariaControls={rightPanelControls}
              expanded={rightPanelOpen}
              className="mc-header-right-toggle mc-header-code-utility"
              testId="header-layout-secondary-sidebar"
            >
              <VscodeLayoutIcon kind="secondary-sidebar" active={rightPanelOpen} />
            </IconButton>
          )}
          {(leftPanelAvailable || rightPanelAvailable) && (
            <IconButton
              buttonRef={customizeLayoutTriggerRef}
              label={isEn ? "Customize Layout…" : "自定义布局…"}
              onClick={() => {
                const bounds = customizeLayoutTriggerRef.current?.getBoundingClientRect();
                setCustomizeLayoutMenu(customizeLayoutMenu || !bounds ? null : { x: bounds.right, y: bounds.bottom + 4 });
              }}
              active={Boolean(customizeLayoutMenu)}
              expanded={Boolean(customizeLayoutMenu)}
              className="mc-header-code-utility"
              testId="header-layout-customize"
            >
              <VscodeLayoutIcon kind="customize" active={Boolean(customizeLayoutMenu)} />
            </IconButton>
          )}
        </div>
        </>}

        {!isCodeChrome && nativeTitlebar && <>
          <div ref={chatActionsRef} className="mc-header-chat-actions" />
          <div ref={rightTabsRef} className="mc-header-right-tabs" />
          {rightPanelAvailable && <SourceHeaderIconButton
            label={rightPanelOpen ? tr("关闭右侧栏") : tr("打开右侧栏")}
            onClick={onToggleRightPanel}
            active={rightPanelOpen}
            ariaControls={rightPanelControls}
            expanded={rightPanelOpen}
            className="mc-header-right-toggle"
          ><PanelRight /></SourceHeaderIconButton>}
        </>}
        {isDesktop() && isPopout && (
          <>
            {typeof desktop()?.windowControls?.setAlwaysOnTop === "function" && (
              <IconButton
                label={alwaysOnTop ? (isEn ? "Unpin window from top" : "取消窗口置顶") : (isEn ? "Pin window on top" : "窗口置顶")}
                onClick={toggleAlwaysOnTop}
                active={alwaysOnTop}
                pressed={alwaysOnTop}
                testId="popout-always-on-top"
              >
                <Pin size={15} />
              </IconButton>
            )}
            {typeof desktop()?.windowControls?.returnToMain === "function" && (
              <IconButton
                label={isEn ? "Return to main window" : "还原到主窗口"}
                onClick={returnPopoutToMain}
                testId="popout-return-to-main"
              >
                <CornerDownLeft size={15} />
              </IconButton>
            )}
          </>
        )}
        {!nativeTitlebar && isDesktop() && (
          <div className="mc-window-controls">
            <WindowControlButton label={tr("最小化")} onClick={() => desktop()?.windowControls.minimize()}>
              <Minus size={14} />
            </WindowControlButton>
            <WindowControlButton label={windowMaximized ? tr("还原窗口") : tr("最大化")} onClick={() => desktop()?.windowControls.maximize()}>
              {windowMaximized ? <Copy size={14} /> : <Square size={14} />}
            </WindowControlButton>
            <WindowControlButton label={tr("关闭")} onClick={() => desktop()?.windowControls.close()} danger>
              <X size={14} />
            </WindowControlButton>
          </div>
        )}
      </div>
      {menu && <ContextMenu items={browserMenuItems(menu.key)} position={{ x: menu.x, y: menu.y }} onClose={() => setMenu(null)} />}
      {isCodeChrome && codeModeMenu && (
        <SidebarModeMenu
          position={codeModeMenu}
          mode="code"
          onClose={() => setCodeModeMenu(null)}
          onRestoreFocus={() => (codeModeTriggerRef.current ?? sidebarToggleRef.current)?.focus()}
          onSelect={(mode) => selectWorkbenchAppMode(mode)}
        />
      )}
      {isCodeChrome && customizeLayoutMenu && (
        <ContextMenu
          position={customizeLayoutMenu}
          anchor={customizeLayoutTriggerRef.current ?? undefined}
          returnFocusTo={customizeLayoutTriggerRef.current ?? undefined}
          align="end"
          ariaLabel={isEn ? "Customize Layout" : "自定义布局"}
          onClose={() => setCustomizeLayoutMenu(null)}
          items={[
            ...(leftPanelAvailable ? [{
              label: isEn ? "Primary Side Bar" : "主侧栏",
              icon: leftPanelOpen ? <Check size={14} /> : undefined,
              onClick: onToggleLeftPanel,
            }] : []),
            ...(rightPanelAvailable && preferences?.showBottomPanel !== false ? [{
              label: isEn ? "Panel" : "底部面板",
              icon: bottomPanelVisible ? <Check size={14} /> : undefined,
              onClick: toggleCodeBottomPanel,
            }] : []),
            ...(rightPanelAvailable ? [{
              label: isEn ? "Secondary Side Bar" : "辅助侧栏",
              icon: rightPanelOpen ? <Check size={14} /> : undefined,
              onClick: onToggleRightPanel,
            }] : []),
            { label: "", separator: true },
            {
              label: isEn ? "Appearance Settings…" : "外观与布局设置…",
              icon: <Settings size={14} />,
              onClick: () => {
                const state = useAppStore.getState();
                state.setSettingsTab("appearance");
                if (!state.settingsOpen) state.toggleSettings();
              },
            },
          ]}
        />
      )}
    </header>
  );
};

const IconButton = ({
  active,
  ariaControls,
  buttonRef,
  className = "",
  children,
  expanded,
  label,
  onClick,
  pressed,
  testId,
}: {
  active?: boolean;
  ariaControls?: string;
  buttonRef?: Ref<HTMLButtonElement>;
  className?: string;
  children: ReactNode;
  expanded?: boolean;
  label: string;
  onClick: () => void;
  pressed?: boolean;
  testId?: string;
}) => (
  <button
    type="button"
    ref={buttonRef}
    title={label}
    aria-label={label}
    aria-controls={ariaControls}
    aria-expanded={expanded}
    aria-pressed={pressed}
    data-testid={testId}
    className={`btn-ghost mc-icon-button mc-header-icon-button ${className}`}
    data-active={active ? "true" : "false"}
    onClick={onClick}
  >
    {children}
  </button>
);

// RSO8.tQ / uU9h.T show the current primary binding, including for disabled history.
function HeaderNavigationButton({
  bindings, buttonRef, title, ...props
}: ComponentPropsWithoutRef<typeof SourceNavigationButton> & { bindings?: string[]; buttonRef?: Ref<HTMLButtonElement> }) {
  const control = <SourceNavigationButton ref={buttonRef} title={bindings ? undefined : title} {...props} />;
  return bindings ? <HeaderShortcutTip title={title} bindings={bindings}>{control}</HeaderShortcutTip> : control;
}

function HeaderShortcutTip({ title, bindings, children }: { title?: string; bindings: string[]; children: ReactElement }) {
  const shortcut = formatShortcutForDisplay(bindings[0] ?? "");
  return <Tip lazyTrigger keepOpenOnPointerDown side="bottom" content={shortcut ? (
    <span className="mc-header-shortcut-tip">
      <span>{title}</span>
      <kbd>{shortcut.endsWith("[") || shortcut.endsWith("]")
        ? <span>{shortcut.slice(0, -1)}<span className="mc-header-shortcut-bracket">{shortcut.slice(-1)}</span></span>
        : shortcut}</kbd>
    </span>
  ) : title}>{children}</Tip>;
}

const SourceHeaderIconButton = ({
  ariaControls, buttonRef, className = "", children, expanded, label, onClick, pressed, testId, bindings, tooltip, standalone = true,
}: Parameters<typeof IconButton>[0] & { bindings?: string[]; tooltip?: string; standalone?: boolean }) => (
  <HeaderNavigationButton
    buttonRef={buttonRef}
    bindings={bindings}
    title={tooltip ?? label}
    aria-label={label}
    aria-controls={ariaControls}
    aria-expanded={expanded}
    aria-pressed={pressed}
    data-testid={testId}
    className={`mc-header-icon-button ${className}`}
    selected={false}
    standalone={standalone}
    onClick={onClick}
  >{children}</HeaderNavigationButton>
);

const VscodeLayoutIcon = ({
  kind,
  active,
}: {
  kind: "primary-sidebar" | "panel" | "secondary-sidebar" | "customize";
  active: boolean;
}) => {
  if (kind === "primary-sidebar") {
    return (
      <svg width={16} height={16} viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <rect x="1.5" y="2.5" width="13" height="11" rx="1.5" stroke="currentColor" strokeWidth="1.2" />
        {active
          ? <rect x="2" y="3" width="4.2" height="10" rx="0.8" fill="currentColor" />
          : <line x1="5.8" y1="2.8" x2="5.8" y2="13.2" stroke="currentColor" strokeWidth="1.2" />}
      </svg>
    );
  }
  if (kind === "panel") {
    return (
      <svg width={16} height={16} viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <rect x="1.5" y="2.5" width="13" height="11" rx="1.5" stroke="currentColor" strokeWidth="1.2" />
        {active
          ? <rect x="2" y="9.2" width="12" height="3.8" rx="0.8" fill="currentColor" />
          : <line x1="1.8" y1="9.6" x2="14.2" y2="9.6" stroke="currentColor" strokeWidth="1.2" />}
      </svg>
    );
  }
  if (kind === "secondary-sidebar") {
    return (
      <svg width={16} height={16} viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <rect x="1.5" y="2.5" width="13" height="11" rx="1.5" stroke="currentColor" strokeWidth="1.2" />
        {active
          ? <rect x="9.8" y="3" width="4.2" height="10" rx="0.8" fill="currentColor" />
          : <line x1="10.2" y1="2.8" x2="10.2" y2="13.2" stroke="currentColor" strokeWidth="1.2" />}
      </svg>
    );
  }
  return (
    <svg width={16} height={16} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <rect x="1.5" y="2.5" width="13" height="11" rx="1.5" stroke="currentColor" strokeWidth="1.2" />
      <line x1="5.5" y1="2.8" x2="5.5" y2="13.2" stroke="currentColor" strokeWidth="1.15" />
      <line x1="10.5" y1="2.8" x2="10.5" y2="13.2" stroke="currentColor" strokeWidth="1.15" />
      <line x1="5.5" y1="9.6" x2="10.5" y2="9.6" stroke="currentColor" strokeWidth="1.15" />
    </svg>
  );
};

const WindowControlButton = ({
  children,
  danger,
  label,
  onClick,
}: {
  children: ReactNode;
  danger?: boolean;
  label: string;
  onClick: () => void;
}) => (
  <button
    type="button"
    title={label}
    aria-label={label}
    onClick={onClick}
    className={`mc-window-control${danger ? " mc-window-control-danger" : ""}`}
  >
    {children}
  </button>
);
