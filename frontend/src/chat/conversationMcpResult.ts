import { z } from "zod";
import type { ToolCallRecord } from "../lib/tool-call-reducer";
import type { McpToolResult } from "../protocol/mcp-tool-result";

// C4Sc.gv/p reads supported blocks locally; the public result keeps its wire JSON.
const optionalString = z.string().optional().catch(undefined);
const annotations = z.object({
  audience: z.array(z.enum(["assistant", "user"])).nonempty().optional().catch(undefined),
  priority: z.number().optional().catch(undefined),
  lastModified: optionalString,
}).strip().transform(value => value.audience !== undefined || value.priority !== undefined || value.lastModified !== undefined
  ? value : undefined).optional().catch(undefined);
const embeddedResource = z.object({
  uri: z.string(), name: optionalString, title: optionalString, description: optionalString,
  mimeType: optionalString, text: optionalString, blob: optionalString, annotations,
}).strip();
const contentBlock = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), text: z.string(), annotations }).strip(),
  z.object({ type: z.literal("image"), mimeType: z.string(), data: z.string(), annotations }).strip(),
  z.object({ type: z.literal("audio"), mimeType: z.string(), data: z.string(), annotations }).strip(),
  z.object({ type: z.literal("resource_link"), uri: z.string(), name: optionalString,
    title: optionalString, description: optionalString, mimeType: optionalString, annotations }).strip(),
  z.object({ type: z.literal("embedded_resource"), resource: embeddedResource }).strip(),
  z.object({ type: z.literal("resource"), resource: embeddedResource }).strip(),
]);
type SupportedMcpContentBlock = z.infer<typeof contentBlock>;
export type McpSourceContentBlock = Exclude<SupportedMcpContentBlock, { type: "resource" }>
  | { type: "unknown"; raw: unknown };
export type McpSourceAnnotations = z.infer<typeof annotations>;

export function parseMcpSourceContentBlock(value: unknown): McpSourceContentBlock {
  const parsed = contentBlock.safeParse(value);
  if (!parsed.success) return { type: "unknown", raw: value };
  return parsed.data.type === "resource" ? { type: "embedded_resource", resource: parsed.data.resource } : parsed.data;
}

export const mcpJsonPayload = (value: unknown): string => JSON.stringify(value, null, 2) ?? "null";

/** BGqp's Sources branch hides textual duplicates beside structured content. */
export function mcpSourceResultDisplay(result: McpToolResult): { blocks: McpSourceContentBlock[]; structuredJson: string | null } {
  const structuredJson = result.structuredContent == null ? null : mcpJsonPayload(result.structuredContent);
  const blocks = result.content.map(parseMcpSourceContentBlock).filter(block => structuredJson === null || block.type !== "text");
  if (blocks.length === 1 && blocks[0].type === "text" && blocks[0].annotations === undefined) {
    const text = blocks[0].text.trim();
    if (text.startsWith("{") || text.startsWith("[")) {
      try {
        const textJson = mcpJsonPayload(JSON.parse(text));
        if (structuredJson === null || structuredJson === textJson) return { blocks: [], structuredJson: structuredJson ?? textJson };
      } catch { /* This real text block is plaintext, as in BGqp. */ }
    }
  }
  return { blocks, structuredJson };
}

export function mcpSourceAnnotationsText(value: McpSourceAnnotations): string | null {
  if (!value) return null;
  const parts: string[] = [];
  if (value.audience?.length) parts.push(`audience=${value.audience.join(", ")}`);
  if (value.priority !== undefined) parts.push(`priority=${value.priority}`);
  if (value.lastModified !== undefined) parts.push(`lastModified=${value.lastModified}`);
  return parts.length ? parts.join("; ") : null;
}

/** The result remains the accepted public CallToolResult, independent of logs. */
export function mcpSourceRawPayload(record: ToolCallRecord): string {
  return mcpJsonPayload({
    callId: record.id,
    invocation: { server: record.mcpSource?.server, tool: record.mcpSource?.tool, arguments: record.args },
    durationMs: record.durationMs,
    result: record.mcpResult,
  });
}
