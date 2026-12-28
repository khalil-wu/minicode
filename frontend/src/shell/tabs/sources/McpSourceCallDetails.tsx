import { Fragment, useEffect, useId, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import {
  mcpJsonPayload, mcpSourceAnnotationsText, mcpSourceRawPayload, mcpSourceResultDisplay,
  type McpSourceAnnotations, type McpSourceContentBlock,
} from "../../../chat/conversation-mcp-result";
import { openLocalFilePreview } from "../../../chat/open-attachment-preview";
import { mcpSourceAudioBlob } from "../../../chat/mcp-source-audio";
import { ImageViewContextMenu, getGeneratedImageContextMenuItems } from "../../../components/image-preview/image-view-context-menu";
import { useEscapeKey, useFocusTrap } from "../../../hooks/useFocusTrap";
import { useWorkbenchFocusGuard } from "../../../hooks/useWorkbenchFocusGuard";
import { useI18n } from "../../../i18n";
import { copyText } from "../../../lib/clipboard";
import { highlightCodeInWorker } from "../../../lib/code-highlighting-worker-client";
import {
  ResourceCodeIcon, ResourceCopiedIcon, ResourceCopyIcon, ResourceRawOutputIcon, ResourceRawCloseIcon,
} from "../../../lib/conversation-resource-icons";
import type { ToolCallRecord } from "../../../lib/tool-call-reducer";
import { isTerminalToolCallStatus } from "../../../lib/tool-call-reducer";
import { mcpCallErrorEvidence, mcpCallWebMcpCalls, mcpTranscriptResultDisplay } from "../../../chat/cells/mcp-call-presentation";
import { useAppStore } from "../../../stores";
import "../SourcesTab.css";

function SourceCode({ content, language }: { content: string; language: "json" | "plaintext" }) {
  const theme = useAppStore(state => state.resolvedTheme);
  const palette = useAppStore(state => state.appearanceThemes[theme]?.codeThemeId ?? "codex");
  const [result, setResult] = useState<{ content: string; theme: typeof theme; palette: typeof palette; lines: string[] }>();
  useEffect(() => {
    if (language === "plaintext") return;
    let current = true;
    void highlightCodeInWorker(content, language, palette, theme).then(lines => {
      if (current) setResult({ content, theme, palette, lines });
    }).catch(error => { if (current) console.error("Code highlighting failed", error); });
    return () => { current = false; };
  }, [content, language, palette, theme]);
  const lines = language === "json" && result?.content === content && result.theme === theme && result.palette === palette
    ? result.lines : null;
  return <code>{lines ? lines.map((line, index) => <Fragment key={index}>
    <span dangerouslySetInnerHTML={{ __html: line }} />{index < lines.length - 1 ? "\n" : null}
  </Fragment>) : content}</code>;
}

function SourceCopyButton({ content }: { content: string }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const [pending, setPending] = useState(false);
  const busy = useRef(false);
  const mounted = useRef(false);
  const timeout = useRef<ReturnType<typeof setTimeout>>();
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; clearTimeout(timeout.current); };
  }, []);
  const copy = async () => {
    if (busy.current || copied) return;
    busy.current = true;
    setPending(true);
    const succeeded = await copyText(content, t("代码"));
    busy.current = false;
    if (!mounted.current) return;
    setPending(false);
    if (succeeded) {
      setCopied(true);
      clearTimeout(timeout.current);
      timeout.current = setTimeout(() => setCopied(false), 2000);
    }
  };
  const label = t(copied ? "已复制" : "复制代码");
  return <button type="button" className="mc-conversation-source-code-copy" aria-label={label} title={label}
    aria-busy={pending || undefined} aria-disabled={pending || undefined}
    data-copied={copied || undefined} onClick={copied ? undefined : event => { event.stopPropagation(); void copy(); }}>
    {copied ? <ResourceCopiedIcon size={16} aria-hidden="true" /> : <ResourceCopyIcon size={16} aria-hidden="true" />}
  </button>;
}

function SourceCodeSnippet({ content, language, copy = false }: { content: string; language: "json" | "plaintext"; copy?: boolean }) {
  const preview = language === "plaintext";
  return <div className="mc-conversation-source-code" data-variant={preview ? "preview" : "default"} data-raw-output={copy || undefined}>
    <div className="mc-conversation-source-code-title">
      {!preview && <ResourceCodeIcon size={20} aria-hidden="true" />}
      <span>{language}</span>{copy && <SourceCopyButton content={content} />}
    </div>
    <div className="mc-conversation-source-code-content" aria-label={language} tabIndex={preview ? 0 : undefined} dir="ltr">
      <pre><SourceCode content={content} language={language} /></pre>
    </div>
  </div>;
}

