/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAppStore } from "../stores";
import { handleSessionEvent } from "../chat/session-events";
import type { ServerEvent, SidebarOrderPayload } from "../protocol/events";
import { ConversationsTab } from "./ConversationsTab";
import { pushToast } from "../overlays/ToastContainer";
import { desktop } from "../desktop/runtime";
import { MINICODE_THREAD_DRAG_MIME } from "../composer/pasted-text";

const mocks = vi.hoisted(() => ({ send: vi.fn(), switch: vi.fn(async () => true) }));
vi.mock("../protocol/ws-outbox", () => ({ sendClientCommand: vi.fn(() => true), sendClientCommandAwaitResult: mocks.send,
  commandResultSucceeded: (event: { level: string }) => !["error", "failed"].includes(event.level) }));
vi.mock("../desktop/runtime", () => ({ isDesktop: () => false, desktop: vi.fn(), runtime: () => undefined, revealPath: vi.fn() }));
vi.mock("../workspace/open-workspace-folder", () => ({ openWorkspaceFolder: vi.fn() }));
vi.mock("../overlays/ToastContainer", () => ({ pushToast: vi.fn() }));

const records = ["alpha", "hidden", "bravo", "charlie", "other", "pinned", "recent-one", "recent-two", "recent-three"].map((id, index) => ({
  id, title: id, workspace_root: id.startsWith("recent-") ? null : id === "other" ? "C:/Other" : "C:/Alpha", updated_at: `2026-10-15T00:00:0${index}Z`,
  pinned: id === "pinned", archived: id === "hidden", has_unread_turn: id === "alpha",
}));
const initialOrder = (mode: "manual" | "updated_at" = "manual"): SidebarOrderPayload => ({ revision: 1, sort_mode: mode,
  project_order: ["c:/alpha", "c:/other"], project_thread_orders: { "c:/alpha": ["alpha", "hidden", "bravo", "charlie", "pinned"], "c:/other": ["other"] },
  recent_thread_ids: ["recent-three", "recent-one", "recent-two"],
});
let revision = 0;
const publish = (sidebarOrder = initialOrder()) => act(() => {
  handleSessionEvent({ type: "conversation.list", inventory_instance_id: "c".repeat(32), inventory_revision: ++revision,
    active_conversation_id: "alpha", conversation_id: "alpha", pinned_conversation_ids: ["pinned"], pinned_sort_mode: "manual",
    sidebar_order: sidebarOrder, conversations: records,
  } as ServerEvent, { textStreamBuffer: { push: vi.fn(), flush: vi.fn(), destroy: vi.fn() }, thinkingStreamBuffer: { push: vi.fn(), flush: vi.fn(), destroy: vi.fn() } });
});
const project = () => screen.getByRole("region", { name: "工作区 Alpha" });
const recent = () => screen.getByRole("region", { name: "最近" });
const rowTitles = (region: HTMLElement) => [...region.querySelectorAll("[data-session-row]")].map(row => row.querySelector("button")!.textContent!.trim());
const primary = (region: HTMLElement, title: string) => within(region).getByRole("button", { name: title, exact: true });
const openSort = (section: "项目" | "聊天") => {
  const trigger = screen.getByRole("button", { name: `${section}侧边栏选项` });
  fireEvent.click(trigger);
  const root = screen.getByRole("menu", { name: `${section}侧边栏选项` });
  const sort = within(root).getByRole("menuitem", { name: section === "项目" ? "聊天排序方式" : "排序方式" });
  fireEvent.click(sort);
  return { trigger, root, sort };
};
beforeEach(() => {
  vi.mocked(desktop).mockReset();
  revision = 0; mocks.send.mockReset().mockImplementation(async (command: { type: string }) => ({ type: "command.result", command: command.type, level: "success", message: "", data: {} }));
  mocks.switch.mockClear(); vi.mocked(pushToast).mockClear(); localStorage.removeItem("minicode.sidebar.conversations.state");
  localStorage.removeItem("minicode.sidebar.organizeMode");
  localStorage.setItem("minicode.sidebar.showProjectChatsInRecents", "false");
  useAppStore.setState({ conversationId: "alpha", pendingConversationSwitchId: null, pendingConversationCreateId: null, appMode: "cowork",
    requestConversationSwitch: mocks.switch, workingDirectory: "C:/Alpha", isConnected: false, isStreaming: false, conversationStreaming: {},
    conversations: [], conversationInventoryInstanceId: null, conversationInventoryRevision: 0, pinnedConversationIds: [], pinnedConversationSortMode: "manual", sidebarOrder: null,
    draft: "Original unsent reader draft", messages: [], conversationMessages: {}, conversationWorkbenchStates: {}, attachments: [],
    pendingApproval: null, approvalQueue: [], pendingAskUser: null, askUserQueue: [], pendingDiffReview: null, diffReviewQueue: [], runtimeSession: null,
    recentWorkspaces: [{ path: "C:/Alpha", name: "Alpha", projectType: "unknown", lastOpened: 1 }, { path: "C:/Other", name: "Other", projectType: "unknown", lastOpened: 2 }],
  }); publish();
});
afterEach(cleanup);

