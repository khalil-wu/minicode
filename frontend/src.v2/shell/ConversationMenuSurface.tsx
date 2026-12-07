import { useEffect } from "react";
import { GitBranch, RotateCcw, Trash2 } from "../lib/icons";
import { useI18n } from "../i18n";
import { ContextMenu } from "../components/ContextMenu";
import { canOpenThreadWindow, openThreadWindow } from "./threadWindowActions";
import { useAppStore } from "../stores";
import { formatShortcutForDisplay } from "../lib/keyboard-shortcuts";
import { threadMenuIcon } from "./sidebarComponents";
import type { ConversationMenuProps } from "./ConversationMenu";

const threadMenuShortcut = (binding: string[] | undefined, defaultBinding: string, singleKey: string): string => {
  const active = (binding ?? []).filter(Boolean);
  if (!active.length) return defaultBinding ? "" : singleKey;
  if (defaultBinding && active.length === 1 && active[0] === defaultBinding) return singleKey;
  return formatShortcutForDisplay(active);
};

export const ConversationMenuSurface = ({
  anchor, position, menuId, conversationId, conversationType, environment, archived, canCopy, isIsolated,
  pinned = false, hasUnreadTurn = false, currentProject = "", projectOptions = [], onPin, onReadState, onProjectChange,
  sectionOptions = [], currentSection, onSectionChange, onNewSection,
  onRename, onCopy, onCopyLink, onCopyMarkdown, onFork, onDelete, onArchive, onClose,
}: ConversationMenuProps) => {
  const { t: tr, locale } = useI18n();
  const isEn = locale === "en-US";
  const shortcutBindings = useAppStore(state => state.shortcutBindings);

  const canOpenWindow = canOpenThreadWindow({ archived, conversationType, environment });
  const otherProjects = projectOptions.filter((project) => project.id !== currentProject);
  const currentProjectName = currentProject
    ? (projectOptions.find((project) => project.id === currentProject)?.name ?? currentProject)
    : "";
  const assignedSection = sectionOptions.find((section) => section.id === currentSection);
  const projectItems = [
    ...otherProjects.map((project) => ({
      label: project.name,
      icon: threadMenuIcon("project-target"),
      onClick: () => onProjectChange(project.id),
    })),
    ...(currentProject && otherProjects.length > 0 ? [{ label: "", separator: true }] : []),
    ...(currentProject ? [{
      label: isEn ? `Remove from ${currentProjectName}` : `从“${currentProjectName}”中移除`,
      icon: threadMenuIcon("remove-project"),
      onClick: () => onProjectChange(""),
    }] : []),
  ];
  useEffect(() => {
    document.getElementById(menuId)?.querySelector<HTMLButtonElement>('button[role="menuitem"]')?.focus();
  }, [menuId]);
  const bounds = anchor?.getBoundingClientRect() ?? { right: 260, bottom: 80 };
  const resolvedPosition = position ?? { x: bounds.right - 236, y: bounds.bottom + 6 };
  return <ContextMenu id={menuId} ariaLabel={tr("会话操作")} className="mc-conversation-menu" itemFontSize="var(--text-xs)"
    anchor={position ? undefined : anchor ?? undefined} returnFocusTo={anchor ?? undefined}
    position={resolvedPosition} onClose={onClose} items={[
      ...(!archived ? [
        { label: tr("重命名"), icon: threadMenuIcon("rename"), shortcut: threadMenuShortcut(shortcutBindings.renameThread, "Mod+Alt+R", "R"), onClick: onRename },
        {
          label: pinned ? (isEn ? "Unpin" : "取消置顶") : (isEn ? "Pin" : "置顶"),
          icon: threadMenuIcon(pinned ? "unpin" : "pin"),
          shortcut: threadMenuShortcut(shortcutBindings.toggleThreadPin, "Mod+Alt+P", "P"),
          onClick: onPin,
        },
        ...(onReadState ? [{
          label: tr(hasUnreadTurn ? "标记为已读" : "标记为未读"),
          icon: threadMenuIcon("read"),
          shortcut: threadMenuShortcut(shortcutBindings.markThreadUnread, "", "U"),
          onClick: onReadState,
        }] : []),
        ...(canOpenWindow ? [{
          label: tr("在新窗口中打开"),
          icon: threadMenuIcon("new-window"),
          shortcut: threadMenuShortcut(shortcutBindings.openThreadInNewWindow, "", "W"),
          onClick: () => void openThreadWindow(conversationId),
        }] : []),
        ...(projectItems.length > 0 ? [{
          label: isEn ? "Project" : "项目",
          icon: threadMenuIcon("project"),
          submenu: projectItems,
        }] : []),
        ...(onSectionChange && onNewSection ? [{
          label: isEn ? "Section" : "分区",
          icon: threadMenuIcon("section"),
          submenu: [
            ...sectionOptions.map((section) => ({
              label: section.name,
              icon: threadMenuIcon("section"),
              checkType: "checkbox" as const,
              checked: section.id === currentSection,
              onClick: () => onSectionChange(section.id === currentSection ? null : section.id),
            })),
            ...(assignedSection ? [{
              label: isEn ? `Remove from ${assignedSection.name}` : `从“${assignedSection.name}”中移除`,
              icon: threadMenuIcon("remove-project"),
              onClick: () => onSectionChange(null),
            }] : []),
            ...(sectionOptions.length > 0 ? [{ label: "", separator: true }] : []),
            { label: isEn ? "New section…" : "新建分区…", icon: threadMenuIcon("section"), onClick: onNewSection },
          ],
        }] : []),
      ] : []),
      ...(!archived && onFork ? [
        { label: "", separator: true },
        {
          label: isEn ? "Branch chat" : "创建聊天分支",
          icon: <GitBranch size={14} aria-hidden="true" />,
          submenu: [{
            label: isIsolated
              ? (isEn ? "Branch chat in the same worktree" : "在同一工作树中创建聊天分支")
              : (isEn ? "Branch chat" : "创建聊天分支"),
            icon: threadMenuIcon(isIsolated ? "worktree" : "local"),
            onClick: onFork,
          }],
        },
        { label: "", separator: true },
      ] : []),
      { label: tr("复制"), icon: threadMenuIcon("copy"), submenu: [
        { label: isEn ? "Copy deeplink" : "复制深度链接", icon: threadMenuIcon("copy"), shortcut: formatShortcutForDisplay(shortcutBindings.copyDeeplink), onClick: onCopyLink },
        { label: tr("复制为 Markdown"), icon: threadMenuIcon("copy"), onClick: onCopyMarkdown },
        { label: tr("复制工作目录"), icon: threadMenuIcon("copy"), shortcut: formatShortcutForDisplay(shortcutBindings.copyWorkingDirectory), disabled: !canCopy, onClick: onCopy },
      ] },
      { label: archived ? tr("取消归档") : tr("归档"), icon: archived ? <RotateCcw size={14} /> : threadMenuIcon("archive"), shortcut: archived ? undefined : threadMenuShortcut(shortcutBindings.archiveThread, "Mod+Shift+A", "A"), onClick: onArchive },
      ...(onDelete ? [{
        label: tr("删除"),
        icon: <Trash2 size={14} aria-hidden="true" />,
        shortcut: formatShortcutForDisplay(shortcutBindings.deleteChat),
        danger: true,
        onClick: onDelete,
      }] : []),
    ]} />;
};
