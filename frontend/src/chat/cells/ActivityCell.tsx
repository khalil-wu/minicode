import { ProcessShimmer } from "../../components/ProcessShimmer";
import { GuardianReviewGlyph, GuardianToolReviews } from "./GuardianReviewCell";
import { GuardianPatchCell } from "./GuardianPatchCell";
import { memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type SyntheticEvent } from "react";
import { Check, Circle, Globe, ImageView, Skills } from "../../lib/icons";
import { ProcessDisclosureChevron } from "../../components/ProcessDisclosureChevron";
import type { ActivityCellState } from "./cell-types";
import type { ArtifactPreview } from "../../stores/types";
import { useAppStore } from "../../stores";
import {
  type ActivityDetail,
  type ActivityToolRecord,
  readableTimelineTitle,
  workspaceSearchSummary,
  recordSearchInputs,
  describeRecordDetail,
  describeRecordDetails,
  hasOutputPreview,
  getRecordOutputPreview,
  getRecordOutputText,
  isHttpUrl,
  fileLabel,
  imageViewTargets,
  isImageViewRecord,
  recordInputTarget,
  readableRecordLabel,
  planUpdateSteps,
  type PlanUpdateStep,
  isWebFetchActivity,
  isWebFetchRecord,
  extractWebSearchSources,
  recordPresentationStatus,
  isBrowserRecord,
  isCodeModeRecord,
} from "./activity-cell-helpers";
import { getToolDiffStats, isToolCallAwaitingApproval, isToolCallExecuting, toolCleanupNotice } from "../../lib/tool-call-reducer";
import {
  activityCellStatus,
  formatCellDuration,
  isRunningCellStatus,
} from "./cell-status";
import { readableToolLabel } from "../tool-display-name";
import { ToolGlyph } from "../tool-utils";
import { openWebTarget } from "../open-web-target";
import { normalizeAgentErrorMessage, normalizeToolErrorMessage, purifyToolErrorText } from "../error-messages";
import { extractFilePathFromDiff, parseUnifiedDiffLines } from "../../lib/unified-diff";
import { FileChangeEvidenceCard, FileChangeRecordEvidence, FileChangeStats, FullOutputEvidenceButton, fileChangeLabels, fileChangeOpenLine } from "./FileChangeEvidenceCard";
import { diffFileChangeType } from "./diff-cell-labels";
import { getWebSocket } from "../../hooks/useWebSocket";
import { openArtifactPreview, openLocalFilePreview, openWorkspaceFileLink, openWorkspaceFilePreview } from "../open-attachment-preview";
import { workspaceRootsEqual } from "../../lib/workspace-path";
import { workspaceRawResourceUrlWithToken } from "../../protocol/api";
import { workspaceRequestOwner } from "../../protocol/workspace-owner";
import { ImageViewDialog } from "../../components/image-preview/ImageViewDialog";
import { FocusTrapParentContext, hasOtherActiveFocusTrap } from "../../hooks/useFocusTrap";
import { ImageViewContextMenu, getGeneratedImageContextMenuItems } from "../../components/image-preview/image-view-context-menu";
import {
  artifactResourceUrl,
  inlineImageResourceUrl,
  withPreviewCacheBust,
} from "../../lib/artifact-resource";
import {
  artifactMediaTypeForProjection,
  artifactSummaryForRecord,
  canonicalArtifactKind,
  recordHasImageArtifact,
} from "../../lib/artifact-projection";
import {
  isProviderRequestProgress,
  isProviderStreamError,
  type ProviderProgressSnapshot,
} from "../../lib/provider-progress";
import { StreamErrorCell } from "./StreamErrorCell";
import "./cells.css";
import { useTranscriptSearch } from "../TranscriptSearchContext";
import { isUserQuestionRecord, ToolResultText, UserQuestionResult } from "../tool-calls/renderers/ToolTextRenderer";
import { ProcessDetailReadingContext, useTranscriptReadingPreference } from "../transcript-reading-state";
import { useProcessDisclosure } from "../../agent-loop/components/useProcessDisclosure";
import { useI18n } from "../../i18n";
import { activityKindFromToolRecord } from "../../lib/turn-projection";
import { McpToolCallCell } from "./McpToolCallCell";
import { isNativeWebSearchRecord, NativeWebSearchCell } from "./NativeWebSearchCell";

const isPublicFaviconHost = (host: string): boolean => {
  const clean = host.trim().toLowerCase();
  if (!clean || clean === "localhost" || clean.endsWith(".local")) return false;
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(clean) || clean.includes(":")) return false;
  return clean.includes(".");
};

function WebSourceFavicon({ host }: { host: string }) {
  const [failed, setFailed] = useState(false);
  if (failed || !isPublicFaviconHost(host)) {
    return <Globe size={12} aria-hidden="true" />;
  }
  return (
    <img
      src={`https://www.google.com/s2/favicons?domain=${encodeURIComponent(host)}&sz=32`}
      alt=""
      aria-hidden="true"
      width={12}
      height={12}
      loading="lazy"
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
      style={{ width: 12, height: 12, borderRadius: 2, flexShrink: 0 }}
    />
  );
}

type ActivityCellProps = { cell: ActivityCellState; conversationId?: string; workspaceRoot?: string };

export const ActivityCell = memo(function ActivityCell(props: ActivityCellProps) {
  const { cell, conversationId, workspaceRoot } = props;
  const records = cell.toolCallRecords ?? [];
  if (!records.some(record => isNativeWebSearchRecord(record) || record.mcpSource && !record.streamingAnnouncement)) return <GenericActivityCell {...props} />;
  return <>{records.map(record => {
    if (isNativeWebSearchRecord(record)) return <NativeWebSearchCell key={record.id} record={record} conversationId={conversationId} />;
    const reviews = cell.automaticApprovalReviews?.filter(review => review.target_item_id === record.id || records.length === 1);
    if (record.mcpSource && !record.streamingAnnouncement) return <McpToolCallCell key={record.id} record={record}
      conversationId={conversationId ?? ""} reviews={reviews} guardianDeclined={cell.guardianDeclined} />;
    const status: ActivityCellState["status"] = record.status === "success" ? "done"
      : ["failed", "blocked", "timeout"].includes(record.status) ? "failed"
      : record.status === "cancelled" ? "interrupted" : record.status === "partial" ? "partial"
      : isToolCallExecuting(record) ? "running" : isToolCallAwaitingApproval(record) ? "pending_approval" : "pending";
    return <GenericActivityCell key={record.id} conversationId={conversationId} workspaceRoot={workspaceRoot}
      cell={{ ...cell, id: `${cell.id}:${record.id}`, activityKind: activityKindFromToolRecord(record),
        status, toolCallRecords: [record], automaticApprovalReviews: reviews,
        artifacts: cell.artifacts?.filter(artifact => artifact.artifactId === record.artifactId) }} />;
  })}</>;
});

/**
 * ActivityCell — compact action + original target, with evidence on disclosure.
 *
 * Tool failures and partial results retain their actual evidence on disclosure.
 * The compact row only shows the operation and its target.
 */
