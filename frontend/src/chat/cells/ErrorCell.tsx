import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CircleAlert, GitBranch, Lightbulb, LoaderCircle, RotateCw, ShieldAlert } from "../../lib/icons";
import { Lexer } from "marked";
import type { ErrorCellState } from "./cell-types";
import { purifyToolErrorText } from "../error-messages";
import { openPreferredWebLink } from "../../lib/open-preferred-target";
import { useI18n } from "../../i18n";
import { clearLiveTurnFailure, getTurnError, type StructuredTurnError } from "../turn-error-registry";
import {
  CAPACITY_ERROR_RETRY_DELAYS_SECONDS,
  capacityErrorRetryDelaySeconds,
  classifyTurnError,
} from "../error-diagnostics";
import { guidedDiagnosticInputs } from "../guided-diagnostics";
import { useAppStore } from "../../stores";
import { capabilityFeatureEnabled } from "../../protocol/capabilities";
import { GuidedDiagnostics } from "./GuidedDiagnostics";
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
  /** Trigger manual context compaction for a context-window failure. */
  onCompact?: () => boolean | void | Promise<boolean | void>;
}

export function ErrorCell({
  cell,
  conversationId,
  turnId,
  messageId,
  turnError: explicitTurnError,
  allowAutoRetry = false,
  onRetry,
  onFork,
  onChooseModel,
  onCompact,
}: ErrorCellProps) {
  const { t, formatMessage } = useI18n();
  const runtimeCapabilities = useAppStore((state) => state.runtimeCapabilities);
  const isPermissionNotice = cell.source === "permission";
  const tone = isPermissionNotice ? "warning" : "danger";
  const displayMessage = purifyToolErrorText(cell.message);
  const ErrorIcon = isPermissionNotice ? ShieldAlert : CircleAlert;
  const resolvedTurnError = explicitTurnError ?? getTurnError(messageId) ?? getTurnError(cell.id);
  const hasSelfHealing = Boolean(onRetry || onFork || onChooseModel || onCompact);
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

  // Codex gates automatic capacity retries on the backend capability/feature
  // flag. MiniCode's backend advertises `capacity_error_retries` by default.
  const capacityRetryEnabled = capabilityFeatureEnabled(runtimeCapabilities, "capacity_error_retries", true);
  const consecutiveCapacityFailures = useMemo(() => {
    if (!attribution?.isCapacityError || !conversationId) return 0;
    const live = useAppStore.getState();
    const list = live.getVisibleMessages(conversationId);
    const keys = new Set([messageId, turnId].filter((value): value is string => Boolean(value)));
    keys.add(cell.id.startsWith("error-") ? cell.id.slice("error-".length) : cell.id);
    const currentIndex = list.findIndex((item) => item.role === "assistant"
      && (keys.has(item.id) || Boolean(item.turnId && keys.has(item.turnId))));
    if (currentIndex < 0) return 0;
    let count = 0;
    for (let index = currentIndex - 1; index >= 0 && count < CAPACITY_ERROR_RETRY_DELAYS_SECONDS.length; index -= 1) {
      const previous = list[index];
      if (previous.role !== "assistant") continue;
      if (previous.terminalStatus !== "failed") break;
      const previousAttribution = classifyTurnError({
        message: previous.failureMessage || previous.content,
        turnError: previous.turnError,
      });
      if (!previousAttribution.isCapacityError) break;
      count += 1;
    }
    return count;
  }, [attribution?.isCapacityError, conversationId, messageId, turnId, cell.id]);
  const capacityDelaySeconds = attribution?.isCapacityError && capacityRetryEnabled
    ? capacityErrorRetryDelaySeconds(consecutiveCapacityFailures)
    : null;
  const initialCountdown = attribution?.isCapacityError
    && allowAutoRetry
    && capacityRetryEnabled
    && typeof capacityDelaySeconds === "number"
    && capacityDelaySeconds > 0
    ? capacityDelaySeconds
    : 0;
  const [countdown, setCountdown] = useState(initialCountdown);
  const [compactState, setCompactState] = useState<"idle" | "pending" | "requested" | "failed">("idle");
  const onRetryRef = useRef(onRetry);
  onRetryRef.current = onRetry;

  useEffect(() => {
    setCountdown(initialCountdown);
    setCompactState("idle");
  }, [initialCountdown, cell.id]);

  useEffect(() => {
    if (!allowAutoRetry || !hasSelfHealing || !attribution?.isCapacityError || !onRetryRef.current || countdown <= 0) return;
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
  }, [allowAutoRetry, hasSelfHealing, attribution?.isCapacityError, countdown, messageId, cell.id]);

  const requestCompact = useCallback(async () => {
    if (!onCompact || compactState === "pending" || compactState === "requested") return;
    setCompactState("pending");
    try {
      const result = await onCompact();
      setCompactState(result === false ? "failed" : "requested");
    } catch {
      setCompactState("failed");
    }
  }, [onCompact, compactState]);

  const canRetryGeneric = Boolean(onRetry && attribution && !attribution.isWriterConflict
    && !attribution.isServerOverloaded && !attribution.isModelUnavailable
    && !attribution.isContextWindowExceeded
    && (cell.recoverable || attribution.category === "network" || attribution.category === "quota_rate_limit"));
  const hasRecoveryAction = Boolean(attribution && (
    attribution.isWriterConflict && (onRetry || onFork)
    || attribution.isServerOverloaded && onRetry
    || attribution.isContextWindowExceeded
    || attribution.isModelUnavailable && onChooseModel
    || canRetryGeneric
  ));
  const compactFailed = compactState === "failed";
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
            <div style={{ fontWeight: 600 }}>{t("已在另一个应用中打开")}</div>
            <div style={{ color: "var(--text-muted)", marginTop: "2px" }}>
              {t("检测到另一窗口或应用正在并发写入此会话。你可以重试接管或分叉到新聊天继续。")}
            </div>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: "6px", flexShrink: 0 }}>
            {onRetry && (
              <button type="button" className="mc-dialog-btn" data-variant="ghost" style={{ padding: "4px 10px", fontSize: "12px" }} onClick={onRetry}>
                <RotateCw size={12} aria-hidden="true" />
                <span>{t("重试")}</span>
              </button>
            )}
            {onFork && (
              <button type="button" className="mc-dialog-btn" data-variant="primary" style={{ padding: "4px 10px", fontSize: "12px" }} onClick={onFork}>
                <GitBranch size={12} aria-hidden="true" />
                <span>{t("分叉新聊天")}</span>
              </button>
            )}
          </div>
        </div>
      )}

      {attribution.isContextWindowExceeded && (
        <div
          data-error-recovery="context-window"
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "10px",
            padding: "8px 10px",
            borderRadius: "8px",
            border: "1px solid var(--border-subtle)",
            background: "var(--surface-elevated)",
            flexWrap: "wrap",
          }}
        >
          <div style={{ flex: 1, minWidth: 0 }}>
            {formatMessage({ id: "localConversation.contextWindow.review" }, { failed: compactFailed ? "true" : "false" })}
          </div>
          {onCompact && (
            <button
              type="button"
              className="mc-dialog-btn"
              data-variant="primary"
              style={{ padding: "4px 10px", fontSize: "12px", flexShrink: 0 }}
              disabled={compactState === "pending" || compactState === "requested"}
              onClick={() => void requestCompact()}
            >
              {compactState === "pending" && <LoaderCircle size={12} className="animate-spin" aria-hidden="true" />}
              <span>
                {formatMessage(
                  { id: "localConversation.contextWindow.compactAction" },
                  { state: compactState === "requested" ? "requested" : "other" },
                )}
              </span>
            </button>
          )}
        </div>
      )}

      {attribution.isServerOverloaded && onRetry && (
        <div
          data-error-recovery="overload-countdown"
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "flex-start",
            gap: "10px",
            padding: "8px 10px",
            borderRadius: "8px",
            border: "1px solid var(--border-subtle)",
            background: "var(--surface-elevated)",
          }}
        >
          <button
            type="button"
            className="mc-dialog-btn"
            data-variant="primary"
            style={{ padding: "4px 10px", fontSize: "12px" }}
            onClick={onRetry}
          >
            <RotateCw size={12} aria-hidden="true" />
            <span>
              {countdown > 0
                ? formatMessage({ id: "localConversation.serverOverloaded.retryCountdown" }, { seconds: countdown })
                : formatMessage({ id: "localConversation.serverOverloaded.retry" })}
            </span>
          </button>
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
              {t("选择其他模型")}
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
              <span>{t("重试")}</span>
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
    // Codex attaches guided diagnostics to failed-turn system errors when its
    // diagnostics feature is enabled; the local classifier needs visible text.
    const guidedEnabled = capabilityFeatureEnabled(runtimeCapabilities, "guided_diagnostics", true);
    const guidedInputs = guidedEnabled ? guidedDiagnosticInputs(cell, displayMessage, resolvedTurnError) : null;
    const guidedDiagnostics = guidedInputs && guidedInputs.errorMessage.trim() ? (
      <GuidedDiagnostics
        errorMessage={guidedInputs.errorMessage}
        additionalDetails={guidedInputs.additionalDetails}
        conversationId={conversationId}
        turnId={turnId}
        messageId={messageId}
        occurredAtMs={cell.createdAt}
        turnError={resolvedTurnError}
      />
    ) : null;
    return selfHealingSection || guidedDiagnostics
      ? <div className="error-cell-notice-stack">{notice}{selfHealingSection}{guidedDiagnostics}</div>
      : notice;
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
