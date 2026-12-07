import { useAppStore } from "../stores";
import { fetchWorkspaceGitStatus } from "../protocol/workspace";
import { workspaceRequestOwner } from "../protocol/workspace-owner";
import { workspaceRootsEqual } from "./workspace-path";
import type { AppStore } from "../stores/types";

function selection(state: AppStore) {
  const conversation = state.conversations.find(item => item.id === state.conversationId);
  return [state.workingDirectory, state.conversationId, state.pendingConversationSwitchId,
    state.pendingConversationCreateId, state.isConnected, conversation?.environment,
    conversation?.executionCwd, conversation?.worktreePath, conversation?.workspaceRoot] as const;
}

let selectionRevision = 0;
let trackingSelection = false;

export function captureWorkspaceGitRefreshOwner(workspaceRoot: string) {
  if (!trackingSelection) {
    useAppStore.subscribe((state, before) => {
      if (state.workingDirectory === before.workingDirectory && state.conversationId === before.conversationId
        && state.pendingConversationSwitchId === before.pendingConversationSwitchId
        && state.pendingConversationCreateId === before.pendingConversationCreateId
        && state.isConnected === before.isConnected && state.conversations === before.conversations) return;
      const current = selection(state), prior = selection(before);
      if (current.some((value, index) => value !== prior[index])) selectionRevision += 1;
    });
    trackingSelection = true;
  }
  const state = useAppStore.getState();
  return { workspaceRoot, conversationId: state.conversationId, revision: selectionRevision,
    owner: workspaceRequestOwner() };
}

export type WorkspaceGitRefreshOwner = ReturnType<typeof captureWorkspaceGitRefreshOwner>;

export function isWorkspaceGitRefreshCurrent(captured: WorkspaceGitRefreshOwner): boolean {
  const current = useAppStore.getState(), owner = workspaceRequestOwner();
  return captured.revision === selectionRevision
    && workspaceRootsEqual(current.workingDirectory, captured.workspaceRoot)
    && current.conversationId === captured.conversationId
    && !current.pendingConversationSwitchId && !current.pendingConversationCreateId
    && owner?.session_id === captured.owner?.session_id
    && owner?.conversation_id === captured.owner?.conversation_id
    && owner?.environment_id === captured.owner?.environment_id;
}

/** Refresh the selected workspace, retiring a reply after any owner transition. */
export async function refreshWorkspaceGitSnapshot(
  workspaceRoot: string,
  options: { captured?: WorkspaceGitRefreshOwner; invalidateFiles?: boolean; ignoreError?: boolean } = {},
): Promise<boolean> {
  const captured = options.captured ?? captureWorkspaceGitRefreshOwner(workspaceRoot);
  if (!workspaceRoot || !workspaceRootsEqual(captured.workspaceRoot, workspaceRoot)
    || !isWorkspaceGitRefreshCurrent(captured)) return false;
  const isCurrent = () => isWorkspaceGitRefreshCurrent(captured);
  try {
    const status = await fetchWorkspaceGitStatus(workspaceRoot, "", captured.owner);
    if (!isCurrent()) return false;
    const previous = useAppStore.getState().workspaceGit;
    const topology = previous && workspaceRootsEqual(previous.currentPath, workspaceRoot) ? previous : null;
    useAppStore.getState().setWorkspaceGit({
      isGitRepo: status.is_git_repo,
      branch: status.branch || "",
      isWorktree: topology?.isWorktree ?? false,
      currentPath: workspaceRoot,
      mainRepoPath: topology?.mainRepoPath,
      worktreeCount: topology?.worktreeCount,
      isolatedCount: topology?.isolatedCount,
    });
  } catch (reason) {
    if (!isCurrent()) return false;
    if (!options.ignoreError) throw reason;
  }
  if (!isCurrent()) return false;
  const store = useAppStore.getState();
  if (options.invalidateFiles) {
    store.invalidateGitOverview(workspaceRoot);
    store.bumpFileTreeVersion();
  }
  store.requestGitChanges();
  return true;
}