const GenericActivityCell = memo(function GenericActivityCell({
  cell,
  conversationId,
  workspaceRoot,
}: {
  cell: ActivityCellState;
  /** Explicit owner for artifacts in this cell.  Cells can be rendered from a
   * historical or child transcript while the app's active conversation differs. */
  conversationId?: string;
  workspaceRoot?: string;
}) {
  const { t, locale } = useI18n();
  const developerMode = useAppStore((s) => s.viewMode === "verbose");
  const isConnected = useAppStore((s) => s.isConnected);
  const workingDirectory = useAppStore((s) => workspaceRoot ?? s.workingDirectory);
  const ownerConversationId = String(conversationId || "").trim();
  const records = useMemo(() => cell.toolCallRecords ?? [], [cell.toolCallRecords]);
  const hasRecords = records.length > 0;
  const recordCollections = useMemo(() => {
    const browserRecords: ActivityToolRecord[] = [];
    const planRecords: ActivityToolRecord[] = [];
    const nonPlanRecords: ActivityToolRecord[] = [];
    const questionRecords: ActivityToolRecord[] = [];
    const fetchBodyRecords: ActivityToolRecord[] = [];
    const fullOutputRecords: ActivityToolRecord[] = [];
    const recordStatuses = records.map(recordPresentationStatus);
    for (const record of records) {
      const browser = isBrowserRecord(record);
      const question = isUserQuestionRecord(record);
      if (browser) browserRecords.push(record);
      if (planUpdateSteps(record).length > 0) planRecords.push(record);
      if (record.name !== "update_plan" && !browser && !question) nonPlanRecords.push(record);
      if (question) questionRecords.push(record);
      if (isWebFetchRecord(record) && record.artifactId) fetchBodyRecords.push(record);
      if (record.artifactId && !recordHasImageArtifact(record) && !isWebFetchRecord(record)) fullOutputRecords.push(record);
    }
    return { browserRecords, planRecords, nonPlanRecords, questionRecords, fetchBodyRecords, fullOutputRecords, recordStatuses };
  }, [records]);
  const { browserRecords, planRecords, nonPlanRecords, questionRecords, fetchBodyRecords, fullOutputRecords, recordStatuses } = recordCollections;
  const isBrowserAction = browserRecords.length > 0;
  const isFileChange = cell.activityKind === "fileChange";
  const isImageView = hasRecords && records.every(isImageViewRecord);
  const guardianReviewing = cell.automaticApprovalReviews?.some(review => review.status === "in_progress") === true;
  const isRead = cell.activityKind === "fileRead";
  const isWorkspaceSearch = cell.activityKind === "workspaceSearch";
  const isWorkspaceList = cell.activityKind === "workspaceList";
  const isWebAction = cell.activityKind === "webSearch";
  const isWebFetchAction = isWebFetchActivity(cell);
  const isInlineAction = isRead || isWorkspaceSearch || isWorkspaceList || isWebAction;
  const presentationStatus = cell.status === "done" && recordStatuses.some((status, index) => status !== records[index].status)
    ? recordStatuses.every((status) => status === "failed") ? "failed" : "partial"
    : cell.status;
  const status = activityCellStatus(presentationStatus);
  const isRunning = hasRecords ? records.some(isToolCallExecuting) : isRunningCellStatus(status);
  const shouldAutoExpand = (isImageView && recordStatuses.every(status => status === "success")) || !cell.collapsed;
  const [expansionPreference, setIsExpanded, userToggled] = useTranscriptReadingPreference(`activity:${cell.id}`, shouldAutoExpand);
  const isExpanded = useTranscriptSearch() || expansionPreference;
  const protectDetailReading = useContext(ProcessDetailReadingContext);
  const disclosure = useProcessDisclosure(isExpanded);
  const previousId = useRef(cell.id);
  const imageViewGalleryRef = useRef<HTMLDivElement>(null);
  const [hasLoadedImage, setHasLoadedImage] = useState(false);

  useEffect(() => {
    if (previousId.current !== cell.id) userToggled.current = false;
    if (!userToggled.current) setIsExpanded(shouldAutoExpand);
    previousId.current = cell.id;
  }, [cell.id, shouldAutoExpand]);

  const isFailed = presentationStatus === "failed" || presentationStatus === "interrupted";
  const isPartial = presentationStatus === "partial";
  const needsApproval = !guardianReviewing && records.some(isToolCallAwaitingApproval);
  const attentionLabel = needsApproval ? t("等待批准")
    : presentationStatus === "interrupted" ? t("已中断")
    : records.some((record) => record.status === "cancelled") ? t("已中断") : "";
  const recordDetails = useMemo(
    () => !isFileChange && !isInlineAction && hasRecords
      ? describeRecordDetails(records.filter(record => record.name !== "update_plan" && !isUserQuestionRecord(record) && (!isBrowserRecord(record) || records.length > 1)), developerMode)
      : [],
    [records, developerMode, hasRecords, isFileChange, isInlineAction],
  );
  const imageArtifacts = useMemo(() => {
    const images = new Map<string, ArtifactPreview>(records.filter(isImageArtifactRecord).map((record) => [record.artifactId!, {
      artifactId: record.artifactId!, kind: "image" as const,
      summary: artifactSummaryForRecord(record), mediaType: record.artifactMediaType, bytes: record.artifactBytes,
    }]));
    for (const artifact of cell.artifacts ?? []) {
      const original = images.get(artifact.artifactId);
      images.set(artifact.artifactId, original ? { ...artifact, summary: original.summary } : artifact);
    }
    return [...images.values()];
  }, [records, cell.artifacts]);
  const showOutputPreview = !isInlineAction
    && !isFileChange
    && !isImageView
    && !isFailed
    && !isPartial
    && !isRunning
    && hasOutputPreview(nonPlanRecords);
  const inlineDisclosureRecords = useMemo(() => {
    if (!isInlineAction) return [];
    const showTargets = records.length > 1;
    return records.filter((record) => !isBrowserRecord(record)).flatMap((record) => {
      const target = recordInputTarget(record);
      const output = getRecordOutputPreview(record);
      const visibleOutput = output.trim() === target.trim() ? "" : output;
      if (!(showTargets && target.trim()) && !visibleOutput.trim()) return [];
      return [{ record, target: showTargets ? target : "", output: visibleOutput }];
    });
  }, [isInlineAction, records]);
  const canonicalQuestions = records.length > 0 && records.every(record => record.name === "request_user_input");
  const questionCount = canonicalQuestions ? records.reduce((count, record) => count + (Array.isArray(record.args.questions) ? record.args.questions.length : 0), 0) : 0;
  const search = isWorkspaceSearch && records.length === 1 && !records[0].mcpSource && !isBrowserAction
    && (isRunning || recordStatuses[0] === "success") ? records[0] : undefined;
  const inputs = search && recordSearchInputs(search.args ?? {});
  const searchSummary = inputs && (inputs.query || !recordInputTarget(search))
    ? workspaceSearchSummary(locale, isRunning, inputs.query, inputs.path) : undefined;
  const name = searchSummary ?? (canonicalQuestions ? isRunning || presentationStatus === "pending" ? t("正在提问")
    : records.some(record => ["failed", "blocked", "timeout"].includes(record.status)) ? t("activity.questions")
    : t("已询问 {v0} 个问题", { v0: questionCount }) : readableTimelineTitle(cell, t, locale));
  const concreteToolTarget = records.length === 1
    ? recordInputTarget(records[0])
    : isBrowserAction ? [...new Set(browserRecords.map(recordInputTarget).filter(Boolean))].join(", ") : "";
  const detailValue = isImageView ? "" : hasRecords ? concreteToolTarget : cell.subtitle?.trim();
  const detail = detailValue === name ? undefined : detailValue;
  const visibleRecordDetails = recordDetails.filter((row) => row.label !== name || row.target !== (detail || "") || row.lineInfo || row.count > 1);
  const showDetailRows = !isFileChange && !isInlineAction && !isImageView
    && (visibleRecordDetails.length > 0 || planRecords.length > 0);
  const singleInlineDetail = isInlineAction && records.length === 1 ? describeRecordDetail(records[0], developerMode) : null;
  const changeDetails = useMemo(
    () => isFileChange ? buildChangeDetails(records) : [],
    [isFileChange, records],
  );
  const browserDetails = browserRecords.flatMap((record) => {
    const output = getRecordOutputPreview(record);
    const rawError = purifyToolErrorText(record.stderrPreview || record.developerDetail || record.errorInfo?.developer_detail
      || (!output ? record.userSummary || record.errorInfo?.user_summary || record.errorInfo?.user_message : "") || "");
    const error = rawError && !output.includes(rawError) ? rawError : "";
    const expression = record.args.action === "evaluate" && typeof record.args.expression === "string" ? record.args.expression : "";
    return expression.trim() || output.trim() || error.trim() ? [{ record, expression, output, error }] : [];
  });
  const errorDetails = records.flatMap((record) => {
    if (isBrowserRecord(record) || !["failed", "blocked", "timeout", "cancelled", "partial"].includes(recordPresentationStatus(record))) return [];
    const rawError = purifyToolErrorText(record.userSummary || record.errorInfo?.user_summary || getRecordOutputPreview(record) || record.stderrPreview || "");
    if (isInlineAction && rawError.trim() === getRecordOutputPreview(record).trim()) return [];
    const error = record.providerErrorType
      ? normalizeAgentErrorMessage(rawError, { includeProviderDetails: false })
      : normalizeToolErrorMessage(rawError);
    const originalDetail = normalizeToolErrorMessage(getRecordOutputPreview(record) || record.stderrPreview || record.developerDetail || record.errorInfo?.developer_detail || "");
    const detail = originalDetail.trim() !== error.trim() ? originalDetail : "";
    return error.trim() ? [{ error, detail, label: readableRecordLabel(record), record }] : [];
  });
  const hasInlineEvidence = isInlineAction && inlineDisclosureRecords.length > 0;
  const hasArtifactEvidence = !isFileChange && !isImageView && imageArtifacts.length > 0;
  const hasGenericEvidence = !isFileChange
    && !isInlineAction
    && !isImageView
    && (showDetailRows || showOutputPreview || questionRecords.length > 0);
  const progressError = cell.progress?.errorMessage?.trim();
  const progressDetail = cell.progress?.detail?.trim();
  const hasErrorEvidence = (!hasInlineEvidence && errorDetails.length > 0) || Boolean(progressError || (isFailed && progressDetail));
  const hasSkillEvidence = Boolean(cell.skill?.reason || cell.skill?.content);
  const hasHookEvidence = Boolean(cell.hook?.content || cell.hook?.summary);
  const glyphKind = activityGlyphKind(cell.activityKind, records[0]);
  const sessionId = isConnected ? getWebSocket()?.sessionId?.trim() || "" : "";
  const imageViewEntries = useMemo<ImageViewGalleryEntry[]>(() => {
    if (!isImageView || records.some(record => recordPresentationStatus(record) !== "success")) return [];
    const candidates: Array<{ branch: "artifact" | "inline" | "workspace"; baseId: string; entry: Omit<ImageViewGalleryEntry, "id"> }> = [];
    const defaultAlt = locale === "en-US" ? "Inspected image" : "已检查的图像";
    const owner = workspaceRequestOwner();
    for (const record of records) {
      const targets = imageViewTargets(record);
      const inlineUrl = inlineImageResourceUrl(record.sourceUrl);
      const mediaType = record.artifactMediaType || "image/png";
      if (record.artifactId) {
        const url = artifactResourceUrl({
          artifactId: record.artifactId,
          conversationId: ownerConversationId,
          sessionId,
          source: "artifact",
          originalUrl: inlineUrl,
          isConnected,
        });
        candidates.push({
          branch: "artifact",
          baseId: `${record.id}:${record.artifactId}`,
          entry: {
            artifactId: record.artifactId,
            src: url,
            alt: targets[0] ? fileLabel(targets[0]) : defaultAlt,
            title: targets[0] || record.displaySummary || defaultAlt,
            mediaType,
            source: "artifact",
            localPath: absoluteImagePath(targets[0]),
            originalUrl: isHttpUrl(targets[0]) ? targets[0] : undefined,
          },
        });
        continue;
      }
      if (inlineUrl) {
        candidates.push({
          branch: "inline",
          baseId: record.id,
          entry: {
            src: inlineUrl,
            alt: targets[0] ? fileLabel(targets[0]) : defaultAlt,
            title: targets[0] || record.displaySummary || defaultAlt,
            mediaType,
            source: "local",
            localPath: absoluteImagePath(targets[0]),
            originalUrl: isHttpUrl(targets[0]) ? targets[0] : undefined,
          },
        });
        continue;
      }
      for (let i = 0; i < targets.length; i += 1) {
        const targetPath = targets[i];
        if (!workingDirectory) continue;
        const rawUrl = workspaceRawResourceUrlWithToken(
          targetPath,
          workingDirectory,
          undefined,
          owner ? { ...owner, conversation_id: ownerConversationId || owner.conversation_id } : undefined,
        );
        candidates.push({
          branch: "workspace",
          baseId: `${record.id}:${i}:${targetPath}`,
          entry: {
            src: rawUrl,
            alt: fileLabel(targetPath) || defaultAlt,
            title: targetPath,
            mediaType,
            source: "workspace",
            localPath: absoluteImagePath(targetPath),
          },
        });
      }
    }
    const reservedIds = new Set(candidates.map((candidate) => candidate.baseId));
    const seenIds = new Set<string>();
    return candidates.map(({ branch, baseId, entry }) => {
      let id = baseId;
      if (seenIds.has(id)) {
        // Keep uncollided IDs (and the first occurrence in a collision) intact so
        // data-image-view-occurrence stays unchanged while cross-branch collisions
        // receive a unique branch-qualified ID that cannot shadow any raw base ID.
        id = `${baseId}#${branch}`;
        let suffix = 2;
        while (seenIds.has(id) || reservedIds.has(id)) {
          id = `${baseId}#${branch}:${suffix}`;
          suffix += 1;
        }
      }
      seenIds.add(id);
      return { id, ...entry };
    });
  }, [isImageView, isConnected, locale, ownerConversationId, records, sessionId, workingDirectory]);

  const hasImageViewGallery = isImageView && imageViewEntries.length > 0;
  const hasGalleryDisclosure = hasImageViewGallery && hasLoadedImage;
  const isGalleryExpanded = isExpanded && hasGalleryDisclosure;

  useLayoutEffect(() => {
    const gallery = imageViewGalleryRef.current;
    if (!gallery) return;
    const updateReady = () => {
      setHasLoadedImage(gallery.querySelector('img[data-loaded="true"]') !== null);
    };
    const observer = new MutationObserver(updateReady);
    observer.observe(gallery, {
      subtree: true,
      childList: true,
      attributeFilter: ["data-loaded"],
    });
    updateReady();
    return () => observer.disconnect();
  }, [hasImageViewGallery]);

  const providerProgress: ProviderProgressSnapshot | undefined = cell.progress && {
    id: cell.id,
    status: isRunning
      ? "running"
      : isFailed
        ? "failed"
        : isPartial
          ? "partial"
          : "completed",
    retryAttempt: cell.progress.retryAttempt,
    maxRetries: cell.progress.maxRetries,
    message: cell.progress.text || "",
    providerState: cell.progress.providerState,
    phase: cell.progress.phase,
    errorMessage: cell.progress.errorMessage,
  };
  const isProviderRequest = isProviderRequestProgress(providerProgress);
  const progressLabel = readableToolLabel(cell.progress?.text, isRunning);
  const settledDuration = formatCellDuration(
    cell.completedAt != null && cell.startedAt != null
      ? cell.completedAt - cell.startedAt
      : records.reduce(
          (total, record) => total + (record.durationMs ?? 0),
          0,
        ) || undefined,
  );
  const webSearchSources = useMemo(
    () => (isWebAction ? extractWebSearchSources(records) : []),
    [isWebAction, records],
  );
  const canToggleEvidence = !isImageView && (
    Boolean(cell.automaticApprovalReviews?.length) || hasInlineEvidence || hasArtifactEvidence
    || hasGenericEvidence || hasErrorEvidence || hasSkillEvidence || hasHookEvidence
    || webSearchSources.length > 0
    || fetchBodyRecords.length > 0 || browserDetails.length > 0
    || fullOutputRecords.length > 0
    || Boolean(hasRecords && !isFileChange && settledDuration)
  ) || (isImageView && hasErrorEvidence);
  const canToggle = canToggleEvidence || hasGalleryDisclosure;

  const toggleDetails = () => {
    userToggled.current = true;
    if (!isExpanded) protectDetailReading?.();
    setIsExpanded((value) => !value);
  };

  const cellStateClass = isRunning
    ? "activity-cell-running"
    : needsApproval || presentationStatus === "pending" || presentationStatus === "pending_approval"
      ? "activity-cell-pending"
    : isFailed
      ? "activity-cell-failed"
      : isPartial
        ? "activity-cell-partial"
        : "activity-cell-completed";

  if (isProviderRequest && !progressError && !(isFailed && progressDetail)) return null;
  if (isProviderStreamError(providerProgress)) return <StreamErrorCell cell={cell} />;
  if (hasRecords && records.every(isCodeModeRecord)) return null;

  // A user-input response is a standalone question disclosure, while its
  // pending userInput item is absent from the ordinary tool-activity list.
  if (canonicalQuestions) {
    const completed = !isRunning && !["pending", "pending_approval"].includes(presentationStatus);
    return <div className="activity-cell activity-cell-user-input" data-status={presentationStatus}>
      <div className="activity-cell-line">
        {completed ? <button type="button" className="activity-cell-main-button" aria-expanded={isExpanded}
          aria-label={name} onClick={toggleDetails}>
          <span className="activity-cell-name">{name}</span><ProcessDisclosureChevron expanded={isExpanded} />
        </button> : <span className="activity-cell-name" data-processing="true">{name}</span>}
      </div>
      {completed && disclosure.mounted && <div ref={disclosure.element} aria-hidden={!isExpanded}
        style={{ pointerEvents: isExpanded ? "auto" : "none", overflow: "hidden" }} className="activity-cell-expanded">
        {questionRecords.map(record => <UserQuestionResult key={record.id} record={record} text={getRecordOutputText(record)} />)}
      </div>}
    </div>;
  }

  if (isFileChange && cell.guardianPatchFiles) {
    return <GuardianPatchCell cell={cell} workspaceRoot={workingDirectory} conversationId={conversationId}
      errors={errorDetails} fullOutputRecords={fullOutputRecords} />;
  }

  if (isFileChange && hasRecords) {
    return <div className="activity-cell activity-cell-file-changes" data-status={presentationStatus} data-activity-kind="fileChange">
      {changeDetails.map(change => <ActivityFileChange key={`file:${change.record.id}:${change.path}`}
        cell={cell} change={change} workspaceRoot={workingDirectory} conversationId={conversationId}
        errors={errorDetails.filter(({ record }) => record.id === change.record.id)}
        fullOutputRecord={fullOutputRecords.find(record => record.id === change.record.id)} />)}
    </div>;
  }

  return (
    <div
      className={`activity-cell ${cellStateClass}${isImageView ? " activity-cell-image-view" : ""}`}
      data-status={needsApproval && !isRunning ? "pending_approval" : presentationStatus}
      data-activity-kind={cell.activityKind}
      data-web-action={isWebAction ? (isWebFetchAction ? "fetch" : "search") : undefined}
    >
      <div className="activity-cell-line">
        <button
          type="button"
          aria-label={canToggle ? t(isExpanded ? "收起活动详情" : "展开活动详情") : undefined}
          aria-expanded={canToggle ? isExpanded : undefined}
          disabled={!canToggle}
          data-clickable={canToggle}
          data-processing={isRunning && !isProviderRequest ? "true" : undefined}
          className="activity-cell-main-button"
          onClick={toggleDetails}
        >
          {cell.activityKind === "skill" ? <Skills size={16} className="activity-cell-tool-icon" aria-hidden="true" /> : isImageView ? <ImageView size={16} className="activity-cell-tool-icon" aria-hidden="true" />
            : <ToolGlyph kind={glyphKind} size={16} className="activity-cell-tool-icon" />}

          <ProcessShimmer active={isRunning && !isProviderRequest} className="process-line-summary">
          <span className="activity-cell-name" data-failed={isFailed} title={searchSummary ? detail : undefined}>
            {progressError && isProviderRequest ? t("错误详情") : name}
          </span>

          {!isFileChange && !isImageView && !searchSummary && detail && (
            <span className={`activity-cell-detail${isRead ? " activity-cell-read-target" : ""}`} title={detail}>
              {isRead ? fileLabel(detail) : detail}
            </span>
          )}
          {singleInlineDetail?.lineInfo && <span className="activity-cell-detail-meta">{singleInlineDetail.lineInfo}</span>}

          {attentionLabel && (
            <span className="activity-cell-detail-meta" role="status">{attentionLabel}</span>
          )}
          {Boolean(cell.automaticApprovalReviews?.length) && <GuardianReviewGlyph warning={cell.guardianDeclined} />}

          {isRunning && progressLabel && !isProviderRequest && progressLabel !== name && (
            <span className="activity-cell-progress">{progressLabel}</span>
          )}

          </ProcessShimmer>
          {canToggle && (
            <span className="activity-cell-toggle">
              <ProcessDisclosureChevron expanded={isExpanded} />
            </span>
          )}
        </button>

      </div>

      {hasImageViewGallery && (
        <div
          className="activity-cell-image-view-disclosure"
          data-ready={hasGalleryDisclosure || undefined}
          aria-hidden={!isGalleryExpanded}
          {...(!isGalleryExpanded ? { inert: "" } : {})}
        >
          <div className="activity-cell-image-view-disclosure-content">
            <div className="activity-cell-image-view-steps" ref={imageViewGalleryRef}>
              <ImageViewGallery
                entries={imageViewEntries}
                conversationId={ownerConversationId}
                workspaceRoot={workingDirectory}
              />
            </div>
          </div>
        </div>
      )}

      {records.map((record) => {
        const notice = toolCleanupNotice(record.cleanupReceipt);
        return notice ? <div key={`cleanup-${record.id}`} className="activity-cell-detail-meta" role="status">{notice}</div> : null;
      })}

      {/* Disclosure is task evidence, not runtime provenance. Canonical call
          ids, source, script and raw envelopes remain in Inspector/replay. */}
      {disclosure.mounted && canToggleEvidence && (
        <div ref={disclosure.element} aria-hidden={!isExpanded} style={{ pointerEvents: isExpanded ? "auto" : "none" }} className={[
          "activity-cell-expanded",
          hasInlineEvidence ? "activity-cell-tool-expanded" : "",
          hasArtifactEvidence ? "activity-cell-artifact-gallery" : "",
        ].filter(Boolean).join(" ")}>
          <GuardianToolReviews reviews={cell.automaticApprovalReviews} declined={cell.guardianDeclined} />
          {hasSkillEvidence && <div className="activity-cell-skill-details">
            {cell.skill?.reason && <p>{cell.skill.reason}</p>}
            {cell.skill?.content && <div className="activity-cell-output-text tool-result-text">{cell.skill.content}</div>}
          </div>}
          {hasHookEvidence && <div className="activity-cell-skill-details">
            {cell.hook?.summary && cell.hook.summary !== cell.hook?.content && <p>{cell.hook.summary}</p>}
            {cell.hook?.content && <div className="activity-cell-output-text tool-result-text">{cell.hook.content}</div>}
          </div>}
          {hasInlineEvidence && inlineDisclosureRecords.map(({ record, target, output }, index) => {
            const recordDetail = describeRecordDetail(record, developerMode);
            return (
              <div key={record.id || `${record.name}-${index}`} className="activity-cell-tool-detail-card">
                {target && recordDetail && (
                  <div className="activity-cell-tool-record-target">
                      <DetailTarget target={target} targetKind={recordDetail.targetKind} workspaceRoot={workingDirectory} conversationId={conversationId} />
                    {recordDetail.lineInfo && <span className="activity-cell-detail-meta">{recordDetail.lineInfo}</span>}
                  </div>
                )}
                {output.trim() && <ToolResultText record={record} text={output} className="activity-cell-inline-output" />}
              </div>
            );
          })}

          {webSearchSources.length > 0 && (
            <div
              className="activity-cell-web-sources"
              data-testid="web-search-source-chips"
              style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 6 }}
            >
              {webSearchSources.map((source) => (
                <button
                  key={source.url}
                  type="button"
                  className="assistant-cell-source-chip"
                  title={source.url}
                  onClick={() => openWebTarget(source.url, { conversationId: ownerConversationId })}
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 5,
                    padding: "2px 8px",
                    borderRadius: "var(--radius-full, 999px)",
                    border: "1px solid var(--border-subtle)",
                    background: "var(--surface-soft)",
                    color: "var(--text-secondary)",
                    fontSize: "var(--text-xs)",
                    cursor: "pointer",
                    maxWidth: 240,
                  }}
                >
                  <WebSourceFavicon host={source.host} />
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {source.title !== source.host ? `${source.title} · ${source.host}` : source.host}
                  </span>
                </button>
              ))}
            </div>
          )}

          {hasArtifactEvidence && imageArtifacts.map((artifact) => (
            <ToolArtifactImage
              key={artifact.artifactId}
              artifact={artifact}
              conversationId={ownerConversationId}
            />
          ))}

          {hasGenericEvidence && (
            <>
              {questionRecords.map((record) => <UserQuestionResult key={record.id} record={record} text={getRecordOutputText(record)} />)}
              {showDetailRows && planRecords.map((record, i) => (
                <PlanUpdateDetail
                  key={`plan-update-${record.id || i}`}
                  steps={planUpdateSteps(record)}
                />
              ))}
              {showDetailRows && visibleRecordDetails.map(({ label, target, targetKind, lineInfo, count }, i) => (
                <div key={`${label}-${target}-${i}`} className="activity-cell-detail-row">
                  <span className="activity-cell-detail-name">{label}</span>
                  {/* The header row already shows this cell's target. Repeating it
                      verbatim one line below is the duplication that made browser
                      and command cells read as two stacked boxes. */}
                  {target !== detail && <DetailTarget target={target} targetKind={targetKind} workspaceRoot={workingDirectory} conversationId={conversationId} />}
                  {lineInfo && <span className="activity-cell-detail-meta">{lineInfo}</span>}
                  {count > 1 && <span className="activity-cell-detail-count">{`x${count}`}</span>}
                </div>
              ))}
              {showOutputPreview && nonPlanRecords.map((record) => {
                const output = getRecordOutputPreview(record);
                return output.trim() ? <ToolResultText key={record.id} record={record} text={output} className="activity-cell-output-pre" /> : null;
              })}
            </>
          )}

          {browserDetails.map(({ record, expression, output, error }) => (
            <div key={`browser-details-${record.id}`} className="activity-cell-tool-detail-card activity-cell-browser-detail-card">
              {expression.trim() && <div className="activity-cell-browser-detail-section">
                <div className="activity-cell-browser-detail-label" aria-hidden="true">JavaScript</div>
                <pre className="activity-cell-browser-detail-output tool-result-code" aria-label="JavaScript">{expression}</pre>
              </div>}
              {output.trim() && <div className="activity-cell-browser-detail-section">
                {expression.trim() && <div className="activity-cell-browser-detail-label" aria-hidden="true">{t("操作结果")}</div>}
                <ToolResultText record={record} text={output} className="activity-cell-browser-detail-output" label={t("操作结果")} />
              </div>}
              {error.trim() && <div className="activity-cell-browser-detail-section" data-error="true">
                <div className="activity-cell-browser-detail-label" aria-hidden="true">{t("错误详情")}</div>
                <ToolResultText record={record} text={error} className="activity-cell-browser-detail-output" label={t("错误详情")} error />
              </div>}
            </div>
          ))}

          {/* Failed records use the same evidence frame as every other tool. */}
          {hasErrorEvidence && (
            <div className="activity-cell-error-detail">
              {progressError && <pre className="activity-cell-error-pre" role="alert">{progressError}</pre>}
              {progressDetail && progressDetail !== progressError && <pre className="activity-cell-error-pre">{progressDetail}</pre>}
              {errorDetails.map(({ error, detail, label, record }, i) => (
                <div key={`error-${i}`} className="activity-cell-error-item">
                  {records.length > 1 && label && <div className="activity-cell-error-label">{label}</div>}
                  <ToolResultText record={record} text={error} className="activity-cell-error-pre" error />
                  {detail && <ToolResultText record={record} text={detail} className="activity-cell-error-pre" error />}
                </div>
              ))}
            </div>
          )}
          {(fetchBodyRecords.length > 0 || fullOutputRecords.length > 0 || !isFileChange && settledDuration) && (
            <div className="activity-cell-evidence-footer">
              {fetchBodyRecords.map((record) => (
                <button key={`fetch-body-${record.id}`} type="button" className="activity-cell-evidence-button" onClick={() => openArtifactPreview({
                  artifactId: record.artifactId!, name: t("页面正文"), kind: "text",
                  mediaType: record.artifactMediaType || "text/plain", conversationId: ownerConversationId,
                })}>{t("查看页面正文")}</button>
              ))}
              {fullOutputRecords.map((record) => <FullOutputEvidenceButton key={`full-output-${record.id}`} record={record} conversationId={ownerConversationId} />)}
              {!isFileChange && settledDuration && <span className="activity-cell-detail-duration">{settledDuration}</span>}
            </div>
          )}
        </div>
      )}
    </div>
  );
});

