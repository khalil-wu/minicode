/* @vitest-environment jsdom */
import { beforeEach, describe, expect, it } from "vitest";
import type { ChatMessage, ContentBlock, TurnDiffState } from "../stores/types";
import { useAppStore } from "../stores";
import { getToolCallsFromMessage } from "../lib/content-blocks";
import {
  inheritMessageTopology, messageCollectionUpdate, messageTopologyKey,
  recordStreamingTextUpdate, streamingMessageUpdate,
} from "../lib/message-changes";
import { projectChatTurnToAgentLoop } from "../agent-loop/projection/project-turn";
import { createRecentTurnProjectionCache, projectMessagesToTurns, projectRecentMessagesToTurns } from "./chat-surface-state";

const user = (id: string, content = id): ChatMessage => ({ id, role: "user", content, artifacts: [], timestamp: 1 });
const assistant = (id: string, content = "seed", live = true): ChatMessage => ({
  id, role: "assistant", content: "", artifacts: [], timestamp: 1, turnId: `turn-${id}`, isStreaming: live,
  blocks: [{ type: "text", itemId: `${id}-text`, content, source: "model_final",
    status: live ? "in_progress" : "completed", isStreaming: live }],
});
const appendText = (messages: ChatMessage[], index: number, delta: string): ChatMessage[] => {
  const previous = messages[index];
  const blockIndex = previous.blocks!.length - 1;
  const block = previous.blocks![blockIndex] as Extract<ContentBlock, { type: "text" }>;
  const nextMessage = { ...previous, blocks: [...previous.blocks!.slice(0, blockIndex), { ...block, content: block.content + delta }] };
  recordStreamingTextUpdate(previous, nextMessage, blockIndex);
  const next = messages.slice();
  next[index] = nextMessage;
  inheritMessageTopology(messages, next, index);
  return next;
};

beforeEach(() => {
  useAppStore.setState({
    conversationId: "active", messages: [user("active-user")], isStreaming: false,
    conversationMessages: {}, conversationStreaming: {}, sideChats: {}, turnDiffs: {}, pendingProviderProgress: {},
    draft: "Unsent original draft", pendingConversationSwitchId: null, pendingConversationCreateId: null,
  });
});

