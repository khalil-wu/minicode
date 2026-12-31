// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAppStore } from "../stores";
import { handleSessionEvent } from "../chat/session-events";
import { markSideChatUnread, useSideChatMetaStore } from "../chat/open-side-chat";
import type { ServerEvent } from "../protocol/events";
import type { ConversationMeta } from "../stores/types";
import { dispatchQueuedMessageHistory, resetQueuedMessageHistoryForTests, waitForQueuedMessageHistory } from "../composer/queued-message-undo";
import { ProjectContextMenu } from "./ProjectContextMenu";

const mocks = vi.hoisted(() => ({ send: vi.fn(), fetch: vi.fn(), confirm: vi.fn(), toast: vi.fn(), native: false, session: undefined as string | undefined, platform: undefined as string | undefined, open: vi.fn() }));
vi.hoisted(() => Object.defineProperty(globalThis, "matchMedia", { configurable: true, writable: true,
  value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
}));
vi.mock("../protocol/ws-outbox", async load => ({ ...await load<typeof import("../protocol/ws-outbox")>(), sendClientCommandAwaitResult: mocks.send }));
vi.mock("../protocol/api", async load => ({ ...await load<typeof import("../protocol/api")>(), apiBase: () => "http://project-owner", fetchWithTimeout: mocks.fetch, authHeaders: () => ({}) }));
vi.mock("../hooks/useWebSocket", async load => ({ ...await load<typeof import("../hooks/useWebSocket")>(),
  getWebSocket: () => mocks.session ? { sessionId: mocks.session } : null,
}));
vi.mock("../desktop/runtime", () => ({
  isDesktop: () => mocks.native,
  desktop: () => mocks.native ? { openPreferredPath: mocks.open, ...(mocks.platform ? { platformInfo: { isDesktop: true, platform: mocks.platform, arch: "arm64" } } : {}) } : null,
  runtime: () => undefined,
}));
vi.mock("../overlays/DialogService", () => ({ showConfirm: mocks.confirm, showPrompt: vi.fn() }));
vi.mock("../overlays/ToastContainer", () => ({ pushToast: mocks.toast }));

const project = { path: "C:/A", name: "Project A", project_type: "project", last_opened: 1, source_folders: ["C:/A"], pinned: true, named: true };
const menu = (ids = ["owned", "legacy"], loadAllChats?: () => Promise<ConversationMeta[]>) => render(
  <ProjectContextMenu path="C:/A" chats={useAppStore.getState().conversations.filter(chat => ids.includes(chat.id))}
    loadAllChats={loadAllChats} position={{ x: 100, y: 100 }} onClose={vi.fn()} />,
);
beforeEach(() => {
  vi.clearAllMocks(); mocks.native = false; mocks.session = undefined; mocks.platform = undefined;
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  mocks.send.mockImplementation(async command => ({ type: "command.result", command: command.type, level: "success", message: "", data: {} }));
  mocks.confirm.mockResolvedValue(true); mocks.open.mockResolvedValue({});
  useAppStore.setState({ conversationId: "reader", workingDirectory: "C:/B", draft: "Keep this reader draft", isConnected: false,
    conversations: [], conversationMessages: {}, messages: [], sideChats: {}, pendingConversationSwitchId: null, isStreaming: false,
    conversationInventoryInstanceId: null, conversationInventoryRevision: 0, conversationDirectory: null,
    recentWorkspaces: [{ path: project.path, name: project.name, projectType: project.project_type, lastOpened: project.last_opened,
      sourceFolders: project.source_folders, named: true, pinned: true }] });
  useSideChatMetaStore.setState({ unreadIds: {} });
  act(() => { handleSessionEvent({ type: "conversation.list", conversation_id: "reader", active_conversation_id: "reader",
    inventory_instance_id: "a".repeat(32), inventory_revision: 1, conversations: [
      { id: "reader", title: "Current reader", updated_at: "today", project_id: "C:/B", workspace_root: "C:/B" },
      { id: "owned", title: "Moved into A", updated_at: "today", project_id: "C:/A", workspace_root: "C:/elsewhere", has_unread_turn: true },
      { id: "legacy", title: "Existing workspace chat", updated_at: "today", project_id: null, workspace_root: "C:/A", has_unread_turn: true },
      { id: "moved", title: "Moved to B", updated_at: "today", project_id: "C:/B", workspace_root: "C:/A", has_unread_turn: true },
      { id: "removed", title: "Removed from project", updated_at: "today", project_id: "", workspace_root: "C:/A", has_unread_turn: true },
      { id: "archived", title: "Archived A", updated_at: "today", project_id: "C:/A", workspace_root: "C:/A", archived: true, has_unread_turn: true },
    ] } as ServerEvent, { textStreamBuffer: { push: vi.fn(), flush: vi.fn(), destroy: vi.fn() }, thinkingStreamBuffer: { push: vi.fn(), flush: vi.fn(), destroy: vi.fn() } }); });
});
afterEach(() => { resetQueuedMessageHistoryForTests(); cleanup(); vi.unstubAllGlobals(); });

