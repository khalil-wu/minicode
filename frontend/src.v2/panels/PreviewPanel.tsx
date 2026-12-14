import { useI18n, type Translate } from "../i18n";
import { ClipboardCopy, Download, FileText, LoaderCircle, TriangleAlert } from "../lib/icons";
import { lazy, Suspense, useEffect, useMemo, useState, type CSSProperties, type ReactNode } from "react";
import { MarkdownRenderer } from "../chat/messages/MarkdownRenderer";
import { safeJsonParse } from "../lib/safe-parse";
import { useAppStore } from "../stores";
import { saveBlobFile } from "../lib/save-blob";
import { getWebSocket } from "../hooks/useWebSocket";
import {
  artifactResourceUrl,
  inlineImageResourceUrl,
  isDisplayableImageMediaType,
  isInlineImageResourceUrl,
  withPreviewCacheBust,
} from "../lib/artifact-resource";
import { selectPreviewSurface } from "../lib/preview-projection";
import { ApiError, fetchArtifactOriginal, fetchAttachmentOriginal } from "../protocol/api";
import { pushToast } from "../overlays/ToastContainer";
import { isTextMediaType, kindForMediaType } from "../lib/media-types";
import { copyText } from "../lib/clipboard";
import { openWorkspaceSourceFile } from "../workspace/openWorkspaceFolder";
import { workspaceRootsEqual } from "../lib/workspace-path";
import { ImagePreviewWorkspace } from "../components/image-preview/ImagePreviewWorkspace";
import { openImagePreviewOverlay } from "../components/image-preview/image-preview-state";

interface AttachmentDownloadTarget {
  artifactId: string;
  conversationId: string;
  name: string;
  source: "attachment" | "artifact";
  originalText?: { content: string; mediaType: string; sizeBytes?: number };
}

const PdfAttachmentPreview = lazy(() =>
  import("./PdfAttachmentPreview").then((module) => ({ default: module.PdfAttachmentPreview })),
);

const isLikelyJson = (content: string): boolean => {
  const trimmed = content.trim();
  return (trimmed.startsWith("{") && trimmed.endsWith("}"))
    || (trimmed.startsWith("[") && trimmed.endsWith("]"));
};

const prettyContent = (content: string): string => {
  if (!isLikelyJson(content)) return content;
  const parsed = safeJsonParse<unknown>(content, undefined);
  return parsed === undefined ? content : JSON.stringify(parsed, null, 2);
};

const isSafePreviewImageUrl = (url: string): boolean => {
  const trimmed = url.trim();
  if (inlineImageResourceUrl(trimmed)) return true;
  try {
    return ["http:", "https:", "blob:"].includes(new URL(trimmed).protocol);
  } catch {
    return false;
  }
};

const isSafePreviewDocumentUrl = (url: string): boolean => {
  try {
    return ["http:", "https:", "blob:"].includes(new URL(url.trim()).protocol);
  } catch {
    return false;
  }
};

const isSafePreviewImageArtifact = (
  mediaType?: string,
  url?: string,
  source?: "artifact" | "attachment" | "workspace" | "browser" | "local" | "skill",
): boolean => isDisplayableImageMediaType(mediaType)
  && (source === "artifact" || source === "attachment" || isSafePreviewImageUrl(String(url || "")));

export const PreviewPanel = () => (
  <div className="flex flex-col flex-1 min-h-0 min-w-0" data-preview-mode="artifact">
    <ArtifactView />
  </div>
);

