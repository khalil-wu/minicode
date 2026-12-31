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
import { CheckCircle2, Circle, GripVertical, RotateCcw } from "../lib/icons";
import { useI18n } from "../i18n";
import { ContextMenu } from "../components/ContextMenu";
import type { SidebarDestinationId } from "./sidebar-customization";
import "./SidebarCustomizationPanel.css";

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
          {checked ? <CheckCircle2 size={16} /> : <Circle size={16} />}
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
          <GripVertical size={14} aria-hidden="true" />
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
  returnFocusTo,
  onToggle,
  onReorder,
  onReset,
  onClose,
}: {
  items: SidebarCustomizationItem[];
  pinned: readonly SidebarDestinationId[];
  position: SidebarCustomizationPanelPosition;
  returnFocusTo?: HTMLElement | null;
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
  const panelRef = useRef<HTMLDivElement>(null);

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
    const onPointerDown = (event: PointerEvent) => {
      if (draggingRef.current) return;
      if (panelRef.current && event.target instanceof Node && panelRef.current.contains(event.target)) return;
      onClose();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  }, [onClose]);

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

  const panelStyle: CSSProperties = {
    left: position.left,
    top: position.top,
    width: position.width,
  };

  return createPortal(
    <div
      ref={panelRef}
      className="mc-sidebar-customize"
      role="dialog"
      aria-label={formatMessage({ id: "sidebarCustomization.customizeSidebar", defaultMessage: "Customize sidebar" })}
      style={panelStyle}
      onContextMenu={(event) => {
        event.preventDefault();
        setResetMenu({ x: event.clientX, y: event.clientY });
      }}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || draggingRef.current) return;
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
      {resetMenu && (
        <ContextMenu
          position={resetMenu}
          returnFocusTo={panelRef.current ?? undefined}
          onClose={() => setResetMenu(null)}
          items={[{
            label: formatMessage({ id: "sidebarCustomization.reset", defaultMessage: "Reset customization" }),
            icon: <RotateCcw size={15} aria-hidden="true" />,
            onClick: onReset,
          }]}
        />
      )}
    </div>,
    document.body,
  );
}
