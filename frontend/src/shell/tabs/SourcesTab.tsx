import { useState, type ReactNode } from "react";
import { useProcessDisclosure } from "../../agent-loop/components/useProcessDisclosure";
import { ConversationResourceRow } from "../../chat/ConversationResourceRow";
import { conversationSourceCalls, conversationWebSearchDetails, viewedLinksForSources } from "../../chat/conversation-source-details";
import type { ConversationResourceItem } from "../../chat/conversation-sources";
import { openWebLinkFromClick } from "../../lib/open-preferred-target";
import { useConversationResources } from "../../chat/useConversationResources";
import { ProcessDisclosureChevron } from "../../components/ProcessDisclosureChevron";
import { useI18n, type TranslationKey } from "../../i18n";
import { ResourceProvidedLinkIcon } from "../../lib/conversation-resource-icons";
import type { ChatMessage } from "../../stores/types";
import { McpSourceCallDetails } from "./sources/McpSourceCallDetails";
import "./SourcesTab.css";

const activityLabels: Record<NonNullable<ConversationResourceItem["activities"]>[number], TranslationKey> = {
  provided: "在对话中提供", read: "聊天期间读取", created: "聊天期间创建", updated: "聊天期间更新",
};

function SourceDisclosure({ summary, children, singleMcpCall = false, sourceKind }: {
  summary: ReactNode; children: ReactNode; singleMcpCall?: boolean; sourceKind?: "mcp";
}) {
  const [expanded, setExpanded] = useState(false);
  const disclosure = useProcessDisclosure(expanded);
  return <div className={`mc-conversation-source-call${singleMcpCall ? " mc-conversation-source-mcp-single" : ""}`} data-source-kind={sourceKind}>
    <button type="button" className="mc-conversation-source-call-disclosure" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>
      <span>{summary}</span><ProcessDisclosureChevron expanded={expanded} />
    </button>
    {disclosure.mounted && <div ref={disclosure.element} className="mc-conversation-source-call-body" aria-hidden={!expanded}>
      {children}
    </div>}
  </div>;
}

function McpSourceDetails({ item, messages, conversationId }: { item: ConversationResourceItem; messages: ChatMessage[]; conversationId: string }) {
  const { t: tr } = useI18n();
  const activities = new Map<string, ReturnType<typeof conversationSourceCalls>>();
  for (const call of conversationSourceCalls(item, messages)) {
    const name = call.record.mcpSource?.tool || call.record.name;
    const calls = activities.get(name) || [];
    calls.push(call); activities.set(name, calls);
  }
  return <ul className="mc-conversation-source-detail-list">{[...activities].map(([name, calls]) => <li key={name}>
    <SourceDisclosure sourceKind="mcp" singleMcpCall={calls.length === 1} summary={calls.length === 1 ? tr("{v0} 1 次", { v0: name }) : tr("{v0} {v1} 次", { v0: name, v1: calls.length })}>
      {calls.length === 1 ? <McpSourceCallDetails record={calls[0].record} conversationId={conversationId} />
        : <ul className="mc-conversation-source-call-list">{calls.map(call => <li key={call.key}>
          <McpSourceCallDetails record={call.record} conversationId={conversationId} />
        </li>)}</ul>}
    </SourceDisclosure>
  </li>)}</ul>;
}
function WebSearchDetails({ item, messages, sources, conversationId }: {
  item: ConversationResourceItem; messages: ChatMessage[]; sources: ConversationResourceItem[]; conversationId: string;
}) {
  const { t: tr } = useI18n();
  const details = conversationWebSearchDetails(item, messages, sources);
  const viewedLinks = viewedLinksForSources(details, sources);
  return <ul className="mc-conversation-source-detail-list">
    {details.queryCount > 0 && <li><SourceDisclosure summary={details.queryCount === 1 ? tr("搜索了 1 次") : tr("搜索了 {v0} 次", { v0: details.queryCount })}>
      <ul className="mc-conversation-source-query-list">{details.queries.map(query => <li key={query}>{query}</li>)}</ul>
    </SourceDisclosure></li>}
    {viewedLinks.length > 0 && <li><SourceDisclosure summary={viewedLinks.length === 1 ? tr("打开了 1 个网页") : tr("打开了 {v0} 个网页", { v0: viewedLinks.length })}>
      <ul className="mc-conversation-source-web-links">{viewedLinks.map(link => <li key={link.url}>
        <button type="button" title={link.url} className="mc-conversation-source-web-link"
          onClick={event => openWebLinkFromClick(link.url, event, conversationId)}
          onAuxClick={event => { if (event.button === 1) openWebLinkFromClick(link.url, event, conversationId); }}>
          <ResourceProvidedLinkIcon size={14} aria-hidden="true" /><span>{link.label}</span>
        </button>
      </li>)}</ul>
    </SourceDisclosure></li>}
  </ul>;
}

export function SourcesTab({ conversationId, active = true }: { conversationId: string; active?: boolean }) {
  const { t: tr } = useI18n();
  const { sources, messages } = useConversationResources(conversationId, active);
  return <div className="mc-conversation-sources-tab">
    <ul className="mc-conversation-sources-details" aria-label={tr("来源")}>
      {sources.map(item => <li className="mc-conversation-source-detail" key={item.id}>
        <ConversationResourceRow item={item} details />
        <div className="mc-conversation-source-detail-content">
          {item.kind === "mcp" ? <McpSourceDetails item={item} messages={messages} conversationId={conversationId} />
            : item.kind === "web_search" ? <WebSearchDetails item={item} messages={messages} sources={sources} conversationId={conversationId} />
              : item.kind === "url" ? <ul className="mc-conversation-source-detail-list">{item.activities?.map(activity => <li key={activity}>{tr(activityLabels[activity])}</li>)}</ul>
                : tr("附加到对话")}
        </div>
      </li>)}
    </ul>
  </div>;
}