const ArtifactView = () => {
  const { t: tr } = useI18n();
  const conversationId = useAppStore((state) => selectPreviewSurface(state).conversationId);
  const previewArtifact = useAppStore((state) => selectPreviewSurface(state).previewArtifact);
  const isConnected = useAppStore((state) => state.isConnected);
  const workingDirectory = useAppStore((state) => state.workingDirectory);
  const [sourceView, setSourceView] = useState(false);
  useEffect(() => setSourceView(false), [conversationId, previewArtifact?.artifactId]);

  const sizeLabel = useMemo(() => formatArtifactSize(previewArtifact?.sizeBytes, previewArtifact?.content),
    [previewArtifact?.sizeBytes, previewArtifact?.content]);

  if (!previewArtifact) {
    return <ArtifactState icon={<FileText size={18} />} label={tr("在对话中打开文件后，可在这里查看完整内容。")} />;
  }

  const artifactUrl = previewArtifact.url ?? "";
  const name = previewArtifact.name || tr("生成文件");
  const rawContent = String(previewArtifact.content || "");
  const warning = String(previewArtifact.warning || "").trim();
  const hasContent = rawContent.trim().length > 0;
  const normalizedMediaType = String(previewArtifact.mediaType || "").split(";", 1)[0].trim().toLowerCase();
  const isBinary = previewArtifact.kind === "binary"
    || (Boolean(normalizedMediaType) && kindForMediaType(normalizedMediaType) === "binary");
  const contentIsDiagnostic = Boolean(warning && rawContent.trim() === warning);
  const downloadTarget: AttachmentDownloadTarget | undefined = conversationId && (
    (previewArtifact.source === "attachment" && previewArtifact.hasNative)
    || previewArtifact.source === "artifact"
  ) ? {
    artifactId: previewArtifact.artifactId, conversationId, name, source: previewArtifact.source,
    originalText: previewArtifact.source === "artifact" && !previewArtifact.truncated && !warning
      && hasContent && !isBinary && isTextMediaType(normalizedMediaType)
      ? { content: rawContent, mediaType: normalizedMediaType, sizeBytes: previewArtifact.sizeBytes }
      : undefined,
  } : undefined;
  const isOwnerScopedImage = isDisplayableImageMediaType(previewArtifact.mediaType)
    && (previewArtifact.source === "artifact" || previewArtifact.source === "attachment");
  const isOwnerScopedPdf = normalizedMediaType === "application/pdf"
    && (previewArtifact.source === "artifact" || (previewArtifact.source === "attachment" && previewArtifact.hasNative !== false));
  if (normalizedMediaType.startsWith("audio/") && (previewArtifact.source === "artifact" || previewArtifact.source === "attachment")) {
    return <ArtifactAudioView key={`${conversationId}:${previewArtifact.artifactId}:${isConnected}`}
      artifactId={previewArtifact.artifactId} conversationId={conversationId} name={name}
      source={previewArtifact.source} isConnected={isConnected} sizeLabel={sizeLabel} />;
  }
  const imageView = isSafePreviewImageArtifact(
    previewArtifact.mediaType,
    artifactUrl,
    previewArtifact.source,
  ) ? (
    <ArtifactImageView
      key={`${previewArtifact.artifactId}:${artifactUrl}`}
      artifactId={previewArtifact.artifactId}
      conversationId={conversationId || undefined}
      name={previewArtifact.name || tr("生成图片")}
      sizeLabel={sizeLabel || previewArtifact.mediaType || tr("图片")}
      mediaType={previewArtifact.mediaType}
      url={artifactUrl}
      source={previewArtifact.source}
      isConnected={isConnected}
      downloadTarget={downloadTarget}
    />
  ) : null;

  // A failed attachment fetch is transport state, not the persisted image's
  // terminal state. Let the owner-scoped resource rebuild itself after restore.
  if (isOwnerScopedImage) return imageView;
  if (isOwnerScopedPdf) return <ArtifactPdfView key={`${conversationId}:${previewArtifact.artifactId}`}
    artifactId={previewArtifact.artifactId} conversationId={conversationId} name={name} sizeLabel={sizeLabel}
    source={previewArtifact.source as "artifact" | "attachment"} isConnected={isConnected} downloadTarget={downloadTarget} />;
  if (previewArtifact.loading) {
    return <ArtifactFrame name={name} sizeLabel={tr("加载中")}><ArtifactState icon={<LoaderCircle size={18} className="animate-spin" />} label={previewArtifact.source === "skill" ? tr("正在读取技能…") : tr("正在加载附件预览")} /></ArtifactFrame>;
  }
  if (previewArtifact.error) {
    return <ArtifactFrame name={name} sizeLabel={tr("无法预览")}><ArtifactState icon={<TriangleAlert size={18} />} label={previewArtifact.error} danger /></ArtifactFrame>;
  }
  if (imageView) return imageView;
  if (previewArtifact.url && normalizedMediaType === "application/pdf" && isSafePreviewDocumentUrl(previewArtifact.url)) return <ArtifactPdfView key={`${conversationId}:${previewArtifact.artifactId}`}
    artifactId={previewArtifact.artifactId} conversationId={conversationId} name={name} sizeLabel={sizeLabel}
    source={previewArtifact.source} url={previewArtifact.url} isConnected={isConnected} downloadTarget={downloadTarget} />;

  const richExtracted = isRichExtractedPreview(normalizedMediaType);
  const isMarkdown = normalizedMediaType === "text/markdown";
  // Codex 40556, 440149 (tv) and 769666 (XYNW): both modes use the original Markdown.
  const content = isMarkdown ? rawContent : prettyContent(rawContent);
  const canCopy = hasContent && !isBinary && !contentIsDiagnostic;
  const copy = async () => {
    if (await copyText(rawContent, tr("文件内容"))) pushToast(tr("文件内容已复制。"), "success", 1600);
  };
  const header = <ArtifactHeader artifactId={name} sizeLabel={previewTypeLabel(tr, previewArtifact.mediaType, previewArtifact.kind, sizeLabel)} onCopy={canCopy ? () => void copy() : undefined} downloadTarget={downloadTarget}
    sourceAction={isMarkdown && canCopy ? { active: sourceView, onToggle: () => setSourceView((value) => !value) } : undefined}
    openAction={previewArtifact.source === "workspace" && previewArtifact.sourcePath && previewArtifact.workspaceRoot ? {
      label: workspaceRootsEqual(previewArtifact.workspaceRoot, workingDirectory) ? tr("打开文件") : tr("在来源工作区打开"),
      onOpen: () => openWorkspaceSourceFile(previewArtifact.sourcePath!, previewArtifact.workspaceRoot),
    } : undefined} />;

  if (isBinary) {
    return <ArtifactFrame header={header}><ArtifactWarning message={warning} /><ArtifactState icon={<FileText size={18} />} label={tr("不支持应用内预览。此文件是二进制文件，无法提取可显示文本。")} /></ArtifactFrame>;
  }
  if (!hasContent || contentIsDiagnostic) {
    return <ArtifactFrame header={header}><ArtifactWarning message={warning} danger /><ArtifactState icon={<FileText size={18} />} label={warning ? tr("附件内容暂时无法提取或预览。") : tr("没有可显示的文本内容。")} danger={Boolean(warning)} /></ArtifactFrame>;
  }

  return (
    <ArtifactFrame header={header}>
      {warning && <ArtifactWarning message={warning} />}
      {shouldShowArtifactPreviewNotice(previewArtifact.preview, rawContent, normalizedMediaType) && <div style={artifactNoticeStyle}>{previewArtifact.preview}</div>}
      {previewArtifact.truncated && <div style={artifactNoticeStyle}>{tr("文件较大，仅显示前") + " "}{rawContent.length.toLocaleString()} {tr("个字符。")}</div>}
      {richExtracted && !sourceView ? <div className="md-prose mc-preview-panel-markdown" style={artifactRichContentStyle}><MarkdownRenderer content={content} conversationId={conversationId} workspaceRoot={previewArtifact.source === "workspace" ? previewArtifact.workspaceRoot ?? "" : ""} /></div> : <pre style={textContentStyle}>{content}</pre>}
    </ArtifactFrame>
  );
};

