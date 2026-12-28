import { z } from "zod";

/** Invocation identity and source metadata captured from the actual MCP result. */
export interface McpToolSource {
  server: string;
  tool: string;
  plugin_id?: string;
  result_meta: Record<string, unknown>;
}

export const isMcpToolSource = (value: unknown): value is McpToolSource => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const source = value as Record<string, unknown>;
  return typeof source.server === "string" && source.server.length > 0
    && typeof source.tool === "string" && source.tool.length > 0
    && (source.plugin_id === undefined || typeof source.plugin_id === "string")
    && source.result_meta !== null && typeof source.result_meta === "object" && !Array.isArray(source.result_meta);
};

const webMcpCallSchema = z.object({
  kind: z.enum(["listTools", "invokeTool"]),
  name: z.string().min(1).optional(),
  title: z.string().min(1).optional(),
  readOnlyHint: z.boolean().optional(),
  sourceHostname: z.string().min(1).optional(),
  inputJson: z.string().optional(),
  inputTruncated: z.boolean().optional(),
  outputJson: z.string().optional(),
  outputTruncated: z.boolean().optional(),
});

export type WebMcpCall = z.infer<typeof webMcpCallSchema>;

const mcpToolSurfaceSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("browserUse"),
    backend: z.enum(["chrome", "iab", "dot", "cdp", "mcpapps"]),
    browserFamily: z.enum(["chrome", "edge", "brave", "opera", "vivaldi"]).optional(),
    screenshot: z.object({ pageUrl: z.url({ protocol: /^https?$/ }).optional() }).optional(),
    webMcpCalls: z.array(webMcpCallSchema).optional(),
  }),
  z.object({
    kind: z.literal("computerUse"),
    app: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("appId"), appId: z.string().min(1) }),
      z.object({ kind: z.literal("displayName"), displayName: z.string().min(1) }),
    ]).nullable(),
  }),
]);

export type McpToolSurface = z.infer<typeof mcpToolSurfaceSchema>;

/** DBCl.qOc → bwpB.MO accepts surface metadata only from these real servers. */
export function mcpToolSurface(source: McpToolSource): McpToolSurface | null {
  if (source.server !== "node_repl" && source.server !== "cua_repl") return null;
  const parsed = mcpToolSurfaceSchema.safeParse(source.result_meta["codex/toolSurface"]);
  return parsed.success ? parsed.data : null;
}

/** Codex 26.1120 webMcpCalls trace projection for browser-use tool summary panels. */
export function mcpWebMcpCalls(source: McpToolSource | undefined): WebMcpCall[] {
  if (!source) return [];
  const surface = mcpToolSurface(source);
  if (surface?.kind !== "browserUse" || !Array.isArray(surface.webMcpCalls)) return [];
  return surface.webMcpCalls;
}

export function getWebMcpCallsForSummaryPanel(source: McpToolSource | undefined): WebMcpCall[] {
  return mcpWebMcpCalls(source);
}

const browserPageMetadataSchema = z.object({
  "codex/toolSurface": z.object({
    kind: z.literal("browserUse"),
    screenshot: z.object({ pageUrl: z.url({ protocol: /^https?$/ }).optional() }).optional(),
  }),
  browser_use: z.object({ url: z.url({ protocol: /^https?$/ }).optional() }).optional(),
});

/** USdi._ reads the captured browser metadata; invocation arguments are not URLs. */
export function mcpBrowserPageUrl(source: McpToolSource): string | null {
  if (mcpToolSurface(source)?.kind !== "browserUse") return null;
  const parsed = browserPageMetadataSchema.safeParse(source.result_meta);
  return parsed.success
    ? parsed.data.browser_use?.url ?? parsed.data["codex/toolSurface"].screenshot?.pageUrl ?? null
    : null;
}

/** te2R.o_ normalizes an actual JavaScript invocation's supplied activity title. */
export function mcpInvocationTitle(source: McpToolSource, args: Record<string, unknown>): string | undefined {
  if (!/^[^a-z0-9]*js[^a-z0-9]*$/i.test(source.tool) || typeof args.title !== "string") return undefined;
  const title = args.title.trim().replace(/\s+/g, " ");
  return title.length === 0 ? undefined : title.length <= 80 ? title : `${title.slice(0, 79).trimEnd()}…`;
}

