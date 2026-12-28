/* @vitest-environment jsdom */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { applyAuthoritativeTurnDiff, summarizeTurnDiff } from "./turn-diff";
import type { ChatMessage, TurnDiffState } from "../stores/types";
import { useAppStore } from "../stores";
import { handleDiffEvent } from "../chat/diff-events";
import { projectMessagesToTurns } from "../chat/chat-surface-state";
import type { ChatTurnState, DiffCellState, StatusNoticeCellState } from "../chat/cells/cell-types";
import type { ServerEvent } from "../protocol/events";

vi.mock("../overlays/ToastContainer", () => ({ pushToast: vi.fn() }));

const patch = (path = "main.ts", added = "after") =>
  `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-before\n+${added}\n`;
const state = (overrides: Partial<TurnDiffState> = {}): TurnDiffState => ({
  threadId: "thread", turnId: "turn", messageId: "answer", diff: patch(), revision: 1, updatedAt: 10, ...overrides,
});
const notice: StatusNoticeCellState = { kind: "status_notice", id: "receipt", tone: "info", title: "Read completed", createdAt: 1 };
const fallback = (overrides: Partial<DiffCellState> = {}): DiffCellState => ({
  kind: "diff", id: "tool-diff", status: "updated", collapsed: false, createdAt: 7, toolCallCount: 3,
  files: [{ path: "fallback.ts", patch: patch("fallback.ts"), additions: 1, deletions: 1 }],
  summary: { added: 1, deleted: 1, modifiedFiles: 1 }, ...overrides,
});
const turn = (committedCells: ChatTurnState["committedCells"]): ChatTurnState => ({
  id: "answer", turnId: "turn", userCell: null, committedCells, activeCell: null, finalAnswerCell: null, status: "completed",
});
const message = (id: string, content: string): ChatMessage => ({ id, role: "user", content, artifacts: [], timestamp: 1 });
const ownerRows = (owner: string) => {
  const store = useAppStore.getState();
  return owner === store.conversationId ? store.messages
    : store.sideChats[owner]?.messages ?? store.conversationMessages[owner];
};
const projectOwner = (owner: string) => {
  const store = useAppStore.getState();
  const streaming = owner === store.conversationId ? store.isStreaming
    : store.sideChats[owner]?.isStreaming ?? store.conversationStreaming[owner];
  const projected = projectMessagesToTurns(ownerRows(owner), streaming, "/workspace");
  return { projected, overlaid: applyAuthoritativeTurnDiff(projected, store.turnDiffs[owner]) };
};

beforeEach(() => {
  useAppStore.setState({
    conversationId: "active", messages: [message("active-user", "Active question")], isStreaming: false,
    conversationMessages: {}, conversationStreaming: {}, sideChats: {}, turnDiffs: {},
    workingDirectory: "/workspace", draft: "Unsent active draft", pendingConversationSwitchId: null, pendingConversationCreateId: null,
  });
});
afterEach(() => vi.restoreAllMocks());

it("reuses one diff summary across unrelated text deltas and recomputes a new diff revision", () => {
  const diff = "diff --git a/main.ts b/main.ts\n--- a/main.ts\n+++ b/main.ts\n@@ -1 +1 @@\n-before\n+after\n";
  const state: TurnDiffState = { threadId: "thread", turnId: "turn", updatedAt: 1, diff };
  const first = summarizeTurnDiff(state);
  for (let index = 0; index < 1000; index++) expect(summarizeTurnDiff(state)).toBe(first);
  expect(first).toMatchObject({ additions: 1, deletions: 1 });
  expect(summarizeTurnDiff({ ...state, updatedAt: 2, diff: diff + "+another\n" })).not.toBe(first);
});

