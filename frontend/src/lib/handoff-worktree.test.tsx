// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ClientCommand, CommandResultEvent } from "../protocol/events";
import { registerWebSocketSender, rejectAllPendingCommandResults, resolveClientCommandResult } from "../protocol/ws-outbox";
import { handoffConversationWorktree } from "./handoff-worktree";
import {
  clearBackgroundHandoffTask,
  collectClientHandoffGuards,
  getBackgroundHandoffTasks,
  registerHandoffStoreSnapshotGetter,
  validateHandoffBranchName,
} from "./thread-handoff-state";
import { pushToast } from "../overlays/ToastContainer";
import { useAppStore } from "../stores";

vi.mock("../overlays/ToastContainer", () => ({ pushToast: vi.fn() }));

let commands: ClientCommand[];
const preflight = { allowed: true, checks: [], fingerprint: "initial", dirty_action: "block",
  reuse_branch: true, destination: { branch: "codex/task" }, local_branches: ["main", "release"], local_checkout_branch: "main" };

function answer(command: ClientCommand, data: Record<string, unknown>, message = "ready", level = "success") {
  expect(resolveClientCommandResult({ type: "command.result", command: command.type, client_command_id: command.client_command_id,
    level, message, data } as CommandResultEvent)).toBe(true);
}

beforeEach(() => {
  commands = [];
  vi.mocked(pushToast).mockReset();
  registerWebSocketSender(command => { commands.push(command); return true; });
  registerHandoffStoreSnapshotGetter(() => useAppStore.getState(), listener => useAppStore.subscribe(listener));
});
afterEach(async () => {
  registerWebSocketSender(null);
  await act(async () => {
    rejectAllPendingCommandResults("test ended");
    // Handoff dialogs mount outside the testing library's React root.
    for (const dialog of screen.queryAllByTestId("thread-handoff-modal")) {
      fireEvent.keyDown(dialog, { key: "Escape" });
    }
  });
  cleanup();
  registerHandoffStoreSnapshotGetter(null);
});

async function start(id = "owner-a", target: "local" | "worktree" = "worktree") {
  let operation!: Promise<boolean>;
  const previousCount = commands.length;
  act(() => { operation = handoffConversationWorktree(id, "Task A", target); });
  await waitFor(() => expect(commands).toHaveLength(previousCount + 1));
  return { operation };
}

async function openConfirmation() {
  await act(async () => answer(commands.at(-1)!, preflight));
  expect(await screen.findByRole("dialog", { name: "将“Task A”移到隔离工作区？" })).toBeTruthy();
}

it("coalesces repeated owner actions through preflight, confirmation and execution, then allows a new action", async () => {
  const { operation } = await start();
  expect(handoffConversationWorktree("owner-a", "Task A", "worktree")).toBe(operation);
  expect(commands).toHaveLength(1);
  await openConfirmation();
  expect(handoffConversationWorktree("owner-a", "Task A", "local")).toBe(operation);
  fireEvent.click(screen.getByRole("button", { name: "移动任务" }));
  await waitFor(() => expect(commands).toHaveLength(2));
  expect(commands[1]).toMatchObject({ type: "conversation.worktree.handoff.execute", conversation_id: "owner-a",
    fingerprint: "initial", local_branch: "main" });
  expect(handoffConversationWorktree("owner-a", "Task A", "worktree")).toBe(operation);
  await act(async () => { answer(commands[1], { completed: true }, "moved"); await operation; });
  expect(pushToast).toHaveBeenCalledExactlyOnceWith("已将聊天移至工作树", "success", 5000);
  const retry = await start();
  expect(commands).toHaveLength(3);
  await openConfirmation();
  fireEvent.click(screen.getByRole("button", { name: "取消" }));
  await retry.operation;
  expect(commands).toHaveLength(3);
});