it.each(["全部标为已读", "归档聊天"])("%s uses its caller's project group while preserving the current reader", async label => {
  expect(useAppStore.getState().conversations.find(chat => chat.id === "legacy")!.projectId).toBeNull();
  expect(useAppStore.getState().conversations.find(chat => chat.id === "removed")!.projectId).toBe("");
  menu(); fireEvent.click(screen.getByRole("menuitem", { name: label, exact: true }));
  await waitFor(() => expect(mocks.send).toHaveBeenCalledTimes(2));
  expect(mocks.send.mock.calls.map(([command]) => command.conversation_id)).toEqual(["owned", "legacy"]);
  expect(mocks.send.mock.calls.every(([command]) => command.type === (label === "归档聊天" ? "conversation.archive" : "conversation.read_state.set"))).toBe(true);
  if (label === "全部标为已读") {
    expect(mocks.send.mock.calls.map(([command]) => command)).toMatchObject([
      { has_unread_turn: false, expected_revision: "initial:owned" },
      { has_unread_turn: false, expected_revision: "initial:legacy" },
    ]);
  }
  expect(useAppStore.getState().conversations.find(chat => chat.id === "owned")!.hasUnreadTurn).toBe(true);
  expect(useAppStore.getState()).toMatchObject({ conversationId: "reader", workingDirectory: "C:/B", draft: "Keep this reader draft" });
});

it("marks registered unread side chats under this project's eligible parent chats read without sending side-chat commands", async () => {
  const store = useAppStore.getState();
  store.ensureSideChat("side-owned", { workspaceRoot: "C:/secondary-source", permissionMode: "confirm", parentConversationId: "owned" });
  store.ensureSideChat("side-moved", { workspaceRoot: "C:/A", permissionMode: "confirm", parentConversationId: "moved" });
  store.ensureSideChat("side-archived", { workspaceRoot: "C:/A", permissionMode: "confirm", parentConversationId: "archived" });
  store.ensureSideChat("side-other-project", { workspaceRoot: "C:/A", permissionMode: "confirm", parentConversationId: "reader" });
  markSideChatUnread("side-owned");
  markSideChatUnread("side-moved");
  markSideChatUnread("side-archived");
  markSideChatUnread("side-other-project");
  markSideChatUnread("side-unregistered");

  menu(["owned", "legacy", "moved", "archived", "reader"]);
  fireEvent.click(screen.getByRole("menuitem", { name: "全部标为已读", exact: true }));
  await waitFor(() => expect(useSideChatMetaStore.getState().unreadIds["side-owned"]).toBeUndefined());
  expect(useSideChatMetaStore.getState().unreadIds).toMatchObject({
    "side-moved": true, "side-archived": true, "side-other-project": true, "side-unregistered": true,
  });
  await waitFor(() => expect(mocks.send).toHaveBeenCalledTimes(2));
  expect(mocks.send.mock.calls.map(([command]) => command.conversation_id)).toEqual(["owned", "legacy"]);
  expect(mocks.send.mock.calls.some(([command]) => command.conversation_id.startsWith("side-"))).toBe(false);
});

it("shows and clears the project read action for an unread registered side chat when every parent chat is already read", async () => {
  useAppStore.setState(state => ({ conversations: state.conversations.map(chat => ({ ...chat, hasUnreadTurn: false,
    readState: { firstUnread: null, revision: `read:${chat.id}` } })) }));
  useAppStore.getState().ensureSideChat("side-only", { workspaceRoot: "C:/another-source", permissionMode: "confirm", parentConversationId: "owned" });
  markSideChatUnread("side-only");
  menu();
  fireEvent.click(screen.getByRole("menuitem", { name: "全部标为已读", exact: true }));
  await waitFor(() => expect(useSideChatMetaStore.getState().unreadIds["side-only"]).toBeUndefined());
  expect(mocks.send).not.toHaveBeenCalled();
});

