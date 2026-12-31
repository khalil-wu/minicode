import { createContext, useCallback, useContext, useLayoutEffect, useMemo, useRef, type ReactNode } from "react";
import { useI18n } from "../i18n";
import { useAppStore } from "../stores";
import type { ConversationMeta } from "../stores/types";
import { getWebSocket } from "../hooks/useWebSocket";
import { archiveScope } from "../lib/archive-confirmation";
import { projectOwnsWorkspace } from "../lib/project-registry";
import { canonicalWorkspacePath, workspaceDisplayName } from "../lib/workspace-display";
import { projectSectionPlacement, restoreProjectPlacement } from "../lib/project-pin";
import { showConfirm } from "../overlays/DialogService";
import { pushToast } from "../overlays/ToastContainer";
import { dispatchQueuedMessageHistory, recordAppUndo } from "../composer/queued-message-undo";
import { currentSettingsHost } from "../protocol/settings-host";
import { useSidebarSections, type SidebarSection } from "../protocol/thread-metadata";
import type { ClientCommand, CommandResultEvent } from "../protocol/events";
import * as wsOutbox from "../protocol/ws-outbox";
import { showSidebarRenameDialog } from "./SidebarRenameDialog";
import type { SelectedChatMenu } from "./ConversationMenu";
import { conversationWorkspacePath, groupByWorkspace, workspaceGroupIdentity } from "./thread-workspace-groups";

// The menu invocation owns its reply even after the reader changes chats.
export const runMenuCommand = async (command: ClientCommand): Promise<CommandResultEvent | undefined> => {
  try {
    const result = await wsOutbox.sendClientCommandAwaitResult(command, command.type, {
      silent: true, timeoutMs: command.type.startsWith("conversation.worktree.") ? wsOutbox.LONG_COMMAND_RESULT_TIMEOUT_MS : undefined,
    });
    if (!wsOutbox.commandResultSucceeded(result)) {
      pushToast(result.message, "error", 6000);
      return;
    }
    return result;
  } catch (error) {
    pushToast(error instanceof Error ? error.message : String(error), "error", 6000);
  }
};

function captureSelectedChats(ids: string[]) {
  const { conversations, conversationId, workingDirectory } = useAppStore.getState();
  const scope = archiveScope();
  const members = new Set(ids);
  const byId = new Map(conversations.filter(chat => members.has(chat.id)).map(chat => [chat.id, chat]));
  const threads = ids.flatMap(id => byId.get(id) ?? []);
  if (threads.length !== ids.length || !conversationId || !ids.includes(conversationId)) return;
  const ownsThread = (id: string, live: ConversationMeta | undefined) => {
    const initial = byId.get(id);
    return !!initial && !!live && !live.ephemeral && live.conversationType !== "side_chat" && !live.attachedToThreadId
      && initial.workspaceRoot === live.workspaceRoot && initial.projectId === live.projectId
      && initial.worktreePath === live.worktreePath && initial.executionCwd === live.executionCwd
      && initial.environment === live.environment;
  };
  let latest = conversations;
  let valid = threads.every(thread => ownsThread(thread.id, thread) && !thread.archived);
  const ownsContext = () => {
    const state = useAppStore.getState();
    return scope === archiveScope() && state.conversationId === conversationId && !state.pendingConversationSwitchId
      && !state.pendingConversationCreateId && state.workingDirectory === workingDirectory;
  };
  const isCurrent = () => {
    const state = useAppStore.getState();
    if (!ownsContext()) valid = false;
    if (valid && latest !== state.conversations) {
      latest = state.conversations;
      const current = latest.filter(chat => members.has(chat.id));
      valid = current.length === ids.length && current.every(thread => ownsThread(thread.id, thread) && !thread.archived);
    }
    return valid;
  };
  if (isCurrent()) return { threads, ids, isCurrent, ownsThread, ownsContext };
}

type Captured = NonNullable<ReturnType<typeof captureSelectedChats>>;
type Organization = Pick<SelectedChatMenu, "sectionOptions" | "currentSection" | "canRemoveFromSection" |
  "onSectionChange" | "onNewSection" | "projectOptions" | "canRemoveProject" | "onProjectChange">;

