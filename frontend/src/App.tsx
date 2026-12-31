import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from "react";
import { LoaderCircle } from "./lib/icons";
import { WorkbenchShell } from "./shell/WorkbenchShell";
import { ToastContainer } from "./overlays/ToastContainer";
import { watchArchiveSchedules } from "./lib/archive-confirmation";
import { useWebSocketConnection } from "./hooks/useWebSocket";
import { useKeyboardShortcuts } from "./hooks/useKeyboardShortcuts";
import { useRealtimeVoiceHotkey } from "./composer/realtime-voice-hotkey";
import { useDesktopEvents } from "./hooks/useDesktopEvents";
import { useNativeWindowAppearance } from "./hooks/useNativeWindowAppearance";
import { useAppStore } from "./stores";
import { ChunkErrorBoundary, SafeBoundary } from "./shell/ChunkErrorBoundary";
import { capabilityFeatureEnabled } from "./protocol/capabilities";
import { DesktopLanguageProvider, useI18n } from "./i18n";
import { McpAppSurfaces } from "./chat/mcp-apps/app-surfaces";
import { TipProvider } from "./components/Tooltip";
import { AppshotsBridge } from "./desktop/AppshotsBridge";
import { isStandaloneSpotlightRoute, useSpotlightStore } from "./overlays/spotlight-store";
import { openSettings, publishSettingsDeepLink } from "./lib/settings-navigation";
import { closePluginEditor, openPluginEditor, parsePluginEditorRoute, usePluginEditorRoute } from "./lib/plugin-editor-navigation";
import { closeCodeReview, openCodeReview, parseCodeReviewRoute } from "./lib/code-review-navigation";
import { closeFeedbackDiagnosticsModal, useFeedbackDiagnosticsState } from "./lib/feedback-diagnostics-navigation";
import { closeArtifactEditor, useArtifactEditorRoute } from "./lib/artifact-editor-navigation";
import { attachWorkspaceTabsBridge, closeWorkspaceTabsOverview, useWorkspaceTabsOverviewOpen } from "./desktop/workspace-tabs-bridge";
import { attachAppToolsRelay } from "./desktop/app-tools-relay";
import { attachUnsentReviewComments } from "./desktop/unsent-review-comments";
import { registerHandoffStoreSnapshotGetter } from "./lib/thread-handoff-state";
import { bindGitPreferencesEventListener, refreshGitBasedReviewPreference } from "./protocol/git-preferences";
import {
  parseExtraSettingsRoute,
  parseStandaloneRoute,
  useStandaloneRouteStore,
} from "./lib/standalone-routes";

