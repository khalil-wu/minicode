/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAppStore } from "../stores";
import { handleSessionEvent } from "../chat/session-events";
import type { ServerEvent } from "../protocol/events";
import { ConversationsTab } from "./ConversationsTab";
import { pushToast } from "../overlays/ToastContainer";
import { notifyPinnedContentTabsChanged } from "./pinned-content-tabs";

const mocks = vi.hoisted(() => ({ send: vi.fn(), desktop: vi.fn(), switch: vi.fn(async () => true) }));
vi.mock("../protocol/ws-outbox", () => ({ sendClientCommand: vi.fn(() => true), sendClientCommandAwaitResult: mocks.send,
  commandResultSucceeded: (event: { level: string }) => !["error", "failed"].includes(event.level) }));
vi.mock("../desktop/runtime", () => ({ desktop: mocks.desktop, isDesktop: () => false, revealPath: vi.fn() }));
vi.mock("../workspace/open-workspace-folder", () => ({ openWorkspaceFolder: vi.fn() }));
vi.mock("../overlays/ToastContainer", () => ({ pushToast: vi.fn() }));

const records = ["Alpha", "Bravo", "Charlie"].map((title, index) => ({ id: title.toLowerCase(), title, pinned: true,
  pinned_at: `2026-10-15T00:00:0${index}Z`, updated_at: `2026-10-15T00:00:0${index}Z`, workspace_root: "C:/Original", execution_cwd: "C:/Original",
  has_unread_turn: title === "Alpha" }));
let revision = 0;
const publish = (identifiers = ["alpha", "bravo", "charlie"], mode: "manual" | "updated_at" = "manual") => act(() => {
  handleSessionEvent({ type: "conversation.list", inventory_instance_id: "b".repeat(32), inventory_revision: ++revision,
    active_conversation_id: "reader", conversation_id: "reader", pinned_conversation_ids: identifiers, pinned_sort_mode: mode,
    conversations: [...records, { id: "reader", title: "Original reader", updated_at: "2026-10-15", workspace_root: "C:/Original" }],
  } as ServerEvent, { textStreamBuffer: { push: vi.fn(), flush: vi.fn(), destroy: vi.fn() }, thinkingStreamBuffer: { push: vi.fn(), flush: vi.fn(), destroy: vi.fn() } });
});
const shownIds = () => [...screen.getByRole("region", { name: "置顶" }).querySelectorAll("[data-pinned-sortable-id]")].map(row => row.getAttribute("data-pinned-sortable-id"));
const primaryButton = (title: string) => within(screen.getByRole("region", { name: "置顶" })).getByText(title).closest("button")!;
beforeEach(() => {
  mocks.desktop.mockReset();
  revision = 0; mocks.send.mockReset().mockImplementation(async (command: { type: string }) => ({ type: "command.result", command: command.type, level: "success", message: "", data: {} }));
  mocks.switch.mockClear(); vi.mocked(pushToast).mockClear(); localStorage.removeItem("minicode.sidebar.conversations.state");
  useAppStore.setState({ conversationId: "reader", pendingConversationSwitchId: null, pendingConversationCreateId: null, appMode: "cowork",
    requestConversationSwitch: mocks.switch, workingDirectory: "C:/Original", isConnected: false, isStreaming: false, conversationStreaming: {},
    conversations: [], conversationInventoryInstanceId: null, conversationInventoryRevision: 0, pinnedConversationIds: [], pinnedConversationSortMode: "manual",
    draft: "Original reader draft", messages: [], conversationMessages: {}, conversationWorkbenchStates: {}, attachments: [],
    pendingApproval: null, approvalQueue: [], pendingAskUser: null, askUserQueue: [], pendingDiffReview: null, diffReviewQueue: [], runtimeSession: null,
    recentWorkspaces: [{ path: "C:/Original", name: "Original", projectType: "unknown", lastOpened: 1 }],
  }); publish();
});
afterEach(() => { cleanup(); localStorage.removeItem("minicode.sidebar.activityOptions"); localStorage.removeItem("minicode:right-panel-tabs:v1"); notifyPinnedContentTabsChanged(); });

