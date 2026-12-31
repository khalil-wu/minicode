// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from "vitest";
import { useAppStore } from "../stores";
import { applyThreadReadState, automaticReadHolds, canUpdateThreadReadState, formatThreadReadStateError, setThreadReadState } from "./thread-read-state";

const { send } = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock("../protocol/ws-outbox", async original => ({ ...await original<object>(), sendClientCommandAwaitResult: send }));
const unread = { firstUnread: { type: "turn" as const, turnId: "first-turn" }, revision: "unread-1" };
beforeEach(() => {
  send.mockReset(); automaticReadHolds.clear();
  useAppStore.setState({ conversations: [{ id: "owner", title: "Owner", updatedAt: "original", revision: 4,
    hasUnreadTurn: true, readState: unread }], draft: "KEEP_UNREAD_DRAFT", conversationId: "other" });
});

it("rejects older receipt events after a newer directory or peer result", () => {
  const latest = { firstUnread: { type: "threadStart" as const }, revision: "new-mark" };
  applyThreadReadState("owner", latest, undefined, 8);
  applyThreadReadState("owner", { firstUnread: null, revision: "old-ack" }, undefined, 6);
  expect(useAppStore.getState().conversations[0]).toMatchObject({ readState: latest, hasUnreadTurn: true, revision: 8, updatedAt: "original" });
  expect(automaticReadHolds.has("owner")).toBe(true);
});

it("returns a conflict and current state without retrying or replacing a newer peer projection", async () => {
  let resolve!: (value: unknown) => void;
  send.mockReturnValue(new Promise(done => { resolve = done; }));
  const request = setThreadReadState("owner", false, unread.revision);
  const peer = { firstUnread: { type: "turn" as const, turnId: "first-turn" }, revision: "peer-result" };
  applyThreadReadState("owner", peer, undefined, 9);
  resolve({ type: "command.result", level: "error", data: { reason: "readStateConflict", readState: {
    firstUnread: null, revision: "conflict-snapshot" }, revision: 8 } });
  await request;
  expect(send).toHaveBeenCalledOnce();
  expect(send).toHaveBeenCalledWith({ type: "conversation.read_state.set", conversation_id: "owner",
    has_unread_turn: false, expected_revision: "unread-1" }, "conversation.read_state.set");
  expect(useAppStore.getState().conversations[0].readState).toEqual(peer);
  expect(automaticReadHolds.has("owner")).toBe(true);
  expect(useAppStore.getState()).toMatchObject({ draft: "KEEP_UNREAD_DRAFT", conversationId: "other" });
});

it("applies the current acknowledgement once and keeps explicit marks held for a new read action", async () => {
  const marked = { firstUnread: { type: "threadStart" as const }, revision: "mark-1" };
  send.mockResolvedValue({ level: "success", data: { readState: marked, revision: 5 } });
  await setThreadReadState("owner", true, unread.revision);
  expect(useAppStore.getState().conversations[0].readState).toEqual(marked);
  expect(automaticReadHolds.has("owner")).toBe(true);
  const read = { firstUnread: null, revision: "read-1" };
  send.mockResolvedValue({ level: "success", data: { readState: read, revision: 6 } });
  await setThreadReadState("owner", false, marked.revision);
  expect(useAppStore.getState().conversations[0]).toMatchObject({ hasUnreadTurn: false, readState: read, revision: 6 });
  expect(automaticReadHolds.has("owner")).toBe(false);
});

it("maps readStateConflict using the provided translator while preserving non-conflict messages", () => {
  const translator = (key: string) => key === "已读状态已变更，请先查看最新结果后再重试。" ? "ZH_CONFLICT" : key;
  expect(formatThreadReadStateError({
    message: "Read state changed; review the current result before marking it again.",
    data: { reason: "readStateConflict" },
  }, translator)).toBe("ZH_CONFLICT");
  expect(formatThreadReadStateError({ message: "Network failed", data: {} }, translator)).toBe("Network failed");
});

it("uses the requested menu action for native failures, rejected requests and empty replies", () => {
  const tr = () => "Conflict";
  const failure = { message: "Thread read state unavailable", data: { status: "unavailable" } };
  expect(formatThreadReadStateError(failure, tr, { unread: true })).toBe("无法将聊天标记为未读");
  expect(formatThreadReadStateError({}, tr, { unread: false })).toBe("聊天未成功标记为已读");
  expect(formatThreadReadStateError({}, tr, { unread: true, locale: "en-US" })).toBe("Could not mark chat unread");
  expect(formatThreadReadStateError(failure, tr, { unread: false, locale: "en-US" })).toBe("Failed to mark chat as read");
  expect(formatThreadReadStateError({ data: { reason: "readStateConflict" } }, tr, { unread: true })).toBe("Conflict");
  expect(formatThreadReadStateError({ message: "Unexpected server error" }, tr, { unread: false })).toBe("Unexpected server error");
  expect(formatThreadReadStateError({}, tr, "Legacy fallback")).toBe("Legacy fallback");
});

it("does not persist or acknowledge a temporary thread's attention state", async () => {
  const owner = { ...useAppStore.getState().conversations[0], ephemeral: true };
  useAppStore.setState({ conversations: [owner] });
  expect(canUpdateThreadReadState(owner)).toBe(false);
  await expect(setThreadReadState("owner", true, unread.revision)).rejects.toThrow("Thread read state unavailable");
  expect(send).not.toHaveBeenCalled();
  applyThreadReadState("owner", { firstUnread: null, revision: "peer" });
  expect(useAppStore.getState().conversations[0]).toBe(owner);
  expect(automaticReadHolds.has("owner")).toBe(false);
});

it("releases only the rejected unread action, including a transport error or an invalid revision", async () => {
  send.mockResolvedValueOnce({ level: "error", data: {} }).mockRejectedValueOnce(new Error("offline"));
  await setThreadReadState("owner", true, unread.revision);
  expect(automaticReadHolds.has("owner")).toBe(false);
  await expect(setThreadReadState("owner", true, unread.revision)).rejects.toThrow("offline");
  expect(automaticReadHolds.has("owner")).toBe(false);
  await expect(setThreadReadState("owner", true)).rejects.toThrow("unavailable");
  expect(automaticReadHolds.has("owner")).toBe(false);
});

it("does not release a newer hold when an earlier unread action fails", async () => {
  let finish!: (value: unknown) => void;
  send.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const first = setThreadReadState("owner", true, unread.revision);
  expect(automaticReadHolds.has("owner")).toBe(true);
  applyThreadReadState("owner", { revision: "peer", firstUnread: { type: "threadStart" } });
  finish({ level: "error" });
  await first;
  expect(automaticReadHolds.has("owner")).toBe(true);
});

it("keeps a confirmed hold until an explicit read succeeds", async () => {
  automaticReadHolds.add("owner");
  send.mockResolvedValueOnce({ level: "error" }).mockResolvedValueOnce({ level: "success" });
  await setThreadReadState("owner", false, unread.revision);
  expect(automaticReadHolds.has("owner")).toBe(true);
  await setThreadReadState("owner", false, unread.revision);
  expect(automaticReadHolds.has("owner")).toBe(false);
});
