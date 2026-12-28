import { useEffect, useMemo, useRef } from "react";
import { summarizeTurnDiff } from "../lib/turn-diff";
import { useAppStore } from "../stores";
import { initialDiffReviewPatch } from "./diff-review-state";
import { loadMessageTurnDiff } from "./load-message-turn-diff";
import { pushToast } from "../overlays/ToastContainer";
import type { AppStore, DiffReviewState, TurnDiffState } from "../stores/types";
import type { TurnDiffSummary } from "../lib/turn-diff";

function selectLatestTurnDiff(state: AppStore): TurnDiffState | undefined {
  const diff = state.conversationId ? state.turnDiffs[state.conversationId] : undefined;
  if (!diff || diff.threadId !== state.conversationId) return undefined;
  for (let index = state.messages.length - 1; index >= 0; index -= 1) {
    const message = state.messages[index];
    if (message.role !== "assistant") continue;
    return message.turnId === diff.turnId && (!diff.messageId || message.id === diff.messageId)
      ? diff : undefined;
  }
  return undefined;
}

export function useTurnChanges(previewReturnTarget?: DiffReviewState["previewReturnTarget"]) {
  const pending = useRef<AbortController | null>(null);
  const conversationId = useAppStore((state) => state.conversationId);
  const turnDiff = useAppStore(selectLatestTurnDiff);
  const isTurnInProgress = useAppStore((state) => Boolean(state.isStreaming
    && turnDiff && selectLatestTurnDiff(state) === turnDiff
    && state.messages.some((message) => message.role === "assistant"
      && message.turnId === turnDiff.turnId
      && (!turnDiff.messageId || message.id === turnDiff.messageId)
      && (message.isStreaming || message.isThinkingStreaming))));
  const summary = useMemo(() => summarizeTurnDiff(turnDiff), [turnDiff]);
  useEffect(() => () => { pending.current?.abort(); pending.current = null; }, [conversationId, turnDiff?.turnId]);

  const showReview = (ownedDiff: TurnDiffState, loadedSummary: TurnDiffSummary, path?: string) => {
    const selectedPath = path ?? loadedSummary.files[0].path;
    const store = useAppStore.getState();
    if (selectLatestTurnDiff(store) !== ownedDiff) return;
    useAppStore.setState({ gitReviewRequest: null });
    store.setDiffReviewState({
      requestId: `turn-summary-${ownedDiff.turnId}`,
      conversationId: ownedDiff.threadId,
      turnId: ownedDiff.turnId,
      messageId: ownedDiff.messageId,
      toolName: ownedDiff.source === "workspace_snapshot" ? "工作区比较" : "本轮修改",
      truncated: ownedDiff.truncated,
      diff: initialDiffReviewPatch(loadedSummary.files, selectedPath, store.workingDirectory),
      files: loadedSummary.files,
      selectedPath,
      status: "viewing",
      mode: "view",
      fileDecisions: {},
      lineComments: [],
      ...(previewReturnTarget ? { previewReturnTarget } : {}),
    });
    store.setRightStackTab("diff");
  };

  const openReview = (path?: string) => {
    if (!summary || !turnDiff) return;
    if (!turnDiff.deferred) { showReview(turnDiff, summary, path); return; }
    if (!turnDiff.messageId || pending.current) return;
    const request = new AbortController();
    pending.current = request;
    void loadMessageTurnDiff({ conversationId: turnDiff.threadId, messageId: turnDiff.messageId,
      turnId: turnDiff.turnId, revision: turnDiff.revision }, request.signal).then((loaded) => {
      const loadedSummary = summarizeTurnDiff(loaded);
      if (loaded && loadedSummary && !request.signal.aborted) showReview(loaded, loadedSummary, path);
    }).catch((error: unknown) => {
      if (!request.signal.aborted) pushToast(error instanceof Error ? error.message : "无法加载历史差异", "error");
    }).finally(() => { if (pending.current === request) pending.current = null; });
  };

  return { summary, openReview, isTurnInProgress };
}
