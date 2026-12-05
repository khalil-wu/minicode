import { useEffect, useState } from "react";
import { GitBranch, RotateCcw, Trash2 } from "../lib/icons";
import { useI18n } from "../i18n";
import { ContextMenu } from "../components/ContextMenu";
import { canOpenThreadWindow, openThreadWindow } from "./threadWindowActions";
import { useWorkspaceOpenMenu } from "./useWorkspaceOpenMenu";
import { desktop, type DesktopPetState } from "../desktop/runtime";
import { pushToast } from "../overlays/ToastContainer";
import { useAppStore } from "../stores";
import { formatShortcutForDisplay } from "../lib/keyboard-shortcuts";
import { copyConversationSessionId } from "../lib/thread-actions";
import { threadMenuIcon } from "./sidebarComponents";
import type { ConversationMenuProps } from "./ConversationMenu";

type ThreadMuteBridge = {
  muteThread?: (conversationId: string) => Promise<unknown>;
  unmuteThread?: (conversationId: string) => Promise<unknown>;
  getMutedThreads?: () => Promise<string[]>;
  onMutedThreadsChanged?: (listener: (ids: string[]) => void) => () => void;
  notifications?: {
    muteThread?: (conversationId: string) => Promise<unknown>;
    unmuteThread?: (conversationId: string) => Promise<unknown>;
    getMutedThreads?: () => Promise<string[]>;
    onMutedThreadsChanged?: (listener: (ids: string[]) => void) => () => void;
  };
};

function resolveThreadMuteApi() {
  const api = desktop() as (ReturnType<typeof desktop> & ThreadMuteBridge) | undefined;
  if (!api) return null;
  const muteThread = typeof api.muteThread === "function"
    ? api.muteThread.bind(api)
    : typeof api.notifications?.muteThread === "function"
      ? api.notifications.muteThread.bind(api.notifications)
      : undefined;
  const unmuteThread = typeof api.unmuteThread === "function"
    ? api.unmuteThread.bind(api)
    : typeof api.notifications?.unmuteThread === "function"
      ? api.notifications.unmuteThread.bind(api.notifications)
      : undefined;
  const getMutedThreads = typeof api.getMutedThreads === "function"
    ? api.getMutedThreads.bind(api)
    : typeof api.notifications?.getMutedThreads === "function"
      ? api.notifications.getMutedThreads.bind(api.notifications)
      : undefined;
  const onMutedThreadsChanged = typeof api.onMutedThreadsChanged === "function"
    ? api.onMutedThreadsChanged.bind(api)
    : typeof api.notifications?.onMutedThreadsChanged === "function"
      ? api.notifications.onMutedThreadsChanged.bind(api.notifications)
      : undefined;
  if (!muteThread && !unmuteThread && !getMutedThreads && !onMutedThreadsChanged) return null;
  return { muteThread, unmuteThread, getMutedThreads, onMutedThreadsChanged };
}

