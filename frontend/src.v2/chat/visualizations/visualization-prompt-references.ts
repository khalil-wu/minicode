import type { Node, Schema } from "prosemirror-model";
import { fromMarkdown } from "mdast-util-from-markdown";
import { toMarkdown } from "mdast-util-to-markdown";
import { z } from "zod";

export const nativeTextLinkPrefix = "codex-text-link://";
export interface NativePromptLink { start: number; end: number; label: string; path: string }
export interface NativeRichPromptLink { displayText: string; href: string; sourceAppId: string; serializeAsUrl?: boolean }

// Native URL.parse returns null for invalid input. Keep that contract on the
// project's ES2022 DOM target without adding a second URL interpretation.
export function parseNativePromptUrl(value: string): URL | null {
  try { return new URL(value); } catch { return null; }
}

// EULo.ex and rS3J.ex deliberately scan authored prompt links rather than
// interpreting the prompt as rich Markdown.
export function scanAuthoredPromptLink(text: string, offset: number): NativePromptLink | null {
  let index = offset;
  scan: for (; index < text.length;) {
    const start = text.indexOf("[", index);
    if (start === -1) return null;
    let labelEnd = start + 1;
    for (; labelEnd < text.length;) {
      const character = text[labelEnd], next = text[labelEnd + 1];
      if (character === "\n" || character === "\r") { index = labelEnd + 1; continue scan; }
      if (character === "\\" && (next === "\\" || next === "]" && text[labelEnd + 2] !== "(")) { labelEnd += 2; continue; }
      if (character === "]") break;
      labelEnd += 1;
    }
    if (labelEnd >= text.length) return null;
    if (labelEnd === start + 1 || text[labelEnd + 1] !== "(") { index = labelEnd + 1; continue; }
    let pathEnd = labelEnd + 2;
    for (; pathEnd < text.length;) {
      const character = text[pathEnd], next = text[pathEnd + 1];
      if (character === "\n" || character === "\r") { index = pathEnd + 1; continue scan; }
      if (character === "\\" && (next === "\n" || next === "\r")) { index = pathEnd + 2; continue scan; }
      if (character === "\\" && next !== undefined) { pathEnd += 2; continue; }
      if (character === ")") {
        if (pathEnd === labelEnd + 2) { index = pathEnd + 1; continue scan; }
        return { start, end: pathEnd + 1, label: text.slice(start + 1, labelEnd), path: text.slice(labelEnd + 2, pathEnd) };
      }
      pathEnd += 1;
    }
    return null;
  }
  return null;
}

export function scanNativePromptLink(text: string, offset: number): NativePromptLink | null {
  const link = scanAuthoredPromptLink(text, offset);
  if (link === null || !/^\s*\\?\]/.test(text.slice(link.end))) return link;
  const brackets = [...link.label.matchAll(/\\.|\[/g)].filter(match => match[0] === "[");
  const bracket = brackets.at(-1);
  return bracket === undefined ? link : scanAuthoredPromptLink(text, link.start + 1 + bracket.index!);
}

