/* @vitest-environment jsdom */
import { Profiler } from "react";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { handleChatStreamEvent } from "../chat/chat-stream-events";
import { LanguageProvider } from "../i18n";
import { normalizeInboundServerEvent } from "../protocol/server-event-validation";
import { useAppStore } from "../stores";
import type { ChatMessage } from "../stores/types";
import { PersistentTurnProgress, selectPersistentTurn, usePersistentTurn } from "./PersistentTurn";

const initial = useAppStore.getState();
const time = 1_798_202_415_300;
const answer: ChatMessage = { id: "answer", turnId: "run", role: "assistant", timestamp: time - 900_000,
  content: "", requestedReasoningEffort: "persistent", runStartedAt: time - 61_400, artifacts: [], isStreaming: true };
const sleep = { type: "sleep" as const, id: "sleep1", durationMs: 1_001, startedAtMs: time, completedAtMs: null };
const buffers = { textStreamBuffer: { push: vi.fn(), flush: vi.fn(), destroy: vi.fn() } };
function accept(payload: Record<string, unknown>) {
  const event = normalizeInboundServerEvent(payload);
  expect(event).not.toBeNull();
  act(() => { expect(handleChatStreamEvent(event!, "active", buffers)).toBe(true); });
}
function Status() {
  const turn = usePersistentTurn(false);
  return turn && <PersistentTurnProgress turn={turn} />;
}
function timer() { return screen.queryByRole("timer")?.textContent; }
const item = { type: "item.started", conversation_id: "active", message_id: "answer", turn_id: "run",
  started_at_ms: time, item: { type: "sleep", id: "sleep1", duration_ms: sleep.durationMs } };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  vi.setSystemTime(time);
  useAppStore.setState({ ...initial, activeConversationDraftId: null, conversationId: "active", workingDirectory: "/workspace", messages: [answer], isStreaming: true,
    conversationMessages: {}, conversationStreaming: { active: true }, effortLevel: "low" }, true);
});
afterEach(() => { cleanup(); useAppStore.setState(initial, true); vi.useRealTimers(); });

it("uses the admitted run clock and waits at zero for the matching completion", () => {
  render(<Status />);
  expect(timer()).toBe("处理中 1分钟 1秒");
  expect(screen.getByRole("timer").querySelectorAll("svg")).toHaveLength(61);
  accept(item);
  expect(timer()).toBe("休眠中（剩余 2秒）");
  expect(screen.getByRole("timer").querySelectorAll("svg")).toHaveLength(1);
  act(() => vi.advanceTimersByTime(1_000));
  expect(timer()).toBe("休眠中（剩余 1秒）");
  act(() => vi.advanceTimersByTime(2_000));
  expect(timer()).toBe("休眠中（剩余 0秒）");
  accept({ ...item, type: "item.completed", completed_at_ms: time + 3_000 });
  accept(item);
  expect(timer()).toBe("处理中 1分钟 4秒");
  act(() => useAppStore.setState({ isStreaming: false }));
  expect(timer()).toBeUndefined();
});

it("keeps a stale or background sleep out and inspects only the final item", () => {
  useAppStore.setState({ conversationMessages: { background: [answer] }, conversationStreaming: { active: true, background: true } });
  render(<LanguageProvider locale="en-US"><Status /></LanguageProvider>);
  accept({ ...item, conversation_id: "background" });
  accept({ ...item, turn_id: "stale" });
  expect(timer()).toBe("Working 1m 1s");
  accept(item);
  expect(timer()).toBe("Sleeping 2s");
  act(() => useAppStore.getState().appendAgentMessageDelta("next", "next answer", "active", "answer"));
  expect(timer()).toBe("Working 1m 1s");
  act(() => useAppStore.setState({ messages: [{ ...answer, blocks: [sleep] }, { ...answer, id: "later", turnId: "later",
    isStreaming: false, terminalStatus: "interrupted" }] }));
  expect(timer()).toBeUndefined();
});

