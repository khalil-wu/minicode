import { useI18n } from "../i18n";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Archive, ChevronDown, Folder, ListFilter, MoreHorizontal, Search, Trash2 } from "../lib/icons";
import { useAppStore } from "../stores";
import type { ConversationMeta } from "../stores/types";
import { ContextMenu, type ContextMenuItem } from "../components/ContextMenu";
import { commandResultSucceeded, sendConversationDeleteCommand } from "../protocol/ws-outbox";
import { setConversationArchived } from "../chat/archiveConversation";
import { closeArchivedConversationPreview, openArchivedConversationPreview, useArchivedPreviewStore } from "../chat/archivedPreviewStore";
import { canonicalWorkspacePath, workspaceDisplayName } from "../lib/workspace-display";
import { pushToast } from "./ToastContainer";
import { showConfirm } from "./DialogService";
import { useConversationSearch } from "../hooks/useConversationSearch";
import { capabilityFeatureEnabled } from "../protocol/capabilities";
import { searchResultConversation } from "../protocol/conversation-search";
import { useConversationDirectory } from "../hooks/useConversationDirectory";
import { fetchConversationDirectory } from "../protocol/conversation-directory";
import { toConversationMeta } from "../chat/sessionEvents";
import { getWebSocket } from "../hooks/useWebSocket";
import { currentSettingsHost } from "../protocol/settings-host";
import { useSettingsHost } from "../hooks/useSettingsHost";
import { RemoteHostMismatchCard } from "./settingsShared";
import "./ArchivedTab.css";

type ArchiveMenu = { anchor: HTMLButtonElement; kind: "filter" | "project" | "group"; project?: string };
const EMPTY_CONVERSATIONS: never[] = [];

