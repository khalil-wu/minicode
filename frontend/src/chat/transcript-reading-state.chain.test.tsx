/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ChatTurn } from "./components/ChatTurn";
import { MessageList } from "./MessageList";
import { useAppStore } from "../stores";
import { projectMessagesToTurns } from "./chat-surface-state";
import { conversationReadingState, releaseConversationReadingState } from "./transcript-reading-state";
import type { ChatMessage } from "../stores/types";
import type { ChatTurnState } from "./cells/cell-types";

vi.hoisted(() => Object.defineProperty(globalThis, "matchMedia", { configurable: true,
  value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) }));

const owner = "reading-owner";
const messages: ChatMessage[] = [
  { id: "user", role: "user", content: "检查记录", artifacts: [], timestamp: 1 },
  { id: "assistant", role: "assistant", content: "已完成", artifacts: [], timestamp: 2,
    terminalStatus: "completed", blocks: [
      { type: "tool_call", record: { id: "read", name: "read_file", args: { file_path: "README.md" },
        outputPreview: "真实文件内容", status: "success", startedAt: 3, finishedAt: 4 } },
      { type: "text", itemId: "answer", content: "已完成", source: "model_final", status: "completed", isStreaming: false },
    ] },
];
beforeEach(() => {
  releaseConversationReadingState(owner);
  releaseConversationReadingState("reading-other");
  useAppStore.setState({ conversationId: owner, conversations: [{ id: owner, title: "Reading", updatedAt: "2026-10-09" }],
    messages, isStreaming: false, viewMode: "normal", workingDirectory: "", turnDiffs: {}, pendingConversationSwitchId: null,
    messageRevealTarget: null, conversationHydration: {}, conversationHistoryPages: {} });
});
afterEach(() => { cleanup(); releaseConversationReadingState(owner); releaseConversationReadingState("reading-other"); });

it("does not re-render or rescan a thousand completed tool rows when only the live answer grows", () => {
  const deltaKindReads = [10, 1000].map((length) => {
    let kindReads = 0;
    const committedCells: ChatTurnState["committedCells"] = Array.from({ length }, (_, index) => ({
      get kind() { kindReads++; return "activity" as const; }, id: `tool-${index}`, activityKind: "fileRead" as const,
      title: `Read ${index}`, status: "done" as const, startedAt: 1, collapsed: true, segment: 1, segmentClosed: true,
    }));
    const turn: ChatTurnState = { id: `long-turn-${length}`, userCell: null, committedCells, finalAnswerCell: null, startedAt: 1,
      status: "streaming", activeCell: { kind: "streaming_assistant_tail", id: "live", partialMarkdown: "开始回答", updatedAt: 1 } };
    const view = render(<ChatTurn turn={turn} conversationId={owner} />);
    const workGroup = view.container.querySelector(".agent-loop-timeline-group-work");
    expect(workGroup).not.toBeNull();
    const reads = [2, 3].map((updatedAt) => {
      kindReads = 0;
      const partialMarkdown = `开始回答，继续输出 ${updatedAt}`;
      view.rerender(<ChatTurn turn={{ ...turn, activeCell: { ...turn.activeCell!, partialMarkdown, updatedAt } }} conversationId={owner} />);
      expect(screen.getByText(partialMarkdown)).toBeTruthy();
      expect(view.container.querySelector(".agent-loop-timeline-group-work")).toBe(workGroup);
      // hasProcessContent short-circuits at the first activity. Its constant
      // metadata read must not grow into a scan or render of completed rows.
      expect(kindReads).toBeLessThanOrEqual(1);
      return kindReads;
    });
    view.unmount();
    return reads;
  });
  expect(deltaKindReads[1]).toEqual(deltaKindReads[0]);
});

it("retains the reader's process and tool disclosure through unmounts without borrowing another conversation's choices", () => {
  const turn = projectMessagesToTurns(messages, false)[0];
  let view = render(<ChatTurn turn={turn} conversationId={owner} />);
  fireEvent.click(screen.getByRole("button", { name: "展开处理步骤" }));
  fireEvent.click(screen.getByRole("button", { name: "展开活动详情" }));
  expect(screen.getByText("真实文件内容")).toBeTruthy();
  view.unmount();
  view = render(<ChatTurn turn={turn} conversationId="reading-other" />);
  expect(screen.getByRole("button", { name: "展开处理步骤" })).toBeTruthy();
  expect(screen.queryByText("真实文件内容")).toBeNull();
  view.unmount();
  view = render(<ChatTurn turn={turn} conversationId={owner} />);
  expect(screen.getByRole("button", { name: "收起处理步骤" })).toBeTruthy();
  expect(screen.getByText("真实文件内容")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "收起处理步骤" }));
  fireEvent.click(screen.getByRole("button", { name: "展开处理步骤" }));
  expect(screen.getByText("真实文件内容")).toBeTruthy();
  view.unmount();
  releaseConversationReadingState(owner);
  render(<ChatTurn turn={turn} conversationId={owner} />);
  expect(screen.getByRole("button", { name: "展开处理步骤" })).toBeTruthy();
});

