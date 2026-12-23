import { useMemo, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { DragOverlay, type Modifier } from "@dnd-kit/core";
import { getEventCoordinates } from "@dnd-kit/utilities";
import { desktop } from "../desktop/runtime";
import type { ConversationMeta } from "../stores/types";

function windowZoom() {
  const zoom = desktop()?.vscodeWorkbench?.getParentZoomFactor?.();
  return zoom !== undefined && Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
}

// l85e.Sx uses y07E.jw on the overlay only. The sortable list still measures
// collisions and the composer drop target against the actual pointer.
const centerOnPointer = (zoom: number): Modifier => ({ activatorEvent, draggingNodeRect: rect, transform }) => {
  const point = activatorEvent && getEventCoordinates(activatorEvent);
  if (!rect || !point) return transform;
  return {
    ...transform,
    // dnd-kit rounds this translation. Match the source window's unzoomed units.
    x: (transform.x + point.x - rect.left - rect.width / 2) * zoom,
    y: (transform.y + point.y - rect.top - rect.height / 2) * zoom,
  };
};

export function SidebarDragOverlay({ scope, thread, batch, children }: {
  scope: string;
  thread: boolean;
  batch?: ConversationMeta[];
  children: ReactNode;
}) {
  const dragging = thread && !!children;
  // PointerSensor cancels on resize. Read the new factor at the next pickup.
  const zoom = useMemo(() => dragging ? windowZoom() : 1, [dragging]);
  // so0T.y draws at native resolution and scales the card afterwards. Electron
  // already zooms the page. Undo that for layout and the rounded translation,
  // then apply the source scale and compensate for the outer inverse scale.
  const outer = zoom === 1 ? undefined : { scale: String(1 / zoom), transformOrigin: "top left" };
  const size = zoom === 1 ? "100%" : `calc(100% / ${zoom})`;
  const inner = zoom === 1 ? undefined : { zoom: 1 / zoom, transform: `scale(${zoom * zoom})`, transformOrigin: "top left" };
  const overlay = children && <div className={scope === "pinned" ? "mc-sidebar-sort-overlay mc-pinned-drag-overlay" : "mc-sidebar-sort-overlay"}
    data-sidebar-sort-overlay={scope} data-sidebar-thread-drag-overlay={thread || undefined}
    aria-hidden="true" ref={element => { if (element) element.inert = true; }}>
    {children}
  </div>;
  // l85e.Sx previews the pickup and at most two other selected threads.
  const preview = dragging && batch ? <div className="mc-sidebar-thread-drag-stack" aria-hidden="true"
    ref={element => { if (element) element.inert = true; }}>
    {overlay}
    {batch.slice(1, 3).map(item => <div key={item.id} className="mc-sidebar-sort-overlay">
      <SidebarThreadDragPreview title={item.title} />
    </div>)}
    <div className="mc-sidebar-thread-drag-count"><span>{batch.length}</span></div>
  </div> : overlay;
  return createPortal(
    <DragOverlay dropAnimation={null} adjustScale={false} style={{ pointerEvents: "none", ...outer }}
      modifiers={thread ? [centerOnPointer(zoom)] : undefined} zIndex={thread ? 2147483647 : undefined}>
      {/* dnd-kit measures the first child. Keep its box at the original pickup size. */}
      {thread && overlay ? <div style={{ width: size, height: size, ...inner }}>{preview}</div> : overlay}
    </DragOverlay>, document.body,
  );
}

// oR2W.V → ciEU.j, with the installed lXpK 16px chat bubble.
export function SidebarThreadDragPreview({ title }: { title: string }) {
  return <div className="mc-sidebar-thread-drag-preview">
    <span>
      <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="false">
        <path d="M13.475 8c0-2.8125-2.425-5.1375-5.475-5.1375-3.05 0-5.475 2.325-5.475 5.1375 0 1.1375 0.45 1.8875 1.025 3.0125 0.075 0.1375 0.0875 0.2875 0.0625 0.4375l-0.275 1.1875 1.2875-0.325 0.1125-0.025c0.075 0 0.15 0 0.225 0.025l0.1125 0.0375 0.3625 0.175c0.85 0.375 1.65 0.6125 2.5625 0.6125 3.05 0 5.475-2.325 5.475-5.1375zM14.525 8c0 3.45-2.95 6.1875-6.525 6.1875-1.2125 0-2.2375-0.3625-3.25-0.825l-1.7625 0.45c-0.475 0.125-0.9125-0.3-0.8125-0.775l0.375-1.675c-0.5125-1-1.075-1.975-1.075-3.3625 0-3.45 2.95-6.1875 6.525-6.1875 3.575 0 6.525 2.7375 6.525 6.1875z" fill="currentColor" />
      </svg>
    </span>
    <span className="truncate">{title}</span>
  </div>;
}
