import { ContextMenu } from "../components/ContextMenu";
import { useAppStore } from "../stores";
import { useI18n } from "../i18n";
import { showConfirm, showPrompt } from "../overlays/DialogService";
import { setConversationArchived } from "../chat/archiveConversation";
import { commandResultSucceeded, sendClientCommandAwaitResult } from "../protocol/ws-outbox";
import { pushToast } from "../overlays/ToastContainer";
import { projectSourceFolders, saveProject } from "../lib/project-registry";
import type { ConversationMeta } from "../stores/types";
import { useSidebarSections, type SidebarSection } from "../protocol/thread-metadata";
import { threadMenuIcon } from "../shell/sidebarComponents";
import { MenuSourceIcon } from "../lib/menu-source-icons";
import { desktop, isDesktop } from "../desktop/runtime";
import { canUpdateThreadReadState, formatThreadReadStateError, setThreadReadState } from "../chat/threadReadState";
import { isConversationRunning } from "../shell/sessionStatus";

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
  const unreadChats = chats.filter(chat => chat.hasUnreadTurn && canUpdateThreadReadState(chat));
  const markRead = async () => {
    try {
      await Promise.all(unreadChats.map(async chat => {
        const result = await setThreadReadState(chat.id, false, chat.readState?.revision);
        if (!commandResultSucceeded(result)) throw new Error(formatThreadReadStateError(result, t));
      }));
    } catch (reason) { pushToast(String(reason), "error"); }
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
  return <ContextMenu className="mc-project-menu" align="start" style={{ minWidth: "min(160px, calc(100vw - 16px))" }} position={position} anchor={anchor} onClose={onClose} items={[
    { label: t(project.pinned !== false ? "取消固定" : "固定"), icon: threadMenuIcon(project.pinned !== false ? "unpin" : "pin"),
      onClick: () => { void saveProject({ path, pinned: project.pinned === false }).catch(reason => pushToast(String(reason), "error")); } },
    { label: t("编辑"), icon: <MenuSourceIcon kind="settings" />, onClick: onEdit || (() => useAppStore.setState({ projectEditTarget: path })) },
    { label: "", separator: true },
    { label: t("分组"), icon: threadMenuIcon("section"), submenu: [
      ...sections.map(section => ({ label: section.name, checked: section.id === currentSection?.id,
        checkType: "checkbox" as const, onClick: () => { void move(section.id === currentSection?.id ? null : section.id); } })),
      ...(sections.length ? [{ label: "", separator: true }] : []),
      { label: t("新建分组…"), icon: threadMenuIcon("project-target"), onClick: () => { void createSection(); } },
    ] },
    ...(isDesktop() && sourceFolders.length === 1 ? [{ label: t("在资源管理器中打开"), icon: threadMenuIcon("project-folder"),
      onClick: () => { void desktop()!.openPreferredPath(sourceFolders[0], undefined, { targetId: "fileManager", workspaceRoot: sourceFolders[0] }).catch(reason => pushToast(String(reason), "error")); } }] : []),
    { label: "", separator: true },
    ...(unreadChats.length ? [{ label: t("全部标记为已读"), icon: threadMenuIcon("mark-read-all"), onClick: () => { void markRead(); } }] : []),
    { label: t("归档聊天"), icon: threadMenuIcon("archive"), disabled: chats.length === 0, onClick: () => { void archive(); } },
    { label: "", separator: true },
    { label: t("移除项目"), icon: threadMenuIcon("project-remove"), onClick: () => { void remove(); } },
  ]} />;
}
