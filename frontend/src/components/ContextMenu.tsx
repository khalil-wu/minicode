import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { CSSProperties, KeyboardEvent, MouseEvent as ReactMouseEvent, RefObject } from "react";
import { createPortal } from "react-dom";
import { ChevronRightCompact } from "../lib/codex-source-icons";
import { desktop } from "../desktop/runtime";
import { replyActionIcons } from "../lib/reply-action-icons";
import { MenuSourceIcon } from "../lib/menu-source-icons";
import { SidebarSortSourceIcon } from "../lib/sidebar-sort-icons";
import { Tip } from "./Tooltip";
import { usePanelVisible } from "../shell/panel-visibility";
import { useRetainFloatingSidebar } from "../shell/floating-sidebar";
import { isImeComposingEvent } from "../hooks/useFocusTrap";
import { useCodeSourceThemeStyle } from "../shell/code-source-theme";

export interface ContextMenuItem {
  id?: string;
  label: string;
  ariaLabel?: string;
  currentPage?: boolean;
  description?: string;
  content?: React.ReactNode;
  icon?: React.ReactNode;
  iconWidth?: number;
  rightIcon?: React.ReactNode;
  rightIconTooltip?: string;
  shortcut?: string;
  /** Unmodified menu-local letter. Different from a global key binding. */
  menuShortcut?: string;
  disabled?: boolean;
  /** Keep an unavailable item in the roving focus order without enabling selection. */
  focusableWhenDisabled?: boolean;
  danger?: boolean;
  separator?: boolean;
  sectionHeader?: boolean;
  onClick?: (event?: ReactMouseEvent<HTMLButtonElement>) => void;
  submenu?: ContextMenuItem[];
  submenuClassName?: string;
  submenuMaxHeight?: number;
  alignToParentBottom?: boolean;
  tooltip?: string;
  ariaDescription?: string;
  hoverTooltip?: React.ReactNode;
  /** Preserve the menu button and its focus/selection handlers inside a draggable row. */
  wrapRow?: (row: React.ReactElement, key: string) => React.ReactNode;
  onContextMenu?: (event: ReactMouseEvent<HTMLButtonElement>) => void;
  checked?: boolean;
  checkType?: "radio" | "checkbox";
  /** Hisn renders a checkbox in the icon slot, reserving it even when unchecked. */
  leadingCheckIcon?: React.ReactNode;
  /** Keep a checkbox submenu open while its controlled state updates. */
  closeOnSelect?: boolean;
}

interface ContextMenuProps {
  items: ContextMenuItem[];
  submenuIcon?: React.ReactNode;
  position: { x: number; y: number };
  onClose: () => void;
  onEscape?: () => void;
  id?: string;
  ariaLabel?: string;
  className?: string;
  style?: CSSProperties;
  itemFontSize?: string;
  returnFocusTo?: HTMLElement;
  anchor?: HTMLElement;
  side?: "top" | "bottom" | "left" | "right";
  align?: "start" | "end";
  alignOffset?: number;
  focusFirst?: boolean;
  initialFocus?: "first" | "last" | "preserve";
  escapeBehavior?: "dismiss" | "back";
  /** TlQv anchored dropdown. Its opening gesture controls focus restoration. */
  compactDropdown?: "pointer" | "keyboard";
  /** pVJk.W positions its compact menu relative to a translated wrapper. */
  transformDropdown?: boolean;
  /** G6yb.FlyoutSubmenuItem uses the parent menu edge for sizing and a 200ms hover. */
  menuFlyouts?: boolean;
  /** Yunp opens beside a point and uses item rectangles for nested menus. */
  pointAnchor?: boolean;
  loopTab?: boolean;
}

type MenuSurfaces = Map<HTMLElement, (() => void) | undefined>;

