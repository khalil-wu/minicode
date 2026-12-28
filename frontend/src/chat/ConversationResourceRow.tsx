import { useMemo, useState, type MouseEvent as ReactMouseEvent } from "react";
import { BrandIcon } from "../components/BrandIcon";
import { getWebSocket } from "../hooks/useWebSocket";
import { useI18n } from "../i18n";
import { artifactResourceUrl } from "../lib/artifact-resource";
import { Folder, Plugin } from "../lib/codex-source-icons";
import { ResourceImageIcon, ResourceProvidedLinkIcon, ResourceToolIcon, ResourceWebSearchIcon } from "../lib/conversation-resource-icons";
import { OpenFile } from "../lib/file-source-icons";
import { PowerPointResourceIcon } from "../lib/output-file-source-icons";
import { conversationBrowserRawUrl } from "../protocol/conversation-browser";
import { fileWorkspaceOwner, workspaceFileAbsolutePath } from "../protocol/file-workspace";
import { workspaceRequestPath } from "../protocol/workspace-request-path";
import { isDesktop } from "../desktop/runtime";
import { useAppStore } from "../stores";
import type { ConversationResourceItem } from "./conversation-sources";
import { openContextReference } from "./context-reference-actions";
import { openArtifactPreview, openAttachmentPreview, openWorkspaceFilePreview } from "./open-attachment-preview";
import { openWebLinkFromClick } from "../lib/open-preferred-target";
import { openMcpAppPanel, useMcpAppSurfaces } from "./mcp-apps/app-surfaces";

function fileArtwork(item: ConversationResourceItem) {
  if (item.kind === "image") return <ResourceImageIcon size={18} aria-hidden="true" />;
  if (item.kind === "folder") return <Folder size={18} aria-hidden="true" />;
  if (item.contextRef?.kind === "plugin") return <Plugin size={18} aria-hidden="true" />;
  if (/\.pptx?$/i.test(item.path || item.label) || item.mediaType?.includes("presentation")) return <PowerPointResourceIcon size={18} aria-hidden="true" />;
  return <OpenFile size={18} aria-hidden="true" />;
}

export function ConversationResourceArtwork({ item }: { item: ConversationResourceItem }) {
  const theme = useAppStore(state => state.resolvedTheme);
  const isConnected = useAppStore(state => state.isConnected);
  const conversations = useAppStore(state => state.conversations);
  const workingDirectory = useAppStore(state => state.workingDirectory);
  const sessionId = isConnected ? getWebSocket()?.sessionId || "" : "";
  const [failedUrl, setFailedUrl] = useState("");
  const imageUrl = useMemo(() => {
    if (item.kind !== "image") return "";
    if (item.source === "attachment" || item.source === "artifact") return artifactResourceUrl({
      artifactId: item.artifactId || "", conversationId: item.conversationId || "", sessionId,
      source: item.source, originalUrl: item.previewUrl, isConnected,
    });
    if (item.source === "workspace" && item.path && item.conversationId && item.workspaceRoot && sessionId) {
      const owner = fileWorkspaceOwner(
        { conversations, workingDirectory },
        item.conversationId,
        item.workspaceRoot,
      );
      const path = workspaceRequestPath(workspaceFileAbsolutePath({ ...owner, browserRoot: item.workspaceRoot }, item.path), owner.browserRoot);
      return conversationBrowserRawUrl({ conversationId: item.conversationId, executionCwd: owner.executionCwd, environmentId: owner.environmentId }, path);
    }
    return item.previewUrl || "";
  }, [conversations, isConnected, item, sessionId, workingDirectory]);
  if (item.kind === "image" && imageUrl && failedUrl !== imageUrl) return <img className="mc-conversation-resource-thumbnail"
    src={imageUrl} alt={item.label} onError={() => setFailedUrl(imageUrl)} />;
  if (item.kind === "mcp") {
    const icons = item.provider?.icons;
    const iconUrl = icons?.find(icon => icon.theme === theme)?.src || icons?.find(icon => icon.theme === undefined)?.src || icons?.find(icon => icon.theme !== theme)?.src;
    return <BrandIcon value={item.label} iconUrl={iconUrl} inferBrand={false} size={18}
      fallbackIcon={<ResourceToolIcon size={18} aria-hidden="true" />} />;
  }
  if (item.kind === "web_search") return <ResourceWebSearchIcon size={18} aria-hidden="true" />;
  if (item.kind === "url") {
    if (item.activities?.includes("provided")) return <ResourceProvidedLinkIcon size={18} aria-hidden="true" />;
    if (item.mediaType?.includes("presentation")) return <PowerPointResourceIcon size={18} aria-hidden="true" />;
    return <BrandIcon value={item.label} websiteUrl={item.url} inferBrand={false} fallback="web" size={18}
      fallbackIcon={<ResourceWebSearchIcon size={18} aria-hidden="true" />} />;
  }
  return fileArtwork(item);
}

