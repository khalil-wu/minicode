import { useSyncExternalStore } from "react";
import { useAppStore } from "../stores";
import type { ScheduledTaskEntry } from "../stores/types";
import type { SchedulerInboxCommand } from "../protocol/events";
import { commandResultSucceeded, sendClientCommandAwaitResult } from "../protocol/ws-outbox";
import { translateApp } from "../i18n";
import { workspaceRootsEqual } from "./workspace-path";
import type { ThreadActionOwner } from "./thread-actions";

export const openAutomations = () => {
  settingsIntent = null;
  deepLinkIntent = null;
  pageState = { ...pageState, open: true, navigationId: pageState.navigationId + 1 };
  listeners.forEach(listener => listener());
  useAppStore.setState({ settingsOpen: false, settingsReturnPlugins: null, modelsOpen: false, skillsMarketplaceOpen: false, skillsMarketplaceReturnTarget: "app", skillsMarketplaceReturnSettingsTab: null, projectsOpen: false });
};

export interface AutomationDeepLinkIntent {
  automationId: string;
  edit?: boolean;
  source?: string;
}

export const openAutomationById = (
  automationId: string,
  options?: { edit?: boolean; source?: string },
) => {
  const id = automationId.trim();
  openAutomations();
  if (!id) return;
  deepLinkIntent = {
    automationId: id,
    ...(options?.edit !== undefined ? { edit: options.edit } : {}),
    ...(options?.source ? { source: options.source } : {}),
  };
  listeners.forEach(listener => listener());
};

// 49173 hfJS → /automations?automationMode=create. The editor may mount
// after navigation. Consume this intent once, just like the task-id route.
export function requestAutomationCreation() {
  if (!pageState.open) return;
  deepLinkIntent = { create: true };
  listeners.forEach(listener => listener());
}

export const closeAutomations = () => {
  deepLinkIntent = null;
  pageState = { ...pageState, open: false };
  listeners.forEach(listener => listener());
};
export const toggleAutomationsSidebar = () => {
  pageState = { ...pageState, sidebarOpen: !pageState.sidebarOpen };
  listeners.forEach(listener => listener());
};

export type ThreadAutomationOwner = Pick<ThreadActionOwner, "id" | "title" | "workspaceRoot" | "permissionMode"> & { schedulerScope?: "global" };
export interface ThreadAutomationEditor {
  id: string;
  owner: ThreadAutomationOwner;
  title?: string;
  task?: ScheduledTaskEntry;
  open: boolean;
}
export interface AutomationSettingsIntent {
  owner: ThreadAutomationOwner;
  task: ScheduledTaskEntry;
}
let editors: ThreadAutomationEditor[] = [];
let settingsIntent: AutomationSettingsIntent | null = null;
let deepLinkIntent: AutomationDeepLinkIntent | { create: true } | null = null;
let pageState = { open: false, sidebarOpen: true, navigationId: 0 };
const listeners = new Set<() => void>();
const publish = (next: ThreadAutomationEditor[]) => { editors = next; listeners.forEach(listener => listener()); };
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
const snapshot = () => editors;
export const useThreadAutomationEditors = () => useSyncExternalStore(subscribe, snapshot);
const settingsSnapshot = () => settingsIntent;
export const useAutomationSettingsIntent = () => useSyncExternalStore(subscribe, settingsSnapshot);
const deepLinkSnapshot = () => deepLinkIntent;
export const useAutomationDeepLinkIntent = () => useSyncExternalStore(subscribe, deepLinkSnapshot);
export const getAutomationDeepLinkIntent = () => deepLinkIntent;
export const consumeAutomationDeepLinkIntent = (expected = deepLinkIntent) => {
  if (deepLinkIntent !== expected) return null;
  const current = deepLinkIntent;
  if (deepLinkIntent !== null) {
    deepLinkIntent = null;
    listeners.forEach(listener => listener());
  }
  return current;
};
export const getAutomationsPageState = () => pageState;
export const subscribeAutomationsPage = subscribe;
export const useAutomationsPageState = () => useSyncExternalStore(subscribe, getAutomationsPageState);

export function openThreadAutomationSettings(owner: ThreadAutomationOwner, task: ScheduledTaskEntry) {
  openAutomations();
  settingsIntent = { owner, task };
  listeners.forEach(listener => listener());
}