it("keeps cached pins visible without offering a stale sort or new chat until inventory arrives", () => {
  useAppStore.setState({ conversationInventoryInstanceId: null, conversationInventoryRevision: 0, isConnected: true });
  render(<ConversationsTab conversationId="reader" onSetConfirmDialog={vi.fn()} />);
  expect(shownIds()).toEqual(["alpha", "bravo", "charlie"]);
  const heading = screen.getByRole("button", { name: "置顶", expanded: true });
  fireEvent.contextMenu(heading);
  expect(screen.queryByRole("menu")).toBeNull();
  expect(screen.queryByRole("button", { name: "置顶选项" })).toBeNull();
  expect(screen.queryByRole("button", { name: "New chat in Pinned" })).toBeNull();
  publish(undefined, "updated_at");
  expect(screen.getByRole("button", { name: "New chat in Pinned" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "置顶选项" }));
  expect(screen.getByRole("menuitemradio", { name: "最近更新" }).getAttribute("aria-checked")).toBe("true");
});

it("uses the Pinned title menu at the pointer and restores the toggle on Escape without a desktop host", async () => {
  render(<ConversationsTab conversationId="reader" onSetConfirmDialog={vi.fn()} />);
  const heading = screen.getByRole("button", { name: "置顶", expanded: true });
  fireEvent.contextMenu(heading.querySelector("span")!, { clientX: 64, clientY: 218 });
  const menu = screen.getByRole("menu", { name: "置顶选项" });
  expect(within(menu).getAllByRole("menuitemradio")).toHaveLength(2);
  fireEvent.keyDown(menu, { key: "Escape" });
  expect(document.activeElement).toBe(heading);
  expect(mocks.send).not.toHaveBeenCalled();
  fireEvent.contextMenu(heading);
  fireEvent.click(screen.getByRole("menuitemradio", { name: "最近更新" }));
  await waitFor(() => expect(mocks.send).toHaveBeenCalledExactlyOnceWith(
    { type: "sidebar.sort.set", scope: "pinned", mode: "updated_at" }, "sidebar.sort.set", expect.anything()));
  expect(heading.getAttribute("aria-expanded")).toBe("true");
});

it("uses native radios on a title context click and discards a cancelled or detached menu reply", async () => {
  let finish!: (id: string | null) => void;
  const show = vi.fn(() => new Promise<string | null>(resolve => { finish = resolve; }));
  mocks.desktop.mockReturnValue({ menu: { showContextMenu: show } });
  const { unmount } = render(<ConversationsTab conversationId="reader" onSetConfirmDialog={vi.fn()} />);
  const heading = screen.getByRole("button", { name: "置顶", expanded: true });
  const trigger = screen.getByRole("button", { name: "置顶选项" });
  await act(async () => { fireEvent.contextMenu(heading, { clientX: 52, clientY: 179 }); });
  expect(show).toHaveBeenCalledExactlyOnceWith([
    expect.objectContaining({ label: "最近更新", type: "radio", checked: false }),
    expect.objectContaining({ label: "手动排序", type: "radio", checked: true }),
  ], { x: 52, y: 179 });
  expect(screen.queryByRole("menu")).toBeNull();
  await act(async () => finish(null));
  expect(mocks.send).not.toHaveBeenCalled();
  await act(async () => { fireEvent.keyDown(trigger, { key: "F10", shiftKey: true }); });
  expect(show).toHaveBeenCalledTimes(2);
  await act(async () => finish(show.mock.calls[1][0][0].id));
  expect(mocks.send).toHaveBeenCalledExactlyOnceWith(
    { type: "sidebar.sort.set", scope: "pinned", mode: "updated_at" }, "sidebar.sort.set", expect.anything());
  await act(async () => { fireEvent.contextMenu(trigger, { clientX: 188, clientY: 97 }); });
  expect(show).toHaveBeenCalledTimes(3);
  unmount();
  await act(async () => finish(show.mock.calls[2][0][1].id));
  expect(mocks.send).toHaveBeenCalledOnce();
});

