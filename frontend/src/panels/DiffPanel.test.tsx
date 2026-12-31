/* @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore, waitEditorDraftRecovery } from "../stores";
import { sendClientCommand, sendClientCommandAwaitResult, sendPromptResponseCommand } from "../protocol/ws-outbox";
import { showConfirm } from "../overlays/DialogService";
import { DiffPanel } from "./DiffPanel";
import { __resetOpenWebInBrowserForTests, subscribeBrowserRequests } from "../chat/open-web-in-browser";
import * as deferredTurnDiff from "../chat/load-message-turn-diff";
import type { ChatMessage, GitChangeFile, GitChangesState, GitComparisonState, GitDiffSource, GitReviewSelection, TurnDiffState } from "../stores/types";
import { clearDiffCommentScope, clearDiffReaderDrafts, readComposerDiffCommentState, readDiffCommentState, setComposerDiffComments } from "../lib/diff-comment-storage";
import { setWordDiffsEnabled } from "../chat/diff/word-diff-preference";
import { setDiffViewPreference } from "../chat/diff/diff-view-preferences";
import { clearGitReviewSelection } from "../chat/diff/git-review-selection";
import { readGitReviewOptions, type GitReviewOptions } from "../chat/diff/git-review-options";
import { clearReviewExpansion } from "../chat/diff/review-expansion-state";
import { readFileWorkspaceApplyPatch, readFileWorkspaceBranches, readFileWorkspaceChanges, readFileWorkspaceComparisonOriginal, readFileWorkspaceComparisonPreview } from "../protocol/file-workspace";
import * as clipboard from "../lib/clipboard";
import { publishReviewDeepLink, toggleChangesPanel } from "../lib/changes-panel";
import * as workspaceProtocol from "../protocol/workspace";
import * as reviewHistory from "../lib/review-history";
import * as codeReview from "../chat/code-review";
import { PanelVisibilityContext } from "../shell/panel-visibility";
import { FileContentSearch } from "./FileContentSearch";
import { searchFileContent } from "../protocol/file-content-search";
import { useFileContentSearchHistory } from "./file-content-search-state";

const commandIds = vi.hoisted(() => ({ next: 0 }));

vi.hoisted(() => {
  globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} } as any;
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

vi.mock("../protocol/ws-outbox", () => ({
  sendClientCommand: vi.fn(),
  sendClientCommandAwaitResult: vi.fn(),
  sendPromptResponseCommand: vi.fn(),
  createClientCommandId: () => `diff-test-command-${++commandIds.next}`,
  commandResultSucceeded: (event: { level?: string }) => event.level !== "error" && event.level !== "failed",
}));

vi.mock("../chat/diff/git-review-options", () => ({ readGitReviewOptions: vi.fn() }));
vi.mock("../protocol/file-workspace", async importOriginal => ({ ...await importOriginal<typeof import("../protocol/file-workspace")>(),
  readFileWorkspaceApplyPatch: vi.fn(), readFileWorkspaceBranches: vi.fn(), readFileWorkspaceChanges: vi.fn(),
  readFileWorkspaceComparisonPreview: vi.fn(), readFileWorkspaceComparisonOriginal: vi.fn() }));
vi.mock("../protocol/file-content-search", async importOriginal => ({ ...await importOriginal<typeof import("../protocol/file-content-search")>(),
  searchFileContent: vi.fn() }));

vi.mock("../overlays/DialogService", () => ({
  showConfirm: vi.fn(),
}));

vi.mock("../lib/monaco-colorize", () => ({
  guessLanguageFromPath: (path?: string) => (path && /\.[cm]?tsx?$/i.test(path) ? "typescript" : "python"),
  extractFilePathFromDiff: () => "src/app.py",
  useColorizedLines: (lines: Array<{ kind: string; text: string }>) =>
    lines.map((line) => `<span data-testid="syntax-${line.kind}">${line.text}</span>`),
}));

vi.mock("../components/MonacoDiffView", () => ({
  MonacoDiffView: () => null,
}));

const defaultOptions: GitReviewOptions = {
  is_git_repo: true, current_branch: "feature", default_base_branch: "main", branches: ["main", "feature"],
  merge_base_sha: "a".repeat(40), commits: [{ sha: "b".repeat(40), committedAt: "2026-10-17T00:00:00Z", subject: "Actual commit", message: "Actual commit body" }],
  comparison_status: "success", reason: null,
};

function comparisonFixture(files: GitChangeFile[] = [], overrides: Partial<GitComparisonState> = {}): GitComparisonState {
  const source = overrides.source ?? "unstaged";
  return { source, files, loading: false, status: "success", snapshot: {
    conversationId: "conv-diff", workspaceRoot: "C:\\workspace", source,
    generation: `snapshot-${source}-1`, hideWhitespace: false,
  }, ...overrides };
}

function gitFixture(files: GitChangeFile[] = [], comparison: Partial<GitComparisonState> = {}, fields: Partial<GitChangesState> = {}): GitChangesState {
  return { workingTree: [], staged: [], untracked: [], loading: false, isGitRepo: true,
    comparison: comparisonFixture(files, comparison), ...fields };
}

function supplyComparisons(...responses: GitComparisonState[]) {
  vi.mocked(useAppStore.getState().requestGitComparison).mockImplementation((selection: GitReviewSelection) => {
    const response = responses.find(item => item.source === selection.source);
    if (response) useAppStore.setState(state => ({ gitChanges: { ...state.gitChanges,
      comparison: { ...response, ...selection } } }));
  });
}

function chooseDiffSource(label: string) {
  fireEvent.click(screen.getByRole("button", { name: /Diff 来源/ }));
  fireEvent.click(screen.getByRole("menuitemradio", { name: label, exact: true }));
}

function gitFileTrigger(path: string, source: GitDiffSource = "unstaged") {
  const labels: Record<GitDiffSource, string> = { unstaged: "未暂存", staged: "已暂存", uncommitted: "未提交", branch: "此分支", commit: "提交" };
  return screen.getByRole("button", { name: `审阅${labels[source]} ${path}`, exact: true });
}

function openGitFile(path: string, source: GitDiffSource = "unstaged") {
  const trigger = gitFileTrigger(path, source);
  if (trigger.getAttribute("aria-expanded") === "false") fireEvent.click(trigger);
  return trigger;
}

function changeDiffLayout(mode: "unified" | "split") {
  const current = JSON.parse(localStorage.getItem("editorDiffViewMode")!) as "unified" | "split" | "auto";
  if (current === mode) return;
  if (current === "split") fireEvent.click(screen.getByRole("button", { name: "将差异视图切换为自动布局" }));
  if (current !== "unified") fireEvent.click(screen.getByRole("button", { name: "自动差异视图：改用统一差异视图" }));
  if (mode === "split") fireEvent.click(screen.getByRole("button", { name: "切换到拆分差异视图" }));
}

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem("last-explicit-review-diff-filter", JSON.stringify("unstaged"));
  localStorage.setItem("editorDiffViewMode", JSON.stringify("unified"));
  for (const owner of ["conv-diff", "conv-other", "conv-next", "newer-owner"]) {
    clearGitReviewSelection(owner);
    clearReviewExpansion(owner);
  }
  vi.stubGlobal("ResizeObserver", class {
    constructor(private callback: ResizeObserverCallback) {}
    observe(target: Element) { this.callback([{ target, contentRect: { width: 900, height: 600 } } as ResizeObserverEntry], this as unknown as ResizeObserver); }
    unobserve() {} disconnect() {}
  });
  vi.stubGlobal("IntersectionObserver", class {
    constructor(private callback: IntersectionObserverCallback) {}
    observe(target: Element) { this.callback([{ target, isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver); }
    unobserve() {} disconnect() {}
  });
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
  setWordDiffsEnabled(true);
  clearDiffCommentScope("conv-diff");
  __resetOpenWebInBrowserForTests();
  useAppStore.setState({
    conversationId: "conv-diff",
    activeConversationDraftId: null,
    pendingConversationSwitchId: null,
    pendingConversationCreateId: null,
    workingDirectory: "C:\\workspace",
    requestGitChanges: vi.fn(), requestGitComparison: vi.fn(),
    gitReviewRequest: null,
    turnDiffs: {},
    rightPanelExpanded: false,
    gitChanges: gitFixture(), diffReview: null, messages: [],
  });
  vi.mocked(readGitReviewOptions).mockReset().mockResolvedValue(defaultOptions);
  vi.mocked(sendClientCommand).mockReturnValue(true);
  vi.mocked(sendClientCommandAwaitResult).mockResolvedValue({
    type: "command.result",
    command: "control_response",
    level: "info",
    message: "",
    data: {},
  });
  vi.mocked(sendPromptResponseCommand).mockResolvedValue(null);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  useAppStore.setState({ diffReview: null, messages: [], gitChanges: gitFixture([]) });
  vi.mocked(sendClientCommand).mockReset();
  vi.mocked(sendClientCommandAwaitResult).mockReset();
  vi.mocked(sendPromptResponseCommand).mockReset();
  vi.mocked(showConfirm).mockReset();
});

describe("conversation review streaming work", () => {
  it("closes the actual source menu when its panel hides and retains file expansion on return", async () => {
    const patch = (path: string) => `diff --git a/${path} b/${path}\n@@ -1 +1 @@\n-old\n+new`;
    useAppStore.setState({ draft: "Keep review draft", gitChanges: gitFixture([
      { path: "a.ts", patch: patch("a.ts"), additions: 1, deletions: 1 },
      { path: "b.ts", patch: patch("b.ts"), additions: 1, deletions: 1 },
    ]) });
    const panel = (visible: boolean) => <PanelVisibilityContext.Provider value={visible}><DiffPanel /></PanelVisibilityContext.Provider>;
    const view = render(panel(true));
    await act(async () => {});
    const first = openGitFile("a.ts");
    fireEvent.click(first);
    const second = openGitFile("b.ts");
    fireEvent.click(screen.getByRole("button", { name: /Diff 来源/ }));
    expect(screen.getByRole("menuitemradio", { name: "未暂存", exact: true })).toBeTruthy();
    view.rerender(panel(false));
    expect(screen.queryByRole("menu")).toBeNull();
    view.rerender(panel(true));
    expect(screen.queryByRole("menu")).toBeNull();
    expect(gitFileTrigger("a.ts")).toBe(first);
    expect(first.getAttribute("aria-expanded")).toBe("false");
    expect(gitFileTrigger("b.ts")).toBe(second);
    expect(second.getAttribute("aria-expanded")).toBe("true");
    expect(useAppStore.getState().draft).toBe("Keep review draft");
    chooseDiffSource("未暂存");
  });

  const patch = (path: string, value: string) => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-old\n+${value}`;
  const answer = (id: string): ChatMessage => ({ id, role: "assistant", turnId: `turn-${id}`, content: "Done", timestamp: 2, artifacts: [],
    blocks: [{ type: "tool_call", record: { id: `edit-${id}`, name: "apply_patch", status: "success", startedAt: 1,
      args: { patch: patch(`${id}.ts`, `change_${id}`) } } }] });

  it("avoids history and comment recomputation for actual text/stdout events, then projects changed receipts and empty aggregates", async () => {
    const history = vi.spyOn(reviewHistory, "buildReviewHistory");
    const comments = vi.spyOn(codeReview, "codeReviewComments");
    const past = Array.from({ length: 80 }, (_, index) => answer(`past-${index}`));
    useAppStore.setState({ messages: [...past, { ...answer("live"), isStreaming: true, content: "" }] });
    render(<DiffPanel />);
    await act(async () => {});
    history.mockClear(); comments.mockClear();
    for (let index = 0; index < 50; index += 1) {
      act(() => {
        useAppStore.getState().appendAgentMessageDelta("reply", `word ${index} `, "conv-diff", "live", "reply");
        useAppStore.getState().updateToolCall("edit-live", { stdoutPreview: `output ${index}`, seq: index }, "conv-diff", undefined, "live");
      });
    }
    expect(history).not.toHaveBeenCalled();
    expect(comments).not.toHaveBeenCalled();
    expect(useAppStore.getState().messages.at(-1)?.blocks?.some(block => block.type === "text" && block.content.includes("word 49"))).toBe(true);
    act(() => useAppStore.getState().updateToolCall("edit-live", { args: { patch: patch("live.ts", "corrected_receipt") }, seq: 51 }, "conv-diff", undefined, "live"));
    expect(history).toHaveBeenCalledOnce();
    expect(comments).not.toHaveBeenCalled();
    chooseDiffSource("上一轮");
    expect(screen.getByText("corrected_receipt", { exact: true })).toBeTruthy();
    const aggregate = { threadId: "conv-diff", turnId: "turn-live", messageId: "live", updatedAt: 1, diff: patch("final.ts", "aggregate_final") };
    act(() => useAppStore.setState({ turnDiffs: { "conv-diff": aggregate } }));
    expect(screen.queryByText("corrected_receipt", { exact: true })).toBeNull();
    expect(screen.getByText("aggregate_final", { exact: true })).toBeTruthy();
    act(() => useAppStore.setState({ turnDiffs: { "conv-diff": { ...aggregate, diff: "" } } }));
    expect(screen.queryByText("aggregate_final", { exact: true })).toBeNull();
    expect(history.mock.results.at(-1)?.value).toHaveLength(81);
    expect(history.mock.results.at(-1)?.value[1].files[0].path).toBe("past-79.ts");
  });

  it("publishes completed review findings without replaying history, and removes findings after transcript replacement", async () => {
    const history = vi.spyOn(reviewHistory, "buildReviewHistory");
    const comments = vi.spyOn(codeReview, "codeReviewComments");
    const scope = { mode: "uncommitted" as const, cwd: "C:/workspace", gitRoot: "C:/workspace" };
    const source = patch("live.ts", "review_change");
    useAppStore.setState({ messages: [{ ...answer("live"), isStreaming: true, content: "" }], diffReview: {
      requestId: "code-review:input", conversationId: "conv-diff", workspaceRoot: "C:/workspace", codeReview: scope,
      mode: "view", status: "viewing", diff: source, files: [{ path: "live.ts", patch: source }], fileDecisions: {},
    } });
    render(<DiffPanel />);
    await act(async () => {});
    history.mockClear(); comments.mockClear();
    const finding = '::code-comment{title="Actual finding" body="Retain the changed value." file="C:/workspace/live.ts" start=1 end=1}';
    act(() => useAppStore.getState().appendAgentMessageDelta("reply", finding, "conv-diff", "live", "reply"));
    expect(comments).not.toHaveBeenCalled();
    expect(screen.queryByText("Actual finding", { exact: true })).toBeNull();
    act(() => {
      useAppStore.getState().completeAgentMessage({ id: "reply", text: finding, source: "reply" }, "conv-diff", undefined, "live");
      useAppStore.getState().finishStreaming("conv-diff", undefined, "completed", "live");
    });
    expect(comments).toHaveBeenCalledOnce();
    expect(history).not.toHaveBeenCalled();
    expect(screen.getByText("Actual finding", { exact: true })).toBeTruthy();
    act(() => useAppStore.setState({ messages: [answer("other")] }));
    expect(screen.queryByText("Actual finding", { exact: true })).toBeNull();
    expect(history).toHaveBeenCalledOnce();
    expect(comments).toHaveBeenCalledTimes(2);
  });
});

describe("project drafts use the standalone Changes producer", () => {
  const projectA = "C:/changes-draft-project-a";
  const projectB = "C:/changes-draft-project-b";
  const comparison = (selection: GitReviewSelection, text = "draft change") => {
    const files = ["a.ts", "b.ts"].map(path => ({ path, patch: `@@ -1 +1 @@\n-old\n+${text} ${path}`, additions: 1, deletions: 1 }));
    return { ...selection, loading: false, isGitRepo: true, status: "success" as const, files, diff: files.map(file => file.patch).join("\n") };
  };
  const selectDraft = (id: string, root: string) => useAppStore.setState(state => ({
    conversationId: null, activeConversationDraftId: id, workingDirectory: root, gitReviewRequest: null,
    conversationDrafts: { ...state.conversationDrafts, [id]: { id, workspaceRoot: root, bindWorkspace: true,
      appMode: "cowork", permissionMode: "confirm", permissionEdited: false, modelSelection: { mode: "default" },
      selectionLoading: false, selectionError: null, preferencesLoading: false } },
    isConnected: true, draft: `unsent ${id}`, workspaceFileTabs: [], rightPanelOpen: false, rightStackTab: "tasks",
  }));

  beforeEach(() => {
    vi.mocked(readFileWorkspaceBranches).mockReset().mockResolvedValue({ ...defaultOptions, branches: ["main", "feature", "origin/release"] });
    vi.mocked(readFileWorkspaceChanges).mockReset().mockImplementation(async (_owner, selection) => comparison(selection));
    vi.mocked(readFileWorkspaceApplyPatch).mockReset().mockResolvedValue("draft patch");
    vi.mocked(readFileWorkspaceComparisonPreview).mockReset().mockResolvedValue({
      file_name: "",
      path: "",
      media_type: "text/markdown",
      kind: "markdown",
      size_bytes: 0,
      summary: "",
      parse_error: null,
      content: "",
      content_chars: 0,
      truncated: false,
      has_native: false,
    });
    vi.mocked(readFileWorkspaceComparisonOriginal).mockReset().mockResolvedValue(new Blob([]));
    window.localStorage.removeItem("diffRichPreview");
  });

  it("opens a selected project through the common shortcut and panel route without creating or querying a conversation", async () => {
    selectDraft("changes-direct", projectA);
    const before = useAppStore.getState();
    act(() => toggleChangesPanel());
    render(<DiffPanel />);
    await screen.findByText("draft change a.ts");
    const owner = { scopeId: `home:${projectA}`, conversationId: null, executionCwd: projectA, browserRoot: projectA };
    expect(readFileWorkspaceBranches).toHaveBeenCalledWith(owner, expect.any(AbortSignal), undefined, projectA);
    expect(readFileWorkspaceChanges).toHaveBeenCalledWith(owner, { source: "unstaged" }, false, expect.any(AbortSignal), projectA);
    expect(useAppStore.getState()).toMatchObject({ conversationId: null, activeConversationDraftId: "changes-direct", draft: "unsent changes-direct", rightStackTab: "diff" });
    expect(useAppStore.getState().gitChanges).toBe(before.gitChanges);
    expect(before.requestGitChanges).not.toHaveBeenCalled();
    expect(before.requestGitComparison).not.toHaveBeenCalled();
    expect(readGitReviewOptions).not.toHaveBeenCalled();
    expect(sendClientCommand).not.toHaveBeenCalled();
    expect(sendClientCommandAwaitResult).not.toHaveBeenCalled();
    fireEvent.click(within(screen.getByRole("region", { name: "审阅未暂存 a.ts" })).getByRole("button", { name: "打开位置" }));
    expect(useAppStore.getState().workspaceFileTabs).toMatchObject([{ owner, path: "a.ts" }]);
    expect(useAppStore.getState().conversationId).toBeNull();
  });

  it("retains each draft's branch, source, file expansion and file jump across same-project switching and remount", async () => {
    selectDraft("changes-remember-a", projectA);
    const view = render(<DiffPanel />);
    await screen.findByText("draft change a.ts");
    chooseDiffSource("此分支");
    await screen.findByRole("button", { name: "main", exact: true });
    fireEvent.click(screen.getByRole("button", { name: "main", exact: true }));
    fireEvent.click(screen.getByRole("menuitem", { name: "origin/release", exact: true }));
    await waitFor(() => expect(readFileWorkspaceChanges).toHaveBeenLastCalledWith(expect.anything(),
      { source: "branch", baseBranch: "origin/release", commitSha: undefined }, false, expect.any(AbortSignal), projectA));
    await screen.findByRole("button", { name: "审阅此分支 a.ts" });
    fireEvent.click(gitFileTrigger("a.ts", "branch"));
    fireEvent.click(screen.getByRole("button", { name: "跳转到文件", exact: true }));
    fireEvent.click(screen.getByRole("option", { name: "b.ts", exact: true }));
    expect(gitFileTrigger("a.ts", "branch").getAttribute("aria-expanded")).toBe("false");
    expect(gitFileTrigger("b.ts", "branch").getAttribute("aria-expanded")).toBe("true");

    act(() => selectDraft("changes-remember-b", projectA));
    await screen.findByText("draft change a.ts");
    chooseDiffSource("已暂存");
    await screen.findByRole("button", { name: "审阅已暂存 a.ts" });
    act(() => selectDraft("changes-remember-a", projectA));
    await screen.findByRole("button", { name: "origin/release", exact: true });
    await screen.findByRole("button", { name: "审阅此分支 a.ts" });
    expect(gitFileTrigger("a.ts", "branch").getAttribute("aria-expanded")).toBe("false");
    expect(gitFileTrigger("b.ts", "branch").getAttribute("aria-expanded")).toBe("true");
    if (screen.queryByRole("button", { name: "显示文件", exact: true })) fireEvent.click(screen.getByRole("button", { name: "显示文件", exact: true }));
    expect(screen.getByRole("treeitem", { name: "b.ts", exact: true }).getAttribute("aria-selected")).toBe("true");
    view.unmount();
    vi.mocked(HTMLElement.prototype.scrollIntoView).mockClear();
    render(<DiffPanel />);
    await screen.findByRole("button", { name: "origin/release", exact: true });
    await screen.findByRole("button", { name: "审阅此分支 a.ts" });
    expect(gitFileTrigger("a.ts", "branch").getAttribute("aria-expanded")).toBe("false");
    expect(HTMLElement.prototype.scrollIntoView).toHaveBeenCalledWith({ block: "start" });
    expect(useAppStore.getState().draft).toBe("unsent changes-remember-a");
    expect(sendClientCommand).not.toHaveBeenCalled();
  });

  it("aborts the previous project producer and ignores its late options and comparison", async () => {
    let finishOldComparison!: (value: ReturnType<typeof comparison>) => void;
    let finishOldOptions!: (value: GitReviewOptions) => void;
    let oldComparisonSignal: AbortSignal | undefined;
    let oldOptionsSignal: AbortSignal | undefined;
    vi.mocked(readFileWorkspaceChanges).mockImplementation((owner, selection, _whitespace, signal) => {
      if (owner.executionCwd === projectA) { oldComparisonSignal = signal; return new Promise(resolve => { finishOldComparison = resolve; }); }
      return Promise.resolve(comparison(selection, "current project"));
    });
    vi.mocked(readFileWorkspaceBranches).mockImplementation((owner, signal) => {
      if (owner.executionCwd === projectA) { oldOptionsSignal = signal; return new Promise(resolve => { finishOldOptions = resolve; }); }
      return Promise.resolve(defaultOptions);
    });
    selectDraft("changes-race-a", projectA);
    render(<DiffPanel />);
    expect(oldComparisonSignal?.aborted).toBe(false);
    act(() => selectDraft("changes-race-b", projectB));
    await screen.findByText("current project a.ts");
    expect(oldComparisonSignal?.aborted).toBe(true);
    expect(oldOptionsSignal?.aborted).toBe(true);
    await act(async () => { finishOldComparison(comparison({ source: "unstaged" }, "obsolete project"));
      finishOldOptions({ ...defaultOptions, current_branch: "obsolete-branch" }); });
    expect(screen.queryByText("obsolete project a.ts")).toBeNull();
    expect(screen.queryByText("obsolete-branch")).toBeNull();
    expect(useAppStore.getState()).toMatchObject({ conversationId: null, activeConversationDraftId: "changes-race-b", workingDirectory: projectB });
  });

  it("consumes a Files request once and does not replay its source or expansion when the draft panel remounts", async () => {
    selectDraft("changes-explicit", projectA);
    useAppStore.setState({ gitReviewRequest: { id: "changes-explicit-open-file", conversationId: null, workspaceRoot: projectA,
      path: "a.ts", section: "working", source: "branch", baseBranch: "origin/release",
      fileOwner: { scopeId: `home:${projectA}`, conversationId: null, executionCwd: projectA, browserRoot: projectA } } });
    const view = render(<DiffPanel />);
    await screen.findByText("draft change a.ts");
    chooseDiffSource("已暂存");
    await screen.findByRole("button", { name: "审阅已暂存 a.ts" });
    fireEvent.click(gitFileTrigger("a.ts", "staged"));
    expect(gitFileTrigger("a.ts", "staged").getAttribute("aria-expanded")).toBe("false");
    view.unmount();
    render(<DiffPanel />);
    await screen.findByRole("button", { name: "审阅已暂存 a.ts" });
    expect(gitFileTrigger("a.ts", "staged").getAttribute("aria-expanded")).toBe("false");
    expect(readFileWorkspaceChanges).toHaveBeenLastCalledWith(expect.objectContaining({ conversationId: null }),
      { source: "staged", baseBranch: "origin/release", commitSha: undefined }, false, expect.any(AbortSignal), projectA);
    expect(sendClientCommand).not.toHaveBeenCalled();
  });

  it("honors the Git file list's staged source and file request without requiring a fileOwner or materializing the draft", async () => {
    selectDraft("changes-git-file-list", projectA);
    useAppStore.setState({ gitReviewRequest: { id: "changes-git-staged-b", conversationId: null, workspaceRoot: projectA,
      path: "b.ts", section: "staged" } });
    render(<DiffPanel />);
    await screen.findByRole("button", { name: "审阅已暂存 b.ts" });
    expect(readFileWorkspaceChanges).toHaveBeenLastCalledWith(expect.objectContaining({ conversationId: null, executionCwd: projectA }),
      { source: "staged", baseBranch: undefined }, false, expect.any(AbortSignal), projectA);
    if (screen.queryByRole("button", { name: "显示文件", exact: true })) fireEvent.click(screen.getByRole("button", { name: "显示文件", exact: true }));
    expect(screen.getByRole("treeitem", { name: "b.ts", exact: true }).getAttribute("aria-selected")).toBe("true");
    expect(useAppStore.getState()).toMatchObject({ conversationId: null, activeConversationDraftId: "changes-git-file-list", draft: "unsent changes-git-file-list" });
    expect(sendClientCommand).not.toHaveBeenCalled();
    expect(sendClientCommandAwaitResult).not.toHaveBeenCalled();
  });

  it("FE-DIFF-STANDALONE-RICH-PREVIEW: renders standalone markdown previews with abort-safe project switching and staged/deleted/empty fallbacks", async () => {
    window.localStorage.removeItem("diffRichPreview");
    try {
      const makePreviewResponse = (fileName: string, path: string, content: string) => ({
        file_name: fileName,
        path,
        media_type: "text/markdown",
        kind: "markdown",
        size_bytes: content.length,
        summary: "",
        parse_error: null,
        content,
        content_chars: content.length,
        truncated: false,
        has_native: false,
      });

      vi.mocked(readFileWorkspaceChanges).mockImplementation(async (_owner, selection, _hideWs, _signal, root) => {
        if (root === projectB) {
          const files = [
            { path: "docs/README.md", patch: "@@ -1 +1 @@\n-before_b\n+raw_b_diff_line", additions: 1, deletions: 1 },
          ];
          return { ...selection, loading: false, isGitRepo: true, status: "success" as const, files, diff: files[0].patch };
        }
        const docsAdded = selection.source === "staged" ? "staged_docs_raw" : "raw_docs_change";
        const files = [
          { path: "docs/README.md", patch: `@@ -1 +1 @@\n-before_docs\n+${docsAdded}`, additions: 1, deletions: 1 },
          { path: "docs/deleted.md", status: "D" as const, patch: "@@ -1 +0,0 @@\n-deleted_doc_line", additions: 0, deletions: 1 },
          { path: "docs/empty.md", patch: "@@ -1 +1 @@\n-before_empty\n+empty_raw_line", additions: 1, deletions: 1 },
        ];
        return { ...selection, loading: false, isGitRepo: true, status: "success" as const, files, diff: files.map(file => file.patch).join("\n") };
      });

      vi.mocked(readFileWorkspaceComparisonPreview).mockImplementation(async (_owner, path, _selection, _side, _signal, root) => {
        if (root === projectB) {
          return makePreviewResponse("README.md", path, "# Project B Preview\n");
        }
        if (path === "docs/README.md") {
          return makePreviewResponse("README.md", path, "# Project A Heading\n\n| Col | Val |\n| --- | --- |\n| K | V |\n");
        }
        return makePreviewResponse(path.split("/").pop() ?? path, path, "");
      });

      selectDraft("changes-rich-preview-a", projectA);
      render(<DiffPanel />);

      // Before toggling "渲染预览", standalone diff stays raw and does not call preview RPC.
      await screen.findByText("raw_docs_change");
      expect(readFileWorkspaceComparisonPreview).not.toHaveBeenCalled();

      // Enable "渲染预览" via "“变更”选项".
      fireEvent.click(screen.getByRole("button", { name: "“变更”选项" }));
      fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "渲染预览" }));

      const headingA = await screen.findByRole("heading", { name: "Project A Heading" });
      const proseA = headingA.closest(".md-prose") as HTMLElement | null;
      expect(proseA).toBeTruthy();
      expect(within(proseA!).getByRole("columnheader", { name: "Col" })).toBeTruthy();
      expect(within(proseA!).getByRole("cell", { name: "V" })).toBeTruthy();
      expect(screen.queryByText("raw_docs_change")).toBeNull();
      expect(readFileWorkspaceComparisonPreview).toHaveBeenCalledWith(
        expect.objectContaining({ conversationId: null, executionCwd: projectA }),
        "docs/README.md",
        { source: "unstaged", baseBranch: undefined, commitSha: undefined },
        "new",
        expect.any(AbortSignal),
        projectA,
      );
      expect(sendClientCommand).not.toHaveBeenCalled();
      expect(sendClientCommandAwaitResult).not.toHaveBeenCalled();
      expect(useAppStore.getState()).toMatchObject({
        conversationId: null,
        activeConversationDraftId: "changes-rich-preview-a",
        draft: "unsent changes-rich-preview-a",
      });

      // Empty markdown response falls back to raw diff without crashing.
      await screen.findByText("empty_raw_line");

      // Deleted markdown file starts collapsed; expanding it still shows raw diff without preview RPC.
      fireEvent.click(gitFileTrigger("docs/deleted.md", "unstaged"));
      await screen.findByText("deleted_doc_line");
      expect(vi.mocked(readFileWorkspaceComparisonPreview).mock.calls.some(call => call[1] === "docs/deleted.md")).toBe(false);

      // Switching to staged falls back to raw diff and skips markdown preview RPC.
      vi.mocked(readFileWorkspaceComparisonPreview).mockClear();
      chooseDiffSource("已暂存");
      await screen.findByText("staged_docs_raw");
      expect(readFileWorkspaceComparisonPreview).not.toHaveBeenCalled();

      // Project switch race: pending projectA preview aborts cleanly when switching to projectB.
      let pendingSignal: AbortSignal | undefined;
      let resolvePendingA: ((value: Awaited<ReturnType<typeof readFileWorkspaceComparisonPreview>>) => void) | undefined;
      vi.mocked(readFileWorkspaceComparisonPreview).mockImplementation((_owner, path, _selection, _side, signal, root) => {
        if (root === projectA && path === "docs/README.md") {
          pendingSignal = signal;
          return new Promise(resolve => { resolvePendingA = resolve; });
        }
        if (root === projectB && path === "docs/README.md") {
          return Promise.resolve(makePreviewResponse("README.md", path, "# Project B Preview\n"));
        }
        return Promise.resolve(makePreviewResponse(path.split("/").pop() ?? path, path, ""));
      });

      chooseDiffSource("未暂存");
      await waitFor(() => expect(pendingSignal).toBeDefined());

      act(() => selectDraft("changes-rich-preview-b", projectB));
      await screen.findByRole("heading", { name: "Project B Preview" });
      expect(pendingSignal!.aborted).toBe(true);

      // Late resolution of aborted projectA preview never overwrites projectB.
      resolvePendingA?.(makePreviewResponse("README.md", "docs/README.md", "# Stale A Preview\n"));
      await act(async () => {});
      expect(screen.queryByRole("heading", { name: "Stale A Preview" })).toBeNull();
      expect(screen.getByRole("heading", { name: "Project B Preview" })).toBeTruthy();

      // Turning off "渲染预览" restores raw diff.
      fireEvent.click(screen.getByRole("button", { name: "“变更”选项" }));
      fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "渲染预览" }));
      await screen.findByText("raw_b_diff_line");
      expect(screen.queryByRole("heading", { name: "Project B Preview" })).toBeNull();
    } finally {
      window.localStorage.removeItem("diffRichPreview");
    }
  });
});

describe("Files All changes repository ownership", () => {
  it("uses the outside Source comparison actually loaded by Changes for search, without another Git read", async () => {
    const executionCwd = "file:///source/original", selectedRoot = "file:///outside%20%E7%94%A8%E6%88%B7%20%23%25";
    const owner = { scopeId: "conversation:conv-diff", conversationId: "conv-diff", executionCwd, browserRoot: selectedRoot, environmentId: "real-source" };
    useFileContentSearchHistory.setState({ groups: [] });
    vi.mocked(searchFileContent).mockReset().mockImplementation(async function* () { yield { type: "done", limited: false }; });
    vi.mocked(readFileWorkspaceBranches).mockReset().mockResolvedValue(defaultOptions);
    vi.mocked(readFileWorkspaceChanges).mockReset().mockImplementation(async (_owner, selection) => {
      const path = selection.source === "staged" ? "docs/current.md" : "src/current.ts";
      const content = `outside ${selection.source} content`;
      const patch = `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-old\n+${content}\n`;
      return { ...selection, isGitRepo: true, loading: false, status: "success", diff: patch,
        files: [{ path, patch, additions: 1, deletions: 1 }] };
    });
    useAppStore.setState({ conversationId: "conv-diff", workingDirectory: executionCwd, isConnected: true,
      conversations: [{ id: "conv-diff", title: "Source", updatedAt: "", executionCwd }],
      draft: "authored Source draft", attachments: [{ id: "keep", name: "keep.txt", type: "text/plain", size: 1, status: "ready" }],
      editorTabs: [{ id: "dirty-source", path: "src/current.ts", content: "unsaved", original: "saved", loading: false }],
      gitReviewRequest: { id: "source-priority-producer", path: "", section: "working", workspaceRoot: selectedRoot,
        conversationId: "conv-diff", source: "unstaged", fileOwner: owner } });
    await waitEditorDraftRecovery();
    const before = useAppStore.getState();
    const panel = render(<DiffPanel />);
    await screen.findByText("outside unstaged content");
    render(<FileContentSearch target={{ owner, root: selectedRoot, initialQuery: "needle" }} />);
    await waitFor(() => expect(searchFileContent).toHaveBeenLastCalledWith(owner,
      expect.objectContaining({ hostId: "real-source", roots: [selectedRoot], priorityFolders: ["/outside 用户 #%/src"] }), expect.any(AbortSignal)));
    expect(readFileWorkspaceChanges).toHaveBeenCalledOnce();
    chooseDiffSource("已暂存");
    await waitFor(() => expect(searchFileContent).toHaveBeenLastCalledWith(owner,
      expect.objectContaining({ priorityFolders: ["/outside 用户 #%/docs"] }), expect.any(AbortSignal)));
    expect(readFileWorkspaceChanges).toHaveBeenCalledTimes(2);
    panel.unmount();
    fireEvent.change(screen.getByRole("combobox", { name: "在文件中查找" }), { target: { value: "next" } });
    await waitFor(() => expect(searchFileContent).toHaveBeenLastCalledWith(owner,
      expect.objectContaining({ query: "next", priorityFolders: ["/outside 用户 #%/docs"] }), expect.any(AbortSignal)));
    expect(readFileWorkspaceChanges).toHaveBeenCalledTimes(2);
    const state = useAppStore.getState();
    expect(state.gitChanges).toBe(before.gitChanges); expect(state.editorTabs).toBe(before.editorTabs);
    expect(state.attachments).toBe(before.attachments); expect(state.conversationWorkbenchStates).toBe(before.conversationWorkbenchStates);
    expect(state).toMatchObject({ conversationId: "conv-diff", workingDirectory: executionCwd, draft: "authored Source draft" });
  });

  it.each([null, "conv-diff"])("keeps an independent repository away from the active chat state (%s)", async conversationId => {
    const owner = { scopeId: conversationId ? `conversation:${conversationId}` : "home:C:/B", conversationId: null, executionCwd: "C:/B", browserRoot: "C:/B" };
    const patch = "diff --git a/foreign.ts b/foreign.ts\n--- a/foreign.ts\n+++ b/foreign.ts\n@@ -1 +1 @@\n-old\n+foreign content\n";
    vi.mocked(readFileWorkspaceBranches).mockReset().mockResolvedValue(defaultOptions);
    vi.mocked(readFileWorkspaceChanges).mockReset().mockResolvedValue({ source: "branch", baseBranch: "origin/main", isGitRepo: true, loading: false,
      diff: patch, files: [{ path: "foreign.ts", patch, additions: 1, deletions: 1 }], status: "success" });
    vi.mocked(readFileWorkspaceApplyPatch).mockReset().mockResolvedValue(patch);
    const copy = vi.spyOn(clipboard, "copyText").mockResolvedValue(true);
    useAppStore.setState({ conversationId, workingDirectory: "C:/A", isConnected: true, draft: "keep draft", workspaceFileTabs: [],
      gitReviewRequest: { id: "files-owner-B", path: "", section: "working", workspaceRoot: "C:/B", conversationId,
        source: "branch", baseBranch: "origin/main", fileOwner: owner } });
    const before = useAppStore.getState();
    render(<DiffPanel />);
    await screen.findByText("foreign content");
    expect(readFileWorkspaceChanges).toHaveBeenCalledWith(owner, { source: "branch", baseBranch: "origin/main" }, false, expect.any(AbortSignal), "C:/B");
    expect(before.requestGitComparison).not.toHaveBeenCalled();
    expect(useAppStore.getState().gitChanges).toBe(before.gitChanges);
    expect(useAppStore.getState().diffReview).toBe(before.diffReview);
    expect(sendClientCommand).not.toHaveBeenCalled();
    expect(sendClientCommandAwaitResult).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: /评论 [LR]/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "“变更”选项" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "复制 git apply 命令" }));
    await waitFor(() => expect(readFileWorkspaceApplyPatch).toHaveBeenCalledWith(owner, { source: "branch", baseBranch: "origin/main" }, "C:/B"));
    expect(copy).toHaveBeenCalledWith(expect.stringContaining(patch), "git apply", "已将 git apply 命令复制到剪贴板");
    fireEvent.click(screen.getByRole("button", { name: "打开位置" }));
    expect(useAppStore.getState().workspaceFileTabs).toMatchObject([{ owner, path: "foreign.ts" }]);
    expect(useAppStore.getState()).toMatchObject({ conversationId, workingDirectory: "C:/A", draft: "keep draft" });
  });

  it("passes Files comparison selection into the existing same-root conversation producer", async () => {
    useAppStore.setState({ gitReviewRequest: { id: "same-root-files", path: "", section: "working", workspaceRoot: "C:/workspace", conversationId: "conv-diff",
      source: "branch", baseBranch: "origin/main", fileOwner: { scopeId: "conversation:conv-diff", conversationId: "conv-diff", executionCwd: "C:/workspace", browserRoot: "C:/workspace" } } });
    render(<DiffPanel />);
    await waitFor(() => expect(useAppStore.getState().requestGitComparison).toHaveBeenCalledWith({ source: "branch", baseBranch: "origin/main" }));
  });
});

describe("DiffPanel", () => {
  it("renders an unknown child-root patch without editor navigation against the parent workspace", () => {
    useAppStore.setState({ diffReview: { requestId: "unknown-child", conversationId: "conv-diff", workspaceRoot: "", diff: "@@ -1 +1 @@\n-old\n+new",
      files: [{ path: "src/app.ts", patch: "@@ -1 +1 @@\n-old\n+new" }], selectedPath: "src/app.ts", mode: "view", status: "viewing", fileDecisions: {}, lineComments: [] } });
    render(<DiffPanel />);
    expect(screen.getByText("new")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "在编辑器中打开文件" })).toBeNull();
    expect(screen.queryByRole("button", { name: /在编辑器中打开 src\/app.ts 第/ })).toBeNull();
    expect(sendClientCommandAwaitResult).not.toHaveBeenCalled();
  });
  it("activates an isolated review's actual workspace before opening its source file", async () => {
    const openEditorFile = vi.fn();
    const originalOpen = useAppStore.getState().openEditorFile;
    useAppStore.setState({ openEditorFile, conversations: [{ id: "conv-diff", title: "Parent", workspaceRoot: "C:/workspace", updatedAt: "now" },
      { id: "child-workspace", title: "Child", workspaceRoot: "C:/isolated-child", updatedAt: "now" }], diffReview: {
      requestId: "child-review", conversationId: "conv-diff", workspaceRoot: "C:/isolated-child", diff: "@@ -1 +1 @@\n-old\n+new",
      selectedPath: "src/app.ts", files: [{ path: "src/app.ts", patch: "@@ -1 +1 @@\n-old\n+new" }], status: "viewing", mode: "view", fileDecisions: {}, lineComments: [],
    } });
    vi.mocked(sendClientCommandAwaitResult).mockImplementationOnce(async () => {
      useAppStore.getState().applyConversationSwitched({ conversationId: "child-workspace" });
      return { command: "workspace.set", level: "success", message: "activated", data: { conversation_id: "child-workspace", workspace_root: "C:/isolated-child" } };
    });
    try {
      render(<DiffPanel />);
      fireEvent.click(screen.getByRole("button", { name: "打开位置" }));
      await waitFor(() => expect(openEditorFile).toHaveBeenCalledWith("C:/isolated-child/src/app.ts", "app.ts", { line: 1, exact: true }));
      expect(sendClientCommandAwaitResult).toHaveBeenCalledWith(expect.objectContaining({ type: "workspace.set", path: "C:/isolated-child" }), "workspace.set");
    } finally { useAppStore.setState({ openEditorFile: originalOpen }); }
  });

  it("does not steal editor focus when workspace activation returns after a newer scope selection", async () => {
    const originalOpen = useAppStore.getState().openEditorFile;
    const openEditorFile = vi.fn();
    useAppStore.setState({ openEditorFile, draft: "保留未发送内容", diffReview: {
      requestId: "late-child-review", conversationId: "conv-diff", workspaceRoot: "C:/isolated-child", diff: "@@ -1 +1 @@\n-old\n+new",
      selectedPath: "src/app.ts", files: [{ path: "src/app.ts", patch: "@@ -1 +1 @@\n-old\n+new" }], status: "viewing", mode: "view", fileDecisions: {}, lineComments: [],
    } });
    let finish!: (event: Awaited<ReturnType<typeof sendClientCommandAwaitResult>>) => void;
    vi.mocked(sendClientCommandAwaitResult).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    try {
      render(<DiffPanel />);
      fireEvent.click(screen.getByRole("button", { name: "打开位置" }));
      useAppStore.setState({ conversationId: "newer-owner", workingDirectory: "C:/newer-workspace" });
      await act(async () => finish({ command: "workspace.set", level: "success", message: "activated", data: { conversation_id: "child-workspace", workspace_root: "C:/isolated-child" } }));
      expect(openEditorFile).not.toHaveBeenCalled();
      expect(useAppStore.getState().draft).toBe("保留未发送内容");
    } finally { useAppStore.setState({ openEditorFile: originalOpen }); }
  });
  it("loads the real deferred history once when its scope opens with files expanded by default", async () => {
    const persisted: TurnDiffState = { threadId: "conv-diff", turnId: "turn", messageId: "answer", diff: null,
      deferred: true, revision: 2, updatedAt: 1, source: "workspace_snapshot",
      files: [{ path: "src/a.ts", additions: 1, deletions: 1 }, { path: "src/b.ts", additions: 1, deletions: 1 }] };
    const answer = { id: "answer", turnId: "turn", role: "assistant" as const, content: "Done", artifacts: [], timestamp: 1, turnDiff: persisted };
    const load = vi.spyOn(deferredTurnDiff, "loadMessageTurnDiff").mockImplementation(async () => {
      const loaded = { ...persisted, deferred: false, diff: "diff --git a/src/a.ts b/src/a.ts\n@@ -1 +1 @@\n-oldA\n+newA\n"
        + "diff --git a/src/b.ts b/src/b.ts\n@@ -1 +1 @@\n-oldB\n+newB\n" };
      useAppStore.setState({ messages: [{ ...answer, turnDiff: loaded }] });
      return loaded;
    });
    useAppStore.setState({ diffReview: null, messages: [answer] });
    render(<DiffPanel />);
    expect(load).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /Diff 来源/ }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "上一轮", exact: true }));
    expect(screen.getByText("工作区比较")).toBeTruthy();
    await waitFor(() => expect(screen.getByText("newB")).toBeTruthy());
    expect(screen.getByText("newA")).toBeTruthy();
    expect(screen.getByRole("button", { name: "src/b.ts", exact: true }).getAttribute("aria-expanded")).toBe("true");
    expect(load).toHaveBeenCalledTimes(1);
    expect(load.mock.calls[0][0]).toEqual({ conversationId: "conv-diff", messageId: "answer", turnId: "turn", revision: 2 });
    expect(screen.getByRole("button", { name: "src/a.ts", exact: true })).toBeTruthy();
  });

  it("keeps an actual history load error visible without automatically repeating the same revision", async () => {
    const load = vi.spyOn(deferredTurnDiff, "loadMessageTurnDiff").mockRejectedValue(new Error("Retained patch is unavailable"));
    useAppStore.setState({ messages: [{ id: "deferred-answer", role: "assistant", content: "Done", turnId: "deferred-turn", timestamp: 1,
      turnDiff: { threadId: "conv-diff", turnId: "deferred-turn", messageId: "deferred-answer", deferred: true, revision: 7,
        diff: null, updatedAt: 1, files: [{ path: "src/history.ts", additions: 1, deletions: 1 }] } }] });
    const view = render(<DiffPanel />);
    chooseDiffSource("上一轮");
    await screen.findByText("Retained patch is unavailable");
    expect(load).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "自动换行" }));
    view.rerender(<DiffPanel />);
    await act(async () => {});
    expect(load).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("alert").textContent).toBe("Retained patch is unavailable");
  });

  it("aborts the old deferred revision before reading its replacement and ignores the old completion", async () => {
    const deferred = (revision: number): TurnDiffState => ({ threadId: "conv-diff", turnId: "deferred-turn", messageId: "deferred-answer",
      deferred: true, revision, diff: null, updatedAt: revision, files: [{ path: "src/history.ts", additions: 1, deletions: 1 }] });
    const answer = (turnDiff: TurnDiffState) => ({ id: "deferred-answer", role: "assistant" as const, content: "Done",
      turnId: "deferred-turn", timestamp: 1, turnDiff });
    const signals: AbortSignal[] = [], completions: Array<(value: TurnDiffState | undefined) => void> = [];
    const load = vi.spyOn(deferredTurnDiff, "loadMessageTurnDiff").mockImplementation((_owner, signal) => new Promise(resolve => {
      signals.push(signal!); completions.push(resolve);
    }));
    useAppStore.setState({ draft: "Keep my draft", messages: [answer(deferred(1))] });
    render(<DiffPanel />); chooseDiffSource("上一轮");
    expect(load).toHaveBeenCalledTimes(1);
    act(() => useAppStore.setState({ messages: [answer(deferred(2))] }));
    expect(signals[0].aborted).toBe(true);
    expect(load.mock.calls.map(([owner]) => owner.revision)).toEqual([1, 2]);
    await act(async () => completions[0](undefined));
    expect(screen.getByText("正在加载历史差异…")).toBeTruthy();
    const loaded = { ...deferred(2), deferred: false, diff: "diff --git a/src/history.ts b/src/history.ts\n@@ -1 +1 @@\n-old\n+new_revision" };
    await act(async () => { useAppStore.setState({ messages: [answer(loaded)] }); completions[1](loaded); });
    expect(screen.getByText("new_revision", { exact: true })).toBeTruthy();
    expect(screen.queryByText("正在加载历史差异…")).toBeNull();
    expect(load).toHaveBeenCalledTimes(2);
    expect(useAppStore.getState().draft).toBe("Keep my draft");
  });

  it("shows incomplete workspace history explicitly in read-only review", () => {
    const patch = "diff --git a/src/a.ts b/src/a.ts\n@@ -1 +1 @@\n-old\n+new\n";
    useAppStore.setState({ diffReview: { requestId: "history", conversationId: "conv-diff", mode: "view", status: "viewing",
      toolName: "工作区比较", truncated: true, diff: patch, files: [{ path: "src/a.ts", patch }], fileDecisions: {}, lineComments: [] } });
    render(<DiffPanel />);
    expect(screen.getByText("工作区比较")).toBeTruthy();
    expect(screen.getByRole("note").textContent).toContain("不完整历史Diff");
    expect(screen.queryByRole("button", { name: /撤销|全部接受|全部拒绝/ })).toBeNull();
  });
  it.each(["review", "history", "git"] as const)("keeps %s diff rows free of chat and question affordances in both layouts", (scope) => {
    const patch = "diff --git a/src/app.ts b/src/app.ts\n--- a/src/app.ts\n+++ b/src/app.ts\n@@ -10 +10 @@\n-old\n+new";
    useAppStore.setState({ draft: "Keep the draft", selectedMentions: [], diffReview: scope === "review" ? {
      requestId: "no-row-chat", conversationId: "conv-diff", mode: "view", status: "viewing", diff: patch,
      files: [{ path: "src/app.ts", patch }], selectedPath: "src/app.ts", fileDecisions: {}, lineComments: [],
    } : null,
      messages: scope === "history" ? [{ id: "answer", role: "assistant", turnId: "turn", timestamp: 1, content: "Done", artifacts: [],
        turnDiff: { threadId: "conv-diff", turnId: "turn", messageId: "answer", updatedAt: 1, diff: patch } }] : [],
      gitChanges: gitFixture(scope === "git" ? [{ path: "src/app.ts", patch, additions: 1, deletions: 1 }] : []),
    });
    const { container } = render(<DiffPanel />);
    if (scope === "history") {
      fireEvent.click(screen.getByRole("button", { name: /Diff 来源/ }));
      fireEvent.click(screen.getByRole("menuitemradio", { name: "上一轮", exact: true }));
    } else if (scope === "git") openGitFile("src/app.ts");
    for (const mode of ["unified", "split"]) {
      expect(screen.queryByRole("button", { name: /加入对话|引用|提问|评论 Diff/ })).toBeNull();
      expect(container.querySelector(".mc-diff-line-quote")).toBeNull();
      expect(screen.getByText("new", { exact: true })).toBeTruthy();
      fireEvent.click(screen.getByText("new", { exact: true }));
      expect(useAppStore.getState().draft).toBe("Keep the draft");
      expect(useAppStore.getState().selectedMentions).toEqual([]);
      if (mode === "unified") changeDiffLayout("split");
    }
  });

  it("keeps multiple current-turn files expanded without line chat controls", () => {
    const patch = (path: string, content: string) => `diff --git a/${path} b/${path}\n@@ -419 +419 @@\n-old\n+${content}`;
    useAppStore.setState({ draft: "已有问题", diffReview: {
      requestId: "multi-file-reading", conversationId: "conv-diff", mode: "view", status: "viewing",
      diff: patch("src/a.ts", "newA"), selectedPath: "src/a.ts", fileDecisions: {},
      files: [{ path: "src/a.ts", patch: patch("src/a.ts", "newA"), additions: 1, deletions: 1 },
        { path: "src/b.ts", patch: patch("src/b.ts", "newB"), additions: 1, deletions: 1 }],
    } });
    render(<DiffPanel />);
    const first = screen.getByRole("button", { name: "src/a.ts", exact: true });
    const second = screen.getByRole("button", { name: "src/b.ts", exact: true });
    expect(first.getAttribute("aria-expanded")).toBe("true");
    expect(second.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("newA")).toBeTruthy();
    expect(screen.getByText("newB")).toBeTruthy();
    expect(screen.getAllByText("418 行未修改")).toHaveLength(2);
    expect(screen.queryByRole("button", { name: /加入对话/ })).toBeNull();
    expect(useAppStore.getState().draft).toBe("已有问题");
    fireEvent.click(first);
    expect(first.getAttribute("aria-expanded")).toBe("false");
    expect(second.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("region", { name: "src/a.ts" })).toBeTruthy();
    expect(screen.getByRole("region", { name: "src/b.ts" })).toBeTruthy();
  });

  it("shows the authoritative multi-file turn patch and opens each file without a file picker", () => {
    const patch = (path: string, text: string) => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-before\n+${text}`;
    useAppStore.setState({ diffReview: null, messages: [{ id: "answer", turnId: "turn", role: "assistant", content: "完成", artifacts: [], timestamp: 1,
      blocks: [{ type: "tool_call", record: { id: "intermediate", name: "edit_file", status: "success", startedAt: 1,
        args: { path: "src/obsolete.ts", patch: patch("src/obsolete.ts", "intermediate") } } }],
    }], turnDiffs: { "conv-diff": { threadId: "conv-diff", turnId: "turn", messageId: "answer", updatedAt: 2,
      diff: `${patch("src/final-a.ts", "finalA")}\n${patch("src/final-b.ts", "finalB")}`,
    } } });
    const { container } = render(<DiffPanel />);
    fireEvent.click(screen.getByRole("button", { name: /Diff 来源/ }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "上一轮", exact: true }));
    expect(screen.queryByRole("combobox", { name: "轮次修改文件" })).toBeNull();
    expect(screen.queryByText("intermediate")).toBeNull();
    expect(screen.getByText("finalA")).toBeTruthy();
    expect(screen.getByText("finalB")).toBeTruthy();
    expect(container.querySelector(".mc-diff-total-counts")?.textContent).toBe("+2-2");
    expect(screen.getByRole("button", { name: "src/final-a.ts", exact: true }).getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("button", { name: "src/final-b.ts", exact: true }).getAttribute("aria-expanded")).toBe("true");
  });

  it("keeps two Git file patches open and collapses only the clicked range", () => {
    const patch = (path: string, text: string) => `diff --git a/${path} b/${path}\n@@ -1 +1 @@\n-old\n+${text}`;
    useAppStore.setState({ gitChanges: gitFixture([
      { path: "src/a.ts", patch: patch("src/a.ts", "gitA"), additions: 1, deletions: 1 },
      { path: "src/b.ts", patch: patch("src/b.ts", "gitB"), additions: 1, deletions: 1 },
    ]) });
    render(<DiffPanel />);
    const first = gitFileTrigger("src/a.ts");
    const second = gitFileTrigger("src/b.ts");
    expect(first.getAttribute("aria-expanded")).toBe("true");
    expect(second.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("gitA")).toBeTruthy();
    expect(screen.getByText("gitB")).toBeTruthy();
    fireEvent.click(first);
    expect(first.getAttribute("aria-expanded")).toBe("false");
    expect(second.getAttribute("aria-expanded")).toBe("true");
  });

  it("keeps feedback draft, true hunk offsets and saved comments when switching reading modes", () => {
    const patch = "diff --git a/src/app.ts b/src/app.ts\n@@ -100 +120 @@\n-old\n+new\n@@ -500 +520 @@\n-later old\n+later new";
    useAppStore.setState({ diffReview: {
      requestId: "hunk-feedback", conversationId: "conv-diff", diff: patch,
      files: [{ path: "src/app.ts", patch }], selectedPath: "src/app.ts", status: "pending", mode: "approval", fileDecisions: {}, lineComments: [],
    } });
    render(<DiffPanel />);
    expect(screen.getByText(/399\s*行未修改/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "评论 R520" }));
    fireEvent.change(screen.getByRole("textbox", { name: "评论 R520" }), { target: { value: "保留这里的说明" } });
    changeDiffLayout("split");
    expect((screen.getByRole("textbox", { name: "评论 R520" }) as HTMLTextAreaElement).value).toBe("保留这里的说明");
    expect(screen.getByRole("button", { name: "在编辑器中打开 src/app.ts 第 520 行" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "评论", exact: true }));
    expect(useAppStore.getState().diffReview?.lineComments).toEqual([expect.objectContaining({ filePath: "src/app.ts",
      position: { path: "src/app.ts", side: "right", line: 520 }, content: "保留这里的说明" })]);
    changeDiffLayout("unified");
    expect((screen.getByRole("textbox", { name: "评论 R520" }) as HTMLTextAreaElement).value).toBe("保留这里的说明");
    expect(screen.getByText(/399\s*行未修改/)).toBeTruthy();
  });

  it("preserves an exact text selection while changing inline and split views", () => {
    const patch = "diff --git a/src/app.ts b/src/app.ts\n@@ -100 +120 @@\n-old value\n+new value";
    useAppStore.setState({ diffReview: { requestId: "selection-mode", conversationId: "conv-diff", diff: patch, files: [{ path: "src/app.ts", patch }], selectedPath: "src/app.ts", status: "viewing", mode: "view", fileDecisions: {} } });
    const { container } = render(<DiffPanel />);
    const element = container.querySelector('[data-diff-text="1:new"]')!;
    const point = (offset: number) => {
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      let node = walker.nextNode()!;
      while (offset > node.textContent!.length) { offset -= node.textContent!.length; node = walker.nextNode()!; }
      return { node, offset };
    };
    const start = point(1), end = point(6);
    const range = document.createRange();
    range.setStart(start.node, start.offset); range.setEnd(end.node, end.offset);
    window.getSelection()!.removeAllRanges(); window.getSelection()!.addRange(range);
    fireEvent(document, new Event("selectionchange"));
    changeDiffLayout("split");
    expect(window.getSelection()!.toString()).toBe("ew va");
    changeDiffLayout("unified");
    expect(window.getSelection()!.toString()).toBe("ew va");
    window.getSelection()!.removeAllRanges();
  });

  it("opens the requested staged comparison and never concatenates the working comparison for the same path", () => {
    const before = "diff --git a/src/app.ts b/src/app.ts\n@@ -10 +10 @@\n-base\n+staged value";
    const after = "diff --git a/src/app.ts b/src/app.ts\n@@ -10 +10 @@\n-staged value\n+working value";
    const working = comparisonFixture([{ path: "src/app.ts", patch: after, additions: 1, deletions: 1 }]);
    const staged = comparisonFixture([{ path: "src/app.ts", patch: before, additions: 1, deletions: 1 }], { source: "staged" });
    supplyComparisons(working, staged);
    useAppStore.setState({ gitChanges: gitFixture(working.files) });
    render(<DiffPanel />);
    act(() => useAppStore.getState().openGitReview({ path: "src/app.ts", section: "staged", workspaceRoot: "C:\\workspace", conversationId: "conv-diff" }));
    expect(screen.getByText("base")).toBeTruthy();
    expect([...document.querySelectorAll("[data-diff-text]")].some(node => node.textContent === "working value")).toBe(false);
    chooseDiffSource("未暂存");
    openGitFile("src/app.ts");
    expect(screen.queryByText("base", { exact: true })).toBeNull();
    expect([...document.querySelectorAll("[data-diff-text]")].some(node => node.textContent === "working value")).toBe(true);
    expect(useAppStore.getState().requestGitComparison).toHaveBeenLastCalledWith(expect.objectContaining({ source: "unstaged" }));
    expect(within(screen.getByRole("region", { name: "审阅未暂存 src/app.ts" })).queryByRole("button", { name: /加入对话/ })).toBeNull();
  });

  it("retains explicit file expansion after changing comparison source without replaying an earlier file-open request", () => {
    const files = ["src/a.ts", "src/b.ts"].map(path => ({ path, patch: "@@ -1 +1 @@\n-old\n+new", additions: 1, deletions: 1 }));
    supplyComparisons(comparisonFixture(files), comparisonFixture(files, { source: "staged" }));
    useAppStore.setState({ gitChanges: gitFixture(files) });
    render(<DiffPanel />);
    act(() => useAppStore.getState().openGitReview({ path: "src/a.ts", section: "working", workspaceRoot: "C:\\workspace", conversationId: "conv-diff" }));
    expect(gitFileTrigger("src/a.ts").getAttribute("aria-expanded")).toBe("true");
    expect(gitFileTrigger("src/b.ts").getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(gitFileTrigger("src/a.ts"));
    chooseDiffSource("已暂存");
    expect(gitFileTrigger("src/a.ts", "staged").getAttribute("aria-expanded")).toBe("false");
    expect(gitFileTrigger("src/b.ts", "staged").getAttribute("aria-expanded")).toBe("false");
    chooseDiffSource("未暂存");
    expect(gitFileTrigger("src/a.ts").getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(screen.getByRole("button", { name: "跳转到文件", exact: true }));
    fireEvent.click(screen.getByRole("option", { name: "src/b.ts", exact: true }));
    expect(gitFileTrigger("src/b.ts").getAttribute("aria-expanded")).toBe("true");
    expect(gitFileTrigger("src/a.ts").getAttribute("aria-expanded")).toBe("false");
  });
  it.each(["unified", "split"])("uses real source lines across hunks and opens current code in %s view", (viewMode) => {
    const patch = [
      "diff --git a/src/app.ts b/src/app.ts", "--- a/src/app.ts", "+++ b/src/app.ts",
      "@@ -40,2 +60,2 @@", " context", "-old", "+new",
      "@@ -80 +100 @@", "-laterOld", "+laterNew",
    ].join("\n");
    const originalOpenEditorFile = useAppStore.getState().openEditorFile;
    const openEditorFile = vi.fn();
    useAppStore.setState({
      openEditorFile,
      diffReview: {
        requestId: "line-review", conversationId: "conv-diff", toolName: "本轮修改", diff: patch,
        files: [{ path: "src/app.ts", patch }], selectedPath: "src/app.ts",
        status: "viewing", mode: "view", fileDecisions: {}, lineComments: [],
      },
    });
    try {
      render(<DiffPanel />);
      if (viewMode === "split") changeDiffLayout("split");
      expect(screen.getByRole("button", { name: "在编辑器中打开 src/app.ts 第 60 行" })).toBeTruthy();
      expect(screen.getByRole("button", { name: "在编辑器中打开 src/app.ts 第 61 行" })).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "在编辑器中打开 src/app.ts 第 100 行" }));
      expect(openEditorFile).toHaveBeenCalledWith("src/app.ts", "app.ts", { line: 100, exact: true });
      expect(screen.queryByRole("textbox", { name: /评论 Diff/ })).toBeNull();
    } finally {
      useAppStore.setState({ openEditorFile: originalOpenEditorFile });
    }
  });

  it("returns only to a preview belonging to this review and conversation", () => {
    const onBrowserRequest = vi.fn();
    const unsubscribe = subscribeBrowserRequests(onBrowserRequest);
    useAppStore.setState({
      rightStackTab: "diff",
      diffReview: {
        requestId: "from-preview", conversationId: "conv-diff", toolName: "本轮修改", diff: "@@ -1 +1 @@\n-old\n+new",
        files: [], status: "viewing", mode: "view", fileDecisions: {},
        previewReturnTarget: { conversationId: "conv-diff", tab: "browser", targetId: "page", url: "http://localhost:4173/" },
      },
    });
    render(<DiffPanel />);
    fireEvent.click(screen.getByRole("button", { name: "返回预览" }));
    expect(useAppStore.getState().rightStackTab).toBe("browser");
    expect(onBrowserRequest).toHaveBeenCalledWith(expect.objectContaining({ kind: "resume", conversationId: "conv-diff", targetId: "page", url: "http://localhost:4173/" }));
    act(() => useAppStore.setState({ conversationId: "other" }));
    expect(screen.queryByRole("button", { name: "返回预览" })).toBeNull();
    unsubscribe();
  });

  it("keeps approval feedback drafts bound to their own selected file", () => {
    const first = "diff --git a/src/a.ts b/src/a.ts\n@@ -1 +1 @@\n-oldA\n+newA";
    const second = "diff --git a/src/b.ts b/src/b.ts\n@@ -1 +1 @@\n-oldB\n+newB";
    useAppStore.setState({ diffReview: {
      requestId: "feedback-files", conversationId: "conv-diff", toolName: "edit", diff: first,
      files: [{ path: "src/a.ts", patch: first }, { path: "src/b.ts", patch: second }],
      selectedPath: "src/a.ts", status: "pending", mode: "approval", fileDecisions: {}, lineComments: [],
    } });
    render(<DiffPanel />);
    fireEvent.click(screen.getByRole("button", { name: "评论 R1" }));
    fireEvent.change(screen.getByRole("textbox", { name: "评论 R1" }), { target: { value: "For file A" } });
    fireEvent.click(screen.getByRole("button", { name: "src/b.ts", exact: true }));
    expect(screen.queryByRole("textbox", { name: /评论 [LR]/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "评论 R1" }));
    fireEvent.change(screen.getByRole("textbox", { name: "评论 R1" }), { target: { value: "For file B" } });
    fireEvent.click(screen.getByRole("button", { name: "src/a.ts", exact: true }));
    expect((screen.getByRole("textbox", { name: "评论 R1" }) as HTMLTextAreaElement).value).toBe("For file A");
    fireEvent.click(screen.getByRole("button", { name: "src/b.ts", exact: true }));
    expect((screen.getByRole("textbox", { name: "评论 R1" }) as HTMLTextAreaElement).value).toBe("For file B");
    expect(useAppStore.getState().diffReview?.lineComments).toEqual([]);
  });

  it("shows a plain-folder state and permits detecting a newly initialized repository", () => {
    useAppStore.setState({
      diffReview: null, messages: [],
      gitChanges: gitFixture([], {  }, { isGitRepo: false }),
    });
    render(<DiffPanel />);

    expect(screen.getByText("创建 Git 代码仓库")).toBeTruthy();
    expect(screen.getByRole("button", { name: "创建 Git 存储库" })).toBeTruthy();
    expect(screen.queryByText("没有未提交的更改")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "刷新", exact: true }));
    expect(useAppStore.getState().requestGitComparison).toHaveBeenCalledTimes(2);
  });

  it.each(["pendingConversationSwitchId", "pendingConversationCreateId"] as const)(
    "resumes the mounted Git tab when %s settles, including a same-root owner change", pending => {
      useAppStore.setState({ diffReview: null, messages: [], [pending]: "conv-next",
        gitChanges: gitFixture([]) });
      render(<DiffPanel />);
      const request = useAppStore.getState().requestGitComparison;
      expect(request).not.toHaveBeenCalled();
      act(() => useAppStore.setState({ [pending]: null, conversationId: "conv-next" }));
      expect(request).toHaveBeenCalledTimes(1);
      act(() => useAppStore.setState({ workingDirectory: "C:/another" }));
      expect(request).toHaveBeenCalledTimes(2);
    },
  );

  it("refreshes the mounted Git tab after navigation is cancelled with the current owner unchanged", () => {
    useAppStore.setState({ diffReview: null, messages: [],
      gitChanges: gitFixture([]) });
    render(<DiffPanel />);
    const request = useAppStore.getState().requestGitComparison;
    expect(request).toHaveBeenCalledTimes(1);
    act(() => useAppStore.setState({ pendingConversationSwitchId: "conv-next" }));
    expect(request).toHaveBeenCalledTimes(1);
    act(() => useAppStore.setState({ pendingConversationSwitchId: null }));
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("keeps repository failures visible without reporting a clean worktree", () => {
    useAppStore.setState({
      diffReview: null, messages: [],
      gitChanges: gitFixture([], { error: "Repository permission denied" }),
    });
    render(<DiffPanel />);
    expect(screen.getByRole("alert").textContent).toBe("Repository permission denied");
    expect(screen.queryByText("没有可显示的更改。")).toBeNull();
  });

  it("renders historical tool diffs as read-only", () => {
    useAppStore.setState({
      diffReview: {
        requestId: "edit-view",
        toolName: "edit_file",
        diff: "diff --git a/src/app.ts b/src/app.ts\n@@ -1 +1 @@\n-old\n+new",
        files: [{
          path: "src/app.ts",
          patch: "diff --git a/src/app.ts b/src/app.ts\n@@ -1 +1 @@\n-old\n+new",
          additions: 1,
          deletions: 1,
        }],
        selectedPath: "src/app.ts",
        status: "viewing",
        mode: "view",
        fileDecisions: {},
        lineComments: [],
      },
    });

    render(React.createElement(DiffPanel));

    expect(screen.getByRole("button", { name: /Diff 来源：当前修改 1/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: "src/app.ts" }).getAttribute("aria-expanded")).toBe("true");
    expect(screen.queryByText("edit_file")).toBeNull();
    expect(screen.queryByText("edit_file审批")).toBeNull();
    expect(screen.queryByRole("button", { name: "全部接受" })).toBeNull();
    expect(screen.queryByRole("button", { name: "全部拒绝" })).toBeNull();
  });

  it("uses code syntax highlighting for context, added and deleted diff rows", () => {
    useAppStore.setState({
      diffReview: {
        requestId: "theme-diff",
        toolName: "edit_file",
        diff: [
          "diff --git a/src/app.py b/src/app.py",
          "@@ -1,2 +1,2 @@",
          " context_value = 1",
          "-from old_module import OldThing",
          "+from new_module import NewThing",
        ].join("\n"),
        files: [{
          path: "src/app.py",
          patch: [
            "diff --git a/src/app.py b/src/app.py",
            "@@ -1,2 +1,2 @@",
            " context_value = 1",
            "-from old_module import OldThing",
            "+from new_module import NewThing",
          ].join("\n"),
          additions: 1,
          deletions: 1,
        }],
        selectedPath: "src/app.py",
        status: "viewing",
        mode: "view",
        fileDecisions: {},
        lineComments: [],
      },
    });

    render(React.createElement(DiffPanel));

    expect(screen.getByTestId("syntax-context")).toBeTruthy();
    expect(screen.getByTestId("syntax-add").textContent).toBe("from new_module import NewThing");
    expect(screen.getByTestId("syntax-del").textContent).toBe("from old_module import OldThing");
  });

  it("renders the complete read-only review diff without a second expand control", () => {
    const largePatch = [
      "diff --git a/src/app.py b/src/app.py",
      "@@ -1,1300 +1,1300 @@",
      ...Array.from({ length: 1300 }, (_, index) => ` line_${index}`),
    ].join("\n");
    useAppStore.setState({
      diffReview: {
        requestId: "large-diff",
        toolName: "edit_file",
        diff: largePatch,
        files: [{
          path: "src/app.py",
          patch: largePatch,
          additions: 0,
          deletions: 0,
        }],
        selectedPath: "src/app.py",
        status: "viewing",
        mode: "view",
        fileDecisions: {},
        lineComments: [],
      },
    });

    render(React.createElement(DiffPanel));

    expect(screen.getByText("line_1299")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "显示完整 Diff" })).toBeNull();
  }, 30_000);

  it("sends git action commands from the changes panel", async () => {
    const patch = "diff --git a/src/app.ts b/src/app.ts\n@@ -1 +1 @@\n-old\n+new";
    const working = comparisonFixture([{ path: "src/app.ts", patch, additions: 1, deletions: 1 }]);
    const staged = comparisonFixture([{ path: "src/old.ts", patch, additions: 1, deletions: 1 }], { source: "staged" });
    supplyComparisons(working, staged);
    useAppStore.setState({ gitChanges: gitFixture(working.files) });
    render(<DiffPanel />);
    await waitFor(() => expect(readGitReviewOptions).toHaveBeenCalled());
    expect(screen.getByRole("button", { name: /Diff 来源：未暂存 1/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "全部取消暂存" })).toBeNull();
    expect(screen.getByRole("button", { name: "全部放弃", exact: true })).toBeTruthy();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "全部暂存" })));
    expect(sendClientCommandAwaitResult).toHaveBeenLastCalledWith(expect.objectContaining({ type: "diff.git_stage_all",
      source: "unstaged", snapshot_generation: "snapshot-unstaged-1", conversation_id: "conv-diff", workspace: "C:\\workspace" }), "diff.git_stage_all", { silent: true });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "暂存 src/app.ts" })));
    expect(sendClientCommandAwaitResult).toHaveBeenLastCalledWith(expect.objectContaining({ type: "diff.git_stage_file", path: "src/app.ts",
      source: "unstaged", snapshot_generation: "snapshot-unstaged-1" }), "diff.git_stage_file", { silent: true });
    chooseDiffSource("已暂存");
    expect(screen.queryByRole("button", { name: "全部暂存" })).toBeNull();
    expect(screen.queryByRole("button", { name: "全部放弃", exact: true })).toBeNull();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "全部取消暂存" })));
    expect(sendClientCommandAwaitResult).toHaveBeenLastCalledWith(expect.objectContaining({ type: "diff.git_unstage_all",
      source: "staged", snapshot_generation: "snapshot-staged-1" }), "diff.git_unstage_all", { silent: true });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "取消暂存 src/old.ts" })));
    expect(sendClientCommandAwaitResult).toHaveBeenLastCalledWith(expect.objectContaining({ type: "diff.git_unstage_file", path: "src/old.ts",
      source: "staged", snapshot_generation: "snapshot-staged-1" }), "diff.git_unstage_file", { silent: true });
  });

  it("shows all fifty-three ordinary Git files and complete patch content without pagination", () => {
    const largePatch = [
      "diff --git a/src/file-000.ts b/src/file-000.ts",
      "@@ -1,1000 +1,1000 @@",
      ...Array.from({ length: 1000 }, (_, index) => ` line_${index}`),
    ].join("\n");
    useAppStore.setState({
      gitChanges: gitFixture(Array.from({ length: 53 }, (_, index) => ({
          path: `src/file-${String(index).padStart(3, "0")}.ts`,
          patch: index === 0 ? largePatch : `diff --git a/src/file-${index}.ts b/src/file-${index}.ts\n@@ -1 +1 @@\n-old\n+new`,
          additions: index === 0 ? 0 : 1,
          deletions: index === 0 ? 0 : 1,
        }))),
    });

    render(React.createElement(DiffPanel));

    expect(gitFileTrigger("src/file-000.ts")).toBeTruthy();
    expect(gitFileTrigger("src/file-052.ts")).toBeTruthy();
    expect(screen.getByText("line_999")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /再显示 .* 个文件|显示完整 Diff/ })).toBeNull();
    expect(screen.queryByText(/另有 .* 行 Diff 已隐藏/)).toBeNull();
    expect(screen.queryByText("此差异较大，每次仅显示一个文件")).toBeNull();
  }, 30_000);

  it("switches the actual displayed file through Next, Previous and Jump in a 129-file Git comparison", () => {
    const path = (index: number) => `src/file-${String(index).padStart(3, "0")}.ts`;
    useAppStore.setState({ gitChanges: gitFixture(Array.from({ length: 129 }, (_, index) => ({
      path: path(index), patch: `diff --git a/${path(index)} b/${path(index)}\n@@ -1 +1 @@\n-old_${index}\n+new_${index}`,
      additions: 1, deletions: 1,
    }))) });
    render(<DiffPanel />);
    expect(screen.getByText("此差异较大，每次仅显示一个文件")).toBeTruthy();
    expect(gitFileTrigger(path(0))).toBeTruthy();
    expect(screen.queryByRole("button", { name: `审阅未暂存 ${path(1)}` })).toBeNull();
    expect(screen.getByText("new_0", { exact: true })).toBeTruthy();
    expect((screen.getByRole("button", { name: "上一个文件" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "下一个文件" }));
    expect(screen.getByText("new_1", { exact: true })).toBeTruthy();
    expect(screen.queryByText("new_0", { exact: true })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "上一个文件" }));
    expect(screen.getByText("new_0", { exact: true })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "跳转到文件", exact: true }));
    fireEvent.change(screen.getByRole("combobox", { name: "跳转到文件" }), { target: { value: "file-128" } });
    fireEvent.click(screen.getByRole("option", { name: path(128), exact: true }));
    expect(screen.queryByRole("dialog", { name: "跳转到文件" })).toBeNull();
    expect(gitFileTrigger(path(128))).toBeTruthy();
    expect(screen.getByText("new_128", { exact: true })).toBeTruthy();
    expect(screen.queryByText("new_0", { exact: true })).toBeNull();
    expect((screen.getByRole("button", { name: "下一个文件" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it.each(["unified", "split"] as const)("keeps paged Git comments, line actions and collapse state with their file in %s mode", mode => {
    const path = (index: number) => `src/page-${index}.ts`;
    useAppStore.setState({ gitChanges: gitFixture(Array.from({ length: 129 }, (_, index) => ({
      path: path(index), patch: `diff --git a/${path(index)} b/${path(index)}\n@@ -1 +1 @@\n-old_${index}\n+new_${index}`,
      additions: 1, deletions: 1,
    }))) });
    render(<DiffPanel />);
    changeDiffLayout(mode);
    fireEvent.click(screen.getByRole("button", { name: "评论 R1" }));
    fireEvent.change(screen.getByRole("textbox", { name: "评论 R1" }), { target: { value: "First file draft" } });
    fireEvent.click(screen.getByRole("button", { name: "下一个文件" }));
    expect(screen.queryByRole("textbox", { name: "评论 R1" })).toBeNull();
    expect(screen.queryByRole("button", { name: `在编辑器中打开 ${path(0)} 第 1 行` })).toBeNull();
    expect(screen.getByRole("button", { name: `在编辑器中打开 ${path(1)} 第 1 行` })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "评论 R1" }));
    fireEvent.change(screen.getByRole("textbox", { name: "评论 R1" }), { target: { value: "Second file saved comment" } });
    fireEvent.click(screen.getByRole("button", { name: "评论", exact: true }));
    expect(readDiffCommentState("conv-diff").comments.at(-1)).toMatchObject({ position: { path: path(1), line: 1, side: "right" } });
    fireEvent.click(gitFileTrigger(path(1)));
    expect(gitFileTrigger(path(1)).getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(screen.getByRole("button", { name: "上一个文件" }));
    expect(gitFileTrigger(path(0)).getAttribute("aria-expanded")).toBe("true");
    expect((screen.getByRole("textbox", { name: "评论 R1" }) as HTMLTextAreaElement).value).toBe("First file draft");
    expect(screen.queryByText("Second file saved comment")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "下一个文件" }));
    expect((screen.getByRole("textbox", { name: "评论 R1" }) as HTMLTextAreaElement).value).toBe("Second file saved comment");
  });

  it("defaults ordinary Git files open and deleted files closed while keeping explicit overrides", () => {
    useAppStore.setState({ gitChanges: gitFixture([
      { path: "src/active.ts", patch: "@@ -1 +1 @@\n-old\n+active_content", additions: 1, deletions: 1, status: "M" },
      { path: "src/deleted.ts", patch: "deleted file mode 100644\n--- a/src/deleted.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-deleted_content", additions: 0, deletions: 1, status: "D" },
    ]) });
    render(<DiffPanel />);
    expect(gitFileTrigger("src/active.ts").getAttribute("aria-expanded")).toBe("true");
    expect(gitFileTrigger("src/deleted.ts").getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByText("active_content", { exact: true })).toBeTruthy();
    expect(screen.queryByText("deleted_content", { exact: true })).toBeNull();
    fireEvent.click(gitFileTrigger("src/deleted.ts"));
    expect(screen.getByText("deleted_content", { exact: true })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "折叠全部差异" }));
    expect(gitFileTrigger("src/active.ts").getAttribute("aria-expanded")).toBe("false");
    expect(gitFileTrigger("src/deleted.ts").getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(screen.getByRole("button", { name: "展开全部差异" }));
    expect(gitFileTrigger("src/active.ts").getAttribute("aria-expanded")).toBe("true");
    expect(gitFileTrigger("src/deleted.ts").getAttribute("aria-expanded")).toBe("false");
  });

  it("labels a selected commit as Commit and displays its real subject separately", async () => {
    const sha = defaultOptions.commits[0].sha;
    supplyComparisons(comparisonFixture([{ path: "src/commit.ts", patch: "@@ -1 +1 @@\n-old\n+committed_content", additions: 1, deletions: 1 }], {
      source: "commit", commitSha: sha,
    }));
    render(<DiffPanel />);
    await waitFor(() => expect(readGitReviewOptions).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: /Diff 来源/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "已提交", exact: true }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Actual commit", exact: true }));
    expect(screen.getByRole("button", { name: "Diff 来源：提交 1", exact: true }).textContent).toBe("提交");
    expect(screen.getByLabelText("选中的提交").textContent).toBe("Actual commit");
    expect(screen.getByLabelText("选中的提交").getAttribute("title")).toBe("Actual commit body");
    expect(screen.getByText("committed_content", { exact: true })).toBeTruthy();
    expect(screen.queryByText(sha)).toBeNull();
    expect(localStorage.getItem("last-explicit-review-diff-filter")).toBe('"unstaged"');
  });

  it("responds to control-protocol diff reviews with control_response", async () => {
    useAppStore.setState({
      diffReview: {
        requestId: "ctrl-diff",
        conversationId: "conv-diff",
        protocol: "control",
        toolName: "write_file",
        diff: "diff --git a/src/app.ts b/src/app.ts\n@@ -1 +1 @@\n-old\n+new",
        files: [{
          path: "src/app.ts",
          patch: "diff --git a/src/app.ts b/src/app.ts\n@@ -1 +1 @@\n-old\n+new",
          additions: 1,
          deletions: 1,
        }],
        selectedPath: "src/app.ts",
        status: "pending",
        mode: "approval",
        fileDecisions: {},
        lineComments: [],
      },
    });

    render(React.createElement(DiffPanel));
    fireEvent.click(screen.getByRole("button", { name: "全部接受" }));

    await waitFor(() => {
      expect(sendPromptResponseCommand).toHaveBeenCalledWith({
        type: "control_response",
        request_id: "ctrl-diff",
        conversation_id: "conv-diff",
        response: {
          subtype: "success",
          response: { action: "approve" },
        },
      });
    });
  });

  it("confirms before discarding a modified file", async () => {
    vi.mocked(showConfirm).mockResolvedValue(true);
    useAppStore.setState({
      gitChanges: gitFixture([{
          path: "src/app.ts",
          patch: "diff --git a/src/app.ts b/src/app.ts\n@@ -1 +1 @@\n-old\n+new",
          additions: 1,
          deletions: 1,
        }]),
    });

    render(React.createElement(DiffPanel));
    fireEvent.click(screen.getByRole("button", { name: /Diff 来源/ }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "未暂存", exact: true }));
    vi.mocked(sendClientCommand).mockClear();

    fireEvent.click(screen.getByRole("button", { name: "放弃 src/app.ts 的更改" }));

    await waitFor(() => {
      expect(showConfirm).toHaveBeenCalledWith(expect.objectContaining({
        title: "放弃更改",
        danger: true,
      }));
      expect(sendClientCommandAwaitResult).toHaveBeenCalledWith(expect.objectContaining({ type: "diff.git_revert_file", path: "src/app.ts", confirmed: true }), "diff.git_revert_file", { silent: true });
    });
  });

  it("renders only the selected comparison payload even when both legacy arrays contain the same path", () => {
    const path = "src/same.ts";
    const patch = (value: string) => `diff --git a/${path} b/${path}\n@@ -1 +1 @@\n-old\n+${value}`;
    useAppStore.setState({ gitChanges: gitFixture([{ path, patch: patch("selected_snapshot"), additions: 13, deletions: 5 }], {}, {
      workingTree: [{ path, patch: patch("unselected_working"), additions: 90, deletions: 80 }],
      staged: [{ path, patch: patch("unselected_staged"), additions: 70, deletions: 60 }],
    }) });
    const { container } = render(<DiffPanel />);
    openGitFile(path);
    expect(screen.getByText("selected_snapshot")).toBeTruthy();
    expect(screen.queryByText("unselected_working")).toBeNull();
    expect(screen.queryByText("unselected_staged")).toBeNull();
    expect(screen.getAllByRole("button", { name: `审阅未暂存 ${path}` })).toHaveLength(1);
    expect(container.querySelector(".mc-diff-total-counts")?.textContent).toBe("+13-5");
    expect(useAppStore.getState().requestGitComparison).toHaveBeenCalledWith({ source: "unstaged" });
  });

  it("keeps a branch comparison selected when no default base exists instead of switching to another source", async () => {
    localStorage.setItem("last-explicit-review-diff-filter", JSON.stringify("branch"));
    vi.mocked(readGitReviewOptions).mockResolvedValue({ ...defaultOptions, default_base_branch: null,
      merge_base_sha: null, branches: ["feature"], comparison_status: "expected", reason: "default_branch_unavailable" });
    useAppStore.setState({ gitChanges: gitFixture([], { source: "branch", status: "expected",
      reason: "default_branch_unavailable", snapshot: undefined }) });
    render(<DiffPanel />);
    await screen.findByText("没有可用的默认基准分支");
    expect(screen.getByRole("button", { name: /Diff 来源：此分支/ })).toBeTruthy();
    expect(vi.mocked(useAppStore.getState().requestGitComparison).mock.calls.every(([selection]) => selection.source === "branch")).toBe(true);
    expect(localStorage.getItem("last-explicit-review-diff-filter")).toBe('"branch"');
    expect(screen.queryByRole("button", { name: "全部暂存" })).toBeNull();
  });

  it("forwards the captured source, snapshot and execution owner when acting on one comparison", async () => {
    const file = { path: "src/owner.ts", patch: "@@ -1 +1 @@\n-old\n+new", additions: 1, deletions: 1 };
    const snapshot = { conversationId: "conv-diff", workspaceRoot: "C:\\workspace", source: "unstaged" as const,
      generation: "owned-comparison-7", environmentId: "accepted-environment", cwdUri: "workspace://accepted/repo", hideWhitespace: false };
    useAppStore.setState({ gitChanges: gitFixture([file], { snapshot }) });
    render(<DiffPanel />);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "暂存 src/owner.ts" })));
    expect(sendClientCommandAwaitResult).toHaveBeenCalledWith({ type: "diff.git_stage_file", path: "src/owner.ts",
      source: "unstaged", snapshot_generation: "owned-comparison-7", environment_id: "accepted-environment", cwd_uri: "workspace://accepted/repo",
      conversation_id: "conv-diff", workspace: "C:\\workspace", confirmed: undefined }, "diff.git_stage_file", { silent: true });
  });

  it("does not execute an old snapshot's file action after its owner changes", () => {
    useAppStore.setState({ draft: "Keep the current draft", gitChanges: gitFixture([{ path: "src/old.ts",
      patch: "@@ -1 +1 @@\n-old\n+new", additions: 1, deletions: 1 }]) });
    render(<DiffPanel />);
    act(() => useAppStore.setState({ conversationId: "conv-other" }));
    const action = screen.queryByRole("button", { name: "暂存 src/old.ts" });
    if (action) fireEvent.click(action);
    expect(sendClientCommandAwaitResult).not.toHaveBeenCalled();
    expect(useAppStore.getState().draft).toBe("Keep the current draft");
  });

  it("does not discard a captured file when navigation begins while confirmation is pending", async () => {
    let answer!: (confirmed: boolean) => void;
    vi.mocked(showConfirm).mockReturnValue(new Promise(resolve => { answer = resolve; }));
    useAppStore.setState({ gitChanges: gitFixture([{ path: "src/app.ts", patch: "@@ -1 +1 @@\n-old\n+new", additions: 1, deletions: 1 }]) });
    render(<DiffPanel />);
    fireEvent.click(screen.getByRole("button", { name: "放弃 src/app.ts 的更改" }));
    await waitFor(() => expect(showConfirm).toHaveBeenCalledOnce());
    act(() => useAppStore.setState({ pendingConversationSwitchId: "conv-next" }));
    await act(async () => answer(true));
    expect(sendClientCommandAwaitResult).not.toHaveBeenCalled();
  });
});

describe("snapshot-backed complete-file Diff reading", () => {
  const path = "src/full.ts";
  const patch = `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -50 +50 @@\n-line_50\n+changed_50\n`;
  const oldLines = Array.from({ length: 100 }, (_, index) => `line_${index + 1}\n`);
  const newLines = oldLines.map((line, index) => index === 49 ? "changed_50\n" : line);
  const file: GitChangeFile = { path, patch, additions: 1, deletions: 1, status: "M", oldOid: "a".repeat(40), newOid: null,
    oldMode: "100644", newMode: "100644", revision: "complete-reading-file" };
  const reply = (command: Record<string, any>, results = (command.requests as { side: "old" | "new" }[]).map(request => ({ type: "success",
    path, side: request.side, source_kind: request.side === "old" ? "object" : "disk", lines: request.side === "old" ? oldLines : newLines }))) => ({
    type: "command.result" as const, command: "diff.git_file_contents", level: "info" as const, message: "",
    data: { source: command.source, snapshot_generation: command.snapshot_generation, results },
  });

  it("keeps late full-file reads attached to the requested page when the reader moves to another file", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const pending: Array<{ command: Record<string, any>; finish: (result: Awaited<ReturnType<typeof sendClientCommandAwaitResult>>) => void }> = [];
    vi.mocked(sendClientCommandAwaitResult).mockImplementation(command => new Promise(finish => pending.push({ command, finish })));
    const files = Array.from({ length: 129 }, (_, index) => ({ ...file, path: `page-${index}.ts`,
      revision: `page-${index}`, patch: `diff --git a/page-${index}.ts b/page-${index}.ts\n@@ -50 +50 @@\n-line_50\n+changed_${index}\n` }));
    useAppStore.setState({ gitChanges: gitFixture(files) });
    render(<DiffPanel />);
    await act(async () => { await vi.advanceTimersByTimeAsync(40); });
    expect(pending).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "下一个文件" }));
    await act(async () => { await vi.advanceTimersByTimeAsync(40); });
    expect(pending).toHaveLength(2);
    expect(pending[0].command.requests[0].path).toBe("page-0.ts");
    expect(pending[1].command.requests[0].path).toBe("page-1.ts");
    const complete = (request: typeof pending[number], index: number) => request.finish(reply(request.command,
      request.command.requests.map((item: { side: "old" | "new"; path: string }) => ({ type: "success", ...item,
        source_kind: item.side === "old" ? "object" : "disk",
        lines: item.side === "old" ? oldLines : oldLines.map((line, at) => at === 49 ? `changed_${index}\n` : line) }))));
    await act(async () => complete(pending[0], 0));
    expect(screen.getByText("changed_1", { exact: true })).toBeTruthy();
    expect(screen.queryByText("changed_0", { exact: true })).toBeNull();
    expect(screen.queryByRole("button", { name: "向下展开 20 行" })).toBeNull();
    await act(async () => complete(pending[1], 1));
    fireEvent.click(screen.getByRole("button", { name: "向下展开 20 行" }), { shiftKey: true });
    expect(screen.getByText("line_1", { exact: true })).toBeTruthy();
    expect(screen.queryByText("changed_0", { exact: true })).toBeNull();
  });

  it("uses the real forty-ms content command and expands real context by twenty lines or Shift-all", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.mocked(sendClientCommandAwaitResult).mockImplementation(async command => reply(command));
    useAppStore.setState({ gitChanges: gitFixture([file], { snapshot: { conversationId: "conv-diff", workspaceRoot: "C:\\workspace",
      source: "unstaged", generation: "complete-reading-snapshot", environmentId: "execution-owner", cwdUri: "file:///owned/repo", hideWhitespace: false } }) });
    render(<DiffPanel />);
    openGitFile(path);
    await act(async () => { await vi.advanceTimersByTimeAsync(39); });
    expect(sendClientCommandAwaitResult).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(sendClientCommandAwaitResult).toHaveBeenCalledOnce();
    expect(sendClientCommandAwaitResult).toHaveBeenCalledWith(expect.objectContaining({ type: "diff.git_file_contents", conversation_id: "conv-diff",
      workspace: "C:\\workspace", environment_id: "execution-owner", cwd_uri: "file:///owned/repo", source: "unstaged", snapshot_generation: "complete-reading-snapshot",
      requests: [{ path, side: "old", format: "text" }, { path, side: "new", format: "text" }], max_object_bytes: 5 * 1024 * 1024 }), "diff.git_file_contents", { silent: true });
    expect(screen.queryByText("line_1", { exact: true })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "向下展开 20 行" }));
    expect(screen.getByText("line_30", { exact: true })).toBeTruthy();
    expect(screen.getByText("line_49", { exact: true })).toBeTruthy();
    expect(screen.queryByText("line_29", { exact: true })).toBeNull();
    expect(screen.queryByText("line_51", { exact: true })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "向下展开 20 行" }), { shiftKey: true });
    expect(screen.getByText("line_1", { exact: true })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "向上展开 20 行" }), { shiftKey: true });
    expect(screen.getByText("line_100", { exact: true })).toBeTruthy();
    expect(sendClientCommandAwaitResult).toHaveBeenCalledOnce();
  });

  it("retains a real partial patch when original objects are unavailable without inventing omitted context", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.mocked(sendClientCommandAwaitResult).mockImplementation(async command => reply(command,
      (command.requests as { side: "old" | "new" }[]).map(request => ({ type: "error", path, side: request.side, error: { type: "not-found" } })) as any));
    useAppStore.setState({ gitChanges: gitFixture([file], { snapshot: { conversationId: "conv-diff", workspaceRoot: "C:\\workspace",
      source: "unstaged", generation: "unavailable-reading-snapshot", hideWhitespace: false } }) });
    render(<DiffPanel />); openGitFile(path);
    await act(async () => { await vi.advanceTimersByTimeAsync(40); });
    expect(screen.getByText("changed_50", { exact: true })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "向下展开 20 行" })).toBeNull();
    expect(screen.queryByText("line_1", { exact: true })).toBeNull();
    expect(screen.queryByText("完整文件内容加载失败")).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect(sendClientCommandAwaitResult).toHaveBeenCalledOnce();
  });

  it("does not project late old-owner full content into the replacement comparison or disturb its draft", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let finish!: (result: Awaited<ReturnType<typeof sendClientCommandAwaitResult>>) => void;
    let request!: Record<string, any>;
    vi.mocked(sendClientCommandAwaitResult).mockImplementation(command => {
      request = command;
      return new Promise(resolve => { finish = resolve; });
    });
    useAppStore.setState({ draft: "Unsent current draft", gitChanges: gitFixture([file], { snapshot: { conversationId: "conv-diff", workspaceRoot: "C:\\workspace",
      source: "unstaged", generation: "late-old-reading-snapshot", hideWhitespace: false } }) });
    render(<DiffPanel />); openGitFile(path);
    await act(async () => { await vi.advanceTimersByTimeAsync(40); });
    act(() => useAppStore.setState({ conversationId: "conv-other", workingDirectory: "C:/new-owner", gitChanges: gitFixture([
      { path, patch: "@@ -1 +1 @@\n-latest_old\n+latest_change", additions: 1, deletions: 1 },
    ], { snapshot: { conversationId: "conv-other", workspaceRoot: "C:/new-owner", source: "unstaged", generation: "new-owner-snapshot", hideWhitespace: false } }) }));
    openGitFile(path);
    await act(async () => finish(reply(request)));
    expect(screen.getByText("latest_change", { exact: true })).toBeTruthy();
    expect(screen.queryByText("changed_50", { exact: true })).toBeNull();
    expect(screen.queryByText("line_1", { exact: true })).toBeNull();
    expect(useAppStore.getState().draft).toBe("Unsent current draft");
    expect(sendClientCommandAwaitResult).toHaveBeenCalledOnce();
  });
});

describe("Source ordinary Diff annotations", () => {
  const path = "src/app.ts";
  const patch = `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -100,3 +200,3 @@\n-old value\n+new value\n unchanged\n last context`;
  const review = (workspaceRoot = "C:\\workspace") => ({ requestId: "ordinary-comments", conversationId: "conv-diff", workspaceRoot,
    diff: patch, files: [{ path, patch }], selectedPath: path, mode: "view" as const, status: "viewing" as const, fileDecisions: {}, lineComments: [] });

  it("toggles the real word-diff preference from Changes options without disturbing comment text", () => {
    useAppStore.setState({ diffReview: review() });
    const { container } = render(<DiffPanel />);
    expect(container.querySelectorAll("[data-diff-span]").length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole("button", { name: "评论 R200" }));
    fireEvent.change(screen.getByRole("textbox", { name: "评论 R200" }), { target: { value: "Keep this draft" } });
    fireEvent.click(screen.getByRole("button", { name: "“变更”选项" }));
    const toggle = screen.getByRole("menuitemcheckbox", { name: "词级差异" });
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(toggle);
    expect(screen.queryByRole("menu", { name: "“变更”选项" })).toBeNull();
    expect(container.querySelectorAll("[data-diff-span]")).toHaveLength(0);
    expect((screen.getByRole("textbox", { name: "评论 R200" }) as HTMLTextAreaElement).value).toBe("Keep this draft");
    fireEvent.click(screen.getByRole("button", { name: "“变更”选项" }));
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "词级差异" }));
    expect(container.querySelectorAll("[data-diff-span]").length).toBeGreaterThan(0);
  });

  it("uses gutter dragging for a real multi-line selection", () => {
    useAppStore.setState({ diffReview: review() }); render(<DiffPanel />);
    fireEvent.pointerDown(screen.getByRole("button", { name: "评论 R200" }), { button: 0 });
    fireEvent.pointerEnter(screen.getByRole("button", { name: "评论 R202" }).closest(".mc-diff-gutter-side")!);
    fireEvent.pointerUp(document);
    const input = screen.getByRole("textbox", { name: "评论 R200–R202" });
    fireEvent.change(input, { target: { value: "The actual selected range" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(readDiffCommentState("conv-diff").comments[0].position).toEqual({ path, side: "right", line: 202, start_line: 200 });
  });

  it.each(["review", "git", "history"])("saves real ordinary comment coordinates from the %s caller without approving a tool", entry => {
    if (entry === "review") useAppStore.setState({ diffReview: review() });
    else if (entry === "git") useAppStore.setState({ diffReview: null, messages: [], gitChanges: gitFixture([{ path, patch, additions: 1, deletions: 1 }]) });
    else useAppStore.setState({ diffReview: null, messages: [
      { id: "u", role: "user", content: "change the value", timestamp: 1 },
      { id: "a", role: "assistant", content: "done", timestamp: 2, toolCalls: [{ id: "edit", name: "apply_patch", status: "success", args: {}, diff: { patch } }] },
    ] as any });
    const { container } = render(<DiffPanel />);
    if (entry === "git") openGitFile(path);
    if (entry === "history") {
      fireEvent.click(screen.getByRole("button", { name: /Diff 来源/ }));
      fireEvent.click(screen.getByRole("menuitemradio", { name: "上一轮", exact: true }));
    }
    fireEvent.click(container.querySelector('[data-diff-text="1:new"]')!);
    expect(screen.queryByRole("textbox", { name: /评论 [LR]/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "评论 R200" }));
    fireEvent.change(screen.getByRole("textbox", { name: "评论 R200" }), { target: { value: "Use the actual new line" } });
    fireEvent.click(screen.getByRole("button", { name: "评论", exact: true }));
    expect(readDiffCommentState("conv-diff").comments).toEqual([{
      type: "comment", content: [{ content_type: "text", text: "Use the actual new line" }],
      ...(entry === "git" ? { localGitReviewDraft: true } : {}),
      position: { path, side: "right", line: 200 }, localWorkspaceRoot: "C:\\workspace",
      localDiffHunk: "@@ -100,3 +200,3 @@\r\n-old value\r\n+new value\r\n unchanged\r\n last context",
    }]);
    expect(sendPromptResponseCommand).not.toHaveBeenCalled();
    expect(useAppStore.getState().diffReview?.lineComments ?? []).toHaveLength(0);
  });

  it("keeps remote Git feedback out of the local quit warning", () => {
    const original = window.__MINICODE_RUNTIME__;
    try {
      window.__MINICODE_RUNTIME__ = { remoteHost: { id: "remote", kind: "ssh", displayName: "Remote", platform: "linux", home: "/work", generation: "1" } };
      useAppStore.setState({ gitChanges: gitFixture([{ path, patch, additions: 1, deletions: 1 }]) });
      render(<DiffPanel />);
      openGitFile(path);
      fireEvent.click(screen.getByRole("button", { name: "评论 R200" }));
      const input = screen.getByRole("textbox", { name: "评论 R200" });
      fireEvent.change(input, { target: { value: "Remote feedback" } });
      fireEvent.keyDown(input, { key: "Enter" });
      const [saved] = readDiffCommentState("conv-diff").comments;
      expect(saved.content[0].text).toBe("Remote feedback");
      expect(saved.localGitReviewDraft).toBeUndefined();
    } finally {
      window.__MINICODE_RUNTIME__ = original;
    }
  });

  it("preserves a cross-side range and permits editing and deleting the saved comment", () => {
    useAppStore.setState({ diffReview: review() }); render(<DiffPanel />);
    changeDiffLayout("split");
    fireEvent.click(screen.getByRole("button", { name: "评论 L100" }));
    fireEvent.click(screen.getByRole("button", { name: "评论 R201" }), { shiftKey: true });
    const input = screen.getByRole("textbox", { name: "评论 L100–R201" });
    fireEvent.change(input, { target: { value: "A range across both sides" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(readDiffCommentState("conv-diff").comments[0].position).toEqual({ path, side: "right", line: 201, start_side: "left", start_line: 100 });
    const saved = screen.getByRole("textbox", { name: "评论 L100–R201" });
    fireEvent.focus(saved); fireEvent.change(saved, { target: { value: "Updated range comment" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(readDiffCommentState("conv-diff").comments[0].content[0].text).toBe("Updated range comment");
    fireEvent.click(screen.getByRole("button", { name: "删除" }));
    expect(readDiffCommentState("conv-diff").comments).toEqual([]);
  });

  it("retains new and edited comment text across unified/split and file collapse", () => {
    useAppStore.setState({ diffReview: review() }); render(<DiffPanel />);
    fireEvent.click(screen.getByRole("button", { name: "评论 R200" }));
    fireEvent.change(screen.getByRole("textbox", { name: "评论 R200" }), { target: { value: "Original draft" } });
    changeDiffLayout("split");
    expect((screen.getByRole("textbox", { name: "评论 R200" }) as HTMLTextAreaElement).value).toBe("Original draft");
    fireEvent.click(screen.getByRole("button", { name: "评论", exact: true }));
    fireEvent.focus(screen.getByRole("textbox", { name: "评论 R200" }));
    fireEvent.change(screen.getByRole("textbox", { name: "评论 R200" }), { target: { value: "Unsaved edit" } });
    changeDiffLayout("unified");
    fireEvent.click(screen.getByRole("button", { name: path, exact: true }));
    fireEvent.click(screen.getByRole("button", { name: path, exact: true }));
    expect((screen.getByRole("textbox", { name: "评论 R200" }) as HTMLTextAreaElement).value).toBe("Unsaved edit");
    expect(readDiffCommentState("conv-diff").comments[0].content[0].text).toBe("Original draft");
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(readDiffCommentState("conv-diff").comments[0].content[0].text).toBe("Unsaved edit");
  });

  it("keeps same-path draft owners separate when a conversation changes workspace", () => {
    useAppStore.setState({ diffReview: review("C:/workspace/A") }); render(<DiffPanel />);
    fireEvent.click(screen.getByRole("button", { name: "评论 R200" }));
    fireEvent.change(screen.getByRole("textbox", { name: "评论 R200" }), { target: { value: "A pending draft" } });
    act(() => useAppStore.setState({ diffReview: review("C:/workspace/B") }));
    expect(screen.queryByRole("textbox", { name: "评论 R200" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "评论 R200" }));
    fireEvent.change(screen.getByRole("textbox", { name: "评论 R200" }), { target: { value: "B pending draft" } });
    act(() => useAppStore.setState({ diffReview: review("C:/workspace/A") }));
    expect((screen.getByRole("textbox", { name: "评论 R200" }) as HTMLTextAreaElement).value).toBe("A pending draft");
    act(() => useAppStore.setState({ diffReview: review("C:/workspace/B") }));
    expect((screen.getByRole("textbox", { name: "评论 R200" }) as HTMLTextAreaElement).value).toBe("B pending draft");
  });

  it("releases only the unmounted reader's transient drafts and retains saved conversation comments", () => {
    useAppStore.setState({ diffReview: review() });
    const first = render(<DiffPanel />), second = render(<DiffPanel />);
    fireEvent.click(within(first.container).getByRole("button", { name: "评论 R200" }));
    fireEvent.click(within(second.container).getByRole("button", { name: "评论 R201" }));
    expect(Object.keys(readDiffCommentState("conv-diff").drafts)).toHaveLength(2);
    first.unmount();
    expect(Object.keys(readDiffCommentState("conv-diff").drafts)).toHaveLength(1);
    expect(within(second.container).getByRole("textbox", { name: "评论 R201" })).toBeTruthy();
    fireEvent.change(within(second.container).getByRole("textbox", { name: "评论 R201" }), { target: { value: "Keep saved evidence" } });
    fireEvent.click(within(second.container).getByRole("button", { name: "评论", exact: true }));
    second.unmount();
    expect(readDiffCommentState("conv-diff").comments[0].content[0].text).toBe("Keep saved evidence");
    expect(Object.keys(readDiffCommentState("conv-diff").drafts)).toHaveLength(0);
  });

  it("makes an existing new approval draft read-only while its original request is submitted", () => {
    useAppStore.setState({ diffReview: { ...review(), mode: "approval", status: "pending" } }); render(<DiffPanel />);
    fireEvent.click(screen.getByRole("button", { name: "评论 R200" }));
    const input = screen.getByRole("textbox", { name: "评论 R200" });
    fireEvent.change(input, { target: { value: "Still pending" } });
    act(() => useAppStore.setState({ diffReview: { ...useAppStore.getState().diffReview!, status: "submitted" } }));
    expect((screen.getByRole("textbox", { name: "评论 R200" }) as HTMLTextAreaElement).readOnly).toBe(true);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(useAppStore.getState().diffReview?.lineComments).toEqual([]);
    expect(screen.queryByRole("button", { name: "评论", exact: true })).toBeNull();
  });

  it("keeps approval drafts isolated from global diff-comment-storage when another request takes the view", () => {
    useAppStore.setState({ diffReview: { ...review(), mode: "approval", status: "pending" } }); render(<DiffPanel />);
    fireEvent.click(screen.getByRole("button", { name: "评论 R200" }));
    fireEvent.change(screen.getByRole("textbox", { name: "评论 R200" }), { target: { value: "Only for the first request" } });
    expect(readDiffCommentState("conv-diff").drafts).toEqual({});
    act(() => useAppStore.setState({ diffReview: { ...review(), requestId: "replacement-request", mode: "approval", status: "pending" } }));
    expect(screen.queryByRole("textbox", { name: "评论 R200" })).toBeNull();
    expect(readDiffCommentState("conv-diff").drafts).toEqual({});
  });

  it("restores unsaved comments after switching conversations and after switching Diff sources", () => {
    clearDiffCommentScope("conv-other");
    useAppStore.setState({ diffReview: review() }); render(<DiffPanel />);
    fireEvent.click(screen.getByRole("button", { name: "评论 R200" }));
    fireEvent.change(screen.getByRole("textbox", { name: "评论 R200" }), { target: { value: "Conversation A only" } });
    act(() => useAppStore.setState({ conversationId: "conv-other", diffReview: { ...review(), requestId: "other-review", conversationId: "conv-other" } }));
    expect(screen.queryByRole("textbox", { name: "评论 R200" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "评论 R200" }));
    fireEvent.change(screen.getByRole("textbox", { name: "评论 R200" }), { target: { value: "Conversation B only" } });
    act(() => useAppStore.setState({ conversationId: "conv-diff", diffReview: review() }));
    expect((screen.getByRole("textbox", { name: "评论 R200" }) as HTMLTextAreaElement).value).toBe("Conversation A only");
    act(() => useAppStore.setState({ diffReview: null }));
    expect(screen.queryByRole("textbox", { name: "评论 R200" })).toBeNull();
    act(() => useAppStore.setState({ diffReview: review() }));
    expect((screen.getByRole("textbox", { name: "评论 R200" }) as HTMLTextAreaElement).value).toBe("Conversation A only");
    expect(Object.values(readDiffCommentState("conv-other").drafts).map(draft => draft.text)).toEqual(["Conversation B only"]);
  });

  it("reconnects a reopened Changes pane to its existing window-owned in-memory draft", () => {
    useAppStore.setState({ diffReview: review() });
    const first = render(<DiffPanel readerOwnerId="owned-window-changes" />);
    fireEvent.click(screen.getByRole("button", { name: "评论 R200" }));
    fireEvent.change(screen.getByRole("textbox", { name: "评论 R200" }), { target: { value: "Reopen this pane" } });
    first.unmount();
    const second = render(<DiffPanel readerOwnerId="owned-window-changes" />);
    expect((screen.getByRole("textbox", { name: "评论 R200" }) as HTMLTextAreaElement).value).toBe("Reopen this pane");
    second.unmount();
    clearDiffReaderDrafts("owned-window-changes");
    expect(Object.keys(readDiffCommentState("conv-diff").drafts)).toHaveLength(0);
  });

  it("sends approval feedback with the real deletion side and file line, preserving the approval owner", async () => {
    vi.mocked(sendPromptResponseCommand).mockResolvedValue({ type: "command.result", level: "info", command: "control_response", message: "" });
    useAppStore.setState({ diffReview: { ...review(), mode: "approval", status: "pending", turnId: "turn-owner" } }); render(<DiffPanel />);
    fireEvent.click(screen.getByRole("button", { name: "评论 L100" }));
    fireEvent.change(screen.getByRole("textbox", { name: "评论 L100" }), { target: { value: "Keep the removed behavior" } });
    fireEvent.click(screen.getByRole("button", { name: "评论", exact: true }));
    fireEvent.click(screen.getByRole("button", { name: /提交意见/ }));
    await waitFor(() => expect(sendPromptResponseCommand).toHaveBeenCalledOnce());
    const command = vi.mocked(sendPromptResponseCommand).mock.calls[0][0] as any;
    expect(command).toMatchObject({ type: "control_response", request_id: "ordinary-comments", conversation_id: "conv-diff", turn_id: "turn-owner" });
    expect(command.response.response).toMatchObject({ action: "reject" });
    expect(command.response.response.feedback).toContain("File: src/app.ts\nWorkspace: C:\\workspace\nSide: L\nLines: 100\n");
    expect(command.response.response.feedback).not.toContain("src/app.ts:1:");
    expect(readDiffCommentState("conv-diff").comments).toEqual([]);
  });

  it("renders per-hunk stage, unstage, and revert controls across unified and split views (including line-1 hunks)", async () => {
    const multiHunkPatch = [
      "diff --git a/src/multi.ts b/src/multi.ts",
      "@@ -1,3 +1,3 @@",
      "-line 1 old",
      "+line 1 new",
      " line 2",
      " line 3",
      "@@ -64,3 +64,3 @@",
      " line 64",
      "-line 65 old",
      "+line 65 new",
    ].join("\n");
    const working = comparisonFixture([{ path: "src/multi.ts", patch: multiHunkPatch, additions: 2, deletions: 2 }]);
    const staged = comparisonFixture([{ path: "src/multi.ts", patch: multiHunkPatch, additions: 2, deletions: 2 }], { source: "staged" });
    supplyComparisons(working, staged);
    useAppStore.setState({ gitChanges: gitFixture(working.files) });
    render(<DiffPanel />);
    await waitFor(() => expect(readGitReviewOptions).toHaveBeenCalled());

    openGitFile("src/multi.ts", "unstaged");
    const stageHunk1 = screen.getByRole("button", { name: "暂存 src/multi.ts 第 1 处修改" });
    const stageHunk2 = screen.getByRole("button", { name: "暂存 src/multi.ts 第 2 处修改" });
    expect(stageHunk1).toBeTruthy();
    expect(stageHunk2).toBeTruthy();
    await act(async () => fireEvent.click(stageHunk1));
    expect(sendClientCommandAwaitResult).toHaveBeenLastCalledWith({
      type: "diff.git_stage_hunk",
      path: "src/multi.ts",
      source: "unstaged",
      snapshot_generation: "snapshot-unstaged-1",
      environment_id: undefined,
      cwd_uri: undefined,
      confirmed: undefined,
      hunk_index: 0,
      hunk_header: "@@ -1,3 +1,3 @@",
      conversation_id: "conv-diff",
      workspace: "C:\\workspace",
    }, "diff.git_stage_hunk", { silent: true });

    vi.mocked(showConfirm).mockResolvedValueOnce(true);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "放弃 src/multi.ts 第 2 处修改" })));
    expect(showConfirm).toHaveBeenLastCalledWith(expect.objectContaining({
      title: "放弃更改",
      message: "确定放弃 src/multi.ts 的此修改块吗？此操作无法撤销。",
      danger: true,
    }));
    expect(sendClientCommandAwaitResult).toHaveBeenLastCalledWith(expect.objectContaining({
      type: "diff.git_revert_hunk",
      path: "src/multi.ts",
      hunk_index: 1,
      hunk_header: "@@ -64,3 +64,3 @@",
      confirmed: true,
    }), "diff.git_revert_hunk", { silent: true });

    // Split mode keeps per-hunk controls too
    changeDiffLayout("split");
    expect(screen.getByRole("button", { name: "暂存 src/multi.ts 第 1 处修改" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "暂存 src/multi.ts 第 2 处修改" })).toBeTruthy();

    chooseDiffSource("已暂存");
    openGitFile("src/multi.ts", "staged");
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "取消暂存 src/multi.ts 第 2 处修改" })));
    expect(sendClientCommandAwaitResult).toHaveBeenLastCalledWith(expect.objectContaining({
      type: "diff.git_unstage_hunk",
      path: "src/multi.ts",
      source: "staged",
      snapshot_generation: "snapshot-staged-1",
      hunk_index: 1,
      hunk_header: "@@ -64,3 +64,3 @@",
    }), "diff.git_unstage_hunk", { silent: true });
  });

  it("hides unavailable actions for unresolved merge conflicts and blocks inevitably-rejected bulk actions", async () => {
    const conflictPatch = "* Unmerged path conflict.txt\n";
    const normalPatch = "diff --git a/ok.ts b/ok.ts\n@@ -1 +1 @@\n-a\n+b";
    const conflictOnlyUnstaged = comparisonFixture([
      { path: "conflict.txt", status: "U", patch: conflictPatch, additions: 0, deletions: 0 },
    ]);
    const conflictOnlyStaged = comparisonFixture([
      { path: "conflict.txt", status: "U", patch: conflictPatch, additions: 0, deletions: 0 },
    ], { source: "staged" });
    supplyComparisons(conflictOnlyUnstaged, conflictOnlyStaged);
    useAppStore.setState({ gitChanges: gitFixture(conflictOnlyUnstaged.files) });
    const view = render(<DiffPanel />);
    await waitFor(() => expect(readGitReviewOptions).toHaveBeenCalled());

    expect(screen.getByText("存在合并冲突")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "暂存 conflict.txt" })).toBeNull();
    expect(screen.queryByRole("button", { name: "放弃 conflict.txt 的更改" })).toBeNull();
    expect(screen.queryByRole("button", { name: /第 1 处修改/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "全部暂存" })).toBeNull();
    expect(screen.queryByRole("button", { name: "全部放弃" })).toBeNull();
    expect(screen.getByText("此文件存在未解决的合并冲突，请先解决冲突后再暂存或取消暂存。")).toBeTruthy();

    chooseDiffSource("已暂存");
    expect(screen.getByText("存在合并冲突")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "取消暂存 conflict.txt" })).toBeNull();
    expect(screen.queryByRole("button", { name: "全部取消暂存" })).toBeNull();
    view.unmount();

    // Mixed list: ordinary file remains actionable, conflict file has no actions, and bulk buttons are disabled
    clearGitReviewSelection("conv-diff");
    localStorage.setItem("last-explicit-review-diff-filter", JSON.stringify("unstaged"));
    const mixed = comparisonFixture([
      { path: "conflict.txt", status: "U", patch: conflictPatch, additions: 0, deletions: 0 },
      { path: "ok.ts", status: "M", patch: normalPatch, additions: 1, deletions: 1 },
    ]);
    supplyComparisons(mixed);
    useAppStore.setState({ gitChanges: gitFixture(mixed.files) });
    render(<DiffPanel />);
    await waitFor(() => expect(screen.getByRole("button", { name: "暂存 ok.ts" })).toBeTruthy());
    expect((screen.getByRole("button", { name: "全部暂存" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "全部放弃" }) as HTMLButtonElement).disabled).toBe(true);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "暂存 ok.ts" })));
    expect(sendClientCommandAwaitResult).toHaveBeenLastCalledWith(expect.objectContaining({
      type: "diff.git_stage_file",
      path: "ok.ts",
    }), "diff.git_stage_file", { silent: true });
  });

  it("marks GitChangesTab layout with data-expanded when rightPanelExpanded and rightPanelOpen are active", async () => {
    const patch = "diff --git a/src/app.ts b/src/app.ts\n@@ -1 +1 @@\n-old\n+new";
    useAppStore.setState({
      rightPanelOpen: true,
      rightPanelExpanded: true,
      gitChanges: gitFixture([{ path: "src/app.ts", patch, additions: 1, deletions: 1 }]),
    });
    const view = render(<DiffPanel />);
    await waitFor(() => expect(view.container.querySelector('.mc-diff-git-layout[data-expanded="true"]')).toBeTruthy());
    expect(screen.getByRole("button", { name: "全部暂存" })).toBeTruthy();

    act(() => useAppStore.setState({ rightPanelExpanded: false }));
    expect(view.container.querySelector('.mc-diff-git-layout[data-expanded="true"]')).toBeNull();
    expect(view.container.querySelector(".mc-diff-git-layout")).toBeTruthy();
  });

  it("W10FW7-06: supports LSP context menu and 5-filter References panel with Calls filter directly inside DiffPanel", async () => {
    const pyPatch = [
      "diff --git a/src/service.py b/src/service.py",
      "@@ -1,2 +1,3 @@",
      " def compute_total(items):",
      "+    return compute_total(items)",
      "     pass",
    ].join("\n");
    useAppStore.setState({
      workingDirectory: "/workspace",
      diffReview: {
        requestId: "lsp-diff-1",
        toolName: "edit_file",
        workspaceRoot: "/workspace",
        diff: pyPatch,
        files: [{ path: "src/service.py", patch: pyPatch, additions: 1, deletions: 0 }],
        selectedPath: "src/service.py",
        status: "viewing",
        mode: "view",
        fileDecisions: {},
        lineComments: [],
      },
    });

    const apiMod = await import("../protocol/api");
    const seenBindingTokens: Array<string | null> = [];
    const fetchSpy = vi.spyOn(apiMod, "fetchWithTimeout").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes("/api/workspace/language")) {
        seenBindingTokens.push(new Headers(init?.headers).get("x-minicode-window-binding-token"));
        return new Response(JSON.stringify({
          result: [
            { uri: "file:///workspace/src/service.py", range: { start: { line: 0, character: 4 }, end: { line: 0, character: 17 } }, referenceType: "definition" },
            { uri: "file:///workspace/src/service.py", range: { start: { line: 1, character: 11 }, end: { line: 1, character: 24 } }, referenceType: "call" },
          ],
        }), { status: 200 });
      }
      return new Response("{}", { status: 200 });
    });

    try {
      const view = render(<DiffPanel />);
      const addedRow = view.container.querySelector<HTMLElement>('.mc-diff-code-row[data-diff-kind="add"] .mc-diff-code-content');
      expect(addedRow).toBeTruthy();
      fireEvent.contextMenu(addedRow!);
      fireEvent.click(await screen.findByRole("menuitem", { name: "查找所有引用" }));
      const lspPanel = await screen.findByTestId("file-viewer-lsp-panel");
      fireEvent.click(within(lspPanel).getByRole("tab", { name: "调用" }));
      expect(within(lspPanel).getByRole("status").textContent).toBe("1 条结果");
      expect(seenBindingTokens[0]).toBeTruthy();
      view.unmount();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("W10UX-10: supports batch review (Start/Add/Submit review), Dismiss confirmation, Revert skip preference, and large file Open in editor", async () => {
    const prLinks = await import("../lib/conversation-pr-links");
    const openWorkspace = await import("../workspace/open-workspace-folder");
    prLinks.resetConversationPrLinksForTests();
    const openFileSpy = vi.spyOn(openWorkspace, "openWorkspaceSourceFile").mockImplementation(() => {});
    const patch = [
      "diff --git a/src/batch.ts b/src/batch.ts",
      "@@ -1,2 +1,3 @@",
      " const a = 1;",
      "+const b = 2;",
      "+const c = 3;",
    ].join("\n");

    try {
      useAppStore.setState({
        diffReview: null,
        gitChanges: gitFixture([{ path: "src/batch.ts", patch, additions: 2, deletions: 0 }]),
      });
      render(<DiffPanel />);
      openGitFile("src/batch.ts");

      // 1. Batch review: Start your review -> Add to review -> batch summary bar -> Dismiss comment confirm
      fireEvent.click(screen.getByRole("button", { name: "评论 R2" }));
      fireEvent.change(screen.getByRole("textbox", { name: "评论 R2" }), { target: { value: "Batch note one" } });
      fireEvent.click(screen.getByRole("button", { name: "开始评审" }));
      expect(screen.getByTestId("diff-review-batch-bar").textContent).toContain("1 条待提交评论");

      fireEvent.click(screen.getByRole("button", { name: "评论 R3" }));
      fireEvent.change(screen.getByRole("textbox", { name: "评论 R3" }), { target: { value: "Batch note two" } });
      fireEvent.click(screen.getByRole("button", { name: "加入评审" }));
      expect(screen.getByTestId("diff-review-batch-bar").textContent).toContain("2 条待提交评论");

      // Dismiss comment prompts confirmation
      vi.mocked(showConfirm).mockResolvedValueOnce(true);
      fireEvent.click(screen.getAllByRole("button", { name: "隐藏评论" })[0]);
      await waitFor(() => expect(showConfirm).toHaveBeenCalledWith(expect.objectContaining({
        title: "要隐藏这条评审评论吗？",
      })));
      await waitFor(() => expect(screen.getByTestId("diff-review-batch-bar").textContent).toContain("1 条待提交评论"));

      expect(readComposerDiffCommentState("conv-diff").comments).toEqual([]);
      expect(JSON.parse(localStorage.getItem("minicode.diff_comments.conv-diff")!)).toMatchObject([{ pendingReview: true }]);
      // Submit review clears batch indicator
      fireEvent.click(screen.getByRole("button", { name: "提交评审 (1)" }));
      expect(screen.queryByTestId("diff-review-batch-bar")).toBeNull();

      expect(readComposerDiffCommentState("conv-diff").comments).toMatchObject([{ content: [{ text: "Batch note two" }] }]);
      // A recovered composer can contain the same feedback as an unsubmitted review.
      fireEvent.click(screen.getByRole("button", { name: "评论 R2" }));
      fireEvent.change(screen.getByRole("textbox", { name: "评论 R2" }), { target: { value: "Same feedback" } });
      fireEvent.click(screen.getByRole("button", { name: "开始评审" }));
      const [first, pending] = readDiffCommentState("conv-diff").comments;
      const { pendingReview, localGitReviewDraft, ...duplicate } = pending;
      expect(pendingReview && localGitReviewDraft).toBe(true);
      const existing = { ...duplicate, localDiffHunk: "existing hunk" };
      act(() => setComposerDiffComments("conv-diff", [first, existing]));
      fireEvent.click(screen.getByRole("button", { name: "提交评审 (1)" }));
      expect(readDiffCommentState("conv-diff").comments).toEqual([first, { ...existing, localGitReviewDraft: true }]);
      expect(screen.queryByTestId("diff-review-batch-bar")).toBeNull();

      // 2. Revert "Don't ask again" skips subsequent confirmation dialog
      vi.mocked(showConfirm).mockClear();
      prLinks.setSkipDiffRevertConfirm(true);
      await act(async () => fireEvent.click(screen.getByRole("button", { name: "放弃 src/batch.ts 的更改" })));
      expect(showConfirm).not.toHaveBeenCalled();
      expect(sendClientCommandAwaitResult).toHaveBeenCalledWith(
        expect.objectContaining({ type: "diff.git_revert_file", path: "src/batch.ts", confirmed: true }),
        "diff.git_revert_file",
        { silent: true },
      );

      // 3. Large single-file Diff shows "Open in editor" card
      const hugePatch = `diff --git a/src/huge.ts b/src/huge.ts\n@@ -1,1 +1,1600 @@\n${"+line\n".repeat(1600)}`;
      act(() => {
        useAppStore.setState({
          gitChanges: gitFixture([{ path: "src/huge.ts", patch: hugePatch, additions: 1600, deletions: 0 }]),
        });
      });
      const hugeCard = screen.getByTestId("diff-too-large-card");
      expect(hugeCard.textContent).toContain("此文件差异过大");
      fireEvent.click(within(hugeCard).getByRole("button", { name: "在编辑器中打开" }));
      expect(openFileSpy).toHaveBeenCalledWith("src/huge.ts", "C:\\workspace");
    } finally {
      openFileSpy.mockRestore();
      prLinks.resetConversationPrLinksForTests();
    }
  });

  it("W10FW12A-01: releases approval draft cleanly on synchronous clearDiffReview unmount without polluting global diff-comment-storage", () => {
    const patch = "diff --git a/src/approval-leak.ts b/src/approval-leak.ts\n@@ -1 +1 @@\n-old\n+new";
    useAppStore.setState({
      conversationId: "conv-diff",
      workingDirectory: "C:\\workspace",
      diffReview: {
        requestId: "approval-sync-clear",
        conversationId: "conv-diff",
        workspaceRoot: "C:\\workspace",
        toolName: "edit_file",
        diff: patch,
        files: [{ path: "src/approval-leak.ts", patch }],
        selectedPath: "src/approval-leak.ts",
        status: "pending",
        mode: "approval",
        fileDecisions: {},
        lineComments: [],
      },
    });
    render(<DiffPanel />);
    fireEvent.click(screen.getByRole("button", { name: "评论 R1" }));
    fireEvent.change(screen.getByRole("textbox", { name: "评论 R1" }), { target: { value: "Transient approval note" } });
    expect((screen.getByRole("textbox", { name: "评论 R1" }) as HTMLTextAreaElement).value).toBe("Transient approval note");
    expect(readDiffCommentState("conv-diff").drafts).toEqual({});

    // Synchronously unmount <ActiveReviewTab /> via clearDiffReview (same path as InlineAgentPrompt approval completion).
    act(() => {
      useAppStore.getState().updateDiffReviewStatus("approval-sync-clear", { status: "approved", error: undefined });
      useAppStore.getState().clearDiffReview("approval-sync-clear");
    });
    expect(screen.queryByRole("textbox", { name: "评论 R1" })).toBeNull();
    expect(readDiffCommentState("conv-diff").drafts).toEqual({});

    // Re-opening the same file in a fresh approval request (or even the same requestId) starts clean with 0 stale drafts.
    act(() => {
      useAppStore.setState({
        diffReview: {
          requestId: "approval-sync-clear",
          conversationId: "conv-diff",
          workspaceRoot: "C:\\workspace",
          toolName: "edit_file",
          diff: patch,
          files: [{ path: "src/approval-leak.ts", patch }],
          selectedPath: "src/approval-leak.ts",
          status: "pending",
          mode: "approval",
          fileDecisions: {},
          lineComments: [],
        },
      });
    });
    expect(screen.queryByRole("textbox", { name: "评论 R1" })).toBeNull();
    expect(readDiffCommentState("conv-diff").drafts).toEqual({});
  });

  it("W10APP-14: preserves previous diff snapshot with stale banner on refresh error and renders dedicated index.lock guidance", async () => {
    const validComparison = {
      source: "unstaged" as const,
      files: [{
        path: "src/app.ts",
        status: "M",
        additions: 1,
        deletions: 0,
        patch: "@@ -1,1 +1,2 @@\n const a = 1;\n+const b = 2;\n",
      }],
      diff: "@@ -1,1 +1,2 @@\n const a = 1;\n+const b = 2;\n",
      snapshot: { conversationId: "conv-lock", workspaceRoot: "C:\\workspace", source: "unstaged" as const, generation: "g1" },
      loading: false,
      error: undefined,
    };
    const requestGitComparison = vi.fn();
    useAppStore.setState({
      conversationId: "conv-lock",
      workingDirectory: "C:\\workspace",
      isConnected: true,
      diffReview: null,
      messages: [],
      requestGitComparison,
      gitChanges: {
        ...useAppStore.getState().gitChanges,
        isGitRepo: true,
        loading: false,
        files: validComparison.files,
        diff: validComparison.diff,
        comparison: validComparison,
      },
    });

    const { rerender } = render(<DiffPanel />);
    expect(await screen.findByText("app.ts")).toBeTruthy();

    // Simulate index.lock refresh failure while previous snapshot exists -> retains previous diff + shows stale banner
    act(() => {
      useAppStore.setState({
        gitChanges: {
          ...useAppStore.getState().gitChanges,
          comparison: {
            source: "unstaged",
            files: [],
            diff: "",
            loading: false,
            error: "fatal: Unable to create 'C:/workspace/.git/index.lock': File exists.",
          },
        },
      });
    });
    rerender(<DiffPanel />);
    const staleBanner = await screen.findByTestId("diff-stale-snapshot-banner");
    expect(staleBanner.textContent).toContain("index.lock");
    expect(screen.getByText("app.ts")).toBeTruthy();
    fireEvent.click(screen.getByTestId("diff-stale-retry-btn"));
    expect(requestGitComparison).toHaveBeenCalled();

    // Fresh conversation with no previous snapshot and index.lock failure -> dedicated index.lock guidance card
    act(() => {
      useAppStore.setState({
        conversationId: "conv-lock-fresh",
        gitChanges: {
          ...useAppStore.getState().gitChanges,
          comparison: {
            source: "unstaged",
            files: [],
            diff: "",
            loading: false,
            error: "fatal: Unable to create '.git/index.lock': File exists.",
          },
        },
      });
    });
    rerender(<DiffPanel />);
    expect(await screen.findByTestId("diff-index-lock-error")).toBeTruthy();
  });

  it("AUDIT261205-FE-011: preserves viewed state across standalone Changes refresh and fileTreeVersion bumps, invalidating only when diff revision/content changes", async () => {
    window.localStorage.removeItem("minicode.review-viewed-files.v1");
    const root = "C:/fe011-standalone-repo";
    let phase = 1;
    vi.mocked(readFileWorkspaceBranches).mockReset().mockResolvedValue(defaultOptions);
    vi.mocked(readFileWorkspaceChanges).mockReset().mockImplementation(async (_owner, selection) => {
      const files: GitChangeFile[] = [
        {
          path: "src/a.ts",
          status: "M",
          additions: 1,
          deletions: 1,
          revision: phase >= 3 ? "rev-a-2" : "rev-a-1",
          patch: phase >= 3
            ? "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+updated-a\n"
            : "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+initial-a\n",
        },
        {
          path: "src/b.ts",
          status: "M",
          additions: 1,
          deletions: 1,
          revision: "rev-b-1",
          patch: "diff --git a/src/b.ts b/src/b.ts\n--- a/src/b.ts\n+++ b/src/b.ts\n@@ -1 +1 @@\n-old\n+initial-b\n",
        },
      ];
      return {
        ...selection,
        loading: false,
        isGitRepo: true,
        status: "success",
        files,
        diff: files.map((file) => file.patch ?? "").join("\n"),
      };
    });

    useAppStore.setState((state) => ({
      conversationId: null,
      activeConversationDraftId: "fe011-draft",
      workingDirectory: root,
      gitReviewRequest: null,
      fileTreeVersion: 1,
      isConnected: true,
      conversationDrafts: {
        ...state.conversationDrafts,
        "fe011-draft": {
          id: "fe011-draft",
          workspaceRoot: root,
          bindWorkspace: true,
          appMode: "code",
          permissionMode: "confirm",
          permissionEdited: false,
          modelSelection: { mode: "default" },
          selectionLoading: false,
          selectionError: null,
          preferencesLoading: false,
        },
      },
    }));

    render(<DiffPanel />);
    await screen.findByText("initial-a");
    fireEvent.click(screen.getByRole("button", { name: "Diff 来源" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "此分支" }));
    await screen.findByRole("button", { name: "审阅此分支 src/a.ts" });

    // Mark both a.ts and b.ts viewed.
    fireEvent.click(screen.getByRole("checkbox", { name: "标记 src/a.ts 为已查看" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "标记 src/b.ts 为已查看" }));
    expect(screen.getByText("已查看 2/2")).toBeTruthy();

    const scopesBefore = JSON.parse(window.localStorage.getItem("minicode.review-viewed-files.v1") ?? "[]");
    expect(scopesBefore).toHaveLength(1);

    // Phase 2: Manual refresh + unrelated fileTreeVersion bump with identical diff -> viewed state retained, no extra scope slot created.
    phase = 2;
    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    await waitFor(() => expect(readFileWorkspaceChanges).toHaveBeenCalledTimes(3));
    expect(screen.getByText("已查看 2/2")).toBeTruthy();
    expect((screen.getByRole("checkbox", { name: "取消已查看 src/a.ts" }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByRole("checkbox", { name: "取消已查看 src/b.ts" }) as HTMLInputElement).checked).toBe(true);

    act(() => {
      useAppStore.setState({ fileTreeVersion: 2 });
    });
    await waitFor(() => expect(readFileWorkspaceChanges).toHaveBeenCalledTimes(4));
    expect(screen.getByText("已查看 2/2")).toBeTruthy();
    const scopesAfterRefresh = JSON.parse(window.localStorage.getItem("minicode.review-viewed-files.v1") ?? "[]");
    expect(scopesAfterRefresh).toHaveLength(1);

    // Phase 3: Refresh where src/a.ts diff actually changes -> src/a.ts invalidates, unchanged src/b.ts stays viewed.
    phase = 3;
    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    await waitFor(() => expect(readFileWorkspaceChanges).toHaveBeenCalledTimes(5));
    expect(screen.getByText("已查看 1/2")).toBeTruthy();
    expect((screen.getByRole("checkbox", { name: "标记 src/a.ts 为已查看" }) as HTMLInputElement).checked).toBe(false);
    expect((screen.getByRole("checkbox", { name: "取消已查看 src/b.ts" }) as HTMLInputElement).checked).toBe(true);
  });

  it("AUDIT261205-FE-012: keeps side=left on old diff column (never staged), isolates PR comparison identity, matches renamed left paths, waits for async mount, and highlights/scrolls exact Diff DOM rows", async () => {
    const scrollIntoViewSpy = vi.fn();
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: scrollIntoViewSpy });

    const localPatchA = "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -41,3 +51,3 @@\n context41\n-old line 42\n+new line 52\n context43\n";
    const localPatchB = "diff --git a/src/b.ts b/src/b.ts\n--- a/src/b.ts\n+++ b/src/b.ts\n@@ -41,3 +51,3 @@\n other41\n-other old 42\n+other new 52\n other43\n";
    const requestGitComparison = vi.fn();
    useAppStore.setState({
      conversationId: "conv-fe012",
      workingDirectory: "C:\\workspace",
      isConnected: true,
      diffReview: null,
      messages: [],
      requestGitComparison,
      gitChanges: {
        ...useAppStore.getState().gitChanges,
        isGitRepo: true,
        loading: false,
        comparison: comparisonFixture([
          { path: "src/a.ts", status: "M", additions: 1, deletions: 1, patch: localPatchA },
          { path: "src/b.ts", status: "M", additions: 1, deletions: 1, patch: localPatchB },
        ], { source: "unstaged", snapshot: { conversationId: "conv-fe012", workspaceRoot: "C:\\workspace", source: "unstaged", generation: "g-fe012", hideWhitespace: false } }),
      },
    });

    const { container } = render(<DiffPanel />);
    await screen.findByText("context41");

    // 1. Local review deep link with side="left" stays on unstaged (NOT staged) and highlights exact left line 42 inside src/a.ts only.
    act(() => {
      publishReviewDeepLink({ path: "src/a.ts", line: 42, side: "left" });
    });

    await waitFor(() => {
      const highlighted = container.querySelectorAll<HTMLElement>('[data-diff-deep-link-highlight="true"]');
      expect(highlighted).toHaveLength(1);
      expect(highlighted[0].dataset.diffOldLine).toBe("42");
      expect(highlighted[0].dataset.diffSelected).toBe("true");
      expect(highlighted[0].closest("section.mc-diff-file-section")?.getAttribute("data-path")).toBe("src/a.ts");
      expect(scrollIntoViewSpy).toHaveBeenCalledWith({ behavior: "auto", block: "center" });
    });
    expect(screen.getByRole("button", { name: /Diff 来源：未暂存/ })).toBeTruthy();

    // 2. Context line targeting on side="left" matches oldLine=41 (not newLine=51) in Unified mode, and side="right" matches newLine=52 in Split mode.
    act(() => {
      publishReviewDeepLink({ path: "src/a.ts", line: 41, side: "left" });
    });
    await waitFor(() => {
      const highlighted = container.querySelectorAll<HTMLElement>('[data-diff-deep-link-highlight="true"]');
      expect(highlighted).toHaveLength(1);
      expect(highlighted[0].dataset.diffOldLine).toBe("41");
      expect(highlighted[0].dataset.diffNewLine).toBe("51");
    });

    changeDiffLayout("split");
    act(() => {
      publishReviewDeepLink({ path: "src/a.ts", line: 52, side: "right" });
    });
    await waitFor(() => {
      const highlighted = container.querySelectorAll<HTMLElement>('[data-diff-deep-link-highlight="true"]');
      expect(highlighted).toHaveLength(1);
      expect(highlighted[0].dataset.diffNewLine).toBe("52");
      expect(highlighted[0].dataset.diffLineSide).toBe("right");
    });
    changeDiffLayout("unified");

    // 3. PR review deep link with comparisonId + renamed file left-side waits for async PR diff mount instead of highlighting unrelated local src/a.ts.
    const prComparisonId = 'pr-review:["local","","github:github.com:org/repo:99","base-1","head-2"]';
    const prPatch = "diff --git a/src/a.ts b/src/renamed-a.ts\nrename from src/a.ts\nrename to src/renamed-a.ts\n@@ -10,2 +20,2 @@\n-pr deleted line 10\n+pr added line 20\n pr context\n";

    act(() => {
      publishReviewDeepLink({
        pullRequest: "https://github.com/org/repo/pull/99",
        path: "src/renamed-a.ts",
        targetPath: "src/a.ts",
        line: 10,
        side: "left",
        comparisonId: prComparisonId,
      } as Parameters<typeof publishReviewDeepLink>[0]);
    });

    // Before PR diff mounts, local src/a.ts must NOT be highlighted for this PR comparisonId.
    await new Promise((resolve) => setTimeout(resolve, 75));
    expect(container.querySelectorAll('[data-diff-deep-link-highlight="true"]')).toHaveLength(0);

    // Once PR diff mounts asynchronously, retry loop locates the renamed file via oldPath="src/a.ts" and highlights old line 10.
    act(() => {
      useAppStore.getState().setDiffReviewState({
        requestId: prComparisonId,
        conversationId: "conv-fe012",
        workspaceRoot: "C:\\workspace",
        toolName: "PR #99 · org/repo",
        diff: prPatch,
        files: [{ path: "src/renamed-a.ts", patch: prPatch, additions: 1, deletions: 1 }],
        selectedPath: "src/renamed-a.ts",
        status: "viewing",
        mode: "view",
        fileDecisions: {},
      });
    });

    await waitFor(() => {
      const highlighted = container.querySelectorAll<HTMLElement>('[data-diff-deep-link-highlight="true"]');
      expect(highlighted).toHaveLength(1);
      const section = highlighted[0].closest<HTMLElement>("section.mc-diff-file-section");
      expect(section?.dataset.reviewComparisonId).toBe(prComparisonId);
      expect(section?.dataset.path).toBe("src/renamed-a.ts");
      expect(section?.dataset.oldPath).toBe("src/a.ts");
      expect(highlighted[0].dataset.diffOldLine).toBe("10");
    });
  });

  it("AUDIT261205-FE-013: allows browsing and opening unchanged nested files via All files tree inside Changes", async () => {
    const listSpy = vi.spyOn(workspaceProtocol, "listWorkspaceTree").mockImplementation(async (_root, dirPath) => {
      if (dirPath === ".") {
        return {
          name: "workspace",
          path: ".",
          is_dir: true,
          children: [
            { name: "src", path: "src", is_dir: true, has_children: true, children: [] },
            { name: "README.md", path: "README.md", is_dir: false },
          ],
        };
      }
      if (dirPath === "src") {
        return {
          name: "src",
          path: "src",
          is_dir: true,
          children: [
            { name: "lib", path: "src/lib", is_dir: true, has_children: true, children: [] },
          ],
        };
      }
      if (dirPath === "src/lib") {
        return {
          name: "lib",
          path: "src/lib",
          is_dir: true,
          children: [
            { name: "helper.ts", path: "src/lib/helper.ts", is_dir: false },
          ],
        };
      }
      return { name: dirPath, path: dirPath, is_dir: true, children: [] };
    });

    const openEditorFile = vi.fn();
    useAppStore.setState({
      conversationId: "conv-fe013",
      workingDirectory: "C:\\workspace",
      isConnected: true,
      diffReview: null,
      messages: [],
      openEditorFile,
      gitChanges: {
        ...useAppStore.getState().gitChanges,
        isGitRepo: true,
        loading: false,
        comparison: comparisonFixture([
          { path: "README.md", status: "M", additions: 1, deletions: 0, patch: "@@ -1 +1,2 @@\n title\n+line\n" },
        ], { source: "unstaged", snapshot: { conversationId: "conv-fe013", workspaceRoot: "C:\\workspace", source: "unstaged", generation: "g-fe013", hideWhitespace: false } }),
      },
    });
    setDiffViewPreference("filesVisible", true);

    try {
      render(<DiffPanel />);
      fireEvent.click(await screen.findByRole("tab", { name: "全部文件" }));
      fireEvent.click(await screen.findByRole("treeitem", { name: "src" }));
      fireEvent.click(await screen.findByRole("treeitem", { name: "lib" }));
      fireEvent.click(await screen.findByRole("treeitem", { name: "src/lib/helper.ts" }));
      expect(listSpy).toHaveBeenCalledWith("C:\\workspace", "src", undefined, expect.any(AbortSignal));
      expect(listSpy).toHaveBeenCalledWith("C:\\workspace", "src/lib", undefined, expect.any(AbortSignal));
      expect(openEditorFile).toHaveBeenCalledWith("src/lib/helper.ts", "helper.ts", expect.objectContaining({ exact: true }));
    } finally {
      listSpy.mockRestore();
      setDiffViewPreference("filesVisible", false);
    }
  });

  it("AUDIT261205-FE-008/009/010: DiffPanel routes TS to real LSP, blocks stale async navigation on close/replace/file-switch, and loads cross-file reference previews", async () => {
    const apiMod = await import("../protocol/api");
    const openWorkspace = await import("../workspace/open-workspace-folder");
    const openSourceSpy = vi.spyOn(openWorkspace, "openWorkspaceSourceFile").mockImplementation(() => {});

    const tsPatch = [
      "diff --git a/src/app.ts b/src/app.ts",
      "@@ -1,2 +1,3 @@",
      ' import { User, formatName as fmt } from "./lib";',
      '+const user: User = { id: "1" };',
      "+const out = fmt(user.id);",
    ].join("\n");
    const pyPatch = [
      "diff --git a/src/service.py b/src/service.py",
      "@@ -1,1 +1,2 @@",
      " from other import compute_total",
      "+result = compute_total(items)",
    ].join("\n");

    type DeferredLsp = {
      method: string;
      language: string;
      signal?: AbortSignal;
      resolve: (res: Response) => void;
    };
    const pendingLsp: DeferredLsp[] = [];
    const fetchSpy = vi.spyOn(apiMod, "fetchWithTimeout").mockImplementation((input, init) => {
      const url = String(input);
      if (url.includes("/api/workspace/preview") || url.includes("/api/workspace/browser-preview")) {
        if (url.includes("other.py")) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                path: "src/other.py",
                file_name: "other.py",
                kind: "text",
                media_type: "text/plain",
                truncated: false,
                content: "def compute_total(items):\n    return sum(items)\ncompute_total = wrap(compute_total)\nvalue = compute_total(items)\n",
              }),
              { status: 200 },
            ),
          );
        }
        if (url.includes("broken.py")) {
          return Promise.resolve(new Response("Forbidden", { status: 403 }));
        }
        if (url.includes("app.ts")) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                path: "src/app.ts",
                file_name: "app.ts",
                kind: "text",
                media_type: "text/plain",
                truncated: false,
                content: 'import { User, formatName as fmt } from "./lib";\nconst user: User = { id: "1" };\nconst out = fmt(user.id);\n',
              }),
              { status: 200 },
            ),
          );
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({
              path: "src/service.py",
              file_name: "service.py",
              kind: "text",
              media_type: "text/plain",
              truncated: false,
              content: "from other import compute_total\nresult = compute_total(items)\n",
            }),
            { status: 200 },
          ),
        );
      }
      if (url.includes("/api/workspace/language")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          method?: string;
          documents?: Array<{ language?: string }>;
        };
        return new Promise<Response>((resolve) => {
          pendingLsp.push({
            method: String(body.method ?? ""),
            language: String(body.documents?.[0]?.language ?? ""),
            signal: init?.signal ?? undefined,
            resolve,
          });
        });
      }
      return Promise.resolve(new Response("{}", { status: 200 }));
    });

    try {
      useAppStore.setState({
        workingDirectory: "/workspace",
        diffReview: {
          requestId: "diff-fe-008-009-010",
          toolName: "edit_file",
          workspaceRoot: "/workspace",
          diff: tsPatch,
          files: [{ path: "src/app.ts", patch: tsPatch, additions: 2, deletions: 0 }],
          selectedPath: "src/app.ts",
          status: "viewing",
          mode: "view",
          fileDecisions: {},
          lineComments: [],
        },
      });
      const view = render(<DiffPanel />);
      const addedRows = view.container.querySelectorAll<HTMLElement>('.mc-diff-code-row[data-diff-kind="add"] .mc-diff-code-content');
      expect(addedRows.length).toBeGreaterThanOrEqual(2);

      // 1. FE-008 + FE-009: TS diff line hits real backend `/api/workspace/language`, then closing aborts & blocks stale jump
      fireEvent.contextMenu(addedRows[0]);
      fireEvent.click(await screen.findByRole("menuitem", { name: "转到类型定义" }));
      await waitFor(() => expect(pendingLsp).toHaveLength(1));
      expect(pendingLsp[0].language).toBe("typescript");
      expect(pendingLsp[0].method).toBe("typeDefinition");

      const loadingPanel = await screen.findByTestId("file-viewer-lsp-panel");
      fireEvent.click(within(loadingPanel).getByRole("button", { name: "关闭代码导航" }));
      expect(screen.queryByTestId("file-viewer-lsp-panel")).toBeNull();
      expect(pendingLsp[0].signal?.aborted).toBe(true);

      await act(async () => {
        pendingLsp[0].resolve(
          new Response(
            JSON.stringify({
              status: "success",
              result: [{ uri: "file:///workspace/src/lib.ts", range: { start: { line: 0, character: 17 }, end: { line: 0, character: 21 } } }],
            }),
            { status: 200 },
          ),
        );
        await Promise.resolve();
      });
      expect(screen.queryByTestId("file-viewer-lsp-panel")).toBeNull();
      expect(openSourceSpy).not.toHaveBeenCalled();

      // 2. FE-009: Slow query A -> replaced by query B -> B completes first -> late A single definition must NOT override or jump
      fireEvent.contextMenu(addedRows[0]);
      fireEvent.click(await screen.findByRole("menuitem", { name: "转到定义" }));
      await waitFor(() => expect(pendingLsp).toHaveLength(2));
      const slowA = pendingLsp[1];

      fireEvent.contextMenu(addedRows[1]);
      fireEvent.click(await screen.findByRole("menuitem", { name: "查找所有引用" }));
      await waitFor(() => expect(pendingLsp).toHaveLength(3));
      const fastB = pendingLsp[2];
      expect(slowA.signal?.aborted).toBe(true);

      await act(async () => {
        fastB.resolve(
          new Response(
            JSON.stringify({
              status: "success",
              capabilities: { referenceTypeOrder: ["call"] },
              result: [
                {
                  uri: "file:///workspace/src/lib.ts",
                  range: { start: { line: 0, character: 16 }, end: { line: 0, character: 26 } },
                  referenceType: "definition",
                },
                {
                  uri: "file:///workspace/src/app.ts",
                  range: { start: { line: 2, character: 12 }, end: { line: 2, character: 15 } },
                  referenceType: "call",
                },
              ],
            }),
            { status: 200 },
          ),
        );
      });
      const panelAfterB = await screen.findByTestId("file-viewer-lsp-panel");
      fireEvent.click(within(panelAfterB).getByRole("tab", { name: "调用" }));
      expect(within(panelAfterB).getByRole("status").textContent).toBe("1 条结果");

      await act(async () => {
        slowA.resolve(
          new Response(
            JSON.stringify({
              status: "success",
              capabilities: { referenceTypeOrder: ["definition"] },
              result: [{ uri: "file:///workspace/src/stale.ts", range: { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } } }],
            }),
            { status: 200 },
          ),
        );
        await Promise.resolve();
      });
      expect(within(panelAfterB).getAllByRole("tab").map((tab) => tab.textContent)).toEqual(["全部", "调用", "定义"]);
      expect(openSourceSpy).not.toHaveBeenCalled();
      expect(within(screen.getByTestId("file-viewer-lsp-panel")).getByRole("tab", { name: "调用", selected: true })).toBeTruthy();

      // 3. FE-009 file switch + FE-010 cross-file preview hydration in DiffPanel
      act(() => {
        useAppStore.setState({
          diffReview: {
            requestId: "diff-fe-010-py",
            toolName: "edit_file",
            workspaceRoot: "/workspace",
            diff: pyPatch,
            files: [{ path: "src/service.py", patch: pyPatch, additions: 1, deletions: 0 }],
            selectedPath: "src/service.py",
            status: "viewing",
            mode: "view",
            fileDecisions: {},
            lineComments: [],
          },
        });
      });
      await waitFor(() => expect(screen.queryByTestId("file-viewer-lsp-panel")).toBeNull());

      const pyRow = view.container.querySelector<HTMLElement>('.mc-diff-code-row[data-diff-kind="add"] .mc-diff-code-content');
      expect(pyRow).toBeTruthy();
      fireEvent.contextMenu(pyRow!);
      fireEvent.click(await screen.findByRole("menuitem", { name: "查找所有引用" }));
      await waitFor(() => expect(pendingLsp).toHaveLength(4));

      await act(async () => {
        pendingLsp[3].resolve(
          new Response(
            JSON.stringify({
              status: "success",
              result: [
                { uri: "file:///workspace/src/other.py", range: { start: { line: 0, character: 4 }, end: { line: 0, character: 17 } } },
                { uri: "file:///workspace/src/other.py", range: { start: { line: 2, character: 0 }, end: { line: 2, character: 13 } } },
                { uri: "file:///workspace/src/other.py", range: { start: { line: 3, character: 8 }, end: { line: 3, character: 21 } } },
                { uri: "file:///workspace/src/broken.py", range: { start: { line: 0, character: 0 }, end: { line: 0, character: 13 } } },
              ],
            }),
            { status: 200 },
          ),
        );
      });

      const pyPanel = await screen.findByTestId("file-viewer-lsp-panel");
      await waitFor(() => expect(pyPanel.textContent).toContain("def compute_total(items):"));
      // FE-035: Python LSP omits referenceType -> no regex-fabricated filter tabs!
      expect(within(pyPanel).queryAllByRole("tab")).toHaveLength(0);
      expect(pyPanel.textContent).toContain("value = compute_total(items)");
      expect(pyPanel.textContent).toContain("预览不可用");
      expect(pyPanel.querySelectorAll("mark.mc-file-viewer-lsp-match")).toHaveLength(3);
      view.unmount();
    } finally {
      fetchSpy.mockRestore();
      openSourceSpy.mockRestore();
    }
  });

  it("aligns .mc-diff-file-section-heading min-height to 40px (--codex-diff-header-height)", () => {
    const { readFileSync } = require("node:fs") as typeof import("node:fs");
    const { resolve } = require("node:path") as typeof import("node:path");
    const diffCss = readFileSync(resolve(__dirname, "./DiffPanel.css"), "utf8");
    const styleEl = document.createElement("style");
    styleEl.textContent = diffCss;
    document.head.appendChild(styleEl);
    const heading = document.createElement("div");
    heading.className = "mc-diff-file-section-heading";
    document.body.appendChild(heading);
    try {
      expect(getComputedStyle(heading).minHeight).toBe("40px");
    } finally {
      heading.remove();
      styleEl.remove();
    }
  });

  it("aligns .mc-diff-git-actions layout, shadow, and hairline ring to upstream 414607.fecd302754.js (justify-center px-2 py-1 shadow-lg ring-[0.5px] ring-border)", () => {
    const { readFileSync } = require("node:fs") as typeof import("node:fs");
    const { resolve } = require("node:path") as typeof import("node:path");
    const tokensCss = readFileSync(resolve(__dirname, "../styles/tokens.css"), "utf8");
    const diffCss = readFileSync(resolve(__dirname, "./DiffPanel.css"), "utf8");
    const styleEl = document.createElement("style");
    styleEl.textContent = `${tokensCss}\n${diffCss}`;
    document.head.appendChild(styleEl);
    const actions = document.createElement("div");
    actions.className = "mc-diff-git-actions";
    document.body.appendChild(actions);
    const rootStyle = document.documentElement.style;
    const prevTheme = document.documentElement.getAttribute("data-theme");
    const prevBorder = rootStyle.getPropertyValue("--codex-border-default");
    const prevShadow = rootStyle.getPropertyValue("--codex-shadow-lg");
    rootStyle.removeProperty("--codex-border-default");
    rootStyle.removeProperty("--codex-shadow-lg");
    try {
      const check = (expectedBorder: string) => {
        const computed = getComputedStyle(actions);
        expect(computed.justifyContent).toBe("center");
        expect(computed.padding).toBe("4px 8px");
        expect(computed.boxShadow.replace(/\s*,\s*/g, ", ")).toBe(
          "0 0 0 0.5px var(--codex-border-default), var(--codex-shadow-lg)",
        );
        expect(computed.getPropertyValue("--codex-shadow-lg").trim()).toBe("0px 4px 8px -2px #0000001a");
        expect(computed.getPropertyValue("--codex-border-default").trim().replace(/\s*,\s*/g, ", ")).toBe(
          expectedBorder,
        );
      };

      document.documentElement.removeAttribute("data-theme");
      check("rgba(255, 255, 255, 0.084)");

      document.documentElement.setAttribute("data-theme", "dark");
      check("rgba(255, 255, 255, 0.084)");

      document.documentElement.setAttribute("data-theme", "light");
      check("rgba(26, 28, 31, 0.078)");
    } finally {
      if (prevBorder) rootStyle.setProperty("--codex-border-default", prevBorder);
      else rootStyle.removeProperty("--codex-border-default");
      if (prevShadow) rootStyle.setProperty("--codex-shadow-lg", prevShadow);
      else rootStyle.removeProperty("--codex-shadow-lg");
      if (prevTheme === null) document.documentElement.removeAttribute("data-theme");
      else document.documentElement.setAttribute("data-theme", prevTheme);
      actions.remove();
      styleEl.remove();
    }
  });

});
