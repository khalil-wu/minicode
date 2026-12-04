import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Check,
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  GitBranch,
  GitMerge,
  GitPullRequest,
  MessageSquare,
  MessageSquarePlus,
  Pencil,
  RefreshCw,
  Send,
  Sparkles,
  Trash2,
  X,
} from "../lib/icons";
import { desktop, isDesktop, openExternal } from "../desktop/runtime";
import { useI18n } from "../i18n";
import {
  closeCodeReview,
  isSafeHttpUrl,
  parsePullRequestUrl,
  readViewedFiles,
  writeViewedFiles,
  type CodeReviewProvider,
  type CodeReviewRouteState,
  type PullRequestRouteRef,
} from "../lib/code-review-navigation";
import {
  checkoutWorkspacePullRequest,
  fetchWorkspacePullRequestDetail,
  fetchWorkspacePullRequests,
  mergeWorkspacePullRequest,
  postWorkspacePullRequestComment,
  resolveWorkspacePullRequestThread,
  setWorkspacePullRequestAutoMerge,
  submitWorkspacePullRequestReview,
  updateWorkspacePullRequestDescription,
  updateWorkspacePullRequestLabels,
  updateWorkspacePullRequestReviewers,
  updateWorkspacePullRequestState,
  type PullRequestFilterState,
  type PullRequestMutationResult,
  type WorkspacePullRequestCheck,
  type WorkspacePullRequestComment,
  type WorkspacePullRequestDetail,
  type WorkspacePullRequestItem,
} from "../protocol/workspace-prs";
import { useAppStore } from "../stores";
import { showConfirm } from "./DialogService";
import { pushToast } from "./ToastContainer";
import {
  PullRequestMergeModal,
  PullRequestSidePanel,
  PullRequestSubmitReviewModal,
} from "./PullRequestWorkflowWidgets";
import "./CodeReviewPage.css";

const REACTION_EMOJIS = ["👍", "🚀", "❤️", "👀"] as const;

function toggleTaskCheckbox(body: string, checkboxIndex: number): string {
  let seen = 0;
  return body.replace(/^(\s*[-*]\s+\[)([ xX])(\])/gm, (full, pre: string, state: string, post: string) => {
    const idx = seen++;
    if (idx !== checkboxIndex) return full;
    return `${pre}${state === " " ? "x" : " "}${post}`;
  });
}

function renderTaskChecklist(body: string, onToggle: (index: number) => void) {
  const lines = body.split("\n");
  let checkboxIndex = 0;
  return (
    <div style={{ display: "grid", gap: 4 }}>
      {lines.map((line, i) => {
        const match = line.match(/^(\s*[-*]\s+)\[([ xX])\]\s*(.*)$/);
        if (match) {
          const currentIdx = checkboxIndex++;
          const checked = match[2].toLowerCase() === "x";
          return (
            <label key={i} style={{ display: "inline-flex", alignItems: "center", gap: 6, cursor: "pointer" }}>
              <input type="checkbox" checked={checked} onChange={() => onToggle(currentIdx)} />
              <span style={{ textDecoration: checked ? "line-through" : undefined }}>{match[3]}</span>
            </label>
          );
        }
        return <span key={i}>{line}</span>;
      })}
    </div>
  );
}