it("opens the end-aligned Pinned menu directly, keeps manual slots and leaves ordinary sorting alone", async () => {
  const sidebar = useAppStore.getState().sidebarOrder;
  render(<ConversationsTab conversationId="reader" onSetConfirmDialog={vi.fn()} />);
  const trigger = screen.getByRole("button", { name: "置顶选项" });
  fireEvent.keyDown(trigger, { key: "ArrowUp" });
  const menu = within(screen.getByRole("menu", { name: "置顶选项" }));
  expect(menu.queryByRole("menuitem")).toBeNull();
  const [updated, manual] = menu.getAllByRole("menuitemradio");
  expect([updated.textContent, manual.textContent]).toEqual(["最近更新", "手动排序"]);
  expect(manual.getAttribute("aria-checked")).toBe("true");
  await waitFor(() => expect(document.activeElement).toBe(manual));
  fireEvent.keyDown(manual, { key: "Escape" });
  expect(screen.queryByRole("menu")).toBeNull();
  expect(mocks.send).not.toHaveBeenCalled();
  fireEvent.click(trigger);
  fireEvent.click(screen.getByRole("menuitemradio", { name: "最近更新" }));
  await waitFor(() => expect(mocks.send).toHaveBeenCalledExactlyOnceWith(
    { type: "sidebar.sort.set", scope: "pinned", mode: "updated_at" }, "sidebar.sort.set", expect.anything()));
  publish(["bravo", "alpha", "charlie"], "updated_at");
  expect(shownIds()).toEqual(["charlie", "bravo", "alpha"]);
  fireEvent.click(trigger);
  expect(screen.getByRole("menuitemradio", { name: "最近更新" }).getAttribute("aria-checked")).toBe("true");
  fireEvent.click(screen.getByRole("menuitemradio", { name: "手动排序" }));
  expect(mocks.send).toHaveBeenLastCalledWith({ type: "sidebar.sort.set", scope: "pinned", mode: "manual" }, "sidebar.sort.set", expect.anything());
  publish(["bravo", "alpha", "charlie"]);
  expect(shownIds()).toEqual(["bravo", "alpha", "charlie"]);
  expect(useAppStore.getState().sidebarOrder).toBe(sidebar);
  expect(useAppStore.getState().draft).toBe("Original reader draft");
});

