import { useI18n } from "../i18n";
import { createContext, memo, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { AlertTriangle, ArrowDown, ArrowLeft, ArrowUp, Check, CheckCircle, ChevronDown, ChevronLeft, ChevronRight, Code2, Copy, ExternalLink, FileDiff, GitCompare, Info, MessageCircle, Minus, Plus, RefreshCw, RotateCcw, Rows3, Search, X, XCircle } from "../lib/icons";
import { apiBase, authHeaders, errorMessageFromResponseText, fetchWithTimeout } from "../protocol/api";
import { appendWorkspaceOwner, workspaceRequestOwner } from "../protocol/workspace-owner";
import { deleteWorkspacePath } from "../protocol/workspace";
import { isImeComposingEvent } from "../hooks/useFocusTrap";
import {
  commandResultSucceeded,
  sendClientCommand,
  sendClientCommandAwaitResult,
  sendPromptResponseCommand,
} from "../protocol/ws-outbox";
import { useAppStore } from "../stores";
import { fileIcon } from "../lib/file-icons";
import { buildApprovalResponseCommand } from "../protocol/prompt-responses";
import { useColorizedLines, extractFilePathFromDiff, guessLanguageFromPath } from "../lib/monaco-colorize";
import type { HistoryDiffTurn } from "../lib/review-history";
import { EmptyState } from "../components/EmptyState";
import { diffFileDecisionForPath, diffFilePathsEqual } from "../chat/diff-review-state";
import { returnToBrowserPage } from "../chat/open-web-in-browser";
import { workspaceFilePathsEqual, workspaceRootsEqual } from "../lib/workspace-path";
import { openWorkspaceSourceFile as openDiffSourceFile } from "../workspace/open-workspace-folder";
import { parsePositionedDiff as parseUnifiedDiff, type DiffLine, type DiffLineLocation } from "../lib/diff-comment-lines";
import { DiffReaderOwnerContext, DiffReviewBatchBar, useDiffAnnotations, type DiffAnnotations } from "./DiffAnnotations";
import { readSkipDiffRevertConfirm, setSkipDiffRevertConfirm } from "../lib/conversation-pr-links";
import { clearDiffReaderDrafts } from "../lib/diff-comment-storage";
import { buildDiffWordDecorations, type DiffWordSpan } from "../chat/diff/diff-word-spans";
import { DiffLineText } from "../chat/diff/DiffLineText";
import { useWordDiffsPreference } from "../chat/diff/word-diff-preference";
import { isGeneratedDiffFile, useDiffViewPreference } from "../chat/diff/diff-view-preferences";
import { ChangesToolbarActions } from "../chat/diff/ChangesToolbarActions";
import { copyGitApplyCommand, gitApplyCommand } from "../chat/diff/copy-git-apply-command";
import { copyText } from "../lib/clipboard";
import { currentFileWorkspaceOwner, fileWorkspaceOwner, readFileWorkspaceApplyPatch, readFileWorkspaceBranches, readFileWorkspaceChanges, readFileWorkspacePreview, workspaceFileAbsolutePath, type FileWorkspaceComparison } from "../protocol/file-workspace";
import { getWebSocket } from "../hooks/useWebSocket";
import { queryFileViewerLsp, type LspNavMethod } from "./file-viewer/lsp-client";
import { resolveIdentifierFromMouseEvent } from "./file-viewer/lsp-identifiers";
import { hydrateCrossFileLspPreviews } from "./file-viewer/lsp-locations";
import { FileViewerLspReferences, type LspNavigationPanel } from "./file-viewer/FileViewerLspReferences";
import { ChangesFileJump, ChangedFilesTree } from "../chat/diff/ChangesFileNavigation";
import { readGitReviewOptions, type GitReviewOptions } from "../chat/diff/git-review-options";
import { useGitReviewSelection } from "../chat/diff/git-review-selection";
import { fileWorkspaceReviewSelection, publishFileWorkspaceReviewProjection, useConversationReviewProjection } from "../chat/diff/review-file-projection";
import { compactCommitTime } from "../chat/diff/commit-relative-time";
import { reviewNeedsSingleFile } from "../chat/diff/review-file-layout";
import { useReviewExpansion } from "../chat/diff/review-expansion-state";
import { buildReviewViewedScopeKey, useReviewViewed, type ReviewViewedFile } from "../chat/diff/review-viewed-state";
import { ChangesFileActions } from "../chat/diff/ChangesFileActions";
import { ChangesBranchComparison } from "../chat/diff/ChangesBranchComparison";
import { DiffFileContextMenu, useDiffRequestChanges } from "../chat/diff/DiffFileContextMenu";
import { useDesktopPreferences } from "../hooks/useDesktopPreferences";
import { useDesktopPreferenceTargets } from "../hooks/useDesktopPreferenceTargets";
import { openPreferredFile, preferredFileTargetForWorkspace } from "../lib/open-preferred-target";
import { consumePendingReviewDeepLink, type ReviewDeepLinkIntent } from "../lib/changes-panel";
import { parsePullRequestUrl } from "../lib/code-review-navigation";
import { buildPullRequestIdentityKey, fetchWorkspacePullRequestDetail } from "../protocol/workspace-prs";
import { runtime, type DesktopPreferences, type DesktopPreferenceTargets } from "../desktop/runtime";
import { buildFullDiffContext, type FullDiffContext } from "../chat/diff/full-content-metadata";
import { useGitDiffContents, type FileWorkspaceDiffContentSource } from "../chat/diff/useGitDiffContents";
import { diffPreviewKind, GitDiffMediaPreview } from "../chat/diff/GitDiffMediaPreview";
import type { GitChangeFile, GitComparisonState, GitDiffSource, GitDiffSnapshot, GitReviewRequest, GitReviewSelection, WorkspaceFileOwner } from "../stores/types";
import { expandStructuralDiffContext, filterImportOnlyDiffHunks, type DiffPresentationAnnotation } from "../chat/diff/file-diff-presentation";
import { useDiffPresentationParser } from "../chat/diff/diff-presentation-parser";
import { displayFullDiffContext, expandDiffContext, type ContextDirection, type ContextExpansion, type DiffContextGap } from "../chat/diff/full-context-display";
import { ContextMenu } from "../components/ContextMenu";
import "../chat/diff/diff-word-spans.css";
import { pushToast } from "../overlays/ToastContainer";
import { loadMessageTurnDiff } from "../chat/load-message-turn-diff";
import "./DiffPanel.css";
import { publishCodeReview } from "../chat/code-review";
import { prepareCodeReview } from "../protocol/code-review";
import { MarkdownRenderer } from "../chat/messages/MarkdownRenderer";
import { useProcessDisclosure } from "../agent-loop/components/useProcessDisclosure";
import "./CodeReviewComments.css";
import type { CodeReviewComment } from "../lib/code-comment";
import { useDiffPalette } from "../lib/useDiffPalette";
import { diffPaletteStyle } from "../lib/diff-palette";
import { activeFileWorkspaceChangesRequest, changesWorkbenchOwner, consumeStandaloneChangesRequest, standaloneChangesRoute } from "../lib/changes-panel";

type DiffViewMode = "unified" | "split" | "auto";
const NO_COLORIZED_LINES: DiffLine[] = [];

const visibleDiffLines = (lines: DiffLine[]): DiffLine[] =>
  lines.filter((line) => line.kind !== "meta");

const colorForKind = (kind: DiffLine["kind"]): string => {
  switch (kind) {
    case "add":
      return "var(--diff-view-foreground)";
    case "del":
      return "var(--diff-view-foreground)";
    case "hunk":
      return "var(--accent-primary)";
    case "meta":
      return "var(--text-muted)";
    default:
      return "var(--diff-view-foreground)";
  }
};

const bgForKind = (kind: DiffLine["kind"]): string => {
  if (kind === "add") return "var(--diff-added-background)";
  if (kind === "del") return "var(--diff-removed-background)";
  if (kind === "hunk") return "var(--surface-soft)";
  return "transparent";
};

const respond = async (requestId: string, approved: boolean) => {
  const store = useAppStore.getState();
  const review = store.diffReview;
  // The response can land after another task's review took the surface; carry
  // this review's own owner so a late result cannot clear the wrong request.
  const owner = {
    ...(review?.conversationId ? { conversationId: review.conversationId } : {}),
    ...(review?.turnId ? { turnId: review.turnId } : {}),
    ...(review?.messageId ? { messageId: review.messageId } : {}),
  };
  store.setDiffReviewState({
    ...(review ?? { requestId, diff: "", files: [], fileDecisions: {}, lineComments: [] }),
    status: "submitted",
    error: undefined,
  });
  try {
    const command = buildApprovalResponseCommand(
      requestId,
      approved ? "approve" : "reject",
      { owner },
    );
    const result = await sendPromptResponseCommand(command);
    if (result && !commandResultSucceeded(result)) throw new Error(result.message || "审批未被后端接受");
    useAppStore.getState().clearDiffReview(requestId, owner);
  } catch (error) {
    const current = useAppStore.getState().diffReview;
    if (current?.requestId === requestId) {
      useAppStore.getState().setDiffReviewState({
        ...current,
        status: "error",
        error: error instanceof Error ? error.message : "审批提交失败",
      });
    }
  }
};

type ReviewDeepLinkPayload = ReviewDeepLinkIntent & {
  requestToken?: string;
  hostId?: string;
  account?: string;
  baseRevision?: string;
  headRevision?: string;
  comparisonId?: string;
  provider?: "github" | "gitlab";
  owner?: string;
  repo?: string;
  pullRequestNumber?: number;
  targetPath?: string;
};

interface ReviewDeepLinkHighlightTarget {
  path: string;
  targetPath?: string;
  line?: number;
  side: "left" | "right";
  comparisonId?: string;
  token: string;
  nonce: number;
}

const VALID_REVIEW_DIFF_FILTERS = new Set<GitDiffSource | "last-turn">([
  "branch",
  "uncommitted",
  "unstaged",
  "staged",
  "commit",
  "last-turn",
]);
const REVIEW_DEEP_LINK_MAX_ATTEMPTS = 200;
const REVIEW_DEEP_LINK_RETRY_MS = 50;

const normalizeReviewTargetPath = (value?: string | null): string =>
  (value ?? "").trim().replaceAll("\\", "/").replace(/^\.\//, "");

function extractOldPathFromPatch(patch?: string | null): string | undefined {
  if (!patch) return undefined;
  const renameMatch = patch.match(/^rename from (.+)$/m);
  if (renameMatch?.[1]?.trim()) return renameMatch[1].trim();
  const minusMatch = patch.match(/^--- a\/(.+)$/m);
  const plusMatch = patch.match(/^\+\+\+ b\/(.+)$/m);
  if (minusMatch?.[1] && plusMatch?.[1] && normalizeReviewTargetPath(minusMatch[1]) !== normalizeReviewTargetPath(plusMatch[1])) {
    return minusMatch[1].trim();
  }
  return undefined;
}

function resolveReviewFileForDeepLink(
  files: ReadonlyArray<{ path: string; oldPath?: string; previousPath?: string; patch?: string | null }>,
  targetPath: string,
  side: "left" | "right",
): { path: string; oldPath?: string } | undefined {
  const normalizedTarget = normalizeReviewTargetPath(targetPath);
  if (!normalizedTarget) return undefined;
  for (const file of files) {
    const fileOldPath = file.oldPath ?? file.previousPath ?? extractOldPathFromPatch(file.patch);
    if (normalizeReviewTargetPath(file.path) === normalizedTarget) {
      return { path: file.path, oldPath: fileOldPath };
    }
    if (side === "left" && fileOldPath && normalizeReviewTargetPath(fileOldPath) === normalizedTarget) {
      return { path: file.path, oldPath: fileOldPath };
    }
  }
  return undefined;
}

function deepLinkMatchesFile(
  target: ReviewDeepLinkHighlightTarget | null | undefined,
  filePath?: string,
  oldPath?: string,
  comparisonId?: string,
): boolean {
  if (!target || !filePath) return false;
  if (target.comparisonId && target.comparisonId !== comparisonId) return false;
  const normalizedPath = normalizeReviewTargetPath(filePath);
  const normalizedTarget = normalizeReviewTargetPath(target.path);
  const normalizedOriginal = normalizeReviewTargetPath(target.targetPath);
  if (normalizedPath === normalizedTarget || (normalizedOriginal && normalizedPath === normalizedOriginal)) {
    return true;
  }
  if (target.side === "left" && oldPath) {
    const normalizedOld = normalizeReviewTargetPath(oldPath);
    if (normalizedOld === normalizedTarget || (normalizedOriginal && normalizedOld === normalizedOriginal)) {
      return true;
    }
  }
  return false;
}

function findReviewSectionElement(container: HTMLElement, target: ReviewDeepLinkHighlightTarget): HTMLElement | null {
  const sections = container.querySelectorAll<HTMLElement>("section.mc-diff-file-section[data-path]");
  const normalizedTarget = normalizeReviewTargetPath(target.path);
  const normalizedOriginal = normalizeReviewTargetPath(target.targetPath);
  for (let i = 0; i < sections.length; i += 1) {
    const section = sections[i];
    if (target.comparisonId && section.dataset.reviewComparisonId !== target.comparisonId) {
      continue;
    }
    const secPath = normalizeReviewTargetPath(section.dataset.path);
    if (secPath === normalizedTarget || (normalizedOriginal && secPath === normalizedOriginal)) {
      return section;
    }
    if (target.side === "left" && section.dataset.oldPath) {
      const secOld = normalizeReviewTargetPath(section.dataset.oldPath);
      if (secOld === normalizedTarget || (normalizedOriginal && secOld === normalizedOriginal)) {
        return section;
      }
    }
  }
  return null;
}

function findReviewLineElement(section: HTMLElement, line: number, side: "left" | "right"): HTMLElement | null {
  const selector = side === "left"
    ? `.mc-diff-code-row[data-diff-old-line="${line}"], .mc-diff-code-row[data-diff-line-side="left"][data-diff-line-number="${line}"]`
    : `.mc-diff-code-row[data-diff-new-line="${line}"], .mc-diff-code-row[data-diff-line-side="right"][data-diff-line-number="${line}"]`;
  return section.querySelector<HTMLElement>(selector);
}

function scrollReviewRowIntoView(row: HTMLElement): void {
  let scrolledContainer = false;
  const containers: HTMLElement[] = [];
  const readingSurface = row.closest<HTMLElement>(".mc-diff-reading-surface");
  if (readingSurface) containers.push(readingSurface);
  const sectionsContainer = row.closest<HTMLElement>(".mc-diff-file-sections");
  if (sectionsContainer && sectionsContainer !== readingSurface) containers.push(sectionsContainer);
  for (const container of containers) {
    if (container.clientHeight > 0 && container.scrollHeight > container.clientHeight && typeof container.scrollTo === "function") {
      const containerRect = container.getBoundingClientRect();
      const rowRect = row.getBoundingClientRect();
      const relativeTop = rowRect.top - containerRect.top + container.scrollTop;
      const centeredTop = Math.max(0, relativeTop - (container.clientHeight - rowRect.height) / 2);
      container.scrollTo({ behavior: "auto", top: centeredTop });
      scrolledContainer = true;
    }
  }
  if (!scrolledContainer) {
    row.scrollIntoView?.({ behavior: "auto", block: "center" });
  }
}

interface UseReviewDeepLinkOptions {
  rootRef: React.RefObject<HTMLDivElement | null>;
  files: ReadonlyArray<{ path: string; oldPath?: string; previousPath?: string; patch?: string | null }>;
  workspaceRoot: string;
  activeComparisonId?: string;
  allowPrHydration?: boolean;
  onFocusFile: (path: string, hasLineTarget?: boolean) => void;
  onSelectDiffFilter?: (filter: GitDiffSource | "last-turn") => void;
  onSelectReviewScope?: () => void;
}

function useReviewDeepLinkLocator({
  rootRef,
  files,
  workspaceRoot,
  activeComparisonId,
  allowPrHydration = false,
  onFocusFile,
  onSelectDiffFilter,
  onSelectReviewScope,
}: UseReviewDeepLinkOptions): ReviewDeepLinkHighlightTarget | null {
  const [highlightTarget, setHighlightTarget] = useState<ReviewDeepLinkHighlightTarget | null>(null);
  const activeTokenRef = useRef<string | null>(null);
  const localSeqRef = useRef(0);
  const retryTimerRef = useRef<number | null>(null);
  const rafRef = useRef<number | null>(null);
  const prAbortRef = useRef<AbortController | null>(null);
  const latestOptionsRef = useRef({
    files,
    workspaceRoot,
    activeComparisonId,
    allowPrHydration,
    onFocusFile,
    onSelectDiffFilter,
    onSelectReviewScope,
  });
  latestOptionsRef.current = {
    files,
    workspaceRoot,
    activeComparisonId,
    allowPrHydration,
    onFocusFile,
    onSelectDiffFilter,
    onSelectReviewScope,
  };

  useEffect(() => {
    const clearScheduled = () => {
      if (retryTimerRef.current !== null) {
        window.clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };

    const scheduleLocate = (target: ReviewDeepLinkHighlightTarget) => {
      clearScheduled();
      let scrolledSectionOnce = false;
      const attempt = (remaining: number) => {
        if (activeTokenRef.current !== target.token) return;
        const container = rootRef.current;
        if (!container) {
          if (remaining > 1) {
            retryTimerRef.current = window.setTimeout(() => attempt(remaining - 1), REVIEW_DEEP_LINK_RETRY_MS);
          }
          return;
        }
        const section = findReviewSectionElement(container, target);
        if (!section) {
          if (remaining > 1) {
            retryTimerRef.current = window.setTimeout(() => attempt(remaining - 1), REVIEW_DEEP_LINK_RETRY_MS);
          }
          return;
        }
        if (section.dataset.open === "false" && section.dataset.path) {
          latestOptionsRef.current.onFocusFile(section.dataset.path, Boolean(target.line && target.line > 0));
          if (remaining > 1) {
            retryTimerRef.current = window.setTimeout(() => attempt(remaining - 1), REVIEW_DEEP_LINK_RETRY_MS);
          }
          return;
        }
        if (!target.line || target.line <= 0) {
          section.scrollIntoView?.({ behavior: "auto", block: "start" });
          return;
        }
        const row = findReviewLineElement(section, target.line, target.side);
        if (!row) {
          if (!scrolledSectionOnce) {
            scrolledSectionOnce = true;
            section.scrollIntoView?.({ behavior: "auto", block: "start" });
          }
          if (remaining > 1) {
            retryTimerRef.current = window.setTimeout(() => attempt(remaining - 1), REVIEW_DEEP_LINK_RETRY_MS);
          }
          return;
        }
        scrollReviewRowIntoView(row);
        rafRef.current = window.requestAnimationFrame(() => {
          rafRef.current = null;
          if (activeTokenRef.current !== target.token) return;
          const settledSection = rootRef.current ? findReviewSectionElement(rootRef.current, target) : null;
          const settledRow = settledSection && target.line
            ? findReviewLineElement(settledSection, target.line, target.side)
            : null;
          if (settledRow) {
            scrollReviewRowIntoView(settledRow);
          } else if (remaining > 1) {
            retryTimerRef.current = window.setTimeout(() => attempt(remaining - 1), REVIEW_DEEP_LINK_RETRY_MS);
          }
        });
      };
      rafRef.current = window.requestAnimationFrame(() => {
        rafRef.current = null;
        attempt(REVIEW_DEEP_LINK_MAX_ATTEMPTS);
      });
    };

    const activateTarget = (target: ReviewDeepLinkHighlightTarget) => {
      if (activeTokenRef.current !== target.token) return;
      if (!target.comparisonId || latestOptionsRef.current.activeComparisonId === target.comparisonId) {
        latestOptionsRef.current.onFocusFile(target.path, Boolean(target.line && target.line > 0));
      }
      setHighlightTarget(target);
      scheduleLocate(target);
    };

    const applyReviewDeepLink = (rawIntent: ReviewDeepLinkPayload | null) => {
      if (!rawIntent?.path && !rawIntent?.targetPath) return;
      const requestedPath = rawIntent.path || rawIntent.targetPath!;
      clearScheduled();
      prAbortRef.current?.abort();
      prAbortRef.current = null;
      setHighlightTarget(null);

      const nonce = ++localSeqRef.current;
      const token = rawIntent.requestToken || `diff-dl:${nonce}`;
      activeTokenRef.current = token;
      const side: "left" | "right" = rawIntent.side === "left" ? "left" : "right";
      const line = rawIntent.line && rawIntent.line > 0 ? rawIntent.line : undefined;

      if (rawIntent.pullRequest) {
        const currentDiffReview = useAppStore.getState().diffReview;
        const alreadyLoaded = Boolean(
          rawIntent.comparisonId
          && currentDiffReview?.requestId === rawIntent.comparisonId,
        );
        if (alreadyLoaded) {
          latestOptionsRef.current.onSelectReviewScope?.();
          const matched = resolveReviewFileForDeepLink(
            currentDiffReview?.files ?? latestOptionsRef.current.files,
            rawIntent.targetPath ?? requestedPath,
            side,
          );
          activateTarget({
            path: matched?.path ?? requestedPath,
            targetPath: rawIntent.targetPath ?? requestedPath,
            line,
            side,
            comparisonId: rawIntent.comparisonId,
            token,
            nonce,
          });
          return;
        }
        if (rawIntent.comparisonId) {
          // Comparison identity is already bound upstream; wait for its Diff DOM to mount
          // without highlighting or focusing unrelated local files.
          activateTarget({
            path: requestedPath,
            targetPath: rawIntent.targetPath ?? requestedPath,
            line,
            side,
            comparisonId: rawIntent.comparisonId,
            token,
            nonce,
          });
          return;
        }
        if (!latestOptionsRef.current.allowPrHydration) {
          return;
        }
        const prRef = parsePullRequestUrl(rawIntent.pullRequest);
        if (!prRef) {
          pushToast("无效的 PR 审查链接", "error", 5000);
          return;
        }
        const controller = new AbortController();
        prAbortRef.current = controller;
        const hostId = rawIntent.hostId?.trim() || runtime()?.remoteHost?.id || "local";
        const account = rawIntent.account?.trim() || undefined;
        const targetIdentity = {
          provider: prRef.provider,
          host: prRef.host,
          owner: prRef.owner,
          repo: prRef.repo,
          url: prRef.url,
        };
        const currentRoot = latestOptionsRef.current.workspaceRoot || useAppStore.getState().workingDirectory;
        const prKey = buildPullRequestIdentityKey(targetIdentity, prRef.number, currentRoot);
        void fetchWorkspacePullRequestDetail(currentRoot, prRef.number, controller.signal, targetIdentity)
          .then((detail) => {
            if (controller.signal.aborted || activeTokenRef.current !== token) return;
            const baseRevision = rawIntent.baseRevision
              || detail.diffRefs?.baseSha
              || detail.diffRefs?.startSha
              || detail.baseRefName
              || "";
            const headRevision = rawIntent.headRevision
              || detail.diffRefs?.headSha
              || detail.headRefOid
              || detail.headRefName
              || "";
            const comparisonId = rawIntent.comparisonId || `pr-review:${JSON.stringify([
              hostId,
              account ?? "",
              prKey,
              baseRevision,
              headRevision,
            ])}`;
            const detailFiles = Array.isArray(detail.files) ? detail.files : [];
            const matched = resolveReviewFileForDeepLink(detailFiles, rawIntent.targetPath ?? requestedPath, side);
            const resolvedPath = matched?.path ?? requestedPath;
            const reviewFiles = detailFiles.map((file) => ({
              path: file.path,
              ...(file.previousPath ? { oldPath: file.previousPath } : {}),
              patch: file.patch ?? "",
              additions: file.additions,
              deletions: file.deletions,
            }));
            const latest = useAppStore.getState();
            latest.setDiffReviewState({
              requestId: comparisonId,
              conversationId: latest.conversationId ?? undefined,
              workspaceRoot: latest.workingDirectory,
              toolName: `${prRef.provider === "gitlab" ? "MR" : "PR"} #${prRef.number} · ${prRef.owner}/${prRef.repo}`,
              diff: reviewFiles.map((file) => file.patch ?? "").filter(Boolean).join("\n"),
              files: reviewFiles,
              selectedPath: resolvedPath,
              status: "viewing",
              mode: "view",
              fileDecisions: {},
            });
            latestOptionsRef.current.onSelectReviewScope?.();
            activateTarget({
              path: resolvedPath,
              targetPath: rawIntent.targetPath ?? requestedPath,
              line,
              side,
              comparisonId,
              token,
              nonce,
            });
          })
          .catch((error) => {
            if (!controller.signal.aborted && activeTokenRef.current === token) {
              pushToast(
                error instanceof Error ? error.message : "无法打开该代码审查",
                "error",
                5000,
              );
            }
          })
          .finally(() => {
            if (prAbortRef.current === controller) prAbortRef.current = null;
          });
        return;
      }

      if (rawIntent.diffFilter && VALID_REVIEW_DIFF_FILTERS.has(rawIntent.diffFilter as GitDiffSource | "last-turn")) {
        latestOptionsRef.current.onSelectDiffFilter?.(rawIntent.diffFilter as GitDiffSource | "last-turn");
      }
      const matched = resolveReviewFileForDeepLink(
        latestOptionsRef.current.files,
        rawIntent.targetPath ?? requestedPath,
        side,
      );
      activateTarget({
        path: matched?.path ?? requestedPath,
        targetPath: rawIntent.targetPath ?? requestedPath,
        line,
        side,
        comparisonId: rawIntent.comparisonId,
        token,
        nonce,
      });
    };

    applyReviewDeepLink(consumePendingReviewDeepLink() as ReviewDeepLinkPayload | null);
    const onReviewDeepLink = (event: Event) => {
      const detail = (event as CustomEvent<ReviewDeepLinkPayload>).detail;
      consumePendingReviewDeepLink();
      applyReviewDeepLink(detail ?? null);
    };
    window.addEventListener("review:deep-link", onReviewDeepLink);
    return () => {
      window.removeEventListener("review:deep-link", onReviewDeepLink);
      activeTokenRef.current = null;
      clearScheduled();
      prAbortRef.current?.abort();
      prAbortRef.current = null;
    };
  }, [rootRef]);

  useEffect(() => {
    if (!highlightTarget) return;
    if (highlightTarget.comparisonId && activeComparisonId && highlightTarget.comparisonId !== activeComparisonId) return;
    const matched = resolveReviewFileForDeepLink(
      files,
      highlightTarget.targetPath ?? highlightTarget.path,
      highlightTarget.side,
    );
    if (!matched) return;
    if (normalizeReviewTargetPath(matched.path) !== normalizeReviewTargetPath(highlightTarget.path)) {
      latestOptionsRef.current.onFocusFile(matched.path, Boolean(highlightTarget.line && highlightTarget.line > 0));
      setHighlightTarget((current) => (current && current.token === highlightTarget.token
        ? { ...current, path: matched.path }
        : current));
    }
  }, [files, highlightTarget, activeComparisonId]);

  return highlightTarget;
}

interface ChangesNavigationState {
  openPaths: Set<string>;
  setFileOpen: (path: string, open: boolean) => void;
  jump: { path: string; nonce: number } | null;
  onActivate: (path: string) => void;
  visiblePath?: string;
  viewed?: { isViewed: (path: string) => boolean; toggleViewed: (path: string) => void };
  deepLinkTarget?: ReviewDeepLinkHighlightTarget | null;
  comparisonId?: string;
}
const ChangesNavigationContext = createContext<ChangesNavigationState | null>(null);
const DiffOpenPreferencesContext = createContext<{ preferences: DesktopPreferences | null; targets: DesktopPreferenceTargets | null }>({ preferences: null, targets: null });
const FileWorkspaceReviewContext = createContext<FileWorkspaceDiffContentSource | null>(null);
const isGitIndexLockError = (message?: string | null): boolean =>
  Boolean(message && /index\.lock|Unable to create .*\.git\/index\.lock|Another git process seems to be running/i.test(message));

const NO_CHANGE_FILES: GitChangeFile[] = [];
const sourceLabels = {
  branch: "此分支", uncommitted: "未提交", unstaged: "未暂存", staged: "已暂存", commit: "提交",
} as const;
const patchDeletesFile = (patch: string) => /^deleted file mode |^\+\+\+ \/dev\/null/m.test(patch);

export const SINGLE_FILE_DIFF_LINE_LIMIT = 1500;
const SINGLE_FILE_DIFF_BYTE_LIMIT = 250_000;
const DIFF_BODY_VIRTUALIZE_THRESHOLD = 200;
const DIFF_BODY_ROW_ESTIMATE_PX = 24;
const hasDiffViewportLayout = (element: HTMLElement | null): boolean => (
  typeof document !== "undefined"
  && (document.documentElement.clientHeight > 0 || (element?.clientHeight ?? 0) > 0)
);
export const UNTRACKED_OMIT_THRESHOLD = 100;

interface PatchFailureConflict {
  path: string;
  reason: string;
}

interface PatchFailureDetails {
  actionLabel: string;
  message: string;
  applied: string[];
  skipped: string[];
  conflicts: PatchFailureConflict[];
}

function extractPatchFailureDetails(
  actionLabel: string,
  result: { message?: string; data?: Record<string, unknown> },
  fallbackPath?: string,
): PatchFailureDetails {
  const data = (result.data ?? {}) as {
    applied?: unknown;
    skipped?: unknown;
    conflicts?: unknown;
  };
  const applied = Array.isArray(data.applied) ? data.applied.filter((v): v is string => typeof v === "string") : [];
  const skipped = Array.isArray(data.skipped) ? data.skipped.filter((v): v is string => typeof v === "string") : [];
  const rawConflicts = Array.isArray(data.conflicts) ? data.conflicts : [];
  const conflicts: PatchFailureConflict[] = rawConflicts
    .map((entry) => {
      if (typeof entry === "string") return { path: entry, reason: result.message || "" };
      if (entry && typeof entry === "object") {
        const rec = entry as { path?: unknown; reason?: unknown };
        return {
          path: typeof rec.path === "string" ? rec.path : "",
          reason: typeof rec.reason === "string" ? rec.reason : "",
        };
      }
      return null;
    })
    .filter((entry): entry is PatchFailureConflict => Boolean(entry && (entry.path || entry.reason)));
  if (conflicts.length === 0 && (fallbackPath || result.message)) {
    conflicts.push({ path: fallbackPath || "", reason: result.message || "" });
  }
  return {
    actionLabel,
    message: result.message || "",
    applied,
    skipped,
    conflicts,
  };
}

function isFileWatchLimitMessage(message?: string | null): boolean {
  if (!message) return false;
  return /\b(?:ENOSPC|EMFILE|ENFILE)\b|watch(?:er)?\s*(?:limit|exhausted|degraded)|file\s*watch/i.test(message);
}

async function runWorkspaceGitInit(workspaceRoot: string): Promise<void> {
  const url = new URL("/api/workspace/git/delivery", apiBase());
  url.searchParams.set("workspace_root", workspaceRoot);
  appendWorkspaceOwner(url, workspaceRequestOwner());
  const response = await fetchWithTimeout(url.toString(), {
    method: "POST",
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({ action: "init" }),
  });
  if (!response.ok) {
    throw new Error(errorMessageFromResponseText(await response.text(), "Git init failed"));
  }
}

const PatchFailureDetailsDialog = ({
  details,
  workspaceRoot,
  onClose,
}: {
  details: PatchFailureDetails;
  workspaceRoot: string;
  onClose: () => void;
}) => {
  const { t: tr, locale } = useI18n();
  const isEn = locale === "en-US";
  const dialogRef = useRef<HTMLDivElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (active && active !== document.body && !dialogRef.current?.contains(active)) {
      previousFocusRef.current = active;
    }
  }, []);
  const closeAndRestoreFocus = () => {
    const active = document.activeElement;
    const hadFocus = Boolean(active && dialogRef.current?.contains(active));
    const restoreTarget = previousFocusRef.current;
    onClose();
    if (hadFocus && restoreTarget?.isConnected) {
      queueMicrotask(() => restoreTarget.focus({ preventScroll: true }));
    }
  };
  return (
    <div
      ref={dialogRef}
      tabIndex={-1}
      className="mc-diff-patch-failure-dialog"
      role="dialog"
      aria-modal="false"
      aria-label={isEn ? "Patch failure details" : "补丁失败详情"}
      data-testid="diff-patch-failure-dialog"
      onKeyDown={(event) => {
        if (event.key === "Escape" && !event.defaultPrevented && !isImeComposingEvent(event)) {
          event.preventDefault();
          event.stopPropagation();
          closeAndRestoreFocus();
        }
      }}
    >
      <div className="mc-diff-patch-failure-header">
        <strong>{details.actionLabel}: {isEn ? "Patch details" : "部分或全部更改失败"}</strong>
        <button type="button" onClick={closeAndRestoreFocus} aria-label={tr("关闭")}><X size={14} /></button>
      </div>
      {details.applied.length > 0 && (
        <div className="mc-diff-patch-failure-group">
          <div className="mc-diff-patch-failure-group-title is-applied">
            {isEn ? `Applied cleanly (${details.applied.length})` : `已干净应用 (${details.applied.length})`}
          </div>
          {details.applied.map((filePath) => (
            <button key={`applied:${filePath}`} type="button" className="mc-diff-patch-failure-link"
              onClick={() => openDiffSourceFile(filePath, workspaceRoot)}>{filePath}</button>
          ))}
        </div>
      )}
      {details.skipped.length > 0 && (
        <div className="mc-diff-patch-failure-group">
          <div className="mc-diff-patch-failure-group-title">
            {isEn ? `Skipped (${details.skipped.length})` : `已跳过 (${details.skipped.length})`}
          </div>
          {details.skipped.map((filePath) => (
            <div key={`skipped:${filePath}`} className="mc-diff-patch-failure-skipped">{filePath}</div>
          ))}
        </div>
      )}
      {details.conflicts.length > 0 && (
        <div className="mc-diff-patch-failure-group">
          <div className="mc-diff-patch-failure-group-title is-conflict">
            {isEn ? `Conflicts (${details.conflicts.length})` : `冲突 (${details.conflicts.length})`}
          </div>
          {details.conflicts.map((entry, idx) => (
            <div key={`conflict:${entry.path || idx}`} className="mc-diff-patch-failure-conflict">
              {entry.path ? (
                <button type="button" className="mc-diff-patch-failure-link"
                  onClick={() => openDiffSourceFile(entry.path, workspaceRoot)}>{entry.path}</button>
              ) : null}
              {entry.reason ? <div className="mc-diff-patch-failure-reason">{entry.reason}</div> : null}
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

const GitRepoInitEmptyState = ({
  workspaceRoot,
  onInitialized,
}: {
  workspaceRoot: string;
  onInitialized: () => void;
}) => {
  const { formatMessage } = useI18n();
  const [initializing, setInitializing] = useState(false);
  const handleInit = async () => {
    if (!workspaceRoot || initializing) return;
    setInitializing(true);
    try {
      await runWorkspaceGitInit(workspaceRoot);
      pushToast(formatMessage({ id: "codex.review.noDiff.gitInit.success" }), "success", 3000);
      onInitialized();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      pushToast(formatMessage({ id: "codex.review.noDiff.gitInit.error" }, { message }), "error", 5000);
    } finally {
      setInitializing(false);
    }
  };
  return (
    <div className="mc-diff-git-init-card" data-testid="diff-git-init-card">
      <div className="mc-diff-git-init-title">{formatMessage({ id: "codex.review.noDiff.gitRepoRequired.title" })}</div>
      <div className="mc-diff-git-init-desc">
        {formatMessage({ id: "codex.review.noDiff.gitRepoRequired.description" })}
      </div>
      {workspaceRoot && (
        <button
          type="button"
          className="mc-diff-git-init-btn"
          disabled={initializing}
          onClick={() => void handleInit()}
        >
          {initializing
            ? formatMessage({ id: "codex.review.noDiff.gitInit.creating" })
            : formatMessage({ id: "codex.review.noDiff.gitInit.createRepository" })}
        </button>
      )}
    </div>
  );
};

export function isSingleFileDiffTooLarge(
  patch?: string | null,
  additions?: number | null,
  deletions?: number | null,
  parsedLineCount?: number,
): boolean {
  if ((parsedLineCount ?? 0) > SINGLE_FILE_DIFF_LINE_LIMIT) return true;
  if (((additions ?? 0) + (deletions ?? 0)) > SINGLE_FILE_DIFF_LINE_LIMIT) return true;
  if ((patch?.length ?? 0) > SINGLE_FILE_DIFF_BYTE_LIMIT) return true;
  return false;
}

async function confirmDiffRevert(
  tr: ReturnType<typeof useI18n>["t"],
  locale: string,
  path?: string,
  hunk?: { hunkIndex: number; hunkHeader: string },
): Promise<boolean> {
  if (readSkipDiffRevertConfirm()) return true;
  const isEn = locale === "en-US";
  const body = hunk
    ? tr("确定放弃 {v0} 的此修改块吗？此操作无法撤销。", { v0: path! })
    : path
      ? tr("确定放弃 {v0} 的本地更改吗？此操作无法撤销。", { v0: path })
      : tr("确定放弃此范围内的全部更改吗？此操作无法撤销。");
  const skipNext = { current: false };
  const { showConfirm } = await import("../overlays/DialogService");
  const confirmed = await showConfirm({
    title: tr("放弃更改"),
    message: body,
    preview: (
      <label className="mc-diff-revert-skip-label">
        <input
          type="checkbox"
          onChange={(event) => { skipNext.current = event.target.checked; }}
        />
        <span>{isEn ? "Don't ask again" : "不再询问"}</span>
      </label>
    ),
    confirmLabel: tr("放弃"),
    cancelLabel: tr("取消"),
    danger: true,
  });
  if (confirmed && skipNext.current) {
    setSkipDiffRevertConfirm(true);
  }
  return confirmed;
}

export const DiffPanel = ({ readerOwnerId }: { readerOwnerId?: string } = {}) => {
  const request = useAppStore(state => state.gitReviewRequest);
  const diffReview = useAppStore(state => state.diffReview);
  const conversationId = useAppStore(state => state.conversationId);
  const workspaceRoot = useAppStore(state => state.workingDirectory);
  const draftId = useAppStore(state => state.activeConversationDraftId);
  const workbenchOwner = changesWorkbenchOwner(conversationId, draftId, workspaceRoot);
  const fileRequest = useMemo(() => activeFileWorkspaceChangesRequest({ conversationId, workingDirectory: workspaceRoot,
    activeConversationDraftId: draftId, gitReviewRequest: request }), [conversationId, draftId, workspaceRoot, request]);
  const prReviewActive = Boolean(diffReview?.requestId.startsWith("pr-review:"));
  if (fileRequest && !prReviewActive) return <FileWorkspaceChanges key={standaloneChangesRoute(workbenchOwner, fileRequest.fileOwner, fileRequest.workspaceRoot)}
    owner={fileRequest.fileOwner} request={fileRequest} workbenchOwner={workbenchOwner} readerOwnerId={readerOwnerId} />;
  return <ConversationDiffPanel readerOwnerId={readerOwnerId} />;
};

const ConversationDiffPanel = ({ readerOwnerId }: { readerOwnerId?: string } = {}) => {
  const localReaderId = useId();
  const readerId = readerOwnerId ?? localReaderId;
  useEffect(() => () => { if (readerOwnerId === undefined) clearDiffReaderDrafts(readerId); }, [readerOwnerId, readerId]);
  const { t: tr, locale, formatMessage } = useI18n();
  const { palette, variant } = useDiffPalette();
  const { preferences } = useDesktopPreferences();
  const { targets } = useDesktopPreferenceTargets();
  const { latestReviewInput, diffReview, displayedReview, historySources, historyTurn, comparison, files,
    reviewSelection, setReviewSelection, selection, activeScope, setActiveScope, visibleScope, gitBasedReviewEnabled,
    conversationId, workspaceRoot, ownerKey, owner: projectionOwner } = useConversationReviewProjection();
  const gitChanges = useAppStore(s => s.gitChanges);
  const pendingSwitch = useAppStore(s => s.pendingConversationSwitchId);
  const pendingCreate = useAppStore(s => s.pendingConversationCreateId);
  const gitReviewRequest = useAppStore(s => s.gitReviewRequest);
  const requestGitComparison = useAppStore(s => s.requestGitComparison);
  const setSelection = (value: GitReviewSelection | ((current: GitReviewSelection) => GitReviewSelection)) =>
    setReviewSelection(typeof value === "function" ? value(selection) : value);
  const [scopeMenuOpen, setScopeMenuOpen] = useState(false);
  const [menuNow, setMenuNow] = useState(() => new Date());
  useEffect(() => {
    if (!scopeMenuOpen) return;
    setMenuNow(new Date());
    const timer = window.setInterval(() => setMenuNow(new Date()), 60_000);
    return () => window.clearInterval(timer);
  }, [scopeMenuOpen]);
  const scopeButton = useRef<HTMLButtonElement>(null);
  const [diffViewMode, setDiffViewMode] = useState<DiffViewMode>(() => JSON.parse(localStorage.getItem("editorDiffViewMode") ?? '"auto"'));
  useEffect(() => { localStorage.setItem("editorDiffViewMode", JSON.stringify(diffViewMode)); }, [diffViewMode]);
  const [wrap, setWrap] = useDiffViewPreference("wrap");
  const [filesVisible, setFilesVisible] = useDiffViewPreference("filesVisible");
  const [hideWhitespace] = useDiffViewPreference("hideWhitespace");
  const [filterGeneratedFiles, setFilterGeneratedFiles] = useDiffViewPreference("filterGeneratedFiles");
  const [fileWatchLimited, setFileWatchLimited] = useState(false);
  useEffect(() => { setFileWatchLimited(false); }, [ownerKey]);
  useEffect(() => {
    const onWatchLimited = (event: Event) => {
      const detail = (event as CustomEvent<{ limited?: boolean; workspaceRoot?: string }>).detail;
      if (detail?.workspaceRoot && workspaceRoot && !workspaceRootsEqual(detail.workspaceRoot, workspaceRoot)) return;
      setFileWatchLimited(detail?.limited !== false);
    };
    window.addEventListener("workspace:file-watch-limited", onWatchLimited);
    return () => window.removeEventListener("workspace:file-watch-limited", onWatchLimited);
  }, [workspaceRoot]);
  const watchLimitedActive = fileWatchLimited || isFileWatchLimitMessage(comparison?.error);
  const untrackedPathSet = useMemo(() => new Set(gitChanges.untracked ?? []), [gitChanges.untracked]);
  const untrackedCount = visibleScope === "git" ? untrackedPathSet.size : 0;
  const omitUntrackedActive = visibleScope === "git" && untrackedCount > UNTRACKED_OMIT_THRESHOLD;
  const { visibleFiles, generatedHiddenCount, omittedUntrackedCount } = useMemo(() => {
    let generatedHidden = 0;
    let omittedUntracked = 0;
    const kept = files.filter((file) => {
      if (omitUntrackedActive && untrackedPathSet.has(file.path)) {
        omittedUntracked += 1;
        return false;
      }
      if (filterGeneratedFiles && isGeneratedDiffFile(file.path)) {
        generatedHidden += 1;
        return false;
      }
      return true;
    });
    return { visibleFiles: kept, generatedHiddenCount: generatedHidden, omittedUntrackedCount: omittedUntracked };
  }, [files, omitUntrackedActive, untrackedPathSet, filterGeneratedFiles]);
  const root = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width));
    observer.observe(root.current!); return () => observer.disconnect();
  }, []);
  const [optionsState, setOptionsState] = useState<{ key: string; owner: string; data?: GitReviewOptions; error?: string }>();
  const [refresh, setRefresh] = useState(0);
  const optionsKey = JSON.stringify([conversationId, workspaceRoot, selection.baseBranch, refresh]);
  const options = optionsState?.key === optionsKey ? optionsState.data : undefined;
  const branchOptions = optionsState?.owner === ownerKey ? optionsState.data : undefined;
  useEffect(() => {
    if (!gitBasedReviewEnabled || (activeScope !== "git" && !scopeMenuOpen) || !conversationId || !workspaceRoot || pendingSwitch || pendingCreate) return;
    let current = true;
    readGitReviewOptions(conversationId, workspaceRoot, selection.baseBranch).then(data => {
      if (current) setOptionsState({ key: optionsKey, owner: ownerKey, data });
    }, error => { if (current) setOptionsState({ key: optionsKey, owner: ownerKey, error: error.message }); });
    return () => { current = false; };
  }, [optionsKey, gitBasedReviewEnabled, activeScope, scopeMenuOpen, pendingSwitch, pendingCreate]);
  useEffect(() => {
    if (!gitBasedReviewEnabled || activeScope !== "git" || pendingSwitch || pendingCreate || selection.source === "commit" && !selection.commitSha) return;
    requestGitComparison(selection);
  }, [gitBasedReviewEnabled, activeScope, selection.source, selection.baseBranch, selection.commitSha, conversationId, workspaceRoot, pendingSwitch, pendingCreate, hideWhitespace]);
  useEffect(() => {
    const onOpenCommit = () => {
      setReviewSelection((current) => ({ ...current, source: "uncommitted", commitSha: undefined }), true);
      useAppStore.getState().requestGitChanges();
    };
    window.addEventListener("git:open-commit", onOpenCommit);
    return () => window.removeEventListener("git:open-commit", onOpenCommit);
  }, [setReviewSelection]);
  useEffect(() => {
    if (reviewSelection.source === "commit" && (!reviewSelection.commitSha
      || options && !options.commits.some(commit => commit.sha === reviewSelection.commitSha))) {
      setReviewSelection(current => ({ ...current, source: "branch", commitSha: undefined }));
    }
  }, [reviewSelection.source, reviewSelection.commitSha, options]);
  useEffect(() => {
    if (diffReview || !conversationId || !latestReviewInput?.codeReview) return;
    const scope = latestReviewInput.codeReview;
    let active = true;
    prepareCodeReview(conversationId, scope.cwd, scope.mode, scope.baseBranch, scope.mergeBaseSha, undefined, useAppStore.getState().workbenchPreferences.codeReviewLocalInstructions)
      .then(prepared => { if (active) publishCodeReview(prepared, conversationId, latestReviewInput.id); })
      .catch(error => { if (active) useAppStore.getState().setDiffReviewState({
        requestId: `code-review:${latestReviewInput.id}`, conversationId, workspaceRoot: scope.gitRoot, codeReview: scope,
        mode: "view", status: "error", error: error.message, diff: "", files: [], fileDecisions: {},
      }); });
    return () => { active = false; };
  }, [conversationId, latestReviewInput?.id, diffReview?.requestId]);
  const totals = useMemo(() => {
    const entries: { patch?: string | null; additions?: number | null; deletions?: number | null }[] = visibleScope === "review"
      ? diffReview?.files.length ? diffReview.files : [{ patch: diffReview?.diff }]
      : visibleScope === "history" ? historyTurn?.files.flatMap<{ patch?: string; additions?: number; deletions?: number }>(file => file.revisions.length
        ? file.revisions.map(revision => ({ patch: revision.diff })) : [{ additions: file.additions, deletions: file.deletions }]) ?? []
        : comparison?.files ?? [];
    return entries.reduce((sum, file) => {
      const lines = parseUnifiedDiff(file.patch ?? "");
      sum.plus += file.additions ?? lines.filter(line => line.kind === "add").length;
      sum.minus += file.deletions ?? lines.filter(line => line.kind === "del").length;
      return sum;
    }, { plus: 0, minus: 0 });
  }, [visibleScope, diffReview, historyTurn, comparison]);
  const expansion = useReviewExpansion(conversationId ?? readerId);
  const deletedPaths = new Set(visibleScope === "git" ? comparison?.files.filter(file => file.status === "D").map(file => file.path)
    : visibleScope === "history" ? historyTurn?.files.filter(file => patchDeletesFile(file.revisions.at(-1)?.diff ?? "")).map(file => file.path)
      : diffReview?.files.filter(file => patchDeletesFile(file.patch ?? "")).map(file => file.path));
  const [jump, setJump] = useState<{ path: string; nonce: number } | null>(null);
  const activePath = expansion.state.activePath;
  const setActivePath = expansion.setActivePath;
  const activeFilePath = visibleFiles.some(file => file.path === activePath) ? activePath : visibleFiles[0]?.path;
  const diffBytes = useMemo(() => {
    const patches = visibleScope === "git" ? comparison?.files.map(file => file.patch ?? "") ?? []
      : visibleScope === "history" ? historyTurn?.files.flatMap(file => file.revisions.map(revision => revision.diff)) ?? []
        : diffReview?.files.length ? diffReview.files.map(file => file.patch ?? "") : [diffReview?.diff ?? ""];
    return patches.reduce((sum, patch) => sum + new TextEncoder().encode(patch).length, 0);
  }, [visibleScope, comparison, historyTurn, diffReview]);
  const singleFile = reviewNeedsSingleFile(files.length, totals.plus + totals.minus, diffBytes);
  const [jumpAnchor, setJumpAnchor] = useState<HTMLElement | null>(null);
  useEffect(() => { setJumpAnchor(null); setScopeMenuOpen(false); }, [ownerKey]);
  const scopeKey = buildReviewViewedScopeKey({
    hostId: runtime()?.remoteHost?.id ?? projectionOwner.environmentId ?? "",
    owner: ownerKey,
    scope: visibleScope,
    source: visibleScope === "git" ? selection.source : undefined,
    baseBranch: visibleScope === "git" ? selection.baseBranch : undefined,
    commitSha: visibleScope === "git" ? selection.commitSha : undefined,
    targetId: visibleScope === "review" ? diffReview?.requestId : visibleScope === "history" ? historyTurn?.id : undefined,
  });
  const viewedTargets = useMemo<ReviewViewedFile[]>(() => files.map((file) => {
    if (visibleScope === "git") {
      const match = comparison?.files.find((item) => item.path === file.path);
      return {
        path: file.path,
        oldPath: match?.oldPath,
        status: match?.status,
        additions: match?.additions ?? file.additions,
        deletions: match?.deletions ?? file.deletions,
        patch: match?.patch,
        revision: match?.revision,
        oldOid: match?.oldOid,
        newOid: match?.newOid,
      };
    }
    if (visibleScope === "review") {
      const match = diffReview?.files.find((item) => item.path === file.path);
      return { path: file.path, additions: file.additions, deletions: file.deletions, patch: match?.patch ?? (diffReview?.files.length ? "" : diffReview?.diff) };
    }
    const match = historyTurn?.files.find((item) => item.path === file.path);
    return { path: file.path, additions: match?.additions ?? file.additions, deletions: match?.deletions ?? file.deletions, patch: match?.revisions.map((rev) => rev.diff).join("\n") };
  }), [files, visibleScope, comparison, diffReview, historyTurn]);
  const reviewViewed = useReviewViewed(scopeKey, viewedTargets);
  const openPaths = new Set(files.filter(file => expansion.state.overrides.get(file.path)
    ?? (expansion.state.expanded && !deletedPaths.has(file.path) && !reviewViewed.isViewed(file.path))).map(file => file.path));
  const toggleFileViewed = (path: string) => {
    const next = reviewViewed.toggleViewed(path);
    expansion.setFileOpen(path, !next);
  };
  useLayoutEffect(() => { setJump(null); }, [ownerKey]);
  const jumpToFile = (path: string) => {
    expansion.setFileOpen(path, true); setActivePath(path);
    setJump(value => ({ path, nonce: (value?.nonce ?? 0) + 1 }));
  };
  useEffect(() => {
    if (diffReview?.selectedPath && visibleScope === "review") jumpToFile(diffReview.selectedPath);
  }, [diffReview?.selectedPath, diffReview?.requestId, visibleScope]);
  useEffect(() => {
    if (!gitReviewRequest || !workspaceRootsEqual(gitReviewRequest.workspaceRoot, workspaceRoot) || gitReviewRequest.conversationId !== conversationId) return;
    if (gitBasedReviewEnabled) {
      setSelection({ source: gitReviewRequest.source ?? (gitReviewRequest.section === "staged" ? "staged" : "unstaged"), baseBranch: gitReviewRequest.baseBranch });
      setActiveScope("git");
    }
    if (gitReviewRequest.path) {
      expansion.focusFile(gitReviewRequest.path);
      setJump(value => ({ path: gitReviewRequest.path, nonce: (value?.nonce ?? 0) + 1 }));
    }
  }, [gitReviewRequest, conversationId, workspaceRoot, gitBasedReviewEnabled]);
  const chooseSource = (source: GitDiffSource | "last-turn", commitSha?: string) => {
    if (!gitBasedReviewEnabled && source !== "last-turn") {
      setActiveScope("history");
      setReviewSelection(current => ({ ...current, source: "last-turn" }), true);
      return;
    }
    setActiveScope(source === "last-turn" ? "history" : "git");
    setReviewSelection(current => ({ source, baseBranch: current.baseBranch, commitSha: source === "commit" ? commitSha : current.commitSha }), true);
  };
  const activeComparisonId = visibleScope === "review"
    ? diffReview?.requestId
    : visibleScope === "git"
      ? comparison?.snapshot?.generation
      : historyTurn?.id;
  const locatorFiles = useMemo<ReadonlyArray<{ path: string; oldPath?: string; previousPath?: string; patch?: string | null }>>(() => {
    if (visibleScope === "review") return diffReview?.files ?? [];
    if (visibleScope === "git") return comparison?.files ?? [];
    return historyTurn?.files.map((file) => ({ path: file.path, patch: file.revisions.at(-1)?.diff })) ?? [];
  }, [visibleScope, diffReview?.files, comparison?.files, historyTurn?.files]);
  const deepLinkTarget = useReviewDeepLinkLocator({
    rootRef: root,
    files: locatorFiles,
    workspaceRoot,
    activeComparisonId,
    allowPrHydration: true,
    onFocusFile: (targetPath, hasLineTarget) => {
      expansion.focusFile(targetPath);
      setActivePath(targetPath);
      if (!hasLineTarget) {
        setJump((value) => ({ path: targetPath, nonce: (value?.nonce ?? 0) + 1 }));
      }
    },
    onSelectDiffFilter: (filter) => {
      chooseSource(filter);
    },
    onSelectReviewScope: () => {
      setActiveScope("review");
    },
  });
  const label = visibleScope === "review" ? tr(diffReview?.mode === "view" ? "当前修改" : "待审阅")
    : visibleScope === "history" ? tr("上一轮") : selection.source === "commit"
      ? (locale === "zh-CN" ? "提交" : "Commit") : tr(sourceLabels[selection.source]);
  const selectedCommit = visibleScope === "git" && selection.source === "commit" ? options?.commits.find(commit => commit.sha === selection.commitSha) : undefined;
  const allExpanded = expansion.state.expanded;
  return <DiffReaderOwnerContext.Provider value={readerId}>
    <DiffOpenPreferencesContext.Provider value={{ preferences, targets }}>
    <ChangesNavigationContext.Provider value={{ openPaths, setFileOpen: expansion.setFileOpen, jump, onActivate: setActivePath, visiblePath: singleFile ? activeFilePath ?? undefined : undefined, viewed: { isViewed: reviewViewed.isViewed, toggleViewed: toggleFileViewed }, deepLinkTarget, comparisonId: activeComparisonId }}>
    <div ref={root} className="mc-diff-panel h-full flex flex-col min-h-0" data-diff-palette={palette ? "textmate" : "native"} style={diffPaletteStyle(palette, variant)}>
      <div className="mc-diff-toolbar flex items-center gap-2 px-2 shrink-0" style={diffToolbarStyle}>
        {diffReview?.previewReturnTarget && diffReview.conversationId === conversationId && diffReview.previewReturnTarget.conversationId === conversationId &&
          <button type="button" className="mc-diff-return-preview" title={diffReview.previewReturnTarget.url} onClick={() => {
            const target = diffReview.previewReturnTarget!;
            if (target.tab === "browser" && target.targetId && target.url) returnToBrowserPage({ conversationId: target.conversationId, targetId: target.targetId, url: target.url });
            else useAppStore.getState().setRightStackTab(target.tab);
          }}><ArrowLeft size={14} />{tr("返回预览")}</button>}
        <div className="mc-diff-leading-controls">
        <div className="mc-diff-scope-selector relative inline-flex items-center gap-1.5 min-w-0">
          <button ref={scopeButton} type="button" className="mc-diff-scope-trigger" style={scopeTriggerStyle}
            aria-label={tr("Diff 来源：{v0}{v1}", { v0: label, v1: files.length ? ` ${files.length}` : "" })}
            aria-haspopup="menu" aria-expanded={scopeMenuOpen} onClick={() => setScopeMenuOpen(open => !open)}>
            <span className="truncate">{label}</span><ChevronDown size={14} />
          </button>
          {scopeMenuOpen && <ContextMenu anchor={scopeButton.current!} returnFocusTo={scopeButton.current!} position={{ x: 0, y: 0 }}
            ariaLabel={tr("Diff 来源")} onClose={() => setScopeMenuOpen(false)} items={[
              ...diffReview ? [{ label: tr(diffReview.mode === "view" ? "当前修改" : "待审阅"), checked: visibleScope === "review", checkType: "radio" as const, onClick: () => setActiveScope("review") }] : [],
              { label: tr("上一轮"), checked: visibleScope === "history", checkType: "radio", onClick: () => chooseSource("last-turn") },
              ...(["uncommitted", "unstaged", "staged"] as const).map(source => ({ label: tr(sourceLabels[source]),
                disabled: !gitBasedReviewEnabled,
                tooltip: !gitBasedReviewEnabled ? formatMessage({ id: "codex.review.source.gitBasedReviewDisabled" }) : undefined,
                checked: visibleScope === "git" && selection.source === source, checkType: "radio" as const, onClick: () => chooseSource(source) })),
              !gitBasedReviewEnabled
                ? { label: locale === "zh-CN" ? "已提交" : "Commits", disabled: true, tooltip: formatMessage({ id: "codex.review.source.gitBasedReviewDisabled" }) }
                : { label: locale === "zh-CN" ? "已提交" : "Commits", submenuMaxHeight: 320, submenu: options?.commits.length ? options.commits.map(commit => ({
                  label: commit.subject, rightIcon: <span className="mc-diff-commit-age">{compactCommitTime(commit.committedAt, menuNow, locale)}<span>{locale === "zh-CN" ? "前" : "ago"}</span></span>, tooltip: commit.message,
                  checked: visibleScope === "git" && selection.source === "commit" && selection.commitSha === commit.sha,
                  checkType: "radio" as const, onClick: () => chooseSource("commit", commit.sha),
                })) : optionsState?.key === optionsKey && optionsState.error ? [
                  { label: tr("无法加载提交"), disabled: true }, { label: tr("重试"), onClick: () => setRefresh(value => value + 1) },
                ] : [{ label: options ? tr("分支上没有提交") : tr("正在加载提交…"), disabled: true }] },
              { label: tr(sourceLabels.branch), disabled: !gitBasedReviewEnabled, tooltip: !gitBasedReviewEnabled ? formatMessage({ id: "codex.review.source.gitBasedReviewDisabled" }) : undefined,
                checked: visibleScope === "git" && selection.source === "branch", checkType: "radio", onClick: () => chooseSource("branch") },
            ]} />}
          <span className="mc-diff-total-counts"><span>+{totals.plus}</span><span>-{totals.minus}</span></span>
          {reviewViewed.viewedCount > 0 && (
            <button type="button" className="mc-diff-viewed-progress" title={tr("重置已查看状态")}
              onClick={reviewViewed.clearViewed}>
              {tr("已查看 {v0}/{v1}", { v0: reviewViewed.viewedCount, v1: reviewViewed.totalCount })}
            </button>
          )}
        </div>
        {visibleScope === "git" && selection.source === "branch" && <ChangesBranchComparison currentBranch={branchOptions?.current_branch} defaultTargetBranch={branchOptions?.default_base_branch}
          targetBranch={selection.baseBranch} branches={branchOptions?.branches} loading={!branchOptions && !(optionsState?.key === optionsKey && optionsState.error)}
          error={optionsState?.key === optionsKey ? optionsState.error : undefined} onRetry={() => setRefresh(value => value + 1)}
          onSelectBranch={baseBranch => setSelection(current => ({ ...current, baseBranch }))} />}
        </div>
        <ChangesToolbarActions width={width} mode={diffViewMode} onModeChange={setDiffViewMode} wrap={wrap} onWrapChange={setWrap}
          onCopyGitApplyCommand={visibleScope === "git" && conversationId && workspaceRoot ? () => {
            void copyGitApplyCommand(conversationId, workspaceRoot, selection, formatMessage({ id: "codex.review.copyGitApplyCommand.toast" }))
              .catch(() => pushToast(formatMessage({ id: "codex.review.copyGitApplyCommand.patchError" }), "error"));
          } : undefined}
          copyGitApplyDisabled={Boolean(pendingSwitch || pendingCreate || selection.source === "commit" && !selection.commitSha)}
          allExpanded={allExpanded} onToggleAll={() => expansion.setExpanded(!allExpanded)}
          onRefresh={visibleScope === "git" ? () => { requestGitComparison(selection); setRefresh(value => value + 1); } : undefined}
          refreshing={visibleScope === "git" && comparison?.loading} refreshDisabled={Boolean(pendingSwitch || pendingCreate || selection.source === "commit" && !selection.commitSha)}
          filesVisible={filesVisible} onToggleFiles={() => setFilesVisible(!filesVisible)} onJumpToFile={(anchor) => setJumpAnchor((current) => (current === anchor ? null : anchor))} jumpOpen={jumpAnchor !== null} />
      </div>
      {selectedCommit && <div className="mc-diff-selected-commit" aria-label={tr("选中的提交")} title={selectedCommit.message}>{selectedCommit.subject}</div>}
      <div className="mc-changes-content flex flex-1 min-h-0 overflow-hidden">
        <div className="flex flex-col flex-1 min-w-0 min-h-0 overflow-hidden">
          {watchLimitedActive && (
            <div className="mc-diff-safety-banner" role="status" data-testid="diff-file-watch-limited-banner">
              <div className="mc-diff-safety-banner-copy">
                <AlertTriangle size={15} aria-hidden="true" />
                <span>{formatMessage({ id: "codex.review.fileWatchLimited.message" })}</span>
              </div>
              <div className="mc-diff-safety-banner-actions">
                <button type="button" className="mc-diff-banner-btn" onClick={() => { requestGitComparison(selection); setRefresh(value => value + 1); }}>
                  <RefreshCw size={13} aria-hidden="true" />
                  <span>{formatMessage({ id: "codex.review.fileWatchLimited.refresh" })}</span>
                </button>
              </div>
            </div>
          )}
          {omitUntrackedActive && (
            <div className="mc-diff-safety-banner" role="note" data-testid="diff-untracked-omitted-banner">
              <div className="mc-diff-safety-banner-copy">
                <Info size={15} aria-hidden="true" />
                <span>
                  <strong>{formatMessage({ id: "codex.review.untrackedFilesOmitted.title" })}</strong>{" "}
                  {formatMessage({ id: "codex.review.untrackedFilesOmitted.content" }, { count: omittedUntrackedCount || untrackedCount })}
                </span>
              </div>
              <div className="mc-diff-safety-banner-actions">
                <button type="button" className="mc-diff-banner-btn" onClick={() => {
                  void copyText('cd "$(git rev-parse --show-toplevel)" && git clean -d --interactive', "git clean", formatMessage({ id: "codex.review.untrackedFilesOmitted.copyCleanupCommand.toast" }));
                }}>
                  <Copy size={13} aria-hidden="true" />
                  <span>{formatMessage({ id: "codex.review.untrackedFilesOmitted.copyCleanupCommand" })}</span>
                </button>
                <button type="button" className="mc-diff-banner-btn" onClick={() => { requestGitComparison(selection); setRefresh(value => value + 1); }}>
                  {formatMessage({ id: "codex.review.untrackedFilesOmitted.refresh" })}
                </button>
              </div>
            </div>
          )}
          {filterGeneratedFiles && generatedHiddenCount > 0 && (
            <div className="mc-diff-safety-banner is-subtle" role="status" data-testid="diff-generated-filtered-banner">
              <div className="mc-diff-safety-banner-copy">
                <Info size={14} aria-hidden="true" />
                <span>
                  {locale === "en-US"
                    ? `${generatedHiddenCount} generated file(s) filtered.`
                    : `已隐藏 ${generatedHiddenCount} 个自动生成文件。`}
                </span>
              </div>
              <div className="mc-diff-safety-banner-actions">
                <button type="button" className="mc-diff-banner-btn" onClick={() => setFilterGeneratedFiles(false)}>
                  {locale === "en-US" ? "Show generated files" : "显示全部"}
                </button>
              </div>
            </div>
          )}
          {singleFile && <div className="mc-diff-large-banner" role="note">
            <div><Info size={16} /><span>{tr("此差异较大，每次仅显示一个文件")}</span></div>
            <div className="mc-diff-large-banner-actions">
              {activeFilePath && (
                <button
                  type="button"
                  className="mc-diff-open-editor-btn"
                  onClick={() => openDiffSourceFile(activeFilePath, workspaceRoot)}
                >
                  {locale === "en-US" ? "Open in editor" : "在编辑器中打开"}
                </button>
              )}
              <button type="button" aria-label={tr("上一个文件")} disabled={!activeFilePath || visibleFiles.findIndex(file => file.path === activeFilePath) === 0}
                onClick={() => jumpToFile(visibleFiles[visibleFiles.findIndex(file => file.path === activeFilePath) - 1].path)}><ChevronLeft size={16} /></button>
              <button type="button" aria-label={tr("下一个文件")} disabled={!activeFilePath || visibleFiles.findIndex(file => file.path === activeFilePath) === visibleFiles.length - 1}
                onClick={() => jumpToFile(visibleFiles[visibleFiles.findIndex(file => file.path === activeFilePath) + 1].path)}><ChevronRight size={16} /></button>
            </div>
          </div>}
          <DiffReviewBatchBar conversationId={conversationId} workspaceRoot={workspaceRoot} />
          <div className="flex-1 min-h-0 overflow-hidden">
          {visibleScope === "review" && <ReviewTab diffReview={displayedReview} viewMode={diffViewMode} />}
          {visibleScope === "history" && <HistoryTab turn={historyTurn} turnNumber={historySources.length} viewMode={diffViewMode} />}
          {visibleScope === "git" && <GitChangesTab key={ownerKey} comparison={comparison} selection={selection} viewMode={diffViewMode}
            filterGeneratedFiles={filterGeneratedFiles} omitUntrackedActive={omitUntrackedActive} untrackedPathSet={untrackedPathSet}
            onRetry={() => { requestGitComparison(selection); setRefresh(value => value + 1); }}
            onGitInitialized={() => {
              useAppStore.getState().requestGitChanges();
              useAppStore.getState().invalidateGitOverview(workspaceRoot);
              requestGitComparison(selection);
              setRefresh(value => value + 1);
            }} />}
          </div>
        </div>
        <ChangedFilesTree
          open={filesVisible}
          entries={visibleFiles}
          activePath={activeFilePath}
          parentWidth={width}
          onSelect={jumpToFile}
          onClose={() => setFilesVisible(false)}
          workspaceRoot={workspaceRoot || undefined}
          fileOwner={projectionOwner}
          refreshVersion={refresh}
          onOpenWorkspaceFile={(filePath) => openDiffSourceFile(filePath, workspaceRoot)}
          filterGeneratedFiles={filterGeneratedFiles}
          onToggleFilterGeneratedFiles={() => setFilterGeneratedFiles(!filterGeneratedFiles)}
          generatedHiddenCount={generatedHiddenCount}
        />
      </div>
      {jumpAnchor && <ChangesFileJump anchor={jumpAnchor} entries={visibleFiles} activePath={activeFilePath}
        onSelect={path => { jumpToFile(path); setJumpAnchor(null); }} onClose={() => setJumpAnchor(null)} />}
    </div>
    </ChangesNavigationContext.Provider>
    </DiffOpenPreferencesContext.Provider>
  </DiffReaderOwnerContext.Provider>;
};

const FileWorkspaceChanges = ({ owner, request, workbenchOwner, readerOwnerId }: { owner: WorkspaceFileOwner; request: GitReviewRequest; workbenchOwner: string; readerOwnerId?: string }) => {
  const comparisonRoot = request.workspaceRoot;
  const { t: tr, locale, formatMessage } = useI18n();
  const { palette, variant } = useDiffPalette();
  const { preferences } = useDesktopPreferences();
  const { targets } = useDesktopPreferenceTargets();
  const connected = useAppStore(state => state.isConnected && !state.pendingConversationSwitchId && !state.pendingConversationCreateId);
  const version = useAppStore(state => state.fileTreeVersion);
  const localReaderId = useId();
  const readerId = readerOwnerId ?? localReaderId;
  useEffect(() => () => { if (readerOwnerId === undefined) clearDiffReaderDrafts(readerId); }, [readerOwnerId, readerId]);
  const route = standaloneChangesRoute(workbenchOwner, owner, comparisonRoot);
  const [savedSelection, updateSelection] = useGitReviewSelection(route, comparisonRoot);
  const selection = fileWorkspaceReviewSelection(route, request, savedSelection);
  const setSelection = (next: GitReviewSelection | ((current: GitReviewSelection) => GitReviewSelection), explicitSource = false) =>
    updateSelection(typeof next === "function" ? next(selection) : next, explicitSource);
  const [refresh, setRefresh] = useState(0);
  const [optionsState, setOptionsState] = useState<{ key: string; data?: GitReviewOptions; error?: string }>();
  const optionsKey = JSON.stringify([route, selection.baseBranch, refresh, version]);
  const options = optionsState?.key === optionsKey ? optionsState.data : undefined;
  useEffect(() => {
    if (!connected) return;
    const operation = new AbortController();
    void readFileWorkspaceBranches(owner, operation.signal, selection.baseBranch, comparisonRoot).then(data => {
      if (!operation.signal.aborted) setOptionsState({ key: optionsKey, data });
    }, error => { if (!operation.signal.aborted) setOptionsState({ key: optionsKey, error: error.message }); });
    return () => operation.abort();
  }, [owner, connected, optionsKey]);
  const [hideWhitespace] = useDiffViewPreference("hideWhitespace");
  const [comparisonState, setComparisonState] = useState<{ key: string; data?: FileWorkspaceComparison; error?: string }>();
  const [lastValidComparison, setLastValidComparison] = useState<{ scope: string; data: FileWorkspaceComparison } | null>(null);
  const comparisonScopeKey = JSON.stringify([route, selection, hideWhitespace]);
  const comparisonKey = JSON.stringify([route, selection, refresh, version, hideWhitespace]);
  const currentComparison = comparisonState?.key === comparisonKey ? comparisonState.data : undefined;
  const comparisonError = comparisonState?.key === comparisonKey ? comparisonState.error : undefined;
  const staleComparison = comparisonError && lastValidComparison?.scope === comparisonScopeKey ? lastValidComparison.data : undefined;
  const comparison = currentComparison ?? staleComparison;
  const loading = connected && !currentComparison && !comparisonError && !(selection.source === "commit" && !selection.commitSha);
  useEffect(() => {
    if (!connected || selection.source === "commit" && !selection.commitSha) return;
    const operation = new AbortController();
    void readFileWorkspaceChanges(owner, selection, hideWhitespace, operation.signal, comparisonRoot).then(data => {
      if (!operation.signal.aborted) {
        setComparisonState({ key: comparisonKey, data });
        setLastValidComparison({ scope: comparisonScopeKey, data });
        publishFileWorkspaceReviewProjection(route, owner, comparisonRoot, selection, data.files);
      }
    }, error => { if (!operation.signal.aborted) setComparisonState({ key: comparisonKey, error: error.message }); });
    return () => operation.abort();
  }, [owner, connected, comparisonKey]);
  const expansion = useReviewExpansion(route);
  const [jump, setJump] = useState<{ path: string; nonce: number } | null>(() =>
    expansion.state.activePath ? { path: expansion.state.activePath, nonce: 0 } : null);
  const jumpToFile = (path: string) => {
    expansion.setFileOpen(path, true); expansion.setActivePath(path);
    setJump(value => ({ path, nonce: (value?.nonce ?? 0) + 1 }));
  };
  useEffect(() => {
    if (!consumeStandaloneChangesRequest(route, request.id)) return;
    setSelection(selection);
    if (request.path) jumpToFile(request.path);
  }, [route, request.id]);
  const [filterGeneratedFiles, setFilterGeneratedFiles] = useDiffViewPreference("filterGeneratedFiles");
  const rawFiles = comparison?.files ?? NO_CHANGE_FILES;
  const { files, generatedHiddenCount } = useMemo(() => {
    if (!filterGeneratedFiles) return { files: rawFiles, generatedHiddenCount: 0 };
    let hidden = 0;
    const kept = rawFiles.filter((file) => {
      if (isGeneratedDiffFile(file.path)) {
        hidden += 1;
        return false;
      }
      return true;
    });
    return { files: kept, generatedHiddenCount: hidden };
  }, [rawFiles, filterGeneratedFiles]);
  const [patchFailure, setPatchFailure] = useState<PatchFailureDetails | null>(null);
  const viewedScopeKey = buildReviewViewedScopeKey({
    hostId: runtime()?.remoteHost?.id ?? owner.environmentId ?? "",
    owner: route,
    scope: "git",
    source: selection.source,
    baseBranch: selection.baseBranch,
    commitSha: selection.commitSha,
  });
  const viewedTargets = useMemo<ReviewViewedFile[]>(() => files.map((file) => ({
    path: file.path,
    oldPath: file.oldPath,
    status: file.status,
    additions: file.additions,
    deletions: file.deletions,
    patch: file.patch,
    revision: file.revision,
    oldOid: file.oldOid,
    newOid: file.newOid,
  })), [files]);
  const reviewViewed = useReviewViewed(viewedScopeKey, viewedTargets);
  const toggleFileViewed = (path: string) => {
    const next = reviewViewed.toggleViewed(path);
    expansion.setFileOpen(path, !next);
  };
  const totals = files.reduce((total, file) => ({ plus: total.plus + file.additions, minus: total.minus + file.deletions }), { plus: 0, minus: 0 });
  const openPaths = new Set(files.filter(file => expansion.state.overrides.get(file.path)
    ?? (expansion.state.expanded && file.status !== "D" && !reviewViewed.isViewed(file.path))).map(file => file.path));
  const activePath = files.some(file => file.path === expansion.state.activePath) ? expansion.state.activePath : files[0]?.path;
  const singleFile = reviewNeedsSingleFile(files.length, totals.plus + totals.minus, new TextEncoder().encode(comparison?.diff ?? "").length);
  const [viewMode, setViewMode] = useState<DiffViewMode>(() => JSON.parse(localStorage.getItem("editorDiffViewMode") ?? '"auto"'));
  useEffect(() => { localStorage.setItem("editorDiffViewMode", JSON.stringify(viewMode)); }, [viewMode]);
  const [wrap, setWrap] = useDiffViewPreference("wrap");
  const [filesVisible, setFilesVisible] = useDiffViewPreference("filesVisible");
  const [scopeMenuOpen, setScopeMenuOpen] = useState(false);
  const scopeButton = useRef<HTMLButtonElement>(null);
  const [menuNow, setMenuNow] = useState(() => new Date());
  useEffect(() => {
    if (!scopeMenuOpen) return;
    setMenuNow(new Date());
    const timer = window.setInterval(() => setMenuNow(new Date()), 60_000);
    return () => window.clearInterval(timer);
  }, [scopeMenuOpen]);
  const [jumpAnchor, setJumpAnchor] = useState<HTMLElement | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width));
    observer.observe(root.current!); return () => observer.disconnect();
  }, []);
  const chooseSource = (source: GitDiffSource, commitSha?: string) => setSelection(current => ({ ...current, source, commitSha }), true);
  const deepLinkTarget = useReviewDeepLinkLocator({
    rootRef: root,
    files,
    workspaceRoot: comparisonRoot,
    activeComparisonId: comparisonScopeKey,
    allowPrHydration: true,
    onFocusFile: (targetPath, hasLineTarget) => {
      expansion.focusFile(targetPath);
      if (hasLineTarget) {
        expansion.setFileOpen(targetPath, true);
        expansion.setActivePath(targetPath);
      } else {
        jumpToFile(targetPath);
      }
    },
    onSelectDiffFilter: (filter) => {
      if (filter !== "last-turn") chooseSource(filter);
    },
  });
  const selectedCommit = selection.source === "commit" ? options?.commits.find(commit => commit.sha === selection.commitSha) : undefined;
  const [pendingAction, setPendingAction] = useState<string | null>(null);
  const pendingActionRef = useRef<string | null>(null);
  const canModify = selection.source === "unstaged" || selection.source === "staged";
  const isConflict = (file: GitChangeFile) => file.status === "U";
  const actionableFiles = files.filter(file => !isConflict(file));
  const hasConflicts = actionableFiles.length < files.length;
  const actionBusy = Boolean(pendingAction || loading || !connected);
  const runStandaloneAction = async (
    type:
      | "diff.git_stage_file"
      | "diff.git_unstage_file"
      | "diff.git_stage_hunk"
      | "diff.git_unstage_hunk"
      | "diff.git_stage_all"
      | "diff.git_unstage_all"
      | "diff.git_revert_file"
      | "diff.git_revert_hunk"
      | "diff.git_revert_all",
    path?: string,
    hunk?: { hunkIndex?: number; hunkHeader?: string },
  ) => {
    if (!canModify || !connected || pendingActionRef.current) return;
    pendingActionRef.current = type;
    setPendingAction(type);
    try {
      const result = await sendClientCommandAwaitResult({
        type,
        path,
        source: selection.source,
        snapshot_generation: "standalone",
        hide_whitespace: hideWhitespace,
        confirmed: type === "diff.git_revert_file" || type === "diff.git_revert_hunk" || type === "diff.git_revert_all" ? true : undefined,
        ...(hunk?.hunkIndex !== undefined ? {
          hunk_index: hunk.hunkIndex,
          ...(hunk.hunkHeader ? { hunk_header: hunk.hunkHeader } : {}),
        } : {}),
        workspace: comparisonRoot,
        workspace_root: comparisonRoot,
      }, type, { silent: true });
      if (!commandResultSucceeded(result)) {
        setPatchFailure(extractPatchFailureDetails(type, result, path));
        throw new Error(result.message || tr("Git 操作失败"));
      }
      setPatchFailure(null);
      setRefresh(value => value + 1);
      useAppStore.getState().invalidateGitOverview(comparisonRoot);
    } catch (error) {
      pushToast(error instanceof Error ? error.message : tr("Git 操作失败"), "error", 5000);
    } finally {
      pendingActionRef.current = null;
      setPendingAction(null);
    }
  };
  const revertStandalone = async (path?: string, hunk?: { hunkIndex: number; hunkHeader: string }) => {
    const confirmed = await confirmDiffRevert(tr, locale, path, hunk);
    if (confirmed) await runStandaloneAction(hunk ? "diff.git_revert_hunk" : path ? "diff.git_revert_file" : "diff.git_revert_all", path, hunk);
  };
  return <DiffReaderOwnerContext.Provider value={readerId}><DiffOpenPreferencesContext.Provider value={{ preferences, targets }}>
    <FileWorkspaceReviewContext.Provider value={{ owner, root: comparisonRoot, selection, revision: comparisonKey }}>
    <ChangesNavigationContext.Provider value={{ openPaths, setFileOpen: expansion.setFileOpen, jump, onActivate: expansion.setActivePath, visiblePath: singleFile ? activePath : undefined, viewed: { isViewed: reviewViewed.isViewed, toggleViewed: toggleFileViewed }, deepLinkTarget, comparisonId: comparisonScopeKey }}>
    <div ref={root} className="mc-diff-panel h-full flex flex-col min-h-0" data-diff-palette={palette ? "textmate" : "native"} style={diffPaletteStyle(palette, variant)}>
      <div className="mc-diff-toolbar flex items-center gap-2 px-2 shrink-0" style={diffToolbarStyle}>
        <div className="mc-diff-leading-controls"><div className="mc-diff-scope-selector relative inline-flex items-center gap-1.5 min-w-0">
          <button ref={scopeButton} type="button" className="mc-diff-scope-trigger" style={scopeTriggerStyle} aria-label={tr("Diff 来源")}
            aria-haspopup="menu" aria-expanded={scopeMenuOpen} onClick={() => setScopeMenuOpen(value => !value)}>
            <span className="truncate">{tr(sourceLabels[selection.source])}</span><ChevronDown size={14} /></button>
          {scopeMenuOpen && <ContextMenu anchor={scopeButton.current!} returnFocusTo={scopeButton.current!} position={{ x: 0, y: 0 }} ariaLabel={tr("Diff 来源")} onClose={() => setScopeMenuOpen(false)} items={[
            ...(["uncommitted", "unstaged", "staged"] as const).map(source => ({ label: tr(sourceLabels[source]), checked: selection.source === source,
              checkType: "radio" as const, onClick: () => chooseSource(source) })),
            { label: locale === "zh-CN" ? "已提交" : "Commits", submenuMaxHeight: 320, submenu: options?.commits.length ? options.commits.map(commit => ({
              label: commit.subject, tooltip: commit.message, rightIcon: <span className="mc-diff-commit-age">{compactCommitTime(commit.committedAt, menuNow, locale)}<span>{locale === "zh-CN" ? "前" : "ago"}</span></span>,
              checked: selection.source === "commit" && selection.commitSha === commit.sha, checkType: "radio" as const, onClick: () => chooseSource("commit", commit.sha),
            })) : optionsState?.key === optionsKey && optionsState.error ? [{ label: tr("无法加载提交"), disabled: true }, { label: tr("重试"), onClick: () => setRefresh(value => value + 1) }]
              : [{ label: options ? tr("分支上没有提交") : tr("正在加载提交…"), disabled: true }] },
            { label: tr(sourceLabels.branch), checked: selection.source === "branch", checkType: "radio", onClick: () => chooseSource("branch") },
          ]} />}
          <span className="mc-diff-total-counts"><span>+{totals.plus}</span><span>-{totals.minus}</span></span>
          {reviewViewed.viewedCount > 0 && (
            <button type="button" className="mc-diff-viewed-progress" title={tr("重置已查看状态")}
              onClick={reviewViewed.clearViewed}>
              {tr("已查看 {v0}/{v1}", { v0: reviewViewed.viewedCount, v1: reviewViewed.totalCount })}
            </button>
          )}
        </div>{selection.source === "branch" && <ChangesBranchComparison currentBranch={options?.current_branch} defaultTargetBranch={options?.default_base_branch}
          targetBranch={selection.baseBranch} branches={options?.branches} loading={!options && !(optionsState?.key === optionsKey && optionsState.error)}
          error={optionsState?.key === optionsKey ? optionsState.error : undefined} onRetry={() => setRefresh(value => value + 1)}
          onSelectBranch={baseBranch => setSelection(current => ({ ...current, baseBranch }))} />}</div>
        <ChangesToolbarActions width={width} mode={viewMode} onModeChange={setViewMode} wrap={wrap} onWrapChange={setWrap}
          onCopyGitApplyCommand={() => { void readFileWorkspaceApplyPatch(owner, selection, comparisonRoot).then(patch => copyText(gitApplyCommand(patch), "git apply", formatMessage({ id: "codex.review.copyGitApplyCommand.toast" })))
            .catch(() => pushToast(formatMessage({ id: "codex.review.copyGitApplyCommand.patchError" }), "error")); }} copyGitApplyDisabled={loading || !comparison?.isGitRepo || comparison.status === "expected"}
          allExpanded={expansion.state.expanded} onToggleAll={() => expansion.setExpanded(!expansion.state.expanded)}
          onRefresh={() => setRefresh(value => value + 1)} refreshing={loading} refreshDisabled={!connected}
          filesVisible={filesVisible} onToggleFiles={() => setFilesVisible(!filesVisible)} onJumpToFile={(anchor) => setJumpAnchor((current) => (current === anchor ? null : anchor))} jumpOpen={jumpAnchor !== null} />
      </div>
      {selectedCommit && <div className="mc-diff-selected-commit" aria-label={tr("选中的提交")} title={selectedCommit.message}>{selectedCommit.subject}</div>}
      <div className="mc-changes-content flex flex-1 min-h-0 overflow-hidden"><div className="flex flex-col flex-1 min-w-0 min-h-0 overflow-hidden">
        {singleFile && <div className="mc-diff-large-banner" role="note"><div><Info size={16} /><span>{tr("此差异较大，每次仅显示一个文件")}</span></div><div className="mc-diff-large-banner-actions">
          {activePath && (
            <button
              type="button"
              className="mc-diff-open-editor-btn"
              onClick={() => openDiffSourceFile(workspaceFileAbsolutePath({ ...owner, browserRoot: comparisonRoot }, activePath))}
            >
              {locale === "en-US" ? "Open in editor" : "在编辑器中打开"}
            </button>
          )}
          <button type="button" aria-label={tr("上一个文件")} disabled={!activePath || files.findIndex(file => file.path === activePath) === 0}
            onClick={() => jumpToFile(files[files.findIndex(file => file.path === activePath) - 1].path)}><ChevronLeft size={16} /></button>
          <button type="button" aria-label={tr("下一个文件")} disabled={!activePath || files.findIndex(file => file.path === activePath) === files.length - 1}
            onClick={() => jumpToFile(files[files.findIndex(file => file.path === activePath) + 1].path)}><ChevronRight size={16} /></button></div></div>}
        {patchFailure && <PatchFailureDetailsDialog details={patchFailure} workspaceRoot={comparisonRoot} onClose={() => setPatchFailure(null)} />}
        {filterGeneratedFiles && generatedHiddenCount > 0 && (
          <div className="mc-diff-safety-banner is-subtle" role="status">
            <div className="mc-diff-safety-banner-copy">
              <Info size={14} aria-hidden="true" />
              <span>{locale === "en-US" ? `${generatedHiddenCount} generated file(s) filtered.` : `已隐藏 ${generatedHiddenCount} 个自动生成文件。`}</span>
            </div>
            <div className="mc-diff-safety-banner-actions">
              <button type="button" className="mc-diff-banner-btn" onClick={() => setFilterGeneratedFiles(false)}>
                {locale === "en-US" ? "Show generated files" : "显示全部"}
              </button>
            </div>
          </div>
        )}
        <div className="mc-diff-file-sections mc-diff-git-sections">
          {comparisonError && staleComparison && (
            <div className="mc-diff-safety-banner" role="alert" data-testid="diff-stale-snapshot-banner" title={comparisonError}>
              <div className="mc-diff-safety-banner-copy">
                <AlertTriangle size={15} aria-hidden="true" />
                <span>
                  {isGitIndexLockError(comparisonError)
                    ? (locale === "en-US"
                      ? "Git index is locked (.git/index.lock). Showing the previous diff."
                      : "Git 仓库索引已锁定（.git/index.lock），正在显示上次成功的差异快照。")
                    : (locale === "en-US"
                      ? "Couldn't refresh changes. Showing the previous diff."
                      : "刷新更改失败，正在显示上次成功的差异快照。")}
                </span>
              </div>
              <div className="mc-diff-safety-banner-actions">
                <button type="button" className="mc-diff-banner-btn" data-testid="diff-stale-retry-btn" onClick={() => setRefresh(value => value + 1)}>
                  <RefreshCw size={13} aria-hidden="true" />
                  <span>{tr("重试")}</span>
                </button>
              </div>
            </div>
          )}
          {comparisonError && !staleComparison ? (
            isGitIndexLockError(comparisonError) ? (
              <div className="mc-diff-file-loading" role="alert" data-testid="diff-index-lock-error" style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 8 }}>
                <div style={{ display: "inline-flex", alignItems: "center", gap: 6, fontWeight: 600 }}>
                  <AlertTriangle size={16} aria-hidden="true" />
                  <span>{locale === "en-US" ? "Git repository index is locked (.git/index.lock)" : "Git 仓库索引已锁定（.git/index.lock）"}</span>
                </div>
                <span style={{ fontSize: "var(--text-xs)", color: "var(--text-muted)", textAlign: "center", maxWidth: 420 }}>
                  {locale === "en-US"
                    ? "Another Git process may be running or left a stale lock file. Wait for it to finish or remove .git/index.lock, then retry."
                    : "可能有其他 Git 进程正在运行，或上次操作残留了锁文件。请等待完成或移除 .git/index.lock 后重试。"}
                </span>
                <button type="button" className="mc-diff-banner-btn" data-testid="diff-index-lock-retry" onClick={() => setRefresh(value => value + 1)}>
                  <RefreshCw size={13} aria-hidden="true" />
                  <span>{tr("重试")}</span>
                </button>
              </div>
            ) : <div className="mc-diff-file-loading" role="alert">{comparisonError}</div>
          ) : loading ? <div className="mc-diff-file-loading" role="status">{tr("正在加载 Git 更改...")}</div>
            : comparison?.isGitRepo === false ? (
              <GitRepoInitEmptyState
                workspaceRoot={comparisonRoot}
                onInitialized={() => {
                  setRefresh(value => value + 1);
                  useAppStore.getState().invalidateGitOverview(comparisonRoot);
                }}
              />
            )
            : comparison?.status === "expected" ? <div className="mc-diff-file-loading">{tr(comparison.reason === "default_branch_unavailable" ? "没有可用的默认基准分支" : "无法找到所选分支的共同祖先")}</div>
            : !files.length ? <div className="mc-diff-file-loading">{tr("没有可显示的更改。")}</div> : null}
          {files.filter(file => !singleFile || file.path === activePath).map(file => {
            const conflict = isConflict(file);
            const supportsHunkActions = canModify && !conflict && !file.isBinary && file.status !== "T"
              && file.oldMode !== "160000" && file.newMode !== "160000";
            return <GitFileDiff key={`${selection.source}:${singleFile ? "page" : `file:${file.path}`}`} file={file} source={selection.source} viewMode={viewMode}
              open={openPaths.has(file.path)} onToggle={() => expansion.setFileOpen(file.path, !openPaths.has(file.path))}
              hunkActions={supportsHunkActions ? (hunkIndex, hunkHeader) => <>
                <button type="button" className="mc-diff-hunk-action-btn" disabled={actionBusy}
                  onClick={() => void revertStandalone(file.path, { hunkIndex, hunkHeader })}
                  title={tr("放弃此修改块")} aria-label={tr("放弃 {v0} 第 {v1} 处修改", { v0: file.path, v1: hunkIndex + 1 })}>
                  <RotateCcw size={13} />
                </button>
                <button type="button" className="mc-diff-hunk-action-btn" disabled={actionBusy}
                  onClick={() => void runStandaloneAction(selection.source === "staged" ? "diff.git_unstage_hunk" : "diff.git_stage_hunk", file.path, { hunkIndex, hunkHeader })}
                  title={tr(selection.source === "staged" ? "取消暂存此修改块" : "暂存此修改块")}
                  aria-label={tr(selection.source === "staged" ? "取消暂存 {v0} 第 {v1} 处修改" : "暂存 {v0} 第 {v1} 处修改", { v0: file.path, v1: hunkIndex + 1 })}>
                  {selection.source === "staged" ? <><Minus size={13} /><span>{tr("取消暂存")}</span></> : <><Plus size={13} /><span>{tr("暂存")}</span></>}
                </button>
              </> : undefined}
              actions={canModify ? (conflict
                ? <span className="mc-diff-conflict-badge" role="status">{tr("存在合并冲突")}</span>
                : <>
                  <button type="button" disabled={actionBusy} onClick={() => void revertStandalone(file.path)} title={tr("放弃更改")} aria-label={tr("放弃 {v0} 的更改", { v0: file.path })}><RotateCcw size={14} /></button>
                  <button type="button" disabled={actionBusy} onClick={() => void runStandaloneAction(selection.source === "staged" ? "diff.git_unstage_file" : "diff.git_stage_file", file.path)}
                    title={tr(selection.source === "staged" ? "取消暂存" : "暂存")} aria-label={tr(selection.source === "staged" ? "取消暂存 {v0}" : "暂存 {v0}", { v0: file.path })}>
                    {selection.source === "staged" ? <Minus size={14} /> : <Plus size={14} />}
                  </button>
                </>) : null} />;
          })}
        </div>
        {canModify && actionableFiles.length > 0 && <div className="mc-diff-git-actions">
          {selection.source === "unstaged" && <button type="button" disabled={actionBusy || hasConflicts} title={hasConflicts ? tr("请先解决合并冲突后再执行全部操作") : undefined}
            onClick={() => void revertStandalone()}><RotateCcw size={14} />{tr("全部放弃")}</button>}
          <button type="button" disabled={actionBusy || hasConflicts} title={hasConflicts ? tr("请先解决合并冲突后再执行全部操作") : undefined}
            onClick={() => void runStandaloneAction(selection.source === "staged" ? "diff.git_unstage_all" : "diff.git_stage_all")}>
            {selection.source === "staged" ? <Minus size={14} /> : <Plus size={14} />}{tr(selection.source === "staged" ? "全部取消暂存" : "全部暂存")}</button>
        </div>}
        </div><ChangedFilesTree
          open={filesVisible}
          entries={files}
          activePath={activePath}
          parentWidth={width}
          onSelect={jumpToFile}
          onClose={() => setFilesVisible(false)}
          workspaceRoot={comparisonRoot || undefined}
          fileOwner={owner}
          refreshVersion={`${refresh}:${version}`}
          onOpenWorkspaceFile={(filePath) => openDiffSourceFile(workspaceFileAbsolutePath({ ...owner, browserRoot: comparisonRoot }, filePath))}
          filterGeneratedFiles={filterGeneratedFiles}
          onToggleFilterGeneratedFiles={() => setFilterGeneratedFiles(!filterGeneratedFiles)}
          generatedHiddenCount={generatedHiddenCount}
        />
      </div>
      {jumpAnchor && <ChangesFileJump anchor={jumpAnchor} entries={files} activePath={activePath} onSelect={path => { jumpToFile(path); setJumpAnchor(null); }} onClose={() => setJumpAnchor(null)} />}
    </div></ChangesNavigationContext.Provider></FileWorkspaceReviewContext.Provider></DiffOpenPreferencesContext.Provider></DiffReaderOwnerContext.Provider>;
};

