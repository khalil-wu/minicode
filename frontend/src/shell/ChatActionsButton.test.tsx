// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAppStore } from "../stores";
import { ChatActionsButton } from "./ChatActionsButton";
import { DEFAULT_SHORTCUT_BINDINGS, formatShortcutForDisplay } from "../lib/keyboard-shortcuts";
import type { ScheduledTaskEntry } from "../stores/types";
import { handleSessionEvent } from "../chat/session-events";
import { automaticReadHolds } from "../chat/thread-read-state";
import type { ServerEvent } from "../protocol/events";

const mocks = vi.hoisted(() => ({ send: vi.fn(), prompt: vi.fn(), confirm: vi.fn(), toast: vi.fn(), copy: vi.fn(), inventory: vi.fn() }));
vi.hoisted(() => Object.defineProperty(globalThis, "matchMedia", { configurable: true, writable: true,
  value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
}));
vi.mock("../protocol/ws-outbox", async (load) => ({ ...await load<typeof import("../protocol/ws-outbox")>(), sendClientCommandAwaitResult: mocks.send }));
vi.mock("../shell/SidebarRenameDialog", () => ({ requestThreadTitle: mocks.prompt }));
vi.mock("../overlays/DialogService", () => ({ showConfirm: mocks.confirm }));
vi.mock("../overlays/ToastContainer", () => ({ pushToast: mocks.toast }));
vi.mock("../lib/clipboard", () => ({ copyText: mocks.copy }));
vi.mock("../lib/automations-navigation", async load => ({ ...await load<typeof import("../lib/automations-navigation")>(), loadThreadAutomations: mocks.inventory }));

const openSubmenu = (item: HTMLElement) => { item.focus(); fireEvent.keyDown(item, { key: "ArrowRight" }); };

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  mocks.send.mockResolvedValue({ type: "command.result", level: "success", data: {} });
  mocks.copy.mockResolvedValue(true);
  mocks.confirm.mockResolvedValue(true);
  mocks.inventory.mockResolvedValue([]);
  useAppStore.setState({ conversationId: "A", pendingConversationSwitchId: null, workingDirectory: "C:/A", sideChatOpen: false, activeSideChatId: null, sideChats: {}, appMode: "code",
    rightPanelOpen: false, commandPaletteOpen: false, isStreaming: true, conversationStreaming: {}, isConnected: true,
    shortcutBindings: structuredClone(DEFAULT_SHORTCUT_BINDINGS), scheduledTasks: [],
    conversations: [{ id: "A", title: "Chat A", workspaceRoot: "C:/A", updatedAt: "today" }, { id: "B", title: "Chat B", workspaceRoot: "C:/B", updatedAt: "today" }],
    messages: [{ id: "a-user", role: "user", content: "Inspect project A", timestamp: 1 }],
  });
});
afterEach(() => { automaticReadHolds.delete("A"); cleanup(); vi.unstubAllGlobals(); });
const open = () => fireEvent.click(screen.getByRole("button", { name: "聊天操作" }));

it("renames the captured canonical conversation even if selection changes while its prompt is open", async () => {
  let resolve!: (value: string) => void;
  mocks.prompt.mockReturnValue(new Promise<string>((done) => { resolve = done; }));
  render(<ChatActionsButton />); open();
  fireEvent.click(screen.getByRole("menuitem", { name: "重命名" }));
  act(() => useAppStore.setState({ conversationId: "B", workingDirectory: "C:/B" }));
  await act(async () => resolve("Renamed A"));
  expect(mocks.send).toHaveBeenCalledWith({ type: "conversation.rename", conversation_id: "A", title: "Renamed A" }, "conversation.rename");
  expect(useAppStore.getState().conversations[0].title).toBe("Chat A");
});

