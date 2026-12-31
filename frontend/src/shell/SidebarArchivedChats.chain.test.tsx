/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { closeArchivedConversationPreview, useArchivedPreviewStore } from "../chat/archived-preview-store";
import { useAppStore } from "../stores";
import { ConversationsTab } from "./ConversationsTab";

const { api, send, toast, socket } = vi.hoisted(() => ({
  api: vi.fn(), send: vi.fn(), toast: vi.fn(), socket: { sessionId: "owner" },
}));
vi.mock("../protocol/api", async load => ({ ...await load<typeof import("../protocol/api")>(),
  apiBase: () => "http://archive.test", authHeaders: () => ({}),
  fetchWithTimeout: (url: URL, init: RequestInit) => url.pathname === "/api/thread-metadata/sections"
    ? Promise.resolve({ ok: true, json: async () => ({ sections: [] }) }) : api(url, init),
}));
vi.mock("../hooks/useWebSocket", () => ({ getWebSocket: () => socket.sessionId ? socket : null }));
vi.mock("../protocol/ws-outbox", () => ({ sendClientCommand: vi.fn(() => true), sendClientCommandAwaitResult: send,
  commandResultSucceeded: (event: { level: string }) => event.level !== "error" }));
vi.mock("../desktop/runtime", async load => ({ ...await load<typeof import("../desktop/runtime")>(), isDesktop: () => false }));
vi.mock("../overlays/ToastContainer", () => ({ pushToast: toast }));

const archived = { id: "archived", title: "Archived chat", updated_at: "2026-11-01", archived: true, revision: 1 };
const page = (data: Array<typeof archived & { workspace_root?: string }> = [archived], cursor: string | null = null, instance = "store") => ({ ok: true, json: async () => ({ data, next_cursor: cursor,
  backwards_cursor: null, inventory_instance_id: instance, inventory_revision: 1 }) });
const owner = { id: "reader", title: "Active chat", updatedAt: "2026-11-02", workspaceRoot: "/project" };
const renderTab = () => render(<ConversationsTab conversationId={owner.id} onSetConfirmDialog={vi.fn()} />);
const check = () => screen.getByRole("menuitemcheckbox", { name: "已归档的聊天" });
const show = () => screen.getByRole("menuitem", { name: "显示" });
const trigger = () => screen.getByRole("button", { name: "聊天侧边栏选项" });
const archive = () => within(screen.getByRole("region", { name: "已归档" }));
const open = () => {
  fireEvent.click(trigger());
  fireEvent.click(show());
  check().focus();
  fireEvent.keyDown(check(), { key: "Enter" });
};

beforeEach(() => {
  socket.sessionId = "owner";
  api.mockReset().mockResolvedValue(page());
  send.mockReset().mockResolvedValue({ level: "success" });
  toast.mockClear();
  localStorage.clear();
  useAppStore.setState({ conversationId: owner.id, isConnected: true, appMode: "cowork", messages: [], draft: "reader draft",
    pendingConversationSwitchId: null, activeConversationDraftId: null, conversations: [owner], conversationMessages: {},
    recentWorkspaces: [{ path: "/project", name: "project", projectType: "unknown", lastOpened: 10 }],
    conversationDirectory: { nextCursor: "ordinary-page", projectCursors: {} }, conversationInventoryInstanceId: "store",
    conversationInventoryRevision: 1, isStreaming: false, conversationStreaming: {},
  });
});
afterEach(() => { cleanup(); closeArchivedConversationPreview(); });

