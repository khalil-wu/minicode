import { useI18n } from "../i18n";
import { Bug, ChevronDown, ChevronUp, CircleAlert, Columns2, FileText, MoreHorizontal, Plus, TerminalSquare, Trash2, X } from "../lib/icons";
import { lazy, Suspense, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useAppStore } from "../stores";
import { clampDockHeight } from "../stores/shared-helpers";
import { desktop, isDesktop, type DesktopCloseTabDetail } from "../desktop/runtime";
import { useDesktopPreferences } from "../hooks/useDesktopPreferences";
import type { TerminalPanelHandle, TerminalTabSummary } from "../panels/TerminalPanel";
import { TerminalShellProfilePicker } from "../panels/TerminalShellProfilePicker";
import {
  promptCacheEffectivePromptTokens,
  promptCacheHitRate,
  promptCacheOrdinaryInputTokens,
} from "../chat/cache-usage";
import { ChunkErrorBoundary, SafeBoundary } from "./ChunkErrorBoundary";
import { PanelErrorFallback } from "../components/PanelErrorFallback";
import { PanelSkeleton } from "./PanelSkeleton";
import { ContextMenu } from "../components/ContextMenu";
import { selectVisiblePanelComposites, type PanelCompositeSize } from "./bottom-dock-composite-overflow";
import "./BottomDock.css";

const TABS = [
  { id: "problems", label: "问题", icon: CircleAlert },
  { id: "output", label: "输出", icon: FileText },
  { id: "debug", label: "调试控制台", icon: Bug },
  { id: "terminal", label: "终端", icon: TerminalSquare },
] as const;

type PanelTabId = (typeof TABS)[number]["id"];

const LazyTerminalPanel = lazy(() =>
  import("../panels/TerminalPanel").then((module) => ({ default: module.TerminalPanel })),
);
const LazyGitPanel = lazy(() =>
  import("../panels/GitPanel").then((module) => ({ default: module.GitPanel })),
);
const LazyProblemsWorkspace = lazy(() => import("../panels/ProblemsWorkspace").then((module) => ({ default: module.ProblemsWorkspace })));
const LazyOutputChannelPanel = lazy(() =>
  import("../panels/OutputChannelPanel").then((module) => ({ default: module.OutputChannelPanel })),
);
const LazyDapDebugPanel = lazy(() =>
  import("../panels/DapDebugPanel").then((module) => ({ default: module.DapDebugPanel })),
);