it("uses the existing branch menu and obtains a matching fingerprint for an explicit local branch", async () => {
  const { operation } = await start();
  await openConfirmation();
  const trigger = screen.getByRole("button", { name: "本地检出分支，当前：main" });
  trigger.focus();
  fireEvent.keyDown(trigger, { key: "ArrowDown" });
  fireEvent.click(screen.getByRole("option", { name: "release" }));
  expect(screen.getByRole("button", { name: "本地检出分支，当前：release" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "移动任务" }));
  await waitFor(() => expect(commands).toHaveLength(2));
  expect(commands[1]).toMatchObject({ type: "conversation.worktree.handoff.preflight", conversation_id: "owner-a", local_branch: "release" });
  await act(async () => answer(commands[1], { ...preflight, fingerprint: "release-head", local_checkout_branch: "release" }));
  await waitFor(() => expect(commands).toHaveLength(3));
  expect(commands[2]).toMatchObject({ type: "conversation.worktree.handoff.execute", fingerprint: "release-head", local_branch: "release" });
  await act(async () => { answer(commands[2], { completed: true }); await operation; });
});

it("cancels branch selection without a new preflight or mutation", async () => {
  const { operation } = await start();
  await openConfirmation();
  fireEvent.click(screen.getByRole("button", { name: "本地检出分支，当前：main" }));
  fireEvent.click(screen.getByRole("option", { name: "release" }));
  fireEvent.click(screen.getByRole("button", { name: "取消" }));
  await operation;
  expect(commands).toHaveLength(1);
  expect(pushToast).not.toHaveBeenCalled();
});

it("reports an unavailable selected branch and never executes its obsolete fingerprint", async () => {
  const { operation } = await start();
  await openConfirmation();
  fireEvent.click(screen.getByRole("button", { name: "本地检出分支，当前：main" }));
  fireEvent.click(screen.getByRole("option", { name: "release" }));
  fireEvent.click(screen.getByRole("button", { name: "移动任务" }));
  await waitFor(() => expect(commands).toHaveLength(2));
  await act(async () => {
    answer(commands[1], { allowed: false, checks: [{ severity: "blocking", message: "Branch was checked out elsewhere" }] }, "blocked", "warning");
    await operation;
  });
  expect(commands).toHaveLength(2);
  expect(pushToast).toHaveBeenCalledExactlyOnceWith("Branch was checked out elsewhere", "warning", 6000);
});

it("keeps dirty return-local on the existing stash and confirmation chain for its captured owner", async () => {
  const before = useAppStore.getState();
  const reader = {
    conversationId: "reader",
    pendingConversationSwitchId: null,
    workingDirectory: "C:/reader",
    draft: "Unsent reader draft",
  };
  const messages = [{ id: "saved-input", role: "user" as const, content: "Saved input", timestamp: 1, artifacts: [] }];
  const conversationMessages = { [reader.conversationId]: messages };
  useAppStore.setState({ ...reader, messages, conversationMessages });
  try {
    const { operation } = await start("owner-a", "local");
    expect(commands[0]).toMatchObject({
      type: "conversation.worktree.handoff.preflight", conversation_id: "owner-a", target: "local",
    });
    expect(commands[0]).not.toHaveProperty("dirty_action");
    await act(async () => answer(commands[0], {
      allowed: false,
      checks: [{ code: "source.dirty", severity: "blocking", message: "Dirty source" }],
    }, "blocked", "warning"));
    const dirtyDialog = await screen.findByRole("dialog", { name: "检测到未提交改动" });
    expect(commands).toHaveLength(1);
    fireEvent.click(within(dirtyDialog).getByRole("button", { name: "暂存后继续" }));
    await waitFor(() => expect(commands).toHaveLength(2));
    expect(commands[1]).toMatchObject({
      type: "conversation.worktree.handoff.preflight", conversation_id: "owner-a", target: "local", dirty_action: "stash",
    });
    await act(async () => answer(commands[1], {
      allowed: true,
      fingerprint: "stash",
      checks: [{ severity: "warning", message: "Untracked files will be restored" }],
      dirty_action: "stash",
      reuse_branch: false,
    }));
    const confirmation = within(await screen.findByRole("dialog", { name: "将“Task A”移到本地检出？" }));
    expect(confirmation.getByText(/Untracked files will be restored/)).toBeTruthy();
    expect(confirmation.queryByRole("button", { name: /本地检出分支/ })).toBeNull();
    expect(commands).toHaveLength(2);
    fireEvent.click(confirmation.getByRole("button", { name: "移动任务" }));
    await waitFor(() => expect(commands).toHaveLength(3));
    expect(commands[2]).toMatchObject({
      type: "conversation.worktree.handoff.execute", conversation_id: "owner-a",
      target: "local", fingerprint: "stash", dirty_action: "stash",
    });
    expect(commands[2]).not.toHaveProperty("local_branch");
    await act(async () => {
      answer(commands[2], { completed: true }, "Other task moved");
      expect(await operation).toBe(true);
    });
    expect(pushToast).toHaveBeenCalledExactlyOnceWith("已将聊天移至本地工作空间", "success", 5000);
    const after = useAppStore.getState();
    expect(after).toMatchObject(reader);
    expect(after.messages).toBe(messages);
    expect(after.conversationMessages).toBe(conversationMessages);
    expect(after.conversationWorkbenchStates).toBe(before.conversationWorkbenchStates);
  } finally {
    useAppStore.setState({
      conversationId: before.conversationId,
      pendingConversationSwitchId: before.pendingConversationSwitchId,
      workingDirectory: before.workingDirectory,
      draft: before.draft,
      messages: before.messages,
      conversationMessages: before.conversationMessages,
    });
  }
});

