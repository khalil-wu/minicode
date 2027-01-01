import { useI18n } from "../../i18n";
import { AlertTriangle, ChevronDown, ChevronUp, Copy, Download, Maximize2, MoreHorizontal, PhotoSparkle, Quote, RefreshCw, ShieldAlert, X } from "../../lib/icons";
import { fileIcon } from "../../lib/file-icons";
import { lazy, memo, Suspense, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type React from "react";
import type { AssistantMarkdownCellState, AssistantReplyAttachment, HookOutputKind, HookRunOutcome, TurnHookDiagnosticEntry } from "./cell-types";
import { useFocusTrap } from "../../hooks/useFocusTrap";
import { useWorkbenchFocusGuard } from "../../hooks/useWorkbenchFocusGuard";
import type { ArtifactPreview, ProgressContentBlock } from "../../stores/types";
import { MarkdownRenderer, projectStandaloneFileResources } from "../messages/MarkdownRenderer";
import { citationUrl } from "../citation-projection";
import { BrandIcon } from "../../components/BrandIcon";
import { SummaryDetachedWorktreeIcon } from "../../lib/thread-summary-source-icons";
import { ReplyActionIcon } from "../../components/ReplyActionIcon";
import { useAppStore } from "../../stores";
import { openWebTarget } from "../open-web-target";
import { commandResultSucceeded, sendClientCommandAwaitResult } from "../../protocol/ws-outbox";
import { isDesktop, openPath, revealPath, runtime } from "../../desktop/runtime";
import { ContextMenu, type ContextMenuItem } from "../../components/ContextMenu";
import { MenuControlSourceIcon } from "../../lib/menu-control-source-icons";
import { PowerPointResourceIcon } from "../../lib/output-file-source-icons";
import { fileWorkspaceOwner, workspaceFileAbsolutePath } from "../../protocol/file-workspace";
import { useContextMenu } from "../../components/useContextMenu";
import { copyContent, copyText } from "../../lib/clipboard";
import { readMarkdownClipboard, writeMarkdownSelection } from "../../lib/markdown-clipboard";
import { saveBlobFile } from "../../lib/save-blob";
import { openArtifactPreview, openWorkspaceFilePreview } from "../open-attachment-preview";
import { sendChatMessage } from "../send-chat-message";
import { userMessageAttachmentsForTransport } from "../user-message-input";
import { workspaceFilePathComparisonKey, workspaceRootsEqual } from "../../lib/workspace-path";
import { handoffConversationWorktree } from "../../lib/handoff-worktree";
import { promptForkFromTurn } from "../ForkFromTurnDialog";
import { mediaTypeForPath } from "../../lib/media-types";
import { pushToast } from "../../overlays/ToastContainer";
import { getWebSocket } from "../../hooks/useWebSocket";
type ImagePreviewStateModule = typeof import("../../components/image-preview/image-preview-state");
const loadImagePreviewState = () => import("../../components/image-preview/image-preview-state");
import {
  artifactMediaTypeForProjection,
  canonicalArtifactKind,
  normalizeArtifactPreview,
} from "../../lib/artifact-projection";
import {
  artifactResourceUrl,
  inlineImageResourceUrl,
  isDisplayableImageMediaType,
  withPreviewCacheBust,
} from "../../lib/artifact-resource";
import { markdownArtifactImageIds } from "../../lib/markdown-artifact-images";
import { extractInlineCitationIndexes } from "../../lib/markdown";
import "./cells.css";
import "./OutputFileCards.css";
import { ProposedPlanAnswer } from "./ProposedPlanAnswer";
import { AutoReviewStatsDialogContent, MemoryCitationsDialogContent, SkillsDialogContent } from "./TurnDiagnosticsDialogs";
import { useOrdinaryVisualizations } from "../visualizations/useOrdinaryVisualizations";

const MIN_DISPLAYABLE_SENT_AT_MS = 946_684_800_000; // 2000-01-01T00:00:00Z

function formatAssistantSentAt(sentAtMs: number | undefined, locale: string, nowMs = Date.now()): { label: string; title: string; iso: string } | null {
  if (typeof sentAtMs !== "number" || !Number.isFinite(sentAtMs) || sentAtMs < MIN_DISPLAYABLE_SENT_AT_MS) return null;
  const date = new Date(sentAtMs);
  if (Number.isNaN(date.getTime())) return null;
  const now = new Date(nowMs);
  const startOfSent = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const startOfNow = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const dayDiff = Math.round((startOfSent - startOfNow) / 86_400_000);
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const timeOptions: Intl.DateTimeFormatOptions = { hour: "numeric", minute: "2-digit", timeZone };
  const labelOptions: Intl.DateTimeFormatOptions = dayDiff === 0
    ? timeOptions
    : dayDiff < 0 && dayDiff > -7
      ? { ...timeOptions, weekday: "long" }
      : { ...timeOptions, month: "short", day: "numeric" };
  const label = new Intl.DateTimeFormat(locale, labelOptions).format(date);
  const title = new Intl.DateTimeFormat(locale, { dateStyle: "full", timeStyle: "long", timeZone }).format(date);
  return { label, title, iso: date.toISOString() };
}

export const AssistantMarkdownCell = memo(function AssistantMarkdownCell({
  cell,
  isTranscriptMode = false,
  isLatestTurn = false,
  conversationId: ownerConversationId,
  turnId,
  sourceThreadId,
  workspaceRoot: ownerWorkspaceRoot,
  knownFilePaths,
  afterContent,
}: {
  cell: AssistantMarkdownCellState;
  isTranscriptMode?: boolean;
  isLatestTurn?: boolean;
  /** Owner of this transcript; child/history views may differ from active chat. */
  conversationId?: string;
  turnId?: string;
  sourceThreadId?: string;
  /** Workspace that owns paths emitted in this transcript. */
  workspaceRoot?: string;
  knownFilePaths?: string[];
  afterContent?: React.ReactNode;
}) {
  const { t: tr, locale, formatMessage } = useI18n();
  const pick = (zh: string, en: string) => (locale === "en-US" ? en : zh);
  const [copiedSource, setCopiedSource] = useState<{ text: string } | null>(null);
  const [sourcesExpanded, setSourcesExpanded] = useState(false);
  const [forking, setForking] = useState(false);
  const [copying, setCopying] = useState(false);
  const [moreActionsAnchor, setMoreActionsAnchor] = useState<HTMLButtonElement | null>(null);
  const [activeDiagnosticDialog, setActiveDiagnosticDialog] = useState<"autoReview" | "hooks" | "memory" | "skills" | null>(null);
  const copyingRef = useRef(false);
  const contentRef = useRef<HTMLDivElement>(null);
  const isChatMode = useAppStore((s) => s.appMode === "chat");
  const setQuotedMessage = useAppStore((s) => s.setQuotedMessage);
  const conversationId = String(ownerConversationId || "").trim();
  const workspaceRoot = String(ownerWorkspaceRoot || "").trim();
  const canEditConversation = useAppStore((s) => Boolean(conversationId && s.conversationId === conversationId
    && workspaceRootsEqual(s.workingDirectory, workspaceRoot)));
  const rawMarkdown = cell.markdownSource;
  const fallbackHeartbeatMarkdown = !rawMarkdown.trim() && cell.structuredOutput?.decision === "NOTIFY"
    ? (cell.structuredOutput.notificationMessage ?? "")
    : "";
  const isQuietHeartbeat = Boolean(!rawMarkdown.trim() && !fallbackHeartbeatMarkdown.trim() && cell.structuredOutput?.decision === "DONT_NOTIFY");
  const displayMarkdown = rawMarkdown.trim() ? rawMarkdown : fallbackHeartbeatMarkdown;
  const copied = copiedSource?.text === displayMarkdown;
  useEffect(() => {
    if (!copiedSource) return;
    const timer = window.setTimeout(() => setCopiedSource(null), isChatMode ? 1200 : 2000);
    return () => window.clearTimeout(timer);
  }, [copiedSource, isChatMode]);
  const sources = useMemo(() => uniqueCitationSources(displayMarkdown, cell.citations), [displayMarkdown, cell.citations]);
  const visibleSources = sourcesExpanded ? sources : sources.slice(0, 3);
  const hiddenSourceCount = Math.max(0, sources.length - visibleSources.length);
  // Attribute the reply's origin without diverging visually in this phase.
  // Persisted explicit replies retain their source marker; streamed final
  // answers use "stream" by default.
  const replySource = cell.source === "reply" ? "reply" : "stream";
  const sentAtInfo = useMemo(
    () => formatAssistantSentAt(cell.completedAt ?? cell.createdAt, locale),
    [cell.completedAt, cell.createdAt, locale],
  );
  const renderInlineVisualizations = useOrdinaryVisualizations();
  const fileMarkdown = useMemo(() => {
    const paths = (cell.attachments ?? []).map(attachment => attachment.path);
    // A zero text offset puts the whole answer after the image, even when
    // the generated image is not selected for display.
    const after = cell.markdownAfterArtifacts ?? "";
    const before = cell.markdownBeforeArtifacts ?? "";
    const beforeSource = before.trim() || after.trim() ? before : displayMarkdown;
    return {
      before: projectStandaloneFileResources(beforeSource, paths, workspaceRoot),
      after: projectStandaloneFileResources(after, paths, workspaceRoot),
    };
  }, [cell.attachments, cell.markdownBeforeArtifacts, cell.markdownAfterArtifacts, displayMarkdown, workspaceRoot]);
  const visibleGeneratedFiles = useMemo(() => {
    const seen = new Set<string>();
    return (cell.attachments ?? []).filter((attachment) => {
      const key = workspaceFilePathComparisonKey(attachment.path, workspaceRoot);
      if (seen.has(key) || fileMarkdown.before.inlineFileKeys.has(key) || fileMarkdown.after.inlineFileKeys.has(key)) return false;
      seen.add(key);
      return true;
    });
  }, [cell.attachments, fileMarkdown, workspaceRoot]);
  const normalizedArtifacts = useMemo(
    () => (cell.artifacts ?? []).map(normalizeArtifactPreview),
    [cell.artifacts],
  );
  const embeddedImageIds = useMemo(() => {
    if (!normalizedArtifacts.some((artifact) => artifact.kind === "image")) return new Set<string>();
    return new Set([
      ...markdownArtifactImageIds(cell.markdownBeforeArtifacts ?? rawMarkdown),
      ...markdownArtifactImageIds(cell.markdownAfterArtifacts ?? ""),
    ]);
  }, [cell.markdownBeforeArtifacts, cell.markdownAfterArtifacts, rawMarkdown, normalizedArtifacts]);
  const allImageArtifacts = useMemo(
    () => normalizedArtifacts.filter((artifact) => artifact.kind === "image"),
    [normalizedArtifacts],
  );
  const imageArtifacts = useMemo(
    () => allImageArtifacts.filter((artifact) => !embeddedImageIds.has(artifact.artifactId)),
    [allImageArtifacts, embeddedImageIds],
  );
  const otherArtifacts = useMemo(
    () => normalizedArtifacts.filter((artifact) => artifact.kind !== "image"),
    [normalizedArtifacts],
  );
  const visibleImageProgress = useMemo(() => {
    const progress = cell.imageProgress ?? [];
    const selectedCalls = new Set(allImageArtifacts.flatMap((artifact) => artifact.toolCallId ? [artifact.toolCallId] : []));
    return progress.filter((item) => {
      // Tool failures remain in their original process disclosure. Only a
      // provider-native lifecycle needs a separate answer-position failure.
      if (item.status === "failed" || item.status === "partial") return !item.toolCallId;
      if (item.toolCallId) {
        if (selectedCalls.has(item.toolCallId)) return false;
        // Code-mode tools may generate images for inspection and select no
        // display output. A finished turn cannot still be loading that output.
        return !(item.status === "completed" && cell.terminalStatus === "completed");
      }
      // Provider-native image events have no tool call. Their artifact remains
      // in the same provider lifecycle; another tool's image cannot settle it.
      return !allImageArtifacts.some((artifact) => !artifact.toolCallId);
    });
  }, [cell.imageProgress, cell.terminalStatus, allImageArtifacts]);
  const imageRows = useMemo(() => {
    const rows: ({ type: "progress"; progress: ProgressContentBlock } | { type: "artifact"; artifact: ArtifactPreview; imageNumber?: number })[] = [];
    let generatedCount = 0;
    const addImage = (artifact: ArtifactPreview) => {
      const imageNumber = artifact.source === "image_generation" ? ++generatedCount : undefined;
      rows.push({ type: "artifact", artifact, imageNumber });
    };
    const artifactsByCall = new Map<string, ArtifactPreview[]>();
    for (const artifact of imageArtifacts) {
      if (!artifact.toolCallId) continue;
      const owned = artifactsByCall.get(artifact.toolCallId) ?? [];
      owned.push(artifact);
      artifactsByCall.set(artifact.toolCallId, owned);
    }
    const placed = new Set<string>();
    const visible = new Set(visibleImageProgress.map((progress) => progress.id));
    for (const progress of cell.imageProgress ?? []) {
      for (const artifact of progress.toolCallId ? artifactsByCall.get(progress.toolCallId) ?? [] : []) {
        if (placed.has(artifact.artifactId)) continue;
        addImage(artifact);
        placed.add(artifact.artifactId);
      }
      if (visible.has(progress.id)) rows.push({ type: "progress", progress });
    }
    for (const artifact of imageArtifacts) {
      if (!placed.has(artifact.artifactId)) addImage(artifact);
    }
    return rows;
  }, [cell.imageProgress, imageArtifacts, visibleImageProgress]);
  const hasPendingImage = visibleImageProgress.some((progress) => progress.status !== "failed" && progress.status !== "partial"
    && !(progress.status === "completed" && progress.toolCallId && cell.terminalStatus));
  const isSettled = !cell.isStreaming && !hasPendingImage;
  const canFork = Boolean(cell.messageId && canEditConversation);
  // MiniCode keeps regenerate / quote reply as chat-specific actions; they are
  // independent of fork capability and never appear in Code mode.
  const canChatReplyActions = Boolean(isChatMode && cell.messageId && canEditConversation);
  const autoReviewStats = cell.turnDiagnostics?.autoReviewStats ?? null;
  const hasRejectedAutoReview = Boolean(autoReviewStats && autoReviewStats.rejectedCount > 0);
  // Codex `nT`: auto-review stats only enter the menu when nothing was rejected;
  // otherwise they render as the inline rejected indicator in the action row.
  const hasAutoReviewMenuItem = Boolean(autoReviewStats && autoReviewStats.rejectedCount === 0);
  const hasDiagnosticMenuActions = Boolean(
    hasAutoReviewMenuItem
    || cell.turnDiagnostics?.hooks.length
    || cell.turnDiagnostics?.memoryCitations.length
    || cell.turnDiagnostics?.skills.length,
  );
  const hasMoreActions = canFork || canChatReplyActions || hasDiagnosticMenuActions;

  const copy = useCallback(async () => {
    if (copyingRef.current || copied) return;
    const content = isChatMode ? displayMarkdown : readMarkdownClipboard(contentRef.current!) ?? "";
    copyingRef.current = true;
    setCopying(true);
    const succeeded = await copyContent(content, tr("回复"));
    copyingRef.current = false;
    setCopying(false);
    if (succeeded) setCopiedSource({ text: displayMarkdown });
  }, [copied, displayMarkdown, isChatMode, tr]);

  const quoteReply = useCallback(() => {
    const state = useAppStore.getState();
    if (!displayMarkdown || !conversationId || state.conversationId !== conversationId
      || !workspaceRootsEqual(state.workingDirectory, workspaceRoot)) return;
    setQuotedMessage({
      id: cell.messageId || cell.id,
      role: "assistant",
      content: displayMarkdown,
    });
    requestAnimationFrame(() => {
      const current = useAppStore.getState();
      if (current.conversationId !== conversationId
        || !workspaceRootsEqual(current.workingDirectory, workspaceRoot)) return;
      const composerTextarea = document.querySelector<HTMLElement>("[data-composer-input]");
      if (composerTextarea) {
        composerTextarea.focus();
      }
    });
  }, [cell.id, cell.messageId, conversationId, displayMarkdown, setQuotedMessage, workspaceRoot]);

  const regenerate = useCallback(async () => {
    if (!cell.messageId) return;
    const state = useAppStore.getState();
    if (!conversationId || state.conversationId !== conversationId
      || !workspaceRootsEqual(state.workingDirectory, workspaceRoot)) return;

    const index = state.messages.findIndex((item) => item.id === cell.messageId);
    if (index < 0) return;

    let userIndex = -1;
    for (let i = index - 1; i >= 0; i--) {
      if (state.messages[i]?.role === "user") {
        userIndex = i;
        break;
      }
    }

    if (userIndex < 0) return;

    const { showConfirm } = await import("../../overlays/DialogService");
    // Regeneration truncates from this reply to the end of the conversation —
    // tell the user how many trailing messages are also removed, not just the
    // current reply, so the data loss is clear.
    const trailingCount = Math.max(0, state.messages.length - index - 1);
    const ok = await showConfirm({
      title: tr("重新生成"),
      message:
        trailingCount > 0
          ? tr("将删除当前回复及其后的 {v0} 条消息，并基于上一条提问重新生成。继续吗？", { v0: trailingCount })
          : tr("将删除当前回复并重新生成。继续吗？"),
      confirmLabel: tr("重新生成"),
      danger: false,
    });
    if (!ok) return;

    // Re-read the store after the await: the user may have switched
    // conversations while the confirm dialog was open, and sending the
    // retry against the pre-dialog conversation id would truncate and
    // re-run the wrong conversation.
    const current = useAppStore.getState();
    if (current.conversationId !== conversationId
      || !workspaceRootsEqual(current.workingDirectory, workspaceRoot)) return;
    const stillPresent = current.messages.findIndex((item) => item.id === cell.messageId);
    if (stillPresent < 0) return;

    const userMessage = state.messages[userIndex];
    if (userMessage && userMessage.role === "user") {
      const attachmentRefs = userMessage.attachmentRefs ?? [];
      sendChatMessage({
        displayContent: userMessage.content,
        backendContent: userMessage.backendContent ?? userMessage.content,
        quotedMessage: userMessage.quotedMessage ?? null,
        conversationId: current.conversationId || undefined,
        contextRefs: userMessage.contextRefs ?? [],
        attachmentRefs,
        attachments: userMessageAttachmentsForTransport(userMessage),
        retryFromMessageId: userMessage.id,
      });
    }
  }, [cell.messageId, conversationId, workspaceRoot, tr]);

  const forkConversation = useCallback(async () => {
    if (!cell.messageId || forking) return;
    const state = useAppStore.getState();
    if (!conversationId || state.conversationId !== conversationId
      || !workspaceRootsEqual(state.workingDirectory, workspaceRoot)) return;
    // The fork owner is the conversation's own execution root. A projectless or
    // root-workspace conversation has none, and the browsing directory is not a
    // substitute: the backend compares it against the source conversation.
    const conversation = state.conversations.find(item => item.id === conversationId);
    const forkWorkspaceRoot = conversation?.worktreePath || conversation?.workspaceRoot || "";
    const isGitRepo = Boolean(
      forkWorkspaceRoot && (
        ((state.workspaceGit?.branch || state.workspaceGit?.isWorktree) && workspaceRootsEqual(state.workspaceGit?.currentPath, forkWorkspaceRoot))
        || conversation?.gitBranch
        || conversation?.worktreePath
      ),
    );
    let forkTarget: "same" | "worktree" = "same";
    if (isGitRepo) {
      const choice = await promptForkFromTurn({
        isWorktree: Boolean(conversation?.worktreePath || state.workspaceGit?.isWorktree),
        isGitRepo,
      });
      if (!choice) return;
      forkTarget = choice;
    }
    const latest = useAppStore.getState();
    if (latest.conversationId !== conversationId
      || !workspaceRootsEqual(latest.workingDirectory, workspaceRoot)) return;
    setForking(true);
    try {
      const result = await sendClientCommandAwaitResult({
        type: "context.fork",
        conversation_id: conversationId,
        ...(forkWorkspaceRoot ? { workspace_root: forkWorkspaceRoot } : {}),
        message_id: cell.messageId,
        create_branch: true,
        activate: true,
      }, "context.fork");
      if (!commandResultSucceeded(result)) {
        pushToast(result.message, "error");
        return;
      }
      if (forkTarget === "worktree" && result.data?.branch_created === true && !result.data?.superseded) {
        const branchId = String(result.data?.branch_conversation_id || "").trim();
        if (branchId && branchId !== conversationId) {
          const branchTitle = `${conversation?.title || tr("新聊天")} · ${tr("分支")}`;
          await handoffConversationWorktree(branchId, branchTitle, "worktree");
        }
      }
    } catch (error) {
      pushToast(error instanceof Error ? error.message : String(error), "error");
    } finally {
      setForking(false);
    }
  }, [cell.messageId, conversationId, workspaceRoot, forking, tr]);

  if (!cell.isStreaming && !fileMarkdown.before.markdown.trim()
    && !fileMarkdown.after.markdown.trim() && imageRows.length === 0 && otherArtifacts.length === 0
    && visibleGeneratedFiles.length === 0 && sources.length === 0 && !afterContent && !isQuietHeartbeat) return null;

  return (
    <div
      className="assistant-cell-wrap"
      data-message-id={cell.messageId || cell.id}
      data-cell-id={cell.id}
      data-streaming={cell.isStreaming ? "true" : "false"}
      data-latest-turn={isLatestTurn ? "true" : undefined}
      data-source={replySource}
    >
      <div className="assistant-cell-content md-prose" ref={contentRef} onCopy={(event) => {
        if (!isChatMode && !event.defaultPrevented && writeMarkdownSelection(event.currentTarget, event.clipboardData)) event.preventDefault();
      }}>
        {isQuietHeartbeat && (
          <p className="assistant-cell-heartbeat-quiet" role="status" data-heartbeat-decision="DONT_NOTIFY">
            {pick("心跳已静默完成", "Heartbeat completed quietly")}
          </p>
        )}
        {fileMarkdown.before.markdown.trim() && (
          <ProposedPlanAnswer
          failed={cell.source === "partial" || Boolean(cell.failureMessage)}
          content={fileMarkdown.before.markdown}
          isStreaming={cell.isStreaming || false}
          citations={cell.citations}
          knownFilePaths={knownFilePaths}
          workspaceRoot={workspaceRoot}
          conversationId={conversationId}
          turnId={turnId}
          sourceThreadId={sourceThreadId}
          renderInlineVisualizations={renderInlineVisualizations}
          allowVisualizationInteractions={!isTranscriptMode}
          allowWideBlocks
          openFileLinksInSidePanel
          />
        )}
        {(visibleImageProgress.length > 0 || imageArtifacts.length > 0 || otherArtifacts.length > 0) && (
          <div className="assistant-cell-generated" aria-label={tr("生成结果")} data-markdown-copy="exclude">
            {imageRows.map((row) => row.type === "progress" ? (
              <ImageGenerationProgress
                key={`progress:${row.progress.id}`}
                progress={row.progress}
                fallbackFailureMessage={cell.failureMessage}
                recoverable={cell.failureRecoverable}
                settledWithoutOutput={Boolean(row.progress.toolCallId && cell.terminalStatus && row.progress.status === "completed")}
              />
            ) : (
              <GeneratedArtifactCard
                key={row.artifact.artifactId}
                artifact={row.artifact}
                imageNumber={row.imageNumber}
                conversationId={conversationId || undefined}
              />
            ))}
            {otherArtifacts.map((artifact) => (
              <GeneratedArtifactCard
                key={artifact.artifactId}
                artifact={artifact}
                conversationId={conversationId || undefined}
              />
            ))}
          </div>
        )}
        {fileMarkdown.after.markdown.trim() && (
          <MarkdownRenderer
          content={fileMarkdown.after.markdown}
          isStreaming={cell.isStreaming || false}
          citations={cell.citations}
          knownFilePaths={knownFilePaths}
          workspaceRoot={workspaceRoot}
          conversationId={conversationId}
          turnId={turnId}
          sourceThreadId={sourceThreadId}
          renderInlineVisualizations={renderInlineVisualizations}
          allowVisualizationInteractions={!isTranscriptMode}
          allowWideBlocks
          openFileLinksInSidePanel
          />
        )}
        {visibleGeneratedFiles.length > 0 && (
          <div className="assistant-cell-output-files" aria-label={tr("生成文件")} data-markdown-copy="exclude">
            {visibleGeneratedFiles.map((attachment) => (
                <GeneratedFileLink
                  key={attachment.path}
                  attachment={attachment}
                  conversationId={conversationId || undefined}
                  workspaceRoot={workspaceRoot}
                />
              ))}
          </div>
        )}
      </div>
      {afterContent}
      {(sources.length > 0 || (!isTranscriptMode && isSettled)) && (
      <div className="assistant-cell-actions" data-has-sources={sources.length > 0 ? "true" : "false"}>
        {sources.length > 0 && (
          <div className="assistant-cell-source-strip" aria-label={tr("引用来源")}>
            {visibleSources.map((source) => source.url ? (
                <a
                  key={source.key}
                  href={source.url}
                  rel="noreferrer"
                  title={source.title || source.url}
                  className="assistant-cell-source-chip"
                  onClick={(event) => {
                    if (openWebTarget(source.url!)) event.preventDefault();
                  }}
                >
                  <span className="assistant-cell-source-favicon" aria-hidden="true">
                    <BrandIcon
                      value={`${source.label} ${source.title || ""} ${source.url}`}
                      websiteUrl={source.url}
                      fallback="web"
                      size={14}
                    />
                  </span>
                  <span className="assistant-cell-source-label">{source.label}</span>
                </a>
              ) : (
                <span
                  key={source.key}
                  title={source.title || source.label}
                  className="assistant-cell-source-chip"
                  role="note"
                >
                  <span className="assistant-cell-source-favicon" aria-hidden="true">
                    {fileIcon(source.title || source.label, { size: 14, className: "assistant-cell-source-file-icon" })}
                  </span>
                  <span className="assistant-cell-source-label">{source.label}</span>
                </span>
            ))}
            {hiddenSourceCount > 0 && (
              <button
                type="button"
                className="assistant-cell-source-more"
                onClick={() => setSourcesExpanded(true)}
                aria-label={tr("再显示 {v0} 个来源", { v0: hiddenSourceCount })}
              >
                <ChevronDown size={14} aria-hidden="true" />
                {tr("再显示")}{hiddenSourceCount} {tr("个")}</button>
            )}
            {sourcesExpanded && sources.length > 3 && (
              <button
                type="button"
                className="assistant-cell-source-more"
                onClick={() => setSourcesExpanded(false)}
                aria-label={tr("收起来源")}
              >
                <ChevronUp size={14} aria-hidden="true" />
                {tr("收起")}</button>
            )}
          </div>
        )}
        {!isTranscriptMode && isSettled && <div className="assistant-cell-action-buttons">
          {cell.copyable && (
            <button
              type="button"
              onClick={copied ? undefined : (event) => { event.stopPropagation(); void copy(); }}
              aria-busy={copying || undefined}
              aria-disabled={copying || undefined}
              title={copied ? tr("已复制") : tr("复制回复")}
              aria-label={copied ? tr("已复制") : tr("复制回复")}
              className="cell-action-btn"
            >
              <ReplyActionIcon name={copied ? "copied" : "copy"} size={16} />
            </button>
          )}
          {hasRejectedAutoReview && autoReviewStats && (
            <button
              type="button"
              className="cell-action-btn assistant-auto-review-rejected-btn"
              data-testid="assistant-auto-review-rejected-btn"
              title={formatMessage({ id: "assistantMessage.autoReviewStats.rejectedLabel" }, { count: autoReviewStats.rejectedCount })}
              aria-label={formatMessage({ id: "assistantMessage.autoReviewStats.rejectedLabel" }, { count: autoReviewStats.rejectedCount })}
              aria-haspopup="dialog"
              onClick={(event) => {
                event.stopPropagation();
                setActiveDiagnosticDialog("autoReview");
              }}
            >
              <ShieldAlert size={16} aria-hidden="true" />
            </button>
          )}
          {hasMoreActions && <button
            type="button"
            className="cell-action-btn"
            data-testid="assistant-more-actions-btn"
            aria-label={pick("更多操作", "More actions")}
            title={pick("更多操作", "More actions")}
            aria-haspopup="menu"
            aria-expanded={Boolean(moreActionsAnchor)}
            onClick={(event) => {
              event.stopPropagation();
              const anchor = event.currentTarget;
              setMoreActionsAnchor((current) => current ? null : anchor);
            }}
          >
            <MoreHorizontal size={16} />
          </button>}
          {sentAtInfo && <time className="assistant-cell-sent-at" data-testid="assistant-sent-at"
            dateTime={sentAtInfo.iso} title={sentAtInfo.title}>{sentAtInfo.label}</time>}
        </div>}
      </div>
      )}
      {moreActionsAnchor && (() => {
        const primaryItems: ContextMenuItem[] = [
          ...(canFork ? [{
            label: formatMessage({ id: "assistantMessageContent.branchInNewChatTooltip" }),
            ariaLabel: formatMessage({ id: "assistantMessageContent.forkAriaLabel" }),
            icon: <SummaryDetachedWorktreeIcon size={16} aria-hidden="true" />,
            disabled: forking,
            onClick: () => { void forkConversation(); },
          }] : []),
          ...(canChatReplyActions ? [{
            label: tr("重新生成"),
            icon: <RefreshCw size={14} />,
            onClick: () => { void regenerate(); },
          },
          {
            label: tr("引用回复"),
            icon: <Quote size={14} />,
            onClick: quoteReply,
          }] : []),
        ];
        const diagnosticItems: ContextMenuItem[] = cell.turnDiagnostics ? [
          ...(hasAutoReviewMenuItem ? [{
            label: formatMessage({ id: "assistantMessage.autoReviewStats.title" }),
            onClick: () => setActiveDiagnosticDialog((current) => current === "autoReview" ? null : "autoReview"),
          }] : []),
          ...(cell.turnDiagnostics.hooks.length > 0 ? [{
            label: formatMessage({ id: "assistantMessage.hookStats.dialogTitle" }),
            onClick: () => setActiveDiagnosticDialog((current) => current === "hooks" ? null : "hooks"),
          }] : []),
          ...(cell.turnDiagnostics.memoryCitations.length > 0 ? [{
            label: formatMessage(
              { id: "assistantMessage.memoryCitations.summary" },
              { count: cell.turnDiagnostics.memoryCitations.length },
            ),
            onClick: () => setActiveDiagnosticDialog((current) => current === "memory" ? null : "memory"),
          }] : []),
          ...(cell.turnDiagnostics.skills.length > 0 ? [{
            label: formatMessage({ id: "assistantMessage.usedSkills.label" }),
            onClick: () => setActiveDiagnosticDialog((current) => current === "skills" ? null : "skills"),
          }] : []),
        ] : [];
        const menuItems: ContextMenuItem[] = [
          ...primaryItems,
          ...(primaryItems.length > 0 && diagnosticItems.length > 0 ? [{ label: "", separator: true }] : []),
          ...diagnosticItems,
        ];
        if (menuItems.length === 0) return null;
        return (
          <ContextMenu
            anchor={moreActionsAnchor}
            position={{
              x: moreActionsAnchor.getBoundingClientRect().left,
              y: moreActionsAnchor.getBoundingClientRect().bottom + 4,
            }}
            align="start"
            ariaLabel={pick("更多操作", "More actions")}
            onClose={() => setMoreActionsAnchor(null)}
            items={menuItems}
          />
        );
      })()}
      {activeDiagnosticDialog === "hooks" && cell.turnDiagnostics && (
        <HookStatsDialogContent
          hooks={cell.turnDiagnostics.hooks}
          isEn={locale === "en-US"}
          onClose={() => setActiveDiagnosticDialog(null)}
        />
      )}
      {activeDiagnosticDialog === "autoReview" && autoReviewStats && (
        <AutoReviewStatsDialogContent
          stats={autoReviewStats}
          onClose={() => setActiveDiagnosticDialog(null)}
        />
      )}
      {activeDiagnosticDialog === "memory" && cell.turnDiagnostics && (
        <MemoryCitationsDialogContent
          citations={cell.turnDiagnostics.memoryCitations}
          onClose={() => setActiveDiagnosticDialog(null)}
        />
      )}
      {activeDiagnosticDialog === "skills" && cell.turnDiagnostics && (
        <SkillsDialogContent
          skills={cell.turnDiagnostics.skills}
          onClose={() => setActiveDiagnosticDialog(null)}
        />
      )}
    </div>
  );
});

function normalizeHookOutcome(hook: TurnHookDiagnosticEntry): HookRunOutcome {
  if (hook.outcome) return hook.outcome;
  const signal = `${hook.status} ${hook.summary || ""}`.toLowerCase();
  if (/\b(block|blocked|deny|denied)\b/.test(signal)) return "blocked";
  if (/\b(stop|stopped|cancel|cancelled|canceled)\b/.test(signal)) return "stopped";
  if (hook.status === "failed" || /\b(fail|failed|error)\b/.test(signal)) return "failed";
  return "completed";
}

function formatHookSourceLabel(source: string | undefined, isEn: boolean): string {
  const norm = (source || "project").toLowerCase();
  if (norm === "admin" || norm === "managed") return isEn ? "Admin" : "管理员";
  if (norm === "user") return isEn ? "User" : "用户";
  if (norm === "plugin") return isEn ? "Plugin" : "插件";
  if (norm === "session" || norm === "session_flags") return isEn ? "Session" : "会话";
  return isEn ? "Project" : "项目";
}

function formatHookOutcomeLabel(outcome: HookRunOutcome, isEn: boolean): string {
  if (outcome === "blocked") return isEn ? "Blocked" : "已拦截";
  if (outcome === "failed") return isEn ? "Failed" : "失败";
  if (outcome === "stopped") return isEn ? "Stopped" : "已停止";
  return isEn ? "Completed" : "已完成";
}

function formatHookOutputKindLabel(kind: HookOutputKind, isEn: boolean): string {
  if (kind === "message") return isEn ? "Message" : "消息";
  if (kind === "feedback") return isEn ? "Feedback" : "反馈";
  if (kind === "error") return isEn ? "Error" : "错误";
  if (kind === "stop_reason") return isEn ? "Stop reason" : "停止原因";
  return isEn ? "Output" : "输出";
}

function HookStatsDialogContent({
  hooks,
  isEn,
  onClose,
}: {
  hooks: readonly TurnHookDiagnosticEntry[];
  isEn: boolean;
  onClose: () => void;
}) {
  const { formatMessage } = useI18n();
  const titleId = useId();
  const dialogRef = useFocusTrap(true);
  useWorkbenchFocusGuard(true);
  const [expandedIndices, setExpandedIndices] = useState<Set<number>>(() => new Set(hooks.length > 0 ? [0] : []));

  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [onClose]);

  const normalized = hooks.map((hook) => {
    const outcome = normalizeHookOutcome(hook);
    const outputs = hook.outputs?.length
      ? hook.outputs
      : hook.summary
        ? [{ kind: (outcome === "failed" ? "error" : outcome === "blocked" ? "feedback" : "message") as HookOutputKind, text: hook.summary }]
        : [];
    return { hook, outcome, outputs };
  });
  const totalRuns = normalized.length;
  const blockedCount = normalized.filter((item) => item.outcome === "blocked").length;
  const failedCount = normalized.filter((item) => item.outcome === "failed").length;

  const toggleIndex = (idx: number) => {
    setExpandedIndices((prev) => {
      const next = new Set(prev);
      if (next.has(idx)) next.delete(idx);
      else next.add(idx);
      return next;
    });
  };

  return createPortal(
    <div
      className="mc-hook-stats-backdrop"
      role="presentation"
      onClick={onClose}
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 1200,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        background: "color-mix(in oklab, black 45%, transparent)",
        padding: 16,
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-testid="turn-diagnostics-hooks"
        tabIndex={-1}
        onClick={(event) => event.stopPropagation()}
        style={{
          width: "min(720px, 100%)",
          maxHeight: "82vh",
          overflow: "auto",
          borderRadius: "var(--radius-lg, 12px)",
          border: "1px solid var(--border-subtle)",
          background: "var(--surface-panel, var(--surface-base))",
          color: "var(--text-primary)",
          padding: 20,
          display: "grid",
          gap: 14,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
          <h2 id={titleId} style={{ margin: 0, fontSize: "var(--text-md)", fontWeight: "var(--fw-semibold)" }}>
            {formatMessage({ id: "assistantMessage.hookStats.dialogTitle" })}
          </h2>
          <button
            type="button"
            className="btn-ghost mc-icon-button mc-icon-button-compact"
            aria-label={isEn ? "Close" : "关闭"}
            onClick={onClose}
          >
            <X size={15} aria-hidden="true" />
          </button>
        </div>

        <div
          data-testid="hook-stats-summary-cards"
          style={{ display: "grid", gridTemplateColumns: "repeat(3, minmax(0, 1fr))", gap: 10 }}
        >
          <div style={{ padding: "10px 12px", borderRadius: "var(--radius-md, 8px)", border: "1px solid var(--border-subtle)", background: "var(--surface-soft)" }}>
            <div style={{ fontSize: "var(--text-xs)", color: "var(--text-muted)" }}>{isEn ? "Runs" : "运行次数"}</div>
            <div data-testid="hook-stats-runs-count" style={{ fontSize: "var(--text-lg)", fontWeight: "var(--fw-semibold)" }}>{totalRuns}</div>
          </div>
          <div style={{ padding: "10px 12px", borderRadius: "var(--radius-md, 8px)", border: "1px solid var(--border-subtle)", background: "var(--surface-soft)" }}>
            <div style={{ fontSize: "var(--text-xs)", color: "var(--text-muted)" }}>{isEn ? "Blocked" : "已拦截"}</div>
            <div
              data-testid="hook-stats-blocked-count"
              style={{
                fontSize: "var(--text-lg)",
                fontWeight: "var(--fw-semibold)",
                color: blockedCount > 0 ? "var(--state-warning)" : "var(--text-primary)",
              }}
            >
              {blockedCount}
            </div>
          </div>
          <div style={{ padding: "10px 12px", borderRadius: "var(--radius-md, 8px)", border: "1px solid var(--border-subtle)", background: "var(--surface-soft)" }}>
            <div style={{ fontSize: "var(--text-xs)", color: "var(--text-muted)" }}>{isEn ? "Failed" : "失败"}</div>
            <div
              data-testid="hook-stats-failed-count"
              style={{
                fontSize: "var(--text-lg)",
                fontWeight: "var(--fw-semibold)",
                color: failedCount > 0 ? "var(--state-warning)" : "var(--text-primary)",
              }}
            >
              {failedCount}
            </div>
          </div>
        </div>

        <div style={{ display: "grid", gap: 8 }}>
          <h3 style={{ margin: 0, fontSize: "var(--text-xs)", fontWeight: "var(--fw-semibold)", color: "var(--text-secondary)", textTransform: "uppercase" }}>
            {isEn ? "Run history" : "运行历史"}
          </h3>
          {normalized.map(({ hook, outcome, outputs }, idx) => {
            const expanded = expandedIndices.has(idx);
            const highlighted = outcome === "blocked" || outcome === "failed";
            return (
              <div
                key={`${hook.title}-${idx}`}
                data-hook-outcome={outcome}
                style={{
                  borderRadius: "var(--radius-md, 8px)",
                  border: highlighted
                    ? "1px solid color-mix(in oklab, var(--state-warning) 55%, var(--border-subtle))"
                    : "1px solid var(--border-subtle)",
                  background: "var(--surface-soft)",
                  overflow: "hidden",
                }}
              >
                <button
                  type="button"
                  aria-expanded={expanded}
                  onClick={() => toggleIndex(idx)}
                  style={{
                    width: "100%",
                    display: "flex",
                    alignItems: "center",
                    gap: 8,
                    padding: "9px 12px",
                    border: 0,
                    background: "transparent",
                    color: "var(--text-primary)",
                    fontSize: "var(--text-xs)",
                    cursor: "pointer",
                    textAlign: "left",
                  }}
                >
                  {expanded ? <ChevronUp size={13} aria-hidden="true" /> : <ChevronDown size={13} aria-hidden="true" />}
                  <strong style={{ fontWeight: "var(--fw-semibold)" }}>{hook.eventName || hook.title}</strong>
                  <span
                    style={{
                      padding: "1px 6px",
                      borderRadius: 9999,
                      border: "1px solid var(--border-subtle)",
                      fontSize: 10.5,
                      color: "var(--text-secondary)",
                    }}
                  >
                    {formatHookSourceLabel(hook.source, isEn)}
                  </span>
                  <span
                    data-testid={`hook-outcome-badge-${idx}`}
                    style={{
                      marginInlineStart: "auto",
                      padding: "1px 7px",
                      borderRadius: 9999,
                      fontSize: 10.5,
                      fontWeight: "var(--fw-medium)",
                      background: highlighted
                        ? "color-mix(in oklab, var(--state-warning) 18%, transparent)"
                        : outcome === "stopped"
                          ? "color-mix(in oklab, var(--text-muted) 15%, transparent)"
                          : "color-mix(in oklab, var(--state-success) 16%, transparent)",
                      color: highlighted
                        ? "var(--state-warning)"
                        : outcome === "stopped"
                          ? "var(--text-secondary)"
                          : "var(--state-success)",
                    }}
                  >
                    {formatHookOutcomeLabel(outcome, isEn)}
                  </span>
                </button>
                {expanded && (
                  <div
                    style={{
                      borderTop: "1px solid var(--border-subtle)",
                      padding: "8px 12px 10px",
                      display: "grid",
                      gap: 6,
                      fontSize: "var(--text-xs)",
                    }}
                  >
                    {outputs.length === 0 ? (
                      <div style={{ color: "var(--text-muted)" }}>
                        {isEn ? "No output produced" : "未产生输出"}
                      </div>
                    ) : (
                      outputs.map((entry, outIdx) => (
                        <div key={outIdx} data-hook-output-kind={entry.kind} style={{ display: "grid", gap: 2 }}>
                          <span style={{ color: "var(--text-muted)", fontWeight: "var(--fw-medium)" }}>
                            {formatHookOutputKindLabel(entry.kind, isEn)}
                          </span>
                          <pre
                            style={{
                              margin: 0,
                              padding: "6px 8px",
                              borderRadius: "var(--radius-sm, 6px)",
                              background: "var(--surface-base)",
                              border: "1px solid var(--border-subtle)",
                              whiteSpace: "pre-wrap",
                              wordBreak: "break-word",
                              fontFamily: "var(--font-mono)",
                              fontSize: 11.5,
                              color: "var(--text-primary)",
                            }}
                          >
                            {entry.text}
                          </pre>
                        </div>
                      ))
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>,
    document.body,
  );
}

function safeInlineImageUrl(artifact: ArtifactPreview): string {
  return inlineImageResourceUrl(artifact.url);
}

function ImageGenerationProgress({
  progress,
  fallbackFailureMessage,
  recoverable,
  settledWithoutOutput,
}: {
  progress: ProgressContentBlock;
  fallbackFailureMessage?: string;
  recoverable?: boolean;
  settledWithoutOutput?: boolean;
}) {
  const { t: tr } = useI18n();
  const failed = progress.status === "failed";
  const incomplete = progress.status === "partial";
  const completed = progress.status === "completed";
  const awaitingImage = !failed && !incomplete && !settledWithoutOutput;
  const detail = String(
    progress.detail
      || (failed || incomplete ? fallbackFailureMessage : "")
      || progress.summary
      || progress.message,
  ).trim();
  return (
    <div
      className={failed
        ? "assistant-cell-image-placeholder assistant-cell-image-error"
        : "assistant-cell-image-placeholder"}
      data-running={awaitingImage ? "true" : "false"}
      data-status={progress.status}
      role={failed ? "alert" : "status"}
      aria-live="polite"
    >
      <span className="assistant-cell-image-placeholder-visual" aria-hidden="true">
        {failed
          ? <AlertTriangle size={22} />
          : <PhotoSparkle size={24} />}
      </span>
      <span className="assistant-cell-image-placeholder-copy">
        <strong>
          {failed
            ? tr("图像生成失败")
            : incomplete
              ? tr("图像生成未完整结束")
              : completed
                ? settledWithoutOutput ? tr("图像生成完成") : tr("正在载入生成结果")
                : progress.message || tr("正在生成图像")}
        </strong>
        {detail && detail !== progress.message && <small>{detail}</small>}
        {failed && recoverable && <small>{tr("服务暂时不可用，可以重试。")}</small>}
      </span>
    </div>
  );
}

function GeneratedArtifactCard({
  artifact,
  imageNumber,
  conversationId,
}: {
  artifact: ArtifactPreview;
  imageNumber?: number;
  conversationId?: string;
}) {
  const { t: tr, formatMessage } = useI18n();
  const generatedLabel = imageNumber === undefined ? undefined
    : formatMessage({ id: "codex.localConversation.generatedImage" }, { imageNumber });
  const closeLabel = imageNumber === undefined ? undefined
    : formatMessage({ id: "codex.localConversation.closeGeneratedImagePreview" });
  const imageAlt = generatedLabel ?? tr("图片");
  const ownerId = useId();
  const stateModRef = useRef<ImagePreviewStateModule | null>(null);
  const overlayWantedRef = useRef(false);
  const [fallbackOverlayOpen, setFallbackOverlayOpen] = useState(false);
  const openBtnRef = useRef<HTMLButtonElement | null>(null);
  const [loadedImageUrl, setLoadedImageUrl] = useState("");
  const [failedImageUrl, setFailedImageUrl] = useState("");
  const [imageReloadNonce, setImageReloadNonce] = useState(0);
  const isConnected = useAppStore((state) => state.isConnected);
  const kind = canonicalArtifactKind(artifact.kind, artifact.mediaType);
  const mediaType = artifactMediaTypeForProjection(artifact.mediaType, kind) || "";
  const inlineUrl = kind === "image" ? safeInlineImageUrl(artifact) : "";
  const sessionId = isConnected ? String(getWebSocket()?.sessionId || "").trim() : "";
  const persistedImageUrl = useMemo(() => {
    if (kind !== "image" || !isDisplayableImageMediaType(mediaType)) return "";
    return withPreviewCacheBust(artifactResourceUrl({
      artifactId: artifact.artifactId,
      conversationId,
      sessionId,
      source: "artifact",
      originalUrl: inlineUrl,
      isConnected,
    }), imageReloadNonce);
  }, [artifact.artifactId, conversationId, imageReloadNonce, inlineUrl, isConnected, kind, mediaType, sessionId]);
  const imageUrl = persistedImageUrl;
  const imageLoaded = Boolean(imageUrl && loadedImageUrl === imageUrl);
  const imageFailed = Boolean(imageUrl && failedImageUrl === imageUrl);

  const freshImageUrl = () => {
    return withPreviewCacheBust(artifactResourceUrl({
      artifactId: artifact.artifactId,
      conversationId,
      sessionId,
      source: "artifact",
      originalUrl: inlineUrl,
      isConnected,
    }), imageReloadNonce) || imageUrl;
  };

  useEffect(() => {
    const mod = stateModRef.current;
    if (!mod || !overlayWantedRef.current) return;
    const snap = mod.getImagePreviewOverlaySnapshot();
    if (!snap.open || snap.ownerId !== ownerId) return;
    mod.updateImagePreviewOverlay(ownerId, {
      conversationId,
      items: [
        {
          id: artifact.artifactId,
          src: imageUrl,
          alt: imageAlt,
          closeLabel,
          title: artifact.summary || generatedImageFilename(artifact),
          mediaType: mediaType || "image/png",
          artifactId: artifact.artifactId,
          conversationId,
          source: "artifact",
          keepOpenWhileReconnecting: true,
        },
      ],
    });
  }, [artifact, closeLabel, conversationId, imageAlt, imageUrl, mediaType, ownerId]);

  useEffect(() => {
    return () => {
      overlayWantedRef.current = false;
      const mod = stateModRef.current;
      if (!mod) return;
      const current = mod.getImagePreviewOverlaySnapshot();
      if (current.open && current.ownerId === ownerId) {
        mod.closeImagePreviewOverlay({ restoreFocus: false });
      }
    };
  }, [ownerId]);

  const openImageLightbox = () => {
    const nextUrl = freshImageUrl();
    if (!nextUrl) {
      pushToast(tr("图片内容尚未载入。"), "warning", 2400);
      return;
    }
    overlayWantedRef.current = true;
    const openWithMod = (mod: ImagePreviewStateModule) => {
      stateModRef.current = mod;
      if (!overlayWantedRef.current) return;
      if (!mod.hasGlobalImagePreviewHost()) {
        setFallbackOverlayOpen(true);
      }
      mod.openImagePreviewOverlay({
        ownerId,
        conversationId,
        initialIndex: 0,
        onCloseFocusReturn: () => {
          overlayWantedRef.current = false;
          setFallbackOverlayOpen(false);
          openBtnRef.current?.focus();
        },
        items: [
          {
            id: artifact.artifactId,
            src: nextUrl,
            alt: imageAlt,
            closeLabel,
            title: artifact.summary || generatedImageFilename(artifact),
            mediaType: mediaType || "image/png",
            artifactId: artifact.artifactId,
            conversationId,
            source: "artifact",
            keepOpenWhileReconnecting: true,
          },
        ],
      });
    };
    if (stateModRef.current) {
      openWithMod(stateModRef.current);
    } else {
      void loadImagePreviewState().then(openWithMod);
    }
  };

  const openPreview = () => {
    if (!conversationId) return;
    openArtifactPreview({
      artifactId: artifact.artifactId,
      name: artifact.summary || (kind === "image" ? tr("生成图片") : tr("生成文件")),
      summary: artifact.summary,
      mediaType,
      kind,
      conversationId,
    });
  };

  const copyImage = async () => {
    const sourceUrl = freshImageUrl();
    if (!sourceUrl) {
      pushToast(tr("图片内容尚未载入，暂时无法复制。"), "warning", 3200);
      return;
    }
    try {
      const ClipboardItemCtor = globalThis.ClipboardItem;
      if (!ClipboardItemCtor || typeof navigator.clipboard?.write !== "function") {
        throw new Error("Image clipboard is unavailable.");
      }
      const response = await fetch(sourceUrl);
      if (!response.ok) throw new Error(`Image request failed (${response.status}).`);
      const blob = await response.blob();
      await navigator.clipboard.write([new ClipboardItemCtor({ [blob.type || mediaType || "image/png"]: blob })]);
      pushToast(tr("图片已复制"), "success", 1800);
    } catch {
      pushToast(tr("当前系统无法直接复制图片，请使用保存图片。"), "warning", 3600);
    }
  };

  const saveImage = async () => {
    const sourceUrl = freshImageUrl();
    if (!sourceUrl) {
      pushToast(tr("图片内容尚未载入，暂时无法保存。"), "warning", 3200);
      return;
    }
    try {
      const response = await fetch(sourceUrl);
      if (!response.ok) throw new Error(`Image request failed (${response.status}).`);
      const blob = await response.blob();
      await saveBlobFile(blob, generatedImageFilename(artifact));
    } catch (error) {
      pushToast(error instanceof Error ? error.message : String(error), "error", 3200);
    }
  };

  if (kind === "image") {
    return (
      <div
        className="assistant-cell-image-card"
        data-artifact-id={artifact.artifactId}
        data-artifact-conversation-id={conversationId || undefined}
      >
        {imageUrl && !imageFailed ? (
          <button
            ref={openBtnRef}
            type="button"
            className="assistant-cell-image-open"
            data-loaded={imageLoaded ? "true" : "false"}
            onClick={() => {
              if (imageLoaded) openImageLightbox();
            }}
            aria-label={generatedLabel ?? tr("查看图片大图")}
          >
            <img
              className="assistant-cell-generated-image"
              src={imageUrl}
              alt={imageAlt}
              loading="lazy"
              decoding="async"
              onLoad={() => {
                setLoadedImageUrl(imageUrl);
                if (failedImageUrl === imageUrl) setFailedImageUrl("");
              }}
              onError={() => setFailedImageUrl(imageUrl)}
            />
            {!imageLoaded && (
              <span className="assistant-cell-image-load-mask" role="status" aria-label={tr("正在载入图片")}>
                <span aria-hidden="true"><PhotoSparkle size={24} /></span>
                <strong>{tr("正在载入图片")}</strong>
              </span>
            )}
          </button>
        ) : (
          <button
            type="button"
            className="assistant-cell-image-unavailable"
            onClick={() => {
              if (isConnected && conversationId) setImageReloadNonce((value) => value + 1);
            }}
            disabled={!isConnected || !conversationId}
          >
            <PhotoSparkle size={24} aria-hidden="true" />
            <span>
              {!conversationId
                ? tr("图片未关联到会话")
                : isConnected
                ? imageFailed
                  ? tr("图片载入失败，点击重试")
                  : tr("正在准备图片")
                : tr("连接恢复后将自动载入图片")}
            </span>
          </button>
        )}
        {imageLoaded && (
          <span className="assistant-cell-image-actions" aria-label={tr("图片操作")}>
            <button type="button" onClick={openImageLightbox} title={tr("查看大图")} aria-label={tr("查看大图")}>
              <Maximize2 size={15} />
            </button>
            <button type="button" onClick={() => void copyImage()} title={tr("复制图片")} aria-label={tr("复制图片")}>
              <Copy size={15} />
            </button>
            <button type="button" onClick={() => void saveImage()} title={tr("保存图片")} aria-label={tr("保存图片")}>
              <Download size={15} />
            </button>
          </span>
        )}
        {fallbackOverlayOpen && (
          <Suspense fallback={null}>
            <LazyFallbackImagePreviewOverlay />
          </Suspense>
        )}
      </div>
    );
  }

  return (
    <button
      type="button"
      className="assistant-cell-artifact-card"
      onClick={openPreview}
      aria-label={tr("打开{v0}", { v0: artifact.summary || tr("生成文件") })}
    >
      {fileIcon(artifact.summary || "file", { size: 18, className: "assistant-cell-artifact-file-icon" })}
      <span>
        <strong>{artifact.summary || tr("生成文件")}</strong>
        <small>{[mediaType, artifact.bytes != null ? formatFileSize(artifact.bytes) : ""].filter(Boolean).join(" · ")}</small>
      </span>
    </button>
  );
}

const LazyFallbackImagePreviewOverlay = lazy(
  () => import("../../components/image-preview/ImagePreviewOverlay"),
);

function generatedImageFilename(artifact: ArtifactPreview): string {
  const extension = artifact.mediaType === "image/jpeg"
    ? "jpg"
    : artifact.mediaType === "image/webp"
      ? "webp"
      : artifact.mediaType === "image/gif"
        ? "gif"
        : "png";
  const base = String(artifact.summary || "generated-image")
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80) || "generated-image";
  return `${base}.${extension}`;
}

function GeneratedFileLink({
  attachment,
  conversationId,
  workspaceRoot,
}: {
  attachment: AssistantReplyAttachment;
  conversationId?: string;
  workspaceRoot: string;
}) {
  const { t: tr } = useI18n();
  const fileName = attachment.path.split(/[/\\]/).filter(Boolean).pop() || attachment.path;
  const mediaType = mediaTypeForPath(attachment.path);
  const [openMenu, setOpenMenu] = useState(false);
  const openMenuId = useId();
  const openMenuButton = useRef<HTMLButtonElement>(null);
  const extension = fileName.split(".").pop()?.toLowerCase() || "";
  const isPowerPoint = /^(?:pptx?|ppsx?|potx?)$/.test(extension);
  const formatLabel = isPowerPoint ? "PowerPoint" : outputFileFormatName(extension, tr("文件"));
  const hasLocalShell = isDesktop() && !runtime()?.remoteHost;
  const owner = fileWorkspaceOwner(useAppStore.getState(), conversationId ?? null, workspaceRoot);
  const absolutePath = workspaceFileAbsolutePath({ ...owner, browserRoot: workspaceRoot }, attachment.path);
  const openAttachment = () => {
    openWorkspaceFilePreview({
      path: attachment.path,
      name: fileName,
      mediaType,
      kind: attachment.isImage ? "image" : "file",
      workspaceRoot,
      conversationId,
    });
  };

  const sizeLabel = formatFileSize(attachment.size);
  const openMenuItems: ContextMenuItem[] = [
    { label: tr("预览"), onClick: openAttachment },
    ...(hasLocalShell ? [
      { label: tr("使用默认应用打开"), onClick: () => { void openPath(absolutePath); } },
      { label: tr("在文件管理器中显示"),
        onClick: () => { void revealPath(absolutePath); } },
    ] : []),
  ];
  const { onContextMenu, menu } = useContextMenu(() => [
    ...openMenuItems,
    { label: "", separator: true },
    { label: tr("复制路径"), onClick: () => { void copyText(attachment.path, tr("路径")); } },
  ]);

  return (
      <div className="assistant-cell-output-file-row" onContextMenu={onContextMenu}>
        <button
          type="button"
          className="assistant-cell-output-file"
          title={attachment.path}
          onClick={openAttachment}
          aria-label={fileName}
        >
          <span className="assistant-cell-output-file-icon" aria-hidden="true">
            {isPowerPoint
              ? <PowerPointResourceIcon size={24} className="assistant-cell-output-file-icon-svg" />
              : fileIcon(attachment.path, { size: 24, className: "assistant-cell-output-file-icon-svg" })}
          </span>
          <span className="assistant-cell-output-file-copy">
            <span className="assistant-cell-output-file-name">{fileName}</span>
            <span className="assistant-cell-output-file-format">{formatLabel}</span>
          </span>
          <span className="assistant-cell-output-file-size assistant-cell-output-file-sr-only">{sizeLabel}</span>
        </button>
        <div className="assistant-cell-output-file-open">
          <button type="button" className="assistant-cell-output-file-open-primary" aria-label={tr("打开")}
            onClick={() => { if (hasLocalShell) void openPath(absolutePath); else openAttachment(); }}>Open</button>
          <button ref={openMenuButton} type="button" className="assistant-cell-output-file-open-menu" aria-label={tr("打开方式")}
            aria-haspopup="menu" aria-expanded={openMenu} aria-controls={openMenu ? openMenuId : undefined}
            onMouseDown={event => event.preventDefault()}
            onClick={() => setOpenMenu(value => !value)}
            onKeyDown={event => {
              if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault(); setOpenMenu(true);
              }
            }}>
            <MenuControlSourceIcon icon="chevronDown" size={16} />
          </button>
        </div>
        {openMenu && <ContextMenu id={openMenuId} ariaLabel={tr("打开方式")} items={openMenuItems}
          anchor={openMenuButton.current ?? undefined} returnFocusTo={openMenuButton.current ?? undefined}
          position={{ x: 0, y: 0 }} side="bottom" align="end" onClose={() => setOpenMenu(false)} />}
        {menu}
      </div>
  );
}

function outputFileFormatName(extension: string, fallback: string): string {
  if (/^(?:docx?|dotx?)$/.test(extension)) return "Word";
  if (/^(?:xlsx?|xltx?)$/.test(extension)) return "Excel";
  if (extension === "pdf") return "PDF";
  if (extension === "tex") return "LaTeX";
  return extension ? extension.toUpperCase() : fallback;
}

function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "?";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function sourceLabel(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.hostname.replace(/^www\./i, "");
  } catch {
    return url;
  }
}

function displaySourceLabel(label: string | undefined, url: string): string {
  const fallback = sourceLabel(url);
  const trimmed = String(label || "").trim();
  if (!trimmed) return fallback;
  const compact = trimmed.replace(/\s+/g, "");
  if (/^[\w.-]+\.[a-z]{2,}(?:\/\S*)?$/i.test(compact)) {
    return compact.replace(/^www\./i, "");
  }
  if (/\.[a-z]\s+[a-z](?:\b|\/)/i.test(trimmed)) {
    return fallback;
  }
  return trimmed;
}

function sourceKey(url: string): string {
  if (!/^https?:\/\//i.test(url)) return url;
  try {
    return new URL(url).hostname.replace(/^www\./i, "").toLowerCase();
  } catch {
    return url;
  }
}

function uniqueCitationSources(content: string, citations: AssistantMarkdownCellState["citations"] = []): Array<{ key: string; url?: string; label: string; title?: string }> {
  const citedIndexes = extractInlineCitationIndexes(content);
  const seen = new Set<string>();
  const sources: Array<{ key: string; url?: string; label: string; title?: string }> = [];
  for (const [index, citation] of citations.entries()) {
    if (citedIndexes.size > 0) {
      if (!citedIndexes.has(index + 1)) continue;
    } else if (!citation.providerNative) {
      continue;
    }
    const url = citationUrl(citation);
    const source = String(citation.source || citation.url || "").trim();
    const key = sourceKey(source);
    if (!source || seen.has(key)) continue;
    seen.add(key);
    sources.push({
      key,
      ...(url ? { url } : {}),
      label: url
        ? displaySourceLabel(citation.label, url)
        : citation.label || citation.title || "Provider location",
      title: citation.title,
    });
  }
  return sources;
}