it("Source manual project Alt move addresses only that occurrence and canonical inventory preserves the reader", async () => {
  const original = useAppStore.getState();
  render(<ConversationsTab conversationId="alpha" onSetConfirmDialog={vi.fn()} />);
  expect(rowTitles(project())).toEqual(["alpha", "bravo", "charlie"]);
  const button = primary(project(), "bravo"); button.focus(); fireEvent.keyDown(button, { key: "ArrowUp", altKey: true });
  await waitFor(() => expect(mocks.send).toHaveBeenCalledWith({ type: "sidebar.project.thread.reorder", project_id: "C:/Alpha",
    moved_conversation_id: "bravo", before_conversation_id: "alpha", visible_conversation_ids: ["alpha", "bravo", "charlie"] }, "sidebar.project.thread.reorder", expect.anything()));
  publish({ ...initialOrder(), revision: 2, project_thread_orders: { "c:/alpha": ["bravo", "hidden", "alpha", "charlie", "pinned"], "c:/other": ["other"] } });
  expect(rowTitles(project())).toEqual(["bravo", "alpha", "charlie"]);
  expect(rowTitles(recent())).toEqual(["recent-three", "recent-one", "recent-two"]);
  expect(useAppStore.getState().pinnedConversationIds).toEqual(["pinned"]);
  expect(useAppStore.getState().attachments).toBe(original.attachments);
  expect(useAppStore.getState().conversations.find(item => item.id === "alpha")?.hasUnreadTurn).toBe(true);
  expect(useAppStore.getState()).toMatchObject({ conversationId: "alpha", workingDirectory: "C:/Alpha", draft: original.draft });
  expect(mocks.switch).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(button);
});

it("recents can reorder a second project occurrence without moving the project row", async () => {
  localStorage.removeItem("minicode.sidebar.showProjectChatsInRecents");
  publish({ ...initialOrder(), revision: 2, recent_thread_ids: ["bravo", "recent-one", "recent-two", "recent-three", "other", "alpha", "charlie"] });
  render(<ConversationsTab conversationId="alpha" onSetConfirmDialog={vi.fn()} />);
  const button = primary(recent(), "bravo");
  button.focus(); fireEvent.keyDown(button, { key: "ArrowDown", altKey: true });
  await waitFor(() => expect(mocks.send).toHaveBeenCalledWith({ type: "sidebar.recent.reorder", moved_conversation_id: "bravo",
    before_conversation_id: "recent-two", visible_conversation_ids: ["bravo", "recent-one", "recent-two", "recent-three", "other", "alpha", "charlie"] },
    "sidebar.recent.reorder", expect.anything()));
  expect(rowTitles(project())).toEqual(["alpha", "bravo", "charlie"]);
  expect(mocks.switch).not.toHaveBeenCalled();
});

