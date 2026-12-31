/* @vitest-environment jsdom */
import { createElement, Fragment } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "../stores";
import {
  dispatchQueuedMessageHistory,
  resetQueuedMessageHistoryForTests,
  waitForQueuedMessageHistory,
} from "../composer/queued-message-undo";
import { watchArchiveSchedules } from "./archive-confirmation";
import { archiveChatGroup } from "./archive-chat-group";

const mocks = vi.hoisted(() => ({
  confirm: vi.fn(),
  archive: vi.fn(),
  send: vi.fn(),
  toast: vi.fn(),
}));
vi.mock("../overlays/DialogService", () => ({ showConfirm: mocks.confirm, showPrompt: vi.fn() }));
vi.mock("../overlays/ToastContainer", () => ({ pushToast: mocks.toast }));
vi.mock("../chat/archive-conversation", () => ({ setConversationArchived: mocks.archive }));
vi.mock("../protocol/ws-outbox", async load => ({
  ...await load<typeof import("../protocol/ws-outbox")>(),
  sendClientCommandAwaitResult: mocks.send,
  commandResultSucceeded: (result: { level?: string }) => result.level !== "error" && result.level !== "failed",
}));

type ConfirmOptions = Parameters<Parameters<typeof mocks.confirm>[0]>[0];
const messageText = (options: ConfirmOptions) =>
  typeof options.message === "string" ? options.message
    : renderToStaticMarkup(createElement(Fragment, null, options.message as never)).replace(/<[^>]+>/g, "");

let stopWatching: (() => void) | undefined;

async function warmSchedules(tasks: unknown[] = []) {
  mocks.send.mockImplementation(async (command: { type: string }) => ({
    type: "command.result", command: command.type, level: "success", message: "", data: { tasks },
  }));
  stopWatching = watchArchiveSchedules();
  await vi.waitFor(() => expect(mocks.send).toHaveBeenCalledWith(
    expect.objectContaining({ type: "scheduler.list", scheduler_scope: "global" }), "scheduler.list", expect.anything(),
  ));
  await Promise.resolve();
  await Promise.resolve();
}

beforeEach(() => {
  vi.clearAllMocks();
  resetQueuedMessageHistoryForTests();
  mocks.archive.mockImplementation(async () => ({ type: "command.result", command: "conversation.archive", level: "success", message: "", data: {} }));
  mocks.confirm.mockResolvedValue(false);
  useAppStore.setState({
    conversations: [
      { id: "a", title: "Chat A", updatedAt: "2026-12-20", workspaceRoot: "/proj" },
      { id: "b", title: "Chat B", updatedAt: "2026-12-21", workspaceRoot: "/proj" },
    ],
    conversationId: "reader", isConnected: true, isStreaming: false,
    conversationStreaming: {}, conversationHydration: {}, conversationMessages: {}, messages: [],
    sideChats: {}, pendingConversationSwitchId: null, pendingApproval: null, approvalQueue: [],
    pendingAskUser: null, askUserQueue: [], pendingDiffReview: null, diffReviewQueue: [], runtimeSession: null,
  });
});
afterEach(() => {
  stopWatching?.();
  stopWatching = undefined;
  resetQueuedMessageHistoryForTests();
});

