import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronUp, CircleAlert, Copy, GitBranch, Lightbulb, RotateCw, ShieldAlert } from "../../lib/icons";
import { Lexer } from "marked";
import type { ErrorCellState } from "./cellTypes";
import { purifyToolErrorText } from "../errorMessages";
import { openPreferredWebLink } from "../../lib/open-preferred-target";
import { useI18n } from "../../i18n";
import { copyText } from "../../lib/clipboard";
import { getTurnError, type StructuredTurnError } from "../turnErrorRegistry";
import { buildSanitizedDiagnosticReport, classifyTurnError, sanitizeDiagnosticText, stringifyErrorField } from "../errorDiagnostics";
import "./cells.css";

function ErrorInlineLinks({ text, conversationId }: { text: string; conversationId?: string }) {
  return Lexer.lexInline(text).map((token, index) => token.type === "link"
    && /^https?:\/\//i.test(token.raw)
    && typeof token.href === "string"
    && URL.canParse(token.href)
    ? <a key={index} href={token.href} className="md-text-link text-[var(--text-info)] no-underline" onClick={event => {
      event.preventDefault();
      void openPreferredWebLink(token.href, conversationId, {
        ctrlKey: event.ctrlKey, metaKey: event.metaKey, altKey: event.altKey, shiftKey: event.shiftKey,
      });
    }}>{token.raw}</a>
    : token.raw);
}

/**
 * ErrorCell — dedicated error display.
 *
 * Turn failures are neutral, standalone notices. Permission and tool
 * notices retain their own presentation and original diagnostics.
 */
export interface ErrorCellProps {
  cell: ErrorCellState;
  conversationId?: string;
  turnId?: string;
  messageId?: string;
  turnError?: StructuredTurnError | null;
  showSelfHealing?: boolean;
  /** Only active, freshly-failed latest turns may auto-countdown and retry without user click. */
  allowAutoRetry?: boolean;
  onRetry?: () => void;
  onFork?: () => void;
  availableModels?: string[];
  currentModel?: string;
  onSwitchModel?: (model: string) => void;
}