it("keeps the current pin order after a rejected sort and allows retry from the collapsed heading", async () => {
  mocks.send.mockResolvedValueOnce({ type: "command.result", level: "error", message: "Sort rejected" });
  render(<ConversationsTab conversationId="reader" onSetConfirmDialog={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", { name: "置顶", expanded: true }));
  const trigger = screen.getByRole("button", { name: "置顶选项" });
  fireEvent.click(trigger);
  fireEvent.click(screen.getByRole("menuitemradio", { name: "最近更新" }));
  await waitFor(() => expect(pushToast).toHaveBeenCalledWith("Sort rejected", "error", 6000));
  fireEvent.click(trigger);
  expect(screen.getByRole("menuitemradio", { name: "手动排序" }).getAttribute("aria-checked")).toBe("true");
  fireEvent.click(screen.getByRole("menuitemradio", { name: "最近更新" }));
  expect(mocks.send).toHaveBeenCalledTimes(2);
  expect(screen.getByRole("button", { name: "置顶", expanded: false })).toBeTruthy();
});

it("only offers new chat on a file-only Pinned heading and keeps it separate from activity options", () => {
  const onNavigate = vi.fn();
  const owner = { scopeId: "conversation:reader", conversationId: "reader", executionCwd: "C:/Original", browserRoot: "C:/Original" };
  const start = vi.spyOn(useAppStore.getState(), "startConversationDraft").mockReturnValue("draft-id");
  try {
    useAppStore.setState({ conversations: [], workspaceFileTabs: [] });
    const id = useAppStore.getState().openWorkspaceFileTab(owner, "reference.ts");
    useAppStore.getState().pinWorkspaceFileTab(id, true);
    const props = { conversationId: "reader", onNavigate, onSetConfirmDialog: vi.fn() };
    const { rerender } = render(<ConversationsTab {...props} />);
    expect(screen.queryByRole("button", { name: "置顶选项" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "New chat in Pinned" }));
    expect(start).toHaveBeenCalledExactlyOnceWith({ bindWorkspace: false, appMode: "cowork", sidebarSectionId: "pinned" });
    expect(onNavigate).toHaveBeenCalledOnce();
    expect(mocks.send).not.toHaveBeenCalled();
    rerender(<ConversationsTab {...props} activityView />);
    expect(screen.queryByRole("button", { name: "New chat in Pinned" })).toBeNull();
  } finally {
    start.mockRestore();
    useAppStore.setState({ workspaceFileTabs: [] });
  }
});

it("actual Source Alt-Up gesture routes only global pinned order and authoritative inventory keeps unread and draft", async () => {
  const originalAttachments = useAppStore.getState().attachments;
  render(<ConversationsTab conversationId="reader" onSetConfirmDialog={vi.fn()} />);
  const primary = primaryButton("Bravo"); primary.focus(); fireEvent.keyDown(primary, { key: "ArrowUp", altKey: true });
  await waitFor(() => expect(mocks.send).toHaveBeenCalledExactlyOnceWith({ type: "conversation.pin.reorder", moved_conversation_id: "bravo",
    before_conversation_id: "alpha", visible_conversation_ids: ["alpha", "bravo", "charlie"] }, "conversation.pin.reorder", expect.anything()));
  publish(["bravo", "alpha", "charlie"]);
  expect(shownIds()).toEqual(["bravo", "alpha", "charlie"]);
  expect(mocks.switch).not.toHaveBeenCalled();
  expect(useAppStore.getState()).toMatchObject({ conversationId: "reader", workingDirectory: "C:/Original", draft: "Original reader draft" });
  expect(useAppStore.getState().conversations.find(record => record.id === "alpha")?.hasUnreadTurn).toBe(true);
  expect(useAppStore.getState().conversations.find(record => record.id === "alpha")?.pinnedAt).toBe(records[0].pinned_at);
  expect(useAppStore.getState().attachments).toBe(originalAttachments);
  expect(screen.getByRole("region", { name: "工作区 Original" }).querySelector("[data-pinned-sortable-id]")).toBeNull();
});

it("a Source move from recency order records the actual visible order and then becomes manual", async () => {
  publish(["alpha", "bravo", "charlie"], "updated_at");
  render(<ConversationsTab conversationId="reader" onSetConfirmDialog={vi.fn()} />);
  expect(shownIds()).toEqual(["charlie", "bravo", "alpha"]);
  const primary = primaryButton("Charlie"); primary.focus(); fireEvent.keyDown(primary, { key: "ArrowDown", altKey: true });
  await waitFor(() => expect(mocks.send).toHaveBeenCalledWith(expect.objectContaining({ moved_conversation_id: "charlie", before_conversation_id: "alpha",
    visible_conversation_ids: ["charlie", "bravo", "alpha"] }), "conversation.pin.reorder", expect.anything()));
  publish(["bravo", "charlie", "alpha"], "manual");
  expect(shownIds()).toEqual(["bravo", "charlie", "alpha"]);
  expect(useAppStore.getState().pinnedConversationSortMode).toBe("manual");
});

it("a rejected real reorder restores canonical order and never mutates the reader or unread flag", async () => {
  mocks.send.mockResolvedValue({ type: "command.result", command: "conversation.pin.reorder", level: "error", message: "Pinned membership changed", data: {} });
  render(<ConversationsTab conversationId="reader" onSetConfirmDialog={vi.fn()} />);
  const primary = primaryButton("Bravo"); primary.focus(); fireEvent.keyDown(primary, { key: "ArrowUp", altKey: true });
  await waitFor(() => expect(pushToast).toHaveBeenCalledWith("Pinned membership changed", "error", 6000));
  expect(shownIds()).toEqual(["alpha", "bravo", "charlie"]);
  expect(useAppStore.getState().draft).toBe("Original reader draft");
  expect(useAppStore.getState().conversations.find(record => record.id === "alpha")?.hasUnreadTurn).toBe(true);
});

it("older order snapshots cannot replace the current canonical ordering", () => {
  publish(["charlie", "alpha", "bravo"]);
  const latest = useAppStore.getState().conversationInventoryRevision;
  revision = latest - 2; publish(["alpha", "bravo", "charlie"]);
  expect(useAppStore.getState().pinnedConversationIds).toEqual(["charlie", "alpha", "bravo"]);
});

it("activity honors the same pinned order and sends only visible pinned chats to the shared reorder command", async () => {
  localStorage.setItem("minicode.sidebar.activityOptions", JSON.stringify({ pinned: true }));
  publish(["bravo", "alpha", "charlie"]);
  const { conversations } = useAppStore.getState();
  useAppStore.setState({ conversations: conversations.map(item => item.id === "alpha" ? { ...item, threadSource: "automation" } : item) });
  const props = { conversationId: "reader", onSetConfirmDialog: vi.fn() };
  const { rerender } = render(<ConversationsTab {...props} activityView />);
  const pinned = within(screen.getByRole("region", { name: "置顶" }));
  expect(pinned.getAllByRole("listitem").map(row => row.dataset.pinnedSortableId)).toEqual(["bravo", "charlie"]);
  expect(screen.queryByText("Alpha")).toBeNull();
  const primary = pinned.getByText("Charlie").closest("button")!;
  primary.focus(); fireEvent.keyDown(primary, { key: "ArrowUp", altKey: true });
  await waitFor(() => expect(mocks.send).toHaveBeenCalledExactlyOnceWith({ type: "conversation.pin.reorder", moved_conversation_id: "charlie",
    before_conversation_id: "bravo", visible_conversation_ids: ["bravo", "charlie"] }, "conversation.pin.reorder", expect.anything()));
  publish(["charlie", "alpha", "bravo"]);
  expect(pinned.getAllByRole("listitem").map(row => row.dataset.pinnedSortableId)).toEqual(["charlie", "alpha", "bravo"]);
  rerender(<ConversationsTab {...props} />);
  expect(shownIds()).toEqual(["charlie", "alpha", "bravo"]);
  expect(mocks.switch).not.toHaveBeenCalled();
  expect(useAppStore.getState().draft).toBe("Original reader draft");
});

it("collapsing pins in activity frees their page slots and shares the disclosure with the ordinary sidebar", () => {
  localStorage.setItem("minicode.sidebar.activityOptions", JSON.stringify({ pinned: true }));
  const updatedAt = new Date().toISOString();
  useAppStore.setState({ conversations: [...useAppStore.getState().conversations.filter(item => item.pinned),
    ...Array.from({ length: 10 }, (_, i) => ({ id: "recent-" + i, title: "Recent " + i, updatedAt, hasUnreadTurn: i === 0 }))] });
  const props = { conversationId: "reader", onSetConfirmDialog: vi.fn() };
  const { container, rerender } = render(<ConversationsTab {...props} activityView />);
  const visibleRows = (name: string) => screen.getByRole("region", { name }).querySelectorAll('[data-session-row="true"]');
  expect(visibleRows("优先事项")).toHaveLength(1);
  expect(visibleRows("置顶")).toHaveLength(3);
  expect(visibleRows("今天")).toHaveLength(6);
  expect(container.querySelector(".mc-sidebar-activity-next")).toBeTruthy();
  const pinned = screen.getByRole("region", { name: "置顶" });
  expect(pinned.getAttribute("data-app-action-sidebar-section-heading")).toBe("Pinned");
  expect(screen.getByRole("region", { name: "今天" }).hasAttribute("data-app-action-sidebar-section")).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "置顶", expanded: true }));
  expect(pinned.getAttribute("data-app-action-sidebar-section-collapsed")).toBe("true");
  expect(visibleRows("置顶")).toHaveLength(0);
  expect(visibleRows("今天")).toHaveLength(9);
  expect(container.querySelector(".mc-sidebar-activity-next")).toBeNull();
  rerender(<ConversationsTab {...props} />);
  fireEvent.click(screen.getByRole("button", { name: "置顶", expanded: false }));
  rerender(<ConversationsTab {...props} activityView />);
  expect(visibleRows("置顶")).toHaveLength(3);
  expect(visibleRows("今天")).toHaveLength(6);
});