export type McpResourceActivity = "read" | "created" | "updated";
export interface McpResourceActivityItem {
  id: string;
  url: string;
  title?: string;
  mimeType?: string;
  activities: McpResourceActivity[];
}
export interface McpSourceProvider {
  id: string;
  title: string;
  icons?: Array<{ src: string; theme?: "light" | "dark" }>;
  accessMode?: "included" | "connected" | "web";
  delayMinutes?: number;
}
export type McpMetadataParse<T> = { status: "absent" | "invalid" } | { status: "valid"; value: T };
const objectValue = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;

/** Native resource metadata accepts HTTP(S) URLs without embedded credentials. */
export function mcpResourceUrl(value: unknown): URL | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    return ["https:", "http:"].includes(url.protocol) && !url.username && !url.password ? url : null;
  } catch { return null; }
}

/** Native version-1 schema; invalid and valid-empty suppress resource inference. */
export function parseMcpResourceActivities(meta: Record<string, unknown>): McpMetadataParse<McpResourceActivityItem[]> {
  if (!("openai/resourceActivities" in meta)) return { status: "absent" };
  const payload = objectValue(meta["openai/resourceActivities"]);
  if (!payload || payload.version !== 1 || !Array.isArray(payload.resources)) return { status: "invalid" };
  const resources: McpResourceActivityItem[] = [];
  for (const value of payload.resources) {
    const item = objectValue(value);
    if (!item || typeof item.id !== "string" || item.id.length < 1 || !mcpResourceUrl(item.url)
      || (item.title !== undefined && typeof item.title !== "string")
      || (item.mimeType !== undefined && typeof item.mimeType !== "string")
      || !Array.isArray(item.activities) || item.activities.length < 1
      || !item.activities.every(activity => typeof activity === "string" && ["read", "created", "updated"].includes(activity))) return { status: "invalid" };
    resources.push({ id: item.id, url: item.url as string, title: item.title as string | undefined,
      mimeType: item.mimeType as string | undefined, activities: item.activities as McpResourceActivity[] });
  }
  return { status: "valid", value: resources };
}

/** Provider schema mirrors the native optional-icon catch and title constraints. */
export function parseMcpToolSource(meta: Record<string, unknown>): McpMetadataParse<McpSourceProvider[]> {
  if (!("openai/toolSource" in meta)) return { status: "absent" };
  const payload = objectValue(meta["openai/toolSource"]);
  if (!payload || payload.version !== 1 || !Array.isArray(payload.providers) || payload.providers.length > 32) return { status: "invalid" };
  const providers: McpSourceProvider[] = [];
  for (const value of payload.providers) {
    const provider = objectValue(value);
    if (!provider || typeof provider.id !== "string" || !/^[a-z][a-z0-9_-]{0,63}$/u.test(provider.id)
      || typeof provider.title !== "string" || /\p{Cc}/u.test(provider.title)
      || !provider.title.trim() || provider.title.trim().length > 128
      || (provider.accessMode !== undefined && !(typeof provider.accessMode === "string" && ["included", "connected", "web"].includes(provider.accessMode)))
      || (provider.delayMinutes !== undefined && (!Number.isInteger(provider.delayMinutes)
        || Number(provider.delayMinutes) < 1 || Number(provider.delayMinutes) > 10080))) return { status: "invalid" };
    let icons: McpSourceProvider["icons"];
    if (Array.isArray(provider.icons) && provider.icons.length <= 8 && provider.icons.every(value => {
      const icon = objectValue(value); const url = mcpResourceUrl(icon?.src);
      return !!icon && !!url && url.protocol === "https:" && String(icon.src).length <= 16384
        && (icon.theme === undefined || icon.theme === "light" || icon.theme === "dark");
    })) icons = provider.icons as McpSourceProvider["icons"];
    providers.push({ id: provider.id, title: provider.title.trim(), icons,
      accessMode: provider.accessMode as McpSourceProvider["accessMode"], delayMinutes: provider.delayMinutes as number | undefined });
  }
  return { status: "valid", value: providers };
}