export async function loadThreadAutomations(owner: ThreadAutomationOwner): Promise<ScheduledTaskEntry[]> {
  const result = await sendClientCommandAwaitResult(owner.schedulerScope === "global"
    ? { type: "scheduler.list", scheduler_scope: "global" }
    : { type: "scheduler.list", owner_conversation_id: owner.id, workspace_root: owner.workspaceRoot }, "scheduler.list");
  if (!commandResultSucceeded(result)) throw new Error(result.message || translateApp("无法读取定时任务。"));
  return (result.data as unknown as { tasks: ScheduledTaskEntry[] }).tasks;
}

let draftEditorCounter = 0;

function allocateDraftEditorId(ownerId: string): string {
  const base = `draft:${ownerId}`;
  if (!editors.some(editor => editor.id === base)) return base;
  let candidate = `${base}:${++draftEditorCounter}`;
  while (editors.some(editor => editor.id === candidate)) {
    candidate = `${base}:${++draftEditorCounter}`;
  }
  return candidate;
}

export function openThreadAutomationEditor(owner: ThreadAutomationOwner, task?: ScheduledTaskEntry) {
  const existing = editors.find(editor => task ? (editor.id === task.id || editor.task?.id === task.id) : !editor.task && editor.owner.id === owner.id);
  const id = existing?.id ?? task?.id ?? allocateDraftEditorId(owner.id);
  const capturedOwner: ThreadAutomationOwner = {
    id: owner.id,
    title: owner.title,
    workspaceRoot: owner.workspaceRoot,
    permissionMode: owner.permissionMode,
    ...(owner.schedulerScope ? { schedulerScope: owner.schedulerScope } : {}),
  };
  publish(existing ? editors.map(editor => editor.id === id ? { ...editor, owner: capturedOwner, task, open: true } : editor)
    : [...editors, { id, owner: capturedOwner, task, open: true }]);
  useAppStore.getState().setRightStackTab(`automation:${id}`);
}

export const closeThreadAutomationEditor = (id: string) => publish(editors.map(editor => editor.id === id ? { ...editor, open: false } : editor));
export const removeThreadAutomationEditor = (id: string) => {
  const removed = editors.filter(editor => editor.id === id || editor.task?.id === id);
  if (removed.length === 0) return;
  const removedTabs = new Set(removed.map(editor => `automation:${editor.id}`));
  publish(editors.filter(editor => editor.id !== id && editor.task?.id !== id));
  const state = useAppStore.getState();
  if (removedTabs.has(state.rightStackTab)) {
    state.setRightStackTab("tasks");
  }
};
export const renameThreadAutomationEditor = (id: string, title: string) => publish(editors.map(editor => editor.id === id ? { ...editor, title } : editor));
export const saveThreadAutomationEditor = (id: string, task: ScheduledTaskEntry) => {
  const shouldMigrateId = id.startsWith("draft:") && Boolean(task.id) && id !== task.id;
  const nextId = shouldMigrateId ? task.id : id;
  const nextEditors = editors
    .filter(editor => !(shouldMigrateId && editor.id === nextId && editor.id !== id))
    .map(editor => editor.id === id ? { ...editor, id: nextId, task } : editor);
  publish(nextEditors);
  if (shouldMigrateId && useAppStore.getState().rightStackTab === `automation:${id}`) {
    useAppStore.getState().setRightStackTab(`automation:${nextId}`);
  }
};
export const reconcileThreadAutomationEditors = (
  tasks: ReadonlyArray<ScheduledTaskEntry>,
  scope?: { workspaceRoot?: string; conversationId?: string; global?: boolean },
) => {
  const existingTaskIds = new Set(tasks.map(task => task.id));
  const removedTabs = new Set<string>();
  const nextEditors = editors.filter((editor) => {
    if (!editor.task?.id) return true;
    if (existingTaskIds.has(editor.task.id)) return true;
    const matchesScope = scope?.global
      ? true
      : scope?.conversationId
        ? editor.task.conversation_id === scope.conversationId || editor.owner.id === scope.conversationId
        : scope?.workspaceRoot
          ? workspaceRootsEqual(editor.task.workspace_root ?? editor.owner.workspaceRoot, scope.workspaceRoot)
          : false;
    if (!matchesScope) return true;
    removedTabs.add(`automation:${editor.id}`);
    return false;
  });
  if (nextEditors.length === editors.length) return;
  publish(nextEditors);
  const state = useAppStore.getState();
  if (removedTabs.has(state.rightStackTab)) {
    state.setRightStackTab("tasks");
  }
};

