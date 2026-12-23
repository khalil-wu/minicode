import { useLayoutEffect, useRef, useState, type ButtonHTMLAttributes, type ReactNode } from "react";

/**
 * Visual subtree ported from installed Codex webview 223015.1289ef1650.js, faua.
 * The caller retains its production tab owner, activation, close and drag handlers.
 */
export function PanelTabContent({ icon, title, trailingContent }: {
  icon: ReactNode; title: string; trailingContent?: ReactNode;
}) {
  const label = useRef<HTMLSpanElement>(null);
  const [overflowing, setOverflowing] = useState(false);
  useLayoutEffect(() => {
    const node = label.current!;
    const measure = () => setOverflowing(node.scrollWidth > node.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [title]);
  return <span className="mc-panel-tab-content">
    {icon && <span aria-hidden="true" className="mc-sidebar-tab-icon"><span className="mc-panel-tab-icon-content">{icon}</span></span>}
    <span className="mc-panel-tab-label-container" data-has-icon={Boolean(icon)}>
      <span ref={label} dir="auto" className="mc-sidebar-tab-label" data-overflowing={overflowing}>{title}</span>
    </span>
    {trailingContent}
  </span>;
}

/** Codex _B leaves focus on the current editor and keeps presses out of tab dragging. */
export function PanelTabCloseButton({ onClose, ...props }: Pick<ButtonHTMLAttributes<HTMLButtonElement>,
  "aria-label" | "title" | "disabled" | "aria-busy"> & { onClose: () => void }) {
  return <button {...props} type="button" data-panel-tab-close tabIndex={-1}
    className="mc-sidebar-right-tab-close mc-icon-button mc-icon-button-compact"
    onPointerDown={event => event.stopPropagation()}
    onMouseDown={event => { event.preventDefault(); event.stopPropagation(); }}
    onClick={event => { event.stopPropagation(); onClose(); }}>
    <PanelTabCloseIcon />
  </button>;
}

/** Exact YWua artwork, installed webview 766965.5c9c8179e0.js. */
function PanelTabCloseIcon() {
  return <svg width="14" height="14" viewBox="0 0 21 21" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
    <path d="M14.6549 5.57307C14.9283 5.2997 15.3718 5.2997 15.6451 5.57307C15.9185 5.84643 15.9185 6.28993 15.6451 6.5633L11.3903 10.8182L15.6451 15.0731L15.735 15.1834C15.9141 15.4551 15.8842 15.8242 15.6451 16.0633C15.4061 16.3024 15.0369 16.3322 14.7653 16.1531L14.6549 16.0633L10.4 11.8084L6.14515 16.0633C5.87178 16.3367 5.42828 16.3367 5.15492 16.0633C4.88155 15.7899 4.88155 15.3464 5.15492 15.0731L9.4098 10.8182L5.15492 6.5633L5.06507 6.45295C4.88597 6.18128 4.91584 5.81214 5.15492 5.57307C5.39399 5.33399 5.76313 5.30413 6.0348 5.48322L6.14515 5.57307L10.4 9.82795L14.6549 5.57307Z" fill="currentColor" />
  </svg>;
}

export type PanelTabRenameState = {
  value: string;
  onFinish: () => void;
  onRename: (value: string | null) => void;
};

/** Installed faua rename subtree and wVUE input events (IME commits are ignored). */
export function PanelTabRename({ icon, rename, label }: {
  icon: ReactNode; rename: PanelTabRenameState; label: string;
}) {
  const finish = (input: HTMLInputElement) => {
    rename.onFinish();
    const value = input.value.trim();
    if (value !== rename.value.trim()) rename.onRename(value || null);
  };
  return <div className="mc-panel-tab-rename">
    {icon && <span aria-hidden="true" className="mc-sidebar-tab-icon">{icon}</span>}
    <input autoFocus data-codex-escape-boundary data-inline-rename-input className="mc-panel-tab-rename-input"
      aria-label={label} defaultValue={rename.value} dir="auto"
      onFocus={event => event.currentTarget.select()}
      onBlur={event => { if (event.currentTarget.dataset.cancelRename !== "true") finish(event.currentTarget); }}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (event.key === "Enter") { event.preventDefault(); finish(event.currentTarget); }
        else if (event.key === "Escape") {
          event.preventDefault();
          if (!event.currentTarget.readOnly) { event.currentTarget.dataset.cancelRename = "true"; rename.onFinish(); }
        }
      }}
      onDoubleClick={event => event.stopPropagation()} onPointerDown={event => event.stopPropagation()} />
  </div>;
}
