import { getToolCallsFromMessage } from "../lib/content-blocks";
import { isWebFetchToolRecord, isWebSearchToolRecord, type ToolCallRecord } from "../lib/tool-call-reducer";
import { mcpResourceUrl } from "../protocol/mcp-tool-source";
import type { ChatMessage } from "../stores/types";
import type { ConversationResourceItem } from "./conversation-sources";

export interface ConversationSourceCall { key: string; messageId: string; record: ToolCallRecord }

/** Resolve only invocation references admitted by this resource's provenance. */
export function conversationSourceCalls(item: ConversationResourceItem, messages: ChatMessage[]): ConversationSourceCall[] {
  const byMessage = new Map(messages.map(message => [message.id,
    new Map(getToolCallsFromMessage(message).map(record => [record.id, record]))]));
  return [...item.references].reverse().flatMap(reference => {
    const record = reference.toolCallId ? byMessage.get(reference.messageId)?.get(reference.toolCallId) : undefined;
    return record ? [{ key: reference.messageId + ":" + record.id, messageId: reference.messageId, record }] : [];
  });
}

const urlKey = (value: string): string => {
  const url = mcpResourceUrl(value);
  if (!url) return "";
  url.hash = "";
  if (url.pathname.length > 1) url.pathname = url.pathname.replace(/\/$/u, "");
  return url.href;
};
export interface ConversationWebSearchDetails {
  queries: string[];
  queryCount: number;
  viewedLinks: Array<{ url: string; label: string }>;
}

/** The native search count includes repetitions; lists keep each actual query/link once. */
export function conversationWebSearchDetails(item: ConversationResourceItem, messages: ChatMessage[], sources: ConversationResourceItem[]): ConversationWebSearchDetails {
  const queries: string[] = [];
  let queryCount = 0;
  const viewed = new Map<string, { url: string; label: string }>();
  for (const { record } of conversationSourceCalls(item, messages)) {
    if (isWebSearchToolRecord(record)) {
      const values = Array.isArray(record.args.queries) && record.args.queries.length ? record.args.queries : [record.args.query];
      for (const value of values) {
        if (typeof value !== "string" || !value.trim()) continue;
        const query = value.trim();
        queryCount += 1;
        if (!queries.includes(query)) queries.push(query);
      }
    } else if (isWebFetchToolRecord(record)) {
      const value = record.sourceUrl || record.args.url;
      const url = mcpResourceUrl(value);
      if (!url) continue;
      const key = urlKey(url.href);
      const source = sources.find(source => source.url && urlKey(source.url) === key);
      if (!viewed.has(key)) viewed.set(key, { url: url.href, label: source?.label || url.hostname.replace(/^www\./i, "") + (url.pathname === "/" ? "" : url.pathname) });
    }
  }
  return { queries, queryCount, viewedLinks: [...viewed.values()] };
}

/** A plain fetched page belongs to Web search; explicit/shared resources retain their own row. */
export function conversationSourcesPresentation(items: ConversationResourceItem[], messages: ChatMessage[]): ConversationResourceItem[] {
  const search = items.find(item => item.kind === "web_search");
  if (!search) return items;
  const details = conversationWebSearchDetails(search, messages, items);
  const viewed = new Set(details.viewedLinks.map(link => urlKey(link.url)));
  const sources = items.filter(item => !(item.kind === "url" && !item.mcpSource && item.activities?.length === 1
    && item.activities[0] === "read" && viewed.has(urlKey(item.url!))));
  const external = new Set(sources.flatMap(item => item.kind === "url" && item.url ? [urlKey(item.url)] : []));
  return details.queryCount || details.viewedLinks.some(link => !external.has(urlKey(link.url)))
    ? sources : sources.filter(item => item.kind !== "web_search");
}

export function viewedLinksForSources(details: ConversationWebSearchDetails, sources: ConversationResourceItem[]) {
  const external = new Set(sources.flatMap(item => item.kind === "url" && item.url ? [urlKey(item.url)] : []));
  return details.viewedLinks.filter(link => !external.has(urlKey(link.url)));
}