it("renders persisted pinned content tabs in the pinned section", () => {
  localStorage.setItem("minicode:right-panel-tabs:v1", JSON.stringify({
    reader: {
      tabs: ["tasks"], order: [], active: "tasks",
      pins: [{ key: "diff", panel: "diff", title: "变更", routePath: "diff", tabKind: "diff", scope: "reader", conversationId: "reader", order: 1 }],
    },
  }));
  notifyPinnedContentTabsChanged();
  render(<ConversationsTab conversationId="reader" onSetConfirmDialog={vi.fn()} />);
  const pinned = within(screen.getByRole("region", { name: "置顶" }));
  const row = pinned.getByRole("button", { name: "变更" });
  expect(row.closest("[data-pinned-content-tab-id]")?.getAttribute("data-pinned-content-tab-kind")).toBe("diff");
  expect(pinned.getByRole("button", { name: "取消置顶标签页" })).toBeTruthy();
});

it("keeps a file-only pinned section available in activity and releases it after unpinning", () => {
  localStorage.setItem("minicode.sidebar.activityOptions", JSON.stringify({ pinned: true, priority: false }));
  useAppStore.setState({ conversations: [], workspaceFileTabs: [] });
  const owner = { scopeId: "conversation:reader", conversationId: "reader", executionCwd: "C:/Original", browserRoot: "C:/Original" };
  const id = useAppStore.getState().openWorkspaceFileTab(owner, "reference.ts");
  useAppStore.getState().pinWorkspaceFileTab(id, true);
  useAppStore.getState().closeWorkspaceFileTab(id);
  render(<ConversationsTab conversationId="reader" onSetConfirmDialog={vi.fn()} activityView />);
  const options = screen.getByRole("button", { name: "活动视图选项" });
  const pinned = within(screen.getByRole("region", { name: "置顶" }));
  const file = pinned.getByRole("button", { name: "reference.ts" });
  fireEvent.click(file);
  expect(useAppStore.getState().workspaceFileTabs).toEqual([expect.objectContaining({ id, owner, open: true, pinned: true })]);
  fireEvent.contextMenu(file);
  fireEvent.click(screen.getByRole("menuitem", { name: "从侧边栏取消置顶" }));
  expect(screen.queryByRole("region", { name: "置顶" })).toBeNull();
  expect(within(screen.getByRole("region", { name: "今天" })).getByRole("button", { name: "活动视图选项" })).toBe(options);
  expect(useAppStore.getState().workspaceFileTabs).toEqual([expect.objectContaining({ id, owner, open: true, pinned: false })]);
  expect(useAppStore.getState().draft).toBe("Original reader draft");
});
