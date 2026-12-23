/* @vitest-environment jsdom */
import { beforeEach, expect, it, vi } from "vitest";
import { useAppStore } from "../stores";
import { LS, readLS, writeLS } from "../stores/shared-helpers";
import { sendClientCommand } from "../protocol/ws-outbox";
import { handleSessionEvent, toConversationMeta } from "./sessionEvents";
import { publishDirectoryPage } from "../protocol/conversation-directory";
import { normalizeInboundServerEvent } from "../protocol/server-event-validation";
import type { StreamBuffer } from "../lib/stream-buffer";

vi.mock("../hooks/useWebSocket", () => ({ getWebSocket: () => ({ sessionId: "original-session" }) }));
vi.mock("../protocol/ws-outbox", () => ({ sendClientCommand: vi.fn(() => true) }));
vi.mock("../overlays/ToastContainer", () => ({ pushToast: vi.fn() }));

const buffers = { textStreamBuffer: { flush: vi.fn(), destroy: vi.fn(), push: vi.fn() } as unknown as StreamBuffer,
  thinkingStreamBuffer: { flush: vi.fn(), destroy: vi.fn(), push: vi.fn() } as unknown as StreamBuffer };

beforeEach(() => {
  useAppStore.setState({ conversationId: "visible", conversations: [
    { id: "visible", title: "Visible", updatedAt: "2026-11-07", revision: 2 },
    { id: "hidden", title: "Hidden", updatedAt: "2026-11-06", revision: 4 },
  ], conversationInventoryInstanceId: "original-store", conversationInventoryRevision: 5,
  conversationDirectory: { nextCursor: "already-paged", projectCursors: {} }, sidebarOrder: null,
  pendingConversationSwitchId: null, pendingConversationCreateId: null, activeConversationDraftId: null,
  conversationMessages: { hidden: [{ id: "saved", role: "user", content: "Hidden message", timestamp: 1 }] },
  conversationStreaming: { hidden: true }, conversationWorkbenchStates: {}, pendingApproval: null, approvalQueue: [],
  pendingDiffReview: null, diffReviewQueue: [], pendingAskUser: null, askUserQueue: [],
  draft: "Unsent visible draft", runtimeSession: null, isStreaming: false,
  });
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
