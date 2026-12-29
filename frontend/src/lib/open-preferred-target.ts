import { desktop, getDesktopPreferences, isDesktop, openExternal, type DesktopPreferences, type FileOpenTargetId, type OpenPreferredPathOptions } from "../desktop/runtime";
import { openWebInBrowser, type BrowserOpenDisposition } from "../chat/open-web-in-browser";
import { openWebTarget } from "../chat/open-web-target";
import { browserOwnerId } from "../stores/browser-workbench";
import { openWorkspaceSourceFile } from "../workspace/open-workspace-folder";
import { normalizeWorkspacePath, workspaceRootsEqual } from "./workspace-path";
import { pushToast } from "../overlays/ToastContainer";
import { useAppStore } from "../stores";
import { hasBuiltInFileViewer } from "./built-in-file-viewer";
import nativeFileExtensions from "../../../desktop/native-open-file-extensions.json";
import { matchesExternalBrowserClick, resolveWebLinkClickDisposition, type LinkClickModifiers } from "./shortcut-navigation";
import { currentSettingsHost } from "../protocol/settings-host";
import {
  BUILT_IN_VIEWER_SELECTION,
  matchingFileViewers,
  MCP_DEEP_LINK_SERVER_PREFIX,
  pluginLinkPreferenceKey,
  pluginViewerIdentity,
  resolvePreferredFileViewer,
  resolvePreferredUrlViewer,
  savedViewerExtensionsForHost,
} from "./plugin-viewer-preferences";
import {
  getCachedPluginViewerCatalog,
  openPluginFileViewerApp,
  openPluginUrlViewerApp,
  readFileViewerPreferencesForOpen,
  readPluginViewerPreferences,
  resolveHostViewerCatalog,
} from "./plugin-viewer-store";

export function isNativeExternalFile(path: string) {
  const name = path.split(/[\\/]/).at(-1)!;
  const separator = name.lastIndexOf(".");
  return separator > 0 && nativeFileExtensions.includes(name.slice(separator + 1).toLowerCase());
}

export function preferredFileTargetForWorkspace(preferences: DesktopPreferences, workspaceRoot: string) {
  return Object.entries(preferences.fileOpenTargetPerPath).find(([path]) => workspaceRootsEqual(path, workspaceRoot))?.[1] ?? preferences.fileOpenTarget;
}

export interface PluginFileViewerOpenOptions extends OpenPreferredPathOptions {
  hostId?: string;
  isCurrent?: () => boolean;
  openBuiltIn?: () => boolean;
}

function captureViewerOwner() {
  const { conversationId, activeConversationDraftId, workingDirectory } = useAppStore.getState();
  const host = currentSettingsHost().id;
  return () => {
    const state = useAppStore.getState();
    return state.conversationId === conversationId && state.activeConversationDraftId === activeConversationDraftId
      && state.workingDirectory === workingDirectory && !state.pendingConversationSwitchId && currentSettingsHost().id === host;
  };
}

