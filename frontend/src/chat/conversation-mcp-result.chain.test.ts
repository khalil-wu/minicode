import { describe, expect, it } from "vitest";
import type { ToolCallRecord } from "../lib/tool-call-reducer";
import { mcpSourceAnnotationsText, mcpSourceRawPayload, mcpSourceResultDisplay, parseMcpSourceContentBlock } from "./conversation-mcp-result";

describe("ordinary MCP source content", () => {
  it("keeps structured content and nontext blocks while hiding duplicate text", () => {
    const result = { content: [{ type: "text", text: "Duplicated result", annotations: { priority: 1 } },
      { type: "resource_link", uri: "https://actual.test/report", title: "Actual report" }], structuredContent: { total: 3 } };
    expect(mcpSourceResultDisplay(result)).toEqual({
      structuredJson: '{\n  "total": 3\n}',
      blocks: [{ type: "resource_link", uri: "https://actual.test/report", title: "Actual report" }],
    });
    expect(result.content).toHaveLength(2);
  });

  it("renders one unannotated object or array as JSON while preserving other real text", () => {
    expect(mcpSourceResultDisplay({ content: [{ type: "text", text: '  {"total":3} ' }] })).toEqual({ blocks: [], structuredJson: '{\n  "total": 3\n}' });
    expect(mcpSourceResultDisplay({ content: [{ type: "text", text: '[1, 2]' }] }).structuredJson).toBe('[\n  1,\n  2\n]');
    for (const text of ['{"unfinished":', '42', 'true', '"actual text"']) {
      expect(mcpSourceResultDisplay({ content: [{ type: "text", text }] })).toEqual({ blocks: [{ type: "text", text }], structuredJson: null });
    }
    const annotated = { type: "text", text: '{"total":3}', annotations: { audience: ["user"], priority: 0 } };
    expect(mcpSourceResultDisplay({ content: [annotated] })).toEqual({ blocks: [annotated], structuredJson: null });
    expect(mcpSourceResultDisplay({ content: [{ type: "text", text: '{"total":3}' }, { type: "text", text: "Additional evidence" }] }).blocks).toHaveLength(2);
  });

  it("retains unknown and malformed blocks as their actual raw value", () => {
    for (const raw of [null, ["actual"], { type: "video", src: "actual.mp4", _meta: { retained: true } }, { type: "image", data: "actual", mimeType: 42 }]) {
      expect(parseMcpSourceContentBlock(raw)).toEqual({ type: "unknown", raw });
    }
  });

  it("uses the native embedded resource alias and local optional-field parsing", () => {
    expect(parseMcpSourceContentBlock({ type: "resource", resource: { uri: "resource://actual", text: "Actual body", mimeType: 42, _meta: { retainedInRaw: true } } })).toEqual({
      type: "embedded_resource", resource: { uri: "resource://actual", text: "Actual body" },
    });
    expect(parseMcpSourceContentBlock({ type: "text", text: "Actual text", annotations: { audience: [], priority: "bad", lastModified: 42 } })).toEqual({ type: "text", text: "Actual text" });
    expect(mcpSourceAnnotationsText({ audience: ["assistant", "user"], priority: 0, lastModified: "2026-11-22" }))
      .toBe("audience=assistant, user; priority=0; lastModified=2026-11-22");
  });

  it("copies the genuine accepted public result without reconstructing flattened output", () => {
    const result = { content: [{ type: "text", text: "Actual result", _meta: { retained: true } }], structuredContent: [1, 2], extension: { actual: true } };
    const record: ToolCallRecord = { id: "actual-call", name: "mcp__actual__read", args: { page: 2 }, status: "success", startedAt: 1, durationMs: 1275,
      output: "Flattened log is not the result", summary: "Flattened summary", mcpSource: { server: "actual", tool: "read", result_meta: {} }, mcpResult: result };
    expect(JSON.parse(mcpSourceRawPayload(record))).toEqual({ callId: "actual-call", invocation: { server: "actual", tool: "read", arguments: { page: 2 } }, durationMs: 1275, result });
    expect(mcpSourceRawPayload(record)).not.toContain("Flattened");
    expect(result.content[0]._meta).toEqual({ retained: true });
  });
});