it("reports an initial blocking reason without confirming or executing the handoff", async () => {
  const { operation } = await start("owner-a", "local");
  await act(async () => {
    answer(commands[0], {
      allowed: false,
      checks: [{ severity: "blocking", message: "Another task owns the local checkout" }],
    }, "Cannot move", "warning");
    expect(await operation).toBe(false);
  });
  expect(commands).toHaveLength(1);
  expect(commands[0]).toMatchObject({
    type: "conversation.worktree.handoff.preflight", conversation_id: "owner-a", target: "local",
  });
  expect(screen.queryByTestId("thread-handoff-modal")).toBeNull();
  expect(pushToast).toHaveBeenCalledExactlyOnceWith("Another task owns the local checkout", "warning", 6000);
});

it("releases the owner after an execution error so retry starts a fresh real preflight", async () => {
  const writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  const { operation } = await start();
  await openConfirmation();
  fireEvent.click(screen.getByRole("button", { name: "移动任务" }));
  await waitFor(() => expect(commands).toHaveLength(2));
  await act(async () => { answer(commands[1], { recovery_required: false }, "index locked", "error"); });
  // W10FW8-05: Modal stays open on failure so error timeline, recovery note, and Copy button remain usable.
  expect(screen.getByTestId("thread-handoff-modal")).toBeTruthy();
  expect(screen.getByTestId("handoff-step-timeline")).toBeTruthy();
  expect(screen.getByText("index locked")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "复制错误详情" }));
  expect(writeText).toHaveBeenCalledWith("index locked");
  fireEvent.click(screen.getAllByRole("button", { name: "关闭" }).at(-1)!);
  await act(async () => { await operation; });
  expect(pushToast).toHaveBeenCalledExactlyOnceWith("index locked", "error", 6000);
  const retry = await start();
  expect(commands).toHaveLength(3);
  await act(async () => { answer(commands[2], { allowed: false, checks: [] }, "still running", "warning"); await retry.operation; });
  expect(commands).toHaveLength(3);
});

