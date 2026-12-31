/* @vitest-environment jsdom */
import { loadConversationMenu } from "./ConversationMenu";

beforeAll(async () => { await loadConversationMenu(); });

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { useAppStore } from "../stores";
import { handleSessionEvent } from "../chat/session-events";
import type { ConversationSummaryPayload, ServerEvent, SidebarOrderPayload } from "../protocol/events";
import type { SidebarSection } from "../protocol/thread-metadata";
import { ConversationsTab } from "./ConversationsTab";

const mocks = vi.hoisted(() => ({
  send: vi.fn(),
  fetch: vi.fn(),
  desktop: vi.fn(),
  pin: vi.fn(),
  saveProject: vi.fn(),
  sessionId: "sidebar-alignment-session",
  sections: [] as SidebarSection[],
}));

vi.mock("../hooks/useWebSocket", () => ({ getWebSocket: () => ({ sessionId: mocks.sessionId }) }));
vi.mock("../desktop/runtime", () => ({ isDesktop: () => false, desktop: mocks.desktop, runtime: () => undefined, revealPath: vi.fn(), openExternal: vi.fn() }));
vi.mock("../overlays/ToastContainer", () => ({ pushToast: vi.fn() }));
vi.mock("../workspace/open-workspace-folder", () => ({ openWorkspaceFolder: vi.fn() }));
vi.mock("../protocol/api", async importOriginal => ({
  ...await importOriginal<object>(),
  apiBase: () => "http://owning-host", fetchWithTimeout: mocks.fetch, authHeaders: (headers: object) => headers,
}));
vi.mock("../protocol/ws-outbox", () => ({
  LONG_COMMAND_RESULT_TIMEOUT_MS: 600_000,
  sendClientCommand: vi.fn(() => true),
  sendClientCommandAwaitResult: mocks.send,
  sendConversationDeleteCommand: vi.fn(async () => true),
  commandResultSucceeded: (event: { level?: string }) => !["error", "failed"].includes(String(event.level || "")),
}));
vi.mock("../lib/project-pin", async importOriginal => ({
  ...await importOriginal<object>(),
  setProjectPinned: mocks.pin,
}));
vi.mock("../lib/project-registry", async importOriginal => ({
  ...await importOriginal<object>(),
  saveProject: mocks.saveProject,
}));

const response = (payload: unknown) => new Response(JSON.stringify(payload), { headers: { "Content-Type": "application/json" } });

let revision = 0;
function publish(conversations: ConversationSummaryPayload[], order: Partial<SidebarOrderPayload> = {}) {
  act(() => {
    handleSessionEvent({
      type: "conversation.list",
      inventory_instance_id: "c".repeat(32),
      inventory_revision: ++revision,
      active_conversation_id: conversations[0]?.id ?? null,
      conversation_id: conversations[0]?.id ?? null,
      pinned_conversation_ids: conversations.filter(item => item.pinned).map(item => item.id),
      pinned_sort_mode: "manual",
      sidebar_order: {
        revision: ++revision,
        sort_mode: order.chat_sort_mode ?? "updated_at",
        chat_sort_mode: "updated_at",
        project_sort_mode: "updated_at",
        section_sort_modes: {},
        project_order: ["c:/alpha"],
        project_thread_orders: { "c:/alpha": conversations.filter(item => item.workspace_root === "C:/Alpha").map(item => item.id) },
        recent_thread_ids: conversations.filter(item => !item.workspace_root).map(item => item.id),
        ...order,
      },
      conversations,
    } as ServerEvent, {
      textStreamBuffer: { push: vi.fn(), flush: vi.fn(), destroy: vi.fn() },
      thinkingStreamBuffer: { push: vi.fn(), flush: vi.fn(), destroy: vi.fn() },
    });
  });
}

