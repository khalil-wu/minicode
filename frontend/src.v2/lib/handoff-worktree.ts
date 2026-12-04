import { pushToast } from "../overlays/ToastContainer";
import type { HandoffWorktreeResult } from "./handoff-worktree-action";

const activeHandoffs = new Map<string, Promise<HandoffWorktreeResult>>();

export function handoffConversationWorktree(
  id: string,
  taskName: string,
  target: "local" | "worktree",
  options?: { throwOnError?: boolean },
): Promise<boolean> {
  let operation = activeHandoffs.get(id);
  if (!operation) {
    operation = import("./handoff-worktree-action")
      .then(({ runHandoff }) => runHandoff(id, taskName, target))
      .catch((error): HandoffWorktreeResult => {
        const message = error instanceof Error ? error.message : String(error);
        pushToast(message, "error", 6000);
        return { ok: false, error: message };
      })
      .finally(() => activeHandoffs.delete(id));
    activeHandoffs.set(id, operation);
  }
  return operation.then((result) => {
    if (!result.ok && !result.cancelled && options?.throwOnError) {
      throw new Error(result.error || "Worktree handoff failed");
    }
    return result.ok;
  });
}