const CodeReviewCommentCard = ({ comment, filePath, workspaceRoot }: { comment: CodeReviewComment; filePath?: string; workspaceRoot?: string }) => {
  const { t: tr, locale } = useI18n();
  const isEn = locale === "en-US";
  const [dismissed, setDismissed] = useState(false);
  if (dismissed) return null;
  const handleDismiss = async () => {
    const { showConfirm } = await import("../overlays/DialogService");
    const confirmed = await showConfirm({
      title: isEn ? "Dismiss this review comment?" : "要隐藏这条评审评论吗？",
      message: isEn
        ? "This removes the comment from the diff view while keeping it in the conversation history."
        : "这将从 Diff 视图中隐藏此评审评论，但会保留在对话历史中。",
      confirmLabel: isEn ? "Dismiss" : "隐藏",
      cancelLabel: tr("取消"),
      danger: false,
    });
    if (confirmed) setDismissed(true);
  };
  return <div className="mc-code-review-comment-card" data-code-review-comment data-code-review-file={filePath} data-code-review-line={comment.end}>
    <div className="mc-code-review-comment-body">
      <MarkdownRenderer content={`${comment.title}\n\n${comment.body}`} workspaceRoot={workspaceRoot} />
    </div>
    <div className="mc-code-review-comment-actions">
      <button type="button" className="mc-code-review-comment-dismiss" onClick={() => void handleDismiss()}>
        {isEn ? "Dismiss" : "隐藏评论"}
      </button>
    </div>
  </div>;
};