const CommandPalette = lazy(() => import("./overlays/CommandPalette").then((m) => ({ default: m.CommandPalette })));
const SpotlightPage = lazy(() => import("./overlays/SpotlightPage").then((m) => ({ default: m.SpotlightPage })));
const TaskRunnerModal = lazy(() => import("./overlays/TaskRunnerModal").then((m) => ({ default: m.TaskRunnerModal })));
const TestExplorerModal = lazy(() => import("./overlays/TestExplorerModal").then((m) => ({ default: m.TestExplorerModal })));
const PullRequestsModal = lazy(() => import("./overlays/PullRequestsModal").then((m) => ({ default: m.PullRequestsModal })));
const QuickOpen = lazy(() => import("./overlays/QuickOpen").then((m) => ({ default: m.QuickOpen })));
const SettingsCenter = lazy(() => import("./overlays/SettingsCenter").then((m) => ({ default: m.SettingsCenter })));
const ModelsAccountsPage = lazy(() => import("./overlays/ModelsAccountsPage").then((m) => ({ default: m.ModelsAccountsPage })));
const KeyboardShortcutsHelp = lazy(() => import("./overlays/KeyboardShortcutsHelp").then((m) => ({ default: m.KeyboardShortcutsHelp })));
const LiveArtifacts = lazy(() => import("./overlays/LiveArtifacts").then((m) => ({ default: m.LiveArtifacts })));
const AgentEditor = lazy(() => import("./overlays/AgentEditor").then((m) => ({ default: m.AgentEditor })));
const ProjectDialogHost = lazy(() => import("./overlays/ProjectDialog").then(m => ({ default: m.ProjectDialogHost })));
const DeferredDesktopEffects = lazy(() => import("./desktop/DeferredDesktopEffects").then(m => ({ default: m.DeferredDesktopEffects })));
const PluginEditorPage = lazy(() => import("./overlays/PluginEditorPage").then((m) => ({ default: m.PluginEditorPage })));
const FeedbackDiagnosticsModal = lazy(() => import("./overlays/FeedbackDiagnosticsModal").then((m) => ({ default: m.FeedbackDiagnosticsModal })));
const WorkspaceTabsOverview = lazy(() => import("./workbench/WorkspaceTabsOverview").then((m) => ({ default: m.WorkspaceTabsOverview })));
const WorkbookEditor = lazy(() => import("./editors/WorkbookEditor").then((m) => ({ default: m.WorkbookEditor })));
const PresentationEditor = lazy(() => import("./editors/PresentationEditor").then((m) => ({ default: m.PresentationEditor })));
const GlobalDictationPage = lazy(() => import("./dictation/GlobalDictationPage").then((m) => ({ default: m.GlobalDictationPage })));
const OnboardingRoutes = lazy(() => import("./overlays/OnboardingRoutes").then((m) => ({ default: m.OnboardingRoutes })));
const ONBOARDING_COMPLETED_STORAGE_KEY = "minicode.onboarding.completed";
const McpAppGlobalViewPage = lazy(() => import("./overlays/McpAppGlobalViewPage").then((m) => ({ default: m.McpAppGlobalViewPage })));
const BrowserHandoffPage = lazy(() => import("./overlays/BrowserHandoffPage").then((m) => ({ default: m.BrowserHandoffPage })));
const StandaloneDiffPage = lazy(() => import("./overlays/StandaloneDiffPlanPages").then((m) => ({ default: m.StandaloneDiffPage })));
const StandalonePlanSummaryPage = lazy(() => import("./overlays/StandaloneDiffPlanPages").then((m) => ({ default: m.StandalonePlanSummaryPage })));
const DebugModal = lazy(() => import("./overlays/DebugSettingsTab").then((m) => ({ default: m.DebugModal })));

const DeferredDesktopEffectsHost = () => {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    let active = true;
    let idleCallback = false;
    const release = () => { if (active) setReady(true); };
    const idle = typeof window.requestIdleCallback === "function"
      ? (idleCallback = true, window.requestIdleCallback(release, { timeout: 1200 }))
      : window.setTimeout(release, 0);
    return () => {
      active = false;
      if (idleCallback && typeof window.cancelIdleCallback === "function") window.cancelIdleCallback(idle);
      else window.clearTimeout(idle);
    };
  }, []);
  return ready ? <Suspense fallback={null}><DeferredDesktopEffects /></Suspense> : null;
};

const RouteLoading = ({ settings = false, label }: { settings?: boolean; label?: string }) => {
  const { t } = useI18n();
  return (
  <div className="app-route-loading" data-scope={settings ? "settings" : "overlay"} role="status" aria-label={label ?? (settings ? t("正在加载设置") : t("正在加载页面"))}>
    <LoaderCircle className="animate-spin" aria-hidden="true" />
  </div>
);
};

