/* @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { normalizeInboundServerEvent } from "../protocol/server-event-validation";
import { useAppStore } from "../stores";
import { handleRuntimeEvent } from "./runtime-events";
import { handleChatStreamEvent } from "./chat-stream-events";
import { projectMessagesToTurns } from "./chat-surface-state";
import { hydrateMessages, normalizeContentBlocks } from "./transcript-hydration";

const initial = useAppStore.getState();
const time = 1_798_202_415_300;
const buffers = { textStreamBuffer: { push: vi.fn(), flush: vi.fn(), destroy: vi.fn() } };
const assistant = () => ({ role: "assistant" as const, id: "answer", turnId: "run", content: "", blocks: [],
  artifacts: [], isStreaming: true, timestamp: time - 100 });
const event = (end = false) => ({ type: end ? "item.completed" : "item.started", conversation_id: "active",
  message_id: "answer", turn_id: "run", tool_call_id: "sleep1", started_at_ms: time,
  ...(end ? { completed_at_ms: time + 4 } : {}), item: { type: "sleep", id: "sleep1", duration_ms: 3000 } });
const expected = (end = false) => ({ type: "sleep", id: "sleep1", durationMs: 3000,
  startedAtMs: time, completedAtMs: end ? time + 4 : null });
const accept = (payload: Record<string, unknown>) => {
  const wire = normalizeInboundServerEvent(payload);
  expect(wire).not.toBeNull();
  expect(handleChatStreamEvent(wire!, "active", buffers)).toBe(true);
};
const messages = () => useAppStore.getState().messages;
const blocks = () => messages()[0].blocks;
const cells = () => projectMessagesToTurns(messages(), true)[0]?.committedCells ?? [];

beforeEach(() => {
  useAppStore.setState({ ...initial, conversationId: "active", messages: [assistant()], isStreaming: true,
    conversationMessages: {}, conversationStreaming: { active: true }, draft: "KEEP" }, true);
});
afterEach(() => { useAppStore.setState(initial, true); vi.clearAllMocks(); });

describe("Desktop sleep item lifecycle", () => {
  it("retains the requested duration independently of early wake and emits no timeline row", () => {
    accept(event());
    expect(blocks()).toEqual([expected()]);
    expect(cells()).toEqual([]);
    accept(event(true)); accept(event(true)); accept(event());
    expect(blocks()).toEqual([expected(true)]);
    expect(cells()).toEqual([]);
    expect(useAppStore.getState()).toMatchObject({ draft: "KEEP", isStreaming: true });
  });

  it("fills a missing start after a completion without reopening the item or moving later text", () => {
    accept({ ...event(true), started_at_ms: null });
    expect(blocks()).toEqual([{ ...expected(true), startedAtMs: null }]);
    accept({ type: "item.started", conversation_id: "active", message_id: "answer", turn_id: "run",
      item: { id: "text", type: "agent_message", text: "", status: "in_progress" } });
    useAppStore.setState({ messages: [{ ...messages()[0], isThinkingStreaming: true }] });
    accept(event());
    expect(messages()[0].isThinkingStreaming).toBe(true);
    expect(blocks()).toEqual([expected(true), expect.objectContaining({ type: "text", itemId: "text" })]);
  });

  it("keeps background work and stale turn ids out of the foreground", () => {
    useAppStore.setState({ conversationMessages: { background: [assistant()] }, conversationStreaming: { active: true, background: true } });
    accept({ ...event(), turn_id: "old" });
    accept({ ...event(), conversation_id: "background" });
    expect(blocks()).toEqual([]);
    expect(useAppStore.getState().conversationMessages.background[0].blocks).toEqual([expected()]);
    expect(useAppStore.getState().draft).toBe("KEEP");
  });

  it("continues a resumed snapshot, then restores the same item on reopen", () => {
    const block = { type: "thread_item", item: expected() };
    accept({ type: "stream_resume", conversation_id: "active", message_id: "answer", turn_id: "run",
      stream_status: "running", content_blocks: [block], tool_calls_pending: [], tool_states: [] });
    expect(blocks()).toEqual([expected()]);
    accept(event(true));
    const [saved] = hydrateMessages([{ id: "answer", role: "assistant", content: "", blocks: [
      { ...block, item: { ...expected(true), content: "not transcript text" } },
    ] }]);
    expect(saved.blocks).toEqual([expected(true)]);
    expect(blocks()).toEqual(saved.blocks);
    expect(saved.content).toBe("");
  });

  it("retains the original envelope times when replaying older desktop events", () => {
    const { started_at_ms, ...start } = event();
    const { started_at_ms: _, completed_at_ms, ...end } = event(true);
    accept({ ...start, timestamp: new Date(started_at_ms).toISOString() });
    accept({ ...end, timestamp: new Date(completed_at_ms!).toISOString() });
    expect(blocks()).toEqual([expected(true)]);
  });

  it("does not revive a completed answer on a late start", () => {
    useAppStore.setState({ messages: [{ ...assistant(), isStreaming: false, completedAt: time, terminalStatus: "completed" }],
      conversationStreaming: { active: false }, isStreaming: false });
    accept(event());
    expect(blocks()).toEqual([]);
    expect(useAppStore.getState().isStreaming).toBe(false);
  });

  it.each([0, -1, 1.2, "1", true, 43_200_001])("rejects invalid duration %j from live and saved items", duration => {
    for (const end of [false, true]) {
      const input = event(end);
      expect(normalizeInboundServerEvent({ ...input, item: { ...input.item, duration_ms: duration } })).toBeNull();
      expect(normalizeContentBlocks([{ type: "thread_item", item: { ...expected(end), durationMs: duration } }]) ?? []).toEqual([]);
    }
  });

  it("requires a bound owner, a matching call and safe timestamps", () => {
    for (const changed of [{ turn_id: "" }, { message_id: "" }, { conversation_id: "" }, { tool_call_id: "different" },
      { started_at_ms: -1 }, { completed_at_ms: time + 1 }, { item: { ...event().item, id: " " } }]) {
      expect(normalizeInboundServerEvent({ ...event(), ...changed })).toBeNull();
    }
    expect(normalizeInboundServerEvent({ ...event(true), completed_at_ms: 1.5 })).toBeNull();
    expect(normalizeContentBlocks([{ type: "thread_item", item: { ...expected(), startedAtMs: "bad" } }]) ?? []).toEqual([]);
  });
});

const runStart = (effort: unknown, owner = "active", role = "main") => ({
  type: "agent.run.started", conversation_id: owner, message_id: "answer", turn_id: "run",
  run_id: "run", role, status: "running", started_at: time, requested_reasoning_effort: effort,
});

describe("Requested reasoning is a property of the admitted turn", () => {
  it("keeps the first main effort when the footer changes or another start is replayed", () => {
    const start = (effort: string, owner?: string, role?: string) => {
      const wire = normalizeInboundServerEvent(runStart(effort, owner, role));
      expect(wire).not.toBeNull();
      expect(handleRuntimeEvent(wire!, "active")).toBe(true);
    };
    useAppStore.setState({ effortLevel: "medium", conversationMessages: { background: [assistant()] },
      conversationStreaming: { active: true, background: true } });
    start("low", "active", "subagent");
    expect(messages()[0].requestedReasoningEffort).toBeUndefined();
    start("persistent");
    useAppStore.setState({ effortLevel: "high" });
    start("low", "background");
    start("high");
    expect(messages()[0].requestedReasoningEffort).toBe("persistent");
    expect(useAppStore.getState().conversationMessages.background[0].requestedReasoningEffort).toBe("low");
    expect(useAppStore.getState()).toMatchObject({ effortLevel: "high", draft: "KEEP" });
  });

  it("restores the sleeping assistant and its effort atomically on the final snapshot page", () => {
    const base = { type: "stream_resume", conversation_id: "active", message_id: "answer", turn_id: "run",
      stream_status: "running", snapshot_id: "sleep-pages", tool_calls_pending: [], tool_states: [],
      started_at: time - 800, requested_reasoning_effort: "persistent" };
    useAppStore.setState({ messages: [], isStreaming: false, effortLevel: "low" });
    accept({ ...base, snapshot_part: 0, snapshot_complete: false, content_blocks: [] });
    expect(messages()).toEqual([]);
    accept({ ...base, snapshot_part: 1, snapshot_complete: true, content_blocks: [{ type: "thread_item", item: expected() }] });
    expect(messages()[0]).toMatchObject({ requestedReasoningEffort: "persistent", runStartedAt: time - 800,
      blocks: [expected()], isStreaming: true, turnId: "run" });
    accept(event(true));
    expect(messages()[0]).toMatchObject({ requestedReasoningEffort: "persistent", blocks: [expected(true)] });
  });

  it.each([false, "", " ", ["persistent"], "x".repeat(257)])("rejects a malformed requested effort %j", value => {
    expect(normalizeInboundServerEvent(runStart(value))).toBeNull();
    expect(normalizeInboundServerEvent({ type: "stream_resume", conversation_id: "active", message_id: "answer",
      tool_calls_pending: [], requested_reasoning_effort: value })).toBeNull();
  });
});
