import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowUp, ChevronDown, ChevronRight, MoreHorizontal, Pin, Plus, Search, SquarePen } from "../lib/icons";
import { useI18n } from "../i18n";
import { useAppStore } from "../stores";
import { projectExecutionRoot, projectOwnsConversation, projectWorkspaceRoots } from "../lib/project-registry";
import { workspaceDisplayName } from "../lib/workspace-display";
import { sendClientCommand } from "../protocol/ws-outbox";
import { ProjectContextMenu } from "../workspace/ProjectContextMenu";
import { ProjectDialog } from "../overlays/ProjectDialog";
import { ProjectMarker } from "../components/ProjectMarker";
import { setProjectPinned } from "../lib/project-pin";
import { saveProject } from "../lib/project-registry";
import { leaveProjectsToHome, visitNavigationRoot } from "../lib/page-navigation";
import { useEscapeKey } from "../hooks/useFocusTrap";
import { pushToast } from "../overlays/ToastContainer";
import type { ConversationMeta, RecentWorkspaceProjection } from "../stores/types";
import "../styles/shared-controls.css";
import "./ProjectsPage.css";

type ProjectSortColumn = "name" | "updated";
type SortDirection = "ascending" | "descending";

const DEFAULT_SORT_DIRECTION: Record<ProjectSortColumn, SortDirection> = {
  name: "ascending",
  updated: "descending",
};

const toggleSetValue = (current: Set<string>, value: string): Set<string> => {
  const next = new Set(current);
  if (next.has(value)) next.delete(value);
  else next.add(value);
  return next;
};

// Codex 26.1218 (285293) tM: row clicks ignore buttons, links, inputs and role=button targets.
const isInteractiveRowTarget = (target: EventTarget | null): boolean =>
  target instanceof Element && target.closest("button,a,input,textarea,select,[role='button']") !== null;

const projectDisplayName = (project: RecentWorkspaceProjection): string =>
  project.name || workspaceDisplayName(project.path);

const compareProjectsByName = (
  left: RecentWorkspaceProjection,
  right: RecentWorkspaceProjection,
  locale: string,
): number =>
  projectDisplayName(left).localeCompare(projectDisplayName(right), locale, { sensitivity: "base" })
  || left.path.localeCompare(right.path);

function SortColumnHeader({
  label,
  active,
  direction,
  directionLabel,
  onClick,
}: {
  label: string;
  active: boolean;
  direction: SortDirection;
  directionLabel: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      data-sort-direction={active ? direction : "none"}
      aria-description={active ? directionLabel : undefined}
      title={active ? directionLabel : undefined}
      onClick={onClick}
    >
      <span>{label}</span>
      {active && (
        <ArrowUp
          size={13}
          aria-hidden="true"
          className={direction === "descending" ? "mc-projects-sort-icon is-descending" : "mc-projects-sort-icon"}
        />
      )}
    </button>
  );
}

