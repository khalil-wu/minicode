/* @vitest-environment jsdom */
import { beforeEach, expect, it, vi } from "vitest";
import { useAppStore } from "../stores";
import { LS, readLS, writeLS } from "../stores/shared-helpers";
import { flushComposerDrafts } from "../stores/composer-drafts";
import { registerWebSocketSender, resetPendingCommandResultsForTests, sendClientCommand, sendConversationDeleteCommand } from "../protocol/ws-outbox";
import { handleSessionEvent, toConversationMeta } from "./session-events";
import { handleCommandResultEvent } from "./command-result-events";
import { knownDirectoryConversationIds } from "./directory-conversation-state";
import { publishDirectoryPage } from "../protocol/conversation-directory";
import { normalizeInboundServerEvent } from "../protocol/server-event-validation";
import type { ConversationSummaryPayload } from "../protocol/conversation-types";
import type { StreamBuffer } from "../lib/stream-buffer";

vi.mock("../hooks/useWebSocket", () => ({ getWebSocket: () => ({ sessionId: "original-session" }) }));
vi.mock("../protocol/ws-outbox", async importOriginal => ({
  ...await importOriginal<typeof import("../protocol/ws-outbox")>(), sendClientCommand: vi.fn(() => true),
}));
vi.mock("../overlays/ToastContainer", () => ({ pushToast: vi.fn() }));

const buffers = { textStreamBuffer: { flush: vi.fn(), destroy: vi.fn(), push: vi.fn() } as unknown as StreamBuffer,
  thinkingStreamBuffer: { flush: vi.fn(), destroy: vi.fn(), push: vi.fn() } as unknown as StreamBuffer };

beforeEach(() => {
  useAppStore.setState({ conversationId: "visible", conversations: [
    { id: "visible", title: "Visible", updatedAt: "2026-11-07", revision: 2 },
    { id: "hidden", title: "Hidden", updatedAt: "2026-11-06", revision: 4 },
  ], conversationInventoryInstanceId: "original-store", conversationInventoryRevision: 5, conversationInventoryRemovedAt: new Map(),
  conversationDirectory: { nextCursor: "already-paged", projectCursors: {} }, sidebarOrder: null,
  pendingConversationSwitchId: null, pendingConversationCreateId: null, activeConversationDraftId: null,
  sideChats: {}, activeSideChatId: null, sideChatOpen: false, workingDirectory: "/workspace",
  conversationMessages: { hidden: [{ id: "saved", role: "user", content: "Hidden message", timestamp: 1 }] },
  conversationStreaming: { hidden: true }, conversationWorkbenchStates: {}, pendingApproval: null, approvalQueue: [],
  pendingDiffReview: null, diffReviewQueue: [], pendingAskUser: null, askUserQueue: [],
  draft: "Unsent visible draft", runtimeSession: null, isStreaming: false,
  });
});

function setLocalSideChat(id = "side-durable") {
  const state = useAppStore.getState();
  state.ensureSideChat(id, { workspaceRoot: "/workspace", parentConversationId: "visible", permissionMode: "confirm" });
  useAppStore.setState(current => ({ activeSideChatId: id, sideChatOpen: true,
    sideChats: { ...current.sideChats, [id]: { ...current.sideChats[id], draft: "Unsent side draft",
      messages: current.conversationMessages.hidden, isStreaming: true, revision: 4, archived: false } },
    conversationMessages: { ...current.conversationMessages, [id]: current.conversationMessages.hidden },
    conversationStreaming: { ...current.conversationStreaming, [id]: true },
    pendingApproval: { requestId: "side-approval", conversationId: id, toolName: "Read", args: {} },
  }));
  return id;
}

const sideRow = (id: string, archived: boolean, revision: number) => ({ id, title: "Side chat",
  conversation_type: "side_chat" as const, parent_conversation_id: "visible", archived, revision });
const visibleRow = { id: "visible", title: "Visible", updated_at: "2026-11-07", revision: 2 };
const pushList = (revision: number, rows: ConversationSummaryPayload[] = [visibleRow], removed: string[] = []) => handleSessionEvent({
  type: "conversation.list", partial_inventory: true, inventory_instance_id: "original-store", inventory_revision: revision,
  active_conversation_id: "visible", conversations: rows, removed_conversation_ids: removed,
}, buffers);
const pushPage = (id: string, archived: boolean, revision: number, inventoryRevision: number) => publishDirectoryPage({
  data: [sideRow(id, archived, revision)], next_cursor: null, backwards_cursor: null,
  inventory_instance_id: "original-store", inventory_revision: inventoryRevision,
}, "original-session");

