import { useI18n, type Translate } from "../i18n";
import { lazy, memo, Suspense, useCallback, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { RefreshCw, X } from "../lib/icons";
import { getWebSocket } from "../hooks/useWebSocket";
import { openNewBrowserTab } from "../chat/openWebInBrowser";
import { HeaderBar } from "./HeaderBar";
import { SidebarLeft } from "./SidebarLeft";
import { NavigationRail } from "./NavigationRail";
import { SidebarRight } from "./SidebarRight";
import { MainSlots } from "./MainSlots";
import { ChatPane } from "../chat/ChatPane";
import { OrdinaryVisualizationProvider } from "../chat/visualizations/OrdinaryVisualizationSurface";
import { useAppStore } from "../stores";
import { selectPreviewSurface } from "../lib/preview-projection";
import { isCompactWorkbenchViewport, LEFT_SIDEBAR_RAIL_MIN_WIDTH } from "../stores/shared-helpers";
import { effectiveLeftSidebarWidth } from "./useLeftSidebarResize";
import { SafeBoundary } from "./ChunkErrorBoundary";
import { ChatErrorFallback } from "../components/ChatErrorFallback";
import { isDesktop, runtime } from "../desktop/runtime";
import { isMacDesktop } from "../desktop/platform";
import { useEscapeKey, useFocusTrap } from "../hooks/useFocusTrap";
import { useDesktopPreferences } from "../hooks/useDesktopPreferences";
import { getConnectionPresentation } from "./connectionPresentation";
import { toggleAutomationsSidebar, useAutomationsPageState, useThreadAutomationEditors } from "../lib/automations-navigation";
import { capabilityFeatureEnabled } from "../protocol/capabilities";
import { mcpAppTabId, useMcpAppSurfaces } from "../chat/mcp-apps/app-surfaces";
import { listOwnedSideChatThreads } from "../chat/openSideChat";
import { hasFocusedInspectorRecord } from "../stores/inspector-slice";
import { allowDebugMenu } from "../lib/desktop-debug";
import { usePlanSidePanels } from "../lib/plan-side-panel";
import { PanelVisibilityContext } from "./panelVisibility";
import { setCodeMainChatVisible, type CodeMainChatVisibility } from "./code-main-chat";
import { isCodeWorkbenchPage } from "./workbench-page";
import { CodeWorkspaceFrame } from "./CodeWorkspaceFrame";

const SkillsMarketplace = lazy(() => import("../overlays/SkillsMarketplace").then((m) => ({ default: m.SkillsMarketplace })));
const ProjectsPage = lazy(() => import("./ProjectsPage").then((m) => ({ default: m.ProjectsPage })));
const ScheduledTasksPage = lazy(() => import("../overlays/ScheduledTasksPage").then(module => ({ default: module.ScheduledTasksPage })));
const LazyBottomDock = lazy(() => import("./BottomDock").then((m) => ({ default: m.BottomDock })));
const LazyWorkbenchStatusBar = lazy(() => import("./WorkbenchStatusBar").then((m) => ({ default: m.WorkbenchStatusBar })));

const useWorkbenchWidth = () => {
  const [width, setWidth] = useState(() => window.innerWidth);
  useEffect(() => {
    const onResize = () => setWidth(window.innerWidth);
    onResize();
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  return width;
};

const currentConnectionPresentation = (state: {
  isConnected: boolean;
  connectionPhase: Parameters<typeof getConnectionPresentation>[0]["connectionPhase"];
  reconnectAttempt: number;
  reconnectMaxAttempts: number | null;
  connectionError: string | null;
}, tr: Translate) => getConnectionPresentation({
  isConnected: state.isConnected,
  isDesktop: isDesktop(),
  hasRuntimeToken: Boolean(runtime()?.runtimeToken?.trim()),
  connectionPhase: state.connectionPhase,
  reconnectAttempt: state.reconnectAttempt,
  reconnectMaxAttempts: state.reconnectMaxAttempts,
  connectionError: state.connectionError,
}, tr);

const ConnectionBanner = () => {
  const { t: tr, locale } = useI18n();
  const isConnected = useAppStore((s) => s.isConnected);
  const connectionPhase = useAppStore((s) => s.connectionPhase);
  const reconnectAttempt = useAppStore((s) => s.reconnectAttempt);
  const reconnectMaxAttempts = useAppStore((s) => s.reconnectMaxAttempts);
  const connectionError = useAppStore((s) => s.connectionError);
  const remoteHostName = runtime()?.remoteHost?.displayName?.trim() || "";
  const connectionState = {
    isConnected,
    connectionPhase,
    reconnectAttempt,
    reconnectMaxAttempts,
    connectionError,
  };
  const presentation = currentConnectionPresentation(connectionState, tr);
  const baseBannerMessage = presentation.bannerMessage ?? "";
  const bannerMessage = remoteHostName && baseBannerMessage && !baseBannerMessage.includes(remoteHostName)
    ? `${remoteHostName} · ${baseBannerMessage}`
    : presentation.bannerMessage;
  const previousAnnouncementRef = useRef(presentation.accessibleLabel);
  const [announcement, setAnnouncement] = useState(
    presentation.accessibleLabel,
  );
  useEffect(() => {
    if (previousAnnouncementRef.current === presentation.accessibleLabel) return;
    previousAnnouncementRef.current = presentation.accessibleLabel;
    setAnnouncement(presentation.accessibleLabel);
  }, [presentation.accessibleLabel]);
  const retryLabel = connectionPhase === "failed"
    ? tr("重新连接")
    : (locale === "en-US" ? "Retry" : tr("重试"));
  return (
    <>
      <span role="status" aria-live="polite" aria-atomic="true" className="sr-only">
        {announcement}
      </span>
      {!connectionState.isConnected && (
        <div
          className="mc-connection-banner"
          data-kind={presentation.kind}
          data-phase={connectionPhase}
        >
          <span className="mc-connection-banner-dot" aria-hidden="true" />
          <span>{bannerMessage}</span>
          <button
            type="button"
            className="mc-connection-retry"
            data-testid="connection-banner-retry"
            onClick={() => getWebSocket()?.reconnect()}
          >
            <RefreshCw size={13} aria-hidden="true" />
            {retryLabel}
          </button>
        </div>
      )}
    </>
  );
};

const ChatModeShell = () => (
  <div
    className="mc-main-surface flex-1 min-h-0 flex flex-col overflow-hidden w-full"
    style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column", overflow: "hidden", width: "100%" }}
  >
    <SafeBoundary fallback={<ChatErrorFallback />}>
      <ChatPane />
    </SafeBoundary>
  </div>
);

const WorkbenchModeShell = ({
  mode,
  floating,
  bottomDock,
  titlebarActions,
  rightSidebarInline = false,
  onCodeChatVisibilityChange,
}: {
  mode: "cowork" | "code";
  floating?: boolean;
  bottomDock?: ReactNode;
  titlebarActions?: HTMLDivElement | null;
  rightSidebarInline?: boolean;
  onCodeChatVisibilityChange?: (visibility: CodeMainChatVisibility) => void;
}) => {
  const ensureCodeLayout = useAppStore((s) => s.ensureCodeLayout);
  const workbenchLayout = useAppStore((s) => s.workbenchLayout);
  useEffect(() => {
    if (mode === "code") ensureCodeLayout();
  }, [ensureCodeLayout, mode]);
  return (
    <>
      <div
        className="flex-1 flex overflow-hidden min-h-0"
        style={{ flex: 1, display: "flex", overflow: "hidden", minWidth: 0, minHeight: 0 }}
      >
        <MainSlots
          mode={mode === "cowork" ? "tabs" : workbenchLayout}
          forceChat={mode === "cowork"}
          floating={floating}
          bottomDock={bottomDock}
          titlebarActions={titlebarActions}
          rightSidebarInline={rightSidebarInline}
          onCodeChatVisibilityChange={onCodeChatVisibilityChange}
        />
      </div>
    </>
  );
};

const NarrowSidebarDrawer = ({
  children,
  id,
  label,
  onClose,
  side,
  modal = true,
  open = true,
}: {
  children: ReactNode;
  id: string;
  label: string;
  onClose: () => void;
  side: "left" | "right";
  modal?: boolean;
  open?: boolean;
}) => {
  const { t: tr } = useI18n();
  const dialogRef = useFocusTrap(modal && open);
  useEscapeKey(onClose, modal && open, dialogRef);
  return (
    <div
      className={modal && open ? "mc-narrow-drawer-backdrop" : undefined}
      data-side={side}
      onMouseDown={modal ? onClose : undefined}
      style={modal ? {
        position: "fixed",
        inset: 0,
        zIndex: "var(--z-drawer)",
        display: open ? "flex" : "none",
        pointerEvents: open ? "auto" : "none",
        justifyContent: side === "left" ? "flex-start" : "flex-end",
        background: "var(--backdrop-subtle)",
        padding: 8,
      } : { display: open ? "contents" : "none", pointerEvents: open ? undefined : "none" }}
    >
      <div
        className={modal && open ? "mc-narrow-drawer-surface" : undefined}
        data-side={side}
        ref={dialogRef}
        id={id}
        role={modal ? "dialog" : undefined}
        aria-modal={modal ? true : undefined}
        aria-label={modal ? label : undefined}
        tabIndex={modal ? -1 : undefined}
        onMouseDown={(event) => event.stopPropagation()}
        style={modal ? {
          width: side === "right" ? "min(480px, calc(100vw - 16px))" : "min(380px, calc(100vw - 16px))",
          minWidth: 0,
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
          background: "var(--surface-base)",
          border: "1px solid var(--border-subtle)",
          borderRadius: "var(--radius-md, 8px)",
          boxShadow: "var(--shadow-strong, var(--shadow-medium))",
        } : { display: "contents" }}
      >
        {modal && <div
          style={{
            minHeight: 40,
            display: "flex",
            alignItems: "center",
            padding: "4px 8px 4px 12px",
            borderBottom: "1px solid var(--border-subtle)",
          }}
        >
          <strong style={{ flex: 1, fontSize: "var(--text-sm)" }}>{label}</strong>
          <button
            type="button"
            className="btn-ghost mc-icon-button"
            aria-label={tr("关闭{label}", { label })}
            title={tr("关闭{label}", { label })}
            onClick={onClose}
          >
            <X size={16} />
          </button>
        </div>}
        <div style={modal ? { flex: 1, minHeight: 0, display: "flex", overflow: "hidden" } : { display: "contents" }}>{children}</div>
      </div>
    </div>
  );
};

export const WorkbenchShell = memo(function WorkbenchShell() {
  const { t: tr } = useI18n();
  const skillsMarketplaceOpen = useAppStore((s) => s.skillsMarketplaceOpen);
  const [marketplaceVisited, setMarketplaceVisited] = useState(skillsMarketplaceOpen);
  useEffect(() => {
    if (skillsMarketplaceOpen) setMarketplaceVisited(true);
  }, [skillsMarketplaceOpen]);
  const sideChatOpen = useAppStore((s) => s.sideChatOpen);
  const appMode = useAppStore((s) => s.appMode);
  const settingsOpen = useAppStore((s) => s.settingsOpen || s.modelsOpen);
  const { open: automationsOpen, sidebarOpen: automationsSidebarOpen } = useAutomationsPageState();
  const [automationsVisited, setAutomationsVisited] = useState(automationsOpen);
  useEffect(() => { if (automationsOpen) setAutomationsVisited(true); }, [automationsOpen]);
  const projectsOpen = useAppStore((s) => s.projectsOpen);
  const leftSidebarWidth = useAppStore((s) => s.leftSidebarWidth);
  const editorExplorerOpen = useAppStore((s) => s.editorExplorerOpen);
  const setEditorExplorerOpen = useAppStore((s) => s.setEditorExplorerOpen);
  const panelSlots = useAppStore((s) => s.panelSlots);
  const bottomDockOpen = useAppStore((s) => !s.dockCollapsed);
  const [bottomDockVisited, setBottomDockVisited] = useState(bottomDockOpen);
  useEffect(() => { if (bottomDockOpen) setBottomDockVisited(true); }, [bottomDockOpen]);
  const rightPanelOpen = useAppStore((s) => s.rightPanelOpen);
  const rightPanelExpanded = useAppStore((s) => s.rightPanelExpanded);
  const setRightPanelExpanded = useAppStore((s) => s.setRightPanelExpanded);
  const editorOpenRequestId = useAppStore((s) => s.activeEditorOpenRequestId);
  const rightStackTab = useAppStore((s) => s.rightStackTab);
  const conversationId = useAppStore((s) => s.conversationId);
  const mcpAppEntries = useMcpAppSurfaces((s) => s.entries);
  const automationEditors = useThreadAutomationEditors();
  const planSidePanels = usePlanSidePanels();
  const storeRightTabRenderable = useAppStore((s) => {
    const tab = s.rightStackTab;
    if (tab === "sidechat") {
      return s.sideChatOpen || listOwnedSideChatThreads(s, s.workingDirectory, s.conversationId ?? undefined).length > 0;
    }
    if (tab === "goal") {
      return capabilityFeatureEnabled(s.runtimeCapabilities, "goals");
    }
    if (tab === "diagnostics") {
      return allowDebugMenu();
    }
    if (tab === "inspector") {
      return allowDebugMenu() || Boolean(s.inspectorFocus && hasFocusedInspectorRecord(s.inspectorFocus, s.inspectorEntries, s.messages, s.conversationId));
    }
    if (tab.startsWith("file:")) {
      return s.workspaceFileTabs.some((fileTab) => fileTab.open && fileTab.pane === "right" && `file:${fileTab.id}` === tab);
    }
    return true;
  });
  const hasRenderableRightTab = (() => {
    if (!storeRightTabRenderable) return false;
    if (rightStackTab.startsWith("automation:")) {
      return automationEditors.some((editor) => editor.open && editor.owner.id === conversationId && `automation:${editor.id}` === rightStackTab);
    }
    if (rightStackTab.startsWith("mcp-app:")) {
      return mcpAppEntries.some((entry) => entry.scopeId === conversationId && entry.panelOpen && mcpAppTabId(entry.app.id) === rightStackTab);
    }
    if (rightStackTab.startsWith("plan:")) {
      return planSidePanels.some((entry) => entry.open && (entry.conversationId ? Boolean(conversationId) && entry.conversationId === conversationId : !conversationId) && entry.tabId === rightStackTab);
    }
    return true;
  })();
  const toggleLeftSidebar = useAppStore((s) => s.toggleLeftSidebar);
  const toggleRightPanel = useAppStore((s) => s.toggleRightPanel);
  const nativeTitlebar = isMacDesktop();
  const shellWidth = useWorkbenchWidth();
  const compact = isCompactWorkbenchViewport();
  const [titlebarActions, setTitlebarActions] = useState<HTMLDivElement | null>(null);
  const compactPanel = useAppStore((s) => s.compactPanel);
  const setCompactPanel = useAppStore((s) => s.setCompactPanel);
  const previousRightPanelOpenRef = useRef(rightPanelOpen);
  const previousRightStackTabRef = useRef(rightStackTab);
  const previousCompactRef = useRef(false);
  const activeCodeSlot =
    panelSlots.find((slot) => slot.focused) ??
    panelSlots.find((slot) => slot.kind !== "chat") ??
    panelSlots.find((slot) => slot.kind === "chat");
  const codePanelMaximized = Boolean(
    appMode === "code" && activeCodeSlot?.maximized && activeCodeSlot.kind !== "chat",
  );
  const leftPanelAvailable = skillsMarketplaceOpen || appMode === "cowork" || (appMode === "code" && !codePanelMaximized);
  const rightPanelAvailable = !automationsOpen && !projectsOpen && !skillsMarketplaceOpen && (rightPanelExpanded || sideChatOpen || appMode !== "code" || !codePanelMaximized);
  const expandedRight = rightPanelExpanded && rightPanelOpen && rightPanelAvailable && hasRenderableRightTab;
  useEffect(() => {
    if (rightPanelExpanded && (!rightPanelOpen || !rightPanelAvailable || !hasRenderableRightTab)) {
      setRightPanelExpanded(false);
    }
  }, [hasRenderableRightTab, rightPanelAvailable, rightPanelExpanded, rightPanelOpen, setRightPanelExpanded]);
  const rightSidebarInline = !compact && !expandedRight && rightPanelOpen && rightPanelAvailable;
  const [codeChatVisibility, setCodeChatVisibility] = useState<CodeMainChatVisibility>({ visible: false });
  const onCodeChatVisibilityChange = useCallback((next: CodeMainChatVisibility) => {
    setCodeChatVisibility(current => current.visible === next.visible && current.auxiliarySlotId === next.auxiliarySlotId ? current : next);
  }, []);
  const codePrimaryChatOpen = appMode === "code" && !rightPanelOpen && codeChatVisibility.visible;
  const codeWorkbenchPage = isCodeWorkbenchPage({ appMode, settingsOpen, projectsOpen, skillsMarketplaceOpen }, automationsOpen);
  const codeIdeShell = codeWorkbenchPage && !compact;
  const { preferences: desktopPreferences } = useDesktopPreferences();
  const showBottomPanel = useAppStore((s) => s.showBottomPanel);
  useEffect(() => {
    if (typeof desktopPreferences?.showBottomPanel === "boolean"
      && useAppStore.getState().showBottomPanel !== desktopPreferences.showBottomPanel) {
      useAppStore.getState().setShowBottomPanel(desktopPreferences.showBottomPanel);
    }
  }, [desktopPreferences?.showBottomPanel]);
  const bottomPanelAllowed = showBottomPanel && (desktopPreferences?.showBottomPanel !== false);
  const bottomVisible = bottomPanelAllowed && !automationsOpen && !codePanelMaximized && !settingsOpen && !projectsOpen && !skillsMarketplaceOpen && !expandedRight;
  const bottomDockNode = (
    <div hidden={!bottomVisible} style={{ display: bottomVisible ? "contents" : "none" }}>
      {(bottomDockVisited || bottomDockOpen) && (
        <Suspense fallback={null}>
          <LazyBottomDock visible={bottomVisible} />
        </Suspense>
      )}
    </div>
  );
  const dockInsideCodeEditor = appMode === "code" && !expandedRight;
  const showConversationTitle = !automationsOpen && !settingsOpen && !projectsOpen && !skillsMarketplaceOpen && appMode !== "chat";
  const compactPageGutter = !codeIdeShell && !settingsOpen && !compact && leftPanelAvailable && !automationsOpen && !projectsOpen && leftSidebarWidth > 0;
  const [rightTabsTitlebar, setRightTabsTitlebar] = useState<HTMLDivElement | null>(null);
  const headerLeadingWidth = !compact && !codeIdeShell && leftPanelAvailable && !automationsOpen && !projectsOpen && !settingsOpen
    ? effectiveLeftSidebarWidth(leftSidebarWidth, shellWidth, LEFT_SIDEBAR_RAIL_MIN_WIDTH, { rightPanelOpen, rightPanelExpanded }) : 0;

  useEffect(() => {
    if (typeof document === "undefined" || typeof MutationObserver === "undefined") return;
    const root = document.documentElement;
    const syncThemeFromDom = () => {
      const attr = root.getAttribute("data-theme");
      if (attr !== "dark" && attr !== "light") return;
      const state = useAppStore.getState();
      if (state.resolvedTheme !== attr) {
        state.setThemeMode(attr);
      }
    };
    const observer = new MutationObserver(syncThemeFromDom);
    observer.observe(root, { attributes: true, attributeFilter: ["data-theme"] });
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!compact) setCompactPanel(null);
  }, [compact, setCompactPanel]);

  useEffect(() => {
    const revealComposer = () => {
      setCompactPanel(null);
      setRightPanelExpanded(false);
    };
    window.addEventListener("composer:focus", revealComposer);
    return () => window.removeEventListener("composer:focus", revealComposer);
  }, [setCompactPanel, setRightPanelExpanded]);

  useEffect(() => {
    if (editorOpenRequestId && compact) setCompactPanel(null);
  }, [editorOpenRequestId, compact, setCompactPanel]);

  useEffect(() => {
    if (compactPanel === "left" && !leftPanelAvailable) setCompactPanel(null);
    if (compactPanel === "right" && !rightPanelAvailable) setCompactPanel(null);
  }, [compactPanel, leftPanelAvailable, rightPanelAvailable, setCompactPanel]);

  useEffect(() => {
    const panelWasOpened = !previousRightPanelOpenRef.current && rightPanelOpen;
    const panelWasClosed = previousRightPanelOpenRef.current && !rightPanelOpen;
    const requestedTabChanged = previousRightStackTabRef.current !== rightStackTab;
    previousRightPanelOpenRef.current = rightPanelOpen;
    previousRightStackTabRef.current = rightStackTab;
    if (compact && rightPanelAvailable && (panelWasOpened || requestedTabChanged)) setCompactPanel("right");
    if (compact && panelWasClosed) setCompactPanel(null);
  }, [compact, rightPanelAvailable, rightPanelOpen, rightStackTab, setCompactPanel]);

  useEffect(() => {
    const enteringCompact = compact && !previousCompactRef.current;
    previousCompactRef.current = compact;
    if (enteringCompact && rightPanelAvailable && rightPanelOpen && rightStackTab === "preview"
      && selectPreviewSurface(useAppStore.getState()).previewArtifact) setCompactPanel("right");
  }, [compact, rightPanelAvailable, rightPanelOpen, rightStackTab, setCompactPanel]);

  const toggleLeftPanel = () => {
    if (automationsOpen) { toggleAutomationsSidebar(); return; }
    if (codeIdeShell) {
      setEditorExplorerOpen(!editorExplorerOpen);
      return;
    }
    if (compact) {
      setCompactPanel(compactPanel === "left" ? null : "left");
      return;
    }
    toggleLeftSidebar();
  };

  const leftPanelControlsAvailable = !settingsOpen && (automationsOpen || leftPanelAvailable && !projectsOpen);
  const leftPanelIsOpen = automationsOpen
    ? automationsSidebarOpen
    : codeIdeShell
      ? editorExplorerOpen
      : compact
        ? compactPanel === "left"
        : leftSidebarWidth > 0;

  const toggleWorkbenchRightPanel = () => {
    if (expandedRight) { toggleRightPanel(); return; }
    if (appMode === "code") {
      if (compact && rightPanelOpen) {
        setCompactPanel(compactPanel === "right" ? null : "right");
        return;
      }
      if (rightPanelOpen) {
        toggleRightPanel();
        return;
      }
      setCodeMainChatVisible(!codePrimaryChatOpen, { auxiliarySlotId: codeChatVisibility.auxiliarySlotId });
      return;
    }
    if (nativeTitlebar && !rightPanelOpen && rightStackTab === "tasks") {
      openNewBrowserTab();
      return;
    }
    if (compact) {
      if (compactPanel !== "right" && !rightPanelOpen) toggleRightPanel();
      setCompactPanel(compactPanel === "right" ? null : "right");
      return;
    }
    toggleRightPanel();
  };

  if (codeWorkbenchPage) return <CodeWorkspaceFrame />;

  return (
    <OrdinaryVisualizationProvider active={!settingsOpen && !projectsOpen && !skillsMarketplaceOpen && !automationsOpen}>
    <div
      className="mc-desktop-shell"
      data-app-mode={appMode}
      data-workbench={codeWorkbenchPage ? "code" : undefined}
      data-native-titlebar={nativeTitlebar || undefined}
      data-app-shell-page-surface={nativeTitlebar || undefined}
      data-app-shell-application-menu-header={isDesktop() ? "true" : undefined}
      style={{
        position: "fixed",
        inset: 0,
        display: "flex",
        flexDirection: "column",
        background: "var(--native-shell-background, var(--desktop-shell-background))",
        color: "var(--text-primary)",
        fontFamily: "var(--font-ui)",
        fontSize: "var(--text-md)",
      }}
    >
      <HeaderBar
        nativeTitlebar={nativeTitlebar}
        leadingWidth={headerLeadingWidth}
        showConversationTitle={showConversationTitle}
        chatActionsRef={setTitlebarActions}
        rightTabsRef={nativeTitlebar ? setRightTabsTitlebar : undefined}
        leftPanelControls={compact && !automationsOpen ? "left-sidebar-drawer" : codeIdeShell ? "workbench-code-explorer" : undefined}
        leftPanelAvailable={leftPanelControlsAvailable}
        leftPanelOpen={leftPanelIsOpen}
        rightPanelControls={appMode === "code" && !rightPanelOpen ? "workbench-main-chat"
          : compact && !expandedRight ? "right-panel-drawer" : nativeTitlebar ? "workbench-right-sidebar" : undefined}
        rightPanelAvailable={!settingsOpen && rightPanelAvailable}
        rightPanelOpen={expandedRight || codePrimaryChatOpen || (compact ? compactPanel === "right" : rightPanelOpen)}
        onToggleLeftPanel={toggleLeftPanel}
        onToggleRightPanel={toggleWorkbenchRightPanel}
      />
      <ConnectionBanner />

      <div className="mc-desktop-body">
        <div hidden={codeIdeShell} style={{ display: codeIdeShell ? "none" : "contents" }}>
          <NavigationRail onExpandSidebar={leftPanelControlsAvailable && !leftPanelIsOpen ? toggleLeftPanel : undefined} />
        </div>
        <div className="workbench-mode-body mc-desktop-workspace" data-app-shell-compact-page-gutter={compactPageGutter ? "true" : undefined} hidden={settingsOpen} style={{ flex: 1, minHeight: 0, display: settingsOpen ? "none" : "flex", overflow: "hidden" }}>
          <div hidden={automationsOpen} style={{ display: automationsOpen ? "none" : "flex", flex: 1, minWidth: 0, minHeight: 0 }}>
          <div hidden={projectsOpen || codeIdeShell} style={{ display: projectsOpen || codeIdeShell ? "none" : "contents" }}>
            {!compact && leftPanelAvailable && <SidebarLeft withGlobalRail />}
          </div>
          <div className="workbench-stage" data-app-shell-main-divider={!codeIdeShell && !compact && leftPanelAvailable && !projectsOpen && leftSidebarWidth > 0 || undefined} style={{ position: "relative", flex: 1, minWidth: 0, minHeight: 0, display: "flex", overflow: "hidden" }}>
            <div className="workbench-primary" data-floating={expandedRight ? "true" : "false"} hidden={skillsMarketplaceOpen || projectsOpen} style={{ flex: 1, minWidth: 0, minHeight: 0, display: skillsMarketplaceOpen || projectsOpen ? "none" : "flex", flexDirection: "column", overflow: "hidden" }} onFocusCapture={() => { if (compact) setCompactPanel(null); }}>
              <PanelVisibilityContext.Provider value={!settingsOpen && !automationsOpen && !skillsMarketplaceOpen && !projectsOpen}>
                <div className="workbench-content" style={{ flex: 1, minWidth: 0, minHeight: 0, display: "flex", overflow: "hidden" }}>
                  {appMode === "code" ? null : appMode === "chat" ? <ChatModeShell /> : <WorkbenchModeShell mode="cowork"
                    floating={expandedRight}
                    bottomDock={dockInsideCodeEditor ? bottomDockNode : undefined}
                    rightSidebarInline={rightSidebarInline}
                    onCodeChatVisibilityChange={onCodeChatVisibilityChange}
                    titlebarActions={nativeTitlebar ? showConversationTitle ? titlebarActions : null : undefined} />}
                </div>
              </PanelVisibilityContext.Provider>
              {!dockInsideCodeEditor && bottomDockNode}
            </div>
            {projectsOpen && <Suspense fallback={null}><ProjectsPage /></Suspense>}
            <div hidden={!skillsMarketplaceOpen || projectsOpen} style={{ display: skillsMarketplaceOpen && !projectsOpen ? "flex" : "none", flex: 1, minWidth: 0 }}>
              <Suspense fallback={<div role="status" className="skills-empty-state">{tr("正在加载插件与技能…")}</div>}>
                {(marketplaceVisited || skillsMarketplaceOpen) && <SkillsMarketplace />}
              </Suspense>
            </div>
            <NarrowSidebarDrawer
              id="right-panel-drawer" label={tr("右侧面板")} side="right"
              modal={compact && !expandedRight} open={!settingsOpen && rightPanelAvailable && (expandedRight || (!compact && rightPanelOpen) || compactPanel === "right")}
              onClose={() => setCompactPanel(null)}
            >
              <SidebarRight embedded={compact && !expandedRight} closeInTitlebar={nativeTitlebar && !codeIdeShell}
                titlebar={nativeTitlebar && !codeIdeShell && !compact && !expandedRight ? rightTabsTitlebar : null}
                visible={!settingsOpen && rightPanelAvailable && (expandedRight || (compact ? compactPanel === "right" : rightPanelOpen))} />
            </NarrowSidebarDrawer>
          </div>
          </div>
          <div hidden={!automationsOpen} style={{ display: automationsOpen ? "flex" : "none", flex: 1, minWidth: 0, minHeight: 0 }}>
            <Suspense fallback={null}>{(automationsVisited || automationsOpen) && <ScheduledTasksPage active={automationsOpen && !settingsOpen} />}</Suspense>
          </div>
        </div>
      </div>

      {codeWorkbenchPage && (
        <Suspense fallback={null}>
          <LazyWorkbenchStatusBar />
        </Suspense>
      )}

      {compact && !automationsOpen && !projectsOpen && leftPanelAvailable && compactPanel === "left" && (
        <NarrowSidebarDrawer id="left-sidebar-drawer" label={tr("左侧栏")} side="left" open={!settingsOpen} onClose={() => setCompactPanel(null)}>
          <SidebarLeft embedded withGlobalRail onNavigate={() => setCompactPanel(null)} />
        </NarrowSidebarDrawer>
      )}
    </div>
    </OrdinaryVisualizationProvider>
  );
});
