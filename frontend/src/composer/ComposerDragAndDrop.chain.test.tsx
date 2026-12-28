/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  Object.defineProperty(globalThis, "matchMedia", {
    configurable: true,
    value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  });
  return {
    send: vi.fn(() => true),
    upload: vi.fn(),
    awaitResult: vi.fn(async () => ({ type: "command.result", command: "interrupt", level: "success", message: "", data: {} })),
    handoff: vi.fn(async () => true),
    pushToast: vi.fn(),
    fetchWorktree: vi.fn(async () => ({ main_repo_path: "C:/main-repo" })),
    switchWorktree: vi.fn(async () => ({ success: true })),
    activateWorkspaceFolder: vi.fn(async () => undefined),
  };
});

vi.mock("../protocol/ws-outbox", async (original) => ({
  ...await original<typeof import("../protocol/ws-outbox")>(),
  sendClientCommand: mocks.send,
  sendClientCommandAwaitResult: mocks.awaitResult,
}));
vi.mock("../lib/handoff-worktree", () => ({
  handoffConversationWorktree: mocks.handoff,
}));
vi.mock("../overlays/ToastContainer", () => ({
  pushToast: mocks.pushToast,
}));
vi.mock("../protocol/workspace", async (original) => ({
  ...await original<typeof import("../protocol/workspace")>(),
  fetchWorkspaceGitWorktree: mocks.fetchWorktree,
  switchWorkspaceGitWorktree: mocks.switchWorktree,
}));
vi.mock("../workspace/open-workspace-folder", () => ({
  activateWorkspaceFolder: mocks.activateWorkspaceFolder,
}));
vi.mock("./uploads", () => ({
  uploadComposerFiles: mocks.upload,
  acceptAttachmentConversationOwner: vi.fn(() => true),
}));
vi.mock("./FooterRow", () => ({ FooterRow: () => <button type="button">Composer footer</button> }));
vi.mock("./MenuOverlay", () => ({ MenuOverlay: () => null }));
vi.mock("./ActionChipRegion", () => ({ ContextChipRegion: () => null }));
vi.mock("./AttachmentStrip", () => ({ AttachmentStrip: () => null }));
vi.mock("./QueuedMessageList", () => ({ QueuedMessageList: () => null }));
vi.mock("../chat/InlineAgentPrompt", () => ({ InlineAgentPrompt: () => null }));
vi.mock("../chat/components/TurnPlanProgress", () => ({ TurnPlanProgress: () => null }));

import { useAppStore } from "../stores";
// These cases exercise the supported literal-input mode. Rich editing has its own document/IME suite.
beforeEach(() => useAppStore.setState({ composerPlainTextMode: true }));
vi.mock("./RichComposerEditor", async () => ({ RichComposerEditor: (await import("../../tests/support/literal-composer-editor")).LiteralComposerEditor }));

import { Composer } from "./Composer";
import { MINICODE_THREAD_DRAG_MIME } from "./pasted-text";
import { dispatchQueuedMessageHistory, resetQueuedMessageHistoryForTests, waitForQueuedMessageHistory } from "./queued-message-undo";
import { addThreadReference, getThreadReferences, removeSubmittedThreadReferences, removeThreadReference, resetThreadReferencesForTests, subscribeThreadReferences } from "../lib/thread-references";

beforeEach(() => {
  localStorage.clear();
  mocks.send.mockClear();
  mocks.awaitResult.mockClear();
  mocks.upload.mockClear();
  mocks.handoff.mockClear();
  mocks.pushToast.mockClear();
  mocks.fetchWorktree.mockClear();
  mocks.switchWorktree.mockClear();
  mocks.activateWorkspaceFolder.mockClear();
  useAppStore.setState({
    conversationId: "drop-owner",
    workingDirectory: "C:/drop-workspace",
    draft: "",
    messages: [],
    conversationMessages: {},
    sideChats: {},
    isConnected: true,
    isStreaming: false,
    currentModel: "gpt",
    sendShortcut: "enter",
    availableSkills: [],
    selectedSkills: [],
    selectedMentions: [],
    attachments: [],
    slashPanelOpen: false,
    mentionPanelOpen: false,
    slashCommands: [],
    activeGoal: null,
    pendingApproval: null,
    approvalQueue: [],
    pendingAskUser: null,
    askUserQueue: [],
    pendingDiffReview: null,
    diffReviewQueue: [],
    quotedMessage: null,
  });
});

