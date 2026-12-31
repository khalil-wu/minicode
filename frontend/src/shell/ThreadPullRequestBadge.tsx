import { useEffect, useRef, useState } from "react";
import { GitMerge, GitPullRequest, GitPullRequestClosed, GitPullRequestDraft } from "../lib/icons";
import { workspacePathsEqual } from "../lib/workspace-path";
import { openCodeReviewLink } from "../lib/code-review-links";
import { Tip } from "../components/Tooltip";
import { useI18n } from "../i18n";
import { getWebSocket } from "../hooks/useWebSocket";
import { threadMetadataRequest, type ThreadResourceReference } from "../protocol/thread-metadata";
import type { ConversationMeta } from "../stores/types";
import { useAppStore } from "../stores";
import { fireConfetti } from "../desktop/confetti";
import { pushToast } from "../overlays/ToastContainer";

export type LinkedPullRequest = {
  number: number; title: string; state: "OPEN" | "MERGED" | "CLOSED"; isDraft: boolean;
  url: string; headRefName: string; statusCheckRollup: Record<string, unknown>[] | null;
  mergeable?: string | null;
  mergeStateStatus?: string | null;
  hasConflicts?: boolean;
};

export type PullRequestCheckStatus = "conflicts" | "failing" | "pending" | "passing" | null;

export type PullRequestProjection = {
  referenceId: string;
  pr: LinkedPullRequest | null;
  fallbackUrl?: string;
  loading?: boolean;
  error?: string;
};

const FOCUS_REFRESH_COOLDOWN_MS = 15_000;
const PR_FETCH_CONCURRENCY = 3;

function extractFallbackPrUrl(reference: ThreadResourceReference | undefined): string | undefined {
  const payload = reference?.payload;
  if (payload && typeof payload === "object" && typeof (payload as Record<string, unknown>).url === "string") {
    const url = ((payload as Record<string, unknown>).url as string).trim();
    if (url) return url;
  }
  return undefined;
}

export function derivePullRequestCheckStatus(pr: LinkedPullRequest): PullRequestCheckStatus {
  if (pr.state !== "OPEN" || pr.isDraft) return null;
  const mergeable = String(pr.mergeable ?? "").toUpperCase();
  const mergeState = String(pr.mergeStateStatus ?? "").toUpperCase();
  if (pr.hasConflicts === true || mergeable === "CONFLICTING" || mergeState === "DIRTY") {
    return "conflicts";
  }
  const rollup = Array.isArray(pr.statusCheckRollup) ? pr.statusCheckRollup : [];
  if (rollup.length === 0) return null;
  let hasFailure = false;
  let hasPending = false;
  let hasSuccess = false;
  for (const item of rollup) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const conclusion = String(rec.conclusion ?? rec.state ?? "").toUpperCase();
    const status = String(rec.status ?? "").toUpperCase();
    const name = String(rec.name ?? rec.context ?? "").toLowerCase();
    if (name.includes("conflict") && (conclusion === "FAILURE" || conclusion === "ERROR")) {
      return "conflicts";
    }
    if (["FAILURE", "FAILED", "ERROR", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE", "CANCELLED"].includes(conclusion)) {
      hasFailure = true;
    } else if (
      ["PENDING", "QUEUED", "IN_PROGRESS", "WAITING", "REQUESTED", "EXPECTED"].includes(status)
      || ["PENDING", "EXPECTED", ""].includes(conclusion) && status !== "COMPLETED"
    ) {
      hasPending = true;
    } else if (["SUCCESS", "NEUTRAL", "SKIPPED"].includes(conclusion) || status === "COMPLETED") {
      hasSuccess = true;
    }
  }
  if (hasFailure) return "failing";
  if (hasPending) return "pending";
  if (hasSuccess) return "passing";
  return null;
}

