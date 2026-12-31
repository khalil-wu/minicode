import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { openCodeReviewLink } from "../lib/code-review-links";
import { useFocusTrap } from "../hooks/useFocusTrap";
import { useWorkbenchFocusGuard } from "../hooks/useWorkbenchFocusGuard";
import { useI18n } from "../i18n";
import { isValidSpotlightReturnFocus } from "./spotlight-store";
import {
  acknowledgeOverlayReturnFocus,
  clearOverlayReturnFocus,
  getOverlayReturnFocus,
} from "./CommandPaletteHandoff";
import {
  ExternalLink,
  GitBranch,
  GitPullRequest,
  GitPullRequestClosed,
  GitPullRequestDraft,
  MessageSquare,
  MessageSquarePlus,
  Plus,
  RefreshCw,
  Sparkles,
  X,
} from "../lib/icons";
import { showConfirm } from "./DialogService";
import { pushToast } from "./ToastContainer";
import { apiBase, authHeaders, errorMessageFromResponseText, fetchWithTimeout } from "../protocol/api";
import { captureWorkspaceGitRefreshOwner, isWorkspaceGitRefreshCurrent, refreshWorkspaceGitSnapshot } from "../lib/refresh-workspace-git-snapshot";
import { appendWorkspaceOwner, workspaceRequestOwner } from "../protocol/workspace-owner";
import {
  checkoutWorkspacePullRequest,
  fetchWorkspacePullRequestDetail,
  fetchWorkspacePullRequests,
  type PullRequestFilterState,
  type WorkspacePullRequestDetail,
  type WorkspacePullRequestItem,
} from "../protocol/workspace-prs";
import { useAppStore } from "../stores";
import {
  consumePendingPullRequestCreate,
  consumePendingPullRequestCreateDraft,
  consumePendingPullRequestSelection,
} from "../lib/changes-panel";
import { openCodeReview, parsePullRequestUrl } from "../lib/code-review-navigation";
import { workspaceRootsEqual } from "../lib/workspace-path";
import "./CommandPalette.css";
import "./UnifiedSearchDialog.css";
import "./PullRequestsModal.css";

function PrStatusIcon({ item }: { item: WorkspacePullRequestItem }) {
  if (item.isDraft) {
    return <GitPullRequestDraft size={15} className="mc-pr-icon-draft" aria-hidden="true" />;
  }
  const normalized = String(item.state || "").toUpperCase();
  if (normalized === "CLOSED" || normalized === "MERGED") {
    return <GitPullRequestClosed size={15} className={normalized === "MERGED" ? "mc-pr-icon-merged" : "mc-pr-icon-closed"} aria-hidden="true" />;
  }
  return <GitPullRequest size={15} className="mc-pr-icon-open" aria-hidden="true" />;
}