describe("immutable history projection", () => {
  it("does not read unchanged historical rows during 64 full-history text updates", () => {
    const history = Array.from({ length: 160 }, (_, index) => [user(`user-${index}`), assistant(`answer-${index}`, `answer ${index}`, false)]).flat();
    const base = [...history, user("latest-user"), assistant("latest")];
    const initial = projectMessagesToTurns(base, true, "/workspace");
    let historicalReads = 0;
    for (const message of history) {
      const role = message.role;
      Object.defineProperty(message, "role", { get: () => { historicalReads += 1; return role; } });
    }
    let messages = base;
    for (let frame = 0; frame < 64; frame++) {
      messages = appendText(messages, messages.length - 1, ` token${frame}`);
      const turns = projectMessagesToTurns(messages, true, "/workspace");
      expect(turns.slice(0, -1)).toEqual(initial.slice(0, -1));
      expect(turns[0]).toBe(initial[0]);
      expect(turns.at(-1)?.activeCell).toMatchObject({ partialMarkdown: expect.stringContaining(`token${frame}`) });
    }
    expect(historicalReads).toBe(0);
    expect(messageCollectionUpdate(messages)?.base).toBe(base);
  });

  it("retains every changed assistant and renders an older skipped snapshot with its own content", () => {
    const base = [user("user-a"), assistant("answer-a", "first"), user("user-b"), assistant("answer-b", "second")];
    projectMessagesToTurns(base, true);
    const first = appendText(base, 1, " A");
    const second = appendText(first, 3, " B");
    const third = appendText(second, 1, " C");
    expect(messageCollectionUpdate(third)?.base).toBe(base);
    expect([...messageCollectionUpdate(third)!.indices]).toEqual([1, 3]);
    const latest = projectMessagesToTurns(third, true);
    expect(latest[0].activeCell).toMatchObject({ partialMarkdown: "first A C" });
    expect(latest[1].activeCell).toMatchObject({ partialMarkdown: "second B" });
    const skipped = projectMessagesToTurns(first, true);
    expect(skipped[0].activeCell).toMatchObject({ partialMarkdown: "first A" });
    expect(skipped[1].activeCell).toMatchObject({ partialMarkdown: "second" });
    expect(projectMessagesToTurns(third, true)).toBe(latest);
  });

  it("keeps independent streaming and workspace consumers current after message acknowledgement", () => {
    const base = [user("user"), assistant("answer")];
    const liveBase = projectMessagesToTurns(base, true, "/one");
    const settledBase = projectMessagesToTurns(base, false, "/two");
    const next = appendText(base, 1, " current");
    const live = projectMessagesToTurns(next, true, "/one");
    expect(streamingMessageUpdate(next[1])).toBeUndefined();
    const settled = projectMessagesToTurns(next, false, "/two");
    const otherWorkspace = projectMessagesToTurns(next, true, "/two");
    expect(live[0].activeCell).toMatchObject({ partialMarkdown: "seed current" });
    expect(settled[0].activeCell).toMatchObject({ partialMarkdown: "seed current" });
    expect(settled[0].status).toBe("completed");
    expect(otherWorkspace[0].status).toBe("streaming");
    expect(otherWorkspace[0].activeCell).toMatchObject({ partialMarkdown: "seed current" });
    expect(liveBase[0].activeCell).toMatchObject({ partialMarkdown: "seed" });
    expect(settledBase[0].activeCell).toMatchObject({ partialMarkdown: "seed" });
    expect(messageCollectionUpdate(next)?.base).toBe(base);
  });

  it("keeps window bounds separate and reuses a recent window for changes outside it", () => {
    const base = Array.from({ length: 60 }, (_, index) => [user(`user-${index}`), assistant(`answer-${index}`)]).flat();
    const cache = createRecentTurnProjectionCache();
    const initial = projectRecentMessagesToTurns(base, true, 10, cache, "window");
    const middle = appendText(base, 1, " middle");
    const unchanged = projectRecentMessagesToTurns(middle, true, 10, cache, "window");
    expect(unchanged.turns).toBe(initial.turns);
    const latest = appendText(middle, middle.length - 1, " latest");
    const recent = projectRecentMessagesToTurns(latest, true, 10, cache, "window");
    expect(recent.totalTurnCount).toBe(60);
    expect(recent.hiddenTurnCount).toBe(50);
    expect(recent.turns.at(-1)?.activeCell).toMatchObject({ partialMarkdown: "seed latest" });
    const full = projectMessagesToTurns(latest, true);
    expect(full[0].activeCell).toMatchObject({ partialMarkdown: "seed middle" });
    expect(full.at(-1)?.activeCell).toMatchObject({ partialMarkdown: "seed latest" });
    const wider = projectRecentMessagesToTurns(latest, true, 40, cache, "window");
    expect(wider.turns).toHaveLength(40);
    expect(wider.hiddenTurnCount).toBe(20);
    expect(wider.turns.at(-1)?.activeCell).toMatchObject({ partialMarkdown: "seed latest" });
  });

  it("projects the first visible text even when there is no single-message incremental receipt", () => {
    const base = [user("user"), assistant("answer", "")];
    expect(projectMessagesToTurns(base, true)[0].activeCell).toBeNull();
    const next = appendText(base, 1, "首字");
    expect(streamingMessageUpdate(next[1])).toBeUndefined();
    expect(projectMessagesToTurns(next, true)[0].activeCell).toMatchObject({ partialMarkdown: "首字" });
  });
});

const ownerRows = (owner: string): ChatMessage[] => {
  const state = useAppStore.getState();
  return owner === state.conversationId ? state.messages : state.sideChats[owner]?.messages ?? state.conversationMessages[owner];
};