it.each(["main", "hidden", "side"] as const)("keeps a completed %s owner diff stable through the next real store text stream", (location) => {
  const owner = location === "main" ? "active" : `${location}-owner`;
  const activeMessages = useAppStore.getState().messages;
  const peerDiff = state({ threadId: "peer", diff: patch("peer.ts") });
  useAppStore.setState({ turnDiffs: { peer: peerDiff } });
  let editedId = "edited-answer";
  if (location === "main") {
    useAppStore.getState().sendMessage("Edit main.ts");
    editedId = ownerRows(owner).at(-1)!.id;
  } else if (location === "side") {
    useAppStore.getState().ensureSideChat(owner);
    useAppStore.getState().startSideChatMessage(owner, "Edit main.ts", { assistantMessageId: editedId, userMessageId: "edited-user" });
  } else {
    useAppStore.setState({ conversationMessages: { [owner]: [message("edited-user", "Edit main.ts")] } });
    useAppStore.getState().resumeStreaming(owner, [], editedId, "edited-turn");
  }
  useAppStore.getState().bindStreamingTurn(owner, editedId, "edited-turn", 1);
  useAppStore.getState().appendToolCallBlock({ id: "read-main", name: "read_file", args: { file_path: "main.ts" },
    status: "success", outputPreview: "before", startedAt: 1, finishedAt: 2 }, owner, editedId);
  handleDiffEvent({ type: "turn.diff.updated", conversation_id: owner, thread_id: owner,
    turn_id: "edited-turn", message_id: editedId, revision: 1, diff: patch() } as ServerEvent);
  const diff = useAppStore.getState().turnDiffs[owner];
  expect(ownerRows(owner).find(message => message.id === editedId)!.turnDiff).toBe(diff);
  useAppStore.getState().completeAgentMessage({ id: "edited-text", text: "Edited main.ts", source: "model_final", status: "completed" }, owner, undefined, editedId);
  useAppStore.getState().finishStreaming(owner, undefined, "completed", editedId);
  const completed = projectOwner(owner);
  expect(completed.overlaid).toBe(completed.projected);
  const edited = completed.overlaid.find(turn => turn.id === editedId)!;
  expect(edited.committedCells.at(-1)).toMatchObject({ kind: "diff", files: [{ path: "main.ts" }], summary: { added: 1, deleted: 1 } });

  let nextId = "next-answer";
  if (location === "main") {
    useAppStore.getState().sendMessage("Explain the change");
    nextId = ownerRows(owner).at(-1)!.id;
  } else if (location === "side") {
    useAppStore.getState().startSideChatMessage(owner, "Explain the change", { assistantMessageId: nextId, userMessageId: "next-user" });
  } else {
    useAppStore.getState().resumeStreaming(owner, [], nextId, "next-turn");
  }
  useAppStore.getState().bindStreamingTurn(owner, nextId, "next-turn", 3);
  useAppStore.getState().startAgentMessage("next-text", owner, nextId, "model_final");
  for (let frame = 0; frame < 64; frame++) {
    useAppStore.getState().appendAgentMessageDelta("next-text", ` token${frame}`, owner, nextId);
    const { projected, overlaid } = projectOwner(owner);
    expect(overlaid).toBe(projected);
    expect(overlaid.find(turn => turn.id === editedId)).toBe(edited);
    expect(overlaid.at(-1)!.activeCell).toMatchObject({ kind: "streaming_assistant_tail", partialMarkdown: expect.stringContaining(`token${frame}`) });
  }
  useAppStore.getState().completeAgentMessage({ id: "next-text", text: "Final explanation", source: "model_final", status: "completed" }, owner, undefined, nextId);
  useAppStore.getState().finishStreaming(owner, undefined, "completed", nextId);
  const settled = projectOwner(owner);
  expect(settled.overlaid).toBe(settled.projected);
  expect(settled.overlaid.find(turn => turn.id === editedId)).toBe(edited);
  expect(settled.overlaid.at(-1)!.finalAnswerCell?.markdownSource).toBe("Final explanation");
  expect(useAppStore.getState().turnDiffs[owner]).toBe(diff);
  expect(useAppStore.getState().turnDiffs.peer).toBe(peerDiff);
  expect(useAppStore.getState().draft).toBe("Unsent active draft");
  if (location !== "main") expect(useAppStore.getState().messages).toBe(activeMessages);
});

it("reuses source cell derivation while retaining the caller's changed turn fields", () => {
  const source = turn([notice, fallback()]);
  const diff = state();
  const first = applyAuthoritativeTurnDiff([source], diff)[0];
  const updated: ChatTurnState = { ...source, status: "streaming", resourceKey: {},
    activeCell: { kind: "streaming_assistant_tail", id: "tail", partialMarkdown: "latest", updatedAt: 20 },
    finalAnswerCell: { kind: "assistant_markdown", id: "final", markdownSource: "new final", phase: "final", copyable: true, createdAt: 21 },
    workItems: [{ kind: "process", id: "process", cells: [notice] }],
    usage: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 }, startedAt: 2, completedAt: 21, durationMs: 19,
  };
  const next = applyAuthoritativeTurnDiff([updated], diff)[0];
  expect(next.committedCells).toBe(first.committedCells);
  for (const key of ["activeCell", "finalAnswerCell", "resourceKey", "workItems", "usage", "startedAt", "completedAt", "durationMs", "status"] as const) {
    expect(next[key]).toBe(updated[key]);
  }
  const overlaid = [next];
  expect(applyAuthoritativeTurnDiff(overlaid, diff)).toBe(overlaid);
});

