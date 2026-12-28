import { useI18n } from "../i18n";
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { Check, GitBranch, GitCommitHorizontal, GitPullRequest, Sparkles, Upload } from "../lib/icons";
import type { GitBranchSwitcherMode } from "../overlays/GitBranchSwitcherModal";

const GitBranchSwitcherModal = lazy(() =>
  import("../overlays/GitBranchSwitcherModal").then((m) => ({ default: m.GitBranchSwitcherModal })),
);
import { computeGitHistoryGraph, GIT_GRAPH_PALETTE } from "./git-history-graph";
import { apiBase, authHeaders, errorMessageFromResponseText, fetchWithTimeout } from "../protocol/api";
import { appendWorkspaceOwner, workspaceFileOwner, workspaceRequestOwner, type WorkspaceRequestOwner } from "../protocol/workspace-owner";
import { showConfirm } from "../overlays/DialogService";
import { useAppStore } from "../stores";
import { openExternal } from "../desktop/runtime";
import { readLS, writeLS } from "../stores/shared-helpers";
import { safeJsonParse } from "../lib/safe-parse";
import { SelectMenu } from "../components/SelectMenu";
import { appendOutputLog } from "../lib/output-channels";
import type { GitPreferences } from "../protocol/git-preferences";
import { ContextMenu, type ContextMenuItem } from "../components/ContextMenu";
import { NativeScmInput } from "./NativeScmInput";
import { NativeScmActionButton } from "./NativeScmActionButton";
import { ScmHistoryPane, type ScmHistoryCommit, type ScmHistoryContext, type ScmHistoryAction, type ScmHistoryRef } from "./ScmHistoryPane";
import { nativeCodeInput, nativeCodePick } from "./NativeCodeQuickInput";
import { openNativeGitComparison, readNativeGitComparisonFiles, type NativeGitComparison } from "./native-git-comparison";
import { formatShortcutForDisplay } from "../lib/keyboard-shortcuts";
import { startCommitEditor } from "../protocol/commit-editor";

interface DeliveryStatus extends Partial<WorkspaceRequestOwner> {
  registration_id?: string;
  is_git_repo: boolean; branch: string; repo_root: string; remotes: string[]; upstream: string;
  commits: Array<{ hash: string; subject: string }>;
  stashes?: Array<{ ref: string; summary: string }>;
  detached: boolean; error?: string;
  rebase_in_progress?: boolean;
  cherry_pick_in_progress?: boolean;
  merge_in_progress?: boolean;
  ahead?: number; behind?: number;
  staged_count?: number; modified_count?: number; untracked_count?: number;
  conflicts?: string[]; has_changes?: boolean;
  upstream_remote?: string; upstream_branch?: string;
  github?: { eligible: boolean; host: string; available: boolean; authenticated: boolean | null; message: string; remote?: boolean };
  preferences: GitPreferences;
}

