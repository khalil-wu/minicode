import { getAppLocale, type Locale } from "../i18n";
import type { ProgressContentBlock } from "../stores/types";

/** The provider retry fields describe one logical request ladder. */
export type ProviderProgressSnapshot = Pick<
  ProgressContentBlock,
  "id" | "status" | "retryAttempt" | "maxRetries" | "message" | "providerState"
> & Partial<Pick<ProgressContentBlock, "label" | "phase" | "errorMessage" | "visibility">>;

/** A stream failure notification is evidence, even when its request retries. */
export const isProviderStreamError = (progress: ProviderProgressSnapshot | undefined): boolean =>
  progress?.phase === "recover"
  && Boolean(progress.errorMessage?.trim())
  && (progress.visibility == null || progress.visibility === "timeline" || progress.visibility === "compact")
  && progress.providerState === "reconnecting";

const isProviderErrorNotice = (progress: ProviderProgressSnapshot | undefined): boolean =>
  progress?.phase === "recover"
  && Boolean(progress.errorMessage?.trim())
  && ["reconnecting", "failed"].includes(progress.providerState || "");

const PROVIDER_PROGRESS_STATUS_RANK: Record<string, number> = {
  "": 0,
  info: 0,
  running: 1,
  partial: 2,
  cancelled: 2,
  interrupted: 2,
  completed: 3,
  done: 3,
  success: 3,
  failed: 4,
};

export const PROVIDER_PROGRESS_TERMINAL_STATUSES = new Set([
  "partial",
  "cancelled",
  "interrupted",
  "completed",
  "done",
  "success",
  "failed",
]);

const PROVIDER_PROGRESS_STATE_RANK: Record<string, number> = {
  "": 0,
  connecting: 1,
  reconnecting: 2,
  responding: 3,
  completed: 4,
  failed: 4,
  interrupted: 4,
};

/** Reject a delayed provider frame that would move one retry row backwards. */
export function providerProgressLifecycleRegressed(
  previous: Pick<ProviderProgressSnapshot, "status" | "retryAttempt" | "providerState">,
  incoming: Pick<ProviderProgressSnapshot, "status" | "retryAttempt" | "providerState">,
): boolean {
  const prevStatusKey = String(previous.status || "").toLowerCase();
  const nextStatusKey = String(incoming.status || "").toLowerCase();
  const previousStatus = PROVIDER_PROGRESS_STATUS_RANK[prevStatusKey] ?? 0;
  const incomingStatus = PROVIDER_PROGRESS_STATUS_RANK[nextStatusKey] ?? 0;
  const previousAttempt = typeof previous.retryAttempt === "number" ? previous.retryAttempt : undefined;
  const incomingAttempt = typeof incoming.retryAttempt === "number" ? incoming.retryAttempt : undefined;
  const attemptRegressed = previousAttempt !== undefined
    && incomingAttempt !== undefined
    && incomingAttempt < previousAttempt;
  const prevStateKey = String(previous.providerState || "").toLowerCase();
  const nextStateKey = String(incoming.providerState || "").toLowerCase();
  const isReconnectTransitionWithoutAttempt = prevStateKey === "responding"
    && nextStateKey === "reconnecting"
    && (previousAttempt === undefined || incomingAttempt === undefined);
  const stateRegressed = !isReconnectTransitionWithoutAttempt && (
    (PROVIDER_PROGRESS_STATE_RANK[prevStateKey] ?? 0)
      > (PROVIDER_PROGRESS_STATE_RANK[nextStateKey] ?? 0)
    && (
      previousAttempt === undefined
      || incomingAttempt === undefined
      || previousAttempt === incomingAttempt
    )
  );
  return previousStatus > incomingStatus
    || (
      PROVIDER_PROGRESS_TERMINAL_STATUSES.has(prevStatusKey)
      && !PROVIDER_PROGRESS_TERMINAL_STATUSES.has(nextStatusKey)
    )
    || (previousStatus === incomingStatus && attemptRegressed)
    || stateRegressed;
}

export function isProviderRetryProgress(
  progress: ProviderProgressSnapshot | undefined,
): boolean {
  return Boolean(
    progress
    && (Boolean(progress.providerState)
      || (String(progress.id || "").startsWith("provider:") && (
      typeof progress.retryAttempt === "number"
      || typeof progress.maxRetries === "number"
    )))
  );
}

