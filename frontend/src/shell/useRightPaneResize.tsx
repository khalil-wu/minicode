import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "../i18n";
import { useAppStore } from "../stores";
import { RIGHT_SIDEBAR_DEFAULT_WIDTH } from "../stores/shared-helpers";
import { codeRightPanelDefaultWidth, rightPanelDefaultWidth, rightPanelMaximumWidth, rightPanelMinimumWidth, rightPanelWidthFromRatio } from "./right-panel-width";

// KxXL.Y tracks display changes even when a window moves without a resize.
const displayScale = () => window.devicePixelRatio || 1;
function subscribeToDisplayScale(onChange: () => void) {
  if (typeof window.matchMedia !== "function") return () => {};
  let query: MediaQueryList;
  const watch = () => {
    query = window.matchMedia(`(resolution: ${displayScale()}dppx)`);
    query.addEventListener("change", changed, { once: true });
  };
  const changed = () => { watch(); onChange(); };
  watch();
  return () => query.removeEventListener("change", changed);
}

// Desktop 49173 UYjW, QtZX / jckw. Both detail and tab outlets share the
// workspace ratio, pixel snapping, hit target and pointer-capture lifetime.
export function useRightPaneResize({
  mainContentWidth, shellHeight, unified, visible, embedded = false, codeChatSplitShare = null,
}: {
  mainContentWidth: number;
  shellHeight: number;
  unified: boolean;
  visible: boolean;
  embedded?: boolean;
  codeChatSplitShare?: number | null;
}) {
  const { t: tr } = useI18n();
  const rightSidebarWidth = useAppStore((s) => s.rightSidebarWidth);
  const rightSidebarWidthRatio = useAppStore((s) => s.rightSidebarWidthRatio);
  const setRightSidebarWidth = useAppStore((s) => s.setRightSidebarWidth);
  const rawResizeId = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const resizeAnchorName = `--sidebar-right-resizer-${rawResizeId || "default"}`;
  const [isResizing, setIsResizing] = useState(false);
  const [resizeFocusVisible, setResizeFocusVisible] = useState(false);
  const resizeCleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => () => resizeCleanupRef.current?.(), []);
  const pixelScale = useSyncExternalStore(subscribeToDisplayScale, displayScale);
  const effectiveResizeMin = embedded ? 0 : rightPanelMinimumWidth(mainContentWidth, unified);
  const effectiveResizeMax = rightPanelMaximumWidth(mainContentWidth, unified);
  const defaultSidebarWidth = !embedded && codeChatSplitShare !== null
    ? codeRightPanelDefaultWidth(mainContentWidth, codeChatSplitShare)
    : rightPanelDefaultWidth(mainContentWidth, shellHeight);
  const boundWidth = (width: number) => Math.min(effectiveResizeMax, Math.max(effectiveResizeMin, width));
  const requestedWidth = rightSidebarWidthRatio === null
    ? rightSidebarWidth === RIGHT_SIDEBAR_DEFAULT_WIDTH ? defaultSidebarWidth : rightSidebarWidth
    : rightPanelWidthFromRatio(rightSidebarWidthRatio, mainContentWidth, unified);
  // Keep stored ratios precise. Only the shared rendered boundary snaps to a pixel.
  const sidebarWidth = boundWidth(unified ? Math.round(requestedWidth * pixelScale) / pixelScale : requestedWidth);

  const startResize = (event: React.PointerEvent<HTMLDivElement>) => {
    if (embedded || event.button !== 0 || resizeCleanupRef.current) return;
    event.preventDefault();
    const handle = event.currentTarget;
    const pointerId = event.pointerId;
    const previousCursor = document.body.style.cursor;
    const previousUserSelect = document.body.style.userSelect;
    const previouslyDragging = document.body.classList.contains("layout-dragging");
    const startX = event.clientX;
    const startWidth = sidebarWidth;
    let nextWidth = startWidth;
    let didMove = false;
    let frame: number | null = null;
    const widthAt = (clientX: number) => boundWidth(startWidth + startX - clientX);
    const onMove = (moveEvent: PointerEvent) => {
      if (moveEvent.pointerId !== pointerId || (!didMove && moveEvent.clientX === startX)) return;
      didMove = true;
      nextWidth = widthAt(moveEvent.clientX);
      if (frame === null) frame = requestAnimationFrame(() => {
        frame = null;
        setRightSidebarWidth(nextWidth, { mainContentWidth, persist: false });
      });
    };
    const cleanup = () => {
      if (frame !== null) cancelAnimationFrame(frame);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      handle.removeEventListener("lostpointercapture", finishResize);
      if (handle.hasPointerCapture(pointerId)) handle.releasePointerCapture(pointerId);
      document.body.style.cursor = previousCursor;
      document.body.style.userSelect = previousUserSelect;
      if (!previouslyDragging) document.body.classList.remove("layout-dragging");
      setIsResizing(false);
      resizeCleanupRef.current = null;
    };
    const finishResize = (event?: PointerEvent) => {
      if (event?.pointerId != null && event.pointerId !== pointerId) return;
      if (didMove) setRightSidebarWidth(nextWidth, { mainContentWidth });
      cleanup();
    };
    const onUp = (upEvent: PointerEvent) => {
      if (upEvent.pointerId !== pointerId) return;
      if (upEvent.type === "pointerup") nextWidth = widthAt(upEvent.clientX);
      finishResize();
    };
    resizeCleanupRef.current = cleanup;
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    document.body.classList.add("layout-dragging");
    setIsResizing(true);
    handle.setPointerCapture(pointerId);
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    handle.addEventListener("lostpointercapture", finishResize);
  };

  const resetSidebarWidth = () => {
    if (embedded) return;
    setRightSidebarWidth(defaultSidebarWidth, { mainContentWidth });
  };
  const handleResizeKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const step = 10;
    let nextWidth: number | null = null;
    if (event.key === "ArrowLeft") nextWidth = sidebarWidth + step;
    else if (event.key === "ArrowRight") nextWidth = sidebarWidth - step;
    else if (event.key === "Home") nextWidth = effectiveResizeMin;
    else if (event.key === "End") nextWidth = effectiveResizeMax;
    if (nextWidth == null) return;
    event.preventDefault();
    event.stopPropagation();
    setRightSidebarWidth(boundWidth(nextWidth), { mainContentWidth });
  };

  const handle = !embedded && (visible || isResizing) ? (
    <div
      className="mc-sidebar-right-resize-handle"
      data-resizing={isResizing || undefined}
      role="separator"
      aria-orientation="vertical"
      aria-label={tr("调整右侧栏宽度")}
      aria-valuemin={effectiveResizeMin}
      aria-valuemax={effectiveResizeMax}
      aria-valuenow={sidebarWidth}
      aria-valuetext={tr("{count} 像素", { count: Math.round(sidebarWidth) })}
      tabIndex={0}
      title={tr("调整侧栏宽度")}
      onPointerDown={startResize}
      onDoubleClick={resetSidebarWidth}
      onKeyDown={handleResizeKeyDown}
      onFocus={(event) => setResizeFocusVisible(event.currentTarget.matches(":focus-visible"))}
      onBlur={() => setResizeFocusVisible(false)}
      style={{ ...resizeHandleStyle, anchorName: resizeAnchorName } as React.CSSProperties}
    >
      {createPortal(<div className="mc-sidebar-right-resize-boundary">
        <div className="mc-sidebar-right-resize-overlay"
          data-resizing={isResizing || undefined} data-focus-visible={resizeFocusVisible || undefined}
          style={{ positionAnchor: resizeAnchorName } as React.CSSProperties}>
          <div className="mc-sidebar-right-resize-target" aria-hidden="true" data-resizing={isResizing || undefined}>
            <div className="mc-sidebar-right-resize-line" />
          </div>
        </div>
      </div>, document.body)}
    </div>
  ) : null;
  return { sidebarWidth, pixelScale, handle };
}

const resizeHandleStyle: React.CSSProperties = {
  position: "absolute",
  bottom: 0,
  // The document overlay is anchored to this centered separator.
  left: 0,
  width: 16,
  transform: "translateX(-50%)",
  pointerEvents: "none",
  cursor: "col-resize",
  zIndex: 40,
  background: "transparent",
  touchAction: "none",
};