export const nativePromptHref = (value: string) => value.replace(/\\([!-/:-@[-`{-~])/g, "$1");
export const nativePromptLabel = (value: string) => value.replace(/\\([\\[\]()])/g, "$1");
export function serializeNativePromptLink(label: string, href: string, title: string | null = null, escapeFormatting = false): string {
  if (title !== null) return toMarkdown({ type: "link", url: href, title, children: [{ type: "text", value: label }] }, {
    resourceLink: true,
    unsafe: [{ character: ")", inConstruct: "titleQuote" }, { character: "\n", inConstruct: "titleQuote" }, { character: "\r", inConstruct: "titleQuote" }],
  }).trimEnd();
  const escaped = label.replaceAll("\\", "\\\\").replaceAll("[", "\\[").replaceAll("](", "]\\(").replaceAll("]", "\\]");
  return `[${escapeFormatting ? escaped.replace(/[*_`~]/g, "\\$&") : escaped}](${href.replaceAll("\\", "\\\\").replaceAll(")", "\\)")})`;
}

export function normalizeNativePromptUrl(value: string): string | null {
  const href = value.trim();
  if (href.length === 0 || /\s/u.test(href)) return null;
  const url = parseNativePromptUrl(href);
  return url !== null && (url.protocol === "http:" || url.protocol === "https:") ? href : null;
}

export function nativePromptThreadLink(value: string): string | null {
  const href = value.trim();
  if ((!href.startsWith("codex://threads/") && !href.startsWith("minicode://threads/")) || /\s/.test(href)) return null;
  const url = parseNativePromptUrl(href);
  if (url === null || url.host !== "threads" || url.hash !== "") return null;
  const validPath = url.protocol === "codex:"
    ? /^\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(url.pathname)
    : url.protocol === "minicode:"
      ? /^\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(url.pathname)
      : false;
  if (!validPath) return null;
  const hosts = url.searchParams.getAll("hostId");
  return [...url.searchParams.keys()].some(key => key !== "hostId") || hosts.length > 1
    || hosts.length === 1 && !/^(?:[a-zA-Z0-9._:~!*'()-]|%[a-fA-F0-9]{2})+$/.test(hosts[0]) ? null : href;
}

export function normalizeNativeEditableLink(value: string): string | null {
  const href = normalizeNativePromptUrl(value) ?? nativePromptThreadLink(value);
  if (href !== null) return href;
  const url = parseNativePromptUrl(value);
  return url?.protocol === "mailto:" ? value.trim() : null;
}

const nativeAppHosts: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["box", ["box.com"]], ["databricks", ["databricks.com", "azuredatabricks.net"]], ["dropbox", ["dropbox.com"]],
  ["google-calendar", ["calendar.google.com"]], ["google-drive", ["docs.google.com", "drive.google.com"]],
  ["figma", ["figma.com"]], ["github", ["github.com"]], ["linear", ["linear.app"]], ["gmail", ["mail.google.com"]],
  ["notion", ["app.notion.com", "notion.so"]],
  ["recruiting-assistant", ["recruiting.apps.openai.org", "recruiting.extapps.openai.org", "recruiting.extapps-staging.openai.org", "recruiting.staging-apps.openai.org"]],
  ["salesforce", ["force.com", "salesforce.com"]], ["google-drive", ["sheets.google.com"]],
  ["sharepoint", ["sharepoint.com"]], ["slack", ["slack.com"]], ["google-drive", ["slides.google.com"]],
];
const nativeKnownHosts = new Map([
  ["openai.com", "openai"], ["www.openai.com", "openai"], ["chatgpt.com", "openai"], ["www.chatgpt.com", "openai"],
  ["buildkite.com", "buildkite"], ["www.buildkite.com", "buildkite"], ["portal.azure.com", "azure"],
]);
export function nativePromptSourceApp(href: string): string | null {
  const url = parseNativePromptUrl(href);
  if (url === null || url.protocol !== "http:" && url.protocol !== "https:") return null;
  const host = url.hostname.toLowerCase();
  return nativeAppHosts.find(([, hosts]) => hosts.some(domain => host === domain || host.endsWith(`.${domain}`)))?.[0]
    ?? nativeKnownHosts.get(host) ?? null;
}

export function nativeRichPromptLink(displayText: string, href: string): NativeRichPromptLink | null {
  if (displayText !== href && nativePromptThreadLink(href) !== null) return { displayText, href, sourceAppId: "" };
  if (displayText === href) return normalizeNativePromptUrl(href) !== href ? null : { displayText, href, sourceAppId: nativePromptSourceApp(href) ?? "" };
  const sourceAppId = nativePromptSourceApp(href);
  return sourceAppId === null ? null : { displayText, href, sourceAppId };
}

export function nativeRichPromptNode(schema: Schema, attrs: NativeRichPromptLink): Node {
  return attrs.displayText !== attrs.href || attrs.serializeAsUrl ? schema.nodes.richLink.create(attrs)
    : schema.text(attrs.href, [schema.marks.link.create({ href: null, sourceAppId: attrs.sourceAppId })]);
}

function decodedSuffix(href: string, prefix: string): string | null {
  if (!href.startsWith(prefix)) return null;
  try { return decodeURIComponent(href.slice(prefix.length)).trim() || null; } catch { return null; }
}
export function nativePromptResource(href: string) {
  if (!href.startsWith("mcp-resource://")) return null;
  const value = href.slice(15), slash = value.indexOf("/");
  if (slash === -1) return null;
  try {
    const server = decodeURIComponent(value.slice(0, slash)), rest = value.slice(slash + 1), question = rest.indexOf("?");
    const search = new URLSearchParams(question < 0 ? "" : rest.slice(question + 1));
    const hosted = search.has("connector_id") || search.has("link_id");
    const resourceUri = decodeURIComponent(hosted ? rest.slice(0, question) : rest);
    if (server.length === 0 || resourceUri.length === 0) return null;
    if (!hosted) return { server, resourceUri };
    const connectorId = search.get("connector_id"), linkId = search.get("link_id");
    return connectorId && linkId ? { server, resourceUri, connectorId, linkId } : null;
  } catch { return null; }
}
export function nativePromptResourceHref(attrs: { server: string; resourceUri: string; connectorId?: string; linkId?: string }): string {
  const href = `mcp-resource://${encodeURIComponent(attrs.server)}/${encodeURIComponent(attrs.resourceUri)}`;
  if (!attrs.connectorId && !attrs.linkId) return href;
  if (!attrs.connectorId || !attrs.linkId) throw Error("Hosted resource mentions require an app and account");
  return `${href}?${new URLSearchParams({ connector_id: attrs.connectorId, link_id: attrs.linkId })}`;
}
export function nativePromptLibraryFile(href: string) {
  if (!href.startsWith("chatgpt-library-file://")) return null;
  const value = href.slice(23), question = value.indexOf("?");
  try {
    const libraryFileId = decodeURIComponent(question === -1 ? value : value.slice(0, question)).trim();
    if (libraryFileId.length === 0) return null;
    const search = new URLSearchParams(question === -1 ? "" : value.slice(question + 1));
    const entrypoint = search.get("entrypoint");
    return { libraryFileId, entrypoint: ["composer_library_picker", "library_start_chat", "at_mention", "pasted_url"].includes(entrypoint ?? "") ? entrypoint : null,
      fileId: search.get("fileId") ?? "", libraryArtifactType: search.get("libraryArtifactType") ?? "", mimeType: search.get("mimeType") ?? "",
      serializeAsUrl: search.get("asUrl") === "1", sourceUrl: search.get("sourceUrl") ?? "" };
  } catch { return null; }
}
export function nativePromptLibraryFileHref(attrs: { libraryFileId: string; entrypoint: string | null; fileId: string; libraryArtifactType: string; mimeType: string; sourceUrl: string; serializeAsUrl: boolean }): string {
  const search = new URLSearchParams();
  if (attrs.fileId.length > 0) search.set("fileId", attrs.fileId);
  if (attrs.mimeType.length > 0) search.set("mimeType", attrs.mimeType);
  if (attrs.libraryArtifactType.length > 0) search.set("libraryArtifactType", attrs.libraryArtifactType);
  if (attrs.entrypoint !== null) search.set("entrypoint", attrs.entrypoint);
  if (attrs.sourceUrl) search.set("sourceUrl", attrs.sourceUrl);
  if (attrs.serializeAsUrl) search.set("asUrl", "1");
  return `chatgpt-library-file://${encodeURIComponent(attrs.libraryFileId)}${search.size === 0 ? "" : `?${search}`}`;
}
export function nativePromptReferenceImage(href: string) {
  if (!href.startsWith("chatgpt-reference-image://")) return null;
  try {
    const [value, query] = href.slice(26).split("?"), referenceImageId = decodeURIComponent(value).trim();
    if (!referenceImageId) return null;
    const search = new URLSearchParams(query);
    return { referenceImageId, assetPointer: search.get("assetPointer"), thumbnailAssetPointer: search.get("thumbnailAssetPointer") };
  } catch { return null; }
}
export function nativePromptReferenceImageHref(attrs: { referenceImageId: string; assetPointer?: string | null; thumbnailAssetPointer?: string | null }): string {
  const search = new URLSearchParams();
  if (attrs.assetPointer) search.set("assetPointer", attrs.assetPointer);
  if (attrs.thumbnailAssetPointer) search.set("thumbnailAssetPointer", attrs.thumbnailAssetPointer);
  return `chatgpt-reference-image://${encodeURIComponent(attrs.referenceImageId)}${search.size === 0 ? "" : `?${search}`}`;
}
export function nativePromptPage(href: string) {
  const match = /^(page|space):\/\/([A-Za-z0-9][A-Za-z0-9._~-]{0,199})(?:#([A-Za-z0-9][A-Za-z0-9._~-]{0,199}))?$/u.exec(href);
  if (match) return match[1] === "space" ? match[3] === undefined ? { kind: "space", id: match[2] } : null : { kind: "page", id: match[2], blockId: match[3] };
  const url = parseNativePromptUrl(href);
  if (url === null) return null;
  const prefix = url.pathname.startsWith("/codex/app/space/") ? "/codex/app/space/" : "/space/";
  const id = url.pathname.startsWith(prefix) ? url.pathname.slice(prefix.length) : "", blockId = url.hash === "" ? undefined : url.hash.slice(1);
  const validId = /^[A-Za-z0-9][A-Za-z0-9._~-]{0,199}$/u;
  return url.origin === "https://chatgpt.com" && url.username === "" && url.password === "" && !url.searchParams.has("thread")
    && !url.searchParams.has("message") && validId.test(id) && (blockId === undefined || validId.test(blockId)) ? { kind: "page", id, blockId } : null;
}

const taskSchema = z.object({ id: z.uuid(), owner: z.string().min(1), ownerName: z.string().optional(),
  orbit: z.object({ threadId: z.uuid(), orbitId: z.string().min(1).optional() }).optional(), source: z.enum(["page", "comment"]).optional(),
  backend: z.literal("chatgpt").optional(), hostId: z.string().min(1).optional(), threadId: z.uuid().nullable().default(null) });
export function nativePromptTask(href: string) {
  const value = href.replace(/\\+([:&])/gu, "$1");
  if (!value.startsWith("task:")) return null;
  const url = parseNativePromptUrl(value);
  if (url === null) return null;
  const parsed = taskSchema.safeParse({ id: url.pathname, owner: url.searchParams.get("owner"), ownerName: url.searchParams.get("name") ?? undefined,
    source: url.searchParams.get("source") ?? undefined, backend: url.searchParams.get("backend") ?? undefined, hostId: url.searchParams.get("host") ?? undefined,
    threadId: url.searchParams.get("thread"), orbit: url.searchParams.has("orbit") ? { threadId: url.searchParams.get("orbit"), orbitId: url.searchParams.get("orbit_id") ?? undefined } : undefined });
  return parsed.success && url.hostname === "" && url.hash === "" && url.username === "" && url.password === "" && url.port === "" ? parsed.data : null;
}

function validUnicode(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) { const next = value.charCodeAt(index + 1); if (!(next >= 0xdc00 && next <= 0xdfff)) return false; index++; }
    else if (code >= 0xdc00 && code <= 0xdfff) return false;
  }
  return true;
}
export function nativePromptBrowserTab(href: string) {
  if (href.length > 261120 || !href.startsWith("plugin://")) return null;
  const queryStart = href.indexOf("?");
  if (queryStart === -1) return null;
  const pluginId = href.slice("plugin://".length, queryStart);
  const builtInIds = ["browser@openai-bundled", "chrome@openai-bundled", "browser@openai-curated-remote", "chrome-dev@openai-bundled", "chrome-internal@openai-bundled"];
  const isBuiltIn = builtInIds.includes(pluginId);
  const isGenericBrowserPlugin = /^(?:browser|chrome|minicode-browser)[a-z0-9._-]*@[a-z0-9._-]+$/i.test(pluginId);
  if (!isBuiltIn && !isGenericBrowserPlugin) return null;
  const search = new URLSearchParams(href.slice(queryStart + 1));
  const supportsSourceParam = pluginId === builtInIds[0] || isGenericBrowserPlugin;
  const explicitSource = search.get("source");
  const source = supportsSourceParam && explicitSource !== "extension" ? "iab" : "extension";
  const keys = supportsSourceParam && explicitSource === "extension"
    ? ["mention", "source", "browserId", "tabId", "title", "url"]
    : ["mention", "browserId", "tabId", "title", "url"];
  const actualKeys = [...search.keys()];
  if (keys.length !== actualKeys.length || keys.some((key, index) => key !== actualKeys[index]) || search.get("mention") !== "tab-v1") return null;
  const browserId = search.get("browserId")!, tabId = search.get("tabId")!, title = search.get("title")!, url = search.get("url")!;
  if (browserId.length > 128 || browserId.trim().length === 0 || !validUnicode(browserId) || tabId.length > 1024 || tabId.trim().length === 0
    || !validUnicode(tabId) || title.length > 4096 || !validUnicode(title) || url.length > 16384 || !validUnicode(url)) return null;
  const label = title.replace(/[\r\n]+/g, " ").trim() || url.replace(/[\r\n]+/g, " ").trim();
  if (!label) return null;
  const canonical = new URLSearchParams();
  canonical.set("mention", "tab-v1"); if (supportsSourceParam && explicitSource === "extension") canonical.set("source", "extension");
  canonical.set("browserId", browserId); canonical.set("tabId", tabId); canonical.set("title", title); canonical.set("url", url);
  return `plugin://${pluginId}?${canonical}` === href ? { browserId, tabId, pluginId, source, title, url, label } : null;
}

export function nativePromptSkillIcon(icon: string | null): string | null {
  if (icon === "pencil-sparkle") return icon;
  const kinds = ["document", "presentation", "spreadsheet", "site", "google-docs", "google-slides", "google-sheets"];
  return icon?.startsWith("artifact-template-") && kinds.includes(icon.slice(18)) ? icon : null;
}
export function nativePromptMentionName(label: string): string {
  const value = label.trim();
  return (value.startsWith("$[") || value.startsWith("@[")) && value.endsWith("]") ? value.slice(2, -1)
    : value.startsWith("$") || value.startsWith("@") ? value.slice(1) : value;
}
export function nativePromptSkillAppearance(label: string) {
  const value = label.trim().replace(/^[$@]/, ""), question = value.indexOf("?");
  if (question === -1) return { name: value, displayName: undefined, skillIcon: null };
  const search = new URLSearchParams(value.slice(question + 1));
  if (!search.has("label") && !search.has("icon")) return { name: value, displayName: undefined, skillIcon: null };
  const displayName = search.get("label")?.trim() || undefined, icon = search.get("icon");
  return { name: value.slice(0, question).trim(), displayName, skillIcon: nativePromptSkillIcon(icon) };
}
function mentionedThread(href: string): string | null {
  if (href.startsWith("agent://")) return href.slice(8).trim() || null;
  if (href.startsWith("subagent://")) return href.slice(11).trim() || null;
  if (!href.startsWith("thread://")) return null;
  const match = /^([a-zA-Z0-9_-]+)(?:\?hostId=([^?#&/]+)(?:&environmentId=([^?#&/]+))?)?$/.exec(href.slice(9));
  if (match === null) return null;
  if (match[2] !== undefined) { try { if (!/^[a-zA-Z0-9._:-]+$/.test(decodeURIComponent(match[2]))) return null; } catch { return null; } }
  return match[1];
}
export function nativePromptKind(href: string, label: string): string {
  if (href.startsWith("browser-skill:")) return "browser-skill";
  if (href.startsWith("agent://") || href.startsWith("subagent://") || mentionedThread(href) !== null) return "agent";
  if (nativePromptBrowserTab(href) !== null) return "browser-tab";
  if (href.startsWith("plugin://")) return "plugin";
  if (decodedSuffix(href, "chatgpt-conversation://") !== null) return "chatgpt-conversation";
  if (nativePromptResource(href) !== null) return "mcp-resource";
  if (decodedSuffix(href, "sites-project://") !== null) return "sites-project";
  if (nativePromptPage(href) !== null) return "page-reference";
  if (href.startsWith("app://")) return "app";
  return label.trim().startsWith("$") && normalizeNativePromptUrl(href) === null ? "skill" : "text";
}

function markdownText(node: { type: string; value?: string; children?: readonly unknown[] }): string {
  if (node.value !== undefined) return node.value;
  return (node.children ?? []).map(child => markdownText(child as Parameters<typeof markdownText>[0])).join("");
}
export function restoreNativePromptReference(schema: Schema, link: NativePromptLink, literalSystemHint = false): Node | null {
  const explicit = link.path.startsWith(nativeTextLinkPrefix), path = explicit ? link.path.slice(nativeTextLinkPrefix.length) : link.path;
  const parsedLink = explicit ? fromMarkdown(`[${link.label}](${path})`).children[0] : undefined;
  const parsedInline = parsedLink && "children" in parsedLink ? parsedLink.children[0] : undefined;
  const titled = parsedInline?.type === "link" && parsedInline.title != null ? parsedInline : null;
  const label = titled === null ? nativePromptLabel(link.label) : markdownText(titled);
  const href = titled === null ? nativePromptHref(path) : titled.url;
  const image = nativePromptReferenceImage(href);
  if (image !== null) return schema.nodes.chatGptReferenceImageMention.create({ ...image, title: label });
  const libraryFile = nativePromptLibraryFile(href);
  if (libraryFile !== null) return schema.nodes.chatGptLibraryFileMention.create({ ...libraryFile, title: label });
  if (href.startsWith("chatgpt-library-folder://") && href.endsWith("/")) {
    try { if (decodeURIComponent(href.slice(25, -1).split("?")[0])) return schema.nodes.atMention.create({ label, path: href, fsPath: href }); } catch { /* Native invalid authored URL remains text. */ }
  }
  if (href.startsWith("office-sheet://")) {
    const ids = href.slice(15).split("/");
    try { if (ids.length === 2 && ids[0] && ids[1]) { decodeURIComponent(ids[0]); decodeURIComponent(ids[1]); return schema.nodes.officeSheetReference.create({ path: href, title: nativePromptHref(link.label) }); } } catch { /* Native invalid authored URL remains text. */ }
    return schema.text(nativePromptHref(link.label));
  }
  const kind = nativePromptKind(href, label), name = nativePromptMentionName(label);
  if (kind === "browser-skill") {
    const url = parseNativePromptUrl(href), attrs = nativePromptSkillAppearance(label), id = url === null ? null : decodedSuffix(url.pathname.slice(1), "");
    const appearance = attrs.name === id ? attrs : { name: label.trim().replace(/^@/, ""), displayName: undefined, skillIcon: null };
    return schema.nodes.browserSkillMention.create({ ...appearance, displayName: appearance.displayName ?? appearance.name, path: href, description: "", iconSmall: "" });
  }
  const hint = href.startsWith("chatgpt-system-hint://") ? href.slice(22) : null;
  if (!literalSystemHint && hint !== null && ["search", "picture_v2", "cme", "tatertot", "tasks", "note"].includes(hint)) return schema.nodes.chatGptSystemHint.create({ label, systemHint: hint });
  if (kind === "plugin") return schema.nodes.pluginMention.create({ name, displayName: name, path: href, description: "", iconSmall: "" });
  if (kind === "app") { const displayName = label.startsWith("$") ? name : label; const appName = displayName.toLowerCase().replace(/[^a-z0-9]/g, "-").replace(/^-+|-+$/g, "") || "app"; return schema.nodes.appMention.create({ name: appName, displayName, path: href, description: "", iconSmall: "" }); }
  if (kind === "skill") { const attrs = nativePromptSkillAppearance(label); return schema.nodes.skillMention.create({ ...attrs, displayName: attrs.displayName ?? attrs.name, promptLinkLabel: label, path: href, description: "", iconSmall: "" }); }
  if (kind === "agent") { const conversationId = mentionedThread(href); return conversationId === null ? null : schema.nodes.agentMention.create({ name: label.startsWith("@") ? label.slice(1) : label, displayName: label.startsWith("@") ? label.slice(1) : label, conversationId: href.startsWith("agent://") ? conversationId : null, path: href }); }
  if (kind === "mcp-resource") return schema.nodes.resourceMention.create({ ...nativePromptResource(href), title: label });
  if (kind === "browser-tab") return schema.nodes.browserTabMention.create({ faviconUrl: "", path: href });
  if (kind === "chatgpt-conversation") return schema.nodes.chatGptConversationMention.create({ conversationId: decodedSuffix(href, "chatgpt-conversation://"), path: href, title: label });
  if (nativePromptTask(href) !== null) return schema.nodes.pageTaskMention.create({ path: href });
  if (kind === "page-reference") return schema.nodes.pageReferenceMention.create({ path: href, title: label });
  if (kind === "sites-project") return schema.nodes.sitesProjectMention.create({ path: href, title: label });
  const editable = explicit ? normalizeNativeEditableLink(href) : null;
  if (explicit && editable !== null) return label === "" ? null : schema.text(label, [schema.marks.link.create({ href: editable, title: titled?.title })]);
  const rich = nativeRichPromptLink(label, href);
  if (rich !== null) return nativeRichPromptNode(schema, rich);
  const protocol = !/^[A-Za-z]:[\\/]/.test(href) && /^(?:[A-Za-z][A-Za-z0-9+.-]*:|www\.)/.test(href);
  return protocol ? null : schema.nodes.atMention.create({ label, path: href, fsPath: href });
}

export function nativePromptReferenceLink(node: Node): { text: string; href: string } | null {
  const attrs = node.attrs;
  if (node.type.name === "officeSheetReference") return { text: attrs.title, href: attrs.path };
  if (node.type.name === "chatGptSystemHint") return { text: attrs.label, href: `chatgpt-system-hint://${attrs.systemHint}` };
  if (node.type.name === "atMention") return { text: attrs.label, href: attrs.path };
  if (node.type.name === "pageTaskMention") return { text: nativePromptTask(attrs.path)?.orbit === undefined ? "@ChatGPT" : "@dot", href: attrs.path };
  if (node.type.name === "agentMention" || node.type.name === "browserSkillMention") return { text: `@${attrs.displayName || attrs.name}`, href: attrs.path };
  if (node.type.name === "resourceMention") return { text: attrs.title, href: nativePromptResourceHref(attrs as Parameters<typeof nativePromptResourceHref>[0]) };
  if (node.type.name === "chatGptReferenceImageMention") return { text: attrs.title, href: nativePromptReferenceImageHref(attrs as Parameters<typeof nativePromptReferenceImageHref>[0]) };
  if (node.type.name === "chatGptLibraryFileMention") return { text: attrs.title, href: nativePromptLibraryFileHref(attrs as Parameters<typeof nativePromptLibraryFileHref>[0]) };
  if (node.type.name === "browserTabMention") { const tab = nativePromptBrowserTab(attrs.path); return tab === null ? null : { text: tab.label, href: attrs.path }; }
  if (["chatGptConversationMention", "sitesProjectMention", "pageReferenceMention"].includes(node.type.name)) return { text: attrs.title, href: attrs.path };
  if (["skillMention", "appMention", "pluginMention"].includes(node.type.name)) {
    if (node.type.name === "skillMention") return attrs.path === "" ? null : { text: attrs.promptLinkLabel || `$${attrs.name}`, href: attrs.path };
    return { text: `${node.type.name === "pluginMention" ? "@" : "$"}${node.type.name === "pluginMention" ? attrs.displayName || attrs.name : attrs.name}`, href: attrs.path };
  }
  return node.type.name === "richLink" ? { text: attrs.displayText, href: attrs.href } : null;
}