it("updates new diff revisions and new source receipts without retaining stale fallback metadata", () => {
  const diff = state();
  const first = applyAuthoritativeTurnDiff([turn([notice, fallback()])], diff)[0];
  const revision = state({ revision: 2, updatedAt: 30, diff: patch("renamed.ts", "latest") });
  const revised = applyAuthoritativeTurnDiff([first], revision)[0];
  expect(revised.committedCells).not.toBe(first.committedCells);
  expect(revised.committedCells.at(-1)).toMatchObject({ files: [{ path: "renamed.ts", patch: revision.diff }], toolCallCount: 3, createdAt: 7 });
  const updatedNotice = { ...notice, title: "Later read completed" };
  const changed = applyAuthoritativeTurnDiff([turn([updatedNotice, fallback({ toolCallCount: 9, createdAt: 17 })])], diff)[0];
  expect(changed.committedCells).not.toBe(first.committedCells);
  expect(changed.committedCells[0]).toBe(updatedNotice);
  expect(changed.committedCells.at(-1)).toMatchObject({ toolCallCount: 9, createdAt: 17 });
  expect(first.committedCells.at(-1)).toMatchObject({ files: [{ path: "main.ts" }], toolCallCount: 3, createdAt: 7 });
  const turns = [revised];
  expect(applyAuthoritativeTurnDiff(turns, revision)).toBe(turns);
});

it("retracts an exact empty diff once while preserving unrelated receipts", () => {
  const first = applyAuthoritativeTurnDiff([turn([notice, fallback()])], state())[0];
  const empty = state({ diff: "", revision: 2 });
  const retracted = applyAuthoritativeTurnDiff([first], empty);
  expect(retracted[0].committedCells).toEqual([notice]);
  expect(retracted[0].committedCells[0]).toBe(notice);
  expect(applyAuthoritativeTurnDiff(retracted, empty)).toBe(retracted);
  expect(applyAuthoritativeTurnDiff(retracted, state({ diff: "", revision: 3 }))).toBe(retracted);
});

it("keeps unavailable aggregate evidence historical without recopying it or no-diff turns", () => {
  const historical = fallback({ id: "already-historical", historical: true });
  const source = turn([notice, fallback(), historical]);
  const unavailable = state({ diff: null });
  const first = applyAuthoritativeTurnDiff([source], unavailable);
  expect(first[0].committedCells[0]).toBe(notice);
  expect(first[0].committedCells[1]).toMatchObject({ historical: true, toolCallCount: 3, createdAt: 7 });
  expect(first[0].committedCells[2]).toBe(historical);
  expect(source.committedCells[1]).not.toHaveProperty("historical");
  expect(applyAuthoritativeTurnDiff(first, unavailable)).toBe(first);
  expect(applyAuthoritativeTurnDiff(first, state({ diff: null, revision: 2 }))).toBe(first);
  const noDiff = [turn([notice])];
  expect(applyAuthoritativeTurnDiff(noDiff, unavailable)).toBe(noDiff);
});

it("preserves deferred diff ownership, file summary, truncation and first receipt metadata", () => {
  const deferred = state({ diff: null, deferred: true, source: "journal", revision: 7, truncated: true,
    files: [{ path: "new.ts", oldPath: "old.ts", additions: 250, deletions: 1 }],
  });
  const first = applyAuthoritativeTurnDiff([turn([notice, fallback()])], deferred);
  expect(first[0].committedCells.at(-1)).toMatchObject({ kind: "diff", source: "journal", truncated: true,
    deferredDiff: { conversationId: "thread", messageId: "answer", turnId: "turn", revision: 7 },
    files: [{ path: "new.ts", oldPath: "old.ts", additions: 250, deletions: 1, changeType: "renamed", isLarge: true, isTruncated: true }],
    summary: { added: 250, deleted: 1, modifiedFiles: 1 }, toolCallCount: 3, createdAt: 7,
  });
  expect(applyAuthoritativeTurnDiff(first, deferred)).toBe(first);
  const revision = { ...deferred, revision: 8, files: [{ path: "next.ts", additions: 2, deletions: 0 }] };
  const next = applyAuthoritativeTurnDiff(first, revision);
  expect(next[0].committedCells.at(-1)).toMatchObject({ files: [{ path: "next.ts" }], deferredDiff: { revision: 8 } });
});

it("matches turn and message owners before applying a diff and separates equal ids under different diff states", () => {
  const source = turn([notice]);
  const turns = [source];
  expect(applyAuthoritativeTurnDiff(turns, undefined)).toBe(turns);
  expect(applyAuthoritativeTurnDiff(turns, state({ turnId: "another-turn" }))).toBe(turns);
  expect(applyAuthoritativeTurnDiff(turns, state({ messageId: "another-answer" }))).toBe(turns);
  const first = applyAuthoritativeTurnDiff(turns, state())[0];
  const peer = applyAuthoritativeTurnDiff(turns, state({ threadId: "peer", diff: patch("peer.ts") }))[0];
  expect(first.committedCells.at(-1)).toMatchObject({ files: [{ path: "main.ts" }], createdAt: 10 });
  expect(peer.committedCells.at(-1)).toMatchObject({ files: [{ path: "peer.ts" }], createdAt: 10 });
  expect(peer.committedCells).not.toBe(first.committedCells);
});