export const BottomDock = ({ visible = true }: { visible?: boolean } = {}) => {
  const { t: tr } = useI18n();
  const appMode = useAppStore(state => state.appMode);
  const tabs = useMemo(() => appMode === "code" ? TABS : TABS.filter(tab => tab.id === "terminal"), [appMode]);
  const dockCollapsed = useAppStore((s) => s.dockCollapsed);
  const dockHeight = useAppStore((s) => s.dockHeight);
  const activeBottomTab = useAppStore((s) => s.activeBottomTab);
  const activeTerminalSessionId = useAppStore((s) => s.activeTerminalSessionId);
  const openBottomTab = useAppStore((s) => s.openBottomTab);
  const closeBottomDock = useAppStore((s) => s.closeBottomDock);
  const setDockHeight = useAppStore((s) => s.setDockHeight);
  const { preferences: desktopPreferences } = useDesktopPreferences();
  const showBottomPanel = useAppStore((s) => s.showBottomPanel);
  useEffect(() => {
    if (typeof desktopPreferences?.showBottomPanel === "boolean"
      && useAppStore.getState().showBottomPanel !== desktopPreferences.showBottomPanel) {
      useAppStore.getState().setShowBottomPanel(desktopPreferences.showBottomPanel);
    }
  }, [desktopPreferences?.showBottomPanel]);
  const bottomPanelAllowed = showBottomPanel && (desktopPreferences?.showBottomPanel !== false);
  const mainVisible = useAppStore((s) => !s.settingsOpen && !s.skillsMarketplaceOpen && !s.rightPanelExpanded)
    && visible && bottomPanelAllowed;
  const visibleTab = activeBottomTab === "tasks" || activeBottomTab === "timeline" ? "terminal" : activeBottomTab;
  const isOpen = !dockCollapsed && mainVisible && (appMode === "code" || visibleTab === "terminal");
  const workingDirectory = useAppStore((s) => s.workingDirectory);
  const problemsVisible = isOpen && visibleTab === "problems";
  const [problemsVisited, setProblemsVisited] = useState(problemsVisible);
  const [problemsCount, setProblemsCount] = useState<{ workspaceRoot: string; count: number | null }>({ workspaceRoot: workingDirectory, count: null });
  useEffect(() => { if (problemsVisible) setProblemsVisited(true); }, [problemsVisible]);
  const updateProblemsCount = useCallback((count: number | null) => setProblemsCount((previous) => previous.workspaceRoot === workingDirectory && previous.count === count ? previous : { workspaceRoot: workingDirectory, count }), [workingDirectory]);
  const terminalVisible = isOpen && visibleTab === "terminal";
  const [terminalVisited, setTerminalVisited] = useState(terminalVisible);
  useEffect(() => { if (terminalVisible) setTerminalVisited(true); }, [terminalVisible]);
  const dockRef = useRef<HTMLElement>(null);
  const tabListRef = useRef<HTMLDivElement>(null);
  const tabMeasureRef = useRef<HTMLDivElement>(null);
  const pendingHeaderFocusRef = useRef<PanelTabId | null>(null);
  const [tabMeasurement, setTabMeasurement] = useState<{ width: number; items: PanelCompositeSize[] } | null>(null);
  const [overflowAnchor, setOverflowAnchor] = useState<HTMLButtonElement | null>(null);
  const overflowMenuId = useId();
  const terminalSidebarRef = useRef<HTMLElement>(null);
  const terminalPanelRef = useRef<TerminalPanelHandle | null>(null);
  const [terminalReady, setTerminalReady] = useState(false);
  const bindTerminalPanelRef = useCallback((instance: TerminalPanelHandle | null) => {
    terminalPanelRef.current = instance;
    setTerminalReady((prev) => (prev === Boolean(instance) ? prev : Boolean(instance)));
  }, []);
  const [terminalTabs, setTerminalTabs] = useState<TerminalTabSummary[]>([]);
  const [terminalSplit, setTerminalSplit] = useState(false);
  const [maximized, setMaximized] = useState(false);
  const { locale } = useI18n();
  const maximizeLabel = maximized
    ? (locale === "en-US" ? "Restore panel size" : "还原底部面板大小")
    : (locale === "en-US" ? "Maximize panel size" : "最大化底部面板");
  const [terminalTabHosts, setTerminalTabHosts] = useState<Record<string, HTMLElement>>({});
  const terminalHostCallbacks = useRef(new Map<string, (node: HTMLDivElement | null) => void>());
  const terminalHostRef = (id: string) => {
    if (!terminalHostCallbacks.current.has(id)) terminalHostCallbacks.current.set(id, node => {
      setTerminalTabHosts(current => {
        const next = { ...current };
        if (node) next[id] = node;
        else delete next[id];
        return next;
      });
    });
    return terminalHostCallbacks.current.get(id)!;
  };
  const terminalTabClosed = (id: string, wasActive: boolean) => {
    if (!wasActive) return;
    const index = terminalTabs.findIndex(tab => tab.id === id);
    const remaining = terminalTabs.filter(tab => tab.id !== id);
    if (remaining.length) useAppStore.getState().setActiveTerminalSession(remaining[Math.min(index, remaining.length - 1)].id);
  };
  const panelTabs = tabs.map(tab => {
    const label = tab.id === "debug" ? (locale === "en-US" ? "Debug Console" : "调试控制台") : tr(tab.label);
    const badge = tab.id === "problems" && problemsCount.workspaceRoot === workingDirectory && problemsCount.count !== null
      ? String(problemsCount.count) : null;
    return { ...tab, label, badge };
  });
  const visibleTabIds = appMode === "code" && tabMeasurement
    ? selectVisiblePanelComposites(tabMeasurement.items, visibleTab, tabMeasurement.width)
    : tabs.map(tab => tab.id);
  const overflowingTabs = panelTabs.filter(tab => !visibleTabIds.includes(tab.id));
  const morePanelsLabel = locale === "en-US" ? "More panels" : "更多面板";
  const selectDockTab = useCallback((id: PanelTabId) => {
    setOverflowAnchor(null);
    openBottomTab(id);
  }, [openBottomTab]);
  const focusHeaderTab = useCallback((id: PanelTabId) => {
    pendingHeaderFocusRef.current = id;
    selectDockTab(id);
    const button = document.getElementById(`bottom-dock-tab-${id}`);
    if (button) { button.focus(); pendingHeaderFocusRef.current = null; }
  }, [selectDockTab]);
  useLayoutEffect(() => {
    const id = pendingHeaderFocusRef.current;
    if (!id) return;
    const button = document.getElementById(`bottom-dock-tab-${id}`);
    if (button) { button.focus(); pendingHeaderFocusRef.current = null; }
  });
  useLayoutEffect(() => {
    if (appMode !== "code" || !isOpen) { setTabMeasurement(null); return; }
    const measure = () => {
      const width = tabListRef.current?.getBoundingClientRect().width ?? 0;
      const items = Array.from(tabMeasureRef.current?.querySelectorAll<HTMLElement>("[data-measure-tab]") ?? [])
        .map(element => ({ id: element.dataset.measureTab!, width: element.getBoundingClientRect().width }));
      // Hidden/unmounted hosts have no usable layout; retain all tabs until they can be measured.
      if (width <= 0 || items.length !== tabs.length || items.some(item => item.width <= 0)) return;
      setTabMeasurement(previous => previous?.width === width && items.every((item, index) =>
        previous.items[index]?.id === item.id && previous.items[index]?.width === item.width) ? previous : { width, items });
    };
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    if (tabListRef.current) observer?.observe(tabListRef.current);
    if (tabMeasureRef.current) observer?.observe(tabMeasureRef.current);
    window.addEventListener("resize", measure);
    measure();
    return () => { observer?.disconnect(); window.removeEventListener("resize", measure); };
  }, [appMode, isOpen, tabs, locale, visibleTab, problemsCount.count]);
  useEffect(() => {
    if (!isOpen || !overflowingTabs.length) setOverflowAnchor(null);
  }, [isOpen, overflowingTabs.length]);
  const renderTabContent = (tab: (typeof panelTabs)[number]) => {
    const Icon = tab.icon;
    return <>
      {appMode !== "code" && <Icon size={14} />}
      <span className="mc-bottom-drawer-tab-label">{tab.label}</span>
      {tab.badge && <span className="mc-bottom-drawer-badge" data-danger={tab.id === "problems" && (problemsCount.count ?? 0) > 0 ? "true" : "false"}>{tab.badge}</span>}
    </>;
  };
  const navigateTabContainer = (
    container: HTMLElement | null,
    event: React.KeyboardEvent<HTMLElement>,
    vertical = false,
  ) => {
    const keys = vertical
      ? ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End"]
      : ["ArrowLeft", "ArrowRight", "Home", "End"];
    if (!container || !keys.includes(event.key)) return;
    const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>('button[role="tab"]'));
    const current = buttons.indexOf((event.target as HTMLElement).closest<HTMLButtonElement>('button[role="tab"]')!);
    if (current < 0 || !buttons.length) return;
    event.preventDefault(); event.stopPropagation();
    const forward = event.key === "ArrowRight" || event.key === "ArrowDown";
    const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1
      : (current + (forward ? 1 : -1) + buttons.length) % buttons.length;
    buttons[next].click();
    window.setTimeout(() => buttons[next].focus(), 0);
  };
  const navigateTabs = (event: React.KeyboardEvent<HTMLElement>) => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    const id = (event.target as HTMLElement).closest<HTMLButtonElement>('button[role="tab"]')?.id;
    const current = tabs.findIndex(tab => id === `bottom-dock-tab-${tab.id}`);
    if (current < 0) return;
    event.preventDefault(); event.stopPropagation();
    const next = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1
      : (current + (event.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length;
    focusHeaderTab(tabs[next].id);
  };
  const navigateTerminalTabs = (event: React.KeyboardEvent<HTMLElement>) => navigateTabContainer(terminalSidebarRef.current, event, true);
  useEffect(() => {
    const route = (event: Event) => {
      if (!isOpen || !dockRef.current?.contains(document.activeElement)) return;
      // The host document can retain terminal focus while a guest WebContents has native focus.
      if (event.type === "close-tab" && (event as CustomEvent<DesktopCloseTabDetail>).detail?.browserTab) return;
      event.stopImmediatePropagation();
      if (event.type === "close-tab") {
        const id = useAppStore.getState().activeTerminalSessionId;
        if (terminalVisible && id && terminalPanelRef.current) void terminalPanelRef.current.close(id);
        else closeBottomDock();
        return;
      }
      const headerTabs = tabs;
      const terminalButtons = terminalVisible
        ? Array.from(terminalSidebarRef.current?.querySelectorAll<HTMLButtonElement>('button[role="tab"]') ?? [])
        : [];
      const delta = event.type === "next-tab" ? 1 : -1;
      const activeElement = document.activeElement;
      const focusInHeader = Boolean(activeElement && tabListRef.current?.contains(activeElement));

      if (terminalVisible && terminalButtons.length > 0 && !focusInHeader) {
        const currentTermIndex = terminalButtons.findIndex(
          (button) => button === activeElement || button.getAttribute("aria-selected") === "true",
        );
        if (currentTermIndex >= 0) {
          const nextTermIndex = currentTermIndex + delta;
          if (nextTermIndex >= 0 && nextTermIndex < terminalButtons.length) {
            terminalButtons[nextTermIndex].click();
            terminalButtons[nextTermIndex].focus();
            return;
          }
          if (headerTabs.length <= 1) {
            const wrapped = (nextTermIndex + terminalButtons.length) % terminalButtons.length;
            terminalButtons[wrapped].click();
            terminalButtons[wrapped].focus();
            return;
          }
          const terminalHeaderIndex = headerTabs.findIndex(tab => tab.id === "terminal");
          if (terminalHeaderIndex >= 0) {
            const nextHeaderIndex = (terminalHeaderIndex + delta + headerTabs.length) % headerTabs.length;
            focusHeaderTab(headerTabs[nextHeaderIndex].id);
            return;
          }
        }
      }

      if (!headerTabs.length) return;
      const currentHeaderIndex = headerTabs.findIndex(tab => tab.id === visibleTab);
      const baseIndex = currentHeaderIndex >= 0 ? currentHeaderIndex : 0;
      const nextHeaderIndex = (baseIndex + delta + headerTabs.length) % headerTabs.length;
      focusHeaderTab(headerTabs[nextHeaderIndex].id);
    };
    for (const name of ["close-tab", "previous-tab", "next-tab"]) window.addEventListener(name, route, true);
    return () => { for (const name of ["close-tab", "previous-tab", "next-tab"]) window.removeEventListener(name, route, true); };
  }, [isOpen, terminalVisible, closeBottomDock, tabs, visibleTab, focusHeaderTab]);
  const resizeCleanupRef = useRef<(() => void) | null>(null);
  useLayoutEffect(() => () => resizeCleanupRef.current?.(), [isOpen, maximized]);

  const startResize = (event: React.PointerEvent<HTMLDivElement>) => {
    const dock = dockRef.current;
    if (!dock || event.button !== 0 || resizeCleanupRef.current) return;
    event.preventDefault();
    const handle = event.currentTarget;
    const pointerId = event.pointerId;
    const previousCursor = document.body.style.cursor;
    const previousUserSelect = document.body.style.userSelect;
    const startY = event.clientY;
    const startHeight = dock.getBoundingClientRect().height || dockHeight;
    let frame: number | null = null;
    let nextHeight = dockHeight;
    let moved = false;
    const heightAt = (y: number) => clampDockHeight(startHeight + startY - y);
    // Only the drawer consumes the live height. Keep both the terminal and
    // the separator current without persisting every raw pointer sample.
    const preview = () => {
      frame = null;
      dock.style.setProperty("--mc-dock-drag-height", nextHeight + "px");
      handle.setAttribute("aria-valuenow", String(Math.round(nextHeight)));
    };
    const onMove = (moveEvent: PointerEvent) => {
      if (moveEvent.pointerId !== pointerId || (!moved && moveEvent.clientY === startY)) return;
      moved = true;
      const height = heightAt(moveEvent.clientY);
      if (height === nextHeight) return;
      nextHeight = height;
      if (frame === null) frame = requestAnimationFrame(preview);
    };
    const cleanup = () => {
      if (frame !== null) cancelAnimationFrame(frame);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      handle.removeEventListener("lostpointercapture", onUp);
      if (handle.hasPointerCapture(pointerId)) handle.releasePointerCapture(pointerId);
      dock.style.removeProperty("--mc-dock-drag-height");
      delete dock.dataset.resizing;
      handle.setAttribute("aria-valuenow", String(Math.round(useAppStore.getState().dockHeight)));
      document.body.style.cursor = previousCursor;
      document.body.style.userSelect = previousUserSelect;
      resizeCleanupRef.current = null;
    };
    const onUp = (upEvent: PointerEvent) => {
      if (upEvent.pointerId != null && upEvent.pointerId !== pointerId) return;
      if (moved) {
        if (upEvent.type === "pointerup") nextHeight = heightAt(upEvent.clientY);
        if (nextHeight !== dockHeight) setDockHeight(nextHeight);
        if (maximized) setMaximized(false);
      }
      cleanup();
    };
    resizeCleanupRef.current = cleanup;
    document.body.style.cursor = "row-resize";
    document.body.style.userSelect = "none";
    dock.dataset.resizing = "true";
    handle.setPointerCapture(pointerId);
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    handle.addEventListener("lostpointercapture", onUp);
  };

  const handleResizeKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const step = event.shiftKey ? 48 : 20;
    let nextHeight: number | null = null;
    if (event.key === "ArrowUp") nextHeight = dockHeight + step;
    else if (event.key === "ArrowDown") nextHeight = dockHeight - step;
    else if (event.key === "Home") nextHeight = 180;
    else if (event.key === "End") nextHeight = 520;
    else if (event.key === "Enter") nextHeight = 240;
    if (nextHeight == null) return;
    event.preventDefault();
    setDockHeight(nextHeight);
  };

  return (
    <section
      ref={dockRef}
      className="mc-bottom-drawer"
      data-open={isOpen ? "true" : "false"}
      data-app-mode={appMode}
      data-maximized={maximized ? "true" : undefined}
      aria-label={tr("底部工具")}
      aria-hidden={!isOpen}
      style={{
        "--mc-bottom-drawer-height": maximized ? "min(75vh, calc(100vh - 96px))" : `${dockHeight}px`,
      } as React.CSSProperties}
    >
      {isOpen && <div className="mc-bottom-drawer-resize" role="separator" aria-orientation="horizontal" aria-label={tr("调整底部工具高度")} aria-valuemin={180} aria-valuemax={520} aria-valuenow={Math.round(dockHeight)} tabIndex={0} onPointerDown={startResize} onKeyDown={handleResizeKeyDown} />}
      {isOpen && <div className="mc-bottom-drawer-header">
        <div ref={tabListRef} role="tablist" aria-label={tr("底部工具面板")} className="mc-bottom-drawer-tabs">
          {panelTabs.filter(tab => visibleTabIds.includes(tab.id)).map(tab => (
            <button key={tab.id} type="button" role="tab" id={`bottom-dock-tab-${tab.id}`}
              aria-selected={visibleTab === tab.id} aria-controls={`bottom-dock-panel-${tab.id}`}
              aria-label={tab.id === "problems" ? tab.badge !== null ? tr("问题 {v0} 个错误", { v0: tab.badge }) : tr("问题") : tab.label}
              tabIndex={visibleTab === tab.id ? 0 : -1} onClick={() => selectDockTab(tab.id)} onKeyDown={navigateTabs}
              className="mc-bottom-drawer-tab" data-active={visibleTab === tab.id ? "true" : "false"}>
              {renderTabContent(tab)}
            </button>
          ))}
          {overflowingTabs.length > 0 && <button type="button" className="mc-bottom-drawer-overflow"
            aria-label={morePanelsLabel} title={morePanelsLabel} aria-haspopup="menu" aria-expanded={Boolean(overflowAnchor)}
            aria-controls={overflowAnchor ? overflowMenuId : undefined}
            onClick={event => { const anchor = event.currentTarget; setOverflowAnchor(current => current ? null : anchor); }}
            onKeyDown={event => { if (event.key === "ArrowDown" || event.key === "ArrowUp") { event.preventDefault(); setOverflowAnchor(event.currentTarget); } }}>
            <MoreHorizontal size={16} />
          </button>}
        </div>
        {appMode === "code" && <div ref={tabMeasureRef} className="mc-bottom-drawer-measure" aria-hidden="true">
          {panelTabs.map(tab => <button key={tab.id} type="button" className="mc-bottom-drawer-tab" data-measure-tab={tab.id}
            data-active={visibleTab === tab.id ? "true" : "false"} tabIndex={-1} disabled>{renderTabContent(tab)}</button>)}
        </div>}
        {overflowAnchor && overflowingTabs.length > 0 && <ContextMenu className="mc-editor-menu-surface" id={overflowMenuId} ariaLabel={morePanelsLabel}
          anchor={overflowAnchor} returnFocusTo={overflowAnchor} position={{ x: 0, y: 0 }} side="bottom" align="start" focusFirst
          onClose={() => setOverflowAnchor(null)} items={overflowingTabs.map(tab => ({ id: tab.id,
            label: tab.badge && Number(tab.badge) > 0 ? `${tab.label} (${tab.badge})` : tab.label,
            checked: visibleTab === tab.id, checkType: "radio" as const, onClick: () => focusHeaderTab(tab.id),
          }))} />}
        <div className="mc-bottom-drawer-actions">
          {visibleTab === "terminal" && (
            <>
              <button
                type="button"
                className="mc-icon-button"
                title={tr("新建终端")}
                aria-label={tr("新建终端")}
                disabled={!terminalReady}
                onClick={() => { void terminalPanelRef.current?.create(); }}
              >
                <Plus size={15} />
              </button>
              <TerminalShellProfilePicker
                disabled={!terminalReady}
                platform={isDesktop() ? desktop()?.platformInfo?.platform : undefined}
                onSelectProfile={(shell) => { void terminalPanelRef.current?.create(shell); }}
              />
              <button
                type="button"
                className="mc-icon-button"
                aria-label={terminalSplit ? tr("关闭分屏") : tr("分屏终端")}
                title={terminalSplit ? tr("关闭分屏") : tr("分屏终端")}
                aria-pressed={terminalSplit}
                disabled={!terminalReady}
                onClick={() => {
                  if (terminalSplit) terminalPanelRef.current?.closeSplit();
                  else void terminalPanelRef.current?.split();
                }}
              >
                <Columns2 size={15} />
              </button>
              <button
                type="button"
                className="mc-icon-button"
                aria-label={locale === "en-US" ? "Kill terminal" : "终止终端"}
                title={locale === "en-US" ? "Kill terminal" : "终止终端"}
                disabled={!terminalReady || !activeTerminalSessionId}
                onClick={() => {
                  if (activeTerminalSessionId) void terminalPanelRef.current?.close(activeTerminalSessionId);
                }}
              >
                <Trash2 size={14} />
              </button>
            </>
          )}
          {appMode === "code" && (
            <button
              type="button"
              className="mc-icon-button"
              aria-label={maximizeLabel}
              title={maximizeLabel}
              aria-pressed={maximized}
              onClick={() => setMaximized((current) => !current)}
            >
              {maximized ? <ChevronDown size={15} /> : <ChevronUp size={15} />}
            </button>
          )}
          <button type="button" className="mc-icon-button" aria-label={tr("关闭底部工具")} title={tr("关闭底部工具")} onClick={closeBottomDock}>
            <X size={15} />
          </button>
        </div>
      </div>}
      <div
        className="mc-bottom-drawer-content"
        id={`bottom-dock-panel-${visibleTab}`}
        role="tabpanel"
        aria-labelledby={`bottom-dock-tab-${visibleTab}`}
      >
          {(terminalVisited || terminalVisible) && <div className="mc-bottom-terminal-layout" hidden={!terminalVisible} aria-hidden={!terminalVisible}>
            <div className="mc-bottom-terminal-viewport">
              <ChunkErrorBoundary>
                <Suspense fallback={<PanelSkeleton kind="terminal" />}>
                  <SafeBoundary fallback={<PanelErrorFallback panelName={tr("终端")} />}>
                    <LazyTerminalPanel ref={bindTerminalPanelRef} visible={terminalVisible} hostLocation="bottom" tabHosts={terminalTabHosts}
                      tabIdPrefix="bottom-terminal-tab" panelId="bottom-dock-panel-terminal" onTabsChanged={setTerminalTabs}
                      onSplitChanged={setTerminalSplit}
                      tabInteractions={() => ({ onKeyDown: navigateTerminalTabs })} onActivateTab={() => openBottomTab("terminal")}
                      onTabClosed={terminalTabClosed} onLastTabClosed={closeBottomDock} />
                  </SafeBoundary>
                </Suspense>
              </ChunkErrorBoundary>
            </div>
            {terminalTabs.length > 0 && (
              <aside
                ref={terminalSidebarRef}
                className="mc-bottom-terminal-sidebar"
                data-testid="bottom-terminal-sidebar"
                role="tablist"
                aria-orientation="vertical"
                aria-label={tr("终端会话")}
              >
                {terminalTabs.map(tab => (
                  <div key={tab.id} ref={terminalHostRef(tab.id)} className="mc-terminal-tab-host" />
                ))}
              </aside>
            )}
          </div>}
          {isOpen && visibleTab === "budget" && <BudgetPanelBody />}
          {isOpen && visibleTab === "git" && (
            <ChunkErrorBoundary>
              <Suspense fallback={<PanelSkeleton kind="inspector" />}>
                <LazyGitPanel active={mainVisible} />
              </Suspense>
            </ChunkErrorBoundary>
          )}
          {(problemsVisited || problemsVisible) && <div className="h-full" hidden={!problemsVisible} aria-hidden={!problemsVisible}><Suspense fallback={<PanelSkeleton kind="inspector" />}><LazyProblemsWorkspace visible={problemsVisible} onErrorCount={updateProblemsCount} /></Suspense></div>}
          {isOpen && visibleTab === "output" && (
            <ChunkErrorBoundary>
              <Suspense fallback={<PanelSkeleton kind="inspector" />}>
                <LazyOutputChannelPanel />
              </Suspense>
            </ChunkErrorBoundary>
          )}
          {isOpen && visibleTab === "debug" && (
            <ChunkErrorBoundary>
              <Suspense fallback={<PanelSkeleton kind="inspector" />}>
                <LazyDapDebugPanel />
              </Suspense>
            </ChunkErrorBoundary>
          )}
      </div>
    </section>
  );
};

