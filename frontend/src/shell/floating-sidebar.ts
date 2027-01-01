import { createContext, useCallback, useContext, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { animate } from "motion";
import throttle from "lodash-es/throttle.js";

// Codex Desktop 49173, 509236.CDmn.H and 946952.RSO8. Portalled menus
// keep their owning sidebar open even when the pointer crosses its far edge.
export const FloatingSidebarContext = createContext<(() => () => void) | null>(null);

export function useRetainFloatingSidebar(active = true) {
  const retain = useContext(FloatingSidebarContext);
  useLayoutEffect(() => active ? retain?.() : undefined, [active, retain]);
}

const onTrigger = (target: EventTarget | null) =>
  target instanceof Element && Boolean(target.closest("[data-app-shell-sidebar-trigger]"));

// 946952.edf0b1fbea.js nc / nd, 509236.6d399853fc.js qudB / CDmn.
// Electron page zoom already maps pointer coordinates to CSS pixels.
export function useFloatingSidebar(enabled: boolean, width: number, resizing: boolean) {
  const [open, setOpen] = useState(false);
  const retainCount = useRef(0);
  const trigger = useRef(false);
  const pointer = useRef<number | null>(null);
  const current = useRef({ width, resizing });
  const update = useRef<() => void>();
  const retain = useCallback(() => {
    retainCount.current++;
    return () => {
      retainCount.current--;
      // A context menu can replace its parent in the same React commit.
      // Wait for the incoming layout effect before dropping the floating
      // panel when the pointer is already over a portal beyond its edge.
      if (retainCount.current === 0) queueMicrotask(() => {
        if (retainCount.current === 0) update.current?.();
      });
    };
  }, []);

  useLayoutEffect(() => {
    current.current = { width, resizing };
    update.current?.();
  }, [width, resizing]);

  useLayoutEffect(() => {
    if (!enabled) {
      setOpen(false);
      return;
    }
    let visible = false;
    let focused = true;
    let triggerReady = false;
    let waitingForExit = document.querySelector("[data-app-shell-sidebar-trigger]:hover") !== null;
    let timer: number | undefined;
    const refresh = () => {
      const x = pointer.current;
      const edge = x !== null && x >= 0 && x <= 4;
      const inside = x !== null && x >= 0 && x <= current.current.width;
      if (waitingForExit && !trigger.current && !edge) waitingForExit = false;
      const next = visible
        ? inside || triggerReady || retainCount.current > 0 || current.current.resizing
        : focused && !waitingForExit && !current.current.resizing && (edge || triggerReady);
      if (next !== visible) {
        visible = next;
        setOpen(visible);
      }
    };
    update.current = refresh;
    const hoverTrigger = (active: boolean) => {
      if (trigger.current === active) return;
      trigger.current = active;
      window.clearTimeout(timer);
      triggerReady = false;
      if (active && !waitingForExit) {
        timer = window.setTimeout(() => { triggerReady = true; refresh(); }, 100);
      } else refresh();
    };
    const over = (event: PointerEvent) => {
      if (event.pointerType !== "touch") hoverTrigger(onTrigger(event.target));
    };
    const out = (event: PointerEvent) => {
      if (onTrigger(event.target) && !onTrigger(event.relatedTarget)) hoverTrigger(false);
    };
    const move = throttle((event: MouseEvent) => {
      pointer.current = event.clientX;
      hoverTrigger(onTrigger(event.target));
      refresh();
    }, 17);
    const release = (event: PointerEvent) => {
      if (!current.current.resizing || event.button !== 0 || event.isPrimary === false || !focused) return;
      // The separator captures pointerdown and suppresses compatibility
      // mousemove. Sample the release before the resize hook clears its hold,
      // otherwise the last hover can be outside a newly narrowed panel.
      move.cancel();
      pointer.current = event.clientX;
    };
    const leave = (event: MouseEvent) => {
      if (event.relatedTarget) return;
      const { clientX: x, clientY: y } = event;
      if (x >= 0 && x < window.innerWidth && y >= 0 && y < window.innerHeight) {
        // Entering a native WebContentsView leaves this renderer even if the
        // pointer stays inside the window. Ignore unrelated null transitions.
        if (!visible || x <= current.current.width) return;
        const nativeStage = [...document.querySelectorAll(".mc-browser-native-stage")].some(node => {
          const bounds = node.getBoundingClientRect();
          return x >= bounds.left && x < bounds.right && y >= bounds.top && y < bounds.bottom;
        });
        if (!nativeStage) return;
      }
      move.cancel();
      pointer.current = null;
      hoverTrigger(false);
      refresh();
    };
    const focus = () => { focused = true; refresh(); };
    const blur = () => {
      focused = false;
      move.cancel();
      pointer.current = null;
      hoverTrigger(false);
      refresh();
    };
    const passiveCapture = { capture: true, passive: true };
    window.addEventListener("mousemove", move, passiveCapture);
    window.addEventListener("mouseout", leave, passiveCapture);
    window.addEventListener("pointerover", over, passiveCapture);
    window.addEventListener("pointerup", release, passiveCapture);
    window.addEventListener("pointerout", out, passiveCapture);
    window.addEventListener("blur", blur);
    window.addEventListener("focus", focus);
    return () => {
      window.removeEventListener("mousemove", move, true);
      window.removeEventListener("mouseout", leave, true);
      window.removeEventListener("pointerover", over, true);
      window.removeEventListener("pointerup", release, true);
      window.removeEventListener("pointerout", out, true);
      window.removeEventListener("blur", blur);
      window.removeEventListener("focus", focus);
      window.clearTimeout(timer);
      move.cancel();
      trigger.current = false;
      pointer.current = null;
      update.current = undefined;
    };
  }, [enabled]);
  return { open: enabled && open, retain };
}

// RSO8.nm / e6h3.m. Move the navigation and counter-move its titlebar
// controls, leaving their screen position unchanged throughout the spring.
export function useFloatingSidebarMotion(sidebar: RefObject<HTMLElement>, open: boolean, enabled: boolean, reduced: boolean) {
  const [present, setPresent] = useState(false);
  const progress = useRef(0);
  const floating = enabled && (open || (present && !reduced));
  useLayoutEffect(() => {
    const node = sidebar.current;
    if (!floating || !node || reduced) {
      progress.current = floating && open ? 1 : 0;
      setPresent(false);
      return;
    }
    if (open) setPresent(true);
    const header = node.querySelector<HTMLElement>(".mc-floating-sidebar-titlebar");
    // RSO8.nm animates a separate floating layer. Here the same aside stays
    // mounted when pinned, so cancelling a DOM animation can replay its -8px
    // starting transform on the pinned panel. Own both offsets in one spring.
    const render = (value: number) => {
      progress.current = value;
      const offset = (1 - value) * 8;
      node.style.transform = offset ? `translateX(${-offset}px)` : "none";
      node.style.opacity = String(value);
      if (header) header.style.transform = offset ? `translateX(${offset}px)` : "none";
    };
    render(progress.current);
    const panel = animate(progress.current, open ? 1 : 0, {
      type: "spring", duration: .5, bounce: .1, onUpdate: render,
      onComplete: () => { if (!open) setPresent(false); },
    });
    return () => {
      panel.stop();
      node.style.removeProperty("transform");
      node.style.opacity = node.dataset.open === "true" ? "1" : "0";
      header?.style.removeProperty("transform");
    };
  }, [floating, open, reduced, sidebar]);
  return floating;
}
