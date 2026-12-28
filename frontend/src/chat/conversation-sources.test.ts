import { describe, expect, it, vi } from "vitest";
import { chatContextInputsKey, collectConversationSources } from "./conversation-sources";
import { buildActivitySidebarState } from "../shell/activity-sidebar-state";
import { extractMarkdownReferences } from "../lib/markdown";
import type { ChatMessage } from "../stores/types";

vi.mock("../lib/markdown", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/markdown")>();
  return { ...actual, extractMarkdownReferences: vi.fn(actual.extractMarkdownReferences) };
});

describe("shared conversation sources", () => {
  it.each([
    ["failed", "ok"], ["blocked", "ok"], ["timeout", "ok"], ["cancelled", "ok"], ["success", "failed"],
  ] as const)("does not promote %s/%s Fetch outcomes into successful sources", (status, extractionStatus) => {
    const message: ChatMessage = {
      id: "failed-fetch", role: "assistant", timestamp: 1, content: "No usable job data", artifacts: [],
      blocks: [{ type: "tool_call", record: {
        id: "fetch", name: "web_fetch", args: { url: "https://example.test/jobs" }, status,
        extractionStatus, evidenceType: "fetched",
      } }],
    };
    expect(collectConversationSources([message])).toEqual([]);
  });

  it("retains the limitation when partial page content has an explicit prose link", () => {
    const message: ChatMessage = {
      id: "partial-fetch", role: "assistant", timestamp: 1, artifacts: [], content: "[Jobs](https://example.test/jobs)",
      blocks: [{ type: "tool_call", record: {
        id: "fetch", name: "web_fetch", args: { url: "https://example.test/jobs" }, status: "partial",
        extractionStatus: "partial", evidenceType: "fetched",
      } }],
    };
    expect(collectConversationSources([message])).toEqual([{
      id: "source:https://example.test/jobs", url: "https://example.test/jobs", label: "Jobs",
      detail: "example.test · 内容不完整", messageId: "partial-fetch",
    }]);
  });
  it("keeps literal code links and numeric examples out of both source views", () => {
    const message: ChatMessage = {
      id: "examples", role: "user", timestamp: 1, artifacts: [],
      content: "`[1]`\n\n```md\n[Fake](https://example.test/fake)\n```\n\n[**Real article**](https://example.test/article_(one)) and [Reference][ref].\n\n[ref]: https://example.test/reference",
      citations: [{ source: "https://example.test/uncited", range: [0, 0] }],
    };
    const sources = collectConversationSources([message]);
    expect(sources.map((source) => source.url)).toEqual(["https://example.test/reference", "https://example.test/article_(one)"]);
    expect(sources.find((source) => source.url?.includes("article"))?.label).toBe("Real article");
  });

  it("uses the first reference definition and actual prose link order", () => {
    const sources = collectConversationSources([{
      id: "references", role: "user", timestamp: 1, artifacts: [],
      content: "[First][ref] before [Second](https://example.test/second).\n\n[ref]: https://example.test/first\n[ref]: https://example.test/ignored",
    }]);
    expect(sources.map((source) => source.url)).toEqual(["https://example.test/second", "https://example.test/first"]);
  });
  it("retains every source and uses readable article labels for repeated domains in both views", () => {
    const messages: ChatMessage[] = Array.from({ length: 12 }, (_, index) => ({
      id: `answer-${index}`, role: "user", timestamp: index + 1, artifacts: [],
      content: `[文章 ${index}](https://news.example/articles/${index})`,
      citations: [{ source: `https://news.example/articles/${index}`, label: "news.example", range: [0, 0] }],
    }));
    messages.push({ ...messages[0], id: "same-url", role: "assistant", content: "补充资料 [1]", citations: [{ source: "https://news.example/articles/0", title: "完整文章标题", range: [0, 0] }] });
    const sources = collectConversationSources(messages);
    expect(sources).toHaveLength(12);
    expect(sources.find((source) => source.url?.endsWith("/0"))).toMatchObject({ label: "完整文章标题", detail: "news.example", messageId: "answer-0" });
    expect(sources.find((source) => source.url?.endsWith("/8"))?.label).toBe("文章 8");
    const sidebar = buildActivitySidebarState({ conversationId: "owner", isStreaming: false, messages, todos: [], plan: null, agentProgress: [], livePreviewUrl: null, previewArtifact: null, previewVerification: null, previewServers: [], previewLaunchProcesses: [] });
    expect(sidebar.sources.map((source) => source.label)).toEqual(sources.map((source) => source.label));
  });
  it("parses each settled message once across both source views and stream deltas", () => {
    const parse = vi.mocked(extractMarkdownReferences);
    const settled: ChatMessage = { id: "settled", role: "user", timestamp: 1, artifacts: [], content: "See [docs](https://example.test/docs) and `items[0]`." };
    const live = (content: string): ChatMessage => ({ id: "live", role: "assistant", timestamp: 2, artifacts: [], content, isStreaming: true });
    parse.mockClear();
    const first = collectConversationSources([settled, live("Draft [1]")]);
    chatContextInputsKey([settled, live("Draft [1]")]);
    const second = collectConversationSources([settled, live("Draft [1] continues")]);
    expect(second).toEqual(first);
    expect(first.map((source) => source.url)).toEqual(["https://example.test/docs"]);
    expect(parse.mock.calls.filter(([content]) => content === settled.content)).toHaveLength(1);
    expect(parse.mock.calls.filter(([content]) => content.startsWith("Draft"))).toHaveLength(2);
  });
});