it("loads every project page before marking unread parent and side chats read with the current parent revision", async () => {
  useAppStore.setState(state => ({
    conversations: state.conversations.map(chat => ({ ...chat, hasUnreadTurn: false,
      readState: { firstUnread: null, revision: `read:${chat.id}` } })),
    conversationDirectory: { nextCursor: null, projectCursors: { "c:/a": "next-page" } },
  }));
  const laterParent: ConversationMeta = {
    ...useAppStore.getState().conversations.find(chat => chat.id === "owned")!,
    id: "later-parent", hasUnreadTurn: true, readState: { firstUnread: { type: "turn", turnId: "later-turn" }, revision: "later-revision" },
  };
  useAppStore.getState().ensureSideChat("side-later", {
    workspaceRoot: "C:/elsewhere", permissionMode: "confirm", parentConversationId: "later-parent",
  });
  markSideChatUnread("side-later");
  const loadAllChats = vi.fn(async () => [...useAppStore.getState().conversations, laterParent]);

  menu(["owned", "legacy"], loadAllChats);
  fireEvent.click(await screen.findByRole("menuitem", { name: "全部标为已读", exact: true }));

  await waitFor(() => expect(mocks.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    type: "conversation.read_state.set", conversation_id: "later-parent", has_unread_turn: false,
    expected_revision: "later-revision",
  }), "conversation.read_state.set"));
  expect(loadAllChats).toHaveBeenCalledOnce();
  expect(useSideChatMetaStore.getState().unreadIds["side-later"]).toBeUndefined();
  expect(useAppStore.getState()).toMatchObject({ conversationId: "reader", workingDirectory: "C:/B", draft: "Keep this reader draft" });
});

it("does not associate an unread side chat with a parent explicitly assigned to another project", () => {
  useAppStore.setState(state => ({ conversations: state.conversations.map(chat => ({ ...chat, hasUnreadTurn: false,
    readState: { firstUnread: null, revision: `read:${chat.id}` }, ...(chat.id === "owned" ? { projectId: "C:/B" } : {}) })) }));
  useAppStore.getState().ensureSideChat("side-outside-project", { workspaceRoot: "C:/A", permissionMode: "confirm", parentConversationId: "owned" });
  markSideChatUnread("side-outside-project");
  menu();
  expect(screen.queryByRole("menuitem", { name: "全部标为已读", exact: true })).toBeNull();
});

it("does not surface a stale unread ID after its side-chat registration is absent", () => {
  useAppStore.setState(state => ({ conversations: state.conversations.map(chat => ({ ...chat, hasUnreadTurn: false,
    readState: { firstUnread: null, revision: `read:${chat.id}` } })) }));
  useSideChatMetaStore.setState({ unreadIds: { "side-stale-only": true } });
  menu();
  expect(screen.queryByRole("menuitem", { name: "全部标为已读", exact: true })).toBeNull();
});

it("does not expose a read action for a project cursor when its remaining chats are all read", async () => {
  useAppStore.setState({ conversationDirectory: { nextCursor: null, projectCursors: { "c:/a": "remaining" } } });
  const read = { ...useAppStore.getState().conversations.find(chat => chat.id === "owned")!, hasUnreadTurn: false };
  const loadAllChats = vi.fn(async () => [read]);
  await act(async () => { menu([], loadAllChats); });
  expect(loadAllChats).toHaveBeenCalledOnce();
  expect(screen.queryByRole("menuitem", { name: "全部标为已读", exact: true })).toBeNull();
  expect(mocks.send).not.toHaveBeenCalled();
});

it("keeps the unread targets unchanged when reading another page fails", async () => {
  useAppStore.setState({ conversationDirectory: { nextCursor: null, projectCursors: { "c:/a": "remaining" } } });
  useAppStore.getState().ensureSideChat("side", { workspaceRoot: "C:/A", permissionMode: "confirm", parentConversationId: "owned" });
  markSideChatUnread("side");
  menu(["owned"], async () => { throw new Error("page failed"); });
  fireEvent.click(screen.getByRole("menuitem", { name: "全部标为已读", exact: true }));
  await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith("page failed", "error"));
  expect(useSideChatMetaStore.getState().unreadIds.side).toBe(true);
  expect(mocks.send).not.toHaveBeenCalled();
});