it("Source Recents uses its own manual order and does not write project order", async () => {
  render(<ConversationsTab conversationId="alpha" onSetConfirmDialog={vi.fn()} />);
  const button = primary(recent(), "recent-three"); button.focus(); fireEvent.keyDown(button, { key: "ArrowDown", altKey: true });
  await waitFor(() => expect(mocks.send).toHaveBeenCalledWith({ type: "sidebar.recent.reorder", moved_conversation_id: "recent-three",
    before_conversation_id: "recent-two", visible_conversation_ids: ["recent-three", "recent-one", "recent-two"] }, "sidebar.recent.reorder", expect.anything()));
  publish({ ...initialOrder(), revision: 2, recent_thread_ids: ["recent-one", "recent-three", "recent-two"] });
  expect(rowTitles(recent())).toEqual(["recent-one", "recent-three", "recent-two"]);
  expect(rowTitles(project())).toEqual(["alpha", "bravo", "charlie"]);
});

it("extends and shrinks a local selection from the current chat without navigating or activating the other rows", () => {
  render(<ConversationsTab conversationId="alpha" onSetConfirmDialog={vi.fn()} />);
  const selected = () => [...project().querySelectorAll<HTMLElement>('[data-app-action-sidebar-thread-selected="true"]')]
    .map(row => row.dataset.sessionThreadId);
  const shift = (title: string) => fireEvent.click(primary(project(), title), { shiftKey: true });
  expect(selected()).toEqual(["alpha"]);
  expect(shift("charlie")).toBe(false);
  expect(selected()).toEqual(["alpha", "bravo", "charlie"]);
  expect(primary(project(), "alpha").getAttribute("aria-current")).toBe("page");
  expect(primary(project(), "charlie").getAttribute("aria-current")).toBeNull();
  expect(shift("bravo")).toBe(false);
  expect(selected()).toEqual(["alpha", "bravo"]);
  expect(shift("alpha")).toBe(false);
  expect(selected()).toEqual(["alpha"]);
  expect(mocks.switch).not.toHaveBeenCalled();
  expect(mocks.send).not.toHaveBeenCalled();
  expect(useAppStore.getState().draft).toBe("Original unsent reader draft");
  shift("charlie");
  fireEvent.click(primary(project(), "bravo"));
  expect(selected()).toEqual(["alpha"]);
  expect(mocks.switch).toHaveBeenCalledExactlyOnceWith("bravo");
});

it("uses the clicked list for reverse Shift ranges, leaving action buttons and unrelated lists alone", () => {
  useAppStore.setState({ conversationId: "charlie" });
  render(<ConversationsTab conversationId="charlie" onSetConfirmDialog={vi.fn()} />);
  const selected = () => [...project().querySelectorAll<HTMLElement>('[data-app-action-sidebar-thread-selected="true"]')]
    .map(row => row.dataset.sessionThreadId);
  fireEvent.click(primary(project(), "alpha"), { shiftKey: true });
  expect(selected()).toEqual(["alpha", "bravo", "charlie"]);
  const action = primary(project(), "bravo").closest("[data-session-row]")!.querySelector<HTMLButtonElement>(".mc-session-action-rail button")!;
  fireEvent.click(action, { shiftKey: true });
  expect(mocks.switch).not.toHaveBeenCalled();
  expect(selected()).toEqual(["alpha", "bravo", "charlie"]);
  fireEvent.click(primary(recent(), "recent-two"), { shiftKey: true });
  expect(mocks.switch).toHaveBeenCalledExactlyOnceWith("recent-two");
  expect(selected()).toEqual(["charlie"]);
});

it("preserves one active occurrence when a Shift range collapses to a chat shown in two lists", () => {
  localStorage.removeItem("minicode.sidebar.showProjectChatsInRecents");
  publish({ ...initialOrder(), revision: 2, recent_thread_ids: ["bravo", "alpha", "charlie"] });
  render(<ConversationsTab conversationId="alpha" onSetConfirmDialog={vi.fn()} />);
  const selected = () => [...document.querySelectorAll<HTMLElement>('[data-app-action-sidebar-thread-selected="true"]')];
  fireEvent.click(primary(recent(), "bravo"), { shiftKey: true });
  expect(selected().map(row => row.dataset.sessionThreadId).sort()).toEqual(["alpha", "alpha", "bravo", "bravo"]);
  fireEvent.click(primary(recent(), "alpha"), { shiftKey: true });
  expect(selected()).toEqual([primary(project(), "alpha").closest("[data-session-row]")]);
  expect(mocks.switch).not.toHaveBeenCalled();
});

