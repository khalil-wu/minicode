import { pushToast } from "../overlays/ToastContainer";
import type { HandoffWorktreeResult } from "./handoff-worktree-action";

interface ActiveHandoffEntry {
  result: Promise<HandoffWorktreeResult>;
  completed: Promise<boolean>;
}

const activeHandoffs = new Map<string, ActiveHandoffEntry>();

export function handoffConversationWorktree(
  id: string,
  taskName: string,
  target: "local" | "worktree",
  options?: { throwOnError?: boolean },
): Promise<boolean> {
  let entry = activeHandoffs.get(id);
  if (!entry) {
    const result = import("./handoff-worktree-action")
      .then(({ runHandoff }) => runHandoff(id, taskName, target))
      .catch((error): HandoffWorktreeResult => {
        const message = error instanceof Error ? error.message : String(error);
        pushToast(message, "error", 6000);
        return { ok: false, error: message };
      })
      .finally(() => activeHandoffs.delete(id));
    const completed = result.then((outcome) => Boolean(outcome?.ok));
    entry = { result, completed };
    activeHandoffs.set(id, entry);
  }
  if (options?.throwOnError) {
    return entry.result.then((outcome) => {
      if (!outcome?.ok && !outcome?.cancelled) {
        throw new Error(outcome?.error || "Worktree handoff failed");
      }
      return Boolean(outcome?.ok);
    });
  }
  return entry.completed;
}