const ArtifactAudioView = ({ artifactId, conversationId, name, source, isConnected, sizeLabel }: {
  artifactId: string; conversationId?: string; name: string;
  source: "artifact" | "attachment"; isConnected: boolean; sizeLabel: string;
}) => {
  const { t: tr } = useI18n();
  const [failed, setFailed] = useState(false);
  const sessionId = getWebSocket()?.sessionId?.trim() || "";
  const url = useMemo(() => artifactResourceUrl({ artifactId, conversationId, sessionId, source, isConnected }), [artifactId, conversationId, sessionId, source, isConnected]);
  useEffect(() => setFailed(false), [url]);
  return <ArtifactFrame name={name} sizeLabel={sizeLabel ? tr("音频 · {v0}", { v0: sizeLabel }) : tr("音频")}>
    {!url ? <ArtifactState icon={<FileText size={18} />} label={tr("连接恢复并关联会话后可播放音频。")} /> :
      <div style={stateStyle}>
        <audio key={url} controls preload="metadata" src={url} aria-label={name} onError={() => setFailed(true)} />
        {failed && <span role="status">{tr("此音频无法播放，请下载后使用本地播放器打开。")}</span>}
        <AttachmentDownloadButton target={{ artifactId, conversationId: conversationId!, name, source }} label={tr("下载音频")} />
      </div>}
  </ArtifactFrame>;
};

