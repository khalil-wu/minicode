import { describe, expect, it } from "vitest";
import type { ToolCallRecord } from "../lib/tool-call-reducer";
import type { ChatMessage } from "../stores/types";
import { collectConversationResourceProvenance } from "./conversation-sources";
import { conversationSourceCalls, conversationSourcesPresentation, conversationWebSearchDetails, viewedLinksForSources } from "./conversation-source-details";

const tool = (id: string, fields: Partial<ToolCallRecord>): ToolCallRecord => ({ id, name: "actual-tool", args: {}, status: "success", startedAt: 1, ...fields });
const message = (id: string, records: ToolCallRecord[]): ChatMessage => ({ id, role: "assistant", content: "", timestamp: 1, terminalStatus: "completed",
  blocks: records.map(record => ({ type: "tool_call", record })) });

describe("source details from real invocation owners", () => {
  it("counts repeated searches while showing each query and viewed URL once", () => {
    const messages = [message("first", [tool("search-1", { resultKind: "search", activityKind: "webSearch", args: { queries: [" actual query ", "actual query", "second query"] } }),
      tool("fetch-1", { resultKind: "web", evidenceType: "fetched", sourceUrl: "https://actual.test/report/#first" })]),
      message("second", [tool("search-2", { resultKind: "search", activityKind: "webSearch", args: { query: "actual query" } }),
        tool("fetch-2", { resultKind: "web", evidenceType: "fetched", sourceUrl: "https://actual.test/report#second" })])];
    const inventory = collectConversationResourceProvenance(messages);
    const search = inventory.sources.find(item => item.kind === "web_search")!;
    const details = conversationWebSearchDetails(search, messages, inventory.sources);
    expect(details.queryCount).toBe(4);
    expect(details.queries).toEqual(["actual query", "second query"]);
    expect(details.viewedLinks).toHaveLength(1);
    expect(conversationSourcesPresentation(inventory.sources, messages).map(item => item.kind)).toEqual(["web_search"]);
    expect(viewedLinksForSources(details, [search])).toHaveLength(1);
  });

  it("reconciles fetched URLs with explicit input resources and keeps their own row", () => {
    const messages: ChatMessage[] = [{ id: "input", role: "user", timestamp: 1, content: "[Actual report](https://actual.test/report#input)" },
      message("read", [tool("fetch", { resultKind: "web", evidenceType: "fetched", sourceUrl: "https://actual.test/report/" })])];
    const inventory = collectConversationResourceProvenance(messages);
    const search = inventory.sources.find(item => item.kind === "web_search")!;
    const presented = conversationSourcesPresentation(inventory.sources, messages);
    expect(presented.map(item => item.label)).toEqual(["Actual report"]);
    expect(viewedLinksForSources(conversationWebSearchDetails(search, messages, inventory.sources), presented)).toEqual([]);
    expect(presented[0].activities).toEqual(expect.arrayContaining(["provided", "read"]));
  });

  it("resolves all admitted provider calls in reverse chronological order", () => {
    const mcpSource = { server: "actual", tool: "read", result_meta: {} };
    const messages = [message("first", [tool("one", { mcpSource })]), message("second", [tool("two", { mcpSource }), tool("failed", { mcpSource, status: "failed" })])];
    const [source] = collectConversationResourceProvenance(messages).sources;
    expect(conversationSourceCalls(source, messages).map(call => call.key)).toEqual(["second:two", "first:one"]);
    expect(source.references).toHaveLength(2);
  });
});