/**
 * A few durable transcripts predate artifact_kind and only retain the MIME
 * type.  Keep those screenshots in the browser activity instead of silently
 * dropping them from the projection.
 */
type ImageViewGalleryEntry = {
  id: string;
  artifactId?: string;
  src: string;
  alt: string;
  title: string;
  mediaType: string;
  source: "artifact" | "local" | "workspace";
  localPath?: string;
  originalUrl?: string;
};

const absoluteImagePath = (path?: string): string | undefined =>
  path && /^(?:\/|[a-z]:[\\/])/i.test(path) ? path : undefined;

function imageViewLoadCapture(event: SyntheticEvent<HTMLDivElement>) {
  const image = event.target;
  if (image instanceof HTMLImageElement && event.currentTarget.contains(image)
    && image.closest(".activity-cell-image-view-button")) {
    image.dataset.loaded = "true";
  }
}

function imageViewErrorCapture(event: SyntheticEvent<HTMLDivElement>) {
  const image = event.target;
  if (image instanceof HTMLImageElement && event.currentTarget.contains(image)) {
    delete image.dataset.loaded;
  }
}

function ImageViewGallery({
  entries,
  conversationId,
  workspaceRoot,
}: {
  entries: ImageViewGalleryEntry[];
  conversationId: string;
  workspaceRoot?: string;
}) {
  const { t } = useI18n();
  const buttonRefs = useRef(new Map<string, HTMLButtonElement | null>());
  const buttonRefCallbacks = useRef(new Map<string, (element: HTMLButtonElement | null) => void>());
  const focusReturnEntryId = useRef<string | null>(null);
  const focusReturnEntryIndex = useRef(-1);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const previewEntryIdsRef = useRef<string[]>([]);
  const parentTrapRef = useContext(FocusTrapParentContext);
  const [activeEntryId, setActiveEntryId] = useState<string | null>(null);
  const [unavailableSources, setUnavailableSources] = useState<Map<string, string>>(() => new Map());

  const markUnavailable = useCallback((entry: ImageViewGalleryEntry) => {
    setUnavailableSources((previous) => {
      if (previous.get(entry.id) === entry.src) return previous;
      return new Map(previous).set(entry.id, entry.src);
    });
  }, []);

  const previewEntries = useMemo(
    () => entries.filter((entry) => Boolean(entry.src) && unavailableSources.get(entry.id) !== entry.src),
    [entries, unavailableSources],
  );
  const activeIndex = previewEntries.findIndex((entry) => entry.id === activeEntryId);
  const activeEntry = previewEntries[activeIndex];

  const resolveReturnFocusTarget = useCallback((): HTMLButtonElement | null => {
    const originalId = focusReturnEntryId.current;
    const originalButton = originalId !== null ? buttonRefs.current.get(originalId) ?? null : null;
    if (originalButton?.isConnected) return originalButton;
    const orderedIds = previewEntryIdsRef.current;
    const currentIndex = originalId !== null ? orderedIds.indexOf(originalId) : -1;
    const startIndex = currentIndex >= 0 ? currentIndex : focusReturnEntryIndex.current;
    if (startIndex >= 0) {
      for (let i = startIndex; i < orderedIds.length; i += 1) {
        const candidate = buttonRefs.current.get(orderedIds[i]) ?? null;
        if (candidate?.isConnected) return candidate;
      }
      for (let i = Math.min(startIndex - 1, orderedIds.length - 1); i >= 0; i -= 1) {
        const candidate = buttonRefs.current.get(orderedIds[i]) ?? null;
        if (candidate?.isConnected) return candidate;
      }
    }
    for (const id of orderedIds) {
      const candidate = buttonRefs.current.get(id) ?? null;
      if (candidate?.isConnected) return candidate;
    }
    for (const candidate of buttonRefs.current.values()) {
      if (candidate?.isConnected) return candidate;
    }
    return null;
  }, []);

  const syncReturnFocusTarget = useCallback(() => {
    if (focusReturnEntryId.current === null) return;
    returnFocusRef.current = resolveReturnFocusTarget();
  }, [resolveReturnFocusTarget]);

  const getButtonRef = useCallback((entryId: string) => {
    let callback = buttonRefCallbacks.current.get(entryId);
    if (!callback) {
      callback = (element: HTMLButtonElement | null) => {
        if (element) buttonRefs.current.set(entryId, element);
        else buttonRefs.current.delete(entryId);
        if (focusReturnEntryId.current !== null) {
          syncReturnFocusTarget();
        }
      };
      buttonRefCallbacks.current.set(entryId, callback);
    }
    return callback;
  }, [syncReturnFocusTarget]);

  useLayoutEffect(() => {
    const previewIds = previewEntries.map((entry) => entry.id);
    previewEntryIdsRef.current = previewIds;
    const activeIds = new Set(previewIds);
    for (const id of buttonRefCallbacks.current.keys()) {
      if (!activeIds.has(id)) {
        buttonRefCallbacks.current.delete(id);
      }
    }
    syncReturnFocusTarget();
  }, [previewEntries, syncReturnFocusTarget]);

  const closePreview = useCallback(() => {
    setActiveEntryId(null);
    queueMicrotask(() => {
      if (hasOtherActiveFocusTrap(parentTrapRef?.current ?? null)) return;
      const target = returnFocusRef.current?.isConnected
        ? returnFocusRef.current
        : resolveReturnFocusTarget();
      if (target?.isConnected) {
        returnFocusRef.current = target;
      }
      if (
        target?.isConnected
        && (!document.activeElement || document.activeElement === document.body || document.activeElement === document.documentElement)
      ) {
        target.focus({ preventScroll: true });
      }
    });
  }, [parentTrapRef, resolveReturnFocusTarget]);

  useEffect(() => {
    if (activeEntryId !== null && activeEntry === undefined) closePreview();
  }, [activeEntry, activeEntryId, closePreview]);

  const activateEntry = (index: number) => {
    const entry = previewEntries[index];
    if (!entry) return;
    setActiveEntryId(entry.id);
  };

  const openEntry = (entry: ImageViewGalleryEntry) => {
    const index = previewEntries.findIndex((candidate) => candidate.id === entry.id);
    if (index >= 0) {
      focusReturnEntryId.current = entry.id;
      focusReturnEntryIndex.current = index;
      returnFocusRef.current = buttonRefs.current.get(entry.id) ?? null;
      activateEntry(index);
    }
  };

  return (
    <div
      className="activity-cell-artifact-gallery activity-cell-image-view-gallery"
      data-image-view-gallery="true"
      data-horizontal-scroll="true"
      onLoadCapture={imageViewLoadCapture}
      onErrorCapture={imageViewErrorCapture}
    >
      {entries.map((entry) => {
        const failed = unavailableSources.get(entry.id) === entry.src;
        return (
          <div
            key={entry.id}
            className="activity-cell-artifact-card activity-cell-image-view-card"
            data-artifact-id={entry.artifactId || undefined}
            data-artifact-conversation-id={conversationId || undefined}
          >
            {entry.src && !failed ? (
              <ImageViewContextMenu getItems={() => getGeneratedImageContextMenuItems({
                image: { src: entry.src, alt: entry.alt, filename: fileLabel(entry.title) || entry.alt,
                  localPath: entry.localPath, originalUrl: entry.originalUrl },
                conversationId, t,
                onOpenInNewTab: () => entry.artifactId ? openArtifactPreview({ artifactId: entry.artifactId,
                  name: entry.alt, kind: "image", mediaType: entry.mediaType, conversationId })
                  : entry.source === "workspace" && entry.localPath ? openWorkspaceFilePreview({ path: entry.localPath,
                    name: entry.alt, kind: "image", mediaType: entry.mediaType, conversationId, workspaceRoot })
                    : openLocalFilePreview({ id: entry.id, name: entry.alt, kind: "image", mediaType: entry.mediaType,
                      conversationId, url: entry.src }),
              })}><button
                ref={getButtonRef(entry.id)}
                type="button"
                className="activity-cell-artifact-button activity-cell-image-view-button"
                aria-label={t("打开{name}", { name: entry.alt })}
                aria-haspopup="dialog"
                onClick={(event) => {
                  event.stopPropagation();
                  openEntry(entry);
                }}
              >
                <img
                  key={entry.src}
                  className="activity-cell-artifact-image"
                  src={entry.src}
                  alt={entry.alt}
                  referrerPolicy="no-referrer"
                  onLoad={() => setUnavailableSources((previous) => {
                    if (!previous.has(entry.id)) return previous;
                    const next = new Map(previous);
                    next.delete(entry.id);
                    return next;
                  })}
                  onError={() => markUnavailable(entry)}
                />
              </button></ImageViewContextMenu>
            ) : (
              <div
                className="activity-cell-image-view-button activity-cell-artifact-placeholder"
                role={failed ? "img" : "status"}
                aria-label={failed ? t("截图加载失败。") : entry.alt}
                aria-busy={failed ? undefined : true}
              >
                <span aria-hidden="true">
                  {t(entry.artifactId && !conversationId
                    ? "截图未关联到会话，暂时无法预览。"
                    : failed
                      ? "截图加载失败。"
                      : "连接已断开，重连后可预览截图。")}
                </span>
              </div>
            )}
          </div>
        );
      })}
      {activeEntry && (
        <ImageViewDialog
          occurrenceKey={activeEntry.id} src={activeEntry.src} alt={activeEntry.alt}
          downloadFileName={activeEntry.title} returnFocusRef={returnFocusRef}
          onClose={closePreview} onImageError={() => markUnavailable(activeEntry)}
          onPreviousImage={activeIndex > 0 ? () => activateEntry(activeIndex - 1) : undefined}
          onNextImage={activeIndex < previewEntries.length - 1 ? () => activateEntry(activeIndex + 1) : undefined} />
      )}
    </div>
  );
}

