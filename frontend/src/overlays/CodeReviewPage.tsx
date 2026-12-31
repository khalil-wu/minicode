import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Copy,
  ExternalLink,
  GitBranch,
  GitMerge,
  GitPullRequest,
  LoaderCircle,
  MessageSquare,
  MessageSquarePlus,
  MoreHorizontal,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Send,
  Sparkles,
  Trash2,
  X,
} from "../lib/icons";
import { copyCodeReviewLink, openCodeReviewLink } from "../lib/code-review-links";
import { defaultCodeReviewInstance, normalizeCodeReviewInstance } from "../lib/code-review-instances";
import { useI18n } from "../i18n";
import {
  closeCodeReview,
  isSafeHttpUrl,
  parsePullRequestUrl,
  readViewedFiles,
  writeViewedFiles,
  type CodeReviewProvider,
  type CodeReviewRouteState,
  type PullRequestRouteRef,
} from "../lib/code-review-navigation";
import {
  addWorkspacePullRequestPendingComment,
  buildPullRequestIdentityKey,
  checkoutWorkspacePullRequest,
  clearPendingReviewState,
  deleteWorkspacePullRequestComment,
  deleteWorkspacePullRequestPendingComment,
  discardWorkspacePullRequestPendingReview,
  fetchConversationTranscriptPage,
  fetchWorkspacePullRequestDetail,
  fetchWorkspacePullRequestPendingReview,
  fetchWorkspacePullRequests,
  mergeWorkspacePullRequest,
  parseUnifiedDiffPatch,
  fetchWorkspacePullRequestLabelCatalog,
  fetchWorkspacePullRequestReviewerCandidates,
  postWorkspacePullRequestComment,
  readLinkedReviewThreadId,
  readPendingReviewState,
  resolveWorkspacePullRequestThread,
  setWorkspacePullRequestAutoMerge,
  setWorkspacePullRequestCommentReaction,
  submitWorkspacePullRequestReview,
  updateWorkspacePullRequestComment,
  updateWorkspacePullRequestDescription,
  updateWorkspacePullRequestLabels,
  updateWorkspacePullRequestPendingComment,
  updateWorkspacePullRequestReviewers,
  updateWorkspacePullRequestState,
  writeLinkedReviewThreadId,
  writePendingReviewState,
  type PullRequestCommentSubjectType,
  type PullRequestDiffSide,
  type PullRequestMutationResult,
  type PullRequestTargetIdentity,
  type WorkspaceLabelCatalogPage,
  type WorkspacePullRequestCheck,
  type WorkspacePullRequestComment,
  type WorkspacePullRequestDetail,
  type WorkspacePullRequestItem,
  type WorkspacePullRequestReviewer,
  type WorkspaceReviewerSearchPage,
} from "../protocol/workspace-prs";
import { isImeComposingEvent, useEscapeKey } from "../hooks/useFocusTrap";
import { getWebSocket } from "../hooks/useWebSocket";
import { sendChatMessage } from "../chat/send-chat-message";
import { hydrateMessages, type BackendTranscriptMessage } from "../chat/transcript-hydration";
import { sendClientCommand } from "../protocol/ws-outbox";
import { threadMetadataRequest } from "../protocol/thread-metadata";
import { useAppStore } from "../stores";
import type { ChatMessage } from "../stores/types";
import { showConfirm } from "./DialogService";
import { pushToast } from "./ToastContainer";
import {
  PullRequestMergeModal,
  PullRequestSidePanel,
  PullRequestSubmitReviewModal,
} from "./PullRequestWorkflowWidgets";
import "./CodeReviewPage.css";

const REACTION_EMOJIS = ["👍", "🚀", "❤️", "👀"] as const;
const EMPTY_MESSAGES: ChatMessage[] = [];
const MAX_RECENT_REVIEWS = 20;
const RECENT_STORAGE_PREFIX = "minicode.codeReview.recents:";
const COLLAPSED_STORAGE_PREFIX = "minicode.codeReview.collapsed:";
// Codex 26.1218 314117.c831399fc0.js nY: test directories and test/spec filenames.
const CODE_REVIEW_TEST_FILE_RE = /(^|\/)(__tests__|tests?)\/|(^|\/)test_[^/]+$|[._](test|spec)\.[^/]+$/i;
export const isCodeReviewTestFilePath = (filePath: string): boolean => CODE_REVIEW_TEST_FILE_RE.test(filePath);
// Codex 26.1218 rF1Z code-review-collapse-test-files-by-default: when the
// preference is off, test diffs open expanded; non-test diffs keep MiniCode's
// existing per-file collapsed default.
function initialExpandedDiffFiles(
  files: readonly { path: string; patch?: string | null }[] | undefined,
  collapseTestFiles: boolean,
): Record<string, boolean> {
  if (collapseTestFiles || !files) return {};
  const next: Record<string, boolean> = {};
  for (const file of files) {
    if (isCodeReviewTestFilePath(file.path) && parseUnifiedDiffPatch(file.patch).length > 0) next[file.path] = true;
  }
  return next;
}

type InboxTab = "created" | "reviewing";
type InboxSectionId =
  | "changes_requested"
  | "approved"
  | "waiting_for_review"
  | "drafts"
  | "merged"
  | "reviewed";

interface RecentReviewItem {
  provider: CodeReviewProvider;
  host?: string;
  owner?: string;
  repo?: string;
  number: number;
  title: string;
  url: string;
  state: string;
  isDraft?: boolean;
  reviewDecision?: string;
  updatedAt?: string;
  authorLogin?: string;
  authorName?: string;
}

interface InboxSection {
  id: InboxSectionId;
  labelKey: string;
  items: WorkspacePullRequestItem[];
  initialLimit: number;
}

const SECTION_INITIAL_LIMITS: Record<InboxSectionId, number> = {
  changes_requested: 8,
  approved: 8,
  waiting_for_review: 8,
  merged: 8,
  drafts: 3,
  reviewed: 3,
};

function createReviewConversationId(): string {
  const randomPart = typeof globalThis.crypto?.randomUUID === "function"
    ? globalThis.crypto.randomUUID().replace(/-/g, "").slice(0, 12)
    : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  return `conv_${randomPart}`;
}