type GitDeliveryProps = { workspaceRoot: string; stagedCount: number; onChanged: () => void; refreshKey?: number; active?: boolean; onToggleWorktrees?: () => void };
type LoadedDelivery = { value: DeliveryStatus; owner: WorkspaceRequestOwner | undefined; conversationId: string | null; root: string };
export function GitDelivery(props: GitDeliveryProps) {
  return <GitDeliveryPanel key={props.workspaceRoot} {...props} />;
}
function GitDeliveryPanel({ workspaceRoot, stagedCount, onChanged, refreshKey = 0, active = true, onToggleWorktrees }: GitDeliveryProps) {
  const { t: tr, locale } = useI18n();
  const isCode = useAppStore(state => state.appMode === "code");
  const isEn = locale === "en-US";
  const [draft] = useState(() => safeJsonParse<Record<string, string>>(readLS("minicode.git.draft:" + workspaceRoot) ?? "{}", {}));
  const [status, setStatus] = useState<DeliveryStatus | null>(null);
  const [message, setMessage] = useState(draft.message ?? "");
  const [amend, setAmend] = useState(false);
  const [stashMessage, setStashMessage] = useState("");
  const [stashIncludeUntracked, setStashIncludeUntracked] = useState(false);
  const [tagName, setTagName] = useState("");
  const [tagMessage, setTagMessage] = useState("");
  const [rebaseTarget, setRebaseTarget] = useState("");
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyCommits, setHistoryCommits] = useState<ScmHistoryCommit[]>([]);
  const [historyTags, setHistoryTags] = useState<string[]>([]);
  const [historyHasMore, setHistoryHasMore] = useState(false);
  const [historyError, setHistoryError] = useState("");
  const [historyContext, setHistoryContext] = useState<ScmHistoryContext | null>(null);
  const [remote, setRemote] = useState(draft.remote ?? "");
  const [title, setTitle] = useState(draft.title ?? "");
  const [base, setBase] = useState(draft.base ?? "main");
  const [body, setBody] = useState(draft.body ?? "");
  useEffect(() => { writeLS("minicode.git.draft:" + workspaceRoot, JSON.stringify({ message, remote, title, base, body })); }, [workspaceRoot, message, remote, title, base, body]);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [feedback, setFeedback] = useState("");
  const [url, setUrl] = useState("");
  const [revision, setRevision] = useState(0);
  const [statusLoading, setStatusLoading] = useState(true);
  const [branchSwitcherMode, setBranchSwitcherMode] = useState<GitBranchSwitcherMode | null>(null);
  const commitTextareaRef = useRef<HTMLTextAreaElement>(null);
  const codeInputFocus = useRef<(() => void) | null>(null);
  const [codeMenu, setCodeMenu] = useState<{ anchor: HTMLElement; kind: "title" | "commit" } | null>(null);
  const conversationId = useAppStore((state) => state.conversationId);
  const loaded = useRef<LoadedDelivery | null>(null);
  const operation = useRef<AbortController | null>(null);
  const graphInput = useRef<AbortController | null>(null);
  const confirmingRef = useRef(false);
  const historyGraph = useMemo(() => computeGitHistoryGraph(historyCommits), [historyCommits]);
  const owns = (snapshot: LoadedDelivery) => Boolean(loaded.current
    && loaded.current.value.registration_id === snapshot.value.registration_id
    && loaded.current.value.environment_id === snapshot.value.environment_id
    && loaded.current.value.branch === snapshot.value.branch
    && useAppStore.getState().conversationId === snapshot.conversationId
    && useAppStore.getState().workingDirectory === snapshot.root);
  const endpoint = (owner?: WorkspaceRequestOwner) => {
    const url = new URL("/api/workspace/git/delivery", apiBase());
    url.searchParams.set("workspace_root", workspaceRoot); appendWorkspaceOwner(url, owner); return url;
  };
  useEffect(() => {
    loaded.current = null;
    confirmingRef.current = false;
    const controller = operation.current;
    operation.current = null;
    controller?.abort();
    graphInput.current?.abort(); graphInput.current = null;
    setStatus(null); setBusy(""); setError(""); setFeedback(""); setUrl("");
    setAmend(false); setStashMessage(""); setStashIncludeUntracked(false);
    setTagName(""); setTagMessage(""); setHistoryOpen(isCode); setHistoryLoading(false); setCodeMenu(null);
    setHistoryCommits([]); setHistoryTags([]); setHistoryHasMore(false); setHistoryError("");
    setHistoryContext(null);
    return () => {
      const current = operation.current;
      operation.current = null;
      current?.abort();
      graphInput.current?.abort(); graphInput.current = null;
    };
  }, [workspaceRoot, conversationId]);
  useEffect(() => {
    if (!active || !isCode) { graphInput.current?.abort(); graphInput.current = null; }
  }, [active, isCode]);
  useEffect(() => {
    const refreshPreferences = () => setRevision((value) => value + 1);
    const onOpenCommit = () => {
      if (!active) return;
      requestAnimationFrame(() => {
        commitTextareaRef.current?.scrollIntoView?.({ block: "nearest" });
        commitTextareaRef.current?.focus();
        codeInputFocus.current?.();
      });
    };
    const onCreateBranch = (event: Event) => {
      if (!active || event.defaultPrevented) return;
      event.preventDefault();
      setBranchSwitcherMode("create");
    };
    window.addEventListener("minicode-git-preferences-changed", refreshPreferences);
    window.addEventListener("git:open-commit", onOpenCommit);
    window.addEventListener("git:create-branch", onCreateBranch);
    return () => {
      window.removeEventListener("minicode-git-preferences-changed", refreshPreferences);
      window.removeEventListener("git:open-commit", onOpenCommit);
      window.removeEventListener("git:create-branch", onCreateBranch);
    };
  }, [active]);
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    setStatusLoading(true);
    const owner = workspaceRequestOwner();
    void fetchWithTimeout(endpoint(owner), { signal: controller.signal, headers: authHeaders() }).then(async (response) => {
      if (!response.ok) throw new Error(errorMessageFromResponseText(await response.text(), response.statusText));
      return response.json() as Promise<DeliveryStatus>;
    }).then((next) => { if (!controller.signal.aborted && useAppStore.getState().conversationId === conversationId && useAppStore.getState().workingDirectory === workspaceRoot) {
      const previous = loaded.current;
      loaded.current = { value: next, owner, conversationId, root: workspaceRoot };
      if (previous && !owns(previous)) {
        const current = operation.current;
        operation.current = null;
        current?.abort();
        setBusy("");
      }
      setStatus(next); setRemote((value) => next.remotes?.includes(value) ? value : next.remotes?.[0] ?? "");
    } })
      .catch((reason) => { if (!controller.signal.aborted) { setStatus(null); setError(String(reason)); } })
      .finally(() => { if (!controller.signal.aborted) setStatusLoading(false); });
    return () => controller.abort();
  }, [workspaceRoot, conversationId, revision, refreshKey, active]);
  const loadHistory = async (skipOffset = 0, append = false) => {
    const owner = workspaceRequestOwner();
    const targetRoot = workspaceRoot;
    const targetConv = conversationId;
    const url = new URL("/api/workspace/git/log", apiBase());
    url.searchParams.set("workspace_root", targetRoot);
    url.searchParams.set("limit", "20");
    url.searchParams.set("skip", String(skipOffset));
    appendWorkspaceOwner(url, owner);
    setHistoryLoading(true);
    setHistoryError("");
    try {
      const response = await fetchWithTimeout(url, { headers: authHeaders() });
      if (!response.ok) throw new Error(errorMessageFromResponseText(await response.text(), response.statusText));
      const payload = await response.json() as {
        is_git_repo?: boolean;
        commits?: ScmHistoryCommit[];
        has_more?: boolean;
        tags?: string[];
        history_context?: ScmHistoryContext;
      };
      if (useAppStore.getState().workingDirectory !== targetRoot || useAppStore.getState().conversationId !== targetConv) return;
      const incoming = Array.isArray(payload.commits) ? payload.commits : [];
      setHistoryCommits((prev) => (append ? [...prev, ...incoming] : incoming));
      setHistoryHasMore(Boolean(payload.has_more));
      setHistoryTags(Array.isArray(payload.tags) ? payload.tags : []);
      setHistoryContext(payload.history_context ?? null);
    } catch (reason) {
      if (useAppStore.getState().workingDirectory === targetRoot && useAppStore.getState().conversationId === targetConv) {
        setHistoryError(reason instanceof Error ? reason.message : String(reason));
      }
    } finally {
      setHistoryLoading(false);
    }
  };

  const run = async (
    action: string,
    extra?: { stashRef?: string; commitHash?: string; resetMode?: "soft" | "mixed"; amend?: boolean; stageAll?: boolean; message?: string; tagName?: string; rebaseTarget?: string; includeUntracked?: boolean; title?: string; base?: string; body?: string; branch?: string; remote?: string; forceBranch?: boolean; nativeGraph?: boolean },
  ) => {
    if (operation.current || confirmingRef.current) return;
    const snapshot = loaded.current;
    if (!snapshot) return;
    const branchAtClick = snapshot.value.branch ?? "";
    const forceWithLease = snapshot.value.preferences.always_force_push;
    const isAmend = action === "commit" && (extra?.amend ?? amend);
    const stashRef = extra?.stashRef ?? "";
    const commitHash = extra?.commitHash ?? "";
    const resetMode = extra?.resetMode ?? "soft";
    const isCreatePR = action === "draft_pr" || action === "create_pr";
    const actionTitle = extra?.title ?? title;
    const actionBase = extra?.base ?? base;
    const actionLabel = action === "push" ? tr("推送") : action === "draft_pr" ? tr("创建草稿 PR") : tr("创建 PR");
    confirmingRef.current = true;
    try {
      if (action === "push" || isCreatePR) {
        const confirmed = await showConfirm({ title: action === "push" ? tr("推送当前分支") : actionLabel,
          message: action === "push" ? forceWithLease ? tr("使用 --force-with-lease 将 {branch} 推送到 {remote}。", { branch: branchAtClick, remote }) : tr("将 {branch} 推送到 {remote}。", { branch: branchAtClick, remote })
            : action === "draft_pr" ? tr("从 {branch} 向 {base} 创建草稿 PR：{title}", { branch: branchAtClick, base: actionBase, title: "\n" + actionTitle }) : tr("从 {branch} 向 {base} 创建 PR：{title}", { branch: branchAtClick, base: actionBase, title: "\n" + actionTitle }),
          confirmLabel: actionLabel });
        if (!confirmed || !owns(snapshot)) return;
      } else if (isAmend && snapshot.value.upstream) {
        const confirmed = await showConfirm({
          title: tr("修订上次提交"),
          message: tr("修改已推送的提交会改写历史，推送时可能需要强制推送。"),
          confirmLabel: tr("修订上次提交"),
        });
        if (!confirmed || !owns(snapshot)) return;
      } else if (action === "stash_drop") {
        const confirmed = await showConfirm({
          title: tr("删除贮藏"),
          message: tr("确认永久删除贮藏 {ref}？", { ref: stashRef }),
          confirmLabel: tr("删除"),
        });
        if (!confirmed || !owns(snapshot)) return;
      } else if (action === "cherry_pick" && !extra?.nativeGraph) {
        const confirmed = await showConfirm({
          title: tr("确认 Cherry-pick"),
          message: commitHash,
          confirmLabel: tr("挑选提交 (Cherry-pick)"),
        });
        if (!confirmed || !owns(snapshot)) return;
      } else if (action === "reset") {
        const confirmed = await showConfirm({
          title: tr("确认软重置"),
          message: commitHash,
          confirmLabel: tr("软重置到此提交 (Reset --soft)"),
        });
        if (!confirmed || !owns(snapshot)) return;
      } else if (action === "rebase_start") {
        const targetRef = (extra?.rebaseTarget ?? rebaseTarget).trim();
        const confirmed = await showConfirm({
          title: tr("确认开始变基"),
          message: tr("将当前分支变基到 {target}（非交互模式）。", { target: targetRef }),
          confirmLabel: tr("开始变基"),
        });
        if (!confirmed || !owns(snapshot)) return;
      } else if (action === "rebase_abort") {
        const confirmed = await showConfirm({
          title: tr("确认中止变基"),
          message: tr("确认中止当前变基并恢复到变基前的分支状态？"),
          confirmLabel: tr("中止变基"),
        });
        if (!confirmed || !owns(snapshot)) return;
      }
    } finally {
      confirmingRef.current = false;
    }
    if (operation.current || !owns(snapshot)) return;
    const controller = operation.current = new AbortController();
    setBusy(action); setError(""); setFeedback("");
    try {
      const owner = snapshot.value.registration_id ? workspaceFileOwner(snapshot.value) : snapshot.owner;
      const resolvedMessage = extra?.message ?? (action === "stash_push"
        ? stashMessage
        : action === "tag_create"
          ? tagMessage
          : message);
      const payload = {
          action,
          message: resolvedMessage,
          remote: extra?.remote ?? remote,
          branch: extra?.branch ?? "",
          force_branch: Boolean(extra?.forceBranch),
          title: extra?.title ?? title,
          base: extra?.base ?? base,
          body: extra?.body ?? body,
          expected_branch: branchAtClick,
          expected_registration_id: snapshot.value.registration_id ?? "",
          force_with_lease: action === "push" && forceWithLease,
          amend: isAmend,
          stage_all: action === "commit" && Boolean(extra?.stageAll),
          stash_ref: stashRef,
          include_untracked: action === "stash_push" && (extra?.includeUntracked ?? stashIncludeUntracked),
          tag_name: action === "tag_create" || action === "tag_delete" ? (extra?.tagName ?? tagName).trim() : "",
          commit_hash: commitHash,
          reset_mode: resetMode,
          rebase_onto: action === "rebase_start" ? (extra?.rebaseTarget ?? rebaseTarget).trim() : "",
        };
      const request = () => fetchWithTimeout(endpoint(owner), { method: "POST", headers: authHeaders({ "content-type": "application/json" }), signal: controller.signal, body: JSON.stringify(payload) }, { timeoutMs: 130000 });
      let response = await request();
      if (action === "branch_delete" && response.status === 409 && !payload.force_branch) {
        const text = await response.text();
        const detail = safeJsonParse<{ detail?: { code?: string } }>(text, {}).detail;
        if (detail?.code !== "branch_not_fully_merged") throw new Error(errorMessageFromResponseText(text, response.statusText));
        const confirmed = await showConfirm({ title: isEn ? "Delete Branch" : "删除分支", message: isEn ? `The branch "${payload.branch}" is not fully merged. Delete anyway?` : `分支“${payload.branch}”未完全合并。仍要删除吗？`, confirmLabel: isEn ? "Delete Branch" : "删除分支" });
        if (!confirmed || !owns(snapshot) || controller.signal.aborted) return;
        payload.force_branch = true; response = await request();
      }
      if (!response.ok) throw new Error(errorMessageFromResponseText(await response.text(), response.statusText));
      const result = await response.json() as { message: string; url?: string };
      if (!owns(snapshot) || controller.signal.aborted) return;
      setFeedback(result.message || tr("操作完成")); setUrl(result.url ?? "");
      appendOutputLog("Git", "info", `${action}: ${result.message || "ok"}`);
      if (action === "commit") {
        setMessage(current => current === resolvedMessage ? "" : current);
        setAmend(false);
      } else if (action === "stash_push") {
        setStashMessage("");
      } else if (action === "tag_create") {
        setTagName("");
        setTagMessage("");
      } else if (action === "rebase_start" || action === "rebase_abort") {
        setRebaseTarget("");
      }
      if (historyOpen) {
        void loadHistory(0, false);
      }
      setRevision((value) => value + 1); onChanged();
    } catch (reason) {
      if (owns(snapshot) && !controller.signal.aborted) {
        const msg = reason instanceof Error ? reason.message : String(reason);
        appendOutputLog("Git", "error", `${action}: ${msg}`);
        setError(msg);
        if (
          action.startsWith("rebase_")
          || action === "cherry_pick"
          || action.startsWith("cherry_pick_")
          || action === "stash_apply"
          || action === "stash_pop"
        ) {
          setRevision((value) => value + 1);
          onChanged();
        }
      }
    }
    finally {
      if (operation.current === controller) {
        operation.current = null;
        setBusy("");
      }
    }
  };
  const graphAction = async (action: ScmHistoryAction, commit: ScmHistoryCommit, ref?: ScmHistoryRef) => {
    const snapshot = loaded.current;
    if (!snapshot || !owns(snapshot) || operation.current || confirmingRef.current || graphInput.current) return;
    const controller = graphInput.current = new AbortController();
    const current = () => !controller.signal.aborted && owns(snapshot) && useAppStore.getState().appMode === "code";
    const selectedName = commit.references?.[0]?.name ?? commit.short_hash;
    const owner = snapshot.value.registration_id ? workspaceFileOwner(snapshot.value) : snapshot.owner;
    try {
      if (action === "branch") {
        const branch = await nativeCodeInput({ placeHolder: isEn ? "Branch name" : "分支名称", prompt: isEn ? "Please provide a new branch name" : "请提供新的分支名称",
          validateInput: value => historyContext?.refs.some(ref => ref.id === `refs/heads/${value.trim()}`) ? isEn ? `Branch "${value.trim()}" already exists` : `分支“${value.trim()}”已存在` : undefined }, controller.signal);
        if (!branch || !current()) return;
        // Installed Git extension gp: branchWhitespaceChar defaults to '-'.
        const normalized = branch.trim().replace(/^-+/, "").replace(/^\.|\/\.|\.\.|~|\^|:|\/$|\.lock$|\.lock\/|\\|\*|\s|^\s*$|\.$|\[|\]$/g, "-");
        await run("branch", { branch: normalized, commitHash: commit.hash, nativeGraph: true });
      } else if (action === "tag_create") {
        const tag = await nativeCodeInput({ placeHolder: isEn ? "Tag name" : "标记名称", prompt: isEn ? "Please provide a tag name" : "请提供标记名称" }, controller.signal);
        if (!tag || !current()) return;
        const tagMessage = await nativeCodeInput({ placeHolder: isEn ? "Message" : "消息", prompt: isEn ? "Please provide a message to annotate the tag" : "请提供消息以注释标记" }, controller.signal);
        if (!current()) return;
        const normalized = tag.replace(/^\.|\/\.|\.\.|~|\^|:|\/$|\.lock$|\.lock\/|\\|\*|\s|^\s*$|\.$/g, "-");
        await run("tag_create", { tagName: normalized, message: tagMessage ?? "", commitHash: commit.hash, nativeGraph: true });
      } else if (action === "compare_ref" || action === "compare_remote" || action === "compare_base" || action === "open_changes") {
        let target = action === "compare_remote" ? historyContext?.remote : action === "compare_base" ? historyContext?.base : undefined;
        if (action === "compare_ref") {
          const picks = (historyContext?.refs ?? []).map(ref => ({ ...ref, label: ref.name, description: ref.revision.slice(0, 7) }));
          target = await nativeCodePick(picks, isEn ? "Select a reference to compare with" : "选择要比较的引用", controller.signal);
        }
        if (!current() || action !== "open_changes" && !target) return;
        const comparison: NativeGitComparison = { source: action === "open_changes" ? "commit" : "refs", workspaceRoot: snapshot.root, conversationId: snapshot.conversationId,
          owner, commitHash: commit.hash, baseRef: target?.revision, title: target ? `${target.name} ↔ ${selectedName}` : `${selectedName} · ${commit.subject}` };
        const files = await readNativeGitComparisonFiles(comparison, controller.signal);
        if (!current()) return;
        if (!files.length && target) {
          setFeedback(isEn ? `There are no changes between "${target.name}" and "${selectedName}".` : `“${target.name}”与“${selectedName}”之间没有更改。`);
          return;
        }
        openNativeGitComparison({ ...comparison, files });
      } else if (action === "branch_delete" && ref) {
        if (ref.id === historyContext?.current?.id || ref.id === historyContext?.remote?.id) {
          setFeedback(isEn ? ref.id === historyContext.current?.id ? "The active branch cannot be deleted." : "The remote branch of the active branch cannot be deleted." : ref.id === historyContext.current?.id ? "无法删除活动分支。" : "无法删除活动分支的远程分支。"); return;
        }
        const slash = ref.category === "remote branches" ? ref.name.indexOf("/") : -1;
        await run("branch_delete", { branch: slash >= 0 ? ref.name.slice(slash + 1) : ref.name, remote: slash >= 0 ? ref.name.slice(0, slash) : "", nativeGraph: true });
      } else if (action === "tag_delete" && ref) {
        await run("tag_delete", { tagName: ref.name, nativeGraph: true });
      } else if (action === "checkout_ref" && ref) {
        await run("checkout_ref", { branch: ref.id, nativeGraph: true });
      } else if (action === "checkout_detached" || action === "cherry_pick") {
        await run(action, { commitHash: commit.hash, nativeGraph: true });
      }
    } catch (reason) { if (current()) setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { if (graphInput.current === controller) graphInput.current = null; controller.abort(); }
  };
  const generate = async (kind: "commit" | "pull_request") => {
    if (operation.current || confirmingRef.current) return;
    const snapshot = loaded.current;
    if (!snapshot || !owns(snapshot)) return;
    const controller = operation.current = new AbortController();
    const originalMessage = message;
    setBusy("generate_" + kind); setError(""); setFeedback("");
    try {
      const owner = snapshot.value.registration_id ? workspaceFileOwner(snapshot.value) : snapshot.owner;
      const url = endpoint(owner); url.pathname = "/api/workspace/git/generate-message";
      const response = await fetchWithTimeout(url, { method: "POST", headers: authHeaders({ "content-type": "application/json" }), signal: controller.signal,
        body: JSON.stringify({ kind, message: originalMessage, base, expected_branch: snapshot.value.branch,
          expected_registration_id: snapshot.value.registration_id ?? "" }) }, { timeoutMs: 60000 });
      if (!response.ok) throw new Error(errorMessageFromResponseText(await response.text(), response.statusText));
      const result = await response.json() as { message: string; title: string; body: string };
      if (!owns(snapshot) || controller.signal.aborted) return;
      if (kind === "commit") setMessage((current) => !current.trim() || current === originalMessage ? result.message : current);
      else {
        setTitle((current) => current.trim() ? current : result.title);
        setBody((current) => current.trim() ? current : result.body);
      }
    } catch (reason) {
      if (owns(snapshot) && !controller.signal.aborted) {
        const msg = reason instanceof Error ? reason.message : String(reason);
        appendOutputLog("Git", "error", `generate ${kind}: ${msg}`);
        setError(msg);
      }
    }
    finally {
      if (operation.current === controller) {
        operation.current = null;
        setBusy("");
      }
    }
  };
  const github = status?.github;
  const draftPR = status ? status.preferences.create_draft_pull_requests : true;
  const createPRLabel = draftPR ? tr("创建草稿 PR") : tr("创建 PR");
  const githubReady = !statusLoading && Boolean(github?.eligible && github.available && github.authenticated === true);
  const githubReason = statusLoading ? tr("正在读取 GitHub 连接状态…") : !github ? tr("GitHub 连接状态待确认。")
    : github.remote ? github.message || tr("GitHub 连接状态待确认。")
    : !github.eligible ? github.message || tr("当前仓库未关联 GitHub 远端。")
    : !github.available ? tr("安装 GitHub CLI (gh) 以创建 PR")
    : github.authenticated === false ? tr("验证 GitHub CLI：运行“gh auth login”")
    : github.authenticated !== true ? tr("无法确认 GitHub 连接，请刷新 Git 状态。") : "";

  useEffect(() => {
    if (isCode && active && historyOpen && status?.is_git_repo) void loadHistory(0, false);
  }, [isCode, active, historyOpen, status?.is_git_repo, refreshKey]);

  const commit = async (amendCommit = false) => {
    const snapshot = loaded.current;
    if (!snapshot || !owns(snapshot) || busy || confirmingRef.current) return;
    let stageAll = false;
    if (!stagedCount && !amendCommit && snapshot.value.has_changes) {
      confirmingRef.current = true;
      try {
        stageAll = await showConfirm({ title: isEn ? "Commit" : "提交", message: isEn
          ? "There are no staged changes to commit. Would you like to stage all your changes and commit them directly?"
          : "没有要提交的暂存更改。是否暂存所有更改并直接提交？", confirmLabel: isEn ? "Yes" : "是" });
      } finally { confirmingRef.current = false; }
      if (!stageAll || !owns(snapshot)) return;
    }
    if (!message.trim() && !amendCommit) {
      setBusy("commit"); setError("");
      try {
        await startCommitEditor(workspaceRoot, snapshot.value.registration_id ? workspaceFileOwner(snapshot.value) : snapshot.owner,
          { expected_branch: snapshot.value.branch, expected_registration_id: snapshot.value.registration_id ?? "", stage_all: stageAll },
          () => { useAppStore.getState().invalidateGitOverview(workspaceRoot); setRevision(value => value + 1); onChanged(); });
      } catch (reason) { if (owns(snapshot)) setError(reason instanceof Error ? reason.message : String(reason)); }
      finally { setBusy(""); }
      return;
    }
    void run("commit", { amend: amendCommit, stageAll });
  };
  const promptAction = async (action: "stash_push" | "tag_create" | "rebase_start") => {
    const snapshot = loaded.current;
    if (!snapshot || !owns(snapshot)) return;
    const { showPrompt } = await import("../overlays/DialogService");
    const value = await showPrompt({ title: action === "stash_push" ? tr("贮藏更改") : action === "tag_create" ? tr("创建标签") : tr("开始变基"),
      message: action === "stash_push" ? tr("贮藏说明") : action === "tag_create" ? tr("标签名称") : tr("变基目标分支或提交"), allowEmpty: action === "stash_push" });
    if (value === null || !owns(snapshot)) return;
    void run(action, action === "tag_create" ? { tagName: value } : action === "rebase_start" ? { rebaseTarget: value } : { message: value });
  };
  const commitItems: ContextMenuItem[] = [
    { label: isEn ? "Commit" : "提交", disabled: Boolean(busy) || !(stagedCount || status?.has_changes), onClick: () => void commit() },
    { label: isEn ? "Commit (Amend)" : tr("修订上次提交"), disabled: Boolean(busy) || !status?.commits?.length, onClick: () => commit(true) },
  ];
  const createPullRequest = async () => {
    const snapshot = loaded.current;
    if (!snapshot || !owns(snapshot) || !githubReady) return;
    const { showPrompt } = await import("../overlays/DialogService");
    const nextTitle = await showPrompt({ title: createPRLabel, message: tr("PR 标题"), defaultValue: title });
    if (nextTitle === null || !owns(snapshot)) return;
    const nextBase = await showPrompt({ title: createPRLabel, message: tr("PR 目标分支"), defaultValue: base });
    if (nextBase === null || !owns(snapshot)) return;
    setTitle(nextTitle); setBase(nextBase);
    void run(draftPR ? "draft_pr" : "create_pr", { title: nextTitle, base: nextBase, body });
  };
  const titleItems: ContextMenuItem[] = [
    { label: isEn ? "Commit" : "提交", submenu: commitItems },
    { label: isEn ? "Pull, Push" : "拉取、推送", submenu: [
      { label: isEn ? "Pull" : "拉取", disabled: Boolean(busy) || !status?.upstream, onClick: () => void run("pull") },
      { label: isEn ? "Push" : tr("推送"), disabled: Boolean(busy) || !remote || status?.detached, onClick: () => void run("push") },
      { label: isEn ? "Sync" : "同步", disabled: Boolean(busy) || !status?.upstream || status?.detached, onClick: () => void run("sync") },
      { label: isEn ? "Publish Branch" : "发布分支", disabled: Boolean(busy) || !remote || status?.detached || Boolean(status?.upstream), onClick: () => void run("publish") },
    ] },
    { label: isEn ? "Branch" : "分支", submenu: [
      { label: isEn ? "Checkout to…" : "签出到…", onClick: () => setBranchSwitcherMode("switch") },
      { label: isEn ? "Create Branch…" : "新建分支…", onClick: () => setBranchSwitcherMode("create") },
      { label: isEn ? "Rebase Branch…" : tr("开始变基"), disabled: Boolean(busy), onClick: () => void promptAction("rebase_start") },
      ...(status?.rebase_in_progress ? [
        { label: tr("继续变基"), onClick: () => void run("rebase_continue") },
        { label: tr("跳过当前提交"), onClick: () => void run("rebase_skip") },
        { label: tr("中止变基"), onClick: () => void run("rebase_abort") },
      ] : []),
    ] },
    { label: tr("贮藏"), submenu: [
      { label: tr("贮藏更改"), disabled: Boolean(busy), onClick: () => void promptAction("stash_push") },
      ...(status?.stashes ?? []).map(stash => ({ label: `${stash.ref}: ${stash.summary}`, submenu: [
        { label: tr("应用"), onClick: () => void run("stash_apply", { stashRef: stash.ref }) },
        { label: tr("弹出"), onClick: () => void run("stash_pop", { stashRef: stash.ref }) },
        { label: tr("删除"), onClick: () => void run("stash_drop", { stashRef: stash.ref }) },
      ] })),
    ] },
    { label: isEn ? "Tags" : "标签", submenu: [{ label: tr("创建标签"), disabled: Boolean(busy), onClick: () => void promptAction("tag_create") }] },
    ...(onToggleWorktrees ? [{ label: isEn ? "Worktrees" : "工作树", onClick: onToggleWorktrees }] : []),
    { label: isEn ? "Remotes" : "远端", submenu: (status?.remotes ?? []).map(name => ({ label: name, checked: remote === name, checkType: "radio" as const, onClick: () => setRemote(name) })) },
    { label: createPRLabel, disabled: Boolean(busy) || !githubReady || status?.detached, tooltip: githubReason, onClick: () => void createPullRequest() },
    { label: isEn ? "Generate Commit Message" : tr("生成提交说明"), disabled: Boolean(busy), onClick: () => void generate("commit") },
  ];
  const changes = status?.has_changes ?? stagedCount > 0;
  const continueAction = status?.rebase_in_progress ? "rebase_continue" : status?.cherry_pick_in_progress ? "cherry_pick_continue" : status?.merge_in_progress ? "merge_continue" : null;
  const primaryAction = continueAction ?? (changes ? "commit" : !status?.upstream && status?.remotes?.length && !status.detached ? "publish" : status?.upstream && ((status.ahead ?? 0) > 0 || (status.behind ?? 0) > 0) ? "sync" : "commit");
  const primaryLabel = continueAction ? isEn ? "Continue" : "继续" : primaryAction === "publish" ? isEn ? "Publish Branch" : "发布分支"
    : primaryAction === "sync" ? `${isEn ? "Sync Changes" : "同步更改"} ${status?.behind ?? 0}↓ ${status?.ahead ?? 0}↑` : isEn ? "Commit" : "提交";
  const primaryDisabled = !status || statusLoading || Boolean(busy) || Boolean(status.conflicts?.length)
    || (primaryAction === "commit" && !changes && !amend);
  if (isCode && status?.is_git_repo !== false) return <section className="mc-git-delivery mc-scm-native" aria-label={isEn ? "Source Control" : "源代码管理"}>
    <div className="mc-scm-title"><span>{isEn ? "Source Control" : "源代码管理"}</span><div>
      <button type="button" aria-label={isEn ? "Commit" : "提交"} title={isEn ? "Commit" : "提交"} disabled={primaryDisabled} onClick={() => commit()}><span className="mc-scm-codicon" aria-hidden="true">{"\ueab2"}</span></button>
      <button type="button" aria-label={tr("刷新 Git 状态")} title={tr("刷新 Git 状态")} disabled={statusLoading} onClick={() => { setRevision(value => value + 1); onChanged(); }}><span className="mc-scm-codicon" aria-hidden="true">{"\uea89"}</span></button>
      <button type="button" aria-label={isEn ? "More Actions" : "更多操作"} title={isEn ? "More Actions" : "更多操作"} aria-haspopup="menu" onClick={event => setCodeMenu({ anchor: event.currentTarget, kind: "title" })}><span className="mc-scm-codicon" aria-hidden="true">{"\uea7c"}</span></button>
    </div></div>
    <div className="mc-git-commit-box mc-scm-native-input"><NativeScmInput workspaceRoot={workspaceRoot} value={message} label={tr("提交说明")}
      placeholder={isEn ? `Message (${formatShortcutForDisplay("Mod+Enter")} to commit)` : `提交说明（${formatShortcutForDisplay("Mod+Enter")} 提交）`}
      disabled={Boolean(busy)} onChange={setMessage} onAccept={() => commit()} onReady={focus => { codeInputFocus.current = focus; }} /></div>
    <NativeScmActionButton label={busy ? isEn ? "Working…" : "正在处理…" : primaryLabel} disabled={primaryDisabled}
      onClick={() => primaryAction === "commit" ? commit() : void run(primaryAction)} onMenu={anchor => setCodeMenu({ anchor, kind: "commit" })} menuLabel={isEn ? "Commit Actions" : "提交操作"} />
    {error && <p role="alert">{error}</p>}{feedback && <p role="status">{feedback}</p>}
    <ScmHistoryPane commits={historyCommits} context={historyContext} expanded={historyOpen} loading={historyLoading} error={historyError} hasMore={historyHasMore} busy={Boolean(busy)} isEn={isEn}
      onToggle={() => setHistoryOpen(value => !value)} onLoadMore={() => void loadHistory(historyCommits.length, true)} onRefresh={() => void loadHistory(0, false)}
      onAction={(action, commit, ref) => void graphAction(action, commit, ref)} />
    {codeMenu && <ContextMenu anchor={codeMenu.anchor} position={{ x: codeMenu.anchor.getBoundingClientRect().right, y: codeMenu.anchor.getBoundingClientRect().bottom }} onClose={() => setCodeMenu(null)}
      className="mc-editor-menu-surface" items={codeMenu.kind === "title" ? titleItems : commitItems} />}
    {branchSwitcherMode && <Suspense fallback={null}><GitBranchSwitcherModal workspaceRoot={workspaceRoot} initialMode={branchSwitcherMode} onClose={() => setBranchSwitcherMode(null)} onChanged={() => { setRevision(value => value + 1); onChanged(); }} /></Suspense>}
  </section>;
  return <section className="mc-git-delivery" aria-label={tr("Git 交付")}>
    {status?.is_git_repo === false ? <button type="button" disabled={Boolean(busy)} onClick={() => void run("init")}><GitBranch size={14} />{tr("初始化 Git 仓库")}</button> : <>
      <div className="mc-git-commit-box">
        <textarea
          ref={commitTextareaRef}
          aria-label={tr("提交说明")}
          placeholder={locale === "en-US" ? "Message (⌘Enter to commit)…" : "提交说明（⌘Enter 提交）…"}
          rows={3}
          value={message}
          onChange={(event) => setMessage(event.target.value)}
          onKeyDown={(event) => {
            if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
              const canSubmit = amend
                ? Boolean(status && status.commits.length && !busy)
                : Boolean(status && message.trim() && stagedCount && !busy);
              if (canSubmit) {
                event.preventDefault();
                void run("commit");
              }
            }
          }}
          disabled={Boolean(busy) && busy !== "generate_commit"}
        />
        <button
          type="button"
          className="mc-git-generate-inline"
          aria-label={busy === "generate_commit" ? tr("生成中…") : tr("生成提交说明")}
          title={busy === "generate_commit" ? tr("生成中…") : tr("生成提交说明")}
          disabled={!status || !stagedCount || Boolean(busy)}
          onClick={() => void generate("commit")}
        >
          <Sparkles size={13} aria-hidden="true" />
        </button>
      </div>
      <label className="mc-git-delivery-toggle">
        <input
          type="checkbox"
          checked={amend}
          disabled={!status?.commits?.length || Boolean(busy)}
          onChange={(event) => setAmend(event.target.checked)}
        />
        {tr("修订上次提交 (--amend)")}
      </label>
      <button
        type="button"
        className="mc-git-commit-primary"
        disabled={
          amend
            ? !status || !status.commits.length || Boolean(busy)
            : !status || !message.trim() || !stagedCount || Boolean(busy)
        }
        onClick={() => void run("commit")}
      >
        <GitCommitHorizontal size={14} />
        {busy === "commit" ? tr("提交中…") : amend ? tr("修订上次提交") : tr("提交已暂存的 {count} 个文件", { count: stagedCount })}
      </button>
      <details><summary>{tr("分支与推送")}</summary><small>{status?.repo_root}<br />{status?.upstream ? tr("跟踪 {branch}", { branch: status.upstream }) : tr("尚未设置跟踪分支")}</small>
        {status?.detached && (
          <div className="mc-git-detached-callout" data-git-detached-work-here="true" style={{ padding: "8px 10px", borderRadius: 8, border: "1px solid var(--accent-primary)", background: "var(--surface-soft)", marginBottom: 8, display: "flex", flexDirection: "column", gap: 6 }}>
            <div style={{ fontSize: 12, fontWeight: 600 }}>
              {locale === "en-US" ? "Detached HEAD (Worktree)" : "当前处于游离 HEAD（Worktree）"}
            </div>
            <div style={{ fontSize: 12, color: "var(--text-secondary)" }}>
              {locale === "en-US"
                ? "Create a branch here to unlock Push and Pull Request actions."
                : "在此创建并切换本地分支后即可解锁推送与创建 PR。"}
            </div>
            <div className="mc-git-delivery-row">
              <button
                type="button"
                data-git-work-here-submit="true"
                disabled={!status || Boolean(busy)}
                onClick={() => setBranchSwitcherMode("work-here")}
              >
                <GitBranch size={13} />
                {locale === "en-US" ? "Work here…" : "在此创建分支…"}
              </button>
            </div>
          </div>
        )}
        <div className="mc-git-delivery-row">
          <button
            type="button"
            data-git-open-branch-switcher="true"
            disabled={!status || Boolean(busy)}
            onClick={() => setBranchSwitcherMode("switch")}
          >
            <GitBranch size={13} />
            {locale === "en-US" ? "Switch / create branch…" : "切换 / 新建分支…"}
          </button>
        </div>
        <div className="mc-git-delivery-row"><SelectMenu popoverClassName="mc-editor-select-popover" ariaLabel={tr("推送远端")} value={remote} onValueChange={setRemote} disabled={Boolean(busy) || !status?.remotes?.length} style={{ flex: 1, minWidth: 0 }}>{!status?.remotes?.length && <option value="">{tr("没有远端")}</option>}{status?.remotes?.map((item) => <option key={item} value={item}>{item}</option>)}</SelectMenu>
          <button type="button" disabled={!remote || Boolean(busy) || status?.detached} onClick={() => void run("push")}><Upload size={13} />{tr("推送")}</button></div>
      </details>
      {status?.cherry_pick_in_progress && (
        <details open>
          <summary>{locale === "en-US" ? "Cherry-pick (in progress)" : "Cherry-pick（进行中）"}</summary>
          <div className="mc-git-delivery-row">
            <button type="button" disabled={Boolean(busy)} onClick={() => void run("cherry_pick_continue")}>
              {locale === "en-US" ? "Continue cherry-pick" : "继续 Cherry-pick"}
            </button>
            <button type="button" disabled={Boolean(busy)} onClick={() => void run("cherry_pick_abort")}>
              {locale === "en-US" ? "Abort cherry-pick" : "中止 Cherry-pick"}
            </button>
          </div>
        </details>
      )}
      <details open={Boolean(status?.rebase_in_progress)}>
        <summary>{status?.rebase_in_progress ? tr("变基（进行中）") : tr("变基（Rebase）")}</summary>
        {status?.rebase_in_progress ? (
          <div className="mc-git-delivery-row">
            <button type="button" disabled={Boolean(busy)} onClick={() => void run("rebase_continue")}>{tr("继续变基")}</button>
            <button type="button" disabled={Boolean(busy)} onClick={() => void run("rebase_skip")}>{tr("跳过当前提交")}</button>
            <button type="button" disabled={Boolean(busy)} onClick={() => void run("rebase_abort")}>{tr("中止变基")}</button>
          </div>
        ) : (
          <div className="mc-git-delivery-row">
            <input
              aria-label={tr("变基目标分支或提交")}
              placeholder={tr("目标分支（例如 origin/main）")}
              value={rebaseTarget}
              disabled={!status || Boolean(busy)}
              onChange={(event) => setRebaseTarget(event.target.value)}
            />
            <button type="button" disabled={!status || !rebaseTarget.trim() || Boolean(busy)} onClick={() => void run("rebase_start")}>{tr("开始变基")}</button>
          </div>
        )}
      </details>
      <details>
        <summary>{status?.stashes?.length ? tr("贮藏（{count}）", { count: status.stashes.length }) : tr("贮藏")}</summary>
        <input aria-label={tr("贮藏说明")} placeholder={tr("贮藏说明…")} value={stashMessage} disabled={!status || Boolean(busy)} onChange={(event) => setStashMessage(event.target.value)} />
        <label className="mc-git-delivery-toggle">
          <input
            type="checkbox"
            checked={stashIncludeUntracked}
            disabled={!status || Boolean(busy)}
            onChange={(event) => setStashIncludeUntracked(event.target.checked)}
          />
          {tr("包含未跟踪文件")}
        </label>
        <button type="button" disabled={!status || Boolean(busy)} onClick={() => void run("stash_push")}>{tr("贮藏更改")}</button>
        {(status?.stashes ?? []).map((item) => (
          <div key={item.ref} className="mc-git-delivery-row">
            <span title={item.summary} style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              <code>{item.ref}</code> {item.summary}
            </span>
            <button type="button" disabled={Boolean(busy)} onClick={() => void run("stash_apply", { stashRef: item.ref })}>{tr("应用")}</button>
            <button type="button" disabled={Boolean(busy)} onClick={() => void run("stash_pop", { stashRef: item.ref })}>{tr("弹出")}</button>
            <button type="button" disabled={Boolean(busy)} onClick={() => void run("stash_drop", { stashRef: item.ref })}>{tr("删除")}</button>
          </div>
        ))}
      </details>
      {!githubReady && <div className="mc-git-pr-connection"><p role="status">{githubReason}</p></div>}
      <details><summary>{createPRLabel}</summary><input aria-label={tr("PR 标题")} placeholder={tr("标题")} value={title} disabled={!githubReady || (Boolean(busy) && busy !== "generate_pull_request")} onChange={(event) => setTitle(event.target.value)} /><input aria-label={tr("PR 目标分支")} placeholder={tr("目标分支")} value={base} disabled={!githubReady || Boolean(busy)} onChange={(event) => setBase(event.target.value)} />
        <textarea aria-label={tr("PR 说明")} placeholder={tr("说明与验证结果")} rows={4} value={body} disabled={!githubReady || (Boolean(busy) && busy !== "generate_pull_request")} onChange={(event) => setBody(event.target.value)} />
        <button type="button" disabled={!githubReady || !base.trim() || Boolean(busy) || Boolean(title.trim() && body.trim())} onClick={() => void generate("pull_request")}><Sparkles size={13} />{busy === "generate_pull_request" ? tr("生成中…") : tr("生成 PR 标题和说明")}</button>
        <button type="button" disabled={!githubReady || !title.trim() || !base.trim() || Boolean(busy) || status?.detached} onClick={() => void run(draftPR ? "draft_pr" : "create_pr")}><GitPullRequest size={14} />{createPRLabel}</button>
      </details>
      {status?.commits?.length ? <details><summary>{tr("最近提交")}</summary>{status.commits.map((commit) => <p key={commit.hash}><code>{commit.hash}</code> {commit.subject}</p>)}</details> : null}
      <details
        open={historyOpen}
        onToggle={(event) => {
          const open = event.currentTarget.open;
          setHistoryOpen(open);
          if (open && historyCommits.length === 0 && !historyLoading) {
            void loadHistory(0, false);
          }
        }}
      >
        <summary>{tr("提交历史与标签")}</summary>
        <div className="mc-git-delivery-row">
          <input
            aria-label={tr("标签名称")}
            placeholder={tr("新建标签")}
            value={tagName}
            disabled={!status || Boolean(busy)}
            onChange={(event) => setTagName(event.target.value)}
          />
          <button
            type="button"
            disabled={!status || !tagName.trim() || Boolean(busy)}
            onClick={() => void run("tag_create")}
          >
            {tr("创建标签")}
          </button>
        </div>
        <input
          aria-label={locale === "en-US" ? "Tag annotation message (optional)" : "标签附注说明（可选）"}
          placeholder={locale === "en-US" ? "Tag annotation (optional)…" : "标签附注说明（可选，留空创建轻量标签）…"}
          value={tagMessage}
          disabled={!status || Boolean(busy)}
          onChange={(event) => setTagMessage(event.target.value)}
        />
        {historyTags.length > 0 && (
          <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
            {historyTags.map((tag) => <code key={tag}>{tag}</code>)}
          </div>
        )}
        {historyLoading && historyCommits.length === 0 && (
          <p role="status">{tr("正在加载提交历史...")}</p>
        )}
        {historyError && <p role="alert">{historyError}</p>}
        {historyCommits.map((item) => {
          const graphRow = historyGraph.get(item.hash);
          const laneStep = 12;
          const svgWidth = Math.max(16, (graphRow?.laneCount ?? 1) * laneStep + 4);
          const svgHeight = 28;
          const midY = svgHeight / 2;
          const nodeX = (graphRow?.lane ?? 0) * laneStep + 8;
          const nodeColor = GIT_GRAPH_PALETTE[(graphRow?.colorIndex ?? 0) % GIT_GRAPH_PALETTE.length];
          return (
          <div key={item.hash} className="mc-git-delivery-row" style={{ flexDirection: "row", alignItems: "stretch", gap: 6 }}>
            {graphRow && (
              <svg
                width={svgWidth}
                height={svgHeight}
                viewBox={`0 0 ${svgWidth} ${svgHeight}`}
                aria-hidden="true"
                style={{ flex: "0 0 auto", alignSelf: "center", overflow: "visible" }}
              >
                {graphRow.incomingLanes.map((inc) => {
                  const x = inc.lane * laneStep + 8;
                  const stroke = GIT_GRAPH_PALETTE[inc.colorIndex % GIT_GRAPH_PALETTE.length];
                  return <line key={`in-${inc.lane}`} x1={x} y1={0} x2={x} y2={midY} stroke={stroke} strokeWidth={1.6} />;
                })}
                {graphRow.convergingEdges.map((edge, idx) => {
                  const x1 = edge.fromLane * laneStep + 8;
                  const x2 = edge.toLane * laneStep + 8;
                  const stroke = GIT_GRAPH_PALETTE[edge.colorIndex % GIT_GRAPH_PALETTE.length];
                  return (
                    <path
                      key={`conv-${idx}`}
                      d={`M ${x1} 0 C ${x1} ${midY * 0.7}, ${x2} ${midY * 0.3}, ${x2} ${midY}`}
                      fill="none"
                      stroke={stroke}
                      strokeWidth={1.5}
                    />
                  );
                })}
                {graphRow.outgoingEdges.map((edge, idx) => {
                  const x1 = edge.fromLane * laneStep + 8;
                  const x2 = edge.toLane * laneStep + 8;
                  const stroke = GIT_GRAPH_PALETTE[edge.colorIndex % GIT_GRAPH_PALETTE.length];
                  if (x1 === x2) {
                    return <line key={`out-${idx}`} x1={x1} y1={midY} x2={x2} y2={svgHeight} stroke={stroke} strokeWidth={1.6} />;
                  }
                  return (
                    <path
                      key={`out-${idx}`}
                      d={`M ${x1} ${midY} C ${x1} ${svgHeight * 0.8}, ${x2} ${midY + 2}, ${x2} ${svgHeight}`}
                      fill="none"
                      stroke={stroke}
                      strokeWidth={1.5}
                    />
                  );
                })}
                <circle cx={nodeX} cy={midY} r={3.5} fill={nodeColor} stroke="var(--surface-base)" strokeWidth={1.2} />
              </svg>
            )}
            <div style={{ display: "flex", flexDirection: "column", gap: 4, flex: 1, minWidth: 0 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
              <code>{item.short_hash}</code>
              {item.parents.length > 1 && <span>[{tr("合并提交")}]</span>}
              {item.refs.map((ref) => <code key={ref}>{ref}</code>)}
              <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                {item.subject}
              </span>
            </div>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
              <small>{item.author} · {item.relative_date}</small>
              <div style={{ display: "flex", gap: 4 }}>
                <button
                  type="button"
                  disabled={Boolean(busy)}
                  onClick={() => void run("cherry_pick", { commitHash: item.hash })}
                >
                  {tr("挑选提交 (Cherry-pick)")}
                </button>
                <button
                  type="button"
                  disabled={Boolean(busy)}
                  onClick={() => void run("reset", { commitHash: item.hash, resetMode: "soft" })}
                >
                  {tr("软重置到此提交 (Reset --soft)")}
                </button>
              </div>
            </div>
            </div>
          </div>
          );
        })}
        {historyHasMore && (
          <button type="button" disabled={historyLoading} onClick={() => void loadHistory(historyCommits.length, true)}>
            {tr("加载更多")}
          </button>
        )}
      </details>
    </>}
    {error && <p role="alert">{error}</p>}{feedback && <p role="status"><Check size={13} />{feedback}</p>}
    {url && <button type="button" onClick={() => void openExternal(url)}>{tr("打开 PR")}</button>}
    {branchSwitcherMode && (
      <Suspense fallback={null}>
        <GitBranchSwitcherModal
          workspaceRoot={workspaceRoot}
          initialMode={branchSwitcherMode}
          onClose={() => setBranchSwitcherMode(null)}
          onChanged={() => {
            setRevision((value) => value + 1);
            onChanged();
          }}
        />
      </Suspense>
    )}
  </section>;
}
