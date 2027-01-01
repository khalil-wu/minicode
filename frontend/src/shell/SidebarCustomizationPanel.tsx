import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  DndContext,
  KeyboardSensor,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
  type Announcements,
  type DragEndEvent,
  type DragOverEvent,
  type DragStartEvent,
} from "@dnd-kit/core";
import { SortableContext, arrayMove, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { ShortcutChecked, ShortcutUnchecked } from "../lib/codex-source-icons";
import { createSourceIconFactory } from "../lib/source-icon";
import { useI18n } from "../i18n";
import { DesktopContextMenu } from "./SidebarNativeMenu";
import { useRetainFloatingSidebar } from "./floating-sidebar";
import { isImeComposingEvent, useFocusTrap } from "../hooks/useFocusTrap";
import type { SidebarDestinationId } from "./sidebar-customization";
import "./SidebarCustomizationPanel.css";

// 49173 226176.2d3c9fe3ee.js B9yt.e, used by 946952 BwGo.el.
const DragHandle = createSourceIconFactory({
  "drag-light-16": { viewBox: "0 0 16 16", body: '<path d="M5.3375 11.475c0.65 0 1.1875 0.5375 1.1875 1.1875 0 0.6625-0.5375 1.2-1.1875 1.2-0.6625 0-1.2-0.5375-1.2-1.2 0-0.65 0.5375-1.1875 1.2-1.1875z" fill="currentColor"/> <path d="M10.6625 11.475c0.6625 0 1.2 0.5375 1.2 1.1875 0 0.6625-0.5375 1.2-1.2 1.2-0.65 0-1.1875-0.5375-1.1875-1.2 0-0.65 0.5375-1.1875 1.1875-1.1875z" fill="currentColor"/> <path d="M5.3375 6.8125c0.65 0 1.1875 0.525 1.1875 1.1875 0 0.6625-0.5375 1.1875-1.1875 1.1875-0.6625 0-1.2-0.525-1.2-1.1875 0-0.6625 0.5375-1.1875 1.2-1.1875z" fill="currentColor"/> <path d="M10.6625 6.8125c0.6625 0 1.2 0.525 1.2 1.1875 0 0.6625-0.5375 1.1875-1.2 1.1875-0.65 0-1.1875-0.525-1.1875-1.1875 0-0.6625 0.5375-1.1875 1.1875-1.1875z" fill="currentColor"/> <path d="M5.3375 2.1375c0.65 0 1.1875 0.5375 1.1875 1.2 0 0.65-0.5375 1.1875-1.1875 1.1875-0.6625 0-1.2-0.5375-1.2-1.1875 0-0.6625 0.5375-1.2 1.2-1.2z" fill="currentColor"/> <path d="M10.6625 2.1375c0.6625 0 1.2 0.5375 1.2 1.2 0 0.65-0.5375 1.1875-1.2 1.1875-0.65 0-1.1875-0.5375-1.1875-1.1875 0-0.6625 0.5375-1.2 1.1875-1.2z" fill="currentColor"/>' },
})(["drag-light-16"]);

export interface SidebarCustomizationItem {
  id: SidebarDestinationId;
  label: string;
  icon: ReactNode;
}

export interface SidebarCustomizationPanelPosition {
  left: number;
  top: number;
  width: number;
}

function CustomizeRow({
  item,
  checked,
  onCheckedChange,
}: {
  item: SidebarCustomizationItem;
  checked: boolean;
  onCheckedChange: (id: SidebarDestinationId, checked: boolean) => void;
}) {
  const { formatMessage } = useI18n();
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({ id: item.id });
  const labelId = `mc-sidebar-customize-label-${item.id}`;
  const handleLabelId = `${labelId}-reorder`;
  return (
    <div
      ref={setNodeRef}
      role="listitem"
      className="mc-sidebar-customize-row"
      data-sidebar-customization-row={item.id}
      data-dragging={isDragging || undefined}
      style={{ transform: CSS.Translate.toString(transform), transition }}
    >
      <div
        role="checkbox"
        aria-checked={checked}
        aria-labelledby={labelId}
        tabIndex={0}
        className="mc-sidebar-customize-item"
        data-checked={checked ? "true" : undefined}
        onClick={() => onCheckedChange(item.id, !checked)}
        onKeyDown={(event) => {
          if (event.target !== event.currentTarget) return;
          if (event.key === " " || event.key === "Enter") {
            event.preventDefault();
            event.stopPropagation();
            onCheckedChange(item.id, !checked);
          }
        }}
      >
        <span className="mc-sidebar-customize-check" aria-hidden="true">
          {checked ? <ShortcutChecked size={16} /> : <ShortcutUnchecked size={16} />}
        </span>
        <span className="mc-sidebar-customize-icon" aria-hidden="true">{item.icon}</span>
        <span id={labelId} className="mc-sidebar-customize-label">{item.label}</span>
        <button
          ref={setActivatorNodeRef}
          type="button"
          className="mc-sidebar-customize-handle"
          {...attributes}
          {...listeners}
          aria-labelledby={handleLabelId}
          onClick={(event) => event.stopPropagation()}
        >
          <DragHandle size={16} aria-hidden="true" />
          <span id={handleLabelId} className="sr-only">
            {formatMessage({ id: "sidebarCustomization.reorder.handle", defaultMessage: "Reorder {destination}" }, { destination: item.label })}
          </span>
        </button>
      </div>
    </div>
  );
}

export function SidebarCustomizationPanel({
  items,
  pinned,
  position,
  onToggle,
  onReorder,
  onReset,
  onClose,
}: {
  items: SidebarCustomizationItem[];
  pinned: readonly SidebarDestinationId[];
  position: SidebarCustomizationPanelPosition;
  onToggle: (id: SidebarDestinationId, checked: boolean) => void;
  onReorder: (order: SidebarDestinationId[]) => void;
  onReset: () => void;
  onClose: () => void;
}) {
  const { formatMessage } = useI18n();
  const itemIds = useMemo(() => items.map((item) => item.id), [items]);
  const itemById = useMemo(() => new Map(items.map((item) => [item.id, item])), [items]);
  const [order, setOrder] = useState<SidebarDestinationId[]>(itemIds);
  const orderRef = useRef(order);
  orderRef.current = order;
  const [dragging, setDragging] = useState(false);
  const draggingRef = useRef(dragging);
  draggingRef.current = dragging;
  const [resetMenu, setResetMenu] = useState<{ x: number; y: number } | null>(null);
  // 49173 BwGo.td uses R9U2.l with its default modal behavior, even when
  // anchored to the sidebar. Keep Tab inside the panel, including in a drawer.
  const panelRef = useFocusTrap(true);
  useRetainFloatingSidebar();

  useEffect(() => {
    if (draggingRef.current) return;
    if (itemIds.length === orderRef.current.length && itemIds.every((id, index) => id === orderRef.current[index])) return;
    setOrder(itemIds);
    orderRef.current = itemIds;
  }, [itemIds]);

  const describe = useCallback((id: unknown, activeOrder: readonly SidebarDestinationId[] = orderRef.current) => {
    const key = String(id ?? "") as SidebarDestinationId;
    const item = itemById.get(key);
    const fallback = formatMessage({ id: "sidebarCustomization.reorder.unknownDestination", defaultMessage: "Sidebar item" });
    const index = activeOrder.indexOf(key);
    return { label: item?.label ?? fallback, position: index >= 0 ? index + 1 : 1 };
  }, [formatMessage, itemById]);

  const announcements: Announcements = useMemo(() => ({
    onDragStart: ({ active }) => {
      const destination = describe(active.id);
      return formatMessage(
        { id: "sidebarCustomization.reorder.pickedUp", defaultMessage: "{destination} picked up, position {position} of {count}" },
        { destination: destination.label, position: destination.position, count: orderRef.current.length },
      );
    },
    onDragOver: ({ active, over }: DragOverEvent) => {
      if (!over) return undefined;
      const destination = describe(active.id);
      const target = describe(over.id);
      return formatMessage(
        { id: "sidebarCustomization.reorder.moved", defaultMessage: "{destination} moved to position {position} of {count}" },
        { destination: destination.label, position: target.position, count: orderRef.current.length },
      );
    },
    onDragEnd: ({ active, over }) => {
      const destination = describe(active.id);
      const target = over ? describe(over.id) : destination;
      return formatMessage(
        { id: "sidebarCustomization.reorder.dropped", defaultMessage: "{destination} dropped at position {position} of {count}" },
        { destination: destination.label, position: target.position, count: orderRef.current.length },
      );
    },
    onDragCancel: ({ active }) => {
      const destination = describe(active.id);
      return formatMessage(
        { id: "sidebarCustomization.reorder.cancelled", defaultMessage: "Reordering {destination} cancelled" },
        { destination: destination.label },
      );
    },
  }), [describe, formatMessage]);

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  useEffect(() => {
    // The reset menu is portalled. Its own outside click dismisses that
    // layer first, while choosing Reset keeps this dialog open.
    if (resetMenu) return;
    const onPointerDown = (event: PointerEvent) => {
      if (draggingRef.current) return;
      if (panelRef.current && event.target instanceof Node && panelRef.current.contains(event.target)) return;
      // Do not let the pointer's default focus action undo trigger restoration.
      event.preventDefault();
      onClose();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  }, [onClose, resetMenu]);

  const handleDragStart = (_event: DragStartEvent) => setDragging(true);
  const handleDragEnd = (event: DragEndEvent) => {
    setDragging(false);
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    const current = orderRef.current;
    const oldIndex = current.indexOf(String(active.id) as SidebarDestinationId);
    const newIndex = current.indexOf(String(over.id) as SidebarDestinationId);
    if (oldIndex < 0 || newIndex < 0) return;
    const next = arrayMove(current, oldIndex, newIndex);
    orderRef.current = next;
    setOrder(next);
    onReorder(next);
  };
  const handleDragCancel = () => {
    setDragging(false);
    orderRef.current = itemIds;
    setOrder(itemIds);
  };

  const panelStyle = {
    "--sidebar-customization-row-count": items.length + 1,
    "--sidebar-customization-left": position.left + "px",
    "--sidebar-customization-top": position.top + "px",
    "--sidebar-customization-width": position.width + "px",
  } as CSSProperties;

  return createPortal(<>
    <div className="mc-sidebar-customize-overlay" aria-hidden="true" />
    <div
      ref={panelRef}
      className="mc-sidebar-customize"
      role="dialog"
      aria-modal="true"
      tabIndex={-1}
      aria-label={formatMessage({ id: "sidebarCustomization.customizeSidebar", defaultMessage: "Customize sidebar" })}
      style={panelStyle}
      onContextMenu={(event) => {
        event.preventDefault();
        setResetMenu({ x: event.clientX, y: event.clientY });
      }}
      onKeyDown={(event) => {
        if (resetMenu || event.defaultPrevented || draggingRef.current || isImeComposingEvent(event)) return;
        if (event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey)) {
          event.preventDefault();
          event.stopPropagation();
          const rect = (event.target as HTMLElement).getBoundingClientRect();
          setResetMenu({ x: rect.left, y: rect.bottom });
          return;
        }
        if (event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }}
    >
      <div className="mc-sidebar-customize-header">
        <span className="mc-sidebar-customize-title">
          {formatMessage({ id: "sidebarCustomization.active", defaultMessage: "Customize sidebar" })}
        </span>
        <button
          autoFocus
          type="button"
          className="mc-sidebar-customize-done"
          aria-label={formatMessage({ id: "sidebarCustomization.finish", defaultMessage: "Finish customizing sidebar" })}
          onClick={onClose}
        >
          {formatMessage({ id: "sidebarCustomization.done", defaultMessage: "Done" })}
        </button>
      </div>
      <DndContext
        sensors={sensors}
        collisionDetection={closestCenter}
        accessibility={{
          announcements,
          container: document.body,
          screenReaderInstructions: {
            draggable: formatMessage({
              id: "sidebarCustomization.reorder.instructions",
              defaultMessage: "To reorder this sidebar item, press Space or Enter. Use the arrow keys to move it, press Space or Enter to drop it, or press Escape to cancel",
            }),
          },
        }}
        onDragStart={handleDragStart}
        onDragEnd={handleDragEnd}
        onDragCancel={handleDragCancel}
      >
        <SortableContext items={order} strategy={verticalListSortingStrategy}>
          <div role="list" className="mc-sidebar-customize-list">
            {order.map((id) => {
              const item = itemById.get(id);
              return item ? (
                <CustomizeRow
                  key={id}
                  item={item}
                  checked={pinned.includes(id)}
                  onCheckedChange={onToggle}
                />
              ) : null;
            })}
          </div>
        </SortableContext>
      </DndContext>
      {resetMenu && panelRef.current && (
        <DesktopContextMenu
          anchor={panelRef.current}
          position={resetMenu}
          ariaLabel={formatMessage({ id: "sidebarCustomization.customizeSidebar", defaultMessage: "Customize sidebar" })}
          onClose={() => setResetMenu(null)}
          items={[{
            label: formatMessage({ id: "sidebarCustomization.reset", defaultMessage: "Reset customization" }),
            onClick: onReset,
          }]}
        />
      )}
    </div>
    </>,
    document.body,
  );
}