it("keeps a side chat's cached history, run, and prompt until the directory explicitly removes it", () => {
  const id = setLocalSideChat("side-removal");
  const cached = useAppStore.getState().conversationMessages[id];
  pushList(6);
  const retained = useAppStore.getState();
  expect(retained.conversationMessages[id]).toBe(cached);
  expect(retained.conversationStreaming[id]).toBe(true);
  expect(retained.pendingApproval?.conversationId).toBe(id);
  expect(retained.sideChats[id].draft).toBe("Unsent side draft");
  expect(retained.conversations.some(item => item.id === id)).toBe(false);

  pushList(7, undefined, [id]);
  const removed = useAppStore.getState();
  expect(removed.conversationMessages[id]).toBeUndefined();
  expect(removed.conversationStreaming[id]).toBeUndefined();
  expect(removed.pendingApproval).toBeNull();
  expect(removed.sideChats[id]).toBeUndefined();
  expect(removed.activeSideChatId).toBeNull();
  expect(removed.draft).toBe("Unsent visible draft");
});

it("omits local drafts and temporary owners from the known directory IDs and keeps their composers", () => {
  const saved = setLocalSideChat("side-saved");
  const local = setLocalSideChat("side-local");
  const temporary = setLocalSideChat("side-private");
  useAppStore.setState(state => ({ sideChats: { ...state.sideChats,
    [local]: { ...state.sideChats[local], revision: undefined },
    [temporary]: { ...state.sideChats[temporary], ephemeral: true },
  } }));
  const before = useAppStore.getState().sideChats;
  expect(knownDirectoryConversationIds(useAppStore.getState())).toEqual(["visible", "hidden", saved]);
  pushList(6, [visibleRow], [local, temporary]);
  expect(useAppStore.getState().sideChats[local]).toBe(before[local]);
  expect(useAppStore.getState().sideChats[temporary]).toBe(before[temporary]);
  expect(useAppStore.getState().pendingApproval?.conversationId).toBe(temporary);
  expect(useAppStore.getState().activeSideChatId).toBe(temporary);
});

it("blocks obsolete rows using only the local side revision and resets it on an inventory change", () => {
  const id = setLocalSideChat("side-local-newer");
  pushList(6, [visibleRow, sideRow(id, true, 3)]);
  expect(pushPage(id, true, 2, 7)).toBe(true);
  expect(useAppStore.getState().conversations.some(item => item.id === id)).toBe(false);
  expect(useAppStore.getState().sideChats[id]).toMatchObject({ archived: false, revision: 4 });
  handleSessionEvent({ type: "conversation.list", partial_inventory: true, inventory_instance_id: "replacement-store", inventory_revision: 1,
    active_conversation_id: "visible", conversations: [visibleRow] }, buffers);
  expect(useAppStore.getState().sideChats[id].revision).toBeUndefined();
  const page = { data: [sideRow(id, true, 1)], next_cursor: null, backwards_cursor: null,
    inventory_instance_id: "replacement-store", inventory_revision: 1 };
  expect(publishDirectoryPage(page, "original-session")).toBe(true);
  expect(useAppStore.getState().sideChats[id]).toMatchObject({ archived: true, revision: 1, draft: "Unsent side draft" });
});

it("closes an archived or removed tab and selects its next sibling", () => {
  const left = setLocalSideChat("side-left");
  const center = setLocalSideChat("side-center");
  const right = setLocalSideChat("side-right");
  useAppStore.setState({ activeSideChatId: center });
  expect(pushPage(center, true, 5, 6)).toBe(true);
  expect(useAppStore.getState()).toMatchObject({ sideChatOpen: true, activeSideChatId: right });
  pushList(6, [visibleRow], [right]);
  expect(useAppStore.getState()).toMatchObject({ sideChatOpen: true, activeSideChatId: left });
});

