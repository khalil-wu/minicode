import { useLayoutEffect, useMemo, useRef, type ReactNode } from "react";
import localIcon from "../../public/apps/thread-local.svg?raw";
import worktreeIcon from "../../public/apps/thread-worktree.svg?raw";
import { RotateCcw } from "../lib/icons";
import { useI18n } from "../i18n";
import { ContextMenu, type ContextMenuItem } from "../components/ContextMenu";
import { desktop, type DesktopContextMenuItem } from "../desktop/runtime";
import { canOpenThreadWindow, openThreadWindow } from "./thread-window-actions";
import { useAppStore } from "../stores";
import { formatShortcutForDisplay } from "../lib/keyboard-shortcuts";
import { usePanelVisible } from "./panel-visibility";
import { threadMenuIcon } from "./sidebar-components";
import { conversationMenuIcons as icons } from "./ConversationMenuIcons";
import { watchMenuPreparation, type ConversationMenuProps } from "./ConversationMenu";
import { isSidebarDeletePending } from "./sidebar-thread-deletion";
import "./SidebarSectionMenu.css";

interface ConversationMenuItem extends ContextMenuItem {
  nativeIcon?: ReactNode;
  menuShortcut?: string;
  submenu?: ConversationMenuItem[];
}

const threadMenuShortcut = (binding: string[] | undefined, defaultBinding: string, menuShortcut: string) => {
  const active = (binding ?? []).filter(Boolean);
  const shortcut = !active.length ? (defaultBinding ? "" : menuShortcut)
    : active.length === 1 && active[0] === defaultBinding ? menuShortcut : formatShortcutForDisplay(active);
  return { shortcut, menuShortcut };
};

// HklR.t → zuK9.t / R / b. The preload returns only an item id. The map
// belongs to this invocation so duplicate project names remain independent.
function prepareNativeMenu(items: ConversationMenuItem[]) {
  const actions = new Map<string, () => void>();
  const sources = new Map<ReactNode, DesktopContextMenuItem[]>();
  let count = 0;
  let supported = true;
  const convert = (entries: ConversationMenuItem[]): DesktopContextMenuItem[] => entries.map(item => {
    const id = String(++count);
    if (item.separator) return { type: "separator", label: "" };
    const label = item.checked ? "✓ " + item.label : item.label;
    if (!label.trim() || label.trim().length > 256) supported = false;
    if (item.onClick && !item.disabled && !item.submenu) actions.set(id, item.onClick);
    // WflE.U and zuK9.n prefer menu-local letters over app-wide bindings.
    const entry = { id, label, enabled: !item.disabled, accelerator: item.menuShortcut,
      submenu: item.submenu ? convert(item.submenu) : undefined };
    const icon = item.nativeIcon ?? item.icon;
    if (icon) {
      const group = sources.get(icon);
      if (group) group.push(entry);
      else sources.set(icon, [entry]);
    }
    return entry;
  });
  const template = convert(items);
  // Preserve all destinations if they exceed desktop/menu-popup.js limits.
  return supported && count <= 200 ? { template, actions, icons: [...sources] } : null;
}

type NativeMenu = NonNullable<ReturnType<typeof prepareNativeMenu>>;

// zuK9.t and early-bootstrap.showContextMenu render each distinct source SVG
// at the display's scale, independent of page zoom. The main process needs
// only the alpha mask for a macOS template image.
async function renderMenuIcons(menu: NativeMenu, root: HTMLElement, signal: AbortSignal) {
  if (!Image.prototype.decode) return;
  const zoom = desktop()?.vscodeWorkbench?.getParentZoomFactor?.() || 1;
  const size = Math.max(1, Math.min(64, Math.round(16 * window.devicePixelRatio / zoom)));
  const color = getComputedStyle(document.documentElement).color;
  const serializer = new XMLSerializer();
  await Promise.all(menu.icons.map(async ([source, entries], index) => {
    try {
      const svg = typeof source === "string" ? source : serializer.serializeToString(root.children[index].firstElementChild!);
      const image = new Image();
      image.src = "data:image/svg+xml;utf8," + encodeURIComponent(svg.replaceAll("currentColor", color));
      await image.decode();
      if (signal.aborted) return;
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = size;
      const context = canvas.getContext("2d");
      if (!context) return;
      context.drawImage(image, 0, 0, size, size);
      const pixels = context.getImageData(0, 0, size, size).data;
      const mask = new Uint8Array(size * size);
      for (let i = 0; i < mask.length; i++) mask[i] = pixels[i * 4 + 3];
      for (const entry of entries) entry.iconMask = mask;
    } catch {
      // A missing icon must not make its action unavailable.
    }
  }));
}

function NativeConversationMenu({ anchor, position, show, menu, onClose }: {
  anchor: HTMLElement;
  position: { x: number; y: number };
  show: NonNullable<ConversationMenuProps["nativeMenu"]>;
  menu: NativeMenu;
  onClose: () => void;
}) {
  const visible = usePanelVisible();
  const iconRoot = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    if (!visible) { onClose(); return; }
    const request = new AbortController();
    const preparing = new AbortController();
    watchMenuPreparation(preparing.signal, restoreFocus => {
      preparing.abort();
      request.abort();
      onClose();
      if (restoreFocus) anchor.focus({ preventScroll: true });
    }, true);
    // Let StrictMode cleanup and any immediate replacement cancel before IPC.
    queueMicrotask(async () => {
      if (request.signal.aborted) return;
      if (!anchor.isConnected) { onClose(); return; }
      document.dispatchEvent(new PointerEvent("pointercancel"));
      const previous = document.activeElement;
      let id: string | null;
      try {
        if (iconRoot.current) await renderMenuIcons(menu, iconRoot.current, request.signal);
        preparing.abort();
        if (request.signal.aborted) return;
        if (!anchor.isConnected) { onClose(); return; }
        id = await show(menu.template, position);
      } catch (error) {
        if (!request.signal.aborted) {
          console.error("Context menu preparation failed", error);
          onClose();
        }
        return;
      }
      if (request.signal.aborted) return;
      onClose();
      if (!anchor.isConnected) return;
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
      if (id) menu.actions.get(id)?.();
    });
    // Each gesture creates a fresh position, even when the coordinates match.
    // Ordinary store updates leave the open menu and its callbacks intact.
    return () => { preparing.abort(); request.abort(); };
  }, [anchor, position, show, menu, visible]);
  return <span hidden aria-hidden="true" ref={iconRoot}>
    {menu.icons.map(([icon], i) => <span key={i}>{typeof icon !== "string" && icon}</span>)}
  </span>;
}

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
  const items: ConversationMenuItem[] = [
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
    return <NativeConversationMenu key={menuId} anchor={anchor} position={position} show={nativeMenu} menu={menu} onClose={onClose} />;
  }
  const bounds = anchor?.getBoundingClientRect() ?? { right: 260, bottom: 80 };
  const resolvedPosition = position ?? { x: bounds.right - 236, y: bounds.bottom + 6 };
  return <ContextMenu id={menuId} ariaLabel={tr("会话操作")} className="mc-conversation-menu"
    pointAnchor={!!position} focusFirst={focusFirst} itemFontSize={position ? "var(--text-sm)" : "var(--text-xs)"}
    anchor={position ? undefined : anchor ?? undefined} returnFocusTo={anchor ?? undefined}
    position={resolvedPosition} onClose={onClose} items={items} />;
};