it.each([false, true])("limits read updates to eight at a time and rechecks the inventory (changed=%s)", async changed => {
  const template = useAppStore.getState().conversations.find(chat => chat.id === "owned")!;
  const chats = Array.from({ length: 10 }, (_, index) => ({ ...template, id: "target-" + index }));
  useAppStore.setState({ conversations: chats });
  let resolveFirst!: () => void;
  const barrier = new Promise<void>(resolve => { resolveFirst = resolve; });
  mocks.send.mockImplementationOnce(async () => {
    await barrier;
    return { level: "error", message: "read failed" };
  });
  menu(chats.map(chat => chat.id));
  fireEvent.click(screen.getByRole("menuitem", { name: "全部标为已读", exact: true }));
  await waitFor(() => expect(mocks.send).toHaveBeenCalledTimes(8));
  if (changed) useAppStore.setState({ conversationInventoryInstanceId: "b".repeat(32) });
  resolveFirst();
  await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith(changed ? "已读状态已变更，请先查看最新结果后再重试。" : "read failed", "error"));
  expect(mocks.send).toHaveBeenCalledTimes(changed ? 8 : 10);
});

it.each([false, true])("restores a pinned project ahead of its original neighbor from index=%s", async index => {
  mocks.session = "source";
  const origin = { id: "work", name: "Work", appearance: null, item_keys: ["thread:before", "project:C:/A", "thread:after"] };
  const setPin = (pinned: boolean) => useAppStore.setState(({ recentWorkspaces }) => ({
    recentWorkspaces: recentWorkspaces.map(entry => ({ ...entry, pinned })),
  }));
  setPin(false);
  const requests: unknown[] = [];
  mocks.fetch.mockImplementation(async (url: URL, init: RequestInit) => {
    expect(url.searchParams.get("session_id")).toBe("source");
    if (!init.method) return Response.json({ sections: [origin] });
    expect([url.pathname, init.method]).toEqual(["/api/thread-metadata/sections/move", "POST"]);
    const body = JSON.parse(String(init.body));
    requests.push(body);
    setPin(body.section_id === "pinned");
    return Response.json({});
  });
  render(<ProjectContextMenu path={project.path} chats={[]} position={{ x: 100, y: 100 }} onClose={vi.fn()}
    sections={index ? undefined : [origin]} onNewChat={index ? vi.fn() : undefined} />);
  fireEvent.click(screen.getByRole("menuitem", { name: "置顶项目", exact: true }));
  const move = { kind: "project", id: project.path, section_id: "pinned" };
  await waitFor(() => expect(requests).toEqual([move]));
  expect(mocks.fetch).toHaveBeenCalledTimes(index ? 2 : 1);
  const history = async (direction: "undo" | "redo") => {
    expect(dispatchQueuedMessageHistory(direction)).toBe(true);
    await act(async () => waitForQueuedMessageHistory());
  };
  await history("undo");
  expect(requests[1]).toEqual({ ...move, section_id: "work", before_item_key: "thread:after" });
  await history("redo");
  expect(requests[2]).toEqual(move);
  mocks.session = "other-window";
  await history("undo");
  expect(requests).toHaveLength(3);
  expect(mocks.toast).toHaveBeenCalledWith("无法更新项目的置顶状态", "error");
  expect(useAppStore.getState()).toMatchObject({ conversationId: "reader", workingDirectory: "C:/B", draft: "Keep this reader draft" });
});

it("keeps a failed project placement out of undo and permits a retry", async () => {
  mocks.session = "owner";
  const origin = { id: "work", name: "Work", appearance: null, item_keys: ["project:C:/A"] };
  useAppStore.setState(({ recentWorkspaces }) => ({
    recentWorkspaces: recentWorkspaces.map(entry => ({ ...entry, pinned: false })),
  }));
  mocks.fetch.mockResolvedValueOnce(new Response("Failure", { status: 500 })).mockResolvedValueOnce(Response.json({}));
  const open = () => render(<ProjectContextMenu path={project.path} chats={[]} position={{ x: 100, y: 100 }}
    onClose={vi.fn()} sections={[origin]} />);
  const first = open();
  fireEvent.click(screen.getByRole("menuitem", { name: "置顶项目" }));
  await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith("无法更新项目的置顶状态", "error"));
  expect(dispatchQueuedMessageHistory("undo")).toBe(false);
  expect(useAppStore.getState().recentWorkspaces[0].pinned).toBe(false);
  first.unmount();
  open();
  fireEvent.click(screen.getByRole("menuitem", { name: "置顶项目" }));
  await waitFor(() => expect(mocks.fetch).toHaveBeenCalledTimes(2));
  expect(JSON.parse(mocks.fetch.mock.calls[1][1].body)).toEqual({ kind: "project", id: project.path, section_id: "pinned" });
});

