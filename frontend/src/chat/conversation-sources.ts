import type { Root, RootContent } from "mdast";
import type { ChatMessage, MessageContextRef } from "../stores/types";
import { getToolCallsFromMessage } from "../lib/content-blocks";
import { isWebFetchToolRecord, isWebSearchToolRecord } from "../lib/tool-call-reducer";
import { extractMarkdownReferences, fromMarkdown } from "../lib/markdown";
import { mediaTypeForPath } from "../lib/media-types";
import { workspaceFilePathComparisonKey, workspacePathComparisonKey } from "../lib/workspace-path";
import { isMcpToolSource, mcpResourceUrl, parseMcpResourceActivities, parseMcpToolSource,
  type McpToolSource, type McpSourceProvider, type McpResourceActivity } from "../protocol/mcp-tool-source";

export interface ConversationSource {
  id: string;
  label: string;
  url?: string;
  detail: string;
  messageId: string;
}
export interface ConversationResourceItem extends ConversationSource {
  kind: "image" | "document" | "file" | "folder" | "url" | "mcp" | "context" | "web_search";
  source: "attachment" | "workspace" | "artifact" | "url" | "mcp" | "context" | "web_search";
  conversationId?: string;
  turnId?: string;
  toolCallId?: string;
  artifactId?: string;
  docId?: string;
  path?: string;
  workspaceRoot?: string;
  mediaType?: string;
  previewUrl?: string;
  contextRef?: MessageContextRef;
  mcpSource?: McpToolSource;
  mcpAppId?: string;
  provider?: McpSourceProvider;
  activities?: Array<"provided" | McpResourceActivity>;
  references: Array<{ messageId: string; turnId?: string; toolCallId?: string }>;
}
export interface ConversationResourceGroups { sources: ConversationResourceItem[]; outputs: ConversationResourceItem[] }