const projectRecords = (): ConversationSummaryPayload[] => [
  { id: "alpha", title: "Alpha chat", workspace_root: "C:/Alpha", updated_at: "2026-10-01T00:00:00Z" },
  { id: "bravo", title: "Bravo chat", workspace_root: "C:/Alpha", updated_at: "2026-10-03T00:00:00Z" },
  { id: "charlie", title: "Charlie chat", workspace_root: "C:/Alpha", updated_at: "2026-10-02T00:00:00Z" },
];

const recentRecords = (): ConversationSummaryPayload[] => [
  { id: "r1", title: "Recent one", updated_at: "2026-10-04T00:00:00Z" },
  { id: "r2", title: "Recent two", updated_at: "2026-10-05T00:00:00Z" },
  { id: "r3", title: "Recent three", updated_at: "2026-10-06T00:00:00Z" },
];

const projectRegion = () => screen.getByRole("region", { name: "工作区 Alpha" });
const recentRegion = () => screen.getByRole("region", { name: "最近" });
const rowTitles = (region: HTMLElement) => [...region.querySelectorAll("[data-session-row]")]
  .map(row => row.querySelector("button")!.textContent!.trim());

const openSectionMenu = () => {
  const group = screen.getByRole("region", { name: "Source section" });
  fireEvent.click(within(group).getByRole("button", { name: "Source section 的选项" }));
  return screen.getByRole("menu");
};

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  revision = 0;
  mocks.sections = [];
  mocks.desktop.mockReturnValue(undefined);
  mocks.pin.mockReset();
  mocks.saveProject.mockReset().mockResolvedValue({ path: "/tmp/alpha", name: "Renamed" });
  mocks.send.mockReset().mockImplementation(async (command: { type: string }) => ({
    type: "command.result", command: command.type, level: "success", message: "", data: {},
  }));
  mocks.fetch.mockImplementation(async (url: URL) => {
    if (url.pathname === "/api/thread-metadata/sections") return response({ sections: mocks.sections });
    throw new Error(`Unexpected request ${url}`);
  });
  localStorage.setItem("minicode.sidebar.showProjectChatsInRecents", "false");
  localStorage.removeItem("minicode.sidebar.organizeMode");
  localStorage.removeItem("minicode.sidebar.conversations.state");
  useAppStore.setState({
    appMode: "cowork",
    conversationId: "r1",
    pendingConversationSwitchId: null,
    pendingConversationCreateId: null,
    conversations: [],
    conversationInventoryInstanceId: null,
    conversationInventoryRevision: 0,
    conversationMessages: {}, conversationStreaming: {}, conversationHydration: {},
    messages: [], draft: "", attachments: [], selectedMentions: [], selectedSkills: [], quotedMessage: null,
    conversationWorkbenchStates: {},
    recentWorkspaces: [
      { path: "C:/Alpha", name: "Alpha", projectType: "node", lastOpened: 2, named: true, pinned: false, sourceFolders: ["C:/Alpha"] },
    ],
    pinnedConversationIds: [], pinnedConversationSortMode: "manual", sidebarOrder: null,
    pendingApproval: null, approvalQueue: [], pendingAskUser: null, askUserQueue: [], pendingDiffReview: null, diffReviewQueue: [],
    runtimeSession: null, workingDirectory: "C:/Alpha", workspaceGit: null, isConnected: true, isStreaming: false,
  });
});

afterEach(cleanup);

