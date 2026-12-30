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
  const clearTimer = () => window.clearTimeout(timer.current);
  useEffect(() => clearTimer, []);
  const close = () => {
    clearTimer();
    setFocus(null);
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
    onKeyDownCapture={event => {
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
      clearTimer();
      if (event.pointerType === "mouse" && !event.buttons && !focus && !contextMenuOpen) {
        timer.current = window.setTimeout(() => setFocus("preserve"), 200);
      }
    }}
    onPointerLeave={() => {
      clearTimer();
      if (focus === "preserve") timer.current = window.setTimeout(close, 100);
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
        clearTimer();
        if (event.button === 0 && !event.ctrlKey) event.preventDefault();
      }}
      onClick={event => {
        clearTimer();
        if (event.button !== 0 || event.ctrlKey) return;
        setFocus(!focus || focus === "preserve" ? "first" : null);
      }}
      onKeyDown={event => {
        if (event.defaultPrevented || isImeComposingEvent(event)) return;
        if (!["Enter", " ", "ArrowDown", "ArrowUp"].includes(event.key)) return;
        event.preventDefault();
        clearTimer();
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
