import {
  ChevronDown,
  ChevronRight,
  Copy,
  FileText,
  Globe,
  Image as ImageIcon,
  LoaderCircle,
  RotateCw,
} from "../../lib/icons";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { useSharedSecondTick } from "../../lib/shared-tick";
import type { ToolCallRecord } from "../../lib/tool-call-reducer";
import { isToolCallExecuting, toolCleanupNotice } from "../../lib/tool-call-reducer";
import {
  extractToolFilePath,
  ToolGlyph,
} from "../toolUtils";
import { useAppStore } from "../../stores";
import { useI18n } from "../../i18n";
import type { ViewMode } from "../../stores/types";
import { pushToast } from "../../overlays/ToastContainer";
import { openWebInBrowser } from "../openWebInBrowser";
import {
  openArtifactPreview,
  openLocalFilePreview,
  openWorkspaceFileLink,
} from "../openAttachmentPreview";
import { CommandToolRenderer } from "./renderers/CommandRenderer";
import { WebSearchResultsView } from "./renderers/WebSearchRenderer";
import { isUserQuestionRecord, ToolResultText, UserQuestionResult } from "./renderers/ToolTextRenderer";
import { CodexAppToolCard, isCodexAppToolRecord } from "./renderers/CodexAppToolCard";
import { getRecordOutputText, isAgentWaitRecord, isHiddenAgentWaitRecord, isBrowserRecord, isHttpUrl, isWebFetchRecord, readableRecordLabel, recordInputTarget, recordPresentationStatus } from "../cells/activityCellHelpers";
import { formatCellDuration } from "../cells/cellStatus";
import { InlineDiff } from "../diff/InlineDiff";
import { workspaceRelativeDiffPath } from "../diffPaths";
import { getWebSocket } from "../../hooks/useWebSocket";
import {
  artifactResourceUrl,
  inlineImageResourceUrl,
  withPreviewCacheBust,
} from "../../lib/artifact-resource";
import {
  artifactMediaTypeForProjection,
  artifactFallbackLabel,
  canonicalArtifactKind,
  recordHasImageArtifact,
} from "../../lib/artifact-projection";

