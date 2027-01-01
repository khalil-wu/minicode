import { useI18n } from "../i18n";
import { lazy, memo, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { X } from "../lib/icons";
import type { RightStackTab } from "../stores/types";
import { HeaderBar } from "./HeaderBar";
import { ThreadOrganizationProvider } from "./ThreadOrganization";
import { SidebarLeft } from "./SidebarLeft";
import { SidebarRight } from "./SidebarRight";
import { MainSlots } from "./MainSlots";
import { ChatPane } from "../chat/ChatPane";
import { OrdinaryVisualizationProvider } from "../chat/visualizations/OrdinaryVisualizationSurface";
import { useAppStore } from "../stores";
import { selectPreviewSurface } from "../lib/preview-projection";
import { isCompactWorkbenchViewport, LEFT_SIDEBAR_MIN_WIDTH } from "../stores/shared-helpers";
import { effectiveLeftSidebarWidth } from "./useLeftSidebarResize";
import { SafeBoundary } from "./ChunkErrorBoundary";
import { ChatErrorFallback } from "../components/ChatErrorFallback";
import { desktop, isDesktop, runtime } from "../desktop/runtime";
import { isMacDesktop } from "../desktop/platform";
import { useEscapeKey, useFocusTrap } from "../hooks/useFocusTrap";
import { useWorkbenchFocusGuard } from "../hooks/useWorkbenchFocusGuard";
import { useDesktopPreferences } from "../hooks/useDesktopPreferences";
import { useAutomationsPageState, useThreadAutomationEditors } from "../lib/automations-navigation";
import { useCodeReviewRoute } from "../lib/code-review-navigation";
import { capabilityFeatureEnabled } from "../protocol/capabilities";
import { mcpAppTabId, useMcpAppPanels } from "../chat/mcp-apps/app-surfaces";
import { listOpenSideChatThreads } from "../chat/open-side-chat";
import { hasFocusedInspectorRecord } from "../stores/inspector-slice";
import { allowDebugMenu } from "../lib/desktop-debug";
import { usePlanSidePanels } from "../lib/plan-side-panel";
import { PanelVisibilityContext } from "./panel-visibility";
import { FloatingComposerContext, useBrowserFloatingComposer } from "./floating-composer";
import { setCodeMainChatVisible, type CodeMainChatVisibility } from "./code-main-chat";
import { isCodeWorkbenchPage } from "./workbench-page";
import { CodeWorkspaceFrame } from "./CodeWorkspaceFrame";

const SkillsMarketplace = lazy(() => import("../overlays/SkillsMarketplace").then((m) => ({ default: m.SkillsMarketplace })));
const ProjectsPage = lazy(() => import("./ProjectsPage").then((m) => ({ default: m.ProjectsPage })));
const ScheduledTasksPage = lazy(() => import("../overlays/ScheduledTasksPage").then(module => ({ default: module.ScheduledTasksPage })));
const CodeReviewPage = lazy(() => import("../overlays/CodeReviewPage").then((m) => ({ default: m.CodeReviewPage })));
const LazyBottomDock = lazy(() => import("./BottomDock").then((m) => ({ default: m.BottomDock })));
const DetachedBrowser = lazy(() => import("../panels/BrowserPanel").then((m) => ({ default: m.BrowserPanel })));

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
  floating,
  bottomDock,
  titlebarActions,
  rightSidebarInline = false,
  onCodeChatVisibilityChange,
}: {
  floating?: boolean;
  bottomDock?: ReactNode;
  titlebarActions?: HTMLDivElement | null;
  rightSidebarInline?: boolean;
  onCodeChatVisibilityChange?: (visibility: CodeMainChatVisibility) => void;
}) => {
  return (
    <>
      <div
        className="flex-1 flex overflow-hidden min-h-0"
        style={{ flex: 1, display: "flex", overflow: "hidden", minWidth: 0, minHeight: 0 }}
      >
        <MainSlots
          mode="tabs"
          forceChat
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
  retainInline = false,
}: {
  children: ReactNode;
  id: string;
  label: string;
  onClose: () => void;
  side: "left" | "right";
  modal?: boolean;
  open?: boolean;
  retainInline?: boolean;
}) => {
  const { t: tr } = useI18n();
  const dialogRef = useFocusTrap(modal && open);
  useWorkbenchFocusGuard(modal && open);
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
      } : { display: open || retainInline ? "contents" : "none", pointerEvents: open ? undefined : "none" }}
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
  // 49173, 860372.q mounts only the detached renderer and its titlebar.
  const navigation = runtime()?.initialNavigation;
  if (isDesktop() && navigation?.detached && navigation.detachedKind === "browser") {
    return (
      <div className="mc-detached-browser">
        <Suspense fallback={null}><DetachedBrowser externalTabs /></Suspense>
      </div>
    );
  }
  return <MainWorkbench />;
});

