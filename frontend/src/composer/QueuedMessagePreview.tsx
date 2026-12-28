import { memo, useCallback, useId, useLayoutEffect, useMemo, useRef, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import truncate from "lodash-es/truncate.js";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { pointInTooltipCorridor, tooltipHoverCorridor } from "../components/tooltip-hover";
import { useI18n } from "../i18n";
import { openWebLinkFromClick } from "../lib/open-preferred-target";
import { useCodeSourceThemeStyle } from "../shell/code-source-theme";

const hoverDelay = 700;
const transitDelay = 500;
const blurDelay = 50;
const previewWidth = 432;
const previewGap = 8;
const collisionInset = 20;
const heading = ({ children }: { children?: ReactNode }) => <span>{children}</span>;

function canReturnFocus(target: HTMLElement | null): target is HTMLElement {
  return Boolean(target?.isConnected && !target.closest('[hidden], [inert], #workbench-main-chat[data-input-surface="workbench"]'));
}

function plainTab(event: KeyboardEvent<HTMLDivElement>) {
  return event.key === "Tab" && !event.defaultPrevented && !event.altKey && !event.ctrlKey && !event.metaKey;
}

// Desktop 26.1218.51550 webview.asar 227463.c2de8264e4.js (queued row)
// and 509236.9d5822ab29.js Crjv/P34c (non-modal hover popover).
export const QueuedMessagePreview = memo(function QueuedMessagePreview({ messageId, position, summary, text, formatted, conversationId, open, dragging, onOpenChange }: {
  messageId: string;
  position: number;
  summary: string;
  text: string;
  formatted: boolean;
  conversationId: string;
  open: boolean;
  dragging: boolean;
  onOpenChange: (messageId: string, open: boolean) => void;
}) {
  const { formatMessage } = useI18n();
  const theme = useCodeSourceThemeStyle();
  const id = useId();
  const trigger = useRef<HTMLDivElement>(null);
  const excerpt = useRef<HTMLDivElement>(null);
  const dialog = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const hoverTimer = useRef<number>();
  const cancelPendingHover = useRef<AbortController>();
  const blurTimer = useRef<number>();
  const transitTimer = useRef<number>();
  const keyboardOrigin = useRef<HTMLElement | null>(null);
  const corridor = useRef<ReturnType<typeof tooltipHoverCorridor> | null>(null);
  const collapsed = summary.replace(/\s+/g, " ").trim();
  const visible = open && !dragging;

  const show = useCallback(() => {
    const el = excerpt.current;
    if (dragging || !el) return;
    const paragraph = el.firstElementChild;
    const plain = !formatted || (el.childNodes.length === 1 && paragraph?.tagName === "P"
      && paragraph.childNodes.length === 1 && paragraph.firstChild?.nodeType === Node.TEXT_NODE);
    if (text !== summary || (plain && collapsed !== summary) || el.querySelector("[data-queued-code]")
      || el.scrollWidth > el.clientWidth || el.scrollHeight > el.clientHeight + 1) onOpenChange(messageId, true);
  }, [dragging, text, summary, formatted, collapsed, onOpenChange, messageId]);
  const cancelHover = useCallback(() => {
    window.clearTimeout(hoverTimer.current);
    hoverTimer.current = undefined;
    cancelPendingHover.current?.abort();
    cancelPendingHover.current = undefined;
  }, []);
  const cancelTransit = useCallback(() => {
    corridor.current = null;
    window.clearTimeout(transitTimer.current);
  }, []);
  const close = useCallback((restoreFocus = false) => {
    const origin = keyboardOrigin.current ?? trigger.current;
    keyboardOrigin.current = null;
    cancelHover();
    cancelTransit();
    if (restoreFocus && dialog.current?.contains(dialog.current.ownerDocument.activeElement) && canReturnFocus(origin)) {
      origin.focus({ preventScroll: true });
    }
    onOpenChange(messageId, false);
  }, [cancelHover, cancelTransit, onOpenChange, messageId]);

  useLayoutEffect(() => () => {
    cancelHover();
    window.clearTimeout(blurTimer.current);
  }, [show, cancelHover]);

  useLayoutEffect(() => {
    if (!visible) {
      keyboardOrigin.current = null;
      return;
    }
    const anchor = trigger.current;
    const preview = dialog.current;
    if (!anchor || !preview) return;
    const doc = anchor.ownerDocument;
    const inPreview = (node: EventTarget | null) => node instanceof Node && (anchor.contains(node) || preview.contains(node));
    const outside = (event: Event) => { if (!inPreview(event.target)) close(); };
    const rest = () => {
      cancelTransit();
      if (!preview.contains(doc.activeElement) && !(anchor.contains(doc.activeElement) && doc.activeElement?.matches(":focus-visible"))) close();
    };
    const waitForTransit = () => {
      window.clearTimeout(transitTimer.current);
      transitTimer.current = window.setTimeout(() => {
        if (anchor.matches(":hover") || preview.matches(":hover")) cancelTransit();
        else rest();
      }, transitDelay);
    };
    const track = (event: globalThis.PointerEvent) => {
      if (!corridor.current) return;
      if (inPreview(event.target)) cancelTransit();
      else if (!pointInTooltipCorridor({ x: event.clientX, y: event.clientY }, corridor.current)) rest();
      else waitForTransit();
    };
    const leave = (event: globalThis.PointerEvent) => {
      if (inPreview(event.relatedTarget)) return;
      const source = event.currentTarget === anchor ? anchor : preview;
      const destination = source === anchor ? preview : anchor;
      corridor.current = tooltipHoverCorridor({ x: event.clientX, y: event.clientY }, source.getBoundingClientRect(), destination.getBoundingClientRect());
      waitForTransit();
    };
    const escape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      const target = event.target instanceof Element ? event.target : doc.activeElement;
      const targetOverlay = target?.closest('[role="dialog"], [role="alertdialog"], [role="menu"]');
      if (targetOverlay && !targetOverlay.contains(anchor) && !targetOverlay.contains(preview)) {
        close();
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      close(true);
    };
    doc.addEventListener("pointerdown", outside);
    doc.addEventListener("pointermove", track);
    doc.addEventListener("keydown", escape, true);
    anchor.addEventListener("pointerleave", leave);
    preview.addEventListener("pointerleave", leave);
    return () => {
      doc.removeEventListener("pointerdown", outside);
      doc.removeEventListener("pointermove", track);
      doc.removeEventListener("keydown", escape, true);
      anchor.removeEventListener("pointerleave", leave);
      preview.removeEventListener("pointerleave", leave);
      cancelTransit();
    };
  }, [visible, cancelTransit, close]);

  useLayoutEffect(() => {
    if (!visible) return;
    const anchor = trigger.current;
    const preview = dialog.current;
    const content = body.current;
    if (!anchor || !preview || !content) return;
    const viewport = window.visualViewport;
    const codeChat = anchor.closest<HTMLElement>("#workbench-main-chat");
    const place = () => {
      const bounds = anchor.getBoundingClientRect();
      const pane = codeChat?.getBoundingClientRect();
      const viewportLeft = viewport?.offsetLeft ?? 0;
      const viewportTop = viewport?.offsetTop ?? 0;
      const viewportRight = viewportLeft + (viewport?.width ?? window.innerWidth);
      const viewportBottom = viewportTop + (viewport?.height ?? window.innerHeight);
      const leftEdge = Math.max(viewportLeft, pane?.left ?? viewportLeft);
      const rightEdge = Math.min(viewportRight, pane?.right ?? viewportRight);
      const width = Math.max(0, Math.min(previewWidth, rightEdge - leftEdge - collisionInset * 2));
      preview.style.width = width + "px";
      const rem = Number.parseFloat(getComputedStyle(anchor.ownerDocument.documentElement).fontSize) || 16;
      const height = Math.min(content.scrollHeight, 24 * rem);
      const above = bounds.top - viewportTop - collisionInset - previewGap;
      const below = viewportBottom - bounds.bottom - collisionInset - previewGap;
      const topSide = above >= height || above >= below;
      const availableHeight = Math.max(0, topSide ? above : below);
      const left = Math.max(leftEdge + collisionInset, Math.min(bounds.left + (bounds.width - width) / 2, rightEdge - collisionInset - width));
      const top = topSide ? bounds.top - previewGap - Math.min(height, availableHeight) : bounds.bottom + previewGap;
      const pixelRatio = window.devicePixelRatio || 1;
      const round = (value: number) => Math.round(value * pixelRatio) / pixelRatio;
      preview.style.transform = "translate(" + round(left) + "px, " + round(top) + "px)";
      preview.style.setProperty("--queued-message-preview-available-height", availableHeight + "px");
      preview.style.visibility = bounds.bottom < viewportTop || bounds.top > viewportBottom
        || bounds.right < leftEdge || bounds.left > rightEdge ? "hidden" : "";
      preview.dataset.side = topSide ? "top" : "bottom";
    };
    place();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(place);
    observer?.observe(content);
    for (let node: HTMLElement | null = anchor; node; node = node.parentElement) observer?.observe(node);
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
  }, [visible, text]);

  const components = useMemo<Components>(() => ({
    h1: heading, h2: heading, h3: heading, h4: heading, h5: heading, h6: heading,
    table: ({ node }) => summary.slice(node?.position?.start.offset, node?.position?.end.offset),
    pre: ({ node }) => <div data-queued-code>{node?.children.flatMap(child => child.type === "element"
      ? child.children.map(part => part.type === "text" ? part.value : "") : []).join("").trim()}</div>,
    img: ({ alt }) => <span>{alt}</span>,
    a: ({ children, href, title }) => <a href={href} title={title} target="_blank" rel="noopener noreferrer"
      onClick={event => { if (href && /^https?:\/\//i.test(href)) openWebLinkFromClick(href, event, conversationId); }}
      onAuxClick={event => { if (event.button === 1 && href && /^https?:\/\//i.test(href)) openWebLinkFromClick(href, event, conversationId); }}>
      {children}
    </a>,
  }), [summary, conversationId]);
  const portal = trigger.current?.closest('[role="dialog"]') ?? trigger.current?.ownerDocument.body;
  const queueHover = (event: PointerEvent) => {
    if (visible || dragging || event.pointerType === "touch" || event.buttons > 0 || hoverTimer.current !== undefined) return;
    const pending = new AbortController();
    cancelPendingHover.current = pending;
    const doc = event.currentTarget.ownerDocument;
    doc.addEventListener("keydown", event => { if (event.key === "Escape") cancelHover(); }, { capture: true, signal: pending.signal });
    doc.defaultView?.addEventListener("blur", cancelHover, { signal: pending.signal });
    hoverTimer.current = window.setTimeout(() => {
      cancelHover();
      show();
    }, hoverDelay);
  };

  return <>
    <div ref={trigger} role="group" tabIndex={0} className="queued-message-text"
      aria-haspopup="dialog" aria-expanded={visible} aria-controls={visible ? id : undefined}
      aria-label={formatMessage({ id: "composer.queuedMessage.preview.trigger.label" }, {
        position, preview: truncate(collapsed, { length: 80, omission: "…" }),
      })}
      onFocus={() => { window.clearTimeout(blurTimer.current); cancelHover(); show(); }}
      onBlur={event => {
        cancelHover();
        window.clearTimeout(blurTimer.current);
        if (dialog.current?.contains(event.relatedTarget) || trigger.current?.contains(event.relatedTarget)) return;
        if (visible) blurTimer.current = window.setTimeout(() => {
          const active = trigger.current?.ownerDocument.activeElement ?? null;
          if (!trigger.current?.contains(active) && !dialog.current?.contains(active)) close();
        }, blurDelay);
      }}
      onClick={event => {
        if (!(event.target instanceof Element && event.target.closest("a[href]"))) {
          cancelHover();
          event.preventDefault();
          show();
        }
      }}
      onPointerMove={queueHover} onPointerLeave={cancelHover}
      onKeyDown={event => {
        if (!visible || event.shiftKey || !plainTab(event) || !body.current) return;
        event.preventDefault();
        event.stopPropagation();
        keyboardOrigin.current = event.target instanceof HTMLElement ? event.target : trigger.current;
        body.current.focus({ preventScroll: true });
      }}>
      <div ref={excerpt} className="queued-message-summary">
        {formatted ? <ReactMarkdown remarkPlugins={[remarkGfm]} skipHtml components={components}>{summary}</ReactMarkdown> : collapsed}
      </div>
    </div>
    {visible && portal && createPortal(
      <div id={id} ref={dialog} className="queued-message-preview" role="dialog" style={theme}
        aria-label={formatMessage({ id: "composer.queuedMessage.preview.dialog.label" })}>
        <div ref={body} className="queued-message-preview-content" tabIndex={0}
          onBlur={event => {
            if (!trigger.current?.contains(event.relatedTarget) && !dialog.current?.contains(event.relatedTarget)) close();
          }}
          onKeyDown={event => {
            if (!plainTab(event)) return;
            const origin = keyboardOrigin.current ?? trigger.current;
            keyboardOrigin.current = null;
            if (canReturnFocus(origin)) {
              if (event.shiftKey) event.preventDefault();
              event.stopPropagation();
              // Let the browser continue its forward Tab order from the original position.
              origin.focus({ preventScroll: true });
              if (event.shiftKey) return;
            }
            close();
          }}>{text}</div>
      </div>, portal,
    )}
  </>;
});
