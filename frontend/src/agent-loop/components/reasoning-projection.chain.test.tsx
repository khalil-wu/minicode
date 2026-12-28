/* @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AgentTurn, type RenderAgentCell } from "./AgentTurn";
import { projectChatTurnToAgentLoop } from "../projection/project-turn";
import { projectMessagesToTurns } from "../../chat/chat-surface-state";
import { ThinkingCell } from "../../chat/cells/ThinkingCell";
import { useAppStore } from "../../stores";
import type { ChatMessage } from "../../stores/types";

const previousReducedMotion = useAppStore.getState().reducedMotion;
beforeEach(() => {
  useAppStore.setState({ reducedMotion: true });
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); useAppStore.setState({ reducedMotion: previousReducedMotion }); });

const message: ChatMessage = {
  id: "news-assistant", role: "assistant", content: "", timestamp: 1000, artifacts: [], terminalStatus: "interrupted",
  blocks: [
    { type: "thinking", content: "**Preparing source check**", source: "provider", visibility: "timeline", providerReasoningType: "reasoning_summary_text" },
    { type: "thinking", content: "**Checking source dates**", source: "provider", visibility: "timeline", providerReasoningType: "reasoning_summary_text" },
    { type: "process", id: "commentary", itemKind: "process_text", content: "I will check the sources. 我会核对来源。", source: "commentary", status: "completed", timestamp: 1100 },
  ],
};
const renderCell: RenderAgentCell = ({ cell, key, className }) => <div key={key} className={className}>
  {cell.kind === "thinking" ? <ThinkingCell cell={cell} /> : cell.kind === "exec" ? cell.command : cell.kind}
</div>;
const project = (value: ChatMessage, streaming = false) => projectChatTurnToAgentLoop(projectMessagesToTurns([value], streaming)[0]);

it.each(["interrupted", "failed", "completed"] as const)("retains summary records without turning them into %s process paragraphs", (terminalStatus) => {
  const turn = project({ ...message, terminalStatus });
  expect(turn.processCells.filter(cell => cell.kind === "thinking" && cell.providerReasoningType === "reasoning_summary_text")).toHaveLength(2);
  const { container } = render(<AgentTurn turn={turn} renderCell={renderCell} />);
  expect(screen.getByText(/I will check the sources/)).toBeTruthy();
  expect(container.querySelector(".thinking-cell-summary")).toBeNull();
  expect(screen.queryByText("Checking source dates")).toBeNull();
  if (terminalStatus === "completed") {
    fireEvent.click(screen.getByRole("button", { name: "收起处理步骤" }));
    fireEvent.click(screen.getByRole("button", { name: "展开处理步骤" }));
    expect(container.querySelector(".thinking-cell-summary")).toBeNull();
    expect(screen.getByText(/I will check the sources/)).toBeTruthy();
  } else {
    expect(screen.queryByRole("button", { name: "收起处理步骤" })).toBeNull();
    if (terminalStatus === "interrupted") {
      expect(screen.getByRole("status", { name: "处理已中断" })).toBeTruthy();
    }
  }
});

it("does not reserve a work row for an interruption with no visible work", () => {
  const turn = project({ ...message, blocks: [], durationMs: 1_500 });
  const { container } = render(<AgentTurn turn={turn} renderCell={renderCell} />);
  expect(screen.getByRole("status", { name: "已中断（用时 1秒）" }).classList.contains("sr-only")).toBe(true);
  expect(container.querySelector('[data-zone="work"]')).toBeNull();
  expect(container.querySelector(".agent-loop-process-summary-wrap")).toBeNull();
});

it("uses the latest summary once as a live status and removes it when interrupted", () => {
  const running = project({ ...message, terminalStatus: undefined, isStreaming: true,
    blocks: [...message.blocks!, { type: "thinking", content: "**Verifying references**", source: "provider", visibility: "timeline", providerReasoningType: "reasoning_summary_text" }] }, true);
  const { container, rerender } = render(<AgentTurn turn={running} renderCell={renderCell} />);
  const status = screen.getByRole("status");
  expect(status.classList.contains("agent-loop-thinking-status")).toBe(true);
  expect(within(status).getByText("Verifying references", { selector: ".process-shimmer" })).toBeTruthy();
  expect(screen.getAllByText("Verifying references", { selector: ".process-shimmer" })).toHaveLength(1);
  expect(status.querySelector(".process-shimmer-sweep")?.getAttribute("aria-hidden")).toBe("true");
  expect(container.querySelector(".thinking-cell-summary")).toBeNull();
  expect(screen.queryByText("Checking source dates")).toBeNull();
  rerender(<AgentTurn turn={{ ...running, status: "stopped" }} renderCell={renderCell} />);
  expect(screen.queryByText("Verifying references")).toBeNull();
  expect(screen.getByText(/I will check the sources/)).toBeTruthy();
});

it("uses the work group's status owner between tool completion and the next model response", () => {
  const turn = projectChatTurnToAgentLoop({ id: "working", status: "streaming", userCell: null, activeCell: null, finalAnswerCell: null,
    committedCells: [
      { kind: "exec", id: "read", command: "cat source.txt", status: "success", stdoutPreview: ["source evidence"], stderrPreview: [], collapsed: true, createdAt: 1, segment: 0, segmentClosed: false },
      { kind: "thinking", id: "summary", content: "**Checking dates**", source: "provider", providerReasoningType: "reasoning_summary_text", isStreaming: true, createdAt: 2 },
    ] });
  const { container } = render(<AgentTurn turn={turn} renderCell={renderCell} />);
  const group = screen.getByRole("button", { name: "Checking dates" });
  expect(within(group).getByText("Checking dates", { selector: ".process-shimmer" })).toBeTruthy();
  expect(screen.getAllByText("Checking dates", { selector: ".process-shimmer" })).toHaveLength(1);
  expect(group.querySelector(".process-shimmer-sweep")?.getAttribute("aria-hidden")).toBe("true");
  expect(container.querySelector(".agent-loop-thinking-status")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Checking dates" }));
  expect(screen.getByText("cat source.txt")).toBeTruthy();
  expect(container.querySelector(".thinking-cell-summary")).toBeNull();
});
