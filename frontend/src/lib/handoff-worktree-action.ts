import { commandResultSucceeded, LONG_COMMAND_RESULT_TIMEOUT_MS, sendClientCommandAwaitResult } from "../protocol/ws-outbox";
import type { ClientCommand } from "../protocol/events";
import { pushToast } from "../overlays/ToastContainer";
import { desktop, isDesktop } from "../desktop/runtime";
import { formatSourceMessage, getAppLocale } from "../i18n";
import type { HandoffPreflightPayload } from "../overlays/ThreadHandoffModal";
import { useAppStore } from "../stores";
import { buildInterruptCommand } from "./interrupt-command";
import { clearBackgroundHandoffTask, setBackgroundHandoffTask } from "./thread-handoff-state";

export interface HandoffWorktreeResult {
  ok: boolean;
  cancelled?: boolean;
  error?: string;
}

const sourceMessage = (id: string, defaultMessage: string, values?: Record<string, string>): string =>
  formatSourceMessage(getAppLocale(), { id, defaultMessage }, values);

export async function runHandoff(id: string, taskName: string, target: "local" | "worktree"): Promise<HandoffWorktreeResult> {
  const request = async (command: ClientCommand) => {
    const result = await sendClientCommandAwaitResult(command, command.type, { silent: true, timeoutMs: LONG_COMMAND_RESULT_TIMEOUT_MS });
    if (!commandResultSucceeded(result)) throw new Error(result.message);
    return result;
  };
  const successToast = (target === "worktree"
    ? sourceMessage("localConversation.threadHandoff.toast.success.worktree", "Moved chat to worktree")
    : sourceMessage("localConversation.threadHandoff.toast.success.local", "Moved chat to local workspace"));
  const failureToast = sourceMessage("localConversation.threadHandoff.toast.error", "Chat handoff failed");

  const initial = await request({ type: "conversation.worktree.handoff.preflight", conversation_id: id, target });
  const initialData = (initial.data ?? {}) as HandoffPreflightPayload;
  const initialChecks = Array.isArray(initialData.checks) ? initialData.checks : [];
  const blockingChecks = initialChecks.filter((check) => check.severity === "blocking");
  // Codex lets the user confirm a running chat with runningWarning; the turn
  // is interrupted after confirmation. Keep the modal reachable for turn.running.
  const hasOnlyConfirmableBlock = !initialData.allowed
    && blockingChecks.length > 0
    && blockingChecks.every((check) => check.code === "source.dirty" || check.code === "turn.running");

  if (!initialData.allowed && !hasOnlyConfirmableBlock) {
    const nonDirtyBlocking = blockingChecks.filter((check) => check.code !== "source.dirty");
    const blockingMessage = (nonDirtyBlocking.length > 0 ? nonDirtyBlocking : blockingChecks)
      .map((check) => check.message)
      .join("\n") || initial.message;
    pushToast(blockingMessage, "warning", 6000);
    return { ok: false, error: blockingMessage };
  }

  const executeRef: { current: Promise<{ ok: boolean; message: string; recoveryRequired?: boolean }> | null } = { current: null };
  const { openThreadHandoffModal } = await import("../overlays/ThreadHandoffModal");

  const outcome = await openThreadHandoffModal({
    conversationId: id,
    taskName,
    initialTarget: target,
    initialPreflight: initialData,
    initialPreflightMessage: initial.message,
    onPreflight: async ({ target: nextTarget, dirtyAction, localBranch, branchName, existingWorktreePath }) => {
      const response = await request({
        type: "conversation.worktree.handoff.preflight",
        conversation_id: id,
        target: nextTarget,
        ...(dirtyAction ? { dirty_action: dirtyAction } : {}),
        ...(localBranch ? { local_branch: localBranch } : {}),
        ...(branchName ? { branch_name: branchName } : {}),
        ...(existingWorktreePath ? { existing_worktree_path: existingWorktreePath } : {}),
      } as ClientCommand);
      return {
        data: (response.data ?? {}) as HandoffPreflightPayload,
        message: response.message,
      };
    },
    onInterruptRunningTurn: async () => {
      const command = buildInterruptCommand(useAppStore.getState(), id);
      try {
        const result = await sendClientCommandAwaitResult(command, "interrupt", { silent: true });
        return { ok: commandResultSucceeded(result), message: result.message };
      } catch (error) {
        return { ok: false, message: error instanceof Error ? error.message : String(error) };
      }
    },
    onExecute: async ({ target: nextTarget, fingerprint, dirtyAction, localBranch, reuseBranch, branchName, existingWorktreePath }) => {
      executeRef.current = (async () => {
        const completed = await request({
          type: "conversation.worktree.handoff.execute",
          conversation_id: id,
          target: nextTarget,
          fingerprint,
          dirty_action: dirtyAction,
          ...(reuseBranch && localBranch ? { local_branch: localBranch } : {}),
          ...(branchName ? { branch_name: branchName } : {}),
          ...(existingWorktreePath ? { existing_worktree_path: existingWorktreePath } : {}),
        } as ClientCommand);
        const ok = Boolean(completed.data?.completed && completed.level !== "warning");
        const message = completed.message || failureToast;
        return {
          ok,
          message,
          recoveryRequired: Boolean(completed.data?.recovery_required),
        };
      })();
      return executeRef.current;
    },
  });

  if (outcome.backgrounded && executeRef.current) {
    const finalResult = await executeRef.current;
    pushToast(finalResult.ok ? successToast : (finalResult.message || failureToast), finalResult.ok ? "success" : "warning", 5000);
    if (isDesktop() && typeof desktop()?.notify === "function") {
      void desktop()!.notify({
        kind: "completion",
        title: finalResult.ok ? successToast : failureToast,
        body: finalResult.message,
        target: { kind: "conversation", conversationId: id },
      }).catch(() => {});
    }
    setBackgroundHandoffTask({
      conversationId: id,
      taskName,
      target,
      status: finalResult.ok ? "completed" : "failed",
      steps: [],
      message: finalResult.message,
      updatedAt: Date.now(),
    });
    window.setTimeout(() => clearBackgroundHandoffTask(id), 8000);
    return finalResult.ok ? { ok: true } : { ok: false, error: finalResult.message };
  }

  if (outcome.cancelled) {
    return { ok: false, cancelled: true };
  }
  if (outcome.ok) {
    pushToast(successToast, "success", 5000);
    return { ok: true };
  }
  if (outcome.message) {
    pushToast(outcome.message, "error", 6000);
  }
  return {
    ok: false,
    error: outcome.error || outcome.message || failureToast,
  };
}
