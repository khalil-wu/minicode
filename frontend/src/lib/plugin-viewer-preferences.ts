export const BUILT_IN_VIEWER_SELECTION = "default";
export const MCP_DEEP_LINK_SERVER_PREFIX = "mcp-deep-link-server:";

interface ViewerIconSource {
  src?: string;
  sizes?: string[] | null;
  theme?: "light" | "dark" | null;
}

export interface PluginFileViewer {
  hostId: string;
  server: string;
  serverTitle: string;
  tool: {
    name: string;
    title?: string;
    description?: string;
  };
  resourceUri: string;
  pluginId: string | null;
  title: string;
  extensions: string[];
  icon?: ViewerIconSource | null;
  icons?: ViewerIconSource[];
  serverIcons?: ViewerIconSource[];
}

// Codex 26.1218.51550, 509236.9d5822ab29.js znOG.p and BqxU.O.
function viewerLogo(icons?: ViewerIconSource[]) {
  const best = new Map<ViewerIconSource["theme"], { src: string; score: number }>();
  if (!Array.isArray(icons)) return;
  for (const icon of icons) {
    if (typeof icon?.src !== "string") continue;
    const src = icon.src.trim();
    if (!src.startsWith("https://") && !src.startsWith("data:")) continue;
    const { sizes, theme = null } = icon;
    if (theme !== null && theme !== "light" && theme !== "dark") continue;
    if (sizes != null && (!Array.isArray(sizes) || sizes.some(size => typeof size !== "string"))) continue;
    const score = sizes == null || sizes.some(size => size.trim().toLowerCase() === "any")
      ? Infinity
      : sizes.reduce((area, size) => {
          const match = /^([0-9]+)x([0-9]+)$/u.exec(size.trim());
          return match ? Math.max(area, Number(match[1]) * Number(match[2])) : area;
        }, 0);
    if (score > (best.get(theme)?.score ?? -1)) best.set(theme, { src, score });
  }
  const light = (best.get("light") ?? best.get(null))?.src;
  const dark = (best.get("dark") ?? best.get(null))?.src;
  const logoUrl = light ?? dark;
  if (logoUrl) return { logoUrl, logoDarkUrl: dark ?? logoUrl };
}

export function pluginViewerIcon(viewer: Pick<PluginFileViewer, "icons" | "icon" | "serverIcons">) {
  const tool = viewerLogo(viewer.icons ?? (viewer.icon ? [viewer.icon] : []));
  const serverIcon = viewerLogo(viewer.serverIcons);
  return tool && serverIcon ? { ...tool, serverIcon } : tool ?? serverIcon;
}

export interface PluginUrlViewerServer {
  hostId: string;
  server: string;
  serverKey: string;
  serverTitle: string;
  tool: {
    name: string;
    title?: string;
    description?: string;
  };
  resourceUri: string;
  pluginId: string | null;
  title: string;
  patterns: string[];
  icon?: ViewerIconSource | null;
  icons?: ViewerIconSource[];
}

export interface PluginViewerCatalog {
  hostId: string;
  fileViewers: PluginFileViewer[];
  urlViewers: PluginUrlViewerServer[];
}

export type PreferredViewersMap = Record<string, string>;
export type PreferredUrlViewersMap = Record<string, string>;

// webview.asar 49173, 509236.JqMS.A / n. This never grants a URL association.
export function pluginLinkPreferenceKey(viewer: PluginUrlViewerServer): `mcp-plugin-links:${string}` {
  const key = viewer.pluginId == null
    ? { hostId: viewer.hostId, serverName: viewer.server, projectConfigScope: null }
    : [viewer.hostId, viewer.pluginId];
  return `mcp-plugin-links:${JSON.stringify(key)}`;
}

