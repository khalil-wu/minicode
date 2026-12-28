import { translateApp } from "../i18n";
import { ApiError, apiBase, authHeaders, errorMessageFromResponseText, fetchWithTimeout } from "../protocol/api";
import type { ConversationRecordPayload } from "../protocol/conversation-types";
import type { ChatMessage, ContentBlock, ConversationHistoryPage } from "../stores/types";
import { hydrateMessages, normalizeContentBlocks } from "./transcript-hydration";

export interface ConversationHistoryOwner {
  id: string;
  sessionId: string;
  messages: ChatMessage[];
  historyPage?: ConversationHistoryPage;
  messageCount?: number;
}

async function readHistory(url: URL, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const response = await fetchWithTimeout(url, { headers: authHeaders(), signal });
  if (!response.ok) throw new ApiError(response.status, errorMessageFromResponseText(await response.text(), response.statusText));
  const data = await response.json();
  signal?.throwIfAborted();
  return data;
}

/** Read the captured owner's complete history without changing its live reader. */
export async function loadCompleteConversationMessages(
  owner: ConversationHistoryOwner,
  options?: { signal?: AbortSignal; afterMessageIndex?: number },
): Promise<ChatMessage[]> {
  const { id, sessionId, messageCount } = owner;
  const signal = options?.signal;
  signal?.throwIfAborted();
  const historyPage = owner.historyPage;
  let messages = [...owner.messages];
  let before = historyPage?.hasMore ? historyPage.beforeMessageId : "";
  const readPage = async (cursor: string) => {
    const url = new URL(`${apiBase()}/api/conversations/${encodeURIComponent(id)}/messages`);
    url.searchParams.set("session_id", sessionId);
    url.searchParams.set("before_message_id", cursor);
    url.searchParams.set("limit", "200");
    const data = await readHistory(url, signal);
    if (data.conversation_id && data.conversation_id !== id) throw new Error("Unexpected conversation history owner");
    return data as Required<Pick<ConversationRecordPayload, "transcript" | "transcript_page">>;
  };
  if (!historyPage && (options?.afterMessageIndex !== undefined || (messageCount ?? 0) > messages.length)) {
    let page = await readPage("");
    if (options?.afterMessageIndex !== undefined) {
      // Attached forks include the parent's transcript. Slice the raw transcript
      // before hydration combines adjacent rows or filters internal records.
      const total = page.transcript_page.total_messages;
      if (!Number.isSafeInteger(total) || total < 0) throw new Error(translateApp("historyPagination.loadFailed"));
      const count = Math.max(0, total - options.afterMessageIndex - 1);
      const cursors = new Set<string>();
      let rows = page.transcript;
      while (rows.length < count) {
        const { has_more, before_message_id: cursor } = page.transcript_page;
        if (!has_more || !cursor || !page.transcript.length) throw new Error(translateApp("historyPagination.loadFailed"));
        cursors.add(cursor);
        page = await readPage(cursor);
        // A repeated page can fill the requested count with duplicate rows.
        if (cursors.has(page.transcript_page.before_message_id)) throw new Error(translateApp("historyPagination.loadFailed"));
        rows = [...page.transcript, ...rows];
      }
      messages = hydrateMessages(rows.slice(Math.max(0, rows.length - count)));
    } else {
      messages = hydrateMessages(page.transcript);
      before = page.transcript_page.has_more ? page.transcript_page.before_message_id : "";
    }
  }
  while (before) {
    const page = await readPage(before);
    messages = [...hydrateMessages(page.transcript), ...messages];
    before = page.transcript_page.has_more ? page.transcript_page.before_message_id : "";
  }
  const complete = await Promise.all(messages.map(async message => {
    let page = message.toolPage;
    if (!page?.remaining) return message;
    const blocks = new Map<number, ContentBlock>();
    const unpositioned: ContentBlock[] = [];
    for (const block of message.blocks ?? []) {
      if (block.transcriptIndex === undefined) unpositioned.push(block);
      else blocks.set(block.transcriptIndex, block);
    }
    while (page.remaining) {
      const url = new URL(`${apiBase()}/api/conversations/${encodeURIComponent(id)}/messages/${encodeURIComponent(message.id)}/tools`);
      url.searchParams.set("session_id", sessionId);
      url.searchParams.set("before", String(page.before));
      if (page.revision) url.searchParams.set("revision", page.revision);
      const earlier: { blocks: unknown[]; tool_page: typeof page } = await readHistory(url, signal);
      for (const block of normalizeContentBlocks(earlier.blocks) ?? []) blocks.set(block.transcriptIndex!, block);
      page = earlier.tool_page;
    }
    return { ...message, blocks: [...blocks].sort(([left], [right]) => left - right).map(([, block]) => block).concat(unpositioned), toolPage: page };
  }));
  signal?.throwIfAborted();
  return complete;
}
