import { BrowserTab as BrowserTabFace, type BrowserTabSummary } from "./BrowserTab";
import { BrowserTabDragPreview, type BrowserTabDrag } from "./BrowserTabDragPreview";
import { FloatingComposerContext } from "../shell/floating-composer";
import { DetachedBrowserTitlebar } from "../shell/DetachedBrowserTitlebar";
export type { BrowserTabSummary } from "./BrowserTab";
import { translateApp, useI18n } from "../i18n";
import { BrowserNavigationButton } from "./BrowserNavigationButton";
import { BrowserAnnotationButton } from "./BrowserAnnotationButton";
import { BrowserBookmarkButton, type BrowserBookmarkHandle } from "./BrowserBookmarkButton";
import { BrowserBookmarkCommands, type BookmarkCommands } from "./BrowserBookmarkCommands";
import { BrowserBookmarkBar } from "./BrowserBookmarkBar";
import type { BrowserBookmarkMenuActions } from "./BrowserBookmarkMenu";
import { useBrowserBookmarkLibrary } from "./useBrowserBookmarkLibrary";
import { Tip } from "../components/Tooltip";
import { MoreHorizontal, OpenExternalArrow, RefreshCw as ReloadIcon, SiteCertificateAlert, Sliders, X as StopIcon } from "../lib/codex-source-icons";
import {
  ArrowUp,
  Bug,
  Crosshair,
  FileDiff,
  FolderOpen,
  Globe2,
  LoaderCircle,
  MessageSquarePlus,
  Network,
  PanelRight,
  Plus,
  RefreshCw,
  Scan,
  Star,
  TerminalSquare,
  Volume2,
  VolumeX,
  X,
} from "../lib/icons";
import { forwardRef, useCallback, useContext, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { ContextMenu } from "../components/ContextMenu";
import { BrowserPermissionPrompt, type PendingSitePermissionPrompt, type PermissionDecision } from "./BrowserPermissionPrompt";
import { usePanelVisible } from "../shell/panel-visibility";
import { useCodeReviewRoute } from "../lib/code-review-navigation";
import { useSidebarModeMenu as useBrowserOptionsTrigger } from "../shell/SidebarModeMenu";
import {
  browserHistorySearch,
  desktop,
  embeddedBrowserActivate,
  embeddedBrowserCapture,
  embeddedBrowserClose,
  embeddedBrowserGetSettings,
  embeddedBrowserInspect,
  embeddedBrowserList,
  embeddedBrowserNavigate,
  embeddedBrowserOpenLocalHtml,
  embeddedBrowserRunAction,
  embeddedBrowserSetBounds,
  isDesktop,
  onEmbeddedBrowserEvent,
  onEmbeddedBrowserSettingsChanged,
  onEmbeddedBrowserTeardownRequest,
  openExternal,
  runtime,
  type BrowserCrashInfo,
  type BrowserHistoryVisit,
  type BrowserLoadError,
  type BrowserNavigationSnapshotEntry,
  type BrowserOverlayAnchor,
  type BrowserSavedComment,
  type EmbeddedBrowserState,
} from "../desktop/runtime";
import { normalizeBrowserInput, parseHttpUrl, parseLocalFileUrl } from "../lib/network-target";
import { previewUrlsShareOrigin } from "../lib/preview-projection";
import { workspaceRootsEqual } from "../lib/workspace-path";
import { BrandIcon } from "../components/BrandIcon";
import { SelectMenu } from "../components/SelectMenu";
import { useAppStore } from "../stores";
import { useTurnChanges } from "../chat/useTurnChanges";
import { openArtifactPreview, openAttachmentPreview, openWorkspaceFilePreview } from "../chat/open-attachment-preview";
import { openNewSideChat } from "../chat/open-side-chat";
import { NewTabRecents, type NewTabRecentArtifact } from "./NewTabRecents";
import { sendChatMessage } from "../chat/send-chat-message";
import { submitBrowserComment, type BrowserCommentDelivery } from "../chat/browser-comment-submit";
import { browserSelections } from "../chat/browser-comment-preview";
import { buildContextPayload } from "../composer/context-payload";
import { captureSteerTurnId } from "../lib/steer-command";
import {
  acknowledgeBrowserRequest,
  discardClosedBrowserPresentation,
  isBackgroundBrowserPage,
  subscribeBrowserRequests,
} from "../chat/open-web-in-browser";
import "./BrowserPanel.css";
import { useDesktopPreferences } from "../hooks/useDesktopPreferences";
import { useBrowserPageZoom, useBrowserZoomShortcuts } from "./browser-zoom";
import { BrowserZoomBanner } from "./BrowserOptionsMenu";
import { BrowserDeviceToolbar, BrowserDeviceResizeHandles, browserDeviceLayout, BrowserFindBar, BrowserPageActions, BrowserSiteInfo, DEFAULT_DEVICE_VIEWPORT, type BrowserDeviceLayout, type BrowserDeviceViewport } from "./BrowserPageActions";
import { BrowserDesignPanel } from "./BrowserDesignPanel";
import { BrowserCommentOverlay } from "./BrowserCommentOverlay";
import { markersHidden, useBrowserAnnotationToolbar, useBrowserToolbarLabels } from "./use-browser-annotation-toolbar";
import { BrowserDownloadsControl } from "./BrowserDownloadsPopover";
import { BrowserErrorSurface } from "./BrowserErrorSurface";
import { BrowserAgentControlBar, BrowserAgentCursorLayer, BrowserCuaPipControl, type BrowserAgentViewportLock } from "./BrowserAgentControlOverlay";
import { PreviewServerManager } from "./PreviewServerManager";
import { pushToast } from "../overlays/ToastContainer";
import { captureBrowserAnnotationAttachments } from "./browser-annotation-capture";
import { liveConversationWorkbenchState } from "../stores/ui-slice";
import { formatShortcut, matchesShortcut } from "../lib/keyboard-shortcuts";
import {
  browserOwnerId,
  browserWorkbenchLayout,
  currentBrowserOwnerId,
  handleHostBrowserTeardownRequest,
  projectBrowserWorkbenchEvent,
  publishBrowserMediaActivity,
  readBrowserWorkbench,
  reconcilePersistedBrowserWorkbench,
  restoreBrowserWorkbenchTab,
  writeBrowserWorkbench,
  type BrowserMediaActivityEntry,
} from "../stores/browser-workbench";
export {
  getGlobalBrowserMediaActivities,
  subscribeGlobalBrowserMediaActivities,
  type BrowserMediaActivityEntry,
} from "../stores/browser-workbench";
import {
  BROWSER_BOOKMARKS_UPDATED_EVENT,
  subscribeBookmarksBarVisibility,
  loadBookmarksBarVisibility,
  saveBookmarksBarVisibility,
  type BookmarksBarVisibility,
  computeBrowserAutocompleteSuggestions,
  hasDesktopBookmarkStore,
  loadBrowserBookmarks,
  normalizeBookmarkUrl,
  removeBrowserBookmark,
  removeDesktopBrowserBookmarks,
  saveBrowserBookmarks,
  syncDesktopBrowserBookmarks,
  type BrowserAutocompleteItem,
  type BrowserBookmark,
} from "./browser-bookmarks";


interface BrowserTab {
  id: string;
  title: string;
  url: string;
  draftUrl: string;
  pendingNavigationUrl?: string;
  navigationGeneration?: number;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  faviconUrl?: string;
  browserStorageId?: string;
  isSuspended?: boolean;
  sessionState?: EmbeddedBrowserState["sessionState"];
  committedUrl?: string;
  navigation?: {
    currentIndex: number | null;
    entries: BrowserNavigationSnapshotEntry[];
  };
  error?: string;
  restoreFailed?: boolean;
  loadError?: BrowserLoadError | null;
  unresponsive?: boolean;
  crashed?: BrowserCrashInfo | null;
  audioMuted?: boolean;
  audible?: boolean;
}

// c5vc.G measures the actual controls. A download, a permission prompt, or
// entering edit mode can change the spare room without resizing the sidebar.
function useBrowserToolbarWidths(toolbar: React.RefObject<HTMLElement>, mounted: boolean) {
  useLayoutEffect(() => {
    const root = toolbar.current;
    if (!root || !mounted) return;
    const measure = (group: HTMLElement, width: number) => {
      const key = group.dataset.browserControls === "leading" ? "--browser-leading-width" : "--browser-trailing-width";
      const style = group.parentElement?.style;
      const value = Math.round(width) + "px";
      if (style && style.getPropertyValue(key) !== value) style.setProperty(key, value);
    };
    const observer = new ResizeObserver(entries => {
      for (const entry of entries) {
        const group = entry.target as HTMLElement;
        measure(group, entry.borderBoxSize?.[0]?.inlineSize ?? group.offsetWidth);
      }
    });
    root.querySelectorAll<HTMLElement>("[data-browser-controls]").forEach(group => {
      observer.observe(group, { box: "border-box" });
      measure(group, group.offsetWidth);
    });
    return () => observer.disconnect();
  }, [toolbar, mounted]);
}

function isLocalHtmlAddress(raw: string) {
  const local = parseLocalFileUrl(raw);
  return !!local && /\.html?$/i.test(local.pathname);
}

const parseOriginSafe = (url: string): string | null => {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.origin : null;
  } catch {
    return null;
  }
};

const isDetachedBrowserWindow = (): boolean => {
  const nav = window.__MINICODE_RUNTIME__?.initialNavigation as {
    detached?: boolean;
    detachedKind?: string;
    sourceWindowInstanceId?: string;
  } | undefined;
  return Boolean((nav?.detached || nav?.sourceWindowInstanceId) && (!nav.detachedKind || nav.detachedKind === "browser"));
};

type InspectorKind = "console" | "network";

interface BrowserOcclusionState {
  id: string;
  owner: string;
  ownerGeneration: number;
  pageGeneration: number;
  navigationRequest: number | undefined;
  navigationGeneration: number | undefined;
  url: string;
  loading: boolean;
}

const IPC_ERROR_PREFIX_RE = /^(?:(?:[A-Za-z]*Error:\s*)?Error invoking remote method '[^']+':\s*)+(?:[A-Za-z]*Error:\s*)?/i;

function formatBrowserAnnotationCaptureError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error ?? "");
  const stripped = raw.replace(IPC_ERROR_PREFIX_RE, "").trim();
  if (!stripped || /Error invoking remote method|minicode:embeddedBrowser/i.test(stripped)) {
    return translateApp("批注截图失败，请重试。");
  }
  return stripped;
}

// Only a painted tooltip can obscure the guest. Accessible descriptions
// with role="tooltip" alone must not trigger an offscreen capture.
const RENDERER_OVERLAYS = '[role="menu"], [role="listbox"], [role="dialog"], .mc-tip-bubble, .toast-container, .mc-browser-diagnostic-page, .mc-browser-zoom-banner, .mc-browser-download-peek, .mc-browser-cua-pip-popover';
const COMPOSER_REGION = ".chat-pane-composer-region";
const FLOATING_COMPOSER = `.workbench-primary[data-floating="true"]:not([data-floating-composer-hidden]) ${COMPOSER_REGION}`;
const SIDEBAR_RESIZE_TARGET = ".mc-sidebar-right-resize-target";
const FLOATING_LEFT_PANEL = "[data-app-shell-floating-left-panel]";
const DRAG_PREVIEWS = "[data-app-shell-tab-drag-preview], [data-browser-bookmark-drag-preview]";
const RENDERER_BOUNDS_ELEMENTS = `${RENDERER_OVERLAYS}, ${COMPOSER_REGION}, ${SIDEBAR_RESIZE_TARGET}, ${FLOATING_LEFT_PANEL}, ${DRAG_PREVIEWS}`;
const DISMISSED_SITES_STORAGE_KEY = "minicode.browserDismissedSites";

interface SuggestedBrowserSite {
  origin: string;
  url: string;
  label: string;
  score: number;
  lastVisit: number;
}

