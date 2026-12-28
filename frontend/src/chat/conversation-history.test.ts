// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from "vitest";
import type { ChatMessage, ContentBlock } from "../stores/types";
import { loadCompleteConversationMessages, type ConversationHistoryOwner } from "./conversation-history";

const mocks = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock("../protocol/api", async load => ({ ...await load<typeof import("../protocol/api")>(),
  apiBase: () => "http://127.0.0.1:8000", fetchWithTimeout: mocks.fetch,
}));

const message = (id: string): ChatMessage => ({ id, role: "assistant", content: id, timestamp: 1, artifacts: [] });
const owner = (): ConversationHistoryOwner => ({ id: "owner/A", sessionId: "session-A", messages: [message("latest")],
  historyPage: { beforeMessageId: "latest", hasMore: true, loading: false },
});
const response = (payload: unknown) => ({ ok: true, json: async () => payload });
const page = (id: string, hasMore: boolean) => response({ transcript: [message(id)],
  transcript_page: { before_message_id: id, has_more: hasMore },
});
beforeEach(() => mocks.fetch.mockReset());

it("keeps the selected owner and initial reader while another chat replaces them during pagination", async () => {
  const original = owner();
  const initial = original.messages;
  const latest = initial[0];
  mocks.fetch.mockImplementationOnce(async () => {
    original.id = "owner-B";
    original.sessionId = "session-B";
    initial.push(message("newly-received"));
    original.messages = [message("other-chat")];
    original.historyPage = { beforeMessageId: "other-chat", hasMore: false, loading: true };
    original.messageCount = 99;
    return page("older", true);
  });
  mocks.fetch.mockResolvedValueOnce(page("first", false));
  const complete = await loadCompleteConversationMessages(original);
  expect(complete.map(item => item.id)).toEqual(["first", "older", "latest"]);
  expect(complete[2]).toBe(latest);
  expect(original.messages.map(item => item.id)).toEqual(["other-chat"]);
  const requests = mocks.fetch.mock.calls.map(([input]) => new URL(String(input)));
  expect(requests.map(url => url.pathname)).toEqual([
    "/api/conversations/owner%2FA/messages", "/api/conversations/owner%2FA/messages",
  ]);
  expect(requests.map(url => url.searchParams.get("session_id"))).toEqual(["session-A", "session-A"]);
  expect(requests.map(url => url.searchParams.get("before_message_id"))).toEqual(["latest", "older"]);
  expect(requests.map(url => url.searchParams.get("limit"))).toEqual(["200", "200"]);
});

it("recovers the persisted latest page when only messageCount reveals an incomplete reader", async () => {
  const original = owner();
  original.historyPage = undefined;
  original.messageCount = 3;
  mocks.fetch.mockResolvedValueOnce(response({ transcript: [message("latest-persisted"), message("final-persisted")],
    transcript_page: { before_message_id: "latest-persisted", has_more: true },
  }));
  mocks.fetch.mockResolvedValueOnce(page("first", false));
  const complete = await loadCompleteConversationMessages(original);
  expect(complete.map(item => item.id)).toEqual(["first", "latest-persisted", "final-persisted"]);
  expect(mocks.fetch.mock.calls.map(([input]) => new URL(String(input)).searchParams.get("before_message_id")))
    .toEqual(["", "latest-persisted"]);
  expect(original.messages.map(item => item.id)).toEqual(["latest"]);
  expect(original.historyPage).toBeUndefined();
});

const forkPage = (ids: string[], cursor: string, hasMore = true, total = 4) => response({
  transcript: ids.map(message), transcript_page: { total_messages: total, has_more: hasMore, before_message_id: cursor },
});