const isImageArtifactRecord = (record: ActivityToolRecord): boolean => {
  return recordHasImageArtifact(record);
};

export function ToolArtifactImage({
  artifact,
  conversationId,
}: {
  artifact: ArtifactPreview;
  conversationId: string;
}) {
  const { t } = useI18n();
  // The websocket handle is installed by an effect after the first render.
  // Subscribe to the connection projection so an already-mounted historical
  // cell rebuilds its signed artifact URL when that handle becomes available
  // or a reconnect completes.
  const isConnected = useAppStore((s) => s.isConnected);
  const artifactId = artifact.artifactId;
  const ownerConversationId = conversationId.trim();
  const mediaType = artifactMediaTypeForProjection(artifact.mediaType, canonicalArtifactKind(artifact.kind, artifact.mediaType)) || "image/png";
  const sessionId = getWebSocket()?.sessionId?.trim() || "";
  const [reloadNonce, setReloadNonce] = useState(0);
  const [loadState, setLoadState] = useState<"loading" | "loaded" | "error">("loading");

  useEffect(() => {
    setReloadNonce(0);
    setLoadState("loading");
  }, [artifactId, ownerConversationId, mediaType, sessionId, isConnected]);

  const imageUrl = useMemo(() => withPreviewCacheBust(
    artifactResourceUrl({
      artifactId,
      conversationId: ownerConversationId,
      sessionId,
      source: "artifact",
      isConnected,
    }),
    reloadNonce,
  ), [artifactId, ownerConversationId, isConnected, reloadNonce, sessionId]);
  const label = readableToolLabel(artifact.summary);
  const scopeMessage = t(!ownerConversationId
    ? "截图未关联到会话，暂时无法预览。"
    : !isConnected || !sessionId
      ? "连接已断开，重连后可预览截图。"
      : !imageUrl
        ? "截图预览地址不可用。"
        : "截图加载失败。");
  const canOpen = Boolean(imageUrl);

  const open = () => {
    if (!canOpen || !ownerConversationId) return;
    openArtifactPreview({
      artifactId,
      name: label,
      summary: artifact.summary,
      kind: canonicalArtifactKind(artifact.kind, artifact.mediaType),
      mediaType,
      conversationId: ownerConversationId,
    });
  };

  const retry = (event: MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    setLoadState("loading");
    setReloadNonce((value) => value + 1);
  };

  return (
    <div
      className="activity-cell-artifact-card"
      data-artifact-id={artifactId}
      data-artifact-conversation-id={ownerConversationId || undefined}
      data-load-state={loadState}
    >
      <button
        type="button"
        className="activity-cell-artifact-button"
        aria-label={t("打开{name}", { name: label })}
        aria-disabled={!canOpen}
        disabled={!canOpen}
        onClick={open}
      >
        {imageUrl && loadState !== "error" ? (
          <img
            key={`${imageUrl}:${reloadNonce}`}
            className="activity-cell-artifact-image"
            src={imageUrl}
            alt={label}
            loading="lazy"
            onLoad={() => setLoadState("loaded")}
            onError={() => setLoadState("error")}
          />
        ) : (
          <span className="activity-cell-artifact-placeholder">
            {scopeMessage}
          </span>
        )}
        <span className="activity-cell-artifact-caption">
          <span>{label}</span>
          {artifact.bytes != null && <span>{formatArtifactBytes(artifact.bytes)}</span>}
        </span>
      </button>
      {loadState === "error" && imageUrl && (
        <div className="activity-cell-artifact-error" role="status" aria-live="polite">
          <span>{scopeMessage}</span>
          <button type="button" className="activity-cell-artifact-retry" onClick={retry}>
            {t("重试")}
          </button>
        </div>
      )}
    </div>
  );
}

