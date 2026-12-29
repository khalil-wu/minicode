/* @vitest-environment jsdom */

import { createRef, Profiler, startTransition, useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "../stores";
import type { ChatMessage, WorkspaceGitState } from "../stores/types";
import { fetchWorkspaceGitWorktree } from "../protocol/workspace";
import { useWorkspaceGit } from "../hooks/useWorkspaceGit";
import { invalidateProjectGitInventory } from "../hooks/useProjectGitInventory";
import { fetchProjectGitInventory, type ProjectGitInventoryResponse } from "../protocol/project-git-inventory";
import { ImagePreviewWorkspace } from "../components/image-preview/ImagePreviewWorkspace";
import { ChatSearch } from "./ChatSearch";
import { TranscriptSearchContext } from "./TranscriptSearchContext";
import { MessageList, type MessageListHandle } from "./MessageList";
import { resetThreadBookmarksForTests } from "./thread-bookmark-store";
import { handleDiffEvent } from "./diff-events";
import { hydrateMessages } from "./transcript-hydration";
import { projectMessagesToTurns, projectRecentMessagesToTurns } from "./chat-surface-state";
import type { ChatTurnState } from "./cells/cell-types";
import { ChatTurn } from "./components/ChatTurn";
import { releaseConversationReadingState } from "./transcript-reading-state";
import { revealConversationMessage } from "./reveal-conversation-message";

const surfaceProjectionHook = vi.hoisted(() => ({
  transformTurns: null as null | ((turns: ChatTurnState[]) => ChatTurnState[]),
}));

vi.mock("./chat-surface-state", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./chat-surface-state")>();
  return {
    ...actual,
    projectMessagesToTurns: (...args: Parameters<typeof projectMessagesToTurns>) => {
      const turns = actual.projectMessagesToTurns(...args);
      return surfaceProjectionHook.transformTurns ? surfaceProjectionHook.transformTurns(turns) : turns;
    },
    projectRecentMessagesToTurns: (...args: Parameters<typeof projectRecentMessagesToTurns>) => {
      const projected = actual.projectRecentMessagesToTurns(...args);
      return surfaceProjectionHook.transformTurns
        ? { ...projected, turns: surfaceProjectionHook.transformTurns(projected.turns) }
        : projected;
    },
  };
});

vi.mock("../protocol/workspace", async (importOriginal) => ({
  ...await importOriginal<typeof import("../protocol/workspace")>(),
  fetchWorkspaceGitWorktree: vi.fn(),
}));

vi.mock("../protocol/project-git-inventory", async (importOriginal) => ({
  ...await importOriginal<typeof import("../protocol/project-git-inventory")>(),
  fetchProjectGitInventory: vi.fn(),
}));

const GitAwareHome = () => {
  useWorkspaceGit();
  return <MessageList />;
};

vi.mock("../workspace/open-workspace-folder", () => ({
  openWorkspaceFolder: vi.fn(),
}));

vi.hoisted(() => {
  Object.defineProperty(globalThis, "matchMedia", {
    configurable: true,
    writable: true,
    value: () => ({
      matches: false,
      media: "",
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }),
  });
});

const conversationMessages: ChatMessage[] = [
  {
    id: "user-1",
    role: "user",
    content: "请检查聊天 UI 输出。",
    artifacts: [],
    timestamp: 1,
  },
  {
    id: "assistant-1",
    role: "assistant",
    content: "最终答案：已经整理成 cell UI。",
    blocks: [
      {
        type: "tool_call",
        record: {
          id: "read-1",
          name: "read_file",
          args: { file_path: "frontend/src/chat/MessageList.tsx" },
          status: "success",
          startedAt: 2,
          finishedAt: 3,
        },
      },
      {
        type: "text",
        itemId: "agent-message",
        content: "最终答案：已经整理成 cell UI。",
        source: "model_final",
        status: "completed",
        isStreaming: false,
      },
    ],
    artifacts: [],
    timestamp: 4,
  },
];

const controlTranscriptFrames = () => {
  let now = 0;
  let nextFrame = 0;
  const frames = new Map<number, FrameRequestCallback>();
  const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
  const request = vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation(callback => {
    const id = ++nextFrame;
    frames.set(id, callback);
    return id;
  });
  const cancel = vi.spyOn(globalThis, "cancelAnimationFrame").mockImplementation(id => { frames.delete(id); });
  return {
    advance(milliseconds = 16) {
      now += milliseconds;
      const pending = [...frames.values()];
      frames.clear();
      act(() => { pending.forEach(callback => callback(now)); });
    },
    restore() { request.mockRestore(); cancel.mockRestore(); clock.mockRestore(); },
  };
};