afterEach(cleanup);

const renderComposer = (minimal = false) => {
  render(<Composer minimal={minimal} />);
  const input = screen.getByRole("textbox", { name: "消息输入" }) as HTMLTextAreaElement;
  const composer = input.closest(".composer-container") as HTMLDivElement;
  const footer = screen.getByRole("button", { name: "Composer footer" });
  return { input, composer, footer };
};

const fileTransfer = (files: File[] = []) => ({ types: ["Files"], files });

const beginFileDrag = (input: HTMLTextAreaElement, composer: HTMLDivElement) => {
  expect(fireEvent.dragOver(input, { dataTransfer: fileTransfer() })).toBe(false);
  expect(composer.getAttribute("data-drag-over")).toBe("true");
};

const leaveTo = (target: HTMLElement, relatedTarget: EventTarget | null) => {
  fireEvent(target, new MouseEvent("dragleave", { bubbles: true, relatedTarget }));
};

describe.each([false, true])("real composer file drop (minimal=%s)", (minimal) => {
  it("keeps provider handshakes out of the composer while retaining the active run and draft", () => {
    useAppStore.setState({ isStreaming: true, draft: "next question", agentProgress: [{
      type: "progress", id: "provider:request", stage: "status", status: "running", label: "provider", providerState: "connecting",
      message: "连接供应商", visibility: "debug", conversationId: "drop-owner", timestamp: 1,
    }] });
    const { input, composer } = renderComposer(minimal);
    expect(input.value).toBe("next question");
    expect(composer.parentElement?.textContent).not.toMatch(/连接供应商|Connecting|Waiting for model/);
    expect(document.querySelector(".provider-request-status")).toBeNull();
    expect(useAppStore.getState().isStreaming).toBe(true);
  });
  it("clears the border after the textarea consumes the drop and uploads exactly once", () => {
    const { input, composer } = renderComposer(minimal);
    const file = new File(["image"], "reference.png", { type: "image/png" });
    beginFileDrag(input, composer);

    expect(fireEvent.drop(input, { dataTransfer: fileTransfer([file]) })).toBe(false);

    expect(composer.getAttribute("data-drag-over")).toBe("false");
    expect(mocks.upload).toHaveBeenCalledExactlyOnceWith([file]);
  });

  it("accepts a file on the outer composer edge and uploads exactly once", () => {
    const { input, composer } = renderComposer(minimal);
    const file = new File(["document"], "notes.txt", { type: "text/plain" });
    beginFileDrag(input, composer);

    expect(fireEvent.drop(composer, { dataTransfer: fileTransfer([file]) })).toBe(false);

    expect(composer.getAttribute("data-drag-over")).toBe("false");
    expect(mocks.upload).toHaveBeenCalledExactlyOnceWith([file]);
  });
});