it.each([false, true])("sends the real header pin operation for pinned=%s and waits for the inventory projection", async (pinned) => {
  useAppStore.setState({ draft: "Keep the current draft", conversations: useAppStore.getState().conversations.map(chat => ({ ...chat, pinned })) });
  let finish!: (result: { type: string; level: string; data: object }) => void;
  mocks.send.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  render(<ChatActionsButton />); open();
  fireEvent.click(screen.getByRole("menuitem", { name: pinned ? "取消置顶" : "置顶", exact: true }));
  expect(mocks.send).toHaveBeenCalledExactlyOnceWith({ type: "conversation.pin.set", conversation_id: "A", pinned: !pinned }, "conversation.pin.set");
  expect(useAppStore.getState().conversations[0].pinned).toBe(pinned);
  act(() => useAppStore.setState({ conversationId: "B", workingDirectory: "C:/B" }));
  await act(async () => finish({ type: "command.result", level: "success", data: {} }));
  expect(useAppStore.getState().conversations[0].pinned).toBe(pinned);
  expect(useAppStore.getState().draft).toBe("Keep the current draft");
});

it("updates an open menu from the same owner's pin inventory without repeating its automation lookup", async () => {
  useAppStore.setState({ isStreaming: false, draft: "Keep the pin projection draft", conversationInventoryInstanceId: null, conversationInventoryRevision: 0 });
  render(<ChatActionsButton />); open();
  await screen.findByRole("menuitem", { name: "添加计划任务…" });
  expect(mocks.inventory).toHaveBeenCalledTimes(1);
  act(() => handleSessionEvent({ type: "conversation.list", conversation_id: "A", active_conversation_id: "A",
    inventory_instance_id: "b".repeat(32), inventory_revision: 1, conversations: [
      { id: "A", title: "Current A", updated_at: "today", workspace_root: "C:/A", pinned: true },
      { id: "B", title: "Chat B", updated_at: "today", workspace_root: "C:/B" },
    ] } as ServerEvent, { textStreamBuffer: { push: vi.fn(), flush: vi.fn(), destroy: vi.fn() },
      thinkingStreamBuffer: { push: vi.fn(), flush: vi.fn(), destroy: vi.fn() } }));
  fireEvent.click(screen.getByRole("menuitem", { name: "取消置顶", exact: true }));
  await waitFor(() => expect(mocks.send).toHaveBeenCalledWith({ type: "conversation.pin.set", conversation_id: "A", pinned: false }, "conversation.pin.set"));
  expect(mocks.inventory).toHaveBeenCalledTimes(1);
  expect(useAppStore.getState()).toMatchObject({ conversationId: "A", draft: "Keep the pin projection draft" });
  expect(useAppStore.getState().conversations.find(chat => chat.id === "A")?.pinned).toBe(true);
});

it("pins remote chats through the same canonical header command", async () => {
  useAppStore.setState({ conversations: [{ id: "A", title: "Remote A", workspaceRoot: "C:/A", updatedAt: "today", environment: "remote" }] });
  render(<ChatActionsButton />); open();
  fireEvent.click(screen.getByRole("menuitem", { name: "置顶", exact: true }));
  await waitFor(() => expect(mocks.send).toHaveBeenCalledWith({ type: "conversation.pin.set", conversation_id: "A", pinned: true }, "conversation.pin.set"));
});

it("keeps a child chat out of the header pin action", () => {
  useAppStore.setState({ conversations: [{ id: "A", title: "Child A", workspaceRoot: "C:/A", updatedAt: "today", conversationType: "side_chat" }] });
  render(<ChatActionsButton />); open();
  expect(screen.queryByRole("menuitem", { name: "置顶", exact: true })).toBeNull();
});

it("copies the actual captured chat as source Markdown and exposes no export-tree action", async () => {
  render(<ChatActionsButton />); open();
  expect(screen.queryByRole("menuitem", { name: "导出会话树" })).toBeNull();
  openSubmenu(screen.getByRole("menuitem", { name: "复制" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "复制为 Markdown" }));
  await waitFor(() => expect(mocks.copy).toHaveBeenCalledWith("# Chat A\n\n> Inspect project A\n", "复制为 Markdown"));
  expect(mocks.send).not.toHaveBeenCalled();
  expect(useAppStore.getState().commandPaletteOpen).toBe(false);
});

it("surfaces archive rejection without stopping or optimistically archiving a running chat", async () => {
  mocks.send.mockResolvedValue({ type: "command.result", level: "error", message: "任务仍在运行，不能归档。" });
  render(<ChatActionsButton />); open();
  fireEvent.click(screen.getByRole("menuitem", { name: "归档" }));
  await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith("任务仍在运行，不能归档。", "error"));
  expect(mocks.send).toHaveBeenCalledExactlyOnceWith({ type: "conversation.archive", conversation_id: "A", archived: true, archive_navigation: "home" }, "conversation.archive");
  expect(useAppStore.getState().isStreaming).toBe(true);
  expect(useAppStore.getState().conversations[0].archived).not.toBe(true);
});