/** Shared saved-viewer route used before either side-panel or native fallback. */
export async function tryOpenWithPluginFileViewer(
  absolutePath: string,
  root: string,
  options: PluginFileViewerOpenOptions = {},
): Promise<boolean> {
  const isCurrent = options.isCurrent ?? captureViewerOwner();
  if (
    !isCurrent() ||
    options.targetId != null ||
    options.persistPreferredTargetPath != null ||
    options.column != null ||
    options.fileViewer === BUILT_IN_VIEWER_SELECTION
  ) {
    return false;
  }
  const hostId = options.hostId ?? currentSettingsHost().id;
  const hasExplicitViewer = typeof options.fileViewer === "string" && options.fileViewer.length > 0;
  let preferences = hasExplicitViewer ? null : await readFileViewerPreferencesForOpen();
  if (!isCurrent()) return false;
  // orpw.N → AwDt.p: only a side-panel file without a built-in handler
  // can offer the first matching extension without a saved preference.
  const fallback = options.openBuiltIn && !hasBuiltInFileViewer(absolutePath) ? options.openBuiltIn : undefined;
  if (!fallback && preferences && savedViewerExtensionsForHost(hostId, preferences.preferredViewers).length === 0) {
    return false;
  }
  const cached = getCachedPluginViewerCatalog(hostId, root || null);
  const catalog = cached ?? await resolveHostViewerCatalog(hostId, root || null);
  if (!isCurrent()) return false;
  const matching = matchingFileViewers(absolutePath, catalog.fileViewers);
  if (matching.length === 0) return false;
  // AwDt.p reads Zoa6.B at selection time. A cold catalog request may span
  // a preference change in another window, outside this renderer’s queue.
  if (preferences && (!cached || !preferences.isCurrent())) {
    preferences = await readFileViewerPreferencesForOpen();
    if (!isCurrent()) return false;
  }
  const selection = preferences
    ? resolvePreferredFileViewer(hostId, absolutePath, matching, preferences.preferredViewers)
    : options.fileViewer;
  if (selection === BUILT_IN_VIEWER_SELECTION) return false;
  const approvalFallback = selection == null ? fallback : undefined;
  const viewer = approvalFallback ? matching[0] : matching.find((candidate) => pluginViewerIdentity(candidate) === selection);
  if (!viewer) return false;
  const conversationId =
    options.conversationId || useAppStore.getState().conversationId || "viewer";
  await openPluginFileViewerApp(viewer, {
    path: absolutePath,
    workspaceRoot: root || undefined,
    conversationId,
    hostId,
    approvalFallback,
    isCurrent,
  });
  return true;
}

export async function openPreferredFile(path: string, workspaceRoot?: string, line?: number, onOpenInApp?: () => void, options: OpenPreferredPathOptions = {}) {
  if (workspaceRoot === "") return;
  const normalized = normalizeWorkspacePath(path);
  const root = workspaceRoot ?? useAppStore.getState().workingDirectory;
  const absolutePath = normalized.startsWith("/") || /^[A-Za-z]:\//.test(normalized) ? normalized : `${normalizeWorkspacePath(root)}/${normalized}`;
  if (line == null) {
    const isCurrent = captureViewerOwner();
    try {
      if (await tryOpenWithPluginFileViewer(absolutePath, root, { ...options, isCurrent }) || !isCurrent()) return;
    } catch (error) {
      if (isCurrent()) pushToast(error instanceof Error ? error.message : String(error), "error");
      return;
    }
  }
  if (!isDesktop()) { openWorkspaceSourceFile(path, workspaceRoot, line); return; }
  try {
    const result = await desktop()!.openPreferredPath(absolutePath, line, { workspaceRoot: root, ...options });
    if (result.openInEditor) {
      if (onOpenInApp) onOpenInApp();
      else openWorkspaceSourceFile(result.path, workspaceRoot, line);
    }
  } catch (error) { pushToast(error instanceof Error ? error.message : String(error), "error"); }
}

export async function openPreferredWorkspace(workspaceRoot: string, targetId: FileOpenTargetId) {
  try {
    await desktop()!.openPreferredPath(workspaceRoot, undefined, {
      targetId, workspaceRoot, persistPreferredTargetPath: workspaceRoot,
    });
  } catch (error) { pushToast(error instanceof Error ? error.message : String(error), "error"); }
}

export interface WebLinkOpenOptions {
  disposition?: BrowserOpenDisposition;
  openTarget?: "in-app-browser" | "external-browser";
}

export type WebLinkClickEvent = LinkClickModifiers & {
  button?: number;
  preventDefault?: () => void;
};

export function openWebLinkFromClick(url: string, event?: WebLinkClickEvent, conversationId?: string): boolean {
  const disposition = event ? resolveWebLinkClickDisposition(event) : undefined;
  if (isDesktop()) {
    event?.preventDefault?.();
    const modifiers = event
      ? { ctrlKey: event.ctrlKey, metaKey: event.metaKey, altKey: event.altKey, shiftKey: event.shiftKey }
      : undefined;
    void openPreferredWebLink(url, conversationId || undefined, modifiers, disposition ? { disposition } : undefined);
    return true;
  }
  const opened = disposition
    ? openWebTarget(url, { conversationId: conversationId || undefined, disposition })
    : openWebTarget(url);
  if (opened) event?.preventDefault?.();
  return opened;
}