const ArtifactPdfView = ({ artifactId, conversationId, name, sizeLabel, source, url, isConnected, downloadTarget }: {
  artifactId: string; conversationId?: string; name: string; sizeLabel: string;
  source?: "artifact" | "attachment" | "workspace" | "browser" | "local" | "skill"; url?: string; isConnected: boolean; downloadTarget?: AttachmentDownloadTarget;
}) => {
  const { t: tr } = useI18n();
  const [retryNonce, setRetryNonce] = useState(0);
  const sessionId = getWebSocket()?.sessionId?.trim() || "";
  const freshUrl = useMemo(() => withPreviewCacheBust(artifactResourceUrl({
    artifactId, conversationId, sessionId, source, originalUrl: url, isConnected,
  }), retryNonce), [artifactId, conversationId, sessionId, source, url, isConnected, retryNonce]);
  return <ArtifactFrame name={name} sizeLabel={sizeLabel ? `PDF · ${sizeLabel}` : "PDF"} downloadTarget={downloadTarget}>
    {freshUrl ? <Suspense fallback={<ArtifactState icon={<LoaderCircle size={18} className="animate-spin" />} label={tr("正在准备 PDF 预览")} />}>
      <PdfAttachmentPreview url={freshUrl} name={name} onRetry={source === "artifact" || source === "attachment" || source === "workspace" || source === "browser" ? () => setRetryNonce((value) => value + 1) : undefined} />
    </Suspense> : <ArtifactState icon={<FileText size={18} />} label={!conversationId ? tr("PDF 未关联到会话，暂时无法预览。") : tr("连接恢复并关联会话后可预览 PDF。")} />}
  </ArtifactFrame>;
};