interface DiffLineCommentData {
  filePath: string;
  lineIndex: number;
  content: string;
  models?: CodeReviewComment[];
}

interface DiffBodyProps {
  lines: DiffLine[];
  annotationSourceKey: string;
  language?: string;
  viewMode?: DiffViewMode;
  comments?: DiffLineCommentData[];
  filePath?: string;
  oldPath?: string;
  comparisonId?: string;
  workspaceRoot?: string;
  conversationId?: string | null;
  annotationMode?: "conversation" | "approval";
  commentsEnabled?: boolean;
  approvalComments?: import("../stores/types").DiffLineComment[];
  rawPatch?: string;
  inline?: boolean;
  fullContext?: FullDiffContext | null;
  fullContextLoading?: boolean;
  fullContextError?: string;
  onRetryFullContext?: () => void;
  hunkActions?: (hunkIndex: number, hunkHeader: string) => React.ReactNode;
}

interface DiffHighlightedLine {
  line: number;
  side: "left" | "right";
  nonce: number;
}

interface DiffReadingProps extends DiffBodyProps {
  annotations: DiffAnnotations;
  wordSpans: DiffWordSpan[][];
  colorized: string[] | null;
  contextGaps: Map<DiffLine, DiffContextGap>;
  onExpandContext: (gap: DiffContextGap, direction: ContextDirection) => void;
  onLineContextMenu?: (event: React.MouseEvent<HTMLDivElement>, line: DiffLine, side: "left" | "right") => void;
  scrollRef: React.RefObject<HTMLDivElement | null>;
  virtualized: boolean;
  highlightedLine?: DiffHighlightedLine | null;
}

