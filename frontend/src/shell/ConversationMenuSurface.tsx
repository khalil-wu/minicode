import { useLayoutEffect, useMemo } from "react";
import localIcon from "../../public/apps/thread-local.svg?raw";
import worktreeIcon from "../../public/apps/thread-worktree.svg?raw";
import { RotateCcw } from "../lib/icons";
import { useI18n } from "../i18n";
import { ContextMenu } from "../components/ContextMenu";
import { canOpenThreadWindow, openThreadWindow } from "./thread-window-actions";
import { useAppStore } from "../stores";
import { formatShortcutForDisplay } from "../lib/keyboard-shortcuts";
import { threadMenuIcon } from "./sidebar-components";
import { conversationMenuIcons as icons } from "./ConversationMenuIcons";
import type { ConversationMenuProps } from "./ConversationMenu";
import { prepareNativeMenu, SidebarNativeMenu, type SidebarMenuItem } from "./SidebarNativeMenu";
import { isSidebarDeletePending } from "./sidebar-thread-deletion";
import "./SidebarSectionMenu.css";

const threadMenuShortcut = (binding: string[] | undefined, defaultBinding: string, menuShortcut: string) => {
  const active = (binding ?? []).filter(Boolean);
  const shortcut = !active.length ? (defaultBinding ? "" : menuShortcut)
    : active.length === 1 && active[0] === defaultBinding ? menuShortcut : formatShortcutForDisplay(active);
  return { shortcut, menuShortcut };
};

