import { useI18n } from "../i18n";
import {
  ChevronLeft,
  ChevronRight,
  CornerDownLeft,
  Minus,
  LoaderCircle,
  Monitor,
  PanelBottom,
  PanelLeft,
  PanelRight,
  PictureInPicture2,
  Pin,
  Search,
  SidebarHidden,
  SidebarHiddenBadge,
  Square,
  Copy,
  SquarePen,
  WifiOff,
  X,
} from "../lib/icons";
import { useEffect, useRef, useState, type CSSProperties, type ReactNode, type Ref } from "react";
import { desktop, isDesktop, runtime, type DesktopMenuKey, type DesktopWindowState } from "../desktop/runtime";
import { getMacTitlebarInset } from "../desktop/platform";
import { useAppStore } from "../stores";
import { getConnectionPresentation } from "./connectionPresentation";
import { ContextMenu, type ContextMenuItem } from "../components/ContextMenu";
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

interface HeaderBarProps {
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
  const setAppMode = useAppStore((state) => state.setAppMode);
  const shortcutBindings = useAppStore((state) => state.shortcutBindings);
  const settingsOpen = useAppStore((state) => state.settingsOpen || state.modelsOpen);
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
  const terminalVisible = !rightPanelExpanded && !mainPanelMaximized && !dockCollapsed && activeBottomTab === "terminal";
  const isCodeChrome = appMode === "code" && !settingsOpen;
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
      && !conversation.archived
      && (Boolean(conversation.hasUnreadTurn) || conversation.sessionStatus === "waiting")
    )),
  );
  const archivedPreviewTitle = useArchivedPreviewStore((state) => state.conversation?.title);
  const activeConversationTitle = useAppStore((state) =>
    state.conversations.find((item) => item.id === (state.pendingConversationSwitchId || state.conversationId))?.title);
  const conversationTitle = archivedPreviewTitle ?? activeConversationTitle;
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
      const isCode = state.appMode === "code" && !(state.settingsOpen || state.modelsOpen);
      if (isCode && useWorkbenchStatusStore.getState().editorSnapshot?.canGoBack) {
        window.dispatchEvent(new Event("editor:navigate-back"));
        return;
      }
      navigatePageHistory(-1);
    };
    const forward = () => {
      const state = useAppStore.getState();
      const isCode = state.appMode === "code" && !(state.settingsOpen || state.modelsOpen);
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
  const openConversationPopout = () => {
    if (!activeConversationId) return;
    const controls = desktop()?.windowControls;
    if (!controls) return;
    const op = controls.detachTarget
      ? controls.detachTarget({ kind: "conversation", conversationId: activeConversationId })
      : controls.openConversation?.(activeConversationId);
    if (op) {
      void op.catch((error: unknown) => pushToast(error instanceof Error ? error.message : String(error), "error"));
    }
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

  return (
    <header className="header-bar mc-header" data-settings-open={settingsOpen ? "true" : undefined} style={nativeTitlebar ? {
      "--spacing-token-safe-header-left": `${getMacTitlebarInset(navigator.userAgent, windowState.isFullScreen) / windowState.zoomFactor + 6}px`,
    } as CSSProperties : undefined}>
      <div className="mc-header-start" style={nativeTitlebar ? { minWidth: leadingWidth } : undefined}>
        {leftPanelAvailable && (
          <IconButton
            label={leftPanelOpen
              ? tr("收起左侧栏")
              : hasUnreadSidebarActivity
                ? (isEn ? "Open sidebar (unread activity)" : "打开左侧栏（有未读活动）")
                : tr("打开左侧栏")}
            onClick={onToggleLeftPanel}
            active={leftPanelOpen}
            ariaControls={leftPanelControls}
            expanded={leftPanelOpen}
          >
            {leftPanelOpen
              ? <PanelLeft size={16} />
              : hasUnreadSidebarActivity
                ? <SidebarHiddenBadge size={16} />
                : <SidebarHidden size={16} />}
          </IconButton>
        )}
        {nativeTitlebar && leftPanelAvailable && !leftPanelOpen && !isCodeChrome && (
          <IconButton label={tr("新聊天")} onClick={() => window.dispatchEvent(new Event("new-conversation"))}>
            <SquarePen />
          </IconButton>
        )}
        {isCodeChrome && (
          <div className="mc-code-mode-switcher" data-testid="code-mode-switcher" role="group" aria-label={tr("工作模式")}>
            <button
              type="button"
              className="mc-code-mode-pill"
              aria-pressed={false}
              onClick={() => setAppMode("cowork")}
            >
              {isEn ? "Cowork" : tr("协作")}
            </button>
            <button
              type="button"
              className="mc-code-mode-pill"
              data-active="true"
              aria-pressed={true}
              onClick={() => setAppMode("code")}
            >
              {isEn ? "Code" : tr("代码")}
            </button>
          </div>
        )}
        {!(nativeTitlebar && settingsOpen) && <span className="mc-header-nav-group">
          <button
            type="button"
            className="mc-titlebar-navigation"
            aria-label={tr("后退")}
            title={tr("后退")}
            disabled={isCodeChrome ? !(editorCanGoBack || canGoBack) : !canGoBack}
            onClick={() => {
              if (isCodeChrome && editorCanGoBack) {
                window.dispatchEvent(new Event("editor:navigate-back"));
                return;
              }
              navigatePageHistory(-1);
            }}
          ><ChevronLeft size={16} /></button>
          <button
            type="button"
            className="mc-titlebar-navigation"
            aria-label={tr("前进")}
            title={tr("前进")}
            disabled={isCodeChrome ? !(editorCanGoForward || canGoForward) : !canGoForward}
            onClick={() => {
              if (isCodeChrome && editorCanGoForward) {
                window.dispatchEvent(new Event("editor:navigate-forward"));
                return;
              }
              navigatePageHistory(1);
            }}
          ><ChevronRight size={16} /></button>
        </span>}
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
        {isCodeChrome ? (
          <div className="mc-code-command-center-wrap">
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
        {isCodeChrome && <>
        {rightPanelAvailable && preferences?.showBottomPanel !== false && (
          <IconButton
            label={terminalVisible ? tr("关闭终端") : tr("打开终端")}
            onClick={() => {
              if (terminalVisible) closeBottomDock();
              else openBottomTab("terminal");
            }}
            active={terminalVisible}
            expanded={terminalVisible}
            className="mc-header-code-utility"
          >
            <PanelBottom />
          </IconButton>
        )}
        {!nativeTitlebar && rightPanelAvailable && (
          <IconButton
            label={rightPanelOpen ? tr("关闭右侧栏") : tr("打开右侧栏")}
            onClick={onToggleRightPanel}
            active={rightPanelOpen}
            ariaControls={rightPanelControls}
            expanded={rightPanelOpen}
            className="mc-header-right-toggle"
          >
            <PanelRight />
          </IconButton>
        )}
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
        </>}

        {nativeTitlebar && <>
          <div ref={chatActionsRef} className="mc-header-chat-actions" />
          <div ref={rightTabsRef} className="mc-header-right-tabs" />
          {rightPanelAvailable && <IconButton
            label={rightPanelOpen ? tr("关闭右侧栏") : tr("打开右侧栏")}
            onClick={onToggleRightPanel}
            active={rightPanelOpen}
            ariaControls={rightPanelControls}
            expanded={rightPanelOpen}
            className="mc-header-right-toggle"
          ><PanelRight /></IconButton>}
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
        {isDesktop() && !isPopout && !settingsOpen && activeConversationId
          && (typeof desktop()?.windowControls?.detachTarget === "function" || typeof desktop()?.windowControls?.openConversation === "function") && (
          <IconButton
            label={isEn ? "Open conversation in popout window" : "在独立窗口中打开会话"}
            onClick={openConversationPopout}
            testId="header-popout-conversation"
          >
            <PictureInPicture2 size={15} />
          </IconButton>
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