export const ContextMenu = ({ items, submenuIcon, menuFlyouts, position, onClose, onEscape, id, ariaLabel, className, style, itemFontSize, returnFocusTo, anchor, side = "bottom", align, alignOffset = 0, focusFirst = false, initialFocus = focusFirst ? "first" : undefined, escapeBehavior = "dismiss", compactDropdown, transformDropdown, pointAnchor, loopTab = false }: ContextMenuProps) => {
  const resolvedAlign = align ?? (compactDropdown ? "start" : "end");
  const visible = usePanelVisible();
  useRetainFloatingSidebar(visible);
  const surfaces = useRef<MenuSurfaces>(new Map());
  const surfaceRef = useRef<HTMLDivElement>(null);
  const closing = useRef(false);
  const restoreOnSelect = useRef(compactDropdown !== "pointer" && initialFocus !== "preserve");
  const triggerRef = useRef(returnFocusTo ?? anchor ?? document.activeElement as HTMLElement);
  const focusListenerRef = useRef<(event: FocusEvent) => void>();
  const closeMenu = () => {
    if (closing.current) return false;
    closing.current = true;
    window.removeEventListener("focusin", focusListenerRef.current!);
    onClose();
    return true;
  };
  const dismiss = () => { if (!closeMenu()) return false; triggerRef.current?.focus({ preventScroll: true }); return true; };
  const escapeMenu = () => {
    // Hover opens a flyout without moving focus into it. Use the last mounted
    // surface's ArrowLeft action, regardless of which surface received Escape.
    const back = escapeBehavior === "back" && [...surfaces.current.values()].at(-1);
    if (back) back();
    else if (dismiss()) onEscape?.();
  };

  // Dismiss on outside mousedown or Escape; arrow/Home/End roving focus
  useEffect(() => {
    if (!visible) return;
    if (anchor && isElementHiddenOrDetached(anchor)) {
      closeMenu();
      return;
    }
    const containsEvent = (event: Event) => (anchor != null && event.composedPath().includes(anchor))
      || [...surfaces.current.keys()].some(surface => event.composedPath().includes(surface));
    const handleMouseDown = (e: MouseEvent) => {
      if (!containsEvent(e)) closeMenu();
    };
    const handleClick = (e: MouseEvent) => {
      if (!containsEvent(e)) closeMenu();
    };
    const handleFocus = (event: FocusEvent) => {
      if (!containsEvent(event)) closeMenu();
    };
    const handleDocumentKeyDown = (event: globalThis.KeyboardEvent) => {
      // TlQv switches to key navigation on the first key in either surface.
      if (!restoreOnSelect.current && containsEvent(event)) restoreOnSelect.current = true;
      if (event.key !== "Escape" || event.defaultPrevented || isImeComposingEvent(event)) return;
      // If a higher modal dialog opened above this menu holds focus (without containing this menu), let it handle Escape first.
      const activeEl = document.activeElement;
      const activeModal = activeEl instanceof Element ? activeEl.closest('[role="dialog"][aria-modal="true"]') : null;
      const hostModal = (anchor ?? triggerRef.current)?.closest('[role="dialog"][aria-modal="true"]') ?? null;
      if (activeModal && activeModal !== hostModal && ![...surfaces.current.keys()].some(surface => activeModal.contains(surface))) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation?.();
      escapeMenu();
    };
    focusListenerRef.current = handleFocus;
    // Watch anchor connection and visibility ancestors so hiding/unmounting the owning panel dismisses without stealing focus.
    const mutationObserver = anchor ? new MutationObserver(() => {
      if (isElementHiddenOrDetached(anchor)) closeMenu();
    }) : null;
    if (anchor && mutationObserver) {
      let current: HTMLElement | null = anchor;
      while (current) {
        mutationObserver.observe(current, { attributes: true, attributeFilter: ["hidden", "style", "class"], childList: true });
        current = current.parentElement;
      }
    }
    // Dismiss immediately on outside click (runs after the opening event has
    // already finished bubbling); defer mousedown/focusin by one tick so the
    // opening gesture cannot immediately dismiss the menu.
    document.addEventListener("keydown", handleDocumentKeyDown, true);
    window.addEventListener("click", handleClick);
    const timer = window.setTimeout(() => {
      window.addEventListener("mousedown", handleMouseDown);
      window.addEventListener("focusin", handleFocus);
    }, 0);
    return () => {
      window.clearTimeout(timer);
      mutationObserver?.disconnect();
      document.removeEventListener("keydown", handleDocumentKeyDown, true);
      window.removeEventListener("click", handleClick);
      window.removeEventListener("mousedown", handleMouseDown);
      window.removeEventListener("focusin", handleFocus);
    };
  }, [onClose, onEscape, escapeBehavior, anchor, visible]);
  useEffect(() => { if (!visible) closeMenu(); }, [visible]);

  const select = (item: ContextMenuItem, event?: ReactMouseEvent<HTMLButtonElement>) => {
    if (item.closeOnSelect === false) { item.onClick?.(event); return; }
    if (restoreOnSelect.current ? dismiss() : closeMenu()) item.onClick?.(event);
  };
  return visible ? createPortal(<MenuSurface items={items} submenuIcon={submenuIcon} menuFlyouts={menuFlyouts} position={position} surfaces={surfaces.current} onDismiss={escapeMenu} onSelect={select}
    id={id} ariaLabel={ariaLabel} className={className} style={style} itemFontSize={itemFontSize} trigger={anchor} side={side} align={resolvedAlign} alignOffset={alignOffset} initialFocus={initialFocus} compactDropdown={!!compactDropdown} transformDropdown={transformDropdown} pointAnchor={pointAnchor} loopTab={loopTab} surfaceRef={surfaceRef} />, document.body) : null;
};

const surfaceStyle: CSSProperties = {
  position: "fixed", zIndex: "var(--z-context-menu)",
  maxWidth: "calc(100vw - 16px)",
  maxHeight: "calc(100dvh - 16px)", overflowY: "auto", padding: "4px", outline: "none",
  // Keep initial and reactive placement synchronous even when global
  // reduced-motion collapses all transition-durations to 0.01ms.
  transitionProperty: "none",
};

type Point = { x: number; y: number };

