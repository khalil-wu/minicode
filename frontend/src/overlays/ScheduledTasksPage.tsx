import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { AlertTriangle, ArrowLeft, MoreHorizontal, Plus, Search, Sparkles, X } from "../lib/icons";
import { useI18n, type Translate } from "../i18n";
import { useAppStore } from "../stores";
import type { ScheduledTaskEntry, ScheduledTaskRunEntry } from "../stores/types";
import { apiBase, authHeaders, errorMessageFromResponseText, fetchWithTimeout } from "../protocol/api";
import { commandResultSucceeded, sendClientCommand, sendClientCommandAwaitResult } from "../protocol/ws-outbox";
import { setThreadReadState } from "../chat/thread-read-state";
import {
  closeAutomations, consumeAutomationDeepLinkIntent, removeThreadAutomationEditor, saveThreadAutomationEditor, subscribeSchedulerChanges, useAutomationDeepLinkIntent, useAutomationsPageState, useAutomationSettingsIntent, useThreadAutomationEditors,
  type ThreadAutomationEditor, type ThreadAutomationOwner,
} from "../lib/automations-navigation";
import { formatScheduledTimestamp, readAutomationSchedule, readCustomSchedule } from "../lib/automation-schedule";
import { workspaceDisplayName } from "../lib/workspace-display";
import { ContextMenu } from "../components/ContextMenu";
import { useFocusTrap } from "../hooks/useFocusTrap";
import { useWorkbenchFocusGuard } from "../hooks/useWorkbenchFocusGuard";
import { readAutomationAutoArchive, ThreadAutomationPanel, type AutomationTemplateSeed } from "./ThreadAutomationPanel";
import { showConfirm } from "./DialogService";
import { pushToast } from "./ToastContainer";
import { copyText } from "../lib/clipboard";
import "./ScheduledTasksPage.css";

interface ScheduledTaskRow { task: ScheduledTaskEntry; owner: ThreadAutomationOwner }
interface PageEditor { editor: ThreadAutomationEditor; creating: boolean; template?: AutomationTemplateSeed | null }
type StatusFilter = "all" | "active" | "paused" | "completed";
type InstalledPluginSummary = {
  id?: string;
  name: string;
  displayName?: string;
  description?: string;
  shortDescription?: string;
  defaultPrompt?: string[];
  enabled: boolean;
};

const RUN_INBOX_STORAGE_KEY = "minicode.automation.runInboxState";

type RunInboxState = {
  readIds: string[];
  unreadIds: string[];
  archivedIds: string[];
};

const readRunInboxState = (): RunInboxState => {
  try {
    const raw = window.localStorage.getItem(RUN_INBOX_STORAGE_KEY);
    if (!raw) return { readIds: [], unreadIds: [], archivedIds: [] };
    const parsed = JSON.parse(raw) as Partial<RunInboxState>;
    return {
      readIds: Array.isArray(parsed.readIds) ? parsed.readIds : [],
      unreadIds: Array.isArray(parsed.unreadIds) ? parsed.unreadIds : [],
      archivedIds: Array.isArray(parsed.archivedIds) ? parsed.archivedIds : [],
    };
  } catch {
    return { readIds: [], unreadIds: [], archivedIds: [] };
  }
};

