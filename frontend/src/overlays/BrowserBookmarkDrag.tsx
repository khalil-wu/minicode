// Port of nG68 (manager variant) and pWYp.wH from Codex Desktop 26.1201.41126.
// Source: 140694.a3a96fcec0.js / 135964.990e3d683e.js. Horizontal sorting
// follows 49173 AJTj (E/q/V/G, J and the pointer collision / destination functions).
import { createContext, useContext, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { DndContext, DragOverlay, defaultDropAnimation, PointerSensor, TouchSensor, pointerWithin, useDndContext, useDroppable, useSensor, useSensors, type CollisionDetection, type DragEndEvent, type DragMoveEvent, type Modifier, type DropAnimation } from "@dnd-kit/core";
import { SortableContext, horizontalListSortingStrategy, useSortable, type SortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { Folder, Globe } from "../lib/icons";
import { useI18n } from "../i18n";
import type { BrowserBookmarkActionResult, BrowserBookmarkLibraryAction, BrowserBookmarkTreeNode } from "../desktop/runtime";

type Destination = { ownerId: string; parentId: string; beforeId?: string; placement: "before" | "after" | "inside" };
type Scope = { nodes: Map<string, BrowserBookmarkTreeNode>; activeId: string | null; destination: Destination | null; overId: string | null; disabled: boolean };
const Context = createContext<Scope>({ nodes: new Map(), activeId: null, destination: null, overId: null, disabled: true });

export function useBookmarkDragId() {
  return useContext(Context).activeId;
}

const barRowId = (id: string) => "bookmark-bar:" + id;

// AJTj.E: only the unclipped items participate in the horizontal layout.
// The destination index refers to the list after removing the dragged row.
export function BookmarkBarSort({ parentId, ids, children }: {
  parentId: string; ids: string[]; children: ReactNode;
}) {
  const { activeId, destination } = useContext(Context);
  const rtl = document.dir === "rtl";
  const items = useMemo(() => (rtl ? [...ids].reverse() : ids).map(barRowId), [ids, rtl]);
  const strategy: SortingStrategy = args => {
    if (destination?.parentId !== parentId || args.activeIndex < 0) return null;
    const siblings = ids.filter(id => id !== activeId);
    const index = destination.beforeId == null ? -1 : siblings.indexOf(destination.beforeId);
    const target = index < 0 ? siblings.length : index;
    return horizontalListSortingStrategy({ ...args, overIndex: rtl ? ids.length - 1 - target : target });
  };
  return <SortableContext items={items} strategy={strategy}>{children}</SortableContext>;
}

// pWYp.wH: preserve source parent permissions, cycle protection and no-op check.
export function bookmarkMoveTarget(nodes: Map<string, BrowserBookmarkTreeNode>, id: string, target: Pick<Destination, "parentId" | "beforeId">): { ok: boolean; value?: { parentId: string; index: number } | null } {
  const node = nodes.get(id), parent = nodes.get(target.parentId);
  if (!node || !parent?.children || !node.editable || node.parentId == null || !nodes.get(node.parentId)?.childrenEditable || !parent.childrenEditable) return { ok: false };
  for (let current: BrowserBookmarkTreeNode | undefined = parent; current; current = current.parentId == null ? undefined : nodes.get(current.parentId)) if (current.id === id) return { ok: false };
  const index = target.beforeId == null ? parent.children.length : parent.children.findIndex(item => item.id === target.beforeId);
  if (index < 0) return { ok: false };
  const previous = parent.children.findIndex(item => item.id === id);
  return previous >= 0 && (index === previous || index === previous + 1) ? { ok: true, value: null } : { ok: true, value: { parentId: parent.id, index } };
}
class BookmarkPointerSensor extends PointerSensor {
  static activators = PointerSensor.activators.map(activator => ({ ...activator, handler: ((event, options) => event.nativeEvent.pointerType !== "touch" && activator.handler(event, options)) as typeof activator.handler }));
}
const pointerAnchor: Modifier = ({ active, activatorEvent, activeNodeRect, transform }) => {
  if (active?.data.current?.horizontal) return transform;
  if (!activatorEvent || !activeNodeRect) return transform;
  const point = "touches" in activatorEvent ? (activatorEvent as TouchEvent).touches[0] : activatorEvent as PointerEvent;
  return point ? { ...transform, x: transform.x + point.clientX - activeNodeRect.left, y: transform.y + point.clientY - activeNodeRect.top } : transform;
};
function destinationFrom(event: DragMoveEvent | DragEndEvent): Destination | null {
  const collision = event.collisions?.[0], point = collision?.data?.pointerCoordinates;
  const container = collision?.data?.droppableContainer;
  const item = container?.data.current, rect = container?.rect.current;
  if (!point || !item || !rect || (!item.reorder && !item.folder)) return null;
  const position = item.horizontal
    ? (document.dir === "rtl" ? rect.right - point.x : point.x - rect.left) / rect.width
    : (point.y - rect.top) / rect.height;
  let placement: Destination["placement"] = "inside";
  if (item.kind === "item" && item.reorder) placement = item.folder ? position < .25 ? "before" : position > .75 ? "after" : "inside" : position < .5 ? "before" : "after";
  const parentId = placement === "inside" ? item.nodeId : item.parentId;
  return parentId == null ? null : { ownerId: item.ownerId, parentId, placement, beforeId: placement === "before" ? item.nodeId : placement === "after" ? item.nextId : undefined };
}
export function BookmarkDragProvider({ tree, available, onAction, onMoveError, children }: {
  tree: BrowserBookmarkTreeNode[]; available: boolean; onAction: (action: BrowserBookmarkLibraryAction) => Promise<BrowserBookmarkActionResult>; onMoveError: () => void; children: ReactNode;
}) {
  const { locale } = useI18n();
  const nodes = useMemo(() => { const result = new Map<string, BrowserBookmarkTreeNode>(); const visit = (node: BrowserBookmarkTreeNode) => { result.set(node.id, node); node.children?.forEach(visit); }; tree.forEach(visit); return result; }, [tree]);
  const [activeId, setActiveState] = useState<string | null>(null), [destination, setDestination] = useState<Destination | null>(null), [overId, setOver] = useState<string | null>(null), [pending, setPending] = useState(false);
  // nG68 reads the live scope in cancelDrop; sensors retain the initial callback.
  const activeIdRef = useRef<string | null>(null);
  const setActive = (id: string | null) => { activeIdRef.current = id; setActiveState(id); };
  const dropMode = useRef<"return" | "fade" | "none">("return");
  const [dropDisabled, setDropDisabled] = useState(false);
  // Original tAMX.R: valid moves fade; cancelled moves return; window blur skips.
  const dropAnimation: DropAnimation = { ...defaultDropAnimation,
    duration: document.documentElement.dataset.reducedMotion === "true" ? 0 : defaultDropAnimation.duration,
    keyframes: args => dropMode.current === "fade" ? [{ opacity: 1 }, { opacity: 0 }] : defaultDropAnimation.keyframes(args),
    sideEffects: ({ active }) => {
      if (dropMode.current === "fade") return;
      const animation = active.node.animate({ opacity: 0 }, { duration: 0, fill: "forwards" });
      return () => animation.cancel();
    },
  };
  const sensors = useSensors(useSensor(BookmarkPointerSensor, { activationConstraint: { distance: 6 } }), useSensor(TouchSensor, { activationConstraint: { delay: 250, tolerance: 5 } }));
  const [preview, setPreview] = useState<ReactNode>(null);
  const cancel = () => { setActive(null); setPreview(null); setDestination(null); setOver(null); };
  useEffect(() => { const blur = () => { dropMode.current = "none"; setDropDisabled(true); cancel(); }; window.addEventListener("blur", blur); return () => window.removeEventListener("blur", blur); }, []);
  useEffect(() => {
    if (activeId == null) return;
    // Keep the source sensor's Escape cancellation ahead of the host settings
    // navigation handler. Leave propagation intact for dnd-kit's document listener.
    const key = (event: KeyboardEvent) => { if (event.code === "Escape") event.preventDefault(); };
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, [activeId]);
  const collisionDetection: CollisionDetection = args => {
    const pointer = args.pointerCoordinates;
    const element = pointer ? document.elementFromPoint(pointer.x, pointer.y) : null;
    // nG68.H includes containers even before their rect catches up after navigation.
    const candidates = pointerWithin(args);
    for (const container of args.droppableContainers) {
      if (container.data.current?.kind === "container" && !candidates.some(hit => hit.id === container.id)) candidates.push({ id: container.id, data: { droppableContainer: container, value: 0 } });
    }
    const hits = candidates.filter(hit => hit.data?.droppableContainer.node.current?.contains(element));
    hits.sort((a, b) => Number(b.data?.droppableContainer.data.current?.kind === "item") - Number(a.data?.droppableContainer.data.current?.kind === "item"));
    const bar = hits[0]?.data?.droppableContainer.data.current;
    if (pointer && bar?.kind === "container" && bar.horizontal) {
      // AJTj.G: a gap, including the trailing free area, uses the closest
      // visible sibling's edge. Disabled/overflow pills are not candidates.
      let distance = Infinity;
      for (const container of args.droppableContainers) {
        const data = container.data.current, rect = container.rect.current;
        if (!rect || data?.kind !== "item" || !data.horizontal || data.parentId !== bar.nodeId) continue;
        const dx = Math.max(rect.left - pointer.x, pointer.x - rect.right, 0);
        if (dx < distance) {
          distance = dx;
          hits[0] = { id: container.id, data: { droppableContainer: container, value: dx } };
        }
      }
    }
    return hits.map(hit => ({ ...hit, data: { ...hit.data, pointerCoordinates: pointer } }));
  };
  const move = (event: DragMoveEvent) => {
    const next = destinationFrom(event); setOver(next?.ownerId ?? null);
    setDestination(activeId != null && next && bookmarkMoveTarget(nodes, activeId, next).value ? next : null);
  };
  const end = (event: DragEndEvent) => {
    const target = destinationFrom(event), id = activeId; cancel();
    if (!available || pending || !id || !target || !bookmarkMoveTarget(nodes, id, target).value) return;
    dropMode.current = "fade";
    setPending(true);
    void onAction({ type: "move", id, parentId: target.parentId, beforeId: target.beforeId }).then(result => { if (!result.ok) onMoveError(); }).catch(onMoveError).finally(() => setPending(false));
  };
  const active = activeId ? nodes.get(activeId) : undefined;
  return <Context.Provider value={{ nodes, activeId, destination, overId, disabled: !available || pending }}><DndContext sensors={sensors} modifiers={[pointerAnchor]} collisionDetection={collisionDetection} autoScroll={activeId != null} cancelDrop={() => activeIdRef.current == null} accessibility={{ announcements: {
    onDragStart: () => locale === "en-US" ? "Moving bookmark. Press Escape to cancel" : "正在移动书签。按 Esc 键可取消",
    onDragOver: () => undefined,
    onDragEnd: () => locale === "en-US" ? "Bookmark drag ended" : "书签拖动已结束",
    onDragCancel: () => locale === "en-US" ? "Bookmark move cancelled" : "已取消移动书签",
  } }} onDragStart={event => {
    dropMode.current = "return";
    setDropDisabled(false);
    setPreview(event.active.data.current?.preview ?? null);
    setActive(event.active.data.current?.bookmarkId ?? null);
  }} onDragMove={move} onDragOver={move} onDragCancel={cancel} onDragEnd={end}>
    {children}{createPortal(<DragOverlay adjustScale={false} style={{ pointerEvents: "none" }} zIndex={0x7fffffff} dropAnimation={dropDisabled ? null : dropAnimation}>
      {/* so0T.y / SMIv.I: settings use wD9O's default scale of 1.
          Native webContents zoom applies to the document and this portal together. */}
      {active && <div aria-hidden="true" {...{ inert: "" }} data-browser-bookmark-drag-preview={preview != null || undefined} style={{ height: "calc(100% / 1)", transform: "scale(1)", transformOrigin: "top left", width: "calc(100% / 1)" }}>
        {preview ?? <div className="bookmark-drag-overlay">{active.children ? <Folder size={16} /> : <Globe size={16} />}<span>{active.title || active.url}</span></div>}
      </div>}
    </DragOverlay>, document.body)}
  </DndContext></Context.Provider>;
}
export function BookmarkDragRow({ node, reorder, horizontal = false, disabled = false, preview, children }: {
  node: BrowserBookmarkTreeNode; reorder: boolean; horizontal?: boolean; disabled?: boolean; preview?: ReactNode; children: ReactNode;
}) {
  const scope = useContext(Context), rowId = useId(), dnd = useDndContext();
  const id = horizontal ? barRowId(node.id) : rowId;
  const parent = scope.nodes.get(node.parentId ?? ""), siblings = parent?.children ?? [];
  const data = { kind: "item", nodeId: node.id, parentId: node.parentId, nextId: siblings[siblings.findIndex(item => item.id === node.id) + 1]?.id, ownerId: id, bookmarkId: node.id, preview, folder: node.children != null, horizontal, reorder };
  const { setNodeRef, listeners, isDragging, activeIndex, transform, transition } = useSortable({
    id, data,
    disabled: { draggable: disabled || scope.disabled || !node.editable || !parent?.childrenEditable, droppable: disabled || scope.disabled || scope.activeId == null },
    resizeObserverConfig: horizontal ? undefined : { updateMeasurementsFor: [id] },
    transition: !horizontal || document.documentElement.dataset.reducedMotion === "true"
      ? null : { duration: 200, easing: "cubic-bezier(.333333,.666667,.666667,1)" },
  });
  const placement = scope.destination?.ownerId === id ? scope.destination.placement : undefined;
  // A nested folder menu renders in a portal. React propagates its pointer
  // events to the trigger, which must not start a second drag.
  const accepts = (event: React.SyntheticEvent) => event.target instanceof Element
    && event.currentTarget.contains(event.target) && !event.target.closest("[data-bookmark-drag-block]");
  return <div ref={setNodeRef} className="bookmark-drag-row" data-horizontal={horizontal || undefined}
    data-bar-row={preview != null || undefined} data-drop-placement={placement} data-dragging={isDragging || undefined}
    style={horizontal ? { transform: CSS.Transform.toString(isDragging ? null : transform), transition } : undefined}
    onPointerEnter={() => { if (scope.activeId && !horizontal) dnd.measureDroppableContainers([id]); }}
    onPointerDownCapture={event => { if (accepts(event)) listeners?.onPointerDown?.(event); }}
    onTouchStartCapture={event => { if (accepts(event)) listeners?.onTouchStart?.(event); }}>
    {children}
    {placement === "inside" && preview != null && <span className="mc-bookmark-drop-inside" aria-hidden="true" />}
    {placement && placement !== "inside" && !(horizontal && activeIndex >= 0) &&
      <span className="bookmark-drop-line" data-placement={placement} aria-hidden="true" />}
  </div>;
}
export function BookmarkDropFolder({ parentId, horizontal = false, onOpen, children }: {
  parentId: string; horizontal?: boolean; onOpen?: () => void; children: ReactNode;
}) {
  const scope = useContext(Context), id = useId(), dnd = useDndContext(), latestOpen = useRef(onOpen); latestOpen.current = onOpen;
  const { setNodeRef } = useDroppable({ id, data: { kind: "container", nodeId: parentId, ownerId: id, folder: true, horizontal, reorder: false }, disabled: scope.disabled || !scope.activeId });
  const hovered = scope.overId === id;
  useEffect(() => { if (!scope.activeId || !hovered || !latestOpen.current) return; const timer = setTimeout(() => latestOpen.current?.(), 200); return () => clearTimeout(timer); }, [hovered, scope.activeId]);
  return <span ref={setNodeRef} className="bookmark-drop-folder" data-drop-active={scope.destination?.ownerId === id || undefined} onPointerEnter={() => { if (scope.activeId) dnd.measureDroppableContainers([id]); }}>{children}</span>;
}
