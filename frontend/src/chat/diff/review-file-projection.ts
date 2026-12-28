import { useEffect, useMemo, useSyncExternalStore } from "react";
import {
  bindGitPreferencesEventListener,
  isGitBasedReviewEnabled,
  refreshGitBasedReviewPreference,
  subscribeGitBasedReviewEnabled,
} from "../../protocol/git-preferences";
import { useAppStore } from "../../stores";
import type { DiffReviewState, GitComparisonState, GitReviewRequest, GitReviewSelection, WorkspaceFileOwner } from "../../stores/types";
import { buildReviewHistory, createReviewTranscriptSelector, type HistoryDiffTurn } from "../../lib/review-history";
import { extractFilePathFromDiff, parseUnifiedDiffLines } from "../../lib/unified-diff";
import { workspaceRootsEqual } from "../../lib/workspace-path";
import { diffFilePathsEqual } from "../diff-review-state";
import { codeReviewComments } from "../code-review";
import { fileWorkspaceComparisonOwner, fileWorkspaceOwner, workspaceFileAbsolutePath } from "../../protocol/file-workspace";
import { fileContentSearchHostId, fileSearchNativePath } from "../../protocol/file-content-search";
import { activeFileWorkspaceChangesRequest, changesWorkbenchOwner, standaloneChangesRequestPending, standaloneChangesRoute } from "../../lib/changes-panel";
import { useGitReviewScope, useGitReviewSelection, type ReviewScope, type ReviewSelection } from "./git-review-selection";
import { changedFilePathsInTreeOrder, type ChangesFileEntry } from "./changed-files-tree";

interface ReviewFileProjection { files: ChangesFileEntry[]; searchFiles: ChangesFileEntry[] }

export function reviewFileProjection(scope: ReviewScope, review: DiffReviewState | null,
  history: HistoryDiffTurn | undefined, comparison: GitComparisonState | undefined): ReviewFileProjection {
  if (scope === "review" && review) {
    const path = review.files.length ? undefined : extractFilePathFromDiff(parseUnifiedDiffLines(review.diff));
    const files = review.files.length ? review.files
      : path ? [{ path, patch: review.diff }] : [];
    const comments = review.modelComments ?? [];
    const withComments = (entries: readonly ChangesFileEntry[]) => [...entries,
      ...comments.filter((comment, index) => !entries.some(file => diffFilePathsEqual(file.path, comment.file, review.workspaceRoot))
        && comments.findIndex(other => diffFilePathsEqual(other.file, comment.file, review.workspaceRoot)) === index).map(comment => ({ path: comment.file }))]
      .map(file => ({ ...file, commentCount: comments.filter(comment => diffFilePathsEqual(comment.file, file.path, review.workspaceRoot)).length }));
    const displayed = withComments(files.length ? files : [{ path: "Diff" }]);
    return { files: displayed, searchFiles: files.length ? displayed : withComments(files) };
  }
  const files = scope === "history" ? history?.files ?? [] : comparison?.files ?? [];
  return { files, searchFiles: files };
}

export function useGitBasedReviewEnabled(): boolean {
  useEffect(() => {
    bindGitPreferencesEventListener();
    void refreshGitBasedReviewPreference();
  }, []);
  return useSyncExternalStore(
    (listener) => subscribeGitBasedReviewEnabled(() => listener()),
    () => isGitBasedReviewEnabled(),
    () => true,
  );
}

/** The review surface and file search consume one selection and one file projection. */
export function useConversationReviewProjection() {
  const gitBasedReviewEnabled = useGitBasedReviewEnabled();
  const transcriptSelector = useMemo(() => createReviewTranscriptSelector(), []);
  const { historyMessages, commentMessages, latestReviewInput } = useAppStore(state => transcriptSelector(state.messages));
  const diffReview = useAppStore(state => state.diffReview);
  const gitChanges = useAppStore(state => state.gitChanges);
  const conversationId = useAppStore(state => state.conversationId);
  const conversations = useAppStore(state => state.conversations);
  const workspaceRoot = useAppStore(state => state.workingDirectory);
  const turnDiff = useAppStore(state => state.conversationId ? state.turnDiffs[state.conversationId] : undefined);
  const [reviewSelection, setReviewSelection] = useGitReviewSelection(conversationId ?? "", workspaceRoot);
  const selection: GitReviewSelection = { ...reviewSelection, source: reviewSelection.source === "last-turn" ? "branch" : reviewSelection.source };
  const [savedScope, setActiveScope] = useGitReviewScope(conversationId ?? "", workspaceRoot,
    diffReview ? "review" : (!gitBasedReviewEnabled || reviewSelection.source === "last-turn") ? "history" : "git");
  useEffect(() => {
    if (diffReview) setActiveScope("review");
    else setActiveScope(scope => scope === "review" ? (gitBasedReviewEnabled ? "git" : "history") : scope);
  }, [diffReview?.requestId, gitBasedReviewEnabled]);
  const activeScope = savedScope === "review" && !diffReview
    ? (gitBasedReviewEnabled ? "git" : "history")
    : !gitBasedReviewEnabled && savedScope !== "review"
      ? "history"
      : savedScope;
  const visibleScope = activeScope;
  const comments = useMemo(() => codeReviewComments(commentMessages, diffReview?.workspaceRoot ?? ""), [commentMessages, diffReview?.workspaceRoot]);
  const displayedReview = useMemo(() => diffReview?.codeReview ? { ...diffReview, modelComments: comments } : diffReview, [diffReview, comments]);
  const historySources = useMemo(() => buildReviewHistory(historyMessages, turnDiff, conversationId ?? undefined), [historyMessages, turnDiff, conversationId]);
  const historyTurn = historySources[0];
  const comparison = gitChanges.comparison?.source === selection.source
    && gitChanges.comparison.baseBranch === selection.baseBranch && gitChanges.comparison.commitSha === selection.commitSha
    ? gitChanges.comparison : undefined;
  const { files, searchFiles } = useMemo(() => reviewFileProjection(visibleScope, displayedReview, historyTurn, comparison),
    [visibleScope, displayedReview, historyTurn, comparison]);
  const owner = useMemo(() => fileWorkspaceOwner({ conversations, workingDirectory: workspaceRoot }, conversationId),
    [conversations, workspaceRoot, conversationId]);
  const currentSnapshot = visibleScope === "git" && comparison?.snapshot?.conversationId === conversationId
    && workspaceRootsEqual(comparison.snapshot.workspaceRoot, workspaceRoot) ? comparison.snapshot : undefined;
  const projectionOwner = useMemo<WorkspaceFileOwner>(() => ({ ...owner, environmentId: currentSnapshot?.environmentId,
    browserRoot: visibleScope === "review" && diffReview?.workspaceRoot
      ? diffReview.workspaceRoot : currentSnapshot?.cwdUri ?? owner.executionCwd }),
    [owner, currentSnapshot?.environmentId, currentSnapshot?.cwdUri, visibleScope, diffReview?.workspaceRoot]);
  return { latestReviewInput, diffReview, displayedReview, historySources, historyTurn, comparison, files, searchFiles,
    reviewSelection, setReviewSelection, selection, activeScope, setActiveScope, visibleScope, gitBasedReviewEnabled,
    conversationId, workspaceRoot, ownerKey: JSON.stringify([conversationId, workspaceRoot]), owner: projectionOwner };
}

