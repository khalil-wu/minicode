import { mcpBrowserPageUrl, mcpInvocationTitle, mcpToolSurface, mcpWebMcpCalls, type WebMcpCall } from "../../protocol/mcp-tool-source";
import type { ToolCallRecord } from "../../lib/tool-call-reducer";
import type { McpToolResult } from "../../protocol/mcp-tool-result";
import { mcpJsonPayload, parseMcpSourceContentBlock, type McpSourceContentBlock } from "../conversation-mcp-result";

export type McpCallIconKind = "browser" | "computer" | "command" | "mcp";

const nativeAcronyms = new Set(["GH", "IA", "MCP", "API", "CI", "CLI", "LLM", "PDF", "PR", "RCS", "UI", "URL", "SQL", "TW", "GPU", "CPU"]);
const nativeBrands = new Map([["openai", "OpenAI"], ["openaideveloperdocs", "OpenAI Developer Docs"], ["openapi", "OpenAPI"],
  ["github", "GitHub"], ["imessage", "iMessage"], ["pagerduty", "PagerDuty"], ["datadog", "DataDog"], ["sharepoint", "SharePoint"], ["sqlite", "SQLite"], ["fastapi", "FastAPI"]]);

/** TQWq.g with sentence casing, shared with the automatic review warning. */
export function mcpToolSentence(tool: string): string {
  return tool.replace(/[_-]+/g, " ").split(/\s+/).filter(Boolean).map((word, index) => {
    const upper = word.toUpperCase();
    if (nativeAcronyms.has(upper)) return upper;
    const lower = word.toLowerCase();
    const singular = word.slice(0, -1).toUpperCase();
    if (lower.endsWith("s") && nativeAcronyms.has(singular)) return `${singular}s`;
    return nativeBrands.get(lower) ?? (index === 0 ? lower[0].toUpperCase() + lower.slice(1) : lower);
  }).join(" ");
}

/** This fallback is reached after native tool descriptors/catalog metadata. */
export function mcpCallLabel(record: ToolCallRecord): string {
  const source = record.mcpSource!;
  const invocationTitle = mcpInvocationTitle(source, record.args);
  if (invocationTitle !== undefined) return invocationTitle;
  const surface = mcpToolSurface(source);
  if (surface?.kind === "browserUse") return surface.backend === "chrome" ? "Used Chrome" : "Used the browser";
  const normalized = source.tool.trim().toLowerCase().split(/[^a-z0-9]+/g).filter(Boolean).join(" ");
  return mcpToolSentence(normalized || source.tool);
}

/** DWcE.R gives cua_repl the computer default even before metadata arrives. */
export function mcpCallIconKind(record: ToolCallRecord): McpCallIconKind {
  const source = record.mcpSource!;
  const surface = mcpToolSurface(source);
  if (surface?.kind === "browserUse") return "browser";
  if (surface?.kind === "computerUse" || source.server === "computer-use" || source.server === "cua_repl") return "computer";
  return source.server === "node_repl" ? "command" : "mcp";
}

/** pmt2.m's favicon branch is limited to a genuine successful browser result. */
export function mcpCallFaviconPage(record: ToolCallRecord): string | null {
  return record.status === "success" && record.mcpResult !== undefined && record.mcpResult.isError !== true
    ? mcpBrowserPageUrl(record.mcpSource!) : null;
}

export function mcpCallWebMcpCalls(record: ToolCallRecord): WebMcpCall[] {
  return mcpWebMcpCalls(record.mcpSource);
}

/** Main BGqp.T retains text beside structured content and recognizes lone JSON. */
export function mcpTranscriptResultDisplay(result: McpToolResult): { blocks: McpSourceContentBlock[]; structuredJson: string | null } {
  const structuredJson = result.structuredContent == null ? null : mcpJsonPayload(result.structuredContent);
  const blocks = result.content.map(parseMcpSourceContentBlock);
  if (blocks.length === 1 && blocks[0].type === "text" && blocks[0].annotations === undefined) {
    const text = blocks[0].text.trim();
    if (text.startsWith("{") || text.startsWith("[")) {
      try {
        const textJson = mcpJsonPayload(JSON.parse(text));
        if (structuredJson === null || structuredJson === textJson) return { blocks: [], structuredJson: structuredJson ?? textJson };
      } catch { /* BGqp keeps a non-JSON text block unchanged. */ }
    }
  }
  return { blocks, structuredJson };
}

/** Protocol failures without a CallToolResult retain their actual error fields. */
export function mcpCallErrorEvidence(record: ToolCallRecord): string[] {
  if (record.mcpResult || !["failed", "blocked", "partial", "timeout", "cancelled"].includes(record.status)) return [];
  return [...new Set([record.stderrPreview, record.developerDetail, record.errorInfo?.developer_detail,
    record.outputPreview, record.userSummary, record.errorInfo?.user_summary, record.errorInfo?.user_message]
    .filter((value): value is string => typeof value === "string" && value.length > 0))];
}
