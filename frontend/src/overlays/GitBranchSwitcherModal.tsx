import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AlertTriangle, Check, GitBranch, GitCommitHorizontal, Plus, Search, X } from "../lib/icons";
import { useI18n } from "../i18n";
import { useAppStore } from "../stores";
import { useFocusTrap } from "../hooks/useFocusTrap";
import { useWorkbenchFocusGuard } from "../hooks/useWorkbenchFocusGuard";
import { pushToast } from "./ToastContainer";
import { apiBase, authHeaders, errorMessageFromResponseText, fetchWithTimeout } from "../protocol/api";
import { appendWorkspaceOwner } from "../protocol/workspace-owner";
import { captureWorkspaceGitRefreshOwner, isWorkspaceGitRefreshCurrent, refreshWorkspaceGitSnapshot } from "../lib/refresh-workspace-git-snapshot";
import {
  fetchWorkspaceGitStatus,
  fetchWorkspaceGitWorktree,
  switchWorkspaceGitWorktree,
} from "../protocol/workspace";
import { sendClientCommandAwaitResult } from "../protocol/ws-outbox";
import { activateWorkspaceFolder } from "../workspace/open-workspace-folder";

export type GitBranchSwitcherMode = "switch" | "create" | "work-here";

export interface DirtyConflictFile {
  path: string;
  additions: number;
  deletions: number;
  status: string;
  staged?: boolean;
}

interface DeliveryMeta {
  is_git_repo: boolean;
  branch: string;
  detached: boolean;
  registration_id?: string;
}

export function validateGitBranchName(
  rawName: string,
  existingBranches: readonly string[],
  isEn = false,
): string {
  const name = rawName.trim();
  if (!name) {
    return isEn ? "Enter a branch name." : "请输入分支名称。";
  }
  if (/[\s\x00-\x1f\x7f~^:?*[\]\\]/.test(name)) {
    return isEn
      ? "Branch name cannot contain spaces or special Git characters (~ ^ : ? * [ \\)."
      : "分支名称不能包含空格或非法 Git 字符（~ ^ : ? * [ \\）。";
  }
  if (name.startsWith("-") || name.startsWith("/") || name.startsWith(".")) {
    return isEn
      ? "Branch name cannot start with '-', '/' or '.'."
      : "分支名称不能以「-」、「/」或「.」开头。";
  }
  if (name.endsWith("/") || name.endsWith(".") || name.endsWith(".lock")) {
    return isEn
      ? "Branch name cannot end with '/', '.' or '.lock'."
      : "分支名称不能以「/」、「.」或「.lock」结尾。";
  }
  if (name.includes("..") || name.includes("//") || name.includes("@{")) {
    return isEn
      ? "Branch name cannot contain '..', '//' or '@{'."
      : "分支名称不能包含「..」、「//」或「@{」。";
  }
  if (existingBranches.includes(name)) {
    return isEn
      ? `Branch "${name}" already exists.`
      : `分支「${name}」已存在，请换一个名称。`;
  }
  return "";
}

export interface GitBranchSwitcherModalProps {
  workspaceRoot: string;
  initialMode?: GitBranchSwitcherMode;
  onClose: () => void;
  onChanged?: () => void;
}

