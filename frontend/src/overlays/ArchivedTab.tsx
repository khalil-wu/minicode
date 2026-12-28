import { useI18n } from "../i18n";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Folder, MoreHorizontal, Trash2 } from "../lib/icons";
import { ActivityFilter } from "../lib/codex-source-icons";
import { MenuControlSourceIcon } from "../lib/menu-control-source-icons";
import { SettingsHotkeySourceIcon } from "./SettingsHotkeySourceIcon";
import { useAppStore } from "../stores";
import type { ConversationMeta } from "../stores/types";
import { ContextMenu, type ContextMenuItem } from "../components/ContextMenu";
import { commandResultSucceeded, sendConversationDeleteCommand } from "../protocol/ws-outbox";
import { setConversationArchived } from "../chat/archive-conversation";
import { closeArchivedConversationPreview, openArchivedConversationPreview, useArchivedPreviewStore } from "../chat/archived-preview-store";
import { canonicalWorkspacePath, workspaceDisplayName } from "../lib/workspace-display";
import { pushToast } from "./ToastContainer";
import { showConfirm } from "./DialogService";
import { useConversationSearch } from "../hooks/useConversationSearch";
import { capabilityFeatureEnabled } from "../protocol/capabilities";
import { searchResultConversation } from "../protocol/conversation-search";
import { useConversationDirectory } from "../hooks/useConversationDirectory";
import { fetchConversationDirectory } from "../protocol/conversation-directory";
import { toConversationMeta } from "../chat/session-events";
import { getWebSocket } from "../hooks/useWebSocket";
import { currentSettingsHost } from "../protocol/settings-host";
import { useSettingsHost } from "../hooks/useSettingsHost";
import { RemoteHostMismatchCard } from "./settings-shared";
import "./ArchivedTab.css";

type ArchiveMenu = { anchor: HTMLButtonElement; kind: "filter" | "project"; project?: string };
const EMPTY_CONVERSATIONS: never[] = [];