it("creates a new side fork owner on each source action and preserves an existing side draft", () => {
  render(<ChatActionsButton />); open();
  fireEvent.click(screen.getByRole("menuitem", { name: "新建侧边聊天" }));
  const first = useAppStore.getState().activeSideChatId!;
  act(() => useAppStore.getState().setSideChatDraft(first, "Keep this side draft"));
  expect(useAppStore.getState()).toMatchObject({ rightStackTab: "sidechat", sideChatOpen: true, rightPanelOpen: true, conversationId: "A", isStreaming: true });
  open(); fireEvent.click(screen.getByRole("menuitem", { name: "新建侧边聊天" }));
  expect(useAppStore.getState().activeSideChatId).not.toBe(first);
  expect(useAppStore.getState().sideChats[first].draft).toBe("Keep this side draft");
  expect(useAppStore.getState().sideChats[first].parentConversationId).toBe("A");
  expect(mocks.send).not.toHaveBeenCalled();
});

it("submits blank rename values to the actual rename boundary rather than silently treating them as Cancel", async () => {
  mocks.prompt.mockResolvedValue("");
  mocks.send.mockResolvedValue({ type: "command.result", level: "error", message: "thread name must not be empty" });
  render(<ChatActionsButton />); open();
  fireEvent.click(screen.getByRole("menuitem", { name: "重命名" }));
  await waitFor(() => expect(mocks.send).toHaveBeenCalledWith({ type: "conversation.rename", conversation_id: "A", title: "" }, "conversation.rename"));
  expect(mocks.prompt).toHaveBeenCalledWith("Chat A");
  expect(mocks.toast).toHaveBeenCalledWith("thread name must not be empty", "error");
});

it("copies the source deeplink and working directory through the Copy submenu", () => {
  render(<ChatActionsButton />); open();
  openSubmenu(screen.getByRole("menuitem", { name: "复制" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "复制深度链接" }));
  expect(mocks.copy).toHaveBeenCalledWith("minicode://conversation?conversation_id=A", "复制深度链接");
  open(); openSubmenu(screen.getByRole("menuitem", { name: "复制" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "复制工作目录" }));
  expect(mocks.copy).toHaveBeenCalledWith("C:/A", "工作区路径");
});

it("creates a chat on the current checkout and activates it from the canonical switched event", async () => {
  useAppStore.setState({ activeConversationDraftId: null, pendingConversationCreateId: null, isStreaming: false });
  let finish!: (result: ServerEvent) => void;
  mocks.send.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  render(<ChatActionsButton />); open();
  openSubmenu(screen.getByRole("menuitem", { name: "分叉" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "创建聊天分支" }));
  const command = { type: "context.fork", conversation_id: "A", workspace_root: "C:/A",
    message_id: "a-user", create_branch: true, activate: true };
  expect(mocks.send).toHaveBeenCalledExactlyOnceWith(command, "context.fork");
  expect(useAppStore.getState().conversationId).toBe("A");

  act(() => handleSessionEvent({ type: "conversation.switched", conversation_id: "fork-A",
    client_command_id: "header-fork", client_command_type: "context.fork",
    conversation: { id: "fork-A", title: "Fork of Chat A", workspace_root: "C:/A", parent_conversation_id: "A",
      updated_at: "today", transcript: [] } } as ServerEvent,
  { textStreamBuffer: { push: vi.fn(), flush: vi.fn(), destroy: vi.fn() },
    thinkingStreamBuffer: { push: vi.fn(), flush: vi.fn(), destroy: vi.fn() } }));
  expect(useAppStore.getState()).toMatchObject({ conversationId: "fork-A", workingDirectory: "C:/A" });

  await act(async () => finish({ type: "command.result", command: "context.fork", conversation_id: "A", level: "success",
    data: { parent_conversation_id: "A", branch_conversation_id: "fork-A", branch_created: true, branch_activated: true } } as ServerEvent));
  expect(useAppStore.getState().conversationId).toBe("fork-A");
  expect(mocks.send).toHaveBeenCalledTimes(1);
});

