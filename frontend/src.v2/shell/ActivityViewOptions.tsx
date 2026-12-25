import { useRef, useState } from "react";
import { useI18n } from "../i18n";
import { ContextMenu } from "../components/ContextMenu";
import { RotateCounterclockwise, Sliders } from "../lib/codex-source-icons";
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

export function ActivityViewOptions({ options, onChange, onRefresh, canMarkAllRead, canArchive, onMarkAllRead, onArchive }: {
  options: ActivityViewOptionsState;
  onChange: (options: ActivityViewOptionsState) => void;
  onRefresh: () => void;
  canMarkAllRead: boolean;
  canArchive: boolean;
  onMarkAllRead: () => void;
  onArchive: () => void;
}) {
  const { t } = useI18n();
  const trigger = useRef<HTMLButtonElement>(null);
  const [position, setPosition] = useState<{ x: number; y: number } | null>(null);
  const label = t("活动视图选项");
  const customized = !options.priority || options.pinned || options.scheduled;
  // RSO8.ly/lx retain the menu for display changes. Only the scheduled
  // filter and the restore action also refresh the held activity snapshot.
  const toggle = (key: keyof ActivityViewOptionsState) => {
    onChange({ ...options, [key]: !options[key] });
    if (key === "scheduled") onRefresh();
  };
  return <>
    <button ref={trigger} type="button" className="btn-ghost mc-icon-button mc-sidebar-activity-options" aria-label={label} title={label}
      aria-haspopup="menu" aria-expanded={Boolean(position)} onClick={() => {
        if (position) { setPosition(null); return; }
        const bounds = trigger.current!.getBoundingClientRect();
        setPosition({ x: bounds.left, y: bounds.bottom + 4 });
      }}><Sliders size={16} aria-hidden="true" /></button>
    {position && <ContextMenu position={position} anchor={trigger.current!} align="start" ariaLabel={label}
      returnFocusTo={trigger.current!} onClose={() => setPosition(null)} items={[
        // Codex section label "显示" carries the restore-defaults icon when the choices are customised.
        { label: t("显示"), content: <span className="mc-activity-options-section"><span>{t("显示")}</span>
          {customized && <button type="button" role="menuitem" tabIndex={-1} className="btn-ghost mc-icon-button" aria-label={t("恢复默认设置")} title={t("恢复默认设置")}
            onClick={() => { onChange(DEFAULT_ACTIVITY_VIEW_OPTIONS); onRefresh(); }}><RotateCounterclockwise size={16} aria-hidden="true" /></button>}</span> },
        { label: t("优先事项部分"), checkType: "checkbox", closeOnSelect: false, checked: options.priority, onClick: () => toggle("priority") },
        { label: t("已置顶"), checkType: "checkbox", closeOnSelect: false, checked: options.pinned, onClick: () => toggle("pinned") },
        { label: t("定时任务"), checkType: "checkbox", closeOnSelect: false, checked: options.scheduled, onClick: () => toggle("scheduled") },
        { label: "", separator: true },
        { label: t("全部标为已读"), disabled: !canMarkAllRead, onClick: onMarkAllRead },
        { label: t("归档聊天"), disabled: !canArchive, onClick: onArchive },
      ]} />}
  </>;
}