const DiffBody = memo(({ lines, annotationSourceKey, language, viewMode = "unified", comments, filePath, oldPath, comparisonId, workspaceRoot, conversationId, annotationMode, commentsEnabled = true, approvalComments, rawPatch, inline = false, fullContext, fullContextLoading = false, fullContextError, onRetryFullContext, hunkActions }: DiffBodyProps) => {
  const { locale } = useI18n();
  const isEn = locale === "en-US";
  const [contextExpansion, setContextExpansion] = useState<ContextExpansion>({});
  const [wideBody, setWideBody] = useState(false);
  const fileWorkspaceReview = useContext(FileWorkspaceReviewContext);
  const [lspMenu, setLspMenu] = useState<{
    x: number;
    y: number;
    lineNumber: number;
    character: number;
    symbolName: string;
  } | null>(null);
  const [lspPanel, setLspPanel] = useState<LspNavigationPanel | null>(null);
  const lspRequestRef = useRef<{ token: symbol; controller: AbortController } | null>(null);
  const invalidateDiffLspNavigation = (clearPanel = true) => {
    const current = lspRequestRef.current;
    lspRequestRef.current = null;
    if (current) current.controller.abort();
    if (clearPanel) setLspPanel(null);
  };
  const scrollRef = useRef<HTMLDivElement>(null);
  const scrollRafRef = useRef<number | null>(null);
  const readingAnchor = useRef<{ index: string; offset: number } | null>(null);
  const selectedRange = useRef<{ start: string; startOffset: number; end: string; endOffset: number } | null>(null);
  const originalLines = useMemo(() => visibleDiffLines(lines), [lines]);
  const [wordDiffsEnabled] = useWordDiffsPreference();
  const [hideImports] = useDiffViewPreference("hideImports");
  const [wrap] = useDiffViewPreference("wrap");
  const needsStructuralContext = Boolean(fullContext && !fullContext.isPartial && fullContext.fileType === "changed"
    && fullContext.hunks.some(hunk => hunk.collapsedBefore > 0));
  const parser = useDiffPresentationParser(filePath ?? "", Boolean(fullContext) && (hideImports || needsStructuralContext));
  const lang = language ?? guessLanguageFromPath(filePath ?? extractFilePathFromDiff(lines));
  const annotations = useDiffAnnotations({ lines: fullContext?.lines ?? originalLines, rawPatch: rawPatch ?? "", filePath: filePath ?? "", workspaceRoot, conversationId,
    enabled: Boolean(annotationMode && filePath && commentsEnabled), sourceKey: annotationSourceKey,
    approvalComments: annotationMode === "approval" ? approvalComments ?? [] : undefined,
    onApprovalSave: comment => useAppStore.getState().addDiffLineComment(comment),
    onApprovalRemove: position => useAppStore.getState().removeDiffLineComment(position),
  });
  useDiffRequestChanges(annotations.requestChanges);
  const actualMode = viewMode === "auto" ? wideBody
    && originalLines.some(line => line.kind === "add") && originalLines.some(line => line.kind === "del") ? "split" : "unified" : viewMode;
  useLayoutEffect(() => {
    const observer = new ResizeObserver(([entry]) => setWideBody(entry.contentRect.width >= 800));
    observer.observe(scrollRef.current!);
    return () => observer.disconnect();
  }, []);
  const positions: DiffPresentationAnnotation[] = annotations.positions.map(position => ({
    side: position.side === "left" ? "deletions" : "additions", lineNumber: position.line,
  }));
  for (const comment of comments ?? []) {
    const line = originalLines.find(line => line.lineIndex === comment.lineIndex);
    if (line?.newLine !== undefined) positions.push({ side: "additions", lineNumber: line.newLine });
    else if (line?.oldLine !== undefined) positions.push({ side: "deletions", lineNumber: line.oldLine });
  }
  const annotationKey = positions.map(position => `${position.side}:${position.lineNumber}`).join(",");
  const presentedContext = useMemo(() => {
    if (!fullContext) return fullContext;
    const withStructural = needsStructuralContext ? expandStructuralDiffContext(fullContext, parser) : fullContext;
    return hideImports ? filterImportOnlyDiffHunks(withStructural, filePath ?? "", parser, positions) : withStructural;
  }, [fullContext, needsStructuralContext, hideImports, parser, annotationKey, filePath]);
  const displayContext = useMemo(() => presentedContext ? displayFullDiffContext(presentedContext, contextExpansion) : undefined,
    [presentedContext, contextExpansion]);
  const projectedLines = displayContext?.lines ?? originalLines;
  const changedLineCount = useMemo(() => projectedLines.filter(line => line.kind === "add" || line.kind === "del").length, [projectedLines]);
  const colorized = useColorizedLines(changedLineCount > 2000 ? NO_COLORIZED_LINES : projectedLines, lang);
  const forcePlainText = lang !== "plaintext" && colorized === null;
  const words = useMemo(() => buildDiffWordDecorations(projectedLines, { forcePlainText, wordDiffsEnabled,
    unifiedLineCount: presentedContext?.unifiedLineCount, splitLineCount: presentedContext?.splitLineCount,
  }), [projectedLines, forcePlainText, wordDiffsEnabled, presentedContext]);
  useEffect(() => { setContextExpansion({}); }, [fullContext, hideImports]);
  useEffect(() => {
    readingAnchor.current = null;
    selectedRange.current = null;
    setLspMenu(null);
    invalidateDiffLspNavigation(true);
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [filePath, rawPatch]);
  useEffect(() => {
    const rememberSelection = () => {
      const selection = window.getSelection();
      if (!selection?.rangeCount) return;
      if (selection.isCollapsed) {
        if (selection.anchorNode && scrollRef.current?.contains(selection.anchorNode)) selectedRange.current = null;
        return;
      }
      const range = selection.getRangeAt(0);
      const start = range.startContainer.parentElement?.closest<HTMLElement>("[data-diff-text]");
      const end = range.endContainer.parentElement?.closest<HTMLElement>("[data-diff-text]");
      if (!start || !end || !scrollRef.current?.contains(start) || !scrollRef.current.contains(end)) return;
      const offsetIn = (element: HTMLElement, node: Node, offset: number) => {
        const prefix = document.createRange();
        prefix.selectNodeContents(element);
        prefix.setEnd(node, offset);
        return prefix.toString().length;
      };
      selectedRange.current = { start: start.dataset.diffText!, startOffset: offsetIn(start, range.startContainer, range.startOffset), end: end.dataset.diffText!, endOffset: offsetIn(end, range.endContainer, range.endOffset) };
    };
    document.addEventListener("selectionchange", rememberSelection);
    return () => document.removeEventListener("selectionchange", rememberSelection);
  }, []);
  const virtualized = projectedLines.length > DIFF_BODY_VIRTUALIZE_THRESHOLD && hasDiffViewportLayout(scrollRef.current);
  useLayoutEffect(() => {
    const surface = scrollRef.current;
    if (!surface) return;
    const anchor = readingAnchor.current;
    const selection = selectedRange.current;
    if (!anchor && !selection) return;
    const restore = () => {
      if (!scrollRef.current || scrollRef.current !== surface) return;
      if (anchor) {
        const row = surface.querySelector<HTMLElement>(`[data-diff-index="${anchor.index}"]`);
        if (row) surface.scrollTop += row.getBoundingClientRect().top - surface.getBoundingClientRect().top - anchor.offset;
      }
      if (!selection) return;
      const endpoint = (key: string, offset: number) => {
        const alternateKey = key.replace(/:(old|new)$/, (_, side: string) => side === "old" ? ":new" : ":old");
        const element = surface.querySelector<HTMLElement>(`[data-diff-text="${key}"]`) ?? surface.querySelector<HTMLElement>(`[data-diff-text="${alternateKey}"]`);
        if (!element) return null;
        const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
        let node = walker.nextNode();
        while (node) {
          if (offset <= node.textContent!.length) return { node, offset };
          offset -= node.textContent!.length;
          node = walker.nextNode();
        }
        return { node: element, offset: element.childNodes.length };
      };
      const start = endpoint(selection.start, selection.startOffset);
      const end = endpoint(selection.end, selection.endOffset);
      if (start && end) {
        const range = document.createRange();
        range.setStart(start.node, start.offset);
        range.setEnd(end.node, end.offset);
        window.getSelection()?.removeAllRanges();
        window.getSelection()?.addRange(range);
      }
    };
    if (virtualized) {
      const rafId = window.requestAnimationFrame(restore);
      return () => window.cancelAnimationFrame(rafId);
    }
    restore();
    return undefined;
  }, [actualMode, virtualized]);
  useEffect(() => () => {
    if (scrollRafRef.current !== null) window.cancelAnimationFrame(scrollRafRef.current);
  }, []);
  const resolvedDiffPath = filePath ?? extractFilePathFromDiff(lines);
  const effectiveWorkspaceRoot = workspaceRoot || useAppStore.getState().workingDirectory || "";
  const diffLspOwnerKey = `${effectiveWorkspaceRoot}\0${conversationId ?? ""}\0${fileWorkspaceReview?.owner.scopeId ?? ""}\0${fileWorkspaceReview?.owner.executionCwd ?? ""}`;
  useEffect(() => {
    setLspMenu(null);
    invalidateDiffLspNavigation(true);
    return () => {
      invalidateDiffLspNavigation(true);
    };
  }, [resolvedDiffPath, rawPatch, diffLspOwnerKey]);

  const handleDiffLineContextMenu = (event: React.MouseEvent<HTMLDivElement>, line: DiffLine, side: "left" | "right") => {
    if (!resolvedDiffPath || line.kind === "hunk" || line.kind === "meta") return;
    const lineNumber = side === "left" ? (line.oldLine ?? line.newLine) : (line.newLine ?? line.oldLine);
    if (!lineNumber) return;
    event.preventDefault();
    event.stopPropagation();
    const identified = resolveIdentifierFromMouseEvent(event, line.text);
    setLspMenu({
      x: event.clientX,
      y: event.clientY,
      lineNumber,
      character: identified?.character ?? 0,
      symbolName: identified?.name ?? "",
    });
  };

  const runDiffLspNavigation = async (
    method: LspNavMethod,
    lineNumber: number,
    character: number,
    symbolName: string,
  ) => {
    const targetPath = resolvedDiffPath;
    if (!targetPath) return;

    invalidateDiffLspNavigation(false);
    const token = Symbol("diff-lsp");
    const controller = new AbortController();
    lspRequestRef.current = { token, controller };
    const isActive = () => lspRequestRef.current?.token === token && !controller.signal.aborted;

    setLspPanel({ method, symbolName, loading: true, error: "", locations: [] });
    let content = "";
    const state = useAppStore.getState();
    const targetRoot = effectiveWorkspaceRoot || state.workingDirectory;
    const absPath = targetRoot && !targetPath.startsWith("/") && !/^[A-Za-z]:[\\/]/.test(targetPath)
      ? `${targetRoot.replace(/[\\/]+$/, "")}/${targetPath.replace(/^[/\\]+/, "")}`
      : targetPath;
    const wsSessionId = getWebSocket()?.sessionId?.trim() || "";
    const rawOwner = fileWorkspaceReview?.owner ?? fileWorkspaceOwner(state, state.conversationId, targetRoot);
    const targetOwner = rawOwner.conversationId && !wsSessionId
      ? {
          ...rawOwner,
          conversationId: null,
          executionCwd: targetRoot || rawOwner.executionCwd,
          browserRoot: targetRoot || rawOwner.browserRoot,
        }
      : rawOwner;
    if (targetRoot) {
      try {
        const preview = await readFileWorkspacePreview(targetOwner, targetPath, controller.signal);
        if (!isActive()) return;
        if (typeof preview.content === "string") content = preview.content;
      } catch (reason) {
        if (!isActive() || (reason instanceof Error && reason.name === "AbortError")) return;
        // Fallback to reconstructed diff lines below
      }
    }
    if (!isActive()) return;
    if (!content) {
      const reconstructed: string[] = [];
      for (const candidate of (fullContext?.lines ?? originalLines)) {
        const num = candidate.newLine ?? candidate.oldLine;
        if (!num || candidate.kind === "hunk" || candidate.kind === "meta") continue;
        while (reconstructed.length < num - 1) reconstructed.push("");
        reconstructed[num - 1] = candidate.text;
      }
      content = reconstructed.join("\n");
    }
    const outcome = await queryFileViewerLsp({
      workspaceRoot: targetRoot,
      filePath: absPath,
      content,
      language: lang,
      method,
      line: lineNumber,
      character,
      symbolName,
      signal: controller.signal,
    });
    if (!isActive()) return;
    if (outcome.status === "cancelled") {
      if (lspRequestRef.current?.token === token) lspRequestRef.current = null;
      return;
    }
    if (!outcome.ok) {
      if (!isActive()) return;
      if (lspRequestRef.current?.token === token) lspRequestRef.current = null;
      setLspPanel({
        method,
        symbolName,
        loading: false,
        status: outcome.status,
        error: outcome.error || (isEn ? "Language server unavailable." : "语言服务器不可用。"),
        locations: [],
      });
      return;
    }
    if (method !== "references" && outcome.locations.length === 1) {
      if (!isActive()) return;
      if (lspRequestRef.current?.token === token) lspRequestRef.current = null;
      const target = outcome.locations[0];
      openDiffSourceFile(target.path, targetRoot || undefined, target.line);
      setLspPanel(null);
      return;
    }
    setLspPanel({
      method,
      symbolName,
      loading: false,
      error: "",
      status: outcome.status,
      warning: outcome.warning,
      capabilities: outcome.capabilities,
      locations: outcome.locations,
    });

    if (targetRoot && outcome.locations.some((entry) => entry.previewStatus === "loading")) {
      await hydrateCrossFileLspPreviews({
        locations: outcome.locations,
        owner: targetOwner,
        symbolName,
        signal: controller.signal,
        onProgress: (updated) => {
          if (!isActive()) return;
          setLspPanel((prev) => (prev ? { ...prev, locations: updated } : null));
        },
      });
    }
    if (lspRequestRef.current?.token === token) {
      lspRequestRef.current = null;
    }
  };

  const fixDiffLspInChat = () => {
    const prompt = isEn
      ? `Language server (${lang}) navigation failed in diff for \`${resolvedDiffPath || "file"}\`: ${lspPanel?.error || "unavailable"}. Please inspect and fix the LSP setup for this workspace.`
      : `Diff 视图中文件 \`${resolvedDiffPath || "文件"}\` 的 ${lang} 语言服务器导航异常：${lspPanel?.error || "服务不可用"}。请帮我排查并修复当前工作区的 LSP 环境配置。`;
    useAppStore.getState().setDraft(prompt);
    pushToast(isEn ? "Diagnostic prompt added to chat composer." : "已将 LSP 修复提示词填入对话框。", "info", 2600);
  };

  const navigation = useContext(ChangesNavigationContext);
  const resolvedComparisonId = comparisonId ?? navigation?.comparisonId;
  const resolvedOldPath = oldPath ?? extractOldPathFromPatch(rawPatch);
  const highlightedLine = useMemo<DiffHighlightedLine | null>(() => {
    const target = navigation?.deepLinkTarget;
    if (!target?.line || target.line <= 0) return null;
    if (!deepLinkMatchesFile(target, resolvedDiffPath, resolvedOldPath, resolvedComparisonId)) return null;
    return { line: target.line, side: target.side, nonce: target.nonce };
  }, [navigation?.deepLinkTarget, resolvedDiffPath, resolvedOldPath, resolvedComparisonId]);

  const props: DiffReadingProps = { lines: projectedLines, annotationSourceKey, language, comments, filePath, oldPath: resolvedOldPath, comparisonId: resolvedComparisonId, workspaceRoot, annotations, wordSpans: words.spansByLine,
    colorized, inline, hunkActions, fullContextLoading, fullContextError, onRetryFullContext, scrollRef, virtualized, highlightedLine,
    contextGaps: displayContext?.gaps ?? new Map(),
    onExpandContext: (gap, direction) => setContextExpansion(current => expandDiffContext(current, gap.key, direction)),
    onLineContextMenu: handleDiffLineContextMenu,
  };
  return <>
    <div ref={scrollRef} data-wrap={wrap || undefined} data-virtualized={virtualized ? "true" : undefined} className={`mc-diff-reading-surface flex-1 min-h-0 overflow-auto${inline ? " mc-diff-reading-inline" : ""}`} onScroll={() => {
      if (scrollRafRef.current !== null) return;
      scrollRafRef.current = window.requestAnimationFrame(() => {
        scrollRafRef.current = null;
        const surface = scrollRef.current;
        if (!surface) return;
        const top = surface.getBoundingClientRect().top;
        const candidates = surface.querySelectorAll<HTMLElement>("[data-diff-index]");
        for (let idx = 0; idx < candidates.length; idx += 1) {
          const candidate = candidates[idx];
          const rect = candidate.getBoundingClientRect();
          if (rect.bottom > top) {
            readingAnchor.current = { index: candidate.dataset.diffIndex!, offset: rect.top - top };
            break;
          }
        }
      });
    }}>
      {actualMode === "split" ? <SplitDiffBody {...props} /> : <UnifiedDiffBody {...props} />}
    </div>
    {lspPanel && (
      <FileViewerLspReferences
        {...lspPanel}
        language={lang}
        onSelectLocation={(entry) => {
          openDiffSourceFile(entry.path, effectiveWorkspaceRoot || undefined, entry.line);
        }}
        onFixInChat={fixDiffLspInChat}
        onClose={() => invalidateDiffLspNavigation(true)}
      />
    )}
    {lspMenu && (
      <ContextMenu
        position={{ x: lspMenu.x, y: lspMenu.y }}
        onClose={() => setLspMenu(null)}
        ariaLabel={isEn ? "Diff code navigation actions" : "Diff 代码导航菜单"}
        items={[
          {
            label: isEn ? "Go to Definition" : "转到定义",
            icon: <Code2 size={15} />,
            onClick: () => { void runDiffLspNavigation("definition", lspMenu.lineNumber, lspMenu.character, lspMenu.symbolName); },
          },
          {
            label: isEn ? "Go to Type Definition" : "转到类型定义",
            icon: <Code2 size={15} />,
            onClick: () => { void runDiffLspNavigation("typeDefinition", lspMenu.lineNumber, lspMenu.character, lspMenu.symbolName); },
          },
          {
            label: isEn ? "Go to Implementation" : "转到实现",
            icon: <Code2 size={15} />,
            onClick: () => { void runDiffLspNavigation("implementation", lspMenu.lineNumber, lspMenu.character, lspMenu.symbolName); },
          },
          {
            label: isEn ? "Find References" : "查找所有引用",
            icon: <Search size={15} />,
            onClick: () => { void runDiffLspNavigation("references", lspMenu.lineNumber, lspMenu.character, lspMenu.symbolName); },
          },
        ]}
      />
    )}
  </>;
});

const UnifiedDiffBody = ({ lines, comments, filePath, workspaceRoot, annotations, wordSpans, colorized, inline, contextGaps, onExpandContext, hunkActions, onLineContextMenu, fullContextLoading, fullContextError, onRetryFullContext, scrollRef, virtualized, highlightedLine }: DiffReadingProps) => {
  const workingDirectory = useAppStore((s) => s.workingDirectory);
  const commentMap = useMemo(() => {
    if (!comments) return new Map<number, DiffLineCommentData>();
    const map = new Map<number, DiffLineCommentData>();
    for (const c of comments) {
      if (!filePath || workspaceFilePathsEqual(c.filePath, filePath, workingDirectory)) map.set(c.lineIndex, c);
    }
    return map;
  }, [comments, filePath, workingDirectory]);

  const virtualizer = useVirtualizer({
    count: virtualized ? lines.length : 0,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => DIFF_BODY_ROW_ESTIMATE_PX,
    overscan: 20,
    initialRect: { width: 900, height: 600 },
  });

  useEffect(() => {
    if (!virtualized || !highlightedLine) return;
    const index = lines.findIndex((line) => (
      highlightedLine.side === "left"
        ? line.oldLine === highlightedLine.line
        : line.newLine === highlightedLine.line
    ));
    if (index >= 0) {
      virtualizer.scrollToIndex(index, { align: "center" });
    }
  }, [virtualized, highlightedLine?.line, highlightedLine?.side, highlightedLine?.nonce, lines, virtualizer]);

  const renderLine = (line: DiffLine, colorIndex: number) => {
    if (line.kind === "hunk") return <DiffHunkDivider key={`hunk-${colorIndex}`} line={line} inline={inline}
      gap={contextGaps.get(line)} onExpand={onExpandContext} hunkActions={hunkActions}
      contextLoading={fullContextLoading} contextError={fullContextError} onRetryContext={onRetryFullContext} />;
    const i = line.lineIndex ?? `full:${line.unifiedIndex}`;
    const commentIndex = line.lineIndex;
    const isDeepLinkHighlighted = Boolean(
      highlightedLine && (highlightedLine.side === "left"
        ? line.oldLine === highlightedLine.line
        : line.newLine === highlightedLine.line),
    );
    return (
      <div key={i} data-diff-index={i}>
        <div className="mc-diff-code-row" data-diff-kind={line.kind}
          data-diff-line-number={line.newLine ?? line.oldLine} data-diff-line-side={line.newLine !== undefined ? "right" : "left"}
          data-diff-old-line={line.oldLine} data-diff-new-line={line.newLine}
          data-diff-deep-link-highlight={isDeepLinkHighlighted ? "true" : undefined}
          data-diff-selected={isDeepLinkHighlighted || lineLocations(line).some(annotations.selected) || undefined}
          onPointerEnter={() => { const location = lineLocations(line).at(-1); if (location) annotations.enter(location); }} style={{ background: bgForKind(line.kind) }}>
          <div className="mc-diff-gutter-cell"><DiffLineGutter line={line} filePath={filePath} workspaceRoot={workspaceRoot} annotations={annotations} side={inline ? line.kind === "del" ? "old" : "new" : undefined} /></div>
          <div
            className="mc-diff-code-content px-2.5 whitespace-pre-wrap break-words relative"
            style={{
              color: !colorized?.[colorIndex] ? colorForKind(line.kind) : undefined,
            }}
            onContextMenu={(event) => onLineContextMenu?.(event, line, line.newLine !== undefined ? "right" : "left")}
          >
            <span className="mc-diff-code-sign select-none" aria-hidden="true" style={{ color: line.kind === "add" ? "var(--diff-added-foreground)" : line.kind === "del" ? "var(--diff-removed-foreground)" : colorForKind(line.kind) }}>
              {line.kind === "add" ? "+" : line.kind === "del" ? "-" : " "}
            </span>
            <DiffLineText textKey={`${i}:${line.newLine === undefined ? "old" : "new"}`}
              text={line.text} html={colorized?.[colorIndex]} spans={wordSpans[colorIndex]} />
            {commentIndex !== undefined && commentMap.has(commentIndex) && (
              <span className="ml-2 inline align-middle" style={{ color: "var(--accent-primary)", fontSize: "var(--text-xs)" }} title={commentMap.get(commentIndex)!.content}>
                <MessageCircle size={14} style={{ display: "inline", verticalAlign: "middle" }} />
              </span>
            )}
          </div>
        </div>
        {commentIndex !== undefined && commentMap.has(commentIndex) && (
          <div className="py-1 px-2.5 pl-3.5" style={{ background: "color-mix(in oklch, var(--accent-primary) 8%, var(--surface-base))", borderLeft: "3px solid var(--accent-primary)", fontSize: "var(--text-xs)", color: "var(--text-secondary)" }}>
            {commentMap.get(commentIndex)!.models ? commentMap.get(commentIndex)!.models!.map((comment, index) => <CodeReviewCommentCard key={index} comment={comment} filePath={filePath} workspaceRoot={workspaceRoot} />) : commentMap.get(commentIndex)!.content}
          </div>
        )}
        {annotations.render(lineLocations(line))}
      </div>
    );
  };

  if (virtualized) {
    return (
      <div className="mc-diff-code-body mc-diff-code-body-virtual" style={{ height: virtualizer.getTotalSize(), position: "relative" }}>
        {virtualizer.getVirtualItems().map((virtualRow) => (
          <div
            key={virtualRow.key}
            data-index={virtualRow.index}
            ref={virtualizer.measureElement}
            style={{ position: "absolute", top: 0, left: 0, width: "100%", transform: `translateY(${virtualRow.start}px)` }}
          >
            {renderLine(lines[virtualRow.index], virtualRow.index)}
          </div>
        ))}
      </div>
    );
  }

  return (
    <div className="mc-diff-code-body">
      {lines.map((line, colorIndex) => renderLine(line, colorIndex))}
    </div>
  );
};

interface SplitRow {
  left: DiffLine | null;
  right: DiffLine | null;
  leftIndex?: number;
  rightIndex?: number;
}

const DiffHunkDivider = ({ line, inline, gap, onExpand, hunkActions, contextLoading = false, contextError, onRetryContext }: { line: DiffLine; inline?: boolean; gap?: DiffContextGap;
  onExpand?: (gap: DiffContextGap, direction: ContextDirection) => void;
  hunkActions?: (hunkIndex: number, hunkHeader: string) => React.ReactNode;
  contextLoading?: boolean;
  contextError?: string;
  onRetryContext?: () => void; }) => {
  const { t: tr, locale } = useI18n();
  const isEn = locale === "en-US";
  const renderedHunkActions = line.hunkIndex !== undefined && hunkActions ? hunkActions(line.hunkIndex, line.text) : null;
  if (gap) {
    if (gap.remaining === 0) {
      if (!renderedHunkActions) return null;
      return <div className="mc-diff-hunk-divider mc-diff-hunk-action-bar" data-hunk-index={line.hunkIndex}>
        <span className="mc-diff-hunk-range">{line.text}</span>
        <span className="mc-diff-hunk-actions">{renderedHunkActions}</span>
      </div>;
    }
    const expand = (direction: ContextDirection, event: React.MouseEvent) => onExpand!(gap, event.shiftKey ? "all" : direction);
    return <div className="mc-diff-hunk-divider mc-diff-context-divider" data-hunk-index={line.hunkIndex}>
      <button type="button" className="mc-diff-context-label" onClick={event => expand("both", event)}>
        {gap.remaining.toLocaleString()} {tr("行未修改")}
      </button>
      <span className="mc-diff-context-actions">
        {gap.remaining > 20 ? <>
          {gap.allowUp && <button type="button" aria-label={tr("向上展开 20 行")} title={tr("向上展开 20 行")} onClick={event => expand("up", event)}><ArrowUp size={14} /></button>}
          {gap.allowDown && <button type="button" aria-label={tr("向下展开 20 行")} title={tr("向下展开 20 行")} onClick={event => expand("down", event)}><ArrowDown size={14} /></button>}
        </> : <button type="button" aria-label={tr("展开未修改的行")} title={tr("展开未修改的行")}
          onClick={event => expand(gap.allowUp && gap.allowDown ? "both" : gap.allowUp ? "up" : "down", event)}><Rows3 size={14} /></button>}
        {gap.remaining > 20 && <button type="button" onClick={event => expand("all", event)}>{tr("展开全部")}</button>}
      </span>
      {renderedHunkActions && <span className="mc-diff-hunk-actions">{renderedHunkActions}</span>}
    </div>;
  }
  const omitted = Math.max(line.oldGap ?? 0, line.newGap ?? 0);
  if (omitted <= 0 && !renderedHunkActions) return null;
  return <div className="mc-diff-hunk-divider mc-diff-hunk-action-bar" data-hunk-index={line.hunkIndex}>
    <span className="mc-diff-hunk-context-status">
      {omitted > 0 && contextLoading
        ? (isEn ? `Loading ${omitted.toLocaleString()} context lines…` : `正在加载 ${omitted.toLocaleString()} 行上下文…`)
        : omitted > 0
          ? `${omitted.toLocaleString()} ${tr("行未修改")}`
          : line.text}
      {omitted > 0 && contextError && (
        <span className="mc-diff-context-inline-error" role="alert">
          {" · "}
          {isEn ? "Couldn't load context" : "上下文加载失败"}
          {onRetryContext && (
            <button type="button" className="mc-diff-context-inline-retry" onClick={onRetryContext}>
              {tr("重试")}
            </button>
          )}
        </span>
      )}
    </span>
    {renderedHunkActions && <span className="mc-diff-hunk-actions">{renderedHunkActions}</span>}
  </div>;
};

const lineLocations = (line: DiffLine): DiffLineLocation[] => [
  ...(line.oldLine !== undefined ? [{ side: "left" as const, line: line.oldLine }] : []),
  ...(line.newLine !== undefined ? [{ side: "right" as const, line: line.newLine }] : []),
];

const DiffLineGutter = ({ line, filePath, workspaceRoot, side, annotations }: { line: DiffLine; filePath?: string; workspaceRoot?: string; side?: "old" | "new"; annotations: DiffAnnotations }) => {
  const { t: tr } = useI18n();
  const external = useExternalEditor(filePath ?? "", workspaceRoot);
  if (line.oldLine === undefined && line.newLine === undefined) return null;
  return (
    <span className="mc-diff-line-gutter" data-side={side ?? "both"}>
      {side !== "new" && <span className="mc-diff-gutter-side" onPointerEnter={() => { if (line.oldLine !== undefined) annotations.enter({ side: "left", line: line.oldLine }); }}>
        {line.oldLine !== undefined && annotations.utility({ side: "left", line: line.oldLine })}
        <span title={tr("原文件行号")} onClick={event => {
          if ((event.ctrlKey || event.metaKey) && line.oldLine !== undefined && filePath) external?.(line.oldLine);
        }}>{line.oldLine ?? ""}</span>
      </span>}
      {side !== "old" && <span className="mc-diff-gutter-side" onPointerEnter={() => { if (line.newLine !== undefined) annotations.enter({ side: "right", line: line.newLine }); }}>
        {line.newLine !== undefined && annotations.utility({ side: "right", line: line.newLine })}
        {filePath && workspaceRoot !== "" && line.newLine !== undefined ? (
        <button
          type="button"
          title={workspaceRoot && !workspaceRootsEqual(workspaceRoot, useAppStore.getState().workingDirectory) ? tr("在来源工作区打开") : tr("跳到当前代码")}
          aria-label={tr("在编辑器中打开 {v0} 第 {v1} 行", { v0: filePath, v1: line.newLine })}
          onClick={event => {
            if (event.ctrlKey || event.metaKey) external?.(line.newLine!);
            else openDiffSourceFile(filePath, workspaceRoot, line.newLine);
          }}
        >
          {line.newLine}
        </button>
      ) : <span title={tr("当前文件行号")}>{line.newLine ?? ""}</span>}
      </span>}
    </span>
  );
};

const SplitDiffBody = ({ lines, comments, filePath, workspaceRoot, annotations, wordSpans, colorized, contextGaps, onExpandContext, hunkActions, onLineContextMenu, fullContextLoading, fullContextError, onRetryFullContext, scrollRef, virtualized, highlightedLine }: DiffReadingProps) => {
  const workingDirectory = useAppStore((s) => s.workingDirectory);
  const rows = useMemo(() => {
    const result: SplitRow[] = [];
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      if (line.kind === "meta" || line.kind === "hunk") {
        result.push({ left: line, right: line });
        i++;
      } else if (line.kind === "context") {
        result.push({ left: line, right: line, leftIndex: line.lineIndex, rightIndex: line.lineIndex });
        i++;
      } else if (line.kind === "del") {
        const delStart = i;
        while (i < lines.length && lines[i].kind === "del") i++;
        const addStart = i;
        while (i < lines.length && lines[i].kind === "add") i++;
        const dels = lines.slice(delStart, addStart);
        const adds = lines.slice(addStart, i);
        const maxLen = Math.max(dels.length, adds.length);
        for (let j = 0; j < maxLen; j++) {
          result.push({
            left: dels[j] ?? null,
            right: adds[j] ?? null,
            leftIndex: dels[j]?.lineIndex,
            rightIndex: adds[j]?.lineIndex,
          });
        }
      } else if (line.kind === "add") {
        result.push({ left: null, right: line, rightIndex: line.lineIndex });
        i++;
      } else {
        i++;
      }
    }
    return result;
  }, [lines]);

  const commentMap = useMemo(() => {
    if (!comments) return new Map<number, DiffLineCommentData>();
    const map = new Map<number, DiffLineCommentData>();
    for (const c of comments) {
      if (!filePath || workspaceFilePathsEqual(c.filePath, filePath, workingDirectory)) map.set(c.lineIndex, c);
    }
    return map;
  }, [comments, filePath, workingDirectory]);

  const colorizedMap = useMemo(() => {
    const map = new Map<DiffLine, { html?: string; spans: DiffWordSpan[] }>();
    lines.forEach((line, i) => {
      map.set(line, { html: colorized?.[i], spans: wordSpans[i] });
    });
    return map;
  }, [colorized, lines, wordSpans]);

  const virtualizeRows = virtualized && rows.length > DIFF_BODY_VIRTUALIZE_THRESHOLD;
  const virtualizer = useVirtualizer({
    count: virtualizeRows ? rows.length : 0,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => DIFF_BODY_ROW_ESTIMATE_PX,
    overscan: 20,
    initialRect: { width: 900, height: 600 },
  });

  useEffect(() => {
    if (!virtualizeRows || !highlightedLine) return;
    const index = rows.findIndex((row) => (
      highlightedLine.side === "left"
        ? row.left?.oldLine === highlightedLine.line
        : row.right?.newLine === highlightedLine.line
    ));
    if (index >= 0) {
      virtualizer.scrollToIndex(index, { align: "center" });
    }
  }, [virtualizeRows, highlightedLine?.line, highlightedLine?.side, highlightedLine?.nonce, rows, virtualizer]);

  const renderRow = (row: SplitRow, i: number) => {
    if (row.left?.kind === "hunk") return <DiffHunkDivider key={i} line={row.left} gap={contextGaps.get(row.left)} onExpand={onExpandContext} hunkActions={hunkActions}
      contextLoading={fullContextLoading} contextError={fullContextError} onRetryContext={onRetryFullContext} />;
    const commentLineIndices = row.leftIndex === row.rightIndex
      ? [row.leftIndex]
      : [row.leftIndex, row.rightIndex];
    return (
      <div key={i}>
        <div className="grid grid-cols-2">
          <SplitRowPair row={row} colorizedMap={colorizedMap} annotations={annotations} filePath={filePath} workspaceRoot={workspaceRoot} onLineContextMenu={onLineContextMenu} highlightedLine={highlightedLine} />
        </div>
        {commentLineIndices.map((lineIdx) => lineIdx != null && commentMap.has(lineIdx) && (
          <div key={lineIdx} className="py-1 px-2.5 pl-3.5" style={{ background: "color-mix(in oklch, var(--accent-primary) 8%, var(--surface-base))", borderLeft: "3px solid var(--accent-primary)", fontSize: "var(--text-xs)", color: "var(--text-secondary)" }}>
            {commentMap.get(lineIdx)!.models ? commentMap.get(lineIdx)!.models!.map((comment, index) => <CodeReviewCommentCard key={index} comment={comment} filePath={filePath} workspaceRoot={workspaceRoot} />) : commentMap.get(lineIdx)!.content}
          </div>
        ))}
        {annotations.render([
          ...(row.left?.oldLine !== undefined ? [{ side: "left" as const, line: row.left.oldLine }] : []),
          ...(row.right?.newLine !== undefined ? [{ side: "right" as const, line: row.right.newLine }] : []),
        ])}
      </div>
    );
  };

  if (virtualizeRows) {
    return (
      <div className="mc-diff-code-body mc-diff-code-body-virtual" style={{ height: virtualizer.getTotalSize(), position: "relative" }}>
        {virtualizer.getVirtualItems().map((virtualRow) => (
          <div
            key={virtualRow.key}
            data-index={virtualRow.index}
            ref={virtualizer.measureElement}
            style={{ position: "absolute", top: 0, left: 0, width: "100%", transform: `translateY(${virtualRow.start}px)` }}
          >
            {renderRow(rows[virtualRow.index], virtualRow.index)}
          </div>
        ))}
      </div>
    );
  }

  return (
    <div className="mc-diff-code-body">
      {rows.map((row, i) => renderRow(row, i))}
    </div>
  );
};