export function pluginLinkGroups(catalog: PluginViewerCatalog, preferences: PreferredUrlViewersMap) {
  type Row = { viewer: PluginUrlViewerServer; sites: Set<string> };
  const origins = new Map<string, URL[]>();
  for (const { serverKey, origin } of savedUrlOrigins(preferences)) {
    let url: URL;
    try { url = new URL(origin); } catch { continue; }
    if (url.origin !== origin || (url.protocol !== "https:" && url.protocol !== "http:")) continue;
    const saved = origins.get(serverKey);
    if (saved) saved.push(url);
    else origins.set(serverKey, [url]);
  }
  const groups = new Map<ReturnType<typeof pluginLinkPreferenceKey>, Row>();
  for (const viewer of catalog.urlViewers) {
    if (viewer.hostId !== catalog.hostId || !Array.isArray(viewer.patterns)) continue;
    const key = pluginLinkPreferenceKey(viewer);
    for (const url of origins.get(viewer.serverKey) ?? []) {
      if (!viewer.patterns.some(pattern => matchDeepLinkPattern(pattern, url.origin, "origin"))) continue;
      const row = groups.get(key) ?? { viewer, sites: new Set<string>() };
      row.sites.add(url.protocol === "https:" ? url.host : url.origin);
      groups.set(key, row);
    }
  }
  return Array.from(groups, ([key, { viewer, sites }]) => ({ key, viewer, sites: Array.from(sites).sort() }));
}

export function emptyPluginViewerCatalog(hostId = "local"): PluginViewerCatalog {
  return { hostId, fileViewers: [], urlViewers: [] };
}

export function normalizeViewerExtension(extension: string): string {
  return extension.trim().replace(/^\.+/, "").toLowerCase();
}

