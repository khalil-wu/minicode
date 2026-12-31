import { useEffect, useMemo, useRef, useState } from "react";
import { CircleAlert, GitBranch, Lightbulb, RotateCw, ShieldAlert } from "../../lib/icons";
import { Lexer } from "marked";
import type { ErrorCellState } from "./cell-types";
import { purifyToolErrorText } from "../error-messages";
import { openPreferredWebLink } from "../../lib/open-preferred-target";
import { useI18n } from "../../i18n";
import { clearLiveTurnFailure, getTurnError, type StructuredTurnError } from "../turn-error-registry";
import { classifyTurnError } from "../error-diagnostics";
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
  /** Only active, freshly-failed latest turns may auto-countdown and retry without user click. */
  allowAutoRetry?: boolean;
  onRetry?: () => void;
  onFork?: () => void;
  onChooseModel?: () => void;
}

export function ErrorCell({
  cell,
  conversationId,
  messageId,
  turnError: explicitTurnError,
  allowAutoRetry = false,
  onRetry,
  onFork,
  onChooseModel,
}: ErrorCellProps) {
  const { locale } = useI18n();
  const isEn = locale === "en-US";
  const isPermissionNotice = cell.source === "permission";
  const tone = isPermissionNotice ? "warning" : "danger";
  const displayMessage = purifyToolErrorText(cell.message);
  const ErrorIcon = isPermissionNotice ? ShieldAlert : CircleAlert;
  const resolvedTurnError = explicitTurnError ?? getTurnError(messageId) ?? getTurnError(cell.id);
  const hasSelfHealing = Boolean(onRetry || onFork || onChooseModel);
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
  const initialCountdown = attribution?.isServerOverloaded
    && allowAutoRetry
    && typeof attribution.retryAfterSeconds === "number"
    && attribution.retryAfterSeconds > 0
    ? attribution.retryAfterSeconds
    : 0;
  const [countdown, setCountdown] = useState(initialCountdown);
  const [countdownPaused, setCountdownPaused] = useState(false);
  const onRetryRef = useRef(onRetry);
  onRetryRef.current = onRetry;

  useEffect(() => {
    setCountdown(initialCountdown);
    setCountdownPaused(false);
  }, [initialCountdown, cell.id]);

  useEffect(() => {
    if (!allowAutoRetry || !hasSelfHealing || !attribution?.isServerOverloaded || !onRetryRef.current || countdownPaused || countdown <= 0) return;
    const timer = window.setTimeout(() => {
      if (countdown <= 1) {
        setCountdown(0);
        clearLiveTurnFailure(messageId ?? cell.id);
        onRetryRef.current?.();
      } else {
        setCountdown((value) => Math.max(0, value - 1));
      }
    }, 1000);
    return () => window.clearTimeout(timer);
  }, [allowAutoRetry, hasSelfHealing, attribution?.isServerOverloaded, countdownPaused, countdown]);

  const canRetryGeneric = Boolean(onRetry && attribution && !attribution.isWriterConflict
    && !attribution.isServerOverloaded && !attribution.isModelUnavailable
    && (cell.recoverable || attribution.category === "network" || attribution.category === "quota_rate_limit"));
  const hasRecoveryAction = Boolean(attribution && (
    attribution.isWriterConflict && (onRetry || onFork)
    || attribution.isServerOverloaded && onRetry
    || attribution.isModelUnavailable && onChooseModel
    || canRetryGeneric
  ));
  const selfHealingSection = hasRecoveryAction && attribution ? (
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

      {attribution.isModelUnavailable && onChooseModel && (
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
            <button
              type="button"
              className="mc-dialog-btn"
              data-variant="primary"
              style={{ padding: "4px 10px", fontSize: "12px" }}
              onClick={onChooseModel}
            >
              {isEn ? "Choose another model" : "选择其他模型"}
            </button>
        </div>
      )}

      {canRetryGeneric && (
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