export const ConversationMenuSurface = (props: ConversationMenuProps) => {
  const {
    anchor, position, nativeMenu, onNativeMenuFallback, focusFirst = true, menuId, conversationId, conversationType, environment, archived, canCopy, isIsolated,
    selected, currentProject = "",
    onRename, onCopy, onCopyLink, onCopyMarkdown, onFork, onClose,
  } = props;
  // h95v.n keeps only selection-aware handlers. Never fall through to a
  // single-thread operation when a batch action is unavailable.
  const { pinned, hasUnreadTurn, onPin, onReadState, onArchive, onDelete, projectOptions = [], onProjectChange } = selected ?? props;
  const { sectionOptions = [], currentSection, onSectionChange, onNewSection } = selected ?? props;
  const { t: tr, locale, formatMessage } = useI18n();
  const isEn = locale === "en-US";
  const shortcutBindings = useAppStore(state => state.shortcutBindings);

  const canOpenWindow = !selected && canOpenThreadWindow({ archived, conversationType, environment });
  const otherProjects = selected ? projectOptions : projectOptions.filter((project) => project.id !== currentProject);
  const canRemoveProject = selected ? selected.canRemoveProject : Boolean(currentProject);
  const currentProjectName = currentProject
    ? (projectOptions.find((project) => project.id === currentProject)?.name ?? currentProject)
    : "";
  const assignedSection = sectionOptions.find((section) => section.id === currentSection);
  const projectItems = !onProjectChange ? [] : [
    ...otherProjects.map((project) => ({
      label: project.name,
      onClick: () => onProjectChange(project.id),
    })),
    ...(canRemoveProject && otherProjects.length > 0 ? [{ label: "", separator: true }] : []),
    ...(canRemoveProject ? [{
      label: selected ? formatMessage({ id: "sidebar.threadProject.removeSelectionFromProjects" })
        : formatMessage({ id: "sidebar.threadProject.removeFromProject" }, { projectName: currentProjectName }),
      icon: icons.removeProject,
      onClick: () => onProjectChange(""),
    }] : []),
  ];
  const items: SidebarMenuItem[] = [
    ...(!archived ? [
      ...(!selected ? [{ label: tr("重命名"), icon: icons.rename, ...threadMenuShortcut(shortcutBindings.renameThread, "Mod+Alt+R", "R"), onClick: onRename }] : []),
      ...(onPin ? [{
        label: pinned ? (isEn ? "Unpin" : "取消置顶") : (isEn ? "Pin" : "置顶"),
        icon: pinned ? icons.unpin : icons.pin,
        ...threadMenuShortcut(shortcutBindings.toggleThreadPin, "Mod+Alt+P", "P"),
        onClick: onPin,
      }] : []),
      ...(onReadState ? [{
        label: tr(hasUnreadTurn ? "标记为已读" : "标记为未读"),
        icon: icons.read,
        ...threadMenuShortcut(shortcutBindings.markThreadUnread, "", "U"),
        onClick: onReadState,
      }] : []),
      ...(canOpenWindow ? [{
        label: tr("在新窗口中打开"),
        icon: icons.newWindow,
        ...threadMenuShortcut(shortcutBindings.openThreadInNewWindow, "", "W"),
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
            nativeIcon: icons.section,
            leadingCheckIcon: icons.checked,
            checkType: "checkbox" as const,
            checked: section.id === currentSection,
            onClick: () => onSectionChange(section.id === currentSection ? null : section.id),
          })),
          ...(assignedSection || selected?.canRemoveFromSection ? [{
            label: assignedSection ? formatMessage({ id: "sidebarElectron.customSection.removeFromSection" }, { section: assignedSection.name })
              : formatMessage({ id: "sidebarCustomSections.removeFromSection" }),
            icon: icons.removeSection,
            onClick: () => onSectionChange(null),
          }] : []),
          ...(sectionOptions.length > 0 ? [{ label: "", separator: true }] : []),
          { label: formatMessage({ id: "sidebarCustomSections.newSection" }), icon: icons.newSection, onClick: onNewSection },
        ],
      }] : []),
    ] : []),
    ...(!selected && !archived && onFork ? [
      { label: "", separator: true },
      {
        label: isEn ? "Branch chat" : "创建聊天分支",
        icon: icons.fork,
        submenu: [{
          label: isIsolated
            ? (isEn ? "Branch chat in the same worktree" : "在同一工作树中创建聊天分支")
            : (isEn ? "Branch chat" : "创建聊天分支"),
          icon: threadMenuIcon(isIsolated ? "worktree" : "local"),
          nativeIcon: isIsolated ? worktreeIcon : localIcon,
          onClick: onFork,
        }],
      },
      { label: "", separator: true },
    ] : []),
    ...(!selected ? [{ label: tr("复制"), icon: icons.copy, submenu: [
      { label: isEn ? "Copy deeplink" : "复制深度链接", icon: icons.copy, menuShortcut: "L", shortcut: formatShortcutForDisplay(shortcutBindings.copyDeeplink), onClick: onCopyLink },
      { label: tr("复制为 Markdown"), icon: icons.copy, menuShortcut: "M", onClick: onCopyMarkdown },
      { label: tr("复制工作目录"), icon: icons.copy, menuShortcut: "D", shortcut: formatShortcutForDisplay(shortcutBindings.copyWorkingDirectory), disabled: !canCopy, onClick: onCopy },
    ] }] : []),
  ];
  if (items.length && (selected || position)) items.push({ label: "", separator: true });
  items.push(
    { label: archived ? tr("取消归档") : tr("归档"), icon: archived ? <RotateCcw size={14} /> : icons.archive, ...(!archived && threadMenuShortcut(shortcutBindings.archiveThread, "Mod+Shift+A", "A")), onClick: onArchive },
    ...(onDelete && !isSidebarDeletePending(conversationId) ? [{
      label: isEn ? "Permanently delete" : "永久删除",
      icon: icons.delete,
      danger: true,
      onClick: onDelete,
    }] : []),
  );
  if (selected) for (const item of items) item.shortcut = item.menuShortcut;
  // Each opening has its own position object. A workspace refresh must not
  // replace an open native menu with a web menu or change its action IDs.
  const menu = useMemo(() => nativeMenu && position && anchor ? prepareNativeMenu(items) : null,
    [nativeMenu, position, anchor, menuId]);
  useLayoutEffect(() => {
    if (nativeMenu && !menu) onNativeMenuFallback?.();
  }, [nativeMenu, menu, onNativeMenuFallback]);
  if (nativeMenu && position && anchor && menu) {
    return <SidebarNativeMenu key={menuId} anchor={anchor} position={position} show={nativeMenu} menu={menu} onClose={onClose} />;
  }
  const bounds = anchor?.getBoundingClientRect() ?? { right: 260, bottom: 80 };
  const resolvedPosition = position ?? { x: bounds.right - 236, y: bounds.bottom + 6 };
  return <ContextMenu id={menuId} ariaLabel={tr("会话操作")} className="mc-conversation-menu"
    pointAnchor={!!position} focusFirst={focusFirst} itemFontSize={position ? "var(--text-sm)" : "var(--text-xs)"}
    anchor={position ? undefined : anchor ?? undefined} returnFocusTo={anchor ?? undefined}
    position={resolvedPosition} onClose={onClose} items={items} />;
};