const messageReferenceCache = new WeakMap<ChatMessage, ReturnType<typeof extractMarkdownReferences>>();
const messageReferences = (message: ChatMessage): ReturnType<typeof extractMarkdownReferences> => {
  let references = messageReferenceCache.get(message);
  if (!references) {
    references = extractMarkdownReferences(message.content);
    messageReferenceCache.set(message, references);
  }
  return references;
};
const providedUrlCache = new WeakMap<ChatMessage, Array<{ url: string; label: string }>>();
const providedUrls = (message: ChatMessage): Array<{ url: string; label: string }> => {
  let links = providedUrlCache.get(message);
  if (links) return links;
  links = [...messageReferences(message).links];
  if (/https?:/i.test(message.content)) {
    const pending: Array<Root | RootContent> = [fromMarkdown(message.content)];
    while (pending.length) {
      const node = pending.pop()!;
      if (node.type === "text") {
        for (const match of node.value.matchAll(/https?:\/\/[^\s<>"`]+/gi)) {
          const url = match[0].replace(/[.,;!?:]+$/, "").replace(/\)+$/, suffix => {
            const opens = (match[0].match(/\(/g) ?? []).length;
            const closes = (match[0].match(/\)/g) ?? []).length;
            return suffix.slice(Math.min(suffix.length, Math.max(0, closes - opens)));
          });
          links.push({ url, label: url });
        }
      }
      if ("children" in node) pending.push(...node.children);
    }
  }
  providedUrlCache.set(message, links);
  return links;
};
// Only live inline thumbnails travel with the inventory. Persisted previews
// rebuild their owner-scoped URL at the rendering boundary.
const sourceThumbnailUrl = (value: unknown): string => {
  const url = typeof value === "string" ? value.trim() : "";
  return /^(?:data:image\/(?:png|jpe?g|gif|webp|avif);base64,[a-z0-9+/=\s]+|blob:)/i.test(url) ? url : "";
};
const shortPath = (path: string): string => path.replace(/[\\/]+$/, "").split(/[\\/]/).at(-1) || path;
const canonicalUrl = (url: URL): string => {
  const canonical = new URL(url.href); canonical.hash = "";
  if (canonical.pathname.length > 1) canonical.pathname = canonical.pathname.replace(/\/$/u, "");
  return canonical.href;
};
const knownUrlIdentity = (url: URL): string | undefined => {
  const host = url.hostname;
  if (["docs.google.com", "sheets.google.com", "slides.google.com"].includes(host)) {
    const match = url.pathname.match(/^\/(document|spreadsheets|presentation)\/d\/(?:e\/)?([^/]+)/u);
    if (match) return `google:${match[1] === "spreadsheets" ? "spreadsheet" : match[1]}:${match[2]}`;
  }
  if (host === "drive.google.com") {
    const key = url.pathname.match(/^\/(?:file\/d|drive\/folders)\/([^/]+)/u)?.[1] || url.searchParams.get("id");
    if (key) return `google:drive:${key}`;
  }
  if (host === "notion.so" || host.endsWith(".notion.so") || host === "app.notion.com") {
    const key = Array.from(url.pathname.matchAll(/[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f-]{27}/giu)).at(-1)?.[0];
    if (key) return `notion:${key.replaceAll("-", "").toLowerCase()}`;
  }
  if (host === "linear.app") {
    const match = url.pathname.match(/^\/([^/]+)\/(issue|project|document)\/([^/]+)/u);
    if (match) return `linear:${match[1].toLowerCase()}:${match[2]}:${match[3].toLowerCase()}`;
  }
  if (host === "figma.com" || host.endsWith(".figma.com")) {
    const key = url.pathname.match(/^\/(?:board|design|file|make|proto|slides)\/([^/]+)/u)?.[1];
    if (key) return `figma:${key}`;
  }
  return undefined;
};
const completedTurn = (message: ChatMessage): boolean => message.role === "assistant" && !message.isStreaming
  && (message.terminalStatus === "completed" || (!message.terminalStatus && message.completedAt !== undefined));
const isAdmittedInput = (message: ChatMessage): boolean => message.role === "user"
  && !message.queueState && message.deliveryStatus !== "sending" && message.deliveryStatus !== "failed";
type Activity = "provided" | McpResourceActivity;
interface ResourceEntry {
  item: ConversationResourceItem;
  aliases: Set<string>;
  byTurn: Map<string, Set<Activity>>;
  explicitOutput: boolean;
  explicitInput: boolean;
  labelPriority: number;
  order: number;
}

/** Only producer-owned input, generation, delivery and resource activities classify a row. */
export function collectConversationResourceProvenance(
  messages: ChatMessage[], owner: { conversationId?: string; workspaceRoot?: string } = {},
): ConversationResourceGroups {
  const entries = new Set<ResourceEntry>(); const aliases = new Map<string, ResourceEntry>();
  const providersSeen = new Set<string>(); const fallbackOwners = new Map<string, ResourceEntry>();
  let order = 0;
  const upsert = (item: Omit<ConversationResourceItem, "references">, keys: string[], activities: Activity[], output = false, labelPriority = 0, input = false): ResourceEntry => {
    const matches = [...new Set(keys.flatMap(key => aliases.has(key) ? [aliases.get(key)!] : []))];
    let entry = matches[0];
    if (!entry) {
      entry = { item: { ...item, conversationId: owner.conversationId, references: [] }, aliases: new Set(),
        byTurn: new Map(), explicitOutput: output, explicitInput: input, labelPriority, order: ++order };
      entries.add(entry);
    }
    for (const other of matches.slice(1)) {
      for (const key of other.aliases) { entry.aliases.add(key); aliases.set(key, entry); }
      for (const [turn, facts] of other.byTurn) {
        const target = entry.byTurn.get(turn) ?? new Set<Activity>();
        for (const fact of facts) target.add(fact); entry.byTurn.set(turn, target);
      }
      for (const ref of other.item.references) {
        if (!entry.item.references.some(existingRef =>
          existingRef.messageId === ref.messageId
          && existingRef.turnId === ref.turnId
          && existingRef.toolCallId === ref.toolCallId)) {
          entry.item.references.push(ref);
        }
      }
      if (other.labelPriority > entry.labelPriority) {
        entry.item = { ...entry.item, ...other.item, references: entry.item.references };
        entry.labelPriority = other.labelPriority;
      }
      entry.explicitOutput ||= other.explicitOutput; entry.explicitInput ||= other.explicitInput; entries.delete(other);
    }
    for (const key of keys) { entry.aliases.add(key); aliases.set(key, entry); }
    if (labelPriority >= entry.labelPriority) {
      entry.item = { ...entry.item, ...item, references: entry.item.references };
      entry.labelPriority = labelPriority;
    } else {
      entry.item = { ...item, ...entry.item, messageId: item.messageId, turnId: item.turnId,
        toolCallId: item.toolCallId ?? entry.item.toolCallId, url: item.url ?? entry.item.url,
        mcpSource: item.mcpSource ?? entry.item.mcpSource, mcpAppId: item.mcpAppId ?? entry.item.mcpAppId,
        mediaType: item.mediaType ?? entry.item.mediaType, references: entry.item.references };
    }
    entry.explicitOutput ||= output; entry.explicitInput ||= input; entry.order = ++order;
    const turn = item.turnId ?? item.messageId; const facts = entry.byTurn.get(turn) ?? new Set<Activity>();
    for (const fact of activities) facts.add(fact); entry.byTurn.set(turn, facts);
    const reference = { messageId: item.messageId, turnId: item.turnId, toolCallId: item.toolCallId };
    if (!entry.item.references.some(ref => ref.messageId === reference.messageId && ref.turnId === reference.turnId && ref.toolCallId === reference.toolCallId)) entry.item.references.push(reference);
    return entry;
  };
  const urlItem = (message: ChatMessage, rawUrl: string, label: string | undefined, activities: Activity[], details: Partial<ConversationResourceItem> = {}, providerResourceId?: string): ResourceEntry | undefined => {
    const url = mcpResourceUrl(rawUrl); if (!url) return undefined;
    const canonical = canonicalUrl(url); const key = `source:${canonical}`;
    const knownKey = knownUrlIdentity(url);
    const scope = details.mcpSource?.plugin_id || (details.mcpSource ? `mcp-server:${details.mcpSource.server}` : undefined);
    const providerKey = providerResourceId && scope ? `provider:${scope}:${providerResourceId}` : undefined;
    const host = url.hostname.replace(/^www\./i, "");
    const displayLabel = label?.trim();
    return upsert({ id: knownKey || providerKey || key, kind: "url", source: "url", url: url.href,
      label: displayLabel && displayLabel !== rawUrl ? displayLabel : `${host}${url.pathname === "/" ? "" : url.pathname}`,
      detail: host, messageId: message.id, turnId: message.turnId, ...details },
    [key, ...knownKey ? [knownKey] : [], ...providerKey ? [providerKey] : []], activities, false, displayLabel && displayLabel !== rawUrl ? details.mcpSource ? 2 : 1 : 0);
  };
  for (const message of messages) {
    if (isAdmittedInput(message)) {
      for (const attachment of message.attachmentRefs ?? []) {
        const key = `attachment:${owner.conversationId || ""}:${attachment.artifactId || attachment.docId || attachment.id}`;
        upsert({ id: key, label: attachment.name || "附件", kind: attachment.kind, source: "attachment", detail: "用户提供",
          messageId: message.id, turnId: message.turnId, artifactId: attachment.artifactId, docId: attachment.docId,
          mediaType: attachment.mediaType, previewUrl: sourceThumbnailUrl(attachment.dataUrl) }, [key], ["provided"], false, 1);
      }
      for (const ref of message.contextRefs ?? []) {
        if (ref.kind === "url" || ref.kind === "browser_annotation") {
          urlItem(message, ref.kind === "browser_annotation" && "url" in ref ? ref.url : ref.path, ref.name, ["provided"], { contextRef: ref });
        } else {
          const workspaceRoot = "workspaceRoot" in ref ? ref.workspaceRoot : owner.workspaceRoot;
          const key = `context:${ref.kind}:${workspacePathComparisonKey(workspaceRoot)}:${workspaceFilePathComparisonKey(ref.path || ref.name, workspaceRoot)}:${"range" in ref ? JSON.stringify(ref.range ?? null) : ""}`;
          const range = "range" in ref ? ref.range : undefined;
          const lastLine = range && range.endLineNumber > range.startLineNumber && range.endColumn === 1 ? range.endLineNumber - 1 : range?.endLineNumber;
          const label = `${ref.name}${range ? `:${range.startLineNumber}${lastLine !== range.startLineNumber ? `–${lastLine}` : ""}` : ""}`;
          upsert({ id: key, label, kind: ref.kind === "file" || ref.kind === "folder" ? ref.kind : "context",
            source: ref.kind === "file" || ref.kind === "folder" ? "workspace" : "context", detail: ref.path || ref.name,
            messageId: message.id, turnId: message.turnId, path: ref.path, workspaceRoot, contextRef: ref }, [key], ["provided"], false, 1);
        }
      }
      for (const link of providedUrls(message)) urlItem(message, link.url, link.label, ["provided"]);
    }
    if (message.role !== "assistant") continue;
    const references = messageReferences(message);
    const labels = new Map(references.links.map(link => [link.url, link.label]));
    const records = getToolCallsFromMessage(message);
    for (const record of records) {
      if ((record.status === "success" || record.status === "partial") && (isWebSearchToolRecord(record)
        || (isWebFetchToolRecord(record) && record.evidenceType === "fetched" && record.extractionStatus !== "failed"))) {
        upsert({ id: "web-search", label: "网页搜索", kind: "web_search", source: "web_search", detail: "",
          messageId: message.id, turnId: record.turnId || message.turnId, toolCallId: record.id }, ["web-search"], [], false, 1, true);
      }
      if ((record.status === "success" || record.status === "partial") && record.evidenceType === "fetched" && record.extractionStatus !== "failed") {
        const url = String(record.sourceUrl || record.args.url || record.args.source_url || "");
        urlItem(message, url, labels.get(url), ["read"], { toolCallId: record.id, turnId: record.turnId || message.turnId,
          detail: `${mcpResourceUrl(url)?.hostname.replace(/^www\./i, "") || ""}${record.status === "partial" || record.extractionStatus === "partial" ? " · 内容不完整" : ""}` });
      }
      if (record.status === "success" && isMcpToolSource(record.mcpSource)) {
        const source = record.mcpSource; const base = `mcp:${source.plugin_id || `mcp-server:${source.server}`}`;
        const providers = parseMcpToolSource(source.result_meta);
        if (providers.status === "valid" && providers.value.length) providersSeen.add(base);
        const visibleProviders = providers.status === "valid" ? providers.value : [undefined];
        for (const provider of visibleProviders) {
          const key = provider ? `${base}:provider:${provider.id}:${provider.accessMode || ""}` : base;
          const entry = upsert({ id: key, label: provider?.title || source.server, kind: "mcp", source: "mcp",
            detail: `${source.server}.${source.tool}`, messageId: message.id, turnId: record.turnId || message.turnId,
            toolCallId: record.id, mcpSource: source, provider, mcpAppId: record.mcpApp?.id }, [key], [], false, 2, true);
          if (!provider) fallbackOwners.set(base, entry);
        }
        const resources = parseMcpResourceActivities(source.result_meta);
        if (resources.status === "valid") for (const resource of resources.value) urlItem(message, resource.url, resource.title, resource.activities,
          { mcpSource: source, toolCallId: record.id, turnId: record.turnId || message.turnId, mediaType: resource.mimeType }, resource.id);
      }
      if (completedTurn(message) && record.status === "success") for (const file of record.outputFiles ?? []) {
        if (file.purpose !== "output") continue;
        const workspaceRoot = owner.workspaceRoot; const pathKey = workspaceFilePathComparisonKey(file.path, workspaceRoot);
        if (!pathKey) continue; const key = `workspace:${workspacePathComparisonKey(workspaceRoot)}:${pathKey}`;
        upsert({ id: key, label: shortPath(file.path), kind: file.isImage ? "image" : "file", source: "workspace",
          detail: file.path, messageId: message.id, turnId: record.turnId || message.turnId, toolCallId: record.id,
          path: file.path, workspaceRoot, mediaType: file.mimeType || mediaTypeForPath(file.path) }, [key], [], true, 1);
      }
    }
    // Citations can describe an already accepted input/read. Answer links and
    // citations alone never create a source row.
    for (const citation of message.citations ?? []) {
      const rawUrl = citation.url || citation.source; const url = mcpResourceUrl(rawUrl); if (!url) continue;
      const knownKey = knownUrlIdentity(url);
      const existing = aliases.get(`source:${canonicalUrl(url)}`) ?? (knownKey ? aliases.get(knownKey) : undefined);
      if (!existing) continue;
      const label = citation.title || labels.get(rawUrl) || citation.label;
      if (label) { existing.item.label = label; existing.labelPriority = 2; }
    }
    for (const artifact of message.artifacts ?? []) {
      const generated = artifact.source === "image_generation";
      const delivered = completedTurn(message) && artifact.source === "tool" && artifact.operation === "share_artifact";
      if ((!generated && !delivered) || !artifact.artifactId) continue;
      const key = `artifact:${owner.conversationId || ""}:${artifact.artifactId}`;
      upsert({ id: key, label: artifact.summary || (generated ? "生成图片" : "生成文件"), kind: artifact.kind === "image" ? "image" : "file",
        source: "artifact", detail: artifact.mediaType || "", messageId: message.id, turnId: message.turnId,
        toolCallId: artifact.toolCallId, artifactId: artifact.artifactId, mediaType: artifact.mediaType, previewUrl: sourceThumbnailUrl(artifact.url) }, [key], [], true, 1);
    }
    if (completedTurn(message)) for (const file of message.replyAttachments ?? []) {
      if (file.purpose === "tool_result") continue;
      const matchingFiles = records.flatMap(record => (record.outputFiles ?? []).filter(candidate => workspaceFilePathComparisonKey(candidate.path, owner.workspaceRoot) === workspaceFilePathComparisonKey(file.path, owner.workspaceRoot)));
      if (file.purpose !== "output" && (matchingFiles.length > 0 && !matchingFiles.some(candidate => candidate.purpose === "output") || (message.toolPage?.remaining ?? 0) > 0)) continue;
      const workspaceRoot = owner.workspaceRoot; const pathKey = workspaceFilePathComparisonKey(file.path, workspaceRoot);
      if (!pathKey) continue; const key = `workspace:${workspacePathComparisonKey(workspaceRoot)}:${pathKey}`;
      upsert({ id: key, label: shortPath(file.path), kind: file.isImage ? "image" : "file", source: "workspace",
        detail: file.path, messageId: message.id, turnId: message.turnId, path: file.path, workspaceRoot,
        mediaType: mediaTypeForPath(file.path) }, [key], [], true, 0);
    }
  }
  for (const base of providersSeen) { const fallback = fallbackOwners.get(base); if (fallback) entries.delete(fallback); }
  const all = [...entries].sort((left, right) => right.order - left.order);
  const sources: ConversationResourceItem[] = []; const outputs: ConversationResourceItem[] = [];
  for (const entry of all) {
    const activities = new Set<Activity>(); let input = false;
    for (const facts of entry.byTurn.values()) {
      for (const fact of facts) activities.add(fact);
      if (facts.has("provided") || (facts.has("read") && !facts.has("created"))) input = true;
    }
    const item = { ...entry.item, activities: [...activities] };
    if (input || entry.explicitInput) sources.push(item);
    if (entry.explicitOutput || activities.has("created") || activities.has("updated")) outputs.push(item);
  }
  return { sources, outputs };
}

/** Existing source views share the URL/MCP portion of the complete provenance inventory. */
export function collectConversationSources(messages: ChatMessage[]): ConversationSource[] {
  return collectConversationResourceProvenance(messages).sources.filter(item => item.kind === "url" || item.kind === "mcp")
    .map(({ id, label, url, detail, messageId }) => ({ id, label, url, detail, messageId }));
}
const markdownSourceLabelKey = (message: ChatMessage): string => {
  const references = messageReferences(message);
  return `${JSON.stringify(message.role === "user" ? providedUrls(message) : references.links)}\u0000${[...references.citationIndexes].join(",")}`;
};
const contextInputKeyCache = new WeakMap<ChatMessage, string>();
const fieldIdentities = new WeakMap<object, number>(); let nextFieldIdentity = 0;
const identityOf = (value: object | null | undefined): number => {
  if (!value) return 0; let identity = fieldIdentities.get(value);
  if (identity === undefined) { identity = ++nextFieldIdentity; fieldIdentities.set(value, identity); }
  return identity;
};
/** Immutable-message cache includes every input, activity and delivery owner. */
export const chatContextInputKey = (message: ChatMessage): string => {
  const cached = contextInputKeyCache.get(message); if (cached !== undefined) return cached;
  const key = JSON.stringify([message.id, message.role, message.terminalStatus, message.completedAt,
    message.queueState, message.deliveryStatus, message.isStreaming ? "" : markdownSourceLabelKey(message),
    identityOf(message.contextRefs), identityOf(message.citations), identityOf(message.attachmentRefs),
    identityOf(message.replyAttachments), identityOf(message.artifacts), identityOf(message.toolPage), getToolCallsFromMessage(message).map(identityOf)]);
  contextInputKeyCache.set(message, key); return key;
};
export const chatContextInputsKey = (messages: ChatMessage[]): string => messages.map(chatContextInputKey).join("");
