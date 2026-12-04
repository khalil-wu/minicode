import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { desktop, isDesktop, openExternal } from "../desktop/runtime";
import { useFocusTrap } from "../hooks/useFocusTrap";
import { useI18n } from "../i18n";
import {
  ExternalLink,
  GitBranch,
  GitPullRequest,
  GitPullRequestClosed,
  GitPullRequestDraft,
  MessageSquarePlus,
  RefreshCw,
  X,
} from "../lib/icons";
import { pushToast } from "./ToastContainer";
import {
  checkoutWorkspacePullRequest,
  fetchWorkspacePullRequestDetail,
  fetchWorkspacePullRequests,
  type PullRequestFilterState,
  type WorkspacePullRequestDetail,
  type WorkspacePullRequestItem,
} from "../protocol/workspace-prs";
import { useAppStore } from "../stores";
import { consumePendingPullRequestSelection } from "../lib/changes-panel";
import "./CommandPalette.css";
import "./UnifiedSearchDialog.css";
import "./PullRequestsModal.css";

function PrStatusIcon({ item }: { item: WorkspacePullRequestItem }) {
  if (item.isDraft) {
    return <GitPullRequestDraft size={15} className="mc-pr-icon-draft" aria-hidden="true" />;
  }
  const normalized = item.state.toUpperCase();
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
  const { t: tr } = useI18n();
  const workingDirectory = useAppStore((s) => s.workingDirectory);
  const dialogRef = useFocusTrap(open);
  const inputRef = useRef<HTMLInputElement>(null);
  const [stateFilter, setStateFilter] = useState<PullRequestFilterState>("open");
  const [query, setQuery] = useState("");
  const [items, setItems] = useState<WorkspacePullRequestItem[]>([]);
  const [emptyReason, setEmptyReason] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [selectedNumber, setSelectedNumber] = useState<number | null>(null);
  const [detail, setDetail] = useState<WorkspacePullRequestDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState("");
  const [checkingOut, setCheckingOut] = useState(false);

  const loadList = useCallback(async () => {
    if (!workingDirectory) {
      setItems([]);
      setEmptyReason(tr("请先选择或打开一个工作区目录"));
      return;
    }
    setLoading(true);
    setError("");
    setEmptyReason("");
    try {
      const res = await fetchWorkspacePullRequests(workingDirectory, stateFilter);
      setItems(res.items);
      if (res.items.length === 0) {
        setEmptyReason(res.message || tr("当前筛选条件下暂无 Pull Request"));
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
      setItems([]);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [stateFilter, tr, workingDirectory]);

  useEffect(() => {
    if (!open) return;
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
    const onSelect = (event: Event) => {
      const detail = (event as CustomEvent<{ pullRequest?: string }>).detail;
      if (detail?.pullRequest) {
        consumePendingPullRequestSelection();
        applyTarget(detail.pullRequest);
      }
    };
    window.addEventListener("pull-requests:select", onSelect);
    void loadList();
    window.setTimeout(() => inputRef.current?.focus(), 0);
    return () => window.removeEventListener("pull-requests:select", onSelect);
  }, [open, loadList]);

  useEffect(() => {
    if (!open || !workingDirectory || selectedNumber == null) {
      setDetail(null);
      setDetailError("");
      return;
    }
    let cancelled = false;
    setDetailLoading(true);
    setDetailError("");
    void fetchWorkspacePullRequestDetail(workingDirectory, selectedNumber)
      .then((res) => {
        if (!cancelled) setDetail(res);
      })
      .catch((err) => {
        if (!cancelled) setDetailError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setDetailLoading(false);
      });
    return () => {
      cancelled = true;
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
    if (isDesktop() && desktop()?.openExternal) {
      void openExternal(url);
      return;
    }
    window.open(url, "_blank", "noopener");
  };

  const handleCheckout = async (prNumber: number) => {
    if (!workingDirectory || checkingOut) return;
    setCheckingOut(true);
    try {
      await checkoutWorkspacePullRequest(workingDirectory, prNumber);
      pushToast(tr("已检出 PR #{v0} 分支", { v0: prNumber }), "success");
    } catch (err) {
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
            <strong>{tr("Pull Requests")}</strong>
          </div>
          <input
            ref={inputRef}
            className="command-palette-input mc-pr-search"
            placeholder={tr("筛选编号、标题、分支或作者...")}
            aria-label={tr("筛选 Pull Requests")}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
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
            {loading ? (
              <div className="command-palette-state">{tr("正在读取 Pull Requests...")}</div>
            ) : error ? (
              <div className="command-palette-state mc-pr-error" role="alert">{error}</div>
            ) : filteredItems.length === 0 ? (
              <div className="command-palette-state">{emptyReason || tr("暂无匹配的 Pull Request")}</div>
            ) : (
              filteredItems.map((item) => (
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
                  </div>
                  <div className="mc-pr-row-meta">
                    <span className="mc-pr-row-branches">{item.headRefName} → {item.baseRefName}</span>
                    {(typeof item.additions === "number" || typeof item.deletions === "number") && (
                      <span className="mc-pr-row-stats">
                        +{item.additions ?? 0} / -{item.deletions ?? 0}
                      </span>
                    )}
                  </div>
                </button>
              ))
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
                    <span>{activeSummary.headRefName} → {activeSummary.baseRefName}</span>
                    {activeSummary.author?.login && <span>@{activeSummary.author.login}</span>}
                    {activeSummary.reviewDecision && <span>{activeSummary.reviewDecision}</span>}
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
      </div>
    </div>
  );
}
