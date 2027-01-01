/* @vitest-environment jsdom */
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "../stores";
import { normalizeInboundServerEvent } from "../protocol/server-event-validation";
import { handleChatStreamEvent } from "./chat-stream-events";
import { handleRuntimeEvent } from "./runtime-events";
import { handleNoticeEvent } from "./notice-events";
import { projectMessagesToTurns } from "./chat-surface-state";
import { normalizeContentBlocks } from "./transcript-hydration";
import { ContextCompactionCell } from "./cells/ContextCompactionCell";
import { ChatTurn } from "./components/ChatTurn";
import { LanguageProvider } from "../i18n";
import type { ServerEvent } from "../protocol/events";
import type { ContextCompactionCellState } from "./cells/cell-types";

vi.mock("../overlays/ToastContainer", () => ({ pushToast: vi.fn() }));
vi.mock("../protocol/ws-outbox", () => ({ sendClientCommand: vi.fn(() => true) }));
const initial = useAppStore.getState();
const time = Date.parse("2026-10-13T10:00:00Z");
const buffers = { textStreamBuffer: { push() {}, flush() {}, destroy() {} }, thinkingStreamBuffer: { push() {}, flush() {}, destroy() {} } };
const assistant = () => ({ id: "assistant", role: "assistant" as const, turnId: "turn", content: "", blocks: [], timestamp: time, isStreaming: true });
const event = (completed = false, owner = "owner", id = "compact-1") => ({ type: completed ? "item.completed" : "item.started",
  conversation_id: owner, message_id: "assistant", turn_id: "turn", iteration_id: "iteration", timestamp: new Date(time).toISOString(),
  item: { id, type: "context_compaction", source: "auto", status: completed ? "completed" : "in_progress", started_at: time,
    ...(completed ? { finished_at: time + 200 } : {}) },
});
const accept = (payload: Record<string, unknown>) => {
  const wire = normalizeInboundServerEvent(payload); expect(wire).not.toBeNull();
  expect(handleChatStreamEvent(wire!, String(payload.conversation_id), buffers)).toBe(true);
};
const cells = () => projectMessagesToTurns(useAppStore.getState().messages, true)[0]?.committedCells || [];
beforeEach(() => { useAppStore.setState({ ...initial, appMode: "cowork", conversationId: "owner", messages: [assistant()],
  conversationMessages: {}, conversationStreaming: { owner: true }, isStreaming: true, draft: "UNSENT_DRAFT", contextUsage: { used: 900, limit: 1000 }, inspectorEntries: [] }, true); });
afterEach(() => { cleanup(); vi.useRealTimers(); useAppStore.setState(initial, true); });

