/* @vitest-environment jsdom */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "../stores";
import type { ChatMessage, ComposerAttachment } from "../stores/types";
import { emptyComposerDraft } from "../stores/composer-drafts";
import { normalizeInboundServerEvent } from "../protocol/server-event-validation";
import type { StreamBuffer } from "../lib/stream-buffer";
import { handleChatStreamEvent } from "./chat-stream-events";
import { handleRuntimeEvent } from "./runtime-events";
import { handleSessionEvent } from "./session-events";
import { resetPendingUserMessagesForTests } from "./send-chat-message";
import { projectMessagesToTurns } from "./chat-surface-state";

vi.mock("../overlays/ToastContainer", () => ({ pushToast: vi.fn() }));
vi.mock("../protocol/ws-outbox", () => ({
  sendClientCommand: vi.fn(() => true), rejectClientCommandResult: vi.fn(() => false),
}));

const buffer = (push: StreamBuffer["push"]): StreamBuffer => ({ push, flush: vi.fn(), destroy: vi.fn() });
const handlers = {
  textStreamBuffer: buffer((chunk, owner, itemId, _metadata, messageId) =>
    useAppStore.getState().appendAgentMessageDelta(itemId || "answer", chunk, owner, messageId)),
  thinkingStreamBuffer: buffer((chunk, owner, _itemId, metadata, messageId) =>
    useAppStore.getState().appendThinkingChunk(chunk, owner, metadata, messageId)),
};
const route = (event: unknown): void => {
  const normalized = normalizeInboundServerEvent(event);
  expect(normalized).toBeTruthy();
  if (handleRuntimeEvent(normalized!, "main-chat")) return;
  expect(handleChatStreamEvent(normalized!, "main-chat", handlers)).toBe(true);
};
const queueEvent = (event: unknown): void => {
  const normalized = normalizeInboundServerEvent(event);
  expect(normalized).toBeTruthy();
  expect(handleSessionEvent(normalized!, handlers)).toBe(true);
};
const user = (id: string): ChatMessage => ({ id, role: "user", content: id, artifacts: [], timestamp: 1 });
const answer = (id: string, live = false): ChatMessage => ({ id, role: "assistant", content: "", artifacts: [], timestamp: 2,
  isStreaming: live, ...(live ? {} : { terminalStatus: "completed" as const, completedAt: 3 }), blocks: [] });
const sourceMessage = (id: string) => ({ id, role: "user" as const,
  content: "<codex_delegation><source_thread_id>actual-source-chat</source_thread_id><input>source &amp; input</input></codex_delegation>",
  display_content: "source & input", attachments: [], timestamp: 4,
  metadata: { source: "codex_delegation", source_thread_id: "actual-source-chat" } });
const publishUser = (owner: string, messageId: string, message: ReturnType<typeof sourceMessage> & Record<string, unknown>): void => {
  for (const type of ["item.started", "item.completed", "item.completed"]) route({
    type, conversation_id: owner, message_id: messageId, turn_id: `turn-${messageId}`,
    item: { type: "user_message", id: message.id, message },
  });
};
const runStart = (owner: string, id: string): void => route({
  type: "agent.run.started", conversation_id: owner, message_id: id, turn_id: `turn-${id}`,
  run_id: `run-${id}`, role: "main", status: "running", phase: "plan", started_at: 5,
});
const ownedMessages = (owner: string): ChatMessage[] => {
  const state = useAppStore.getState();
  return owner === state.conversationId ? state.messages : state.sideChats[owner]?.messages ?? state.conversationMessages[owner];
};
const attachment: ComposerAttachment = { id: "unsent-attachment", name: "notes.txt", type: "text/plain", size: 12, status: "ready" };

beforeEach(() => {
  vi.clearAllMocks();
  resetPendingUserMessagesForTests();
  useAppStore.setState({ conversationId: "main-chat", messages: [user("main-old-user"), answer("main-old-answer")],
    conversationMessages: {}, conversationStreaming: {}, sideChats: {}, conversationAgentStates: {},
    isStreaming: false, pendingConversationCreateId: null, pendingConversationSwitchId: null,
    conversations: [], inspectorEntries: [], pendingProviderProgress: {}, turnDiffs: {},
    draft: "Main unsent draft", attachments: [attachment],
    workspaceComposerDrafts: { "/hidden-workspace": { ...emptyComposerDraft(), draft: "Hidden workspace draft", attachments: [attachment] } },
  });
});

