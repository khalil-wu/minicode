/* @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type React from "react";
import type { AgentLoopProcessCell } from "../projection/project-turn";
import {
  AgentTimeline,
  WorkedDurationDivider,
  isContextCompactionCell,
  timelineOwnsLiveStatus,
} from "./AgentTimeline";
import { AgentProcessSummary } from "./AgentProcessSummary";
import { LanguageProvider } from "../../i18n";
import { useAppStore } from "../../stores";

const previousReducedMotion = useAppStore.getState().reducedMotion;

beforeEach(() => {
  useAppStore.setState({ reducedMotion: true });
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query.includes("prefers-reduced-motion"),
    addEventListener() {},
    removeEventListener() {},
  }));
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  useAppStore.setState({ reducedMotion: previousReducedMotion });
});

const renderCell = ({ cell, key, className }: { cell: AgentLoopProcessCell; key?: React.Key; className?: string }) => (
  <div key={key} className={className} data-cell-id={cell.id}>
    {cell.kind === "status_notice"
      ? `${cell.title}: ${cell.message ?? ""}`
      : cell.kind === "context_compaction"
        ? `compaction:${cell.status}`
        : cell.kind === "exec"
          ? cell.command
          : cell.kind === "thinking"
            ? cell.content
            : cell.kind}
  </div>
);

describe("49173 Unth / X1Rl / slFZ WorkedDurationDivider & AgentProcessSummary", () => {
  it("renders worked/working/stopped/paused/unknown labels using 49173 message IDs", () => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    const onToggle = vi.fn();

    const view = render(
      <LanguageProvider locale="en-US">
        <WorkedDurationDivider status="worked" durationMs={12_000} isCollapsed={false} onToggle={onToggle} />
      </LanguageProvider>,
    );
    const button = view.container.querySelector("button[data-turn-disclosure-button]")!;
    expect(button).toBeTruthy();
    expect(button.getAttribute("aria-expanded")).toBe("true");
    expect(button.textContent).toBe("Worked for 12s");

    view.rerender(
      <LanguageProvider locale="en-US">
        <WorkedDurationDivider status="worked" durationMs={null} isCollapsed={true} onToggle={onToggle} />
      </LanguageProvider>,
    );
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(button.textContent).toBe("Worked");

    view.rerender(
      <LanguageProvider locale="en-US">
        <WorkedDurationDivider status="working" startedAt={95_000} isCollapsed={false} onToggle={onToggle} />
      </LanguageProvider>,
    );
    expect(button.textContent).toBe("Working for 5s");
    act(() => vi.advanceTimersByTime(1000));
    expect(button.textContent).toBe("Working for 6s");

    view.rerender(
      <LanguageProvider locale="en-US">
        <WorkedDurationDivider status="working" isCollapsed={false} onToggle={onToggle} />
      </LanguageProvider>,
    );
    expect(button.textContent).toBe("Working");

    view.rerender(
      <LanguageProvider locale="en-US">
        <WorkedDurationDivider status="stopped" durationMs={4_000} isCollapsed={false} onToggle={onToggle} />
      </LanguageProvider>,
    );
    expect(button.textContent).toBe("You stopped after 4s");

    view.rerender(
      <LanguageProvider locale="en-US">
        <WorkedDurationDivider status="stopped" durationMs={null} isCollapsed={false} onToggle={onToggle} />
      </LanguageProvider>,
    );
    expect(button.textContent).toBe("You stopped");

    view.rerender(
      <LanguageProvider locale="en-US">
        <WorkedDurationDivider status="paused" isCollapsed={false} onToggle={onToggle} />
      </LanguageProvider>,
    );
    expect(button.textContent).toBe("Paused");

    view.rerender(
      <LanguageProvider locale="en-US">
        <WorkedDurationDivider status="unknown" isCollapsed={false} onToggle={onToggle} />
      </LanguageProvider>,
    );
    expect(button.textContent).toBe("Activity");

    view.rerender(
      <LanguageProvider locale="zh-CN">
        <WorkedDurationDivider status="worked" durationMs={12_000} isCollapsed={false} onToggle={onToggle} />
      </LanguageProvider>,
    );
    expect(button.textContent).toBe("用时 12秒");
  });

  it("surfaces denied action count badge & tooltip and flags denied-badge clicks while collapsed", () => {
    const onToggle = vi.fn();
    render(
      <LanguageProvider locale="en-US">
        <WorkedDurationDivider
          status="worked"
          durationMs={8_000}
          deniedActionCount={2}
          isCollapsed={true}
          onToggle={onToggle}
        />
      </LanguageProvider>,
    );
    const badge = screen.getByText("2 denied actions");
    expect(badge.closest("[data-denied-action-count]")?.getAttribute("title")).toBe(
      "Auto-review denied 2 actions. View the actions and why they were denied.",
    );
    fireEvent.click(badge);
    expect(onToggle).toHaveBeenCalledWith(true);

    const btn = screen.getByRole("button");
    fireEvent.click(btn);
    expect(onToggle).toHaveBeenLastCalledWith(false);
  });

  it("wraps AgentTimeline items in a collapsible worked-duration divider when requested", () => {
    const cells: AgentLoopProcessCell[] = [
      { kind: "exec", id: "cmd-1", command: "npm test", status: "success", stdoutPreview: [], stderrPreview: [], collapsed: true, createdAt: 1, segment: 1, segmentClosed: true },
    ];
    const { container } = render(
      <LanguageProvider locale="en-US">
        <AgentTimeline cells={cells} renderCell={renderCell} workedDurationMs={19_000} defaultWorkedCollapsed />
      </LanguageProvider>,
    );
    expect(screen.queryByText("npm test")).toBeNull();
    const toggle = container.querySelector("button[data-turn-disclosure-button]")!;
    expect(toggle.textContent).toBe("Worked for 19s");
    fireEvent.click(toggle);
    expect(screen.getByText("npm test")).toBeTruthy();
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
  });

  it("renders denied action badge and data-turn-disclosure-button in AgentProcessSummary", () => {
    const onToggle = vi.fn();
    render(
      <LanguageProvider locale="en-US">
        <AgentProcessSummary
          status="completed"
          processExpanded={false}
          hasTimelineItems
          durationMs={15_000}
          deniedActionCount={1}
          onToggle={onToggle}
        />
      </LanguageProvider>,
    );
    const button = screen.getByRole("button");
    expect(button.hasAttribute("data-turn-disclosure-button")).toBe(true);
    expect(button.getAttribute("data-has-denied-actions")).toBe("true");
    const badge = screen.getByText("1 denied action");
    expect(badge.closest("[data-denied-action-count]")?.getAttribute("title")).toBe(
      "Auto-review denied 1 action. View the action and why it was denied.",
    );
    fireEvent.click(button);
    expect(onToggle).toHaveBeenCalledOnce();
  });
});

describe("Structured compaction detection (no fragile text regex)", () => {
  it("recognizes context_compaction cells and canonical IDs without misclassifying arbitrary text", () => {
    const realCompaction: AgentLoopProcessCell = {
      kind: "context_compaction",
      id: "cc-1",
      status: "running",
      source: "auto",
      createdAt: 1,
    };
    const ordinaryMentioningCompact: AgentLoopProcessCell = {
      kind: "status_notice",
      id: "notice-ui-tip",
      tone: "info",
      title: "Layout preference",
      message: "Switched to compact view (非上下文压缩)",
      createdAt: 2,
    };
    const legacyCompactNotice: AgentLoopProcessCell = {
      kind: "status_notice",
      id: "compact",
      tone: "info",
      title: "上下文已自动压缩",
      message: "摘要已保存",
      createdAt: 3,
    };
    expect(isContextCompactionCell(realCompaction)).toBe(true);
    expect(isContextCompactionCell(ordinaryMentioningCompact)).toBe(false);
    expect(isContextCompactionCell(legacyCompactNotice)).toBe(true);
    expect(timelineOwnsLiveStatus([realCompaction], true)).toBe(true);
    expect(timelineOwnsLiveStatus([{ ...realCompaction, status: "completed" }], true)).toBe(false);

    render(<AgentTimeline cells={[realCompaction, ordinaryMentioningCompact]} renderCell={renderCell} isRunning />);
    expect(screen.getByText("compaction:running").closest(".agent-loop-timeline-group")).toBeNull();
    expect(screen.getByText(/Layout preference/)).toBeTruthy();
  });
});

describe("Scoped CSS (no inline style attributes) & reasoning/subagent localization", () => {
  it("uses scoped CSS classes instead of inline style attributes for reasoning captions and work disclosure", () => {
    const thinking: AgentLoopProcessCell = {
      kind: "thinking",
      id: "t-1",
      content: "Analyze timeline layout\nCheck disclosure styles",
      source: "reasoning",
      collapsible: true,
      durationMs: 5_000,
      createdAt: 1,
    };
    const cells: AgentLoopProcessCell[] = [
      thinking,
      { kind: "exec", id: "e-1", command: "ls", status: "success", stdoutPreview: [], stderrPreview: [], collapsed: true, createdAt: 2, segment: 1, segmentClosed: true },
      { kind: "exec", id: "e-2", command: "pwd", status: "success", stdoutPreview: [], stderrPreview: [], collapsed: true, createdAt: 3, segment: 1, segmentClosed: true },
    ];
    const { container } = render(
      <LanguageProvider locale="en-US">
        <AgentTimeline cells={cells} renderCell={renderCell} />
      </LanguageProvider>,
    );
    const caption = container.querySelector(".agent-loop-thinking-caption")!;
    expect(caption).toBeTruthy();
    expect(caption.textContent).toBe("Analyze timeline layout");
    expect(caption.getAttribute("style")).toBeNull();

    const reasoningSection = container.querySelector(".agent-loop-thinking-disclosure")!;
    expect(reasoningSection.getAttribute("data-reasoning-status")).toBe("completed");
    expect(reasoningSection.textContent).toContain("Thought for 5s");

    fireEvent.click(container.querySelector(".agent-loop-timeline-group-work button")!);
    const disclosure = container.querySelector(".agent-loop-timeline-group-disclosure")!;
    expect(disclosure.getAttribute("aria-hidden")).toBe("false");
    expect(disclosure.getAttribute("style")).toBeNull();
  });

  it("uses localized subagent completion aria labels in en-US", () => {
    const previous = useAppStore.getState();
    useAppStore.setState({
      conversationId: "sub-en-owner",
      subagents: [{ id: "sub-en", role: "explore", displayName: "Code reviewer", status: "done" }],
    });
    try {
      const cells: AgentLoopProcessCell[] = [
        {
          kind: "collaboration",
          id: "collab-en",
          action: "completed",
          status: "success",
          entries: [{ agentId: "sub-en", agentLabel: "Code reviewer" }],
          collapsed: false,
          createdAt: 1,
        },
      ];
      render(
        <LanguageProvider locale="en-US">
          <AgentTimeline cells={cells} renderCell={renderCell} />
        </LanguageProvider>,
      );
      expect(screen.getByRole("button", { name: "Open subagent: Code reviewer" })).toBeTruthy();
      expect(screen.getByText("Code reviewer").parentElement?.textContent).toBe("Code reviewer finished");
    } finally {
      useAppStore.setState(previous);
    }
  });
});
