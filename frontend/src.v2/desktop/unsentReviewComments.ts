import { readDiffCommentState, subscribeDiffComments } from "../lib/diff-comment-storage";
import { useAppStore } from "../stores";
import { desktop, runtime, subscribeRuntimeUpdates } from "./runtime";

/** The main process owns one close guard per window. Keep local reviews pending across thread switches. */
export function attachUnsentReviewComments() {
  const send = desktop()?.appHost?.setUnsentReviewComments;
  if (!send || runtime()?.windowKind === "mini-quick-chat") return;

  const localThreads = new Set<string>();
  const pending = new Map<string, { count: number; saved: string }>();
  let last: { count: number; conversationId: string } | undefined;
  let retry: number | undefined;
  let disposed = false;

  function refresh(scope: string) {
    const reviews = readDiffCommentState(scope).comments.filter(comment => comment.localGitReviewDraft === true);
    // A native close approval belongs to one saved snapshot. Compare locally
    // so neither review text nor file names travel through the count IPC.
    const saved = reviews.length ? JSON.stringify(reviews) : undefined;
    if (pending.get(scope)?.saved === saved) return;
    if (saved) pending.set(scope, { count: reviews.length, saved });
    else pending.delete(scope);
    last = undefined;
  }

  function publish(allowRetry = true) {
    const count = [...pending.values()].reduce((sum, value) => sum + value.count, 0);
    const conversationId = pending.size === 1 ? pending.keys().next().value! : "";
    if (last?.count === count && last.conversationId === conversationId) return;
    window.clearTimeout(retry);
    const snapshot = { count, conversationId };
    last = snapshot;
    const failed = () => {
      if (disposed || last !== snapshot) return;
      last = undefined;
      if (allowRetry) retry = window.setTimeout(() => publish(false), 300);
    };
    try { void send!(snapshot).catch(failed); } catch { failed(); }
  }

  function onConversation() {
    const id = useAppStore.getState().conversationId;
    if (id && !runtime()?.remoteHost) {
      localThreads.add(id);
      refresh(id);
    }
    publish();
  }
  const stopComments = subscribeDiffComments(scope => {
    if (scope === undefined) localThreads.forEach(refresh);
    else if (localThreads.has(scope)) refresh(scope);
    else return;
    publish();
  });
  const stopConversation = useAppStore.subscribe((next, prev) => {
    if (next.conversationId !== prev.conversationId) onConversation();
  });
  const stopRuntime = subscribeRuntimeUpdates(onConversation);
  onConversation();
  return () => {
    disposed = true;
    window.clearTimeout(retry);
    stopComments();
    stopConversation();
    stopRuntime();
  };
}
