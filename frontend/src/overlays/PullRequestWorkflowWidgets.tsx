import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  Clock,
  ExternalLink,
  GitMerge,
  ListFilter,
  LoaderCircle,
  Plus,
  Sparkles,
  UserRound,
  X,
} from "../lib/icons";
import { useI18n } from "../i18n";
import { apiBase, authHeaders, fetchWithTimeout } from "../protocol/api";
import type { GitPreferences } from "../protocol/git-preferences";
import {
  classifyCheckStatus,
  evaluatePullRequestMergeEligibility,
  formatCheckElapsed,
} from "../lib/code-review-navigation";
import type {
  PullRequestMutationResult,
  WorkspaceLabelCatalogPage,
  WorkspacePullRequestCheck,
  WorkspacePullRequestComment,
  WorkspacePullRequestDetail,
  WorkspacePullRequestLabel,
  WorkspaceReviewerCandidate,
  WorkspaceReviewerSearchPage,
} from "../protocol/workspace-prs";
import { showConfirm } from "./DialogService";
import { useEscapeKey, useFocusTrap } from "../hooks/useFocusTrap";
import { useWorkbenchFocusGuard } from "../hooks/useWorkbenchFocusGuard";

export function PullRequestSidePanel({
  detail,
  associatedThreads,
  onFixCheck,
  onFixAllChecks,
  onOpenCheckUrl,
  onUpdateState,
  onAddReviewer,
  onRemoveReviewer,
  onAddLabel,
  onRemoveLabel,
  onOpenThread,
  busyAction,
  loadLabelCatalog,
  searchReviewers,
}: {
  detail: WorkspacePullRequestDetail;
  associatedThreads: Array<{ id: string; title: string }>;
  onFixCheck: (check: WorkspacePullRequestCheck) => void;
  onFixAllChecks: (failed: WorkspacePullRequestCheck[]) => void;
  onOpenCheckUrl: (url: string) => void;
  onUpdateState: (action: "ready" | "draft" | "close" | "reopen") => void;
  onAddReviewer: (login: string) => Promise<boolean>;
  onRemoveReviewer: (login: string) => Promise<boolean>;
  onAddLabel: (label: string) => Promise<boolean>;
  onRemoveLabel: (label: string) => Promise<boolean>;
  onOpenThread: (conversationId: string) => void;
  busyAction: string;
  loadLabelCatalog: (page: number) => Promise<WorkspaceLabelCatalogPage>;
  searchReviewers: (query: string) => Promise<WorkspaceReviewerSearchPage>;
}) {
  const { locale, formatMessage, t } = useI18n();
  const isEn = locale === "en-US";
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [reviewerInput, setReviewerInput] = useState("");
  const [reviewerOpen, setReviewerOpen] = useState(false);
  const [reviewerLoading, setReviewerLoading] = useState(false);
  const [reviewerError, setReviewerError] = useState("");
  const [reviewerResults, setReviewerResults] = useState<WorkspaceReviewerCandidate[]>([]);
  const [reviewerIncomplete, setReviewerIncomplete] = useState(false);
  const [reviewerRetry, setReviewerRetry] = useState(0);
  const [reviewerBusy, setReviewerBusy] = useState("");
  const reviewerSeq = useRef(0);
  const searchReviewersRef = useRef(searchReviewers);
  searchReviewersRef.current = searchReviewers;
  const formatMessageRef = useRef(formatMessage);
  formatMessageRef.current = formatMessage;

  const [labelQuery, setLabelQuery] = useState("");
  const [catalog, setCatalog] = useState<WorkspacePullRequestLabel[]>([]);
  const [catalogPage, setCatalogPage] = useState(1);
  const [catalogHasMore, setCatalogHasMore] = useState(false);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [catalogError, setCatalogError] = useState("");
  const [catalogUnavailable, setCatalogUnavailable] = useState(false);
  const [catalogRetry, setCatalogRetry] = useState(0);
  const [labelBusy, setLabelBusy] = useState("");
  const loadLabelCatalogRef = useRef(loadLabelCatalog);
  loadLabelCatalogRef.current = loadLabelCatalog;

  const checks = useMemo(() => detail.statusCheckRollup ?? [], [detail.statusCheckRollup]);
  const failedChecks = useMemo(() => checks.filter((c) => classifyCheckStatus(c) === "failed"), [checks]);
  const runningChecks = useMemo(() => checks.filter((c) => classifyCheckStatus(c) === "running"), [checks]);
  const passedChecks = useMemo(() => checks.filter((c) => classifyCheckStatus(c) === "passed"), [checks]);

  // Live elapsed timer for running CI checks.
  useEffect(() => {
    if (runningChecks.length === 0) return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [runningChecks.length]);

  const reviews = detail.reviews ?? [];
  const requestedReviewers = detail.reviewRequests ?? [];
  const labels = detail.labels ?? [];
  const normalizedState = String(detail.state || "OPEN").toUpperCase();
  const isGitLab = detail.provider === "gitlab";
  const itemLabel = isGitLab ? "MR" : "PR";

  const reviewerSearchGithub = !isGitLab;

  // Codex pullRequestSidePanel.approvals.search.*: repository user search combobox.
  useEffect(() => {
    if (!reviewerOpen) return;
    const seq = ++reviewerSeq.current;
    const query = reviewerInput.trim();
    const timer = window.setTimeout(() => {
      setReviewerLoading(true);
      setReviewerError("");
      void searchReviewersRef.current(query).then((page) => {
        if (seq !== reviewerSeq.current) return;
        setReviewerResults(page.items ?? []);
        setReviewerIncomplete(Boolean(page.incomplete));
        if (page.unavailable) {
          setReviewerError(formatMessageRef.current({
            id: reviewerSearchGithub ? "pullRequestSidePanel.approvals.search.error" : "pullRequestSidePanel.approvals.search.error.gitlab",
            defaultMessage: reviewerSearchGithub ? "Couldn’t search GitHub users" : "Couldn’t search GitLab users",
          }));
        }
      }).catch((reason) => {
        if (seq !== reviewerSeq.current) return;
        setReviewerResults([]);
        setReviewerIncomplete(false);
        setReviewerError(reason instanceof Error ? reason.message : String(reason));
      }).finally(() => {
        if (seq === reviewerSeq.current) setReviewerLoading(false);
      });
    }, query ? 200 : 0);
    return () => window.clearTimeout(timer);
  }, [reviewerOpen, reviewerInput, reviewerRetry, reviewerSearchGithub]);

  // Codex codeReview.labels.*: repository label catalog with pagination + search.
  useEffect(() => {
    let cancelled = false;
    setCatalogLoading(true);
    setCatalogError("");
    setCatalogUnavailable(false);
    void loadLabelCatalogRef.current(1).then((page) => {
      if (cancelled) return;
      setCatalog(page.items ?? []);
      setCatalogPage(page.page || 1);
      setCatalogHasMore(Boolean(page.hasMore));
      setCatalogUnavailable(Boolean(page.unavailable));
      if (page.unavailable) {
        setCatalogError(formatMessageRef.current({ id: "codeReview.labels.unavailable", defaultMessage: "Labels unavailable" }));
      }
    }).catch((reason) => {
      if (cancelled) return;
      setCatalog([]);
      setCatalogHasMore(false);
      setCatalogError(reason instanceof Error ? reason.message : String(reason));
    }).finally(() => {
      if (!cancelled) setCatalogLoading(false);
    });
    return () => { cancelled = true; };
  }, [detail.number, detail.provider, catalogRetry]);

  const appliedLabelNames = useMemo(() => new Set(labels.map((item) => item.name.toLowerCase())), [labels]);
  const catalogQuery = labelQuery.trim().toLowerCase();
  const availableCatalogLabels = useMemo(() => {
    const candidates = catalog.filter((item) => !appliedLabelNames.has(item.name.toLowerCase()));
    if (!catalogQuery) return candidates;
    return candidates.filter((item) => (
      item.name.toLowerCase().includes(catalogQuery)
      || (item.description ?? "").toLowerCase().includes(catalogQuery)
    ));
  }, [catalog, appliedLabelNames, catalogQuery]);

  const submitReviewer = async (raw: string) => {
    const clean = raw.trim().replace(/^@/, "");
    if (!clean || reviewerBusy || busyAction) return;
    setReviewerBusy(clean);
    try {
      const ok = await onAddReviewer(clean);
      if (ok) {
        setReviewerInput("");
        setReviewerResults((prev) => prev.filter((item) => item.login.toLowerCase() !== clean.toLowerCase()));
      }
    } finally {
      setReviewerBusy("");
    }
  };

  const removeReviewer = async (login: string) => {
    if (reviewerBusy || busyAction) return;
    setReviewerBusy(login);
    try { await onRemoveReviewer(login); } finally { setReviewerBusy(""); }
  };

  const applyLabel = async (name: string) => {
    if (labelBusy || busyAction) return;
    setLabelBusy(name);
    try {
      const ok = await onAddLabel(name);
      if (ok) setLabelQuery("");
    } finally {
      setLabelBusy("");
    }
  };

  const removeLabel = async (name: string) => {
    if (labelBusy || busyAction) return;
    setLabelBusy(name);
    try { await onRemoveLabel(name); } finally { setLabelBusy(""); }
  };

  const loadMoreLabels = async () => {
    if (catalogLoading || !catalogHasMore) return;
    setCatalogLoading(true);
    setCatalogError("");
    try {
      const page = await loadLabelCatalogRef.current(catalogPage + 1);
      setCatalog((prev) => {
        const names = new Set(prev.map((item) => item.name));
        return [...prev, ...(page.items ?? []).filter((item) => !names.has(item.name))];
      });
      setCatalogPage(page.page || catalogPage + 1);
      setCatalogHasMore(Boolean(page.hasMore));
    } catch (reason) {
      setCatalogError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setCatalogLoading(false);
    }
  };

  return (
    <aside className="mc-cr-sidepanel" aria-label={isEn ? "Pull request side panel" : "Pull Request 侧栏"} data-testid="pr-side-panel">
      {/* 1. Status & Lifecycle */}
      <section className="mc-cr-panel-section">
        <h4>{isEn ? "Status" : "状态控制"}</h4>
        <div className="mc-cr-status-pills">
          <span className="mc-cr-badge" data-tone={detail.isDraft ? "muted" : normalizedState === "MERGED" ? "purple" : normalizedState === "CLOSED" ? "danger" : "success"}>
            {detail.isDraft ? (isEn ? "Draft" : "草稿") : normalizedState}
          </span>
          {detail.reviewDecision && <span className="mc-cr-badge">{detail.reviewDecision}</span>}
          {detail.autoMergeRequest?.enabled && (
            <span className="mc-cr-badge" data-tone="info">{isEn ? "Auto-merge on" : "已开启自动合并"}</span>
          )}
        </div>
        <div className="mc-cr-inline-actions">
          {normalizedState === "OPEN" && (
            <button
              type="button"
              className="mc-cr-btn"
              disabled={Boolean(busyAction)}
              onClick={() => onUpdateState(detail.isDraft ? "ready" : "draft")}
            >
              {detail.isDraft ? (isEn ? "Mark ready for review" : "标记为可审阅") : (isEn ? "Convert to draft" : "转为草稿")}
            </button>
          )}
          {normalizedState !== "MERGED" && (
            <button
              type="button"
              className="mc-cr-btn"
              data-danger={normalizedState === "OPEN" ? "true" : undefined}
              disabled={Boolean(busyAction)}
              onClick={() => onUpdateState(normalizedState === "OPEN" ? "close" : "reopen")}
            >
              {normalizedState === "OPEN" ? (isEn ? `Close ${itemLabel}` : `关闭 ${itemLabel}`) : (isEn ? `Reopen ${itemLabel}` : "重新打开")}
            </button>
          )}
        </div>
      </section>

      {/* 2. CI Checks with live elapsed + Fix / Fix all */}
      <section className="mc-cr-panel-section" data-testid="pr-checks-section">
        <div className="mc-cr-section-head">
          <h4>{isEn ? `Checks (${checks.length})` : `状态检查 (${checks.length})`}</h4>
          {failedChecks.length > 0 && (
            <button
              type="button"
              className="mc-cr-btn"
              data-testid="pr-checks-fix-all"
              onClick={() => onFixAllChecks(failedChecks)}
            >
              <Sparkles size={12} aria-hidden="true" />
              <span>{isEn ? `Fix all (${failedChecks.length})` : `全部修复 (${failedChecks.length})`}</span>
            </button>
          )}
        </div>
        {checks.length === 0 ? (
          <p className="mc-cr-muted">{isEn ? "No CI status checks reported." : "暂无 CI 状态检查记录。"}</p>
        ) : (
          <div className="mc-cr-check-groups">
            {failedChecks.length > 0 && (
              <div className="mc-cr-check-group">
                <strong className="mc-cr-check-group-title" data-tone="danger">
                  {isEn ? `Failed (${failedChecks.length})` : `失败 (${failedChecks.length})`}
                </strong>
                {failedChecks.map((check, idx) => (
                  <div key={`fail:${idx}`} className="mc-cr-check-row">
                    <span className="mc-cr-check-name" title={check.name || check.context}>
                      <AlertTriangle size={12} aria-hidden="true" />
                      {check.name || check.context || (isEn ? "Check" : "检查项")}
                    </span>
                    <div className="mc-cr-check-actions">
                      {check.detailsUrl && (
                        <button type="button" className="mc-icon-btn" aria-label={isEn ? "Open check log" : "打开检查日志"} onClick={() => onOpenCheckUrl(check.detailsUrl!)}>
                          <ExternalLink size={12} aria-hidden="true" />
                        </button>
                      )}
                      <button
                        type="button"
                        className="mc-cr-link-btn"
                        data-testid={`pr-check-fix-${idx}`}
                        onClick={() => onFixCheck(check)}
                      >
                        {isEn ? "Fix" : "修复"}
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}

            {runningChecks.length > 0 && (
              <div className="mc-cr-check-group">
                <strong className="mc-cr-check-group-title" data-tone="warning">
                  {isEn ? `In progress (${runningChecks.length})` : `运行中 (${runningChecks.length})`}
                </strong>
                {runningChecks.map((check, idx) => {
                  const elapsed = formatCheckElapsed(check.startedAt, nowMs);
                  return (
                    <div key={`run:${idx}`} className="mc-cr-check-row">
                      <span className="mc-cr-check-name">
                        <LoaderCircle size={12} className="animate-spin" aria-hidden="true" />
                        {check.name || check.context || (isEn ? "Running check" : "运行中检查")}
                      </span>
                      {elapsed && (
                        <span className="mc-cr-elapsed" data-testid={`pr-check-elapsed-${idx}`}>
                          <Clock size={11} aria-hidden="true" />
                          {elapsed}
                        </span>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            {passedChecks.length > 0 && (
              <details className="mc-cr-check-group">
                <summary className="mc-cr-check-group-title" data-tone="success">
                  {isEn ? `Passed (${passedChecks.length})` : `已通过 (${passedChecks.length})`}
                </summary>
                {passedChecks.map((check, idx) => (
                  <div key={`pass:${idx}`} className="mc-cr-check-row">
                    <span className="mc-cr-check-name">
                      <Check size={12} aria-hidden="true" />
                      {check.name || check.context || (isEn ? "Check" : "检查项")}
                    </span>
                  </div>
                ))}
              </details>
            )}
          </div>
        )}
      </section>

      {/* 3. Reviewers & Approvals */}
      <section className="mc-cr-panel-section" data-testid="pr-reviewers-section">
        <h4>{isEn ? "Reviewers & Approvals" : "审阅人与审批"}</h4>
        <div className="mc-cr-list-stack">
          {reviews.map((rev, idx) => {
            const login = rev.author?.login || rev.author?.name || "reviewer";
            const olderRevision = rev.state === "APPROVED" && detail.headRefOid && rev.commitOid && rev.commitOid !== detail.headRefOid;
            const label = rev.state === "APPROVED"
              ? (olderRevision ? (isEn ? "Approved on an older revision" : "已批准旧版本") : (isEn ? "Approved" : "已批准"))
              : rev.state === "CHANGES_REQUESTED"
                ? (isEn ? "Requested changes" : "要求修改")
                : rev.state;
            return (
              <div key={`rev:${rev.id ?? idx}`} className="mc-cr-kv-row">
                <span><UserRound size={12} aria-hidden="true" /> @{login}</span>
                <span className="mc-cr-badge" data-tone={rev.state === "APPROVED" ? "success" : rev.state === "CHANGES_REQUESTED" ? "danger" : "muted"}>
                  {label}
                </span>
              </div>
            );
          })}
          {requestedReviewers.map((req, idx) => {
            const login = req.login || req.name || "";
            if (!login) return null;
            return (
              <div key={`req:${login}:${idx}`} className="mc-cr-kv-row">
                <span><UserRound size={12} aria-hidden="true" /> @{login}</span>
                <div className="mc-cr-check-actions">
                  <span className="mc-cr-badge">{isEn ? "Requested" : "待审阅"}</span>
                  <button type="button" className="mc-icon-btn" aria-label={isEn ? `Remove reviewer ${login}` : `移除审阅人 ${login}`} disabled={Boolean(reviewerBusy) || Boolean(busyAction)} onClick={() => { void removeReviewer(login); }}>
                    <X size={11} aria-hidden="true" />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
        <form
          className="mc-cr-mini-form"
          onSubmit={(event) => {
            event.preventDefault();
            void submitReviewer(reviewerInput);
          }}
        >
          <input
            type="text"
            role="combobox"
            aria-expanded={reviewerOpen}
            aria-controls="pr-reviewer-results"
            aria-autocomplete="list"
            data-testid="pr-reviewer-search"
            aria-label={formatMessage({
              id: isGitLab ? "pullRequestSidePanel.approvals.search.ariaLabel.gitlab" : "pullRequestSidePanel.approvals.search.ariaLabel",
              defaultMessage: isGitLab ? "Search GitLab users" : "Search GitHub users",
            })}
            placeholder={formatMessage({ id: "pullRequestSidePanel.approvals.search.placeholder", defaultMessage: "Request review from…" })}
            value={reviewerInput}
            onFocus={() => setReviewerOpen(true)}
            onChange={(event) => {
              setReviewerInput(event.target.value);
              setReviewerOpen(true);
            }}
            onKeyDown={(event) => {
              if (event.key === "Escape") setReviewerOpen(false);
            }}
          />
          <button type="submit" className="mc-cr-btn" disabled={!reviewerInput.trim() || Boolean(busyAction) || Boolean(reviewerBusy)}>
            <Plus size={12} aria-hidden="true" />
          </button>
        </form>
        {reviewerOpen && (
          <div className="mc-cr-combobox" id="pr-reviewer-results" role="listbox" aria-label={formatMessage({ id: "pullRequestSidePanel.approvals.open", defaultMessage: "Request reviewers" })}>
            {reviewerLoading ? (
              <div className="mc-cr-muted" role="status" data-testid="pr-reviewer-loading">
                {formatMessage({ id: "pullRequestSidePanel.approvals.search.loading", defaultMessage: "Searching…" })}
              </div>
            ) : reviewerError ? (
              <div className="mc-cr-reason" role="alert" data-testid="pr-reviewer-error">
                <span>
                  {formatMessage({
                    id: isGitLab ? "pullRequestSidePanel.approvals.search.error.gitlab" : "pullRequestSidePanel.approvals.search.error",
                    defaultMessage: isGitLab ? "Couldn’t search GitLab users" : "Couldn’t search GitHub users",
                  })}
                </span>
                <button type="button" className="mc-cr-link-btn" data-testid="pr-reviewer-retry" onClick={() => setReviewerRetry((value) => value + 1)}>
                  {formatMessage({ id: "pullRequestSidePanel.approvals.search.retry", defaultMessage: "Retry" })}
                </button>
              </div>
            ) : reviewerResults.length === 0 ? (
              <div className="mc-cr-muted" data-testid="pr-reviewer-empty">
                {reviewerInput.trim()
                  ? formatMessage({ id: "pullRequestSidePanel.approvals.search.empty", defaultMessage: "No users found" })
                  : formatMessage({
                    id: isGitLab ? "pullRequestSidePanel.approvals.search.prompt.gitlab" : "pullRequestSidePanel.approvals.search.prompt",
                    defaultMessage: isGitLab ? "Search by name or GitLab username" : "Search by name or GitHub username",
                  })}
              </div>
            ) : (
              reviewerResults.map((candidate) => {
                const alreadyRequested = requestedReviewers.some((req) => (req.login || req.name || "").toLowerCase() === candidate.login.toLowerCase());
                const busy = reviewerBusy === candidate.login;
                return (
                  <button
                    key={candidate.login}
                    type="button"
                    role="option"
                    aria-selected={alreadyRequested}
                    className="mc-cr-combobox-option"
                    data-testid={`pr-reviewer-option:${candidate.login}`}
                    disabled={alreadyRequested || Boolean(reviewerBusy) || Boolean(busyAction)}
                    onClick={() => { void submitReviewer(candidate.login); }}
                  >
                    <UserRound size={12} aria-hidden="true" />
                    <span>{candidate.name || candidate.login}</span>
                    <span className="mc-cr-muted">@{candidate.login}</span>
                    {busy && <LoaderCircle size={11} className="animate-spin" aria-hidden="true" />}
                    {alreadyRequested && <span className="mc-cr-badge">{isEn ? "Requested" : "待审阅"}</span>}
                  </button>
                );
              })
            )}
            {reviewerIncomplete && (
              <p className="mc-cr-muted" data-testid="pr-reviewer-incomplete">
                {formatMessage({ id: "codeReview.inbox.reviewersIncomplete", defaultMessage: "Reviewer list incomplete" })}
              </p>
            )}
          </div>
        )}
      </section>

      {/* 4. Labels */}
      <section className="mc-cr-panel-section" data-testid="pr-labels-section">
        <div className="mc-cr-section-head">
          <h4>{formatMessage({ id: "codeReview.labels.heading", defaultMessage: "Labels" })}</h4>
          <span className="mc-cr-muted" data-testid="pr-labels-count">
            {formatMessage(
              { id: "codeReview.labels.count", defaultMessage: "{count, plural, =0 {No labels} one {# label} other {# labels}}" },
              { count: labels.length },
            )}
          </span>
        </div>
        <div className="mc-cr-tag-list">
          {labels.length === 0 ? (
            <span className="mc-cr-muted">
              {formatMessage({ id: "codeReview.labels.count", defaultMessage: "{count, plural, =0 {No labels} one {# label} other {# labels}}" }, { count: 0 })}
            </span>
          ) : (
            labels.map((lbl) => (
              <span key={lbl.name} className="mc-cr-tag" data-testid={`pr-label:${lbl.name}`}>
                <ListFilter size={11} aria-hidden="true" />
                <span>{lbl.name}</span>
                <button
                  type="button"
                  className="mc-icon-btn"
                  aria-label={formatMessage({ id: "codeReview.labels.remove", defaultMessage: "Remove {label}" }, { label: lbl.name })}
                  data-testid={`pr-label-remove:${lbl.name}`}
                  disabled={labelBusy === lbl.name || Boolean(busyAction)}
                  onClick={() => { void removeLabel(lbl.name); }}
                >
                  {labelBusy === lbl.name
                    ? <LoaderCircle size={10} className="animate-spin" aria-hidden="true" />
                    : <X size={10} aria-hidden="true" />}
                </button>
              </span>
            ))
          )}
        </div>
        <input
          type="search"
          className="mc-cr-mini-input"
          aria-label={formatMessage({ id: "codeReview.labels.search", defaultMessage: "Search labels" })}
          placeholder={formatMessage({ id: "codeReview.labels.search", defaultMessage: "Search labels" })}
          data-testid="pr-labels-search"
          value={labelQuery}
          onChange={(event) => setLabelQuery(event.target.value)}
        />
        <div className="mc-cr-label-catalog" data-testid="pr-label-catalog">
          {catalogUnavailable ? (
            <span className="mc-cr-muted" data-testid="pr-labels-unavailable">
              {formatMessage({ id: "codeReview.labels.unavailable", defaultMessage: "Labels unavailable" })}
            </span>
          ) : catalogLoading && catalog.length === 0 ? (
            <span className="mc-cr-muted" role="status" data-testid="pr-labels-loading">
              <LoaderCircle size={11} className="animate-spin" aria-hidden="true" />
              {formatMessage({ id: "codeReview.labels.catalogLoading", defaultMessage: "Loading labels…" })}
            </span>
          ) : catalogError && catalog.length === 0 ? (
            <div className="mc-cr-reason" role="alert" data-testid="pr-labels-error">
              <span>{formatMessage({ id: "codeReview.labels.catalogFailed", defaultMessage: "Couldn’t load repository labels" })}</span>
              <button type="button" className="mc-cr-link-btn" data-testid="pr-labels-retry" onClick={() => setCatalogRetry((value) => value + 1)}>
                {t("重试")}
              </button>
            </div>
          ) : catalog.length === 0 ? (
            <span className="mc-cr-muted" data-testid="pr-labels-empty">
              {formatMessage({ id: "codeReview.labels.catalogEmpty", defaultMessage: "No repository labels" })}
            </span>
          ) : availableCatalogLabels.length === 0 ? (
            <span className="mc-cr-muted" data-testid="pr-labels-no-matches">
              {formatMessage({ id: "codeReview.labels.noMatches", defaultMessage: "No matching labels" })}
            </span>
          ) : (
            availableCatalogLabels.map((lbl) => (
              <button
                key={lbl.name}
                type="button"
                className="mc-cr-label-option"
                data-testid={`pr-label-option:${lbl.name}`}
                aria-label={`${formatMessage({ id: "codeReview.labels.apply", defaultMessage: "Apply labels" })}: ${lbl.name}`}
                disabled={Boolean(labelBusy) || Boolean(busyAction)}
                onClick={() => { void applyLabel(lbl.name); }}
              >
                <span className="mc-cr-label-dot" style={lbl.color ? { background: lbl.color } : undefined} aria-hidden="true" />
                <span>{lbl.name}</span>
                {lbl.description && <span className="mc-cr-muted">{lbl.description}</span>}
                {labelBusy === lbl.name
                  ? <LoaderCircle size={11} className="animate-spin" aria-hidden="true" />
                  : <Plus size={11} aria-hidden="true" />}
              </button>
            ))
          )}
          {catalogHasMore && !catalogUnavailable && (
            <button
              type="button"
              className="mc-cr-link-btn"
              data-testid="pr-labels-more"
              disabled={catalogLoading}
              onClick={() => { void loadMoreLabels(); }}
            >
              {formatMessage({ id: "codeReview.labels.more", defaultMessage: "Load more labels" })}
            </button>
          )}
        </div>
        {catalogError && catalog.length > 0 && (
          <div className="mc-cr-reason" role="alert" data-testid="pr-labels-error">
            <span>{formatMessage({ id: "codeReview.labels.readFailed", defaultMessage: "Couldn’t load labels" })}</span>
            <button type="button" className="mc-cr-link-btn" onClick={() => setCatalogRetry((value) => value + 1)}>
              {t("重试")}
            </button>
          </div>
        )}
      </section>

      {/* 5. Associated threads & Stack info */}
      <section className="mc-cr-panel-section">
        <h4>{isEn ? "Branch Stack & Threads" : "分支栈与关联对话"}</h4>
        <div className="mc-cr-stack-line">
          <code>{detail.baseRefName}</code> ← <code>{detail.headRefName}</code>
        </div>
        {associatedThreads.length === 0 ? (
          <p className="mc-cr-muted">{isEn ? "No associated chat threads yet." : "暂无关联审查对话。"}</p>
        ) : (
          <div className="mc-cr-list-stack">
            {associatedThreads.map((thread) => (
              <button key={thread.id} type="button" className="mc-cr-link-btn" onClick={() => onOpenThread(thread.id)}>
                {thread.title}
              </button>
            ))}
          </div>
        )}
      </section>
    </aside>
  );
}

type MergeMethod = GitPreferences["pull_request_merge_method"] | "rebase";

export function PullRequestMergeModal({
  open,
  detail,
  targetSummary,
  onClose,
  onMerge,
  onToggleAutoMerge,
  onSendCliToChat,
}: {
  open: boolean;
  detail: WorkspacePullRequestDetail;
  targetSummary?: string;
  onClose: () => void;
  onMerge: (options: { method: MergeMethod; headSha?: string }) => Promise<PullRequestMutationResult>;
  onToggleAutoMerge: (options: { enabled: boolean; method: MergeMethod; headSha?: string }) => Promise<PullRequestMutationResult>;
  onSendCliToChat: (command: string, reason: string) => void;
}) {
  const { t: tr, locale } = useI18n();
  const isEn = locale === "en-US";
  const dialogRef = useFocusTrap(open);
  useWorkbenchFocusGuard(open);
  useEscapeKey(onClose, open, dialogRef);
  const isGitLab = detail.provider === "gitlab";
  const numberPrefix = isGitLab ? "!" : "#";
  const allowed = {
    merge: detail.allowMergeCommit !== false,
    squash: detail.allowSquashMerge !== false,
    rebase: detail.allowRebaseMerge !== false,
  };
  // Codex 49173 worker.js returns squash then merge. MiniCode also supports rebase.
  const allowedMethods = (["squash", "merge", "rebase"] as const).filter((id) => allowed[id]);
  const [preferredMethod, setPreferredMethod] = useState<GitPreferences["pull_request_merge_method"] | null>(null);
  const [selectedMethod, setSelectedMethod] = useState<MergeMethod | null>(null);
  const requestedMethod = selectedMethod ?? preferredMethod ?? "merge";
  const method = allowed[requestedMethod] ? requestedMethod : allowedMethods[0] ?? requestedMethod;
  const methodReady = allowedMethods.length === 1
    || (allowedMethods.length > 0 && (selectedMethod !== null || preferredMethod !== null));
  const [expectedSha, setExpectedSha] = useState(detail.headRefOid ?? "");
  const [busy, setBusy] = useState(false);
  const [resultError, setResultError] = useState<PullRequestMutationResult | null>(null);

  useEffect(() => {
    setExpectedSha(detail.headRefOid ?? "");
    setResultError(null);
  }, [detail.number, detail.headRefOid, detail.provider, detail.host, detail.owner, detail.repo, detail.url, open]);

  useEffect(() => {
    if (!open) return;
    setSelectedMethod(null);
    setPreferredMethod(null);
    const controller = new AbortController();
    const { signal } = controller;
    void fetchWithTimeout(new URL("/api/settings/git", apiBase()), { headers: authHeaders(), signal })
      .then(async (response) => response.ok ? await response.json() as GitPreferences : null)
      .catch(() => null)
      .then((preferences) => {
        if (!signal.aborted) setPreferredMethod(preferences?.pull_request_merge_method === "squash" ? "squash" : "merge");
      });
    return () => controller.abort();
  }, [detail.number, detail.provider, detail.host, detail.owner, detail.repo, detail.url, open]);

  const eligibility = useMemo(() => {
    const base = evaluatePullRequestMergeEligibility(detail, {
      expectedHeadSha: expectedSha,
      allowMergeCommit: detail.allowMergeCommit,
      selectedMethod: method,
    });
    if (detail.verifiedRemote === false) {
      return {
        allowed: false,
        canAutoMerge: false,
        reasons: [
          ...base.reasons,
          {
            code: "blocked" as const,
            severity: "blocking" as const,
            message: isEn
              ? "Remote PR/MR details have not been verified; merging is disabled to prevent targeting the wrong repository."
              : "尚未验证远端 PR/MR 真实详情，已禁止合并以防止误操作其他仓库。",
          },
        ],
      };
    }
    return base;
  }, [detail, expectedSha, method, isEn]);

  if (!open) return null;

  const autoMergeEnabled = Boolean(detail.autoMergeRequest?.enabled);
  const canConfirm = !busy && methodReady && eligibility.allowed;
  const canToggleAutoMerge = !busy && (autoMergeEnabled || methodReady) && eligibility.canAutoMerge;

  const handleConfirmMerge = async () => {
    if (!canConfirm) return;
    setBusy(true);
    setResultError(null);
    try {
      const res = await onMerge({ method, headSha: expectedSha.trim() || undefined });
      if (res.ok) onClose();
      else setResultError(res);
    } finally {
      setBusy(false);
    }
  };

  const handleAutoMerge = async () => {
    if (!canToggleAutoMerge) return;
    setBusy(true);
    setResultError(null);
    try {
      const res = await onToggleAutoMerge({
        enabled: !autoMergeEnabled,
        method,
        headSha: expectedSha.trim() || undefined,
      });
      if (res.ok) onClose();
      else setResultError(res);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mc-cr-modal-backdrop" onClick={onClose}>
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="mc-cr-modal"
        role="dialog"
        aria-modal="true"
        aria-label={isEn ? `Merge ${isGitLab ? "merge request" : "pull request"} ${numberPrefix}${detail.number}` : `合并 ${isGitLab ? "Merge Request" : "Pull Request"} ${numberPrefix}${detail.number}`}
        data-testid="pr-merge-modal"
        onClick={(event) => event.stopPropagation()}
      >
        <header className="mc-cr-modal-head">
          <h3><GitMerge size={16} aria-hidden="true" /> {isEn ? `Merge ${numberPrefix}${detail.number}` : `合并 ${numberPrefix}${detail.number}`}</h3>
          <button type="button" className="mc-icon-btn" aria-label={tr("关闭")} onClick={onClose}><X size={15} /></button>
        </header>

        <div className="mc-cr-modal-body">
          {targetSummary && (
            <div className="mc-cr-muted" data-testid="pr-merge-target-identity" style={{ fontSize: "var(--text-xs)" }}>
              {isEn ? "Target:" : "目标仓库："} <code>{targetSummary}</code>
            </div>
          )}
          <div className="mc-cr-strategy-list" role="radiogroup" aria-label={isEn ? "Merge strategy" : "合并策略"}>
            {(
              [
                ["merge", isEn ? "Merge commit" : "合并提交（Merge commit）", isEn ? "All commits added to base branch via a merge commit" : "保留全部提交并生成合并提交"],
                ["squash", isEn ? "Squash and merge" : "压缩合并（Squash）", isEn ? "Combine all commits into one commit on base branch" : "将所有提交压缩为单个提交合入基础分支"],
                ["rebase", isEn ? "Rebase and merge" : "变基合并（Rebase）", isEn ? "Rebase commits onto base branch linearly" : "将提交线性变基到基础分支"],
              ] as const
            ).map(([id, label, desc]) => (
              <button
                key={id}
                type="button"
                role="radio"
                aria-checked={methodReady && method === id}
                disabled={busy || !allowed[id]}
                className="mc-cr-strategy-card"
                data-active={methodReady && method === id ? "true" : "false"}
                onClick={() => setSelectedMethod(id)}
              >
                <strong>{label}</strong>
                <span>{desc}</span>
              </button>
            ))}
          </div>

          <label className="mc-cr-field">
            <span>{isEn ? "Match Head SHA (safety guard)" : "Head SHA 安全校验"}</span>
            <input
              type="text"
              value={expectedSha}
              placeholder={isEn ? "Optional commit SHA to guard against races" : "可选：校验最新提交 SHA 防止竞态误并"}
              onChange={(event) => setExpectedSha(event.target.value)}
            />
          </label>

          {eligibility.reasons.length > 0 && (
            <div className="mc-cr-reasons" data-testid="pr-merge-reasons">
              {eligibility.reasons.map((reason, idx) => (
                <div key={`${reason.code}:${idx}`} className="mc-cr-reason" data-code={reason.code} data-severity={reason.severity} role="alert">
                  <AlertTriangle size={13} aria-hidden="true" />
                  <span>{reason.message}</span>
                </div>
              ))}
            </div>
          )}

          {resultError && !resultError.ok && (
            <div className="mc-cr-reason" data-severity="blocking" role="alert">
              <div style={{ display: "grid", gap: 6 }}>
                <span>{resultError.message}</span>
                {resultError.suggestedCliCommand && (
                  <button
                    type="button"
                    className="mc-cr-btn"
                    onClick={() => {
                      onSendCliToChat(resultError.suggestedCliCommand!, resultError.message);
                      onClose();
                    }}
                  >
                    <Sparkles size={12} aria-hidden="true" />
                    <span>{isEn ? "Run via Agent in chat" : "通过智能体在对话中执行"}</span>
                  </button>
                )}
              </div>
            </div>
          )}
        </div>

        <footer className="mc-cr-modal-footer">
          <button
            type="button"
            className="mc-cr-btn"
            data-testid="pr-auto-merge-btn"
            disabled={!canToggleAutoMerge}
            onClick={() => { void handleAutoMerge(); }}
          >
            {autoMergeEnabled ? (isEn ? "Disable auto-merge" : "关闭自动合并") : (isEn ? "Enable auto-merge" : "开启自动合并")}
          </button>
          <button type="button" className="mc-cr-btn" onClick={onClose} disabled={busy}>{tr("取消")}</button>
          <button
            type="button"
            className="mc-cr-btn"
            data-primary="true"
            data-testid="pr-confirm-merge-btn"
            disabled={!canConfirm}
            onClick={() => { void handleConfirmMerge(); }}
          >
            {busy ? <LoaderCircle size={13} className="animate-spin" aria-hidden="true" /> : null}
            <span>{isEn ? "Confirm merge" : "确认合并"}</span>
          </button>
        </footer>
      </div>
    </div>
  );
}

export function PullRequestSubmitReviewModal({
  open,
  detail,
  targetSummary,
  observedHeadSha,
  pendingCommentsCount,
  pendingComments = [],
  summary: controlledSummary,
  onSummaryChange,
  onClose,
  onSubmit,
  onDiscardPending,
  onRefreshDetail,
  onAcknowledgeHead,
  onSendCliToChat,
}: {
  open: boolean;
  detail: WorkspacePullRequestDetail;
  targetSummary?: string;
  observedHeadSha?: string;
  pendingCommentsCount: number;
  pendingComments?: WorkspacePullRequestComment[];
  summary?: string;
  onSummaryChange?: (next: string) => void;
  onClose: () => void;
  onSubmit: (payload: { event: "APPROVE" | "REQUEST_CHANGES" | "COMMENT"; body: string }) => Promise<PullRequestMutationResult>;
  onDiscardPending: () => Promise<boolean> | boolean | void;
  onRefreshDetail?: () => Promise<void>;
  onAcknowledgeHead?: (headSha: string) => void;
  onSendCliToChat: (command: string, reason: string) => void;
}) {
  const { t: tr, locale } = useI18n();
  const isEn = locale === "en-US";
  const dialogRef = useFocusTrap(open);
  useWorkbenchFocusGuard(open);
  useEscapeKey(onClose, open, dialogRef);
  const [decision, setDecision] = useState<"COMMENT" | "APPROVE" | "REQUEST_CHANGES">("COMMENT");
  const [localSummary, setLocalSummary] = useState("");
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [resultError, setResultError] = useState<PullRequestMutationResult | null>(null);

  const summary = controlledSummary !== undefined ? controlledSummary : localSummary;
  const setSummary = (next: string) => {
    if (onSummaryChange) onSummaryChange(next);
    else setLocalSummary(next);
  };

  useEffect(() => {
    if (!open) {
      setResultError(null);
    }
  }, [open, detail.number, detail.provider]);

  if (!open) return null;

  const headChanged = Boolean(observedHeadSha && detail.headRefOid && observedHeadSha !== detail.headRefOid);
  const remoteHeadChangedError = Boolean(
    resultError && !resultError.ok && (
      resultError.code === "head_changed"
      || /head changed/i.test(resultError.message)
    ),
  );
  const activeHeadSha = observedHeadSha || detail.headRefOid;

  const handleRefresh = async () => {
    if (!onRefreshDetail || refreshing) return;
    setRefreshing(true);
    try {
      await onRefreshDetail();
      setResultError(null);
    } finally {
      setRefreshing(false);
    }
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy) return;
    if (headChanged) {
      setResultError({
        ok: false,
        code: "head_changed",
        expectedHeadSha: observedHeadSha,
        currentHeadSha: detail.headRefOid,
        message: isEn
          ? `Head commit changed (${observedHeadSha?.slice(0, 7)} → ${detail.headRefOid?.slice(0, 7)}). Re-review the latest diff and confirm the new head before submitting.`
          : `Head 提交已变更（${observedHeadSha?.slice(0, 7)} → ${detail.headRefOid?.slice(0, 7)}），请核对最新代码并确认采用新 Head 后再提交。`,
      });
      return;
    }
    if (decision === "REQUEST_CHANGES" && !summary.trim() && pendingCommentsCount === 0) {
      setResultError({
        ok: false,
        message: isEn ? "Provide feedback when requesting changes." : "选择“要求修改”时请填写审阅说明或至少保留一条待提交评论。",
      });
      return;
    }
    setBusy(true);
    setResultError(null);
    try {
      const res = await onSubmit({ event: decision, body: summary });
      if (res.ok) {
        setSummary("");
        onClose();
      } else {
        setResultError(res);
      }
    } finally {
      setBusy(false);
    }
  };

  const handleDiscard = async () => {
    if (busy) return;
    const confirmed = await showConfirm({
      title: isEn ? "Discard pending review?" : "放弃待提交的审阅草稿？",
      message: isEn
        ? `This will discard ${pendingCommentsCount} pending review comment(s) and your summary.`
        : `将丢弃 ${pendingCommentsCount} 条待提交评论草稿与当前审阅总结，无法撤销。`,
      confirmLabel: isEn ? "Discard review" : "确认放弃",
      danger: true,
    });
    if (!confirmed) return;
    setBusy(true);
    try {
      const discarded = await onDiscardPending();
      if (discarded !== false) {
        setSummary("");
        setResultError(null);
        onClose();
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div ref={dialogRef} tabIndex={-1} className="mc-cr-modal-backdrop" onClick={onClose}>
      <form
        className="mc-cr-modal"
        role="dialog"
        aria-modal="true"
        aria-label={isEn ? "Submit review" : "提交代码审查"}
        data-testid="pr-submit-review-modal"
        onClick={(event) => event.stopPropagation()}
        onSubmit={(event) => { void handleSubmit(event); }}
      >
        <header className="mc-cr-modal-head">
          <h3>
            {isEn ? "Submit review" : "提交审查"}
            {pendingCommentsCount > 0 && (
              <span className="mc-cr-badge" data-tone="info">
                {isEn ? `${pendingCommentsCount} pending` : `${pendingCommentsCount} 条待提交`}
              </span>
            )}
          </h3>
          <button type="button" className="mc-icon-btn" aria-label={tr("关闭")} onClick={onClose}><X size={15} /></button>
        </header>

        <div className="mc-cr-modal-body">
          {(targetSummary || activeHeadSha) && (
            <div className="mc-cr-muted" data-testid="pr-review-target-meta" style={{ fontSize: "var(--text-xs)", display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
              {targetSummary && <span>{isEn ? "Target:" : "目标："} <code>{targetSummary}</code></span>}
              {activeHeadSha && <span>{isEn ? "Reviewed head:" : "绑定版本："} <code>{activeHeadSha.slice(0, 7)}</code></span>}
            </div>
          )}

          {headChanged && (
            <div className="mc-cr-reason" data-severity="blocking" role="alert" data-testid="pr-review-head-stale">
              <AlertTriangle size={13} aria-hidden="true" />
              <div style={{ display: "grid", gap: 6 }}>
                <span>
                  {isEn
                    ? `New commits arrived since you started reviewing (${observedHeadSha?.slice(0, 7)} → ${detail.headRefOid?.slice(0, 7)}). Re-check changed files before submitting.`
                    : `自开始审阅以来 PR 已有新提交（${observedHeadSha?.slice(0, 7)} → ${detail.headRefOid?.slice(0, 7)}），请确认最新变更后再提交。`}
                </span>
                <div className="mc-cr-inline-actions">
                  {onRefreshDetail && (
                    <button type="button" className="mc-cr-btn" disabled={refreshing} onClick={() => { void handleRefresh(); }}>
                      {isEn ? "Refresh details" : "刷新最新详情"}
                    </button>
                  )}
                  {onAcknowledgeHead && detail.headRefOid && (
                    <button
                      type="button"
                      className="mc-cr-btn"
                      data-testid="pr-review-ack-head-btn"
                      onClick={() => {
                        onAcknowledgeHead(detail.headRefOid!);
                        setResultError(null);
                      }}
                    >
                      {isEn ? `Confirm reviewed ${detail.headRefOid.slice(0, 7)}` : `确认已审阅 ${detail.headRefOid.slice(0, 7)}`}
                    </button>
                  )}
                </div>
              </div>
            </div>
          )}

          {pendingComments.length > 0 && (
            <div className="mc-cr-list-stack" data-testid="pr-review-pending-preview" style={{ maxHeight: 140, overflow: "auto", padding: 8, border: "1px solid var(--border-subtle)", borderRadius: 8 }}>
              <strong style={{ fontSize: "var(--text-xs)" }}>
                {isEn ? "Pending review comments to publish" : "即将随本次审查发布的待提交评论"}
              </strong>
              {pendingComments.map((item) => {
                const anchor = item.path
                  ? (typeof item.line === "number"
                    ? `${item.path}:${item.line} (${item.side ?? "RIGHT"})`
                    : `${item.path} (${isEn ? "file" : "文件级"})`)
                  : (isEn ? "Summary comment" : "总评");
                return (
                  <div key={item.id} style={{ fontSize: "var(--text-xs)", display: "flex", gap: 6, alignItems: "baseline", justifyContent: "space-between" }}>
                    <code>{anchor}</code>
                    <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", flex: 1, textAlign: "right" }}>{item.body}</span>
                  </div>
                );
              })}
            </div>
          )}

          <div className="mc-cr-strategy-list" role="radiogroup" aria-label={isEn ? "Review decision" : "审查结论"}>
            {(
              [
                ["COMMENT", isEn ? "Comment" : "仅评论", isEn ? "General feedback without explicit approval" : "发表一般性意见，不批准也不阻止合并"],
                ["APPROVE", isEn ? "Approve" : "批准（Approve）", isEn ? "Approve merging these changes" : "批准合并本次变更"],
                ["REQUEST_CHANGES", isEn ? "Request changes" : "要求修改（Request changes）", isEn ? "Changes must be addressed before merging" : "在合入前必须先解决指出的问题"],
              ] as const
            ).map(([id, label, desc]) => (
              <button
                key={id}
                type="button"
                role="radio"
                aria-checked={decision === id}
                className="mc-cr-strategy-card"
                data-active={decision === id ? "true" : "false"}
                onClick={() => setDecision(id)}
              >
                <strong>{label}</strong>
                <span>{desc}</span>
              </button>
            ))}
          </div>

          <label className="mc-cr-field">
            <span>{isEn ? "Review summary" : "审阅总结"}</span>
            <textarea
              rows={4}
              placeholder={isEn ? "Leave a summary comment…" : "输入本次审阅总结…"}
              value={summary}
              onChange={(event) => setSummary(event.target.value)}
            />
          </label>

          {resultError && !resultError.ok && (
            <div className="mc-cr-reason" data-severity="blocking" role="alert" data-testid="pr-review-submit-error">
              <div style={{ display: "grid", gap: 6 }}>
                <span>{resultError.message}</span>
                <div className="mc-cr-inline-actions">
                  {remoteHeadChangedError && onRefreshDetail && (
                    <button
                      type="button"
                      className="mc-cr-btn"
                      data-testid="pr-review-refresh-after-stale"
                      disabled={refreshing}
                      onClick={() => { void handleRefresh(); }}
                    >
                      {isEn ? "Refresh latest PR head" : "刷新最新提交"}
                    </button>
                  )}
                  {resultError.suggestedCliCommand && !remoteHeadChangedError && (
                    <button
                      type="button"
                      className="mc-cr-btn"
                      onClick={() => {
                        onSendCliToChat(resultError.suggestedCliCommand!, resultError.message);
                        onClose();
                      }}
                    >
                      <Sparkles size={12} aria-hidden="true" />
                      <span>{isEn ? "Submit via Agent in chat" : "交给智能体执行提交"}</span>
                    </button>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>

        <footer className="mc-cr-modal-footer">
          {(pendingCommentsCount > 0 || summary.trim()) && (
            <button type="button" className="mc-cr-btn" data-danger="true" disabled={busy} onClick={() => { void handleDiscard(); }}>
              {isEn ? "Discard review" : "放弃草稿"}
            </button>
          )}
          <button type="button" className="mc-cr-btn" onClick={onClose} disabled={busy}>{tr("取消")}</button>
          <button type="submit" className="mc-cr-btn" data-primary="true" data-testid="pr-submit-review-confirm" disabled={busy || headChanged}>
            {busy ? <LoaderCircle size={13} className="animate-spin" aria-hidden="true" /> : null}
            <span>{isEn ? "Submit review" : "提交审查"}</span>
          </button>
        </footer>
      </form>
    </div>
  );
}
