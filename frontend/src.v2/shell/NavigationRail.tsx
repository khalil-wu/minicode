import { Check, Cpu, GitPullRequest, Layers, Pin, Settings } from "../lib/icons";
import { useI18n } from "../i18n";
import { CalendarCheck, CalendarCheckFill, Folder, House, HouseOutline, MoreHorizontal, Plugin, PluginFill } from "../lib/codex-source-icons";
import { MenuSourceIcon } from "../lib/menu-source-icons";
import { useEffect, useRef, useState } from "react";
import { useAppStore } from "../stores";
import { visitNavigationRoot } from "../lib/page-navigation";
import { openCodeReview } from "../lib/code-review-navigation";
import { openSettings, publishSettingsDeepLink } from "../lib/settings-navigation";
import { useStandaloneRouteStore } from "../lib/standalone-routes";
import { markAllAutomationsRead, useAutomationsReadAt, useAutomationsUnreadCount } from "../lib/automations-navigation";
import { ContextMenu } from "../components/ContextMenu";
import { desktop, type DesktopPetState } from "../desktop/runtime";
import { pushToast } from "../overlays/ToastContainer";
import { ProfileAccountMenu } from "./AccountMenu";
import "./ShellMenus.css";

export function NavigationRail({ onExpandSidebar }: { onExpandSidebar?: () => void }) {
  const { t: tr, locale } = useI18n();
  const isEn = locale === "en-US";
  const activeRoot = useAppStore(state => state.pageNavigation.activeRoot);
  const appMode = useAppStore(state => state.appMode);
  const settingsOpen = useAppStore(state => state.settingsOpen);
  const modelsOpen = useAppStore(state => state.modelsOpen);
  const explicitAutomationUnread = useAutomationsUnreadCount();
  const automationsReadAt = useAutomationsReadAt();
  const latestScheduledTaskRunMs = useAppStore(state =>
    state.scheduledTasks.reduce((latest, task) => {
      const lastRunMs = task.last_run_at ? Date.parse(task.last_run_at) : 0;
      return Number.isFinite(lastRunMs) && lastRunMs > latest ? lastRunMs : latest;
    }, 0),
  );
  const hasScheduledTaskUnread = latestScheduledTaskRunMs > automationsReadAt;
  const hasUnreadAutomations = explicitAutomationUnread > 0 || hasScheduledTaskUnread;
  const railDestination = settingsOpen
    ? null
    : modelsOpen
      ? "models"
      : activeRoot === "home" && appMode === "code"
        ? null
        : activeRoot;
  const HomeIcon = railDestination === "home" ? House : HouseOutline;
  const AutomationsIcon = railDestination === "automations" ? CalendarCheckFill : CalendarCheck;
  const PluginsIcon = railDestination === "plugins" ? PluginFill : Plugin;
  const [moreMenu, setMoreMenu] = useState<{ x: number; y: number } | null>(null);
  const [automationsMenu, setAutomationsMenu] = useState<{ x: number; y: number } | null>(null);
  const [settingsMenu, setSettingsMenu] = useState<{ x: number; y: number } | null>(null);
  const [pinnedAppMenu, setPinnedAppMenu] = useState<{ x: number; y: number; server: string; toolName: string } | null>(null);
  const pinnedMcpApps = useAppStore((state) => state.workbenchPreferences.pinnedMcpApps);
  const setWorkbenchPreferences = useAppStore((state) => state.setWorkbenchPreferences);
  const activeStandaloneRoute = useStandaloneRouteStore((state) => state.activeRoute);
  const profileTrigger = useRef<HTMLButtonElement>(null);
  const pets = desktop()?.pets;
  const [petState, setPetState] = useState<DesktopPetState>();
  useEffect(() => {
    if (!pets) return;
    let current = true;
    let receivedState = false;
    const unsubscribe = pets.onStateChanged(state => { receivedState = true; if (current) setPetState(state); });
    void pets.getState().then(state => { if (current && !receivedState) setPetState(state); }).catch(error => { if (current) pushToast(String(error), "error"); });
    return () => { current = false; unsubscribe(); };
  }, [pets]);
  const showSettings = (tab: "workspaceGit" | "general") => {
    const state = useAppStore.getState();
    state.setSettingsTab(tab);
    if (!state.settingsOpen) state.toggleSettings();
  };
  return <nav className="mc-navigation-rail" aria-label={tr("应用导航")} onDoubleClick={event => {
    const target = event.target;
    if (event.defaultPrevented || !(target instanceof Element) || !event.currentTarget.contains(target)
      || target.closest('button, a, input, select, textarea, [role="button"], [role="link"], [role="menuitem"], [contenteditable="true"]')) return;
    onExpandSidebar?.();
  }}>
    <div className="mc-navigation-rail-main">
      <button type="button" title={tr("首页")} aria-label={tr("首页")} aria-current={railDestination === "home" ? "page" : undefined} onClick={() => visitNavigationRoot("home")}><HomeIcon size={20} /></button>
      <button
        type="button"
        title={tr("定时任务")}
        aria-label={tr("定时任务")}
        aria-current={railDestination === "automations" ? "page" : undefined}
        data-unread={hasUnreadAutomations ? "true" : undefined}
        onClick={() => visitNavigationRoot("automations")}
        onContextMenu={(event) => {
          event.preventDefault();
          setMoreMenu(null);
          setSettingsMenu(null);
          setAutomationsMenu({ x: event.clientX, y: event.clientY });
        }}
      >
        <AutomationsIcon size={20} />
        {hasUnreadAutomations && <span className="mc-rail-unread-dot" aria-hidden="true" />}
      </button>
      {automationsMenu && (
        <ContextMenu
          position={automationsMenu}
          onClose={() => setAutomationsMenu(null)}
          items={[
            {
              label: isEn ? "Mark all as read" : "全部标为已读",
              icon: <Check size={15} />,
              disabled: !hasUnreadAutomations,
              onClick: () => markAllAutomationsRead(Math.max(Date.now(), latestScheduledTaskRunMs)),
            },
          ]}
        />
      )}
      <button type="button" title={tr("插件")} aria-label={tr("插件")} aria-current={railDestination === "plugins" ? "page" : undefined} onClick={() => visitNavigationRoot("plugins")}><PluginsIcon size={20} /></button>
      {pinnedMcpApps.map((pinned) => {
        const isCurrent = activeStandaloneRoute?.kind === "mcp-app"
          && activeStandaloneRoute.server === pinned.server
          && activeStandaloneRoute.toolName === pinned.toolName;
        const label = pinned.label || pinned.toolName;
        return (
          <button
            key={`${pinned.server}:${pinned.toolName}`}
            type="button"
            data-testid={`nav-rail-pinned-mcp-${pinned.server}-${pinned.toolName}`}
            title={`${label} (${pinned.server})`}
            aria-label={label}
            aria-current={isCurrent ? "page" : undefined}
            onClick={() => useStandaloneRouteStore.getState().openMcpApp(pinned)}
            onContextMenu={(event) => {
              event.preventDefault();
              setMoreMenu(null);
              setSettingsMenu(null);
              setAutomationsMenu(null);
              setPinnedAppMenu({ x: event.clientX, y: event.clientY, server: pinned.server, toolName: pinned.toolName });
            }}
          >
            <Layers size={18} />
          </button>
        );
      })}
      {pinnedAppMenu && (
        <ContextMenu
          position={{ x: pinnedAppMenu.x, y: pinnedAppMenu.y }}
          onClose={() => setPinnedAppMenu(null)}
          items={[
            {
              label: isEn ? "Extension settings" : "扩展设置",
              icon: <Settings size={14} />,
              onClick: () => {
                publishSettingsDeepLink({
                  section: "plugins",
                  subpath: `plugins/${encodeURIComponent(pinnedAppMenu.server)}/${encodeURIComponent(pinnedAppMenu.toolName)}`,
                });
                openSettings("plugins");
              },
            },
            {
              label: isEn ? "Unpin from sidebar" : "取消置顶",
              icon: <Pin size={14} />,
              onClick: () => {
                setWorkbenchPreferences({
                  pinnedMcpApps: pinnedMcpApps.filter(
                    (entry) => !(entry.server === pinnedAppMenu.server && entry.toolName === pinnedAppMenu.toolName),
                  ),
                });
              },
            },
          ]}
        />
      )}
      <div className="mc-navigation-rail-more">
        <button type="button" title={tr("探索")} aria-label={tr("探索")} aria-current={railDestination === "projects" || railDestination === "models" ? "page" : undefined} aria-haspopup="menu" aria-expanded={Boolean(moreMenu)} onClick={(event) => { const bounds = event.currentTarget.getBoundingClientRect(); setSettingsMenu(null); setMoreMenu(moreMenu ? null : { x: bounds.right + 4, y: bounds.top }); }}><MoreHorizontal size={20} /></button>
        {moreMenu && <ContextMenu position={moreMenu} onClose={() => setMoreMenu(null)} items={[
          { label: tr("项目"), icon: <Folder size={15} />, onClick: () => visitNavigationRoot("projects") },
          { label: tr("代码审查"), icon: <GitPullRequest size={15} />, onClick: () => openCodeReview() },
          { label: tr("模型与账号"), icon: <Cpu size={16} />, onClick: () => visitNavigationRoot("models") },
        ]} />}
      </div>
    </div>
    <button
      ref={profileTrigger}
      type="button"
      title={tr("打开个人资料菜单")}
      aria-label={tr("打开个人资料菜单")}
      className="mc-navigation-rail-settings"
      aria-current={settingsOpen ? "page" : undefined}
      data-active={settingsOpen ? "true" : undefined}
      aria-haspopup="menu"
      aria-expanded={Boolean(settingsMenu)}
      onClick={event => {
        const bounds = event.currentTarget.getBoundingClientRect(); setMoreMenu(null);
        setSettingsMenu(settingsMenu ? null : { x: bounds.right + 4, y: bounds.bottom });
      }}
    ><MenuSourceIcon kind="settings" /></button>
    {settingsMenu && <ProfileAccountMenu
      position={settingsMenu}
      anchor={profileTrigger.current!}
      returnFocusTo={profileTrigger.current!}
      side="right"
      align="end"
      alignOffset={-4}
      pets={pets}
      petState={petState}
      onOpenSettings={() => showSettings("general")}
      onClose={() => setSettingsMenu(null)}
    />}
  </nav>;
}