describe("composer drag lifecycle", () => {
  const batch = (...threads: unknown[]) => ({ types: [MINICODE_THREAD_DRAG_MIME],
    getData: () => JSON.stringify({ kind: "thread", threads }) });
  const local = (threadId: string) => ({ threadId, hostId: "local", title: threadId.toUpperCase() });
  const ids = (key = "drop-owner") => getThreadReferences(key).map(item => item.threadId);
  afterEach(() => {
    resetQueuedMessageHistoryForTests();
    resetThreadReferencesForTests();
    useAppStore.setState({ pendingConversationSwitchId: null });
  });

  it("delivers a selection once in list order, excluding self, existing and repeated threads", async () => {
    addThreadReference("drop-owner", { ...local("previous"), source: "picker" });
    const { composer } = renderComposer();
    const dataTransfer = batch(local("drop-owner"), local("two"), local("previous"), local("two"), local("four"));
    const notify = vi.fn();
    const stop = subscribeThreadReferences(notify);
    try {
      fireEvent.dragOver(composer, { dataTransfer });
      fireEvent.drop(composer, { dataTransfer });
      expect(ids()).toEqual(["previous", "two", "four"]);
      const beforeUndo = getThreadReferences("drop-owner").slice(1);
      expect(notify).toHaveBeenCalledOnce();
      expect(mocks.pushToast).toHaveBeenCalledOnce();
      fireEvent.drop(composer, { dataTransfer });
      expect(notify).toHaveBeenCalledOnce();
      expect(mocks.pushToast).toHaveBeenCalledOnce();
      act(() => useAppStore.setState({ conversationId: "next-owner", draft: "new draft" }));
      await act(async () => { expect(dispatchQueuedMessageHistory("undo")).toBe(true); await waitForQueuedMessageHistory(); });
      expect(ids()).toEqual(["previous"]);
      expect(ids("next-owner")).toEqual([]);
      await act(async () => { expect(dispatchQueuedMessageHistory("redo")).toBe(true); await waitForQueuedMessageHistory(); });
      expect(ids()).toEqual(["previous", "two", "four"]);
      expect(useAppStore.getState()).toMatchObject({ conversationId: "next-owner", draft: "new draft" });
      expect(notify).toHaveBeenCalledTimes(3);
      expect(removeSubmittedThreadReferences("drop-owner", beforeUndo)).toBe(0);
    } finally { stop(); }
  });

  it("does not remove a replacement reference or resurrect a previously deleted one on batch undo and redo", async () => {
    const { composer } = renderComposer();
    fireEvent.drop(composer, { dataTransfer: batch(local("one"), local("two"), local("three")) });
    act(() => {
      removeThreadReference("drop-owner", "one");
      removeThreadReference("drop-owner", "three");
      addThreadReference("drop-owner", { ...local("one"), title: "Newer", source: "picker" });
    });
    await act(async () => { expect(dispatchQueuedMessageHistory("undo")).toBe(true); await waitForQueuedMessageHistory(); });
    expect(getThreadReferences("drop-owner")).toMatchObject([{ threadId: "one", title: "Newer" }]);
    await act(async () => { expect(dispatchQueuedMessageHistory("redo")).toBe(true); await waitForQueuedMessageHistory(); });
    expect(ids()).toEqual(["one", "two"]);
    act(() => resetThreadReferencesForTests());
    expect(dispatchQueuedMessageHistory("undo")).toBe(false);
  });

  it("rejects mixed hosts, malformed selections and owner switches between hover and drop atomically", () => {
    const { composer } = renderComposer();
    for (const bad of [null, {}, { threadId: "anonymous" }, local(" "), { ...local("foreign"), hostId: "remote" }]) {
      fireEvent.drop(composer, { dataTransfer: batch(local("one"), bad) });
    }
    const dataTransfer = batch(local("two"), local("three"));
    fireEvent.dragOver(composer, { dataTransfer });
    act(() => useAppStore.setState({ conversationId: "next-owner" }));
    fireEvent.dragOver(composer, { dataTransfer });
    fireEvent.drop(composer, { dataTransfer });
    act(() => useAppStore.setState({ pendingConversationSwitchId: "pending" }));
    fireEvent.drop(composer, { dataTransfer: batch(local("four"), local("five")) });
    expect(ids()).toEqual([]);
    expect(ids("next-owner")).toEqual([]);
    expect(dispatchQueuedMessageHistory("undo")).toBe(false);
    expect(mocks.pushToast).not.toHaveBeenCalled();
  });

  it("leaves ordinary text drag and drop available to the browser", () => {
    const { input, composer } = renderComposer();
    const dataTransfer = { types: ["text/plain"], files: [], getData: () => "dragged text" };

    expect(fireEvent.dragOver(input, { dataTransfer })).toBe(true);
    expect(composer.getAttribute("data-drag-over")).toBe("false");
    expect(fireEvent.drop(input, { dataTransfer })).toBe(true);
    expect(fireEvent.dragOver(composer, { dataTransfer })).toBe(true);
    expect(fireEvent.drop(composer, { dataTransfer })).toBe(true);
    expect(mocks.upload).not.toHaveBeenCalled();
  });

  it("keeps the border while moving between children and clears it on exit", () => {
    const { input, composer, footer } = renderComposer();
    beginFileDrag(input, composer);

    leaveTo(input, footer);
    expect(composer.getAttribute("data-drag-over")).toBe("true");
    leaveTo(footer, input);
    expect(composer.getAttribute("data-drag-over")).toBe("true");
    leaveTo(input, document.body);
    expect(composer.getAttribute("data-drag-over")).toBe("false");
  });

  it("clears the border when the drag leaves the window", () => {
    const { input, composer } = renderComposer();
    beginFileDrag(input, composer);

    leaveTo(input, null);

    expect(composer.getAttribute("data-drag-over")).toBe("false");
  });

  it.each(["outside drop", "dragend", "blur", "Escape"])("clears the border on %s", (ending) => {
    const { input, composer } = renderComposer();
    beginFileDrag(input, composer);

    if (ending === "outside drop") fireEvent.drop(document.body, { dataTransfer: fileTransfer() });
    if (ending === "dragend") fireEvent.dragEnd(document.body);
    if (ending === "blur") fireEvent.blur(window);
    if (ending === "Escape") fireEvent.keyDown(input, { key: "Escape" });

    expect(composer.getAttribute("data-drag-over")).toBe("false");
    expect(mocks.upload).not.toHaveBeenCalled();
  });

  it("cancels a file drag with Escape without interrupting the turn, then restores normal Escape", async () => {
    useAppStore.setState({
      isStreaming: true,
      messages: [{
        id: "stream-message",
        turnId: "stream-turn",
        role: "assistant",
        content: "Working",
        artifacts: [],
        timestamp: 1,
        isStreaming: true,
      }],
    });
    const { input, composer } = renderComposer();
    mocks.send.mockClear();
    beginFileDrag(input, composer);

    expect(fireEvent.keyDown(input, { key: "Escape" })).toBe(false);

    expect(composer.getAttribute("data-drag-over")).toBe("false");
    expect(mocks.send).not.toHaveBeenCalled();
    expect(useAppStore.getState().isStreaming).toBe(true);

    await act(async () => fireEvent.keyDown(input, { key: "Escape" }));

    expect(mocks.awaitResult).toHaveBeenCalledExactlyOnceWith({
      type: "interrupt",
      conversation_id: "drop-owner",
      turn_id: "stream-turn",
      message_id: "stream-message",
    }, "interrupt", { silent: true });
  });

  it("lets the sidebar pointer sensor cancel a pending thread drop on Escape", async () => {
    const { MINICODE_THREAD_DRAG_MIME } = await import("./pasted-text");
    const { composer } = renderComposer();
    const row = document.createElement("div");
    row.dataset.sidebarSortDragging = "true";
    document.body.append(row);
    const listener = vi.fn();
    document.addEventListener("keydown", listener);
    try {
      fireEvent.dragOver(composer, { dataTransfer: { types: [MINICODE_THREAD_DRAG_MIME] } });
      expect(composer.getAttribute("data-drag-kind")).toBe("thread");
      expect(fireEvent.keyDown(document.body, { key: "Escape", code: "Escape" })).toBe(false);
      expect(listener).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ code: "Escape", defaultPrevented: true }));
      expect(composer.getAttribute("data-drag-over")).toBe("false");
    } finally {
      document.removeEventListener("keydown", listener);
      row.remove();
    }
  });

  it("W10UX-07: distinguishes dragged thread and workspace file references with tri-state drop overlay and executes /chat /ide commands", async () => {
    const { MINICODE_THREAD_DRAG_MIME, MINICODE_WORKSPACE_FILE_DRAG_MIME } = await import("./pasted-text");
    const { executeRuntimeSlashCommand } = await import("../lib/runtime-commands");
    const { clearThreadReferences, getThreadReferences } = await import("../lib/thread-references");
    clearThreadReferences("drop-owner");
    const { input, composer } = renderComposer();

    const threadTransfer = {
      types: [MINICODE_THREAD_DRAG_MIME, "text/plain"],
      files: [],
      getData: (type: string) =>
        type === MINICODE_THREAD_DRAG_MIME
          ? JSON.stringify({ threadId: "conv-ref-1", title: "Auth Migration", workspaceRoot: "C:/drop-workspace" })
          : "",
    };
    expect(fireEvent.dragOver(input, { dataTransfer: threadTransfer })).toBe(false);
    expect(composer.getAttribute("data-drag-over")).toBe("true");
    expect(composer.getAttribute("data-drag-kind")).toBe("thread");
    expect(fireEvent.drop(composer, { dataTransfer: threadTransfer })).toBe(false);
    expect(getThreadReferences("drop-owner")).toEqual([
      expect.objectContaining({ threadId: "conv-ref-1", title: "Auth Migration" }),
    ]);
    clearThreadReferences("drop-owner");

    const fileRefTransfer = {
      types: [MINICODE_WORKSPACE_FILE_DRAG_MIME],
      files: [],
      getData: (type: string) =>
        type === MINICODE_WORKSPACE_FILE_DRAG_MIME
          ? JSON.stringify({ path: "src/index.ts", name: "index.ts", kind: "file" })
          : "",
    };
    expect(fireEvent.dragOver(input, { dataTransfer: fileRefTransfer })).toBe(false);
    expect(composer.getAttribute("data-drag-kind")).toBe("reference");
    expect(fireEvent.drop(composer, { dataTransfer: fileRefTransfer })).toBe(false);
    expect(useAppStore.getState().selectedMentions).toEqual([
      expect.objectContaining({ path: "src/index.ts", name: "index.ts", kind: "file" }),
    ]);

    useAppStore.setState({ appMode: "code" });
    const slashDeps = {
      getState: () => useAppStore.getState(),
      sendChatMessage: vi.fn(async () => true),
    };
    await expect(executeRuntimeSlashCommand("/chat", slashDeps)).resolves.toEqual({ sent: true, reset: "input" });
    expect(useAppStore.getState().appMode).toBe("cowork");
    await expect(executeRuntimeSlashCommand("/ide", slashDeps)).resolves.toEqual({ sent: true, reset: "input" });
    expect(useAppStore.getState().appMode).toBe("code");
  });

  it("W10FW11A-01: Composer listens to composer:switch-execution-target for /local and /worktree across draft, active, and non-Git workspaces", async () => {
    const { executeRuntimeSlashCommand } = await import("../lib/runtime-commands");
    const slashDeps = {
      getState: () => useAppStore.getState(),
      setState: () => {},
      sendClientCommand: mocks.send,
      sendChatMessage: vi.fn(async () => true),
      confirmClear: vi.fn(async () => true),
    };

    // 1. Draft in Git repo: /worktree sends real conversation.create with git_isolated: true
    useAppStore.setState({
      conversationId: null,
      conversations: [],
      workingDirectory: "C:/git-repo",
      workspaceGit: { branch: "main", isWorktree: false, currentPath: "C:/git-repo" },
      gitChanges: { isGitRepo: true, status: "idle", files: [], stagedCount: 0, unstagedCount: 0, untrackedCount: 0 },
    });
    renderComposer(false);

    mocks.awaitResult.mockResolvedValueOnce({
      type: "command.result",
      command: "conversation.create",
      level: "success",
      message: "",
      data: { conversation_id: "conv-wt-new" },
    });
    await act(async () => {
      await executeRuntimeSlashCommand("/worktree", slashDeps);
      await Promise.resolve();
    });
    expect(mocks.awaitResult).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "conversation.create",
        conversation_type: "main",
        git_isolated: true,
        workspace_root: "C:/git-repo",
        base_branch: "main",
      }),
      "conversation.create",
      expect.objectContaining({ silent: true }),
    );
    expect(mocks.pushToast).toHaveBeenCalledWith(expect.stringMatching(/Worktree|worktree/), "success");

    // 2. Non-Git repo: /worktree warns user and never sends conversation.create
    mocks.awaitResult.mockClear();
    mocks.pushToast.mockClear();
    useAppStore.setState({
      conversationId: null,
      conversations: [],
      workingDirectory: "C:/plain-folder",
      workspaceGit: null,
      gitChanges: { isGitRepo: false, status: "idle", files: [], stagedCount: 0, unstagedCount: 0, untrackedCount: 0 },
    });
    await act(async () => {
      await executeRuntimeSlashCommand("/worktree", slashDeps);
      await Promise.resolve();
    });
    expect(mocks.awaitResult).not.toHaveBeenCalled();
    expect(mocks.pushToast).toHaveBeenCalledWith(expect.stringMatching(/Git/), "warning");

    // 3. Active local Git chat: /local informs user instead of silently swallowing; /worktree hands off via real store fields
    mocks.pushToast.mockClear();
    mocks.handoff.mockClear();
    useAppStore.setState({
      conversationId: "conv-active-1",
      workingDirectory: "C:/git-repo",
      workspaceGit: { branch: "main", isWorktree: false, currentPath: "C:/git-repo" },
      gitChanges: { isGitRepo: true, status: "idle", files: [], stagedCount: 0, unstagedCount: 0, untrackedCount: 0 },
      conversations: [
        { id: "conv-active-1", title: "Feature Chat", updatedAt: "now", gitBranch: "main", gitIsolated: false },
      ],
    });
    await act(async () => {
      await executeRuntimeSlashCommand("/local", slashDeps);
      await Promise.resolve();
    });
    expect(mocks.handoff).not.toHaveBeenCalled();
    expect(mocks.pushToast).toHaveBeenCalledWith(expect.stringMatching(/本地工作区|local workspace/i), "info");

    await act(async () => {
      await executeRuntimeSlashCommand("/worktree", slashDeps);
      await Promise.resolve();
    });
    expect(mocks.handoff).toHaveBeenCalledExactlyOnceWith("conv-active-1", "Feature Chat", "worktree");

    // 4. Draft inside a worktree: /local switches back to main checkout via real workspace APIs
    mocks.pushToast.mockClear();
    useAppStore.setState({
      conversationId: null,
      conversations: [],
      workingDirectory: "C:/git-repo/.worktrees/wt-1",
      workspaceGit: {
        branch: "codex/wt-1",
        isWorktree: true,
        currentPath: "C:/git-repo/.worktrees/wt-1",
        mainRepoPath: "C:/git-repo",
      },
      gitChanges: { isGitRepo: true, status: "idle", files: [], stagedCount: 0, unstagedCount: 0, untrackedCount: 0 },
    });
    await act(async () => {
      await executeRuntimeSlashCommand("/local", slashDeps);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mocks.switchWorktree).toHaveBeenCalledExactlyOnceWith("C:/git-repo/.worktrees/wt-1", "C:/git-repo");
    expect(mocks.activateWorkspaceFolder).toHaveBeenCalledExactlyOnceWith("C:/git-repo", expect.any(String));
    expect(mocks.pushToast).toHaveBeenCalledWith(expect.stringMatching(/本地工作区|local workspace/i), "success");
  });
});
