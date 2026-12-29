import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ComponentPropsWithoutRef, type KeyboardEvent } from "react";
import { createPortal, flushSync } from "react-dom";
import { isImeComposingEvent } from "../hooks/useFocusTrap";
import { useI18n } from "../i18n";
import { MenuControlSourceIcon } from "../lib/menu-control-source-icons";
import { useRetainFloatingSidebar } from "./floating-sidebar";

type Mode = "cowork" | "code";
type ModeMenu = { id: string; anchor: HTMLButtonElement; keyboard: boolean };

// RSO8.lM → pVJk.W.Trigger → Bi9M. The primary press toggles before
// mouseup. The subsequent click must not reopen a just-dismissed menu.
export function useSidebarModeMenu() {
  const id = useId();
  const [menu, setMenu] = useState<ModeMenu | null>(null);
  const close = useCallback(() => setMenu(null), []);
  const triggerProps: ComponentPropsWithoutRef<"button"> = {
    "aria-haspopup": "menu",
    "aria-expanded": Boolean(menu),
    "aria-controls": menu?.id,
    onPointerDown(event) {
      if (event.defaultPrevented || event.button !== 0 || event.ctrlKey) return;
      if (!menu) event.preventDefault();
      setMenu(menu ? null : { id, anchor: event.currentTarget, keyboard: false });
    },
    onKeyDown(event) {
      if (event.defaultPrevented || isImeComposingEvent(event)) return;
      if (!["Enter", " ", "ArrowDown"].includes(event.key)) return;
      event.preventDefault();
      event.stopPropagation();
      setMenu(menu && event.key !== "ArrowDown" ? null : { id, anchor: event.currentTarget, keyboard: true });
    },
    onClick(event) {
      // Assistive activation without a preceding pointer/key event.
      if (event.detail === 0) setMenu(menu ? null : { id, anchor: event.currentTarget, keyboard: true });
    },
  };
  const openOnHover = useCallback((anchor: HTMLButtonElement) => setMenu({ id, anchor, keyboard: false }), [id]);
  return { menu, triggerProps, close, openOnHover };
}

export function SidebarModeMenu({ menu, mode, onClose, onRestoreFocus, onSelect }: {
  menu: ModeMenu;
  mode: Mode;
  onClose: () => void;
  onRestoreFocus: () => void;
  onSelect: (mode: Mode) => void;
}) {
  const { t: tr } = useI18n();
  useRetainFloatingSidebar();
  const surface = useRef<HTMLDivElement>(null);
  const pressedItem = useRef<HTMLButtonElement | null>(null);
  const search = useRef({ value: "", time: 0 });
  useLayoutEffect(() => {
    const element = surface.current!;
    const position = () => {
      const rect = menu.anchor.getBoundingClientRect();
      // pVJk.W.Content uses a 4px side offset, a 1px margin and 6px collision padding.
      const left = Math.max(7, Math.min(rect.left + 1, innerWidth - element.offsetWidth - 7));
      const top = rect.bottom + 5 + element.offsetHeight <= innerHeight - 7 ? rect.bottom + 5 : rect.top - element.offsetHeight - 5;
      element.style.left = left + "px";
      element.style.top = Math.max(7, top) + "px";
    };
    position();
    (menu.keyboard ? element.querySelector("button")! : element).focus({ preventScroll: true });
    window.addEventListener("resize", position);
    return () => window.removeEventListener("resize", position);
  }, [menu]);
  useEffect(() => {
    const outside = (event: MouseEvent) => {
      if (!surface.current?.contains(event.target as Node) && !menu.anchor.contains(event.target as Node)) onClose();
    };
    document.addEventListener("mousedown", outside);
    return () => document.removeEventListener("mousedown", outside);
  }, [menu, onClose]);

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (isImeComposingEvent(event)) {
      if (event.key === "Escape") event.stopPropagation();
      return;
    }
    if (event.defaultPrevented) return;
    if (event.key === "Escape" || event.key === "Tab") {
      event.preventDefault();
      event.stopPropagation();
      if (event.key === "Escape") { onClose(); onRestoreFocus(); }
      return;
    }
    const buttons = Array.from(event.currentTarget.querySelectorAll("button"));
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const last = buttons.length - 1;
    const now = Date.now();
    const previous = now - search.current.time < 1000 ? search.current.value : "";
    if (index >= 0 && (event.key === "Enter" || (event.key === " " && !previous))) {
      event.preventDefault();
      event.stopPropagation();
      buttons[index].click();
      return;
    }
    let next: number;
    switch (event.key) {
      case "ArrowDown": next = Math.min(last, index + 1); break;
      case "ArrowUp": next = index < 0 ? last : Math.max(0, index - 1); break;
      case "Home": case "PageUp": next = 0; break;
      case "End": case "PageDown": next = last; break;
      default: {
        if (event.key.length !== 1 || event.ctrlKey || event.metaKey || event.altKey) return;
        const value = previous + event.key.toLocaleLowerCase();
        search.current = { value, time: now };
        const query = [...value].every(char => char === value[0]) ? value[0] : value;
        next = buttons.findIndex(button => button.textContent?.toLocaleLowerCase().startsWith(query));
        break;
      }
    }
    event.preventDefault();
    event.stopPropagation();
    buttons[next]?.focus({ preventScroll: true });
  };

  return createPortal(<div ref={surface} id={menu.id} className="mc-sidebar-mode-menu" role="menu" aria-label={tr("工作模式")} tabIndex={-1}
    onKeyDownCapture={() => { pressedItem.current = null; }} onKeyDown={handleKeyDown}
    onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) onClose(); }}>
    {(["cowork", "code"] as const).map(item => <button key={item} type="button" role="menuitem" tabIndex={-1}
      aria-label={item === "cowork" ? "MiniCode" : "Code"} aria-current={mode === item ? "true" : undefined}
      onPointerMove={event => { if (event.pointerType === "mouse") event.currentTarget.focus({ preventScroll: true }); }}
      onPointerLeave={event => { if (event.pointerType === "mouse") surface.current?.focus({ preventScroll: true }); }}
      onPointerDown={event => { pressedItem.current = event.currentTarget; }}
      onPointerCancel={() => { pressedItem.current = null; }}
      onPointerUp={event => {
        // R0uR.MenuItem accepts a press dragged in from the trigger or another row.
        if (event.button === 0 && pressedItem.current !== event.currentTarget) event.currentTarget.click();
      }}
      onClick={() => {
        if (pressedItem.current) { flushSync(onClose); onSelect(item); }
        else { flushSync(() => { onClose(); onSelect(item); }); onRestoreFocus(); }
      }}>
      <span><span>{item === "cowork" ? "MiniCode" : "Code"}</span><small>{item === "cowork" ? tr("创建、学习和探索") : tr("构建、调试和发布")}</small></span>
      {mode === item && <MenuControlSourceIcon icon="menuCheck" />}
    </button>)}
  </div>, document.body);
}
