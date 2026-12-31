import { useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type CSSProperties, type ReactElement, type ReactNode } from "react";
import {
  DndContext,
  PointerSensor,
  closestCenter,
  pointerWithin,
  useDroppable,
  useSensor,
  useSensors,
  type CollisionDetection,
  type DragEndEvent,
  type DragMoveEvent,
  type DragOverEvent,
} from "@dnd-kit/core";
import { SortableContext, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { archivePaths, newSectionPath, renamePath } from "./SessionRowActionIcons";
import { SidebarNewChatIcon } from "./SidebarNewChatIcon";
import { SidebarSortSourceIcon } from "../lib/sidebar-sort-icons";
import type { SidebarSortMode } from "./SidebarSortMenu";
import { ContextMenu, type ContextMenuItem } from "../components/ContextMenu";
import { desktop, type DesktopContextMenuItem } from "../desktop/runtime";
import type { SidebarSection } from "../protocol/thread-metadata";
import { useI18n } from "../i18n";
import { moveSidebarBefore, type SidebarDragBinding } from "./SidebarSortableList";
import { motion } from "motion/react";
import { useAppStore } from "../stores";
import { useSidebarThreadDrag } from "./sidebar-thread-drag";
import { SidebarDragOverlay } from "./SidebarDragOverlay";
import "./PinnedConversationList.css";
import "./SidebarSectionMenu.css";

const SECTION_ORDER_PREFIX = "sec-order:";
const SECTION_DROP_PREFIX = "sec-drop:";
const SECTION_ITEM_PREFIX = "sec-item:";
const SECTION_ITEM_SEPARATOR = "::";

export const sectionDndOrderId = (sectionId: string) => `${SECTION_ORDER_PREFIX}${sectionId}`;
export const sectionDndDropId = (sectionId: string) => `${SECTION_DROP_PREFIX}${sectionId}`;
export const sectionItemDndId = (sectionId: string, itemKey: string) =>
  `${SECTION_ITEM_PREFIX}${sectionId}${SECTION_ITEM_SEPARATOR}${itemKey}`;

export type ParsedSectionDndId =
  | { kind: "section"; sectionId: string }
  | { kind: "section-drop"; sectionId: string }
  | { kind: "item"; sectionId: string; itemKey: string };

export function parseSectionDndId(rawId: string): ParsedSectionDndId | null {
  if (rawId.startsWith(SECTION_ORDER_PREFIX)) {
    const sectionId = rawId.slice(SECTION_ORDER_PREFIX.length);
    return sectionId ? { kind: "section", sectionId } : null;
  }
  if (rawId.startsWith(SECTION_DROP_PREFIX)) {
    const sectionId = rawId.slice(SECTION_DROP_PREFIX.length);
    return sectionId ? { kind: "section-drop", sectionId } : null;
  }
  if (rawId.startsWith(SECTION_ITEM_PREFIX)) {
    const body = rawId.slice(SECTION_ITEM_PREFIX.length);
    const sep = body.indexOf(SECTION_ITEM_SEPARATOR);
    if (sep <= 0) return null;
    const sectionId = body.slice(0, sep);
    const itemKey = body.slice(sep + SECTION_ITEM_SEPARATOR.length);
    return sectionId && itemKey ? { kind: "item", sectionId, itemKey } : null;
  }
  return null;
}

export type SectionDragOutcome =
  | { type: "reorder-sections"; movedSectionId: string; beforeSectionId: string | null; visibleSectionIds: string[] }
  | { type: "reorder-items"; sectionId: string; movedKey: string; beforeKey: string | null; visibleKeys: string[] }
  | { type: "move-across-sections"; movedKey: string; fromSectionId: string; toSectionId: string; beforeKey: string | null };

export function resolveSectionDragOutcome(params: {
  activeId: string;
  overId: string | null;
  pointerY: number | null;
  overRect: { top: number; height: number } | null;
  sectionIds: string[];
  visibleKeysBySection: Map<string, string[]>;
}): SectionDragOutcome | null {
  const { activeId, overId, pointerY, overRect, sectionIds, visibleKeysBySection } = params;
  if (!overId) return null;
  const active = parseSectionDndId(activeId);
  const over = parseSectionDndId(overId);
  if (!active || !over) return null;
  const isUpperHalf = pointerY !== null && overRect !== null
    ? pointerY < overRect.top + overRect.height / 2
    : true;

  if (active.kind === "section") {
    const targetIndex = sectionIds.indexOf(over.sectionId);
    if (targetIndex < 0) return null;
    const beforeSectionId = isUpperHalf ? over.sectionId : sectionIds[targetIndex + 1] ?? null;
    const next = moveSidebarBefore(sectionIds, active.sectionId, beforeSectionId);
    if (next.every((id, index) => id === sectionIds[index])) return null;
    return {
      type: "reorder-sections",
      movedSectionId: active.sectionId,
      beforeSectionId,
      visibleSectionIds: sectionIds,
    };
  }

  if (active.kind === "item") {
    const sourceKeys = visibleKeysBySection.get(active.sectionId) ?? [];
    if (over.kind === "item" && over.sectionId === active.sectionId) {
      const overIndex = sourceKeys.indexOf(over.itemKey);
      if (overIndex < 0) return null;
      const beforeKey = isUpperHalf ? over.itemKey : sourceKeys[overIndex + 1] ?? null;
      const next = moveSidebarBefore(sourceKeys, active.itemKey, beforeKey);
      if (next.every((key, index) => key === sourceKeys[index])) return null;
      return {
        type: "reorder-items",
        sectionId: active.sectionId,
        movedKey: active.itemKey,
        beforeKey,
        visibleKeys: sourceKeys,
      };
    }
    if (over.sectionId !== active.sectionId) {
      const targetKeys = visibleKeysBySection.get(over.sectionId) ?? [];
      let beforeKey: string | null = null;
      if (over.kind === "item") {
        const overIndex = targetKeys.indexOf(over.itemKey);
        if (overIndex >= 0) {
          beforeKey = isUpperHalf ? over.itemKey : targetKeys[overIndex + 1] ?? null;
        }
      }
      return {
        type: "move-across-sections",
        movedKey: active.itemKey,
        fromSectionId: active.sectionId,
        toSectionId: over.sectionId,
        beforeKey,
      };
    }
  }
  return null;
}

export function SidebarSectionToggle({ label, collapsed, onToggle, binding }: {
  label: string;
  collapsed: boolean;
  onToggle: () => void;
  binding?: SidebarDragBinding;
}) {
  return <button ref={binding?.dragActivatorRef} {...binding?.dragAttributes} type="button"
    className="mc-sidebar-section-toggle" data-app-action-sidebar-section-toggle="" aria-expanded={!collapsed} onClick={onToggle}>
    <span className="mc-sidebar-project-label">{label}</span>
    <svg width={14} height={14} viewBox="0 0 20 21" fill="none" className="mc-sidebar-section-disclosure"
      data-source-icon="Pgyf" aria-hidden="true">
      <path d="M15.2793 7.71101C15.539 7.45131 15.961 7.45131 16.2207 7.71101C16.4804 7.97071 16.4804 8.39272 16.2207 8.65242L10.4707 14.4024C10.211 14.6621 9.78902 14.6621 9.52932 14.4024L3.77932 8.65242L3.69436 8.54792C3.52385 8.28979 3.55205 7.93828 3.77932 7.71101C4.00659 7.48374 4.3581 7.45554 4.61623 7.62605L4.72073 7.71101L10 12.9903L15.2793 7.71101Z"
        fill="currentColor" stroke="currentColor" strokeWidth={0.6} />
    </svg>
  </button>;
}

// vIaS.r uses stable names for built-in sections and the actual name for custom sections.
export function sidebarSectionAttributes(heading: string, collapsed: boolean) {
  return {
    "data-app-action-sidebar-section": "",
    "data-app-action-sidebar-section-heading": heading,
    "data-app-action-sidebar-section-collapsed": String(collapsed),
  };
}

// w3cH.R → zJbv, with content resize disabled. Keep the same rows across
// folds, but defer the first mount when an existing section starts closed.
function SidebarSectionBody({ collapsed, children }: { collapsed: boolean; children: ReactNode }) {
  const reducedMotion = useAppStore(state => state.reducedMotion);
  const [visibility, setVisibility] = useState<"unmounted" | "visible" | "hidden">(collapsed ? "unmounted" : "visible");
  if (!collapsed && visibility !== "visible") setVisibility("visible");

  return <div className="mc-sidebar-section-body" aria-hidden={collapsed}
    ref={node => { if (node) node.inert = collapsed; }}>
    <motion.div initial={false}
      animate={collapsed
        ? { gridTemplateRows: "0fr", opacity: 0, overflow: "hidden" }
        : { height: "auto", gridTemplateRows: "1fr", opacity: 1, overflow: "hidden", transitionEnd: { overflow: "visible" } }}
      transition={{ duration: reducedMotion ? 0 : 0.3, ease: [0.19, 1, 0.22, 1], height: { duration: 0 } }}
      onAnimationComplete={() => { if (collapsed && visibility === "visible") setVisibility("hidden"); }}>
      {visibility !== "unmounted" && <div hidden={collapsed && (reducedMotion || visibility === "hidden")}>
        <div className="mc-sidebar-section-list" data-sidebar-nav-list="">{children}</div>
      </div>}
    </motion.div>
  </div>;
}

export function SidebarSectionFrame({ label, heading = label, collapsed, onToggle, actions, children, className = "", binding, overlay = false, sectionId, dropTarget = false, onContextMenu }: {
  heading?: string;
  label: string;
  collapsed: boolean;
  onToggle: () => void;
  actions?: ReactNode;
  children?: ReactNode;
  className?: string;
  binding?: SidebarDragBinding;
  overlay?: boolean;
  sectionId?: string;
  dropTarget?: boolean;
  onContextMenu?: (event: ReactMouseEvent<HTMLDivElement>) => void;
}) {
  return <section
    aria-label={label}
    {...!overlay && sidebarSectionAttributes(heading, collapsed)}
    data-section-id={sectionId}
    data-section-drop-target={dropTarget || undefined}
    className={`mc-sidebar-section ${className}`}
  >
    <div className="mc-sidebar-project-heading" onContextMenu={onContextMenu}>
      <h2 className="mc-sidebar-section-title">
        <SidebarSectionToggle label={label} collapsed={collapsed} onToggle={onToggle} binding={binding} />
      </h2>
      {!overlay && actions && <div className="mc-sidebar-section-actions">{actions}</div>}
    </div>
    {!overlay && <SidebarSectionBody collapsed={collapsed}>{children}</SidebarSectionBody>}
  </section>;
}

type SectionMenuPoint = { x: number; y: number };
type SectionMenuOpenOptions = {
  focusFirst?: boolean;
  toggle?: boolean;
  anchored?: boolean;
  contextPoint?: SectionMenuPoint;
  returnFocusTo?: HTMLElement;
};

const SortableSectionItemRow = ({
  sectionId,
  itemKey,
  index,
  count,
  dragging,
  reorderDisabled = false,
  renderRow,
  onMove,
}: {
  sectionId: string;
  itemKey: string;
  index: number;
  count: number;
  dragging: boolean;
  reorderDisabled?: boolean;
  renderRow: (binding: SidebarDragBinding) => ReactNode;
  onMove: (offset: number) => void;
}) => {
  const dndId = sectionItemDndId(sectionId, itemKey);
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({
    id: dndId,
    disabled: reorderDisabled,
    data: { kind: "section-item", sectionId, itemKey },
  });
  return (
    <div
      ref={element => { setNodeRef(element); if (element) element.inert = isDragging; }}
      role="listitem"
      aria-posinset={index + 1}
      aria-setsize={count}
      data-sidebar-sort-id={itemKey}
      data-sidebar-sort-scope="section"
      data-section-id={sectionId}
      data-sidebar-sort-dragging={isDragging || undefined}
      style={{ transform: dragging ? undefined : CSS.Translate.toString(transform), transition: dragging ? undefined : transition }}
      {...(reorderDisabled ? {} : listeners)}
      onKeyDown={undefined}
      onPointerDown={event => {
        if (reorderDisabled) return;
        const target = event.target as HTMLElement;
        if (itemKey.startsWith("project:")
          && target.closest(".mc-workspace-group-toggle, .mc-sidebar-section-toggle") !== event.currentTarget.querySelector("button")) return;
        if (!target.closest(".mc-session-action-rail, .mc-workspace-new-session, input")) {
          listeners?.onPointerDown?.(event);
        }
      }}
      onKeyDownCapture={event => {
        if (reorderDisabled || !event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.target !== event.currentTarget.querySelector("button")) return;
        if (event.key === "ArrowUp" || event.key === "ArrowDown") {
          event.preventDefault();
          event.stopPropagation();
          onMove(event.key === "ArrowUp" ? -1 : 1);
        }
      }}
    >
      {renderRow({ dragActivatorRef: setActivatorNodeRef, dragAttributes: attributes })}
    </div>
  );
};

const SortableSectionBlock = ({
  section,
  index,
  count,
  draggingAny,
  draggingItem,
  isDropTarget,
  dropBeforeKey,
  keys,
  collapsed,
  menuOpen,
  onToggle,
  onOpenMenu,
  onNewChat,
  onMoveSection,
  onMoveItem,
  reorderDisabled,
  renderItem,
  menuAriaLabel,
  newChatAriaLabel,
}: {
  section: SidebarSection;
  index: number;
  count: number;
  draggingAny: boolean;
  draggingItem: boolean;
  isDropTarget: boolean;
  dropBeforeKey: string | null | undefined;
  keys: string[];
  collapsed: boolean;
  menuOpen: boolean;
  onToggle: () => void;
  onOpenMenu: (anchor: HTMLElement, options?: SectionMenuOpenOptions) => void;
  onNewChat: () => void;
  onMoveSection: (offset: number) => void;
  onMoveItem: (itemKey: string, offset: number) => void;
  reorderDisabled: boolean;
  renderItem: (section: SidebarSection, key: string, binding?: SidebarDragBinding) => ReactElement | null;
  menuAriaLabel: string;
  newChatAriaLabel: string;
}) => {
  const orderId = sectionDndOrderId(section.id);
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({
    id: orderId,
    data: { kind: "section", sectionId: section.id },
  });
  const { setNodeRef: setDropZoneRef } = useDroppable({
    id: sectionDndDropId(section.id),
    data: { kind: "section-drop", sectionId: section.id },
  });
  const sortableItemIds = useMemo(() => keys.map(key => sectionItemDndId(section.id, key)), [keys, section.id]);

  return (
    <div
      ref={element => { setNodeRef(element); if (element) element.inert = isDragging; }}
      role="listitem"
      aria-posinset={index + 1}
      aria-setsize={count}
      data-sidebar-sort-id={section.id}
      data-sidebar-sort-scope="sections"
      data-sidebar-sort-dragging={isDragging || undefined}
      style={{ transform: draggingAny ? undefined : CSS.Translate.toString(transform), transition: draggingAny ? undefined : transition }}
      {...listeners}
      onKeyDown={undefined}
      onPointerDown={event => {
        const target = event.target as HTMLElement;
        if (target.closest(".mc-sidebar-section-toggle") !== event.currentTarget.querySelector("button")) return;
        listeners?.onPointerDown?.(event);
      }}
      onKeyDownCapture={event => {
        if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.target !== event.currentTarget.querySelector("button")) return;
        if (event.key === "ArrowUp" || event.key === "ArrowDown") {
          event.preventDefault();
          event.stopPropagation();
          onMoveSection(event.key === "ArrowUp" ? -1 : 1);
        }
      }}
    >
      <SidebarSectionFrame
        sectionId={section.id}
        dropTarget={isDropTarget}
        label={section.name}
        collapsed={collapsed}
        onToggle={onToggle}
        className="mc-sidebar-custom-section"
        binding={{ dragActivatorRef: setActivatorNodeRef, dragAttributes: attributes }}
        onContextMenu={event => {
          event.preventDefault();
          event.stopPropagation();
          const trigger = event.currentTarget.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]');
          if (trigger) onOpenMenu(trigger, {
            anchored: false,
            focusFirst: event.button === -1,
            contextPoint: { x: event.clientX, y: event.clientY },
            returnFocusTo: event.target instanceof Element ? event.target.closest("button") ?? trigger : trigger,
          });
        }}
        actions={<>
          <button
            type="button"
            className="mc-icon-button"
            aria-label={menuAriaLabel}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            onPointerDown={event => {
              // MrQ5 → DropdownMenuTrigger opens before mouseup, without focusing the trigger.
              if (event.defaultPrevented || event.button !== 0 || event.ctrlKey) return;
              if (!menuOpen) event.preventDefault();
              onOpenMenu(event.currentTarget, { toggle: true });
            }}
            onClick={event => {
              // Keep activation without a pointer sequence (e.g. assistive technology).
              if (event.detail === 0) onOpenMenu(event.currentTarget, { toggle: true, focusFirst: true });
            }}
            onContextMenu={event => {
              // rmk3 handles the click trigger before the section title's context menu.
              event.preventDefault();
              event.stopPropagation();
              onOpenMenu(event.currentTarget, { contextPoint: { x: event.clientX, y: event.clientY } });
            }}
            onKeyDown={event => {
              // rmk3 → bpnf.yz only intercepts the trigger's own unmodified menu shortcut.
              const contextKey = event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey);
              if (event.defaultPrevented || event.target !== event.currentTarget) return;
              const toggle = event.key === "Enter" || event.key === " ";
              if (!contextKey && !toggle && event.key !== "ArrowDown") return;
              if (contextKey && (event.altKey || event.ctrlKey || event.metaKey)) return;
              event.preventDefault();
              event.stopPropagation();
              const rect = event.currentTarget.getBoundingClientRect();
              onOpenMenu(event.currentTarget, {
                toggle, focusFirst: true,
                contextPoint: contextKey ? { x: rect.left, y: rect.bottom } : undefined,
              });
            }}
          >
            <SidebarSectionMenuIcon kind="options" />
          </button>
          <button
            type="button"
            className="mc-icon-button"
            aria-label={newChatAriaLabel}
            onClick={onNewChat}
          >
            <SidebarNewChatIcon compact />
          </button>
        </>}
      >
        <SortableContext items={sortableItemIds} strategy={verticalListSortingStrategy}>
          <div
            ref={setDropZoneRef}
            role="list"
            aria-label={section.name}
            className="mc-sidebar-sortable-list mc-sidebar-section-drop-zone"
            data-sidebar-sort-list="section"
            data-section-id={section.id}
            data-sidebar-list-dragging={draggingItem || undefined}
          >
            {keys.map((key, itemIndex) => (
              <div key={key} className="mc-pinned-slot" data-index={itemIndex}
                data-sidebar-thread-gap={key.startsWith("thread:") && itemIndex + 1 < keys.length || undefined}>
                {draggingItem && dropBeforeKey === key && <div className="mc-pinned-drop-line" aria-hidden="true" />}
                <SortableSectionItemRow
                  sectionId={section.id}
                  itemKey={key}
                  index={itemIndex}
                  count={keys.length}
                  dragging={draggingItem}
                  reorderDisabled={reorderDisabled}
                  renderRow={itemBinding => renderItem(section, key, itemBinding)}
                  onMove={offset => onMoveItem(key, offset)}
                />
              </div>
            ))}
            {draggingItem && dropBeforeKey === null && <div className="mc-pinned-drop-line mc-pinned-drop-line-end" aria-hidden="true" />}
          </div>
        </SortableContext>
      </SidebarSectionFrame>
    </div>
  );
};

