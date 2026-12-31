/* @vitest-environment jsdom */
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { ThreadHandoffInlineProgress } from "./ThreadHandoffInlineProgress";
import { clearBackgroundHandoffTask, setBackgroundHandoffTask } from "../lib/thread-handoff-state";

afterEach(() => {
  cleanup();
  clearBackgroundHandoffTask("conv-inline");
});

it("renders the Codex inline handoff progress row and steps for each status", () => {
  act(() => setBackgroundHandoffTask({
    conversationId: "conv-inline",
    taskName: "Task A",
    target: "worktree",
    status: "running",
    steps: [
      { id: "preflight", label: "校验 Git 状态与工作区指纹", status: "done" },
      { id: "bind", label: "Moving chat to worktree", status: "active" },
    ],
    updatedAt: 1,
  }));
  const { rerender, container } = render(<ThreadHandoffInlineProgress conversationId="conv-inline" />);
  expect(screen.getByTestId("thread-handoff-inline-progress").getAttribute("data-status")).toBe("running");
  expect(screen.getByText("正在转交给 工作树")).toBeTruthy();
  expect(screen.getByText("Moving chat to worktree")).toBeTruthy();
  expect(screen.getByText("执行中…")).toBeTruthy();
  expect(screen.getByText("已完成")).toBeTruthy();

  act(() => setBackgroundHandoffTask({
    conversationId: "conv-inline",
    taskName: "Task A",
    target: "local",
    status: "completed",
    steps: [],
    updatedAt: 2,
  }));
  rerender(<ThreadHandoffInlineProgress conversationId="conv-inline" />);
  expect(screen.getByText("已转交给 本地")).toBeTruthy();

  act(() => setBackgroundHandoffTask({
    conversationId: "conv-inline",
    taskName: "Task A",
    target: "worktree",
    status: "failed",
    steps: [],
    updatedAt: 3,
  }));
  rerender(<ThreadHandoffInlineProgress conversationId="conv-inline" />);
  expect(screen.getByText("未能移交给 工作树")).toBeTruthy();
  expect(screen.getByTestId("thread-handoff-inline-progress").getAttribute("data-status")).toBe("failed");

  rerender(<ThreadHandoffInlineProgress conversationId="other-owner" />);
  expect(container.textContent).toBe("");
});
