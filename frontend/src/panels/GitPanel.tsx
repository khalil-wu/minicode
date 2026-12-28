import { useI18n } from "../i18n";
import { useEffect, useMemo, useState } from "react";
import type { KeyboardEvent, MouseEvent } from "react";
import { ChevronRight, ExternalLink, GitBranch, GitCompare, RefreshCw, Trash2 } from "../lib/icons";
import { fileIcon } from "../lib/file-icons";
import { useAppStore } from "../stores";
import {
  fetchWorkspaceGitDiff,
  fetchWorkspaceGitStatus,
  fetchWorkspaceGitWorktree,
  removeWorkspaceGitWorktree,
  type WorkspaceGitWorktreeResponse,
} from "../protocol/workspace";
import { commandResultSucceeded, getWebSocketSender, sendClientCommandAwaitResult } from "../protocol/ws-outbox";
import { runWithGitBasedReviewBypass } from "../protocol/git-preferences";
import { pushToast } from "../overlays/ToastContainer";
import { branchDisplayName, workspaceDisplayName } from "../lib/workspace-display";
import { isAbsoluteWorkspacePath, normalizeWorkspacePath, normalizeWorkspaceRoot, workspaceFilePathsEqual, workspaceRootsEqual } from "../lib/workspace-path";
import { activateWorkspaceFolder } from "../workspace/open-workspace-folder";
import { captureWorkspaceGitRefreshOwner, isWorkspaceGitRefreshCurrent, type WorkspaceGitRefreshOwner } from "../lib/refresh-workspace-git-snapshot";
import { EmptyState } from "../components/EmptyState";
import { ContextMenu, type ContextMenuItem } from "../components/ContextMenu";
import { desktop, isDesktop, revealPath, runtime } from "../desktop/runtime";
import { isUntrustedWorkspaceError, WorkspaceTrustCard } from "../shell/WorkspaceTrustCard";
import "./GitPanel.css";
import { GitDelivery } from "./GitDelivery";
import type { EditorScmOpenRequest, EditorScmRequestWindow } from "./editor-scm-comparison";
import { resolveSourceScmMenu, sourceScmMenuLabel, type SourceScmContext, type SourceScmMenuAction } from "./source-scm-resource-menus";
import { openNativeScmMultiDiff } from "./native-scm-multi-diff-input";

interface GitStatus {
  is_git_repo?: boolean;
  branch: string;
  modified: string[];
  staged: string[];
  untracked: string[];
  error?: string;
}

interface GitFileRow {
  path: string;
  section: "staged" | "working" | "untracked";
  group: "已暂存" | "已修改" | "未跟踪";
  letter: "A" | "M" | "U";
  color: string;
}

type GitActionType = "diff.git_stage_file" | "diff.git_unstage_file" | "diff.git_revert_file"
  | "diff.git_stage_all" | "diff.git_unstage_all";
type GitMenuTarget = { kind: "resource"; file: GitFileRow } | { kind: "group"; section: "staged" | "working" };
const resourceCommands = new Set(["git.openChange", "git.openFile", "git.openFile2", "git.stage", "git.unstage", "git.clean", "git.revealInExplorer"]);
// cleanAll needs native tracked/all choice and Trash.
const groupCommands = new Set(["git.stageAll", "git.unstageAll", "git.viewChanges", "git.viewStagedChanges"]);
const osRevealCommands = ["git.revealFileInOS.mac", "git.revealFileInOS.linux", "git.revealFileInOS.windows"];

const scmActionIcon = (action: SourceScmMenuAction) => {
  const name = action.commandDefinition.icon?.match(/^\$\((.+)\)$/)?.[1];
  return name ? <span className={`mc-scm-codicon codicon codicon-${name}`} aria-hidden="true" /> : null;
};

const toFileRows = (status: GitStatus | null): GitFileRow[] => {
  if (!status) return [];
  return [
    ...status.staged.map((path) => ({ path, section: "staged" as const, group: "已暂存" as const, letter: "A" as const, color: "var(--state-success)" })),
    ...status.modified.map((path) => ({ path, section: "working" as const, group: "已修改" as const, letter: "M" as const, color: "var(--state-warning)" })),
    ...status.untracked.map((path) => ({ path, section: "untracked" as const, group: "未跟踪" as const, letter: "U" as const, color: "var(--state-success)" })),
  ];
};

const splitDisplayPath = (rawPath: string): { fileName: string; dirPath: string } => {
  const normalized = rawPath.replace(/\\/g, "/");
  const idx = normalized.lastIndexOf("/");
  if (idx < 0) return { fileName: rawPath, dirPath: "" };
  return { fileName: normalized.slice(idx + 1) || rawPath, dirPath: normalized.slice(0, idx) };
};

export const GitPanel = ({ onEditorOpened, active = true }: { onEditorOpened?: () => void; active?: boolean } = {}) => {
  const { t: tr } = useI18n();
  const workingDirectory = useAppStore((s) => s.workingDirectory);
  if (!workingDirectory) return <div className="h-full grid place-items-center p-4">
    <EmptyState icon={<GitBranch size={20} />} title={tr("尚未打开项目")} hint={tr("打开项目后查看 Git 变更与工作树。")} />
  </div>;
  return <WorkspaceGitPanel key={normalizeWorkspaceRoot(workingDirectory)} workingDirectory={workingDirectory} onEditorOpened={onEditorOpened} active={active} />;
};

