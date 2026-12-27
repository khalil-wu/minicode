import { useRef, useState } from "react";
import { ContextMenu, type ContextMenuItem } from "../components/ContextMenu";
import { Tip } from "../components/Tooltip";
import { isImeComposingEvent } from "../hooks/useFocusTrap";
import { useI18n } from "../i18n";
import { SidebarSortSourceIcon } from "../lib/sidebar-sort-icons";
import "./SidebarSortMenu.css";

export type SidebarSortMode = "manual" | "updated_at";
export type SidebarOrganizeMode = "project" | "connection" | "list";

type SidebarSortMenuProps = {
  section: "projects" | "chats";
  mode: SidebarSortMode;
  onSelect: (mode: SidebarSortMode) => void;
  organizeMode?: SidebarOrganizeMode;
  onSelectOrganize?: (mode: SidebarOrganizeMode) => void;
  onNewSection?: () => void;
  showProjectChats?: boolean;
  onToggleProjectChats?: () => void;
  showArchivedChats?: boolean;
  onToggleArchivedChats?: () => void;
};

export const SidebarSortMenu = ({
  section, mode, onSelect, organizeMode, onSelectOrganize, onNewSection,
  showProjectChats, onToggleProjectChats, showArchivedChats = false, onToggleArchivedChats,
}: SidebarSortMenuProps) => {
  const { formatMessage } = useI18n();
  const trigger = useRef<HTMLButtonElement>(null);
  const [opening, setOpening] = useState<"pointer" | "first" | "last" | null>(null);
  const label = formatMessage({ id: section === "projects" ? "sidebarElectron.flatProjectSidebar.projectOptionsLabel" : "sidebarElectron.flatProjectSidebar.chatOptionsLabel" });

  // ZmyD → eJrd. The non-Pages Show submenu has no leading icons on its checkboxes.
  const showItems: ContextMenuItem[] = [];
  if (section === "chats" && organizeMode === "project" && onToggleProjectChats) {
    showItems.push({
      id: "recents-show-projects", label: formatMessage({ id: "sidebar.recents.showProjectChats" }),
      checkType: "checkbox", checked: showProjectChats ?? true, closeOnSelect: false, onClick: onToggleProjectChats,
    });
  }

  if (section === "chats" && onToggleArchivedChats) {
    showItems.push({
      id: "recents-show-archived", label: formatMessage({ id: "sidebar.recents.showArchivedChats" }),
      checkType: "checkbox", checked: showArchivedChats, closeOnSelect: false, onClick: onToggleArchivedChats,
    });
  }

  const button = <button ref={trigger} type="button" className="btn-ghost mc-icon-button mc-sidebar-sort-trigger" aria-label={label}
    aria-haspopup="menu" aria-expanded={opening !== null}
    onPointerDown={event => {
      if (event.button !== 0 || event.ctrlKey) return;
      if (opening) setOpening(null);
      else {
        event.preventDefault();
        setOpening("pointer");
      }
    }}
    onKeyDown={event => {
      if (isImeComposingEvent(event)) {
        if (event.key === "Escape") event.stopPropagation();
        return;
      }
      if (event.defaultPrevented) return;
      if (!["Enter", " ", "ArrowDown", "ArrowUp"].includes(event.key)) return;
      event.preventDefault();
      event.stopPropagation();
      if (opening) {
        if (event.key === "Enter" || event.key === " ") setOpening(null);
      } else setOpening(event.key === "ArrowUp" ? "last" : "first");
    }}
    onClick={event => {
      // Pointer activation is owned by pointerdown, as in the source menu.
      // A detail-less click remains the jsdom/programmatic keyboard fallback.
      if (event.detail !== 0) return;
      if (opening) setOpening(null);
      else setOpening("first");
    }}><SidebarSortSourceIcon kind="options" /></button>;

  return <>
    {section === "projects" ? <Tip content={formatMessage({ id: "sidebar.projects.optionsTooltip" })}>{button}</Tip> : button}
    {opening && <ContextMenu position={{ x: 0, y: 0 }} anchor={trigger.current!} align="start" onClose={() => setOpening(null)}
      ariaLabel={label} initialFocus={opening === "last" ? "last" : "first"} escapeBehavior="back"
      compactDropdown={opening === "pointer" ? "pointer" : "keyboard"} className="mc-sidebar-sort-menu"
      items={[
        ...(organizeMode && onSelectOrganize ? [{
          id: "organize-sidebar", label: formatMessage({ id: "sidebarElectron.groupByMenu.submenuTitle" }), icon: <SidebarSortSourceIcon kind="organize" />,
          submenu: [
            { id: "organize-project", label: formatMessage({ id: "sidebarElectron.flatProjectSidebar.byProject" }), icon: <SidebarSortSourceIcon kind="project" />, checkType: "radio" as const, checked: organizeMode === "project", onClick: () => onSelectOrganize("project") },
            { id: "organize-connection", label: formatMessage({ id: "sidebarElectron.groupByMenu.connection" }), icon: <SidebarSortSourceIcon kind="connection" />, checkType: "radio" as const, checked: organizeMode === "connection", onClick: () => onSelectOrganize("connection") },
            { id: "organize-list", label: formatMessage({ id: "sidebarElectron.flatProjectSidebar.inOneList" }), icon: <SidebarSortSourceIcon kind="list" />, checkType: "radio" as const, checked: organizeMode === "list", onClick: () => onSelectOrganize("list") },
          ],
        }] : []),
        ...(section === "chats" && showArchivedChats ? [] : [{ id: "sort-sidebar", label: formatMessage({ id: section === "projects" ? "sidebarElectron.chatsSortMenu.title" : "sidebar.recents.sort" }), icon: <SidebarSortSourceIcon kind="sort" />, submenu: [
          { id: "sort-updated_at", label: formatMessage({ id: "sidebarElectron.sortMenu.updated" }), icon: <SidebarSortSourceIcon kind="updated" />, checkType: "radio" as const, checked: mode === "updated_at", onClick: () => onSelect("updated_at") },
          { id: "sort-manual", label: formatMessage({ id: "sidebarElectron.sortMenu.manual" }), icon: <SidebarSortSourceIcon kind="manual" />, checkType: "radio" as const, checked: mode === "manual", onClick: () => onSelect("manual") },
        ] }]),
        ...(showItems.length ? [{
          id: "recents-show", label: formatMessage({ id: "sidebar.recents.show" }),
          icon: <SidebarSortSourceIcon kind="show" />, submenu: showItems,
        }] : []),
        ...(section === "chats" && onNewSection ? [{ id: "section-separator", label: "", separator: true }, { id: "new-section", label: formatMessage({ id: "sidebarCustomSections.createSection" }), icon: <SidebarSortSourceIcon kind="new-section" />, onClick: onNewSection }] : []),
      ]} />}
  </>;
};
