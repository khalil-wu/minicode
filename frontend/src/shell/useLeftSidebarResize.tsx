import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { MouseEvent, PointerEvent } from "react";
import { useAppStore } from "../stores";
import { LEFT_SIDEBAR_DEFAULT_WIDTH, LEFT_SIDEBAR_MIN_WIDTH, LEFT_SIDEBAR_MAX_WIDTH, visibleLeftSidebarWidth } from "../stores/shared-helpers";

type SidebarDrag = {
  pointerId: number;
  captureTarget: HTMLDivElement;
  x: number;
  direction: 1 | -1;
  width: number;
  nextWidth: number;
  frame: number | null;
  didMove: boolean;
  floating: boolean;
};

function releaseDrag(drag: SidebarDrag) {
  if (drag.frame !== null) cancelAnimationFrame(drag.frame);
  if (drag.captureTarget.hasPointerCapture?.(drag.pointerId)) drag.captureTarget.releasePointerCapture(drag.pointerId);
  document.body.classList.remove("layout-dragging");
}

export function leftSidebarDualMaxWidth(
  shellWidth: number,
  rightPanelOpen: boolean,
  rightPanelExpanded: boolean,
  embedded = false,
): number {
  if (!embedded && rightPanelOpen && !rightPanelExpanded && shellWidth > 0 && shellWidth < 1120) {
    return Math.max(200, Math.min(LEFT_SIDEBAR_MAX_WIDTH, shellWidth - 620));
  }
  return LEFT_SIDEBAR_MAX_WIDTH;
}

export function effectiveLeftSidebarWidth(
  requestedWidth: number,
  shellWidth: number,
  minimumWidth: number,
  options: { rightPanelOpen: boolean; rightPanelExpanded: boolean; embedded?: boolean },
): number {
  const rawWidth = visibleLeftSidebarWidth(requestedWidth, shellWidth, minimumWidth);
  if (rawWidth <= 0) return 0;
  return Math.min(
    rawWidth,
    leftSidebarDualMaxWidth(shellWidth, options.rightPanelOpen, options.rightPanelExpanded, options.embedded),
  );
}