export const ConversationMenuSurface = ({
  anchor, position, menuId, conversationId, workspaceRoot, conversationType, environment, archived, isIsolated, canCopy, canHandoff,
  pinned = false, hasUnreadTurn = false, currentProject = "", projectOptions = [], onPin, onReadState, onProjectChange,
  sectionOptions = [], currentSection, onSectionChange, onNewSection,
  onRename, onCopy, onCopyPath, onCopyLink, onCopyMarkdown, onFork, onDelete, onHandoff, onArchive, onClose,
}: ConversationMenuProps) => {
  const { t: tr, locale } = useI18n();
  const isEn = locale === "en-US";
  const shortcutBindings = useAppStore(state => state.shortcutBindings);
  const [petMuted, setPetMuted] = useState(false);
  const [threadMuted, setThreadMuted] = useState(false);
  const desktopApi = desktop();
  const threadMuteApi = resolveThreadMuteApi();
  const canToggleMute = Boolean(threadMuteApi?.muteThread || threadMuteApi?.unmuteThread || desktopApi?.pets?.setNotificationMuted);

  useEffect(() => {
    const pets = desktop()?.pets;
    const muteApi = resolveThreadMuteApi();
    let mounted = true;
    let unsubscribePets: (() => void) | undefined;
    let unsubscribeMutedThreads: (() => void) | undefined;

    if (pets) {
      const applyPets = (state: DesktopPetState) => {
        if (mounted) setPetMuted(Array.isArray(state?.mutedConversationIds) && state.mutedConversationIds.includes(conversationId));
      };
      unsubscribePets = pets.onStateChanged(applyPets);
      void pets.getState().then(applyPets).catch(error => { if (mounted) pushToast(String(error), "error"); });
    } else {
      setPetMuted(false);
    }

    if (muteApi) {
      const applyThreads = (ids: string[]) => {
        if (mounted) setThreadMuted(Array.isArray(ids) && ids.includes(conversationId));
      };
      unsubscribeMutedThreads = muteApi.onMutedThreadsChanged?.(applyThreads);
      void muteApi.getMutedThreads?.().then(applyThreads).catch(error => { if (mounted) pushToast(String(error), "error"); });
    } else {
      setThreadMuted(false);
    }

    return () => {
      mounted = false;
      unsubscribePets?.();
      unsubscribeMutedThreads?.();
    };
  }, [conversationId]);

  const isMuted = threadMuted || petMuted;
  const toggleChatMute = () => {
    const nextMuted = !isMuted;
    const muteApi = resolveThreadMuteApi();
    const pets = desktop()?.pets;
    const tasks: Promise<unknown>[] = [];
    if (nextMuted && muteApi?.muteThread) {
      tasks.push(muteApi.muteThread(conversationId).then(() => setThreadMuted(true)));
    } else if (!nextMuted && muteApi?.unmuteThread) {
      tasks.push(muteApi.unmuteThread(conversationId).then(() => setThreadMuted(false)));
    }
    if (pets?.setNotificationMuted) {
      tasks.push(pets.setNotificationMuted({ conversationId, muted: nextMuted }).then(() => setPetMuted(nextMuted)));
    }
    if (tasks.length === 0) return;
    void Promise.all(tasks)
      .then(() => {
        pushToast(
          nextMuted
            ? (isEn ? "Muted chat notifications" : "已静音此聊天通知")
            : (isEn ? "Unmuted chat notifications" : "已取消静音此聊天通知"),
          "info",
        );
      })
      .catch(error => pushToast(String(error), "error"));
  };

  const workspaceItems = useWorkspaceOpenMenu(!environment || environment === "local" ? workspaceRoot : undefined, true);
  const windowItems = [
    ...(canOpenThreadWindow({ archived, conversationType, environment }) ? [{
      label: tr("在新窗口中打开"),
      icon: threadMenuIcon("new-window"),
      shortcut: formatShortcutForDisplay(shortcutBindings.openThreadInNewWindow),
      onClick: () => void openThreadWindow(conversationId),
    }] : []),
    ...workspaceItems,
  ];
  useEffect(() => {
    document.getElementById(menuId)?.querySelector<HTMLButtonElement>('button[role="menuitem"]')?.focus();
  }, [menuId]);
  const bounds = anchor?.getBoundingClientRect() ?? { right: 260, bottom: 80 };
  const resolvedPosition = position ?? { x: bounds.right - 236, y: bounds.bottom + 6 };
  const handleCopyConversationPath = () => {
    if (onCopyPath) {
      onCopyPath();
      return;
    }
    const targetPath = workspaceRoot ? `${workspaceRoot.replace(/[\\/]+$/, "")}/${conversationId}` : conversationId;
    void navigator.clipboard?.writeText(targetPath)
      .then(() => pushToast(isEn ? "Copied conversation path" : "已复制对话路径", "success"))
      .catch(() => pushToast(isEn ? "Failed to copy conversation path" : "复制对话路径失败", "error"));
  };
  return <ContextMenu id={menuId} ariaLabel={tr("会话操作")} className="mc-conversation-menu" itemFontSize="var(--text-xs)"
    anchor={position ? undefined : anchor ?? undefined} returnFocusTo={anchor ?? undefined}
    position={resolvedPosition} onClose={onClose} items={[
      ...(!archived ? [
        { label: tr("重命名"), icon: threadMenuIcon("rename"), shortcut: formatShortcutForDisplay(shortcutBindings.renameThread), onClick: onRename },
        { label: tr(pinned ? "取消固定" : "固定"), icon: threadMenuIcon(pinned ? "unpin" : "pin"), shortcut: formatShortcutForDisplay(shortcutBindings.toggleThreadPin), onClick: onPin },
        ...(onReadState ? [{
          label: tr(hasUnreadTurn ? "标记为已读" : "标记为未读"),
          icon: threadMenuIcon("read"),
          shortcut: formatShortcutForDisplay(shortcutBindings.markThreadUnread),
          onClick: onReadState,
        }] : []),
        ...(onFork ? [{
          label: isEn ? "Branch chat" : "分支聊天",
          icon: <GitBranch size={14} aria-hidden="true" />,
          shortcut: formatShortcutForDisplay(shortcutBindings.forkThread),
          onClick: onFork,
        }] : []),
        ...(onNewSection ? [{ label: tr("分组"), icon: threadMenuIcon("section"), submenu: [
          ...sectionOptions.map(section => ({ label: section.name, checked: section.id === currentSection, checkType: "checkbox" as const,
            onClick: () => onSectionChange!(section.id === currentSection ? null : section.id) })),
          ...(sectionOptions.length ? [{ label: "", separator: true }] : []),
          { label: tr("新建分组…"), icon: threadMenuIcon("project-target"), onClick: onNewSection },
        ] }] : []),
        ...(projectOptions.some(project => project.id !== currentProject) || currentProject ? [{ label: tr("项目"), icon: threadMenuIcon("project"), submenu: [
          ...projectOptions.filter(project => project.id !== currentProject).map(project => ({ label: project.name, icon: threadMenuIcon("project-target"), onClick: () => onProjectChange(project.id) })),
          ...(currentProject ? [{ label: tr("从 {name} 移出", { name: projectOptions.find(project => project.id === currentProject)?.name ?? currentProject }), icon: threadMenuIcon("remove-project"), onClick: () => onProjectChange("") }] : []),
        ] }] : []),
        { label: "", separator: true },
      ] : []),
      { label: tr("复制"), icon: threadMenuIcon("copy"), submenu: [
        { label: tr("复制深度链接"), icon: threadMenuIcon("copy"), shortcut: formatShortcutForDisplay(shortcutBindings.copyDeeplink), onClick: onCopyLink },
        { label: isEn ? "Copy session ID" : "复制会话 ID", icon: threadMenuIcon("copy"), onClick: () => { void copyConversationSessionId(conversationId); } },
        { label: isEn ? "Copy conversation path" : "复制对话路径", icon: threadMenuIcon("copy"), shortcut: formatShortcutForDisplay(shortcutBindings.copyConversationPath), onClick: handleCopyConversationPath },
        { label: tr("复制为 Markdown"), icon: threadMenuIcon("copy"), onClick: onCopyMarkdown },
        { label: tr("复制工作目录"), icon: threadMenuIcon("copy"), shortcut: formatShortcutForDisplay(shortcutBindings.copyWorkingDirectory), disabled: !canCopy, onClick: onCopy },
      ] },
      ...(windowItems.length || canHandoff ? [{ label: "", separator: true }] : []),
      ...windowItems,
      ...(canHandoff ? [{ label: isIsolated ? tr("移到本地工作区") : tr("移到隔离工作区"), icon: threadMenuIcon(isIsolated ? "local" : "worktree"), onClick: onHandoff }] : []),
      ...(canToggleMute ? [
        { label: "", separator: true },
        { label: isMuted ? tr("取消静音聊天") : (isEn ? "Mute chat" : "静音聊天"), onClick: toggleChatMute },
      ] : []),
      { label: "", separator: true },
      { label: archived ? tr("取消归档") : tr("归档"), icon: archived ? <RotateCcw size={14} /> : threadMenuIcon("archive"), shortcut: archived ? undefined : formatShortcutForDisplay(shortcutBindings.archiveThread), onClick: onArchive },
      ...(onDelete ? [{
        label: isEn ? "Delete chat" : "删除聊天",
        icon: <Trash2 size={14} aria-hidden="true" />,
        shortcut: formatShortcutForDisplay(shortcutBindings.deleteChat),
        danger: true,
        onClick: onDelete,
      }] : []),
    ]} />;
};