const SplitRowPair = ({ row, colorizedMap, annotations, filePath, workspaceRoot, onLineContextMenu, highlightedLine }: { row: SplitRow; colorizedMap: Map<DiffLine, { html?: string; spans: DiffWordSpan[] }>; annotations: DiffAnnotations; filePath?: string; workspaceRoot?: string; onLineContextMenu?: (event: React.MouseEvent<HTMLDivElement>, line: DiffLine, side: "left" | "right") => void; highlightedLine?: DiffHighlightedLine | null }) => {
  const renderCell = (line: DiffLine | null, side: "left" | "right", lineIndex?: number) => {
    if (!line) {
      return <div className="mc-diff-empty-code-cell px-2" style={{ background: "var(--surface-soft)" }} />;
    }
    if (line.kind === "hunk" || line.kind === "meta") {
      return (
        <div className="px-2 whitespace-pre-wrap break-words" style={{ background: bgForKind(line.kind), color: colorForKind(line.kind) }}>
          {line.text}
        </div>
      );
    }
    const bg = side === "left" && line.kind === "del"
      ? "var(--diff-removed-background)"
      : side === "right" && line.kind === "add"
        ? "var(--diff-added-background)"
        : "transparent";
    const presentation = colorizedMap.get(line)!;
    const readingIndex = lineIndex ?? `full:${line.unifiedIndex}`;
    const lineNumber = side === "left" ? line.oldLine : line.newLine;
    const location = lineNumber === undefined ? undefined : { side, line: lineNumber };
    const isDeepLinkHighlighted = Boolean(
      highlightedLine && highlightedLine.side === side && lineNumber === highlightedLine.line,
    );
    return (
      <div className="mc-diff-code-row" data-diff-kind={line.kind} data-diff-index={readingIndex}
        data-diff-line-number={lineNumber} data-diff-line-side={side}
        data-diff-old-line={side === "left" ? line.oldLine : undefined}
        data-diff-new-line={side === "right" ? line.newLine : undefined}
        data-diff-deep-link-highlight={isDeepLinkHighlighted ? "true" : undefined}
        data-diff-selected={isDeepLinkHighlighted || (location && annotations.selected(location)) || undefined}
        onPointerEnter={() => { if (location) annotations.enter(location); }} style={{ background: bg }}>
      <div className="mc-diff-gutter-cell"><DiffLineGutter line={line} filePath={filePath} workspaceRoot={workspaceRoot} annotations={annotations} side={side === "left" ? "old" : "new"} /></div>
      <div
        className="mc-diff-code-content px-2 whitespace-pre-wrap break-words"
        onContextMenu={(event) => onLineContextMenu?.(event, line, side)}
      >
        <DiffLineText textKey={`${readingIndex}:${side === "left" ? "old" : "new"}`}
          text={line.text} html={presentation.html} spans={presentation.spans} />
      </div>
      </div>
    );
  };

  return (
    <>
      {renderCell(row.left, "left", row.leftIndex)}
      {renderCell(row.right, "right", row.rightIndex)}
    </>
  );
};