/**
 * Identify the provider-request retry ladder, as opposed to provider-owned
 * tool activity such as an MCP call or image-generation progress.  The latter
 * has a `provider:` id but does not carry retry/provider-state fields.
 */
export function isProviderRequestProgress(
  progress: ProviderProgressSnapshot | undefined,
): boolean {
  if (isProviderErrorNotice(progress)) return false;
  const id = String(progress?.id || "");
  return id.startsWith("provider-request:") || isProviderRetryProgress(progress)
    || (progress?.label === "provider" && ["model", "provider", "recover"].includes(progress.phase || ""));
}

/**
 * Provider request/retry lifecycle belongs to the transient status surface,
 * not the conversation transcript.
 *
 * Keep the semantic check independent of `visibility` so old transcripts that
 * persisted these rows as `timeline` are repaired by the current projection.
 */
export function isProviderCompletionProgress(
  progress: ProviderProgressSnapshot | undefined,
): boolean {
  const id = String(progress?.id || "");
  if (!isProviderRequestProgress(progress)) return false;
  const status = String(progress?.status || "").toLowerCase();
  const providerState = String(progress?.providerState || "").toLowerCase();
  return status === "completed"
    || status === "done"
    || status === "success"
    || providerState === "completed";
}

export function providerRetryCounter(
  progress: ProviderProgressSnapshot | undefined,
): string | undefined {
  if (!isProviderRetryProgress(progress)) return undefined;
  const attempt = progress?.retryAttempt;
  if (typeof attempt !== "number" || !Number.isFinite(attempt) || attempt <= 0) return undefined;
  const max = progress?.maxRetries;
  return `${attempt}/${typeof max === "number" && Number.isFinite(max) ? max : "?"}`;
}

/**
 * Return the one user-facing label for a provider request/retry row.
 *
 * Provider activity rows also use `provider:*` ids, but do not carry retry
 * fields. They deliberately return undefined so their normal tool labels stay
 * intact. The retry ladder is rendered from typed counters instead of parsing
 * provider prose, which keeps 1/N -> N/N monotonic across reconnects.
 */
export function providerProgressLabel(
  progress: ProviderProgressSnapshot | undefined,
  locale: Locale = getAppLocale(),
): string | undefined {
  if (isProviderErrorNotice(progress) && !isProviderStreamError(progress)) return undefined;
  if (!isProviderRetryProgress(progress)) return undefined;
  const isEn = locale === "en-US";
  const providerState = progress?.providerState;
  const status = String(progress?.status || "").toLowerCase();
  const counter = providerRetryCounter(progress);
  const reconnecting = () =>
    counter
      ? (isEn ? `Reconnecting ${counter}` : `正在重新连接 ${counter}`)
      : isProviderStreamError(progress)
        ? progress?.message
        : (isEn ? "Reconnecting" : "正在重新连接");
  const connecting = () => (isEn ? "Connecting" : "正在连接提供商");
  const responding = () => (isEn ? "Waiting for model" : "等待模型响应");
  const failed = () => (counter
    ? (isEn ? `Connection failed after ${counter} retries` : `重试 ${counter} 次后连接失败`)
    : (isEn ? "Connection failed" : "连接失败"));
  const interrupted = () => (counter
    ? (isEn ? `Connection interrupted (${counter})` : `连接已中断 (${counter})`)
    : (isEn ? "Connection interrupted" : "连接已中断"));
  const completed = () => (counter
    ? (isEn ? `Response completed (${counter})` : `响应已完成 (${counter})`)
    : (isEn ? "Response completed" : "响应已完成"));

  if (providerState === "connecting") return connecting();
  if (providerState === "reconnecting") return reconnecting();
  if (providerState === "responding") return responding();
  if (providerState === "failed") return failed();
  if (providerState === "interrupted") return interrupted();
  if (providerState === "completed") return completed();
  if (status === "running") return counter ? reconnecting() : connecting();
  if (status === "failed") return failed();
  if (status === "partial" || status === "cancelled" || status === "interrupted") return interrupted();
  if (status === "completed" || status === "done" || status === "success") return completed();
  return counter ? reconnecting() : progress?.message || undefined;
}
