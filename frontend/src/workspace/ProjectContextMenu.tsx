import { useEffect, useState } from "react";
import { ContextMenu } from "../components/ContextMenu";
import { useAppStore } from "../stores";
import { useI18n } from "../i18n";
import { showConfirm, showPrompt } from "../overlays/DialogService";
import { setConversationArchived } from "../chat/archive-conversation";
import { commandResultSucceeded, sendClientCommandAwaitResult } from "../protocol/ws-outbox";
import { pushToast } from "../overlays/ToastContainer";
import { projectSourceFolders, saveProject } from "../lib/project-registry";
import type { ConversationMeta, SideChatThread } from "../stores/types";
import { useSidebarSections, type SidebarSection } from "../protocol/thread-metadata";
import { threadMenuIcon } from "../shell/sidebar-components";
import { MenuSourceIcon } from "../lib/menu-source-icons";
import { desktop, isDesktop } from "../desktop/runtime";
import { canUpdateThreadReadState, formatThreadReadStateError, setThreadReadState } from "../chat/thread-read-state";
import { isConversationRunning } from "../shell/session-status";
import { markSideChatRead, useSideChatMetaStore } from "../chat/open-side-chat";
import { workspacePathComparisonKey } from "../lib/workspace-path";
import { canonicalWorkspacePath } from "../lib/workspace-display";
import { hasNativeLocalThreadReadState, nativeLocalThreadUnread } from "../desktop/native-thread-read-state";

// Codex desktop 26.1212.21740, 409195.7621894dd0.js Yc7Y._ / Yc7Y.Y and
// 785732.4ce485c45f.js Ioto.m. The caller owns named-project and section membership.
function unreadTargets(projectKey: string, chats: readonly ConversationMeta[],
  sideChats: Record<string, SideChatThread>, unreadIds: Record<string, boolean>) {
  const parents = new Set<string>();
  const roots: ConversationMeta[] = [];
  const native = hasNativeLocalThreadReadState();
  for (const chat of chats) {
    if (chat.archived || chat.pinned || chat.attachedToThreadId || chat.conversationType === "side_chat"
      || chat.projectId != null && workspacePathComparisonKey(canonicalWorkspacePath(chat.projectId)) !== projectKey) continue;
    parents.add(chat.id);
    // Later directory pages contain backend receipts even in a native window.
    if ((native ? nativeLocalThreadUnread(chat.id) : chat.hasUnreadTurn) && canUpdateThreadReadState(chat)) roots.push(chat);
  }
  const sides = Object.keys(unreadIds).filter(id => {
    const parent = sideChats[id]?.parentConversationId;
    return unreadIds[id] && parent && parents.has(parent);
  });
  return { roots, sides, any: roots.length + sides.length > 0 };
}