const readDismissedSites = (): string[] => {
  try {
    const raw = localStorage.getItem(DISMISSED_SITES_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
};

const summarizeSuggestedSites = (visits: BrowserHistoryVisit[], dismissed: string[]): SuggestedBrowserSite[] => {
  const hidden = new Set(dismissed);
  const grouped = new Map<string, SuggestedBrowserSite>();
  for (const visit of visits) {
    let parsed: URL;
    try {
      parsed = new URL(visit.url);
    } catch {
      continue;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
    const origin = parsed.origin;
    if (hidden.has(origin)) continue;
    const label = (visit.title || "").trim() || parsed.hostname.replace(/^www\./, "");
    const existing = grouped.get(origin);
    if (!existing) {
      grouped.set(origin, { origin, url: visit.url, label, score: 1, lastVisit: visit.visitTime });
      continue;
    }
    existing.score += 1;
    if (visit.visitTime > existing.lastVisit) {
      existing.lastVisit = visit.visitTime;
      existing.url = visit.url;
      if ((visit.title || "").trim()) existing.label = visit.title.trim();
    }
  }
  return Array.from(grouped.values())
    .sort((left, right) => right.score - left.score || right.lastVisit - left.lastVisit)
    .slice(0, 8);
};

const navigateTabList = (event: KeyboardEvent<HTMLDivElement>) => {
  if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
  const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
  if (buttons.length === 0) return;
  event.preventDefault();
  const current = buttons.indexOf(document.activeElement as HTMLButtonElement);
  const next = event.key === "Home"
    ? 0
    : event.key === "End"
      ? buttons.length - 1
      : current < 0
        ? (event.key === "ArrowLeft" ? buttons.length - 1 : 0)
        : (current + (event.key === "ArrowLeft" ? -1 : 1) + buttons.length) % buttons.length;
  buttons[next]?.focus();
  buttons[next]?.click();
};

const pageKeyBelongsToTab = (key: string, tabId: string): boolean => {
  try {
    const parsed = JSON.parse(key);
    if (Array.isArray(parsed) && parsed.length >= 2 && parsed[1] === tabId) return true;
  } catch {
    // Fall back to colon-delimited key format (`conv:tabId:url`).
  }
  const parts = key.split(":");
  return parts.length >= 2 && parts[1] === tabId;
};

const omitTabPageKeys = <T,>(record: Record<string, T>, tabId: string): Record<string, T> => {
  let changed = false;
  const next: Record<string, T> = {};
  for (const [key, value] of Object.entries(record)) {
    if (pageKeyBelongsToTab(key, tabId)) {
      changed = true;
      continue;
    }
    next[key] = value;
  }
  return changed ? next : record;
};

const omitTabIdKey = <T,>(record: Record<string, T>, tabId: string): Record<string, T> => {
  if (!(tabId in record)) return record;
  const next = { ...record };
  delete next[tabId];
  return next;
};

interface BrowserDiagnosticItem {
  durationMs?: number;
  timestamp?: number;
  level?: number | string;
  message?: string;
  line?: number;
  sourceId?: string;
  url?: string;
  method?: string;
  statusCode?: number;
  resourceType?: string;
  fromCache?: boolean;
  error?: string;
}

interface PickedElement {
  source?: { path: string; line: number; column?: number };
  tagName?: string;
  pageScroll?: { x: number; y: number };
  viewportPoint?: { x: number; y: number };
  selector: string;
  rect: { x: number; y: number; width: number; height: number };
  viewport: { width: number; height: number; devicePixelRatio?: number };
  text?: string;
}

const commentAnchor = (value: PickedElement): Partial<BrowserOverlayAnchor> => ({
  selector: value.selector,
  text: value.text || value.selector || translateApp("选中的区域"),
  rect: value.rect,
  tagName: value.tagName,
  pageScroll: value.pageScroll,
  viewportPoint: value.viewportPoint,
  viewportSize: { width: value.viewport.width, height: value.viewport.height },
  source: value.source,
});

interface AnnotationDraft {
  elements?: PickedElement[];
  open: boolean;
  note: string;
  selector: string;
  pickedElement: PickedElement | null;
}

const EMPTY_ANNOTATION_DRAFT: AnnotationDraft = { open: false, note: "", selector: "", pickedElement: null };

const diagnosticTimestamp = (timestamp?: number) => timestamp
  ? new Date(timestamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })
  : "";

const diagnosticSource = (item: BrowserDiagnosticItem) => {
  const source = item.sourceId ?? "";
  const match = /^(?:https?:\/\/[^/]+)\/(@fs\/)?(src\/[^?#]+|[^?#]+\.[cm]?[jt]sx?)(?:[?#].*)?$/.exec(source);
  if (!match || (!match[1] && !match[2].startsWith("src/"))) return null;
  return { path: decodeURIComponent(match[2]), line: item.line ?? 1 };
};

const blankTab = (id = createTabId()): BrowserTab => ({
  id,
  title: translateApp("新标签页"),
  url: "",
  draftUrl: "",
  loading: false,
  canGoBack: false,
  canGoForward: false,
});

function createTabId(): string {
  return `browser_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

export { normalizeBrowserInput } from "../lib/network-target";

const LOCAL_BROWSER_HOSTS = new Set(["localhost", "127.0.0.1", "0.0.0.0", "[::1]", "::1"]);

const isLocalBrowserHostname = (hostname: string): boolean => {
  const lower = hostname.toLowerCase();
  return lower.endsWith(".localhost") || LOCAL_BROWSER_HOSTS.has(lower);
};

export function formatUnfocusedBrowserAddress(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) return "";
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "file:") {
      let pathname = parsed.pathname;
      try {
        pathname = decodeURIComponent(pathname);
      } catch {
        // Keep original pathname when percent-encoding is malformed.
      }
      const normalizedPath = /^\/[A-Za-z]:\//.test(pathname) ? pathname.slice(1) : pathname;
      return parsed.host.length === 0 ? normalizedPath : `//${parsed.host}${normalizedPath}`;
    }
    if ((parsed.protocol === "http:" || parsed.protocol === "https:") && isLocalBrowserHostname(parsed.hostname)) {
      const withoutScheme = parsed.toString().replace(/^https?:\/\//i, "");
      return parsed.pathname === "/" && parsed.search.length === 0 && parsed.hash.length === 0
        ? withoutScheme.slice(0, -1)
        : withoutScheme;
    }
    if (parsed.protocol === "https:") {
      return parsed.host.replace(/^www\./i, "");
    }
    if (parsed.protocol === "http:") {
      return `http://${parsed.host}`;
    }
  } catch {
    // Fall through to raw trimmed URL.
  }
  return trimmed;
}

// Codex 26.1212.21740, 519331 nC/nw: expose the beginning of the selected URL.
const selectBrowserAddress = (input: HTMLInputElement) => {
  input.setSelectionRange(0, input.value.length, "forward");
  input.scrollLeft = 0;
};

const updateTabFromEvent = (tab: BrowserTab, event: EmbeddedBrowserState): BrowserTab => {
  if (event.type === "unresponsive") {
    return { ...tab, unresponsive: true };
  }
  if (event.type === "responsive") {
    return { ...tab, unresponsive: false };
  }
  if (event.type === "crashed") {
    return {
      ...tab,
      loading: false,
      unresponsive: false,
      crashed: event.crashed ?? { reason: "crashed", url: event.url || tab.url },
      error: event.error || translateApp("页面进程意外崩溃。"),
    };
  }
  if (event.type === "recovered") {
    return {
      ...tab,
      error: undefined,
      loadError: null,
      unresponsive: false,
      crashed: null,
    };
  }
  // Late status events from a cancelled history restoration must not clear
  // the retry action. A new load or another document supersedes the failure.
  if (tab.restoreFailed && (event.type === "restored" || event.type === "updated")
    && (!event.navigationGeneration || event.navigationGeneration === tab.navigationGeneration)
    && (!event.url || event.url === tab.url || event.url === "about:blank")) return tab;
  const rawUrl = event.url || event.snapshot?.url || "";
  const explicitAboutBlank = tab.url === "about:blank" || tab.pendingNavigationUrl === "about:blank";
  const nextUrl = rawUrl === "about:blank" ? (explicitAboutBlank ? "about:blank" : "") : rawUrl || tab.url;
  const urlChanged = Boolean(rawUrl && rawUrl !== (tab.url || (explicitAboutBlank ? "" : "about:blank")));
  const settledPendingNavigation = event.type !== "error"
    && !event.loading
    && tab.pendingNavigationUrl !== undefined
    && tab.draftUrl === tab.pendingNavigationUrl;
  const browserStorageId = typeof event.browserStorageId === "string" && event.browserStorageId.trim()
    ? event.browserStorageId.trim()
    : tab.browserStorageId;
  const isSuspended = event.type === "suspended"
    ? true
    : event.type === "restored"
      ? false
      : (typeof event.isSuspended === "boolean" ? event.isSuspended : tab.isSuspended);
  const sessionState = event.type === "suspended"
    ? "suspended"
    : event.type === "restored"
      ? (event.sessionState ?? "live-detached")
      : (event.sessionState ?? tab.sessionState);
  const navigation = event.snapshot?.navigation
    ? {
        currentIndex: event.snapshot.navigation.currentIndex,
        entries: event.snapshot.navigation.entries.map(item => ({ ...item })),
      }
    : tab.navigation;
  const committedUrl = event.snapshot?.committedUrl ?? (urlChanged ? nextUrl : tab.committedUrl);
  return {
    ...tab,
    title: event.title || event.snapshot?.title || tab.title,
    url: nextUrl,
    draftUrl: urlChanged || settledPendingNavigation ? nextUrl : tab.draftUrl,
    pendingNavigationUrl: urlChanged || settledPendingNavigation ? undefined : tab.pendingNavigationUrl,
    navigationGeneration: event.navigationGeneration ?? tab.navigationGeneration,
    loading: isSuspended ? false : event.loading,
    restoreFailed: false,
    canGoBack: typeof event.snapshot?.canGoBack === "boolean" ? event.snapshot.canGoBack : event.canGoBack,
    canGoForward: typeof event.snapshot?.canGoForward === "boolean" ? event.snapshot.canGoForward : event.canGoForward,
    faviconUrl: event.faviconUrl ?? event.snapshot?.faviconUrl ?? tab.faviconUrl,
    ...(browserStorageId ? { browserStorageId } : {}),
    ...(typeof isSuspended === "boolean" ? { isSuspended } : {}),
    ...(sessionState ? { sessionState } : {}),
    ...(committedUrl !== undefined ? { committedUrl } : {}),
    ...(navigation ? { navigation } : {}),
    error: event.type === "error" ? event.error || event.loadError?.message || translateApp("页面加载失败。") : undefined,
    loadError: event.type === "error" ? (event.loadError ?? tab.loadError ?? null) : (event.loadError ?? null),
    unresponsive: event.unresponsive ?? false,
    crashed: event.crashed ?? null,
    audioMuted: isSuspended ? false : event.audioMuted ?? tab.audioMuted,
    audible: isSuspended ? false : typeof (event as { audible?: unknown }).audible === "boolean"
      ? (event as { audible?: boolean }).audible
      : tab.audible,
  };
};

export interface BrowserPanelHandle {
  getViewport?: (id: string) => BrowserDeviceViewport | null;
  activate: (id: string) => void;
  close: (id: string) => Promise<boolean>;
  detach?: (id: string) => Promise<boolean>;
  toggleMute?: (id: string) => Promise<void>;
  duplicate?: (id: string) => string | undefined;
  newTabRight?: (id: string) => string | undefined;
  reload?: (id: string) => Promise<void>;
  rename?: (id: string, title: string) => void;
  getTab?: (id: string) => { id: string; title: string; url: string; muted: boolean; isSuspended?: boolean; canDetach?: boolean } | null;
}

export interface BrowserPanelProps {
  externalTabs?: boolean;
  tabDrag?: BrowserTabDrag | null;
  onTabsChanged?: (tabs: BrowserTabSummary[]) => void;
  onTabClosed?: (id: string, active: boolean) => void;
  onLastTabClosed?: () => void;
}

export const BrowserPanel = forwardRef<BrowserPanelHandle, BrowserPanelProps>(function BrowserPanel({ externalTabs = false, tabDrag, onTabsChanged, onTabClosed, onLastTabClosed }, ref) {
  const { t, locale, formatMessage } = useI18n();
  const { preferences } = useDesktopPreferences();
  const [addressFocused, setAddressFocused] = useState(false);
  const [addressEdited, setAddressEdited] = useState(false);
  const [autocompleteIdx, setAutocompleteIdx] = useState(-1);
  const [legacyBookmarks, setBookmarks] = useState<BrowserBookmark[]>(() => loadBrowserBookmarks());
  const bookmarkButton = useRef<BrowserBookmarkHandle>(null);
  const bookmarkCommands = useRef<BookmarkCommands>(null);
  const serverConversationId = useAppStore((state) => state.conversationId) || "";
  const hasChangesContext = useAppStore((state) => Boolean(state.conversationId || state.workingDirectory));
  const conversationId = useAppStore(browserOwnerId);
  const pendingConversationSwitchId = useAppStore((state) => state.pendingConversationSwitchId);
  const shortcutBindings = useAppStore((state) => state.shortcutBindings);
  const rightStackTab = useAppStore((state) => state.rightStackTab);
  // Full-window code review covers the entire native guest, including while
  // its route is loading. Reuse the panel's hidden lifecycle without a PNG.
  const { open: reviewOpen } = useCodeReviewRoute();
  const browserVisible = usePanelVisible() && !reviewOpen;
  const floatingComposer = useContext(FloatingComposerContext);
  const hasLibrary = typeof desktop()?.browser?.bookmarkLibrary === "function";
  const { library: bookmarkLibrary, status: bookmarkStatus } = useBrowserBookmarkLibrary(browserVisible && hasLibrary);
  const bookmarkFallback = hasLibrary ? "never" : "always";
  const [bookmarksBarMode, setBookmarksBarMode] = useState<BookmarksBarVisibility>(() => loadBookmarksBarVisibility(bookmarkFallback));
  useEffect(() => subscribeBookmarksBarVisibility(setBookmarksBarMode, bookmarkFallback), [bookmarkFallback]);
  const bookmarks = hasLibrary ? bookmarkLibrary?.bookmarks ?? [] : legacyBookmarks;
  const browserVisibleRef = useRef(browserVisible);
  browserVisibleRef.current = browserVisible;
  const addBrowserAnnotation = useAppStore((state) => state.addBrowserAnnotation);
  const addSelectedMention = useAppStore((state) => state.addSelectedMention);
  // Feedback controls only need the live stream state while this panel is the
  // visible browser surface. Hidden browser tabs must not rerender on every
  // assistant delta.
  const isStreaming = useAppStore((state) => browserVisible ? state.isStreaming : false);
  const isConnected = useAppStore((state) => state.isConnected);
  const [tabs, setRenderedTabs] = useState<BrowserTab[]>(() => [blankTab()]);
  const [activeId, setActiveId] = useState(() => tabs[0].id);
  const [blockedAudioOrigins, setBlockedAudioOrigins] = useState<Set<string>>(() => new Set());
  const isTabAudioMuted = useCallback((tab: BrowserTab): boolean => {
    if (tab.isSuspended) return false;
    if (typeof tab.audioMuted === "boolean") return tab.audioMuted;
    const origin = parseOriginSafe(tab.url);
    return origin ? blockedAudioOrigins.has(origin) : false;
  }, [blockedAudioOrigins]);
  const placeholderTab = useRef(tabs[0].id);
  const generatedPlaceholder = useRef<string | null>(null);
  const [hydratedConversationId, setHydratedConversationId] = useState<string | null>(null);
  const browserHydrated = hydratedConversationId === conversationId;
  useEffect(() => {
    // Do not publish a temporary blank with a different ID before the
    // owner has restored its pages and handled the queued open request.
    if (!browserHydrated) { onTabsChanged?.([]); return; }
    onTabsChanged?.(tabs.map((tab) => ({
      id: tab.id,
      title: tab.title,
      url: tab.url,
      loading: tab.loading,
      faviconUrl: tab.faviconUrl,
      active: tab.id === activeId,
      audioMuted: isTabAudioMuted(tab),
      audible: tab.audible,
    })));
  }, [browserHydrated, onTabsChanged, tabs, activeId, isTabAudioMuted]);
  const [annotationDrafts, setAnnotationDrafts] = useState<Record<string, AnnotationDraft>>({});
  const [annotationPickerPage, setAnnotationPickerPage] = useState<string | null>(null);
  const [advancedPicker, setAdvancedPicker] = useState(false);
  const [inlineTarget, setInlineTarget] = useState<PickedElement | null>(null);
  const [browserEnabled, setBrowserEnabled] = useState<boolean>();
  const annotationsEnabled = browserEnabled !== false;
  const [feedbackSubmittingPage, setFeedbackSubmittingPage] = useState<string | null>(null);
  const [feedbackStatus, setFeedbackStatus] = useState<Record<string, string>>({});
  const [savedAnnotationPreviews, setSavedAnnotationPreviews] = useState<Record<string, { artifactId: string; name: string; mediaType?: string; conversationId: string }>>({});
  const [dismissedSites, setDismissedSites] = useState<string[]>(() => readDismissedSites());
  const [historyVisits, setHistoryVisits] = useState<BrowserHistoryVisit[]>([]);
  const [feedbackBusyBehavior, setFeedbackBusyBehavior] = useState<"queue" | "steer">("queue");
  const [pickerMode, setPickerMode] = useState<"element" | "region" | null>(null);
  // 49173 LTJV.l uses G6yb → Bi9M for both sidebar and detached browsers.
  const { menu: moreMenu, triggerProps: moreTrigger, close: closeMoreMenu } = useBrowserOptionsTrigger();
  const moreMenuPosition = useMemo(() => {
    if (!moreMenu) return null;
    const bounds = moreMenu.anchor.getBoundingClientRect();
    return { x: bounds.right - 240, y: bounds.bottom + 4 };
  }, [moreMenu]);
  const [inspectorPage, setInspectorPage] = useState<string | null>(null);
  const [inspectorKind, setInspectorKind] = useState<InspectorKind>("console");
  const [diagnostics, setDiagnostics] = useState<BrowserDiagnosticItem[]>([]);
  const [diagnosticQuery, setDiagnosticQuery] = useState("");
  const [diagnosticFilter, setDiagnosticFilter] = useState("all");
  const [viewports, setViewports] = useState<Record<string, BrowserDeviceViewport | null>>({});
  const viewport = viewports[activeId] ?? null;
  const setViewport = (next: BrowserDeviceViewport | null) => setViewports(current => ({ ...current, [activeId]: next }));
  const alwaysShowDeviceToolbar = useRef(false);
  const [devicePreferenceLoaded, setDevicePreferenceLoaded] = useState(false);
  useEffect(() => {
    if (!devicePreferenceLoaded) return;
    setViewports(current => current[activeId] === undefined
      ? { ...current, [activeId]: alwaysShowDeviceToolbar.current ? { ...DEFAULT_DEVICE_VIEWPORT } : null } : current);
  }, [activeId, devicePreferenceLoaded]);
  const viewportRef = useRef(viewport);
  viewportRef.current = viewport;
  const [inspectorLoading, setInspectorLoading] = useState(false);
  const [inspectorError, setInspectorError] = useState("");
  const [settingsPage, setSettingsPage] = useState<string | null>(null);
  const [designModePage, setDesignModePage] = useState<string | null>(null);
  const [commentBubblePage, setCommentBubblePage] = useState<string | null>(null);
  const [aiViewportByTab, setAiViewportByTab] = useState<Record<string, BrowserAgentViewportLock | null>>({});
  const [agentControlByTab, setAgentControlByTab] = useState<Record<string, boolean>>({});
  const [sitePermissionPrompt, setSitePermissionPrompt] = useState<PendingSitePermissionPrompt | null>(null);
  const [agentCursorVisible, setAgentCursorVisible] = useState(false);
  const [agentCursorResetSeq, setAgentCursorResetSeq] = useState(0);
  const [tabMenu, setTabMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  const surfaceRef = useRef<HTMLDivElement>(null);
  const deviceResizeActive = useRef(false);
  const [deviceDimensionsRevision, setDeviceDimensionsRevision] = useState(0);
  const [deviceFrame, setDeviceFrame] = useState<{ id: string; owner: string; layout: BrowserDeviceLayout } | null>(null);
  const activeDeviceLayout = deviceFrame?.id === activeId && deviceFrame.owner === conversationId ? deviceFrame.layout : null;
  const occlusion = useRef<BrowserOcclusionState | null>(null);
  const [capturedFrame, setCapturedFrame] = useState<{
    src: string;
    height: number;
    token: BrowserOcclusionState;
  } | null>(null);
  const nativeStageRef = useRef<HTMLDivElement>(null);
  const overlaysRef = useRef(new Set<HTMLElement>());
  const panelRef = useRef<HTMLDivElement>(null);
  const restoreFocusFrameRef = useRef<number | null>(null);
  const addressRef = useRef<HTMLInputElement>(null);
  const focusAddress = useCallback(() => {
    const input = addressRef.current;
    if (!input || !browserVisibleRef.current) return;
    input.focus();
    selectBrowserAddress(input);
  }, []);
  const releaseAddressToGuest = useCallback(() => {
    const input = addressRef.current;
    if (!input || document.activeElement !== input) return;
    // A WebContentsView can take document focus first. Blink then keeps this
    // input active through focusout and emits no second focusout on blur().
    const alreadyUnfocused = !document.hasFocus();
    input.blur();
    if (alreadyUnfocused) document.dispatchEvent(new FocusEvent("focusout"));
  }, []);
  const toolbarRef = useRef<HTMLDivElement>(null);
  useBrowserToolbarWidths(toolbarRef, browserHydrated && !!conversationId);
  const siteInfoButtonRef = useRef<HTMLButtonElement>(null);
  const moreMenuButtonRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    window.addEventListener("browser:focus-address", focusAddress);
    return () => {
      window.removeEventListener("browser:focus-address", focusAddress);
    };
  }, [focusAddress]);
  const annotationNoteRef = useRef<HTMLTextAreaElement>(null);
  const activeIdRef = useRef(activeId);
  const tabsRef = useRef(tabs);
  const setTabs = useCallback((update: BrowserTab[] | ((current: BrowserTab[]) => BrowserTab[])) => {
    const nextTabs = typeof update === "function" ? update(tabsRef.current) : update;
    tabsRef.current = nextTabs;
    setRenderedTabs(nextTabs);
  }, []);
  const createdIdsRef = useRef(new Set<string>());
  const movingTabs = useRef(new Set<string>());
  const savedPagesToRestoreRef = useRef(new Set<string>());
  const visibleIdsRef = useRef(new Set<string>());
  const ownerRef = useRef(conversationId);
  const ownerGenerationRef = useRef(0);
  const pageGenerationRef = useRef(0);
  const inspectorRequestRef = useRef(0);
  const navigationRequestsRef = useRef(new Map<string, number>());
  const inFlightNavigationsRef = useRef(new Set<string>());
  const activeTab = useMemo(
    () => tabs.find((tab) => tab.id === activeId) ?? tabs[0],
    [activeId, tabs],
  );
  // Codex 519331, wasCanceledByNavigation: compare the effective browser URL,
  // including restored snapshots, rather than incidental URLs on native events.
  const previousAddressTab = useRef(activeTab);
  useLayoutEffect(() => {
    const previous = previousAddressTab.current;
    previousAddressTab.current = activeTab;
    if (previous.id === activeTab.id && previous.url !== activeTab.url && !previous.pendingNavigationUrl
      && (addressEdited || previous.draftUrl !== previous.url)) releaseAddressToGuest();
  }, [activeTab, addressEdited, releaseAddressToGuest]);
  useEffect(() => {
    if (!isDesktop()) return;
    let cancelled = false;
    const applyBlockedFromPolicy = (policy: { origins?: Record<string, Record<string, string>>; sites?: Array<{ origin: string; settings?: Record<string, string> }> } | null | undefined) => {
      if (!policy) return;
      const blocked = new Set<string>();
      if (policy.origins && typeof policy.origins === "object") {
        for (const [origin, settings] of Object.entries(policy.origins)) {
          if (settings?.sound === "block") blocked.add(origin);
        }
      }
      if (Array.isArray(policy.sites)) {
        for (const site of policy.sites) {
          if (site?.origin && site.settings?.sound === "block") blocked.add(site.origin);
        }
      }
      if (!cancelled) setBlockedAudioOrigins(blocked);
    };
    let updatedSettings = false;
    const pendingSettings = embeddedBrowserGetSettings("");
    if (pendingSettings) {
      void Promise.resolve(pendingSettings)
        .then(settings => {
          if (cancelled) return;
          if (settings && !updatedSettings) {
            setBrowserEnabled(settings.browserEnabled);
            alwaysShowDeviceToolbar.current = Boolean(settings.deviceToolbarAlwaysOnNewTabs);
            applyBlockedFromPolicy((settings as { sitePolicy?: { origins?: Record<string, Record<string, string>> } }).sitePolicy);
          }
          setDevicePreferenceLoaded(true);
        })
        .catch(error => {
          if (!cancelled) {
            setDevicePreferenceLoaded(true);
            pushToast(error instanceof Error ? error.message : String(error), "error");
          }
        });
    } else {
      setDevicePreferenceLoaded(true);
    }
    const stop = onEmbeddedBrowserSettingsChanged(settings => {
      updatedSettings = true;
      setBrowserEnabled(settings.browserEnabled);
      alwaysShowDeviceToolbar.current = settings.deviceToolbarAlwaysOnNewTabs;
      applyBlockedFromPolicy((settings as { sitePolicy?: { origins?: Record<string, Record<string, string>> } }).sitePolicy);
    });
    return () => { cancelled = true; stop?.(); };
  }, []);
  const { summary: turnChanges, openReview } = useTurnChanges({
    conversationId: serverConversationId, tab: "browser", url: activeTab.url, targetId: activeTab.id,
  });
  // A reload can replace the document without changing the tab or URL.
  // Gate both the native occlusion surface and the floating tab preview.
  const occludedSnapshot = capturedFrame?.token === occlusion.current
    && capturedFrame.token.id === activeTab.id && capturedFrame.token.owner === conversationId
    && capturedFrame.token.url === activeTab.url
    && capturedFrame.token.navigationGeneration === activeTab.navigationGeneration
    ? capturedFrame : null;
  const pageKey = JSON.stringify([conversationId, activeId, activeTab.url]);
  const annotationDraft = annotationDrafts[pageKey] ?? EMPTY_ANNOTATION_DRAFT;
  const { open: annotationOpen, note: annotationNote, selector: annotationSelector, pickedElement } = annotationDraft;
  const reloadLabel = formatMessage({ id: activeTab.loading ? "thread.browser.stop" : "thread.browser.reload" });
  const pickedElements = annotationDraft.elements ?? (pickedElement ? [pickedElement] : []);
  const savedAnnotationPreview = savedAnnotationPreviews[pageKey] ?? null;
  // 49173 rJ → set-interaction-mode → BATCH. A page click goes straight
  // to the editor. Closing the editor leaves the picker and saved pins live.
  const batchActive = annotationPickerPage === pageKey && !advancedPicker;
  const selectingAnnotation = annotationPickerPage === pageKey && commentBubblePage !== pageKey;
  const annotationActive = annotationPickerPage === pageKey || annotationOpen;
  const showMarkers = annotationOpen || batchActive;
  const canResumeAnnotation = Boolean(annotationNote || annotationSelector || pickedElements.length || savedAnnotationPreview);
  const toggleAnnotation = useCallback((advanced: boolean) => {
    if (!browserVisible || !activeTab.url.trim() || !annotationsEnabled) return;
    setDesignModePage(null);
    setCommentBubblePage(null);
    setInlineTarget(null);
    setSettingsPage(null);
    setInspectorPage(null);
    const manual = advanced || !desktop()?.embeddedBrowser?.commentOverlay;
    if (annotationPickerPage === pageKey) {
      setAnnotationPickerPage(null);
      if (!manual || advancedPicker) return;
    }
    if (annotationOpen || (manual && canResumeAnnotation)) {
      setAnnotationDrafts(drafts => {
        const draft = drafts[pageKey] ?? EMPTY_ANNOTATION_DRAFT;
        return { ...drafts, [pageKey]: { ...draft, open: !draft.open } };
      });
    } else {
      setAdvancedPicker(manual);
      setAnnotationPickerPage(pageKey);
    }
  }, [browserVisible, activeTab.url, annotationsEnabled, annotationPickerPage, advancedPicker, annotationOpen, canResumeAnnotation, pageKey]);
  const onToggleAnnotation = useCallback(() => toggleAnnotation(false), [toggleAnnotation]);
  useEffect(() => {
    if (!browserVisible || !activeTab.url) return;
    const onBookmarkPage = () => {
      bookmarkButton.current?.open();
    };
    window.addEventListener("browser:toggle-annotation-mode", onToggleAnnotation);
    window.addEventListener("browser:bookmark-page", onBookmarkPage);
    return () => {
      window.removeEventListener("browser:toggle-annotation-mode", onToggleAnnotation);
      window.removeEventListener("browser:bookmark-page", onBookmarkPage);
    };
  }, [browserVisible, activeTab.url, onToggleAnnotation]);

  // One pointer gesture in the guest decides element vs. area. The owner and
  // request survive tooltip occlusion but never navigation or a tab transfer.
  useLayoutEffect(() => {
    if (!selectingAnnotation) return;
    if (!browserVisible || !annotationsEnabled) {
      setAnnotationPickerPage(null);
      return;
    }
    const target = activeTab.id;
    const request = { requestId: crypto.randomUUID(), expectedUrl: activeTab.url };
    let current = true;
    let pending = false;
    const frame = requestAnimationFrame(async () => {
      try {
        pending = true;
        const result = await embeddedBrowserInspect(conversationId, target, "annotation", request);
        if (!current) return;
        if (!result?.ok) throw new Error();
        const picked = result.value as PickedElement | null;
        if (picked === null) { setAnnotationPickerPage(null); return; }
        if (!picked?.rect || !picked.viewport) throw new Error();
        if (!advancedPicker) {
          setInlineTarget(picked);
          setCommentBubblePage(pageKey);
          return;
        }
        setAnnotationPickerPage(null);
        setAnnotationDrafts(drafts => ({
          ...drafts,
          [pageKey]: { ...EMPTY_ANNOTATION_DRAFT, open: true, elements: [picked], pickedElement: picked, selector: picked.selector },
        }));
      } catch {
        if (current) {
          setAnnotationPickerPage(null);
          pushToast(translateApp("页面目标选取失败。"), "error");
        }
      } finally {
        pending = false;
      }
    });
    return () => {
      current = false;
      cancelAnimationFrame(frame);
      if (pending) void embeddedBrowserInspect(conversationId, target, "cancel-annotation", request)?.catch(() => {});
    };
  }, [selectingAnnotation, advancedPicker, browserVisible, annotationsEnabled, conversationId, activeTab.id, activeTab.url, pageKey]);
  const suggestedSites = useMemo(
    () => summarizeSuggestedSites(historyVisits, dismissedSites),
    [historyVisits, dismissedSites],
  );
  const bookmarkUrl = normalizeBookmarkUrl(activeTab.url);
  const autocompleteItems = useMemo(
    () => (addressFocused && addressEdited
      ? computeBrowserAutocompleteSuggestions(activeTab.draftUrl, {
          bookmarks,
          historyVisits,
          openTabs: tabs,
          activeTabId: activeTab.id,
        })
      : []),
    [addressFocused, addressEdited, activeTab.draftUrl, activeTab.id, bookmarks, historyVisits, tabs],
  );
  const requiresNativeClose = (tab: BrowserTab) => createdIdsRef.current.has(tab.id)
    || inFlightNavigationsRef.current.has(tab.id) || tab.isSuspended || tab.browserStorageId
    || isBackgroundBrowserPage({ id: tab.id, conversationId: ownerRef.current });
  const selectAutocompleteItem = (item: BrowserAutocompleteItem) => {
    setAddressFocused(false);
    setAddressEdited(false);
    setAutocompleteIdx(-1);
    if (document.activeElement === addressRef.current) addressRef.current?.blur();
    if (item.tabId) {
      const source = tabsRef.current.find(tab => tab.id === activeTab.id);
      if (!source || activeIdRef.current !== source.id || !browserVisibleRef.current
        || ownerRef.current !== conversationId || useAppStore.getState().pendingConversationSwitchId
        || !tabsRef.current.some(tab => tab.id === item.tabId && tab.id !== source.id)) return;
      // Codex 26.1209.32027, r3kG.H → DA0K.q: select the target first so closing
      // the replaceable new tab cannot redirect the shared strip to a neighbor.
      activeIdRef.current = item.tabId;
      setActiveId(item.tabId);
      if (!source.url && !source.committedUrl && !source.pendingNavigationUrl && !source.loading
        && !source.canGoBack && !source.canGoForward && !source.error && !source.sessionState
        && !savedPagesToRestoreRef.current.has(source.id) && !requiresNativeClose(source)) {
        removeClosedTab(source.id);
      }
      return;
    }
    void navigate(activeTab.id, item.url);
  };
  useEffect(() => {
    if (hasLibrary || !hasDesktopBookmarkStore()) return;
    let cancelled = false;
    const refreshBookmarks = () => {
      void syncDesktopBrowserBookmarks().then((synced) => {
        if (!cancelled) setBookmarks(synced);
      });
    };
    refreshBookmarks();
    window.addEventListener(BROWSER_BOOKMARKS_UPDATED_EVENT, refreshBookmarks);
    return () => {
      cancelled = true;
      window.removeEventListener(BROWSER_BOOKMARKS_UPDATED_EVENT, refreshBookmarks);
    };
  }, [browserVisible, hasLibrary]);

  const handleRemoveBookmark = (id: string) => {
    setBookmarks((current) => {
      const next = removeBrowserBookmark(current, id);
      saveBrowserBookmarks(next);
      return next;
    });
    if (hasDesktopBookmarkStore()) {
      void removeDesktopBrowserBookmarks([id]);
    }
  };
  const cycleBookmarksBarMode = () => {
    const next = bookmarksBarMode === "always" ? "new-tab" : bookmarksBarMode === "new-tab" ? "never" : "always";
    if (!saveBookmarksBarVisibility(next)) pushToast(formatMessage({ id: "browser.bookmarks.visibilityError" }), "error");
  };
  const showLibraryBar = hasLibrary && browserVisible && bookmarksBarMode === "always" && !!activeTab.url;
  const showLegacyBar = !hasLibrary && bookmarks.length > 0
    && (bookmarksBarMode === "always" || (bookmarksBarMode === "new-tab" && !activeTab.url));
  useEffect(() => {
    if (!isDesktop() || !browserVisible) return;
    if (typeof desktop()?.browser?.history !== "function") return;
    let cancelled = false;
    void Promise.resolve(browserHistorySearch({ source: "all" }))
      .then((visits) => {
        if (!cancelled && Array.isArray(visits)) setHistoryVisits(visits);
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [browserVisible, activeTab?.url, addressFocused, conversationId]);
  useEffect(() => {
    if (!isDesktop()) return;
    void desktop()?.embeddedBrowser?.setPermissionPromptMode?.("inline").catch(() => {});
    return () => {
      void desktop()?.embeddedBrowser?.setPermissionPromptMode?.("dialog").catch(() => {});
    };
  }, []);
  const resolveSitePermissionPrompt = async (decision: PermissionDecision) => {
    const prompt = sitePermissionPrompt;
    if (!prompt) return false;
    const result = await desktop()?.embeddedBrowser?.respondPermission?.({ requestId: prompt.id, decision });
    if (!result?.handled) return false;
    setSitePermissionPrompt(current => current?.id === prompt.id ? null : current);
    return true;
  };
  const dismissSuggestedSite = (origin: string) => {
    setDismissedSites((current) => {
      if (current.includes(origin)) return current;
      const next = [...current, origin];
      try { localStorage.setItem(DISMISSED_SITES_STORAGE_KEY, JSON.stringify(next)); } catch {}
      return next;
    });
  };
  const visibleDiagnostics = diagnostics.filter((item) => {
    const isError = inspectorKind === "console" ? item.level === 3 || item.level === "error" : Boolean(item.error) || (item.statusCode ?? 0) >= 400;
    return (diagnosticFilter !== "errors" || isError)
      && (diagnosticFilter !== "warnings" || item.level === 2 || item.level === "warning")
      && (diagnosticFilter !== "fetch" || ["xhr", "fetch"].includes(item.resourceType ?? ""))
      && JSON.stringify(item).toLocaleLowerCase().includes(diagnosticQuery.toLocaleLowerCase());
  });
  const updateAnnotationDraft = (patch: Partial<AnnotationDraft>) => {
    setAnnotationDrafts((drafts) => ({
      ...drafts,
      [pageKey]: { ...(drafts[pageKey] ?? EMPTY_ANNOTATION_DRAFT), ...patch },
    }));
  };
  const inspectorOpen = inspectorPage === pageKey;
  const settingsOpen = settingsPage === pageKey;
  const certificateError = activeTab.loadError?.category === "certificate";
  const showBrokenScheme = certificateError && !addressFocused && /^https:\/\//i.test(activeTab.draftUrl);
  const displayAddress = !addressFocused && !showBrokenScheme && preferences && !preferences.showFullUrl
    && activeTab.url && activeTab.draftUrl === activeTab.url
    ? formatUnfocusedBrowserAddress(activeTab.url) : activeTab.draftUrl;
  const siteLabel = formatMessage({ id: certificateError ? "thread.browser.notSecureSiteInformation" : "thread.browser.viewSiteInformation" });
  const externalLabel = formatMessage({ id: "thread.browser.openExternalBrowser" });
  const openAddressExternally = async () => {
    const value = addressFocused ? addressRef.current?.value ?? activeTab.draftUrl : activeTab.draftUrl;
    if (!value.trim()) return;
    const url = normalizeBrowserInput(value);
    const failed = () => pushToast(formatMessage({ id: "thread.browser.openExternalFailed" }), "error");
    try {
      // Never send a local draft through the generic external-URL bridge.
      const opened = isLocalHtmlAddress(url)
        ? url === activeTab.url && await embeddedBrowserOpenLocalHtml(conversationId, activeTab.id, url)
        : !!parseHttpUrl(url) && await openExternal(url);
      if (!opened) failed();
    } catch { failed(); }
  };
  const designModeOpen = designModePage === pageKey;
  const commentBubbleOpen = commentBubblePage === pageKey;
  // A full reload keeps the same URL but replaces the document and its pins.
  useLayoutEffect(() => setCommentBubblePage(null), [activeTab.navigationGeneration]);

  const markerRequest = useRef<string | null>(null);
  const toolbarLabels = useBrowserToolbarLabels();
  const markerTheme = useAppStore(state => state.resolvedTheme);
  // Electron also reports "loading" for subframes. Once this document has
  // loaded, keep its marker mount until the main frame or owner changes.
  const markerDocument = JSON.stringify([pageKey, activeTab.navigationGeneration]);
  const [loadedMarkerDocument, setLoadedMarkerDocument] = useState<string | null>(null);
  useEffect(() => {
    if (!showMarkers) setLoadedMarkerDocument(null);
    else if (!activeTab.loading) setLoadedMarkerDocument(markerDocument);
  }, [activeTab.loading, showMarkers, markerDocument]);
  const markerReady = !activeTab.loading || loadedMarkerDocument === markerDocument;
  // 49173 5038 exposes numbered pins while comment mode is active. Only an
  // explicit marker event for this mount may bring back a closed editor.
  useEffect(() => {
    const fn = desktop()?.embeddedBrowser?.commentOverlay;
    if (!fn || !showMarkers || !annotationsEnabled || !browserVisible || designModeOpen || !activeTab.url || !markerReady) return;
    const requestId = crypto.randomUUID();
    markerRequest.current = requestId;
    const payload = {
      id: activeTab.id, conversationId, action: "set-markers" as const, expectedUrl: activeTab.url,
      navigationGeneration: activeTab.navigationGeneration, requestId,
    };
    const unsubscribe = onEmbeddedBrowserEvent(event => {
      if (event.type !== "comment-overlay-opened" || !event.fromMarker || event.markerRequestId !== requestId
        || event.conversationId !== conversationId || event.id !== activeTab.id || event.url !== activeTab.url
        || event.commentOverlay?.url !== activeTab.url || event.navigationGeneration !== activeTab.navigationGeneration) return;
      setInlineTarget(null);
      setCommentBubblePage(pageKey);
    });
    void fn({
      ...payload, visible: true, theme: markerTheme,
      ...(batchActive ? { toolbarLabels, hidden: markersHidden() } : {}),
      markerLabel: formatMessage({ id: "browserSidebarCommentRuntime.commentMarkerLabel" }, { commentNumber: "{commentNumber}" }),
      draftMarkerLabel: formatMessage({ id: "browserSidebarCommentRuntime.draftCommentMarkerLabel" }),
    }).catch(() => {});
    return () => {
      markerRequest.current = null;
      unsubscribe?.();
      void fn({ ...payload, visible: false }).catch(() => {});
    };
  }, [activeTab.id, activeTab.url, activeTab.navigationGeneration, markerReady, showMarkers, annotationsEnabled,
    browserVisible, conversationId, designModeOpen, formatMessage, markerTheme, pageKey, batchActive, toolbarLabels]);

  useBrowserAnnotationToolbar({
    active: batchActive && annotationsEnabled && browserVisible && !designModeOpen && markerReady,
    owner: conversationId, id: activeTab.id, url: activeTab.url, navigationGeneration: activeTab.navigationGeneration,
    markerRequest, exit: onToggleAnnotation,
  });

  const [resizeScale, setResizeScale] = useState<number | null>(null);
  const viewportScale = viewport ? activeDeviceLayout?.scale ?? 1 : 1;
  const zoom = useBrowserPageZoom(conversationId, activeId, activeTab.url, resizeScale ?? viewportScale, Boolean(viewport || moreMenuPosition));
  useBrowserZoomShortcuts(panelRef, browserVisible && Boolean(activeTab.url), zoom);
  const zoomBanner = zoom.banner;

  useLayoutEffect(() => {
    setAiViewportByTab({});
    setAgentControlByTab({});
    setAgentCursorVisible(false);
    setAgentCursorResetSeq((seq) => seq + 1);
  }, [conversationId]);

  useLayoutEffect(() => {
    occlusion.current = null;
    setCapturedFrame(null);
    pageGenerationRef.current += 1;
    inspectorRequestRef.current += 1;
    setPickerMode(null);
    setAnnotationPickerPage(null);
    setInlineTarget(null);
    closeMoreMenu();
    setInspectorPage(null);
    setDesignModePage(null);
    setCommentBubblePage(null);
    setResizeScale(null);
    setInspectorLoading(false);
    setInspectorError("");
    setDiagnostics([]);
    setSettingsPage(null);
  }, [conversationId, activeId, activeTab.url]);

  useEffect(() => {
    activeIdRef.current = activeId;
  }, [activeId]);

  useEffect(() => {
    if (restoreFocusFrameRef.current != null) {
      window.cancelAnimationFrame(restoreFocusFrameRef.current);
      restoreFocusFrameRef.current = null;
    }
    const previousOwner = ownerRef.current;
    if (isDesktop() && previousOwner && previousOwner !== conversationId) {
      for (const id of createdIdsRef.current) {
        void embeddedBrowserSetBounds({
          id,
          conversationId: currentBrowserOwnerId(previousOwner),
          x: 0,
          y: 0,
          width: 0,
          height: 0,
        })?.catch(() => {});
      }
    }
    ownerRef.current = conversationId;
    const generation = ++ownerGenerationRef.current;
    const saved = conversationId ? readBrowserWorkbench(conversationId) : null;
    const initialTabs = saved?.tabs.length ? saved.tabs.map(tab => ({ ...blankTab(tab.id), ...tab })) : [blankTab()];
    // A hidden panel has no selected browser page when its only saved pages
    // were opened in the background. Retain the panel's normal blank surface.
    if (!browserVisibleRef.current && saved && !saved.activeId && initialTabs.every(tab =>
      isBackgroundBrowserPage({ id: tab.id, conversationId }))) initialTabs.unshift(blankTab());
    savedPagesToRestoreRef.current = new Set(initialTabs.filter(tab => tab.url
      && !isBackgroundBrowserPage({ id: tab.id, conversationId })).map(tab => tab.id));
    const initialTab = initialTabs.find(tab => tab.id === saved?.activeId) ?? initialTabs[0];
    placeholderTab.current = initialTab.id;
    generatedPlaceholder.current = saved?.tabs.length ? null : initialTab.id;
    createdIdsRef.current.clear();
    visibleIdsRef.current.clear();
    navigationRequestsRef.current.clear();
    inFlightNavigationsRef.current.clear();
    activeIdRef.current = initialTab.id;
    setTabs(initialTabs);
    setActiveId(initialTab.id);
    setHydratedConversationId(null);
    setInspectorPage(null);
    setSettingsPage(null);
    setPickerMode(null);
    setInspectorLoading(false);
    setDiagnostics([]);
    if (!isDesktop()) {
      setHydratedConversationId(conversationId);
      return;
    }
    if (!conversationId) {
      setHydratedConversationId(conversationId);
      return;
    }
    let cancelled = false;
    const reconcilePromise = typeof desktop()?.embeddedBrowser?.getPageRestoreResults === "function"
      ? reconcilePersistedBrowserWorkbench(conversationId).catch(() => ({
          snapshot: saved,
          results: new Map(),
          ownedElsewhereIds: new Set<string>(),
        }))
      : Promise.resolve({
          snapshot: saved,
          results: new Map(),
          ownedElsewhereIds: new Set<string>(),
        });
    void Promise.all([
      reconcilePromise,
      Promise.resolve(embeddedBrowserList(conversationId)),
    ]).then(([reconciled, targets]) => {
      if (
        cancelled
        || ownerGenerationRef.current !== generation
        || ownerRef.current !== conversationId
        || !Array.isArray(targets)
      ) return;
      const effectiveSaved = reconciled.snapshot ?? saved;
      const reconciledById = new Map((effectiveSaved?.tabs ?? []).map(tab => [tab.id, tab]));
      for (const ownedId of reconciled.ownedElsewhereIds) {
        savedPagesToRestoreRef.current.delete(ownedId);
      }
      for (const tab of effectiveSaved?.tabs ?? []) {
        if ((tab.url || tab.isSuspended || tab.browserStorageId)
          && !reconciled.ownedElsewhereIds.has(tab.id)
          && !isBackgroundBrowserPage({ id: tab.id, conversationId })) {
          savedPagesToRestoreRef.current.add(tab.id);
        }
      }
      const observedIds = new Set(createdIdsRef.current);
      const onlyBackgroundTargets = targets.length > 0 && targets.every(target =>
        isBackgroundBrowserPage({ id: target.id, conversationId }));
      const restoredTabs = targets.map((target) => {
        const baseTab = reconciledById.get(target.id)
          ? { ...blankTab(target.id), ...reconciledById.get(target.id)! }
          : (initialTabs.find(tab => tab.id === target.id) ?? blankTab(target.id));
        if (target.isSuspended) {
          savedPagesToRestoreRef.current.add(target.id);
          return updateTabFromEvent(baseTab, target);
        }
        const hasSavedBlank = baseTab.url === "about:blank" || baseTab.pendingNavigationUrl === "about:blank";
        if (!createdIdsRef.current.has(target.id) && target.url && (target.url !== "about:blank" || hasSavedBlank)) {
          visibleIdsRef.current.add(target.id);
        }
        createdIdsRef.current.add(target.id);
        savedPagesToRestoreRef.current.delete(target.id);
        return updateTabFromEvent(baseTab, target);
      });
      setTabs((current) => {
        const mergedCurrent = current.map((tab) => {
          const rec = reconciledById.get(tab.id);
          return rec && !observedIds.has(tab.id) ? { ...tab, ...rec, loading: tab.loading } : tab;
        });
        const liveTabs = new Map(mergedCurrent.map((tab) => [tab.id, tab]));
        const nativeTabs = new Map(restoredTabs.map(tab => [tab.id, tab]));
        return [
          ...mergedCurrent.filter(tab => effectiveSaved || createdIdsRef.current.has(tab.id) || nativeTabs.has(tab.id)
            || (onlyBackgroundTargets && tab.id === activeIdRef.current && !tab.url))
            .map(tab => observedIds.has(tab.id) ? tab : nativeTabs.get(tab.id) ?? tab),
          ...restoredTabs.filter(tab => !liveTabs.has(tab.id)),
          ...(targets.length === 0 && !effectiveSaved && !mergedCurrent.some(tab => createdIdsRef.current.has(tab.id)) ? [initialTab] : []),
        ];
      });
      const foregroundTargets = targets.filter(target => !isBackgroundBrowserPage({ id: target.id, conversationId }));
      const activeTarget = foregroundTargets.find((target) => target.active) ?? foregroundTargets[0];
      if (activeTarget && !effectiveSaved && (!createdIdsRef.current.has(activeIdRef.current) || activeIdRef.current === initialTab.id)) {
        activeIdRef.current = activeTarget.id;
        setActiveId(activeTarget.id);
      }
    }).catch((error) => {
      if (cancelled || ownerGenerationRef.current !== generation || ownerRef.current !== conversationId) return;
      setTabs((current) => current.map((tab) => tab.id === activeIdRef.current
        ? { ...tab, error: error instanceof Error ? error.message : translateApp("无法恢复浏览器标签页。") }
        : tab));
    }).finally(() => {
      if (!cancelled && ownerGenerationRef.current === generation) setHydratedConversationId(conversationId);
    });
    return () => { cancelled = true; };
  }, [conversationId]);

  useEffect(() => {
    if (!conversationId || !browserHydrated || ownerRef.current !== conversationId
      || browserOwnerId(useAppStore.getState()) !== conversationId) return;
    writeBrowserWorkbench(conversationId, { activeId, tabs: tabs.map(({ id, title, url, draftUrl, faviconUrl, browserStorageId, isSuspended, sessionState, committedUrl, canGoBack, canGoForward, navigation }) =>
      ({ id, title, url, draftUrl, ...(faviconUrl !== undefined ? { faviconUrl } : {}), ...(browserStorageId ? { browserStorageId } : {}), ...(typeof isSuspended === "boolean" ? { isSuspended } : {}), ...(sessionState ? { sessionState } : {}), ...(committedUrl !== undefined ? { committedUrl } : {}), ...(typeof canGoBack === "boolean" ? { canGoBack } : {}), ...(typeof canGoForward === "boolean" ? { canGoForward } : {}), ...(navigation ? { navigation } : {}) })), layout: browserWorkbenchLayout(useAppStore.getState()) });
  }, [conversationId, browserHydrated, tabs, activeId]);

  const syncBounds = useCallback(() => {
    if (!isDesktop()) return;
    const element = surfaceRef.current;
    const id = activeIdRef.current;
    const owner = ownerRef.current;
    if (!owner || !element || !id || !createdIdsRef.current.has(id) || !visibleIdsRef.current.has(id)) return;
    if (!browserVisibleRef.current) {
      occlusion.current = null;
      setCapturedFrame(null);
      void embeddedBrowserSetBounds({ id, conversationId: owner, x: 0, y: 0, width: 0, height: 0 })?.catch(() => {});
      return;
    }
    const rect = element.getBoundingClientRect();
    const trackedElements = Array.from(overlaysRef.current);
    const composer = trackedElements.find((item) => item.matches(FLOATING_COMPOSER));
    const composerRect = composer?.getBoundingClientRect();
    // A native WebContentsView cannot be covered by an HTML composer. Reserve
    // its bottom strip while keeping the same page, tab, and browser viewport.
    const bottom = composerRect && composerRect.width > 0
      && composerRect.left < rect.right && composerRect.right > rect.left
      ? Math.min(rect.bottom, composerRect.top - 8) : rect.bottom;
    // QtZX's ::after extends from one pixel before the separator into the pane. The native
    // surface must leave those actual pixels available to its renderer owner.
    let left = rect.left;
    let sidebarResizing = false;
    for (const target of trackedElements.filter(item => item.matches(SIDEBAR_RESIZE_TARGET))) {
      const bounds = target.getBoundingClientRect();
      if (bounds.width === 0 || bounds.height === 0 || getComputedStyle(target).visibility === "hidden") continue;
      const after = getComputedStyle(target, "::after");
      const hitLeft = bounds.left + Number.parseFloat(after.left) + Number.parseFloat(after.marginLeft);
      const hitRight = hitLeft + bounds.width;
      if (bounds.top >= bottom || bounds.bottom <= rect.top || hitLeft >= rect.right || hitRight <= rect.left) continue;
      if (hitLeft <= rect.left) {
        // Keep the last partial hit pixel on the renderer side of the edge.
        const scale = window.devicePixelRatio || 1;
        left = Math.max(left, Math.ceil(hitRight * scale) / scale);
      }
      if (target.dataset.resizing === "true") sidebarResizing = true;
    }
    // At fractional zoom the CSS offset and Blink's laid-out edge can fall on
    // opposite sides of an integer device pixel. Send the same rectangle that
    // hosts the snapshot to the native view, without another render or IPC.
    const surface = nativeStageRef.current;
    const inset = `${left - rect.left}px`;
    if (surface && surface.style.left !== inset) surface.style.left = inset;
    const applied = left > rect.left ? surface?.getBoundingClientRect() : null;
    const stage = {
      x: applied?.width ? applied.left : left,
      y: rect.top,
      width: applied?.width || Math.max(0, rect.right - left),
      height: Math.max(0, bottom - rect.top),
    };
    const device = viewportRef.current ? browserDeviceLayout(stage, viewportRef.current) : null;
    const frame = device?.visualBounds || stage;
    if (device) setDeviceFrame(current => current?.id === id && current.owner === owner
      && current.layout.scale === device.scale && current.layout.stageBounds.x === stage.x && current.layout.stageBounds.y === stage.y
      && current.layout.stageBounds.width === stage.width && current.layout.stageBounds.height === stage.height
      && current.layout.visualBounds.width === frame.width && current.layout.visualBounds.height === frame.height ? current : { id, owner, layout: device });
    else setDeviceFrame(current => current === null ? current : null);
    // WebContentsView sits above the renderer, regardless of CSS z-index.
    // Yield its surface to overlapping menus and modal backdrops; retain the
    // same tab and navigation state when the renderer overlay closes.
    const obscured = deviceResizeActive.current || sidebarResizing || trackedElements.some((overlay) => {
      // Keep a moving preview above the native view for the whole drag.
      // Reuse one occlusion frame, even across repeated strip crossings.
      if (overlay.matches(DRAG_PREVIEWS)) return true;
      if (overlay.matches(COMPOSER_REGION) || overlay.matches(SIDEBAR_RESIZE_TARGET) || overlay.contains(element)) return false;
      const bounds = overlay.getBoundingClientRect();
      return bounds.width > 0 && bounds.height > 0 && getComputedStyle(overlay).visibility !== "hidden"
        && (overlay.getAttribute("aria-modal") === "true"
          || (bounds.left < frame.x + frame.width && bounds.right > frame.x && bounds.top < frame.y + frame.height && bounds.bottom > frame.y));
    });
    const permissionPromptId = obscured && frame.width > 0 && frame.height > 0
      ? trackedElements.find(overlay => overlay.dataset.permissionRequest)?.dataset.permissionRequest
      : undefined;
    const activeTab = tabsRef.current.find(tab => tab.id === id);
    const url = activeTab?.url ?? "";
    const loading = Boolean(activeTab?.loading);
    if (obscured && rect.width > 0 && bottom > rect.top && Boolean(url) && url !== "about:blank") {
      const ownerGeneration = ownerGenerationRef.current;
      const pageGeneration = pageGenerationRef.current;
      const navigationRequest = navigationRequestsRef.current.get(id);
      const navigationGeneration = activeTab?.navigationGeneration;
      const needsCapture = !occlusion.current
        || occlusion.current.id !== id
        || occlusion.current.owner !== owner
        || occlusion.current.ownerGeneration !== ownerGeneration
        || occlusion.current.pageGeneration !== pageGeneration
        || occlusion.current.navigationRequest !== navigationRequest
        || occlusion.current.navigationGeneration !== navigationGeneration
        || occlusion.current.url !== url
        || (occlusion.current.loading && !loading);
      if (needsCapture) {
        // A document reloaded under an open overlay may already have yielded
        // its native surface. Its frame is invalid, but there is no visible
        // view to capture until the overlay closes and bounds are restored.
        const alreadyHidden = occlusion.current?.id === id && occlusion.current.owner === owner
          && activeTab?.sessionState === "live-detached";
        setCapturedFrame(null);
        const pending: BrowserOcclusionState = {
          id,
          owner,
          ownerGeneration,
          pageGeneration,
          navigationRequest,
          navigationGeneration,
          url,
          loading,
        };
        occlusion.current = pending;
        const isStillCurrentOcclusion = () => occlusion.current === pending
          && browserVisibleRef.current
          && ownerRef.current === owner
          && ownerGenerationRef.current === ownerGeneration
          && pageGenerationRef.current === pageGeneration
          && activeIdRef.current === id
          && navigationRequestsRef.current.get(id) === navigationRequest
          && tabsRef.current.some(tab => tab.id === id && tab.url === url && tab.navigationGeneration === navigationGeneration);
        // Capture the same visible native owner while immediately yielding the
        // native view below renderer overlays so live Chromium never leaks over
        // menus, dialogs, or toasts while PNG capture completes.
        if (!alreadyHidden) void embeddedBrowserCapture({ id, conversationId: owner, expectedUrl: url, purpose: "occlusion" }).then(capture => {
          if (!isStillCurrentOcclusion()) return;
          if (capture.url && capture.url !== url) return;
          if (!capture.data || capture.width <= 0 || capture.height <= 0) return;
          setCapturedFrame({
            src: `data:${capture.mimeType};base64,${capture.data}`,
            height: stage.height,
            token: pending,
          });
        }).catch(() => {
          // The previous frame has already been cleared. Native capture errors
          // must not clear a newer result or be displayed as annotation failures.
        });
      }
    } else if (occlusion.current) {
      occlusion.current = null;
      setCapturedFrame(null);
    }
    void embeddedBrowserSetBounds({
      id,
      conversationId: owner,
      x: frame.x,
      y: frame.y,
      width: obscured ? 0 : frame.width,
      height: obscured ? 0 : frame.height,
      ...(permissionPromptId ? { permissionPromptId } : {}),
      viewport: viewportRef.current && device ? { ...viewportRef.current, scale: device.scale } : null,
    })?.catch(() => {});
  }, []);
  useEffect(() => { syncBounds(); }, [viewport, syncBounds]);
  // The popovers observe this callback in an effect. A new callback on address
  // blur would queue redundant layout IPC as the owner window is being destroyed.
  const schedulePopoverBounds = useCallback(() => { window.requestAnimationFrame(syncBounds); }, [syncBounds]);
  const setDeviceResizeActive = useCallback((active: boolean) => {
    if (active) setDeviceDimensionsRevision(revision => revision + 1);
    setResizeScale(active ? viewportScale : null);
    deviceResizeActive.current = active;
    syncBounds();
  }, [syncBounds, viewportScale]);

  const reconcileNativeTab = useCallback(async (tabId: string): Promise<boolean> => {
    const owner = ownerRef.current;
    const generation = ownerGenerationRef.current;
    const navigationRequest = navigationRequestsRef.current.get(tabId);
    if (!owner) return false;
    const targets = await embeddedBrowserList(owner);
    if (ownerRef.current !== owner || ownerGenerationRef.current !== generation
      || navigationRequestsRef.current.get(tabId) !== navigationRequest
      || !tabsRef.current.some((tab) => tab.id === tabId)) return false;
    if (!Array.isArray(targets)) return false;
    const target = targets.find((item) => item.id === tabId);
    if (!target) {
      createdIdsRef.current.delete(tabId);
      visibleIdsRef.current.delete(tabId);
      return false;
    }
    createdIdsRef.current.add(tabId);
    const existingTab = tabsRef.current.find((tab) => tab.id === tabId);
    const explicitBlank = existingTab?.url === "about:blank" || existingTab?.pendingNavigationUrl === "about:blank";
    if (target.url && (target.url !== "about:blank" || explicitBlank)) visibleIdsRef.current.add(tabId);
    else visibleIdsRef.current.delete(tabId);
    setTabs((current) => current.map((tab) => tab.id === tabId ? updateTabFromEvent(tab, target) : tab));
    return true;
  }, []);

  const performNativeNavigation = useCallback(async (tabId: string, url: string, options?: { automaticRestore: true }): Promise<boolean> => {
    const owner = ownerRef.current;
    const generation = ownerGenerationRef.current;
    if (!owner) return false;
    const request = (navigationRequestsRef.current.get(tabId) ?? 0) + 1;
    savedPagesToRestoreRef.current.delete(tabId);
    navigationRequestsRef.current.set(tabId, request);
    inFlightNavigationsRef.current.add(tabId);
    const isCurrent = () => ownerRef.current === owner
      && ownerGenerationRef.current === generation
      && navigationRequestsRef.current.get(tabId) === request;
    try {
      const state = options
        ? await embeddedBrowserNavigate(owner, tabId, url, options)
        : await embeddedBrowserNavigate(owner, tabId, url);
      if (!isCurrent()) return false;
      if (
        !state
        || state.id !== tabId
        || state.conversationId !== owner
      ) throw new Error("Desktop browser did not confirm the navigation.");
      createdIdsRef.current.add(tabId);
      visibleIdsRef.current.add(tabId);
      setTabs((current) => current.map((tab) => (
        tab.id === tabId ? updateTabFromEvent({ ...tab, restoreFailed: false }, state) : tab
      )));
      if (activeIdRef.current === tabId) {
        await embeddedBrowserActivate(owner, tabId);
      } else {
        if (createdIdsRef.current.has(activeIdRef.current)) {
          await embeddedBrowserActivate(owner, activeIdRef.current);
        } else {
          await embeddedBrowserSetBounds({ id: tabId, conversationId: owner, x: 0, y: 0, width: 0, height: 0 });
        }
      }
      if (!isCurrent()) return false;
      syncBounds();
      return true;
    } catch (error) {
      if (!isCurrent()) return false;
      await reconcileNativeTab(tabId).catch(() => false);
      if (!isCurrent()) return false;
      setTabs((current) => current.map((tab) => (
        tab.id === tabId
          ? { ...tab, loading: false, error: error instanceof Error ? error.message : translateApp("页面加载失败。") }
          : tab
      )));
      return false;
    } finally {
      if (isCurrent()) inFlightNavigationsRef.current.delete(tabId);
    }
  }, [reconcileNativeTab, syncBounds]);

  useLayoutEffect(() => {
    if (!isDesktop()) return;
    // Retain the page, but retire its geometry observers during the closing
    // animation. A hidden native view only needs the initial hide request.
    if (!browserVisible || !browserHydrated) {
      syncBounds();
      return;
    }
    const element = surfaceRef.current;
    if (!element) return;
    const observer = new ResizeObserver(syncBounds);
    observer.observe(element);
    // The surface keeps its full width while the sidebar slides into view.
    // Only its clipping viewport changes size during that transition.
    const clip = element.closest(".mc-sidebar-right-content");
    if (clip) observer.observe(clip);
    const trackOverlay = (overlay: HTMLElement, track: boolean) => {
      if (track === overlaysRef.current.has(overlay)) return false;
      if (track) {
        overlaysRef.current.add(overlay);
        observer.observe(overlay);
      } else {
        overlaysRef.current.delete(overlay);
        observer.unobserve(overlay);
      }
      return true;
    };
    const trackOverlays = (node: Node, added: boolean, selector = RENDERER_BOUNDS_ELEMENTS) => {
      if (!(node instanceof HTMLElement)) return false;
      const overlays = [...node.querySelectorAll<HTMLElement>(selector)];
      if (node.matches(selector)) overlays.push(node);
      let changed = false;
      for (const overlay of overlays) {
        // A docked composer resizes alongside the browser during panel motion,
        // but only a floating one can change the native page's bottom edge.
        const track = added && (!overlay.matches(COMPOSER_REGION) || overlay.matches(FLOATING_COMPOSER));
        changed = trackOverlay(overlay, track) || changed;
      }
      return changed;
    };
    // Reopening must account for menus mounted while the panel was hidden
    // before allowing a WebContentsView to cover any renderer pixels.
    trackOverlays(document.body, true);
    syncBounds();
    const overlayObserver = new MutationObserver((mutations) => {
      let changed = false;
      for (const mutation of mutations) {
        if (mutation.type === "attributes" && mutation.target instanceof HTMLElement) {
          if ((mutation.attributeName === "data-floating" || mutation.attributeName === "data-floating-composer-hidden")
            && mutation.target.matches(".workbench-primary")) {
            changed = trackOverlays(mutation.target, true, COMPOSER_REGION) || changed;
          } else if (mutation.attributeName === "data-app-shell-floating-left-panel") {
            // The same sidebar stays mounted as it floats over the workspace.
            changed = trackOverlay(mutation.target, mutation.target.matches(FLOATING_LEFT_PANEL)) || changed;
          } else if (mutation.target.matches(SIDEBAR_RESIZE_TARGET)) changed = true;
        }
        for (const node of mutation.addedNodes) changed = trackOverlays(node, true) || changed;
        for (const node of mutation.removedNodes) changed = trackOverlays(node, false) || changed;
      }
      if (changed) syncBounds();
    });
    // Overlay mount/unmount and actual resize lifecycle trigger IPC. Text updates do not
    // scan the document or resize the native browser.
    overlayObserver.observe(document.body, {
      childList: true, subtree: true, attributes: true,
      attributeFilter: ["data-resizing", "data-floating", "data-floating-composer-hidden", "data-app-shell-floating-left-panel"],
    });
    const onScroll = (event: Event) => {
      const scroller = event.target;
      // A sibling transcript cannot move the browser or its hit targets.
      // An overlay inside the scroller can still enter or leave the pane.
      if (!(scroller instanceof Element) || scroller.contains(element)) return syncBounds();
      for (const overlay of overlaysRef.current) {
        if (scroller !== overlay && scroller.contains(overlay)) return syncBounds();
      }
    };
    window.addEventListener("resize", syncBounds);
    document.addEventListener("scroll", onScroll, true);
    // Overlays and the panel that holds this surface are first measured as
    // they mount, part-way through an entrance. The settled rectangles place
    // the native page and decide whether it yields.
    const settleOverlay = (event: AnimationEvent) => {
      const animated = event.target as HTMLElement;
      if (overlaysRef.current.has(animated) || animated.contains(element)) syncBounds();
    };
    document.addEventListener("animationend", settleOverlay, true);
    const animationFrame = window.requestAnimationFrame(syncBounds);
    return () => {
      observer.disconnect();
      overlayObserver.disconnect();
      overlaysRef.current.clear();
      window.removeEventListener("resize", syncBounds);
      document.removeEventListener("scroll", onScroll, true);
      document.removeEventListener("animationend", settleOverlay, true);
      window.cancelAnimationFrame(animationFrame);
    };
  }, [browserHydrated, browserVisible, syncBounds]);

  useEffect(() => {
    if (!isDesktop() || !browserHydrated) return;
    if (activeId !== activeIdRef.current) return;
    const owner = ownerRef.current;
    const generation = ownerGenerationRef.current;
    if (!owner) return;
    if (!createdIdsRef.current.has(activeId)) {
      for (const id of createdIdsRef.current) {
        void embeddedBrowserSetBounds({ id, conversationId: owner, x: 0, y: 0, width: 0, height: 0 })?.catch(() => {});
      }
      const savedTab = tabsRef.current.find(tab => tab.id === activeId);
      if (savedTab && savedPagesToRestoreRef.current.has(activeId)) {
        const canRestoreSnapshot = Boolean(
          (savedTab.isSuspended || savedTab.browserStorageId)
          && typeof desktop()?.embeddedBrowser?.restoreTab === "function",
        );
        if (canRestoreSnapshot) {
          savedPagesToRestoreRef.current.delete(activeId);
          const navReq = (navigationRequestsRef.current.get(activeId) ?? 0) + 1;
          navigationRequestsRef.current.set(activeId, navReq);
          inFlightNavigationsRef.current.add(activeId);
          const stillOwned = () => ownerRef.current === owner
            && ownerGenerationRef.current === generation
            && navigationRequestsRef.current.get(activeId) === navReq;
          const failed = (error?: unknown) => {
            if (!stillOwned()) return;
            // A restore can fail because the user declined a private target.
            // Never turn this into a manual navigation to the persisted URL.
            setTabs(current => current.map(tab => tab.id !== activeId ? tab : {
              ...tab, loading: false, restoreFailed: true,
              error: tab.error ?? (error instanceof Error ? error.message : translateApp("无法恢复浏览器标签页。")),
            }));
          };
          void restoreBrowserWorkbenchTab(owner, savedTab.id).then(async (res) => {
            if (!stillOwned() || res.superseded) return;
            if (res.restored || res.alreadyLive) {
              createdIdsRef.current.add(savedTab.id);
              const restoredUrl = res.target?.url || res.snapshot?.url || savedTab.url;
              if (restoredUrl && (restoredUrl !== "about:blank" || savedTab.url === "about:blank")) {
                visibleIdsRef.current.add(savedTab.id);
              }
              setTabs((current) => current.map((tab) => {
                if (tab.id !== savedTab.id) return tab;
                if (res.target) return updateTabFromEvent(tab, { ...res.target, type: "restored", isSuspended: false });
                return {
                  ...tab,
                  isSuspended: false,
                  sessionState: "live-detached",
                  url: restoredUrl || tab.url,
                  title: res.snapshot?.title || tab.title,
                  canGoBack: res.snapshot?.canGoBack ?? tab.canGoBack,
                  canGoForward: res.snapshot?.canGoForward ?? tab.canGoForward,
                };
              }));
              if (activeIdRef.current !== activeId) return;
              await embeddedBrowserActivate(owner, savedTab.id);
              if (stillOwned() && activeIdRef.current === activeId) syncBounds();
              return;
            }
            failed();
          }).catch(failed).finally(() => {
            if (stillOwned()) inFlightNavigationsRef.current.delete(activeId);
          });
        } else if (savedTab.url) {
          void performNativeNavigation(savedTab.id, savedTab.url, { automaticRestore: true });
        }
      }
      return;
    }
    const navigationRequest = navigationRequestsRef.current.get(activeId);
    const isCurrent = () => ownerRef.current === owner && ownerGenerationRef.current === generation
      && activeIdRef.current === activeId && navigationRequestsRef.current.get(activeId) === navigationRequest;
    void Promise.resolve(embeddedBrowserActivate(owner, activeId)).then(async (activated) => {
      if (!isCurrent()) return;
      if (!activated) await reconcileNativeTab(activeId);
    }).catch((error) => {
      if (!isCurrent()) return;
      setTabs((current) => current.map((tab) => tab.id === activeId
        ? { ...tab, error: error instanceof Error ? error.message : translateApp("无法激活浏览器标签页。") }
        : tab));
    });
    if (visibleIdsRef.current.has(activeId)) window.requestAnimationFrame(syncBounds);
  }, [activeId, browserHydrated, performNativeNavigation, reconcileNativeTab, syncBounds]);

  // Focus a new address in the commit that mounts it. A deferred timer can
  // otherwise take focus back after the user has returned to the composer.
  const pendingAddressFocus = useRef<string | null>(null);
  useLayoutEffect(() => {
    const requested = pendingAddressFocus.current;
    pendingAddressFocus.current = null;
    if (requested === activeId && browserVisible && !activeTab.url) addressRef.current?.focus();
  }, [activeId, activeTab.url, browserVisible, conversationId]);

  const openTab = useCallback((requestedUrl = "", newTabId?: string, afterId?: string, restored?: { viewport: BrowserDeviceViewport | null }) => {
    const insertAt = afterId ? tabsRef.current.findIndex(tab => tab.id === afterId) + 1 : tabsRef.current.length;
    if (afterId && !insertAt) return;
    const reusableBlank = requestedUrl && !newTabId
      ? tabsRef.current.find((tab) => !tab.url && !visibleIdsRef.current.has(tab.id))
      : undefined;
    const tab = requestedUrl
      ? {
          ...(reusableBlank ?? blankTab(newTabId)),
          url: requestedUrl,
          draftUrl: requestedUrl,
          pendingNavigationUrl: requestedUrl,
          loading: true,
          error: undefined,
        }
      : blankTab(newTabId);
    // A real, saved empty tab can be the user's only remaining tab. Only
    // replace the synthetic placeholder created while mounting an empty panel.
    const replacePlaceholder = restored && tabsRef.current.length === 1
      && tabsRef.current[0].id === generatedPlaceholder.current && !tabsRef.current[0].url && !tabsRef.current[0].draftUrl;
    const nextTabs = replacePlaceholder ? [tab] : reusableBlank
      ? tabsRef.current.map((current) => current.id === tab.id ? tab : current)
      : [...tabsRef.current.slice(0, insertAt), tab, ...tabsRef.current.slice(insertAt)];
    pendingAddressFocus.current = requestedUrl ? null : tab.id;
    setTabs(nextTabs);
    if (!reusableBlank) setViewports(current => ({ ...current, [tab.id]: restored ? restored.viewport
      : alwaysShowDeviceToolbar.current ? { ...DEFAULT_DEVICE_VIEWPORT } : null }));
    activeIdRef.current = tab.id;
    setActiveId(tab.id);
    if (requestedUrl) void performNativeNavigation(tab.id, requestedUrl, restored ? { automaticRestore: true } : undefined);
    return tab.id;
  }, [performNativeNavigation, setTabs]);

  const removeClosedTab = useCallback((tabId: string) => {
    discardClosedBrowserPresentation({ id: tabId, conversationId: ownerRef.current });
    visibleIdsRef.current.delete(tabId);
    createdIdsRef.current.delete(tabId);
    savedPagesToRestoreRef.current.delete(tabId);
    navigationRequestsRef.current.delete(tabId);
    inFlightNavigationsRef.current.delete(tabId);
    setAnnotationDrafts((current) => omitTabPageKeys(current, tabId));
    setFeedbackStatus((current) => omitTabPageKeys(current, tabId));
    setSavedAnnotationPreviews((current) => omitTabPageKeys(current, tabId));
    setViewports((current) => omitTabIdKey(current, tabId));
    setAiViewportByTab((current) => omitTabIdKey(current, tabId));
    setAgentControlByTab((current) => omitTabIdKey(current, tabId));
    setInspectorPage((current) => (current && pageKeyBelongsToTab(current, tabId) ? null : current));
    setSettingsPage((current) => (current && pageKeyBelongsToTab(current, tabId) ? null : current));
    setDesignModePage((current) => (current && pageKeyBelongsToTab(current, tabId) ? null : current));
    setCommentBubblePage((current) => (current && pageKeyBelongsToTab(current, tabId) ? null : current));
    setSitePermissionPrompt((current) => (current?.tabId === tabId ? null : current));
    const index = tabsRef.current.findIndex((tab) => tab.id === tabId);
    if (index < 0) return;
    const liveTabs = tabsRef.current.filter((tab) => tab.id !== tabId);
    if (liveTabs.length === 0) {
      const replacement = blankTab();
      setTabs([replacement]);
      activeIdRef.current = replacement.id;
      setActiveId(replacement.id);
      onLastTabClosed?.();
    } else {
      setTabs(liveTabs);
      const wasActive = activeIdRef.current === tabId;
      if (activeIdRef.current === tabId) {
        const next = liveTabs[Math.min(index, liveTabs.length - 1)];
        activeIdRef.current = next.id;
        setActiveId(next.id);
      }
      onTabClosed?.(tabId, wasActive);
    }
  }, [setTabs, onLastTabClosed, onTabClosed]);

  useEffect(() => {
    if (!isDesktop()) return;
    const api = desktop()?.embeddedBrowser;
    if (typeof api?.onTeardownRequest !== "function" || typeof api?.acknowledgeTeardown !== "function") return;
    const unsubscribeTeardown = onEmbeddedBrowserTeardownRequest((payload) => {
      void handleHostBrowserTeardownRequest(payload).then((ack) => {
        if (!ack?.finalized || !ack.suspended) return;
        const tabId = payload.id || payload.browserTabId;
        if (!tabId || payload.conversationId !== ownerRef.current) return;
        visibleIdsRef.current.delete(tabId);
        createdIdsRef.current.delete(tabId);
        savedPagesToRestoreRef.current.add(tabId);
        setTabs((current) => current.map((tab) => (
          tab.id === tabId
            ? updateTabFromEvent(tab, {
                id: tabId,
                conversationId: payload.conversationId,
                type: "suspended",
                url: ack.snapshot?.url ?? tab.url,
                title: ack.snapshot?.title ?? tab.title,
                faviconUrl: ack.snapshot?.faviconUrl ?? tab.faviconUrl,
                loading: false,
                canGoBack: ack.snapshot?.canGoBack ?? tab.canGoBack,
                canGoForward: ack.snapshot?.canGoForward ?? tab.canGoForward,
                browserStorageId: ack.browserStorageId || payload.browserStorageId || tab.browserStorageId,
                isSuspended: true,
                sessionState: "suspended",
                snapshot: ack.snapshot,
              })
            : tab
        )));
      });
    });
    return () => unsubscribeTeardown?.();
  }, [setTabs]);

  useEffect(() => {
    if (!isDesktop()) return;
    const unsubscribe = onEmbeddedBrowserEvent((event) => {
      if (event.conversationId !== ownerRef.current) return;
      // The global desktop listener owns automatic presentation, including
      // current-owner and user-dismissal checks while this panel is unmounted.
      if (event.type === "presentation-requested" || event.type === "teardown-requested" || event.type === "annotation-toolbar") return;
      if (event.type === "suspended") {
        visibleIdsRef.current.delete(event.id);
        createdIdsRef.current.delete(event.id);
        savedPagesToRestoreRef.current.add(event.id);
        setTabs((current) => current.map((tab) => tab.id === event.id ? updateTabFromEvent(tab, event) : tab));
        return;
      }
      if (event.type === "restored") {
        savedPagesToRestoreRef.current.delete(event.id);
        createdIdsRef.current.add(event.id);
        const restoredExisting = tabsRef.current.find((tab) => tab.id === event.id);
        const explicitBlank = restoredExisting?.url === "about:blank" || restoredExisting?.pendingNavigationUrl === "about:blank";
        if (event.url && (event.url !== "about:blank" || explicitBlank)) visibleIdsRef.current.add(event.id);
        setTabs((current) => current.map((tab) => tab.id === event.id ? updateTabFromEvent(tab, event) : tab));
        if (event.id === activeIdRef.current && (event.url !== "about:blank" || explicitBlank)) {
          window.requestAnimationFrame(syncBounds);
        }
        return;
      }
      if (event.type === "find-result" || event.type === "find-request" || event.type === "print-request") return;
      if (event.type === "comment-overlay-opened" || event.type === "comment-overlay-updated" || event.type === "comment-overlay-saved" || event.type === "comment-overlay-direct-submit" || event.type === "comment-overlay-deleted" || event.type === "comment-overlay-closed" || event.type === "design-overlay-changed" || event.type === "attach-image" || event.type === "browser-use-viewport" || event.type === "browser-use-page-released" || event.type === "browser-use-cursor-arrived") {
        // The mounted comment editor consumes its own session events. A late
        // open acknowledgement must neither replace its page key nor reopen it.
        if (event.type === "browser-use-viewport") {
          const vp = event.viewport && event.viewport.locked
            ? { width: event.viewport.width, height: event.viewport.height, locked: true }
            : null;
          setAiViewportByTab((cur) => ({ ...cur, [event.id]: vp }));
          if (vp) setAgentControlByTab((cur) => ({ ...cur, [event.id]: true }));
        } else if (event.type === "browser-use-page-released") {
          setAiViewportByTab((cur) => ({ ...cur, [event.id]: null }));
          setAgentControlByTab((cur) => ({ ...cur, [event.id]: false }));
        }
        return;
      }
      if (event.type === "zoom-changed") return;
      // Codex 49173 webview 853387/rJ reports clipboard outcomes only to
      // the original conversation and tab, never as a navigation failure.
      if (event.type === "screenshot-copied" || event.type === "screenshot-copy-failed") {
        if (event.id !== activeIdRef.current) return;
        const copied = event.type === "screenshot-copied";
        pushToast(formatMessage({ id: copied ? "thread.browser.screenshot.copied" : "thread.browser.screenshot.copyFailed" }),
          copied ? "success" : "error");
        return;
      }
      if (event.type === "permission-requested" && event.requestId && event.permission && event.origin) {
        setSettingsPage(null);
        setSitePermissionPrompt({
          id: event.requestId,
          tabId: event.id,
          origin: event.origin,
          embeddingOrigin: event.embeddingOrigin,
          categories: event.categories?.length ? [...new Set(event.categories)] : [event.permission],
        });
        return;
      }
      if (event.type === "permission-resolved" && event.requestId) {
        setSitePermissionPrompt((current) => (current?.id === event.requestId ? null : current));
        return;
      }
      if (event.type === "numbered-shortcut" || event.type === "external-link-request"
        || event.type === "bookmark-page" || event.type === "toggle-annotation-mode" || event.type === "reopen-closed-tab") {
        const state = useAppStore.getState();
        if (browserOwnerId(state) !== event.conversationId || state.pendingConversationSwitchId
          || event.id !== activeIdRef.current || !createdIdsRef.current.has(event.id)
          || !state.rightPanelOpen || state.rightStackTab !== "browser") return;
        if (event.type === "numbered-shortcut") {
          const { target, index } = event.numberedShortcut!;
          window.dispatchEvent(new CustomEvent(target === "tabs" ? "select-numbered-tab" : "select-numbered-chat", {
            detail: { index, conversationId: state.conversationId, surface: "sidebar" },
          }));
        } else if (event.type === "reopen-closed-tab") {
          window.dispatchEvent(new Event("workspace:reopen-closed-tab", { cancelable: true }));
        } else if (event.type === "bookmark-page" || event.type === "toggle-annotation-mode") {
          window.dispatchEvent(new Event(`browser:${event.type}`));
        } else {
          void openExternal(event.requestedUrl!);
        }
        return;
      }
      if (event.type === "closed") {
        removeClosedTab(event.id);
        return;
      }
      if (event.type === "pointer-down") {
        if (event.id === activeIdRef.current) {
          bookmarkButton.current?.dismiss();
          closeMoreMenu();
          setSettingsPage(null);
          releaseAddressToGuest();
          document.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
        }
        return;
      }
      if (event.type === "new-tab-request" && event.requestedUrl) {
        openTab(event.requestedUrl);
        return;
      }
      const trackedTab = tabsRef.current.find((tab) => tab.id === event.id);
      // A restored guest can emit loading before restored. Its tab already exists.
      const knownTab = createdIdsRef.current.has(event.id) || trackedTab?.isSuspended;
      createdIdsRef.current.add(event.id);
      const explicitBlank = trackedTab?.url === "about:blank" || trackedTab?.pendingNavigationUrl === "about:blank";
      if (event.url && (event.url !== "about:blank" || explicitBlank)) visibleIdsRef.current.add(event.id);
      else if (event.url === "about:blank") visibleIdsRef.current.delete(event.id);
      setTabs((current) => {
        const existing = current.find((tab) => tab.id === event.id);
        if (existing) {
          return current.map((tab) => tab.id === event.id ? updateTabFromEvent(tab, event) : tab);
        }
        const tab = updateTabFromEvent(blankTab(event.id), event);
        const openerIndex = current.findIndex(candidate => candidate.id === event.insertToRightOfTabId);
        return openerIndex < 0 ? [...current, tab]
          : [...current.slice(0, openerIndex + 1), tab, ...current.slice(openerIndex + 1)];
      });
      if (!knownTab) {
        setViewports(current => ({ ...current, [event.id]: alwaysShowDeviceToolbar.current ? { ...DEFAULT_DEVICE_VIEWPORT } : null }));
        if (event.active !== false && !isBackgroundBrowserPage(event)) {
          activeIdRef.current = event.id;
          setActiveId(event.id);
        }
      }
      if (event.id === activeIdRef.current && (event.url !== "about:blank" || explicitBlank)) {
        window.requestAnimationFrame(syncBounds);
      }
    });
    return () => unsubscribe?.();
  }, [formatMessage, openTab, releaseAddressToGuest, removeClosedTab]);

  useEffect(() => () => {
    ownerGenerationRef.current += 1;
    pageGenerationRef.current += 1;
    inspectorRequestRef.current += 1;
    occlusion.current = null;
    if (restoreFocusFrameRef.current != null) {
      window.cancelAnimationFrame(restoreFocusFrameRef.current);
      restoreFocusFrameRef.current = null;
    }
    const owner = ownerRef.current;
    for (const id of createdIdsRef.current) {
      if (owner) {
        void embeddedBrowserSetBounds({ id, conversationId: currentBrowserOwnerId(owner), x: 0, y: 0, width: 0, height: 0 })?.catch(() => {});
      }
    }
    visibleIdsRef.current.clear();
  }, []);

  const navigate = async (tabId: string, rawValue: string) => {
    const normalized = normalizeBrowserInput(rawValue);
    if (!normalized) return;
    const isAboutBlank = /^about:blank$/i.test(normalized);
    const target = isAboutBlank ? new URL("about:blank") : (parseHttpUrl(normalized) ?? parseLocalFileUrl(normalized));
    if (!target) {
      setTabs((current) => current.map((tab) => (
        tab.id === tabId ? { ...tab, error: translateApp("支持 HTTP(S) 地址和本地文件地址，地址不能包含登录凭据。") } : tab
      )));
      return;
    }
    const targetHref = isAboutBlank ? "about:blank" : target.toString();
    // The Electron main process owns private-network approval so every entry
    // path (address bar, tool card, popup, redirect, or agent control bridge)
    // crosses the same security boundary exactly once.
    setTabs((current) => current.map((tab) => (
      tab.id === tabId
        ? {
            ...tab,
            ...(isAboutBlank ? { url: "about:blank" } : {}),
            draftUrl: targetHref,
            pendingNavigationUrl: targetHref,
            loading: true,
            error: undefined,
          }
        : tab
    )));
    await performNativeNavigation(tabId, targetHref);
  };

  const cancelAddressEditing = useCallback((tabId: string) => {
    setTabs((current) => current.map((tab) => (
      tab.id === tabId ? { ...tab, draftUrl: tab.url, pendingNavigationUrl: undefined } : tab
    )));
    setAddressFocused(false);
    if (document.activeElement === addressRef.current) addressRef.current?.blur();
  }, [setTabs]);

  const restorePageFocus = useCallback((expectedOwner: string, expectedTabId: string) => {
    if (restoreFocusFrameRef.current != null) {
      window.cancelAnimationFrame(restoreFocusFrameRef.current);
      restoreFocusFrameRef.current = null;
    }
    const generation = ownerGenerationRef.current;
    const pageGen = pageGenerationRef.current;
    restoreFocusFrameRef.current = window.requestAnimationFrame(() => {
      restoreFocusFrameRef.current = null;
      const stillActiveTarget = () => ownerRef.current === expectedOwner
        && ownerGenerationRef.current === generation
        && pageGenerationRef.current === pageGen
        && activeIdRef.current === expectedTabId
        && tabsRef.current.some((tab) => tab.id === expectedTabId)
        && browserVisibleRef.current
        && !useAppStore.getState().pendingConversationSwitchId
        && document.visibilityState !== "hidden";
      const canClaimFocus = () => !document.activeElement
        || document.activeElement === document.body
        || document.activeElement === panelRef.current;
      if (!stillActiveTarget() || !canClaimFocus()) return;
      const focusPanelFallback = () => {
        if (stillActiveTarget() && canClaimFocus()) {
          panelRef.current?.focus({ preventScroll: true });
        }
      };
      if (createdIdsRef.current.has(expectedTabId) && visibleIdsRef.current.has(expectedTabId)) {
        void Promise.resolve(embeddedBrowserRunAction(expectedOwner, expectedTabId, "focus"))
          .then((accepted) => {
            if (!accepted) focusPanelFallback();
          })
          .catch(() => {
            focusPanelFallback();
          });
      } else {
        focusPanelFallback();
      }
    });
  }, []);

  const runNavigationAction = useCallback(async (
    tabId: string,
    action: "back" | "forward" | "reload" | "stop" | "focus",
    ignoreCache = false,
  ) => {
    const owner = ownerRef.current;
    const generation = ownerGenerationRef.current;
    if (!owner) return;
    const request = (navigationRequestsRef.current.get(tabId) ?? 0) + 1;
    navigationRequestsRef.current.set(tabId, request);
    inFlightNavigationsRef.current.add(tabId);
    const isCurrent = () => ownerRef.current === owner
      && ownerGenerationRef.current === generation
      && navigationRequestsRef.current.get(tabId) === request;
    try {
      const accepted = await (ignoreCache
        ? embeddedBrowserRunAction(owner, tabId, action, true)
        : embeddedBrowserRunAction(owner, tabId, action));
      if (!isCurrent()) return;
      if (accepted) {
        if (action === "stop") {
          setTabs((current) => current.map((tab) => {
            if (tab.id !== tabId) return tab;
            const shouldResetPending = tab.pendingNavigationUrl !== undefined && tab.draftUrl === tab.pendingNavigationUrl;
            return {
              ...tab,
              draftUrl: shouldResetPending ? tab.url : tab.draftUrl,
              pendingNavigationUrl: shouldResetPending ? undefined : tab.pendingNavigationUrl,
              loading: false,
            };
          }));
        }
        return;
      }
      await reconcileNativeTab(tabId);
      if (!isCurrent()) return;
      setTabs((current) => current.map((tab) => tab.id === tabId
        ? { ...tab, loading: false, error: translateApp("浏览器未接受{action}操作。", { action: translateApp(action === "reload" ? "刷新" : action === "stop" ? "停止" : action === "back" ? "后退" : "前进") }) }
        : tab));
    } catch (error) {
      if (!isCurrent()) return;
      await reconcileNativeTab(tabId).catch(() => false);
      if (!isCurrent()) return;
      setTabs((current) => current.map((tab) => tab.id === tabId
        ? { ...tab, loading: false, error: error instanceof Error ? error.message : translateApp("浏览器操作失败。") }
        : tab));
    } finally {
      if (isCurrent()) inFlightNavigationsRef.current.delete(tabId);
    }
  }, [reconcileNativeTab]);

  useEffect(() => {
    if (!isDesktop() || !browserHydrated) return;
    return subscribeBrowserRequests((request) => {
      if (request.conversationId !== ownerRef.current) return;
      if ((request.kind === "focus-address" || request.kind === "reopen") && !browserVisible) return;
      acknowledgeBrowserRequest(request.id);
      if (request.kind === "reopen") {
        // 49173 XOpw: a closed page gets its route back, never its old grants.
        if (!tabsRef.current.some(tab => tab.id === request.targetId)) {
          openTab(request.url, request.targetId, undefined, request);
        }
        return;
      }
      if (request.kind === "focus-address") {
        window.requestAnimationFrame(() => {
          if (request.conversationId !== ownerRef.current) return;
          focusAddress();
        });
        return;
      }
      if (request.kind === "background") {
        const target = request.target;
        if (request.phase === "failed") {
          removeClosedTab(target.id);
          return;
        }
        const existing = tabsRef.current.some(tab => tab.id === target.id);
        savedPagesToRestoreRef.current.delete(target.id);
        if (request.phase === "ready") {
          createdIdsRef.current.add(target.id);
          if (target.url && target.url !== "about:blank") visibleIdsRef.current.add(target.id);
        }
        if (request.phase !== "pending" || !createdIdsRef.current.has(target.id)) {
          setTabs(current => existing
            ? current.map(tab => tab.id === target.id ? updateTabFromEvent(tab, target) : tab)
            : [...current, updateTabFromEvent(blankTab(target.id), target)]);
        }
        if (!existing) setViewports(current => ({ ...current,
          [target.id]: alwaysShowDeviceToolbar.current ? { ...DEFAULT_DEVICE_VIEWPORT } : null }));
        // Persist the real current selection synchronously before the helper's
        // navigation can publish its first native loading event.
        writeBrowserWorkbench(conversationId, { activeId: activeIdRef.current,
          tabs: tabsRef.current.map(({ id, title, url, draftUrl, faviconUrl, browserStorageId, isSuspended, sessionState, committedUrl, canGoBack, canGoForward, navigation }) =>
            ({ id, title, url, draftUrl, ...(faviconUrl !== undefined ? { faviconUrl } : {}), ...(browserStorageId ? { browserStorageId } : {}), ...(typeof isSuspended === "boolean" ? { isSuspended } : {}), ...(sessionState ? { sessionState } : {}), ...(committedUrl !== undefined ? { committedUrl } : {}), ...(typeof canGoBack === "boolean" ? { canGoBack } : {}), ...(typeof canGoForward === "boolean" ? { canGoForward } : {}), ...(navigation ? { navigation } : {}) })),
          layout: browserWorkbenchLayout(useAppStore.getState()) });
        if (request.phase === "ready" && activeIdRef.current === target.id) {
          const generation = ownerGenerationRef.current;
          void Promise.resolve(embeddedBrowserActivate(conversationId, target.id)).then(() => {
            if (ownerRef.current === conversationId && ownerGenerationRef.current === generation
              && activeIdRef.current === target.id) syncBounds();
          }).catch(() => {});
        }
        return;
      }
      if (request.kind === "present") {
        const target = request.target;
        createdIdsRef.current.add(target.id);
        visibleIdsRef.current.add(target.id);
        setTabs((current) => current.some((tab) => tab.id === target.id)
          ? current
          : [...current.filter((tab) => tab.url || createdIdsRef.current.has(tab.id)), updateTabFromEvent(blankTab(target.id), target)]);
        activeIdRef.current = target.id;
        setActiveId(target.id);
        // Activation and real native bounds are sent by the existing layout
        // effect after React commits this same target's browser surface.
        window.requestAnimationFrame(syncBounds);
        return;
      }
      if (request.kind === "open") {
        if (request.targetId) {
          const existingById = tabsRef.current.find((tab) => tab.id === request.targetId);
          if (existingById) {
            setTabs((current) => current.map((tab) => (
              tab.id === request.targetId
                ? { ...tab, url: request.url, draftUrl: request.url, pendingNavigationUrl: request.url, loading: true, error: undefined }
                : tab
            )));
            activeIdRef.current = request.targetId;
            setActiveId(request.targetId);
            void performNativeNavigation(request.targetId, request.url);
            return;
          }
          const soleBlank = tabsRef.current.length === 1 && !tabsRef.current[0].url && !visibleIdsRef.current.has(tabsRef.current[0].id)
            ? tabsRef.current[0]
            : null;
          if (soleBlank) {
            const transferredTab: BrowserTab = {
              ...blankTab(request.targetId),
              url: request.url,
              draftUrl: request.url,
              pendingNavigationUrl: request.url,
              loading: true,
              error: undefined,
            };
            setTabs([transferredTab]);
            setViewports(current => ({ ...current, [request.targetId!]: alwaysShowDeviceToolbar.current ? { ...DEFAULT_DEVICE_VIEWPORT } : null }));
            activeIdRef.current = request.targetId;
            setActiveId(request.targetId);
            void performNativeNavigation(request.targetId, request.url);
            return;
          }
          openTab(request.url, request.targetId);
          return;
        }
        // Present the existing native target. Explicit new tabs are created by
        // the tab control; readiness events must not multiply the same page,
        // and failed or unbacked tabs must not block opening a working page.
        const existing = tabsRef.current.find((tab) => (
          tab.url === request.url
          && !tab.error
          && (createdIdsRef.current.has(tab.id)
            || inFlightNavigationsRef.current.has(tab.id)
            || savedPagesToRestoreRef.current.has(tab.id)
            || isBackgroundBrowserPage({ id: tab.id, conversationId: ownerRef.current }))
        ));
        if (existing) {
          activeIdRef.current = existing.id;
          setActiveId(existing.id);
          window.requestAnimationFrame(syncBounds);
        } else openTab(request.url);
        return;
      }
      if (request.kind === "new") {
        const placeholder = tabsRef.current.find(tab => tab.id === placeholderTab.current && !tab.url);
        if (placeholder) {
          setActiveId(placeholder.id);
          placeholderTab.current = "";
          generatedPlaceholder.current = null;
          addressRef.current?.focus();
        } else openTab();
        return;
      }
      if (request.kind === "resume") {
        const tab = tabsRef.current.find((candidate) => candidate.id === request.targetId);
        if (tab) {
          activeIdRef.current = tab.id;
          setActiveId(tab.id);
          if (tab.url !== request.url || ((tab.error || tab.loadError || tab.restoreFailed)
            && !inFlightNavigationsRef.current.has(tab.id))) {
            void performNativeNavigation(tab.id, request.url);
          }
        } else {
          openTab(request.url);
        }
        return;
      }
      if (!workspaceRootsEqual(request.workspaceRoot, useAppStore.getState().workingDirectory)) return;
      for (const tab of tabsRef.current) {
        if (createdIdsRef.current.has(tab.id) && previewUrlsShareOrigin(tab.url, request.url)) {
          void runNavigationAction(tab.id, "reload");
        }
      }
    });
  }, [browserHydrated, conversationId, focusAddress, openTab, performNativeNavigation, removeClosedTab, runNavigationAction, setTabs, syncBounds, browserVisible]);

  const closeTab = async (tabId: string): Promise<boolean> => {
    const index = tabsRef.current.findIndex((tab) => tab.id === tabId);
    if (index < 0) return false;
    const owner = ownerRef.current;
    const generation = ownerGenerationRef.current;
    if (!owner) return false;
    const targetTab = tabsRef.current[index];
    if (requiresNativeClose(targetTab)) {
      try {
        const closed = await embeddedBrowserClose(owner, tabId);
        if (ownerRef.current !== owner || ownerGenerationRef.current !== generation) return false;
        if (!closed) {
          const stillNative = await reconcileNativeTab(tabId).catch(() => true);
          if (ownerRef.current !== owner || ownerGenerationRef.current !== generation) return false;
          if (!stillNative && !inFlightNavigationsRef.current.has(tabId)
            && !isBackgroundBrowserPage({ id: tabId, conversationId: owner })) {
            removeClosedTab(tabId);
            return true;
          }
          setTabs((current) => current.map((tab) => (
            tab.id === tabId ? { ...tab, error: "Desktop browser rejected the close request." } : tab
          )));
          return false;
        }
      } catch (error) {
        if (ownerRef.current !== owner || ownerGenerationRef.current !== generation) return false;
        const stillNative = await reconcileNativeTab(tabId).catch(() => true);
        if (ownerRef.current !== owner || ownerGenerationRef.current !== generation) return false;
        if (!stillNative && !inFlightNavigationsRef.current.has(tabId)
          && !isBackgroundBrowserPage({ id: tabId, conversationId: owner })) {
          removeClosedTab(tabId);
          return true;
        }
        setTabs((current) => current.map((tab) => (
          tab.id === tabId
            ? { ...tab, error: error instanceof Error ? error.message : translateApp("关闭标签页失败。") }
            : tab
        )));
        return false;
      }
    } else {
      // No native "closed" event will arrive for a blank tab. The last tab
      // unmounts this panel before its normal persistence effect can run.
      projectBrowserWorkbenchEvent({ ...targetTab, type: "closed", conversationId: owner });
    }
    removeClosedTab(tabId);
    return true;
  };

  const toggleTabAudioMute = useCallback(async (tabId: string) => {
    const targetTab = tabsRef.current.find((item) => item.id === tabId);
    const owner = ownerRef.current;
    if (!owner || !targetTab?.url || targetTab.isSuspended) return;
    const nextMuted = !isTabAudioMuted(targetTab);
    const eb = desktop()?.embeddedBrowser;
    if (!eb?.setAudioMuted) {
      pushToast(locale === "en-US" ? "Tab audio mute is unavailable in this runtime." : "当前运行环境不支持标签页静音控制。", "error");
      return;
    }
    try {
      const result = await eb.setAudioMuted({ browserTabId: targetTab.id, conversationId: owner, muted: nextMuted });
      // A newer native event, close or owner switch takes precedence over a late reply.
      if (!tabsRef.current.includes(targetTab)) return;
      const audioMuted = typeof result === "object" && result ? result.audioMuted : nextMuted;
      setTabs(current => current.map(item => item === targetTab ? { ...item, audioMuted } : item));
    } catch (error) {
      pushToast(error instanceof Error ? error.message : String(error), "error");
    }
  }, [isTabAudioMuted, locale, setTabs]);

  // Codex 49173, wEbk.windowTransfer.canTransfer and DWFW.moveTabToNewWindow.
  // A real page can move once. A URL alone cannot recreate its live state.
  const supportsDetach = Boolean(desktop()?.windowControls?.detachTarget && !isDetachedBrowserWindow() && !runtime()?.remoteHost?.id);
  const canDetachTab = (tab: BrowserTab) => {
    const owner = ownerRef.current;
    const state = useAppStore.getState();
    if (!supportsDetach || !owner || owner.startsWith("client-draft:") || browserOwnerId(state) !== owner
      || state.pendingConversationSwitchId || tab.isSuspended || !/^https?:\/\//i.test(tab.url)
      || !createdIdsRef.current.has(tab.id) || movingTabs.current.has(JSON.stringify([owner, tab.id]))) return false;
    const page = JSON.stringify([owner, tab.id, tab.url]);
    return !annotationDrafts[page]?.open && annotationPickerPage !== page && designModePage !== page && commentBubblePage !== page;
  };
  const detachTab = async (id: string): Promise<boolean> => {
    const tab = tabsRef.current.find(candidate => candidate.id === id);
    const detach = desktop()?.windowControls?.detachTarget;
    const owner = ownerRef.current;
    if (!owner || !detach || !tab || !canDetachTab(tab)) return false;
    const generation = ownerGenerationRef.current;
    const key = JSON.stringify([owner, id]);
    movingTabs.current.add(key);
    try {
      const result = await detach({
        kind: "browser", url: tab.url, viewId: id, conversationId: owner,
        workspaceRoot: useAppStore.getState().workingDirectory || "", requireTransfer: true,
      });
      if (!result?.transferred) return false;
      if (ownerRef.current === owner && ownerGenerationRef.current === generation) removeClosedTab(id);
      return true;
    } catch (error) {
      if (ownerRef.current === owner && ownerGenerationRef.current === generation) {
        pushToast(error instanceof Error ? error.message : String(error), "error");
      }
      return false;
    } finally {
      movingTabs.current.delete(key);
    }
  };

  const restoreDetachedTab = useCallback(async (tab: BrowserTab) => {
    const restore = desktop()?.windowControls?.restoreDetachedTarget;
    if (!restore || tab.isSuspended || !tab.url) return false;
    const owner = ownerRef.current;
    const shouldCloseWindow = tabsRef.current.length <= 1;
    const result = await restore({
      viewId: tab.id,
      url: tab.url,
      conversationId: owner || undefined,
      closeWindow: shouldCloseWindow,
      ...(!runtime()?.remoteHost?.id && createdIdsRef.current.has(tab.id) ? { requireTransfer: true } : {}),
    });
    if (!result?.restored) return false;
    if (!shouldCloseWindow && owner === ownerRef.current) {
      if (result.transferred) removeClosedTab(tab.id);
      else return closeTab(tab.id);
    }
    return true;
  }, [closeTab, removeClosedTab]);

  useEffect(() => {
    const owner = ownerRef.current || conversationId || "__global__";
    const activeMedia: BrowserMediaActivityEntry[] = tabs
      .filter((tab) => {
        const rec = tab as BrowserTab & { audible?: boolean; isAudible?: boolean; mediaCapture?: boolean; capturingMedia?: boolean };
        return Boolean(tab.url && (rec.audible || rec.isAudible || rec.mediaCapture || rec.capturingMedia));
      })
      .map((tab) => {
        const rec = tab as BrowserTab & { audible?: boolean; isAudible?: boolean; mediaCapture?: boolean; capturingMedia?: boolean };
        return {
          tabId: tab.id,
          conversationId: owner,
          title: tab.title || tab.url,
          url: tab.url,
          audible: Boolean(rec.audible || rec.isAudible),
          muted: isTabAudioMuted(tab),
          mediaCapture: Boolean(rec.mediaCapture || rec.capturingMedia),
        };
      });
    publishBrowserMediaActivity(owner, activeMedia);
  }, [tabs, conversationId, isTabAudioMuted]);

  useEffect(() => {
    const onMuteMediaTab = (event: Event) => {
      const detail = (event as CustomEvent<{ tabId?: string }>).detail;
      if (detail?.tabId && tabsRef.current.some((tab) => tab.id === detail.tabId)) {
        void toggleTabAudioMute(detail.tabId);
      }
    };
    window.addEventListener("browser:mute-media-tab", onMuteMediaTab);
    return () => window.removeEventListener("browser:mute-media-tab", onMuteMediaTab);
  }, [toggleTabAudioMute]);

  useImperativeHandle(ref, () => ({
    getViewport: id => viewports[id] ?? null,
    close: closeTab,
    detach: supportsDetach ? detachTab : undefined,
    activate: id => { useAppStore.getState().setRightStackTab("browser"); setActiveId(id); },
    toggleMute: toggleTabAudioMute,
    // Codex 509236, ex / ek insert after the opener. Duplicating a page
    // must create a new ID even if an unrelated blank tab is available.
    duplicate: id => {
      const target = tabsRef.current.find(tab => tab.id === id);
      return target && openTab(target.url, createTabId(), id);
    },
    newTabRight: id => openTab("", createTabId(), id),
    reload: async id => {
      await runNavigationAction(id, "reload");
    },
    rename: (id, title) => {
      const trimmed = title.trim();
      if (!trimmed) return;
      setTabs(current => current.map(tab => (tab.id === id ? { ...tab, title: trimmed } : tab)));
    },
    getTab: id => {
      const target = tabsRef.current.find(tab => tab.id === id);
      if (!target) return null;
      return { id: target.id, title: target.title, url: target.url, muted: isTabAudioMuted(target),
        isSuspended: target.isSuspended, ...(supportsDetach ? { canDetach: canDetachTab(target) } : {}) };
    },
  }));

  const openRecentArtifact = (item: NewTabRecentArtifact, replaceTabId: string, owner: string) => {
    const state = useAppStore.getState();
    if (state.conversationId !== owner || ownerRef.current !== owner || state.pendingConversationSwitchId
      || !state.rightPanelOpen || state.rightStackTab !== "browser" || activeIdRef.current !== replaceTabId
      || !tabsRef.current.some(tab => tab.id === replaceTabId && !tab.url)) return;
    const opened = item.artifactId ? openArtifactPreview({ artifactId: item.artifactId, name: item.label,
      mediaType: item.mediaType, kind: item.kind, conversationId: owner })
      : item.path ? openWorkspaceFilePreview({ path: item.path, name: item.label, mediaType: item.mediaType,
        kind: item.kind, workspaceRoot: item.workspaceRoot, conversationId: owner }) : false;
    if (opened) void closeTab(replaceTabId);
  };

  const annotationItems = () => {
    const note = annotationNote.trim();
    // Use the same per-anchor identity as submitBrowserComment. As in
    // 49173 edW / zi5V.Pi, one body covers all of the selected targets.
    const commentId = crypto.randomUUID();
    return (pickedElements.length ? pickedElements : [null]).map((element, index) => {
      const id = `browser_note_${commentId}_${index}`;
      const selector = element?.selector ?? annotationSelector.trim();
      const viewport = element?.viewport;
      const rect = element?.rect;
      const target = {
        targetId: activeTab.id, url: activeTab.url, selector: selector || undefined, note,
        xPercent: viewport && rect ? (rect.x + rect.width / 2) / viewport.width : undefined,
        yPercent: viewport && rect ? (rect.y + rect.height / 2) / viewport.height : undefined,
        widthPercent: viewport && rect ? rect.width / viewport.width : undefined,
        heightPercent: viewport && rect ? rect.height / viewport.height : undefined,
        viewportWidth: viewport?.width, viewportHeight: viewport?.height,
      };
      const annotation = { ...target, id, title: activeTab.title, createdAt: Date.now() };
      const reference = {
        ...target, kind: "browser_annotation" as const, path: `browser-comment:${commentId}:${index}`,
        name: t("页面批注"),
        browserSelections: element || selector ? browserSelections([{ ...element, id, selector }]) : undefined,
      };
      return { annotation, reference };
    });
  };

  const saveAnnotation = async () => {
    if (!annotationNote.trim() || !activeTab?.url) return;
    const owner = serverConversationId;
    const initialWorkbench = liveConversationWorkbenchState(useAppStore.getState());
    const workspaceRoot = useAppStore.getState().workingDirectory;
    const submittedPage = pageKey;
    const submittedDraft = annotationDraft;
    const items = annotationItems();
    setFeedbackSubmittingPage(submittedPage);
    try {
      const captured = await captureBrowserAnnotationAttachments({ conversationId: owner, workspaceRoot, targetId: activeTab.id, url: activeTab.url, elements: pickedElements });
      const firstCaptured = captured.composerAttachments.find((item) => Boolean(item.artifactId));
      if (firstCaptured?.artifactId) {
        setSavedAnnotationPreviews((current) => ({
          ...current,
          [submittedPage]: { artifactId: firstCaptured.artifactId!, name: firstCaptured.name, mediaType: firstCaptured.type, conversationId: owner },
        }));
      }
      useAppStore.setState((state) => {
        if (state.conversationId === owner) return { selectedMentions: [...state.selectedMentions, ...items.map((item) => item.reference)], attachments: [...state.attachments, ...captured.composerAttachments] };
        const workbench = state.conversationWorkbenchStates[owner] ?? initialWorkbench;
        return { conversationWorkbenchStates: { ...state.conversationWorkbenchStates, [owner]: { ...workbench,
          selectedMentions: [...workbench.selectedMentions, ...items.map((item) => item.reference)], attachments: [...workbench.attachments, ...captured.composerAttachments],
        } } };
      });
      if (useAppStore.getState().conversationId === owner) items.forEach(({ annotation }) => addBrowserAnnotation(annotation));
      setAnnotationDrafts((drafts) => drafts[submittedPage] === submittedDraft ? { ...drafts, [submittedPage]: { ...EMPTY_ANNOTATION_DRAFT, elements: [] } } : drafts);
    } catch (error) {
      setFeedbackStatus((statuses) => ({ ...statuses, [submittedPage]: formatBrowserAnnotationCaptureError(error) }));
      return;
    } finally { setFeedbackSubmittingPage((current) => current === submittedPage ? null : current); }
    const store = useAppStore.getState();
    if (store.conversationId !== owner) return;
    const chatPanel = store.panelSlots.find((slot) => slot.kind === "chat");
    if (chatPanel) store.focusPanel(chatPanel.id);
    else store.addPanel({ id: "main-chat", kind: "chat", label: "Chat" });
    window.dispatchEvent(new Event("composer:focus"));
    requestAnimationFrame(() => {
      const current = useAppStore.getState();
      if (current.conversationId !== owner || current.workingDirectory !== workspaceRoot) return;
      document.querySelector<HTMLTextAreaElement>("[data-composer-input]")?.focus();
    });
  };

  const sendAnnotation = async () => {
    if (!annotationNote.trim() || !activeTab.url || feedbackSubmittingPage === pageKey) return;
    const submittedPage = pageKey;
    const submittedDraft = annotationDraft;
    const owner = serverConversationId;
    const expectedTurnId = feedbackBusyBehavior === "steer" ? captureSteerTurnId(useAppStore.getState(), owner) : undefined;
    const items = annotationItems();
    const contextRefs = items.map(item => item.reference);
    setFeedbackSubmittingPage(submittedPage);
    let admissionStatus = "";
    let captured;
    try {
      captured = await captureBrowserAnnotationAttachments({ conversationId: owner, workspaceRoot: useAppStore.getState().workingDirectory, targetId: activeTab.id, url: activeTab.url, elements: pickedElements });
      const accepted = await sendChatMessage({
        displayContent: annotationNote.trim(), backendContent: await buildContextPayload(contextRefs), conversationId: owner,
        contextRefs, allowWhileStreaming: true, busyBehavior: feedbackBusyBehavior,
        expectedTurnId,
        attachments: captured.attachments, attachmentRefs: captured.attachmentRefs,
        awaitAdmission: true,
        onAdmission: (event) => {
          if (event.data?.steered === true) admissionStatus = t("已引导当前任务");
          else if (event.data?.queued === true) admissionStatus = t("反馈已排队");
          else admissionStatus = t("反馈已发送");
        },
      });
      if (!accepted) return;
    } catch (error) {
      const message = captured ? t("消息发送失败，请重试。") : formatBrowserAnnotationCaptureError(error);
      setFeedbackStatus((statuses) => ({ ...statuses, [submittedPage]: message }));
      return;
    } finally {
      setFeedbackSubmittingPage(current => current === submittedPage ? null : current);
    }
    // Admission owns this feedback. Keep any edits typed while it was in
    // flight, and leave the separate main-composer draft and references intact.
    if (useAppStore.getState().conversationId === owner) items.forEach((item) => addBrowserAnnotation(item.annotation));
    setAnnotationDrafts((drafts) => drafts[submittedPage] === submittedDraft
      ? { ...drafts, [submittedPage]: { ...EMPTY_ANNOTATION_DRAFT, open: true, elements: [] } }
      : drafts);
    setFeedbackStatus((statuses) => ({ ...statuses, [submittedPage]: admissionStatus }));
  };

  const pickPageTarget = async (kind: "element" | "region", options?: { openAnnotation?: boolean }) => {
    if (!activeTab?.url || pickerMode) return;
    const owner = ownerRef.current;
    const generation = pageGenerationRef.current;
    const tabId = activeTab.id;
    const openAnnotation = options?.openAnnotation ?? true;
    setPickerMode(kind);
    if (openAnnotation) updateAnnotationDraft({ open: true });
    setInspectorPage(null);
    setSettingsPage(null);
    try {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      if (pageGenerationRef.current !== generation || activeIdRef.current !== tabId) return;
      const result = await embeddedBrowserInspect(owner, tabId, kind);
      if (pageGenerationRef.current !== generation || activeIdRef.current !== tabId) return;
      if (!result?.ok) throw new Error(result?.error || t("页面目标选取失败。"));
      const value = result?.value as PickedElement | null | undefined;
      if (value === null) return;
      if (!value?.rect || !value.viewport) throw new Error(t("页面没有返回可用的选取结果。"));
      const targetPageKey = JSON.stringify([owner, tabId, activeTab.url]);
      setAnnotationDrafts((drafts) => {
        const current = drafts[targetPageKey] ?? EMPTY_ANNOTATION_DRAFT;
        const currentElements = current.elements ?? (current.pickedElement ? [current.pickedElement] : []);
        return {
          ...drafts,
          [targetPageKey]: {
            ...current,
            pickedElement: value,
            elements: [...currentElements.filter((item) => !value.selector || item.selector !== value.selector), value],
            selector: value.selector || "",
          },
        };
      });
    } catch (error) {
      if (pageGenerationRef.current !== generation || activeIdRef.current !== tabId) return;
      setTabs((current) => current.map((tab) => tab.id === tabId
        ? { ...tab, error: error instanceof Error ? error.message : t("页面目标选取失败。") }
        : tab));
    } finally {
      if (pageGenerationRef.current === generation && activeIdRef.current === tabId) {
        setPickerMode(null);
        if (openAnnotation) {
          requestAnimationFrame(() => {
            if (pageGenerationRef.current === generation && activeIdRef.current === tabId) annotationNoteRef.current?.focus();
          });
        }
      }
    }
  };

  const refreshInspector = useCallback(async () => {
    if (!activeTab?.url) return;
    const owner = ownerRef.current;
    const request = ++inspectorRequestRef.current;
    const tabId = activeTab.id;
    setInspectorLoading(true);
    setInspectorError("");
    setDiagnostics([]);
    try {
      const result = await embeddedBrowserInspect(owner, tabId, inspectorKind);
      if (inspectorRequestRef.current !== request) return;
      if (!result?.ok) throw new Error(result?.error || translateApp("页面诊断读取失败。"));
      setDiagnostics(result.value as BrowserDiagnosticItem[]);
    } catch (error) {
      if (inspectorRequestRef.current !== request) return;
      setInspectorError(error instanceof Error ? error.message : translateApp("页面诊断读取失败。"));
    } finally {
      if (inspectorRequestRef.current === request) {
        setInspectorLoading(false);
      }
    }
  }, [activeTab?.id, activeTab?.url, inspectorKind]);

  useEffect(() => {
    if (!inspectorOpen) return;
    void refreshInspector();
    window.requestAnimationFrame(syncBounds);
    return () => { inspectorRequestRef.current += 1; };
  }, [inspectorOpen, inspectorKind, refreshInspector, syncBounds]);

  useEffect(() => {
    window.requestAnimationFrame(syncBounds);
  }, [designModeOpen, commentBubbleOpen, zoomBanner, activeTab.loadError, activeTab.crashed, aiViewportByTab, agentControlByTab, agentCursorVisible, syncBounds]);

  const extraCommentPick = useRef<(() => void) | null>(null);
  useLayoutEffect(() => () => extraCommentPick.current?.(), [commentBubbleOpen, pageKey, browserVisible]);

  const pickAnchorForCommentOverlay = useCallback(async (kind: "element" | "region"): Promise<BrowserOverlayAnchor | null> => {
    if (!activeTab?.url || extraCommentPick.current) return null;
    const owner = ownerRef.current;
    const tabId = activeTab.id;
    const generation = pageGenerationRef.current;
    const request = { requestId: crypto.randomUUID(), expectedUrl: activeTab.url };
    const cancel = () => {
      extraCommentPick.current = null;
      void embeddedBrowserInspect(owner, tabId, "cancel-annotation", request)?.catch(() => {});
    };
    extraCommentPick.current = cancel;
    try {
      // Let the editor's occlusion yield before the isolated picker takes focus.
      await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      if (extraCommentPick.current !== cancel) return null;
      const result = await embeddedBrowserInspect(owner, tabId, "annotation", request);
      if (extraCommentPick.current !== cancel || generation !== pageGenerationRef.current || owner !== ownerRef.current
        || tabId !== activeIdRef.current || !browserVisibleRef.current) return null;
      if (!result?.ok) throw new Error(translateApp("页面目标选取失败。"));
      const value = result.value as PickedElement | null | undefined;
      if (!value) return null;
      if (!value.rect || !value.viewport || Boolean(value.selector) !== (kind === "element")) {
        throw new Error(translateApp("页面目标选取失败。"));
      }
      return { ...commentAnchor(value), id: crypto.randomUUID(), selector: value.selector };
    } finally {
      if (extraCommentPick.current === cancel) extraCommentPick.current = null;
    }
  }, [activeTab.id, activeTab.url]);

  const handleSubmitCommentBubble = useCallback((comment: BrowserSavedComment, mode: BrowserCommentDelivery) =>
    submitBrowserComment({
      owner: mode === "sync" || mode === "remove" ? conversationId : serverConversationId,
      tabId: activeTab.id, comment, mode, busyBehavior: feedbackBusyBehavior,
      includeElementScreenshot: preferences?.annotationScreenshotsMode === "always",
      pageActive: () => ownerRef.current === serverConversationId && activeIdRef.current === activeTab.id
        && tabsRef.current.some(tab => tab.id === activeTab.id && tab.url === comment.url),
    }), [activeTab.id, conversationId, feedbackBusyBehavior, preferences?.annotationScreenshotsMode, serverConversationId]);

  const handleSendDesignDiff = useCallback((snippet: string) => {
    const owner = serverConversationId;
    if (!owner || !snippet.trim()) return;
    const prompt = locale === "en-US"
      ? `Apply these design tweaks for ${activeTab.url}:\n\n${snippet}`
      : `请针对 ${activeTab.url} 应用以下页面样式微调：\n\n${snippet}`;
    void sendChatMessage({
      displayContent: prompt,
      backendContent: prompt,
      conversationId: owner,
      contextRefs: [{
        kind: "browser_annotation",
        path: `browser-design:${Date.now().toString(36)}`,
        name: locale === "en-US" ? "Design tweaks" : "样式调优",
        url: activeTab.url,
        targetId: activeTab.id,
        note: snippet,
      }],
      allowWhileStreaming: true,
      busyBehavior: feedbackBusyBehavior,
      awaitAdmission: true,
    });
  }, [activeTab.id, activeTab.url, feedbackBusyBehavior, locale, serverConversationId]);

  if (!isDesktop()) {
    return (
      <div className="mc-browser-panel"><div className="mc-browser-unavailable">
        <Globe2 size={24} strokeWidth={1.8} />
        <strong>{t("内置浏览器仅在桌面版可用")}</strong>
        <span>{t("请在 MiniCode 桌面应用中打开网页。")}</span>
      </div></div>
    );
  }

  const titlebar = isDetachedBrowserWindow() && (
    <DetachedBrowserTitlebar
      title={activeTab.title || activeTab.url || t("浏览器")}
      restore={browserHydrated && !activeTab.isSuspended && activeTab.url && desktop()?.windowControls?.restoreDetachedTarget
        ? () => restoreDetachedTab(activeTab) : undefined}
    />
  );

  if (!conversationId) {
    return (
      <div className="mc-browser-panel">
        {titlebar}
        <div className="mc-browser-surface" data-empty="true">
          <div className="mc-browser-empty" role="status" tabIndex={0}>
            <Globe2 size={24} strokeWidth={1.8} aria-hidden="true" />
            <strong>{t("请先选择会话，再使用浏览器")}</strong>
            <span>{t("从侧边栏选择一个会话，或创建新会话后打开浏览器。")}</span>
          </div>
          <div className="mc-browser-empty-services">
            <PreviewServerManager onOpenChange={schedulePopoverBounds} />
          </div>
        </div>
      </div>
    );
  }

  if (!browserHydrated) {
    return (
      <div className="mc-browser-panel">
        {titlebar}
        <div className="mc-browser-surface">
          <div className="mc-browser-empty" role="status">
            <LoaderCircle className="mc-browser-spin" size={24} />
            <strong>{t("正在恢复浏览器标签页…")}</strong>
          </div>
        </div>
      </div>
    );
  }

  const openBookmark: BrowserBookmarkMenuActions["onOpen"] = (bookmark, newTab) => {
    const url = normalizeBookmarkUrl(bookmark.url);
    if (!url) return;
    if (newTab) openTab(url, createTabId());
    else void navigate(activeTab.id, url);
  };

  const bookmarkActions: BrowserBookmarkMenuActions | undefined = hasLibrary ? {
    library: bookmarkLibrary, loading: bookmarkStatus === "loading",
    onBookmarkPage: () => bookmarkButton.current?.open(),
    onOpen: openBookmark,
    onContextMenu: (event, bookmark) => bookmarkCommands.current?.show(event, bookmark),
  } : undefined;
  return (
    <div ref={panelRef} tabIndex={-1} className="mc-browser-panel" onKeyDown={event => {
      if (!(event.ctrlKey || event.metaKey) || !activeTab.url) return;
        if (matchesShortcut(event.nativeEvent, useAppStore.getState().shortcutBindings.find)) { event.preventDefault(); event.stopPropagation(); window.dispatchEvent(new CustomEvent("browser:find", { detail: activeTab.id })); }
    }}>
      {titlebar}
      {tabDrag && tabDrag.id === activeTab.id && tabDrag.url === activeTab.url &&
        <BrowserTabDragPreview drag={tabDrag} subtitle={formatUnfocusedBrowserAddress(activeTab.url)}
          loading={activeTab.loading} faviconUrl={activeTab.faviconUrl}
          src={occludedSnapshot?.src} />}
      {!externalTabs && <div className="mc-browser-tabs" role="tablist" aria-label={t("浏览器标签页")} onKeyDown={navigateTabList}>
        <div className="mc-browser-tabs-scroll">
          {tabs.map(tab => {
            const canDetach = canDetachTab(tab);
            const muted = isTabAudioMuted(tab);
            return (
              <BrowserTabFace
                key={tab.id}
                tab={{ ...tab, active: tab.id === activeId, audioMuted: muted }}
                selected={tab.id === activeId}
                interactions={{
                  draggable: canDetach,
                  onDragEnd: (event) => {
                    if (!canDetach) return;
                    if (event.clientX === 0 && event.clientY === 0) return;
                    const margin = 24;
                    if (
                      event.clientX < -margin
                      || event.clientX > window.innerWidth + margin
                      || event.clientY < -margin
                      || event.clientY > window.innerHeight + margin
                    ) {
                      void detachTab(tab.id);
                    }
                  },
                  onContextMenu: (event) => {
                    event.preventDefault();
                    setTabMenu({ id: tab.id, x: event.clientX, y: event.clientY });
                  },
                }}
                onActivate={() => setActiveId(tab.id)}
                onClose={() => void closeTab(tab.id)}
                onToggleAudioMute={tab.isSuspended ? undefined : () => void toggleTabAudioMute(tab.id)}
              />
            );
          })}
        </div>
        <button type="button" className="mc-browser-new-tab" aria-label={t("新建标签页")} title={t("新建标签页")} onClick={() => openTab()}><Plus size={16} /></button>
      </div>}
      {tabMenu && (() => {
        const targetTab = tabs.find(item => item.id === tabMenu.id);
        if (!targetTab) return null;
        const detachedWindow = isDetachedBrowserWindow();
        const canDetach = canDetachTab(targetTab);
        const canRestore = Boolean(detachedWindow && !targetTab.isSuspended && targetTab.url && desktop()?.windowControls?.restoreDetachedTarget);
        const targetMuted = isTabAudioMuted(targetTab);
        return (
          <ContextMenu
            position={tabMenu}
            ariaLabel={t("标签页操作")}
            onClose={() => setTabMenu(null)}
            items={[
              ...(targetTab.url && !targetTab.isSuspended ? [{
                label: targetMuted
                  ? (locale === "en-US" ? "Unmute tab" : "取消静音标签页")
                  : (locale === "en-US" ? "Mute tab" : "静音标签页"),
                icon: targetMuted ? <Volume2 size={15} /> : <VolumeX size={15} />,
                onClick: () => { void toggleTabAudioMute(targetTab.id); },
              }] : []),
              ...(canRestore ? [{
                label: locale === "en-US" ? "Restore to main window" : "还原到主窗口",
                icon: <PanelRight size={15} />,
                onClick: () => {
                  void restoreDetachedTab(targetTab).catch(() => false).then(restored => {
                    if (!restored) pushToast(locale === "en-US" ? "Couldn’t return this tab to the main window" : "无法将此标签页移回主窗口", "error");
                  });
                },
              }] : []),
              ...(canDetach ? [{
                label: t("在新窗口中打开"),
                onClick: () => { void detachTab(targetTab.id); },
              }] : []),
              { label: formatMessage({ id: "codex.tabs.contextMenu.close", defaultMessage: locale === "en-US" ? "Close" : "关闭" }), onClick: () => { void closeTab(targetTab.id); } },
            ]}
          />
        );
      })()}

      <div ref={toolbarRef} className="mc-browser-toolbar">
        <div className="mc-browser-leading" data-browser-controls="leading">
          <div className="mc-browser-navigation" role="group" aria-label={formatMessage({ id: "browserToolbar.navigation" })}>
            <BrowserNavigationButton conversationId={conversationId} tabId={activeTab.id} url={activeTab.url}
              direction="back" label={formatMessage({ id: "thread.browser.back" })} disabled={!activeTab.canGoBack}
              onNavigate={() => void runNavigationAction(activeTab.id, "back")} />
            <BrowserNavigationButton conversationId={conversationId} tabId={activeTab.id} url={activeTab.url}
              direction="forward" label={formatMessage({ id: "thread.browser.next" })} disabled={!activeTab.canGoForward}
              onNavigate={() => void runNavigationAction(activeTab.id, "forward")} />
            <span className="mc-browser-navigation-divider" aria-hidden="true" />
            <Tip content={reloadLabel} side="bottom">
              <button
                type="button"
                aria-label={reloadLabel}
                aria-busy={activeTab.loading}
                disabled={!activeTab.url && !activeTab.loading}
                onClick={event => {
                  if (activeTab.loading) {
                    setAddressFocused(false);
                    if (document.activeElement === addressRef.current) addressRef.current?.blur();
                  }
                  void runNavigationAction(activeTab.id, activeTab.loading ? "stop" : "reload", !activeTab.loading && event.shiftKey);
                }}
              >
                {activeTab.loading ? <StopIcon aria-hidden="true" /> : <ReloadIcon aria-hidden="true" />}
              </button>
            </Tip>
          </div>
          {activeTab.url.trim() && <BrowserAnnotationButton
            pageUrl={activeTab.committedUrl || activeTab.url}
            active={annotationActive}
            disabled={!annotationsEnabled}
            binding={shortcutBindings.browserToggleAnnotationMode[0]}
            onToggle={onToggleAnnotation}
            onAdvanced={() => toggleAnnotation(true)}
          />}
        </div>
        <div className="mc-browser-address-container">
          <form
            className="mc-browser-address"
            data-editing={addressFocused || undefined}
            data-state={addressFocused || settingsOpen ? "active" : undefined}
            onClick={event => {
              if (!(event.target as HTMLElement).closest("button, input, [role=dialog], [role=listbox]")) focusAddress();
            }}
            onSubmit={(event) => {
              event.preventDefault();
              if (autocompleteIdx >= 0 && autocompleteItems[autocompleteIdx]) {
                selectAutocompleteItem(autocompleteItems[autocompleteIdx]);
                return;
              }
              setAddressFocused(false);
              setAddressEdited(false);
              setAutocompleteIdx(-1);
              if (document.activeElement === addressRef.current) addressRef.current?.blur();
              // 853387.rJ / JwzG.O reloads the committed page on Enter.
              // A pending navigation has no matching committed entry yet.
              const current = parseHttpUrl(activeTab.url);
              const submitted = parseHttpUrl(normalizeBrowserInput(activeTab.draftUrl));
              if (current && submitted?.href === current.href && !activeTab.pendingNavigationUrl
                && !activeTab.isSuspended && createdIdsRef.current.has(activeTab.id)) {
                setTabs(tabs => tabs.map(tab => tab.id === activeTab.id ? { ...tab, draftUrl: current.href } : tab));
                void runNavigationAction(activeTab.id, "reload");
              } else {
                void navigate(activeTab.id, activeTab.draftUrl);
              }
            }}
          >
            <div className="mc-browser-address-leading" data-browser-controls="leading">
              <div className="mc-browser-address-site" data-warning={certificateError || undefined} aria-hidden={addressFocused || undefined}
                ref={element => { if (element) element.inert = addressFocused; }}>
                {browserVisible && sitePermissionPrompt?.tabId === activeTab.id
                  ? <BrowserPermissionPrompt key={sitePermissionPrompt.id} prompt={sitePermissionPrompt}
                      anchorRef={toolbarRef} english={locale === "en-US"} onRespond={resolveSitePermissionPrompt} />
                  : parseHttpUrl(activeTab.url) && <Tip content={siteLabel} side="bottom">
                      <button ref={siteInfoButtonRef} type="button" aria-label={siteLabel} aria-expanded={settingsOpen}
                        aria-haspopup="dialog" className="mc-browser-site-trigger"
                        data-browser-sidebar-skip-address-commit="true"
                        onPointerDown={event => { event.preventDefault(); event.stopPropagation(); }}
                        onMouseDown={event => { event.preventDefault(); event.stopPropagation(); }}
                        onClick={event => { event.stopPropagation(); setSettingsPage(settingsOpen ? null : pageKey); }}>
                        {certificateError ? <><SiteCertificateAlert aria-hidden="true" />
                          <span>{formatMessage({ id: "thread.browser.notSecure" })}</span></> : <Sliders aria-hidden="true" />}
                      </button>
                    </Tip>}
              </div>
            </div>
            <div className="mc-browser-address-text">
              {showBrokenScheme && <span className="mc-browser-address-warning" aria-hidden="true">
                <span><s>{displayAddress.slice(0, 5)}</s>{displayAddress.slice(5)}</span>
              </span>}
              <input
                ref={addressRef}
                value={displayAddress}
                data-broken-scheme={showBrokenScheme || undefined}
                onChange={(event) => {
                  const value = event.target.value;
                  setAddressEdited(true);
                  setAutocompleteIdx(-1);
                  setTabs((current) => current.map((tab) => tab.id === activeTab.id ? { ...tab, draftUrl: value, pendingNavigationUrl: undefined } : tab));
                }}
                onFocus={(event) => {
                  setAddressFocused(true);
                  setAddressEdited(false);
                  setAutocompleteIdx(-1);
                  event.currentTarget.value = activeTab.draftUrl;
                  selectBrowserAddress(event.currentTarget);
                }}
                onBlur={() => { setAddressFocused(false); setAddressEdited(false); setAutocompleteIdx(-1); }}
                placeholder={formatMessage({ id: "thread.browser.addressPlaceholder", defaultMessage: locale === "en-US" ? "Search or enter a URL" : "搜索或输入网址" })}
                aria-label={formatMessage({ id: "thread.browser.addressPlaceholder", defaultMessage: locale === "en-US" ? "Search or enter a URL" : "搜索或输入网址" })}
                onKeyDown={(event) => {
                  const composing = event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || event.keyCode === 229;
                  if (composing) {
                    if (event.key === "Enter") event.preventDefault();
                    else if (event.key === "Escape") event.stopPropagation();
                    return;
                  }
                  if (event.key === "ArrowDown" && autocompleteItems.length > 0) {
                    event.preventDefault();
                    setAutocompleteIdx((idx) => (idx + 1) % autocompleteItems.length);
                    return;
                  }
                  if (event.key === "ArrowUp" && autocompleteItems.length > 0) {
                    event.preventDefault();
                    setAutocompleteIdx((idx) => (idx <= 0 ? autocompleteItems.length - 1 : idx - 1));
                    return;
                  }
                  if (event.key === "Escape") {
                    event.preventDefault();
                    event.stopPropagation();
                    setAddressEdited(false);
                    setAutocompleteIdx(-1);
                    cancelAddressEditing(activeTab.id);
                  }
                }}
                spellCheck={false}
              />
            </div>
            <div className="mc-browser-address-trailing" data-browser-controls="trailing">
              {displayAddress.trim() && <Tip content={externalLabel}>
                <button type="button" className="mc-browser-external-open" aria-label={externalLabel}
                  data-browser-sidebar-open-external="true"
                  data-local-html={isLocalHtmlAddress(activeTab.draftUrl) || undefined}
                  onPointerDown={event => { event.preventDefault(); event.stopPropagation(); }}
                  onMouseDown={event => { event.preventDefault(); event.stopPropagation(); }}
                  onClick={event => { event.stopPropagation(); void openAddressExternally(); }}>
                  <OpenExternalArrow aria-hidden="true" />
                </button>
              </Tip>}
              {bookmarkUrl && <BrowserBookmarkButton key={pageKey} ref={bookmarkButton}
                url={bookmarkUrl} title={activeTab.title} visible={browserVisible} library={bookmarkLibrary} />}
            </div>
            {autocompleteItems.length > 0 && (
              <div className="mc-browser-autocomplete" role="listbox" aria-label={formatMessage({ id: "thread.browser.addressSuggestions", defaultMessage: locale === "en-US" ? "Address suggestions" : "地址建议" })}>
                {autocompleteItems.map((item, idx) => (
                  <button
                    key={`${item.kind}:${item.url}:${item.tabId ?? ""}`}
                    type="button"
                    role="option"
                    aria-selected={idx === autocompleteIdx}
                    className="mc-browser-autocomplete-item"
                    onMouseDown={(event) => {
                      event.preventDefault();
                      selectAutocompleteItem(item);
                    }}
                  >
                    <span className="mc-browser-autocomplete-kind">
                      {item.kind === "bookmark" ? t("书签") : item.kind === "tab" ? t("标签页") : t("历史")}
                    </span>
                    <span className="mc-browser-autocomplete-title">{item.title}</span>
                    <span className="mc-browser-autocomplete-url">{item.url}</span>
                  </button>
                ))}
              </div>
            )}
          </form>
        </div>
        <div className="mc-browser-trailing" data-browser-controls="trailing">
          <BrowserDownloadsControl onPopoverChange={schedulePopoverBounds} fallbackFocus={moreMenuButtonRef} />
          <BrowserCuaPipControl conversationId={conversationId} onPopoverChange={schedulePopoverBounds}
            controlling={!!agentControlByTab[activeTab.id] || agentCursorVisible} />
          <Tip content={moreMenu ? null : formatMessage({ id: "thread.browser.options", defaultMessage: "Browser options" })}>
            <button {...moreTrigger} ref={moreMenuButtonRef} type="button" className="mc-browser-options-button"
              aria-label={formatMessage({ id: "thread.browser.options", defaultMessage: "Browser options" })} data-browser-sidebar-skip-address-commit="true"
              onClick={event => { event.stopPropagation(); moreTrigger.onClick?.(event); }}>
              <MoreHorizontal size={16} aria-hidden="true" />
            </button>
          </Tip>
        </div>
        <PreviewServerManager commandAnchor={moreMenuButtonRef} onOpenChange={schedulePopoverBounds} />
      </div>

      {showLibraryBar && bookmarkActions && <BrowserBookmarkBar key={`bar:${pageKey}`} {...bookmarkActions}
        url={activeTab.url} managerEnabled={browserEnabled === true} />}
      {showLegacyBar && (
        <div className="mc-browser-bookmarks-bar" role="toolbar" aria-label={t("书签栏")}>
          <div className="mc-browser-bookmarks-list">
            {bookmarks.map((bm) => (
              <div key={bm.id} className="mc-browser-bookmark-chip">
                <button
                  type="button"
                  className="mc-browser-bookmark-link"
                  title={bm.url}
                  onClick={() => void navigate(activeTab.id, bm.url)}
                >
                  <Star size={12} aria-hidden="true" />
                  <span>{bm.title}</span>
                </button>
                <button
                  type="button"
                  className="mc-browser-bookmark-remove"
                  aria-label={t("移除书签 {title}", { title: bm.title })}
                  onClick={() => handleRemoveBookmark(bm.id)}
                >
                  <X size={11} />
                </button>
              </div>
            ))}
          </div>
          <button
            type="button"
            className="mc-browser-bookmarks-mode"
            title={t("切换书签栏显示模式")}
            aria-label={t("切换书签栏显示模式")}
            onClick={cycleBookmarksBarMode}
          >
            {bookmarksBarMode === "always" ? t("始终显示") : t("仅新标签页")}
          </button>
        </div>
      )}

      {hasLibrary && browserVisible && bookmarkLibrary && (
        <BrowserBookmarkCommands key={pageKey} ref={bookmarkCommands} library={bookmarkLibrary}
          fallbackFocus={moreMenuButtonRef} closeMenus={closeMoreMenu} onOpen={openBookmark} />
      )}
      {moreMenu && moreMenuPosition && (
        <BrowserPageActions
          floatingComposer={browserVisible && browserHydrated ? floatingComposer : undefined}
          zoom={zoom}
          position={moreMenuPosition}
          anchor={moreMenu.anchor}
          menuId={moreMenu.id}
          trigger={moreMenu.keyboard ? "keyboard" : "pointer"}
          onClose={closeMoreMenu}
          conversationId={conversationId}
          tabId={activeTab.id}
          url={activeTab.url}
          viewportEnabled={Boolean(viewport)}
          onViewportChange={enabled => setViewport(enabled ? { ...DEFAULT_DEVICE_VIEWPORT } : null)}
          inspectorOpen={inspectorOpen}
          onInspectorToggle={() => {
            setSettingsPage(null);
            setInspectorPage(inspectorOpen ? null : pageKey);
          }}
          bookmarksBarMode={bookmarksBarMode}
          bookmarkActions={bookmarkActions}
        />
      )}
      <BrowserFindBar
        key={`find:${pageKey}`}
        conversationId={conversationId}
        tabId={activeTab.id}
        onRestorePageFocus={() => restorePageFocus(conversationId, activeTab.id)}
      />

      {settingsOpen && activeTab.url && <BrowserSiteInfo key={`site:${pageKey}`} conversationId={conversationId} tabId={activeTab.id} url={activeTab.url} anchor={siteInfoButtonRef.current ?? undefined} onClose={() => setSettingsPage(null)} />}

      {inspectorOpen && activeTab.url && (
        <section className="mc-browser-inspector" aria-label={t("页面诊断")}>
          <div className="mc-browser-inspector-heading">
            <div role="tablist" aria-label={t("诊断类别")} onKeyDown={navigateTabList}>
              <button
                type="button"
                role="tab"
                aria-selected={inspectorKind === "console"}
                tabIndex={inspectorKind === "console" ? 0 : -1}
                onClick={() => { setInspectorKind("console"); setDiagnosticFilter("all"); }}
              >
                <Bug size={14} />{t("控制台")}</button>
              <button
                type="button"
                role="tab"
                aria-selected={inspectorKind === "network"}
                tabIndex={inspectorKind === "network" ? 0 : -1}
                onClick={() => { setInspectorKind("network"); setDiagnosticFilter("all"); }}
              >
                <Network size={14} />{t("网络")}</button>
            </div>
            <button type="button" onClick={() => void refreshInspector()} disabled={inspectorLoading}>
              <RefreshCw className={inspectorLoading ? "mc-browser-spin" : undefined} size={14} />{t("刷新")}</button>
          </div>
          <div className="mc-browser-diagnostic-filters">
            <input aria-label={t("搜索页面诊断")} placeholder={t("搜索消息或 URL")} value={diagnosticQuery} onChange={(event) => setDiagnosticQuery(event.target.value)} />
            <SelectMenu ariaLabel={t("筛选页面诊断")} align="end" value={diagnosticFilter} onValueChange={setDiagnosticFilter}>
              <option value="all">{t("全部")}</option><option value="errors">{t("browser.console.errors")}</option>
              {inspectorKind === "console" ? <option value="warnings">{t("browser.console.warnings")}</option> : <option value="fetch">Fetch / XHR</option>}
            </SelectMenu><small>{visibleDiagnostics.length} / {diagnostics.length}</small>
          </div>
          <div className="mc-browser-inspector-list">
            {inspectorError ? (
              <span role="alert" className="mc-browser-inspector-empty">{inspectorError}</span>
            ) : inspectorLoading ? (
              <span className="mc-browser-inspector-empty">{t("正在读取页面诊断…")}</span>
            ) : visibleDiagnostics.length === 0 ? (
              <span className="mc-browser-inspector-empty">{t("尚未记录{kind}事件", { kind: inspectorKind === "console" ? t("控制台") : t("网络") })}</span>
            ) : visibleDiagnostics.slice().reverse().map((item, index) => (
              <div className="mc-browser-inspector-row" key={`${item.timestamp ?? "event"}-${index}`}>
                <time>{diagnosticTimestamp(item.timestamp)}</time>
                {inspectorKind === "console" ? (
                  <span title={item.message}>{item.message || t("控制台消息")}</span>
                ) : (
                  <>
                    <b>{item.statusCode || "ERR"}</b>
                    <span>{item.method || "GET"}</span>
                    <span title={item.url}>{item.url || item.error || t("网络请求")}</span>
                    {item.durationMs != null && <small>{Math.round(item.durationMs)} ms</small>}
                  </>
                )}
                <details className="mc-browser-diagnostic-detail"><summary>{t("browser.diagnostic.detail")}</summary>
                  <pre>{JSON.stringify(item, null, 2)}</pre>
                  {diagnosticSource(item) && <button type="button" onClick={() => { const source = diagnosticSource(item)!; useAppStore.getState().openEditorFile(source.path, undefined, { line: source.line, exact: true }); }}>{t("打开源码")}</button>}
                  <button type="button" onClick={() => {
                    addSelectedMention({ kind: "browser_annotation", path: "browser-diagnostic:" + crypto.randomUUID(), name: t("页面诊断"),
                      url: activeTab.url, targetId: activeTab.id, note: JSON.stringify(item, null, 2) });
                    window.dispatchEvent(new Event("composer:focus"));
                  }}>{t("加入对话")}</button>
                </details>
              </div>
            ))}
          </div>
        </section>
      )}

      {viewport && activeTab.url && <BrowserDeviceToolbar key={`device:${pageKey}`} zoom={zoom} viewportScale={viewportScale} tabId={activeTab.id} viewport={viewport} onChange={setViewport} dimensionsRevision={deviceDimensionsRevision} />}
      {annotationOpen && activeTab.url && annotationsEnabled && (
        <div className="mc-browser-annotation" role="region" aria-label={t("页面批注")}>
          <div className="mc-browser-annotation-heading">
            <MessageSquarePlus size={15} />
            <span>{t("页面批注")}</span>
            <small>{activeTab.title || activeTab.url}</small>
          </div>
          <div className="mc-browser-picker-actions">
            <button
              type="button"
              className="mc-browser-picker-button"
              disabled={pickerMode != null}
              onClick={() => void pickPageTarget("region")}
            >
              {pickerMode === "region" ? <LoaderCircle className="mc-browser-spin" size={14} /> : <Scan size={14} />}
              {pickerMode === "region" ? t("在页面中拖拽区域…") : t("框选区域")}
            </button>
            {desktop()?.embeddedBrowser?.commentOverlay && (
              <button type="button" className="mc-browser-picker-button" aria-pressed={commentBubbleOpen}
                onClick={() => {
                  setDesignModePage(null);
                  setCommentBubblePage(commentBubbleOpen ? null : pageKey);
                }}>
                {formatMessage({ id: "browserSidebarCommentOverlay.comment" })}
              </button>
            )}
            {desktop()?.embeddedBrowser?.designOverlay && (
              <button type="button" className="mc-browser-picker-button" aria-pressed={designModeOpen}
                onClick={() => {
                  setCommentBubblePage(null);
                  setDesignModePage(designModeOpen ? null : pageKey);
                  if (!designModeOpen && !pickedElements[0]?.selector && !annotationSelector.trim()) {
                    void pickPageTarget("element", { openAnnotation: false });
                  }
                }}>
                {formatMessage({ id: "browserSidebarCommentOverlay.tweak" })}
              </button>
            )}
          </div>
          {pickedElements.map((element, index) => <div key={index} className="mc-browser-selected-target" title={element.selector || t("页面区域")}>
            <Crosshair size={14} /><strong>{element.text || element.selector || t("选中的区域")}</strong>
            <small>{t("已选择 {width} × {height} px", { width: Math.round(element.rect.width), height: Math.round(element.rect.height) })}</small>
            {element.source && <button type="button" onClick={() => useAppStore.getState().openEditorFile(element.source!.path, undefined, { line: element.source!.line, column: element.source!.column, exact: true })}>{t("源代码")}</button>}
            <button type="button" aria-label={t("移除元素 {index}", { index: index + 1 })} onClick={() => updateAnnotationDraft({ elements: pickedElements.filter((_, itemIndex) => itemIndex !== index), pickedElement: null, selector: "" })}><X size={13} /></button>
          </div>)}
          <textarea
            ref={annotationNoteRef}
            value={annotationNote}
            onChange={(event) => updateAnnotationDraft({ note: event.target.value })}
            placeholder={t("描述需要修复或验证的内容")}
            aria-label={t("批注内容")}
            rows={3}
            autoFocus={pickerMode == null}
          />
          <details className="mc-browser-element-details">
            <summary>{t("高级元素信息")}</summary>
            <input value={annotationSelector} onChange={(event) => updateAnnotationDraft({ selector: event.target.value, pickedElement: null, elements: [] })} placeholder={t("元素选择器（可选，例如 #save）")} aria-label={t("元素选择器")} spellCheck={false} />
          </details>
          <div className="mc-browser-annotation-actions">
            {savedAnnotationPreview && (
              <button type="button" onClick={() => openAttachmentPreview(savedAnnotationPreview)}>{locale === "en-US" ? "Preview screenshot" : "预览截图"}</button>
            )}
            <button type="button" onClick={onToggleAnnotation}>{t("收起")}</button>
            <button type="button" disabled={!serverConversationId || !isConnected || !annotationNote.trim() || feedbackSubmittingPage === pageKey} onClick={() => void saveAnnotation()}>{t("加入对话")}</button>
            {isStreaming && <SelectMenu ariaLabel={t("页面反馈发送方式")} value={feedbackBusyBehavior} onValueChange={(value) => setFeedbackBusyBehavior(value as "queue" | "steer")}><option value="queue">{t("排队发送")}</option><option value="steer">{t("立即引导")}</option></SelectMenu>}
            <button type="button" className="mc-browser-feedback-send" aria-label={feedbackSubmittingPage === pageKey ? t("正在提交页面反馈") : t("发送页面反馈")} title={isStreaming ? feedbackBusyBehavior === "queue" ? t("排队发送反馈") : t("引导当前任务") : t("发送页面反馈")}
              disabled={!serverConversationId || !isConnected || !annotationNote.trim() || feedbackSubmittingPage === pageKey} onClick={() => void sendAnnotation()}>
              {feedbackSubmittingPage === pageKey ? <LoaderCircle className="mc-browser-spin" size={15} /> : <ArrowUp size={15} />}
            </button>
          </div>
          {feedbackStatus[pageKey] && <div className="mc-browser-feedback-status" role="status">{feedbackStatus[pageKey]}</div>}
        </div>
      )}

      {showMarkers && commentBubbleOpen && activeTab.url && annotationsEnabled && (
        <BrowserCommentOverlay
          key={pageKey}
          stage={nativeStageRef}
          navigationGeneration={activeTab.navigationGeneration}
          markerRequest={markerRequest}
          inline={batchActive}
          initialSelection={batchActive ? inlineTarget ? {
            anchors: [commentAnchor(inlineTarget)], viewport: inlineTarget.viewport, text: "",
          } : undefined : pickedElements.length ? {
            anchors: pickedElements.map(commentAnchor), viewport: pickedElements[0].viewport, text: annotationNote,
          } : undefined}
          conversationId={conversationId}
          tabId={activeTab.id}
          url={activeTab.url}
          canSubmitToChat={Boolean(serverConversationId && isConnected)}
          onPickElement={() => pickAnchorForCommentOverlay("element")}
          onPickRegion={() => pickAnchorForCommentOverlay("region")}
          onSubmitComment={handleSubmitCommentBubble}
          onClose={() => setCommentBubblePage(current => current === pageKey ? null : current)}
        />
      )}

      {annotationOpen && designModeOpen && activeTab.url && annotationsEnabled && (
        <BrowserDesignPanel
          conversationId={conversationId}
          tabId={activeTab.id}
          selector={pickedElements[0]?.selector || annotationSelector}
          onPickElement={() => void pickPageTarget("element", { openAnnotation: false })}
          onAttachCssDiff={(snippet) => {
            updateAnnotationDraft({
              open: true,
              note: annotationNote ? `${annotationNote.trimEnd()}\n\n${snippet}` : snippet,
            });
          }}
          onSendCssDiff={serverConversationId && isConnected ? handleSendDesignDiff : undefined}
          onClose={() => setDesignModePage(null)}
        />
      )}

      {(activeTab.error || activeTab.loadError || activeTab.unresponsive || activeTab.crashed) && (
        <BrowserErrorSurface
          conversationId={conversationId}
          tabId={activeTab.id}
          url={activeTab.url || activeTab.draftUrl}
          fallbackError={activeTab.error}
          loadError={activeTab.loadError}
          unresponsive={activeTab.unresponsive}
          crashed={activeTab.crashed}
          onRetryFallback={() => void navigate(activeTab.id, activeTab.loadError?.validatedURL || activeTab.crashed?.url || activeTab.draftUrl)}
          onDismiss={() => setTabs((current) => current.map((tab) => (
            tab.id === activeTab.id ? { ...tab, error: undefined, loadError: null, unresponsive: false, crashed: null } : tab
          )))}
        />
      )}

      {activeTab.url && (
        <BrowserAgentControlBar
          conversationId={conversationId}
          aiViewport={aiViewportByTab[activeTab.id] ?? null}
          agentControlled={Boolean(agentControlByTab[activeTab.id])}
          cursorVisible={agentCursorVisible}
          onAgentReleased={() => {
            setAiViewportByTab((cur) => ({ ...cur, [activeTab.id]: null }));
            setAgentControlByTab((cur) => ({ ...cur, [activeTab.id]: false }));
            setAgentCursorVisible(false);
            setAgentCursorResetSeq((seq) => seq + 1);
          }}
        />
      )}

      <div ref={surfaceRef} className="mc-browser-surface" data-empty={!activeTab.url ? "true" : "false"} data-device={Boolean(viewport && activeTab.url)}>
        {/* Codex 49173 webview 853387/eD: eT sits inside the viewport, below every header row. */}
        {activeTab.url && <BrowserZoomBanner zoom={zoom} />}
        {activeTab.url && (
          <BrowserAgentCursorLayer
            conversationId={conversationId}
            tabId={activeTab.id}
            resetSignal={agentCursorResetSeq}
            onCursorVisibleChange={setAgentCursorVisible}
          />
        )}
        <div ref={nativeStageRef} className="mc-browser-native-stage" style={{ position: "absolute", top: 0, bottom: 0, right: 0, pointerEvents: "none" }}>
        {viewport && activeTab.url && activeDeviceLayout && (viewport.presetId || "responsive") === "responsive" && <BrowserDeviceResizeHandles key={pageKey}
          viewport={viewport} layout={activeDeviceLayout} onChange={setViewport} onResizeActiveChange={setDeviceResizeActive} />}
        {occludedSnapshot && <img
          className="mc-browser-occluded-snapshot" src={occludedSnapshot.src} alt="" aria-hidden="true" style={activeDeviceLayout && viewport
            ? { left: activeDeviceLayout.visualBounds.x - activeDeviceLayout.stageBounds.x, top: activeDeviceLayout.visualBounds.y - activeDeviceLayout.stageBounds.y, width: activeDeviceLayout.visualBounds.width, height: activeDeviceLayout.visualBounds.height }
            : { left: 0, top: 0, width: "100%", height: occludedSnapshot.height }}
          onLoad={() => {
            if (occlusion.current === occludedSnapshot.token) syncBounds();
          }} />}
        </div>
        {!activeTab.url && (
          <div className="mc-browser-empty" data-new-tab-scroll-root>
            <div className="mc-browser-new-tools" aria-label={t("工具")}>
              <h3>{t("工具")}</h3>
              <div className="mc-browser-tool-grid">
              {([
                ["变更", FileDiff, "sidePanel", () => useAppStore.getState().setRightStackTab("diff")],
                ["终端", TerminalSquare, "terminal", () => useAppStore.getState().setRightStackTab("terminal")],
                ["侧边聊天", MessageSquarePlus, "openSideChat", () => {
                  const store = useAppStore.getState();
                  if (!serverConversationId) return;
                  openNewSideChat({
                    conversationId: serverConversationId,
                    workspaceRoot: store.workingDirectory || "",
                    permissionMode: store.permissionMode,
                  });
                }],
                ["文件", FolderOpen, "fileTree", () => useAppStore.getState().setRightStackTab("files")],
              ] as const).map(([label, Icon, shortcut, action]) => <div className="mc-browser-tool-card" key={label}>
                <button type="button" aria-label={t(label)} disabled={label === "变更" ? !hasChangesContext : (label === "终端" || label === "侧边聊天") && !serverConversationId} onClick={() => { action(); void closeTab(activeTab.id); }}>
                  <Icon size={16} strokeWidth={1.5} aria-hidden="true" /><span>{t(label)}</span>
                  {shortcutBindings[shortcut].length > 0 && <kbd>{formatShortcut(shortcutBindings[shortcut][0])}</kbd>}
                </button>
              </div>)}
              </div>
            </div>
            {suggestedSites.length > 0 && (
              <section className="mc-browser-suggested" aria-label={t("推荐")}>
                <h3>{t("推荐")}</h3>
                <div className="mc-browser-suggested-grid">
                  {suggestedSites.map((site) => (
                    <div className="mc-browser-suggested-card" key={site.origin}>
                      <button type="button" className="mc-browser-suggested-open" aria-label={site.label} onClick={() => void navigate(activeTab.id, site.url)}>
                        <span className="mc-browser-suggested-icon" aria-hidden="true">
                          <BrandIcon value={site.label} websiteUrl={site.url} fallback="web" size={24} />
                        </span>
                        <span className="mc-browser-suggested-label">{site.label}</span>
                      </button>
                      <button type="button" className="mc-browser-suggested-dismiss" aria-label={locale === "en-US" ? `Dismiss ${site.label}` : `忽略 ${site.label}`} onClick={() => dismissSuggestedSite(site.origin)}>
                        <X size={12} />
                      </button>
                    </div>
                  ))}
                </div>
              </section>
            )}
            {serverConversationId && browserVisible && !pendingConversationSwitchId && <NewTabRecents key={`${serverConversationId}:${activeTab.id}`}
              conversationId={serverConversationId} replaceTabId={activeTab.id} onOpen={openRecentArtifact} />}
          </div>
        )}
      </div>
    </div>
  );
});
