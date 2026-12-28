import { useContext } from "react";
import { ProcessDisclosureChevron } from "../../components/ProcessDisclosureChevron";
import type { ActivityCellState } from "./cell-types";
import { GuardianReviewGlyph, GuardianToolReviews } from "./GuardianReviewCell";
import { fileLabel, type ActivityToolRecord } from "./activity-cell-helpers";
import { useI18n } from "../../i18n";
import { ProcessDetailReadingContext, useTranscriptReadingPreference } from "../transcript-reading-state";
import { useTranscriptSearch } from "../TranscriptSearchContext";
import { useProcessDisclosure } from "../../agent-loop/components/useProcessDisclosure";
import { getToolDiffStats, isToolCallExecuting, toolCleanupNotice } from "../../lib/tool-call-reducer";
import { workspaceFilePathsEqual } from "../../lib/workspace-path";
import { FileChangeEvidenceCard, FileChangeRecordEvidence, FileChangeStats, fileChangeLabels } from "./FileChangeEvidenceCard";
import { diffFileChangeType } from "./diff-cell-labels";
import "./guardian-review.css";

/** Pending review: the real file plus the review accessory; unexecuted diffs never count. */
type GuardianPatchEvidenceProps = {
  cell: ActivityCellState;
  workspaceRoot: string;
  conversationId?: string;
  errors: Array<{ record: ActivityToolRecord; error: string; detail: string }>;
  fullOutputRecords: ActivityToolRecord[];
};

export function GuardianPatchCell({ cell, workspaceRoot, conversationId, errors, fullOutputRecords }: GuardianPatchEvidenceProps) {
  return <div className="activity-cell guardian-patch-cell" data-activity-kind="fileChange" data-status={cell.status} data-guardian-status={cell.automaticApprovalReviews?.at(-1)?.status}>
    {cell.guardianPatchFiles!.map(path => <GuardianPatchFile key={path} cell={cell} path={path} workspaceRoot={workspaceRoot} conversationId={conversationId}
      errors={errors} fullOutputRecords={fullOutputRecords} />)}
  </div>;
}

function GuardianPatchFile({ cell, path, workspaceRoot, conversationId, errors, fullOutputRecords }: GuardianPatchEvidenceProps & { path: string }) {
  const { t, locale } = useI18n();
  const protectDetailReading = useContext(ProcessDetailReadingContext);
  const [preference, setExpanded, userToggled] = useTranscriptReadingPreference(`guardian-patch:${cell.id}:${path}`, false);
  const expanded = useTranscriptSearch() || preference;
  const disclosure = useProcessDisclosure(expanded);
  const reviewing = cell.automaticApprovalReviews?.some(review => review.status === "in_progress");
  const record = cell.toolCallRecords?.[0];
  const executing = record && isToolCallExecuting(record);
  const diff = record?.diff;
  const file = diff?.files?.find(file => workspaceFilePathsEqual(file.path, path, workspaceRoot));
  const evidence = file ?? (cell.guardianPatchFiles?.length === 1 && diff && !diff.files?.length ? diff : undefined);
  const stats = evidence ? getToolDiffStats(evidence) : undefined;
  const patch = evidence?.patch;
  const cleanupNotice = toolCleanupNotice(record?.cleanupReceipt);
  const detailedSummary = expanded && record?.status === "success" && patch !== undefined;
  const labels = fileChangeLabels(diffFileChangeType({ path, patch, additions: stats?.plus ?? 0, deletions: stats?.minus ?? 0,
    changeType: file?.status === "added" ? "created" : file?.status === "deleted" ? "deleted" : undefined }), locale);
  return <div className="guardian-patch-file" data-guardian-patch-file={path}>
    <button type="button" className="activity-cell-main-button guardian-patch-header" aria-expanded={expanded}
      aria-label={t("{action} {path} 的修改", { action: t(expanded ? "收起" : "展开"), path })}
      onClick={() => { userToggled.current = true; if (!expanded) protectDetailReading?.(); setExpanded(value => !value); }}>
      {cell.guardianDeclined ? <><GuardianReviewGlyph warning /><span>{t("自动审核拒绝了文件更改：{file}", { file: fileLabel(path) })}</span></>
        : <><span className="guardian-patch-file-name" title={path}>
            {!reviewing && executing && <span className="agent-loop-timeline-group-live-title">{labels.running} </span>}
            {!reviewing && !executing && cell.status === "done" && <>{detailedSummary ? labels.detail : labels.completed}{!detailedSummary && " "}</>}{!detailedSummary && fileLabel(path)}
          </span>{Boolean(cell.automaticApprovalReviews?.length) && <GuardianReviewGlyph />}</>}
      {!detailedSummary && stats && <FileChangeStats stats={stats} variant="agent-activity" />}
      <ProcessDisclosureChevron expanded={expanded} />
    </button>
    {cleanupNotice && <div className="activity-cell-detail-meta" role="status">{cleanupNotice}</div>}
    {disclosure.mounted && <div ref={disclosure.element} className="activity-cell-file-change-expanded" aria-hidden={!expanded} style={{ overflow: "hidden", pointerEvents: expanded ? "auto" : "none" }}>
      <GuardianToolReviews reviews={cell.automaticApprovalReviews} declined={cell.guardianDeclined} />
      {patch && stats && <FileChangeEvidenceCard path={path} patch={patch} stats={stats} workspaceRoot={workspaceRoot}
        conversationId={conversationId} readingKey={`guardian-patch:${cell.id}:${path}`} />}
      {patch === "" && <div className="activity-cell-file-change-notice">{labels.empty}</div>}
      {record && <FileChangeRecordEvidence record={record} errors={errors.filter(error => error.record.id === record.id)}
        fullOutputRecord={fullOutputRecords.find(output => output.id === record.id)} conversationId={conversationId} />}
    </div>}
  </div>;
}
