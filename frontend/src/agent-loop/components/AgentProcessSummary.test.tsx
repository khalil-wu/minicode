/* @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentProcessSummary } from "./AgentProcessSummary";
import { projectChatTurnToAgentLoop } from "../projection/project-turn";
import { projectMessagesToTurns } from "../../chat/chat-surface-state";
import { clearLocallyInterruptedTurnsForTests, markTurnLocallyInterrupted } from "../../chat/local-interrupted-turns";
import type { ChatMessage } from "../../stores/types";
import { LanguageProvider } from "../../i18n";

afterEach(() => { cleanup(); vi.useRealTimers(); clearLocallyInterruptedTurnsForTests(); });

describe("AgentProcessSummary", () => {
  it("updates real elapsed time while running and switches to settled worked copy at completion", () => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    const props = { processExpanded: true, hasTimelineItems: true, startedAt: 53_000, onToggle: () => undefined };
    const view = render(<AgentProcessSummary {...props} status="running" durationMs={null} />);
    expect(screen.getByText("处理中，已用时 47秒")).toBeTruthy();
    expect(view.container.querySelector('[data-running="true"]')).toBeNull();
    act(() => vi.advanceTimersByTime(1000));
    expect(screen.getByText("处理中，已用时 48秒")).toBeTruthy();
    view.rerender(<AgentProcessSummary {...props} status="completed" durationMs={48_000} />);
    act(() => vi.advanceTimersByTime(5000));
    expect(screen.getByText("用时 48秒")).toBeTruthy();
  });

  it("shows only completed state and elapsed seconds in the settled heading", () => {
    render(
      <AgentProcessSummary
        status="completed"
        processExpanded={false}
        hasTimelineItems
        durationMs={26_000}
        onToggle={() => undefined}
      />,
    );

    expect(screen.getByText("用时 26秒")).toBeTruthy();
    expect(screen.queryByText(/个工具|个失败|输入|输出|推理/)).toBeNull();
  });

  it.each(["completed", "failed", "stopped"] as const)(
    "formats %s milliseconds as floored whole seconds without inventing a missing duration",
    (status) => {
      const props = { status, processExpanded: false, hasTimelineItems: false, onToggle: () => undefined };
      const view = render(<AgentProcessSummary {...props} durationMs={null} />);
      const noDurationLabel = status === "stopped" ? "你已停止" : status === "failed" ? "处理失败" : "已完成";
      expect(screen.getByRole("status", { name: noDurationLabel })).toBeTruthy();

      for (const [durationMs, seconds] of [[0, 0], [196, 0], [950, 0], [1000, 1], [1950, 1]]) {
        view.rerender(<AgentProcessSummary {...props} durationMs={durationMs} />);
        const label = status === "stopped" ? `你已停止，已用时 ${seconds}秒` : `用时 ${seconds}秒`;
        expect(screen.getByRole("status", { name: label })).toBeTruthy();
      }

      for (const durationMs of [null, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
        view.rerender(<AgentProcessSummary {...props} durationMs={durationMs} />);
        expect(screen.getByRole("status", { name: noDurationLabel })).toBeTruthy();
        expect(screen.queryByText(/0秒/)).toBeNull();
      }
    },
  );

  it.each(["zh-CN", "en-US"] as const)(
    "uses the source narrow duration units and zero-unit trimming in %s",
    (locale) => {
      // Expected values come from executing current desktop module F9dY.C
      // through waM8's underOneSecond: zero / trimZeroUnits: true options.
      const samples = [
        [59_999, "59秒", "59s"],
        [60_000, "1分钟", "1m"],
        [61_000, "1分钟 1秒", "1m 1s"],
        [3_599_999, "59分钟 59秒", "59m 59s"],
        [3_600_000, "1小时", "1h"],
        [3_601_000, "1小时 1秒", "1h 1s"],
        [3_661_000, "1小时 1分钟 1秒", "1h 1m 1s"],
        [86_399_999, "23小时 59分钟 59秒", "23h 59m 59s"],
        [86_400_000, "1天", "1d"],
        [90_061_000, "1天 1小时 1分钟 1秒", "1d 1h 1m 1s"],
      ] as const;
      const summary = (durationMs: number) => <LanguageProvider locale={locale}>
        <AgentProcessSummary status="completed" processExpanded={false} hasTimelineItems={false}
          durationMs={durationMs} onToggle={() => undefined} />
      </LanguageProvider>;
      const view = render(summary(0));
      for (const [durationMs, chinese, english] of samples) {
        view.rerender(summary(durationMs));
        expect(screen.getByRole("status", { name: locale === "zh-CN" ? `用时 ${chinese}` : `Worked for ${english}` })).toBeTruthy();
      }
    },
  );

  it("waits for a live start time and a full elapsed second, then freezes whole seconds at completion", () => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    const props = { processExpanded: true, hasTimelineItems: true, onToggle: () => undefined };
    const view = render(<AgentProcessSummary {...props} status="running" durationMs={47_000} />);
    const status = view.container.querySelector('[data-status="running"]');
    expect(status?.getAttribute("data-running")).toBe("true");
    expect(screen.getByText("处理中")).toBeTruthy();
    expect(vi.getTimerCount()).toBe(0);
    for (const startedAt of [Number.NaN, Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY]) {
      view.rerender(<AgentProcessSummary {...props} status="running" durationMs={47_000} startedAt={startedAt} />);
      expect(screen.getByText("处理中")).toBeTruthy();
      expect(vi.getTimerCount()).toBe(0);
    }
    act(() => vi.advanceTimersByTime(2_000));
    view.rerender(<AgentProcessSummary {...props} status="running" durationMs={47_000} startedAt={101_050} />);
    expect(screen.getByText("处理中")).toBeTruthy();
    expect(screen.queryByText(/不到|0秒|0\.9|47秒/)).toBeNull();
    act(() => vi.advanceTimersByTime(1000));
    expect(screen.getByText("处理中，已用时 1秒")).toBeTruthy();
    expect(status?.hasAttribute("data-running")).toBe(false);
    view.rerender(<AgentProcessSummary {...props} status="completed" durationMs={1_950} />);
    expect(vi.getTimerCount()).toBe(0);
    act(() => vi.advanceTimersByTime(5000));
    expect(screen.getByText("用时 1秒")).toBeTruthy();
    view.rerender(<AgentProcessSummary {...props} status="completed" durationMs={950} />);
    expect(screen.getByText("用时 0秒")).toBeTruthy();
    expect(screen.queryByText(/不到|已完成/)).toBeNull();
  });

  it("shows the live elapsed label at exactly one second", () => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    render(<AgentProcessSummary status="running" processExpanded={false} hasTimelineItems={false}
      durationMs={null} startedAt={99_000} onToggle={() => undefined} />);
    expect(screen.getByRole("status", { name: "处理中，已用时 1秒" })).toBeTruthy();
  });

  it("shows Codex-aligned plain stopped wording without an alert icon", () => {
    const { container, rerender } = render(
      <AgentProcessSummary
        status="stopped"
        processExpanded={false}
        hasTimelineItems={false}
        durationMs={null}
        onToggle={() => undefined}
      />,
    );
    expect(screen.getByText("你已停止")).toBeTruthy();
    expect(container.querySelector(".agent-loop-process-summary-icon")).toBeNull();
    rerender(
      <AgentProcessSummary
        status="stopped"
        processExpanded={false}
        hasTimelineItems={false}
        durationMs={5_000}
        onToggle={() => undefined}
      />,
    );
    expect(screen.getByText("你已停止，已用时 5秒")).toBeTruthy();
    rerender(<AgentProcessSummary status="stopped" processExpanded={false} hasTimelineItems={false}
      durationMs={196} onToggle={() => undefined} />);
    expect(screen.getByRole("status", { name: "你已停止，已用时 0秒" })).toBeTruthy();
    rerender(<AgentProcessSummary status="stopped" processExpanded={false} hasTimelineItems={false}
      durationMs={-1} onToggle={() => undefined} />);
    expect(screen.getByRole("status", { name: "你已停止" })).toBeTruthy();
  });

  it("shows only the animated processing status when no activity has arrived", () => {
    const onToggle = vi.fn();
    const { container } = render(
      <AgentProcessSummary
        status="running"
        processExpanded={false}
        hasTimelineItems={false}
        durationMs={null}
        onToggle={onToggle}
      />,
    );

    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.getByRole("status", { name: "处理中" })).toBeTruthy();
    const processingStatus = container.querySelector(".agent-loop-process-summary-status");
    expect(processingStatus?.getAttribute("data-running")).toBe("true");
    expect(processingStatus?.querySelector(".agent-loop-process-summary-status-label")?.textContent)
      .toBe("处理中");
    expect(processingStatus?.querySelector(".agent-loop-process-summary-status-sheen"))
      .toBeNull();
    expect(container.querySelector(".agent-loop-thinking-spinner")).toBeNull();
    expect(container.querySelector(".agent-loop-process-summary-icon")).toBeNull();
    expect(screen.queryByText("正在连接模型")).toBeNull();
    expect(screen.queryByText("模型生成中")).toBeNull();
    expect(onToggle).not.toHaveBeenCalled();
  });

  it("lets the reader reopen running work before a final answer exists", () => {
    const onToggle = vi.fn();
    render(
      <AgentProcessSummary
        status="running"
        processExpanded={false}
        hasTimelineItems
        durationMs={null}
        onToggle={onToggle}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "展开处理步骤" }));
    expect(onToggle).toHaveBeenCalledOnce();
  });

  it("keeps the running heading compact above an expanded authoritative timeline", () => {
    const { container } = render(
      <AgentProcessSummary
        status="running"
        processExpanded
        hasTimelineItems
        durationMs={null}
        onToggle={() => undefined}
      />,
    );

    expect(container.querySelector(".agent-loop-process-summary-status-label")?.textContent)
      .toBe("处理中");
    expect(screen.queryByText(/个工具|个失败/)).toBeNull();
  });

  it("uses worked duration for failed turns while keeping crash-recovered partial wording distinct", () => {
    const view = render(
      <AgentProcessSummary
        status="failed"
        processExpanded={false}
        hasTimelineItems={false}
        durationMs={1_500}
        onToggle={() => undefined}
      />,
    );

    expect(screen.getByRole("status", { name: "用时 1秒" })).toBeTruthy();
    expect(screen.queryByText(/处理失败/)).toBeNull();
    expect(view.container.querySelector('.agent-loop-process-summary-status[data-status="failed"]')).toBeTruthy();
    expect(view.container.querySelector(".agent-loop-process-summary-icon")).toBeNull();
    expect(screen.queryByText(/已完成/)).toBeNull();

    view.rerender(
      <AgentProcessSummary
        status="failed"
        processExpanded={false}
        hasTimelineItems={false}
        durationMs={500}
        onToggle={() => undefined}
      />,
    );
    expect(screen.getByRole("status", { name: "用时 0秒" })).toBeTruthy();
    expect(screen.queryByText(/处理失败|已完成|你已停止/)).toBeNull();

    view.rerender(<AgentProcessSummary status="failed" processExpanded={false} hasTimelineItems={false}
      durationMs={null} onToggle={() => undefined} />);
    expect(screen.getByRole("status", { name: "处理失败" })).toBeTruthy();
    expect(screen.queryByText(/已完成|0秒|你已停止/)).toBeNull();

    view.rerender(<AgentProcessSummary status="failed" processExpanded={false} hasTimelineItems={false}
      durationMs={null} failureMessage="Network disconnected" onToggle={() => undefined} />);
    expect(screen.getByRole("status", { name: "Network disconnected" })).toBeTruthy();

    view.rerender(<AgentProcessSummary status="paused" processExpanded={false} hasTimelineItems
      durationMs={null} onToggle={() => undefined} />);
    const pausedBtn = screen.getByRole("button", { name: "展开处理步骤" });
    expect(pausedBtn.getAttribute("aria-describedby")).toBeTruthy();
    expect(screen.getByText("已暂停")).toBeTruthy();

    view.rerender(<AgentProcessSummary status="unknown" processExpanded={false} hasTimelineItems={false}
      durationMs={null} onToggle={() => undefined} />);
    expect(screen.getByRole("status", { name: "活动" })).toBeTruthy();

    view.rerender(
      <AgentProcessSummary
        status="partial"
        processExpanded={false}
        hasTimelineItems
        durationMs={138}
        onToggle={() => undefined}
      />,
    );
    expect(screen.getByRole("button", { name: "展开处理步骤" })).toBeTruthy();
    expect(screen.getByText("处理未完成")).toBeTruthy();
    expect(view.container.querySelector('.agent-loop-process-summary-status[data-status="partial"]')).toBeTruthy();
    expect(screen.queryByText(/已完成|你已停止/)).toBeNull();

    view.rerender(
      <AgentProcessSummary
        status="partial"
        processExpanded={true}
        hasTimelineItems
        durationMs={5_000}
        onToggle={() => undefined}
      />,
    );
    expect(screen.getByText("处理未完成（用时 5秒）")).toBeTruthy();
    expect(screen.queryByText(/已完成|你已停止/)).toBeNull();
  });

  it("maps crash-recovered partial and runtime_interrupted assistant messages to partial turn status distinct from manual stop", () => {
    const partialMessages: ChatMessage[] = [
      { id: "u-crash-1", role: "user", content: "Run crash check", artifacts: [], timestamp: 100 },
      {
        id: "a-crash-1",
        role: "assistant",
        content: "",
        artifacts: [],
        timestamp: 200,
        durationMs: 138,
        terminalStatus: "partial",
        terminationReason: "run_in_progress",
        blocks: [
          {
            type: "tool_call",
            record: { id: "call-1", name: "run_command", args: { command: "sleep 90" }, status: "partial", resultKind: "command" },
          },
          { type: "text", itemId: "iter:1:agent-message:1", content: "Partial output preserved", source: "model_final", status: "completed", isStreaming: false },
        ],
      },
    ];
    const [partialTurn] = projectMessagesToTurns(partialMessages, false, "/repo");
    expect(partialTurn.status).toBe("partial");
    expect(partialTurn.committedCells.some((cell) => cell.kind === "exec" && cell.status === "partial")).toBe(true);
    expect(partialTurn.finalAnswerCell?.markdownSource).toContain("Partial output preserved");

    const runtimeInterruptedMessages: ChatMessage[] = [
      { id: "u-crash-2", role: "user", content: "Second run", artifacts: [], timestamp: 300 },
      {
        id: "a-crash-2",
        role: "assistant",
        content: "",
        artifacts: [],
        timestamp: 400,
        durationMs: 250,
        terminalStatus: "interrupted",
        terminationReason: "runtime_interrupted",
        blocks: [],
      },
    ];
    const [interruptedCrashTurn] = projectMessagesToTurns(runtimeInterruptedMessages, false, "/repo");
    expect(interruptedCrashTurn.status).toBe("interrupted");
    expect(interruptedCrashTurn.interruptedByThisClient).toBe(false);
    expect(projectChatTurnToAgentLoop(interruptedCrashTurn).status).toBe("interrupted");

    const [remoteCancelTurn] = projectMessagesToTurns([
      { id: "u-stop", role: "user", content: "Manual stop", artifacts: [], timestamp: 500 },
      { id: "a-stop", role: "assistant", turnId: "turn-stop", content: "", artifacts: [], timestamp: 600, terminalStatus: "interrupted", terminationReason: "user_cancelled", blocks: [] },
    ], false, "/repo");
    expect(remoteCancelTurn.status).toBe("interrupted");
    expect(remoteCancelTurn.interruptedByThisClient).toBe(false);
    expect(projectChatTurnToAgentLoop(remoteCancelTurn).status).toBe("interrupted");

    markTurnLocallyInterrupted("turn-stop", "a-stop");
    const [manualStopTurn] = projectMessagesToTurns([
      { id: "u-stop", role: "user", content: "Manual stop", artifacts: [], timestamp: 500 },
      { id: "a-stop", role: "assistant", turnId: "turn-stop", content: "", artifacts: [], timestamp: 600, terminalStatus: "interrupted", terminationReason: "user_cancelled", blocks: [] },
    ], false, "/repo");
    expect(manualStopTurn.status).toBe("interrupted");
    expect(manualStopTurn.interruptedByThisClient).toBe(true);
    expect(projectChatTurnToAgentLoop(manualStopTurn).status).toBe("stopped");
  });
});
