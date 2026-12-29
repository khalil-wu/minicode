import { useLayoutEffect, useMemo } from "react";
import localIcon from "../../public/apps/thread-local.svg?raw";
import worktreeIcon from "../../public/apps/thread-worktree.svg?raw";
import { workspaceRootsEqual } from "../lib/workspace-path";
import { useAppStore } from "../stores";
import { RotateCcw } from "../lib/icons";
import { useI18n } from "../i18n";
import { ContextMenu } from "../components/ContextMenu";
import { canOpenThreadWindow, openThreadWindow } from "./thread-window-actions";
import { threadMenuIcon } from "./sidebar-components";
import { conversationMenuIcons as icons } from "./ConversationMenuIcons";
import type { ConversationMenuProps } from "./ConversationMenu";
import { prepareNativeMenu, SidebarNativeMenu, type SidebarMenuItem } from "./SidebarNativeMenu";
import { isSidebarDeletePending } from "./sidebar-thread-deletion";
import "./SidebarSectionMenu.css";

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
  const { t: tr, formatMessage } = useI18n();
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
  // 49173 Z14h.eS selects the chat presentation for sidebar rows. Z3nV.j
  // keeps pin, rename and copy together and groups the lifecycle actions last.
  // h95v.n filters selection-aware commands before adding its only separator.
  const items: SidebarMenuItem[] = [];
  const group = (entries: SidebarMenuItem[]) => {
    if (!entries.length) return;
    if (items.length) items.push({ label: "", separator: true });
    items.push(...entries);
  };
  const pin = !archived && onPin ? [{
    label: formatMessage({ id: pinned ? "sidebarElectron.unpinThreadShort" : "sidebarElectron.pinThreadShort" }),
    icon: pinned ? icons.unpin : icons.pin,
    menuShortcut: "P",
    onClick: onPin,
  }] : [];
  if (!selected) group([
    ...pin,
    ...(!archived ? [{
      label: formatMessage({ id: "sidebarElectron.renameThreadShort" }),
      icon: icons.rename,
      menuShortcut: "R",
      onClick: onRename,
    }] : []),
    { label: formatMessage({ id: "threadHeader.copyActions" }), icon: icons.copy, submenu: [
      { label: formatMessage({ id: "threadHeader.copyAppLink" }), icon: icons.copy, menuShortcut: "L", onClick: onCopyLink },
      { label: formatMessage({ id: "threadHeader.copyConversationMarkdown" }), icon: icons.copy, menuShortcut: "M", onClick: onCopyMarkdown },
      { label: formatMessage({ id: "threadHeader.copyWorkingDirectory" }), icon: icons.copy, menuShortcut: "D", disabled: !canCopy, onClick: onCopy },
    ] },
  ]);
  if (!archived) group([
    ...(selected ? pin : []),
    ...(onReadState ? [{
      label: formatMessage({ id: hasUnreadTurn ? "sidebarElectron.markThreadRead" : "sidebarElectron.markThreadUnread" }),
      icon: icons.read,
      menuShortcut: "U",
      onClick: onReadState,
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
  ]);
  if (!selected && !archived && onFork) {
    const label = formatMessage({ id: "threadHeader.fork" });
    // 49173 qMB0 → Z14h uses the source thread's checkout. Read the
    // loaded Git state once, scoped to this row's working directory.
    const { gitChanges, workspaceGit } = useAppStore.getState();
    const checkout = props.workspaceRoot && workspaceRootsEqual(workspaceGit?.currentPath, props.workspaceRoot)
      ? workspaceGit : null;
    const worktree = isIsolated || Boolean(checkout?.isWorktree);
    const git = props.canHandoff || worktree || checkout?.isGitRepo
      || (props.workspaceRoot && gitChanges.isGitRepo && workspaceRootsEqual(gitChanges.workspaceRoot, props.workspaceRoot));
    group([git ? {
      label,
      icon: icons.fork,
      submenu: [{
        label: formatMessage({ id: worktree ? "threadHeader.forkIntoSameWorktree" : "threadHeader.forkIntoLocal" }),
        icon: threadMenuIcon(worktree ? "worktree" : "local"),
        nativeIcon: worktree ? worktreeIcon : localIcon,
        onClick: () => onFork(),
      }, {
        label: formatMessage({ id: "threadHeader.forkIntoWorktree" }),
        icon: threadMenuIcon("worktree"),
        nativeIcon: worktreeIcon,
        onClick: () => onFork("worktree"),
      }],
    } : { label, icon: icons.fork, onClick: () => onFork() }]);
  }
  if (canOpenWindow) group([{
    label: formatMessage({ id: "threadHeader.openInNewWindow" }),
    icon: icons.newWindow,
    menuShortcut: "W",
    onClick: () => void openThreadWindow(conversationId),
  }]);
  group([
    {
      label: archived ? tr("取消归档") : formatMessage({ id: "sidebarElectron.archiveThreadShort" }),
      icon: archived ? <RotateCcw size={14} /> : icons.archive,
      menuShortcut: archived ? undefined : "A",
      onClick: onArchive,
    },
    ...(onDelete && !isSidebarDeletePending(conversationId) ? [{
      label: formatMessage({ id: "threadHeader.deleteChat" }),
      icon: icons.delete,
      danger: true,
      onClick: onDelete,
    }] : []),
  ]);
  // HklR.t uses the row menu's letters, independent of global key bindings.
  for (const item of items) {
    item.shortcut = item.menuShortcut;
    for (const child of item.submenu ?? []) child.shortcut = child.menuShortcut;
  }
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