/** One producer per visible conversation, shared by its project/recent rows. */
export function useThreadPullRequestStatuses(conversations: ConversationMeta[], connected: boolean) {
  const [statuses, setStatuses] = useState<Record<string, PullRequestProjection>>({});
  const previousPullRequests = useRef(new Map<string, LinkedPullRequest["state"]>());
  const lastFocusRefreshAtRef = useRef<number>(0);
  const inFlightRef = useRef<boolean>(false);
  const sessionId = connected ? getWebSocket()?.sessionId : undefined;
  const owners = [...new Map(conversations.map(conversation => [conversation.id, conversation])).values()].flatMap(conversation => {
    const references = conversation.resourceReferences?.filter(item => item.attachment_type === "pull_request")
      .sort((left, right) => right.created_at - left.created_at || right.id.localeCompare(left.id)) ?? [];
    return references.length ? [{ id: conversation.id, branch: conversation.gitBranch,
      directory: conversation.executionCwd || conversation.worktreePath || conversation.workspaceRoot, references }] : [];
  });
  const signature = JSON.stringify(owners);
  useEffect(() => {
    if (!sessionId) return;
    let request: AbortController | null = null;
    lastFocusRefreshAtRef.current = 0;
    setStatuses(previous => {
      const next: Record<string, PullRequestProjection> = {};
      for (const owner of owners) {
        const existing = previous[owner.id];
        if (existing && owner.references.some(reference => reference.id === existing.referenceId)) {
          next[owner.id] = existing;
        } else {
          next[owner.id] = {
            referenceId: owner.references[0].id,
            pr: null,
            fallbackUrl: extractFallbackPrUrl(owner.references[0]),
            loading: true,
          };
        }
      }
      return next;
    });
    const refresh = (source: "mount" | "focus") => {
      if (source === "focus") {
        const now = Date.now();
        if (inFlightRef.current) return;
        if (lastFocusRefreshAtRef.current > 0 && now - lastFocusRefreshAtRef.current < FOCUS_REFRESH_COOLDOWN_MS) {
          return;
        }
        lastFocusRefreshAtRef.current = now;
      }
      request?.abort();
      const controller = new AbortController();
      request = controller;
      inFlightRef.current = true;
      let cursor = 0;
      const runOwner = async (owner: typeof owners[number]) => {
        const received: Array<{ reference: ThreadResourceReference; pr: LinkedPullRequest }> = [];
        let firstError: string | undefined;
        const preferred = (result: typeof received[number]) => !!owner.branch && result.pr.headRefName === owner.branch
          && !!result.reference.payload && typeof result.reference.payload === "object"
          && workspacePathsEqual((result.reference.payload as Record<string, unknown>).root, owner.directory);
        for (const reference of owner.references) {
          try {
            const result = await threadMetadataRequest<{ reference_id: string; conversation_id: string; pr: LinkedPullRequest }>(
              `/${encodeURIComponent(owner.id)}/resources/${encodeURIComponent(reference.id)}/pull-request`,
              { signal: controller.signal }, sessionId);
            if (controller.signal.aborted) return;
            const identity = `${owner.id}:${reference.id}:${result.pr.url}`;
            const prior = previousPullRequests.current.get(identity);
            previousPullRequests.current.set(identity, result.pr.state);
            if (!controller.signal.aborted && prior === "OPEN" && result.pr.state === "MERGED"
              && useAppStore.getState().conversationId === owner.id) {
              void fireConfetti(useAppStore.getState().reducedMotion).catch(error => pushToast(String(error), "error"));
            }
            received.push({ reference, pr: result.pr });
            const current = received[received.length - 1];
            if (current.pr.state === "OPEN" && !current.pr.isDraft && (!owner.branch || !owner.directory || preferred(current))) break;
          } catch (error) {
            if (controller.signal.aborted) return;
            firstError ??= error instanceof Error ? error.message : String(error);
          }
        }
        if (controller.signal.aborted) return;
        const selected = received.find(result => preferred(result) && result.pr.state === "OPEN" && !result.pr.isDraft)
          ?? received.find(result => result.pr.state === "OPEN" && !result.pr.isDraft)
          ?? received.find(result => preferred(result) && result.pr.state === "OPEN")
          ?? received.find(result => result.pr.state === "OPEN") ?? received[0];
        const fallbackUrl = extractFallbackPrUrl(owner.references[0]);
        setStatuses(previous => ({ ...previous, [owner.id]: selected
          ? { referenceId: selected.reference.id, pr: selected.pr, fallbackUrl: selected.pr.url || fallbackUrl, loading: false }
          : { referenceId: owner.references[0].id, pr: null, fallbackUrl, loading: false, error: firstError } }));
      };
      const workerCount = Math.min(PR_FETCH_CONCURRENCY, Math.max(1, owners.length));
      void Promise.all(Array.from({ length: workerCount }, async () => {
        while (cursor < owners.length && !controller.signal.aborted) {
          const nextOwner = owners[cursor++];
          if (nextOwner) await runOwner(nextOwner);
        }
      })).finally(() => {
        if (request === controller) inFlightRef.current = false;
      });
    };
    refresh("mount");
    const onFocus = () => refresh("focus");
    window.addEventListener("focus", onFocus);
    return () => {
      request?.abort();
      inFlightRef.current = false;
      window.removeEventListener("focus", onFocus);
    };
  }, [sessionId, signature]);
  return statuses;
}