it("drops stale runs and queued inputs carried by the same removal snapshot", () => {
  const id = setLocalSideChat("side-removed-with-runtime");
  const event = normalizeInboundServerEvent({ type: "conversation.list", partial_inventory: true,
    inventory_instance_id: "original-store", inventory_revision: 6, active_conversation_id: "visible",
    conversations: [visibleRow], removed_conversation_ids: [id], session: { active_conversation_id: "visible",
      active_stream_conversation_ids: [id, "hidden"],
      queued_user_messages: [{ conversation_id: id, message_id: "stale-queued", content: "already removed" }],
      pending_turn_inputs: [{ conversation_id: id, message_id: "stale-steer", content: "already removed" }],
    } });
  expect(event).not.toBeNull();
  handleSessionEvent(event!, buffers);
  const state = useAppStore.getState();
  expect(state.runtimeSession?.active_stream_conversation_ids).toEqual(["hidden"]);
  expect(state.runtimeSession?.queued_user_messages).toEqual([]);
  expect(state.runtimeSession?.pending_turn_inputs).toEqual([]);
  expect(state.conversationStreaming[id]).toBeUndefined();
  expect(state.conversationMessages[id]).toBeUndefined();
  expect(state.conversationStreaming.hidden).toBe(true);
});

it.each(["list", "page"])("projects cross-window archiving from the %s and rejects older open rows", source => {
  const id = setLocalSideChat();
  const local = useAppStore.getState().sideChats[id];
  if (source === "list") pushList(6, [sideRow(id, true, 5), visibleRow]);
  else expect(pushPage(id, true, 5, 6)).toBe(true);
  pushList(6, [sideRow(id, false, 4), visibleRow]);
  expect(pushPage(id, false, 4, 6)).toBe(true);
  const archived = useAppStore.getState();
  expect(archived.conversations.find(item => item.id === id)).toMatchObject({ archived: true, revision: 5 });
  expect(archived.sideChats[id]).toMatchObject({ archived: true, tabClosed: true, revision: 5, draft: local.draft });
  expect(archived.sideChats[id].messages).toBe(local.messages);
  expect(archived.activeSideChatId).toBeNull();
  expect(archived.sideChatOpen).toBe(false);
  expect(archived.draft).toBe("Unsent visible draft");

  pushList(7, [sideRow(id, false, 6), visibleRow]);
  expect(useAppStore.getState().sideChats[id]).toMatchObject({ archived: false, tabClosed: true, revision: 6 });
  expect(useAppStore.getState().activeSideChatId).toBeNull();
});

it.each(["broadcast", "request"])("applies only the matching committed deletion %s and selects the next open side tab", async mode => {
  const id = setLocalSideChat("side-delete-" + mode);
  const sibling = id + "-sibling";
  const state = useAppStore.getState();
  state.ensureSideChat(sibling, { workspaceRoot: "/workspace", parentConversationId: "visible" });
  useAppStore.setState({ activeSideChatId: id, conversationHistoryPages: {
    [id]: { beforeMessageId: "before", hasMore: true, loading: false },
  } });
  pushList(6, [visibleRow, sideRow(id, false, 4)]);
  const event = { type: "command.result" as const, command: "conversation.delete", level: "success", message: "deleted",
    conversation_id: id, data: { conversation_id: id, deleted: true } };
  const request = "delete-" + id;
  registerWebSocketSender(() => true);
  try {
    const deletion = mode === "request" ? sendConversationDeleteCommand({ type: "conversation.delete", conversation_id: id,
      client_command_id: request }) : undefined;
    handleCommandResultEvent({ ...event, level: "error" });
    handleCommandResultEvent({ ...event, conversation_id: sibling });
    handleCommandResultEvent({ ...event, client_command_id: "expired" });
    handleCommandResultEvent({ ...event, client_command_id: request, data: { ...event.data, conversation_id: sibling } });
    handleCommandResultEvent({ ...event, client_command_id: request, data: { ...event.data, client_command_id: "expired" } });
    handleCommandResultEvent({ ...event, client_command_id: request, level: "warning",
      data: { conversation_id: id, cleanup_errors: ["run_checkpoints"] } });
    expect(useAppStore.getState().activeSideChatId).toBe(id);
    expect(useAppStore.getState().sideChats[id].draft).toBe("Unsent side draft");
    expect(useAppStore.getState().pendingApproval?.conversationId).toBe(id);
    expect(useAppStore.getState().sideChats[sibling]).toBeDefined();
    handleCommandResultEvent({ ...event, ...(deletion && { client_command_id: request, level: "warning" }) });
    if (deletion) await expect(deletion).resolves.toBe(true);
    await flushComposerDrafts();
    const after = useAppStore.getState();
    expect(after.sideChats[id]).toBeUndefined();
    expect(after.activeSideChatId).toBe(sibling);
    expect(after.sideChatOpen).toBe(true);
    expect(after.pendingApproval).toBeNull();
    expect(after.conversationMessages[id]).toBeUndefined();
    expect(after.conversationHistoryPages[id]).toBeUndefined();
    expect(after.conversationStreaming[id]).toBeUndefined();
    expect(after.conversations.find(item => item.id === id)).toBeUndefined();
    expect(after.conversationStreaming.hidden).toBe(true);
    expect(after.draft).toBe("Unsent visible draft");
    expect(after.conversationId).toBe("visible");
  } finally {
    registerWebSocketSender(null);
    resetPendingCommandResultsForTests();
  }
});