// F6: chatSortMode and projectSortMode are independent preferences.
it("sorts project chats and Recents with their own independent sort modes", async () => {
  publish([...projectRecords(), ...recentRecords()], {
    chat_sort_mode: "manual",
    project_sort_mode: "updated_at",
    recent_thread_ids: ["r2", "r3", "r1"],
    project_thread_orders: { "c:/alpha": ["alpha", "bravo", "charlie"] },
  });
  render(<ConversationsTab conversationId="r1" onSetConfirmDialog={vi.fn()} />);
  // Project chats follow projectSortMode (updated_at) while Recents keep manual order.
  expect(rowTitles(projectRegion())).toEqual(["Bravo chat", "Charlie chat", "Alpha chat"]);
  expect(rowTitles(recentRegion())).toEqual(["Recent two", "Recent three", "Recent one"]);

  // The Projects options menu shows projectSortMode, not chatSortMode.
  fireEvent.click(screen.getByRole("button", { name: "项目侧边栏选项" }));
  const projectMenu = screen.getByRole("menu", { name: "项目侧边栏选项" });
  fireEvent.click(within(projectMenu).getByRole("menuitem", { name: "聊天排序方式" }));
  expect(screen.getByRole("menuitemradio", { name: "最近更新" }).getAttribute("aria-checked")).toBe("true");
  expect(screen.getByRole("menuitemradio", { name: "手动排序" }).getAttribute("aria-checked")).toBe("false");
  fireEvent.click(screen.getByRole("menuitemradio", { name: "手动排序" }));
  await waitFor(() => expect(mocks.send).toHaveBeenCalledWith({
    type: "sidebar.sort.set", scope: "projects", mode: "manual",
    project_thread_seeds: { "C:/Alpha": ["bravo", "charlie", "alpha"] },
  }, "sidebar.sort.set", expect.anything()));
  fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });

  // The Recents menu shows chatSortMode (manual) independently.
  fireEvent.click(screen.getByRole("button", { name: "聊天侧边栏选项" }));
  const chatMenu = screen.getByRole("menu", { name: "聊天侧边栏选项" });
  fireEvent.click(within(chatMenu).getByRole("menuitem", { name: "排序方式" }));
  expect(screen.getByRole("menuitemradio", { name: "手动排序" }).getAttribute("aria-checked")).toBe("true");
  fireEvent.click(screen.getByRole("menuitemradio", { name: "最近更新" }));
  await waitFor(() => expect(mocks.send).toHaveBeenCalledWith({
    type: "sidebar.sort.set", scope: "chats", mode: "updated_at",
  }, "sidebar.sort.set", expect.anything()));
});

// F7: per-section sort submenu, recency ordering, and drag gating.
it("orders a custom section by its own saved sort mode and only reorders in manual mode", async () => {
  mocks.sections = [{
    id: "source-section", name: "Source section", appearance: null,
    item_keys: ["thread:direct", "thread:second"],
  }];
  const records: ConversationSummaryPayload[] = [
    { id: "direct", title: "Direct chat", updated_at: "2026-10-01T00:00:00Z" },
    { id: "second", title: "Second chat", updated_at: "2026-10-05T00:00:00Z" },
    ...projectRecords(),
  ];
  publish(records, {
    section_sort_modes: { "source-section": "updated_at" },
    recent_thread_ids: [],
  });
  render(<ConversationsTab conversationId="direct" onSetConfirmDialog={vi.fn()} />);
  const group = await screen.findByRole("region", { name: "Source section" });
  expect(rowTitles(group)).toEqual(["Second chat", "Direct chat"]);

  // In updated_at mode Alt+Arrow does not reorder the section.
  const secondRow = within(group).getByRole("button", { name: "Second chat" });
  secondRow.focus();
  fireEvent.keyDown(secondRow, { key: "ArrowDown", altKey: true });
  expect(mocks.send).not.toHaveBeenCalled();

  const menu = openSectionMenu();
  fireEvent.click(within(menu).getByRole("menuitem", { name: "排序方式" }));
  expect(screen.getByRole("menuitemradio", { name: "最近更新" }).getAttribute("aria-checked")).toBe("true");
  fireEvent.click(screen.getByRole("menuitemradio", { name: "手动排序" }));
  await waitFor(() => expect(mocks.send).toHaveBeenCalledWith({
    type: "sidebar.sort.set", scope: "section", section_id: "source-section", mode: "manual",
  }, "sidebar.sort.set", expect.anything()));
});

