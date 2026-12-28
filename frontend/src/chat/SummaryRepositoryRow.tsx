import { useEffect, useState } from "react";
import { useI18n } from "../i18n";
import { SummaryRepositoryBranchIcon, SummaryDetachedWorktreeIcon } from "../lib/thread-summary-source-icons";
import { SidebarMarqueeText } from "../shell/SidebarMarqueeText";
import { captureWorkspaceGitRefreshOwner, isWorkspaceGitRefreshCurrent, type WorkspaceGitRefreshOwner } from "../lib/refresh-workspace-git-snapshot";
import { normalizeWorkspacePath } from "../lib/workspace-path";
import { useFileChangeRevision } from "../hooks/useFileChangeRevision";
import { currentFileWorkspaceOwner, readFileWorkspaceChanges } from "../protocol/file-workspace";
import { useAppStore } from "../stores";
import { useDiffViewPreference } from "./diff/diff-view-preferences";
import { useGitReviewSelection } from "./diff/git-review-selection";

/** YPvA.r9 → cSlZ: repository/branch and branch-diff-stats share the review target. */
export function SummaryRepositoryRow() {
  const { formatMessage, locale } = useI18n();
  const conversationId = useAppStore(state => state.conversationId);
  const workspaceRoot = useAppStore(state => state.workingDirectory);
  const git = useAppStore(state => state.workspaceGit);
  const connected = useAppStore(state => state.isConnected);
  const pendingSwitch = useAppStore(state => state.pendingConversationSwitchId);
  const pendingCreate = useAppStore(state => state.pendingConversationCreateId);
  const conversations = useAppStore(state => state.conversations);
  const version = useAppStore(state => state.gitOverviewInvalidation.version);
  const fileVersion = useFileChangeRevision(workspaceRoot);
  const [selection] = useGitReviewSelection(conversationId ?? "", workspaceRoot);
  const [hideWhitespace] = useDiffViewPreference("hideWhitespace");
  const root = git?.currentPath || workspaceRoot;
  const [result, setResult] = useState<{
    target: string;
    owner: WorkspaceGitRefreshOwner;
    additions: number;
    deletions: number;
  } | null>(null);
  const target = JSON.stringify([conversationId, workspaceRoot, root, selection.baseBranch, hideWhitespace]);

  useEffect(() => {
    if (!connected || pendingSwitch || pendingCreate || !root) return;
    const captured = captureWorkspaceGitRefreshOwner(workspaceRoot);
    if (!isWorkspaceGitRefreshCurrent(captured)) return;
    const owner = currentFileWorkspaceOwner(useAppStore.getState());
    const request = new AbortController();
    setResult(null);
    void readFileWorkspaceChanges(owner, { source: "branch", baseBranch: selection.baseBranch },
      hideWhitespace, request.signal, root).then(comparison => {
      if (request.signal.aborted || !isWorkspaceGitRefreshCurrent(captured)
        || !comparison.isGitRepo || comparison.status !== "success") return;
      setResult({ target, owner: captured,
        additions: comparison.files.reduce((sum, file) => sum + (file.additions ?? 0), 0),
        deletions: comparison.files.reduce((sum, file) => sum + (file.deletions ?? 0), 0) });
    }).catch(() => {
      // The original cSlZ hides metrics while their query is pending or unavailable.
    });
    return () => request.abort();
  }, [connected, pendingSwitch, pendingCreate, conversations, workspaceRoot, root, target,
    selection.baseBranch, hideWhitespace, version, fileVersion]);

  const metrics = result?.target === target && isWorkspaceGitRefreshCurrent(result.owner) ? result : null;
  const repositoryName = normalizeWorkspacePath(root).split("/").at(-1);
  const label = git?.branch ? formatMessage({
    id: "codex.localConversation.gitSummary.repositoryBranch",
    defaultMessage: "{repositoryName} · {branchName}",
  }, { repositoryName: repositoryName ?? "", branchName: git.branch }) : formatMessage({
    id: "codex.localConversation.gitSummary.detachedWorktree", defaultMessage: "Detached worktree",
  });
  const Icon = git?.branch ? SummaryRepositoryBranchIcon : SummaryDetachedWorktreeIcon;
  const openReview = () => {
    const captured = captureWorkspaceGitRefreshOwner(workspaceRoot);
    if (!isWorkspaceGitRefreshCurrent(captured)) return;
    const state = useAppStore.getState();
    state.openGitReview({ conversationId, workspaceRoot: root, path: "", section: "working",
      source: "branch", baseBranch: selection.baseBranch, fileOwner: currentFileWorkspaceOwner(state) });
  };
  return <button type="button" className="mc-chat-context-environment-row mc-summary-repository-row" data-thread-summary-repository=""
    onClick={openReview}>
    <Icon size={16} aria-hidden="true" />
    <span><SidebarMarqueeText>{label}</SidebarMarqueeText></span>
    {metrics && <span className="mc-chat-context-change-stats" data-thread-find-skip="true">
      <span className="chat-change-added">{formatMessage({ id: "wham.message.modal.repoAndDiffStats.linesAdded",
        defaultMessage: "+{linesAdded}" }, { linesAdded: metrics.additions.toLocaleString(locale) })}</span>
      <span className="chat-change-deleted">{formatMessage({ id: "wham.message.modal.repoAndDiffStats.linesRemoved",
        defaultMessage: "-{linesRemoved}" }, { linesRemoved: metrics.deletions.toLocaleString(locale) })}</span>
    </span>}
  </button>;
}