const AppContent = () => {
  const { t, locale } = useI18n();
  const isEn = locale === "en-US";
  useWebSocketConnection();
  useEffect(watchArchiveSchedules, []);
  useKeyboardShortcuts();
  useRealtimeVoiceHotkey();
  useDesktopEvents();
  useNativeWindowAppearance();
  useEffect(attachUnsentReviewComments, []);

  const commandPaletteOpen = useAppStore((s) => s.commandPaletteOpen);
  const spotlightOpen = useSpotlightStore((s) => s.open);
  const closeSpotlight = useSpotlightStore((s) => s.closeSpotlight);
  const standaloneSpotlight = isStandaloneSpotlightRoute();
  const standaloneRoute = useStandaloneRouteStore((s) => s.activeRoute);
  const closeStandaloneRoute = useStandaloneRouteStore((s) => s.closeStandaloneRoute);
  const debugModalOpen = useStandaloneRouteStore((s) => s.debugModalOpen);
  const closeDebugModal = useStandaloneRouteStore((s) => s.closeDebugModal);
  const taskRunnerOpen = useAppStore((s) => s.taskRunnerOpen);
  const testExplorerOpen = useAppStore((s) => s.testExplorerOpen);
  const pullRequestsOpen = useAppStore((s) => s.pullRequestsOpen);
  const setTaskRunnerOpen = useAppStore((s) => s.setTaskRunnerOpen);
  const setTestExplorerOpen = useAppStore((s) => s.setTestExplorerOpen);
  const setPullRequestsOpen = useAppStore((s) => s.setPullRequestsOpen);
  const quickOpenVisible = useAppStore((s) => s.quickOpenVisible);
  const settingsOpen = useAppStore((s) => s.settingsOpen);
  const modelsOpen = useAppStore((s) => s.modelsOpen);
  const pageOpen = settingsOpen || modelsOpen;
  const shortcutsHelpOpen = useAppStore((s) => s.shortcutsHelpOpen);
  const liveArtifactsOpen = useAppStore((s) => s.liveArtifactsOpen);
  const agentEditorOpen = useAppStore((s) => s.agentEditorOpen);
  const projectEditTarget = useAppStore(s => s.projectEditTarget);
  const runtimeCapabilities = useAppStore((s) => s.runtimeCapabilities);
  const pluginEditorRoute = usePluginEditorRoute();
  const feedbackDiagnosticsState = useFeedbackDiagnosticsState();
  const workspaceTabsOverviewOpen = useWorkspaceTabsOverviewOpen();
  const artifactEditorRoute = useArtifactEditorRoute();
  const settingsStageRef = useRef<HTMLDivElement>(null);
  const settingsReturnFocus = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => useAppStore.subscribe(
    (state) => state.settingsOpen || state.modelsOpen,
    (open) => {
      // Capture before the workbench is hidden, including the first lazy visit.
      if (open) settingsReturnFocus.current = document.activeElement as HTMLElement;
    },
  ), []);
  useLayoutEffect(() => {
    if (pageOpen) return;
    const previous = settingsReturnFocus.current;
    settingsReturnFocus.current = null;
    if (previous?.isConnected && (settingsStageRef.current!.contains(document.activeElement) || document.activeElement === document.body)) {
      previous.focus({ preventScroll: true });
    }
  }, [pageOpen]);
  const agentEditorEnabled = capabilityFeatureEnabled(runtimeCapabilities, "agent_editor", true);
  const [settingsVisited, setSettingsVisited] = useState(settingsOpen);
  const [modelsVisited, setModelsVisited] = useState(modelsOpen);
  const [agentEditorVisited, setAgentEditorVisited] = useState(agentEditorOpen && agentEditorEnabled);
  useEffect(() => { if (settingsOpen) setSettingsVisited(true); }, [settingsOpen]);
  useEffect(() => { if (modelsOpen) setModelsVisited(true); }, [modelsOpen]);
  useEffect(() => { if (agentEditorOpen && agentEditorEnabled) setAgentEditorVisited(true); }, [agentEditorOpen, agentEditorEnabled]);
  // Codex 26.1218.102019 SelectWorkspacePage: open the local project selector on first run
  // when no projects exist yet and onboarding has not been completed.
  useEffect(() => {
    const maybeOpenFirstRunOnboarding = () => {
      let completed = false;
      try {
        completed = window.localStorage.getItem(ONBOARDING_COMPLETED_STORAGE_KEY) === "true";
      } catch {
        return;
      }
      if (completed) return;
      const state = useAppStore.getState();
      if (state.recentWorkspacesStatus !== "loaded" || state.recentWorkspaces.length > 0) return;
      if (state.workingDirectory || state.conversations.length > 0) return;
      if (state.settingsOpen || state.projectsOpen || state.modelsOpen || state.skillsMarketplaceOpen) return;
      if (useStandaloneRouteStore.getState().activeRoute) return;
      useStandaloneRouteStore.getState().openOnboarding("welcome");
    };
    maybeOpenFirstRunOnboarding();
    return useAppStore.subscribe(maybeOpenFirstRunOnboarding);
  }, []);
  const completeOnboarding = () => {
    try {
      window.localStorage.setItem(ONBOARDING_COMPLETED_STORAGE_KEY, "true");
    } catch {
      // Ignore storage restrictions; closing the route still completes onboarding for this run.
    }
    closeStandaloneRoute();
  };
  useEffect(() => {
    registerHandoffStoreSnapshotGetter(() => useAppStore.getState(), listener => useAppStore.subscribe(listener));
    bindGitPreferencesEventListener();
    void refreshGitBasedReviewPreference();
    const detachWorkspaceTabs = attachWorkspaceTabsBridge();
    const detachAppToolsRelay = attachAppToolsRelay();
    return () => {
      detachWorkspaceTabs();
      detachAppToolsRelay();
      registerHandoffStoreSnapshotGetter(null);
    };
  }, []);
  useEffect(() => {
    if (typeof window === "undefined") return;
    const syncLocationRoute = () => {
      const path = window.location.pathname.replace(/\/+$/, "").toLowerCase();
      const hash = window.location.hash.replace(/^#/, "").replace(/\/+$/, "").toLowerCase();
      const pluginTarget = parsePluginEditorRoute(window.location.pathname, window.location.hash);
      const reviewTarget = parseCodeReviewRoute(window.location.pathname, window.location.hash);

      if (pluginTarget) {
        openPluginEditor(pluginTarget);
      } else {
        closePluginEditor();
      }
      if (reviewTarget) {
        openCodeReview({ prRef: reviewTarget.prRef, initialNumber: reviewTarget.initialNumber });
      } else {
        closeCodeReview();
      }
      if (path === "/settings/gateways" || hash === "/settings/gateways") {
        publishSettingsDeepLink({ section: "general", subpath: "gateways" });
        openSettings("general");
      }
      const extraSettings = parseExtraSettingsRoute(window.location.pathname, window.location.hash);
      if (extraSettings) {
        if (extraSettings.kind === "debug") {
          publishSettingsDeepLink({ section: "general", subpath: "debug" });
          openSettings("general");
        } else if (extraSettings.kind === "extension") {
          publishSettingsDeepLink({ section: "browser", subpath: "extension" });
          openSettings("browser");
        } else if (extraSettings.kind === "chronicle") {
          publishSettingsDeepLink({ section: "general", subpath: "chronicle" });
          openSettings("general");
        } else if (extraSettings.kind === "open-source-licenses") {
          publishSettingsDeepLink({ section: "general", subpath: "licenses", sectionPath: "open-source-licenses" });
          openSettings("general");
        } else if (extraSettings.kind === "settings-section") {
          publishSettingsDeepLink({
            section: extraSettings.tab,
            subpath: extraSettings.subpath,
            sectionPath: extraSettings.slug,
          });
          openSettings(extraSettings.tab);
        } else if (extraSettings.kind === "mcp-extension") {
          publishSettingsDeepLink({
            section: "plugins",
            subpath: `plugins/${encodeURIComponent(extraSettings.server)}/${encodeURIComponent(extraSettings.toolName)}`,
          });
          openSettings("plugins");
        } else if (extraSettings.kind === "browser-bookmarks") {
          publishSettingsDeepLink({ section: "browser", subpath: "bookmarks" });
          openSettings("browser");
        } else if (extraSettings.kind === "computer-use-messages") {
          publishSettingsDeepLink({ section: "computerUse", subpath: "messages" });
          openSettings("computerUse");
        } else if (extraSettings.kind === "computer-use-browser") {
          publishSettingsDeepLink({
            section: "computerUse",
            subpath: extraSettings.browserFamily,
          });
          openSettings("computerUse");
        }
      }
      const nextStandalone = parseStandaloneRoute(
        window.location.pathname,
        window.location.hash,
        window.location.search,
      );
      useStandaloneRouteStore.getState().setActiveRoute(nextStandalone);
    };
    syncLocationRoute();
    window.addEventListener("popstate", syncLocationRoute);
    window.addEventListener("hashchange", syncLocationRoute);
    return () => {
      window.removeEventListener("popstate", syncLocationRoute);
      window.removeEventListener("hashchange", syncLocationRoute);
    };
  }, []);
  const overlayRoute = [
    commandPaletteOpen, spotlightOpen, quickOpenVisible, settingsOpen, modelsOpen, shortcutsHelpOpen,
    liveArtifactsOpen, agentEditorOpen && agentEditorEnabled, projectEditTarget,
  ].join(":");

  // SelectWorkspacePage owns the viewport. Avoid rendering a second,
  // interactive composer underneath it, including while loading its chunk.
  if (standaloneRoute?.kind === "onboarding" && !standaloneSpotlight) {
    return (
      <>
        <ChunkErrorBoundary resetKey={`onboarding:${standaloneRoute.step}`}>
          <Suspense fallback={<RouteLoading label={isEn ? "Loading onboarding" : "正在加载启动引导"} />}>
            <OnboardingRoutes initialStep={standaloneRoute.step} onComplete={completeOnboarding} />
          </Suspense>
        </ChunkErrorBoundary>
        <ToastContainer placement="top" />
      </>
    );
  }

  if (standaloneSpotlight) {
    return (
      <>
        <ChunkErrorBoundary key="standalone-spotlight">
          <Suspense fallback={<RouteLoading />}>
            <SpotlightPage standalone />
          </Suspense>
        </ChunkErrorBoundary>
        <ToastContainer placement="bottom" />
      </>
    );
  }

  return (
    <>
      <SafeBoundary fallback={<div style={{padding: 32, textAlign: 'center'}}>{t("发生错误。")} <button type="button" onClick={() => window.location.reload()}>{t("重新加载")}</button></div>}>
        <WorkbenchShell />
        <McpAppSurfaces />
      </SafeBoundary>
      <AppshotsBridge />
      <DeferredDesktopEffectsHost />
      <ChunkErrorBoundary key={overlayRoute}>
        <Suspense fallback={<RouteLoading />}>
          {commandPaletteOpen && <CommandPalette />}
          {spotlightOpen && <SpotlightPage onClose={closeSpotlight} />}
          {quickOpenVisible && <QuickOpen />}
          {shortcutsHelpOpen && <KeyboardShortcutsHelp />}
          {liveArtifactsOpen && <LiveArtifacts />}
          {projectEditTarget && <ProjectDialogHost />}
        </Suspense>
      </ChunkErrorBoundary>
      <ChunkErrorBoundary resetKey={`${taskRunnerOpen}:${testExplorerOpen}:${pullRequestsOpen}`}>
        <Suspense fallback={null}>
          {taskRunnerOpen && <TaskRunnerModal open={taskRunnerOpen} onClose={() => setTaskRunnerOpen(false)} />}
          {testExplorerOpen && <TestExplorerModal open={testExplorerOpen} onClose={() => setTestExplorerOpen(false)} />}
          {pullRequestsOpen && <PullRequestsModal open={pullRequestsOpen} onClose={() => setPullRequestsOpen(false)} />}
        </Suspense>
      </ChunkErrorBoundary>
      <div ref={settingsStageRef} hidden={!pageOpen} style={{ display: pageOpen ? "contents" : "none" }}>
      <div hidden={!settingsOpen} style={{ display: settingsOpen ? "contents" : "none" }}>
        <ChunkErrorBoundary resetKey={settingsOpen}>
          <Suspense fallback={<RouteLoading settings />}>
            {(settingsVisited || settingsOpen) && <SettingsCenter />}
          </Suspense>
        </ChunkErrorBoundary>
      </div>
      <div hidden={!modelsOpen} style={{ display: modelsOpen ? "contents" : "none" }}>
        <ChunkErrorBoundary resetKey={modelsOpen}>
          <Suspense fallback={<RouteLoading settings label={t("正在加载模型与账号")} />}>
            {(modelsVisited || modelsOpen) && <ModelsAccountsPage />}
          </Suspense>
        </ChunkErrorBoundary>
      </div>
      </div>
      <div hidden={!agentEditorOpen || !agentEditorEnabled} style={{ display: agentEditorOpen && agentEditorEnabled ? "contents" : "none" }}>
        <ChunkErrorBoundary resetKey={agentEditorOpen}>
          <Suspense fallback={<RouteLoading />}>
            {agentEditorEnabled && (agentEditorVisited || agentEditorOpen) && <AgentEditor />}
          </Suspense>
        </ChunkErrorBoundary>
      </div>
      {pluginEditorRoute && (
        <ChunkErrorBoundary resetKey={`plugin-editor:${pluginEditorRoute.pluginId}`}>
          <Suspense fallback={<RouteLoading label={isEn ? "Loading plugin editor" : "正在加载插件编辑器"} />}>
            <PluginEditorPage target={pluginEditorRoute} />
          </Suspense>
        </ChunkErrorBoundary>
      )}
      {feedbackDiagnosticsState.open && (
        <ChunkErrorBoundary resetKey="feedback-diagnostics">
          <Suspense fallback={<RouteLoading label={isEn ? "Loading feedback dialog" : "正在加载反馈与诊断窗口"} />}>
            <FeedbackDiagnosticsModal
              initialCategory={feedbackDiagnosticsState.initialCategory}
              initialSummary={feedbackDiagnosticsState.initialSummary}
              onClose={closeFeedbackDiagnosticsModal}
            />
          </Suspense>
        </ChunkErrorBoundary>
      )}
      {workspaceTabsOverviewOpen && (
        <ChunkErrorBoundary resetKey="workspace-tabs-overview">
          <Suspense fallback={<RouteLoading label={isEn ? "Loading workspace tabs overview" : "正在加载工作区标签页总览"} />}>
            <WorkspaceTabsOverview onClose={closeWorkspaceTabsOverview} />
          </Suspense>
        </ChunkErrorBoundary>
      )}
      {artifactEditorRoute.open && artifactEditorRoute.artifactType === "spreadsheet" && (
        <ChunkErrorBoundary resetKey={`workbook:${artifactEditorRoute.sessionId || artifactEditorRoute.filePath || "new"}`}>
          <Suspense fallback={<RouteLoading label={isEn ? "Loading workbook editor" : "正在加载电子表格编辑器"} />}>
            <WorkbookEditor
              key={artifactEditorRoute.importId ?? JSON.stringify([artifactEditorRoute.sessionId, artifactEditorRoute.workspaceRoot, artifactEditorRoute.filePath])}
              {...artifactEditorRoute}
              onClose={closeArtifactEditor}
            />
          </Suspense>
        </ChunkErrorBoundary>
      )}
      {artifactEditorRoute.open && artifactEditorRoute.artifactType === "presentation" && (
        <ChunkErrorBoundary resetKey={`presentation:${artifactEditorRoute.sessionId || artifactEditorRoute.filePath || "new"}`}>
          <Suspense fallback={<RouteLoading label={isEn ? "Loading presentation editor" : "正在加载演示文稿编辑器"} />}>
            <PresentationEditor
              key={JSON.stringify([artifactEditorRoute.sessionId, artifactEditorRoute.workspaceRoot, artifactEditorRoute.filePath])}
              {...artifactEditorRoute}
              onClose={closeArtifactEditor}
            />
          </Suspense>
        </ChunkErrorBoundary>
      )}
      {standaloneRoute?.kind === "global-dictation" && (
        <ChunkErrorBoundary resetKey="global-dictation">
          <Suspense fallback={<RouteLoading label={isEn ? "Loading global dictation" : "正在加载全局听写"} />}>
            <GlobalDictationPage onClose={closeStandaloneRoute} />
          </Suspense>
        </ChunkErrorBoundary>
      )}
      {standaloneRoute?.kind === "mcp-app" && (
        <ChunkErrorBoundary resetKey={`mcp-app:${standaloneRoute.server}:${standaloneRoute.toolName}`}>
          <Suspense fallback={<RouteLoading label={isEn ? "Loading MCP app" : "正在加载 MCP 应用"} />}>
            <McpAppGlobalViewPage
              server={standaloneRoute.server}
              toolName={standaloneRoute.toolName}
              pluginId={standaloneRoute.pluginId}
              onClose={closeStandaloneRoute}
            />
          </Suspense>
        </ChunkErrorBoundary>
      )}
      {standaloneRoute?.kind === "browser-handoff" && (
        <ChunkErrorBoundary resetKey="browser-handoff">
          <Suspense fallback={<RouteLoading label={isEn ? "Loading browser handoff" : "正在加载浏览器交接页"} />}>
            <BrowserHandoffPage
              threadId={standaloneRoute.threadId}
              tabId={standaloneRoute.tabId}
              connectionThreadId={standaloneRoute.connectionThreadId}
              url={standaloneRoute.url}
              title={standaloneRoute.title}
              onClose={closeStandaloneRoute}
            />
          </Suspense>
        </ChunkErrorBoundary>
      )}
      {standaloneRoute?.kind === "diff" && (
        <ChunkErrorBoundary resetKey="standalone-diff">
          <Suspense fallback={<RouteLoading label={isEn ? "Loading diff review" : "正在加载差异审阅"} />}>
            <StandaloneDiffPage
              initialPath={standaloneRoute.path}
              initialFilter={standaloneRoute.filter}
              conversationId={standaloneRoute.conversationId}
              onClose={closeStandaloneRoute}
            />
          </Suspense>
        </ChunkErrorBoundary>
      )}
      {standaloneRoute?.kind === "plan-summary" && (
        <ChunkErrorBoundary resetKey="standalone-plan-summary">
          <Suspense fallback={<RouteLoading label={isEn ? "Loading plan summary" : "正在加载计划摘要"} />}>
            <StandalonePlanSummaryPage
              conversationId={standaloneRoute.conversationId}
              onClose={closeStandaloneRoute}
            />
          </Suspense>
        </ChunkErrorBoundary>
      )}
      {debugModalOpen && (
        <ChunkErrorBoundary resetKey="debug-modal">
          <Suspense fallback={<RouteLoading label={isEn ? "Loading debug panel" : "正在加载调试面板"} />}>
            <DebugModal onClose={closeDebugModal} />
          </Suspense>
        </ChunkErrorBoundary>
      )}
      <ToastContainer placement={commandPaletteOpen || quickOpenVisible ? "bottom" : "top"} />
    </>
  );
};

export const App = () => <DesktopLanguageProvider><TipProvider><AppContent /></TipProvider></DesktopLanguageProvider>;