const writeRunInboxState = (state: RunInboxState): void => {
  try {
    window.localStorage.setItem(RUN_INBOX_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Ignore storage errors.
  }
};

const getRunDateBucket = (timestamp: string, locale: string): { key: string; label: string } => {
  const isEn = locale === "en-US";
  const parsed = new Date(timestamp);
  if (Number.isNaN(parsed.getTime())) {
    return { key: "other", label: isEn ? "Earlier" : "更早" };
  }
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfTarget = new Date(parsed.getFullYear(), parsed.getMonth(), parsed.getDate()).getTime();
  const diffDays = Math.floor((startOfToday - startOfTarget) / 86_400_000);
  if (diffDays <= 0) return { key: "today", label: isEn ? "Today" : "今天" };
  if (diffDays === 1) return { key: "yesterday", label: isEn ? "Yesterday" : "昨天" };
  if (diffDays < 7) return { key: "last7days", label: isEn ? "Last 7 days" : "近 7 天" };
  const ymKey = `${parsed.getFullYear()}-${String(parsed.getMonth() + 1).padStart(2, "0")}`;
  const label = isEn
    ? parsed.toLocaleDateString("en-US", { year: "numeric", month: "short" })
    : `${parsed.getFullYear()}年${parsed.getMonth() + 1}月`;
  return { key: ymKey, label };
};

function ScheduledFilterSourceIcon() {
  // Upstream filter-light-16 from ChatGPT.app webview.asar 953835.37b8cf3858.js (module x6VS)
  return (
    <svg
      width={16}
      height={16}
      viewBox="0 0 16 16"
      fill="currentColor"
      aria-hidden="true"
      data-sidebar-source-icon="filter"
    >
      <path d="M10 11.475c0.2875 0 0.525 0.2375 0.525 0.525 0 0.2875-0.2375 0.525-0.525 0.525h-4c-0.2875 0-0.525-0.2375-0.525-0.525 0-0.2875 0.2375-0.525 0.525-0.525h4z" />
      <path d="M12 7.475c0.2875 0 0.525 0.2375 0.525 0.525 0 0.2875-0.2375 0.525-0.525 0.525h-8c-0.2875 0-0.525-0.2375-0.525-0.525 0-0.2875 0.2375-0.525 0.525-0.525h8z" />
      <path d="M14 3.475c0.2875 0 0.525 0.2375 0.525 0.525 0 0.2875-0.2375 0.525-0.525 0.525h-12c-0.2875 0-0.525-0.2375-0.525-0.525 0-0.2875 0.2375-0.525 0.525-0.525h12z" />
    </svg>
  );
}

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

const findDisabledSourcePlugin = (
  task: ScheduledTaskEntry,
  plugins: InstalledPluginSummary[],
): InstalledPluginSummary | null => {
  const haystack = `${task.name || ""}\n${task.prompt || ""}`.toLocaleLowerCase();
  if (!haystack.trim()) return null;
  for (const plugin of plugins) {
    if (plugin.enabled) continue;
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
const labels = (tr: Translate) => ({ all: tr("所有任务"), active: tr("进行中"), paused: tr("已暂停"), completed: tr("已完成") });
function scheduledTaskStatus(task: ScheduledTaskEntry): Exclude<StatusFilter, "all"> {
  if (task.schedule_exhausted === true) return "completed";
  if (!task.enabled) return "paused";
  if (task.schedule_exhausted === undefined && Boolean(task.last_run_at) && !task.next_run_at) return "completed";
  return "active";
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

export function ScheduledTasksPage({ active = true }: { active?: boolean }) {
  const { t: tr, locale } = useI18n();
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
  const [searchOpen, setSearchOpen] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);
  const searchTriggerRef = useRef<HTMLButtonElement>(null);
  const [filter, setFilter] = useState<StatusFilter>("all");
  const [filterAnchor, setFilterAnchor] = useState<HTMLButtonElement | null>(null);
  const [taskMenu, setTaskMenu] = useState<{ row: ScheduledTaskRow; anchor: HTMLButtonElement } | null>(null);
  const [pendingTaskId, setPendingTaskId] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [listError, setListError] = useState("");
  const [reload, setReload] = useState(0);
  const [editors, setEditors] = useState<PageEditor[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [createId, setCreateId] = useState<string | null>(null);
  const [installedPlugins, setInstalledPlugins] = useState<InstalledPluginSummary[]>([]);
  const [enablingPluginId, setEnablingPluginId] = useState("");
  useEffect(() => { if (searchOpen && active) searchRef.current?.focus(); }, [searchOpen, active]);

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
    acknowledgeTask(row.task, row.owner); openTask(row);
  }, [settingsIntent, navigationId]);
  useEffect(() => {
    if (!active || !deepLinkIntent || !loaded) return;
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
    if (matched) {
      openTask(matched);
      if (deepLinkIntent.edit) {
        window.requestAnimationFrame(() => {
          const editable = document.querySelector<HTMLElement>(
            ".scheduled-task-detail:not([hidden]) input:not([disabled]), .scheduled-task-detail:not([hidden]) textarea:not([disabled])",
          );
          editable?.focus();
        });
      }
      consumeAutomationDeepLinkIntent();
    }
  }, [active, deepLinkIntent, loaded, rows]);
  const createTask = (template?: AutomationTemplateSeed) => {
    const owner = currentOwner!;
    const suffix = template ? `:tpl:${template.name}` : "";
    const id = `scheduled-draft:${JSON.stringify([owner.id, owner.workspaceRoot])}${suffix}`;
    setEditors(previous => previous.some(entry => entry.editor.id === id) ? previous : [...previous,
      { creating: true, template: template ?? null, editor: { id, owner: { ...owner }, open: true } }]);
    setCreateId(id);
  };
  const createWithMiniCode = () => {
    const state = useAppStore.getState();
    const root = currentOwner?.workspaceRoot || workingDirectory || "";
    const prompt = isEn
      ? "Help me design and create a scheduled automation. Ask me about the goal, cadence, target workspace, and whether to use worktree isolation."
      : "请帮我设计并创建一个定时任务：先确认任务目标、执行频率、目标项目以及是否使用独立 Worktree 隔离，再完成配置。";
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
  const visibleRows = rows.filter(({ task, owner }) => (filter === "all" || scheduledTaskStatus(task) === filter)
    && [task.name, task.prompt, workspaceDisplayName(owner.workspaceRoot), scheduleLabel(tr, task.schedule)].join(" ").toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()))
    .sort((left, right) => Number(scheduledTaskStatus(right.task) === "active") - Number(scheduledTaskStatus(left.task) === "active")
      || (left.task.next_run_at ?? "9999").localeCompare(right.task.next_run_at ?? "9999") || left.task.name.localeCompare(right.task.name));
  const canCreate = Boolean(isConnected && currentOwner);
  const isTrulyEmpty = !loading && !listError && isConnected && loaded && visibleRows.length === 0 && !query.trim() && filter === "all";
  const showTaskGroupHeading = visibleRows.length > 0 || loading || Boolean(listError) || Boolean(query.trim()) || filter !== "all" || !isConnected;

  return <div className="scheduled-tasks-page" data-layout="single-surface" data-has-selection={selectedId ? "true" : undefined} data-empty={isTrulyEmpty ? "true" : undefined}>
    <nav className="scheduled-tasks-sidebar" data-sidebar-navigation-root="automations" data-layout="single-surface" data-empty={isTrulyEmpty ? "true" : undefined} data-has-selection={selectedId ? "true" : undefined} aria-label={tr("已安排任务文件夹")} hidden={!sidebarOpen}>
      <div className="scheduled-toolbar-row">
        <div className="scheduled-sidebar-heading"><h1>{tr("定时任务")}</h1>
          <div className="scheduled-heading-actions">
            <button type="button" className="mc-icon-button" aria-label={tr("筛选任务")} title={tr("筛选任务")} aria-haspopup="menu" aria-expanded={Boolean(filterAnchor)} data-active={filter !== "all"} onClick={event => setFilterAnchor(event.currentTarget)}><ScheduledFilterSourceIcon /></button>
            <button ref={searchTriggerRef} type="button" className="mc-icon-button" aria-label={tr("搜索定时任务")} title={tr("搜索定时任务")} aria-expanded={searchOpen} onClick={() => setSearchOpen(open => !open)}><Search size={16} /></button>
          </div>
        </div>
        <button type="button" className="scheduled-sidebar-create" title={canCreate ? tr("新建任务") : tr("请先打开项目任务。")} disabled={!canCreate} onClick={() => createTask()}><Plus size={16} />{tr("新建任务")}</button>
      </div>
      {searchOpen && <label className="scheduled-task-search"><Search size={15} /><input ref={searchRef} value={query} aria-label={tr("搜索定时任务")} placeholder={tr("搜索定时任务")} onChange={event => setQuery(event.target.value)} onKeyDown={event => {
        if (isImeComposing(event)) {
          if (event.key === "Escape") event.stopPropagation();
          return;
        }
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          setSearchOpen(false);
          searchTriggerRef.current?.focus();
        }
      }} /></label>}
      <div className="scheduled-task-section">
        {showTaskGroupHeading && <div className="scheduled-task-group-heading"><span>{filter === "paused" || filter === "completed" ? labels(tr)[filter] : tr("已开启")}</span></div>}
        <div className="scheduled-task-list" role="list">
          {visibleRows.map(row => {
            const status = scheduledTaskStatus(row.task);
            return <div className="scheduled-task-row" role="listitem" key={row.task.id} data-selected={selectedId === row.task.id}>
              <button type="button" className="scheduled-task-select" data-sidebar-cycle-item="" aria-current={selectedId === row.task.id ? "page" : undefined} onClick={() => openTask(row)}>
                <span className="scheduled-task-name">{row.task.name}</span><span className="scheduled-task-summary">{status === "completed" ? <span>{tr("已完成")}</span> : status === "paused" ? <span>{tr("已暂停")}</span> : null}{scheduleLabel(tr, row.task.schedule)}</span>
              </button>
              <button type="button" className="mc-icon-button scheduled-task-actions" aria-label={tr("已安排任务操作")} title={tr("已安排任务操作")} aria-haspopup="menu" aria-expanded={taskMenu?.row.task.id === row.task.id} disabled={Boolean(pendingTaskId)} onClick={event => setTaskMenu({ row, anchor: event.currentTarget })}><MoreHorizontal size={16} /></button>
            </div>;
          })}
          {!loading && !listError && isConnected && loaded && visibleRows.length === 0 && (
            <p className="scheduled-task-note" role="status">{query.trim() || filter !== "all" ? tr("没有匹配的定时任务") : tr("暂无定时任务")}</p>
          )}
          {loading && (
            <div className="scheduled-task-skeleton-list" role="status" aria-busy="true" aria-label={tr("正在读取定时任务…")} data-testid="scheduled-task-loading-skeleton">
              {SKELETON_ROW_WIDTHS.map((width, index) => (
                <div className="scheduled-task-skeleton-row" key={index} aria-hidden="true">
                  <span className="scheduled-task-skeleton-dot" />
                  <span className="scheduled-task-skeleton-bar" style={{ width }} />
                </div>
              ))}
            </div>
          )}
          {listError && <div className="scheduled-task-note" role="alert">{listError}<button type="button" onClick={() => setReload(version => version + 1)}>{tr("重试")}</button></div>}
          {!isConnected && <p className="scheduled-task-note" role="status">{tr("后端连接尚未就绪，恢复连接后将重新加载。")}</p>}
        </div>
      </div>
    </nav>
    <main className="scheduled-tasks-main" aria-label={tr("定时任务")}>
      {!selectedId && <div className="scheduled-tasks-welcome">
        <div className="scheduled-tasks-welcome-hero">
          <div className="scheduled-tasks-welcome-content">
            <ScheduledLandingCalendarIcon />
            <h2>{tr("安排任务")}</h2>
            <p>{tr("MiniCode 可以帮你处理持续性任务，让你不必亲自动手。")}</p>
            {!showHomepageSuggestions && (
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
      {editors.filter(entry => !entry.creating).map(({ editor }) => {
        const currentTask = rows.find(row => row.task.id === editor.task?.id)?.task
          ?? threadEditors.find(item => item.task?.id === editor.task?.id)?.task
          ?? editor.task!;
        const disabledPlugin = findDisabledSourcePlugin(currentTask, installedPlugins);
        return <div className="scheduled-task-detail" key={editor.id} hidden={selectedId !== editor.task?.id}>
          <div className="scheduled-task-detail-header">
            <button
              type="button"
              className="settings-action-button scheduled-detail-back-button"
              data-testid="scheduled-close-detail"
              aria-label={isEn ? "Close task details" : "关闭任务详情"}
              onClick={() => setSelectedId(null)}
            >
              <ArrowLeft size={14} aria-hidden="true" />
              <span>{isEn ? "Close task details" : "关闭任务详情"}</span>
            </button>
            <button
              type="button"
              className="settings-action-button"
              data-testid="scheduled-copy-task-link"
              onClick={() => void copyText(
                `minicode://automations/${encodeURIComponent(currentTask.id)}`,
                isEn ? "task link" : "任务链接",
                isEn ? "Task link copied" : "已复制任务链接",
              )}
            >
              {isEn ? "Copy task link" : "复制任务链接"}
            </button>
          </div>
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
          <ThreadAutomationPanel editor={{ ...editor, task: currentTask }} inSettings active={active && selectedId === editor.task?.id}
            onTaskSaved={task => acknowledgeTask(task, editor.owner)} onTaskRemoved={forgetTask} />
          <ScheduledTaskHistory task={currentTask} owner={editor.owner} recentRuns={runs} active={active && selectedId === editor.task?.id} />
        </div>;
      })}
    </main>
    {editors.filter(entry => entry.creating).map(({ editor, template }) => <ScheduledTaskCreateDialog key={editor.id} editor={editor} template={template} open={active && createId === editor.id} onClose={() => setCreateId(null)}
      onDiscard={() => { setCreateId(null); setEditors(previous => previous.filter(entry => entry.editor.id !== editor.id)); }}
      onSaved={(task, draftUnchanged) => {
        acknowledgeTask(task, taskOwner(task));
        setReload(version => version + 1);
        if (draftUnchanged) { setCreateId(null); setSelectedId(task.id); setEditors(previous => previous.filter(entry => entry.editor.id !== editor.id)); openTask({ task, owner: taskOwner(task) }); }
      }} />)}
    {filterAnchor && <ContextMenu anchor={filterAnchor} position={{ x: filterAnchor.getBoundingClientRect().right, y: filterAnchor.getBoundingClientRect().bottom }} ariaLabel={tr("筛选任务")} onClose={() => setFilterAnchor(null)} items={(Object.keys(labels(tr)) as StatusFilter[]).map(value => ({ label: labels(tr)[value], checked: filter === value, checkType: "radio", onClick: () => setFilter(value) }))} />}
    {taskMenu && <ContextMenu anchor={taskMenu.anchor} position={{ x: taskMenu.anchor.getBoundingClientRect().right, y: taskMenu.anchor.getBoundingClientRect().bottom }} ariaLabel={tr("已安排任务操作")} onClose={() => setTaskMenu(null)} items={[
      { label: tr("立即运行"), onClick: () => { void runTaskAction(taskMenu.row, "scheduler.run_now"); } },
      { label: taskMenu.row.task.enabled ? tr("暂停") : tr("恢复"), onClick: () => { void runTaskAction(taskMenu.row, "scheduler.toggle"); } },
      { label: isEn ? "Copy task link" : "复制任务链接", onClick: () => { void copyText(`minicode://automations/${encodeURIComponent(taskMenu.row.task.id)}`, isEn ? "task link" : "任务链接", isEn ? "Task link copied" : "已复制任务链接"); } },
      { label: tr("删除"), onClick: () => { void runTaskAction(taskMenu.row, "scheduler.remove"); } },
    ]} />}
  </div>;
}

function ScheduledTaskCreateDialog({ editor, template, open, onClose, onDiscard, onSaved }: {
  editor: ThreadAutomationEditor; template?: AutomationTemplateSeed | null; open: boolean; onClose: () => void; onDiscard: () => void; onSaved: (task: ScheduledTaskEntry, draftUnchanged: boolean) => void;
}) {
  const { t: tr } = useI18n();
  const id = useId();
  const ref = useFocusTrap(open);
  useWorkbenchFocusGuard(open);
  return createPortal(<div className="mc-dialog-backdrop automation-dialog-backdrop scheduled-task-create-backdrop" hidden={!open} style={{ display: open ? undefined : "none" }} onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}>
    <div ref={ref} className="mc-dialog-panel automation-dialog scheduled-task-create-dialog" role="dialog" aria-modal="true" aria-labelledby={id} tabIndex={-1} onKeyDown={event => {
      if (isImeComposing(event)) {
        if (event.key === "Escape") event.stopPropagation();
        return;
      }
      if (event.key === "Escape" && !event.defaultPrevented) {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    }}>
      <div className="automation-dialog-heading"><h2 id={id}>{tr("设置定时任务")}</h2></div>
      <ThreadAutomationPanel editor={editor} initialTemplate={template} variant="create-dialog" active={open} onClose={onClose} onDiscard={onDiscard} onTaskSaved={onSaved} />
      <button type="button" className="automation-dialog-close" aria-label={tr("关闭对话框")} onClick={onClose}><X size={14} /></button>
    </div>
  </div>, document.body);
}

function ScheduledTaskHistory({ task, owner, recentRuns, active }: {
  task: ScheduledTaskEntry; owner: ThreadAutomationOwner; recentRuns: ScheduledTaskRunEntry[]; active: boolean;
}) {
  const { t: tr, locale } = useI18n();
  const isEn = locale === "en-US";
  const conversations = useAppStore(state => state.conversations);
  const [page, setPage] = useState<{ runs: ScheduledTaskRunEntry[]; next_offset: number; has_more: boolean } | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [inboxState, setInboxState] = useState<RunInboxState>(() => readRunInboxState());
  const [showArchived, setShowArchived] = useState(false);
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
    setRunMenu(null);
  }, [task.id]);
  const updateInboxState = (updater: (prev: RunInboxState) => RunInboxState) => {
    setInboxState((prev) => {
      const next = updater(prev);
      writeRunInboxState(next);
      return next;
    });
  };
  const runs = [...new Map([...(page?.runs ?? []), ...recentRuns.filter(run => run.task_id === task.id)].map(run => [run.id, run])).values()]
    .sort((left, right) => (right.started_at || right.scheduled_at).localeCompare(left.started_at || left.scheduled_at));
  const autoArchiveEnabled = readAutomationAutoArchive(task.id);
  const isRunArchived = (run: ScheduledTaskRunEntry): boolean => {
    if (inboxState.archivedIds.includes(run.id)) return true;
    const conv = run.conversation_id ? conversations.find((c) => c.id === run.conversation_id) : undefined;
    if (conv?.archived) return true;
    return autoArchiveEnabled && run.status === "completed";
  };
  const isRunUnread = (run: ScheduledTaskRunEntry): boolean => {
    if (inboxState.unreadIds.includes(run.id)) return true;
    if (inboxState.readIds.includes(run.id)) return false;
    const conv = run.conversation_id ? conversations.find((c) => c.id === run.conversation_id) : undefined;
    if (conv?.readState) return Boolean(conv.hasUnreadTurn || conv.readState.firstUnread !== null);
    return false;
  };
  const markRunReadState = async (targetRuns: ScheduledTaskRunEntry[], unread: boolean) => {
    const ids = targetRuns.map((run) => run.id);
    updateInboxState((prev) => ({
      ...prev,
      readIds: unread
        ? prev.readIds.filter((id) => !ids.includes(id))
        : [...new Set([...prev.readIds, ...ids])],
      unreadIds: unread
        ? [...new Set([...prev.unreadIds, ...ids])]
        : prev.unreadIds.filter((id) => !ids.includes(id)),
    }));
    for (const run of targetRuns) {
      const conv = run.conversation_id ? conversations.find((c) => c.id === run.conversation_id) : undefined;
      if (conv?.readState) {
        void setThreadReadState(conv.id, unread, conv.readState.revision).catch(() => {});
      }
    }
  };
  const setRunsArchivedState = async (targetRuns: ScheduledTaskRunEntry[], archived: boolean) => {
    const ids = targetRuns.map((run) => run.id);
    updateInboxState((prev) => ({
      ...prev,
      archivedIds: archived
        ? [...new Set([...prev.archivedIds, ...ids])]
        : prev.archivedIds.filter((id) => !ids.includes(id)),
    }));
    for (const run of targetRuns) {
      if (run.conversation_id) {
        void sendClientCommandAwaitResult(
          { type: archived ? "conversation.archive" : "conversation.unarchive", conversation_id: run.conversation_id },
          archived ? "conversation.archive" : "conversation.unarchive",
        ).catch(() => {});
      }
    }
  };
  const loadMore = async () => {
    const seq = ++requestSeqRef.current;
    setLoading(true); setError("");
    try {
      const result = await sendClientCommandAwaitResult({ type: "scheduler.history", task_id: task.id, task_workspace_root: task.workspace_root,
        ...(owner.schedulerScope === "global" ? { scheduler_scope: "global" as const } : { owner_conversation_id: owner.id, workspace_root: owner.workspaceRoot }),
        offset: page?.next_offset ?? runs.length, limit: 50 }, "scheduler.history");
      if (!mountedRef.current || requestSeqRef.current !== seq) return;
      if (!commandResultSucceeded(result)) throw new Error(result.message || tr("无法读取定时任务。"));
      const next = result.data as unknown as NonNullable<typeof page>;
      setPage(previous => ({ ...next, runs: [...(previous?.runs ?? []), ...next.runs] }));
    } catch (failure) {
      if (mountedRef.current && requestSeqRef.current === seq) setError(errorMessage(failure));
    } finally {
      if (mountedRef.current && requestSeqRef.current === seq) setLoading(false);
    }
  };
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
  const archivedCount = formattedRuns.filter((item) => item.archived).length;
  const displayedRuns = formattedRuns.filter((item) => (showArchived ? item.archived : !item.archived));
  const groupedRuns = useMemo(() => {
    const groups: Array<{ key: string; label: string; items: typeof displayedRuns }> = [];
    for (const item of displayedRuns) {
      const bucket = getRunDateBucket(item.timestamp, locale);
      const last = groups[groups.length - 1];
      if (last && last.key === bucket.key) last.items.push(item);
      else groups.push({ key: bucket.key, label: bucket.label, items: [item] });
    }
    return groups;
  }, [displayedRuns, locale]);
  const invalidTimezone = formattedRuns.find(item => item.formatted.invalidTimezone)?.formatted.invalidTimezone ?? null;
  const emptyConfirmed = !loading && !error && page !== null && formattedRuns.length === 0;
  const hasUnreadDisplayed = displayedRuns.some((item) => item.unread);
  return <section className="scheduled-task-history" aria-label={tr("运行历史")}>
    {formattedRuns.length > 0 && (
      <div className="scheduled-history-header" data-testid="scheduled-history-toolbar">
        <span className="scheduled-history-title">{isEn ? "Previous runs" : "运行记录"}</span>
        <div className="scheduled-history-header-actions">
          {(archivedCount > 0 || showArchived) && (
            <button
              type="button"
              className="settings-action-button"
              data-testid="scheduled-history-toggle-archived"
              onClick={() => setShowArchived((value) => !value)}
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
            aria-label={isEn ? "Previous run actions" : "运行记录操作"}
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
    {emptyConfirmed && <p className="scheduled-task-note" role="status">{tr("尚无运行记录")}</p>}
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
                closeAutomations();
                useAppStore.getState().requestConversationSwitch(run.conversation_id!);
              }}
            >
              <span className="scheduled-history-run-lead">
                <span
                  aria-hidden="true"
                  className={
                    unread && archived
                      ? "scheduled-run-dot is-danger"
                      : unread
                        ? "scheduled-run-dot is-unread"
                        : "scheduled-run-dot"
                  }
                />
                <span className="scheduled-history-run-title">{run.result_summary || (run.status === "failed" && run.error ? `${run.status}: ${run.error}` : run.status)}</span>
              </span>
              <time dateTime={timestamp}>{formatted.text}</time>
            </button>
            <button
              type="button"
              className="mc-icon-button"
              data-testid={`scheduled-run-menu-${run.id}`}
              aria-label={isEn ? "Run actions" : "运行记录操作"}
              aria-haspopup="menu"
              onClick={(event) => {
                const anchor = event.currentTarget;
                const rect = anchor.getBoundingClientRect();
                setRunMenu({ run, anchor, position: { x: rect.right, y: rect.bottom } });
              }}
            >
              <MoreHorizontal size={14} />
            </button>
          </div>
        ))}
      </div>
    ))}
    {active && (!page || page.has_more) && <button type="button" className="scheduled-history-more" disabled={loading} onClick={() => { void loadMore(); }}>{loading ? tr("正在读取…") : tr("显示更多运行记录")}</button>}
    {error && <p role="alert">{error}</p>}
    {historyActionsAnchor && (
      <ContextMenu
        anchor={historyActionsAnchor}
        position={{
          x: historyActionsAnchor.getBoundingClientRect().right,
          y: historyActionsAnchor.getBoundingClientRect().bottom,
        }}
        ariaLabel={isEn ? "Previous run actions" : "运行记录操作"}
        onClose={() => setHistoryActionsAnchor(null)}
        items={showArchived ? [
          {
            label: isEn ? "Unarchive all" : "全部取消归档",
            disabled: displayedRuns.length === 0,
            onClick: () => void setRunsArchivedState(displayedRuns.map((item) => item.run), false),
          },
        ] : [
          {
            label: isEn ? "Mark all as read" : "全部标为已读",
            disabled: !hasUnreadDisplayed,
            onClick: () => void markRunReadState(displayedRuns.map((item) => item.run), false),
          },
          {
            label: isEn ? "Archive all" : "全部归档",
            disabled: displayedRuns.length === 0,
            onClick: () => {
              void (async () => {
                const confirmed = await showConfirm({
                  title: isEn ? "Archive all automation runs?" : "确定归档全部运行记录？",
                  message: isEn
                    ? `Archive all ${displayedRuns.length} visible runs for this automation.`
                    : `将归档当前显示的全部 ${displayedRuns.length} 条运行记录。`,
                  confirmLabel: isEn ? "Archive all" : "全部归档",
                  danger: true,
                });
                if (!confirmed) return;
                await setRunsArchivedState(displayedRuns.map((item) => item.run), true);
              })();
            },
          },
        ]}
      />
    )}
    {runMenu && (
      <ContextMenu
        anchor={runMenu.anchor}
        position={runMenu.position}
        ariaLabel={isEn ? "Run actions" : "运行记录操作"}
        onClose={() => setRunMenu(null)}
        items={[
          ...(runMenu.run.conversation_id ? [{
            label: isEn ? "Open run chat" : "打开运行对话",
            onClick: () => {
              void markRunReadState([runMenu.run], false);
              closeAutomations();
              useAppStore.getState().requestConversationSwitch(runMenu.run.conversation_id!);
            },
          }] : []),
          {
            label: isRunUnread(runMenu.run)
              ? (isEn ? "Mark as read" : "标为已读")
              : (isEn ? "Mark as unread" : "标为未读"),
            onClick: () => void markRunReadState([runMenu.run], !isRunUnread(runMenu.run)),
          },
          {
            label: isRunArchived(runMenu.run)
              ? (isEn ? "Unarchive run" : "取消归档")
              : (isEn ? "Archive run" : "归档此运行"),
            onClick: () => void setRunsArchivedState([runMenu.run], !isRunArchived(runMenu.run)),
          },
        ]}
      />
    )}
  </section>;
}
