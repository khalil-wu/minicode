/* @vitest-environment jsdom */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StreamBuffer } from "../lib/stream-buffer";
import type { ServerEvent } from "../protocol/events";
import { useAppStore } from "../stores";
import { entryMatchesInspectorFocus } from "../stores/inspector-slice";
import { getToolCallsFromMessage } from "../lib/content-blocks";
import { createToolOutputStreamBuffer, handleChatStreamEvent, resetStreamResumePages } from "./chat-stream-events";
import { projectMessagesToTurns } from "./chat-surface-state";
import { pushToast } from "../overlays/ToastContainer";
import { rejectClientCommandResult, sendClientCommand } from "../protocol/ws-outbox";
import { resetPendingUserMessagesForTests } from "./send-chat-message";
import { deleteConversationComposerDrafts } from "../stores/composer-drafts";
import { normalizeInboundServerEvent } from "../protocol/server-event-validation";

vi.mock("../overlays/ToastContainer", () => ({ pushToast: vi.fn() }));
vi.mock("../protocol/ws-outbox", () => ({ sendClientCommand: vi.fn(() => true), rejectClientCommandResult: vi.fn(() => false) }));
vi.mock("./send-chat-message", async load => ({ ...await load<typeof import("./send-chat-message")>(), resetPendingUserMessagesForTests: vi.fn() }));

const immediateBuffer = (
  apply: (chunk: string, conversationId?: string, itemId?: string, metadata?: Record<string, unknown>, messageId?: string) => void,
): StreamBuffer => ({
  push: apply,
  flush: vi.fn(),
  destroy: vi.fn(),
});

const seedStreamingAssistant = () => {
  useAppStore.setState({
    conversationId: "conv-stream",
    pendingConversationSwitchId: null,
    pendingConversationCreateId: null,
    messages: [{
      id: "assistant-stream",
      role: "assistant",
      content: "",
      blocks: [],
      artifacts: [],
      timestamp: 1,
      isStreaming: true,
    }],
    conversationMessages: {},
    conversationStreaming: { "conv-stream": true },
    sideChats: {},
    isStreaming: true,
    lastUsage: null,
    agentProgress: [],
    inspectorEntries: [],
    inspectorFocus: null,
    plan: null,
    todos: [],
    pendingApproval: null,
    approvalQueue: [],
    pendingDiffReview: null,
    diffReviewQueue: [],
    diffReview: null,
    pendingAskUser: null,
    askUserQueue: [],
  });
};

const handlers = {
  textStreamBuffer: immediateBuffer((chunk, conversationId, itemId, _metadata, messageId) =>
    useAppStore.getState().appendAgentMessageDelta(
      itemId || "agent-message",
      chunk,
      conversationId,
      messageId,
    ),
  ),
  thinkingStreamBuffer: immediateBuffer((chunk, conversationId, _source, metadata, messageId) =>
    useAppStore.getState().appendThinkingChunk(chunk, conversationId, metadata, messageId),
  ),
};

const handle = (event: ServerEvent) =>
  handleChatStreamEvent(event, "conv-stream", handlers);