it("retains both menu layers, hides recents-only options and leaves archived mode transient", async () => {
  useAppStore.setState({ conversations: [owner, { id: "private", archived: true, ephemeral: true, title: "Temporary", updatedAt: "today" }] });
  const { unmount } = renderTab();
  expect(api).not.toHaveBeenCalled();
  open();
  await screen.findByText(archived.title);
  expect(screen.getAllByRole("menu")).toHaveLength(2);
  expect(check().getAttribute("aria-checked")).toBe("true");
  expect(document.activeElement).toBe(check());
  expect(screen.queryByRole("menuitem", { name: "排序方式" })).toBeNull();
  expect(screen.queryByRole("menuitemcheckbox", { name: "已安排的运行" })).toBeNull();
  expect(screen.queryByRole("menuitem", { name: "显示板块" })).toBeNull();
  const archivedHeading = archive().getByRole("heading", { name: "已归档", level: 2 });
  expect(archivedHeading.closest("section")?.getAttribute("data-app-action-sidebar-section-heading")).toBe("Archived");
  expect(archive().queryByText(owner.title)).toBeNull();
  expect(archive().queryByText("Temporary")).toBeNull();
  fireEvent.keyDown(check(), { key: "Escape" });
  expect(document.activeElement).toBe(show());
  fireEvent.keyDown(show(), { key: "Escape" });
  expect(document.activeElement).toBe(trigger());
  fireEvent.click(screen.getByRole("button", { name: "项目侧边栏选项" }));
  expect(screen.getByRole("menuitem", { name: "聊天排序方式" })).toBeTruthy();
  expect(screen.queryByRole("menuitem", { name: "显示" })).toBeNull();
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  open();
  expect(check().getAttribute("aria-checked")).toBe("false");
  expect(screen.getByRole("menuitem", { name: "排序方式" })).toBeTruthy();
  const recent = screen.getByRole("region", { name: "最近" });
  expect(recent.getAttribute("data-app-action-sidebar-section-heading")).toBe("Recents");
  expect(within(recent).getByText(owner.title)).toBeTruthy();
  fireEvent.click(check());
  await screen.findByText(archived.title);
  unmount();
  renderTab();
  expect(screen.queryByRole("region", { name: "已归档" })).toBeNull();
});

it("reads 50 archived chats per page and applies the project preference before showing more", async () => {
  api.mockResolvedValueOnce(page([{ ...archived, workspace_root: "/project" }], "next"))
    .mockResolvedValueOnce(page([{ ...archived, id: "loose", title: "Loose chat" }]));
  localStorage.setItem("minicode.sidebar.showProjectChatsInRecents", "false");
  renderTab(); open();
  await screen.findByText("暂无匹配项。点击“显示更多”以继续搜索");
  expect(String(api.mock.calls[0][0])).toBe("http://archive.test/api/conversations/list?session_id=owner");
  expect(JSON.parse(api.mock.calls[0][1].body)).toEqual({ conversation_type: "main", archived: true, limit: 50,
    cursor: null, sort_key: "updated_at", use_state_db_only: true });
  expect(archive().queryByText(archived.title)).toBeNull();
  fireEvent.click(archive().getByRole("button", { name: "显示更多" }));
  await screen.findByText("Loose chat");
  expect(JSON.parse(api.mock.calls[1][1].body).cursor).toBe("next");
  expect(useAppStore.getState().conversationDirectory?.nextCursor).toBe("ordinary-page");
  fireEvent.click(trigger()); fireEvent.click(show());
  fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "项目聊天" }));
  expect(archive().getByText(archived.title)).toBeTruthy();
  expect(api).toHaveBeenCalledTimes(2);
});