export function CodeReviewPage({
  route,
  onClose,
}: {
  route: CodeReviewRouteState;
  onClose?: () => void;
}) {
  const { t: tr, locale } = useI18n();
  const isEn = locale === "en-US";
  const workingDirectory = useAppStore((s) => s.workingDirectory);
  const conversations = useAppStore((s) => s.conversations);

  const [provider, setProvider] = useState<CodeReviewProvider>(route.prRef?.provider ?? "github");
  const [gitlabHost, setGitlabHost] = useState(route.prRef?.provider === "gitlab" ? route.prRef.host : "gitlab.com");
  const [urlInput, setUrlInput] = useState(route.prRef?.url ?? "");
  const [activePrRef, setActivePrRef] = useState<PullRequestRouteRef | null>(route.prRef);

  const [stateFilter, setStateFilter] = useState<PullRequestFilterState>("open");
  const [searchQuery, setSearchQuery] = useState("");
  const [items, setItems] = useState<WorkspacePullRequestItem[]>([]);
  const [listLoading, setListLoading] = useState(false);
  const [listError, setListError] = useState("");
  const [emptyReason, setEmptyReason] = useState("");

  const [selectedNumber, setSelectedNumber] = useState<number | null>(
    route.initialNumber ?? route.prRef?.number ?? null,
  );
  const [detail, setDetail] = useState<WorkspacePullRequestDetail | null>(null);
  const [observedHeadSha, setObservedHeadSha] = useState<string | undefined>(undefined);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState("");

  const [rightMode, setRightMode] = useState<"panel" | "chat">("panel");
  const [mergeOpen, setMergeOpen] = useState(false);
  const [reviewOpen, setReviewOpen] = useState(false);
  const [busyAction, setBusyAction] = useState("");

  const [editingDescription, setEditingDescription] = useState(false);
  const [descriptionDraft, setDescriptionDraft] = useState("");

  const [viewedFiles, setViewedFiles] = useState<string[]>([]);
  const [comments, setComments] = useState<WorkspacePullRequestComment[]>([]);
  const [focusedCommentIdx, setFocusedCommentIdx] = useState(0);
  const [newCommentBody, setNewCommentBody] = useState("");
  const [newCommentFile, setNewCommentFile] = useState<string>("");
  const [newCommentAsPending, setNewCommentAsPending] = useState(true);
  const [editingCommentId, setEditingCommentId] = useState<string | null>(null);
  const [editingCommentBody, setEditingCommentBody] = useState("");
  const [replyingToId, setReplyingToId] = useState<string | null>(null);
  const [replyBody, setReplyBody] = useState("");

  const [chatInput, setChatInput] = useState("");
  const [linkedMessages, setLinkedMessages] = useState<Array<{ id: string; text: string; createdAt: number }>>([]);

  const handleClose = useCallback(() => {
    if (onClose) onClose();
    else closeCodeReview();
  }, [onClose]);

  const loadList = useCallback(async () => {
    if (provider === "gitlab") {
      setItems([]);
      setListError("");
      setEmptyReason(
        isEn
          ? `Paste a GitLab MR URL (https://${gitlabHost}/group/repo/-/merge_requests/123) above to review with Linked Chat, or configure a GitLab token/CLI in backend.`
          : `可在上方粘贴 GitLab MR 链接（https://${gitlabHost}/group/repo/-/merge_requests/123）立即启动关联审查对话，或配置 GitLab CLI/连接。`,
      );
      return;
    }
    if (!workingDirectory) {
      setItems([]);
      setEmptyReason(tr("请先选择或打开一个工作区目录"));
      return;
    }
    setListLoading(true);
    setListError("");
    setEmptyReason("");
    try {
      const res = await fetchWorkspacePullRequests(workingDirectory, stateFilter);
      setItems(res.items);
      if (res.items.length === 0) {
        setEmptyReason(res.message || tr("当前筛选条件下暂无 Pull Request"));
      } else {
        setSelectedNumber((prev) =>
          prev != null && res.items.some((item) => item.number === prev)
            ? prev
            : (route.initialNumber && res.items.some((item) => item.number === route.initialNumber)
                ? route.initialNumber
                : res.items[0].number),
        );
      }
    } catch (error) {
      setListError(error instanceof Error ? error.message : String(error));
    } finally {
      setListLoading(false);
    }
  }, [provider, gitlabHost, workingDirectory, stateFilter, isEn, tr, route.initialNumber]);

  useEffect(() => {
    void loadList();
  }, [loadList]);

  // Load PR detail for GitHub repository or synthesize ref shell for pasted GitLab MR URL
  const gitlabPrRef = provider === "gitlab" ? activePrRef : null;
  useEffect(() => {
    if (provider === "gitlab" && gitlabPrRef) {
      const synthetic: WorkspacePullRequestDetail = {
        number: gitlabPrRef.number,
        title: `${gitlabPrRef.owner}/${gitlabPrRef.repo} !${gitlabPrRef.number}`,
        state: "OPEN",
        url: gitlabPrRef.url || `https://${gitlabPrRef.host}/${gitlabPrRef.owner}/${gitlabPrRef.repo}/-/merge_requests/${gitlabPrRef.number}`,
        headRefName: `mr-${gitlabPrRef.number}`,
        baseRefName: "main",
        body: isEn
          ? "GitLab Merge Request loaded from URL. Use Linked Chat or open in browser to inspect remote diff/comments."
          : "已通过 GitLab Merge Request 链接加载上下文，可直接通过关联审查对话协作或在浏览器查看远端 Diff。",
        files: [],
        statusCheckRollup: [],
      };
      setDetail(synthetic);
      setObservedHeadSha(undefined);
      setDetailError("");
      setDetailLoading(false);
      return;
    }
    if (provider === "gitlab" || !workingDirectory || selectedNumber == null) {
      setDetail(null);
      setDetailLoading(false);
      return;
    }
    let active = true;
    setDetailLoading(true);
    setDetailError("");
    void fetchWorkspacePullRequestDetail(workingDirectory, selectedNumber)
      .then((res) => {
        if (!active) return;
        setDetail(res);
        setObservedHeadSha((prev) => prev ?? res.headRefOid);
        setDescriptionDraft(res.body ?? "");
        const parsed = res.url ? parsePullRequestUrl(res.url) : null;
        if (parsed) {
          setActivePrRef((prev) => (prev?.url === parsed.url ? prev : parsed));
        }
        if (Array.isArray(res.comments)) {
          setComments(res.comments);
        } else {
          setComments([]);
        }
        setDetailLoading(false);
      })
      .catch((error) => {
        if (active) {
          setDetailError(error instanceof Error ? error.message : String(error));
          setDetailLoading(false);
        }
      });
    return () => { active = false; };
  }, [provider, gitlabPrRef, workingDirectory, selectedNumber, isEn]);

  const prKey = detail
    ? `${provider}:${activePrRef?.owner ?? workingDirectory}:${activePrRef?.repo ?? "repo"}:${detail.number}`
    : "";

  useEffect(() => {
    if (!prKey) {
      setViewedFiles([]);
      return;
    }
    setViewedFiles(readViewedFiles(prKey));
  }, [prKey]);

  const handleToggleViewed = (filePath: string) => {
    if (!prKey) return;
    setViewedFiles((prev) => {
      const next = prev.includes(filePath)
        ? prev.filter((item) => item !== filePath)
        : [...prev, filePath];
      writeViewedFiles(prKey, next);
      return next;
    });
  };

  const handleOpenExternalUrl = (url: string) => {
    if (!url) return;
    if (!isSafeHttpUrl(url)) {
      pushToast(
        isEn
          ? "Blocked unsafe external URL (only http:// and https:// links are allowed)."
          : "已拦截不安全的外部链接（仅允许打开 http:// 或 https:// 协议链接）。",
        "error",
        4000,
      );
      return;
    }
    if (isDesktop() && desktop()?.openExternal) {
      void openExternal(url);
      return;
    }
    window.open(url, "_blank", "noopener");
  };

  const prContextHeader = useMemo(() => {
    const numPrefix = provider === "gitlab" ? "!" : "#";
    if (activePrRef) {
      return isEn
        ? `Reviewing ${activePrRef.owner}/${activePrRef.repo} ${numPrefix}${activePrRef.number}`
        : `正在审查 ${activePrRef.owner}/${activePrRef.repo} ${numPrefix}${activePrRef.number}`;
    }
    if (detail) {
      return isEn
        ? `Reviewing ${numPrefix}${detail.number} ${detail.title}`
        : `正在审查 ${numPrefix}${detail.number} ${detail.title}`;
    }
    return isEn ? "Linked review chat" : "关联审查对话";
  }, [provider, activePrRef, detail, isEn]);

  const sendToLinkedChat = useCallback((promptText: string, alsoFillMainComposer = true) => {
    const trimmed = promptText.trim();
    if (!trimmed) return;
    setRightMode("chat");
    setLinkedMessages((prev) => [...prev, { id: `lc-${Date.now()}-${prev.length}`, text: trimmed, createdAt: Date.now() }]);
    if (alsoFillMainComposer) {
      const store = useAppStore.getState();
      const contextPrefix = `[${prContextHeader}]${detail?.url ? ` (${detail.url})` : ""}\n`;
      const existing = store.draft?.trim() || "";
      store.setDraft(existing ? `${existing}\n\n${contextPrefix}${trimmed}` : `${contextPrefix}${trimmed}`);
    }
    pushToast(
      isEn ? "Added to Linked Review Chat & Composer draft." : "已加入关联审查对话并同步到主输入框。",
      "success",
      3000,
    );
  }, [prContextHeader, detail?.url, isEn]);

  const handleMutationOutcome = (result: PullRequestMutationResult, successMessage: string) => {
    if (result.ok) {
      pushToast(successMessage, "success", 3500);
      return true;
    }
    if (result.unsupportedEndpoint && result.suggestedCliCommand) {
      pushToast(
        isEn
          ? `${result.message} Use "Run via Agent" or open in browser.`
          : `${result.message}（可交由智能体执行或前往浏览器操作）`,
        "warning",
        5000,
      );
    } else {
      pushToast(result.message, "error", 5000);
    }
    return false;
  };

  const handleUrlSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    const parsed = parsePullRequestUrl(urlInput);
    if (!parsed) {
      const numMatch = urlInput.trim().match(/^[#!]?(\d+)$/);
      if (numMatch) {
        setSelectedNumber(Number(numMatch[1]));
        return;
      }
      pushToast(
        isEn
          ? "Enter a valid GitHub PR URL, GitLab MR URL, or PR number."
          : "请输入有效的 GitHub PR 链接、GitLab MR 链接或编号。",
        "warning",
        4000,
      );
      return;
    }
    setProvider(parsed.provider);
    if (parsed.provider === "gitlab") setGitlabHost(parsed.host);
    setActivePrRef(parsed);
    setSelectedNumber(parsed.number);
  };

  const handleCheckout = async () => {
    if (!workingDirectory || !detail || busyAction) return;
    setBusyAction("checkout");
    try {
      await checkoutWorkspacePullRequest(workingDirectory, detail.number);
      pushToast(tr("已检出 PR #{v0} 分支", { v0: detail.number }), "success", 3500);
    } catch (error) {
      pushToast(error instanceof Error ? error.message : String(error), "error", 5000);
    } finally {
      setBusyAction("");
    }
  };

  const handleFixCheck = (check: WorkspacePullRequestCheck) => {
    const name = check.name || check.context || "CI Check";
    sendToLinkedChat(
      isEn
        ? `Please investigate and fix failing CI check "${name}" on PR #${detail?.number ?? ""} (${detail?.headRefName ?? ""}).${check.detailsUrl ? `\nLogs: ${check.detailsUrl}` : ""}`
        : `请排查并修复 PR #${detail?.number ?? ""}（分支 ${detail?.headRefName ?? ""}）的失败检查项 “${name}”。${check.detailsUrl ? `\n日志链接：${check.detailsUrl}` : ""}`,
    );
  };

  const handleFixAllChecks = (failed: WorkspacePullRequestCheck[]) => {
    const names = failed.map((c) => `- ${c.name || c.context || "Check"}${c.detailsUrl ? ` (${c.detailsUrl})` : ""}`).join("\n");
    sendToLinkedChat(
      isEn
        ? `Please investigate and fix all ${failed.length} failing CI checks on PR #${detail?.number ?? ""}:\n${names}`
        : `请排查并一次性修复 PR #${detail?.number ?? ""} 的全部 ${failed.length} 项失败检查：\n${names}`,
    );
  };

  const handleAddComment = async (event: React.FormEvent) => {
    event.preventDefault();
    const body = newCommentBody.trim();
    if (!body || !detail) return;
    if (newCommentAsPending) {
      const localDraft: WorkspacePullRequestComment = {
        id: `local-${Date.now()}`,
        author: "you",
        body,
        createdAt: new Date().toISOString(),
        path: newCommentFile || undefined,
        source: "local",
        pending: true,
        reactions: {},
        replies: [],
      };
      setComments((prev) => [...prev, localDraft]);
      setNewCommentBody("");
      pushToast(isEn ? "Added pending private review comment." : "已添加待提交的本地审查评论。", "success", 2500);
      return;
    }
    setBusyAction("comment");
    try {
      const res = await postWorkspacePullRequestComment(workingDirectory, detail.number, {
        body,
        ...(newCommentFile ? { path: newCommentFile } : {}),
      });
      if (handleMutationOutcome(res, isEn ? "Comment posted." : "评论已发布。") && res.ok) {
        setComments((prev) => [
          ...prev,
          {
            id: String(res.data?.id ?? `remote-${Date.now()}`),
            author: "you",
            body,
            createdAt: new Date().toISOString(),
            path: newCommentFile || undefined,
            source: provider,
            pending: false,
            reactions: {},
            replies: [],
          },
        ]);
        setNewCommentBody("");
      }
    } finally {
      setBusyAction("");
    }
  };

  const handleToggleResolve = async (comment: WorkspacePullRequestComment) => {
    const nextResolved = !comment.resolved;
    if (comment.source === "local") {
      setComments((prev) => prev.map((item) => (item.id === comment.id ? { ...item, resolved: nextResolved } : item)));
      return;
    }
    if (!detail) return;
    const res = await resolveWorkspacePullRequestThread(workingDirectory, detail.number, comment.id, nextResolved);
    if (handleMutationOutcome(res, nextResolved ? (isEn ? "Thread resolved." : "评论线程已解决。") : (isEn ? "Thread reopened." : "评论线程已重新打开。"))) {
      setComments((prev) => prev.map((item) => (item.id === comment.id ? { ...item, resolved: nextResolved } : item)));
    }
  };

  const handleDeleteComment = async (comment: WorkspacePullRequestComment) => {
    const confirmed = await showConfirm({
      title: isEn ? "Delete comment?" : "删除此评论？",
      message: isEn ? "This action cannot be undone." : "删除后无法撤销。",
      confirmLabel: tr("删除"),
      danger: true,
    });
    if (!confirmed) return;
    setComments((prev) => prev.filter((item) => item.id !== comment.id));
  };

  const mentionCandidates = useMemo(() => {
    const handles = new Set<string>();
    if (detail?.author?.login) handles.add(detail.author.login);
    for (const r of detail?.reviews ?? []) if (r.author?.login) handles.add(r.author.login);
    for (const r of detail?.reviewRequests ?? []) if (r.login) handles.add(r.login);
    for (const c of comments) if (c.author && c.author !== "you") handles.add(c.author);
    return Array.from(handles);
  }, [detail, comments]);

  const activeMentionQuery = useMemo(() => {
    const m = newCommentBody.match(/(?:^|\s)@([A-Za-z0-9_-]*)$/);
    return m ? m[1].toLowerCase() : null;
  }, [newCommentBody]);

  const filteredMentions = useMemo(() => {
    if (activeMentionQuery === null) return [];
    return mentionCandidates.filter((handle) => handle.toLowerCase().includes(activeMentionQuery));
  }, [activeMentionQuery, mentionCandidates]);

  const pendingComments = useMemo(() => comments.filter((c) => c.pending), [comments]);

  const filteredItems = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return items;
    return items.filter((item) =>
      String(item.number).includes(q)
      || item.title.toLowerCase().includes(q)
      || item.headRefName.toLowerCase().includes(q)
      || (item.author?.login ?? "").toLowerCase().includes(q),
    );
  }, [items, searchQuery]);

  const associatedThreads = useMemo(() => {
    if (!detail) return [];
    const numToken = `#${detail.number}`;
    return conversations
      .filter((c) => !c.archived && (c.title?.includes(numToken) || c.title?.includes(detail.headRefName)))
      .slice(0, 5)
      .map((c) => ({ id: c.id, title: c.title || c.id }));
  }, [conversations, detail]);

  const files = detail?.files ?? [];
  const viewedCount = files.filter((f) => viewedFiles.includes(f.path)).length;

  return (
    <section
      className="mc-cr-page"
      role="region"
      aria-label={isEn ? "Code Review Workspace" : "代码审查工作区"}
      data-testid="code-review-page"
    >
      <header className="mc-cr-topbar">
        <div className="mc-cr-brand">
          <GitPullRequest size={16} aria-hidden="true" />
          <span>{isEn ? "Code Review" : "代码审查"}</span>
        </div>

        <div className="mc-cr-provider-tabs" role="tablist" aria-label={isEn ? "Code host" : "代码托管平台"}>
          <button
            type="button"
            role="tab"
            aria-selected={provider === "github"}
            className="mc-cr-provider-tab"
            onClick={() => setProvider("github")}
          >
            GitHub
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={provider === "gitlab"}
            className="mc-cr-provider-tab"
            onClick={() => setProvider("gitlab")}
          >
            GitLab (Beta)
          </button>
        </div>

        <form className="mc-cr-url-form" onSubmit={handleUrlSubmit}>
          <input
            type="text"
            aria-label={isEn ? "Open GitHub PR or GitLab MR URL" : "输入 GitHub PR 或 GitLab MR 链接"}
            placeholder={provider === "gitlab"
              ? "https://gitlab.com/group/repo/-/merge_requests/12"
              : (isEn ? "Paste PR/MR URL or #number…" : "粘贴 GitHub PR / GitLab MR 链接或 #编号…")}
            value={urlInput}
            onChange={(event) => setUrlInput(event.target.value)}
          />
          <button type="submit" className="mc-cr-btn">{isEn ? "Open" : "打开"}</button>
        </form>

        <div className="mc-cr-topbar-actions">
          {detail && (
            <>
              <button type="button" className="mc-cr-btn" disabled={Boolean(busyAction)} onClick={() => { void handleCheckout(); }}>
                <GitBranch size={13} aria-hidden="true" />
                <span>{tr("检出分支")}</span>
              </button>
              <button type="button" className="mc-cr-btn" data-testid="cr-open-review-modal" onClick={() => setReviewOpen(true)}>
                <Check size={13} aria-hidden="true" />
                <span>
                  {isEn ? "Submit review" : "提交审查"}
                  {pendingComments.length > 0 ? ` (${pendingComments.length})` : ""}
                </span>
              </button>
              <button type="button" className="mc-cr-btn" data-primary="true" data-testid="cr-open-merge-modal" onClick={() => setMergeOpen(true)}>
                <GitMerge size={13} aria-hidden="true" />
                <span>{isEn ? "Merge" : "合并"}</span>
              </button>
            </>
          )}
          <button type="button" className="mc-icon-btn" aria-label={tr("刷新")} onClick={() => { void loadList(); }}>
            <RefreshCw size={14} className={listLoading ? "animate-spin" : undefined} aria-hidden="true" />
          </button>
          <button type="button" className="mc-icon-btn" aria-label={tr("关闭")} onClick={handleClose}>
            <X size={15} aria-hidden="true" />
          </button>
        </div>
      </header>

      <div className="mc-cr-body">
        {/* Left pane: PR / MR list */}
        <aside className="mc-cr-list-pane" aria-label={isEn ? "Pull requests list" : "Pull Requests 列表"}>
          <div className="mc-cr-list-controls">
            <input
              type="search"
              className="mc-cr-mini-input"
              aria-label={isEn ? "Filter pull requests" : "筛选 Pull Requests"}
              placeholder={tr("筛选编号、标题、分支或作者...")}
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
            />
            <div className="mc-cr-filter-row" role="tablist" aria-label={tr("PR 状态筛选")}>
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
                  className="mc-cr-filter-chip"
                  onClick={() => setStateFilter(key)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <div className="mc-cr-list-scroll" role="listbox" aria-label={tr("Pull Request 列表")}>
            {listLoading ? (
              <p className="mc-cr-muted" role="status">{tr("正在读取 Pull Requests...")}</p>
            ) : listError ? (
              <p className="mc-cr-reason" data-severity="blocking" role="alert">{listError}</p>
            ) : filteredItems.length === 0 ? (
              <p className="mc-cr-muted">{emptyReason || tr("暂无匹配的 Pull Request")}</p>
            ) : (
              filteredItems.map((item) => (
                <button
                  key={item.number}
                  type="button"
                  role="option"
                  aria-selected={item.number === selectedNumber}
                  className="mc-cr-pr-row"
                  data-active={item.number === selectedNumber ? "true" : "false"}
                  onClick={() => {
                    setSelectedNumber(item.number);
                    setObservedHeadSha(undefined);
                  }}
                >
                  <div className="mc-cr-pr-row-title">
                    <span>#{item.number}</span>
                    <span>{item.title}</span>
                  </div>
                  <div className="mc-cr-pr-row-meta">
                    <span>{item.headRefName} → {item.baseRefName}</span>
                    <span>+{item.additions ?? 0}/-{item.deletions ?? 0}</span>
                  </div>
                </button>
              ))
            )}
          </div>
        </aside>

        {/* Main pane: Description + Changed Files + Comment Threads */}
        <main className="mc-cr-main-pane">
          {detailLoading ? (
            <p className="mc-cr-muted" role="status">{tr("正在加载 PR 详情...")}</p>
          ) : detailError ? (
            <div className="mc-cr-reason" data-severity="blocking" role="alert">{detailError}</div>
          ) : !detail ? (
            <div className="mc-cr-card">
              <h3>{isEn ? "Select a Pull Request or paste a PR/MR URL" : "选择 Pull Request 或粘贴 PR / MR 链接开始审查"}</h3>
              <p className="mc-cr-muted">
                {isEn
                  ? "Supports GitHub Pull Requests and GitLab Merge Requests with side-by-side Linked Chat."
                  : "支持 GitHub Pull Request 与 GitLab Merge Request，右侧可开启关联审查对话实时协同修复。"}
              </p>
            </div>
          ) : (
            <>
              <div className="mc-cr-detail-head">
                <h2>
                  {provider === "gitlab" ? "!" : "#"}
                  {detail.number} {detail.title}
                </h2>
                <div className="mc-cr-detail-meta">
                  <span>{detail.headRefName} → {detail.baseRefName}</span>
                  {detail.author?.login && <span>@{detail.author.login}</span>}
                  {detail.headRefOid && <code>{detail.headRefOid.slice(0, 7)}</code>}
                  {detail.url && (
                    <button type="button" className="mc-cr-link-btn" onClick={() => handleOpenExternalUrl(detail.url)}>
                      <ExternalLink size={12} aria-hidden="true" /> {tr("在浏览器中打开")}
                    </button>
                  )}
                </div>
              </div>

              {/* Description with inline edit */}
              <section className="mc-cr-card">
                <div className="mc-cr-section-head">
                  <h3>{tr("变更说明")}</h3>
                  {!editingDescription ? (
                    <button
                      type="button"
                      className="mc-cr-btn"
                      onClick={() => { setDescriptionDraft(detail.body ?? ""); setEditingDescription(true); }}
                    >
                      <Pencil size={12} aria-hidden="true" />
                      <span>{isEn ? "Edit description" : "编辑描述"}</span>
                    </button>
                  ) : null}
                </div>
                {editingDescription ? (
                  <div style={{ display: "grid", gap: 8 }}>
                    <textarea
                      rows={5}
                      className="mc-cr-mini-input"
                      style={{ height: "auto", padding: 8 }}
                      aria-label={isEn ? "Edit PR description" : "编辑 PR 描述"}
                      value={descriptionDraft}
                      onChange={(event) => setDescriptionDraft(event.target.value)}
                    />
                    <div className="mc-cr-inline-actions">
                      <button
                        type="button"
                        className="mc-cr-btn"
                        data-primary="true"
                        disabled={Boolean(busyAction)}
                        onClick={async () => {
                          setBusyAction("description");
                          try {
                            const res = await updateWorkspacePullRequestDescription(workingDirectory, detail.number, descriptionDraft);
                            if (handleMutationOutcome(res, isEn ? "Description updated." : "描述已更新。")) {
                              setDetail((prev) => (prev ? { ...prev, body: descriptionDraft } : prev));
                              setEditingDescription(false);
                            }
                          } finally {
                            setBusyAction("");
                          }
                        }}
                      >
                        {tr("保存")}
                      </button>
                      <button type="button" className="mc-cr-btn" onClick={() => setEditingDescription(false)}>{tr("取消")}</button>
                    </div>
                  </div>
                ) : (
                  <pre className="mc-cr-description-body">{detail.body?.trim() || tr("无描述内容")}</pre>
                )}
              </section>

              {/* Changed files with Viewed checkboxes + comment count badges */}
              <section className="mc-cr-card" data-testid="pr-files-section">
                <div className="mc-cr-section-head">
                  <h3>{tr("变更文件")} ({files.length})</h3>
                  {files.length > 0 && (
                    <span className="mc-cr-badge" data-testid="pr-viewed-progress">
                      {viewedCount} / {files.length} {isEn ? "viewed" : "已审阅"}
                    </span>
                  )}
                </div>
                {files.length === 0 ? (
                  <p className="mc-cr-muted">{isEn ? "No changed files listed." : "暂无变更文件列表。"}</p>
                ) : (
                  <div className="mc-cr-list-stack">
                    {files.map((file) => {
                      const isViewed = viewedFiles.includes(file.path);
                      const fileCommentCount = comments.filter((c) => c.path === file.path).length;
                      return (
                        <div key={file.path} className="mc-cr-file-row">
                          <label style={{ display: "inline-flex", alignItems: "center", gap: 6, cursor: "pointer" }}>
                            <input
                              type="checkbox"
                              checked={isViewed}
                              aria-label={isEn ? `Mark ${file.path} viewed` : `标记 ${file.path} 已审阅`}
                              onChange={() => handleToggleViewed(file.path)}
                            />
                            <span>{isEn ? "Viewed" : "已看"}</span>
                          </label>
                          <span className="mc-cr-file-path" title={file.path}>{file.path}</span>
                          <code>+{file.additions ?? 0} / -{file.deletions ?? 0}</code>
                          {fileCommentCount > 0 && (
                            <span className="mc-cr-badge" data-tone="info">{fileCommentCount}</span>
                          )}
                          <button
                            type="button"
                            className="mc-cr-link-btn"
                            onClick={() => setNewCommentFile(file.path)}
                          >
                            {isEn ? "Comment" : "评论"}
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>

              {/* Comments collaboration */}
              <section className="mc-cr-card" data-testid="pr-comments-section">
                <div className="mc-cr-section-head">
                  <h3>{isEn ? `Comments (${comments.length})` : `审查评论 (${comments.length})`}</h3>
                  {comments.length > 0 && (
                    <div className="mc-cr-comment-actions">
                      <span className="mc-cr-muted" data-testid="pr-comment-nav-counter">
                        {Math.min(focusedCommentIdx + 1, comments.length)} / {comments.length}
                      </span>
                      <button
                        type="button"
                        className="mc-icon-btn"
                        aria-label={isEn ? "Previous comment" : "上一条评论"}
                        onClick={() => setFocusedCommentIdx((idx) => (idx - 1 + comments.length) % comments.length)}
                      >
                        <ChevronLeft size={13} aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        className="mc-icon-btn"
                        aria-label={isEn ? "Next comment" : "下一条评论"}
                        onClick={() => setFocusedCommentIdx((idx) => (idx + 1) % comments.length)}
                      >
                        <ChevronRight size={13} aria-hidden="true" />
                      </button>
                    </div>
                  )}
                </div>

                {comments.map((comment, idx) => (
                  <article
                    key={comment.id}
                    className="mc-cr-comment-card"
                    data-resolved={comment.resolved ? "true" : "false"}
                    data-focused={idx === focusedCommentIdx ? "true" : "false"}
                  >
                    <div className="mc-cr-comment-head">
                      <div className="mc-cr-comment-actions">
                        <strong>@{comment.author}</strong>
                        <span className="mc-cr-badge" data-tone={comment.source === "local" ? "info" : "muted"}>
                          {comment.source === "local"
                            ? (isEn ? "Private draft" : "本地私密草稿")
                            : comment.source === "gitlab" ? "GitLab" : "GitHub"}
                        </span>
                        {comment.path && <code>{comment.path}{comment.line ? `:${comment.line}` : ""}</code>}
                        {comment.resolved && <span className="mc-cr-badge" data-tone="success">{isEn ? "Resolved" : "已解决"}</span>}
                      </div>
                      <div className="mc-cr-comment-actions">
                        <button type="button" className="mc-cr-link-btn" onClick={() => { void handleToggleResolve(comment); }}>
                          {comment.resolved ? (isEn ? "Unresolve" : "重新打开") : (isEn ? "Resolve" : "标记已解决")}
                        </button>
                        <button
                          type="button"
                          className="mc-cr-link-btn"
                          onClick={() => sendToLinkedChat(
                            `${isEn ? "Address review comment" : "请处理以下审查评论"}${comment.path ? ` (${comment.path})` : ""}:\n${comment.body}`,
                          )}
                        >
                          {isEn ? "Fix in chat" : "在对话中修复"}
                        </button>
                        <button type="button" className="mc-cr-link-btn" onClick={() => { setReplyingToId(comment.id); setReplyBody(""); }}>
                          {isEn ? "Reply" : "回复"}
                        </button>
                        <button type="button" className="mc-icon-btn" aria-label={isEn ? "Edit comment" : "编辑评论"} onClick={() => { setEditingCommentId(comment.id); setEditingCommentBody(comment.body); }}>
                          <Pencil size={12} aria-hidden="true" />
                        </button>
                        <button type="button" className="mc-icon-btn" aria-label={isEn ? "Delete comment" : "删除评论"} onClick={() => { void handleDeleteComment(comment); }}>
                          <Trash2 size={12} aria-hidden="true" />
                        </button>
                      </div>
                    </div>

                    {editingCommentId === comment.id ? (
                      <div style={{ display: "grid", gap: 6 }}>
                        <textarea
                          rows={3}
                          className="mc-cr-mini-input"
                          style={{ height: "auto", padding: 6 }}
                          value={editingCommentBody}
                          onChange={(event) => setEditingCommentBody(event.target.value)}
                        />
                        <div className="mc-cr-inline-actions">
                          <button
                            type="button"
                            className="mc-cr-btn"
                            data-primary="true"
                            onClick={() => {
                              setComments((prev) => prev.map((c) => (c.id === comment.id ? { ...c, body: editingCommentBody } : c)));
                              setEditingCommentId(null);
                            }}
                          >
                            {tr("保存")}
                          </button>
                          <button type="button" className="mc-cr-btn" onClick={() => setEditingCommentId(null)}>{tr("取消")}</button>
                        </div>
                      </div>
                    ) : (
                      renderTaskChecklist(comment.body, (cbIdx) => {
                        setComments((prev) => prev.map((c) => (c.id === comment.id ? { ...c, body: toggleTaskCheckbox(c.body, cbIdx) } : c)));
                      })
                    )}

                    <div className="mc-cr-reactions">
                      {REACTION_EMOJIS.map((emoji) => {
                        const count = comment.reactions?.[emoji] ?? 0;
                        return (
                          <button
                            key={emoji}
                            type="button"
                            className="mc-cr-reaction-chip"
                            onClick={() => {
                              setComments((prev) => prev.map((c) => {
                                if (c.id !== comment.id) return c;
                                const next = { ...(c.reactions ?? {}) };
                                next[emoji] = (next[emoji] ?? 0) + 1;
                                return { ...c, reactions: next };
                              }));
                            }}
                          >
                            {emoji}{count > 0 ? ` ${count}` : ""}
                          </button>
                        );
                      })}
                    </div>

                    {(comment.replies ?? []).length > 0 && (
                      <div style={{ display: "grid", gap: 6, paddingLeft: 12, borderLeft: "2px solid var(--border-subtle)" }}>
                        {comment.replies!.map((reply) => (
                          <div key={reply.id}>
                            <strong>@{reply.author}</strong>: {reply.body}
                          </div>
                        ))}
                      </div>
                    )}

                    {replyingToId === comment.id && (
                      <form
                        className="mc-cr-mini-form"
                        onSubmit={(event) => {
                          event.preventDefault();
                          if (!replyBody.trim()) return;
                          setComments((prev) => prev.map((c) => (
                            c.id === comment.id
                              ? {
                                  ...c,
                                  replies: [
                                    ...(c.replies ?? []),
                                    { id: `rep-${Date.now()}`, author: "you", body: replyBody.trim(), createdAt: new Date().toISOString(), source: "local" },
                                  ],
                                }
                              : c
                          )));
                          setReplyingToId(null);
                          setReplyBody("");
                        }}
                      >
                        <input
                          type="text"
                          autoFocus
                          aria-label={isEn ? "Reply to comment" : "回复评论"}
                          placeholder={isEn ? "Write a reply…" : "输入回复内容…"}
                          value={replyBody}
                          onChange={(event) => setReplyBody(event.target.value)}
                        />
                        <button type="submit" className="mc-cr-btn" data-primary="true">{isEn ? "Reply" : "回复"}</button>
                      </form>
                    )}
                  </article>
                ))}

                {/* New comment composer with @mention suggestions */}
                <form style={{ display: "grid", gap: 8 }} onSubmit={(event) => { void handleAddComment(event); }}>
                  {newCommentFile && (
                    <div className="mc-cr-inline-actions">
                      <span className="mc-cr-badge" data-tone="info">{isEn ? "File:" : "针对文件："} {newCommentFile}</span>
                      <button type="button" className="mc-cr-link-btn" onClick={() => setNewCommentFile("")}>{tr("清除")}</button>
                    </div>
                  )}
                  <textarea
                    rows={3}
                    className="mc-cr-mini-input"
                    style={{ height: "auto", padding: 8 }}
                    aria-label={isEn ? "Add review comment" : "添加审查评论"}
                    placeholder={isEn ? "Write a review comment… Use @ to mention reviewers or - [ ] for tasks" : "输入审查评论… 支持 @提及审阅人 或 - [ ] 任务清单"}
                    value={newCommentBody}
                    onChange={(event) => setNewCommentBody(event.target.value)}
                  />
                  {filteredMentions.length > 0 && (
                    <div className="mc-cr-mention-popover" role="listbox" aria-label={isEn ? "Mention user" : "提及用户"}>
                      {filteredMentions.map((handle) => (
                        <button
                          key={handle}
                          type="button"
                          role="option"
                          className="mc-cr-btn"
                          onClick={() => {
                            setNewCommentBody((prev) => prev.replace(/@([A-Za-z0-9_-]*)$/, `@${handle} `));
                          }}
                        >
                          @{handle}
                        </button>
                      ))}
                    </div>
                  )}
                  <div className="mc-cr-inline-actions">
                    <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: "var(--text-xs)", marginRight: "auto" }}>
                      <input
                        type="checkbox"
                        checked={newCommentAsPending}
                        onChange={(event) => setNewCommentAsPending(event.target.checked)}
                      />
                      <span>{isEn ? "Add as pending review comment (Private)" : "加入待提交批量审查（本地私密）"}</span>
                    </label>
                    <button type="submit" className="mc-cr-btn" data-primary="true" disabled={!newCommentBody.trim() || Boolean(busyAction)}>
                      <MessageSquarePlus size={13} aria-hidden="true" />
                      <span>{newCommentAsPending ? (isEn ? "Add to review" : "添加到审查草稿") : (isEn ? "Post comment" : "直接发表评论")}</span>
                    </button>
                  </div>
                </form>
              </section>
            </>
          )}
        </main>

        {/* Right pane: PullRequestSidePanel OR Linked Chat */}
        <div className="mc-cr-right-pane">
          <div className="mc-cr-right-tabs" role="tablist" aria-label={isEn ? "Review assistant panel" : "审查右侧面板"}>
            <button
              type="button"
              role="tab"
              aria-selected={rightMode === "panel"}
              className="mc-cr-filter-chip"
              onClick={() => setRightMode("panel")}
            >
              {isEn ? "Details & Checks" : "详情与检查"}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={rightMode === "chat"}
              className="mc-cr-filter-chip"
              data-testid="cr-linked-chat-tab"
              onClick={() => setRightMode("chat")}
            >
              <MessageSquare size={12} aria-hidden="true" /> {isEn ? "Linked chat" : "关联对话"}
            </button>
          </div>

          {rightMode === "panel" && detail ? (
            <PullRequestSidePanel
              detail={detail}
              associatedThreads={associatedThreads}
              busyAction={busyAction}
              onFixCheck={handleFixCheck}
              onFixAllChecks={handleFixAllChecks}
              onOpenCheckUrl={handleOpenExternalUrl}
              onOpenThread={(conversationId) => {
                void useAppStore.getState().requestConversationSwitch(conversationId);
                handleClose();
              }}
              onUpdateState={async (action) => {
                setBusyAction("state");
                try {
                  const res = await updateWorkspacePullRequestState(workingDirectory, detail.number, action);
                  if (handleMutationOutcome(res, isEn ? "PR state updated." : "PR 状态已更新。")) {
                    setDetail((prev) => prev ? {
                      ...prev,
                      isDraft: action === "draft" ? true : action === "ready" ? false : prev.isDraft,
                      state: action === "close" ? "CLOSED" : action === "reopen" ? "OPEN" : prev.state,
                    } : prev);
                  }
                } finally {
                  setBusyAction("");
                }
              }}
              onAddReviewer={async (login) => {
                setBusyAction("reviewers");
                try {
                  const res = await updateWorkspacePullRequestReviewers(workingDirectory, detail.number, { add: [login] });
                  if (handleMutationOutcome(res, isEn ? `Requested review from @${login}` : `已请求 @${login} 审阅`)) {
                    setDetail((prev) => prev ? {
                      ...prev,
                      reviewRequests: [...(prev.reviewRequests ?? []), { login }],
                    } : prev);
                  }
                } finally {
                  setBusyAction("");
                }
              }}
              onRemoveReviewer={async (login) => {
                setBusyAction("reviewers");
                try {
                  const res = await updateWorkspacePullRequestReviewers(workingDirectory, detail.number, { remove: [login] });
                  if (handleMutationOutcome(res, isEn ? `Removed reviewer @${login}` : `已移除审阅人 @${login}`)) {
                    setDetail((prev) => prev ? {
                      ...prev,
                      reviewRequests: (prev.reviewRequests ?? []).filter((r) => (r.login || r.name) !== login),
                    } : prev);
                  }
                } finally {
                  setBusyAction("");
                }
              }}
              onAddLabel={async (label) => {
                setBusyAction("labels");
                try {
                  const res = await updateWorkspacePullRequestLabels(workingDirectory, detail.number, { add: [label] });
                  if (handleMutationOutcome(res, isEn ? `Added label "${label}"` : `已添加标签 “${label}”`)) {
                    setDetail((prev) => prev ? {
                      ...prev,
                      labels: [...(prev.labels ?? []), { name: label }],
                    } : prev);
                  }
                } finally {
                  setBusyAction("");
                }
              }}
              onRemoveLabel={async (label) => {
                setBusyAction("labels");
                try {
                  const res = await updateWorkspacePullRequestLabels(workingDirectory, detail.number, { remove: [label] });
                  if (handleMutationOutcome(res, isEn ? `Removed label "${label}"` : `已移除标签 “${label}”`)) {
                    setDetail((prev) => prev ? {
                      ...prev,
                      labels: (prev.labels ?? []).filter((item) => item.name !== label),
                    } : prev);
                  }
                } finally {
                  setBusyAction("");
                }
              }}
            />
          ) : (
            <section className="mc-cr-linked-chat" data-testid="cr-linked-chat-panel" aria-label={isEn ? "Linked review chat" : "关联审查对话"}>
              <div className="mc-cr-section-head">
                <strong style={{ fontSize: "var(--text-xs)" }}>{prContextHeader}</strong>
              </div>
              <div className="mc-cr-inline-actions">
                <button
                  type="button"
                  className="mc-cr-btn"
                  onClick={() => sendToLinkedChat(isEn ? "Summarize the key risks, edge cases, and test gaps in this pull request." : "总结此 Pull Request 的主要风险、边界条件与测试缺口。")}
                >
                  <Sparkles size={12} aria-hidden="true" />
                  <span>{isEn ? "Summarize risks" : "总结风险"}</span>
                </button>
              </div>
              <div className="mc-cr-chat-feed">
                {linkedMessages.length === 0 ? (
                  <p className="mc-cr-muted">
                    {isEn ? "Ask about this pull request or click Fix on any CI check / comment." : "向智能体询问此 PR 的改动细节，或点击任意失败检查/评论的“修复”按钮一键带入对话。"}
                  </p>
                ) : (
                  linkedMessages.map((msg) => (
                    <div key={msg.id} className="mc-cr-chat-item">{msg.text}</div>
                  ))
                )}
              </div>
              <form
                className="mc-cr-chat-composer"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (!chatInput.trim()) return;
                  sendToLinkedChat(chatInput);
                  setChatInput("");
                }}
              >
                <textarea
                  rows={3}
                  aria-label={isEn ? "Ask about this pull request" : "询问此 Pull Request"}
                  placeholder={isEn ? "Ask about this pull request…" : "询问此 Pull Request 的相关问题…"}
                  value={chatInput}
                  onChange={(event) => setChatInput(event.target.value)}
                />
                <div className="mc-cr-inline-actions" style={{ justifyContent: "flex-end" }}>
                  <button type="submit" className="mc-cr-btn" data-primary="true" disabled={!chatInput.trim()}>
                    <Send size={12} aria-hidden="true" />
                    <span>{isEn ? "Send to chat" : "发送到对话"}</span>
                  </button>
                </div>
              </form>
            </section>
          )}
        </div>
      </div>

      {detail && (
        <>
          <PullRequestMergeModal
            open={mergeOpen}
            detail={detail}
            onClose={() => setMergeOpen(false)}
            onMerge={async (options) => {
              const res = await mergeWorkspacePullRequest(workingDirectory, detail.number, options);
              if (res.ok) {
                setDetail((prev) => (prev ? { ...prev, state: "MERGED" } : prev));
                pushToast(isEn ? `Pull request #${detail.number} merged.` : `Pull Request #${detail.number} 已合并。`, "success", 4000);
              }
              return res;
            }}
            onToggleAutoMerge={async (options) => {
              const res = await setWorkspacePullRequestAutoMerge(workingDirectory, detail.number, options);
              if (res.ok) {
                setDetail((prev) => (prev ? { ...prev, autoMergeRequest: { enabled: options.enabled, mergeMethod: options.method } } : prev));
                pushToast(options.enabled ? (isEn ? "Auto-merge enabled." : "已开启自动合并。") : (isEn ? "Auto-merge disabled." : "已关闭自动合并。"), "success", 3500);
              }
              return res;
            }}
            onSendCliToChat={(command, reason) => {
              sendToLinkedChat(
                `${isEn ? "Backend PR write endpoint is unavailable" : "后端 PR 写入端点暂不可用"} (${reason}).\n${isEn ? "Please execute" : "请在工作区执行"}:\n\`\`\`bash\n${command}\n\`\`\``,
              );
            }}
          />

          <PullRequestSubmitReviewModal
            open={reviewOpen}
            detail={detail}
            observedHeadSha={observedHeadSha}
            pendingCommentsCount={pendingComments.length}
            onClose={() => setReviewOpen(false)}
            onDiscardPending={() => {
              setComments((prev) => prev.filter((item) => !item.pending));
            }}
            onSubmit={async ({ event, body }) => {
              const res = await submitWorkspacePullRequestReview(workingDirectory, detail.number, {
                event,
                body,
                headSha: detail.headRefOid,
                comments: pendingComments.map((c) => ({ path: c.path, line: c.line, body: c.body })),
              });
              if (res.ok) {
                setComments((prev) => prev.map((c) => (c.pending ? { ...c, pending: false, source: provider } : c)));
                pushToast(isEn ? "Review submitted." : "审查已提交。", "success", 4000);
              }
              return res;
            }}
            onSendCliToChat={(command, reason) => {
              sendToLinkedChat(
                `${isEn ? "Backend PR review submit endpoint is unavailable" : "后端 PR 审查提交端点暂不可用"} (${reason}).\n${isEn ? "Please execute" : "请在工作区执行"}:\n\`\`\`bash\n${command}\n\`\`\``,
              );
            }}
          />
        </>
      )}
    </section>
  );
}

export default CodeReviewPage;