describe("handleChatStreamEvent typed lifecycle", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(rejectClientCommandResult).mockReturnValue(false);
    seedStreamingAssistant();
  });

  it("does not recreate confirmed deleted owners from late text, resume, terminal or run error events", async () => {
    const owner = "deleted-chat-stream-owner";
    await deleteConversationComposerDrafts(owner);
    useAppStore.setState({ draft: "keep current draft", conversationMessages: {}, conversationStreaming: { "conv-stream": true } });
    const before = useAppStore.getState();
    for (const event of [
      { type: "agent_message.delta", item_id: "late-text", delta: "late text" },
      { type: "thinking_delta", content: "late thinking" },
      { type: "stream_resume", turn_id: "late-turn", stream_status: "running", tool_calls_pending: [],
        content_blocks: [{ type: "text", item_id: "late-text", content: "late restored text" }] },
      { type: "done", status: "completed" },
      { type: "error", message: "late provider error", recoverable: false },
    ]) expect(handleChatStreamEvent({ ...event, conversation_id: owner, message_id: "late-answer" } as ServerEvent, owner, handlers)).toBe(true);
    expect(useAppStore.getState().conversationMessages).toBe(before.conversationMessages);
    expect(useAppStore.getState().conversationStreaming).toBe(before.conversationStreaming);
    expect(useAppStore.getState().messages).toBe(before.messages);
    expect(useAppStore.getState().draft).toBe("keep current draft");
    expect(useAppStore.getState().isStreaming).toBe(true);
  });

  it("abandons an incomplete resume after confirmed deletion while allowing an unlisted live owner to resume", async () => {
    const owner = "deleted-paged-resume-owner";
    const page = { type: "stream_resume" as const, conversation_id: owner, message_id: "paged-answer", turn_id: "paged-turn",
      stream_status: "running", tool_calls_pending: [], snapshot_id: "paged-snapshot", snapshot_part: 0, snapshot_complete: false,
      content_blocks: [{ type: "text", item_id: "paged-text", content: "first page" }] };
    expect(handleChatStreamEvent(page as ServerEvent, owner, handlers)).toBe(true);
    expect(useAppStore.getState().conversationMessages[owner]).toBeUndefined();
    await deleteConversationComposerDrafts(owner);
    expect(handleChatStreamEvent({ type: "agent_message.delta", conversation_id: owner, message_id: "paged-answer",
      item_id: "paged-text", delta: "late live delta" } as ServerEvent, owner, handlers)).toBe(true);
    expect(handleChatStreamEvent({ ...page, snapshot_part: 1, snapshot_complete: true } as ServerEvent, owner, handlers)).toBe(true);
    expect(useAppStore.getState().conversationMessages[owner]).toBeUndefined();
    expect(useAppStore.getState().conversationStreaming[owner]).toBeUndefined();
    const liveOwner = "unlisted-resume-owner";
    expect(handleChatStreamEvent({ type: "stream_resume", conversation_id: liveOwner, message_id: "unlisted-answer",
      turn_id: "unlisted-turn", stream_status: "running", tool_calls_pending: [],
    } as ServerEvent, liveOwner, handlers)).toBe(true);
    expect(useAppStore.getState().conversationMessages[liveOwner]?.[0]).toMatchObject({ id: "unlisted-answer", isStreaming: true });
  });

  it("still resolves an awaited conversation command error for a deleted owner", async () => {
    const owner = "deleted-command-error-owner";
    await deleteConversationComposerDrafts(owner);
    vi.mocked(rejectClientCommandResult).mockReturnValue(true);
    expect(handleChatStreamEvent({ type: "error", conversation_id: owner, client_command_type: "conversation.delete",
      client_command_id: "delete-command-receipt", message: "Deletion receipt error" } as ServerEvent, owner, handlers)).toBe(true);
    expect(rejectClientCommandResult).toHaveBeenCalledWith("delete-command-receipt", "Deletion receipt error");
    expect(useAppStore.getState().conversationMessages[owner]).toBeUndefined();
  });

  it("rejects an awaited menu error without failing the unrelated active assistant", () => {
    const messages = useAppStore.getState().messages;
    vi.mocked(rejectClientCommandResult).mockReturnValue(true);
    expect(handle({ type: "error", conversation_id: "inactive", client_command_type: "conversation.clone",
      client_command_id: "clone-request", message: "Attachment copy failed" } as ServerEvent)).toBe(true);
    expect(rejectClientCommandResult).toHaveBeenCalledWith("clone-request", "Attachment copy failed");
    expect(useAppStore.getState().messages).toBe(messages);
    expect(useAppStore.getState().isStreaming).toBe(true);
    expect(pushToast).not.toHaveBeenCalled();
  });

  it("keeps a compact error in one persistent notice without duplicate toasts or changing the previous answer", () => {
    const previous = { ...useAppStore.getState().messages[0], content: "上次的完整回答", isStreaming: false, terminalStatus: "completed" as const };
    useAppStore.setState({ messages: [previous], isStreaming: false, draft: "新的未发送草稿" });
    const error = { type: "error", conversation_id: "conv-stream", error_code: "context.compact_failed",
      message: "Compact failed: HTTP 400", recoverable: true } as ServerEvent;
    handle(error);
    handle(error);
    expect(useAppStore.getState().messages).toHaveLength(2);
    expect(useAppStore.getState().messages[0]).toEqual(previous);
    expect(useAppStore.getState().messages[1]).toMatchObject({ id: "system-compact-status", systemNoticeProcessing: false });
    expect(useAppStore.getState().draft).toBe("新的未发送草稿");
    expect(pushToast).not.toHaveBeenCalled();
  });

  it.each(["context.official_managed", "context.official_focus"])("keeps %s capability refusals informational", error_code => {
    const previous = { ...useAppStore.getState().messages[0], content: "完整回答", isStreaming: false, terminalStatus: "completed" as const };
    useAppStore.setState({ messages: [previous], isStreaming: false, draft: "保留草稿" });
    const message = "此连接不支持手动压缩。";
    const event = { type: "error", conversation_id: "conv-stream", error_type: "unsupported",
      error_code, message, recoverable: true } as ServerEvent;
    expect(handle(event)).toBe(true);
    expect(handle(event)).toBe(true);
    const { messages, draft } = useAppStore.getState();
    expect(messages).toHaveLength(2);
    expect(messages[0]).toBe(previous);
    expect(messages[1]).toMatchObject({ content: message, role: "system", systemNoticeProcessing: false });
    expect(messages[1].failureMessage).toBeUndefined();
    expect(draft).toBe("保留草稿");
    expect(pushToast).not.toHaveBeenCalled();
  });

  it.each([
    ["context.official_managed", "该会话的上下文由官方智能体管理。"],
    ["context.official_focus", "该官方智能体不支持自定义压缩重点。"],
    ["context.official_failed", "官方智能体压缩失败。"],
    ["context.owner_unavailable", "无法确认当前会话的账号。"],
    ["context.compact_failed", "模型鉴权失败，请检查 API Key 和模型设置。（HTTP 401）"],
  ])("isolates %s from a completed answer and preserves the actual diagnostic", (error_code, message) => {
    const previous = { ...useAppStore.getState().messages[0], content: "完整回答", isStreaming: false, terminalStatus: "completed" as const };
    useAppStore.setState({ messages: [previous], isStreaming: false, draft: "保留草稿" });
    useAppStore.getState().upsertSystemMessage("system-compact-status", "", { processing: true });
    const error = { type: "error", conversation_id: "conv-stream", error_type: "context", error_code,
      client_command_type: "context.compact", message, recoverable: true } as ServerEvent;
    expect(handle(error)).toBe(true);
    expect(handle(error)).toBe(true);
    const state = useAppStore.getState();
    expect(state.messages).toHaveLength(2);
    expect(state.messages[0]).toBe(previous);
    expect(state.messages[1]).toMatchObject({ role: "system", id: "system-compact-status",
      systemNoticeProcessing: false, content: message, failureMessage: message });
    expect(state).toMatchObject({ isStreaming: false, draft: "保留草稿" });
    expect(pushToast).not.toHaveBeenCalled();
  });

  it("restores the source after a rejected switch without erasing its transcript or draft", () => {
    const messages = useAppStore.getState().messages;
    useAppStore.setState({ pendingConversationSwitchId: "missing-target", draft: "unsent prompt" });
    expect(handle({ type: "error", conversation_id: "missing-target", error_code: "workspace_missing",
      message: "Target workspace missing" } as ServerEvent)).toBe(true);
    expect(useAppStore.getState()).toMatchObject({ conversationId: "conv-stream", pendingConversationSwitchId: null,
      messages, draft: "unsent prompt", isStreaming: true });
    expect(pushToast).toHaveBeenCalledWith("Target workspace missing", "error", 6000);
  });

  it("projects started, delta and completed into one authoritative answer block", () => {
    expect(handle({
      type: "item.started",
      item: { id: "agent-message", type: "agent_message", text: "", status: "in_progress" },
      message_id: "assistant-stream",
    } as ServerEvent)).toBe(true);
    expect(handle({
      type: "agent_message.delta",
      item_id: "agent-message",
      delta: "Done",
      message_id: "assistant-stream",
    } as ServerEvent)).toBe(true);

    let message = useAppStore.getState().messages[0];
    expect(message.content).toBe("");
    expect(message.blocks).toEqual([{
      type: "text",
      itemId: "agent-message",
      content: "Done",
      status: "in_progress",
      isStreaming: true,
    }]);
    let turns = projectMessagesToTurns(useAppStore.getState().messages, true);
    expect(turns[0]?.activeCell).toEqual(expect.objectContaining({
      kind: "streaming_assistant_tail",
      partialMarkdown: "Done",
    }));
    expect(turns[0]?.committedCells).toEqual([]);
    expect(turns[0]?.finalAnswerCell).toBeNull();

    expect(handle({
      type: "item.completed",
      item: {
        id: "agent-message",
        type: "agent_message",
        text: "Done",
        source: "model_final",
        status: "completed",
      },
      finish_reason: "stop",
      message_id: "assistant-stream",
    } as ServerEvent)).toBe(true);

    message = useAppStore.getState().messages[0];
    expect(message.content).toBe("Done");
    expect(message.blocks).toEqual([{
      type: "text",
      itemId: "agent-message",
      content: "Done",
      source: "model_final",
      status: "completed",
      isStreaming: false,
      providerRaw: undefined,
      finishReason: "stop",
    }]);
    turns = projectMessagesToTurns(useAppStore.getState().messages, false);
    expect(turns[0]?.activeCell).toBeNull();
    expect(turns[0]?.committedCells).toEqual([]);
    expect(turns[0]?.finalAnswerCell?.markdownSource).toBe("Done");
  });

  it("restores a newly started run before it has produced visible content", () => {
    useAppStore.setState({
      messages: [{
        id: "assistant-old", role: "assistant", content: "Done", blocks: [],
        artifacts: [], timestamp: 1, isStreaming: false, terminalStatus: "completed",
      }],
      conversationMessages: {},
      conversationStreaming: { "conv-stream": false },
      isStreaming: false,
    });

    expect(handle({
      type: "stream_resume",
      conversation_id: "conv-stream",
      message_id: "assistant-new",
      turn_id: "turn-new",
      stream_status: "running",
      event_seq: 1,
      content_blocks: [],
      tool_states: [],
      tool_calls_pending: [],
    } as ServerEvent)).toBe(true);

    expect(useAppStore.getState().messages.map((message) => [message.id, message.isStreaming])).toEqual([
      ["assistant-old", false],
      ["assistant-new", true],
    ]);
    expect(useAppStore.getState().isStreaming).toBe(true);
  });

  it.each([
    ["context.budget_refresh_failed", false],
    ["context.budget_refresh_failed", true],
    ["context.live_projection_failed", false],
    ["context.live_projection_failed", true],
  ])("clears an obsolete token budget after %s (replayed=%s)", (errorCode, replayed) => {
    useAppStore.getState().setContextUsage({ used: 900, limit: 1000 });

    expect(handle({
      type: "error",
      conversation_id: "conv-stream",
      error_code: errorCode,
      error_type: "context",
      message: "Context was compacted and saved, but its token budget could not be refreshed",
      recoverable: false,
      replayed,
    } as ServerEvent)).toBe(true);

    expect(useAppStore.getState().contextUsage).toBeNull();
    expect(useAppStore.getState().messages[0].isStreaming).toBe(true);
  });

  it("streams provisional text without committing an answer and classifies the settled commentary", () => {
    handle({
      type: "item.started",
      item: {
        id: "pending-message",
        type: "agent_message",
        text: "",
        source: "pending",
        status: "in_progress",
      },
      message_id: "assistant-stream",
    } as ServerEvent);
    handle({
      type: "agent_message.delta",
      item_id: "pending-message",
      delta: "我先从官方气象源确认一下。",
      source: "pending",
      message_id: "assistant-stream",
    } as ServerEvent);

    expect(useAppStore.getState().messages[0]?.blocks).toEqual([
      expect.objectContaining({
        type: "text",
        itemId: "pending-message",
        content: "我先从官方气象源确认一下。",
        isStreaming: true,
      }),
    ]);
    expect(useAppStore.getState().messages[0]?.blocks?.[0]).toHaveProperty("source", "pending");

    let turns = projectMessagesToTurns(useAppStore.getState().messages, true);
    expect(turns[0]?.activeCell).toMatchObject({
      kind: "streaming_assistant_tail", source: "pending", partialMarkdown: "我先从官方气象源确认一下。",
    });
    expect(turns[0]?.finalAnswerCell).toBeNull();
    expect(turns[0]?.committedCells).toEqual([]);

    handle({
      type: "item.completed",
      item: {
        id: "pending-message",
        type: "agent_message",
        text: "我先从官方气象源确认一下。",
        source: "commentary",
        status: "completed",
      },
      message_id: "assistant-stream",
    } as ServerEvent);

    expect(useAppStore.getState().messages[0]).toMatchObject({
      content: "",
      blocks: [expect.objectContaining({
        type: "text",
        itemId: "pending-message",
        source: "commentary",
        status: "completed",
      })],
    });
    turns = projectMessagesToTurns(useAppStore.getState().messages, true);
    expect(turns[0]?.activeCell).toBeNull();
    expect(turns[0]?.finalAnswerCell).toBeNull();
    expect(turns[0]?.committedCells).toEqual([
      expect.objectContaining({
        kind: "thinking",
        source: "commentary",
        content: "我先从官方气象源确认一下。",
      }),
    ]);

    useAppStore.setState((state) => ({
      messages: state.messages.map((message) => ({
        ...message,
        blocks: message.blocks?.map((block) => block.type === "text"
          ? { ...block, source: "commentary", status: "in_progress", isStreaming: true }
          : block),
      })),
    }));
    handle({
      type: "item.completed",
      item: {
        id: "pending-message",
        type: "agent_message",
        text: "Legacy completion without a source.",
        status: "completed",
      },
      message_id: "assistant-stream",
    } as ServerEvent);

    expect(useAppStore.getState().messages[0]?.blocks?.[0]).toMatchObject({
      type: "text",
      source: "model_final",
      content: "Legacy completion without a source.",
      isStreaming: false,
    });
  });

  it("flushes and removes pending raw reasoning before an agent message starts", () => {
    let pendingThinking: (() => void) | undefined;
    const delayedThinkingBuffer: StreamBuffer = {
      push: (chunk, conversationId, _source, metadata, messageId) => {
        pendingThinking = () => useAppStore.getState().appendThinkingChunk(
          chunk,
          conversationId,
          metadata,
          messageId,
        );
      },
      flush: vi.fn(() => {
        pendingThinking?.();
        pendingThinking = undefined;
      }),
      destroy: vi.fn(),
    };
    const delayedHandlers = {
      textStreamBuffer: handlers.textStreamBuffer,
      thinkingStreamBuffer: delayedThinkingBuffer,
    };

    handleChatStreamEvent({
      type: "thinking_delta",
      content: "The date is 2026-08-02.",
      source: "provider",
      provider_reasoning_type: "reasoning_content",
      message_id: "assistant-stream",
    } as ServerEvent, "conv-stream", delayedHandlers);
    handleChatStreamEvent({
      type: "item.started",
      item: {
        id: "final-message",
        type: "agent_message",
        source: "model_final",
        status: "in_progress",
      },
      message_id: "assistant-stream",
    } as ServerEvent, "conv-stream", delayedHandlers);

    expect(delayedThinkingBuffer.flush).toHaveBeenCalledOnce();
    expect(useAppStore.getState().messages[0]?.blocks).toEqual([
      expect.objectContaining({
        type: "text",
        itemId: "final-message",
      }),
    ]);
    expect(useAppStore.getState().messages[0]?.blocks?.[0]).toHaveProperty("source", "model_final");
  });

  it("flushes pending thinking before final text at item completion", () => {
    let pendingThinking: (() => void) | undefined;
    let pendingText: (() => void) | undefined;
    const delayedThinkingBuffer: StreamBuffer = {
      push: (chunk, conversationId, _source, metadata, messageId) => {
        pendingThinking = () => useAppStore.getState().appendThinkingChunk(
          chunk,
          conversationId,
          metadata,
          messageId,
        );
      },
      flush: vi.fn(() => {
        pendingThinking?.();
        pendingThinking = undefined;
      }),
      destroy: vi.fn(),
    };
    const delayedTextBuffer: StreamBuffer = {
      push: (chunk, conversationId, itemId, _metadata, messageId) => {
        pendingText = () => useAppStore.getState().appendAgentMessageDelta(
          itemId || "agent-message",
          chunk,
          conversationId,
          messageId,
        );
      },
      flush: vi.fn(() => {
        pendingText?.();
        pendingText = undefined;
      }),
      destroy: vi.fn(),
    };
    const delayedHandlers = {
      textStreamBuffer: delayedTextBuffer,
      thinkingStreamBuffer: delayedThinkingBuffer,
    };

    handleChatStreamEvent({
      type: "thinking_delta",
      content: "Checked the repository.",
      source: "provider",
      provider_reasoning_type: "reasoning_summary_text",
      message_id: "assistant-stream",
    } as ServerEvent, "conv-stream", delayedHandlers);
    handleChatStreamEvent({
      type: "agent_message.delta",
      item_id: "final-message",
      delta: "Done",
      message_id: "assistant-stream",
    } as ServerEvent, "conv-stream", delayedHandlers);
    handleChatStreamEvent({
      type: "item.completed",
      item: {
        id: "final-message",
        type: "agent_message",
        text: "Done",
        source: "model_final",
        status: "completed",
      },
      message_id: "assistant-stream",
    } as ServerEvent, "conv-stream", delayedHandlers);

    expect(delayedThinkingBuffer.flush).toHaveBeenCalledOnce();
    expect(delayedTextBuffer.flush).toHaveBeenCalledOnce();
    expect(useAppStore.getState().messages[0]?.blocks).toEqual([
      expect.objectContaining({
        type: "thinking",
        content: "Checked the repository.",
      }),
      expect.objectContaining({
        type: "text",
        content: "Done",
        isStreaming: false,
      }),
    ]);
  });

  it("keeps a public reasoning summary when the final message starts", () => {
    handle({
      type: "thinking_delta",
      content: "Checked the request and selected the minimal fix.",
      source: "provider",
      provider_reasoning_type: "reasoning_summary_text",
      message_id: "assistant-stream",
    } as ServerEvent);
    handle({
      type: "item.started",
      item: {
        id: "final-message",
        type: "agent_message",
        source: "model_final",
        status: "in_progress",
      },
      message_id: "assistant-stream",
    } as ServerEvent);

    expect(useAppStore.getState().messages[0]?.blocks).toEqual([
      expect.objectContaining({
        type: "thinking",
        content: "Checked the request and selected the minimal fix.",
        providerReasoningType: "reasoning_summary_text",
      }),
      expect.objectContaining({ type: "text", itemId: "final-message" }),
    ]);
  });

  it("starts a new reasoning block when the provider moves to the next summary part", () => {
    const part = (content: string, contentIndex: number) => ({
      type: "thinking_delta" as const,
      content,
      source: "provider",
      visibility: "timeline",
      phase: "model",
      provider_reasoning_type: "reasoning_summary_text",
      item_id: "reasoning-1",
      content_index: contentIndex,
      message_id: "assistant-stream",
    });
    handle(part("**Formatting metric tables**", 0) as ServerEvent);
    handle(part("**Compiling grouped metric tables**", 1) as ServerEvent);
    handle(part("\n\nDone", 1) as ServerEvent);

    expect(useAppStore.getState().messages[0]?.blocks).toEqual([
      expect.objectContaining({
        type: "thinking",
        content: "**Formatting metric tables**",
        item_id: "reasoning-1",
        content_index: 0,
      }),
      expect.objectContaining({
        type: "thinking",
        content: "**Compiling grouped metric tables**\n\nDone",
        item_id: "reasoning-1",
        content_index: 1,
      }),
    ]);
  });

  it("keeps reasoning item identity when a stream resumes before the next delta", () => {
    handle({
      type: "stream_resume",
      conversation_id: "conv-stream",
      message_id: "assistant-stream",
      turn_id: "turn-resumed",
      content_blocks: [{
        type: "thinking",
        content: "Before reconnect",
        source: "provider",
        visibility: "timeline",
        provider_reasoning_type: "reasoning_summary_text",
        item_id: "summary-item",
        content_index: 0,
        lifecycle: "delta",
      }],
      tool_states: [],
    } as unknown as ServerEvent);

    handle({
      type: "thinking_delta",
      conversation_id: "conv-stream",
      message_id: "assistant-stream",
      content: " and after reconnect",
      source: "provider",
      visibility: "timeline",
      provider_reasoning_type: "reasoning_summary_text",
      item_id: "summary-item",
      content_index: 0,
      lifecycle: "delta",
    } as unknown as ServerEvent);

    expect(useAppStore.getState().messages[0]?.blocks).toEqual([
      expect.objectContaining({
        type: "thinking",
        content: "Before reconnect and after reconnect",
        item_id: "summary-item",
        content_index: 0,
        providerReasoningType: "reasoning_summary_text",
      }),
    ]);
  });

  it("routes interleaved reasoning deltas by provider item identity", () => {
    handle({
      type: "thinking_delta",
      content: "A",
      item_id: "reasoning-1",
      content_index: 0,
      lifecycle: "delta",
      message_id: "assistant-stream",
    } as ServerEvent);
    handle({
      type: "item.started",
      item: { id: "answer-1", type: "agent_message" },
      message_id: "assistant-stream",
    } as ServerEvent);
    handle({
      type: "thinking_delta",
      content: "B",
      item_id: "reasoning-1",
      content_index: 0,
      lifecycle: "delta",
      message_id: "assistant-stream",
    } as ServerEvent);

    const blocks = useAppStore.getState().messages[0]?.blocks ?? [];
    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toMatchObject({
      type: "thinking",
      item_id: "reasoning-1",
      content: "AB",
    });
    expect(blocks[1]).toMatchObject({ type: "text", itemId: "answer-1" });
  });

  it("settles thinking when a typed tool lifecycle starts", () => {
    handle({
      type: "thinking_delta",
      content: "Inspecting the repository",
      source: "provider",
      provider_reasoning_type: "reasoning_content",
      message_id: "assistant-stream",
    } as ServerEvent);

    expect(useAppStore.getState().messages[0]?.isThinkingStreaming).toBe(true);

    handle({
      type: "tool_call",
      id: "read-1",
      name: "read_file",
      args: { file_path: "README.md" },
      status: "running",
      activity_kind: "fileRead",
      result_kind: "file",
      message_id: "assistant-stream",
    } as ServerEvent);

    expect(useAppStore.getState().messages[0]?.isThinkingStreaming).toBe(false);
    expect(useAppStore.getState().messages[0]?.blocks).toEqual([
      expect.objectContaining({ type: "tool_call", record: expect.objectContaining({ id: "read-1" }) }),
    ]);
  });

  it("removes raw reasoning on its explicit lifecycle end", () => {
    handle({
      type: "thinking_delta",
      content: "Temporary raw reasoning",
      source: "provider",
      provider_reasoning_type: "reasoning_content",
      item_id: "reasoning-raw",
      lifecycle: "delta",
      message_id: "assistant-stream",
    } as ServerEvent);

    expect(useAppStore.getState().messages[0]?.blocks).toHaveLength(1);

    handle({
      type: "thinking_delta",
      content: "",
      source: "provider",
      provider_reasoning_type: "reasoning_content",
      item_id: "reasoning-raw",
      lifecycle: "end",
      message_id: "assistant-stream",
    } as ServerEvent);

    expect(useAppStore.getState().messages[0]?.isThinkingStreaming).toBe(false);
    expect(useAppStore.getState().messages[0]?.blocks).toEqual([]);
  });

  it("keeps background output and permission details with the owner of a reused tool id", () => {
    const toolOutputBuffer = createToolOutputStreamBuffer();
    const outputHandlers = { ...handlers, toolOutputBuffer };
    const foreground = { conversation_id: "conv-stream", message_id: "assistant-stream" };
    const background = { conversation_id: "conv-background", message_id: "assistant-background" };
    useAppStore.setState(state => ({
      conversationMessages: { "conv-background": [{ ...state.messages[0], id: background.message_id }] },
      conversationStreaming: { ...state.conversationStreaming, "conv-background": true },
    }));
    const id = "same-tool";
    for (const owner of [foreground, background]) handle({
      ...owner, type: "tool_call", id, name: "run_command", args: {}, status: "running",
    } as ServerEvent);
    const focus = { kind: "tool_call" as const, id, conversationId: foreground.conversation_id };
    const records = () => useAppStore.getState().inspectorEntries.filter(entry => entry.targetId === id);
    const visible = () => records().filter(entry => entryMatchesInspectorFocus(entry, focus, foreground.conversation_id));
    try {
      for (const output of ["first", " second"]) handleChatStreamEvent({
        ...background, type: "tool_output_delta", id, output, stream: "stdout",
      } as ServerEvent, foreground.conversation_id, outputHandlers);
      toolOutputBuffer.flush();
      expect(records()).toHaveLength(2);
      expect(visible().map(entry => entry.payload.event)).toEqual(["tool_call"]);
      expect(records().at(-1)?.payload).toMatchObject({ ...background, event: "tool_output_delta", output: " second" });
      handle({ ...background, type: "permission.decision", tool_call_id: id, tool_name: "run_command",
        decision: "ask", source: "policy", scope: { boundary: "background" } } as ServerEvent);
      expect(records().at(-1)?.payload).toMatchObject({ ...background, event: "permission.decision", decision: "ask" });
      expect(visible().map(entry => entry.payload.event)).toEqual(["tool_call"]);
      handle({ ...foreground, type: "tool_output_delta", id, output: "active", stream: "stdout" } as ServerEvent);
      expect(visible().map(entry => entry.payload.output)).toEqual(["active"]);
      expect(records()).toHaveLength(2);
      expect(records()[0]?.payload).toMatchObject({ ...background, event: "permission.decision" });
      const state = useAppStore.getState();
      expect(getToolCallsFromMessage(state.messages[0])[0]).toMatchObject({ status: "running", stdoutPreview: "active" });
      expect(getToolCallsFromMessage(state.conversationMessages["conv-background"][0])[0])
        .toMatchObject({ status: "pending", stdoutPreview: "first second" });
    } finally {
      toolOutputBuffer.destroy();
    }
  });

  it("keeps identical tool, message and turn ids separate after a fresh resume", () => {
    const owners = ["conv-stream", "conv-background"];
    const id = "shared-resume";
    const scope = { message_id: "assistant-stream", turn_id: "same-turn" };
    const record = { id, name: "run_command", args: {}, status: "running", turn_id: scope.turn_id };
    resetStreamResumePages();
    try {
      for (const [index, conversation_id] of owners.entries()) {
        handle({ type: "stream_resume", ...scope, conversation_id, stream_status: "running",
          event_seq: index ? 10 : 100, tool_calls_pending: [record],
          content_blocks: [{ type: "tool_call", record }] } as ServerEvent);
      }
      for (const [index, conversation_id] of owners.entries()) {
        const output = { type: "tool_output_delta", ...scope, conversation_id, id, stream: "stdout" };
        handle({ ...output, output: "covered", source_event_seq: 10 } as ServerEvent);
        handle({ ...output, output: conversation_id, source_event_seq: index ? 11 : 101 } as ServerEvent);
      }
      const { inspectorEntries, messages, conversationMessages } = useAppStore.getState();
      expect(inspectorEntries.filter(entry => entry.targetId === id).map(entry => [entry.conversationId, entry.payload.output]))
        .toEqual(owners.map(owner => [owner, owner]));
      expect(getToolCallsFromMessage(messages[0])[0]?.stdoutPreview).toBe(owners[0]);
      expect(getToolCallsFromMessage(conversationMessages[owners[1]][0])[0]?.stdoutPreview).toBe(owners[1]);
    } finally {
      resetStreamResumePages();
    }
  });

  it("keeps rejected projection diagnostics scoped when only the transport supplies the owner", () => {
    handle({ type: "tool_output_delta", message_id: "assistant-stream", id: "unmatched-tool", output: "diagnostic" } as ServerEvent);
    const entries = useAppStore.getState().inspectorEntries.filter(entry => entry.targetId === "unmatched-tool");
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ conversationId: "conv-stream",
      payload: { projected: false, projection_reason: "tool_call_not_found", message_id: "assistant-stream" } });
  });

  it("does not add permission decisions as generic transcript progress", () => {
    handle({
      type: "tool_call",
      id: "write-1",
      name: "write_file",
      args: { file_path: "a.txt" },
      status: "running",
      message_id: "assistant-stream",
    } as ServerEvent);
    handle({
      type: "permission.decision",
      tool_call_id: "write-1",
      tool_name: "write_file",
      decision: "ask",
      source: "policy",
      message_id: "assistant-stream",
    } as ServerEvent);

    const tool = getToolCallsFromMessage(useAppStore.getState().messages[0])[0];
    expect(tool).toMatchObject({
      id: "write-1",
      status: "pending",
      transition: "waiting_approval",
      waitingOn: "approval",
    });
  });

  it("projects a live legacy raster image as a stable artifact without fabricating markdown", () => {
    const event = {
      type: "image_chunk",
      conversation_id: "conv-stream",
      message_id: "assistant-stream",
      media_type: "image/png",
      image_data: "iVBORw0KGgo=",
      event_id: "session-1:image-1",
      tool_call_id: "image-call-1",
    } as unknown as ServerEvent;

    expect(handle(event)).toBe(true);
    expect(handle(event)).toBe(true);

    const message = useAppStore.getState().messages[0];
    expect(message.content).toBe("");
    expect(message.blocks).toEqual([]);
    expect(message.artifacts).toEqual([
      expect.objectContaining({
        artifactId: expect.stringMatching(/^legacy-image-/),
        kind: "image",
        source: "image_generation",
        toolCallId: "image-call-1",
        summary: "Generated PNG image (legacy stream)",
        bytes: 8,
        mediaType: "image/png",
        url: "data:image/png;base64,iVBORw0KGgo=",
      }),
    ]);
    expect(useAppStore.getState().inspectorEntries).toEqual([]);
  });

  it("keeps replay-omitted legacy image metadata in Inspector without inventing an artifact", () => {
    expect(handle({
      type: "image_chunk",
      conversation_id: "conv-stream",
      message_id: "assistant-stream",
      media_type: "image/png",
      image_data_omitted: true,
      image_data_size: 12,
      event_id: "session-1:image-replay",
      replayed: true,
    } as unknown as ServerEvent)).toBe(true);

    expect(useAppStore.getState().messages[0].artifacts).toEqual([]);
    expect(useAppStore.getState().inspectorEntries).toEqual([
      expect.objectContaining({
        targetKind: "artifact",
        targetId: expect.stringMatching(/^legacy-image-/),
        payload: {
          event: "image_chunk",
          conversation_id: "conv-stream",
          message_id: "assistant-stream",
          media_type: "image/png",
          image_data_size: 12,
          image_data_omitted: true,
          replayed: true,
          projected: false,
        },
      }),
    ]);
  });

  it("routes command output by the backend tool_call_id", () => {
    for (const id of ["cmd-1", "cmd-2"]) {
      handle({
        type: "tool_call",
        id,
        name: "run_command",
        args: { command: id },
        status: "running",
        message_id: "assistant-stream",
      } as ServerEvent);
    }
    handle({
      type: "command_output_chunk",
      id: "cmd-1",
      tool_call_id: "cmd-1",
      content: "first-only",
      stream: "stdout",
      message_id: "assistant-stream",
    } as ServerEvent);

    const tools = getToolCallsFromMessage(useAppStore.getState().messages[0]);
    expect(tools.find((tool) => tool.id === "cmd-1")?.outputPreview).toContain("first-only");
    expect(tools.find((tool) => tool.id === "cmd-2")?.outputPreview ?? "").not.toContain("first-only");
  });

  it("never falls back to a different command when an explicit tool id is unknown", () => {
    handle({
      type: "tool_call",
      id: "cmd-running",
      name: "run_command",
      args: { command: "npm test" },
      status: "running",
      message_id: "assistant-stream",
    } as ServerEvent);
    handle({
      type: "command_output_chunk",
      conversation_id: "conv-stream",
      message_id: "assistant-stream",
      turn_id: "turn-1",
      id: "cmd-missing",
      tool_call_id: "cmd-missing",
      content: "must-not-leak",
      stream: "stderr",
    } as ServerEvent);

    const tool = getToolCallsFromMessage(useAppStore.getState().messages[0])[0];
    expect(tool.outputPreview ?? "").not.toContain("must-not-leak");
    expect(useAppStore.getState().inspectorEntries.at(-1)).toMatchObject({
      targetKind: "tool_call",
      targetId: "cmd-missing",
      payload: {
        event: "command_output_chunk",
        conversation_id: "conv-stream",
        message_id: "assistant-stream",
        turn_id: "turn-1",
        id: "cmd-missing",
        tool_call_id: "cmd-missing",
        stream: "stderr",
        output: "must-not-leak",
        projected: false,
      },
    });
  });

  it("falls back to the latest running command only when the backend omits tool identity", () => {
    for (const id of ["cmd-first", "cmd-latest"]) {
      handle({
        type: "tool_call",
        id,
        name: "run_command",
        args: { command: id },
        status: "running",
        message_id: "assistant-stream",
      } as ServerEvent);
    }
    handle({
      type: "command_output_chunk",
      conversation_id: "conv-stream",
      message_id: "assistant-stream",
      turn_id: "turn-2",
      content: "latest-only",
      stream: "stdout",
    } as ServerEvent);

    const tools = getToolCallsFromMessage(useAppStore.getState().messages[0]);
    expect(tools.find((tool) => tool.id === "cmd-first")?.outputPreview ?? "").not.toContain("latest-only");
    expect(tools.find((tool) => tool.id === "cmd-latest")?.outputPreview).toContain("latest-only");
    expect(useAppStore.getState().inspectorEntries.at(-1)).toMatchObject({
      targetKind: "tool_call",
      targetId: "cmd-latest",
      payload: expect.objectContaining({
        turn_id: "turn-2",
        stream: "stdout",
        output: "latest-only",
        projected: true,
      }),
    });
  });

  it("records unprojected command output against the owning message", () => {
    handle({
      type: "command_output_chunk",
      conversation_id: "conv-stream",
      message_id: "assistant-stream",
      content: "orphan output",
      stream: "stdout",
    } as ServerEvent);

    expect(useAppStore.getState().inspectorEntries.at(-1)).toMatchObject({
      targetKind: "message",
      targetId: "assistant-stream",
      payload: expect.objectContaining({
        conversation_id: "conv-stream",
        message_id: "assistant-stream",
        stream: "stdout",
        output: "orphan output",
        projected: false,
      }),
    });
  });

  it("keeps command output in a strict 64K head-tail buffer", () => {
    handle({
      type: "tool_call",
      id: "cmd-bounded",
      name: "run_command",
      args: { command: "long" },
      status: "running",
      message_id: "assistant-stream",
    } as ServerEvent);
    handle({
      type: "command_output_chunk",
      id: "cmd-bounded",
      tool_call_id: "cmd-bounded",
      content: `HEAD${"x".repeat(80_000)}TAIL`,
      stream: "stdout",
      message_id: "assistant-stream",
    } as ServerEvent);

    const output = getToolCallsFromMessage(useAppStore.getState().messages[0])[0]?.outputPreview ?? "";
    expect(output.length).toBeLessThanOrEqual(64 * 1024);
    expect(output.startsWith("HEAD")).toBe(true);
    expect(output.endsWith("TAIL")).toBe(true);
    expect(output).toContain("characters omitted");
  });

  it("closes rejected output before starting a distinct item", () => {
    const firstId = "iter-1:agent-message:1";
    const secondId = "iter-1:agent-message:2";
    handle({
      type: "item.started",
      item: { id: firstId, type: "agent_message", text: "", status: "in_progress" },
      message_id: "assistant-stream",
    } as ServerEvent);
    handle({
      type: "agent_message.delta", item_id: firstId, delta: "rejected", message_id: "assistant-stream",
    } as ServerEvent);
    handle({
      type: "item.completed",
      item: { id: firstId, type: "agent_message", text: "rejected", source: "cancelled", status: "cancelled" },
      message_id: "assistant-stream",
    } as ServerEvent);
    handle({
      type: "item.started",
      item: { id: secondId, type: "agent_message", text: "", status: "in_progress" },
      message_id: "assistant-stream",
    } as ServerEvent);
    handle({
      type: "agent_message.delta", item_id: secondId, delta: "accepted", message_id: "assistant-stream",
    } as ServerEvent);

    const blocks = useAppStore.getState().messages[0]?.blocks;
    expect(blocks).toHaveLength(2);
    expect(blocks?.[0]).toEqual(expect.objectContaining({ content: "rejected", status: "cancelled", isStreaming: false }));
    expect(blocks?.[1]).toEqual(expect.objectContaining({ content: "accepted", isStreaming: true }));
  });

  it("settles an unfinished item as partial when done arrives", () => {
    handle({
      type: "item.started",
      item: { id: "agent-message", type: "agent_message", text: "", status: "in_progress" },
      message_id: "assistant-stream",
    } as ServerEvent);
    handle({
      type: "agent_message.delta", item_id: "agent-message", delta: "partial", message_id: "assistant-stream",
    } as ServerEvent);
    handle({
      type: "done", status: "failed", conversation_id: "conv-stream", message_id: "assistant-stream",
    } as ServerEvent);

    const message = useAppStore.getState().messages[0];
    expect(message.content).toBe("partial");
    expect(message.terminalStatus).toBe("failed");
    expect(message.blocks?.[0]).toEqual(expect.objectContaining({
      content: "partial",
      status: "partial",
      isStreaming: false,
    }));
  });

  it("does not replace an authoritative deferred Provider trace with the reduced done fallback", () => {
    useAppStore.setState({
      inspectorEntries: [{
        targetKind: "provider",
        targetId: "iter:1:provider:1",
        timestamp: 1,
        payload: {
          kind: "provider_trace",
          diagnostics_deferred: true,
          finish_reason: "end_turn",
        },
      }],
    });

    handle({
      type: "done",
      status: "completed",
      conversation_id: "conv-stream",
      message_id: "assistant-stream",
      usage: { input_tokens: 29, output_tokens: 14 },
      provider_raw: {
        provider: "custom",
        trace_id: "iter:1:provider:1",
        usage: { input_tokens: 29, output_tokens: 14 },
      },
    } as unknown as ServerEvent);

    expect(useAppStore.getState().inspectorEntries).toEqual([{
      targetKind: "provider",
      targetId: "iter:1:provider:1",
      timestamp: 1,
      payload: {
        kind: "provider_trace",
        diagnostics_deferred: true,
        finish_reason: "end_turn",
      },
    }]);
  });

  it.each([
    { error_type: "api", provider_error_type: "network", message: "模型服务网络请求失败，请稍后重试。" },
    { error_type: "official_agent", message: "ACP_SESSION_LOAD_UNAVAILABLE" },
  ])("keeps an owned $error_type failure inline without duplicating it in a global toast", (failure) => {
    handle({ type: "error", conversation_id: "conv-stream", message_id: "assistant-stream",
      ...failure, recoverable: true } as ServerEvent);
    handle({ type: "done", conversation_id: "conv-stream", message_id: "assistant-stream", status: "failed" } as ServerEvent);
    const errors = projectMessagesToTurns(useAppStore.getState().messages, false)[0].committedCells.filter(cell => cell.kind === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ message: failure.message, recoverable: true });
    expect(pushToast).not.toHaveBeenCalled();
  });

  it("keeps official startup errors visible before an assistant turn is mounted", () => {
    useAppStore.setState({ messages: [], conversationMessages: {}, isStreaming: false, conversationStreaming: {} });
    handle({ type: "error", conversation_id: "conv-stream", message_id: "before-admission", message: "Agent startup failed",
      error_type: "official_agent", recoverable: true } as ServerEvent);
    expect(pushToast).toHaveBeenCalledWith("Agent startup failed", "error", 6000);
  });

  it("renders one terminal error after a recoverable error", () => {
    handle({
      type: "error",
      conversation_id: "conv-stream",
      message: "network unavailable",
      error_type: "network",
      recoverable: true,
    } as ServerEvent);
    expect(useAppStore.getState().messages.filter((message) => message.role === "system")).toHaveLength(0);

    handle({
      type: "done",
      status: "failed",
      conversation_id: "conv-stream",
      message_id: "assistant-stream",
    } as ServerEvent);

    const turns = projectMessagesToTurns(useAppStore.getState().messages, false);
    const errorCells = turns[0]?.committedCells.filter((cell) => cell.kind === "error") ?? [];
    expect(errorCells).toHaveLength(1);
    expect(errorCells[0]).toEqual(expect.objectContaining({
      message: "network unavailable",
      recoverable: true,
    }));
    expect(useAppStore.getState().messages[0]?.failureRecoverable).toBe(true);
  });

  it("keeps a fatal authentication failure on the assistant turn without appending a system notice", () => {
    handle({
      type: "error",
      conversation_id: "conv-stream",
      message: "401 Unauthorized: invalid api key",
      error_type: "auth",
      recoverable: false,
    } as ServerEvent);

    const messages = useAppStore.getState().messages;
    expect(messages.filter((message) => message.role === "system")).toHaveLength(0);
    expect(messages[0]?.role).toBe("assistant");
    expect(messages[0]?.terminalStatus).toBe("failed");
    expect(messages[0]?.failureMessage).toBe("401 Unauthorized: invalid api key");
    expect(pushToast).toHaveBeenCalledWith(expect.stringContaining("API Key"), "error", 6000);
  });

  it.each(["failed", "partial"])("retains the original published recoverable error when DONE commits %s", (status) => {
    const failure = "Network error: the public gateway closed the response.\n  Retry details: https://example.com/request?id=public";
    handle({ type: "error", conversation_id: "conv-stream", message_id: "assistant-stream", message: failure,
      error_type: "network", provider_error_type: "network", recoverable: true } as ServerEvent);
    expect(useAppStore.getState().messages[0].isStreaming).toBe(true);
    handle({ type: "done", conversation_id: "conv-stream", message_id: "assistant-stream", status } as ServerEvent);
    expect(useAppStore.getState().messages[0]).toMatchObject({ terminalStatus: status, failureMessage: failure });
    const errors = projectMessagesToTurns(useAppStore.getState().messages, false)[0].committedCells.filter(cell => cell.kind === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ message: failure, source: "agent" });
    expect(pushToast).not.toHaveBeenCalled();
  });

  it("keeps A's public recoverable error after switching to B and clears B's error after recovery", () => {
    const failureA = "401 Unauthorized: missing project role A.\n  https://example.com/failure-a";
    const failureB = "Network error: public failure B.\n  https://example.com/failure-b";
    handle({ type: "error", conversation_id: "conv-stream", message_id: "assistant-stream", message: failureA,
      error_type: "auth", provider_error_type: "auth", recoverable: true } as ServerEvent);
    const messagesA = useAppStore.getState().messages;
    useAppStore.setState({ conversationId: "B", draft: "Keep B's unsent prompt", isStreaming: true,
      messages: [{ id: "assistant-B", role: "assistant", content: "", blocks: [], artifacts: [], timestamp: 2, isStreaming: true }],
      conversationMessages: { "conv-stream": messagesA }, conversationStreaming: { "conv-stream": true, B: true } });
    handle({ type: "error", conversation_id: "B", message_id: "assistant-B", message: failureB,
      error_type: "network", provider_error_type: "network", recoverable: true } as ServerEvent);
    handle({ type: "done", conversation_id: "conv-stream", message_id: "assistant-stream", status: "failed" } as ServerEvent);
    expect(useAppStore.getState().conversationMessages["conv-stream"][0]).toMatchObject({ failureMessage: failureA, terminalStatus: "failed" });
    expect(useAppStore.getState().messages[0]).toMatchObject({ id: "assistant-B", isStreaming: true });
    expect(useAppStore.getState().messages[0].failureMessage).toBeUndefined();
    handle({ type: "done", conversation_id: "B", message_id: "assistant-B", status: "completed" } as ServerEvent);
    expect(useAppStore.getState().messages[0]).toMatchObject({ id: "assistant-B", terminalStatus: "completed" });
    expect(useAppStore.getState().messages[0].failureMessage).toBeUndefined();
    expect(useAppStore.getState().conversationMessages["conv-stream"][0].failureMessage).toBe(failureA);
    expect(useAppStore.getState().draft).toBe("Keep B's unsent prompt");
    expect(pushToast).not.toHaveBeenCalled();
  });

  it("keeps recoverable errors scoped to the matching concurrent turn", () => {
    useAppStore.setState({
      messages: [
        {
          id: "assistant-first",
          role: "assistant",
          content: "",
          blocks: [],
          artifacts: [],
          timestamp: 1,
          isStreaming: true,
        },
        {
          id: "assistant-second",
          role: "assistant",
          content: "",
          blocks: [],
          artifacts: [],
          timestamp: 2,
          isStreaming: true,
        },
      ],
    });

    handle({
      type: "error",
      conversation_id: "conv-stream",
      message_id: "assistant-first",
      message: "first turn failed",
      error_type: "network",
      recoverable: true,
    } as ServerEvent);
    handle({
      type: "error",
      conversation_id: "conv-stream",
      message_id: "assistant-second",
      message: "second turn failed",
      error_type: "network",
      recoverable: true,
    } as ServerEvent);

    handle({
      type: "done",
      status: "failed",
      conversation_id: "conv-stream",
      message_id: "assistant-second",
    } as ServerEvent);
    handle({
      type: "done",
      status: "failed",
      conversation_id: "conv-stream",
      message_id: "assistant-first",
    } as ServerEvent);

    const [first, second] = useAppStore.getState().messages;
    expect(first.failureMessage).toBe("first turn failed");
    expect(second.failureMessage).toBe("second turn failed");
    expect(first.failureRecoverable).toBe(true);
    expect(second.failureRecoverable).toBe(true);
  });

  it("uses authoritative fatal recoverability from done", () => {
    handle({
      type: "error",
      conversation_id: "conv-stream",
      message: "provider failed",
      error_type: "network",
      recoverable: true,
    } as ServerEvent);

    handle({
      type: "done",
      status: "failed",
      conversation_id: "conv-stream",
      message_id: "assistant-stream",
      failure_recoverable: false,
    } as unknown as ServerEvent);

    expect(useAppStore.getState().messages[0]).toMatchObject({
      failureMessage: "provider failed",
      failureRecoverable: false,
    });
  });

  it("shows a live global error without terminating the active conversation", () => {
    useAppStore.setState({
      workingDirectory: "C:\\workspace",
      conversations: [{
        id: "conv-stream",
        title: "Active conversation",
        updatedAt: "2026-08-16T00:00:00Z",
        workspaceRoot: "C:\\workspace",
      }],
    });

    expect(handle({
      type: "error",
      message: "Invalid JSON message",
      error_type: "protocol",
      recoverable: true,
    } as ServerEvent)).toBe(true);

    const state = useAppStore.getState();
    expect(pushToast).toHaveBeenCalledWith("Invalid JSON message", "error", 6000);
    expect(state.conversationId).toBe("conv-stream");
    expect(state.workingDirectory).toBe("C:\\workspace");
    expect(state.messages[0]).toMatchObject({ id: "assistant-stream", isStreaming: true });
    expect(state.isStreaming).toBe(true);
    expect(resetPendingUserMessagesForTests).not.toHaveBeenCalled();
  });

  it("shows a queue recovery error without changing the active turn or draft", () => {
    const message = "Queued commands could not be fully restored.";
    useAppStore.setState({ draft: "unsent draft" });
    const event = normalizeInboundServerEvent({ type: "error", message, recoverable: false,
      error_type: "storage", error_code: "user_message.queue.restore",
      error_details: { reason: "malformed_json", path: "queue.json" } });
    expect(event).not.toBeNull();
    expect(handle(event!)).toBe(true);
    expect(pushToast).toHaveBeenCalledWith(message, "error", 6000);
    expect(useAppStore.getState().messages[0]).toMatchObject({ id: "assistant-stream", isStreaming: true });
    expect(useAppStore.getState()).toMatchObject({ draft: "unsent draft", isStreaming: true, conversationId: "conv-stream" });
  });

  it("hydrates replayed owned errors without replaying destructive recovery or toasts", () => {
    useAppStore.setState({
      workingDirectory: "C:\\workspace",
      conversations: [{
        id: "conv-stream",
        title: "Active conversation",
        updatedAt: "2026-08-16T00:00:00Z",
        workspaceRoot: "C:\\workspace",
        worktreePath: "C:\\workspace\\.worktrees\\conv-stream",
        gitIsolated: true,
      }],
    });

    expect(handle({
      type: "error",
      conversation_id: "conv-stream",
      message_id: "assistant-stream",
      message: "Workspace is unavailable",
      error_type: "tool",
      error_code: "workspace_missing",
      recoverable: false,
      replayed: true,
    } as unknown as ServerEvent)).toBe(true);

    const state = useAppStore.getState();
    expect(pushToast).not.toHaveBeenCalled();
    expect(resetPendingUserMessagesForTests).not.toHaveBeenCalled();
    expect(state.workingDirectory).toBe("C:\\workspace");
    expect(state.conversations[0]).toMatchObject({
      id: "conv-stream",
      workspaceRoot: "C:\\workspace",
      worktreePath: "C:\\workspace\\.worktrees\\conv-stream",
      gitIsolated: true,
    });
    expect(state.messages[0]).toMatchObject({
      id: "assistant-stream",
      terminalStatus: "failed",
      failureMessage: "Workspace is unavailable",
    });
  });

  it("does not clear the active workspace for a background conversation failure", () => {
    useAppStore.setState({
      conversationId: "conv-active",
      workingDirectory: "C:\\active",
      conversations: [
        { id: "conv-active", title: "Active", updatedAt: "2026-08-16T00:00:00Z", workspaceRoot: "C:\\active" },
        { id: "conv-background", title: "Background", updatedAt: "2026-08-16T00:00:00Z", workspaceRoot: "C:\\background" },
      ],
    });

    expect(handleChatStreamEvent({
      type: "error",
      conversation_id: "conv-background",
      message_id: "assistant-background",
      message: "Workspace is unavailable",
      error_type: "tool",
      error_code: "workspace_missing",
      recoverable: false,
    } as unknown as ServerEvent, "conv-background", handlers)).toBe(true);

    const state = useAppStore.getState();
    expect(state.workingDirectory).toBe("C:\\active");
    expect(state.conversations.find((item) => item.id === "conv-background")).toMatchObject({
      workspaceRoot: "",
      worktreePath: "",
    });
  });

  it("restores the prior view when workspace admission rejects a pending switch", () => {
    useAppStore.setState({ conversationId: "conv-stream", pendingConversationSwitchId: "conv-target" });

    expect(handleChatStreamEvent({
      type: "error",
      conversation_id: "conv-target",
      message: "Workspace is not trusted",
      error_type: "workspace",
      error_code: "workspace_untrusted",
      recoverable: true,
    } as unknown as ServerEvent, "conv-target", handlers)).toBe(true);

    expect(useAppStore.getState().pendingConversationSwitchId).toBeNull();
    expect(useAppStore.getState().conversationId).toBe("conv-stream");
  });

  it("does not delete a conversation when conversation.not_found is replayed", () => {
    useAppStore.setState({
      conversations: [{
        id: "conv-stream",
        title: "Active conversation",
        updatedAt: "2026-08-16T00:00:00Z",
      }],
    });

    expect(handle({
      type: "error",
      conversation_id: "conv-stream",
      message_id: "assistant-stream",
      message: "Conversation not found",
      error_type: "tool",
      error_code: "conversation.not_found",
      recoverable: true,
      replayed: true,
    } as unknown as ServerEvent)).toBe(true);

    expect(useAppStore.getState().conversationId).toBe("conv-stream");
    expect(useAppStore.getState().conversations).toEqual([
      expect.objectContaining({ id: "conv-stream" }),
    ]);
    expect(pushToast).not.toHaveBeenCalled();
    expect(sendClientCommand).not.toHaveBeenCalled();
    expect(resetPendingUserMessagesForTests).not.toHaveBeenCalled();
  });

  it("clears pending provider progress when a live conversation is missing", () => {
    useAppStore.setState({
      pendingProviderProgress: {
        "conv-stream\u0000assistant-stream": [{
          type: "progress",
          id: "provider:connection:missing:iteration-1",
          stage: "status",
          status: "running",
          message: "正在重连",
          timestamp: 1,
        }],
        "conv-other\u0000assistant-other": [{
          type: "progress",
          id: "provider:connection:other:iteration-1",
          stage: "status",
          status: "running",
          message: "正在重连",
          timestamp: 1,
        }],
      },
    });

    expect(handle({
      type: "error",
      conversation_id: "conv-stream",
      message_id: "assistant-stream",
      message: "Conversation not found",
      error_type: "tool",
      error_code: "conversation.not_found",
      recoverable: true,
    } as unknown as ServerEvent)).toBe(true);

    expect(useAppStore.getState().pendingProviderProgress).toEqual({
      "conv-other\u0000assistant-other": [expect.objectContaining({
        id: "provider:connection:other:iteration-1",
      })],
    });
  });

  it("ignores lifecycle events targeted at an old assistant message", () => {
    expect(handle({
      type: "agent_message.delta",
      item_id: "agent-message",
      delta: "stale",
      message_id: "assistant-old",
    } as ServerEvent)).toBe(true);

    expect(useAppStore.getState().messages[0]?.blocks).toEqual([]);
  });

  it("projects process and tool events without treating their text as an answer", () => {
    handle({
      type: "agent.item",
      id: "process-1",
      item_id: "process-1",
      kind: "process_text",
      content: "Inspecting files",
      status: "completed",
      order: 3,
      seq: 42,
      message_id: "assistant-stream",
    } as ServerEvent);
    handle({
      type: "tool_call",
      id: "tool-1",
      name: "read_file",
      args: { path: "README.md" },
      status: "running",
      message_id: "assistant-stream",
    } as ServerEvent);
    handle({
      type: "tool_result",
      id: "tool-1",
      summary: "Read README",
      status: "success",
      is_error: false,
      message_id: "assistant-stream",
    } as ServerEvent);

    const message = useAppStore.getState().messages[0];
    expect(message.content).toBe("");
    expect(message.blocks).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "process", id: "process-1", order: 3 }),
      expect.objectContaining({ type: "tool_call" }),
    ]));
    const process = message.blocks?.find((block) => block.type === "process");
    expect(process).not.toHaveProperty("seq");
    expect(getToolCallsFromMessage(message)[0]).toEqual(expect.objectContaining({
      id: "tool-1",
      status: "success",
    }));
  });

  it("extends a running process item with agent.item.delta instead of resending it", () => {
    handle({
      type: "agent.item",
      id: "it:model-output:commentary",
      item_id: "it:model-output:commentary",
      kind: "process_text",
      content: "Let me check",
      status: "running",
      source: "commentary",
      message_id: "assistant-stream",
    } as ServerEvent);
    handle({
      type: "agent.item.delta",
      item_id: "it:model-output:commentary",
      delta: " the tests first.",
      message_id: "assistant-stream",
    } as ServerEvent);
    // A delta for an item that was never announced creates nothing.
    handle({
      type: "agent.item.delta",
      item_id: "never-announced",
      delta: "x",
      message_id: "assistant-stream",
    } as ServerEvent);

    const processBlocks = (useAppStore.getState().messages[0]?.blocks ?? []).filter(
      (block) => block.type === "process",
    );
    expect(processBlocks).toHaveLength(1);
    expect(processBlocks[0]).toEqual(expect.objectContaining({
      id: "it:model-output:commentary",
      content: "Let me check the tests first.",
      status: "running",
    }));
  });

  it("keeps debug and retracted process evidence in Inspector without rendering it", () => {
    handle({
      type: "agent.item",
      id: "debug-1",
      item_id: "debug-1",
      kind: "status",
      content: "Provider retry ladder selected attempt 2.",
      status: "completed",
      visibility: "debug",
      source: "runtime",
      message_id: "assistant-stream",
    } as ServerEvent);

    expect(useAppStore.getState().messages[0]?.blocks ?? []).toEqual([]);
    expect(useAppStore.getState().inspectorEntries).toEqual([
      expect.objectContaining({
        targetKind: "message",
        targetId: "debug-1",
        payload: expect.objectContaining({
          event: "agent.item",
          visibility: "debug",
          content: "Provider retry ladder selected attempt 2.",
        }),
      }),
    ]);

    handle({
      type: "agent.item",
      id: "process-2",
      item_id: "process-2",
      kind: "process_text",
      content: "Temporary process text",
      status: "completed",
      visibility: "timeline",
      message_id: "assistant-stream",
    } as ServerEvent);
    expect(useAppStore.getState().messages[0]?.blocks).toEqual([
      expect.objectContaining({ type: "process", id: "process-2" }),
    ]);

    handle({
      type: "agent.item",
      id: "process-2",
      item_id: "process-2",
      kind: "process_text",
      status: "retracted",
      visibility: "timeline",
      reason: "superseded by final answer",
      message_id: "assistant-stream",
    } as ServerEvent);
    expect(useAppStore.getState().messages[0]?.blocks ?? []).toEqual([]);
    expect(useAppStore.getState().inspectorEntries).toEqual(expect.arrayContaining([
      expect.objectContaining({
        targetKind: "message",
        targetId: "process-2",
        payload: expect.objectContaining({
          status: "retracted",
          reason: "superseded by final answer",
          retracted: true,
        }),
      }),
    ]));
  });

  it("updates one tool record when transport scope changes across its lifecycle", () => {
    handle({
      type: "tool_call",
      id: "write-1",
      name: "write_file",
      args: {},
      status: "pending",
      turn_id: "run-1",
      iteration_id: "iter:1",
      message_id: "assistant-stream",
    } as ServerEvent);
    handle({
      type: "tool_call",
      id: "write-1",
      name: "write_file",
      args: { file_path: "src/app.ts" },
      status: "pending",
      turn_id: "run-1",
      iteration_id: "iter:1",
      message_id: "assistant-stream",
    } as ServerEvent);

    let records = getToolCallsFromMessage(useAppStore.getState().messages[0]);
    expect(records).toHaveLength(1);
    expect(records[0]).toEqual(expect.objectContaining({
      args: { file_path: "src/app.ts" },
      status: "pending",
    }));

    handle({
      type: "tool_call",
      id: "write-1",
      name: "write_file",
      args: { file_path: "src/app.ts" },
      status: "running",
      turn_id: "assistant-stream",
      iteration_id: "iter:1",
      activity_kind: "fileChange",
      result_kind: "edit",
      display_hint: "Write",
      message_id: "assistant-stream",
    } as ServerEvent);
    handle({
      type: "tool_result",
      id: "write-1",
      summary: "Wrote src/app.ts",
      status: "success",
      is_error: false,
      turn_id: "assistant-stream",
      iteration_id: "iter:1",
      diff: { plus: 3, minus: 1, patch: "@@\n-old\n+new" },
      message_id: "assistant-stream",
    } as ServerEvent);

    records = getToolCallsFromMessage(useAppStore.getState().messages[0]);
    expect(records).toHaveLength(1);
    expect(records[0]).toEqual(expect.objectContaining({
      id: "write-1",
      args: { file_path: "src/app.ts" },
      status: "success",
      diff: expect.objectContaining({ plus: 3, minus: 1 }),
    }));
  });

  it("hydrates a reconnect snapshot instead of reconstructing state from prose", () => {
    handle({
      type: "stream_resume",
      conversation_id: "conv-stream",
      message_id: "assistant-stream",
      content_blocks: [{
        type: "text",
        itemId: "agent-message",
        content: "Recovered",
        source: "partial",
        status: "partial",
        isStreaming: false,
      }],
      tool_calls_pending: [],
    } as ServerEvent);

    const message = useAppStore.getState().messages[0];
    expect(message.content).toBe("Recovered");
    expect(message.blocks).toEqual([expect.objectContaining({
      type: "text",
      itemId: "agent-message",
      status: "partial",
    })]);
  });

  it("does not revive a message after the terminal fence", () => {
    handle({
      type: "done",
      conversation_id: "conv-stream",
      message_id: "assistant-stream",
      status: "completed",
      usage: {},
    } as ServerEvent);

    handle({
      type: "stream_resume",
      conversation_id: "conv-stream",
      message_id: "assistant-stream",
      turn_id: "turn-old",
      event_seq: 12,
      content_blocks: [{ type: "text", content: "stale recovered text" }],
      tool_calls_pending: [],
    } as unknown as ServerEvent);

    const message = useAppStore.getState().messages[0];
    expect(message.isStreaming).toBe(false);
    expect(message.terminalStatus).toBe("completed");
    expect(message.content).not.toBe("stale recovered text");
    expect(useAppStore.getState().inspectorEntries.at(-1)?.payload).toMatchObject({
      event: "stream_resume",
      ignored: true,
      reason: "target_already_terminal",
    });
  });

  it("rejects a resume snapshot owned by an older turn", () => {
    useAppStore.setState({
      messages: [{
        ...useAppStore.getState().messages[0],
        turnId: "turn-new",
      }],
    });

    handle({
      type: "stream_resume",
      conversation_id: "conv-stream",
      message_id: "assistant-stream",
      turn_id: "turn-old",
      event_seq: 8,
      content_blocks: [{ type: "text", content: "old turn" }],
      tool_calls_pending: [],
    } as unknown as ServerEvent);

    expect(useAppStore.getState().messages[0]).toMatchObject({
      turnId: "turn-new",
      content: "",
      isStreaming: true,
    });
    expect(useAppStore.getState().inspectorEntries.at(-1)?.payload).toMatchObject({
      ignored: true,
      reason: "turn_mismatch",
    });
  });

  it("keeps the newest authoritative resume event sequence", () => {
    const snapshot = (eventSeq: number, content: string) => ({
      type: "stream_resume",
      conversation_id: "conv-stream",
      message_id: "assistant-stream",
      turn_id: "turn-resume-seq",
      event_seq: eventSeq,
      stream_status: "running",
      content_blocks: [{
        type: "text",
        itemId: "agent-message",
        content,
        status: "in_progress",
        isStreaming: true,
      }],
      tool_calls_pending: [],
    } as unknown as ServerEvent);

    handle(snapshot(10, "new snapshot"));
    handle(snapshot(9, "old snapshot"));

    const resumedMessage = useAppStore.getState().messages[0];
    // While the authoritative snapshot is still running, answer text lives in
    // the structured streaming block. The legacy `content` field is reserved
    // for sealed completed/partial answer blocks.
    expect(resumedMessage.content).toBe("");
    expect(resumedMessage.blocks).toEqual([
      expect.objectContaining({
        type: "text",
        itemId: "agent-message",
        content: "new snapshot",
        status: "in_progress",
        isStreaming: true,
      }),
    ]);
    expect(useAppStore.getState().inspectorEntries.at(-1)?.payload).toMatchObject({
      ignored: true,
      reason: "stale_event_seq",
      event_seq: 9,
    });
  });

  it("clears prompts owned by the terminal turn", () => {
    const owner = { conversationId: "conv-stream", turnId: "turn-prompts", messageId: "assistant-stream" };
    useAppStore.setState({
      pendingApproval: { requestId: "approval-done", ...owner, toolName: "run_command", args: {} },
      approvalQueue: [
        { requestId: "approval-done-queued", ...owner, toolName: "write_file", args: {} },
        { requestId: "approval-other", conversationId: "conv-other", toolName: "read_file", args: {} },
      ],
      pendingDiffReview: { requestId: "diff-done", ...owner, diff: "patch" },
      diffReviewQueue: [
        { requestId: "diff-done-queued", ...owner, diff: "queued patch" },
        { requestId: "diff-other", conversationId: "conv-other", diff: "other patch" },
      ],
      pendingAskUser: { requestId: "ask-done", ...owner, question: "Continue?" },
      askUserQueue: [
        { requestId: "ask-done-queued", ...owner, question: "Still continue?" },
        { requestId: "ask-other", conversationId: "conv-other", question: "Other?" },
      ],
    });

    handle({ type: "done", conversation_id: owner.conversationId, turn_id: owner.turnId, message_id: owner.messageId } as ServerEvent);

    const state = useAppStore.getState();
    expect(state.pendingApproval?.requestId).toBe("approval-other");
    expect(state.approvalQueue).toEqual([]);
    expect(state.pendingDiffReview?.requestId).toBe("diff-other");
    expect(state.diffReviewQueue).toEqual([]);
    expect(state.pendingAskUser?.requestId).toBe("ask-other");
    expect(state.askUserQueue).toEqual([]);
  });

  it("does not add replayed done usage to cumulative totals", () => {
    useAppStore.setState({
      usageTotals: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, promptCacheTotal: 0, reasoning: 0, turns: 1 },
      pendingApproval: {
        requestId: "approval-current",
        conversationId: "conv-stream",
        toolName: "write_file",
        args: {},
      },
    });

    handle({
      type: "done",
      conversation_id: "conv-stream",
      message_id: "assistant-stream",
      status: "completed",
      usage: { input_tokens: 7, output_tokens: 3 },
      replayed: true,
    } as unknown as ServerEvent);

    expect(useAppStore.getState().usageTotals).toEqual({
      input: 10,
      output: 5,
      cacheRead: 0,
      cacheWrite: 0,
      promptCacheTotal: 0,
      reasoning: 0,
      turns: 1,
    });
    expect(useAppStore.getState().pendingApproval?.requestId).toBe("approval-current");
    expect(sendClientCommand).not.toHaveBeenCalled();
    expect(resetPendingUserMessagesForTests).not.toHaveBeenCalled();
  });
  it("keeps one error visible when partial output precedes a provider failure", () => {
    useAppStore.getState().appendAgentMessageDelta("reply-part", "I will inspect the files.", "conv-stream", "assistant-stream");
    handle({ type: "error", conversation_id: "conv-stream", message_id: "assistant-stream",
      message: "network unavailable", error_type: "network", recoverable: true } as ServerEvent);
    handle({ type: "done", status: "partial", reason: "partial_stream_error", conversation_id: "conv-stream",
      message_id: "assistant-stream", usage: { input_tokens: 10, output_tokens: 2 } } as unknown as ServerEvent);
    const message = useAppStore.getState().messages[0];
    expect(message?.terminalStatus).toBe("partial");
    expect(message?.failureMessage).toBe("network unavailable");
    const errors = projectMessagesToTurns(useAppStore.getState().messages, false)[0]?.committedCells.filter(cell => cell.kind === "error");
    expect(errors).toHaveLength(1);
    expect(errors?.[0]).toMatchObject({ title: "响应未完整结束", recoverable: true });
    useAppStore.getState().finishStreaming("conv-stream", { input: 10, output: 2 }, "completed", "assistant-stream");
    expect(useAppStore.getState().messages[0]?.failureMessage).toBeUndefined();
  });

  it.each([false, true])("projects unfinished resource evidence without repeating replay alerts (%s)", (replayed) => {
    const receipt = {
      resource_kind: "lifecycle", resource_id: "observer:1", reason: "cancelled",
      requested: true, acknowledged: false, completed: false, timed_out: true, pending: 1,
    };
    handle({
      type: "done", status: "cancelled", conversation_id: "conv-stream",
      message_id: "assistant-stream", replayed,
      usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0, input_includes_cache_read: false },
      lifecycle_cleanup_pending_count: 1,
      lifecycle_cleanup_receipts: { "observer:1": receipt },
    } as ServerEvent);
    expect(useAppStore.getState().inspectorEntries).toContainEqual(expect.objectContaining({
      targetKind: "message", targetId: "assistant-stream",
      payload: expect.objectContaining({
        lifecycle_cleanup_pending_count: 1,
        lifecycle_cleanup_receipts: { "observer:1": receipt },
      }),
    }));
    if (replayed) expect(pushToast).not.toHaveBeenCalled();
    else expect(pushToast).toHaveBeenCalledWith(expect.stringContaining("1 个资源尚未回收"), "warning", 6000);
  });

  it("FE-DONE-UNREPORTED-USAGE-PROTOCOL-REJECT: accepts normalized empty usage done frames without resetting prior usage or bumping turns", () => {
    useAppStore.setState({
      lastUsage: { input: 42, output: 3, cacheRead: 0, cacheWrite: 0, ordinaryInput: 42, promptCacheTotal: 42 },
      usageTotals: { input: 42, output: 3, cacheRead: 0, cacheWrite: 0, promptCacheTotal: 42, reasoning: 0, turns: 1 },
    });

    const liveNormalized = normalizeInboundServerEvent({
      type: "done",
      conversation_id: "conv-stream",
      message_id: "assistant-stream",
      turn_id: "turn-unreported",
      status: "cancelled",
      reason: "user_interrupted",
      seq: 199,
      previous_replay_seq: 198,
      usage: {},
    });
    expect(liveNormalized).not.toBeNull();
    expect(handle(liveNormalized!)).toBe(true);

    const stateAfterUnreported = useAppStore.getState();
    expect(stateAfterUnreported.isStreaming).toBe(false);
    expect(stateAfterUnreported.messages[0]?.terminalStatus).toBe("interrupted");
    expect(stateAfterUnreported.lastUsage).toMatchObject({ input: 42, output: 3 });
    expect(stateAfterUnreported.usageTotals).toMatchObject({ input: 42, output: 3, turns: 1 });

    // Replayed empty-usage done and a subsequent reported 42/3 turn behave cleanly.
    const replayedNormalized = normalizeInboundServerEvent({
      type: "done",
      conversation_id: "conv-stream",
      message_id: "assistant-stream",
      status: "cancelled",
      reason: "user_interrupted",
      replayed: true,
      usage: {},
    });
    expect(replayedNormalized).not.toBeNull();
    expect(handle(replayedNormalized!)).toBe(true);
    expect(useAppStore.getState().usageTotals).toMatchObject({ input: 42, output: 3, turns: 1 });

    useAppStore.setState((s) => ({
      isStreaming: true,
      messages: [
        ...s.messages,
        { id: "assistant-next", turnId: "turn-next", role: "assistant", content: "", blocks: [], artifacts: [], timestamp: 2, isStreaming: true },
      ],
    }));
    const nextDone = normalizeInboundServerEvent({
      type: "done",
      conversation_id: "conv-stream",
      message_id: "assistant-next",
      turn_id: "turn-next",
      status: "completed",
      usage: {
        input_tokens: 42,
        output_tokens: 3,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
        input_includes_cache_read: false,
        ordinary_input_tokens: 42,
        prompt_cache_total_tokens: 42,
      },
    });
    expect(nextDone).not.toBeNull();
    expect(handle(nextDone!)).toBe(true);
    expect(useAppStore.getState().usageTotals).toMatchObject({ input: 84, output: 6, turns: 2 });
  });

  it("WSSTREAM-01: clears turn-owned prompts even when done arrives as a replayed terminal event", () => {
    const owner = { conversationId: "conv-stream", turnId: "turn-replayed-done", messageId: "assistant-stream" };
    useAppStore.setState({
      pendingApproval: { requestId: "approval-replayed", ...owner, toolName: "run_command", args: {} },
      pendingDiffReview: { requestId: "diff-replayed", ...owner, diff: "patch" },
      pendingAskUser: { requestId: "ask-replayed", ...owner, question: "Continue?" },
      askUserQueue: [
        { requestId: "ask-plan-review", ...owner, question: "Approve plan?", planReview: { subagentId: "s1" } as never },
      ],
    });

    expect(handle({
      type: "done",
      conversation_id: owner.conversationId,
      turn_id: owner.turnId,
      message_id: owner.messageId,
      replayed: true,
    } as ServerEvent)).toBe(true);

    const state = useAppStore.getState();
    expect(state.pendingApproval).toBeNull();
    expect(state.pendingDiffReview).toBeNull();
    expect(state.pendingAskUser?.requestId).toBe("ask-plan-review");
    expect(sendClientCommand).not.toHaveBeenCalledWith(expect.objectContaining({ type: "session.usage.inspect" }));
  });

  it("WSSTREAM-02: clears resume seq cache on resetStreamResumePages and deduplicates single-page stream_resume source_event_seq", () => {
    resetStreamResumePages();
    const makeResume = (eventSeq: number, content: string) => ({
      type: "stream_resume",
      conversation_id: "conv-stream",
      message_id: "assistant-stream",
      turn_id: "turn-single-page",
      event_seq: eventSeq,
      stream_status: "running",
      content_blocks: [{
        type: "text",
        itemId: "agent-message",
        content,
        status: "in_progress",
        isStreaming: true,
      }],
      tool_calls_pending: [],
    } as unknown as ServerEvent);

    expect(handle(makeResume(12, "Snapshot up to 12"))).toBe(true);

    // Duplicate delta with source_event_seq <= 12 must be dropped after single-page stream_resume.
    expect(handle({
      type: "agent_message.delta",
      conversation_id: "conv-stream",
      message_id: "assistant-stream",
      turn_id: "turn-single-page",
      item_id: "agent-message",
      delta: " DUPLICATE",
      source_event_seq: 12,
    } as unknown as ServerEvent)).toBe(true);
    expect(useAppStore.getState().messages[0]?.blocks?.[0]).toMatchObject({ content: "Snapshot up to 12" });

    // Newer delta with source_event_seq > 12 appends cleanly.
    expect(handle({
      type: "agent_message.delta",
      conversation_id: "conv-stream",
      message_id: "assistant-stream",
      turn_id: "turn-single-page",
      item_id: "agent-message",
      delta: " +13",
      source_event_seq: 13,
    } as unknown as ServerEvent)).toBe(true);
    expect(useAppStore.getState().messages[0]?.blocks?.[0]).toMatchObject({ content: "Snapshot up to 12 +13" });

    // Stale stream_resume behind already-applied live seq 13 is rejected.
    expect(handle(makeResume(12, "Stale rollback"))).toBe(true);
    expect(useAppStore.getState().messages[0]?.blocks?.[0]).toMatchObject({ content: "Snapshot up to 12 +13" });

    // After reconnect reset, the same event_seq can be accepted cleanly.
    resetStreamResumePages();
    expect(handle(makeResume(13, "Reconnected snapshot 13"))).toBe(true);
    expect(useAppStore.getState().messages[0]?.blocks?.[0]).toMatchObject({ content: "Reconnected snapshot 13" });
  });

  it("W10SELF-08: forwards live memory_citation from done/provider_raw onto the finalized assistant message", () => {
    const citation = {
      entries: [{ path: "memories/release.md", line_start: 3, line_end: 9 }],
      rollout_ids: ["rollout-live-1"],
    };
    expect(handle({
      type: "item.completed",
      conversation_id: "conv-stream",
      message_id: "assistant-stream",
      item: {
        type: "agent_message",
        id: "agent-message",
        text: "Deployed successfully.",
        source: "model_final",
        status: "completed",
      },
    } as unknown as ServerEvent)).toBe(true);
    const normalized = normalizeInboundServerEvent({
      type: "done",
      conversation_id: "conv-stream",
      message_id: "assistant-stream",
      status: "completed",
      usage: {},
      provider_raw: { memory_citation: citation },
    });
    expect(normalized).not.toBeNull();
    expect(handle(normalized!)).toBe(true);

    const finalized = useAppStore.getState().messages[0];
    expect((finalized as unknown as { memory_citation?: unknown }).memory_citation).toEqual(citation);
    const projected = projectMessagesToTurns([finalized], false);
    expect(projected[0]?.finalAnswerCell?.turnDiagnostics?.memoryCitations.map((entry) => entry.title))
      .toContain("memories/release.md:3-9");
  });

  it("PERF-02: batches same-frame tool output chunks without flushing text/thinking buffers and flushes before tool_result", () => {
    const flushText = vi.fn();
    const flushThinking = vi.fn();
    const toolOutputBuffer = createToolOutputStreamBuffer();
    const batchedHandlers = {
      textStreamBuffer: { push: vi.fn(), flush: flushText, destroy: vi.fn() },
      thinkingStreamBuffer: { push: vi.fn(), flush: flushThinking, destroy: vi.fn() },
      toolOutputBuffer,
    };
    const updateSpy = vi.spyOn(useAppStore.getState(), "updateToolCall");
    try {
      handleChatStreamEvent({
        type: "tool_call",
        id: "cmd-raf",
        name: "run_command",
        args: { command: "seq 1 10" },
        status: "running",
        message_id: "assistant-stream",
      } as ServerEvent, "conv-stream", batchedHandlers);
      flushText.mockClear();
      flushThinking.mockClear();
      updateSpy.mockClear();

      for (let i = 1; i <= 5; i += 1) {
        handleChatStreamEvent({
          type: "tool_output_delta",
          id: "cmd-raf",
          output: `line-${i}\n`,
          stream: "stdout",
          seq: i,
          message_id: "assistant-stream",
        } as ServerEvent, "conv-stream", batchedHandlers);
      }
      expect(flushText).not.toHaveBeenCalled();
      expect(flushThinking).not.toHaveBeenCalled();
      expect(updateSpy).toHaveBeenCalledTimes(1);

      handleChatStreamEvent({
        type: "tool_result",
        id: "cmd-raf",
        status: "success",
        summary: "Exit code: 0",
        seq: 6,
        message_id: "assistant-stream",
      } as ServerEvent, "conv-stream", batchedHandlers);
      const tool = getToolCallsFromMessage(useAppStore.getState().messages[0]).find((item) => item.id === "cmd-raf");
      expect(tool?.stdoutPreview).toBe("line-1\nline-2\nline-3\nline-4\nline-5\n");
      expect(tool?.status).toBe("success");
      expect(updateSpy).toHaveBeenCalledTimes(3);
    } finally {
      toolOutputBuffer.destroy();
      updateSpy.mockRestore();
    }
  });

});

