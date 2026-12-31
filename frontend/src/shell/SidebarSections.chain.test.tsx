/* @vitest-environment jsdom */
import { loadConversationMenu } from "./ConversationMenu";

// These action suites use a ready interaction module; cold ownership is covered separately.
beforeAll(async () => { await loadConversationMenu(); });
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { beforeAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAppStore } from "../stores";
import { ConversationsTab } from "./ConversationsTab";
import { ProjectsPage } from "./ProjectsPage";
import { SIDEBAR_SECTIONS_EVENT, useSidebarSections, type SidebarSection } from "../protocol/thread-metadata";
import { handleControlPlaneProjectionEvent } from "../chat/control-plane-events";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const mocks = vi.hoisted(() => ({ desktop: vi.fn(), fetch: vi.fn(), prompt: vi.fn(), confirm: vi.fn(), command: vi.fn(), archive: vi.fn(),
  sessionId: "original-window-session", sections: [] as SidebarSection[] }));
vi.mock("../hooks/useWebSocket", () => ({ getWebSocket: () => ({ sessionId: mocks.sessionId }) }));
vi.mock("../desktop/runtime", () => ({ isDesktop: () => false, desktop: mocks.desktop, runtime: () => undefined, revealPath: vi.fn(), openExternal: vi.fn() }));
vi.mock("../overlays/DialogService", async importOriginal => ({ ...await importOriginal<object>(), showConfirm: mocks.confirm, showPrompt: mocks.prompt }));
vi.mock("../overlays/ToastContainer", () => ({ pushToast: vi.fn() }));
vi.mock("../chat/archive-conversation", () => ({ setConversationArchived: mocks.archive }));
vi.mock("../protocol/api", async importOriginal => ({ ...await importOriginal<object>(),
  apiBase: () => "http://owning-host", fetchWithTimeout: mocks.fetch, authHeaders: (headers: object) => headers }));
vi.mock("../protocol/ws-outbox", () => ({
  LONG_COMMAND_RESULT_TIMEOUT_MS: 600_000, sendClientCommand: vi.fn(() => true),
  sendClientCommandAwaitResult: mocks.command, sendConversationDeleteCommand: vi.fn(async () => true),
  commandResultSucceeded: (result: { level: string }) => result.level === "success",
}));

const response = (payload: unknown) => new Response(JSON.stringify(payload), { headers: { "Content-Type": "application/json" } });
const section = (keys = ["thread:direct", "project:c:/project"]): SidebarSection => ({
  id: "source-section", name: "Source section", appearance: null, item_keys: keys,
});
const projectChats = Array.from({ length: 7 }, (_, index) => ({ id: `project-${index}`, title: `Project task ${index}`,
  readState: { firstUnread: null, revision: `initial:project-${index}` },
  updatedAt: `2026-10-${String(20 - index).padStart(2, "0")}`, workspaceRoot: "C:/project" }));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.desktop.mockReset();
  localStorage.removeItem("minicode.sidebar.conversations.state");
  mocks.sessionId = "original-window-session";
  mocks.sections = [section()];
  mocks.confirm.mockResolvedValue(true);
  mocks.prompt.mockResolvedValue(null);
  mocks.command.mockImplementation(async (command: { type: string }) => ({ type: "command.result", command: command.type, level: "success", message: "", data: {} }));
  mocks.archive.mockResolvedValue({ type: "command.result", command: "conversation.archive", level: "success", message: "", data: {} });
  mocks.fetch.mockImplementation(async (url: URL, options?: RequestInit) => {
    if (url.pathname === "/api/thread-metadata/sections" && !options?.method) return response({ sections: mocks.sections });
    if (url.pathname === "/api/thread-metadata/sections" && options?.method === "POST") return response({ section: { ...section([]), id: "created-section" } });
    if (url.pathname.startsWith("/api/thread-metadata/sections/") && options?.method) return response({});
    throw new Error(`Unexpected metadata request ${url}`);
  });
  useAppStore.setState({ appMode: "cowork", conversationId: "project-0", pendingConversationSwitchId: null,
    conversations: [{ id: "direct", title: "Direct source task", updatedAt: "2026-10-21", readState: { firstUnread: null, revision: "initial:direct" } }, ...projectChats],
    recentWorkspaces: [{ path: "C:/project", name: "Project", projectType: "node", lastOpened: 1, pinned: true, named: true }],
    conversationMessages: {}, conversationStreaming: {}, conversationHydration: {}, messages: [],
    draft: "Keep the active draft", attachments: [], selectedMentions: [], selectedSkills: [], quotedMessage: null,
    workingDirectory: "C:/project", workspaceGit: null, isConnected: true, isStreaming: false,
    pendingApproval: null, approvalQueue: [], pendingDiffReview: null, diffReviewQueue: [], pendingAskUser: null, askUserQueue: [],
    runtimeSession: null, sidebarOrder: null });
});
afterEach(() => {
  act(() => document.querySelector<HTMLButtonElement>(".mc-sidebar-rename-close")?.click());
  cleanup();
});

it.each(["section", "pinned"])("drags a compact %s thread preview and cancels without dispatching a move", async scope => {
  if (scope === "pinned") {
    mocks.sections = [];
    useAppStore.setState(state => ({ conversations: state.conversations.map(chat => chat.id === "direct" ? { ...chat, pinned: true } : chat) }));
  }
  render(<ConversationsTab conversationId="project-0" onSetConfirmDialog={vi.fn()} />);
  if (scope === "section") await screen.findByRole("region", { name: "Source section" });
  const row = await screen.findByRole("button", { name: "Direct source task" });
  const item = row.closest<HTMLElement>("[data-sidebar-sort-id]")!;
  expect(item.dataset.sidebarSortScope).toBe(scope);
  vi.spyOn(item, "getBoundingClientRect").mockReturnValue(new DOMRect(50, 254, 174, 30));
  const pointer = (type: string, clientX: number, clientY: number) => Object.assign(
    new MouseEvent(type, { bubbles: true, button: 0, clientX, clientY }), { isPrimary: true },
  );
  fireEvent(row, pointer("pointerdown", 82, 272));
  fireEvent(document, pointer("pointermove", 92, 272));
  fireEvent(document, pointer("pointermove", 540, 480));
  const preview = document.querySelector<HTMLElement>(`[data-sidebar-sort-overlay="${scope}"]`)!;
  expect(preview).toBeTruthy();
  expect(preview.inert).toBe(true);
  expect(preview.getAttribute("aria-hidden")).toBe("true");
  expect(preview.textContent).toBe("Direct source task");
  expect(preview.querySelector("button, [data-session-row]")).toBeNull();
  expect(preview.querySelector("svg")?.getAttribute("viewBox")).toBe("0 0 16 16");
  fireEvent.keyDown(document, { key: "Escape", code: "Escape" });
  await waitFor(() => expect(preview.isConnected).toBe(false));
  expect(row.isConnected).toBe(true);
  expect(mocks.command).not.toHaveBeenCalled();
  expect(useAppStore.getState().draft).toBe("Keep the active draft");
});

