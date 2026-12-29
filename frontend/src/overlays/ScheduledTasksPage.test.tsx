/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LanguageProvider } from "../i18n";
import { useAppStore } from "../stores";
import type { ScheduledTaskEntry, ScheduledTaskRunEntry } from "../stores/types";
import { closeAutomations, getAutomationsPageState, openAutomations, toggleAutomationsSidebar } from "../lib/automations-navigation";
import { handlePeripheralEvent } from "../chat/peripheral-events";
import type { ServerEvent } from "../protocol/events";
import { ScheduledTasksPage } from "./ScheduledTasksPage";

const mocks = vi.hoisted(() => ({ send: vi.fn(), toast: vi.fn(), confirm: vi.fn(), preferences: vi.fn() }));
vi.mock("../protocol/ws-outbox", () => ({ sendClientCommandAwaitResult: mocks.send,
  commandResultSucceeded: (event: { level?: string }) => event.level !== "error" && event.level !== "failed" }));
vi.mock("./ToastContainer", () => ({ pushToast: mocks.toast }));
vi.mock("./DialogService", () => ({ showConfirm: mocks.confirm }));
vi.mock("../desktop/runtime", () => ({ desktop: () => undefined, getDesktopPreferences: mocks.preferences }));

const task = (id: string, root: string, conversationId: string, enabled = true): ScheduledTaskEntry => ({ id, name: `${id} task`, prompt: `Inspect ${id}`,
  schedule: "RRULE:FREQ=MINUTELY;INTERVAL=2", kind: "heartbeat", conversation_id: conversationId, workspace_root: root,
  timezone: "Asia/Shanghai", permission_mode: "auto", isolation: "workspace", enabled });
const ack = (command: string, data: Record<string, unknown>) => ({ type: "command.result", command, level: "success", message: "", data });
let tasksA: ScheduledTaskEntry[];
let tasksB: ScheduledTaskEntry[];
const runA: ScheduledTaskRunEntry = { id: "run-A", task_id: "A", status: "completed", scheduled_at: "2026-10-24T00:00:00Z", conversation_id: "run-chat-A", workspace_root: "C:/A", result_summary: "A completed result" };
const change = (element: HTMLElement, value: string) => fireEvent.change(element, { target: { value } });
const createDialog = () => screen.getByRole("dialog", { name: "设置定时任务" });
const openCreate = () => {
  fireEvent.click(within(screen.getByRole("navigation", { name: "已安排任务文件夹" })).getByRole("button", { name: "新建任务" }));
  return createDialog();
};
async function renderPage() { let view!: ReturnType<typeof render>; await act(async () => { view = render(<ScheduledTasksPage />); }); return view; }