const iconButtonStyle: React.CSSProperties = {
  width: 26,
  height: 24,
  border: 0,
  borderRadius: 4,
  color: "var(--text-muted)",
  cursor: "pointer",
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  padding: 0,
};

const rejectButtonStyle: React.CSSProperties = {
  background: "var(--surface-soft)",
  color: "var(--text-primary)",
  border: "1px solid var(--border-subtle)",
  borderRadius: 4,
  padding: "3px 9px",
  cursor: "pointer",
  fontSize: "var(--text-xs)",
  display: "inline-flex",
  alignItems: "center",
  gap: 5,
};

const acceptButtonStyle: React.CSSProperties = {
  ...rejectButtonStyle,
  background: "var(--diff-added-foreground)",
  border: "1px solid var(--diff-added-foreground)",
  color: "var(--text-on-accent)",
};

const smallActionButtonStyle: React.CSSProperties = {
  ...rejectButtonStyle,
  padding: "3px 7px",
  gap: 4,
  height: 22,
  whiteSpace: "nowrap",
};

const fileDecisionBtnStyle: React.CSSProperties = {
  width: 22,
  height: 22,
  border: 0,
  borderRadius: 4,
  cursor: "pointer",
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  padding: 0,
  flexShrink: 0,
};

const diffToolbarStyle: React.CSSProperties = {
  minHeight: 34,
  borderBottom: "1px solid var(--border-subtle)",
  background: "var(--diff-view-background)",
};

const scopeTriggerStyle: React.CSSProperties = {
  minHeight: 28,
  maxWidth: 210,
  display: "inline-flex",
  alignItems: "center",
  gap: 6,
  border: 0,
  borderRadius: 4,
  color: "var(--text-primary)",
  fontSize: "var(--text-xs)",
  fontWeight: "var(--fw-semibold)",
  padding: "0 6px",
  cursor: "pointer",
};

const firstChangedLine = (lines: DiffLine[], deleted = false): number =>
  lines.find(line => deleted ? line.kind === "del" : line.kind === "add")?.[deleted ? "oldLine" : "newLine"] ?? 1;

const useExternalEditor = (path: string, workspaceRoot: string | undefined) => {
  const { preferences, targets } = useContext(DiffOpenPreferencesContext);
  const preferred = preferences && preferredFileTargetForWorkspace(preferences, workspaceRoot ?? useAppStore.getState().workingDirectory);
  const editor = targets?.fileOpenTargets.find(target => target.id === preferred && target.id !== "minicode" && target.kind === "editor");
  return editor && !runtime()?.remoteHost && workspaceRoot !== ""
    ? (line: number) => void openPreferredFile(path, workspaceRoot, line, undefined, { targetId: editor.id }) : undefined;
};

