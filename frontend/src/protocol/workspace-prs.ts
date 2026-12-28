import { apiBase, authHeaders, errorMessageFromResponseText, fetchWithTimeout } from "./api";
import { appendWorkspaceOwner, workspaceRequestOwner } from "./workspace-owner";

export type PullRequestProvider = "github" | "gitlab";
export type PullRequestFilterState = "open" | "closed" | "merged" | "all";
export type PullRequestDiffSide = "LEFT" | "RIGHT";
export type PullRequestCommentSubjectType = "line" | "file";
export type PullRequestCommentType = "issue" | "review" | "discussion";

export interface PullRequestTargetIdentity {
  provider: PullRequestProvider;
  host?: string;
  owner?: string;
  repo?: string;
  url?: string;
}

export interface WorkspacePullRequestItem {
  provider?: PullRequestProvider;
  host?: string;
  owner?: string;
  repo?: string;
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
  provider?: PullRequestProvider;
  items: WorkspacePullRequestItem[];
  message: string;
}

export interface WorkspacePullRequestFile {
  path: string;
  previousPath?: string;
  status?: string;
  additions?: number;
  deletions?: number;
  patch?: string;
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

export interface WorkspacePullRequestCommentReply {
  id: string;
  databaseId?: string;
  nodeId?: string;
  discussionId?: string;
  author: string;
  body: string;
  createdAt: string;
  source: "github" | "gitlab" | "local";
}

export interface WorkspacePullRequestComment {
  id: string;
  databaseId?: string;
  nodeId?: string;
  threadId?: string;
  discussionId?: string;
  commentType?: PullRequestCommentType;
  author: string;
  body: string;
  createdAt: string;
  updatedAt?: string;
  path?: string;
  line?: number;
  side?: PullRequestDiffSide;
  startLine?: number;
  startSide?: PullRequestDiffSide;
  subjectType?: PullRequestCommentSubjectType;
  commitOid?: string;
  resolved?: boolean;
  source: "github" | "gitlab" | "local";
  pending?: boolean;
  remotePending?: boolean;
  pendingReviewId?: string | null;
  pendingReviewNodeId?: string | null;
  reactions?: Record<string, number>;
  replies?: WorkspacePullRequestCommentReply[];
}

export interface WorkspacePullRequestDetail extends WorkspacePullRequestItem {
  body?: string;
  createdAt?: string;
  headRefOid?: string;
  diffRefs?: {
    baseSha?: string;
    startSha?: string;
    headSha?: string;
  };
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
  verifiedRemote?: boolean;
}

export interface WorkspacePendingReviewResponse {
  provider: PullRequestProvider;
  number: number;
  pendingReviewId: string | null;
  nodeId?: string | null;
  commitOid?: string | null;
  body: string;
  comments: WorkspacePullRequestComment[];
}

export interface PersistedPendingReviewState {
  prKey: string;
  provider: PullRequestProvider;
  host?: string;
  owner?: string;
  repo?: string;
  number: number;
  headRefOid?: string;
  pendingReviewId?: string | null;
  nodeId?: string | null;
  summary: string;
  comments: WorkspacePullRequestComment[];
  updatedAt: number;
}

export interface ParsedDiffLine {
  kind: "context" | "add" | "del";
  oldLine: number | null;
  newLine: number | null;
  side: PullRequestDiffSide;
  line: number;
  text: string;
}

export interface ParsedDiffHunk {
  header: string;
  oldStart: number;
  newStart: number;
  lines: ParsedDiffLine[];
}

export type PullRequestMutationResult =
  | { ok: true; data?: Record<string, unknown> }
  | {
      ok: false;
      unsupportedEndpoint?: boolean;
      status?: number;
      code?: string;
      expectedHeadSha?: string;
      currentHeadSha?: string;
      message: string;
      suggestedCliCommand?: string;
    };

function resolveEndpointBase(target?: PullRequestTargetIdentity): string {
  return target?.provider === "gitlab" ? "/api/workspace/gitlab/mrs" : "/api/workspace/github/prs";
}

function buildTargetBody(target?: PullRequestTargetIdentity): Record<string, string> | undefined {
  if (!target) return undefined;
  const out: Record<string, string> = { provider: target.provider };
  if (target.host?.trim()) out.host = target.host.trim().toLowerCase();
  if (target.owner?.trim()) out.owner = target.owner.trim();
  if (target.repo?.trim()) out.repo = target.repo.trim();
  return out;
}

function appendTargetQueryParams(url: URL, target?: PullRequestTargetIdentity): void {
  if (!target) return;
  if (target.provider === "gitlab") {
    url.searchParams.set("provider", "gitlab");
  } else if (target.host || target.owner || target.repo) {
    url.searchParams.set("provider", "github");
  }
  if (target.host?.trim()) url.searchParams.set("target_host", target.host.trim().toLowerCase());
  if (target.owner?.trim()) url.searchParams.set("target_owner", target.owner.trim());
  if (target.repo?.trim()) url.searchParams.set("target_repo", target.repo.trim());
}

function formatRepoFlag(target?: PullRequestTargetIdentity): string {
  if (!target?.owner || !target?.repo) return "";
  const host = target.host?.trim() || (target.provider === "gitlab" ? "gitlab.com" : "github.com");
  return ` -R ${host}/${target.owner}/${target.repo}`;
}

function parseErrorPayload(rawText: string, statusText: string): {
  message: string;
  code?: string;
  expectedHeadSha?: string;
  currentHeadSha?: string;
} {
  try {
    const parsed = JSON.parse(rawText) as { detail?: unknown; message?: unknown; code?: unknown };
    const detail = parsed?.detail;
    if (detail && typeof detail === "object") {
      const rec = detail as Record<string, unknown>;
      return {
        message: typeof rec.message === "string" && rec.message.trim()
          ? rec.message
          : errorMessageFromResponseText(rawText, statusText),
        code: typeof rec.code === "string" ? rec.code : undefined,
        expectedHeadSha: typeof rec.expected_head_sha === "string" ? rec.expected_head_sha : undefined,
        currentHeadSha: typeof rec.current_head_sha === "string" ? rec.current_head_sha : undefined,
      };
    }
  } catch {
    // Non-JSON response body handled by default formatter.
  }
  return { message: errorMessageFromResponseText(rawText, statusText) };
}

export function buildPullRequestIdentityKey(
  target: PullRequestTargetIdentity | null | undefined,
  prNumber: number,
  workingDirectory = "",
): string {
  const provider: PullRequestProvider = target?.provider === "gitlab" ? "gitlab" : "github";
  const host = (target?.host || (provider === "gitlab" ? "gitlab.com" : "github.com")).trim().toLowerCase();
  const owner = (target?.owner || "").trim().toLowerCase();
  const repo = (target?.repo || "").trim().toLowerCase();
  if (owner && repo) {
    return `${provider}:${host}:${owner}/${repo}:${prNumber}`;
  }
  const normalizedWorkspace = workingDirectory.trim().replace(/[\\/]+$/, "");
  return `${provider}:${host}:ws(${normalizedWorkspace}):${prNumber}`;
}

export function parseUnifiedDiffPatch(patch: string | undefined | null): ParsedDiffHunk[] {
  if (!patch || !patch.trim()) return [];
  const rawLines = patch.replace(/\r\n/g, "\n").split("\n");
  const hunks: ParsedDiffHunk[] = [];
  let current: ParsedDiffHunk | null = null;
  let oldLine = 0;
  let newLine = 0;

  for (const raw of rawLines) {
    const headerMatch = raw.match(/^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@(.*)$/);
    if (headerMatch) {
      oldLine = Number(headerMatch[1]);
      newLine = Number(headerMatch[2]);
      current = { header: raw, oldStart: oldLine, newStart: newLine, lines: [] };
      hunks.push(current);
      continue;
    }
    if (!current) continue;
    if (raw.startsWith("\\ No newline")) continue;
    if (raw.startsWith("+")) {
      current.lines.push({
        kind: "add",
        oldLine: null,
        newLine,
        side: "RIGHT",
        line: newLine,
        text: raw.slice(1),
      });
      newLine += 1;
    } else if (raw.startsWith("-")) {
      current.lines.push({
        kind: "del",
        oldLine,
        newLine: null,
        side: "LEFT",
        line: oldLine,
        text: raw.slice(1),
      });
      oldLine += 1;
    } else if (raw.startsWith(" ") || raw === "") {
      current.lines.push({
        kind: "context",
        oldLine,
        newLine,
        side: "RIGHT",
        line: newLine,
        text: raw.startsWith(" ") ? raw.slice(1) : raw,
      });
      oldLine += 1;
      newLine += 1;
    }
  }
  return hunks;
}

async function sendPrMutation(
  workingDirectory: string,
  path: string,
  method: "POST" | "PUT" | "PATCH" | "DELETE",
  body: Record<string, unknown> | undefined,
  suggestedCliCommand: string,
  target?: PullRequestTargetIdentity,
  extraQuery?: Record<string, string | undefined>,
): Promise<PullRequestMutationResult> {
  const endpointBase = resolveEndpointBase(target);
  try {
    const url = new URL(`${endpointBase}${path}`, apiBase());
    if (workingDirectory) {
      url.searchParams.set("workspace_root", workingDirectory);
    }
    appendTargetQueryParams(url, target);
    if (extraQuery) {
      for (const [key, val] of Object.entries(extraQuery)) {
        if (val !== undefined && val !== "") {
          url.searchParams.set(key, val);
        }
      }
    }
    appendWorkspaceOwner(url, workspaceRequestOwner());
    const targetBody = buildTargetBody(target);
    const finalBody = body !== undefined
      ? (targetBody ? { ...body, target: targetBody } : body)
      : undefined;
    const response = await fetchWithTimeout(url, {
      method,
      headers: authHeaders(finalBody ? { "content-type": "application/json" } : undefined),
      ...(finalBody ? { body: JSON.stringify(finalBody) } : {}),
    });
    if (response.ok) {
      const text = await response.text().catch(() => "");
      return { ok: true, data: text.trim() ? (JSON.parse(text) as Record<string, unknown>) : {} };
    }
    const rawError = await response.text().catch(() => "");
    const parsedErr = parseErrorPayload(rawError, response.statusText);
    if (response.status === 404 || response.status === 405 || response.status === 501) {
      return {
        ok: false,
        unsupportedEndpoint: true,
        status: response.status,
        code: parsedErr.code,
        message: parsedErr.message || `Backend endpoint ${method} ${endpointBase}${path} is not yet available.`,
        suggestedCliCommand,
      };
    }
    return {
      ok: false,
      status: response.status,
      code: parsedErr.code,
      expectedHeadSha: parsedErr.expectedHeadSha,
      currentHeadSha: parsedErr.currentHeadSha,
      message: parsedErr.message,
    };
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
  options: { method: "merge" | "squash" | "rebase"; headSha?: string; commitTitle?: string; autoMerge?: boolean },
  target?: PullRequestTargetIdentity,
): Promise<PullRequestMutationResult> => {
  const repoFlag = formatRepoFlag(target);
  const cli = target?.provider === "gitlab"
    ? `glab mr merge ${prNumber} --yes${options.method === "squash" ? " --squash" : options.method === "rebase" ? " --rebase" : ""}${options.autoMerge ? " --auto-merge" : ""}${repoFlag}`
    : `gh pr merge ${prNumber} --${options.method}${options.headSha ? ` --match-head-commit ${options.headSha}` : ""}${repoFlag}`;
  return sendPrMutation(
    workingDirectory,
    `/${prNumber}/merge`,
    "POST",
    {
      method: options.method,
      ...(options.headSha ? { head_sha: options.headSha } : {}),
      ...(options.commitTitle ? { commit_title: options.commitTitle } : {}),
      ...(options.autoMerge ? { auto_merge: true } : {}),
    },
    cli,
    target,
  );
};

export const setWorkspacePullRequestAutoMerge = (
  workingDirectory: string,
  prNumber: number,
  options: { enabled: boolean; method: "merge" | "squash" | "rebase"; headSha?: string },
  target?: PullRequestTargetIdentity,
): Promise<PullRequestMutationResult> => {
  const repoFlag = formatRepoFlag(target);
  const cli = target?.provider === "gitlab"
    ? (options.enabled ? `glab mr merge ${prNumber} --auto-merge --yes${repoFlag}` : `# Cancel auto-merge on MR !${prNumber}${repoFlag}`)
    : (options.enabled
      ? `gh pr merge ${prNumber} --auto --${options.method}${repoFlag}`
      : `gh pr merge ${prNumber} --disable-auto${repoFlag}`);
  return sendPrMutation(
    workingDirectory,
    `/${prNumber}/auto-merge`,
    "POST",
    {
      enabled: options.enabled,
      method: options.method,
      ...(options.headSha ? { head_sha: options.headSha } : {}),
    },
    cli,
    target,
  );
};

export const submitWorkspacePullRequestReview = (
  workingDirectory: string,
  prNumber: number,
  options: {
    event: "APPROVE" | "REQUEST_CHANGES" | "COMMENT";
    body: string;
    headSha?: string;
    pendingReviewId?: string | null;
    publishDraftNotes?: boolean;
    comments?: Array<{
      path?: string;
      line?: number;
      side?: PullRequestDiffSide;
      startLine?: number;
      startSide?: PullRequestDiffSide;
      subjectType?: PullRequestCommentSubjectType;
      body: string;
    }>;
  },
  target?: PullRequestTargetIdentity,
): Promise<PullRequestMutationResult> => {
  const repoFlag = formatRepoFlag(target);
  const cli = target?.provider === "gitlab"
    ? (options.event === "APPROVE"
      ? `glab mr approve ${prNumber}${repoFlag}`
      : `glab mr note ${prNumber} --message ${JSON.stringify(options.body.trim() || "Review comment")}${repoFlag}`)
    : `gh pr review ${prNumber} --${options.event === "APPROVE" ? "approve" : options.event === "REQUEST_CHANGES" ? "request-changes" : "comment"}${options.body.trim() ? ` --body ${JSON.stringify(options.body.trim())}` : ""}${repoFlag}`;
  return sendPrMutation(
    workingDirectory,
    `/${prNumber}/review`,
    "POST",
    {
      event: options.event,
      body: options.body,
      ...(options.headSha ? { head_sha: options.headSha } : {}),
      ...(options.pendingReviewId ? { pending_review_id: options.pendingReviewId } : {}),
      ...(options.publishDraftNotes ? { publish_draft_notes: true } : {}),
      ...(options.comments?.length
        ? {
            comments: options.comments.map((c) => ({
              body: c.body,
              ...(c.path ? { path: c.path } : {}),
              ...(typeof c.line === "number" ? { line: c.line } : {}),
              ...(c.side ? { side: c.side } : {}),
              ...(typeof c.startLine === "number" ? { start_line: c.startLine } : {}),
              ...(c.startSide ? { start_side: c.startSide } : {}),
              ...(c.subjectType ? { subject_type: c.subjectType } : {}),
            })),
          }
        : {}),
    },
    cli,
    target,
  );
};

export const updateWorkspacePullRequestState = (
  workingDirectory: string,
  prNumber: number,
  action: "ready" | "draft" | "close" | "reopen",
  target?: PullRequestTargetIdentity,
): Promise<PullRequestMutationResult> => {
  const repoFlag = formatRepoFlag(target);
  const cli = target?.provider === "gitlab"
    ? (action === "ready"
      ? `glab mr update ${prNumber} --ready${repoFlag}`
      : action === "draft"
        ? `glab mr update ${prNumber} --draft${repoFlag}`
        : action === "close"
          ? `glab mr close ${prNumber}${repoFlag}`
          : `glab mr reopen ${prNumber}${repoFlag}`)
    : (action === "ready"
      ? `gh pr ready ${prNumber}${repoFlag}`
      : action === "draft"
        ? `gh pr ready ${prNumber} --undo${repoFlag}`
        : action === "close"
          ? `gh pr close ${prNumber}${repoFlag}`
          : `gh pr reopen ${prNumber}${repoFlag}`);
  return sendPrMutation(
    workingDirectory,
    `/${prNumber}/state`,
    "POST",
    { action },
    cli,
    target,
  );
};

export const updateWorkspacePullRequestDescription = (
  workingDirectory: string,
  prNumber: number,
  body: string,
  target?: PullRequestTargetIdentity,
): Promise<PullRequestMutationResult> => {
  const repoFlag = formatRepoFlag(target);
  const cli = target?.provider === "gitlab"
    ? `glab mr update ${prNumber} --description ${JSON.stringify(body)}${repoFlag}`
    : `gh pr edit ${prNumber} --body ${JSON.stringify(body)}${repoFlag}`;
  return sendPrMutation(
    workingDirectory,
    `/${prNumber}/description`,
    "PATCH",
    { body },
    cli,
    target,
  );
};

export const updateWorkspacePullRequestLabels = (
  workingDirectory: string,
  prNumber: number,
  options: { add?: string[]; remove?: string[] },
  target?: PullRequestTargetIdentity,
): Promise<PullRequestMutationResult> => {
  const repoFlag = formatRepoFlag(target);
  const cli = target?.provider === "gitlab"
    ? `glab mr update ${prNumber}${options.add?.length ? ` --label ${JSON.stringify(options.add.join(","))}` : ""}${options.remove?.length ? ` --unlabel ${JSON.stringify(options.remove.join(","))}` : ""}${repoFlag}`
    : `gh pr edit ${prNumber}${options.add?.length ? ` --add-label ${JSON.stringify(options.add.join(","))}` : ""}${options.remove?.length ? ` --remove-label ${JSON.stringify(options.remove.join(","))}` : ""}${repoFlag}`;
  return sendPrMutation(
    workingDirectory,
    `/${prNumber}/labels`,
    "POST",
    options,
    cli,
    target,
  );
};

export const updateWorkspacePullRequestReviewers = (
  workingDirectory: string,
  prNumber: number,
  options: { add?: string[]; remove?: string[] },
  target?: PullRequestTargetIdentity,
): Promise<PullRequestMutationResult> => {
  const repoFlag = formatRepoFlag(target);
  const cli = target?.provider === "gitlab"
    ? `glab mr update ${prNumber}${options.add?.length ? ` --reviewer ${JSON.stringify(options.add.join(","))}` : ""}${repoFlag}`
    : `gh pr edit ${prNumber}${options.add?.length ? ` --add-reviewer ${JSON.stringify(options.add.join(","))}` : ""}${options.remove?.length ? ` --remove-reviewer ${JSON.stringify(options.remove.join(","))}` : ""}${repoFlag}`;
  return sendPrMutation(
    workingDirectory,
    `/${prNumber}/reviewers`,
    "POST",
    options,
    cli,
    target,
  );
};

export const postWorkspacePullRequestComment = (
  workingDirectory: string,
  prNumber: number,
  payload: {
    body: string;
    path?: string;
    line?: number;
    side?: PullRequestDiffSide;
    startLine?: number;
    startSide?: PullRequestDiffSide;
    subjectType?: PullRequestCommentSubjectType;
    headSha?: string;
    inReplyTo?: string;
    threadId?: string;
    discussionId?: string;
    commentType?: PullRequestCommentType;
  },
  target?: PullRequestTargetIdentity,
): Promise<PullRequestMutationResult> => {
  const repoFlag = formatRepoFlag(target);
  const cli = target?.provider === "gitlab"
    ? `glab mr note ${prNumber} --message ${JSON.stringify(payload.body)}${repoFlag}`
    : `gh pr comment ${prNumber} --body ${JSON.stringify(payload.body)}${repoFlag}`;
  return sendPrMutation(
    workingDirectory,
    `/${prNumber}/comments`,
    "POST",
    payload,
    cli,
    target,
  );
};

export const updateWorkspacePullRequestComment = (
  workingDirectory: string,
  prNumber: number,
  commentId: string,
  payload: {
    body: string;
    commentType?: PullRequestCommentType;
    discussionId?: string;
  },
  target?: PullRequestTargetIdentity,
): Promise<PullRequestMutationResult> =>
  sendPrMutation(
    workingDirectory,
    `/${prNumber}/comments/${encodeURIComponent(commentId)}`,
    "PATCH",
    payload,
    `# Update comment ${commentId} on ${target?.provider === "gitlab" ? "MR !" : "PR #"}${prNumber}`,
    target,
  );

export const deleteWorkspacePullRequestComment = (
  workingDirectory: string,
  prNumber: number,
  commentId: string,
  options?: {
    commentType?: PullRequestCommentType;
    discussionId?: string;
  },
  target?: PullRequestTargetIdentity,
): Promise<PullRequestMutationResult> =>
  sendPrMutation(
    workingDirectory,
    `/${prNumber}/comments/${encodeURIComponent(commentId)}`,
    "DELETE",
    undefined,
    `# Delete comment ${commentId} on ${target?.provider === "gitlab" ? "MR !" : "PR #"}${prNumber}`,
    target,
    {
      comment_type: options?.commentType,
      discussion_id: options?.discussionId,
    },
  );

export const resolveWorkspacePullRequestThread = (
  workingDirectory: string,
  prNumber: number,
  commentId: string,
  resolved: boolean,
  target?: PullRequestTargetIdentity,
  discussionId?: string,
): Promise<PullRequestMutationResult> =>
  sendPrMutation(
    workingDirectory,
    `/${prNumber}/comments/${encodeURIComponent(commentId)}/resolve`,
    "POST",
    { resolved, ...(discussionId ? { discussionId } : {}) },
    `# Resolve thread ${commentId} on ${target?.provider === "gitlab" ? "MR !" : "PR #"}${prNumber}`,
    target,
  );

export async function fetchWorkspacePullRequestPendingReview(
  workingDirectory: string,
  prNumber: number,
  signal?: AbortSignal,
  target?: PullRequestTargetIdentity,
): Promise<WorkspacePendingReviewResponse | null> {
  const endpointBase = resolveEndpointBase(target);
  const url = new URL(`${endpointBase}/${prNumber}/pending-review`, apiBase());
  if (workingDirectory) {
    url.searchParams.set("workspace_root", workingDirectory);
  }
  appendTargetQueryParams(url, target);
  appendWorkspaceOwner(url, workspaceRequestOwner());
  const response = await fetchWithTimeout(url, { headers: authHeaders(), signal });
  if (response.status === 404 || response.status === 405 || response.status === 501) {
    return null;
  }
  if (!response.ok) {
    throw new Error(errorMessageFromResponseText(await response.text(), response.statusText));
  }
  const data = (await response.json()) as Partial<WorkspacePendingReviewResponse>;
  return {
    provider: data.provider === "gitlab" || target?.provider === "gitlab" ? "gitlab" : "github",
    number: typeof data.number === "number" ? data.number : prNumber,
    pendingReviewId: typeof data.pendingReviewId === "string" ? data.pendingReviewId : null,
    nodeId: typeof data.nodeId === "string" ? data.nodeId : null,
    commitOid: typeof data.commitOid === "string" ? data.commitOid : null,
    body: typeof data.body === "string" ? data.body : "",
    comments: Array.isArray(data.comments) ? data.comments : [],
  };
}

export const addWorkspacePullRequestPendingComment = (
  workingDirectory: string,
  prNumber: number,
  payload: {
    body: string;
    path?: string;
    line?: number;
    side?: PullRequestDiffSide;
    startLine?: number;
    startSide?: PullRequestDiffSide;
    subjectType?: PullRequestCommentSubjectType;
    headSha?: string;
    pendingReviewId?: string | null;
  },
  target?: PullRequestTargetIdentity,
): Promise<PullRequestMutationResult> =>
  sendPrMutation(
    workingDirectory,
    `/${prNumber}/pending-review/comments`,
    "POST",
    {
      body: payload.body,
      ...(payload.path ? { path: payload.path } : {}),
      ...(typeof payload.line === "number" ? { line: payload.line } : {}),
      ...(payload.side ? { side: payload.side } : {}),
      ...(typeof payload.startLine === "number" ? { startLine: payload.startLine } : {}),
      ...(payload.startSide ? { startSide: payload.startSide } : {}),
      ...(payload.subjectType ? { subjectType: payload.subjectType } : {}),
      ...(payload.headSha ? { headSha: payload.headSha } : {}),
      ...(payload.pendingReviewId ? { pendingReviewId: payload.pendingReviewId } : {}),
    },
    `# Add pending review comment on ${target?.provider === "gitlab" ? "MR !" : "PR #"}${prNumber}`,
    target,
  );

export const updateWorkspacePullRequestPendingComment = (
  workingDirectory: string,
  prNumber: number,
  commentId: string,
  body: string,
  target?: PullRequestTargetIdentity,
): Promise<PullRequestMutationResult> =>
  sendPrMutation(
    workingDirectory,
    `/${prNumber}/pending-review/comments/${encodeURIComponent(commentId)}`,
    "PATCH",
    { body },
    `# Update pending comment ${commentId} on ${target?.provider === "gitlab" ? "MR !" : "PR #"}${prNumber}`,
    target,
  );

export const deleteWorkspacePullRequestPendingComment = (
  workingDirectory: string,
  prNumber: number,
  commentId: string,
  target?: PullRequestTargetIdentity,
): Promise<PullRequestMutationResult> =>
  sendPrMutation(
    workingDirectory,
    `/${prNumber}/pending-review/comments/${encodeURIComponent(commentId)}`,
    "DELETE",
    undefined,
    `# Delete pending comment ${commentId} on ${target?.provider === "gitlab" ? "MR !" : "PR #"}${prNumber}`,
    target,
  );

export const discardWorkspacePullRequestPendingReview = (
  workingDirectory: string,
  prNumber: number,
  options?: { pendingReviewId?: string | null },
  target?: PullRequestTargetIdentity,
): Promise<PullRequestMutationResult> =>
  sendPrMutation(
    workingDirectory,
    `/${prNumber}/pending-review`,
    "DELETE",
    undefined,
    `# Discard pending review on ${target?.provider === "gitlab" ? "MR !" : "PR #"}${prNumber}`,
    target,
    {
      pending_review_id: options?.pendingReviewId || undefined,
    },
  );

export async function fetchWorkspacePullRequests(
  workingDirectory: string,
  state: PullRequestFilterState = "open",
  limit = 30,
  signal?: AbortSignal,
  target?: PullRequestTargetIdentity,
): Promise<WorkspacePullRequestListResponse> {
  const endpointBase = resolveEndpointBase(target);
  const url = new URL(endpointBase, apiBase());
  if (workingDirectory) {
    url.searchParams.set("workspace_root", workingDirectory);
  }
  url.searchParams.set("state", state);
  url.searchParams.set("limit", String(limit));
  appendTargetQueryParams(url, target);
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
    provider: data?.provider ?? target?.provider ?? "github",
    items: Array.isArray(data?.items) ? data.items : [],
    message: typeof data?.message === "string" ? data.message : "",
  };
}

export async function fetchWorkspacePullRequestDetail(
  workingDirectory: string,
  prNumber: number,
  signal?: AbortSignal,
  target?: PullRequestTargetIdentity,
): Promise<WorkspacePullRequestDetail> {
  const endpointBase = resolveEndpointBase(target);
  const url = new URL(`${endpointBase}/${prNumber}`, apiBase());
  if (workingDirectory) {
    url.searchParams.set("workspace_root", workingDirectory);
  }
  appendTargetQueryParams(url, target);
  appendWorkspaceOwner(url, workspaceRequestOwner());
  const response = await fetchWithTimeout(url, { headers: authHeaders(), signal });
  if (!response.ok) {
    throw new Error(errorMessageFromResponseText(await response.text(), response.statusText));
  }
  const detail = (await response.json()) as WorkspacePullRequestDetail;
  return {
    ...detail,
    provider: detail.provider ?? target?.provider ?? "github",
    host: detail.host ?? target?.host,
    owner: detail.owner ?? target?.owner,
    repo: detail.repo ?? target?.repo,
    verifiedRemote: detail.verifiedRemote !== false,
  };
}

export async function checkoutWorkspacePullRequest(
  workingDirectory: string,
  prNumber: number,
  target?: PullRequestTargetIdentity,
): Promise<{ ok: boolean; number: number; output: string }> {
  const endpointBase = resolveEndpointBase(target);
  const url = new URL(`${endpointBase}/${prNumber}/checkout`, apiBase());
  url.searchParams.set("workspace_root", workingDirectory);
  appendTargetQueryParams(url, target);
  appendWorkspaceOwner(url, workspaceRequestOwner());
  const response = await fetchWithTimeout(url, { method: "POST", headers: authHeaders() });
  if (!response.ok) {
    throw new Error(errorMessageFromResponseText(await response.text(), response.statusText));
  }
  return (await response.json()) as { ok: boolean; number: number; output: string };
}

export async function fetchConversationTranscriptPage(
  conversationId: string,
  sessionId: string,
  signal?: AbortSignal,
): Promise<{ transcript: Record<string, unknown>[] } | null> {
  if (!conversationId || !sessionId) return null;
  const url = new URL(`/api/conversations/${encodeURIComponent(conversationId)}/messages`, apiBase());
  url.searchParams.set("session_id", sessionId);
  url.searchParams.set("limit", "80");
  const response = await fetchWithTimeout(url, { headers: authHeaders(), signal });
  if (!response.ok) return null;
  const data = (await response.json()) as { transcript?: Record<string, unknown>[] };
  return { transcript: Array.isArray(data?.transcript) ? data.transcript : [] };
}

// ---------------------------------------------------------------------------
// Durable client-side persistence keyed by PR/MR identity (FE-022 & FE-023)
// ---------------------------------------------------------------------------

const PENDING_REVIEW_STORAGE_PREFIX = "minicode.code-review.pending-review:";
const LINKED_THREAD_STORAGE_PREFIX = "minicode.code-review.linked-thread:";

export function readPendingReviewState(prKey: string): PersistedPendingReviewState | null {
  if (!prKey) return null;
  try {
    const raw = localStorage.getItem(`${PENDING_REVIEW_STORAGE_PREFIX}${prKey}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PersistedPendingReviewState>;
    if (!parsed || typeof parsed !== "object") return null;
    return {
      prKey,
      provider: parsed.provider === "gitlab" ? "gitlab" : "github",
      host: typeof parsed.host === "string" ? parsed.host : undefined,
      owner: typeof parsed.owner === "string" ? parsed.owner : undefined,
      repo: typeof parsed.repo === "string" ? parsed.repo : undefined,
      number: typeof parsed.number === "number" ? parsed.number : 0,
      headRefOid: typeof parsed.headRefOid === "string" ? parsed.headRefOid : undefined,
      pendingReviewId: typeof parsed.pendingReviewId === "string" ? parsed.pendingReviewId : null,
      nodeId: typeof parsed.nodeId === "string" ? parsed.nodeId : null,
      summary: typeof parsed.summary === "string" ? parsed.summary : "",
      comments: Array.isArray(parsed.comments)
        ? parsed.comments.filter((c): c is WorkspacePullRequestComment => Boolean(c && typeof c === "object" && typeof c.id === "string" && typeof c.body === "string"))
        : [],
      updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : Date.now(),
    };
  } catch {
    return null;
  }
}

export function writePendingReviewState(prKey: string, state: PersistedPendingReviewState): void {
  if (!prKey) return;
  try {
    const hasData = state.comments.length > 0 || Boolean(state.summary.trim()) || Boolean(state.pendingReviewId);
    if (!hasData) {
      localStorage.removeItem(`${PENDING_REVIEW_STORAGE_PREFIX}${prKey}`);
      return;
    }
    localStorage.setItem(`${PENDING_REVIEW_STORAGE_PREFIX}${prKey}`, JSON.stringify(state));
  } catch {
    // Ignore storage quota failures in restricted environments.
  }
}

export function clearPendingReviewState(prKey: string): void {
  if (!prKey) return;
  try {
    localStorage.removeItem(`${PENDING_REVIEW_STORAGE_PREFIX}${prKey}`);
  } catch {
    // Ignore storage failures.
  }
}

export function readLinkedReviewThreadId(prKey: string): string | null {
  if (!prKey) return null;
  try {
    const raw = localStorage.getItem(`${LINKED_THREAD_STORAGE_PREFIX}${prKey}`);
    return raw && raw.trim() ? raw.trim() : null;
  } catch {
    return null;
  }
}

export function writeLinkedReviewThreadId(prKey: string, conversationId: string): void {
  if (!prKey || !conversationId.trim()) return;
  try {
    localStorage.setItem(`${LINKED_THREAD_STORAGE_PREFIX}${prKey}`, conversationId.trim());
  } catch {
    // Ignore storage failures.
  }
}

export function clearLinkedReviewThreadId(prKey: string): void {
  if (!prKey) return;
  try {
    localStorage.removeItem(`${LINKED_THREAD_STORAGE_PREFIX}${prKey}`);
  } catch {
    // Ignore storage failures.
  }
}