describe("MessageList cell UI", () => {
  beforeEach(() => {
    releaseConversationReadingState("conv-message-list-test");
    releaseConversationReadingState("conv-message-list-other");
    localStorage.clear();
    vi.mocked(fetchWorkspaceGitWorktree).mockReset();
    invalidateProjectGitInventory();
    vi.mocked(fetchProjectGitInventory).mockReset().mockRejectedValue(new Error("Fixture inventory unavailable"));
    useAppStore.setState({
      conversationId: "conv-message-list-test",
      conversations: [{
        id: "conv-message-list-test",
        title: "Message list test",
        updatedAt: "2026-01-01T00:00:00.000Z",
      }],
      messages: conversationMessages,
      isStreaming: false,
      appMode: "chat",
      workspaceGit: null,
      recentWorkspaces: [],
      turnDiffs: {},
    });
  });

  afterEach(() => {
    cleanup();
    releaseConversationReadingState("conv-message-list-test");
    releaseConversationReadingState("conv-message-list-other");
    localStorage.clear();
    useAppStore.setState({
      conversationId: null,
      conversations: [],
      messages: [],
      isStreaming: false,
      turnDiffs: {},
      diffReview: null,
      gitReviewRequest: null,
      workingDirectory: "",
    });
  });

  it("isolates temporary turn bookmarks across owner changes and later ordinary saves", async () => {
    const saved = () => localStorage.getItem("minicode.thread.bookmarks.v1");
    const originalRect = Element.prototype.getBoundingClientRect;
    const bounds = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      if (this.hasAttribute("data-thread-user-message-navigation-content")) return new DOMRect(64, 0, 760, 480);
      return originalRect.call(this);
    });
    const select = (owner: string, temporary: boolean, message: string) => act(() => useAppStore.setState({
      conversationId: owner, conversations: [{ id: owner, title: "Fixture", ephemeral: temporary }],
      messages: Array.from({ length: 4 }, (_, i) => {
        const id = i ? "filler-" + i : message;
        return [
          { ...conversationMessages[0], id, turnId: id, timestamp: 2 * i + 1 },
          { ...conversationMessages[1], id: id + "-reply", turnId: id, timestamp: 2 * i + 2, blocks: [] },
        ];
      }).flat(),
    }));
    const markButton = async () => {
      const marker = await waitFor(() => {
        const first = document.querySelector<HTMLButtonElement>("[data-thread-user-message-navigation-item-id]");
        expect(first).toBeTruthy();
        return first!;
      });
      act(() => marker.focus());
      fireEvent.keyDown(marker, { key: "ArrowRight" });
      return screen.getByRole("dialog").querySelector<HTMLButtonElement>("button[aria-pressed]")!;
    };
    resetThreadBookmarksForTests();
    try {
      select("shared-owner", false, "turn");
      render(<MessageList />);
      fireEvent.click(await markButton());
      const original = saved();
      expect(JSON.parse(original!)).toEqual({ "shared-owner": ["turn"] });
      select("shared-owner", true, "turn");
      expect((await markButton()).getAttribute("aria-pressed")).toBe("false");
      fireEvent.click(await markButton());
      expect((await markButton()).getAttribute("aria-pressed")).toBe("true");
      select("private", true, "temporary-turn");
      fireEvent.click(await markButton());
      expect(saved()).toBe(original);
      select("different", false, "saved-turn");
      fireEvent.click(await markButton());
      expect(JSON.parse(saved()!)).toEqual({ "shared-owner": ["turn"], different: ["saved-turn"] });
      select("private", true, "temporary-turn");
      expect((await markButton()).getAttribute("aria-pressed")).toBe("true");
      fireEvent.click(await markButton());
      expect((await markButton()).getAttribute("aria-pressed")).toBe("false");
      expect(saved()).not.toContain("temporary-turn");
    } finally {
      bounds.mockRestore();
      resetThreadBookmarksForTests();
    }
  });

  it("previews cached target messages without switching the command owner or mixing drafts", async () => {
    const targetId = "conv-message-list-other";
    const targetMessages: ChatMessage[] = [
      { id: "target-user", role: "user", content: "Cached target question", artifacts: [], timestamp: 1 },
      { id: "target-reply", role: "assistant", content: "Cached target answer", artifacts: [], timestamp: 2 },
    ];
    useAppStore.setState(state => ({
      conversations: [...state.conversations, { id: targetId, title: "Other", updatedAt: "", workspaceRoot: "/other" }],
      conversationMessages: { [targetId]: targetMessages },
      pendingConversationSwitchId: targetId,
      draft: "source draft",
    }));
    const view = render(<MessageList previewConversationId={targetId} />);
    expect(await screen.findByText("Cached target question")).toBeTruthy();
    expect(screen.getByText("Cached target answer")).toBeTruthy();
    expect(screen.queryByText("请检查聊天 UI 输出。")).toBeNull();
    expect(view.container.querySelector<HTMLElement>('[data-testid="message-list-shell"]')?.inert).toBe(true);
    expect(useAppStore.getState().conversationId).toBe("conv-message-list-test");
    expect(useAppStore.getState().draft).toBe("source draft");
    expect(useAppStore.getState().messages).toBe(conversationMessages);
    view.rerender(<MessageList />);
    expect(await screen.findByText("请检查聊天 UI 输出。")).toBeTruthy();
    expect(screen.queryByText("Cached target question")).toBeNull();
  });

  it.each([1, 9, 12, 40])("retains the previous reply DOM and open details when appending to %i turns", async (count) => {
    const history: ChatMessage[] = Array.from({ length: count - 1 }, (_, index) => [
      { id: `history-user-${index}`, role: "user" as const, content: `question ${index}`, artifacts: [], timestamp: index },
      { id: `history-answer-${index}`, role: "assistant" as const, content: `answer ${index}`, artifacts: [], timestamp: index },
    ]).flat();
    useAppStore.setState({ messages: [...history, ...conversationMessages], viewMode: "normal" });
    const { container } = render(<MessageList />);
    fireEvent.click(screen.getByRole("button", { name: "展开处理步骤" }));
    const previousTurn = container.querySelector('[data-message-id="assistant-1"]');
    const previousAnswer = screen.getByText("最终答案：已经整理成 cell UI。");
    const previousTool = screen.getByTitle("frontend/src/chat/MessageList.tsx");
    const previousUser = screen.getByText("请检查聊天 UI 输出。");

    act(() => useAppStore.setState((state) => ({ messages: [...state.messages,
      { id: "appended-user", role: "user", content: "追加消息", artifacts: [], timestamp: 100 },
      { id: "appended-answer", role: "assistant", content: "", blocks: [], artifacts: [], timestamp: 101, isStreaming: true },
    ], isStreaming: true })));

    expect(container.querySelector('[data-message-id="assistant-1"]')).toBe(previousTurn);
    expect(screen.getByText("最终答案：已经整理成 cell UI。")).toBe(previousAnswer);
    expect(screen.getByTitle("frontend/src/chat/MessageList.tsx")).toBe(previousTool);
    expect(screen.getByText("请检查聊天 UI 输出。")).toBe(previousUser);
    expect(previousTurn?.querySelector('.agent-loop-process')?.getAttribute("data-collapsed")).toBe("false");
    expect(await screen.findByText("追加消息")).toBeTruthy();
    expect(screen.getByTestId("streaming-turn-tail").contains(previousTurn)).toBe(false);
  });

  it("opens every persisted parent file change without a parent file-tool receipt or Git tab", () => {
    const patch = (path: string) => `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1 @@\n+${path}\n`;
    const paths = ["ledger_check/parser.py", "tests/test_parser.py", "ledger_check/__main__.py"];
    const diff = paths.map(patch).join("");
    const messages = hydrateMessages([{ id: "parent-answer", role: "assistant", turn_id: "parent-turn", content: "Done", timestamp: 1,
      blocks: [{ type: "text", content: "Done", item_id: "final", source: "model_final", status: "completed" }],
      metadata: { turn_diff: { thread_id: "conv-message-list-test", conversation_id: "conv-message-list-test",
        turn_id: "parent-turn", message_id: "parent-answer", diff, revision: 5 } } }]);
    useAppStore.setState({ workingDirectory: "C:\\ledger", diffReview: null, gitReviewRequest: null });
    useAppStore.getState().hydrateConversationMessages("conv-message-list-test", messages, { activate: true });
    expect(useAppStore.getState().turnDiffs["conv-message-list-test"].diff).toBe(diff);
    const { container } = render(<MessageList />);
    expect(container.querySelectorAll(".diff-cell")).toHaveLength(1);
    for (const path of paths) expect(screen.getByText(path, { exact: true })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "查看变更", exact: true }));
    expect(useAppStore.getState().rightStackTab).toBe("diff");
    expect(useAppStore.getState().diffReview?.files.map((file) => file.path)).toEqual(paths);
    expect(useAppStore.getState().diffReview?.files.map((file) => file.patch)).toEqual(paths.map(patch));
  });

  it("shows a child journal's own change card without borrowing the concurrent parent or peer patch", () => {
    const own = "diff --git a/ledger_check/parser.py b/ledger_check/parser.py\n--- /dev/null\n+++ b/ledger_check/parser.py\n@@ -0,0 +1 @@\n+parser_ready = True\n";
    useAppStore.setState({ turnDiffs: { "conv-message-list-test": { threadId: "conv-message-list-test", turnId: "parent-turn", updatedAt: 1,
      diff: "diff --git a/tests/test_parser.py b/tests/test_parser.py\n--- /dev/null\n+++ b/tests/test_parser.py\n@@ -0,0 +1 @@\n+peer_ready = True\n" } } });
    const child = hydrateMessages([{ id: "child-answer", role: "assistant", turn_id: "child-turn", content: "Parser done", timestamp: 2,
      blocks: [{ type: "text", content: "Parser done", item_id: "child-final", source: "model_final", status: "completed" }],
      metadata: { turn_diff: { thread_id: "conv-message-list-test", conversation_id: "conv-message-list-test",
        turn_id: "child-turn", message_id: "child-answer", diff: own, revision: 3 } } }]);
    const { container } = render(<ChatTurn turn={projectMessagesToTurns(child, false)[0]} isTranscriptMode conversationId="conv-message-list-test" />);
    expect(container.querySelectorAll(".diff-cell")).toHaveLength(1);
    expect(screen.getByText("已编辑 parser.py", { selector: ".diff-cell-title" })).toBeTruthy();
    expect(container.querySelector(".diff-file-section")).toBeNull();
    expect(screen.queryByText("tests/test_parser.py")).toBeNull();
    expect(screen.queryByRole("button", { name: "撤销", exact: true })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "查看这一轮的变更", exact: true }));
    expect(useAppStore.getState().diffReview).toMatchObject({
      conversationId: "conv-message-list-test", selectedPath: "ledger_check/parser.py",
      files: [{ path: "ledger_check/parser.py", patch: own }],
    });
    expect(useAppStore.getState().diffReview?.files).toHaveLength(1);
  });

  it("uses turn-based HistoryCell rendering by default", () => {
    const { container } = render(<MessageList />);

    expect(container.querySelector(".chat-turn")).toBeTruthy();
    expect(screen.getByText("请检查聊天 UI 输出。")).toBeTruthy();
    expect(screen.getByText("最终答案：已经整理成 cell UI。")).toBeTruthy();
  });

  it("keeps the transcript fully opaque while switching conversations", async () => {
    render(<MessageList />);
    const scroll = screen.getByTestId("message-list-scroll");

    useAppStore.setState({
      conversationId: "conv-message-list-other",
      conversations: [{
        id: "conv-message-list-other",
        title: "Other conversation",
        updatedAt: "2026-01-01T00:00:00.000Z",
      }],
      messages: conversationMessages,
    });

    await waitFor(() => expect(scroll.style.opacity).toBe("1"));
    expect(scroll.className).not.toContain("transition-opacity");
  });

  it.each(["exact", "unavailable", "empty"] as const)("shows committed edit evidence after the reply: %s", (aggregate) => {
    useAppStore.setState({
      messages: [
        { ...conversationMessages[0], turnId: "turn-file-summary" },
        {
          ...conversationMessages[1],
          turnId: "turn-file-summary",
          blocks: [
            {
              type: "tool_call",
              record: {
                id: "edit-app",
                name: "apply_patch",
                args: { file_path: "src/app.ts" },
                status: "success",
                resultKind: "edit",
                activityKind: "fileChange",
                diff: { plus: 1, minus: 1, patch: "@@ -1 +1 @@\n-old\n+new" },
                startedAt: 2,
                finishedAt: 3,
              },
            },
            ...(conversationMessages[1].blocks?.slice(-1) ?? []),
          ],
          terminalStatus: "completed",
          isStreaming: false,
        },
      ],
    });

    if (aggregate !== "exact") handleDiffEvent({
      type: "turn.diff.updated", thread_id: "conv-message-list-test",
      conversation_id: "conv-message-list-test", turn_id: "turn-file-summary",
      diff: aggregate === "unavailable" ? null : "", revision: 2,
    });
    render(<MessageList />);

    const work = screen.getByLabelText("Agent 处理进度");
    const reply = screen.getByLabelText("Agent 回复");
    fireEvent.click(screen.getByRole("button", { name: "展开处理步骤" }));
    if (aggregate === "empty") {
      expect(screen.queryByLabelText("文件修改")).toBeNull();
      return;
    }
    const diff = screen.getByLabelText("文件修改");
    expect(work.querySelector(".diff-cell")).toBeNull();
    expect(diff.querySelector(".diff-cell")).toBeTruthy();
    expect(reply.compareDocumentPosition(diff) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(diff.querySelector(".diff-file-section")).toBeNull();
    expect(within(work).getByTitle("src/app.ts")).toBeTruthy();
    expect(work.querySelector(".activity-cell")).toBeTruthy();
    if (aggregate === "unavailable") {
      expect(screen.getByText("编辑记录 1 个文件")).toBeTruthy();
      expect(screen.queryByRole("button", { name: "撤销" })).toBeNull();
    } else {
      expect(within(diff).getByText("已编辑 app.ts", { selector: ".diff-cell-title" })).toBeTruthy();
    }
    fireEvent.click(within(diff).getByRole("button", { name: "查看这一轮的变更" }));
    expect(useAppStore.getState().diffReview).toMatchObject({
      conversationId: "conv-message-list-test", selectedPath: "src/app.ts",
      files: [{ path: "src/app.ts", patch: "@@ -1 +1 @@\n-old\n+new" }],
    });
  });

  it("marks Code mode for the wide conversation axis", () => {
    useAppStore.setState({ appMode: "code" });

    const { container } = render(<MessageList />);

    expect(container.querySelector(".message-list-content")?.getAttribute("data-layout-mode")).toBe("code");
  });

  it("uses the same code-layout conversation axis in Cowork mode", () => {
    useAppStore.setState({ appMode: "cowork" });

    const { container } = render(<MessageList />);

    expect(container.querySelector(".message-list-content")?.getAttribute("data-layout-mode")).toBe("code");
  });

  it("ignores the old localStorage legacy renderer escape hatch", () => {
    localStorage.setItem("minicode.legacyMessageUi", "1");

    const { container } = render(<MessageList />);

    expect(container.querySelector(".chat-turn")).toBeTruthy();
    expect(screen.getByText("最终答案：已经整理成 cell UI。")).toBeTruthy();
  });

  it("keeps an unbound empty chat quiet and prompt-first", () => {
    useAppStore.setState({
      messages: [],
      workingDirectory: "",
      currentModel: "",
      conversations: [{
        id: "conv-message-list-test",
        title: "Message list test",
        updatedAt: "2026-01-01T00:00:00.000Z",
      }],
    });

    render(<MessageList />);

    // Minimal home: just the greeting, nothing clickable above the composer.
    expect(screen.getByText("我们要构建什么？")).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("does not repeat workspace and model metadata in bound empty chats", () => {
    useAppStore.setState({
      messages: [],
      workingDirectory: "C:/repo/MiniCode",
      currentModel: "gpt-5",
      conversations: [{
        id: "conv-message-list-test",
        title: "Message list test",
        updatedAt: "2026-01-01T00:00:00.000Z",
      }],
    });

    render(<MessageList />);

    const heading = screen.getByRole("heading", { level: 1 });
    expect(heading).toBeTruthy();
    expect(heading.textContent).toBe("我们应该在MiniCode中做些什么？");
    expect(document.body.textContent).not.toContain("C:/repo/MiniCode");
    expect(document.body.textContent).not.toContain("gpt-5");
  });

  it("does not render stale messages when no visible active conversation exists", () => {
    useAppStore.setState({
      conversationId: null,
      conversations: [{
        id: "conv-archived",
        title: "Archived",
        updatedAt: "2026-01-01T00:00:00.000Z",
        archived: true,
      }],
      messages: conversationMessages,
      isStreaming: false,
      workingDirectory: "",
      currentModel: "",
    });

    render(<MessageList />);

    expect(screen.queryByText("请检查聊天 UI 输出。")).toBeNull();
    expect(screen.queryByText("最终答案：已经整理成 cell UI。")).toBeNull();
    expect(screen.getByText("我们要构建什么？")).toBeTruthy();
  });

  it("shows an optimistic first turn before conversation metadata arrives", async () => {
    useAppStore.setState({
      conversationId: null,
      conversations: [],
      messages: [
        {
          id: "u-local-first-turn",
          role: "user",
          content: "First query should appear immediately.",
          artifacts: [],
          timestamp: 1,
        },
        {
          id: "a-local-first-turn",
          role: "assistant",
          content: "",
          blocks: [],
          artifacts: [],
          timestamp: 1,
          isStreaming: true,
        },
      ],
      isStreaming: true,
    });

    render(<MessageList />);

    expect(await screen.findByText("First query should appear immediately.")).toBeTruthy();
    expect(screen.queryByText("今天想构建什么？")).toBeNull();
  });

  it("keeps queued prompts in the composer queue instead of duplicating them in history", () => {
    useAppStore.setState({
      messages: [
        ...conversationMessages,
        { id: "user-queued", role: "user", content: "queued follow-up", artifacts: [], timestamp: 5, queueState: "queued", queuePosition: 1, queueMessageId: "assistant-queued" },
        { id: "assistant-queued", role: "assistant", content: "", artifacts: [], timestamp: 5, queueState: "queued", queuePosition: 1, queueMessageId: "assistant-queued" },
      ],
      isStreaming: true,
    });

    render(<MessageList />);

    expect(screen.queryByText("queued follow-up")).toBeNull();
    expect(screen.getByText("最终答案：已经整理成 cell UI。")).toBeTruthy();
  });

  it("renders only recent turns by default and expands older history on demand", () => {
    const longConversation: ChatMessage[] = Array.from({ length: 42 }, (_, index) => ([
      {
        id: `user-${index}`,
        role: "user" as const,
        content: `old user ${index}`,
        artifacts: [],
        timestamp: index * 2,
      },
      {
        id: `assistant-${index}`,
        role: "assistant" as const,
        content: `answer ${index}`,
        blocks: [{
          type: "text" as const,
          itemId: `agent-message-${index}`,
          content: `answer ${index}`,
          source: "model_final",
          status: "completed" as const,
          isStreaming: false,
        }],
        artifacts: [],
        timestamp: index * 2 + 1,
      },
    ])).flat();
    useAppStore.setState({
      messages: longConversation,
      isStreaming: false,
      conversations: [{
        id: "conv-message-list-test",
        title: "Message list test",
        updatedAt: "2026-01-01T00:00:00.000Z",
      }],
    });

    render(<MessageList />);

    expect(screen.queryByText("old user 0")).toBeNull();
    expect(screen.getByText("answer 41")).toBeTruthy();

    fireEvent.wheel(screen.getByTestId("message-list-scroll"), { deltaY: -120 });

    expect(screen.queryByRole("button", { name: /显示更早的消息/ })).toBeNull();
    expect(screen.getByTestId("virtual-turn-list")).toBeTruthy();
  });

  it("virtualizes expanded history above the CC safety threshold", () => {
    const longConversation: ChatMessage[] = Array.from({ length: 205 }, (_, index) => ([
      { id: `virtual-user-${index}`, role: "user" as const, content: `virtual user ${index}`, artifacts: [], timestamp: index * 2 },
      {
        id: `virtual-assistant-${index}`,
        role: "assistant" as const,
        content: `virtual answer ${index}`,
        blocks: [{ type: "text" as const, itemId: `virtual-text-${index}`, content: `virtual answer ${index}`, status: "completed" as const, isStreaming: false }],
        artifacts: [],
        timestamp: index * 2 + 1,
      },
    ])).flat();
    useAppStore.setState({ messages: longConversation, isStreaming: false });

    render(<MessageList />);
    const beforeHeight = Number.parseFloat(screen.getByTestId("virtual-turn-list").style.height);
    fireEvent.wheel(screen.getByTestId("message-list-scroll"), { deltaY: -120 });

    expect(screen.getByTestId("virtual-turn-list")).toBeTruthy();
    expect(Number.parseFloat(screen.getByTestId("virtual-turn-list").style.height)).toBeGreaterThan(beforeHeight);
    expect(screen.queryByRole("button", { name: /显示更早的消息/ })).toBeNull();
  });

  it("renders the actively streaming turn outside historical rows", () => {
    useAppStore.setState({
      messages: [
        ...conversationMessages,
        { id: "stream-user", role: "user", content: "continue", artifacts: [], timestamp: 5 },
        { id: "stream-assistant", role: "assistant", content: "", blocks: [], artifacts: [], timestamp: 6, isStreaming: true },
      ],
      isStreaming: true,
    });

    render(<MessageList />);

    expect(screen.getByTestId("streaming-turn-tail")).toBeTruthy();
  });

  it("keeps the large bottom target and follows live height changes throughout the jump", async () => {
    const previousMotion = useAppStore.getState().reducedMotion;
    const previousPref = useAppStore.getState().reducedMotionPreference;
    useAppStore.setState({ reducedMotionPreference: "off", reducedMotion: false });
    const frames = controlTranscriptFrames();
    const view = render(<MessageList />);
    try {
      frames.advance();
      frames.advance();
      const scroll = screen.getByTestId("message-list-scroll");
      const scrollTo = vi.fn();
      let height = 1200;
      let top = 0;
      Object.defineProperty(scroll, "scrollHeight", { configurable: true, get: () => height });
      Object.defineProperty(scroll, "clientHeight", { configurable: true, value: 400 });
      Object.defineProperty(scroll, "scrollTop", {
        configurable: true,
        get: () => top,
        set: value => { top = Math.min(height - scroll.clientHeight, Math.max(0, value)); },
      });
      Object.defineProperty(scroll, "scrollTo", { configurable: true, value: scrollTo });
      fireEvent.scroll(scroll);

      const button = await screen.findByRole("button", { name: "回到底部" });
      expect(button).toBe(screen.getByTestId("scroll-to-bottom-button"));
      expect(button.className).toContain("mc-scroll-to-bottom");
      expect(button.getAttribute("data-visible")).toBe("true");
      expect(button.getAttribute("data-working")).toBe("false");
      expect(button.querySelector(".mc-scroll-to-bottom-surface")).toBeTruthy();
      const arrow = button.querySelector<SVGSVGElement>("svg.mc-scroll-to-bottom-arrow");
      expect(arrow).toBeTruthy();
      expect(arrow?.getAttribute("viewBox")).toBe("0 0 20 20");

      fireEvent.click(button);
      frames.advance();
      frames.advance(130);
      expect(top).toBeGreaterThan(0);
      expect(top).toBeLessThan(height - scroll.clientHeight);
      height = 1840;
      fireEvent.scroll(scroll);
      expect(screen.queryByRole("button", { name: "回到底部" })).toBeNull();
      const fadingButton = screen.getByTestId("scroll-to-bottom-button");
      expect(fadingButton.getAttribute("data-visible")).toBe("false");
      expect(fadingButton.getAttribute("aria-hidden")).toBe("true");
      expect(fadingButton.tabIndex).toBe(-1);
      frames.advance(130);
      frames.advance();
      expect(scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop).toBeLessThan(2);
      expect(scrollTo).not.toHaveBeenCalled();
      expect(screen.queryByRole("button", { name: "回到底部" })).toBeNull();
      expect(screen.getByTestId("scroll-to-bottom-button").getAttribute("data-visible")).toBe("false");
      expect(screen.getByTestId("scroll-to-bottom-button").getAttribute("aria-hidden")).toBe("true");
      expect(screen.getByTestId("scroll-to-bottom-button").tabIndex).toBe(-1);
    } finally {
      view.unmount();
      frames.restore();
      useAppStore.setState({ reducedMotion: previousMotion, reducedMotionPreference: previousPref });
    }
  });

  it.each([
    { gap: 800, spacer: "data-virtualized-turns-below", instant: false },
    { gap: 801, spacer: "data-virtualized-turns-below", instant: true },
    { gap: 801, spacer: "data-turn-activity-spacer", instant: true },
    { gap: 801, spacer: null, instant: false },
  ])("uses the desktop jump cutoff for $gap px with $spacer", ({ gap, spacer, instant }) => {
    const { reducedMotionPreference, reducedMotion } = useAppStore.getState();
    useAppStore.setState({ reducedMotionPreference: "off", reducedMotion: false });
    const frames = controlTranscriptFrames();
    const view = render(<MessageList />);
    try {
      frames.advance();
      frames.advance();
      const scroll = screen.getByTestId("message-list-scroll");
      const bottom = 1600;
      let top = bottom - gap;
      Object.defineProperties(scroll, {
        scrollHeight: { configurable: true, value: bottom + 400 },
        clientHeight: { configurable: true, value: 400 },
        scrollTop: { configurable: true, get: () => top, set: value => { top = Math.min(value, bottom); } },
      });
      if (spacer) scroll.firstElementChild!.setAttribute(spacer, "true");
      fireEvent.scroll(scroll);
      fireEvent.click(screen.getByRole("button", { name: "回到底部" }));
      expect(top).toBe(instant ? bottom : bottom - gap);
      // A callback timestamp can predate the input event within the same frame.
      frames.advance(-1);
      expect(top).toBe(instant ? bottom : bottom - gap);
      frames.advance(131);
      expect(top).toBe(instant ? bottom : bottom - gap / 8);
      frames.advance(130);
      expect(top).toBe(bottom);
    } finally {
      view.unmount();
      frames.restore();
      useAppStore.setState({ reducedMotionPreference, reducedMotion });
    }
  });

  it("routes only plain End on the focused transcript through the bottom jump", () => {
    const { reducedMotionPreference, reducedMotion } = useAppStore.getState();
    useAppStore.setState({ reducedMotionPreference: "on", reducedMotion: true });
    const view = render(<MessageList />);
    try {
      const scroll = screen.getByTestId("message-list-scroll");
      Object.defineProperties(scroll, {
        scrollHeight: { configurable: true, value: 2200 },
        clientHeight: { configurable: true, value: 400 },
        scrollTop: { configurable: true, writable: true, value: 200 },
      });
      const end = (init: KeyboardEventInit = {}) => fireEvent.keyDown(scroll, { key: "End", ...init });
      expect(end()).toBe(true);
      scroll.focus();
      for (const flag of ["shiftKey", "altKey", "ctrlKey", "metaKey", "repeat", "isComposing"]) {
        expect(end({ [flag]: true })).toBe(true);
      }
      expect(scroll.scrollTop).toBe(200);
      expect(end()).toBe(false);
      expect(scroll.scrollTop).toBe(2200);
    } finally {
      view.unmount();
      useAppStore.setState({ reducedMotionPreference, reducedMotion });
    }
  });

  it.each(["wheel", "keyboard", "scrollbar"])("hands an active bottom jump back to actual %s input", async (input) => {
    const previousMotion = useAppStore.getState().reducedMotion;
    const previousPref = useAppStore.getState().reducedMotionPreference;
    useAppStore.setState({ reducedMotionPreference: "off", reducedMotion: false });
    const frames = controlTranscriptFrames();
    const view = render(<MessageList />);
    try {
      frames.advance();
      frames.advance();
      const scroll = screen.getByTestId("message-list-scroll");
      let height = 1200;
      let top = 0;
      Object.defineProperty(scroll, "scrollHeight", { configurable: true, get: () => height });
      Object.defineProperty(scroll, "clientHeight", { configurable: true, value: 400 });
      Object.defineProperty(scroll, "scrollTop", {
        configurable: true,
        get: () => top,
        set: value => { top = Math.min(height - scroll.clientHeight, Math.max(0, value)); },
      });
      fireEvent.scroll(scroll);
      fireEvent.click(await screen.findByRole("button", { name: "回到底部" }));
      frames.advance();
      frames.advance(100);
      expect(top).toBeGreaterThan(0);
      expect(top).toBeLessThan(height - scroll.clientHeight);
      if (input === "wheel") fireEvent.wheel(scroll, { deltaY: -120 });
      else if (input === "keyboard") fireEvent.keyDown(scroll, { key: "PageUp" });
      else {
        const pointer = new Event("pointerdown", { bubbles: true });
        Object.defineProperty(pointer, "pointerType", { value: "mouse" });
        fireEvent(scroll, pointer);
      }
      const readingTop = Math.max(0, top - 100);
      scroll.scrollTop = readingTop;
      fireEvent.scroll(scroll);
      height = 1840;
      act(() => useAppStore.setState({ messages: [...conversationMessages, {
        id: "growing-after-jump", role: "assistant", content: "The reply continued while the user read history.",
        artifacts: [], timestamp: 5,
      }] }));
      frames.advance(300);
      frames.advance();
      expect(scroll.scrollTop).toBe(readingTop);
      const visibleButton = screen.getByTestId("scroll-to-bottom-button");
      expect(visibleButton.getAttribute("data-visible")).toBe("true");
      expect(screen.getByRole("button", { name: "回到底部" })).toBe(visibleButton);
    } finally {
      view.unmount();
      frames.restore();
      useAppStore.setState({ reducedMotion: previousMotion, reducedMotionPreference: previousPref });
    }
  });

  it("returns to the latest reply without smooth motion when reduced motion is enabled", async () => {
    const previousMotion = useAppStore.getState().reducedMotion;
    const previousPref = useAppStore.getState().reducedMotionPreference;
    useAppStore.setState({ reducedMotionPreference: "on", reducedMotion: true });
    const view = render(<MessageList />);
    try {
      const scroll = screen.getByTestId("message-list-scroll");
      const scrollTo = vi.fn();
      Object.defineProperty(scroll, "scrollHeight", { configurable: true, value: 1200 });
      Object.defineProperty(scroll, "clientHeight", { configurable: true, value: 400 });
      Object.defineProperty(scroll, "scrollTop", { configurable: true, writable: true, value: 0 });
      Object.defineProperty(scroll, "scrollTo", { configurable: true, value: scrollTo });
      fireEvent.scroll(scroll);
      fireEvent.click(await screen.findByRole("button", { name: "回到底部" }));
      await waitFor(() => expect(scroll.scrollTop).toBe(1200));
      expect(scrollTo).not.toHaveBeenCalled();
    } finally {
      view.unmount();
      useAppStore.setState({ reducedMotion: previousMotion, reducedMotionPreference: previousPref });
    }
  });

  it("follows streaming content when the user is already at the bottom", async () => {
    render(<MessageList />);
    const scroll = screen.getByTestId("message-list-scroll");
    Object.defineProperty(scroll, "clientHeight", { configurable: true, value: 400 });
    Object.defineProperty(scroll, "scrollHeight", { configurable: true, value: 1000 });
    Object.defineProperty(scroll, "scrollTop", { configurable: true, writable: true, value: 600 });

    Object.defineProperty(scroll, "scrollHeight", { configurable: true, value: 1320 });
    useAppStore.setState((state) => ({
      messages: state.messages.map((message) =>
        message.id === "assistant-1"
          ? {
              ...message,
              isStreaming: true,
              content: `${message.content} 新增流式内容。`,
              blocks: [
                ...(message.blocks ?? []),
                {
                  type: "text" as const,
                  itemId: "agent-message-streaming",
                  content: "新增流式内容。",
                  source: "model_final",
                  status: "partial" as const,
                  isStreaming: false,
                },
              ],
            }
          : message,
      ),
      isStreaming: true,
    }));

    await waitFor(() => {
      expect(scroll.scrollTop).toBe(1320);
    });
  });

  it.each([true, false])("follows the physical assistant after an admitted steer while preserving upstream reading (%s)", async (following) => {
    useAppStore.setState({ messages: [conversationMessages[0], { ...conversationMessages[1], content: "", blocks: [], isStreaming: true }], isStreaming: true });
    render(<MessageList />);
    const scroll = screen.getByTestId("message-list-scroll");
    Object.defineProperty(scroll, "clientHeight", { configurable: true, value: 400 });
    Object.defineProperty(scroll, "scrollHeight", { configurable: true, value: 1000 });
    Object.defineProperty(scroll, "scrollTop", { configurable: true, writable: true, value: 600 });
    await new Promise(resolve => setTimeout(resolve, 30));
    if (!following) { fireEvent.wheel(scroll, { deltaY: -120 }); scroll.scrollTop = 250; }
    act(() => useAppStore.getState().recordTurnUserInput({ id: "admitted-steer", role: "user", content: "Same-turn actual input",
      artifacts: [], timestamp: 10, steeredIntoMessageId: "assistant-1" }, "conv-message-list-test", "assistant-1"));
    expect(await screen.findAllByText("Same-turn actual input")).toHaveLength(1);
    expect(screen.getByTestId("streaming-turn-tail").querySelector('.chat-turn')?.getAttribute("data-message-id")).toBe("assistant-1");
    Object.defineProperty(scroll, "scrollHeight", { configurable: true, value: 1420 });
    act(() => useAppStore.setState(state => ({ messages: state.messages.map(message => message.id === "assistant-1" ? {
      ...message, content: "The original physical turn continues", blocks: [...message.blocks!, { type: "text", itemId: "continued-answer",
        content: "The original physical turn continues", source: "model_final", status: "partial", isStreaming: false }],
    } : message) })));
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(scroll.scrollTop).toBe(following ? 1420 : 250);
    expect(useAppStore.getState().messages.map(message => message.id)).toEqual(["user-1", "assistant-1", "admitted-steer"]);
  });

  it("does not steal scroll when the user has intentionally scrolled up", async () => {
    render(<MessageList />);
    const scroll = screen.getByTestId("message-list-scroll");
    Object.defineProperty(scroll, "clientHeight", { configurable: true, value: 400 });
    Object.defineProperty(scroll, "scrollHeight", { configurable: true, value: 1000 });
    Object.defineProperty(scroll, "scrollTop", { configurable: true, writable: true, value: 600 });

    fireEvent.wheel(scroll, { deltaY: -120 });
    scroll.scrollTop = 250;
    Object.defineProperty(scroll, "scrollHeight", { configurable: true, value: 1320 });
    useAppStore.setState((state) => ({
      messages: state.messages.map((message) =>
        message.id === "assistant-1"
          ? {
              ...message,
              isStreaming: true,
              content: `${message.content} 新增流式内容。`,
              blocks: [
                ...(message.blocks ?? []),
                {
                  type: "text" as const,
                  itemId: "agent-message-streaming",
                  content: "新增流式内容。",
                  source: "model_final",
                  status: "partial" as const,
                  isStreaming: false,
                },
              ],
            }
          : message,
      ),
      isStreaming: true,
    }));

    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(scroll.scrollTop).toBe(250);
  });

  it("anchors a new user's turn at the viewport start after the user was reading history", async () => {
    render(<MessageList />);
    const scroll = screen.getByTestId("message-list-scroll");
    Object.defineProperty(scroll, "clientHeight", { configurable: true, value: 400 });
    Object.defineProperty(scroll, "scrollHeight", { configurable: true, value: 1000 });
    Object.defineProperty(scroll, "scrollTop", { configurable: true, writable: true, value: 600 });

    fireEvent.wheel(scroll, { deltaY: -120 });
    scroll.scrollTop = 250;
    Object.defineProperty(scroll, "scrollHeight", { configurable: true, value: 1480 });
    scroll.getBoundingClientRect = () => ({ top: 100 } as DOMRect);
    act(() => useAppStore.setState((state) => ({
      messages: [
        ...state.messages,
        {
          id: "user-new",
          role: "user",
          content: "继续",
          artifacts: [],
          timestamp: 10,
        },
        {
          id: "assistant-new",
          role: "assistant",
          content: "",
          blocks: [],
          artifacts: [],
          timestamp: 11,
          isStreaming: true,
        },
      ],
      isStreaming: true,
    })));
    screen.getByTestId("streaming-turn-tail").getBoundingClientRect = () => ({ top: 930 } as DOMRect);

    await waitFor(() => {
      expect(scroll.scrollTop).toBe(1080);
    });
  });

  it("reserves only the newest turn from the actual viewport and tracks composer resize without stealing reading", async () => {
    const observers: Array<{ callback: ResizeObserverCallback; targets: Set<Element> }> = [];
    vi.stubGlobal("ResizeObserver", class {
      entry: { callback: ResizeObserverCallback; targets: Set<Element> };
      constructor(callback: ResizeObserverCallback) { this.entry = { callback, targets: new Set() }; observers.push(this.entry); }
      observe(target: Element) { this.entry.targets.add(target); }
      disconnect() { this.entry.targets.clear(); }
    });
    const { container } = render(<MessageList />);
    const scroll = screen.getByTestId("message-list-scroll");
    scroll.style.paddingTop = "16px";
    scroll.style.paddingBottom = "24px";
    Object.defineProperty(scroll, "clientHeight", { configurable: true, value: 640 });
    Object.defineProperty(scroll, "scrollHeight", { configurable: true, value: 1400 });
    Object.defineProperty(scroll, "scrollTop", { configurable: true, writable: true, value: 760 });
    const resize = (height = scroll.clientHeight - 40) => act(() => { observers.filter(observer => observer.targets.has(scroll))
      .forEach(observer => observer.callback([{ target: scroll, contentRect: { height } } as ResizeObserverEntry], {} as ResizeObserver)); });
    resize();
    expect(scroll.style.getPropertyValue("--reply-viewport-height")).toBe("");
    expect(container.querySelectorAll('[data-reply-viewport="true"]')).toHaveLength(1);
    expect(screen.getByTestId("latest-turn-tail").style.minHeight).toBe("600px");
    await waitFor(() => expect(scroll.scrollTop).toBe(1400));

    fireEvent.wheel(scroll, { deltaY: -120 });
    scroll.scrollTop = 250;
    Object.defineProperty(scroll, "clientHeight", { configurable: true, value: 440 });
    resize();
    expect(screen.getByTestId("latest-turn-tail").style.minHeight).toBe("400px");
    resize(0);
    expect(screen.getByTestId("latest-turn-tail").style.minHeight).toBe("400px");
    resize(400);
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(scroll.scrollTop).toBe(250);
  });

  it("uses natural turn heights and keeps its position while transcript search is active", async () => {
    const { rerender } = render(<MessageList />);
    const scroll = screen.getByTestId("message-list-scroll");
    Object.defineProperty(scroll, "clientHeight", { configurable: true, value: 400 });
    Object.defineProperty(scroll, "scrollHeight", { configurable: true, value: 1000 });
    Object.defineProperty(scroll, "scrollTop", { configurable: true, writable: true, value: 600 });
    rerender(<MessageList searchActive />);
    expect(screen.getByTestId("latest-turn-tail").getAttribute("data-reply-viewport")).toBe("false");
    expect(screen.getByTestId("latest-turn-tail").style.minHeight).toBe("");
    act(() => useAppStore.setState(state => ({ messages: [...state.messages,
      { id: "search-user", role: "user", content: "keep the search view", artifacts: [], timestamp: 10 }], isStreaming: true })));
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(scroll.scrollTop).toBe(600);
  });

  it("keeps the reading position when a new assistant reply starts after scrolling up", async () => {
    render(<MessageList />);
    const scroll = screen.getByTestId("message-list-scroll");
    Object.defineProperty(scroll, "clientHeight", { configurable: true, value: 400 });
    Object.defineProperty(scroll, "scrollHeight", { configurable: true, value: 1000 });
    Object.defineProperty(scroll, "scrollTop", { configurable: true, writable: true, value: 600 });

    fireEvent.wheel(scroll, { deltaY: -120 });
    scroll.scrollTop = 250;
    Object.defineProperty(scroll, "scrollHeight", { configurable: true, value: 1420 });
    useAppStore.setState((state) => ({
      messages: [
        ...state.messages,
        {
          id: "assistant-new",
          role: "assistant",
          content: "",
          blocks: [],
          artifacts: [],
          timestamp: 10,
          isStreaming: true,
        },
      ],
      isStreaming: true,
    }));

    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(scroll.scrollTop).toBe(250);
  });

  it("renders the top scroll fade overlay only when conversation messages are visible", () => {
    const { rerender } = render(<MessageList />);
    const fade = screen.getByTestId("message-list-top-fade");
    expect(fade.getAttribute("aria-hidden")).toBe("true");
    expect(fade.hidden).toBe(false);

    act(() => useAppStore.setState({ messages: [] }));
    rerender(<MessageList />);
    expect(screen.getByTestId("message-list-top-fade").hidden).toBe(true);
  });

  it("applies the 112px threshold and subtracts the trailing response spacer height", () => {
    const observers: Array<{ callback: ResizeObserverCallback; targets: Set<Element> }> = [];
    vi.stubGlobal("ResizeObserver", class {
      entry: { callback: ResizeObserverCallback; targets: Set<Element> };
      constructor(callback: ResizeObserverCallback) { this.entry = { callback, targets: new Set() }; observers.push(this.entry); }
      observe(target: Element) { this.entry.targets.add(target); }
      disconnect() { this.entry.targets.clear(); }
    });
    const frames = controlTranscriptFrames();
    const view = render(<MessageList />);
    try {
      frames.advance();
      frames.advance();
      const scroll = screen.getByTestId("message-list-scroll");
      let top = 800;
      Object.defineProperty(scroll, "scrollHeight", { configurable: true, value: 1200 });
      Object.defineProperty(scroll, "clientHeight", { configurable: true, value: 400 });
      Object.defineProperty(scroll, "scrollTop", {
        configurable: true,
        get: () => top,
        set: (value: number) => { top = value; },
      });

      top = 688;
      fireEvent.scroll(scroll);
      expect(screen.getByTestId("scroll-to-bottom-button").getAttribute("data-visible")).toBe("false");
      expect(screen.queryByRole("button", { name: "回到底部" })).toBeNull();

      top = 687;
      fireEvent.scroll(scroll);
      expect(screen.getByTestId("scroll-to-bottom-button").getAttribute("data-visible")).toBe("true");
      expect(screen.getByRole("button", { name: "回到底部" })).toBeTruthy();

      act(() => {
        observers.filter(observer => observer.targets.has(scroll)).forEach(observer =>
          observer.callback([{ target: scroll, contentRect: { height: 400 } } as ResizeObserverEntry], {} as ResizeObserver));
      });
      const tail = screen.getByTestId("latest-turn-tail");
      const tailContent = tail.firstElementChild as HTMLElement;
      vi.spyOn(tail, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 500, 320));
      vi.spyOn(tailContent, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 500, 120));

      top = 488;
      fireEvent.scroll(scroll);
      expect(screen.getByTestId("scroll-to-bottom-button").getAttribute("data-visible")).toBe("false");
      expect(screen.queryByRole("button", { name: "回到底部" })).toBeNull();

      top = 487;
      fireEvent.scroll(scroll);
      expect(screen.getByTestId("scroll-to-bottom-button").getAttribute("data-visible")).toBe("true");
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      view.unmount();
      frames.restore();
    }
  });

  it("shows working dots inside the dual-layer button while streaming off-bottom and clears them when idle", async () => {
    act(() => useAppStore.setState({
      messages: [
        ...conversationMessages,
        { id: "stream-user", role: "user", content: "continue", artifacts: [], timestamp: 5 },
        { id: "stream-assistant", role: "assistant", content: "streaming reply", blocks: [], artifacts: [], timestamp: 6, isStreaming: true },
      ],
      isStreaming: true,
    }));
    const view = render(<MessageList />);
    try {
      const scroll = screen.getByTestId("message-list-scroll");
      Object.defineProperties(scroll, {
        scrollHeight: { configurable: true, value: 1200 },
        clientHeight: { configurable: true, value: 400 },
        scrollTop: { configurable: true, writable: true, value: 600 },
      });
      fireEvent.scroll(scroll);
      const button = await screen.findByRole("button", { name: "回到底部" });
      expect(button.getAttribute("data-visible")).toBe("true");
      expect(button.getAttribute("data-working")).toBe("true");
      const surface = button.querySelector<HTMLElement>(".mc-scroll-to-bottom-surface");
      expect(surface).toBeTruthy();
      expect(surface?.querySelectorAll(".mc-scroll-to-bottom-dots-wrap .mc-working-dot")).toHaveLength(3);
      expect(surface?.querySelector("svg.mc-scroll-to-bottom-arrow")?.getAttribute("viewBox")).toBe("0 0 20 20");

      const dots = surface?.querySelector(".mc-working-dots");
      scroll.scrollTop = 800;
      fireEvent.scroll(scroll);
      expect(button.getAttribute("data-visible")).toBe("false");
      expect(button.getAttribute("data-working")).toBe("true");
      expect(button.tabIndex).toBe(-1);
      expect(button.querySelector(".mc-working-dots")).toBe(dots);
      scroll.scrollTop = 600;
      fireEvent.scroll(scroll);
      expect(button.getAttribute("data-visible")).toBe("true");
      expect(button.querySelector(".mc-working-dots")).toBe(dots);

      act(() => useAppStore.setState({
        messages: [
          ...conversationMessages,
          { id: "stream-user", role: "user", content: "continue", artifacts: [], timestamp: 5 },
          { id: "stream-assistant", role: "assistant", content: "done reply", blocks: [], artifacts: [], timestamp: 6, isStreaming: false },
        ],
        isStreaming: false,
      }));
      expect(button.getAttribute("data-working")).toBe("false");
      expect(button.querySelectorAll(".mc-working-dot")).toHaveLength(0);
    } finally {
      view.unmount();
    }
  });

  it("pauses decorative working dot animation when document becomes hidden", async () => {
    const originalHidden = Object.getOwnPropertyDescriptor(document, "hidden");
    let isHidden = false;
    Object.defineProperty(document, "hidden", { configurable: true, get: () => isHidden });
    vi.stubGlobal("IntersectionObserver", class {
      private cb: IntersectionObserverCallback;
      constructor(callback: IntersectionObserverCallback) { this.cb = callback; }
      observe(target: Element) {
        this.cb([{ target, isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
      }
      unobserve() {}
      disconnect() {}
    });
    act(() => useAppStore.setState({
      messages: [
        ...conversationMessages,
        { id: "stream-user", role: "user", content: "continue", artifacts: [], timestamp: 5 },
        { id: "stream-assistant", role: "assistant", content: "streaming reply", blocks: [], artifacts: [], timestamp: 6, isStreaming: true },
      ],
      isStreaming: true,
    }));
    const view = render(<MessageList />);
    try {
      const scroll = screen.getByTestId("message-list-scroll");
      Object.defineProperties(scroll, {
        scrollHeight: { configurable: true, value: 1200 },
        clientHeight: { configurable: true, value: 400 },
        scrollTop: { configurable: true, writable: true, value: 600 },
      });
      fireEvent.scroll(scroll);
      const button = await screen.findByRole("button", { name: "回到底部" });
      const dots = button.querySelector<HTMLElement>(".mc-working-dots")!;
      expect(dots).toBeTruthy();
      expect(dots.style.getPropertyValue("--decorative-animation-play-state")).not.toBe("paused");

      isHidden = true;
      act(() => { document.dispatchEvent(new Event("visibilitychange")); });
      expect(dots.style.getPropertyValue("--decorative-animation-play-state")).toBe("paused");

      isHidden = false;
      act(() => { document.dispatchEvent(new Event("visibilitychange")); });
      expect(dots.style.getPropertyValue("--decorative-animation-play-state")).not.toBe("paused");
    } finally {
      view.unmount();
      vi.unstubAllGlobals();
      if (originalHidden) Object.defineProperty(document, "hidden", originalHidden);
      else delete (document as { hidden?: boolean }).hidden;
    }
  });

  it("never reverts a newly committed or completed turn to a stale deferred transcript snapshot", async () => {
    const view = render(<MessageList />);
    try {
      expect(screen.getByText("请检查聊天 UI 输出。")).toBeTruthy();

      const turn2User: ChatMessage = {
        id: "r35-turn2-user",
        role: "user",
        content: "Second turn after layout",
        artifacts: [],
        timestamp: 10,
      };
      const turn2Streaming: ChatMessage = {
        id: "r35-turn2-assistant",
        role: "assistant",
        content: "R35_START",
        blocks: [{ type: "text", itemId: "r35-final", content: "R35_START", source: "model_final", status: "streaming", isStreaming: true }],
        artifacts: [],
        timestamp: 11,
        isStreaming: true,
      };
      const turn2Completed: ChatMessage = {
        ...turn2Streaming,
        content: "R35_START ... R35_COMPLETE",
        blocks: [{ type: "text", itemId: "r35-final", content: "R35_START ... R35_COMPLETE", source: "model_final", status: "completed", isStreaming: false }],
        isStreaming: false,
        terminalStatus: "completed",
      };

      // Simulate streaming followed immediately by settled completion on the same owner.
      act(() => {
        useAppStore.setState({
          messages: [...conversationMessages, turn2User, turn2Streaming],
          isStreaming: true,
        });
      });
      // First mount of a new user message awaits async useLocalUserMessageFormat resolution (IndexedDB).
      expect(await screen.findByText("Second turn after layout")).toBeTruthy();

      act(() => {
        useAppStore.setState({
          messages: [...conversationMessages, turn2User, turn2Completed],
          isStreaming: false,
        });
      });
      // Settling must synchronously keep both the user message and final reply with zero stale revert.
      expect(screen.getByText("Second turn after layout")).toBeTruthy();
      expect(screen.getByText("R35_START ... R35_COMPLETE")).toBeTruthy();

      // Ordinary subsequent turn without re-entering streaming must also commit immediately.
      const turn3User: ChatMessage = {
        id: "r35-turn3-user",
        role: "user",
        content: "Third turn without reload",
        artifacts: [],
        timestamp: 12,
      };
      const turn3Assistant: ChatMessage = {
        id: "r35-turn3-assistant",
        role: "assistant",
        content: "R35_THIRD_COMPLETE",
        blocks: [{ type: "text", itemId: "r35-final-3", content: "R35_THIRD_COMPLETE", source: "model_final", status: "completed", isStreaming: false }],
        artifacts: [],
        timestamp: 13,
        isStreaming: false,
        terminalStatus: "completed",
      };
      act(() => {
        useAppStore.setState({
          messages: [...conversationMessages, turn2User, turn2Completed, turn3User, turn3Assistant],
          isStreaming: false,
        });
      });
      expect(screen.getByText("R35_THIRD_COMPLETE")).toBeTruthy();
      expect(await screen.findByText("Third turn without reload")).toBeTruthy();

      // Switch to owner B and back to owner A without leaking turns between owners.
      const ownerAMessages = useAppStore.getState().messages;
      const ownerBMessages: ChatMessage[] = [
        { id: "owner-b-user", role: "user", content: "Owner B message", artifacts: [], timestamp: 20 },
        { id: "owner-b-assistant", role: "assistant", content: "Owner B reply", artifacts: [], timestamp: 21, isStreaming: false, terminalStatus: "completed" },
      ];
      act(() => {
        useAppStore.setState(state => ({
          conversationId: "conv-message-list-other",
          conversations: [
            ...state.conversations,
            { id: "conv-message-list-other", title: "Other", updatedAt: "2026-01-01T00:00:01.000Z" },
          ],
          messages: ownerBMessages,
          isStreaming: false,
        }));
      });
      expect(screen.queryByText("R35_THIRD_COMPLETE")).toBeNull();
      expect(await screen.findByText("Owner B message")).toBeTruthy();

      act(() => {
        useAppStore.setState({
          conversationId: "conv-message-list-test",
          messages: ownerAMessages,
          isStreaming: false,
        });
      });
      expect(screen.getByText("R35_THIRD_COMPLETE")).toBeTruthy();
      expect(screen.queryByText("Owner B message")).toBeNull();
    } finally {
      view.unmount();
    }
  });

  it("does not starve MessageList transcript updates when mounted alongside ImagePreviewWorkspace for a completed image", async () => {
    let previewRenderCount = 0;
    const PreviewAndTranscript = () => {
      const [tick, setTick] = useState(0);
      return (
        <div>
          <Profiler id="image-preview" onRender={() => { previewRenderCount += 1; }}>
            <ImagePreviewWorkspace
              presentation="panel"
              item={{
                id: "img-portrait",
                src: "data:image/png;base64,iVBORw0KGgo=",
                alt: "portrait.png",
                title: "portrait.png",
                mediaType: "image/png",
              }}
            />
          </Profiler>
          <button type="button" onClick={() => startTransition(() => setTick(v => v + 1))}>
            tick-{tick}
          </button>
          <MessageList />
        </div>
      );
    };

    const view = render(<PreviewAndTranscript />);
    try {
      const img = view.container.querySelector("img.mc-image-preview-image") as HTMLImageElement | null;
      expect(img).toBeTruthy();
      Object.defineProperties(img!, {
        complete: { configurable: true, get: () => true },
        naturalWidth: { configurable: true, get: () => 400 },
        naturalHeight: { configurable: true, get: () => 1000 },
      });

      const rendersBeforeLoad = previewRenderCount;
      await act(async () => {
        fireEvent.load(img!);
        await new Promise(resolve => setTimeout(resolve, 20));
      });
      // Previously, useEffect([naturalSize]) unconditionally called setNaturalSize with a fresh object,
      // looping forever in urgent DefaultLane and starving deferred transcript updates.
      expect(previewRenderCount - rendersBeforeLoad).toBeLessThan(8);

      const user2: ChatMessage = { id: "panel-u2", role: "user", content: "After panel image preview", artifacts: [], timestamp: 30 };
      const assistant2Stream: ChatMessage = {
        id: "panel-a2",
        role: "assistant",
        content: "Stream chunk",
        blocks: [{ type: "text", itemId: "panel-a2-final", content: "Stream chunk", source: "model_final", status: "streaming", isStreaming: true }],
        artifacts: [],
        timestamp: 31,
        isStreaming: true,
      };
      const assistant2Done: ChatMessage = {
        ...assistant2Stream,
        content: "Completed after panel image preview",
        blocks: [{ type: "text", itemId: "panel-a2-final", content: "Completed after panel image preview", source: "model_final", status: "completed", isStreaming: false }],
        isStreaming: false,
        terminalStatus: "completed",
      };

      act(() => {
        useAppStore.setState({ messages: [...conversationMessages, user2, assistant2Stream], isStreaming: true });
      });
      expect(await screen.findByText("After panel image preview")).toBeTruthy();

      await act(async () => {
        useAppStore.setState({ messages: [...conversationMessages, user2, assistant2Done], isStreaming: false });
        await new Promise(resolve => setTimeout(resolve, 20));
      });
      expect(screen.getByText("After panel image preview")).toBeTruthy();
      expect(screen.getByText("Completed after panel image preview")).toBeTruthy();
    } finally {
      view.unmount();
    }
  });

  it("retains selected virtualized historical turns across scrolling and releases them on selection clear or conversation switch", async () => {
    const convA = "conv-selection-retention-a";
    const convB = "conv-selection-retention-b";
    const makeTranscript = (prefix: string, count = 24): ChatMessage[] => (
      Array.from({ length: count }, (_, index) => [
        {
          id: `${prefix}-u-${index}`,
          turnId: `${prefix}-turn-${index}`,
          role: "user" as const,
          content: `${prefix} question ${index}`,
          artifacts: [],
          timestamp: index * 2 + 1,
        },
        {
          id: `${prefix}-a-${index}`,
          turnId: `${prefix}-turn-${index}`,
          role: "assistant" as const,
          content: `${prefix} answer ${index}`,
          blocks: [{
            type: "text" as const,
            itemId: `${prefix}-final-${index}`,
            content: `${prefix} answer ${index}`,
            source: "model_final",
            status: "completed" as const,
            isStreaming: false,
          }],
          artifacts: [],
          timestamp: index * 2 + 2,
          terminalStatus: "completed",
        },
      ]).flat()
    );

    const scrollSelector = '[data-testid="message-list-scroll"]';
    const bounds = (left: number, top: number, width: number, height: number) => ({
      x: left,
      y: top,
      left,
      top,
      width,
      height,
      right: left + width,
      bottom: top + height,
      toJSON() {},
    }) as DOMRect;
    const originalRect = Element.prototype.getBoundingClientRect;
    const scrollToDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollTo");

    const rectSpy = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      const scroll = this.matches(scrollSelector) ? this as HTMLElement : this.closest<HTMLElement>(scrollSelector);
      if (this.matches(scrollSelector)) return bounds(0, 0, 1000, 400);
      if (this.hasAttribute("data-thread-user-message-navigation-content")) return bounds(64, -(scroll?.scrollTop ?? 0), 872, 5600);
      if (this.getAttribute("data-testid") === "virtual-turn-list") {
        return bounds(64, -(scroll?.scrollTop ?? 0), 872, Number.parseFloat((this as HTMLElement).style.height) || 0);
      }
      if (this.hasAttribute("data-index")) {
        const rowIndex = Number(this.getAttribute("data-index"));
        return bounds(64, rowIndex * 228 - (scroll?.scrollTop ?? 0), 872, 220);
      }
      return originalRect.call(this);
    });
    const widthSpy = vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.matches(scrollSelector) ? 1000 : 0;
    });
    const offsetHeightSpy = vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
      return this.matches(scrollSelector) ? 400 : this.hasAttribute("data-index") ? 220 : 0;
    });
    const clientHeightSpy = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) {
      return this.matches(scrollSelector) ? 400 : 0;
    });
    const scrollHeightSpy = vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) {
      return this.matches(scrollSelector) ? 5600 : 0;
    });
    Object.defineProperty(HTMLElement.prototype, "scrollTo", {
      configurable: true,
      value: function (this: HTMLElement, options: ScrollToOptions | number, y?: number) {
        if (typeof options === "number") {
          this.scrollTop = y ?? 0;
        } else if (options?.top !== undefined) {
          this.scrollTop = options.top;
        }
        this.dispatchEvent(new Event("scroll"));
      },
    });

    const messagesA = makeTranscript("turn-a", 24);
    const messagesB = makeTranscript("turn-b", 24);
    releaseConversationReadingState(convA);
    releaseConversationReadingState(convB);
    useAppStore.setState({
      conversationId: convA,
      conversations: [
        { id: convA, title: "Selection A", updatedAt: "" },
        { id: convB, title: "Selection B", updatedAt: "" },
      ],
      messages: messagesA,
      conversationMessages: { [convA]: messagesA, [convB]: messagesB },
      isStreaming: false,
      reducedMotion: true,
    });

    const view = render(<MessageList />);
    try {
      const scrollEl = view.container.querySelector<HTMLElement>(scrollSelector)!;
      act(() => {
        scrollEl.scrollTop = 0;
        fireEvent.scroll(scrollEl);
      });

      const answer0El = await screen.findByText("turn-a answer 0");
      const turn0El = answer0El.closest<HTMLElement>("[data-turn-id]")!;
      const turn0Id = turn0El.getAttribute("data-turn-id")!;
      const answer1El = screen.getByText("turn-a answer 1");
      const turn1Id = answer1El.closest<HTMLElement>("[data-turn-id]")!.getAttribute("data-turn-id")!;
      expect(screen.getByTestId("virtual-turn-list")).toBeTruthy();

      // 1. Single historical turn selection survives scrolling far away while unselected history unmounts.
      const selection = window.getSelection()!;
      const singleRange = document.createRange();
      const answer0Text = answer0El.firstChild!;
      singleRange.setStart(answer0Text, 7);
      singleRange.setEnd(answer0Text, answer0Text.textContent!.length);
      selection.removeAllRanges();
      selection.addRange(singleRange);
      act(() => {
        document.dispatchEvent(new Event("selectionchange"));
      });

      act(() => {
        scrollEl.scrollTop = 3400;
        fireEvent.scroll(scrollEl);
      });

      await waitFor(() => {
        expect(screen.queryByText("turn-a answer 3")).toBeNull();
      });
      expect(view.container.querySelector(`[data-turn-id="${turn0Id}"]`)).toBeTruthy();
      expect(screen.getByText("turn-a answer 0")).toBeTruthy();
      expect(selection.isCollapsed).toBe(false);
      expect(selection.toString()).toContain("answer 0");

      // 2. Cross-turn selection keeps both spanned historical turns mounted across scroll.
      act(() => {
        scrollEl.scrollTop = 0;
        fireEvent.scroll(scrollEl);
      });
      const refreshedAnswer0 = await screen.findByText("turn-a answer 0");
      const refreshedAnswer1 = await screen.findByText("turn-a answer 1");
      const spanRange = document.createRange();
      spanRange.setStart(refreshedAnswer0.firstChild!, 0);
      spanRange.setEnd(refreshedAnswer1.firstChild!, refreshedAnswer1.firstChild!.textContent!.length);
      selection.removeAllRanges();
      selection.addRange(spanRange);
      act(() => {
        document.dispatchEvent(new Event("selectionchange"));
      });

      act(() => {
        scrollEl.scrollTop = 3400;
        fireEvent.scroll(scrollEl);
      });
      await waitFor(() => {
        expect(screen.queryByText("turn-a answer 4")).toBeNull();
      });
      expect(view.container.querySelector(`[data-turn-id="${turn0Id}"]`)).toBeTruthy();
      expect(view.container.querySelector(`[data-turn-id="${turn1Id}"]`)).toBeTruthy();
      expect(selection.isCollapsed).toBe(false);

      // 3. Clearing the selection lets off-screen historical turns unmount normally.
      selection.removeAllRanges();
      act(() => {
        document.dispatchEvent(new Event("selectionchange"));
      });
      await waitFor(() => {
        expect(view.container.querySelector(`[data-turn-id="${turn0Id}"]`)).toBeNull();
        expect(view.container.querySelector(`[data-turn-id="${turn1Id}"]`)).toBeNull();
      });

      // 4. Switching conversations clears retained turn state so nothing leaks to the new owner.
      act(() => {
        scrollEl.scrollTop = 0;
        fireEvent.scroll(scrollEl);
      });
      const againAnswer0 = await screen.findByText("turn-a answer 0");
      const leakCheckRange = document.createRange();
      leakCheckRange.selectNodeContents(againAnswer0);
      selection.removeAllRanges();
      selection.addRange(leakCheckRange);
      act(() => {
        document.dispatchEvent(new Event("selectionchange"));
      });
      act(() => {
        scrollEl.scrollTop = 3400;
        fireEvent.scroll(scrollEl);
      });
      expect(view.container.querySelector(`[data-turn-id="${turn0Id}"]`)).toBeTruthy();

      selection.removeAllRanges();
      act(() => {
        useAppStore.setState({ conversationId: convB, messages: messagesB });
        document.dispatchEvent(new Event("selectionchange"));
      });
      act(() => {
        scrollEl.scrollTop = 3400;
        fireEvent.scroll(scrollEl);
      });
      await waitFor(() => {
        expect(view.container.querySelector(`[data-turn-id="${turn0Id}"]`)).toBeNull();
        expect(screen.queryByText("turn-b answer 0")).toBeNull();
      });
    } finally {
      window.getSelection()?.removeAllRanges();
      view.unmount();
      rectSpy.mockRestore();
      widthSpy.mockRestore();
      offsetHeightSpy.mockRestore();
      clientHeightSpy.mockRestore();
      scrollHeightSpy.mockRestore();
      if (scrollToDescriptor) {
        Object.defineProperty(HTMLElement.prototype, "scrollTo", scrollToDescriptor);
      } else {
        delete (HTMLElement.prototype as { scrollTo?: unknown }).scrollTo;
      }
      releaseConversationReadingState(convA);
      releaseConversationReadingState(convB);
    }
  });

  it("scopes source reveal state to its originating owner and clears it across pending switches and drafts", async () => {
    const convA = "conv-reveal-owner-a";
    const convB = "conv-reveal-owner-b";
    const messagesA: ChatMessage[] = [
      { id: "u-a1", role: "user", content: "Locate in A", artifacts: [], timestamp: 1 },
      { id: "a-a1", role: "assistant", content: "Source answer A", artifacts: [], timestamp: 2 },
    ];
    const messagesB: ChatMessage[] = [
      { id: "u-b1", role: "user", content: "Turn in B", artifacts: [], timestamp: 3 },
      { id: "a-b1", role: "assistant", content: "Answer B", artifacts: [], timestamp: 4 },
    ];
    useAppStore.setState({
      conversations: [
        { id: convA, title: "Reveal A", updatedAt: "" },
        { id: convB, title: "Reveal B", updatedAt: "" },
      ],
      conversationId: convA,
      activeConversationDraftId: null,
      pendingConversationSwitchId: null,
      workingDirectory: "",
      messages: messagesA,
      conversationMessages: { [convA]: messagesA, [convB]: messagesB },
      conversationHistoryPages: {
        [convA]: { beforeMessageId: "", hasMore: false, loading: false },
        [convB]: { beforeMessageId: "", hasMore: false, loading: false },
      },
      messageRevealTarget: null,
    });
    const scrollDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollIntoView");
    const scrollIntoViewMock = vi.fn();
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      writable: true,
      value: scrollIntoViewMock,
    });
    const view = render(<MessageList />);
    try {
      await waitFor(() => expect(screen.getByText("Source answer A")).toBeTruthy());

      act(() => {
        revealConversationMessage(convA, "a-a1");
      });
      await waitFor(() => expect(scrollIntoViewMock).toHaveBeenCalled());
      expect(screen.queryByText("来源消息已载入，但当前视图无法显示这条记录。")).toBeNull();
      scrollIntoViewMock.mockClear();

      act(() => {
        useAppStore.setState({ pendingConversationSwitchId: convB, messages: messagesB });
      });
      expect(screen.queryByText("来源消息已载入，但当前视图无法显示这条记录。")).toBeNull();

      act(() => {
        useAppStore.setState({ messages: messagesA });
        useAppStore.getState().applyConversationSwitched({ conversationId: convB });
      });
      await waitFor(() => expect(screen.getByText("Answer B")).toBeTruthy());
      expect(screen.queryByText("来源消息已载入，但当前视图无法显示这条记录。")).toBeNull();
      expect(scrollIntoViewMock).not.toHaveBeenCalled();

      act(() => {
        useAppStore.setState({ activeConversationDraftId: "draft-reveal", conversationId: null, messages: [] });
      });
      expect(screen.queryByText("来源消息已载入，但当前视图无法显示这条记录。")).toBeNull();

      act(() => {
        useAppStore.setState({ activeConversationDraftId: null });
        useAppStore.getState().applyConversationSwitched({ conversationId: convA });
      });
      await waitFor(() => expect(screen.getByText("Source answer A")).toBeTruthy());
      act(() => {
        revealConversationMessage(convA, "a-a1");
      });
      await waitFor(() => expect(scrollIntoViewMock).toHaveBeenCalled());
      act(() => {
        revealConversationMessage(convA, "missing-in-a");
      });
      expect(await screen.findByText("找不到来源消息，它可能已被删除。")).toBeTruthy();
    } finally {
      view.unmount();
      if (scrollDescriptor) {
        Object.defineProperty(HTMLElement.prototype, "scrollIntoView", scrollDescriptor);
      } else {
        delete (HTMLElement.prototype as { scrollIntoView?: unknown }).scrollIntoView;
      }
      releaseConversationReadingState(convA);
      releaseConversationReadingState(convB);
    }
  });

  function setupRealAnchorCollisionGeometry(
    turnCount: number,
    workTurnIndices: readonly number[] = [2],
    options?: {
      viewportHeight?: number;
      tailInnerHeight?: number;
      tailOuterHeight?: number;
      scrollIntoViewMarkTop?: number;
      exactTotalHeight?: boolean;
      captureResizeObservers?: Array<{ callback: ResizeObserverCallback; targets: Set<Element> }>;
    },
  ) {
    const viewportHeight = options?.viewportHeight ?? 600;
    const tailInnerHeight = options?.tailInnerHeight ?? 240;
    const tailOuterHeight = options?.tailOuterHeight;
    const scrollIntoViewMarkTop = options?.scrollIntoViewMarkTop ?? 329.75;
    const USER_ZONE_HEIGHT = 88.5;
    const WORK_EXPANDED_HEIGHT = 120;
    const WORK_COMMENTARY_HEIGHT = 80;
    const turnIndexFromId = (turnId: string | undefined) => {
      const idx = Number((turnId ?? "").replace(/^[au]-/, ""));
      return Number.isFinite(idx) ? idx : 0;
    };
    let scrollElRef: HTMLElement | null = null;
    const workTurnSet = new Set(workTurnIndices);
    const workZoneCache = new Map<number, HTMLElement | null>();
    const resolveWorkZoneForTurn = (idx: number, turnHost?: HTMLElement | null): HTMLElement | null => {
      if (!workTurnSet.has(idx)) return null;
      const cached = workZoneCache.get(idx);
      if (cached && cached.isConnected) return cached;
      const host = turnHost ?? scrollElRef?.querySelector<HTMLElement>(`[data-turn-id="a-${idx}"]`) ?? null;
      const zone = host?.querySelector<HTMLElement>('[data-zone="work"]') ?? null;
      if (zone && zone.isConnected) {
        workZoneCache.set(idx, zone);
      }
      return zone;
    };
    const turnHasExpandedWork = (idx: number, turnHost?: HTMLElement | null) =>
      resolveWorkZoneForTurn(idx, turnHost)?.dataset.collapsed === "false";
    const baseTurnHeight = (idx: number) => (idx === turnCount - 1 ? tailInnerHeight : 320);
    const tailReservedHeight = () => {
      if (tailOuterHeight === undefined) return tailInnerHeight;
      const tailEl = scrollElRef?.querySelector<HTMLElement>('[data-testid="latest-turn-tail"]');
      return tailEl?.dataset.replyViewport === "true" ? tailOuterHeight : tailInnerHeight;
    };
    const workExtraForIndex = (idx: number, turnHost?: HTMLElement | null) =>
      turnHasExpandedWork(idx, turnHost) ? WORK_EXPANDED_HEIGHT : 0;
    const turnTopOffset = (idx: number) => {
      const clamped = Math.max(0, Math.min(idx, turnCount - 1));
      let top = clamped * (320 + 10);
      for (const workIdx of workTurnIndices) {
        if (workIdx < clamped) top += workExtraForIndex(workIdx);
      }
      if (idx >= turnCount) {
        top += tailInnerHeight + workExtraForIndex(turnCount - 1) + 10;
      }
      return top;
    };
    const totalRenderedHeight = () => {
      if (!scrollElRef) return viewportHeight;
      if (options?.exactTotalHeight) {
        return Math.max(turnTopOffset(turnCount - 1) + tailReservedHeight(), viewportHeight);
      }
      const virtualEl = scrollElRef.querySelector<HTMLElement>('[data-testid="virtual-turn-list"]');
      const turnsInDom = Array.from(scrollElRef.querySelectorAll<HTMLElement>("[data-turn-id]"));
      if (virtualEl) {
        const recentHeight = turnsInDom
          .filter((el) => el.parentElement !== virtualEl)
          .reduce((sum, el) => {
            const idx = turnIndexFromId(el.dataset.turnId);
            return sum + baseTurnHeight(idx) + workExtraForIndex(idx, el) + 10;
          }, 0);
        const virtualHeight = Number.parseFloat(virtualEl.style.height || "0") || 0;
        if (virtualHeight + recentHeight > 0) return Math.max(virtualHeight + recentHeight, viewportHeight);
      }
      return Math.max(
        turnsInDom.reduce((sum, el) => {
          const idx = turnIndexFromId(el.dataset.turnId);
          return sum + baseTurnHeight(idx) + workExtraForIndex(idx, el) + 10;
        }, 0),
        viewportHeight,
      );
    };

    const nativeClientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight");
    const nativeScrollHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollHeight");
    const nativeScrollTo = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollTo");
    const nativeScrollIntoView = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollIntoView");

    vi.stubGlobal("ResizeObserver", class {
      entry: { callback: ResizeObserverCallback; targets: Set<Element> };
      constructor(callback: ResizeObserverCallback) {
        this.entry = { callback, targets: new Set() };
        options?.captureResizeObservers?.push(this.entry);
      }
      observe(target: Element) { this.entry.targets.add(target); }
      unobserve(target: Element) { this.entry.targets.delete(target); }
      disconnect() { this.entry.targets.clear(); }
    });
    const widthSpy = vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.dataset?.testid === "message-list-scroll" ? 800 : 0;
    });
    const offsetHeightSpy = vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
      if (this.dataset?.testid === "message-list-scroll") return viewportHeight;
      if (this.dataset?.testid === "latest-turn-tail") return tailReservedHeight();
      if (this.hasAttribute("data-turn-id")) {
        const idx = turnIndexFromId(this.dataset.turnId);
        return baseTurnHeight(idx) + workExtraForIndex(idx, this);
      }
      return 0;
    });
    Object.defineProperty(HTMLElement.prototype, "clientHeight", {
      configurable: true,
      get() {
        if ((this as HTMLElement).dataset?.testid === "message-list-scroll") return viewportHeight;
        return nativeClientHeight?.get ? nativeClientHeight.get.call(this) : 0;
      },
    });
    Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
      configurable: true,
      get() {
        if ((this as HTMLElement).dataset?.testid === "message-list-scroll") return totalRenderedHeight();
        return nativeScrollHeight?.get ? nativeScrollHeight.get.call(this) : 0;
      },
    });
    Object.defineProperty(HTMLElement.prototype, "scrollTo", {
      configurable: true,
      value: vi.fn(function (this: HTMLElement, optionsArg: ScrollToOptions | number, y?: number) {
        if (typeof optionsArg === "number") this.scrollTop = y ?? 0;
        else if (optionsArg?.top !== undefined) this.scrollTop = optionsArg.top;
        queueMicrotask(() => {
          if (this.isConnected) this.dispatchEvent(new Event("scroll"));
        });
      }),
    });
    const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.dataset?.testid === "message-list-scroll") {
        return { left: 0, top: 0, right: 800, bottom: viewportHeight, width: 800, height: viewportHeight, x: 0, y: 0, toJSON() {} } as DOMRect;
      }
      const scrollTop = scrollElRef?.scrollTop ?? 0;
      if (this.dataset?.testid === "virtual-turn-list") {
        const listHeight = Number.parseFloat(this.style.height || "0") || 0;
        return { left: 0, top: -scrollTop, right: 800, bottom: listHeight - scrollTop, width: 800, height: listHeight, x: 0, y: -scrollTop, toJSON() {} } as DOMRect;
      }
      const turnHost = this.closest<HTMLElement>("[data-turn-id]");
      if (turnHost) {
        const idx = turnIndexFromId(turnHost.dataset.turnId);
        const workExtra = workExtraForIndex(idx, turnHost);
        const isTailWrapper = this.dataset?.testid === "latest-turn-tail";
        const isTailContent = this.parentElement?.dataset?.testid === "latest-turn-tail";
        const height = isTailWrapper ? tailReservedHeight() : baseTurnHeight(idx) + workExtra;
        const outerTop = turnTopOffset(idx) - scrollTop;
        if (isTailWrapper || isTailContent) {
          return { left: 0, top: outerTop, right: 800, bottom: outerTop + height, width: 800, height, x: 0, y: outerTop, toJSON() {} } as DOMRect;
        }
        const cellWrap = this.classList.contains("assistant-cell-wrap")
          ? this
          : this.closest<HTMLElement>(".assistant-cell-wrap");
        if (cellWrap) {
          const inWorkZone = Boolean(cellWrap.closest('[data-zone="work"]'));
          const cellTop = outerTop + USER_ZONE_HEIGHT + (inWorkZone ? 0 : workExtra);
          const cellHeight = inWorkZone ? WORK_COMMENTARY_HEIGHT : height - USER_ZONE_HEIGHT - workExtra;
          if (this === cellWrap) {
            return { left: 0, top: cellTop, right: 800, bottom: cellTop + cellHeight, width: 800, height: cellHeight, x: 0, y: cellTop, toJSON() {} } as DOMRect;
          }
          if (this.matches?.("mark[data-search-match]")) {
            const markTop = cellTop + 31;
            return { left: 20, top: markTop, right: 200, bottom: markTop + 20, width: 180, height: 20, x: 20, y: markTop, toJSON() {} } as DOMRect;
          }
          return { left: 0, top: cellTop + 31, right: 800, bottom: cellTop + 55, width: 800, height: 24, x: 0, y: cellTop + 31, toJSON() {} } as DOMRect;
        }
        return { left: 0, top: outerTop, right: 800, bottom: outerTop + height, width: 800, height, x: 0, y: outerTop, toJSON() {} } as DOMRect;
      }
      return { left: 0, top: 0, right: 800, bottom: 20, width: 800, height: 20, x: 0, y: 0, toJSON() {} } as DOMRect;
    });
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      writable: true,
      value: vi.fn(function (this: HTMLElement) {
        if (!scrollElRef) return;
        const rect = this.getBoundingClientRect();
        scrollElRef.scrollTop = Math.max(0, scrollElRef.scrollTop + rect.top - scrollIntoViewMarkTop);
        scrollElRef.dispatchEvent(new Event("scroll"));
      }),
    });

    return {
      viewportHeight,
      setScrollEl(el: HTMLElement) { scrollElRef = el; },
      restore() {
        rectSpy.mockRestore();
        widthSpy.mockRestore();
        offsetHeightSpy.mockRestore();
        if (nativeClientHeight) Object.defineProperty(HTMLElement.prototype, "clientHeight", nativeClientHeight);
        if (nativeScrollHeight) Object.defineProperty(HTMLElement.prototype, "scrollHeight", nativeScrollHeight);
        if (nativeScrollTo) Object.defineProperty(HTMLElement.prototype, "scrollTo", nativeScrollTo);
        else delete (HTMLElement.prototype as { scrollTo?: unknown }).scrollTo;
        if (nativeScrollIntoView) Object.defineProperty(HTMLElement.prototype, "scrollIntoView", nativeScrollIntoView);
        else delete (HTMLElement.prototype as { scrollIntoView?: unknown }).scrollIntoView;
        vi.unstubAllGlobals();
      },
    };
  }

  it("FE-CHAT-FIND-CLOSE-ANCHOR-ELEMENT-COLLISION: preserves exact inner answer viewport offset across full unmocked ChatTurn/AgentTurn/AssistantMarkdownCell DOM", async () => {
    const convId = "conv-find-collision-real-dom";
    releaseConversationReadingState(convId);
    const messages: ChatMessage[] = Array.from({ length: 45 }, (_, index) => {
      const answer = index === 2
        ? "HISTORY_TARGET_02 earliest answer paragraph"
        : index === 44
          ? "HISTORY_TARGET_44 latest answer paragraph"
          : `answer paragraph ${index}`;
      return [
        { id: `u-${index}`, role: "user" as const, content: `question ${index}`, artifacts: [], timestamp: index + 1 },
        {
          id: `a-${index}`,
          role: "assistant" as const,
          content: answer,
          artifacts: [],
          timestamp: index + 1,
          terminalStatus: "completed" as const,
          isStreaming: false,
          blocks: [
            ...(index === 2
              ? [{
                  type: "tool_call" as const,
                  record: {
                    id: "tool-2",
                    name: "read_file",
                    args: { file_path: "src/app.ts" },
                    status: "success" as const,
                    startedAt: 2,
                    finishedAt: 3,
                  },
                }]
              : []),
            { type: "text", itemId: `ans-${index}`, source: "model_final", status: "completed", isStreaming: false, content: answer },
          ],
        },
      ];
    }).flat();

    useAppStore.setState({
      conversationId: convId,
      conversations: [{ id: convId, title: "Real DOM anchor collision", updatedAt: "2026-11-28" }],
      messages,
      reducedMotion: true,
      draft: "KEEP_REAL_DOM_FIND_DRAFT",
    });

    const geometry = setupRealAnchorCollisionGeometry(45);
    const containerRef = createRef<HTMLDivElement>();
    const listRef = createRef<MessageListHandle>();
    const Harness = ({ open }: { open: boolean }) => {
      const close = () => {
        listRef.current?.captureSearchCloseAnchor();
        view.rerender(<Harness open={false} />);
      };
      return (
        <>
          {open && <ChatSearch containerRef={containerRef} onClose={close} />}
          <main ref={containerRef}>
            <TranscriptSearchContext.Provider value={open}>
              <MessageList ref={listRef} searchActive={open} />
            </TranscriptSearchContext.Provider>
          </main>
        </>
      );
    };

    const view = render(<Harness open />);
    try {
      await screen.findByText("HISTORY_TARGET_44 latest answer paragraph");
      geometry.setScrollEl(view.getByTestId("message-list-scroll"));

      // 1) Recent turn (a-44): outer .agent-loop-turn and inner .assistant-cell-wrap share data-message-id="a-44".
      fireEvent.change(view.getByLabelText("搜索对话内容"), { target: { value: "HISTORY_TARGET_44" } });
      await waitFor(() => expect(view.getByText("1 个结果，共 1 个结果")).toBeTruthy());

      const outer44 = document.querySelector<HTMLElement>('[data-turn-id="a-44"] .chat-turn.agent-loop-turn')!;
      const inner44 = document.querySelector<HTMLElement>('[data-turn-id="a-44"] .assistant-cell-wrap')!;
      expect(outer44.dataset.messageId).toBe("a-44");
      expect(inner44.dataset.messageId).toBe("a-44");
      expect(inner44.dataset.cellId).toBe("a-44-final");
      const preInnerTop44 = inner44.getBoundingClientRect().top;
      const preParaTop44 = inner44.querySelector("p")!.getBoundingClientRect().top;

      fireEvent.keyDown(view.getByLabelText("搜索对话内容"), { key: "Escape" });
      await waitFor(() => expect(view.queryByRole("search")).toBeNull());
      expect(document.querySelector('[data-testid="virtual-turn-list"]')).not.toBeNull();
      const postEscape44 = document.querySelector<HTMLElement>('[data-turn-id="a-44"] .assistant-cell-wrap[data-cell-id="a-44-final"]')!;
      expect(Math.abs(postEscape44.getBoundingClientRect().top - preInnerTop44)).toBeLessThanOrEqual(1);
      expect(Math.abs(postEscape44.querySelector("p")!.getBoundingClientRect().top - preParaTop44)).toBeLessThanOrEqual(1);
      expect(useAppStore.getState().messages).toHaveLength(90);
      expect(useAppStore.getState().draft).toBe("KEEP_REAL_DOM_FIND_DRAFT");

      // Close button preserves inner offset equally well.
      view.rerender(<Harness open />);
      fireEvent.change(view.getByLabelText("搜索对话内容"), { target: { value: "HISTORY_TARGET_44" } });
      await waitFor(() => expect(view.getByText("1 个结果，共 1 个结果")).toBeTruthy());
      const preBtnTop44 = document.querySelector<HTMLElement>('[data-turn-id="a-44"] .assistant-cell-wrap')!.getBoundingClientRect().top;
      fireEvent.click(view.getByRole("button", { name: "关闭搜索" }));
      await waitFor(() => expect(view.queryByRole("search")).toBeNull());
      expect(Math.abs(document.querySelector<HTMLElement>('[data-turn-id="a-44"] .assistant-cell-wrap')!.getBoundingClientRect().top - preBtnTop44)).toBeLessThanOrEqual(1);

      // 2) Earliest out-of-window turn (a-2) with collapsible process section above reply:
      // process collapses by 120px on close, yet reply answer stays anchored.
      view.rerender(<Harness open />);
      fireEvent.change(view.getByLabelText("搜索对话内容"), { target: { value: "HISTORY_TARGET_02" } });
      await waitFor(() => expect(view.getByText("1 个结果，共 1 个结果")).toBeTruthy());
      const workZone02 = document.querySelector<HTMLElement>('[data-turn-id="a-2"] [data-zone="work"]')!;
      expect(workZone02.dataset.collapsed).toBe("false");
      const preReplyTop02 = document.querySelector<HTMLElement>('[data-turn-id="a-2"] [data-zone="reply"] .assistant-cell-wrap')!.getBoundingClientRect().top;

      fireEvent.keyDown(view.getByLabelText("搜索对话内容"), { key: "Escape" });
      await waitFor(() => expect(view.queryByRole("search")).toBeNull());
      expect(document.querySelector('[data-testid="virtual-turn-list"]')).not.toBeNull();
      const postWork02 = document.querySelector<HTMLElement>('[data-turn-id="a-2"] [data-zone="work"]')!;
      const postReply02 = document.querySelector<HTMLElement>('[data-turn-id="a-2"] [data-zone="reply"] .assistant-cell-wrap')!;
      expect(postWork02.dataset.collapsed).toBe("true");
      expect(Math.abs(postReply02.getBoundingClientRect().top - preReplyTop02)).toBeLessThanOrEqual(1);
    } finally {
      view.unmount();
      geometry.restore();
      releaseConversationReadingState(convId);
    }
  });

  it("FE-CHAT-FIND-CLOSE-ANCHOR-ELEMENT-COLLISION: distinguishes work-zone commentary vs reply-zone final AssistantMarkdownCell sharing the same data-message-id", async () => {
    const convId = "conv-find-collision-work-vs-reply";
    releaseConversationReadingState(convId);
    const messages: ChatMessage[] = Array.from({ length: 14 }, (_, index) => {
      const answer = index === 2 ? "HISTORY_TARGET_02 final answer paragraph" : `filler reply ${index}`;
      return [
        { id: `u-${index}`, role: "user" as const, content: `question ${index}`, artifacts: [], timestamp: index + 1 },
        {
          id: `a-${index}`,
          role: "assistant" as const,
          content: answer,
          artifacts: [],
          timestamp: index + 1,
          terminalStatus: "completed" as const,
          isStreaming: false,
          blocks: [{ type: "text", itemId: `ans-${index}`, source: "model_final", status: "completed", isStreaming: false, content: answer }],
        },
      ];
    }).flat();

    surfaceProjectionHook.transformTurns = (turns) =>
      turns.map((turn) => (turn.id === "a-2" ? {
        ...turn,
        committedCells: [
          {
            kind: "assistant_markdown" as const,
            id: "a-2-work-commentary",
            messageId: "a-2",
            markdownSource: "WORK_COMMENTARY_NEEDLE_02",
            phase: "final" as const,
            copyable: true,
            createdAt: 2,
          },
          ...turn.committedCells,
        ],
      } : turn));

    useAppStore.setState({
      conversationId: convId,
      conversations: [{ id: convId, title: "Work vs Reply anchor", updatedAt: "2026-11-28" }],
      messages,
      reducedMotion: true,
      draft: "KEEP_WORK_VS_REPLY_DRAFT",
    });

    const geometry = setupRealAnchorCollisionGeometry(14);
    const containerRef = createRef<HTMLDivElement>();
    const listRef = createRef<MessageListHandle>();
    const Harness = ({ open }: { open: boolean }) => {
      const close = () => {
        listRef.current?.captureSearchCloseAnchor();
        view.rerender(<Harness open={false} />);
      };
      return (
        <>
          {open && <ChatSearch containerRef={containerRef} onClose={close} />}
          <main ref={containerRef}>
            <TranscriptSearchContext.Provider value={open}>
              <MessageList ref={listRef} searchActive={open} />
            </TranscriptSearchContext.Provider>
          </main>
        </>
      );
    };

    const view = render(<Harness open />);
    try {
      await screen.findByText("HISTORY_TARGET_02 final answer paragraph");
      geometry.setScrollEl(view.getByTestId("message-list-scroll"));

      // 1) Search reply text -> Escape -> anchors exact reply cell accurately.
      fireEvent.change(view.getByLabelText("搜索对话内容"), { target: { value: "HISTORY_TARGET_02" } });
      await waitFor(() => expect(view.getByText("1 个结果，共 1 个结果")).toBeTruthy());
      const replyBefore = document.querySelector<HTMLElement>('[data-turn-id="a-2"] [data-zone="reply"] .assistant-cell-wrap[data-cell-id="a-2-final"]')!;
      const workBefore = document.querySelector<HTMLElement>('[data-turn-id="a-2"] [data-zone="work"] .assistant-cell-wrap[data-cell-id="a-2-work-commentary"]')!;
      expect(replyBefore.dataset.messageId).toBe("a-2");
      expect(workBefore.dataset.messageId).toBe("a-2");
      const preReplyTop = replyBefore.getBoundingClientRect().top;

      fireEvent.keyDown(view.getByLabelText("搜索对话内容"), { key: "Escape" });
      await waitFor(() => expect(view.queryByRole("search")).toBeNull());
      expect(document.querySelector('[data-testid="virtual-turn-list"]')).not.toBeNull();
      const replyAfter = document.querySelector<HTMLElement>('[data-turn-id="a-2"] [data-zone="reply"] .assistant-cell-wrap[data-cell-id="a-2-final"]')!;
      expect(Math.abs(replyAfter.getBoundingClientRect().top - preReplyTop)).toBeLessThanOrEqual(1);

      // 2) Search work commentary text -> Escape folds work zone, unmounts commentary cleanly without misbinding to reply cell, turn remains visible.
      view.rerender(<Harness open />);
      fireEvent.change(view.getByLabelText("搜索对话内容"), { target: { value: "WORK_COMMENTARY_NEEDLE_02" } });
      await waitFor(() => expect(view.getByText("1 个结果，共 1 个结果")).toBeTruthy());
      fireEvent.keyDown(view.getByLabelText("搜索对话内容"), { key: "Escape" });
      await waitFor(() => expect(view.queryByRole("search")).toBeNull());
      expect(document.querySelector('[data-turn-id="a-2"] [data-zone="work"]')?.getAttribute("data-collapsed")).toBe("true");
      expect(document.querySelector('[data-turn-id="a-2"] [data-cell-id="a-2-work-commentary"]')).toBeNull();
      const postTurnRect = document.querySelector<HTMLElement>('[data-turn-id="a-2"]')!.getBoundingClientRect();
      expect(postTurnRect.bottom).toBeGreaterThan(0);
      expect(postTurnRect.top).toBeLessThan(geometry.viewportHeight);
      expect(useAppStore.getState().draft).toBe("KEEP_WORK_VS_REPLY_DRAFT");
    } finally {
      surfaceProjectionHook.transformTurns = null;
      view.unmount();
      geometry.restore();
      releaseConversationReadingState(convId);
    }
  });

  it("FE-CHAT-FIND-CLOSE-RESUMES-BOTTOM-FOLLOW: keeps recent search match position across ResizeObserver and 112px spacer threshold until user returns to bottom", async () => {
    const convId = "conv-find-close-bottom-follow";
    releaseConversationReadingState(convId);
    const messages: ChatMessage[] = Array.from({ length: 45 }, (_, index) => {
      const answer = index === 0
        ? "HISTORY_TARGET_00 earliest answer paragraph"
        : index === 44
          ? "HISTORY_TARGET_44 latest answer paragraph"
          : `answer paragraph ${index}`;
      return [
        { id: `u-${index}`, role: "user" as const, content: `question ${index}`, artifacts: [], timestamp: index + 1 },
        {
          id: `a-${index}`,
          role: "assistant" as const,
          content: answer,
          artifacts: [],
          timestamp: index + 1,
          terminalStatus: "completed" as const,
          isStreaming: false,
          blocks: [{ type: "text", itemId: `ans-${index}`, source: "model_final", status: "completed", isStreaming: false, content: answer }],
        },
      ];
    }).flat();

    useAppStore.setState({
      conversationId: convId,
      conversations: [{ id: convId, title: "Bottom follow guard", updatedAt: "2026-11-28" }],
      messages,
      reducedMotion: true,
      draft: "UNSENT_CHAT_FIND_HISTORY",
    });

    const capturedObservers: Array<{ callback: ResizeObserverCallback; targets: Set<Element> }> = [];
    // Real layout: clientHeight=588, tailOuter=524, tailInner=473 (spacer=51px),
    // mark at y=317.5 puts scrollTop=14322 (83px from search-mode bottom, 134px from close-mode bottom with 51px spacer).
    const geometry = setupRealAnchorCollisionGeometry(45, [], {
      viewportHeight: 588,
      tailInnerHeight: 473,
      tailOuterHeight: 524,
      scrollIntoViewMarkTop: 317.5,
      exactTotalHeight: true,
      captureResizeObservers: capturedObservers,
    });
    const containerRef = createRef<HTMLDivElement>();
    const listRef = createRef<MessageListHandle>();
    const Harness = ({ open }: { open: boolean }) => {
      const close = () => {
        listRef.current?.captureSearchCloseAnchor();
        view.rerender(<Harness open={false} />);
      };
      return (
        <>
          {open && <ChatSearch containerRef={containerRef} onClose={close} />}
          <main ref={containerRef}>
            <TranscriptSearchContext.Provider value={open}>
              <MessageList ref={listRef} searchActive={open} />
            </TranscriptSearchContext.Provider>
          </main>
        </>
      );
    };

    const view = render(<Harness open />);
    try {
      await screen.findByText("HISTORY_TARGET_44 latest answer paragraph");
      const scrollEl = view.getByTestId("message-list-scroll");
      geometry.setScrollEl(scrollEl);
      const flushFrames = async (count = 5) => {
        for (let i = 0; i < count; i += 1) {
          await act(async () => {
            await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
          });
        }
      };
      const triggerObservedResizes = () => {
        act(() => {
          for (const observer of capturedObservers) {
            if (observer.targets.size === 0) continue;
            observer.callback(
              Array.from(observer.targets, (target) => ({
                target,
                contentRect: {
                  width: 800,
                  height: target === scrollEl ? geometry.viewportHeight : scrollEl.scrollHeight,
                } as DOMRectReadOnly,
              }) as ResizeObserverEntry),
              {} as ResizeObserver,
            );
          }
        });
      };

      // Initial resize callback seeds useReplyViewport with clientHeight=588.
      triggerObservedResizes();

      // 1) Search HISTORY_TARGET_44 -> close with X -> flush alignment & ResizeObserver + RAFs.
      fireEvent.change(view.getByLabelText("搜索对话内容"), { target: { value: "HISTORY_TARGET_44" } });
      await waitFor(() => expect(view.getByText("1 个结果，共 1 个结果")).toBeTruthy());
      const preBtnTop44 = document.querySelector<HTMLElement>('[data-turn-id="a-44"] .assistant-cell-wrap')!.getBoundingClientRect().top;
      const expectedScrollTop = scrollEl.scrollTop;
      expect(scrollEl.scrollHeight - expectedScrollTop - geometry.viewportHeight).toBe(83);

      fireEvent.click(view.getByRole("button", { name: "关闭搜索" }));
      await waitFor(() => expect(view.queryByRole("search")).toBeNull());
      await flushFrames(6);
      triggerObservedResizes();
      await flushFrames(6);

      const postBtnTop44 = document.querySelector<HTMLElement>('[data-turn-id="a-44"] .assistant-cell-wrap')!.getBoundingClientRect().top;
      expect(Math.abs(postBtnTop44 - preBtnTop44)).toBeLessThanOrEqual(1);
      expect(Math.abs(scrollEl.scrollTop - expectedScrollTop)).toBeLessThanOrEqual(1);
      expect(scrollEl.scrollHeight - scrollEl.scrollTop - geometry.viewportHeight).toBe(134);
      // Button is hidden because effective gap (134 - 51 = 83px) < 112px threshold, yet position must NOT jump to bottom.
      expect(screen.getByTestId("scroll-to-bottom-button").getAttribute("data-visible")).toBe("false");

      // 2) Reopen, search HISTORY_TARGET_44 -> close with Escape -> same position stability across ResizeObserver.
      view.rerender(<Harness open />);
      fireEvent.change(view.getByLabelText("搜索对话内容"), { target: { value: "HISTORY_TARGET_44" } });
      await waitFor(() => expect(view.getByText("1 个结果，共 1 个结果")).toBeTruthy());
      const preEscTop44 = document.querySelector<HTMLElement>('[data-turn-id="a-44"] .assistant-cell-wrap')!.getBoundingClientRect().top;

      fireEvent.keyDown(view.getByLabelText("搜索对话内容"), { key: "Escape" });
      await waitFor(() => expect(view.queryByRole("search")).toBeNull());
      await flushFrames(6);
      triggerObservedResizes();
      await flushFrames(6);

      const postEscTop44 = document.querySelector<HTMLElement>('[data-turn-id="a-44"] .assistant-cell-wrap')!.getBoundingClientRect().top;
      expect(Math.abs(postEscTop44 - preEscTop44)).toBeLessThanOrEqual(1);
      expect(Math.abs(scrollEl.scrollTop - expectedScrollTop)).toBeLessThanOrEqual(1);

      // 3) Earliest match (a-0) shows scroll-to-bottom button, and clicking it still scrolls cleanly to bottom.
      view.rerender(<Harness open />);
      fireEvent.change(view.getByLabelText("搜索对话内容"), { target: { value: "HISTORY_TARGET_00" } });
      await waitFor(() => expect(view.getByText("1 个结果，共 1 个结果")).toBeTruthy());
      const preEscTop00 = document.querySelector<HTMLElement>('[data-turn-id="a-0"] .assistant-cell-wrap')!.getBoundingClientRect().top;

      fireEvent.keyDown(view.getByLabelText("搜索对话内容"), { key: "Escape" });
      await waitFor(() => expect(view.queryByRole("search")).toBeNull());
      await flushFrames(6);
      triggerObservedResizes();
      await flushFrames(6);

      const postEscTop00 = document.querySelector<HTMLElement>('[data-turn-id="a-0"] .assistant-cell-wrap')!.getBoundingClientRect().top;
      expect(Math.abs(postEscTop00 - preEscTop00)).toBeLessThanOrEqual(1);
      expect(screen.getByTestId("scroll-to-bottom-button").getAttribute("data-visible")).toBe("true");

      fireEvent.click(screen.getByRole("button", { name: "回到底部" }));
      await flushFrames(4);
      expect(scrollEl.scrollTop).toBe(scrollEl.scrollHeight);
      expect(useAppStore.getState().messages).toHaveLength(90);
      expect(useAppStore.getState().draft).toBe("UNSENT_CHAT_FIND_HISTORY");
    } finally {
      view.unmount();
      geometry.restore();
      releaseConversationReadingState(convId);
    }
  });

  it("W10FW2-03 (UI13-03): keeps archived read-only transcript interactive (inert=false) while switch-pending preview stays inert", () => {
    useAppStore.setState({
      conversationId: "conv-active",
      conversationMessages: {
        "conv-archived": [
          { id: "a1", role: "user", content: "Selectable archived prompt", artifacts: [], timestamp: 1 },
        ],
      },
      messages: [
        { id: "m1", role: "user", content: "Active prompt", artifacts: [], timestamp: 2 },
      ],
    });
    const archivedView = render(<MessageList previewConversationId="conv-archived" archivedReadOnly />);
    try {
      const shell = archivedView.getByTestId("message-list-shell");
      expect(shell.inert).toBe(false);
    } finally {
      archivedView.unmount();
    }

    const switchingView = render(<MessageList previewConversationId="conv-archived" />);
    try {
      const shell = switchingView.getByTestId("message-list-shell");
      expect(shell.inert).toBe(true);
    } finally {
      switchingView.unmount();
    }
  });

  it.each([
    ["zh-CN", "临时聊天", "此聊天不会显示在你的对话历史记录中"],
    ["en-US", "Temporary chat", "This chat won't appear in your conversation history"],
  ] as const)("uses the temporary home message without the project heading in %s", async (locale, title, description) => {
    const { LanguageProvider } = await import("../i18n");
    useAppStore.setState({ conversations: [{ id: "conv-message-list-test", title: "Secret", ephemeral: true }],
      messages: [], workingDirectory: "/work/MiniCode" });
    const { container } = render(<LanguageProvider locale={locale}><MessageList /></LanguageProvider>);
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(title);
    expect(screen.getByText(description).tagName).toBe("P");
    expect(container.querySelector(".workbench-empty-mark, .workbench-empty-project")).toBeNull();
  });

  it("AUDIT261204-W8VIS-04: renders symmetric zh-CN and tight en-US hero heading spacing without punctuation gap", async () => {
    const { LanguageProvider } = await import("../i18n");
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    useAppStore.setState({
      conversationId: null,
      messages: [],
      workingDirectory: "/work/MiniCode",
      workspaceGit: { isGitRepo: true, branch: "main", isWorktree: false, currentPath: "/work/MiniCode" },
      recentWorkspaces: [{ path: "/work/MiniCode", name: "MiniCode", lastOpened: 1, projectType: "project", named: true }],
    });

    const zhView = render(<LanguageProvider locale="zh-CN"><MessageList /></LanguageProvider>);
    try {
      const heading = zhView.container.querySelector("h1.workbench-empty-title");
      expect(heading?.textContent).toBe("你想让我们在 MiniCode 中构建什么？");
    } finally {
      zhView.unmount();
    }

    const enView = render(<LanguageProvider locale="en-US"><MessageList /></LanguageProvider>);
    try {
      const heading = enView.container.querySelector("h1.workbench-empty-title");
      expect(heading?.textContent).toBe("What should we build in MiniCode?");
    } finally {
      enView.unmount();
    }

    const agentLoopCss = readFileSync(resolve(__dirname, "../agent-loop/styles/agent-loop.css"), "utf8");
    expect(agentLoopCss).toMatch(/\.workbench-empty-project\s*\{[^}]*display:\s*inline-block;[^}]*overflow-wrap:\s*break-word;[^}]*text-decoration-color:\s*var\(--text-tertiary\);/s);
  });

  const heroGitCases: Array<{ label: string; root: string; git: WorkspaceGitState | null; build: boolean; projectType?: string }> = [
    { label: "Git project", root: "/work/MiniCode", git: { isGitRepo: true, branch: "main", isWorktree: false, currentPath: "/work/MiniCode" }, build: true },
    { label: "named non-Git project", root: "/work/MiniCode", git: { isGitRepo: false, branch: "", isWorktree: false, currentPath: "/work/MiniCode" }, build: false, projectType: "project" },
    { label: "Python non-Git folder", root: "/work/MiniCode", git: { isGitRepo: false, branch: "", isWorktree: false, currentPath: "/work/MiniCode" }, build: false, projectType: "python" },
    { label: "detached main repository", root: "/work/MiniCode", git: { isGitRepo: true, branch: "", isWorktree: false, currentPath: "/work/MiniCode", mainRepoPath: "/work/MiniCode", worktreeCount: 1 }, build: true },
    { label: "repository subdirectory", root: "/work/MiniCode/src", git: { isGitRepo: true, branch: "", isWorktree: false, currentPath: "/work/MiniCode", mainRepoPath: "/work/MiniCode", worktreeCount: 1 }, build: true },
    { label: "Windows repository subdirectory", root: "C:\\Repo\\src", git: { isGitRepo: true, branch: "main", isWorktree: false, currentPath: "c:/repo" }, build: true },
    { label: "foreign stale repository", root: "/work/MiniCode", git: { isGitRepo: true, branch: "main", isWorktree: false, currentPath: "/work/foreign" }, build: false },
    { label: "same-prefix sibling repository", root: "/work/MiniCode-other", git: { isGitRepo: true, branch: "main", isWorktree: false, currentPath: "/work/MiniCode" }, build: false },
    { label: "explicit non-Git overrides old branch metadata", root: "/work/MiniCode", git: { isGitRepo: false, branch: "old", isWorktree: true, currentPath: "/work/MiniCode", mainRepoPath: "/work/MiniCode", worktreeCount: 1 }, build: false },
    { label: "legacy detached Git snapshot", root: "/work/MiniCode", git: { branch: "", isWorktree: false, currentPath: "/work/MiniCode", mainRepoPath: "/work/MiniCode", worktreeCount: 1 }, build: true },
    { label: "Git lookup pending", root: "/work/MiniCode", git: null, build: false },
    { label: "Git lookup failed", root: "/work/MiniCode", git: { isGitRepo: true, branch: "main", isWorktree: false, currentPath: "/work/MiniCode", error: "Fixture unavailable" }, build: false },
  ];

  it.each(heroGitCases.flatMap(test => ["zh-CN", "en-US"].map(locale => ({ ...test, locale }))))(
    "HOME-GIT-CONTEXT: uses native $locale title for $label",
    async ({ root, git, build, projectType, locale }) => {
      const { LanguageProvider } = await import("../i18n");
      useAppStore.setState({ conversationId: null, conversations: [], messages: [], workingDirectory: root, workspaceGit: git,
        recentWorkspaces: [{ path: "/registered/project-id", name: "MiniCode", projectType: projectType ?? "node", lastOpened: 1, sourceFolders: ["/unrelated/first-source", root], named: true }] });
      render(<LanguageProvider locale={locale as "zh-CN" | "en-US"}><MessageList /></LanguageProvider>);
      const expected = locale === "en-US"
        ? build ? "What should we build in MiniCode?" : "What should we work on in MiniCode?"
        : build ? "你想让我们在 MiniCode 中构建什么？" : "我们应该在MiniCode中做些什么？";
      expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(expected);
      const project = screen.getByRole("button", { name: locale === "en-US" ? "MiniCode?" : "MiniCode" });
      expect(project.className).toContain("workbench-empty-project");
      expect(project.textContent).toBe(locale === "en-US" ? "MiniCode?" : "MiniCode");
    },
  );

  it.each([true, false])("HOME-GIT-PRODUCER: retains backend is_git_repo=%s and updates the real hero", async (isGitRepo) => {
    const root = "/work/MiniCode";
    vi.mocked(fetchWorkspaceGitWorktree).mockResolvedValue({ is_git_repo: isGitRepo, current_path: root,
      current_branch: null, is_worktree: false, main_repo_path: isGitRepo ? root : null, worktree_count: isGitRepo ? 1 : 0, worktrees: [] });
    useAppStore.setState({ conversationId: null, conversations: [], messages: [], workingDirectory: root, workspaceGit: null });
    render(<GitAwareHome />);
    await waitFor(() => expect(useAppStore.getState().workspaceGit?.isGitRepo).toBe(isGitRepo));
    expect(fetchWorkspaceGitWorktree).toHaveBeenCalledWith(root);
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(isGitRepo
      ? "你想让我们在 MiniCode 中构建什么？" : "我们应该在MiniCode中做些什么？");
  });

  it("HOME-GIT-PRODUCER: an old workspace's late Git response cannot change the current home title", async () => {
    let resolveOld!: (value: Awaited<ReturnType<typeof fetchWorkspaceGitWorktree>>) => void;
    vi.mocked(fetchWorkspaceGitWorktree).mockImplementation(root => root === "/work/Old"
      ? new Promise(resolve => { resolveOld = resolve; })
      : Promise.resolve({ is_git_repo: false, current_path: root, current_branch: null, is_worktree: false, worktrees: [] }));
    useAppStore.setState({ conversationId: null, conversations: [], messages: [], workingDirectory: "/work/Old", workspaceGit: null });
    render(<GitAwareHome />);
    act(() => useAppStore.getState().setWorkingDirectory("/work/MiniCode"));
    await waitFor(() => expect(useAppStore.getState().workspaceGit?.isGitRepo).toBe(false));
    await act(async () => resolveOld({ is_git_repo: true, current_path: "/work/Old", current_branch: "main", is_worktree: false, worktrees: [] }));
    expect(useAppStore.getState().workspaceGit?.currentPath).toBe("/work/MiniCode");
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("我们应该在MiniCode中做些什么？");
  });

  it("HOME-GIT-INVENTORY: the selected project's inactive Git source uses the build title and the same picker label", async () => {
    const projectPath = "/registered/project-id";
    const roots = ["/work/non-git", "/work/repo/src"];
    vi.mocked(fetchProjectGitInventory).mockResolvedValue({ project_path: projectPath, project_kind: "local", workspace_roots: roots,
      origins: [{ dir: roots[1], root: "/work/repo", common_dir: "/work/repo/.git", origin_url: null }], unavailable_roots: [] });
    useAppStore.setState({ conversationId: null, conversations: [], messages: [], workingDirectory: roots[0],
      workspaceGit: { isGitRepo: false, branch: "", isWorktree: false, currentPath: roots[0] },
      recentWorkspaces: [{ path: projectPath, name: "Source collection", projectType: "project", lastOpened: 1, named: true, sourceFolders: roots }] });
    render(<MessageList />);
    await waitFor(() => expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("你想让我们在 Source collection 中构建什么？"));
    expect(screen.getByRole("button", { name: "Source collection" })).toBeTruthy();
    expect(fetchProjectGitInventory).toHaveBeenCalledWith(projectPath, { forceRefresh: false });
    expect(useAppStore.getState().workspaceGit?.isGitRepo).toBe(false);
  });

  it("HOME-GIT-INVENTORY: a late removed-source response cannot restore the previous build title", async () => {
    const projectPath = "/registered/project-id";
    const oldRoots = ["/work/non-git", "/work/repo"];
    let resolveOld!: (result: ProjectGitInventoryResponse) => void;
    vi.mocked(fetchProjectGitInventory).mockImplementationOnce(() => new Promise((resolve) => { resolveOld = resolve; }))
      .mockResolvedValue({ project_path: projectPath, project_kind: "local", workspace_roots: [oldRoots[0]], origins: [], unavailable_roots: [] });
    const project = { path: projectPath, name: "Source collection", projectType: "project", lastOpened: 1, named: true, sourceFolders: oldRoots };
    useAppStore.setState({ conversationId: null, conversations: [], messages: [], workingDirectory: oldRoots[0],
      workspaceGit: { isGitRepo: false, branch: "", isWorktree: false, currentPath: oldRoots[0] }, recentWorkspaces: [project] });
    render(<MessageList />);
    await waitFor(() => expect(fetchProjectGitInventory).toHaveBeenCalledTimes(1));
    act(() => useAppStore.setState({ recentWorkspaces: [{ ...project, sourceFolders: [oldRoots[0]] }] }));
    await waitFor(() => expect(fetchProjectGitInventory).toHaveBeenCalledTimes(2));
    await act(async () => resolveOld({ project_path: projectPath, project_kind: "local", workspace_roots: oldRoots,
      origins: [{ dir: oldRoots[1], root: oldRoots[1], common_dir: `${oldRoots[1]}/.git`, origin_url: null }], unavailable_roots: [] }));
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("我们应该在Source collection中做些什么？");
  });

  it("HOME-GIT-INVENTORY: a zero-source project uses its actual managed-root probe", async () => {
    const root = "/app/projects/managed/workspace";
    const projectPath = "/registered/managed-id";
    vi.mocked(fetchProjectGitInventory).mockResolvedValue({ project_path: projectPath, project_kind: "local", workspace_roots: [root],
      origins: [{ dir: root, root, common_dir: `${root}/.git`, origin_url: null }], unavailable_roots: [] });
    useAppStore.setState({ conversationId: null, conversations: [], messages: [], workingDirectory: root, workspaceGit: null,
      recentWorkspaces: [{ path: projectPath, name: "Managed project", projectType: "project", lastOpened: 1, named: true, sourceFolders: [], managedWorkspaceRoot: root }] });
    render(<MessageList />);
    await waitFor(() => expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("你想让我们在 Managed project 中构建什么？"));
  });

  it("HOME-GIT-INVENTORY: executor URI projects keep empty remote inventory and do not use the local-context fallback", () => {
    const root = "file://executor/work/repo";
    useAppStore.setState({ conversationId: null, conversations: [], messages: [], workingDirectory: root,
      workspaceGit: { isGitRepo: true, branch: "main", isWorktree: false, currentPath: root },
      recentWorkspaces: [{ path: root, name: "Remote project", projectType: "project", lastOpened: 1, sourceFolders: [root] }] });
    render(<MessageList />);
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("我们应该在Remote project中做些什么？");
    expect(fetchProjectGitInventory).not.toHaveBeenCalled();
  });

  it("HOME-GIT-CONTEXT: an unbound execution directory keeps the projectless greeting despite stale Git", () => {
    useAppStore.setState({ conversationId: "unbound-home", conversations: [{ id: "unbound-home", title: "Unbound", updatedAt: "", executionCwd: "/work/MiniCode" }],
      messages: [], workingDirectory: "/work/MiniCode", workspaceGit: { isGitRepo: true, branch: "main", isWorktree: false, currentPath: "/work/MiniCode" } });
    render(<MessageList />);
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("我们要构建什么？");
    expect(screen.queryByRole("button", { name: "MiniCode" })).toBeNull();
  });
});