it("presents the Work continuation labels and only exposes new-worktree Fork for a known repository", async () => {
  useAppStore.setState({ appMode: "cowork", conversations: [{ id: "A", title: "Worktree A", updatedAt: "today", workspaceRoot: "C:/repo", executionCwd: "C:/worktree", worktreePath: "C:/worktree", gitIsolated: true }] });
  render(<ChatActionsButton />); open();
  openSubmenu(screen.getByRole("menuitem", { name: "继续" }));
  expect(screen.getByRole("menuitem", { name: "在同一工作树中继续" })).toBeTruthy();
  fireEvent.click(screen.getByRole("menuitem", { name: "在新工作树中继续" }));
  await waitFor(() => expect(mocks.send).toHaveBeenCalledWith(expect.objectContaining({ type: "context.fork", workspace_root: "C:/worktree", create_branch: true, activate: true }), "context.fork"));
});

it("cancels Stop and archive without cancelling a running owner or sending an archive request", async () => {
  mocks.confirm.mockResolvedValue(false);
  render(<ChatActionsButton />); open();
  fireEvent.click(screen.getByRole("menuitem", { name: "归档" }));
  await waitFor(() => expect(mocks.confirm).toHaveBeenCalledWith(expect.objectContaining({ title: "停止并归档此聊天？", confirmLabel: "停止并归档", danger: true })));
  expect(mocks.send).not.toHaveBeenCalled();
  expect(useAppStore.getState().isStreaming).toBe(true);
});

it("cannot act on a pending title that has not become the canonical owner", () => {
  useAppStore.setState({ pendingConversationSwitchId: "B" });
  render(<ChatActionsButton />);
  expect(screen.getByRole("button", { name: "聊天操作" })).toHaveProperty("disabled", true);
  expect(mocks.send).not.toHaveBeenCalled();
});

it("scopes title-menu letters to the active level and leaves global bindings intact", async () => {
  const bindings = { ...structuredClone(DEFAULT_SHORTCUT_BINDINGS), renameThread: ["Mod+Alt+Digit8"], copyDeeplink: [] };
  useAppStore.setState({ shortcutBindings: bindings, appMode: "cowork" });
  render(<ChatActionsButton title="Chat A" />);
  const trigger = screen.getByRole("button", { name: "Chat A" });
  fireEvent.keyDown(trigger, { key: "ArrowDown" });
  const item = (name: string) => screen.getByRole("menuitem", { name, exact: true });
  const letter = (name: string) => item(name).querySelector(".mc-menu-shortcut")?.textContent;
  expect(["置顶", "重命名", "新建侧边聊天", "归档"].map(letter)).toEqual(["P", "R", "S", "A"]);
  fireEvent.keyDown(item("置顶"), { key: "r", isComposing: true });
  fireEvent.keyDown(item("置顶"), { key: "r", repeat: true });
  fireEvent.keyDown(item("置顶"), { key: "r", ctrlKey: true });
  expect(mocks.prompt).not.toHaveBeenCalled();
  openSubmenu(item("复制"));
  expect(["复制深度链接", "复制为 Markdown", "复制工作目录"].map(letter)).toEqual(["L", "M", "D"]);
  fireEvent.keyDown(item("复制深度链接"), { key: "r" });
  expect(mocks.prompt).not.toHaveBeenCalled();
  fireEvent.keyDown(item("复制深度链接"), { key: "l" });
  await waitFor(() => expect(mocks.copy).toHaveBeenCalledWith("minicode://conversation?conversation_id=A", "复制深度链接"));
  expect(screen.queryByRole("menu")).toBeNull();
  expect(useAppStore.getState().shortcutBindings).toEqual(bindings);
});