it("retains the explicit open-group and file reading choices when a singleton completes and becomes standalone", () => {
  const live: ChatMessage[] = messages.map((message) => message.role === "assistant" ? { ...message,
    terminalStatus: undefined, isStreaming: true, blocks: message.blocks?.slice(0, 1) } : message);
  let view = render(<ChatTurn turn={projectMessagesToTurns(live, true)[0]} conversationId={owner} />);
  const workGroup = screen.getByRole("region", { name: "正在读取 README.md" });
  expect(workGroup.getAttribute("data-group-kind")).toBe("work");
  expect(workGroup.getAttribute("data-group-open")).toBe("true");
  expect(workGroup.getAttribute("data-processing")).toBe("true");
  const groupToggle = within(workGroup).getByRole("button", { name: "正在读取 README.md" });
  expect(groupToggle.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(groupToggle);
  expect(groupToggle.getAttribute("aria-expanded")).toBe("true");
  fireEvent.click(screen.getByRole("button", { name: "展开活动详情" }));
  view.unmount();
  view = render(<ChatTurn turn={projectMessagesToTurns(live, true)[0]} conversationId={owner} />);
  expect(within(screen.getByRole("region", { name: "正在读取 README.md" })).getByRole("button", { name: "正在读取 README.md" }).getAttribute("aria-expanded")).toBe("true");
  expect(screen.getByText("真实文件内容")).toBeTruthy();
  view.rerender(<ChatTurn turn={projectMessagesToTurns(messages, false)[0]} conversationId={owner} />);
  expect(screen.getByRole("button", { name: "收起处理步骤" })).toBeTruthy();
  expect(screen.getByText("真实文件内容")).toBeTruthy();
  expect(view.container.querySelector(".agent-loop-timeline-group-work")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "收起处理步骤" }));
  expect(screen.queryByText("真实文件内容")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "展开处理步骤" }));
  expect(screen.getByText("真实文件内容")).toBeTruthy();
  view.unmount();
  render(<ChatTurn turn={projectMessagesToTurns(messages, false)[0]} conversationId={owner} />);
  expect(screen.getByRole("button", { name: "收起处理步骤" })).toBeTruthy();
});

it("preserves a singleton's actual stdout and full-command selection across the open-to-standalone boundary and owner switches", () => {
  const command = "python -c 'print(\"actual singleton output\")'";
  const tool = { id: "single-command", name: "run_command", args: { command }, commandActions: [{ type: "unknown" as const, command }],
    status: "running" as const, startedAt: 3, stdoutPreview: "actual singleton output" };
  const running: ChatMessage[] = [messages[0], { id: "assistant", role: "assistant", content: "", artifacts: [], timestamp: 2,
    isStreaming: true, blocks: [{ type: "tool_call", record: tool }] }];
  const settled = [running[0], { ...running[1], blocks: [{ type: "tool_call" as const, record: { ...tool, status: "success" as const, finishedAt: 4, exitCode: 0 } }] }];
  const completed: ChatMessage[] = [running[0], { ...settled[1], content: "已完成", terminalStatus: "completed", isStreaming: false,
    blocks: [...settled[1].blocks!, { type: "text", itemId: "answer", content: "已完成", source: "model_final", status: "completed", isStreaming: false }] }];
  let view = render(<ChatTurn turn={projectMessagesToTurns(running, true)[0]} conversationId={owner} />);
  fireEvent.click(screen.getByRole("button", { name: `正在运行 ${command}` }));
  expect(screen.queryByText("actual singleton output")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /展开命令详情/ }));
  fireEvent.click(screen.getByRole("button", { name: `展开完整命令：${command}` }));
  expect(view.container.querySelector(".exec-cell-output-command")?.getAttribute("data-expanded")).toBe("true");
  expect(screen.getByText("actual singleton output")).toBeTruthy();
  const openGroup = view.container.querySelector(".agent-loop-timeline-group-work");
  view.rerender(<ChatTurn turn={projectMessagesToTurns(settled, true)[0]} conversationId={owner} />);
  expect(view.container.querySelector(".agent-loop-timeline-group-work")).toBe(openGroup);
  view.rerender(<ChatTurn turn={projectMessagesToTurns(completed, false)[0]} conversationId={owner} />);
  expect(view.container.querySelector(".agent-loop-timeline-group-work")).toBeNull();
  expect(screen.getByText("actual singleton output")).toBeTruthy();
  expect(view.container.querySelector(".exec-cell-output-command")?.getAttribute("data-expanded")).toBe("true");
  view.unmount();
  view = render(<ChatTurn turn={projectMessagesToTurns(completed, false)[0]} conversationId="reading-other" />);
  fireEvent.click(screen.getByRole("button", { name: "展开处理步骤" }));
  fireEvent.click(screen.getByRole("button", { name: /展开命令详情/ }));
  expect(view.container.querySelector(".exec-cell-output-command")?.getAttribute("data-expanded")).toBe("false");
  view.unmount();
  view = render(<ChatTurn turn={projectMessagesToTurns(completed, false)[0]} conversationId={owner} />);
  expect(screen.getByText("actual singleton output")).toBeTruthy();
  expect(view.container.querySelector(".exec-cell-output-command")?.getAttribute("data-expanded")).toBe("true");
});

