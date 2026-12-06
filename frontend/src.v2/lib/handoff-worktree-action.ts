import { commandResultSucceeded, LONG_COMMAND_RESULT_TIMEOUT_MS, sendClientCommandAwaitResult } from "../protocol/ws-outbox";
import type { ClientCommand } from "../protocol/events";
import { pushToast } from "../overlays/ToastContainer";
import { desktop, isDesktop } from "../desktop/runtime";
import { getAppLocale } from "../i18n";
import type { HandoffPreflightPayload } from "../overlays/ThreadHandoffModal";
import { clearBackgroundHandoffTask, setBackgroundHandoffTask } from "./thread-handoff-state";

export interface HandoffWorktreeResult {
  ok: boolean;
  cancelled?: boolean;
  error?: string;
}

export async function runHandoff(id: string, taskName: string, target: "local" | "worktree"): Promise<HandoffWorktreeResult> {
  const request = async (command: ClientCommand) => {
    const result = await sendClientCommandAwaitResult(command, command.type, { silent: true, timeoutMs: LONG_COMMAND_RESULT_TIMEOUT_MS });
    if (!commandResultSucceeded(result)) throw new Error(result.message);
    return result;
  };

  const initial = await request({ type: "conversation.worktree.handoff.preflight", conversation_id: id, target });
  const initialData = (initial.data ?? {}) as HandoffPreflightPayload;
  const initialChecks = Array.isArray(initialData.checks) ? initialData.checks : [];
  const blockingChecks = initialChecks.filter((check) => check.severity === "blocking");
  const hasOnlyDirtyBlock = !initialData.allowed
    && blockingChecks.length > 0
    && blockingChecks.every((check) => check.code === "source.dirty");

  if (!initialData.allowed && !hasOnlyDirtyBlock) {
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
        const message = completed.message || (getAppLocale() === "en-US" ? "Worktree handoff did not complete." : "工作树移交未完成");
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
    pushToast(finalResult.message, finalResult.ok ? "success" : "warning", 5000);
    if (isDesktop() && typeof desktop()?.notify === "function") {
      void desktop()!.notify({
        kind: "completion",
        title: getAppLocale() === "en-US" ? "Workspace handoff finished" : "工作区移交完成",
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
    pushToast(outcome.message || "", "success", 5000);
    return { ok: true };
  }
  if (outcome.message) {
    pushToast(outcome.message, "error", 6000);
  }
  return {
    ok: false,
    error: outcome.error || outcome.message || (getAppLocale() === "en-US" ? "Worktree handoff did not complete." : "工作树移交未完成"),
  };
}
