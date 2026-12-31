import { useImperativeHandle, useRef, useState, type MouseEvent, type Ref } from "react";
import manualIcon from "../../public/apps/sidebar-manual.svg?raw";
import updatedIcon from "../../public/apps/sidebar-updated.svg?raw";
import { desktop } from "../desktop/runtime";
import { prepareNativeMenu, SidebarNativeMenu, type SidebarMenuItem } from "./SidebarNativeMenu";
import { ContextMenu, type ContextMenuItem } from "../components/ContextMenu";
import { isImeComposingEvent } from "../hooks/useFocusTrap";
import { useI18n } from "../i18n";
import { Sliders } from "../lib/codex-source-icons";
import { FoldVertical, Pin, UnfoldVertical } from "../lib/icons";
import { SidebarSortSourceIcon } from "../lib/sidebar-sort-icons";
import "./SidebarSortMenu.css";

export type SidebarSortMode = "manual" | "updated_at";
export type SidebarOrganizeMode = "project" | "connection" | "list";

export type SidebarSortContext = (event: MouseEvent<HTMLDivElement>) => void;

type ContextOpening = {
  anchor: HTMLElement;
  position: { x: number; y: number };
  keyboard: boolean;
  native: ReturnType<typeof prepareNativeMenu>;
};

type SidebarSortMenuProps = {
  contextRef?: Ref<SidebarSortContext>;
  section: "projects" | "connections" | "chats" | "pinned";
  triggerRef?: Ref<HTMLButtonElement>;
  organizeOnly?: boolean;
  mode: SidebarSortMode;
  onSelect: (mode: SidebarSortMode) => void;
  organizeMode?: SidebarOrganizeMode;
  onSelectOrganize?: (mode: SidebarOrganizeMode) => void;
  onNewSection?: () => void;
  showProjectChats?: boolean;
  onToggleProjectChats?: () => void;
  showArchivedChats?: boolean;
  onToggleArchivedChats?: () => void;
  showScheduledRuns?: boolean;
  onToggleScheduledRuns?: () => void;
  visibleSections?: { pinned: boolean; projects: boolean; hiddenSections: readonly string[] } | null;
  customSections?: readonly { id: string; name: string }[];
  onToggleSection?: (key: "pinned" | "projects") => void;
  onToggleCustomSection?: (id: string) => void;
  collapseAction?: { label: string; expanded: boolean; onClick: () => void } | null;
};

