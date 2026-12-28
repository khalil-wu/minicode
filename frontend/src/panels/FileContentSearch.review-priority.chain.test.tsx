/* @vitest-environment jsdom */
import { act, cleanup, render, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  Object.defineProperty(window, "matchMedia", { configurable: true, value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) });
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
  return { search: vi.fn() };
});
vi.mock("../protocol/ws-outbox", () => ({ sendClientCommand: vi.fn() }));
vi.mock("../protocol/file-content-search", async load => ({ ...await load<typeof import("../protocol/file-content-search")>(),
  searchFileContent: mocks.search }));
import { useAppStore, waitEditorDraftRecovery } from "../stores";
import type { WorkspaceFileOwner } from "../stores/types";
import type { GitDiffWorkingTreeEvent } from "../protocol/events";
import type { FileContentSearchRequest } from "../protocol/file-content-search";
import { clearGitReviewSelection } from "../chat/diff/git-review-selection";
import { useConversationReviewProjection } from "../chat/diff/review-file-projection";
import { handleDiffEvent } from "../chat/diff-events";
import { emptyConversationWorkbenchState } from "../stores/ui-slice";
import { FileContentSearch } from "./FileContentSearch";
import { useFileContentSearchHistory } from "./file-content-search-state";

const owner: WorkspaceFileOwner = { scopeId: "conversation:priority-thread", conversationId: "priority-thread",
  executionCwd: "/workspace", browserRoot: "/workspace" };
