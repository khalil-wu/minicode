import { useLayoutEffect, useState, type RefObject } from "react";

type Placement = "above" | "below";

// The Code chat is clipped at its sash. Keep the body portal anchored when
// either the split or the viewport moves. See NOTICE.source-code-chat-density.
export function useCodeComposerMenuPosition(
  anchor: RefObject<HTMLElement> | undefined,
  surface: RefObject<HTMLDivElement>,
  kind: "permission" | "add",
  preferred: Placement = "above",
) {
  const [position, setPosition] = useState<{
    style: { left: number; top: number; width: number; maxHeight: number };
    placement: Placement;
  }>();
  useLayoutEffect(() => {
    const trigger = kind === "add" ? anchor?.current : anchor?.current?.querySelector<HTMLButtonElement>(":scope > button");
    const menu = surface.current;
    if (!trigger || !menu) return;
    // wEYJ / iz8O use an 8px gap and a 12px viewport inset for the
    // composer overlay. G6yb / qb5k use 5px and 6px for the picker.
    const add = kind === "add";
    const gap = add ? 8 : 5;
    const inset = add ? 12 : 6;
    const viewport = window.visualViewport;
    const place = () => {
      const bounds = trigger.getBoundingClientRect();
      const x = viewport?.offsetLeft ?? 0;
      const y = viewport?.offsetTop ?? 0;
      const vw = viewport?.width ?? window.innerWidth;
      const vh = viewport?.height ?? window.innerHeight;
      const width = Math.max(0, add ? Math.min(280, vw - 24) : Math.min(320, vw - 16));
      const measured = add ? Math.min(width, menu.offsetWidth || width) : width;
      const left = Math.max(x + inset, Math.min(bounds.left, x + vw - measured - inset));
      const above = bounds.top - y - inset - gap;
      const below = y + vh - bounds.bottom - inset - gap;
      const limit = add ? 296 : 360;
      const height = Math.min(menu.scrollHeight, limit);
      const minimum = add ? 160 : height;
      const opensAbove = preferred === "above"
        ? above >= minimum || above >= below
        : below < minimum && above > below;
      const maxHeight = Math.max(0, Math.min(limit, vh - 16, opensAbove ? above : below));
      const top = opensAbove ? bounds.top - Math.min(height, maxHeight) - gap : bounds.bottom + gap;
      const placement = opensAbove ? "above" : "below";
      setPosition(old => old?.style.left === left && old.style.top === top && old.style.width === width
        && old.style.maxHeight === maxHeight && old.placement === placement
        ? old : { style: { left, top, width, maxHeight }, placement });
    };
    place();
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(place) : undefined;
    observer?.observe(menu);
    for (let node: HTMLElement | null = trigger; node; node = node.parentElement) observer?.observe(node);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    viewport?.addEventListener("resize", place);
    viewport?.addEventListener("scroll", place);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
      viewport?.removeEventListener("resize", place);
      viewport?.removeEventListener("scroll", place);
    };
  }, [anchor, surface, kind, preferred]);
  return position;
}
