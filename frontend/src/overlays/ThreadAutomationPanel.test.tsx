/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore, waitComposerDraftRecovery, waitEditorDraftRecovery } from "../stores";
import { flushComposerDrafts } from "../stores/composer-drafts";
import { flushEditorDrafts } from "../stores/editor-drafts";
import type { ScheduledTaskEntry } from "../stores/types";
import { LanguageProvider } from "../i18n";
import { ThreadAutomationPanel } from "./ThreadAutomationPanel";
import { SchedulerTab } from "./SchedulerTab";
import { ScheduledTasksPage } from "./ScheduledTasksPage";
import { openAutomations, openThreadAutomationEditor, openThreadAutomationSettings, removeThreadAutomationEditor, useThreadAutomationEditors } from "../lib/automations-navigation";

const mocks = vi.hoisted(() => ({ send: vi.fn(), toast: vi.fn(), preferences: vi.fn() }));
vi.mock("../protocol/ws-outbox", () => ({ sendClientCommandAwaitResult: mocks.send, commandResultSucceeded: (event: { level?: string }) => event.level !== "error" && event.level !== "failed" }));
vi.mock("./ToastContainer", () => ({ pushToast: mocks.toast }));
vi.mock("../desktop/runtime", () => ({ desktop: () => undefined, getDesktopPreferences: mocks.preferences }));

const owner = { id: "pane-A", title: "Chat A", workspaceRoot: "C:/A", permissionMode: "auto" as const };
const rule = "RRULE:FREQ=MINUTELY;INTERVAL=30";
const makeTask = (overrides: Partial<ScheduledTaskEntry> = {}): ScheduledTaskEntry => ({ id: "pane-task", name: "Morning check", prompt: "Original prompt", schedule: rule,
  kind: "heartbeat", conversation_id: owner.id, workspace_root: owner.workspaceRoot, timezone: "Asia/Shanghai", isolation: "workspace", permission_mode: "auto", enabled: true, ...overrides });
const editor = (task?: ScheduledTaskEntry) => ({ id: task?.id ?? "draft:pane-A", owner, task, open: true });
const ack = (command: string, data: Record<string, unknown>) => ({ type: "command.result", command, level: "success", message: "", data });
const mutations = () => mocks.send.mock.calls.filter(([command]) => command.type !== "scheduler.list");
const change = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
async function targetPicker() { await act(async () => { fireEvent.click(screen.getByRole("button", { name: "定时任务目标" })); }); return screen.getByRole("dialog", { name: "搜索聊天" }); }
function Inventory() { const editors = useThreadAutomationEditors(); return <output data-testid="automation-inventory">{editors.some(item => item.task?.id === "pane-task") ? "present" : "absent"}</output>; }

