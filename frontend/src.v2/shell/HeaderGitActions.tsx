import { lazy, Suspense, useState } from "react";
import {
  ChevronDown,
  FileDiff,
  GitBranch,
  GitCommitHorizontal,
  GitPullRequest,
  Upload,
} from "../lib/icons";
import { useI18n } from "../i18n";
import { useAppStore } from "../stores";
import { ContextMenu, type ContextMenuItem } from "../components/ContextMenu";
import { showConfirm } from "../overlays/DialogService";
import { pushToast } from "../overlays/ToastContainer";
import { apiBase, authHeaders, errorMessageFromResponseText, fetchWithTimeout } from "../protocol/api";
import { appendWorkspaceOwner, workspaceRequestOwner } from "../protocol/workspace-owner";
import { fetchWorkspaceGitStatus } from "../protocol/workspace";
import { requestPullRequestCreate } from "../lib/changes-panel";
import type { GitBranchSwitcherMode } from "../overlays/GitBranchSwitcherModal";

const GitBranchSwitcherModal = lazy(() =>
  import("../overlays/GitBranchSwitcherModal").then((m) => ({ default: m.GitBranchSwitcherModal })),
);

interface DeliveryStatusSummary {
  is_git_repo: boolean;
  branch: string;
  remotes: string[];
  registration_id?: string;
}

