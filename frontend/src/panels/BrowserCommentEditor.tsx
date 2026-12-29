import { useLayoutEffect, useRef, useState, type PointerEvent, type ReactNode, type RefObject } from "react";
import type { BrowserCommentOverlaySession, BrowserDesignEdits, BrowserOverlayAnchor } from "../desktop/runtime";
import type { CommentBaseline, CommentMessage, CommentOffset } from "./browser-comment-view";
import { ArrowUpMedium } from "../lib/codex-source-icons";
import { ResourceRawCloseIcon } from "../lib/conversation-resource-icons";
import { GoalClearIcon } from "../composer/goal-source-icons";
import { browserCommentPlacement, clampBrowserCommentDrag } from "./browser-comment-placement";
import "./BrowserCommentEditor.css";

interface Props {
  session: BrowserCommentOverlaySession;
  stage: RefObject<HTMLElement | null>;
  value: string;
  busy: boolean;
  canSend: boolean;
  onChange: (text: string) => void;
  onSubmit: (action: "save" | "submit-direct") => void;
  onCancel: () => void;
  onDelete: () => void;
  onHover: (anchor: BrowserOverlayAnchor | null) => void;
  onRemove: (anchor: BrowserOverlayAnchor) => void;
  onAdjust?: () => void;
  adjustments?: ReactNode;
  changed?: boolean;
  blocked?: boolean;
  inline?: boolean;
  clippedViewport?: boolean;
  edits?: BrowserDesignEdits;
  saved?: CommentBaseline;
  formatMessage: CommentMessage;
  mac: boolean;
  initialOffset?: CommentOffset;
  onMove?: (offset: CommentOffset) => void;
}

function sameEdits(current?: BrowserDesignEdits, saved?: BrowserDesignEdits) {
  const previous = saved?.declarations ?? [];
  const next = current?.declarations ?? [];
  return current?.text?.value === saved?.text?.value && previous.length === next.length
    && previous.every((entry, index) => entry.property === next[index].property && entry.value === next[index].value);
}

