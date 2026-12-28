import { useContext, useEffect, useInsertionEffect, useMemo, useRef, useState } from "react";
import { ReplyActionIcon } from "../../components/ReplyActionIcon";
import { Tip } from "../../components/Tooltip";
import { useI18n } from "../../i18n";
import { copyText } from "../../lib/clipboard";
import type { DiffBadge } from "../../lib/tool-call-reducer";
import { parseDiffGitHeader, parseUnifiedDiffLines, unifiedDiffFilePaths } from "../../lib/unified-diff";
import { workspaceRootsEqual } from "../../lib/workspace-path";
import { useAppStore } from "../../stores";
import { InlineDiff } from "../diff/InlineDiff";
import { openArtifactPreview, openWorkspaceFileLink, openWorkspaceFilePreview } from "../open-attachment-preview";
import { ProcessDetailReadingContext } from "../transcript-reading-state";
import { ToolResultText } from "../tool-calls/renderers/ToolTextRenderer";
import { canonicalArtifactKind } from "../../lib/artifact-projection";
import { fileLabel, type ActivityToolRecord } from "./activity-cell-helpers";
import { formatCellDuration } from "./cell-status";
import type { DiffFileChange } from "./cell-types";
import { diffFileChangeType } from "./diff-cell-labels";

export function fileChangeLabels(changeType: DiffFileChange["changeType"], locale: string) {
  return locale === "en-US"
    ? changeType === "created" ? { running: "Creating", completed: "Created", detail: "Created file", operation: "Create file", empty: "No changes" }
      : changeType === "deleted" ? { running: "Deleting", completed: "Deleted", detail: "Deleted file", operation: "Delete file", empty: "Contents deleted" }
      : { running: "Editing", completed: "Edited", detail: "Edited file", operation: "Edit file", empty: "No changes" }
    : changeType === "created" ? { running: "正在创建", completed: "已创建", detail: "文件已创建", operation: "创建文件", empty: "无更改" }
      : changeType === "deleted" ? { running: "正在删除", completed: "已删除", detail: "文件已删除", operation: "删除文件", empty: "内容已删除" }
      : { running: "正在编辑", completed: "已编辑", detail: "已编辑的文件", operation: "编辑文件", empty: "无更改" };
}

export function FileChangeStats({ stats, variant = "color" }: { stats: DiffBadge; variant?: "color" | "agent-activity" }) {
  const { locale } = useI18n();
  return <span className="activity-cell-file-change-stats" data-variant={variant}>
    <span className="activity-cell-added">+{stats.plus.toLocaleString(locale)}</span>
    <span className="activity-cell-removed">-{stats.minus.toLocaleString(locale)}</span>
  </span>;
}

export function FullOutputEvidenceButton({ record, conversationId }: { record: ActivityToolRecord; conversationId?: string }) {
  const { t } = useI18n();
  const protectDetailReading = useContext(ProcessDetailReadingContext);
  return <button type="button" className="activity-cell-evidence-button" onClick={() => {
    protectDetailReading?.();
    openArtifactPreview({ artifactId: record.artifactId!, name: t("完整输出"),
      kind: canonicalArtifactKind(record.artifactKind, record.artifactMediaType, record),
      mediaType: record.artifactMediaType || "text/plain", conversationId });
  }}>{t("查看完整输出")}</button>;
}

export function FileChangeRecordEvidence({ record, errors, fullOutputRecord, conversationId }: {
  record: ActivityToolRecord;
  errors: Array<{ error: string; detail: string }>;
  fullOutputRecord?: ActivityToolRecord;
  conversationId?: string;
}) {
  const duration = formatCellDuration(record.durationMs ?? (record.finishedAt != null ? record.finishedAt - record.startedAt : undefined));
  return <>
    {errors.length > 0 && <div className="activity-cell-error-detail">
      {errors.map(({ error, detail }, index) => <div key={index} className="activity-cell-error-item">
        <ToolResultText record={record} text={error} className="activity-cell-error-pre" error />
        {detail && <ToolResultText record={record} text={detail} className="activity-cell-error-pre" error />}
      </div>)}
    </div>}
    {(duration || fullOutputRecord) && <div className="activity-cell-evidence-footer">
      {fullOutputRecord && <FullOutputEvidenceButton record={fullOutputRecord} conversationId={conversationId} />}
      {duration && <span className="activity-cell-detail-duration">{duration}</span>}
    </div>}
  </>;
}