it("uses U and a click to change only the title owner's read state with the displayed revision", async () => {
  useAppStore.setState(state => ({ conversations: state.conversations.map(thread => ({
    ...thread, hasUnreadTurn: false, readState: { revision: "before", firstUnread: null },
  })) }));
  mocks.send.mockResolvedValueOnce({ level: "success", data: { readState: { revision: "marked", firstUnread: { type: "threadStart" } } } })
    .mockResolvedValueOnce({ level: "success", data: { readState: { revision: "read", firstUnread: null } } });
  render(<ChatActionsButton title="Chat A" />);
  const trigger = screen.getByRole("button", { name: "Chat A" });
  fireEvent.click(trigger);
  const toggle = screen.getByRole("menuitem", { name: "标记为未读" });
  expect(toggle.querySelector(".mc-menu-shortcut")?.textContent).toBe("U");
  fireEvent.keyDown(toggle, { key: "u" });
  await waitFor(() => expect(useAppStore.getState().conversations.map(item => item.hasUnreadTurn)).toEqual([true, false]));
  expect(automaticReadHolds.has("A")).toBe(true);
  fireEvent.click(trigger);
  fireEvent.click(screen.getByRole("menuitem", { name: "标记为已读" }));
  await waitFor(() => expect(useAppStore.getState().conversations.map(item => item.hasUnreadTurn)).toEqual([false, false]));
  expect(automaticReadHolds.has("A")).toBe(false);
  expect(mocks.send.mock.calls).toEqual([
    [{ type: "conversation.read_state.set", conversation_id: "A", has_unread_turn: true, expected_revision: "before" }, "conversation.read_state.set"],
    [{ type: "conversation.read_state.set", conversation_id: "A", has_unread_turn: false, expected_revision: "marked" }, "conversation.read_state.set"],
  ]);
});

it("keeps a read conflict visible and excludes read controls from overflow and unavailable owners", async () => {
  useAppStore.setState(state => ({ conversations: [{ ...state.conversations[0], readState: { revision: "old", firstUnread: null } }] }));
  mocks.send.mockResolvedValueOnce({ level: "error", data: { reason: "readStateConflict" } });
  const view = render(<ChatActionsButton title="Chat A" />);
  fireEvent.click(screen.getByRole("button", { name: "Chat A" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "标记为未读" }));
  await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith("已读状态已变更，请先查看最新结果后再重试。", "error"));
  view.rerender(<ChatActionsButton />);
  open();
  expect(screen.queryByRole("menuitem", { name: /标记为/ })).toBeNull();
  open();
  view.rerender(<ChatActionsButton title="Chat A" />);
  act(() => useAppStore.setState(state => ({ conversations: [{ ...state.conversations[0], ephemeral: true }] })));
  fireEvent.click(screen.getByRole("button", { name: "Chat A" }));
  expect(screen.queryByRole("menuitem", { name: /标记为/ })).toBeNull();
  expect(mocks.send).toHaveBeenCalledTimes(1);
});

it("shows configured bindings and removes a cleared binding without changing the menu labels", () => {
  const bindings = { ...structuredClone(DEFAULT_SHORTCUT_BINDINGS), renameThread: ["Mod+Alt+Digit8"], copyDeeplink: [], copyConversationMarkdown: ["Alt+F8"], openThreadInNewWindow: ["Alt+F9"] };
  useAppStore.setState({ shortcutBindings: bindings });
  render(<ChatActionsButton />); open();
  expect(screen.getByRole("menuitem", { name: "重命名", exact: true }).textContent).toContain(formatShortcutForDisplay(bindings.renameThread));
  expect(screen.getByRole("menuitem", { name: "置顶", exact: true }).textContent).toContain(formatShortcutForDisplay(bindings.toggleThreadPin));
  expect(screen.getByRole("menuitem", { name: "归档", exact: true }).textContent).toContain(formatShortcutForDisplay(bindings.archiveThread));
  expect(screen.getByRole("menuitem", { name: "新建侧边聊天", exact: true }).textContent).toContain(formatShortcutForDisplay(bindings.openSideChat));
  openSubmenu(screen.getByRole("menuitem", { name: "复制", exact: true }));
  expect(screen.queryByRole("menuitem", { name: "复制会话 ID" })).toBeNull();
  expect(screen.getByRole("menuitem", { name: "复制为 Markdown", exact: true }).textContent).toContain(formatShortcutForDisplay(bindings.copyConversationMarkdown));
  expect(screen.getByRole("menuitem", { name: "复制深度链接", exact: true }).textContent).toBe("复制深度链接");
  expect(screen.getByRole("menuitem", { name: "复制工作目录", exact: true }).textContent).toContain(formatShortcutForDisplay(bindings.copyWorkingDirectory));
});