function MainWorkbench() {
  const { t: tr } = useI18n();
  const skillsMarketplaceOpen = useAppStore((s) => s.skillsMarketplaceOpen);
  const [marketplaceVisited, setMarketplaceVisited] = useState(skillsMarketplaceOpen);
  useEffect(() => {
    if (skillsMarketplaceOpen) setMarketplaceVisited(true);
  }, [skillsMarketplaceOpen]);
  const sideChatOpen = useAppStore((s) => s.sideChatOpen);
  const appMode = useAppStore((s) => s.appMode);
  const settingsOpen = useAppStore((s) => s.settingsOpen || s.modelsOpen);
  const { open: automationsOpen } = useAutomationsPageState();
  const [automationsVisited, setAutomationsVisited] = useState(automationsOpen);
  const [automationDetailWidth, setAutomationDetailWidth] = useState(0);
  useEffect(() => { if (automationsOpen) setAutomationsVisited(true); }, [automationsOpen]);
  const codeReviewRoute = useCodeReviewRoute();
  const codeReviewOpen = codeReviewRoute.open;
  const [codeReviewVisited, setCodeReviewVisited] = useState(codeReviewOpen);
  useEffect(() => { if (codeReviewOpen) setCodeReviewVisited(true); }, [codeReviewOpen]);
  const projectsOpen = useAppStore((s) => s.projectsOpen);
  const leftSidebarWidth = useAppStore((s) => s.leftSidebarWidth);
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
  const mcpAppPanels = useMcpAppPanels();
  const automationEditors = useThreadAutomationEditors();
  const planSidePanels = usePlanSidePanels();
  const storeRightTabRenderable = useAppStore((s) => {
    const tab = s.rightStackTab;
    if (tab === "sidechat") {
      return s.sideChatOpen || listOpenSideChatThreads(s, s.workingDirectory, s.conversationId ?? undefined).length > 0;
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
      return mcpAppPanels.some(panel => mcpAppTabId(panel.id) === rightStackTab);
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
  const leftPanelAvailable = projectsOpen || automationsOpen || skillsMarketplaceOpen || codeReviewOpen || appMode === "cowork" || (appMode === "code" && !codePanelMaximized);
  const rightPanelAvailable = !automationsOpen && !projectsOpen && !skillsMarketplaceOpen && !codeReviewOpen && (rightPanelExpanded || sideChatOpen || appMode !== "code" || !codePanelMaximized);
  const expandedRight = rightPanelExpanded && rightPanelOpen && rightPanelAvailable && hasRenderableRightTab;
  const { primary, control: floatingComposer } = useBrowserFloatingComposer(
    expandedRight && appMode !== "code" && rightStackTab === "browser" && !settingsOpen && !runtime()?.initialNavigation?.detached,
  );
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
  const codeWorkbenchPage = isCodeWorkbenchPage({ appMode, settingsOpen, projectsOpen, skillsMarketplaceOpen }, automationsOpen, codeReviewOpen);
  useLayoutEffect(() => {
    // Reloading directly into MiniCode has no prior Code component cleanup.
    // Use the existing native visibility owner; NativeVSCodeWorkbench remains
    // the sole renderer path which shows/starts the original source.
    if (!codeWorkbenchPage) void desktop()?.vscodeWorkbench?.hide().catch(() => {});
  }, [codeWorkbenchPage]);
  const { preferences: desktopPreferences } = useDesktopPreferences();
  const showBottomPanel = useAppStore((s) => s.showBottomPanel);
  useEffect(() => {
    if (typeof desktopPreferences?.showBottomPanel === "boolean"
      && useAppStore.getState().showBottomPanel !== desktopPreferences.showBottomPanel) {
      useAppStore.getState().setShowBottomPanel(desktopPreferences.showBottomPanel);
    }
  }, [desktopPreferences?.showBottomPanel]);
  const bottomPanelAllowed = showBottomPanel && (desktopPreferences?.showBottomPanel !== false);
  const bottomVisible = bottomPanelAllowed && !automationsOpen && !codePanelMaximized && !settingsOpen && !projectsOpen && !skillsMarketplaceOpen && !codeReviewOpen && !expandedRight;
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
  const showConversationTitle = !automationsOpen && !settingsOpen && !projectsOpen && !skillsMarketplaceOpen && !codeReviewOpen && appMode !== "chat";
  const compactPageGutter = !settingsOpen && !compact && leftPanelAvailable && leftSidebarWidth > 0;
  const [rightTabsTitlebar, setRightTabsTitlebar] = useState<HTMLDivElement | null>(null);
  const [floatingSidebarHeader, setFloatingSidebarHeader] = useState<HTMLDivElement | null>(null);
  const retainedRightTab = useRef<RightStackTab | null>(null);
  const headerLeadingWidth = !compact && leftPanelAvailable && !settingsOpen
    ? effectiveLeftSidebarWidth(leftSidebarWidth, shellWidth, LEFT_SIDEBAR_MIN_WIDTH, { rightPanelOpen, rightPanelExpanded }) : 0;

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
    if (compact) {
      setCompactPanel(compactPanel === "left" ? null : "left");
      return;
    }
    toggleLeftSidebar();
  };

  const leftPanelControlsAvailable = !settingsOpen && leftPanelAvailable;
  const leftPanelIsOpen = compact
    ? compactPanel === "left"
    : leftSidebarWidth > 0;

  const toggleWorkbenchRightPanel = () => {
    if (expandedRight) {
      if (nativeTitlebar && !compact && appMode !== "code") setRightPanelExpanded(false);
      else toggleRightPanel();
      return;
    }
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
      // "tasks" is both the empty stack sentinel and a selectable Context tab.
      // Only create a workspace tab if the current scope has nothing to restore.
      useAppStore.getState().setRightStackTab(retainedRightTab.current ?? "newtab");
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
    <ThreadOrganizationProvider>
    <OrdinaryVisualizationProvider active={!settingsOpen && !projectsOpen && !skillsMarketplaceOpen && !automationsOpen && !codeReviewOpen}>
    <div
      className="mc-desktop-shell"
      data-app-mode={appMode}
      data-native-titlebar={nativeTitlebar || undefined}
      data-app-shell-page-surface={nativeTitlebar || undefined}
      data-app-shell-application-menu-header={isDesktop() ? "true" : undefined}
      style={{
        // 49173 uses a relative viewport frame. A fixed layer composites
        // the translucent sidebar independently of the window underlay.
        ...(nativeTitlebar && appMode !== "code"
          ? { position: "relative", width: "100vw", height: "100svh", zIndex: 0 }
          : { position: "fixed", inset: 0 }),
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
        detailWidth={automationsOpen && !projectsOpen && !settingsOpen && appMode !== "code" ? automationDetailWidth : undefined}
        floatingSidebarHeader={floatingSidebarHeader}
        showConversationTitle={showConversationTitle}
        chatActionsRef={setTitlebarActions}
        rightTabsRef={nativeTitlebar ? setRightTabsTitlebar : undefined}
        leftPanelControls={compact ? "left-sidebar-drawer" : undefined}
        leftPanelAvailable={leftPanelControlsAvailable}
        leftPanelOpen={leftPanelIsOpen}
        rightPanelControls={appMode === "code" && !rightPanelOpen ? "workbench-main-chat"
          : compact && !expandedRight ? "right-panel-drawer" : nativeTitlebar ? "workbench-right-sidebar" : undefined}
        rightPanelAvailable={!settingsOpen && rightPanelAvailable}
        rightPanelOpen={expandedRight || codePrimaryChatOpen || (compact ? compactPanel === "right" : rightPanelOpen)}
        onToggleLeftPanel={toggleLeftPanel}
        onToggleRightPanel={toggleWorkbenchRightPanel}
      />

      <div className="mc-desktop-body">
        <div className="workbench-mode-body mc-desktop-workspace" data-app-shell-compact-page-gutter={compactPageGutter ? "true" : undefined} hidden={settingsOpen} style={{ flex: 1, minHeight: 0, display: settingsOpen ? "none" : "flex", overflow: "hidden" }}>
          {!compact && leftPanelAvailable && <SidebarLeft floatingHeaderRef={nativeTitlebar ? setFloatingSidebarHeader : undefined} />}
          <div className="workbench-stage" data-app-shell-main-divider={!compact && leftPanelAvailable && leftSidebarWidth > 0 || undefined} style={{ position: "relative", flex: 1, minWidth: 0, minHeight: 0, display: "flex", overflow: "hidden" }}>
            <div ref={primary} className="workbench-primary" data-floating={expandedRight ? "true" : "false"}
              data-floating-composer-hidden={floatingComposer?.visible === false || undefined}
              hidden={automationsOpen || skillsMarketplaceOpen || projectsOpen || codeReviewOpen} style={{ flex: 1, minWidth: 0, minHeight: 0, display: automationsOpen || skillsMarketplaceOpen || projectsOpen || codeReviewOpen ? "none" : "flex", flexDirection: "column", overflow: "hidden" }} onFocusCapture={() => { if (compact) setCompactPanel(null); }}>
              <PanelVisibilityContext.Provider value={!settingsOpen && !automationsOpen && !skillsMarketplaceOpen && !projectsOpen && !codeReviewOpen}>
                <div className="workbench-content" style={{ flex: 1, minWidth: 0, minHeight: 0, display: "flex", overflow: "hidden" }}>
                  {appMode === "code" ? null : appMode === "chat" ? <ChatModeShell /> : <WorkbenchModeShell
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
            <div hidden={!skillsMarketplaceOpen || projectsOpen || automationsOpen} style={{ display: skillsMarketplaceOpen && !projectsOpen && !automationsOpen ? "flex" : "none", flex: 1, minWidth: 0 }}>
              <Suspense fallback={<div role="status" className="skills-empty-state">{tr("正在加载插件与技能…")}</div>}>
                {(marketplaceVisited || skillsMarketplaceOpen) && <SkillsMarketplace />}
              </Suspense>
            </div>
            <div hidden={!automationsOpen || projectsOpen} style={{ display: automationsOpen && !projectsOpen ? "flex" : "none", flex: 1, minWidth: 0, minHeight: 0 }}>
              <Suspense fallback={null}>{(automationsVisited || automationsOpen) && <ScheduledTasksPage
                active={automationsOpen && !settingsOpen && !projectsOpen} onDetailWidth={setAutomationDetailWidth} />}</Suspense>
            </div>
            <div hidden={!codeReviewOpen || projectsOpen || automationsOpen || skillsMarketplaceOpen} style={{ display: codeReviewOpen && !projectsOpen && !automationsOpen && !skillsMarketplaceOpen ? "flex" : "none", flex: 1, minWidth: 0, minHeight: 0 }}>
              <Suspense fallback={<div role="status" className="mc-cr-loading-page">{tr("正在加载页面")}</div>}>
                {(codeReviewVisited || codeReviewOpen) && (
                  <CodeReviewPage
                    route={{
                      ...codeReviewRoute,
                      open: codeReviewOpen && !settingsOpen && !projectsOpen && !automationsOpen && !skillsMarketplaceOpen,
                    }}
                  />
                )}
              </Suspense>
            </div>
            <NarrowSidebarDrawer
              id="right-panel-drawer" label={tr("右侧面板")} side="right"
              // The inline aside owns its exit animation and inert state. A
              // display:none ancestor would also skip the next enter transition.
              retainInline={!compact && rightPanelAvailable && !settingsOpen}
              modal={compact && !expandedRight} open={!settingsOpen && rightPanelAvailable && (expandedRight || (!compact && rightPanelOpen) || compactPanel === "right")}
              onClose={() => setCompactPanel(null)}
            >
              <FloatingComposerContext.Provider value={floatingComposer}>
                <SidebarRight embedded={compact && !expandedRight} closeInTitlebar={nativeTitlebar} retainedTabRef={retainedRightTab}
                  titlebar={nativeTitlebar && !compact && (!expandedRight || appMode !== "code") ? rightTabsTitlebar : null}
                  visible={!settingsOpen && rightPanelAvailable && (expandedRight || (compact ? compactPanel === "right" : rightPanelOpen))} />
              </FloatingComposerContext.Provider>
            </NarrowSidebarDrawer>
          </div>
        </div>
      </div>

      {compact && leftPanelAvailable && compactPanel === "left" && (
        <NarrowSidebarDrawer id="left-sidebar-drawer" label={tr("左侧栏")} side="left" open={!settingsOpen} onClose={() => setCompactPanel(null)}>
          <SidebarLeft embedded onNavigate={() => setCompactPanel(null)} />
        </NarrowSidebarDrawer>
      )}
    </div>
    </OrdinaryVisualizationProvider>
    </ThreadOrganizationProvider>
  );
}
