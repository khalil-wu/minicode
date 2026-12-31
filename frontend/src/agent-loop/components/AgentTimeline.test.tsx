/* @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type React from "react";
import type { AgentLoopProcessCell } from "../projection/project-turn";
import { AgentTimeline } from "./AgentTimeline";
import { AgentTurn } from "./AgentTurn";
import { projectChatTurnToAgentLoop } from "../projection/project-turn";
import { StatusNoticeCell } from "../../chat/cells/StatusNoticeCell";
import { ExecCell } from "../../chat/cells/ExecCell";
import { GuardianReviewCell } from "../../chat/cells/GuardianReviewCell";
import type { GuardianAssessment } from "../../protocol/guardian-types";
import type { CommandAction } from "../../protocol/streaming-types";
import { LanguageProvider } from "../../i18n";
import { useAppStore } from "../../stores";
import { projectMessagesToTurns } from "../../chat/chat-surface-state";
import { ChatTurn } from "../../chat/components/ChatTurn";
import { hydrateMessages, type BackendTranscriptMessage } from "../../chat/transcript-hydration";
import { releaseConversationReadingState } from "../../chat/transcript-reading-state";
import { TranscriptSearchContext } from "../../chat/TranscriptSearchContext";
import * as renderKeys from "./render-keys";
import type { ChatMessage, ContentBlock } from "../../stores/types";
import { reduceToolCallResult, type ToolCallRecord } from "../../lib/tool-call-reducer";
import type { ToolResultEvent } from "../../protocol/events";
import { agentIdentity } from "../../lib/agent-identity";

const previousReducedMotion = useAppStore.getState().reducedMotion;
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); useAppStore.setState({ reducedMotion: previousReducedMotion }); });
beforeEach(() => {
  useAppStore.setState({ reducedMotion: true });
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("prefers-reduced-motion"), addEventListener() {}, removeEventListener() {} }));
});

const renderCell = ({ cell, key, className }: { cell: AgentLoopProcessCell; key?: React.Key; className?: string }) => (
  <div key={key} className={className}>
    {cell.kind === "exec" ? cell.command : cell.kind === "thinking" ? cell.content : cell.kind === "status_notice" ? cell.message : cell.kind}
  </div>
);

const exec = (id: string, command: string): AgentLoopProcessCell => ({
  kind: "exec",
  id,
  command,
  status: "success",
  stdoutPreview: [],
  stderrPreview: [],
  collapsed: true,
  createdAt: 1,
  segment: 2,
  segmentClosed: true,
});

const fileChange = (id: string): AgentLoopProcessCell => ({
  kind: "activity",
  id,
  activityKind: "fileChange",
  title: "Edit",
  status: "done",
  collapsed: true,
  startedAt: 1,
  segment: 2,
  segmentClosed: true,
});

const activity = (
  id: string,
  activityKind: "fileRead" | "workspaceList" | "workspaceSearch",
): AgentLoopProcessCell => ({
  kind: "activity",
  id,
  activityKind,
  title: id,
  status: "done",
  collapsed: true,
  startedAt: 1,
  segment: 2,
  segmentClosed: false,
});

const openExec = (id: string, command: string): AgentLoopProcessCell => ({
  ...exec(id, command),
  status: id === "latest" ? "running" : "success",
  segmentClosed: false,
});

describe("AgentTimeline", () => {
  it("does not recompute closed work groups or their hidden row keys while the visible narration streams", () => {
    const history = Array.from({ length: 12 }, (_, group) => [
      { ...exec(`read-${group}`, `read-${group}`), segment: group },
      { ...exec(`check-${group}`, `check-${group}`), segment: group },
    ]);
    const tail = (index: number): AgentLoopProcessCell => ({ kind: "thinking", id: "stream-tail", content: `visible tail ${index}`,
      source: "commentary", collapsible: false, isStreaming: true, createdAt: 1, segment: 20 });
    const draw = vi.fn(renderCell);
    const view = render(<AgentTimeline cells={[...history.flat(), tail(0)]} renderCell={draw} isRunning />);
    const formatter = Intl.ListFormat;
    const formats = vi.spyOn(Intl, "ListFormat").mockImplementation(function(locales, options) { return new formatter(locales, options); });
    const keys = vi.spyOn(renderKeys, "withStableRenderKeys");
    try {
      draw.mockClear();
      for (let index = 1; index <= 50; index += 1) view.rerender(<AgentTimeline cells={[...history.flat(), tail(index)]} renderCell={draw} isRunning />);
      expect(formats).not.toHaveBeenCalled();
      expect(keys.mock.calls.some(([cells]) => cells.some(cell => cell.kind === "exec"))).toBe(false);
      expect(draw).toHaveBeenCalledTimes(50);
      expect(screen.getByText("visible tail 50")).toBeTruthy();
      const firstGroup = view.container.querySelector<HTMLElement>(".agent-loop-timeline-group-work")!;
      fireEvent.click(firstGroup.querySelector("button")!);
      expect(screen.getByText("read-0")).toBeTruthy();
      expect(screen.getByText("check-0")).toBeTruthy();
      const openBody = firstGroup.querySelector(".agent-loop-timeline-group-items");
      draw.mockClear(); formats.mockClear();
      view.rerender(<AgentTimeline cells={[...history.flat(), tail(51)]} renderCell={draw} isRunning />);
      expect(draw).toHaveBeenCalledOnce();
      expect(formats).not.toHaveBeenCalled();
      expect(firstGroup.querySelector(".agent-loop-timeline-group-items")).toBe(openBody);
      expect(firstGroup.querySelector("button")?.getAttribute("aria-expanded")).toBe("true");
    } finally { formats.mockRestore(); keys.mockRestore(); }
  });

  it("updates actual stdout, renderer callbacks, search context and language without discarding group reading state", () => {
    const first = exec("history-one", "first command");
    const second = { ...exec("history-two", "second command"), stdoutPreview: ["old stdout"] };
    const renderOutput = ({ cell, key }: { cell: AgentLoopProcessCell; key?: React.Key }) => <div key={key}>
      {cell.kind === "exec" ? `${cell.command}: ${cell.stdoutPreview.join("")}` : cell.id}
    </div>;
    const before = vi.fn(), after = vi.fn();
    const view = render(<LanguageProvider locale="zh-CN"><TranscriptSearchContext.Provider value={false}>
      <AgentTimeline cells={[first, second]} renderCell={renderOutput} onHistoryStartReached={before} />
    </TranscriptSearchContext.Provider></LanguageProvider>);
    fireEvent.click(screen.getByRole("button", { name: "运行了命令" }));
    const changed = { ...second, stdoutPreview: ["actual new stdout"] };
    view.rerender(<LanguageProvider locale="zh-CN"><TranscriptSearchContext.Provider value={false}>
      <AgentTimeline cells={[first, changed]} renderCell={renderOutput} onHistoryStartReached={after} />
    </TranscriptSearchContext.Provider></LanguageProvider>);
    expect(screen.getByText("second command: actual new stdout")).toBeTruthy();
    fireEvent.wheel(view.container.querySelector(".agent-loop-timeline-group-items")!, { deltaY: -1 });
    expect(after).toHaveBeenCalledOnce();
    expect(before).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "运行了命令" }));
    expect(screen.queryByText("second command: actual new stdout")).toBeNull();
    view.rerender(<LanguageProvider locale="en-US"><TranscriptSearchContext.Provider value={true}>
      <AgentTimeline cells={[first, changed]} renderCell={renderOutput} onHistoryStartReached={after} />
    </TranscriptSearchContext.Provider></LanguageProvider>);
    expect(screen.getByRole("button", { name: "Ran commands" }).getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("second command: actual new stdout")).toBeTruthy();
    view.rerender(<LanguageProvider locale="en-US"><TranscriptSearchContext.Provider value={true}>
      <AgentTimeline cells={[first, changed]} renderCell={({ cell, key }) => <div key={key}>new renderer {cell.id}</div>} onHistoryStartReached={after} />
    </TranscriptSearchContext.Provider></LanguageProvider>);
    expect(screen.getByText("new renderer history-two")).toBeTruthy();
  });

  it("retains historical group projections through the real store text-delta path", () => {
    const blocks: ContentBlock[] = Array.from({ length: 8 }, (_, segment): ContentBlock[] => [
      { type: "text", itemId: `step-${segment}`, content: `Step ${segment}`, source: "commentary", status: "completed", isStreaming: false },
      { type: "tool_call", record: { id: `file-${segment}`, name: "read_file", args: { path: `file-${segment}.ts` }, status: "success", startedAt: 1, finishedAt: 2 } },
      { type: "tool_call", record: { id: `run-${segment}`, name: "run_command", args: { command: `inspect-${segment}` }, status: "success", startedAt: 2, finishedAt: 3 } },
    ]).flat();
    blocks.push({ type: "text", itemId: "live-text", content: "Current", source: "commentary", status: "in_progress", isStreaming: true });
    const assistant: ChatMessage = { id: "timeline-assistant", role: "assistant", content: "", artifacts: [], timestamp: 1, isStreaming: true, blocks };
    useAppStore.setState({ conversationId: "timeline-owner", isStreaming: true, conversationMessages: {}, conversationStreaming: { "timeline-owner": true },
      sideChats: {}, messages: [assistant] });
    const Timeline = () => {
      const messages = useAppStore(state => state.messages);
      const turn = projectMessagesToTurns(messages, true)[0];
      return <AgentTimeline cells={turn.committedCells} renderCell={renderCell} isRunning />;
    };
    const view = render(<Timeline />);
    expect(view.container.querySelectorAll(".agent-loop-timeline-group-work").length).toBeGreaterThan(1);
    const formatter = Intl.ListFormat;
    const formats = vi.spyOn(Intl, "ListFormat").mockImplementation(function(locales, options) { return new formatter(locales, options); });
    try {
      for (let index = 0; index < 25; index += 1) act(() => useAppStore.getState().appendAgentMessageDelta("live-text", " word", "timeline-owner", "timeline-assistant", "commentary"));
      expect(formats).not.toHaveBeenCalled();
      expect(screen.getByText(`Current${" word".repeat(25)}`)).toBeTruthy();
      expect(useAppStore.getState().messages[0].blocks).toHaveLength(blocks.length);
    } finally { formats.mockRestore(); }
  });

  it("keeps a completed screenshot group collapsed when narration moves to the next step", () => {
    const screenshot: AgentLoopProcessCell = { kind: "activity", id: "closed-capture", activityKind: "browser", title: "截图",
      status: "done", collapsed: true, startedAt: 1, segment: 2, segmentClosed: true,
      toolCallRecords: [{ id: "capture", name: "browser_control", args: { action: "screenshot" }, status: "success", startedAt: 1,
        artifactId: "screen", artifactKind: "image", artifactMediaType: "image/png" }],
    };
    const { container } = render(<AgentTimeline cells={[{ ...exec("browse-check", "check"), segment: 2 }, screenshot]} renderCell={renderCell} isRunning />);
    expect(container.querySelector('[data-group-kind="work"]')?.getAttribute("data-group-expanded")).toBe("false");
    expect(screen.queryByText("activity")).toBeNull();
  });

  it("keeps an agent lifecycle row separate from adjacent tools without invented group chrome", () => {
    const cells = [
      { kind: "collaboration", id: "delegate", action: "delegated", status: "failed", entries: [], collapsed: true, createdAt: 1, segment: 2, segmentClosed: true },
      { kind: "activity", id: "check", activityKind: "genericTool", title: "Check agents", status: "done", collapsed: true, startedAt: 1, segment: 2, segmentClosed: true },
    ] as AgentLoopProcessCell[];
    render(<AgentTimeline cells={cells} renderCell={renderCell} />);
    expect(screen.queryByRole("region", { name: "协作 · 工具调用 · 失败" })).toBeNull();
    expect(screen.getByText("collaboration")).toBeTruthy();
    expect(screen.getByText("activity")).toBeTruthy();
    expect(cells[0]).toMatchObject({ kind: "collaboration", status: "failed" });
  });

  it("localizes mixed search, fetch and read group captions while retaining protocol evidence", () => {
    const fetchCell: AgentLoopProcessCell = { kind: "activity", id: "fetch", activityKind: "webSearch", title: "Fetch", status: "failed",
      collapsed: true, startedAt: 1, segment: 2, segmentClosed: true,
      toolCallRecords: [{ id: "fetch-call", name: "web_fetch", status: "failed", args: { url: "https://example.com/Read/Search" } }],
    };
    render(<AgentTimeline cells={[activity("search", "workspaceSearch"), fetchCell, activity("read", "fileRead")]} renderCell={renderCell} />);
    expect(screen.getByRole("region", { name: "已读取文件读取了网页" })).toBeTruthy();
    expect(fetchCell.toolCallRecords?.[0]).toMatchObject({ name: "web_fetch", status: "failed", args: { url: "https://example.com/Read/Search" } });
  });

  it("uses operation captions without a tool-call category and retains failed records", () => {
    vi.useFakeTimers();
    const pendingOutput: AgentLoopProcessCell = { kind: "activity", id: "output", activityKind: "genericTool", title: "读取命令输出",
      status: "done", collapsed: true, startedAt: 1, segment: 2, segmentClosed: true,
      toolCallRecords: [{ id: "output-call", name: "get_command_output", status: "success" }],
    };
    const failedOutput: AgentLoopProcessCell = { ...pendingOutput, status: "failed",
      toolCallRecords: [{ id: "output-call", name: "get_command_output", status: "failed" }],
    };
    const failedRun = { ...exec("failed-test", "npm test"), status: "failed" } as AgentLoopProcessCell;
    const { rerender } = render(<AgentTimeline cells={[failedOutput, activity("read", "fileRead"), fileChange("edit"), failedRun]} renderCell={renderCell} />);
    const summary = screen.getByRole("button", { name: "编辑了文件读取文件运行了命令" });
    expect(summary.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(summary);
    expect(screen.queryByText(/工具调用/)).toBeNull();
    expect(screen.getByText("npm test")).toBeTruthy();
    expect(failedOutput.toolCallRecords?.[0]).toMatchObject({ id: "output-call", name: "get_command_output", status: "failed" });
    expect(failedRun).toMatchObject({ status: "failed", command: "npm test" });
    rerender(<AgentTimeline cells={[pendingOutput, openExec("latest", "npm test")]} renderCell={renderCell} isRunning />);
    act(() => vi.advanceTimersByTime(1000));
    expect(screen.getByRole("region", { name: "正在运行 npm test" })).toBeTruthy();
    expect(screen.getByText("activity")).toBeTruthy();
    expect(screen.getByText("npm test")).toBeTruthy();
  });

  it("keeps unclassified failures visible without inventing a read failure or generic group", () => {
    const failedTool: AgentLoopProcessCell = { kind: "activity", id: "mcp", activityKind: "genericTool", title: "MCP calendar",
      status: "failed", collapsed: true, startedAt: 1, segment: 2, segmentClosed: true,
    };
    const { rerender } = render(<AgentTimeline cells={[activity("read", "fileRead"), failedTool]} renderCell={renderCell} />);
    expect(screen.queryByRole("region")).toBeNull();
    expect(screen.getAllByText("activity")).toHaveLength(2);
    expect(screen.queryByText("查看失败")).toBeNull();
    rerender(<AgentTimeline cells={[failedTool, { ...failedTool, id: "mcp-two" }]} renderCell={renderCell} />);
    expect(screen.queryByRole("region")).toBeNull();
    expect(screen.getAllByText("activity")).toHaveLength(2);
  });
  it("keeps an unclassified successful action directly visible between readable groups", () => {
    const unknown: AgentLoopProcessCell = { kind: "activity", id: "custom", activityKind: "genericTool", title: "MCP calendar",
      status: "done", collapsed: true, startedAt: 1, segment: 2, segmentClosed: true };
    const { container } = render(<AgentTimeline cells={[activity("one", "fileRead"), activity("two", "fileRead"), unknown]} renderCell={({ cell, key }) =>
      <div key={key}>{cell.kind === "activity" ? cell.title : cell.id}</div>} />);
    expect(screen.getByText("MCP calendar")).toBeTruthy();
    expect(screen.getByText("MCP calendar").closest(".agent-loop-timeline-group-work")).toBeNull();
    expect(container.querySelectorAll(".agent-loop-timeline-group-work")).toHaveLength(1);
  });
  it("preserves a user's collapse choice when a live group closes", () => {
    const { rerender } = render(<AgentTimeline cells={[openExec("one", "npm test"), openExec("latest", "npm run build")]} renderCell={renderCell} isRunning />);
    fireEvent.click(screen.getByRole("button", { name: "正在运行 npm run build" }));
    fireEvent.click(screen.getByRole("button", { name: "正在运行 npm run build" }));
    rerender(<AgentTimeline cells={[exec("one", "npm test"), exec("latest", "npm run build")]} renderCell={renderCell} />);
    expect(screen.getByRole("button", { name: "运行了命令" }).getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("npm test")).toBeNull();
  });

  it("preserves an explicitly expanded group when it closes", () => {
    const { rerender } = render(<AgentTimeline cells={[openExec("one", "npm test"), openExec("latest", "npm run build")]} renderCell={renderCell} isRunning />);
    const toggle = screen.getByRole("button", { name: "正在运行 npm run build" });
    fireEvent.click(toggle);
    rerender(<AgentTimeline cells={[exec("one", "npm test"), exec("latest", "npm run build")]} renderCell={renderCell} />);
    expect(screen.getByRole("button", { name: "运行了命令" }).getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("npm test")).toBeTruthy();
  });

  it("expands groups only when the caller explicitly requests full evidence", () => {
    const { rerender } = render(<AgentTimeline cells={[exec("one", "npm test"), exec("two", "npm run build")]} renderCell={renderCell} expandWorkGroups />);
    expect(screen.getByText("npm test")).toBeTruthy();
    rerender(<AgentTimeline cells={[exec("one", "npm test"), { ...exec("two", "npm run build"), status: "failed" } as AgentLoopProcessCell]} renderCell={renderCell} showAllOpenWork />);
    expect(screen.getByText("npm run build")).toBeTruthy();
  });

  it("groups a contiguous edit and command sequence under one ordered work heading", () => {
    const { container } = render(<AgentTimeline cells={[fileChange("edit"), exec("test", "npm test")]} renderCell={renderCell} />);

    expect(screen.getByText("编辑了文件运行了命令")).toBeTruthy();
    expect(screen.getByRole("button", { name: "编辑了文件运行了命令" }).getAttribute("data-group-kind")).toBe("work");
    expect(container.querySelector(".agent-loop-timeline-group-icon svg")).toBeTruthy();
    expect(container.querySelector(".agent-loop-timeline-group-chevron svg")).toBeTruthy();
    expect(screen.queryByText("npm test")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "编辑了文件运行了命令" }));
    expect(screen.getByText("npm test")).toBeTruthy();
    expect(container.querySelector(".agent-loop-timeline-group-disclosure")?.previousElementSibling)
      .toBe(screen.getByRole("button", { name: "编辑了文件运行了命令" }));
  });

  it("summarizes the actual read and run sequence with a book icon and preserves row order", () => {
    const { container } = render(<AgentTimeline cells={[activity("read", "fileRead"), exec("run", "rg -n process frontend")]} renderCell={({ cell, key }) =>
      <div key={key}>{cell.id}</div>} />);
    const summary = screen.getByRole("button", { name: "已读取文件运行了命令" });
    expect(summary.querySelector('[data-source-icon="book-open-light-16"]')).toBeTruthy();
    expect(summary.querySelector(".lucide-terminal-square")).toBeNull();
    expect(screen.queryByText("read")).toBeNull();
    fireEvent.click(summary);
    expect([...container.querySelectorAll(".agent-loop-timeline-group-items > div")].map((node) => node.textContent)).toEqual(["read", "run"]);
  });

  it("uses the Source singular file caption for repeated edits to one actual path without inventing Chinese separators", () => {
    const edits: AgentLoopProcessCell[] = ["first", "second"].map(id => ({ ...fileChange(id), kind: "activity",
      toolCallRecords: [{ id, name: "edit_file", args: { file_path: "actual.ts" }, status: "success", startedAt: 1,
        diff: { plus: 1, minus: 1, files: [{ path: "actual.ts", plus: 1, minus: 1 }] } }] }));
    const cells = [...edits, activity("read", "fileRead"), exec("run", "npm test")];
    const view = render(<LanguageProvider locale="zh-CN"><AgentTimeline cells={cells}
      renderCell={({ cell, key }) => <div key={key}>{cell.id}</div>} /></LanguageProvider>);
    const heading = screen.getByRole("button", { name: "编辑了一个文件读取文件运行了命令" });
    fireEvent.click(heading);
    expect([...view.container.querySelectorAll(".agent-loop-timeline-group-items > div")].map(node => node.textContent))
      .toEqual(["first", "second", "read", "run"]);
    view.rerender(<LanguageProvider locale="en-US"><AgentTimeline cells={cells}
      renderCell={({ cell, key }) => <div key={key}>{cell.id}</div>} /></LanguageProvider>);
    expect(screen.getByRole("button", { name: "Edited a file, read files, ran a command" }).getAttribute("aria-expanded")).toBe("true");
  });

  it("uses the Source plural caption for one genuine patch containing two files", () => {
    const patch: AgentLoopProcessCell = { ...fileChange("actual-patch"), kind: "activity",
      toolCallRecords: [{ id: "actual-patch", name: "apply_patch", args: { patch: "source patch" }, status: "success", startedAt: 1,
        diff: { plus: 2, minus: 0, files: [{ path: "one.ts", plus: 1, minus: 0 }, { path: "two.ts", plus: 1, minus: 0 }] } }] };
    const cells = [patch, exec("one-command", "npm test"), exec("second-command", "npm build")];
    const view = render(<LanguageProvider locale="zh-CN"><AgentTimeline cells={cells} renderCell={renderCell} /></LanguageProvider>);
    expect(screen.getByRole("button", { name: "编辑了文件运行了命令" })).toBeTruthy();
    view.rerender(<LanguageProvider locale="en-US"><AgentTimeline cells={cells} renderCell={renderCell} /></LanguageProvider>);
    expect(screen.getByRole("button", { name: "Edited files, ran commands" })).toBeTruthy();
  });

  it("transitions from pending to running to completed without inventing completion or replacing disclosure state", () => {
    const commands = [exec("one", "rg -n process frontend"), exec("two", "npm test")];
    const pending = commands.map((cell) => ({ ...cell, status: "pending", segmentClosed: false })) as AgentLoopProcessCell[];
    const { rerender } = render(<AgentTimeline cells={pending} renderCell={renderCell} isRunning />);
    fireEvent.click(screen.getByRole("button", { name: "准备运行命令" }));
    expect(screen.getByRole("region", { name: "准备运行命令" }).getAttribute("data-processing")).toBe("false");
    const running = commands.map((cell) => ({ ...cell, status: "running", segmentClosed: false })) as AgentLoopProcessCell[];
    rerender(<AgentTimeline cells={running} renderCell={renderCell} isRunning />);
    const active = screen.getByRole("button", { name: "准备运行命令" });
    expect(active.getAttribute("aria-expanded")).toBe("true");
    expect(active.parentElement?.getAttribute("data-processing")).toBe("true");
    fireEvent.click(active);
    expect(active.parentElement?.getAttribute("data-processing")).toBe("true");
    fireEvent.click(active);
    expect(screen.queryByText("运行了命令")).toBeNull();
    rerender(<AgentTimeline cells={commands} renderCell={renderCell} />);
    expect(screen.getByRole("button", { name: "运行了命令" }).getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("region", { name: "运行了命令" }).getAttribute("data-processing")).toBe("false");
    expect(screen.getByText("npm test")).toBeTruthy();
  });

  it("keeps compaction as its own process item", () => {
    const notice: AgentLoopProcessCell = {
      kind: "status_notice",
      id: "compact",
      tone: "info",
      title: "上下文已自动压缩",
      message: "摘要已保存",
      createdAt: 2,
    };
    render(<AgentTimeline cells={[exec("test", "npm test"), notice, fileChange("edit")]} renderCell={(args) => args.cell.kind === "status_notice"
      ? <StatusNoticeCell cell={args.cell} /> : renderCell(args)} />);

    expect(screen.getAllByText("上下文已自动压缩")).toHaveLength(1);
    expect(screen.getByText("上下文已自动压缩").closest(".agent-loop-timeline-group")).toBeNull();
    expect(screen.getByText("摘要已保存")).toBeTruthy();
    expect(screen.getByText("npm test")).toBeTruthy();
    expect(screen.getByText("activity")).toBeTruthy();
  });

  it("renders one completed work item directly instead of wrapping it in a group", () => {
    render(<AgentTimeline cells={[exec("status", "git status --short")]} renderCell={renderCell} />);

    expect(screen.getByText("git status --short")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "运行了命令" })).toBeNull();
  });

  it("keeps the actual command summary stable when another command starts, with ordered work rows", () => {
    const { container } = render(
      <AgentTimeline
        isRunning
        cells={[
          openExec("old-1", "git status --short"),
          openExec("old-2", "npm test"),
          openExec("latest", "npm run build"),
        ]}
        renderCell={renderCell}
      />,
    );

    const latest = container.querySelector(".agent-loop-timeline-group-live-title");
    expect(latest?.getAttribute("title")).toBe("正在运行 npm run build");
    expect(within(screen.getByRole("button", { name: "正在运行 npm run build" })).getByText("正在运行 npm run build", { selector: ".process-shimmer" })).toBeTruthy();
    expect(latest?.querySelector(".process-shimmer-sweep")?.getAttribute("aria-hidden")).toBe("true");
    expect(screen.getByRole("region", { name: "正在运行 npm run build" })).toBeTruthy();
    expect(screen.queryByText("npm test")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "正在运行 npm run build" }));
    expect(screen.getByText("git status --short")).toBeTruthy();
    expect(screen.getByText("npm test")).toBeTruthy();
    expect(container.querySelectorAll(".agent-loop-process-cell")).toHaveLength(3);
  });

  it("keeps terminal exploration evidence under an active List heading while its slice remains open", () => {
    const { container } = render(
      <AgentTimeline
        isRunning
        cells={[
          activity("read", "fileRead"),
          activity("search", "workspaceSearch"),
          activity("list", "workspaceList"),
        ]}
        renderCell={({ cell, key, className }) => (
          <div key={key} className={className}>{cell.id}</div>
        )}
      />,
    );

    expect(screen.getByRole("region", { name: "正在列出文件" }).getAttribute("data-processing")).toBe("true");
    expect(screen.queryByText("read")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "正在列出文件" }));
    expect(screen.getByText("read")).toBeTruthy();
    expect(screen.getByText("search")).toBeTruthy();
    expect(container.querySelector(".agent-loop-timeline-group-live-title")?.getAttribute("title")).toBe("正在列出文件");
    expect(within(screen.getByRole("button", { name: "正在列出文件" })).getByText("正在列出文件", { selector: ".process-shimmer" })).toBeTruthy();
  });

  it("holds the displayed activity and its icon before Thinking, then completes the same open group immediately", () => {
    vi.useFakeTimers();
    const commands = [openExec("one", "npm test"), openExec("latest", "npm run build")];
    const view = render(<AgentTimeline cells={commands} renderCell={renderCell} isRunning />);
    fireEvent.click(screen.getByRole("button", { name: "正在运行 npm run build" }));
    const group = view.container.querySelector(".agent-loop-timeline-group-work");
    const body = view.container.querySelector(".agent-loop-timeline-group-items");
    const settled = commands.map(cell => ({ ...cell, status: "success" })) as AgentLoopProcessCell[];
    view.rerender(<AgentTimeline cells={settled} renderCell={renderCell} isRunning />);
    expect(screen.getByRole("button", { name: "正在运行 npm run build" }).querySelector('[data-source-icon="terminal-light-16"]')).toBeTruthy();
    act(() => vi.advanceTimersByTime(1000));
    expect(screen.getByRole("button", { name: "正在思考" }).querySelector(".agent-loop-timeline-group-icon")).toBeNull();
    expect(group?.getAttribute("data-group-open")).toBe("true");
    expect(view.container.querySelector(".agent-loop-timeline-group-items")).toBe(body);
    expect(settled.map(cell => "status" in cell && cell.status)).toEqual(["success", "success"]);
    const read = { ...activity("read", "fileRead"), status: "running" } as AgentLoopProcessCell;
    view.rerender(<AgentTimeline cells={[...settled, read]} renderCell={renderCell} isRunning />);
    expect(screen.getByRole("button", { name: "正在思考" }).querySelector(".agent-loop-timeline-group-icon")).toBeNull();
    act(() => vi.advanceTimersByTime(1000));
    expect(screen.getByRole("button", { name: "正在读取" }).querySelector('[data-source-icon="book-open-light-16"]')).toBeTruthy();
    const completed = [...settled, { ...read, status: "done" }].map(cell => ({ ...cell, segmentClosed: true })) as AgentLoopProcessCell[];
    view.rerender(<AgentTimeline cells={completed} renderCell={renderCell} />);
    expect(screen.getByRole("button", { name: "已读取文件运行了命令" }).getAttribute("aria-expanded")).toBe("true");
    expect(view.container.querySelector(".agent-loop-timeline-group-work")).toBe(group);
    expect(view.container.querySelector(".agent-loop-timeline-group-items")).toBe(body);
  });

  it("selects unfinished trailing exploration before its completed successor and respects another actual running operation", () => {
    vi.useFakeTimers();
    const command = { ...openExec("command", "npm test"), status: "running" } as AgentLoopProcessCell;
    const read = { ...activity("read", "fileRead"), status: "running", subtitle: " ./src\\app.ts " } as AgentLoopProcessCell;
    const search = { ...activity("search", "workspaceSearch"), toolCallRecords: [{ id: "search", name: "grep_files",
      args: { pattern: "real|query" }, status: "success", startedAt: 1 }] } as AgentLoopProcessCell;
    const view = render(<AgentTimeline cells={[command, read, search]} renderCell={renderCell} isRunning />);
    expect(screen.getByRole("button", { name: "正在读取 app.ts" })).toBeTruthy();
    const readDone = { ...read, status: "done" } as AgentLoopProcessCell;
    view.rerender(<AgentTimeline cells={[command, readDone, search]} renderCell={renderCell} isRunning />);
    act(() => vi.advanceTimersByTime(1000));
    expect(screen.getByRole("button", { name: "正在运行 npm test" })).toBeTruthy();
    view.rerender(<AgentTimeline cells={[{ ...command, status: "success" } as AgentLoopProcessCell, readDone, search]} renderCell={renderCell} isRunning />);
    act(() => vi.advanceTimersByTime(1000));
    expect(screen.getByRole("button", { name: "正在搜索 real|query" })).toBeTruthy();
    expect(search).toMatchObject({ status: "done", toolCallRecords: [{ status: "success" }] });
  });

  it("keeps an older closed group summarized when a later open singleton owns the active heading", () => {
    render(<AgentTimeline cells={[{ ...exec("old-one", "first"), segment: 1 }, { ...exec("old-two", "second"), segment: 1 },
      activity("current", "fileRead")]} renderCell={renderCell} isRunning />);
    expect(screen.getByRole("region", { name: "运行了命令" }).getAttribute("data-processing")).toBe("false");
    expect(screen.getByRole("region", { name: "正在读取" }).getAttribute("data-processing")).toBe("true");
  });

  it.each([
    { action: { type: "read", command: "cat source.ts", name: "", path: " ./src\\source.ts " }, kind: "fileRead", args: { path: " ./src\\source.ts " }, zh: "正在读取 source.ts", en: "Reading source.ts" },
    { action: { type: "search", command: "rg value src", path: "./src\\nested", query: "ignored|query" }, kind: "workspaceSearch", args: { path: "./src\\nested", pattern: "ignored|query" }, zh: "正在搜索 src/nested 文件夹中的文件", en: "Searching files in src/nested folder" },
    { action: { type: "search", command: "rg 'value|token'", query: "value|token" }, kind: "workspaceSearch", args: { pattern: "value|token" }, zh: "正在搜索 value|token", en: "Searching for value|token" },
    { action: { type: "search", command: "rg --files" }, kind: "workspaceSearch", args: {}, zh: "正在搜索文件", en: "Searching files" },
    { action: { type: "listFiles", command: "ls src", path: "./src\\nested" }, kind: "workspaceList", args: { path: "./src\\nested", directory: "ignored" }, zh: "正在列出 src/nested 文件夹中的文件", en: "Listing files in src/nested folder" },
    { action: { type: "listFiles", command: "ls" }, kind: "workspaceList", args: {}, zh: "正在列出文件", en: "Listing files" },
  ])("formats canonical and direct $kind exploration with the native path/query priority in both locales", ({ action, kind, args, zh, en }) => {
    const direct = { ...activity("direct", kind as "fileRead" | "workspaceSearch" | "workspaceList"), toolCallRecords: [{ id: "direct", name: kind === "fileRead" ? "read_file" : kind === "workspaceSearch" ? "grep_files" : "list_files",
      args, status: "success", startedAt: 1 }] } as AgentLoopProcessCell;
    const shell = { ...exec("shell", action.command), commandActions: [action as CommandAction], segmentClosed: false } as AgentLoopProcessCell;
    for (const [locale, title] of [["zh-CN", zh], ["en-US", en]] as const) {
      for (const cells of [[direct, shell], [direct]]) {
        const view = render(<LanguageProvider locale={locale}><AgentTimeline cells={cells} renderCell={renderCell} isRunning /></LanguageProvider>);
        expect(screen.getByRole("button", { name: title })).toBeTruthy();
        view.unmount();
      }
    }
    expect(shell).toMatchObject({ status: "success" });
    expect(direct).toMatchObject({ status: "done", toolCallRecords: [{ status: "success" }] });
  });

  it("shows Thinking for a real automatic review and retains the review's action and rationale behind disclosure", () => {
    const review: GuardianAssessment = { id: "review", turn_id: "turn", started_at_ms: 1, status: "in_progress",
      action: { type: "command", source: "unified_exec", command: "npm test", cwd: "/workspace" }, rationale: "实际审核记录" };
    const cell: AgentLoopProcessCell = { kind: "guardian_review", id: "review", review, status: "running", createdAt: 1, segment: 2, segmentClosed: false };
    const view = render(<AgentTimeline cells={[cell]} isRunning renderCell={({ cell, key }) => cell.kind === "guardian_review" ? <GuardianReviewCell key={key} cell={cell} /> : null} />);
    fireEvent.click(screen.getByRole("button", { name: "正在思考" }));
    expect(screen.getByRole("button", { name: "npm test" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "npm test" }));
    fireEvent.click(screen.getByRole("button", { name: "自动审核中" }));
    expect(screen.getByText("实际审核记录")).toBeTruthy();
    expect(view.container.querySelector(".agent-loop-timeline-group-title .agent-loop-timeline-group-icon")).toBeNull();
    cleanup();
    const pending = { ...exec("reviewed-command", "npm test"), status: "pending", segmentClosed: false, automaticApprovalReviews: [review] } as AgentLoopProcessCell;
    render(<AgentTimeline cells={[pending]} isRunning renderCell={({ cell, key }) => cell.kind === "exec" ? <ExecCell key={key} cell={cell} /> : null} />);
    fireEvent.click(screen.getByRole("button", { name: "正在思考" }));
    fireEvent.click(screen.getByRole("button", { name: /展开命令详情/ }));
    fireEvent.click(screen.getByRole("button", { name: "自动审核中" }));
    expect(screen.getByText("实际审核记录")).toBeTruthy();
    expect(pending).toMatchObject({ status: "pending" });
  });

  it.each(["pending", "pending_approval"] as const)("retains the real %s waiting caption for an open singleton", status => {
    const cell = { ...exec("waiting", "npm test"), status, segmentClosed: false } as AgentLoopProcessCell;
    render(<AgentTimeline cells={[cell]} renderCell={renderCell} isRunning />);
    const title = status === "pending" ? "准备运行命令" : "等待批准运行命令";
    fireEvent.click(screen.getByRole("button", { name: title }));
    expect(screen.getByRole("region", { name: title }).getAttribute("data-processing")).toBe("false");
    expect(screen.getByText("npm test")).toBeTruthy();
    expect(cell).toMatchObject({ status });
  });

  it("keeps a single completed multi-file patch grouped with its actual file count", () => {
    const patch: AgentLoopProcessCell = { ...fileChange("actual-patch"), kind: "activity", toolCallRecords: [{ id: "actual-patch", name: "apply_patch",
      args: { patch: "source patch" }, status: "success", startedAt: 1, diff: { plus: 2, minus: 0,
        files: [{ path: "one.ts", plus: 1, minus: 0 }, { path: "two.ts", plus: 1, minus: 0 }] } }] };
    const view = render(<LanguageProvider locale="en-US"><AgentTimeline cells={[patch]} renderCell={renderCell} /></LanguageProvider>);
    fireEvent.click(screen.getByRole("button", { name: "Edited files" }));
    expect(view.container.querySelector(".agent-loop-timeline-group-items")).toBeTruthy();
    expect(screen.getByText("activity")).toBeTruthy();
  });

  it("keeps the live title separate from the ordered tool rows and lets the group collapse", () => {
    const { container } = render(
      <AgentTimeline
        isRunning
        cells={[
          activity("list", "workspaceList"),
          activity("read", "fileRead"),
          openExec("latest", "grep -n foo 1.txt"),
        ]}
        renderCell={({ cell, key, className }) => <div key={key} className={className}>{cell.id}</div>}
      />,
    );

    const region = screen.getByRole("region", { name: "正在运行 grep -n foo 1.txt" });
    const title = screen.getByRole("button", { name: "正在运行 grep -n foo 1.txt" });
    expect(title.parentElement).toBe(region);
    expect(title.getAttribute("aria-expanded")).toBe("false");
    expect(container.querySelector(".agent-loop-timeline-group-items")).toBeNull();

    fireEvent.click(title);
    expect(title.getAttribute("aria-expanded")).toBe("true");
    expect([...container.querySelectorAll(".agent-loop-process-cell")].map((node) => node.textContent)).toEqual(["list", "read", "latest"]);
  });

  it("leaves execution status to each row instead of overriding the last row in an open group", () => {
    const activeIds: string[] = [];
    render(
      <AgentTimeline
        isRunning
        cells={[openExec("read", "read 1.txt"), openExec("latest", "grep -n foo 1.txt")]}
        renderCell={({ cell, key, isActive }) => {
          if (isActive) activeIds.push(cell.id);
          return <div key={key}>{cell.id}</div>;
        }}
      />,
    );

    expect(activeIds).toEqual([]);
  });

  it("folds settled work groups even when persisted segments lack a closing marker", () => {
    const cells = [activity("read-one", "fileRead"), activity("read-two", "fileRead")];
    const { container, rerender } = render(<AgentTimeline cells={cells} renderCell={renderCell} isRunning />);
    expect(container.querySelectorAll(".agent-loop-process-cell")).toHaveLength(0);
    rerender(<AgentTimeline cells={cells} renderCell={renderCell} isRunning={false} />);
    const toggle = screen.getByRole("button", { name: "已读取文件" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(container.querySelectorAll(".agent-loop-process-cell")).toHaveLength(0);
    fireEvent.click(toggle);
    expect(container.querySelectorAll(".agent-loop-process-cell")).toHaveLength(2);
  });

  it("hides completed reasoning summaries from the ordinary process stack", () => {
    const raw: AgentLoopProcessCell = {
      kind: "thinking",
      id: "raw-reasoning",
      content: "Temporary detailed reasoning",
      source: "provider",
      providerReasoningType: "reasoning_content",
      isStreaming: false,
      createdAt: 1,
    };
    const summary: AgentLoopProcessCell = {
      kind: "thinking",
      id: "reasoning-summary",
      content: "已核对提交链路并定位重复请求。",
      source: "provider",
      providerReasoningType: "reasoning_summary_text",
      isStreaming: false,
      createdAt: 2,
    };

    render(<AgentTimeline cells={[raw, summary]} renderCell={renderCell} />);

    expect(screen.queryByText("Temporary detailed reasoning")).toBeNull();
    expect(screen.queryByText("已核对提交链路并定位重复请求。")).toBeNull();
  });

  it("keeps completed reasoning out of expanded activity groups", () => {
    const summary: AgentLoopProcessCell = {
      kind: "thinking",
      id: "reasoning-summary-expanded",
      content: "已核对提交链路并定位重复请求。",
      source: "provider",
      providerReasoningType: "reasoning_summary_text",
      isStreaming: false,
      createdAt: 2,
    };
    render(<AgentTimeline cells={[summary]} renderCell={renderCell} showAllOpenWork />);
    expect(screen.queryByText("已核对提交链路并定位重复请求。")).toBeNull();
  });

  it("continues showing raw reasoning only while it is streaming", () => {
    const raw: AgentLoopProcessCell = {
      kind: "thinking",
      id: "raw-reasoning-live",
      content: "Live detailed reasoning",
      source: "provider",
      providerReasoningType: "reasoning_content",
      isStreaming: true,
      createdAt: 1,
    };

    render(<AgentTimeline cells={[raw]} renderCell={renderCell} />);

    expect(screen.getByText("Live detailed reasoning")).toBeTruthy();
  });
});


it("groups a long completed command segment with linear cell inspection", () => {
  const count = 1024;
  let inspections = 0;
  const cells = Array.from({ length: count }, (_, index) => new Proxy(exec(String(index), `command ${index}`), {
    get(target, property, receiver) {
      if (property === "kind") inspections++;
      return Reflect.get(target, property, receiver);
    },
  }));
  const { container } = render(<AgentTimeline cells={cells} renderCell={renderCell} isRunning={false} />);
  const groups = container.querySelectorAll('section[data-group-kind="work"]');
  expect(groups).toHaveLength(1);
  expect(inspections).toBeLessThan(count * 100);
  // All loaded operations belong to this one scrollable group.
  const disclosure = groups[0].querySelector('button[data-group-kind="work"]')!;
  expect(disclosure.getAttribute("aria-expanded")).toBe("false");
  expect(screen.queryByText("command 1023")).toBeNull();
  fireEvent.click(disclosure);
  expect(screen.getByText("command 1023")).toBeTruthy();
  expect(screen.getByText("command 984")).toBeTruthy();
  expect(screen.getByText("command 0")).toBeTruthy();
  expect(screen.getByText("command 983")).toBeTruthy();
  expect(container.querySelectorAll(".agent-loop-process-cell")).toHaveLength(count);
  expect(screen.queryByRole("button", { name: /显示更早|加载更多/ })).toBeNull();
});

it("retains every loaded process group without a synthetic earlier-process control", () => {
  const cells = Array.from({ length: 65 }, (_, index) => ({ ...exec(String(index), `command ${index}`), segment: index }));
  const { container } = render(<AgentTimeline cells={cells} renderCell={renderCell} />);
  expect(container.querySelectorAll(".agent-loop-process-cell")).toHaveLength(65);
  expect(screen.getByText("command 0")).toBeTruthy();
  expect(screen.getByText("command 64")).toBeTruthy();
  expect(screen.queryByRole("button", { name: /显示更早|加载更多/ })).toBeNull();
});

it("renders real notices directly without a generic status group", () => {
  const cells: AgentLoopProcessCell[] = [
    { kind: "status_notice", id: "one", title: "Provider实际错误", tone: "danger", message: "HTTP 400", createdAt: 1 },
    { kind: "status_notice", id: "two", title: "真实任务中断", tone: "warning", message: "用户取消", createdAt: 2 },
  ];
  const { container } = render(<AgentTimeline cells={cells} renderCell={renderCell} />);
  expect(screen.getByText("HTTP 400")).toBeTruthy();
  expect(screen.getByText("用户取消")).toBeTruthy();
  expect(screen.queryByText("状态")).toBeNull();
  expect(container.querySelector(".agent-loop-timeline-group-notice")).toBeNull();
});

it("uses the retained reasoning's own first line for its disclosure", () => {
  render(<AgentTimeline cells={[{ kind: "thinking", id: "legacy", source: "reasoning", collapsible: true,
    content: "实际保留的首行\n实际保留的后续内容", createdAt: 1 }]} renderCell={renderCell} />);
  fireEvent.click(screen.getByRole("button", { name: "实际保留的首行" }));
  expect(screen.getByText("实际保留的首行 实际保留的后续内容")).toBeTruthy();
  expect(screen.queryByText("思考过程")).toBeNull();
});

it("merges consecutive completed subagent collaboration rows into one inline sentence with per-agent navigation", () => {
  useAppStore.setState({
    conversationId: "subagent-owner",
    rightPanelOpen: false,
    rightStackTab: "tasks",
    focusedSubagentId: null,
    subagents: [
      { id: "sub-1", role: "explore", sourceSpawnVersion: "v2", agentPath: "/root/activity_runtime_review", displayName: "activity_runtime_review", status: "done" },
      { id: "sub-2", role: "explore", sourceSpawnVersion: "v2", agentPath: "/root/terminal_osc52_validation", displayName: "terminal_osc52_validation", status: "done" },
      { id: "sub-3", role: "explore", sourceSpawnVersion: "v2", agentPath: "/root/surface_reference_review", displayName: "surface_reference_review", status: "done" },
    ],
  });
  const cells: AgentLoopProcessCell[] = [
    { kind: "collaboration", id: "done-1", action: "completed", status: "success", entries: [{ agentId: "sub-1", agentLabel: "Activity runtime review" }], collapsed: false, createdAt: 1 },
    { kind: "collaboration", id: "done-2", action: "completed", status: "success", entries: [{ agentId: "sub-2", agentLabel: "Terminal osc52 validation" }], collapsed: false, createdAt: 2 },
    { kind: "activity", id: "between", activityKind: "genericTool", title: "Checked", status: "done", collapsed: true, startedAt: 3 },
    { kind: "collaboration", id: "done-3", action: "completed", status: "success", entries: [{ agentId: "sub-3", agentLabel: "Surface reference review" }], collapsed: false, createdAt: 4 },
  ];
  const { container } = render(<AgentTimeline cells={cells} renderCell={renderCell} />);
  const groups = container.querySelectorAll('[data-testid="subagent-activity-inline-group"]');
  expect(groups).toHaveLength(2);
  expect(groups[0].textContent).toBe("Activity runtime review和Terminal osc52 validation已完成");
  expect(groups[0].querySelectorAll(".mc-agent-avatar")).toHaveLength(2);
  expect(groups[1].textContent).toBe("Surface reference review已完成");
  expect(groups[1].querySelectorAll(".mc-agent-avatar")).toHaveLength(1);

  const first = screen.getByRole("button", { name: "打开子智能体 Activity runtime review" });
  expect(first.tagName).toBe("SPAN");
  fireEvent.click(first);
  expect(useAppStore.getState()).toMatchObject({ focusedSubagentId: "sub-1", rightStackTab: "subagents", rightPanelOpen: true });

  const second = screen.getByRole("button", { name: "打开子智能体 Terminal osc52 validation" });
  fireEvent.keyDown(second, { key: "Enter" });
  expect(useAppStore.getState().focusedSubagentId).toBe("sub-2");

  const third = screen.getByRole("button", { name: "打开子智能体 Surface reference review" });
  fireEvent.keyDown(third, { key: " " });
  fireEvent.keyUp(third, { key: " " });
  expect(useAppStore.getState().focusedSubagentId).toBe("sub-3");
});

it("keeps a restored completion's saved name and actual child ID through the main timeline", () => {
  const previous = useAppStore.getState();
  const conversationId = "cold-history-owner";
  const childId = "subagent-historical";
  const displayName = "Historical desktop review";
  const agentPath = "/root/historical_review";
  const messages = hydrateMessages([{
    id: "assistant-current", role: "assistant", content: "The historical desktop review is complete.",
    timestamp: 2, completed_at: 4, terminal_status: "completed", is_streaming: false,
    blocks: [
      { type: "progress", id: "historical-completion", phase: "subagent", stage: "status", status: "completed",
        message: `${displayName}已完成`, subagent_id: childId, subagent_name: displayName,
        subagent_identity: agentPath, subagent_status: "done", timestamp: 3, visibility: "timeline" },
      { type: "text", item_id: "historical-answer", content: "The historical desktop review is complete.",
        source: "model_final", status: "completed", is_streaming: false },
    ],
  }]);
  try {
    releaseConversationReadingState(conversationId);
    useAppStore.setState({ conversationId, workingDirectory: "/fixture/workspace", subagents: [],
      conversationAgentStates: {}, focusedSubagentId: null, focusedSubagentRequest: null,
      rightStackTab: "tasks", rightPanelOpen: false, viewMode: "normal" });
    const turn = projectMessagesToTurns(messages, false)[0];
    const { container } = render(<ChatTurn turn={turn} conversationId={conversationId} />);
    expect(screen.queryByRole("button", { name: `打开子智能体 ${displayName}` })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "展开处理步骤" }));
    const group = container.querySelector('[data-testid="subagent-activity-inline-group"]');
    expect(group?.textContent).toBe(`${displayName}已完成`);
    expect(group?.querySelectorAll(".mc-agent-avatar")).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "打开子智能体 Historical review", exact: true })).toBeNull();
    const open = screen.getByRole("button", { name: `打开子智能体 ${displayName}`, exact: true });
    expect(open.tagName).toBe("SPAN");
    expect(useAppStore.getState().subagents).toEqual([]);
    fireEvent.click(open);
    expect(useAppStore.getState()).toMatchObject({ focusedSubagentId: childId, rightStackTab: "subagents", rightPanelOpen: true,
      focusedSubagentRequest: { id: childId, displayName, conversationId, workspaceRoot: "/fixture/workspace" } });
    expect(useAppStore.getState().subagents).toHaveLength(1);
    expect(useAppStore.getState().subagents[0]).toMatchObject({ id: childId, role: "subagent", status: "done", displayName, agentPath });
    expect(group?.textContent).toBe(`${displayName}已完成`);
  } finally {
    cleanup();
    releaseConversationReadingState(conversationId);
    useAppStore.setState(previous);
  }
});

it("shows single-line Thinking below settled subagent completion while awaiting the model response", () => {
  useAppStore.setState({
    conversationId: "awaiting-thinking-owner",
    subagents: [{ id: "sub-ref", role: "explore", teammateName: "Surface reference review", status: "done" }],
  });
  const baseTurn = projectChatTurnToAgentLoop({
    id: "turn-awaiting-thinking",
    userCell: null,
    committedCells: [
      { kind: "collaboration", id: "done-ref", action: "completed", status: "success", entries: [{ agentId: "sub-ref", agentLabel: "Surface reference review" }], collapsed: false, createdAt: 1 },
    ],
    activeCell: null,
    finalAnswerCell: null,
    status: "streaming",
    startedAt: 1,
  });
  const { container, rerender } = render(<AgentTurn turn={baseTurn} renderCell={renderCell} />);
  expect(container.querySelector('[data-testid="subagent-activity-inline-group"]')?.textContent).toBe("Surface reference review已完成");
  const status = screen.getByRole("status");
  expect(status.classList.contains("agent-loop-thinking-status")).toBe(true);
  expect(within(status).getByText("正在思考", { selector: ".process-shimmer" })).toBeTruthy();
  expect(status.querySelector(".process-shimmer-sweep")?.getAttribute("aria-hidden")).toBe("true");
  expect(status.getAttribute("data-processing")).toBe("true");

  const withReply = projectChatTurnToAgentLoop({
    id: "turn-awaiting-thinking",
    userCell: null,
    committedCells: baseTurn.processCells,
    activeCell: { kind: "streaming_assistant_tail", id: "tail", partialMarkdown: "已开始输出回复", updatedAt: 2 },
    finalAnswerCell: null,
    status: "streaming",
    startedAt: 1,
  });
  rerender(<AgentTurn turn={withReply} renderCell={renderCell} />);
  expect(container.querySelector(".agent-loop-thinking-status")).toBeNull();
});

// Real-02 identities and lifecycle facts; task bodies are fixed redacted test text.
const real02CoordinationCalls = [
  {
    name: "send_message", id: "code_ae65efac6c374585b992630a3e1156a7", iterationId: "iter:6",
    parentId: "call_3bb7c61df9dc45a2ae17d0b8b230afd9", cellId: "cell_f5878cbeaabf425ea1388dd9cdf48461",
    startedAt: 1795170535425, finishedAt: 1795170535451,
    parentStartedAt: 1795170535405, parentFinishedAt: 1795170535469,
  },
  {
    name: "followup_task", id: "code_17c46e4a92ec4080bdcc3706a208eee4", iterationId: "iter:7",
    parentId: "call_a74c944a747f4fe0825e7d6032155799", cellId: "cell_1bd2d815dbb3431baf1a04fde6590545",
    startedAt: 1795170540274, finishedAt: 1795170540331,
    parentStartedAt: 1795170540250, parentFinishedAt: 1795170541269,
    delegations: [{ agent_id: "subagent-98e551ca", name: "read_worker", status: "completed",
      started_at: 1795170540323, agent_path: "run_2a31812d9ca6/read_worker", accepted_at: 1795170540307 }],
  },
];

it.each(real02CoordinationCalls)("restores real-02 $name from its receipt without inventing a child start", (facts) => {
  const conversationId = "conv_mwou6172_r7isoc";
  const turnId = "run_2a31812d9ca6";
  const previous = useAppStore.getState();
  const body = "[已脱敏固定测试文本] 协作正文，仅用于离线保存恢复回归。";
  const summary = "[已脱敏固定测试文本] 工具执行摘要。";
  const registry = [
    { id: "subagent-98e551ca", displayName: "read_worker", agentPath: "run_2a31812d9ca6/read_worker", role: "subagent", status: "done" as const },
    { id: "subagent-9983e455", displayName: "edit_worker", agentPath: "run_2a31812d9ca6/edit_worker", role: "subagent", status: "done" as const },
    { id: "subagent-119170f1", displayName: "run_worker", agentPath: "run_2a31812d9ca6/run_worker", role: "subagent", status: "done" as const },
  ];
  const record: ToolCallRecord = {
    id: facts.id, name: facts.name, args: { target: "/root/read_worker", message: body },
    status: "success", startedAt: facts.startedAt, finishedAt: facts.finishedAt,
    resultKind: "subagent", activityKind: "genericTool", visibility: "timeline", displayHint: facts.name,
    groupId: facts.iterationId, iterationId: facts.iterationId, stepId: facts.id, turnId, phase: "tool",
    callSource: { kind: "code_mode", parent_call_id: facts.parentId, cell_id: facts.cellId, runtime_call_id: "1" },
    ...("delegations" in facts ? { delegations: facts.delegations } : {}),
  };
  const parent: ToolCallRecord = {
    id: facts.parentId, name: "tool_exec", args: { code: "// [已脱敏固定测试文本] 原父工具脚本已移除。" },
    status: "success", startedAt: facts.parentStartedAt, finishedAt: facts.parentFinishedAt, summary,
    resultKind: "generic", activityKind: "genericTool", visibility: "timeline", displayHint: "tool_exec",
    groupId: facts.iterationId, iterationId: facts.iterationId, stepId: facts.parentId, turnId, phase: "tool",
  };
  const finalBlock = { type: "text" as const, content: "[已脱敏固定测试文本] 已完成。", source: "model_final", status: "completed" as const };
  const stored: BackendTranscriptMessage = {
    id: "m-0e88d0d03ca3-a", role: "assistant", content: finalBlock.content, turn_id: turnId, terminal_status: "completed",
    blocks: [{ type: "tool_call", record: parent }, { type: "tool_call", record }, finalBlock],
    tool_calls: [parent, record],
  };
  const missingRecipient = hydrateMessages([stored]);
  const receipt: ToolResultEvent = {
    type: "tool_result", id: facts.id, status: "success", summary, recipient_id: registry[0].id,
    result_kind: "subagent", activity_kind: "genericTool", visibility: "timeline", call_source: record.callSource,
    group_id: facts.iterationId, iteration_id: facts.iterationId, step_id: facts.id, turn_id: turnId, phase: "tool",
    completed_at_ms: facts.finishedAt,
  };
  // A receipt adds its actual identity while retaining the followup's lifecycle facts.
  const receivedRecord = reduceToolCallResult(new Map([[record.id, record]]), receipt, facts.finishedAt).get(record.id)!;
  expect(receivedRecord.recipientId).toBe(registry[0].id);
  if (record.delegations) expect(receivedRecord.delegations).toEqual(record.delegations);
  else expect(receivedRecord.delegations).toEqual([]);
  const liveMessage: ChatMessage = { ...missingRecipient[0], blocks: [
    { type: "tool_call", record: parent }, { type: "tool_call", record: receivedRecord }, finalBlock,
  ] };
  // The two persisted containers represent one call; only the receipt field changes.
  const savedRecord = { ...record, recipientId: receivedRecord.recipientId };
  const restored = hydrateMessages([{ ...stored,
    blocks: [{ type: "tool_call", record: parent }, { type: "tool_call", record: savedRecord }, finalBlock],
    tool_calls: [parent, savedRecord],
  }]);
  const draw = (messages: ChatMessage[]) => {
    releaseConversationReadingState(conversationId);
    useAppStore.setState({ conversationId, focusedSubagentId: null, subagents: registry, viewMode: "normal" });
    const turn = projectMessagesToTurns(messages, false)[0];
    const view = render(<ChatTurn turn={turn} conversationId={conversationId} />);
    const disclosure = screen.queryByRole("button", { name: "展开处理步骤" });
    if (disclosure) fireEvent.click(disclosure);
    return view;
  };
  try {
    const before = draw(missingRecipient);
    const missingRows = before.container.querySelectorAll('.collaboration-cell[data-action="sent_message"]');
    expect(missingRows).toHaveLength(1);
    expect(missingRows[0].textContent).toBe("");
    expect(missingRows[0].querySelector(".mc-agent-avatar")).toBeNull();
    expect(screen.queryByRole("button", { name: "打开子智能体 read_worker" })).toBeNull();
    before.unmount();

    for (const messages of [[liveMessage], restored]) {
      const view = draw(messages);
      const rows = view.container.querySelectorAll('.collaboration-cell[data-action="sent_message"]');
      expect(rows).toHaveLength(1);
      const row = rows[0];
      expect(row.textContent).toBe("read_worker");
      expect(row.querySelectorAll(".mc-agent-avatar")).toHaveLength(1);
      expect(row.querySelector(".mc-agent-avatar")?.getAttribute("data-identity-index")).toBe(String(agentIdentity(registry[0].id).index));
      expect(row.querySelector(".collaboration-delegated-row")?.getAttribute("data-started")).toBe("false");
      expect(row.querySelector(".collaboration-delegated-start")).toBeNull();
      expect(view.container.textContent).not.toContain(body);
      fireEvent.click(screen.getByRole("button", { name: "打开子智能体 read_worker" }));
      expect(useAppStore.getState().focusedSubagentId).toBe(registry[0].id);
      expect(useAppStore.getState().subagents).toEqual(registry);
      view.unmount();
    }
  } finally {
    releaseConversationReadingState(conversationId);
    useAppStore.setState({ conversationId: previous.conversationId, focusedSubagentId: previous.focusedSubagentId,
      subagents: previous.subagents, viewMode: previous.viewMode, rightStackTab: previous.rightStackTab });
  }
});

describe("AgentTimeline wheel history guard", () => {
  it("ignores upward wheel inside scrollable command output, Ctrl+wheel zoom, horizontal wheel, and mid-timeline scrolling", () => {
    const onHistoryStartReached = vi.fn();
    const renderOutput = ({ cell, key }: { cell: AgentLoopProcessCell; key?: React.Key }) => (
      <div key={key}>
        {cell.kind === "exec" ? (
          <div data-testid="exec-scroll" style={{ overflowY: "auto", height: 100 }}>
            <div style={{ height: 2000 }}>{cell.command}</div>
          </div>
        ) : cell.id}
      </div>
    );
    const view = render(
      <div data-testid="outer-scroll" style={{ overflowY: "auto", height: 400 }}>
        <AgentTimeline cells={[exec("cmd-1", "echo long output"), exec("cmd-2", "echo second")]} renderCell={renderOutput} onHistoryStartReached={onHistoryStartReached} />
      </div>,
    );
    fireEvent.click(screen.getByRole("button", { name: "运行了命令" }));
    const inner = screen.getAllByTestId("exec-scroll")[0];
    Object.defineProperty(inner, "scrollHeight", { configurable: true, value: 2000 });
    Object.defineProperty(inner, "clientHeight", { configurable: true, value: 100 });
    Object.defineProperty(inner, "scrollTop", { configurable: true, writable: true, value: 600 });

    // Scrolling up inside scrolled command output must not trigger tool history load
    fireEvent.wheel(inner, { deltaY: -40 });
    expect(onHistoryStartReached).not.toHaveBeenCalled();

    // Ctrl+wheel zoom, horizontal wheel, and downward wheel at top must not trigger tool history load
    inner.scrollTop = 0;
    fireEvent.wheel(inner, { deltaY: -40, ctrlKey: true });
    fireEvent.wheel(inner, { deltaY: -10, deltaX: -40 });
    fireEvent.wheel(inner, { deltaY: 40 });
    expect(onHistoryStartReached).not.toHaveBeenCalled();

    // Outer viewport geometry: top edge far above viewport ignores wheel; near viewport allows wheel
    const outer = screen.getByTestId("outer-scroll");
    const timeline = view.container.querySelector(".agent-loop-timeline") as HTMLElement;
    outer.getBoundingClientRect = () => ({ top: 100, height: 400 } as DOMRect);
    timeline.getBoundingClientRect = () => ({ top: -300, height: 900 } as DOMRect);
    fireEvent.wheel(inner, { deltaY: -40 });
    expect(onHistoryStartReached).not.toHaveBeenCalled();

    timeline.getBoundingClientRect = () => ({ top: 50, height: 900 } as DOMRect);
    fireEvent.wheel(inner, { deltaY: -40 });
    expect(onHistoryStartReached).toHaveBeenCalledOnce();
  });

  it("allows reading full long thinking content without 8.75rem maxHeight or bottom mask clipping when expanded", () => {
    const longThinking: AgentLoopProcessCell = {
      kind: "thinking",
      id: "long-thought",
      content: Array.from({ length: 12 }, (_, i) => `Line ${i + 1}: detailed reasoning step`).join("\n"),
      isStreaming: false,
      collapsible: true,
      createdAt: 1,
    };
    const { container } = render(
      <AgentTimeline
        cells={[longThinking, exec("after-thought", "echo done")]}
        renderCell={renderCell}
      />,
    );
    const toggle = container.querySelector<HTMLButtonElement>(".agent-loop-thinking-toggle");
    expect(toggle).toBeTruthy();
    fireEvent.click(toggle!);
    const body = container.querySelector<HTMLElement>(".agent-loop-timeline-group-items");
    expect(body).toBeTruthy();
    expect(body!.style.maxHeight).toBe("");
    expect(body!.style.maskImage).toBe("");
    expect(body!.textContent).toContain("Line 12: detailed reasoning step");
  });
});