export function useLeftSidebarResize({ embedded = false, collapsible = true, floating = false }: {
  embedded?: boolean;
  collapsible?: boolean;
  floating?: boolean;
} = {}) {
  const leftSidebarWidth = useAppStore(state => state.leftSidebarWidth);
  const leftSidebarExpandedWidth = useAppStore(state => state.leftSidebarExpandedWidth);
  const rightPanelOpen = useAppStore(state => state.rightPanelOpen);
  const rightPanelExpanded = useAppStore(state => state.rightPanelExpanded);
  const setLeftSidebarWidth = useAppStore(state => state.setLeftSidebarWidth);
  const sidebarRef = useRef<HTMLElement>(null);
  const resizeRef = useRef<SidebarDrag | null>(null);
  const [shellWidth, setShellWidth] = useState(window.innerWidth);
  const [isResizing, setIsResizing] = useState(false);
  const minimumWidth = LEFT_SIDEBAR_MIN_WIDTH;
  const isOpen = embedded || !collapsible || leftSidebarWidth > 0;
  const floatingResize = floating && !isOpen;
  const dualSidebarMaxWidth = leftSidebarDualMaxWidth(shellWidth, rightPanelOpen, rightPanelExpanded, embedded || floatingResize);
  const totalWidth = effectiveLeftSidebarWidth(leftSidebarWidth, shellWidth, minimumWidth, {
    rightPanelOpen,
    rightPanelExpanded,
    embedded,
  });
  const contentTotalWidth = totalWidth || Math.min(
    visibleLeftSidebarWidth(leftSidebarExpandedWidth, shellWidth, minimumWidth),
    dualSidebarMaxWidth,
  );

  useEffect(() => {
    const resized = () => setShellWidth(window.innerWidth);
    window.addEventListener("resize", resized);
    return () => window.removeEventListener("resize", resized);
  }, []);
  useLayoutEffect(() => {
    if (embedded) return;
    const workspace = sidebarRef.current!.closest(".mc-desktop-workspace");
    if (!workspace) return;
    const observer = new ResizeObserver(([entry]) => setShellWidth(entry.contentRect.width));
    observer.observe(workspace);
    return () => observer.disconnect();
  }, [embedded]);

  useEffect(() => {
    if (!isResizing) return;
    const update = (event: globalThis.PointerEvent, drag: SidebarDrag) => {
      // Electron's page zoom already expresses clientX in Chromium CSS pixels.
      const width = drag.width + drag.direction * (event.clientX - drag.x);
      const effectiveMin = Math.min(minimumWidth, dualSidebarMaxWidth);
      drag.nextWidth = collapsible && !drag.floating && width < effectiveMin / 2 ? 0 : Math.max(effectiveMin, Math.min(width, dualSidebarMaxWidth));
    };
    const finish = () => {
      const drag = resizeRef.current;
      if (!drag) return;
      resizeRef.current = null;
      if (drag.didMove) setLeftSidebarWidth(drag.nextWidth, { preserveCollapsed: drag.floating || !collapsible });
      releaseDrag(drag);
      setIsResizing(false);
    };
    const move = (event: globalThis.PointerEvent) => {
      const drag = resizeRef.current;
      if (!drag || drag.pointerId !== event.pointerId) return;
      event.preventDefault();
      if (!drag.didMove && event.clientX === drag.x) return;
      const first = !drag.didMove;
      drag.didMove = true;
      const previous = drag.nextWidth;
      update(event, drag);
      if (previous === drag.nextWidth || drag.frame !== null) return;
      // Settings tracks every pointer sample (QtZX.S → rero.b). Only the
      // collapsible workspace batches subsequent previews until the next paint.
      const preview = () => {
        drag.frame = null;
        setLeftSidebarWidth(drag.nextWidth, { persist: false, preserveCollapsed: drag.floating || !collapsible });
      };
      if (first || drag.floating || !collapsible) preview();
      else drag.frame = requestAnimationFrame(preview);
    };
    const up = (event: globalThis.PointerEvent) => {
      const drag = resizeRef.current;
      if (!drag || drag.pointerId !== event.pointerId) return;
      event.preventDefault();
      if (drag.didMove) update(event, drag);
      finish();
    };
    const cancel = (event: globalThis.PointerEvent) => { if (resizeRef.current?.pointerId === event.pointerId) finish(); };
    const lostCapture = (event: globalThis.PointerEvent) => { if (event.target === resizeRef.current?.captureTarget) cancel(event); };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
    window.addEventListener("lostpointercapture", lostCapture);
    return () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
      window.removeEventListener("lostpointercapture", lostCapture);
    };
  }, [isResizing, collapsible, minimumWidth, dualSidebarMaxWidth, setLeftSidebarWidth]);

  useEffect(() => () => {
    const drag = resizeRef.current;
    if (!drag) return;
    resizeRef.current = null;
    releaseDrag(drag);
  }, []);

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || resizeRef.current) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    resizeRef.current = {
      pointerId: event.pointerId, captureTarget: event.currentTarget, x: event.clientX, floating: floatingResize,
      direction: document.documentElement.dir === "rtl" ? -1 : 1,
      width: contentTotalWidth, nextWidth: contentTotalWidth, didMove: false, frame: null,
    };
    document.body.classList.add("layout-dragging");
    setIsResizing(true);
  };
  const onClick = (event: MouseEvent<HTMLDivElement>) => {
    if (event.detail !== 2) return;
    event.preventDefault();
    if (resizeRef.current) releaseDrag(resizeRef.current);
    resizeRef.current = null;
    setIsResizing(false);
    setLeftSidebarWidth(LEFT_SIDEBAR_DEFAULT_WIDTH, { preserveCollapsed: floatingResize || !collapsible });
  };

  return { sidebarRef, isOpen, contentTotalWidth, resizeHandleProps: { onPointerDown, onClick, isResizing, floating: floatingResize } };
}

export function LeftSidebarResizeHandle({ onPointerDown, onClick, isResizing, floating = false }: {
  onPointerDown: (event: PointerEvent<HTMLDivElement>) => void;
  onClick: (event: MouseEvent<HTMLDivElement>) => void;
  isResizing: boolean;
  floating?: boolean;
}) {
  // rero.b delays pinned handles. The floating rero.a uses the centered, immediate jckw.$ default.
  const [mouseReady, setMouseReady] = useState(false);
  const ready = floating || mouseReady;
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  return <div className="mc-sidebar-left-resize-handle" role="separator" aria-orientation="vertical"
    data-resizing={isResizing || undefined} data-mouse-ready={ready || undefined}
    onPointerEnter={event => {
      if (floating || event.pointerType !== "mouse") return;
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setMouseReady(true), 150);
    }}
    onPointerLeave={event => {
      if (floating || event.pointerType !== "mouse") return;
      window.clearTimeout(timer.current);
      setMouseReady(false);
    }}
    onPointerDown={event => { if (ready || event.pointerType !== "mouse") onPointerDown(event); }}
    onClick={event => {
      const native = event.nativeEvent;
      if (ready || (typeof window.PointerEvent !== "undefined" && native instanceof window.PointerEvent && native.pointerType !== "mouse")) {
        onClick(event);
      }
    }}>
    <div className="mc-sidebar-left-resize-target" data-panel-resizer="vertical" aria-hidden="true" />
  </div>;
}
