/* @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "../stores";
import { LanguageProvider } from "../i18n";
import { GitPanel } from "./GitPanel";

const mocks = vi.hoisted(() => ({ status: vi.fn(), worktree: vi.fn() }));
vi.mock("../protocol/workspace", () => ({ fetchWorkspaceGitStatus: mocks.status, fetchWorkspaceGitWorktree: mocks.worktree,
  fetchWorkspaceGitDiff: vi.fn(), removeWorkspaceGitWorktree: vi.fn() }));
vi.mock("./GitDelivery", () => ({ GitDelivery: () => null }));
const root = "/workspace/scm";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.status.mockResolvedValue({ is_git_repo: true, branch: "main", staged: ["file.txt"], modified: ["file.txt"], untracked: [] });
  mocks.worktree.mockResolvedValue({ current_path: root, worktrees: [] });
  useAppStore.setState({ workingDirectory: root, appMode: "code", conversationId: null, conversations: [], workspaceGit: null,
    activeBottomTab: "git", editorTabs: [], activeTabPath: null, activeEditorPath: null, editorOpenRequests: [], activeEditorOpenRequestId: null,
    gitReviewRequest: null, rightPanelOpen: true, rightStackTab: "diff" });
});
afterEach(() => { cleanup(); delete (window as Window & { __minicodePendingGitDiff?: unknown }).__minicodePendingGitDiff; });

describe("SCM row to central editor event", () => {
  it.each([["staged", "已暂存 file.txt"], ["working", "已修改 file.txt"]] as const)("opens a %s editor comparison before notifying lazy consumers", async (section, label) => {
    const received = vi.fn((event: Event) => {
      const state = useAppStore.getState();
      expect(state.editorOpenRequests.at(-1)).toMatchObject({ path: "file.txt", exact: true, preview: true });
      expect(state.rightPanelOpen).toBe(false);
      expect((window as Window & { __minicodePendingGitDiff?: unknown }).__minicodePendingGitDiff).toEqual((event as CustomEvent).detail);
    });
    const opened = vi.fn(); window.addEventListener("editor:open-git-diff", received);
    try {
      render(<LanguageProvider locale="zh-CN"><GitPanel onEditorOpened={opened} /></LanguageProvider>);
      fireEvent.click(await screen.findByRole("button", { name: label }));
      expect(received).toHaveBeenCalledTimes(1);
      expect((received.mock.calls[0][0] as CustomEvent).detail).toMatchObject({
        path: "file.txt", workspaceRoot: root, section, owner: { workspaceRoot: root, conversationId: null, revision: expect.any(Number) },
      });
      expect(useAppStore.getState().gitReviewRequest).toBeNull(); expect(opened).toHaveBeenCalledTimes(1);
    } finally { window.removeEventListener("editor:open-git-diff", received); }
  });
});