const parsePullRequestNumber = (raw: string): number | null => {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const direct = trimmed.match(/^#?(\d+)$/);
  if (direct) return Number(direct[1]);
  const urlMatch = trimmed.match(/\/pull\/(\d+)(?:[/?#]|$)/i);
  if (urlMatch) return Number(urlMatch[1]);
  return null;
};

export function PullRequestsModal({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const { t: tr, locale, formatMessage } = useI18n();
  const isEn = locale === "en-US";
  const workingDirectory = useAppStore((s) => s.workingDirectory);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  returnFocusRef.current = open && typeof document !== "undefined"
    ? isValidSpotlightReturnFocus(getOverlayReturnFocus("pullRequests"))
    : null;
  const dialogRef = useFocusTrap(open, returnFocusRef);
  useWorkbenchFocusGuard(open);
  const inputRef = useRef<HTMLInputElement>(null);

  useLayoutEffect(() => {
    if (!open) return;
    acknowledgeOverlayReturnFocus("pullRequests");
    if (dialogRef.current && !dialogRef.current.contains(document.activeElement)) {
      (inputRef.current ?? dialogRef.current).focus({ preventScroll: true });
    }
    return () => {
      if (returnFocusRef.current && !isValidSpotlightReturnFocus(returnFocusRef.current)) {
        returnFocusRef.current = null;
      }
    };
  }, [dialogRef, open]);
  useEffect(() => {
    if (!open) return;
    return () => {
      returnFocusRef.current = null;
      const state = useAppStore.getState();
      if (!state.pullRequestsOpen) clearOverlayReturnFocus("pullRequests");
    };
  }, [open]);
  const [stateFilter, setStateFilter] = useState<PullRequestFilterState>("open");
  const [query, setQuery] = useState("");
  const [items, setItems] = useState<WorkspacePullRequestItem[]>([]);
  const [partial, setPartial] = useState(false);
  const [emptyReason, setEmptyReason] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [selectedNumber, setSelectedNumber] = useState<number | null>(null);
  const [detail, setDetail] = useState<WorkspacePullRequestDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState("");
  const [checkingOut, setCheckingOut] = useState(false);
  const [createMode, setCreateMode] = useState(false);
  const [createTitle, setCreateTitle] = useState("");
  const [baseOverride, setBaseOverride] = useState<string | null>(null);
  const [createBody, setCreateBody] = useState("");
  const [draftOverride, setDraftOverride] = useState<boolean | null>(null);
  const [createDefaults, setCreateDefaults] = useState<{
    branch: string;
    registrationId: string;
    branches: string[];
    base: string;
    draft: boolean;
  } | null>(null);
  const createBase = baseOverride ?? createDefaults?.base ?? "main";
  const createDraft = draftOverride ?? createDefaults?.draft ?? true;
  const [createBusy, setCreateBusy] = useState(false);
  const [generatingPr, setGeneratingPr] = useState(false);
  const [createError, setCreateError] = useState("");
  const listAbortRef = useRef<AbortController | null>(null);
  const listRequestSeqRef = useRef(0);

  useLayoutEffect(() => {
    setBaseOverride(null);
    setDraftOverride(null);
    setCreateDefaults(null);
  }, [workingDirectory]);

  const loadList = useCallback(async () => {
    listAbortRef.current?.abort();
    const requestSeq = ++listRequestSeqRef.current;
    if (!workingDirectory) {
      listAbortRef.current = null;
      setLoading(false);
      setItems([]);
      setPartial(false);
      setEmptyReason(tr("请先选择或打开一个工作区目录"));
      return;
    }
    const controller = new AbortController();
    listAbortRef.current = controller;
    setLoading(true);
    setError("");
    setPartial(false);
    setEmptyReason("");
    try {
      const res = await fetchWorkspacePullRequests(workingDirectory, stateFilter, 30, controller.signal);
      if (controller.signal.aborted || requestSeq !== listRequestSeqRef.current) return;
      setItems(res.items);
      setPartial(Boolean(res.partial));
      if (res.items.length === 0) {
        setEmptyReason(res.message || "");
        setSelectedNumber(null);
        setDetail(null);
      } else {
        setEmptyReason("");
        setSelectedNumber((prev) =>
          prev != null && res.items.some((item) => item.number === prev)
            ? prev
            : res.items[0].number,
        );
      }
    } catch (err) {
      if (controller.signal.aborted || requestSeq !== listRequestSeqRef.current) return;
      setItems([]);
      setPartial(false);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (!controller.signal.aborted && requestSeq === listRequestSeqRef.current) {
        setLoading(false);
      }
    }
  }, [stateFilter, tr, workingDirectory]);

  useEffect(() => {
    if (!open) {
      listAbortRef.current?.abort();
      listAbortRef.current = null;
      return;
    }
    const applyTarget = (raw: string) => {
      const prNumber = parsePullRequestNumber(raw);
      if (prNumber !== null) {
        setSelectedNumber(prNumber);
        setQuery(String(prNumber));
      } else {
        setQuery(raw);
      }
    };
    const initial = consumePendingPullRequestSelection();
    if (initial) applyTarget(initial);
    if (consumePendingPullRequestCreate()) {
      setCreateMode(true);
      setDraftOverride(consumePendingPullRequestCreateDraft());
    }
    const onSelect = (event: Event) => {
      const detail = (event as CustomEvent<{ pullRequest?: string }>).detail;
      if (detail?.pullRequest) {
        consumePendingPullRequestSelection();
        setCreateMode(false);
        applyTarget(detail.pullRequest);
      }
    };
    const onOpenCreate = (event: Event) => {
      consumePendingPullRequestCreate();
      const pendingDraft = consumePendingPullRequestCreateDraft();
      const eventDraft = (event as CustomEvent<{ draft?: boolean }>).detail?.draft;
      setCreateMode(true);
      setDraftOverride(typeof eventDraft === "boolean" ? eventDraft : pendingDraft);
    };
    window.addEventListener("pull-requests:select", onSelect);
    window.addEventListener("pull-requests:open-create", onOpenCreate);
    void loadList();
    return () => {
      listAbortRef.current?.abort();
      listAbortRef.current = null;
      window.removeEventListener("pull-requests:select", onSelect);
      window.removeEventListener("pull-requests:open-create", onOpenCreate);
    };
  }, [open, loadList]);

  useEffect(() => {
    setCreateDefaults(null);
    if (!open || !createMode || !workingDirectory) return;
    const controller = new AbortController();
    const { signal } = controller;
    setCreateError("");
    const deliveryUrl = new URL("/api/workspace/git/delivery", apiBase());
    deliveryUrl.searchParams.set("workspace_root", workingDirectory);
    appendWorkspaceOwner(deliveryUrl, workspaceRequestOwner());
    const branchesUrl = new URL("/api/workspace/git/branches", apiBase());
    branchesUrl.searchParams.set("workspace_root", workingDirectory);
    appendWorkspaceOwner(branchesUrl, workspaceRequestOwner());
    void Promise.all([
      fetchWithTimeout(deliveryUrl, { headers: authHeaders(), signal }).then((r) => (r.ok ? r.json() : null)).catch(() => null),
      fetchWithTimeout(branchesUrl, { headers: authHeaders(), signal }).then((r) => (r.ok ? r.json() : null)).catch(() => null),
    ]).then(([delivery, branchPayload]) => {
      if (signal.aborted) return;
      const branches = Array.isArray(branchPayload?.branches) ? branchPayload.branches : [];
      setCreateDefaults({
        branch: delivery?.branch ?? "",
        registrationId: delivery?.registration_id ?? "",
        branches,
        base: branchPayload?.default_branch || (!branches.includes("main") && branches.includes("master") ? "master" : "main"),
        // Codex 49173 (370472, 446058) applies the saved preference only to an unspecified choice.
        draft: delivery?.preferences?.create_draft_pull_requests !== false,
      });
    });
    return () => controller.abort();
  }, [open, createMode, workingDirectory]);

  const handleGeneratePr = async () => {
    if (!workingDirectory || !createDefaults || generatingPr) return;
    setGeneratingPr(true);
    setCreateError("");
    try {
      const url = new URL("/api/workspace/git/generate-message", apiBase());
      url.searchParams.set("workspace_root", workingDirectory);
      appendWorkspaceOwner(url, workspaceRequestOwner());
      const response = await fetchWithTimeout(
        url,
        {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({
            kind: "pull_request",
            message: "",
            base: createBase.trim(),
            expected_branch: createDefaults.branch,
            expected_registration_id: createDefaults.registrationId,
          }),
        },
        { timeoutMs: 60000 },
      );
      if (!response.ok) {
        throw new Error(errorMessageFromResponseText(await response.text(), response.statusText));
      }
      const generated = await response.json() as { title?: string; body?: string };
      if (generated.title) setCreateTitle(generated.title);
      if (generated.body) setCreateBody(generated.body);
    } catch (reason) {
      setCreateError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setGeneratingPr(false);
    }
  };

  const handleSubmitCreatePr = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!workingDirectory || !createDefaults || createBusy) return;
    const trimmedTitle = createTitle.trim();
    const trimmedBase = createBase.trim();
    if (!trimmedTitle || !trimmedBase) {
      setCreateError(isEn ? "Enter a PR title and base branch." : "请填写 PR 标题与目标基础分支。");
      return;
    }
    setCreateBusy(true);
    setCreateError("");
    try {
      const url = new URL("/api/workspace/git/delivery", apiBase());
      url.searchParams.set("workspace_root", workingDirectory);
      appendWorkspaceOwner(url, workspaceRequestOwner());
      const response = await fetchWithTimeout(
        url,
        {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({
            action: createDraft ? "draft_pr" : "create_pr",
            title: trimmedTitle,
            base: trimmedBase,
            body: createBody,
            expected_branch: createDefaults.branch,
            expected_registration_id: createDefaults.registrationId,
          }),
        },
        { timeoutMs: 130000 },
      );
      if (!response.ok) {
        throw new Error(errorMessageFromResponseText(await response.text(), response.statusText));
      }
      const result = await response.json() as { url?: string; message?: string };
      pushToast(
        result.url
          ? (isEn ? `Pull request created: ${result.url}` : `已创建 Pull Request：${result.url}`)
          : (isEn ? "Pull request created" : "Pull Request 已创建"),
        "success",
      );
      setCreateTitle("");
      setCreateBody("");
      setDraftOverride(null);
      setBaseOverride(null);
      setCreateMode(false);
      void loadList();
    } catch (reason) {
      setCreateError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setCreateBusy(false);
    }
  };

  useEffect(() => {
    if (!open || !workingDirectory || selectedNumber == null) {
      setDetail(null);
      setDetailError("");
      return;
    }
    const controller = new AbortController();
    setDetailLoading(true);
    setDetailError("");
    void fetchWorkspacePullRequestDetail(workingDirectory, selectedNumber, controller.signal)
      .then((res) => {
        if (!controller.signal.aborted) setDetail(res);
      })
      .catch((err) => {
        if (!controller.signal.aborted) setDetailError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!controller.signal.aborted) setDetailLoading(false);
      });
    return () => {
      controller.abort();
    };
  }, [open, selectedNumber, workingDirectory]);

  const filteredItems = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items;
    return items.filter((item) => {
      const author = item.author?.login || item.author?.name || "";
      return (
        String(item.number).includes(q)
        || item.title.toLowerCase().includes(q)
        || item.headRefName.toLowerCase().includes(q)
        || item.baseRefName.toLowerCase().includes(q)
        || author.toLowerCase().includes(q)
      );
    });
  }, [items, query]);

  const activeSummary = useMemo(
    () => items.find((item) => item.number === selectedNumber) ?? detail ?? null,
    [detail, items, selectedNumber],
  );

  const handleOpenInBrowser = (url: string) => {
    if (!url) return;
    void openCodeReviewLink(url);
  };

  const handleCheckout = async (prNumber: number) => {
    if (!workingDirectory || checkingOut) return;
    const captured = captureWorkspaceGitRefreshOwner(workingDirectory);
    if (!isWorkspaceGitRefreshCurrent(captured)) return;
    const storeBefore = useAppStore.getState();
    const dirtyTabs = (storeBefore.editorTabs ?? []).filter((tab) => tab.content !== tab.original);
    const prItem = items.find((item) => item.number === prNumber) ?? (detail?.number === prNumber ? detail : null);
    const branchLabel = prItem?.headRefName ? ` (${prItem.headRefName})` : "";
    const dirtyPreview = dirtyTabs
      .slice(0, 5)
      .map((tab) => tab.path.split(/[\\/]/).pop() || tab.path)
      .join(", ");
    const confirmed = await showConfirm({
      title: dirtyTabs.length > 0
        ? (isEn ? `Unsaved changes before checking out PR #${prNumber}` : `检出 PR #${prNumber} 前检测到未保存修改`)
        : (isEn ? `Checkout PR #${prNumber}${branchLabel}?` : `确认检出 PR #${prNumber}${branchLabel}？`),
      message: dirtyTabs.length > 0
        ? (isEn
            ? `You have ${dirtyTabs.length} unsaved editor tab(s) (${dirtyPreview}${dirtyTabs.length > 5 ? "…" : ""}). Checking out this PR branch changes workspace files on disk and may conflict with unsaved drafts. Continue?`
            : `当前编辑器中有 ${dirtyTabs.length} 个未保存标签页（${dirtyPreview}${dirtyTabs.length > 5 ? "…" : ""}）。检出 PR 分支会切换磁盘文件，可能与未保存草稿冲突，确定继续吗？`)
        : (isEn
            ? `Switch the current workspace to PR #${prNumber}${branchLabel} and refresh Git status and workspace files?`
            : `将当前工作区切换至 PR #${prNumber}${branchLabel} 并刷新 Git 状态与文件树？`),
      confirmLabel: isEn ? "Checkout" : "检出分支",
      cancelLabel: tr("取消"),
      danger: dirtyTabs.length > 0,
    });
    if (!confirmed || !isWorkspaceGitRefreshCurrent(captured)) return;

    setCheckingOut(true);
    try {
      await checkoutWorkspacePullRequest(workingDirectory, prNumber);
      if (!await refreshWorkspaceGitSnapshot(workingDirectory, {
        captured, invalidateFiles: true, ignoreError: true,
      })) return;
      pushToast(tr("已检出 PR #{v0} 分支", { v0: prNumber }), "success");
    } catch (err) {
      if (!isWorkspaceGitRefreshCurrent(captured)) return;
      pushToast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setCheckingOut(false);
    }
  };

  const handleSendToChatReview = (item: WorkspacePullRequestItem | WorkspacePullRequestDetail) => {
    const snippet = [
      `请协助审阅 Pull Request #${item.number}: ${item.title}`,
      `分支: ${item.headRefName} -> ${item.baseRefName}`,
      item.url ? `链接: ${item.url}` : "",
    ]
      .filter(Boolean)
      .join("\n");
    const store = useAppStore.getState();
    const existing = store.draft?.trim() || "";
    store.setDraft(existing ? `${existing}\n\n${snippet}` : snippet);
    pushToast(tr("已将 PR #{v0} 审阅上下文填入输入框", { v0: item.number }), "success");
    onClose();
  };

  if (!open) return null;

  return (
    <div className="overlay-backdrop unified-search-backdrop" onClick={onClose}>
      <div
        ref={dialogRef}
        className="modal-content command-palette-surface unified-search-dialog mc-pr-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={tr("Pull Requests")}
        tabIndex={-1}
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            onClose();
          }
        }}
      >
        <div className="mc-pr-topbar">
          <div className="mc-pr-title">
            <GitPullRequest size={16} aria-hidden="true" />
            <strong>{formatMessage({ id: "codex.review.pullRequests.label", defaultMessage: "Pull requests" })}</strong>
          </div>
          <input
            ref={inputRef}
            autoFocus
            className="command-palette-input mc-pr-search"
            placeholder={tr("筛选编号、标题、分支或作者...")}
            aria-label={tr("筛选 Pull Requests")}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          <button
            type="button"
            className="mc-pr-create-toggle"
            data-testid="pr-open-code-review"
            onClick={() => {
              const prRef = activeSummary?.url ? parsePullRequestUrl(activeSummary.url) : null;
              openCodeReview({ prRef, initialNumber: selectedNumber });
              onClose();
            }}
          >
            <GitPullRequest size={13} aria-hidden="true" />
            <span>{isEn ? "Code Review" : "代码审查工作区"}</span>
          </button>
          <button
            type="button"
            className="mc-pr-create-toggle"
            data-testid="pr-create-toggle"
            data-active={createMode ? "true" : "false"}
            onClick={() => {
              if (!createMode) setDraftOverride(null);
              setCreateMode(!createMode);
            }}
          >
            <Plus size={13} aria-hidden="true" />
            <span>{createMode ? (isEn ? "Back to list" : "返回列表") : (isEn ? "Create PR" : "创建 PR")}</span>
          </button>
          <button
            type="button"
            className="mc-icon-btn"
            aria-label={tr("刷新")}
            title={tr("刷新")}
            disabled={loading}
            onClick={() => { void loadList(); }}
          >
            <RefreshCw size={14} className={loading ? "animate-spin" : undefined} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="mc-icon-btn"
            aria-label={tr("关闭")}
            onClick={onClose}
          >
            <X size={14} aria-hidden="true" />
          </button>
        </div>

        {createMode ? (
          <form className="mc-pr-create-form" data-testid="pr-create-form" onSubmit={(event) => { void handleSubmitCreatePr(event); }}>
            <div className="mc-pr-create-head">
              <div className="mc-pr-create-branches">
                <GitBranch size={14} aria-hidden="true" />
                <span>{createDefaults?.branch || (isEn ? "Current branch" : "当前分支")}</span>
                <span>→</span>
                <input
                  type="text"
                  list="mc-pr-base-branches"
                  className="mc-pr-create-base-input"
                  aria-label={isEn ? "Base branch" : "目标分支"}
                  placeholder="main"
                  value={createBase}
                  onChange={(event) => setBaseOverride(event.target.value)}
                />
                <datalist id="mc-pr-base-branches">
                  {createDefaults?.branches.map((b) => <option key={b} value={b} />)}
                </datalist>
              </div>
              <button
                type="button"
                className="mc-pr-generate-btn"
                disabled={!createDefaults || generatingPr || createBusy}
                onClick={() => { void handleGeneratePr(); }}
              >
                <Sparkles size={13} aria-hidden="true" />
                <span>{generatingPr ? (isEn ? "Generating…" : "生成中…") : (isEn ? "Generate description" : "AI 生成说明")}</span>
              </button>
            </div>
            <label className="mc-pr-create-field">
              <span>{isEn ? "Title" : "PR 标题"}</span>
              <input
                type="text"
                required
                placeholder={isEn ? "Summarize your changes" : "概括本次变更"}
                value={createTitle}
                onChange={(event) => setCreateTitle(event.target.value)}
              />
            </label>
            <label className="mc-pr-create-field mc-pr-create-field-body">
              <span>{isEn ? "Description" : "变更说明"}</span>
              <textarea
                rows={7}
                placeholder={isEn ? "Describe what changed and how it was verified…" : "描述改动内容与验证结果…"}
                value={createBody}
                onChange={(event) => setCreateBody(event.target.value)}
              />
            </label>
            {createError && <div className="mc-pr-error" role="alert">{createError}</div>}
            <div className="mc-pr-create-footer">
              <label className="mc-pr-draft-checkbox">
                <input
                  type="checkbox"
                  checked={createDraft}
                  onChange={(event) => setDraftOverride(event.target.checked)}
                />
                <span>{isEn ? "Create as draft PR" : "创建为草稿 PR"}</span>
              </label>
              <div className="mc-pr-create-actions">
                <button type="button" onClick={() => setCreateMode(false)} disabled={createBusy}>
                  {tr("取消")}
                </button>
                <button type="submit" className="mc-pr-submit-btn" disabled={!createDefaults || createBusy || !createTitle.trim() || !createBase.trim()}>
                  {createBusy
                    ? (isEn ? "Creating…" : "创建中…")
                    : createDraft
                      ? (isEn ? "Create draft PR" : "创建草稿 PR")
                      : (isEn ? "Create pull request" : "创建 Pull Request")}
                </button>
              </div>
            </div>
          </form>
        ) : (
        <>
        <div className="mc-pr-filters" role="tablist" aria-label={tr("PR 状态筛选")}>
          {(
            [
              ["open", tr("开放")],
              ["closed", tr("已关闭")],
              ["merged", tr("已合并")],
              ["all", tr("全部")],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={stateFilter === key}
              className="mc-pr-filter-tab"
              data-active={stateFilter === key ? "true" : "false"}
              onClick={() => setStateFilter(key)}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="mc-pr-body">
          <div className="mc-pr-list" role="listbox" aria-label={tr("Pull Request 列表")}>
            {loading && items.length === 0 ? (
              <div className="command-palette-state" role="status">
                {formatMessage({ id: "codex.review.pullRequests.loading", defaultMessage: "Loading pull requests…" })}
              </div>
            ) : error ? (
              <div className="command-palette-state mc-pr-error" role="alert" data-testid="pr-list-error">
                <div>{formatMessage({ id: "codex.review.pullRequests.error", defaultMessage: "Unable to load pull requests" })}</div>
                <div style={{ opacity: 0.8, fontSize: "12px", marginTop: "4px" }}>{error}</div>
                <button
                  type="button"
                  data-testid="pr-list-retry"
                  style={{ marginTop: "8px" }}
                  onClick={() => { void loadList(); }}
                >
                  {formatMessage({ id: "codex.review.pullRequests.retry", defaultMessage: "Try again" })}
                </button>
              </div>
            ) : filteredItems.length === 0 && !partial ? (
              <div className="command-palette-state">
                {emptyReason || formatMessage({ id: "codex.review.pullRequests.empty", defaultMessage: "No open pull requests" })}
              </div>
            ) : (
              <>
                {partial && (
                  <div className="command-palette-state" role="status" data-testid="pr-partial-banner">
                    {formatMessage({ id: "codex.review.pullRequests.partial", defaultMessage: "Some related reviews could not be loaded" })}
                  </div>
                )}
                {filteredItems.map((item) => {
                  const branchLabel = item.isDraft
                    ? formatMessage(
                        { id: "codex.review.pullRequests.draftBranches", defaultMessage: "{head} → {base} · Draft" },
                        { head: item.headRefName, base: item.baseRefName },
                      )
                    : formatMessage(
                        { id: "codex.review.pullRequests.branches", defaultMessage: "{head} → {base}" },
                        { head: item.headRefName, base: item.baseRefName },
                      );
                  const commentCount = typeof item.commentCount === "number" ? item.commentCount : null;
                  return (
                    <button
                      key={item.number}
                      type="button"
                      role="option"
                      aria-selected={item.number === selectedNumber}
                      className="mc-pr-row"
                      data-active={item.number === selectedNumber ? "true" : "false"}
                      onClick={() => setSelectedNumber(item.number)}
                    >
                      <div className="mc-pr-row-head">
                        <PrStatusIcon item={item} />
                        <span className="mc-pr-row-number">#{item.number}</span>
                        <span className="mc-pr-row-title">{item.title}</span>
                        {commentCount !== null && (
                          <span
                            className="mc-pr-row-comments"
                            data-testid={`pr-row-comments:${item.number}`}
                            style={{ marginLeft: "auto", display: "inline-flex", alignItems: "center", gap: "3px", fontSize: "11px", opacity: 0.75, fontVariantNumeric: "tabular-nums" }}
                          >
                            <MessageSquare size={11} aria-hidden="true" />
                            <span aria-hidden="true">{commentCount}</span>
                            <span className="sr-only">
                              {formatMessage(
                                { id: "codex.review.pullRequests.commentCount", defaultMessage: "{count, plural, one {# comment} other {# comments}}" },
                                { count: commentCount },
                              )}
                            </span>
                          </span>
                        )}
                      </div>
                      <div className="mc-pr-row-meta">
                        <span className="mc-pr-row-branches">{branchLabel}</span>
                        {(typeof item.additions === "number" || typeof item.deletions === "number") && (
                          <span className="mc-pr-row-stats">
                            +{item.additions ?? 0} / -{item.deletions ?? 0}
                          </span>
                        )}
                      </div>
                    </button>
                  );
                })}
                {loading && (
                  <div className="command-palette-state" role="status">
                    {formatMessage({ id: "codex.review.pullRequests.loading", defaultMessage: "Loading pull requests…" })}
                  </div>
                )}
              </>
            )}
          </div>

          <div className="mc-pr-detail">
            {!activeSummary ? (
              <div className="command-palette-state">{tr("选择一个 Pull Request 查看详情")}</div>
            ) : (
              <>
                <div className="mc-pr-detail-head">
                  <div className="mc-pr-detail-title">
                    <PrStatusIcon item={activeSummary} />
                    <strong>#{activeSummary.number} {activeSummary.title}</strong>
                  </div>
                  <div className="mc-pr-detail-meta">
                    <span>
                      {activeSummary.isDraft
                        ? formatMessage(
                            { id: "codex.review.pullRequests.draftBranches", defaultMessage: "{head} → {base} · Draft" },
                            { head: activeSummary.headRefName, base: activeSummary.baseRefName },
                          )
                        : formatMessage(
                            { id: "codex.review.pullRequests.branches", defaultMessage: "{head} → {base}" },
                            { head: activeSummary.headRefName, base: activeSummary.baseRefName },
                          )}
                    </span>
                    {activeSummary.author?.login && <span>@{activeSummary.author.login}</span>}
                    {activeSummary.reviewDecision && <span>{activeSummary.reviewDecision}</span>}
                    {(() => {
                      const count = typeof detail?.commentCount === "number"
                        ? detail.commentCount
                        : Array.isArray(detail?.comments)
                          ? detail.comments.length
                          : typeof activeSummary.commentCount === "number"
                            ? activeSummary.commentCount
                            : null;
                      if (count === null) return null;
                      return (
                        <span data-testid="pr-detail-comment-count">
                          {formatMessage(
                            { id: "codex.review.pullRequests.commentCount", defaultMessage: "{count, plural, one {# comment} other {# comments}}" },
                            { count },
                          )}
                        </span>
                      );
                    })()}
                  </div>
                  <div className="mc-pr-detail-actions">
                    <button type="button" onClick={() => handleOpenInBrowser(activeSummary.url)} disabled={!activeSummary.url}>
                      <ExternalLink size={13} aria-hidden="true" />
                      <span>{tr("在浏览器中打开")}</span>
                    </button>
                    <button type="button" onClick={() => { void handleCheckout(activeSummary.number); }} disabled={checkingOut}>
                      <GitBranch size={13} aria-hidden="true" />
                      <span>{checkingOut ? tr("正在检出...") : tr("检出分支")}</span>
                    </button>
                    <button type="button" onClick={() => handleSendToChatReview(detail ?? activeSummary)}>
                      <MessageSquarePlus size={13} aria-hidden="true" />
                      <span>{tr("发送到对话审阅")}</span>
                    </button>
                  </div>
                </div>

                {detailLoading ? (
                  <div className="command-palette-state">{tr("正在加载 PR 详情...")}</div>
                ) : detailError ? (
                  <div className="command-palette-state mc-pr-error" role="alert">{detailError}</div>
                ) : detail ? (
                  <div className="mc-pr-detail-scroll">
                    <div className="mc-pr-section">
                      <h4>{tr("变更说明")}</h4>
                      <pre className="mc-pr-body-text">{detail.body?.trim() || tr("无描述内容")}</pre>
                    </div>
                    {Array.isArray(detail.statusCheckRollup) && detail.statusCheckRollup.length > 0 && (
                      <div className="mc-pr-section">
                        <h4>{tr("状态检查")} ({detail.statusCheckRollup.length})</h4>
                        <ul className="mc-pr-sublist">
                          {detail.statusCheckRollup.slice(0, 20).map((chk, idx) => (
                            <li key={idx}>
                              <span>{chk.name || chk.context || tr("检查项")}</span>
                              <code>{chk.conclusion || chk.state || chk.status || ""}</code>
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}
                    {Array.isArray(detail.files) && detail.files.length > 0 && (
                      <div className="mc-pr-section">
                        <h4>{tr("变更文件")} ({detail.files.length})</h4>
                        <ul className="mc-pr-sublist">
                          {detail.files.slice(0, 50).map((file) => (
                            <li key={file.path}>
                              <span className="mc-pr-file-path">{file.path}</span>
                              <code>+{file.additions ?? 0} / -{file.deletions ?? 0}</code>
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}
                  </div>
                ) : null}
              </>
            )}
          </div>
        </div>
        </>
        )}
      </div>
    </div>
  );
}