it("restores scroll and paused follow after a pending switch unmounts the transcript", async () => {
  let view = render(<MessageList />);
  let scroll = screen.getByTestId("message-list-scroll");
  Object.defineProperty(scroll, "scrollHeight", { configurable: true, value: 1600 });
  Object.defineProperty(scroll, "clientHeight", { configurable: true, value: 400 });
  await waitFor(() => expect(scroll.scrollTop).toBe(1600));
  fireEvent.wheel(scroll, { deltaY: -120 });
  scroll.scrollTop = 420;
  fireEvent.scroll(scroll);
  view.unmount();
  expect(conversationReadingState(owner).viewport).toMatchObject({ scrollTop: 420, isFollowing: false });
  view = render(<MessageList />);
  scroll = screen.getByTestId("message-list-scroll");
  Object.defineProperty(scroll, "scrollHeight", { configurable: true, value: 1800 });
  Object.defineProperty(scroll, "clientHeight", { configurable: true, value: 400 });
  await waitFor(() => expect(scroll.scrollTop).toBe(420));
  act(() => useAppStore.setState({ isStreaming: true }));
  expect(scroll.scrollTop).toBe(420);
});

it("saves the owner's reading position before a shorter cached preview clamps the shared scroll element", async () => {
  const target = "reading-other";
  useAppStore.setState(state => ({ conversations: [...state.conversations, { id: target, title: "Short", updatedAt: "" }],
    conversationMessages: { [target]: [{ id: "short-user", role: "user", content: "Short cached conversation", artifacts: [], timestamp: 3 }] } }));
  const view = render(<MessageList />);
  const scroll = screen.getByTestId("message-list-scroll");
  let top = 0;
  const contentHeight = () => scroll.textContent?.includes("Short cached conversation") ? 400 : 1600;
  Object.defineProperties(scroll, {
    scrollHeight: { configurable: true, get: contentHeight },
    clientHeight: { configurable: true, value: 400 },
    scrollTop: { configurable: true, get: () => Math.min(top, contentHeight() - 400), set: (value: number) => { top = Math.min(value, contentHeight() - 400); } },
  });
  await waitFor(() => expect(scroll.scrollTop).toBe(1200));
  await act(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())));
  fireEvent.wheel(scroll, { deltaY: -120 });
  scroll.scrollTop = 420;
  fireEvent.scroll(scroll);
  view.rerender(<MessageList previewConversationId={target} />);
  await screen.findByText("Short cached conversation");
  expect(scroll.scrollTop).toBe(0);
  expect(conversationReadingState(owner).viewport).toMatchObject({ scrollTop: 420, isFollowing: false });
  view.rerender(<MessageList />);
  await waitFor(() => expect(scroll.scrollTop).toBe(420));
});

it("keeps standalone read evidence open when the complete answer arrives after narration", () => {
  const live: ChatMessage[] = messages.map((message) => message.role === "assistant" ? { ...message,
    content: "读取后继续核对", terminalStatus: undefined, isStreaming: true,
    blocks: [message.blocks![0], { type: "text", itemId: "continuing", content: "读取后继续核对",
      source: "model_preamble", status: "completed", isStreaming: false }],
  } : message);
  const liveTurn = projectMessagesToTurns(live, true)[0];
  let view = render(<ChatTurn turn={liveTurn} conversationId={owner} />);
  expect(view.container.querySelector(".agent-loop-timeline-group-work")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "展开活动详情" }));
  expect(screen.getByText("真实文件内容")).toBeTruthy();
  const completed = projectMessagesToTurns(messages, false)[0];
  expect(completed.id).toBe(liveTurn.id);
  view.rerender(<ChatTurn turn={completed} conversationId={owner} />);
  expect(screen.getByRole("button", { name: "收起处理步骤" })).toBeTruthy();
  expect(screen.getByText("真实文件内容")).toBeTruthy();
  expect(conversationReadingState(owner).lastInteractedTurn).toBe(liveTurn.id);
  view.unmount();
  view = render(<ChatTurn turn={completed} conversationId={owner} />);
  expect(screen.getByText("真实文件内容")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "收起处理步骤" }));
  expect(screen.queryByText("真实文件内容")).toBeNull();
});