const BudgetPanelBody = () => {
  const { t: tr } = useI18n();
  const totalBudgetPercent = useAppStore((s) => s.totalBudgetPercent);
  const hasBudget = useAppStore((s) => s.budgetBuckets.length > 0);
  return (
    <div className="p-3">
      <div className="mb-2" style={{ color: "var(--text-secondary)", fontVariantNumeric: "tabular-nums" }}>
        {hasBudget ? tr("上下文占用：{v0}%", { v0: (totalBudgetPercent * 100).toFixed(1) }) : tr("暂无上下文数据")}
      </div>
      <PromptCacheStats />
      <BudgetBars />
    </div>
  );
};

const formatTokenCount = (value: number): string => {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
  return String(Math.round(value));
};

const PromptCacheStats = () => {
  const { t: tr } = useI18n();
  const lastUsage = useAppStore((s) => s.lastUsage);
  const usageTotals = useAppStore((s) => s.usageTotals);
  if (!lastUsage && usageTotals.turns <= 0) return null;
  const last = lastUsage ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 };
  const cacheRead = Math.max(0, last.cacheRead || 0);
  const cacheWrite = Math.max(0, last.cacheWrite || 0);
  const promptTotal = Math.max(0, promptCacheEffectivePromptTokens(last));
  const ordinaryInput = Math.max(0, promptCacheOrdinaryInputTokens(last));
  const totalCacheRead = Math.max(0, usageTotals.cacheRead || 0);
  const totalCacheWrite = Math.max(0, usageTotals.cacheWrite || 0);
  const totalPrompt = Math.max(0, promptCacheEffectivePromptTokens(usageTotals));
  const totalOrdinaryInput = Math.max(0, promptCacheOrdinaryInputTokens(usageTotals));
  const lastReasoning = Math.max(0, last.reasoning || 0);
  const totalReasoning = Math.max(0, usageTotals.reasoning || 0);
  const hasCache = cacheRead > 0 || cacheWrite > 0 || totalCacheRead > 0 || totalCacheWrite > 0;
  const hasPromptUsage = ordinaryInput > 0 || promptTotal > 0 || totalOrdinaryInput > 0 || totalPrompt > 0;
  const hasReasoning = lastReasoning > 0 || totalReasoning > 0;
  if (!hasCache && !hasPromptUsage && !hasReasoning) return null;
  const hitRate = promptCacheHitRate(last);
  const totalHitRate = promptCacheHitRate(usageTotals);
  const cacheText = hasPromptUsage || hasCache
    ? tr("普通输入 {v0} · 缓存读取 {v1} · 缓存写入 {v2} · 提示词总量 {v3}", { v0: formatTokenCount(ordinaryInput), v1: formatTokenCount(cacheRead), v2: formatTokenCount(cacheWrite), v3: formatTokenCount(promptTotal) })
      + tr(" · 命中 {v0}", { v0: hitRate == null ? "n/a" : `${Math.round(hitRate)}%` })
      + (usageTotals.turns > 1 ? tr(" · 会话提示词 {v0} / 命中 {v1} / {v2} 轮", { v0: formatTokenCount(totalPrompt), v1: totalHitRate == null ? "n/a" : `${Math.round(totalHitRate)}%`, v2: usageTotals.turns }) : "")
    : "";
  const reasoningText = hasReasoning
    ? tr("推理 {v0}", { v0: formatTokenCount(lastReasoning) })
      + (usageTotals.turns > 1 ? tr(" / 会话 {v0}", { v0: formatTokenCount(totalReasoning) }) : "")
    : "";
  const details = [cacheText, reasoningText].filter(Boolean).join(" · ");
  return (
    <div style={cacheStatsStyle}>
      <div style={{ color: "var(--text-secondary)", fontWeight: "var(--fw-semibold)" }}>{tr("模型用量")}</div>
      <div style={{ color: "var(--text-muted)", textAlign: "right" }}>
        {details}
      </div>
    </div>
  );
};