const ArtifactImageView = ({
  artifactId,
  conversationId,
  name,
  sizeLabel,
  mediaType,
  url,
  source,
  isConnected,
  downloadTarget,
}: {
  artifactId: string;
  conversationId?: string;
  name: string;
  sizeLabel: string;
  mediaType?: string;
  url: string;
  source?: "artifact" | "attachment" | "workspace" | "browser" | "local" | "skill";
  isConnected: boolean;
  downloadTarget?: AttachmentDownloadTarget;
}) => {
  const { t: tr } = useI18n();
  const [retryNonce, setRetryNonce] = useState(0);
  const [failed, setFailed] = useState(false);
  const sessionId = getWebSocket()?.sessionId?.trim() || "";
  const normalizedMediaType = String(mediaType || "").split(";", 1)[0].trim().toLowerCase();
  const inlineUrl = isInlineImageResourceUrl(url);
  const freshUrl = useMemo(() => artifactResourceUrl({
    artifactId,
    conversationId,
    sessionId,
    source,
    originalUrl: url,
    isConnected,
  }), [artifactId, conversationId, isConnected, sessionId, source, url, retryNonce]);
  const requiresConnection = !inlineUrl && (source === "artifact" || source === "attachment");
  useEffect(() => {
    setRetryNonce(0);
    setFailed(false);
  }, [artifactId, conversationId, isConnected, normalizedMediaType, sessionId, url]);
  const imageUrl = withPreviewCacheBust(freshUrl, retryNonce);

  if (!imageUrl || failed) {
    return (
      <ArtifactFrame name={name} sizeLabel={tr("无法预览")} downloadTarget={downloadTarget}>
        <ArtifactState
          icon={<TriangleAlert size={18} />}
          label={!conversationId && requiresConnection
            ? tr("图片未关联到会话，暂时无法预览。")
            : requiresConnection && (!isConnected || !sessionId)
              ? tr("连接恢复后可预览图片。")
              : tr("图片加载失败。")}
          danger={!requiresConnection || Boolean(imageUrl) || Boolean(conversationId && isConnected && sessionId)}
        />
        {imageUrl && (
          <button
            type="button"
            aria-label={tr("重试图片预览")}
            onClick={() => {
              setFailed(false);
              setRetryNonce((value) => value + 1);
            }}
            style={previewRetryButtonStyle}
          >
            {tr("重试")}</button>
        )}
      </ArtifactFrame>
    );
  }

  return (
    <ArtifactFrame name={name} sizeLabel={sizeLabel} downloadTarget={downloadTarget}>
      <div style={{ ...imageContentStyle, display: "flex", flexDirection: "column", placeItems: "stretch" }}>
        <ImagePreviewWorkspace
          presentation="panel"
          item={{
            id: artifactId,
            src: imageUrl,
            alt: name,
            title: name,
            mediaType: normalizedMediaType || "image/png",
            artifactId,
            conversationId,
            source,
            onDownload: downloadTarget
              ? async () => {
                  const wsSessionId = getWebSocket()?.sessionId?.trim() || "";
                  if (!wsSessionId) {
                    pushToast(tr("连接已断开，重连后可下载原文件。"), "error");
                    return;
                  }
                  const blob = await (
                    downloadTarget.source === "artifact" ? fetchArtifactOriginal : fetchAttachmentOriginal
                  )(wsSessionId, downloadTarget.conversationId, downloadTarget.artifactId);
                  await saveBlobFile(blob, downloadTarget.name);
                }
              : undefined,
          }}
          onError={() => setFailed(true)}
          onOpenOverlay={() =>
            openImagePreviewOverlay({
              ownerId: `preview-panel:${artifactId}`,
              conversationId,
              initialIndex: 0,
              items: [
                {
                  id: artifactId,
                  src: imageUrl,
                  alt: name,
                  title: name,
                  mediaType: normalizedMediaType || "image/png",
                  artifactId,
                  conversationId,
                  source,
                },
              ],
            })
          }
        />
      </div>
    </ArtifactFrame>
  );
};

const ArtifactFrame = ({
  name,
  sizeLabel,
  header,
  downloadTarget,
  children,
}: {
  name?: string;
  sizeLabel?: string;
  header?: ReactNode;
  downloadTarget?: AttachmentDownloadTarget;
  children: ReactNode;
}) => {
  const { t: tr } = useI18n();
  return (
  <div style={frameStyle}>
    {header ?? <ArtifactHeader artifactId={name || tr("生成文件")} sizeLabel={sizeLabel || ""} downloadTarget={downloadTarget} />}
    {children}
  </div>
);
};