export const SidebarSortMenu = ({
  section, mode, onSelect, contextRef, triggerRef, organizeOnly = false, organizeMode, onSelectOrganize, onNewSection,
  showProjectChats, onToggleProjectChats, showArchivedChats = false, onToggleArchivedChats,
  showScheduledRuns = true, onToggleScheduledRuns, visibleSections, customSections, onToggleSection, onToggleCustomSection,
  collapseAction,
}: SidebarSortMenuProps) => {
  const { formatMessage, locale } = useI18n();
  const trigger = useRef<HTMLButtonElement>(null);
  useImperativeHandle(triggerRef, () => trigger.current!, []);
  const [opening, setOpening] = useState<"pointer" | "first" | "last" | ContextOpening | null>(null);
  const label = section === "connections" ? formatMessage({
    id: "sidebarElectron.flatProjectSidebar.connectionOptionsLabel",
    defaultMessage: locale === "zh-CN" ? "连接侧边栏选项" : "Connection sidebar options",
  }) : formatMessage({ id: {
    projects: "sidebarElectron.flatProjectSidebar.projectOptionsLabel",
    chats: "sidebarElectron.flatProjectSidebar.chatOptionsLabel",
    pinned: "sidebarElectron.pinnedThreads.optionsLabel",
  }[section] });
  // gTtB.k supplies the same radios directly in Pinned and inside Sort elsewhere.
  const sortItems: SidebarMenuItem[] = [
    { id: "sort-updated_at", label: formatMessage({ id: "sidebarElectron.sortMenu.updated" }), icon: <SidebarSortSourceIcon kind="updated" />,
      nativeIcon: updatedIcon, checkType: "radio", checked: mode === "updated_at", onClick: () => onSelect("updated_at") },
    { id: "sort-manual", label: formatMessage({ id: "sidebarElectron.sortMenu.manual" }), icon: <SidebarSortSourceIcon kind="manual" />,
      nativeIcon: manualIcon, checkType: "radio", checked: mode === "manual", onClick: () => onSelect("manual") },
  ];

  // s3as.l → gTtB.p. In the Projects destination these radios are the menu.
  const organizeItems: ContextMenuItem[] = organizeMode && onSelectOrganize ? [
    { id: "organize-project", label: formatMessage({ id: "sidebarElectron.flatProjectSidebar.byProject" }), icon: <SidebarSortSourceIcon kind="project" />, checkType: "radio", checked: organizeMode === "project", onClick: () => onSelectOrganize("project") },
    { id: "organize-connection", label: formatMessage({ id: "sidebarElectron.groupByMenu.connection" }), icon: <SidebarSortSourceIcon kind="connection" />, checkType: "radio", checked: organizeMode === "connection", onClick: () => onSelectOrganize("connection") },
    { id: "organize-list", label: formatMessage({ id: "sidebarElectron.flatProjectSidebar.inOneList" }), icon: <SidebarSortSourceIcon kind="list" />, checkType: "radio", checked: organizeMode === "list", onClick: () => onSelectOrganize("list") },
  ] : [];

  // w3cH.R asks the Pinned trigger for the same items on a title context click.
  const context = typeof opening === "object" ? opening : null;
  const showNative = section === "pinned" ? desktop()?.menu?.showContextMenu : undefined;
  const openContext = (anchor: HTMLElement, position: ContextOpening["position"], keyboard: boolean) => {
    if (anchor === trigger.current && !showNative) {
      setOpening(keyboard ? "first" : "pointer");
      return;
    }
    setOpening({ anchor, position, keyboard, native: showNative ? prepareNativeMenu(sortItems) : null });
  };
  useImperativeHandle(contextRef, () => event => {
    if (event.defaultPrevented || section !== "pinned" || !trigger.current) return;
    event.preventDefault();
    event.stopPropagation();
    const anchor = event.target instanceof Element ? event.target.closest("button") : null;
    openContext(anchor ?? trigger.current, { x: event.clientX, y: event.clientY }, event.button === -1);
  });

  // ZmyD → eJrd. The non-Pages Show submenu has no leading icons on its checkboxes.
  const showItems: ContextMenuItem[] = [];
  if (section === "chats" && organizeMode === "project" && onToggleProjectChats) {
    showItems.push({
      id: "recents-show-projects", label: formatMessage({ id: "sidebar.recents.showProjectChats" }),
      checkType: "checkbox", checked: showProjectChats ?? true, closeOnSelect: false, onClick: onToggleProjectChats,
    });
  }

  // 49173: 946952.es clears artifact filters and visible sections for the
  // archived view. Keep Show open so the same checkbox can restore recents.
  if (section === "chats" && !showArchivedChats && onToggleScheduledRuns) {
    showItems.push({
      id: "recents-scheduled-runs", label: formatMessage({ id: "sidebar.recents.scheduledRuns", defaultMessage: "Scheduled runs" }),
      checkType: "checkbox", checked: showScheduledRuns, closeOnSelect: false, onClick: onToggleScheduledRuns,
    });
  }

  if (section === "chats" && onToggleArchivedChats) {
    showItems.push({
      id: "recents-show-archived", label: formatMessage({ id: "sidebar.recents.showArchivedChats" }),
      checkType: "checkbox", checked: showArchivedChats, closeOnSelect: false, onClick: onToggleArchivedChats,
    });
  }

  // 509236 O9OD.j: Show sections is a sibling submenu of Show with Pinned,
  // Projects and one checkbox per custom section.
  const showSectionsItems: ContextMenuItem[] = [];
  if (section === "chats" && !showArchivedChats && visibleSections && onToggleSection) {
    showSectionsItems.push(
      { id: "section-pinned", label: formatMessage({ id: "sidebar.recents.sections.pinned" }), icon: <Pin size={16} aria-hidden="true" />,
        checkType: "checkbox", checked: visibleSections.pinned, closeOnSelect: false, onClick: () => onToggleSection("pinned") },
      { id: "section-projects", label: formatMessage({ id: "sidebar.recents.sections.projects", defaultMessage: "Projects" }), icon: <SidebarSortSourceIcon kind="project" />,
        checkType: "checkbox", checked: visibleSections.projects, closeOnSelect: false, onClick: () => onToggleSection("projects") },
    );
    if (customSections && customSections.length > 0 && onToggleCustomSection) {
      showSectionsItems.push({ id: "custom-sections-separator", label: "", separator: true });
      for (const customSection of customSections) {
        showSectionsItems.push({
          id: `section-custom-${customSection.id}`, label: customSection.name, icon: <SidebarSortSourceIcon kind="list" />,
          checkType: "checkbox", checked: !visibleSections.hiddenSections.includes(customSection.id), closeOnSelect: false,
          onClick: () => onToggleCustomSection(customSection.id),
        });
      }
    }
  }
  const collapseItems: ContextMenuItem[] = section !== "chats" && collapseAction ? [{
    id: `collapse-all-${section}`, label: collapseAction.label,
    icon: collapseAction.expanded ? <FoldVertical size={16} aria-hidden="true" /> : <UnfoldVertical size={16} aria-hidden="true" />,
    onClick: collapseAction.onClick,
  }] : [];

  const button = <button ref={trigger} type="button" className="mc-icon-button mc-sidebar-sort-trigger" aria-label={label}
    aria-haspopup="menu" aria-expanded={opening !== null && (!context || context.anchor === trigger.current)}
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
      if (section === "pinned" && !event.altKey && !event.ctrlKey && !event.metaKey
        && (event.key === "ContextMenu" || event.key === "F10" && event.shiftKey)) {
        event.preventDefault();
        event.stopPropagation();
        const rect = event.currentTarget.getBoundingClientRect();
        openContext(event.currentTarget, { x: rect.left, y: rect.bottom }, true);
        return;
      }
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
    }}><Sliders aria-hidden="true" data-sidebar-source-icon="options" /></button>;

  if (context) return <>
    {button}
    {context.native && showNative
      ? <SidebarNativeMenu anchor={context.anchor} position={context.position} show={showNative} menu={context.native} onClose={() => setOpening(null)} />
      : <ContextMenu pointAnchor position={context.position} returnFocusTo={context.anchor} focusFirst={context.keyboard}
          ariaLabel={label} className="mc-sidebar-sort-menu" items={sortItems} onClose={() => setOpening(null)} />}
  </>;

  return <>
    {button}
    {opening && <ContextMenu position={{ x: 0, y: 0 }} anchor={trigger.current!} align={section === "pinned" ? "end" : "start"} onClose={() => setOpening(null)}
      ariaLabel={label} initialFocus={opening === "last" ? "last" : "first"} escapeBehavior="back"
      compactDropdown={opening === "pointer" ? "pointer" : "keyboard"} className="mc-sidebar-sort-menu"
      items={section === "pinned" ? sortItems : organizeOnly ? organizeItems : [
        ...(organizeItems.length ? [{
          id: "organize-sidebar", label: formatMessage({ id: "sidebarElectron.groupByMenu.submenuTitle" }), icon: <SidebarSortSourceIcon kind="organize" />,
          submenu: organizeItems,
        }] : []),
        ...(section === "chats" && showArchivedChats ? [] : [{ id: "sort-sidebar", label: formatMessage({ id: section === "chats" ? "sidebar.recents.sort" : "sidebarElectron.chatsSortMenu.title" }), icon: <SidebarSortSourceIcon kind="sort" />, submenu: sortItems }]),
        ...collapseItems,
        ...(showItems.length ? [{
          id: "recents-show", label: formatMessage({ id: "sidebar.recents.show" }),
          icon: <SidebarSortSourceIcon kind="show" />, submenu: showItems,
        }] : []),
        ...(showSectionsItems.length ? [{
          id: "show-sections", label: formatMessage({ id: "sidebar.recents.showSections", defaultMessage: "Show sections" }),
          icon: <SidebarSortSourceIcon kind="show" />, submenu: showSectionsItems,
        }] : []),
        ...(section === "chats" && onNewSection ? [{ id: "section-separator", label: "", separator: true }, { id: "new-section", label: formatMessage({ id: "sidebarCustomSections.createSection" }), icon: <SidebarSortSourceIcon kind="new-section" />, onClick: onNewSection }] : []),
      ]} />}
  </>;
};
