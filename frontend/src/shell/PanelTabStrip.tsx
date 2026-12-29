import { createContext, forwardRef, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { AnimatePresence, motion, useIsPresent, usePresenceData } from "motion/react";
import { desktop } from "../desktop/runtime";
import { useAppStore } from "../stores";
import { programmaticScrollBehavior } from "../stores/shared-helpers";

const ease = [1 / 3, 2 / 3, 2 / 3, 1] as const;
const enter = { duration: 0.2, ease };
const exit = { duration: 0.1, ease };
const instant = { duration: 0 };
// Installed Codex webview 223015.1289ef1650.js, Jfd4: ordinary tab widths.
// A single tab uses the same cap as every other tab, including tail-close redistribution.
const MIN_TAB_WIDTH = 90;
const MAX_TAB_WIDTH = 240;
const MotionEnvironment = createContext({ reducedMotion: false, dragging: false });

export type PanelTabItem = { key: string; active: boolean; minWidth?: number; className?: string; render: (disabled: boolean) => ReactNode };
type CloseLock = {
  count: number; width: number; leadingSpace: number; scrollOffset: number; scrollWidth: number;
  stripWidth: number; scrollerExtraWidth: number;
  pendingClose: { key: string; wasLast: boolean; width: number } | null;
};

function PanelTabSlot({ tab, width, animateLayout, animateWidth, animatePosition, transition, showSeparator }: {
  tab: PanelTabItem; width: number; animateLayout: boolean; animateWidth: boolean; animatePosition: boolean;
  transition: typeof enter; showSeparator: boolean;
}) {
  const present = useIsPresent();
  const opening = usePresenceData() === "opening";
  const environment = useContext(MotionEnvironment);
  const animateExit = !environment.reducedMotion && !environment.dragging;
  const slot = useRef<HTMLDivElement>(null);
  const revealed = useRef(false);
  const [completedWidth, setCompletedWidth] = useState<number | null>(null);
  const settled = completedWidth === width;
  if (completedWidth !== null && (!present || !settled)) setCompletedWidth(null);
  return <motion.div ref={slot} className={`mc-sidebar-right-tab-slot ${tab.className ?? ""}`}
    data-panel-tab-present={present} aria-hidden={!present || undefined} {...(!present ? { inert: "" } : {})}
    initial={animateLayout ? { width: 0 } : false} animate={{ width }}
    exit={{ width: 0, transition: animateExit ? exit : instant }} layout="position"
    transition={{ width: animateWidth && (!present || !settled) ? transition : instant, layout: animatePosition ? transition : instant }}
    style={{ display: !present && opening ? "none" : undefined }}
    onAnimationComplete={() => {
      if (!present || settled) return;
      setCompletedWidth(width);
      const first = !revealed.current;
      revealed.current = true;
      if (animateLayout && tab.active && first) slot.current!.scrollIntoView({ behavior: programmaticScrollBehavior(useAppStore.getState()), block: "nearest", inline: "nearest" });
    }}>
    <div className="mc-sidebar-right-tab-face">{tab.render(!present)}</div>
    {showSeparator && present && <span className="mc-sidebar-right-tab-separator" aria-hidden="true" />}
  </motion.div>;
}

/** Owns only header presentation. Browser views and terminal sessions stay with their panels. */
export const PanelTabStrip = forwardRef<HTMLDivElement, {
  scope: string; tabs: PanelTabItem[]; label: string; dragging: boolean; reducedMotion: boolean;
  actions: (overflow: boolean) => ReactNode;
}>(function PanelTabStrip({ scope, tabs, label, dragging, reducedMotion, actions }, ref) {
  const content = useRef<HTMLDivElement>(null);
  const track = useRef<HTMLDivElement | null>(null);
  const row = useRef<HTMLDivElement>(null);
  const actionBar = useRef<HTMLDivElement>(null);
  const [measurement, setMeasurement] = useState<{ available: number | null; overflow: boolean }>({ available: null, overflow: false });
  const [lock, setLock] = useState<CloseLock | null>(null);
  const release = useCallback(() => setLock(null), []);
  const [history, setHistory] = useState({ scope, count: tabs.length, opening: false });
  const [completedCount, setCompletedCount] = useState(tabs.length);
  const changingScope = history.scope !== scope;
  if (tabs.length && lock?.pendingClose && !tabs.some(tab => tab.key === lock.pendingClose!.key)) {
    const tail = lock.pendingClose.wasLast && lock.leadingSpace + lock.pendingClose.width >= lock.scrollOffset;
    setLock({ ...lock, pendingClose: null, count: tail ? tabs.length : lock.count,
      width: tail ? Math.min(MAX_TAB_WIDTH, (tabs.length * lock.width + lock.pendingClose.width + lock.leadingSpace - lock.scrollOffset) / tabs.length) : lock.width,
      leadingSpace: tail ? lock.scrollOffset : lock.leadingSpace + (lock.pendingClose.wasLast ? lock.pendingClose.width : 0) });
  }
  if (history.count !== tabs.length || changingScope) {
    const opening = tabs.length > history.count;
    setHistory({ scope, count: tabs.length, opening });
    if ((opening || changingScope) && lock) release();
    if (opening || changingScope) setCompletedCount(tabs.length);
  }
  if (lock && (dragging || tabs.length === 0)) release();
  // Jfd4 distributes the remaining width after reserving enlarged rename/action tabs.
  const minimumWidths = tabs.map(tab => Math.max(MIN_TAB_WIDTH, tab.minWidth ?? 0));
  let remainingWidth = measurement.available ?? 0, remainingCount = tabs.length;
  for (const minimum of minimumWidths.filter(value => value > MIN_TAB_WIDTH).sort((a, b) => b - a)) {
    if (minimum > remainingWidth / remainingCount) { remainingWidth -= minimum; remainingCount -= 1; }
  }
  const commonWidth = measurement.available === null ? MAX_TAB_WIDTH : Math.max(MIN_TAB_WIDTH, Math.min(MAX_TAB_WIDTH, remainingWidth / Math.max(1, remainingCount)));
  const width = Math.max(MIN_TAB_WIDTH, lock?.width ?? commonWidth);
  const widths = minimumWidths.map(minimum => Math.max(minimum, width));
  const totalWidth = widths.reduce((sum, value) => sum + value, 0);
  const minimumTotal = minimumWidths.reduce((sum, value) => sum + value, 0);
  const scrollerWidth = Math.max(0, totalWidth + (lock?.leadingSpace ?? 0) + (lock?.scrollerExtraWidth ?? 0) - (lock?.scrollOffset ?? 0));
  const [layout, setLayout] = useState({ scope, available: measurement.available, width, scrollerWidth, count: tabs.length, animate: false });
  if (layout.scope !== scope || layout.available !== measurement.available || layout.width !== width || layout.scrollerWidth !== scrollerWidth || layout.count !== tabs.length) {
    setLayout({ scope, available: measurement.available, width, scrollerWidth, count: tabs.length,
      animate: layout.scope === scope && layout.available === measurement.available });
  }
  const animateLayout = !reducedMotion && !dragging && lock === null;
  const animateWidth = layout.animate && !reducedMotion && !dragging && !lock?.pendingClose;
  // Codex 49173, webview 509236.6d399853fc.js (u5Ri.p and L9Cy).
  // A fitting row follows the animated track. Keep the full row only when
  // scrolling, closing, or preserving the pointer's close-button position.
  const closing = !history.opening && tabs.length < completedCount;
  const allowsScrolling = measurement.available === null || minimumTotal > measurement.available || lock !== null || closing;
  // Codex 49173 lVuL → FGgR → L9Cy → wW1x.M (509236.6d399853fc.js).
  // Only consume a vertical wheel step if it actually moves the tab strip.
  useLayoutEffect(() => {
    if (!allowsScrolling || dragging) return;
    const scroller = track.current!;
    const scrollTabs = (event: WheelEvent) => {
      const mode = event.deltaMode;
      if (!event.cancelable || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey
        || event.deltaX !== 0 || event.deltaY === 0) return;
      const max = scroller.scrollWidth - scroller.clientWidth;
      if (max <= 0) return;
      const style = getComputedStyle(scroller);
      if (style.overflowX === "clip") return;
      const direction = style.direction === "rtl" ? -1 : 1;
      let distance = event.deltaY;
      if (mode === WheelEvent.DOM_DELTA_LINE) distance *= parseFloat(style.lineHeight) || parseFloat(style.fontSize);
      else if (mode === WheelEvent.DOM_DELTA_PAGE) distance *= scroller.clientWidth;
      const previous = scroller.scrollLeft;
      scroller.scrollLeft = direction * Math.min(max, Math.max(0, direction * previous + distance));
      if (scroller.scrollLeft !== previous) event.preventDefault();
    };
    scroller.addEventListener("wheel", scrollTabs, { passive: false });
    return () => scroller.removeEventListener("wheel", scrollTabs);
  }, [allowsScrolling, dragging]);
  const transition = closing ? exit : enter;
  const activeKey = tabs.find(tab => tab.active)?.key;
  const reveal = () => {
    track.current!.querySelector<HTMLElement>('[data-panel-tab-present="true"] [role="tab"][aria-selected="true"]')?.closest<HTMLElement>("[data-workspace-tab-key]")?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  };
  useLayoutEffect(reveal, [scope, activeKey]);
  const measured = useRef(measurement);
  const lockRef = useRef(lock);
  lockRef.current = lock;
  useLayoutEffect(() => {
    const scroller = track.current!, container = content.current!, controls = actionBar.current!;
    let lastWidth = scroller.clientWidth;
    let revealFrame: number | undefined;
    const measure = () => {
      if (lockRef.current && lockRef.current.stripWidth !== container.offsetWidth) release();
      const total = parseFloat(getComputedStyle(container).width);
      const style = getComputedStyle(controls);
      const available = total > 0 ? Math.round(total - parseFloat(style.width)) : null;
      const chooser = controls.querySelector<HTMLElement>("[data-panel-tab-overflow]");
      const chooserWidth = chooser ? parseFloat(getComputedStyle(chooser).width) + parseFloat(style.columnGap) : 0;
      const overflow = available === null ? scroller.scrollWidth > scroller.clientWidth : minimumTotal > available + chooserWidth;
      if (available !== measured.current.available || overflow !== measured.current.overflow) {
        measured.current = { available, overflow };
        setMeasurement(measured.current);
      }
      // The resize observer can see the new viewport with the previous frame's
      // tab transforms. Wait for layout projection before revealing the selection.
      const width = scroller.clientWidth;
      if (overflow && width > 0 && (width < lastWidth || lastWidth === 0) && revealFrame === undefined) {
        revealFrame = requestAnimationFrame(() => {
          revealFrame = undefined;
          reveal();
        });
      }
      lastWidth = width;
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(container); observer.observe(controls); observer.observe(scroller);
    return () => {
      observer.disconnect();
      if (revealFrame !== undefined) cancelAnimationFrame(revealFrame);
    };
  }, [scope, tabs.length, minimumTotal, release]);

  const locked = lock !== null;
  useEffect(() => {
    if (!locked) return;
    const strip = content.current!;
    const region = strip.closest<HTMLElement>("header.mc-header") ?? strip;
    const rtl = getComputedStyle(strip).direction === "rtl";
    let timer: number | undefined;
    const cancel = () => { window.clearTimeout(timer); timer = undefined; };
    const leave = () => { if (timer === undefined) timer = window.setTimeout(release, 300); };
    const unlock = () => { cancel(); release(); };
    const move = (event: PointerEvent) => {
      const bounds = region.getBoundingClientRect(), scale = bounds.height / region.offsetHeight;
      if (event.clientX >= bounds.left - (rtl ? 60 * scale : 0) && event.clientX < bounds.right + (rtl ? 0 : 60 * scale)
        && event.clientY >= bounds.top && event.clientY < bounds.bottom + 40 * scale) cancel();
      else leave();
    };
    const out = (event: PointerEvent) => { if (event.relatedTarget === null) leave(); };
    const down = (event: PointerEvent) => { cancel(); if (!strip.contains(event.target as Node)) release(); };
    document.addEventListener("pointermove", move, true); document.addEventListener("pointerover", move, true);
    document.addEventListener("pointerout", out, true); document.addEventListener("pointerdown", down, true);
    document.addEventListener("keydown", unlock, true); document.addEventListener("wheel", unlock, true);
    document.addEventListener("pointercancel", unlock, true); window.addEventListener("blur", unlock);
    const unsubscribe = desktop()?.windowControls.onStateChanged(state => { if (!state.isFocused) unlock(); });
    return () => {
      cancel(); unsubscribe?.();
      document.removeEventListener("pointermove", move, true); document.removeEventListener("pointerover", move, true);
      document.removeEventListener("pointerout", out, true); document.removeEventListener("pointerdown", down, true);
      document.removeEventListener("keydown", unlock, true); document.removeEventListener("wheel", unlock, true);
      document.removeEventListener("pointercancel", unlock, true); window.removeEventListener("blur", unlock);
    };
  }, [locked, release]);

  return <div ref={content} className="mc-sidebar-right-tab-content" data-app-shell-tab-row="true" onPointerCancel={release}
    onPointerDownCapture={event => {
      const target = event.target as Element;
      if (target.closest("[data-inline-rename-input]")) { release(); return; }
      if (event.button === 0 && (actionBar.current!.contains(target)
        || !(event.ctrlKey && navigator.platform.startsWith("Mac")) && target.closest('[role="tab"]'))) return;
      const closeButton = target.closest<HTMLButtonElement>("[data-panel-tab-close]");
      if (content.current!.querySelector("[data-inline-rename-input]")
        || event.button !== 1 && (event.button !== 0 || !closeButton || closeButton.disabled)) { release(); return; }
      const slot = target.closest<HTMLElement>('[data-panel-tab-present="true"]');
      const key = slot?.querySelector<HTMLElement>("[data-workspace-tab-key]")?.dataset.workspaceTabKey;
      const index = tabs.findIndex(tab => tab.key === key);
      if (!slot || index < 0) { release(); return; }
      const scroller = track.current!;
      const scrollOffset = Math.abs(scroller.scrollLeft);
      const snapshot = lock ?? (() => {
        // Jfd4 subtracts this tab's reserved action/rename width before locking
        // the common width, and retains the other tabs' reserved space separately.
        const currentWidth = parseFloat(getComputedStyle(slot).width) - Math.max(0, widths[index] - commonWidth);
        if (history.opening && currentWidth < commonWidth - 1) return null;
        const leadingSpace = parseFloat(getComputedStyle(row.current!).paddingInlineStart);
        const reservedWidth = totalWidth - tabs.length * commonWidth;
        return { count: tabs.length, width: currentWidth, leadingSpace, scrollWidth: scroller.scrollWidth,
          stripWidth: event.currentTarget.offsetWidth,
          scrollerExtraWidth: Math.max(0, parseFloat(getComputedStyle(scroller).width) + scrollOffset - (tabs.length * currentWidth + reservedWidth + leadingSpace)) };
      })();
      if (!snapshot) return;
      setLock({ ...snapshot, scrollOffset, pendingClose: { key: tabs[index].key, wasLast: index === tabs.length - 1, width: widths[index] } });
    }}>
    <motion.div ref={node => { track.current = node; if (typeof ref === "function") ref(node); else if (ref) ref.current = node; }}
      className="mc-sidebar-right-tabs" role="tablist" aria-label={label} layoutScroll initial={false}
      data-overflow={measurement.overflow || undefined} data-allows-scrolling={allowsScrolling || undefined}
      data-pointer-close-lock={locked || undefined} data-animate-width={animateWidth}
      animate={{ width: scrollerWidth }} transition={animateWidth ? transition : instant}
      style={{ overflowAnchor: locked ? "none" : undefined, "--sidebar-tab-width": `${width}px`, "--sidebar-tabs-width": `${scrollerWidth}px` } as React.CSSProperties}>
      <div ref={row} className="mc-sidebar-right-tab-row" style={{
        minWidth: lock ? Math.max(Math.max(tabs.length, lock.count) * lock.width, lock.scrollWidth) : 0,
        paddingInlineStart: lock?.leadingSpace ?? 0,
        transition: animateWidth ? `min-width ${transition.duration}s cubic-bezier(${ease.join(",")}), padding-inline-start ${transition.duration}s cubic-bezier(${ease.join(",")})` : undefined,
      }}>
        <MotionEnvironment.Provider value={{ reducedMotion, dragging }}>
        {tabs.length > 0 && <AnimatePresence key={scope} initial={false} custom={history.opening ? "opening" : undefined}
          onExitComplete={() => setCompletedCount(tabs.length)}>
          {tabs.map((tab, index) => <PanelTabSlot key={tab.key} tab={tab} width={widths[index]} animateLayout={animateLayout}
            animateWidth={animateWidth} animatePosition={!reducedMotion && dragging} transition={transition}
            showSeparator={index < tabs.length - 1 && !tab.active && !tabs[index + 1].active} />)}
        </AnimatePresence>}
        </MotionEnvironment.Provider>
      </div>
    </motion.div>
    <div ref={actionBar} className="mc-sidebar-right-actions mc-sidebar-right-tab-actions" data-testid="right-sidebar-tab-actions">{actions(measurement.overflow)}</div>
  </div>;
});
