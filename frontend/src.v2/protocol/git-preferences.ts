import { apiBase, authHeaders, fetchWithTimeout } from "./api";

export interface GitPreferences {
  branch_prefix: string;
  always_force_push: boolean;
  create_draft_pull_requests: boolean;
  pull_request_merge_method: "merge" | "squash";
  commit_instructions: string;
  pull_request_instructions: string;
  review_delivery: "inline" | "detached";
  git_based_review?: boolean;
}

type GitBasedReviewListener = (enabled: boolean, previous: boolean) => void;

let gitBasedReviewEnabledState = true;
let gitBasedReviewEpoch = 0;
let gitBasedReviewInflight: Promise<boolean | null> | null = null;
let gitBasedReviewListenerBound = false;
let gitBasedReviewBypassDepth = 0;
const gitBasedReviewListeners = new Set<GitBasedReviewListener>();

const commitGitBasedReviewState = (next: boolean): void => {
  const previous = gitBasedReviewEnabledState;
  if (next === previous) return;
  gitBasedReviewEnabledState = next;
  for (const listener of Array.from(gitBasedReviewListeners)) {
    listener(next, previous);
  }
};

export const isGitBasedReviewEnabled = (): boolean => gitBasedReviewEnabledState;

export const isGitBasedReviewBypassActive = (): boolean => gitBasedReviewBypassDepth > 0;

export function runWithGitBasedReviewBypass<T>(fn: () => T): T {
  gitBasedReviewBypassDepth += 1;
  try {
    return fn();
  } finally {
    gitBasedReviewBypassDepth = Math.max(0, gitBasedReviewBypassDepth - 1);
  }
}

export function setGitBasedReviewEnabled(enabled: boolean): void {
  gitBasedReviewEpoch += 1;
  gitBasedReviewInflight = null;
  commitGitBasedReviewState(Boolean(enabled));
}

export function subscribeGitBasedReviewEnabled(listener: GitBasedReviewListener): () => void {
  gitBasedReviewListeners.add(listener);
  return () => {
    gitBasedReviewListeners.delete(listener);
  };
}

export function refreshGitBasedReviewPreference(): Promise<boolean | null> {
  if (typeof window === "undefined") return Promise.resolve(null);
  if (gitBasedReviewInflight) return gitBasedReviewInflight;
  const epoch = gitBasedReviewEpoch;
  const pending = fetchWithTimeout(new URL("/api/settings/git", apiBase()), { headers: authHeaders() })
    .then(async (response) => {
      if (!response?.ok || epoch !== gitBasedReviewEpoch) return null;
      const payload = await response.json() as { git_based_review?: unknown };
      if (epoch !== gitBasedReviewEpoch) return null;
      if (typeof payload?.git_based_review === "boolean") {
        commitGitBasedReviewState(payload.git_based_review);
        return payload.git_based_review;
      }
      return null;
    })
    .catch(() => null)
    .finally(() => {
      if (gitBasedReviewInflight === pending) {
        gitBasedReviewInflight = null;
      }
    });
  gitBasedReviewInflight = pending;
  return pending;
}

export function bindGitPreferencesEventListener(): void {
  if (gitBasedReviewListenerBound || typeof window === "undefined") return;
  gitBasedReviewListenerBound = true;
  window.addEventListener("minicode-git-preferences-changed", () => {
    void refreshGitBasedReviewPreference();
  });
}

const SAMPLE_BRANCH_SUFFIX = "thread";
const FORBIDDEN_REF_CHARS = new Set(["~", "^", ":", "?", "*", "[", "\\"]);

export function validateGitBranchName(branch: string): string | null {
  if (!branch) return "Branch name cannot be empty.";
  if (branch === "@") return "Branch name cannot be '@'.";
  if (branch.startsWith("-")) return "Branch name cannot start with '-'.";
  if (branch.startsWith("/") || branch.endsWith("/")) return "Branch name cannot start or end with '/'.";
  if (branch.endsWith(".")) return "Branch name cannot end with '.'.";
  if (branch.includes("..") || branch.includes("//") || branch.includes("@{")) {
    return "Branch name cannot contain '..', '//', or '@{'.";
  }
  for (const ch of branch) {
    const code = ch.codePointAt(0) ?? 0;
    if (code <= 0x20 || code === 0x7f || FORBIDDEN_REF_CHARS.has(ch)) {
      return `Branch name contains invalid character ${ch}.`;
    }
  }
  for (const segment of branch.split("/")) {
    if (!segment) return "Branch name cannot contain empty path segments.";
    if (segment.startsWith(".")) return "Branch path segments cannot start with '.'.";
    if (segment.endsWith(".lock")) return "Branch path segments cannot end with '.lock'.";
  }
  return null;
}

export function validateGitBranchPrefix(prefix: string): string | null {
  if (prefix === "") return null;
  return validateGitBranchName(`${prefix}${SAMPLE_BRANCH_SUFFIX}`);
}
