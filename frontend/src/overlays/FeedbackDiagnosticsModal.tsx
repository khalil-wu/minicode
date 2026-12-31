import { useId, useState } from "react";
import { AlertTriangle, Check, Copy, ExternalLink, Folder, LoaderCircle, RefreshCw, ShieldCheck, X } from "../lib/icons";
import { desktop, isDesktop, openExternal } from "../desktop/runtime";
import { useFocusTrap } from "../hooks/useFocusTrap";
import { useWorkbenchFocusGuard } from "../hooks/useWorkbenchFocusGuard";
import { useI18n } from "../i18n";
import { isSafeHttpUrl } from "../lib/code-review-navigation";
import type { FeedbackCategory } from "../lib/feedback-diagnostics-navigation";
import { apiBase, authHeaders, errorMessageFromResponseText, fetchWithTimeout, LONG_HTTP_TIMEOUT_MS } from "../protocol/api";
import { useAppStore } from "../stores";
import { pushToast } from "./ToastContainer";
import "./FeedbackDiagnosticsModal.css";

const GITHUB_ISSUES_BASE_URL = "https://github.com/minicode-ai/minicode/issues";

// Codex 26.1218.102019 feedback chunks 249762/681654: bug, bad-result,
// good-result, safety_check, research-failure, high-ram-usage, other.
const FEEDBACK_CATEGORIES: Array<{ id: FeedbackCategory; zh: string; en: string }> = [
  { id: "bug", zh: "错误", en: "Bug" },
  { id: "bad-result", zh: "结果异常", en: "Bad result" },
  { id: "good-result", zh: "结果正常", en: "Good result" },
  { id: "safety_check", zh: "安全检查", en: "Safety check" },
  { id: "research-failure", zh: "研究失败", en: "Research failure" },
  { id: "high-ram-usage", zh: "RAM 用量过高", en: "High RAM usage" },
  { id: "other", zh: "其他", en: "Other" },
];