function AnnotationLine({ annotations }: { annotations: McpSourceAnnotations }) {
  const { t } = useI18n();
  const text = mcpSourceAnnotationsText(annotations);
  return text === null ? null : <p className="mc-conversation-source-block-annotations">{t("注释：{v0}", { v0: text })}</p>;
}

function SourceAudio({ data, mimeType }: { data: string; mimeType: string }) {
  const { t } = useI18n();
  const [unavailable, setUnavailable] = useState<{ data: string; mimeType: string }>();
  const ref = useRef<HTMLAudioElement>(null);
  const failed = unavailable?.data === data && unavailable.mimeType === mimeType;
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    let current = true;
    let objectUrl: string | undefined;
    void mcpSourceAudioBlob(data, mimeType).then(blob => {
      if (current) element.src = objectUrl = URL.createObjectURL(blob);
    }).catch(() => { if (current) setUnavailable({ data, mimeType }); });
    return () => {
      current = false;
      if (objectUrl !== undefined) {
        if (element.getAttribute("src") === objectUrl) {
          element.removeAttribute("src");
          element.load();
        }
        URL.revokeObjectURL(objectUrl);
      }
    };
  }, [data, failed, mimeType]);
  return failed ? <span>{t("音频不可用")}</span>
    : <audio ref={ref} className="mc-conversation-source-audio" controls preload="metadata"
      onError={() => setUnavailable({ data, mimeType })} />;
}

function SourceContentBlock({ block, recordId, index, conversationId }: {
  block: McpSourceContentBlock; recordId: string; index: number; conversationId: string;
}) {
  const { t } = useI18n();
  switch (block.type) {
    case "image": {
      const src = `data:${block.mimeType};base64,${block.data}`;
      const alt = t("工具返回的图像");
      return <div className="mc-conversation-source-block">
        <ImageViewContextMenu getItems={() => getGeneratedImageContextMenuItems({
          conversationId, t, image: { src, alt, filename: alt },
          onOpenInNewTab: () => openLocalFilePreview({ id: `${recordId}:${index}`, name: alt, conversationId,
            mediaType: block.mimeType, kind: "image", url: src }),
        })}><img className="mc-conversation-source-image" alt={alt} src={src} tabIndex={0} /></ImageViewContextMenu>
        <AnnotationLine annotations={block.annotations} />
      </div>;
    }
    case "audio": return <div className="mc-conversation-source-block">
      <SourceAudio data={block.data} mimeType={block.mimeType} />
      <AnnotationLine annotations={block.annotations} />
    </div>;
    case "resource_link": return <div className="mc-conversation-source-block">
      <div className="mc-conversation-source-resource-read">{t("读取 {v0}", { v0: block.title ?? block.name ?? block.uri })}</div>
      <AnnotationLine annotations={block.annotations} />
    </div>;
    case "embedded_resource": {
      const resource = block.resource;
      const content = resource.text ?? resource.blob ?? "";
      const annotations = mcpSourceAnnotationsText(resource.annotations);
      return <div className="mc-conversation-source-block mc-conversation-source-embedded-resource">
        <div><span>{t("URI")}</span><span>{resource.uri}</span></div>
        {resource.mimeType !== undefined && <div><span>{t("MIME 类型")}</span><span>{resource.mimeType}</span></div>}
        {annotations !== null && <div><span>{t("注释")}</span><span>{annotations}</span></div>}
        {content && <div className="mc-conversation-source-embedded-content"><span>{t("内容")}</span>
          <pre className="mc-conversation-source-block-pre">{content}</pre></div>}
      </div>;
    }
    case "unknown": return <pre className="mc-conversation-source-block-pre">{mcpJsonPayload(block.raw)}</pre>;
    case "text": {
      const annotations = mcpSourceAnnotationsText(block.annotations);
      const content = annotations === null ? block.text : block.text + "\n" + t("注释：{v0}", { v0: annotations });
      return <SourceCodeSnippet content={content} language="plaintext" />;
    }
  }
}

function RawOutputDialog({ record, triggerRef, onClose }: {
  record: ToolCallRecord; triggerRef: RefObject<HTMLButtonElement>; onClose: () => void;
}) {
  const { t } = useI18n();
  const titleId = useId();
  const ref = useFocusTrap(true, triggerRef);
  useWorkbenchFocusGuard(true);
  useEscapeKey(onClose, true, ref);
  const title = t("原始 {v0}.{v1} 工具调用输出", { v0: record.mcpSource!.server, v1: record.mcpSource!.tool });
  return createPortal(<div className="mc-conversation-source-raw-backdrop" onPointerDown={event => {
    if (event.target === event.currentTarget) onClose();
  }}>
    <div className="mc-conversation-source-raw-dialog" role="dialog" aria-modal="true" aria-labelledby={titleId} ref={ref} tabIndex={-1}>
      <button type="button" className="mc-conversation-source-raw-close" aria-label={t("关闭对话框")} onClick={onClose}>
        <ResourceRawCloseIcon size={14} aria-hidden="true" />
      </button>
      <div className="mc-conversation-source-raw-body">
        <div className="mc-conversation-source-raw-section"><h2 id={titleId}>{title}</h2></div>
        <div className="mc-conversation-source-raw-section"><SourceCodeSnippet language="json" content={mcpSourceRawPayload(record)} copy /></div>
      </div>
    </div>
  </div>, document.body);
}