export function GitBranchSwitcherModal({
  workspaceRoot,
  initialMode = "switch",
  onClose,
  onChanged,
}: GitBranchSwitcherModalProps) {
  const { locale } = useI18n();
  const isEn = locale === "en-US";
  const dialogRef = useFocusTrap(true);
  useWorkbenchFocusGuard(true);
  const refreshOwner = useMemo(() => captureWorkspaceGitRefreshOwner(workspaceRoot), [workspaceRoot]);
  const dismissed = useRef(false);
  // A workspace change can retire this instance while its Git refresh is pending.
  const dismiss = useCallback(() => {
    if (dismissed.current) return;
    dismissed.current = true;
    onClose();
  }, [onClose]);
  useEffect(() => useAppStore.subscribe(() => {
    if (!isWorkspaceGitRefreshCurrent(refreshOwner)) dismiss();
  }), [dismiss, refreshOwner]);

  const [mode, setMode] = useState<GitBranchSwitcherMode | "dirty-conflict">(initialMode);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [branches, setBranches] = useState<string[]>([]);
  const [currentBranch, setCurrentBranch] = useState("");
  const [detached, setDetached] = useState(false);
  const [deliveryMeta, setDeliveryMeta] = useState<DeliveryMeta | null>(null);
  const [worktreeByBranch, setWorktreeByBranch] = useState<Record<string, string>>({});
  const [query, setQuery] = useState("");
  const [newBranchName, setNewBranchName] = useState("");

  // Dirty worktree conflict state
  const [pendingTargetBranch, setPendingTargetBranch] = useState("");
  const [dirtyFiles, setDirtyFiles] = useState<DirtyConflictFile[]>([]);
  const [hasUnstagedOrUntracked, setHasUnstagedOrUntracked] = useState(false);
  const [commitMessage, setCommitMessage] = useState("");

  const buildWorkspaceUrl = useCallback((path: string, extraParams?: Record<string, string>) => {
    const url = new URL(path, apiBase());
    url.searchParams.set("workspace_root", workspaceRoot);
    if (extraParams) {
      for (const [k, v] of Object.entries(extraParams)) url.searchParams.set(k, v);
    }
    appendWorkspaceOwner(url, refreshOwner.owner);
    return url;
  }, [refreshOwner, workspaceRoot]);

  const refreshGlobalGitSnapshot = useCallback(async (targetRoot = workspaceRoot) => {
    const resolvedRoot = targetRoot || workspaceRoot;
    const refreshed = await refreshWorkspaceGitSnapshot(resolvedRoot, {
      captured: resolvedRoot === workspaceRoot ? refreshOwner : undefined,
      invalidateFiles: true, ignoreError: true,
    });
    if (refreshed) onChanged?.();
    return refreshed;
  }, [onChanged, refreshOwner, workspaceRoot]);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError("");
    const owner = refreshOwner.owner;
    const branchesUrl = new URL("/api/workspace/git/branches", apiBase());
    branchesUrl.searchParams.set("workspace_root", workspaceRoot);
    appendWorkspaceOwner(branchesUrl, owner);
    const deliveryUrl = new URL("/api/workspace/git/delivery", apiBase());
    deliveryUrl.searchParams.set("workspace_root", workspaceRoot);
    appendWorkspaceOwner(deliveryUrl, owner);

    void Promise.all([
      fetchWithTimeout(branchesUrl, { headers: authHeaders() }).then((r) => (r.ok ? r.json() : null)).catch(() => null),
      fetchWithTimeout(deliveryUrl, { headers: authHeaders() }).then((r) => (r.ok ? r.json() : null)).catch(() => null),
      fetchWorkspaceGitWorktree(workspaceRoot, "", owner).catch(() => null),
    ]).then(([branchData, deliveryData, worktreeData]) => {
      if (!alive || !isWorkspaceGitRefreshCurrent(refreshOwner)) return;
      const list = Array.isArray((branchData as { branches?: unknown } | null)?.branches)
        ? (branchData as { branches: string[] }).branches.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
        : [];
      const cur = typeof (deliveryData as { branch?: unknown } | null)?.branch === "string"
        ? (deliveryData as { branch: string }).branch
        : typeof (branchData as { current_branch?: unknown } | null)?.current_branch === "string"
          ? (branchData as { current_branch: string }).current_branch
          : "";
      const isDetached = Boolean((deliveryData as { detached?: unknown } | null)?.detached) || (!cur && Boolean((deliveryData as { is_git_repo?: unknown } | null)?.is_git_repo));
      setBranches(list);
      setCurrentBranch(cur);
      setDetached(isDetached);
      if (deliveryData && typeof deliveryData === "object") {
        setDeliveryMeta(deliveryData as DeliveryMeta);
      }
      const wtMap: Record<string, string> = {};
      for (const wt of worktreeData?.worktrees ?? []) {
        if (wt.branch && wt.path) wtMap[wt.branch] = wt.path;
      }
      setWorktreeByBranch(wtMap);
    }).catch((reason) => {
      if (alive) setError(reason instanceof Error ? reason.message : String(reason));
    }).finally(() => {
      if (alive) setLoading(false);
    });
    return () => { alive = false; };
  }, [refreshOwner, workspaceRoot]);

  const filteredBranches = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return branches;
    return branches.filter((item) => item.toLowerCase().includes(q));
  }, [branches, query]);

  const createValidationError = useMemo(
    () => (newBranchName ? validateGitBranchName(newBranchName, branches, isEn) : ""),
    [branches, isEn, newBranchName],
  );

  const executeSwitchTarget = async (targetBranch: string) => {
    if (!isWorkspaceGitRefreshCurrent(refreshOwner)) return;
    const worktreePath = worktreeByBranch[targetBranch];
    if (worktreePath) {
      const switched = await switchWorkspaceGitWorktree(workspaceRoot, worktreePath, refreshOwner.owner);
      if (!isWorkspaceGitRefreshCurrent(refreshOwner)) return;
      const nextRoot = switched?.project?.root_path || worktreePath;
      if (nextRoot) {
        const targetMode = useAppStore.getState().appMode === "code" ? "code" : "cowork";
        const activated = await activateWorkspaceFolder(nextRoot, targetMode);
        if (!activated) {
          useAppStore.getState().setWorkingDirectory(nextRoot);
        }
      }
      if (!await refreshGlobalGitSnapshot(nextRoot || workspaceRoot)) return;
      pushToast(isEn ? `Switched to branch ${targetBranch}` : `已切换到分支 ${targetBranch}`, "success");
      dismiss();
      return;
    }
    const response = await fetchWithTimeout(
      buildWorkspaceUrl("/api/workspace/git/delivery"),
      {
        method: "POST",
        headers: authHeaders({ "content-type": "application/json" }),
        body: JSON.stringify({
          action: "switch",
          branch: targetBranch,
          expected_branch: deliveryMeta?.branch ?? currentBranch ?? "",
          expected_registration_id: deliveryMeta?.registration_id ?? "",
        }),
      },
      { timeoutMs: 60000 },
    );
    if (!response.ok) {
      throw new Error(errorMessageFromResponseText(await response.text(), response.statusText));
    }
    if (!await refreshGlobalGitSnapshot(workspaceRoot)) return;
    pushToast(isEn ? `Switched to branch ${targetBranch}` : `已切换到分支 ${targetBranch}`, "success");
    dismiss();
  };

  const inspectDirtyFiles = async (): Promise<{ files: DirtyConflictFile[]; unstagedOrUntracked: boolean }> => {
    const [statusData, diffData] = await Promise.all([
      fetchWorkspaceGitStatus(workspaceRoot, "", refreshOwner.owner).catch(() => null),
      fetchWithTimeout(buildWorkspaceUrl("/api/workspace/git/diff", { source: "uncommitted" }), { headers: authHeaders() })
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null),
    ]);
    const diffFiles = Array.isArray((diffData as { files?: unknown } | null)?.files)
      ? (diffData as { files: Array<{ path?: string; additions?: number; deletions?: number; status?: string }> }).files
      : [];
    const byPath = new Map<string, DirtyConflictFile>();
    for (const file of diffFiles) {
      if (!file?.path) continue;
      byPath.set(file.path, {
        path: file.path,
        additions: Number(file.additions) || 0,
        deletions: Number(file.deletions) || 0,
        status: file.status || "M",
      });
    }
    const modified = Array.isArray(statusData?.modified) ? statusData.modified : [];
    const staged = Array.isArray(statusData?.staged) ? statusData.staged : [];
    const untracked = Array.isArray(statusData?.untracked) ? statusData.untracked : [];
    for (const p of [...modified, ...staged, ...untracked]) {
      if (!byPath.has(p)) {
        byPath.set(p, {
          path: p,
          additions: 0,
          deletions: 0,
          status: untracked.includes(p) ? "?" : staged.includes(p) ? "A" : "M",
          staged: staged.includes(p),
        });
      }
    }
    return {
      files: Array.from(byPath.values()),
      unstagedOrUntracked: modified.length > 0 || untracked.length > 0,
    };
  };

  const handleSelectBranch = async (targetBranch: string) => {
    if (!targetBranch || targetBranch === currentBranch || busy || !isWorkspaceGitRefreshCurrent(refreshOwner)) return;
    setBusy(true);
    setError("");
    try {
      // Worktree switch changes directories without touching current worktree dirty state.
      if (worktreeByBranch[targetBranch]) {
        await executeSwitchTarget(targetBranch);
        return;
      }
      const { files, unstagedOrUntracked } = await inspectDirtyFiles();
      if (!isWorkspaceGitRefreshCurrent(refreshOwner)) return;
      if (files.length > 0) {
        setPendingTargetBranch(targetBranch);
        setDirtyFiles(files);
        setHasUnstagedOrUntracked(unstagedOrUntracked);
        setCommitMessage(isEn ? `WIP: save changes before switching to ${targetBranch}` : `WIP: 切换到 ${targetBranch} 前保存改动`);
        setMode("dirty-conflict");
        return;
      }
      await executeSwitchTarget(targetBranch);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  };

  const handleCreateBranch = async () => {
    if (!isWorkspaceGitRefreshCurrent(refreshOwner)) return;
    const trimmed = newBranchName.trim();
    const validation = validateGitBranchName(trimmed, branches, isEn);
    if (validation) {
      setError(validation);
      return;
    }
    setBusy(true);
    setError("");
    try {
      const response = await fetchWithTimeout(
        buildWorkspaceUrl("/api/workspace/git/delivery"),
        {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({
            action: "branch",
            branch: trimmed,
            expected_branch: deliveryMeta?.branch ?? currentBranch ?? "",
            expected_registration_id: deliveryMeta?.registration_id ?? "",
          }),
        },
        { timeoutMs: 60000 },
      );
      if (!response.ok) {
        throw new Error(errorMessageFromResponseText(await response.text(), response.statusText));
      }
      if (!await refreshGlobalGitSnapshot()) return;
      pushToast(isEn ? `Created and checked out ${trimmed}` : `已创建并检出分支 ${trimmed}`, "success");
      dismiss();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  };

  const handleCommitAndSwitch = async () => {
    const trimmedMsg = commitMessage.trim();
    if (!trimmedMsg || !pendingTargetBranch || busy || !isWorkspaceGitRefreshCurrent(refreshOwner)) return;
    setBusy(true);
    setError("");
    try {
      if (hasUnstagedOrUntracked) {
        // W10FW4-02: Use standalone workspace staging (without conversation_id) so backend
        // routes through is_standalone_workspace regardless of active conversationId.
        const stageRes = await sendClientCommandAwaitResult(
          {
            type: "diff.git_stage_all",
            source: "unstaged",
            snapshot_generation: "standalone",
            workspace: workspaceRoot,
            workspace_root: workspaceRoot,
          },
          "diff.git_stage_all",
          { silent: true },
        );
        if (
          !stageRes
          || stageRes.level === "error"
          || (stageRes.data as { ok?: boolean } | undefined)?.ok === false
        ) {
          throw new Error(stageRes?.message || (isEn ? "Failed to stage uncommitted changes." : "暂存未提交更改失败。"));
        }
      }
      const commitResponse = await fetchWithTimeout(
        buildWorkspaceUrl("/api/workspace/git/delivery"),
        {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({
            action: "commit",
            message: trimmedMsg,
            expected_branch: deliveryMeta?.branch ?? currentBranch ?? "",
            expected_registration_id: deliveryMeta?.registration_id ?? "",
          }),
        },
        { timeoutMs: 120000 },
      );
      if (!commitResponse.ok) {
        throw new Error(errorMessageFromResponseText(await commitResponse.text(), commitResponse.statusText));
      }
      await executeSwitchTarget(pendingTargetBranch);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  };

  const handleStashAndSwitch = async () => {
    if (!pendingTargetBranch || busy || !isWorkspaceGitRefreshCurrent(refreshOwner)) return;
    setBusy(true);
    setError("");
    try {
      const stashResponse = await fetchWithTimeout(
        buildWorkspaceUrl("/api/workspace/git/delivery"),
        {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({
            action: "stash_push",
            include_untracked: true,
            message: `Auto-stash before switching to ${pendingTargetBranch}`,
            expected_branch: deliveryMeta?.branch ?? currentBranch ?? "",
            expected_registration_id: deliveryMeta?.registration_id ?? "",
          }),
        },
        { timeoutMs: 120000 },
      );
      if (!stashResponse.ok) {
        throw new Error(errorMessageFromResponseText(await stashResponse.text(), stashResponse.statusText));
      }
      await executeSwitchTarget(pendingTargetBranch);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  };

  const totalAdditions = dirtyFiles.reduce((sum, f) => sum + f.additions, 0);
  const totalDeletions = dirtyFiles.reduce((sum, f) => sum + f.deletions, 0);

  const modalTitle = mode === "dirty-conflict"
    ? (isEn ? "Uncommitted changes" : "检测到未提交的更改")
    : mode === "work-here"
      ? (isEn ? "Work here — create a branch" : "在此创建分支（Work here）")
      : mode === "create"
        ? (isEn ? "Create and checkout new branch" : "创建并检出新分支")
        : (isEn ? "Switch Git branch" : "切换 Git 分支");

  return createPortal(
    <div
      className="settings-full-access-backdrop"
      style={{ zIndex: 1200 }}
      onClick={() => {
        if (!busy) dismiss();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={modalTitle}
        data-git-branch-switcher="true"
        data-git-branch-switcher-mode={mode}
        tabIndex={-1}
        className="settings-full-access-dialog"
        style={{ width: "min(460px, calc(100vw - 32px))", padding: 16 }}
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            if (!busy) dismiss();
          }
        }}
      >
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, marginBottom: 12 }}>
          <h3 style={{ margin: 0, display: "flex", alignItems: "center", gap: 6, fontSize: 15 }}>
            {mode === "dirty-conflict" ? <AlertTriangle size={16} aria-hidden="true" /> : <GitBranch size={16} aria-hidden="true" />}
            <span>{modalTitle}</span>
          </h3>
          <button type="button" className="btn-ghost" aria-label={isEn ? "Close" : "关闭"} onClick={dismiss}>
            <X size={15} />
          </button>
        </div>

        {error && (
          <div role="alert" style={{ color: "var(--state-danger, #f87171)", fontSize: 12, marginBottom: 10 }}>
            {error}
          </div>
        )}

        {mode === "switch" && (
          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            {detached && (
              <div
                data-git-detached-work-here="true"
                style={{
                  padding: "10px 12px",
                  borderRadius: 8,
                  border: "1px solid var(--accent-primary)",
                  background: "var(--surface-soft)",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 10,
                }}
              >
                <div style={{ fontSize: 12 }}>
                  <strong>{isEn ? "Detached HEAD" : "游离 HEAD 状态"}</strong>
                  <div style={{ color: "var(--text-secondary)" }}>
                    {isEn ? "Create a local branch here to unlock Commit, Push, and Pull Requests." : "在此创建本地分支以解锁提交、推送和创建 PR。"}
                  </div>
                </div>
                <button
                  type="button"
                  className="settings-action-button"
                  onClick={() => {
                    setError("");
                    setMode("work-here");
                  }}
                >
                  {isEn ? "Work here" : "在此创建分支"}
                </button>
              </div>
            )}

            <div style={{ position: "relative", display: "flex", alignItems: "center" }}>
              <Search size={14} aria-hidden="true" style={{ position: "absolute", left: 10, color: "var(--text-muted)" }} />
              <input
                type="text"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder={isEn ? "Search branches…" : "搜索本地或远端分支…"}
                aria-label={isEn ? "Search branches" : "搜索分支"}
                autoFocus
                style={{ width: "100%", padding: "7px 10px 7px 30px", borderRadius: 8, border: "1px solid var(--border-subtle)", background: "var(--surface-base)", color: "var(--text-primary)", fontSize: 13 }}
              />
            </div>

            <div
              role="listbox"
              aria-label={isEn ? "Git branches" : "Git 分支列表"}
              style={{ maxHeight: 240, overflowY: "auto", display: "flex", flexDirection: "column", gap: 3 }}
            >
              {loading ? (
                <div style={{ padding: 12, fontSize: 12, color: "var(--text-muted)" }}>
                  {isEn ? "Loading branches…" : "正在读取分支列表…"}
                </div>
              ) : filteredBranches.length === 0 ? (
                <div style={{ padding: 12, fontSize: 12, color: "var(--text-muted)" }}>
                  {isEn ? "No matching branches." : "未找到匹配的分支。"}
                </div>
              ) : (
                filteredBranches.map((item) => {
                  const isCurrent = item === currentBranch;
                  const isWorktree = Boolean(worktreeByBranch[item]);
                  return (
                    <button
                      key={item}
                      type="button"
                      role="option"
                      aria-selected={isCurrent}
                      disabled={busy || isCurrent}
                      onClick={() => void handleSelectBranch(item)}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 8,
                        width: "100%",
                        padding: "7px 10px",
                        borderRadius: 7,
                        border: "1px solid transparent",
                        background: isCurrent ? "var(--surface-selected)" : "transparent",
                        color: "var(--text-primary)",
                        cursor: isCurrent ? "default" : "pointer",
                        fontSize: 13,
                        textAlign: "left",
                      }}
                    >
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        <GitBranch size={13} aria-hidden="true" />
                        <span>{item}</span>
                        {isWorktree && (
                          <small style={{ fontSize: 11, color: "var(--text-muted)" }}>
                            {isEn ? "(worktree)" : "（工作树）"}
                          </small>
                        )}
                      </span>
                      {isCurrent && <Check size={14} aria-hidden="true" />}
                    </button>
                  );
                })
              )}
            </div>

            <div style={{ borderTop: "1px solid var(--border-subtle)", paddingTop: 10, display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <button
                type="button"
                className="settings-action-button"
                data-git-open-create-branch="true"
                disabled={busy}
                onClick={() => {
                  setError("");
                  setNewBranchName(query.trim());
                  setMode("create");
                }}
              >
                <Plus size={14} aria-hidden="true" />
                <span>{isEn ? "Create and checkout new branch…" : "创建并检出新分支…"}</span>
              </button>
              <button type="button" className="settings-action-button" onClick={dismiss}>
                {isEn ? "Cancel" : "取消"}
              </button>
            </div>
          </div>
        )}

        {(mode === "create" || mode === "work-here") && (
          <form
            data-git-create-branch-dialog="true"
            style={{ display: "flex", flexDirection: "column", gap: 10 }}
            onSubmit={(event) => {
              event.preventDefault();
              void handleCreateBranch();
            }}
          >
            <p style={{ margin: 0, fontSize: 12, color: "var(--text-secondary)" }}>
              {mode === "work-here"
                ? (isEn
                    ? "Create a new local branch at the current detached HEAD commit so you can commit, push, and open a Pull Request."
                    : "在当前游离 HEAD 提交上新建并切换到本地分支，从而解锁提交、推送和创建 PR。")
                : (isEn
                    ? `Create a new branch from ${currentBranch || "current HEAD"} and check it out immediately.`
                    : `基于 ${currentBranch || "当前 HEAD"} 创建新分支并立即检出。`)}
            </p>
            <input
              type="text"
              value={newBranchName}
              onChange={(event) => {
                setNewBranchName(event.target.value);
                setError("");
              }}
              placeholder="codex/my-feature"
              aria-label={isEn ? "New branch name" : "新分支名称"}
              autoFocus
              disabled={busy}
              style={{ width: "100%", padding: "8px 10px", borderRadius: 8, border: "1px solid var(--border-subtle)", background: "var(--surface-base)", color: "var(--text-primary)", fontSize: 13 }}
            />
            {createValidationError && (
              <div role="alert" data-branch-validation-error="true" style={{ color: "var(--state-danger, #f87171)", fontSize: 12 }}>
                {createValidationError}
              </div>
            )}
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 4 }}>
              <button
                type="button"
                className="settings-action-button"
                disabled={busy}
                onClick={() => {
                  setError("");
                  setMode("switch");
                }}
              >
                {isEn ? "Back" : "返回"}
              </button>
              <button
                type="submit"
                className="settings-action-button"
                disabled={busy || !newBranchName.trim() || Boolean(createValidationError)}
              >
                <GitBranch size={14} aria-hidden="true" />
                <span>{mode === "work-here" ? (isEn ? "Work here" : "在此创建分支") : (isEn ? "Create & checkout" : "创建并检出")}</span>
              </button>
            </div>
          </form>
        )}

        {mode === "dirty-conflict" && (
          <div data-git-dirty-switch-dialog="true" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            <p style={{ margin: 0, fontSize: 12, color: "var(--text-secondary)" }}>
              {isEn
                ? `You have ${dirtyFiles.length} uncommitted file(s) (+${totalAdditions} / -${totalDeletions}) before switching to "${pendingTargetBranch}". Commit or stash them first.`
                : `切换到「${pendingTargetBranch}」前检测到 ${dirtyFiles.length} 个未提交文件（+${totalAdditions} / -${totalDeletions}），请先提交或贮藏后再切换。`}
            </p>
            <div
              data-git-dirty-file-list="true"
              style={{ maxHeight: 160, overflowY: "auto", border: "1px solid var(--border-subtle)", borderRadius: 8, padding: "6px 8px", display: "flex", flexDirection: "column", gap: 4 }}
            >
              {dirtyFiles.map((file) => (
                <div key={file.path} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, fontSize: 12 }}>
                  <code style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{file.path}</code>
                  <span style={{ flexShrink: 0, fontVariantNumeric: "tabular-nums" }}>
                    <span style={{ color: "var(--state-success, #4ade80)", marginRight: 6 }}>+{file.additions}</span>
                    <span style={{ color: "var(--state-danger, #f87171)" }}>-{file.deletions}</span>
                  </span>
                </div>
              ))}
            </div>
            <input
              type="text"
              value={commitMessage}
              onChange={(event) => setCommitMessage(event.target.value)}
              placeholder={isEn ? "Commit message…" : "填写提交说明…"}
              aria-label={isEn ? "Commit message before switching" : "切换前提交说明"}
              disabled={busy}
              style={{ width: "100%", padding: "7px 10px", borderRadius: 8, border: "1px solid var(--border-subtle)", background: "var(--surface-base)", color: "var(--text-primary)", fontSize: 12 }}
            />
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, flexWrap: "wrap" }}>
              <button type="button" className="settings-action-button" disabled={busy} onClick={() => setMode("switch")}>
                {isEn ? "Cancel" : "取消"}
              </button>
              <button type="button" className="settings-action-button" disabled={busy} onClick={() => void handleStashAndSwitch()}>
                {isEn ? "Stash & switch" : "贮藏并切换"}
              </button>
              <button
                type="button"
                className="settings-action-button"
                data-git-commit-and-switch="true"
                disabled={busy || !commitMessage.trim()}
                onClick={() => void handleCommitAndSwitch()}
              >
                <GitCommitHorizontal size={14} aria-hidden="true" />
                <span>{isEn ? "Commit and switch branch" : "提交并切换分支"}</span>
              </button>
            </div>
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}