it.each([false, true])("never re-adds an explicitly removed side chat from a late page or list (receipt first: %s)", async receiptFirst => {
  const id = setLocalSideChat(receiptFirst ? "side-removed-by-receipt" : "side-removed-by-inventory");
  if (receiptFirst) {
    handleCommandResultEvent({ type: "command.result", command: "conversation.delete", level: "warning",
      message: "Thread deleted; some recovery notices could not be published.", data: { conversation_id: id, deleted: true } });
    await flushComposerDrafts();
  }
  else pushList(5, undefined, [id]);
  expect(pushPage(id, false, 4, 5)).toBe(true);
  pushList(5, [sideRow(id, false, 4), visibleRow]);
  const state = useAppStore.getState();
  expect(state.conversationInventoryRevision).toBe(5);
  expect(state.conversations.some(item => item.id === id)).toBe(false);
  expect(state.sideChats[id]).toBeUndefined();
  expect(state.activeSideChatId).toBeNull();
  expect(state.conversationMessages[id]).toBeUndefined();
  expect(state.conversationId).toBe("visible");
  expect(state.draft).toBe("Unsent visible draft");
});

it("a partial refresh keeps unloaded messages and running work, and only explicit deletions retire them", () => {
  const messages = useAppStore.getState().conversationMessages.hidden;
  handleSessionEvent({ type: "conversation.list", partial_inventory: true, inventory_instance_id: "original-store", inventory_revision: 6,
    active_conversation_id: "visible", conversations: [{ id: "visible", title: "Visible", updated_at: "2026-11-07", revision: 2 }],
    directory_page: { next_cursor: "first-page", project_cursors: {} }, removed_conversation_ids: [] }, buffers);
  expect(useAppStore.getState().conversations.map(item => item.id)).toEqual(["visible", "hidden"]);
  expect(useAppStore.getState().conversationMessages.hidden).toBe(messages);
  expect(useAppStore.getState().conversationStreaming.hidden).toBe(true);
  expect(useAppStore.getState().draft).toBe("Unsent visible draft");
  expect(useAppStore.getState().conversationDirectory?.nextCursor).toBe("already-paged");
  handleSessionEvent({ type: "conversation.list", partial_inventory: true, inventory_instance_id: "original-store", inventory_revision: 7,
    active_conversation_id: "visible", conversations: [{ id: "visible", title: "Visible", updated_at: "2026-11-07", revision: 2 }],
    removed_conversation_ids: ["hidden"] }, buffers);
  expect(useAppStore.getState().conversations.map(item => item.id)).toEqual(["visible"]);
  expect(useAppStore.getState().conversationMessages.hidden).toBeUndefined();
  expect(useAppStore.getState().draft).toBe("Unsent visible draft");
});

it("an explicitly opened attachment keeps its composer and running state across ordinary inventory", () => {
  const attached = toConversationMeta({ id: "hidden", title: "Attached task", attached_to_thread_id: "visible", revision: 4 });
  useAppStore.setState(state => ({ conversationId: "hidden", conversations: [state.conversations[0], attached],
    draft: "Unsent attached draft", isStreaming: true }));
  const messages = useAppStore.getState().conversationMessages.hidden;
  const event = normalizeInboundServerEvent({ type: "conversation.list", partial_inventory: true,
    inventory_instance_id: "original-store", inventory_revision: 6,
    active_conversation_id: "hidden", conversations: [{ id: "visible", title: "Visible", revision: 2 }],
    active_conversation: { id: "hidden", title: "Renamed attached task", attached_to_thread_id: "visible", revision: 5 },
    removed_conversation_ids: [] });
  expect(event).not.toBeNull();
  handleSessionEvent(event!, buffers);
  const state = useAppStore.getState();
  expect(state.conversationId).toBe("hidden");
  expect(state.conversations.find(item => item.id === "hidden")?.attachedToThreadId).toBe("visible");
  expect(state.conversations.find(item => item.id === "hidden")?.title).toBe("Renamed attached task");
  expect(state.conversationMessages.hidden).toBe(messages);
  expect(state.conversationStreaming.hidden).toBe(true);
  expect(state.draft).toBe("Unsent attached draft");
});