it("coalesces disconnected waiters and clears the operation for reconnection", async () => {
  const { operation } = await start();
  expect(handoffConversationWorktree("owner-a", "Task A", "worktree")).toBe(operation);
  await act(async () => { expect(rejectAllPendingCommandResults("connection closed")).toBe(1); await operation; });
  expect(pushToast).toHaveBeenCalledExactlyOnceWith("connection closed", "error", 6000);
  const retry = await start();
  await act(async () => { answer(commands[1], { allowed: false, checks: [] }, "not ready", "warning"); await retry.operation; });
  expect(commands).toHaveLength(2);
});

it("keeps action ownership per conversation instead of serializing independent tasks", async () => {
  const a = await start("owner-a");
  const b = await start("owner-b");
  expect(commands.map(command => "conversation_id" in command ? command.conversation_id : null)).toEqual(["owner-a", "owner-b"]);
  await act(async () => {
    answer(commands[0], { allowed: false, checks: [] }, "a running", "warning");
    answer(commands[1], { allowed: false, checks: [] }, "b running", "warning");
    await Promise.all([a.operation, b.operation]);
  });
});

it("W11UI-20: validates branch names across Git ref rules, conflicts, and default branch warnings", () => {
  expect(validateHandoffBranchName("", { isEn: false })).toMatchObject({ valid: false, level: "error" });
  expect(validateHandoffBranchName("feat/bad/", { isEn: false })).toMatchObject({ valid: false, level: "error" });
  expect(validateHandoffBranchName("feat..bad", { isEn: false })).toMatchObject({ valid: false, level: "error" });
  expect(validateHandoffBranchName("feat.lock", { isEn: false })).toMatchObject({ valid: false, level: "error" });
  expect(validateHandoffBranchName("bad space", { isEn: false })).toMatchObject({ valid: false, level: "error" });
  expect(validateHandoffBranchName("release", { checkedOutBranches: ["release"], isEn: false })).toMatchObject({ valid: false, level: "error" });
  expect(validateHandoffBranchName("existing", { existingBranches: ["existing"], isEn: false })).toMatchObject({ valid: false, level: "error" });
  expect(validateHandoffBranchName("main", { defaultBranches: ["main", "master"], isEn: false })).toMatchObject({ valid: true, level: "warning" });
  expect(validateHandoffBranchName("codex/handoff-feature", { existingBranches: ["main"], isEn: false })).toMatchObject({ valid: true, level: "ok" });
});

it("W11UI-20: collects client-side preflight guards for streaming, uploading attachments, and queued messages", () => {
  const guards = collectClientHandoffGuards("conv-1", {
    conversationId: "conv-1",
    isStreaming: true,
    messages: [{ role: "user", queueState: "queued" }],
    attachments: [{ status: "uploading" }],
  });
  expect(guards.map((g) => g.code)).toEqual([
    "client.queued_messages",
    "client.uploading_attachments",
    "client.streaming",
  ]);
  expect(guards.find((g) => g.code === "client.streaming")?.severity).toBe("warning");
  expect(guards.find((g) => g.code === "client.streaming")?.message).toBe("此聊天正在运行，移交将中断当前回复");
  expect(guards.find((g) => g.code === "client.uploading_attachments")?.message).toBe("请等待粘贴的文本附件处理完成，再移交当前聊天");
  expect(guards.find((g) => g.code === "client.queued_messages")?.message).toBe("移交当前聊天前，请先发送或移除队列中的消息");
  expect(guards.find((g) => g.code === "client.uploading_attachments")?.severity).toBe("blocking");
  expect(guards.find((g) => g.code === "client.queued_messages")?.severity).toBe("blocking");
  expect(collectClientHandoffGuards("conv-1", {
    conversationId: "conv-1", messages: [{ role: "user", queueState: "cancelled" }],
  })).toEqual([]);
});