export function fileWorkspaceReviewSelection(route: string, request: GitReviewRequest, saved: ReviewSelection): GitReviewSelection {
  return standaloneChangesRequestPending(route, request.id) && (request.source !== undefined || request.baseBranch !== undefined)
    ? { source: request.source ?? "uncommitted", baseBranch: request.baseBranch }
    : { ...saved, source: saved.source === "last-turn" ? "branch" : saved.source };
}

type PublishedWorkspaceReview = { selectionKey: string; owner: WorkspaceFileOwner; files: { path: string }[] };
const selectionKey = (selection: GitReviewSelection) => JSON.stringify([selection.source, selection.baseBranch, selection.commitSha]);
const EMPTY_FILES: { path: string }[] = [];
const workspaceReviews = new Map<string, PublishedWorkspaceReview>();
const listeners = new Set<() => void>();
let revision = 0;
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

/** Publish only the comparison actually read by the selected Changes surface. */
export function publishFileWorkspaceReviewProjection(route: string, owner: WorkspaceFileOwner, root: string,
  selection: GitReviewSelection, files: readonly ChangesFileEntry[]) {
  workspaceReviews.delete(route);
  workspaceReviews.set(route, { selectionKey: selectionKey(selection), owner: fileWorkspaceComparisonOwner(owner, root),
    files: files.map(file => ({ path: file.path })) });
  if (workspaceReviews.size > 20) workspaceReviews.delete(workspaceReviews.keys().next().value!);
  revision++;
  listeners.forEach(listener => listener());
}

export function useFileSearchReviewProjection() {
  const current = useConversationReviewProjection();
  const gitReviewRequest = useAppStore(state => state.gitReviewRequest);
  const draftId = useAppStore(state => state.activeConversationDraftId);
  const request = useMemo(() => activeFileWorkspaceChangesRequest({ conversationId: current.conversationId,
    workingDirectory: current.workspaceRoot, activeConversationDraftId: draftId, gitReviewRequest }),
    [current.conversationId, current.workspaceRoot, draftId, gitReviewRequest]);
  const workbenchOwner = changesWorkbenchOwner(current.conversationId, draftId, current.workspaceRoot);
  const route = request ? standaloneChangesRoute(workbenchOwner, request.fileOwner, request.workspaceRoot) : null;
  const [saved] = useGitReviewSelection(route ?? current.conversationId ?? "", request?.workspaceRoot ?? current.workspaceRoot);
  useSyncExternalStore(subscribe, () => revision);
  const owner = useMemo(() => request ? fileWorkspaceComparisonOwner(request.fileOwner, request.workspaceRoot) : current.owner,
    [request, current.owner]);
  if (!request || !route) return { owner: current.owner, files: current.searchFiles };
  const selection = fileWorkspaceReviewSelection(route, request, saved);
  const published = workspaceReviews.get(route);
  return published?.selectionKey === selectionKey(selection) ? published : { owner, files: EMPTY_FILES };
}

export function reviewPriorityFolders(owner: WorkspaceFileOwner, files: readonly { path: string }[], searchOwner: WorkspaceFileOwner): string[] {
  const host = (value: WorkspaceFileOwner) => value.environmentId ?? (value.executionCwd.startsWith("file:")
    ? undefined : fileContentSearchHostId(value));
  const reviewHost = host(owner);
  if (reviewHost === undefined || reviewHost !== host(searchOwner)) return [];
  const paths = changedFilePathsInTreeOrder(files.map(file => ({ path: fileSearchNativePath(workspaceFileAbsolutePath(owner, file.path)) })));
  const folders = paths.map(path => {
    const slash = path.lastIndexOf("/");
    const folder = path.slice(0, slash);
    return slash === 0 ? "/" : /^[a-z]:$/i.test(folder) ? `${folder}/` : folder;
  });
  return [...new Set(folders)].slice(0, 20);
}