const LOCAL_URL_RE = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0):\d+(?:[/?#][^\s'"<>]*)?/i;

function isWebSearchRecord(record: ToolCallRecord): boolean {
  return record.resultKind === "search" || record.name === "web_search" || record.name === "websearch";
}

function isImageViewRecord(record: ToolCallRecord): boolean {
  return record.name === "view_image"
    || record.activityKind === "imageView"
    || record.resultKind === "imageView";
}

function imageViewPaths(record: ToolCallRecord): string[] {
  const args = record.args || {};
  const raw = Array.isArray(args.paths)
    ? args.paths
    : Array.isArray(args.image_paths)
      ? args.image_paths
      : Array.isArray(args.images)
        ? args.images
        : [args.path ?? args.file_path ?? args.image_path ?? args.file];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const entry of raw) {
    const value = String(entry || "").trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    result.push(value);
  }
  for (const file of record.outputFiles ?? []) {
    if (!file.isImage) continue;
    const value = String(file.path || "").trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    result.push(value);
  }
  return result;
}

const fileBaseName = (filePath: string): string =>
  filePath.replace(/\\/g, "/").split("/").filter(Boolean).pop() || filePath;

function normalizeLocalUrl(url: string): string {
  return url.replace(/^https?:\/\/0\.0\.0\.0/i, (prefix) => prefix.replace("0.0.0.0", "localhost"));
}

const Spinner = () => (
  <LoaderCircle size={12} className="animate-spin shrink-0" aria-hidden="true" />
);

function shouldAutoOpen(viewMode: ViewMode): boolean {
  return viewMode === "verbose";
}

const SmallAction = ({
  children,
  label,
  onClick,
}: {
  children: React.ReactNode;
  label: string;
  onClick: () => void;
}) => (
  <button
    type="button"
    title={label}
    aria-label={label}
    onClick={(event) => {
      event.stopPropagation();
      onClick();
    }}
    className="h-[22px] inline-flex items-center gap-[5px] px-[7px] border border-[var(--border-subtle)] rounded bg-[var(--surface-base)] text-[var(--text-secondary)] cursor-pointer text-xs shrink-0"
  >
    {children}
  </button>
);

export const ToolCallCard = memo(({
  record,
  viewMode = "normal",
  compact = false,
  workspaceDirectory = "",
  conversationId,
}: {
  record: ToolCallRecord;
  viewMode?: ViewMode;
  compact?: boolean;
  workspaceDirectory?: string;
  /** Explicit transcript owner; side/history views must not borrow the active chat. */
  conversationId?: string;
}) => {
  const { t, locale } = useI18n();
  const hasFailure = ["failed", "blocked", "timeout"].includes(recordPresentationStatus(record));
  const cleanupNotice = toolCleanupNotice(record.cleanupReceipt);
  const [open, setOpen] = useState(() => shouldAutoOpen(viewMode) || hasFailure);
  const [outputExpanded, setOutputExpanded] = useState(false);
  const userToggled = useRef(false);
  const isActive = isToolCallExecuting(record);
  // Shared 1s tick — one interval for all running tool cards, not N.
  const now = useSharedSecondTick(isActive && !isAgentWaitRecord(record));
  useEffect(() => {
    if (viewMode === "verbose") {
      // Verbose auto-expands, but a user collapse must stick instead of being
      // forced open again on every record update.
      if (!userToggled.current) setOpen(true);
      return;
    }
    if (!userToggled.current) {
      setOpen(shouldAutoOpen(viewMode) || hasFailure);
    }
  }, [hasFailure, record.status, viewMode]);
  const duration = formatCellDuration(
    record.finishedAt !== undefined && record.startedAt !== undefined
      ? record.finishedAt - record.startedAt
      : isActive
        ? now - (record.startedAt ?? now)
        : undefined);
  const filePath = extractToolFilePath(record.args);
  const inputTarget = recordInputTarget(record);
  const rawDisplayInput = filePath && inputTarget === filePath
    ? workspaceRelativeDiffPath(filePath, workspaceDirectory) || inputTarget
    : inputTarget;
  const resultText = getRecordOutputText(record);
  const previewUrl = normalizeLocalUrl(resultText.match(LOCAL_URL_RE)?.[0] ?? "");
  const imageView = isImageViewRecord(record);
  const viewedPaths = imageView ? imageViewPaths(record) : [];
  const viewedImageCount = imageView ? Math.max(viewedPaths.length, record.artifactId ? 1 : 0, 1) : 0;

  const diffFiles = record.diff?.files;
  const singleDiffFile = diffFiles && diffFiles.length === 1 ? diffFiles[0] : undefined;
  const singleFileStatus = String(singleDiffFile?.status || "").toLowerCase();
  const isSingleFileChange = !imageView
    && (record.activityKind === "fileChange" || record.resultKind === "edit" || Boolean(record.diff))
    && (!diffFiles || diffFiles.length <= 1);
  const singleFilePath = singleDiffFile?.path || filePath || "";
  const singleFileRelative = singleFilePath
    ? workspaceRelativeDiffPath(singleFilePath, workspaceDirectory) || singleFilePath
    : "";
  const singleFileVerb = singleFileStatus === "added" || singleFileStatus === "created"
    ? t(isActive ? "正在创建" : "已创建")
    : singleFileStatus === "deleted" || singleFileStatus === "removed"
      ? t(isActive ? "正在删除" : "已删除")
      : undefined;
  const singleFileLink = isSingleFileChange && singleFilePath
    ? {
        path: singleFilePath,
        basename: fileBaseName(singleFilePath),
        label: singleDiffFile ? fileBaseName(singleFilePath) : (rawDisplayInput || singleFileRelative || fileBaseName(singleFilePath)),
        title: singleFileRelative || singleFilePath,
        isCreated: singleFileStatus === "added" || singleFileStatus === "created",
        stats: singleDiffFile
          ? { plus: singleDiffFile.plus, minus: singleDiffFile.minus }
          : record.diff && (record.diff.plus > 0 || record.diff.minus > 0)
            ? { plus: record.diff.plus, minus: record.diff.minus }
            : null,
      }
    : null;

  const displayInput = imageView || singleFileLink ? "" : rawDisplayInput;
  const toolLabel = imageView
    ? isActive
      ? viewedImageCount > 1
        ? t("正在查看 {count} 张图像", { count: viewedImageCount })
        : t("正在查看图像")
      : viewedImageCount === 1
        ? t("toolCard.viewedOneImage")
        : t("已查看 {count} 张图像", { count: viewedImageCount })
    : singleFileVerb || readableRecordLabel(record, t);
  const imageArtifact = recordHasImageArtifact(record)
    ? {
        kind: canonicalArtifactKind(record.artifactKind, record.artifactMediaType, record),
        mediaType: artifactMediaTypeForProjection(
          record.artifactMediaType,
          canonicalArtifactKind(record.artifactKind, record.artifactMediaType, record),
        ),
      }
    : null;
  const inlineImageUrl = inlineImageResourceUrl(record.sourceUrl);
  const hasInlineGalleryImage = Boolean((imageArtifact && record.artifactId) || (imageView && inlineImageUrl));

  const copyResult = () => {
    // The same user-facing result is displayed and copied. Canonical raw
    // output and orchestration envelopes remain in the record and Inspector.
    void navigator.clipboard.writeText(resultText)
      .then(() => pushToast(t("已复制工具结果"), "success", 1200))
      .catch(() => pushToast(t("复制失败"), "error", 1800));
  };

  const openArtifact = () => {
    if (!record.artifactId) return;
    const ownerConversationId = String(conversationId || "").trim();
    if (!ownerConversationId) return;
    openArtifactPreview({
      artifactId: record.artifactId,
      name: isWebFetchRecord(record)
        ? t("页面正文")
        : imageView
          ? (viewedPaths[0] ? fileBaseName(viewedPaths[0]) : t("已检查的图像"))
          : isBrowserRecord(record) && imageArtifact
            ? t("浏览器截图")
            : artifactFallbackLabel(record.artifactKind, record.artifactMediaType),
      kind: record.artifactKind || record.resultKind,
      mediaType: record.artifactMediaType,
      conversationId: ownerConversationId,
    });
  };

  const openImagePreview = () => {
    if (record.artifactId) {
      openArtifact();
      return;
    }
    if (inlineImageUrl) {
      openLocalFilePreview({
        id: record.id,
        name: viewedPaths[0] ? fileBaseName(viewedPaths[0]) : t("已检查的图像"),
        mediaType: record.artifactMediaType || "image/png",
        kind: "image",
        url: inlineImageUrl,
        conversationId: String(conversationId || "").trim() || undefined,
      });
    }
  };

  const openPreviewUrl = () => {
    if (!previewUrl) return;
    openWebInBrowser(previewUrl);
  };

  if (isHiddenAgentWaitRecord(record)) return null;

  if (isCodexAppToolRecord(record)) {
    return <CodexAppToolCard record={record} compact={compact || viewMode === "summary"} />;
  }

  if (viewMode === "summary") {
    return (
      <div className="grid gap-1 text-xs text-[var(--text-muted)]">
        <div className="flex items-center gap-1.5 py-0.5">
          {isActive ? <Spinner /> : <ToolGlyph kind={record.activityKind || record.resultKind} size={14} className="shrink-0" />}
          <span className="text-[var(--text-secondary)] font-semibold">
            {toolLabel}
          </span>
          {displayInput && <span style={{ ...summaryValueStyle, fontFamily: "var(--font-ui)" }}>{displayInput}</span>}
          {duration && <span>{duration}</span>}
          {resultText && <SmallAction label={t("复制工具结果")} onClick={copyResult}><Copy size={14} /></SmallAction>}
        </div>
        {hasFailure && <div className="text-[var(--text-secondary)] whitespace-pre-wrap break-words">{resultText}</div>}
      </div>
    );
  }

  return (
    <div
      className="tool-call-enter tool-call-card activity-cell"
      data-testid={`tool-call-${record.id}`}
      data-activity-kind={record.activityKind || record.resultKind || "genericTool"}
      data-status={record.status}
      style={{
        borderLeft: 0,
        border: 0,
        borderRadius: 0,
        background: "transparent",
      }}
    >
      {isActive && (
        <div className="progress-bar h-0.5" />
      )}
      <div
        style={{
          width: "100%",
          display: "flex",
          alignItems: "center",
          gap: 8,
          minHeight: compact ? 28 : 34,
          padding: compact ? "4px 7px" : "8px 12px",
          background: "transparent",
          border: 0,
          color: "var(--text-primary)",
          fontSize: compact ? "var(--text-xs)" : "var(--text-sm)",
        }}
      >
        <button
          type="button"
          aria-expanded={open}
          aria-label={t("{action}{tool}详情", { action: t(open ? "收起" : "展开"), tool: toolLabel })}
          onClick={() => {
            userToggled.current = true;
            setOpen((value) => !value);
          }}
          style={{
            display: "flex",
            flex: singleFileLink ? "0 1 auto" : "1 1 auto",
            minWidth: 0,
            alignItems: "center",
            gap: 8,
            padding: 0,
            border: 0,
            background: "transparent",
            color: "inherit",
            cursor: "pointer",
            font: "inherit",
            textAlign: "left",
          }}
        >
          {isActive ? <Spinner /> : <ToolGlyph kind={record.activityKind || record.resultKind} size={14} className="shrink-0" />}
          <span className="text-[var(--accent-primary)] font-semibold">
            {toolLabel}
          </span>
          {!singleFileLink && displayInput && (
            <span style={{ ...toolInputInlineStyle, fontFamily: "var(--font-ui)" }}>
              {displayInput}
            </span>
          )}
          {!singleFileLink && <span className="flex-1" />}
          {!singleFileLink && duration && (
            <span className="text-[var(--text-muted)] text-xs shrink-0">
              {duration}
            </span>
          )}
        </button>
        {singleFileLink && (
          <>
            <button
              type="button"
              role="link"
              data-agent-activity-file-link="true"
              title={singleFileLink.title}
              aria-label={singleFileLink.title}
              onClick={(event) => {
                event.stopPropagation();
                openWorkspaceFileLink(
                  {
                    path: singleFileLink.path,
                    name: singleFileLink.basename,
                    workspaceRoot: workspaceDirectory,
                    conversationId,
                    isPreview: true,
                  },
                  { button: event.button, ctrlKey: event.ctrlKey, metaKey: event.metaKey },
                );
              }}
              style={fileLinkButtonStyle}
            >
              {singleFileLink.label}
            </button>
            {singleFileLink.stats && (
              <span className="activity-cell-file-change-stats inline-flex items-center gap-1.5 text-xs shrink-0">
                <span className="activity-cell-added text-[var(--state-success)]">+{singleFileLink.stats.plus}</span>
                <span className="activity-cell-removed text-[var(--state-danger)]">-{singleFileLink.stats.minus}</span>
              </span>
            )}
            {singleFileLink.isCreated && (
              <span
                className="tool-call-file-created-dot shrink-0"
                style={createdDotStyle}
                aria-hidden="true"
              />
            )}
            <span
              className="flex-1 self-stretch cursor-pointer"
              onClick={() => {
                userToggled.current = true;
                setOpen((value) => !value);
              }}
            />
            {duration && (
              <span className="text-[var(--text-muted)] text-xs shrink-0">
                {duration}
              </span>
            )}
          </>
        )}
        {record.artifactId && (
          <SmallAction label={isWebFetchRecord(record) ? t("查看页面正文") : t("打开产物预览")} onClick={openArtifact}>
            <FileText size={14} />
            {isWebFetchRecord(record) ? t("页面正文") : t("toolCard.artifact")}
          </SmallAction>
        )}
        {previewUrl && (
          <SmallAction label={t("在预览面板中打开 {url}", { url: previewUrl })} onClick={openPreviewUrl}>
            <Globe size={14} />
            {t("预览")}
          </SmallAction>
        )}
        {resultText && (
          <SmallAction label={t("复制工具结果")} onClick={copyResult}>
            <Copy size={14} />
            {t("复制")}
          </SmallAction>
        )}
        <button
          type="button"
          title={open ? t("收起工具详情") : t("展开工具详情")}
          aria-label={open ? t("收起工具详情") : t("展开工具详情")}
          onClick={() => {
            userToggled.current = true;
            setOpen((value) => !value);
          }}
          className="inline-flex h-[22px] w-[22px] shrink-0 items-center justify-center border-0 bg-transparent p-0 text-[var(--text-muted)] cursor-pointer"
        >
          {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        </button>
      </div>
      {cleanupNotice && <div className="text-xs text-[var(--text-secondary)]" role="status">{cleanupNotice}</div>}
      {hasInlineGalleryImage && (
        <div
          className="tool-call-image-gallery activity-cell-artifact-gallery"
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            overflowX: "auto",
            padding: compact ? "2px 7px 6px" : "2px 12px 8px",
          }}
        >
          <ToolCallArtifactImage
            record={record}
            conversationId={conversationId}
            isImageView={imageView}
            onOpen={openImagePreview}
          />
        </div>
      )}
      {open && (
        <div className="border-t border-[var(--border-subtle)] bg-[var(--surface-base)] overflow-y-auto"
          style={{
            maxHeight: compact ? 260 : 400,
          }}
        >
          {record.diff?.patch && (
            <>
              <div className="flex items-center pt-1 px-3.5 pb-0 gap-2 text-[var(--text-muted)] text-xs">
                <span className="flex-1 min-w-0 font-semibold">Diff</span>
              </div>
              <InlineDiff patch={record.diff.patch} contextLines={1} filePath={record.diff.files?.[0]?.path} readingKey={`tool:${record.id}:diff`} />
            </>
          )}
          <div className="grid gap-2 p-2.5 px-3.5 font-ui text-sm text-[var(--text-secondary)] whitespace-pre-wrap break-words">
            {record.diff && (record.diff.plus > 0 || record.diff.minus > 0) && (
              <div className="flex items-center gap-2">
                {record.diff.plus > 0 && <span className="text-[var(--state-success)]">+{record.diff.plus}</span>}
                {record.diff.minus > 0 && <span className="text-[var(--state-danger)]">-{record.diff.minus}</span>}
              </div>
            )}
            {record.limitation && (
              <div style={limitationBadgeStyle}>
                {record.limitation}
              </div>
            )}
            {resultText && (
              <div>
                {isUserQuestionRecord(record) ? (
                  <UserQuestionResult record={record} text={resultText} />
                ) : record.name !== "monitor" && (record.resultKind === "command" || record.activityKind === "commandExecution" || record.name === "run_command") ? (
                  <CommandToolRenderer record={record} resultSummary={resultText} />
                ) : isWebSearchRecord(record) ? (
                  <WebSearchResultsView text={resultText} />
                ) : (
                  <>
                    {!record.diff && <div className="text-[var(--text-muted)] mb-1 font-medium">{t("结果")}</div>}
                    {resultText.length > 500 && !outputExpanded ? (
                      <>
                        <ToolResultText record={record} text={`${resultText.slice(0, 500)}...`} error={hasFailure} />
                        <button
                          type="button"
                          onClick={() => setOutputExpanded(true)}
                          className="mt-2 text-[var(--accent-primary)] text-xs font-medium cursor-pointer bg-transparent border-0 p-0"
                        >
                          {t("显示更多")}
                        </button>
                      </>
                    ) : (
                      <ToolResultText record={record} text={resultText} error={hasFailure} />
                    )}
                  </>
                )}
              </div>
            )}
            {record.sourceUrl && isHttpUrl(record.sourceUrl) && record.sourceUrl !== inputTarget && !resultText.includes(record.sourceUrl) && (
              <div style={sourceUrlStyle}>
                {t("来源：{url}", { url: record.sourceUrl })}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
});

ToolCallCard.displayName = "ToolCallCard";

function ToolCallArtifactImage({
  record,
  conversationId,
  isImageView = false,
  onOpen,
}: {
  record: ToolCallRecord;
  conversationId?: string;
  isImageView?: boolean;
  onOpen: () => void;
}) {
  const { t } = useI18n();
  const isConnected = useAppStore((state) => state.isConnected);
  const sessionId = isConnected ? String(getWebSocket()?.sessionId || "").trim() : "";
  const artifactId = String(record.artifactId || "").trim();
  const ownerConversationId = String(conversationId || "").trim();
  const kind = canonicalArtifactKind(record.artifactKind, record.artifactMediaType, record);
  const mediaType = artifactMediaTypeForProjection(record.artifactMediaType, kind) || "image/png";
  const inlineUrl = inlineImageResourceUrl(record.sourceUrl);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [loadState, setLoadState] = useState<"loading" | "loaded" | "error">("loading");
  const baseUrl = useMemo(() => artifactResourceUrl({
    artifactId,
    conversationId: ownerConversationId,
    sessionId,
    source: "artifact",
    originalUrl: inlineUrl,
    isConnected,
  }), [artifactId, inlineUrl, isConnected, ownerConversationId, sessionId, reloadNonce]);

  useEffect(() => {
    setReloadNonce(0);
    setLoadState("loading");
  }, [artifactId, inlineUrl, isConnected, ownerConversationId, mediaType, sessionId]);

  const imageUrl = withPreviewCacheBust(baseUrl, reloadNonce);

  const retry = () => {
    setLoadState("loading");
    setReloadNonce((value) => value + 1);
  };

  if (!imageUrl || loadState === "error") {
    return (
      <div
        data-artifact-id={artifactId || undefined}
        data-artifact-conversation-id={ownerConversationId || undefined}
        style={toolArtifactFallbackStyle}
      >
        <ImageIcon size={16} aria-hidden="true" />
        <span>{!ownerConversationId
          ? t("截图未关联会话")
          : !isConnected || !sessionId
            ? t("连接恢复后载入截图")
            : t("截图加载失败")}</span>
        {imageUrl && loadState === "error" && (
          <button type="button" onClick={retry} style={toolArtifactRetryStyle}>
            <RotateCw size={13} aria-hidden="true" />
            {t("重试")}
          </button>
        )}
      </div>
    );
  }

  return (
    <div
      data-artifact-id={artifactId || undefined}
      data-artifact-conversation-id={ownerConversationId || undefined}
      style={toolArtifactImageWrapStyle}
    >
      <button
        type="button"
        onClick={(event) => {
          event.stopPropagation();
          onOpen();
        }}
        aria-label={t("打开图片预览")}
        style={toolArtifactImageButtonStyle}
      >
        <img
          key={`${imageUrl}:${reloadNonce}`}
          src={imageUrl}
          alt={isImageView ? t("已检查的图像") : t("工具生成图片")}
          style={toolArtifactImageStyle}
          data-load-state={loadState}
          onLoad={() => setLoadState("loaded")}
          onError={() => setLoadState("error")}
        />
      </button>
    </div>
  );
}

const summaryValueStyle: React.CSSProperties = {
  minWidth: 0,
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
  fontFamily: "var(--font-ui)",
};

const fileLinkButtonStyle: React.CSSProperties = {
  minWidth: 0,
  maxWidth: "min(420px, 42vw)",
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
  padding: 0,
  border: 0,
  background: "transparent",
  color: "inherit",
  font: "inherit",
  textDecoration: "underline dotted",
  textDecorationThickness: "0.5px",
  textDecorationColor: "currentColor",
  textUnderlineOffset: "2px",
  cursor: "pointer",
};

const createdDotStyle: React.CSSProperties = {
  display: "inline-block",
  width: 6,
  height: 6,
  borderRadius: 9999,
  background: "color-mix(in oklab, var(--accent-primary) 70%, transparent)",
};

const toolInputInlineStyle: React.CSSProperties = {
  minWidth: 0,
  maxWidth: "min(420px, 42vw)",
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
  color: "var(--text-muted)",
  fontSize: "var(--text-xs)",
  fontFamily: "var(--font-ui)",
};

const limitationBadgeStyle: React.CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  width: "fit-content",
  padding: "5px 8px",
  border: "1px solid color-mix(in oklch, var(--state-warning) 35%, var(--border-subtle))",
  borderRadius: "var(--radius-sm, 4px)",
  background: "color-mix(in oklch, var(--state-warning) 9%, var(--surface-soft))",
  color: "var(--text-secondary)",
  fontSize: "var(--text-xs)",
  fontFamily: "var(--font-ui)",
};

const sourceUrlStyle: React.CSSProperties = {
  color: "var(--text-muted)",
  fontFamily: "var(--font-ui)",
  wordBreak: "break-all",
};

const toolArtifactImageWrapStyle: React.CSSProperties = {
  flex: "0 0 auto",
  width: 80,
  height: 80,
  overflow: "hidden",
  border: "1px solid var(--border-subtle)",
  borderRadius: 8,
  background: "var(--surface-soft)",
};

const toolArtifactImageButtonStyle: React.CSSProperties = {
  display: "block",
  width: 80,
  height: 80,
  padding: 0,
  border: 0,
  background: "transparent",
  cursor: "zoom-in",
};

const toolArtifactImageStyle: React.CSSProperties = {
  display: "block",
  width: 80,
  height: 80,
  objectFit: "cover",
};

const toolArtifactFallbackStyle: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 7,
  margin: "0 12px 8px",
  padding: "10px 12px",
  border: "1px solid var(--border-subtle)",
  borderRadius: "var(--radius-sm, 6px)",
  background: "var(--surface-soft)",
  color: "var(--text-muted)",
  fontSize: "var(--text-xs)",
};

const toolArtifactRetryStyle: React.CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: 4,
  marginLeft: "auto",
  padding: "2px 7px",
  border: "1px solid var(--border-subtle)",
  borderRadius: "var(--radius-sm, 4px)",
  background: "transparent",
  color: "var(--accent-primary)",
  cursor: "pointer",
  font: "inherit",
};