/** Open the first new-side hunk, including context, or a deletion's old-side start. */
export function fileChangeOpenLine(patch: string): number | null {
  const lines = parseUnifiedDiffLines(patch);
  const firstFile: typeof lines = [];
  let fileStarted = false;
  let newFileHeaderSeen = false;
  for (const line of lines) {
    if (line.kind === "meta" && /^(?:diff --git |Index: )/.test(line.text)) {
      if (fileStarted) break;
      fileStarted = true;
    } else if (line.kind === "meta" && line.text.startsWith("--- ")) {
      if (newFileHeaderSeen) break;
      fileStarted = true;
    } else if (line.kind === "meta" && line.text.startsWith("+++ ")) {
      newFileHeaderSeen = true;
    } else if (line.kind === "hunk") {
      fileStarted = true;
    }
    firstFile.push(line);
  }
  const paths = unifiedDiffFilePaths(firstFile);
  const hasMetadata = Boolean(paths.oldPath && paths.newPath)
    || firstFile.some(line => parseDiffGitHeader(line.text) !== null);
  const hasChanges = firstFile.some(line => line.kind === "add" || line.kind === "del");
  let hasHunk = false;
  let firstAdditionLine: number | undefined;
  let firstDeletionLine: number | undefined;
  let deletionStart: number | undefined;
  for (const line of firstFile) {
    if (line.kind === "hunk") {
      deletionStart = undefined;
      const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line.text);
      if (!hunk) continue;
      hasHunk = true;
      if (Number(hunk[4] ?? 1) > 0) firstAdditionLine ??= Number(hunk[3]);
      deletionStart = Number(hunk[1]);
    } else if (line.kind === "del" && deletionStart !== undefined) {
      firstDeletionLine ??= deletionStart;
    }
  }
  const parsedFile = hasMetadata || hasHunk;
  if (!parsedFile || !hasChanges) {
    // Otherwise unparsed +/- fragments have an explicit line-one location.
    const rawChanges = lines.some(line => !line.text.startsWith("+++") && !line.text.startsWith("---")
      && (line.text.startsWith("+") || line.text.startsWith("-")));
    if (rawChanges) return 1;
  }
  if (!parsedFile) return null;
  return firstAdditionLine ?? firstDeletionLine ?? 1;
}

/** The process row owns disclosure; this card owns the file and its patch. */
export function FileChangeEvidenceCard({ path, patch, stats, workspaceRoot, conversationId, readingKey, changeType }: {
  path: string;
  patch: string;
  stats: DiffBadge;
  workspaceRoot: string;
  conversationId?: string;
  readingKey: string;
  changeType?: DiffFileChange["changeType"];
}) {
  const { t } = useI18n();
  const protectDetailReading = useContext(ProcessDetailReadingContext);
  const [copiedPatch, setCopiedPatch] = useState<string | null>(null);
  const [copyPending, setCopyPending] = useState(false);
  const copyInFlight = useRef(false);
  const mounted = useRef(false);
  const copied = copiedPatch === patch;
  const openLine = useMemo(() => fileChangeOpenLine(patch), [patch]);
  const createdHtml = diffFileChangeType({ path, patch, changeType, additions: stats.plus, deletions: stats.minus }) === "created"
    && /\.html?$/i.test(path);
  useInsertionEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => {
    if (copiedPatch === null) return;
    const timeout = window.setTimeout(() => setCopiedPatch(null), 2000);
    return () => window.clearTimeout(timeout);
  }, [copiedPatch]);
  const filename = <span className="activity-cell-change-card-path" title={path}>{fileLabel(path)}</span>;
  const canOpenTarget = Boolean(path.trim());
  const openLocation = !createdHtml && openLine !== null ? { line: openLine } : undefined;
  return <div className="activity-cell-change-card" data-file-path={path}>
    <div className="activity-cell-change-card-header">
      <div className="activity-cell-change-card-title">
        {canOpenTarget ? <button type="button" className="activity-cell-change-file-link"
          aria-label={t("打开 {path}", { path })} onClick={(event) => {
            event.stopPropagation();
            protectDetailReading?.();
            const target = { path, name: fileLabel(path), workspaceRoot, conversationId,
              ...(openLocation ?? {}) };
            openWorkspaceFileLink(target, undefined, () => {
              const store = useAppStore.getState();
              if (workspaceRootsEqual(workspaceRoot, store.workingDirectory)) {
                store.openEditorFile(path, fileLabel(path), openLocation);
              } else openWorkspaceFilePreview(target);
            }, { browserEnabled: createdHtml, openInSidePanel: createdHtml });
          }}>{filename}</button> : filename}
        <FileChangeStats stats={stats} />
      </div>
      <Tip content={t(copied ? "已复制" : "复制")} maxWidth={320}>
      <button type="button" className="activity-cell-copy-patch" aria-label={t(copied ? "已复制" : "复制")}
        data-copied={copied || undefined} aria-busy={copyPending || undefined} aria-disabled={copyPending || undefined}
        onClick={copied ? undefined : async () => {
          if (copyInFlight.current) return;
          copyInFlight.current = true;
          setCopyPending(true);
          protectDetailReading?.();
          const succeeded = await copyText(patch, t("修改"));
          if (!mounted.current) return;
          copyInFlight.current = false;
          setCopyPending(false);
          if (succeeded) setCopiedPatch(patch);
        }}>
        <ReplyActionIcon name={copied ? "copied" : "copy"} size={12} />
      </button>
      </Tip>
    </div>
    <div className="activity-cell-change-card-body">
      <InlineDiff patch={patch} filePath={path} hunkSeparators="simple" readingKey={`${readingKey}:diff`} />
    </div>
  </div>;
}
