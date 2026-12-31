import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "../../i18n";
import { MessageSquareText } from "../../lib/icons";
import type { BrowserAnnotationContextRef } from "../../stores/types";
import type { UserMessageCellState } from "../cells/cell-types";
import { openContextReference } from "../context-reference-actions";
import "./browser-comment-attachments.css";

type Comment = BrowserAnnotationContextRef;

// ChatGPT 26.1218.102019 (49173), webview 509236 B7nX.i → ebBV.w →
// PN4W.e, ON7n.x. The attachment opens a preview. Navigation belongs to
// the individual item so that one message can refer to several pages.
export function BrowserCommentAttachments({ comments, images, conversationId }: {
  comments: Comment[];
  images: NonNullable<UserMessageCellState["attachments"]>;
  conversationId: string;
}) {
  const { formatMessage, locale } = useI18n();
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const timer = useRef<number>();
  const focusOnOpen = useRef(false);
  const id = useId();
  const enter = () => { clearTimeout(timer.current); setOpen(true); };
  const leave = () => {
    clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      if (!popup.current?.contains(document.activeElement)) setOpen(false);
    }, 100);
  };
  useEffect(() => () => clearTimeout(timer.current), []);
  useLayoutEffect(() => {
    if (!open) return;
    const el = popup.current!;
    const button = trigger.current!;
    const place = () => {
      const rect = button.getBoundingClientRect();
      const above = rect.top - 12;
      const below = window.innerHeight - rect.bottom - 12;
      const up = below < el.scrollHeight && above > below;
      el.style.maxHeight = `min(20rem, ${Math.max(0, up ? above : below)}px)`;
      el.style.left = Math.max(8, Math.min(rect.right - el.offsetWidth, window.innerWidth - el.offsetWidth - 8)) + "px";
      el.style.top = (up ? rect.top - el.offsetHeight - 4 : rect.bottom + 4) + "px";
    };
    const dismiss = (event: Event) => {
      if (event.target instanceof Node && !el.contains(event.target) && !button.contains(event.target)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      button.focus({ preventScroll: true });
    };
    place();
    if (focusOnOpen.current) {
      el.querySelector("button")?.focus({ preventScroll: true });
      focusOnOpen.current = false;
    }
    document.addEventListener("pointerdown", dismiss, true);
    document.addEventListener("focusin", dismiss, true);
    document.addEventListener("keydown", escape, true);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      document.removeEventListener("pointerdown", dismiss, true);
      document.removeEventListener("focusin", dismiss, true);
      document.removeEventListener("keydown", escape, true);
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open]);
  const zh = locale === "zh-CN";
  const summary = formatMessage({ id: "commentAttachments.numAnnotations",
    defaultMessage: zh ? "{count} 条注释" : "{count, plural, one {# annotation} other {# annotations}}" }, { count: comments.length });
  const label = comments[0].note.trim() || comments[0].name;
  const rest = comments.length > 1 ? " +" + (comments.length - 1) : "";
  return <>
    <button type="button" className="user-cell-attachment-chip" ref={trigger} data-composer-attachment-pill
      data-annotation-attachment="true" aria-haspopup="dialog" aria-expanded={open}
      aria-controls={open ? id : undefined} aria-label={summary + " " + label + rest}
      onMouseEnter={enter} onMouseLeave={leave}
      onClick={event => {
        if (!event.detail && open) popup.current?.querySelector("button")?.focus();
        else { focusOnOpen.current = !event.detail; enter(); }
      }}>
      <MessageSquareText size={14} aria-hidden="true" /><span>{label}{rest}</span>
    </button>
    {open && createPortal(<div ref={popup} id={id} className="mc-browser-comment-preview" role="dialog"
      aria-label={summary} onMouseEnter={enter} onMouseLeave={leave}>
      {comments.map((item, index) => {
        // Sent comments (509236:9546960) receive metadata only. The selected
        // region image remains independently openable in UserImageAttachments.
        const attached = !!item.browserScreenshotId && images.some(image => image.id === item.browserScreenshotId);
        return <button type="button" key={item.path + ":" + index} title={item.url}
          onClick={event => {
            setOpen(false);
            openContextReference(item, conversationId, event);
          }}>
          <BrowserSelectionDetails item={item} attached={attached} />
          <span className="mc-browser-comment-body">{item.note}</span>
        </button>;
      })}
    </div>, document.body)}
  </>;
}

export function BrowserSelectionDetails({ item, src, attached = !!src }: { item: Comment; src?: string; attached?: boolean }) {
  const { formatMessage, locale } = useI18n();
  const zh = locale === "zh-CN";
  const selections = item.browserSelections ?? [];
  const multiple = selections.length > 1;
  let region = 0;
  const thumbnail = src && <img alt={zh ? "所选注释内容" : "Selected annotation content"} src={src} />;
  return <span className="mc-browser-selection-details">
    {multiple && <span>{thumbnail}{formatMessage({ id: "codex.localConversation.browserComment.selectedItems",
      defaultMessage: zh ? "已选择 {count} 项" : "{count, plural, one {# selected item} other {# selected items}}" }, { count: selections.length })}</span>}
    {selections.map((entry, index) => <span key={index}>
      {!multiple && thumbnail}
      {entry.kind === "region"
        ? !multiple && attached ? (zh ? "所选区域截图已添加" : "Selected region attached")
          : formatMessage({ id: "browserSidebarCommentOverlay.selectedAreaLabel" }, { number: ++region })
        : <>
          {entry.elementType && <code>{entry.elementType}</code>}
          <span>{entry.immediateText || item.name}</span>
        </>}
    </span>)}
    {!selections.length && <span>{thumbnail}{item.selector || item.name}</span>}
  </span>;
}