it("updates handoff availability when the captured thread starts or finishes streaming and uploading", async () => {
  const before = useAppStore.getState();
  useAppStore.setState({ conversationId: "owner-live", isStreaming: false, attachments: [], messages: [] });
  try {
    const { operation } = await start("owner-live", "worktree");
    await openConfirmation();
    const moveBtn = screen.getByRole("button", { name: "移动任务" }) as HTMLButtonElement;
    expect(moveBtn.disabled).toBe(false);

    const uploading = [{ id: "upload", name: "pending.txt", type: "text/plain", size: 1, status: "uploading" as const }];
    act(() => useAppStore.setState({ isStreaming: true, attachments: uploading }));
    await waitFor(() => expect(moveBtn.disabled).toBe(true));
    expect(screen.getByText("此聊天正在运行，移交将中断当前回复")).toBeTruthy();
    expect(screen.getByText("请等待粘贴的文本附件处理完成，再移交当前聊天")).toBeTruthy();

    act(() => useAppStore.setState({ isStreaming: false }));
    await waitFor(() => expect(screen.queryByText("此聊天正在运行，移交将中断当前回复")).toBeNull());
    expect(moveBtn.disabled).toBe(true);
    act(() => useAppStore.setState({ attachments: [] }));
    await waitFor(() => expect(moveBtn.disabled).toBe(false));

    const queued = { id: "queued", role: "user" as const, content: "Pending input", timestamp: 1, artifacts: [], queueState: "queued" as const };
    const cancelled = { ...queued, id: "cancelled", queueState: "cancelled" as const };
    act(() => useAppStore.setState({ messages: [queued, cancelled] }));
    await waitFor(() => expect(moveBtn.disabled).toBe(true));
    expect(screen.getByText("移交当前聊天前，请先发送或移除队列中的消息")).toBeTruthy();
    act(() => useAppStore.setState({ messages: [cancelled] }));
    await waitFor(() => expect(moveBtn.disabled).toBe(false));

    fireEvent.click(screen.getByRole("button", { name: "本地检出分支，当前：main" }));
    fireEvent.click(screen.getByRole("option", { name: "release" }));
    fireEvent.click(moveBtn);
    await waitFor(() => expect(commands).toHaveLength(2));
    expect(commands[1]).toMatchObject({ type: "conversation.worktree.handoff.preflight", local_branch: "release" });
    act(() => useAppStore.setState({ attachments: uploading }));
    await act(async () => answer(commands[1], { ...preflight, fingerprint: "release-head", local_checkout_branch: "release" }));
    expect(commands).toHaveLength(2);
    expect(moveBtn.disabled).toBe(true);
    act(() => useAppStore.setState({ attachments: [] }));
    await waitFor(() => expect(moveBtn.disabled).toBe(false));
    fireEvent.click(moveBtn);
    await waitFor(() => expect(commands).toHaveLength(3));
    expect(commands[2]).toMatchObject({ type: "conversation.worktree.handoff.execute", conversation_id: "owner-live", fingerprint: "release-head" });
    await act(async () => { answer(commands[2], { completed: true }, "moved"); await operation; });
  } finally {
    useAppStore.setState({ conversationId: before.conversationId, isStreaming: before.isStreaming, attachments: before.attachments, messages: before.messages });
  }
});

it("W11UI-20: renders multi-step execution timeline and supports continuing handoff in background", async () => {
  const { operation } = await start("owner-bg", "worktree");
  await openConfirmation();
  expect(screen.getByTestId("thread-handoff-modal")).toBeTruthy();

  // Current-host worktree handoff does not expose a cross-host target with no execute consumer.
  expect(screen.queryByRole("radio", { name: /远程 SSH 主机/ })).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "移动任务" }));
  await waitFor(() => expect(commands).toHaveLength(2));
  expect(screen.getByTestId("handoff-step-timeline")).toBeTruthy();

  // Continue in background closes modal while execute completes asynchronously
  fireEvent.click(screen.getByTestId("handoff-background-close"));
  await waitFor(() => expect(screen.queryByTestId("thread-handoff-modal")).toBeNull());
  expect(getBackgroundHandoffTasks()["owner-bg"]?.status).toBe("running");

  await act(async () => {
    answer(commands[1], { completed: true }, "后台移交已完成");
    await operation;
  });
  expect(pushToast).toHaveBeenCalledWith("已将聊天移至工作树", "success", 5000);
  clearBackgroundHandoffTask("owner-bg");
});

