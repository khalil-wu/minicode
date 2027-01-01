import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { AlertTriangle, CalendarClock, ChevronDown, ChevronLeft, ChevronRight, Layers, List, MoreHorizontal, Sparkles, X } from "../lib/icons";
import { ScheduledTaskDetail } from "./ScheduledTaskDetail";
import { SourceNavigationAddProject as Plus, SourceNavigationButton } from "../components/SourceNavigationButton";
import { ActivityFilter, ArchiveBox, LoadingIndicator, Search, XmarkCircleFill } from "../lib/codex-source-icons";
import { RunTime, ScheduledRunSummary, useRunClock } from "./ScheduledRunSummary";
import { useI18n, type Translate } from "../i18n";
import { useAppStore } from "../stores";
import type { ScheduledTaskEntry, ScheduledTaskRunEntry } from "../stores/types";
import { apiBase, authHeaders, errorMessageFromResponseText, fetchWithTimeout } from "../protocol/api";
import { commandResultSucceeded, sendClientCommand, sendClientCommandAwaitResult } from "../protocol/ws-outbox";
import { setThreadReadState } from "../chat/thread-read-state";
import { setConversationArchived } from "../chat/archive-conversation";
import {
  closeAutomations, consumeAutomationDeepLinkIntent, markAllAutomationsRead, publishSchedulerChange, removeThreadAutomationEditor,
  saveThreadAutomationEditor, setAutomationRunRead, subscribeSchedulerChanges, useAutomationDeepLinkIntent, useAutomationInbox, useAutomationsPageState, useAutomationSettingsIntent, useThreadAutomationEditors,
  type ThreadAutomationEditor, type ThreadAutomationOwner,
} from "../lib/automations-navigation";
import { AUTOMATION_WEEKDAYS, formatScheduledTimestamp, readAutomationSchedule, readCustomSchedule } from "../lib/automation-schedule";
import { workspaceDisplayName } from "../lib/workspace-display";
import { ContextMenu } from "../components/ContextMenu";
import { useFocusTrap } from "../hooks/useFocusTrap";
import { useWorkbenchFocusGuard } from "../hooks/useWorkbenchFocusGuard";
import { ThreadAutomationPanel, type AutomationTemplateSeed } from "./ThreadAutomationPanel";
import { showConfirm } from "./DialogService";
import { pushToast } from "./ToastContainer";
import { copyText } from "../lib/clipboard";
import "./ScheduledTasksPage.css";

interface ScheduledTaskRow { task: ScheduledTaskEntry; owner: ThreadAutomationOwner }
interface PageEditor { editor: ThreadAutomationEditor; creating: boolean; editing?: boolean; template?: AutomationTemplateSeed | null }
const STATUS_OPTIONS = ["all", "active", "paused", "completed"] as const;
const SORT_OPTIONS = ["automatic", "next_run_asc", "updated_at_desc", "title_asc", "relevance"] as const;
type StatusFilter = typeof STATUS_OPTIONS[number];
type TaskSort = typeof SORT_OPTIONS[number];
type InstalledPluginSummary = {
  id?: string;
  name: string;
  displayName?: string;
  description?: string;
  shortDescription?: string;
  defaultPrompt?: string[];
  enabled: boolean;
};

type DirectoryView = "list" | "calendar" | "recurrence";
const WEEKDAY_CODES = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"] as const;
const RECURRENCE_GROUPS = ["daily", "weekdays", "weekly", "monthly", "other"] as const;
type RecurrenceGroup = typeof RECURRENCE_GROUPS[number];

const getRunDateBucket = (
  timestamp: string,
  locale: string,
  formatMessage: (descriptor: { id: string; defaultMessage?: string }, values?: Record<string, string | number>) => string,
): { key: string; label: string } => {
  const monthLabel = (parsed: Date) => {
    try {
      return parsed.toLocaleDateString(locale, locale === "en-US" ? { year: "numeric", month: "short" } : { year: "numeric", month: "long" });
    } catch {
      return `${parsed.getFullYear()}-${String(parsed.getMonth() + 1).padStart(2, "0")}`;
    }
  };
  const groupLabel = (group: "today" | "yesterday" | "lastWeek" | "other", month = "") =>
    formatMessage({
      id: "automations.runs.dateGroup",
      defaultMessage: "{group, select, today {Today} yesterday {Yesterday} lastWeek {Last 7 days} other {{month}}}",
    }, { group, month });
  const parsed = new Date(timestamp);
  if (Number.isNaN(parsed.getTime())) return { key: "other", label: groupLabel("other", "") };
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfTarget = new Date(parsed.getFullYear(), parsed.getMonth(), parsed.getDate()).getTime();
  const diffDays = Math.floor((startOfToday - startOfTarget) / 86_400_000);
  if (diffDays <= 0) return { key: "today", label: groupLabel("today") };
  if (diffDays === 1) return { key: "yesterday", label: groupLabel("yesterday") };
  if (diffDays < 7) return { key: "lastWeek", label: groupLabel("lastWeek") };
  const ymKey = `${parsed.getFullYear()}-${String(parsed.getMonth() + 1).padStart(2, "0")}`;
  return { key: `other-${ymKey}`, label: groupLabel("other", monthLabel(parsed)) };
};

/** Codex automations.runs.status: only the four semantic run states are shown. */
const runStatusValue = (run: ScheduledTaskRunEntry): "in_progress" | "failed" | "no_update" | "other" => {
  if (run.status === "pending" || run.status === "running") return "in_progress";
  if (run.status === "failed" || run.status === "cancelled") return "failed";
  if (run.status === "completed" && !run.result_summary) return "no_update";
  return "other";
};

const runStatusLabel = (
  run: ScheduledTaskRunEntry,
  formatMessage: (descriptor: { id: string; defaultMessage?: string }, values?: Record<string, string | number>) => string,
) => formatMessage({
  id: "automations.runs.status",
  defaultMessage: "{status, select, in_progress {Running now} failed {Run failed} no_update {No update from this run} other {Run completed}}",
}, { status: runStatusValue(run) });

const sameCalendarDay = (left: Date, right: Date) =>
  left.getFullYear() === right.getFullYear() && left.getMonth() === right.getMonth() && left.getDate() === right.getDate();

const taskOccursOnDay = (task: ScheduledTaskEntry, day: Date): boolean => {
  if (task.schedule_exhausted === true) return false;
  if (task.next_run_at) {
    const next = new Date(task.next_run_at);
    if (!Number.isNaN(next.getTime()) && sameCalendarDay(next, day)) return true;
  }
  if (!task.enabled) return false;
  const draft = readAutomationSchedule(task.schedule);
  if (draft.mode === "hourly" || draft.mode === "daily") return true;
  if (draft.mode === "weekdays") return day.getDay() >= 1 && day.getDay() <= 5;
  if (draft.mode === "weekly") return draft.weekdays.includes(WEEKDAY_CODES[day.getDay()] as typeof AUTOMATION_WEEKDAYS[number]);
  if (draft.mode === "custom") {
    const custom = readCustomSchedule(draft.customRrule);
    if (!custom) return false;
    if (custom.frequency === "daily" || custom.frequency === "hourly") return true;
    if (custom.frequency === "weekly") return custom.weekdays.includes(WEEKDAY_CODES[day.getDay()] as typeof AUTOMATION_WEEKDAYS[number]);
    if (custom.frequency === "monthly") return custom.monthDays.includes(day.getDate());
    if (custom.frequency === "yearly") return custom.month === day.getMonth() + 1 && custom.monthDays.includes(day.getDate());
  }
  return false;
};

const recurrenceGroupFor = (task: ScheduledTaskEntry): RecurrenceGroup => {
  const draft = readAutomationSchedule(task.schedule);
  if (draft.mode === "daily") return "daily";
  if (draft.mode === "weekdays") return "weekdays";
  if (draft.mode === "weekly") return "weekly";
  if (draft.mode === "custom") {
    const custom = readCustomSchedule(draft.customRrule);
    if (custom?.frequency === "daily") return "daily";
    if (custom?.frequency === "weekly") return "weekly";
    if (custom?.frequency === "monthly" || custom?.frequency === "yearly") return "monthly";
  }
  return "other";
};

function ScheduledLandingCalendarIcon() {
  const maskId = `scheduled-landing-calendar-cutout-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width={48}
      height={48}
      viewBox="0 0 48 48"
      fill="currentColor"
      focusable="false"
      aria-hidden="true"
      className="scheduled-tasks-calendar-icon"
    >
      <mask id={maskId} maskUnits="userSpaceOnUse" x={0} y={0} width={48} height={48}>
        <rect width={48} height={48} fill="white" />
        <rect x={8.61035} y={16.5} width={30.81} height={9} fill="black" />
      </mask>
      <path
        d="M32.002 4.42383C32.8711 4.42462 33.5781 5.13064 33.5781 6V7.4209H34.9814C39.1646 7.4214 42.5547 10.8138 42.5547 14.9971V34.998C42.5534 39.1802 39.1638 42.5708 34.9814 42.5713H13.0205C8.83776 42.5713 5.44565 39.1805 5.44434 34.998V14.9971C5.44434 10.8135 8.83695 7.4209 13.0205 7.4209H14.4238V6C14.4238 5.13015 15.1302 4.42383 16 4.42383C16.8698 4.42383 17.5762 5.13015 17.5762 6V7.4209H30.4258V6C30.4258 5.13015 31.1321 4.42383 32.002 4.42383ZM8.59668 22.5645V34.998C8.598 37.4408 10.5775 39.4219 13.0205 39.4219H34.9814C37.4241 39.4214 39.404 37.4405 39.4053 34.998V22.5645H8.59668ZM13.0205 10.5732C10.5767 10.5732 8.59668 12.5532 8.59668 14.9971V19.4121H39.4053V14.9971C39.4053 12.5535 37.4249 10.5737 34.9814 10.5732H33.5781V12.9932C33.5781 13.8625 32.8711 14.5685 32.002 14.5693C31.1321 14.5693 30.4258 13.863 30.4258 12.9932V10.5732H17.5762V12.9932C17.5762 13.863 16.8698 14.5693 16 14.5693C15.1302 14.5693 14.4238 13.863 14.4238 12.9932V10.5732H13.0205Z"
        fillRule="evenodd"
        clipRule="evenodd"
        mask={`url(#${maskId})`}
      />
      <path
        d="M30.8115 19.1958C31.5439 19.7112 31.7198 20.7228 31.2044 21.4552L23.5018 32.401C23.2185 32.8035 22.7678 33.0556 22.2766 33.0863C21.7854 33.1169 21.3068 32.9228 20.9757 32.5586L16.9217 28.0992C16.3193 27.4365 16.3681 26.4109 17.0308 25.8085C17.6935 25.2061 18.7191 25.2549 19.3215 25.9176L22.0142 28.8795L28.5521 19.5887C29.0675 18.8563 30.0791 18.6804 30.8115 19.1958Z"
        fillRule="evenodd"
        clipRule="evenodd"
      />
    </svg>
  );
}

