import { useEffect, useId, useMemo, useState } from "react";
import { AlertTriangle, Check, Copy, ExternalLink, Folder, LoaderCircle, RefreshCw, ShieldCheck, X } from "../lib/icons";
import {
  desktop,
  isDesktop,
  openExternal,
  type DesktopDiagnosticArchiveResult,
  type DesktopDiagnosticProgressEvent,
} from "../desktop/runtime";
import { useFocusTrap } from "../hooks/useFocusTrap";
import { useWorkbenchFocusGuard } from "../hooks/useWorkbenchFocusGuard";
import { useI18n } from "../i18n";
import { isSafeHttpUrl } from "../lib/code-review-navigation";
import { apiBase, authHeaders, errorMessageFromResponseText, fetchWithTimeout, LONG_HTTP_TIMEOUT_MS } from "../protocol/api";
import { useAppStore } from "../stores";
import { pushToast } from "./ToastContainer";
import "./FeedbackDiagnosticsModal.css";

const GITHUB_ISSUES_BASE_URL = "https://github.com/minicode-ai/minicode/issues";

type FeedbackCategory = "bug" | "performance" | "ui" | "other";

// Codex 26.1218.102019 (49173), app.asar early-bootstrap-601 Qd.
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

function formatArchiveBytes(bytes?: number): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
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
  const workingDirectory = useAppStore((s) => s.workingDirectory);

  const diagnosticsApi = desktop()?.diagnostics;
  const helpApi = desktop()?.help;
  const desktopAvailable = isDesktop() && typeof diagnosticsApi?.export === "function";

  const [category, setCategory] = useState<FeedbackCategory>(initialCategory);
  const [summary, setSummary] = useState(initialSummary);
  const [includeContext, setIncludeContext] = useState(true);
  const [phase, setPhase] = useState<"idle" | "exporting" | "done" | "desktop-error" | "backend-error">("idle");
  const [progress, setProgress] = useState<DesktopDiagnosticProgressEvent | null>(null);
  const [archive, setArchive] = useState<DesktopDiagnosticArchiveResult | null>(null);
  const [errorMessage, setErrorMessage] = useState("");
  const [copiedId, setCopiedId] = useState(false);
  const [copiedPath, setCopiedPath] = useState(false);
  const [revealing, setRevealing] = useState(false);
  const [backendSavePath, setBackendSavePath] = useState("");
  const [savingBackendArchive, setSavingBackendArchive] = useState(false);

  useEffect(() => {
    let alive = true;
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const defaultName = `minicode-feedback-${stamp}.zip`;
    const fallbackRoot = workingDirectory ? workingDirectory.replace(/[\\/]+$/, "") : "/tmp";
    const envApi = desktop()?.env;
    if (envApi?.detect) {
      void envApi.detect().then((info) => {
        if (!alive) return;
        const home = typeof info?.home === "string" && info.home.trim() ? info.home.replace(/[\\/]+$/, "") : fallbackRoot;
        const sep = home.includes("\\") ? "\\" : "/";
        setBackendSavePath((prev) => prev || `${home}${sep}${defaultName}`);
      }).catch(() => {
        if (alive) setBackendSavePath((prev) => prev || `${fallbackRoot}/${defaultName}`);
      });
    } else {
      setBackendSavePath((prev) => prev || `${fallbackRoot}/${defaultName}`);
    }
    return () => { alive = false; };
  }, [workingDirectory]);

  useEffect(() => {
    if (!diagnosticsApi?.onProgress) return;
    return diagnosticsApi.onProgress((event) => {
      setProgress(event);
    });
  }, [diagnosticsApi]);

  const progressPercent = useMemo(() => {
    if (phase === "done") return 100;
    if (!progress || !Number.isFinite(progress.progress)) return phase === "exporting" ? 15 : 0;
    const raw = progress.progress <= 1 ? progress.progress * 100 : progress.progress;
    return Math.min(100, Math.max(0, Math.round(raw)));
  }, [phase, progress]);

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
      archive?.path ? `- Local archive: attached from local diagnostics ZIP (${archive.reportId})` : "",
    ].filter(Boolean);
    const params = new URLSearchParams({
      title,
      body: bodyLines.join("\n"),
    });
    return `${GITHUB_ISSUES_BASE_URL}/new?${params.toString()}`;
  };

  const handleExportDiagnostics = async () => {
    if (!desktopAvailable || !diagnosticsApi || phase === "exporting") return;
    setPhase("exporting");
    setErrorMessage("");
    setArchive(null);
    setProgress({
      reportId: "",
      phase: "collecting",
      progress: 0.1,
      message: isEn ? "Collecting redacted diagnostics…" : "正在收集脱敏诊断信息…",
    });
    pushToast(
      isEn ? "Generating redacted local diagnostic archive…" : "正在生成本地脱敏诊断归档…",
      "info",
      3000,
    );
    try {
      const extraAttachments: Array<{ name: string; data: string }> = [];
      if (summary.trim() || includeContext) {
        const lines = [
          `category=${category}`,
          `mode=${appMode}`,
          `locale=${locale}`,
          ...(includeContext && conversationId ? [`conversationId=${conversationId}`] : []),
          ...(includeContext && workingDirectory ? [`hasWorkspace=true`] : []),
          "",
          summary.trim() || "(no user summary provided)",
        ];
        extraAttachments.push({ name: "feedback-summary.txt", data: `${lines.join("\n")}\n` });
      }
      const result = await diagnosticsApi.export({ extraAttachments });
      if (result?.disabled) {
        setArchive(result);
        setPhase("desktop-error");
        setErrorMessage(
          result.disabledReason
            || (isEn
              ? "Diagnostic export is disabled by configuration or policy."
              : "当前配置或策略已禁用诊断归档导出。"),
        );
        return;
      }
      setArchive(result);
      setPhase("done");
      pushToast(
        result?.reportId
          ? (isEn ? `Diagnostic archive ready (${result.reportId}).` : `诊断归档已生成（${result.reportId}）。`)
          : (isEn ? "Diagnostic archive exported." : "诊断归档已导出。"),
        "success",
        5000,
      );
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      setPhase("desktop-error");
      setErrorMessage(msg);
      pushToast(msg, "error", 5000);
    }
  };

  const handleCopyReportId = () => {
    const reportId = archive?.reportId;
    if (!reportId) return;
    void navigator.clipboard?.writeText(reportId).then(() => {
      setCopiedId(true);
      pushToast(isEn ? `Copied report ID: ${reportId}` : `已复制报告 ID：${reportId}`, "success", 2500);
      window.setTimeout(() => setCopiedId(false), 1800);
    }).catch(() => {
      pushToast(isEn ? "Failed to copy report ID." : "复制报告 ID 失败。", "error", 3000);
    });
  };

  const handleSaveBackendFeedbackZip = async () => {
    if (savingBackendArchive || phase === "exporting") return;
    const targetPath = backendSavePath.trim()
      || `${(workingDirectory || "/tmp").replace(/[\\/]+$/, "")}/minicode-feedback-${Date.now()}.zip`;
    setSavingBackendArchive(true);
    setPhase("exporting");
    setErrorMessage("");
    setArchive(null);
    setProgress({
      reportId: "",
      phase: "collecting",
      progress: 0.25,
      message: isEn ? "Generating redacted backend feedback ZIP…" : "正在生成脱敏诊断反馈 ZIP 归档…",
    });
    try {
      const response = await fetchWithTimeout(
        new URL("/api/feedback/save", apiBase()),
        {
          method: "POST",
          headers: authHeaders({ "Content-Type": "application/json" }),
          body: JSON.stringify({
            savePath: targetPath,
            classification: category,
            reason: summary.trim() || undefined,
            threadId: includeContext && conversationId ? conversationId : undefined,
            includeLogs: includeContext,
            tags: {
              mode: appMode,
              locale,
            },
          }),
        },
        { timeoutMs: LONG_HTTP_TIMEOUT_MS },
      );
      if (!response.ok) {
        throw new Error(errorMessageFromResponseText(await response.text(), response.statusText));
      }
      const payload = await response.json() as { savedPath?: string; threadId?: string | null; promptHash?: string };
      const savedPath = String(payload.savedPath || targetPath);
      const reportId = payload.promptHash ? `fb-${payload.promptHash.slice(0, 12)}` : undefined;
      setArchive({
        reportId,
        archivePath: savedPath,
        path: savedPath,
      });
      setPhase("done");
      pushToast(
        isEn ? `Feedback ZIP saved to ${savedPath}` : `脱敏诊断归档已保存至 ${savedPath}`,
        "success",
        5000,
      );
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      setPhase("backend-error");
      setErrorMessage(msg);
      pushToast(msg, "error", 5000);
    } finally {
      setSavingBackendArchive(false);
    }
  };

  const handleCopyArchivePath = () => {
    if (!resolvedArchivePath) return;
    void navigator.clipboard?.writeText(resolvedArchivePath).then(() => {
      setCopiedPath(true);
      pushToast(isEn ? "Copied archive path" : "已复制归档保存路径", "success", 2200);
      window.setTimeout(() => setCopiedPath(false), 1800);
    }).catch(() => {
      pushToast(isEn ? "Failed to copy archive path." : "复制归档路径失败。", "error", 3000);
    });
  };

  const resolvedArchivePath = archive?.archivePath ?? archive?.path;
  const resolvedArchiveSize = archive?.sizeBytes ?? archive?.bytes;

  const handleRevealArchive = async () => {
    if (!resolvedArchivePath || revealing) return;
    const revealFn = diagnosticsApi?.revealDiagnosticArchive ?? diagnosticsApi?.reveal ?? desktop()?.revealPath;
    if (!revealFn) return;
    setRevealing(true);
    try {
      await revealFn(resolvedArchivePath);
    } catch (error) {
      pushToast(error instanceof Error ? error.message : String(error), "error", 4000);
    } finally {
      setRevealing(false);
    }
  };

  const handleShowLocalTrace = async () => {
    if (!helpApi?.toggleTrace) return;
    try {
      await helpApi.toggleTrace();
    } catch (error) {
      pushToast(error instanceof Error ? error.message : String(error), "error", 4000);
    }
  };

  const categories: Array<{ id: FeedbackCategory; label: string }> = [
    { id: "bug", label: isEn ? "Bug report" : "问题缺陷" },
    { id: "performance", label: isEn ? "Performance" : "性能卡顿" },
    { id: "ui", label: isEn ? "UI / Layout" : "界面样式" },
    { id: "other", label: isEn ? "Other" : "其他建议" },
  ];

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
          <div>
            <h2 id={titleId}>{isEn ? "Send feedback & diagnostics" : "发送反馈与本地诊断归档"}</h2>
            <p className="mc-feedback-subtitle">
              {isEn
                ? "Generate a redacted local ZIP bundle (logs, crash reports, connectivity) before filing an issue."
                : "生成本地脱敏诊断 ZIP（含脱敏日志、崩溃记录与网络配置），便于定位问题与反馈。"}
            </p>
          </div>
          <button type="button" className="mc-icon-btn" aria-label={tr("关闭")} onClick={onClose}>
            <X size={16} aria-hidden="true" />
          </button>
        </header>

        <div className="mc-feedback-field">
          <span>{isEn ? "Category" : "反馈分类"}</span>
          <div className="mc-feedback-categories" role="radiogroup" aria-label={isEn ? "Feedback category" : "反馈分类"}>
            {categories.map((item) => (
              <button
                key={item.id}
                type="button"
                role="radio"
                aria-checked={category === item.id}
                className="mc-feedback-pill"
                data-active={category === item.id ? "true" : "false"}
                onClick={() => setCategory(item.id)}
              >
                {item.label}
              </button>
            ))}
          </div>
        </div>

        <label className="mc-feedback-field">
          <span>{isEn ? "What happened?" : "问题描述"}</span>
          <textarea
            className="mc-feedback-textarea"
            data-testid="feedback-summary-input"
            placeholder={isEn
              ? "Describe reproduction steps, expected behavior, and observed errors…"
              : "请描述复现步骤、预期行为与实际报错信息…"}
            value={summary}
            onChange={(event) => setSummary(event.target.value)}
          />
        </label>

        <label style={{ display: "inline-flex", alignItems: "center", gap: 8, fontSize: "var(--text-xs)", color: "var(--text-secondary)" }}>
          <input
            type="checkbox"
            checked={includeContext}
            onChange={(event) => setIncludeContext(event.target.checked)}
          />
          <span>
            {isEn
              ? "Include sanitized session metadata (session ID, mode, locale — secrets are redacted)"
              : "附带脱敏会话元数据（会话 ID、工作模式与语言，敏感凭据将自动脱敏）"}
          </span>
        </label>

        <label className="mc-feedback-field">
          <span>{isEn ? "Local feedback ZIP path (/api/feedback/save)" : "本地脱敏诊断包保存路径 (/api/feedback/save)"}</span>
          <input
            type="text"
            className="mc-feedback-textarea"
            data-testid="feedback-save-path-input"
            style={{ minHeight: 34, height: 34, resize: "none", fontFamily: "var(--font-mono)", fontSize: 12 }}
            value={backendSavePath}
            onChange={(event) => setBackendSavePath(event.target.value)}
            placeholder="/tmp/minicode-feedback.zip"
          />
        </label>

        {!desktopAvailable && (
          <div className="mc-feedback-banner" data-testid="feedback-disabled-notice" role="status">
            <strong>{isEn ? "Backend redacted ZIP export ready" : "支持通过本地后端一键生成脱敏诊断 ZIP"}</strong>
            <span>
              {isEn
                ? "Click Export diagnostics below to save a bounded redacted ZIP archive via POST /api/feedback/save."
                : "点击下方「生成本地诊断包」将通过本地后端 POST /api/feedback/save 生成脱敏有界诊断归档。"}
            </span>
          </div>
        )}

        {phase === "exporting" && (
          <div className="mc-feedback-banner" data-testid="feedback-progress-panel" role="status">
            <div className="mc-feedback-kv">
              <strong style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                <LoaderCircle size={14} className="animate-spin" aria-hidden="true" />
                <span>{progress?.message || (isEn ? "Collecting diagnostics…" : "正在收集诊断信息…")}</span>
              </strong>
              <span>{progressPercent}%</span>
            </div>
            <div className="mc-feedback-progress-track" aria-hidden="true">
              <div className="mc-feedback-progress-fill" style={{ width: `${progressPercent}%` }} />
            </div>
          </div>
        )}

        {(phase === "desktop-error" || phase === "backend-error") && (
          <div className="mc-feedback-banner" data-tone="error" data-testid="feedback-error-panel" role="alert">
            <strong style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <AlertTriangle size={14} aria-hidden="true" />
              <span>{isEn ? "Diagnostic archive export failed" : "诊断归档生成失败"}</span>
            </strong>
            <span>{errorMessage}</span>
            {desktopAvailable && !archive?.disabled && (
              <div>
                <button
                  type="button"
                  className="mc-feedback-btn"
                  data-testid="feedback-retry-btn"
                  onClick={() => void (phase === "backend-error" ? handleSaveBackendFeedbackZip() : handleExportDiagnostics())}
                >
                  <RefreshCw size={13} aria-hidden="true" />
                  <span>{tr("重试")}</span>
                </button>
              </div>
            )}
          </div>
        )}

        {phase === "done" && archive && (
          <div className="mc-feedback-banner" data-tone="success" data-testid="feedback-archive-ready" role="status">
            <strong style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <ShieldCheck size={14} aria-hidden="true" />
              <span>{isEn ? "Redacted diagnostic archive ready" : "本地脱敏诊断归档已就绪"}</span>
            </strong>
            {archive.reportId && (
              <div className="mc-feedback-kv">
                <span>
                  {isEn ? "Report ID:" : "报告 ID："} <code data-testid="feedback-report-id">{archive.reportId}</code>
                </span>
                <button
                  type="button"
                  className="mc-feedback-btn"
                  data-testid="feedback-copy-report-id"
                  onClick={handleCopyReportId}
                >
                  {copiedId ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
                  <span>{copiedId ? (isEn ? "Copied" : "已复制") : (isEn ? "Copy ID" : "复制报告 ID")}</span>
                </button>
              </div>
            )}
            {resolvedArchivePath && (
              <div className="mc-feedback-kv">
                <code data-testid="feedback-saved-path">{resolvedArchivePath}</code>
                <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                  {(resolvedArchiveSize || archive.entryCount) && (
                    <span data-testid="feedback-archive-meta">
                      {[
                        archive.entryCount ? (isEn ? `${archive.entryCount} files` : `${archive.entryCount} 个文件`) : "",
                        formatArchiveBytes(resolvedArchiveSize),
                      ].filter(Boolean).join(" · ")}
                    </span>
                  )}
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
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 4 }}>
              {resolvedArchivePath && (diagnosticsApi?.revealDiagnosticArchive || diagnosticsApi?.reveal || desktop()?.revealPath) && (
                <button
                  type="button"
                  className="mc-feedback-btn"
                  data-testid="feedback-reveal-archive"
                  disabled={revealing}
                  onClick={() => void handleRevealArchive()}
                >
                  <Folder size={13} aria-hidden="true" />
                  <span>{isEn ? "Reveal archive" : "在访达/资源管理器中显示"}</span>
                </button>
              )}
              {typeof helpApi?.toggleTrace === "function" && (
                <button
                  type="button"
                  className="mc-feedback-btn"
                  data-testid="feedback-show-trace"
                  onClick={() => void handleShowLocalTrace()}
                >
                  <span>{isEn ? "Performance trace" : "录制/查看本地 Trace"}</span>
                </button>
              )}
            </div>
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
              <span>{isEn ? "Open GitHub Issue" : "新建 GitHub Issue"}</span>
            </button>
            <button
              type="button"
              className="mc-feedback-btn"
              data-testid="feedback-view-existing-issues"
              onClick={() => safeOpenExternal(GITHUB_ISSUES_BASE_URL)}
            >
              <span>{isEn ? "Existing issues" : "查看已有 Issue"}</span>
            </button>
          </div>
          <button type="button" className="mc-feedback-btn" onClick={onClose}>
            {tr("关闭")}
          </button>
          {desktopAvailable && (
            <button
              type="button"
              className="mc-feedback-btn"
              data-testid="feedback-save-backend-btn"
              disabled={phase === "exporting" || savingBackendArchive}
              onClick={() => void handleSaveBackendFeedbackZip()}
            >
              <span>{isEn ? "Save redacted ZIP" : "保存后端脱敏 ZIP"}</span>
            </button>
          )}
          <button
            type="button"
            className="mc-feedback-btn"
            data-primary="true"
            data-testid="feedback-export-btn"
            disabled={phase === "exporting" || savingBackendArchive}
            onClick={() => void (desktopAvailable ? handleExportDiagnostics() : handleSaveBackendFeedbackZip())}
          >
            {phase === "exporting" ? <LoaderCircle size={13} className="animate-spin" aria-hidden="true" /> : null}
            <span>
              {phase === "done"
                ? (isEn ? "Export again" : "重新生成诊断包")
                : (isEn ? "Export diagnostics" : "生成本地诊断包")}
            </span>
          </button>
        </footer>
      </section>
    </div>
  );
}

export default FeedbackDiagnosticsModal;