describe("Source ContextCompaction item to live/history UI", () => {
  it.each(["unsupported", "context"])("replaces only the interrupted native item with its %s result on every window", error_type => {
    const id = "context-compaction-" + "a".repeat(32);
    const turn_id = "compact-turn-activity";
    for (const completed of [false, true]) {
      const { item, ...header } = event(completed, "owner", id);
      delete (header as Partial<typeof header>).message_id;
      accept({ ...header, turn_id,
        item: { ...item, source: "manual", status: completed ? "interrupted" : "in_progress" } });
    }
    const failure = error_type !== "unsupported";
    const result = { type: "error", conversation_id: "owner", turn_id, compaction_item_id: id, error_type,
      error_code: failure ? "context.official_failed" : "context.official_managed", recoverable: true,
      message: failure ? "官方智能体未能压缩此聊天" : "当前连接不支持手动压缩" };
    accept(result);
    accept({ ...result, client_command_id: "private", replayed: true });
    const { messages, draft } = useAppStore.getState();
    expect(messages).toHaveLength(2);
    expect(messages[0].id).toBe("assistant");
    expect(messages[1]).toMatchObject({ id, content: result.message, systemNoticeProcessing: false });
    expect(messages[1].failureMessage).toBe(failure ? result.message : undefined);
    const projected = projectMessagesToTurns([messages[1]], false)[0].committedCells;
    expect(projected).toEqual([expect.objectContaining({ kind: "status_notice", tone: failure ? "danger" : "info" })]);
    expect(draft).toBe("UNSENT_DRAFT");
  });

  it("keeps the two public failures around the intervening answer when replay strips the command envelope", () => {
    const failed = (turn: string) => ({ type: "error", conversation_id: "owner", turn_id: turn,
      message: "官方智能体未能压缩此聊天", error_type: "context", error_code: "context.official_failed", recoverable: true });
    accept(failed("compact-turn-a"));
    const answer = { ...assistant(), id: "ordinary", turnId: "ordinary-turn", content: "本轮独立回复", isStreaming: false };
    useAppStore.setState(state => ({ messages: [...state.messages, answer] }));
    accept(failed("compact-turn-b"));
    accept({ ...failed("compact-turn-a"), client_command_id: "private-first", replayed: true });
    accept({ ...failed("compact-turn-b"), replayed: true });
    const { messages } = useAppStore.getState();
    expect(messages).toHaveLength(4);
    expect(messages[2]).toBe(answer);
    expect(messages[1].failureMessage).toBe("官方智能体未能压缩此聊天");
    expect(messages[3].failureMessage).toBe(messages[1].failureMessage);
    expect(messages[1].id).not.toBe(messages[3].id);
  });

  it("keeps each manual failure after its own answer and folds replay into the same command", () => {
    const reject = (id: string, text: string) => accept({ type: "error", conversation_id: "owner",
      client_command_id: id, client_command_type: "context.compact", message: text, recoverable: true,
      error_type: "context", error_code: "context.official_failed" });
    reject("first", "首次加载失败");
    const next = { ...assistant(), id: "second", turnId: "turn-2", content: "继续回复", isStreaming: false };
    useAppStore.setState(state => ({ messages: [...state.messages, next] }));
    reject("next", "压缩请求失败");
    reject("next", "压缩请求失败");
    reject("first", "首次加载失败");
    const { messages, draft } = useAppStore.getState();
    expect(messages.map(item => item.content)).toEqual(["", "首次加载失败", "继续回复", "压缩请求失败"]);
    expect(messages[1].id).not.toEqual(messages[3].id);
    expect(messages[2]).toBe(next);
    expect(draft).toBe("UNSENT_DRAFT");
  });

  it("settles concurrent legacy notices only for their matching command", () => {
    const progress = (id: string) => handleNoticeEvent({ type: "conversation.compaction.updated", conversation_id: "owner",
      client_command_id: id, state: "compacting", summary: "正在压缩上下文" } as ServerEvent, "owner");
    progress("first");
    progress("second");
    handleRuntimeEvent({ type: "context_compacted", conversation_id: "owner", client_command_id: "second",
      summary: "成功", before_tokens: 900, after_tokens: 100 } as ServerEvent, "owner");
    const pending = useAppStore.getState().messages.slice(1);
    expect(pending.map(item => item.systemNoticeProcessing)).toEqual([true, false]);
    accept({ type: "error", conversation_id: "owner", client_command_id: "first", error_type: "unsupported",
      error_code: "context.official_managed", message: "不支持压缩", recoverable: true });
    const settled = useAppStore.getState().messages.slice(1);
    expect(settled).toHaveLength(2);
    expect(settled[0]).toMatchObject({ content: "不支持压缩", systemNoticeProcessing: false });
    expect(settled[0].failureMessage).toBeUndefined();
    expect(settled[1]).toBe(pending[1]);
  });

  it("accepts the canonical lifecycle, settles one standalone item and keeps budget metadata out of duplicate notices", () => {
    accept(event());
    expect(cells()).toEqual([expect.objectContaining({ kind: "context_compaction", status: "running", createdAt: time })]);
    accept(event(true));
    accept(event(true));
    expect(cells()).toEqual([expect.objectContaining({ kind: "context_compaction", status: "completed", createdAt: time, completedAt: time + 200 })]);
    expect(handleRuntimeEvent({ type: "context_compacted", conversation_id: "owner", compaction_item_id: "compact-1",
      summary: "", before_tokens: 900, after_tokens: 100 } as unknown as ServerEvent, "owner")).toBe(true);
    expect(useAppStore.getState().contextUsage?.used).toBe(100);
    expect(useAppStore.getState().messages.some(message => message.role === "system")).toBe(false);
    expect(useAppStore.getState().draft).toBe("UNSENT_DRAFT");
    const { container } = render(<ContextCompactionCell cell={cells()[0] as ContextCompactionCellState} />);
    expect(screen.getByText("已优化对话")).toBeTruthy();
    expect(container.querySelectorAll("svg path")).toHaveLength(4);
    expect(container.textContent).not.toMatch(/tokens|摘要|new_context|工具调用/);
  });

  it("uses Source ten-second delay text and stops scanning when the real completed item arrives", () => {
    vi.useFakeTimers(); vi.setSystemTime(time); accept(event());
    const { rerender, container } = render(<ContextCompactionCell cell={cells()[0] as ContextCompactionCellState} />);
    expect(screen.getByText("正在优化对话", { selector: ".context-compaction-cell > span" })).toBeTruthy();
    act(() => vi.advanceTimersByTime(9999)); expect(screen.queryByText(/可能需要几分钟/)).toBeNull();
    act(() => vi.advanceTimersByTime(1)); expect(screen.getByText("正在优化对话 · 可能需要几分钟", { selector: ".context-compaction-cell > span" })).toBeTruthy();
    accept(event(true)); rerender(<ContextCompactionCell cell={cells()[0] as ContextCompactionCellState} />);
    expect(screen.getByText("已优化对话")).toBeTruthy();
    expect(container.querySelector('[data-processing="true"]')).toBeNull();
  });

  it("rehydrates empty-content process items and original begin/end timestamps", () => {
    const blocks = normalizeContentBlocks([{ type: "process", id: "compact-1", itemKind: "context_compaction", content: "",
      status: "completed", source: "manual", timestamp: time, startedAt: time, finishedAt: time + 200 }]);
    useAppStore.setState({ messages: [{ ...assistant(), blocks, isStreaming: false }] });
    const item = cells()[0] as ContextCompactionCellState;
    expect(item).toMatchObject({ kind: "context_compaction", status: "completed", source: "manual", createdAt: time, completedAt: time + 200 });
    render(<LanguageProvider locale="en-US"><ContextCompactionCell cell={item} /></LanguageProvider>);
    expect(screen.getByText("Context compacted")).toBeTruthy();
  });

  it("retains internal model tool receipts while projecting only their source-visible lifecycle", () => {
    useAppStore.setState({ messages: [{ ...assistant(), blocks: [{ type: "tool_call", record: { id: "internal", name: "get_context_remaining",
      args: {}, status: "success", startedAt: time, visibility: "debug", summary: "You have 123 tokens left in this context window." } }] }] });
    accept(event()); accept(event(true));
    expect(cells()).toHaveLength(1); expect(cells()[0].kind).toBe("context_compaction");
    expect(useAppStore.getState().messages[0].blocks?.[0]).toMatchObject({ type: "tool_call", record: { summary: "You have 123 tokens left in this context window." } });
  });

  it("routes a late background compaction to its owner without changing foreground draft or usage", () => {
    useAppStore.setState({ conversationMessages: { background: [assistant()] }, conversationStreaming: { owner: true, background: true } });
    accept(event(false, "background")); accept(event(true, "background"));
    expect(cells()).toHaveLength(0);
    const background = projectMessagesToTurns(useAppStore.getState().conversationMessages.background, true)[0].committedCells;
    expect(background[0]).toMatchObject({ kind: "context_compaction", status: "completed" });
    handleRuntimeEvent({ type: "context_compacted", conversation_id: "background", compaction_item_id: "compact-1", summary: "", after_tokens: 1 } as unknown as ServerEvent, "background");
    expect(useAppStore.getState().contextUsage?.used).toBe(900);
    expect(useAppStore.getState().draft).toBe("UNSENT_DRAFT");
  });

  it("projects a real standalone manual CompactTask without borrowing an assistant message", () => {
    const standalone = (completed = false) => { const payload = event(completed); delete (payload as Partial<typeof payload>).message_id; payload.item.source = "manual"; return payload; };
    accept(standalone());
    expect(useAppStore.getState().messages.filter(message => message.role === "assistant")).toHaveLength(1);
    const task = useAppStore.getState().messages.find(message => message.id === "compact-1")!;
    expect(task.role).toBe("system");
    expect(projectMessagesToTurns([task], false)[0].committedCells[0]).toMatchObject({ kind: "context_compaction", status: "running", source: "manual" });
    accept(standalone(true));
    const settled = useAppStore.getState().messages.find(message => message.id === "compact-1")!;
    expect(projectMessagesToTurns([settled], false)[0].committedCells[0]).toMatchObject({ kind: "context_compaction", status: "completed" });
    expect(useAppStore.getState().messages).toHaveLength(2);
    const { container } = render(<ChatTurn turn={projectMessagesToTurns([settled], false)[0]} conversationId="owner" />);
    expect(screen.getByText("上下文已压缩")).toBeTruthy();
    expect(container.textContent).not.toMatch(/已处理|运行中|工具调用/);
    expect(container.querySelector(".user-cell-bubble")).toBeNull();
    const malformed = { ...event(), item: { id: "ordinary", type: "agent_message", text: "", status: "in_progress" } };
    delete (malformed as Partial<typeof malformed>).message_id;
    expect(normalizeInboundServerEvent(malformed)).toBeNull();
  });

  it("accepts the actual no-summary window status and budget wire instead of closing the connection", () => {
    accept(event());
    const status = normalizeInboundServerEvent({ type: "conversation.compaction.updated", conversation_id: "owner",
      state: "compacted", summary: "", compaction_item_id: "compact-1" });
    const budget = normalizeInboundServerEvent({ type: "context_compacted", conversation_id: "owner", summary: "",
      compaction_item_id: "compact-1", before_tokens: 900, after_tokens: 100 });
    expect(status).not.toBeNull(); expect(budget).not.toBeNull();
    expect(handleNoticeEvent(status!, "owner")).toBe(true);
    expect(handleRuntimeEvent(budget!, "owner")).toBe(true);
    accept(event(true));
    expect(cells()).toHaveLength(1); expect(cells()[0]).toMatchObject({ kind: "context_compaction", status: "completed" });
    expect(useAppStore.getState().contextUsage?.used).toBe(100);
    expect(useAppStore.getState().messages.some(message => message.role === "system")).toBe(false);
    expect(normalizeInboundServerEvent({ type: "context_compacted", conversation_id: "owner", summary: "" })).toBeNull();
    expect(normalizeInboundServerEvent({ type: "conversation.compaction.updated", conversation_id: "owner", state: "failed", summary: "", compaction_item_id: "compact-1" })).toBeNull();
  });
});