describe("tool output frame batching", () => {
  const chunk = (conversationId: string, toolCallId: string, output: string, seq: number, stream = "stdout") => ({
    kind: "tool_output_delta" as const, conversationId, toolCallId, explicitId: true, messageId: "reply",
    scope: { turnId: "turn" }, output, seq, stream,
    rawEvent: { type: "tool_output_delta" as const, id: toolCallId, output, stream },
  });

  it("retains the first chunk and batches interleaved tools by owner until the frame or a terminal flush", () => {
    const writes: string[] = [];
    const buffer = createToolOutputStreamBuffer(({ conversationId, toolCallId, output, seq }) => {
      writes.push([conversationId, toolCallId, output, seq].join("/"));
    });
    try {
      for (const seq of [1, 2, 3, 2, 4]) {
        buffer.push(chunk("A", "cmd", "a" + seq, seq));
        buffer.push(chunk("B", "cmd", "b" + seq, seq));
        buffer.push(chunk("A", "other", "c" + seq, seq));
      }
      expect(writes).toEqual(["A/cmd/a1/1", "B/cmd/b1/1", "A/other/c1/1"]);
      buffer.flush();
      expect(writes.slice(3)).toEqual(["A/cmd/a2a3a4/4", "B/cmd/b2b3b4/4", "A/other/c2c3c4/4"]);
      buffer.destroy();
      expect(writes).toHaveLength(6);
    } finally {
      buffer.destroy();
    }
  });

  it("keeps stdout, stderr, scope changes and implicit command output ordered", () => {
    const writes: string[] = [];
    const buffer = createToolOutputStreamBuffer(({ output }) => { writes.push(output); });
    try {
      buffer.push(chunk("A", "cmd", "1", 1));
      buffer.push(chunk("A", "cmd", "2", 2));
      buffer.push(chunk("A", "cmd", "3", 3, "stderr"));
      buffer.push(chunk("A", "cmd", "4", 4, "stderr"));
      buffer.push({ ...chunk("A", "cmd", "5", 5), scope: { turnId: "turn", stepId: "new-step" } });
      buffer.push({ ...chunk("A", "cmd", "6", 6), scope: { turnId: "turn", stepId: "new-step" } });
      for (const output of ["7", "8"]) buffer.push({
        kind: "command_output_chunk", conversationId: "A", messageId: "reply", explicitId: false, toolCallId: "", output,
        rawEvent: { type: "command_output_chunk", conversation_id: "A", message_id: "reply", stream: "stdout", content: output },
      });
      buffer.push(chunk("A", "cmd", "9", 9));
      buffer.destroy();
      expect(writes.join("")).toBe("123456789");
    } finally {
      buffer.destroy();
    }
  });

  it("uses the 50 ms fallback and prevents an old frame from replaying after cancellation", () => {
    vi.useFakeTimers();
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => frames.push(cb));
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    const writes: string[] = [];
    const buffer = createToolOutputStreamBuffer(({ output }) => { writes.push(output); });
    try {
      buffer.push(chunk("A", "cmd", "1", 1));
      buffer.push(chunk("A", "cmd", "2", 2));
      vi.advanceTimersByTime(49);
      expect(writes).toEqual(["1"]);
      vi.advanceTimersByTime(1);
      expect(writes).toEqual(["1", "2"]);
      buffer.push(chunk("A", "cmd", "3", 3));
      buffer.destroy();
      buffer.push(chunk("A", "cmd", "4", 4));
      buffer.push(chunk("A", "cmd", "5", 5));
      for (const frame of frames.slice(0, -1)) frame(75);
      expect(writes.join("")).toBe("1234");
      frames.at(-1)!(80);
      vi.advanceTimersByTime(50);
      expect(writes.join("")).toBe("12345");
    } finally {
      buffer.destroy();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });
});
