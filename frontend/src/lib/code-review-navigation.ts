import { useSyncExternalStore } from "react";
import { getAppLocale } from "../i18n";
import type { WorkspacePullRequestCheck, WorkspacePullRequestDetail } from "../protocol/workspace-prs";

export type CodeReviewProvider = "github" | "gitlab";

export interface PullRequestRouteRef {
  provider: CodeReviewProvider;
  host: string;
  owner: string;
  repo: string;
  number: number;
  url?: string;
}

export interface CodeReviewRouteState {
  open: boolean;
  view: "workspace" | "detail";
  prRef: PullRequestRouteRef | null;
  initialNumber?: number | null;
}

export type PullRequestMergeBlockCode =
  | "closed"
  | "draft"
  | "conflicts"
  | "failingChecks"
  | "pendingChecks"
  | "blocked"
  | "pending";

export interface PullRequestMergeBlockReason {
  code: PullRequestMergeBlockCode;
  severity: "blocking" | "warning";
  message: string;
}

export interface PullRequestMergeEligibility {
  allowed: boolean;
  canAutoMerge: boolean;
  reasons: PullRequestMergeBlockReason[];
}

function safeDecodeURIComponent(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

export function isSafeHttpUrl(raw: string | null | undefined): boolean {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return (parsed.protocol === "https:" || parsed.protocol === "http:") && Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

export function parsePullRequestUrl(raw: string): PullRequestRouteRef | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || !parsed.hostname) {
      return null;
    }
    const host = parsed.host.toLowerCase();
    // GitHub: /:owner/:repo/pull/:number
    const gh = parsed.pathname.match(/^\/([^/]+)\/([^/]+)\/pull\/(\d+)(?:\/|$)/i);
    if (gh) {
      const owner = safeDecodeURIComponent(gh[1]);
      const repo = safeDecodeURIComponent(gh[2]);
      if (!owner || !repo) return null;
      return {
        provider: "github",
        host,
        owner,
        repo,
        number: Number(gh[3]),
        url: trimmed,
      };
    }
    // GitLab: /:group(/:subgroup...)/:repo/-/merge_requests/:number
    const gl = parsed.pathname.match(/^\/(.+)\/([^/]+)\/-\/merge_requests\/(\d+)(?:\/|$)/i);
    if (gl) {
      const owner = safeDecodeURIComponent(gl[1]);
      const repo = safeDecodeURIComponent(gl[2]);
      if (!owner || !repo) return null;
      return {
        provider: "gitlab",
        host,
        owner,
        repo,
        number: Number(gl[3]),
        url: trimmed,
      };
    }
  } catch {
    // Non-URL input handled below.
  }
  return null;
}

