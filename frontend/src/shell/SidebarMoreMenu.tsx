import { useEffect, useId, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import { ContextMenu, type ContextMenuItem } from "../components/ContextMenu";
import { isImeComposingEvent } from "../hooks/useFocusTrap";
import { SlidersHorizontal } from "../lib/icons";
import { SidebarMoreIcon } from "./SidebarDestinationIcons";
import { SidebarMarqueeText } from "./SidebarMarqueeText";

type MenuFocus = "first" | "last" | "preserve";

export interface SidebarMoreMenuItem {
  id: string;
  label: string;
  icon: ReactNode;
  active?: boolean;
  unread?: boolean;
  onClick: () => void;
  onContextMenu?: (anchor: HTMLButtonElement, x: number, y: number) => void;
}

// 49173 G6yb → AgAV. More opens horizontally. A movement toward the
// opposite edge renews the close delay, in either direction across the gap.
type Point = { x: number; y: number };
const cross = (a: Point, b: Point, c: Point) =>
  (a.x - c.x) * (b.y - c.y) - (b.x - c.x) * (a.y - c.y);
const empty = (rect: DOMRect) => rect.width <= 0 || rect.height <= 0;

function trackHoverGap(
  source: HTMLElement, destination: HTMLElement, side: "left" | "right", start: Point,
  enter: () => void, deferClose: () => void, close: () => void,
) {
  if (empty(destination.getBoundingClientRect()) || empty(source.getBoundingClientRect())) return;
  const doc = destination.ownerDocument;
  const onMove = (event: PointerEvent) => {
    const path = event.composedPath();
    if (path.includes(destination) || path.includes(source)) return enter();
    const rect = destination.getBoundingClientRect();
    if (empty(rect) || empty(source.getBoundingClientRect())) return close();
    const x = side === "right" ? rect.left : rect.right;
    const top = { x, y: rect.top - 8 };
    const bottom = { x, y: rect.bottom + 8 };
    const point = { x: event.clientX, y: event.clientY };
    const a = cross(point, start, top);
    const b = cross(point, top, bottom);
    const c = cross(point, bottom, start);
    if ((a < 0 || b < 0 || c < 0) && (a > 0 || b > 0 || c > 0)) return close();
    deferClose();
  };
  doc.addEventListener("pointermove", onMove, true);
  return () => doc.removeEventListener("pointermove", onMove, true);
}

// BwGo.eB → G6yb. Hovering previews the destinations without taking focus
// from the editor. A click or keyboard gesture commits keyboard navigation.
// Unpinned destinations are listed first, followed by the customize action
// (Codex 26.1218.102019 sidebarCustomization.contextMenu.customize).
export function SidebarMoreMenu({
  label, items, customizeLabel, contextMenuOpen, onCustomize,
}: {
  label: string;
  items: SidebarMoreMenuItem[];
  customizeLabel: string;
  contextMenuOpen: boolean;
  onCustomize: () => void;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const id = useId();
  const [focus, setFocus] = useState<MenuFocus | null>(null);
  const timer = useRef<number>();
  const stopTracking = useRef<() => void>();
  const preview = useRef(false);
  const clearHover = () => {
    window.clearTimeout(timer.current);
    stopTracking.current?.();
    stopTracking.current = undefined;
  };
  useEffect(() => clearHover, []);
  const endPreview = () => {
    clearHover();
    preview.current = false;
  };
  const close = () => {
    endPreview();
    setFocus(null);
  };
  const deferClose = () => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(close, 100);
  };
  const showItemContextMenu = (item: SidebarMoreMenuItem | undefined, x: number, y: number) => {
    const anchor = trigger.current;
    if (!anchor || !item?.onContextMenu) return;
    close();
    anchor.focus({ preventScroll: true });
    item.onContextMenu(anchor, x, y);
  };
  const badge = (item: SidebarMoreMenuItem) =>
    item.unread ? <span className="mc-sidebar-unread-dot" aria-hidden="true" /> : undefined;
  const activeUnread = items.some((item) => item.unread);
  const active = items.some((item) => item.active);
  const menuItems: ContextMenuItem[] = [
    ...items.map((item) => ({
      label: item.label,
      currentPage: item.active,
      icon: item.icon,
      rightIcon: badge(item),
      onClick: item.onClick,
      onContextMenu: item.onContextMenu
        ? (event: ReactMouseEvent<HTMLButtonElement>) => {
            event.preventDefault();
            showItemContextMenu(item, event.clientX, event.clientY);
          }
        : undefined,
    })),
    { label: "", separator: true },
    {
      label: customizeLabel,
      icon: <SlidersHorizontal size={15} aria-hidden="true" />,
      onClick: onCustomize,
    },
  ];

  return <div
    className="mc-sidebar-more"
    onPointerDownCapture={event => {
      if (event.target instanceof Node && !trigger.current?.contains(event.target)) endPreview();
    }}
    onKeyDownCapture={event => {
      endPreview();
      const target = event.target;
      if (!(target instanceof HTMLButtonElement) || target.getAttribute("role") !== "menuitem"
        || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || isImeComposingEvent(event)
        || !(event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey))) return;
      event.preventDefault();
      event.stopPropagation();
      const item = items.find((entry) => entry.label === target.textContent?.trim());
      if (!item?.onContextMenu) return;
      const bounds = target.getBoundingClientRect();
      showItemContextMenu(item, bounds.left, bounds.bottom);
    }}
    onPointerEnter={event => {
      clearHover();
      if (event.pointerType === "mouse" && !event.buttons && !focus && !contextMenuOpen) {
        timer.current = window.setTimeout(() => {
          preview.current = true;
          setFocus("preserve");
        }, 200);
      }
    }}
    onPointerLeave={event => {
      if (event.pointerType !== "mouse" || event.defaultPrevented) return;
      clearHover();
      if (!preview.current) return;
      // The timer can enqueue the preview just before the pointer leaves.
      // Until it commits there is no menu or hover corridor to enter.
      if (!focus) return close();
      const anchor = trigger.current;
      const menu = anchor?.ownerDocument.getElementById(id);
      const side = menu?.dataset.side;
      if (anchor && menu && (side === "right" || side === "left")) {
        // The wrapper has display:contents and the menu is portalled.
        const fromMenu = event.target instanceof Node && menu.contains(event.target);
        const opposite = side === "right" ? "left" : "right";
        stopTracking.current = trackHoverGap(
          fromMenu ? menu : anchor, fromMenu ? anchor : menu, fromMenu ? opposite : side,
          { x: event.clientX, y: event.clientY }, clearHover, deferClose, close,
        );
      }
      deferClose();
    }}
  >
    <button
      ref={trigger}
      type="button"
      className="mc-sidebar-action"
      aria-haspopup="menu"
      aria-expanded={focus !== null}
      aria-controls={focus ? id : undefined}
      aria-current={active ? "page" : undefined}
      data-active={active ? "true" : undefined}
      data-unread={activeUnread ? "true" : undefined}
      onPointerDown={event => {
        clearHover();
        if (event.button === 0 && !event.ctrlKey) event.preventDefault();
      }}
      onClick={event => {
        if (event.button !== 0 || event.ctrlKey) return;
        const open = !focus || preview.current;
        endPreview();
        setFocus(open ? "first" : null);
      }}
      onKeyDown={event => {
        if (event.defaultPrevented || isImeComposingEvent(event)) return;
        if (!["Enter", " ", "ArrowDown", "ArrowUp"].includes(event.key)) return;
        event.preventDefault();
        setFocus(event.key === "ArrowUp" ? "last" : "first");
      }}
    >
      <span className="mc-sidebar-action-icon" aria-hidden="true"><SidebarMoreIcon /></span>
      <SidebarMarqueeText>{label}</SidebarMarqueeText>
      {activeUnread ? <span className="mc-sidebar-unread-dot" aria-hidden="true" /> : undefined}
    </button>
    {focus && trigger.current && <ContextMenu
      id={id}
      ariaLabel={label}
      className="mc-sidebar-more-menu"
      anchor={trigger.current}
      position={{ x: 0, y: 0 }}
      side="right"
      align="start"
      alignOffset={-6}
      style={{ minWidth: 172, maxWidth: 240, margin: 1, padding: 6 }}
      initialFocus={focus}
      onClose={close}
      items={menuItems}
    />}
  </div>;
}