// F12: collapse/expand all, scheduled runs filter and Show sections visibility.
it("collapses and expands all projects from the Projects options menu", () => {
  publish(projectRecords(), { project_order: ["c:/alpha"] });
  render(<ConversationsTab conversationId="alpha" onSetConfirmDialog={vi.fn()} />);
  expect(within(projectRegion()).getByRole("button", { name: "Alpha chat", exact: true })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "项目侧边栏选项" }));
  const menu = screen.getByRole("menu", { name: "项目侧边栏选项" });
  fireEvent.click(within(menu).getByRole("menuitem", { name: "折叠所有项目" }));
  expect(includeProjectChat("Alpha chat")).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "项目侧边栏选项" }));
  fireEvent.click(within(screen.getByRole("menu", { name: "项目侧边栏选项" })).getByRole("menuitem", { name: "展开所有项目" }));
  expect(includeProjectChat("Alpha chat")).toBe(true);
});

function includeProjectChat(title: string) {
  return Boolean(within(projectRegion()).queryByRole("button", { name: title, exact: true }));
}

it("collapses and expands all connections from the Connections options menu", () => {
  localStorage.setItem("minicode.sidebar.organizeMode", "connection");
  publish(recentRecords(), {});
  render(<ConversationsTab conversationId="r1" onSetConfirmDialog={vi.fn()} />);
  const section = screen.getByRole("region", { name: "连接" });
  expect(within(section).getByRole("button", { name: "Recent one", exact: true })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "连接侧边栏选项" }));
  fireEvent.click(within(screen.getByRole("menu", { name: "连接侧边栏选项" })).getByRole("menuitem", { name: "折叠所有连接" }));
  expect(within(section).queryByRole("button", { name: "Recent one", exact: true })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "连接侧边栏选项" }));
  fireEvent.click(within(screen.getByRole("menu", { name: "连接侧边栏选项" })).getByRole("menuitem", { name: "展开所有连接" }));
  expect(within(section).getByRole("button", { name: "Recent one", exact: true })).toBeTruthy();
});

it("filters scheduled runs and hides Pinned, Projects, and custom sections from the Show menus", async () => {
  mocks.sections = [{ id: "source-section", name: "Source section", appearance: null, item_keys: ["thread:pinned-chat"] }];
  const records: ConversationSummaryPayload[] = [
    { id: "pinned-chat", title: "Pinned chat", updated_at: "2026-10-07T00:00:00Z", pinned: true },
    { id: "automation-run", title: "Automation run", updated_at: "2026-10-08T00:00:00Z", thread_source: "automation" },
    { id: "ordinary", title: "Ordinary chat", updated_at: "2026-10-09T00:00:00Z" },
    ...projectRecords(),
  ];
  publish(records, { recent_thread_ids: ["ordinary", "automation-run"] });
  render(<ConversationsTab conversationId="ordinary" onSetConfirmDialog={vi.fn()} />);
  await screen.findByRole("region", { name: "Source section" });
  // Automation chats are shown by default.
  expect(rowTitles(recentRegion())).toContain("Automation run");

  fireEvent.click(screen.getByRole("button", { name: "聊天侧边栏选项" }));
  const menu = screen.getByRole("menu", { name: "聊天侧边栏选项" });
  fireEvent.click(within(menu).getByRole("menuitem", { name: "显示" }));
  const scheduled = screen.getByRole("menuitemcheckbox", { name: "已安排的运行" });
  expect(scheduled.getAttribute("aria-checked")).toBe("true");
  fireEvent.click(scheduled);
  expect(localStorage.getItem("sidebar-show-scheduled-runs")).toBe("false");
  await waitFor(() => expect(rowTitles(recentRegion())).not.toContain("Automation run"));

  // Show sections submenu: Projects, Pinned and custom sections are toggles.
  fireEvent.click(within(menu).getByRole("menuitem", { name: "显示板块" }));
  expect(screen.getByRole("menuitemcheckbox", { name: "已置顶" }).getAttribute("aria-checked")).toBe("true");
  expect(screen.getByRole("menuitemcheckbox", { name: "项目" }).getAttribute("aria-checked")).toBe("true");
  expect(screen.getByRole("menuitemcheckbox", { name: "Source section" }).getAttribute("aria-checked")).toBe("true");
  expect(screen.getByRole("region", { name: "项目" })).toBeTruthy();
  expect(screen.getByRole("region", { name: "置顶" })).toBeTruthy();
  fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "项目" }));
  await waitFor(() => expect(screen.queryByRole("region", { name: "项目" })).toBeNull());
  fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "已置顶" }));
  await waitFor(() => expect(screen.queryByRole("region", { name: "置顶" })).toBeNull());
  fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Source section" }));
  await waitFor(() => expect(screen.queryByRole("region", { name: "Source section" })).toBeNull());
  expect(JSON.parse(localStorage.getItem("sidebar-visible-recents-sections") || "{}")).toMatchObject({
    pinned: false, projects: false, hiddenSections: ["source-section"],
  });
});