const buildEmptySuggestions = (tr: Translate): Array<AutomationTemplateSeed & { id: string; emoji: string; summary: string }> => [
  {
    id: "sleep",
    emoji: "😴",
    name: tr("scheduled.landing.example.sleep.title"),
    summary: tr("scheduled.landing.example.sleep.description"),
    prompt: tr("scheduled.landing.example.sleep.prompt"),
    schedule: "0 9 * * *",
  },
  {
    id: "meal",
    emoji: "🥗",
    name: tr("scheduled.landing.example.meal.title"),
    summary: tr("scheduled.landing.example.meal.description"),
    prompt: tr("scheduled.landing.example.meal.prompt"),
    schedule: "0 9 * * 1",
  },
  {
    id: "finance",
    emoji: "💰",
    name: tr("scheduled.landing.example.finance.title"),
    summary: tr("scheduled.landing.example.finance.description"),
    prompt: tr("scheduled.landing.example.finance.prompt"),
    schedule: "0 9 * * 1",
  },
  {
    id: "email",
    emoji: "✉️",
    name: tr("scheduled.landing.example.email.title"),
    summary: tr("scheduled.landing.example.email.description"),
    prompt: tr("scheduled.landing.example.email.prompt"),
    schedule: "0 9 * * *",
  },
  {
    id: "flights",
    emoji: "🛩",
    name: tr("scheduled.landing.example.flights.title"),
    summary: tr("scheduled.landing.example.flights.description"),
    prompt: tr("scheduled.landing.example.flights.prompt"),
    schedule: "0 9 * * *",
  },
];

const SKELETON_ROW_WIDTHS = ["56%", "42%", "64%", "36%"] as const;

const findSourcePlugin = (
  task: ScheduledTaskEntry,
  plugins: InstalledPluginSummary[],
  disabledOnly = false,
): InstalledPluginSummary | null => {
  const haystack = `${task.name || ""}\n${task.prompt || ""}`.toLocaleLowerCase();
  if (!haystack.trim()) return null;
  for (const plugin of plugins) {
    if (disabledOnly && plugin.enabled) continue;
    const id = (plugin.id || plugin.name).toLocaleLowerCase();
    const name = plugin.name.toLocaleLowerCase();
    if (
      (id && (haystack.includes(`plugin://${id}`) || haystack.includes(`$${id}`)))
      || (name && (haystack.includes(`plugin://${name}`) || haystack.includes(`$${name}`)))
    ) {
      return plugin;
    }
  }
  return null;
};

const isImeComposing = (event: KeyboardEvent<HTMLElement>): boolean =>
  Boolean(event.nativeEvent?.isComposing)
  || Boolean((event as unknown as { isComposing?: boolean }).isComposing)
  || event.keyCode === 229
  || event.nativeEvent?.keyCode === 229
  || event.key === "Process";
const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);
function scheduledTaskStatus(task: ScheduledTaskEntry): Exclude<StatusFilter, "all"> {
  if (task.schedule_exhausted === true) return "completed";
  if (!task.enabled) return "paused";
  if (task.schedule_exhausted === undefined && Boolean(task.last_run_at) && !task.next_run_at) return "completed";
  return "active";
}

// Desktop 49173, INTo.d and 157364.tu. A local search preserves the scheduler's
// order unless an explicit chronological or alphabetical sort is selected.
const normalizeTaskSearch = (value: string) =>
  value.toLocaleLowerCase().normalize().replaceAll("\u03C2", "\u03C3").replace(/\s+/g, " ").trim();

function taskTimestamp(value?: string | null, fallback = 0) {
  const time = value ? Date.parse(value) : NaN;
  return Number.isFinite(time) ? time : fallback;
}

function nextRunTime(task: ScheduledTaskEntry) {
  return scheduledTaskStatus(task) === "active" ? taskTimestamp(task.next_run_at, Infinity) : Infinity;
}

function orderTaskRows(rows: ScheduledTaskRow[], sort: TaskSort, searching: boolean) {
  if (sort === "next_run_asc") {
    return rows.sort(({ task: a }, { task: b }) => nextRunTime(a) - nextRunTime(b) || a.name.localeCompare(b.name));
  }
  if (sort === "title_asc") return rows.sort(({ task: a }, { task: b }) => a.name.localeCompare(b.name));
  if (sort === "updated_at_desc") {
    const updated = (task: ScheduledTaskEntry) => taskTimestamp(task.updated_at, taskTimestamp(task.created_at));
    return rows.sort(({ task: a }, { task: b }) => updated(b) - updated(a));
  }
  if (searching) return rows;
  return rows.sort(({ task: a }, { task: b }) =>
    Number(scheduledTaskStatus(b) === "active") - Number(scheduledTaskStatus(a) === "active")
    || taskTimestamp(b.created_at) - taskTimestamp(a.created_at));
}
const taskOwner = (task: ScheduledTaskEntry): ThreadAutomationOwner => ({ id: task.conversation_id ?? "", title: task.name,
  workspaceRoot: task.workspace_root!, permissionMode: task.permission_mode as ThreadAutomationOwner["permissionMode"], schedulerScope: "global" });

function scheduleLabel(tr: Translate, value: string) {
  const draft = readAutomationSchedule(value);
  if (draft.mode === "hourly") return tr("每 {minutes} 分钟", { minutes: draft.intervalMinutes });
  if (draft.mode === "daily") return `${tr("每天")} ${draft.time}`;
  if (draft.mode === "weekdays") return `${tr("工作日")} ${draft.time}`;
  if (draft.mode === "weekly") return `${tr("每周")} ${draft.time}`;
  const custom = readCustomSchedule(draft.customRrule);
  if (custom?.frequency === "weekly") return tr("每 {weeks} 周", { weeks: custom.interval });
  return tr("自定义计划");
}