export function HeaderGitActions() {
  const { locale } = useI18n();
  const isEn = locale === "en-US";
  const workingDirectory = useAppStore((s) => s.workingDirectory);
  const workspaceGit = useAppStore((s) => s.workspaceGit);
  const conversationBranch = useAppStore((s) => (
    s.conversations.find((item) => item.id === (s.pendingConversationSwitchId || s.conversationId))?.gitBranch ?? ""
  ));
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const [busy, setBusy] = useState(false);
  const [switcherMode, setSwitcherMode] = useState<GitBranchSwitcherMode | null>(null);

  const branch = workspaceGit?.branch || conversationBranch || "";
  const isDetachedWorktree = Boolean(workspaceGit?.isWorktree && !branch);
  const confirmedNonGitRepo = Boolean(workspaceGit !== null && !branch && !workspaceGit.isWorktree);
  if (!workingDirectory || confirmedNonGitRepo) return null;

  const buildDeliveryUrl = () => {
    const url = new URL("/api/workspace/git/delivery", apiBase());
    url.searchParams.set("workspace_root", workingDirectory);
    appendWorkspaceOwner(url, workspaceRequestOwner());
    return url;
  };

  const loadDeliveryStatus = async (): Promise<DeliveryStatusSummary> => {
    const response = await fetchWithTimeout(buildDeliveryUrl(), { headers: authHeaders() });
    if (!response.ok) {
      throw new Error(errorMessageFromResponseText(await response.text(), response.statusText));
    }
    return response.json() as Promise<DeliveryStatusSummary>;
  };

  const refreshGitSnapshot = async () => {
    try {
      const status = await fetchWorkspaceGitStatus(workingDirectory);
      if (status) {
        const previous = useAppStore.getState().workspaceGit;
        useAppStore.getState().setWorkspaceGit({
          isGitRepo: status.is_git_repo,
          branch: status.branch || "",
          isWorktree: previous?.isWorktree ?? false,
          currentPath: previous?.currentPath || workingDirectory,
          mainRepoPath: previous?.mainRepoPath,
          worktreeCount: previous?.worktreeCount,
          isolatedCount: previous?.isolatedCount,
        });
      }
    } catch {
      // Fall back to requestGitChanges below.
    }
    useAppStore.getState().requestGitChanges();
  };

  const handleOpenCommitPanel = () => {
    useAppStore.getState().setRightStackTab("diff");
  };

  const handlePush = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const status = await loadDeliveryStatus();
      if (!status.is_git_repo || !status.branch) {
        pushToast(isEn ? "No active Git branch to push." : "当前仓库未检出分支，无法推送。", "error");
        return;
      }
      const remote = status.remotes?.[0];
      if (!remote) {
        pushToast(isEn ? "No Git remote configured for this repository." : "当前仓库未配置远端，无法推送。", "error");
        return;
      }
      const confirmed = await showConfirm({
        title: isEn ? "Push commits to remote?" : "确认推送到远端？",
        message: isEn
          ? `Push branch "${status.branch}" to remote "${remote}"?`
          : `将当前分支「${status.branch}」推送到远端「${remote}」？`,
        confirmLabel: isEn ? "Push" : "推送",
      });
      if (!confirmed) return;
      const response = await fetchWithTimeout(
        buildDeliveryUrl(),
        {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({
            action: "push",
            remote,
            expected_branch: status.branch,
            expected_registration_id: status.registration_id ?? "",
          }),
        },
        { timeoutMs: 130000 },
      );
      if (!response.ok) {
        throw new Error(errorMessageFromResponseText(await response.text(), response.statusText));
      }
      await refreshGitSnapshot();
      pushToast(isEn ? `Pushed ${status.branch} to ${remote}` : `已推送 ${status.branch} 到 ${remote}`, "success");
    } catch (reason) {
      pushToast(reason instanceof Error ? reason.message : (isEn ? "Git push failed" : "Git 推送失败"), "error");
    } finally {
      setBusy(false);
    }
  };

  const handleCreateBranch = () => {
    if (busy) return;
    setSwitcherMode("create");
  };

  const handleSwitchBranch = () => {
    if (busy) return;
    setSwitcherMode("switch");
  };

  const handleWorkHere = () => {
    if (busy) return;
    setSwitcherMode("work-here");
  };

  const handleCreatePullRequest = () => {
    requestPullRequestCreate();
    useAppStore.getState().setPullRequestsOpen(true);
  };

  const handleOpenPullRequests = () => {
    useAppStore.getState().setPullRequestsOpen(true);
  };

  const items: ContextMenuItem[] = [
    {
      label: isEn ? "Commit changes…" : "提交更改…",
      icon: <GitCommitHorizontal size={14} />,
      onClick: handleOpenCommitPanel,
    },
    {
      label: isEn ? "Push" : "推送",
      icon: <Upload size={14} />,
      disabled: busy,
      onClick: () => { void handlePush(); },
    },
    {
      label: isEn ? "Create branch…" : "新建分支…",
      icon: <GitBranch size={14} />,
      disabled: busy,
      onClick: handleCreateBranch,
    },
    {
      label: isEn ? "Switch branch…" : "切换分支…",
      icon: <GitBranch size={14} />,
      disabled: busy,
      onClick: handleSwitchBranch,
    },
    ...(isDetachedWorktree
      ? [{
          label: isEn ? "Work here (create branch)…" : "在此创建分支（Work here）…",
          icon: <GitBranch size={14} />,
          disabled: busy,
          onClick: handleWorkHere,
        }]
      : []),
    { label: "", separator: true },
    {
      label: isEn ? "Create Pull Request…" : "创建 Pull Request…",
      icon: <GitPullRequest size={14} />,
      onClick: handleCreatePullRequest,
    },
    {
      label: isEn ? "View Pull Requests" : "查看 Pull Requests",
      icon: <GitPullRequest size={14} />,
      onClick: handleOpenPullRequests,
    },
    {
      label: isEn ? "Open Changes & Diff" : "查看变更与 Diff",
      icon: <FileDiff size={14} />,
      onClick: handleOpenCommitPanel,
    },
  ];

  const triggerLabel = isEn ? "Git actions" : "Git 操作";

  return (
    <>
      <button
        type="button"
        className="btn-ghost mc-header-git-actions-trigger"
        data-testid="header-git-actions-button"
        aria-label={triggerLabel}
        title={branch ? `${triggerLabel} (${branch})` : triggerLabel}
        aria-haspopup="menu"
        aria-expanded={Boolean(anchor)}
        disabled={busy}
        onClick={(event) => {
          const target = event.currentTarget;
          setAnchor((current) => (current ? null : target));
        }}
      >
        <GitBranch size={14} aria-hidden="true" />
        {(branch || isDetachedWorktree) && (
          <span className="mc-header-git-actions-branch">
            {branch || (isEn ? "Detached HEAD" : "游离 HEAD")}
          </span>
        )}
        <ChevronDown size={12} aria-hidden="true" />
      </button>
      {anchor && (
        <ContextMenu
          position={{ x: 0, y: 0 }}
          anchor={anchor}
          returnFocusTo={anchor}
          side="bottom"
          align="end"
          items={items}
          onClose={() => setAnchor(null)}
        />
      )}
      {switcherMode && (
        <Suspense fallback={null}>
          <GitBranchSwitcherModal
            workspaceRoot={workingDirectory}
            initialMode={switcherMode}
            onClose={() => setSwitcherMode(null)}
          />
        </Suspense>
      )}
    </>
  );
}
