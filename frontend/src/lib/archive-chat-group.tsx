import { setConversationArchived } from "../chat/archive-conversation";
import { dispatchQueuedMessageHistory, recordAppUndo } from "../composer/queued-message-undo";
import { formatSourceMessage, getAppLocale, translateApp } from "../i18n";
import { showConfirm } from "../overlays/DialogService";
import { pushToast } from "../overlays/ToastContainer";
import { commandResultSucceeded } from "../protocol/ws-outbox";
import { isConversationRunning } from "../shell/session-status";
import { useAppStore } from "../stores";
import { archiveSchedules, archiveScope, watchArchiveSchedules } from "./archive-confirmation";

// Pe47.e4, L23R.P and cBUX.Q use pN9j.o. Each group starts only after the
// previous one succeeds. Only the original action absorbs per-row failures.
const ARCHIVE_BATCH_SIZE = 8;
async function runArchiveBatches(ids: readonly string[], execute: (id: string) => Promise<void>) {
  for (let offset = 0; offset < ids.length; offset += ARCHIVE_BATCH_SIZE) {
    await Promise.all(ids.slice(offset, offset + ARCHIVE_BATCH_SIZE).map(execute));
  }
}

/**
 * Codex 26.1218.102019 archive confirmation for grouped chats (project, custom
 * section, bulk-archive suggestion). Mirrors m5nC.r: the same dialog covers the
 * running-work and scheduled-task escalation, partial failures keep per-row
 * results, and one undo entry restores every archived chat.
 */
export type ArchiveGroupKind = "project" | "section" | "suggestion";

export interface ArchiveGroupRequest {
  kind: ArchiveGroupKind;
  label: string;
  ids: readonly string[];
  /** Suggested bulk archive: threads the title/subtitle through archiveSuggestion.*. */
  suggested?: boolean;
  /** Optional ownership guard (used while the dialog re-evaluates). */
  isCurrent?: () => boolean;
}

export interface ArchiveGroupOptions {
  isConnected: boolean;
  markPending?: (id: string, pending: boolean) => void;
}

export function hasRunningArchiveTargets(ids: readonly string[]): boolean {
  const live = useAppStore.getState();
  const activePromptIds = new Set<string>();
  for (const prompt of [live.pendingAskUser, ...live.askUserQueue, live.pendingDiffReview, ...live.diffReviewQueue, live.pendingApproval, ...live.approvalQueue]) {
    const id = prompt?.conversationId?.trim();
    if (id) activePromptIds.add(id);
  }
  for (const item of live.runtimeSession?.pending_approvals ?? []) {
    const id = String(item?.conversation_id || "").trim();
    if (id) activePromptIds.add(id);
  }
  for (const thread of live.conversations) {
    if (thread.sessionStatus === "running" || thread.sessionStatus === "waiting" || live.conversationHydration[thread.id]?.isHydrating) {
      activePromptIds.add(thread.id);
    }
  }
  return ids.some(id => activePromptIds.has(id) || isConversationRunning({
    conversationId: id,
    activeConversationId: live.conversationId,
    activeIsStreaming: live.isStreaming,
    conversationStreaming: live.conversationStreaming,
  }));
}

type ConfirmDialogOptions = Parameters<typeof showConfirm>[0];

