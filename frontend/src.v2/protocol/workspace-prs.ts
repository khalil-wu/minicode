import { apiBase, authHeaders, errorMessageFromResponseText, fetchWithTimeout } from "./api";
import { appendWorkspaceOwner, workspaceRequestOwner } from "./workspace-owner";

export type PullRequestFilterState = "open" | "closed" | "merged" | "all";

export interface WorkspacePullRequestItem {
  number: number;
  title: string;
  state: string;
  isDraft?: boolean;
  url: string;
  headRefName: string;
  baseRefName: string;
  author?: { login?: string; name?: string } | null;
  updatedAt?: string;
  additions?: number;
  deletions?: number;
  changedFiles?: number;
  reviewDecision?: string;
  mergeable?: string;
}

export interface WorkspacePullRequestListResponse {
  available: boolean;
  eligible: boolean;
  authenticated: boolean;
  items: WorkspacePullRequestItem[];
  message: string;
}

export interface WorkspacePullRequestFile {
  path: string;
  additions?: number;
  deletions?: number;
}

export interface WorkspacePullRequestCheck {
  name?: string;
  context?: string;
  status?: string;
  conclusion?: string;
  state?: string;
  startedAt?: string;
  completedAt?: string;
  detailsUrl?: string;
}

export interface WorkspacePullRequestLabel {
  name: string;
  color?: string;
  description?: string;
}

export interface WorkspacePullRequestReview {
  id?: string;
  author?: { login?: string; name?: string } | null;
  state: "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED" | "DISMISSED" | "PENDING" | string;
  submittedAt?: string;
  commitOid?: string;
  body?: string;
}

export interface WorkspacePullRequestComment {
  id: string;
  author: string;
  body: string;
  createdAt: string;
  updatedAt?: string;
  path?: string;
  line?: number;
  resolved?: boolean;
  source: "github" | "gitlab" | "local";
  pending?: boolean;
  reactions?: Record<string, number>;
  replies?: Array<{
    id: string;
    author: string;
    body: string;
    createdAt: string;
    source: "github" | "gitlab" | "local";
  }>;
}

export interface WorkspacePullRequestDetail extends WorkspacePullRequestItem {
  body?: string;
  createdAt?: string;
  headRefOid?: string;
  mergeStateStatus?: string;
  autoMergeRequest?: { enabled?: boolean; mergeMethod?: "merge" | "squash" | "rebase" } | null;
  labels?: WorkspacePullRequestLabel[];
  reviewRequests?: Array<{ login?: string; name?: string }>;
  reviews?: WorkspacePullRequestReview[];
  comments?: WorkspacePullRequestComment[];
  files?: WorkspacePullRequestFile[];
  statusCheckRollup?: WorkspacePullRequestCheck[];
  allowMergeCommit?: boolean;
  allowSquashMerge?: boolean;
  allowRebaseMerge?: boolean;
}

export type PullRequestMutationResult =
  | { ok: true; data?: Record<string, unknown> }
  | { ok: false; unsupportedEndpoint?: boolean; status?: number; message: string; suggestedCliCommand?: string };