export function ErrorCell({
  cell,
  conversationId,
  turnId,
  messageId,
  turnError: explicitTurnError,
  showSelfHealing = false,
  allowAutoRetry = false,
  onRetry,
  onFork,
  availableModels,
  currentModel,
  onSwitchModel,
}: ErrorCellProps) {
  const { locale } = useI18n();
  const isEn = locale === "en-US";
  const isPermissionNotice = cell.source === "permission";
  const tone = isPermissionNotice ? "warning" : "danger";
  const displayMessage = purifyToolErrorText(cell.message);
  const ErrorIcon = isPermissionNotice ? ShieldAlert : CircleAlert;
  const resolvedTurnError = explicitTurnError ?? getTurnError(messageId) ?? getTurnError(cell.id);
  const hasSelfHealing = Boolean(showSelfHealing || resolvedTurnError || onRetry || onFork || onSwitchModel);
  const attribution = useMemo(
    () => hasSelfHealing
      ? classifyTurnError({
          message: displayMessage || cell.title,
          rawError: cell.rawError,
          source: cell.source,
          turnError: resolvedTurnError,
        })
      : null,
    [hasSelfHealing, displayMessage, cell.title, cell.rawError, cell.source, resolvedTurnError],
  );
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);
  const [copiedReport, setCopiedReport] = useState(false);
  const initialCountdown = attribution?.isServerOverloaded && allowAutoRetry ? (attribution.retryAfterSeconds ?? 5) : 0;
  const [countdown, setCountdown] = useState(initialCountdown);
  const [countdownPaused, setCountdownPaused] = useState(false);
  const onRetryRef = useRef(onRetry);
  onRetryRef.current = onRetry;
  const fallbackModels = useMemo(
    () => (availableModels ?? []).filter((model) => model && model !== currentModel),
    [availableModels, currentModel],
  );
  const [selectedModel, setSelectedModel] = useState(() => fallbackModels[0] ?? availableModels?.[0] ?? "");

  useEffect(() => {
    setCountdown(initialCountdown);
    setCountdownPaused(false);
  }, [initialCountdown, cell.id]);

  useEffect(() => {
    if (!selectedModel && fallbackModels[0]) {
      setSelectedModel(fallbackModels[0]);
    }
  }, [fallbackModels, selectedModel]);

  useEffect(() => {
    if (!allowAutoRetry || !hasSelfHealing || !attribution?.isServerOverloaded || !onRetryRef.current || countdownPaused || countdown <= 0) return;
    const timer = window.setTimeout(() => {
      if (countdown <= 1) {
        setCountdown(0);
        onRetryRef.current?.();
      } else {
        setCountdown((value) => Math.max(0, value - 1));
      }
    }, 1000);
    return () => window.clearTimeout(timer);
  }, [allowAutoRetry, hasSelfHealing, attribution?.isServerOverloaded, countdownPaused, countdown]);

  const handleCopyDiagnostics = async () => {
    if (!attribution) return;
    const report = buildSanitizedDiagnosticReport({
      attribution,
      message: displayMessage || cell.title,
      rawError: cell.rawError,
      turnError: resolvedTurnError,
      conversationId,
      turnId,
      timestampMs: cell.createdAt > 1_000_000_000 ? cell.createdAt : Date.now(),
    });
    const ok = await copyText(report, isEn ? "Diagnostic report" : "诊断报告");
    if (ok) {
      setCopiedReport(true);
      window.setTimeout(() => setCopiedReport(false), 1800);
    }
  };

  const selfHealingSection = hasSelfHealing && attribution ? (
    <div
      className="error-self-heal-panel"
      data-error-category={attribution.category}
      style={{
        marginTop: "8px",
        display: "flex",
        flexDirection: "column",
        gap: "8px",
        fontSize: "12px",
      }}
    >
      {attribution.isWriterConflict && (
        <div
          data-error-recovery="writer-conflict"
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "10px",
            padding: "8px 10px",
            borderRadius: "8px",
            border: "1px solid var(--border-subtle)",
            background: "var(--surface-elevated)",
          }}
        >
          <div>
            <div style={{ fontWeight: 600 }}>{isEn ? "Open in another app" : "已在另一个应用中打开"}</div>
            <div style={{ color: "var(--text-muted)", marginTop: "2px" }}>
              {isEn
                ? "Another writer modified this thread concurrently. Retry ownership or fork into a clean chat."
                : "检测到另一窗口或应用正在并发写入此会话。你可以重试接管或分叉到新聊天继续。"}
            </div>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: "6px", flexShrink: 0 }}>
            {onRetry && (
              <button type="button" className="mc-dialog-btn" data-variant="ghost" style={{ padding: "4px 10px", fontSize: "12px" }} onClick={onRetry}>
                <RotateCw size={12} aria-hidden="true" />
                <span>{isEn ? "Retry" : "重试"}</span>
              </button>
            )}
            {onFork && (
              <button type="button" className="mc-dialog-btn" data-variant="primary" style={{ padding: "4px 10px", fontSize: "12px" }} onClick={onFork}>
                <GitBranch size={12} aria-hidden="true" />
                <span>{isEn ? "Fork chat" : "分叉新聊天"}</span>
              </button>
            )}
          </div>
        </div>
      )}

      {attribution.isServerOverloaded && onRetry && (
        <div
          data-error-recovery="overload-countdown"
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "10px",
            padding: "8px 10px",
            borderRadius: "8px",
            border: "1px solid var(--border-subtle)",
            background: "var(--surface-elevated)",
          }}
        >
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontWeight: 500 }}>
              {countdown > 0 && !countdownPaused
                ? (isEn ? `Server overloaded · Retrying in ${countdown}s` : `服务过载 · ${countdown} 秒后自动重试`)
                : (isEn ? "Server overloaded · Ready to retry" : "服务过载 · 可立即重试")}
            </div>
            {initialCountdown > 0 && (
              <div
                role="progressbar"
                aria-valuemin={0}
                aria-valuemax={initialCountdown}
                aria-valuenow={Math.max(0, initialCountdown - countdown)}
                style={{
                  marginTop: "5px",
                  height: "4px",
                  borderRadius: "999px",
                  background: "var(--border-subtle)",
                  overflow: "hidden",
                }}
              >
                <div
                  style={{
                    height: "100%",
                    width: `${Math.round(((initialCountdown - countdown) / initialCountdown) * 100)}%`,
                    background: "var(--accent-primary)",
                    transition: "width var(--transition-fast)",
                  }}
                />
              </div>
            )}
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: "6px", flexShrink: 0 }}>
            {countdown > 0 && (
              <button
                type="button"
                className="mc-dialog-btn"
                data-variant="ghost"
                style={{ padding: "4px 8px", fontSize: "12px" }}
                onClick={() => setCountdownPaused((value) => !value)}
              >
                {countdownPaused ? (isEn ? "Resume" : "继续倒计时") : (isEn ? "Pause" : "暂停")}
              </button>
            )}
            <button type="button" className="mc-dialog-btn" data-variant="primary" style={{ padding: "4px 10px", fontSize: "12px" }} onClick={onRetry}>
              <RotateCw size={12} aria-hidden="true" />
              <span>{isEn ? "Retry now" : "立即重试"}</span>
            </button>
          </div>
        </div>
      )}

      {attribution.isModelUnavailable && onSwitchModel && fallbackModels.length > 0 && (
        <div
          data-error-recovery="model-unavailable"
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "8px",
            padding: "8px 10px",
            borderRadius: "8px",
            border: "1px solid var(--border-subtle)",
            background: "var(--surface-elevated)",
            flexWrap: "wrap",
          }}
        >
          <span style={{ fontWeight: 500 }}>
            {isEn ? "Model unavailable · Switch to continue:" : "模型不可用 · 选择可用模型继续："}
          </span>
          <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
            <select
              aria-label={isEn ? "Choose fallback model" : "选择替代模型"}
              value={selectedModel}
              onChange={(event) => setSelectedModel(event.target.value)}
              style={{
                padding: "4px 8px",
                borderRadius: "6px",
                border: "1px solid var(--border-subtle)",
                background: "var(--surface-base)",
                color: "var(--text-primary)",
                fontSize: "12px",
              }}
            >
              {fallbackModels.map((model) => (
                <option key={model} value={model}>{model}</option>
              ))}
            </select>
            <button
              type="button"
              className="mc-dialog-btn"
              data-variant="primary"
              disabled={!selectedModel}
              style={{ padding: "4px 10px", fontSize: "12px" }}
              onClick={() => selectedModel && onSwitchModel(selectedModel)}
            >
              {isEn ? "Switch model & retry" : "切换模型并重试"}
            </button>
          </div>
        </div>
      )}

      {onRetry
        && !attribution.isWriterConflict
        && !attribution.isServerOverloaded
        && !attribution.isModelUnavailable
        && (cell.recoverable || attribution.category === "network" || attribution.category === "quota_rate_limit") && (
          <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
            <button
              type="button"
              className="mc-dialog-btn"
              data-variant="primary"
              data-error-recovery="retry"
              style={{ padding: "4px 10px", fontSize: "12px" }}
              onClick={onRetry}
            >
              <RotateCw size={12} aria-hidden="true" />
              <span>{isEn ? "Retry" : "重试"}</span>
            </button>
          </div>
      )}

      <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
        <button
          type="button"
          className="mc-dialog-btn"
          data-variant="ghost"
          aria-expanded={diagnosticsOpen}
          data-error-diagnostics-toggle="true"
          style={{ padding: "3px 8px", fontSize: "12px", display: "inline-flex", alignItems: "center", gap: "4px" }}
          onClick={() => setDiagnosticsOpen((value) => !value)}
        >
          {diagnosticsOpen ? <ChevronUp size={13} aria-hidden="true" /> : <ChevronDown size={13} aria-hidden="true" />}
          <span>{isEn ? "View diagnostics" : "查看诊断信息"}</span>
          <span style={{ color: "var(--text-muted)" }}>· {isEn ? attribution.labelEn : attribution.labelZh}</span>
        </button>
        <button
          type="button"
          className="mc-dialog-btn"
          data-variant="ghost"
          data-error-copy-diagnostics="true"
          style={{ padding: "3px 8px", fontSize: "12px", display: "inline-flex", alignItems: "center", gap: "4px" }}
          onClick={() => void handleCopyDiagnostics()}
        >
          <Copy size={12} aria-hidden="true" />
          <span>{copiedReport ? (isEn ? "Copied" : "已复制脱敏报告") : (isEn ? "Copy diagnostics" : "复制诊断详情")}</span>
        </button>
      </div>

      {diagnosticsOpen && (
        <div
          data-error-diagnostics-panel="true"
          style={{
            padding: "8px 10px",
            borderRadius: "8px",
            border: "1px solid var(--border-subtle)",
            background: "var(--surface-base)",
            display: "flex",
            flexDirection: "column",
            gap: "6px",
            color: "var(--text-secondary)",
          }}
        >
          <div style={{ display: "flex", gap: "12px", flexWrap: "wrap", fontFamily: "var(--font-mono)", fontSize: "11px", color: "var(--text-muted)" }}>
            <span>category: {attribution.category}</span>
            {conversationId && <span>threadId: {conversationId}</span>}
            {turnId && <span>turnId: {turnId}</span>}
            <span>utc: {new Date(cell.createdAt > 1_000_000_000 ? cell.createdAt : Date.now()).toISOString()}</span>
          </div>
          {Boolean(stringifyErrorField(resolvedTurnError?.codexErrorInfo)) && (
            <div style={{ fontFamily: "var(--font-mono)", fontSize: "11px" }}>
              codexErrorInfo: {sanitizeDiagnosticText(stringifyErrorField(resolvedTurnError?.codexErrorInfo))}
            </div>
          )}
          {Boolean(stringifyErrorField(resolvedTurnError?.additionalDetails)) && (
            <div style={{ fontFamily: "var(--font-mono)", fontSize: "11px", whiteSpace: "pre-wrap" }}>
              {sanitizeDiagnosticText(stringifyErrorField(resolvedTurnError?.additionalDetails))}
            </div>
          )}
          <div>
            <div style={{ fontWeight: 600, color: "var(--text-primary)", marginBottom: "2px" }}>
              {isEn ? "Matched signals" : "归因证据信号"}
            </div>
            <ul style={{ margin: 0, paddingLeft: "16px" }}>
              {attribution.evidenceSignals.map((signal, idx) => <li key={idx}>{signal}</li>)}
            </ul>
          </div>
          <div>
            <div style={{ fontWeight: 600, color: "var(--text-primary)", marginBottom: "2px" }}>
              {isEn ? "Recommended next steps" : "建议排查步骤"}
            </div>
            <ul style={{ margin: 0, paddingLeft: "16px" }}>
              {(isEn ? attribution.nextStepsEn : attribution.nextStepsZh).map((step, idx) => <li key={idx}>{step}</li>)}
            </ul>
          </div>
        </div>
      )}
    </div>
  ) : null;

  if (cell.source === "agent" || cell.source === "network") {
    const notice = (
      <div className="error-cell error-cell-notice" role="alert">
        <svg width={18} height={18} viewBox="0 0 16 16" fill="currentColor" aria-hidden="true" data-source-icon="system-error-inline">
          <path d="M8 9.8a.767.767 0 1 1 0 1.533A.767.767 0 0 1 8 9.8Zm0-5.134c.368 0 .667.299.667.667V8a.667.667 0 0 1-1.334 0V5.333c0-.368.299-.667.667-.667Z" />
          <path fillRule="evenodd" d="M8 1.333a6.667 6.667 0 1 1 0 13.334A6.667 6.667 0 0 1 8 1.333Zm0 1.334a5.333 5.333 0 1 0 0 10.666A5.333 5.333 0 0 0 8 2.667Z" clipRule="evenodd" />
        </svg>
        {displayMessage && <span className="sr-only">{cell.title}</span>}
        <span><ErrorInlineLinks text={displayMessage || cell.title} conversationId={conversationId} />{cell.rawError && cell.rawError.trim() !== cell.message.trim() && <><br /><ErrorInlineLinks text={cell.rawError} conversationId={conversationId} /></>}</span>
      </div>
    );
    return selfHealingSection ? <div className="error-cell-notice-stack">{notice}{selfHealingSection}</div> : notice;
  }

  return (
    <div className={`error-cell error-cell-${tone}`} role="alert">
      <div className="error-cell-header">
        <span className={`error-cell-icon error-cell-icon-${tone}`} aria-hidden="true">
          <ErrorIcon size={16} strokeWidth={1.75} />
        </span>
        <span className={`error-cell-title error-cell-title-${tone}`}>{cell.title}</span>
      </div>

      {displayMessage && (
        <div className="error-cell-message"><ErrorInlineLinks text={displayMessage} conversationId={conversationId} /></div>
      )}

      {cell.suggestedAction && (
        <div className="error-cell-suggestion">
          <Lightbulb size={14} strokeWidth={1.75} aria-hidden="true" />
          <span><ErrorInlineLinks text={cell.suggestedAction} conversationId={conversationId} /></span>
        </div>
      )}
      {selfHealingSection}
    </div>
  );
}