export const ArchivedTab = ({ toolbarHost, active = true }: { toolbarHost?: HTMLElement | null; active?: boolean }) => {
  const { t, locale } = useI18n();
  const { hostId, selectedHost, selectHost } = useSettingsHost(active);
  const windowHost = currentSettingsHost();
  const hostMismatch = hostId !== windowHost.id;
  const effectiveActive = active && !hostMismatch;
  const conversations = useAppStore(state => effectiveActive ? state.conversations : EMPTY_CONVERSATIONS);
  const workspaces = useAppStore(state => state.recentWorkspaces);
  const runtimeCapabilities = useAppStore(state => state.runtimeCapabilities);
  const pagedDirectory = useAppStore(state => state.conversationDirectory !== null);
  const archived = conversations.filter(conversation => conversation.archived && conversation.conversationType !== "side_chat" && !conversation.attachedToThreadId);
  const [restoringIds, setRestoringIds] = useState<Record<string, boolean>>({});
  const [deletingIds, setDeletingIds] = useState<Record<string, boolean>>({});
  const [preparingDelete, setPreparingDelete] = useState(false);
  const activeRef = useRef(active);
  activeRef.current = active;
  const deleteEpochRef = useRef(0);
  const deleteAbortRef = useRef<AbortController | null>(null);
  const [query, setQuery] = useState("");
  const [project, setProject] = useState<string | null>(null);
  const [sort, setSort] = useState<"updated" | "created" | "alphabetical">("updated");
  const [type, setType] = useState<"all" | "local">("all");
  const [groupBy, setGroupBy] = useState<"project" | "none">("project");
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
  const contentMatches = bodySearch.results.filter(result => result.conversation.archived
    && result.conversation.conversation_type !== "side_chat"
    && !conversations.some(c => c.id === result.conversation.id && !c.archived));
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
      pushToast(t("已恢复任务：{v0}", { v0: conversation.title }), "success", undefined, { id: `unarchive-thread-${conversation.id}`, label: t("查看"), onClick: () => {
        useAppStore.getState().requestConversationSwitch(conversation.id);
        useAppStore.setState({ settingsOpen: false });
      } });
    } catch (reason) { pushToast(t("恢复任务失败：{v0}", { v0: reason instanceof Error ? reason.message : String(reason) }), "error"); }
    finally { setRestoringIds(current => { const next = { ...current }; delete next[conversation.id]; return next; }); }
  };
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
          all.push(...page.data.map(toConversationMeta).filter(c => c.archived && c.conversationType !== "side_chat" && !c.attachedToThreadId));
          cursor = page.next_cursor;
        } while (cursor);
        items = selectedProject === null ? all : all.filter(item => canonicalWorkspacePath(projectRoot(item)) === canonicalWorkspacePath(selectedProject));
      }
      if (isStale() || items.length === 0) return;
      const baseMessage = kind === "all"
        ? t("这会永久删除所有本地已归档聊天。")
        : kind === "project"
          ? t("这会永久删除此项目中的 {count} 个本地已归档聊天。", { count: items.length })
          : t("这会永久删除此已归档聊天。");
      const sideChatNote = locale === "en-US"
        ? " Any attached side chats will also be permanently deleted."
        : ` 同时会永久删除关联的${t("侧边聊天")}。`;
      const confirmed = await showConfirm({
        title: kind === "all" ? t("删除所有已归档聊天？") : kind === "project" ? t("删除项目内所有已归档聊天？") : t("删除已归档聊天？"),
        message: `${baseMessage}${sideChatNote}`,
        confirmLabel: t("删除"), danger: true,
      });
      if (!confirmed || isStale()) return;
      const latestConversations = new Map(useAppStore.getState().conversations.map(item => [item.id, item]));
      items = items.filter((item) => {
        const current = latestConversations.get(item.id);
        return current ? current.archived : true;
      });
      if (items.length === 0) return;
      confirmedIds = items.map(item => item.id);
      setDeletingIds(current => ({ ...current, ...Object.fromEntries(confirmedIds.map(id => [id, true])) }));
      let deletedCount = 0;
      for (const conversation of items) {
        if (isStale()) return;
        const deleted = await sendConversationDeleteCommand({
          type: "conversation.delete",
          conversation_id: conversation.id,
          cleanup_worktree: Boolean(conversation.gitIsolated),
          require_archived: true,
        });
        if (deleted) {
          deletedCount += 1;
          bodySearch.removeConversationIds([conversation.id]);
          if (useArchivedPreviewStore.getState().conversation?.id === conversation.id) {
            closeArchivedConversationPreview();
          }
        }
        if (!deleted || isStale()) {
          if (kind !== "single" && !isStale() && deletedCount > 0) {
            pushToast(
              locale === "en-US"
                ? `Deleted ${deletedCount} of ${items.length} archived chats.`
                : `已删除 ${deletedCount} / ${items.length} 个已归档聊天。`,
              "warning",
            );
          }
          return;
        }
      }
      if (kind !== "single" && !isStale() && deletedCount > 0) {
        pushToast(
          locale === "en-US"
            ? `Deleted ${deletedCount} archived ${deletedCount === 1 ? "chat" : "chats"}.`
            : `已删除 ${deletedCount} 个已归档聊天。`,
          "success",
        );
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
    : menu?.kind === "group"
      ? [
          { label: locale === "en-US" ? "Group by" : "分组方式", content: <span className="settings-archive-menu-heading">{locale === "en-US" ? "Group by" : "分组方式"}</span> },
          { label: locale === "en-US" ? "Project" : "按项目", checked: groupBy === "project", onClick: () => setGroupBy("project") },
          { label: locale === "en-US" ? "None" : "不分组", checked: groupBy === "none", onClick: () => setGroupBy("none") },
        ]
      : [
          { label: t("类型"), content: <span className="settings-archive-menu-heading">{t("类型")}</span> },
          { label: t("全部聊天"), checked: type === "all", onClick: () => setType("all") },
          { label: t("本地"), checked: type === "local", onClick: () => setType("local") },
          { label: "", separator: true },
          { label: t("排序方式"), content: <span className="settings-archive-menu-heading">{t("排序方式")}</span> },
          ...(["updated", "created", "alphabetical"] as const).map(value => ({ label: value === "updated" ? t("更新时间") : value === "created" ? t("创建时间") : t("按字母排序"), checked: sort === value, onClick: () => setSort(value) })),
        ];
  const flatUnordered = project === null && groupBy === "none";
  if (hostMismatch && selectedHost) {
    return (
      <RemoteHostMismatchCard
        selectedHost={selectedHost}
        windowHost={windowHost}
        locale={locale}
        sectionLabel={locale === "en-US" ? "archived threads" : "已归档聊天"}
        onSelectHost={selectHost}
      />
    );
  }
  return <section className="settings-archived-chats" aria-label={t("已归档聊天")}>
    {toolbarHost && active ? createPortal(deleteAll, toolbarHost) : <div className="settings-archive-delete-all">{deleteAll}</div>}
    <div className="settings-archive-toolbar">
      <label className="settings-search"><Search size={15} /><input aria-label={t("搜索已归档任务")} placeholder={t("搜索已归档聊天")} value={query} onChange={event => setQuery(event.target.value)} /></label>
      <button type="button" className="settings-action-button settings-archive-filter" aria-label={t("归档类型和排序")} aria-haspopup="menu" aria-expanded={menu?.kind === "filter"} onClick={event => setMenu({ kind: "filter", anchor: event.currentTarget })}><ListFilter size={15} /><span>{type === "local" ? t("本地") : t("全部聊天")}</span><ChevronDown size={14} /></button>
      {project === null && (
        <button type="button" className="settings-action-button settings-archive-filter" aria-label={locale === "en-US" ? "Group archived chats" : "归档分组方式"} aria-haspopup="menu" aria-expanded={menu?.kind === "group"} onClick={event => setMenu({ kind: "group", anchor: event.currentTarget })}><span>{groupBy === "project" ? (locale === "en-US" ? "Project" : "按项目") : (locale === "en-US" ? "None" : "不分组")}</span><ChevronDown size={14} /></button>
      )}
      <button type="button" className="settings-action-button settings-archive-filter" aria-label={t("归档项目")} aria-haspopup="menu" aria-expanded={projectMenu !== null} onClick={event => setProjectMenu(event.currentTarget)}><Folder size={15} /><span>{project === null ? t("所有项目") : projectName(project)}</span><ChevronDown size={14} /></button>
    </div>
    <div className="settings-archive-groups">{flatUnordered ? (
      matching.length > 0 && <section className="settings-group" aria-label={t("已归档聊天")}>
        <div className="settings-card settings-archive-project-chats">{matching.map(conversation => {
          const root = projectRoot(conversation);
          return <div className="settings-row" key={conversation.id}>
            <div className="settings-row-copy"><button type="button" className="settings-archive-open-button" aria-label={locale === "en-US" ? `Preview archived chat: ${conversation.title || t("未命名任务")}` : `预览已归档聊天：${conversation.title || t("未命名任务")}`} onClick={() => void openArchivedConversationPreview(conversation)}><span className="settings-row-title settings-archive-title">{conversation.title || t("未命名任务")}</span></button><time className="settings-row-description settings-archive-date" dateTime={conversation.updatedAt}>{t("{date}，{time}", { date: new Date(conversation.updatedAt).toLocaleDateString(locale, { year: "numeric", month: "short", day: "numeric" }), time: new Date(conversation.updatedAt).toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" }) })}{` • ${projectName(root)}`}</time></div>
            <div className="settings-row-control"><button type="button" className="settings-icon-button settings-archive-icon-action" aria-label={t("删除 {v0}", { v0: conversation.title || t("未命名任务") })} disabled={busy} onClick={() => void deleteConversations([conversation], "single")}><Trash2 size={16} /></button><button type="button" className="settings-action-button" aria-label={t("恢复 {v0}", { v0: conversation.title || t("未命名任务") })} disabled={busy} onClick={() => void restoreConversation(conversation)}>{restoringIds[conversation.id] ? t("恢复中…") : t("取消归档")}</button></div>
          </div>;
        })}</div>
      </section>
    ) : [...groups].map(([root, entries]) => <section className="settings-group" aria-label={projectName(root)} key={root}>
      {project === null && <div className="settings-group-title settings-archive-project-heading"><Folder size={16} aria-hidden="true" /><h3 title={root}>{projectName(root)}</h3><span>{t("{count} 个聊天", { count: entries.length })}</span><button type="button" className="settings-icon-button settings-archive-icon-action" aria-label={t("归档项目操作 {project}", { project: projectName(root) })} aria-haspopup="menu" aria-expanded={menu?.kind === "project" && menu.project === root} disabled={busy} onClick={event => setMenu({ kind: "project", project: root, anchor: event.currentTarget })}><MoreHorizontal size={16} /></button></div>}
      <div className="settings-card settings-archive-project-chats">{entries.map(conversation => <div className="settings-row" key={conversation.id}>
        <div className="settings-row-copy"><button type="button" className="settings-archive-open-button" aria-label={locale === "en-US" ? `Preview archived chat: ${conversation.title || t("未命名任务")}` : `预览已归档聊天：${conversation.title || t("未命名任务")}`} onClick={() => void openArchivedConversationPreview(conversation)}><span className="settings-row-title settings-archive-title">{conversation.title || t("未命名任务")}</span></button><time className="settings-row-description settings-archive-date" dateTime={conversation.updatedAt}>{t("{date}，{time}", { date: new Date(conversation.updatedAt).toLocaleDateString(locale, { year: "numeric", month: "short", day: "numeric" }), time: new Date(conversation.updatedAt).toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" }) })}{project !== null && root ? ` • ${projectName(root)}` : ""}</time></div>
        <div className="settings-row-control"><button type="button" className="settings-icon-button settings-archive-icon-action" aria-label={t("删除 {v0}", { v0: conversation.title || t("未命名任务") })} disabled={busy} onClick={() => void deleteConversations([conversation], "single")}><Trash2 size={16} /></button><button type="button" className="settings-action-button" aria-label={t("恢复 {v0}", { v0: conversation.title || t("未命名任务") })} disabled={busy} onClick={() => void restoreConversation(conversation)}>{restoringIds[conversation.id] ? t("恢复中…") : t("取消归档")}</button></div>
      </div>)}</div>
    </section>)}</div>
    <div className="settings-archive-search-status">
      {(bodySearch.loading || directory.loading) && !directory.error && !bodySearch.error && <p role="status">{t("正在搜索…")}</p>}
      {directory.error && <div className="settings-archive-error" role="alert"><span>{directory.error}</span><button type="button" className="settings-action-button" disabled={directory.loading} aria-busy={directory.loading || undefined} onClick={() => void directory.retry()}>{t("重试")}</button></div>}
      {bodySearch.error && <div className="settings-archive-error" role="alert"><span>{bodySearch.error}</span><button type="button" className="settings-action-button" disabled={bodySearch.loading} aria-busy={bodySearch.loading || undefined} onClick={() => void bodySearch.retry()}>{t("重试")}</button></div>}
    </div>
    {(bodySearch.hasMore || directory.hasMore) && <div ref={searchEnd} className="settings-archive-sentinel" aria-hidden="true" />}
    {matching.length === 0 && !bodySearch.loading && !bodySearch.error && !directory.loading && !directory.error && <div className="settings-archive-empty"><Archive aria-hidden="true" /><strong>{archived.length ? t("没有匹配的任务") : t("没有已归档聊天")}</strong><span>{archived.length ? t("试试其他标题或项目。") : t("从会话菜单归档的聊天会显示在这里。")}</span></div>}
    {active && menu && <ContextMenu position={{ x: menu.anchor.getBoundingClientRect().right - 220, y: menu.anchor.getBoundingClientRect().bottom + 6 }} anchor={menu.anchor} onClose={() => setMenu(null)} items={menuItems} />}
    {active && projectMenu && <ContextMenu position={{ x: projectMenu.getBoundingClientRect().right - 240, y: projectMenu.getBoundingClientRect().bottom + 6 }} anchor={projectMenu} onClose={() => setProjectMenu(null)} items={[
      { label: t("所有项目"), checked: project === null, onClick: () => setProject(null) },
      { label: "", separator: true },
      ...projects.map(root => ({ label: projectName(root), tooltip: root, icon: <Folder size={15} />, checked: project === root, onClick: () => setProject(root) })),
    ]} />}
  </section>;
};
