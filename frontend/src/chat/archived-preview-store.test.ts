/* @vitest-environment jsdom */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAppStore } from "../stores";
import { closeArchivedConversationPreview, openArchivedConversationPreview, retryArchivedConversationPreview,
  useArchivedPreviewStore } from "./archived-preview-store";

const { read, socket } = vi.hoisted(() => ({ read: vi.fn(), socket: { sessionId: "owner" } }));
vi.mock("../hooks/useWebSocket", () => ({ getWebSocket: () => socket.sessionId ? socket : null }));
vi.mock("../protocol/api", async load => ({ ...await load<typeof import("../protocol/api")>(),
  apiBase: () => "http://archive.test", authHeaders: () => ({}), fetchWithTimeout: read,
}));

const chat = { id: "archive", title: "Archived", archived: true, updatedAt: "2026-11-03" };
const response = (content: string) => ({ ok: true, json: async () => ({ conversation_id: chat.id,
  transcript: [{ id: "message", role: "user", content, timestamp: 1 }],
  transcript_page: { before_message_id: "message", has_more: false, total_messages: 1 },
}) });
const delayed = () => {
  let finish!: (value: ReturnType<typeof response>) => void;
  read.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const task = openArchivedConversationPreview(chat);
  return { task, finish, signal: read.mock.calls.at(-1)![1].signal as AbortSignal };
};

beforeEach(() => {
  socket.sessionId = "owner";
  read.mockReset();
  useAppStore.setState({ conversationId: "reader", isConnected: true, conversationInventoryInstanceId: "store",
    conversationInventoryRevision: 1, pendingConversationSwitchId: null, activeConversationDraftId: null,
    conversations: [chat], conversationMessages: {}, conversationHistoryPages: {}, messages: [], draft: "unsent" });
});
afterEach(closeArchivedConversationPreview);

it.each(["session", "inventory", "reset"])("aborts the active preview when %s changes even if ids are reused", async kind => {
  const old = delayed();
  if (kind === "session") socket.sessionId = "new-owner";
  useAppStore.setState({ conversationInventoryInstanceId: kind === "reset" ? null : kind === "inventory" ? "other-store" : "store",
    conversations: [{ ...chat, title: "Same id, different owner" }] });
  expect(old.signal.aborted).toBe(true);
  expect(useArchivedPreviewStore.getState()).toEqual({ conversation: null, loading: false, error: "" });
  old.finish(response("old owner"));
  await old.task;
  expect(useAppStore.getState()).toMatchObject({ conversationId: "reader", draft: "unsent", messages: [] });
  expect(useAppStore.getState().conversationMessages[chat.id]).toBeUndefined();
  expect(useAppStore.getState().conversationHistoryPages[chat.id]).toBeUndefined();
});

it("checks the live session again on delivery even before the store publishes its change", async () => {
  const pending = delayed();
  socket.sessionId = "new-owner";
  pending.finish(response("old owner"));
  await pending.task;
  expect(useAppStore.getState().conversationMessages[chat.id]).toBeUndefined();
  expect(useArchivedPreviewStore.getState().conversation).toBeNull();
});

it("never retries a failed preview under another session", async () => {
  read.mockRejectedValueOnce(new Error("Unavailable"));
  await openArchivedConversationPreview(chat);
  expect(useArchivedPreviewStore.getState().error).toBe("Unavailable");
  socket.sessionId = "new-owner";
  await retryArchivedConversationPreview();
  expect(read).toHaveBeenCalledOnce();
  expect(useArchivedPreviewStore.getState().conversation).toBeNull();
});

it("adopts the first inventory during startup and retains a preview on same-owner refresh and reconnect", async () => {
  useAppStore.setState({ conversationInventoryInstanceId: null });
  const pending = delayed();
  useAppStore.setState({ conversationInventoryInstanceId: "first", conversationInventoryRevision: 8 });
  useAppStore.getState().setConnected(false);
  useAppStore.getState().setConnected(true);
  useAppStore.setState({ conversationInventoryRevision: 9 });
  expect(pending.signal.aborted).toBe(false);
  pending.finish(response("current owner"));
  await pending.task;
  expect(useAppStore.getState().conversationMessages[chat.id][0].content).toBe("current owner");
  expect(useArchivedPreviewStore.getState()).toEqual({ conversation: chat, loading: false, error: "" });
  useAppStore.setState({ conversationInventoryInstanceId: "next" });
  expect(useArchivedPreviewStore.getState().conversation).toBeNull();
});

it("keeps a newer preview when the older fetch resolves last", async () => {
  const older = delayed();
  read.mockResolvedValueOnce(response("current"));
  await openArchivedConversationPreview(chat);
  older.finish(response("stale"));
  await older.task;
  expect(useAppStore.getState().conversationMessages[chat.id][0].content).toBe("current");
  expect(useArchivedPreviewStore.getState().conversation).toEqual(chat);
});

it("reads an existing cache while the transport is reconnecting with a retained renderer id", async () => {
  useAppStore.setState({ conversationMessages: { [chat.id]: [{ id: "cache", role: "user", content: "offline", artifacts: [], timestamp: 1 }] } });
  useAppStore.getState().setConnectionState("reconnecting", { attempt: 1, maxAttempts: 5, error: null });
  await openArchivedConversationPreview(chat);
  expect(read).not.toHaveBeenCalled();
  expect(useArchivedPreviewStore.getState()).toEqual({ conversation: chat, loading: false, error: "" });
});