const DiffHeaderActions = ({ path, workspaceRoot, lines, deleted, open, onToggle, fullReview = false }: {
  path: string; workspaceRoot?: string; lines: DiffLine[]; deleted?: boolean; open: boolean; onToggle: () => void; fullReview?: boolean;
}) => {
  const external = useExternalEditor(path, workspaceRoot);
  const fileReview = useContext(FileWorkspaceReviewContext);
  const line = firstChangedLine(lines, deleted);
  return workspaceRoot === "" ? null : <ChangesFileActions path={path} open={open} onToggle={onToggle}
    onOpen={() => fileReview ? useAppStore.getState().openWorkspaceFileTab(fileReview.owner,
      workspaceFileAbsolutePath({ ...fileReview.owner, browserRoot: fileReview.root }, path), undefined, line) : openDiffSourceFile(path, workspaceRoot, line)}
    onOpenExternal={!fullReview && external ? () => external(line) : undefined} />;
};

const DiffFileSection = ({ path, oldPath, comparisonId, additions, deletions, open, onToggle, label = path, actions, children, workspaceRoot, deleted, untracked, onDeleteFile, firstLine }: {
  path: string; additions?: number; deletions?: number; open: boolean; onToggle: () => void;
  oldPath?: string; comparisonId?: string; workspaceRoot?: string; deleted?: boolean; untracked?: boolean; onDeleteFile?: () => void; firstLine?: number;
  label?: string; actions?: React.ReactNode; children: React.ReactNode;
}) => {
  const { t: tr } = useI18n();
  const contentId = useId();
  const currentWorkspace = useAppStore(state => state.workingDirectory);
  const fileReview = useContext(FileWorkspaceReviewContext);
  const { preferences } = useContext(DiffOpenPreferencesContext);
  const sectionRef = useRef<HTMLElement>(null);
  const navigation = useContext(ChangesNavigationContext);
  const isViewed = navigation?.viewed?.isViewed(path) ?? false;
  const resolvedComparisonId = comparisonId ?? navigation?.comparisonId;
  const disclosure = useProcessDisclosure(open, true);
  useLayoutEffect(() => {
    if (navigation?.jump?.path === path) sectionRef.current!.scrollIntoView({ block: "start" });
  }, [navigation?.jump, path]);
  const separator = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return <DiffFileContextMenu path={path} workspaceRoot={workspaceRoot ?? currentWorkspace} deleted={deleted} untracked={untracked} onDeleteFile={onDeleteFile} firstChangedLine={firstLine} preferences={preferences}
    canRequestChanges={!fileReview} onOpenFile={fileReview ? line => useAppStore.getState().openWorkspaceFileTab(fileReview.owner,
      workspaceFileAbsolutePath({ ...fileReview.owner, browserRoot: fileReview.root }, path), undefined, line) : undefined}>
    <section ref={sectionRef} className="mc-diff-file-section" data-open={open} data-viewed={isViewed ? "true" : undefined} data-path={path} data-old-path={oldPath || undefined} data-review-comparison-id={resolvedComparisonId || undefined} aria-label={label}>
    <div className="mc-diff-file-section-heading">
      <button type="button" className="mc-diff-file-section-trigger" aria-label={label} title={path}
        aria-expanded={open} aria-controls={contentId} onClick={() => { navigation?.onActivate(path); onToggle(); }}>
        {fileIcon(path, { size: 18, className: "diff-file-icon" })}
        <span className="mc-diff-section-path">
          {oldPath && <><span className="mc-diff-section-old-path" title={oldPath}>{oldPath}</span><span className="mc-diff-rename-arrow" aria-hidden="true">→</span></>}
          {separator >= 0 && <span className="mc-diff-section-directory"><span>{path.slice(0, separator + 1)}</span></span>}
          <span className="mc-diff-section-filename">{path.slice(separator + 1)}</span>
        </span>
        <span className="mc-diff-file-counts">
          {additions != null && <span className="mc-diff-added">+{additions}</span>}
          {deletions != null && <span className="mc-diff-removed">-{deletions}</span>}
        </span>
        <ChevronDown className="mc-diff-file-disclosure" size={13} aria-hidden="true" />
      </button>
      {navigation?.viewed && (
        <label className="mc-diff-viewed-toggle" title={tr(isViewed ? "取消已查看" : "标记为已查看")}
          onClick={(event) => event.stopPropagation()}>
          <input type="checkbox" checked={isViewed} aria-label={tr(isViewed ? "取消已查看 {v0}" : "标记 {v0} 为已查看", { v0: path })}
            onChange={() => navigation.viewed!.toggleViewed(path)} />
          <span>{tr("已查看")}</span>
        </label>
      )}
      {actions && <div className="mc-diff-file-section-actions">{actions}</div>}
    </div>
    <div ref={disclosure.element} id={contentId} className="mc-diff-file-section-body" aria-hidden={!open}>
      <div className="mc-diff-file-section-content">{disclosure.mounted && children}</div>
    </div>
  </section></DiffFileContextMenu>;
};

const ReadOnlyReviewTab = ({ review, viewMode }: { review: DiffReviewState; viewMode: DiffViewMode }) => {
  const { t: tr } = useI18n();
  const workingDirectory = useAppStore((state) => state.workingDirectory);
  const files: DiffReviewState["files"] = review.codeReview ? [...review.files, ...(review.modelComments ?? [])
    .filter((comment, index, comments) => !review.files.some(file => diffFilePathsEqual(file.path, comment.file, review.workspaceRoot))
      && comments.findIndex(other => diffFilePathsEqual(other.file, comment.file, review.workspaceRoot)) === index)
    .map(comment => ({ path: comment.file, patch: "" }))] : review.files.length ? review.files : [{
    path: extractFilePathFromDiff(parseUnifiedDiff(review.diff)) || "Diff", patch: review.diff,
  }];
  const selected = files.find((file) => diffFilePathsEqual(file.path, review.selectedPath, review.workspaceRoot ?? workingDirectory))?.path ?? files[0]?.path;
  const { openPaths, setFileOpen, visiblePath } = useContext(ChangesNavigationContext)!;
  useEffect(() => {
    if (review.selectedPath && selected) setFileOpen(selected, true);
  }, [review.selectedPath]);
  return <div className="mc-diff-file-sections mc-diff-review-sections">
    {review.codeReview && review.error && <div className="code-review-error" role="alert">{review.error}</div>}
    {review.codeReview && !files.length && !review.error && <div className="code-review-empty">{tr("没有可显示的更改。")}</div>}
    {review.toolName === tr("工作区比较") && <div style={{ color: "var(--text-muted)", fontSize: "var(--text-xs)" }}>{tr("工作区比较")}</div>}
    {review.truncated && <div role="note" style={{ color: "var(--text-muted)", fontSize: "var(--text-xs)" }}>{tr("不完整历史Diff：保存的差异已截断，无法撤销。")}</div>}
    {files.filter(file => visiblePath === undefined || file.path === visiblePath).map((file) => <ReadOnlyReviewFile key={file.path}
      file={file} review={review} viewMode={viewMode} open={openPaths.has(file.path)}
      onToggle={() => {
        const open = !openPaths.has(file.path);
        setFileOpen(file.path, open);
        if (open) useAppStore.getState().setDiffReviewSelectedPath(file.path);
      }} />)}

  </div>;
};

const ReadOnlyReviewFile = ({ file, review, viewMode, open, onToggle }: {
  file: DiffReviewState["files"][number]; review: DiffReviewState; viewMode: DiffViewMode;
  open: boolean; onToggle: () => void;
}) => {
  const { t: tr } = useI18n();
  useEffect(() => {
    if (open && !file.patch && !review.codeReview && review.workspaceRoot !== "") sendClientCommand({ type: "approval.file_diff", tool_call_id: review.requestId,
      path: file.path, conversation_id: review.conversationId, turn_id: review.turnId });
  }, [open, file.patch, file.path, review.requestId, review.conversationId, review.turnId, review.workspaceRoot]);
  const lines = useMemo(() => parseUnifiedDiff(file.patch ?? ""), [file.patch]);
  const modelComments = (review.modelComments ?? []).filter(comment => diffFilePathsEqual(comment.file, file.path, review.workspaceRoot));
  const attached = new Map<number, DiffLineCommentData>();
  const unplaced = modelComments.filter(comment => {
    const line = lines.find(candidate => candidate.lineIndex !== undefined && candidate.newLine === comment.end);
    if (!line) return true;
    const index = line.lineIndex!;
    const content = `${comment.title}\n\n${comment.body}`;
    const previous = attached.get(index);
    attached.set(index, { filePath: file.path, lineIndex: index, models: [...(previous?.models ?? []), comment],
      content: previous ? `${previous.content}\n\n${content}` : content });
    return false;
  });
  const additions = file.additions ?? lines.filter((line) => line.kind === "add").length;
  const deletions = file.deletions ?? lines.filter((line) => line.kind === "del").length;
  const deleted = patchDeletesFile(file.patch ?? "");
  const oldPath = (file as { oldPath?: string; previousPath?: string }).oldPath
    ?? (file as { previousPath?: string }).previousPath
    ?? extractOldPathFromPatch(file.patch);
  return <DiffFileSection path={file.path} oldPath={oldPath} comparisonId={review.requestId} additions={additions} deletions={deletions} open={open} onToggle={onToggle}
    workspaceRoot={review.workspaceRoot} deleted={deleted} firstLine={firstChangedLine(lines, deleted)}
    actions={<DiffHeaderActions path={file.path} workspaceRoot={review.workspaceRoot} lines={lines} deleted={deleted} open={open} onToggle={onToggle} fullReview={Boolean(review.codeReview)} />}>
    {unplaced.map((comment, index) => <div key={index} className="code-review-comment" data-code-review-comment data-code-review-file={file.path} data-code-review-line={comment.end}>
      <MarkdownRenderer content={`${comment.title}\n\n${comment.body}`} workspaceRoot={review.workspaceRoot} conversationId={review.conversationId} />
    </div>)}
    {file.patch ? <DiffBody lines={lines} annotationSourceKey={`review:${review.requestId}:${file.path}`} comments={[...attached.values()]} viewMode={viewMode} rawPatch={file.patch} filePath={file.path} oldPath={oldPath} comparisonId={review.requestId} workspaceRoot={review.workspaceRoot}
      conversationId={review.conversationId} annotationMode="conversation" inline />
      : <div className="mc-diff-file-loading">{review.codeReview ? tr("该文件未出现在本次比较中。") : review.workspaceRoot === "" ? tr("这份记录没有保存该文件的差异。") : tr("正在加载文件差异...")}</div>}
  </DiffFileSection>;
};

// ── Review Tab ───────────────────────────────────────────────────

import type { DiffReviewState } from "../stores/types";

const ReviewTab = ({ diffReview, viewMode }: { diffReview: DiffReviewState | null; viewMode: DiffViewMode }) => {
  const { t: tr } = useI18n();
  if (!diffReview) {
    return (
      <div className="flex-1 grid place-items-center p-4" style={{ color: "var(--text-muted)", fontSize: "var(--text-sm)" }}>
        {tr("暂无待审阅的改动。需要审批的 Diff 会显示在这里。")}</div>
    );
  }

  if (diffReview.mode === "view" || diffReview.status === "viewing") return <ReadOnlyReviewTab key={diffReview.requestId} review={diffReview} viewMode={viewMode} />;

  return <ActiveReviewTab key={diffReview.requestId} diffReview={diffReview} viewMode={viewMode} />;
};

const ActiveReviewTab = ({ diffReview, viewMode }: { diffReview: DiffReviewState; viewMode: DiffViewMode }) => {
  const { t: tr } = useI18n();
  const workingDirectory = useAppStore((s) => s.workingDirectory);
  const conversationId = useAppStore((s) => s.conversationId);


  const selectedFile = useMemo(
    () => diffReview.files.find((file) =>
      diffFilePathsEqual(file.path, diffReview.selectedPath, workingDirectory),
    ),
    [diffReview.files, diffReview.selectedPath, workingDirectory],
  );
  const diff = selectedFile?.patch || diffReview.diff;
  const parsed = useMemo(() => parseUnifiedDiff(diff), [diff]);
  const { plus, minus } = useMemo(
    () => parsed.reduce(
      (acc, line) => {
        if (line.kind === "add") acc.plus += 1;
        if (line.kind === "del") acc.minus += 1;
        return acc;
      },
      { plus: 0, minus: 0 },
    ),
    [parsed],
  );
  const needsFetch = selectedFile && !selectedFile.patch;
  const comments = diffReview.lineComments ?? [];
  const isReadOnly = diffReview.mode === "view" || diffReview.status === "viewing";
  const isSubmitted = diffReview.status === "submitted";
  const decidedFileCount = diffReview.files.filter((file) =>
    diffFileDecisionForPath(diffReview.fileDecisions, file.path, workingDirectory),
  ).length;
  const allFilesDecided = decidedFileCount >= diffReview.files.length;


  return (
    <div className="mc-diff-review-layout h-full grid min-h-0 overflow-hidden" data-has-files={diffReview.files.length > 0 ? "true" : "false"}>
      {diffReview.files.length > 0 && (
        <aside className="mc-diff-review-files min-h-0 overflow-hidden flex flex-col">
          <div className="mc-diff-files-heading">
            <FileDiff size={14} color="var(--text-muted)" />
            <span className="flex-1 font-medium" style={{ color: "var(--text-secondary)" }}>{isReadOnly ? "Diff" : tr("Diff 审阅")}</span>
            <span style={{ color: "var(--text-muted)" }}>{diffReview.files.length}</span>
          </div>
          <div className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden">
            {diffReview.files.map((file) => {
              const decision = diffFileDecisionForPath(diffReview.fileDecisions, file.path, workingDirectory);
              return (
                <div key={file.path} className="mc-diff-file-row">
                  <button
                    type="button"
                    onClick={() => {
                      useAppStore.getState().setDiffReviewSelectedPath(file.path);
                      if (!file.patch) {
                        sendClientCommand({
                          type: "approval.file_diff",
                          tool_call_id: diffReview.requestId,
                          path: file.path,
                          conversation_id: diffReview.conversationId,
                          turn_id: diffReview.turnId,
                        });
                      }
                    }}
                    title={file.path}
                    className="mc-diff-file-item"
                    data-active={workspaceFilePathsEqual(file.path, diffReview.selectedPath, workingDirectory) || undefined}
                  >
                    <div className="mc-diff-file-path">
                      {fileIcon(file.path, { size: 15, className: "diff-file-icon" })}
                      <span className="overflow-hidden text-ellipsis whitespace-nowrap">{file.path}</span>
                    </div>
                    <div className="mc-diff-file-counts">
                      {file.additions != null && <span style={{ color: "var(--diff-added-foreground)" }}>+{file.additions}</span>}
                      {file.deletions != null && <span style={{ color: "var(--diff-removed-foreground)" }}>-{file.deletions}</span>}
                      {file.isLarge && <span>{tr("大文件")}</span>}
                    </div>
                  </button>
                  {!isReadOnly && (
                    <>
                      <button
                        type="button"
                        title={tr("接受文件")}
                        aria-label={tr("接受文件 {v0}", { v0: file.path })}
                        onClick={(e) => { e.stopPropagation(); useAppStore.getState().setDiffFileDecision(file.path, "approved"); }}
                        style={{ ...fileDecisionBtnStyle, color: decision === "approved" ? "var(--text-on-accent)" : "var(--diff-added-foreground)", background: decision === "approved" ? "var(--diff-added-foreground)" : "transparent" }}
                      >
                        <CheckCircle size={14} />
                      </button>
                      <button
                        type="button"
                        title={tr("拒绝文件")}
                        aria-label={tr("拒绝文件 {v0}", { v0: file.path })}
                        onClick={(e) => { e.stopPropagation(); useAppStore.getState().setDiffFileDecision(file.path, "rejected"); }}
                        style={{ ...fileDecisionBtnStyle, color: decision === "rejected" ? "var(--text-on-accent)" : "var(--diff-removed-foreground)", background: decision === "rejected" ? "var(--diff-removed-foreground)" : "transparent" }}
                      >
                        <XCircle size={14} />
                      </button>
                    </>
                  )}
                </div>
              );
            })}

          </div>
          {!isReadOnly && decidedFileCount > 0 && (
            <button
              type="button"
              onClick={() => useAppStore.getState().submitPartialApproval()}
              disabled={!allFilesDecided || isSubmitted}
              className="mt-2.5 w-full px-2.5 py-1.5"
              style={{
                border: "1px solid var(--accent-primary)",
                borderRadius: "var(--radius-sm, 4px)",
                background: allFilesDecided ? "var(--accent-primary)" : "transparent",
                color: allFilesDecided ? "var(--text-on-accent)" : "var(--accent-primary)",
                fontSize: "var(--text-xs)",
                cursor: allFilesDecided && !isSubmitted ? "pointer" : "not-allowed",
                opacity: allFilesDecided && !isSubmitted ? 1 : 0.5,
              }}
            >
              {isSubmitted ? tr("提交中...") : tr("提交审查 ({v0}/{v1})", { v0: decidedFileCount, v1: diffReview.files.length })}
            </button>
          )}
        </aside>
      )}

      <main className="min-w-0 min-h-0 overflow-hidden flex flex-col">
        <div className="mc-diff-review-header">
          <span className="font-medium" style={{ color: "var(--text-secondary)" }}>{isReadOnly ? (diffReview.toolName || tr("工具")) : tr("{v0}审批", { v0: diffReview.toolName || tr("工具") })}</span>
          {plus > 0 && <span style={{ color: "var(--diff-added-foreground)" }}>+{plus}</span>}
          {minus > 0 && <span style={{ color: "var(--diff-removed-foreground)" }}>-{minus}</span>}
          <span className="flex-1" />
          {selectedFile && diffReview.workspaceRoot !== "" && (
            <button
              type="button"
              onClick={() => openDiffSourceFile(selectedFile.path, diffReview.workspaceRoot)}
              title={tr("在编辑器中打开文件")} aria-label={tr("在编辑器中打开文件")} className="mc-diff-icon-action" style={iconButtonStyle}
            >
              <ExternalLink size={14} />
            </button>
          )}
          {diffReview.status === "error" && diffReview.error && (
            <span className="mc-diff-review-error" role="alert" style={{ color: "var(--diff-removed-foreground)" }}>{diffReview.error}</span>
          )}
          {!isReadOnly && isSubmitted && <span style={{ color: "var(--text-muted)" }}>{tr("已提交")}</span>}
          {!isReadOnly && (
            <div className="mc-diff-review-actions">
              <button type="button" disabled={isSubmitted} onClick={() => respond(diffReview.requestId, false)} style={{ ...rejectButtonStyle, opacity: isSubmitted ? 0.6 : 1 }}><X size={14} /> {tr("全部拒绝")}</button>
              <button type="button" disabled={isSubmitted} onClick={() => respond(diffReview.requestId, true)} style={{ ...acceptButtonStyle, opacity: isSubmitted ? 0.6 : 1 }}><Check size={14} /> {tr("全部接受")}</button>
              {comments.length > 0 && (
                <button type="button" disabled={isSubmitted} onClick={() => useAppStore.getState().submitDiffReviewWithComments()} style={{ ...acceptButtonStyle, background: "var(--accent-primary)", borderColor: "var(--accent-primary)", opacity: isSubmitted ? 0.6 : 1 }}>
                  <MessageCircle size={14} /> {tr("提交意见 (")}{comments.length})
                </button>
              )}
            </div>
          )}
        </div>
        {needsFetch ? (
          <div className="flex-1 grid place-items-center" style={{ color: "var(--text-muted)", fontSize: "var(--text-sm)" }}>{tr("正在加载文件差异...")}</div>
        ) : (
          <DiffBody
            lines={parsed}
            annotationSourceKey={`approval:${diffReview.requestId}:${diffReview.selectedPath ?? ""}`}
            viewMode={viewMode}
            rawPatch={diff}
            approvalComments={comments}
            annotationMode="approval"
            commentsEnabled={!isSubmitted}
            conversationId={diffReview.conversationId}
            filePath={diffReview.selectedPath}
            workspaceRoot={diffReview.workspaceRoot}
          />
        )}
      </main>
    </div>
  );
};

// ── History Tab ──────────────────────────────────────────────────

const HistoryTab = ({ turn, turnNumber, viewMode }: { turn?: HistoryDiffTurn; turnNumber: number; viewMode: DiffViewMode }) => {
  const { t: tr } = useI18n();
  const conversationId = useAppStore((state) => state.conversationId);
  const { openPaths, setFileOpen, visiblePath } = useContext(ChangesNavigationContext)!;
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const request = useRef<AbortController | null>(null);
  const deferredKey = JSON.stringify(turn?.deferredDiff);
  const hasOpenFiles = openPaths.size > 0;
  useEffect(() => {
    setLoading(false); setError("");
    return () => { request.current?.abort(); request.current = null; };
  }, [turn?.id, conversationId]);
  useEffect(() => {
    if (turn?.deferredDiff && hasOpenFiles) {
      const pending = new AbortController();
      request.current = pending;
      setLoading(true); setError("");
      void loadMessageTurnDiff(turn.deferredDiff, pending.signal).catch(failure => {
        if (pending.signal.aborted) return;
        setError(failure instanceof Error ? failure.message : tr("无法加载历史差异"));
      }).finally(() => {
        if (request.current === pending) { request.current = null; setLoading(false); }
      });
      return () => { pending.abort(); if (request.current === pending) request.current = null; };
    } else setLoading(false);
  }, [deferredKey, hasOpenFiles]);
  const toggleFile = (path: string) => {
    setFileOpen(path, !openPaths.has(path));
  };
  if (!turn) return <div className="flex-1 grid place-items-center p-4">
    <EmptyState compact icon={<GitCompare size={20} />} title={tr("暂无轮次记录")} hint={tr("完成对话后，可以按轮次查看修改。")} />
  </div>;
  if (!turn.files.length) return <div className="flex-1 grid place-items-center p-4">
    <EmptyState compact icon={<GitCompare size={20} />} title={tr("这一轮没有文件修改")} hint={tr("可以选择其他轮次查看。")} />
  </div>;
  return <div className="mc-diff-file-sections">
    {turn.source === "workspace_snapshot" && <div style={{ color: "var(--text-muted)", fontSize: "var(--text-xs)" }}>{tr("工作区比较")}</div>}
    {turn.truncated && <div role="note" style={{ color: "var(--text-muted)", fontSize: "var(--text-xs)" }}>{tr("不完整历史Diff：保存的差异已截断，无法撤销。")}</div>}
    {loading && <div style={{ color: "var(--text-muted)", fontSize: "var(--text-xs)" }}>{tr("正在加载历史差异…")}</div>}
    {error && <div role="alert" style={{ color: "var(--state-danger)" }}>{error}</div>}
    {turn.files.filter(file => visiblePath === undefined || file.path === visiblePath).map((file) => <HistoryFileDiff key={`${turn.id}:${file.path}`} file={file} turnNumber={turnNumber}
      viewMode={viewMode} open={openPaths.has(file.path)} onToggle={() => void toggleFile(file.path)} />)}
  </div>;
};