it("shows the real scheduled-task lookup state and retains the original lookup error", async () => {
  let reject!: (error: Error) => void;
  mocks.inventory.mockReturnValue(new Promise((_, fail) => { reject = fail; }));
  useAppStore.setState({ isStreaming: false });
  render(<ChatActionsButton />); open();
  expect(screen.getByRole("menuitem", { name: "正在加载定时任务…" })).toHaveProperty("disabled", true);
  expect(mocks.inventory).toHaveBeenCalledWith(expect.objectContaining({ id: "A", workspaceRoot: "C:/A" }));
  await act(async () => reject(new Error("scheduler store is unavailable")));
  const unavailable = screen.getByRole("menuitem", { name: "定时任务不可用" });
  expect(unavailable).toHaveProperty("disabled", true);
  expect(unavailable.title).toBe("scheduler store is unavailable");
});

it("opens a new heartbeat editor in the right panel for the captured chat", async () => {
  useAppStore.setState({ isStreaming: false, draft: "Keep the original main draft", settingsOpen: false });
  render(<ChatActionsButton />); open();
  fireEvent.click(await screen.findByRole("menuitem", { name: "添加计划任务…" }));
  expect(useAppStore.getState()).toMatchObject({ conversationId: "A", workingDirectory: "C:/A", settingsOpen: false,
    rightPanelOpen: true, rightStackTab: "automation:draft:A", draft: "Keep the original main draft" });
});

it("disables a new scheduled task for an actual in-progress turn and can still edit its paused heartbeat", async () => {
  useAppStore.setState({ messages: [{ id: "active-turn", role: "assistant", content: "Working", timestamp: 1,
    turnId: "turn-A", isStreaming: true }] });
  const view = render(<ChatActionsButton />); open();
  expect(await screen.findByRole("menuitem", { name: "添加计划任务…" })).toHaveProperty("disabled", true);
  view.unmount();
  const task: ScheduledTaskEntry = { id: "paused-A", name: "Check A", prompt: "Inspect A", schedule: "0 * * * *",
    enabled: false, permission_mode: "confirm", conversation_id: "A", kind: "heartbeat", workspace_root: "C:/A" };
  mocks.inventory.mockResolvedValue([task]);
  render(<ChatActionsButton />); open();
  const edit = await screen.findByRole("menuitem", { name: "编辑定时任务" });
  expect(edit).toHaveProperty("disabled", false);
  fireEvent.click(edit);
  expect(useAppStore.getState().rightStackTab).toBe("automation:paused-A");
});

it("keeps a title free of add, loading and error rows until its own heartbeat is found", async () => {
  useAppStore.setState({ appMode: "cowork", isStreaming: false, draft: "Keep the main draft",
    messages: [{ id: "done", role: "assistant", content: "Done", timestamp: 1, turnId: "turn-A", terminalStatus: "completed" }] });
  const task: ScheduledTaskEntry = { id: "title-A", name: "Check A", prompt: "Inspect A", schedule: "0 * * * *",
    enabled: false, permission_mode: "confirm", conversation_id: "A", kind: "heartbeat", workspace_root: "C:/A" };
  mocks.inventory.mockResolvedValueOnce([{ ...task, id: "cron", kind: "cron" }, { ...task, id: "other", conversation_id: "B" }])
    .mockRejectedValueOnce(new Error("Offline")).mockResolvedValueOnce([task]);
  render(<ChatActionsButton title="Chat A" />);
  const trigger = screen.getByRole("button", { name: "Chat A", exact: true });
  const taskRow = () => screen.queryByRole("menuitem", { name: /计划任务|定时任务/ });
  for (let attempt = 0; attempt < 2; attempt++) {
    await act(async () => { fireEvent.click(trigger); });
    expect(mocks.inventory).toHaveBeenCalledTimes(attempt + 1);
    expect(screen.getByRole("menuitem", { name: "重命名" })).toBeTruthy();
    expect(taskRow()).toBeNull();
    fireEvent.click(trigger);
  }
  fireEvent.click(trigger);
  expect(taskRow()).toBeNull();
  const edit = await screen.findByRole("menuitem", { name: "编辑定时任务" });
  expect(edit).toHaveProperty("disabled", false);
  fireEvent.click(edit);
  expect(useAppStore.getState()).toMatchObject({ conversationId: "A", rightStackTab: "automation:title-A", draft: "Keep the main draft" });
});