// Codex 26.1218.102019 (49173), webview 80172 nFeD.s / t3, k, O.VJ.
// Browser selection and admission stay with the existing native overlay.
export function BrowserCommentEditor({
  session, stage, value, busy, canSend, onChange, onSubmit, onCancel, onDelete, onHover, onRemove, onAdjust, adjustments,
  changed = false, blocked = false, inline = false, edits, saved, formatMessage, mac, initialOffset, onMove, clippedViewport,
}: Props) {
  const card = useRef<HTMLFormElement>(null);
  const measure = useRef<HTMLSpanElement>(null);
  const reflow = useRef<(() => void) | null>(null);
  const [modified, setModified] = useState(false);
  const anchors = [session.primaryAnchor, ...session.additionalAnchors];
  const multi = anchors.length > 1;
  const editing = !!session.editCommentId;
  const adjustable = !multi && !!onAdjust;
  const adjusting = adjustable && !!adjustments;
  const adjustLabel = formatMessage({ id: "browserSidebarCommentOverlay.tweak" });
  const focus = anchors.find(anchor => anchor.id === session.focusAnchorId) ?? session.primaryAnchor;
  const label = formatMessage({ id: "browserSidebarCommentOverlay.comment" });
  const placeholder = formatMessage({ id: adjusting
    ? "browserSidebarCommentOverlay.tweaksPlaceholder" : "browserSidebarCommentOverlay.placeholder" });
  const ready = !busy && !blocked && (!!value.trim() || changed);
  // 49173 zaJQ.K, kwrZ.c and b1Cg.E. A first light dismissal only
  // refocuses a dirty editor. Another change disarms that dismissal.
  const [initialText] = useState(() => session.text);
  const baseline = editing ? saved?.designChange?.comment ?? saved?.text ?? initialText : "";
  const dirty = value.trim() !== baseline.trim() || blocked || !sameEdits(edits, saved?.designChange);
  const armed = useRef(false);
  const backdrop = useRef<HTMLDivElement>(null);
  const pressedOutside = useRef(false);
  const shakeFrame = useRef<number | undefined>(undefined);
  useLayoutEffect(() => {
    armed.current = false;
    return () => {
      if (shakeFrame.current !== undefined) cancelAnimationFrame(shakeFrame.current);
    };
  }, [value, edits, blocked, baseline]);
  const dismiss = () => {
    if (busy) return;
    if (!inline || !dirty || armed.current) { onCancel(); return; }
    armed.current = true;
    const node = card.current;
    if (!node) return;
    node.style.removeProperty("animation");
    node.querySelector("textarea")?.focus({ preventScroll: true });
    shakeFrame.current = requestAnimationFrame(() => {
      if (card.current === node) node.style.animation = "mc-browser-comment-shake 900ms linear both";
    });
  };
  const modifier = (event: { metaKey: boolean; ctrlKey: boolean }) => mac ? event.metaKey : event.ctrlKey;

  const offset = useRef(initialOffset ?? { x: 0, y: 0 });
  const placement = useRef({ x: 0, y: 0, width: 0, height: 0, cardWidth: 0, cardHeight: 0 });
  const drag = useRef<{ id: number; x: number; y: number; dx: number; dy: number; moved: boolean } | null>(null);
  const move = (x: number, y: number) => {
    const area = placement.current;
    offset.current = {
      x: clampBrowserCommentDrag(x, area.x, area.width, area.cardWidth),
      y: clampBrowserCommentDrag(y, area.y, area.height, area.cardHeight),
    };
    if (card.current) card.current.style.translate = `${offset.current.x}px ${offset.current.y}px`;
  };

  useLayoutEffect(() => {
    const surface = stage.current;
    const node = card.current;
    if (!node || !surface) return;
    const update = () => {
      const frame = surface.querySelector(".mc-browser-occluded-snapshot") ?? surface;
      const bounds = frame.getBoundingClientRect();
      const parent = node.offsetParent?.getBoundingClientRect();
      if (!bounds.width || !bounds.height || !parent) return;
      if (backdrop.current) {
        // 49173 edc / edh keeps the remaining app controls and each
        // outer window resize edge available to their normal consumers.
        const inset = clippedViewport ? 0 : 8;
        const left = bounds.left <= 0 ? inset : 0;
        const top = bounds.top <= 0 ? inset : 0;
        const right = bounds.right >= innerWidth ? inset : 0;
        const bottom = bounds.bottom >= innerHeight ? inset : 0;
        Object.assign(backdrop.current.style, {
          left: bounds.left + left - parent.left + "px",
          top: bounds.top + top - parent.top + "px",
          width: Math.max(1, bounds.width - left - right) + "px",
          height: Math.max(1, bounds.height - top - bottom) + "px",
        });
      }
      const width = Math.max(1, Math.min(adjusting ? 344 : 294, Math.floor(bounds.width) - 32));
      const height = Math.max(44, Math.floor(bounds.height) - 32);
      node.style.width = width + "px";
      node.style.setProperty("--editor-limit", height + "px");
      const textWidth = measure.current?.getBoundingClientRect().width ?? 0;
      const padding = adjustable ? 92 : multi ? 68 : 60;
      node.dataset.expanded = String(editing || adjusting || /\r?\n/.test(measure.current?.textContent ?? "") || textWidth + 4 > width - padding);
      const size = node.style.animation ? { width: node.offsetWidth, height: node.offsetHeight } : node.getBoundingClientRect();
      const pos = browserCommentPlacement(bounds, size, focus);
      placement.current = { ...pos, width: bounds.width, height: bounds.height, cardWidth: size.width, cardHeight: size.height };
      node.style.left = Math.round(bounds.left + pos.x) - parent.left + "px";
      node.style.top = Math.round(bounds.top + pos.y) - parent.top + "px";
      move(offset.current.x, offset.current.y);
    };
    reflow.current = update;
    update();
    const observer = new ResizeObserver(update);
    observer.observe(node);
    observer.observe(surface);
    const snapshot = surface.querySelector(".mc-browser-occluded-snapshot");
    if (snapshot) observer.observe(snapshot);
    const children = new MutationObserver(update);
    children.observe(surface, { childList: true });
    return () => { reflow.current = null; observer.disconnect(); children.disconnect(); };
  }, [stage, focus, editing, multi, adjustable, adjusting, inline, clippedViewport]);
  useLayoutEffect(() => { reflow.current?.(); }, [value]);

  const release = (e: PointerEvent<HTMLFormElement>) => {
    if (drag.current?.id !== e.pointerId) return;
    if (drag.current.moved) onMove?.(offset.current);
    drag.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
  };
  const submit = (direct: boolean) => {
    if (ready && (!direct || canSend)) onSubmit(direct && !editing ? "submit-direct" : "save");
  };
  const direct = canSend && modified;
  let area = 0;
  return (
    <>
    {inline && <div ref={backdrop} className="mc-browser-comment-backdrop" role="presentation"
      onPointerCancel={() => { pressedOutside.current = false; }}
      onPointerDown={event => {
        pressedOutside.current = !event.defaultPrevented && !document.querySelector(".mc-tweak-popover");
      }}
      onMouseDown={event => { event.preventDefault(); }}
      onMouseUp={event => {
        event.preventDefault();
        if (pressedOutside.current) dismiss();
        pressedOutside.current = false;
      }} />}
    <form
      ref={card}
      onAnimationEnd={event => { if (event.target === event.currentTarget) event.currentTarget.style.removeProperty("animation"); }}
      role="dialog"
      aria-label={label}
      aria-busy={busy}
      data-browser-comment-editor-surface="true"
      data-multi={multi}
      data-editing={editing}
      data-adjustable={adjustable}
      data-adjusting={adjusting}
      className="mc-browser-comment-editor"
      onSubmit={event => { event.preventDefault(); submit(false); }}
      onPointerDown={e => {
        if (e.defaultPrevented || !e.isPrimary || e.button !== 0 || !(e.target instanceof Element)
          || e.target.closest("button,textarea,[data-browser-comment-annotation-selection],[data-browser-design-overlay]")) return;
        drag.current = { id: e.pointerId, x: e.clientX, y: e.clientY, dx: offset.current.x, dy: offset.current.y, moved: false };
        e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerMove={e => {
        const start = drag.current;
        if (!start || e.pointerId !== start.id) return;
        const dx = e.clientX - start.x;
        const dy = e.clientY - start.y;
        if (!start.moved && Math.hypot(dx, dy) <= 4) return;
        start.moved = true;
        e.preventDefault();
        move(start.dx + dx, start.dy + dy);
      }}
      onPointerUp={release} onPointerCancel={release} onLostPointerCapture={release}
      onKeyDown={event => {
        if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          if (!event.repeat) dismiss();
          return;
        }
        if (!(event.target instanceof HTMLTextAreaElement)) return;
        setModified(modifier(event));
        if (event.key !== "Enter" || event.altKey || event.shiftKey) return;
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) submit(canSend && modifier(event));
      }}
      onKeyUp={event => setModified(modifier(event))}
      onBlur={() => setModified(false)}
    >
      {multi && <div className="mc-comment-selections" data-browser-comment-annotation-selections="true"
        role="list" aria-label={formatMessage({ id: "browserSidebarCommentOverlay.selectedItems" })}>
        {anchors.map(anchor => {
          const region = !anchor.selector && !!anchor.rect;
          const name = region
            ? formatMessage({ id: "browserSidebarCommentOverlay.selectedAreaLabel" }, { number: ++area })
            : anchor.text?.trim() || anchor.selector;
          return <span key={anchor.id} data-browser-comment-annotation-selection="true" role="listitem" title={name}
            onMouseEnter={() => onHover(anchor)} onMouseLeave={() => onHover(null)}>
            {region ? <span className="mc-comment-area">{name}</span> : <>
              {anchor.tagName && <code>{anchor.tagName}</code>}
              {name !== anchor.tagName && <span>{name}</span>}
            </>}
            {!editing && <button type="button" disabled={busy}
              aria-label={formatMessage({ id: "browserSidebarCommentOverlay.removeAnnotationSelection" }, { label: name })}
              onClick={() => onRemove(anchor)}>
              <ResourceRawCloseIcon size={14} aria-hidden="true" />
            </button>}
          </span>;
        })}
      </div>}
      {adjustable && <button type="button" className="mc-browser-comment-adjust"
        aria-label={adjustLabel} title={adjustLabel} aria-pressed={adjusting} disabled={busy} onClick={onAdjust}>
        {/* 49173 webview 80172 nFeD.s, leading Adjust action. */}
        <svg aria-hidden="true" width="18" height="18" viewBox="0 0 20 20" fill="none">
          <path d="M7.9165 11.0012C9.43621 11.0012 10.7056 12.0728 11.0112 13.5012H16.6665L16.8013 13.5149C17.104 13.577 17.3314 13.8452 17.3315 14.1663C17.3315 14.4874 17.1041 14.7554 16.8013 14.8176L16.6665 14.8313H11.0112C10.7058 16.2601 9.43643 17.3313 7.9165 17.3313C6.39667 17.3311 5.12714 16.26 4.82178 14.8313H3.3335C2.96623 14.8313 2.66846 14.5335 2.66846 14.1663C2.66863 13.7991 2.96634 13.5012 3.3335 13.5012H4.82178C5.12738 12.0728 6.3969 11.0014 7.9165 11.0012ZM7.9165 12.3313C6.90332 12.3315 6.08172 13.1531 6.08154 14.1663C6.08154 15.1796 6.90321 16.001 7.9165 16.0012C8.92995 16.0012 9.75146 15.1797 9.75146 14.1663C9.75129 13.153 8.92984 12.3313 7.9165 12.3313ZM12.0835 2.66821C13.6033 2.66821 14.8727 3.73958 15.1782 5.16821H16.6665L16.8013 5.18188C17.1041 5.24406 17.3315 5.51204 17.3315 5.83325C17.3315 6.15446 17.1041 6.42245 16.8013 6.48462L16.6665 6.49829H15.1782C14.8727 7.92693 13.6033 8.99829 12.0835 8.99829C10.5637 8.99829 9.2943 7.92693 8.98877 6.49829H3.3335C2.96623 6.49829 2.66846 6.20052 2.66846 5.83325C2.66846 5.46598 2.96623 5.16821 3.3335 5.16821H8.98877C9.2943 3.73958 10.5637 2.66821 12.0835 2.66821ZM12.0835 3.99829C11.0701 3.99829 10.2485 4.81981 10.2485 5.83325C10.2485 6.84669 11.0701 7.66821 12.0835 7.66821C13.0969 7.66821 13.9185 6.84669 13.9185 5.83325C13.9185 4.81981 13.0969 3.99829 12.0835 3.99829Z" fill="currentColor" />
        </svg>
      </button>}
      <span ref={measure} className="mc-comment-measure" aria-hidden="true">{value}</span>
      <textarea
        autoFocus
        rows={1}
        dir="auto"
        aria-label={placeholder}
        placeholder={placeholder}
        value={value}
        onChange={event => onChange(event.target.value)}
        readOnly={busy}
      />
      {adjusting && adjustments}
      {adjusting && !editing && <button type="button" className="mc-comment-tweak-cancel" disabled={busy} onClick={onCancel}>
        {formatMessage({ id: "browserSidebarCommentOverlay.cancel" })}
      </button>}
      {editing ? (
        <div className="mc-browser-comment-edit-actions">
          <button type="button" disabled={busy} onClick={onDelete}
            aria-label={formatMessage({ id: "browserSidebarCommentOverlay.delete" })}>
            <GoalClearIcon size={18} aria-hidden="true" />
          </button>
          <button type="button" disabled={busy} onClick={onCancel}>
            {formatMessage({ id: "browserSidebarCommentOverlay.cancel" })}
          </button>
          <button type="submit" disabled={!ready} data-browser-comment-submit="true">
            {formatMessage({ id: "browserSidebarCommentOverlay.save" })}
          </button>
        </div>
      ) : (
        <button
          type="button"
          aria-label={!direct && (adjusting || changed) ? formatMessage({ id: "browserSidebarCommentOverlay.addTweaks" }) : label}
          data-browser-comment-submit="true"
          disabled={!ready}
          onMouseDown={event => event.preventDefault()}
          onClick={event => submit(canSend && (modified || modifier(event)))}
        >
          {direct ? <ArrowUpMedium size={16} aria-hidden="true" /> : (
            <svg aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 16 16">
              <path fill="currentColor" d="M11.5625 4.0375c0.1625-0.2375 0.4875-0.3125 0.725-0.1375 0.25 0.1625 0.3 0.4875 0.1375 0.725l-4.8875 7.1875c-0.2375 0.35-0.7375 0.4-1.0375 0.1l-2.875-2.875c-0.2-0.2125-0.2-0.5375 0-0.75 0.2125-0.2 0.5375-0.2 0.75 0l2.55 2.5625 4.6375-6.8125z" />
            </svg>
          )}
        </button>
      )}
    </form>
    </>
  );
}
