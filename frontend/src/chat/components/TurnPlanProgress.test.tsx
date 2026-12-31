/* @vitest-environment jsdom */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Profiler } from "react";
import { useAppStore } from "../../stores";
import { TurnPlanProgress } from "./TurnPlanProgress";

describe("TurnPlanProgress", () => {
  beforeEach(() => {
    useAppStore.setState({
      plan: null,
      todos: [],
      subagents: [],
      messages: [],
      isStreaming: false,
      conversationId: null,
      gitChanges: { workingTree: [], staged: [], untracked: [], loading: false },
      turnDiffs: {},
    });
  });

  afterEach(() => {
    cleanup();
  });

  it("does not project todos or subagents into the MiniCode plan pill", () => {
    useAppStore.setState({
      isStreaming: true,
      todos: [{ id: "todo-1", content: "legacy", activeForm: "legacy", status: "in_progress" }],
      subagents: [{ id: "agent-1", role: "explore", status: "running", objective: "child work" }],
    });

    const { container } = render(<TurnPlanProgress />);

    expect(container.firstChild).toBeNull();
  });

  it("keeps the visible plan stable across 32 answer frames while publishing real plan changes", () => {
    useAppStore.setState({ conversationId: "plan-perf-owner", isStreaming: true,
      messages: [{ id: "plan-perf-answer", turnId: "plan-perf-turn", role: "assistant", content: "", timestamp: 1, isStreaming: true }],
      plan: { threadId: "plan-perf-owner", turnId: "plan-perf-turn", plan: [{ step: "Inspect", status: "in_progress" }] } });
    let commits = 0;
    render(<Profiler id="plan-performance" onRender={() => { commits += 1; }}><TurnPlanProgress /></Profiler>);
    commits = 0;
    for (let index = 0; index < 32; index++) act(() => {
      useAppStore.getState().appendAgentMessageDelta("plan-perf-text", ` frame-${index}`, "plan-perf-owner", "plan-perf-answer");
    });
    console.info("PERF", JSON.stringify({ scenario: "visible-turn-plan", frames: 32, planCommits: commits }));
    expect(commits).toBe(0);
    act(() => useAppStore.setState({ plan: { threadId: "plan-perf-owner", turnId: "plan-perf-turn",
      plan: [{ step: "Inspect", status: "completed" }] } }));
    expect(screen.getByRole("button", { name: "第 1 / 1 步" })).toBeTruthy();
  });

  it("renders the current-turn plan without projecting file diffs", () => {
    useAppStore.setState({
      conversationId: "conv-1",
      isStreaming: true,
      messages: [{
        id: "assistant-1",
        turnId: "turn-1",
        role: "assistant",
        content: "",
        blocks: [],
        artifacts: [],
        timestamp: 1,
        isStreaming: true,
      }],
      plan: {
        threadId: "conv-1",
        turnId: "turn-1",
        explanation: "Execution order changed after inspection",
        plan: [
          { step: "Inspect sources", status: "in_progress" },
          { step: "Apply fixes", status: "pending" },
          { step: "Verify", status: "pending" },
        ],
      },
    });

    render(<TurnPlanProgress />);

    const pill = screen.getByRole("button", { name: "第 1 / 3 步" });
    expect(pill).toBeTruthy();
    // Codex shows only the ring + Step X / Y in the pill; steps live in the tooltip.
    expect(screen.queryByText("Inspect sources")).toBeNull();

    fireEvent.click(pill);

    expect(screen.getByRole("tooltip", { name: "当前计划" })).toBeTruthy();
    expect(screen.getByText("Execution order changed after inspection")).toBeTruthy();
    expect(within(screen.getByRole("tooltip")).getByText("Inspect sources")).toBeTruthy();
    expect(screen.getByText("Apply fixes")).toBeTruthy();
    expect(screen.getByText("Verify")).toBeTruthy();
    act(() => useAppStore.setState({ plan: {
      threadId: "conv-1", turnId: "turn-1", plan: [
        { step: "Inspect sources", status: "completed" },
        { step: "Apply fixes", status: "in_progress" },
        { step: "Verify", status: "completed" },
      ],
    } }));
    expect(screen.getByRole("button", { name: "第 2 / 3 步" })).toBeTruthy();
    expect(screen.getByRole("tooltip")).toBeTruthy();
    act(() => useAppStore.setState({
      messages: [{ ...useAppStore.getState().messages[0], turnId: "turn-2" }],
      plan: { threadId: "conv-1", turnId: "turn-2", plan: [{ step: "New work", status: "in_progress" }] },
    }));
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("rejects a plan snapshot owned by another turn", () => {
    useAppStore.setState({
      conversationId: "conv-1",
      isStreaming: true,
      messages: [{
        id: "assistant-2",
        turnId: "turn-2",
        role: "assistant",
        content: "",
        blocks: [],
        artifacts: [],
        timestamp: 1,
        isStreaming: true,
      }],
      plan: {
        threadId: "conv-1",
        turnId: "turn-1",
        plan: [{ step: "Old work", status: "in_progress" }],
      },
    });

    const { container } = render(<TurnPlanProgress />);

    expect(container.firstChild).toBeNull();
  });

  it("marks expanded plan popover as a composer overlay and uses semantic z-index tokens across chat overlays (W6CSS-01)", () => {
    useAppStore.setState({
      conversationId: "conv-z",
      isStreaming: true,
      messages: [{ id: "m1", turnId: "turn-z", role: "assistant", content: "", timestamp: 1, isStreaming: true }],
      plan: { threadId: "conv-z", turnId: "turn-z", plan: [{ step: "Check z-index", status: "in_progress" }] },
    });
    render(<TurnPlanProgress />);
    fireEvent.click(screen.getByRole("button", { name: "第 1 / 1 步" }));
    const popover = screen.getByRole("tooltip", { name: "当前计划" });
    expect(popover.getAttribute("data-composer-overlay")).toBe("true");

    const turnPlanCss = readFileSync(resolve(process.cwd(), "src/chat/components/turn-plan-progress.css"), "utf8");
    expect(turnPlanCss).not.toMatch(/\.turn-plan-progress\s*\{[^}]*z-index:\s*var\(--z-content/);
    expect(turnPlanCss).toMatch(/\.turn-plan-popover\s*\{[^}]*z-index:\s*var\(--z-popover/);

    const threadNavCss = readFileSync(resolve(process.cwd(), "src/chat/thread-navigation.css"), "utf8");
    expect(threadNavCss).toMatch(/\.thread-navigation-preview\s*\{[^}]*z-index:\s*var\(--z-popover/);

    const visPromptCss = readFileSync(resolve(process.cwd(), "src/chat/visualizations/visualization-prompt.css"), "utf8");
    expect(visPromptCss).toMatch(/\.mc-visualization-link-popup\s*\{[^}]*z-index:\s*var\(--z-context-menu/);
  });

  it("layers Escape cleanly against IME, defaultPrevented, external inputs, and modal focus traps, and restores trigger focus", async () => {
    const { useFocusTrap } = await import("../../hooks/useFocusTrap");
    function ModalTrap() {
      const ref = useFocusTrap(true);
      return <div ref={ref} tabIndex={-1} role="dialog" aria-modal="true" aria-label="Mock modal"><button type="button">Modal btn</button></div>;
    }
    useAppStore.setState({
      conversationId: "conv-esc",
      isStreaming: true,
      messages: [{ id: "m-esc", turnId: "turn-esc", role: "assistant", content: "", timestamp: 1, isStreaming: true }],
      plan: { threadId: "conv-esc", turnId: "turn-esc", plan: [{ step: "Guard Escape", status: "in_progress" }] },
    });
    const view = render(<div><input aria-label="External input" /><TurnPlanProgress /></div>);
    const pill = screen.getByRole("button", { name: "第 1 / 1 步" });
    const ext = screen.getByLabelText("External input");
    fireEvent.click(pill);
    const popover = screen.getByRole("tooltip", { name: "当前计划" });

    // External editable input Escape does not close popover
    ext.focus();
    fireEvent.keyDown(ext, { key: "Escape" });
    expect(screen.getByRole("tooltip", { name: "当前计划" })).toBeTruthy();

    // IME composing Escape does not close popover
    pill.focus();
    fireEvent.keyDown(popover, { key: "Escape", isComposing: true });
    fireEvent.keyDown(popover, { key: "Escape", keyCode: 229 });
    expect(screen.getByRole("tooltip", { name: "当前计划" })).toBeTruthy();

    // defaultPrevented Escape does not close popover
    const prevented = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    prevented.preventDefault();
    act(() => { popover.dispatchEvent(prevented); });
    expect(screen.getByRole("tooltip", { name: "当前计划" })).toBeTruthy();

    // Active modal trap suppresses Escape
    view.rerender(<div><input aria-label="External input" /><TurnPlanProgress /><ModalTrap /></div>);
    fireEvent.keyDown(popover, { key: "Escape" });
    expect(screen.getByRole("tooltip", { name: "当前计划" })).toBeTruthy();

    // Without modal trap, Escape closes popover, prevents default, and restores focus to pill
    view.rerender(<div><input aria-label="External input" /><TurnPlanProgress /></div>);
    pill.focus();
    const esc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    act(() => { popover.dispatchEvent(esc); });
    expect(esc.defaultPrevented).toBe(true);
    expect(screen.queryByRole("tooltip", { name: "当前计划" })).toBeNull();
    await new Promise((r) => queueMicrotask(() => r(undefined)));
    expect(document.activeElement).toBe(pill);
  });

  it("renders the Codex completion ring and Step X / Y counter and opens the step list on hover", () => {
    useAppStore.setState({
      conversationId: "conv-ring",
      isStreaming: true,
      messages: [{ id: "m-ring", turnId: "turn-ring", role: "assistant", content: "", timestamp: 1, isStreaming: true }],
      plan: {
        threadId: "conv-ring",
        turnId: "turn-ring",
        plan: [
          { step: "Inspect", status: "pending" },
          { step: "Build", status: "in_progress" },
          { step: "Verify", status: "pending" },
        ],
      },
    });
    const { container } = render(<TurnPlanProgress />);
    const root = container.querySelector(".turn-plan-progress")!;
    expect(screen.getByRole("button", { name: "第 2 / 3 步" }).textContent).toContain("第 2 / 3 步");
    expect(container.querySelector(".turn-plan-ring")!.getAttribute("data-percent")).toBe("0");
    expect(screen.queryByText("Inspect")).toBeNull();

    // Hover opens the interactive tooltip immediately (Codex openDelay: 0).
    fireEvent.pointerEnter(root);
    const tooltip = screen.getByRole("tooltip", { name: "当前计划" });
    expect(tooltip.textContent).toContain("Inspect");
    expect(tooltip.textContent).toContain("Build");
    expect(tooltip.textContent).toContain("Verify");

    act(() => useAppStore.setState({ plan: {
      threadId: "conv-ring", turnId: "turn-ring", plan: [
        { step: "Inspect", status: "completed" },
        { step: "Build", status: "completed" },
        { step: "Verify", status: "in_progress" },
      ],
    } }));
    expect(screen.getByRole("button", { name: "第 3 / 3 步" })).toBeTruthy();
    expect(container.querySelector(".turn-plan-ring")!.getAttribute("data-percent")).toBe("67");

    act(() => useAppStore.setState({ plan: {
      threadId: "conv-ring", turnId: "turn-ring", plan: [
        { step: "Inspect", status: "completed" },
        { step: "Build", status: "completed" },
        { step: "Verify", status: "completed" },
      ],
    } }));
    expect(screen.getByRole("button", { name: "第 3 / 3 步" })).toBeTruthy();
    expect(container.querySelector(".turn-plan-ring")!.getAttribute("data-percent")).toBe("100");
  });
});