async function sendPrMutation(
  workingDirectory: string,
  path: string,
  method: "POST" | "PUT" | "PATCH" | "DELETE",
  body: Record<string, unknown> | undefined,
  suggestedCliCommand: string,
): Promise<PullRequestMutationResult> {
  try {
    const url = new URL(`/api/workspace/github/prs${path}`, apiBase());
    url.searchParams.set("workspace_root", workingDirectory);
    appendWorkspaceOwner(url, workspaceRequestOwner());
    const response = await fetchWithTimeout(url, {
      method,
      headers: authHeaders(body ? { "content-type": "application/json" } : undefined),
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (response.ok) {
      const text = await response.text().catch(() => "");
      return { ok: true, data: text.trim() ? (JSON.parse(text) as Record<string, unknown>) : {} };
    }
    const message = errorMessageFromResponseText(await response.text().catch(() => ""), response.statusText);
    if (response.status === 404 || response.status === 405 || response.status === 501) {
      return {
        ok: false,
        unsupportedEndpoint: true,
        status: response.status,
        message: message || `Backend endpoint ${method} /api/workspace/github/prs${path} is not yet available.`,
        suggestedCliCommand,
      };
    }
    return { ok: false, status: response.status, message };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : String(error),
      suggestedCliCommand,
    };
  }
}

export const mergeWorkspacePullRequest = (
  workingDirectory: string,
  prNumber: number,
  options: { method: "merge" | "squash" | "rebase"; headSha?: string; commitTitle?: string },
): Promise<PullRequestMutationResult> =>
  sendPrMutation(
    workingDirectory,
    `/${prNumber}/merge`,
    "POST",
    {
      method: options.method,
      ...(options.headSha ? { head_sha: options.headSha } : {}),
      ...(options.commitTitle ? { commit_title: options.commitTitle } : {}),
    },
    `gh pr merge ${prNumber} --${options.method}${options.headSha ? ` --match-head-commit ${options.headSha}` : ""}`,
  );

export const setWorkspacePullRequestAutoMerge = (
  workingDirectory: string,
  prNumber: number,
  options: { enabled: boolean; method: "merge" | "squash" | "rebase" },
): Promise<PullRequestMutationResult> =>
  sendPrMutation(
    workingDirectory,
    `/${prNumber}/auto-merge`,
    "POST",
    { enabled: options.enabled, method: options.method },
    options.enabled
      ? `gh pr merge ${prNumber} --auto --${options.method}`
      : `gh pr merge ${prNumber} --disable-auto`,
  );

export const submitWorkspacePullRequestReview = (
  workingDirectory: string,
  prNumber: number,
  options: {
    event: "APPROVE" | "REQUEST_CHANGES" | "COMMENT";
    body: string;
    headSha?: string;
    comments?: Array<{ path?: string; line?: number; body: string }>;
  },
): Promise<PullRequestMutationResult> =>
  sendPrMutation(
    workingDirectory,
    `/${prNumber}/review`,
    "POST",
    {
      event: options.event,
      body: options.body,
      ...(options.headSha ? { head_sha: options.headSha } : {}),
      ...(options.comments?.length ? { comments: options.comments } : {}),
    },
    `gh pr review ${prNumber} --${options.event === "APPROVE" ? "approve" : options.event === "REQUEST_CHANGES" ? "request-changes" : "comment"}${options.body.trim() ? ` --body ${JSON.stringify(options.body.trim())}` : ""}`,
  );

export const updateWorkspacePullRequestState = (
  workingDirectory: string,
  prNumber: number,
  action: "ready" | "draft" | "close" | "reopen",
): Promise<PullRequestMutationResult> =>
  sendPrMutation(
    workingDirectory,
    `/${prNumber}/state`,
    "POST",
    { action },
    action === "ready"
      ? `gh pr ready ${prNumber}`
      : action === "draft"
        ? `gh pr ready ${prNumber} --undo`
        : action === "close"
          ? `gh pr close ${prNumber}`
          : `gh pr reopen ${prNumber}`,
  );

export const updateWorkspacePullRequestDescription = (
  workingDirectory: string,
  prNumber: number,
  body: string,
): Promise<PullRequestMutationResult> =>
  sendPrMutation(
    workingDirectory,
    `/${prNumber}/description`,
    "PATCH",
    { body },
    `gh pr edit ${prNumber} --body ${JSON.stringify(body)}`,
  );

export const updateWorkspacePullRequestLabels = (
  workingDirectory: string,
  prNumber: number,
  options: { add?: string[]; remove?: string[] },
): Promise<PullRequestMutationResult> =>
  sendPrMutation(
    workingDirectory,
    `/${prNumber}/labels`,
    "POST",
    options,
    `gh pr edit ${prNumber}${options.add?.length ? ` --add-label ${JSON.stringify(options.add.join(","))}` : ""}${options.remove?.length ? ` --remove-label ${JSON.stringify(options.remove.join(","))}` : ""}`,
  );

export const updateWorkspacePullRequestReviewers = (
  workingDirectory: string,
  prNumber: number,
  options: { add?: string[]; remove?: string[] },
): Promise<PullRequestMutationResult> =>
  sendPrMutation(
    workingDirectory,
    `/${prNumber}/reviewers`,
    "POST",
    options,
    `gh pr edit ${prNumber}${options.add?.length ? ` --add-reviewer ${JSON.stringify(options.add.join(","))}` : ""}${options.remove?.length ? ` --remove-reviewer ${JSON.stringify(options.remove.join(","))}` : ""}`,
  );

export const postWorkspacePullRequestComment = (
  workingDirectory: string,
  prNumber: number,
  payload: { body: string; path?: string; line?: number; inReplyTo?: string },
): Promise<PullRequestMutationResult> =>
  sendPrMutation(
    workingDirectory,
    `/${prNumber}/comments`,
    "POST",
    payload,
    `gh pr comment ${prNumber} --body ${JSON.stringify(payload.body)}`,
  );

export const resolveWorkspacePullRequestThread = (
  workingDirectory: string,
  prNumber: number,
  commentId: string,
  resolved: boolean,
): Promise<PullRequestMutationResult> =>
  sendPrMutation(
    workingDirectory,
    `/${prNumber}/comments/${encodeURIComponent(commentId)}/resolve`,
    "POST",
    { resolved },
    `# Resolve thread ${commentId} on PR #${prNumber}`,
  );

export async function fetchWorkspacePullRequests(
  workingDirectory: string,
  state: PullRequestFilterState = "open",
  limit = 30,
  signal?: AbortSignal,
): Promise<WorkspacePullRequestListResponse> {
  const url = new URL("/api/workspace/github/prs", apiBase());
  url.searchParams.set("workspace_root", workingDirectory);
  url.searchParams.set("state", state);
  url.searchParams.set("limit", String(limit));
  appendWorkspaceOwner(url, workspaceRequestOwner());
  const response = await fetchWithTimeout(url, { headers: authHeaders(), signal });
  if (!response.ok) {
    throw new Error(errorMessageFromResponseText(await response.text(), response.statusText));
  }
  const data = (await response.json()) as Partial<WorkspacePullRequestListResponse>;
  return {
    available: Boolean(data?.available),
    eligible: Boolean(data?.eligible),
    authenticated: Boolean(data?.authenticated),
    items: Array.isArray(data?.items) ? data.items : [],
    message: typeof data?.message === "string" ? data.message : "",
  };
}

export async function fetchWorkspacePullRequestDetail(
  workingDirectory: string,
  prNumber: number,
  signal?: AbortSignal,
): Promise<WorkspacePullRequestDetail> {
  const url = new URL(`/api/workspace/github/prs/${prNumber}`, apiBase());
  url.searchParams.set("workspace_root", workingDirectory);
  appendWorkspaceOwner(url, workspaceRequestOwner());
  const response = await fetchWithTimeout(url, { headers: authHeaders(), signal });
  if (!response.ok) {
    throw new Error(errorMessageFromResponseText(await response.text(), response.statusText));
  }
  return (await response.json()) as WorkspacePullRequestDetail;
}

export async function checkoutWorkspacePullRequest(
  workingDirectory: string,
  prNumber: number,
): Promise<{ ok: boolean; number: number; output: string }> {
  const url = new URL(`/api/workspace/github/prs/${prNumber}/checkout`, apiBase());
  url.searchParams.set("workspace_root", workingDirectory);
  appendWorkspaceOwner(url, workspaceRequestOwner());
  const response = await fetchWithTimeout(url, { method: "POST", headers: authHeaders() });
  if (!response.ok) {
    throw new Error(errorMessageFromResponseText(await response.text(), response.statusText));
  }
  return (await response.json()) as { ok: boolean; number: number; output: string };
}