it.each([
  { reason: "repeated cursor", pages: [forkPage(["last"], "last")] },
  { reason: "cyclic cursor", pages: [forkPage(["middle"], "middle"), forkPage(["last"], "last")] },
  { reason: "empty page with a fresh cursor", pages: [forkPage([], "middle")] },
  { reason: "missing cursor", pages: [forkPage(["middle"], "")] },
  { reason: "premature end", pages: [forkPage(["middle"], "middle", false)] },
])("rejects attached history on $reason and restarts from the latest page", async ({ pages }) => {
  const original = { ...owner(), historyPage: undefined };
  const read = () => loadCompleteConversationMessages(original, { afterMessageIndex: 0 });
  const latest = forkPage(["last"], "last");
  mocks.fetch.mockResolvedValueOnce(latest);
  for (const item of pages) mocks.fetch.mockResolvedValueOnce(item);
  await expect(read()).rejects.toThrow(/无法加载更早历史|Couldn't load earlier messages/);
  expect(mocks.fetch).toHaveBeenCalledTimes(pages.length + 1);
  expect(original.messages).toEqual([message("latest")]);

  mocks.fetch.mockResolvedValueOnce(latest).mockResolvedValueOnce(forkPage(["parent", "first", "middle"], "parent", false));
  expect((await read()).map(item => item.id)).toEqual(["first", "middle", "last"]);
  expect(mocks.fetch.mock.calls.slice(-2).map(([url]) => new URL(url).searchParams.get("before_message_id"))).toEqual(["", "last"]);
});

it("does not expose parent history when an attached message count is invalid", async () => {
  mocks.fetch.mockResolvedValueOnce(forkPage(["parent"], "parent", false, -1));
  await expect(loadCompleteConversationMessages({ ...owner(), historyPage: undefined }, { afterMessageIndex: 0 }))
    .rejects.toThrow(/无法加载更早历史|Couldn't load earlier messages/);
});

it("merges every tool page by transcript position with the original revision and cancellation owner", async () => {
  const original = owner();
  original.historyPage = undefined;
  const unpositioned: ContentBlock = { type: "text", content: "Actual unpositioned context", source: "model_commentary" };
  original.messages[0] = { ...original.messages[0], toolPage: { before: 30, remaining: 2, total: 4, revision: "rev/A" }, blocks: [
    { type: "text", transcriptIndex: 31, content: "Final answer", source: "model_final" }, unpositioned,
  ] };
  const initial = structuredClone(original);
  const signal = new AbortController().signal;
  mocks.fetch.mockResolvedValueOnce(response({ blocks: [
    { type: "text", transcriptIndex: 20, content: "Later process", source: "model_commentary" },
  ], tool_page: { before: 20, remaining: 1, total: 4, revision: "rev/A" } }));
  mocks.fetch.mockResolvedValueOnce(response({ blocks: [
    { type: "text", transcriptIndex: 0, content: "First process", source: "model_commentary" },
    { type: "text", transcriptIndex: 20, content: "Later process", source: "model_commentary" },
  ], tool_page: { before: 0, remaining: 0, total: 4, revision: "rev/A" } }));
  const complete = await loadCompleteConversationMessages(original, { signal });
  expect(complete[0].blocks?.map(block => block.transcriptIndex)).toEqual([0, 20, 31, undefined]);
  expect(complete[0].blocks?.filter(block => block.type === "text").map(block => block.content))
    .toEqual(["First process", "Later process", "Final answer", "Actual unpositioned context"]);
  expect(complete[0].toolPage).toEqual({ before: 0, remaining: 0, total: 4, revision: "rev/A" });
  expect(original).toEqual(initial);
  expect(complete[0].blocks?.at(-1)).toBe(unpositioned);
  const requests = mocks.fetch.mock.calls.map(([input]) => new URL(String(input)));
  expect(requests.map(url => url.pathname)).toEqual([
    "/api/conversations/owner%2FA/messages/latest/tools", "/api/conversations/owner%2FA/messages/latest/tools",
  ]);
  expect(requests.map(url => url.searchParams.get("before"))).toEqual(["30", "20"]);
  expect(requests.map(url => url.searchParams.get("revision"))).toEqual(["rev/A", "rev/A"]);
  expect(requests.map(url => url.searchParams.get("session_id"))).toEqual(["session-A", "session-A"]);
  expect(mocks.fetch.mock.calls.every(([, init]) => init.signal === signal)).toBe(true);
});

it("preserves request cancellation and does not return partial history or consume another page", async () => {
  const original = owner();
  const initial = structuredClone(original);
  const controller = new AbortController();
  const reason = new DOMException("Selected reader closed", "AbortError");
  mocks.fetch.mockImplementationOnce(async (_input, init) => {
    expect(init.signal).toBe(controller.signal);
    return response({ transcript: [message("older")], transcript_page: { before_message_id: "older", has_more: true } });
  });
  mocks.fetch.mockImplementationOnce(async (_input, init) => {
    expect(init.signal).toBe(controller.signal);
    return { ok: true, json: () => new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
      controller.abort(reason);
    }) };
  });
  await expect(loadCompleteConversationMessages(original, { signal: controller.signal })).rejects.toBe(reason);
  expect(mocks.fetch).toHaveBeenCalledTimes(2);
  expect(original).toEqual(initial);
});