describe("store writers to history projection", () => {
  it.each(["main", "hidden", "side"] as const)("accumulates the real %s owner indices across thinking, text, progress, tools and diff", (location) => {
    const owner = location === "main" ? "active" : `${location}-owner`;
    const first: ChatMessage = { ...assistant("first"), isThinkingStreaming: true,
      blocks: [{ type: "thinking", content: "Thinking seed" }] };
    const last = assistant("last");
    const base = [user("first-user"), first, user("last-user"), last];
    if (location === "main") useAppStore.setState({ messages: base, isStreaming: true });
    else if (location === "hidden") useAppStore.setState({ conversationMessages: { [owner]: base }, conversationStreaming: { [owner]: true } });
    else {
      useAppStore.getState().ensureSideChat(owner);
      const side = useAppStore.getState().sideChats[owner];
      useAppStore.setState({ sideChats: { [owner]: { ...side, messages: base, isStreaming: true } } });
    }
    const activeRows = useAppStore.getState().messages;
    const recentCache = createRecentTurnProjectionCache();
    projectRecentMessagesToTurns(base, true, 1, recentCache, owner);
    projectMessagesToTurns(base, true, "/workspace");
    useAppStore.getState().appendThinkingChunk(" current", owner, undefined, first.id);
    const thinking = ownerRows(owner);
    expect(messageTopologyKey(thinking)).toBe(messageTopologyKey(base));
    expect(messageCollectionUpdate(thinking)?.base).toBe(base);
    expect([...messageCollectionUpdate(thinking)!.indices]).toEqual([1]);
    useAppStore.getState().appendAgentMessageDelta("last-text", " added", owner, last.id);
    const text = ownerRows(owner);
    expect([...messageCollectionUpdate(text)!.indices]).toEqual([1, 3]);
    expect(projectMessagesToTurns(text, true, "/workspace")[1].activeCell).toMatchObject({ partialMarkdown: "seed added" });
    useAppStore.getState().upsertMessageProgress({ id: "read-progress", stage: "tool", toolName: "read_file", status: "running", message: "Reading source.ts" }, owner, first.id);
    useAppStore.getState().appendToolCallBlock({ id: "read", name: "read_file", args: { file_path: "source.ts" },
      status: "running", turnId: first.turnId, startedAt: 1 }, owner, first.id);
    useAppStore.getState().updateToolCall("read", { status: "failed", outputPreview: "Actual tool error", finishedAt: 2 }, owner, undefined, first.id);
    const diff: TurnDiffState = { threadId: owner, turnId: first.turnId!, messageId: first.id, revision: 1, updatedAt: 3,
      diff: "diff --git a/source.ts b/source.ts\n--- a/source.ts\n+++ b/source.ts\n@@ -1 +1 @@\n-before\n+after\n" };
    useAppStore.getState().setTurnDiff(owner, diff);
    const current = ownerRows(owner);
    expect(messageCollectionUpdate(current)?.base).toBe(base);
    expect([...messageCollectionUpdate(current)!.indices]).toEqual([1, 3]);
    expect(current[0]).toBe(base[0]);
    expect(current[2]).toBe(base[2]);
    expect(getToolCallsFromMessage(current[1])[0]).toMatchObject({ id: "read", status: "failed", outputPreview: "Actual tool error" });
    const turns = projectMessagesToTurns(current, true, "/workspace");
    expect(turns[0].committedCells).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "activity",
      toolCallRecords: expect.arrayContaining([expect.objectContaining({ id: "read", status: "failed" })]) })]));
    expect(turns[0].committedCells.at(-1)).toMatchObject({ kind: "diff", summary: { added: 1, deleted: 1 } });
    expect(turns[1].activeCell).toMatchObject({ partialMarkdown: "seed added" });
    expect(projectRecentMessagesToTurns(current, true, 1, recentCache, owner).turns[0].activeCell).toMatchObject({ partialMarkdown: "seed added" });
    if (location !== "main") expect(useAppStore.getState().messages).toBe(activeRows);
    expect(useAppStore.getState().draft).toBe("Unsent original draft");
  });

  it("rebuilds user admission and canonical input edits through the real writer", () => {
    const answer = assistant("answer");
    const queued = { ...user("steer", "First steering input"), queueState: "queued" as const,
      steeredIntoMessageId: answer.id };
    const base = [user("user"), answer, queued];
    useAppStore.setState({ messages: base, isStreaming: true });
    projectMessagesToTurns(base, true);
    const topology = messageTopologyKey(base);
    useAppStore.getState().recordTurnUserInput(queued, "active", answer.id);
    const admitted = useAppStore.getState().messages;
    expect(messageCollectionUpdate(admitted)).toBeUndefined();
    expect(messageTopologyKey(admitted)).not.toBe(topology);
    const first = projectMessagesToTurns(admitted, true);
    expect(first).toHaveLength(1);
    expect(first[0].workItems).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "user", id: queued.id,
      cell: expect.objectContaining({ content: "First steering input" }) })]));
    useAppStore.getState().recordTurnUserInput({ ...queued, content: "Corrected steering input" }, "active", answer.id);
    const corrected = projectMessagesToTurns(useAppStore.getState().messages, true);
    expect(corrected[0].workItems).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "user", id: queued.id,
      cell: expect.objectContaining({ content: "Corrected steering input" }) })]));
    expect(first[0].workItems).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "user", id: queued.id,
      cell: expect.objectContaining({ content: "First steering input" }) })]));
  });

  it("delivers terminal failure, duration and final content to the real consuming projection", () => {
    const answer = assistant("answer");
    const base = [user("user"), answer];
    useAppStore.setState({ messages: base, isStreaming: true });
    const before = projectMessagesToTurns(base, true)[0];
    useAppStore.getState().finishStreaming("active", undefined, "partial", answer.id,
      "Actual provider error", true, 2500, "partial_api_error");
    const state = useAppStore.getState();
    const after = projectMessagesToTurns(state.messages, state.isStreaming)[0];
    expect(after.status).toBe("partial");
    expect(after.durationMs).toBe(2500);
    expect(after.finalAnswerCell).toMatchObject({ markdownSource: "seed", failureMessage: "Actual provider error" });
    expect(after.committedCells).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "error", message: "Actual provider error" })]));
    expect(projectChatTurnToAgentLoop(after)).toMatchObject({ status: "partial", durationMs: 2500,
      hasCompleteFinalAnswer: false, failureMessage: "Actual provider error" });
    expect(before.status).toBe("streaming");
    expect(before.activeCell).toMatchObject({ partialMarkdown: "seed" });
  });
});
