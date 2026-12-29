import { useLayoutEffect, useRef, useState, type ButtonHTMLAttributes, type ReactNode } from "react";
import { isImeComposingEvent } from "../hooks/useFocusTrap";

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

export function PanelTabCloseIcon() {
  return <span aria-hidden="true" data-panel-tab-close-icon
    style={{ mask: `url(${import.meta.env.BASE_URL}apps/thread-project-remove.svg) center / contain no-repeat` }} />;
}

/** Codex _B leaves focus on the current editor and keeps presses out of tab dragging. */
export function PanelTabCloseButton({ onClose, ...props }: Pick<ButtonHTMLAttributes<HTMLButtonElement>,
  "aria-label" | "title" | "disabled" | "aria-busy"> & {
  "data-app-shell-tab-close-button"?: boolean;
  onClose: () => void;
}) {
  return <button {...props} type="button" data-panel-tab-close tabIndex={-1}
    className="mc-sidebar-right-tab-close mc-icon-button mc-icon-button-compact"
    onPointerDown={event => event.stopPropagation()}
    onMouseDown={event => { event.preventDefault(); event.stopPropagation(); }}
    onClick={event => { event.stopPropagation(); onClose(); }}>
    <PanelTabCloseIcon />
  </button>;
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
        if (isImeComposingEvent(event)) {
          if (event.key === "Escape") event.stopPropagation();
          return;
        }
        if (event.defaultPrevented) return;
        if (event.key === "Enter") { event.preventDefault(); finish(event.currentTarget); }
        else if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          if (!event.currentTarget.readOnly) { event.currentTarget.dataset.cancelRename = "true"; rename.onFinish(); }
        }
      }}
      onDoubleClick={event => event.stopPropagation()} onPointerDown={event => event.stopPropagation()} />
  </div>;
}
