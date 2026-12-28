/* @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Profiler, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyRuntimeSessionSnapshot } from "../chat/session-events";

const { sessionRowRenderMock } = vi.hoisted(() => ({
  sessionRowRenderMock: vi.fn(),
}));

vi.mock("./SessionRow", async () => {
  const React = await import("react");
  const MockSessionRow = React.memo((props: Record<string, any>) => {
    sessionRowRenderMock(props.conversation.id);
    return React.createElement(
      "div",
      { "data-testid": `mock-session-row-${props.conversation.id}`, "data-status": props.sessionStatus },
      React.createElement(
        "button",
        {
          type: "button",
          "aria-label": `打开菜单 ${props.conversation.title}`,
          onClick: () => props.onSetMenuFor(props.menuOpen ? null : props.rowId || props.conversation.id),
        },
        props.conversation.title,
      ),
    );
  });
  return { SessionRow: MockSessionRow };
});

vi.mock("../desktop/runtime", () => ({
  isDesktop: () => false,
  desktop: () => undefined,
  revealPath: vi.fn(),
}));

vi.mock("../overlays/ToastContainer", () => ({
  pushToast: vi.fn(),
}));

vi.mock("../protocol/ws-outbox", () => ({
  sendClientCommand: vi.fn(() => true),
  sendClientCommandAwaitResult: vi.fn(async (command: { type: string }) => ({
    type: "command_result",
    command: command.type,
    level: "success",
    message: "",
    data: {},
  })),
  sendConversationDeleteCommand: vi.fn(async () => true),
  commandResultSucceeded: () => true,
}));

import { useAppStore } from "../stores";
import { ConversationsTab } from "./ConversationsTab";
import * as markdown from "../lib/markdown";

function ParentWithUnrelatedUpdates() {
  const [, setTick] = useState(0);
  const [activeConversationId, setActiveConversationId] = useState("conv-a");
  return (
    <>
      <button type="button" onClick={() => setTick((value) => value + 1)}>父级无关更新</button>
      <button type="button" onClick={() => setActiveConversationId("conv-b")}>切换活动会话</button>
      <ConversationsTab
        conversationId={activeConversationId}
        onSetConfirmDialog={(dialog) => void dialog}
      />
    </>
  );
}

describe("ConversationsTab row rendering performance", () => {
  beforeEach(() => {
    sessionRowRenderMock.mockClear();
    useAppStore.setState({
      conversationId: "conv-a",
      conversations: [
        { id: "conv-a", title: "Task A", updatedAt: "2026-08-15T00:00:00.000Z" },
        { id: "conv-b", title: "Task B", updatedAt: "2026-08-15T00:00:01.000Z" },
        { id: "conv-c", title: "Task C", updatedAt: "2026-08-15T00:00:02.000Z" },
      ],
      conversationMessages: {},
      conversationStreaming: {},
      conversationHydration: {},
      recentWorkspaces: [],
      isConnected: false,
      isStreaming: false,
      pendingApproval: null,
      approvalQueue: [],
      pendingDiffReview: null,
      diffReviewQueue: [],
      pendingAskUser: null,
      askUserQueue: [],
      runtimeSession: null,
      workingDirectory: "",
      workspaceGit: null,
    });
  });

  afterEach(() => { cleanup(); vi.restoreAllMocks(); });

  it("keeps explicitly opened attached threads out of recent and pinned rows", () => {
    useAppStore.setState(state => ({ conversationId: "attached", conversations: [...state.conversations,
      { id: "attached", title: "Attached task", updatedAt: "2026-08-16T00:00:00.000Z", attachedToThreadId: "conv-a", pinned: true },
    ], pinnedConversationIds: ["attached"] }));
    render(<ConversationsTab conversationId="attached" onSetConfirmDialog={vi.fn()} />);
    expect(screen.queryByTestId("mock-session-row-attached")).toBeNull();
    expect(screen.getByTestId("mock-session-row-conv-a")).toBeTruthy();
    expect(useAppStore.getState().conversationId).toBe("attached");
  });

  it("ignores progress-only runtime updates but projects the actual approval owner", () => {
    const committed = vi.fn();
    render(<Profiler id="sidebar" onRender={committed}><ConversationsTab conversationId="conv-a" onSetConfirmDialog={vi.fn()} /></Profiler>);
    committed.mockClear(); sessionRowRenderMock.mockClear();
    act(() => useAppStore.setState({ runtimeSession: { active_conversation_id: "conv-a", task_summary: { phase: "plan" }, pending_approvals: [], pending_approval_count: 0 } }));
    act(() => useAppStore.setState({ runtimeSession: { active_conversation_id: "conv-a", task_summary: { phase: "execute" }, pending_approvals: [], pending_approval_count: 0 } }));
    expect(committed).not.toHaveBeenCalled();
    expect(sessionRowRenderMock).not.toHaveBeenCalled();
    act(() => useAppStore.setState({ runtimeSession: { active_conversation_id: "conv-a", pending_approval_count: 1,
      pending_approvals: [{ request_id: "question-b", type: "control_request", subtype: "elicitation", conversation_id: "conv-b" }] } }));
    expect(sessionRowRenderMock.mock.calls.map(([id]) => id)).toEqual(["conv-b"]);
    expect(screen.getByTestId("mock-session-row-conv-b").getAttribute("data-status")).toBe("waiting");
    expect(screen.getByTestId("mock-session-row-conv-a").getAttribute("data-status")).toBe("idle");
  });

  it("keeps sidebar rows out of repeated runtime mode acknowledgements", () => {
    useAppStore.setState({ conversationId: "conv-a", agentMode: "build" });
    useAppStore.getState().syncConversationAgentMode("build", "conv-a", undefined, 1);
    const committed = vi.fn();
    render(<Profiler id="sidebar" onRender={committed}><ConversationsTab conversationId="conv-a" onSetConfirmDialog={vi.fn()} /></Profiler>);
    committed.mockClear(); sessionRowRenderMock.mockClear();
    for (const phase of ["plan", "execute", "execute", "finalize"]) {
      act(() => applyRuntimeSessionSnapshot({ active_conversation_id: "conv-a", agent_mode: "build", agent_mode_revision: 1,
        task_summary: { phase }, pending_approvals: [], pending_approval_count: 0 }, "conv-a"));
    }
    expect(committed).not.toHaveBeenCalled();
    expect(sessionRowRenderMock).not.toHaveBeenCalled();
    expect(useAppStore.getState().runtimeSession?.task_summary?.phase).toBe("finalize");
  });

  it("does not reparse activity summaries when opening an unrelated row menu", () => {
    useAppStore.setState(state => ({ conversations: state.conversations.map(chat => ({ ...chat, updatedAt: new Date().toISOString(), summary: `Assistant: **${chat.title}** actual result` })) }));
    const parse = vi.spyOn(markdown, "fromMarkdown");
    render(<ConversationsTab conversationId="conv-a" activityView onSetConfirmDialog={vi.fn()} />);
    expect(parse).toHaveBeenCalledTimes(3);
    parse.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "打开菜单 Task A" }));
    expect(parse).not.toHaveBeenCalled();
    expect(screen.getByText("Task B actual result")).toBeTruthy();
  });

  it("re-renders only the affected row when a menu opens or the active session changes", () => {
    render(<ParentWithUnrelatedUpdates />);
    expect(sessionRowRenderMock).toHaveBeenCalledTimes(3);

    sessionRowRenderMock.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "父级无关更新" }));
    expect(sessionRowRenderMock).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "切换活动会话" }));
    expect(sessionRowRenderMock.mock.calls.map(([id]) => id)).toHaveLength(2);
    expect(sessionRowRenderMock.mock.calls.map(([id]) => id)).toEqual(expect.arrayContaining(["conv-a", "conv-b"]));

    sessionRowRenderMock.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "打开菜单 Task A" }));
    expect(sessionRowRenderMock.mock.calls.map(([id]) => id)).toEqual(["conv-a"]);

  });
});
