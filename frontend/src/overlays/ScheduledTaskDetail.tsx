import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useI18n } from "../i18n";
import { CalendarIcon, MoreHorizontal, PencilIcon, X } from "../lib/codex-source-icons";
import { useRightPaneResize } from "../shell/useRightPaneResize";
import { usesUnifiedTabSplit } from "../shell/right-panel-width";
import { useAppStore } from "../stores";

// Desktop 49173 157364.aE → V5U4.O → 509236.N1FN.J, with the same
// content-pane bounds and stored size as the shared UYjW workspace outlet.
export function ScheduledTaskDetail({ title, summary, menuOpen, pending, onMenu, onEdit, onClose, onWidth, children }: {
  title: string;
  summary: string;
  menuOpen: boolean;
  pending: boolean;
  onMenu: (button: HTMLButtonElement) => void;
  onEdit: () => void;
  onClose: () => void;
  onWidth?: (width: number) => void;
  children: ReactNode;
}) {
  const { formatMessage } = useI18n();
  const pane = useRef<HTMLElement>(null);
  const unified = useAppStore(state => usesUnifiedTabSplit(state.appMode));
  const [size, setSize] = useState(() => ({ width: window.innerWidth, height: window.innerHeight }));
  useLayoutEffect(() => {
    const workspace = pane.current?.parentElement;
    if (!workspace) return;
    const stage = workspace.closest<HTMLElement>(".workbench-stage") ?? workspace;
    const measure = () => {
      const { width, height } = stage.getBoundingClientRect();
      if (width > 0 && height > 0) {
        setSize(prev => prev.width === width && prev.height === height ? prev : { width, height });
      }
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(stage, { box: "border-box" });
    return () => observer.disconnect();
  }, []);
  const full = size.width < (unified ? 640 : 672);
  const { sidebarWidth, handle } = useRightPaneResize({
    mainContentWidth: size.width, shellHeight: size.height, unified, visible: !full,
  });
  // The native window drag region must end at the divider. An overlapping
  // titlebar otherwise intercepts the buttons when the left sidebar folds.
  useLayoutEffect(() => {
    onWidth?.(full ? 0 : sidebarWidth);
    return () => onWidth?.(0);
  }, [full, onWidth, sidebarWidth]);
  const edit = formatMessage({ id: "automations.editor.editTask", defaultMessage: "Edit task" });
  const close = formatMessage({ id: "automations.scheduled.detail.close", defaultMessage: "Close task details" });
  const menu = formatMessage({ id: "settings.automations.actionsAria", defaultMessage: "Scheduled task actions" });
  return <aside className="scheduled-task-detail" ref={pane} data-full={full || undefined}
    style={{ width: full ? "100%" : sidebarWidth }} aria-label={title}>
    {handle}
    <header className="scheduled-task-detail-header">
      <div className="scheduled-detail-leading">
        <span aria-hidden="true"><CalendarIcon size={16} /></span>
        <div>
          <h2>{title}</h2>
          <div>{summary}</div>
        </div>
      </div>
      <div className="scheduled-detail-controls">
        <button type="button" data-testid="scheduled-detail-menu" title={menu} aria-label={menu}
          aria-haspopup="menu" aria-expanded={menuOpen} disabled={pending} onClick={event => onMenu(event.currentTarget)}>
          <MoreHorizontal size={16} aria-hidden="true" />
        </button>
        <button type="button" data-testid="scheduled-detail-edit" title={edit} aria-label={edit} disabled={pending} onClick={onEdit}>
          <PencilIcon size={20} aria-hidden="true" />
        </button>
        <button type="button" data-testid="scheduled-close-detail" title={close} aria-label={close} onClick={onClose}>
          <X size={20} aria-hidden="true" />
        </button>
      </div>
    </header>
    <div className="scheduled-detail-content">{children}</div>
  </aside>;
}