type Props = {
  sections: SidebarSection[];
  visibleItemKeys: (section: SidebarSection) => string[];
  sectionSortMode: (sectionId: string) => SidebarSortMode;
  onSortChange: (section: SidebarSection, mode: SidebarSortMode) => void;
  renderItem: (section: SidebarSection, key: string, binding?: SidebarDragBinding) => ReactElement | null;
  collapsed: Set<string>;
  onToggle: (id: string) => void;
  onNew: (beforeSectionId?: string) => void;
  onEdit: (section: SidebarSection) => void;
  onRemove: (id: string) => void;
  onRead: (section: SidebarSection) => void;
  onArchive: (section: SidebarSection) => void;
  onNewChat: (section: SidebarSection) => void;
  onReorder: (section: SidebarSection | null, moved: string, before: string | null, visible: string[]) => Promise<boolean>;
  onMoveAcrossSections?: (movedKey: string, fromSectionId: string, toSectionId: string, beforeKey: string | null) => Promise<boolean>;
};

function SidebarSectionMenuIcon({ kind }: { kind: "options" | "rename" | "read" | "archive" | "create" | "remove" }) {
  const paths = {
    // ChatGPT 26.1209.32027, pJ → bVeK.l0Y → gsKE.P (754301.797f1fb9d5.js).
    options: <>
      <path d="M3.3375 6.8125c0.65 0 1.1875 0.525 1.1875 1.1875 0 0.6625-0.5375 1.1875-1.1875 1.1875-0.6625 0-1.2-0.525-1.2-1.1875 0-0.6625 0.5375-1.1875 1.2-1.1875z" />
      <path d="M8 6.8125c0.6625 0 1.1875 0.525 1.1875 1.1875 0 0.6625-0.525 1.1875-1.1875 1.1875-0.6625 0-1.1875-0.525-1.1875-1.1875 0-0.6625 0.525-1.1875 1.1875-1.1875z" />
      <path d="M12.6625 6.8125c0.6625 0 1.2 0.525 1.2 1.1875 0 0.6625-0.5375 1.1875-1.2 1.1875-0.65 0-1.1875-0.525-1.1875-1.1875 0-0.6625 0.5375-1.1875 1.1875-1.1875z" />
    </>,
    rename: renamePath,
    read: <path d="M11.5625 4.0375c0.1625-0.2375 0.4875-0.3125 0.725-0.1375 0.25 0.1625 0.3 0.4875 0.1375 0.725l-4.8875 7.1875c-0.2375 0.35-0.7375 0.4-1.0375 0.1l-2.875-2.875c-0.2-0.2125-0.2-0.5375 0-0.75 0.2125-0.2 0.5375-0.2 0.75 0l2.55 2.5625 4.6375-6.8125z" />,
    archive: archivePaths,
    create: newSectionPath,
    remove: <path d="M10.9625 4.3c0.2-0.2125 0.5375-0.2125 0.7375 0 0.2125 0.2 0.2125 0.5375 0 0.7375l-2.9625 2.9625 2.9625 2.9625c0.2125 0.2 0.2125 0.5375 0 0.7375-0.2 0.2125-0.5375 0.2125-0.7375 0l-2.9625-2.9625-2.9625 2.9625c-0.2 0.2125-0.5375 0.2125-0.7375 0-0.2125-0.2-0.2125-0.5375 0-0.7375l2.9625-2.9625-2.9625-2.9625c-0.2125-0.2-0.2125-0.5375 0-0.7375 0.2-0.2125 0.5375-0.2125 0.7375 0l2.9625 2.9625 2.9625-2.9625z" />,
  };
  return <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true" data-source-icon={`section-${kind}`}>{paths[kind]}</svg>;
}

