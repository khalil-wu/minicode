import { useEffect, useRef, useState } from "react";
import { fetchWorkspaceGitWorktree } from "../protocol/workspace";
import { useAppStore } from "../stores";
import { workspaceRootsEqual } from "../lib/workspace-path";
import { useFileChangeRevision } from "./useFileChangeRevision";

const refreshListeners = new Set<() => void>();

export function refreshWorkspaceGit(): void {
  for (const listener of refreshListeners) listener();
}

export const useWorkspaceGit = () => {
  const workingDirectory = useAppStore((s) => s.workingDirectory);
  const isConnected = useAppStore((s) => s.isConnected);
  // Selecting a draft resets the Git snapshot even when the project path stays the same.
  const draftId = useAppStore((s) => s.activeConversationDraftId);
  const conversationId = useAppStore((s) => s.conversationId);
  const fileTreeVersion = useAppStore((s) => s.fileTreeVersion);
  const gitOverviewVersion = useAppStore((s) =>
    workingDirectory && workspaceRootsEqual(s.gitOverviewInvalidation.workspaceRoot, workingDirectory)
      ? s.gitOverviewInvalidation.version
      : 0,
  );
  const setWorkspaceGit = useAppStore((s) => s.setWorkspaceGit);
  const fileChangeRevision = useFileChangeRevision(workingDirectory);
  const [refreshTick, setRefreshTick] = useState(0);
  const previousWorkspaceRef = useRef("");

  useEffect(() => {
    const bump = () => setRefreshTick((value) => value + 1);
    refreshListeners.add(bump);
    let focusTimer: ReturnType<typeof setTimeout> | null = null;
    const onFocus = () => {
      if (!useAppStore.getState().workingDirectory) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      if (focusTimer !== null) clearTimeout(focusTimer);
      focusTimer = setTimeout(() => {
        focusTimer = null;
        bump();
      }, 150);
    };
    window.addEventListener("focus", onFocus);
    return () => {
      refreshListeners.delete(bump);
      window.removeEventListener("focus", onFocus);
      if (focusTimer !== null) clearTimeout(focusTimer);
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    const workspaceChanged = !workingDirectory
      || !previousWorkspaceRef.current
      || !workspaceRootsEqual(previousWorkspaceRef.current, workingDirectory);
    previousWorkspaceRef.current = workingDirectory;
    if (workspaceChanged) {
      setWorkspaceGit(null);
    }
    if (!workingDirectory) {
      return;
    }
    const isCurrentWorkspace = () => {
      const state = useAppStore.getState();
      return !cancelled && draftId === state.activeConversationDraftId && conversationId === state.conversationId
        && workspaceRootsEqual(workingDirectory, state.workingDirectory);
    };
    fetchWorkspaceGitWorktree(workingDirectory).then((result) => {
      if (!isCurrentWorkspace()) return;
      setWorkspaceGit({
        isGitRepo: result.is_git_repo,
        branch: result.current_branch ?? "",
        isWorktree: Boolean(result.is_worktree),
        currentPath: result.current_path,
        mainRepoPath: result.main_repo_path,
        worktreeCount: result.worktree_count,
        isolatedCount: result.worktrees?.filter((item) => item.is_isolated).length ?? 0,
        error: result.error,
      });
    }).catch((error: unknown) => {
      if (!isCurrentWorkspace()) return;
      setWorkspaceGit({
        branch: "",
        isWorktree: false,
        currentPath: workingDirectory,
        error: error instanceof Error ? error.message : String(error),
      });
    });
    return () => {
      cancelled = true;
    };
  }, [setWorkspaceGit, workingDirectory, draftId, conversationId, isConnected, gitOverviewVersion, fileTreeVersion, fileChangeRevision, refreshTick]);
};