export function ThreadPullRequestBadge({
  pr,
  fallbackUrl,
  loading = false,
  error,
}: {
  pr?: LinkedPullRequest | null;
  fallbackUrl?: string;
  loading?: boolean;
  error?: string;
}) {
  const { t, locale, formatMessage } = useI18n();
  const isEn = locale === "en-US";
  if (!pr) {
    if (!fallbackUrl) return null;
    const statusLabel = loading
      ? (isEn ? "Linked PR (checking status…)" : "已关联 PR（正在查询状态…）")
      : (isEn ? "Linked PR (status unavailable)" : "已关联 PR（状态暂不可用）");
    return (
      <Tip content={<span>{error ? `${statusLabel} · ${error}` : statusLabel}</span>}>
        <button
          type="button"
          className="btn-ghost mc-thread-pr-badge"
          data-pr-status="reference"
          aria-label={statusLabel}
          style={{ display: "inline-flex", padding: 2, border: 0, color: "var(--text-muted)" }}
          onClick={event => { event.stopPropagation(); void openCodeReviewLink(fallbackUrl); }}
        >
          <GitPullRequest size={14} aria-hidden="true" />
        </button>
      </Tip>
    );
  }
  const checkStatus = derivePullRequestCheckStatus(pr);
  const Icon = pr.state === "MERGED" ? GitMerge : pr.state === "CLOSED" ? GitPullRequestClosed
    : pr.isDraft ? GitPullRequestDraft : GitPullRequest;
  const baseLabel = pr.state === "MERGED" ? t("已合并 PR") : pr.state === "CLOSED" ? t("已关闭 PR")
    : pr.isDraft ? t("草稿 PR") : t("开放的 PR");
  const noChecks = checkStatus === null && pr.state === "OPEN" && !pr.isDraft;
  const checkLabel = checkStatus === "conflicts"
    ? (isEn ? "Merge conflicts" : "存在合并冲突")
    : checkStatus === "failing"
      ? formatMessage({ id: "localConversation.pullRequest.actions.checksFailing", defaultMessage: "Checks failing" })
      : checkStatus === "pending"
        ? formatMessage({ id: "localConversation.pullRequest.actions.checksPending", defaultMessage: "Checks pending" })
        : checkStatus === "passing"
          ? formatMessage({ id: "localConversation.pullRequest.actions.checksSuccessful", defaultMessage: "Checks successful" })
          : noChecks
            ? formatMessage({ id: "localConversation.pullRequest.actions.noCiChecks", defaultMessage: "No CI checks" })
            : null;
  const ariaLabel = checkLabel
    ? `${baseLabel} (${checkLabel}): ${pr.title}`
    : `${baseLabel}: ${pr.title}`;
  const badgeColor = pr.state === "MERGED" ? "var(--state-info)"
    : pr.state === "CLOSED" ? "var(--text-muted)"
      : pr.isDraft ? "var(--text-muted)"
        : checkStatus === "conflicts" || checkStatus === "failing" ? "var(--state-danger)"
          : checkStatus === "pending" ? "var(--state-warning)"
            : noChecks ? "var(--text-muted)"
              : "var(--state-success)";
  return <Tip content={<span style={{ display: "inline-flex", flexDirection: "column", gap: 2 }}>
    <span>{pr.title || baseLabel}</span>
    {checkLabel && <span style={{ fontSize: "11px", color: badgeColor }}>{checkLabel}</span>}
  </span>}>
    <button type="button" className="btn-ghost mc-thread-pr-badge"
      data-pr-check-status={checkStatus ?? undefined}
      aria-label={ariaLabel}
      style={{ position: "relative", display: "inline-flex", padding: 2, border: 0, color: badgeColor }}
      onClick={event => { event.stopPropagation(); void openCodeReviewLink(pr.url); }}>
      <Icon size={14} aria-hidden="true" />
      {checkStatus && (
        <span
          aria-hidden="true"
          style={{
            position: "absolute",
            right: 0,
            bottom: 0,
            width: 5,
            height: 5,
            borderRadius: "50%",
            background: badgeColor,
          }}
        />
      )}
    </button>
  </Tip>;
}
