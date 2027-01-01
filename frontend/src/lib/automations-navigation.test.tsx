/* @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAppStore } from "../stores";
import { SchedulerTab } from "../overlays/SchedulerTab";
import { ScheduledTasksPage } from "../overlays/ScheduledTasksPage";
import { closeAutomations, getAutomationsPageState, markAllAutomationsRead, openAutomations, useAutomationInbox } from "./automations-navigation";

const { send } = vi.hoisted(() => {
  Object.defineProperty(globalThis, "matchMedia", { configurable: true,
    value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) });
  return { send: vi.fn() };
});
vi.mock("../protocol/ws-outbox", () => ({
  sendClientCommand: vi.fn(), sendClientCommandAwaitResult: send,
  commandResultSucceeded: (result: { level?: string }) => result.level !== "error",
}));
vi.mock("../overlays/ToastContainer", () => ({ pushToast: vi.fn() }));

beforeEach(() => {
  vi.clearAllMocks();
  openAutomations();
  useAppStore.setState({ conversationId: "settings-B", workingDirectory: "C:/settings-B", draft: "B main draft",
    isConnected: true, settingsOpen: false, scheduledTasks: [], scheduledTaskRuns: [],
    conversations: [{ id: "settings-B", title: "Thread B", workspaceRoot: "C:/settings-B", updatedAt: "today" },
      { id: "settings-A", title: "Thread A", workspaceRoot: "C:/settings-A", updatedAt: "today" }] });
});
afterEach(async () => {
  cleanup();
  if (vi.isFakeTimers()) await vi.runAllTimersAsync();
  vi.useRealTimers();
  closeAutomations();
});

it("shares the 60s inbox poll, rolls back failed writes and retries without dropping newer results", async () => {
  vi.useFakeTimers();
  const key = "minicode.automations.readAt";
  localStorage.setItem(key, "42");
  const snapshot = (ids: string[]) => ({ level: "success", data: { unread_runs: { remote: ids } } });
  let deny!: () => void;
  send.mockResolvedValueOnce(snapshot(["old"]))
    .mockImplementationOnce(() => new Promise(resolve => {
      deny = () => resolve({ level: "error", message: "write failed" });
    }))
    .mockRejectedValueOnce(new Error("refresh unavailable"))
    .mockResolvedValueOnce(snapshot(["old", "late"]))
    .mockResolvedValueOnce({ level: "success", data: { changed: 0 } })
    .mockResolvedValueOnce(snapshot(["late"]));
  const first = renderHook(() => useAutomationInbox(true));
  const second = renderHook(() => useAutomationInbox(true));
  await act(async () => {});
  expect(send).toHaveBeenCalledTimes(1);
  expect(first.result.current?.get("remote")?.has("old")).toBe(true);
  let action!: Promise<void>;
  act(() => { action = markAllAutomationsRead(); });
  expect(second.result.current?.size).toBe(0);
  await act(async () => {
    deny();
    await expect(action).rejects.toThrow("write failed");
  });
  expect(localStorage.getItem(key)).toBe("42");
  expect(first.result.current?.get("remote")?.has("old")).toBe(true);
  first.unmount();
  await act(async () => vi.advanceTimersByTimeAsync(60_000));
  expect(second.result.current?.get("remote")?.size).toBe(2);
  await act(async () => markAllAutomationsRead());
  expect(second.result.current?.get("remote")).toEqual(new Set(["late"]));
  expect(localStorage.getItem(key)).toBe(String(Date.now()));
  second.unmount();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(send).toHaveBeenCalledTimes(6);
  localStorage.removeItem(key);
});

it("opens the captured task on Scheduled, uses its directed ACK and retains unsaved fields across ordinary navigation", async () => {
  vi.useFakeTimers();
  const owner = { id: "settings-A", title: "Thread A", workspaceRoot: "C:/settings-A", permissionMode: "auto" as const };
  let taskA = { id: "task-A", name: "A task", prompt: "A prompt", schedule: "0 * * * *", permission_mode: "auto",
    enabled: true, conversation_id: owner.id, workspace_root: owner.workspaceRoot };
  const siblingA = { ...taskA, id: "sibling-A", name: "A sibling", conversation_id: "A sibling thread" };
  const taskB = { ...taskA, id: "task-B", name: "B only", conversation_id: "settings-B", workspace_root: "C:/settings-B" };
  const runA = { id: "run-A", task_id: taskA.id, status: "completed", scheduled_at: "2026-10-23T00:00:00Z", conversation_id: owner.id };
  const runB = { ...runA, id: "run-B", task_id: taskB.id, conversation_id: "settings-B" };
  useAppStore.setState({ scheduledTasks: [taskB], scheduledTaskRuns: [runB] });
  send.mockImplementation(async (command: Record<string, unknown>) => {
    if (command.type === "scheduler.update") taskA = { ...taskA, prompt: command.prompt as string };
    return { type: "command.result", level: "success", data: command.type === "scheduler.list"
      ? { tasks: command.scheduler_scope === "global" ? [taskA, siblingA, taskB] : command.owner_conversation_id === owner.id ? [taskA, siblingA] : [taskB], runs: command.scheduler_scope === "global" ? [runA, runB] : command.owner_conversation_id === owner.id ? [runA] : [runB] }
      : { task: taskA } };
  });
  const side = render(<SchedulerTab editor={{ id: taskA.id, owner, task: taskA, open: true }} />);
  fireEvent.click(screen.getByRole("button", { name: "打开设置" }));
  expect(getAutomationsPageState().open).toBe(true);
  expect(useAppStore.getState()).toMatchObject({ settingsOpen: false,
    conversationId: "settings-B", workingDirectory: "C:/settings-B", draft: "B main draft" });
  side.unmount();
  await act(async () => { render(<ScheduledTasksPage />); });
  expect(screen.getByRole("dialog", { name: "编辑任务" })).toBeTruthy();
  expect(screen.getByLabelText("名称")).toHaveProperty("value", "A task");
  expect(screen.getByRole("button", { name: /A sibling/ })).toBeTruthy();
  expect(screen.getByRole("button", { name: /B only/ })).toBeTruthy();
  expect(send).toHaveBeenCalledWith({ type: "scheduler.list", scheduler_scope: "global" }, "scheduler.list");
  fireEvent.change(screen.getByPlaceholderText("说明…"), { target: { value: "A page edit" } });
  await act(async () => { await vi.advanceTimersByTimeAsync(900); });
  expect(send.mock.calls.filter(([command]) => command.type === "scheduler.update")).toHaveLength(0);
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "保存" })); });
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: "scheduler.update", task_id: taskA.id,
    prompt: "A page edit", scheduler_scope: "global", task_workspace_root: owner.workspaceRoot }), "scheduler.update");
  expect(useAppStore.getState().scheduledTasks).toEqual([taskB]);
  fireEvent.click(screen.getByRole("button", { name: "编辑任务" }));
  fireEvent.change(screen.getByLabelText("名称"), { target: { value: "" } });
  fireEvent.change(screen.getByPlaceholderText("说明…"), { target: { value: "Unsubmitted A page draft" } });
  act(() => openAutomations());
  expect(screen.queryByRole("textbox", { name: "名称" })).toBeNull();
  expect(screen.getByRole("button", { name: /B only/ })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: /B only/ }));
  fireEvent.click(screen.getByRole("button", { name: "编辑任务" }));
  fireEvent.change(screen.getByRole("textbox", { name: "说明…" }), { target: { value: "Unsubmitted B page draft" } });
  act(() => openAutomations());
  fireEvent.click(screen.getByRole("button", { name: /^A task/ }));
  expect(screen.getByRole("textbox", { name: "名称" })).toHaveProperty("value", "");
  expect(screen.getByRole("textbox", { name: "说明…" })).toHaveProperty("value", "Unsubmitted A page draft");
  act(() => openAutomations());
  fireEvent.click(screen.getByRole("button", { name: /B only/ }));
  expect(screen.getByRole("textbox", { name: "说明…" })).toHaveProperty("value", "Unsubmitted B page draft");
  await act(async () => { await vi.advanceTimersByTimeAsync(900); });
  expect(send.mock.calls.filter(([command]) => command.type === "scheduler.update")).toHaveLength(1);
  expect(useAppStore.getState()).toMatchObject({ conversationId: "settings-B", workingDirectory: "C:/settings-B", draft: "B main draft" });
});
