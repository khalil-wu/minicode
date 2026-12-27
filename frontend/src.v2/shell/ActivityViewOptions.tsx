import { useI18n } from "../i18n";
import { ContextMenu } from "../components/ContextMenu";
import { SourceNavigationButton } from "../components/SourceNavigationButton";
import { Tip } from "../components/Tooltip";
import { useSidebarModeMenu as useSidebarMenuTrigger } from "./SidebarModeMenu";
import { FileViewOptionsIcon } from "../panels/FileViewModeButton";
import { EraserBadge, RotateCounterclockwise } from "../lib/codex-source-icons";
import { readLS, writeLS } from "../stores/shared-helpers";

/** Codex activity view display choices (priority section on; pinned and scheduled off). */
export interface ActivityViewOptionsState { priority: boolean; pinned: boolean; scheduled: boolean }

export const DEFAULT_ACTIVITY_VIEW_OPTIONS: ActivityViewOptionsState = { priority: true, pinned: false, scheduled: false };
const ACTIVITY_VIEW_OPTIONS_KEY = "minicode.sidebar.activityOptions";

export function readActivityViewOptions(): ActivityViewOptionsState {
  try {
    const stored = JSON.parse(readLS(ACTIVITY_VIEW_OPTIONS_KEY) ?? "{}") as Partial<ActivityViewOptionsState>;
    return { priority: stored.priority !== false, pinned: stored.pinned === true, scheduled: stored.scheduled === true };
  } catch {
    return DEFAULT_ACTIVITY_VIEW_OPTIONS;
  }
}

export function writeActivityViewOptions(options: ActivityViewOptionsState) {
  writeLS(ACTIVITY_VIEW_OPTIONS_KEY, JSON.stringify(options));
}

export function ActivityViewOptions({ options, onChange, onRefresh, hasReadPriority, canMarkAllRead, canArchive, onMarkAllRead, onArchive }: {
  options: ActivityViewOptionsState;
  onChange: (options: ActivityViewOptionsState) => void;
  onRefresh: () => void;
  hasReadPriority: boolean;
  canMarkAllRead: boolean;
  canArchive: boolean;
  onMarkAllRead: () => void;
  onArchive: () => void;
}) {
  const { t, formatMessage } = useI18n();
  // ChatGPT 26.1218.51550, 946952.edf0b1fbea.js (ly @666657, lx @670322).
  // RSO8.ly and RSO8.lM use the same pVJk.W.Trigger pointer and key events.
  const { menu, triggerProps, close } = useSidebarMenuTrigger();
  const label = formatMessage({ id: "sidebarElectron.priorityThreads.options" });
  const show = formatMessage({ id: "sidebarElectron.priorityThreads.showSection" });
  const reset = formatMessage({ id: "sidebarElectron.priorityThreads.restoreDefaults" });
  const clear = formatMessage({ id: "sidebarElectron.priorityThreads.refresh" });
  const customized = !options.priority || options.pinned || options.scheduled;
  // RSO8.ly/lx retain the menu for display changes. Only the scheduled
  // filter and the restore action also refresh the held activity snapshot.
  const toggle = (key: keyof ActivityViewOptionsState) => {
    onChange({ ...options, [key]: !options[key] });
    if (key === "scheduled") onRefresh();
  };
  return <div className="mc-sidebar-activity-actions">
    <SourceNavigationButton className="mc-sidebar-activity-options" aria-label={label} {...triggerProps}>
      <FileViewOptionsIcon />
    </SourceNavigationButton>
    {menu && <ContextMenu id={menu.id} position={{ x: 0, y: 0 }} anchor={menu.anchor} align="start" ariaLabel={label}
      compactDropdown={menu.keyboard ? "keyboard" : "pointer"} focusFirst={menu.keyboard} className="mc-sidebar-section-menu mc-activity-options-menu"
      // pVJk.W.Content, MenuList-QwKA59 (7132d46ae795.css). Keep placement
      // synchronous so the first press is not treated as a shifted row.
      style={{ minWidth: "min(172px, 100vw - 16px)", maxWidth: "min(240px, 100vw - 16px)", transitionProperty: "opacity, transform" }}
      returnFocusTo={menu.anchor} onClose={close} items={[
        { label: show, content: <span className="mc-activity-options-section"><span>{show}</span>
          {customized && <Tip content={reset}><button type="button" role="menuitem" tabIndex={-1} className="btn-ghost mc-icon-button" aria-label={reset}
            onClick={() => { onChange(DEFAULT_ACTIVITY_VIEW_OPTIONS); onRefresh(); }}><RotateCounterclockwise size={14} aria-hidden="true" /></button></Tip>}</span> },
        { label: formatMessage({ id: "sidebarElectron.priorityThreads.showPriority" }), checkType: "checkbox", closeOnSelect: false, checked: options.priority, onClick: () => toggle("priority") },
        { label: formatMessage({ id: "sidebarElectron.priorityThreads.showPinned" }), checkType: "checkbox", closeOnSelect: false, checked: options.pinned, onClick: () => toggle("pinned") },
        { label: formatMessage({ id: "sidebarElectron.priorityThreads.showScheduled" }), checkType: "checkbox", closeOnSelect: false, checked: options.scheduled, onClick: () => toggle("scheduled") },
        { label: "", separator: true },
        { label: formatMessage({ id: "sidebarElectron.priorityThreads.markAllAsRead" }), disabled: !canMarkAllRead, onClick: onMarkAllRead },
        { label: formatMessage({ id: "sidebarElectron.priorityThreads.archivePriorityThreads" }), disabled: !canArchive, onClick: onArchive },
      ]} />}
    {options.priority && hasReadPriority && <Tip content={clear}>
      <SourceNavigationButton aria-label={clear} onClick={onRefresh}><EraserBadge size={16} aria-hidden="true" /></SourceNavigationButton>
    </Tip>}
  </div>;
}
