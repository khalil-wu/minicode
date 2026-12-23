import { RotateCcw } from "../lib/icons";
import { useI18n } from "../i18n";
import { ContextMenu } from "../components/ContextMenu";
import { canOpenThreadWindow, openThreadWindow } from "./threadWindowActions";
import { useAppStore } from "../stores";
import { formatShortcutForDisplay } from "../lib/keyboard-shortcuts";
import { threadMenuIcon } from "./sidebarComponents";
import { conversationMenuIcons as icons } from "./ConversationMenuIcons";
import type { ConversationMenuProps } from "./ConversationMenu";
import "./SidebarSectionMenu.css";

const threadMenuShortcut = (binding: string[] | undefined, defaultBinding: string, singleKey: string): string => {
  const active = (binding ?? []).filter(Boolean);
  if (!active.length) return defaultBinding ? "" : singleKey;
  if (defaultBinding && active.length === 1 && active[0] === defaultBinding) return singleKey;
  return formatShortcutForDisplay(active);
};

export const ConversationMenuSurface = ({
  anchor, position, focusFirst = true, menuId, conversationId, conversationType, environment, archived, canCopy, isIsolated,
  pinned = false, hasUnreadTurn = false, currentProject = "", projectOptions = [], onPin, onReadState, onProjectChange,
  sectionOptions = [], currentSection, onSectionChange, onNewSection,
  onRename, onCopy, onCopyLink, onCopyMarkdown, onFork, onDelete, onArchive, onClose,
}: ConversationMenuProps) => {
  const { t: tr, locale, formatMessage } = useI18n();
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
      onClick: () => onProjectChange(project.id),
    })),
    ...(currentProject && otherProjects.length > 0 ? [{ label: "", separator: true }] : []),
    ...(currentProject ? [{
      label: formatMessage({ id: "sidebar.threadProject.removeFromProject" }, { projectName: currentProjectName }),
      icon: icons.removeProject,
      onClick: () => onProjectChange(""),
    }] : []),
  ];
  const bounds = anchor?.getBoundingClientRect() ?? { right: 260, bottom: 80 };
  const resolvedPosition = position ?? { x: bounds.right - 236, y: bounds.bottom + 6 };
  return <ContextMenu id={menuId} ariaLabel={tr("会话操作")} className="mc-conversation-menu"
    pointAnchor={!!position} focusFirst={focusFirst} itemFontSize={position ? "var(--text-sm)" : "var(--text-xs)"}
    anchor={position ? undefined : anchor ?? undefined} returnFocusTo={anchor ?? undefined}
    position={resolvedPosition} onClose={onClose} items={[
      ...(!archived ? [
        { label: tr("重命名"), icon: icons.rename, shortcut: threadMenuShortcut(shortcutBindings.renameThread, "Mod+Alt+R", "R"), onClick: onRename },
        ...(onPin ? [{
          label: pinned ? (isEn ? "Unpin" : "取消置顶") : (isEn ? "Pin" : "置顶"),
          icon: pinned ? icons.unpin : icons.pin,
          shortcut: threadMenuShortcut(shortcutBindings.toggleThreadPin, "Mod+Alt+P", "P"),
          onClick: onPin,
        }] : []),
        ...(onReadState ? [{
          label: tr(hasUnreadTurn ? "标记为已读" : "标记为未读"),
          icon: icons.read,
          shortcut: threadMenuShortcut(shortcutBindings.markThreadUnread, "", "U"),
          onClick: onReadState,
        }] : []),
        ...(canOpenWindow ? [{
          label: tr("在新窗口中打开"),
          icon: icons.newWindow,
          shortcut: threadMenuShortcut(shortcutBindings.openThreadInNewWindow, "", "W"),
          onClick: () => void openThreadWindow(conversationId),
        }] : []),
        ...(projectItems.length > 0 ? [{
          label: formatMessage({ id: "threadHeader.moveToProject" }),
          icon: icons.project,
          submenu: projectItems,
        }] : []),
        ...(onSectionChange && onNewSection ? [{
          label: formatMessage({ id: "sidebarCustomSections.moveTo" }),
          icon: icons.section,
          submenu: [
            ...sectionOptions.map((section) => ({
              label: section.name,
              leadingCheckIcon: icons.checked,
              checkType: "checkbox" as const,
              checked: section.id === currentSection,
              onClick: () => onSectionChange(section.id === currentSection ? null : section.id),
            })),
            ...(assignedSection ? [{
              label: formatMessage({ id: "sidebarElectron.customSection.removeFromSection" }, { section: assignedSection.name }),
              icon: icons.removeSection,
              onClick: () => onSectionChange(null),
            }] : []),
            ...(sectionOptions.length > 0 ? [{ label: "", separator: true }] : []),
            { label: formatMessage({ id: "sidebarCustomSections.newSection" }), icon: icons.newSection, onClick: onNewSection },
          ],
        }] : []),
      ] : []),
      ...(!archived && onFork ? [
        { label: "", separator: true },
        {
          label: isEn ? "Branch chat" : "创建聊天分支",
          icon: icons.fork,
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
      { label: tr("复制"), icon: icons.copy, submenu: [
        { label: isEn ? "Copy deeplink" : "复制深度链接", icon: icons.copy, shortcut: formatShortcutForDisplay(shortcutBindings.copyDeeplink), onClick: onCopyLink },
        { label: tr("复制为 Markdown"), icon: icons.copy, onClick: onCopyMarkdown },
        { label: tr("复制工作目录"), icon: icons.copy, shortcut: formatShortcutForDisplay(shortcutBindings.copyWorkingDirectory), disabled: !canCopy, onClick: onCopy },
      ] },
      ...(position ? [{ label: "", separator: true }] : []),
      { label: archived ? tr("取消归档") : tr("归档"), icon: archived ? <RotateCcw size={14} /> : icons.archive, shortcut: archived ? undefined : threadMenuShortcut(shortcutBindings.archiveThread, "Mod+Shift+A", "A"), onClick: onArchive },
      ...(onDelete ? [{
        label: isEn ? "Permanently delete" : "永久删除",
        icon: icons.delete,
        danger: true,
        onClick: onDelete,
      }] : []),
    ]} />;
};
