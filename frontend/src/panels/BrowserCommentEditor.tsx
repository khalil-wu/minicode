import { useLayoutEffect, useRef, useState, type PointerEvent, type RefObject } from "react";
import type { BrowserCommentOverlaySession, BrowserOverlayAnchor } from "../desktop/runtime";
import { useI18n } from "../i18n";
import { ArrowUpMedium } from "../lib/codex-source-icons";
import { ResourceRawCloseIcon } from "../lib/conversation-resource-icons";
import { GoalClearIcon } from "../composer/goal-source-icons";
import { isMacShortcutPlatform } from "../lib/shortcut-context";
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
}

// Codex 26.1218.102019 (49173), webview 80172 nFeD.s / t3, k, O.VJ.
// Browser selection and admission stay with the existing native overlay.
export function BrowserCommentEditor({ session, stage, value, busy, canSend, onChange, onSubmit, onCancel, onDelete, onHover, onRemove }: Props) {
  const { formatMessage } = useI18n();
  const card = useRef<HTMLFormElement>(null);
  const measure = useRef<HTMLSpanElement>(null);
  const reflow = useRef<(() => void) | null>(null);
  const [modified, setModified] = useState(false);
  const anchors = [session.primaryAnchor, ...session.additionalAnchors];
  const multi = anchors.length > 1;
  const editing = !!session.editCommentId;
  const focus = anchors.find(anchor => anchor.id === session.focusAnchorId) ?? session.primaryAnchor;
  const label = formatMessage({ id: "browserSidebarCommentOverlay.comment" });
  const placeholder = formatMessage({ id: "browserSidebarCommentOverlay.placeholder" });
  const modifier = (event: { metaKey: boolean; ctrlKey: boolean }) => isMacShortcutPlatform() ? event.metaKey : event.ctrlKey;

  const offset = useRef({ x: 0, y: 0 });
  const placement = useRef({ x: 0, y: 0, width: 0, height: 0, cardWidth: 0, cardHeight: 0 });
  const drag = useRef<{ id: number; x: number; y: number; dx: number; dy: number; moved: boolean } | null>(null);
  const move = (x: number, y: number) => {
    const area = placement.current;
    offset.current = {
      x: clampBrowserCommentDrag(x, area.x, area.width, area.cardWidth),
      y: clampBrowserCommentDrag(y, area.y, area.height, area.cardHeight),
    };
    if (card.current) card.current.style.transform = `translate(${offset.current.x}px, ${offset.current.y}px)`;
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
      const width = Math.max(1, Math.min(294, Math.floor(bounds.width) - 32));
      const height = Math.max(44, Math.floor(bounds.height) - 32);
      node.style.width = width + "px";
      node.style.setProperty("--editor-limit", height + "px");
      const textWidth = measure.current?.getBoundingClientRect().width ?? 0;
      node.dataset.expanded = String(editing || /\r?\n/.test(measure.current?.textContent ?? "") || textWidth + 4 > width - (multi ? 68 : 60));
      const size = node.getBoundingClientRect();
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
  }, [stage, focus, editing, multi]);
  useLayoutEffect(() => { reflow.current?.(); }, [value]);

  const release = (e: PointerEvent<HTMLFormElement>) => {
    if (drag.current?.id !== e.pointerId) return;
    drag.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
  };
  const submit = (direct: boolean) => {
    if (!busy && value.trim() && (!direct || canSend)) onSubmit(direct && !editing ? "submit-direct" : "save");
  };
  const direct = canSend && modified;
  let area = 0;
  return (
    <form
      ref={card}
      role="dialog"
      aria-label={label}
      aria-busy={busy}
      data-browser-comment-editor-surface="true"
      data-multi={multi}
      data-editing={editing}
      className="mc-browser-comment-editor"
      onSubmit={event => { event.preventDefault(); submit(false); }}
      onPointerDown={e => {
        if (e.defaultPrevented || !e.isPrimary || e.button !== 0 || !(e.target instanceof Element)
          || e.target.closest("button,textarea,[data-browser-comment-annotation-selection]")) return;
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
          if (!busy) onCancel();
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
      {editing ? (
        <div className="mc-browser-comment-edit-actions">
          <button type="button" disabled={busy} onClick={onDelete}
            aria-label={formatMessage({ id: "browserSidebarCommentOverlay.delete" })}>
            <GoalClearIcon size={18} aria-hidden="true" />
          </button>
          <button type="button" disabled={busy} onClick={onCancel}>
            {formatMessage({ id: "browserSidebarCommentOverlay.cancel" })}
          </button>
          <button type="submit" disabled={busy || !value.trim()} data-browser-comment-submit="true">
            {formatMessage({ id: "browserSidebarCommentOverlay.save" })}
          </button>
        </div>
      ) : (
        <button
          type="button"
          aria-label={label}
          data-browser-comment-submit="true"
          disabled={!value.trim() || busy}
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
  );
}