export function ProjectsPage() {
  const { t, locale, formatMessage } = useI18n();
  const workspaces = useAppStore(state => state.recentWorkspaces);
  const projectsOpen = useAppStore(state => state.projectsOpen);
  const projectEditTarget = useAppStore(state => state.projectEditTarget);
  const recentWorkspacesStatus = useAppStore(state => state.recentWorkspacesStatus);
  const recentWorkspacesError = useAppStore(state => state.recentWorkspacesError);
  const isConnected = useAppStore(state => state.isConnected);
  const connectionPhase = useAppStore(state => state.connectionPhase);
  const connectionError = useAppStore(state => state.connectionError);
  const conversations = useAppStore(state => state.conversations);
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<ProjectSortColumn>("updated");
  const [sortDirection, setSortDirection] = useState<SortDirection>("descending");
  const [expanded, setExpanded] = useState(() => new Set<string>());
  const [menu, setMenu] = useState<{ path: string; anchor: HTMLButtonElement; method: "keyboard" | "pointer" } | null>(null);
  const [editor, setEditor] = useState<{ project?: RecentWorkspaceProjection } | null>(null);
  const pageRef = useRef<HTMLElement>(null);
  const exitToHome = useCallback(() => visitNavigationRoot("home"), []);
  useEscapeKey(exitToHome, projectsOpen && !menu && !editor && !projectEditTarget, pageRef);

  useEffect(() => { sendClientCommand({ type: "workspace.recent" }, { silent: true }); }, []);

  const normalizedQuery = query.trim().toLowerCase();

  const toggleSort = (column: ProjectSortColumn) => {
    if (sort !== column) {
      setSort(column);
      setSortDirection(DEFAULT_SORT_DIRECTION[column]);
      return;
    }
    setSortDirection(current => current === "ascending" ? "descending" : "ascending");
  };

  const retryLoad = () => {
    useAppStore.getState().setRecentWorkspacesStatus("loading");
    sendClientCommand({ type: "workspace.recent" }, { silent: true });
  };

  const projects = useMemo(() => {
    const projected = workspaces.map((workspace) => {
      const chats = conversations.filter((conversation) => (
        !conversation.ephemeral && !conversation.archived
        && !conversation.attachedToThreadId
        && projectOwnsConversation(workspace, conversation)
      ));
      const matchingChats: ConversationMeta[] = normalizedQuery
        ? chats.filter((chat) => (chat.title || "").toLowerCase().includes(normalizedQuery))
        : [];
      const searchText = [
        workspace.name,
        workspaceDisplayName(workspace.path),
        workspace.path,
        ...projectWorkspaceRoots(workspace),
      ].join(" ").toLowerCase();
      const projectMatches = normalizedQuery.length === 0 || searchText.includes(normalizedQuery);
      return { ...workspace, chats, matchingChats, visible: projectMatches || matchingChats.length > 0 };
    });

    return projected
      .filter((project) => project.visible)
      .sort((left, right) => {
        const base = sort === "name"
          ? compareProjectsByName(left, right, locale)
          : (left.lastOpened - right.lastOpened) || compareProjectsByName(left, right, locale);
        return sortDirection === "ascending" ? base : -base;
      });
  }, [workspaces, conversations, normalizedQuery, sort, sortDirection, locale]);

  const close = () => leaveProjectsToHome();
  const newChat = (project: RecentWorkspaceProjection) => {
    useAppStore.getState().startConversationDraft({ bindWorkspace: true, workspaceRoot: projectExecutionRoot(project), appMode: "cowork" });
    close();
  };
  const menuProject = menu && projects.find(project => project.path === menu.path);
  const directionLabel = t(sortDirection === "ascending" ? "升序排列" : "降序排列");

  const listStateBranch: "ready" | "error" | "loading" | "no-match" | "empty" = projects.length > 0
    ? "ready"
    : workspaces.length === 0 && (recentWorkspacesStatus === "error" || (!isConnected && Boolean(connectionError)))
      ? "error"
      : workspaces.length === 0 && (
        recentWorkspacesStatus === "loading"
        || (!isConnected && recentWorkspacesStatus === "idle" && (connectionPhase === "connecting" || connectionPhase === "reconnecting"))
      )
        ? "loading"
        : normalizedQuery.length > 0
          ? "no-match"
          : "empty";

  // Desktop 49173 • 285293 t_ → zVL7.s. An empty catalog uses the same
  // project creator in its content area, without the search and sort controls.
  const empty = listStateBranch === "empty";
  const createButton = <button className="settings-action-button mc-projects-create" type="button"
    aria-haspopup="dialog" onClick={() => setEditor({})}>
    <Plus size={16} aria-hidden="true" />
    {empty ? formatMessage({ id: "projectsIndex.empty.newProject" }) : formatMessage({ id: "projectsIndex.newProject", defaultMessage: t("创建") })}
  </button>;

  return <main ref={pageRef} className="mc-projects-page" aria-labelledby="projects-title">
    <div className="mc-projects-content" data-empty={empty || undefined}>
      <header className="mc-projects-header" data-sticky="true">
        <h1 id="projects-title">{t("项目")}</h1>
        {empty ? <p className="mc-projects-subtitle" role="status">{formatMessage({ id: "projectsIndex.empty.subtitle" })}</p> : <>
          <div className="mc-projects-toolbar">
            <label className="mc-projects-search"><Search size={16} /><input aria-label={t("搜索项目")} placeholder={t("搜索项目")} value={query} onChange={event => setQuery(event.target.value)} /></label>
            {createButton}
          </div>
          <div className="mc-projects-columns" data-projects-header="true">
            <SortColumnHeader label={t("名称")} active={sort === "name"} direction={sortDirection} directionLabel={directionLabel} onClick={() => toggleSort("name")} />
            <SortColumnHeader label={t("已更新")} active={sort === "updated"} direction={sortDirection} directionLabel={directionLabel} onClick={() => toggleSort("updated")} />
            <span aria-hidden="true" />
          </div>
        </>}
      </header>
      <div className="mc-projects-list" data-projects-rows="true">
        {listStateBranch === "error" && (
          <div className="mc-projects-state is-error" role="alert">
            <span>{recentWorkspacesError || connectionError || t("无法加载项目")}</span>
            <button type="button" className="settings-action-button" onClick={retryLoad}>{t("重试")}</button>
          </div>
        )}
        {listStateBranch === "loading" && (
          <div className="mc-projects-skeleton" role="status" aria-live="polite">
            <span className="sr-only">{t("正在加载项目…")}</span>
            {["64%", "48%", "56%", "40%"].map((width, idx) => (
              <div className="mc-projects-skeleton-row" key={idx} aria-hidden="true">
                <span className="mc-projects-skeleton-bar" style={{ width }} />
                <span className="mc-projects-skeleton-bar is-date" />
                <span />
              </div>
            ))}
          </div>
        )}
        {listStateBranch === "no-match" && (
          <p className="mc-projects-state" role="status">{t("没有匹配的项目或聊天")}</p>
        )}
        {empty && createButton}
        {projects.map(project => {
          const displayName = projectDisplayName(project);
          const searchForcedExpanded = project.matchingChats.length > 0;
          const isExpanded = searchForcedExpanded || expanded.has(project.path);
          const projectNameId = `project-name-${encodeURIComponent(project.path)}`;
          const visibleChats = searchForcedExpanded ? project.matchingChats : project.chats;
          const chatsRegionId = `project-chats-${encodeURIComponent(project.path)}`;
          const updatedDate = Number.isFinite(project.lastOpened) && project.lastOpened > 0
            ? new Date(project.lastOpened * 1000)
            : null;
          const validUpdatedDate = updatedDate && !Number.isNaN(updatedDate.getTime()) ? updatedDate : null;
          return (
            <section className="mc-project-row" data-project-row-wrapper="true" key={project.path}>
              <div
                className="mc-project-heading"
                data-project-row="true"
                data-expanded={isExpanded ? "true" : undefined}
                role="presentation"
                onClick={(event) => {
                  if (event.defaultPrevented || event.detail > 1 || isInteractiveRowTarget(event.target)) return;
                  if (searchForcedExpanded) return;
                  setExpanded(current => toggleSetValue(current, project.path));
                }}
                onDoubleClick={(event) => {
                  if (event.defaultPrevented || isInteractiveRowTarget(event.target)) return;
                  newChat(project);
                }}
              >
                <div className="mc-project-name-cell">
                  <div className="mc-project-marker-slot">
                    <ProjectMarker name={project.name} appearance={project.appearance} onChange={appearance => { void saveProject({ path: project.path, appearance }).catch(reason => pushToast(String(reason), "error")); }} />
                  </div>
                  <div className="mc-project-title-group">
                    <span className="mc-project-name" id={projectNameId} title={projectWorkspaceRoots(project).join("\n")}>{displayName}</span>
                    {!searchForcedExpanded && (
                      <button
                        type="button"
                        className="mc-project-icon mc-project-toggle"
                        aria-label={t("展开/折叠项目")}
                        aria-expanded={isExpanded}
                        aria-controls={isExpanded ? chatsRegionId : undefined}
                        onClick={(event) => {
                          event.stopPropagation();
                          setExpanded(current => toggleSetValue(current, project.path));
                        }}
                      >
                        {isExpanded ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
                      </button>
                    )}
                  </div>
                </div>
                <div className="mc-project-updated-cell">
                  {validUpdatedDate
                    ? <time dateTime={validUpdatedDate.toISOString()}>{new Intl.DateTimeFormat(locale, { dateStyle: "medium" }).format(validUpdatedDate)}</time>
                    : <time aria-label={locale === "en-US" ? "Unknown updated time" : "未知更新时间"}>-</time>}
                </div>
                <div className="mc-project-actions-cell">
                  <button type="button" className="mc-project-icon" aria-label={formatMessage({ id: "projectsIndex.projectActions" })}
                    aria-haspopup="menu" aria-expanded={menu?.path === project.path}
                    onClick={event => setMenu(menu?.path === project.path ? null : {
                      path: project.path, anchor: event.currentTarget, method: event.detail === 0 ? "keyboard" : "pointer",
                    })}><MoreHorizontal size={17} /></button>
                  <button type="button" className="mc-project-icon" aria-label={t(project.pinned === true ? "取消置顶项目" : "置顶项目")} aria-pressed={project.pinned === true} onClick={() => setProjectPinned(project.path, !project.pinned, formatMessage)}><Pin size={16} fill={project.pinned === true ? "currentColor" : "none"} /></button>
                  <button type="button" className="mc-project-icon" aria-label={t("在项目中开始新聊天")} onClick={() => newChat(project)}><SquarePen size={17} /></button>
                </div>
              </div>
              {isExpanded && (
                <div
                  id={chatsRegionId}
                  className="mc-project-chats"
                  role="region"
                  aria-label={t("{projectName} 中的最近聊天", { projectName: displayName })}
                >
                  {visibleChats.length > 0
                    ? visibleChats.map(chat => <button type="button" key={chat.id} onClick={() => { useAppStore.getState().requestConversationSwitch(chat.id); close(); }}>{chat.title}</button>)
                    : <p className="mc-project-chats-empty">{t("暂无聊天")}</p>}
                </div>
              )}
            </section>
          );
        })}
      </div>
    </div>
    {menu && menuProject && <ProjectContextMenu path={menu.path} chats={menuProject.chats}
      position={{ x: menu.anchor.getBoundingClientRect().right, y: menu.anchor.getBoundingClientRect().bottom }}
      anchor={menu.anchor} openMethod={menu.method} onClose={() => setMenu(null)}
      onNewChat={() => newChat(menuProject)} onEdit={() => setEditor({ project: menuProject })} />}
    {editor && <ProjectDialog project={editor.project} onClose={() => setEditor(null)} onSaved={() => setEditor(null)} />}
  </main>;
}