function formatArtifactBytes(value: number): string {
  if (value < 1024) return `${value} B`;
  return `${(value / 1024).toFixed(1)} KB`;
}

function activityGlyphKind(
  activityKind: ActivityCellState["activityKind"],
  record?: ActivityToolRecord,
): string {
  if (record && isBrowserRecord(record)) return "browser";
  if (activityKind === "webSearch" && record && isWebFetchRecord(record)) {
    return "web";
  }
  return activityKind || record?.resultKind || "genericTool";
}

type ChangeDetail = {
  record: ActivityToolRecord;
  path: string;
  patch?: string;
  stats?: ReturnType<typeof getToolDiffStats>;
  changeType: ReturnType<typeof diffFileChangeType>;
};

function ActivityFileChange({ cell, change, workspaceRoot, conversationId, errors, fullOutputRecord }: {
  cell: ActivityCellState;
  change: ChangeDetail;
  workspaceRoot: string;
  conversationId?: string;
  errors: Array<{ error: string; detail: string }>;
  fullOutputRecord?: ActivityToolRecord;
}) {
  const { t, locale } = useI18n();
  const { record, path, patch, stats } = change;
  const readingKey = `file:${record.id}:${path}`;
  const [expansionPreference, setExpanded, userToggled] = useTranscriptReadingPreference(readingKey, false);
  const expanded = useTranscriptSearch() || expansionPreference;
  const protectDetailReading = useContext(ProcessDetailReadingContext);
  const disclosure = useProcessDisclosure(expanded);
  const status = recordPresentationStatus(record);
  const running = isToolCallExecuting(record);
  const reviews = cell.automaticApprovalReviews?.filter(review => review.target_item_id === record.id);
  const reviewing = reviews?.some(review => review.status === "in_progress") === true;
  const needsApproval = !reviewing && isToolCallAwaitingApproval(record);
  const duration = formatCellDuration(record.durationMs ?? (record.finishedAt != null ? record.finishedAt - record.startedAt : undefined));
  const canToggle = patch !== undefined || errors.length > 0 || Boolean(reviews?.length || duration || fullOutputRecord);
  const detailedSummary = expanded && status === "success" && patch !== undefined;
  const labels = fileChangeLabels(change.changeType, locale);
  const label = running ? labels.running : status === "success" ? detailedSummary ? labels.detail : labels.completed : labels.operation;
  const interrupted = status === "cancelled" || (cell.status === "interrupted" && status !== "success");
  const cleanupNotice = toolCleanupNotice(record.cleanupReceipt);
  const openFile = (gesture?: { button?: number; ctrlKey?: boolean; metaKey?: boolean }) => {
    const openLine = patch ? fileChangeOpenLine(patch) : null;
    const createdHtml = change.changeType === "created" && /\.html?$/i.test(path);
    openWorkspaceFileLink({ path, name: fileLabel(path), workspaceRoot, conversationId, isPreview: true,
      ...(createdHtml || openLine === null ? {} : { line: openLine }) }, gesture, undefined,
    { browserEnabled: createdHtml, openInSidePanel: createdHtml });
  };
  return <div className="activity-cell-file-change-row" data-record-id={record.id} data-file-path={path}
    data-status={needsApproval && !running ? "pending_approval" : status}>
    <div className="activity-cell-line">
      <button type="button" className="activity-cell-main-button" data-clickable={canToggle}
        data-processing={running || undefined} disabled={!canToggle}
        aria-expanded={canToggle ? expanded : undefined}
        aria-label={canToggle ? path ? t("{action} {path} 的修改", { action: t(expanded ? "收起" : "展开"), path })
          : t(expanded ? "收起活动详情" : "展开活动详情") : undefined}
        onClick={() => {
          userToggled.current = true;
          if (!expanded) protectDetailReading?.();
          setExpanded(value => !value);
        }}>
        <ToolGlyph kind="fileChange" size={16} className="activity-cell-tool-icon" />
        <ProcessShimmer active={running} className="activity-cell-file-change-summary">
          <span className="activity-cell-name">{label}</span>
          {!detailedSummary && path && <span role="link" tabIndex={0} data-agent-activity-file-link="true"
            className="activity-cell-file-change-target" title={path}
            onClick={event => { event.stopPropagation(); openFile({ button: event.button, ctrlKey: event.ctrlKey, metaKey: event.metaKey }); }}
            onAuxClick={event => {
              if (event.button !== 1) return;
              event.preventDefault(); event.stopPropagation();
              openFile({ button: event.button, ctrlKey: event.ctrlKey, metaKey: event.metaKey });
            }}
            onKeyDown={event => {
              if (event.key !== "Enter") return;
              event.preventDefault(); event.stopPropagation(); openFile();
            }}>{fileLabel(path)}</span>}
          {!detailedSummary && stats && (stats.plus > 0 || stats.minus > 0) && <FileChangeStats stats={stats} variant="agent-activity" />}
        </ProcessShimmer>
        {(needsApproval || interrupted) && <span className="activity-cell-detail-meta" role="status">{t(needsApproval ? "等待批准" : "已中断")}</span>}
        {Boolean(reviews?.length) && <GuardianReviewGlyph warning={cell.guardianDeclined} />}
        {canToggle && <span className="activity-cell-toggle"><ProcessDisclosureChevron expanded={expanded} /></span>}
      </button>
    </div>
    {cleanupNotice && <div className="activity-cell-detail-meta" role="status">{cleanupNotice}</div>}
    {disclosure.mounted && canToggle && <div ref={disclosure.element} className="activity-cell-file-change-expanded"
      aria-hidden={!expanded} style={{ overflow: "hidden", pointerEvents: expanded ? "auto" : "none" }}>
      <GuardianToolReviews reviews={reviews} declined={cell.guardianDeclined} />
      {patch && stats && <FileChangeEvidenceCard path={path} patch={patch} stats={stats}
        workspaceRoot={workspaceRoot} conversationId={conversationId} readingKey={readingKey} changeType={change.changeType} />}
      {patch === "" && <div className="activity-cell-file-change-notice">{labels.empty}</div>}
      <FileChangeRecordEvidence record={record} errors={errors} fullOutputRecord={fullOutputRecord} conversationId={conversationId} />
    </div>}
  </div>;
}

