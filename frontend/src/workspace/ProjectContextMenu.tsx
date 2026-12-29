import { useEffect, useState } from "react";
import { ContextMenu } from "../components/ContextMenu";
import { useAppStore } from "../stores";
import { useI18n } from "../i18n";
import { showConfirm } from "../overlays/DialogService";
import { setConversationArchived } from "../chat/archive-conversation";
import { commandResultSucceeded, sendClientCommandAwaitResult } from "../protocol/ws-outbox";
import { pushToast } from "../overlays/ToastContainer";
import { projectSourceFolders, saveProject } from "../lib/project-registry";
import type { ConversationMeta, SideChatThread } from "../stores/types";
import type { SidebarSection } from "../protocol/thread-metadata";
import { SourceNavigationNewChat } from "../components/SourceNavigationButton";
import { DesktopContextMenu, type SidebarMenuItem } from "../shell/SidebarNativeMenu";
import { conversationMenuIcons as icons } from "../shell/ConversationMenuIcons";
import { MenuControlSourceIcon } from "../lib/menu-control-source-icons";
import { SearchFolderOpen } from "../overlays/CommandPaletteIcons";
import { X } from "../lib/icons";
import "../shell/SidebarSectionMenu.css";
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

export function ProjectContextMenu({ path, chats, loadAllChats, position, anchor, contextAnchor, openMethod, focusLast, sections = [], onSectionChange, onClose, onEdit, onNewSection, onNewChat }: {
  path: string;
  chats: readonly ConversationMeta[];
  loadAllChats?: () => Promise<ConversationMeta[]>;
  position: { x: number; y: number };
  anchor?: HTMLElement;
  contextAnchor?: HTMLElement;
  openMethod?: "pointer" | "keyboard";
  focusLast?: boolean;
  sections?: SidebarSection[];
  onSectionChange?: (id: string | null) => void;
  onNewSection?: () => void;
  onNewChat?: () => void;
  onClose: () => void;
  onEdit?: () => void;
}) {
  const { t, locale, formatMessage } = useI18n();
  const pick = (zh: string, en: string) => (locale === "en-US" ? en : zh);
  const state = useAppStore.getState();
  const projectKey = workspacePathComparisonKey(canonicalWorkspacePath(path));
  const currentSection = sections.find(section => section.item_keys.some(key => key.startsWith("project:")
    && workspacePathComparisonKey(canonicalWorkspacePath(key.slice(8))) === projectKey));
  const project = state.recentWorkspaces.find(item => item.path === path)!;
  const sourceFolders = projectSourceFolders(project);
  const cursor = useAppStore(store => store.conversationDirectory?.projectCursors[projectKey]);
  const sideChats = useAppStore(store => store.sideChats);
  const unreadIds = useSideChatMetaStore(store => store.unreadIds);
  const hasLoadedTargets = unreadTargets(projectKey, chats, sideChats, unreadIds).any;
  // A cursor alone does not imply unread chats. Only check the remaining pages
  // when the loaded group cannot already establish that the action is available.
  const [remaining, setRemaining] = useState<{ key: string; cursor: string; items: ConversationMeta[] }>();
  useEffect(() => {
    if (onNewChat || !cursor || !loadAllChats || hasLoadedTargets) return;
    let current = true;
    void loadAllChats().then(items => {
      if (current) setRemaining({ key: projectKey, cursor, items });
    }).catch(() => { /* No verified unread target. Opening the menu again retries. */ });
    return () => { current = false; };
  }, [onNewChat, cursor, projectKey, loadAllChats, hasLoadedTargets]);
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
  // ChatGPT 26.1218.102019 (49173), 946952.RSO8 and 285293 projectsIndex.
  // Only the sidebar has section actions, menu letters and the native secondary click.
  const index = onNewChat != null;
  const letter = (shortcut: string) => index ? {} : { shortcut, menuShortcut: shortcut };
  const ariaLabel = formatMessage({ id: "projectsIndex.projectActions" });
  const pinned = project.pinned === true;
  const items: SidebarMenuItem[] = [];
  if (onNewChat) items.push({
    id: "new-chat", label: formatMessage({ id: "projectActions.newChat" }),
    icon: <SourceNavigationNewChat size={16} />, onClick: onNewChat,
  });
  items.push(
    { id: pinned ? "unpin-project" : "pin-project",
      label: formatMessage({ id: pinned ? "chatgptProjectHome.unpinProject" : "chatgptProjectHome.pinProject" }),
      icon: pinned ? icons.unpin : icons.pin, ...letter("P"),
      onClick: () => { void saveProject({ path, pinned: !pinned }).catch(reason => pushToast(String(reason), "error")); } },
    { id: "edit-project", label: formatMessage({ id: index ? "projectsIndex.editProject" : "sidebarElectron.localProjectSettings" }),
      icon: <MenuControlSourceIcon icon="gear" />, ...letter("E"), onClick: onEdit || (() => useAppStore.setState({ projectEditTarget: path })) },
  );
  if (!index) {
    items.push(
      { id: "project-actions-separator", label: "", separator: true },
      { id: "move-to-custom-section", label: formatMessage({ id: "sidebarCustomSections.moveTo" }), icon: icons.section, submenu: [
        ...sections.map(section => ({
          id: `move-to-custom-section:${section.id}`, label: section.name, nativeIcon: icons.section, leadingCheckIcon: icons.checked,
          checked: section.id === currentSection?.id, checkType: "checkbox" as const, closeOnSelect: true,
          onClick: () => { onSectionChange?.(section.id === currentSection?.id ? null : section.id); },
        })),
        ...(currentSection ? [{ id: "remove-from-custom-section", icon: icons.removeSection,
          label: formatMessage({ id: "sidebarElectron.customSection.removeFromSection" }, { section: currentSection.name }),
          onClick: () => { onSectionChange?.(null); } }] : []),
        ...(sections.length ? [{ id: "custom-section-separator", label: "", separator: true }] : []),
        { id: "new-custom-section", label: formatMessage({ id: "sidebarCustomSections.newSection" }), icon: icons.newSection,
          onClick: onNewSection },
      ] },
    );
    if (isDesktop() && sourceFolders.length === 1) {
      const platform = desktop()?.platformInfo?.platform;
      items.push({
        id: "reveal-project-folder", ...letter("O"), icon: <SearchFolderOpen size={16} />,
        label: formatMessage({ id: platform === "darwin" ? "sidebarElectron.openWorkspaceRootInFinder"
          : platform === "linux" ? "sidebarElectron.openWorkspaceRootInFileManager" : "sidebarElectron.openWorkspaceRootInExplorer" }),
        onClick: () => { void desktop()!.openPreferredPath(sourceFolders[0], undefined, {
          targetId: "fileManager", workspaceRoot: sourceFolders[0],
        }).catch(reason => pushToast(String(reason), "error")); },
      });
    }
    items.push({ id: "project-chat-actions-separator", label: "", separator: true });
    if (hasTargets) items.push({ id: "mark-project-threads-read", label: formatMessage({ id: "chatgptProjectActions.markRead" }),
      icon: <MenuControlSourceIcon icon="menuCheckMedium" />, onClick: () => { void markRead(); } });
  }
  items.push({ id: "archive-project-threads", label: formatMessage({ id: index ? "projectsIndex.archiveProjectThreads" : "sidebarElectron.archiveProjectThreads" }),
    icon: icons.archive, ...letter("A"), disabled: chats.length === 0 && !cursor, onClick: () => { void archive(); } });
  if (!index) items.push({ id: "project-remove-separator", label: "", separator: true });
  items.push({ id: "remove-project", label: formatMessage({ id: index ? "projectsIndex.removeProject.menuItem.local" : "sidebarElectron.removeProject.menuItem.local" }),
    icon: index ? <X size={16} aria-hidden="true" /> : icons.removeSection, onClick: () => { void remove(); } });
  if (contextAnchor) return <DesktopContextMenu anchor={contextAnchor} position={position} ariaLabel={ariaLabel}
    menuShortcuts items={items} onClose={onClose} />;
  return <ContextMenu className={index ? "mc-project-menu" : "mc-project-menu mc-sidebar-project-menu"} ariaLabel={ariaLabel} align={index ? "end" : "start"}
    style={{ minWidth: `min(${index ? 160 : 180}px, calc(100vw - 16px))`, maxWidth: "min(320px, calc(100vw - 16px))" }} position={position} anchor={anchor}
    compactDropdown={openMethod} transformDropdown={!index} initialFocus={index ? undefined : focusLast ? "last" : "first"}
    itemFontSize={index ? "var(--text-xs)" : "var(--text-chrome)"} onClose={onClose} items={items} />;
}
