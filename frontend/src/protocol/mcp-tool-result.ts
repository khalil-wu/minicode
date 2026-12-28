/** Public CallToolResult from the accepted MCP handler, independent of log text. */
export interface McpToolResult extends Record<string, unknown> {
  content: unknown[];
  structuredContent?: unknown;
  isError?: boolean | null;
}

/** Native content blocks and structuredContent remain arbitrary JSON values. */
export const isMcpToolResult = (value: unknown): value is McpToolResult => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const result = value as Record<string, unknown>;
  return Array.isArray(result.content)
    && (result.isError === undefined || result.isError === null || typeof result.isError === "boolean");
};