it("keeps selection order on a single pointer drop and invalidates a drag when its owner or sources change", async () => {
  const { container } = render(<><ConversationsTab conversationId="alpha" onSetConfirmDialog={vi.fn()} /><div className="composer-container" /></>);
  const composer = container.querySelector<HTMLElement>(".composer-container")!;
  const leave = vi.fn(), drop = vi.fn((event: DragEvent) => JSON.parse(event.dataTransfer!.getData(MINICODE_THREAD_DRAG_MIME)));
  composer.addEventListener("dragover", event => event.preventDefault());
  composer.addEventListener("dragleave", leave);
  composer.addEventListener("drop", drop);
  const point = Object.getOwnPropertyDescriptor(document, "elementFromPoint");
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: (x: number) => x > 300 ? composer : project() });
  vi.stubGlobal("DataTransfer", class {
    data = new Map<string, string>();
    setData(key: string, value: string) { this.data.set(key, value); }
    getData(key: string) { return this.data.get(key); }
  });
  vi.stubGlobal("DragEvent", class extends MouseEvent {
    dataTransfer: DataTransfer | null;
    constructor(name: string, init: DragEventInit) { super(name, init); this.dataTransfer = init.dataTransfer ?? null; }
  });
  const pointer = (type: string, clientX: number) => Object.assign(
    new MouseEvent(type, { bubbles: true, button: 0, clientX, clientY: 301 }), { isPrimary: true },
  );
  const drag = (title: string, to = 510) => {
    fireEvent(primary(project(), title), pointer("pointerdown", 82));
    fireEvent(document, pointer("pointermove", 96));
    fireEvent(document, pointer("pointermove", to));
    return [...document.querySelectorAll(".mc-sidebar-thread-drag-preview")].map(item => item.textContent);
  };
  const release = async (x = 510) => {
    fireEvent(document, pointer("pointerup", x));
    await waitFor(() => expect(document.querySelector(".mc-sidebar-thread-drag-preview")).toBeNull());
  };
  try {
    fireEvent.click(primary(project(), "bravo"), { shiftKey: true });
    expect(drag("charlie")).toEqual(["charlie"]);
    await release();
    expect(drop.mock.results[0].value).toMatchObject({ threadId: "charlie" });
    expect(drag("bravo", 120)).toEqual(["bravo", "alpha"]);
    expect(document.querySelector(".mc-pinned-drop-line")).toBeNull();
    await release(120);
    expect(drag("bravo")).toEqual(["bravo", "alpha"]);
    await release();
    expect(drop.mock.results[1].value).toMatchObject({ kind: "thread", threads: [{ threadId: "alpha" }, { threadId: "bravo" }] });
    expect(drag("alpha")).toEqual(["alpha", "bravo"]);
    leave.mockClear();
    act(() => useAppStore.setState(state => ({ conversations: state.conversations.filter(item => item.id !== "bravo") })));
    expect(leave).toHaveBeenCalledOnce();
    await release();
    expect(drag("charlie")).toEqual(["charlie"]);
    leave.mockClear();
    act(() => useAppStore.setState({ pendingConversationSwitchId: "charlie" }));
    expect(leave).toHaveBeenCalledOnce();
    act(() => useAppStore.setState({ pendingConversationSwitchId: null }));
    await release();
    expect(drop).toHaveBeenCalledTimes(2);
    expect(mocks.send).not.toHaveBeenCalled();
    expect(mocks.switch).not.toHaveBeenCalled();
  } finally {
    fireEvent.keyDown(document, { key: "Escape", code: "Escape" });
    if (point) Object.defineProperty(document, "elementFromPoint", point);
    else Reflect.deleteProperty(document, "elementFromPoint");
    vi.unstubAllGlobals();
  }
});