const ArtifactWarning = ({ message, danger = false }: { message: string; danger?: boolean }) =>
  message ? <div role="status" style={{ ...artifactNoticeStyle, color: danger ? "var(--state-danger)" : "var(--state-warning)" }}>{message}</div> : null;

const ArtifactState = ({ icon, label, danger = false }: { icon: ReactNode; label: string; danger?: boolean }) => (
  <div style={{ ...stateStyle, color: danger ? "var(--state-danger)" : "var(--text-muted)" }}>{icon}<span>{label}</span></div>
);

const ArtifactHeader = ({ artifactId, sizeLabel, onCopy, downloadTarget, sourceAction, openAction }: { artifactId: string; sizeLabel: string; onCopy?: () => void; downloadTarget?: AttachmentDownloadTarget; sourceAction?: { active: boolean; onToggle: () => void }; openAction?: { label: string; onOpen: () => void } }) => {
  const { t: tr } = useI18n();
  return (
  <div style={headerStyle}>
    <span title={artifactId} style={headerNameStyle}>{artifactId}</span>
    <span style={{ color: "var(--text-muted)" }}>{sizeLabel}</span>
    {sourceAction && <button type="button" aria-pressed={sourceAction.active} onClick={sourceAction.onToggle} style={sourceButtonStyle}>{sourceAction.active ? tr("查看预览") : tr("查看源代码")}</button>}
    {openAction && <button type="button" aria-label={openAction.label} title={openAction.label} onClick={openAction.onOpen} style={sourceButtonStyle}>{tr("打开")}</button>}
    {onCopy && <button type="button" title={tr("复制文件内容")} aria-label={tr("复制文件内容")} onClick={onCopy} style={copyButtonStyle}><ClipboardCopy size={14} /></button>}
    {downloadTarget && <AttachmentDownloadButton target={downloadTarget} />}
  </div>
);
};

const AttachmentDownloadButton = ({ target, label }: { target: AttachmentDownloadTarget; label?: string }) => {
  const { t: tr } = useI18n();
  const [downloading, setDownloading] = useState(false);
  const download = async () => {
    const sessionId = getWebSocket()?.sessionId?.trim() || "";
    if (!sessionId) {
      pushToast(tr("连接已断开，重连后可下载原文件。"), "error");
      return;
    }
    setDownloading(true);
    try {
      const blob = await (
        target.source === "artifact" ? fetchArtifactOriginal : fetchAttachmentOriginal
      )(sessionId, target.conversationId, target.artifactId).catch((error: unknown) => {
        // /api/artifacts/raw serves native bytes. For a text-only artifact, read_artifact
        // already returned the original. Use the same byte save path (Codex 40556, F0Fl.V).
        if (!(error instanceof ApiError) || error.status !== 415 || !target.originalText) throw error;
        const { content, mediaType, sizeBytes } = target.originalText;
        const original = new Blob([content], { type: mediaType });
        if (sizeBytes != null && original.size !== sizeBytes) throw error;
        return original;
      });
      await saveBlobFile(blob, target.name);
    } catch (error) {
      pushToast(error instanceof Error ? error.message : tr("原文件下载失败。"), "error");
    } finally {
      setDownloading(false);
    }
  };
  return (
    <button type="button" title={label ?? tr("下载原文件")} aria-label={label ?? tr("下载原文件")} disabled={downloading}
      onClick={() => void download()} style={copyButtonStyle}>
      {downloading ? <LoaderCircle size={14} className="animate-spin" /> : <Download size={14} />}
    </button>
  );
};

const formatArtifactSize = (sizeBytes?: number, content = ""): string => {
  const bytes = sizeBytes != null && sizeBytes >= 0 ? sizeBytes : new TextEncoder().encode(content).byteLength;
  if (!bytes) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
};