it("does not request a local heartbeat inventory for a remote chat", () => {
  useAppStore.setState({ conversations: [{ id: "A", title: "Remote A", workspaceRoot: "C:/A", updatedAt: "today", environment: "remote" }] });
  render(<ChatActionsButton />); open();
  expect(mocks.inventory).not.toHaveBeenCalled();
  expect(screen.queryByRole("menuitem", { name: /定时任务/ })).toBeNull();
});

it("keeps the accessible full title and displays a bottom hint only when the text is clipped", async () => {
  const title = "Long title ".repeat(30).trim();
  render(<ChatActionsButton title={title} projectName="Project A" />);
  const trigger = screen.getByRole("button", { name: title, exact: true });
  const label = trigger.querySelector(".mc-header-thread-title-text")!;
  Object.defineProperties(label, { clientWidth: { value: 100 }, scrollWidth: { value: 480 } });
  fireEvent.pointerOver(label, { pointerType: "mouse" });
  expect((await screen.findByRole("tooltip")).textContent).toBe(title);
  fireEvent.click(trigger);
  expect(screen.queryByRole("tooltip")).toBeNull();
  expect(screen.getByRole("menu", { name: title })).toBeTruthy();
});

it("offers only read actions when the selected owner is already archived", () => {
  useAppStore.setState(state => ({ appMode: "cowork", conversations: [{ ...state.conversations[0], archived: true }] }));
  render(<ChatActionsButton title="Chat A" />);
  fireEvent.click(screen.getByRole("button", { name: "Chat A" }));
  expect(screen.getByRole("menuitem", { name: "复制" })).toBeTruthy();
  expect(screen.queryByRole("menuitem", { name: /重命名|归档|删除|置顶|继续|定时任务/ })).toBeNull();
  expect(mocks.inventory).not.toHaveBeenCalled();
  expect(mocks.send).not.toHaveBeenCalled();
});

it("keeps the title menu on its captured owner and closes it when navigation starts", async () => {
  render(<ChatActionsButton title="Chat A" projectName="Project A" />);
  const trigger = screen.getByRole("button", { name: "Chat A", exact: true });
  fireEvent.click(trigger);
  expect(await screen.findByRole("menuitem", { name: "重命名" })).toBeTruthy();
  act(() => useAppStore.setState({ pendingConversationSwitchId: "B" }));
  expect(screen.queryByRole("menu")).toBeNull();
  expect(trigger).toHaveProperty("disabled", true);
  expect(mocks.send).not.toHaveBeenCalled();
});

it("renames through the title menu while preserving the caller's draft", async () => {
  useAppStore.setState({ draft: "Keep title-menu draft" });
  mocks.prompt.mockResolvedValue("Renamed A");
  render(<ChatActionsButton title="Chat A" />);
  fireEvent.click(screen.getByRole("button", { name: "Chat A", exact: true }));
  fireEvent.click(await screen.findByRole("menuitem", { name: "重命名" }));
  await waitFor(() => expect(mocks.send).toHaveBeenCalledWith({ type: "conversation.rename", conversation_id: "A", title: "Renamed A" }, "conversation.rename"));
  expect(useAppStore.getState().draft).toBe("Keep title-menu draft");
});