export async function archiveChatGroup(request: ArchiveGroupRequest, options: ArchiveGroupOptions): Promise<boolean> {
  const ids = [...new Set(request.ids)];
  const count = ids.length;
  if (!count) return false;
  const locale = getAppLocale();
  const fm = (id: string, values?: Record<string, string | number>) => formatSourceMessage(locale, { id }, values);
  const scope = archiveScope();
  const isCurrent = () => scope === archiveScope() && (request.isCurrent ? request.isCurrent() : true);
  const archivedIds: string[] = [];
  let started = false;
  const hasRunning = () => hasRunningArchiveTargets(ids);
  const targetSchedules = (): boolean | null => {
    const inventory = archiveSchedules();
    return inventory ? ids.some(id => inventory.has(id)) : null;
  };
  let hasSchedules: boolean | null = options.isConnected ? targetSchedules() : false;
  const subscribe = (listener: () => void) => watchArchiveSchedules(() => {
    if (!started) listener();
  });
  const archiveOne = async (id: string) => {
    if (scope !== archiveScope()) throw new Error(translateApp("聊天操作未完成，请重试。"));
    options.markPending?.(id, true);
    try {
      const result = await setConversationArchived(id, true);
      if (!commandResultSucceeded(result)) throw new Error(result.message);
    } finally {
      options.markPending?.(id, false);
    }
  };
  const confirmOptionsFor = (runningNow: boolean, scheduledNow: boolean | null): ConfirmDialogOptions => {
    const groupLabel = request.label;
    let title: string;
    let subtitle: string;
    if (runningNow) {
      title = fm("sidebarElectron.archiveProjectThreads.confirmRunningTitle", { count });
      subtitle = fm(scheduledNow
        ? "sidebarElectron.archiveProjectThreads.confirmRunningScheduledSubtitle"
        : "sidebarElectron.archiveProjectThreads.confirmRunningSubtitle", { count });
    } else if (scheduledNow) {
      title = fm("sidebarElectron.archiveSelectedThreads.confirmScheduledTitle");
      subtitle = fm("sidebarElectron.archiveSelectedThreads.removeSchedulesWarning");
    } else {
      title = fm("sidebarElectron.archiveProjectThreads.confirmTitle", { count });
      subtitle = request.kind === "project"
        ? fm("sidebarElectron.archiveProjectThreads.confirmSubtitle", { projectLabel: groupLabel })
        : fm("sidebarElectron.archiveSelectedThreads.confirmSubtitle");
    }
    if (request.suggested) {
      title = runningNow
        ? fm("sidebarElectron.archiveSuggestion.stopAndArchiveTitle", { count, groupName: groupLabel })
        : fm("sidebarElectron.archiveSuggestion.scopeWarning", { count, groupName: groupLabel });
      if (!runningNow && !scheduledNow) {
        subtitle = fm("sidebarElectron.archiveSuggestion.restoreHint", { count });
      }
    }
    const note = scheduledNow === null
      ? fm("sidebarElectron.archiveSelectedThreads.possibleSchedulesWarning")
      : undefined;
    return {
      variant: "priority-archive",
      pendingLabel: fm("sidebarElectron.archiveProjectThreads.archiving"),
      title,
      message: note ? <>{subtitle}<span style={{ display: "block" }}>{note}</span></> : subtitle,
      confirmLabel: runningNow
        ? fm("sidebarElectron.archiveProjectThreads.confirmRunning")
        : scheduledNow
          ? fm("sidebarElectron.archiveSelectedThreads.confirmScheduled")
          : fm("sidebarElectron.archiveProjectThreads.confirm"),
      cancelLabel: fm("sidebarElectron.archiveProjectThreads.cancel"),
      danger: runningNow,
      onConfirm: async () => {
        if (!isCurrent() || (!runningNow && hasRunning())) return;
        if (scheduledNow === false && hasSchedules !== false) return false;
        started = true;
        await runArchiveBatches(ids, async id => {
          try {
            await archiveOne(id);
            archivedIds.push(id);
          } catch {
            // A transport or command failure only affects this row.
          }
        });
      },
    };
  };
  let confirmedRunning = hasRunning();
  while (true) {
    const dialogOptions = confirmOptionsFor(confirmedRunning, hasSchedules);
    const confirmed = await showConfirm({
      ...dialogOptions,
      subscribe,
      resolveOptions: () => {
        if (!started && !isCurrent()) return null;
        if (!started) hasSchedules = targetSchedules();
        if (hasRunning()) confirmedRunning = true;
        return confirmOptionsFor(confirmedRunning, hasSchedules);
      },
    });
    if (!confirmed) return false;
    if (started) break;
    if (!isCurrent()) return false;
    // A host that resolves confirmation without invoking onConfirm (mocked
    // dialogs, secondary hosts) still runs the confirmed archive once.
    await dialogOptions.onConfirm?.();
    break;
  }
  if (scope !== archiveScope()) return false;
  const archived = archivedIds.length;
  if (archived > 0) {
    recordAppUndo({
      ownerId: `batch-archive:${request.kind}:${archivedIds[0]}`,
      expiresAfterMs: 60_000,
      switchToOwnerOnRestore: false,
      undoToast: translateApp("聊天已恢复"),
      redoToast: null,
      undo: async () => {
        try {
          await runArchiveBatches(archivedIds, async id => {
            const result = await setConversationArchived(id, false, undefined, { restorePin: true });
            if (!commandResultSucceeded(result)) throw new Error(result.message);
          });
        } catch {
          throw new Error(translateApp("未成功恢复已归档的聊天"));
        }
      },
      redo: async () => {
        try {
          await runArchiveBatches(archivedIds, id => archiveOne(id));
        } catch {
          throw new Error(translateApp("归档聊天未成功"));
        }
      },
    });
  }
  const toastAction = archived > 0 ? {
    id: `undo-${request.kind}-archive`,
    label: locale === "en-US" ? "Undo" : "撤销",
    onClick: () => { dispatchQueuedMessageHistory("undo"); },
  } : undefined;
  const failed = count - archived;
  if (archived === count) {
    const message = request.kind === "section"
      ? fm("sidebarElectron.archiveCustomSectionChats.success", { count: archived })
      : fm("sidebarElectron.archiveProjectThreads.success", { count: archived });
    pushToast(message, "success", 5000, toastAction);
    return true;
  }
  if (archived > 0) {
    const message = request.kind === "section"
      ? fm("sidebarElectron.archiveCustomSectionChats.partialError", { projectLabel: request.label, successCount: archived, failedCount: failed })
      : request.kind === "project"
        ? fm("sidebarElectron.archiveProjectThreads.partialError", { projectLabel: request.label, successCount: archived, failedCount: failed })
        : fm("sidebarElectron.archiveSelectedThreads.partialError", { successCount: archived, failedCount: failed });
    pushToast(message, "error", 5000, toastAction);
    return true;
  }
  const message = request.kind === "project"
    ? fm("sidebarElectron.archiveProjectThreads.error", { projectLabel: request.label })
    : fm("sidebarElectron.archiveSelectedThreads.error");
  pushToast(message, "error");
  return false;
}
