import { useState } from "react";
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
import { showConfirm, showPrompt } from "../overlays/DialogService";
import { pushToast } from "../overlays/ToastContainer";
import { apiBase, authHeaders, errorMessageFromResponseText, fetchWithTimeout } from "../protocol/api";
import { appendWorkspaceOwner, workspaceRequestOwner } from "../protocol/workspace-owner";
import {
  fetchWorkspaceGitStatus,
  fetchWorkspaceGitWorktree,
  switchWorkspaceGitWorktree,
} from "../protocol/workspace";
import { requestPullRequestCreate } from "../lib/changes-panel";
import { requestTerminalTaskCommand } from "../lib/workspace-tasks";

interface DeliveryStatusSummary {
  is_git_repo: boolean;
  branch: string;
  remotes: string[];
  registration_id?: string;
}

const shellQuoteArg = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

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

  const branch = workspaceGit?.branch || conversationBranch || "";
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

  const handleCreateBranch = async () => {
    if (busy) return;
    const nextBranch = await showPrompt({
      title: isEn ? "Create Git branch" : "新建 Git 分支",
      message: isEn ? "Enter a new branch name to create and check out:" : "输入新分支名称并立即切换：",
      placeholder: "codex/my-feature",
      confirmLabel: isEn ? "Create & switch" : "创建并切换",
    });
    const trimmed = nextBranch?.trim() ?? "";
    if (!trimmed) return;
    setBusy(true);
    try {
      const status = await loadDeliveryStatus();
      if (!status.is_git_repo) {
        pushToast(isEn ? "Current folder is not a Git repository." : "当前文件夹不是 Git 仓库。", "error");
        return;
      }
      const response = await fetchWithTimeout(
        buildDeliveryUrl(),
        {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({
            action: "branch",
            branch: trimmed,
            expected_branch: status.branch,
            expected_registration_id: status.registration_id ?? "",
          }),
        },
        { timeoutMs: 60000 },
      );
      if (!response.ok) {
        throw new Error(errorMessageFromResponseText(await response.text(), response.statusText));
      }
      await refreshGitSnapshot();
      pushToast(isEn ? `Switched to new branch ${trimmed}` : `已创建并切换到分支 ${trimmed}`, "success");
    } catch (reason) {
      pushToast(reason instanceof Error ? reason.message : (isEn ? "Failed to create branch" : "创建分支失败"), "error");
    } finally {
      setBusy(false);
    }
  };

  const handleSwitchBranch = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const branchesUrl = new URL("/api/workspace/git/branches", apiBase());
      branchesUrl.searchParams.set("workspace_root", workingDirectory);
      appendWorkspaceOwner(branchesUrl, workspaceRequestOwner());
      const [branchPayload, worktreePayload] = await Promise.all([
        fetchWithTimeout(branchesUrl, { headers: authHeaders() }).then((r) => (r.ok ? r.json() : null)).catch(() => null),
        fetchWorkspaceGitWorktree(workingDirectory).catch(() => null),
      ]);
      const branches = Array.isArray((branchPayload as { branches?: unknown } | null)?.branches)
        ? ((branchPayload as { branches: string[] }).branches)
        : [];
      const candidates = branches.filter((item) => item && item !== branch).slice(0, 8);
      const hint = candidates.length > 0
        ? (isEn ? `Available branches: ${candidates.join(", ")}` : `可选分支：${candidates.join("、")}`)
        : (isEn ? "Enter an existing branch name to switch to:" : "输入要切换的已有分支名称：");
      const picked = await showPrompt({
        title: isEn ? "Switch Git branch" : "切换 Git 分支",
        message: hint,
        defaultValue: candidates[0] ?? "",
        placeholder: "main",
        confirmLabel: isEn ? "Switch branch" : "切换分支",
      });
      const target = picked?.trim() ?? "";
      if (!target || target === branch) return;
      const matchingWorktree = worktreePayload?.worktrees?.find((wt) => wt.branch === target && wt.path);
      if (matchingWorktree?.path) {
        const switched = await switchWorkspaceGitWorktree(workingDirectory, matchingWorktree.path);
        const nextRoot = switched?.project?.root_path || matchingWorktree.path;
        if (nextRoot) {
          useAppStore.getState().setWorkingDirectory(nextRoot);
        }
        await refreshGitSnapshot();
        pushToast(isEn ? `Switched to worktree branch ${target}` : `已切换到分支 ${target}`, "success");
        return;
      }
      useAppStore.getState().openTerminal();
      requestTerminalTaskCommand(`git switch -- ${shellQuoteArg(target)}`);
      pushToast(isEn ? `Running git switch ${target} in terminal` : `已在终端执行 git switch ${target}`, "info");
    } catch (reason) {
      pushToast(reason instanceof Error ? reason.message : (isEn ? "Failed to switch branch" : "切换分支失败"), "error");
    } finally {
      setBusy(false);
    }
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
      onClick: () => { void handleCreateBranch(); },
    },
    {
      label: isEn ? "Switch branch…" : "切换分支…",
      icon: <GitBranch size={14} />,
      disabled: busy,
      onClick: () => { void handleSwitchBranch(); },
    },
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
        {branch && <span className="mc-header-git-actions-branch">{branch}</span>}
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
    </>
  );
}