it("an appended page keeps newer per-thread metadata and never changes the active composer", () => {
  const page = { data: [{ id: "hidden", title: "Stale row", revision: 3 }, { id: "older", title: "Older", revision: 1 }],
    next_cursor: "next-page", backwards_cursor: "previous-page", inventory_instance_id: "original-store", inventory_revision: 6 };
  expect(publishDirectoryPage(page, "original-session", {})).toBe(true);
  const state = useAppStore.getState();
  expect(state.conversations.find(item => item.id === "hidden")?.title).toBe("Hidden");
  expect(state.conversations.find(item => item.id === "older")?.title).toBe("Older");
  expect(state.conversationDirectory?.nextCursor).toBe("next-page");
  expect(state.conversationInventoryRevision).toBe(5);
  expect(state.conversationId).toBe("visible");
  expect(state.draft).toBe("Unsent visible draft");
  expect(state.conversationMessages.hidden[0].content).toBe("Hidden message");
});

it.each(["session", "store", "revision"])("rejects a page from an obsolete %s", change => {
  const before = useAppStore.getState().conversations;
  expect(publishDirectoryPage({ data: [{ id: "wrong", title: "Wrong owner" }], next_cursor: null, backwards_cursor: null,
    inventory_instance_id: change === "store" ? "another-store" : "original-store", inventory_revision: change === "revision" ? 4 : 6 },
  change === "session" ? "another-session" : "original-session", {})).toBe(false);
  expect(useAppStore.getState().conversations).toBe(before);
});

it.each([false, true])("hydrates the temporary owner without replacing saved navigation (legacy directory %s)", legacy => {
  const owner = { id: "private", title: "Temporary", ephemeral: true, revision: 3, has_unread_turn: true,
    read_state: { firstUnread: null, revision: "ordinary" }, transcript: [{ id: "q", role: "user", content: "temporary input" }] };
  writeLS(LS.conversation.activeId, "visible");
  useAppStore.setState({ pendingConversationSwitchId: owner.id });
  const switched = normalizeInboundServerEvent({ type: "conversation.switched", conversation_id: owner.id, conversation: owner });
  expect(switched).not.toBeNull();
  handleSessionEvent(switched!, buffers);
  expect(readLS(LS.conversation.activeId)).toBe("visible");
  expect(useAppStore.getState().conversationId).toBe(owner.id);
  const live = useAppStore.getState().conversations.find(c => c.id === owner.id);
  expect(live?.ephemeral).toBe(true);
  expect(live?.readState).toBeUndefined();
  expect(live?.hasUnreadTurn).toBeFalsy();
  useAppStore.setState({ draft: "private follow-up", isStreaming: true });
  const event = normalizeInboundServerEvent({ type: "conversation.list", inventory_instance_id: "original-store", inventory_revision: 6,
    active_conversation_id: owner.id, active_conversation: { ...owner, title: "Active temporary", revision: 4 },
    conversations: [{ id: "visible", title: "Visible", revision: 2 }, ...(legacy ? [{ id: owner.id, revision: 4, ephemeral: true, title: "Active temporary" }] : [])] });
  expect(event).not.toBeNull();
  handleSessionEvent(event!, buffers);
  const state = useAppStore.getState();
  expect(state.conversations.filter(c => c.id === owner.id)).toEqual([expect.objectContaining({ ephemeral: true, title: "Active temporary" })]);
  expect(state).toMatchObject({ conversationId: owner.id, draft: "private follow-up", isStreaming: true });
  expect(state.messages.map(message => message.content)).toContain("temporary input");
  expect(readLS(LS.conversation.activeId)).toBe("visible");
});

it("never selects an unrelated temporary owner for fallback navigation", () => {
  vi.mocked(sendClientCommand).mockClear();
  handleSessionEvent({ type: "conversation.list", inventory_instance_id: "original-store", inventory_revision: 6,
    active_conversation_id: null, conversations: [{ id: "temporary", ephemeral: true }, { id: "saved" }] }, buffers);
  expect(sendClientCommand).toHaveBeenCalledWith({ type: "conversation.switch", conversation_id: "saved" });
});
