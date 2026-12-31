/* @vitest-environment jsdom */
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAppStore } from "../stores";
import { projectMessagesToTurns } from "./chat-surface-state";
import { CollaborationCell } from "./cells/CollaborationCell";
import type { CollaborationCellState } from "./cells/cell-types";
import type { ChatMessage } from "../stores/types";
import type { ToolCallRecord } from "../lib/tool-call-reducer";

vi.hoisted(() => Object.defineProperty(globalThis, "matchMedia", { configurable: true,
  value: (query: string) => ({ matches: query.includes("prefers-reduced-motion"), addEventListener() {}, removeEventListener() {} }) }));
vi.mock("../protocol/ws-outbox", () => ({ sendClientCommand: vi.fn(() => true) }));
vi.mock("../overlays/ToastContainer", () => ({ pushToast: vi.fn() }));

const toolMessage = (record: ToolCallRecord): ChatMessage => ({
  id: `message-${record.id}`, role: "assistant", content: "", artifacts: [], timestamp: 1,
  blocks: [{ type: "tool_call", record }],
});

const project = (record: ToolCallRecord): CollaborationCellState => {
  const turn = projectMessagesToTurns([toolMessage(record)], false)[0];
  const cell = turn.committedCells.find((item) => item.kind === "collaboration");
  if (!cell || cell.kind !== "collaboration") throw new Error(`expected collaboration cell for ${record.name}`);
  return cell;
};

beforeEach(() => {
  useAppStore.setState({ conversationId: "owner", workingDirectory: "C:/workspace", subagents: [] });
});
afterEach(cleanup);

it("projects resume_agent success with Codex header and row copy", () => {
  const cell = project({ id: "resume", name: "resume_agent", args: { id: "child-id" }, recipientId: "child-id",
    status: "success", startedAt: 1, finishedAt: 2 });
  expect(cell).toMatchObject({ action: "resumed", codexAction: "resumeAgent", codexStatus: "completed",
    entries: [{ agentId: "child-id" }] });
  useAppStore.setState({ subagents: [{ id: "child-id", teammateName: "Review", role: "subagent", status: "completed" }] });
  const { container } = render(<CollaborationCell cell={cell} conversationId="owner" />);
  expect(screen.getByTestId("multi-agent-action-header").textContent).toBe("已恢复1 个智能体");
  expect(container.querySelector(".collaboration-delegated-row")?.textContent).toBe("已恢复 Review");
});

it("projects list_agents receipts into rows with Codex agent states", () => {
  const outputPreview = JSON.stringify({ agents: [
    { agent_name: "/root", agent_status: "running" },
    { agent_name: "/root/review", agent_status: "completed" },
    { agent_name: "/root/worker", agent_status: "interrupted" },
  ] });
  const cell = project({ id: "list", name: "list_agents", args: {}, status: "success", startedAt: 1, finishedAt: 2, outputPreview });
  expect(cell).toMatchObject({ action: "listed", codexAction: "listAgents", codexStatus: "completed" });
  expect(cell.entries).toEqual([
    expect.objectContaining({ agentId: "/root/review", agentCodexState: "completed" }),
    expect.objectContaining({ agentId: "/root/worker", agentCodexState: "interrupted" }),
  ]);
  const { container } = render(<CollaborationCell cell={cell} conversationId="owner" />);
  expect(screen.getByTestId("multi-agent-action-header").textContent).toBe("挂牌2 个智能体");
  const rows = [...container.querySelectorAll(".collaboration-delegated-row")].map((row) => row.textContent);
  expect(rows).toEqual(["挂牌 Review (已完成)", "挂牌 Worker (已中断)"]);
});

it("projects wait_agent receipts that name receivers and leaves empty waits silent", () => {
  const cell = project({ id: "wait", name: "wait_agent", args: { timeout_ms: 30000 }, recipientIds: ["child-id"],
    status: "success", startedAt: 1, finishedAt: 2 });
  expect(cell).toMatchObject({ action: "waited", codexAction: "wait", codexStatus: "completed",
    entries: [{ agentId: "child-id" }] });
  const { container } = render(<CollaborationCell cell={cell} conversationId="owner" />);
  expect(screen.getByTestId("multi-agent-action-header").textContent).toBe("已等待1 个智能体");
  expect(container.querySelector(".collaboration-delegated-row")?.textContent).toBe("已等待 child-id");

  const empty = projectMessagesToTurns([toolMessage({ id: "wait-empty", name: "wait_agent", args: { timeout_ms: 30000 },
    status: "success", startedAt: 1, finishedAt: 2 })], false)[0];
  expect(empty.committedCells).toEqual([]);
});

it("keeps failed resume/list records as ordinary activity and annotates existing cells", () => {
  const failed = projectMessagesToTurns([toolMessage({ id: "resume-failed", name: "resume_agent", args: { id: "child-id" },
    status: "failed", startedAt: 1, finishedAt: 2, outputPreview: "Agent not found: child-id" })], false)[0];
  expect(failed.committedCells.some((cell) => cell.kind === "collaboration")).toBe(false);
  expect(failed.committedCells[0]).toMatchObject({ kind: "activity" });

  const sent = project({ id: "send", name: "send_message", args: { target: "child-id", message: "Private" },
    recipientId: "child-id", status: "success", startedAt: 1, finishedAt: 2 });
  expect(sent).toMatchObject({ action: "sent_message", codexAction: "sendMessage", codexStatus: "completed" });
});
