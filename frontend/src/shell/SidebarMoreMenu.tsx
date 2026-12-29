import { useEffect, useId, useRef, useState } from "react";
import { ContextMenu } from "../components/ContextMenu";
import { isImeComposingEvent } from "../hooks/useFocusTrap";
import { SidebarMoreIcon, SidebarScheduledIcon } from "./SidebarDestinationIcons";
import { SidebarMarqueeText } from "./SidebarMarqueeText";

type MenuFocus = "first" | "last" | "preserve";

// BwGo.eB → G6yb. Hovering previews the destinations without taking focus
// from the editor. A click or keyboard gesture commits keyboard navigation.
export function SidebarMoreMenu({
  label, scheduledLabel, active, unread, contextMenuOpen, onScheduled, onScheduledContextMenu,
}: {
  label: string;
  scheduledLabel: string;
  active: boolean;
  unread: boolean;
  contextMenuOpen: boolean;
  onScheduled: () => void;
  onScheduledContextMenu: (anchor: HTMLButtonElement, x: number, y: number) => void;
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
  const showContextMenu = (x: number, y: number) => {
    const anchor = trigger.current;
    if (!anchor) return;
    close();
    anchor.focus({ preventScroll: true });
    onScheduledContextMenu(anchor, x, y);
  };
  const badge = unread ? <span className="mc-sidebar-unread-dot" aria-hidden="true" /> : undefined;

  return <div
    className="mc-sidebar-more"
    onKeyDownCapture={event => {
      const target = event.target;
      if (!(target instanceof HTMLButtonElement) || target.getAttribute("role") !== "menuitem"
        || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || isImeComposingEvent(event)
        || !(event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey))) return;
      event.preventDefault();
      event.stopPropagation();
      const bounds = target.getBoundingClientRect();
      showContextMenu(bounds.left, bounds.bottom);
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
      data-unread={unread ? "true" : undefined}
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
      {badge}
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
      items={[{
        label: scheduledLabel,
        currentPage: active,
        icon: <SidebarScheduledIcon />,
        rightIcon: badge,
        onClick: onScheduled,
        onContextMenu: event => {
          event.preventDefault();
          showContextMenu(event.clientX, event.clientY);
        },
      }]}
    />}
  </div>;
}