export function fileViewerBasename(filePath: string): string {
  const normalized = filePath.replace(/\\/g, "/");
  const idx = normalized.lastIndexOf("/");
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

/** Longest normalized extension of `viewer` matching `filename`, or "" if none matches. */
export function matchViewerExtension(
  filename: string,
  viewer: Pick<PluginFileViewer, "extensions">,
): string {
  const base = fileViewerBasename(filename).toLowerCase();
  return (
    viewer.extensions
      .map(normalizeViewerExtension)
      .filter((ext) => ext.length > 0 && base.endsWith(`.${ext}`))
      .sort((a, b) => b.length - a.length)[0] ?? ""
  );
}

/** Matching file viewers for `filename`, ordered by longest matched extension first. */
export function matchingFileViewers(
  filename: string,
  catalog: readonly PluginFileViewer[],
): PluginFileViewer[] {
  return catalog
    .map((fileViewer) => ({
      fileViewer,
      extension: matchViewerExtension(filename, fileViewer),
    }))
    .filter(({ extension }) => extension.length > 0)
    .sort((a, b) => b.extension.length - a.extension.length)
    .map(({ fileViewer }) => fileViewer);
}

/** Stable viewer identity string matching Codex's `nTsp.eX`. */
export function pluginViewerIdentity(
  viewer: Pick<PluginFileViewer, "server" | "tool" | "resourceUri" | "pluginId">,
): string {
  return JSON.stringify([
    viewer.server,
    viewer.tool.name,
    viewer.resourceUri,
    viewer.pluginId ?? null,
  ]);
}

export function preferredViewerStorageKey(hostId: string, extension: string): string {
  return JSON.stringify([hostId, normalizeViewerExtension(extension)]);
}

/**
 * Resolve effective saved file viewer for `(hostId, filename)` walking dot-suffixes
 * longest-first (matching Codex `nTsp.Bd`). Returns `"default"`, a matching installed
 * viewer identity, or `undefined` when unset or when the saved plugin is unavailable.
 */
export function resolvePreferredFileViewer(
  hostId: string,
  filename: string,
  matching: readonly PluginFileViewer[],
  preferredViewers: PreferredViewersMap,
): string | undefined {
  const base = fileViewerBasename(filename).toLowerCase();
  for (let dot = base.indexOf("."); dot !== -1; dot = base.indexOf(".", dot + 1)) {
    const suffix = base.slice(dot + 1);
    const saved = preferredViewers[JSON.stringify([hostId, suffix])];
    if (
      saved === BUILT_IN_VIEWER_SELECTION ||
      (typeof saved === "string" && matching.some((viewer) => pluginViewerIdentity(viewer) === saved))
    ) {
      return saved;
    }
  }
  return undefined;
}

/** Extensions saved for `hostId` in `preferredViewers` (sorted, deduplicated). */
export function savedViewerExtensionsForHost(
  hostId: string,
  preferredViewers: PreferredViewersMap,
): string[] {
  const set = new Set<string>();
  for (const key of Object.keys(preferredViewers)) {
    try {
      const parsed = JSON.parse(key);
      if (
        Array.isArray(parsed) &&
        parsed.length === 2 &&
        typeof parsed[0] === "string" &&
        typeof parsed[1] === "string" &&
        parsed[0] === hostId
      ) {
        const ext = normalizeViewerExtension(parsed[1]);
        if (ext.length > 0) set.add(ext);
      }
    } catch {
      // Ignore malformed keys.
    }
  }
  return Array.from(set).sort((a, b) => a.localeCompare(b));
}

/** Union of saved extensions for `hostId` and installed plugin extensions on `hostId`. */
export function visibleViewerExtensionsForHost(
  hostId: string,
  preferredViewers: PreferredViewersMap,
  catalog: readonly PluginFileViewer[],
): string[] {
  const set = new Set<string>(savedViewerExtensionsForHost(hostId, preferredViewers));
  for (const viewer of catalog) {
    if (viewer.hostId && viewer.hostId !== hostId) continue;
    for (const rawExt of viewer.extensions) {
      const ext = normalizeViewerExtension(rawExt);
      if (ext.length > 0) set.add(ext);
    }
  }
  return Array.from(set).sort((a, b) => a.localeCompare(b));
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function globToRegExp(pattern: string): RegExp {
  const regexBody = pattern
    .split("*")
    .map(escapeRegExp)
    .join(".*");
  return new RegExp(`^${regexBody}$`, "i");
}

function fallbackMatchDeepLinkPattern(
  pattern: string,
  target: string,
  mode: "url" | "origin",
): boolean {
  try {
    const parsedTarget = new URL(target);
    const trimmed = pattern.trim();
    const schemeMatch = trimmed.match(/^(https?):\/\/([^/?#]+)(.*)$/i);
    if (!schemeMatch) return false;
    const [, patternProto, patternHostPort, patternRest] = schemeMatch;
    if (`${patternProto.toLowerCase()}:` !== parsedTarget.protocol.toLowerCase()) {
      return false;
    }
    const targetHostPort = parsedTarget.port
      ? `${parsedTarget.hostname}:${parsedTarget.port}`
      : parsedTarget.hostname;
    const hostMatched =
      globToRegExp(patternHostPort).test(targetHostPort) ||
      globToRegExp(patternHostPort).test(parsedTarget.hostname);
    if (!hostMatched) return false;
    if (mode === "origin") return true;
    const normalizedRest = patternRest || "/*";
    const targetRest = `${parsedTarget.pathname}${parsedTarget.search}${parsedTarget.hash}`;
    return globToRegExp(normalizedRest).test(targetRest);
  } catch {
    return false;
  }
}

/**
 * Matches a deep-link URL pattern against a URL or origin (1:1 with Codex `UglC.F0`),
 * using native `URLPattern` when available and a safe glob fallback otherwise.
 */
export function matchDeepLinkPattern(
  pattern: string,
  target: string,
  mode: "url" | "origin" = "url",
): boolean {
  const URLPatternCtor = (globalThis as unknown as {
    URLPattern?: new (input: string | { protocol?: string; hostname?: string; port?: string }) => {
      protocol: string;
      hostname: string;
      port: string;
      test(input: string): boolean;
    };
  }).URLPattern;

  if (typeof URLPatternCtor === "function") {
    try {
      const compiled = new URLPatternCtor(pattern);
      if (mode === "origin") {
        const { protocol, hostname, port } = compiled;
        return new URLPatternCtor({ protocol, hostname, port }).test(target);
      }
      return compiled.test(target);
    } catch {
      return false;
    }
  }
  return fallbackMatchDeepLinkPattern(pattern, target, mode);
}

export interface SavedUrlOriginEntry {
  preferenceKey: string;
  origin: string;
  serverKey: string;
}

/** Saved `mcp-deep-link-server:<origin>` preferences sorted by preference key. */
export function savedUrlOrigins(
  preferredUrlViewers: PreferredUrlViewersMap,
): SavedUrlOriginEntry[] {
  return Object.entries(preferredUrlViewers)
    .filter(
      ([key, value]) =>
        key.startsWith(MCP_DEEP_LINK_SERVER_PREFIX) &&
        key.length > MCP_DEEP_LINK_SERVER_PREFIX.length &&
        typeof value === "string" &&
        value.length > 0,
    )
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([preferenceKey, serverKey]) => ({
      preferenceKey,
      origin: preferenceKey.slice(MCP_DEEP_LINK_SERVER_PREFIX.length),
      serverKey,
    }));
}

/** Matching URL viewer servers (map of serverKey -> serverTitle) for an origin. */
export function matchingUrlServersForOrigin(
  origin: string,
  urlViewers: readonly PluginUrlViewerServer[],
): Map<string, string> {
  const servers = new Map<string, string>();
  for (const viewer of urlViewers) {
    if (viewer.patterns.some((pattern) => matchDeepLinkPattern(pattern, origin, "origin"))) {
      if (!servers.has(viewer.serverKey)) {
        servers.set(viewer.serverKey, viewer.serverTitle);
      }
    }
  }
  return servers;
}

/**
 * Resolve an explicitly saved URL deep-link plugin viewer for `url`.
 * Returns `null` if no preference is saved for the URL's origin, if the saved server
 * is no longer installed, or if none of its deepLink patterns match `url`.
 */
export function resolvePreferredUrlViewer(
  url: string,
  urlViewers: readonly PluginUrlViewerServer[],
  preferredUrlViewers: PreferredUrlViewersMap,
): { viewer: PluginUrlViewerServer; preferenceKey: string } | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return null;
  }
  const preferenceKey = `${MCP_DEEP_LINK_SERVER_PREFIX}${parsed.origin}`;
  const savedServerKey = preferredUrlViewers[preferenceKey];
  if (!savedServerKey) return null;

  const matched = urlViewers.find(
    (viewer) =>
      viewer.serverKey === savedServerKey &&
      viewer.patterns.some((pattern) => matchDeepLinkPattern(pattern, url, "url")),
  );
  return matched ? { viewer: matched, preferenceKey } : null;
}

const serializedQueues = new WeakMap<object, Promise<void>>();

/**
 * Serialized read-modify-write queue (matching Codex `GWdg.$`) so concurrent
 * preference updates merge cleanly without lost updates.
 */
export function enqueueSerializedPreferenceWrite<T>(
  queueOwner: object,
  operation: () => Promise<T>,
): Promise<T> {
  const previous = serializedQueues.get(queueOwner) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(async () => {
    // Zoa6.$ writes a complete map. Keep the read and write in one turn
    // across same-origin windows as well as within this renderer.
    if (typeof navigator === "undefined" || !navigator.locks) return operation();
    return navigator.locks.request("minicode:viewer-preferences", operation);
  });
  const settled = next.then(
    () => undefined,
    () => undefined,
  );
  serializedQueues.set(queueOwner, settled);
  void settled.finally(() => {
    if (serializedQueues.get(queueOwner) === settled) {
      serializedQueues.delete(queueOwner);
    }
  });
  return next;
}
