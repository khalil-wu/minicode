import { useEffect, useId, useLayoutEffect, useRef, type FormEventHandler, type ReactNode, type RefObject } from "react";
import { useI18n } from "../i18n";
import { useEscapeKey } from "../hooks/useFocusTrap";
import { synchronizeVisibleSpin } from "../components/loading-animation";
import "./SidebarCompactDialog.css";

/** fUne.j measures the natural content, then animates only subsequent height changes. */
function observeDialogHeight(dialog: HTMLElement, content: HTMLElement) {
  let pending: number | null = null;
  let ready: number | null = null;
  let previous = -1;
  const measure = () => {
    if (pending !== null) return;
    pending = requestAnimationFrame(() => {
      pending = null;
      const { borderTopWidth, borderBottomWidth } = getComputedStyle(dialog);
      const height = (content.offsetHeight || content.scrollHeight) + parseFloat(borderTopWidth) + parseFloat(borderBottomWidth);
      if (!Number.isFinite(height) || Math.abs(height - previous) < .5) return;
      previous = height;
      dialog.style.setProperty("--dialog-content-height", `${height}px`);
      if (!dialog.dataset.dialogHeightReady) {
        if (ready !== null) cancelAnimationFrame(ready);
        ready = requestAnimationFrame(() => { dialog.dataset.dialogHeightReady = "true"; });
      }
    });
  };
  measure();
  const observer = new ResizeObserver(measure);
  observer.observe(content);
  return () => {
    observer.disconnect();
    if (pending !== null) cancelAnimationFrame(pending);
    if (ready !== null) cancelAnimationFrame(ready);
    dialog.style.removeProperty("--dialog-content-height");
    delete dialog.dataset.dialogHeightReady;
  };
}

// 49173 mIrB.$ loading uses the uXmq spinner for both compact form actions.
export function CompactDialogSavingIndicator() {
  const element = useRef<HTMLSpanElement>(null);
  useEffect(() => synchronizeVisibleSpin(element.current!), []);
  return <span ref={element} className="mc-sidebar-rename-spinner animate-spin" data-loading-indicator="" aria-hidden="true">
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" data-sidebar-rename-source-icon="uXmq"><path opacity=".3" d="M18 12C18 8.68629 15.3137 6 12 6C8.68629 6 6 8.68629 6 12C6 15.3137 8.68629 18 12 18C15.3137 18 18 15.3137 18 12ZM20 12C20 16.4183 16.4183 20 12 20C7.58172 20 4 16.4183 4 12C4 7.58172 7.58172 4 12 4C16.4183 4 20 7.58172 20 12Z" fill="currentColor" /><path d="M12 4C16.4183 4 20 7.58172 20 12C20 16.4183 16.4183 20 12 20C7.58172 20 4 16.4183 4 12H6C6 15.3137 8.68629 18 12 18C15.3137 18 18 15.3137 18 12C18 8.68629 15.3137 6 12 6V4Z" fill="currentColor" /></svg>
  </span>;
}

// 49173 R9U2.Z. Both compact dialog variants share the same close affordance.
export function CompactDialogClose({ buttonRef, onClose, disabled }: {
  buttonRef?: RefObject<HTMLButtonElement>; onClose: () => void; disabled?: boolean;
}) {
  const { formatMessage } = useI18n();
  return <button type="button" ref={buttonRef} className="mc-sidebar-rename-close" disabled={disabled}
    aria-label={formatMessage({ id: "codex.dialog.closeButton" })} onClick={onClose}>
    <svg width="16" height="16" viewBox="0 0 21 21" fill="none" aria-hidden="true" data-sidebar-rename-source-icon="YWua"><path d="M14.6549 5.57307C14.9283 5.2997 15.3718 5.2997 15.6451 5.57307C15.9185 5.84643 15.9185 6.28993 15.6451 6.5633L11.3903 10.8182L15.6451 15.0731L15.735 15.1834C15.9141 15.4551 15.8842 15.8242 15.6451 16.0633C15.4061 16.3024 15.0369 16.3322 14.7653 16.1531L14.6549 16.0633L10.4 11.8084L6.14515 16.0633C5.87178 16.3367 5.42828 16.3367 5.15492 16.0633C4.88155 15.7899 4.88155 15.3464 5.15492 15.0731L9.4098 10.8182L5.15492 6.5633L5.06507 6.45295C4.88597 6.18128 4.91584 5.81214 5.15492 5.57307C5.39399 5.33399 5.76313 5.30413 6.0348 5.48322L6.14515 5.57307L10.4 9.82795L14.6549 5.57307Z" fill="currentColor" /></svg>
  </button>;
}

// Codex Desktop 40556, fUne.lG (compact) and mUDD.R4 / OO / c7 / Es.
export function SidebarCompactDialog({ dialogRef, pendingRef, title, subtitle, children, actions, closeButton,
  backdropClassName = "", onClose: close, onSubmit }: {
  dialogRef: RefObject<HTMLDivElement>;
  pendingRef?: RefObject<boolean>;
  title: ReactNode;
  subtitle?: ReactNode;
  children?: ReactNode;
  actions?: ReactNode;
  closeButton?: ReactNode;
  backdropClassName?: string;
  onClose: () => void;
  onSubmit?: FormEventHandler<HTMLFormElement>;
}) {
  const titleId = useId();
  const subtitleId = useId();
  const outsidePress = useRef(false);
  useEscapeKey(close, true, dialogRef);
  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    const content = dialog?.firstElementChild;
    if (typeof ResizeObserver === "undefined" || !dialog || !(content instanceof HTMLElement)) return;
    return observeDialogHeight(dialog, content);
  }, [dialogRef]);

  const body = <>
    <div className="mc-sidebar-compact-section mc-sidebar-compact-heading">
      <h2 id={titleId}>{title}</h2>
      {subtitle != null && <p id={subtitleId}>{subtitle}</p>}
    </div>
    {children}
    {actions != null && <div className="mc-sidebar-compact-section">
      <div className="mc-sidebar-compact-actions">{actions}</div>
    </div>}
  </>;

  // t6CX → IMs3 defers a primary outside press until click. A drag can
  // generate a click on the backdrop even when one endpoint was inside.
  return <div role="presentation" className={`mc-sidebar-compact-backdrop ${backdropClassName}`}
    onPointerDownCapture={event => {
      const outside = event.target === event.currentTarget && !pendingRef?.current;
      outsidePress.current = outside && event.button === 0 && !event.ctrlKey;
      if (outside && event.button === 1) close();
    }}
    onPointerUpCapture={event => { if (event.target !== event.currentTarget) outsidePress.current = false; }}
    onPointerCancel={() => { outsidePress.current = false; }}
    onClick={event => {
      const dismiss = outsidePress.current && event.target === event.currentTarget;
      outsidePress.current = false;
      if (dismiss) close();
    }}>
    <div ref={dialogRef} className="mc-sidebar-compact-dialog" role="dialog" aria-modal="true" aria-labelledby={titleId} aria-describedby={subtitle == null ? undefined : subtitleId} tabIndex={-1}
      onPointerDown={event => event.stopPropagation()}>
      {onSubmit
        ? <form className="mc-sidebar-compact-form" onSubmit={onSubmit}>{body}</form>
        : <div className="mc-sidebar-compact-form">{body}</div>}
      {closeButton}
    </div>
  </div>;
}