describe("ThreadAutomationPanel", () => {
  beforeEach(() => {
    vi.clearAllMocks(); openAutomations();
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => window.setTimeout(() => callback(0), 0));
    vi.stubGlobal("cancelAnimationFrame", (handle: number) => window.clearTimeout(handle));
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    mocks.preferences.mockResolvedValue({ defaultTaskDirectory: "D:/Real task outputs" });
    useAppStore.setState({ conversationId: owner.id, workingDirectory: owner.workspaceRoot, isConnected: true,
      draft: "Keep the main draft", scheduledTasks: [], scheduledTaskRuns: [],
      conversations: [{ id: owner.id, title: owner.title, workspaceRoot: owner.workspaceRoot, updatedAt: "today", pinned: true },
        { id: "pane-B", title: "Chat B", workspaceRoot: "C:/B", updatedAt: "today" },
        { id: "pane-C", title: "Occupied chat", workspaceRoot: "C:/B", updatedAt: "today" },
        { id: "child", title: "Child work", workspaceRoot: "C:/B", parentConversationId: owner.id, updatedAt: "today" },
        { id: "remote", title: "Remote chat", workspaceRoot: "C:/remote", environment: "remote", updatedAt: "today" }],
      recentWorkspaces: [{ path: "C:/A", name: "Project A", projectType: "node", lastOpened: 1 }, { path: "project-B", name: "Project B", projectType: "project", lastOpened: 2, sourceFolders: ["C:/B"] }],
      currentProvider: "custom", currentModel: "model-one", availableModels: ["model-one", "model-two"], modelsSource: "configured", availableModelLabels: { "model-two": "Model Two" },
      availableModelOptions: [{ model: "model-one", reasoningEffortLevels: ["low", "high"], defaultReasoningEffort: "low" }, { model: "model-two", reasoningEffortLevels: ["medium", "xhigh"], defaultReasoningEffort: "medium" }],
    });
    mocks.send.mockImplementation(async (command: Record<string, unknown>) => command.type === "scheduler.list"
      ? ack("scheduler.list", { tasks: command.scheduler_scope === "global" || command.workspace_root === "C:/B" ? [makeTask({ id: "other-active", conversation_id: "pane-C", workspace_root: "C:/B" }), makeTask({ id: "other-paused", conversation_id: "pane-B", workspace_root: "C:/B", enabled: false })] : [], runs: [] })
      : ack(String(command.type), { task: makeTask({ ...command as Partial<ScheduledTaskEntry>, workspace_root: String(command.task_workspace_root ?? command.workspace_root ?? "C:/A") }) }));
  });
  afterEach(async () => {
    cleanup();
    // Unmount first so draining IndexedDB work cannot fire a pane autosave.
    if (vi.isFakeTimers()) await vi.runAllTimersAsync();
    vi.useRealTimers();
    await Promise.all([waitComposerDraftRecovery(), waitEditorDraftRecovery()]);
    await Promise.all([flushComposerDrafts(), flushEditorDrafts()]);
    vi.unstubAllGlobals();
    removeThreadAutomationEditor("pane-task"); removeThreadAutomationEditor("draft:pane-A"); openAutomations();
  });

  it("keeps the content scroll and bottom footer independent and exposes Source heartbeat controls", () => {
    const view = render(<ThreadAutomationPanel editor={editor()} />);
    const pane = view.container.querySelector(".thread-automation-panel")!;
    expect(pane.querySelector(".thread-automation-footer")?.parentElement).toBe(pane);
    expect(pane.querySelector(".thread-automation-scroll")?.contains(pane.querySelector(".thread-automation-footer"))).toBe(false);
    expect(screen.getByLabelText("任务名称")).toHaveProperty("value", owner.title);
    expect(screen.queryByLabelText("定时任务项目")).toBeNull();
    expect(screen.queryByLabelText("任务权限模式")).toBeNull();
    expect(screen.queryByLabelText("定时任务权限详情")).toBeNull();
    expect(screen.queryByText("查看 Cron 表达式")).toBeNull();
    expect(screen.getByLabelText("通知")).toHaveProperty("value", "");
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("uses real local targets and scoped occupancy, then saves standalone project/model/reasoning through the captured owner", async () => {
    render(<ThreadAutomationPanel editor={editor()} />);
    let picker = await targetPicker();
    expect(mocks.send).toHaveBeenCalledWith({ type: "scheduler.list", scheduler_scope: "global" }, "scheduler.list");
    expect(within(picker).queryByRole("button", { name: "Child work" })).toBeNull();
    expect(within(picker).queryByRole("button", { name: "Remote chat" })).toBeNull();
    expect(within(picker).getByRole("button", { name: "Occupied chat" })).toHaveProperty("disabled", true);
    expect(within(picker).getByRole("button", { name: "Chat B" })).toHaveProperty("disabled", false);
    fireEvent.click(within(picker).getByRole("button", { name: "每次新建聊天" }));
    change("定时任务项目", "project-B");
    fireEvent.click(screen.getByRole("button", { name: "定时任务模型，当前：选择模型" }));
    const models = screen.getByRole("listbox", { name: "定时任务模型" });
    expect(within(models).getAllByRole("option").map(option => option.textContent?.trim())).toEqual(["model-one", "Model Two"]);
    expect(within(models).queryByRole("option", { name: "默认" })).toBeNull();
    fireEvent.click(within(models).getByRole("option", { name: "Model Two" }));
    change("定时任务思考强度", "xhigh");
    expect(screen.getByLabelText("定时任务权限详情")).toBeTruthy();
    expect(Array.from((screen.getByLabelText("定时任务思考强度") as HTMLSelectElement).options).map(option => option.value)).toEqual(["", "medium", "xhigh"]);
    change("通知", "failed_runs_only"); change("提示词", "Run in project B");
    act(() => useAppStore.setState({ conversationId: "pane-B", workingDirectory: "C:/B", draft: "Keep B draft" }));
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "创建定时任务" })); });
    expect(mutations()).toHaveLength(1);
    expect(mocks.send).toHaveBeenCalledWith(expect.objectContaining({ type: "scheduler.add", kind: "cron", conversation_id: "", execution_workspace_root: "C:/B", provider: "custom", model: "model-two", reasoning_effort: "xhigh",
      notification_policy: "failed_runs_only", owner_conversation_id: owner.id, workspace_root: owner.workspaceRoot }), "scheduler.add");
    expect(useAppStore.getState()).toMatchObject({ conversationId: "pane-B", workingDirectory: "C:/B", draft: "Keep B draft" });
    expect(mocks.preferences).not.toHaveBeenCalled();
    vi.useFakeTimers();
    picker = await targetPicker(); fireEvent.click(within(picker).getByRole("button", { name: "Chat B" }));
    expect(screen.queryByLabelText("定时任务模型")).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(600); });
    expect(mocks.send).toHaveBeenLastCalledWith(expect.objectContaining({ type: "scheduler.update", task_id: "pane-task", task_workspace_root: "C:/A", kind: "heartbeat", conversation_id: "pane-B", execution_workspace_root: null,
      owner_conversation_id: owner.id, workspace_root: "C:/A", provider: null, model: null, reasoning_effort: null }), "scheduler.update");
  });

  it.each([
    { provider: "custom", effort: "obsolete", expected: null },
    { provider: "other-provider", effort: "high", expected: "high" },
    { provider: "custom", effort: "high", expected: "high" },
  ])("preserves unknown-catalog efforts and normalizes known-catalog obsolete efforts only on explicit edit: $provider/$effort", async ({ provider, effort, expected }) => {
    vi.useFakeTimers();
    render(<ThreadAutomationPanel editor={editor(makeTask({ kind: "cron", conversation_id: "", provider,
      model: "model-one", reasoning_effort: effort }))} />);
    expect(screen.getByLabelText("定时任务思考强度")).toHaveProperty("value", expected ?? "");
    change("提示词", "Updated scheduled prompt");
    await act(async () => { await vi.advanceTimersByTimeAsync(600); });
    expect(mocks.send).toHaveBeenLastCalledWith(expect.objectContaining({ type: "scheduler.update", provider,
      model: "model-one", reasoning_effort: expected }), "scheduler.update");
  });

  it("does not emit an unsolicited save when a late catalog reveals an incompatible legacy effort", async () => {
    vi.useFakeTimers();
    useAppStore.setState({ currentProvider: "custom", currentModel: "", availableModels: [], availableModelOptions: [] });
    render(<ThreadAutomationPanel editor={editor(makeTask({ kind: "cron", conversation_id: "", provider: "custom",
      model: "model-one", reasoning_effort: "obsolete" }))} />);
    expect(screen.getByLabelText("定时任务思考强度")).toHaveProperty("value", "obsolete");
    act(() => useAppStore.setState({
      currentProvider: "custom",
      currentModel: "model-one",
      availableModels: ["model-one"],
      availableModelOptions: [{ model: "model-one", reasoningEffortLevels: ["low", "high"], defaultReasoningEffort: "low" }],
    }));
    expect(screen.getByLabelText("定时任务思考强度")).toHaveProperty("value", "");
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(mutations()).toHaveLength(0);
    change("提示词", "Explicit user prompt change");
    await act(async () => { await vi.advanceTimersByTimeAsync(600); });
    expect(mutations()).toHaveLength(1);
    expect(mocks.send).toHaveBeenLastCalledWith(expect.objectContaining({
      type: "scheduler.update",
      provider: "custom",
      model: "model-one",
      reasoning_effort: null,
      prompt: "Explicit user prompt change",
    }), "scheduler.update");
  });

  it("resolves None through the real desktop output base and keeps an empty execution root on the wire", async () => {
    render(<ThreadAutomationPanel editor={editor()} />);
    const picker = await targetPicker(); fireEvent.click(within(picker).getByRole("button", { name: "每次新建聊天" }));
    change("定时任务项目", "__none__"); change("提示词", "Use a generated work folder");
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "创建定时任务" })); });
    expect(mocks.preferences).toHaveBeenCalledTimes(1);
    expect(mocks.send).toHaveBeenLastCalledWith(expect.objectContaining({ type: "scheduler.add", execution_workspace_root: "", projectless_base: "D:/Real task outputs", workspace_root: "C:/A", owner_conversation_id: owner.id }), "scheduler.add");
  });

  it("discards dialog edits on Cancel, rejects invalid RFC rules, and commits the exact complete raw rule with default notification reset", async () => {
    vi.useFakeTimers();
    const original = "DTSTART:20270101T000000Z\nRRULE:FREQ=YEARLY;BYMONTH=1;BYMONTHDAY=1;BYHOUR=0;BYMINUTE=0;BYSECOND=0";
    render(<ThreadAutomationPanel editor={editor(makeTask({ schedule: original, notification_policy: "failed_runs_only" }))} />);
    expect(screen.getByLabelText("重复计划")).toHaveProperty("value", "custom");
    expect(screen.queryByRole("dialog", { name: "编辑计划规则" })).toBeNull();
    expect(screen.getByRole("heading", { name: "频率" }).closest(".automation-section-heading")!.contains(screen.getByRole("button", { name: "编辑计划规则" }))).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "编辑计划规则" }));
    let dialog = screen.getByRole("dialog", { name: "编辑计划规则" });
    expect(within(dialog).getByText("使用 RRULE 定义自定义计划")).toBeTruthy();
    expect(within(dialog).getByText("RRULE", { selector: "label" }).getAttribute("for")).toBe(within(dialog).getByLabelText("RRULE").id);
    expect(within(dialog).getByRole("button", { name: "关闭" })).toBeTruthy();
    expect(within(dialog).getByLabelText("RRULE")).toHaveProperty("value", original);
    fireEvent.change(within(dialog).getByLabelText("RRULE"), { target: { value: "RRULE:FREQ=UNKNOWN" } });
    expect(within(dialog).getByRole("button", { name: "保存" })).toHaveProperty("disabled", true);
    fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(mutations()).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "编辑计划规则" }));
    dialog = screen.getByRole("dialog", { name: "编辑计划规则" });
    expect(within(dialog).getByLabelText("RRULE")).toHaveProperty("value", original);
    const raw = "DTSTART;TZID=America/New_York:20261101T013000\nRRULE:FREQ=DAILY;COUNT=3\nEXDATE;TZID=America/New_York:20261102T013000";
    fireEvent.change(within(dialog).getByLabelText("RRULE"), { target: { value: raw } });
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" })); change("通知", "");
    await act(async () => { await vi.advanceTimersByTimeAsync(600); });
    expect(mutations()).toHaveLength(1);
    expect(mocks.send).toHaveBeenLastCalledWith(expect.objectContaining({ type: "scheduler.update", task_id: "pane-task", schedule: raw, notification_policy: null, timezone: "Asia/Shanghai" }), "scheduler.update");
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it("updates pause state only from ACK and locks deletion until its ACK removes the editor and any queued autosave", async () => {
    vi.useFakeTimers();
    const task = makeTask();
    let finishToggle!: (value: unknown) => void;
    let finishDelete!: (value: unknown) => void;
    mocks.send.mockImplementation((command: { type: string }) => command.type === "scheduler.toggle" ? new Promise(resolve => { finishToggle = resolve; })
      : new Promise(resolve => { finishDelete = resolve; }));
    const onClose = vi.fn();
    act(() => openThreadAutomationEditor(owner, task));
    render(<><ThreadAutomationPanel editor={editor(task)} onClose={onClose} /><Inventory /></>);
    fireEvent.click(screen.getByRole("button", { name: "定时任务操作" })); fireEvent.click(screen.getByRole("menuitem", { name: "暂停" }));
    expect(screen.getByRole("button", { name: "定时任务操作" })).toHaveProperty("disabled", true);
    await act(async () => { finishToggle(ack("scheduler.toggle", { task: { ...task, enabled: false } })); });
    fireEvent.click(screen.getByRole("button", { name: "定时任务操作" }));
    expect(screen.getByRole("menuitem", { name: "恢复" })).toBeTruthy(); fireEvent.click(screen.getByRole("menuitem", { name: "删除" }));
    let dialog = screen.getByRole("dialog", { name: "删除 Morning check？" });
    expect(within(dialog).getByRole("button", { name: "关闭" })).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
    expect(screen.queryByRole("dialog")).toBeNull(); expect(screen.getByTestId("automation-inventory").textContent).toBe("present");
    change("提示词", "An unsaved patch before deletion");
    fireEvent.click(screen.getByRole("button", { name: "定时任务操作" })); fireEvent.click(screen.getByRole("menuitem", { name: "删除" }));
    dialog = screen.getByRole("dialog", { name: "删除 Morning check？" }); fireEvent.click(within(dialog).getByRole("button", { name: "删除定时任务" }));
    expect(within(dialog).getByRole("button", { name: "取消" })).toHaveProperty("disabled", true);
    expect(within(dialog).queryByRole("button", { name: "关闭" })).toBeNull();
    fireEvent.keyDown(dialog, { key: "Escape" }); expect(screen.getByRole("dialog")).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(mocks.send.mock.calls.map(([command]) => command.type)).toEqual(["scheduler.toggle", "scheduler.remove"]);
    expect(mocks.send).toHaveBeenLastCalledWith(expect.objectContaining({ type: "scheduler.remove", task_workspace_root: "C:/A", workspace_root: "C:/A", owner_conversation_id: owner.id }), "scheduler.remove");
    await act(async () => { finishDelete(ack("scheduler.remove", { task_id: task.id })); });
    expect(onClose).toHaveBeenCalledTimes(1); expect(screen.getByTestId("automation-inventory").textContent).toBe("absent");
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(mutations()).toHaveLength(2);
  });

  it("opens the same RRULE task on Scheduled through its captured list ACK without exposing Cron fields or touching the selected main chat", async () => {
    const task = makeTask({ schedule: "DTSTART:20270101T000000Z\nRRULE:FREQ=YEARLY;BYMONTH=1;BYMONTHDAY=1;BYHOUR=0;BYMINUTE=0;BYSECOND=0" });
    mocks.send.mockResolvedValue(ack("scheduler.list", { tasks: [task], runs: [] }));
    act(() => { useAppStore.setState({ conversationId: "pane-B", workingDirectory: "C:/B", draft: "Unsent B", scheduledTasks: [makeTask({ id: "B-only", name: "B task" })] }); openThreadAutomationSettings(owner, task); });
    render(<ScheduledTasksPage />);
    await act(async () => {});
    expect(mocks.send).toHaveBeenCalledWith({ type: "scheduler.list", scheduler_scope: "global" }, "scheduler.list");
    expect(screen.getByLabelText("重复计划")).toHaveProperty("value", "custom");
    expect(screen.queryByText("查看 Cron 表达式")).toBeNull(); expect(screen.queryByLabelText("任务权限模式")).toBeNull();
    expect(useAppStore.getState()).toMatchObject({ conversationId: "pane-B", workingDirectory: "C:/B", draft: "Unsent B" });
    expect(mutations()).toHaveLength(0);
  });

  it("keeps an acknowledged management root when a bound task is opened through target B", async () => {
    vi.useFakeTimers();
    const task = makeTask({ conversation_id: "pane-B" });
    const targetOwner = { ...owner, id: "pane-B", title: "Chat B", workspaceRoot: "C:/B" };
    render(<ThreadAutomationPanel editor={{ ...editor(task), owner: targetOwner }} />);
    change("提示词", "Revised from target B");
    await act(async () => { await vi.advanceTimersByTimeAsync(600); });
    expect(mocks.send).toHaveBeenLastCalledWith(expect.objectContaining({ type: "scheduler.update", task_id: task.id, task_workspace_root: "C:/A",
      owner_conversation_id: "pane-B", workspace_root: "C:/B", conversation_id: "pane-B" }), "scheduler.update");
    const picker = await targetPicker(); fireEvent.click(within(picker).getByRole("button", { name: "每次新建聊天" }));
    expect(screen.getByLabelText("定时任务项目")).toHaveProperty("value", "C:/A");
    await act(async () => { await vi.advanceTimersByTimeAsync(600); });
    expect(mocks.send).toHaveBeenLastCalledWith(expect.objectContaining({ type: "scheduler.update", task_workspace_root: "C:/A", kind: "cron", execution_workspace_root: null, workspace_root: "C:/B" }), "scheduler.update");
  });

  it("adopts an acknowledged Settings edit in a clean pane and preserves an existing unsaved local draft", async () => {
    vi.useFakeTimers();
    const original = makeTask();
    const view = render(<ThreadAutomationPanel editor={editor(original)} />);
    const fromSettings = { ...original, name: "Updated in Settings", prompt: "Saved Settings prompt" };
    view.rerender(<ThreadAutomationPanel editor={editor(fromSettings)} />);
    expect(screen.getByLabelText("任务名称")).toHaveProperty("value", "Updated in Settings");
    expect(screen.getByLabelText("提示词")).toHaveProperty("value", "Saved Settings prompt");
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(mutations()).toHaveLength(0);
    change("提示词", "Keep my unsaved sidebar draft");
    view.rerender(<ThreadAutomationPanel editor={editor({ ...fromSettings, prompt: "A later Settings edit" })} />);
    expect(screen.getByLabelText("提示词")).toHaveProperty("value", "Keep my unsaved sidebar draft");
  });

  it("receives its owner's late model metadata without adopting another selected chat's catalog while hidden", () => {
    vi.useFakeTimers();
    useAppStore.setState({ currentModel: "", availableModels: [], availableModelOptions: [] });
    render(<ThreadAutomationPanel editor={editor(makeTask({ kind: "cron", conversation_id: "" }))} />);
    const options = () => Array.from((screen.getByLabelText("定时任务模型") as HTMLSelectElement).options).map(option => option.value);
    expect(options()).toEqual([""]);
    act(() => useAppStore.setState({ currentModel: "late-model", availableModels: ["late-model"], availableModelLabels: { "late-model": "Late model" },
      availableModelOptions: [{ model: "late-model", reasoningEffortLevels: ["low", "xhigh"], defaultReasoningEffort: "low" }] }));
    expect(options()).toEqual(["", "late-model"]);
    change("定时任务模型", "late-model");
    expect(Array.from((screen.getByLabelText("定时任务思考强度") as HTMLSelectElement).options).map(option => option.value)).toEqual(["", "low", "xhigh"]);
    act(() => useAppStore.setState({ conversationId: "pane-B", workingDirectory: "C:/B", currentModel: "B-model", availableModels: ["B-model"],
      availableModelOptions: [{ model: "B-model", reasoningEffortLevels: ["medium"], defaultReasoningEffort: "medium" }] }));
    expect(options()).toEqual(["late-model"]);
    expect((screen.getByLabelText("定时任务模型") as HTMLSelectElement).value).toBe("late-model");
  });

  it.each([
    {
      locale: "zh-CN" as const,
      promptLabel: "提示词",
      ruleTriggerLabel: "编辑计划规则",
      dialogTitle: "编辑计划规则",
      invalidRuleText: "请输入有效的 RRULE",
      saveLabel: "保存",
    },
    {
      locale: "en-US" as const,
      promptLabel: "Prompts",
      ruleTriggerLabel: "Edit schedule rule",
      dialogTitle: "Edit schedule rule",
      invalidRuleText: "Enter a valid RRULE",
      saveLabel: "Save",
    },
  ])("keeps unsaved RRULE drafts open during IME composing Escape in $locale and restores focus on plain Escape", async ({
    locale,
    promptLabel,
    ruleTriggerLabel,
    dialogTitle,
    invalidRuleText,
    saveLabel,
  }) => {
    vi.useFakeTimers();
    const original = "RRULE:FREQ=MONTHLY;BYMONTHDAY=1;BYHOUR=9;BYMINUTE=0";
    const onClose = vi.fn();
    render(
      <LanguageProvider locale={locale}>
        <ThreadAutomationPanel editor={editor(makeTask({ schedule: original }))} onClose={onClose} />
      </LanguageProvider>,
    );

    const promptField = screen.getByLabelText(promptLabel) as HTMLTextAreaElement;
    fireEvent.change(promptField, { target: { value: "Keep outer automation prompt draft" } });

    const ruleButton = screen.getByRole("button", { name: ruleTriggerLabel });
    ruleButton.focus();
    fireEvent.click(ruleButton);

    const dialog = screen.getByRole("dialog", { name: dialogTitle });
    const textarea = within(dialog).getByLabelText("RRULE") as HTMLTextAreaElement;
    const draftRrule = "RRULE:FREQ=中文未完成候选";
    fireEvent.change(textarea, { target: { value: draftRrule } });
    expect(within(dialog).getByText(invalidRuleText)).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: saveLabel })).toHaveProperty("disabled", true);
    textarea.focus();

    for (const imeInit of [{ key: "Escape", isComposing: true }, { key: "Escape", keyCode: 229 }]) {
      fireEvent.keyDown(textarea, imeInit);
      expect(screen.getByRole("dialog", { name: dialogTitle })).toBe(dialog);
      expect(textarea.value).toBe(draftRrule);
      expect(within(dialog).getByText(invalidRuleText)).toBeTruthy();
      expect(document.activeElement).toBe(textarea);
      expect(promptField.value).toBe("Keep outer automation prompt draft");
      expect(onClose).not.toHaveBeenCalled();
      expect(mutations()).toHaveLength(0);
    }

    fireEvent.keyDown(textarea, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: dialogTitle })).toBeNull();
    expect(promptField.value).toBe("Keep outer automation prompt draft");
    expect(document.activeElement).toBe(ruleButton);
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(mutations()).toHaveLength(1);

    fireEvent.click(ruleButton);
    const reopened = screen.getByRole("dialog", { name: dialogTitle });
    const reopenedInput = within(reopened).getByLabelText("RRULE") as HTMLTextAreaElement;
    expect(reopenedInput.value).toBe(original);
    const updatedRule = "RRULE:FREQ=WEEKLY;BYDAY=MO;BYHOUR=10;BYMINUTE=15";
    fireEvent.change(reopenedInput, { target: { value: updatedRule } });
    const saveButton = within(reopened).getByRole("button", { name: saveLabel });
    expect(saveButton).toHaveProperty("disabled", false);
    fireEvent.click(saveButton);
    await act(async () => { await vi.advanceTimersByTimeAsync(600); });
    expect(mocks.send).toHaveBeenLastCalledWith(
      expect.objectContaining({ type: "scheduler.update", schedule: updatedRule }),
      "scheduler.update",
    );
  });

  describe("AutomationTargetPicker IME composition guards", () => {
    afterEach(() => {
      render(<LanguageProvider locale="zh-CN"><span /></LanguageProvider>);
      cleanup();
      document.documentElement.lang = "";
    });

    it.each([
      ["zh-CN", "提示词", "定时任务目标", "搜索聊天", "每次新建聊天", { isComposing: true }],
      ["zh-CN", "提示词", "定时任务目标", "搜索聊天", "每次新建聊天", { keyCode: 229, isComposing: false }],
      ["en-US", "Prompts", "Scheduled task destination", "Search chats", "New chat each run", { isComposing: true }],
      ["en-US", "Prompts", "Scheduled task destination", "Search chats", "New chat each run", { keyCode: 229, isComposing: false }],
    ] as const)("keeps target chat search menu, query and input focus intact on composing Escape and ArrowDown in %s (%j)", async (
      locale,
      promptLabel,
      destBtnLabel,
      searchLabel,
      newChatLabel,
      flags,
    ) => {
      mocks.send.mockResolvedValue(ack("scheduler.list", { tasks: [] }));
      useAppStore.setState({
        conversations: [
          { id: owner.id, title: owner.title, workspaceRoot: owner.workspaceRoot, updatedAt: "today", pinned: true },
          { id: "pane-zh", title: "中文候选目标聊天", workspaceRoot: "C:/A", updatedAt: "today" },
        ],
      });

      render(<LanguageProvider locale={locale}><ThreadAutomationPanel editor={editor(makeTask())} inSettings /></LanguageProvider>);
      const promptField = screen.getByLabelText(promptLabel) as HTMLTextAreaElement;
      fireEvent.change(promptField, { target: { value: "Keep unsaved prompt draft" } });

      const destTrigger = screen.getByRole("button", { name: destBtnLabel });
      await act(async () => { fireEvent.click(destTrigger); });

      const menu = screen.getByRole("dialog", { name: searchLabel });
      const searchInput = within(menu).getByLabelText(searchLabel) as HTMLInputElement;
      fireEvent.change(searchInput, { target: { value: "中文" } });
      searchInput.focus();

      expect(fireEvent.keyDown(searchInput, { key: "ArrowDown", ...flags })).toBe(true);
      expect(document.activeElement).toBe(searchInput);
      expect(within(menu).getByRole("button", { name: newChatLabel })).not.toBe(document.activeElement);

      expect(fireEvent.keyDown(searchInput, { key: "Escape", ...flags })).toBe(true);
      expect(screen.getByRole("dialog", { name: searchLabel })).toBe(menu);
      expect(searchInput.value).toBe("中文");
      expect(document.activeElement).toBe(searchInput);
      expect(promptField.value).toBe("Keep unsaved prompt draft");
      expect(mutations()).toHaveLength(0);

      // Plain ArrowDown moves focus cleanly; plain Escape restores trigger focus; explicit click updates destination.
      fireEvent.keyDown(searchInput, { key: "ArrowDown" });
      expect(document.activeElement).toBe(within(menu).getByRole("button", { name: newChatLabel }));

      fireEvent.keyDown(searchInput, { key: "Escape" });
      expect(screen.queryByRole("dialog", { name: searchLabel })).toBeNull();
      expect(document.activeElement).toBe(destTrigger);

      await act(async () => { fireEvent.click(destTrigger); });
      const reopenedMenu = screen.getByRole("dialog", { name: searchLabel });
      expect((within(reopenedMenu).getByLabelText(searchLabel) as HTMLInputElement).value).toBe("");
      fireEvent.click(within(reopenedMenu).getByRole("button", { name: "中文候选目标聊天" }));
      expect(screen.queryByRole("dialog", { name: searchLabel })).toBeNull();
      expect(destTrigger.title).toBe("中文候选目标聊天");
    });

    it("guards defaultPrevented Escape in target menu and handles Escape on trigger while open", async () => {
      mocks.send.mockResolvedValue(ack("scheduler.list", { tasks: [] }));
      render(<LanguageProvider locale="zh-CN"><ThreadAutomationPanel editor={editor(makeTask())} inSettings /></LanguageProvider>);
      const destTrigger = screen.getByRole("button", { name: "定时任务目标" });
      await act(async () => { fireEvent.click(destTrigger); });
      const menu = screen.getByRole("dialog", { name: "搜索聊天" });
      const searchInput = within(menu).getByLabelText("搜索聊天");

      const prevented = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
      prevented.preventDefault();
      act(() => { searchInput.dispatchEvent(prevented); });
      expect(screen.getByRole("dialog", { name: "搜索聊天" })).toBe(menu);

      // Move focus to trigger while open: IME composing Escape keeps open, plain Escape closes
      destTrigger.focus();
      fireEvent.keyDown(destTrigger, { key: "Escape", isComposing: true });
      expect(screen.getByRole("dialog", { name: "搜索聊天" })).toBe(menu);
      fireEvent.keyDown(destTrigger, { key: "Escape" });
      expect(screen.queryByRole("dialog", { name: "搜索聊天" })).toBeNull();
      expect(document.activeElement).toBe(destTrigger);
    });
  });

  it("blocks invalid numeric and out-of-bounds RRULE values in the editor before saving or scheduling", async () => {
    mocks.send.mockResolvedValue(ack("scheduler.list", { tasks: [] }));
    render(<ThreadAutomationPanel editor={editor()} />);
    change("提示词", "Valid scheduled prompt");
    fireEvent.click(screen.getByRole("button", { name: /^重复计划，当前：/ }));
    fireEvent.click(screen.getByRole("option", { name: "自定义" }));
    const editRule = screen.getByRole("button", { name: "编辑计划规则" });
    fireEvent.click(editRule);
    const dialog = screen.getByRole("dialog", { name: "编辑计划规则" });
    const textarea = within(dialog).getByLabelText("RRULE") as HTMLTextAreaElement;
    const saveButton = within(dialog).getByRole("button", { name: "保存" }) as HTMLButtonElement;

    for (const invalidRule of [
      "RRULE:FREQ=MONTHLY;BYMONTHDAY=15;BYHOUR=18;BYMINUTE=中文候选",
      "RRULE:FREQ=MONTHLY;BYMONTHDAY=15;BYHOUR=18;BYMINUTE=30abc",
      "RRULE:FREQ=MONTHLY;BYMONTHDAY=15;BYHOUR=18;BYMINUTE=30,中文候选",
      "RRULE:FREQ=MONTHLY;BYMONTHDAY=15;BYHOUR=25;BYMINUTE=30",
      "RRULE:FREQ=MONTHLY;BYMONTHDAY=15;BYHOUR=18;BYMINUTE=60",
    ]) {
      fireEvent.change(textarea, { target: { value: invalidRule } });
      expect(textarea.getAttribute("aria-invalid")).toBe("true");
      expect(within(dialog).getByRole("alert").textContent).toBe("请输入有效的 RRULE");
      expect(saveButton.disabled).toBe(true);
      expect(textarea.value).toBe(invalidRule);
      expect(mutations()).toHaveLength(0);
    }

    const validRule = "RRULE:FREQ=MONTHLY;BYMONTHDAY=15;BYHOUR=18;BYMINUTE=30";
    fireEvent.change(textarea, { target: { value: validRule } });
    expect(textarea.getAttribute("aria-invalid")).toBe("false");
    expect(within(dialog).queryByRole("alert")).toBeNull();
    expect(saveButton.disabled).toBe(false);
    fireEvent.click(saveButton);
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "创建定时任务" })); });
    expect(mocks.send).toHaveBeenCalledWith(expect.objectContaining({ type: "scheduler.add", schedule: validRule }), "scheduler.add");
  });

  it("submits explicit empty execution_workspace_root and projectless_base when creating a global task with no workspace or recent projects", async () => {
    useAppStore.setState({ workingDirectory: "", recentWorkspaces: [], conversations: [] });
    const projectlessOwner = { id: "", title: "", workspaceRoot: "", permissionMode: "confirm" as const, schedulerScope: "global" as const };
    render(<ThreadAutomationPanel editor={{ owner: projectlessOwner, task: null }} inSettings variant="create-dialog" />);
    fireEvent.click(screen.getByRole("button", { name: "高级" }));
    expect(screen.getByLabelText("定时任务项目")).toHaveProperty("value", "__none__");
    change("说明…", "Daily summary without any project");
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "创建" })); });
    expect(mocks.preferences).toHaveBeenCalledTimes(1);
    expect(mocks.send).toHaveBeenLastCalledWith(
      expect.objectContaining({
        type: "scheduler.add",
        execution_workspace_root: "",
        projectless_base: "D:/Real task outputs",
      }),
      "scheduler.add",
    );
  });

  it("W11UI-26 & W9FDR-12: supports Save & run now, recurrence End repeat UNTIL date, auto-archive toggle, browse folder button, and dirty discard confirmation", async () => {
    mocks.send.mockImplementation(async (command: { type: string; prompt?: string }) =>
      command.type === "scheduler.add" || command.type === "scheduler.update"
        ? ack(command.type, { task: { id: "new-t1", name: "Run immediately", prompt: command.prompt ?? "Run immediately", schedule: "RRULE:FREQ=DAILY;BYHOUR=9;BYMINUTE=0;UNTIL=20261231T235959Z", kind: "cron", workspace_root: "C:/A", permission_mode: "auto", isolation: "worktree", enabled: true } })
        : ack(command.type, { ok: true }),
    );
    const projectlessOwner = { id: "", title: "", workspaceRoot: "", permissionMode: "confirm" as const, schedulerScope: "global" as const };
    render(<ThreadAutomationPanel editor={{ id: "draft-1", owner: projectlessOwner, open: true }} inSettings variant="create-dialog" />);

    change("说明…", "Run immediately");
    const primaryRows = document.querySelectorAll(".automation-create-form > .automation-section > .automation-detail-row");
    expect(primaryRows).toHaveLength(3);
    expect(screen.getByTestId("automation-timezone-row")).toBeTruthy();
    const advancedBtn = screen.getByRole("button", { name: "高级" });
    expect(advancedBtn.lastElementChild?.tagName.toLowerCase()).toBe("svg");
    fireEvent.click(advancedBtn);
    expect(screen.getByTestId("automation-browse-project-folder")).toBeTruthy();
    const autoArchiveToggle = screen.getByTestId("automation-auto-archive-toggle");
    fireEvent.click(autoArchiveToggle);
    expect(autoArchiveToggle.getAttribute("aria-checked")).toBe("true");

    // Set recurrence end-repeat date (inside Advanced in create mode) -> generates RRULE UNTIL
    expect(screen.getByTestId("automation-end-repeat-row").closest(".automation-create-advanced")).toBeTruthy();
    const endRepeatSelect = screen.getByRole("button", { name: /结束重复/ });
    fireEvent.click(endRepeatSelect);
    fireEvent.click(await screen.findByRole("option", { name: "按日期结束" }));
    const dateInput = screen.getByTestId("automation-end-repeat-date") as HTMLInputElement;
    fireEvent.change(dateInput, { target: { value: "2026-12-31" } });

    // Create mode renders strictly the 2-pill footer (Cancel + Create) with no edit-only buttons
    expect(screen.queryByTestId("automation-discard-changes-btn")).toBeNull();
    expect(screen.queryByTestId("automation-save-and-run-btn")).toBeNull();
    const createFooterButtons = Array.from(document.querySelectorAll(".automation-dialog-actions button")).map(btn => btn.textContent?.trim());
    expect(createFooterButtons).toEqual(["取消", "创建"]);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "创建" }));
    });
    expect(mocks.send).toHaveBeenCalledWith(
      expect.objectContaining({ type: "scheduler.add", schedule: expect.stringContaining("UNTIL=20261231T235959Z"), auto_archive: true }),
      "scheduler.add",
    );

    // Edit mode preserves Discard changes and Save & run now
    cleanup();
    const saved = {
      id: "new-t1",
      name: "Run immediately",
      prompt: "Run immediately",
      schedule: "RRULE:FREQ=DAILY;BYHOUR=9;BYMINUTE=0;UNTIL=20261231T235959Z",
      kind: "cron" as const,
      workspace_root: "C:/A",
      permission_mode: "auto",
      isolation: "worktree" as const,
      enabled: true,
    };
    render(<ThreadAutomationPanel editor={{ id: "edit-1", owner: projectlessOwner, task: saved, open: true }} inSettings variant="create-dialog" />);
    change("说明…", "Run immediately edited");
    expect(screen.getByTestId("automation-discard-changes-btn")).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByTestId("automation-save-and-run-btn"));
    });
    expect(mocks.send).toHaveBeenCalledWith(
      expect.objectContaining({ type: "scheduler.update", task_id: "new-t1", prompt: "Run immediately edited" }),
      "scheduler.update",
    );
    expect(mocks.send).toHaveBeenCalledWith(
      expect.objectContaining({ type: "scheduler.run_now", task_id: "new-t1" }),
      "scheduler.run_now",
    );
  });

  it("supports newDedicatedChat destination on unsaved panel automations and hides it once saved", async () => {
    mocks.send.mockImplementation(async (command: Record<string, unknown>) => {
      if (command.type === "scheduler.list") return ack("scheduler.list", { tasks: [], runs: [] });
      if (command.type === "conversation.create") return ack("conversation.create", { conversation_id: "dedicated-1" });
      return ack(String(command.type), { task: makeTask({ ...command as Partial<ScheduledTaskEntry>, id: "ded-task", conversation_id: "dedicated-1" }) });
    });
    render(<LanguageProvider locale="zh-CN"><ThreadAutomationPanel editor={editor()} /></LanguageProvider>);
    const picker = await targetPicker();
    const dedicated = within(picker).getByTestId("automation-destination-new-dedicated");
    expect(dedicated.textContent).toContain("此任务的新聊天");
    fireEvent.click(dedicated);
    change("提示词", "Dedicated task prompt");
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "创建定时任务" })); });
    expect(mocks.send).toHaveBeenCalledWith(expect.objectContaining({ type: "conversation.create", title: owner.title }), "conversation.create");
    expect(mocks.send).toHaveBeenCalledWith(expect.objectContaining({ type: "scheduler.add", kind: "heartbeat", conversation_id: "dedicated-1" }), "scheduler.add");
    const savedPicker = await targetPicker();
    expect(within(savedPicker).queryByTestId("automation-destination-new-dedicated")).toBeNull();
  });

  it.each([
    ["auto", "info", "定时任务会使用你配置的沙盒设置"],
    ["bypass", "danger", "完整访问权限运行定时任务会带来更高风险"],
    ["read_only", "info", "该设置为只读"],
  ] as const)("renders 49173 sandbox warning banner for %s mode", (permissionMode, tone, snippet) => {
    render(<LanguageProvider locale="zh-CN"><ThreadAutomationPanel editor={editor(makeTask({ kind: "cron", conversation_id: "", permission_mode: permissionMode }))} /></LanguageProvider>);
    const banner = screen.getByTestId("automation-sandbox-banner");
    expect(banner.getAttribute("data-tone")).toBe(tone);
    expect(banner.textContent).toContain(snippet);
    expect(banner.textContent).not.toContain("<rulesDocsLink>");
  });
  it("shows the task timezone row and edits it through the searchable Codex timezone picker", async () => {
    vi.useFakeTimers();
    render(<ThreadAutomationPanel editor={editor(makeTask({ timezone: "Etc/GMT-8" }))} />);
    const row = screen.getByTestId("automation-timezone-row");
    expect(row.textContent).toContain("时区");
    expect(row.textContent).toContain("中国 / 新加坡标准时间");
    fireEvent.click(within(row).getByRole("button", { name: "时区" }));
    const dialog = screen.getByRole("dialog", { name: "时区" });
    const search = within(dialog).getByRole("textbox", { name: "搜索时区…" });
    expect(search.getAttribute("placeholder")).toBe("搜索时区…");
    expect(dialog.querySelector('[data-timezone="Etc/GMT-8"]')?.getAttribute("aria-selected")).toBe("true");
    fireEvent.change(search, { target: { value: "zzzz-missing-zone" } });
    expect(within(dialog).getByRole("status").textContent).toBe("未找到时区");
    fireEvent.change(search, { target: { value: "New York" } });
    const newYork = dialog.querySelector<HTMLButtonElement>('[data-timezone="America/New_York"]')!;
    expect(newYork).toBeTruthy();
    fireEvent.click(newYork);
    expect(screen.queryByRole("dialog", { name: "时区" })).toBeNull();
    expect(row.textContent).not.toContain("中国 / 新加坡标准时间");
    await act(async () => { await vi.advanceTimersByTimeAsync(600); });
    expect(mocks.send).toHaveBeenLastCalledWith(expect.objectContaining({
      type: "scheduler.update", task_id: "pane-task", timezone: "America/New_York",
    }), "scheduler.update");
  });

  it("offers the hourly interval in the create dialog and submits the chosen timezone", async () => {
    render(<ThreadAutomationPanel editor={{ id: "draft-hourly", owner, open: true }} inSettings variant="create-dialog" />);
    const repeat = screen.getByLabelText("重复计划") as HTMLSelectElement;
    expect(Array.from(repeat.options).map(option => option.value)).toEqual(["hourly", "daily", "weekdays", "weekly", "custom"]);
    change("重复计划", "hourly");
    const interval = screen.getByLabelText("重复间隔") as HTMLInputElement;
    fireEvent.change(interval, { target: { value: "15" } });
    fireEvent.click(within(screen.getByTestId("automation-timezone-row")).getByRole("button", { name: "时区" }));
    fireEvent.click(screen.getByRole("dialog", { name: "时区" }).querySelector('[data-timezone="UTC"]')!);
    change("说明…", "Hourly check");
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "创建" })); });
    const [[request]] = mutations().filter(([command]) => command.type === "scheduler.add");
    expect(request).toMatchObject({ type: "scheduler.add", auto_archive: false, timezone: "UTC" });
    expect(request.schedule).toContain("FREQ=MINUTELY");
    expect(request.schedule).toContain("INTERVAL=15");
  });

  it("saves the Codex Archive successful runs toggle as part of the task configuration", async () => {
    vi.useFakeTimers();
    const task = makeTask({ kind: "cron", conversation_id: "", auto_archive: false });
    render(<ThreadAutomationPanel editor={editor(task)} />);
    const toggle = screen.getByTestId("automation-auto-archive-toggle");
    expect(toggle.getAttribute("aria-label")).toBe("归档成功运行记录");
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    await act(async () => { await vi.advanceTimersByTimeAsync(600); });
    expect(mocks.send).toHaveBeenLastCalledWith(expect.objectContaining({
      type: "scheduler.update", task_id: "pane-task", kind: "cron", auto_archive: true,
    }), "scheduler.update");
  });
});