it("persists the project pin action and consumes its actual API receipt without changing the current workspace", async () => {
  let finish!: (response: Response) => void;
  mocks.fetch.mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve; }));
  menu(); fireEvent.click(screen.getByRole("menuitem", { name: "取消置顶项目", exact: true }));
  const [url, options] = mocks.fetch.mock.calls[0];
  expect(url.pathname).toBe("/api/projects");
  expect(options.method).toBe("PATCH");
  expect(JSON.parse(options.body)).toEqual({ path: "C:/A", pinned: false });
  expect(useAppStore.getState().recentWorkspaces[0].pinned).toBe(true);
  await act(async () => finish(new Response(JSON.stringify({ project: { ...project, pinned: false }, projects: [{ ...project, pinned: false }] }))));
  await waitFor(() => expect(useAppStore.getState().recentWorkspaces[0].pinned).toBe(false));
  expect(useAppStore.getState()).toMatchObject({ conversationId: "reader", workingDirectory: "C:/B", draft: "Keep this reader draft" });
});

it("opens a single source in the native file manager without rewriting the preferred target", () => {
  mocks.native = true;
  menu(); fireEvent.click(screen.getByRole("menuitem", { name: "在资源管理器中打开", exact: true }));
  expect(mocks.open).toHaveBeenCalledExactlyOnceWith("C:/A", undefined, { targetId: "fileManager", workspaceRoot: "C:/A" });
  expect(mocks.fetch).not.toHaveBeenCalled();
});

it("omits the file manager action for a multi-source project", () => {
  mocks.native = true;
  useAppStore.setState({ recentWorkspaces: [{ ...useAppStore.getState().recentWorkspaces[0], sourceFolders: ["C:/A", "C:/secondary"] }] });
  menu();
  expect(screen.queryByRole("menuitem", { name: "在资源管理器中打开", exact: true })).toBeNull();
});

it("exposes upstream menu shortcuts (P, E, O, A), aria-label, and platform-aware reveal labels", () => {
  mocks.native = true;
  mocks.platform = "darwin";
  const view = menu();
  expect(screen.getByRole("menu", { name: "项目操作" })).toBeTruthy();
  expect(screen.getByRole("menuitem", { name: "取消置顶项目", exact: true }).textContent).toContain("P");
  expect(screen.getByRole("menuitem", { name: "本地项目设置", exact: true }).textContent).toContain("E");
  expect(screen.getByRole("menuitem", { name: "在 Finder 中显示", exact: true }).textContent).toContain("O");
  expect(screen.getByRole("menuitem", { name: "归档聊天", exact: true }).textContent).toContain("A");
  view.unmount();

  mocks.platform = "linux";
  menu();
  expect(screen.getByRole("menuitem", { name: "在文件管理器中打开", exact: true }).textContent).toContain("O");
});

it("uses the Codex removeProject.dialog copy and reports removal failures with the localized error", async () => {
  const { showConfirm } = await vi.importActual<typeof import("../overlays/DialogService")>("../overlays/DialogService");
  mocks.confirm.mockImplementationOnce(showConfirm);
  let rejectFirst!: () => void;
  mocks.send.mockImplementationOnce(() => new Promise(resolve => {
    rejectFirst = () => resolve({ type: "command.result", command: "workspace.recent.remove", level: "error", message: "history busy" });
  }));
  menu();
  fireEvent.click(screen.getByRole("menuitem", { name: "移除项目", exact: true }));
  await waitFor(() => expect(mocks.confirm).toHaveBeenCalledWith(expect.objectContaining({
    title: "移除 Project A？",
    message: "这只会从应用中移除该项目。你电脑上的文件和现有聊天不会被删除。",
    confirmLabel: "移除项目",
    pendingLabel: "移除中…",
    danger: true,
  })));
  const dialog = await screen.findByRole("dialog", { name: "移除 Project A？" });
  const remove = screen.getByRole("button", { name: "移除项目" });
  fireEvent.click(remove);
  await waitFor(() => expect(mocks.send).toHaveBeenCalledTimes(1));
  expect(remove.textContent).toBe("移除中…");
  expect(remove.hasAttribute("disabled")).toBe(true);
  expect(screen.getByRole("button", { name: "取消" }).hasAttribute("disabled")).toBe(true);
  fireEvent.click(remove);
  fireEvent.keyDown(dialog, { key: "Escape" });
  expect(mocks.send).toHaveBeenCalledTimes(1);
  await act(async () => rejectFirst());
  await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith("未成功移除 Project A: history busy", "error"));
  expect(screen.getByRole("dialog")).toBe(dialog);
  expect(remove.hasAttribute("disabled")).toBe(false);
  fireEvent.click(remove);
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(mocks.send).toHaveBeenCalledTimes(2);
  expect(mocks.send).toHaveBeenLastCalledWith({ type: "workspace.recent.remove", path: "C:/A" }, "workspace.recent.remove");
});