function buildChangeDetails(records: ActivityToolRecord[]): ChangeDetail[] {
  const details: ChangeDetail[] = [];

  for (const record of records) {
    const structured = record.diff?.files ?? [];
    if (structured.length > 0) {
      for (const file of structured) {
        const stats = getToolDiffStats({
          plus: file.plus,
          minus: file.minus,
          patch: file.patch,
        });
        details.push({
          record,
          path: file.path,
          patch: file.patch,
          stats,
          changeType: diffFileChangeType({ path: file.path, patch: file.patch, additions: stats.plus, deletions: stats.minus,
            changeType: file.status === "added" ? "created" : file.status === "deleted" ? "deleted" : file.status === "renamed" ? "renamed" : undefined }),
        });
      }
      continue;
    }
    const patch = record.diff?.patch;
    const stats = record.diff ? getToolDiffStats(record.diff) : undefined;
    const path = recordInputTarget(record) || (patch ? extractFilePathFromDiff(parseUnifiedDiffLines(patch)) : "");
    details.push({ record, path, patch, stats,
      changeType: diffFileChangeType({ path, patch, additions: stats?.plus ?? 0, deletions: stats?.minus ?? 0 }) });
  }
  return details;
}

// ── DetailTarget sub-component ─────────────────────────────

function DetailTarget({
  target,
  targetKind,
  workspaceRoot,
  conversationId,
}: {
  target: string;
  targetKind: ActivityDetail["targetKind"];
  workspaceRoot: string;
  conversationId?: string;
}) {
  const { t } = useI18n();
  const text = target;
  if (!text.trim()) return null;

  if (targetKind === "url" && isHttpUrl(text)) {
    return (
      <a
        className="activity-cell-detail-path activity-cell-detail-link activity-cell-detail-link-url"
        href={text}
        rel="noreferrer"
        title={text}
        onClick={(event) => {
          event.stopPropagation();
          if (openWebTarget(text)) event.preventDefault();
        }}
      >
        {text}
      </a>
    );
  }

  if (targetKind === "file") {
    if (!workspaceRoot) return <span className="activity-cell-detail-path" title={text}>{text}</span>;
    return (
      <button
        type="button"
        className="activity-cell-detail-path activity-cell-detail-link activity-cell-detail-link-file"
        title={text}
        aria-label={t("打开 {path}", { path: text })}
        onClick={(event) => {
          event.stopPropagation();
          const store = useAppStore.getState();
          if (workspaceRootsEqual(workspaceRoot, store.workingDirectory)) {
            store.openEditorFile(text, fileLabel(text));
          } else {
            openWorkspaceFilePreview({ path: text, name: fileLabel(text), workspaceRoot, conversationId });
          }
        }}
      >
        {text}
      </button>
    );
  }

  return (
    <span className="activity-cell-detail-path" title={text}>
      {text}
    </span>
  );
}

function PlanUpdateDetail({
  steps,
}: {
  steps: PlanUpdateStep[];
}) {
  const { t } = useI18n();
  const completed = steps.filter((step) => step.status === "completed").length;
  return (
    <div className="activity-cell-plan-detail" aria-label={t("更新后的计划")}>
      <div className="activity-cell-plan-summary">
        <span>{t("更新后的计划")}</span>
        <span>{t("{completed}/{total} 已完成", { completed, total: steps.length })}</span>
      </div>
      {steps.map((step, index) => {
        const Icon = step.status === "completed" ? Check : Circle;
        return (
          <div
            key={`${index}-${step.step}`}
            className="activity-cell-plan-step"
            data-status={step.status}
          >
            <Icon size={14} aria-hidden="true" />
            <span>{step.step}</span>
          </div>
        );
      })}
    </div>
  );
}