it("previews without switching chats, enabling rename or showing regular row actions", async () => {
  api.mockResolvedValueOnce(page()).mockResolvedValueOnce({ ok: true, json: async () => ({
    transcript: [{ id: "message", role: "user", content: "Preview content", timestamp: 1 }],
  }) });
  renderTab(); open();
  const row = await screen.findByRole("button", { name: archived.title });
  expect(row.closest('[draggable="true"]')).toBeNull();
  expect(archive().queryByRole("button", { name: "会话操作" })).toBeNull();
  fireEvent.contextMenu(row);
  fireEvent.doubleClick(archive().getByText(archived.title));
  expect(archive().queryByRole("textbox")).toBeNull();
  fireEvent.click(row);
  await waitFor(() => expect(useArchivedPreviewStore.getState()).toMatchObject({ conversation: { id: archived.id }, loading: false, error: "" }));
  expect(String(api.mock.calls[1][0])).toBe("http://archive.test/api/conversations/archived/messages?session_id=owner&limit=80");
  expect(useAppStore.getState().conversationMessages.archived[0].content).toBe("Preview content");
  expect(useAppStore.getState()).toMatchObject({ conversationId: owner.id, pendingConversationSwitchId: null, draft: "reader draft" });
  expect(row.getAttribute("aria-current")).toBe("page");
  expect(document.querySelectorAll('[data-session-row][data-active="true"]')).toHaveLength(1);
  expect(send).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: owner.title }));
  expect(useArchivedPreviewStore.getState().conversation).toBeNull();
});

it("retries the failed cursor, ignores a late reply after leaving and clears pending UI", async () => {
  let complete!: (reply: ReturnType<typeof page>) => void;
  api.mockResolvedValueOnce(page([], "next")).mockRejectedValueOnce(new Error("service unavailable"))
    .mockReturnValueOnce(new Promise(resolve => { complete = resolve; }));
  renderTab(); open();
  fireEvent.click(await screen.findByRole("button", { name: "显示更多" }));
  fireEvent.click(await screen.findByRole("button", { name: "重试" }));
  expect(JSON.parse(api.mock.calls[2][1].body).cursor).toBe("next");
  expect(archive().getByText("正在加载已归档的聊天…")).toBeTruthy();
  open();
  expect(api.mock.calls[2][1].signal.aborted).toBe(true);
  await act(async () => complete(page()));
  expect(useAppStore.getState().conversations.map(item => item.id)).toEqual([owner.id]);
  expect(screen.queryByText(archived.title)).toBeNull();
});

it("waits for restore, blocks repeat clicks and offers to open the restored chat only on success", async () => {
  let finish!: (result: { level: string }) => void;
  send.mockResolvedValueOnce({ level: "error" }).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  renderTab(); open();
  const restore = await screen.findByRole("button", { name: "取消归档 Archived chat" });
  fireEvent.click(restore);
  await waitFor(() => expect(toast).toHaveBeenCalledWith("无法取消归档聊天", "error"));
  fireEvent.click(restore); fireEvent.click(restore);
  expect(send).toHaveBeenCalledTimes(2);
  expect(send).toHaveBeenCalledWith({ type: "conversation.unarchive", conversation_id: archived.id, archived: false }, "conversation.unarchive");
  await act(async () => finish({ level: "success" }));
  expect(useAppStore.getState()).toMatchObject({ conversationId: owner.id, pendingConversationSwitchId: null, draft: "reader draft" });
  expect(toast).toHaveBeenLastCalledWith("聊天已取消归档", "info", undefined, expect.objectContaining({ label: "查看" }));
  expect(archive().queryByRole("button", { name: "取消归档 Archived chat" })).toBeNull();
  act(() => toast.mock.calls.at(-1)![3].onClick());
  expect(useAppStore.getState().pendingConversationSwitchId).toBe(archived.id);
});

it.each(["list", "connection"])("keeps project archives in %s mode and omits the project preference", async mode => {
  localStorage.setItem("minicode.sidebar.organizeMode", mode);
  localStorage.setItem("minicode.sidebar.showProjectChatsInRecents", "false");
  api.mockResolvedValueOnce(page([{ ...archived, workspace_root: "/project" }]));
  renderTab(); open();
  await screen.findByText(archived.title);
  expect(screen.queryByRole("menuitemcheckbox", { name: "项目聊天" })).toBeNull();
  expect(archive().getByText(archived.title)).toBeTruthy();
});