// F3: project hover card is wired to workspace headers with real counts and actions.
it("shows the project hover card with real counts, pin, inline rename and project settings", async () => {
  useAppStore.setState({
    conversationId: "alpha",
    conversationStreaming: { alpha: true },
  });
  const records: ConversationSummaryPayload[] = [
    { id: "alpha", title: "Alpha chat", workspace_root: "C:/Alpha", updated_at: "2026-10-03T00:00:00Z", has_unread_turn: true },
    { id: "bravo", title: "Bravo chat", workspace_root: "C:/Alpha", updated_at: "2026-10-02T00:00:00Z" },
    { id: "charlie", title: "Charlie chat", workspace_root: "C:/Alpha", updated_at: "2026-10-01T00:00:00Z" },
  ];
  publish(records, { project_thread_orders: { "c:/alpha": ["alpha", "bravo", "charlie"] } });
  render(<ConversationsTab conversationId="alpha" onSetConfirmDialog={vi.fn()} />);
  const header = projectRegion().querySelector(".mc-workspace-group-header")!;
  fireEvent.mouseEnter(header);
  const card = await screen.findByTestId("project-hover-card", {}, { timeout: 2000 });
  expect(card.getAttribute("aria-label")).toBe("Alpha");
  const summary = within(card).getByTestId("project-hover-card-summary");
  expect(summary.textContent).toContain("3 次聊天");
  expect(summary.textContent).toContain("1 条未读");
  expect(summary.textContent).toContain("1 个活跃聊天");

  // Pin toggles through setProjectPinned.
  const pinButton = within(card).getByRole("button", { name: "置顶项目" });
  fireEvent.click(pinButton);
  expect(mocks.pin).toHaveBeenCalledWith("C:/Alpha", true, expect.any(Function));

  // Inline rename saves the project name and closes the card.
  fireEvent.click(within(card).getByRole("button", { name: "Alpha" }));
  const input = within(card).getByRole("textbox", { name: "项目名称" });
  expect((input as HTMLInputElement).value).toBe("Alpha");
  fireEvent.change(input, { target: { value: "Renamed" } });
  fireEvent.submit(input.closest("form")!);
  await waitFor(() => expect(mocks.saveProject).toHaveBeenCalledWith({ path: "C:/Alpha", name: "Renamed" }));
  await waitFor(() => expect(screen.queryByTestId("project-hover-card")).toBeNull());

  // Project settings opens the existing project dialog state.
  fireEvent.mouseEnter(header);
  const cardAgain = await screen.findByTestId("project-hover-card", {}, { timeout: 2000 });
  fireEvent.click(within(cardAgain).getByRole("button", { name: "编辑项目" }));
  expect(useAppStore.getState().projectEditTarget).toBe("C:/Alpha");
  await waitFor(() => expect(screen.queryByTestId("project-hover-card")).toBeNull());
});
