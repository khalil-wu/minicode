/* @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "../stores";
import type { ServerEvent, ToolCallEvent, ToolResultEvent } from "../protocol/events";
import type { ChatMessage } from "../stores/types";
import { AGENT_AVATAR_ART } from "../lib/agent-avatar-assets";
import { projectAgentViews } from "../lib/agent-view-model";
import { reduceToolCallResult, reduceToolCallStart } from "../lib/tool-call-reducer";
import { emptyComposerDraft } from "../stores/composer-drafts";
import { handleRuntimeEvent } from "./runtime-events";
import { hydrateMessages, type BackendTranscriptMessage } from "./transcript-hydration";
import { projectMessagesToTurns } from "./chat-surface-state";
import { CollaborationCell } from "./cells/CollaborationCell";
import type { CollaborationCellState } from "./cells/cell-types";
import { ChatContextCard } from "./ChatContextCard";
import { SubagentsTab } from "../shell/tabs/SubagentsTab";

const { sendCommand, readTranscript } = vi.hoisted(() => ({
  sendCommand: vi.fn(() => true),
  readTranscript: vi.fn(async (command: { type: string }) => ({
    type: "command.result", command: command.type, level: "success", message: "", data: { seq: 0, messages: [] } as Record<string, unknown>,
  })),
}));
vi.hoisted(() => Object.defineProperty(globalThis, "matchMedia", { configurable: true,
  value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) }));
vi.mock("../protocol/ws-outbox", () => ({
  sendClientCommand: sendCommand,
  sendClientCommandAwaitResult: readTranscript,
  commandResultSucceeded: (result: { level: string }) => result.level !== "error",
}));
vi.mock("../overlays/ToastContainer", () => ({ pushToast: vi.fn() }));

const owner = "avatar-parent-owner";
const childId = "agent-research";
const childPath = "/root/review";

beforeEach(() => {
  vi.clearAllMocks();
  readTranscript.mockImplementation(async command => ({ type: "command.result", command: command.type,
    level: "success", message: "", data: { seq: 0, messages: [] } }));
  useAppStore.setState({
    conversationId: owner, subagents: [], conversationAgentStates: {}, messages: [], conversationMessages: {},
    inspectorEntries: [], focusedSubagentId: null, focusedSubagentRequest: null, rightStackTab: "subagents", rightPanelOpen: true,
    appMode: "cowork", contextCardCollapsed: false, contextCardPinned: false, compactPanel: null, workingDirectory: "/workspace",
    workspaceGit: null, gitChanges: { workingTree: [], staged: [], untracked: [], loading: false },
    turnDiffs: {}, backgroundTasks: [], terminalSessions: [], pendingAskUser: null, askUserQueue: [], isConnected: false,
    draft: "", attachments: [], workspaceComposerDrafts: {}, quotedMessage: null,
  });
  // Opening the right pane closes the summary; reopen it through its own owner.
  useAppStore.getState().setContextCardCollapsed(false);
});
afterEach(cleanup);

const receive = (payload: Record<string, unknown>) => handleRuntimeEvent({
  conversation_id: owner, subagent_id: childId, agent_path: childPath, mailbox_epoch: 1, ...payload,
} as unknown as ServerEvent, owner);

function expectAvatar(target: Element, index = 25) {
  const avatar = target.matches(".mc-agent-avatar") ? target : target.querySelector(".mc-agent-avatar")!;
  // These indices are fixtures from the installed desktop's pure seed hash:
  // agent-research → 25; agent-editor → 23.
  expect(avatar.getAttribute("data-identity-index")).toBe(String(index));
  expect(avatar.querySelector(".mc-agent-avatar-art-light")?.getAttribute("src")).toBe(AGENT_AVATAR_ART[index].light);
  expect(avatar.querySelector(".mc-agent-avatar-art-dark")?.getAttribute("src")).toBe(AGENT_AVATAR_ART[index].dark);
}

function savedFacts() {
  const messages = hydrateMessages([{
    id: "saved-answer", role: "assistant", content: "Done", timestamp: 100, completed_at: 300,
    terminal_status: "completed", blocks: [
      { type: "tool_call", record: { id: "saved-spawn", name: "spawn_agent", args: { task_name: "review", message: "Review" },
        status: "success", started_at: 100, finished_at: 130, delegations: [{ agent_id: childId, agent_path: childPath,
          name: "Review", status: "running", started_at: 120 }] } },
      { type: "progress", id: "saved-completion", stage: "status", phase: "subagent", status: "completed",
        message: "Review已完成", subagent_id: childId, subagent_name: "Review", subagent_identity: childPath,
        subagent_status: "done", timestamp: 200, visibility: "timeline" },
      { type: "text", id: "saved-final", content: "Done", source: "model_final", status: "completed" },
    ],
  } as unknown as BackendTranscriptMessage]);
  const cells = projectMessagesToTurns(messages, false).flatMap(turn => turn.committedCells)
    .filter((cell): cell is CollaborationCellState => cell.kind === "collaboration");
  return { start: cells.find(cell => cell.action === "delegated")!, completion: cells.find(cell => cell.action === "completed")! };
}

function coordinationMessages(name: string, target = childPath, receiver: Pick<ToolResultEvent, "recipient_id" | "recipient_ids"> = { recipient_id: childId },
  status: ToolResultEvent["status"] = "success") {
  const args = name === "task_stop" ? { subagent_id: target } : { target, message: "Private coordination request" };
  const call: ToolCallEvent = { type: "tool_call", id: `receipt-${name}`, name, args, started_at: 100, status };
  const receipt: ToolResultEvent = { type: "tool_result", id: call.id, summary: status === "failed" ? "Actual coordination rejection" : "",
    status, completed_at_ms: 130, ...receiver };
  const started = reduceToolCallStart(new Map(), call);
  const terminal = status !== "pending" && status !== "running";
  const record = (terminal ? reduceToolCallResult(started, receipt) : started).get(call.id)!;
  const live: ChatMessage[] = [{ id: "coordination-answer", role: "assistant", content: "", artifacts: [], timestamp: 100,
    blocks: [{ type: "tool_call", record }] }];
  const restored = hydrateMessages([{ id: "coordination-answer", role: "assistant", content: "", timestamp: 100,
    blocks: [{ type: "tool_call", record: { id: call.id, name, args, status, started_at: 100,
      ...(terminal ? { completed_at_ms: 130, summary: receipt.summary, recipient_ids: [], ...receiver } : {}) } }] } as unknown as BackendTranscriptMessage]);
  return { live, restored };
}

function coordinationCell(messages: ChatMessage[]) {
  return projectMessagesToTurns(messages, false).flatMap(turn => turn.committedCells)
    .find((cell): cell is CollaborationCellState => cell.kind === "collaboration")!;
}

describe("durable child avatar identity across native render sites", () => {
  it("keeps the saved start and completion seed when the snapshot and selected journal are restored", async () => {
    const { start, completion } = savedFacts();
    expect(start.entries[0]).toMatchObject({ agentId: childId, agentIdentity: childPath, agentStartedAt: 120 });
    expect(completion.entries[0]).toMatchObject({ agentId: childId, agentIdentity: childPath, agentStatus: "done" });
    const view = render(<>
      <div data-testid="saved-start"><CollaborationCell cell={start} conversationId={owner} /></div>
      <div data-testid="saved-completion"><CollaborationCell cell={completion} conversationId={owner} /></div>
      <div data-testid="summary"><ChatContextCard displayMode="overlay" /></div>
      <div data-testid="panel"><SubagentsTab /></div>
    </>);
    expectAvatar(screen.getByTestId("saved-start"));
    expectAvatar(screen.getByTestId("saved-completion"));
    expect(view.container.querySelectorAll(".mc-agent-avatar")).toHaveLength(2);

    act(() => receive({ type: "subagent.done", status: "completed", summary: "Review complete", record: {
      display_name: "Review", agent_path: childPath, mailbox_epoch: 1, started_at: 120, completed_at: 200,
    }, result: { content: "Actual child report" } }));
    expectAvatar(screen.getByTestId("saved-start"));
    expectAvatar(screen.getByTestId("saved-completion"));
    expectAvatar(within(screen.getByTestId("summary")).getByRole("button", { name: "打开子智能体：Review" }));
    expectAvatar(within(screen.getByTestId("panel")).getByRole("button", { name: "打开子智能体任务：Review" }));
    expect(projectAgentViews(useAppStore.getState().subagents)[0]).toMatchObject({ id: childId, identityKey: childPath, avatarSeed: childId });

    fireEvent.click(within(screen.getByTestId("saved-start")).getByRole("button", { name: "打开子智能体：Review" }));
    await waitFor(() => expect(readTranscript).toHaveBeenCalledWith(expect.objectContaining({
      type: "subagent.transcript", subagent_id: childId, conversation_id: owner,
    }), "subagent.transcript", { silent: true }));
    expectAvatar(screen.getByTestId("panel").querySelector(".subagents-detail-header")!);
    expect(useAppStore.getState().focusedSubagentId).toBe(childId);
    expectAvatar(screen.getByTestId("saved-completion"));
  });

  it("retains one child's seed across title, status, ordering and mailbox continuation while same-name children stay distinct", async () => {
    act(() => {
      receive({ type: "subagent.start", role: "reviewer", prompt: "First review", display_name: "Review", started_at: 120, last_progress_at: 160 });
      receive({ type: "subagent.start", subagent_id: "agent-editor", agent_path: "/root/editor/review", role: "reviewer",
        prompt: "Other review", display_name: "Review", started_at: 140, last_progress_at: 140 });
    });
    const { start, completion } = savedFacts();
    render(<>
      <div data-testid="saved-start"><CollaborationCell cell={start} conversationId={owner} /></div>
      <div data-testid="saved-completion"><CollaborationCell cell={completion} conversationId={owner} /></div>
      <div data-testid="summary"><ChatContextCard displayMode="overlay" /></div>
      <div data-testid="panel"><SubagentsTab /></div>
    </>);
    const initialRows = within(screen.getByTestId("panel")).getAllByRole("button", { name: "打开子智能体任务：Review" });
    expectAvatar(initialRows[0]);
    expectAvatar(initialRows[1], 23);

    act(() => receive({ type: "subagent.done", status: "completed", display_name: "Renamed review", completed_at: 200,
      result: { content: "First report" } }));
    const reorderedRows = screen.getByTestId("panel").querySelectorAll(".subagents-row");
    expectAvatar(reorderedRows[0], 23);
    expectAvatar(reorderedRows[1]);
    expectAvatar(screen.getByTestId("saved-start"));
    expectAvatar(screen.getByTestId("saved-completion"));
    expectAvatar(within(screen.getByTestId("summary")).getByRole("button", { name: "打开子智能体：Renamed review" }));

    fireEvent.click(within(screen.getByTestId("panel")).getByRole("button", { name: "打开子智能体任务：Renamed review" }));
    await waitFor(() => expect(readTranscript).toHaveBeenCalled());
    expectAvatar(screen.getByTestId("panel").querySelector(".subagents-detail-header")!);
    act(() => {
      receive({ type: "subagent.start", mailbox_epoch: 2, role: "reviewer", prompt: "Continue the review", display_name: "Continued review", started_at: 220 });
      receive({ type: "subagent.mailbox", mailbox_epoch: 2, count: 1, high_water: 2 });
    });
    expectAvatar(screen.getByTestId("saved-start"));
    expectAvatar(screen.getByTestId("saved-completion"));
    expectAvatar(screen.getByTestId("panel").querySelector(".subagents-detail-header")!);
    expectAvatar(within(screen.getByTestId("summary")).getByRole("button", { name: "打开子智能体：Continued review" }));
    expect(useAppStore.getState().subagents.find(agent => agent.id === childId)).toMatchObject({ id: childId, agentPath: childPath, mailboxEpoch: 2 });
    fireEvent.click(within(screen.getByTestId("panel")).getByRole("button", { name: "返回子智能体列表" }));
    expectAvatar(within(screen.getByTestId("panel")).getByRole("button", { name: "打开子智能体任务：Continued review" }));
  });

  it.each([childPath, "Ada"])("resolves the actual child seed and open target for the recipient %s", recipient => {
    act(() => receive({ type: "subagent.start", role: "reviewer", prompt: "Review", teammate_name: "Ada", display_name: "Review", started_at: 120 }));
    const cell: CollaborationCellState = { id: "recipient-message", kind: "collaboration", action: "sent_message", status: "success",
      entries: [{ agentId: recipient, agentLabel: recipient }], collapsed: false, createdAt: 140 };
    const { container } = render(<CollaborationCell cell={cell} conversationId={owner} />);
    expectAvatar(container);
    fireEvent.click(screen.getByRole("button", { name: "打开子智能体：Review" }));
    expect(useAppStore.getState().focusedSubagentId).toBe(childId);
    expect(projectAgentViews(useAppStore.getState().subagents)[0].identityKey).toBe(childPath);
  });
});

describe("confirmed coordination receipts without a live overview snapshot", () => {
  it.each(["send_message", "followup_task", "interrupt_agent", "task_stop"].flatMap(name =>
    ["live", "restored"].map(mode => ({ name, mode: mode as "live" | "restored" }))))(
    "opens the actual $name receiver from $mode history without inventing a child runtime", async ({ name, mode }) => {
      let resolve!: (result: Awaited<ReturnType<typeof readTranscript>>) => void;
      readTranscript.mockReturnValueOnce(new Promise(done => { resolve = done; }));
      const attachments = [{ id: "unsaved-image", name: "draft.png", type: "image/png", size: 20, status: "ready" as const }];
      const hiddenDrafts = { "/hidden-workspace": { ...emptyComposerDraft(), draft: "Hidden workspace draft" } };
      useAppStore.setState({ draft: "Main unsaved draft", attachments, workspaceComposerDrafts: hiddenDrafts });
      const cell = coordinationCell(coordinationMessages(name)[mode]);
      expect(cell.entries[0]).toMatchObject({ agentId: childId, agentRecipientConfirmed: true });
      render(<><div data-testid="receipt"><CollaborationCell cell={cell} conversationId={owner} /></div><SubagentsTab /></>);
      const row = screen.getByTestId("receipt").querySelector(".collaboration-delegated-row")!;
      expect(row.getAttribute("data-started")).toBe("false");
      expect(row.hasAttribute("data-agent-status")).toBe(false);
      expect(row.textContent).toBe("Review");
      expectAvatar(row);
      fireEvent.click(screen.getByRole("button", { name: "打开子智能体：Review" }));
      expect(useAppStore.getState().subagents).toEqual([]);
      expect(useAppStore.getState().focusedSubagentRequest).toEqual({ id: childId, displayName: "Review",
        conversationId: owner, workspaceRoot: "/workspace" });
      const detail = screen.getByRole("region", { name: "子智能体任务详情：Review" });
      expect(within(detail).getByText("正在载入工作详情…")).toBeTruthy();
      expectAvatar(detail.querySelector(".subagents-detail-header")!);
      expect(screen.queryByText("开始工作")).toBeNull();
      expect(screen.queryByText("子智能体正在启动，工作记录会实时显示在这里。")).toBeNull();
      expect(readTranscript).toHaveBeenCalledWith({ type: "subagent.transcript", subagent_id: childId,
        conversation_id: owner, workspace_root: "/workspace" }, "subagent.transcript", { silent: true });

      await act(async () => resolve({ type: "command.result", command: "subagent.transcript", level: "success", message: "",
        data: { seq: 2, model: "gpt-6.1-sol", provider: "child-provider", reasoning_effort: "high",
          agent_path: childPath, mailbox_epoch: 1, workspace_root: "/workspace", started_at: 120, completed_at: 200,
          messages: [{ id: "receipt-child-final", role: "assistant", content: "Actual saved child journal", timestamp: 180,
            terminal_status: "completed", completed_at: 200 }] } }));
      expect(screen.getByText("Actual saved child journal")).toBeTruthy();
      expect(screen.getByText("GPT-6.1 Sol · 高")).toBeTruthy();
      expect(useAppStore.getState().subagents).toEqual([]);
      expect(screen.queryByRole("button", { name: /获取结果|停止子智能体|刷新/ })).toBeNull();
      expect(detail.querySelector("textarea")).toBeNull();

      act(() => receive({ type: "subagent.done", status: "completed", record: { display_name: "Verified review",
        agent_path: childPath, mailbox_epoch: 1, model: "gpt-6.1-sol", started_at: 120, completed_at: 200 },
        result: { content: "Actual saved child journal" } }));
      expect(screen.getByRole("region", { name: "子智能体任务详情：Verified review" })).toBeTruthy();
      expectAvatar(screen.getByTestId("receipt"));
      expectAvatar(document.querySelector(".subagents-detail-header")!);
      expect(useAppStore.getState().subagents[0]).toMatchObject({ id: childId, status: "done", displayName: "Verified review" });
      fireEvent.click(screen.getByRole("button", { name: "返回子智能体列表" }));
      expect(useAppStore.getState().focusedSubagentRequest).toBeNull();
      expect(useAppStore.getState().draft).toBe("Main unsaved draft");
      expect(useAppStore.getState().attachments).toBe(attachments);
      expect(useAppStore.getState().workspaceComposerDrafts).toBe(hiddenDrafts);
    },
  );

  it.each(["live", "restored"] as const)("keeps a resolved broadcast's child identities distinct in %s history", async mode => {
    const cell = coordinationCell(coordinationMessages("send_message", "*", { recipient_ids: [childId, "agent-editor"] })[mode]);
    const { container } = render(<><CollaborationCell cell={cell} conversationId={owner} /><SubagentsTab /></>);
    const rows = container.querySelectorAll(".collaboration-delegated-row");
    expect(rows).toHaveLength(2);
    expectAvatar(rows[0]);
    expectAvatar(rows[1], 23);
    expect(rows[0].textContent).toBe("子智能体");
    expect(rows[1].textContent).toBe("子智能体");
    fireEvent.click(rows[1].querySelector('[role="button"]')!);
    await waitFor(() => expect(readTranscript).toHaveBeenCalledWith(expect.objectContaining({ subagent_id: "agent-editor" }),
      "subagent.transcript", { silent: true }));
    expectAvatar(container.querySelector(".subagents-detail-header")!, 23);
    expect(useAppStore.getState().subagents).toEqual([]);
    expect(screen.queryByText("开始工作")).toBeNull();
  });

  it("uses the translated unnamed child label when only a confirmed internal ID was supplied", async () => {
    const cell = coordinationCell(coordinationMessages("send_message", childId).restored);
    const { container } = render(<><CollaborationCell cell={cell} conversationId={owner} /><SubagentsTab /></>);
    expect(container.textContent).not.toContain(childId);
    fireEvent.click(screen.getByRole("button", { name: "打开子智能体：子智能体" }));
    await waitFor(() => expect(readTranscript).toHaveBeenCalled());
    expect(screen.getByRole("region", { name: "子智能体任务详情：子智能体" })).toBeTruthy();
    expectAvatar(container.querySelector(".subagents-detail-header")!);
    expect(useAppStore.getState().subagents).toEqual([]);
  });

  it.each(["pending", "running", "failed", "cancelled"] as const)("keeps a %s attempt in its actual tool record without a synthetic start", status => {
    for (const messages of Object.values(coordinationMessages("interrupt_agent", childPath, { recipient_id: childId }, status))) {
      const cells = projectMessagesToTurns(messages, status === "running" || status === "pending").flatMap(turn => turn.committedCells);
      expect(cells.some(cell => cell.kind === "collaboration")).toBe(false);
      expect(cells).toEqual([expect.objectContaining({ kind: "activity", toolCallRecords: [expect.objectContaining({
        name: "interrupt_agent", status,
      })] })]);
    }
    expect(useAppStore.getState().subagents).toEqual([]);
    expect(useAppStore.getState().focusedSubagentId).toBeNull();
  });

  it.each(["conversation", "workspace"] as const)("keeps an orphan journal's requested identity scoped to its parent %s", async changedOwner => {
    let resolve!: (result: Awaited<ReturnType<typeof readTranscript>>) => void;
    readTranscript.mockReturnValueOnce(new Promise(done => { resolve = done; }));
    const cell = coordinationCell(coordinationMessages("send_message").restored);
    const { container } = render(<><CollaborationCell cell={cell} conversationId={owner} /><SubagentsTab /></>);
    fireEvent.click(screen.getByRole("button", { name: "打开子智能体：Review" }));
    expect(readTranscript).toHaveBeenCalledTimes(1);
    act(() => useAppStore.setState(changedOwner === "conversation" ? { conversationId: "another-parent" } : { workingDirectory: "/other-workspace" }));
    expect(container.querySelector(".subagents-detail")).toBeNull();
    expect(readTranscript).toHaveBeenCalledTimes(1);
    await act(async () => resolve({ type: "command.result", command: "subagent.transcript", level: "success", message: "",
      data: { seq: 100, model: "old-owner-model", messages: [{ id: "old-owner-answer", role: "assistant",
        content: "Old owner's actual answer", timestamp: 200, terminal_status: "completed" }] } }));
    expect(screen.queryByText("Old owner's actual answer")).toBeNull();
    expect(screen.queryByText("old-owner-model")).toBeNull();
    expect(useAppStore.getState().subagents).toEqual([]);
  });

  it.each(["pending", "running", "blocked"] as const)("uses only the actual %s transcript response for an empty startup journal", async status => {
    readTranscript.mockResolvedValueOnce({ type: "command.result", command: "subagent.transcript", level: "success", message: "",
      data: { seq: 0, messages: [], status, started_at: 0 } });
    const cell = coordinationCell(coordinationMessages("send_message").restored);
    render(<><CollaborationCell cell={cell} conversationId={owner} /><SubagentsTab /></>);
    fireEvent.click(screen.getByRole("button", { name: "打开子智能体：Review" }));
    expect(await screen.findByText("子智能体正在启动，工作记录会实时显示在这里。")).toBeTruthy();
    expect(useAppStore.getState().subagents).toEqual([]);
    expect(screen.queryByText("开始工作")).toBeNull();
  });

  it.each(["error", "warning"] as const)("retains the actual transcript-read %s under the requested header without a fake runtime state", async level => {
    readTranscript.mockResolvedValueOnce({ type: "command.result", command: "subagent.transcript", level,
      message: "Actual journal read failure", data: { seq: 0, messages: [], status: "unknown", model: "gpt-6.1-sol" } });
    const cell = coordinationCell(coordinationMessages("interrupt_agent").restored);
    render(<><CollaborationCell cell={cell} conversationId={owner} /><SubagentsTab /></>);
    fireEvent.click(screen.getByRole("button", { name: "打开子智能体：Review" }));
    expect(await screen.findByText("Actual journal read failure")).toBeTruthy();
    expect(screen.getByRole("region", { name: "子智能体任务详情：Review" })).toBeTruthy();
    expect(Boolean(screen.queryByText("GPT-6.1 Sol"))).toBe(level === "warning");
    expect(useAppStore.getState().subagents).toEqual([]);
    expect(screen.queryByText("开始工作")).toBeNull();
    expect(screen.queryByText("子智能体正在启动，工作记录会实时显示在这里。")).toBeNull();
  });
});
