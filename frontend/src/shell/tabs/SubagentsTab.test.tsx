/* @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LanguageProvider } from "../../i18n";
import { useAppStore } from "../../stores";
import type { ChatMessage, SubagentState } from "../../stores/types";
import { SubagentsTab } from "./SubagentsTab";
import { CollaborationCell } from "../../chat/cells/CollaborationCell";
import { ChatTurn } from "../../chat/components/ChatTurn";
import { hydrateMessages } from "../../chat/transcript-hydration";
import { projectMessagesToTurns } from "../../chat/chat-surface-state";
import type { CollaborationCellState } from "../../chat/cells/cell-types";
import * as agentViews from "../../lib/agent-view-model";
import * as markdown from "../../lib/markdown";

const { sendClientCommandMock, sendClientCommandAwaitResultMock } = vi.hoisted(() => ({
  sendClientCommandMock: vi.fn(() => true),
  sendClientCommandAwaitResultMock: vi.fn(async (command: unknown) => {
    sendClientCommandMock(command);
    return { type: "command.result", command: (command as { type?: string }).type || "", level: "success", message: "", data: {} };
  }),
}));

vi.hoisted(() => {
  Object.defineProperty(globalThis, "matchMedia", {
    configurable: true,
    writable: true,
    value: () => ({
      matches: false,
      media: "",
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }),
  });
});

vi.mock("../../protocol/ws-outbox", () => ({
  sendClientCommand: sendClientCommandMock,
  sendClientCommandAwaitResult: sendClientCommandAwaitResultMock,
  commandResultSucceeded: (result: { level?: string }) => result.level !== "error",
}));

describe("SubagentsTab", () => {
  it.each([false, true])("opens a historical completion for its own transcript without changing the active parent, readonly=%s", async (readonly) => {
    const owner = "historical-parent";
    const parentAgents: SubagentState[] = [{ id: "live-parent-child", role: "reviewer", status: "done", displayName: "Parent child" }];
    useAppStore.setState({ conversationId: "active-parent", workingDirectory: "/workspace/parent", subagents: parentAgents,
      conversationAgentStates: {}, focusedSubagentId: null, focusedSubagentRequest: null,
      conversations: [{ id: owner, title: "Historical parent", archived: readonly, workspaceRoot: "/workspace/archive" }],
      reducedMotion: true });
    let resolve!: (result: unknown) => void;
    sendClientCommandAwaitResultMock.mockImplementationOnce(command => {
      sendClientCommandMock(command);
      return new Promise(done => { resolve = done; });
    });
    const messages = hydrateMessages([{ id: `saved-completion-${readonly}`, role: "assistant", content: "Completed", timestamp: 2,
      completed_at: 4, terminal_status: "completed", blocks: [
        { type: "progress", id: "saved-child-completion", phase: "subagent", stage: "status", status: "completed",
          message: "Archived child completed",
          subagent_id: "archive-child", subagent_name: "Archived child", subagent_identity: "/root/archive_child", subagent_status: "done", timestamp: 3, visibility: "timeline" },
        ...[2, 3, 4].map(index => ({ type: "progress", id: `saved-child-completion-${index}`, phase: "subagent", stage: "status", status: "completed",
          message: `Archived child ${index} completed`, subagent_id: `archive-child-${index}`, subagent_name: `Archived child ${index}`,
          subagent_status: "done", timestamp: 3, visibility: "timeline" })),
        { type: "text", item_id: "saved-final", content: "Completed", source: "model_final", status: "completed" },
      ] }]);
    render(<><ChatTurn turn={projectMessagesToTurns(messages, false)[0]} conversationId={owner} workspaceRoot="/workspace/archive" readOnly={readonly} /><SubagentsTab /></>);
    const expandProcess = screen.queryByRole("button", { name: "展开处理步骤" });
    if (expandProcess) fireEvent.click(expandProcess);
    expect(screen.getByTestId("subagent-activity-inline-group").textContent).toContain("其他 2 个");
    expect(screen.queryByRole("button", { name: "其他 2 个" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "打开子智能体：Archived child" }));
    expect(screen.getByRole("region", { name: "子智能体任务详情：Archived child" })).toBeTruthy();
    await waitFor(() => expect(sendClientCommandAwaitResultMock).toHaveBeenCalledWith({ type: "subagent.transcript",
      subagent_id: "archive-child", conversation_id: owner, workspace_root: "/workspace/archive" }, "subagent.transcript", { silent: true }));
    expect(useAppStore.getState().subagents).toBe(parentAgents);
    expect(useAppStore.getState().conversationAgentStates[owner].subagents[0].id).toBe("archive-child");
    expect(useAppStore.getState().focusedSubagentRequest).toMatchObject({ id: "archive-child", conversationId: owner, workspaceRoot: "/workspace/archive" });
    await act(async () => resolve({ type: "command.result", command: "subagent.transcript", level: "success", message: "",
      data: { seq: 2, model: "saved-child-model", agent_path: "/root/archive_child", mailbox_epoch: 1,
        messages: [{ id: "saved-child-answer", role: "assistant", content: "Actual archived child result", timestamp: 5, terminal_status: "completed" }] } }));
    expect(await screen.findByText("Actual archived child result")).toBeTruthy();
    expect(useAppStore.getState().subagents).toBe(parentAgents);
    expect(useAppStore.getState().conversationAgentStates[owner].subagents[0].model).toBe("saved-child-model");
    act(() => useAppStore.getState().updateSubagent("archive-child", { status: "running", background: true, agentPath: "/root/archive_child", mailboxEpoch: 2 }, owner));
    expect(useAppStore.getState().conversationAgentStates[owner].subagents[0].status).toBe("running");
    expect(screen.queryByRole("button", { name: /停止|Stop/ })).toBeNull();
    expect(screen.queryByRole("textbox", { name: "向后台代理 Archived child 发送追问" })).toBeNull();
    expect(sendClientCommandMock.mock.calls.every(([command]) => (command as { type: string }).type === "subagent.transcript")).toBe(true);
    act(() => {
      useAppStore.getState().addSubagent({ id: "archive-schema", taskId: "archive-schema-task", role: "explore", status: "done", objective: "Archived schema" }, owner);
      useAppStore.getState().updateSubagent("archive-child", { status: "blocked", blockedBy: ["archive-schema-task"] }, owner);
    });
    fireEvent.click(screen.getByRole("button", { name: "Archived schema" }));
    await waitFor(() => expect(sendClientCommandAwaitResultMock).toHaveBeenCalledWith({ type: "subagent.transcript",
      subagent_id: "archive-schema", conversation_id: owner, workspace_root: "/workspace/archive" }, "subagent.transcript", { silent: true }));
    expect(useAppStore.getState().focusedSubagentRequest).toMatchObject({ id: "archive-schema", conversationId: owner, workspaceRoot: "/workspace/archive", readOnly: true });
    expect(useAppStore.getState().subagents).toBe(parentAgents);
  });

  it.each([false, true])("ignores a delayed historical transcript receipt after selecting another owner and returning, batched=%s", async (batched) => {
    const owner = { conversationId: "historical-parent", workspaceRoot: "/workspace/archive", readOnly: true };
    useAppStore.setState({ conversationId: "active-parent", workingDirectory: "/workspace/parent", subagents: [], conversationAgentStates: {} });
    const receipts: Array<(result: unknown) => void> = [];
    sendClientCommandAwaitResultMock.mockImplementation(command => {
      sendClientCommandMock(command);
      return new Promise(done => { receipts.push(done); });
    });
    useAppStore.getState().setFocusedSubagentId("archive-child", "Archived child", owner);
    render(<SubagentsTab />);
    await waitFor(() => expect(receipts).toHaveLength(1));
    act(() => {
      useAppStore.getState().setFocusedSubagentId("other-child", "Other child", { ...owner, conversationId: "other-parent" });
      if (batched) useAppStore.getState().setFocusedSubagentId("archive-child", "Archived child", owner);
    });
    await waitFor(() => expect(receipts).toHaveLength(2));
    if (!batched) {
      act(() => useAppStore.getState().setFocusedSubagentId("archive-child", "Archived child", owner));
      await waitFor(() => expect(receipts).toHaveLength(3));
    }
    await act(async () => receipts[0]({ type: "command.result", command: "subagent.transcript", level: "success", message: "",
      data: { seq: 99, messages: [{ id: "old-answer", role: "assistant", content: "Retired historical result", timestamp: 1, terminal_status: "completed" }] } }));
    expect(screen.queryByText("Retired historical result")).toBeNull();
    await act(async () => receipts.at(-1)!({ type: "command.result", command: "subagent.transcript", level: "success", message: "",
      data: { seq: 1, messages: [{ id: "current-answer", role: "assistant", content: "Current historical result", timestamp: 2, terminal_status: "completed" }] } }));
    expect(await screen.findByText("Current historical result")).toBeTruthy();
    expect(useAppStore.getState().conversationId).toBe("active-parent");
  });

  it("opens a persisted completion after the live list reset and loads its real child transcript", async () => {
    useAppStore.setState({ currentModel: "parent-only-model", subagents: [], messages: [
      { id: "past-user", role: "user", content: "核对工作区", timestamp: 1, artifacts: [] },
      { id: "past-answer", turnId: "past-turn", role: "assistant", content: "完成", timestamp: 2, artifacts: [],
        completedAt: 4, terminalStatus: "completed", blocks: [
          { type: "progress", id: "persisted-completion", stage: "status", phase: "subagent", status: "completed",
            message: "Historical review已完成", subagentId: "historical-child", subagentName: "Historical review",
            subagentIdentity: "/root/historical_review", subagentStatus: "done", timestamp: 3, visibility: "timeline" },
          { type: "text", id: "past-final", content: "完成", source: "model_final", status: "completed" },
        ] },
    ] });
    sendClientCommandAwaitResultMock.mockImplementation(async (command: unknown) => {
      sendClientCommandMock(command);
      return { type: "command.result", command: "subagent.transcript", level: "success", message: "",
        data: { model: "gpt-6.1-sol", provider: "child-provider", reasoning_effort: "high", agent_path: "/root/historical_review", seq: 2,
          messages: [{ id: "actual-child-answer", role: "assistant", content: "来自持久化子任务的实际结果", timestamp: 3, terminal_status: "completed" }] } };
    });
    const state = useAppStore.getState();
    const completion = projectMessagesToTurns(state.messages, false, state.workingDirectory).flatMap((turn) => turn.committedCells)
      .find((cell) => cell.kind === "collaboration" && cell.action === "completed") as CollaborationCellState;
    expect(completion.entries[0]).toMatchObject({ agentId: "historical-child", agentLabel: "Historical review",
      agentIdentity: "/root/historical_review", agentStatus: "done" });
    render(<><CollaborationCell cell={completion} conversationId="conversation-1" /><SubagentsTab /></>);
    fireEvent.click(screen.getByRole("button", { name: "打开子智能体：Historical review" }));
    await waitFor(() => expect(screen.getByText("来自持久化子任务的实际结果")).toBeTruthy());
    expect(sendClientCommandAwaitResultMock).toHaveBeenCalledWith(expect.objectContaining({ type: "subagent.transcript",
      subagent_id: "historical-child", conversation_id: "conversation-1", workspace_root: "C:\\workspace" }), "subagent.transcript", { silent: true });
    expect(screen.getByRole("region", { name: "子智能体任务详情：Historical review" })).toBeTruthy();
    expect(screen.getByText("GPT-6.1 Sol · 高")).toBeTruthy();
    expect(screen.queryByText("parent-only-model")).toBeNull();
    expect(useAppStore.getState().subagents[0]).toMatchObject({ id: "historical-child", status: "done",
      displayName: "Historical review", agentPath: "/root/historical_review", model: "gpt-6.1-sol", provider: "child-provider" });
    expect(useAppStore.getState().subagents[0].teammateName).toBeUndefined();
    expect(useAppStore.getState().subagents[0].objective).toBeUndefined();
    expect(useAppStore.getState().subagents[0].durationMs).toBeUndefined();
    expect(useAppStore.getState().subagents[0].lastEventAt).toBeUndefined();
  });

  it("formats the real child model label while retaining its exact metadata in the title", async () => {
    useAppStore.setState({ focusedSubagentId: "real-model", subagents: [{ id: "real-model", role: "reviewer", status: "done",
      objective: "核对真实模型", model: "gpt-6.1-sol", provider: "custom", reasoningEffort: "off" }],
    });
    render(<SubagentsTab />);
    await waitFor(() => expect(sendClientCommandAwaitResultMock).toHaveBeenCalled());
    expect(screen.getByText("GPT-6.1 Sol · off")).toBeTruthy();
    expect(screen.getByTitle("custom · gpt-6.1-sol · off")).toBeTruthy();
    expect(useAppStore.getState().subagents[0]).toMatchObject({ model: "gpt-6.1-sol", provider: "custom", reasoningEffort: "off" });
  });

  it("localizes a known child reasoning effort without changing the original metadata", async () => {
    useAppStore.setState({ focusedSubagentId: "known-effort", subagents: [{ id: "known-effort", role: "reviewer", status: "done",
      objective: "核对强度标签", model: "gpt-6.1-sol", provider: "custom", reasoningEffort: "xhigh" }] });
    render(<SubagentsTab />);
    await waitFor(() => expect(sendClientCommandAwaitResultMock).toHaveBeenCalled());
    expect(screen.getByText("GPT-6.1 Sol · 极高")).toBeTruthy();
    expect(screen.getByTitle("custom · gpt-6.1-sol · xhigh")).toBeTruthy();
    expect(useAppStore.getState().subagents[0].reasoningEffort).toBe("xhigh");
  });

  it.each([
    { effort: "max", expected: "GPT-6.1 Sol · Max" },
    { effort: "low", expected: "GPT-6.1 Sol · 轻度" },
    { effort: "none", expected: "GPT-6.1 Sol · 无" },
  ])("formats Codex $effort reasoning label alongside full GPT model name", async ({ effort, expected }) => {
    useAppStore.setState({ focusedSubagentId: `effort-${effort}`, subagents: [{ id: `effort-${effort}`, role: "reviewer", status: "done",
      objective: "核对推理强度", model: "gpt-6.1-sol", provider: "openai", reasoningEffort: effort }] });
    render(<SubagentsTab />);
    await waitFor(() => expect(sendClientCommandAwaitResultMock).toHaveBeenCalled());
    expect(screen.getByText(expected)).toBeTruthy();
  });
  it("does not borrow the parent picker model for an unknown child", async () => {
    useAppStore.setState({ focusedSubagentId: "unknown-model", currentModel: "parent-only-model",
      subagents: [{ id: "unknown-model", role: "reviewer", status: "done", objective: "核对历史结果" }],
    });
    const { container } = render(<SubagentsTab />);
    await waitFor(() => expect(sendClientCommandAwaitResultMock).toHaveBeenCalled());
    expect(container.querySelector(".subagents-detail-model")).toBeNull();
    expect(screen.queryByText("parent-only-model")).toBeNull();
  });

  it("does not apply model metadata or transcript from an older child incarnation", async () => {
    let resolve!: (value: unknown) => void;
    sendClientCommandAwaitResultMock.mockReturnValueOnce(new Promise((done) => { resolve = done; }) as never);
    useAppStore.setState({ focusedSubagentId: "resumed-child", subagents: [{ id: "resumed-child", role: "reviewer", status: "running",
      objective: "继续核对", agentPath: "/root/review", mailboxEpoch: 2, model: "current-child-model" }],
    });
    render(<SubagentsTab />);
    await act(async () => resolve({ type: "command.result", command: "subagent.transcript", level: "success", message: "",
      data: { agent_path: "/root/review", mailbox_epoch: 1, model: "stale-child-model", provider: "old", reasoning_effort: "high", seq: 100,
        messages: [{ id: "old-final", role: "assistant", content: "旧代结果", timestamp: 1 }] },
    }));
    expect(screen.getByText("current-child-model")).toBeTruthy();
    expect(screen.queryByText("stale-child-model · high")).toBeNull();
    expect(screen.queryByText("旧代结果")).toBeNull();
  });
  it("renders a rotating mark for running subagents", () => {
    useAppStore.setState({
      focusedSubagentId: null,
      subagents: [{
        id: "subagent-running-stable",
        role: "explore",
        status: "running",
        objective: "查询北京当前天气",
      }],
    });

    const { container } = render(<SubagentsTab />);

    expect(screen.getByText("运行中")).toBeTruthy();
    expect(container.querySelector('.subagents-glyph[data-status="running"]')).toBeTruthy();
  });

  beforeEach(() => {
    vi.resetAllMocks();
    sendClientCommandMock.mockReturnValue(true);
    sendClientCommandAwaitResultMock.mockImplementation(async (command: unknown) => {
      sendClientCommandMock(command);
      return { type: "command.result", command: (command as { type?: string }).type || "", level: "success", message: "", data: {} };
    });
    useAppStore.setState({
      focusedSubagentId: null,
      focusedSubagentRequest: null,
      conversationAgentStates: {},
      conversations: [],
      reducedMotion: false,
      conversationId: "conversation-1",
      workingDirectory: "C:\\workspace",
      isConnected: true,
      pendingAskUser: null,
      askUserQueue: [],
      promptDrafts: {},
      messages: [],
      messageRevealTarget: null,
      subagents: [
        {
          id: "subagent-1",
          role: "verification",
          status: "running",
          objective: "验证测试结果",
          currentActivity: "正在检查测试结果",
        },
        {
          id: "subagent-2",
          role: "explore",
          status: "done",
          objective: "定位界面问题",
          summary: "已找到主要问题",
          resultContent: "## 结论\n\n侧栏应只展示任务、状态和结果。",
        },
      ],
    });
  });

  afterEach(() => {
    cleanup();
  });

  it("navigates from a child to its actual parent and blocking dependency", async () => {
    useAppStore.setState({ focusedSubagentId: "child", subagents: [
      { id: "parent", role: "reviewer", status: "running", objective: "审阅页面" },
      { id: "schema", taskId: "schema-task", role: "explore", status: "done", objective: "检查数据" },
      { id: "child", parentRunId: "parent", blockedBy: ["schema-task"], role: "explore", status: "blocked", objective: "修正布局" },
    ] });
    render(<SubagentsTab />);
    expect(screen.getByText("正在等待")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "检查数据" }));
    expect(useAppStore.getState().focusedSubagentId).toBe("schema");
    await waitFor(() => expect(sendClientCommandAwaitResultMock).toHaveBeenCalledWith(expect.objectContaining({ type: "subagent.transcript", subagent_id: "schema" }), "subagent.transcript", { silent: true }));
  });

  it.each(["running", "done"] as const)("keeps %s child details free of a composer and manual toolbar while exposing stop only when active", async (status) => {
    useAppStore.setState({ focusedSubagentId: "readonly-worker", subagents: [
      { id: "readonly-worker", role: "explore", status, objective: "检查界面", readOnly: true, writeScope: ["src/ui"] },
    ] });
    const { container } = render(<SubagentsTab />);
    await waitFor(() => expect(sendClientCommandAwaitResultMock).toHaveBeenCalledWith(expect.objectContaining({
      type: "subagent.transcript", subagent_id: "readonly-worker",
    }), "subagent.transcript", { silent: true }));
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByRole("button", { name: "补充指令" })).toBeNull();
    expect(screen.queryByRole("button", { name: "刷新子智能体工作详情" })).toBeNull();
    if (status === "running") {
      expect(screen.getByRole("button", { name: "停止子智能体" })).toBeTruthy();
    } else {
      expect(screen.queryByRole("button", { name: "停止子智能体" })).toBeNull();
    }
    expect(screen.queryByText("允许修改的范围")).toBeNull();
    expect(screen.queryByText("只读任务")).toBeNull();
    expect(container.querySelector(".subagents-scope")).toBeNull();
    expect(container.querySelector(".subagents-detail-header-actions")).toBeNull();
    expect(sendClientCommandMock).not.toHaveBeenCalledWith(expect.objectContaining({ type: "send_message" }));
    expect(sendClientCommandMock).not.toHaveBeenCalledWith(expect.objectContaining({ type: "subagent.cancel" }));
  });

  it("uses the actual plan request and clears the waiting label only after approval succeeds", async () => {
    useAppStore.setState({ focusedSubagentId: "planner", subagents: [
      { id: "planner", role: "explore", status: "blocked", objective: "实现布局", awaitingPlanApproval: true, activePlanRequestId: "plan-1" },
    ], pendingAskUser: { requestId: "plan-1", conversationId: "conversation-1", question: "审批计划", planReview: { subagentId: "planner", planContent: "先检查样式，再修改布局。" } } });
    render(<SubagentsTab />);
    expect(screen.getByRole("region", { name: "子智能体计划审批" })).toBeTruthy();
    expect(screen.queryByRole("textbox", { name: "给实现布局补充说明" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "批准子智能体的计划" }));
    await waitFor(() => expect(useAppStore.getState().pendingAskUser).toBeNull());
    expect(useAppStore.getState().subagents[0].awaitingPlanApproval).toBe(false);
    expect(sendClientCommandAwaitResultMock).toHaveBeenCalledWith(expect.objectContaining({ type: "subagent.plan_review", subagent_id: "planner", request_id: "plan-1", conversation_id: "conversation-1", approved: true }), "subagent.plan_review");
  });

  it("keeps an actual cleanup error visible and dispatches subagent.cancel when retrying stop", async () => {
    useAppStore.setState({ subagents: [{ id: "pending-cleanup", role: "explore", status: "done", objective: "保留结果",
      cleanupPending: true, cleanupReason: "runner is still alive", resultContent: "retained" }], focusedSubagentId: "pending-cleanup" });
    render(<SubagentsTab />);
    expect(screen.getByText("清理未完成")).toBeTruthy();
    expect(screen.getByText("runner is still alive")).toBeTruthy();
    await waitFor(() => expect(sendClientCommandAwaitResultMock).toHaveBeenCalled());
    const retryButton = screen.getByRole("button", { name: "重试停止" });
    fireEvent.click(retryButton);
    await waitFor(() => expect(sendClientCommandAwaitResultMock).toHaveBeenCalledWith({
      type: "subagent.cancel",
      subagent_id: "pending-cleanup",
      conversation_id: "conversation-1",
      workspace_root: "C:\\workspace",
    }, "subagent.cancel", { silent: true }));
  });

  it("stops a running subagent from the list row without opening details and prevents re-entry while stopping", async () => {
    let resolveCancel!: (value: unknown) => void;
    sendClientCommandAwaitResultMock.mockImplementation((command: unknown) => {
      sendClientCommandMock(command);
      if ((command as { type?: string }).type === "subagent.cancel") {
        return new Promise((resolve) => { resolveCancel = resolve; }) as never;
      }
      return Promise.resolve({ type: "command.result", command: (command as { type?: string }).type || "", level: "success", message: "", data: {} });
    });

    render(<SubagentsTab />);
    const stopButton = screen.getByRole("button", { name: "停止子智能体：验证测试结果" }) as HTMLButtonElement;
    expect(screen.queryByRole("button", { name: "停止子智能体：定位界面问题" })).toBeNull();

    fireEvent.click(stopButton);
    expect(useAppStore.getState().focusedSubagentId).toBeNull();
    expect(stopButton.disabled).toBe(true);
    expect(stopButton.getAttribute("aria-busy")).toBe("true");
    fireEvent.click(stopButton);

    const cancelCalls = sendClientCommandMock.mock.calls.filter(
      ([command]) => (command as { type?: string }).type === "subagent.cancel",
    );
    expect(cancelCalls).toHaveLength(1);
    expect(cancelCalls[0][0]).toEqual({
      type: "subagent.cancel",
      subagent_id: "subagent-1",
      conversation_id: "conversation-1",
      workspace_root: "C:\\workspace",
    });

    await act(async () => {
      resolveCancel({ type: "command.result", command: "subagent.cancel", level: "success", message: "", data: { cancelled: true } });
    });
    expect(stopButton.disabled).toBe(false);
  });

  it("shows stop failure feedback and allows retrying subagent.cancel from detail view", async () => {
    let attempts = 0;
    sendClientCommandAwaitResultMock.mockImplementation(async (command: unknown) => {
      sendClientCommandMock(command);
      if ((command as { type?: string }).type === "subagent.cancel") {
        attempts += 1;
        if (attempts === 1) {
          return { type: "command.result", command: "subagent.cancel", level: "error", message: "停止请求超时", data: {} };
        }
        return { type: "command.result", command: "subagent.cancel", level: "success", message: "", data: { cancelled: true } };
      }
      return { type: "command.result", command: (command as { type?: string }).type || "", level: "success", message: "", data: {} };
    });

    useAppStore.setState({ focusedSubagentId: "subagent-1" });
    render(<SubagentsTab />);
    await waitFor(() => expect(sendClientCommandAwaitResultMock).toHaveBeenCalledWith(expect.objectContaining({
      type: "subagent.transcript",
    }), "subagent.transcript", { silent: true }));

    fireEvent.click(screen.getByRole("button", { name: "停止子智能体" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("停止请求超时"));
    const retryButton = screen.getByRole("button", { name: "重试停止" });
    fireEvent.click(retryButton);
    await waitFor(() => expect(attempts).toBe(2));
    await waitFor(() => expect(screen.queryByText("停止请求超时")).toBeNull());
  });

  it("shows a calm empty state when there is no delegated work", () => {
    useAppStore.setState({ subagents: [] });

    render(<SubagentsTab />);

    expect(screen.getByText("已开启 · 0")).toBeTruthy();
    expect(screen.getByText("没有已开启的子智能体")).toBeTruthy();
    expect(screen.queryByText("完成 · 0")).toBeNull();
  });

  it("groups task rows by state while retaining published objectives", () => {
    render(<SubagentsTab />);

    expect(screen.getByRole("region", { name: "进行中，1 项" })).toBeTruthy();
    expect(screen.getByRole("region", { name: "已完成，1 项" })).toBeTruthy();
    const activeRow = screen.getByRole("button", { name: "打开子智能体任务：验证测试结果" });
    expect(within(activeRow).getAllByText("验证测试结果")).toHaveLength(2);
    expect(within(activeRow).queryByText("正在检查测试结果")).toBeNull();
    const doneRow = screen.getByRole("button", { name: "打开子智能体任务：定位界面问题" });
    expect(doneRow.getAttribute("data-preview")).toBe("true");
    expect(within(doneRow).getAllByText("定位界面问题")).toHaveLength(2);
    expect(screen.queryByRole("heading", { name: "结论" })).toBeNull();
    expect(screen.getByText("已开启 · 1")).toBeTruthy();
    expect(screen.getByText("完成 · 1")).toBeTruthy();
    expect(screen.queryByText("已找到主要问题")).toBeNull();
  });

  it("keeps the published objective when a running child completes", () => {
    useAppStore.setState({ subagents: [{ id: "published-objective", role: "explore", status: "running",
      teammateName: "Layout review", objective: "检查所有区域的真实布局", currentActivity: "读取页面样式" }] });
    render(<SubagentsTab />);

    const rowName = "打开子智能体任务：Layout review";
    expect(within(screen.getByRole("button", { name: rowName })).getByText("检查所有区域的真实布局")).toBeTruthy();
    act(() => useAppStore.setState({ subagents: [{ id: "published-objective", role: "explore", status: "done",
      teammateName: "Layout review", objective: "检查所有区域的真实布局", currentActivity: "完成布局检查" }] }));

    const doneRow = screen.getByRole("button", { name: rowName });
    expect(doneRow.getAttribute("data-preview")).toBe("true");
    expect(within(doneRow).getByText("检查所有区域的真实布局")).toBeTruthy();
    expect(within(doneRow).queryByText("完成布局检查")).toBeNull();
  });

  it("shows a V2 child's live summary and removes it when that child completes", () => {
    const child: SubagentState = { id: "v2-child", role: "explore", status: "running", sourceSpawnVersion: "v2",
      displayName: "layout_review", objective: "layout_review", currentActivity: "layout_review" };
    useAppStore.setState({ subagents: [child] });
    render(<SubagentsTab />);
    const row = () => screen.getByRole("button", { name: "打开子智能体任务：layout_review" });
    expect(within(row()).getAllByText("layout_review")).toHaveLength(1);
    expect(within(row()).getByText("正在执行")).toBeTruthy();
    child.transcriptMessages = [{ id: "child-turn", role: "assistant", timestamp: 1, artifacts: [], content: "", isStreaming: true,
      blocks: [{ type: "thinking", content: "**Checking layout.**", providerReasoningType: "reasoning_summary_text" }] }];
    act(() => useAppStore.setState({ subagents: [{ ...child }] }));
    expect(within(row()).getByText("checking layout")).toBeTruthy();
    act(() => useAppStore.setState({ subagents: [{ ...child, status: "done" }] }));
    expect(row().getAttribute("data-preview")).toBe("false");
    expect(within(row()).getAllByText("layout_review")).toHaveLength(1);
  });

  it.each(["running", "done"] as const)("retains a %s activity preview even when it equals the child's name", (status) => {
    useAppStore.setState({ subagents: [{ id: "activity-preview", role: "explore", status,
      teammateName: "Layout review", currentActivity: "Layout review" }] });
    render(<SubagentsTab />);

    const row = screen.getByRole("button", { name: "打开子智能体任务：Layout review" });
    expect(row.getAttribute("data-preview")).toBe("true");
    expect(within(row).getAllByText("Layout review")).toHaveLength(2);
  });

  it("keeps a completed background child on one line when no objective or activity was published", () => {
    useAppStore.setState({ subagents: [{ id: "background-child", role: "explore", status: "done",
      teammateName: "Layout review" }] });
    render(<SubagentsTab />);

    const row = screen.getByRole("button", { name: "打开子智能体任务：Layout review" });
    expect(row.getAttribute("data-preview")).toBe("false");
    expect(within(row).getAllByText("Layout review")).toHaveLength(1);
    expect(within(row).queryByText("正在执行")).toBeNull();
  });

  it("uses the child's name without an extra parent-delegation button", async () => {
    useAppStore.setState({ focusedSubagentId: "source-child", subagents: [{ id: "source-child", role: "explore", status: "running",
      teammateName: "Layout audit", objective: "检查所有页面的细节", turnId: "source-turn" }],
      messages: [{ id: "parent-delegation", role: "assistant", turnId: "source-turn", content: "开始审计", artifacts: [], timestamp: 1 }],
    });
    render(<SubagentsTab />);
    expect(screen.getByText("Layout audit")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "查看主任务中的委派" })).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();
    await waitFor(() => expect(sendClientCommandAwaitResultMock).toHaveBeenCalled());
  });

  it("shows the retained result separately without synthesizing a chat answer", async () => {
    render(<SubagentsTab />);

    expect(screen.queryByText("侧栏应只展示任务、状态和结果。")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "打开子智能体任务：定位界面问题" }));

    expect(screen.getByRole("region", { name: "子智能体任务详情：定位界面问题" })).toBeTruthy();
    await waitFor(() => expect(sendClientCommandAwaitResultMock).toHaveBeenCalled());
    const result = screen.getByLabelText("保留结果");
    expect(within(result).getByText("侧栏应只展示任务、状态和结果。")).toBeTruthy();
    expect(result.closest(".subagents-transcript")).toBeNull();
    expect(screen.getByText("此任务保留了结果，暂无可回放的工作记录。")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "返回子智能体列表" }));
    expect(screen.getByRole("region", { name: "进行中，1 项" })).toBeTruthy();
  });

  it("does not repeat the short summary as a substitute transcript", async () => {
    render(<SubagentsTab />);
    fireEvent.click(screen.getByRole("button", { name: "打开子智能体任务：定位界面问题" }));

    await waitFor(() => expect(sendClientCommandAwaitResultMock).toHaveBeenCalled());
    expect(screen.queryByRole("heading", { name: "任务摘要" })).toBeNull();
    expect(screen.queryByText("已找到主要问题")).toBeNull();
  });

  it("retrieves a real retained result when its details are opened", async () => {
    useAppStore.setState({
      focusedSubagentId: null,
      subagents: [{
        id: "subagent-result",
        role: "reviewer",
        status: "done",
        objective: "检查实现质量",
        resultAvailable: true,
      }],
    });

    cleanup();
    render(<SubagentsTab />);
    fireEvent.click(screen.getByRole("button", { name: "打开子智能体任务：检查实现质量" }));

    await waitFor(() => expect(sendClientCommandMock).toHaveBeenCalledWith({
      type: "subagent.status",
      subagent_id: "subagent-result",
      include_result: true,
      conversation_id: "conversation-1",
      workspace_root: "C:\\workspace",
    }));
    expect(screen.queryByRole("button", { name: "获取结果" })).toBeNull();
  });

  it.each(["process", "partial"] as const)("does not use a previous answer or latest %s content to suppress a retained-result read", async (latest) => {
    const messages = [
      { id: "earlier-final", role: "assistant", content: "上一轮完整答案", timestamp: 1, terminal_status: "completed" },
      latest === "process"
        ? { id: "latest-process", role: "assistant", content: "", timestamp: 2, terminal_status: "completed", blocks: [
          { type: "process", id: "latest-note", item_kind: "process_text", source: "model_preamble", status: "completed", visibility: "timeline", content: "本轮检查过程", timestamp: 2 },
        ] }
        : { id: "latest-partial", role: "assistant", content: "本轮尚未完整结束的正文", timestamp: 2, terminal_status: "partial" },
    ];
    sendClientCommandAwaitResultMock.mockImplementation(async (command: unknown) => {
      sendClientCommandMock(command);
      return { type: "command.result", command: (command as { type: string }).type, level: "success", message: "",
        data: (command as { type: string }).type === "subagent.transcript" ? { seq: 2, messages } : {} };
    });
    useAppStore.setState({ focusedSubagentId: "latest-result", subagents: [{ id: "latest-result", role: "reviewer", status: "done",
      objective: "继续检查", resultAvailable: true }] });
    render(<SubagentsTab />);
    await waitFor(() => expect(sendClientCommandMock).toHaveBeenCalledWith(expect.objectContaining({ type: "subagent.status",
      subagent_id: "latest-result", include_result: true })));
    expect(screen.getByText("上一轮完整答案")).toBeTruthy();
    expect(screen.getByText(latest === "process" ? "本轮检查过程" : "本轮尚未完整结束的正文")).toBeTruthy();
  });

  it.each([
    { terminal: "completed", answer: "本轮完整结果", retained: "本轮完整结果", duplicate: true },
    { terminal: "completed", answer: "较早的完整结果", retained: "更新后的真实结果", duplicate: false },
    { terminal: "partial", answer: "未完整结束的内容", retained: "未完整结束的内容", duplicate: false },
  ])("deduplicates only the actual complete final answer: $terminal / $duplicate", async ({ terminal, answer, retained, duplicate }) => {
    sendClientCommandAwaitResultMock.mockImplementation(async (command: unknown) => {
      sendClientCommandMock(command);
      return { type: "command.result", command: (command as { type: string }).type, level: "success", message: "", data: {
        seq: 1, messages: [{ id: "answer", role: "assistant", content: answer, timestamp: 1, terminal_status: terminal }],
      } };
    });
    useAppStore.setState({ focusedSubagentId: "known-result", subagents: [{ id: "known-result", role: "reviewer", status: "done",
      objective: "检查最新结果", resultContent: retained }] });
    render(<SubagentsTab />);
    await waitFor(() => expect(within(screen.getByLabelText("子智能体工作记录")).getByText(answer)).toBeTruthy());
    if (duplicate) expect(screen.queryByLabelText("保留结果")).toBeNull();
    else expect(within(screen.getByLabelText("保留结果")).getByText(retained)).toBeTruthy();
    expect(sendClientCommandMock).not.toHaveBeenCalledWith(expect.objectContaining({ type: "subagent.status" }));
  });

  it("uses the latest complete final answer without another retained-result request", async () => {
    sendClientCommandAwaitResultMock.mockImplementation(async (command: unknown) => {
      sendClientCommandMock(command);
      return { type: "command.result", command: (command as { type: string }).type, level: "success", message: "", data: {
        seq: 1, messages: [{ id: "complete-answer", role: "assistant", content: "当前轮完整答案", timestamp: 1, terminal_status: "completed" }],
      } };
    });
    useAppStore.setState({ focusedSubagentId: "complete-result", subagents: [{ id: "complete-result", role: "reviewer", status: "done",
      objective: "检查结果读取", resultAvailable: true }] });
    render(<SubagentsTab />);
    await waitFor(() => expect(screen.getByText("当前轮完整答案")).toBeTruthy());
    expect(sendClientCommandMock).not.toHaveBeenCalledWith(expect.objectContaining({ type: "subagent.status" }));
  });

  it("keeps runtime counters and result envelopes out of the transcript", async () => {
    useAppStore.setState({
      subagents: [{
        id: "subagent-noisy",
        role: "explore",
        status: "done",
        objective: "调研石家庄天气",
        summary: "天气调研完成",
        currentActivity: "Running call_a7bb47d3d431442bb8ade914",
        detail: "46.1s elapsed",
        iteration: 8,
        maxIterations: 8,
        toolCallCount: 34,
        resultContent: [
          "### 天气结论",
          "- 石家庄今天晴，最高 31°C",
        ].join("\n"),
      }],
    });

    const { container } = render(<SubagentsTab />);
    fireEvent.click(screen.getByRole("button", { name: "打开子智能体任务：调研石家庄天气" }));

    await waitFor(() => expect(sendClientCommandAwaitResultMock).toHaveBeenCalled());
    expect(within(screen.getByLabelText("保留结果")).getByText("石家庄今天晴，最高 31°C")).toBeTruthy();
    expect(container.textContent).not.toMatch(/call_a7bb|46\.1s|iteration|tool call/i);
  });

  it("keeps a running child transcript read-only", async () => {
    useAppStore.setState({
      conversationId: "conv-steer",
      focusedSubagentId: null,
      subagents: [{
        id: "subagent-steer",
        role: "reviewer",
        status: "running",
        objective: "检查实现",
      }],
    });
    render(<SubagentsTab />);
    fireEvent.click(screen.getByRole("button", { name: "打开子智能体任务：检查实现" }));
    await waitFor(() => expect(sendClientCommandMock).toHaveBeenCalledWith(expect.objectContaining({
      type: "subagent.transcript",
      subagent_id: "subagent-steer",
    })));
    expect(screen.queryByLabelText("给这个子智能体发送消息")).toBeNull();
    expect(screen.queryByRole("button", { name: "发送给子智能体" })).toBeNull();
    expect(sendClientCommandMock).not.toHaveBeenCalledWith(expect.objectContaining({ type: "send_message" }));
  });

  it("keeps a completed child transcript read-only", async () => {
    useAppStore.setState({
      conversationId: "conv-resume",
      focusedSubagentId: null,
      subagents: [{
        id: "subagent-completed",
        role: "reviewer",
        status: "done",
        objective: "检查实现",
      }],
    });
    render(<SubagentsTab />);
    fireEvent.click(screen.getByRole("button", { name: "打开子智能体任务：检查实现" }));
    await waitFor(() => expect(sendClientCommandMock).toHaveBeenCalledWith(expect.objectContaining({
      type: "subagent.transcript",
      subagent_id: "subagent-completed",
    })));
    expect(screen.queryByLabelText("给这个子智能体发送消息")).toBeNull();
    expect(screen.queryByText("继续给这个子智能体补充指令")).toBeNull();
    expect(sendClientCommandMock).not.toHaveBeenCalledWith(expect.objectContaining({ type: "send_message" }));
  });

  it("shows a terminal transcript gap as an explicit error", async () => {
    sendClientCommandAwaitResultMock.mockImplementation(async (command: unknown) => {
      sendClientCommandMock(command);
      return {
        type: "command.result",
        command: "subagent.transcript",
        level: "warning",
        message: "Terminal subagent subagent-gap has no durable transcript.",
        data: { seq: 0, messages: [], error_kind: "subagent_transcript_missing" },
      };
    });
    useAppStore.setState({
      conversationId: "conv-gap",
      focusedSubagentId: "subagent-gap",
      subagents: [{
        id: "subagent-gap",
        role: "reviewer",
        status: "done",
        objective: "检查持久化缺口",
        resultContent: "This must not become a fake final answer.",
      }],
    });

    render(<SubagentsTab />);

    expect(await screen.findByText("Terminal subagent subagent-gap has no durable transcript.")).toBeTruthy();
    expect(within(screen.getByLabelText("保留结果")).getByText("This must not become a fake final answer.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "重试" })).toBeNull();
  });

  it.each([false, true])("keeps the durable startup error visible with prior transcript=%s", async (hasHistory) => {
    const messages = hasHistory ? [{
      id: "previous-answer",
      role: "assistant",
      content: "上一轮已经完成",
      timestamp: 1,
    }] : [];
    sendClientCommandAwaitResultMock.mockResolvedValue({
      type: "command.result",
      command: "subagent.transcript",
      level: hasHistory ? "success" : "warning",
      message: hasHistory ? "" : "Terminal subagent startup-failed has no durable transcript.",
      data: { seq: hasHistory ? 1 : 0, messages },
    });
    useAppStore.setState({
      focusedSubagentId: "startup-failed",
      subagents: [{
        id: "startup-failed",
        role: "reviewer",
        status: "error",
        objective: "启动审计任务",
        resultError: "RuntimeError: SubagentStart hook denied this task.",
      }],
    });

    render(<SubagentsTab />);

    expect(within(screen.getByRole("alert")).getByText(
      "RuntimeError: SubagentStart hook denied this task.",
    )).toBeTruthy();
    await waitFor(() => expect(sendClientCommandAwaitResultMock).toHaveBeenCalled());
    if (hasHistory) {
      expect(await screen.findByText("上一轮已经完成")).toBeTruthy();
    } else {
      expect(await screen.findByText("Terminal subagent startup-failed has no durable transcript.")).toBeTruthy();
    }
    expect(screen.getByRole("alert").textContent).toContain("SubagentStart hook denied this task");
    expect(screen.queryByRole("button", { name: "停止子智能体" })).toBeNull();
  });

  it.each([
    { result: "RuntimeError: 模型请求被拒绝", alerts: 1 },
    { result: "RuntimeError: 独立的启动清理错误", alerts: 2 },
  ])("deduplicates only the child result error already present in its transcript: $result", async ({ result, alerts }) => {
    sendClientCommandAwaitResultMock.mockImplementation(async (command: unknown) => {
      sendClientCommandMock(command);
      return { type: "command.result", command: "subagent.transcript", level: "success", message: "", data: {
        messages: [{ id: "child-turn", role: "assistant", content: "", timestamp: 2, completed_at: 4,
          terminal_status: "failed", termination_reason: "api_error", failure_message: "模型请求被拒绝" }],
      } };
    });
    useAppStore.setState({ conversationId: "conv-failed", focusedSubagentId: "failed-child", subagents: [{
      id: "failed-child", role: "reviewer", status: "error", objective: "失败任务", resultError: result,
    }] });
    const view = render(<SubagentsTab />);
    await waitFor(() => expect(view.container.querySelector(".subagents-transcript .error-cell-notice")).toBeTruthy());
    expect(screen.getAllByRole("alert")).toHaveLength(alerts);
    expect(within(view.container.querySelector(".subagents-transcript .error-cell-notice") as HTMLElement).getByText("模型请求被拒绝")).toBeTruthy();
    if (alerts === 2) expect(screen.getByText(result)).toBeTruthy();
  });

  it("replays child work without rendering the retained parent dispatch as a user bubble", async () => {
    const dispatch = Object.freeze({ id: "child-user", role: "user", content: "父任务派遣：检查实现", timestamp: 1 });
    sendClientCommandAwaitResultMock.mockImplementation(async (command: unknown) => {
      sendClientCommandMock(command);
      return {
        type: "command.result",
        command: "subagent.transcript",
        level: "success",
        message: "",
        data: { model: "child-review-model", provider: "actual-child-provider", reasoning_effort: "high", messages: [
          dispatch,
          {
            id: "child-turn",
            role: "assistant",
            content: "## 结论\n实现已核对",
            timestamp: 2,
            completed_at: 4,
            duration_ms: 3000,
            terminal_status: "completed",
            blocks: [
              { type: "process", id: "child-process", item_kind: "process_text", content: "正在读取关键文件", source: "model_preamble", status: "completed", visibility: "timeline", timestamp: 2 },
              { type: "text", item_id: "child-answer", content: "## 结论\n实现已核对", source: "model_final", status: "completed" },
            ],
          },
        ] },
      };
    });
    useAppStore.setState({
      conversationId: "conv-transcript",
      focusedSubagentId: null,
      subagents: [{
        id: "subagent-transcript",
        role: "reviewer",
        status: "running",
        objective: "检查实现",
        resultContent: "## 结论\n实现已核对",
      }],
    });
    const { container } = render(<SubagentsTab />);
    fireEvent.click(screen.getByRole("button", { name: "打开子智能体任务：检查实现" }));

    await waitFor(() => expect(screen.getByRole("heading", { name: "结论" })).toBeTruthy());
    expect(screen.queryByText("正在读取关键文件")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "展开处理步骤" }));
    expect(screen.getByText("正在读取关键文件")).toBeTruthy();
    expect(container.querySelector(".user-cell-wrap,.agent-loop-user-cell")).toBeNull();
    expect(screen.queryByText(dispatch.content)).toBeNull();
    expect(dispatch).toEqual({ id: "child-user", role: "user", content: "父任务派遣：检查实现", timestamp: 1 });
    expect(container.querySelector(".user-cell-actions")).toBeNull();
    expect(screen.getByRole("heading", { name: "结论" })).toBeTruthy();
    expect(screen.getByText("实现已核对")).toBeTruthy();
    expect(screen.getAllByText("实现已核对")).toHaveLength(1);
    expect(screen.queryByText("保留结果")).toBeNull();
    expect(screen.getByText("child-review-model · 高")).toBeTruthy();
    expect(screen.getByTitle("actual-child-provider · child-review-model · high")).toBeTruthy();
    expect(container.querySelector("details")).toBeNull();
    expect(screen.queryByRole("textbox", { name: "给检查实现补充说明" })).toBeNull();
    expect(screen.queryByRole("button", { name: "补充指令" })).toBeNull();
  });

  it("keeps pushed child work, errors and answers while retaining follow-up inputs outside the displayed work record", async () => {
    sendClientCommandAwaitResultMock.mockImplementation(async (command: unknown) => {
      sendClientCommandMock(command);
      return await new Promise(() => undefined);
    });
    const messages: ChatMessage[] = [
      { id: "initial-dispatch", role: "user", content: "父任务初始派遣", timestamp: 1, artifacts: [] },
      { id: "failed-child-turn", role: "assistant", content: "", timestamp: 2, artifacts: [],
        terminalStatus: "failed", completedAt: 3, failureMessage: "真实子任务读取错误" },
      { id: "follow-up-dispatch", role: "user", content: "父任务后续派遣", timestamp: 4, artifacts: [] },
      { id: "live-child-turn", role: "assistant", content: "", timestamp: 5, artifacts: [], isStreaming: true,
        blocks: [
          { type: "process", id: "before-steer", itemKind: "process_text", content: "正在读取真实文件", source: "model_preamble", status: "completed", visibility: "timeline", timestamp: 5 },
          { type: "user_input", userMessageId: "child-steer" },
          { type: "process", id: "after-steer", itemKind: "process_text", content: "正在核对后续读取结果", source: "model_preamble", status: "completed", visibility: "timeline", timestamp: 7 },
        ] },
      { id: "child-steer", role: "user", content: "父任务运行中补充派遣", timestamp: 6, artifacts: [] },
    ];
    useAppStore.setState({ focusedSubagentId: "pushed-work", subagents: [{
      id: "pushed-work", role: "reviewer", status: "running", displayName: "Pushed work",
      transcriptSeq: 1, transcriptMessages: messages,
    }] });
    const { container } = render(<SubagentsTab />);
    expect(await screen.findByText("正在读取真实文件")).toBeTruthy();
    expect(screen.getByText("正在核对后续读取结果")).toBeTruthy();
    expect(within(screen.getByRole("alert")).getByText("真实子任务读取错误")).toBeTruthy();
    expect(container.querySelector(".user-cell-wrap,.agent-loop-user-cell")).toBeNull();
    expect(useAppStore.getState().subagents[0].transcriptMessages).toBe(messages);

    const completedMessages = messages.map((message): ChatMessage => message.id === "live-child-turn"
      ? { ...message, isStreaming: false, terminalStatus: "completed", completedAt: 8, content: "真实子任务最终答案",
          blocks: [...message.blocks!, { type: "text", itemId: "child-final", content: "真实子任务最终答案", source: "model_final", status: "completed" }] }
      : message);
    act(() => useAppStore.setState({ subagents: [{ ...useAppStore.getState().subagents[0], status: "done",
      transcriptSeq: 2, transcriptMessages: completedMessages }] }));
    expect(await screen.findByText("真实子任务最终答案")).toBeTruthy();
    expect(within(screen.getByRole("alert")).getByText("真实子任务读取错误")).toBeTruthy();
    expect(container.querySelector(".user-cell-wrap,.agent-loop-user-cell")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "展开处理步骤" }));
    expect(screen.getByText("正在读取真实文件")).toBeTruthy();
    expect(screen.getByText("正在核对后续读取结果")).toBeTruthy();
    for (const input of messages.filter((message) => message.role === "user")) {
      expect(screen.queryByText(input.content)).toBeNull();
      expect(useAppStore.getState().subagents[0].transcriptMessages?.find((message) => message.id === input.id)).toBe(input);
    }
  });

  it("renders a centered relative timestamp separator above a delegated prompt older than one hour", async () => {
    const now = new Date();
    const sentAt = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 9, 15, 0).getTime();
    const fakeNow = sentAt + 2 * 60 * 60 * 1000;
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(fakeNow);
    try {
      sendClientCommandAwaitResultMock.mockImplementationOnce(async (command: unknown) => {
        sendClientCommandMock(command);
        return {
          type: "command.result",
          command: "subagent.transcript",
          level: "success",
          message: "",
          data: {
            model: "gpt-6.1-sol",
            reasoning_effort: "max",
            messages: [
              { id: "old-child-user", role: "user", content: "Review all recent UI changes carefully", timestamp: sentAt },
              {
                id: "old-child-turn",
                role: "assistant",
                content: "Checked",
                timestamp: sentAt + 5000,
                completed_at: sentAt + 10000,
                terminal_status: "completed",
                blocks: [{ type: "text", item_id: "ans", content: "Checked", source: "model_final", status: "completed" }],
              },
            ],
          },
        };
      });
      useAppStore.setState({
        conversationId: "conv-timestamp",
        focusedSubagentId: "subagent-timestamp",
        subagents: [{ id: "subagent-timestamp", role: "reviewer", status: "done", objective: "Review UI" }],
      });
      const { container } = render(<SubagentsTab />);
      await waitFor(() => expect(container.querySelector(".subagents-timestamp-separator")).toBeTruthy());
      const separator = screen.getByRole("separator");
      expect(separator.textContent).toBe("今天 9:15");
      expect(separator.querySelector(".subagents-timestamp-day")?.textContent).toBe("今天");
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("projects child tools and diffs with the same ordinary ChatTurn cells", async () => {
    sendClientCommandAwaitResultMock.mockImplementation(async (command: unknown) => {
      sendClientCommandMock(command);
      return {
        type: "command.result",
        command: "subagent.transcript",
        level: "success",
        message: "",
        data: { messages: [
          { id: "child-user-tools", role: "user", content: "检查并修复实现", timestamp: 1 },
          {
            id: "child-turn-tools",
            role: "assistant",
            content: "修复完成",
            timestamp: 2,
            completed_at: 8,
            duration_ms: 6000,
            terminal_status: "completed",
            is_streaming: false,
            blocks: [
              {
                type: "tool_call",
                record: {
                  id: "read-1",
                  name: "read_file",
                  args: { path: "src/app.ts" },
                  status: "success",
                  result_kind: "file",
                  activity_kind: "fileRead",
                  input_summary: "src/app.ts",
                  output_preview: "export const app = true;",
                  started_at: 2,
                  finished_at: 3,
                },
              },
              {
                type: "tool_call",
                record: {
                  id: "search-1",
                  name: "search_files",
                  args: { query: "app", path: "src" },
                  status: "success",
                  result_kind: "search",
                  activity_kind: "workspaceSearch",
                  input_summary: "app in src",
                  output_preview: "src/app.ts:1",
                  started_at: 3,
                  finished_at: 4,
                },
              },
              {
                type: "tool_call",
                record: {
                  id: "command-1",
                  name: "run_command",
                  args: { command: "npm test" },
                  status: "success",
                  result_kind: "command",
                  activity_kind: "commandExecution",
                  stdout_preview: "1 passed",
                  duration_ms: 1000,
                  started_at: 4,
                  finished_at: 5,
                },
              },
              {
                type: "tool_call",
                record: {
                  id: "edit-1",
                  name: "edit_file",
                  args: { path: "src/app.ts" },
                  status: "success",
                  result_kind: "edit",
                  activity_kind: "fileChange",
                  input_summary: "src/app.ts",
                  started_at: 5,
                  finished_at: 6,
                  diff: {
                    plus: 1,
                    minus: 1,
                    files: [{
                      path: "src/app.ts",
                      plus: 1,
                      minus: 1,
                      patch: "@@ -1 +1 @@\n-export const app = false;\n+export const app = true;",
                    }],
                  },
                },
              },
              { type: "text", item_id: "child-final-tools", content: "修复完成", source: "model_final", status: "completed" },
            ],
          },
        ] },
      };
    });
    useAppStore.setState({
      conversationId: "conv-tool-transcript",
      focusedSubagentId: null,
      subagents: [{
        id: "subagent-tool-transcript",
        role: "build",
        status: "done",
        objective: "检查并修复实现",
      }],
    });

    const { container } = render(<SubagentsTab />);
    fireEvent.click(screen.getByRole("button", { name: "打开子智能体任务：检查并修复实现" }));

    expect(await screen.findByText("用时 6秒")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "展开处理步骤" }));
    container.querySelectorAll<HTMLButtonElement>("button.agent-loop-timeline-group-title[aria-expanded=\"false\"]").forEach((button) => fireEvent.click(button));

    const readCell = screen.getAllByText("已读取", { selector: ".activity-cell-name" })[0]?.closest(".activity-cell");
    const searchCell = screen.getAllByText("已在 src 中搜索“app”", { selector: ".activity-cell-name" })[0]?.closest(".activity-cell");
    expect(readCell).toBeTruthy();
    expect(searchCell).toBeTruthy();
    fireEvent.click(within(readCell as HTMLElement).getByRole("button", { name: "展开活动详情" }));
    fireEvent.click(within(searchCell as HTMLElement).getByRole("button", { name: "展开活动详情" }));
    expect(within(readCell as HTMLElement).getByTitle("src/app.ts")).toBeTruthy();
    expect(within(searchCell as HTMLElement).getByText("src/app.ts:1")).toBeTruthy();

    expect(container.querySelector(".exec-cell")?.getAttribute("data-status")).toBe("success");
    expect(container.querySelector(".exec-cell")?.textContent).toContain("npm test");
    expect(screen.getByText("npm test")).toBeTruthy();
    expect(screen.getByText("已编辑", { exact: true, selector: ".activity-cell-name" })).toBeTruthy();
    expect(screen.getByText("修复完成")).toBeTruthy();

    const workArea = screen.getByLabelText("Agent 处理进度");
    const replyArea = screen.getByLabelText("Agent 回复");
    const diffArea = screen.getByLabelText("文件修改");
    expect(within(diffArea).getByText("已编辑 app.ts", { selector: ".diff-cell-title" })).toBeTruthy();
    expect(diffArea.querySelector(".diff-file-section")).toBeNull();
    fireEvent.click(within(diffArea).getByRole("button", { name: "查看这一轮的变更" }));
    expect(useAppStore.getState().diffReview).toMatchObject({
      conversationId: "conv-tool-transcript", workspaceRoot: "", selectedPath: "src/app.ts",
      files: [{ path: "src/app.ts", patch: "@@ -1 +1 @@\n-export const app = false;\n+export const app = true;" }],
    });
    expect(useAppStore.getState().diffReview?.files).toHaveLength(1);
    expect(workArea.compareDocumentPosition(replyArea) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(replyArea.compareDocumentPosition(diffArea) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(container.querySelectorAll(".chat-turn")).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "撤销" })).toBeNull();
    expect(screen.getByRole("button", { name: "查看变更" })).toBeTruthy();
  });

  it.each([
    ["C:\\workspace", true], ["C:\\workspace\\.minicode\\worktrees\\child", false], [undefined, false],
  ] as const)("uses actual child workspace %s for file review and only enables same-workspace revert", async (workspaceRoot, canRevert) => {
    sendClientCommandAwaitResultMock.mockResolvedValue({ type: "command.result", command: "subagent.transcript", level: "success", message: "", data: {
      ...(workspaceRoot ? { workspace_root: workspaceRoot } : {}), seq: 3,
      messages: [{ id: "child-workspace-turn", role: "assistant", content: "已修正布局", timestamp: 1,
        terminal_status: "completed", completed_at: 2000, is_streaming: false, blocks: [
          { type: "tool_call", record: { id: "workspace-edit", name: "edit_file", args: { path: "src/layout.ts" },
            status: "success", result_kind: "edit", activity_kind: "fileChange", started_at: 1, finished_at: 2,
            diff: { plus: 1, minus: 1, files: [{ path: "src/layout.ts", plus: 1, minus: 1, patch: "@@ -1 +1 @@\n-old\n+new" }] } } },
          { type: "text", item_id: "workspace-answer", content: "已修正布局", source: "model_final", status: "completed" },
        ] }],
    } });
    useAppStore.setState({ focusedSubagentId: "child-workspace", subagents: [{ id: "child-workspace", role: "build", status: "done", displayName: "Layout" }] });
    render(<SubagentsTab />);
    expect(await screen.findByRole("button", { name: "查看变更" })).toBeTruthy();
    expect(Boolean(screen.queryByRole("button", { name: "撤销" }))).toBe(canRevert);
    expect(useAppStore.getState().subagents[0].workspaceRoot).toBe(workspaceRoot);
    fireEvent.click(screen.getByRole("button", { name: "查看变更" }));
    expect(useAppStore.getState().diffReview).toMatchObject({
      conversationId: "conversation-1", workspaceRoot: workspaceRoot ?? "", mode: "view",
    });
    expect(useAppStore.getState().diffReview?.diff).toContain("+new");
    if (!workspaceRoot) {
      expect(sendClientCommandMock).not.toHaveBeenCalledWith(expect.objectContaining({ type: "file.read" }));
      expect(sendClientCommandMock).not.toHaveBeenCalledWith(expect.objectContaining({ type: "diff.git_revert_patch" }));
    }
  });

  it("loads the durable transcript once and does not poll on ordinary progress", async () => {
    useAppStore.setState({
      conversationId: "conv-push",
      focusedSubagentId: "subagent-push",
      subagents: [{
        id: "subagent-push",
        role: "reviewer",
        status: "running",
        objective: "检查推送",
      }],
    });
    render(<SubagentsTab />);

    await waitFor(() => expect(sendClientCommandAwaitResultMock).toHaveBeenCalledTimes(1));
    for (let index = 0; index < 5; index += 1) {
      act(() => {
        useAppStore.setState({
          subagents: [{
            id: "subagent-push",
            role: "reviewer",
            status: "running",
            objective: "检查推送",
            currentActivity: `进度 ${index + 1}`,
          }],
        });
      });
    }

    await waitFor(() => expect(sendClientCommandAwaitResultMock).toHaveBeenCalledTimes(1));
  });

  it("lets a pushed snapshot invalidate an older durable transcript response", async () => {
    let resolveRequest: ((value: {
      type: string;
      command: string;
      level: string;
      message: string;
      data: { seq: number; messages: Array<Record<string, unknown>> };
    }) => void) | undefined;
    sendClientCommandAwaitResultMock.mockImplementation(async (command: unknown) => {
      sendClientCommandMock(command);
      return await new Promise((resolve) => {
        resolveRequest = resolve;
      });
    });
    useAppStore.setState({
      conversationId: "conv-race",
      focusedSubagentId: "subagent-race",
      subagents: [{
        id: "subagent-race",
        role: "reviewer",
        status: "running",
        objective: "检查竞态",
      }],
    });
    render(<SubagentsTab />);

    await waitFor(() => expect(sendClientCommandAwaitResultMock).toHaveBeenCalledTimes(1));
    act(() => {
      useAppStore.setState({
        subagents: [{
          id: "subagent-race",
          role: "reviewer",
          status: "running",
          objective: "检查竞态",
          transcriptSeq: 2,
          transcriptMessages: [{
            id: "pushed-final",
            role: "assistant",
            content: "来自实时推送的新记录",
            timestamp: 2,
          }],
        }],
      });
    });
    expect(await screen.findByText("来自实时推送的新记录")).toBeTruthy();

    await act(async () => {
      resolveRequest?.({
        type: "command.result",
        command: "subagent.transcript",
        level: "success",
        message: "",
        data: {
          seq: 1,
          messages: [{
            id: "stale-final",
            role: "assistant",
            content: "过期的请求结果",
            timestamp: 1,
          }],
        },
      });
      await Promise.resolve();
    });

    expect(screen.getByText("来自实时推送的新记录")).toBeTruthy();
    expect(screen.queryByText("过期的请求结果")).toBeNull();
    expect(sendClientCommandAwaitResultMock).toHaveBeenCalledTimes(1);
  });

  it("renders an already-pushed transcript while durable hydration is still pending", async () => {
    sendClientCommandAwaitResultMock.mockImplementation(async (command: unknown) => {
      sendClientCommandMock(command);
      return await new Promise(() => undefined);
    });
    useAppStore.setState({
      conversationId: "conv-preloaded-push",
      focusedSubagentId: "subagent-preloaded-push",
      subagents: [{
        id: "subagent-preloaded-push",
        role: "reviewer",
        status: "running",
        objective: "检查预载推送",
        transcriptSeq: 2,
        transcriptMessages: [{
          id: "preloaded-process",
          role: "assistant",
          content: "",
          timestamp: 2,
          isStreaming: true,
          blocks: [{
            type: "process",
            id: "preloaded-process",
            itemKind: "process_text",
            content: "实时工作记录已经到达",
            source: "model_preamble",
            status: "completed",
            visibility: "timeline",
            timestamp: 2,
          }, {
            type: "text",
            itemId: "preloaded-answer",
            content: "子智能体正文正在实时返回",
            source: "model_final",
            status: "in_progress",
            isStreaming: true,
          }],
        }],
      }],
    });

    render(<SubagentsTab />);

    expect(screen.getByText("实时工作记录已经到达")).toBeTruthy();
    expect(await screen.findByText("子智能体正文正在实时返回")).toBeTruthy();
    expect(screen.getByLabelText("Agent 回复")).toBeTruthy();
    expect(screen.queryByText("正在载入工作详情…")).toBeNull();
    await waitFor(() => expect(sendClientCommandAwaitResultMock).toHaveBeenCalledTimes(1));
  });

  it("hides workflow containers and internal node metadata while preserving worker tasks", () => {
    useAppStore.setState({
      subagents: [
        {
          id: "workflow-weather",
          role: "workflow",
          status: "running",
          workflowId: "workflow-weather",
          workflowName: "天气调研",
          workflowMode: "parallel",
          summary: "internal workflow container",
        },
        {
          id: "subagent-shijiazhuang",
          role: "explorer",
          status: "running",
          workflowId: "workflow-weather",
          nodeId: "node-weather-1",
          taskId: "task-weather-1",
          objective: "查询石家庄天气",
        },
        {
          id: "subagent-taiyuan",
          role: "explorer",
          status: "done",
          workflowId: "workflow-weather",
          nodeId: "node-weather-2",
          taskId: "task-weather-2",
          objective: "查询太原天气",
        },
      ],
    });

    const { container } = render(<SubagentsTab />);

    expect(screen.getByRole("button", { name: "打开子智能体任务：查询石家庄天气" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "打开子智能体任务：查询太原天气" })).toBeTruthy();
    expect(container.textContent).not.toMatch(/internal workflow container|workflow-weather|node-weather|task-weather|并行|节点/);
  });

  it("presents partial, deadline and cancelled outcomes without protocol language", () => {
    useAppStore.setState({
      subagents: [
        {
          id: "subagent-deadline",
          role: "explore",
          status: "partial",
          objective: "调研可用资料",
          terminationReason: "deadline_exceeded",
        },
        {
          id: "subagent-cancelled",
          role: "reviewer",
          status: "cancelled",
          objective: "检查修改",
          terminationInitiator: "user",
        },
      ],
    });

    render(<SubagentsTab />);

    expect(screen.getByRole("region", { name: "已完成，1 项" })).toBeTruthy();
    expect(screen.queryByRole("region", { name: /需要处理/ })).toBeNull();
    expect(screen.getByText("已保留结果")).toBeTruthy();
    expect(screen.queryByText("已保留可用结果")).toBeNull();
    expect(screen.queryByText("已停止")).toBeNull();
    expect(useAppStore.getState().subagents).toHaveLength(2);
    expect(screen.queryByText("已由你停止")).toBeNull();
    expect(screen.queryByText(/deadline|cancelled|partial/i)).toBeNull();
  });

  it("keeps started failures and interruptions reachable while leaving rejected dispatches in their parent record", async () => {
    useAppStore.setState({ subagents: [
      { id: "failed-child", role: "reviewer", status: "error", displayName: "Failed child", startedAt: 1000, resultError: "actual provider response" },
      { id: "cancelled-child", role: "reviewer", status: "cancelled", displayName: "Cancelled child", startedAt: 0,
        transcriptSeq: 1, transcriptMessages: [{ id: "interrupted-work", role: "assistant", content: "实际中断前的工作", timestamp: 1000,
          artifacts: [], completedAt: 2000, terminalStatus: "interrupted" }] },
      { id: "rejected-child", role: "reviewer", status: "error", displayName: "Rejected child", acceptedAt: 1000, startedAt: 0,
        iteration: 0, toolCallCount: 0, resultError: "SubagentStart hook denied this task" },
      { id: "unstarted-cancelled", role: "reviewer", status: "cancelled", displayName: "Unstarted cancelled child", startedAt: 0 },
    ] });
    render(<SubagentsTab />);
    expect(screen.getByRole("button", { name: "打开子智能体任务：Failed child" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "打开子智能体任务：Cancelled child" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "打开子智能体任务：Rejected child" })).toBeNull();
    expect(screen.queryByRole("button", { name: "打开子智能体任务：Unstarted cancelled child" })).toBeNull();
    expect(useAppStore.getState().subagents).toHaveLength(4);
    fireEvent.click(screen.getByRole("button", { name: "打开子智能体任务：Failed child" }));
    expect(screen.getByRole("region", { name: "子智能体任务详情：Failed child" })).toBeTruthy();
    expect(screen.getByText("actual provider response")).toBeTruthy();
    expect(screen.queryByText("失败")).toBeNull();
    await waitFor(() => expect(sendClientCommandAwaitResultMock).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "返回子智能体列表" }));
    fireEvent.click(screen.getByRole("button", { name: "打开子智能体任务：Cancelled child" }));
    expect(await screen.findByText("实际中断前的工作")).toBeTruthy();
    expect(screen.queryByText("已取消")).toBeNull();
    expect(useAppStore.getState().subagents.find((agent) => agent.id === "rejected-child")).toMatchObject({
      status: "error", acceptedAt: 1000, startedAt: 0, resultError: "SubagentStart hook denied this task",
    });
  });

  it("reveals every real completed task with the current Codex ten-row disclosure", () => {
    const completed: SubagentState[] = Array.from({ length: 14 }, (_, index) => ({
      id: `subagent-completed-${index}`,
      role: "reviewer",
      status: "done",
      objective: `已完成任务 ${index + 1}`,
    }));
    useAppStore.setState({ subagents: completed });

    render(<SubagentsTab />);

    expect(screen.getAllByRole("button", { name: /打开子智能体任务：已完成任务/ })).toHaveLength(10);
    fireEvent.click(screen.getByRole("button", { name: "再显示 4 个已完成子智能体" }));
    expect(screen.getAllByRole("button", { name: /打开子智能体任务：已完成任务/ })).toHaveLength(14);
    expect(screen.getByRole("button", { name: "打开子智能体任务：已完成任务 14" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "收起已完成子智能体" }));
    expect(screen.getAllByRole("button", { name: /打开子智能体任务：已完成任务/ })).toHaveLength(10);
    expect(useAppStore.getState().subagents).toHaveLength(14);
  });

  it("reveals completed history in native fifty-row increments before collapsing to ten", () => {
    useAppStore.setState({ subagents: Array.from({ length: 80 }, (_, index) => ({
      id: `retained-${index}`, role: "reviewer", status: "done", displayName: `Retained ${index + 1}`,
    })) });
    render(<SubagentsTab />);
    expect(screen.getAllByRole("button", { name: /打开子智能体任务：Retained/ })).toHaveLength(10);
    fireEvent.click(screen.getByRole("button", { name: "再显示 50 个已完成子智能体" }));
    expect(screen.getAllByRole("button", { name: /打开子智能体任务：Retained/ })).toHaveLength(60);
    fireEvent.click(screen.getByRole("button", { name: "再显示 20 个已完成子智能体" }));
    expect(screen.getAllByRole("button", { name: /打开子智能体任务：Retained/ })).toHaveLength(80);
    fireEvent.click(screen.getByRole("button", { name: "收起已完成子智能体" }));
    expect(screen.getAllByRole("button", { name: /打开子智能体任务：Retained/ })).toHaveLength(10);
    expect(useAppStore.getState().subagents).toHaveLength(80);
  });

  it("shows the real objective and elapsed clock while keeping recency for finished work", () => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    useAppStore.setState({ subagents: [
      { id: "running-clock", role: "reviewer", status: "running", displayName: "Layout audit",
        objective: "**检查**页面的布局与真实交互", startedAt: 98_100, lastProgressAt: 99_900 },
      { id: "waiting-input", role: "explore", status: "blocked", displayName: "Waiting audit",
        objective: "等待配置结果", startedAt: 98_100, needsInput: true },
      { id: "finished-clock", role: "reviewer", status: "done", displayName: "Completed audit", completedAt: 99_900, lastAssistantMessageAt: 99_000, recencyAt: 99_000 },
    ] });
    try {
      render(<SubagentsTab />);
      const running = screen.getByRole("button", { name: "打开子智能体任务：Layout audit" });
      expect(within(running).getByText("检查页面的布局与真实交互")).toBeTruthy();
      expect(within(running).getByText("1s")).toBeTruthy();
      expect(within(running).queryByText("刚刚")).toBeNull();
      expect(within(screen.getByRole("button", { name: "打开子智能体任务：Completed audit" })).getByText("刚刚")).toBeTruthy();
      expect(screen.getByRole("button", { name: "打开子智能体任务：Completed audit" }).querySelector("time")?.dateTime).toBe(new Date(99_000).toISOString());
      expect(screen.getByRole("region", { name: "进行中，2 项" })).toBeTruthy();
      expect(screen.queryByRole("region", { name: /需要处理/ })).toBeNull();
      act(() => vi.advanceTimersByTime(2_000));
      expect(within(running).getByText("3s")).toBeTruthy();
    } finally { cleanup(); vi.useRealTimers(); }
  });

  it("ticks visible clocks without rebuilding agent projections or reparsing objectives, including completed recency", () => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    const projection = vi.spyOn(agentViews, "projectAgentViews");
    const parse = vi.spyOn(markdown, "fromMarkdown");
    useAppStore.setState({ subagents: [
      { id: "clock-active", role: "reviewer", status: "running", displayName: "Running audit", objective: "**Active** objective", startedAt: 98_100 },
      { id: "clock-done", role: "reviewer", status: "done", displayName: "Finished audit", objective: "Finished objective", lastAssistantMessageAt: 41_000, recencyAt: 41_000, completedAt: 99_000 },
    ] });
    try {
      render(<SubagentsTab />);
      expect(within(screen.getByRole("button", { name: "打开子智能体任务：Finished audit" })).getByText("刚刚")).toBeTruthy();
      projection.mockClear(); parse.mockClear();
      act(() => vi.advanceTimersByTime(2_000));
      expect(within(screen.getByRole("button", { name: "打开子智能体任务：Running audit" })).getByText("3s")).toBeTruthy();
      expect(within(screen.getByRole("button", { name: "打开子智能体任务：Finished audit" })).getByText("1分钟前")).toBeTruthy();
      expect(projection).not.toHaveBeenCalled();
      expect(parse).not.toHaveBeenCalled();
    } finally { cleanup(); projection.mockRestore(); parse.mockRestore(); vi.useRealTimers(); }
  });

  it("reveals all active agents and keeps each conversation's disclosure choice", () => {
    useAppStore.setState({ subagents: Array.from({ length: 6 }, (_, index) => ({
      id: `active-${index}`, role: "reviewer", status: "running", displayName: `Review ${index}`, objective: `检查区域 ${index}`,
    })) });
    render(<SubagentsTab />);
    expect(screen.getAllByRole("button", { name: /打开子智能体任务：Review/ })).toHaveLength(4);
    fireEvent.click(screen.getByRole("button", { name: "再显示 2 个进行中子智能体" }));
    expect(screen.getAllByRole("button", { name: /打开子智能体任务：Review/ })).toHaveLength(6);
    act(() => useAppStore.setState({ conversationId: "another-owner" }));
    expect(screen.getAllByRole("button", { name: /打开子智能体任务：Review/ })).toHaveLength(4);
    act(() => useAppStore.setState({ conversationId: "conversation-1" }));
    expect(screen.getAllByRole("button", { name: /打开子智能体任务：Review/ })).toHaveLength(6);
  });

  it("keeps internal message rows out of the ordinary panel", () => {
    useAppStore.setState({
      subagents: [{
        id: "message-1",
        role: "message",
        status: "running",
        summary: "Message from run-1: checking progress",
      }],
    });

    render(<SubagentsTab />);

    expect(screen.queryByText(/Message from run-1/)).toBeNull();
    expect(screen.getByText("没有已开启的子智能体")).toBeTruthy();
  });

  it("exposes a capability-gated Custom Agents entry without mixing roles into the task list", () => {
    useAppStore.setState({
      runtimeCapabilities: { feature_flags: { agent_editor: { enabled: true, source: "default" } } },
      agentEditorOpen: false,
      draft: "Keep subagents draft",
      subagents: [{ id: "running-1", role: "reviewer", status: "running", displayName: "Audit task" }],
    });
    const view = render(<SubagentsTab />);
    const editorBtn = screen.getByRole("button", { name: "打开智能体编辑器" });
    expect(editorBtn.textContent).toBe("自定义智能体");
    expect(screen.getByRole("button", { name: "打开子智能体任务：Audit task" })).toBeTruthy();

    fireEvent.click(editorBtn);
    expect(useAppStore.getState()).toMatchObject({
      agentEditorOpen: true,
      draft: "Keep subagents draft",
    });

    useAppStore.setState({
      runtimeCapabilities: { feature_flags: { agent_editor: { enabled: false, source: "settings" } } },
    });
    view.rerender(<SubagentsTab />);
    expect(screen.queryByRole("button", { name: "打开智能体编辑器" })).toBeNull();
  });

  describe("pending cleanup localization", () => {
    afterEach(() => {
      render(<LanguageProvider locale="zh-CN"><span /></LanguageProvider>);
      cleanup();
      document.documentElement.lang = "";
    });

    it("shows the cleanup reason, retained result, and retry-stop action in both zh-CN and en-US", async () => {
      const retainedChild: SubagentState = {
        id: "owned-pending-cleanup",
        role: "explore",
        status: "done",
        objective: "Original retained task",
        startedAt: 1,
        cleanupPending: true,
        cleanupReason: "Original runner is still alive",
        resultContent: "Original retained result",
      };

      for (const expected of [
        { locale: "zh-CN" as const, statusText: "清理未完成", retryLabel: "重试停止" },
        { locale: "en-US" as const, statusText: "Cleanup incomplete", retryLabel: "Retry stop" },
      ]) {
        vi.clearAllMocks();
        useAppStore.setState({
          conversationId: "owned-cleanup-locale",
          workingDirectory: "/owned-cleanup-locale",
          focusedSubagentId: retainedChild.id,
          draft: "subagents-unsaved-main-draft",
          subagents: [{ ...retainedChild }],
        });

        render(<LanguageProvider locale={expected.locale}><SubagentsTab /></LanguageProvider>);
        expect(document.documentElement.lang).toBe(expected.locale);
        expect(screen.getByText(expected.statusText)).toBeTruthy();
        expect(screen.getByText("Original runner is still alive")).toBeTruthy();
        expect(screen.getByText("Original retained result")).toBeTruthy();
        expect(screen.getByRole("button", { name: expected.retryLabel })).toBeTruthy();
        expect(useAppStore.getState().draft).toBe("subagents-unsaved-main-draft");
        await waitFor(() => expect(sendClientCommandAwaitResultMock).toHaveBeenCalledTimes(1));
        expect(sendClientCommandMock).not.toHaveBeenCalledWith(expect.objectContaining({ type: "subagent.stop" }));
        cleanup();
      }
    });

    it("preserves cleanup reason, retained result, ownership and draft across en-US -> zh-CN -> en-US switches without refetching, and clears when cleanup resolves", async () => {
      const retainedChild: SubagentState = {
        id: "owned-pending-cleanup",
        role: "explore",
        status: "done",
        objective: "Original retained task",
        startedAt: 1,
        cleanupPending: true,
        cleanupReason: "Original runner is still alive",
        resultContent: "Original retained result",
      };
      useAppStore.setState({
        conversationId: "owned-cleanup-locale",
        workingDirectory: "/owned-cleanup-locale",
        focusedSubagentId: retainedChild.id,
        draft: "subagents-unsaved-main-draft",
        subagents: [{ ...retainedChild }],
      });

      const view = render(<LanguageProvider locale="en-US"><SubagentsTab /></LanguageProvider>);
      await waitFor(() => expect(sendClientCommandAwaitResultMock).toHaveBeenCalledTimes(1));
      expect(screen.getByText("Cleanup incomplete")).toBeTruthy();
      expect(screen.getByText("Original runner is still alive")).toBeTruthy();
      expect(screen.getByText("Original retained result")).toBeTruthy();

      view.rerender(<LanguageProvider locale="zh-CN"><SubagentsTab /></LanguageProvider>);
      expect(screen.getByText("清理未完成")).toBeTruthy();
      expect(screen.getByText("Original runner is still alive")).toBeTruthy();
      expect(screen.getByText("Original retained result")).toBeTruthy();

      view.rerender(<LanguageProvider locale="en-US"><SubagentsTab /></LanguageProvider>);
      expect(screen.getByText("Cleanup incomplete")).toBeTruthy();
      expect(screen.getByText("Original runner is still alive")).toBeTruthy();
      expect(screen.getByText("Original retained result")).toBeTruthy();
      expect(sendClientCommandAwaitResultMock).toHaveBeenCalledTimes(1);
      expect(sendClientCommandMock).not.toHaveBeenCalledWith(expect.objectContaining({ type: "subagent.stop" }));
      expect(useAppStore.getState()).toMatchObject({
        conversationId: "owned-cleanup-locale",
        focusedSubagentId: retainedChild.id,
        draft: "subagents-unsaved-main-draft",
      });
      expect(useAppStore.getState().subagents[0]).toMatchObject({
        status: "done",
        cleanupPending: true,
        cleanupReason: "Original runner is still alive",
      });

      act(() => {
        useAppStore.setState({
          subagents: [{ ...retainedChild, cleanupPending: false, cleanupReason: "" }],
        });
      });
      expect(screen.queryByText("Cleanup incomplete")).toBeNull();
      expect(screen.queryByText("Original runner is still alive")).toBeNull();
      expect(screen.getByText("Original retained result")).toBeTruthy();
      expect(sendClientCommandAwaitResultMock).toHaveBeenCalledTimes(1);
    });

    it("localizes the fallback cleanup message when cleanupReason is blank and leaves ordinary completed children clean", async () => {
      useAppStore.setState({
        conversationId: "owned-cleanup-locale",
        workingDirectory: "/owned-cleanup-locale",
        focusedSubagentId: "blank-cleanup-reason",
        subagents: [{
          id: "blank-cleanup-reason",
          role: "explore",
          status: "done",
          objective: "Blank reason task",
          cleanupPending: true,
          cleanupReason: "   ",
          resultContent: "Retained output",
        }],
      });

      const view = render(<LanguageProvider locale="en-US"><SubagentsTab /></LanguageProvider>);
      await waitFor(() => expect(sendClientCommandAwaitResultMock).toHaveBeenCalledTimes(1));
      expect(screen.getByText("Cleanup incomplete")).toBeTruthy();
      expect(screen.getByText("Process exit not yet confirmed, please retry stopping")).toBeTruthy();
      expect(screen.getByText("Retained output")).toBeTruthy();

      view.rerender(<LanguageProvider locale="zh-CN"><SubagentsTab /></LanguageProvider>);
      expect(screen.getByText("清理未完成")).toBeTruthy();
      expect(screen.getByText("进程退出尚未确认，请重试停止")).toBeTruthy();
      expect(sendClientCommandAwaitResultMock).toHaveBeenCalledTimes(1);

      act(() => {
        useAppStore.setState({
          subagents: [{
            id: "blank-cleanup-reason",
            role: "explore",
            status: "done",
            objective: "Blank reason task",
            cleanupPending: false,
            resultContent: "Retained output",
          }],
        });
      });
      expect(screen.queryByText("进程退出尚未确认，请重试停止")).toBeNull();
      expect(screen.queryByText("Process exit not yet confirmed, please retry stopping")).toBeNull();
      expect(screen.queryByText("清理未完成")).toBeNull();
      expect(screen.getByText("Retained output")).toBeTruthy();
    });

    it("keeps explicit runtime errors visible and Back returns to the English subagent list", async () => {
      useAppStore.setState({
        conversationId: "owned-cleanup-locale",
        workingDirectory: "/owned-cleanup-locale",
        focusedSubagentId: "cleanup-with-error",
        subagents: [{
          id: "cleanup-with-error",
          role: "explore",
          status: "done",
          objective: "Original retained task",
          startedAt: 1,
          cleanupPending: true,
          cleanupReason: "Original runner is still alive",
          resultContent: "Original retained result",
          resultError: "Original explicit runtime error",
        }],
      });

      render(<LanguageProvider locale="en-US"><SubagentsTab /></LanguageProvider>);
      await waitFor(() => expect(sendClientCommandAwaitResultMock).toHaveBeenCalledTimes(1));
      expect(screen.getByText("Original runner is still alive")).toBeTruthy();
      expect(screen.getByRole("alert").textContent).toBe("Original explicit runtime error");

      fireEvent.click(screen.getByRole("button", { name: "Back to subagents" }));
      expect(useAppStore.getState().focusedSubagentId).toBeNull();
      expect(screen.getByRole("button", { name: "Open subagent task: Original retained task" })).toBeTruthy();
      expect(sendClientCommandMock).not.toHaveBeenCalledWith(expect.objectContaining({ type: "subagent.stop" }));
    });

    it("FE8-03: renders interactive follow-up composer for background subagents and dispatches real followup_task WS command while keeping read-only subagents immutable", async () => {
      sendClientCommandAwaitResultMock.mockImplementation(async (command: unknown) => {
        sendClientCommandMock(command);
        const type = (command as { type?: string }).type;
        if (type === "followup_task") {
          return {
            type: "command.result",
            command: "followup_task",
            level: "success",
            message: "Sent",
            data: { status: "running" },
          };
        }
        return {
          type: "command.result",
          command: "subagent.transcript",
          level: "success",
          message: "",
          data: { messages: [] },
        };
      });

      useAppStore.setState({
        conversationId: "conv-bg-interactive",
        workingDirectory: "/workspace-bg",
        focusedSubagentId: "bg-worker-1",
        subagents: [{
          id: "bg-worker-1",
          role: "worker",
          status: "running",
          objective: "Background refactor",
          background: true,
        }],
      });

      const view = render(<SubagentsTab />);
      const input = await screen.findByRole("textbox", { name: /向后台代理.*发送追问/ });
      fireEvent.change(input, { target: { value: "请同时补齐单测断言" } });
      fireEvent.submit(input.closest("form")!);

      await waitFor(() => expect(sendClientCommandMock).toHaveBeenCalledWith({
        type: "followup_task",
        target: "bg-worker-1",
        message: "请同时补齐单测断言",
        conversation_id: "conv-bg-interactive",
        workspace_root: "/workspace-bg",
      }));
      await waitFor(() => expect((input as HTMLTextAreaElement).value).toBe(""));

      // Read-only background subagent must NOT expose interactive follow-up composer
      act(() => {
        useAppStore.setState({
          subagents: [{
            id: "bg-worker-1",
            role: "worker",
            status: "running",
            objective: "Background refactor",
            background: true,
            readOnly: true,
          }],
        });
      });
      expect(view.container.querySelector('[data-subagent-interactive-composer="true"]')).toBeNull();
    });

    it("AUDIT261204-W8VIS-09: removes redundant top framed toolbar, unifies 子智能体 empty text, and formats elapsed duration compactly (19m 40s)", () => {
      vi.useFakeTimers();
      vi.setSystemTime(2_000_000);
      try {
        useAppStore.setState({
          runtimeCapabilities: { feature_flags: { agent_editor: { enabled: true, source: "default" } } },
          subagents: [{
            id: "subagent-19m40s",
            role: "reviewer",
            status: "running",
            displayName: "Long reviewer",
            objective: "Audit panel layout",
            startedAt: 2_000_000 - (19 * 60 + 40) * 1000,
          }],
        });
        const view = render(<SubagentsTab />);
        expect(view.container.querySelector(".subagents-toolbar")).toBeNull();
        const heading = view.container.querySelector(".subagents-group-heading");
        expect(heading).toBeTruthy();
        expect(within(heading as HTMLElement).getByRole("button", { name: "打开智能体编辑器" })).toBeTruthy();
        const row = screen.getByRole("button", { name: "打开子智能体任务：Long reviewer" });
        expect(within(row).getByText("19m 40s")).toBeTruthy();
      } finally {
        vi.useRealTimers();
      }
    });

    it("guards detail search Escape/Ctrl+F against IME composition, propagation, and defaultPrevented", async () => {
      useAppStore.setState({
        conversationId: "conv-search-ime",
        workingDirectory: "/workspace-search",
        focusedSubagentId: "worker-search-1",
        subagents: [{
          id: "worker-search-1",
          role: "worker",
          status: "running",
          displayName: "Search worker",
          objective: "Inspect IME escape behavior",
        }],
      });

      const parentKeyDown = vi.fn();
      const view = render(
        <div onKeyDown={parentKeyDown}>
          <SubagentsTab />
        </div>,
      );
      const detail = view.container.querySelector<HTMLElement>(".subagents-detail")!;
      expect(detail).toBeTruthy();

      // Already-prevented Ctrl+F must not open search
      const preventedFind = new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true, cancelable: true });
      preventedFind.preventDefault();
      act(() => { detail.dispatchEvent(preventedFind); });
      expect(detail.getAttribute("data-search-active")).toBeNull();

      // Normal Ctrl+F opens search
      fireEvent.keyDown(detail, { key: "f", ctrlKey: true });
      await waitFor(() => expect(detail.getAttribute("data-search-active")).toBe("true"));

      // Composing Escape stops propagation and keeps search open
      parentKeyDown.mockClear();
      fireEvent.keyDown(detail, { key: "Escape", isComposing: true });
      fireEvent.keyDown(detail, { key: "Escape", keyCode: 229 });
      expect(parentKeyDown).not.toHaveBeenCalled();
      fireEvent.keyDown(detail, { key: "Process" });
      expect(detail.getAttribute("data-search-active")).toBe("true");

      // Already-prevented Escape must not close search
      const preventedEsc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
      preventedEsc.preventDefault();
      act(() => { detail.dispatchEvent(preventedEsc); });
      expect(detail.getAttribute("data-search-active")).toBe("true");

      // Normal Escape closes search and stops propagation
      parentKeyDown.mockClear();
      fireEvent.keyDown(detail, { key: "Escape" });
      expect(parentKeyDown).not.toHaveBeenCalled();
      expect(detail.getAttribute("data-search-active")).toBeNull();
    });
  });

});