export function SidebarSections(props: Props) {
  const { t, formatMessage, locale } = useI18n();
  const sectionMenuLabel = (sectionName: string) => formatMessage({
    id: "sidebarElectron.customSections.optionsAriaLabel",
    defaultMessage: locale === "zh-CN" ? "{sectionName} 的选项" : "Options for {sectionName}",
  }, { sectionName });
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }));
  const [menu, setMenu] = useState<{
    section: SidebarSection;
    native: boolean;
    x: number;
    y: number;
    anchor?: HTMLElement;
    returnFocusTo?: HTMLElement;
    focusFirst?: boolean;
  } | null>(null);
  const nativeRequest = useRef<AbortController | null>(null);
  useEffect(() => () => nativeRequest.current?.abort(), []);
  const [activeDndId, setActiveDndId] = useState<string | null>(null);
  const threadDrag = useSidebarThreadDrag();
  const [hoverOutcome, setHoverOutcome] = useState<SectionDragOutcome | null>(null);
  const [pendingSectionOrder, setPendingSectionOrder] = useState<string[] | null>(null);
  const [pendingItemOrders, setPendingItemOrders] = useState<Record<string, string[]>>({});

  // pJ.getContextMenuItems supplies both rmk3 presentations and the same action callbacks.
  const sectionItems = (section: SidebarSection, titleContext = false): ContextMenuItem[] => {
    const hasChats = section.item_keys.some(key => key.startsWith("thread:"))
      || props.visibleItemKeys(section).some(key => key.startsWith("project:"));
    // rmk3 uses aria-disabled alone in the title context menu. Its anchored
    // dropdown skips disabled items, including when opened by right-click.
    const chatAction = { disabled: !hasChats, focusableWhenDisabled: titleContext };
    const sortMode = props.sectionSortMode(section.id);
    return [
      { id: "edit-section", label: t("重命名"), icon: <SidebarSectionMenuIcon kind="rename" />, onClick: () => props.onEdit(section) },
      // 946952 ma.getMenuItems → fm.k(gTtB.k): per-section "Sort by" radios,
      // persisted at 509236 bQS8's sidebar-custom-section-sort:<id>.
      { id: "sort-section-chats", label: formatMessage({ id: "sidebar.recents.sort", defaultMessage: "Sort by" }),
        icon: <SidebarSortSourceIcon kind="sort" />, submenu: [
          { id: "sort-section-updated_at", label: formatMessage({ id: "sidebarElectron.sortMenu.updated", defaultMessage: "Last updated" }),
            icon: <SidebarSortSourceIcon kind="updated" />, checkType: "radio", checked: sortMode === "updated_at",
            onClick: () => props.onSortChange(section, "updated_at") },
          { id: "sort-section-manual", label: formatMessage({ id: "sidebarElectron.sortMenu.manual", defaultMessage: "Manual order" }),
            icon: <SidebarSortSourceIcon kind="manual" />, checkType: "radio", checked: sortMode === "manual",
            onClick: () => props.onSortChange(section, "manual") },
        ] },
      { id: "section-chat-actions-separator", label: "", separator: true },
      { id: "mark-section-chats-read", label: t("全部标为已读"), icon: <SidebarSectionMenuIcon kind="read" />, ...chatAction, onClick: () => props.onRead(section) },
      { id: "archive-section-chats", label: t("归档聊天"), icon: <SidebarSectionMenuIcon kind="archive" />, ...chatAction, onClick: () => props.onArchive(section) },
      { id: "remove-section-separator", label: "", separator: true },
      { id: "new-section", label: formatMessage({ id: "sidebarCustomSections.createSection" }), icon: <SidebarSectionMenuIcon kind="create" />, onClick: () => props.onNew(section.id) },
      { id: "remove-section", label: formatMessage({ id: "sidebarElectron.customSections.remove" }), icon: <SidebarSectionMenuIcon kind="remove" />, onClick: () => props.onRemove(section.id) },
    ];
  };

  const openSectionMenu = async (section: SidebarSection, trigger: HTMLElement, options: SectionMenuOpenOptions = {}) => {
    nativeRequest.current?.abort();
    nativeRequest.current = null;
    if (options.toggle && menu?.section.id === section.id) {
      setMenu(null);
      return;
    }
    const { contextPoint, focusFirst } = options;
    const anchor = options.anchored === false ? undefined : trigger;
    const returnFocusTo = options.returnFocusTo ?? trigger;
    // rmk3 → bpnf.tG / bH. The existing preload returns an id or null. Only a
    // context invocation uses Electron, never ordinary clicks or ArrowDown.
    const host = contextPoint && desktop()?.menu;
    if (contextPoint && host && "showContextMenu" in host && typeof host.showContextMenu === "function") {
      const items = sectionItems(section);
      const request = new AbortController();
      nativeRequest.current = request;
      const previous = document.activeElement;
      setMenu({ section, anchor, native: true, ...contextPoint });
      let id: string | null;
      const toNative = (item: ContextMenuItem): DesktopContextMenuItem => ({
        id: item.id, label: item.label, enabled: !item.disabled,
        type: item.separator ? "separator" : item.submenu ? "submenu"
          : item.checkType === "radio" ? "radio" : item.checkType === "checkbox" ? "checkbox" : undefined,
        ...(item.checkType ? { checked: Boolean(item.checked) } : {}),
        ...(item.submenu ? { submenu: item.submenu.map(toNative) } : {}),
      });
      const findItem = (entries: ContextMenuItem[], target: string | null): ContextMenuItem | undefined => {
        for (const entry of entries) {
          if (entry.id === target) return entry;
          const nested = entry.submenu ? findItem(entry.submenu, target) : undefined;
          if (nested) return nested;
        }
        return undefined;
      };
      try {
        id = await host.showContextMenu(items.map(toNative), contextPoint);
      } catch (error) {
        if (!request.signal.aborted) console.error("Context menu preparation failed", error);
        return;
      } finally {
        if (!request.signal.aborted) {
          nativeRequest.current = null;
          setMenu(null);
        }
      }
      if (request.signal.aborted || !trigger.isConnected) return;
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
      const chosen = findItem(items, id);
      if (chosen && !chosen.disabled) chosen.onClick?.();
      return;
    }
    const rect = trigger.getBoundingClientRect();
    setMenu({
      section, anchor, returnFocusTo, focusFirst, native: false,
      x: !anchor && contextPoint ? contextPoint.x + 3 : rect.left,
      y: !anchor && contextPoint ? contextPoint.y + 1 : rect.bottom + 4,
    });
  };

  const canonicalSectionIds = useMemo(() => props.sections.map(section => section.id), [props.sections]);
  const orderedSectionIds = useMemo(() => (
    pendingSectionOrder
    && pendingSectionOrder.length === canonicalSectionIds.length
    && canonicalSectionIds.every(id => pendingSectionOrder.includes(id))
      ? pendingSectionOrder
      : canonicalSectionIds
  ), [canonicalSectionIds, pendingSectionOrder]);

  const sectionsById = useMemo(() => new Map(props.sections.map(section => [section.id, section])), [props.sections]);
  const visibleKeysBySection = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const section of props.sections) {
      const canonical = props.visibleItemKeys(section);
      const pending = pendingItemOrders[section.id];
      const effective = pending && pending.length === canonical.length && canonical.every(key => pending.includes(key))
        ? pending
        : canonical;
      map.set(section.id, effective);
    }
    return map;
  }, [props, pendingItemOrders]);

  const activeParsed = activeDndId ? parseSectionDndId(activeDndId) : null;
  const draggingItem = activeParsed?.kind === "item";
  const draggingSection = activeParsed?.kind === "section";

  const collisionDetection: CollisionDetection = args => {
    const active = parseSectionDndId(String(args.active.id));
    if (active?.kind === "section") {
      const onlySections = args.droppableContainers.filter(container => String(container.id).startsWith(SECTION_ORDER_PREFIX));
      return closestCenter({ ...args, droppableContainers: onlySections });
    }
    if (active?.kind === "item") {
      const pointerMatches = pointerWithin(args);
      const itemHit = pointerMatches.find(entry => String(entry.id).startsWith(SECTION_ITEM_PREFIX));
      if (itemHit) return [itemHit];
      const dropHit = pointerMatches.find(entry => String(entry.id).startsWith(SECTION_DROP_PREFIX));
      if (dropHit) return [dropHit];
      const orderHit = pointerMatches.find(entry => String(entry.id).startsWith(SECTION_ORDER_PREFIX));
      if (orderHit) return [orderHit];
      const itemAndDropContainers = args.droppableContainers.filter(container => {
        const id = String(container.id);
        return id.startsWith(SECTION_ITEM_PREFIX) || id.startsWith(SECTION_DROP_PREFIX);
      });
      return closestCenter({ ...args, droppableContainers: itemAndDropContainers.length ? itemAndDropContainers : args.droppableContainers });
    }
    return closestCenter(args);
  };

  const computeOutcome = (event: DragMoveEvent | DragOverEvent | DragEndEvent): SectionDragOutcome | null => {
    const over = event.over;
    if (!over) return null;
    const translated = event.active.rect.current.translated;
    const activator = event.activatorEvent;
    const pointerY = activator && "clientY" in activator
      ? Number(activator.clientY) + event.delta.y
      : translated
        ? translated.top + translated.height / 2
        : null;
    return resolveSectionDragOutcome({
      activeId: String(event.active.id),
      overId: String(over.id),
      pointerY,
      overRect: over.rect,
      sectionIds: orderedSectionIds,
      visibleKeysBySection,
    });
  };

  const commitSectionReorder = async (movedSectionId: string, beforeSectionId: string | null) => {
    const next = moveSidebarBefore(orderedSectionIds, movedSectionId, beforeSectionId);
    if (next.every((id, index) => id === orderedSectionIds[index])) return;
    setPendingSectionOrder(next);
    try {
      await props.onReorder(null, movedSectionId, beforeSectionId, orderedSectionIds);
    } finally {
      setPendingSectionOrder(current => current === next ? null : current);
    }
  };

  const commitItemReorder = async (sectionId: string, movedKey: string, beforeKey: string | null) => {
    const section = sectionsById.get(sectionId);
    const currentKeys = visibleKeysBySection.get(sectionId) ?? [];
    if (!section || props.sectionSortMode(section.id) !== "manual") return;
    const next = moveSidebarBefore(currentKeys, movedKey, beforeKey);
    if (next.every((key, index) => key === currentKeys[index])) return;
    setPendingItemOrders(previous => ({ ...previous, [sectionId]: next }));
    try {
      await props.onReorder(section, movedKey, beforeKey, currentKeys);
    } finally {
      setPendingItemOrders(previous => {
        if (previous[sectionId] !== next) return previous;
        const copy = { ...previous };
        delete copy[sectionId];
        return copy;
      });
    }
  };

  if (props.sections.length === 0) return null;

  const menuWidth = menu?.anchor ? 172 : 180;
  const sortableSectionIds = orderedSectionIds.map(sectionDndOrderId);
  const overlayNode = (() => {
    if (!activeParsed) return null;
    if (activeParsed.kind === "section") {
      const section = sectionsById.get(activeParsed.sectionId);
      if (!section) return null;
      return (
        <SidebarSectionFrame
          sectionId={section.id}
          label={section.name}
          collapsed={props.collapsed.has(`section:${section.id}`)}
          onToggle={() => {}}
          className="mc-sidebar-custom-section"
          overlay
        />
      );
    }
    if (activeParsed.kind === "item") {
      const section = sectionsById.get(activeParsed.sectionId);
      if (!section) return null;
      return props.renderItem(section, activeParsed.itemKey);
    }
    return null;
  })();

  return <>
    <DndContext
      sensors={sensors}
      collisionDetection={collisionDetection}
      onDragStart={event => {
        threadDrag.start(event);
        nativeRequest.current?.abort();
        setActiveDndId(String(event.active.id));
        setHoverOutcome(null);
        setMenu(null);
      }}
      onDragMove={event => setHoverOutcome(threadDrag.outsideSidebar(event) ? null : computeOutcome(event))}
      onDragOver={event => setHoverOutcome(threadDrag.outsideSidebar(event) ? null : computeOutcome(event))}
      onDragCancel={() => {
        threadDrag.cancel();
        setActiveDndId(null);
        setHoverOutcome(null);
      }}
      onDragEnd={event => {
        const outcome = threadDrag.outsideSidebar(event, true) ? null : computeOutcome(event);
        setActiveDndId(null);
        setHoverOutcome(null);
        if (!outcome) return;
        if (outcome.type === "reorder-sections") {
          void commitSectionReorder(outcome.movedSectionId, outcome.beforeSectionId);
        } else if (outcome.type === "reorder-items") {
          void commitItemReorder(outcome.sectionId, outcome.movedKey, outcome.beforeKey);
        } else if (outcome.type === "move-across-sections") {
          void props.onMoveAcrossSections?.(outcome.movedKey, outcome.fromSectionId, outcome.toSectionId, outcome.beforeKey);
        }
      }}
    >
      <SortableContext items={sortableSectionIds} strategy={verticalListSortingStrategy}>
        <div
          role="list"
          aria-label={t("移动到分组")}
          className="mc-sidebar-sortable-list"
          data-sidebar-sort-list="sections"
          data-sidebar-drag-selection={threadDrag.batch?.length}
          data-sidebar-list-dragging={draggingSection || undefined}
        >
          {orderedSectionIds.map((sectionId, index) => {
            const section = sectionsById.get(sectionId);
            if (!section) return null;
            const keys = visibleKeysBySection.get(sectionId) ?? [];
            const collapsed = props.collapsed.has(`section:${section.id}`);
            const sectionDropBefore = draggingSection
              && hoverOutcome?.type === "reorder-sections"
              && hoverOutcome.beforeSectionId === section.id;
            const isCrossSectionDropTarget = draggingItem
              && hoverOutcome?.type === "move-across-sections"
              && hoverOutcome.toSectionId === section.id;
            const itemDropBeforeKey = draggingItem && hoverOutcome
              ? hoverOutcome.type === "reorder-items" && hoverOutcome.sectionId === section.id
                ? hoverOutcome.beforeKey
                : hoverOutcome.type === "move-across-sections" && hoverOutcome.toSectionId === section.id
                  ? hoverOutcome.beforeKey
                  : undefined
              : undefined;
            return (
              <div key={section.id} className="mc-pinned-slot" data-index={index}>
                {sectionDropBefore && <div className="mc-pinned-drop-line" aria-hidden="true" />}
                <SortableSectionBlock
                  section={section}
                  index={index}
                  count={orderedSectionIds.length}
                  draggingAny={draggingSection}
                  draggingItem={draggingItem}
                  isDropTarget={isCrossSectionDropTarget}
                  dropBeforeKey={itemDropBeforeKey}
                  keys={keys}
                  collapsed={collapsed}
                  menuOpen={menu?.section.id === section.id && !!menu.anchor}
                  onToggle={() => props.onToggle(`section:${section.id}`)}
                  onOpenMenu={(anchor, options) => { void openSectionMenu(section, anchor, options); }}
                  onNewChat={() => props.onNewChat(section)}
                  onMoveSection={offset => {
                    const target = index + offset;
                    if (target < 0 || target >= orderedSectionIds.length) return;
                    void commitSectionReorder(section.id, offset < 0 ? orderedSectionIds[target] : orderedSectionIds[target + 1] ?? null);
                  }}
                  onMoveItem={(itemKey, offset) => {
                    if (props.sectionSortMode(section.id) !== "manual") return;
                    const current = keys.indexOf(itemKey);
                    const target = current + offset;
                    if (current < 0 || target < 0 || target >= keys.length) return;
                    void commitItemReorder(section.id, itemKey, offset < 0 ? keys[target] : keys[target + 1] ?? null);
                  }}
                  reorderDisabled={props.sectionSortMode(section.id) !== "manual"}
                  renderItem={props.renderItem}
                  menuAriaLabel={sectionMenuLabel(section.name)}
                  newChatAriaLabel={t("在 {name} 中新建聊天", { name: section.name })}
                />
              </div>
            );
          })}
          {draggingSection && hoverOutcome?.type === "reorder-sections" && hoverOutcome.beforeSectionId === null && (
            <div className="mc-pinned-drop-line mc-pinned-drop-line-end" aria-hidden="true" />
          )}
        </div>
      </SortableContext>
      <SidebarDragOverlay scope={draggingItem ? "section" : "sections"} batch={threadDrag.batch}
        thread={draggingItem && activeParsed.itemKey.startsWith("thread:")}>
        {overlayNode}
      </SidebarDragOverlay>
    </DndContext>
    {menu && !menu.native && <ContextMenu position={menu} anchor={menu.anchor} returnFocusTo={menu.returnFocusTo} onClose={() => setMenu(null)}
      className="mc-sidebar-section-menu" side={menu.anchor ? "bottom" : "right"} align="start" alignOffset={0} focusFirst={menu.focusFirst}
      itemFontSize="13px"
      style={{
        width: menuWidth,
        minWidth: menuWidth,
        padding: 6,
        borderRadius: 16,
        fontSize: 16,
        translate: menu.anchor ? "1px -1px" : undefined,
        "--radius-md": "12px",
      } as CSSProperties}
      ariaLabel={sectionMenuLabel(menu.section.name)} items={sectionItems(menu.section, !menu.anchor)} />}
  </>;
}
