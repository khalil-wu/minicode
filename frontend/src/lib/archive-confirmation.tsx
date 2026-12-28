import { archiveScope } from "../chat/archive-scope";
import { isSavedSideChat } from "../chat/active-conversation";
import { formatSourceMessage, formatSourceRichMessage, getAppLocale } from "../i18n";
import { showConfirm } from "../overlays/DialogService";
import { commandResultSucceeded, sendClientCommandAwaitResult } from "../protocol/ws-outbox";
import { isConversationRunning } from "../shell/session-status";
import { useAppStore } from "../stores";
import { subscribeSchedulerChanges } from "./automations-navigation";
import { executeArchiveWithUndo, isActiveArchiveTarget } from "./thread-undo";

// U4R8.P, LJc3.B — one host inventory per renderer. Keep only the names
// needed for archive warnings, never the active workspace's tasks or runs.
type ScheduleNames = Map<string, string[]>;
let schedules: { scope: string; names: ScheduleNames } | null = null;
export { archiveScope };
const listeners = new Set<() => void>();
let stopWatching: (() => void) | undefined;

export const archiveSchedules = () => schedules?.scope === archiveScope() ? schedules.names : null;

function startWatching() {
  let version = 0;
  const refresh = async () => {
    const request = ++version;
    schedules = null;
    listeners.forEach(listener => listener());
    if (!useAppStore.getState().isConnected) return;
    const scope = archiveScope();
    try {
      const result = await sendClientCommandAwaitResult(
        { type: "scheduler.list", scheduler_scope: "global" }, "scheduler.list", { silent: true },
      );
      if (version !== request || scope !== archiveScope()) return;
      const tasks = result.data?.tasks;
      if (!commandResultSucceeded(result) || !Array.isArray(tasks)) return;
      const names: ScheduleNames = new Map();
      for (const task of tasks) {
        if (task.kind !== "heartbeat" || !task.conversation_id) continue;
        const group = names.get(task.conversation_id) ?? [];
        group.push(typeof task.name === "string" ? task.name : ""); // Paused heartbeats are removed too.
        names.set(task.conversation_id, group);
      }
      schedules = { scope, names };
    } catch {
      // The unknown warning stays visible on failed or unreadable replies.
      return;
    }
    listeners.forEach(listener => listener());
  };
  const stopChanges = subscribeSchedulerChanges(refresh);
  const stopStore = useAppStore.subscribe((next, previous) => {
    if (next.isConnected !== previous.isConnected) void refresh();
  });
  const timer = window.setInterval(refresh, 60_000);
  void refresh();
  return () => { version++; schedules = null; window.clearInterval(timer); stopChanges(); stopStore(); };
}

// AppContent keeps a warm inventory, including for keyboard and native actions
// while the sidebar is hidden. An open dialog also observes live run changes.
export function watchArchiveSchedules(listener?: () => void) {
  const notify = listener ?? (() => {});
  listeners.add(notify);
  stopWatching ??= startWatching();
  const stopStore = listener && useAppStore.subscribe(listener);
  return () => {
    stopStore?.();
    listeners.delete(notify);
    if (!listeners.size) { stopWatching?.(); stopWatching = undefined; }
  };
}

function archiveWarning(id: string) {
  const state = useAppStore.getState();
  const owner = state.conversations.find(chat => chat.id === id);
  const running = state.sideChats[id]?.isStreaming === true || owner?.sessionStatus === "running" || owner?.sessionStatus === "waiting"
    || state.conversationHydration[id]?.isHydrating === true || isConversationRunning({
      conversationId: id, activeConversationId: state.conversationId, activeIsStreaming: state.isStreaming,
      conversationStreaming: state.conversationStreaming,
    });
  const inventory = archiveSchedules();
  return { running, unknown: !inventory, names: inventory?.get(id) ?? [] };
}

// ChatGPT 26.1218.51550, 509236.9d5822ab29.js, iFYo.P. The dialog closes
// before dispatch. Only a single nonblank automation name is emphasized.
function warningOptions({ running, unknown, names }: ReturnType<typeof archiveWarning>) {
  const locale = getAppLocale();
  const count = names.length;
  const format = (id: string) => formatSourceMessage(locale, { id }, { count });
  const subtitle = count === 1 && names[0].trim()
    ? formatSourceRichMessage(locale, { id: running ? "threadHeader.archiveConfirmRunningHeartbeatSubtitleNamed"
      : "threadHeader.archiveConfirmAttachedTaskNamed" }, { name: <strong key="automation-name">{names[0]}</strong> })
    : count ? format(running ? "threadHeader.archiveConfirmRunningScheduledTasks" : "threadHeader.archiveConfirmScheduledTasks")
    : format(running ? "threadHeader.archiveConfirmRunningSubtitle" : "threadHeader.archiveConfirmSubtitle");
  return {
    variant: "thread-archive" as const,
    initialFocus: "confirm" as const,
    title: format(running ? "threadHeader.archiveConfirmRunningTitle"
      : count ? "threadHeader.archiveConfirmScheduledTasksTitle" : "threadHeader.archiveConfirmTitle"),
    message: unknown ? <>{subtitle}<span style={{ display: "block" }}>{format("threadHeader.archiveConfirmPossibleTask")}</span></> : subtitle,
    confirmLabel: format(running ? "threadHeader.archiveConfirmRunningConfirm"
      : count ? "threadHeader.archiveConfirmHeartbeatConfirm" : "threadHeader.archiveConfirmConfirm"),
    cancelLabel: format("threadHeader.archiveConfirmCancel"),
    danger: running,
  };
}

const archiving = new Set<string>();
export async function archiveThreadWithConfirmation(
  id: string, onError: (message: string) => void, headerScope?: string,
) {
  // 663000.31b54be67e.js, nW. A header prompt belongs to the visible
  // thread and host. A sidebar action stays attached to its original row.
  const scope = headerScope ?? archiveScope();
  const isCurrentScope = () => scope === archiveScope();
  const canArchive = () => {
    const live = useAppStore.getState();
    if (!isCurrentScope() || (headerScope !== undefined && !isActiveArchiveTarget(id))) return false;
    const row = live.conversations.find(chat => chat.id === id);
    const side = live.sideChats[id];
    if (row?.archived || side?.archived) return false;
    return side || row?.conversationType === "side_chat" || row?.attachedToThreadId
      ? isSavedSideChat(row, side) : Boolean(row);
  };
  const key = JSON.stringify([scope, id]);
  if (archiving.has(key) || !canArchive()) return false;
  archiving.add(key);
  try {
    const warning = archiveWarning(id);
    if (warning.running || warning.names.length || warning.unknown) {
      const confirmed = await showConfirm({
        ...warningOptions(warning),
        subscribe: watchArchiveSchedules,
        resolveOptions: () => canArchive() ? warningOptions(archiveWarning(id)) : null,
      });
      if (!confirmed || !canArchive()) return false;
    }
    const result = await executeArchiveWithUndo({ conversationId: id, isCurrentScope, isSucceeded: commandResultSucceeded, onError });
    return Boolean(result && commandResultSucceeded(result));
  } finally {
    archiving.delete(key);
  }
}