export function ScheduledTasksPage({ active = true, onDetailWidth }: { active?: boolean; onDetailWidth?: (width: number) => void }) {
  const { t: tr, locale, formatMessage } = useI18n();
  const isEn = locale === "en-US";
  const { sidebarOpen, navigationId } = useAutomationsPageState();
  const settingsIntent = useAutomationSettingsIntent();
  const deepLinkIntent = useAutomationDeepLinkIntent();
  const conversations = useAppStore(state => state.conversations);
  const recentWorkspaces = useAppStore(state => state.recentWorkspaces);
  const conversationId = useAppStore(state => state.conversationId);
  const workingDirectory = useAppStore(state => state.workingDirectory);
  const permissionMode = useAppStore(state => state.permissionMode);
  const isConnected = useAppStore(state => state.isConnected);
  const threadEditors = useThreadAutomationEditors();
  const currentOwner = useMemo<ThreadAutomationOwner | null>(() => {
    const conversation = conversations.find(item => item.id === conversationId);
    if (conversation && !conversation.archived && conversation.environment !== "remote" && conversation.environment !== "ssh") {
      const root = conversation.executionCwd || conversation.worktreePath || conversation.workspaceRoot || workingDirectory;
      if (root) {
        return { id: conversation.id, title: conversation.title, permissionMode, workspaceRoot: root };
      }
    }
    const isRemoteActive = Boolean(conversation && (conversation.environment === "remote" || conversation.environment === "ssh"));
    const fallbackWorkspace = !isRemoteActive && workingDirectory
      ? workingDirectory
      : (recentWorkspaces[0]?.path ?? "");
    return {
      id: "",
      title: "",
      permissionMode,
      workspaceRoot: fallbackWorkspace,
      schedulerScope: "global",
    };
  }, [conversations, recentWorkspaces, conversationId, workingDirectory, permissionMode]);
  const [rows, setRows] = useState<ScheduledTaskRow[]>([]);
  const [runs, setRuns] = useState<ScheduledTaskRunEntry[]>([]);
  const [query, setQuery] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  const [filter, setFilter] = useState<StatusFilter>("all");
  const [sort, setSort] = useState<TaskSort>("automatic");
  const [filterMenu, setFilterMenu] = useState<{ anchor: HTMLButtonElement; gesture: "pointer" | "keyboard" } | null>(null);
  const changeQuery = (value: string) => {
    setQuery(value);
    if (!value.trim() && sort === "relevance") setSort("automatic");
  };
  useEffect(() => {
    if (!active || !sidebarOpen) setFilterMenu(null);
  }, [active, sidebarOpen]);
  const [view, setView] = useState<DirectoryView>("list");
  const [newMenuAnchor, setNewMenuAnchor] = useState<HTMLButtonElement | null>(null);
  const [calendarWeekOffset, setCalendarWeekOffset] = useState(0);
  const [taskMenu, setTaskMenu] = useState<{ row: ScheduledTaskRow; anchor: HTMLButtonElement; detail?: boolean } | null>(null);
  const [pendingTaskId, setPendingTaskId] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [listError, setListError] = useState("");
  const [reload, setReload] = useState(0);
  const [editors, setEditors] = useState<PageEditor[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const setEditing = (id: string, editing: boolean) => {
    setEditors(previous => previous.map(entry => entry.editor.task?.id === id ? { ...entry, editing } : entry));
  };
  const directory = useRef<HTMLDivElement>(null);
  const closeDetail = () => {
    const selected = directory.current?.querySelector<HTMLElement>('.scheduled-task-select[aria-current="true"]');
    setSelectedId(null);
    setTaskMenu(null);
    window.requestAnimationFrame(() => {
      selected?.focus({ preventScroll: true });
    });
  };
  const [createId, setCreateId] = useState<string | null>(null);
  const [installedPlugins, setInstalledPlugins] = useState<InstalledPluginSummary[]>([]);
  const [enablingPluginId, setEnablingPluginId] = useState("");
  // Legacy renderer-only inbox state is superseded by the persisted run chat
  // archive/read state supplied by the scheduler snapshot.
  useEffect(() => {
    try { window.localStorage.removeItem("minicode.automation.runInboxState"); } catch { /* ignore */ }
  }, []);

  useEffect(() => {
    if (!active || !isConnected || typeof fetch !== "function") return;
    let cancelled = false;
    const qs = new URLSearchParams({ workspace_root: workingDirectory });
    void fetchWithTimeout(`${apiBase()}/api/plugins?${qs}`, { cache: "no-store", headers: authHeaders() })
      .then(async (response) => {
        if (!response.ok || cancelled) return;
        const payload = await response.json() as { plugins?: InstalledPluginSummary[] };
        if (!cancelled && Array.isArray(payload.plugins)) setInstalledPlugins(payload.plugins);
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [active, isConnected, workingDirectory, reload]);

  // The local aggregate is independent of the loaded chat history. Its ACK
  // never replaces the current workspace's scoped task inventory or draft.
  useEffect(() => {
    if (!active || !isConnected) { setLoading(false); return; }
    let cancelled = false;
    setLoading(true); setLoaded(false); setListError("");
    void sendClientCommandAwaitResult({ type: "scheduler.list", scheduler_scope: "global" }, "scheduler.list").then(result => {
      if (cancelled) return;
      if (!commandResultSucceeded(result)) throw new Error(result.message || tr("无法读取定时任务。"));
      const data = result.data as unknown as { tasks: ScheduledTaskEntry[]; runs: ScheduledTaskRunEntry[] };
      setRows(data.tasks.map(task => ({ task, owner: taskOwner(task) }))); setRuns(data.runs); setLoaded(true);
    }).catch(error => { if (!cancelled) setListError(errorMessage(error)); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [active, isConnected, reload, tr]);

  const activeRef = useRef(active);
  activeRef.current = active;
  const connectedRef = useRef(isConnected);
  connectedRef.current = isConnected;
  useEffect(() => subscribeSchedulerChanges(() => {
    if (activeRef.current && connectedRef.current) setReload(version => version + 1);
  }), []);

  useEffect(() => {
    setRows(previous => previous.map(row => {
      const task = threadEditors.find(editor => editor.task?.id === row.task.id)?.task;
      return task ? { ...row, task } : row;
    }));
  }, [threadEditors]);

  const acknowledgeTask = (task: ScheduledTaskEntry, owner: ThreadAutomationOwner) => {
    const mountedEditor = threadEditors.find(editor => editor.task?.id === task.id);
    if (mountedEditor && mountedEditor.task !== task) saveThreadAutomationEditor(mountedEditor.id, task);
    setRows(previous => {
      const next = { task, owner };
      return previous.some(row => row.task.id === task.id) ? previous.map(row => row.task.id === task.id ? next : row) : [...previous, next];
    });
    setEditors(previous => previous.map(entry => entry.editor.task?.id === task.id ? { ...entry, editor: { ...entry.editor, task, owner } } : entry));
  };
  const forgetTask = (task: ScheduledTaskEntry) => {
    const mountedEditor = threadEditors.find(editor => editor.task?.id === task.id);
    if (mountedEditor) removeThreadAutomationEditor(mountedEditor.id);
    setRows(previous => previous.filter(row => row.task.id !== task.id));
    setEditors(previous => previous.filter(entry => entry.editor.task?.id !== task.id));
    setSelectedId(current => current === task.id ? null : current);
  };
  const openTask = (row: ScheduledTaskRow) => {
    setSelectedId(row.task.id);
    setEditors(previous => previous.some(entry => entry.editor.task?.id === row.task.id) ? previous : [...previous,
      { creating: false, editor: { id: threadEditors.find(editor => editor.task?.id === row.task.id)?.id ?? `scheduled:${row.task.id}`,
        owner: row.owner, task: row.task, open: true } }]);
  };
  useEffect(() => {
    setCreateId(null);
    if (!settingsIntent) { setSelectedId(null); return; }
    const row = { owner: taskOwner(settingsIntent.task), task: settingsIntent.task };
    acknowledgeTask(row.task, row.owner); openTask(row); setEditing(row.task.id, true);
  }, [settingsIntent, navigationId]);
  useEffect(() => {
    if (!active || !deepLinkIntent || "create" in deepLinkIntent || !loaded) return;
    const targetId = deepLinkIntent.automationId.trim();
    const targetSource = deepLinkIntent.source?.trim().toLowerCase() || "";
    const matchesSource = (row: ScheduledTaskRow): boolean => {
      if (!targetSource) return true;
      if (targetSource === "thread" || targetSource === "conversation") return Boolean(row.task.conversation_id);
      if (targetSource === "global" || targetSource === "local") return !row.task.conversation_id || row.owner.schedulerScope === "global";
      return row.task.workspace_root?.toLowerCase().includes(targetSource)
        || row.task.conversation_id?.toLowerCase() === targetSource;
    };
    const matched = rows.find(row => (row.task.id === targetId || row.task.name === targetId) && matchesSource(row))
      ?? rows.find(row => row.task.id === targetId || row.task.name === targetId);
    if (matched && consumeAutomationDeepLinkIntent(deepLinkIntent)) {
      openTask(matched);
      if (deepLinkIntent.edit) setEditing(matched.task.id, true);
    }
  }, [active, deepLinkIntent, loaded, rows]);
  const createTask = useCallback((template?: AutomationTemplateSeed) => {
    if (!currentOwner) return;
    const owner = currentOwner;
    const suffix = template ? `:tpl:${template.name}` : "";
    const id = `scheduled-draft:${JSON.stringify([owner.id, owner.workspaceRoot])}${suffix}`;
    setEditors(previous => previous.some(entry => entry.editor.id === id) ? previous : [...previous,
      { creating: true, template: template ?? null, editor: { id, owner: { ...owner }, open: true } }]);
    setCreateId(id);
  }, [currentOwner]);
  useEffect(() => {
    if (!active || !isConnected || !currentOwner || !deepLinkIntent || !("create" in deepLinkIntent)) return;
    if (consumeAutomationDeepLinkIntent(deepLinkIntent)) createTask();
  }, [active, isConnected, currentOwner, deepLinkIntent, createTask]);
  const createWithMiniCode = () => {
    const state = useAppStore.getState();
    const root = currentOwner?.workspaceRoot || workingDirectory || "";
    const prompt = formatMessage({
      id: "inbox.automations.createWithChatGPT.prompt",
      defaultMessage: "Let's set up a scheduled task together. First, explain how scheduled tasks work in ChatGPT. Then interview me to figure out what I need scheduled and when it should run.",
    });
    closeAutomations();
    state.startConversationDraft({
      forceNew: true,
      workspaceRoot: root || undefined,
      bindWorkspace: Boolean(root),
      appMode: state.appMode,
    });
    state.setDraft(prompt);
    const chat = state.panelSlots.find((slot) => slot.kind === "chat");
    if (chat) {
      const maximized = state.panelSlots.find((slot) => slot.maximized && slot.id !== chat.id);
      if (maximized) state.togglePanelMaximized(maximized.id);
      state.focusPanel(chat.id);
    }
    window.requestAnimationFrame(() => window.dispatchEvent(new Event("composer:focus")));
  };
  const enableSourcePlugin = async (plugin: InstalledPluginSummary, workspaceRoot: string) => {
    const pluginKey = plugin.id || plugin.name;
    setEnablingPluginId(pluginKey);
    try {
      const response = await fetchWithTimeout(`${apiBase()}/api/plugins/${encodeURIComponent(pluginKey)}/state`, {
        method: "PUT",
        headers: authHeaders({ "content-type": "application/json" }),
        body: JSON.stringify({ enabled: true, workspace_root: workspaceRoot || workingDirectory }),
      });
      if (!response.ok) {
        throw new Error(errorMessageFromResponseText(await response.text(), isEn ? "Failed to enable plugin" : "启用插件失败"));
      }
      sendClientCommand({ type: "skills.list" }, { silent: true });
      sendClientCommand({ type: "mcp.list" }, { silent: true });
      setInstalledPlugins((prev) => prev.map((item) => ((item.id || item.name) === pluginKey ? { ...item, enabled: true } : item)));
      pushToast(isEn ? `Enabled plugin: ${plugin.displayName || plugin.name}` : `已启用插件：${plugin.displayName || plugin.name}`, "success");
    } catch (error) {
      pushToast(errorMessage(error), "error");
    } finally {
      setEnablingPluginId("");
    }
  };
  const emptySuggestions = useMemo(() => buildEmptySuggestions(tr), [tr]);
  const showHomepageSuggestions = useAppStore((state) => state.workbenchPreferences.showHomepageSuggestions);
  const pluginTemplates = useMemo<Array<AutomationTemplateSeed & { id: string; pluginName: string }>>(() => (
    installedPlugins
      .filter((plugin) => plugin.enabled && (plugin.defaultPrompt?.some((p) => p.trim()) || plugin.description || plugin.shortDescription))
      .slice(0, 4)
      .map((plugin) => {
        const pluginKey = plugin.id || plugin.name;
        const displayName = plugin.displayName || plugin.name;
        const basePrompt = plugin.defaultPrompt?.map((item) => item.trim()).find(Boolean)
          || plugin.shortDescription
          || plugin.description
          || "";
        return {
          id: pluginKey,
          pluginName: displayName,
          pluginId: pluginKey,
          name: isEn ? `${displayName} automation` : `${displayName} 自动化`,
          prompt: `plugin://${pluginKey}\n${basePrompt}`,
          schedule: "0 9 * * 1-5",
        };
      })
  ), [installedPlugins, isEn]);
  const runTaskAction = async (row: ScheduledTaskRow, action: "scheduler.run_now" | "scheduler.toggle" | "scheduler.remove") => {
    if (action === "scheduler.remove" && !await showConfirm({ title: tr("删除 {name}？", { name: row.task.name }),
      message: tr("这将永久删除定时任务并停止后续运行。"), confirmLabel: tr("删除定时任务"), danger: true })) return;
    setPendingTaskId(row.task.id);
    try {
      const target = { task_id: row.task.id, task_workspace_root: row.task.workspace_root,
        ...(row.owner.schedulerScope === "global" ? { scheduler_scope: "global" as const } : { owner_conversation_id: row.owner.id, workspace_root: row.owner.workspaceRoot }) };
      const command = action === "scheduler.toggle" ? { type: action, ...target, enabled: !row.task.enabled } : { type: action, ...target };
      const result = await sendClientCommandAwaitResult(command, action);
      if (!commandResultSucceeded(result)) throw new Error(result.message || tr("定时任务操作未完成。"));
      if (action === "scheduler.remove") forgetTask(row.task);
      else if (action === "scheduler.toggle") acknowledgeTask((result.data as unknown as { task: ScheduledTaskEntry }).task, row.owner);
      setReload(version => version + 1);
    } catch (error) { pushToast(errorMessage(error), "error"); }
    finally { setPendingTaskId(null); }
  };
  const filterLabel = formatMessage({ id: "automations.scheduled.table.filters", defaultMessage: "Filter and sort tasks" });
  const search = normalizeTaskSearch(query);
  const visibleRows = useMemo(() => {
    const matching = rows.filter(({ task, owner }) => {
      if (filter !== "all" && scheduledTaskStatus(task) !== filter) return false;
      if (!search) return true;
      const fields = [task.name, task.prompt, findSourcePlugin(task, installedPlugins)?.displayName,
        workspaceDisplayName(owner.workspaceRoot), scheduleLabel(tr, task.schedule)];
      return normalizeTaskSearch(fields.join(" ")).includes(search);
    });
    return orderTaskRows(matching, sort, Boolean(search));
  }, [rows, filter, search, installedPlugins, tr, sort]);
  const canCreate = Boolean(isConnected && currentOwner);
  // Desktop 49173, 157364.tu and PlmV.Q. Only an unfiltered, loaded empty
  // inventory gets the landing page. A search miss keeps the table headers.
  const emptyResult = !loading && !listError && isConnected && loaded && visibleRows.length === 0;
  const isTrulyEmpty = emptyResult && !search && filter === "all";
  const now = new Date();
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  const nextRunLabel = (task: ScheduledTaskEntry) => {
    const status = scheduledTaskStatus(task);
    if (status !== "active") return formatMessage({ id: "automations.scheduled.table.inactive" }, { status });
    const time = nextRunTime(task);
    if (!Number.isFinite(time)) return "—";
    const date = new Date(time);
    if (sameCalendarDay(date, now)) return formatMessage({ id: "automations.scheduled.table.today" }, { time });
    if (sameCalendarDay(date, tomorrow)) return formatMessage({ id: "automations.scheduled.table.tomorrow" }, { time });
    return date.toLocaleString(locale, {
      month: "short", day: "numeric", year: date.getFullYear() === now.getFullYear() ? undefined : "numeric",
      hour: "numeric", minute: "2-digit",
    });
  };
  const renderTaskTable = (entries: ScheduledTaskRow[]) => (
    <div className="scheduled-task-list" role="table" aria-label={formatMessage({ id: "automations.scheduled.table.label" })}>
      <div role="row" className="scheduled-table-header">
        <div role="columnheader"><span>{formatMessage({ id: "automations.scheduled.table.tasks" })}</span></div>
        <div role="columnheader">{formatMessage({ id: "automations.scheduled.table.nextRun" })}</div>
        <div role="columnheader">{formatMessage({ id: "automations.scheduled.table.schedule" })}</div>
      </div>
      <div role="rowgroup" aria-label={formatMessage({ id: "scheduled.directory.section.me", defaultMessage: "Created by me" })}>
        {entries.map(row => <div className="scheduled-task-row" role="row" key={row.task.id} data-selected={selectedId === row.task.id}>
          <div role="cell" className="scheduled-task-title">
            <span className="scheduled-task-name">{row.task.name}</span>
            <button type="button" className="scheduled-task-select" data-sidebar-cycle-item="" aria-label={row.task.name}
              aria-current={selectedId === row.task.id || undefined} onClick={() => openTask(row)} />
            <button type="button" className="mc-icon-button scheduled-task-actions" aria-label={tr("已安排任务操作")}
              title={tr("已安排任务操作")} aria-haspopup="menu" aria-expanded={!taskMenu?.detail && taskMenu?.row.task.id === row.task.id}
              disabled={Boolean(pendingTaskId)} onClick={event => setTaskMenu({ row, anchor: event.currentTarget })}>
              <MoreHorizontal size={16} />
            </button>
          </div>
          <div className="scheduled-task-summary">
            <div role="cell">{nextRunLabel(row.task)}</div>
            <div role="cell">{scheduleLabel(tr, row.task.schedule)}</div>
          </div>
        </div>)}
      </div>
    </div>
  );
  const calendarDays = Array.from({ length: 7 }, (_, index) => {
    const now = new Date();
    return new Date(now.getFullYear(), now.getMonth(), now.getDate() - now.getDay() + calendarWeekOffset * 7 + index);
  });
  const recurrenceGroups = RECURRENCE_GROUPS.map(group => ({ group, rows: visibleRows.filter(row => recurrenceGroupFor(row.task) === group) })).filter(entry => entry.rows.length > 0);
  const calendarWeekday = new Intl.DateTimeFormat(locale, { weekday: "short" });
  const calendarDate = new Intl.DateTimeFormat(locale, { month: "short", day: "numeric" });
  const taskTimeLabel = (task: ScheduledTaskEntry) => {
    if (task.next_run_at) {
      const next = new Date(task.next_run_at);
      if (!Number.isNaN(next.getTime())) {
        try {
          return new Intl.DateTimeFormat(locale, { timeZone: task.timezone || undefined, hour: "2-digit", minute: "2-digit", hour12: false }).format(next);
        } catch { /* fall through to the schedule time */ }
      }
    }
    const draft = readAutomationSchedule(task.schedule);
    return draft.mode === "hourly" ? scheduleLabel(tr, task.schedule) : draft.time || scheduleLabel(tr, task.schedule);
  };
  const viewLabels = {
    list: formatMessage({ id: "scheduled.directory.listView", defaultMessage: "List view" }),
    calendar: formatMessage({ id: "scheduled.directory.calendarView", defaultMessage: "Calendar view" }),
    recurrence: formatMessage({ id: "scheduled.directory.recurrenceView", defaultMessage: "Group by recurrence" }),
  };
  const newLabel = formatMessage({ id: "scheduled.directory.new", defaultMessage: "New" });
  const showTable = visibleRows.length > 0 || (emptyResult && !isTrulyEmpty);

  return <div className="scheduled-workspace">
    <div ref={directory} className="scheduled-tasks-page" data-layout="single-surface" data-has-selection={selectedId ? "true" : undefined} data-empty={isTrulyEmpty ? "true" : undefined}>
    <nav className="scheduled-tasks-sidebar" data-sidebar-navigation-root="automations" data-layout="single-surface" data-empty={isTrulyEmpty ? "true" : undefined} data-has-selection={selectedId ? "true" : undefined} aria-label={tr("已安排任务文件夹")} hidden={!sidebarOpen}>
      <div className="scheduled-toolbar-row">
        <div className="scheduled-sidebar-heading">
          <h1>{formatMessage({ id: "automations.scheduled.page.title", defaultMessage: "Scheduled" })}</h1>
        </div>
        <div className="scheduled-heading-actions">
          <SourceNavigationButton
            className="scheduled-filter-trigger"
            aria-label={filterLabel}
            aria-haspopup="menu"
            aria-expanded={Boolean(filterMenu)}
            onClick={event => setFilterMenu(filterMenu ? null : {
              anchor: event.currentTarget, gesture: event.detail === 0 ? "keyboard" : "pointer",
            })}
            onKeyDown={event => {
              if (isImeComposing(event) || (event.key !== "ArrowDown" && event.key !== "ArrowUp")) return;
              event.preventDefault();
              setFilterMenu({ anchor: event.currentTarget, gesture: "keyboard" });
            }}
          >
            <ActivityFilter size={16} aria-hidden="true" />
          </SourceNavigationButton>
          {filterMenu && <ContextMenu
            anchor={filterMenu.anchor}
            align="end"
            position={{ x: filterMenu.anchor.getBoundingClientRect().right, y: filterMenu.anchor.getBoundingClientRect().bottom }}
            className="scheduled-filter-menu"
            ariaLabel={filterLabel}
            compactDropdown={filterMenu.gesture}
            menuFlyouts
            focusFirst={filterMenu.gesture === "keyboard"}
            escapeBehavior="back"
            onClose={() => setFilterMenu(null)}
            items={[
              { sectionHeader: true, label: formatMessage({ id: "automations.scheduled.table.filterBy", defaultMessage: "Filter by" }) },
              {
                label: formatMessage({ id: "automations.scheduled.table.status", defaultMessage: "Status" }),
                submenu: STATUS_OPTIONS.map(value => ({
                  id: value,
                  label: formatMessage({ id: "automations.scheduled.table.statusOption" }, { status: value === "completed" ? "finished" : value }),
                  checked: value === filter, checkType: "radio" as const, onClick: () => setFilter(value),
                })),
              },
              { separator: true, label: "" },
              {
                label: formatMessage({ id: "automations.scheduled.table.sort", defaultMessage: "Sort by" }),
                submenu: SORT_OPTIONS.filter(value => value !== "relevance" || search).map(value => ({
                  id: value,
                  label: formatMessage({ id: "automations.scheduled.table.sortOption" }, { sort: value }),
                  checked: value === sort, checkType: "radio" as const, onClick: () => setSort(value),
                })),
              },
            ]}
          />}
          <div className="scheduled-task-search">
            <Search size={16} aria-hidden="true" />
            <input
              id="scheduled-table-search"
              ref={searchRef}
              type="text"
              role="searchbox"
              autoComplete="off"
              maxLength={256}
              value={query}
              aria-label={formatMessage({ id: "automations.scheduled.table.searchLabel", defaultMessage: "Search scheduled tasks" })}
              placeholder={formatMessage({ id: "automations.scheduled.table.searchPlaceholder", defaultMessage: "Search" })}
              onChange={event => changeQuery(event.target.value)}
              onKeyDown={event => {
                if (event.key !== "Escape") return;
                event.stopPropagation();
                if (isImeComposing(event)) return;
                event.preventDefault();
                if (query) changeQuery("");
                else searchRef.current?.blur();
              }}
            />
            {query.length > 0 && <button
              type="button"
              className="scheduled-task-search-clear"
              aria-label={formatMessage({ id: "skills.pageSearchInput.clear", defaultMessage: "Clear search" })}
              onClick={() => { searchRef.current?.focus(); changeQuery(""); }}
            >
              <XmarkCircleFill size={16} aria-hidden="true" />
            </button>}
          </div>
          {/* 49173, 157364.tj -> reset opens creation directly. The
              directory views use the two actions from 918332.th. */}
          {view === "list" ? <button
            type="button"
            className="scheduled-sidebar-create"
            disabled={!canCreate}
            aria-haspopup="dialog"
            onClick={() => createTask()}
          >
            <Plus size={16} aria-hidden="true" />
            <span>{formatMessage({ id: "automations.scheduled.table.add", defaultMessage: "Add" })}</span>
          </button> : <button
            type="button"
            className="scheduled-sidebar-create"
            title={canCreate ? newLabel : tr("请先打开项目任务。")}
            aria-label={newLabel}
            aria-haspopup="menu"
            aria-expanded={Boolean(newMenuAnchor)}
            onClick={event => { const anchor = event.currentTarget; setNewMenuAnchor(current => current ? null : anchor); }}
          >
            <span>{newLabel}</span><ChevronDown size={16} aria-hidden="true" />
          </button>}
        </div>
      </div>
      <div className="scheduled-directory-toolbar">
        <p className="scheduled-directory-subtitle">{formatMessage({ id: "scheduled.directory.subtitle", defaultMessage: "Manage chats that run on a schedule" })}</p>
        <div className="scheduled-view-switch" role="group" aria-label={formatMessage({ id: "scheduled.directory.tabs", defaultMessage: "Scheduled chats" })}>
          {(["list", "calendar", "recurrence"] as DirectoryView[]).map(mode => (
            <button
              key={mode}
              type="button"
              className="mc-icon-button"
              aria-label={viewLabels[mode]}
              title={viewLabels[mode]}
              aria-pressed={view === mode}
              data-active={view === mode}
              onClick={() => setView(mode)}
            >
              {mode === "list" ? <List size={16} aria-hidden="true" /> : mode === "calendar" ? <CalendarClock size={16} aria-hidden="true" /> : <Layers size={16} aria-hidden="true" />}
            </button>
          ))}
        </div>
      </div>
      {view === "calendar" && visibleRows.length > 0 ? (
        <div className="scheduled-calendar" data-testid="scheduled-calendar-view">
          <div className="scheduled-calendar-header">
            <span className="scheduled-calendar-title">{formatMessage({ id: "scheduled.directory.calendar", defaultMessage: "Calendar" })}</span>
            <div className="scheduled-calendar-nav">
              <button
                type="button"
                className="mc-icon-button"
                aria-label={formatMessage({ id: "scheduled.directory.previousWeek", defaultMessage: "Previous week" })}
                title={formatMessage({ id: "scheduled.directory.previousWeek", defaultMessage: "Previous week" })}
                onClick={() => setCalendarWeekOffset(offset => offset - 1)}
              >
                <ChevronLeft size={16} aria-hidden="true" />
              </button>
              <button type="button" className="scheduled-calendar-today" onClick={() => setCalendarWeekOffset(0)}>
                {formatMessage({ id: "scheduled.directory.today", defaultMessage: "Today" })}
              </button>
              <button
                type="button"
                className="mc-icon-button"
                aria-label={formatMessage({ id: "scheduled.directory.nextWeek", defaultMessage: "Next week" })}
                title={formatMessage({ id: "scheduled.directory.nextWeek", defaultMessage: "Next week" })}
                onClick={() => setCalendarWeekOffset(offset => offset + 1)}
              >
                <ChevronRight size={16} aria-hidden="true" />
              </button>
            </div>
          </div>
          <div className="scheduled-calendar-grid" role="grid" aria-label={viewLabels.calendar}>
            {calendarDays.map(day => {
              const dayRows = visibleRows.filter(row => taskOccursOnDay(row.task, day));
              return (
                <div
                  key={day.toISOString().slice(0, 10)}
                  role="gridcell"
                  className="scheduled-calendar-day"
                  data-today={sameCalendarDay(day, new Date()) ? "true" : undefined}
                >
                  <div className="scheduled-calendar-day-head">
                    <span>{calendarWeekday.format(day)}</span>
                    <span>{calendarDate.format(day)}</span>
                  </div>
                  {dayRows.map(row => (
                    <button
                      key={row.task.id}
                      type="button"
                      className="scheduled-calendar-task"
                      data-status={scheduledTaskStatus(row.task)}
                      onClick={() => openTask(row)}
                    >
                      <span className="scheduled-calendar-task-time">{taskTimeLabel(row.task)}</span>
                      <span className="scheduled-calendar-task-name">{row.task.name}</span>
                    </button>
                  ))}
                </div>
              );
            })}
          </div>
          {!calendarDays.some(day => visibleRows.some(row => taskOccursOnDay(row.task, day))) && (
            <p className="scheduled-task-note" role="status">{formatMessage({ id: "scheduled.directory.noUpcomingRun", defaultMessage: "No upcoming run" })}</p>
          )}
        </div>
      ) : view === "recurrence" && visibleRows.length > 0 ? (
        <div className="scheduled-recurrence" data-testid="scheduled-recurrence-view">
          {recurrenceGroups.map(({ group, rows: groupRows }) => (
            <section
              key={group}
              className="scheduled-task-section scheduled-recurrence-group"
              aria-label={formatMessage({ id: "scheduled.directory.recurrenceHeading", defaultMessage: "{cadence, select, daily {Daily} weekdays {Weekdays} weekly {Weekly} monthly {Monthly} other {Other}}" }, { cadence: group })}
            >
              <div className="scheduled-task-group-heading">
                <span>{formatMessage({ id: "scheduled.directory.recurrenceHeading", defaultMessage: "{cadence, select, daily {Daily} weekdays {Weekdays} weekly {Weekly} monthly {Monthly} other {Other}}" }, { cadence: group })}</span>
              </div>
              {renderTaskTable(groupRows)}
            </section>
          ))}
        </div>
      ) : (
        <div className="scheduled-task-section" aria-busy={loading}>
          {showTable && renderTaskTable(visibleRows)}
          {emptyResult && !isTrulyEmpty && <div className="scheduled-table-empty" role="status">{formatMessage({ id: "automations.scheduled.table.empty" })}</div>}
          {loading && !visibleRows.length && (
              <div className="scheduled-task-skeleton-list" role="status" aria-busy="true" aria-label={formatMessage({ id: "scheduled.directory.loading", defaultMessage: "Loading tasks…" })} data-testid="scheduled-task-loading-skeleton">
                {SKELETON_ROW_WIDTHS.map((width, index) => (
                  <div className="scheduled-task-skeleton-row" key={index} aria-hidden="true">
                    <span className="scheduled-task-skeleton-dot" />
                    <span className="scheduled-task-skeleton-bar" style={{ width }} />
                  </div>
                ))}
              </div>
            )}
          {listError && <div className="scheduled-task-note" role="alert">{formatMessage({ id: "scheduled.directory.error", defaultMessage: "Couldn’t load some tasks." })}{" "}{listError}<button type="button" onClick={() => setReload(version => version + 1)}>{formatMessage({ id: "scheduled.directory.retry", defaultMessage: "Retry" })}</button></div>}
          {!isConnected && <p className="scheduled-task-note" role="status">{tr("后端连接尚未就绪，恢复连接后将重新加载。")}</p>}
        </div>
      )}
    </nav>
    <main className="scheduled-tasks-main" aria-label={tr("定时任务")}>
      {isTrulyEmpty && !selectedId && <div className="scheduled-tasks-welcome">
        <div className="scheduled-tasks-welcome-hero">
          <div className="scheduled-tasks-welcome-content">
            <ScheduledLandingCalendarIcon />
            <h2>{tr("安排任务")}</h2>
            <p>{tr("MiniCode 可以帮你处理持续性任务，让你不必亲自动手。")}</p>
            {(
              <div className="scheduled-welcome-actions" data-testid="scheduled-welcome-actions">
                <button type="button" className="scheduled-create-button" disabled={!canCreate} title={canCreate ? undefined : tr("请先打开项目任务。")} onClick={() => createTask()}>{tr("新建任务")}</button>
                <button
                  type="button"
                  className="settings-action-button scheduled-welcome-ai-button"
                  data-testid="scheduled-welcome-create-with-ai"
                  disabled={!isConnected}
                  onClick={createWithMiniCode}
                >
                  <Sparkles size={14} aria-hidden="true" />
                  {isEn ? "Create with MiniCode" : "与 MiniCode 对话创建"}
                </button>
              </div>
            )}
            {showHomepageSuggestions && <ul className="scheduled-welcome-suggestions" data-testid="scheduled-empty-suggestions">
              {emptySuggestions.map((suggestion) => (
                <li key={suggestion.id}>
                  <button
                    type="button"
                    className="scheduled-welcome-card"
                    disabled={!canCreate}
                    data-testid={`scheduled-suggestion-${suggestion.id}`}
                    onClick={() => createTask(suggestion)}
                  >
                    <span className="scheduled-welcome-card-icon" aria-hidden="true">{suggestion.emoji}</span>
                    <span className="scheduled-welcome-card-body">
                      <span className="scheduled-welcome-card-title">{suggestion.name}</span>
                      <span className="scheduled-welcome-card-desc">{suggestion.summary}</span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>}
          </div>
        </div>
        {showHomepageSuggestions && pluginTemplates.length > 0 && (
          <div className="scheduled-plugin-templates" data-testid="scheduled-plugin-templates">
            <div className="scheduled-plugin-templates-title">
              {isEn ? "Templates from installed plugins" : "来自已安装插件的自动化模板"}
            </div>
            <div className="scheduled-welcome-suggestions">
              {pluginTemplates.map((tpl) => (
                <button
                  key={tpl.id}
                  type="button"
                  className="scheduled-welcome-card"
                  disabled={!canCreate}
                  data-testid={`scheduled-plugin-template-${tpl.id}`}
                  onClick={() => createTask(tpl)}
                >
                  <span className="scheduled-welcome-card-body">
                    <span className="scheduled-welcome-card-title">{tpl.name}</span>
                    <span className="scheduled-welcome-card-desc">{tpl.pluginName}</span>
                  </span>
                </button>
              ))}
            </div>
          </div>
        )}
      </div>}
    </main>
    </div>
      {editors.filter(entry => !entry.creating && entry.editor.task?.id === selectedId).map(({ editor }) => {
        const currentTask = rows.find(row => row.task.id === editor.task?.id)?.task
          ?? threadEditors.find(item => item.task?.id === editor.task?.id)?.task
          ?? editor.task!;
        const disabledPlugin = findSourcePlugin(currentTask, installedPlugins, true);
        return <ScheduledTaskDetail key={editor.id} title={currentTask.name} summary={scheduleLabel(tr, currentTask.schedule)}
          onWidth={active ? onDetailWidth : undefined}
          menuOpen={Boolean(taskMenu?.detail)}
          pending={Boolean(pendingTaskId)}
          onClose={closeDetail}
          onEdit={() => setEditing(currentTask.id, true)}
          onMenu={anchor => setTaskMenu({ anchor, detail: true, row: { task: currentTask, owner: editor.owner } })}>
          {disabledPlugin && (
            <div
              role="alert"
              className="scheduled-plugin-warning"
              data-testid="automation-plugin-unavailable-banner"
            >
              <div className="scheduled-plugin-warning-text">
                <AlertTriangle size={15} aria-hidden="true" />
                <span>
                  {isEn
                    ? `Source plugin "${disabledPlugin.displayName || disabledPlugin.name}" is disabled. Enable it to resume this automation.`
                    : `此定时任务关联的插件“${disabledPlugin.displayName || disabledPlugin.name}”已停用，启用插件以恢复此定时任务。`}
                </span>
              </div>
              <button
                type="button"
                className="settings-action-button"
                data-testid="automation-enable-source-plugin"
                disabled={enablingPluginId === (disabledPlugin.id || disabledPlugin.name)}
                onClick={() => void enableSourcePlugin(disabledPlugin, currentTask.workspace_root || workingDirectory)}
              >
                {enablingPluginId === (disabledPlugin.id || disabledPlugin.name)
                  ? (isEn ? "Enabling…" : "正在启用…")
                  : (isEn ? "Enable plugin" : "启用插件")}
              </button>
            </div>
          )}
          <ScheduledTaskHistory task={currentTask} owner={editor.owner} recentRuns={runs} active={active} />
        </ScheduledTaskDetail>;
      })}
    {editors.filter(entry => entry.editing).map(({ editor }) => {
      const taskId = editor.task!.id;
      const close = () => setEditing(taskId, false);
      return <ScheduledTaskDialog key={editor.id} editor={{ ...editor, task: rows.find(row => row.task.id === taskId)?.task ?? editor.task }}
        open={active && selectedId === taskId} onClose={close} onDiscard={close}
        onSaved={(task, unchanged) => {
          acknowledgeTask(task, editor.owner);
          if (unchanged) close();
        }} />;
    })}
    {editors.filter(entry => entry.creating).map(({ editor, template }) => <ScheduledTaskDialog key={editor.id} editor={editor} template={template} open={active && createId === editor.id} onClose={() => setCreateId(null)}
      onDiscard={() => { setCreateId(null); setEditors(previous => previous.filter(entry => entry.editor.id !== editor.id)); }}
      onSaved={(task, draftUnchanged) => {
        acknowledgeTask(task, taskOwner(task));
        setReload(version => version + 1);
        if (draftUnchanged) { setCreateId(null); setSelectedId(task.id); setEditors(previous => previous.filter(entry => entry.editor.id !== editor.id)); openTask({ task, owner: taskOwner(task) }); }
      }} />)}
    {newMenuAnchor && <ContextMenu
      anchor={newMenuAnchor}
      position={{ x: newMenuAnchor.getBoundingClientRect().right, y: newMenuAnchor.getBoundingClientRect().bottom }}
      ariaLabel={newLabel}
      onClose={() => setNewMenuAnchor(null)}
      items={[
        { label: formatMessage({ id: "scheduled.directory.inChat", defaultMessage: "Create in chat" }), disabled: !isConnected, onClick: () => { setNewMenuAnchor(null); createWithMiniCode(); } },
        { label: formatMessage({ id: "scheduled.directory.manual", defaultMessage: "Create manually" }), disabled: !canCreate, onClick: () => { newMenuAnchor.focus(); setNewMenuAnchor(null); createTask(); } },
      ]}
    />}
    {taskMenu && <ContextMenu anchor={taskMenu.anchor} position={{ x: taskMenu.anchor.getBoundingClientRect().right, y: taskMenu.anchor.getBoundingClientRect().bottom }} ariaLabel={tr("已安排任务操作")} onClose={() => setTaskMenu(null)} items={[
      { label: tr("立即运行"), onClick: () => { void runTaskAction(taskMenu.row, "scheduler.run_now"); } },
      { label: taskMenu.row.task.enabled ? tr("暂停") : tr("恢复"), onClick: () => { void runTaskAction(taskMenu.row, "scheduler.toggle"); } },
      { label: isEn ? "Copy task link" : "复制任务链接", onClick: () => { void copyText(`minicode://automations/${encodeURIComponent(taskMenu.row.task.id)}`, isEn ? "task link" : "任务链接", isEn ? "Task link copied" : "已复制任务链接"); } },
      { label: tr("删除"), onClick: () => { void runTaskAction(taskMenu.row, "scheduler.remove"); } },
    ]} />}
  </div>;
}

function ScheduledTaskDialog({ editor, template, open, onClose, onDiscard, onSaved }: {
  editor: ThreadAutomationEditor; template?: AutomationTemplateSeed | null; open: boolean; onClose: () => void; onDiscard: () => void; onSaved: (task: ScheduledTaskEntry, draftUnchanged: boolean) => void;
}) {
  const { t: tr, formatMessage } = useI18n();
  const id = useId();
  const ref = useFocusTrap(open);
  useWorkbenchFocusGuard(open);
  const state = useRef({ dirty: false, saving: false, confirming: false });
  const trackChanges = useCallback((dirty: boolean, saving: boolean) => {
    state.current.dirty = dirty;
    state.current.saving = saving;
  }, []);
  const requestClose = async () => {
    if (state.current.saving || state.current.confirming) return;
    if (!editor.task || !state.current.dirty) return onClose();
    state.current.confirming = true;
    try {
      if (await showConfirm({
        title: formatMessage({ id: "automations.editor.discardChangesTitle", defaultMessage: "Discard changes?" }),
        message: formatMessage({ id: "automations.scheduled.editor.discardDescription", defaultMessage: "Your changes will not be saved" }),
        confirmLabel: formatMessage({ id: "automations.editor.discardChanges", defaultMessage: "Discard changes" }),
        danger: true,
      })) onDiscard();
    } finally { state.current.confirming = false; }
  };
  return createPortal(<div className="mc-dialog-backdrop automation-dialog-backdrop scheduled-task-create-backdrop" hidden={!open} style={{ display: open ? undefined : "none" }} onMouseDown={event => { if (event.target === event.currentTarget) void requestClose(); }}>
    <div ref={ref} className="mc-dialog-panel automation-dialog scheduled-task-create-dialog" role="dialog" aria-modal="true" aria-labelledby={id} tabIndex={-1} onKeyDown={event => {
      if (isImeComposing(event)) {
        if (event.key === "Escape") event.stopPropagation();
        return;
      }
      if (event.key === "Escape" && !event.defaultPrevented) {
        event.preventDefault();
        event.stopPropagation();
        void requestClose();
      }
    }}>
      <div className="automation-dialog-heading"><h2 id={id}>{editor.task
        ? formatMessage({ id: "automations.configuration.editTitle", defaultMessage: "Edit task" })
        : tr("设置定时任务")}</h2></div>
      <ThreadAutomationPanel editor={editor} initialTemplate={template} variant="create-dialog" active={open} onClose={requestClose}
        onDraftState={trackChanges} onDiscard={onDiscard} onTaskSaved={onSaved} />
      <button type="button" className="automation-dialog-close" aria-label={tr("关闭对话框")} onClick={requestClose}><X size={14} /></button>
    </div>
  </div>, document.body);
}

function ScheduledTaskHistory({ task, owner, recentRuns, active }: {
  task: ScheduledTaskEntry; owner: ThreadAutomationOwner; recentRuns: ScheduledTaskRunEntry[]; active: boolean;
}) {
  const { t: tr, locale, formatMessage } = useI18n();
  const isEn = locale === "en-US";
  const conversations = useAppStore(state => state.conversations);
  const [page, setPage] = useState<{ runs: ScheduledTaskRunEntry[]; next_offset: number; has_more: boolean } | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [archivedOverrides, setArchivedOverrides] = useState<Record<string, boolean>>({});
  const [unreadOverrides, setUnreadOverrides] = useState<Record<string, boolean>>({});
  const [showArchived, setShowArchived] = useState(false);
  const [expandedRun, setExpandedRun] = useState<string | null>(null);
  const lastViewed = useRef<string | null>(null);
  const [runMenu, setRunMenu] = useState<{ run: ScheduledTaskRunEntry; position: { x: number; y: number }; anchor?: HTMLButtonElement } | null>(null);
  const [historyActionsAnchor, setHistoryActionsAnchor] = useState<HTMLButtonElement | null>(null);
  const mountedRef = useRef(true);
  const requestSeqRef = useRef(0);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestSeqRef.current += 1;
    };
  }, []);
  useEffect(() => {
    requestSeqRef.current += 1;
    setPage(null);
    setLoading(false);
    setError("");
    setShowArchived(false);
    setExpandedRun(null);
    setRunMenu(null);
    // A newly selected task starts from the backend-owned chat state again.
    setArchivedOverrides({});
    setUnreadOverrides({});
  }, [task.id]);
  const conversationForRun = (run: ScheduledTaskRunEntry) =>
    run.conversation_id ? conversations.find(conversation => conversation.id === run.conversation_id) : undefined;
  const recent = useMemo(() => recentRuns.filter(run => run.task_id === task.id), [recentRuns, task.id]);
  const connected = useAppStore(state => state.isConnected);
  const hasInbox = task.kind !== "heartbeat" && (task.run_count !== undefined ||
    recent.some(run => run.read_at !== undefined || run.inherits_chat_read_state));
  // Desktop 49173 U4R8.E / Sp2U.B. A complete list response is already
  // enough, otherwise read the task's own last 200, even if no row made
  // the global snapshot. Older servers retain paged history below.
  const needsHistory = hasInbox && (task.run_count ?? recent.length) > recent.length;
  const runs = useMemo(() => {
    const extra = !hasInbox || needsHistory ? page?.runs ?? [] : [];
    const merged = [...new Map([...extra, ...recent].map(run => [run.id, run])).values()];
    merged.sort((left, right) => (right.started_at || right.scheduled_at).localeCompare(left.started_at || left.scheduled_at));
    return hasInbox ? merged.slice(0, 200) : merged;
  }, [hasInbox, needsHistory, page, recent]);
  const inbox = useAutomationInbox(active && connected && hasInbox);
  const unreadIds = inbox?.get(task.id);
  const canMark = (run: ScheduledTaskRunEntry) => !hasInbox || ["completed", "partial", "failed"].includes(run.status);
  const isRunArchived = (run: ScheduledTaskRunEntry): boolean => {
    if (Object.prototype.hasOwnProperty.call(archivedOverrides, run.id)) return archivedOverrides[run.id];
    if (typeof run.conversation_archived === "boolean") return run.conversation_archived;
    return Boolean(conversationForRun(run)?.archived);
  };
  const isRunUnread = (run: ScheduledTaskRunEntry): boolean => {
    if (!canMark(run)) return false;
    if (hasInbox && inbox && !isRunArchived(run)) return unreadIds?.has(run.id) ?? false;
    if (Object.prototype.hasOwnProperty.call(unreadOverrides, run.id)) return unreadOverrides[run.id];
    if (hasInbox && run.read_at !== undefined) return run.read_at === null;
    if (typeof run.conversation_unread === "boolean") return run.conversation_unread;
    const conversation = conversationForRun(run);
    if (conversation?.readState) return Boolean(conversation.hasUnreadTurn || conversation.readState.firstUnread !== null);
    return false;
  };
  const readStateRevisionFor = (run: ScheduledTaskRunEntry): string | undefined => {
    const conversation = conversationForRun(run);
    if (conversation?.readState?.revision) return conversation.readState.revision;
    const revision = run.conversation_read_state?.revision;
    return revision === undefined || revision === null ? undefined : String(revision);
  };
  const markRunReadState = async (targetRuns: ScheduledTaskRunEntry[], unread: boolean, all = false): Promise<boolean> => {
    if (hasInbox) {
      try {
        if (all) {
          await markAllAutomationsRead(task);
        } else {
          const run = targetRuns[0];
          if (!run || !canMark(run)) return true;
          await setAutomationRunRead(task, run.id, !unread, isRunArchived(run));
        }
        return true;
      } catch {
        pushToast(formatMessage({ id: "inbox.automations.updateError", defaultMessage: "Could not update scheduled task" }), "error");
        return false;
      }
    }
    // Earlier servers and shared thread automations only expose the chat cursor.
    const succeededIds: string[] = [];
    let failureMessage = "";
    for (const run of targetRuns) {
      const revision = readStateRevisionFor(run);
      if (!run.conversation_id || !revision) {
        failureMessage ||= tr("已读状态已变更，请先查看最新结果后再重试。");
        continue;
      }
      try {
        const result = await setThreadReadState(run.conversation_id, unread, revision);
        if (!commandResultSucceeded(result)) {
          failureMessage = result.message || failureMessage;
          continue;
        }
        succeededIds.push(run.id);
      } catch (failure) {
        failureMessage = errorMessage(failure) || failureMessage;
      }
    }
    if (succeededIds.length) {
      if (!mountedRef.current) return succeededIds.length === targetRuns.length;
      setUnreadOverrides(previous => {
        const next = { ...previous };
        for (const id of succeededIds) next[id] = unread;
        return next;
      });
    }
    if (succeededIds.length !== targetRuns.length) {
      pushToast(failureMessage || formatMessage({ id: "inbox.automations.updateError", defaultMessage: "Could not update scheduled task" }), "error");
      return false;
    }
    return true;
  };
  const setRunsArchivedState = async (
    targetRuns: ScheduledTaskRunEntry[],
    archived: boolean,
    options?: { announceAll?: boolean },
  ): Promise<{ succeededCount: number; failedCount: number }> => {
    const succeededIds: string[] = [];
    let failureMessage = "";
    for (const run of targetRuns) {
      if (!run.conversation_id) {
        failureMessage ||= formatMessage({ id: archived ? "inbox.automations.history.archiveError" : "inbox.automations.history.unarchiveError", defaultMessage: archived ? "Could not archive run" : "Failed to unarchive chat" });
        continue;
      }
      try {
        const result = await setConversationArchived(run.conversation_id, archived);
        if (!commandResultSucceeded(result)) {
          failureMessage = result.message || failureMessage;
          continue;
        }
        succeededIds.push(run.id);
      } catch (failure) {
        failureMessage = errorMessage(failure) || failureMessage;
      }
    }
    if (!hasInbox && succeededIds.length && mountedRef.current) {
      setArchivedOverrides(previous => {
        const next = { ...previous };
        for (const id of succeededIds) next[id] = archived;
        return next;
      });
    }
    if (hasInbox && succeededIds.length) publishSchedulerChange();
    const failedCount = targetRuns.length - succeededIds.length;
    const errorCopy = formatMessage({
      id: archived ? "inbox.automations.history.archiveError" : "inbox.automations.history.unarchiveError",
      defaultMessage: archived ? "Could not archive run" : "Failed to unarchive chat",
    });
    if (options?.announceAll) {
      if (failedCount === 0 && succeededIds.length > 0) {
        pushToast(formatMessage({
          id: "inbox.automations.history.archiveAllSuccess",
          defaultMessage: "Archived {count, plural, one {# run} other {# runs}}",
        }, { count: succeededIds.length }), "success");
      } else if (failedCount > 0) {
        pushToast(formatMessage({
          id: "inbox.automations.history.archiveAllPartialError",
          defaultMessage: "Archived {succeededCount}; could not archive {failedCount}",
        }, { succeededCount: succeededIds.length, failedCount }), "error");
      }
    } else if (failedCount > 0) {
      pushToast(failureMessage || errorCopy, "error");
    }
    return { succeededCount: succeededIds.length, failedCount };
  };
  const [archiving, setArchiving] = useState(false);
  const confirmArchive = async (selected: ScheduledTaskRunEntry[], announceAll = false) => {
    if (archiving || !selected.length) return;
    setArchiving(true);
    try {
      const count = selected.length;
      const confirmed = await showConfirm({
        title: formatMessage({
          id: "inbox.automations.history.archiveAllConfirmTitleNatural",
          defaultMessage: "{count, plural, one {Archive this run?} other {Archive # runs?}}",
        }, { count }),
        message: formatMessage({
          id: "inbox.automations.history.archiveAllConfirmSubtitleNatural",
          defaultMessage: "{count, plural, one {You can find this run’s chat later in archived chats} other {You can find these runs’ chats later in archived chats}}",
        }, { count }),
        confirmLabel: formatMessage({
          id: "inbox.automations.history.archiveAllConfirm",
          defaultMessage: "{count, plural, one {Archive} other {Archive all}}",
        }, { count }),
        cancelLabel: formatMessage({ id: "inbox.automations.history.archiveAllCancel", defaultMessage: "Cancel" }),
        danger: true,
      });
      if (confirmed) await setRunsArchivedState(selected, true, { announceAll });
    } finally {
      if (mountedRef.current) setArchiving(false);
    }
  };
  const loadHistory = useCallback(async (offset: number, replace: boolean) => {
    const seq = ++requestSeqRef.current;
    setLoading(true); setError("");
    try {
      const result = await sendClientCommandAwaitResult({ type: "scheduler.history", task_id: task.id, task_workspace_root: task.workspace_root,
        ...(owner.schedulerScope === "global" ? { scheduler_scope: "global" as const } : { owner_conversation_id: owner.id, workspace_root: owner.workspaceRoot }),
        offset, limit: replace ? 200 : 50 }, "scheduler.history");
      if (!mountedRef.current || requestSeqRef.current !== seq) return;
      if (!commandResultSucceeded(result)) throw new Error(result.message || tr("无法读取定时任务。"));
      const next = result.data as unknown as NonNullable<typeof page>;
      setPage(previous => replace ? next : { ...next, runs: [...(previous?.runs ?? []), ...next.runs] });
    } catch (failure) {
      if (mountedRef.current && requestSeqRef.current === seq) setError(errorMessage(failure));
    } finally {
      if (mountedRef.current && requestSeqRef.current === seq) setLoading(false);
    }
  }, [task.id, task.workspace_root, owner.schedulerScope, owner.id, owner.workspaceRoot, tr]);
  useEffect(() => {
    if (!active || !connected || !needsHistory) return;
    void loadHistory(0, true);
    return () => { requestSeqRef.current += 1; };
  }, [active, connected, needsHistory, loadHistory, recentRuns]);
  const loadMore = () => loadHistory(hasInbox ? 0 : page?.next_offset ?? runs.length, hasInbox);
  const formattedRuns = runs.map(run => {
    const timestamp = run.started_at || run.scheduled_at;
    return {
      run,
      timestamp,
      formatted: formatScheduledTimestamp(timestamp, locale, task.timezone),
      archived: isRunArchived(run),
      unread: isRunUnread(run),
    };
  });
  const archivedCount = formattedRuns.filter(item => item.archived).length;
  // Desktop 49173, 157364 aP. A fresh result is the visible summary. Its
  // read cursor is not an effect dependency: Mark unread must stick.
  const latest = hasInbox ? formattedRuns[0] : undefined;
  const clock = useRunClock(active && hasInbox);
  useEffect(() => {
    if (!active || !latest) {
      lastViewed.current = null;
      return;
    }
    const { run, unread } = latest;
    const key = JSON.stringify([run.id, run.status, run.result_summary, run.error]);
    if (lastViewed.current === key) return;
    lastViewed.current = key;
    // A scheduler snapshot can arrive before its matching unread-count
    // invalidation. The new result's own read cursor is authoritative here.
    if (run.read_at === null || (run.read_at === undefined && (run.conversation_unread ?? unread))) {
      void markRunReadState([run], false);
    }
  }, [active, latest?.run.id, latest?.run.status, latest?.run.result_summary, latest?.run.error]);
  const displayedRuns = hasInbox ? formattedRuns.slice(1)
    : formattedRuns.filter(item => (showArchived ? item.archived : !item.archived));
  const archiveable = hasInbox ? formattedRuns.filter(({ run, archived }) =>
    !archived && run.conversation_id && canMark(run)) : displayedRuns;
  const groupedRuns = useMemo(() => {
    const groups: Array<{ key: string; label: string; items: typeof displayedRuns }> = [];
    if (hasInbox) return groups;
    for (const item of displayedRuns) {
      const bucket = getRunDateBucket(item.timestamp, locale, formatMessage);
      const last = groups[groups.length - 1];
      if (last && last.key === bucket.key) last.items.push(item);
      else groups.push({ key: bucket.key, label: bucket.label, items: [item] });
    }
    return groups;
  }, [displayedRuns, formatMessage, hasInbox, locale]);
  const invalidTimezone = formattedRuns.find(item => item.formatted.invalidTimezone)?.formatted.invalidTimezone ?? null;
  const emptyConfirmed = !error && formattedRuns.length === 0 &&
    (hasInbox ? !needsHistory || (!loading && page !== null) : !loading && page !== null);
  const hasUnreadDisplayed = Boolean(hasInbox && unreadIds?.size) || displayedRuns.some(item => item.unread && !item.archived);
  const runTitle = (run: ScheduledTaskRunEntry) => {
    if (run.result_summary) return run.result_summary;
    const status = runStatusLabel(run, formatMessage);
    return run.status === "failed" && run.error ? `${status}: ${run.error}` : status;
  };
  const archivedTooltip = formatMessage({ id: "inbox.automations.history.archivedTooltip", defaultMessage: "Run was archived" });
  const openChat = (id: string) => {
    closeAutomations();
    useAppStore.getState().requestConversationSwitch(id);
  };
  const renderTime = (item: typeof formattedRuns[number]) =>
    <RunTime timestamp={item.timestamp} absolute={item.formatted.text} now={clock} />;
  const menuLabel = formatMessage({ id: "automations.scheduled.localRun.actions", defaultMessage: "Run actions" });
  const openMenu = (run: ScheduledTaskRunEntry, anchor: HTMLButtonElement) => {
    const rect = anchor.getBoundingClientRect();
    setRunMenu({ run, anchor, position: { x: rect.right, y: rect.bottom } });
  };
  return <section className="scheduled-task-history" data-inbox={hasInbox || undefined} aria-label={tr("运行历史")}>
    {latest && <div className="scheduled-last-run" data-testid="scheduled-latest-run"
      onContextMenu={event => {
        event.preventDefault();
        setRunMenu({ run: latest.run, position: { x: event.clientX, y: event.clientY } });
      }}>
      <ScheduledRunSummary key={latest.run.id} run={latest.run} archived={latest.archived} timestamp={renderTime(latest)}
        onOpenChat={openChat} actions={<button type="button" className="mc-icon-button"
          data-testid={`scheduled-run-menu-${latest.run.id}`} aria-label={menuLabel} aria-haspopup="menu"
          aria-expanded={runMenu?.run.id === latest.run.id} onClick={event => openMenu(latest.run, event.currentTarget)}>
          <MoreHorizontal size={16} />
        </button>} />
    </div>}
    {(hasInbox ? displayedRuns.length > 0 : formattedRuns.length > 0) && (
      <div className="scheduled-history-header" data-testid="scheduled-history-toolbar">
        <span className="scheduled-history-title">{formatMessage({ id: "inbox.automations.history", defaultMessage: "Previous runs" })}</span>
        <div className="scheduled-history-header-actions">
          {!hasInbox && (archivedCount > 0 || showArchived) && (
            <button
              type="button"
              className="settings-action-button"
              data-testid="scheduled-history-toggle-archived"
              onClick={() => setShowArchived(value => !value)}
            >
              {showArchived
                ? (isEn ? "Show active runs" : "返回运行记录")
                : (isEn ? `Archived (${archivedCount})` : `已归档（${archivedCount}）`)}
            </button>
          )}
          <button
            type="button"
            className="mc-icon-button"
            data-testid="scheduled-history-actions"
            aria-label={formatMessage({ id: "inbox.automations.history.actions", defaultMessage: "Previous run actions" })}
            aria-haspopup="menu"
            aria-expanded={Boolean(historyActionsAnchor)}
            onClick={(event) => {
              const anchor = event.currentTarget;
              setHistoryActionsAnchor((prev) => (prev === anchor ? null : anchor));
            }}
          >
            <MoreHorizontal size={16} />
          </button>
        </div>
      </div>
    )}
    {invalidTimezone && <p className="scheduled-task-note" role="status">{tr("任务时区“{timezone}”无效，已按本地时间显示运行历史。", { timezone: invalidTimezone })}</p>}
    {hasInbox && loading && !latest && <div className="scheduled-history-loading" role="status"
      aria-label={formatMessage({ id: "automations.runs.loading", defaultMessage: "Loading task results" })}>
      <LoadingIndicator size={16} className="animate-spin" aria-hidden="true" />
    </div>}
    {emptyConfirmed && <p className="scheduled-task-note" role="status">{formatMessage({ id: "automations.runs.empty", defaultMessage: "No runs yet" })}</p>}
    {hasInbox && displayedRuns.length > 0 && <div className="scheduled-previous-runs" role="list">
      {displayedRuns.map(item => {
        const { run, archived, unread } = item;
        const expanded = expandedRun === run.id;
        const root = workspaceDisplayName(run.workspace_root, "");
        return <div key={run.id} role="listitem">
          <div className="scheduled-previous-row" title={archived ? archivedTooltip : undefined}>
            <button type="button" data-testid={`scheduled-run-toggle-${run.id}`}
              className="scheduled-previous-toggle" aria-expanded={expanded} data-run-status={run.status}
              data-unread={unread || undefined}
              onContextMenu={event => {
                event.preventDefault();
                setRunMenu({ run, position: { x: event.clientX, y: event.clientY } });
              }}
              onKeyDown={event => {
                if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
                event.preventDefault();
                openMenu(run, event.currentTarget);
              }}
              onClick={() => {
                setExpandedRun(expanded ? null : run.id);
                if (!expanded && unread) void markRunReadState([run], false);
              }}>
              <span className="scheduled-previous-indicator" aria-hidden="true">
                {run.status === "running" || run.status === "pending" ? <LoadingIndicator size={14} className="animate-spin" />
                  : archived && !unread ? <ArchiveBox size={16} />
                    : <span className={`scheduled-run-dot${unread ? archived ? " is-danger" : " is-unread" : ""}`} />}
              </span>
              <span className="scheduled-history-run-title">{conversationForRun(run)?.title || run.conversation_title || task.name}</span>
              {root && <span className="scheduled-run-root">{root}</span>}
              {renderTime(item)}
            </button>
            {archived && run.conversation_id && <button type="button" className="scheduled-restore-run"
              onClick={() => void setRunsArchivedState([run], false)}>
              {formatMessage({ id: "inbox.automations.history.unarchive", defaultMessage: "Unarchive" })}
            </button>}
          </div>
          {expanded && <div className="scheduled-expanded-run">
            <ScheduledRunSummary run={run} archived={archived} timestamp={renderTime(item)} onOpenChat={openChat} />
          </div>}
        </div>;
      })}
    </div>}
    {groupedRuns.map((group) => (
      <div key={group.key} className="scheduled-history-date-group" data-testid={`scheduled-history-date-group-${group.key}`}>
        <div className="scheduled-history-date-label">{group.label}</div>
        {group.items.map(({ run, timestamp, formatted, unread, archived }) => (
          <div
            key={run.id}
            className="scheduled-history-run-row"
            onContextMenu={(event) => {
              event.preventDefault();
              setRunMenu({ run, position: { x: event.clientX, y: event.clientY } });
            }}
          >
            <button
              type="button"
              className={unread ? "scheduled-history-run-button is-unread" : "scheduled-history-run-button"}
              data-run-status={run.status}
              data-unread={unread ? "true" : undefined}
              disabled={!run.conversation_id}
              onClick={() => {
                void markRunReadState([run], false);
                openChat(run.conversation_id!);
              }}
            >
              <span className="scheduled-history-run-lead">
                <span
                  aria-hidden="true"
                  title={archived ? archivedTooltip : undefined}
                  className={
                    unread && archived
                      ? "scheduled-run-dot is-danger"
                      : unread
                        ? "scheduled-run-dot is-unread"
                        : "scheduled-run-dot"
                  }
                />
                <span className="scheduled-history-run-title">{runTitle(run)}</span>
              </span>
              <time dateTime={timestamp}>{formatted.text}</time>
            </button>
            <button
              type="button"
              className="mc-icon-button"
              data-testid={`scheduled-run-menu-${run.id}`}
              aria-label={menuLabel}
              aria-haspopup="menu"
              onClick={event => openMenu(run, event.currentTarget)}
            >
              <MoreHorizontal size={14} />
            </button>
          </div>
        ))}
      </div>
    ))}
    {active && !hasInbox && (page?.has_more ?? true) && <button type="button" className="scheduled-history-more" disabled={loading} onClick={() => { void loadMore(); }}>{loading ? formatMessage({ id: "automations.runs.loading", defaultMessage: "Loading task results" }) : formatMessage({ id: "automations.runs.loadMore", defaultMessage: "Load more" })}</button>}
    {error && <p role="alert">{formatMessage({ id: "automations.runs.error", defaultMessage: "Couldn’t load task results" })}{isEn ? ": " : "："}{error}<button type="button" onClick={() => { void loadMore(); }}>{formatMessage({ id: "automations.runs.retry", defaultMessage: "Try again" })}</button></p>}
    {historyActionsAnchor && (
      <ContextMenu
        anchor={historyActionsAnchor}
        position={{
          x: historyActionsAnchor.getBoundingClientRect().right,
          y: historyActionsAnchor.getBoundingClientRect().bottom,
        }}
        ariaLabel={formatMessage({ id: "inbox.automations.history.actions", defaultMessage: "Previous run actions" })}
        onClose={() => setHistoryActionsAnchor(null)}
        items={showArchived ? [
          {
            label: formatMessage({ id: "inbox.automations.history.unarchive", defaultMessage: "Unarchive" }),
            disabled: displayedRuns.length === 0,
            onClick: () => void setRunsArchivedState(displayedRuns.map(item => item.run), false, { announceAll: true }),
          },
        ] : [
          {
            label: formatMessage({ id: "inbox.automations.history.markAllRead", defaultMessage: "Mark all as read" }),
            disabled: !hasUnreadDisplayed,
            onClick: () => void markRunReadState(displayedRuns.map(item => item.run), false, true),
          },
          {
            label: formatMessage({ id: "inbox.automations.history.archiveAll", defaultMessage: "Archive all" }),
            disabled: archiving || archiveable.length === 0,
            onClick: () => void confirmArchive(archiveable.map(item => item.run), true),
          },
        ]}
      />
    )}
    {runMenu && (
      <ContextMenu
        anchor={runMenu.anchor}
        position={runMenu.position}
        ariaLabel={menuLabel}
        onClose={() => setRunMenu(null)}
        items={[
          ...(isRunArchived(runMenu.run) && runMenu.run.conversation_id ? [{
            label: formatMessage({ id: "inbox.automations.history.unarchive", defaultMessage: "Unarchive" }),
            onClick: () => void setRunsArchivedState([runMenu.run], false),
          }] : []),
          {
            label: isRunUnread(runMenu.run)
              ? formatMessage({ id: "inbox.contextMenu.markRead", defaultMessage: "Mark as read" })
              : formatMessage({ id: "inbox.contextMenu.markUnread", defaultMessage: "Mark as unread" }),
            disabled: !canMark(runMenu.run),
            onClick: () => void markRunReadState([runMenu.run], !isRunUnread(runMenu.run)),
          },
          ...(!isRunArchived(runMenu.run) && runMenu.run.conversation_id && canMark(runMenu.run) ? [{
            label: formatMessage({ id: "inbox.contextMenu.archiveRun", defaultMessage: "Archive" }),
            disabled: archiving,
            onClick: () => void confirmArchive([runMenu.run]),
          }] : []),
        ]}
      />
    )}
  </section>;
}
