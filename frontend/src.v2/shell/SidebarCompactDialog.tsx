import { useId, useLayoutEffect, useRef, type FormEventHandler, type ReactNode, type RefObject } from "react";
import { useEscapeKey } from "../hooks/useFocusTrap";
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

// Codex Desktop 40556, fUne.lG (compact) and mUDD.R4 / OO / c7 / Es.
export function SidebarCompactDialog({ dialogRef, pendingRef, title, subtitle, children, actions, closeButton,
  backdropClassName = "", onClose: close, onSubmit }: {
  dialogRef: RefObject<HTMLDivElement>;
  pendingRef?: RefObject<boolean>;
  title: ReactNode;
  subtitle: ReactNode;
  children?: ReactNode;
  actions: ReactNode;
  closeButton?: ReactNode;
  backdropClassName?: string;
  onClose: () => void;
  onSubmit: FormEventHandler<HTMLFormElement>;
}) {
  const titleId = useId();
  const subtitleId = useId();
  const formRef = useRef<HTMLFormElement>(null);
  const outsidePress = useRef(false);
  useEscapeKey(close, true, dialogRef);
  useLayoutEffect(() => {
    if (typeof ResizeObserver === "undefined" || !dialogRef.current || !formRef.current) return;
    return observeDialogHeight(dialogRef.current, formRef.current);
  }, [dialogRef]);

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
    <div ref={dialogRef} className="mc-sidebar-compact-dialog" role="dialog" aria-modal="true" aria-labelledby={titleId} aria-describedby={subtitleId} tabIndex={-1}
      onPointerDown={event => event.stopPropagation()}>
      <form ref={formRef} className="mc-sidebar-compact-form" onSubmit={onSubmit}>
        <div className="mc-sidebar-compact-section mc-sidebar-compact-heading">
          <h2 id={titleId}>{title}</h2>
          <p id={subtitleId}>{subtitle}</p>
        </div>
        {children}
        <div className="mc-sidebar-compact-section">
          <div className="mc-sidebar-compact-actions">{actions}</div>
        </div>
      </form>
      {closeButton}
    </div>
  </div>;
}
