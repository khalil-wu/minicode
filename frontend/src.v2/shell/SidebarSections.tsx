import { useMemo, useState, type ReactElement, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  DndContext,
  DragOverlay,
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
import { MoreHorizontal, Plus, SquarePen } from "../lib/icons";
import { ContextMenu } from "../components/ContextMenu";
import type { SidebarSection } from "../protocol/thread-metadata";
import { useI18n } from "../i18n";
import { moveSidebarBefore, type SidebarDragBinding } from "./SidebarSortableList";
import { useProcessDisclosure } from "../agent-loop/components/useProcessDisclosure";
import "./PinnedConversationList.css";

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

export function SidebarSectionFrame({ label, collapsed, onToggle, actions, children, className = "", binding, overlay = false, sectionId, dropTarget = false }: {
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
}) {
  const { t } = useI18n();
  const isRecentsSection = className.split(/\s+/).includes("mc-sidebar-recents");
  // The same persisted collapsed flag owns rendering and keyboard navigation.
  const { mounted, element } = useProcessDisclosure(!collapsed, true);
  return <section
    aria-label={label}
    data-section-id={sectionId}
    data-section-drop-target={dropTarget || undefined}
    className={`mc-sidebar-section ${className}`}
  >
    <div className="mc-sidebar-project-heading">
      <button ref={binding?.dragActivatorRef} {...binding?.dragAttributes} type="button"
        className="mc-sidebar-section-toggle" aria-expanded={!collapsed} onClick={onToggle}>
        <span className="mc-sidebar-project-label">{label}</span>
        <svg width={14} height={14} viewBox="0 0 20 21" fill="none" className="mc-sidebar-section-disclosure"
          data-collapsed={collapsed || undefined} data-source-icon="Yakm" aria-hidden="true">
          <path d="M15.2793 7.71101C15.539 7.45131 15.961 7.45131 16.2207 7.71101C16.4804 7.97071 16.4804 8.39272 16.2207 8.65242L10.4707 14.4024C10.211 14.6621 9.78902 14.6621 9.52932 14.4024L3.77932 8.65242L3.69436 8.54792C3.52385 8.28979 3.55205 7.93828 3.77932 7.71101C4.00659 7.48374 4.3581 7.45554 4.61623 7.62605L4.72073 7.71101L10 12.9903L15.2793 7.71101Z"
            fill="currentColor" stroke="currentColor" strokeWidth={0.6} />
        </svg>
      </button>
      {!overlay && (actions || isRecentsSection) && (
        <div className="mc-sidebar-section-actions">
          {actions}
          {isRecentsSection && (
            <button
              type="button"
              className="btn-ghost mc-icon-button"
              aria-label={t("新聊天")}
              title={t("新聊天")}
              onClick={() => window.dispatchEvent(new Event("new-conversation"))}
            >
              <SquarePen size={15} aria-hidden="true" />
            </button>
          )}
        </div>
      )}
    </div>
    {!overlay && mounted && <div ref={element} className="mc-sidebar-section-body" aria-hidden={collapsed}>
      <div className="mc-sidebar-section-list">{children}</div>
    </div>}
  </section>;
}

const SortableSectionItemRow = ({
  sectionId,
  itemKey,
  index,
  count,
  dragging,
  renderRow,
  onMove,
}: {
  sectionId: string;
  itemKey: string;
  index: number;
  count: number;
  dragging: boolean;
  renderRow: (binding: SidebarDragBinding) => ReactNode;
  onMove: (offset: number) => void;
}) => {
  const dndId = sectionItemDndId(sectionId, itemKey);
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({
    id: dndId,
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
      {...listeners}
      onKeyDown={undefined}
      onPointerDown={event => {
        const target = event.target as HTMLElement;
        if (itemKey.startsWith("project:")
          && target.closest(".mc-workspace-group-toggle, .mc-sidebar-section-toggle") !== event.currentTarget.querySelector("button")) return;
        if (!target.closest(".session-row-actions, .session-row-pin, .session-row-archive, .session-row-reference, .mc-workspace-new-session, input")) {
          listeners?.onPointerDown?.(event);
        }
      }}
      onKeyDownCapture={event => {
        if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.target !== event.currentTarget.querySelector("button")) return;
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
  onOpenMenu: (anchor: HTMLElement) => void;
  onNewChat: () => void;
  onMoveSection: (offset: number) => void;
  onMoveItem: (itemKey: string, offset: number) => void;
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
        actions={<>
          <button
            type="button"
            className="btn-ghost mc-icon-button"
            aria-label={menuAriaLabel}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            onClick={event => onOpenMenu(event.currentTarget)}
          >
            <MoreHorizontal size={15} />
          </button>
          <button
            type="button"
            className="btn-ghost mc-icon-button"
            aria-label={newChatAriaLabel}
            onClick={onNewChat}
          >
            <SquarePen size={15} />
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
              <div key={key} className="mc-pinned-slot" data-index={itemIndex}>
                {draggingItem && dropBeforeKey === key && <div className="mc-pinned-drop-line" aria-hidden="true" />}
                <SortableSectionItemRow
                  sectionId={section.id}
                  itemKey={key}
                  index={itemIndex}
                  count={keys.length}
                  dragging={draggingItem}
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
  renderItem: (section: SidebarSection, key: string, binding?: SidebarDragBinding) => ReactElement | null;
  collapsed: Set<string>;
  onToggle: (id: string) => void;
  onNew: () => void;
  onEdit: (section: SidebarSection) => void;
  onRemove: (id: string) => void;
  onRead: (section: SidebarSection) => void;
  onArchive: (section: SidebarSection) => void;
  onNewChat: (section: SidebarSection) => void;
  onReorder: (section: SidebarSection | null, moved: string, before: string | null, visible: string[]) => Promise<boolean>;
  onMoveAcrossSections?: (movedKey: string, fromSectionId: string, toSectionId: string, beforeKey: string | null) => Promise<boolean>;
};

export function SidebarSections(props: Props) {
  const { t } = useI18n();
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }));
  const [menu, setMenu] = useState<{ section: SidebarSection; x: number; y: number; anchor: HTMLElement } | null>(null);
  const [activeDndId, setActiveDndId] = useState<string | null>(null);
  const [hoverOutcome, setHoverOutcome] = useState<SectionDragOutcome | null>(null);
  const [pendingSectionOrder, setPendingSectionOrder] = useState<string[] | null>(null);
  const [pendingItemOrders, setPendingItemOrders] = useState<Record<string, string[]>>({});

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
    if (!section) return;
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
        setActiveDndId(String(event.active.id));
        setHoverOutcome(null);
        setMenu(null);
      }}
      onDragMove={event => setHoverOutcome(computeOutcome(event))}
      onDragOver={event => setHoverOutcome(computeOutcome(event))}
      onDragCancel={() => {
        setActiveDndId(null);
        setHoverOutcome(null);
      }}
      onDragEnd={event => {
        const outcome = computeOutcome(event);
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
                  menuOpen={menu?.section.id === section.id}
                  onToggle={() => props.onToggle(`section:${section.id}`)}
                  onOpenMenu={anchor => {
                    const rect = anchor.getBoundingClientRect();
                    setMenu({ section, x: rect.left, y: rect.bottom + 4, anchor });
                  }}
                  onNewChat={() => props.onNewChat(section)}
                  onMoveSection={offset => {
                    const target = index + offset;
                    if (target < 0 || target >= orderedSectionIds.length) return;
                    void commitSectionReorder(section.id, offset < 0 ? orderedSectionIds[target] : orderedSectionIds[target + 1] ?? null);
                  }}
                  onMoveItem={(itemKey, offset) => {
                    const current = keys.indexOf(itemKey);
                    const target = current + offset;
                    if (current < 0 || target < 0 || target >= keys.length) return;
                    void commitItemReorder(section.id, itemKey, offset < 0 ? keys[target] : keys[target + 1] ?? null);
                  }}
                  renderItem={props.renderItem}
                  menuAriaLabel={t("分组选项：{name}", { name: section.name })}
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
      {createPortal(
        <DragOverlay dropAnimation={null} adjustScale={false}>
          {overlayNode && (
            <div
              className="mc-sidebar-sort-overlay"
              data-sidebar-sort-overlay={draggingItem ? "section" : "sections"}
              aria-hidden="true"
              ref={element => { if (element) element.inert = true; }}
            >
              {overlayNode}
            </div>
          )}
        </DragOverlay>,
        document.body,
      )}
    </DndContext>
    {menu && <ContextMenu position={menu} anchor={menu.anchor} onClose={() => setMenu(null)} items={[
      { label: t("编辑"), onClick: () => props.onEdit(menu.section) },
      { label: "", separator: true },
      { label: t("全部标记为已读"), onClick: () => props.onRead(menu.section) },
      { label: t("归档聊天"), onClick: () => props.onArchive(menu.section) },
      { label: "", separator: true },
      { label: t("新建分组"), icon: <Plus size={14} />, onClick: props.onNew },
      { label: t("移除"), onClick: () => props.onRemove(menu.section.id) },
    ]} />}
  </>;
}