// A prefilled issue title and body both leave the app in the external URL.
// Keep the editable summary intact and redact before truncating its title.
function issueSummary(text: string): string {
  return text.trim()
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, "[redacted private key]")
    .replace(/\bhttps?:\/\/[^\s"'<>]+/gi, "[url-redacted]")
    .replace(/\b(?:Basic|Bearer)[ \t]+[^\s,;]+/gi, "[redacted]")
    .replace(/(authorization|cookie)(?:\\?["'])?[ \t]*[:=][ \t]*[^\r\n]*/gi, "$1=[redacted]")
    .replace(/(api[_-]?key|access[_-]?key(?:[_-]?id)?|token(?:[_-]?bedrock)?|password|passwd|secret(?:[_-]?(?:key|value))?|credential(?:s?[_-]?(?:path|id)|s)?|signature)(?:\\?["'])?[ \t]*[:=][ \t]*(?:"(?:\\.|[^"\\])*"|\\"(?:(?!\\")[\s\S])*\\"|'(?:\\.|[^'\\])*'|[^\s,;{}]+)/gi, "$1=[redacted]")
    .replace(/\b(?:sk[-_][A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+|tskey-[A-Za-z0-9_-]{8,}|AIza[0-9A-Za-z_-]{20,}|(?:AKIA|ASIA)[0-9A-Z]{16})\b/g, "[redacted]");
}

export function FeedbackDiagnosticsModal({
  onClose,
  initialCategory = "bug",
  initialSummary = "",
}: {
  onClose: () => void;
  initialCategory?: FeedbackCategory;
  initialSummary?: string;
}) {
  const { t: tr, locale } = useI18n();
  const isEn = locale === "en-US";
  const titleId = useId();
  const dialogRef = useFocusTrap(true);
  useWorkbenchFocusGuard(true);
  const conversationId = useAppStore((s) => s.conversationId);
  const appMode = useAppStore((s) => s.appMode);

  const [category, setCategory] = useState<FeedbackCategory>(
    FEEDBACK_CATEGORIES.some((item) => item.id === initialCategory) ? initialCategory : "bug",
  );
  const [summary, setSummary] = useState(initialSummary);
  const [includeLogs, setIncludeLogs] = useState(true);
  const [phase, setPhase] = useState<"idle" | "saving" | "done" | "error">("idle");
  const [archive, setArchive] = useState<{ reportId?: string; path?: string } | null>(null);
  const [errorMessage, setErrorMessage] = useState("");
  const [copiedId, setCopiedId] = useState(false);
  const [copiedPath, setCopiedPath] = useState(false);
  const [revealing, setRevealing] = useState(false);

  const safeOpenExternal = (url: string) => {
    if (!isSafeHttpUrl(url)) {
      pushToast(
        isEn ? "Blocked unsafe URL (only http:// and https:// links are allowed)." : "已拦截不安全的外链协议。",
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

  const buildGitHubNewIssueUrl = () => {
    const safeSummary = issueSummary(summary);
    const title = safeSummary
      ? `[${category}] ${safeSummary.split("\n")[0].slice(0, 72)}`
      : `[${category}] MiniCode feedback`;
    const bodyLines = [
      "### Summary",
      safeSummary || "(Describe what happened)",
      "",
      "### Diagnostics",
      `- Report ID: ${archive?.reportId || "not generated"}`,
      `- Platform: ${desktop()?.platformInfo?.platform || navigator.platform}`,
      `- Mode: ${appMode}`,
    ].filter(Boolean);
    const params = new URLSearchParams({ title, body: bodyLines.join("\n") });
    return `${GITHUB_ISSUES_BASE_URL}/new?${params.toString()}`;
  };

  // Codex feedbackFormDialog.saveLocally + guidedDiagnosticsSaveLocally:
  // choose the destination with the system save dialog (desktop) or let the
  // local backend pick Downloads. Never expose the backend route in UI copy.
  const handleSaveLocally = async () => {
    if (phase === "saving" || !summary.trim()) return;
    setPhase("saving");
    setErrorMessage("");
    setArchive(null);
    try {
      let savePath = "";
      const pickSavePath = desktop()?.feedback?.pickSavePath;
      if (isDesktop() && typeof pickSavePath === "function") {
        const stamp = new Date().toISOString().replace(/[:.]/g, "-");
        savePath = await pickSavePath(`minicode-feedback-${stamp}.zip`);
        if (!savePath) {
          setPhase("idle");
          return;
        }
      }
      const response = await fetchWithTimeout(
        new URL("/api/feedback/save", apiBase()),
        {
          method: "POST",
          headers: authHeaders({ "Content-Type": "application/json" }),
          body: JSON.stringify({
            ...(savePath ? { savePath } : {}),
            classification: category,
            reason: summary.trim(),
            threadId: conversationId || undefined,
            includeLogs,
            tags: { mode: appMode, locale },
          }),
        },
        { timeoutMs: LONG_HTTP_TIMEOUT_MS },
      );
      if (!response.ok) {
        const status = response.status;
        const detail = errorMessageFromResponseText(await response.text(), response.statusText);
        throw Object.assign(new Error(detail), { status });
      }
      const payload = await response.json() as { savedPath?: string; threadId?: string | null; promptHash?: string };
      const savedPath = String(payload.savedPath || savePath || "");
      const reportId = payload.promptHash ? `fb-${payload.promptHash.slice(0, 12)}` : undefined;
      setArchive({ reportId, path: savedPath });
      setPhase("done");
      pushToast(
        isEn ? "Diagnostics saved to your computer" : "诊断信息已保存到你的电脑",
        "success",
        4000,
      );
    } catch (error) {
      const status = (error as { status?: number } | null)?.status;
      const message = status === 409
        ? (isEn ? "Couldn’t save diagnostics. Try a different file name." : "无法保存诊断信息。请换一个文件名后重试")
        : error instanceof Error ? error.message : String(error);
      setErrorMessage(message);
      setPhase("error");
      pushToast(message, "error", 5000);
    }
  };

  const handleCopyReportId = () => {
    const reportId = archive?.reportId;
    if (!reportId) return;
    void navigator.clipboard?.writeText(reportId).then(() => {
      setCopiedId(true);
      pushToast(isEn ? `Copied feedback ID: ${reportId}` : `已复制反馈 ID：${reportId}`, "success", 2500);
      window.setTimeout(() => setCopiedId(false), 1800);
    }).catch(() => {
      pushToast(isEn ? "Failed to copy feedback ID." : "复制反馈 ID 失败。", "error", 3000);
    });
  };

  const handleCopyArchivePath = () => {
    const archivePath = archive?.path;
    if (!archivePath) return;
    void navigator.clipboard?.writeText(archivePath).then(() => {
      setCopiedPath(true);
      pushToast(isEn ? "Copied archive path" : "已复制归档保存路径", "success", 2200);
      window.setTimeout(() => setCopiedPath(false), 1800);
    }).catch(() => {
      pushToast(isEn ? "Failed to copy archive path." : "复制归档路径失败。", "error", 3000);
    });
  };

  const handleRevealArchive = async () => {
    const archivePath = archive?.path;
    if (!archivePath || revealing) return;
    const revealFn = desktop()?.diagnostics?.revealDiagnosticArchive ?? desktop()?.diagnostics?.reveal ?? desktop()?.revealPath;
    if (!revealFn) return;
    setRevealing(true);
    try {
      await revealFn(archivePath);
    } catch (error) {
      pushToast(error instanceof Error ? error.message : String(error), "error", 4000);
    } finally {
      setRevealing(false);
    }
  };

  const canReveal = Boolean(archive?.path && (desktop()?.diagnostics?.revealDiagnosticArchive || desktop()?.diagnostics?.reveal || desktop()?.revealPath));

  return (
    <div className="mc-feedback-backdrop" onClick={onClose}>
      <section
        ref={dialogRef}
        className="mc-feedback-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        data-testid="feedback-diagnostics-modal"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            onClose();
          }
        }}
      >
        <header className="mc-feedback-header">
          <h2 id={titleId}>{isEn ? "Share feedback" : "提交反馈"}</h2>
          <button type="button" className="mc-icon-btn" aria-label={isEn ? "Close" : "关闭"} onClick={onClose}>
            <X size={16} aria-hidden="true" />
          </button>
        </header>

        <div className="mc-feedback-field">
          <span>{isEn ? "Feedback options" : "反馈选项"}</span>
          <div className="mc-feedback-categories" role="radiogroup" aria-label={isEn ? "Feedback options" : "反馈选项"}>
            {FEEDBACK_CATEGORIES.map((item) => (
              <button
                key={item.id}
                type="button"
                role="radio"
                aria-checked={category === item.id}
                className="mc-feedback-pill"
                data-active={category === item.id ? "true" : "false"}
                onClick={() => setCategory(item.id)}
              >
                {isEn ? item.en : item.zh}
              </button>
            ))}
          </div>
        </div>

        <label className="mc-feedback-field">
          <textarea
            className="mc-feedback-textarea"
            data-testid="feedback-summary-input"
            aria-label={isEn ? "Details" : "详情"}
            required
            placeholder={isEn ? "Share details (required)" : "填写详情（必填）"}
            value={summary}
            onChange={(event) => setSummary(event.target.value)}
          />
        </label>

        <label style={{ display: "inline-flex", alignItems: "center", gap: 8, fontSize: "var(--text-xs)", color: "var(--text-secondary)" }}>
          <input
            type="checkbox"
            data-testid="feedback-include-logs"
            checked={includeLogs}
            onChange={(event) => setIncludeLogs(event.target.checked)}
          />
          <span>{isEn ? "Include current session logs" : "包含当前会话日志"}</span>
        </label>

        {phase === "saving" && (
          <div className="mc-feedback-banner" data-testid="feedback-progress-panel" role="status">
            <strong style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <LoaderCircle size={14} className="animate-spin" aria-hidden="true" />
              <span>{isEn ? "Saving diagnostics…" : "正在保存诊断信息…"}</span>
            </strong>
          </div>
        )}

        {phase === "error" && (
          <div className="mc-feedback-banner" data-tone="error" data-testid="feedback-error-panel" role="alert">
            <strong style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <AlertTriangle size={14} aria-hidden="true" />
              <span>{isEn ? "Couldn’t save diagnostics" : "无法保存诊断信息"}</span>
            </strong>
            <span>{errorMessage}</span>
            <div>
              <button
                type="button"
                className="mc-feedback-btn"
                data-testid="feedback-retry-btn"
                onClick={() => void handleSaveLocally()}
              >
                <RefreshCw size={13} aria-hidden="true" />
                <span>{tr("重试")}</span>
              </button>
            </div>
          </div>
        )}

        {phase === "done" && archive && (
          <div className="mc-feedback-banner" data-tone="success" data-testid="feedback-archive-ready" role="status">
            <strong style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <ShieldCheck size={14} aria-hidden="true" />
              <span>{isEn ? "Diagnostics saved to your computer" : "诊断信息已保存到你的电脑"}</span>
            </strong>
            {archive.reportId && (
              <div className="mc-feedback-kv">
                <span>
                  {isEn ? "Feedback ID:" : "反馈 ID："} <code data-testid="feedback-report-id">{archive.reportId}</code>
                </span>
                <button
                  type="button"
                  className="mc-feedback-btn"
                  data-testid="feedback-copy-report-id"
                  onClick={handleCopyReportId}
                >
                  {copiedId ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
                  <span>{copiedId ? (isEn ? "Copied" : "已复制") : (isEn ? "Copy feedback ID" : "复制反馈 ID")}</span>
                </button>
              </div>
            )}
            {archive.path && (
              <div className="mc-feedback-kv">
                <code data-testid="feedback-saved-path">{archive.path}</code>
                <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                  <button
                    type="button"
                    className="mc-feedback-btn"
                    data-testid="feedback-copy-path"
                    onClick={handleCopyArchivePath}
                  >
                    {copiedPath ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
                    <span>{copiedPath ? (isEn ? "Copied" : "已复制") : (isEn ? "Copy path" : "复制路径")}</span>
                  </button>
                </span>
              </div>
            )}
            {canReveal && (
              <div>
                <button
                  type="button"
                  className="mc-feedback-btn"
                  data-testid="feedback-reveal-archive"
                  disabled={revealing}
                  onClick={() => void handleRevealArchive()}
                >
                  <Folder size={13} aria-hidden="true" />
                  <span>{isEn ? "Reveal in Finder" : "在访达中显示"}</span>
                </button>
              </div>
            )}
          </div>
        )}

        <footer className="mc-feedback-actions">
          <div className="mc-feedback-links">
            <button
              type="button"
              className="mc-feedback-btn"
              data-testid="feedback-open-github-issue"
              onClick={() => safeOpenExternal(buildGitHubNewIssueUrl())}
            >
              <ExternalLink size={13} aria-hidden="true" />
              <span>{isEn ? "Report on GitHub" : "在 GitHub 上报告问题"}</span>
            </button>
            <button
              type="button"
              className="mc-feedback-btn"
              data-testid="feedback-view-existing-issues"
              onClick={() => safeOpenExternal(GITHUB_ISSUES_BASE_URL)}
            >
              <span>{isEn ? "Existing issues" : "查看已有问题"}</span>
            </button>
          </div>
          <button type="button" className="mc-feedback-btn" onClick={onClose}>
            {isEn ? "Cancel" : "取消"}
          </button>
          <button
            type="button"
            className="mc-feedback-btn"
            data-primary="true"
            data-testid="feedback-export-btn"
            disabled={phase === "saving" || !summary.trim()}
            onClick={() => void handleSaveLocally()}
          >
            {phase === "saving" ? <LoaderCircle size={13} className="animate-spin" aria-hidden="true" /> : null}
            <span>{isEn ? "Save locally…" : "保存到本地…"}</span>
          </button>
        </footer>
      </section>
    </div>
  );
}

export default FeedbackDiagnosticsModal;