describe("archiveChatGroup (Codex 26.1218.102019 m5nC.r)", () => {
  it("uses project copy, archives every chat in one undo entry and reports success", async () => {
    await warmSchedules();
    mocks.confirm.mockImplementation(async (options: ConfirmOptions) => { await options.onConfirm?.(); return true; });
    await archiveChatGroup({ kind: "project", label: "Project A", ids: ["a", "b"] }, { isConnected: true });
    const options = mocks.confirm.mock.calls[0][0] as ConfirmOptions;
    expect(options).toMatchObject({
      variant: "priority-archive", title: "归档 2 个聊天？", confirmLabel: "全部归档", cancelLabel: "取消",
      pendingLabel: "正在归档…", danger: false,
    });
    expect(messageText(options)).toBe("这会将 Project A 中的聊天归档。之后你可以在已归档的聊天中找到它们");
    expect(mocks.archive.mock.calls.map(([id, archived]) => [id, archived])).toEqual([["a", true], ["b", true]]);
    expect(mocks.toast).toHaveBeenCalledWith("已归档 2 个聊天", "success", 5000, expect.objectContaining({ label: "撤销" }));

    mocks.archive.mockClear();
    expect(dispatchQueuedMessageHistory("undo")).toBe(true);
    await waitForQueuedMessageHistory();
    expect(mocks.archive.mock.calls.map(([id, archived]) => [id, archived])).toEqual([["a", false], ["b", false]]);
  });

  it("escalates to the scheduled-task confirmation when a target owns a heartbeat", async () => {
    await warmSchedules([{ kind: "heartbeat", conversation_id: "a", enabled: true, name: "Morning" }]);
    await archiveChatGroup({ kind: "project", label: "Project A", ids: ["a", "b"] }, { isConnected: true });
    const options = mocks.confirm.mock.calls[0][0] as ConfirmOptions;
    expect(options.title).toBe("是否归档聊天并移除定时任务？");
    expect(options.confirmLabel).toBe("归档并移除");
    expect(messageText(options)).toBe("此操作会移除这些聊天中定时任务，这些任务之后将不再运行");
  });

  it("escalates to the stop-and-archive confirmation for running chats", async () => {
    await warmSchedules();
    useAppStore.setState({ conversationStreaming: { b: true } });
    await archiveChatGroup({ kind: "project", label: "Project A", ids: ["a", "b"] }, { isConnected: true });
    const options = mocks.confirm.mock.calls[0][0] as ConfirmOptions;
    expect(options).toMatchObject({ title: "停止并归档 2 个聊天？", confirmLabel: "停止并归档", danger: true });
    expect(messageText(options)).toBe("归档会停止所有正在进行的工作。你稍后可以在设置中恢复这些聊天。");
  });

  it("appends the unknown-schedules note while the schedule inventory is unavailable", async () => {
    await archiveChatGroup({ kind: "project", label: "Project A", ids: ["a", "b"] }, { isConnected: true });
    const options = mocks.confirm.mock.calls[0][0] as ConfirmOptions;
    expect(options.title).toBe("归档 2 个聊天？");
    expect(messageText(options)).toBe("这会将 Project A 中的聊天归档。之后你可以在已归档的聊天中找到它们归档这些聊天还会移除所有关联的定时任务");
  });

  it("keeps partial results for custom sections, reports how many failed, and undoes the successes", async () => {
    await warmSchedules();
    mocks.archive.mockImplementation(async (id: string, archived: boolean) => ({
      type: "command.result", command: "conversation.archive", level: id === "b" && archived ? "error" : "success", message: "boom", data: {},
    }));
    mocks.confirm.mockImplementation(async (options: ConfirmOptions) => { await options.onConfirm?.(); return true; });
    await archiveChatGroup({ kind: "section", label: "Source section", ids: ["a", "b"] }, { isConnected: true });
    const options = mocks.confirm.mock.calls[0][0] as ConfirmOptions;
    expect(options.title).toBe("归档 2 个聊天？");
    expect(messageText(options)).toBe("这会归档所选聊天。你稍后可在已归档的聊天中找到它们");
    expect(mocks.toast).toHaveBeenCalledWith("已将 Source section 中的 1 个聊天归档；1 个未成功", "error", 5000, expect.objectContaining({ label: "撤销" }));
    expect(useAppStore.getState().conversations).toHaveLength(2);

    mocks.archive.mockClear();
    mocks.archive.mockResolvedValue({ type: "command.result", command: "conversation.unarchive", level: "success", message: "", data: {} });
    expect(dispatchQueuedMessageHistory("undo")).toBe(true);
    await waitForQueuedMessageHistory();
    expect(mocks.archive.mock.calls).toEqual([["a", false, undefined, { restorePin: true }]]);
  });

  it("reports the project error copy when every archive fails", async () => {
    await warmSchedules();
    mocks.archive.mockResolvedValue({ type: "command.result", command: "conversation.archive", level: "error", message: "nope", data: {} });
    mocks.confirm.mockImplementation(async (options: ConfirmOptions) => { await options.onConfirm?.(); return true; });
    await archiveChatGroup({ kind: "project", label: "Project A", ids: ["a"] }, { isConnected: true });
    expect(mocks.toast).toHaveBeenCalledWith("未成功归档 Project A 中的已开启聊天", "error");
  });

  it("threads suggested bulk archives through the archiveSuggestion copy", async () => {
    await warmSchedules();
    await archiveChatGroup({ kind: "suggestion", label: "最近", ids: ["a", "b"], suggested: true }, { isConnected: true });
    const options = mocks.confirm.mock.calls[0][0] as ConfirmOptions;
    expect(options.title).toBe("要将 最近 中的 2 个聊天归档吗？");
    expect(messageText(options)).toBe("你可以稍后在设置中恢复这些聊天");
    expect(options.confirmLabel).toBe("全部归档");
  });
});