const BudgetBars = () => {
  const budgetBuckets = useAppStore((s) => s.budgetBuckets);
  if (budgetBuckets.length === 0)
    return null;
  return (
    <div className="grid grid-cols-1 gap-1.5">
      {budgetBuckets.map((b) => {
        const pct = b.limit > 0 ? b.used / b.limit : 0;
        return (
          <div key={b.name}>
            <div className="flex justify-between" style={{ fontSize: "var(--text-xs)" }}>
              <span style={{ color: "var(--text-secondary)" }}>{b.name}</span>
              <span style={{ color: "var(--text-muted)" }}>
                {b.used} / {b.limit}
              </span>
            </div>
            <div
              className="h-1 rounded-sm overflow-hidden"
              style={{
                background: "var(--surface-soft)",
              }}
            >
              <div
                className="h-full"
                style={{
                  width: `${Math.min(100, pct * 100)}%`,
                  background:
                    pct > 0.9
                      ? "var(--state-danger)"
                      : pct > 0.75
                        ? "var(--state-warning)"
                        : "var(--accent-primary)",
                }}
              />
            </div>
          </div>
        );
      })}
    </div>
  );
};

const cacheStatsStyle: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: 12,
  marginBottom: 10,
  padding: "8px 10px",
  border: "1px solid var(--border-subtle)",
  borderRadius: "var(--radius-sm, 7px)",
  background: "var(--surface-soft)",
  fontSize: "var(--text-xs)",
};