function isElementHiddenOrDetached(target: HTMLElement): boolean {
  if (!target.isConnected) return true;
  let current: HTMLElement | null = target;
  while (current) {
    if (current.hasAttribute("hidden") || getComputedStyle(current).display === "none") return true;
    current = current.parentElement;
  }
  return false;
}
const containsPoint = (point: Point, polygon: Point[]) => {
  let inside = false;
  for (let i = 0, previous = polygon.length - 1; i < polygon.length; previous = i++) {
    const a = polygon[i], b = polygon[previous];
    if ((a.y > point.y) !== (b.y > point.y) && point.x < (b.x - a.x) * (point.y - a.y) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
};

// ChatGPT 26.1212.21740, TlQv → JJIm → C44c / Yln5 (and 999019 WX8l → 182679 G6yb align="end").
function menuItemWithHint(item: ContextMenuItem, key: string, button: React.ReactElement) {
  const row = item.hoverTooltip
    ? <Tip key={key} side="bottom" pointerOnly content={item.hoverTooltip}>{button}</Tip>
    : button;
  return item.wrapRow ? item.wrapRow(row, key) : row;
}

// 49173 G6yb.e_ → RTGd.O and qb5k.o. Radix positions the outer wrapper
// (including the 1px margin), aligning the first child to its trigger.
function placeMenuFlyout(row: DOMRect, menu: DOMRect, width: number, height: number, style: CSSStyleDeclaration) {
  const scale = window.devicePixelRatio || 1;
  const snap = (value: number) => Math.round(value * scale) / scale;
  const zoom = desktop()?.vscodeWorkbench?.getParentZoomFactor?.() || 1;
  const offset = 5 - zoom + Math.max(row.left - menu.left, menu.right - row.right, 0);
  const right = window.innerWidth - row.right - 6;
  const left = row.left - 6;
  const flip = right < width + 2 + offset && left > right;
  const x = flip ? row.left - offset - width - 2 : row.right + offset;
  const top = row.top - (parseFloat(style.paddingTop) || 0) - 1;
  const y = Math.max(6, Math.min(top, window.innerHeight - 6 - height - 2));
  return { x: snap(x) + 1, y: snap(y) + 1, side: flip ? "left" as const : "right" as const };
}

// Popper snaps its wrapper to device pixels before MenuList's 1px margin or auto submenu margins apply.
function placeCompactDropdown(rect: DOMRect, width: number, height: number, flyout: boolean, align: "start" | "end" = "start", alignOffset = 0) {
  const ratio = window.devicePixelRatio || 1;
  const snap = (value: number) => Math.round(value * ratio) / ratio;
  if (flyout) {
    // The wrapper includes 3px on each side and -6px / 1px vertically.
    const wrapperWidth = width + 6, wrapperHeight = height - 5;
    const right = window.innerWidth - rect.right - 12;
    const left = rect.left - 12;
    const flip = right < wrapperWidth && left > right;
    const x = flip ? rect.left - wrapperWidth : rect.right;
    const y = Math.max(30, Math.min(rect.top, window.innerHeight - 30 - wrapperHeight));
    return { x: snap(x) + 3, y: snap(y) - 6, side: flip ? "left" as const : "right" as const };
  }
  const wrapperWidth = width + 2, wrapperHeight = height + 2;
  const bottom = window.innerHeight - rect.bottom - 6;
  const top = rect.top - 6;
  const flip = bottom < wrapperHeight + 4 && top > bottom;
  const targetX = align === "end" ? rect.right - wrapperWidth - alignOffset : rect.left + alignOffset;
  const x = Math.max(6, Math.min(targetX, window.innerWidth - 6 - wrapperWidth));
  const y = flip ? rect.top - 4 - wrapperHeight : rect.bottom + 4;
  return { x: snap(x) + 1, y: snap(y) + 1, side: flip ? "top" as const : "bottom" as const };
}

// rmk3 → Yunp → GPqt. A 1px margin surrounds the menu. Only the root
// has a 2px side offset. A submenu aligns 11px above its trigger.
function placePointMenu(point: Point, parent: DOMRect | undefined, width: number, height: number) {
  const ratio = window.devicePixelRatio || 1;
  const snap = (value: number) => Math.round(value * ratio) / ratio;
  const left = parent?.left ?? point.x, right = parent?.right ?? point.x;
  const available = window.innerWidth - right;
  const flip = available < width + 2 + 6 + (parent ? 0 : 2) && left > available;
  const y = parent ? parent.top - 11 : point.y;
  const minimum = Math.min(6, parent?.bottom ?? point.y);
  return {
    x: snap(flip ? left - width - 2 : right),
    y: snap(Math.max(minimum, Math.min(y, window.innerHeight - 6 - height - 2))),
    side: flip ? "left" as const : "right" as const,
  };
}

function MenuSurface({ items, submenuIcon, menuFlyouts, position, anchor, trigger, compactDropdown, transformDropdown, pointAnchor, side, align = "end", alignOffset = 0, initialFocus, loopTab = false, surfaces, onDismiss, onSelect, onBack, id, ariaLabel, className, style, itemFontSize, maxHeight, alignToParentBottom, surfaceRef }: {
  items: ContextMenuItem[];
  submenuIcon?: React.ReactNode;
  position: { x: number; y: number };
  anchor?: HTMLButtonElement;
  trigger?: HTMLElement;
  compactDropdown?: boolean;
  transformDropdown?: boolean;
  menuFlyouts?: boolean;
  pointAnchor?: boolean;
  side?: "top" | "bottom" | "left" | "right";
  align?: "start" | "end";
  alignOffset?: number;
  initialFocus?: ContextMenuProps["initialFocus"];
  loopTab?: boolean;
  surfaces: MenuSurfaces;
  onDismiss: () => void;
  onSelect: (item: ContextMenuItem, event?: ReactMouseEvent<HTMLButtonElement>) => void;
  onBack?: () => void;
  id?: string;
  ariaLabel?: string;
  className?: string;
  style?: CSSProperties;
  maxHeight?: number;
  itemFontSize?: string;
  alignToParentBottom?: boolean;
  surfaceRef?: RefObject<HTMLDivElement>;
}) {
  const sourceThemeStyle = useCodeSourceThemeStyle();
  const ownRef = useRef<HTMLDivElement>(null);
  const ref = surfaceRef ?? ownRef;
  const submenuRef = useRef<HTMLDivElement>(null);
  const [adjusted, setAdjusted] = useState<Point & { side: NonNullable<ContextMenuProps["side"]> }>({ ...position, side: "right" });
  const [submenu, setSubmenu] = useState<{ key: string; anchor: HTMLButtonElement; focusFirst: boolean } | null>(null);
  const [tabStop, setTabStop] = useState<string | null>(null);
  const typeahead = useRef({ value: "", time: 0 });
  const hover = useRef<{ key: string; timer: number } | null>(null);
  const grace = useRef<{ side: "left" | "right"; area: Point[]; timer: number } | null>(null);
  const pointer = useRef({ x: 0, direction: "right" as "left" | "right" });
  const buttonRefs = useRef(new Map<string, HTMLButtonElement>());
  const prevLayoutRef = useRef(new Map<string, { index: number; top: number }>());
  const shiftedKeysRef = useRef(new Set<string>());
  const shiftPointerRef = useRef<Point | null>(null);
  const pointerPosRef = useRef<{ x: number; y: number; seen: boolean }>({ x: 0, y: 0, seen: false });
  const hoveredKeyRef = useRef<string | null>(null);
  const pressedRef = useRef<{ key: string; element: HTMLButtonElement } | null>(null);
  const rejectedClickRef = useRef<string | null>(null);
  const keyboardActivatingRef = useRef<HTMLElement | null>(null);
  const hadFocusInsideRef = useRef(false);

  const entries = (() => {
    const counts = new Map<string, number>();
    let separators = 0;
    return items.map((item) => {
      if (item.separator) {
        separators += 1;
        return { item, key: item.id ?? `sep:${separators}` };
      }
      if (item.sectionHeader) {
        const base = item.id ?? `hdr:${item.label}`;
        const nextCount = (counts.get(base) ?? 0) + 1;
        counts.set(base, nextCount);
        return { item, key: item.id ?? `${base}:${nextCount}` };
      }
      const base = item.id ?? `${item.content ? "custom" : "item"}:${item.label}`;
      const nextCount = (counts.get(base) ?? 0) + 1;
      counts.set(base, nextCount);
      return { item, key: item.id ?? `${base}:${nextCount}` };
    });
  })();
  const submenuEntry = submenu ? entries.find(entry => entry.key === submenu.key) : undefined;

  const reserveIcon = items.some(item => item.icon !== undefined || item.leadingCheckIcon !== undefined);
  const clearHover = () => { if (hover.current) window.clearTimeout(hover.current.timer); hover.current = null; };
  const clearGrace = () => { if (grace.current) window.clearTimeout(grace.current.timer); grace.current = null; };
  const clearDisplacementShield = () => {
    shiftedKeysRef.current.clear();
    shiftPointerRef.current = null;
    rejectedClickRef.current = null;
  };
  const captureLayout = () => {
    const nextLayout = new Map<string, { index: number; top: number }>();
    entries.forEach((entry, idx) => {
      if (entry.item.separator || entry.item.sectionHeader || entry.item.content) return;
      const el = buttonRefs.current.get(entry.key);
      if (!el) return;
      nextLayout.set(entry.key, { index: idx, top: el.getBoundingClientRect().top });
    });
    prevLayoutRef.current = nextLayout;
  };
  const pointerMovedSinceShift = (clientX: number, clientY: number) => {
    if (shiftPointerRef.current === null) return false;
    return Math.hypot(clientX - shiftPointerRef.current.x, clientY - shiftPointerRef.current.y) >= 2;
  };
  const recordPointerMove = (clientX: number, clientY: number) => {
    const hadIntent = pointerPosRef.current.seen || hoveredKeyRef.current !== null || pressedRef.current !== null;
    // Snapshot live row positions when the pointer first engages the menu so
    // initial placement or entrance motion settled beforehand cannot trip a shift.
    if (!hadIntent) captureLayout();
    pointerPosRef.current = { x: clientX, y: clientY, seen: true };
    if (shiftedKeysRef.current.size > 0 && pointerMovedSinceShift(clientX, clientY)) {
      clearDisplacementShield();
    }
  };
  const headingToSubmenu = (event: ReactMouseEvent) => grace.current?.side === pointer.current.direction
    && containsPoint({ x: event.clientX, y: event.clientY }, grace.current.area);
  const openSubmenu = (key: string, button: HTMLButtonElement, focusFirst: boolean) => {
    if (ref.current!.inert) return;
    clearHover(); clearGrace();
    if (compactDropdown && submenu?.key === key && submenuRef.current) {
      // m5dW keeps a roving tab stop for the lifetime of the mounted flyout.
      if (focusFirst) {
        const surface = submenuRef.current;
        const buttons = interactiveButtons(surface);
        surface.focus({ preventScroll: true });
        (buttons.find(item => item.tabIndex === 0) ?? buttons[0])?.focus({ preventScroll: true });
      }
      return;
    }
    setSubmenu({ key, anchor: button, focusFirst });
  };
  const enterItem = (event: ReactMouseEvent<HTMLButtonElement>, item: ContextMenuItem, itemKey: string, focusOnMove = false) => {
    const pointerStayed = pointerPosRef.current.seen
      && event.clientX === pointerPosRef.current.x
      && event.clientY === pointerPosRef.current.y;
    recordPointerMove(event.clientX, event.clientY);
    hoveredKeyRef.current = itemKey;
    if (shiftedKeysRef.current.has(itemKey) && !pointerMovedSinceShift(event.clientX, event.clientY)) return;
    shiftedKeysRef.current.delete(itemKey);
    if (headingToSubmenu(event)) return;
    clearGrace();
    if (item.disabled) {
      clearHover(); setSubmenu(null);
      (item.focusableWhenDisabled ? event.currentTarget : ref.current!).focus({ preventScroll: true });
      return;
    }
    const button = event.currentTarget;
    if (focusOnMove || !pointerStayed) button.focus({ preventScroll: true });
    if (!item.submenu || submenu?.key === itemKey) { clearHover(); return; }
    if (hover.current?.key === itemKey) return;
    clearHover();
    hover.current = { key: itemKey, timer: window.setTimeout(() => {
      openSubmenu(itemKey, button, false);
      button.focus({ preventScroll: true });
    }, menuFlyouts ? 200 : compactDropdown || pointAnchor ? 100 : 200) };
  };
  const leaveItem = (event: ReactMouseEvent<HTMLButtonElement>, itemKey: string) => {
    if (hoveredKeyRef.current === itemKey) hoveredKeyRef.current = null;
    clearHover();
    // A checked item can move when the parent menu drops a row. Chromium then
    // emits mouseleave at the same coordinates, without any pointer movement.
    if (compactDropdown && shiftedKeysRef.current.has(itemKey) && document.activeElement === event.currentTarget
      && !pointerMovedSinceShift(event.clientX, event.clientY)) return;
    if (submenu?.key !== itemKey || !submenuRef.current) {
      if (!headingToSubmenu(event)) {
        if (compactDropdown) setTabStop(null);
        setSubmenu(null);
        ref.current!.focus({ preventScroll: true });
      }
      return;
    }
    clearGrace();
    // A fast pointer move can land inside the flyout without another move
    // event on the parent. Its actual destination takes precedence over the
    // cached direction used for the diagonal corridor between the surfaces.
    if (event.relatedTarget instanceof Node && submenuRef.current.contains(event.relatedTarget)) return;
    const rect = submenuRef.current.getBoundingClientRect();
    const side = submenuRef.current.dataset.side as "left" | "right";
    const near = side === "right" ? rect.left : rect.right;
    const far = side === "right" ? rect.right : rect.left;
    grace.current = { side, area: [{ x: event.clientX + (side === "right" ? -5 : 5), y: event.clientY },
      { x: near, y: rect.top }, { x: far, y: rect.top }, { x: far, y: rect.bottom }, { x: near, y: rect.bottom }],
      timer: window.setTimeout(() => { grace.current = null; }, 300) };
    if (!headingToSubmenu(event)) {
      clearGrace();
      if (compactDropdown) setTabStop(null);
      setSubmenu(null);
      ref.current!.focus({ preventScroll: true });
    }
  };
  useEffect(() => {
    const cancelHover = () => { clearHover(); clearGrace(); };
    document.addEventListener("keydown", cancelHover, true);
    return () => { cancelHover(); document.removeEventListener("keydown", cancelHover, true); };
  }, []);
  useEffect(() => {
    const hoverItem = hover.current ? entries.find(entry => entry.key === hover.current?.key)?.item : undefined;
    if (hover.current && (!hoverItem?.submenu || hoverItem.disabled)) clearHover();
    if (submenu && (!submenuEntry?.item.submenu || submenuEntry.item.disabled)) setSubmenu(null);
  }, [items, submenu, entries, submenuEntry]);

  // Adjust position to stay within viewport before measuring row displacement.
  useLayoutEffect(() => {
    const el = ref.current!;
    const applyAdjusted = (next: Point & { side: NonNullable<ContextMenuProps["side"]> }) => {
      setAdjusted(current => current.x === next.x && current.y === next.y && current.side === next.side ? current : next);
    };
    const place = () => {
      // Placement uses layout size; the menu's entrance transform only affects paint.
      const width = el.offsetWidth, height = el.offsetHeight;
      const parent = anchor?.getBoundingClientRect();
      if (pointAnchor) {
        applyAdjusted(placePointMenu(position, parent, width, height));
        return;
      }
      const triggerRect = trigger?.getBoundingClientRect();
      const reference = parent ?? triggerRect;
      if (menuFlyouts && parent && anchor) {
        const menu = anchor.closest('[role="menu"]')?.getBoundingClientRect();
        if (menu) {
          applyAdjusted(placeMenuFlyout(parent, menu, width, height, getComputedStyle(el)));
          return;
        }
      }
      if (compactDropdown && reference) {
        applyAdjusted(placeCompactDropdown(reference, width, height, !!parent, align, alignOffset));
        return;
      }
      const parentMenu = anchor?.closest('[role="menu"]')!.getBoundingClientRect();
      const offset = parent && parentMenu ? 4 + (alignToParentBottom ? 0 : Math.max(parent.left - parentMenu.left, parentMenu.right - parent.right, 0)) : 0;
      const opensLeft = parent != null && parent.right + offset + width + 8 > window.innerWidth;
      const x = parent ? (opensLeft ? parent.left - width - offset : parent.right + offset)
        : triggerRect ? side === "right" ? triggerRect.right + 4 : side === "left" ? triggerRect.left - width - 4
          : align === "start" ? triggerRect.left + alignOffset : triggerRect.right - width - alignOffset : position.x;
      const y = parent ? alignToParentBottom ? parent.bottom + 4 - height : parent.top - Number.parseFloat(getComputedStyle(el).paddingTop)
        : triggerRect ? side === "top" ? triggerRect.top - height - 6 : side === "bottom" ? triggerRect.bottom + 6
          : align === "start" ? triggerRect.top + alignOffset : triggerRect.bottom - height - alignOffset : position.y;
      applyAdjusted({
        x: Math.max(8, Math.min(x, window.innerWidth - width - 8)),
        y: Math.max(8, Math.min(y, window.innerHeight - height - 8)),
        side: opensLeft ? "left" : "right",
      });
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(el);
    if (trigger) {
      let current: HTMLElement | null = trigger;
      while (current) {
        observer.observe(current);
        current = current.parentElement;
      }
    }
    const followScroll = (event: Event) => { if (!event.composedPath().includes(el)) place(); };
    window.addEventListener("resize", place);
    window.addEventListener("scroll", followScroll, true);
    return () => { observer.disconnect(); window.removeEventListener("resize", place); window.removeEventListener("scroll", followScroll, true); };
  }, [position, anchor, trigger, side, align, alignOffset, alignToParentBottom, compactDropdown, menuFlyouts, pointAnchor]);

  useLayoutEffect(() => {
    const nextLayout = new Map<string, { index: number; top: number }>();
    const prevLayout = prevLayoutRef.current;
    const hasPointerIntent = pointerPosRef.current.seen || hoveredKeyRef.current !== null || pressedRef.current !== null;
    const changedSlots = new Set<number>();
    const newlyShifted = new Set<string>();
    entries.forEach((entry, idx) => {
      if (entry.item.separator || entry.item.sectionHeader || entry.item.content) return;
      const el = buttonRefs.current.get(entry.key);
      if (!el) return;
      const top = el.getBoundingClientRect().top;
      nextLayout.set(entry.key, { index: idx, top });
      if (prevLayout.size > 0 && hasPointerIntent) {
        const prev = prevLayout.get(entry.key);
        if (!prev) {
          newlyShifted.add(entry.key);
          changedSlots.add(idx);
        } else if (prev.index !== idx || Math.abs(top - prev.top) > 1) {
          newlyShifted.add(entry.key);
          changedSlots.add(prev.index);
          changedSlots.add(idx);
        }
      }
    });
    if (changedSlots.size > 0) {
      entries.forEach((entry, idx) => {
        if (!entry.item.separator && !entry.item.sectionHeader && !entry.item.content && changedSlots.has(idx)) {
          newlyShifted.add(entry.key);
        }
      });
    }
    if (newlyShifted.size > 0) {
      for (const key of newlyShifted) shiftedKeysRef.current.add(key);
      shiftPointerRef.current = pointerPosRef.current.seen
        ? { x: pointerPosRef.current.x, y: pointerPosRef.current.y }
        : null;
      if (pressedRef.current && shiftedKeysRef.current.has(pressedRef.current.key)) {
        rejectedClickRef.current = pressedRef.current.key;
        pressedRef.current = null;
      }
    }
    prevLayoutRef.current = nextLayout;
  }, [entries]);

  const interactiveButtons = (container: HTMLElement) =>
    Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        loopTab ? "button:not(:disabled)" : 'button[role^="menuitem"]:not(:disabled)',
      ),
    ).filter(button => !button.closest("[hidden]"));

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Enter" || event.key === " ") {
      const target = event.target;
      if (compactDropdown && target instanceof HTMLButtonElement && target.dataset.menuIndex !== undefined) {
        if (isImeComposingEvent(event)) return;
        const searching = typeahead.current.value && Date.now() - typeahead.current.time < 1000;
        if (event.key !== " " || !searching) {
          event.preventDefault();
          event.stopPropagation();
          const entry = entries[Number(target.dataset.menuIndex)];
          if (!entry || entry.item.disabled) return;
          if (entry.item.submenu) openSubmenu(entry.key, target, true);
          else {
            // m5dW.MenuItem activates on keydown, including Space, via its click handler.
            keyboardActivatingRef.current = target;
            target.click();
          }
          return;
        }
      } else if (target instanceof HTMLElement) keyboardActivatingRef.current = target;
    }
    if (event.key === "Tab") {
      event.preventDefault(); event.stopPropagation();
      if (loopTab) {
        clearDisplacementShield();
        const buttons = interactiveButtons(event.currentTarget);
        if (buttons.length) {
          const current = buttons.findIndex(button => button === document.activeElement);
          const delta = event.shiftKey ? -1 : 1;
          const next = current < 0
            ? (event.shiftKey ? buttons.length - 1 : 0)
            : (current + delta + buttons.length) % buttons.length;
          buttons[next].focus();
          buttons[next].scrollIntoView?.({ block: "nearest" });
        }
      }
      return;
    }
    if (event.key === "Escape") {
      if (event.defaultPrevented || isImeComposingEvent(event)) return;
      event.stopPropagation();
      event.nativeEvent.stopImmediatePropagation?.();
      event.preventDefault();
      onDismiss();
      return;
    }
    if (event.key === "ArrowLeft" && onBack) { event.preventDefault(); event.stopPropagation(); onBack(); return; }
    if (event.key === "ArrowRight") {
      const button = document.activeElement as HTMLButtonElement;
      const index = Number(button.dataset.menuIndex);
      const entry = entries[index];
      if (entry?.item.submenu && !entry.item.disabled) { event.preventDefault(); event.stopPropagation(); openSubmenu(entry.key, button, true); }
      return;
    }
    if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey
      && !(loopTab && event.key === " ")
      && !(event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement || (event.target as HTMLElement).isContentEditable)) {
      // Codex 49173 zuK9.A. Nested menus own their own letters. Do not
      // activate a command on repeat or while the IME is composing.
      if (!event.defaultPrevented && !event.shiftKey && !event.repeat && !isImeComposingEvent(event)
        && /^[a-z]$/i.test(event.key) && event.target instanceof HTMLElement
        && event.target.closest('[role="menu"]') === event.currentTarget) {
        const key = event.key.toUpperCase();
        const entry = items.find(item => item.menuShortcut === key && !item.disabled && item.onClick);
        if (entry) {
          event.preventDefault();
          event.stopPropagation();
          onSelect(entry);
          return;
        }
      }
      const now = Date.now();
      const previous = now - typeahead.current.time < 1000 ? typeahead.current.value : "";
      if (event.key === " " && !previous) return;
      if (event.key === " ") event.preventDefault();
      const value = `${previous}${event.key.toLocaleLowerCase()}`;
      typeahead.current = { value, time: now };
      const query = [...value].every(char => char === value[0]) ? value[0] : value;
      const buttons = interactiveButtons(event.currentTarget);
      const current = buttons.indexOf(document.activeElement as HTMLButtonElement);
      const start = query.length === 1 ? current + 1 : Math.max(current, 0);
      const ordered = [...buttons.slice(start), ...buttons.slice(0, start)];
      const match = ordered.find(button => {
        const label = button.dataset.menuIndex !== undefined
          ? items[Number(button.dataset.menuIndex)]?.label ?? ""
          : button.textContent || button.getAttribute("aria-label") || "";
        return label.toLocaleLowerCase().startsWith(query);
      });
      if (match) {
        clearDisplacementShield();
        event.preventDefault();
        event.stopPropagation();
        match.focus();
        match.scrollIntoView?.({ block: "nearest" });
      }
      return;
    }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    clearDisplacementShield();
    event.preventDefault(); event.stopPropagation();
    const buttons = interactiveButtons(event.currentTarget);
    const current = buttons.findIndex(button => button === document.activeElement);
    const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1
      : current < 0 ? (event.key === "ArrowDown" ? 0 : buttons.length - 1)
      : Math.max(0, Math.min(buttons.length - 1, current + (event.key === "ArrowDown" ? 1 : -1)));
    buttons[next]?.focus();
    buttons[next]?.scrollIntoView?.({ block: "nearest" });
  };

  // Updating the callback in place preserves mount order on rerender or resize.
  useLayoutEffect(() => { surfaces.set(ref.current!, onBack); }, [surfaces, ref, onBack]);
  useLayoutEffect(() => {
    const el = ref.current!;
    return () => { surfaces.delete(el); };
  }, [surfaces, ref]);

  // Focus the menu so keyboard events work
  const initialFocusApplied = useRef(false);
  useEffect(() => {
    if (initialFocus === "preserve") return;
    const surface = ref.current!;
    if (initialFocus) {
      if (initialFocusApplied.current) return;
      const target = interactiveButtons(surface).at(initialFocus === "last" ? -1 : 0);
      if (target) {
        initialFocusApplied.current = true;
        if (document.activeElement === surface || !surface.contains(document.activeElement)) {
          if (compactDropdown && anchor) surface.focus({ preventScroll: true });
          target.focus({ preventScroll: true });
        }
      } else if (document.activeElement === surface || !surface.contains(document.activeElement)) {
        surface.focus({ preventScroll: true });
      }
    } else if (!anchor) {
      surface.focus({ preventScroll: true });
    }
  }, [anchor, compactDropdown, initialFocus, loopTab, initialFocus ? items : null]);

  useLayoutEffect(() => {
    const surface = ref.current;
    if (!surface || submenu) return;
    const active = document.activeElement;
    const orphaned = !active || active === document.body || active === document.documentElement;
    if (orphaned && hadFocusInsideRef.current) {
      (interactiveButtons(surface)[0] ?? surface).focus({ preventScroll: true });
    }
  }, [items, submenu, loopTab]);

  // GPqt / O5ge translate from a fixed origin at high density. A .5px
  // CSS inset rounds to a different physical pixel during flyout paint.
  const translateFlyout = pointAnchor && anchor && window.devicePixelRatio >= 1.5;
  // Snap the wrapper, leaving the original 1px inset (3/-6 on flyouts)
  // inside the transformed layer. Rounding the combined coordinates shifts
  // glyphs by one device pixel at 90% zoom on a Retina display.
  const inset = compactDropdown && transformDropdown ? (anchor ? { x: 3, y: -6 } : { x: 1, y: 1 }) : undefined;
  return <>
    <div
      ref={ref}
      id={id}
      className={className ? `context-menu-surface ${className}` : "context-menu-surface"}
      tabIndex={-1}
      role="menu"
      data-source-code-theme={sourceThemeStyle ? "true" : undefined}
      data-side={anchor || compactDropdown || pointAnchor ? adjusted.side : side}
      data-point-menu={pointAnchor ? (anchor ? "submenu" : "root") : undefined}
      onFocusCapture={() => { hadFocusInsideRef.current = true; }}
      onBlurCapture={event => {
        if (event.relatedTarget instanceof Node && !ref.current?.contains(event.relatedTarget)) {
          hadFocusInsideRef.current = false;
        }
      }}
      onKeyDown={handleKeyDown}
      onMouseEnter={event => {
        // The menu can appear under a stationary pointer. Seed displacement
        // protection without moving keyboard focus or starting a flyout.
        if (!pointerPosRef.current.seen) recordPointerMove(event.clientX, event.clientY);
      }}
      onPointerMoveCapture={event => recordPointerMove(event.clientX, event.clientY)}
      onMouseMoveCapture={event => {
        if (event.clientX !== pointer.current.x) pointer.current.direction = event.clientX > pointer.current.x ? "right" : "left";
        pointer.current.x = event.clientX;
        recordPointerMove(event.clientX, event.clientY);
      }}
      aria-label={ariaLabel ?? anchor?.textContent ?? undefined}
      style={{ ...sourceThemeStyle, ...surfaceStyle, "--mc-menu-origin": anchor ? adjusted.side === "left" ? "top right" : "top left"
        : side === "top" ? "bottom center" : side === "right" ? `${align === "end" ? "bottom" : "top"} left`
          : side === "left" ? `${align === "end" ? "bottom" : "top"} right` : "top center",
        ...(compactDropdown && { padding: 6, maxWidth: "min(320px, calc(100vw - 16px))", maxHeight: "min(350px, calc(100dvh - 16px))" }),
        ...(pointAnchor && { padding: 6, margin: 1, translate: anchor ? undefined : adjusted.side === "left" ? "-2px" : "2px" }),
        ...style, ...(maxHeight === undefined ? {} : { maxHeight: `min(${maxHeight}px, calc(100dvh - 16px))` }),
        ...(inset ? {
          left: inset.x, top: inset.y, willChange: "transform",
          translate: `${adjusted.x - inset.x}px ${adjusted.y - inset.y}px`,
        } : translateFlyout
          ? { left: 0, top: 0, translate: `${adjusted.x}px ${adjusted.y}px`, willChange: "transform" }
          : { left: adjusted.x, top: adjusted.y }) } as CSSProperties & { "--mc-menu-origin": string }}
    >
      {entries.map(({ item, key: itemKey }, i) =>
        item.separator ? (
          <div
            key={itemKey}
            role="separator"
            style={{
              height: 1,
              background: "var(--border-subtle)",
              margin: "4px 8px",
            }}
          />
        ) : item.sectionHeader ? (
          <div
            key={itemKey}
            role="presentation"
            className="mc-menu-section-header"
            style={{
              padding: menuFlyouts ? "4px 8px" : "5px 8px 3px",
              fontSize: menuFlyouts ? "var(--text-sm)" : "var(--mc-font-caption, 11.5px)",
              lineHeight: menuFlyouts ? 1.428571 : 1.35,
              color: menuFlyouts ? "var(--codex-text-foreground-tertiary)" : "var(--text-muted)",
              userSelect: "none",
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
          >
            {item.label}
          </div>
        ) : item.content ? <div key={itemKey} className="mc-menu-custom-row" role="group" aria-label={item.label}>{item.content}</div> : menuItemWithHint(item, itemKey,
          <button
            ref={el => {
              if (el) buttonRefs.current.set(itemKey, el);
              else buttonRefs.current.delete(itemKey);
            }}
            key={itemKey}
            type="button"
            tabIndex={compactDropdown && tabStop === itemKey ? 0 : -1}
            role={item.checked === undefined ? "menuitem" : item.checkType === "checkbox" ? "menuitemcheckbox" : "menuitemradio"}
            aria-label={item.ariaLabel}
            aria-current={item.currentPage ? "page" : undefined}
            aria-description={item.ariaDescription}
            onContextMenu={item.onContextMenu}
            aria-checked={item.checked}
            data-menu-index={i}
            aria-disabled={item.disabled || undefined}
            aria-haspopup={item.submenu ? "menu" : undefined}
            aria-expanded={item.submenu ? submenu?.key === itemKey : undefined}
            title={item.tooltip}
            className="mc-menu-item"
            data-danger={item.danger || undefined}
            disabled={item.disabled && !item.focusableWhenDisabled}
            onMouseEnter={item.disabled && item.focusableWhenDisabled ? event => enterItem(event, item, itemKey) : undefined}
            onMouseMove={event => enterItem(event, item, itemKey, true)}
            onMouseLeave={event => leaveItem(event, itemKey)}
            onPointerDown={event => {
              if (item.disabled) return;
              if (!pointerPosRef.current.seen && hoveredKeyRef.current === null && pressedRef.current === null) {
                captureLayout();
              }
              if (shiftedKeysRef.current.has(itemKey) && !pointerMovedSinceShift(event.clientX, event.clientY)) {
                event.preventDefault();
                pressedRef.current = null;
                rejectedClickRef.current = itemKey;
                return;
              }
              shiftedKeysRef.current.delete(itemKey);
              rejectedClickRef.current = null;
              pressedRef.current = { key: itemKey, element: event.currentTarget };
            }}
            onMouseDown={event => {
              if (item.disabled) return;
              if (!pointerPosRef.current.seen && hoveredKeyRef.current === null && pressedRef.current === null) {
                captureLayout();
              }
              if (shiftedKeysRef.current.has(itemKey) && !pointerMovedSinceShift(event.clientX, event.clientY)) {
                event.preventDefault();
                pressedRef.current = null;
                rejectedClickRef.current = itemKey;
                return;
              }
              shiftedKeysRef.current.delete(itemKey);
              rejectedClickRef.current = null;
              pressedRef.current = { key: itemKey, element: event.currentTarget };
            }}
            onFocus={() => {
              if (compactDropdown) setTabStop(itemKey);
              if (submenu?.key !== itemKey) setSubmenu(null);
            }}
            onClick={event => {
              const fromKeyboard = keyboardActivatingRef.current === event.currentTarget;
              keyboardActivatingRef.current = null;
              if (item.disabled) { event.preventDefault(); return; }
              if (fromKeyboard) {
                clearDisplacementShield();
                pressedRef.current = null;
                if (item.submenu) openSubmenu(itemKey, event.currentTarget, true);
                else onSelect(item, event);
                return;
              }
              const movedAfterShift = pointerMovedSinceShift(event.clientX, event.clientY);
              const blockedByShift = (shiftedKeysRef.current.has(itemKey) && !movedAfterShift)
                || rejectedClickRef.current === itemKey;
              const stalePress = pressedRef.current !== null
                && (pressedRef.current.key !== itemKey || pressedRef.current.element !== event.currentTarget);
              pressedRef.current = null;
              rejectedClickRef.current = null;
              if (blockedByShift || stalePress) return;
              if (item.submenu) {
                // m5dW.MenuSubTrigger keeps pointer focus here, even on a second click.
                if (compactDropdown) event.currentTarget.focus({ preventScroll: true });
                openSubmenu(itemKey, event.currentTarget, !compactDropdown);
              } else onSelect(item, event);
            }}
            style={{
              display: "flex",
              alignItems: "center",
              gap: "var(--mc-menu-row-gap, 6px)",
              width: "100%",
              minHeight: 0,
              textAlign: "left",
              background: "transparent",
              border: 0,
              color: item.danger ? "var(--state-danger)" : "var(--text-primary)",
              cursor: item.disabled || compactDropdown ? "default" : "pointer",
              padding: "var(--mc-menu-item-padding, 5px 8px)",
              height: "var(--mc-menu-item-height, auto)",
              fontSize: itemFontSize ?? "var(--mc-menu-item-font-size, var(--text-chrome))",
              lineHeight: "var(--mc-menu-item-line-height, 1.4285714286)",
              opacity: item.disabled ? 0.5 : 1,
            }}
          >
            <span className="mc-menu-content">
              {reserveIcon && <span aria-hidden="true" className="mc-menu-leading-icon shrink-0" style={{ display: "inline-flex", width: item.iconWidth ?? 16, alignItems: "center", justifyContent: "center" }}>
                {item.leadingCheckIcon !== undefined ? item.checked && item.leadingCheckIcon : item.icon}
              </span>}
              {item.description === undefined ? <span className="flex-fill truncate">{item.label}</span>
                : <span className="flex-fill" style={{ minWidth: 0, display: "flex", flexDirection: "column", alignItems: "flex-start" }}>
                  <span>{item.label}</span>
                  <span className="mc-menu-description" style={{ color: "var(--text-muted)", fontSize: 12, lineHeight: "16px", whiteSpace: "normal" }}>{item.description}</span>
                </span>}
            </span>
            {item.shortcut && (
              <span
                aria-hidden="true"
                className="mc-menu-shortcut shrink-0"
                style={{
                  color: "var(--text-muted)",
                  marginLeft: 8,
                  fontFamily: "var(--font-ui)",
                  fontSize: "var(--mc-font-caption)",
                }}
              >
                {item.shortcut}
              </span>
            )}
            {item.leadingCheckIcon === undefined && (item.checkType === "radio" || item.checked) && (compactDropdown
              ? <span className="mc-dropdown-check" aria-hidden="true">{item.checked && (menuFlyouts
                ? <svg width="16" height="16" viewBox={replyActionIcons.copied.viewBox} fill="currentColor"><path d={replyActionIcons.copied.path} /></svg>
                : <SidebarSortSourceIcon kind="dropdown-check" />)}</span>
              : <span className="shrink-0" style={{ display: "inline-flex", visibility: item.checked ? "visible" : "hidden" }}><SidebarSortSourceIcon kind="sort-check" /></span>)}
            {item.rightIcon && (item.rightIconTooltip
              ? <Tip content={item.rightIconTooltip}><span className="shrink-0" aria-hidden="true">{item.rightIcon}</span></Tip>
              : <span className="shrink-0" aria-hidden="true">{item.rightIcon}</span>)}
            {item.submenu && (submenuIcon ?? (pointAnchor ? <ChevronRightCompact size={16} data-menu-source-icon="submenu" data-rtl-flip="" />
              : compactDropdown ? <SidebarSortSourceIcon kind="dropdown-chevron" /> : <MenuSourceIcon kind="submenu" />))}
          </button>,
        ),
      )}
    </div>
    {submenu && submenuEntry && !submenuEntry.item.disabled && submenuEntry.item.submenu && createPortal(<MenuSurface items={submenuEntry.item.submenu} submenuIcon={submenuIcon} menuFlyouts={menuFlyouts} position={{ x: 0, y: 0 }} anchor={submenu.anchor}
      className={[compactDropdown || pointAnchor ? className : className?.split(/\s+/).includes("mc-editor-menu-surface") ? "mc-editor-menu-surface" : "", submenuEntry.item.submenuClassName].filter(Boolean).join(" ") || undefined}
      ariaLabel={typeof submenuEntry.item.label === "string" ? submenuEntry.item.label : undefined}
      initialFocus={submenu.focusFirst ? "first" : undefined} surfaces={surfaces} onDismiss={onDismiss} onSelect={onSelect}
      itemFontSize={itemFontSize}
      compactDropdown={compactDropdown} transformDropdown={transformDropdown} pointAnchor={pointAnchor} surfaceRef={submenuRef}
      alignToParentBottom={submenuEntry.item.alignToParentBottom}
      maxHeight={submenuEntry.item.submenuMaxHeight}
      onBack={() => { const button = submenu.anchor; setSubmenu(null); button.focus({ preventScroll: true }); }} />, document.body)}
  </>;
}
