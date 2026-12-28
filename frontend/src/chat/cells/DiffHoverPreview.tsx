import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent, MouseEvent, PointerEvent as ReactPointerEvent, ReactNode } from "react";
import { createPortal } from "react-dom";
import { InlineDiff } from "../diff/InlineDiff";
import { RollingNumber } from "../../components/RollingNumber";
import type { DiffFileChange } from "./cell-types";

function isNestedControlEvent(event: MouseEvent<HTMLElement> | KeyboardEvent<HTMLElement>) {
  // InlineDiff renders in a shadow root, so event.target can be its host.
  for (const target of event.nativeEvent.composedPath()) {
    if (target === event.currentTarget) break;
    if (target instanceof Element && target.matches('button, a[href], input, select, textarea, summary, [role="button"], [role="switch"], [contenteditable="true"]')) return true;
  }
  return false;
}

/* PYPx / sw4Z: delayed hover, trigger-width minus 64, 36px header, 384px body. */
export function DiffHoverPreview({ file, displayPath, disabled, onOpen, readingKey, children }: {
  file: DiffFileChange;
  displayPath: string;
  disabled?: boolean;
  onOpen?: (event: MouseEvent<HTMLElement> | KeyboardEvent<HTMLElement>) => void;
  readingKey: string;
  children: ReactNode;
}) {
  const anchor = useRef<HTMLDivElement>(null);
  const preview = useRef<HTMLDivElement>(null);
  const openTimer = useRef<number>();
  const closeTimer = useRef<number>();
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState({ left: 0, top: 0, width: 0, maxHeight: 0 });
  const canPreview = !disabled && Boolean(file.patch) && !file.isTruncated
    && Math.max(file.additions + file.deletions, file.patch?.split("\n").length ?? 0) <= 5000;
  const close = useCallback(() => {
    window.clearTimeout(openTimer.current); window.clearTimeout(closeTimer.current);
    openTimer.current = undefined; closeTimer.current = undefined; setOpen(false);
  }, []);
  const enter = () => {
    window.clearTimeout(closeTimer.current);
    if (!canPreview || open || openTimer.current !== undefined) return;
    openTimer.current = window.setTimeout(() => { openTimer.current = undefined; setOpen(true); }, 800);
  };
  const leave = (event: ReactPointerEvent) => {
    window.clearTimeout(openTimer.current); openTimer.current = undefined;
    const target = event.relatedTarget;
    if (target instanceof Node && (anchor.current?.contains(target) || preview.current?.contains(target))) return;
    window.clearTimeout(closeTimer.current);
    closeTimer.current = window.setTimeout(close, 150);
  };
  useEffect(() => close, [close, file.path, file.patch, disabled, readingKey]);
  useLayoutEffect(() => {
    if (!open || !canPreview) return;
    const place = () => {
      const rect = anchor.current!.getBoundingClientRect();
      const width = Math.max(0, Math.min(rect.width - 64, window.innerWidth - 40));
      const height = preview.current!.getBoundingClientRect().height;
      const above = Math.max(0, rect.top - 20), below = Math.max(0, window.innerHeight - rect.bottom - 20);
      const useAbove = above >= height || above >= below;
      setPosition({ left: Math.max(20, Math.min(rect.left + 27, window.innerWidth - width - 20)),
        top: useAbove ? Math.max(20, rect.top - height) : rect.bottom, width, maxHeight: useAbove ? above : below });
    };
    place();
    const observer = new ResizeObserver(place); observer.observe(anchor.current!); observer.observe(preview.current!);
    window.addEventListener("resize", place); window.addEventListener("scroll", place, true);
    const dismiss = (event: globalThis.KeyboardEvent) => { if (event.key === "Escape") close(); };
    const outside = (event: PointerEvent) => {
      if (event.composedPath().includes(anchor.current!) || event.composedPath().includes(preview.current!)) return;
      close();
    };
    document.addEventListener("keydown", dismiss, true); document.addEventListener("pointerdown", outside);
    return () => {
      observer.disconnect(); window.removeEventListener("resize", place); window.removeEventListener("scroll", place, true);
      document.removeEventListener("keydown", dismiss, true); document.removeEventListener("pointerdown", outside);
    };
  }, [open, canPreview, close]);

  return <div ref={anchor} className="diff-cell-hover-anchor"
    onPointerEnter={event => { if (event.pointerType !== "touch") enter(); }} onPointerLeave={leave}
    onPointerDownCapture={event => {
      if (event.nativeEvent.composedPath().includes(event.currentTarget)) close();
    }} onFocus={event => {
      if (!canPreview || !event.target.matches(":focus-visible")) return;
      window.clearTimeout(openTimer.current); openTimer.current = undefined;
      setOpen(true);
    }} onBlur={event => {
      if (!anchor.current?.contains(event.relatedTarget) && !preview.current?.contains(event.relatedTarget)) close();
    }} onClickCapture={event => {
      if (event.nativeEvent.composedPath().includes(event.currentTarget)) close();
    }}>
    {children}
    {open && canPreview && createPortal(<div ref={preview} className="diff-cell-hover-preview" style={{ ...position, visibility: position.width ? "visible" : "hidden" }}
      aria-label={displayPath} onPointerEnter={() => window.clearTimeout(closeTimer.current)} onPointerLeave={leave}>
      <div className="diff-cell-hover-content" role={onOpen ? "button" : undefined} tabIndex={onOpen ? 0 : undefined}
        onClick={event => {
          if (isNestedControlEvent(event)) return;
          onOpen?.(event); close();
        }} onKeyDown={event => {
          if (!onOpen || isNestedControlEvent(event)) return;
          if (event.key === "Enter" || event.key === " ") { event.preventDefault(); onOpen(event); close(); }
        }}>
        <div className="diff-cell-hover-header"><span>{displayPath}</span><span className="diff-cell-stats">
          <RollingNumber value={file.additions} prefix="+" className="diff-cell-added" /><RollingNumber value={file.deletions} prefix="-" className="diff-cell-removed" />
        </span></div>
        <div className="diff-cell-hover-scroll" data-testid="diff-preview-scroll">
          <InlineDiff patch={file.patch!} filePath={file.path} hunkSeparators="simple" readingKey={`${readingKey}:hover`} />
        </div>
      </div>
    </div>, document.body)}
  </div>;
}