const schedulerChangeListeners = new Set<() => void>();
export const publishSchedulerChange = () => {
  schedulerChangeListeners.forEach(listener => listener());
};
export const subscribeSchedulerChanges = (listener: () => void) => {
  schedulerChangeListeners.add(listener);
  return () => { schedulerChangeListeners.delete(listener); };
};

// 49173 U4R8 / Sp2U. The sidebar, More and all history pages share one
// global inbox. Never project the current workspace's last run into it.
type UnreadRuns = ReadonlyMap<string, ReadonlySet<string>>;
let unreadRuns: UnreadRuns | null = null;
let inboxVersion = 0;
const inboxListeners = new Set<() => void>();
const getInbox = () => unreadRuns;
const publishInbox = (next: UnreadRuns | null) => {
  unreadRuns = next;
  inboxListeners.forEach(listener => listener());
};
async function refreshInbox() {
  const version = ++inboxVersion;
  try {
    const result = await sendClientCommandAwaitResult(
      { type: "scheduler.unread_counts", scheduler_scope: "global" }, "scheduler.unread_counts", { silent: true },
    );
    if (version !== inboxVersion || !commandResultSucceeded(result)) return;
    const rows = result.data?.unread_runs;
    if (!rows || typeof rows !== "object" || Array.isArray(rows)) return;
    const next = new Map<string, Set<string>>();
    for (const [taskId, ids] of Object.entries(rows)) {
      if (Array.isArray(ids) && ids.length) next.set(taskId, new Set(ids));
    }
    publishInbox(next);
  } catch {
    // Keep the last good snapshot. A reconnect, invalidation or poll retries.
  }
}

let stopInbox: (() => void) | undefined;
function subscribeInbox(listener: () => void) {
  inboxListeners.add(listener);
  if (!stopInbox) {
    const unsubscribe = subscribeSchedulerChanges(refreshInbox);
    const timer = window.setInterval(refreshInbox, 60_000);
    stopInbox = () => { unsubscribe(); window.clearInterval(timer); };
    void refreshInbox();
  }
  return () => {
    inboxListeners.delete(listener);
    if (!inboxListeners.size) {
      stopInbox?.();
      stopInbox = undefined;
      inboxVersion++;
      unreadRuns = null;
    }
  };
}
const inactiveInbox = () => () => {};
export const useAutomationInbox = (active: boolean) =>
  useSyncExternalStore(active ? subscribeInbox : inactiveInbox, getInbox);

type InboxWrite = Exclude<SchedulerInboxCommand, { type: "scheduler.unread_counts" }>;
async function writeInbox(command: InboxWrite, archived = false) {
  const before = unreadRuns;
  const optimistic = new Map(command.task_id ? before : null);
  if (command.type === "scheduler.set_run_read_state") {
    const ids = new Set(before?.get(command.task_id));
    if (command.is_read || archived) ids.delete(command.run_id);
    else ids.add(command.run_id);
    if (ids.size) optimistic.set(command.task_id, ids);
    else optimistic.delete(command.task_id);
  } else if (command.task_id) {
    optimistic.delete(command.task_id);
  }
  inboxVersion++;
  if (inboxListeners.size) publishInbox(optimistic);
  try {
    const result = await sendClientCommandAwaitResult(command, command.type, { silent: true });
    if (!commandResultSucceeded(result)) throw new Error(result.message);
    if (command.type === "scheduler.mark_all_runs_read" && command.task_id === undefined) {
      // Compatibility receipt for earlier builds. It never decides unread state.
      try { localStorage.setItem("minicode.automations.readAt", String(command.read_at)); } catch { /* storage restricted */ }
    }
    if (!result.data?.changed) publishSchedulerChange();
  } catch (error) {
    if (unreadRuns === optimistic) publishInbox(before);
    publishSchedulerChange();
    throw error;
  }
}

type InboxTask = Pick<ScheduledTaskEntry, "id" | "workspace_root">;
export function markAllAutomationsRead(task?: InboxTask) {
  const command = { type: "scheduler.mark_all_runs_read", scheduler_scope: "global", read_at: Date.now() } as const;
  return writeInbox(task ? { ...command, task_id: task.id, task_workspace_root: task.workspace_root ?? "" } : command);
}

export function setAutomationRunRead(task: InboxTask, runId: string, isRead: boolean, archived: boolean) {
  return writeInbox({ type: "scheduler.set_run_read_state", scheduler_scope: "global", task_id: task.id,
    task_workspace_root: task.workspace_root ?? "", run_id: runId, is_read: isRead }, archived);
}