export function parseCodeReviewRoute(pathname: string, hash = ""): CodeReviewRouteState | null {
  const candidates = [
    pathname.replace(/\/+$/, ""),
    hash.replace(/^#/, "").replace(/\/+$/, ""),
  ];
  for (const candidate of candidates) {
    if (candidate.toLowerCase() === "/code-review") {
      return { open: true, view: "workspace", prRef: null };
    }
    const detail = candidate.match(/^\/pull-requests\/([^/]+)\/([^/]+)\/([^/]+)\/(\d+)$/i);
    if (detail) {
      const decodedHost = safeDecodeURIComponent(detail[1]);
      const owner = safeDecodeURIComponent(detail[2]);
      const repo = safeDecodeURIComponent(detail[3]);
      if (!decodedHost || !owner || !repo) return null;
      const host = decodedHost.toLowerCase();
      const provider: CodeReviewProvider = host.includes("gitlab") ? "gitlab" : "github";
      return {
        open: true,
        view: "detail",
        prRef: {
          provider,
          host,
          owner,
          repo,
          number: Number(detail[4]),
        },
        initialNumber: Number(detail[4]),
      };
    }
  }
  return null;
}

export function classifyCheckStatus(check: WorkspacePullRequestCheck): "failed" | "running" | "passed" {
  const conclusion = String(check.conclusion || "").toUpperCase();
  const status = String(check.status || check.state || "").toUpperCase();
  if (["FAILURE", "FAILED", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE"].includes(conclusion)
    || ["FAILURE", "FAILED", "ERROR"].includes(status)) {
    return "failed";
  }
  if (["IN_PROGRESS", "QUEUED", "PENDING", "EXPECTED", "WAITING", "REQUESTED", "RUNNING"].includes(status)
    || (!conclusion && status !== "COMPLETED" && status !== "SUCCESS" && status !== "NEUTRAL" && status !== "SKIPPED")) {
    return "running";
  }
  return "passed";
}

export function formatCheckElapsed(startedAt: string | number | undefined, nowMs = Date.now()): string {
  if (!startedAt) return "";
  const startMs = typeof startedAt === "number" ? startedAt : Date.parse(startedAt);
  if (!Number.isFinite(startMs)) return "";
  const diffSec = Math.max(0, Math.floor((nowMs - startMs) / 1000));
  const hours = Math.floor(diffSec / 3600);
  const minutes = Math.floor((diffSec % 3600) / 60);
  const seconds = diffSec % 60;
  if (hours > 0) return `${hours}h ${String(minutes).padStart(2, "0")}m`;
  if (minutes > 0) return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
  return `${seconds}s`;
}

export function evaluatePullRequestMergeEligibility(
  detail: Partial<WorkspacePullRequestDetail> | null | undefined,
  options?: { expectedHeadSha?: string; allowMergeCommit?: boolean; selectedMethod?: "merge" | "squash" | "rebase" },
): PullRequestMergeEligibility {
  const isEn = getAppLocale() === "en-US";
  if (!detail) {
    return { allowed: false, canAutoMerge: false, reasons: [] };
  }
  const reasons: PullRequestMergeBlockReason[] = [];
  const state = String(detail.state || "OPEN").toUpperCase();
  const mergeable = String(detail.mergeable || "").toUpperCase();
  const mergeState = String(detail.mergeStateStatus || "").toUpperCase();
  const reviewDecision = String(detail.reviewDecision || "").toUpperCase();
  const checks = Array.isArray(detail.statusCheckRollup) ? detail.statusCheckRollup : [];
  const failedChecks = checks.filter((chk) => classifyCheckStatus(chk) === "failed");
  const runningChecks = checks.filter((chk) => classifyCheckStatus(chk) === "running");

  if (state === "CLOSED" || state === "MERGED") {
    reasons.push({
      code: "closed",
      severity: "blocking",
      message: state === "MERGED"
        ? (isEn ? "This pull request has already been merged." : "该 Pull Request 已合并。")
        : (isEn ? "This pull request is closed and cannot be merged." : "该 Pull Request 已关闭，无法合并。"),
    });
  }
  if (detail.isDraft) {
    reasons.push({
      code: "draft",
      severity: "blocking",
      message: isEn
        ? "Draft pull requests must be marked ready for review before merging."
        : "草稿 Pull Request 需要先标记为“可审阅（Ready for review）”后才能合并。",
    });
  }
  if (mergeable === "CONFLICTING" || mergeState === "DIRTY") {
    reasons.push({
      code: "conflicts",
      severity: "blocking",
      message: isEn
        ? "This branch has merge conflicts that must be resolved before merging."
        : "当前分支存在合并冲突，请先解决冲突后再合并。",
    });
  }
  if (failedChecks.length > 0) {
    reasons.push({
      code: "failingChecks",
      severity: "blocking",
      message: isEn
        ? `${failedChecks.length} status check(s) failed.`
        : `有 ${failedChecks.length} 项 CI 状态检查失败。`,
    });
  }
  if (runningChecks.length > 0) {
    reasons.push({
      code: "pendingChecks",
      severity: "blocking",
      message: isEn
        ? `${runningChecks.length} status check(s) are still in progress.`
        : `有 ${runningChecks.length} 项 CI 状态检查仍在运行中。`,
    });
  }
  if (reviewDecision === "CHANGES_REQUESTED" || reviewDecision === "REVIEW_REQUIRED" || mergeState === "BLOCKED") {
    reasons.push({
      code: "blocked",
      severity: "blocking",
      message: reviewDecision === "CHANGES_REQUESTED"
        ? (isEn ? "Changes were requested by a reviewer." : "审阅人要求修改（Changes requested），合并已被阻止。")
        : reviewDecision === "REVIEW_REQUIRED"
          ? (isEn ? "At least one approving review is required before merging." : "至少需要一名审阅人批准（Approved）才能合并。")
          : (isEn ? "Merging is blocked by repository branch protection rules." : "仓库分支保护规则阻止了当前合并。"),
    });
  }
  if (mergeable === "UNKNOWN" && reasons.length === 0) {
    reasons.push({
      code: "pending",
      severity: "warning",
      message: isEn ? "Mergeability is still being calculated." : "正在计算可合并状态，请稍候重试。",
    });
  }
  if (
    options?.expectedHeadSha
    && detail.headRefOid
    && options.expectedHeadSha.trim()
    && options.expectedHeadSha.trim() !== detail.headRefOid
  ) {
    reasons.push({
      code: "blocked",
      severity: "blocking",
      message: isEn
        ? `Head commit mismatch: expected ${options.expectedHeadSha.slice(0, 7)}, current is ${detail.headRefOid.slice(0, 7)}.`
        : `Head SHA 不匹配：期望 ${options.expectedHeadSha.slice(0, 7)}，当前最新为 ${detail.headRefOid.slice(0, 7)}。`,
    });
  }
  if (options?.allowMergeCommit === false && options?.selectedMethod === "merge") {
    reasons.push({
      code: "blocked",
      severity: "blocking",
      message: isEn
        ? "Merge commits are disabled in this repository; choose Squash or Rebase instead."
        : "当前仓库禁用了 Merge commit，请改用 Squash 或 Rebase 合并策略。",
    });
  }

  const hasHardBlock = reasons.some((r) => r.severity === "blocking");
  const canAutoMerge = !reasons.some((r) => r.code === "closed" || r.code === "draft" || r.code === "conflicts")
    && (reasons.some((r) => r.code === "pendingChecks" || r.code === "blocked" || r.code === "failingChecks") || !hasHardBlock);

  return {
    allowed: !hasHardBlock && reasons.every((r) => r.code !== "pending"),
    canAutoMerge,
    reasons,
  };
}

const VIEWED_STORAGE_PREFIX = "minicode.code-review.viewed:";

export function readViewedFiles(prKey: string): string[] {
  try {
    const raw = localStorage.getItem(`${VIEWED_STORAGE_PREFIX}${prKey}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

export function writeViewedFiles(prKey: string, paths: readonly string[]): void {
  try {
    localStorage.setItem(`${VIEWED_STORAGE_PREFIX}${prKey}`, JSON.stringify(Array.from(new Set(paths))));
  } catch {
    // Ignore quota failures in restricted environments.
  }
}

let routeState: CodeReviewRouteState = { open: false, view: "workspace", prRef: null };
const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) listener();
}

export function openCodeReview(options?: {
  prRef?: PullRequestRouteRef | null;
  initialNumber?: number | null;
}): void {
  const prRef = options?.prRef ?? null;
  routeState = {
    open: true,
    view: prRef ? "detail" : "workspace",
    prRef,
    initialNumber: options?.initialNumber ?? prRef?.number ?? null,
  };
  notify();
}

export function closeCodeReview(): void {
  if (typeof window !== "undefined" && parseCodeReviewRoute(window.location.pathname, window.location.hash)) {
    try {
      window.history.replaceState(null, "", "/");
    } catch {
      // Ignore history API restrictions in non-standard environments.
    }
  }
  if (!routeState.open) return;
  routeState = { open: false, view: "workspace", prRef: null, initialNumber: null };
  notify();
}

export function getCodeReviewRoute(): CodeReviewRouteState {
  return routeState;
}

export function useCodeReviewRoute(): CodeReviewRouteState {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    () => routeState,
    () => routeState,
  );
}