const HistoryFileDiff = ({ file, turnNumber, viewMode, open, onToggle }: {
  file: HistoryDiffTurn["files"][number]; turnNumber: number; viewMode: DiffViewMode; open: boolean; onToggle: () => void;
}) => {
  const { t: tr } = useI18n();
  const revisions = useMemo(() => file.revisions.map((revision) => ({ ...revision, lines: parseUnifiedDiff(revision.diff) })), [file]);
  const totals = revisions.reduce((sum, revision) => {
    sum.plus += revision.lines.filter((line) => line.kind === "add").length;
    sum.minus += revision.lines.filter((line) => line.kind === "del").length;
    return sum;
  }, { plus: 0, minus: 0 });
  return <DiffFileSection path={file.path || tr("未标注文件路径")} additions={file.additions ?? totals.plus} deletions={file.deletions ?? totals.minus}
    firstLine={firstChangedLine(revisions.flatMap(revision => revision.lines))}
    open={open} onToggle={onToggle} actions={file.path && <DiffHeaderActions path={file.path} lines={revisions.flatMap(revision => revision.lines)} open={open} onToggle={onToggle} />}>
    {revisions.map((revision, index) => <div key={revision.id}>
      {revisions.length > 1 && <div className="mc-diff-revision-label">{tr("第") + " "}{index + 1} {tr("次编辑")}</div>}
      <DiffBody lines={revision.lines} annotationSourceKey={`history:${revision.id}:${file.path}`} viewMode={viewMode} rawPatch={revision.diff} annotationMode="conversation" inline
        filePath={file.path || undefined} />
    </div>)}
  </DiffFileSection>;
};

const GitChangesTab = ({
  viewMode,
  comparison,
  selection,
  filterGeneratedFiles = false,
  omitUntrackedActive = false,
  untrackedPathSet,
  onRetry,
  onGitInitialized,
}: {
  viewMode: DiffViewMode;
  comparison?: GitComparisonState;
  selection: GitReviewSelection;
  filterGeneratedFiles?: boolean;
  omitUntrackedActive?: boolean;
  untrackedPathSet?: ReadonlySet<string>;
  onRetry?: () => void;
  onGitInitialized?: () => void;
}) => {
  const { t: tr, locale, formatMessage } = useI18n();
  const isEn = locale === "en-US";
  const gitChanges = useAppStore(s => s.gitChanges);
  const workspaceRoot = useAppStore(s => s.workingDirectory);
  const conversationId = useAppStore(s => s.conversationId);
  const expanded = useAppStore(s => s.rightPanelExpanded && s.rightPanelOpen);
  const navigation = useContext(ChangesNavigationContext)!;
  const [pendingAction, setPendingAction] = useState<string | null>(null);
  const [patchFailure, setPatchFailure] = useState<PatchFailureDetails | null>(null);
  const pendingActionRef = useRef<string | null>(null);
  const selectionScopeKey = JSON.stringify([selection.source, selection.baseBranch ?? "", selection.commitSha ?? ""]);
  const lastValidRef = useRef<{ scope: string; comparison: GitComparisonState } | null>(null);
  if (comparison && !comparison.error && !comparison.loading && (comparison.files.length > 0 || comparison.snapshot)) {
    lastValidRef.current = { scope: selectionScopeKey, comparison };
  }
  const staleComparison = comparison?.error && lastValidRef.current?.scope === selectionScopeKey
    ? lastValidRef.current.comparison
    : undefined;
  const effectiveComparison = staleComparison ?? comparison;
  const rawFiles = effectiveComparison?.files ?? [];
  const files = useMemo(() => rawFiles.filter((file) => {
    if (omitUntrackedActive && untrackedPathSet?.has(file.path)) return false;
    if (filterGeneratedFiles && isGeneratedDiffFile(file.path)) return false;
    return true;
  }), [rawFiles, omitUntrackedActive, untrackedPathSet, filterGeneratedFiles]);
  const source = selection.source;
  const snapshot = effectiveComparison?.snapshot;
  const deleteUntrackedFile = async (filePath: string) => {
    if (!workspaceRoot || pendingActionRef.current) return;
    const { showConfirm } = await import("../overlays/DialogService");
    const confirmed = await showConfirm({
      title: formatMessage({ id: "codex.review.deleteFile.confirmationTitle" }),
      message: formatMessage({ id: "codex.review.deleteFile.confirmationMessage" }, { path: filePath }),
      confirmLabel: formatMessage({ id: "codex.review.deleteFile.confirm" }),
      cancelLabel: tr("取消"),
      danger: true,
    });
    if (!confirmed) return;
    pendingActionRef.current = "delete_untracked";
    setPendingAction("delete_untracked");
    try {
      await deleteWorkspacePath(filePath, workspaceRoot);
      pushToast(formatMessage({ id: "codex.review.deleteFile.success" }, { path: filePath }), "success", 3000);
      useAppStore.getState().requestGitChanges();
      useAppStore.getState().requestGitComparison(selection);
      useAppStore.getState().invalidateGitOverview(workspaceRoot);
    } catch {
      pushToast(formatMessage({ id: "codex.review.deleteFile.error" }, { path: filePath }), "error", 5000);
    } finally {
      pendingActionRef.current = null;
      setPendingAction(null);
    }
  };
  const runAction = async (
    type:
      | "diff.git_stage_file"
      | "diff.git_unstage_file"
      | "diff.git_stage_hunk"
      | "diff.git_unstage_hunk"
      | "diff.git_stage_all"
      | "diff.git_unstage_all"
      | "diff.git_revert_file"
      | "diff.git_revert_hunk"
      | "diff.git_revert_all",
    path?: string,
    options?: { hunkIndex?: number; hunkHeader?: string },
  ) => {
    if (!snapshot || pendingActionRef.current) return;
    const current = useAppStore.getState();
    if (current.conversationId !== conversationId || !workspaceRootsEqual(current.workingDirectory, workspaceRoot)) return;
    if (snapshot.conversationId !== current.conversationId || !workspaceRootsEqual(snapshot.workspaceRoot, current.workingDirectory)
      || current.pendingConversationSwitchId || current.pendingConversationCreateId) return;
    pendingActionRef.current = type; setPendingAction(type);
    try {
      const result = await sendClientCommandAwaitResult({ type, path,
        source: snapshot.source, snapshot_generation: snapshot.generation,
        environment_id: snapshot.environmentId, cwd_uri: snapshot.cwdUri,
        confirmed: type === "diff.git_revert_file" || type === "diff.git_revert_hunk" || type === "diff.git_revert_all" ? true : undefined,
        ...(options?.hunkIndex !== undefined ? {
          hunk_index: options.hunkIndex,
          ...(options.hunkHeader ? { hunk_header: options.hunkHeader } : {}),
        } : {}),
        conversation_id: snapshot.conversationId, workspace: snapshot.workspaceRoot,
      }, type, { silent: true });
      if (!commandResultSucceeded(result)) {
        setPatchFailure(extractPatchFailureDetails(type, result, path));
        throw new Error(result.message || tr("Git 操作失败"));
      }
      setPatchFailure(null);
    } catch (error) {
      pushToast(error instanceof Error ? error.message : tr("Git 操作失败"), "error", 5000);
    } finally { pendingActionRef.current = null; setPendingAction(null); }
  };
  const revert = async (path?: string, hunk?: { hunkIndex: number; hunkHeader: string }) => {
    const confirmed = await confirmDiffRevert(tr, locale, path, hunk);
    if (confirmed) await runAction(hunk ? "diff.git_revert_hunk" : path ? "diff.git_revert_file" : "diff.git_revert_all", path, hunk);
  };
  const isConflict = (file: GitChangeFile) => file.status === "U";
  const actionableFiles = files.filter(file => !isConflict(file));
  const hasConflicts = actionableFiles.length < files.length;
  const busy = Boolean(pendingAction || comparison?.loading || !snapshot);
  const canModify = source === "unstaged" || source === "staged";
  return <div className="mc-diff-git-layout" data-expanded={expanded ? "true" : undefined}>
    {patchFailure && <PatchFailureDetailsDialog details={patchFailure} workspaceRoot={workspaceRoot} onClose={() => setPatchFailure(null)} />}
    <div className="mc-diff-file-sections mc-diff-git-sections">
    {comparison?.error && staleComparison && (
      <div className="mc-diff-safety-banner" role="alert" data-testid="diff-stale-snapshot-banner" title={comparison.error}>
        <div className="mc-diff-safety-banner-copy">
          <AlertTriangle size={15} aria-hidden="true" />
          <span>
            {isGitIndexLockError(comparison.error)
              ? (isEn
                ? "Git index is locked (.git/index.lock). Showing the previous diff."
                : "Git 仓库索引已锁定（.git/index.lock），正在显示上次成功的差异快照。")
              : (isEn
                ? "Couldn't refresh changes. Showing the previous diff."
                : "刷新更改失败，正在显示上次成功的差异快照。")}
          </span>
        </div>
        {onRetry && (
          <div className="mc-diff-safety-banner-actions">
            <button type="button" className="mc-diff-banner-btn" data-testid="diff-stale-retry-btn" onClick={onRetry}>
              <RefreshCw size={13} aria-hidden="true" />
              <span>{tr("重试")}</span>
            </button>
          </div>
        )}
      </div>
    )}
    {comparison?.error && !staleComparison ? (
      isGitIndexLockError(comparison.error) ? (
        <div className="mc-diff-file-loading" role="alert" data-testid="diff-index-lock-error" style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 8 }}>
          <div style={{ display: "inline-flex", alignItems: "center", gap: 6, fontWeight: 600 }}>
            <AlertTriangle size={16} aria-hidden="true" />
            <span>{isEn ? "Git repository index is locked (.git/index.lock)" : "Git 仓库索引已锁定（.git/index.lock）"}</span>
          </div>
          <span style={{ fontSize: "var(--text-xs)", color: "var(--text-muted)", textAlign: "center", maxWidth: 420 }}>
            {isEn
              ? "Another Git process may be running or left a stale lock file. Wait for it to finish or remove .git/index.lock, then retry."
              : "可能有其他 Git 进程正在运行，或上次操作残留了锁文件。请等待完成或移除 .git/index.lock 后重试。"}
          </span>
          {onRetry && (
            <button type="button" className="mc-diff-banner-btn" data-testid="diff-index-lock-retry" onClick={onRetry}>
              <RefreshCw size={13} aria-hidden="true" />
              <span>{tr("重试")}</span>
            </button>
          )}
        </div>
      ) : <div className="mc-diff-file-loading" role="alert">{comparison.error}</div>
    )
      : comparison?.status === "expected" ? <div className="mc-diff-file-loading">{tr(comparison.reason === "default_branch_unavailable" ? "没有可用的默认基准分支" : "无法找到所选分支的共同祖先")}</div>
      : source === "commit" && !selection.commitSha ? <div className="mc-diff-file-loading">{tr("选择提交以查看更改")}</div>
      : comparison?.loading && !files.length ? <div className="mc-diff-file-loading" role="status">{tr("正在加载 Git 更改...")}</div>
      : gitChanges.isGitRepo === false ? (
        <GitRepoInitEmptyState
          workspaceRoot={workspaceRoot}
          onInitialized={() => {
            onGitInitialized?.();
          }}
        />
      )
      : comparison && !files.length ? <div className="mc-diff-file-loading">{tr("没有可显示的更改。")}</div> : null}
    {files.filter(file => navigation.visiblePath === undefined || file.path === navigation.visiblePath).map(file => {
      const conflict = isConflict(file);
      const isUntrackedFile = Boolean(untrackedPathSet?.has(file.path) || (file.status === "A" && !file.oldOid && source === "unstaged"));
      const supportsHunkActions = canModify && !conflict && !file.isBinary && file.status !== "T"
        && file.oldMode !== "160000" && file.newMode !== "160000";
      return <GitFileDiff key={`${source}:${navigation.visiblePath === undefined ? `file:${file.path}` : "page"}`} file={file} source={source} snapshot={snapshot} viewMode={viewMode}
        open={navigation.openPaths.has(file.path)} onToggle={() => navigation.setFileOpen(file.path, !navigation.openPaths.has(file.path))}
        untracked={isUntrackedFile}
        onDeleteFile={isUntrackedFile ? () => { void deleteUntrackedFile(file.path); } : undefined}
        hunkActions={supportsHunkActions ? (hunkIndex, hunkHeader) => <>
          <button type="button" className="mc-diff-hunk-action-btn" disabled={busy}
            onClick={() => void revert(file.path, { hunkIndex, hunkHeader })}
            title={tr("放弃此修改块")} aria-label={tr("放弃 {v0} 第 {v1} 处修改", { v0: file.path, v1: hunkIndex + 1 })}>
            <RotateCcw size={13} />
          </button>
          <button type="button" className="mc-diff-hunk-action-btn" disabled={busy}
            onClick={() => void runAction(source === "staged" ? "diff.git_unstage_hunk" : "diff.git_stage_hunk", file.path, { hunkIndex, hunkHeader })}
            title={tr(source === "staged" ? "取消暂存此修改块" : "暂存此修改块")}
            aria-label={tr(source === "staged" ? "取消暂存 {v0} 第 {v1} 处修改" : "暂存 {v0} 第 {v1} 处修改", { v0: file.path, v1: hunkIndex + 1 })}>
            {source === "staged" ? <><Minus size={13} /><span>{tr("取消暂存")}</span></> : <><Plus size={13} /><span>{tr("暂存")}</span></>}
          </button>
        </> : undefined}
        actions={canModify ? (conflict
          ? <span className="mc-diff-conflict-badge" role="status">{tr("存在合并冲突")}</span>
          : <>
            <button type="button" disabled={busy} onClick={() => void revert(file.path)} title={tr("放弃更改")} aria-label={tr("放弃 {v0} 的更改", { v0: file.path })}><RotateCcw size={14} /></button>
            <button type="button" disabled={busy} onClick={() => void runAction(source === "staged" ? "diff.git_unstage_file" : "diff.git_stage_file", file.path)}
              title={tr(source === "staged" ? "取消暂存" : "暂存")} aria-label={tr(source === "staged" ? "取消暂存 {v0}" : "暂存 {v0}", { v0: file.path })}>
              {source === "staged" ? <Minus size={14} /> : <Plus size={14} />}
            </button>
          </>) : undefined} />;
    })}

    </div>
    {canModify && actionableFiles.length > 0 && <div className="mc-diff-git-actions">
      {source === "unstaged" && <button type="button" disabled={busy || hasConflicts} title={hasConflicts ? tr("请先解决合并冲突后再执行全部操作") : undefined}
        onClick={() => void revert()}><RotateCcw size={14} />{tr("全部放弃")}</button>}
      <button type="button" disabled={busy || hasConflicts} title={hasConflicts ? tr("请先解决合并冲突后再执行全部操作") : undefined}
        onClick={() => void runAction(source === "staged" ? "diff.git_unstage_all" : "diff.git_stage_all")}>
        {source === "staged" ? <Minus size={14} /> : <Plus size={14} />}{tr(source === "staged" ? "全部取消暂存" : "全部暂存")}</button>
    </div>}
  </div>;
};

const GitFileDiff = ({ file, source, snapshot, viewMode, open, onToggle, actions, hunkActions, untracked = false, onDeleteFile }: {
  file: Partial<GitChangeFile> & { path: string };
  source: GitDiffSource; snapshot?: GitDiffSnapshot; viewMode: DiffViewMode; open: boolean; onToggle: () => void;
  actions: React.ReactNode;
  hunkActions?: (hunkIndex: number, hunkHeader: string) => React.ReactNode;
  untracked?: boolean;
  onDeleteFile?: () => void;
}) => {
  const { t: tr, locale } = useI18n();
  const isEn = locale === "en-US";
  const lines = useMemo(() => parseUnifiedDiff(file.patch ?? ""), [file.patch]);
  const navigation = useContext(ChangesNavigationContext);
  const resolvedOldPath = file.oldPath ?? extractOldPathFromPatch(file.patch);
  const [showLargeDiffAnyway, setShowLargeDiffAnyway] = useState(false);
  useEffect(() => { setShowLargeDiffAnyway(false); }, [file.path, file.revision]);
  useEffect(() => {
    if (deepLinkMatchesFile(navigation?.deepLinkTarget, file.path, resolvedOldPath, navigation?.comparisonId)) {
      setShowLargeDiffAnyway(true);
    }
  }, [navigation?.deepLinkTarget, file.path, resolvedOldPath, navigation?.comparisonId]);
  const fileReview = useContext(FileWorkspaceReviewContext);
  const fileOwner = fileReview?.owner;
  const currentConversationId = useAppStore(state => state.conversationId);
  const currentWorkspaceRoot = useAppStore(state => state.workingDirectory);
  const conversationId = fileOwner ? fileOwner.conversationId : currentConversationId;
  const workspaceRoot = fileReview?.root ?? currentWorkspaceRoot;
  const owner = !fileOwner && snapshot?.conversationId === conversationId && workspaceRootsEqual(snapshot.workspaceRoot, workspaceRoot) ? snapshot : undefined;
  const standaloneReview = owner || !fileReview ? undefined : fileReview;
  const [loadFullFiles] = useDiffViewPreference("loadFullFiles");
  const [richPreview] = useDiffViewPreference("richPreview");
  const kind = (owner || standaloneReview) ? diffPreviewKind(file.path, file.status === "D", richPreview, source) : "diff";
  const format = kind === "image" || kind === "pdf" ? "binary" : "text";
  const eligible = Boolean(file.patch && file.oldOid && !file.isBinary
    && file.status !== "A" && file.status !== "D" && file.oldMode !== "160000" && file.newMode !== "160000");
  const fullKey = JSON.stringify([owner, file.path, file.revision]);
  const [cachedFull, setCachedFull] = useState<{ key: string; context: FullDiffContext }>();
  const cached = cachedFull?.key === fullKey ? cachedFull.context : undefined;
  const needsFull = eligible && loadFullFiles && !cached;
  const contents = useGitDiffContents({ path: file.path, open, snapshot: owner, fileReview: standaloneReview,
    enabled: Boolean(owner && needsFull || (owner || standaloneReview) && (kind === "image" || kind === "pdf")), format,
    sides: (file.status === "A" && !needsFull) ? "new" : (needsFull || kind === "image" || kind === "pdf") ? "both" : "new",
  });
  const full = useMemo(() => {
    if (!eligible || format !== "text") return null;
    const previous = contents.results?.find(result => result.side === "old"), next = contents.results?.find(result => result.side === "new");
    return previous?.type === "success" && next?.type === "success" && previous.lines && next.lines
      ? buildFullDiffContext(file.patch!, previous.lines, next.lines, owner?.hideWhitespace) : null;
  }, [contents.results, file.patch, eligible, format, owner?.hideWhitespace]);
  useEffect(() => { if (full) setCachedFull({ key: fullKey, context: full }); }, [full, fullKey]);
  useEffect(() => {
    if (loadFullFiles) return;
    const timer = window.setTimeout(() => setCachedFull(undefined), 60_000);
    return () => window.clearTimeout(timer);
  }, [loadFullFiles, fullKey]);
  const preview = useGitDiffContents({ path: file.path, open, snapshot: owner, fileReview: standaloneReview, enabled: kind === "markdown", format: "markdown-preview", sides: "new" });
  const nextText = preview.results?.find(result => result.side === "new");
  const mediaContents = kind === "markdown" ? preview : contents;
  const loading = !mediaContents.results && !mediaContents.error;
  const showPreview = kind === "image" || kind === "pdf" || kind === "markdown"
    && (loading || nextText?.type === "success" && Boolean(nextText.lines?.join("")));
  const fullError = contents.error?.message ?? contents.results?.find(result => result.type === "error" && result.error.type === "unknown");
  const errorMessage = typeof fullError === "string" ? fullError : fullError?.type === "error" ? fullError.error.message : undefined;
  const sectionLabel = tr(sourceLabels[source]);
  const conflict = file.status === "U";
  const hasDiffRows = lines.some(line => line.kind === "hunk" || line.kind === "add" || line.kind === "del" || line.kind === "context");
  const singleFileTooLarge = !showLargeDiffAnyway && !showPreview && Boolean(file.patch)
    && isSingleFileDiffTooLarge(file.patch, file.additions, file.deletions, lines.length);
  const openTooLargeFileInEditor = () => {
    if (fileOwner) {
      openDiffSourceFile(workspaceFileAbsolutePath({ ...fileOwner, browserRoot: workspaceRoot }, file.path));
    } else {
      openDiffSourceFile(file.path, workspaceRoot);
    }
  };
  return <DiffFileSection path={file.path} oldPath={file.oldPath} label={tr("审阅{v0} {v1}", { v0: sectionLabel, v1: file.path })} additions={file.additions}
    workspaceRoot={workspaceRoot} deleted={file.status === "D"} untracked={untracked} onDeleteFile={onDeleteFile} firstLine={firstChangedLine(lines, file.status === "D")}
    deletions={file.deletions} open={open} onToggle={onToggle} actions={<>
      <DiffHeaderActions path={file.path} workspaceRoot={workspaceRoot} lines={lines} deleted={file.status === "D"} open={open} onToggle={onToggle} />
      {actions}
    </>}>
    <div ref={preview.element}><div ref={contents.element}>
      {conflict && <div className="mc-diff-conflict-banner" role="status">{tr("此文件存在未解决的合并冲突，请先解决冲突后再暂存或取消暂存。")}</div>}
      {eligible && loadFullFiles && errorMessage && <div className="mc-diff-content-error" title={errorMessage}>
        <span>{tr("完整文件内容加载失败")}</span><button type="button" onClick={contents.retry}>{tr("重试")}</button>
      </div>}
      {conflict && !hasDiffRows ? null : showPreview ? <GitDiffMediaPreview path={file.path} kind={kind} results={mediaContents.results} loading={loading}
        status={file.status === "A" ? "new" : file.status === "D" ? "deleted" : "changed"} workspaceRoot={workspaceRoot} conversationId={conversationId ?? undefined} />
        : singleFileTooLarge ? <div className="mc-diff-too-large-card" data-testid="diff-too-large-card" role="note">
          <div className="mc-diff-too-large-copy">
            <Info size={16} aria-hidden="true" />
            <span>{isEn ? "This file is too large to display here." : "此文件差异过大，无法在此完整显示。"}</span>
          </div>
          <div className="mc-diff-too-large-actions">
            <button type="button" className="mc-diff-open-editor-btn" onClick={openTooLargeFileInEditor}>
              {isEn ? "Open in editor" : "在编辑器中打开"}
            </button>
            <button type="button" className="mc-diff-show-anyway-btn" onClick={() => setShowLargeDiffAnyway(true)}>
              {isEn ? "Show diff anyway" : "仍然显示差异"}
            </button>
          </div>
        </div>
        : file.patch ? <DiffBody lines={lines} annotationSourceKey={`git:${source}:${file.path}`} viewMode={viewMode} rawPatch={file.patch} filePath={file.path} oldPath={resolvedOldPath}
          workspaceRoot={workspaceRoot} conversationId={conversationId} annotationMode={fileOwner ? undefined : "conversation"} commentsEnabled={!fileOwner}
          fullContext={loadFullFiles ? full ?? cached : undefined}
          fullContextLoading={Boolean(eligible && loadFullFiles && needsFull && !contents.results && !contents.error)}
          fullContextError={eligible && loadFullFiles ? errorMessage : undefined}
          onRetryFullContext={eligible && loadFullFiles ? contents.retry : undefined}
          hunkActions={hunkActions} inline />
        : <div className="mc-diff-file-loading">{tr("没有可显示的更改。")}</div>}
    </div></div>
  </DiffFileSection>;
};