const isRichExtractedPreview = (mediaType?: string): boolean => {
  const media = String(mediaType || "").toLowerCase();
  return media === "text/markdown" || media.includes("wordprocessingml") || media.includes("msword") || media.includes("spreadsheetml") || media.includes("presentation") || media === "application/zip";
};

const shouldShowArtifactPreviewNotice = (preview: string | undefined, content: string, mediaType: string): boolean => {
  if (!preview || preview === content) return false;
  if (mediaType !== "text/markdown") return true;
  const firstLines = preview.replace(/\n\.\.\. \(\d+ lines total\)$/, "");
  return !content.startsWith(firstLines);
};

const previewTypeLabel = (tr: Translate, mediaType?: string, kind?: string, size = ""): string => {
  const media = String(mediaType || "").toLowerCase();
  let label = tr("文本");
  if (kind === "binary" || media === "application/octet-stream") label = tr("二进制 · 不支持预览");
  else if (media.includes("word")) label = tr("Word · 提取文本");
  else if (media.includes("spreadsheet")) label = tr("Excel · 提取文本");
  else if (media.includes("presentation") || kind === "presentation") label = tr("演示文稿 · 提取文本");
  else if (media === "application/zip" || kind === "archive") label = tr("ZIP · 内容预览");
  else if (media === "text/markdown") label = "Markdown";
  else if (media.includes("json")) label = "JSON";
  return size ? `${label} · ${size}` : label;
};

const frameStyle: CSSProperties = { flex: 1, minHeight: 0, display: "flex", flexDirection: "column" };
const imageContentStyle: CSSProperties = { flex: 1, minHeight: 0, overflow: "auto", display: "grid", placeItems: "center", background: "var(--surface-base)" };
const textContentStyle: CSSProperties = { flex: 1, minHeight: 0, margin: 0, overflow: "auto", padding: 12, background: "var(--surface-base)", color: "var(--text-primary)", fontFamily: "var(--font-mono)", fontSize: "var(--text-xs)", lineHeight: 1.55, whiteSpace: "pre-wrap", wordBreak: "break-word" };
const stateStyle: CSSProperties = { flex: 1, minHeight: 0, display: "grid", placeContent: "center", justifyItems: "center", gap: 8, padding: 20, fontSize: "var(--text-sm)", textAlign: "center" };
const headerStyle: CSSProperties = { display: "flex", alignItems: "center", gap: 8, padding: "6px 10px", borderBottom: "1px solid var(--border-subtle)", background: "var(--surface-page)", fontSize: "var(--text-xs)" };
const headerNameStyle: CSSProperties = { flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontFamily: "var(--font-mono)", color: "var(--text-secondary)" };
const copyButtonStyle: CSSProperties = { width: 26, height: 24, border: 0, borderRadius: "var(--radius-sm, 4px)", background: "transparent", color: "var(--text-muted)", display: "inline-flex", alignItems: "center", justifyContent: "center", cursor: "pointer" };
const sourceButtonStyle: CSSProperties = { border: "1px solid var(--border-subtle)", borderRadius: "var(--radius-sm)", padding: "4px 8px", background: "var(--surface-base)", color: "var(--text-secondary)", font: "inherit", cursor: "pointer", whiteSpace: "nowrap" };
const previewRetryButtonStyle: CSSProperties = { alignSelf: "center", marginBottom: 16, padding: "5px 12px", border: "1px solid var(--border-subtle)", borderRadius: "var(--radius-sm, 4px)", background: "var(--surface-soft)", color: "var(--text-primary)", cursor: "pointer" };
const artifactNoticeStyle: CSSProperties = { padding: "6px 10px", borderBottom: "1px solid var(--border-subtle)", background: "var(--surface-soft)", color: "var(--text-muted)", fontSize: "var(--text-xs)" };
const artifactRichContentStyle: CSSProperties = { flex: 1, minHeight: 0, overflow: "auto", padding: "14px 16px", background: "var(--surface-base)", color: "var(--text-primary)" };