// 49173, 509236.Z14h. The sidebar and regular chat title operate on the
// same placement snapshot, even when the compact sidebar is unmounted.
function useOrganizationController() {
  const { t: tr, locale, formatMessage } = useI18n();
  const recentWorkspaces = useAppStore(state => state.recentWorkspaces);
  const isConnected = useAppStore(state => state.isConnected);
  const { sections: rawSections, mutate: mutateSections } = useSidebarSections();
  const sections = useMemo<SidebarSection[]>(
    () => (Array.isArray(rawSections) ? rawSections : [])
      .filter((section): section is SidebarSection => Boolean(section && typeof section === "object"))
      .map(section => (Array.isArray(section.item_keys) ? section : { ...section, item_keys: [] })),
    [rawSections],
  );
  const sectionByThread = useMemo(() => new Map(sections.flatMap(section => (Array.isArray(section.item_keys) ? section.item_keys : []).filter(key => key.startsWith("thread:")).map(key => [key.slice(7), section.id] as const))), [sections]);
  const sectionAction = useCallback(async (path: string, body?: unknown, method?: string) => {
    try { return await mutateSections(path, body, method); }
    catch (error) { pushToast(String(error), "error"); return undefined; }
  }, [mutateSections]);
  const undoActionToast = useCallback((id: string) => ({
    id,
    label: locale === "en-US" ? "Undo" : "撤销",
    onClick: () => { dispatchQueuedMessageHistory("undo"); },
  }), [locale]);
  const currentSections = useRef(sectionByThread);
  useLayoutEffect(() => { currentSections.current = sectionByThread; }, [sectionByThread]);
  const assertSectionOwner = useCallback((sessionId: string) => {
    if (getWebSocket()?.sessionId !== sessionId) throw new Error(tr("后端连接尚未就绪，恢复连接后将重新读取。"));
  }, [tr]);
  // Each move prepends. Undo replays the successful writes backwards, so an
  // anchor already moved by an earlier write is not available at restore time.
  const previousPlacements = useCallback((ids: string[]) => {
    if (!ids.length) return [];
    const { pinnedConversationIds, conversations } = useAppStore.getState();
    const pinned = new Set(conversations.filter(c => c.pinned).map(c => c.id));
    const pinnedKeys = pinnedConversationIds.map(id => `thread:${id}`);
    const moved = new Set<string>();
    return ids.map(id => {
      const sectionId = sectionByThread.get(id) ?? (pinned.has(id) ? "pinned" : null);
      const keys = sectionId === "pinned" ? pinnedKeys : sections.find(section => section.id === sectionId)?.item_keys;
      const key = `thread:${id}`;
      const index = keys?.indexOf(key) ?? -1;
      const next = index < 0 ? undefined : keys?.slice(index + 1).find(item => !moved.has(item));
      moved.add(key);
      return { kind: "thread", id, section_id: sectionId, ...(next ? { before_item_key: next } : sectionId ? { append: true } : {}) };
    });
  }, [sectionByThread, sections]);
  const editSection = useCallback(async ({ section, threadIds = [], projectPath, beforeSectionId, isCurrent }: {
    section?: SidebarSection; threadIds?: string[]; projectPath?: string; beforeSectionId?: string; isCurrent?: () => boolean;
  } = {}) => {
    const rowSessionId = getWebSocket()?.sessionId;
    if (!rowSessionId || (isCurrent && !isCurrent())) return;
    await showSidebarRenameDialog({
      initialValue: section?.name ?? "", trimOnSave: true, requireNonEmpty: Boolean(section),
      messages: {
        title: { id: section ? "sidebarElectron.customSections.editTitle" : "sidebarElectron.customSections.createTitle" },
        subtitle: { id: "sidebarElectron.customSections.dialogSubtitle" },
        placeholder: { id: "sidebarElectron.customSections.namePlaceholder" },
        ariaLabel: { id: "sidebarElectron.customSections.nameAriaLabel" },
        submit: { id: section ? "sidebarElectron.customSections.save" : "sidebarElectron.customSections.create" },
      },
      onSave: async name => {
        if (getWebSocket()?.sessionId !== rowSessionId || (isCurrent && !isCurrent())) return Boolean(section);
        const resolvedName = name || formatMessage({ id: "sidebarElectron.customSections.defaultName" });
        if (section?.name === resolvedName) return true;
        const previous = previousPlacements(threadIds);
        const parent = threadIds.length ? sectionByThread.get(threadIds[0]) : undefined;
        // 509236.gmqe.A places the new section after its source and moves the
        // whole selection in one write. Restore project membership before deletion.
        const project = projectPath ? useAppStore.getState().recentWorkspaces.find(item => item.path === projectPath) : undefined;
        if (projectPath && !project) return false;
        const placement = project && projectSectionPlacement(project.path, sections);
        const previousSectionId = placement?.section.id ?? (parent && threadIds.every(id => sectionByThread.get(id) === parent) ? parent : null);
        const keys = project ? [`project:${project.path}`] : threadIds.map(id => `thread:${id}`);
        // pJ → CjgN.Cq → jFzS.Jn places a new section before the invoking heading.
        const createPath = beforeSectionId ? `/sections?before_section_id=${encodeURIComponent(beforeSectionId)}` : "/sections";
        const body = {
          name: resolvedName,
          ...(!section && keys.length ? { item_keys: keys } : {}),
          ...(!section && previousSectionId ? { after_section_id: previousSectionId } : {}),
        };
        const result = await mutateSections<{ section: SidebarSection }>(section ? `/sections/${section.id}` : createPath,
          body, section ? "PATCH" : "POST");
        if (getWebSocket()?.sessionId !== rowSessionId) return true;
        if (section) {
          const previousName = section.name;
          if (previousName !== resolvedName) {
            recordAppUndo({
              ownerId: `section:rename:${section.id}`,
              expiresAfterMs: 60_000,
              switchToOwnerOnRestore: false,
              undoToast: formatMessage({ id: "appUndo.sidebarSectionUpdated" }),
              redoToast: null,
              undo: async () => { await mutateSections(`/sections/${section.id}`, { name: previousName }, "PATCH"); },
              redo: async () => { await mutateSections(`/sections/${section.id}`, { name: resolvedName }, "PATCH"); },
            });
          }
        } else if (result?.section?.id) {
          let currentSectionId = result.section.id;
          recordAppUndo({
            ownerId: `section:create:${currentSectionId}`,
            expiresAfterMs: 60_000,
            switchToOwnerOnRestore: false,
            undoToast: formatMessage({ id: "appUndo.sidebarSectionCreated" }),
            redoToast: null,
            undo: async () => {
              if (project) {
                assertSectionOwner(rowSessionId);
                const destination = placement ? restoreProjectPlacement(placement)
                  : { section_id: project.pinned === true ? "pinned" : null };
                await mutateSections("/sections/move", { kind: "project", id: project.path, ...destination });
              }
              for (const placement of [...previous].reverse()) {
                assertSectionOwner(rowSessionId);
                await mutateSections("/sections/move", placement);
              }
              assertSectionOwner(rowSessionId);
              await mutateSections(`/sections/${currentSectionId}`, undefined, "DELETE");
            },
            redo: async () => {
              assertSectionOwner(rowSessionId);
              const recreated = await mutateSections<{ section: SidebarSection }>(createPath, body, "POST");
              currentSectionId = recreated.section.id;
            },
          });
        }
        return true;
      },
    });
  }, [assertSectionOwner, formatMessage, mutateSections, previousPlacements, sectionByThread, sections]);

  const moveChatsToSection = useCallback(async (ids: string[], sectionId: string | null, isCurrent?: (id: string) => boolean) => {
    const sessionId = getWebSocket()?.sessionId;
    if (!sessionId) return;
    const isEn = locale === "en-US";
    // gmqe.R removes in selection order and adds in reverse to preserve visual order.
    const changes = ids.filter(id => (sectionByThread.get(id) ?? null) !== sectionId);
    for (const previous of previousPlacements(sectionId ? changes.reverse() : changes)) {
      const { id } = previous;
      if (getWebSocket()?.sessionId !== sessionId || (isCurrent && !isCurrent(id))) return;
      const move = { kind: "thread", id, section_id: sectionId };
      const result = await sectionAction("/sections/move", move);
      if (result === undefined || getWebSocket()?.sessionId !== sessionId) return;
      recordAppUndo({
        ownerId: `section:move:${id}`,
        expiresAfterMs: 60_000,
        switchToOwnerOnRestore: false,
        undoToast: isEn ? "Restored chat section" : "已恢复聊天分组",
        redoToast: isEn ? "Moved chat back to section" : "已重新移动聊天分组",
        undo: async () => {
          assertSectionOwner(sessionId);
          await mutateSections("/sections/move", previous);
        },
        redo: async () => {
          assertSectionOwner(sessionId);
          await mutateSections("/sections/move", move);
        },
      });
    }
  }, [assertSectionOwner, locale, mutateSections, previousPlacements, sectionAction, sectionByThread]);

  // Legacy chats have no explicit project id. Resolve their source-folder
  // membership once for every occurrence, including pinned and recent rows.
  const resolveProject = useCallback(<T extends ConversationMeta,>(conversation: T) => {
    if (conversation.projectId !== undefined && conversation.projectId !== null) return conversation;
    const rawRoot = conversation.workspaceRoot || conversation.worktreePath || "";
    const canonical = rawRoot ? canonicalWorkspacePath(rawRoot) : "";
    const project = recentWorkspaces.find(project => project.named && (
      projectOwnsWorkspace(project, rawRoot)
      || (canonical !== rawRoot && projectOwnsWorkspace(project, canonical))
    ));
    return project ? { ...conversation, projectId: project.path } : conversation;
  }, [recentWorkspaces]);
  const projectOptions = useMemo(() => {
    const groups = groupByWorkspace([], recentWorkspaces.map(workspace => workspace.path));
    return recentWorkspaces.map(workspace => ({ id: workspaceGroupIdentity(workspace.path),
      name: workspace.named ? workspace.name : groups.get(workspaceGroupIdentity(workspace.path))!.label }));
  }, [recentWorkspaces]);
  const projectNameById = useMemo(
    () => new Map(projectOptions.map((item) => [item.id, item.name])),
    [projectOptions],
  );

  const moveToProject = useCallback(async (threads: ConversationMeta[], projectId: string,
    selected?: Captured) => {
    // d8d7.i checks all missing sources before moving anything. Assignment in
    // MiniCode only changes membership. It never grants access to a folder.
    const target = projectId ? recentWorkspaces.find(project => workspaceGroupIdentity(project.path) === projectId) : undefined;
    if (projectId && !target) return;
    const projectSources = (projects: typeof recentWorkspaces) => JSON.stringify(projects.map(project => [
      project.path, project.name, project.named, project.sourceFolders, project.managedWorkspaceRoot,
    ]));
    const sources = projectSources(recentWorkspaces);
    const sameProjects = () => {
      const live = useAppStore.getState().recentWorkspaces;
      return live === recentWorkspaces || projectSources(live) === sources;
    };
    const current = () => (!selected || selected.isCurrent()) && sameProjects();
    if (!threads.length || !current()) return;
    const missing = target ? threads.filter(chat => !chat.workspaceRoot || !projectOwnsWorkspace(target, chat.workspaceRoot)) : [];
    if (missing.length) {
      const isEn = locale === "en-US";
      const targetLabel = target?.name || workspaceDisplayName(projectId) || projectId;
      const folderCount = target?.sourceFolders?.length || 1;
      const title = threads.map(chat => chat.title || chat.id).join(isEn ? ", " : "、");
      const sourceLabel = [...new Set(threads.map(chat => chat.workspaceRoot ? workspaceDisplayName(chat.workspaceRoot)
        : (isEn ? "No project" : "未关联项目")))].join(isEn ? ", " : "、");
      const prompt = {
        title: isEn ? "Move conversation to project?" : "将对话移至项目？",
        message: isEn
          ? `Move "${title}" from "${sourceLabel}" to project "${targetLabel}"? (${projectId}, ${folderCount} source folder(s))`
          : `确认将「${title}」从「${sourceLabel}」移至项目「${targetLabel}」？（${projectId}，共 ${folderCount} 个来源文件夹）`,
        confirmLabel: isEn ? "Move to project" : "移至项目",
        cancelLabel: tr("取消"),
      };
      const confirmed = await showConfirm({ ...prompt, subscribe: useAppStore.subscribe, resolveOptions: () => current() ? prompt : null });
      if (!confirmed || !current()) return;
    }
    // The repository prepends each destination item. Removal keeps list order.
    for (const { id } of projectId ? [...threads].reverse() : threads) {
      // Earlier receipts can already have changed the assigned rows. Only
      // validate the owner and the original item still awaiting its write.
      const live = useAppStore.getState().conversations.find(chat => chat.id === id);
      if (!live || live.archived || !sameProjects() || (selected && (!selected.ownsContext() || !selected.ownsThread(id, live)))) return;
      if (!await runMenuCommand({ type: "conversation.project.set", conversation_id: id, project_id: projectId })) return;
    }
  }, [locale, recentWorkspaces, tr]);

  const captureOrganization = useCallback((ids: string[]) => {
    const selected = captureSelectedChats(ids);
    if (!selected) return;
    const { threads, isCurrent } = selected;
    const local = currentSettingsHost().kind === "local" && threads.every(chat => (chat.environment ?? "local") === "local");
    const memberships = new Map(threads.map(chat => {
      const path = conversationWorkspacePath(resolveProject(chat));
      return [chat.id, path ? workspaceGroupIdentity(path) : ""];
    }));
    const membership = (chat: ConversationMeta) => memberships.get(chat.id) ?? "";
    const targets = local ? projectOptions.filter(project => threads.some(chat => membership(chat) !== project.id)) : [];
    const canRemoveProject = local && threads.every(chat => projectNameById.has(membership(chat)));
    const canMoveSection = isConnected && !!getWebSocket()?.sessionId;
    const firstSection = sectionByThread.get(ids[0]);
    const sameSection = (id: string) => sectionByThread.get(id) === currentSections.current.get(id);
    const canMove = (id: string) => isCurrent() && sameSection(id) && useAppStore.getState().isConnected;
    const actions: Organization = {
      sectionOptions: sections,
      currentSection: ids.every(id => sectionByThread.get(id) === firstSection) ? firstSection : undefined,
      canRemoveFromSection: ids.some(id => sectionByThread.has(id)),
      onSectionChange: canMoveSection ? sectionId => {
        if (ids.every(canMove)) void moveChatsToSection(ids, sectionId, canMove);
      } : undefined,
      onNewSection: canMoveSection ? () => { void editSection({ threadIds: ids, isCurrent: () => ids.every(canMove) }); } : undefined,
      projectOptions: targets, canRemoveProject,
      onProjectChange: local ? projectId => {
        if (projectId ? !targets.some(option => option.id === projectId) : !canRemoveProject) return;
        void moveToProject(threads.filter(chat => membership(chat) !== projectId), projectId, selected);
      } : undefined,
    };
    return { selected, local, actions, currentProject: membership(threads[0]) };
  }, [editSection, isConnected, moveChatsToSection, moveToProject, resolveProject, projectNameById, projectOptions,
    sectionByThread, sections]);

  return useMemo(() => ({
    mutateSections, sections, sectionByThread, sectionAction, undoActionToast, assertSectionOwner, editSection,
    moveChatsToSection, resolveProject, projectOptions, projectNameById, moveToProject, captureOrganization,
  }), [mutateSections, sections, sectionByThread, sectionAction, undoActionToast, assertSectionOwner, editSection,
    moveChatsToSection, resolveProject, projectOptions, projectNameById, moveToProject, captureOrganization]);
}

const ThreadOrganizationContext = createContext<ReturnType<typeof useOrganizationController> | null>(null);
export const useThreadOrganization = () => useContext(ThreadOrganizationContext);

export function ThreadOrganizationProvider({ children }: { children: ReactNode }) {
  const value = useOrganizationController();
  return <ThreadOrganizationContext.Provider value={value}>{children}</ThreadOrganizationContext.Provider>;
}