it("keeps the measured source section menu geometry and corner shape", () => {
  const shellCss = readFileSync(resolve(__dirname, "./shell.css"), "utf8");
  expect(shellCss).toMatch(/\.mc-sidebar-section-actions > \.mc-icon-button[\s\S]*?--mc-icon-button-size: 24px/);
  expect(shellCss).toMatch(/\.context-menu-surface\.mc-sidebar-section-menu:not\(\.mc-editor-menu-surface\) \{[\s\S]*?corner-shape: round/);
  expect(shellCss).toMatch(/\.context-menu-surface\.mc-sidebar-section-menu:not\(\.mc-editor-menu-surface\) \.mc-menu-item \{[\s\S]*?border-radius: 12px;[\s\S]*?corner-shape: round/);
});

it("applies the source icon, highlight and ring styles only to the custom section popup", async () => {
  const style = document.createElement("style");
  style.textContent = readFileSync(resolve(__dirname, "./SidebarSectionMenu.css"), "utf8");
  document.head.append(style);
  try {
    render(<ConversationsTab conversationId="direct" onSetConfirmDialog={vi.fn()} />);
    const group = await screen.findByRole("region", { name: "Source section" });
    fireEvent.click(within(group).getByRole("button", { name: "Source section 的选项" }));
    const menu = screen.getByRole("menu");
    const dropdown = getComputedStyle(menu);
    // jsdom does not expose the WebKit font smoothing property.
    expect(style.textContent).toMatch(/\.context-menu-surface\.mc-sidebar-section-menu\s*\{[^}]*-webkit-font-smoothing:\s*antialiased/);
    document.documentElement.setAttribute("data-theme", "light");
    const lightDropdownShadow = getComputedStyle(menu).getPropertyValue("--menu-shadow").trim();
    expect(lightDropdownShadow.match(/var\(--section-menu-ring\)/g)).toHaveLength(1);
    expect(lightDropdownShadow).not.toContain("inset");
    expect(dropdown.getPropertyValue("--surface-hover")).toBe("var(--codex-background-secondary-ghost-hover)");
    expect(dropdown.getPropertyValue("--section-menu-ring")).toBe("0 0 0 .5px var(--codex-border-default)");
    expect(dropdown.getPropertyValue("--border-subtle")).toBe("var(--codex-border-default)");
    document.documentElement.setAttribute("data-theme", "dark");
    const darkDropdownShadow = getComputedStyle(menu).getPropertyValue("--menu-shadow").trim();
    expect(darkDropdownShadow.match(/var\(--section-menu-ring\)/g)).toHaveLength(1);
    expect(darkDropdownShadow).toContain("inset var(--section-menu-ring)");
    document.documentElement.removeAttribute("data-theme");
    const icons = menu.querySelectorAll(".mc-menu-leading-icon");
    expect(icons).toHaveLength(6);
    for (const icon of icons) expect(getComputedStyle(icon).opacity).toBe("1");
    const labels = menu.querySelectorAll(".mc-menu-content > .truncate");
    expect(labels).toHaveLength(6);
    for (const label of labels) expect(getComputedStyle(label).flexGrow).toBe("0");
    fireEvent.keyDown(menu, { key: "Escape" });

    fireEvent.contextMenu(group.querySelector(".mc-sidebar-project-heading")!, { clientX: 37, clientY: 140 });
    const context = screen.getByRole("menu");
    const popup = getComputedStyle(context);
    expect(popup.overscrollBehavior).toBe("contain");
    expect(popup.getPropertyValue("--menu-background-color")).toBe("var(--codex-surface-elevated-secondary)");
    expect(popup.getPropertyValue("--menu-backdrop-filter")).toBe("none");
    document.documentElement.setAttribute("data-theme", "light");
    const lightPopupShadow = getComputedStyle(context).getPropertyValue("--menu-shadow").trim();
    expect(lightPopupShadow.match(/var\(--section-menu-ring\)/g)).toHaveLength(1);
    expect(lightPopupShadow).not.toContain("inset");
    document.documentElement.setAttribute("data-theme", "dark");
    const darkPopupShadow = getComputedStyle(context).getPropertyValue("--menu-shadow").trim();
    expect(darkPopupShadow.match(/var\(--section-menu-ring\)/g)).toHaveLength(1);
    expect(darkPopupShadow).toContain("inset var(--section-menu-ring)");
    document.documentElement.removeAttribute("data-theme");
    expect(popup.getPropertyValue("--mc-menu-item-padding")).toBe("6px");
    expect(popup.getPropertyValue("--surface-hover")).toBe("var(--codex-background-secondary-ghost-hover)");
    expect(popup.getPropertyValue("--border-subtle").replace(/,\s*/g, ", ")).toBe("color-mix(in oklab, var(--codex-border-default) 60%, transparent)");
    for (const line of within(context).getAllByRole("separator")) expect(getComputedStyle(line).marginInline).toBe("4px");
  } finally {
    style.remove();
  }
});

it("matches the source custom section menu, repeated-click dismissal, ArrowDown focus and Escape return focus", async () => {
  render(<ConversationsTab conversationId="direct" onSetConfirmDialog={vi.fn()} />);
  const group = await screen.findByRole("region", { name: "Source section" });
  const trigger = within(group).getByRole("button", { name: "Source section 的选项" });

  expect(fireEvent.pointerDown(trigger, { button: 0 })).toBe(false);
  const menu = screen.getByRole("menu", { name: "Source section 的选项" });
  await waitFor(() => expect(document.activeElement).toBe(menu));
  fireEvent.pointerUp(trigger, { button: 0 });
  fireEvent.click(trigger, { detail: 1 });
  expect(screen.getByRole("menu")).toBe(menu);
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
  expect(within(menu).getAllByRole("menuitem").map(item => item.textContent)).toEqual([
    "重命名", "排序方式", "全部标为已读", "归档聊天", "新建分区", "移除分区",
  ]);
  expect(menu.querySelectorAll('[role="separator"]')).toHaveLength(2);
  expect(menu.querySelectorAll('[data-source-icon^="section-"]')).toHaveLength(5);
  expect((within(menu).getByRole("menuitem", { name: "全部标为已读" }) as HTMLButtonElement).disabled).toBe(false);
  expect(menu.style.width).toBe("172px");
  expect(menu.dataset.side).toBe("bottom");
  expect(menu.style.translate).toBe("1px -1px");

  fireEvent.click(trigger);
  expect(screen.queryByRole("menu")).toBeNull();
  expect(trigger.getAttribute("aria-expanded")).toBe("false");

  fireEvent.keyDown(trigger, { key: "ArrowDown" });
  const firstItem = await screen.findByRole("menuitem", { name: "重命名" });
  await waitFor(() => expect(document.activeElement).toBe(firstItem));
  fireEvent.keyDown(firstItem, { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  expect(document.activeElement).toBe(trigger);
});

it.each([
  ["Enter", "Enter"],
  ["Space", " "],
])("opens the custom menu on %s keydown without a second click", async (_name, key) => {
  render(<ConversationsTab conversationId="direct" onSetConfirmDialog={vi.fn()} />);
  const group = await screen.findByRole("region", { name: "Source section" });
  const trigger = within(group).getByRole("button", { name: "Source section 的选项" });

  expect(fireEvent.keyDown(trigger, { key })).toBe(false);
  expect(await screen.findByRole("menu", { name: "Source section 的选项" })).toBeTruthy();
  const firstItem = screen.getByRole("menuitem", { name: "重命名" });
  await waitFor(() => expect(document.activeElement).toBe(firstItem));
});

it.each([
  ["Shift+F10", { key: "F10", shiftKey: true }],
  ["ContextMenu", { key: "ContextMenu" }],
])("opens the same custom section menu for %s and returns focus on Escape", async (_name, key) => {
  render(<ConversationsTab conversationId="direct" onSetConfirmDialog={vi.fn()} />);
  const group = await screen.findByRole("region", { name: "Source section" });
  const trigger = within(group).getByRole("button", { name: "Source section 的选项" });

  expect(fireEvent.keyDown(trigger, key)).toBe(false);
  const firstItem = await screen.findByRole("menuitem", { name: "重命名" });
  expect(screen.getAllByRole("menu")).toHaveLength(1);
  expect(screen.getByRole("menu").dataset.side).toBe("bottom");
  await waitFor(() => expect(document.activeElement).toBe(firstItem));
  fireEvent.keyDown(firstItem, { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  expect(document.activeElement).toBe(trigger);
});

it("starts an unbound draft in the selected section from its compact new chat button", async () => {
  useAppStore.setState({ activeConversationDraftId: null, conversationDrafts: {}, homeConversationDraftIds: {} });
  render(<ConversationsTab conversationId="direct" onSetConfirmDialog={vi.fn()} />);
  const group = await screen.findByRole("region", { name: "Source section" });
  const button = within(group).getByRole("button", { name: "在 Source section 中新建聊天" });
  const icon = button.querySelector('[data-source-icon="sidebar-new-chat"]');
  expect(icon?.getAttribute("viewBox")).toBe("0 0 20 20");
  expect(icon?.querySelectorAll("path")).toHaveLength(2);
  expect(icon?.getAttribute("width")).toBe("16");
  expect(icon?.getAttribute("height")).toBe("16");
  fireEvent.click(button);
  const state = useAppStore.getState();
  expect(state.conversationDrafts[state.activeConversationDraftId!]).toMatchObject({
    bindWorkspace: false, workspaceRoot: "", sidebarSectionId: "source-section",
  });
});

it("keeps right-click on the ellipsis anchored, including a second right-click", async () => {
  render(<ConversationsTab conversationId="direct" onSetConfirmDialog={vi.fn()} />);
  const group = await screen.findByRole("region", { name: "Source section" });
  const trigger = within(group).getByRole("button", { name: "Source section 的选项" });
  const icon = trigger.querySelector('[data-source-icon="section-options"]')!;
  for (const target of [icon, trigger]) {
    expect(fireEvent.contextMenu(target, { button: 2, clientX: 219, clientY: 141 })).toBe(false);
    const menu = screen.getByRole("menu");
    expect(menu.dataset.side).toBe("bottom");
    expect(menu.style.width).toBe("172px");
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    await waitFor(() => expect(document.activeElement).toBe(menu));
  }
  fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
  expect(document.activeElement).toBe(trigger);
});

it("limits dropdown shortcuts to the options trigger and leaves title context events to the browser", async () => {
  render(<ConversationsTab conversationId="direct" onSetConfirmDialog={vi.fn()} />);
  const group = await screen.findByRole("region", { name: "Source section" });
  const trigger = within(group).getByRole("button", { name: "Source section 的选项" });
  const title = within(group).getByRole("button", { name: "Source section" });
  const newChat = within(group).getByRole("button", { name: "在 Source section 中新建聊天" });
  const shortcut = { key: "F10", shiftKey: true };
  for (const modifier of ["altKey", "ctrlKey", "metaKey"]) {
    expect(fireEvent.keyDown(trigger, { ...shortcut, [modifier]: true })).toBe(true);
    expect(fireEvent.keyDown(trigger, { key: "ContextMenu", [modifier]: true })).toBe(true);
  }
  expect(fireEvent.keyDown(title, shortcut)).toBe(true);
  expect(fireEvent.keyDown(newChat, shortcut)).toBe(true);
  expect(fireEvent.keyDown(title, { key: "ContextMenu" })).toBe(true);
  expect(screen.queryByRole("menu")).toBeNull();
  fireEvent.contextMenu(title, { button: -1, clientX: 105, clientY: 143 });
  const menu = screen.getByRole("menu");
  expect(menu.dataset.side).toBe("right");
  expect(menu.style.left).toBe("108px");
  expect(menu.style.top).toBe("144px");
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  const first = within(menu).getByRole("menuitem", { name: "重命名" });
  await waitFor(() => expect(document.activeElement).toBe(first));
  fireEvent.keyDown(first, { key: "Escape" });
  expect(document.activeElement).toBe(title);
});

it("routes only context invocations through the desktop menu and dispatches its returned section id", async () => {
  let finish!: (id: string | null) => void;
  const showContextMenu = vi.fn(() => new Promise<string | null>(resolve => { finish = resolve; }));
  mocks.desktop.mockReturnValue({ menu: { showContextMenu } });
  render(<ConversationsTab conversationId="direct" onSetConfirmDialog={vi.fn()} />);
  const group = await screen.findByRole("region", { name: "Source section" });
  const trigger = within(group).getByRole("button", { name: "Source section 的选项" });
  vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue(new DOMRect(206, 131, 24, 24));
  fireEvent.click(trigger);
  fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
  fireEvent.keyDown(trigger, { key: "ArrowDown" });
  fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
  expect(showContextMenu).not.toHaveBeenCalled();

  fireEvent.contextMenu(trigger, { button: 2, clientX: 218, clientY: 143 });
  expect(screen.queryByRole("menu")).toBeNull();
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
  expect(showContextMenu).toHaveBeenCalledWith([
    { id: "edit-section", label: "重命名", enabled: true, type: undefined },
    { id: "sort-section-chats", label: "排序方式", enabled: true, type: "submenu", submenu: [
      { id: "sort-section-updated_at", label: "最近更新", enabled: true, type: "radio", checked: false },
      { id: "sort-section-manual", label: "手动排序", enabled: true, type: "radio", checked: true },
    ] },
    { id: "section-chat-actions-separator", type: "separator", label: "", enabled: true },
    { id: "mark-section-chats-read", label: "全部标为已读", enabled: true, type: undefined },
    { id: "archive-section-chats", label: "归档聊天", enabled: true, type: undefined },
    { id: "remove-section-separator", type: "separator", label: "", enabled: true },
    { id: "new-section", label: "新建分区", enabled: true, type: undefined },
    { id: "remove-section", label: "移除分区", enabled: true, type: undefined },
  ], { x: 218, y: 143 });
  await act(async () => finish(null));
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  expect(document.activeElement).toBe(trigger);
  fireEvent.keyDown(trigger, { key: "F10", shiftKey: true });
  expect(showContextMenu).toHaveBeenLastCalledWith(expect.any(Array), { x: 206, y: 155 });
  await act(async () => finish("edit-section"));
  expect(await screen.findByRole("dialog", { name: "重命名分区" })).toBeTruthy();
  expect(useAppStore.getState().draft).toBe("Keep the active draft");
});

it("ignores disabled, superseded and unmounted desktop section menu results", async () => {
  const replies: ((id: string | null) => void)[] = [];
  const showContextMenu = vi.fn(() => new Promise<string | null>(resolve => replies.push(resolve)));
  mocks.desktop.mockReturnValue({ menu: { showContextMenu } });
  mocks.sections = [section([])];
  const view = render(<ConversationsTab conversationId="direct" onSetConfirmDialog={vi.fn()} />);
  const group = await screen.findByRole("region", { name: "Source section" });
  const title = within(group).getByRole("button", { name: "Source section" });
  const trigger = within(group).getByRole("button", { name: "Source section 的选项" });
  fireEvent.contextMenu(title, { button: 2, clientX: 37, clientY: 140 });
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  expect(showContextMenu).toHaveBeenCalledWith(expect.arrayContaining([
    expect.objectContaining({ id: "mark-section-chats-read", enabled: false }),
    expect.objectContaining({ id: "archive-section-chats", enabled: false }),
  ]), { x: 37, y: 140 });
  await act(async () => replies[0]("archive-section-chats"));
  expect(mocks.confirm).not.toHaveBeenCalled();
  fireEvent.keyDown(trigger, { key: "ContextMenu" });
  fireEvent.keyDown(trigger, { key: "ContextMenu" });
  await act(async () => replies[1]("remove-section"));
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
  view.unmount();
  await act(async () => replies[2]("remove-section"));
  expect(mocks.fetch.mock.calls.some(([, init]) => init?.method === "DELETE")).toBe(false);
});

it("exposes localized level-two headings and stable desktop section names", async () => {
  mocks.sections = [section([])];
  useAppStore.setState(state => ({ conversations: state.conversations.map(chat => chat.id === "direct" ? { ...chat, pinned: true } : chat) }));
  render(<ConversationsTab conversationId="project-0" onSetConfirmDialog={vi.fn()} />);
  await screen.findByRole("region", { name: "Source section" });
  for (const [label, heading] of [["项目", "Projects"], ["最近", "Recents"], ["置顶", "Pinned"], ["Source section", "Source section"]]) {
    const region = screen.getByRole("region", { name: label });
    const title = within(region).getByRole("heading", { level: 2, name: label });
    const toggle = within(title).getByRole("button", { name: label, expanded: true });
    expect(region.hasAttribute("data-app-action-sidebar-section")).toBe(true);
    expect(region.getAttribute("data-app-action-sidebar-section-heading")).toBe(heading);
    expect(region.getAttribute("data-app-action-sidebar-section-collapsed")).toBe("false");
    fireEvent.click(toggle);
    expect(region.getAttribute("data-app-action-sidebar-section-collapsed")).toBe("true");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(toggle);
    expect(region.getAttribute("data-app-action-sidebar-section-collapsed")).toBe("false");
  }
  expect(mocks.command).not.toHaveBeenCalled();
  expect(useAppStore.getState().draft).toBe("Keep the active draft");
});

it("shares project collapse state with Connections while the heading follows the selected grouping", async () => {
  const groupBy = (name: string) => {
    fireEvent.click(screen.getByRole("button", { name: "聊天侧边栏选项" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "整理侧边栏" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name }));
  };
  render(<ConversationsTab conversationId="direct" onSetConfirmDialog={vi.fn()} />);
  await screen.findByRole("region", { name: "Source section" });
  fireEvent.click(screen.getByRole("button", { name: "项目", expanded: true }));
  groupBy("按远程主机");
  const connections = screen.getByRole("region", { name: "连接" });
  expect(connections.getAttribute("data-app-action-sidebar-section-heading")).toBe("Connections");
  fireEvent.click(within(connections).getByRole("button", { name: "连接", expanded: false }));
  groupBy("分项目显示");
  expect(screen.getByRole("button", { name: "项目", expanded: true })).toBeTruthy();
});

it("keeps focus on the custom section toggle and restores its chats on the next click", async () => {
  render(<ConversationsTab conversationId="direct" onSetConfirmDialog={vi.fn()} />);
  const group = within(await screen.findByRole("region", { name: "Source section" }));
  const toggle = group.getByRole("button", { name: "Source section", expanded: true });
  expect(toggle.hasAttribute("data-app-action-sidebar-section-toggle")).toBe(true);
  const chat = group.getByRole("button", { name: "Direct source task" });
  const body = chat.closest<HTMLElement>(".mc-sidebar-section-body")!;
  toggle.focus();
  fireEvent.click(toggle);
  expect(document.activeElement).toBe(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(body.inert).toBe(true);
  expect(group.queryByRole("button", { name: "Direct source task" })).toBeNull();

  fireEvent.click(toggle);
  expect(document.activeElement).toBe(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(body.inert).toBe(false);
  expect(group.getByRole("button", { name: "Direct source task" })).toBe(chat);
  expect(useAppStore.getState().draft).toBe("Keep the active draft");
  expect(mocks.command).not.toHaveBeenCalled();
});

it("returns focus to the section title after dismissing its context menu", async () => {
  render(<ConversationsTab conversationId="direct" onSetConfirmDialog={vi.fn()} />);
  const group = await screen.findByRole("region", { name: "Source section" });
  const label = group.querySelector<HTMLElement>(".mc-sidebar-project-label")!;
  fireEvent.contextMenu(label, { clientX: 37, clientY: 140 });
  const menu = await screen.findByRole("menu");
  expect(within(group).getByRole("button", { name: "Source section 的选项" }).getAttribute("aria-expanded")).toBe("false");
  fireEvent.keyDown(menu, { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  expect(document.activeElement).toBe(label.closest("button"));
});

it("opens the same custom section menu on title right-click and dispatches its selected action", async () => {
  render(<ConversationsTab conversationId="direct" onSetConfirmDialog={vi.fn()} />);
  const group = await screen.findByRole("region", { name: "Source section" });
  const trigger = within(group).getByRole("button", { name: "Source section 的选项" });
  const heading = group.querySelector<HTMLElement>(".mc-sidebar-project-heading")!;

  expect(fireEvent.contextMenu(heading, { clientX: 37, clientY: 140 })).toBe(false);
  const menu = await screen.findByRole("menu", { name: "Source section 的选项" });
  expect(menu.style.left).toBe("40px");
  expect(menu.style.top).toBe("141px");
  expect(menu.dataset.side).toBe("right");
  expect(menu.style.translate).toBe("");
  expect(menu.style.width).toBe("180px");
  expect(within(menu).getAllByRole("menuitem")).toHaveLength(6);
  fireEvent.click(within(menu).getByRole("menuitem", { name: "重命名" }));
  expect(await screen.findByRole("dialog", { name: "重命名分区" })).toBeTruthy();
  expect(screen.queryByRole("menu")).toBeNull();
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
});


it("keeps read/archive disabled in the source menu for an empty section", async () => {
  mocks.sections = [section([])];
  render(<ConversationsTab conversationId="direct" onSetConfirmDialog={vi.fn()} />);
  const group = await screen.findByRole("region", { name: "Source section" });
  fireEvent.click(within(group).getByRole("button", { name: "Source section 的选项" }));
  const menu = screen.getByRole("menu", { name: "Source section 的选项" });
  expect((within(menu).getByRole("menuitem", { name: "全部标为已读" }) as HTMLButtonElement).disabled).toBe(true);
  expect((within(menu).getByRole("menuitem", { name: "归档聊天" }) as HTMLButtonElement).disabled).toBe(true);
  expect((within(menu).getByRole("menuitem", { name: "新建分区" }) as HTMLButtonElement).disabled).toBe(false);
});

it("lets the title context menu focus unavailable section actions without invoking or dismissing them", async () => {
  mocks.sections = [section([])];
  render(<ConversationsTab conversationId="direct" onSetConfirmDialog={vi.fn()} />);
  const group = await screen.findByRole("region", { name: "Source section" });
  const title = group.querySelector(".mc-sidebar-section-toggle")!;
  const options = within(group).getByRole("button", { name: "Source section 的选项" });
  fireEvent.contextMenu(title, { button: 2, clientX: 37, clientY: 140 });
  const menu = screen.getByRole("menu");
  const rename = within(menu).getByRole("menuitem", { name: "重命名" });
  const sortBy = within(menu).getByRole("menuitem", { name: "排序方式" });
  const read = within(menu).getByRole("menuitem", { name: "全部标为已读" });
  const archive = within(menu).getByRole("menuitem", { name: "归档聊天" });
  const create = within(menu).getByRole("menuitem", { name: "新建分区" });
  fireEvent.keyDown(menu, { key: "Home" });
  expect(document.activeElement).toBe(rename);
  fireEvent.keyDown(rename, { key: "ArrowDown" });
  expect(document.activeElement).toBe(sortBy);
  fireEvent.keyDown(sortBy, { key: "ArrowDown" });
  expect(document.activeElement).toBe(read);
  for (const item of [read, archive]) {
    expect(item.getAttribute("aria-disabled")).toBe("true");
    expect(item).toHaveProperty("disabled", false);
    fireEvent.mouseEnter(item);
    expect(document.activeElement).toBe(item);
    for (const key of ["Enter", " "]) {
      fireEvent.keyDown(item, { key });
      fireEvent.click(item, { detail: 0 });
      expect(document.activeElement).toBe(item);
    }
    fireEvent.click(item, { detail: 1 });
    expect(screen.getByRole("menu")).toBe(menu);
  }
  expect(mocks.archive).not.toHaveBeenCalled();
  expect(mocks.command).not.toHaveBeenCalled();
  expect(mocks.confirm).not.toHaveBeenCalled();
  fireEvent.keyDown(archive, { key: "ArrowDown" });
  expect(document.activeElement).toBe(create);
  fireEvent.keyDown(create, { key: "Escape" });
  expect(screen.queryByRole("menu")).toBeNull();
  expect(document.activeElement).toBe(title);
  // The options button uses the anchored dropdown for either mouse button on web.
  for (const open of [() => fireEvent.click(options), () => fireEvent.contextMenu(options, { button: 2 })]) {
    open();
    const dropdown = screen.getByRole("menu");
    fireEvent.keyDown(dropdown, { key: "Home" });
    fireEvent.keyDown(dropdown, { key: "ArrowDown" });
    expect(document.activeElement).toBe(within(dropdown).getByRole("menuitem", { name: "排序方式" }));
    fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
    expect(document.activeElement).toBe(within(dropdown).getByRole("menuitem", { name: "新建分区" }));
    fireEvent.keyDown(dropdown, { key: "Escape" });
  }
});

async function saveSectionName(name: string) {
  const input = await screen.findByRole("textbox", { name: "分区名称" });
  fireEvent.change(input, { target: { value: name } });
  await act(async () => {
    fireEvent.submit(input.closest("form")!);
  });
}

it("keeps a grouped project's real expansion, unique selected row and section-aware numbered navigation", async () => {
  const request = vi.fn();
  const original = useAppStore.getState().requestConversationSwitch;
  useAppStore.setState({ requestConversationSwitch: request });
  try {
    const view = render(<ConversationsTab conversationId="project-0" onSetConfirmDialog={vi.fn()} />);
    const group = await screen.findByRole("region", { name: "Source section" });
    const project = within(group).getByRole("region", { name: "工作区 Project" });
    expect(within(project).getAllByRole("button", { name: /^Project task/ })).toHaveLength(5);
    expect(view.container.querySelectorAll('[data-session-row][data-active="true"]')).toHaveLength(1);
    expect(within(project).getByRole("button", { name: "Project task 0", exact: true }).getAttribute("aria-current")).toBe("page");
    fireEvent.click(within(project).getByRole("button", { name: "展开显示" }));
    expect(within(project).getAllByRole("button", { name: /^Project task/ })).toHaveLength(7);
    act(() => window.dispatchEvent(new CustomEvent("select-numbered-chat", { detail: { index: 0, conversationId: "project-0" } })));
    expect(request).toHaveBeenLastCalledWith("direct");
    act(() => window.dispatchEvent(new CustomEvent("select-numbered-chat", { detail: { index: 1, conversationId: "project-0" } })));
    expect(request).toHaveBeenLastCalledWith("project-0");
    expect(useAppStore.getState().draft).toBe("Keep the active draft");
  } finally { act(() => { useAppStore.setState({ requestConversationSwitch: original }); }); }
});

it("marks and archives every real chat in the section and its project, including collapsed project rows", async () => {
  render(<ConversationsTab conversationId="project-0" onSetConfirmDialog={vi.fn()} />);
  const group = await screen.findByRole("region", { name: "Source section" });
  fireEvent.click(within(group).getByRole("button", { name: "Source section 的选项" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "全部标为已读" }));
  await waitFor(() => expect(mocks.command.mock.calls.filter(([command]) => command.type === "conversation.read_state.set")).toHaveLength(8));
  const ids = mocks.command.mock.calls.filter(([command]) => command.type === "conversation.read_state.set").map(([command]) => command.conversation_id);
  expect(new Set(ids)).toEqual(new Set(["direct", ...projectChats.map(chat => chat.id)]));
  fireEvent.click(within(group).getByRole("button", { name: "Source section 的选项" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "归档聊天" }));
  await waitFor(() => expect(mocks.archive).toHaveBeenCalledTimes(8));
  expect(mocks.archive.mock.calls.map(([id]) => id)).toEqual(ids);
  expect(useAppStore.getState().draft).toBe("Keep the active draft");
});

it.each(["全部标为已读", "归档聊天"])("project %s uses its full collapsed group without pinned or separately grouped chats", async label => {
  mocks.sections = [section(["thread:separate", "project:c:/project"])];
  const unread = (id: string) => ({ hasUnreadTurn: true, readState: { firstUnread: { type: "threadStart" as const }, revision: `unread:${id}` } });
  useAppStore.setState({ conversationId: "reader", conversations: [
    { id: "reader", title: "Reader", updatedAt: "2026-10-23" },
    ...projectChats.map(chat => ({ ...chat, ...unread(chat.id) })),
    { ...projectChats[0], id: "pinned", title: "Pinned outside group", pinned: true, ...unread("pinned") },
    { ...projectChats[0], id: "separate", title: "Separate section member", ...unread("separate") },
    { ...projectChats[0], id: "attached", title: "Attached record", attachedToThreadId: "project-0", ...unread("attached") },
    { ...projectChats[0], id: "archived", title: "Archived record", archived: true, ...unread("archived") },
  ] });
  render(<ConversationsTab conversationId="reader" onSetConfirmDialog={vi.fn()} />);
  const sectionRegion = await screen.findByRole("region", { name: "Source section" });
  const group = within(sectionRegion).getByRole("region", { name: "工作区 Project" });
  expect(within(group).getAllByRole("button", { name: /^Project task/ })).toHaveLength(5);
  fireEvent.click(within(group).getByRole("button", { name: "Project 的项目操作" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: label, exact: true }));
  const targets = () => label === "归档聊天" ? mocks.archive.mock.calls.map(([id]) => id)
    : mocks.command.mock.calls.filter(([command]) => command.type === "conversation.read_state.set").map(([command]) => command.conversation_id);
  await waitFor(() => expect(targets()).toHaveLength(7));
  expect(new Set(targets())).toEqual(new Set(projectChats.map(chat => chat.id)));
  expect(useAppStore.getState()).toMatchObject({ conversationId: "reader", draft: "Keep the active draft" });
});

it("catalog project archive retains pinned and section members while excluding attached records", async () => {
  mocks.sections = [section(["thread:separate"])];
  useAppStore.setState({ conversationId: "reader", conversations: [
    { id: "reader", title: "Reader", updatedAt: "2026-10-23" },
    ...projectChats,
    { ...projectChats[0], id: "pinned", title: "Pinned outside sidebar group", pinned: true },
    { ...projectChats[0], id: "separate", title: "Separate section member" },
    { ...projectChats[0], id: "attached", title: "Attached record", attachedToThreadId: "project-0" },
    { ...projectChats[0], id: "archived", title: "Archived record", archived: true },
  ] });
  render(<ProjectsPage />);
  fireEvent.click(screen.getByRole("button", { name: "展开/折叠项目" }));
  expect(screen.getByRole("button", { name: "Pinned outside sidebar group" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Separate section member" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Attached record" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Archived record" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "项目操作", exact: true }));
  fireEvent.click(screen.getByRole("menuitem", { name: "归档聊天", exact: true }));
  await waitFor(() => expect(mocks.archive).toHaveBeenCalledTimes(9));
  expect(new Set(mocks.archive.mock.calls.map(([id]) => id))).toEqual(new Set([...projectChats.map(chat => chat.id), "pinned", "separate"]));
  expect(useAppStore.getState()).toMatchObject({ conversationId: "reader", draft: "Keep the active draft" });
});

it("keeps the project's chats in its section when the committed project inventory unpins it, including after remount", async () => {
  const view = render(<ConversationsTab conversationId="project-0" onSetConfirmDialog={vi.fn()} />);
  await screen.findByRole("region", { name: "Source section" });
  act(() => { handleControlPlaneProjectionEvent({ type: "workspace.recent.list", projects: [{
    path: "C:/project", name: "Project", project_type: "node", last_opened: 1, pinned: false, named: true,
  }] }); });
  let group = screen.getByRole("region", { name: "Source section" });
  expect(within(group).getByRole("region", { name: "工作区 Project" })).toBeTruthy();
  expect(within(group).getByRole("button", { name: "Project task 0", exact: true })).toBeTruthy();
  expect(screen.getAllByRole("region", { name: "工作区 Project" })).toHaveLength(1);
  view.unmount();
  render(<ConversationsTab conversationId="project-0" onSetConfirmDialog={vi.fn()} />);
  group = await screen.findByRole("region", { name: "Source section" });
  expect(within(group).getByRole("button", { name: "Project task 0", exact: true })).toBeTruthy();
  expect(useAppStore.getState()).toMatchObject({ conversationId: "project-0", workingDirectory: "C:/project", draft: "Keep the active draft" });
});

it("uses Source's empty create name and original session without adding a directory or appearance control", async () => {
  render(<ConversationsTab conversationId="project-0" onSetConfirmDialog={vi.fn()} />);
  const group = await screen.findByRole("region", { name: "Source section" });
  fireEvent.click(within(group).getByRole("button", { name: "Source section 的选项" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "新建分区" }));
  await saveSectionName("   ");
  await waitFor(() => expect(mocks.fetch.mock.calls.some(([_url, options]) => options?.method === "POST")).toBe(true));
  const [url, options] = mocks.fetch.mock.calls.find(([_url, current]) => current?.method === "POST")!;
  expect(url.searchParams.get("session_id")).toBe("original-window-session");
  expect(JSON.parse(options.body)).toEqual({ name: "新建分区" });
  expect(mocks.prompt).not.toHaveBeenCalled();
  expect(screen.queryByRole("button", { name: /外观|appearance|folder picker/i })).toBeNull();
});

it("does not overwrite a committed websocket section projection with an older initial HTTP response", async () => {
  let complete!: (value: Response) => void;
  mocks.fetch.mockImplementationOnce(() => new Promise<Response>(resolve => { complete = resolve; }));
  const hook = renderHook(() => useSidebarSections());
  const mutate = hook.result.current.mutate;
  await waitFor(() => expect(mocks.fetch).toHaveBeenCalledOnce());
  const latest = { ...section(), name: "Committed Source name" };
  act(() => window.dispatchEvent(new CustomEvent(SIDEBAR_SECTIONS_EVENT, { detail: [latest] })));
  await act(async () => complete(response({ sections: [section()] })));
  expect(hook.result.current.sections).toEqual([latest]);
  hook.rerender();
  expect(hook.result.current.mutate).toBe(mutate);
});

it("creates a row's new section after its current projected section", async () => {
  render(<ConversationsTab conversationId="direct" onSetConfirmDialog={vi.fn()} />);
  await screen.findByRole("region", { name: "Source section" });
  const current = { ...section(["thread:direct"]), id: "current-section", name: "Current section" };
  act(() => window.dispatchEvent(new CustomEvent(SIDEBAR_SECTIONS_EVENT, { detail: [current] })));
  const group = await screen.findByRole("region", { name: "Current section" });
  fireEvent.contextMenu(within(group).getByRole("button", { name: "Direct source task" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "移至分区", exact: true }));
  const currentItem = screen.getByRole("menuitemcheckbox", { name: "Current section" });
  expect(currentItem.getAttribute("aria-checked")).toBe("true");
  expect(currentItem.querySelector(".mc-menu-leading-icon svg")?.getAttribute("viewBox")).toBe("0 0 17 17");
  expect(currentItem.querySelectorAll("svg")).toHaveLength(1);
  expect(screen.getByRole("menuitem", { name: "从“Current section”中移除" })).toBeTruthy();
  fireEvent.click(screen.getByRole("menuitem", { name: "新建分区…" }));
  await saveSectionName("Fresh group");
  await waitFor(() => expect(mocks.fetch.mock.calls.some(([url, options]) => url.pathname === "/api/thread-metadata/sections" && options?.method === "POST")).toBe(true));
  const [createUrl, createOptions] = mocks.fetch.mock.calls.find(([url, options]) => url.pathname === "/api/thread-metadata/sections" && options?.method === "POST")!;
  expect(createUrl.searchParams.get("session_id")).toBe("original-window-session");
  expect(JSON.parse(createOptions.body)).toEqual({ name: "Fresh group", item_keys: ["thread:direct"], after_section_id: "current-section" });
  expect(mocks.fetch.mock.calls.some(([url, options]) => url.pathname === "/api/thread-metadata/sections/move" && options?.method === "POST")).toBe(false);
  expect(useAppStore.getState().draft).toBe("Keep the active draft");
});

it("does not create a row section on a different session after its name prompt", async () => {
  render(<ConversationsTab conversationId="direct" onSetConfirmDialog={vi.fn()} />);
  const group = await screen.findByRole("region", { name: "Source section" });
  const row = within(group).getByText("Direct source task").closest<HTMLElement>('[data-session-row="true"]')!;
  fireEvent.contextMenu(row);
  fireEvent.click(screen.getByRole("menuitem", { name: "移至分区", exact: true }));
  fireEvent.click(screen.getByRole("menuitem", { name: "新建分区…" }));
  await screen.findByRole("dialog", { name: "新建分区" });

  mocks.sessionId = "replacement-window-session";
  await saveSectionName("Fresh group");
  await screen.findByRole("dialog", { name: "新建分区" });
  expect(mocks.fetch.mock.calls.some(([, options]) => options?.method === "POST")).toBe(false);
  expect(useAppStore.getState().draft).toBe("Keep the active draft");
});

it("closes a same-name source rename without PATCH or Undo and keeps both reader state and draft", async () => {
  const { dispatchQueuedMessageHistory, resetQueuedMessageHistoryForTests } = await import("../composer/queued-message-undo");
  resetQueuedMessageHistoryForTests();
  render(<ConversationsTab conversationId="direct" onSetConfirmDialog={vi.fn()} />);
  const group = await screen.findByRole("region", { name: "Source section" });
  fireEvent.click(within(group).getByRole("button", { name: "Source section 的选项" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "重命名" }));
  await saveSectionName("  Source section  ");
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(mocks.fetch.mock.calls.some(([, options]) => options?.method === "PATCH")).toBe(false);
  expect(dispatchQueuedMessageHistory("undo")).toBe(false);
  expect(useAppStore.getState().conversationId).toBe("project-0");
  expect(useAppStore.getState().draft).toBe("Keep the active draft");
  resetQueuedMessageHistoryForTests();
});

it("holds the actual section dialog through failed HTTP save, preserves draft and retries through the same owner", async () => {
  const base = mocks.fetch.getMockImplementation()!;
  let reject!: (error: Error) => void;
  mocks.fetch.mockImplementation((url: URL, options?: RequestInit) => options?.method === "PATCH"
    ? new Promise((_resolve, fail) => { reject = fail; }) : base(url, options));
  render(<ConversationsTab conversationId="direct" onSetConfirmDialog={vi.fn()} />);
  const group = await screen.findByRole("region", { name: "Source section" });
  fireEvent.click(within(group).getByRole("button", { name: "Source section 的选项" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "重命名" }));
  await saveSectionName("  Retry section  ");
  const input = screen.getByRole<HTMLInputElement>("textbox", { name: "分区名称" });
  expect(input.readOnly).toBe(true);
  fireEvent.keyDown(input, { key: "Escape" });
  expect(screen.getByRole("dialog", { name: "重命名分区" })).toBeTruthy();
  await act(async () => { reject(new Error("Actual HTTP fixture failure")); });
  expect((await screen.findByRole("alert")).textContent).toBe("无法保存更改。请重试");
  expect(input.value).toBe("  Retry section  ");
  expect(useAppStore.getState().draft).toBe("Keep the active draft");
  mocks.fetch.mockImplementation(base);
  fireEvent.submit(input.closest("form")!);
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  const saves = mocks.fetch.mock.calls.filter(([, options]) => options?.method === "PATCH");
  expect(saves).toHaveLength(2);
  expect(saves.every(([url, options]) => url.searchParams.get("session_id") === "original-window-session" && options.body === JSON.stringify({ name: "Retry section" }))).toBe(true);
});

it("records row create Undo and redoes one create with members through the actual dialog", async () => {
  const { dispatchQueuedMessageHistory, resetQueuedMessageHistoryForTests, waitForQueuedMessageHistory } = await import("../composer/queued-message-undo");
  resetQueuedMessageHistoryForTests();
  try {
    render(<ConversationsTab conversationId="direct" onSetConfirmDialog={vi.fn()} />);
    const group = await screen.findByRole("region", { name: "Source section" });
    const row = within(group).getByText("Direct source task").closest<HTMLElement>('[data-session-row="true"]')!;
    fireEvent.contextMenu(row);
    fireEvent.click(screen.getByRole("menuitem", { name: "移至分区", exact: true }));
    fireEvent.click(screen.getByRole("menuitem", { name: "新建分区…" }));
    await saveSectionName("Created section");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    mocks.fetch.mockClear();
    expect(dispatchQueuedMessageHistory("undo")).toBe(true);
    await act(async () => { await waitForQueuedMessageHistory(); });
    expect(mocks.fetch.mock.calls.map(([url, options]) => [url.pathname, options.method])).toEqual([
      ["/api/thread-metadata/sections/move", "POST"], ["/api/thread-metadata/sections/created-section", "DELETE"],
    ]);
    mocks.fetch.mockClear();
    expect(dispatchQueuedMessageHistory("redo")).toBe(true);
    await act(async () => { await waitForQueuedMessageHistory(); });
    expect(mocks.fetch.mock.calls).toHaveLength(1);
    const [url, options] = mocks.fetch.mock.calls[0];
    expect(url.pathname).toBe("/api/thread-metadata/sections");
    expect(JSON.parse(options.body)).toEqual({ name: "Created section", item_keys: ["thread:direct"], after_section_id: "source-section" });
    expect(useAppStore.getState().draft).toBe("Keep the active draft");
  } finally { resetQueuedMessageHistoryForTests(); }
});

it("W10UX-11: resolves cross-section DnD targets (including empty sections) and records undo/redo for section CRUD and batch archive", async () => {
  const {
    resolveSectionDragOutcome,
    sectionDndDropId,
    sectionItemDndId,
  } = await import("./SidebarSections");
  const {
    dispatchQueuedMessageHistory,
    resetQueuedMessageHistoryForTests,
    waitForQueuedMessageHistory,
  } = await import("../composer/queued-message-undo");
  resetQueuedMessageHistoryForTests();

  const visibleBySection = new Map<string, string[]>([
    ["sec-a", ["thread:t1", "thread:t2"]],
    ["sec-b", ["thread:t3"]],
    ["sec-empty", []],
  ]);
  expect(resolveSectionDragOutcome({
    activeId: sectionItemDndId("sec-a", "thread:t1"),
    overId: sectionItemDndId("sec-b", "thread:t3"),
    pointerY: 10,
    overRect: { top: 0, height: 40 },
    sectionIds: ["sec-a", "sec-b", "sec-empty"],
    visibleKeysBySection: visibleBySection,
  })).toEqual({
    type: "move-across-sections",
    movedKey: "thread:t1",
    fromSectionId: "sec-a",
    toSectionId: "sec-b",
    beforeKey: "thread:t3",
  });
  expect(resolveSectionDragOutcome({
    activeId: sectionItemDndId("sec-a", "thread:t1"),
    overId: sectionDndDropId("sec-empty"),
    pointerY: 10,
    overRect: { top: 0, height: 40 },
    sectionIds: ["sec-a", "sec-b", "sec-empty"],
    visibleKeysBySection: visibleBySection,
  })).toEqual({
    type: "move-across-sections",
    movedKey: "thread:t1",
    fromSectionId: "sec-a",
    toSectionId: "sec-empty",
    beforeKey: null,
  });

  try {
    render(<ConversationsTab conversationId="direct" onSetConfirmDialog={vi.fn()} />);
    const group = await screen.findByRole("region", { name: "Source section" });

    // Rename section -> undo restores previous name -> redo reapplies new name
    fireEvent.click(within(group).getByRole("button", { name: "Source section 的选项" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "重命名" }));
    await saveSectionName("Renamed section");
    await waitFor(() => expect(mocks.fetch.mock.calls.some(([url, opt]) => url.pathname === "/api/thread-metadata/sections/source-section" && opt?.method === "PATCH")).toBe(true));
    mocks.fetch.mockClear();
    expect(dispatchQueuedMessageHistory("undo")).toBe(true);
    await act(async () => { await waitForQueuedMessageHistory(); });
    expect(mocks.fetch).toHaveBeenCalledWith(
      expect.objectContaining({ pathname: "/api/thread-metadata/sections/source-section" }),
      expect.objectContaining({ method: "PATCH", body: JSON.stringify({ name: "Source section" }) }),
    );
    mocks.fetch.mockClear();
    expect(dispatchQueuedMessageHistory("redo")).toBe(true);
    await act(async () => { await waitForQueuedMessageHistory(); });
    expect(mocks.fetch).toHaveBeenCalledWith(
      expect.objectContaining({ pathname: "/api/thread-metadata/sections/source-section" }),
      expect.objectContaining({ method: "PATCH", body: JSON.stringify({ name: "Renamed section" }) }),
    );

    // Delete section -> undo restores both ordered members in the same mutation.
    mocks.fetch.mockClear();
    fireEvent.click(within(group).getByRole("button", { name: "Source section 的选项" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "移除分区" }));
    await waitFor(() => expect(mocks.fetch.mock.calls.some(([url, opt]) => url.pathname === "/api/thread-metadata/sections/source-section" && opt?.method === "DELETE")).toBe(true));
    mocks.fetch.mockClear();
    expect(dispatchQueuedMessageHistory("undo")).toBe(true);
    await act(async () => { await waitForQueuedMessageHistory(); });
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    const [restoreUrl, restoreOptions] = mocks.fetch.mock.calls[0];
    expect(restoreUrl.pathname).toBe("/api/thread-metadata/sections");
    expect(restoreUrl.searchParams.get("logical_section_id")).toBe("source-section");
    expect(restoreOptions.method).toBe("POST");
    expect(JSON.parse(restoreOptions.body)).toEqual({
      name: "Source section", item_keys: ["thread:direct", "project:c:/project"],
    });

    // Section batch archive -> undo unarchives all archived chats
    mocks.archive.mockClear();
    fireEvent.click(within(group).getByRole("button", { name: "Source section 的选项" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "归档聊天" }));
    await waitFor(() => expect(mocks.archive).toHaveBeenCalledTimes(8));
    mocks.archive.mockClear();
    expect(dispatchQueuedMessageHistory("undo")).toBe(true);
    await act(async () => { await waitForQueuedMessageHistory(); });
    expect(mocks.archive).toHaveBeenCalledTimes(8);
    expect(mocks.archive.mock.calls.every(([, archived]) => archived === false)).toBe(true);
  } finally {
    resetQueuedMessageHistoryForTests();
  }
});

it("keeps opaque context menu --shadow-lg parity and matches :where([data-theme=dark]) on shell menus at root and nested dark scopes", () => {
  const sectionStyle = document.createElement("style");
  sectionStyle.textContent = readFileSync(resolve(__dirname, "./SidebarSectionMenu.css"), "utf8");
  const shellStyle = document.createElement("style");
  shellStyle.textContent = readFileSync(resolve(__dirname, "./shell.css"), "utf8");
  document.head.append(sectionStyle, shellStyle);
  const prevTheme = document.documentElement.getAttribute("data-theme");
  const nestedDark = document.createElement("div");
  nestedDark.setAttribute("data-theme", "dark");
  document.body.append(nestedDark);
  try {
    const convMenu = document.createElement("div");
    convMenu.className = "context-menu-surface mc-conversation-menu";
    convMenu.setAttribute("data-point-menu", "root");
    const sideRightMenu = document.createElement("div");
    sideRightMenu.className = "context-menu-surface mc-sidebar-section-menu";
    sideRightMenu.setAttribute("data-side", "right");
    const activityMenu = document.createElement("div");
    // ActivityViewOptions.tsx renders ContextMenu with "mc-sidebar-section-menu mc-activity-options-menu".
    activityMenu.className = "context-menu-surface mc-sidebar-section-menu mc-activity-options-menu";
    const modeMenu = document.createElement("div");
    modeMenu.className = "mc-sidebar-mode-menu";
    document.body.append(convMenu, sideRightMenu, activityMenu, modeMenu);

    const assertScopes = (
      el: HTMLElement,
      prop: "--menu-shadow" | "box-shadow",
      check: (val: string, dark: boolean) => void,
    ) => {
      document.documentElement.setAttribute("data-theme", "light");
      document.body.append(el);
      check(getComputedStyle(el).getPropertyValue(prop).trim(), false);

      document.documentElement.setAttribute("data-theme", "dark");
      check(getComputedStyle(el).getPropertyValue(prop).trim(), true);

      document.documentElement.setAttribute("data-theme", "light");
      nestedDark.append(el);
      check(getComputedStyle(el).getPropertyValue(prop).trim(), true);
      el.remove();
    };

    for (const opaque of [convMenu, sideRightMenu]) {
      assertScopes(opaque, "--menu-shadow", (val, dark) => {
        expect(val.match(/var\(--section-menu-ring\)/g)).toHaveLength(1);
        expect(val).toContain("0 4px 8px -2px #0000001a");
        if (dark) expect(val).toContain("inset var(--section-menu-ring)");
        else expect(val).not.toContain("inset");
      });
    }

    assertScopes(activityMenu, "--menu-shadow", (val, dark) => {
      expect(getComputedStyle(activityMenu).getPropertyValue("--section-menu-ring").trim()).toBe("0 0 0 .5px var(--codex-border-default)");
      expect(val.match(/var\(--section-menu-ring\)/g)).toHaveLength(1);
      expect(val).toContain("0 8px 16px -4px #0000001f");
      if (dark) expect(val).toContain("inset var(--section-menu-ring)");
      else expect(val).not.toContain("inset");
    });

    assertScopes(modeMenu, "box-shadow", (val, dark) => {
      expect(val.match(/0 0 0 \.5px/g)).toHaveLength(1);
      expect(val).toContain("0 8px 16px -4px #0000001f");
      if (dark) expect(val).toMatch(/^inset 0 0 0 \.5px /);
      else expect(val).not.toContain("inset");
    });
  } finally {
    if (prevTheme === null) document.documentElement.removeAttribute("data-theme");
    else document.documentElement.setAttribute("data-theme", prevTheme);
    nestedDark.remove();
    sectionStyle.remove();
    shellStyle.remove();
  }
});
