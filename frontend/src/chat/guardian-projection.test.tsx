/* @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { GuardianAction, GuardianAssessment, GuardianAssessmentEvent } from "../protocol/guardian-types";
import type { ChatMessage, ContentBlock } from "../stores/types";
import { useAppStore } from "../stores";
import { normalizeInboundServerEvent } from "../protocol/server-event-validation";
import { handleChatStreamEvent } from "./chat-stream-events";
import { handleRuntimeEvent } from "./runtime-events";
import { hydrateMessages } from "./transcript-hydration";
import { applyGuardianEvent, handleGuardianEvent } from "./guardian-events";
import { projectTurn } from "../lib/turn-projection";
import { projectMessagesToTurns } from "./chat-surface-state";
import { GuardianReviewCell, GuardianToolReviews, GuardianWarningCell } from "./cells/GuardianReviewCell";
import { ExecCell } from "./cells/ExecCell";
import { ChatTurn } from "./components/ChatTurn";
import { AgentTimeline } from "../agent-loop/components/AgentTimeline";
import type { GuardianReviewCellState } from "./cells/cell-types";

const assessment = (patch: Partial<GuardianAssessment> = {}): GuardianAssessment => ({
  id: "review", turn_id: "turn", started_at_ms: 1000, status: "in_progress",
  action: { type: "command", source: "unified_exec", command: "Get-Content source.ts", cwd: "C:/workspace" }, ...patch,
});
const event = (patch: Partial<GuardianAssessment> = {}): GuardianAssessmentEvent => ({
  type: "guardian_assessment", conversation_id: "conversation", message_id: "answer", ...assessment(patch),
});
const message = (blocks: ContentBlock[] = []): ChatMessage => ({ id: "answer", turnId: "turn", role: "assistant", content: "", timestamp: 1000, isStreaming: true, blocks });
const cell = (review: GuardianAssessment): GuardianReviewCellState => ({ kind: "guardian_review", id: review.id, review,
  createdAt: review.started_at_ms, status: review.status === "in_progress" ? "running" : "done", segment: 0 });
const denial = (review: Partial<GuardianAssessment> = {}): Extract<ContentBlock, { type: "guardian_assessment" }> =>
  ({ type: "guardian_assessment", review: assessment({ status: "denied", ...review }) });
const interruption: Extract<ContentBlock, { type: "guardian_warning" }> = {
  type: "guardian_warning", message: "Repeated denials", turnId: "turn", interruption: true,
};
const interruptionTitle = "自动审查已终止本轮操作";
const recovery = "本轮对话中被拒绝的请求数已达上限。请添加更多上下文，或让 Codex 跳过被阻止的操作并继续。";

afterEach(cleanup);
beforeEach(() => {
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
});

describe("Guardian Source projection", () => {
  it("projects a real pending patch and scoped Guardian event through ChatTurn to a folded file review without fake approval or diff", () => {
    const tool: ContentBlock = { type: "tool_call", record: { id: "patch-live", name: "apply_patch", args: { patch: "*** Begin Patch\n*** Add File: pending.txt\n+original bytes\n*** End Patch" },
      status: "pending", transition: "waiting_approval", waitingOn: "approval", startedAt: 1000, activityKind: "fileChange" } };
    const incoming = event({ id: "patch-review-live", target_item_id: "patch-live", action: { type: "apply_patch", cwd: "C:/workspace", files: ["C:/workspace/pending.txt"] } });
    const live = applyGuardianEvent([message([tool])], incoming)!;
    const turns = projectMessagesToTurns(live, true);
    expect(turns[0].committedCells).toHaveLength(1);
    expect(turns[0].committedCells[0]).toMatchObject({ kind: "activity", automaticApprovalReviews: [{ id: "patch-review-live" }] });
    const { container, rerender } = render(<ChatTurn turn={turns[0]} conversationId="patch-live-owner" workspaceRoot="C:/workspace" />);
    fireEvent.click(screen.getByRole("button", { name: "正在思考", expanded: false }));
    expect(screen.getByText("pending.txt")).toBeTruthy();
    expect(container.querySelector(".guardian-patch-header .guardian-review-glyph")).toBeTruthy();
    expect(container.querySelector(".activity-cell-file-change-stats")).toBeNull();
    expect(screen.queryByText(/等待批准/)).toBeNull();
    expect(screen.queryByText("+0")).toBeNull();
    expect(screen.queryByText("自动审核中")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "展开 C:/workspace/pending.txt 的修改" }));
    expect(screen.getByRole("button", { name: "自动审核中" }).getAttribute("aria-expanded")).toBe("false");
    expect(container.querySelector('.guardian-review-details[data-high-risk="true"]')).toBeNull();
    expect(container.querySelector(".guardian-review-details .agent-loop-timeline-group-live-title")).toBeTruthy();

    const approved = applyGuardianEvent(live, { ...incoming, status: "approved", completed_at_ms: 2000 })!;
    const completed: ContentBlock = { ...tool, record: { ...tool.record, status: "success", transition: "completed", waitingOn: undefined,
      diff: { plus: 1, minus: 0, files: [{ path: "pending.txt", plus: 1, minus: 0, status: "added", patch: "@@ -0,0 +1 @@\n+original bytes" }] } } };
    const after = { ...approved[0], blocks: [completed, ...approved[0].blocks!.slice(1)] };
    rerender(<ChatTurn turn={projectMessagesToTurns([after], true)[0]} conversationId="patch-live-owner" workspaceRoot="C:/workspace" />);
    expect(container.querySelector(".guardian-patch-cell")).toBeTruthy();
    expect(screen.queryByText("自动审核中")).toBeNull();
    expect(screen.getByRole("button", { name: "收起 C:/workspace/pending.txt 的修改" }).getAttribute("aria-expanded")).toBe("true");
    expect(container.querySelector(".activity-cell-file-change-stats")).toBeTruthy();
  });

  it("retains the same file disclosure and real write failure after a Guardian approval", () => {
    const tool: ContentBlock = { type: "tool_call", record: { id: "patch-write-failure", name: "apply_patch",
      args: { patch: "*** Begin Patch\n*** Update File: blocked.txt\n-old\n+new\n*** End Patch" }, status: "pending",
      transition: "waiting_approval", waitingOn: "approval", startedAt: 1000, activityKind: "fileChange" } };
    const incoming = event({ id: "patch-write-review", target_item_id: tool.record.id,
      action: { type: "apply_patch", cwd: "C:/workspace", files: ["C:/workspace/blocked.txt"] } });
    const live = applyGuardianEvent([message([tool])], incoming)!;
    const { container, rerender } = render(<ChatTurn turn={projectMessagesToTurns(live, true)[0]}
      conversationId="patch-write-owner" workspaceRoot="C:/workspace" />);
    fireEvent.click(screen.getByRole("button", { name: "正在思考", expanded: false }));
    fireEvent.click(screen.getByRole("button", { name: "展开 C:/workspace/blocked.txt 的修改" }));
    const approved = applyGuardianEvent(live, { ...incoming, status: "approved", completed_at_ms: 2000 })!;
    const failed: ContentBlock = { ...tool, record: { ...tool.record, status: "failed", transition: "completed", waitingOn: undefined,
      finishedAt: 2400, durationMs: 1400, userSummary: "Permission denied", developerDetail: "The filesystem denied writing blocked.txt" } };
    const after = { ...approved[0], isStreaming: false, blocks: [failed, ...approved[0].blocks!.slice(1)] };
    rerender(<ChatTurn turn={projectMessagesToTurns([after], false)[0]} conversationId="patch-write-owner" workspaceRoot="C:/workspace" />);
    expect(screen.getByRole("button", { name: "收起 C:/workspace/blocked.txt 的修改", expanded: true })).toBeTruthy();
    const file = container.querySelector('[data-guardian-patch-file="C:/workspace/blocked.txt"]')!;
    expect(file.textContent).toContain("Permission denied");
    expect(file.textContent).toContain("The filesystem denied writing blocked.txt");
    expect(file.querySelector(".activity-cell-detail-duration")).toBeTruthy();
    expect(file.querySelector(".activity-cell-change-card")).toBeNull();
    expect(file.querySelector(".activity-cell-file-change-stats")).toBeNull();
    expect(file.textContent).not.toContain("已编辑");
    expect(file.textContent).not.toContain("失败");
  });

  it("keeps combined Timeline work on the real automatic-review action and exposes its file disclosure", () => {
    const read: ContentBlock = { type: "tool_call", record: { id: "read-before-review", name: "read_file", args: { path: "source.ts" }, status: "success", startedAt: 900 } };
    const patch: ContentBlock = { type: "tool_call", record: { id: "patch-group", name: "apply_patch", args: { patch: "*** Begin Patch\n*** Add File: grouped.txt\n+bytes\n*** End Patch" },
      status: "pending", transition: "waiting_approval", waitingOn: "approval", startedAt: 1000 } };
    const live = applyGuardianEvent([message([read, patch])], event({ id: "patch-group-review", target_item_id: "patch-group", action: { type: "apply_patch", cwd: "C:/workspace", files: ["C:/workspace/grouped.txt"] } }))!;
    const { container } = render(<ChatTurn turn={projectMessagesToTurns(live, true)[0]} conversationId="patch-group-owner" workspaceRoot="C:/workspace" />);
    const group = screen.getByRole("button", { name: "正在思考", expanded: false });
    expect(group.querySelector(".guardian-review-glyph")).toBeNull();
    fireEvent.click(group);
    expect(screen.queryByText(/等待批准/)).toBeNull();
    expect(screen.getByText("grouped.txt")).toBeTruthy();
    const fileReview = screen.getByRole("button", { name: "展开 C:/workspace/grouped.txt 的修改", expanded: false });
    expect(fileReview.querySelector(".guardian-review-glyph")).toBeTruthy();
    fireEvent.click(fileReview);
    expect(container.querySelector(".guardian-review-details")).toBeTruthy();
    expect(screen.getByRole("button", { name: "自动审核中" }).getAttribute("aria-expanded")).toBe("false");
  });

  it("does not accept an assistant message ID as a different canonical turn in the live renderer chain", () => {
    const tool: ContentBlock = { type: "tool_call", record: { id: "patch-canonical", name: "apply_patch", args: {}, status: "pending", startedAt: 1000 } };
    const owner = { ...message([tool]), turnId: "run-canonical" };
    const review = event({ id: "canonical-review", turn_id: "answer", target_item_id: "patch-canonical", action: { type: "apply_patch", cwd: "C:/workspace", files: ["C:/workspace/target.txt"] } });
    expect(applyGuardianEvent([owner], review)).toBeNull();
    const live = applyGuardianEvent([owner], { ...review, turn_id: "run-canonical" })!;
    render(<ChatTurn turn={projectMessagesToTurns(live, true)[0]} conversationId="canonical-owner" workspaceRoot="C:/workspace" />);
    fireEvent.click(screen.getByRole("button", { name: "正在思考", expanded: false }));
    expect(screen.getByText("target.txt")).toBeTruthy();
    expect(screen.queryByText(/等待批准/)).toBeNull();
  });

  it("keeps live, replay and cold transcripts on the same typed review and hides approval", () => {
    const normalized = normalizeInboundServerEvent(event());
    expect(normalized?.type).toBe("guardian_assessment");
    const live = applyGuardianEvent([message()], event())!;
    const cold = hydrateMessages([{ id: "answer", turn_id: "turn", role: "assistant", timestamp: 1000, blocks: live[0].blocks }]);
    expect(projectTurn(live[0].blocks!).activityItems.map(item => item.kind)).toEqual(["guardianReview"]);
    expect(projectTurn(cold[0].blocks!).activityItems[0].review).toEqual(assessment());
    const approved = applyGuardianEvent(live, event({ status: "approved", completed_at_ms: 2000 }))!;
    expect(projectTurn(approved[0].blocks!).activityItems).toEqual([]);
    expect(approved[0].blocks).toHaveLength(1);
    expect(applyGuardianEvent(approved, event())).toBeNull();
    expect(applyGuardianEvent(approved, { ...event(), turn_id: "another-turn" })).toBeNull();
  });

  it("attaches shell-read reviews to their real exec target and retains denied MCP separately", () => {
    const command: ContentBlock = { type: "tool_call", record: { id: "call", name: "run_command", args: { command: "Get-Content source.ts" },
      status: "blocked", errorKind: "approval_rejected", startedAt: 1000, commandActions: [{ type: "read", command: "Get-Content source.ts", path: "source.ts", name: "source.ts" }] } };
    const review: ContentBlock = { type: "guardian_assessment", review: assessment({ target_item_id: "call", status: "denied", risk_level: "high", rationale: "Original restriction" }) };
    const projected = projectTurn([command, review]);
    expect(projected.activityItems).toHaveLength(1);
    expect(projected.activityItems[0].automaticApprovalReviews).toEqual([review.review]);
    const cells = projectMessagesToTurns([message([command, review])], true)[0].committedCells;
    expect(cells[0]).toMatchObject({ kind: "exec", automaticApprovalReviews: [review.review], guardianDeclined: true });
    const multiRead: ContentBlock = { ...command, record: { ...command.record,
      commandActions: [...command.record.commandActions!, ...command.record.commandActions!] } };
    expect(projectMessagesToTurns([message([multiRead, review])], true)[0].committedCells).toHaveLength(1);
    const mcp: ContentBlock = { type: "tool_call", record: { id: "mcp", name: "mcp__docs__query", args: {}, status: "blocked", startedAt: 1000, activityKind: "mcpToolCall" } };
    expect(projectTurn([mcp, { ...review, review: { ...review.review, target_item_id: "mcp", action: { type: "mcp_tool_call", server: "docs", tool_name: "query" } } }]).activityItems.map(item => item.kind))
      .toEqual(["mcpToolCall", "guardianReview"]);
  });

  it("only projects the interruption warning for the owning turn", () => {
    const ordinary = { ...interruption, interruption: undefined, message: "Approved (risk: low)" };
    const foreign = { ...interruption, turnId: "another-turn" };
    const blocks = [ordinary, foreign];
    expect(projectTurn(blocks, { turnId: "turn" }).guardianInterruption).toBeUndefined();
    const legacy = { ...ordinary, message: "Automatic approval review rejected too many approval requests for this turn." };
    for (const warning of [interruption, legacy]) {
      const projected = projectMessagesToTurns([message([...blocks, warning])], true)[0];
      expect(projected.committedCells).toEqual([]);
      expect(projected.guardianInterruption).toMatchObject({ kind: "guardian_warning", id: "guardian-warning:answer" });
      expect(projected.guardianInterruption?.latestDenial).toBeUndefined();
    }
  });

  it("selects the most recently completed denial before associating reviews with commands and patches", () => {
    const command: ContentBlock = { type: "tool_call", record: { id: "command", name: "run_command", args: { command: "pwd" }, status: "blocked", startedAt: 1000 } };
    const patch: ContentBlock = { type: "tool_call", record: { id: "patch", name: "apply_patch", args: {}, status: "blocked", startedAt: 1200 } };
    const commandDenial = denial({ id: "command-denial", target_item_id: "command", completed_at_ms: 3000 });
    const patchDenial = denial({ id: "patch-denial", target_item_id: "patch", completed_at_ms: 3000,
      action: { type: "apply_patch", cwd: "C:/workspace", files: ["C:/workspace/source.ts"] } });
    const candidates = [denial({ id: "older", completed_at_ms: 2000, started_at_ms: 2900 }),
      denial({ id: "missing-completion", started_at_ms: 5000 }),
      denial({ id: "approved", status: "approved", completed_at_ms: 6000 }),
      denial({ id: "foreign", turn_id: "another-turn", completed_at_ms: 7000 })];
    const options = { turnId: "turn" };
    const projected = projectTurn([command, patch, commandDenial, patchDenial, ...candidates, interruption], options);
    expect(projected.guardianInterruption?.latestDenial).toEqual(patchDenial.review);
    expect(projected.activityItems.find(item => item.records?.[0]?.id === "command")?.automaticApprovalReviews).toEqual([commandDenial.review]);
    expect(projected.activityItems.find(item => item.records?.[0]?.id === "patch")?.automaticApprovalReviews).toEqual([patchDenial.review]);
    expect(projectTurn([patchDenial, commandDenial, ...candidates, interruption], options).guardianInterruption?.latestDenial).toEqual(commandDenial.review);
    const noCompletion = candidates[1];
    expect(projectTurn([denial({ id: "zero", completed_at_ms: 0 }), noCompletion, interruption], options).guardianInterruption?.latestDenial).toEqual(noCompletion.review);
    expect(projectTurn([candidates[2], candidates[3], interruption], options).guardianInterruption?.latestDenial).toBeUndefined();
  });

  it("renders one warning below the answer and file changes across admitted input segments", () => {
    const firstReview = denial({ id: "before-input", completed_at_ms: 2000, rationale: "Earlier rejection" });
    const lastReview = denial({ id: "after-input", completed_at_ms: 4000, rationale: "  Final rejection  ",
      action: { type: "apply_patch", cwd: "C:/workspace", files: ["C:/workspace/source.ts"] } });
    const assistant = { ...message([firstReview, { type: "user_input", userMessageId: "steer" }, lastReview,
      interruption, { ...interruption, message: "Another interruption receipt" },
      { type: "text", itemId: "final", source: "model_final", status: "completed", content: "Answer before interruption" }]),
      isStreaming: false, terminalStatus: "interrupted" as const, turnDiff: {
        threadId: "conversation", turnId: "turn", messageId: "answer", revision: 1, updatedAt: 5000,
        diff: "diff --git a/source.ts b/source.ts\n--- a/source.ts\n+++ b/source.ts\n@@ -1 +1 @@\n-old\n+new\n",
      },
    };
    const steer: ChatMessage = { id: "steer", role: "user", content: "Admitted input", timestamp: 2500, steeredIntoMessageId: "answer" };
    const [turn] = projectMessagesToTurns([assistant, steer], false);
    expect(turn.workItems?.map(item => item.kind)).toEqual(["process", "user", "process"]);
    const { container } = render(<ChatTurn turn={turn} conversationId="guardian-segments" workspaceRoot="C:/workspace" />);
    const answer = screen.getByText("Answer before interruption");
    const diff = container.querySelector('[data-zone="diff"]')!;
    const title = screen.getByText(interruptionTitle);
    expect(answer.compareDocumentPosition(diff) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(diff.compareDocumentPosition(title) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getAllByText(interruptionTitle)).toHaveLength(1);
    expect(screen.getByText("已阻止一次文件编辑")).toBeTruthy();
    expect(screen.getByText("Final rejection").textContent).toBe("Final rejection");
    expect(screen.getByText(recovery)).toBeTruthy();
    expect(screen.queryByText("Earlier rejection")).toBeNull();
  });

  it("keeps Source review details initially folded and scans only the live title", () => {
    const { container } = render(<GuardianReviewCell cell={cell(assessment())} />);
    expect(screen.queryByText("自动审核中")).toBeNull();
    expect(container.querySelectorAll(".agent-loop-timeline-group-live-title")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Get-Content source.ts" }));
    expect(screen.getByRole("button", { name: "自动审核中" }).getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(screen.getByRole("button", { name: "自动审核中" }));
    expect(screen.getByText("正在检查此操作是否可以继续")).toBeTruthy();
    expect(container.textContent).not.toContain("ChatGPT");
  });

  it("W6FE1-02: renders approved tool reviews, treats critical as high risk, supports execve actions, and removes ChatGPT branding", () => {
    const approved = assessment({
      status: "approved",
      risk_level: "low",
      rationale: "Read-only inspection inside workspace.",
      action: { type: "execve", program: "/usr/bin/git", argv: ["git", "status", "--short"] },
    });
    const critical = assessment({
      id: "review-critical",
      status: "denied",
      risk_level: "critical",
      rationale: "Destructive command blocked.",
      action: { type: "execve", program: "/bin/rm", argv: ["rm", "-rf", "/"] },
    });

    const { container, rerender } = render(
      <>
        <GuardianReviewCell key={approved.id} cell={cell(approved)} />
        <GuardianToolReviews reviews={[approved]} />
      </>,
    );
    // GuardianToolReviews no longer filters out approved reviews; clicking expands its rationale
    fireEvent.click(screen.getByRole("button", { name: "自动审核已批准" }));
    expect(screen.getByText("Read-only inspection inside workspace.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "git status --short" }));
    expect(screen.getAllByRole("button", { name: "自动审核已批准" })).toHaveLength(2);
    expect(container.textContent).not.toContain("ChatGPT");

    rerender(
      <>
        <GuardianReviewCell key={critical.id} cell={cell(critical)} />
        <GuardianToolReviews reviews={[critical]} declined />
      </>,
    );
    fireEvent.click(screen.getByRole("button", { name: "rm -rf /" }));
    expect(container.querySelector('.guardian-review-details[data-high-risk="true"]')).toBeTruthy();
    expect(screen.getByRole("button", { name: "自动审核已拒绝高风险操作" })).toBeTruthy();
    expect(screen.getByText("此操作被视为高风险，需要明确授权")).toBeTruthy();
    expect(container.textContent).not.toContain("ChatGPT");
  });

  it("keeps the explicit-authorization explanation and shows recovery even without a matching denial", () => {
    const { container } = render(<><GuardianToolReviews reviews={[assessment({ status: "denied", risk_level: "high" })]} declined />
      <GuardianWarningCell cell={{ kind: "guardian_warning", id: "warning", createdAt: 1000 }} /></>);
    expect(screen.getByText("此操作被视为高风险，需要明确授权")).toBeTruthy();
    expect(screen.getByText(interruptionTitle)).toBeTruthy();
    expect(screen.getByText(recovery)).toBeTruthy();
    expect(container.querySelectorAll(".guardian-warning-body p")).toHaveLength(1);
    expect(screen.queryAllByRole("button")).toHaveLength(0);
  });

  it.each<[GuardianAction, string]>([
    [assessment().action, "已阻止一条命令"],
    [{ type: "execve", program: "/bin/pwd", argv: ["pwd"] }, "已阻止一条命令"],
    [{ type: "write_stdin", approval_id: "request", process_id: "process", stdin: "input", cwd: "C:/workspace" }, "已阻止终端输入"],
    [{ type: "apply_patch", cwd: "C:/workspace", files: ["source.ts"] }, "已阻止一次文件编辑"],
    [{ type: "request_permissions", permissions: {} }, "已阻止一次权限请求"],
    [{ type: "network_access", target: "https://example.test:443", host: "example.test", port: 443, protocol: "https" }, "已阻止对 example.test 的网络访问"],
    [{ type: "mcp_tool_call", server: "docs", tool_name: "fetch_sql_urls", tool_title: " Look up records " }, "已阻止“Look up records”"],
    [{ type: "mcp_tool_call", server: "docs", tool_name: "fetch_sql_urls", tool_title: "  " }, "已阻止“Fetch SQL URLs”"],
  ])("shows the interruption summary for the blocked action %j and omits blank rationale", (action, summary) => {
    const { container } = render(<GuardianWarningCell cell={{ kind: "guardian_warning", id: "warning", createdAt: 1000,
      latestDenial: assessment({ status: "denied", action, rationale: " \n\t " }) }} />);
    expect([...container.querySelectorAll(".guardian-warning-body p")].map(row => row.textContent)).toEqual([summary, recovery]);
  });

  it("uses genuine declined command receipt and never calls refusal instructions shell stdout", () => {
    const review = assessment({ status: "denied", rationale: "Original reason" });
    const blocks: ContentBlock[] = [{ type: "tool_call", record: { id: "call", name: "run_command", args: { command: "pwd" }, status: "blocked",
      startedAt: 1000, errorKind: "approval_rejected", outputPreview: "Model-facing rejection instructions" } },
    { type: "guardian_assessment", review: { ...review, target_item_id: "call" } }];
    const command = projectMessagesToTurns([message(blocks)], true)[0].committedCells[0];
    expect(command.kind).toBe("exec");
    if (command.kind !== "exec") throw new Error("Expected real exec target");
    render(<ExecCell cell={command} />);
    fireEvent.click(screen.getByRole("button", { name: /命令被自动审核拒绝/ }));
    expect(screen.getByText("被拒绝的原因")).toBeTruthy();
    expect(screen.getByText("Original reason")).toBeTruthy();
    expect(screen.queryByText("Model-facing rejection instructions")).toBeNull();
    expect(screen.queryByText(/退出代码/)).toBeNull();
  });

  it("groups in-progress reviews and leaves denied/timed-out/aborted reviews standalone", () => {
    const exec = { kind: "exec" as const, id: "exec", command: "pwd", status: "success" as const, stdoutPreview: [], stderrPreview: [], collapsed: true, createdAt: 1000, segment: 0 };
    const { container, rerender } = render(<AgentTimeline cells={[exec, cell(assessment())]} renderCell={({ cell: item }) => <div key={item.id}>{item.id}</div>} isRunning />);
    expect(container.querySelectorAll('section[data-group-kind="work"]')).toHaveLength(1);
    for (const status of ["denied", "timed_out", "aborted"] as const) {
      rerender(<AgentTimeline cells={[exec, cell(assessment({ status }))]} renderCell={({ cell: item }) => <div key={item.id}>{item.id}</div>} />);
      expect(container.querySelectorAll('section[data-group-kind="work"]')).toHaveLength(0);
      expect(screen.getByText("review")).toBeTruthy();
    }
  });
});

describe("Guardian interruption from live and stored messages", () => {
  const scope = { conversation_id: "guardian-stream", message_id: "guardian-answer", turn_id: "turn" };
  const buffer = { push: vi.fn(), flush: vi.fn(), destroy: vi.fn() };
  const rows = () => useAppStore.getState().messages;
  const turns = () => projectMessagesToTurns(rows(), useAppStore.getState().isStreaming);
  let previous: ReturnType<typeof useAppStore.getState>;

  beforeEach(() => {
    previous = useAppStore.getState();
    useAppStore.setState({ conversationId: scope.conversation_id, messages: [{ ...message(), id: scope.message_id }],
      conversationMessages: {}, conversationStreaming: { [scope.conversation_id]: true }, isStreaming: true,
      sideChats: {}, agentProgress: [], conversationAgentStates: {}, inspectorEntries: [],
      pendingConversationSwitchId: null, pendingConversationCreateId: null });
    const review = normalizeInboundServerEvent({ ...event({ status: "denied", completed_at_ms: 2000, rationale: "Original denial" }), ...scope });
    expect(review?.type).toBe("guardian_assessment");
    if (review?.type === "guardian_assessment") expect(handleGuardianEvent(review)).toBe(true);
  });

  afterEach(() => useAppStore.setState(previous, true));

  it.each([
    { sealFirst: false, field: "turn_error", error: { codex_error_info: "too_many_denials", message: "Review limit reached" } },
    { sealFirst: true, field: "turnError", error: { codexErrorInfo: "tooManyDenials", message: "Review limit reached" } },
  ])("retains $field at terminal receipt and after cold hydration (runtime sealed first: $sealFirst)", ({ sealFirst, field, error }) => {
    expect(turns()[0].guardianInterruption).toBeUndefined();
    if (sealFirst) {
      const completion = normalizeInboundServerEvent({ type: "agent.run.completed", ...scope, role: "main", run_id: "turn", status: "cancelled" });
      expect(completion).not.toBeNull();
      expect(handleRuntimeEvent(completion!, scope.conversation_id)).toBe(true);
      expect(rows()[0].terminalStatus).toBe("interrupted");
      expect(turns()[0].guardianInterruption).toBeUndefined();
    }
    const done = normalizeInboundServerEvent({ type: "done", ...scope, status: "cancelled", usage: {}, [field]: error });
    expect(done).not.toBeNull();
    expect(handleChatStreamEvent(done!, scope.conversation_id, { textStreamBuffer: buffer })).toBe(true);
    const [liveAssistant] = rows();
    const [liveTurn] = turns();
    expect(liveAssistant).toMatchObject({ isStreaming: false, terminalStatus: "interrupted", turnError: { message: "Review limit reached" } });
    expect(liveTurn.guardianInterruption?.latestDenial).toMatchObject({ rationale: "Original denial" });
    const historical = hydrateMessages([{ id: scope.message_id, role: "assistant", turn_id: scope.turn_id, timestamp: 1000,
      terminal_status: "interrupted", blocks: liveAssistant.blocks, [field]: error }]);
    expect(historical[0].turnError).toEqual(liveAssistant.turnError);
    const [coldTurn] = projectMessagesToTurns(historical, false);
    expect(coldTurn.guardianInterruption?.latestDenial).toEqual(liveTurn.guardianInterruption?.latestDenial);
    const view = render(<ChatTurn turn={liveTurn} conversationId={scope.conversation_id} />);
    expect(screen.getByText(interruptionTitle)).toBeTruthy();
    expect(screen.getByText("Original denial")).toBeTruthy();
    const liveWarning = view.container.querySelector(".guardian-warning-cell")?.textContent;
    view.rerender(<ChatTurn turn={coldTurn} conversationId={scope.conversation_id} />);
    expect(view.container.querySelector(".guardian-warning-cell")?.textContent).toBe(liveWarning);
  });

  it("requires an interrupted terminal status when there is only a structured error", () => {
    const turnError = { message: "Review limit reached", codexErrorInfo: "tooManyDenials" };
    const pending = { ...rows()[0], turnError };
    useAppStore.setState({ messages: [pending] });
    expect(turns()[0].guardianInterruption).toBeUndefined();
    useAppStore.setState({ messages: [{ ...pending, isStreaming: false, terminalStatus: "failed" }], isStreaming: false });
    expect(turns()[0].guardianInterruption).toBeUndefined();
  });

  it("rehydrates an explicit interruption event without requiring a transport error", () => {
    const warning = normalizeInboundServerEvent({ type: "guardian_warning", ...scope, message: interruption.message, interruption: true });
    expect(warning?.type).toBe("guardian_warning");
    if (warning?.type === "guardian_warning") expect(handleGuardianEvent(warning)).toBe(true);
    const [live] = turns();
    expect(live.guardianInterruption?.latestDenial).toMatchObject({ rationale: "Original denial" });
    const historical = hydrateMessages([{ id: scope.message_id, role: "assistant", turn_id: scope.turn_id, timestamp: 1000,
      terminal_status: "interrupted", blocks: rows()[0].blocks }]);
    expect(projectMessagesToTurns(historical, false)[0].guardianInterruption?.latestDenial).toEqual(live.guardianInterruption?.latestDenial);
  });
});
