import { useCallback, useLayoutEffect, useRef, useState, type ReactNode, type Ref } from "react";
import { defaultRangeExtractor, useVirtualizer } from "@tanstack/react-virtual";
import { DndContext, PointerSensor, closestCenter, useSensor, useSensors, type DraggableAttributes, type DragEndEvent, type DragOverEvent } from "@dnd-kit/core";
import { SortableContext, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { useSidebarThreadDrag } from "./sidebar-thread-drag";
import { SidebarDragOverlay } from "./SidebarDragOverlay";
import "./PinnedConversationList.css";

export const moveSidebarBefore = (identifiers: string[], movedId: string, beforeId: string | null): string[] => {
  if (beforeId === movedId) return identifiers;
  const remaining = identifiers.filter(identifier => identifier !== movedId);
  const position = beforeId === null ? remaining.length : remaining.indexOf(beforeId);
  return position === -1 ? identifiers : [...remaining.slice(0, position), movedId, ...remaining.slice(position)];
};
export type SidebarDragBinding = { dragActivatorRef: Ref<HTMLButtonElement>; dragAttributes?: DraggableAttributes };
type Scope = "pinned" | "project" | "recent" | "projects" | "section" | "sections";
type Props = {
  identifiers: string[]; scope: Scope; ariaLabel: string;
  renderRow: (identifier: string, binding: SidebarDragBinding) => ReactNode;
  renderOverlay: (identifier: string) => ReactNode;
  onReorder: (movedId: string, beforeId: string | null, visibleIds: string[]) => Promise<boolean>;
  reorderDisabled?: boolean; renamingId?: string | null; onDragStart: () => void;
  virtualize?: boolean;
  retainedIds?: string[];
};
const SortableSidebarRow = ({ identifier, index, count, dragging, disabled, reorderDisabled, scope, renderRow, onMove }: {
  identifier: string; dragging: boolean; disabled: boolean; reorderDisabled: boolean; scope: Scope; renderRow: Props["renderRow"];
  index: number; count: number;
  onMove: (identifier: string, offset: number) => void;
}) => {
  // xefq.mD → l85e.n4 still lets an automatically sorted chat reach the composer.
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({
    id: identifier, disabled: { draggable: disabled, droppable: disabled || reorderDisabled },
  });
  return <div ref={element => { setNodeRef(element); if (element) element.inert = isDragging; }} role="listitem"
    aria-posinset={index + 1} aria-setsize={count}
    data-sidebar-sort-id={identifier} data-sidebar-sort-scope={scope} data-sidebar-sort-dragging={isDragging || undefined}
    data-pinned-sortable-id={scope === "pinned" ? identifier : undefined} data-pinned-dragging={scope === "pinned" && isDragging || undefined}
    style={{ transform: dragging ? undefined : CSS.Translate.toString(transform), transition: dragging ? undefined : transition }}
    {...listeners} onKeyDown={undefined} onPointerDown={event => {
      const target = event.target as HTMLElement;
      if ((scope === "projects" || scope === "sections" || scope === "section" && identifier.startsWith("project:"))
        && target.closest(".mc-workspace-group-toggle, .mc-sidebar-section-toggle") !== event.currentTarget.querySelector("button")) return;
      if (!target.closest(".mc-session-action-rail, .mc-workspace-new-session, input")) listeners?.onPointerDown?.(event);
    }} onKeyDownCapture={event => {
      if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.target !== event.currentTarget.querySelector("button") || disabled || reorderDisabled) return;
      if (event.key === "ArrowUp" || event.key === "ArrowDown") {
        event.preventDefault(); event.stopPropagation(); onMove(identifier, event.key === "ArrowUp" ? -1 : 1);
      }
    }}>
    {renderRow(identifier, { dragActivatorRef: disabled ? null : setActivatorNodeRef, dragAttributes: disabled || reorderDisabled ? undefined : attributes })}
  </div>;
};
export const SidebarSortableList = ({ identifiers: canonicalIds, scope, ariaLabel, renderRow, renderOverlay, onReorder, reorderDisabled = false, renamingId, onDragStart, virtualize = false, retainedIds = [] }: Props) => {
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }));
  const threadDrag = useSidebarThreadDrag();
  const [activeId, setActiveId] = useState<string | null>(null);
  const [beforeId, setBeforeId] = useState<string | null | undefined>(undefined);
  const [pendingOrder, setPendingOrder] = useState<string[] | null>(null);
  const identifiers = pendingOrder && pendingOrder.length === canonicalIds.length && canonicalIds.every(identifier => pendingOrder.includes(identifier)) ? pendingOrder : canonicalIds;
  const listRef = useRef<HTMLDivElement>(null);
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const [scrollMargin, setScrollMargin] = useState(0);
  const virtual = virtualize && identifiers.length > 60;
  const getScrollElement = useCallback(() => listRef.current?.closest<HTMLDivElement>("[data-sidebar-scroll]") ?? null, []);
  const getItemKey = useCallback((index: number) => identifiers[index], [identifiers]);
  const estimateSize = useCallback(() => 31, []);
  const kept = [...retainedIds, renamingId, activeId, focusedId];
  const virtualizer = useVirtualizer({
    enabled: virtual, count: virtual ? identifiers.length : 0, getScrollElement, getItemKey,
    estimateSize, overscan: 3, scrollMargin,
    initialRect: { width: 0, height: 900 },
    initialOffset: () => getScrollElement()?.scrollTop ?? 0,
    rangeExtractor: range => {
      const indexes = new Set(defaultRangeExtractor(range));
      for (const id of kept) {
        const index = id == null ? -1 : identifiers.indexOf(id);
        if (index < 0) continue;
        indexes.add(index);
        // Keep neighboring tab stops mounted while keyboard focus is outside
        // the viewport. Menus, rename inputs and drags retain their exact row.
        if (id === focusedId) {
          if (index > 0) indexes.add(index - 1);
          if (index + 1 < identifiers.length) indexes.add(index + 1);
        }
      }
      return [...indexes].sort((left, right) => left - right);
    },
  });
  useLayoutEffect(() => {
    if (!virtual) return;
    const measure = () => {
      const list = listRef.current;
      const scroll = getScrollElement();
      if (!list || !scroll) return;
      // Match the virtualizer's integer row and viewport measurements. Combining
      // fractional viewport coordinates with scrollTop can otherwise feed tiny
      // rounding differences back into this layout effect on every render.
      const next = Math.round(list.getBoundingClientRect().top - scroll.getBoundingClientRect().top + scroll.scrollTop);
      setScrollMargin((prev) => (prev === next ? prev : next));
    };
    measure();
    const scroll = getScrollElement();
    const list = listRef.current;
    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver === "function" && scroll) {
      observer = new ResizeObserver(measure);
      observer.observe(scroll);
      if (list?.parentElement && list.parentElement !== scroll) observer.observe(list.parentElement);
      for (const child of Array.from(scroll.children)) {
        if (child !== list && (!list || !child.contains(list))) {
          observer.observe(child);
        }
      }
    }
    window.addEventListener("resize", measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [virtual, getScrollElement, identifiers.length]);
  const rows = virtual ? virtualizer.getVirtualItems().map(item => ({ identifier: identifiers[item.index], index: item.index, start: item.start - scrollMargin }))
    : identifiers.map((identifier, index) => ({ identifier, index, start: 0 }));
  const commitMove = async (movedId: string, before: string | null) => {
    const next = moveSidebarBefore(identifiers, movedId, before);
    if (next.every((identifier, index) => identifier === identifiers[index])) return;
    setPendingOrder(next);
    try { await onReorder(movedId, before, identifiers); } finally { setPendingOrder(order => order === next ? null : order); }
  };
  const placement = (event: DragOverEvent | DragEndEvent): string | null | undefined => {
    if (reorderDisabled || !event.over) return undefined;
    const over = String(event.over.id), translated = event.active.rect.current.translated;
    if (!translated) return undefined;
    const activator = event.activatorEvent;
    const pointerY = "clientY" in activator ? Number(activator.clientY) + event.delta.y : translated.top + translated.height / 2;
    return pointerY < event.over.rect.top + event.over.rect.height / 2 ? over : identifiers[identifiers.indexOf(over) + 1] ?? null;
  };
  const hover = (event: DragOverEvent | DragEndEvent) => {
    setBeforeId(threadDrag.outsideSidebar(event) ? undefined : placement(event));
  };
  return <DndContext sensors={sensors} collisionDetection={closestCenter}
    onDragStart={event => {
      threadDrag.start(event);
      setActiveId(String(event.active.id));
      setBeforeId(undefined);
      onDragStart();
    }}
    onDragMove={hover} onDragOver={hover}
    onDragCancel={() => { threadDrag.cancel(); setActiveId(null); setBeforeId(undefined); }}
    onDragEnd={event => {
      const before = threadDrag.outsideSidebar(event, true) ? undefined : placement(event);
      setActiveId(null);
      setBeforeId(undefined);
      if (before !== undefined) void commitMove(String(event.active.id), before);
    }}>
    <SortableContext items={identifiers} strategy={verticalListSortingStrategy}>
      {/* Virtual geometry must commit immediately. Only the inner sortable row animates a drag. */}
      <div ref={listRef} role="list" aria-label={ariaLabel} className={`mc-sidebar-sortable-list ${scope === "pinned" ? "mc-pinned-sortable-list" : ""}`} data-sidebar-sort-list={scope}
        style={virtual ? { height: virtualizer.getTotalSize(), transitionProperty: "none" } : undefined}
        onFocusCapture={event => setFocusedId((event.target as HTMLElement).closest<HTMLElement>("[data-sidebar-sort-id]")?.dataset.sidebarSortId ?? null)}
        onBlurCapture={event => { if (!event.currentTarget.contains(event.relatedTarget)) setFocusedId(null); }}
        data-sidebar-drag-selection={threadDrag.batch?.length}
        data-sidebar-list-dragging={activeId !== null || undefined} data-pinned-list-dragging={scope === "pinned" && activeId !== null || undefined}>
        {rows.map(({ identifier, index, start }) => <div key={identifier} className="mc-pinned-slot" data-index={index}
          data-sidebar-thread-gap={scope !== "projects" && index + 1 < identifiers.length || undefined}
          ref={virtual ? virtualizer.measureElement : undefined}
          style={virtual ? { position: "absolute", top: 0, left: 0, width: "100%", transitionProperty: "none", transform: `translateY(${start}px)` } : undefined}>
          {activeId && beforeId === identifier && <div className="mc-pinned-drop-line" aria-hidden="true" />}
          <SortableSidebarRow identifier={identifier} index={index} count={identifiers.length} dragging={activeId !== null} disabled={renamingId === identifier} reorderDisabled={reorderDisabled} scope={scope}
            renderRow={renderRow} onMove={(id, offset) => {
              const current = identifiers.indexOf(id), target = current + offset;
              if (target < 0 || target >= identifiers.length) return;
              void commitMove(id, offset < 0 ? identifiers[target] : identifiers[target + 1] ?? null);
            }} />
        </div>)}
        {activeId && beforeId === null && <div className="mc-pinned-drop-line mc-pinned-drop-line-end" aria-hidden="true" />}
      </div>
    </SortableContext>
    <SidebarDragOverlay scope={scope} thread={scope === "pinned" || scope === "recent" || scope === "project"} batch={threadDrag.batch}>
      {activeId && canonicalIds.includes(activeId) && renderOverlay(activeId)}
    </SidebarDragOverlay>
  </DndContext>;
};