export function ProjectContextMenu({ path, chats, loadAllChats, position, anchor, onClose, onEdit }: {
  path: string;
  chats: readonly ConversationMeta[];
  loadAllChats?: () => Promise<ConversationMeta[]>;
  position: { x: number; y: number };
  anchor?: HTMLElement;
  onClose: () => void;
  onEdit?: () => void;
}) {
  const { t, locale } = useI18n();
  const pick = (zh: string, en: string) => (locale === "en-US" ? en : zh);
  const state = useAppStore.getState();
  const { sections, mutate } = useSidebarSections();
  const currentSection = sections.find(section => section.item_keys.some(key => key.startsWith("project:")
    && key.slice(8).replace(/\\/g, "/").toLowerCase() === path.replace(/\\/g, "/").toLowerCase()));
  const move = async (sectionId: string | null) => {
    try { await mutate("/sections/move", { kind: "project", id: path, section_id: sectionId }); }
    catch (error) { pushToast(String(error), "error"); }
  };
  const createSection = async () => {
    const name = await showPrompt({ title: t("新建分组"), message: t("按你的方式组织聊天和项目"), placeholder: t("分组名称"), allowEmpty: true, confirmLabel: t("创建分组") });
    if (name === null) return;
    try { const result = await mutate<{ section: SidebarSection }>("/sections", { name: name.trim() || t("新建分组"),
      ...(currentSection ? { after_section_id: currentSection.id } : {}) }); await move(result.section.id); }
    catch (error) { pushToast(String(error), "error"); }
  };
  const project = state.recentWorkspaces.find(item => item.path === path)!;
  const sourceFolders = projectSourceFolders(project);
  const projectKey = workspacePathComparisonKey(canonicalWorkspacePath(path));
  const cursor = useAppStore(store => store.conversationDirectory?.projectCursors[projectKey]);
  const sideChats = useAppStore(store => store.sideChats);
  const unreadIds = useSideChatMetaStore(store => store.unreadIds);
  const hasLoadedTargets = unreadTargets(projectKey, chats, sideChats, unreadIds).any;
  // A cursor alone does not imply unread chats. Only check the remaining pages
  // when the loaded group cannot already establish that the action is available.
  const [remaining, setRemaining] = useState<{ key: string; cursor: string; items: ConversationMeta[] }>();
  useEffect(() => {
    if (!cursor || !loadAllChats || hasLoadedTargets) return;
    let current = true;
    void loadAllChats().then(items => {
      if (current) setRemaining({ key: projectKey, cursor, items });
    }).catch(() => { /* No verified unread target. Opening the menu again retries. */ });
    return () => { current = false; };
  }, [cursor, projectKey, loadAllChats, hasLoadedTargets]);
  const loaded = remaining?.key === projectKey && remaining.cursor === cursor ? remaining.items : undefined;
  const hasTargets = hasLoadedTargets || Boolean(loaded && unreadTargets(projectKey, loaded, sideChats, unreadIds).any);
  const markRead = async () => {
    const inventory = state.conversationInventoryInstanceId;
    let identityChanged = false;
    const unsubscribe = desktop()?.accessInputs?.onEvent(event => {
      if (event.type === "identity") identityChanged = true;
    });
    const assertOwner = () => {
      if (identityChanged || inventory !== useAppStore.getState().conversationInventoryInstanceId) {
        throw new Error(t("已读状态已变更，请先查看最新结果后再重试。"));
      }
    };
    try {
      const all = cursor && loadAllChats ? loaded ?? await loadAllChats() : chats;
      assertOwner();
      const { roots, sides } = unreadTargets(projectKey, all, useAppStore.getState().sideChats,
        useSideChatMetaStore.getState().unreadIds);
      for (const id of sides) markSideChatRead(id);
      const errors = new Set<string>();
      for (let i = 0; i < roots.length; i += 8) {
        assertOwner();
        const results = await Promise.allSettled(roots.slice(i, i + 8).map(async chat => {
          const result = await setThreadReadState(chat.id, false, chat.readState?.revision);
          if (!commandResultSucceeded(result)) throw new Error(formatThreadReadStateError(result, t));
        }));
        for (const result of results) if (result.status === "rejected") {
          errors.add(result.reason instanceof Error ? result.reason.message : String(result.reason));
        }
      }
      if (errors.size) pushToast([...errors].join("\n"), "error");
    } catch (reason) {
      pushToast(reason instanceof Error ? reason.message : String(reason), "error");
    } finally { unsubscribe?.(); }
  };
  const remove = async () => {
    if (!await showConfirm({ title: t("移除项目"), message: t("从项目列表移除“{name}”？文件和聊天记录会保留。", { name: project.name }), confirmLabel: t("移除") })) return;
    try {
      const result = await sendClientCommandAwaitResult({ type: "workspace.recent.remove", path }, "workspace.recent.remove");
      if (!commandResultSucceeded(result)) throw new Error(result.message);
    } catch (reason) { pushToast(String(reason), "error"); }
  };
  const archive = async () => {
    let targetChats: ConversationMeta[];
    try {
      targetChats = loadAllChats ? await loadAllChats() : [...chats];
    } catch (reason) {
      pushToast(reason instanceof Error ? reason.message : String(reason), "error");
      return;
    }
    const targetIds = targetChats.map(chat => chat.id);
    if (targetIds.length === 0) return;
    const hasRunningTargets = () => {
      const live = useAppStore.getState();
      const activePromptIds = new Set<string>();
      for (const prompt of [live.pendingAskUser, ...live.askUserQueue, live.pendingDiffReview, ...live.diffReviewQueue, live.pendingApproval, ...live.approvalQueue]) {
        const id = prompt?.conversationId?.trim();
        if (id) activePromptIds.add(id);
      }
      for (const item of live.runtimeSession?.pending_approvals ?? []) {
        const id = String(item?.conversation_id || "").trim();
        if (id) activePromptIds.add(id);
      }
      return targetIds.some(id => activePromptIds.has(id) || isConversationRunning({
        conversationId: id,
        activeConversationId: live.conversationId,
        activeIsStreaming: live.isStreaming,
        conversationStreaming: live.conversationStreaming,
      }));
    };
    const confirmOptionsFor = (runningNow: boolean) => (runningNow
      ? {
          title: t("停止并归档 {count} 个聊天？", { count: targetIds.length }),
          message: t("归档会停止所有正在进行的工作。你可以稍后在设置中恢复已归档的聊天。"),
          confirmLabel: t("停止并归档"),
          danger: true,
        }
      : {
          title: t("归档聊天"),
          message: t("归档“{name}”中的所有聊天？", { name: project.name }),
          confirmLabel: t("归档"),
        });
    let confirmedRunning = hasRunningTargets();
    while (true) {
      const confirmed = await showConfirm({
        ...confirmOptionsFor(confirmedRunning),
        subscribe: listener => useAppStore.subscribe(listener),
        resolveOptions: () => {
          if (hasRunningTargets()) confirmedRunning = true;
          return confirmOptionsFor(confirmedRunning);
        },
      });
      if (!confirmed) return;
      if (!confirmedRunning && hasRunningTargets()) {
        confirmedRunning = true;
        continue;
      }
      break;
    }
    try {
      let failed = 0;
      for (const chat of targetChats) {
        const result = await setConversationArchived(chat.id, true);
        if (!commandResultSucceeded(result)) failed += 1;
      }
      if (failed > 0) {
        pushToast(
          pick(`已归档 ${targetChats.length - failed} 个聊天；${failed} 个无法归档`, `Archived ${targetChats.length - failed} chats; ${failed} failed`),
          "warning",
        );
      }
    } catch (reason) { pushToast(String(reason), "error"); }
  };
  // ChatGPT 26.1218.51550, 946952.edf0b1fbea.js (@818781 & @790040) and
  // 509236.9d5822ab29.js vvS9 (@14278301).
  const platform = desktop()?.platformInfo?.platform;
  const revealLabel = t(platform === "darwin" ? "在 Finder 中显示"
    : platform === "linux" ? "在文件管理器中打开" : "在资源管理器中打开");
  return <ContextMenu className="mc-project-menu" ariaLabel={pick("项目操作", "Project actions")} align="start" style={{ minWidth: "min(160px, calc(100vw - 16px))" }} position={position} anchor={anchor} onClose={onClose} items={[
    { id: project.pinned !== false ? "unpin-project" : "pin-project", label: t(project.pinned !== false ? "取消固定" : "固定"), icon: threadMenuIcon(project.pinned !== false ? "unpin" : "pin"), shortcut: "P",
      onClick: () => { void saveProject({ path, pinned: project.pinned === false }).catch(reason => pushToast(String(reason), "error")); } },
    { id: "edit-project", label: t("编辑"), icon: <MenuSourceIcon kind="settings" />, shortcut: "E", onClick: onEdit || (() => useAppStore.setState({ projectEditTarget: path })) },
    { id: "project-actions-separator", label: "", separator: true },
    { id: "move-to-section", label: t("分组"), icon: threadMenuIcon("section"), submenu: [
      ...sections.map(section => ({ label: section.name, checked: section.id === currentSection?.id,
        checkType: "checkbox" as const, onClick: () => { void move(section.id === currentSection?.id ? null : section.id); } })),
      ...(sections.length ? [{ label: "", separator: true }] : []),
      { label: t("新建分组…"), icon: threadMenuIcon("project-target"), onClick: () => { void createSection(); } },
    ] },
    ...(isDesktop() && sourceFolders.length === 1 ? [{ id: "reveal-project-folder", label: revealLabel, icon: threadMenuIcon("project-folder"), shortcut: "O",
      onClick: () => { void desktop()!.openPreferredPath(sourceFolders[0], undefined, { targetId: "fileManager", workspaceRoot: sourceFolders[0] }).catch(reason => pushToast(String(reason), "error")); } }] : []),
    { id: "project-chat-actions-separator", label: "", separator: true },
    ...(hasTargets ? [{ id: "mark-project-threads-read", label: t("全部标记为已读"), icon: threadMenuIcon("mark-read-all"), onClick: () => { void markRead(); } }] : []),
    { id: "archive-project-threads", label: t("归档聊天"), icon: threadMenuIcon("archive"), shortcut: "A", disabled: chats.length === 0, onClick: () => { void archive(); } },
    { id: "project-remove-separator", label: "", separator: true },
    { id: "remove-project", label: t("移除项目"), icon: threadMenuIcon("project-remove"), onClick: () => { void remove(); } },
  ]} />;
}
