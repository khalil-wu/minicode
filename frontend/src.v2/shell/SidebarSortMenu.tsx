import { useRef, useState } from "react";
import { ContextMenu } from "../components/ContextMenu";
import { Tip } from "../components/Tooltip";
import { useI18n } from "../i18n";
import { SidebarSortSourceIcon } from "../lib/sidebar-sort-icons";

export type SidebarSortMode = "manual" | "updated_at";
export type SidebarOrganizeMode = "project" | "connection" | "list";

export const SidebarSortMenu = ({ section, mode, onSelect, organizeMode, onSelectOrganize, onNewSection }: {
  section: "projects" | "chats";
  mode: SidebarSortMode;
  onSelect: (mode: SidebarSortMode) => void;
  organizeMode?: SidebarOrganizeMode;
  onSelectOrganize?: (mode: SidebarOrganizeMode) => void;
  onNewSection?: () => void;
}) => {
  const { formatMessage } = useI18n();
  const trigger = useRef<HTMLButtonElement>(null);
  const [position, setPosition] = useState<{ x: number; y: number } | null>(null);
  const label = formatMessage({ id: section === "projects" ? "sidebarElectron.flatProjectSidebar.projectOptionsLabel" : "sidebarElectron.flatProjectSidebar.chatOptionsLabel" });
  const button = <button ref={trigger} type="button" className="btn-ghost mc-icon-button" aria-label={label}
      aria-haspopup="menu" aria-expanded={position !== null} onClick={event => {
        const bounds = event.currentTarget.getBoundingClientRect();
        setPosition(position ? null : { x: bounds.left, y: bounds.bottom + 4 });
      }}><SidebarSortSourceIcon kind="options" /></button>;
  return <>
    {section === "projects" ? <Tip content={formatMessage({ id: "sidebar.projects.optionsTooltip" })}>{button}</Tip> : button}
    {position && <ContextMenu position={position} anchor={trigger.current!} align="start" onClose={() => setPosition(null)} returnFocusTo={trigger.current!} ariaLabel={label}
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