describe("live canonical user admission", () => {
  it.each(["active", "hidden", "side"].flatMap(location =>
    ["server", "queued", "optimistic"].map(inputState => [location, inputState] as const)))
  ("publishes source input once in %s chat with %s input ownership", (location, inputState) => {
    const owner = location === "active" ? "main-chat" : `${location}-source-${inputState}`;
    const messageId = `${location}-${inputState}-answer`;
    const canonical = sourceMessage(`${location}-${inputState}-user`);
    const rows = [user("previous-user"), answer("previous-answer")];
    if (inputState === "optimistic") rows.push({ ...user(canonical.id), content: "Temporary local display" }, answer(messageId, true));
    useAppStore.setState({
      ...(location === "active" ? { messages: rows } : { conversationMessages: { [owner]: rows } }),
      ...(location === "side" ? { sideChats: { [owner]: { id: owner, messages: rows, isStreaming: false,
        draft: "Side unsent draft", attachments: [attachment], workspaceRoot: "/side-workspace" } } } : {}),
    });
    const before = useAppStore.getState();
    if (inputState === "queued") {
      const queue = { type: "user_message.queue.updated", conversation_id: owner, message_id: messageId, user_message_id: canonical.id };
      queueEvent({ ...queue, status: "queued", position: 1,
        input: { content: canonical.content, display_content: canonical.display_content, metadata: canonical.metadata, attachments: [] } });
      queueEvent({ ...queue, status: "dequeued", target_message_id: messageId, turn_mode: "follow_up" });
    }
    runStart(owner, messageId);
    publishUser(owner, messageId, canonical);

    const current = ownedMessages(owner);
    expect(current.map(message => message.id)).toEqual(["previous-user", "previous-answer", canonical.id, messageId]);
    expect(current.find(message => message.id === canonical.id)).toMatchObject({
      content: "source & input", backendContent: canonical.content,
      messageSource: { kind: "codex_delegation", sourceThreadId: "actual-source-chat" },
    });
    expect(current.find(message => message.id === canonical.id)?.queueState).toBeUndefined();
    expect(current.find(message => message.id === messageId)?.blocks).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "user_input" }),
    ]));
    const turns = projectMessagesToTurns(current, true);
    expect(turns).toHaveLength(2);
    expect(turns[1].userCell).toMatchObject({ id: canonical.id, content: "source & input",
      messageSource: { kind: "codex_delegation", sourceThreadId: "actual-source-chat" } });
    expect(turns[1].workItems).toBeUndefined();

    const completed = { type: "item.completed", conversation_id: owner, message_id: messageId, turn_id: `turn-${messageId}`,
      item: { type: "agent_message", id: `${messageId}-text`, text: "Completed actual answer", source: "model_final", status: "completed" } };
    route({ ...completed, type: "item.started", item: { type: "agent_message", id: `${messageId}-text`,
      text: "", status: "in_progress", source: "pending" } });
    route(completed);
    route({ type: "done", conversation_id: owner, message_id: messageId, turn_id: `turn-${messageId}`,
      status: "completed", usage: { input_tokens: 20, output_tokens: 6,
        cache_creation_input_tokens: 0, cache_read_input_tokens: 0,
        input_includes_cache_read: true, input_includes_cache_write: true,
        ordinary_input_tokens: 20, prompt_cache_total_tokens: 20 } });
    const finalTurns = projectMessagesToTurns(ownedMessages(owner), false);
    expect(finalTurns).toHaveLength(2);
    expect(finalTurns[1].userCell?.id).toBe(canonical.id);
    expect(finalTurns[1].finalAnswerCell).toMatchObject({ markdownSource: "Completed actual answer" });
    expect(useAppStore.getState()).toMatchObject({ conversationId: "main-chat", draft: "Main unsent draft", attachments: [attachment] });
    expect(useAppStore.getState().workspaceComposerDrafts).toBe(before.workspaceComposerDrafts);
    if (location !== "active") expect(useAppStore.getState().messages).toBe(before.messages);
    if (location === "side") expect(useAppStore.getState().sideChats[owner]).toMatchObject({ draft: "Side unsent draft", attachments: [attachment] });
  });

  it.each(["active", "hidden", "side"])("keeps real steer source within the existing %s turn", location => {
    const owner = location === "active" ? "main-chat" : `${location}-steer-source`;
    const messageId = `${location}-steer-answer`;
    const rows = [user("initial-user"), answer(messageId, true)];
    useAppStore.setState({
      ...(location === "active" ? { messages: rows, isStreaming: true } : { conversationMessages: { [owner]: rows } }),
      ...(location === "side" ? { sideChats: { [owner]: { id: owner, messages: rows, isStreaming: true,
        draft: "Side unsent draft", attachments: [attachment] } } } : {}),
    });
    runStart(owner, messageId);
    route({ type: "thinking_delta", conversation_id: owner, message_id: messageId, turn_id: `turn-${messageId}`, content: "Before admitted steer" });
    const canonical = { ...sourceMessage(`${location}-steer-user`), steered: true, steer_target_message_id: messageId };
    publishUser(owner, messageId, canonical);
    const current = ownedMessages(owner);
    expect(current.map(message => message.id)).toEqual(["initial-user", messageId, canonical.id]);
    expect(current.find(message => message.id === messageId)?.blocks?.filter(block => block.type === "user_input"))
      .toEqual([{ type: "user_input", userMessageId: canonical.id }]);
    const turns = projectMessagesToTurns(current, true);
    expect(turns).toHaveLength(1);
    expect(turns[0].userCell?.id).toBe("initial-user");
    expect(turns[0].workItems?.filter(item => item.kind === "user")).toEqual([
      expect.objectContaining({ kind: "user", id: canonical.id, cell: expect.objectContaining({
        content: "source & input", messageSource: { kind: "codex_delegation", sourceThreadId: "actual-source-chat" },
      }) }),
    ]);
    expect(useAppStore.getState()).toMatchObject({ conversationId: "main-chat", draft: "Main unsent draft", attachments: [attachment] });
    if (location === "side") expect(useAppStore.getState().sideChats[owner].draft).toBe("Side unsent draft");
  });
});