function resourceOpen(item: ConversationResourceItem, registeredMcpApp: boolean): ((event: ReactMouseEvent<HTMLButtonElement>) => void) | undefined {
  if (item.kind === "mcp") return registeredMcpApp && item.mcpAppId ? () => openMcpAppPanel(item.mcpAppId!) : undefined;
  if (item.kind === "url" && item.url) return (event) => item.contextRef?.kind === "browser_annotation"
    ? openContextReference(item.contextRef, item.conversationId, event)
    : openWebLinkFromClick(item.url!, event, item.conversationId);
  if (item.kind === "folder") return item.contextRef?.kind === "folder" && isDesktop()
    ? () => openContextReference(item.contextRef!, item.conversationId) : undefined;
  if (item.source === "workspace" && item.path && item.workspaceRoot) return () => {
    const range = item.contextRef?.kind === "file" ? item.contextRef.range : undefined;
    openWorkspaceFilePreview({ path: item.path!, name: item.label, mediaType: item.mediaType, kind: item.kind,
      workspaceRoot: item.workspaceRoot, pathRoot: item.workspaceRoot, conversationId: item.conversationId || null,
      fileOwner: fileWorkspaceOwner(useAppStore.getState(), item.conversationId || null, item.workspaceRoot),
      line: range?.startLineNumber, column: range?.startColumn, endLine: range?.endLineNumber, endColumn: range?.endColumn });
  };
  if (item.artifactId && item.conversationId) {
    const target = { artifactId: item.artifactId, name: item.label, mediaType: item.mediaType, kind: item.kind, conversationId: item.conversationId };
    if (item.source === "artifact") return () => { openArtifactPreview({ ...target, summary: item.label }); };
    if (item.source === "attachment") return () => { openAttachmentPreview(target); };
  }
  return undefined;
}

export function ConversationResourceRow({ item, output = false, details = false }: {
  item: ConversationResourceItem; output?: boolean; details?: boolean;
}) {
  const { t: tr, locale } = useI18n();
  const isEn = locale === "en-US";
  const registeredMcpApp = useMcpAppSurfaces(state => Boolean(item.mcpAppId && state.entries.some(entry =>
    entry.app.id === item.mcpAppId && entry.conversationId === item.conversationId)));
  const onOpen = resourceOpen(item, registeredMcpApp);
  const label = item.kind === "web_search" ? tr("网页搜索") : output && item.kind === "image" && item.source === "artifact" ? tr("生成的图像") : item.label;
  const accessibleLabel = details
    ? label
    : item.kind === "url"
      ? tr("打开来源：{v0}", { v0: item.label })
      : item.kind === "mcp"
        ? (isEn ? `Open MCP tool: ${item.label}` : `打开工具：${item.label}`)
        : item.kind === "web_search"
          ? label
          : item.kind === "folder"
            ? (isEn ? `Open folder: ${item.label}` : `查看文件夹：${item.label}`)
            : tr("查看{v0}：{v1}{v2}", { v0: output ? tr("生成文件") : tr("附件"), v1: item.label, v2: "" });
  const meta = item.kind === "mcp" ? item.provider?.delayMinutes ? tr("延迟 {v0} 分钟", { v0: item.provider.delayMinutes }) : undefined
    : item.kind === "url" ? item.activities?.includes("provided") ? undefined : item.url : item.path || item.label;
  const className = details ? "mc-conversation-source-detail-heading" : "mc-chat-context-source";
  const contents = <><span className="mc-conversation-resource-leading" data-provided-url={item.kind === "url" && item.activities?.includes("provided") ? "true" : undefined}>
    <ConversationResourceArtwork item={item} /></span>
    <span className={details ? "mc-conversation-source-detail-label" : "mc-chat-context-source-content"}>
      <span>{label}</span>{details && meta && <small>{meta}</small>}
    </span></>;
  return onOpen ? <button type="button" className={className} data-tone={output ? "default" : "muted"}
    aria-label={accessibleLabel} title={item.path || item.url || item.label} onClick={onOpen}
    onAuxClick={item.kind === "url" && item.url ? (event => { if (event.button === 1) onOpen(event); }) : undefined}>{contents}</button>
    : <div className={className} data-tone={output ? "default" : "muted"} title={item.path || item.detail || item.label}>{contents}</div>;
}