function readRecentReviews(scopeKey: string): RecentReviewItem[] {
  try {
    const raw = localStorage.getItem(`${RECENT_STORAGE_PREFIX}${scopeKey || "default"}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((entry): entry is RecentReviewItem =>
      Boolean(entry && typeof entry.number === "number" && typeof entry.title === "string" && (entry.provider === "github" || entry.provider === "gitlab")),
    ).slice(0, MAX_RECENT_REVIEWS);
  } catch {
    return [];
  }
}

function writeRecentReviews(scopeKey: string, items: RecentReviewItem[]): void {
  try {
    localStorage.setItem(
      `${RECENT_STORAGE_PREFIX}${scopeKey || "default"}`,
      JSON.stringify(items.slice(0, MAX_RECENT_REVIEWS)),
    );
  } catch {
    // Ignore storage quota errors.
  }
}

function readCollapsedSections(provider: CodeReviewProvider): Record<string, boolean> {
  try {
    const raw = localStorage.getItem(`${COLLAPSED_STORAGE_PREFIX}${provider}`);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed as Record<string, boolean> : {};
  } catch {
    return {};
  }
}

function writeCollapsedSections(provider: CodeReviewProvider, state: Record<string, boolean>): void {
  try {
    localStorage.setItem(`${COLLAPSED_STORAGE_PREFIX}${provider}`, JSON.stringify(state));
  } catch {
    // Ignore storage quota errors.
  }
}

function getItemVisualState(item: Pick<WorkspacePullRequestItem, "state" | "isDraft" | "reviewDecision">): string {
  const upper = (item.state || "").toUpperCase();
  if (upper === "MERGED") return "merged";
  if (upper === "CLOSED") return "closed";
  if (item.isDraft) return "draft";
  const decision = (item.reviewDecision || "").toUpperCase();
  if (decision === "CHANGES_REQUESTED") return "changes_requested";
  if (decision === "APPROVED") return "approved";
  return "open";
}

function formatRelativeUpdated(updatedAt: string | undefined, locale: string, noTime: string): string {
  if (!updatedAt) return noTime;
  const ts = Date.parse(updatedAt);
  if (!Number.isFinite(ts)) return noTime;
  const diffMin = Math.max(0, Math.floor((Date.now() - ts) / 60_000));
  if (diffMin < 60) {
    try {
      return new Intl.NumberFormat(locale, { style: "unit", unit: "minute", unitDisplay: "narrow" }).format(diffMin);
    } catch {
      return `${diffMin}m`;
    }
  }
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) {
    try {
      return new Intl.NumberFormat(locale, { style: "unit", unit: "hour", unitDisplay: "narrow" }).format(diffHr);
    } catch {
      return `${diffHr}h`;
    }
  }
  const diffDays = Math.floor(diffHr / 24);
  if (diffDays < 30) {
    try {
      return new Intl.NumberFormat(locale, { style: "unit", unit: "day", unitDisplay: "narrow" }).format(diffDays);
    } catch {
      return `${diffDays}d`;
    }
  }
  try {
    return new Intl.DateTimeFormat(locale, { month: "short", day: "numeric" }).format(new Date(ts));
  } catch {
    return updatedAt.slice(0, 10);
  }
}

function getRepoLabel(item: Pick<WorkspacePullRequestItem, "owner" | "repo" | "url">): { short: string; full: string } {
  if (item.owner && item.repo) {
    return { short: item.repo, full: `${item.owner}/${item.repo}` };
  }
  const parsed = item.url ? parsePullRequestUrl(item.url) : null;
  if (parsed) {
    return { short: parsed.repo, full: `${parsed.owner}/${parsed.repo}` };
  }
  return { short: "", full: "" };
}

function getInitials(value: string): string {
  const cleaned = value.trim().replace(/^@/, "");
  if (!cleaned) return "?";
  const parts = cleaned.split(/[\s._-]+/).filter(Boolean);
  if (parts.length >= 2) return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  return cleaned.slice(0, 2).toUpperCase();
}

function groupCreatedSections(items: WorkspacePullRequestItem[]): InboxSection[] {
  const changesRequested: WorkspacePullRequestItem[] = [];
  const approved: WorkspacePullRequestItem[] = [];
  const awaitingReview: WorkspacePullRequestItem[] = [];
  const drafts: WorkspacePullRequestItem[] = [];
  const merged: WorkspacePullRequestItem[] = [];

  for (const item of items) {
    const state = (item.state || "").toUpperCase();
    if (state === "MERGED") {
      merged.push(item);
      continue;
    }
    if (state === "CLOSED") continue;
    if (item.isDraft) {
      drafts.push(item);
      continue;
    }
    const decision = (item.reviewDecision || "").toUpperCase();
    if (decision === "CHANGES_REQUESTED") changesRequested.push(item);
    else if (decision === "APPROVED") approved.push(item);
    else awaitingReview.push(item);
  }

  const ordered: InboxSection[] = [
    { id: "changes_requested", labelKey: "codeReview.inbox.changesRequested", items: changesRequested, initialLimit: SECTION_INITIAL_LIMITS.changes_requested },
    { id: "approved", labelKey: "codeReview.inbox.approved", items: approved, initialLimit: SECTION_INITIAL_LIMITS.approved },
    { id: "waiting_for_review", labelKey: "codeReview.inbox.awaitingReview", items: awaitingReview, initialLimit: SECTION_INITIAL_LIMITS.waiting_for_review },
    { id: "drafts", labelKey: "codeReview.inbox.drafts", items: drafts, initialLimit: SECTION_INITIAL_LIMITS.drafts },
    { id: "merged", labelKey: "codeReview.sidebar.recentlyMerged", items: merged, initialLimit: SECTION_INITIAL_LIMITS.merged },
  ];
  return ordered.filter((section) => section.items.length > 0);
}

function getItemReviewers(item: WorkspacePullRequestItem): WorkspacePullRequestReviewer[] {
  if (Array.isArray(item.reviewers) && item.reviewers.length > 0) return item.reviewers;
  if (Array.isArray(item.requestedReviewers) && item.requestedReviewers.length > 0) return item.requestedReviewers;
  return [];
}

function reviewerMatchesLogin(item: WorkspacePullRequestItem, viewerLoginLower: string): boolean {
  const candidates = [
    ...(Array.isArray(item.requestedReviewers) ? item.requestedReviewers : []),
    ...(Array.isArray(item.reviewers) ? item.reviewers : []),
  ];
  return candidates.some((rv) => rv.login?.trim().toLowerCase() === viewerLoginLower);
}

function getViewerReviewState(item: WorkspacePullRequestItem, viewerLoginLower: string): string | null {
  if (Array.isArray(item.reviewers)) {
    const match = item.reviewers.find((rv) => rv.login?.trim().toLowerCase() === viewerLoginLower);
    if (match?.state) return match.state.toLowerCase();
  }
  if (Array.isArray(item.requestedReviewers) && item.requestedReviewers.some((rv) => rv.login?.trim().toLowerCase() === viewerLoginLower)) {
    return "waiting";
  }
  return null;
}

function formatCiRollupLabel(item: WorkspacePullRequestItem, isEn: boolean): string {
  const status = item.ciStatus ?? item.statusRollup?.state;
  const rollup = item.statusRollup;
  const baseLabel = status === "success"
    ? (isEn ? "Checks passing" : "检查通过")
    : status === "failure"
      ? (isEn ? "Checks failing" : "检查失败")
      : status === "pending"
        ? (isEn ? "Checks pending" : "检查进行中")
        : status === "neutral"
          ? (isEn ? "Checks neutral/skipped" : "检查已跳过")
          : (isEn ? "Checks unknown" : "检查状态未知");
  if (!rollup || rollup.total <= 0) return baseLabel;
  const parts: string[] = [];
  if (rollup.success > 0) parts.push(isEn ? `${rollup.success} passed` : `${rollup.success} 通过`);
  if (rollup.failure > 0) parts.push(isEn ? `${rollup.failure} failed` : `${rollup.failure} 失败`);
  if (rollup.pending > 0) parts.push(isEn ? `${rollup.pending} pending` : `${rollup.pending} 进行中`);
  if (rollup.neutral > 0) parts.push(isEn ? `${rollup.neutral} neutral` : `${rollup.neutral} 跳过`);
  return parts.length > 0 ? `${baseLabel} (${parts.join(", ")})` : baseLabel;
}

function formatReviewerStatusLabel(state: string | undefined, isEn: boolean): string {
  switch ((state || "").toLowerCase()) {
    case "approved":
      return isEn ? "Approved" : "已批准";
    case "changes_requested":
      return isEn ? "Changes requested" : "请求修改";
    case "commented":
      return isEn ? "Commented" : "已评论";
    case "dismissed":
      return isEn ? "Dismissed" : "已忽略";
    default:
      return isEn ? "Awaiting review" : "等待审查";
  }
}

function groupReviewingSections(items: WorkspacePullRequestItem[], viewerLoginLower: string | null = null): InboxSection[] {
  const awaiting: WorkspacePullRequestItem[] = [];
  const reviewed: WorkspacePullRequestItem[] = [];
  const merged: WorkspacePullRequestItem[] = [];

  for (const item of items) {
    const state = (item.state || "").toUpperCase();
    if (state === "CLOSED") continue;
    if (state === "MERGED") {
      merged.push(item);
      continue;
    }
    if (item.isDraft) continue;
    const viewerState = viewerLoginLower ? getViewerReviewState(item, viewerLoginLower) : null;
    if (viewerState === "approved" || viewerState === "changes_requested" || viewerState === "commented") {
      reviewed.push(item);
    } else if (viewerState === "waiting") {
      awaiting.push(item);
    } else {
      const decision = (item.reviewDecision || "").toUpperCase();
      if (decision === "APPROVED" || decision === "CHANGES_REQUESTED") {
        reviewed.push(item);
      } else {
        awaiting.push(item);
      }
    }
  }

  const ordered: InboxSection[] = [
    { id: "waiting_for_review", labelKey: "codeReview.sidebar.needsMyReview", items: awaiting, initialLimit: SECTION_INITIAL_LIMITS.waiting_for_review },
    { id: "reviewed", labelKey: "codeReview.inbox.reviewed", items: reviewed, initialLimit: SECTION_INITIAL_LIMITS.reviewed },
    { id: "merged", labelKey: "codeReview.sidebar.recentlyMerged", items: merged, initialLimit: SECTION_INITIAL_LIMITS.merged },
  ];
  return ordered.filter((section) => section.items.length > 0);
}

function toggleTaskCheckbox(body: string, checkboxIndex: number): string {
  let seen = 0;
  return body.replace(/^(\s*[-*]\s+\[)([ xX])(\])/gm, (full, pre: string, state: string, post: string) => {
    const idx = seen++;
    if (idx !== checkboxIndex) return full;
    return `${pre}${state === " " ? "x" : " "}${post}`;
  });
}

function renderTaskChecklist(body: string, onToggle: (index: number) => void, disabled = false) {
  const lines = body.split("\n");
  let checkboxIndex = 0;
  return (
    <div style={{ display: "grid", gap: 4 }}>
      {lines.map((line, i) => {
        const match = line.match(/^(\s*[-*]\s+)\[([ xX])\]\s*(.*)$/);
        if (match) {
          const currentIdx = checkboxIndex++;
          const checked = match[2].toLowerCase() === "x";
          return (
            <label key={i} style={{ display: "inline-flex", alignItems: "center", gap: 6, cursor: disabled ? "not-allowed" : "pointer" }}>
              <input type="checkbox" checked={checked} disabled={disabled} onChange={() => onToggle(currentIdx)} />
              <span style={{ textDecoration: checked ? "line-through" : undefined }}>{match[3]}</span>
            </label>
          );
        }
        return <span key={i}>{line}</span>;
      })}
    </div>
  );
}

function formatCommentAnchorLabel(comment: WorkspacePullRequestComment, isEn: boolean): string {
  if (!comment.path) return "";
  if (typeof comment.line === "number" && comment.line >= 1) {
    const lineRange = typeof comment.startLine === "number" && comment.startLine < comment.line
      ? `${comment.startLine}-${comment.line}`
      : `${comment.line}`;
    const sideLabel = comment.side ? ` (${comment.side})` : "";
    return `${comment.path}:${lineRange}${sideLabel}`;
  }
  return `${comment.path} (${isEn ? "file" : "文件级"})`;
}

function mergeCommentsWithPending(
  remoteComments: WorkspacePullRequestComment[],
  remotePendingComments: WorkspacePullRequestComment[],
  localPendingComments: WorkspacePullRequestComment[],
): WorkspacePullRequestComment[] {
  const seenRemote = new Set<string>();
  const merged: WorkspacePullRequestComment[] = [];

  for (const item of remoteComments) {
    merged.push(item);
    seenRemote.add(item.id);
    if (item.databaseId) seenRemote.add(item.databaseId);
    if (item.nodeId) seenRemote.add(item.nodeId);
  }

  for (const item of remotePendingComments) {
    const keys = [item.id, item.databaseId, item.nodeId].filter((v): v is string => Boolean(v));
    if (keys.some((k) => seenRemote.has(k))) continue;
    merged.push({ ...item, pending: true, remotePending: true });
    for (const k of keys) seenRemote.add(k);
  }

  for (const item of localPendingComments) {
    const keys = [item.id, item.databaseId, item.nodeId].filter((v): v is string => Boolean(v));
    if (keys.some((k) => seenRemote.has(k))) continue;
    merged.push({ ...item, pending: true });
    for (const k of keys) seenRemote.add(k);
  }

  return merged;
}

function buildPullRequestResourceIdentity(
  target: PullRequestTargetIdentity,
  number: number,
  workingDirectory: string,
): string {
  const host = (target.host || (target.provider === "gitlab" ? "gitlab.com" : "github.com")).toLowerCase();
  if (target.owner && target.repo) {
    return `${target.provider}:${host}:${target.owner.toLowerCase()}/${target.repo.toLowerCase()}#${number}`;
  }
  return `${target.provider}:${host}:${workingDirectory}#${number}`;
}

function StatusIcon({ state }: { state: string }) {
  if (state === "merged") return <GitMerge size={15} aria-hidden="true" />;
  if (state === "approved") return <Check size={15} aria-hidden="true" />;
  if (state === "changes_requested") return <AlertTriangle size={15} aria-hidden="true" />;
  return <GitPullRequest size={15} aria-hidden="true" />;
}

export function CodeReviewPage({
  route,
  onClose,
}: {
  route: CodeReviewRouteState;
  onClose?: () => void;
}) {
  const { t: tr, locale, formatMessage } = useI18n();
  const isEn = locale === "en-US";
  const workingDirectory = useAppStore((s) => s.workingDirectory);
  const conversations = useAppStore((s) => s.conversations);
  const codeReviewProviderPref = useAppStore((s) => s.workbenchPreferences.codeReviewProvider);
  const codeReviewInstancePref = useAppStore((s) => s.workbenchPreferences.codeReviewInstance);
  const setWorkbenchPreferences = useAppStore((s) => s.setWorkbenchPreferences);
  const preferredGithubHost = codeReviewProviderPref === "github"
    ? normalizeCodeReviewInstance(codeReviewInstancePref) || "github.com"
    : "github.com";
  const initialProvider: CodeReviewProvider = route.prRef?.provider
    ?? (codeReviewProviderPref === "gitlab" ? "gitlab" : "github");
  const initialGitlabHost = route.prRef?.provider === "gitlab"
    ? route.prRef.host
    : codeReviewProviderPref === "gitlab"
      ? normalizeCodeReviewInstance(codeReviewInstancePref) || "gitlab.com"
      : "gitlab.com";

  const [provider, setProvider] = useState<CodeReviewProvider>(initialProvider);
  const [gitlabHost, setGitlabHost] = useState(initialGitlabHost);
  const [navigationPrRef, setNavigationPrRef] = useState<PullRequestRouteRef | null>(route.prRef);
  const [activePrRef, setActivePrRef] = useState<PullRequestRouteRef | null>(route.prRef);

  // Inbox state matching Codex 49173 VQ88 Q()
  const [inboxTab, setInboxTab] = useState<InboxTab>("created");
  const [searchQuery, setSearchQuery] = useState("");
  const [inboxScrolled, setInboxScrolled] = useState(false);
  const [recentDropdownOpen, setRecentDropdownOpen] = useState(false);
  const [highlightedRecentIdx, setHighlightedRecentIdx] = useState(-1);
  const [recentReviews, setRecentReviews] = useState<RecentReviewItem[]>(() => readRecentReviews(workingDirectory));
  const [collapsedSections, setCollapsedSections] = useState<Record<string, boolean>>(() => readCollapsedSections(initialProvider));
  const [sectionLimits, setSectionLimits] = useState<Record<string, number>>({});

  const [items, setItems] = useState<WorkspacePullRequestItem[]>([]);
  const [viewerLogin, setViewerLogin] = useState<string | null>(null);
  const [listLoading, setListLoading] = useState(false);
  const [listError, setListError] = useState("");
  const [emptyReason, setEmptyReason] = useState("");

  // Selected PR detail view (null = Inbox, number = Detail)
  const [selectedNumber, setSelectedNumber] = useState<number | null>(
    route.initialNumber ?? route.prRef?.number ?? null,
  );
  const [loadedDetail, setDetail] = useState<WorkspacePullRequestDetail | null>(null);
  const [loadedIdentity, setLoadedIdentity] = useState<string>();
  const [observedHeadSha, setObservedHeadSha] = useState<string | undefined>(undefined);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState("");

  const [rightMode, setRightMode] = useState<"panel" | "chat">("panel");
  const [mergeOpen, setMergeOpen] = useState(false);
  const [reviewOpen, setReviewOpen] = useState(false);
  const [busyAction, setBusyAction] = useState("");

  const [editingDescription, setEditingDescription] = useState(false);
  const [descriptionDraft, setDescriptionDraft] = useState("");

  const [viewedFiles, setViewedFiles] = useState<string[]>([]);
  const [expandedDiffFiles, setExpandedDiffFiles] = useState<Record<string, boolean>>({});
  const [comments, setComments] = useState<WorkspacePullRequestComment[]>([]);
  const [commentErrors, setCommentErrors] = useState<Record<string, string>>({});
  const [reactionBusy, setReactionBusy] = useState<Record<string, string>>({});
  const [reactionErrors, setReactionErrors] = useState<Record<string, string>>({});
  const [reactionRetryTargets, setReactionRetryTargets] = useState<Record<string, string>>({});
  const [focusedCommentIdx, setFocusedCommentIdx] = useState(0);

  // New comment composer state (FE-021: file + line + side + subjectType)
  const [newCommentBody, setNewCommentBody] = useState("");
  const [newCommentFile, setNewCommentFile] = useState<string>("");
  const [newCommentLine, setNewCommentLine] = useState<string>("");
  const [newCommentSide, setNewCommentSide] = useState<PullRequestDiffSide>("RIGHT");
  const [newCommentSubjectType, setNewCommentSubjectType] = useState<PullRequestCommentSubjectType>("line");
  const [newCommentAsPending, setNewCommentAsPending] = useState(true);
  const [newCommentError, setNewCommentError] = useState("");

  // Comment edit / reply state (FE-018)
  const [editingCommentId, setEditingCommentId] = useState<string | null>(null);
  const [editingCommentBody, setEditingCommentBody] = useState("");
  const [replyingToId, setReplyingToId] = useState<string | null>(null);
  const [replyBody, setReplyBody] = useState("");

  // Pending review identity & summary persistence (FE-022)
  const [pendingReviewId, setPendingReviewId] = useState<string | null>(null);
  const [pendingReviewNodeId, setPendingReviewNodeId] = useState<string | null>(null);
  const [reviewSummary, setReviewSummary] = useState("");

  // Linked review chat state (FE-023)
  const [chatInput, setChatInput] = useState("");
  const [chatSubmitting, setChatSubmitting] = useState(false);
  const [chatError, setChatError] = useState("");
  const [lastFailedPrompt, setLastFailedPrompt] = useState<string | null>(null);
  const [linkedThreadId, setLinkedThreadId] = useState<string | null>(null);
  const [loadingLinkedTranscript, setLoadingLinkedTranscript] = useState(false);

  const listAbortRef = useRef<AbortController | null>(null);
  const listSeqRef = useRef(0);
  const detailAbortRef = useRef<AbortController | null>(null);
  const detailSeqRef = useRef(0);
  const activePrKeyRef = useRef<string>("");
  const lastRouteSigRef = useRef<string>("");
  const commentTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const inboxScrollRef = useRef<HTMLDivElement | null>(null);
  const pageRef = useRef<HTMLElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const visibleRef = useRef(route.open);
  useLayoutEffect(() => {
    visibleRef.current = route.open;
    return () => { visibleRef.current = false; };
  }, [route.open]);

  // Reload per-workspace recents and per-provider collapsed sections
  useEffect(() => {
    setRecentReviews(readRecentReviews(workingDirectory));
  }, [workingDirectory]);

  useEffect(() => {
    setCollapsedSections(readCollapsedSections(provider));
  }, [provider]);

  const recordRecentReview = useCallback((entry: RecentReviewItem) => {
    setRecentReviews((prev) => {
      const deduped = prev.filter((item) => !(item.provider === entry.provider && item.number === entry.number && item.url === entry.url));
      const next = [entry, ...deduped].slice(0, MAX_RECENT_REVIEWS);
      writeRecentReviews(workingDirectory, next);
      return next;
    });
  }, [workingDirectory]);

  // Follow Settings › Code Review provider/instance changes after mount.
  const lastProviderPrefRef = useRef({ provider: codeReviewProviderPref, instance: codeReviewInstancePref });
  useEffect(() => {
    const previous = lastProviderPrefRef.current;
    if (previous.provider === codeReviewProviderPref && previous.instance === codeReviewInstancePref) return;
    lastProviderPrefRef.current = { provider: codeReviewProviderPref, instance: codeReviewInstancePref };
    const nextProvider: CodeReviewProvider = codeReviewProviderPref === "gitlab" ? "gitlab" : "github";
    setProvider(nextProvider);
    setGitlabHost(nextProvider === "gitlab"
      ? normalizeCodeReviewInstance(codeReviewInstancePref) || "gitlab.com"
      : "gitlab.com");
    if (navigationPrRef && navigationPrRef.provider !== nextProvider) setNavigationPrRef(null);
    if (activePrRef && activePrRef.provider !== nextProvider) setActivePrRef(null);
  }, [codeReviewProviderPref, codeReviewInstancePref, navigationPrRef, activePrRef]);

  // Sync incoming route updates
  useEffect(() => {
    const sig = `${route.open}:${route.prRef?.provider ?? ""}:${route.prRef?.host ?? ""}:${route.prRef?.owner ?? ""}:${route.prRef?.repo ?? ""}:${route.prRef?.number ?? ""}:${route.initialNumber ?? ""}`;
    if (sig === lastRouteSigRef.current) return;
    lastRouteSigRef.current = sig;
    if (!route.open) return;
    if (route.prRef) {
      setProvider(route.prRef.provider);
      if (route.prRef.provider === "gitlab") setGitlabHost(route.prRef.host);
      setNavigationPrRef(route.prRef);
      setActivePrRef(route.prRef);
      setSelectedNumber(route.prRef.number);
    } else if (route.initialNumber != null) {
      setSelectedNumber(route.initialNumber);
    }
  }, [route]);

  const handleClose = useCallback(() => {
    if (onClose) onClose();
    else closeCodeReview();
  }, [onClose]);

  const handleBackToInbox = useCallback(() => {
    setSelectedNumber(null);
    setMergeOpen(false);
    setReviewOpen(false);
    setEditingDescription(false);
    setDetailError("");
  }, []);

  // Focus page on open and restore opener focus on close
  useEffect(() => {
    if (!route.open) return;
    const page = pageRef.current;
    const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    previousFocusRef.current = active && (!page || !page.contains(active)) ? active : null;
    if (page && (!active || !page.contains(active))) {
      page.focus({ preventScroll: true });
    }
    return () => {
      const trigger = previousFocusRef.current;
      previousFocusRef.current = null;
      const currentActive = document.activeElement;
      const shouldRestore = !page || page.contains(currentActive) || currentActive === document.body || currentActive === document.documentElement;
      if (
        shouldRestore
        && trigger
        && trigger !== document.body
        && trigger !== document.documentElement
        && document.body.contains(trigger)
        && !trigger.closest('[hidden], [inert], [aria-hidden="true"]')
      ) {
        trigger.focus({ preventScroll: true });
      }
    };
  }, [route.open]);

  // Escape handler matching Codex 49173 VQ88 tf():
  // - Detail view -> back to Inbox
  // - Inbox view -> close Code Review route (restoring focus)
  // IME composition guards handled by useEscapeKey.
  const handlePageEscape = useCallback(() => {
    if (selectedNumber != null) {
      handleBackToInbox();
      return;
    }
    handleClose();
  }, [selectedNumber, handleBackToInbox, handleClose]);

  useEscapeKey(handlePageEscape, route.open && !mergeOpen && !reviewOpen, pageRef);

  // `/` shortcut focuses inbox search input (matching KZSe accelerator: "/")
  useEffect(() => {
    if (!route.open || selectedNumber != null) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.key !== "/" || event.metaKey || event.ctrlKey || event.altKey) return;
      if (isImeComposingEvent(event)) return;
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) return;
      event.preventDefault();
      searchInputRef.current?.focus();
      setRecentDropdownOpen(true);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [route.open, selectedNumber]);

  const matchingNavigationRef = navigationPrRef && navigationPrRef.provider === provider ? navigationPrRef : null;
  const matchingPrRef = activePrRef && activePrRef.provider === provider ? activePrRef : matchingNavigationRef;

  const listTarget = useMemo<PullRequestTargetIdentity | undefined>(() => {
    if (provider === "gitlab") {
      return {
        provider: "gitlab",
        host: matchingNavigationRef?.host || gitlabHost,
        ...(matchingNavigationRef?.owner && matchingNavigationRef?.repo
          ? { owner: matchingNavigationRef.owner, repo: matchingNavigationRef.repo }
          : {}),
      };
    }
    if (matchingNavigationRef?.owner && matchingNavigationRef?.repo) {
      return {
        provider: "github",
        host: matchingNavigationRef.host,
        owner: matchingNavigationRef.owner,
        repo: matchingNavigationRef.repo,
        url: matchingNavigationRef.url,
      };
    }
    return { provider: "github", host: preferredGithubHost };
  }, [provider, gitlabHost, matchingNavigationRef, preferredGithubHost]);

  const requestDetailTarget = useMemo<PullRequestTargetIdentity | undefined>(() => {
    if (provider === "gitlab") {
      return {
        provider: "gitlab",
        host: matchingNavigationRef?.host || gitlabHost,
        ...(matchingNavigationRef?.owner && matchingNavigationRef?.repo
          ? { owner: matchingNavigationRef.owner, repo: matchingNavigationRef.repo }
          : {}),
        ...(matchingNavigationRef?.url ? { url: matchingNavigationRef.url } : {}),
      };
    }
    if (matchingNavigationRef && (selectedNumber == null || matchingNavigationRef.number === selectedNumber)) {
      return {
        provider: "github",
        host: matchingNavigationRef.host,
        owner: matchingNavigationRef.owner,
        repo: matchingNavigationRef.repo,
        url: matchingNavigationRef.url,
      };
    }
    return { provider: "github", host: preferredGithubHost };
  }, [provider, gitlabHost, matchingNavigationRef, selectedNumber, preferredGithubHost]);

  const detailIdentitySig = JSON.stringify([
    provider,
    requestDetailTarget?.host,
    requestDetailTarget?.owner,
    requestDetailTarget?.repo,
    workingDirectory,
    selectedNumber,
  ]);
  const detail = loadedIdentity === detailIdentitySig ? loadedDetail : null;

  const lockedDetailTarget = useMemo<PullRequestTargetIdentity | undefined>(() => {
    if (!detail || detail.verifiedRemote === false) return undefined;
    const detailProvider: CodeReviewProvider = detail.provider === "gitlab" ? "gitlab" : "github";
    if (detailProvider !== provider) return undefined;
    const parsedFromDetailUrl = detail.url ? parsePullRequestUrl(detail.url) : null;
    const refForDetail = parsedFromDetailUrl && parsedFromDetailUrl.provider === detailProvider
      ? parsedFromDetailUrl
      : matchingPrRef && matchingPrRef.number === detail.number
        ? matchingPrRef
        : null;
    const host = detail.host || refForDetail?.host || (detailProvider === "gitlab" ? gitlabHost : preferredGithubHost);
    const owner = detail.owner || refForDetail?.owner;
    const repo = detail.repo || refForDetail?.repo;
    if (detailProvider === "gitlab" || (owner && repo) || host) {
      return {
        provider: detailProvider,
        ...(host ? { host } : {}),
        ...(owner ? { owner } : {}),
        ...(repo ? { repo } : {}),
        ...(detail.url ? { url: detail.url } : {}),
      };
    }
    return undefined;
  }, [detail, provider, matchingPrRef, gitlabHost, preferredGithubHost]);

  const effectiveTargetForKey = useMemo<PullRequestTargetIdentity>(() => {
    if (lockedDetailTarget) return lockedDetailTarget;
    if (requestDetailTarget) return requestDetailTarget;
    return { provider };
  }, [lockedDetailTarget, requestDetailTarget, provider]);

  const prKey = useMemo(() => {
    if (!detail) return "";
    return buildPullRequestIdentityKey(effectiveTargetForKey, detail.number, workingDirectory);
  }, [detail, effectiveTargetForKey, workingDirectory]);

  useEffect(() => {
    activePrKeyRef.current = prKey;
  }, [prKey]);

  const targetSummary = useMemo(() => {
    if (!detail) return "";
    const prefix = effectiveTargetForKey.provider === "gitlab" ? "!" : "#";
    const host = effectiveTargetForKey.host || (effectiveTargetForKey.provider === "gitlab" ? gitlabHost : "github.com");
    if (effectiveTargetForKey.owner && effectiveTargetForKey.repo) {
      return `${host}/${effectiveTargetForKey.owner}/${effectiveTargetForKey.repo} ${prefix}${detail.number}`;
    }
    return `${host} ${prefix}${detail.number}`;
  }, [detail, effectiveTargetForKey, gitlabHost]);

  const persistPendingReview = useCallback(
    (
      targetKey: string,
      nextComments: WorkspacePullRequestComment[],
      options?: {
        summary?: string;
        pendingReviewId?: string | null;
        nodeId?: string | null;
        headRefOid?: string;
        number?: number;
        target?: PullRequestTargetIdentity;
      },
    ) => {
      if (!targetKey) return;
      const pendingList = nextComments.filter((c) => c.pending);
      const effectiveSummary = options?.summary ?? reviewSummary;
      const effectivePendingId = options?.pendingReviewId !== undefined ? options.pendingReviewId : pendingReviewId;
      const effectiveNodeId = options?.nodeId !== undefined ? options.nodeId : pendingReviewNodeId;
      const targetInfo = options?.target ?? effectiveTargetForKey;
      writePendingReviewState(targetKey, {
        prKey: targetKey,
        provider: targetInfo.provider,
        host: targetInfo.host,
        owner: targetInfo.owner,
        repo: targetInfo.repo,
        number: options?.number ?? detail?.number ?? 0,
        headRefOid: options?.headRefOid ?? observedHeadSha ?? detail?.headRefOid,
        pendingReviewId: effectivePendingId,
        nodeId: effectiveNodeId,
        summary: effectiveSummary,
        comments: pendingList,
        updatedAt: Date.now(),
      });
    },
    [reviewSummary, pendingReviewId, pendingReviewNodeId, effectiveTargetForKey, detail?.number, detail?.headRefOid, observedHeadSha],
  );

  // Fetch all items (open, drafts, merged) for VQ88 inbox grouping without auto-entering detail!
  const loadList = useCallback(async () => {
    if (!visibleRef.current) return;
    listAbortRef.current?.abort();
    const requestSeq = ++listSeqRef.current;
    const hasExplicitTarget = Boolean(listTarget?.owner && listTarget?.repo);
    if (!workingDirectory && !hasExplicitTarget) {
      setListLoading(false);
      setItems([]);
      setViewerLogin(null);
      setListError("");
      setEmptyReason(tr("请先选择或打开一个工作区目录"));
      return;
    }
    const controller = new AbortController();
    listAbortRef.current = controller;
    setListLoading(true);
    setListError("");
    setEmptyReason("");
    try {
      const res = await fetchWorkspacePullRequests(workingDirectory, "all", 50, controller.signal, listTarget);
      if (controller.signal.aborted || requestSeq !== listSeqRef.current) return;
      setItems(res.items);
      setViewerLogin(res.viewerLogin?.trim() || null);
      if (res.items.length === 0) {
        setEmptyReason(res.message || "");
      }
    } catch (error) {
      if (controller.signal.aborted || requestSeq !== listSeqRef.current) return;
      setItems([]);
      setViewerLogin(null);
      setListError(error instanceof Error ? error.message : String(error));
    } finally {
      if (requestSeq === listSeqRef.current) {
        setListLoading(false);
      }
    }
  }, [workingDirectory, listTarget, tr]);

  useEffect(() => {
    if (!route.open) return;
    void loadList();
    return () => { listAbortRef.current?.abort(); };
  }, [route.open, loadList]);

  const loadDetail = useCallback(
    async (options?: { preserveObservedHead?: boolean; resetCurrent?: boolean }) => {
      if (!visibleRef.current) return;
      detailAbortRef.current?.abort();
      const requestSeq = ++detailSeqRef.current;
      const hasExplicitTarget = Boolean(requestDetailTarget?.owner && requestDetailTarget?.repo);
      if (selectedNumber == null || (!workingDirectory && !hasExplicitTarget)) {
        setDetail(null);
        setDetailError("");
        setDetailLoading(false);
        return;
      }
      const controller = new AbortController();
      detailAbortRef.current = controller;
      if (options?.resetCurrent) {
        setDetail(null);
        setComments([]);
        setCommentErrors({});
        setPendingReviewId(null);
        setPendingReviewNodeId(null);
        setReviewSummary("");
        setEditingDescription(false);
        setEditingCommentId(null);
        setReplyingToId(null);
        setExpandedDiffFiles({});
        setNewCommentFile("");
        setNewCommentLine("");
        setNewCommentError("");
      }
      setDetailLoading(true);
      setDetailError("");
      const capturedProvider = provider;
      const capturedNumber = selectedNumber;
      const capturedTarget = requestDetailTarget;

      try {
        const res = await fetchWorkspacePullRequestDetail(
          workingDirectory,
          capturedNumber,
          controller.signal,
          capturedTarget,
        );
        if (controller.signal.aborted || requestSeq !== detailSeqRef.current) return;
        const resolvedProvider: CodeReviewProvider = res.provider === "gitlab" ? "gitlab" : "github";
        if (resolvedProvider !== capturedProvider) {
          setDetail(null);
          setDetailError(
            isEn
              ? `Target provider mismatch: expected ${capturedProvider}, received ${resolvedProvider}.`
              : `目标平台不匹配：期望 ${capturedProvider}，实际返回 ${resolvedProvider}。`,
          );
          setDetailLoading(false);
          return;
        }
        const parsed = res.url ? parsePullRequestUrl(res.url) : null;
        if (parsed && parsed.provider === capturedProvider) {
          setActivePrRef((prev) => (prev?.url === parsed.url ? prev : parsed));
        }
        const resolvedTarget: PullRequestTargetIdentity = {
          provider: resolvedProvider,
          host: res.host || parsed?.host || capturedTarget?.host,
          owner: res.owner || parsed?.owner || capturedTarget?.owner,
          repo: res.repo || parsed?.repo || capturedTarget?.repo,
          url: res.url || capturedTarget?.url,
        };
        const resolvedKey = buildPullRequestIdentityKey(resolvedTarget, res.number, workingDirectory);

        const remotePending = await fetchWorkspacePullRequestPendingReview(
          workingDirectory,
          capturedNumber,
          controller.signal,
          resolvedTarget,
        ).catch(() => null);
        if (controller.signal.aborted || requestSeq !== detailSeqRef.current) return;

        const storedPending = readPendingReviewState(resolvedKey);
        const remoteDetailComments = Array.isArray(res.comments) ? res.comments : [];
        const remotePendingComments = Array.isArray(remotePending?.comments) ? remotePending.comments : [];
        const localPendingComments = (storedPending?.comments ?? []).filter((c) => !c.remotePending);
        const mergedComments = mergeCommentsWithPending(
          remoteDetailComments,
          remotePendingComments,
          localPendingComments,
        );
        const effectivePendingReviewId = remotePending?.pendingReviewId ?? storedPending?.pendingReviewId ?? null;
        const effectivePendingNodeId = remotePending?.nodeId ?? storedPending?.nodeId ?? null;
        const effectiveSummary = storedPending?.summary || remotePending?.body || "";

        setLoadedIdentity(detailIdentitySig);
        setDetail(res);
        if (options?.resetCurrent) {
          setExpandedDiffFiles(initialExpandedDiffFiles(
            res.files,
            useAppStore.getState().workbenchPreferences.codeReviewCollapseTestFiles,
          ));
        }
        setObservedHeadSha((prev) => {
          if (options?.preserveObservedHead && prev) return prev;
          return res.headRefOid;
        });
        if (!editingDescription) {
          setDescriptionDraft(res.body ?? "");
        }
        setComments(mergedComments);
        setPendingReviewId(effectivePendingReviewId);
        setPendingReviewNodeId(effectivePendingNodeId);
        setReviewSummary(effectiveSummary);
        setDetailLoading(false);

        recordRecentReview({
          provider: resolvedProvider,
          host: resolvedTarget.host,
          owner: resolvedTarget.owner,
          repo: resolvedTarget.repo,
          number: res.number,
          title: res.title,
          url: res.url || `${resolvedProvider === "gitlab" ? "https://gitlab.com" : "https://github.com"}/${resolvedTarget.owner ?? ""}/${resolvedTarget.repo ?? ""}/${resolvedProvider === "gitlab" ? "-/merge_requests" : "pull"}/${res.number}`,
          state: res.state,
          isDraft: res.isDraft,
          updatedAt: new Date().toISOString(),
          authorLogin: res.author?.login,
          authorName: res.author?.name,
        });
      } catch (error) {
        if (controller.signal.aborted || requestSeq !== detailSeqRef.current) return;
        setDetail(null);
        setDetailError(error instanceof Error ? error.message : String(error));
        setDetailLoading(false);
      }
    },
    [workingDirectory, selectedNumber, provider, requestDetailTarget, isEn, editingDescription, detailIdentitySig, recordRecentReview],
  );

  useEffect(() => {
    if (!route.open) return;
    const sameTarget = loadedIdentity === detailIdentitySig;
    if (!detail || detailLoading) {
      void loadDetail({ preserveObservedHead: sameTarget, resetCurrent: !sameTarget });
    }
    return () => { detailAbortRef.current?.abort(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [route.open, detailIdentitySig]);

  const handleRefreshAll = useCallback(async () => {
    if (selectedNumber != null) {
      await Promise.all([
        loadList(),
        loadDetail({ preserveObservedHead: true, resetCurrent: false }),
      ]);
      return;
    }
    await loadList();
  }, [selectedNumber, loadList, loadDetail]);

  useEffect(() => {
    if (!prKey) {
      setViewedFiles([]);
      return;
    }
    setViewedFiles(readViewedFiles(prKey));
  }, [prKey]);

  const handleToggleViewed = (filePath: string) => {
    if (!prKey) return;
    setViewedFiles((prev) => {
      const next = prev.includes(filePath)
        ? prev.filter((item) => item !== filePath)
        : [...prev, filePath];
      writeViewedFiles(prKey, next);
      return next;
    });
  };

  const handleOpenExternalUrl = (url: string) => {
    if (!url) return;
    if (!isSafeHttpUrl(url)) {
      pushToast(
        isEn
          ? "Blocked unsafe external URL (only http:// and https:// links are allowed)."
          : "已拦截不安全的外部链接（仅允许打开 http:// 或 https:// 协议链接）。",
        "error",
        4000,
      );
      return;
    }
    void openCodeReviewLink(url);
  };

  const prContextHeader = useMemo(() => {
    const numPrefix = provider === "gitlab" ? "!" : "#";
    if (matchingPrRef) {
      return isEn
        ? `Reviewing ${matchingPrRef.owner}/${matchingPrRef.repo} ${numPrefix}${matchingPrRef.number}`
        : `正在审查 ${matchingPrRef.owner}/${matchingPrRef.repo} ${numPrefix}${matchingPrRef.number}`;
    }
    if (detail) {
      return isEn
        ? `Reviewing ${numPrefix}${detail.number} ${detail.title}`
        : `正在审查 ${numPrefix}${detail.number} ${detail.title}`;
    }
    return formatMessage({ id: "codeReview.linkedChat.title" });
  }, [provider, matchingPrRef, detail, isEn, formatMessage]);

  const associatedThreads = useMemo(() => {
    if (!route.open || !detail) return [];
    const numPrefix = provider === "gitlab" ? "!" : "#";
    const numToken = `${numPrefix}${detail.number}`;
    const resourceIdentity = buildPullRequestResourceIdentity(effectiveTargetForKey, detail.number, workingDirectory);
    return conversations
      .filter((c) => {
        if (c.archived) return false;
        const hasResourceMatch = (c.resourceReferences ?? []).some((ref) => {
          if (ref.attachment_type !== "pull_request") return false;
          if (ref.identity_key === resourceIdentity) return true;
          const payload = ref.payload as Record<string, unknown> | undefined;
          return Boolean(detail.url && payload && payload.url === detail.url);
        });
        if (hasResourceMatch) return true;
        if (linkedThreadId && c.id === linkedThreadId) return true;
        return Boolean(c.title?.includes(numToken) || (detail.headRefName && c.title?.includes(detail.headRefName)));
      })
      .slice(0, 8)
      .map((c) => ({ id: c.id, title: c.title || c.id }));
  }, [route.open, conversations, detail, provider, effectiveTargetForKey, workingDirectory, linkedThreadId]);

  useEffect(() => {
    if (!route.open) return;
    if (!prKey || !detail) {
      setLinkedThreadId(null);
      return;
    }
    const resourceIdentity = buildPullRequestResourceIdentity(effectiveTargetForKey, detail.number, workingDirectory);
    const byResource = conversations.find((c) => !c.archived && (c.resourceReferences ?? []).some((ref) => {
      if (ref.attachment_type !== "pull_request") return false;
      if (ref.identity_key === resourceIdentity) return true;
      const payload = ref.payload as Record<string, unknown> | undefined;
      return Boolean(detail.url && payload && payload.url === detail.url);
    }));
    if (byResource) {
      setLinkedThreadId(byResource.id);
      writeLinkedReviewThreadId(prKey, byResource.id);
      return;
    }
    const stored = readLinkedReviewThreadId(prKey);
    if (stored) {
      const archived = conversations.some((c) => c.id === stored && c.archived);
      if (!archived) {
        setLinkedThreadId(stored);
        return;
      }
    }
    setLinkedThreadId(null);
  }, [route.open, prKey, detail, conversations, effectiveTargetForKey, workingDirectory]);

  const linkedThreadMessages: ChatMessage[] = useAppStore((s) => {
    if (!route.open || !linkedThreadId) return EMPTY_MESSAGES;
    return s.conversationId === linkedThreadId
      ? s.messages
      : (s.conversationMessages[linkedThreadId] ?? EMPTY_MESSAGES);
  });
  const linkedThreadStreaming = useAppStore((s) => {
    if (!route.open || !linkedThreadId) return false;
    return s.conversationId === linkedThreadId
      ? s.isStreaming
      : Boolean(s.conversationStreaming[linkedThreadId]);
  });
  const linkedThreadMeta = useMemo(
    () => (linkedThreadId ? conversations.find((c) => c.id === linkedThreadId) ?? null : null),
    [conversations, linkedThreadId],
  );

  useEffect(() => {
    if (!route.open || !prKey || !linkedThreadId) {
      setLoadingLinkedTranscript(false);
      return;
    }
    const state = useAppStore.getState();
    const existing = state.conversationId === linkedThreadId
      ? state.messages
      : state.conversationMessages[linkedThreadId];
    if (existing && existing.length > 0) return;
    const sessionId = getWebSocket()?.sessionId;
    if (!sessionId) return;
    const controller = new AbortController();
    setLoadingLinkedTranscript(true);
    void fetchConversationTranscriptPage(linkedThreadId, sessionId, controller.signal)
      .then((page) => {
        if (controller.signal.aborted || !page) return;
        const hydrated = hydrateMessages(page.transcript as BackendTranscriptMessage[]);
        useAppStore.getState().hydrateConversationMessages(linkedThreadId, hydrated, { activate: false });
      })
      .catch(() => {
        // Non-fatal
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoadingLinkedTranscript(false);
      });
    return () => { controller.abort(); };
  }, [route.open, prKey, linkedThreadId]);

  const buildLinkedChatBackendPrompt = useCallback((trimmedPrompt: string): string => {
    const numPrefix = effectiveTargetForKey.provider === "gitlab" ? "!" : "#";
    const lines = [
      `[${prContextHeader}]${detail?.url ? ` (${detail.url})` : ""}`,
      `Provider: ${effectiveTargetForKey.provider}`,
      ...(effectiveTargetForKey.host ? [`Host: ${effectiveTargetForKey.host}`] : []),
      ...(effectiveTargetForKey.owner && effectiveTargetForKey.repo
        ? [`Repository: ${effectiveTargetForKey.owner}/${effectiveTargetForKey.repo}`]
        : []),
      ...(detail ? [`Target: ${numPrefix}${detail.number} ${detail.title}`] : []),
      ...(detail?.headRefName ? [`Branches: ${detail.headRefName} -> ${detail.baseRefName}`] : []),
      ...(detail?.headRefOid ? [`Head SHA: ${detail.headRefOid}`] : []),
      ...(workingDirectory ? [`Workspace: ${workingDirectory}`] : []),
      "",
      trimmedPrompt,
    ];
    return lines.join("\n");
  }, [effectiveTargetForKey, prContextHeader, detail, workingDirectory]);

  const sendToLinkedChat = useCallback(async (promptText: string): Promise<boolean> => {
    const trimmed = promptText.trim();
    if (!trimmed) return false;
    setRightMode("chat");
    setChatError("");
    const backendContent = buildLinkedChatBackendPrompt(trimmed);
    const ws = getWebSocket();

    if (!ws) {
      const store = useAppStore.getState();
      const contextPrefix = `[${prContextHeader}]${detail?.url ? ` (${detail.url})` : ""}\n`;
      const existing = store.draft?.trim() || "";
      store.setDraft(existing ? `${existing}\n\n${contextPrefix}${trimmed}` : `${contextPrefix}${trimmed}`);
      setLastFailedPrompt(trimmed);
      const offlineMsg = isEn
        ? "Not connected to the Agent runtime. Prompt was saved to the main composer draft; reconnect to send."
        : "尚未连接到智能体运行服务，已将内容暂存至主输入框草稿，连接后可点击重试发送。";
      setChatError(offlineMsg);
      pushToast(offlineMsg, "warning", 4000);
      return false;
    }

    setChatSubmitting(true);
    try {
      let targetThreadId = linkedThreadId;
      const store = useAppStore.getState();

      if (!targetThreadId) {
        const newId = createReviewConversationId();
        const created = await store.createConversation({
          conversationId: newId,
          activate: false,
          workspaceRoot: workingDirectory || undefined,
          bindWorkspace: Boolean(workingDirectory),
          agentMode: "review",
          initialPrompt: trimmed,
        });
        if (!created) {
          const errMsg = isEn ? "Failed to create a linked review conversation." : "创建关联审查对话失败，请重试。";
          setChatError(errMsg);
          setLastFailedPrompt(trimmed);
          return false;
        }
        targetThreadId = newId;
        setLinkedThreadId(newId);
        if (prKey) {
          writeLinkedReviewThreadId(prKey, newId);
        }
        const numPrefix = effectiveTargetForKey.provider === "gitlab" ? "!" : "#";
        const threadTitle = detail
          ? `Review ${numPrefix}${detail.number}: ${detail.title}`.slice(0, 96)
          : prContextHeader;
        sendClientCommand(
          { type: "conversation.rename", conversation_id: newId, title: threadTitle },
          { silent: true },
        );
        if (detail && ws.sessionId) {
          const identityKey = buildPullRequestResourceIdentity(effectiveTargetForKey, detail.number, workingDirectory);
          void threadMetadataRequest(
            `/${encodeURIComponent(newId)}/resources`,
            {
              method: "POST",
              body: JSON.stringify({
                attachment_type: "pull_request",
                identity_key: identityKey,
                payload: {
                  provider: effectiveTargetForKey.provider,
                  host: effectiveTargetForKey.host || (effectiveTargetForKey.provider === "gitlab" ? gitlabHost : "github.com"),
                  owner: effectiveTargetForKey.owner || "",
                  repo: effectiveTargetForKey.repo || "",
                  number: detail.number,
                  url: detail.url || "",
                  root: workingDirectory,
                  head_branch: detail.headRefName || "",
                  title: detail.title || "",
                },
              }),
            },
            ws.sessionId,
          ).catch(() => {
            // Local linked-thread index already persists the association.
          });
        }
      }

      const accepted = await Promise.resolve(
        sendChatMessage({
          transport: ws,
          conversationId: targetThreadId,
          displayContent: trimmed,
          backendContent,
          agentMode: "review",
          allowWhileStreaming: true,
          awaitAdmission: true,
        }),
      );
      if (!accepted) {
        const errMsg = isEn ? "Failed to submit message to the linked review thread." : "消息提交到关联审查对话失败，请重试。";
        setChatError(errMsg);
        setLastFailedPrompt(trimmed);
        return false;
      }
      setLastFailedPrompt(null);
      pushToast(
        isEn ? "Submitted to linked review conversation." : "已提交到关联审查对话并开始执行。",
        "success",
        3000,
      );
      return true;
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      setChatError(errMsg);
      setLastFailedPrompt(trimmed);
      pushToast(errMsg, "error", 4500);
      return false;
    } finally {
      setChatSubmitting(false);
    }
  }, [
    buildLinkedChatBackendPrompt,
    prContextHeader,
    detail,
    isEn,
    linkedThreadId,
    workingDirectory,
    prKey,
    effectiveTargetForKey,
    gitlabHost,
  ]);

  const handleMutationOutcome = (result: PullRequestMutationResult, successMessage: string, failureMessage?: string) => {
    if (result.ok) {
      pushToast(successMessage, "success", 3500);
      return true;
    }
    if (result.unsupportedEndpoint && result.suggestedCliCommand) {
      pushToast(
        failureMessage || (isEn
          ? `${result.message} Use "Run via Agent" or open in browser.`
          : `${result.message}（可交由智能体执行或前往浏览器操作）`),
        "warning",
        5000,
      );
    } else {
      pushToast(failureMessage || result.message, "error", 5000);
    }
    return false;
  };

  const handleProviderSwitch = (nextProvider: CodeReviewProvider) => {
    if (nextProvider === provider) return;
    setProvider(nextProvider);
    if (nextProvider === "gitlab") {
      const prefInstance = codeReviewProviderPref === "gitlab" ? normalizeCodeReviewInstance(codeReviewInstancePref) : "";
      setGitlabHost(prefInstance || "gitlab.com");
    }
    if (codeReviewProviderPref !== nextProvider) {
      setWorkbenchPreferences({
        codeReviewProvider: nextProvider,
        codeReviewInstance: defaultCodeReviewInstance(nextProvider),
      });
    }
    setItems([]);
    setDetail(null);
    setDetailError("");
    setSelectedNumber(null);
    setObservedHeadSha(undefined);
    setComments([]);
    setCommentErrors({});
    setPendingReviewId(null);
    setPendingReviewNodeId(null);
    setReviewSummary("");
    setMergeOpen(false);
    setReviewOpen(false);
    if (navigationPrRef && navigationPrRef.provider !== nextProvider) {
      setNavigationPrRef(null);
    }
    if (activePrRef && activePrRef.provider !== nextProvider) {
      setActivePrRef(null);
    }
  };

  const openPullRequestItem = useCallback((item: WorkspacePullRequestItem) => {
    const itemProvider: CodeReviewProvider = item.provider === "gitlab" ? "gitlab" : provider;
    const parsedItem = item.url ? parsePullRequestUrl(item.url) : null;
    if (parsedItem) {
      setProvider(parsedItem.provider);
      if (parsedItem.provider === "gitlab") setGitlabHost(parsedItem.host);
      setNavigationPrRef(parsedItem);
      setActivePrRef(parsedItem);
    } else {
      if (navigationPrRef && navigationPrRef.number !== item.number) setNavigationPrRef(null);
      if (activePrRef && activePrRef.number !== item.number) setActivePrRef(null);
    }
    recordRecentReview({
      provider: parsedItem?.provider ?? itemProvider,
      host: parsedItem?.host ?? item.host,
      owner: parsedItem?.owner ?? item.owner,
      repo: parsedItem?.repo ?? item.repo,
      number: item.number,
      title: item.title,
      url: item.url,
      state: item.state,
      isDraft: item.isDraft,
      reviewDecision: item.reviewDecision,
      updatedAt: item.updatedAt,
      authorLogin: item.author?.login,
      authorName: item.author?.name,
    });
    setRecentDropdownOpen(false);
    setSelectedNumber(item.number);
    setObservedHeadSha(undefined);
  }, [provider, navigationPrRef, activePrRef, recordRecentReview]);

  const openRecentReview = useCallback((recent: RecentReviewItem) => {
    const parsed = recent.url ? parsePullRequestUrl(recent.url) : null;
    if (parsed) {
      setProvider(parsed.provider);
      if (parsed.provider === "gitlab") setGitlabHost(parsed.host);
      setNavigationPrRef(parsed);
      setActivePrRef(parsed);
    } else {
      setProvider(recent.provider);
      if (recent.provider === "gitlab" && recent.host) setGitlabHost(recent.host);
    }
    setRecentDropdownOpen(false);
    setHighlightedRecentIdx(-1);
    setSelectedNumber(recent.number);
    setObservedHeadSha(undefined);
  }, []);

  const submitSearchOrLink = useCallback((rawInput: string): boolean => {
    const trimmed = rawInput.trim();
    if (!trimmed) return false;
    const parsed = parsePullRequestUrl(trimmed);
    if (parsed) {
      setProvider(parsed.provider);
      if (parsed.provider === "gitlab") setGitlabHost(parsed.host);
      setNavigationPrRef(parsed);
      setActivePrRef(parsed);
      setRecentDropdownOpen(false);
      setSelectedNumber(parsed.number);
      setObservedHeadSha(undefined);
      recordRecentReview({
        provider: parsed.provider,
        host: parsed.host,
        owner: parsed.owner,
        repo: parsed.repo,
        number: parsed.number,
        title: `${parsed.owner}/${parsed.repo} ${parsed.provider === "gitlab" ? "!" : "#"}${parsed.number}`,
        url: parsed.url || trimmed,
        state: "OPEN",
        updatedAt: new Date().toISOString(),
      });
      return true;
    }
    const numMatch = trimmed.match(/^[#!]?(\d+)$/);
    if (numMatch) {
      const nextNum = Number(numMatch[1]);
      setRecentDropdownOpen(false);
      setSelectedNumber(nextNum);
      setObservedHeadSha(undefined);
      return true;
    }
    return false;
  }, [recordRecentReview]);

  const handleCheckout = async () => {
    if (!workingDirectory || !detail || detail.verifiedRemote === false || busyAction) return;
    setBusyAction("checkout");
    try {
      await checkoutWorkspacePullRequest(workingDirectory, detail.number, lockedDetailTarget);
      pushToast(
        provider === "gitlab"
          ? (isEn ? `Checked out MR !${detail.number}` : `已检出 MR !${detail.number} 分支`)
          : tr("已检出 PR #{v0} 分支", { v0: detail.number }),
        "success",
        3500,
      );
    } catch (error) {
      pushToast(error instanceof Error ? error.message : String(error), "error", 5000);
    } finally {
      setBusyAction("");
    }
  };

  const handleFixCheck = (check: WorkspacePullRequestCheck) => {
    const name = check.name || check.context || "CI Check";
    const numPrefix = provider === "gitlab" ? "!" : "#";
    void sendToLinkedChat(
      isEn
        ? `Please investigate and fix failing CI check "${name}" on ${provider === "gitlab" ? "MR" : "PR"} ${numPrefix}${detail?.number ?? ""} (${detail?.headRefName ?? ""}).${check.detailsUrl ? `\nLogs: ${check.detailsUrl}` : ""}`
        : `请排查并修复 ${provider === "gitlab" ? "MR" : "PR"} ${numPrefix}${detail?.number ?? ""}（分支 ${detail?.headRefName ?? ""}）的失败检查项 “${name}”。${check.detailsUrl ? `\n日志链接：${check.detailsUrl}` : ""}`,
    );
  };

  const handleFixAllChecks = (failed: WorkspacePullRequestCheck[]) => {
    const names = failed.map((c) => `- ${c.name || c.context || "Check"}${c.detailsUrl ? ` (${c.detailsUrl})` : ""}`).join("\n");
    const numPrefix = provider === "gitlab" ? "!" : "#";
    void sendToLinkedChat(
      isEn
        ? `Please investigate and fix all ${failed.length} failing CI checks on ${provider === "gitlab" ? "MR" : "PR"} ${numPrefix}${detail?.number ?? ""}:\n${names}`
        : `请排查并一次性修复 ${provider === "gitlab" ? "MR" : "PR"} ${numPrefix}${detail?.number ?? ""} 的全部 ${failed.length} 项失败检查：\n${names}`,
    );
  };

  const handleSelectFileForComment = (
    filePath: string,
    options?: { line?: number; side?: PullRequestDiffSide; subjectType?: PullRequestCommentSubjectType },
  ) => {
    setNewCommentFile(filePath);
    setNewCommentError("");
    if (options?.line != null) {
      setNewCommentLine(String(options.line));
      setNewCommentSide(options.side ?? "RIGHT");
      setNewCommentSubjectType("line");
    } else if (options?.subjectType === "file") {
      setNewCommentLine("");
      setNewCommentSubjectType("file");
    } else {
      const targetFile = (detail?.files ?? []).find((f) => f.path === filePath);
      const hunks = parseUnifiedDiffPatch(targetFile?.patch);
      const firstChangedLine = hunks
        .flatMap((h) => h.lines)
        .find((l) => l.kind === "add" || l.kind === "del")
        ?? hunks[0]?.lines[0];
      if (firstChangedLine) {
        setExpandedDiffFiles((prev) => ({ ...prev, [filePath]: true }));
        setNewCommentLine(String(firstChangedLine.line));
        setNewCommentSide(firstChangedLine.side);
        setNewCommentSubjectType("line");
      } else {
        setNewCommentLine("");
        setNewCommentSubjectType("file");
      }
    }
    commentTextareaRef.current?.focus();
  };

  const handleAddComment = async (event: React.FormEvent) => {
    event.preventDefault();
    const body = newCommentBody.trim();
    if (!body || !detail || detail.verifiedRemote === false) return;
    setNewCommentError("");

    const trimmedFile = newCommentFile.trim();
    const parsedLine = newCommentLine.trim() ? Number(newCommentLine.trim()) : undefined;
    if (trimmedFile && newCommentSubjectType === "line") {
      if (parsedLine == null || !Number.isInteger(parsedLine) || parsedLine < 1) {
        setNewCommentError(
          isEn
            ? "Select a diff line number (positive integer) or switch anchor mode to File comment."
            : "请填写有效的正整数 Diff 行号，或在右侧切换为“文件级评论”。",
        );
        return;
      }
    }
    const effectiveLine = trimmedFile && newCommentSubjectType === "line" ? parsedLine : undefined;
    const effectiveSide: PullRequestDiffSide | undefined = effectiveLine != null ? newCommentSide : undefined;
    const effectiveSubjectType: PullRequestCommentSubjectType | undefined = trimmedFile
      ? (effectiveLine != null ? "line" : "file")
      : undefined;

    const capturedKey = prKey;
    const capturedTarget = lockedDetailTarget;

    if (newCommentAsPending) {
      setBusyAction("pending-comment");
      try {
        let createdComment: WorkspacePullRequestComment | null = null;
        let nextPendingReviewId = pendingReviewId;
        let nextPendingNodeId = pendingReviewNodeId;

        if (trimmedFile || provider === "gitlab") {
          const remoteRes = await addWorkspacePullRequestPendingComment(
            workingDirectory,
            detail.number,
            {
              body,
              ...(trimmedFile ? { path: trimmedFile } : {}),
              ...(effectiveLine != null ? { line: effectiveLine, side: effectiveSide } : {}),
              ...(effectiveSubjectType ? { subjectType: effectiveSubjectType } : {}),
              headSha: observedHeadSha ?? detail.headRefOid,
              pendingReviewId: pendingReviewNodeId ?? pendingReviewId,
            },
            capturedTarget,
          );
          if (activePrKeyRef.current !== capturedKey) return;
          if (remoteRes.ok) {
            const remoteData = remoteRes.data ?? {};
            const remoteObj = remoteData.comment as Partial<WorkspacePullRequestComment> | undefined;
            if (typeof remoteData.pendingReviewId === "string" && remoteData.pendingReviewId) {
              nextPendingReviewId = remoteData.pendingReviewId;
            }
            if (typeof remoteData.nodeId === "string" && remoteData.nodeId) {
              nextPendingNodeId = remoteData.nodeId;
            }
            createdComment = {
              id: String(remoteObj?.id ?? `remote-pending-${Date.now()}`),
              databaseId: remoteObj?.databaseId ? String(remoteObj.databaseId) : undefined,
              nodeId: remoteObj?.nodeId ? String(remoteObj.nodeId) : undefined,
              threadId: remoteObj?.threadId ? String(remoteObj.threadId) : undefined,
              author: String(remoteObj?.author ?? "you"),
              body,
              createdAt: String(remoteObj?.createdAt ?? new Date().toISOString()),
              ...(trimmedFile ? { path: trimmedFile } : {}),
              ...(effectiveLine != null ? { line: effectiveLine, side: effectiveSide } : {}),
              ...(effectiveSubjectType ? { subjectType: effectiveSubjectType } : {}),
              commitOid: observedHeadSha ?? detail.headRefOid,
              source: provider,
              commentType: provider === "gitlab" ? "discussion" : "review",
              pending: true,
              remotePending: true,
              pendingReviewId: nextPendingReviewId,
              pendingReviewNodeId: nextPendingNodeId,
              reactions: {},
              replies: [],
            };
          } else if (!remoteRes.unsupportedEndpoint) {
            setNewCommentError(remoteRes.message);
            pushToast(remoteRes.message, "error", 5000);
            return;
          }
        }

        if (!createdComment) {
          createdComment = {
            id: `local-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            author: "you",
            body,
            createdAt: new Date().toISOString(),
            ...(trimmedFile ? { path: trimmedFile } : {}),
            ...(effectiveLine != null ? { line: effectiveLine, side: effectiveSide } : {}),
            ...(effectiveSubjectType ? { subjectType: effectiveSubjectType } : {}),
            commitOid: observedHeadSha ?? detail.headRefOid,
            source: "local",
            pending: true,
            remotePending: false,
            reactions: {},
            replies: [],
          };
        }

        const nextComments = [...comments, createdComment];
        setComments(nextComments);
        setPendingReviewId(nextPendingReviewId);
        setPendingReviewNodeId(nextPendingNodeId);
        persistPendingReview(capturedKey, nextComments, {
          pendingReviewId: nextPendingReviewId,
          nodeId: nextPendingNodeId,
        });
        setNewCommentBody("");
        pushToast(
          createdComment.remotePending
            ? (isEn ? "Added pending review comment on remote PR." : "已将待提交评论同步保存到远端审查草稿。")
            : (isEn ? "Saved pending review comment for this PR." : "已持久化保存为当前 PR 的待提交审查评论。"),
          "success",
          2800,
        );
      } finally {
        setBusyAction("");
      }
      return;
    }

    setBusyAction("comment");
    try {
      const res = await postWorkspacePullRequestComment(
        workingDirectory,
        detail.number,
        {
          body,
          ...(trimmedFile ? { path: trimmedFile } : {}),
          ...(effectiveLine != null ? { line: effectiveLine, side: effectiveSide } : {}),
          ...(effectiveSubjectType ? { subjectType: effectiveSubjectType } : {}),
          headSha: observedHeadSha ?? detail.headRefOid,
        },
        capturedTarget,
      );
      if (activePrKeyRef.current !== capturedKey) return;
      if (handleMutationOutcome(res, isEn ? "Comment posted." : "评论已发布。") && res.ok) {
        const resData = res.data ?? {};
        const createdId = String(resData.id ?? `remote-${Date.now()}`);
        setComments((prev) => [
          ...prev,
          {
            id: createdId,
            databaseId: typeof resData.databaseId === "string" ? resData.databaseId : undefined,
            nodeId: typeof resData.nodeId === "string" ? resData.nodeId : undefined,
            discussionId: typeof resData.discussionId === "string" ? resData.discussionId : undefined,
            author: typeof resData.author === "string" && resData.author ? resData.author : "you",
            body,
            createdAt: typeof resData.createdAt === "string" && resData.createdAt ? resData.createdAt : new Date().toISOString(),
            ...(trimmedFile ? { path: trimmedFile } : {}),
            ...(effectiveLine != null ? { line: effectiveLine, side: effectiveSide } : {}),
            ...(effectiveSubjectType ? { subjectType: effectiveSubjectType } : {}),
            commitOid: observedHeadSha ?? detail.headRefOid,
            source: provider,
            commentType: (resData.commentType as WorkspacePullRequestComment["commentType"]) ?? (trimmedFile ? "review" : "issue"),
            pending: false,
            reactions: {},
            replies: [],
          },
        ]);
        setNewCommentBody("");
      } else if (!res.ok) {
        setNewCommentError(res.message);
      }
    } finally {
      setBusyAction("");
    }
  };

  const handleToggleResolve = async (comment: WorkspacePullRequestComment) => {
    const nextResolved = !comment.resolved;
    if (comment.source === "local") {
      const nextComments = comments.map((item) => (item.id === comment.id ? { ...item, resolved: nextResolved } : item));
      setComments(nextComments);
      if (comment.pending) persistPendingReview(prKey, nextComments);
      return;
    }
    if (!detail || detail.verifiedRemote === false) return;
    const capturedKey = prKey;
    const threadTargetId = provider === "gitlab"
      ? (comment.discussionId || comment.id)
      : (comment.threadId || comment.nodeId || comment.id);
    const res = await resolveWorkspacePullRequestThread(
      workingDirectory,
      detail.number,
      threadTargetId,
      nextResolved,
      lockedDetailTarget,
      comment.discussionId,
    );
    if (activePrKeyRef.current !== capturedKey) return;
    if (handleMutationOutcome(res, nextResolved ? (isEn ? "Thread resolved." : "评论线程已解决。") : (isEn ? "Thread reopened." : "评论线程已重新打开。"))) {
      setCommentErrors((prev) => {
        const next = { ...prev };
        delete next[comment.id];
        return next;
      });
      setComments((prev) => prev.map((item) => (item.id === comment.id ? { ...item, resolved: nextResolved } : item)));
    } else if (!res.ok) {
      setCommentErrors((prev) => ({ ...prev, [comment.id]: res.message }));
    }
  };

  const handleToggleReaction = async (comment: WorkspacePullRequestComment, emoji: string) => {
    if (!detail) return;
    const numericId = comment.databaseId || (/^\d+$/.test(comment.id) ? comment.id : "");
    if (comment.source !== "github" || comment.pending || (!numericId && !comment.nodeId)) return;
    const reacted = (comment.viewerReactions ?? []).includes(emoji);
    const capturedKey = prKey;
    setReactionBusy((prev) => ({ ...prev, [comment.id]: emoji }));
    setReactionErrors((prev) => {
      if (!(comment.id in prev)) return prev;
      const next = { ...prev };
      delete next[comment.id];
      return next;
    });
    try {
      const res = await setWorkspacePullRequestCommentReaction(
        workingDirectory,
        detail.number,
        numericId || comment.id,
        {
          emoji,
          action: reacted ? "remove" : "add",
          commentType: comment.commentType === "review" ? "review" : "issue",
          ...(comment.nodeId ? { nodeId: comment.nodeId } : {}),
        },
        lockedDetailTarget,
      );
      if (activePrKeyRef.current !== capturedKey) return;
      if (!res.ok) {
        const message = formatMessage({ id: "codeReview.reactions.error", defaultMessage: "Couldn’t load or update reactions" });
        setReactionErrors((prev) => ({ ...prev, [comment.id]: emoji }));
        setReactionRetryTargets((prev) => ({ ...prev, [comment.id]: emoji }));
        pushToast(message, "error", 4500);
        return;
      }
      const data = res.data ?? {};
      const nextReactions = data.reactions && typeof data.reactions === "object" && !Array.isArray(data.reactions)
        ? data.reactions as Record<string, number>
        : undefined;
      const nextViewer = Array.isArray(data.viewerReactions)
        ? data.viewerReactions.filter((value): value is string => typeof value === "string")
        : undefined;
      setComments((prev) => prev.map((c) => (c.id === comment.id ? {
        ...c,
        ...(nextReactions ? { reactions: nextReactions } : {}),
        ...(nextViewer ? { viewerReactions: nextViewer } : {}),
      } : c)));
      setReactionRetryTargets((prev) => {
        if (!(comment.id in prev)) return prev;
        const next = { ...prev };
        delete next[comment.id];
        return next;
      });
    } catch (error) {
      if (activePrKeyRef.current !== capturedKey) return;
      const message = formatMessage({ id: "codeReview.reactions.error", defaultMessage: "Couldn’t load or update reactions" });
      setReactionErrors((prev) => ({ ...prev, [comment.id]: emoji }));
      setReactionRetryTargets((prev) => ({ ...prev, [comment.id]: emoji }));
      pushToast(error instanceof Error && error.message ? error.message : message, "error", 4500);
    } finally {
      setReactionBusy((prev) => {
        if (!(comment.id in prev)) return prev;
        const next = { ...prev };
        delete next[comment.id];
        return next;
      });
    }
  };

  const handleSaveCommentEdit = async (comment: WorkspacePullRequestComment, nextBodyRaw: string) => {
    const nextBody = nextBodyRaw.trim();
    if (!nextBody || !detail || detail.verifiedRemote === false) return;
    const capturedKey = prKey;
    const remoteId = comment.databaseId || comment.nodeId || comment.id;

    if (comment.pending && !comment.remotePending) {
      const nextComments = comments.map((c) => (c.id === comment.id ? { ...c, body: nextBody, updatedAt: new Date().toISOString() } : c));
      setComments(nextComments);
      persistPendingReview(capturedKey, nextComments);
      setEditingCommentId(null);
      setCommentErrors((prev) => {
        const copy = { ...prev };
        delete copy[comment.id];
        return copy;
      });
      return;
    }

    setBusyAction(`edit:${comment.id}`);
    try {
      const res = comment.remotePending
        ? await updateWorkspacePullRequestPendingComment(workingDirectory, detail.number, remoteId, nextBody, lockedDetailTarget)
        : await updateWorkspacePullRequestComment(
            workingDirectory,
            detail.number,
            remoteId,
            {
              body: nextBody,
              commentType: comment.commentType,
              discussionId: comment.discussionId,
            },
            lockedDetailTarget,
          );
      if (activePrKeyRef.current !== capturedKey) return;
      if (res.ok) {
        const updatedAt = typeof res.data?.updatedAt === "string" && res.data.updatedAt
          ? res.data.updatedAt
          : new Date().toISOString();
        const nextComments = comments.map((c) => (c.id === comment.id ? { ...c, body: nextBody, updatedAt } : c));
        setComments(nextComments);
        if (comment.pending) persistPendingReview(capturedKey, nextComments);
        setEditingCommentId(null);
        setCommentErrors((prev) => {
          const copy = { ...prev };
          delete copy[comment.id];
          return copy;
        });
        pushToast(isEn ? "Comment updated." : "评论已更新。", "success", 2800);
      } else {
        setCommentErrors((prev) => ({ ...prev, [comment.id]: res.message }));
        pushToast(res.message, "error", 5000);
      }
    } finally {
      setBusyAction("");
    }
  };

  const handleDeleteComment = async (comment: WorkspacePullRequestComment) => {
    if (!detail || detail.verifiedRemote === false) return;
    const confirmed = await showConfirm({
      title: isEn ? "Delete comment?" : "删除此评论？",
      message: isEn ? "This action cannot be undone." : "删除后无法撤销。",
      confirmLabel: tr("删除"),
      danger: true,
    });
    if (!confirmed) return;
    const capturedKey = prKey;

    if (comment.pending && !comment.remotePending) {
      const nextComments = comments.filter((item) => item.id !== comment.id);
      setComments(nextComments);
      persistPendingReview(capturedKey, nextComments);
      return;
    }

    setBusyAction(`delete:${comment.id}`);
    try {
      const remoteId = comment.databaseId || comment.nodeId || comment.id;
      const res = comment.remotePending
        ? await deleteWorkspacePullRequestPendingComment(workingDirectory, detail.number, remoteId, lockedDetailTarget)
        : await deleteWorkspacePullRequestComment(
            workingDirectory,
            detail.number,
            remoteId,
            { commentType: comment.commentType, discussionId: comment.discussionId },
            lockedDetailTarget,
          );
      if (activePrKeyRef.current !== capturedKey) return;
      if (res.ok) {
        const nextComments = comments.filter((item) => item.id !== comment.id);
        setComments(nextComments);
        if (comment.pending) persistPendingReview(capturedKey, nextComments);
        setCommentErrors((prev) => {
          const copy = { ...prev };
          delete copy[comment.id];
          return copy;
        });
        pushToast(isEn ? "Comment deleted." : "评论已删除。", "success", 2800);
      } else {
        const errMsg = res.message || (isEn ? "Could not delete this comment." : "无法删除此评论。");
        setCommentErrors((prev) => ({ ...prev, [comment.id]: errMsg }));
        pushToast(errMsg, "error", 5000);
      }
    } finally {
      setBusyAction("");
    }
  };

  const handleReplySubmit = async (comment: WorkspacePullRequestComment, rawReply: string) => {
    const trimmed = rawReply.trim();
    if (!trimmed || !detail || detail.verifiedRemote === false) return;
    const capturedKey = prKey;

    if (comment.source === "local") {
      const nextComments = comments.map((c) => (
        c.id === comment.id
          ? {
              ...c,
              replies: [
                ...(c.replies ?? []),
                {
                  id: `rep-${Date.now()}`,
                  author: "you",
                  body: trimmed,
                  createdAt: new Date().toISOString(),
                  source: "local" as const,
                },
              ],
            }
          : c
      ));
      setComments(nextComments);
      if (comment.pending) persistPendingReview(capturedKey, nextComments);
      setReplyingToId(null);
      setReplyBody("");
      return;
    }

    setBusyAction(`reply:${comment.id}`);
    try {
      const replyTargetId = comment.databaseId || comment.id;
      const res = await postWorkspacePullRequestComment(
        workingDirectory,
        detail.number,
        {
          body: trimmed,
          inReplyTo: replyTargetId,
          threadId: comment.threadId,
          discussionId: comment.discussionId,
          commentType: comment.commentType,
        },
        lockedDetailTarget,
      );
      if (activePrKeyRef.current !== capturedKey) return;
      if (res.ok) {
        const data = res.data ?? {};
        const createdReply = {
          id: String(data.id ?? `remote-rep-${Date.now()}`),
          databaseId: typeof data.databaseId === "string" ? data.databaseId : undefined,
          nodeId: typeof data.nodeId === "string" ? data.nodeId : undefined,
          discussionId: typeof data.discussionId === "string" ? data.discussionId : comment.discussionId,
          author: typeof data.author === "string" && data.author ? data.author : "you",
          body: trimmed,
          createdAt: typeof data.createdAt === "string" && data.createdAt ? data.createdAt : new Date().toISOString(),
          source: provider,
        };
        setComments((prev) => prev.map((c) => (
          c.id === comment.id
            ? { ...c, replies: [...(c.replies ?? []), createdReply] }
            : c
        )));
        setCommentErrors((prev) => {
          const copy = { ...prev };
          delete copy[comment.id];
          return copy;
        });
        setReplyingToId(null);
        setReplyBody("");
        pushToast(isEn ? "Reply posted." : "回复已发布。", "success", 2800);
      } else {
        setCommentErrors((prev) => ({ ...prev, [comment.id]: res.message }));
        pushToast(res.message, "error", 5000);
      }
    } finally {
      setBusyAction("");
    }
  };

  const handleDiscardPending = async (): Promise<boolean> => {
    if (!detail) return false;
    const capturedKey = prKey;
    const hasRemotePending = Boolean(pendingReviewId || pendingReviewNodeId || comments.some((c) => c.pending && c.remotePending));
    if (hasRemotePending) {
      const res = await discardWorkspacePullRequestPendingReview(
        workingDirectory,
        detail.number,
        { pendingReviewId: pendingReviewId || pendingReviewNodeId },
        lockedDetailTarget,
      );
      if (activePrKeyRef.current !== capturedKey) return false;
      if (!res.ok && !res.unsupportedEndpoint) {
        pushToast(res.message, "error", 5000);
        return false;
      }
    }
    setComments((prev) => prev.filter((item) => !item.pending));
    setPendingReviewId(null);
    setPendingReviewNodeId(null);
    setReviewSummary("");
    clearPendingReviewState(capturedKey);
    pushToast(isEn ? "Pending review discarded." : "已丢弃待提交审阅草稿。", "success", 2800);
    return true;
  };

  const handleSummaryChange = (nextSummary: string) => {
    setReviewSummary(nextSummary);
    if (prKey) {
      persistPendingReview(prKey, comments, { summary: nextSummary });
    }
  };

  const mentionCandidates = useMemo(() => {
    const handles = new Set<string>();
    if (detail?.author?.login) handles.add(detail.author.login);
    for (const r of detail?.reviews ?? []) if (r.author?.login) handles.add(r.author.login);
    for (const r of detail?.reviewRequests ?? []) if (r.login) handles.add(r.login);
    for (const c of comments) if (c.author && c.author !== "you") handles.add(c.author);
    return Array.from(handles);
  }, [detail, comments]);

  const activeMentionQuery = useMemo(() => {
    const m = newCommentBody.match(/(?:^|\s)@([A-Za-z0-9_-]*)$/);
    return m ? m[1].toLowerCase() : null;
  }, [newCommentBody]);

  const filteredMentions = useMemo(() => {
    if (activeMentionQuery === null) return [];
    return mentionCandidates.filter((handle) => handle.toLowerCase().includes(activeMentionQuery));
  }, [activeMentionQuery, mentionCandidates]);

  const pendingComments = useMemo(() => comments.filter((c) => c.pending), [comments]);

  const trimmedQuery = searchQuery.trim();
  const parsedSearchUrl = useMemo(() => (trimmedQuery ? parsePullRequestUrl(trimmedQuery) : null), [trimmedQuery]);
  const parsedSearchNum = useMemo(() => {
    if (!trimmedQuery || parsedSearchUrl) return null;
    const m = trimmedQuery.match(/^[#!]?(\d+)$/);
    return m ? Number(m[1]) : null;
  }, [trimmedQuery, parsedSearchUrl]);

  const searchResults = useMemo(() => {
    if (!trimmedQuery) return [];
    const tokens = trimmedQuery.toLowerCase().split(/\s+/);
    return items.filter((item) => {
      if (parsedSearchUrl) {
        return item.url?.toLowerCase() === parsedSearchUrl.url?.toLowerCase() || item.number === parsedSearchUrl.number;
      }
      if (parsedSearchNum != null && item.number === parsedSearchNum) return true;
      const haystack = [
        String(item.number),
        item.title,
        item.headRefName,
        item.baseRefName,
        item.url,
        item.author?.login,
        item.author?.name,
      ].filter(Boolean).join(" ").toLowerCase();
      return tokens.every((tok) => haystack.includes(tok));
    });
  }, [items, trimmedQuery, parsedSearchUrl, parsedSearchNum]);

  const visibleRecentReviews = useMemo(
    () => (recentDropdownOpen && !trimmedQuery ? recentReviews : []),
    [recentDropdownOpen, trimmedQuery, recentReviews],
  );

  const normalizedViewerLogin = useMemo(
    () => (viewerLogin && viewerLogin.trim() ? viewerLogin.trim().toLowerCase() : null),
    [viewerLogin],
  );

  const createdItems = useMemo(() => {
    if (!normalizedViewerLogin) return items;
    return items.filter((item) => item.author?.login?.trim().toLowerCase() === normalizedViewerLogin);
  }, [items, normalizedViewerLogin]);

  const reviewingItems = useMemo(() => {
    if (!normalizedViewerLogin) return [];
    return items.filter((item) => reviewerMatchesLogin(item, normalizedViewerLogin));
  }, [items, normalizedViewerLogin]);

  const inboxSections = useMemo(
    () => (inboxTab === "created"
      ? groupCreatedSections(createdItems)
      : groupReviewingSections(reviewingItems, normalizedViewerLogin)),
    [inboxTab, createdItems, reviewingItems, normalizedViewerLogin],
  );

  const toggleSectionCollapsed = (sectionId: InboxSectionId) => {
    setCollapsedSections((prev) => {
      const next = { ...prev, [sectionId]: !prev[sectionId] };
      writeCollapsedSections(provider, next);
      return next;
    });
  };

  const handleRowKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    if (isImeComposingEvent(event) || event.metaKey || event.ctrlKey || event.altKey) return;
    const container = inboxScrollRef.current;
    if (!container) return;
    const rows = Array.from(container.querySelectorAll<HTMLElement>('[role="row"][data-cr-row="true"]'));
    const idx = rows.indexOf(event.currentTarget);
    if (idx === -1) return;
    const nextRow = rows[idx + (event.key === "ArrowDown" ? 1 : -1)];
    if (!nextRow) return;
    event.preventDefault();
    nextRow.focus({ preventScroll: true });
    nextRow.scrollIntoView({ block: "nearest", inline: "nearest" });
  };

  const renderInboxRow = (item: WorkspacePullRequestItem, showAuthor: boolean) => {
    const visualState = getItemVisualState(item);
    const repo = getRepoLabel(item);
    const refPrefix = (item.provider ?? provider) === "gitlab" ? "!" : "#";
    const authorLabel = item.author?.name || item.author?.login || formatMessage({ id: "codeReview.inbox.unknownAuthor" });
    const updatedLabel = formatRelativeUpdated(
      item.updatedAt,
      locale,
      formatMessage({ id: "codeReview.inbox.noTime" }),
    );
    const rowTitle = item.title || `${refPrefix}${item.number}`;
    const reviewers = getItemReviewers(item);
    const visibleReviewers = reviewers.slice(0, 3);
    const extraReviewerCount = Math.max(0, reviewers.length - visibleReviewers.length);
    const ciStatus = item.ciStatus ?? item.statusRollup?.state;
    const showCiDot = ciStatus === "success" || ciStatus === "failure" || ciStatus === "pending" || ciStatus === "neutral";
    const ciLabel = showCiDot ? formatCiRollupLabel(item, isEn) : "";
    return (
      <div
        key={`${item.provider ?? provider}:${item.url || item.number}`}
        role="row"
        tabIndex={0}
        data-cr-row="true"
        data-testid={`cr-inbox-row:${item.number}`}
        className="mc-cr-table-row"
        onClick={() => openPullRequestItem(item)}
        onKeyDown={(event) => {
          if (event.target === event.currentTarget && (event.key === "Enter" || event.key === " ")) {
            event.preventDefault();
            openPullRequestItem(item);
            return;
          }
          handleRowKeyDown(event);
        }}
      >
        <span role="gridcell" className="mc-cr-row-main">
          <span className="mc-cr-status-icon" data-state={visualState} aria-label={visualState}>
            <StatusIcon state={visualState} />
          </span>
          <span className="mc-cr-row-title-wrap">
            <span dir="auto" className="mc-cr-row-title">{rowTitle}</span>
            <span className="mc-cr-row-repo" title={repo.full || `${refPrefix}${item.number}`}>
              {repo.short ? `${repo.short} ` : ""}{refPrefix}{item.number}
            </span>
          </span>
          {showCiDot && (
            <span
              className="mc-cr-ci-dot"
              data-ci-status={ciStatus}
              data-testid={`cr-ci-dot:${item.number}`}
              role="img"
              aria-label={ciLabel}
              title={ciLabel}
            />
          )}
        </span>
        {showAuthor && (
          <span role="gridcell" className="mc-cr-col-author" title={authorLabel}>
            {item.author?.avatarUrl && isSafeHttpUrl(item.author.avatarUrl) ? (
              <img
                src={item.author.avatarUrl}
                alt=""
                className="mc-cr-avatar-img"
                aria-label={formatMessage({ id: "codeReview.inbox.authorAvatar" }, { author: authorLabel })}
              />
            ) : (
              <span className="mc-cr-avatar" aria-label={formatMessage({ id: "codeReview.inbox.authorAvatar" }, { author: authorLabel })}>
                {getInitials(authorLabel)}
              </span>
            )}
            <span className="mc-cr-author-name">{authorLabel}</span>
          </span>
        )}
        <span role="gridcell" className="mc-cr-col-reviewers" data-testid={`cr-reviewers:${item.number}`}>
          {reviewers.length > 0 ? (
            <span className="mc-cr-reviewer-stack">
              {visibleReviewers.map((rv) => {
                const display = rv.name || rv.login;
                const statusLabel = formatReviewerStatusLabel(rv.state, isEn);
                const accessible = `${display}, ${statusLabel}`;
                return (
                  <span
                    key={rv.login}
                    className="mc-cr-reviewer-avatar-wrap"
                    data-review-state={rv.state || "waiting"}
                    role="img"
                    aria-label={accessible}
                    title={accessible}
                  >
                    {rv.avatarUrl && isSafeHttpUrl(rv.avatarUrl) ? (
                      <img src={rv.avatarUrl} alt="" className="mc-cr-avatar-img" />
                    ) : (
                      <span className="mc-cr-avatar">{getInitials(display)}</span>
                    )}
                    <span className="mc-cr-reviewer-state-dot" data-review-state={rv.state || "waiting"} aria-hidden="true" />
                  </span>
                );
              })}
              {extraReviewerCount > 0 && (
                <span
                  className="mc-cr-reviewer-overflow"
                  title={reviewers.slice(3).map((rv) => rv.name || rv.login).join(", ")}
                >
                  +{extraReviewerCount}
                </span>
              )}
            </span>
          ) : (
            <span
              className="mc-cr-reviewer-empty"
              role="img"
              aria-label={formatMessage({ id: "pullRequestDetail.reviews.empty" })}
              title={formatMessage({ id: "pullRequestDetail.reviews.empty" })}
            />
          )}
        </span>
        <span role="gridcell" className="mc-cr-col-updated">
          <time
            dateTime={item.updatedAt || undefined}
            aria-label={item.updatedAt || formatMessage({ id: "codeReview.inbox.timeUnavailable" })}
          >
            {updatedLabel}
          </time>
        </span>
        <span role="gridcell" className="mc-cr-col-actions">
          <button
            type="button"
            className="mc-cr-row-action-btn"
            aria-label={formatMessage({ id: "codeReview.inbox.actions" }, { title: rowTitle })}
            onClick={(event) => {
              event.stopPropagation();
              if (item.url && isSafeHttpUrl(item.url)) {
                handleOpenExternalUrl(item.url);
              } else {
                openPullRequestItem(item);
              }
            }}
          >
            <MoreHorizontal size={15} aria-hidden="true" />
          </button>
        </span>
      </div>
    );
  };

  const files = detail?.files ?? [];
  const viewedCount = files.filter((f) => viewedFiles.includes(f.path)).length;
  const isDetailActionable = Boolean(detail && detail.verifiedRemote !== false && (detail.provider ?? "github") === provider);
  const titleText = formatMessage({ id: "codeReview.inbox.title" });
  const searchPlaceholder = formatMessage({ id: "codeReview.inbox.searchPlaceholder" });
  const refPrefix = provider === "gitlab" ? "!" : "#";

  return (
    <section
      ref={pageRef}
      tabIndex={-1}
      className="mc-cr-page"
      role="region"
      aria-label={titleText}
      data-testid="code-review-page"
      data-view={selectedNumber != null ? "detail" : "inbox"}
    >
      {selectedNumber == null ? (
        /* ---------- Inbox View (VQ88 Q() + ROMU extraWide + KZSe + iVof) ---------- */
        <div
          ref={inboxScrollRef}
          className="mc-cr-inbox-scroll"
          data-app-shell-inline-page-header="true"
          onScroll={(event) => setInboxScrolled(event.currentTarget.scrollTop > 0)}
        >
          <header className="mc-cr-inbox-header" data-scrolled={inboxScrolled ? "true" : "false"}>
            <div className="mc-cr-inbox-header-inner">
              <div className="mc-cr-inbox-top-row">
                <div className="mc-cr-inbox-title-group">
                  <h1 className="mc-cr-inbox-title">{titleText}</h1>
                  <button
                    type="button"
                    className="mc-icon-btn"
                    aria-label={tr("刷新")}
                    data-testid="cr-refresh-btn"
                    onClick={() => { void handleRefreshAll(); }}
                  >
                    <RefreshCw size={14} className={listLoading ? "animate-spin" : undefined} aria-hidden="true" />
                  </button>
                </div>

                <div className="mc-cr-inbox-actions">
                  <div
                    className="mc-cr-search-wrap"
                    onClickCapture={(event) => {
                      if (event.target === searchInputRef.current) setRecentDropdownOpen(true);
                    }}
                    onBlur={(event) => {
                      if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                        setRecentDropdownOpen(false);
                        setHighlightedRecentIdx(-1);
                      }
                    }}
                  >
                    <div className="mc-cr-search-box">
                      <Search size={14} aria-hidden="true" />
                      <input
                        ref={searchInputRef}
                        id="code-review-inbox-search"
                        type="text"
                        role="combobox"
                        autoComplete="off"
                        className="mc-cr-search-input"
                        aria-label={searchPlaceholder}
                        placeholder={searchPlaceholder}
                        aria-controls={visibleRecentReviews.length > 0 ? "recent-code-reviews" : undefined}
                        aria-expanded={visibleRecentReviews.length > 0}
                        aria-autocomplete="list"
                        aria-activedescendant={
                          highlightedRecentIdx >= 0 && visibleRecentReviews[highlightedRecentIdx]
                            ? `review-suggestion-${highlightedRecentIdx}`
                            : undefined
                        }
                        value={searchQuery}
                        onFocus={() => setRecentDropdownOpen(true)}
                        onChange={(event) => {
                          setSearchQuery(event.target.value);
                          setHighlightedRecentIdx(-1);
                          setRecentDropdownOpen(true);
                        }}
                        onKeyDown={(event) => {
                          if (isImeComposingEvent(event)) return;
                          if (event.key === "ArrowDown" && visibleRecentReviews.length > 0) {
                            event.preventDefault();
                            setHighlightedRecentIdx((idx) => (idx + 1) % visibleRecentReviews.length);
                            return;
                          }
                          if (event.key === "ArrowUp" && visibleRecentReviews.length > 0) {
                            event.preventDefault();
                            setHighlightedRecentIdx((idx) => (idx <= 0 ? visibleRecentReviews.length - 1 : idx - 1));
                            return;
                          }
                          if (event.key === "Enter") {
                            if (highlightedRecentIdx >= 0 && visibleRecentReviews[highlightedRecentIdx]) {
                              event.preventDefault();
                              openRecentReview(visibleRecentReviews[highlightedRecentIdx]);
                              return;
                            }
                            if (submitSearchOrLink(searchQuery)) {
                              event.preventDefault();
                            }
                            return;
                          }
                          if (event.key === "Escape") {
                            if (visibleRecentReviews.length > 0) {
                              event.preventDefault();
                              event.stopPropagation();
                              setRecentDropdownOpen(false);
                              setHighlightedRecentIdx(-1);
                            } else if (searchQuery) {
                              event.preventDefault();
                              event.stopPropagation();
                              setSearchQuery("");
                            }
                          }
                        }}
                      />
                      {searchQuery && (
                        <button
                          type="button"
                          className="mc-cr-search-clear"
                          aria-label={tr("清除搜索")}
                          onClick={() => {
                            setSearchQuery("");
                            searchInputRef.current?.focus();
                          }}
                        >
                          <X size={13} aria-hidden="true" />
                        </button>
                      )}
                      <button
                        type="button"
                        className="mc-cr-provider-pill"
                        data-testid="cr-provider-toggle"
                        aria-label={isEn ? `Switch host (current: ${provider === "gitlab" ? "GitLab" : "GitHub"})` : `切换平台（当前：${provider === "gitlab" ? "GitLab" : "GitHub"}）`}
                        onClick={() => handleProviderSwitch(provider === "github" ? "gitlab" : "github")}
                      >
                        {provider === "gitlab" ? "GitLab" : "GitHub"}
                      </button>
                    </div>

                    {visibleRecentReviews.length > 0 && (
                      <div
                        id="recent-code-reviews"
                        role="listbox"
                        aria-label={formatMessage({ id: "codeReview.inbox.recentlyViewed" })}
                        className="mc-cr-recent-dropdown"
                      >
                        <div className="mc-cr-recent-heading">
                          {formatMessage({ id: "codeReview.inbox.recentlyViewed" })}
                        </div>
                        {visibleRecentReviews.map((recent, idx) => (
                          <button
                            key={`${recent.provider}:${recent.url || recent.number}`}
                            type="button"
                            role="option"
                            id={`review-suggestion-${idx}`}
                            tabIndex={-1}
                            aria-selected={highlightedRecentIdx === idx}
                            className="mc-cr-recent-option"
                            onMouseDown={(event) => event.preventDefault()}
                            onMouseEnter={() => setHighlightedRecentIdx(idx)}
                            onClick={() => openRecentReview(recent)}
                          >
                            <span className="mc-cr-status-icon" data-state={getItemVisualState(recent)}>
                              <StatusIcon state={getItemVisualState(recent)} />
                            </span>
                            <span dir="auto" className="mc-cr-recent-title">{recent.title}</span>
                            <span className="mc-cr-recent-ref">
                              {recent.provider === "gitlab" ? "!" : "#"}{recent.number}
                            </span>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              </div>

              <div
                className="mc-cr-browse-tabs"
                role="tablist"
                aria-label={formatMessage({ id: "codeReview.inbox.tabs" })}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={inboxTab === "created"}
                  className="mc-cr-browse-tab"
                  data-testid="cr-tab-created"
                  onClick={() => {
                    setInboxTab("created");
                    setSearchQuery("");
                  }}
                >
                  {formatMessage({ id: "codeReview.sidebar.myPrs", defaultMessage: "Authored by me" })}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={inboxTab === "reviewing"}
                  className="mc-cr-browse-tab"
                  data-testid="cr-tab-reviewing"
                  onClick={() => {
                    setInboxTab("reviewing");
                    setSearchQuery("");
                  }}
                >
                  {formatMessage({ id: "codeReview.sidebar.needsMyReview", defaultMessage: "Needs my review" })}
                </button>
              </div>
            </div>
          </header>

          <main className="mc-cr-inbox-content-inner" aria-busy={listLoading}>
            {trimmedQuery && (parsedSearchUrl || parsedSearchNum != null) && (
              <button
                type="button"
                className="mc-cr-open-direct-row"
                data-testid="cr-open-direct-link"
                onClick={() => { submitSearchOrLink(trimmedQuery); }}
              >
                <GitPullRequest size={15} aria-hidden="true" />
                <span>
                  {parsedSearchUrl
                    ? (isEn
                        ? `Open ${parsedSearchUrl.owner}/${parsedSearchUrl.repo} ${parsedSearchUrl.provider === "gitlab" ? "!" : "#"}${parsedSearchUrl.number}`
                        : `打开 ${parsedSearchUrl.owner}/${parsedSearchUrl.repo} ${parsedSearchUrl.provider === "gitlab" ? "!" : "#"}${parsedSearchUrl.number}`)
                    : (isEn ? `Open ${refPrefix}${parsedSearchNum}` : `打开 ${refPrefix}${parsedSearchNum}`)}
                </span>
              </button>
            )}

            {listLoading && items.length === 0 ? (
              <div className="mc-cr-empty-state" role="status">
                <LoaderCircle size={20} className="animate-spin" aria-hidden="true" />
              </div>
            ) : listError ? (
              <div className="mc-cr-empty-state" role="alert">
                <p className="mc-cr-empty-hint">{listError}</p>
                <button type="button" className="mc-cr-ghost-btn" onClick={() => { void loadList(); }}>
                  <RotateCcw size={13} aria-hidden="true" />
                  <span>{formatMessage({ id: "codeReview.inbox.retry" })}</span>
                </button>
              </div>
            ) : trimmedQuery ? (
              <section
                aria-label={formatMessage({ id: "codeReview.inbox.searchResults" })}
                className="mc-cr-section"
              >
                <div className="mc-cr-table" data-show-author="true" role="grid" aria-label={formatMessage({ id: "codeReview.inbox.searchResults" })}>
                  <div className="mc-cr-table-header-row" role="row" data-empty={searchResults.length === 0 ? "true" : undefined}>
                    <div role="columnheader">{formatMessage({ id: "codeReview.inbox.searchResults" })}</div>
                    <span role="columnheader" className="mc-cr-col-author">{formatMessage({ id: "codeReview.inbox.author" })}</span>
                    <span role="columnheader" className="mc-cr-col-reviewers">{formatMessage({ id: "codeReview.inbox.reviewers" })}</span>
                    <span role="columnheader" className="mc-cr-col-updated">
                      <span className="mc-cr-sr-only">{formatMessage({ id: "codeReview.inbox.updated" })}</span>
                    </span>
                    <span role="columnheader" className="mc-cr-col-actions">
                      <span className="mc-cr-sr-only">{formatMessage({ id: "codeReview.inbox.actionsColumn" })}</span>
                    </span>
                  </div>
                  {searchResults.map((item) => renderInboxRow(item, true))}
                </div>
                {searchResults.length === 0 && !parsedSearchUrl && parsedSearchNum == null && (
                  <div className="mc-cr-empty-state" role="status">
                    {isEn ? "No pull requests found" : "未找到匹配的审查请求"}
                  </div>
                )}
              </section>
            ) : inboxSections.length === 0 ? (
              <div className="mc-cr-empty-state" role="status">
                <span>
                  {inboxTab === "reviewing"
                    ? formatMessage({ id: "codeReview.inbox.noReviewRequests" })
                    : formatMessage({ id: "codeReview.inbox.noOpenOrRecentlyMerged" })}
                </span>
                {inboxTab === "reviewing" && !normalizedViewerLogin && items.length > 0 && (
                  <p className="mc-cr-empty-hint" data-testid="cr-viewer-unavailable-hint">
                    {isEn
                      ? "Reviewer filtering is unavailable because the current account login could not be determined."
                      : "无法确定当前登录账号，暂无法筛选待我审查的请求。"}
                  </p>
                )}
                {emptyReason && <p className="mc-cr-empty-hint">{emptyReason}</p>}
              </div>
            ) : (
              <div className="mc-cr-inbox-sections">
                {inboxTab === "created" && !normalizedViewerLogin && items.length > 0 && (
                  <p className="mc-cr-viewer-fallback-banner" role="status" data-testid="cr-viewer-fallback-banner">
                    {isEn
                      ? "Showing all repository requests because the current account login could not be determined."
                      : "未能获取当前登录账号，已显示仓库全部请求。"}
                  </p>
                )}
                {inboxSections.map((section) => {
                  const sectionLabel = formatMessage({ id: section.labelKey });
                  const collapsed = Boolean(collapsedSections[section.id]);
                  const showAuthor = inboxTab === "reviewing";
                  const limit = sectionLimits[section.id] ?? section.initialLimit;
                  const visibleItems = collapsed ? [] : section.items.slice(0, limit);
                  const canShowMore = !collapsed && section.items.length > limit;
                  return (
                    <section
                      key={section.id}
                      aria-label={sectionLabel}
                      className="mc-cr-section"
                      data-collapsed={collapsed ? "true" : "false"}
                    >
                      <div className="mc-cr-table" data-show-author={showAuthor ? "true" : "false"} role="grid" aria-label={sectionLabel}>
                        <div className="mc-cr-table-header-row" role="row" data-empty={collapsed ? "true" : undefined}>
                          <div role="columnheader">
                            <button
                              type="button"
                              aria-expanded={!collapsed}
                              aria-label={sectionLabel}
                              className="mc-cr-section-toggle"
                              onClick={() => toggleSectionCollapsed(section.id)}
                            >
                              <span>{sectionLabel}</span>
                              <ChevronRight size={14} className="mc-cr-section-chevron" aria-hidden="true" />
                            </button>
                          </div>
                          {showAuthor && (
                            <span role="columnheader" className="mc-cr-col-author">{formatMessage({ id: "codeReview.inbox.author" })}</span>
                          )}
                          <span role="columnheader" className="mc-cr-col-reviewers">{formatMessage({ id: "codeReview.inbox.reviewers" })}</span>
                          <span role="columnheader" className="mc-cr-col-updated">
                            <span className="mc-cr-sr-only">{formatMessage({ id: "codeReview.inbox.updated" })}</span>
                          </span>
                          <span role="columnheader" className="mc-cr-col-actions">
                            <span className="mc-cr-sr-only">{formatMessage({ id: "codeReview.inbox.actionsColumn" })}</span>
                          </span>
                        </div>
                        {visibleItems.map((item) => renderInboxRow(item, showAuthor))}
                      </div>
                      {canShowMore && (
                        <div className="mc-cr-section-footer">
                          <button
                            type="button"
                            className="mc-cr-ghost-btn"
                            onClick={() => setSectionLimits((prev) => ({ ...prev, [section.id]: limit + 8 }))}
                          >
                            <ChevronDown size={13} aria-hidden="true" />
                            <span>{formatMessage({ id: "codeReview.inbox.more" })}</span>
                          </button>
                        </div>
                      )}
                    </section>
                  );
                })}
              </div>
            )}
          </main>
        </div>
      ) : (
        /* ---------- Detail View (tu inside the same main content area, sidebar stays visible) ---------- */
        <>
          <header className="mc-cr-detail-header">
            <button
              type="button"
              className="mc-cr-back-btn"
              data-testid="cr-back-to-inbox-btn"
              onClick={handleBackToInbox}
            >
              <ArrowLeft size={14} aria-hidden="true" />
              <span>{titleText}</span>
            </button>

            <div className="mc-cr-detail-header-actions">
              {isDetailActionable && detail && (
                <>
                  <button type="button" className="mc-cr-btn" disabled={Boolean(busyAction)} onClick={() => { void handleCheckout(); }}>
                    <GitBranch size={13} aria-hidden="true" />
                    <span>{tr("检出分支")}</span>
                  </button>
                  <button type="button" className="mc-cr-btn" data-testid="cr-open-review-modal" onClick={() => setReviewOpen(true)}>
                    <Check size={13} aria-hidden="true" />
                    <span>
                      {isEn ? "Submit review" : "提交审查"}
                      {pendingComments.length > 0 ? ` (${pendingComments.length})` : ""}
                    </span>
                  </button>
                  <button type="button" className="mc-cr-btn" data-primary="true" data-testid="cr-open-merge-modal" onClick={() => setMergeOpen(true)}>
                    <GitMerge size={13} aria-hidden="true" />
                    <span>{isEn ? "Merge" : "合并"}</span>
                  </button>
                </>
              )}
              {(detail?.url || matchingPrRef?.url) && (
                <button
                  type="button"
                  className="mc-cr-btn"
                  data-testid="cr-copy-link-btn"
                  onClick={() => { void copyCodeReviewLink((detail?.url ?? matchingPrRef?.url)!); }}
                >
                  <Copy size={13} aria-hidden="true" />
                  <span>{formatMessage({ id: "codeReview.menu.copy", defaultMessage: "Copy link" })}</span>
                </button>
              )}
              <button
                type="button"
                className="mc-icon-btn"
                aria-label={tr("刷新")}
                data-testid="cr-refresh-btn"
                onClick={() => { void handleRefreshAll(); }}
              >
                <RefreshCw size={14} className={listLoading || detailLoading ? "animate-spin" : undefined} aria-hidden="true" />
              </button>
            </div>
          </header>

          <div className="mc-cr-detail-body">
            <main className="mc-cr-main-pane">
              {detailLoading ? (
                <p className="mc-cr-muted" role="status">{tr("正在加载 PR 详情...")}</p>
              ) : detailError ? (
                <div className="mc-cr-card" data-testid="cr-detail-error">
                  <div className="mc-cr-reason" data-severity="blocking" role="alert">
                    <AlertTriangle size={14} aria-hidden="true" />
                    <span>{detailError}</span>
                  </div>
                  <div className="mc-cr-inline-actions">
                    <button type="button" className="mc-cr-btn" onClick={() => { void loadDetail({ preserveObservedHead: true, resetCurrent: false }); }}>
                      <RotateCcw size={12} aria-hidden="true" />
                      <span>{isEn ? "Retry" : "重试加载"}</span>
                    </button>
                    {matchingPrRef?.url && (
                      <button type="button" className="mc-cr-link-btn" onClick={() => handleOpenExternalUrl(matchingPrRef.url!)}>
                        <ExternalLink size={12} aria-hidden="true" /> {tr("在浏览器中打开")}
                      </button>
                    )}
                  </div>
                </div>
              ) : !detail ? (
                <div className="mc-cr-empty-state" role="status">
                  <span>{formatMessage({ id: "codeReview.inbox.noOpenOrRecentlyMerged" })}</span>
                </div>
              ) : (
                <>
                  <div className="mc-cr-detail-head">
                    <h2>
                      {provider === "gitlab" ? "!" : "#"}
                      {detail.number} {detail.title}
                    </h2>
                    <div className="mc-cr-detail-meta">
                      {targetSummary && <span className="mc-cr-badge" data-testid="cr-detail-target-badge">{targetSummary}</span>}
                      <span>{detail.headRefName} → {detail.baseRefName}</span>
                      {detail.author?.login && <span>@{detail.author.login}</span>}
                      {detail.headRefOid && <code data-testid="cr-detail-head-sha">{detail.headRefOid.slice(0, 7)}</code>}
                      {observedHeadSha && detail.headRefOid && observedHeadSha !== detail.headRefOid && (
                        <span className="mc-cr-badge" data-tone="danger" data-testid="cr-head-changed-banner">
                          {isEn
                            ? `Head updated (${observedHeadSha.slice(0, 7)} → ${detail.headRefOid.slice(0, 7)})`
                            : `提交已更新（${observedHeadSha.slice(0, 7)} → ${detail.headRefOid.slice(0, 7)}）`}
                        </span>
                      )}
                      {detail.url && (
                        <button type="button" className="mc-cr-link-btn" onClick={() => handleOpenExternalUrl(detail.url)}>
                          <ExternalLink size={12} aria-hidden="true" /> {tr("在浏览器中打开")}
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Description with inline edit */}
                  <section className="mc-cr-card">
                    <div className="mc-cr-section-head">
                      <h3>{tr("变更说明")}</h3>
                      {!editingDescription ? (
                        <button
                          type="button"
                          className="mc-cr-btn"
                          onClick={() => { setDescriptionDraft(detail.body ?? ""); setEditingDescription(true); }}
                        >
                          <Pencil size={12} aria-hidden="true" />
                          <span>{isEn ? "Edit description" : "编辑描述"}</span>
                        </button>
                      ) : null}
                    </div>
                    {editingDescription ? (
                      <div style={{ display: "grid", gap: 8 }}>
                        <textarea
                          rows={5}
                          className="mc-cr-mini-input"
                          style={{ height: "auto", padding: 8 }}
                          aria-label={isEn ? "Edit PR description" : "编辑 PR 描述"}
                          value={descriptionDraft}
                          onChange={(event) => setDescriptionDraft(event.target.value)}
                        />
                        <div className="mc-cr-inline-actions">
                          <button
                            type="button"
                            className="mc-cr-btn"
                            data-primary="true"
                            disabled={Boolean(busyAction)}
                            onClick={async () => {
                              const capturedKey = prKey;
                              setBusyAction("description");
                              try {
                                const res = await updateWorkspacePullRequestDescription(
                                  workingDirectory,
                                  detail.number,
                                  descriptionDraft,
                                  lockedDetailTarget,
                                );
                                if (activePrKeyRef.current !== capturedKey) return;
                                if (handleMutationOutcome(res, isEn ? "Description updated." : "描述已更新。")) {
                                  setDetail((prev) => (prev ? { ...prev, body: descriptionDraft } : prev));
                                  setEditingDescription(false);
                                }
                              } finally {
                                setBusyAction("");
                              }
                            }}
                          >
                            {tr("保存")}
                          </button>
                          <button type="button" className="mc-cr-btn" onClick={() => setEditingDescription(false)}>{tr("取消")}</button>
                        </div>
                      </div>
                    ) : (
                      <pre className="mc-cr-description-body">{detail.body?.trim() || tr("无描述内容")}</pre>
                    )}
                  </section>

                  {/* Changed files with Viewed checkboxes, expandable Diff line picker (FE-021), and comment count badges */}
                  <section className="mc-cr-card" data-testid="pr-files-section">
                    <div className="mc-cr-section-head">
                      <h3>{tr("变更文件")} ({files.length})</h3>
                      {files.length > 0 && (
                        <span className="mc-cr-badge" data-testid="pr-viewed-progress">
                          {viewedCount} / {files.length} {isEn ? "viewed" : "已审阅"}
                        </span>
                      )}
                    </div>
                    {files.length === 0 ? (
                      <p className="mc-cr-muted">{isEn ? "No changed files listed." : "暂无变更文件列表。"}</p>
                    ) : (
                      <div className="mc-cr-list-stack">
                        {files.map((file) => {
                          const isViewed = viewedFiles.includes(file.path);
                          const fileCommentCount = comments.filter((c) => c.path === file.path).length;
                          const hunks = parseUnifiedDiffPatch(file.patch);
                          const isExpanded = Boolean(expandedDiffFiles[file.path]);
                          return (
                            <div key={file.path} style={{ display: "grid", gap: 6 }}>
                              <div className="mc-cr-file-row">
                                <label style={{ display: "inline-flex", alignItems: "center", gap: 6, cursor: "pointer" }}>
                                  <input
                                    type="checkbox"
                                    checked={isViewed}
                                    aria-label={isEn ? `Mark ${file.path} viewed` : `标记 ${file.path} 已审阅`}
                                    onChange={() => handleToggleViewed(file.path)}
                                  />
                                  <span>{isEn ? "Viewed" : "已看"}</span>
                                </label>
                                {hunks.length > 0 && (
                                  <button
                                    type="button"
                                    className="mc-icon-btn"
                                    aria-label={isExpanded ? (isEn ? `Hide diff for ${file.path}` : `收起 ${file.path} 差异`) : (isEn ? `Show diff for ${file.path}` : `展开 ${file.path} 差异`)}
                                    data-testid={`pr-file-toggle-diff:${file.path}`}
                                    onClick={() => setExpandedDiffFiles((prev) => ({ ...prev, [file.path]: !prev[file.path] }))}
                                  >
                                    {isExpanded ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
                                  </button>
                                )}
                                <span className="mc-cr-file-path" title={file.path}>{file.path}</span>
                                <code>+{file.additions ?? 0} / -{file.deletions ?? 0}</code>
                                {fileCommentCount > 0 && (
                                  <span className="mc-cr-badge" data-tone="info">{fileCommentCount}</span>
                                )}
                                <button
                                  type="button"
                                  className="mc-cr-link-btn"
                                  data-testid={`pr-file-comment:${file.path}`}
                                  onClick={() => handleSelectFileForComment(file.path)}
                                >
                                  {isEn ? "Comment" : "评论"}
                                </button>
                              </div>

                              {isExpanded && hunks.length > 0 && (
                                <div
                                  data-testid={`pr-file-diff:${file.path}`}
                                  style={{
                                    border: "1px solid var(--border-subtle)",
                                    borderRadius: 8,
                                    overflow: "auto",
                                    background: "var(--surface-base)",
                                    fontFamily: "var(--font-mono)",
                                    fontSize: 11,
                                  }}
                                >
                                  {hunks.map((hunk, hunkIdx) => (
                                    <div key={`${file.path}:hunk:${hunkIdx}`}>
                                      <div style={{ padding: "3px 8px", background: "var(--surface-soft)", color: "var(--text-muted)" }}>
                                        {hunk.header}
                                      </div>
                                      {hunk.lines.map((diffLine, lineIdx) => {
                                        const selected = newCommentFile === file.path
                                          && newCommentSubjectType === "line"
                                          && Number(newCommentLine) === diffLine.line
                                          && newCommentSide === diffLine.side;
                                        const rowBg = selected
                                          ? "var(--accent-soft)"
                                          : diffLine.kind === "add"
                                            ? "rgba(46, 160, 67, 0.12)"
                                            : diffLine.kind === "del"
                                              ? "rgba(248, 81, 73, 0.12)"
                                              : "transparent";
                                        return (
                                          <div
                                            key={`${file.path}:${hunkIdx}:${lineIdx}`}
                                            style={{
                                              display: "grid",
                                              gridTemplateColumns: "40px 40px 24px minmax(0, 1fr)",
                                              alignItems: "center",
                                              gap: 4,
                                              padding: "1px 6px",
                                              background: rowBg,
                                            }}
                                          >
                                            <span style={{ color: "var(--text-muted)", textAlign: "right" }}>{diffLine.oldLine ?? ""}</span>
                                            <span style={{ color: "var(--text-muted)", textAlign: "right" }}>{diffLine.newLine ?? ""}</span>
                                            <button
                                              type="button"
                                              className="mc-icon-btn"
                                              data-testid={`pr-diff-line-comment:${file.path}:${diffLine.side}:${diffLine.line}`}
                                              aria-label={isEn ? `Comment on ${file.path} line ${diffLine.line} (${diffLine.side})` : `在 ${file.path} 第 ${diffLine.line} 行（${diffLine.side}）评论`}
                                              onClick={() => handleSelectFileForComment(file.path, { line: diffLine.line, side: diffLine.side, subjectType: "line" })}
                                            >
                                              <Plus size={11} aria-hidden="true" />
                                            </button>
                                            <span style={{ whiteSpace: "pre", overflow: "hidden", textOverflow: "ellipsis" }}>
                                              {diffLine.kind === "add" ? "+" : diffLine.kind === "del" ? "-" : " "}
                                              {diffLine.text}
                                            </span>
                                          </div>
                                        );
                                      })}
                                    </div>
                                  ))}
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </section>

                  {/* Comments collaboration */}
                  <section className="mc-cr-card" data-testid="pr-comments-section">
                    <div className="mc-cr-section-head">
                      <h3>{isEn ? `Comments (${comments.length})` : `审查评论 (${comments.length})`}</h3>
                      {comments.length > 0 && (
                        <div className="mc-cr-comment-actions">
                          <span className="mc-cr-muted" data-testid="pr-comment-nav-counter">
                            {Math.min(focusedCommentIdx + 1, comments.length)} / {comments.length}
                          </span>
                          <button
                            type="button"
                            className="mc-icon-btn"
                            aria-label={isEn ? "Previous comment" : "上一条评论"}
                            onClick={() => setFocusedCommentIdx((idx) => (idx - 1 + comments.length) % comments.length)}
                          >
                            <ChevronLeft size={13} aria-hidden="true" />
                          </button>
                          <button
                            type="button"
                            className="mc-icon-btn"
                            aria-label={isEn ? "Next comment" : "下一条评论"}
                            onClick={() => setFocusedCommentIdx((idx) => (idx + 1) % comments.length)}
                          >
                            <ChevronRight size={13} aria-hidden="true" />
                          </button>
                        </div>
                      )}
                    </div>

                    {comments.map((comment, idx) => {
                      const anchorLabel = formatCommentAnchorLabel(comment, isEn);
                      const commentBusy = busyAction === `edit:${comment.id}` || busyAction === `delete:${comment.id}` || busyAction === `reply:${comment.id}`;
                      const commentError = commentErrors[comment.id];
                      return (
                        <article
                          key={comment.id}
                          className="mc-cr-comment-card"
                          data-testid={`pr-comment-card:${comment.id}`}
                          data-resolved={comment.resolved ? "true" : "false"}
                          data-focused={idx === focusedCommentIdx ? "true" : "false"}
                        >
                          <div className="mc-cr-comment-head">
                            <div className="mc-cr-comment-actions">
                              <strong>@{comment.author}</strong>
                              <span className="mc-cr-badge" data-tone={comment.pending ? "info" : "muted"}>
                                {comment.pending
                                  ? (comment.remotePending
                                      ? (isEn ? "Pending review (Synced)" : "待提交审查（远端已同步）")
                                      : (isEn ? "Pending draft (Saved)" : "待提交审查草稿（已持久化）"))
                                  : comment.source === "gitlab" ? "GitLab" : "GitHub"}
                              </span>
                              {anchorLabel && <code data-testid={`pr-comment-anchor:${comment.id}`}>{anchorLabel}</code>}
                              {comment.resolved && <span className="mc-cr-badge" data-tone="success">{isEn ? "Resolved" : "已解决"}</span>}
                            </div>
                            <div className="mc-cr-comment-actions">
                              <button type="button" className="mc-cr-link-btn" disabled={commentBusy} onClick={() => { void handleToggleResolve(comment); }}>
                                {comment.resolved ? (isEn ? "Unresolve" : "重新打开") : (isEn ? "Resolve" : "标记已解决")}
                              </button>
                              <button
                                type="button"
                                className="mc-cr-link-btn"
                                onClick={() => {
                                  void sendToLinkedChat(
                                    `${isEn ? "Address review comment" : "请处理以下审查评论"}${anchorLabel ? ` (${anchorLabel})` : ""}:\n${comment.body}`,
                                  );
                                }}
                              >
                                {isEn ? "Fix in chat" : "在对话中修复"}
                              </button>
                              <button type="button" className="mc-cr-link-btn" disabled={commentBusy} onClick={() => { setReplyingToId(comment.id); setReplyBody(""); }}>
                                {isEn ? "Reply" : "回复"}
                              </button>
                              <button
                                type="button"
                                className="mc-icon-btn"
                                aria-label={isEn ? "Edit comment" : "编辑评论"}
                                disabled={commentBusy}
                                onClick={() => { setEditingCommentId(comment.id); setEditingCommentBody(comment.body); }}
                              >
                                <Pencil size={12} aria-hidden="true" />
                              </button>
                              <button
                                type="button"
                                className="mc-icon-btn"
                                aria-label={isEn ? "Delete comment" : "删除评论"}
                                disabled={commentBusy}
                                onClick={() => { void handleDeleteComment(comment); }}
                              >
                                <Trash2 size={12} aria-hidden="true" />
                              </button>
                            </div>
                          </div>

                          {editingCommentId === comment.id ? (
                            <div style={{ display: "grid", gap: 6 }}>
                              <textarea
                                rows={3}
                                className="mc-cr-mini-input"
                                style={{ height: "auto", padding: 6 }}
                                aria-label={isEn ? "Edit comment body" : "编辑评论正文"}
                                value={editingCommentBody}
                                onChange={(event) => setEditingCommentBody(event.target.value)}
                              />
                              <div className="mc-cr-inline-actions">
                                <button
                                  type="button"
                                  className="mc-cr-btn"
                                  data-primary="true"
                                  disabled={!editingCommentBody.trim() || commentBusy}
                                  onClick={() => { void handleSaveCommentEdit(comment, editingCommentBody); }}
                                >
                                  {commentBusy ? <LoaderCircle size={12} className="animate-spin" aria-hidden="true" /> : null}
                                  <span>{tr("保存")}</span>
                                </button>
                                <button
                                  type="button"
                                  className="mc-cr-btn"
                                  disabled={commentBusy}
                                  onClick={() => {
                                    setEditingCommentId(null);
                                    setCommentErrors((prev) => {
                                      const copy = { ...prev };
                                      delete copy[comment.id];
                                      return copy;
                                    });
                                  }}
                                >
                                  {tr("取消")}
                                </button>
                              </div>
                            </div>
                          ) : (
                            renderTaskChecklist(
                              comment.body,
                              (cbIdx) => {
                                const updatedBody = toggleTaskCheckbox(comment.body, cbIdx);
                                void handleSaveCommentEdit(comment, updatedBody);
                              },
                              commentBusy,
                            )
                          )}

                          {commentError && (
                            <div className="mc-cr-reason" data-severity="blocking" role="alert" data-testid={`pr-comment-error:${comment.id}`}>
                              <AlertTriangle size={12} aria-hidden="true" />
                              <span>{commentError}</span>
                            </div>
                          )}

                          {comment.source === "github" && !comment.pending && (comment.databaseId || comment.nodeId || /^\d+$/.test(comment.id)) && (
                            <div className="mc-cr-reactions" data-testid={`pr-comment-reactions:${comment.id}`}>
                              {REACTION_EMOJIS.map((emoji) => {
                                const count = comment.reactions?.[emoji] ?? 0;
                                const reacted = (comment.viewerReactions ?? []).includes(emoji);
                                const busyEmoji = reactionBusy[comment.id];
                                const busy = busyEmoji === emoji;
                                const label = reacted || count > 0
                                  ? formatMessage(
                                    { id: "codeReview.reactions.count", defaultMessage: "{emoji}, {count, plural, one {# reaction} other {# reactions}}" },
                                    { emoji, count },
                                  )
                                  : formatMessage({ id: "codeReview.reactions.add", defaultMessage: "Add reaction" });
                                return (
                                  <button
                                    key={emoji}
                                    type="button"
                                    className="mc-cr-reaction-chip"
                                    data-testid={`pr-reaction:${comment.id}:${emoji}`}
                                    data-active={reacted ? "true" : undefined}
                                    aria-pressed={reacted}
                                    aria-label={label}
                                    disabled={Boolean(busyEmoji)}
                                    aria-busy={busy || undefined}
                                    onClick={() => { void handleToggleReaction(comment, emoji); }}
                                  >
                                    {busy && <LoaderCircle size={11} className="animate-spin" aria-hidden="true" />}
                                    {emoji}{count > 0 ? ` ${count}` : ""}
                                  </button>
                                );
                              })}
                              {reactionErrors[comment.id] && (
                                <span className="mc-cr-reaction-error" role="alert" data-testid={`pr-reaction-error:${comment.id}`}>
                                  <span>{formatMessage({ id: "codeReview.reactions.error", defaultMessage: "Couldn’t load or update reactions" })}</span>
                                  <button
                                    type="button"
                                    className="mc-cr-link-btn"
                                    data-testid={`pr-reaction-retry:${comment.id}`}
                                    disabled={Boolean(reactionBusy[comment.id])}
                                    onClick={() => {
                                      const failedEmoji = reactionRetryTargets[comment.id] || reactionErrors[comment.id];
                                      if (failedEmoji) void handleToggleReaction(comment, failedEmoji);
                                    }}
                                  >
                                    {formatMessage({ id: "codeReview.reactions.retry", defaultMessage: "Retry" })}
                                  </button>
                                </span>
                              )}
                            </div>
                          )}

                          {(comment.replies ?? []).length > 0 && (
                            <div style={{ display: "grid", gap: 6, paddingLeft: 12, borderLeft: "2px solid var(--border-subtle)" }}>
                              {comment.replies!.map((reply) => (
                                <div key={reply.id} data-testid={`pr-comment-reply:${reply.id}`}>
                                  <strong>@{reply.author}</strong>: {reply.body}
                                </div>
                              ))}
                            </div>
                          )}

                          {replyingToId === comment.id && (
                            <form
                              className="mc-cr-mini-form"
                              onSubmit={(event) => {
                                event.preventDefault();
                                void handleReplySubmit(comment, replyBody);
                              }}
                            >
                              <input
                                type="text"
                                autoFocus
                                aria-label={isEn ? "Reply to comment" : "回复评论"}
                                placeholder={isEn ? "Write a reply…" : "输入回复内容…"}
                                value={replyBody}
                                onChange={(event) => setReplyBody(event.target.value)}
                              />
                              <button type="submit" className="mc-cr-btn" data-primary="true" disabled={!replyBody.trim() || commentBusy}>
                                {commentBusy ? <LoaderCircle size={12} className="animate-spin" aria-hidden="true" /> : null}
                                <span>{isEn ? "Reply" : "回复"}</span>
                              </button>
                              <button type="button" className="mc-cr-btn" disabled={commentBusy} onClick={() => { setReplyingToId(null); setReplyBody(""); }}>
                                {tr("取消")}
                              </button>
                            </form>
                          )}
                        </article>
                      );
                    })}

                    <form style={{ display: "grid", gap: 8 }} onSubmit={(event) => { void handleAddComment(event); }}>
                      {newCommentFile && (
                        <div className="mc-cr-inline-actions" data-testid="cr-comment-anchor-bar" style={{ flexWrap: "wrap" }}>
                          <span className="mc-cr-badge" data-tone="info">{isEn ? "File:" : "针对文件："} {newCommentFile}</span>
                          <select
                            aria-label={isEn ? "Comment anchor level" : "评论锚点类型"}
                            data-testid="cr-comment-subject-select"
                            className="mc-cr-mini-input"
                            style={{ width: "auto" }}
                            value={newCommentSubjectType}
                            onChange={(event) => {
                              const next = event.target.value as PullRequestCommentSubjectType;
                              setNewCommentSubjectType(next);
                              setNewCommentError("");
                            }}
                          >
                            <option value="line">{isEn ? "Line comment" : "行内评论"}</option>
                            <option value="file">{isEn ? "File comment" : "文件级评论"}</option>
                          </select>
                          {newCommentSubjectType === "line" && (
                            <>
                              <input
                                type="number"
                                min={1}
                                step={1}
                                className="mc-cr-mini-input"
                                style={{ width: 88 }}
                                aria-label={isEn ? "Diff line number" : "Diff 行号"}
                                data-testid="cr-comment-line-input"
                                placeholder={isEn ? "Line #" : "行号"}
                                value={newCommentLine}
                                onChange={(event) => {
                                  setNewCommentLine(event.target.value);
                                  setNewCommentError("");
                                }}
                              />
                              <select
                                aria-label={isEn ? "Diff side" : "Diff 侧"}
                                data-testid="cr-comment-side-select"
                                className="mc-cr-mini-input"
                                style={{ width: "auto" }}
                                value={newCommentSide}
                                onChange={(event) => setNewCommentSide(event.target.value as PullRequestDiffSide)}
                              >
                                <option value="RIGHT">{isEn ? "RIGHT (new)" : "RIGHT（新代码）"}</option>
                                <option value="LEFT">{isEn ? "LEFT (old)" : "LEFT（旧代码）"}</option>
                              </select>
                            </>
                          )}
                          <button
                            type="button"
                            className="mc-cr-link-btn"
                            onClick={() => {
                              setNewCommentFile("");
                              setNewCommentLine("");
                              setNewCommentError("");
                            }}
                          >
                            {tr("清除")}
                          </button>
                        </div>
                      )}
                      <textarea
                        ref={commentTextareaRef}
                        rows={3}
                        className="mc-cr-mini-input"
                        style={{ height: "auto", padding: 8 }}
                        aria-label={isEn ? "Add review comment" : "添加审查评论"}
                        placeholder={isEn ? "Write a review comment… Use @ to mention reviewers or - [ ] for tasks" : "输入审查评论… 支持 @提及审阅人 或 - [ ] 任务清单"}
                        value={newCommentBody}
                        onChange={(event) => {
                          setNewCommentBody(event.target.value);
                          setNewCommentError("");
                        }}
                      />
                      {newCommentError && (
                        <div className="mc-cr-reason" data-severity="blocking" role="alert" data-testid="cr-new-comment-error">
                          <AlertTriangle size={12} aria-hidden="true" />
                          <span>{newCommentError}</span>
                        </div>
                      )}
                      {filteredMentions.length > 0 && (
                        <div className="mc-cr-mention-popover" role="listbox" aria-label={isEn ? "Mention user" : "提及用户"}>
                          {filteredMentions.map((handle) => (
                            <button
                              key={handle}
                              type="button"
                              role="option"
                              className="mc-cr-btn"
                              onClick={() => {
                                setNewCommentBody((prev) => prev.replace(/@([A-Za-z0-9_-]*)$/, `@${handle} `));
                              }}
                            >
                              @{handle}
                            </button>
                          ))}
                        </div>
                      )}
                      <div className="mc-cr-inline-actions">
                        <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: "var(--text-xs)", marginRight: "auto" }}>
                          <input
                            type="checkbox"
                            checked={newCommentAsPending}
                            onChange={(event) => setNewCommentAsPending(event.target.checked)}
                          />
                          <span>{isEn ? "Add as pending review comment (Persisted)" : "加入待提交批量审查（持久化保存）"}</span>
                        </label>
                        <button type="submit" className="mc-cr-btn" data-primary="true" disabled={!newCommentBody.trim() || Boolean(busyAction)}>
                          <MessageSquarePlus size={13} aria-hidden="true" />
                          <span>{newCommentAsPending ? (isEn ? "Add to review" : "添加到审查草稿") : (isEn ? "Post comment" : "直接发表评论")}</span>
                        </button>
                      </div>
                    </form>
                  </section>
                </>
              )}
            </main>

            <div className="mc-cr-right-pane">
              <div className="mc-cr-right-tabs" role="tablist" aria-label={isEn ? "Review assistant panel" : "审查右侧面板"}>
                <button
                  type="button"
                  role="tab"
                  aria-selected={rightMode === "panel"}
                  className="mc-cr-filter-chip"
                  onClick={() => setRightMode("panel")}
                >
                  {isEn ? "Details & Checks" : "详情与检查"}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={rightMode === "chat"}
                  className="mc-cr-filter-chip"
                  data-testid="cr-linked-chat-tab"
                  onClick={() => setRightMode("chat")}
                >
                  <MessageSquare size={12} aria-hidden="true" /> {formatMessage({ id: "codeReview.linkedChat.title" })}
                </button>
              </div>

              {rightMode === "panel" && isDetailActionable && detail ? (
                <PullRequestSidePanel
                  detail={detail}
                  associatedThreads={associatedThreads}
                  busyAction={busyAction}
                  onFixCheck={handleFixCheck}
                  onFixAllChecks={handleFixAllChecks}
                  onOpenCheckUrl={handleOpenExternalUrl}
                  onOpenThread={(conversationId) => {
                    setLinkedThreadId(conversationId);
                    if (prKey) writeLinkedReviewThreadId(prKey, conversationId);
                    void useAppStore.getState().requestConversationSwitch(conversationId);
                    handleClose();
                  }}
                  onUpdateState={async (action) => {
                    const capturedKey = prKey;
                    setBusyAction("state");
                    try {
                      const res = await updateWorkspacePullRequestState(workingDirectory, detail.number, action, lockedDetailTarget);
                      if (activePrKeyRef.current !== capturedKey) return;
                      if (handleMutationOutcome(res, isEn ? "Status updated." : "状态已更新。")) {
                        setDetail((prev) => prev ? {
                          ...prev,
                          isDraft: action === "draft" ? true : action === "ready" ? false : prev.isDraft,
                          state: action === "close" ? "CLOSED" : action === "reopen" ? "OPEN" : prev.state,
                        } : prev);
                      }
                    } finally {
                      setBusyAction("");
                    }
                  }}
                  onAddReviewer={async (login) => {
                    const capturedKey = prKey;
                    setBusyAction("reviewers");
                    try {
                      const res = await updateWorkspacePullRequestReviewers(workingDirectory, detail.number, { add: [login] }, lockedDetailTarget);
                      if (activePrKeyRef.current !== capturedKey) return false;
                      if (handleMutationOutcome(res, isEn ? `Requested review from @${login}` : `已请求 @${login} 审阅`)) {
                        setDetail((prev) => prev ? {
                          ...prev,
                          reviewRequests: [...(prev.reviewRequests ?? []), { login }],
                        } : prev);
                        return true;
                      }
                      return false;
                    } finally {
                      setBusyAction("");
                    }
                  }}
                  onRemoveReviewer={async (login) => {
                    const capturedKey = prKey;
                    setBusyAction("reviewers");
                    try {
                      const res = await updateWorkspacePullRequestReviewers(workingDirectory, detail.number, { remove: [login] }, lockedDetailTarget);
                      if (activePrKeyRef.current !== capturedKey) return false;
                      if (handleMutationOutcome(res, isEn ? `Removed reviewer @${login}` : `已移除审阅人 @${login}`)) {
                        setDetail((prev) => prev ? {
                          ...prev,
                          reviewRequests: (prev.reviewRequests ?? []).filter((r) => (r.login || r.name) !== login),
                        } : prev);
                        return true;
                      }
                      return false;
                    } finally {
                      setBusyAction("");
                    }
                  }}
                  onAddLabel={async (label) => {
                    const capturedKey = prKey;
                    setBusyAction("labels");
                    try {
                      const res = await updateWorkspacePullRequestLabels(workingDirectory, detail.number, { add: [label] }, lockedDetailTarget);
                      if (activePrKeyRef.current !== capturedKey) return false;
                      const addFailed = formatMessage({ id: "codeReview.labels.addFailed", defaultMessage: "Couldn’t add {label}" }, { label });
                      if (handleMutationOutcome(res, isEn ? `Added label "${label}"` : `已添加标签 “${label}”`, addFailed)) {
                        setDetail((prev) => prev ? {
                          ...prev,
                          labels: [...(prev.labels ?? []).filter((item) => item.name !== label), { name: label }],
                        } : prev);
                        return true;
                      }
                      return false;
                    } finally {
                      setBusyAction("");
                    }
                  }}
                  onRemoveLabel={async (label) => {
                    const capturedKey = prKey;
                    setBusyAction("labels");
                    try {
                      const res = await updateWorkspacePullRequestLabels(workingDirectory, detail.number, { remove: [label] }, lockedDetailTarget);
                      if (activePrKeyRef.current !== capturedKey) return false;
                      const removeFailed = formatMessage({ id: "codeReview.labels.removeFailed", defaultMessage: "Couldn’t remove {label}" }, { label });
                      if (handleMutationOutcome(res, isEn ? `Removed label "${label}"` : `已移除标签 “${label}”`, removeFailed)) {
                        setDetail((prev) => prev ? {
                          ...prev,
                          labels: (prev.labels ?? []).filter((item) => item.name !== label),
                        } : prev);
                        return true;
                      }
                      return false;
                    } finally {
                      setBusyAction("");
                    }
                  }}
                  loadLabelCatalog={(page): Promise<WorkspaceLabelCatalogPage> =>
                    fetchWorkspacePullRequestLabelCatalog(workingDirectory, detail.number, { page, perPage: 100, target: lockedDetailTarget })
                  }
                  searchReviewers={(query): Promise<WorkspaceReviewerSearchPage> =>
                    fetchWorkspacePullRequestReviewerCandidates(workingDirectory, detail.number, query, { target: lockedDetailTarget })
                  }
                />
              ) : (
                <section className="mc-cr-linked-chat" data-testid="cr-linked-chat-panel" aria-label={formatMessage({ id: "codeReview.linkedChat.title" })}>
                  <div className="mc-cr-section-head">
                    <strong style={{ fontSize: "var(--text-xs)" }}>{prContextHeader}</strong>
                    {linkedThreadStreaming && (
                      <span className="mc-cr-badge" data-tone="info" data-testid="cr-linked-chat-streaming">
                        <LoaderCircle size={11} className="animate-spin" aria-hidden="true" />
                        <span>{isEn ? "Running" : "执行中"}</span>
                      </span>
                    )}
                  </div>

                  <div className="mc-cr-inline-actions" style={{ flexWrap: "wrap" }}>
                    {linkedThreadId ? (
                      <>
                        <span className="mc-cr-badge" data-testid="cr-linked-thread-badge" title={linkedThreadId}>
                          {linkedThreadMeta?.title || linkedThreadId}
                        </span>
                        <button
                          type="button"
                          className="mc-cr-link-btn"
                          data-testid="cr-linked-thread-open-main"
                          onClick={() => {
                            void useAppStore.getState().requestConversationSwitch(linkedThreadId);
                            handleClose();
                          }}
                        >
                          {isEn ? "Open full thread" : "进入完整对话"}
                        </button>
                      </>
                    ) : (
                      <span className="mc-cr-muted" style={{ fontSize: "var(--text-xs)" }}>
                        {isEn ? "Sending will start a dedicated review thread." : "发送后将自动创建并绑定专属审查对话。"}
                      </span>
                    )}
                  </div>

                  <div className="mc-cr-inline-actions">
                    <button
                      type="button"
                      className="mc-cr-btn"
                      disabled={chatSubmitting}
                      onClick={() => {
                        void sendToLinkedChat(
                          isEn
                            ? "Summarize the key risks, edge cases, and test gaps in this pull request."
                            : "总结此 Pull Request 的主要风险、边界条件与测试缺口。",
                        );
                      }}
                    >
                      <Sparkles size={12} aria-hidden="true" />
                      <span>{isEn ? "Summarize risks" : "总结风险"}</span>
                    </button>
                  </div>

                  {chatError && (
                    <div className="mc-cr-reason" data-severity="blocking" role="alert" data-testid="cr-linked-chat-error">
                      <div style={{ display: "grid", gap: 6 }}>
                        <span>{chatError}</span>
                        {lastFailedPrompt && (
                          <button
                            type="button"
                            className="mc-cr-btn"
                            data-testid="cr-linked-chat-retry"
                            disabled={chatSubmitting}
                            onClick={() => { void sendToLinkedChat(lastFailedPrompt); }}
                          >
                            <RotateCcw size={12} aria-hidden="true" />
                            <span>{isEn ? "Retry send" : "重试发送"}</span>
                          </button>
                        )}
                      </div>
                    </div>
                  )}

                  <div className="mc-cr-chat-feed" data-testid="cr-linked-chat-feed">
                    {loadingLinkedTranscript ? (
                      <p className="mc-cr-muted" role="status">{isEn ? "Loading linked thread history…" : "正在加载关联对话历史…"}</p>
                    ) : linkedThreadMessages.length === 0 ? (
                      <p className="mc-cr-muted">
                        {isEn ? "Ask about this pull request or click Fix on any CI check / comment." : "向智能体询问此 PR 的改动细节，或点击任意失败检查/评论的“修复”按钮一键带入对话。"}
                      </p>
                    ) : (
                      linkedThreadMessages.map((msg) => (
                        <div
                          key={msg.id}
                          className="mc-cr-chat-item"
                          data-role={msg.role}
                          data-testid={`cr-linked-msg:${msg.role}`}
                        >
                          <div style={{ fontSize: 11, color: "var(--text-muted)", marginBottom: 4, display: "flex", justifyContent: "space-between", gap: 6 }}>
                            <strong>
                              {msg.role === "user"
                                ? (isEn ? "You" : "你")
                                : msg.role === "assistant"
                                  ? "Agent"
                                  : (isEn ? "System" : "系统")}
                            </strong>
                            {msg.isStreaming && <span>{isEn ? "Streaming…" : "生成中…"}</span>}
                            {msg.deliveryStatus === "failed" && <span style={{ color: "var(--color-text-danger-soft-alpha)" }}>{isEn ? "Failed" : "发送失败"}</span>}
                          </div>
                          <div style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
                            {msg.content || (msg.isStreaming ? (isEn ? "Thinking…" : "正在思考…") : "")}
                          </div>
                        </div>
                      ))
                    )}
                  </div>

                  <form
                    className="mc-cr-chat-composer"
                    onSubmit={(event) => {
                      event.preventDefault();
                      const currentPrompt = chatInput.trim();
                      if (!currentPrompt || chatSubmitting) return;
                      void sendToLinkedChat(currentPrompt).then((ok) => {
                        if (ok) setChatInput("");
                      });
                    }}
                  >
                    <textarea
                      rows={3}
                      aria-label={isEn ? "Ask about this pull request" : "询问此 Pull Request"}
                      placeholder={isEn ? "Ask about this pull request…" : "询问此 Pull Request 的相关问题…"}
                      value={chatInput}
                      onChange={(event) => setChatInput(event.target.value)}
                    />
                    <div className="mc-cr-inline-actions" style={{ justifyContent: "flex-end" }}>
                      <button type="submit" className="mc-cr-btn" data-primary="true" disabled={!chatInput.trim() || chatSubmitting}>
                        {chatSubmitting ? <LoaderCircle size={12} className="animate-spin" aria-hidden="true" /> : <Send size={12} aria-hidden="true" />}
                        <span>{isEn ? "Send to chat" : "发送到对话"}</span>
                      </button>
                    </div>
                  </form>
                </section>
              )}
            </div>
          </div>
        </>
      )}

      {isDetailActionable && detail && (
        <>
          <PullRequestMergeModal
            open={mergeOpen}
            detail={detail}
            targetSummary={targetSummary}
            onClose={() => setMergeOpen(false)}
            onMerge={async (options) => {
              const capturedKey = prKey;
              const res = await mergeWorkspacePullRequest(workingDirectory, detail.number, options, lockedDetailTarget);
              if (res.ok && activePrKeyRef.current === capturedKey) {
                setDetail((prev) => (prev ? { ...prev, state: "MERGED" } : prev));
                const numPrefix = provider === "gitlab" ? "!" : "#";
                pushToast(
                  isEn
                    ? `${provider === "gitlab" ? "Merge request" : "Pull request"} ${numPrefix}${detail.number} merged.`
                    : `${provider === "gitlab" ? "Merge Request" : "Pull Request"} ${numPrefix}${detail.number} 已合并。`,
                  "success",
                  4000,
                );
              }
              return res;
            }}
            onToggleAutoMerge={async (options) => {
              const capturedKey = prKey;
              const res = await setWorkspacePullRequestAutoMerge(workingDirectory, detail.number, options, lockedDetailTarget);
              if (res.ok && activePrKeyRef.current === capturedKey) {
                setDetail((prev) => (prev ? { ...prev, autoMergeRequest: { enabled: options.enabled, mergeMethod: options.method } } : prev));
                pushToast(options.enabled ? (isEn ? "Auto-merge enabled." : "已开启自动合并。") : (isEn ? "Auto-merge disabled." : "已关闭自动合并。"), "success", 3500);
              }
              return res;
            }}
            onSendCliToChat={(command, reason) => {
              void sendToLinkedChat(
                `${isEn ? "Backend PR write endpoint is unavailable" : "后端 PR 写入端点暂不可用"} (${reason}).\n${isEn ? "Please execute" : "请在工作区执行"}:\n\`\`\`bash\n${command}\n\`\`\``,
              );
            }}
          />

          <PullRequestSubmitReviewModal
            open={reviewOpen}
            detail={detail}
            targetSummary={targetSummary}
            observedHeadSha={observedHeadSha}
            pendingCommentsCount={pendingComments.length}
            pendingComments={pendingComments}
            summary={reviewSummary}
            onSummaryChange={handleSummaryChange}
            onClose={() => setReviewOpen(false)}
            onDiscardPending={handleDiscardPending}
            onRefreshDetail={async () => {
              await loadDetail({ preserveObservedHead: true, resetCurrent: false });
            }}
            onAcknowledgeHead={(headSha) => {
              setObservedHeadSha(headSha);
            }}
            onSubmit={async ({ event, body }) => {
              const capturedKey = prKey;
              const unsyncedPendingComments = pendingComments.filter((c) => !c.remotePending);
              const hasRemotePending = Boolean(pendingReviewId || pendingComments.some((c) => c.remotePending));
              const res = await submitWorkspacePullRequestReview(
                workingDirectory,
                detail.number,
                {
                  event,
                  body,
                  headSha: observedHeadSha ?? detail.headRefOid,
                  pendingReviewId: hasRemotePending ? (pendingReviewId ?? pendingReviewNodeId) : undefined,
                  publishDraftNotes: provider === "gitlab" && hasRemotePending,
                  comments: unsyncedPendingComments.map((c) => ({
                    body: c.body,
                    ...(c.path ? { path: c.path } : {}),
                    ...(typeof c.line === "number" ? { line: c.line } : {}),
                    ...(c.side ? { side: c.side } : {}),
                    ...(typeof c.startLine === "number" ? { startLine: c.startLine } : {}),
                    ...(c.startSide ? { startSide: c.startSide } : {}),
                    ...(c.subjectType ? { subjectType: c.subjectType } : {}),
                  })),
                },
                lockedDetailTarget,
              );
              if (res.ok && activePrKeyRef.current === capturedKey) {
                clearPendingReviewState(capturedKey);
                setPendingReviewId(null);
                setPendingReviewNodeId(null);
                setReviewSummary("");
                pushToast(isEn ? "Review submitted." : "审查已提交。", "success", 4000);
                void loadDetail({ preserveObservedHead: false, resetCurrent: false });
              }
              return res;
            }}
            onSendCliToChat={(command, reason) => {
              void sendToLinkedChat(
                `${isEn ? "Backend PR review submit endpoint is unavailable" : "后端 PR 审查提交端点暂不可用"} (${reason}).\n${isEn ? "Please execute" : "请在工作区执行"}:\n\`\`\`bash\n${command}\n\`\`\``,
              );
            }}
          />
        </>
      )}
    </section>
  );
}

export default CodeReviewPage;