it("shows the empty and filtered empty messages and excludes hidden chats from numbered navigation", async () => {
  api.mockResolvedValueOnce(page([]));
  useAppStore.setState({ conversations: [{ ...owner, workspaceRoot: "" }, { id: "hidden", title: "Hidden", updatedAt: "2026-11-11" }] });
  renderTab(); open();
  await screen.findByText("暂无已归档的聊天");
  fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "项目聊天" }));
  expect(archive().getByText("没有找到匹配的已归档聊天")).toBeTruthy();
  act(() => window.dispatchEvent(new CustomEvent("select-numbered-chat", { detail: { index: 0, conversationId: owner.id } })));
  expect(useAppStore.getState().pendingConversationSwitchId).toBeNull();
});

it("keeps cached archives readable offline without offering to restore them", async () => {
  socket.sessionId = "";
  useAppStore.setState({ isConnected: false, conversations: [owner, { ...archived, updatedAt: archived.updated_at }],
    conversationMessages: { [archived.id]: [{ id: "cache", role: "user", content: "cached", artifacts: [], timestamp: 1 }] } });
  renderTab(); open();
  const row = await screen.findByRole("button", { name: archived.title });
  fireEvent.click(row);
  expect(archive().queryByRole("button", { name: /取消归档/ })).toBeNull();
  expect(useArchivedPreviewStore.getState()).toMatchObject({ conversation: { id: archived.id }, loading: false, error: "" });
  expect(api).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});

it.each(["session", "inventory"])("drops pending restores and stale successes when the %s owner changes", async kind => {
  let finish!: (event: { level: string }) => void;
  send.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  renderTab(); open();
  const action = () => archive().getByRole<HTMLButtonElement>("button", { name: "取消归档 Archived chat" });
  await screen.findByText(archived.title);
  fireEvent.click(action());
  expect(action().disabled).toBe(true);
  const instance = kind === "inventory" ? "other-store" : "store";
  api.mockResolvedValue(page([archived], null, instance));
  act(() => {
    if (kind === "session") socket.sessionId = "new-owner";
    useAppStore.setState({ conversationInventoryInstanceId: instance, reconnectAttempt: 1 });
  });
  await act(async () => finish({ level: "success" }));
  expect(toast).not.toHaveBeenCalled();
  expect(action().disabled).toBe(false);
  expect(api).toHaveBeenCalledTimes(2);
  expect(api.mock.calls.at(-1)![0].searchParams.get("session_id")).toBe(socket.sessionId);
  fireEvent.click(action());
  await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
  expect(send).toHaveBeenCalledTimes(2);
});

it("ignores an earlier inventory's View action and allows restoring the same id in the next inventory", async () => {
  renderTab(); open();
  fireEvent.click(await screen.findByRole("button", { name: "取消归档 Archived chat" }));
  await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
  const view = toast.mock.calls[0][3].onClick;
  api.mockResolvedValue(page([archived], null, "other-store"));
  act(() => useAppStore.setState({ conversationInventoryInstanceId: "other-store" }));
  act(() => view());
  expect(useAppStore.getState().pendingConversationSwitchId).toBeNull();
  expect(await screen.findByRole("button", { name: "取消归档 Archived chat" })).toBeTruthy();
});

it("retains a pending command across a transport reconnect to the same owner and permits retry on failure", async () => {
  let finish!: (event: { level: string }) => void;
  send.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  renderTab(); open();
  const action = () => archive().getByRole<HTMLButtonElement>("button", { name: "取消归档 Archived chat" });
  await screen.findByText(archived.title);
  fireEvent.click(action());
  act(() => useAppStore.getState().setConnected(false));
  expect(archive().queryByRole("button", { name: /取消归档/ })).toBeNull();
  act(() => useAppStore.getState().setConnected(true));
  expect(action().disabled).toBe(true);
  await act(async () => finish({ level: "error" }));
  expect(action().disabled).toBe(false);
  fireEvent.click(action());
  await waitFor(() => expect(toast).toHaveBeenCalledTimes(2));
  expect(send).toHaveBeenCalledTimes(2);
});