it("keeps scheduled-task slot reserved on resuming conversation so delete never shifts into archive", async () => {
  mocks.confirm.mockResolvedValue(false);
  useAppStore.setState({
    isStreaming: false,
    conversationHydration: { A: { isHydrating: true } },
    messages: [{ id: "a-user", role: "user", content: "Resume A", timestamp: 1 }],
  });
  render(<ChatActionsButton />);
  open();
  const loadingItem = screen.getByRole("menuitem", { name: "正在加载定时任务…" });
  expect(loadingItem).toHaveProperty("disabled", true);
  const initialOrder = Array.from(screen.getAllByRole("menuitem"), item => item.textContent);

  act(() => {
    useAppStore.setState({
      conversationHydration: { A: { isHydrating: false } },
      messages: [
        { id: "a-user", role: "user", content: "Resume A", timestamp: 1 },
        { id: "a-asst", role: "assistant", content: "Resumed", turnId: "turn-A", terminalStatus: "completed", timestamp: 2 },
      ],
    });
  });
  const readyItem = await screen.findByRole("menuitem", { name: "添加计划任务…" });
  expect(readyItem).toHaveProperty("disabled", false);
  const updatedOrder = Array.from(screen.getAllByRole("menuitem"), item => item.textContent);
  expect(updatedOrder).toHaveLength(initialOrder.length);
  expect(updatedOrder.indexOf("归档")).toBe(initialOrder.indexOf("归档"));
  expect(updatedOrder.indexOf("删除")).toBe(initialOrder.indexOf("删除"));

  fireEvent.click(screen.getByRole("menuitem", { name: "删除" }));
  await waitFor(() => expect(mocks.confirm).toHaveBeenCalledTimes(1));
  expect(mocks.send).not.toHaveBeenCalled();
});

it("exposes menu aria-label and renders the upstream trash-light-16 delete icon", () => {
  const view = render(<ChatActionsButton />);
  open();
  expect(screen.getByRole("menu", { name: "聊天操作" })).toBeTruthy();
  const deleteItem = screen.getByRole("menuitem", { name: "删除" });
  const deleteSvg = deleteItem.querySelector("svg");
  expect(deleteSvg?.getAttribute("viewBox")).toBe("0 0 16 16");
  const deletePaths = Array.from(deleteSvg?.querySelectorAll("path") ?? [], (el) => el.getAttribute("d") ?? "").join(" ");
  expect(deletePaths).toContain("M8 1.25c1.6625");
  view.unmount();

  render(<ChatActionsButton title="Chat A" />);
  fireEvent.click(screen.getByRole("button", { name: "Chat A", exact: true }));
  expect(screen.getByRole("menu", { name: "Chat A" })).toBeTruthy();
});

it("blocks stationary click on shifted archive item when dynamic item inserts above delete", async () => {
  useAppStore.setState({
    isStreaming: false,
    conversationHydration: { A: { isHydrating: false } },
    messages: [
      { id: "a-user", role: "user", content: "Inspect A", timestamp: 1 },
      { id: "a-asst", role: "assistant", content: "Partial", turnId: "turn-A", timestamp: 2 },
    ],
  });
  render(<ChatActionsButton />);
  open();
  expect(screen.queryByRole("menuitem", { name: /定时任务/ })).toBeNull();
  const deleteItem = screen.getByRole("menuitem", { name: "删除" });
  fireEvent.mouseEnter(deleteItem, { clientX: 50, clientY: 160 });

  act(() => {
    useAppStore.setState({
      messages: [
        { id: "a-user", role: "user", content: "Inspect A", timestamp: 1 },
        { id: "a-asst", role: "assistant", content: "Done", turnId: "turn-A", terminalStatus: "completed", timestamp: 2 },
      ],
    });
  });
  await screen.findByRole("menuitem", { name: "添加计划任务…" });
  const archiveItem = screen.getByRole("menuitem", { name: "归档" });
  fireEvent.pointerDown(archiveItem, { clientX: 50, clientY: 160 });
  fireEvent.mouseDown(archiveItem, { clientX: 50, clientY: 160 });
  fireEvent.click(archiveItem, { clientX: 50, clientY: 160 });

  expect(mocks.send).not.toHaveBeenCalled();
  expect(mocks.confirm).not.toHaveBeenCalled();
});

it("reports the title's failed unread request and releases automatic acknowledgement", async () => {
  useAppStore.setState(state => ({ conversations: [{ ...state.conversations[0], readState: { revision: "owned", firstUnread: null } }] }));
  mocks.send.mockResolvedValueOnce({ level: "error", message: "Thread read state unavailable" });
  render(<ChatActionsButton title="Chat A" />);
  fireEvent.click(screen.getByRole("button", { name: "Chat A" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "标记为未读" }));
  await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith("无法将聊天标记为未读", "error"));
  expect(automaticReadHolds.has("A")).toBe(false);
});