export const ArchivedTab = ({ toolbarHost, active = true }: { toolbarHost?: HTMLElement | null; active?: boolean }) => {
  const { t, locale, formatMessage } = useI18n();
  const { hostId, selectedHost, selectHost } = useSettingsHost(active);
  const windowHost = currentSettingsHost();
  const hostMismatch = hostId !== windowHost.id;
  const effectiveActive = active && !hostMismatch;
  const conversations = useAppStore(state => effectiveActive ? state.conversations : EMPTY_CONVERSATIONS);
  const workspaces = useAppStore(state => state.recentWorkspaces);
  const runtimeCapabilities = useAppStore(state => state.runtimeCapabilities);
  const pagedDirectory = useAppStore(state => state.conversationDirectory !== null);
  const archived = conversations.filter(conversation => !conversation.ephemeral && conversation.archived && conversation.conversationType !== "side_chat" && !conversation.attachedToThreadId);
  const [restoringIds, setRestoringIds] = useState<Record<string, boolean>>({});
  const [deletingIds, setDeletingIds] = useState<Record<string, boolean>>({});
  const [preparingDelete, setPreparingDelete] = useState(false);
  const activeRef = useRef(active);
  activeRef.current = active;
  const deleteEpochRef = useRef(0);
  const deleteAbortRef = useRef<AbortController | null>(null);
  const [query, setQuery] = useState("");
  const searchInput = useRef<HTMLInputElement>(null);
  const [project, setProject] = useState<string | null>(null);
  const [sort, setSort] = useState<"updated" | "created" | "alphabetical">("updated");
  const [type, setType] = useState<"all" | "local">("all");
  const directory = useConversationDirectory(effectiveActive && pagedDirectory, { archived: true,
    sort_key: sort === "created" ? "created_at" : "updated_at" }, sort === "alphabetical" || project !== null);
  const [menu, setMenu] = useState<ArchiveMenu | null>(null);
  const [projectMenu, setProjectMenu] = useState<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (!active) {
      deleteEpochRef.current += 1;
      deleteAbortRef.current?.abort();
      deleteAbortRef.current = null;
      setPreparingDelete(false);
      setMenu(null);
      setProjectMenu(null);
    }
  }, [active]);
  useEffect(() => () => {
    deleteEpochRef.current += 1;
    deleteAbortRef.current?.abort();
    deleteAbortRef.current = null;
  }, []);
  const bodySearch = useConversationSearch({ query, enabled: effectiveActive && capabilityFeatureEnabled(runtimeCapabilities, "global_search", true),
    archived: true, project, sort });
  const searchEnd = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const target = searchEnd.current;
    if (!target || !bodySearch.hasMore || bodySearch.loading || bodySearch.error) return;
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) bodySearch.loadMore();
    }, { root: target.closest(".settings-center-content"), rootMargin: "120px" });
    observer.observe(target);
    return () => observer.disconnect();
  }, [bodySearch.hasMore, bodySearch.loading, bodySearch.error, bodySearch.loadMore]);
  useEffect(() => {
    const target = searchEnd.current;
    if (!target || !directory.hasMore || directory.loading || directory.error) return;
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) void directory.loadMore();
    }, { root: target.closest(".settings-center-content"), rootMargin: "120px" });
    observer.observe(target);
    return () => observer.disconnect();
  }, [directory.hasMore, directory.loading, directory.error, directory.loadMore]);
  const projectRoot = (conversation: ConversationMeta) => conversation.projectId ?? (conversation.workspaceRoot || conversation.worktreePath || "");
  const projectName = (root: string) => root ? workspaces.find(workspace => canonicalWorkspacePath(workspace.path) === canonicalWorkspacePath(root))?.name || workspaceDisplayName(root) : t("无项目");
  const projects = [...new Map([...workspaces.map(workspace => workspace.path), ...archived.map(projectRoot)].map(root => [canonicalWorkspacePath(root), root])).values()];
  const contentMatches = bodySearch.results.filter(result => !result.conversation.ephemeral && result.conversation.archived
    && result.conversation.conversation_type !== "side_chat"
    && !conversations.some(c => c.id === result.conversation.id && (c.ephemeral || !c.archived)));
  const bodyIds = new Set(contentMatches.map(result => result.conversation.id));
  const candidates = [...new Map([...contentMatches.map(searchResultConversation), ...archived].map(c => [c.id, c])).values()];
  const matching = candidates.filter(conversation => {
    const root = projectRoot(conversation);
    const isLocal = conversation.environment !== "remote" && conversation.environment !== "ssh";
    return (type === "all" || isLocal)
      && (bodyIds.has(conversation.id) || `${conversation.title} ${root} ${projectName(root)}`.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()))
      && (project === null || canonicalWorkspacePath(root) === canonicalWorkspacePath(project));
  }).sort((a, b) => sort === "alphabetical" ? a.title.localeCompare(b.title, locale)
    : sort === "created" ? (b.createdAt || "").localeCompare(a.createdAt || "") : b.updatedAt.localeCompare(a.updatedAt));
  // Without a paged archive directory, the backend can still have body-only
  // results absent from the local inventory. Keep that search path reachable.
  const showToolbar = candidates.length > 0 || query !== "" || project !== null
    || (!pagedDirectory && capabilityFeatureEnabled(runtimeCapabilities, "global_search", true));
  const groups = new Map<string, ConversationMeta[]>();
  for (const conversation of matching) {
    const root = projectRoot(conversation);
    const entries = groups.get(root);
    if (entries) entries.push(conversation); else groups.set(root, [conversation]);
  }
  const busy = preparingDelete || Object.keys(restoringIds).length > 0 || Object.keys(deletingIds).length > 0;
  const restoreConversation = async (conversation: ConversationMeta) => {
    setRestoringIds(current => ({ ...current, [conversation.id]: true }));
    try {
      const result = await setConversationArchived(conversation.id, false);
      if (!commandResultSucceeded(result)) {
        pushToast(t("恢复任务失败：{v0}", { v0: result.message || t("后端未返回具体原因") }), "error");
        return;
      }
      pushToast(formatMessage({ id: "settings.dataControls.archivedChats.unarchiveSuccessPlain", defaultMessage: "Unarchived chat" }), "success", undefined, { id: `unarchive-thread-${conversation.id}`, label: t("查看"), onClick: () => {
        useAppStore.getState().requestConversationSwitch(conversation.id);
        useAppStore.setState({ settingsOpen: false });
      } });
    } catch (reason) { pushToast(t("恢复任务失败：{v0}", { v0: reason instanceof Error ? reason.message : String(reason) }), "error"); }
    finally { setRestoringIds(current => { const next = { ...current }; delete next[conversation.id]; return next; }); }
  };
  const untitledLabel = formatMessage({ id: "settings.dataControls.archivedChats.untitled", defaultMessage: "Untitled chat" });
  const deleteConversations = async (items: ConversationMeta[], kind: "single" | "project" | "all", targetProject?: string) => {
    if (!activeRef.current) return;
    const epoch = ++deleteEpochRef.current;
    deleteAbortRef.current?.abort();
    const controller = new AbortController();
    deleteAbortRef.current = controller;
    const isStale = () => controller.signal.aborted || !activeRef.current || deleteEpochRef.current !== epoch;
    let confirmedIds: string[] = [];
    setPreparingDelete(true);
    try {
      if (pagedDirectory && kind !== "single") {
        const sessionId = getWebSocket()!.sessionId;
        const selectedProject = kind === "project" ? (targetProject ?? (items[0] ? projectRoot(items[0]) : "")) : null;
        const all: ConversationMeta[] = [];
        let cursor: string | null = null;
        do {
          const page = await fetchConversationDirectory({ archived: true, limit: 100, cursor, use_state_db_only: true }, sessionId, controller.signal);
          if (isStale() || getWebSocket()?.sessionId !== sessionId) return;
          all.push(...page.data.map(toConversationMeta).filter(c => !c.ephemeral && c.archived && c.conversationType !== "side_chat" && !c.attachedToThreadId));
          cursor = page.next_cursor;
        } while (cursor);
        items = selectedProject === null ? all : all.filter(item => canonicalWorkspacePath(projectRoot(item)) === canonicalWorkspacePath(selectedProject));
      }
      if (isStale() || items.length === 0) return;
      const message = kind === "all"
        ? t("此操作会永久删除所选电脑上所有本地已归档的聊天及其关联的所有侧边聊天。")
        : kind === "project"
          ? t("此操作将永久删除所选电脑上此项目中的 {count, plural, other {# 个已归档的本地聊天}}及其附带的所有侧边聊天", { count: items.length })
          : t("此操作将永久删除该已归档聊天及其关联的侧边聊天");
      const confirmed = await showConfirm({
        title: kind === "all"
          ? t("删除所有已归档本地聊天？")
          : kind === "project"
            ? t("要删除 {count, plural, one {# 个本地聊天} other {# 个本地聊天}} 吗？", { count: items.length })
            : t("删除已归档的聊天？"),
        message,
        confirmLabel: t("删除"), danger: true,
      });
      if (!confirmed || isStale()) return;
      const latestConversations = new Map(useAppStore.getState().conversations.map(item => [item.id, item]));
      items = items.filter((item) => {
        const current = latestConversations.get(item.id);
        return current ? !current.ephemeral && current.archived : true;
      });
      if (items.length === 0) return;
      confirmedIds = items.map(item => item.id);
      setDeletingIds(current => ({ ...current, ...Object.fromEntries(confirmedIds.map(id => [id, true])) }));
      let deletedCount = 0;
      let failedCount = 0;
      for (const conversation of items) {
        if (isStale()) return;
        let deleted = false;
        try {
          deleted = await sendConversationDeleteCommand({
            type: "conversation.delete",
            conversation_id: conversation.id,
            cleanup_worktree: Boolean(conversation.gitIsolated),
            require_archived: true,
          });
        } catch (reason) {
          if (kind === "single") throw reason;
          deleted = false;
        }
        if (deleted) {
          deletedCount += 1;
          bodySearch.removeConversationIds([conversation.id]);
          if (useArchivedPreviewStore.getState().conversation?.id === conversation.id) {
            closeArchivedConversationPreview();
          }
        } else {
          failedCount += 1;
          if (kind === "single" || isStale()) return;
        }
      }
      if (kind !== "single" && !isStale()) {
        if (failedCount > 0) {
          pushToast(
            deletedCount > 0
              ? formatMessage(
                  {
                    id: "settings.dataControls.archivedChats.deleteFailureCount",
                    defaultMessage: "Deleted {deleted, number} of {total, plural, one {# chat} other {# chats}}",
                  },
                  { deleted: deletedCount, total: deletedCount + failedCount },
                )
              : formatMessage({
                  id: "settings.dataControls.archivedChats.deleteAllError",
                  defaultMessage: "Failed to delete archived chats",
                }),
            "error",
          );
        } else if (deletedCount > 0) {
          pushToast(
            formatMessage(
              {
                id: "settings.dataControls.archivedChats.deleteAllSuccess",
                defaultMessage: "Deleted {count, plural, one {# archived chat} other {# archived chats}}",
              },
              { count: deletedCount },
            ),
            "success",
          );
        }
      }
    } catch (reason) {
      if (!isStale()) pushToast(reason instanceof Error ? reason.message : t("删除失败"), "error");
    } finally {
      if (deleteEpochRef.current === epoch) {
        if (deleteAbortRef.current === controller) deleteAbortRef.current = null;
        setPreparingDelete(false);
      }
      if (confirmedIds.length > 0) {
        setDeletingIds(current => { const next = { ...current }; for (const id of confirmedIds) delete next[id]; return next; });
      }
    }
  };
  const deleteAll = archived.length > 0 ? <button type="button" className="settings-action-button" data-danger="true" disabled={busy} onClick={() => void deleteConversations(archived, "all")}><Trash2 size={14} />{t("全部删除")}</button> : null;
  const menuItems: ContextMenuItem[] = menu?.kind === "project"
    ? [{ label: t("删除项目中的全部聊天"), icon: <Trash2 size={15} />, danger: true, disabled: busy, onClick: () => void deleteConversations(candidates.filter(conversation => canonicalWorkspacePath(projectRoot(conversation)) === canonicalWorkspacePath(menu.project ?? "")), "project", menu.project ?? "") }]
    : [
        { label: t("类型"), content: <span className="settings-archive-menu-heading">{t("类型")}</span> },
        { label: t("全部聊天"), checked: type === "all", onClick: () => setType("all") },
        { label: t("本地"), checked: type === "local", onClick: () => setType("local") },
        { label: "", separator: true },
        { label: t("排序方式"), content: <span className="settings-archive-menu-heading">{t("排序方式")}</span> },
        ...(["updated", "created", "alphabetical"] as const).map(value => ({ label: value === "updated" ? t("更新时间") : value === "created" ? t("创建时间") : t("字母顺序"), checked: sort === value, onClick: () => setSort(value) })),
      ];
  if (hostMismatch && selectedHost) {
    return (
      <RemoteHostMismatchCard
        selectedHost={selectedHost}
        windowHost={windowHost}
        locale={locale}
        sectionLabel={formatMessage({ id: "settings.nav.archived-chats", defaultMessage: locale === "en-US" ? "Archived chats" : "已归档的聊天" })}
        onSelectHost={selectHost}
      />
    );
  }
  return <div className="settings-archived-chats">
    {toolbarHost && active ? createPortal(deleteAll, toolbarHost) : <div className="settings-archive-delete-all">{deleteAll}</div>}
    {showToolbar && <div className="settings-archive-toolbar">
      <div className="settings-search settings-archive-search">
        <SettingsHotkeySourceIcon icon="search" size={18} />
        <input id="archived-tasks-search" ref={searchInput} type="text" autoComplete="off"
          aria-label={t("搜索已归档的聊天")} placeholder={t("搜索已归档的聊天")}
          value={query} onChange={event => setQuery(event.currentTarget.value)} />
        {query.length > 0 && <button type="button" className="settings-search-clear" aria-label={t("清除搜索")}
          onClick={() => { searchInput.current?.focus(); setQuery(""); }}>
          <SettingsHotkeySourceIcon icon="clear" />
        </button>}
      </div>
      <button type="button" className="settings-action-button settings-archive-filter" aria-label={t("筛选已归档聊天")}
        aria-haspopup="menu" aria-expanded={menu?.kind === "filter"}
        onClick={event => setMenu({ kind: "filter", anchor: event.currentTarget })}>
        <ActivityFilter size={16} aria-hidden="true" />
        <span>{type === "local" ? t("本地") : t("全部聊天")}</span>
        <MenuControlSourceIcon icon="chevronDown" size={14} />
      </button>
      <button type="button" className="settings-action-button settings-archive-filter" aria-label={t("按项目筛选已归档的聊天")}
        aria-haspopup="menu" aria-expanded={projectMenu !== null}
        onKeyDown={event => {
          if (event.key === "ArrowDown") { event.preventDefault(); setProjectMenu(event.currentTarget); }
        }}
        onClick={event => setProjectMenu(event.currentTarget)}>
        <Folder size={16} aria-hidden="true" />
        <span>{project === null ? t("所有项目") : projectName(project)}</span>
        <MenuControlSourceIcon icon="chevronDown" size={14} />
      </button>
    </div>}
    <div className="settings-archive-groups">{[...groups].map(([root, entries]) => <section className="settings-group" aria-label={projectName(root)} key={root}>
      {project === null && <div className="settings-group-title settings-archive-project-heading"><Folder size={16} aria-hidden="true" /><h3 title={root}>{projectName(root)}</h3><span>{t("{count} 个聊天", { count: entries.length })}</span><button type="button" className="settings-icon-button settings-archive-icon-action" aria-label={t("项目操作")} aria-haspopup="menu" aria-expanded={menu?.kind === "project" && menu.project === root} disabled={busy} onClick={event => setMenu({ kind: "project", project: root, anchor: event.currentTarget })}><MoreHorizontal size={16} /></button></div>}
      <div className="settings-card settings-archive-project-chats">{entries.map(conversation => {
        const displayTitle = conversation.title || untitledLabel;
        return <div className="settings-row" key={conversation.id}>
        <div className="settings-row-copy"><button type="button" className="settings-archive-open-button" aria-label={locale === "en-US" ? `Preview archived chat: ${displayTitle}` : `预览已归档聊天：${displayTitle}`} onClick={() => void openArchivedConversationPreview(conversation)}><span className="settings-row-title settings-archive-title">{displayTitle}</span></button><time className="settings-row-description settings-archive-date" dateTime={conversation.updatedAt}>{t("{date}，{time}", { date: new Date(conversation.updatedAt).toLocaleDateString(locale, { year: "numeric", month: "short", day: "numeric" }), time: new Date(conversation.updatedAt).toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" }) })}{project !== null && root ? ` • ${projectName(root)}` : ""}</time></div>
        <div className="settings-row-control">
          <button type="button" className="settings-action-button" aria-label={t("恢复 {v0}", { v0: displayTitle })} disabled={busy} onClick={() => void restoreConversation(conversation)}>{restoringIds[conversation.id] ? t("正在取消聊天归档…") : t("取消归档")}</button>
          <button type="button" className="settings-action-button settings-archive-delete-button" data-danger="true" aria-label={t("删除 {v0}", { v0: displayTitle })} disabled={busy} onClick={() => void deleteConversations([conversation], "single")}>{t("删除")}</button>
        </div>
      </div>;
      })}</div>
    </section>)}</div>
    <div className="settings-archive-search-status">
      {(bodySearch.loading || directory.loading) && !directory.error && !bodySearch.error && <p role="status">{t("正在搜索…")}</p>}
      {directory.error && <div className="settings-archive-error" role="alert"><span>{directory.error}</span><button type="button" className="settings-action-button" disabled={directory.loading} aria-busy={directory.loading || undefined} onClick={() => void directory.retry()}>{t("重试")}</button></div>}
      {bodySearch.error && <div className="settings-archive-error" role="alert"><span>{bodySearch.error}</span><button type="button" className="settings-action-button" disabled={bodySearch.loading} aria-busy={bodySearch.loading || undefined} onClick={() => void bodySearch.retry()}>{t("重试")}</button></div>}
    </div>
    {(bodySearch.hasMore || directory.hasMore) && <div ref={searchEnd} className="settings-archive-sentinel" aria-hidden="true" />}
    {matching.length === 0 && !bodySearch.loading && !bodySearch.error && !directory.loading && !directory.error
      && !directory.hasMore && !bodySearch.hasMore && <div className="settings-card">
        <div className="settings-archive-empty">{archived.length || query.trim() ? t("未找到匹配的归档聊天") : t("暂无已归档的聊天")}</div>
      </div>}
    {active && menu && <ContextMenu position={{ x: menu.anchor.getBoundingClientRect().right - 220, y: menu.anchor.getBoundingClientRect().bottom + 6 }} anchor={menu.anchor} onClose={() => setMenu(null)} items={menuItems} />}
    {active && projectMenu && <ContextMenu position={{ x: projectMenu.getBoundingClientRect().right - 240, y: projectMenu.getBoundingClientRect().bottom + 6 }} anchor={projectMenu} onClose={() => setProjectMenu(null)} items={[
      { label: t("所有项目"), checked: project === null, onClick: () => setProject(null) },
      { label: "", separator: true },
      ...projects.map(root => ({ label: projectName(root), tooltip: root, icon: <Folder size={15} />, checked: project === root, onClick: () => setProject(root) })),
    ]} />}
  </div>;
};
