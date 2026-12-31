// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from "vitest";
import { useAppStore } from "../stores";
import { nativeLocalThreadUnread, startNativeThreadReadState } from "./native-thread-read-state";
import { automaticReadHolds, canUpdateThreadReadState, setThreadReadState } from "../chat/thread-read-state";
import { canExecuteThreadAction, captureThreadActionOwner } from "../lib/thread-actions";
import type { DesktopThreadReadStateEvent } from "../protocol/desktop-thread-read-state";
const { api, send, callbacks, host } = vi.hoisted(() => ({ api: { read: vi.fn(), set: vi.fn(), onEvent: vi.fn() }, send: vi.fn(), callbacks: new Set<(event: DesktopThreadReadStateEvent) => void>(), host: { remote: false, enabled: false } }));
vi.mock("./runtime", async importOriginal => ({ ...await importOriginal<object>(), desktop: () => host.enabled ? { threadReadState: api } : undefined, runtime: () => !host.enabled ? undefined : host.remote ? { remoteHost: { id: "owned-remote" } } : {} }));
vi.mock("../protocol/ws-outbox", async importOriginal => ({ ...await importOriginal<object>(), sendClientCommandAwaitResult: send }));
beforeEach(() => {
  automaticReadHolds.clear();
  host.enabled = true; host.remote = false; callbacks.clear(); api.read.mockReset(); api.set.mockReset(); send.mockReset();
  api.onEvent.mockImplementation(callback => { callbacks.add(callback); return () => callbacks.delete(callback); });
  useAppStore.setState({ conversations: [{ id: "owned", title: "Owned", updatedAt: "same", hasUnreadTurn: true }], draft: "KEEP", conversationId: "reader", messages: [] });
});
it("local menu uses saved native state without inventing a server revision or sending a backend receipt", async () => {
  api.set.mockResolvedValue({ status: "ok" });
  expect(canUpdateThreadReadState(useAppStore.getState().conversations[0])).toBe(true);
  expect((await setThreadReadState("owned", true)).level).toBe("success");
  expect(api.set).toHaveBeenCalledWith("owned", true); expect(send).not.toHaveBeenCalled();
  expect(useAppStore.getState()).toMatchObject({ draft: "KEEP", conversationId: "reader", messages: [] });
});
it("saved current snapshot replaces stale catalog booleans and a late read cannot overwrite a newer peer event", async () => {
  let resolve!: (value: { status: "ready"; unreadThreadIds: string[] }) => void;
  api.read.mockReturnValue(new Promise(done => { resolve = done; }));
  const stop = startNativeThreadReadState();
  try {
    for (const callback of callbacks) callback({ type: "ready", unreadThreadIds: [] });
    for (const callback of callbacks) callback({ type: "changed", hostId: "local", threadId: "owned", hasUnreadTurn: true, origin: "external" });
    resolve({ status: "ready", unreadThreadIds: [] }); await Promise.resolve();
    expect(nativeLocalThreadUnread("owned")).toBe(true);
    useAppStore.setState({ conversations: [{ ...useAppStore.getState().conversations[0], hasUnreadTurn: false }] });
    expect(useAppStore.getState().conversations[0].hasUnreadTurn).toBe(true);
    expect(useAppStore.getState()).toMatchObject({ draft: "KEEP", conversationId: "reader" });
  } finally { stop(); }
  expect(callbacks.size).toBe(0);
});
it("nonlocal server receipt uses the original typed method and its expected revision", async () => {
  host.remote = true; send.mockResolvedValue({ level: "success", data: {} });
  await setThreadReadState("remote", false, "revision");
  expect(send).toHaveBeenCalledWith({ type: "thread/readState/update", threadId: "remote", expectedRevision: "revision", operation: { type: "read" } }, "thread/readState/update");
  expect(api.set).not.toHaveBeenCalled();
});
it("retiring an identity clears its local markers while retaining attached chat state and unsent content", async () => {
  api.read.mockResolvedValue({ status: "ready", unreadThreadIds: ["owned"] });
  useAppStore.setState({ conversations: [...useAppStore.getState().conversations, { id: "side", title: "Side", updatedAt: "same", conversationType: "side_chat", hasUnreadTurn: true }] });
  const stop = startNativeThreadReadState();
  try {
    await Promise.resolve();
    for (const callback of callbacks) callback({ type: "retired", reason: "identity" });
    expect(useAppStore.getState().conversations.map(item => item.hasUnreadTurn)).toEqual([false, true]);
    expect(useAppStore.getState()).toMatchObject({ draft: "KEEP", conversationId: "reader" });
    expect(canUpdateThreadReadState(useAppStore.getState().conversations[1])).toBe(false);
    useAppStore.setState({ conversationId: "side" });
    expect(canExecuteThreadAction("markThreadUnread", captureThreadActionOwner()!)).toBe(false);
  } finally { stop(); }
});

it("ignores desktop read markers and menu requests for the active temporary chat", async () => {
  const owner = { id: "private", ephemeral: true, title: "Temporary", updatedAt: "same", hasUnreadTurn: false };
  useAppStore.setState({ conversations: [owner], conversationId: owner.id });
  api.read.mockResolvedValue({ status: "ready", unreadThreadIds: [owner.id] });
  const stop = startNativeThreadReadState();
  try {
    await Promise.resolve();
    expect(useAppStore.getState().conversations[0]).toBe(owner);
    expect(canExecuteThreadAction("markThreadUnread", captureThreadActionOwner()!)).toBe(false);
    await expect(setThreadReadState(owner.id, true)).rejects.toThrow("Thread read state unavailable");
    expect(api.set).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  } finally { stop(); }
});

it("does not leave an automatic read hold behind if native storage is unavailable", async () => {
  api.set.mockResolvedValueOnce({ status: "unavailable" });
  expect((await setThreadReadState("owned", true)).level).toBe("error");
  expect(automaticReadHolds.has("owned")).toBe(false);
  expect(send).not.toHaveBeenCalled();
});