const WorkspaceGitPanel = ({ workingDirectory, onEditorOpened, active }: { workingDirectory: string; onEditorOpened?: () => void; active: boolean }) => {
  const { t: tr, locale } = useI18n();
  const isEn = locale === "en-US";
  const isCode = useAppStore(s => s.appMode === "code");
  const activeBottomTab = useAppStore((s) => s.activeBottomTab);
  const workspaceGit = useAppStore((s) => s.workspaceGit);
  const gitOverviewVersion = useAppStore((s) =>
    workspaceRootsEqual(s.gitOverviewInvalidation.workspaceRoot, workingDirectory)
      ? s.gitOverviewInvalidation.version
      : 0,
  );
  const [status, setStatus] = useState<GitStatus | null>(null);
  const [worktree, setWorktree] = useState<WorkspaceGitWorktreeResponse | null>(null);
  const [selected, setSelected] = useState<GitFileRow | null>(null);
  const [loading, setLoading] = useState(false);
  const [repoError, setRepoError] = useState("");
  const [refreshVersion, setRefreshVersion] = useState(0);
  const [worktreeAction, setWorktreeAction] = useState("");
  const [rowActionPath, setRowActionPath] = useState("");
  const [contextMenu, setContextMenu] = useState<{ target: GitMenuTarget; position: { x: number; y: number }; anchor: HTMLElement; owner: WorkspaceGitRefreshOwner } | null>(null);
  const [stagedExpanded, setStagedExpanded] = useState(true);
  const [changesExpanded, setChangesExpanded] = useState(true);
  const [worktreesExpanded, setWorktreesExpanded] = useState(true);
  const [worktreesVisible, setWorktreesVisible] = useState(false);
  const [inlineDiff, setInlineDiff] = useState<{ path: string; section: GitFileRow["section"]; text: string; loading: boolean; error: string } | null>(null);
  const refresh = () => setRefreshVersion((version) => version + 1);

  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    const isCurrent = () => !cancelled && workspaceRootsEqual(workingDirectory, useAppStore.getState().workingDirectory);
    setLoading(true);
    setRepoError("");
    void Promise.all([
      fetchWorkspaceGitStatus(workingDirectory),
      fetchWorkspaceGitWorktree(workingDirectory),
    ]).then(([nextStatus, nextWorktree]) => {
      if (!isCurrent()) return;
      setStatus(nextStatus);
      setWorktree(nextWorktree);
      setSelected((file) => file && toFileRows(nextStatus).some((row) => row.section === file.section && workspaceFilePathsEqual(file.path, row.path, workingDirectory)) ? file : null);
    }).catch((error: unknown) => {
      if (!isCurrent()) return;
      setStatus(null);
      setWorktree(null);
      setSelected(null);
      setRepoError(error instanceof Error ? error.message : tr("无法读取 Git 仓库状态。"));
    }).finally(() => {
      if (isCurrent()) setLoading(false);
    });
    return () => { cancelled = true; };
  }, [workingDirectory, refreshVersion, gitOverviewVersion, activeBottomTab, active]);

  const fileRows = useMemo(() => toFileRows(status), [status]);
  const stagedRows = useMemo(() => fileRows.filter((row) => row.section === "staged"), [fileRows]);
  const workingRows = useMemo(() => fileRows.filter((row) => row.section !== "staged"), [fileRows]);
  const branch = branchDisplayName(status?.branch || workspaceGit?.branch) || tr("无分支");
  const openReview = (file: GitFileRow) => {
    setSelected(file);
    setInlineDiff((prev) => (prev && prev.section === file.section && workspaceFilePathsEqual(prev.path, file.path, workingDirectory) ? prev : null));
    const store = useAppStore.getState();
    if (store.appMode === "code") {
      const { fileName } = splitDisplayPath(file.path);
      const owner = captureWorkspaceGitRefreshOwner(workingDirectory);
      if (!isWorkspaceGitRefreshCurrent(owner)) return;
      const pendingDetail: EditorScmOpenRequest = {
        path: file.path,
        section: file.section,
        workspaceRoot: workingDirectory,
        timestamp: Date.now(),
        owner,
      };
      // Persist pending diff request before opening/mounting EditorPanel so lazy-mounted
      // EditorPanel consumes it reliably on mount even if the CustomEvent fires first.
      (window as EditorScmRequestWindow).__minicodePendingGitDiff = pendingDetail;
      if (store.rightPanelOpen && store.rightStackTab === "diff") {
        store.setRightPanelOpen(false);
      }
      store.openEditorFile(file.path, fileName, { exact: true, preview: true });
      window.dispatchEvent(new CustomEvent("editor:open-git-diff", {
        detail: pendingDetail,
      }));
      onEditorOpened?.();
      return;
    }
    store.openGitReview({
      path: file.path,
      section: file.section,
      workspaceRoot: workingDirectory,
      conversationId: store.conversationId,
    });
  };

  const loadInlineDiff = async (file: GitFileRow) => {
    const source: "staged" | "unstaged" = file.section === "staged" ? "staged" : "unstaged";
    setInlineDiff({ path: file.path, section: file.section, text: "", loading: true, error: "" });
    try {
      const response = await fetchWorkspaceGitDiff(workingDirectory, file.path, "", source);
      if (!workspaceRootsEqual(workingDirectory, useAppStore.getState().workingDirectory)) return;
      if (response?.error) {
        setInlineDiff({ path: file.path, section: file.section, text: "", loading: false, error: response.error });
        return;
      }
      const matchedFile = Array.isArray(response?.files)
        ? response.files.find((entry) => workspaceFilePathsEqual(entry.path, file.path, workingDirectory))
        : undefined;
      const diffText = Array.isArray(response?.files)
        ? (matchedFile?.patch ?? "")
        : (response?.diff ?? "");
      setInlineDiff({ path: file.path, section: file.section, text: diffText, loading: false, error: "" });
    } catch (reason) {
      if (!workspaceRootsEqual(workingDirectory, useAppStore.getState().workingDirectory)) return;
      setInlineDiff({
        path: file.path,
        section: file.section,
        text: "",
        loading: false,
        error: reason instanceof Error ? reason.message : (isEn ? "Failed to read Git diff." : "无法读取 Git 差异。"),
      });
    }
  };

  const resolveRemoteGitSnapshot = async (
    source: "staged" | "unstaged",
    conversationId: string,
    isCurrent: () => boolean,
  ) => {
    const pick = () => {
      if (!isCurrent()) return undefined;
      const current = useAppStore.getState();
      if (String(current.conversationId || "").trim() !== conversationId) return undefined;
      if (!workspaceRootsEqual(current.workingDirectory, workingDirectory)) return undefined;
      const candidate = source === "staged" ? current.gitChanges.stagedSnapshot : current.gitChanges.workingTreeSnapshot;
      if (
        candidate
        && candidate.conversationId === conversationId
        && candidate.source === source
        && workspaceRootsEqual(candidate.workspaceRoot, workingDirectory)
      ) {
        return candidate;
      }
      return undefined;
    };
    const existing = pick();
    if (existing) return existing;
    runWithGitBasedReviewBypass(() => useAppStore.getState().requestGitChanges());
    return new Promise<ReturnType<typeof pick>>((resolve) => {
      let settled = false;
      const finish = (snapshot: ReturnType<typeof pick>) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        unsubscribe();
        resolve(snapshot);
      };
      const unsubscribe = useAppStore.subscribe(() => {
        if (!isCurrent()) { finish(undefined); return; }
        const snapshot = pick();
        if (snapshot) finish(snapshot);
      });
      const timer = window.setTimeout(() => finish(pick()), 2500);
      const immediate = pick();
      if (immediate) finish(immediate);
    });
  };

  const runGitAction = async (
    type: GitActionType,
    target: { section: GitFileRow["section"]; path?: string },
  ) => {
    if (rowActionPath) return;
    const captured = captureWorkspaceGitRefreshOwner(workingDirectory);
    const sender = getWebSocketSender();
    const source: "staged" | "unstaged" = target.section === "staged" ? "staged" : "unstaged";
    const isRemoteExecutorUri = workingDirectory.startsWith("file:");
    let environment: { environmentId?: string; cwdUri?: string } | undefined;
    const isCurrent = () => {
      if (!isWorkspaceGitRefreshCurrent(captured) || getWebSocketSender() !== sender) return false;
      if (!environment) return true;
      const current = useAppStore.getState().gitChanges;
      const snapshot = source === "staged" ? current.stagedSnapshot : current.workingTreeSnapshot;
      return snapshot?.environmentId === environment.environmentId && snapshot?.cwdUri === environment.cwdUri;
    };
    if (!isCurrent()) return;
    setRowActionPath(`${target.section}:${target.path ?? "*"}`);
    let retired = false;
    const unsubscribe = useAppStore.subscribe(() => {
      if (!retired && !isCurrent()) { retired = true; setRowActionPath(""); unsubscribe(); }
    });
    try {
      if (type === "diff.git_revert_file") {
        const { showConfirm } = await import("../overlays/DialogService");
        if (!isCurrent()) return;
        const ok = await showConfirm({
          title: tr("放弃更改"),
          message: tr("确定放弃 {v0} 的本地更改吗？此操作无法撤销。", { v0: target.path ?? "" }),
          confirmLabel: tr("放弃"), cancelLabel: tr("取消"), danger: true,
        });
        if (!ok || !isCurrent()) return;
      }
      const activeConversationId = String(captured.conversationId || "").trim();
      let payload: Record<string, unknown>;
      if (isRemoteExecutorUri) {
        if (!activeConversationId) {
          throw new Error(isEn ? "Select a conversation bound to this remote workspace first." : "请先选择绑定此远端工作区的会话。");
        }
        const liveSnapshot = await resolveRemoteGitSnapshot(source, activeConversationId, isCurrent);
        if (!isCurrent()) return;
        if (!liveSnapshot) throw new Error(isEn ? "Failed to read the current Git changes." : "无法读取当前 Git 变更。");
        environment = { environmentId: liveSnapshot.environmentId, cwdUri: liveSnapshot.cwdUri };
        payload = {
          type,
          ...(target.path !== undefined ? { path: target.path } : {}),
          source,
          snapshot_generation: liveSnapshot.generation,
          conversation_id: activeConversationId,
          ...(liveSnapshot?.environmentId ? { environment_id: liveSnapshot.environmentId } : {}),
          ...(liveSnapshot?.cwdUri ? { cwd_uri: liveSnapshot.cwdUri } : {}),
          confirmed: type === "diff.git_revert_file" ? true : undefined,
          workspace: workingDirectory,
          workspace_root: workingDirectory,
        };
      } else {
        payload = {
          type,
          ...(target.path !== undefined ? { path: target.path } : {}),
          source,
          snapshot_generation: "standalone",
          confirmed: type === "diff.git_revert_file" ? true : undefined,
          workspace: workingDirectory,
          workspace_root: workingDirectory,
        };
      }
      if (!isCurrent()) return;
      const result = await sendClientCommandAwaitResult(payload as never, type, { silent: true, ...(sender ? { sender } : {}) });
      if (!isCurrent()) return;
      const envelope = result as typeof result & { conversation_id?: string; workspace_root?: string };
      const resultOwner = result.data?.conversation_id ?? envelope.conversation_id;
      const resultRoot = result.data?.workspace_root ?? envelope.workspace_root;
      if (resultOwner !== (isRemoteExecutorUri ? activeConversationId : "")
        || typeof resultRoot !== "string" || !workspaceRootsEqual(resultRoot, workingDirectory)
        || environment && (result.data?.environment_id !== environment.environmentId || result.data?.cwd_uri !== environment.cwdUri)) return;
      if (!commandResultSucceeded(result)) {
        throw new Error(result.message || tr("Git 操作失败"));
      }
      useAppStore.getState().invalidateGitOverview(workingDirectory);
      refresh();
    } catch (error) {
      if (isCurrent()) pushToast(error instanceof Error ? error.message : tr("Git 操作失败"), "error", 5000);
    } finally {
      unsubscribe();
      if (!retired) setRowActionPath("");
    }
  };

  const scmContext = (target: GitMenuTarget): SourceScmContext => {
    const section = target.kind === "resource" ? target.file.section : target.section;
    const platform = desktop()?.platformInfo?.platform ?? navigator.platform;
    return {
      scmProvider: "git",
      scmResourceGroup: section === "staged" ? "index" : "workingTree",
      remoteName: runtime()?.remoteHost?.id ?? (workingDirectory.startsWith("file:") ? "executor" : ""),
      isMac: /mac|darwin/i.test(platform), isWindows: /win/i.test(platform), isLinux: /linux/i.test(platform),
      operationInProgress: Boolean(rowActionPath),
      "config.git.untrackedChanges": "mixed",
      "config.git.showInlineOpenFileAction": true,
      "config.git.openDiffOnClick": true,
    };
  };
  const availableCommands = (target: GitMenuTarget) => {
    if (target.kind === "group") return isCode ? groupCommands : new Set(["git.stageAll", "git.unstageAll"]);
    const commands = new Set(resourceCommands);
    if (target.file.section === "untracked") commands.delete("git.clean");
    if (isDesktop()) osRevealCommands.forEach(command => commands.add(command));
    return commands;
  };
  const menuActions = (target: GitMenuTarget, placement: "context" | "inline") =>
    resolveSourceScmMenu(target.kind, scmContext(target), placement, availableCommands(target));
  const dispatchScmAction = (command: string, target: GitMenuTarget, owner?: WorkspaceGitRefreshOwner) => {
    if (owner && !isWorkspaceGitRefreshCurrent(owner)) return;
    if (!workspaceRootsEqual(workingDirectory, useAppStore.getState().workingDirectory)) return;
    if (target.kind === "group") {
      if (command === "git.stageAll") void runGitAction("diff.git_stage_all", target);
      if (command === "git.unstageAll") void runGitAction("diff.git_unstage_all", target);
      if (isCode && (command === "git.viewChanges" || command === "git.viewStagedChanges")) {
        const staged = target.section === "staged";
        openNativeScmMultiDiff(workingDirectory, staged ? "index" : "workingTree",
          `Git: ${staged ? isEn ? "Staged Changes" : "暂存的更改" : isEn ? "Changes" : "更改"}`,
          staged ? status?.staged.length ?? 0 : (status?.modified.length ?? 0) + (status?.untracked.length ?? 0), isEn);
        onEditorOpened?.();
      }
      return;
    }
    const file = target.file;
    const store = useAppStore.getState();
    const absolutePath = normalizeWorkspacePath(isAbsoluteWorkspacePath(file.path) ? file.path : `${workingDirectory}/${file.path}`);
    switch (command) {
      case "git.openChange": openReview(file); break;
      case "git.openFile":
      case "git.openFile2":
        store.openEditorFile(file.path, splitDisplayPath(file.path).fileName, { exact: true, preview: true });
        onEditorOpened?.();
        break;
      case "git.stage": void runGitAction("diff.git_stage_file", file); break;
      case "git.unstage": void runGitAction("diff.git_unstage_file", file); break;
      case "git.clean": void runGitAction("diff.git_revert_file", file); break;
      case "git.revealInExplorer":
        store.setEditorExplorerOpen(true);
        store.requestFileTreeReveal(absolutePath);
        break;
      case "git.revealFileInOS.mac":
      case "git.revealFileInOS.linux":
      case "git.revealFileInOS.windows": void revealPath(absolutePath); break;
    }
  };
  const openScmMenu = (target: GitMenuTarget, event: MouseEvent<HTMLElement> | KeyboardEvent<HTMLElement>) => {
    if ("key" in event && !(event.key === "ContextMenu" || event.key === "F10" && event.shiftKey)) return;
    event.preventDefault();
    event.stopPropagation();
    if (target.kind === "resource") setSelected(target.file);
    const anchor = event.currentTarget.querySelector<HTMLElement>(target.kind === "resource" ? ".mc-git-file-main" : ".mc-git-section-main") ?? event.currentTarget;
    const bounds = anchor.getBoundingClientRect();
    const position = "clientX" in event ? { x: event.clientX, y: event.clientY } : { x: bounds.left, y: bounds.bottom };
    setContextMenu({ target, position, anchor, owner: captureWorkspaceGitRefreshOwner(workingDirectory) });
  };
  const contextItems: ContextMenuItem[] = [];
  if (contextMenu) {
    let previousGroup: string | undefined;
    for (const action of menuActions(contextMenu.target, "context")) {
      if (previousGroup !== undefined && previousGroup !== action.menuGroup) contextItems.push({ separator: true, label: "" });
      contextItems.push({ id: action.command, label: sourceScmMenuLabel(action, isEn), disabled: !action.enabled,
        onClick: () => dispatchScmAction(action.command, contextMenu.target, contextMenu.owner) });
      previousGroup = action.menuGroup;
    }
  }

  const switchWorktree = async (path: string) => {
    setWorktreeAction(path);
    try {
      // The websocket activation also rebinds the conversation and its runtime.
      // The REST import endpoint only changes the process-wide default folder.
      await activateWorkspaceFolder(path);
    } finally {
      setWorktreeAction("");
    }
  };

  const removeWorktree = async (path: string, branchName?: string | null) => {
    const { showConfirm, showAlert } = await import("../overlays/DialogService");
    const ok = await showConfirm({
      title: tr("移除隔离工作区"),
      message: tr("确定移除 {v0}？", { v0: branchDisplayName(branchName) || workspaceDisplayName(path, tr("当前工作区")) }),
      confirmLabel: tr("移除"),
      danger: true,
    });
    if (!ok) return;
    if (!workspaceRootsEqual(workingDirectory, useAppStore.getState().workingDirectory)) return;
    setWorktreeAction(path);
    try {
      const result = await removeWorkspaceGitWorktree(workingDirectory, path);
      if (!result?.removed) {
        await showAlert({ title: tr("移除失败"), message: result?.error || tr("无法移除工作树。") });
      }
      if (workspaceRootsEqual(workingDirectory, useAppStore.getState().workingDirectory)) refresh();
    } catch (error: unknown) {
      await showAlert({ title: tr("移除失败"), message: error instanceof Error ? error.message : tr("无法移除工作树。") });
    } finally {
      setWorktreeAction("");
    }
  };

  if (!loading && status?.is_git_repo === false && !repoError) {
    return (
      <div className="h-full grid place-items-center p-4">
        <EmptyState
          icon={<GitBranch size={20} />}
          title={tr("当前文件夹未启用 Git")}
          hint={tr("可以继续使用文件编辑和聊天功能。")}
          action={<><button type="button" onClick={refresh}>{tr("刷新 Git 状态")}</button><GitDelivery workspaceRoot={workingDirectory} active={active} stagedCount={0} onChanged={refresh} refreshKey={refreshVersion + gitOverviewVersion} /></>}
        />
      </div>
    );
  }

  const untrustedError = isUntrustedWorkspaceError(repoError) || isUntrustedWorkspaceError(status?.error);

  if (untrustedError) {
    return (
      <div className="h-full overflow-auto">
        <WorkspaceTrustCard compact workspacePath={workingDirectory} onTrusted={refresh} />
      </div>
    );
  }

  return (
    <div className="mc-git-overview h-full grid min-h-0" data-workbench={isCode ? "code" : undefined} data-worktrees-visible={worktreesVisible || undefined} style={{ gridTemplateColumns: "minmax(220px, 320px) minmax(0, 1fr)" }}>
      <aside className="mc-git-sidebar-aside border-r overflow-auto p-2.5" style={{ borderColor: "var(--border-subtle)", fontSize: "var(--text-sm)" }}>
        {!isCode && <div className="mc-git-sidebar-header flex items-center gap-2 mb-1">
          <GitBranch size={15} color="var(--accent-primary)" />
          <span title={branch} className="flex-1 min-w-0 overflow-hidden truncate whitespace-nowrap font-mono" style={{ fontFamily: "var(--font-mono)", color: "var(--text-primary)" }}>
            {branch}
          </span>
          <button type="button" onClick={() => void refresh()} disabled={loading} title={tr("刷新 Git 状态")} aria-label={tr("刷新 Git 状态")} className="w-6 h-6 border rounded inline-flex items-center justify-center p-0 bg-transparent cursor-pointer" style={{ borderColor: "var(--border-subtle)", borderRadius: "var(--radius-sm)", color: "var(--text-muted)" }}>
            <RefreshCw size={14} />
          </button>
        </div>}

        {status?.error && (
          <div className="mc-git-error-banner"><GitErrorDetails message={status.error} /></div>
        )}
        {repoError && <div className="mc-git-error-banner"><GitErrorDetails message={repoError} /></div>}

        <GitDelivery workspaceRoot={workingDirectory} active={active} stagedCount={status?.staged.length ?? 0} onChanged={refresh} refreshKey={refreshVersion + gitOverviewVersion} onToggleWorktrees={() => setWorktreesVisible(value => !value)} />

        {fileRows.length === 0 ? (
          <div className="mc-git-section" data-git-section="changes">
            <SectionToggle
              label={tr("变更")}
              count={0}
              expanded={changesExpanded}
              onToggle={() => setChangesExpanded((prev) => !prev)}
            />
            {changesExpanded && (
              <div className="py-1 pb-2 px-1" style={{ color: "var(--text-muted)", fontSize: "var(--text-xs)" }}>
                {loading ? tr("正在加载…") : repoError ? tr("Git 状态不可用") : tr("工作树干净")}
              </div>
            )}
          </div>
        ) : (
          <>
            {stagedRows.length > 0 && (
              <div className="mc-git-section" data-git-section="staged">
                <SectionToggle
                  label={isEn ? "Staged Changes" : "已暂存"}
                  count={stagedRows.length}
                  expanded={stagedExpanded}
                  onToggle={() => setStagedExpanded((prev) => !prev)}
                  onContextMenu={event => openScmMenu({ kind: "group", section: "staged" }, event)}
                  onKeyDown={event => openScmMenu({ kind: "group", section: "staged" }, event)}
                  actions={menuActions({ kind: "group", section: "staged" }, "inline")}
                  onAction={command => dispatchScmAction(command, { kind: "group", section: "staged" })}
                />
                {stagedExpanded && (
                  <div className="mc-git-file-list">
                    {stagedRows.map((row) => (
                      <GitChangeRow
                        key={`staged:${row.path}`}
                        row={row}
                        selected={Boolean(selected && selected.section === row.section && workspaceFilePathsEqual(selected.path, row.path, workingDirectory))}
                        busy={Boolean(rowActionPath)}
                        onOpen={() => openReview(row)}
                        actions={menuActions({ kind: "resource", file: row }, "inline")}
                        onAction={command => dispatchScmAction(command, { kind: "resource", file: row })}
                        onContextMenu={event => openScmMenu({ kind: "resource", file: row }, event)}
                        onKeyDown={event => openScmMenu({ kind: "resource", file: row }, event)}
                      />
                    ))}
                  </div>
                )}
              </div>
            )}
            <div className="mc-git-section" data-git-section="changes">
              <SectionToggle
                label={isEn ? "Changes" : "更改"}
                count={workingRows.length}
                expanded={changesExpanded}
                onToggle={() => setChangesExpanded((prev) => !prev)}
                onContextMenu={event => openScmMenu({ kind: "group", section: "working" }, event)}
                onKeyDown={event => openScmMenu({ kind: "group", section: "working" }, event)}
                actions={workingRows.length ? menuActions({ kind: "group", section: "working" }, "inline") : []}
                onAction={command => dispatchScmAction(command, { kind: "group", section: "working" })}
              />
              {changesExpanded && (
                workingRows.length === 0 ? (
                  <div className="py-1 px-1" style={{ color: "var(--text-muted)", fontSize: "var(--text-xs)" }}>
                    {isEn ? "No unstaged changes" : "无未暂存更改"}
                  </div>
                ) : (
                  <div className="mc-git-file-list">
                    {workingRows.map((row) => (
                      <GitChangeRow
                        key={`${row.section}:${row.path}`}
                        row={row}
                        selected={Boolean(selected && selected.section === row.section && workspaceFilePathsEqual(selected.path, row.path, workingDirectory))}
                        busy={Boolean(rowActionPath)}
                        onOpen={() => openReview(row)}
                        actions={menuActions({ kind: "resource", file: row }, "inline")}
                        onAction={command => dispatchScmAction(command, { kind: "resource", file: row })}
                        onContextMenu={event => openScmMenu({ kind: "resource", file: row }, event)}
                        onKeyDown={event => openScmMenu({ kind: "resource", file: row }, event)}
                      />
                    ))}
                  </div>
                )
              )}
            </div>
          </>
        )}

        <div className="mc-git-section" data-git-section="worktrees">
          <SectionToggle
            label={tr("工作区")}
            count={worktree?.worktrees?.length ?? workspaceGit?.worktreeCount ?? 0}
            expanded={worktreesExpanded}
            onToggle={() => setWorktreesExpanded((prev) => !prev)}
          />
          {worktreesExpanded && (
            <>
              {worktree?.error && (
                <div className="mb-1.5 px-1" style={{ color: "var(--state-warning)", fontSize: "var(--text-xs)" }}>
                  {worktree.error}
                </div>
              )}
              {!repoError && worktree?.worktrees?.length ? (
                <div className="mc-git-worktree-list">
                  {worktree.worktrees.map((item) => (
                    <div
                      key={item.path}
                      title={`${item.path} · ${item.is_current ? tr("当前") : item.is_main ? tr("主工作区") : item.is_isolated ? tr("隔离") : tr("已连接")}`}
                      className="mc-git-worktree-row"
                      data-current={item.is_current ? "true" : undefined}
                    >
                      <span
                        className="mc-git-worktree-dot"
                        style={{ background: item.is_current ? "var(--accent-primary)" : "var(--text-muted)" }}
                        aria-hidden="true"
                      />
                      <span className="mc-git-worktree-branch">
                        {branchDisplayName(item.branch) || (item.is_detached ? tr("游离状态") : item.is_isolated ? tr("隔离任务") : tr("未知"))}
                      </span>
                      {item.commit && <span className="mc-git-worktree-commit">{item.commit}</span>}
                      <span className="mc-git-worktree-actions">
                        <button
                          type="button"
                          onClick={() => void switchWorktree(item.path)}
                          disabled={item.is_current || Boolean(worktreeAction)}
                          title={tr("切换工作区")}
                          aria-label={tr("切换工作区")}
                          className="mc-git-worktree-switch"
                        >
                          {item.is_current ? tr("当前") : tr("切换")}
                        </button>
                        {item.can_remove && (
                          <button
                            type="button"
                            onClick={() => void removeWorktree(item.path, item.branch)}
                            disabled={Boolean(worktreeAction)}
                            title={tr("移除隔离工作区")}
                            aria-label={tr("移除隔离工作区")}
                            className="mc-git-row-action"
                            style={{ color: "var(--state-danger)" }}
                          >
                            <Trash2 size={13} aria-hidden="true" />
                          </button>
                        )}
                      </span>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="py-1 px-1" style={{ color: "var(--text-muted)", fontSize: "var(--text-xs)" }}>
                  {repoError ? tr("工作区列表不可用。") : tr("没有检测到关联工作区。")}
                </div>
              )}
            </>
          )}
        </div>
      </aside>
      {contextMenu && contextItems.length > 0 && <ContextMenu
        items={contextItems}
        position={contextMenu.position}
        returnFocusTo={contextMenu.anchor}
        onClose={() => setContextMenu(null)}
        ariaLabel={isEn ? "Source Control" : "源代码管理"}
        className="mc-scm-resource-menu"
        focusFirst
      />}

      <main className="min-w-0 min-h-0 flex flex-col">
        <div
          className="flex items-center gap-2 border-b"
          style={{
            padding: "6px 10px",
            borderColor: "var(--border-subtle)",
            background: "var(--surface-page)",
            fontSize: "var(--text-xs)",
          }}
        >
          {selected ? <span className="mc-git-file-icon" aria-hidden="true">{fileIcon(splitDisplayPath(selected.path).fileName, { size: 15 })}</span> : <GitCompare size={14} color="var(--text-muted)" />}
          <span className="flex-1 min-w-0 overflow-hidden truncate whitespace-nowrap font-mono" style={{ color: "var(--text-secondary)", fontFamily: "var(--font-mono)" }}>
            {selected ? `${tr(selected.group)} · ${selected.path}` : tr("工作区审阅")}
          </span>
          {selected && (
            <button
              type="button"
              onClick={() => {
                useAppStore.getState().openEditorFile(selected.path, selected.path.split(/[/\\]/).pop(), { exact: true });
                onEditorOpened?.();
              }}
              title={tr("在编辑器中打开文件")}
              aria-label={tr("在编辑器中打开文件")}
              className="w-6 h-6 border rounded inline-flex items-center justify-center p-0 bg-transparent cursor-pointer" style={{ borderColor: "var(--border-subtle)", borderRadius: "var(--radius-sm)", color: "var(--text-muted)" }}
            >
              <ExternalLink size={14} />
            </button>
          )}
          {selected && (
            <button
              type="button"
              onClick={() => void loadInlineDiff(selected)}
              className="bg-transparent border rounded cursor-pointer"
              style={{ borderColor: "var(--border-subtle)", borderRadius: "var(--radius-sm)", color: "var(--text-secondary)", fontSize: "var(--text-xs)", padding: "2px 8px" }}
            >
              {isEn ? "Inline Diff" : "预览行内 Diff"}
            </button>
          )}
          {selected && (
            <button type="button" onClick={() => openReview(selected)} className="bg-transparent border rounded cursor-pointer" style={{ borderColor: "var(--border-subtle)", borderRadius: "var(--radius-sm)", color: "var(--text-muted)", fontSize: "var(--text-xs)", padding: "2px 8px" }}>
              {tr("返回审阅")}</button>
          )}
        </div>
        {selected && inlineDiff && workspaceFilePathsEqual(inlineDiff.path, selected.path, workingDirectory) ? (
          inlineDiff.loading ? (
            <div className="flex-1 min-h-0 grid place-items-center p-4" style={{ color: "var(--text-muted)", fontSize: "var(--text-xs)" }}>
              {tr("正在加载…")}
            </div>
          ) : inlineDiff.error ? (
            <div className="flex-1 min-h-0 p-4" role="alert" style={{ color: "var(--state-danger)", fontSize: "var(--text-xs)" }}>
              {inlineDiff.error}
            </div>
          ) : !inlineDiff.text.trim() ? (
            <div className="flex-1 min-h-0 grid place-items-center p-4" style={{ color: "var(--text-muted)", fontSize: "var(--text-xs)" }}>
              {isEn ? "No unified diff output for this file." : "当前文件暂无行内差异文本。"}
            </div>
          ) : (
            <div className="mc-git-inline-diff" data-testid="git-inline-diff-preview">
              {inlineDiff.text.split(/\r?\n/).map((line, index) => {
                const kind = line.startsWith("@@")
                  ? "hunk"
                  : line.startsWith("+++") || line.startsWith("---") || line.startsWith("diff ") || line.startsWith("index ")
                    ? "meta"
                    : line.startsWith("+")
                      ? "add"
                      : line.startsWith("-")
                        ? "del"
                        : "ctx";
                return (
                  <div key={index} className="mc-git-diff-line" data-kind={kind}>
                    {line || " "}
                  </div>
                );
              })}
            </div>
          )
        ) : (
          <div className="flex-1 min-h-0 grid place-items-center p-4">
            <EmptyState
              compact
              icon={<GitCompare size={20} />}
              title={selected ? tr("{v0}差异已在审阅中打开", { v0: selected.group }) : tr("选择文件开始审阅")}
              hint={tr("在审阅中查看真实行号、切换行内或分栏，并把代码行加入对话。")}
            />
          </div>
        )}
      </main>
    </div>
  );
};

const GitChangeRow = ({
  row,
  selected,
  busy,
  onOpen,
  actions,
  onAction,
  onContextMenu,
  onKeyDown,
}: {
  row: GitFileRow;
  selected: boolean;
  busy: boolean;
  onOpen: () => void;
  actions: SourceScmMenuAction[];
  onAction: (command: string) => void;
  onContextMenu: (event: MouseEvent<HTMLElement>) => void;
  onKeyDown: (event: KeyboardEvent<HTMLElement>) => void;
}) => {
  const { t: tr, locale } = useI18n();
  const isEn = locale === "en-US";
  const { fileName, dirPath } = splitDisplayPath(row.path);
  return (
    <div className="mc-git-file-row" data-selected={selected ? "true" : undefined} data-git-section={row.section}
      onContextMenu={onContextMenu} onKeyDown={onKeyDown}>
      <button
        type="button"
        className="mc-git-file-main"
        onClick={onOpen}
        aria-label={`${tr(row.group)} ${row.path}`}
        title={`${tr(row.group)}: ${row.path}`}
      >
        <span className="mc-git-file-icon" aria-hidden="true">
          {fileIcon(fileName, { size: 15 })}
        </span>
        <span className="mc-git-file-name">{fileName}</span>
        {dirPath && <span className="mc-git-file-dir">{dirPath}</span>}
      </button>
      <span className="mc-git-file-actions">
        {actions.map(action => (
          <button
            key={action.command}
            type="button"
            className="mc-git-row-action"
            data-source-command={action.command}
            disabled={!action.enabled}
            title={sourceScmMenuLabel(action, isEn)}
            aria-label={`${sourceScmMenuLabel(action, isEn)} ${row.path}`}
            onClick={(event) => {
              event.stopPropagation();
              onAction(action.command);
            }}
          >
            {scmActionIcon(action)}
          </button>
        ))}
      </span>
      <span className="mc-git-file-badge" style={{ color: row.color }} aria-hidden="true">
        {row.letter}
      </span>
    </div>
  );
};

const SectionToggle = ({
  label,
  count,
  expanded,
  onToggle,
  actions = [],
  onAction,
  onContextMenu,
  onKeyDown,
}: {
  label: string;
  count: number;
  expanded: boolean;
  onToggle: () => void;
  actions?: SourceScmMenuAction[];
  onAction?: (command: string) => void;
  onContextMenu?: (event: MouseEvent<HTMLElement>) => void;
  onKeyDown?: (event: KeyboardEvent<HTMLElement>) => void;
}) => {
  const { locale } = useI18n();
  return <div className="mc-git-section-header" onContextMenu={onContextMenu} onKeyDown={onKeyDown}>
    <button type="button" className="mc-git-section-main" aria-expanded={expanded} onClick={onToggle}>
      <span className="mc-git-section-chevron" data-expanded={expanded ? "true" : "false"} aria-hidden="true">
        <ChevronRight size={12} />
      </span>
      <span>{label}</span>
      <span className="mc-git-section-count">{count}</span>
    </button>
    {actions.length > 0 && <span className="mc-git-section-actions">
      {actions.map(action => <button key={action.command} type="button" className="mc-git-row-action"
        data-source-command={action.command} disabled={!action.enabled}
        title={sourceScmMenuLabel(action, locale === "en-US")} aria-label={sourceScmMenuLabel(action, locale === "en-US")}
        onClick={() => onAction?.(action.command)}>{scmActionIcon(action)}</button>)}
    </span>}
  </div>;
};

const GitErrorDetails = ({ message }: { message: string }) => {
  const { t: tr } = useI18n();
  return <div role="alert" className="mb-2.5" style={{ color: "var(--state-danger)", fontSize: "var(--text-xs)" }}>
  <div>{tr("无法读取 Git 状态。刷新后可以重新检查当前工作区。")}</div>
  <details style={{ marginTop: 5 }}><summary style={{ cursor: "pointer" }}>{tr("错误详情")}</summary><pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", margin: "6px 0", fontSize: "var(--text-xxs)" }}>{message}</pre></details>
</div>;
};
