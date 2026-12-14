import { useEffect, useRef, useState } from "react";
import { ContextMenu } from "../components/ContextMenu";
import { Tip } from "../components/Tooltip";
import { isImeComposingEvent } from "../hooks/useFocusTrap";
import { useI18n } from "../i18n";
import { SidebarSortSourceIcon } from "../lib/sidebar-sort-icons";

export type SidebarSortMode = "manual" | "updated_at";
export type SidebarOrganizeMode = "project" | "connection" | "list";
type SidebarMenuFocus = "first" | "last" | "restore";

type SidebarSortMenuProps = {
  section: "projects" | "chats";
  mode: SidebarSortMode;
  onSelect: (mode: SidebarSortMode) => void;
  organizeMode?: SidebarOrganizeMode;
  onSelectOrganize?: (mode: SidebarOrganizeMode) => void;
  onNewSection?: () => void;
};

export const SidebarSortMenu = ({ section, mode, onSelect, organizeMode, onSelectOrganize, onNewSection }: SidebarSortMenuProps) => {
  const { formatMessage } = useI18n();
  const trigger = useRef<HTMLButtonElement>(null);
  const [position, setPosition] = useState<{ x: number; y: number } | null>(null);
  const [openFocus, setOpenFocus] = useState<SidebarMenuFocus>("first");
  const [restoreLabel, setRestoreLabel] = useState<string | null>(null);
  const positionRef = useRef<{ x: number; y: number } | null>(null);
  const pendingNestedEscapeRef = useRef<{ label: string; position: { x: number; y: number } } | null>(null);
  const reopenTimerRef = useRef<number | null>(null);
  const label = formatMessage({ id: section === "projects" ? "sidebarElectron.flatProjectSidebar.projectOptionsLabel" : "sidebarElectron.flatProjectSidebar.chatOptionsLabel" });

  const openMenu = (focus: SidebarMenuFocus) => {
    const target = trigger.current;
    if (!target) return;
    const bounds = target.getBoundingClientRect();
    const nextPosition = { x: bounds.left, y: bounds.bottom + 4 };
    positionRef.current = nextPosition;
    setRestoreLabel(null);
    pendingNestedEscapeRef.current = null;
    setOpenFocus(focus);
    setPosition(nextPosition);
  };
  const closeMenu = () => {
    if (reopenTimerRef.current !== null) {
      window.clearTimeout(reopenTimerRef.current);
      reopenTimerRef.current = null;
    }
    positionRef.current = null;
    setRestoreLabel(null);
    setOpenFocus("first");
    setPosition(null);
  };

  // The shared menu owns the nested surface. Capture the active nested surface
  // before its document-level Escape handler restores focus to the trigger.
  useEffect(() => {
    if (!position) return;
    const rememberNestedEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || isImeComposingEvent(event)) return;
      const activeMenu = document.activeElement?.closest<HTMLElement>('[role="menu"]');
      const nestedLabel = activeMenu?.getAttribute("aria-label");
      pendingNestedEscapeRef.current = nestedLabel && nestedLabel !== label
        ? { label: nestedLabel, position: positionRef.current ?? position }
        : null;
    };
    window.addEventListener("keydown", rememberNestedEscape, true);
    return () => window.removeEventListener("keydown", rememberNestedEscape, true);
  }, [label, position]);

  useEffect(() => () => {
    if (reopenTimerRef.current !== null) window.clearTimeout(reopenTimerRef.current);
  }, []);

  // ContextMenu closes its complete tree for Escape. Reopen only the root when
  // the captured active surface was a sidebar submenu, matching the original
  // menu's one-layer-at-a-time dismissal and parent-item focus.
  const handleMenuEscape = () => {
    const pending = pendingNestedEscapeRef.current;
    pendingNestedEscapeRef.current = null;
    if (!pending) return;
    setRestoreLabel(pending.label);
    setOpenFocus("restore");
    setPosition(null);
    reopenTimerRef.current = window.setTimeout(() => {
      reopenTimerRef.current = null;
      positionRef.current = pending.position;
      setPosition(pending.position);
    }, 0);
  };

  const button = <button ref={trigger} type="button" className="btn-ghost mc-icon-button" aria-label={label}
    aria-haspopup="menu" aria-expanded={position !== null}
    onPointerDown={event => {
      if (event.button !== 0 || event.ctrlKey) return;
      if (position) closeMenu();
      else {
        event.preventDefault();
        openMenu("first");
      }
    }}
    onKeyDown={event => {
      if (isImeComposingEvent(event.nativeEvent)) return;
      if (!["Enter", " ", "ArrowDown", "ArrowUp"].includes(event.key)) return;
      event.preventDefault();
      event.stopPropagation();
      if (position) {
        if (event.key === "Enter" || event.key === " ") closeMenu();
      } else openMenu(event.key === "ArrowUp" ? "last" : "first");
    }}
    onClick={event => {
      // Pointer activation is owned by pointerdown, as in the source menu.
      // A detail-less click remains the jsdom/programmatic keyboard fallback.
      if (event.detail !== 0) return;
      if (position) closeMenu();
      else openMenu("first");
    }}><SidebarSortSourceIcon kind="options" /></button>;

  useEffect(() => {
    if (!position || (openFocus !== "restore" && openFocus !== "last")) return;
    const rootMenu = Array.from(document.querySelectorAll<HTMLElement>('[role="menu"]'))
      .find(menu => menu.getAttribute("aria-label") === label);
    if (!rootMenu) return;
    const rootItems = Array.from(rootMenu.querySelectorAll<HTMLElement>('[role^="menuitem"]'))
      .filter(item => item.closest('[role="menu"]') === rootMenu && !item.hasAttribute("aria-disabled"));
    const target = openFocus === "last"
      ? rootItems[rootItems.length - 1]
      : restoreLabel ? rootItems.find(item => item.textContent?.includes(restoreLabel)) : undefined;
    target?.focus({ preventScroll: true });
  }, [label, openFocus, position, restoreLabel]);

  return <>
    {section === "projects" ? <Tip content={formatMessage({ id: "sidebar.projects.optionsTooltip" })}>{button}</Tip> : button}
    {position && <ContextMenu position={position} anchor={trigger.current!} align="start" onClose={closeMenu} onEscape={handleMenuEscape} returnFocusTo={trigger.current!} ariaLabel={label}
      focusFirst={openFocus === "first"}
      items={[
        ...(organizeMode && onSelectOrganize ? [{
          id: "organize-sidebar", label: formatMessage({ id: "sidebarElectron.groupByMenu.submenuTitle" }), icon: <SidebarSortSourceIcon kind="organize" />,
          submenu: [
            { id: "organize-project", label: formatMessage({ id: "sidebarElectron.flatProjectSidebar.byProject" }), icon: <SidebarSortSourceIcon kind="project" />, checkType: "radio" as const, checked: organizeMode === "project", onClick: () => onSelectOrganize("project") },
            { id: "organize-connection", label: formatMessage({ id: "sidebarElectron.groupByMenu.connection" }), icon: <SidebarSortSourceIcon kind="connection" />, checkType: "radio" as const, checked: organizeMode === "connection", onClick: () => onSelectOrganize("connection") },
            { id: "organize-list", label: formatMessage({ id: "sidebarElectron.flatProjectSidebar.inOneList" }), icon: <SidebarSortSourceIcon kind="list" />, checkType: "radio" as const, checked: organizeMode === "list", onClick: () => onSelectOrganize("list") },
          ],
        }] : []),
        { id: "sort-sidebar", label: formatMessage({ id: section === "projects" ? "sidebarElectron.chatsSortMenu.title" : "sidebar.recents.sort" }), icon: <SidebarSortSourceIcon kind="sort" />, submenu: [
          { id: "sort-updated_at", label: formatMessage({ id: "sidebarElectron.sortMenu.updated" }), icon: <SidebarSortSourceIcon kind="updated" />, checkType: "radio", checked: mode === "updated_at", onClick: () => onSelect("updated_at") },
          { id: "sort-manual", label: formatMessage({ id: "sidebarElectron.sortMenu.manual" }), icon: <SidebarSortSourceIcon kind="manual" />, checkType: "radio", checked: mode === "manual", onClick: () => onSelect("manual") },
        ] },
        ...(section === "chats" && onNewSection ? [{ id: "section-separator", label: "", separator: true }, { id: "new-section", label: formatMessage({ id: "sidebarCustomSections.createSection" }), icon: <SidebarSortSourceIcon kind="new-section" />, onClick: onNewSection }] : []),
      ]} />}
  </>;
};