it.each(["recent", "project"])("keeps the %s conversation preview draggable with automatic sorting and no reorder target", async scope => {
  publish(initialOrder("updated_at"));
  render(<ConversationsTab conversationId="alpha" onSetConfirmDialog={vi.fn()} />);
  const region = scope === "project" ? project() : recent();
  const titles = rowTitles(region);
  const row = primary(region, titles[0]);
  const items = [...region.querySelectorAll<HTMLElement>("[data-sidebar-sort-id]")];
  items.forEach((item, index) => vi.spyOn(item, "getBoundingClientRect").mockReturnValue(new DOMRect(50, 254 + index * 31, 174, 30)));
  const pointer = (type: string, clientY: number) => Object.assign(
    new MouseEvent(type, { bubbles: true, button: 0, clientX: 82, clientY }), { isPrimary: true },
  );
  expect(row.closest("[data-session-row]")!.getAttribute("draggable")).toBeNull();
  fireEvent.keyDown(row, { key: "ArrowDown", altKey: true });
  fireEvent(row, pointer("pointerdown", 272));
  fireEvent(document, pointer("pointermove", 282));
  fireEvent(document, pointer("pointermove", 310));
  const preview = document.querySelector<HTMLElement>("[data-sidebar-thread-drag-overlay]")!;
  expect(preview.dataset.sidebarSortOverlay).toBe(scope);
  expect(preview.textContent).toBe(titles[0]);
  expect(document.querySelector(".mc-pinned-drop-line")).toBeNull();
  fireEvent(document, pointer("pointerup", 310));
  await waitFor(() => expect(preview.isConnected).toBe(false));
  expect(rowTitles(region)).toEqual(titles);
  expect(mocks.send).not.toHaveBeenCalled();
  expect(mocks.switch).not.toHaveBeenCalled();
  expect(useAppStore.getState().draft).toBe("Original unsent reader draft");
});

it("reads desktop zoom only on thread pickup and recovers after PointerSensor cancels on resize", async () => {
  const zoom = vi.fn(() => 1.25);
  render(<ConversationsTab conversationId="alpha" onSetConfirmDialog={vi.fn()} />);
  vi.mocked(desktop).mockReturnValue({ vscodeWorkbench: { getParentZoomFactor: zoom } } as ReturnType<typeof desktop>);
  const row = primary(project(), "bravo");
  const pointer = (type: string, clientY: number) => Object.assign(
    new MouseEvent(type, { bubbles: true, button: 0, clientX: 82, clientY }), { isPrimary: true },
  );
  expect(zoom).not.toHaveBeenCalled();
  fireEvent(row, pointer("pointerdown", 270));
  fireEvent(document, pointer("pointermove", 281));
  fireEvent(document, pointer("pointermove", 305));
  const preview = document.querySelector<HTMLElement>("[data-sidebar-thread-drag-overlay]")!;
  const measurement = preview.parentElement!;
  expect(measurement.style.zoom).toBe("0.8");
  expect(measurement.parentElement!.style.scale).toBe("0.8");
  fireEvent(window, new Event("resize"));
  await waitFor(() => expect(preview.isConnected).toBe(false));
  zoom.mockReturnValue(Number.NaN);
  fireEvent(row, pointer("pointerdown", 270));
  fireEvent(document, pointer("pointermove", 281));
  const next = document.querySelector<HTMLElement>("[data-sidebar-thread-drag-overlay]")!.parentElement!;
  expect(next.style.transform).toBe("");
  expect(next.parentElement!.style.scale).toBe("");
  fireEvent.keyDown(document, { key: "Escape", code: "Escape" });
  await waitFor(() => expect(next.isConnected).toBe(false));
  expect(zoom).toHaveBeenCalledTimes(2);
  expect(mocks.send).not.toHaveBeenCalled();
});