describe("ScheduledTasksPage local navigation and editor chain", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    Object.defineProperty(window, "matchMedia", { configurable: true, value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) });
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => window.setTimeout(() => callback(0), 0));
    vi.stubGlobal("cancelAnimationFrame", (handle: number) => window.clearTimeout(handle));
    if (!getAutomationsPageState().sidebarOpen) toggleAutomationsSidebar();
    closeAutomations();
    tasksA = [task("A", "C:/A", "chat-A")]; tasksB = [task("B", "C:/B", "chat-B", false)];
    useAppStore.setState({ conversationId: "chat-A", pendingConversationSwitchId: null, workingDirectory: "C:/A", permissionMode: "confirm", isConnected: true,
      settingsOpen: false, skillsMarketplaceOpen: false, projectsOpen: false, draft: "A main draft", attachments: [{ id: "A-image", name: "draft.png", type: "image/png", size: 1 }],
      scheduledTasks: tasksA, scheduledTaskRuns: [runA],
      conversations: [{ id: "chat-A", title: "Chat A", workspaceRoot: "C:/A", updatedAt: "today" },
        { id: "chat-B", title: "Chat B", workspaceRoot: "C:/B", updatedAt: "today" },
        { id: "remote-chat", title: "Remote", workspaceRoot: "C:/remote", environment: "remote", updatedAt: "today" }],
      recentWorkspaces: [{ path: "C:/A", name: "Project A", projectType: "node", lastOpened: 1 }, { path: "C:/B", name: "Project B", projectType: "node", lastOpened: 2 }],
      currentProvider: "custom", currentModel: "model-one", modelsSource: "configured", availableModels: ["model-one", "model-two"], availableModelLabels: {},
      availableModelOptions: [{ model: "model-one", reasoningEffortLevels: ["low", "high"], defaultReasoningEffort: "low" }, { model: "model-two", reasoningEffortLevels: ["medium", "high"], defaultReasoningEffort: "medium" }],
    });
    mocks.confirm.mockResolvedValue(true);
    mocks.preferences.mockResolvedValue({ defaultTaskDirectory: "D:/Tasks" });
    mocks.send.mockImplementation(async (command: Record<string, unknown>) => {
      if (command.type === "scheduler.list") return ack("scheduler.list", { tasks: [...tasksA, ...tasksB], runs: [runA] });
      if (command.type === "conversation.create") return ack("conversation.create", { conversation_id: command.conversation_id, created: true, activated: false });
      return ack(String(command.type), { task: { ...command, id: "created-task", enabled: true, workspace_root: command.workspace_root } });
    });
    openAutomations();
  });
  afterEach(async () => {
    cleanup();
    if (vi.isFakeTimers()) await vi.runAllTimersAsync();
    vi.useRealTimers(); vi.unstubAllGlobals(); closeAutomations();
  });

  it("opens an independent Scheduled page with a single local aggregate and filters its sidebar without navigating the reader", async () => {
    await renderPage();
    expect(getAutomationsPageState().open).toBe(true);
    expect(useAppStore.getState()).toMatchObject({ settingsOpen: false, conversationId: "chat-A", workingDirectory: "C:/A", draft: "A main draft" });
    expect(screen.getByRole("navigation", { name: "已安排任务文件夹" })).toBeTruthy();
    const sidebar = screen.getByRole("navigation", { name: "已安排任务文件夹" });
    expect(within(sidebar).getAllByRole("button", { name: "新建任务" })).toHaveLength(1);
    expect(screen.queryByTestId("scheduled-welcome-actions")).toBeNull();
    expect(screen.getAllByTestId(/^scheduled-suggestion-/)).toHaveLength(5);
    expect(document.querySelector(".scheduled-tasks-calendar-icon")).toBeTruthy();
    expect(mocks.send).toHaveBeenCalledExactlyOnceWith({ type: "scheduler.list", scheduler_scope: "global" }, "scheduler.list");
    expect(within(sidebar).getByRole("button", { name: "新建任务", exact: true }).closest(".scheduled-sidebar-heading")).toBeNull();
    expect(document.querySelector('.scheduled-sidebar-heading [data-sidebar-source-icon="filter"]')).toBeTruthy();
    expect(document.querySelector('.scheduled-sidebar-heading [data-sidebar-source-icon="sort"]')).toBeNull();
    expect(document.querySelector('.scheduled-task-group-heading [data-sidebar-source-icon="filter"]')).toBeNull();
    expect(within(sidebar).getByText("已开启")).toBeTruthy();
    expect(screen.getByRole("button", { name: /A task/ })).toBeTruthy(); expect(screen.getByRole("button", { name: /B task/ })).toBeTruthy();
    expect(screen.queryByText("自定义 Cron")).toBeNull(); expect(screen.queryByLabelText("任务权限模式")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "搜索定时任务" })); change(screen.getByRole("textbox", { name: "搜索定时任务" }), "B task");
    expect(screen.queryByRole("button", { name: /A task/ })).toBeNull(); expect(screen.getByRole("button", { name: /B task/ })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "筛选任务" })); fireEvent.click(screen.getByRole("menuitemradio", { name: "进行中" }));
    expect(screen.queryByRole("button", { name: /B task/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "筛选任务" })); fireEvent.click(screen.getByRole("menuitemradio", { name: "已暂停" }));
    expect(screen.getByRole("button", { name: /B task/ })).toBeTruthy();
    expect(useAppStore.getState().draft).toBe("A main draft");
  });

  it("reuses local cron saving from the observed create modal after its reader switches to another project", async () => {
    await renderPage(); const dialog = openCreate();
    const description = within(dialog).getByRole("textbox", { name: "说明…" });
    expect(within(dialog).queryByLabelText("任务名称")).toBeNull();
    expect(within(dialog).getByRole("button", { name: "创建" })).toHaveProperty("disabled", true);
    expect(Array.from((within(dialog).getByLabelText("重复计划") as HTMLSelectElement).options).map(option => option.value)).toEqual(["daily", "weekdays", "weekly", "custom"]);
    change(description, "Inspect local task\nRetain all of these instructions"); change(within(dialog).getByLabelText("重复计划"), "custom");
    expect(within(dialog).getByLabelText("自定义重复单位")).toHaveProperty("value", "weekly");
    expect(within(dialog).getByLabelText("自定义重复间隔")).toHaveProperty("value", "1");
    expect(within(dialog).getByRole("group", { name: "重复日期" })).toBeTruthy();
    expect(within(dialog).queryByRole("button", { name: "编辑计划规则" })).toBeNull();
    change(within(dialog).getByLabelText("自定义重复间隔"), "2");
    fireEvent.click(within(dialog).getByRole("button", { name: "高级" }));
    change(within(dialog).getByLabelText("通知"), "failed_runs_only");
    fireEvent.click(within(dialog).getByRole("switch", { name: "每次运行时都开启新聊天" }));
    change(within(dialog).getByLabelText("定时任务模型"), "model-two"); change(within(dialog).getByLabelText("定时任务思考强度"), "high");
    act(() => useAppStore.setState({ conversationId: "chat-B", workingDirectory: "C:/B", draft: "B hidden workspace draft", attachments: [{ id: "B-image", name: "B.png", type: "image/png", size: 2 }], scheduledTasks: tasksB, scheduledTaskRuns: [] }));
    await act(async () => { fireEvent.click(within(dialog).getByRole("button", { name: "创建" })); });
    const [request] = mocks.send.mock.calls.find(([command]) => command.type === "scheduler.add")!;
    expect(request).toMatchObject({ name: "Inspect local task", prompt: "Inspect local task\nRetain all of these instructions", kind: "cron", conversation_id: "",
      owner_conversation_id: "chat-A", workspace_root: "C:/A", provider: "custom", model: "model-two", reasoning_effort: "high", notification_policy: "failed_runs_only" });
    expect(request.schedule).toContain("FREQ=WEEKLY"); expect(request.schedule).toContain("INTERVAL=2");
    expect(useAppStore.getState()).toMatchObject({ conversationId: "chat-B", workingDirectory: "C:/B", draft: "B hidden workspace draft", attachments: [{ id: "B-image", name: "B.png" }] });
    expect(screen.queryByRole("dialog", { name: "设置定时任务" })).toBeNull();
    expect(screen.getByRole("textbox", { name: "提示词" })).toHaveProperty("value", request.prompt);
    expect(mocks.preferences).not.toHaveBeenCalled();
  });

  it("keeps separate A and B creation drafts when cancelled or hidden and never modifies either main composer", async () => {
    const view = await renderPage();
    let dialog = openCreate(); const inputA = within(dialog).getByRole("textbox", { name: "说明…" }); change(inputA, "Unsubmitted A task");
    fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
    act(() => useAppStore.setState({ conversationId: "chat-B", workingDirectory: "C:/B", draft: "B main draft", scheduledTasks: tasksB, scheduledTaskRuns: [] }));
    dialog = openCreate(); change(within(dialog).getByRole("textbox", { name: "说明…" }), "Unsubmitted B task");
    fireEvent.click(within(dialog).getByRole("button", { name: "关闭对话框" }));
    act(() => useAppStore.setState({ conversationId: "chat-A", workingDirectory: "C:/A", draft: "A main draft", scheduledTasks: tasksA, scheduledTaskRuns: [runA] }));
    dialog = openCreate();
    expect(within(dialog).getByRole("textbox", { name: "说明…" })).toBe(inputA); expect(inputA).toHaveProperty("value", "Unsubmitted A task");
    view.rerender(<ScheduledTasksPage active={false} />); expect(screen.queryByRole("dialog")).toBeNull(); expect(inputA.isConnected).toBe(true);
    view.rerender(<ScheduledTasksPage active />); expect(within(createDialog()).getByRole("textbox", { name: "说明…" })).toBe(inputA);
    expect(useAppStore.getState().draft).toBe("A main draft");
    expect(mocks.send.mock.calls.filter(([command]) => command.type === "scheduler.add")).toHaveLength(0);
  });

  it("retains a rejected creation with its exact error and issues no retry until the user submits again", async () => {
    vi.useFakeTimers(); await renderPage(); const dialog = openCreate();
    change(within(dialog).getByRole("textbox", { name: "说明…" }), "Keep rejected task instructions");
    mocks.send.mockImplementation(async (command: { type: string; conversation_id?: string }) => command.type === "scheduler.add"
      ? { type: "command.result", command: command.type, level: "error", message: "Original scheduler write failure" }
      : command.type === "conversation.create" ? ack("conversation.create", { conversation_id: command.conversation_id, created: true, activated: false }) : ack("scheduler.list", { tasks: [], runs: [] }));
    await act(async () => { fireEvent.click(within(dialog).getByRole("button", { name: "创建" })); });
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(within(createDialog()).getByRole("textbox", { name: "说明…" })).toHaveProperty("value", "Keep rejected task instructions");
    expect(mocks.send.mock.calls.filter(([command]) => command.type === "scheduler.add")).toHaveLength(1);
    expect(mocks.toast).toHaveBeenCalledWith(expect.stringContaining("Original scheduler write failure"), "error");
    await act(async () => { fireEvent.click(within(dialog).getByRole("button", { name: "创建" })); });
    expect(mocks.send.mock.calls.filter(([command]) => command.type === "scheduler.add")).toHaveLength(2);
    expect(mocks.send.mock.calls.filter(([command]) => command.type === "conversation.create")).toHaveLength(1);
    const [created] = mocks.send.mock.calls.find(([command]) => command.type === "conversation.create")!;
    expect(created).toMatchObject({ title: "Keep rejected task instructions", workspace_root: "C:/A", activate: false });
    expect(mocks.send.mock.calls.filter(([command]) => command.type === "scheduler.add").every(([command]) => command.conversation_id === created.conversation_id && command.conversation_id !== "chat-A")).toBe(true);
    expect(useAppStore.getState()).toMatchObject({ conversationId: "chat-A", draft: "A main draft" });
  });

  it("updates a different project's paused task only after its scoped toggle acknowledgement", async () => {
    await renderPage();
    let finish!: (value: unknown) => void;
    mocks.send.mockImplementation((command: { type: string }) => command.type === "scheduler.toggle" ? new Promise(resolve => { finish = resolve; })
      : Promise.resolve(ack("scheduler.list", { tasks: [...tasksA, ...tasksB], runs: [] })));
    const row = screen.getByRole("button", { name: /B task/ }).closest("[role=listitem]")!;
    fireEvent.click(within(row as HTMLElement).getByRole("button", { name: "已安排任务操作" })); fireEvent.click(screen.getByRole("menuitem", { name: "恢复" }));
    expect(within(row as HTMLElement).getByText("已暂停")).toBeTruthy();
    expect(mocks.send).toHaveBeenCalledWith({ type: "scheduler.toggle", task_id: "B", task_workspace_root: "C:/B", scheduler_scope: "global", enabled: true }, "scheduler.toggle");
    tasksB = [{ ...tasksB[0], enabled: true }];
    await act(async () => { finish(ack("scheduler.toggle", { task: tasksB[0] })); });
    expect(within(screen.getByRole("button", { name: /B task/ })).queryByText("已暂停")).toBeNull();
    expect(useAppStore.getState()).toMatchObject({ conversationId: "chat-A", draft: "A main draft", workingDirectory: "C:/A" });
  });

  it("keeps genuine task evidence when the global read fails and does not report an empty successful inventory", async () => {
    const view = await renderPage();
    await act(async () => { view.rerender(<ScheduledTasksPage active={false} />); });
    mocks.send.mockResolvedValue({ level: "error", message: "Global inventory denied" });
    await act(async () => { view.rerender(<ScheduledTasksPage active />); });
    expect(screen.getByRole("alert").textContent).toContain("Global inventory denied");
    expect(screen.getByRole("button", { name: /B task/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /A task/ })).toBeTruthy();
  });

  it("loads the selected task's older run history through its captured owner before opening the actual result chat", async () => {
    const requestConversationSwitch = vi.fn(); useAppStore.setState({ requestConversationSwitch });
    await renderPage(); fireEvent.click(screen.getByRole("button", { name: /B task/ }));
    mocks.send.mockResolvedValue(ack("scheduler.history", { runs: [{ ...runA, id: "old-B-run", task_id: "B", workspace_root: "C:/B", conversation_id: "old-B-result", result_summary: "An older B result" }], next_offset: 1, has_more: false }));
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "显示更多运行记录" })); });
    expect(mocks.send).toHaveBeenCalledWith({ type: "scheduler.history", task_id: "B", task_workspace_root: "C:/B", scheduler_scope: "global", offset: 0, limit: 50 }, "scheduler.history");
    fireEvent.click(screen.getByRole("button", { name: /An older B result/ }));
    expect(requestConversationSwitch).toHaveBeenCalledWith("old-B-result"); expect(getAutomationsPageState().open).toBe(false);
    expect(useAppStore.getState().draft).toBe("A main draft");
  });

  it("lists an orphan cron even with thousands of loaded chats and does not refetch for chat pagination", async () => {
    let orphan = { ...task("orphan", "C:/orphan-storage", ""), kind: "cron" as const };
    useAppStore.setState({ conversations: [...useAppStore.getState().conversations, ...Array.from({ length: 1000 }, (_, index) => ({ id: `history-${index}`, title: `Chat ${index}`, workspaceRoot: "C:/history", updatedAt: "today" }))] });
    mocks.send.mockImplementation(async (command: { type: string }) => {
      if (command.type === "scheduler.toggle") { orphan = { ...orphan, enabled: false }; return ack(command.type, { task: orphan }); }
      return ack("scheduler.list", { tasks: [orphan], runs: [] });
    });
    await renderPage();
    expect(screen.getByRole("button", { name: /orphan task/ })).toBeTruthy();
    expect(mocks.send).toHaveBeenCalledExactlyOnceWith({ type: "scheduler.list", scheduler_scope: "global" }, "scheduler.list");
    await act(async () => { useAppStore.setState({ conversations: [...useAppStore.getState().conversations, { id: "next-page", title: "Next page", workspaceRoot: "C:/next", updatedAt: "today" }] }); });
    expect(mocks.send).toHaveBeenCalledTimes(1);
    const row = screen.getByRole("button", { name: /orphan task/ }).closest("[role=listitem]")!;
    fireEvent.click(within(row as HTMLElement).getByRole("button", { name: "已安排任务操作" }));
    await act(async () => { fireEvent.click(screen.getByRole("menuitem", { name: "暂停" })); });
    expect(mocks.send).toHaveBeenCalledWith({ type: "scheduler.toggle", task_id: orphan.id, task_workspace_root: "C:/orphan-storage", scheduler_scope: "global", enabled: false }, "scheduler.toggle");
    expect(useAppStore.getState()).toMatchObject({ conversationId: "chat-A", workingDirectory: "C:/A", draft: "A main draft" });
  });

  it("renders empty local-timezone and invalid-timezone run history without crashing and updates history when task timezone changes", async () => {
    vi.useFakeTimers();
    const requestConversationSwitch = vi.fn();
    useAppStore.setState({ requestConversationSwitch });
    let localTask: ScheduledTaskEntry = {
      ...task("local-cron", "C:/A", ""),
      kind: "cron",
      name: "Local Cron Task",
      timezone: "",
    };
    const legacyBadTask: ScheduledTaskEntry = {
      ...task("legacy-bad", "C:/A", ""),
      kind: "cron",
      name: "Legacy Bad Zone Task",
      timezone: "Mars/Phobos",
    };
    const localRun: ScheduledTaskRunEntry = {
      id: "local-run-1",
      task_id: localTask.id,
      status: "completed",
      scheduled_at: "2099-01-01T01:00:00Z",
      started_at: "2099-01-01T01:00:00Z",
      conversation_id: "run-chat-local",
      workspace_root: "C:/A",
      result_summary: "Local zone completed",
    };
    const badZoneRun: ScheduledTaskRunEntry = {
      id: "bad-zone-run-1",
      task_id: legacyBadTask.id,
      status: "completed",
      scheduled_at: "2099-01-01T01:00:00Z",
      started_at: "2099-01-01T01:00:00Z",
      conversation_id: "run-chat-bad",
      workspace_root: "C:/A",
      result_summary: "Legacy bad zone completed",
    };

    mocks.send.mockImplementation(async (command: Record<string, unknown>) => {
      if (command.type === "scheduler.list") {
        return ack("scheduler.list", { tasks: [localTask, legacyBadTask], runs: [localRun, badZoneRun] });
      }
      if (command.type === "scheduler.history") {
        return ack("scheduler.history", {
          runs: [{
            id: "local-run-older",
            task_id: localTask.id,
            status: "completed",
            scheduled_at: "2098-12-31T01:00:00Z",
            started_at: "2098-12-31T01:00:00Z",
            conversation_id: "run-chat-local-older",
            workspace_root: "C:/A",
            result_summary: "Older local run",
          }],
          next_offset: 2,
          has_more: false,
        });
      }
      if (command.type === "scheduler.update") {
        localTask = { ...localTask, ...(command as Partial<ScheduledTaskEntry>), timezone: "Pacific/Honolulu" };
        return ack("scheduler.update", { task: localTask });
      }
      return ack(String(command.type), {});
    });

    const view = await renderPage();
    fireEvent.click(screen.getByRole("button", { name: /Local Cron Task/ }));

    const expectedLocalFormatted = new Date(localRun.started_at!).toLocaleString("zh-CN", {
      month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
    });
    const historyRegion = screen.getByRole("region", { name: "运行历史" });
    expect(within(historyRegion).getByText("Local zone completed")).toBeTruthy();
    expect(historyRegion.querySelector("time")?.textContent).toBe(expectedLocalFormatted);

    // Paging older history and hiding/reopening active page both keep working.
    await act(async () => { fireEvent.click(within(historyRegion).getByRole("button", { name: "显示更多运行记录" })); });
    expect(within(historyRegion).getByText("Older local run")).toBeTruthy();
    view.rerender(<ScheduledTasksPage active={false} />);
    view.rerender(<ScheduledTasksPage active />);
    await act(async () => {});
    expect(within(screen.getByRole("region", { name: "运行历史" })).getByText("Local zone completed")).toBeTruthy();

    // Updating the task while details remain mounted immediately refreshes history formatting with the new timezone.
    change(screen.getByRole("textbox", { name: "提示词" }), "Updated instructions");
    await act(async () => { await vi.advanceTimersByTimeAsync(600); });
    const expectedHonoluluFormatted = new Date(localRun.started_at!).toLocaleString("zh-CN", {
      timeZone: "Pacific/Honolulu", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
    });
    expect(screen.getByRole("region", { name: "运行历史" }).querySelector("time")?.textContent).toBe(expectedHonoluluFormatted);

    // Legacy invalid timezone falls back safely to local time with a non-fatal inline note and clickable runs.
    fireEvent.click(screen.getByRole("button", { name: /Legacy Bad Zone Task/ }));
    const visibleBadHistory = screen.getAllByRole("region", { name: "运行历史" }).at(-1)!;
    expect(within(visibleBadHistory).getByRole("status").textContent).toContain("Mars/Phobos");
    expect(within(visibleBadHistory).getByText("Legacy bad zone completed")).toBeTruthy();
    expect(visibleBadHistory.querySelector("time")?.textContent).toBe(expectedLocalFormatted);
    fireEvent.click(within(visibleBadHistory).getByRole("button", { name: /Legacy bad zone completed/ }));
    expect(requestConversationSwitch).toHaveBeenCalledWith("run-chat-bad");
  });

  it("never autosaves reasoning_effort=null when switching to a chat with a narrower same-provider catalog", async () => {
    vi.useFakeTimers();
    let savedTask: ScheduledTaskEntry = {
      ...task("CATALOG", "C:/A", ""),
      kind: "cron",
      name: "Catalog Guard Task",
      provider: "custom",
      model: "model-one",
      reasoning_effort: "high",
      prompt: "Never edited task instructions",
    };
    useAppStore.setState({
      conversationId: "chat-A",
      workingDirectory: "C:/A",
      currentProvider: "custom",
      currentModel: "model-one",
      availableModels: ["model-one"],
      availableModelOptions: [{ model: "model-one", reasoningEffortLevels: ["low", "high"], defaultReasoningEffort: "low" }],
    });
    mocks.send.mockImplementation(async (command: Record<string, unknown>) => {
      if (command.type === "scheduler.list") return ack("scheduler.list", { tasks: [savedTask], runs: [] });
      if (command.type === "scheduler.update") {
        savedTask = { ...savedTask, ...(command as Partial<ScheduledTaskEntry>) };
        return ack("scheduler.update", { task: savedTask });
      }
      return ack(String(command.type), { task: savedTask });
    });

    const view = await renderPage();
    fireEvent.click(screen.getByRole("button", { name: /Catalog Guard Task/ }));
    await act(async () => { await vi.advanceTimersByTimeAsync(750); });
    expect(mocks.send.mock.calls.filter(([command]) => command.type === "scheduler.update")).toHaveLength(0);

    // Hide page, switch to Chat B where catalog only has model-two, reopen, and verify zero writes & preserved "high".
    view.rerender(<ScheduledTasksPage active={false} />);
    act(() => useAppStore.setState({
      conversationId: "chat-B",
      workingDirectory: "C:/B",
      currentProvider: "custom",
      currentModel: "model-two",
      availableModels: ["model-two"],
      availableModelOptions: [{ model: "model-two", reasoningEffortLevels: ["medium"], defaultReasoningEffort: "medium" }],
    }));
    act(() => openAutomations());
    view.rerender(<ScheduledTasksPage active />);
    await act(async () => {});
    fireEvent.click(screen.getByRole("button", { name: /Catalog Guard Task/ }));
    await act(async () => { await vi.advanceTimersByTimeAsync(750); });
    expect(mocks.send.mock.calls.filter(([command]) => command.type === "scheduler.update")).toHaveLength(0);
    expect((screen.getByLabelText("定时任务思考强度") as HTMLSelectElement).value).toBe("high");

    // Editing only the prompt preserves the stored reasoning_effort.
    change(screen.getByRole("textbox", { name: "提示词" }), "Only instructions edited");
    await act(async () => { await vi.advanceTimersByTimeAsync(600); });
    const afterPromptUpdates = mocks.send.mock.calls.filter(([command]) => command.type === "scheduler.update").map(([command]) => command);
    expect(afterPromptUpdates).toHaveLength(1);
    expect(afterPromptUpdates[0]).toMatchObject({
      task_id: "CATALOG",
      provider: "custom",
      model: "model-one",
      reasoning_effort: "high",
      prompt: "Only instructions edited",
    });

    // Explicitly switching the model reconciles reasoning_effort to the new model's declared default/capabilities.
    change(screen.getByLabelText("定时任务模型"), "model-two");
    await act(async () => { await vi.advanceTimersByTimeAsync(600); });
    const afterModelUpdates = mocks.send.mock.calls.filter(([command]) => command.type === "scheduler.update").map(([command]) => command);
    expect(afterModelUpdates).toHaveLength(2);
    expect(afterModelUpdates[1]).toMatchObject({
      task_id: "CATALOG",
      provider: "custom",
      model: "model-two",
      reasoning_effort: "medium",
    });
  });

  it("refreshes open global details from scheduler.changed across empty-root broadcasts, foreign owners, failures, cancellations, paging, and reconnect without polluting active workspace fences", async () => {
    let globalTasks: ScheduledTaskEntry[] = [task("A", "C:/A", "chat-A"), task("B", "C:/B", "chat-B", false)];
    let globalRuns: ScheduledTaskRunEntry[] = [];
    let olderLoaded = false;

    mocks.send.mockImplementation(async (command: Record<string, unknown>) => {
      if (command.type === "scheduler.list") {
        return ack("scheduler.list", { tasks: globalTasks, runs: globalRuns });
      }
      if (command.type === "scheduler.run_now") {
        globalRuns = [{
          id: "live-run-1",
          task_id: "A",
          status: "running",
          scheduled_at: "2026-11-26T03:44:38Z",
          started_at: "2026-11-26T03:44:38Z",
          finished_at: null,
          conversation_id: "run-chat-live-1",
          workspace_root: "C:/A",
          result_summary: "",
        }, ...globalRuns];
        return ack("scheduler.run_now", { task_id: "A" });
      }
      if (command.type === "scheduler.history") {
        olderLoaded = true;
        return ack("scheduler.history", {
          runs: [{
            id: "older-paged-run",
            task_id: "A",
            status: "completed",
            scheduled_at: "2026-11-25T01:00:00Z",
            started_at: "2026-11-25T01:00:00Z",
            finished_at: "2026-11-25T01:00:02Z",
            conversation_id: "run-chat-older",
            workspace_root: "C:/A",
            result_summary: "Older paged A result",
          }],
          next_offset: 2,
          has_more: false,
        });
      }
      return ack(String(command.type), {});
    });

    const view = await renderPage();
    fireEvent.click(screen.getByRole("button", { name: /A task/ }));
    const rowA = screen.getByRole("button", { name: /A task/ }).closest("[role=listitem]")!;
    fireEvent.click(within(rowA as HTMLElement).getByRole("button", { name: "已安排任务操作" }));
    await act(async () => { fireEvent.click(screen.getByRole("menuitem", { name: "立即运行" })); });

    // 1) Acceptance receipt transitions detail row to running before completion arrives.
    const history = () => screen.getByRole("region", { name: "运行历史" });
    expect(within(history()).getByText("running")).toBeTruthy();
    expect(history().querySelector('[data-run-status="running"]')).toBeTruthy();

    // Load an older paginated history page and ensure it survives live updates.
    await act(async () => { fireEvent.click(within(history()).getByRole("button", { name: "显示更多运行记录" })); });
    expect(olderLoaded).toBe(true);
    expect(within(history()).getByText("Older paged A result")).toBeTruthy();

    // 2) Empty-workspace / foreign scoped scheduler.list broadcasts remain fenced out, while scheduler.changed refreshes open detail to completed without leaving or sending scheduler.update.
    globalRuns = globalRuns.map(run => run.id === "live-run-1"
      ? { ...run, status: "completed", finished_at: "2026-11-26T03:44:39Z", result_summary: "R46 scheduled result" }
      : run);
    act(() => {
      handlePeripheralEvent({ type: "scheduler.list", conversation_id: "chat-A", workspace_root: "", tasks: [], runs: [] } as ServerEvent);
      handlePeripheralEvent({ type: "scheduler.list", conversation_id: "other-chat", workspace_root: "C:/other", tasks: [], runs: [] } as ServerEvent);
    });
    expect(useAppStore.getState().scheduledTasks).toEqual(tasksA);
    expect(within(history()).getByText("running")).toBeTruthy();

    await act(async () => {
      handlePeripheralEvent({ type: "scheduler.changed" } as ServerEvent);
    });
    expect(within(history()).getByText("R46 scheduled result")).toBeTruthy();
    expect(history().querySelector('[data-run-status="completed"]')).toBeTruthy();
    expect(within(history()).getByText("Older paged A result")).toBeTruthy();
    expect(mocks.send.mock.calls.filter(([command]) => command.type === "scheduler.update")).toHaveLength(0);

    // 3) Switching active chat to owner B keeps A's open global detail updating on failed and cancelled runs while B's scoped store remains isolated.
    act(() => {
      useAppStore.setState({ conversationId: "chat-B", workingDirectory: "C:/B", scheduledTasks: tasksB, scheduledTaskRuns: [] });
    });
    globalRuns = [{
      id: "live-run-fail",
      task_id: "A",
      status: "failed",
      scheduled_at: "2026-11-26T03:45:00Z",
      started_at: "2026-11-26T03:45:00Z",
      finished_at: "2026-11-26T03:45:01Z",
      conversation_id: "run-chat-fail",
      workspace_root: "C:/A",
      result_summary: "",
      error: "Real failure exit 2",
    }, ...globalRuns];
    await act(async () => {
      handlePeripheralEvent({ type: "scheduler.changed" } as ServerEvent);
    });
    expect(within(history()).getByText("failed: Real failure exit 2")).toBeTruthy();
    expect(history().querySelector('[data-run-status="failed"]')).toBeTruthy();
    expect(useAppStore.getState()).toMatchObject({ conversationId: "chat-B", workingDirectory: "C:/B", scheduledTasks: tasksB, scheduledTaskRuns: [] });

    globalRuns = [{
      id: "live-run-cancel",
      task_id: "A",
      status: "cancelled",
      scheduled_at: "2026-11-26T03:46:00Z",
      started_at: "2026-11-26T03:46:00Z",
      finished_at: "2026-11-26T03:46:01Z",
      conversation_id: "run-chat-cancel",
      workspace_root: "C:/A",
      result_summary: "",
    }, ...globalRuns];
    await act(async () => {
      handlePeripheralEvent({ type: "scheduler.changed" } as ServerEvent);
    });
    expect(within(history()).getByText("cancelled")).toBeTruthy();
    expect(history().querySelector('[data-run-status="cancelled"]')).toBeTruthy();

    // 4) Hidden page defers global reads on scheduler.changed, then reopening or reconnecting (cold recovery) fetches fresh terminal state.
    const listCountBeforeHide = mocks.send.mock.calls.filter(([command]) => command.type === "scheduler.list").length;
    await act(async () => { view.rerender(<ScheduledTasksPage active={false} />); });
    globalRuns = [{
      id: "live-run-hidden",
      task_id: "A",
      status: "completed",
      scheduled_at: "2026-11-26T03:47:00Z",
      started_at: "2026-11-26T03:47:00Z",
      finished_at: "2026-11-26T03:47:01Z",
      conversation_id: "run-chat-hidden",
      workspace_root: "C:/A",
      result_summary: "Recovered after reopen",
    }, ...globalRuns];
    await act(async () => { handlePeripheralEvent({ type: "scheduler.changed" } as ServerEvent); });
    expect(mocks.send.mock.calls.filter(([command]) => command.type === "scheduler.list")).toHaveLength(listCountBeforeHide);

    await act(async () => { view.rerender(<ScheduledTasksPage active />); });
    expect(within(history()).getByText("Recovered after reopen")).toBeTruthy();

    // Disconnect -> changed ignored while offline -> reconnect reloads latest run summary.
    act(() => { useAppStore.setState({ isConnected: false }); });
    const countOffline = mocks.send.mock.calls.filter(([command]) => command.type === "scheduler.list").length;
    await act(async () => { handlePeripheralEvent({ type: "scheduler.changed" } as ServerEvent); });
    expect(mocks.send.mock.calls.filter(([command]) => command.type === "scheduler.list")).toHaveLength(countOffline);
    globalRuns = [{
      id: "live-run-reconnect",
      task_id: "A",
      status: "completed",
      scheduled_at: "2026-11-26T03:48:00Z",
      started_at: "2026-11-26T03:48:00Z",
      finished_at: "2026-11-26T03:48:01Z",
      conversation_id: "run-chat-reconnect",
      workspace_root: "C:/A",
      result_summary: "Reconnect recovered A result",
    }, ...globalRuns];
    await act(async () => { useAppStore.setState({ isConnected: true }); });
    expect(within(history()).getByText("Reconnect recovered A result")).toBeTruthy();
  });

  it("shows empty and search-mismatch status states only after initial scheduled task list load completes", async () => {
    let resolvePending!: (value: ReturnType<typeof ack>) => void;
    let mode: "pending" | "empty" | "populated" = "pending";
    useAppStore.setState({ isConnected: true });
    mocks.send.mockImplementation(async (command: Record<string, unknown>) => {
      if (command.type === "scheduler.list") {
        if (mode === "pending") return new Promise(resolve => { resolvePending = resolve; });
        if (mode === "empty") return ack("scheduler.list", { tasks: [], runs: [] });
        return ack("scheduler.list", { tasks: [task("Alpha", "C:/A", "chat-A")], runs: [] });
      }
      return ack(String(command.type), {});
    });
    const view = await renderPage();
    const skeleton = screen.getByTestId("scheduled-task-loading-skeleton");
    expect(skeleton.getAttribute("aria-busy")).toBe("true");
    expect(skeleton.querySelectorAll(".scheduled-task-skeleton-row").length).toBeGreaterThanOrEqual(3);
    expect(screen.queryByText("暂无定时任务")).toBeNull();
    await act(async () => { resolvePending(ack("scheduler.list", { tasks: [], runs: [] })); });
    expect(screen.queryByTestId("scheduled-task-loading-skeleton")).toBeNull();
    expect(screen.getByText("暂无定时任务").getAttribute("role")).toBe("status");

    mode = "populated";
    view.unmount();
    await renderPage();
    expect(screen.getByText("Alpha task")).toBeTruthy();
    expect(screen.queryByText("没有匹配的定时任务")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "搜索定时任务" }));
    fireEvent.change(screen.getByRole("textbox", { name: "搜索定时任务" }), { target: { value: "does-not-match" } });
    expect(screen.getByText("没有匹配的定时任务").getAttribute("role")).toBe("status");
  });

  it("keeps a paused task with future remaining runs out of Completed even after manual run_now", async () => {
    const pausedFuture: ScheduledTaskEntry = {
      ...task("paused-future", "C:/A", "", false),
      kind: "cron",
      name: "Future COUNT=2 Task",
      schedule: "DTSTART;TZID=America/New_York:20990101T090000\nRRULE:FREQ=MONTHLY;COUNT=2;BYMONTHDAY=1",
      last_run_at: "2026-11-26T00:00:00Z",
      next_run_at: null,
      schedule_exhausted: false,
    };
    const legacyPaused: ScheduledTaskEntry = {
      ...task("legacy-paused", "C:/A", "", false),
      kind: "cron",
      name: "Legacy Paused Without Flag",
      last_run_at: "2026-11-26T00:00:00Z",
      next_run_at: null,
    };
    const exhaustedDone: ScheduledTaskEntry = {
      ...task("exhausted-done", "C:/A", "", false),
      kind: "cron",
      name: "Exhausted COUNT=2 Task",
      last_run_at: "2020-02-01T09:00:00Z",
      next_run_at: null,
      schedule_exhausted: true,
    };
    let currentTasks = [pausedFuture, legacyPaused, exhaustedDone];
    mocks.send.mockImplementation(async (command: Record<string, unknown>) => {
      if (command.type === "scheduler.list") return ack("scheduler.list", { tasks: currentTasks, runs: [] });
      if (command.type === "scheduler.toggle") {
        currentTasks = currentTasks.map(item => item.id === command.task_id
          ? { ...item, enabled: Boolean(command.enabled), next_run_at: command.enabled ? "2099-01-01T14:00:00+00:00" : null }
          : item);
        return ack("scheduler.toggle", { task: currentTasks.find(item => item.id === command.task_id) });
      }
      return ack(String(command.type), {});
    });

    await renderPage();
    const list = screen.getByRole("navigation", { name: "已安排任务文件夹" });
    expect(within(list).getByRole("button", { name: /Exhausted COUNT=2 Task/ }).textContent).toContain("已完成");
    expect(within(list).getByRole("button", { name: /Exhausted COUNT=2 Task/ }).textContent).not.toContain("已暂停");

    fireEvent.click(screen.getByRole("button", { name: "筛选任务" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "已完成" }));
    expect(within(list).queryByRole("button", { name: /Future COUNT=2 Task/ })).toBeNull();
    expect(within(list).queryByRole("button", { name: /Legacy Paused Without Flag/ })).toBeNull();
    expect(within(list).getByRole("button", { name: /Exhausted COUNT=2 Task/ })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "筛选任务" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "已暂停" }));
    expect(within(list).getByRole("button", { name: /Future COUNT=2 Task/ })).toBeTruthy();
    expect(within(list).getByRole("button", { name: /Legacy Paused Without Flag/ })).toBeTruthy();
    expect(within(list).queryByRole("button", { name: /Exhausted COUNT=2 Task/ })).toBeNull();

    const row = within(list).getByRole("button", { name: /Future COUNT=2 Task/ }).closest("[role=listitem]")!;
    fireEvent.click(within(row as HTMLElement).getByRole("button", { name: "已安排任务操作" }));
    await act(async () => { fireEvent.click(screen.getByRole("menuitem", { name: "恢复" })); });
    expect(within(list).queryByRole("button", { name: /Future COUNT=2 Task/ })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "筛选任务" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "进行中" }));
    expect(within(list).getByRole("button", { name: /Future COUNT=2 Task/ })).toBeTruthy();
  });

  it("renders loading, error, and explicit status empty states in task run history", async () => {
    const neverRun: ScheduledTaskEntry = { ...task("never-run", "C:/A", "", false), kind: "cron", name: "Never Run Task" };
    const withRun: ScheduledTaskEntry = { ...task("with-run", "C:/A", "", true), kind: "cron", name: "With Run Task" };
    const existingRun: ScheduledTaskRunEntry = {
      id: "run-existing",
      task_id: withRun.id,
      status: "completed",
      scheduled_at: "2026-11-26T00:00:00Z",
      started_at: "2026-11-26T00:00:00Z",
      conversation_id: "conv-existing",
      workspace_root: "C:/A",
      result_summary: "Real run output",
    };
    let resolveHistory!: (value: ReturnType<typeof ack>) => void;
    let historyCall = 0;
    mocks.send.mockImplementation(async (command: Record<string, unknown>) => {
      if (command.type === "scheduler.list") return ack("scheduler.list", { tasks: [neverRun, withRun], runs: [existingRun] });
      if (command.type === "scheduler.history") {
        historyCall += 1;
        if (historyCall === 1) return new Promise(resolve => { resolveHistory = resolve; });
        return ack("scheduler.history", { runs: [], next_offset: 0, has_more: false });
      }
      return ack(String(command.type), {});
    });

    await renderPage();
    fireEvent.click(screen.getByRole("button", { name: /Never Run Task/ }));
    const historyRegion = screen.getByRole("region", { name: "运行历史" });
    expect(within(historyRegion).queryByText("尚无运行记录")).toBeNull();

    fireEvent.click(within(historyRegion).getByRole("button", { name: "显示更多运行记录" }));
    const loadingBtn = within(historyRegion).getByRole("button", { name: "正在读取…" });
    expect(loadingBtn).toHaveProperty("disabled", true);
    expect(within(historyRegion).queryByText("尚无运行记录")).toBeNull();

    await act(async () => {
      resolveHistory({ type: "command.result", command: "scheduler.history", level: "error", message: "History backend failed", data: {} });
    });
    expect(within(historyRegion).getByRole("alert").textContent).toContain("History backend failed");
    expect(within(historyRegion).queryByText("尚无运行记录")).toBeNull();

    await act(async () => {
      fireEvent.click(within(historyRegion).getByRole("button", { name: "显示更多运行记录" }));
    });
    expect(within(historyRegion).queryByRole("alert")).toBeNull();
    expect(within(historyRegion).getByText("尚无运行记录").getAttribute("role")).toBe("status");
    expect(within(historyRegion).queryByRole("button", { name: "显示更多运行记录" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /With Run Task/ }));
    const activeHistoryRegion = screen.getByRole("region", { name: "运行历史" });
    expect(within(activeHistoryRegion).queryByText("尚无运行记录")).toBeNull();
    expect(within(activeHistoryRegion).getByRole("button", { name: /Real run output/ })).toBeTruthy();
  });

  describe("ScheduledTasksPage IME composition guards", () => {
    afterEach(() => {
      render(<LanguageProvider locale="zh-CN"><span /></LanguageProvider>);
      cleanup();
      document.documentElement.lang = "";
    });

    it.each([
      ["zh-CN", "搜索定时任务", { isComposing: true }],
      ["zh-CN", "搜索定时任务", { keyCode: 229, isComposing: false }],
      ["en-US", "Search scheduled tasks", { isComposing: true }],
      ["en-US", "Search scheduled tasks", { keyCode: 229, isComposing: false }],
    ] as const)("keeps scheduled task search visible with query and focus on composing Escape in %s (%j)", async (locale, searchLabel, flags) => {
      tasksA = [
        { ...task("zh-match", "C:/A", "chat-A"), name: "中文匹配任务" },
        { ...task("other", "C:/A", "chat-A"), name: "Other task" },
      ];
      mocks.send.mockImplementation(async (command: Record<string, unknown>) =>
        command.type === "scheduler.list" ? ack("scheduler.list", { tasks: tasksA, runs: [] }) : ack(String(command.type), {}));

      await act(async () => { render(<LanguageProvider locale={locale}><ScheduledTasksPage /></LanguageProvider>); });
      const searchBtn = screen.getByRole("button", { name: searchLabel });
      fireEvent.click(searchBtn);
      const searchInput = screen.getByRole("textbox", { name: searchLabel }) as HTMLInputElement;
      fireEvent.change(searchInput, { target: { value: "中文" } });
      searchInput.focus();

      expect(screen.getByRole("button", { name: /中文匹配任务/ })).toBeTruthy();
      expect(screen.queryByRole("button", { name: /Other task/ })).toBeNull();

      expect(fireEvent.keyDown(searchInput, { key: "Escape", ...flags })).toBe(true);
      expect(screen.getByRole("textbox", { name: searchLabel })).toBe(searchInput);
      expect(searchBtn.getAttribute("aria-expanded")).toBe("true");
      expect(searchInput.value).toBe("中文");
      expect(document.activeElement).toBe(searchInput);
      expect(screen.getByRole("button", { name: /中文匹配任务/ })).toBeTruthy();
      expect(screen.queryByRole("button", { name: /Other task/ })).toBeNull();
      expect(mocks.send.mock.calls.filter(([cmd]) => cmd.type !== "scheduler.list")).toHaveLength(0);

      // Plain Escape closes search and returns focus to search trigger; reopening keeps query until cleared.
      fireEvent.keyDown(searchInput, { key: "Escape" });
      expect(screen.queryByRole("textbox", { name: searchLabel })).toBeNull();
      expect(searchBtn.getAttribute("aria-expanded")).toBe("false");
      expect(document.activeElement).toBe(searchBtn);

      fireEvent.click(searchBtn);
      const reopenedInput = screen.getByRole("textbox", { name: searchLabel }) as HTMLInputElement;
      expect(reopenedInput.value).toBe("中文");
      fireEvent.change(reopenedInput, { target: { value: "" } });
      expect(screen.getByRole("button", { name: /Other task/ })).toBeTruthy();
    });

    it.each([
      ["zh-CN", "已安排任务文件夹", "新建任务", "设置定时任务", "说明…", "重复计划", "取消", { isComposing: true }],
      ["zh-CN", "已安排任务文件夹", "新建任务", "设置定时任务", "说明…", "重复计划", "取消", { keyCode: 229, isComposing: false }],
      ["en-US", "Scheduled task folders", "New task", "Schedule a task", "Instructions…", "Repeat schedule", "Cancel", { isComposing: true }],
      ["en-US", "Scheduled task folders", "New task", "Schedule a task", "Instructions…", "Repeat schedule", "Cancel", { keyCode: 229, isComposing: false }],
    ] as const)("keeps create dialog open with draft instructions and custom interval on composing Escape in %s", async (
      locale,
      navLabel,
      createBtnLabel,
      dialogTitle,
      descLabel,
      repeatLabel,
      cancelLabel,
      flags,
    ) => {
      await act(async () => { render(<LanguageProvider locale={locale}><ScheduledTasksPage /></LanguageProvider>); });
      const newTaskBtn = within(screen.getByRole("navigation", { name: navLabel })).getByRole("button", { name: createBtnLabel });
      newTaskBtn.focus();
      fireEvent.click(newTaskBtn);

      const dialog = screen.getByRole("dialog", { name: dialogTitle });
      const desc = within(dialog).getByLabelText(descLabel) as HTMLTextAreaElement;
      fireEvent.change(within(dialog).getByLabelText(repeatLabel, { selector: "select" }), { target: { value: "custom" } });
      const intervalInput = dialog.querySelector<HTMLInputElement>('input[type="number"]')!;
      fireEvent.change(intervalInput, { target: { value: "3" } });
      fireEvent.change(desc, { target: { value: "第一行中文说明\n第二行未确认草稿" } });
      desc.focus();

      expect(fireEvent.keyDown(desc, { key: "Escape", ...flags })).toBe(true);
      expect(screen.getByRole("dialog", { name: dialogTitle })).toBe(dialog);
      expect(dialog.closest(".automation-dialog-backdrop")?.hasAttribute("hidden")).toBe(false);
      expect(desc.value).toBe("第一行中文说明\n第二行未确认草稿");
      expect(intervalInput.value).toBe("3");
      expect(document.activeElement).toBe(desc);
      expect(useAppStore.getState().draft).toBe("A main draft");
      expect(mocks.send.mock.calls.filter(([cmd]) => cmd.type !== "scheduler.list")).toHaveLength(0);

      // Plain Escape hides the dialog and restores trigger focus while keeping the same textarea owner draft on reopen.
      fireEvent.keyDown(desc, { key: "Escape" });
      expect(screen.queryByRole("dialog", { name: dialogTitle })).toBeNull();
      expect(desc.isConnected).toBe(true);
      expect(document.activeElement).toBe(newTaskBtn);

      fireEvent.click(newTaskBtn);
      const reopened = screen.getByRole("dialog", { name: dialogTitle });
      expect((within(reopened).getByLabelText(descLabel) as HTMLTextAreaElement)).toBe(desc);
      expect(desc.value).toBe("第一行中文说明\n第二行未确认草稿");
      expect(reopened.querySelector<HTMLInputElement>('input[type="number"]')!.value).toBe("3");
      fireEvent.click(within(reopened).getByRole("button", { name: cancelLabel }));
      expect(screen.queryByRole("dialog", { name: dialogTitle })).toBeNull();
    });
  });

  it("W11UI-26: renders conversational create, empty suggestions & plugin templates, date-grouped inbox actions, and disabled source-plugin recovery banner", async () => {
    const enabledPluginCalls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/plugins" && (!init?.method || init.method === "GET")) {
        return new Response(JSON.stringify({
          plugins: [
            { id: "linear@team", name: "linear", displayName: "Linear Sync", enabled: true, defaultPrompt: ["Sync open Linear issues"] },
            { id: "disabled-bot@team", name: "disabled-bot", displayName: "Disabled Bot", enabled: false, description: "Auto triage" },
          ],
        }), { status: 200 });
      }
      if (url.pathname.includes("/api/plugins/") && url.pathname.endsWith("/state") && init?.method === "PUT") {
        enabledPluginCalls.push(url.pathname);
        return new Response(JSON.stringify({ plugins: [] }), { status: 200 });
      }
      return new Response("{}", { status: 200 });
    }));
    const pluginTask: ScheduledTaskEntry = {
      ...task("P1", "C:/A", "chat-A"),
      name: "Plugin Triage",
      prompt: "plugin://disabled-bot@team\nRun daily triage",
    };
    const todayRun: ScheduledTaskRunEntry = {
      ...runA,
      id: "run-today",
      task_id: "P1",
      scheduled_at: new Date().toISOString(),
      started_at: new Date().toISOString(),
      result_summary: "Today triage succeeded",
    };
    mocks.send.mockImplementation(async (command: { type: string }) =>
      command.type === "scheduler.list"
        ? ack("scheduler.list", { tasks: [pluginTask], runs: [todayRun] })
        : ack(command.type, { ok: true }),
    );

    await renderPage();
    expect(screen.getByTestId("scheduled-empty-suggestions")).toBeTruthy();
    expect(screen.getAllByTestId(/^scheduled-suggestion-/)).toHaveLength(5);
    expect(screen.queryByTestId("scheduled-create-with-ai")).toBeNull();
    expect(screen.queryByTestId("scheduled-welcome-actions")).toBeNull();
    expect(await screen.findByTestId("scheduled-plugin-templates")).toBeTruthy();
    const hero = document.querySelector(".scheduled-tasks-welcome-hero");
    const pluginTemplates = screen.getByTestId("scheduled-plugin-templates");
    expect(hero).toBeTruthy();
    expect(hero!.contains(screen.getByTestId("scheduled-empty-suggestions"))).toBe(true);
    expect(hero!.contains(pluginTemplates)).toBe(false);

    // Clicking upstream suggestion opens create dialog prefilled with prompt & strictly 2-pill footer
    fireEvent.click(screen.getByTestId("scheduled-suggestion-sleep"));
    const dialog = createDialog();
    expect((within(dialog).getByRole("textbox", { name: "说明…" }) as HTMLTextAreaElement).value).toContain("定期睡眠打卡");
    const footerButtons = within(dialog).getAllByRole("button").filter(btn => btn.closest(".automation-dialog-actions"));
    expect(footerButtons.map(btn => btn.textContent?.trim())).toEqual(["取消", "创建"]);
    expect(within(dialog).queryByTestId("automation-discard-changes-btn")).toBeNull();
    expect(within(dialog).queryByTestId("automation-save-and-run-btn")).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));

    // Open task referencing disabled plugin -> recovery banner & date-grouped history toolbar
    fireEvent.click(screen.getByRole("button", { name: /Plugin Triage/ }));
    expect(await screen.findByTestId("automation-plugin-unavailable-banner")).toBeTruthy();
    fireEvent.click(screen.getByTestId("automation-enable-source-plugin"));
    await waitFor(() => expect(enabledPluginCalls).toHaveLength(1));

    expect(screen.getByTestId("scheduled-history-toolbar")).toBeTruthy();
    expect(within(screen.getByTestId("scheduled-history-toolbar")).getByText("运行记录")).toBeTruthy();
    expect(screen.getByTestId("scheduled-history-date-group-today")).toBeTruthy();
    fireEvent.click(screen.getByTestId("scheduled-history-actions"));
    expect((screen.getByRole("menuitem", { name: "全部标为已读" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("menuitem", { name: "全部归档" }));
    await waitFor(() => expect(screen.getByTestId("scheduled-history-toggle-archived").textContent).toContain("1"));
  });

  it("W10APP-14: gates archive-all behind confirmation and copies task deeplink via detail button and context menu", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    await renderPage();

    // Select A task and trigger Copy task link in detail view
    fireEvent.click(screen.getByRole("button", { name: /A task/ }));
    fireEvent.click(await screen.findByTestId("scheduled-copy-task-link"));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("minicode://automations/A"));

    // Context menu also offers Copy task link
    const actionsBtn = document.querySelector(".scheduled-task-actions") as HTMLButtonElement;
    fireEvent.click(actionsBtn);
    fireEvent.click(screen.getByRole("menuitem", { name: "复制任务链接" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(2));

    // Reject confirmation -> archive-all must not archive
    mocks.confirm.mockResolvedValueOnce(false);
    fireEvent.click(screen.getByTestId("scheduled-history-actions"));
    fireEvent.click(screen.getByRole("menuitem", { name: "全部归档" }));
    await waitFor(() => expect(mocks.confirm).toHaveBeenCalledOnce());
    expect(screen.queryByTestId("scheduled-history-toggle-archived")).toBeNull();

    // Accept confirmation -> archive-all completes
    mocks.confirm.mockResolvedValueOnce(true);
    fireEvent.click(screen.getByTestId("scheduled-history-actions"));
    fireEvent.click(screen.getByRole("menuitem", { name: "全部归档" }));
    await waitFor(() => expect(screen.getByTestId("scheduled-history-toggle-archived").textContent).toContain("1"));
  });

  it("renders centered welcome CTA buttons only when homepage suggestions are disabled", async () => {
    const prevPrefs = useAppStore.getState().workbenchPreferences;
    useAppStore.setState({ workbenchPreferences: { ...prevPrefs, showHomepageSuggestions: false } });
    try {
      await renderPage();
      expect(screen.queryByTestId("scheduled-empty-suggestions")).toBeNull();
      const ctaRow = screen.getByTestId("scheduled-welcome-actions");
      expect(within(ctaRow).getByRole("button", { name: "新建任务" })).toBeTruthy();
      expect(within(ctaRow).getByTestId("scheduled-welcome-create-with-ai")).toBeTruthy();
    } finally {
      useAppStore.setState({ workbenchPreferences: prevPrefs });
    }
  });

  it("uses single-surface layout without a redundant second sidebar width and closes task details back to the landing view", async () => {
    useAppStore.setState({ leftSidebarWidth: 275, leftSidebarExpandedWidth: 275 });
    await renderPage();
    const page = document.querySelector(".scheduled-tasks-page") as HTMLElement;
    const nav = screen.getByRole("navigation", { name: "已安排任务文件夹" });
    expect(page.getAttribute("data-layout")).toBe("single-surface");
    expect(nav.getAttribute("data-layout")).toBe("single-surface");
    expect(nav.style.width).toBe("");

    fireEvent.click(screen.getByRole("button", { name: /A task/ }));
    expect(page.getAttribute("data-has-selection")).toBe("true");
    expect(await screen.findByTestId("scheduled-close-detail")).toBeTruthy();

    fireEvent.click(screen.getByTestId("scheduled-close-detail"));
    expect(page.getAttribute("data-has-selection")).toBeNull();
    expect(screen.getByText("安排任务")).toBeTruthy();
    expect(screen.getByRole("button", { name: /A task/ })).toBeTruthy();
  });
});