it("W10FW8-03 + W10FW8-04: blocks reuse-worktree even when managed list is empty and keeps new-worktree branch read-only unless backend supports custom branch", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ worktrees: [] })));
  try {
    const { operation } = await start("owner-guard", "worktree");
    await act(async () => answer(commands[0], {
      allowed: true,
      checks: [],
      fingerprint: "fp-new",
      dirty_action: "block",
      reuse_branch: false,
      destination: { branch: "codex/auto-generated" },
    }));
    expect(await screen.findByTestId("thread-handoff-modal")).toBeTruthy();

    // W10FW8-04: default new-worktree shows read-only backend-assigned branch, never a deceptive editable input
    expect(screen.getByTestId("handoff-readonly-branch").textContent).toBe("codex/auto-generated");
    expect(screen.queryByRole("textbox")).toBeNull();

    // W10FW8-03: switching to reuse-worktree disables Move button even when managed worktrees list is empty
    fireEvent.click(screen.getByRole("radio", { name: /复用已有 Worktree/ }));
    const moveBtn = screen.getByRole("button", { name: "移动任务" }) as HTMLButtonElement;
    expect(moveBtn.disabled).toBe(true);
    fireEvent.click(moveBtn);
    expect(commands).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    await act(async () => { await operation; });

    // W10FW8-04: when backend explicitly advertises supports_custom_branch, custom branch input edits and forwards branch_name
    const customRun = await start("owner-custom", "worktree");
    await act(async () => answer(commands[1], {
      allowed: true,
      checks: [],
      fingerprint: "fp-custom",
      dirty_action: "block",
      reuse_branch: false,
      supports_custom_branch: true,
      destination: { branch: "codex/default-branch" },
    }));
    const branchInput = await screen.findByLabelText("目标分支名");
    fireEvent.change(branchInput, { target: { value: "codex/my-branch" } });
    fireEvent.click(screen.getByRole("button", { name: "移动任务" }));
    await waitFor(() => expect(commands).toHaveLength(3));
    expect(commands[2]).toMatchObject({
      type: "conversation.worktree.handoff.execute",
      fingerprint: "fp-custom",
      branch_name: "codex/my-branch",
    });
    await act(async () => {
      answer(commands[2], { completed: true }, "done");
      await customRun.operation;
    });
  } finally {
    vi.unstubAllGlobals();
  }
});