it("project titles reorder independently while recent activity blocks only chat occurrence reordering", async () => {
  publish(initialOrder("updated_at"));
  render(<ConversationsTab conversationId="alpha" onSetConfirmDialog={vi.fn()} />);
  const chat = primary(project(), "bravo"); chat.focus(); fireEvent.keyDown(chat, { key: "ArrowUp", altKey: true });
  expect(mocks.send).not.toHaveBeenCalled();
  const heading = screen.getByRole("button", { name: "Other", exact: true }); heading.focus(); fireEvent.keyDown(heading, { key: "ArrowUp", altKey: true });
  await waitFor(() => expect(mocks.send).toHaveBeenCalledWith({ type: "sidebar.project.reorder", moved_project_id: "C:/Other",
    before_project_id: "C:/Alpha", visible_project_ids: ["C:/Alpha", "C:/Other"] }, "sidebar.project.reorder", expect.anything()));
  publish({ ...initialOrder("updated_at"), revision: 2, project_order: ["c:/other", "c:/alpha"] });
  expect([...screen.getByRole("list", { name: "项目顺序" }).children].map(slot => slot.querySelector("section")!.getAttribute("aria-label")))
    .toEqual(["工作区 Other", "工作区 Alpha"]);
  expect(useAppStore.getState().sidebarOrder?.sort_mode).toBe("updated_at");
  expect(useAppStore.getState().recentWorkspaces.map(item => item.path)).toEqual(["C:/Alpha", "C:/Other"]);
});

it("both actual Source options menus share the same sort action and expose real radio semantics", async () => {
  publish(initialOrder("updated_at"));
  mocks.send.mockImplementation(async (command: { type: string }) => {
    if (command.type === "sidebar.sort.set") publish({ ...initialOrder("manual"), revision: 2 });
    return { type: "command.result", command: command.type, level: "success", message: "", data: {} };
  });
  render(<ConversationsTab conversationId="alpha" onSetConfirmDialog={vi.fn()} />);
  openSort("项目");
  expect(screen.getAllByRole("menuitemradio").map(item => item.textContent?.trim())).toEqual(["最近更新", "手动排序"]);
  expect(screen.getByRole("menuitemradio", { name: "最近更新" }).getAttribute("aria-checked")).toBe("true");
  fireEvent.click(screen.getByRole("menuitemradio", { name: "手动排序" }));
  await waitFor(() => expect(mocks.send).toHaveBeenCalledWith({ type: "sidebar.sort.set", scope: "projects", mode: "manual", project_thread_seeds: {
    "C:/Alpha": ["charlie", "bravo", "alpha"], "C:/Other": ["other"],
  } }, "sidebar.sort.set", expect.anything()));
  const { trigger, root, sort } = openSort("聊天");
  const manual = screen.getByRole("menuitemradio", { name: "手动排序" });
  expect(manual.getAttribute("aria-checked")).toBe("true");
  manual.focus();
  fireEvent.keyDown(manual, { key: "ArrowUp" });
  expect(document.activeElement).toBe(screen.getByRole("menuitemradio", { name: "最近更新" }));
  fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
  expect(document.activeElement).toBe(manual);
  expect(screen.getAllByRole("menu")).toHaveLength(2);
  expect(sort.getAttribute("aria-expanded")).toBe("true");
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  expect(screen.getByRole("menu")).toBe(root);
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
  expect(sort.getAttribute("aria-expanded")).toBe("false");
  expect(document.activeElement).toBe(sort);
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  expect(screen.queryByRole("menu")).toBeNull();
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  expect(document.activeElement).toBe(trigger);
});

it("a rejected reorder restores canonical order without changing drafts, unread or another occurrence", async () => {
  mocks.send.mockResolvedValue({ type: "command.result", command: "sidebar.project.thread.reorder", level: "error", message: "Project membership changed", data: {} });
  render(<ConversationsTab conversationId="alpha" onSetConfirmDialog={vi.fn()} />);
  fireEvent.keyDown(primary(project(), "bravo"), { key: "ArrowUp", altKey: true });
  await waitFor(() => expect(pushToast).toHaveBeenCalledWith("Project membership changed", "error", 6000));
  expect(rowTitles(project())).toEqual(["alpha", "bravo", "charlie"]);
  expect(rowTitles(recent())).toEqual(["recent-three", "recent-one", "recent-two"]);
  expect(useAppStore.getState().draft).toBe("Original unsent reader draft");
});

it("an older sidebar receipt cannot roll back newer sort state even inside a newer conversation inventory", () => {
  publish({ ...initialOrder(), revision: 9, project_order: ["c:/other", "c:/alpha"] });
  publish({ ...initialOrder("updated_at"), revision: 8 });
  expect(useAppStore.getState().sidebarOrder).toMatchObject({ revision: 9, sort_mode: "manual", project_order: ["c:/other", "c:/alpha"] });
});