const patch = (path: string) => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-old\n+new\n`;
const changedFile = (path: string) => ({ path, patch: patch(path), additions: 1, deletions: 1 });
const lastRequest = () => mocks.search.mock.calls.at(-1)?.[1] as FileContentSearchRequest | undefined;

beforeEach(async () => {
  localStorage.clear(); clearGitReviewSelection("priority-thread"); clearGitReviewSelection("priority-other");
  useFileContentSearchHistory.setState({ groups: [] });
  mocks.search.mockReset().mockImplementation(async function* () { yield { type: "done", limited: false }; });
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  useAppStore.setState({ conversationId: "priority-thread", workingDirectory: owner.executionCwd,
    conversations: [{ id: "priority-thread", title: "Priority", updatedAt: "", executionCwd: owner.executionCwd }],
    activeConversationDraftId: null, pendingConversationSwitchId: null, pendingConversationCreateId: null,
    recentWorkspaces: [], messages: [
      { id: "user", role: "user", content: "Actual turn", timestamp: 1, artifacts: [] },
      { id: "answer", role: "assistant", turnId: "last-turn", content: "Done", timestamp: 2, artifacts: [] },
    ], turnDiffs: { "priority-thread": { threadId: "priority-thread", turnId: "last-turn", messageId: "answer",
      diff: patch("history/final.ts"), updatedAt: 3 } },
    diffReview: null, gitReviewRequest: null,
    gitChanges: { workingTree: [changedFile("working-only/a.ts")], staged: [changedFile("staged-only/a.ts")], untracked: [], loading: false,
      comparison: { source: "branch", files: [changedFile("branch-only/a.ts")], loading: false,
        snapshot: { conversationId: "priority-thread", workspaceRoot: owner.executionCwd, source: "branch", generation: "branch-version", hideWhitespace: false } } },
    workspaceFileTabs: [{ id: "unrelated", owner, path: "open-only/a.ts", title: "A", open: true, pinned: false, pane: "left" }],
    editorTabs: [{ id: "dirty", path: "dirty-only/a.ts", content: "unsaved needle", original: "saved", loading: false }],
    draft: "authored draft", attachments: [{ id: "keep", name: "keep.txt", type: "text/plain", size: 1, status: "ready" }],
    conversationWorkbenchStates: { hidden: { ...emptyConversationWorkbenchState(), draft: "hidden draft" } },
    workspaceComposerDrafts: {}, fileBrowserRoots: {}, appMode: "chat", panelSlots: [{ id: "chat", kind: "chat", focused: true }] });
  await waitEditorDraftRecovery();
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("search priorities from the actual selected review", () => {
  it("shares review findings, final-turn history and branch selection while retaining authored work", async () => {
    useAppStore.setState(state => ({ messages: state.messages.map(message => message.id === "answer"
      ? { ...message, content: '::code-comment{title="Finding" body="Actual finding" file="/workspace/review-comments/a.ts" start=1}' } : message),
      diffReview: { requestId: "review-priority", conversationId: "priority-thread", workspaceRoot: owner.executionCwd,
        codeReview: { mode: "uncommitted", cwd: owner.executionCwd, gitRoot: owner.executionCwd },
        diff: patch("review/a.ts"), files: [changedFile("review/a.ts")], status: "viewing", mode: "view", fileDecisions: {} } }));
    const before = useAppStore.getState();
    const surface = renderHook(() => useConversationReviewProjection());
    render(<FileContentSearch target={{ owner, root: owner.browserRoot, initialQuery: "needle" }} />);
    await waitFor(() => expect(lastRequest()?.priorityFolders).toEqual(["/workspace/review", "/workspace/review-comments"]));
    expect(surface.result.current.files.map(file => file.path)).toEqual(["review/a.ts", "review-comments/a.ts"]);
    act(() => surface.result.current.setActiveScope("history"));
    await waitFor(() => expect(lastRequest()?.priorityFolders).toEqual(["/workspace/history"]));
    act(() => surface.result.current.setActiveScope("git"));
    await waitFor(() => expect(lastRequest()?.priorityFolders).toEqual(["/workspace/branch-only"]));
    const state = useAppStore.getState();
    expect(state.workspaceFileTabs).toBe(before.workspaceFileTabs); expect(state.editorTabs).toBe(before.editorTabs);
    expect(state.conversationWorkbenchStates).toBe(before.conversationWorkbenchStates); expect(state.workspaceComposerDrafts).toBe(before.workspaceComposerDrafts);
    expect(state.attachments).toBe(before.attachments); expect(state.draft).toBe("authored draft");
  });

  it("takes the first twenty distinct directories in the visible file tree's order", async () => {
    const files = Array.from({ length: 23 }, (_, index) => changedFile(`dir-${String(index).padStart(2, "0")}/a.ts`)).reverse();
    useAppStore.setState({ diffReview: { requestId: "tree-priority", diff: "", files: [...files, changedFile("dir-00/b.ts"), changedFile("README.md")],
      workspaceRoot: owner.executionCwd, status: "viewing", mode: "view", fileDecisions: {} } });
    render(<FileContentSearch target={{ owner, root: owner.browserRoot, initialQuery: "needle" }} />);
    await waitFor(() => expect(lastRequest()?.priorityFolders).toEqual(
      Array.from({ length: 20 }, (_, index) => `/workspace/dir-${String(index).padStart(2, "0")}`)));
  });

  it("returns to the real Git scope after a hidden thread's old review has ended", async () => {
    useAppStore.setState({ diffReview: { requestId: "ended-review", diff: patch("review/a.ts"), files: [changedFile("review/a.ts")],
      workspaceRoot: owner.executionCwd, status: "viewing", mode: "view", fileDecisions: {} } });
    const surface = renderHook(() => useConversationReviewProjection());
    render(<FileContentSearch target={{ owner, root: owner.browserRoot, initialQuery: "needle" }} />);
    await waitFor(() => expect(lastRequest()?.priorityFolders).toEqual(["/workspace/review"]));
    act(() => useAppStore.setState({ conversationId: "priority-other", workingDirectory: "/other", diffReview: null,
      gitChanges: { workingTree: [], staged: [], untracked: [], loading: false } }));
    act(() => useAppStore.setState({ conversationId: "priority-thread", workingDirectory: owner.executionCwd,
      gitChanges: { workingTree: [], staged: [], untracked: [], loading: false,
        comparison: { source: "branch", files: [changedFile("branch-only/a.ts")], loading: false } } }));
    await waitFor(() => expect(lastRequest()?.priorityFolders).toEqual(["/workspace/branch-only"]));
    expect(surface.result.current.activeScope).toBe("git");
  });

  it("keeps an unnamed review's display placeholder out of filesystem priorities", async () => {
    useAppStore.setState({ diffReview: { requestId: "unnamed-review", diff: "@@ -1 +1 @@\n-old\n+new", files: [],
      workspaceRoot: owner.executionCwd, status: "viewing", mode: "view", fileDecisions: {} } });
    const surface = renderHook(() => useConversationReviewProjection());
    render(<FileContentSearch target={{ owner, root: owner.browserRoot, initialQuery: "needle" }} />);
    await waitFor(() => expect(lastRequest()?.priorityFolders).toEqual([]));
    expect(surface.result.current.files).toEqual([{ path: "Diff", commentCount: 0 }]);
  });
});

describe("Source review identity comes from its accepted event", () => {
  const sourceOwner: WorkspaceFileOwner = { ...owner, executionCwd: "file:///tasks/original", browserRoot: "file:///tasks/original", environmentId: "source-a" };
  const event = (requestId: string, environmentId: string | undefined, path: string): GitDiffWorkingTreeEvent => ({
    type: "diff.git_working_tree", conversation_id: "priority-thread", workspace_root: sourceOwner.executionCwd,
    request_id: requestId, source: "branch", is_git_repo: true, status: "success", files: [changedFile(path)],
    snapshot_generation: `version-${requestId}`, environment_id: environmentId, cwd_uri: sourceOwner.executionCwd,
  });
  beforeEach(() => {
    useAppStore.setState({ workingDirectory: sourceOwner.executionCwd,
      conversations: [{ id: "priority-thread", title: "Source", updatedAt: "", executionCwd: sourceOwner.executionCwd }],
      gitChanges: { workingTree: [], staged: [], untracked: [], loading: false,
        comparison: { source: "branch", requestId: "source-a-read", files: [], loading: true } } });
  });

  it("keeps each Source's actual owner, rejects a stale read after selection changes, and updates from the accepted new read", async () => {
    act(() => { handleDiffEvent(event("source-a-read", "source-a", "src/a.ts")); });
    const view = render(<FileContentSearch target={{ owner: sourceOwner, root: sourceOwner.browserRoot, initialQuery: "needle" }} />);
    await waitFor(() => expect(lastRequest()).toMatchObject({ hostId: "source-a", priorityFolders: ["/tasks/original/src"] }));
    expect(mocks.search.mock.calls.at(-1)?.[0]).toBe(sourceOwner);
    const nextOwner = { ...sourceOwner, environmentId: "source-b" };
    act(() => {
      useAppStore.getState().setGitChanges({ comparison: { source: "branch", requestId: "source-b-read", files: [], loading: true } });
      handleDiffEvent(event("source-a-read", "source-a", "stale/a.ts"));
    });
    view.rerender(<FileContentSearch target={{ owner: nextOwner, root: nextOwner.browserRoot, initialQuery: "needle" }} />);
    await waitFor(() => expect(lastRequest()).toMatchObject({ hostId: "source-b", priorityFolders: [] }));
    expect(useAppStore.getState().gitChanges.comparison).toMatchObject({ requestId: "source-b-read", files: [] });
    act(() => { handleDiffEvent(event("source-b-read", "source-b", "fresh/b.ts")); });
    await waitFor(() => expect(lastRequest()).toMatchObject({ hostId: "source-b", priorityFolders: ["/tasks/original/fresh"] }));
    expect(mocks.search.mock.calls.at(-1)?.[0]).toBe(nextOwner);
    expect(sourceOwner.environmentId).toBe("source-a"); expect(useAppStore.getState().draft).toBe("authored draft");
  });

  it.each(["review", "search"])("leaves an unknown %s Source identity unknown", async unknown => {
    act(() => { handleDiffEvent(event("source-a-read", unknown === "review" ? undefined : "source-a", "src/a.ts")); });
    const searchOwner = unknown === "search" ? { ...sourceOwner, environmentId: undefined } : sourceOwner;
    render(<FileContentSearch target={{ owner: searchOwner, root: searchOwner.browserRoot, initialQuery: "needle" }} />);
    await waitFor(() => expect(lastRequest()?.priorityFolders).toEqual([]));
    expect(searchOwner.environmentId).toBe(unknown === "search" ? undefined : "source-a");
  });
});