it("does not start a fabricated clock for undated turns or sleep items", () => {
  useAppStore.setState({ messages: [{ ...answer, runStartedAt: undefined }] });
  render(<Status />);
  expect(timer()).toBe("处理中");
  accept({ ...item, started_at_ms: null });
  expect(timer()).toBe("休眠中");
  act(() => vi.advanceTimersByTime(2500));
  accept({ ...item, type: "item.completed", completed_at_ms: time + 2_500 });
  expect(timer()).toBe("处理中 2秒");
});

it("excludes unowned compactions, replay and stale messages from first work", () => {
  useAppStore.setState({ messages: [{ ...answer, runStartedAt: undefined }] });
  render(<Status />);
  accept({ type: "item.started", conversation_id: "active", turn_id: "run",
    item: { type: "context_compaction", status: "in_progress", source: "manual", id: "manual" } });
  accept({ ...item, message_id: "previous" });
  accept({ ...item, type: "item.completed", completed_at_ms: time, replayed: true });
  act(() => vi.advanceTimersByTime(5_000));
  expect(timer()).toBe("处理中");
  accept({ ...item, item: { type: "agent_message", text: "", id: "token", status: "in_progress" } });
  expect(timer()).toBe("处理中 0秒");
});

it("waits for the last resume page and discards the timer on interrupt", () => {
  useAppStore.setState({ messages: [], isStreaming: false });
  render(<Status />);
  const snapshot = { type: "stream_resume", conversation_id: "active", message_id: "answer", turn_id: "run",
    stream_status: "running", snapshot_id: "pages", tool_calls_pending: [], tool_states: [],
    requested_reasoning_effort: "persistent", started_at: time - 3_000 };
  accept({ ...snapshot, snapshot_part: 0, snapshot_complete: false, content_blocks: [] });
  expect(timer()).toBeUndefined();
  accept({ ...snapshot, snapshot_part: 1, snapshot_complete: true, content_blocks: [{ type: "thread_item", item: sleep }] });
  expect(timer()).toBe("休眠中（剩余 2秒）");
  act(() => useAppStore.setState({ messages: [{ ...answer, terminalStatus: "interrupted", blocks: [sleep] }] }));
  expect(timer()).toBeUndefined();
});

it("allows only a matching conversation's model selection to fill a missing effort", () => {
  const state = useAppStore.getState();
  const older = { ...answer, requestedReasoningEffort: undefined, blocks: [sleep] };
  const selection = { ...state, messages: [older], effortLevel: "persistent", runtimeSession: null };
  expect(selectPersistentTurn(selection)).toBeNull();
  const session = { active_conversation_id: "active", workspace_root: state.workingDirectory,
    provider_capabilities: { effective_reasoning_effort: "persistent" } } as NonNullable<typeof state.runtimeSession>;
  expect(selectPersistentTurn({ ...selection, runtimeSession: session })?.isSleeping).toBe(true);
  expect(selectPersistentTurn({ ...selection, conversationId: "other", runtimeSession: session })).toBeNull();
  expect(selectPersistentTurn({ ...selection, workingDirectory: "/other", runtimeSession: session })).toBeNull();
  expect(selectPersistentTurn({ ...selection, activeConversationDraftId: "draft", runtimeSession: session })).toBeNull();
  expect(selectPersistentTurn({ ...selection, runtimeSession: session, messages: [{ ...older, requestedReasoningEffort: "low" }] })).toBeNull();
});

it("does not re-render the progress row for answer tokens, queued placeholders or unrelated effort changes", () => {
  let commits = 0;
  render(<Profiler id="timer" onRender={() => { commits++; }}><Status /></Profiler>);
  commits = 0;
  for (let i = 0; i < 32; i++) act(() => useAppStore.getState().appendAgentMessageDelta("text", String(i), "active", "answer"));
  act(() => useAppStore.setState(state => ({ effortLevel: "high", messages: [...state.messages,
    { ...answer, id: "queued", turnId: undefined, queueState: "queued", isStreaming: false }] })));
  expect(commits).toBe(0);
  expect(timer()).toBe("处理中 1分钟 1秒");
});