/** WGuh → BGqp renders ordinary MCP content, independent of flattened logs. */
export function McpSourceCallDetails({ record, conversationId, variant = "sources" }: {
  record: ToolCallRecord; conversationId: string; variant?: "sources" | "transcript";
}) {
  const { t, locale } = useI18n();
  const isEn = locale === "en-US";
  const [rawOpen, setRawOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const { blocks, structuredJson } = record.mcpResult
    ? (variant === "transcript" ? mcpTranscriptResultDisplay : mcpSourceResultDisplay)(record.mcpResult)
    : { blocks: [], structuredJson: null };
  const webMcpCalls = mcpCallWebMcpCalls(record);
  const errors = variant === "transcript" ? mcpCallErrorEvidence(record) : [];
  const completed = isTerminalToolCallStatus(record.status);
  const showRaw = variant === "sources" || completed || record.mcpResult !== undefined;
  const rawLabel = t("显示原始工具调用输出");
  return <div className="mc-conversation-source-mcp" data-call-id={record.id} data-result-variant={variant}>
    {webMcpCalls.length > 0 && (
      <div className="mc-conversation-source-webmcp" data-testid="webmcp-calls-summary">
        <div className="mc-conversation-source-webmcp-heading" style={{ fontSize: "var(--text-xs)", color: "var(--text-muted)", marginBottom: 4 }}>
          {isEn ? `WebMCP calls (${webMcpCalls.length})` : `WebMCP 调用 (${webMcpCalls.length})`}
        </div>
        {webMcpCalls.map((call, index) => (
          <details key={`webmcp-${index}-${call.kind}-${call.name ?? ""}`} className="mc-conversation-source-webmcp-item" style={{ marginBottom: 4 }}>
            <summary style={{ cursor: "pointer", fontSize: "var(--text-xs)", display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
              <span>{call.kind === "listTools" ? (isEn ? "List tools" : "列出工具") : (call.title || call.name || (isEn ? "Invoke tool" : "调用工具"))}</span>
              {call.sourceHostname && <span style={{ color: "var(--text-muted)" }}>· {call.sourceHostname}</span>}
              {call.readOnlyHint && <span style={{ color: "var(--text-muted)" }}>({isEn ? "read-only" : "只读"})</span>}
            </summary>
            {call.inputJson && (
              <div style={{ marginTop: 4 }}>
                <div style={{ fontSize: "var(--text-xs)", color: "var(--text-muted)" }}>
                  {isEn ? "Input" : "输入"}{call.inputTruncated ? (isEn ? " (truncated)" : "（已截断）") : ""}
                </div>
                <SourceCodeSnippet content={call.inputJson} language="json" />
              </div>
            )}
            {call.outputJson && (
              <div style={{ marginTop: 4 }}>
                <div style={{ fontSize: "var(--text-xs)", color: "var(--text-muted)" }}>
                  {isEn ? "Output" : "输出"}{call.outputTruncated ? (isEn ? " (truncated)" : "（已截断）") : ""}
                </div>
                <SourceCodeSnippet content={call.outputJson} language="json" />
              </div>
            )}
          </details>
        ))}
      </div>
    )}
    {blocks.length > 0 && <div className="mc-conversation-source-blocks">{blocks.map((block, index) =>
      <SourceContentBlock key={index} block={block} recordId={record.id} index={index} conversationId={conversationId} />)}</div>}
    {errors.map((error, index) => <SourceCodeSnippet key={index} content={error} language="plaintext" />)}
    {blocks.length === 0 && structuredJson === null && errors.length === 0 && webMcpCalls.length === 0 && (variant === "sources" || completed)
      && <p className="mc-conversation-source-empty">{t("工具未返回内容")}</p>}
    {structuredJson !== null && <SourceCodeSnippet content={structuredJson} language="json" />}
    {showRaw && <button type="button" className="mc-conversation-source-raw-trigger" aria-label={rawLabel} title={rawLabel} ref={triggerRef}
      aria-haspopup="dialog" onClick={event => { event.currentTarget.focus(); setRawOpen(true); }}>
      <ResourceRawOutputIcon size={12} aria-hidden="true" />
    </button>}
    {rawOpen && <RawOutputDialog record={record} triggerRef={triggerRef} onClose={() => setRawOpen(false)} />}
  </div>;
}