async function tryOpenWithPluginUrlViewer(
  url: string,
  parsed: URL,
  preferredUrlViewers: Record<string, string> | undefined,
  conversationId: string,
): Promise<boolean> {
  if (!preferredUrlViewers) return false;
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  const originKey = `${MCP_DEEP_LINK_SERVER_PREFIX}${parsed.origin}`;
  if (!preferredUrlViewers[originKey]) return false;
  const isCurrent = captureViewerOwner();
  const hostId = currentSettingsHost().id;
  const workspaceRoot = useAppStore.getState().workingDirectory || null;
  const catalog = await resolveHostViewerCatalog(hostId, workspaceRoot);
  const resolved = resolvePreferredUrlViewer(url, catalog.urlViewers, preferredUrlViewers);
  // A catalog request can outlive a plugin switch, an origin binding or the
  // initiating conversation. Revalidate before handing off the URL.
  const current = resolved && isDesktop() ? await getDesktopPreferences() : null;
  if (!isCurrent()) throw new Error("会话已切换，请回到原请求后打开链接。");
  if (!resolved || resolved.viewer.hostId !== hostId) return false;
  if (current && (current.preferredUrlViewers?.[originKey] !== resolved.viewer.serverKey
    || current[pluginLinkPreferenceKey(resolved.viewer)] === false)) return false;
  await openPluginUrlViewerApp(resolved.viewer, {
    url,
    workspaceRoot: workspaceRoot || undefined,
    conversationId,
    hostId,
  });
  return true;
}

export async function openPreferredWebLink(url: string, conversationId?: string, click?: LinkClickModifiers, options?: WebLinkOpenOptions): Promise<boolean> {
  if (!isDesktop()) {
    try {
      const parsed = new URL(url);
      if (options?.openTarget == null && options?.disposition == null) {
        const { preferredUrlViewers } = await readPluginViewerPreferences();
        const convId = conversationId || useAppStore.getState().conversationId || "viewer";
        if (await tryOpenWithPluginUrlViewer(url, parsed, preferredUrlViewers, convId)) {
          return true;
        }
      }
    } catch (error) {
      pushToast(error instanceof Error ? error.message : String(error), "error");
      return false;
    }
    window.open(url, "_blank", "noopener,noreferrer");
    return true;
  }
  const owner = conversationId ?? browserOwnerId(useAppStore.getState());
  try {
    const parsed = new URL(url);
    const preferences = await getDesktopPreferences();
    const externalShortcutPressed = Boolean(
      click && matchesExternalBrowserClick(click, preferences.externalBrowserLinkShortcut),
    );
    const state = useAppStore.getState();
    if ((owner && browserOwnerId(state) !== owner) || state.pendingConversationSwitchId) {
      throw new Error("会话已切换，请回到原请求后打开链接。");
    }
    if (options?.openTarget == null && options?.disposition == null && !externalShortcutPressed) {
      if (
        await tryOpenWithPluginUrlViewer(
          url,
          parsed,
          preferences.preferredUrlViewers,
          owner || state.conversationId || "viewer",
        )
      ) {
        return true;
      }
    }
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname);
    // er4: explicit targets and the exact external shortcut precede a new
    // tab's native in-app destination; ordinary clicks retain URL preferences.
    const target = options?.openTarget ?? (externalShortcutPressed
      ? "external-browser" : options?.disposition ? "in-app-browser" : local ? preferences.localUrlOpenTarget : preferences.urlOpenTarget);
    if (target === "external-browser") await openExternal(url);
    else if (!(options?.disposition ? openWebInBrowser(url, { conversationId: owner, disposition: options.disposition }) : openWebInBrowser(url))) {
      throw new Error("请先选择一个对话，再打开内置浏览器页面。");
    }
    return true;
  } catch (error) { pushToast(error instanceof Error ? error.message : String(error), "error"); return false; }
}

/** Open an official OAuth / provider consent page in the system's default browser. */
export async function openAuthWebLink(url: string): Promise<boolean> {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      throw new Error("不支持的授权链接协议。");
    }
    if (!isDesktop()) {
      window.open(url, "_blank", "noopener,noreferrer");
      return true;
    }
    await openExternal(url);
    return true;
  } catch (error) {
    pushToast(error instanceof Error ? error.message : String(error), "error");
    return false;
  }
}