it("W11UI-20: enables reuse-worktree when backend advertises supports_reuse_worktree, refreshes preflight fingerprint with existing_worktree_path, and executes", async () => {
  const listManaged = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => Response.json({
    worktrees: [
      { path: "/repo/.worktrees/wt-a", branch: "codex/wt-a", repo_root: "/repo" },
      { path: "/repo/.worktrees/wt-b", branch: "codex/wt-b", repo_root: "/repo" },
    ],
  }));
  vi.stubGlobal("fetch", listManaged);
  try {
    const { operation } = await start("owner-reuse", "worktree");
    await act(async () => answer(commands[0], {
      allowed: true,
      checks: [],
      fingerprint: "fp-initial-new",
      dirty_action: "block",
      reuse_branch: false,
      supports_custom_branch: true,
      supports_reuse_worktree: true,
      reuse_existing_worktree: false,
      destination: { path: "/repo/.worktrees/owner-reuse", branch: "codex/owner-reuse" },
    }));
    expect(await screen.findByTestId("thread-handoff-modal")).toBeTruthy();

    fireEvent.click(screen.getByRole("radio", { name: /复用已有 Worktree/ }));
    const wtB = await screen.findByRole("option", { name: /codex\/wt-b/ });
    fireEvent.click(wtB);
    fireEvent.click(screen.getByRole("option", { name: /codex\/wt-a/ }));
    fireEvent.click(screen.getByRole("option", { name: /codex\/wt-b/ }));
    fireEvent.click(screen.getByRole("radio", { name: /新建 Worktree/ }));
    fireEvent.click(screen.getByRole("radio", { name: /复用已有 Worktree/ }));
    const managedRequests = () => listManaged.mock.calls.filter(([input]) => String(input).includes("/api/settings/worktrees/managed"));
    await waitFor(() => expect(managedRequests()).toHaveLength(1));
    expect(managedRequests()[0][1]?.signal).toBeInstanceOf(AbortSignal);
    expect(screen.getByTestId("handoff-reuse-ready-hint")).toBeTruthy();

    const moveBtn = screen.getByRole("button", { name: "移动任务" }) as HTMLButtonElement;
    expect(moveBtn.disabled).toBe(false);
    fireEvent.click(moveBtn);

    // 1. Must refresh preflight with existing_worktree_path before execute so fingerprint matches backend
    await waitFor(() => expect(commands).toHaveLength(2));
    expect(commands[1]).toMatchObject({
      type: "conversation.worktree.handoff.preflight",
      conversation_id: "owner-reuse",
      target: "worktree",
      existing_worktree_path: "/repo/.worktrees/wt-b",
    });

    await act(async () => answer(commands[1], {
      allowed: true,
      checks: [],
      fingerprint: "fp-reuse-wt-b",
      dirty_action: "block",
      reuse_branch: false,
      supports_custom_branch: true,
      supports_reuse_worktree: true,
      reuse_existing_worktree: true,
      destination: { path: "/repo/.worktrees/wt-b", branch: "codex/wt-b" },
    }));

    // 2. Execute forwards matching refreshed fingerprint and existing_worktree_path
    await waitFor(() => expect(commands).toHaveLength(3));
    expect(commands[2]).toMatchObject({
      type: "conversation.worktree.handoff.execute",
      conversation_id: "owner-reuse",
      target: "worktree",
      fingerprint: "fp-reuse-wt-b",
      existing_worktree_path: "/repo/.worktrees/wt-b",
    });

    await act(async () => {
      answer(commands[2], { completed: true }, "Reused managed worktree.");
      await operation;
    });
    expect(pushToast).toHaveBeenCalledWith("已将聊天移至工作树", "success", 5000);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("W7FE5-08: aborts compound dirty + non-dirty handoff blockers without stash confirmation, and stacks image preview zoom handlers LIFO", async () => {
  const { registerImagePreviewZoomHandler, dispatchImagePreviewZoomCommand } = await import("../lib/image-preview-zoom");
  const outer = vi.fn();
  const inner = vi.fn();
  const releaseOuter = registerImagePreviewZoomHandler(outer);
  const releaseInner = registerImagePreviewZoomHandler(inner);
  dispatchImagePreviewZoomCommand({ type: "step-zoom", delta: 1 });
  expect(inner).toHaveBeenCalledWith({ type: "step-zoom", delta: 1 });
  expect(outer).not.toHaveBeenCalled();
  releaseInner();
  dispatchImagePreviewZoomCommand({ type: "step-zoom", delta: -1 });
  expect(outer).toHaveBeenCalledWith({ type: "step-zoom", delta: -1 });
  releaseOuter();
  outer.mockClear();
  inner.mockClear();
  dispatchImagePreviewZoomCommand({ type: "reset-zoom" });
  expect(outer).not.toHaveBeenCalled();
  expect(inner).not.toHaveBeenCalled();

  const { operation } = await start("owner-compound", "worktree");
  await act(async () => {
    answer(commands[0], {
      allowed: false,
      fingerprint: "fp-compound",
      checks: [
        { code: "source.dirty", severity: "blocking", message: "Uncommitted changes" },
        { code: "target.missing", severity: "blocking", message: "Target branch missing" },
      ],
    });
    await operation;
  });
  expect(screen.queryByTestId("thread-handoff-modal")).toBeNull();
  expect(pushToast).toHaveBeenCalledWith(expect.stringContaining("Target branch missing"), "warning", 6000);
});

it("confirms a running turn with the Codex running warning, interrupts it, refreshes preflight, then executes", async () => {
  const { operation } = await start("owner-run", "worktree");
  await act(async () => answer(commands[0], {
    allowed: false,
    checks: [{ code: "turn.running", severity: "blocking", message: "Wait for the running turn to finish before moving this task." }],
    fingerprint: "fp-run",
    dirty_action: "block",
    reuse_branch: false,
    destination: { branch: "codex/run" },
  }, "blocked", "warning"));
  const dialog = await screen.findByTestId("thread-handoff-modal");
  expect(within(dialog).getByText("此聊天正在运行，移交将中断当前回复")).toBeTruthy();
  const moveBtn = within(dialog).getByRole("button", { name: "移动任务" }) as HTMLButtonElement;
  expect(moveBtn.disabled).toBe(false);
  fireEvent.click(moveBtn);
  await waitFor(() => expect(commands).toHaveLength(2));
  expect(commands[1]).toMatchObject({ type: "interrupt", conversation_id: "owner-run" });
  await act(async () => answer(commands[1], {}, "", "success"));
  await waitFor(() => expect(commands).toHaveLength(3));
  expect(commands[2]).toMatchObject({ type: "conversation.worktree.handoff.preflight", conversation_id: "owner-run", target: "worktree" });
  await act(async () => answer(commands[2], {
    allowed: true,
    checks: [],
    fingerprint: "fp-after",
    dirty_action: "block",
    reuse_branch: false,
    destination: { branch: "codex/run" },
  }));
  await waitFor(() => expect(commands).toHaveLength(4));
  expect(commands[3]).toMatchObject({ type: "conversation.worktree.handoff.execute", conversation_id: "owner-run", fingerprint: "fp-after" });
  await act(async () => { answer(commands[3], { completed: true }, "moved"); await operation; });
  expect(pushToast).toHaveBeenCalledWith("已将聊天移至工作树", "success", 5000);
});

it("warns for a streaming store without blocking, then sends a turn-fenced interrupt on confirm", async () => {
  const before = useAppStore.getState();
  useAppStore.setState({
    conversationId: "owner-stream",
    isStreaming: true,
    attachments: [],
    messages: [{ id: "assistant-1", role: "assistant", content: "", isStreaming: true, turnId: "turn-1", timestamp: 1, artifacts: [] }],
  });
  try {
    const { operation } = await start("owner-stream", "worktree");
    await openConfirmation();
    expect(screen.getByText("此聊天正在运行，移交将中断当前回复")).toBeTruthy();
    const moveBtn = screen.getByRole("button", { name: "移动任务" }) as HTMLButtonElement;
    expect(moveBtn.disabled).toBe(false);
    fireEvent.click(moveBtn);
    await waitFor(() => expect(commands).toHaveLength(2));
    expect(commands[1]).toMatchObject({
      type: "interrupt",
      conversation_id: "owner-stream",
      turn_id: "turn-1",
      message_id: "assistant-1",
    });
    await act(async () => answer(commands[1], {}, "", "success"));
    await waitFor(() => expect(commands).toHaveLength(3));
    expect(commands[2]).toMatchObject({ type: "conversation.worktree.handoff.preflight", conversation_id: "owner-stream" });
    await act(async () => answer(commands[2], { ...preflight, fingerprint: "fp-stream" }));
    await waitFor(() => expect(commands).toHaveLength(4));
    expect(commands[3]).toMatchObject({ type: "conversation.worktree.handoff.execute", fingerprint: "fp-stream" });
    await act(async () => { answer(commands[3], { completed: true }, "moved"); await operation; });
  } finally {
    useAppStore.setState({
      conversationId: before.conversationId,
      isStreaming: before.isStreaming,
      messages: before.messages,
      attachments: before.attachments,
    });
  }
});
