import { pushToast } from "../overlays/ToastContainer";
import type { BrowserCommentControl, BrowserCommentView } from "../panels/browser-comment-view";
import { MACOS_SYSTEM_NOTIFICATION_SOUNDS } from "./notification-sounds";
import { setWorkspaceSearchEmptyReason, workspaceHasConversation, workspaceRequestOwner, workspaceRequestPath, workspaceViewRoot, type WorkspaceRequestOwner } from "../protocol/workspace-owner";
import type { DictationPreferences } from "../lib/workbench-preferences";
import type { UploadResponse } from "../protocol/api";
import type { DesktopAccessInputs } from "../protocol/desktop-access-inputs";
import type { DesktopThreadReadState } from "../protocol/desktop-thread-read-state";
import { workspaceFilePathComparisonKey, workspaceRootsEqual, workspacePathComparisonKey } from "../lib/workspace-path";

export interface FsEntry {
  name: string;
  path: string;
  isDirectory: boolean;
  hasChildren?: boolean;
  sizeBytes?: number;
  modifiedAt?: string;
}

export interface FsSearchResult {
  path: string;
  name: string;
  score?: number;
  kind?: "file" | "folder";
}

export interface FsListTreeResult {
  workspaceRoot: string;
  requestedPath: string;
  entries: FsEntry[];
}

export interface FsFileResponse {
  path?: string;
  content: string;
  contentHash?: string;
  content_hash?: string;
  sizeBytes?: number;
  size_bytes?: number;
  modifiedAt?: string;
  modified_at?: string;
  readOnly?: boolean;
  read_only?: boolean;
  encoding?: "utf-8" | "utf-8-bom" | "utf-16le" | "utf-16be" | "gb18030" | string;
  byte_hash?: string;
  guessed_encoding?: string;
}

export type FsDeletePathResult =
  | { needsConfirmation: true; path: string; entryCount: number }
  | { deleted: true; path: string; is_dir?: boolean; isDirectory?: boolean };

export interface PtySession {
  sessionId: string;
  conversationId: string;
  pid?: number;
  shell: string;
  cwd: string;
  output?: string;
  outputChars?: number;
  totalOutputChars?: number;
  outputStartCursor?: number;
  outputEndCursor?: number;
  truncated?: boolean;
  isAlive?: boolean;
  closing?: boolean;
  exitCode?: number | null;
  exitSignal?: number | string | null;
  exitedAt?: number;
  terminalMode: "pty";
}

export interface DesktopEnvInfo {
  git: boolean;
  python: boolean;
  node: boolean;
  docker: boolean;
  ollama: boolean;
  home: string;
}

export interface DesktopSandboxSetupResult {
  ok: boolean;
  cancelled?: boolean;
  error?: string;
}

export interface DesktopPet {
  id: string;
  displayName: string;
  description: string;
  assetRef?: string;
  spriteVersionNumber: number;
  updatedAt: number;
  upgradeDirectoryPath?: string;
}

export type DesktopPetVisibility = "always-visible" | "on-demand";

export interface DesktopPetCustomUpgradeResult {
  upgraded: boolean;
  alreadyLatest?: boolean;
  requiresSpritesheetRegeneration?: boolean;
  id: string;
  upgradeDirectoryPath?: string;
  manifestPath?: string;
  currentVersion?: number;
  targetVersion?: number;
  expectedDimensions?: { width: number; height: number };
  actualDimensions?: { width: number; height: number };
  pet?: DesktopPet | null;
  state?: DesktopPetState;
}

export interface DesktopDiagnosticProgressEvent {
  reportId: string;
  phase: string;
  progress: number;
  message: string;
}

export interface DesktopDiagnosticArchiveResult {
  reportId?: string;
  path?: string;
  archivePath?: string;
  format?: string;
  bytes?: number;
  sizeBytes?: number;
  uncompressedBytes?: number;
  entryCount?: number;
  redacted?: boolean;
  createdAt?: string;
  tracePath?: string;
  disabled?: boolean;
  disabledReason?: string;
  [key: string]: unknown;
}

export interface DesktopShortcutConflictItem {
  binding: string;
  actions: string[];
  pairs?: Array<[string, string]>;
}

export interface DesktopShortcutConflictCheckResult {
  conflicts: DesktopShortcutConflictItem[];
  coexistenceGroups: string[][];
}

export interface DesktopPetTask {
  id: string;
  title: string;
  status: "running" | "waiting" | "failed" | "review";
  detail?: string;
  turnKey?: string;
  updatedAt?: number;
  sortAt?: number;
  actions?: Array<{ id: string; label: string; openInMainWindow?: boolean }>;
  followUpAllowed?: boolean;
}

export interface DesktopPetActivity {
  running: boolean;
  waiting: boolean;
  failed: boolean;
  review: boolean;
  tasks: DesktopPetTask[];
}

export interface DesktopPetState {
  pets: DesktopPet[];
  selectedPetId: string | null;
  size: number;
  petVisible: boolean;
  petVisibility?: DesktopPetVisibility;
  openAvatarOverlayShortcut?: string | null;
  openAvatarOverlayShortcutActive?: boolean;
  openAvatarOverlayShortcutError?: string;
  miniOpen: boolean;
  petDirectory: string;
  reducedMotion: boolean;
  mutedConversationIds: string[];
  activity: DesktopPetActivity;
  issues: string[];
}

export type DesktopMenuKey = "file" | "edit" | "view" | "help";

export interface DesktopContextMenuItem {
  id?: string;
  type?: "normal" | "separator" | "checkbox" | "radio" | "submenu";
  label: string;
  enabled?: boolean;
  checked?: boolean;
  accelerator?: string;
  /** Alpha channel of a square macOS template image at display resolution. */
  iconMask?: Uint8Array;
  submenu?: DesktopContextMenuItem[];
}

export interface BrowserTargetInfo {
  id: string;
  type: string;
  title: string;
  url: string;
  attached?: boolean;
  faviconUrl?: string;
  devtoolsFrontendUrl?: string;
  webSocketDebuggerUrl?: string;
}

export interface SystemFontFace {
  family: string;
  fullName: string;
  postscriptName: string;
  styleName: string;
  weight: number;
  style: "normal" | "italic" | "oblique";
  isMonospaced: boolean;
}
export interface SystemFontFamily { family: string; faces: SystemFontFace[]; }
export type BrowserSiteCategory =
  | "camera"
  | "microphone"
  | "geolocation"
  | "notifications"
  | "clipboard-read"
  | "localNetwork"
  | "loopbackNetwork"
  | "automaticDownloads"
  | "usb"
  | "javascript"
  | "images"
  | "popups"
  | "sound"
  | "cookies"
  | "ads"
  | "backgroundSync"
  | "embeddedContent"
  | "federatedIdentityApi"
  | "handlers"
  | "pdfDocuments"
  | "insecureContent"
  | "mediaKeySystem";
export type BrowserPermissionDecision = "allow-once" | "allow" | "block" | "dismiss";
export type BrowserSiteDecision = "ask" | "allow" | "block" | "open-in-browser" | "download";
export type BrowserSiteCategoryGroup = "permissions" | "additionalPermissions" | "content" | "additionalContent";
export interface BrowserSitePolicy {
  categories: Array<{
    id: BrowserSiteCategory;
    group?: BrowserSiteCategoryGroup;
    allowedSettings: BrowserSiteDecision[];
    defaultSettings: BrowserSiteDecision[];
    supportsDefaultChoice?: boolean;
    supportsSiteExceptions?: boolean;
    prefKey?: string;
  }>;
  defaults: Partial<Record<BrowserSiteCategory, BrowserSiteDecision>>;
  alwaysOpenPdfExternally?: boolean;
  guestMode?: boolean;
  sites: Array<{ origin: string; settings: Partial<Record<BrowserSiteCategory, BrowserSiteDecision>> }>;
  devices: Array<{ id: string; origin: string; name: string }>;
}

export interface BrowserDiscoveryResult {
  status: "connected" | "error";
  endpoint: string;
  browser: string;
  protocolVersion: string;
  userAgent: string;
  webSocketDebuggerUrl: string;
  targets: BrowserTargetInfo[];
  error?: string;
}

export interface BrowserScreenshotResult {
  endpoint: string;
  targetId: string;
  title: string;
  url: string;
  mimeType: string;
  data: string;
  width?: number;
  height?: number;
  capturedAt: number;
}

export interface BrowserActionResult {
  action: "navigate" | "click" | "type";
  endpoint: string;
  targetId: string;
  title: string;
  url: string;
  screenshot: BrowserScreenshotResult;
}

export type BrowserLoadErrorCategory =
  | "dns"
  | "offline"
  | "refused"
  | "timeout"
  | "certificate"
  | "ssl"
  | "blocked"
  | "generic";

export interface BrowserLoadError {
  category: BrowserLoadErrorCategory;
  errorCode: number;
  errorDescription: string;
  validatedURL: string;
  title: string;
  message: string;
  suggestions: string[];
  navigationGeneration?: number;
  timestamp?: number;
}

export interface BrowserCrashInfo {
  reason: string;
  exitCode?: number;
  url?: string;
  timestamp?: number;
}

export interface BrowserOverlayAnchor {
  id: string;
  selector: string;
  text?: string;
  tagName?: string;
  pageScroll?: { x: number; y: number };
  viewportPoint?: { x: number; y: number };
  viewportSize?: { width: number; height: number };
  rect?: { x: number; y: number; width: number; height: number };
  source?: { path: string; line: number; column?: number };
}

export interface BrowserDesignEdits {
  declarations: { property: string; previousValue: string; value: string }[];
  text?: { previousValue: string; value: string };
}

export interface BrowserAdjustmentState {
  elementTagName: string;
  text?: string;
  declarations: { property: string; previousValue: string }[];
  revision: number;
  edits?: BrowserDesignEdits;
}

export interface BrowserCommentOverlaySession {
  adjustable?: boolean;
  adjustments?: BrowserAdjustmentState;
  sessionId: string;
  editCommentId?: string;
  focusAnchorId?: string;
  url: string;
  text: string;
  primaryAnchor: BrowserOverlayAnchor;
  additionalAnchors: BrowserOverlayAnchor[];
  previewDataUrl?: string | null;
  previewWidth?: number;
  previewHeight?: number;
  createdAt: number;
  updatedAt: number;
}

export interface BrowserSavedComment {
  designChange?: BrowserDesignEdits & { comment: string; selector: string; elementTagName: string };
  id: string;
  annotationFlow?: "batch";
  url: string;
  text: string;
  primaryAnchor: BrowserOverlayAnchor;
  additionalAnchors: BrowserOverlayAnchor[];
  anchors: BrowserOverlayAnchor[];
  previewDataUrl?: string | null;
  previewWidth?: number;
  previewHeight?: number;
  createdAt: number;
  updatedAt: number;
  submitDirectly?: boolean;
}

export interface BrowserDesignChangeset {
  selector: string;
  styles: Record<string, string>;
  tagName?: string;
  className?: string;
  updatedAt?: number;
}

export interface BrowserDesignOverlayState {
  enabled: boolean;
  activeSelector: string | null;
  changesets: BrowserDesignChangeset[];
  css?: string;
}

export interface BrowserAttachImagePayload {
  url: string;
  alt?: string;
  mimeType: string;
  fileName?: string;
  dataUrl: string;
  byteLength?: number;
  conversationId?: string;
  id?: string;
}

export interface BrowserUseCursorState {
  id?: string;
  conversationId?: string;
  visible: boolean;
  x: number;
  y: number;
  moveSequence: number;
  animateMovement?: boolean;
  action?: string | null;
  label?: string;
}

export interface ManagedBrowserExtension {
  id: string;
  name: string;
  version: string;
  description?: string;
  path: string;
  enabled: boolean;
  permissions: string[];
  loadedAt?: number;
  loaded?: boolean;
  managed?: boolean;
}

export interface BrowserExtensionsSnapshot {
  supported: boolean;
  toolbarVisible: boolean;
  extensions: ManagedBrowserExtension[];
  warning?: string;
}

export interface BrowserNavigationSnapshotEntry {
  url: string;
  title: string;
  pageState?: string;
}

export interface BrowserPageRestoredSnapshotSummary {
  url: string;
  committedUrl: string;
  title: string;
  faviconUrl: string | null;
  canGoBack: boolean;
  canGoForward: boolean;
  isSuspended: boolean;
  tabType?: string;
  navigation: {
    currentIndex: number | null;
    entries: BrowserNavigationSnapshotEntry[];
  };
}

export interface BrowserPageRestoreRequest {
  browserStorageId: string;
  browserTabId: string;
  conversationId: string;
}

export type BrowserPageRestoreResult =
  | { status: "already-live"; browserStorageId: string; snapshot: EmbeddedBrowserState }
  | { status: "snapshot-ready"; browserStorageId: string; snapshot: BrowserPageRestoredSnapshotSummary }
  | { status: "missing" }
  | { status: "owned-by-another-window" };

export interface BrowserTeardownRequestPayload {
  id: string;
  browserTabId: string;
  conversationId: string;
  browserStorageId: string;
  mountGeneration: number;
  reason: string;
  teardownId: string;
}

// computeEntrySessionState in desktop/browser-tab-lifecycle.js reports the native
// view, independently of tab selection and the separate isRestoring flag.
export type EmbeddedBrowserSessionState = "cold" | "live-attached" | "live-detached" | "suspended";

export interface BrowserWindowLifecycleState {
  budget: number;
  workingSetProtectionMs: number;
  liveDetachedCount: number;
  suspendedCount: number;
  tabs: Array<{
    id: string;
    conversationId: string;
    windowInstanceId: string;
    browserStorageId: string;
    sessionState: EmbeddedBrowserSessionState;
    isSuspended: boolean;
    isRestoring: boolean;
    mountGeneration: number;
    pendingTeardown: Pick<BrowserTeardownRequestPayload, "teardownId" | "mountGeneration" | "reason"> | null;
    candidateRank: "current-thread-secondary" | "inactive-selected" | "inactive-secondary";
    protection: {
      activeTab: boolean;
      workingSetSelected: boolean;
      protected: boolean;
      reasons: {
        activeTab: boolean;
        workingSetSelected: boolean;
        presented: boolean;
        isBrowserUseActive: boolean;
        isTabCaptureActive: boolean;
        isAudible: boolean;
        isCapturingUserMedia: boolean;
        isLoading: boolean;
        isRestoring: boolean;
        activeDownload: boolean;
      };
    };
  }>;
}

export interface EmbeddedBrowserState {
  id: string;
  conversationId: string;
  conversation_id?: string;
  browserStorageId?: string | null;
  sessionState?: EmbeddedBrowserSessionState;
  isSuspended?: boolean;
  snapshot?: BrowserPageRestoredSnapshotSummary;
  type:
    | "page"
    | "loading"
    | "updated"
    | "error"
    | "new-tab-request"
    | "closed"
    | "suspended"
    | "restored"
    | "teardown-requested"
    | "presentation-requested"
    | "permission-requested"
    | "permission-resolved"
    | "find-result"
    | "find-request"
    | "print-request"
    | "bookmark-page"
    | "reopen-closed-tab"
    | "toggle-annotation-mode"
    | "numbered-shortcut"
    | "external-link-request"
    | "pointer-down"
    | "zoom-changed"
    | "screenshot-copied"
    | "screenshot-copy-failed"
    | "unresponsive"
    | "responsive"
    | "crashed"
    | "recovered"
    | "annotation-toolbar"
    | "comment-overlay-opened"
    | "comment-overlay-updated"
    | "comment-overlay-saved"
    | "comment-overlay-direct-submit"
    | "comment-overlay-deleted"
    | "comment-overlay-closed"
    | "design-overlay-changed"
    | "attach-image"
    | "browser-use-viewport"
    | "browser-use-page-released"
    | "browser-use-cursor-arrived";
  url: string;
  title: string;
  faviconUrl?: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  active?: boolean;
  audioMuted?: boolean;
  insertToRightOfTabId?: string;
  error?: string;
  loadError?: BrowserLoadError | null;
  unresponsive?: boolean;
  crashed?: BrowserCrashInfo | null;
  navigationGeneration?: number;
  recoveredUrl?: string;
  requestedUrl?: string;
  requestId?: string;
  permission?: BrowserSiteCategory;
  categories?: BrowserSiteCategory[];
  origin?: string;
  embeddingOrigin?: string;
  description?: string;
  findResult?: { requestId: number; matches: number; activeMatchOrdinal: number; finalUpdate: boolean };
  findDirection?: "next" | "previous";
  numberedShortcut?: { target: "tabs" | "sidebar"; index: number };
  zoomFactor?: number;
  zoomPercent?: number;
  showBanner?: boolean;
  commentOverlay?: BrowserCommentOverlaySession;
  fromMarker?: boolean;
  markerRequestId?: string;
  toolbarAction?: "send" | "add" | "discard" | "toggle" | "exit" | "capture";
  toolbarCommentIds?: string[];
  editorControl?: BrowserCommentControl;
  commentTransferId?: string;
  comment?: BrowserSavedComment;
  comments?: BrowserSavedComment[];
  commentId?: string;
  sessionId?: string;
  designOverlay?: BrowserDesignOverlayState;
  viewport?: { width: number; height: number; locked?: boolean } | null;
  captureSurface?: { width: number; height: number } | null;
  releasedControlId?: string | null;
  moveSequence?: number;
}

export interface BrowserNavigationItem {
  id: string;
  label: string;
  faviconUrl: string | null;
}

export interface EmbeddedBrowserBounds {
  permissionPromptId?: string;
  viewport?: { width: number; height: number; mobile: boolean; scale?: number } | null;
  id: string;
  conversationId: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

type BrowserInspectionKind = "console" | "network" | "element" | "region" | "annotation" | "cancel-annotation";
type BrowserAnnotationRequest = { requestId: string; expectedUrl: string };

export interface EmbeddedBrowserInspectionResult {
  ok: boolean;
  action?: string;
  value?: unknown;
  error?: string;
}

export type BrowserDownload = {
  id: string;
  filename: string;
  url: string;
  path: string;
  state: string;
  receivedBytes: number;
  totalBytes: number;
  startedAt: number;
  updatedAt?: number;
  speedBytesPerSec?: number;
  remainingMs?: number | null;
  unacknowledged?: boolean;
  canPause: boolean;
  canResume: boolean;
  canCancel: boolean;
  fileExists: boolean;
};
export type BrowserDownloadAction =
  | "open-folder"
  | "openFolder"
  | "open"
  | "reveal"
  | "copy-url"
  | "copyUrl"
  | "copy-path"
  | "copyPath"
  | "remove"
  | "pause"
  | "resume"
  | "cancel"
  | "clear"
  | "acknowledge";
export type BrowserPageCommand = { id: string; conversationId: string } & (
  | { action: "find"; text: string; forward?: boolean; findNext?: boolean }
  | { action: "zoom"; zoomFactor?: number; showBanner?: boolean }
  | { action: "print" | "site-info" }
  | { action: "copy-screenshot"; rect?: { x: number; y: number; width: number; height: number }; viewport?: { width: number; height: number } }
  | { action: "devtools"; open?: boolean; toggle?: boolean }
  | { action: "design-inspect"; selector: string }
  | { action: "design-apply"; selector: string; styles: Record<string, string> }
  | { action: "design-reset"; selector?: string }
);
export type BrowserDataType = "cookies" | "siteData" | "cache" | "downloads" | "history" | "formData" | "siteSettings";
export type BrowserDataTimeRange = "lastHour" | "lastDay" | "lastWeek" | "lastMonth" | "allTime";
export type BrowserClearDataRequest = BrowserDataType[] | { dataTypes: BrowserDataType[]; timeRange?: BrowserDataTimeRange };
export interface BrowserDataSummary {
  history: { firstSite: string | null; siteCount: number };
  siteData: { siteCount: number } | null;
  cache: { sizeBytes: number } | null;
  downloads: { count: number } | null;
  capabilities?: Partial<Record<Exclude<BrowserDataType, "cookies">, boolean>>;
  boundedStoragePreservesOlderSites?: boolean;
}
export type ImportableBrowserSource = "chrome" | "edge" | "brave" | "arc" | "chromium";
export interface ImportableBrowserProfile {
  source: ImportableBrowserSource;
  appName: string;
  profileName: string;
  profileDirectoryName: string;
  profilePath: string;
  rootPath: string;
  hasHistory: boolean;
  hasBookmarks?: boolean;
  hasCookies?: boolean;
  hasPasswords?: boolean;
  hasExtensions?: boolean;
}
export interface BrowserProfileImportRequest {
  source: ImportableBrowserProfile["source"];
  profilePath: string;
  importHistory?: boolean;
  importBookmarks?: boolean;
  importCookies?: boolean;
  importPasswords?: boolean;
  importExtensions?: boolean;
  allowUnverifiedExtensions?: boolean;
}
export interface BrowserProfileImportResult {
  source: ImportableBrowserProfile["source"];
  profilePath: string;
  history: { status: "completed" | "skipped"; discovered: number; imported: number; skippedExisting: number; skippedInvalid: number; failed: number };
  bookmarks?: { status: "completed" | "skipped"; discovered: number; imported: number; items?: Array<{ title: string; url: string; folder: string }> };
  cookies?: { status: "skipped" | "unsupported_encrypted"; reason?: string };
  passwords?: { status: "skipped" | "unsupported_encrypted"; reason?: string };
  extensions?: { status: "completed" | "skipped" | "blocked_unverified"; discovered: number; items?: Array<{ id: string; name: string; version: string; path: string }> };
}

export type BrowserUseResource = "origin" | "download" | "upload" | "webMcp" | "fullCdp";
export type BrowserUsePermissionValue = "ask" | "allow" | "block";
export type BrowserUseSitePermissionValue = BrowserUsePermissionValue | "default";
export type BrowserHistoryApprovalMode = "alwaysAsk" | "neverAsk" | "disabled";
export type BrowserFullCdpApprovalMode = "alwaysAsk" | "neverAsk";
export interface BrowserUseBlockingRule {
  origin?: string;
  resource?: BrowserUseResource;
  reason?: string;
  managed?: boolean;
  networkBlocked?: boolean;
}
export interface BrowserUseSettings {
  iabHistoryApprovalMode: BrowserHistoryApprovalMode;
  chromeHistoryApprovalMode?: BrowserHistoryApprovalMode;
  fullCdpAccessEnabled: boolean;
  fullCdpApprovalMode?: BrowserFullCdpApprovalMode;
  fullCdpBlockedByPolicy?: boolean;
  fullCdpBlockedReason?: string;
  managedByPolicy?: boolean;
  networkBlocked?: boolean;
  networkBlockedReason?: string;
  blockingRules?: BrowserUseBlockingRule[];
  webMcpEnabled: boolean;
  defaults: Record<BrowserUseResource, BrowserUsePermissionValue>;
  sites: Array<{
    origin: string;
    values: Record<BrowserUseResource, BrowserUseSitePermissionValue>;
    managed?: boolean;
    blockedReason?: string;
    networkBlocked?: boolean;
  }>;
}
export type BrowserUseSettingsMutation =
  | {
      operation: "preferences";
      iabHistoryApprovalMode?: BrowserHistoryApprovalMode;
      chromeHistoryApprovalMode?: BrowserHistoryApprovalMode;
      fullCdpAccessEnabled?: boolean;
      webMcpEnabled?: boolean;
    }
  | { operation: "default"; resource: BrowserUseResource; value: BrowserUsePermissionValue }
  | { operation: "site"; origin: string; values: Partial<Record<BrowserUseResource, BrowserUseSitePermissionValue>> }
  | { operation: "remove"; origin: string };
export interface EmbeddedBrowserSettingsPatch {
  downloadDirectory?: string | null;
  browserEnabled?: boolean;
  deviceToolbarAlwaysOnNewTabs?: boolean;
  promptForDownloadLocation?: boolean;
  browserUse?: BrowserUseSettingsMutation;
  origin?: string;
  permission?: string;
  allowed?: boolean;
}
export interface EmbeddedBrowserSettings {
  downloadDirectory: string | null;
  browserEnabled: boolean;
  deviceToolbarAlwaysOnNewTabs: boolean;
  promptForDownloadLocation: boolean;
  browserUse: BrowserUseSettings;
  extensions: { enabled: boolean };
  origin: string;
  permissions: string[];
}

export interface BrowserSavedPassword { id: string; origin: string; username: string; password: string; note?: string }
export type BrowserPasswordSummary = Omit<BrowserSavedPassword, "password" | "note">;
export interface BrowserPasswordRemovalReceipt { id: string; origin: string; username: string; undoToken: string }
export interface BrowserPersonalDataState {
  available: boolean;
  passwordAutofillEnabled: boolean;
  contactAutofillEnabled: boolean;
  items: BrowserPasswordSummary[];
}
export interface BrowserContactSettings {
  available: boolean;
  contactAutofillEnabled: boolean;
  contacts: BrowserContact[];
}
export interface BrowserContact {
  id: string;
  fullName: string;
  organization: string;
  addressLine1: string;
  addressLine2: string;
  city: string;
  region: string;
  postalCode: string;
  country: string;
  email: string;
  phone: string;
}
export interface BrowserSitePermissions { origin: string; permissions: string[] }
export { MACOS_SYSTEM_NOTIFICATION_SOUNDS };
export type MacosSystemNotificationSound = typeof MACOS_SYSTEM_NOTIFICATION_SOUNDS[number];
export type NotificationSound = "default" | "classic" | "none" | MacosSystemNotificationSound | { fileName: string; name: string };

export interface EmbeddedBrowserSettingsSnapshot extends Omit<EmbeddedBrowserSettings, "origin" | "permissions"> {
  sitePermissions: Record<string, string[]>;
}

export interface UpdateActivitySnapshot {
  runtimeReady: boolean;
  activeTurns: string[];
  sideChatStreams: string[];
  pendingPrompts: string[];
  uploadingAttachments: string[];
  dirtyEditors: string[];
  backgroundTasks: string[];
  pendingDrafts: string[];
  draftStates: string[];
}

export interface UpdatePreflightCheck {
  code: string;
  severity: "pass" | "warning" | "blocking";
  message: string;
  details?: Record<string, unknown>;
}

export type UpdateInstallReason = "user" | "idle";

export interface UpdatePreflightResult {
  allowed: boolean;
  checks: UpdatePreflightCheck[];
  fingerprint: string;
  version: string;
}

export interface UpdateInstallResult {
  installed: boolean;
  reason?: string;
  message?: string;
  preflight?: UpdatePreflightResult;
}

export interface UpdateStatus {
  status: string;
  sequence?: number;
  version?: string;
  previousVersion?: string;
  failedVersion?: string;
  percent?: number;
  message?: string;
}

export type FileOpenTargetId = "minicode" | "system" | "vscode" | "vscodeInsiders" | "visualStudio" | "cursor" | "sublimeText" | "zed" | "antigravity" | "githubDesktop" | "fileManager" | "terminal" | "gitBash" | "cmder" | "wsl" | "androidStudio" | "intellij" | "rider" | "pycharm" | "webstorm" | "phpstorm" | "devin" | "bbedit" | "emacs" | "windsurf" | "iterm2" | "kitty" | "ghostty" | "warp" | "xcode" | "goland" | "rustrover" | "textmate";
export interface FileOpenTarget {
  id: FileOpenTargetId;
  label: string;
  kind: "editor" | "terminal" | "fileManager" | "systemDefault";
  icon?: string;
  hidden?: boolean;
}
export interface OpenPreferredPathOptions {
  targetId?: FileOpenTargetId;
  workspaceRoot?: string;
  persistPreferredTargetPath?: string;
  column?: number;
  fileViewer?: string;
  conversationId?: string;
}
export type ManagedSettingsTarget = { kind: "config"; hostId?: string; workspaceRoot?: string | null; scopeId?: string;
    editorWorkspaceRoot?: string; sessionId?: string; conversationId?: string }
  | { kind: "import-item"; importId: string; itemId: string; workspaceRoot?: string; sessionId?: string; conversationId?: string }
  | { kind: "data"; workspaceRoot?: string }
  | { kind: "workspace"; workspaceRoot: string }
  | { kind: "hook"; hostId?: string; hookKey: string; workspaceRoot?: string; editorWorkspaceRoot?: string; sessionId?: string; conversationId?: string };
export type ManagedSettingsOpenResult = true | { openInEditor: true; path: string; workspaceRoot: string };
// The backend opener registers the exact file. This map only retains its editor route.
const registeredSettingsEditorRoutes = new Map<string, WorkspaceRequestOwner>();
const registeredSettingsEditorKey = (path: string, workspaceRoot: string) => `${workspacePathComparisonKey(workspaceRoot)}\0${workspaceFilePathComparisonKey(path, workspaceRoot)}`;
export const registeredSettingsEditorOwner = (path: string, workspaceRoot: string): WorkspaceRequestOwner | undefined =>
  registeredSettingsEditorRoutes.get(registeredSettingsEditorKey(path, workspaceRoot));

export interface DesktopPreferences extends DictationPreferences {
  startScreen: "last" | "chat";
  sidebarWidth?: number;
  autoArchiveAfterDays: 0 | 1 | 7 | 14 | 30 | 90;
  localHistoryCompression: boolean;
  localHistoryCompressionLocked?: boolean;
  notificationSound: NotificationSound;
  defaultTaskDirectory: string;
  readonly taskDirectoryOverride: string | null;
  defaultPermissionMode: "confirm" | "plan" | "auto" | "bypass";
  showFullAccess: boolean;
  showContextWindowUsage: boolean;
  enabledReasoningEfforts: string[];
  showBottomPanel: boolean;
  defaultWorkspaceFullView: boolean;
  popoutWindowShortcut: string | null;
  popoutWindowProjectlessDefault: boolean;
  confettiEnabled: boolean;
  autoDownloadUpdates: boolean;
  autoInstallUpdatesWhenIdle?: boolean;
  miniQuickChatEnabled?: boolean;
  miniQuickChatHotkey?: string | null;
  realtimeVoiceHotkey?: string | null;
  screenContextEnabled?: boolean;
  defaultTerminalLocation: "bottom" | "right";
  macMenuBarEnabled: boolean;
  preventSleepWhileRunning: boolean;
  composerPlainTextMode: boolean;
  composerSpellCheck: boolean;
  sendShortcut?: "enter" | "cmdIfMultiline" | "mod-enter";
  followUpBehavior?: "queue" | "steer";
  primaryNumberShortcutTarget: "tabs" | "sidebar";
  externalBrowserLinkShortcut: "unassigned" | "primary" | "alt" | "primaryShift";
  dockIconPreference: "app-default" | "minicode-system";
  useFontSmoothing: boolean;
  usePointerCursors: boolean;
  highContrast: "system" | "on" | "off";
  localeOverride: string | null;
  systemLocale: string;
  fileOpenTarget: FileOpenTargetId;
  fileOpenTargetPerPath: Record<string, FileOpenTargetId>;
  preferredViewers?: Record<string, string>;
  preferredUrlViewers?: Record<string, string>;
  [key: `mcp-plugin-links:${string}`]: boolean | undefined;
  terminalShell: "powershell" | "pwsh" | "cmd" | "gitBash" | "wsl" | "system";
  confirmBeforeClose: "never" | "keyboardOnly" | "always";
  turnCompletionNotifications: "never" | "onlyWhenUnfocused" | "always";
  permissionNotifications: boolean;
  questionNotifications: boolean;
  dotNotifications?: boolean;
  urlOpenTarget: "in-app-browser" | "external-browser";
  localUrlOpenTarget: "in-app-browser" | "external-browser";
  showFullUrl: boolean;
  annotationScreenshotsMode: "always" | "necessary";
  appshotDestination: "automatic" | "last-chat" | "new-chat";
  appshotAlwaysSendToMini: boolean;
  appshotSoundEnabled: boolean;
}
export type DesktopPreferencesPatch = Partial<Omit<DesktopPreferences,
  "fileOpenTargetPerPath" | "systemLocale" | "taskDirectoryOverride" | "defaultTaskDirectory">
  & { defaultTaskDirectory: string | null }>;
export interface DesktopPreferenceTargets {
  fileOpenTargets: FileOpenTarget[];
  terminalShellTargets: Array<{ id: DesktopPreferences["terminalShell"]; label: string }>;
}
export interface DockIconPreviews { appDefault: string; minicodeLight: string; minicodeDark: string; }
export interface DesktopTrayThread {
  conversationId: string;
  title: string;
  projectLabel: string;
  isProjectless: boolean;
}
export interface DesktopTaskPresenceUsageLimit {
  id?: string;
  label: string;
}
export interface DesktopTaskPresence {
  hasRunningLocalTask: boolean;
  runningThreads: DesktopTrayThread[];
  unreadThreads: DesktopTrayThread[];
  pinnedThreads: DesktopTrayThread[];
  recentThreads: DesktopTrayThread[];
  usageLimits?: DesktopTaskPresenceUsageLimit[];
}
export interface BrowserHistoryVisit { id: string; url: string; title: string; visitTime: number; source: "agent" | "other" }
export interface BrowserCaptureRequest { id: string; conversationId: string; expectedUrl: string; purpose?: "annotation" | "occlusion"; rect?: { x: number; y: number; width: number; height: number }; viewport?: { width: number; height: number } }
export interface BrowserCaptureImage { data: string; mimeType: "image/png"; width: number; height: number; url: string }

export type RemoteConnectionColor = "black" | "red" | "orange" | "yellow" | "green" | "blue" | "purple" | "pink";
export type RemoteDesktopConnection = { id: string; displayName: string; kind: "ssh" | "wsl"; color?: RemoteConnectionColor | null; source?: "manual" | "discovered"; alias?: string; sshHost?: string; sshPort?: number | null; identity?: string | null; distribution?: string; appServerVersion?: string; status?: "connecting" | "connected" | "disconnected" | "ssh_authentication_paused" | "error"; disconnectReason?: string | null; authPaused?: boolean };

export interface RemoteDirectoryEntries {
  directoryPath: string;
  parentPath: string | null;
  entries: Array<{ name: string; path: string; type: "directory" | "file" }>;
}

export interface ImageContextMenuItem {
  id: "open-image-in-new-tab" | "copy-image-address" | "add-to-chat" | "copy-image" | "open-in-file-manager" | "download-a-copy";
  label: string;
  enabled: boolean;
}

export interface DesktopWindowState {
  isMaximized: boolean;
  isFocused: boolean;
  isFullScreen: boolean;
  zoomFactor: number;
  isAlwaysOnTop?: boolean;
  isPopout?: boolean;
}

export interface WindowAppearanceState {
  supportsTranslucency: boolean;
  opaque: boolean;
  theme: "light" | "dark";
}

export interface DictationHotkeyState { available: boolean; holdHotkey: string; toggleHotkey: string; listenerStatus?: "disabled" | "starting" | "ready" | "permission-denied" | "stopped"; error: string }
export type DictationPermission = "microphone" | "inputMonitoring" | "accessibility";
export interface DictationSetupState {
  supported: boolean; holdHotkey: string; microphone: string; inputMonitoring: "granted" | "denied" | "unavailable"; accessibility: boolean;
}
export type DictationEnableResult = { success: true } | { success: false; reason: "permissions-required" | "shortcut-conflict" | "shortcut-not-ready"; error?: string };
export interface NativeDictationEvent { action: "start" | "confirm" | "stop" | "cancel"; token: string; targetKind: "composer" | "external" | "trial"; pendingConfirmation?: boolean }

export type AppshotHotkey = "DoubleCommand" | "DoubleOption" | "DoubleShift";
export interface AppshotTarget {
  processId: number;
  windowNumber: number;
  appName: string;
  bundleIdentifier: string;
  windowTitle: string | null;
}
export interface AppshotContext extends AppshotTarget {
  axTree: string;
  imageName: string;
  imageDataUrl: string;
  appIconDataUrl?: string;
}
export interface AppshotState {
  supported: boolean;
  quickChatEnabled: boolean;
  configuredHotkey: AppshotHotkey | null;
  isActive: boolean;
  hasAcceptedIntro: boolean;
  error: string;
}
export interface AppshotThreadTarget { hostId: string; conversationId: string }
export interface AppshotShortcut {
  destination: "current" | "new";
  target: AppshotTarget;
  threadTarget: AppshotThreadTarget | null;
}
export interface AppshotsComposerApi {
  get(): Promise<AppshotState>;
  publishRoute(route: AppshotRoute): Promise<void>;
  frontmostWindow(): Promise<AppshotTarget | null>;
  capture(request: { id: string; target: AppshotTarget; workspaceRoot: string }): Promise<AppshotContext>;
  cancelCapture(id: string): Promise<void>;
  onStateChanged(callback: (state: AppshotState) => void): () => void;
  onShortcut(callback: (request: AppshotShortcut) => void): () => void;
  onCaptureEvent(callback: (event: AppshotCaptureEvent) => void): () => void;
}
export interface AppshotRoute {
  allowed: boolean;
  canAccept: boolean;
  isNewChatRoute: boolean;
  conversationId: string | null;
  draftId: string | null;
  workspaceRoot: string;
  appMode: "chat" | "code" | "cowork";
}
export type AppshotCaptureEvent = { id: string } & (
  { phase: "metadata" | "accessibility" | "screenshot"; context: Partial<AppshotContext> }
  | { phase: "permissionRequired"; accessibility: boolean; screenCapture: boolean }
  | { phase: "abandoned" }
  | { phase: "failed"; error: string }
);
export type DesktopVoiceClaim = { claimId: string; hostId: string; captureScreenContext: boolean; transferVoiceCall: boolean };
export interface SettingsHost { id: string; displayName: string; kind: "local" | "ssh" | "wsl"; color?: RemoteConnectionColor | null }
export type ChromiumBrowserFamily = "chrome" | "edge" | "brave" | "opera" | "vivaldi";
export interface ChromiumBrowserExtensionStatus {
  installUrl: string | null;
  installedExtensionId: string | null;
  detectionError?: "permission-denied" | "unknown";
}
export type SettingsAction = "read-memory" | "update-memory" | "read-instructions" | "update-instructions" | "reset-memory"
  | "read-config" | "update-config"
  | "read-code-navigation" | "update-code-navigation" | "stop-code-navigation-server" | "remove-code-navigation-server"
  | "read-viewer-catalog" | "open-plugin-viewer"
  | "read-projects" | "read-hooks" | "update-hooks"
  | "read-worktrees" | "read-worktrees-managed" | "read-worktrees-repositories"
  | "update-worktrees" | "update-worktrees-repositories" | "remove-worktree"
  | "read-storage" | "read-plugins" | "read-plugin-file";
export type DesktopVoiceRequest = { type: "cancel"; requestId: string } | {
  type: "capture" | "prepare" | "stop" | "start"; requestId: string; claimId: string; callId: string;
  threadId?: string; transferId?: string; context?: string; capability?: import("../protocol/realtime-types").RealtimeCapability;
};

export interface DesktopVoiceControlCommand {
  type: "toggle-microphone-mute" | "toggle-output-mute" | "stop" | "end-call";
  reason?: string;
}

export interface DesktopVoiceControlEvent {
  type: "control";
  action: "toggle-microphone-mute" | "toggle-output-mute" | "stop" | "set-dictation-mute";
  claimId: string;
  muted?: boolean;
  threadId?: string;
  hostId?: string;
  reason?: string;
}

export interface DesktopVoiceControlState {
  active: boolean;
  claimId?: string | null;
  threadId?: string | null;
  phase?: string;
  mutedByDictation?: boolean;
  screenContextEnabled?: boolean;
}

export interface RealtimeVoiceHotkeyState {
  accelerator: string | null;
  registered: boolean;
  conflict?: boolean;
  error?: string;
}

export interface QuickChatHotkeyState {
  enabled: boolean;
  configuredHotkey: string | null;
  registeredAccelerator: string | null;
  visible?: boolean;
  conflict?: { desired: string; conflicts?: string[]; reason?: string } | null;
  platform?: string;
}

export interface DesktopHelpTraceState {
  state: "idle" | "recording" | "awaitingDetails" | "uploading";
  startup?: boolean;
  startedAt?: number | null;
  lastTracePath?: string | null;
  lastError?: string | null;
}

export interface DesktopTaskMetricsSnapshot {
  capturedAt: string;
  mainPid: number;
  processes: Array<{
    pid: number;
    type?: string;
    name?: string;
    cpuPercent?: number;
    memoryKB?: number;
  }>;
}

export interface OpenSourceLicensesPage {
  text: string | null;
  offset: number;
  limit: number;
  bytesRead: number;
  totalBytes: number;
  hasMore: boolean;
  nextOffset: number;
  missing?: boolean;
}

export interface RegionScreenshotHotkeysState {
  hotkeys: {
    screenshotToCurrentChat: string | null;
    screenshotToNewChat: string | null;
  };
  status?: Record<string, { registered?: boolean; error?: string | null }>;
  defaults?: {
    screenshotToCurrentChat: string;
    screenshotToNewChat: string;
  };
  platform?: string;
}

export interface RegionScreenshotSelectionPayload {
  id?: string;
  type?: string;
  destination: "current" | "new";
  capturedAt?: number;
  createdHiddenWindow?: boolean;
  captureMode?: string;
  imageDataUrl?: string;
  mimeType?: string;
  width?: number;
  height?: number;
}

export type CuaPipPosition = "bottom-right" | "bottom-left" | "top-right" | "top-left";

export interface CuaPipState {
  visible: boolean;
  position: CuaPipPosition;
  width?: number;
  height?: number;
  conversationId?: string | null;
  hiddenGlobally: boolean;
  hiddenConversations: string[];
  hasFrame?: boolean;
}

export interface MiniQuickChatOverlayAction {
  action: "focus-quick-chat" | "toggle-quick-chat" | "continue-in-main" | "open-thread" | string;
  conversationId?: string;
  prompt?: string;
}

export interface RuntimeConfigSnapshot {
  revision?: number;
  reattach?: boolean;
  apiBaseUrl?: string;
  wsBaseUrl?: string;
  runtimeToken?: string;
  remoteHost?: { id: string; displayName: string; kind: "ssh" | "wsl"; platform: string; home: string; generation: string } | null;
  windowOwnerId?: string;
  windowInstanceId?: string;
  windowBindingToken?: string;
  vscodeWorkbench?: { available: boolean };
}

interface VSCodeWorkbenchRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface VSCodeWorkbenchBounds extends VSCodeWorkbenchRect {
  /** Initial viewport of the detached source view, independent of visibility. */
  startupBounds?: VSCodeWorkbenchRect & { integrated?: VSCodeWorkbenchRect };
  presentation?: { id: string; epoch: number; waitForSourcePage?: boolean };
  occlusion?: VSCodeWorkbenchOcclusionOwner;
}

export interface VSCodeWorkbenchOcclusionOwner {
  presentationId: string;
  occlusionId: string;
  epoch: number;
  workspaceRoot: string;
  serverPid: number;
}

export interface VSCodeWorkbenchState {
  workspaceRoot: string | null;
  status: "idle" | "starting" | "ready" | "failed" | "closed";
  visible: boolean;
  serverPid: number | null;
  reused: boolean;
  presentationId?: string;
  occlusionSnapshot?: VSCodeWorkbenchOcclusionOwner & { dataUrl: string };
  migrationScope?: VSCodeDraftMigrationScope;
  migrationEvents?: VSCodeDraftMigrationEvent[];
  chrome?: VSCodeWorkbenchChrome;
  shellActions?: VSCodeWorkbenchShellAction[];
}

export interface VSCodeWorkbenchChrome {
  /** Monotonic within the retained original source WebContents. */
  sourceRevision?: number;
  /** Physical DIP height; the adjacent parent renderer has independent zoom. */
  height: number;
  /** Live main workbench minimum, in DIP before the parent chat is allocated. */
  sourceMinimumWidth?: number;
  /** Original Sash settings and live presentation of the workbench container. */
  sash?: {
    size: number; hoverSize: number; hoverDelay?: number; modern: boolean; compact: boolean; hidden: boolean; motion: boolean;
  };
  /** Editor card metrics in source CSS pixels and the source WebContents zoom. */
  floatingChat?: {
    gap: number; outer: number; top: number; bottom: number;
    radius: number; stroke: number; color: string; compact: boolean; zoom: number;
  };
  title?: string;
  titleBackground: string;
  titleForeground?: string;
  panelBackground: string;
  foreground: string;
  border: string;
  theme?: {
    type: "light" | "dark" | "hcDark" | "hcLight";
    /** A fresh snapshot of colors from the original live source theme. */
    colors: Record<string, string>;
  };
}

export interface VSCodeWorkbenchChromeUpdate {
  workspaceRoot: string;
  serverPid: number;
  presentationId: string;
  chrome: VSCodeWorkbenchChrome;
}

export type VSCodeWorkbenchShellAction = ({ kind: "mode"; mode: "cowork" } | { kind: "toggle-chat" })
  & { workspaceRoot: string; serverPid: number | null; presentationId: string };

export type VSCodeWorkspaceFolderRequest = {
  requestId: string;
  windowKey: string;
  sourceWorkspaceRoot: string;
  serverPid: number | null;
} & ({ kind?: "folder"; workspaceRoot: string } | { kind: "empty"; workspaceRoot: "" })
  & ({ requestOwner: WorkspaceRequestOwner; draftOwner?: never }
  | { requestOwner?: never; draftOwner: { session_id: string; draft_id: string } });

export type VSCodeFolderSelection = { requestId: string } | { initialDraft: { session_id: string; draft_id: string } };

export interface VSCodeDraftMigrationCandidate {
  path: string;
  legacyPath: string;
  fingerprint: string;
  attemptId: string;
  allowFirstApply: boolean;
  receiptState: "reserved" | "owned" | "saved" | "reverted" | "unregistered" | "cancelled-before-apply";
}

export interface VSCodeDraftMigrationAdmission {
  ownerId: string;
  requestOwner: WorkspaceRequestOwner;
  candidates: VSCodeDraftMigrationCandidate[];
}

export interface VSCodeDraftMigrationScope {
  version: 1;
  windowKey: string;
  workspaceRoot: string;
  epoch: number;
  requestOwner: WorkspaceRequestOwner;
  candidates: VSCodeDraftMigrationCandidate[];
}

export interface VSCodeDraftMigrationEvent {
  id: string;
  windowKey: string;
  workspaceRoot: string;
  epoch: number;
  path: string;
  legacyPath: string;
  attemptId: string;
  fingerprint: string;
  state: VSCodeDraftMigrationCandidate["receiptState"];
  producer: string;
}

export interface VSCodeDraftMigrationRequest {
  workspaceRoot: string;
  epoch: number;
  path: string;
  attemptId: string;
  fingerprint: string;
  snapshotJson: string;
  ownerId: string;
  requestOwner: WorkspaceRequestOwner;
}

export interface VSCodeWorkbenchFileIntent {
  workspaceRoot: string;
  revealInExplorer?: boolean;
  path: string;
  line?: number;
  column?: number;
  endLine?: number;
  endColumn?: number;
  preview?: boolean;
  preserveFocus?: boolean;
}

export interface BrowserBookmark {
  id: string;
  title: string;
  url: string;
  folder?: string;
  source?: string;
  addedAt?: number;
  createdAt?: number;
}

// Codex Desktop P5/P6 library projection and Nb8b action dispatch.
export interface BrowserBookmarkTreeNode {
  id: string;
  parentId?: string;
  title: string;
  dateAdded: number;
  editable: boolean;
  childrenEditable?: boolean;
  folderType?: string;
  storage?: string;
  url?: string;
  children?: BrowserBookmarkTreeNode[];
}
export interface BrowserBookmarkLibraryEntry {
  id: string;
  title: string;
  createdAt: number;
  folderId?: string;
  editable: boolean;
}
export interface BrowserBookmarkLibraryBookmark extends BrowserBookmarkLibraryEntry {
  kind: "bookmark";
  url: string;
}
export interface BrowserBookmarkLibraryFolder extends BrowserBookmarkLibraryEntry {
  kind: "folder";
  childrenEditable: boolean;
}
export interface BrowserBookmarkLibrary {
  tree: BrowserBookmarkTreeNode[];
  bookmarks: BrowserBookmarkLibraryBookmark[];
  folders: BrowserBookmarkLibraryFolder[];
  defaultFolderId: string | null;
  defaultFolderChildrenEditable: boolean;
}
export type BrowserBookmarkLibraryAction =
  | { type: "save"; title: string; url: string; folderId?: string | null }
  | { type: "update"; id: string; expectedUrl: string; title?: string; url?: string; folderId?: string | null }
  | { type: "move"; id: string; parentId: string; beforeId?: string | null }
  | { type: "remove"; id: string; expectedUrl: string }
  | { type: "create-folder"; title: string }
  | { type: "rename-folder"; id: string; title: string }
  | { type: "remove-folder"; id: string };
export type BrowserBookmarkActionResult =
  | { ok: true; value?: BrowserBookmarkLibraryBookmark | BrowserBookmarkLibraryFolder }
  | { ok: false; reason: "invalid-url" | "invalid-title" | "missing-bookmark" | "missing-folder"
      | "url-conflict" | "partial-update"
      | "not-editable" | "invalid-destination" | "disabled" | "storage-unavailable" };

export type ArtifactSessionType = "spreadsheet" | "presentation" | "document";

export type ArtifactChartType =
  | "bar"
  | "line"
  | "pie"
  | "area"
  | "scatter"
  | "histogram"
  | "waterfall"
  | "funnel"
  | "treemap"
  | "combo";

export interface ArtifactViewerBootstrap {
  running: boolean;
  generation: string;
  socketPath: string | null;
  viewerToken: string;
  sessionCount?: number;
}

export interface SpreadsheetCellStyle {
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  align?: "left" | "center" | "right";
  color?: string;
  background?: string;
  border?: string;
  numberFormat?: string;
}

export interface SpreadsheetCellRecord {
  /** Original delimited text when number conversion changed its spelling. */
  numericSourceText?: string;
  /** Exact numeric spelling propagated from a formula reference or literal. */
  computedNumericText?: string;
  /** Explicit OOXML error flag for static `t="e"` cells (distinguished from text strings like "#N/A"). */
  isError?: true;
  value: string | number | boolean | null;
  formula: string | null;
  computed: string | number | boolean | null;
  style?: SpreadsheetCellStyle | null;
  _clock?: number;
  _actor?: string;
}

export interface SpreadsheetChartRecord {
  id: string;
  type: ArtifactChartType;
  title: string;
  dataRange: string;
  series: Array<{ name?: string; label?: string; value?: number; values?: number[]; x?: number; y?: number; color?: string }>;
  position: { x: number; y: number; width: number; height: number };
  options?: Record<string, unknown>;
  sourceAnchor?: Record<string, unknown>;
  _clock?: number;
  _actor?: string;
}

export interface SpreadsheetObjectRecord {
  id: string;
  kind: "image" | "textbox" | "checkbox";
  src?: string;
  alt?: string;
  text?: string;
  label?: string;
  checked?: boolean;
  linkedCell?: string | null;
  position: { x: number; y: number; width: number; height: number };
  sourceAnchor?: Record<string, unknown>;
  _clock?: number;
  _actor?: string;
}

export interface SpreadsheetSheetRecord {
  id: string;
  name: string;
  cells: Record<string, SpreadsheetCellRecord>;
  charts: SpreadsheetChartRecord[];
  objects: SpreadsheetObjectRecord[];
}

export interface SpreadsheetArtifactState {
  activeSheetId: string;
  sheets: SpreadsheetSheetRecord[];
}

export interface SlideElementCrop {
  top: number;
  right: number;
  bottom: number;
  left: number;
  topLeft?: number;
  topRight?: number;
  bottomLeft?: number;
  bottomRight?: number;
}

export interface SlideElementBorder {
  style: "none" | "solid" | "dashed" | "dotted" | "double";
  color: string;
  width: number;
}

export interface SlideElementRecord {
  id: string;
  kind: "text" | "shape" | "image" | "chart";
  x: number;
  y: number;
  width: number;
  height: number;
  text?: string;
  title?: string;
  alt?: string;
  src?: string;
  fill?: string;
  color?: string;
  fontSize?: number;
  shape?: "rect" | "rounded" | "ellipse" | "callout";
  chartType?: ArtifactChartType;
  series?: Array<{ label: string; value: number; color?: string }>;
  crop?: Partial<SlideElementCrop> | null;
  border?: SlideElementBorder | null;
  _clock?: number;
  _actor?: string;
}

export interface PresentationSlideRecord {
  id: string;
  background: string;
  elements: SlideElementRecord[];
  speakerNotes: string;
  _notesClock?: number;
  _notesActor?: string;
}

export interface PresentationArtifactState {
  aspectRatio?: string;
  activeSlideId: string;
  slides: PresentationSlideRecord[];
}

export interface ArtifactAnnotationRecord {
  id: string;
  target: string;
  comment: string;
  author: string;
  resolved: boolean;
  createdAt: number;
}

export interface ArtifactSessionLimits {
  maxOps: number;
  maxBytes: number;
  opCount: number;
  estimatedBytes: number;
}

export interface ArtifactSessionSnapshot<TState = unknown> {
  sessionId: string;
  artifactType: ArtifactSessionType;
  title: string;
  filePath: string | null;
  revision: number;
  lamportClock: number;
  dirty: boolean;
  paused: boolean;
  pauseReason: string | null;
  syncState: "synced" | "dirty" | "paused" | "error" | string;
  lastSavedRevision: number;
  limits: ArtifactSessionLimits;
  annotations: ArtifactAnnotationRecord[];
  createdAt: number;
  updatedAt: number;
  state?: TState;
}

export interface ArtifactSessionCreatePayload {
  sessionId?: string | null;
  artifactType: ArtifactSessionType;
  title?: string;
  filePath?: string | null;
  initialState?: unknown;
}

export interface ArtifactSessionApplyOpsPayload {
  sessionId: string;
  ops: Array<Record<string, unknown> & { type: string }>;
  actorId?: string;
  baseLamport?: number;
}

export interface ArtifactSessionApplyOpsResult<TState = unknown> {
  sessionId: string;
  revision: number;
  lamportClock: number;
  dirty: boolean;
  results: Array<Record<string, unknown>>;
  snapshot: ArtifactSessionSnapshot<TState>;
}

export interface ArtifactSessionExportPayload {
  sessionId: string;
  format?: "xlsx" | "pptx" | "html" | "json" | "csv" | "tsv";
  sheetId?: string;
}

export interface ArtifactSessionExportResult {
  sessionId: string;
  artifactType: ArtifactSessionType;
  format: string;
  mimeType: string;
  revision: number;
  sizeBytes: number;
  dataBase64: string;
}

export interface ArtifactSessionEvent {
  type?: "event";
  event: string;
  sessionId: string;
  generation?: string;
  timestamp?: number;
  revision?: number;
  lamportClock?: number;
  dirty?: boolean;
  reason?: string;
  snapshot?: ArtifactSessionSnapshot;
  patch?: Record<string, unknown>;
}

export interface ArtifactSlideshowState {
  sessionId: string;
  type?: "opened" | "updated" | "synced" | "closed";
  open?: boolean;
  stageWindowOpen?: boolean;
  notesWindowOpen?: boolean;
  title?: string;
  currentSlideIndex: number;
  totalSlides: number;
  withNotes?: boolean;
  fullscreen?: boolean;
  timerRunning?: boolean;
  elapsedMs?: number;
  speakerNotes?: string;
  activeSlide?: PresentationSlideRecord | null;
  ended?: boolean;
}

export interface AppToolsStatus {
  running: boolean;
  toolCount: number;
  relaySupported: boolean;
  pendingRelays: number;
}

export interface AppToolsRequest {
  requestId: string;
  tool: string;
  args: Record<string, unknown>;
  meta?: Record<string, unknown>;
  windowInstanceId?: string | null;
}

export interface AppToolsResponsePayload {
  requestId: string;
  ok: boolean;
  result?: unknown;
  error?: string | { message: string; code?: string };
}

export type InitialSettingsTarget =
  | { kind?: "config"; scopeId: string; hostId?: string; workspaceRoot?: string | null }
  | { kind: "hook"; hookKey: string; hostId?: string; workspaceRoot?: string | null };

export interface MiniCodeDesktop {
  appHost?: {
    tabDragPreview?(payload:
      | { action: "snapshot"; id: string; bounds: { x: number; y: number; width: number; height: number }; grabOffset: { x: number; y: number } }
      | { action: "cancel"; id: string }
    ): Promise<{ visible: boolean }>;
    setUnsentReviewComments?(payload: { count: number; conversationId: string }): Promise<unknown>;
  };
  startup?: {
    onProgress(callback: (event: { stage: string; progress: number; detail: string; timestamp: number }) => void): () => void;
    finishStartupScreen(): Promise<unknown>;
  };
  getRuntimeConfig?(): RuntimeConfigSnapshot | null;
  onRuntimeUpdated?(callback: (snapshot: RuntimeConfigSnapshot) => void): (() => void) | void;
  vscodeWorkbench?: {
    getParentZoomFactor?(): number;
    show(payload: { workspaceRoot: string; bounds: VSCodeWorkbenchBounds; migration?: VSCodeDraftMigrationAdmission }): Promise<VSCodeWorkbenchState>;
    openFile(payload: VSCodeWorkbenchFileIntent): Promise<VSCodeWorkbenchState>;
    updateMigrationScope(payload: { workspaceRoot: string; migration: VSCodeDraftMigrationAdmission }): Promise<VSCodeWorkbenchState>;
    restoreLegacyDraft(payload: VSCodeDraftMigrationRequest): Promise<{ status: string; legacyRetained: true; reason?: string }>;
    ackMigrationEvents(events: VSCodeDraftMigrationEvent[]): Promise<boolean>;
    hide(): Promise<VSCodeWorkbenchState>;
    resize(bounds: VSCodeWorkbenchBounds): Promise<VSCodeWorkbenchState>;
    getState(): Promise<VSCodeWorkbenchState>;
    setInputSurface(surface: "chat" | "workbench"): Promise<VSCodeWorkbenchState>;
    setShellState?(state: { chatOpen: boolean; labels: { mode: string; chat: string } }): Promise<VSCodeWorkbenchState>;
    onShellAction?(callback: (action: VSCodeWorkbenchShellAction) => void): () => void;
    onChromeChange?(callback: (update: VSCodeWorkbenchChromeUpdate) => void): () => void;
    claimWorkspaceFolderRequest(requestId: string): Promise<VSCodeWorkspaceFolderRequest | null>;
    finishWorkspaceFolderRequest(requestId: string): Promise<boolean>;
    onWorkspaceFolderRequest(callback: (request: VSCodeWorkspaceFolderRequest) => void): () => void;
  };
  quickChat?: {
    open(): Promise<boolean>;
    wake?(): Promise<boolean>;
    hide?(): Promise<boolean>;
    toggle?(): Promise<{ state: string; visible: boolean; focused: boolean; restoredExternalFocus?: boolean }>;
    getHotkeyState?(): Promise<QuickChatHotkeyState>;
    setHotkey?(hotkey: string | null): Promise<QuickChatHotkeyState>;
  };
  appshots?: AppshotsComposerApi & {
    setHotkey(hotkey: AppshotHotkey | null): Promise<{ success: true; state: AppshotState } | { success: false; error: string; state: AppshotState }>;
    acceptIntro(): Promise<AppshotState>;
  };
  regionScreenshot?: {
    getHotkeys(): Promise<RegionScreenshotHotkeysState>;
    setHotkeys(patch: Partial<RegionScreenshotHotkeysState["hotkeys"]>): Promise<RegionScreenshotHotkeysState>;
    triggerSelection(payload?: { destination?: "current" | "new"; skipNativeCapture?: boolean }): Promise<{ ok: boolean; cancelled?: boolean; delivered?: boolean; destination?: "current" | "new"; hasImage?: boolean }>;
    consumePendingSelection?(): Promise<RegionScreenshotSelectionPayload | RegionScreenshotSelectionPayload[] | null>;
    onSelectionShortcut(callback: (payload: RegionScreenshotSelectionPayload) => void): () => void;
    onHotkeysChanged(callback: (state: RegionScreenshotHotkeysState) => void): () => void;
  };
  cuaPip?: {
    show(payload?: { conversationId?: string; title?: string; force?: boolean }): Promise<CuaPipState>;
    hide(): Promise<CuaPipState>;
    moveToPet?(payload?: { conversationId?: string }): Promise<CuaPipState | { ok: boolean } | void>;
    pushFrame?(frame: { conversationId?: string; title?: string; dataUrl: string; width?: number; height?: number; cursor?: BrowserUseCursorState }): Promise<{ delivered: boolean }>;
    getState(): Promise<CuaPipState>;
    setHiddenGlobally(hidden: boolean): Promise<CuaPipState>;
    setHiddenForChat(conversationId: string, hidden?: boolean): Promise<CuaPipState>;
    togglePosition(): Promise<CuaPipState>;
    onStateChanged(callback: (state: CuaPipState) => void): () => void;
  };
  help?: {
    openAbout(): Promise<boolean | void>;
    openTaskManager(): Promise<boolean | void>;
    getTaskMetrics(): Promise<DesktopTaskMetricsSnapshot>;
    toggleTrace(): Promise<DesktopHelpTraceState>;
    getTraceState(): Promise<DesktopHelpTraceState>;
    restartRecordStartup(): Promise<{ scheduled: boolean; markerPath?: string }>;
    onTraceStateChanged(callback: (state: DesktopHelpTraceState) => void): () => void;
  };
  taskPresence: {
    update(snapshot: DesktopTaskPresence): Promise<void>;
    updateThreadTitle?(conversationId: string, title: string): Promise<void>;
    clear(): Promise<void>;
  };
  power?: {
    setDisplaySleepBlock(active: boolean): Promise<string | null>;
  };
  artifactSession?: {
    ensureHost(): Promise<ArtifactViewerBootstrap>;
    create<TState = unknown>(payload: ArtifactSessionCreatePayload): Promise<ArtifactSessionSnapshot<TState>>;
    get<TState = unknown>(sessionId: string): Promise<ArtifactSessionSnapshot<TState>>;
    list(): Promise<Array<ArtifactSessionSnapshot>>;
    applyOps<TState = unknown>(payload: ArtifactSessionApplyOpsPayload): Promise<ArtifactSessionApplyOpsResult<TState>>;
    export(payload: ArtifactSessionExportPayload): Promise<ArtifactSessionExportResult>;
    markSaved(sessionId: string, expectedRevision?: number): Promise<ArtifactSessionSnapshot>;
    retrySync<TState = unknown>(sessionId: string): Promise<ArtifactSessionSnapshot<TState>>;
    close(sessionId: string): Promise<{ destroyed: boolean; sessionId: string }>;
    openSlideshow(payload: {
      sessionId: string;
      title?: string;
      aspectRatio?: string;
      slides?: PresentationSlideRecord[];
      currentSlideIndex?: number;
      withNotes?: boolean;
      fullscreen?: boolean;
    }): Promise<ArtifactSlideshowState>;
    syncSlideshow(payload: {
      sessionId: string;
      aspectRatio?: string;
      slides?: PresentationSlideRecord[];
      currentSlideIndex?: number;
      withNotes?: boolean;
      fullscreen?: boolean;
    }): Promise<ArtifactSlideshowState | null>;
    closeSlideshow(sessionId: string): Promise<{ closed: boolean; sessionId: string }>;
    onEvent(callback: (event: ArtifactSessionEvent) => void): () => void;
    onSlideshowState(callback: (state: ArtifactSlideshowState) => void): () => void;
  };
  appTools?: {
    getStatus(): Promise<AppToolsStatus>;
    onRequest(callback: (request: AppToolsRequest) => void): () => void;
    respond(payload: AppToolsResponsePayload): Promise<boolean>;
  };
  sidebar?: {
    getInitialBootstrap(): {
      hosts: Array<{ hostId: string; hostKind: string; displayName: string; lastSyncedAt: number }>;
      threads: Array<Record<string, unknown>>;
    };
  };
  threadCatalog?: {
    upsert(payload: {
      hostId?: string;
      hostKind?: string;
      displayName?: string;
      threads?: Array<Record<string, unknown>>;
      removedThreadIds?: string[];
      authoritativeSnapshot?: boolean;
      turnSummaries?: Array<{ threadId: string; turnId: string; summaryText: string }>;
    }): Promise<{ upserted: number }>;
    remove?(payload: { hostId?: string; threadId?: string; threadIds?: string[] }): Promise<{ removed: number }>;
    list(options?: { hostId?: string; includeArchived?: boolean; limit?: number }): Promise<Array<Record<string, unknown>>>;
  };
  chatSearch?: {
    query(payload: { query: string; hostIds?: string[]; includeArchived?: boolean; limit?: number }): Promise<{ query: string; results: Array<Record<string, unknown>> }>;
  };
  playbackDucking?: {
    setActive(active: boolean): Promise<{ paused?: string[] } | void>;
  };
  realtimeVoice?: {
    claim(payload: { threadId: string; transferId?: string }): Promise<DesktopVoiceClaim>;
    update(payload: { claimId: string; phase: "active" | "stopping" }): Promise<void>;
    release(payload: { claimId: string }): Promise<void>;
    ready(payload: { connected: boolean }): Promise<void>;
    reply(payload: { requestId: string; claimId: string; callId: string; value?: unknown; error?: string }): Promise<boolean>;
    controlActive?(command: DesktopVoiceControlCommand | DesktopVoiceControlCommand["type"]): Promise<{ handled: boolean; active: boolean; action: string }>;
    toggleMicrophoneMute?(): Promise<{ handled: boolean; active: boolean; action: string }>;
    toggleOutputMute?(): Promise<{ handled: boolean; active: boolean; action: string }>;
    endCall?(): Promise<{ handled: boolean; active: boolean; action: string }>;
    setDictationActive?(active: boolean): Promise<DesktopVoiceControlState | void>;
    getState?(): Promise<DesktopVoiceControlState>;
    setHotkey?(payload: { accelerator: string | null }): Promise<RealtimeVoiceHotkeyState>;
    getHotkeyState?(): Promise<RealtimeVoiceHotkeyState>;
    onHotkey?(callback: (payload: { accelerator?: string | null; timestamp?: number }) => void): () => void;
    onRequest(callback: (request: DesktopVoiceRequest) => void): () => void;
    onControl?(callback: (event: DesktopVoiceControlEvent) => void): () => void;
    onControlState?(callback: (state: DesktopVoiceControlState) => void): () => void;
  };
  dictation?: {
    getLocalRuntime(): Promise<{ apiBaseUrl: string; runtimeToken: string; revision: number }>;
    getPreferences(): Promise<DictationPreferences>;
    openProviderSettings(): Promise<true>;
    consumeProviderSettings(): Promise<boolean>;
    migratePreferences(legacy: DictationPreferences): Promise<DesktopPreferences>;
    get(): Promise<DictationHotkeyState>;
    getSetup(): Promise<DictationSetupState>;
    openSetup(): Promise<void>;
    requestPermission(permission: DictationPermission): Promise<DictationSetupState>;
    enable(): Promise<DictationEnableResult>;
    configure(patch: Partial<Pick<DictationHotkeyState, "holdHotkey" | "toggleHotkey">>): Promise<DictationHotkeyState>;
    suspend(value: boolean): Promise<void>;
    captureShortcut(value: boolean): Promise<void>;
    started(token: string): Promise<boolean>;
    insert(token: string, text: string): Promise<boolean>;
    complete(token: string): Promise<void>;
    onEvent(callback: (event: NativeDictationEvent) => void): () => void;
    onState(callback: (state: DictationHotkeyState) => void): () => void;
    onCapture(callback: (result: { value?: string | null; error?: string }) => void): () => void;
  };
  mcpAppSandbox: {
    prepare(frameUrl: string): Promise<{ id: string; src: string; partition: string }>;
    release(id: string): Promise<void>;
    clearData(): Promise<void>;
    copyDashboardChart?(identity: { sandboxId: string; initId: string }, bytes: Uint8Array): Promise<boolean>;
  };
  visualizationSandbox?: {
    registration(): Promise<{ messagePorts: boolean; ordinaryVisualization: boolean }>;
    prepare(request: { sandboxId: string; initId: string; scopeId: string; locale: string }): Promise<{
      id: string; sandboxId: string; initId: string; src: string; origin: string; partition: string;
    }>;
    release(id: string): Promise<void>;
    consumeUserGesture(request: { sandboxId: string; initId: string }): Promise<boolean>;
    setLifecycle?(id: string, state: "frozen" | "active"): Promise<{
      ok: boolean; reason?: string; state?: "frozen" | "active"; error?: string;
    }>;
  };
  browserPersonalData: {
    listPasswords(): Promise<BrowserPersonalDataState>;
    getPassword(request: { id: string }): Promise<BrowserSavedPassword>;
    savePassword(request: Omit<BrowserSavedPassword, "id"> & { id?: string }): Promise<void>;
    removePassword(request: { id: string }): Promise<BrowserPasswordRemovalReceipt | void>;
    undoRemovePassword(request?: { token?: string }): Promise<BrowserPasswordSummary>;
    listContacts(): Promise<BrowserContact[]>;
    getContactSettings?(): Promise<BrowserContactSettings>;
    saveContact(request: Omit<BrowserContact, "id"> & { id?: string }): Promise<void>;
    removeContact(request: { id: string }): Promise<void>;
    setAutofillSettings(patch: { passwordAutofillEnabled?: boolean; contactAutofillEnabled?: boolean }): Promise<Omit<BrowserPersonalDataState, "items">>;
  };
  pets: {
    getState(): Promise<DesktopPetState>;
    refresh(): Promise<DesktopPetState>;
    update(patch: Partial<Pick<DesktopPetState, "selectedPetId" | "size" | "petVisible" | "petVisibility" | "reducedMotion">>): Promise<DesktopPetState>;
    setOpenAvatarOverlayShortcut?(shortcut: string | null): Promise<DesktopPetState>;
    updateCustomPet?(request: string | {
      id: string;
      spritesheetPath?: string;
      spritesheetDataUrl?: string;
      spritesheetBytes?: Uint8Array;
    }): Promise<DesktopPetCustomUpgradeResult>;
    toggleMini(): Promise<DesktopPetState>;
    setNotificationMuted(request: { conversationId: string; muted: boolean }): Promise<DesktopPetState>;
    openFolder(): Promise<void>;
    getSprite(id: string): Promise<string>;
    publishActivity(activity: DesktopPetActivity): Promise<void>;
    onActionRequested(callback: (request: { id: string; taskId: string } & ({ kind: "action"; actionId: string } | { kind: "followup"; prompt: string })) => void): () => void;
    completeAction(result: { id: string; error?: string }): Promise<void>;
    onStateChanged(callback: (state: DesktopPetState) => void): () => void;
  };
  shortcuts?: {
    checkConflicts(
      keymap?: Record<string, string | string[]>,
      extraBindings?: Record<string, string | string[]>,
    ): Promise<DesktopShortcutConflictCheckResult>;
  };
  connections?: {
    list(): Promise<RemoteDesktopConnection[]>;
    discover(kind: "ssh" | "wsl"): Promise<{ sshAliases: string[]; wslDistributions: string[] }>;
    save(connection: Omit<RemoteDesktopConnection, "status">): Promise<RemoteDesktopConnection | null>;
    saveMany(connections: Array<Omit<RemoteDesktopConnection, "status">>): Promise<RemoteDesktopConnection[]>;
    remove(id: string): Promise<void>;
    connect(id: string): Promise<void>;
    disconnect(id: string): Promise<void>;
    open(id: string): Promise<void>;
    onChanged(callback: (connections: RemoteDesktopConnection[]) => void): () => void;
  };
  preferences: {
    getStartupStatus(): Promise<boolean | null>;
    openStartupSettings(): Promise<void>;
    getOpenSourceLicenses(options?: { offset?: number; limit?: number; full?: boolean }): Promise<string | OpenSourceLicensesPage>;
    pickNotificationSound(title?: string): Promise<{ name: string; bytes: number[]; nativeExtension?: ".aiff" | ".caf" } | null>;
    importNotificationSound(payload: { name: string; wav: number[] } | { name: string; bytes: number[]; nativeExtension: ".aiff" | ".caf" }): Promise<NotificationSound>;
    previewNotificationSound(sound: NotificationSound): Promise<boolean | { bytes: number[] }>;
    chooseTaskDirectory(): Promise<DesktopPreferences | null>;
    get(): Promise<DesktopPreferences>;
    initializeSidebarWidth(legacyWidth?: number): { width: number; error?: string };
    getTargets(): Promise<DesktopPreferenceTargets>;
    getDockIconPreviews(): Promise<DockIconPreviews | null>;
    set(patch: DesktopPreferencesPatch): Promise<DesktopPreferences>;
    onChanged(callback: (preferences: DesktopPreferences) => void): () => void;
  };
  openPreferredPath(target: string, line?: number, options?: OpenPreferredPathOptions): Promise<{ openInEditor: boolean; path: string }>;
  saveFile(filename: string, bytes: Uint8Array): Promise<boolean>;
  imageContextMenu: { popup(items: ImageContextMenuItem[], position: { x: number; y: number }): Promise<ImageContextMenuItem["id"] | null> };
  attachments: {
    pickFiles(pickerTitle: string): Promise<DesktopPickedAttachment[]>;
    countFolderFiles(folderPath: string): Promise<number | null>;
    importRemoteFile(request: { path: string; sessionId: string; conversationId: string; workspaceRoot: string }): Promise<UploadResponse>;
  };
  platformInfo: { isDesktop: boolean; platform: string; arch: string };
  windowControls: {
    listFontFamilies(): Promise<SystemFontFamily[] | null>;
    listFonts(): Promise<string[]>;
    consumeInitialNavigation(): boolean;
    openConversation(conversationId: string): Promise<{ windowOwnerId: string; windowInstanceId: string }>;
    detachTarget?(payload:
      | { kind: "file"; path: string; workspaceRoot?: string }
      | { kind: "browser"; url: string; viewId?: string; workspaceRoot?: string; conversationId?: string; requireTransfer?: boolean }
      | { kind: "conversation"; conversationId: string }
    ): Promise<{ windowOwnerId: string; windowInstanceId: string; detached?: boolean; transferred?: boolean; viewId?: string }>;
    getState(): Promise<DesktopWindowState>;
    setTitle?(title: string): Promise<string>;
    setAlwaysOnTop?(flag: boolean): Promise<boolean>;
    focusSource?(): Promise<boolean>;
    restoreDetachedTarget?(payload: {
      viewId?: string;
      url?: string;
      conversationId?: string;
      closeWindow?: boolean;
      requireTransfer?: boolean;
    }): Promise<{ restored: boolean; transferred?: boolean; viewId?: string; targetWindowInstanceId?: string }>;
    returnToMain?(payload?: string | { conversationId?: string | null }): Promise<boolean>;
    getAppearance(): Promise<WindowAppearanceState>;
    setAppearance(options: { themeMode: "system" | "light" | "dark"; opaqueWindows: boolean }): Promise<WindowAppearanceState>;
    onAppearanceChanged(callback: (state: WindowAppearanceState) => void): () => void;
    onStateChanged(callback: (state: DesktopWindowState) => void): () => void;
    minimize(): Promise<void>;
    focus?(): Promise<boolean>;
    maximize(): Promise<void>;
    close(source?: DesktopWindowCloseSource): Promise<void>;
    captureUnloadIntent(): { id: string; action: "close" | "reload"; ignoreCache: boolean; sourceUnloadRequired?: boolean };
    cancelUnload?(id: string): Promise<boolean>;
    resumeUnload(id: string): Promise<boolean>;
  };
  notify(payload: {
    kind: "completion" | "permission" | "question" | "dot";
    title: string;
    body: string;
    target?: { kind: "conversation"; conversationId: string };
    requestId?: string;
    conversationVisible?: boolean;
    turnId?: string;
    messageId?: string;
    taskId?: string;
  }): Promise<boolean>;
  hideNotifications(selector: { conversationId: string; requestId?: string; onlyIfFocused?: boolean; turnId?: string; messageId?: string; taskId?: string }): Promise<number>;
  getNotificationPermissionStatus?: () => Promise<"enabled" | "disabled" | "not-determined" | null>;
  openNotificationSettings?: () => Promise<boolean>;
  notificationPermissionsSupported?: boolean;
  onDeepLink(callback: (payload: {
    id: string;
    target:
      | { kind: "conversation"; conversationId: string; hostId?: string; browserUrl?: string; browserTabId?: string; browserActive?: boolean; threadAccess?: string; prompt?: string }
      | { kind: "wake_thread"; conversationId: string }
      | { kind: "apply_config" }
      | { kind: "connector_oauth_callback"; fullRedirectUrl?: string; returnTo?: string; code?: string; state?: string; error?: string; errorDescription?: string; connectorId?: string; provider?: string; scope?: string }
      | { kind: "mcp_app"; server: string; toolName?: string; pluginId?: string; hostId?: string; conversationId?: string; view?: string; tab?: string; params?: string }
      | { kind: "url"; url: string }
      | { kind: "file"; path: string; isRemote?: boolean }
      | { kind: "browser"; url: string; viewId?: string }
      | { kind: "new_thread"; prompt?: string; path?: string; mode?: string; projectId?: string; browserUrl?: string; browserTabId?: string; browserActive?: boolean; originUrl?: string }
      | { kind: "settings"; section?: string; subpath?: string; sectionPath?: string; app?: string; params?: Record<string, string>; search?: string; hash?: string }
      | { kind: "plugins"; action?: "open" | "install"; pluginId?: string; hostId?: string; marketplace?: string; marketplacePath?: string; mode?: string }
      | { kind: "skills"; category?: string }
      | { kind: "automations"; automationId?: string; automationSource?: string; edit?: boolean }
      | { kind: "review"; pullRequest?: string; path?: string; line?: number; side?: "left" | "right" }
      | { kind: "launch" }
      | { kind: "onboarding"; step?: "welcome" | "select-workspace" | "first-run" }
      | { kind: "pets"; action?: string; params?: Record<string, string> };
  }) => void): (() => void) | void;
  ackDeepLink(id: string): Promise<boolean>;
  updates: {
    check(): Promise<boolean>;
    download(): Promise<boolean>;
    reportActivity(snapshot: UpdateActivitySnapshot, requestIds?: string[]): Promise<{ accepted: boolean; revision: number }>;
    onActivityRequest(callback: (payload: { requestId?: string }) => void): (() => void) | void;
    preflight(payload?: { reason?: UpdateInstallReason }): Promise<UpdatePreflightResult>;
    install(payload?: { fingerprint?: string; reason?: UpdateInstallReason }): Promise<UpdateInstallResult>;
    getStatus(): Promise<UpdateStatus>;
    onStatus(callback: (payload: UpdateStatus) => void): (() => void) | void;
  };
  pickDirectory(): Promise<string | null>;
  projectSources?: {
    pick(options?: { allowMultiple?: boolean }): Promise<string[]>;
    dropped(files: File[]): Promise<string[]>;
    confirm(folders: string[]): Promise<boolean>;
    clear(): Promise<void>;
  };
  pickWorkspaceDirectory(selection?: VSCodeFolderSelection & { workspaceRoot: string }): Promise<string | null>;
  workspaceDirectoryEntries(directoryPath: string | null, directoriesOnly: boolean): Promise<RemoteDirectoryEntries>;
  trustWorkspace(path: string, options?: { consent?: boolean }): Promise<string | null>;
  openExternal(target: string): Promise<boolean>;
  openPath(target: string): Promise<boolean>;
  revealPath(target: string): Promise<boolean>;
  accessInputs?: DesktopAccessInputs;
  readGuidedDiagnosticsStatus?(): Promise<unknown>;
  threadReadState?: DesktopThreadReadState;
  settings: {
    listHosts(): Promise<SettingsHost[]>;
    request(hostId: string, action: SettingsAction, payload?: unknown): Promise<unknown>;
    openTarget(request: ManagedSettingsTarget): Promise<ManagedSettingsOpenResult>;
  };
  chromiumBrowser: {
    getInstalledBrowserFamilies(): Promise<ChromiumBrowserFamily[]>;
    getExtensionStatus(request: { browserFamily: ChromiumBrowserFamily }): Promise<ChromiumBrowserExtensionStatus>;
    openExtensionSettings(request: { browserFamily: ChromiumBrowserFamily; extensionId: string }): Promise<void>;
    openUrl(request: { browserFamily: ChromiumBrowserFamily; url: string }): Promise<void>;
  };
  skills: {
    reveal(request: { path: string; workspaceRoot: string }): Promise<boolean>;
  };
  feedback?: {
    pickSavePath(defaultName?: string): Promise<string>;
  };
  diagnostics: {
    export(options?: {
      reportId?: string;
      backendDiagnostics?: unknown;
      extraAttachments?: Array<{ name: string; data: string }>;
    }): Promise<DesktopDiagnosticArchiveResult>;
    reveal?(archivePath: string): Promise<{ revealed: boolean; path: string }>;
    revealDiagnosticArchive?(archivePath: string): Promise<{ revealed: boolean; path: string }>;
    onProgress?(callback: (event: DesktopDiagnosticProgressEvent) => void): () => void;
  };
  webUtils?: {
    getPathForFile(file: File): string;
  };
  fs: {
    getPathForFile?(file: File): string;
    listTree(path: string): Promise<FsEntry[] | {
      workspace_root?: string;
      workspaceRoot?: string;
      requested_path?: string;
      requestedPath?: string;
      entries?: unknown[];
    }>;
    searchFiles(rootPath: string, query: string, limit?: number): Promise<FsSearchResult[]>;
    searchFilesByKind?(rootPath: string, query: string, limit?: number, kind?: "file" | "folder" | "all"): Promise<FsSearchResult[]>;
    readFile(path: string, options?: { encoding?: string; autoGuessEncoding?: boolean }): Promise<FsFileResponse>;
    deletePath(path: string, recursive?: boolean, confirm?: boolean): Promise<FsDeletePathResult>;
    prepareDrag?(filePath: string): Promise<boolean>;
    startDrag?(filePath: string): boolean;
    startLinkDrag?(payload: { url: string; title?: string; html?: string }): boolean;
    readDraggedImage?(url: string): { type: string; bytes: Uint8Array } | null;
  };
  pty: {
    spawn(
      cwd: string | undefined,
      conversationId?: string,
      options?: { shellProfile?: string; shell?: string; hostId?: string; conversationTitle?: string },
    ): Promise<{ sessionId?: string; session_id?: string; conversationId?: string; conversation_id?: string; pid?: number; shell?: string; cwd?: string }>;
    write(sessionId: string, data: string, conversationId: string): Promise<boolean>;
    resize(sessionId: string, cols: number, rows: number, conversationId: string): Promise<void>;
    kill(sessionId: string, conversationId: string): Promise<boolean>;
    restart(
      sessionId: string,
      conversationId: string,
      options?: { cwd?: string; shellProfile?: string; shell?: string; hostId?: string; conversationTitle?: string },
    ): Promise<Record<string, unknown> | null>;
    killConversation(conversationId: string, preserveHistory?: boolean): Promise<number>;
    list(conversationId?: string): Promise<Record<string, unknown>[]>;
    snapshot(sessionId: string, maxChars: number | undefined, conversationId: string): Promise<Record<string, unknown> | null>;
    clear(sessionId: string, conversationId: string): Promise<{ cleared?: boolean; outputCursor?: number }>;
    ackExit(sessionId: string, conversationId: string): Promise<boolean>;
    onData(cb: (data: { sessionId: string; conversationId: string; data: string; startCursor?: number; endCursor?: number }) => void): (() => void) | void;
    onExit(cb: (data: { sessionId: string; conversationId: string; exitCode: number | null; exitSignal?: number | string | null; exitedAt?: number }) => void): (() => void) | void;
  };
  env: {
    detect(): Promise<Partial<DesktopEnvInfo>>;
  };
  sandbox: {
    setup(): Promise<DesktopSandboxSetupResult>;
  };
  menu: {
    popup(key: DesktopMenuKey): Promise<void>;
    showContextMenu?(items: DesktopContextMenuItem[], position: { x: number; y: number }): Promise<string | null>;
    execute(action: string): Promise<boolean>;
    setState(state: { terminalEnabled: boolean; bottomPanelToggleEnabled: boolean; newProjectEnabled: boolean; editorFocused: boolean; imagePreviewOpen: boolean;
      terminalFocused?: boolean; editableFocused?: boolean; textInputFocused?: boolean;
      sessionId?: string | null; activeConversationId?: string | null; activeConversationDraftId?: string | null;
      activeConversationEphemeral?: boolean; temporaryChatEnabled?: boolean;
      accelerators: Record<string, string | null>; acceleratorBindings: Record<string, string[]>; shortcutOverrides: string[]; shortcutRecording: boolean; workspaceRoot: string }): Promise<void>;
  };
  browserProfileImport: {
    listImportableBrowserProfiles(): Promise<ImportableBrowserProfile[]>;
    importBrowserProfile(request: BrowserProfileImportRequest): Promise<BrowserProfileImportResult>;
    isImportAllowed?(): Promise<boolean>;
    listBookmarks?(): Promise<BrowserBookmark[]>;
  };
  browser: {
    bookmarkLibrary?(): Promise<BrowserBookmarkLibrary | null>;
    bookmarkAction?(action: BrowserBookmarkLibraryAction): Promise<BrowserBookmarkActionResult>;
    onBookmarkLibraryChanged?(callback: (library: BrowserBookmarkLibrary | null) => void): () => void;
    history(query: { text?: string; source?: "all" | "agent" | "other" }): Promise<BrowserHistoryVisit[]>;
    removeHistory(ids: string[]): Promise<boolean>;
    bookmarks?(query?: { text?: string; folder?: string }): Promise<BrowserBookmark[]>;
    addBookmark?(payload: { title: string; url: string; folder?: string }): Promise<BrowserBookmark | null>;
    updateBookmark?(
      idOrPatch: string | { id: string; title?: string; url?: string; folder?: string; source?: string },
      patch?: { title?: string; url?: string; folder?: string; source?: string },
    ): Promise<BrowserBookmark | null>;
    removeBookmarks?(ids: string[]): Promise<boolean>;
    importBookmarks?(
      items: Array<{ id?: string; title?: string; url: string; folder?: string; addedAt?: number; createdAt?: number; source?: string }>
        | { items: Array<{ id?: string; title?: string; url: string; folder?: string; addedAt?: number; createdAt?: number; source?: string }>; source?: string },
      options?: { source?: string },
    ): Promise<{ imported: number; skippedExisting: number; skippedInvalid: number; total: number; bookmarks?: BrowserBookmark[] }>;
    clearBookmarks?(): Promise<boolean>;
    onBookmarksChanged?(callback: (items: BrowserBookmark[]) => void): () => void;
    discover(endpoint?: string): Promise<BrowserDiscoveryResult>;
    captureScreenshot(endpoint: string | undefined, targetId: string): Promise<BrowserScreenshotResult>;
    navigate(endpoint: string | undefined, targetId: string, url: string): Promise<BrowserActionResult>;
    click(endpoint: string | undefined, targetId: string, selector: string): Promise<BrowserActionResult>;
    type(endpoint: string | undefined, targetId: string, selector: string, text: string): Promise<BrowserActionResult>;
  };
  embeddedBrowser: {
    fileUrl(path: string): Promise<string>;
    getSitePolicy(): Promise<BrowserSitePolicy>;
    setSitePolicy(request: { origin?: string; category: BrowserSiteCategory; setting: BrowserSiteDecision | "default" }): Promise<BrowserSitePolicy>;
    setPermissionPromptMode?(mode: "inline" | "dialog"): Promise<{ mode: "inline" | "dialog" }>;
    respondPermission?(request: { requestId: string; decision: BrowserPermissionDecision }): Promise<{ ok: boolean; handled: boolean }>;
    removeSiteDevice(request: { id: string }): Promise<BrowserSitePolicy>;
    listSitePermissions(): Promise<BrowserSitePermissions[]>;
    removeSitePermissions(request: { origin: string }): Promise<void>;
    setAudioMuted?(request: { browserTabId: string; conversationId: string; muted: boolean }): Promise<{ audioMuted: boolean } | boolean | void>;
    pageCommand(payload: BrowserPageCommand): Promise<{
      requestId?: number; matches?: number; activeMatchOrdinal?: number; zoomFactor?: number; zoomPercent?: number;
      copied?: boolean; success?: boolean; error?: string; origin?: string; hostname?: string; secure?: boolean;
      cookieCount?: number; devToolsOpened?: boolean;
      found?: boolean; selector?: string; tagName?: string; className?: string;
      computed?: Record<string, string>; inline?: Record<string, string>;
      applied?: Record<string, string>; resetCount?: number;
    }>;
    commentOverlay?(payload: {
      id: string;
      conversationId: string;
      expectedUrl?: string;
      navigationGeneration?: number;
      requestId?: string;
      visible?: boolean;
      markerLabel?: string;
      draftMarkerLabel?: string;
      theme?: "light" | "dark";
      annotationFlow?: "batch";
      hidden?: boolean;
      canSubmit?: boolean;
      busy?: boolean;
      toolbarLabels?: Record<string, string>;
      editor?: BrowserCommentView;
      designRevision?: number;
      action:
        | "update-toolbar"
        | "update-editor"
        | "set-markers"
        | "list"
        | "open"
        | "prepare"
        | "add-anchor"
        | "remove-anchor"
        | "update-text"
        | "capture-preview"
        | "hover-anchor"
        | "clear-highlight"
        | "save"
        | "submit"
        | "submit-direct"
        | "attach"
        | "claim-submission"
        | "remove-linked"
        | "delete-comment"
        | "close"
        | "cancel";
      sessionId?: string;
      commentId?: string;
      transferId?: string;
      decline?: boolean;
      primaryAnchor?: Partial<BrowserOverlayAnchor>;
      anchor?: Partial<BrowserOverlayAnchor> | null;
      additionalAnchors?: Array<Partial<BrowserOverlayAnchor>>;
      anchorId?: string;
      selector?: string;
      text?: string;
      rect?: { x: number; y: number; width: number; height: number };
      viewport?: { width: number; height: number };
      capturePreview?: boolean;
      previewDataUrl?: string;
      submitDirectly?: boolean;
    }): Promise<Record<string, unknown>>;
    designOverlay?(payload: {
      id: string;
      conversationId: string;
      action: "list" | "get-state" | "export-css" | "set-enabled" | "select" | "inspect" | "upsert" | "apply" | "delete"
        | "reset-selector" | "clear" | "reset-all" | "inspect-comment" | "preview-comment";
      sessionId?: string;
      expectedUrl?: string;
      navigationGeneration?: number;
      values?: Record<string, string>;
      revision?: number;
      enabled?: boolean;
      selector?: string;
      styles?: Record<string, string>;
    }): Promise<{
      ok?: boolean;
      adjustments?: BrowserAdjustmentState | { invalid: true };
      stale?: boolean;
      destroyed?: boolean;
      found?: boolean;
      selector?: string;
      tagName?: string;
      className?: string;
      computed?: Record<string, string>;
      inline?: Record<string, string>;
      applied?: Record<string, string>;
      resetCount?: number;
      inspected?: { found?: boolean; selector?: string; tagName?: string; className?: string; computed?: Record<string, string>; inline?: Record<string, string> };
      designOverlay?: BrowserDesignOverlayState;
      enabled?: boolean;
      activeSelector?: string | null;
      changesets?: BrowserDesignChangeset[];
      css?: string;
    }>;
    recover?(payload: {
      id: string;
      conversationId: string;
      url?: string;
      navigationGeneration?: number;
    }): Promise<{ ok: boolean; reason?: string; recoveredUrl?: string; target?: EmbeddedBrowserState; navigationGeneration?: number }>;
    downloads(): Promise<BrowserDownload[]>;
    downloadAction(payload: { action: BrowserDownloadAction; id?: string }): Promise<string>;
    openDownloadFolder?(id?: string): Promise<string>;
    revealDownload?(id: string): Promise<string>;
    copyDownloadUrl?(id: string): Promise<string>;
    copyDownloadPath?(id: string): Promise<string>;
    cancelDownload?(id: string): Promise<string>;
    pauseDownload?(id: string): Promise<string>;
    resumeDownload?(id: string): Promise<string>;
    removeDownload?(id: string): Promise<string>;
    clearDownloads?(): Promise<string>;
    acknowledgeDownloads?(id?: string): Promise<string>;
    onDownloadsChanged(callback: (records: BrowserDownload[]) => void): () => void;
    onDownloadPeek?(callback: (record: BrowserDownload) => void): () => void;
    onAttachImage?(callback: (payload: BrowserAttachImagePayload) => void): () => void;
    capture(payload: BrowserCaptureRequest): Promise<BrowserCaptureImage>;
    getBrowsingDataSummary?(timeRange?: BrowserDataTimeRange): Promise<BrowserDataSummary>;
    clearBrowsingData(request?: BrowserClearDataRequest): Promise<boolean>;
    create(payload: { id: string; url: string; conversationId: string }): Promise<EmbeddedBrowserState>;
    list(payload: { conversationId: string }): Promise<EmbeddedBrowserState[]>;
    transferOwner(payload: { fromOwner: string; toOwner: string }): Promise<number>;
    activate(payload: { id: string; conversationId: string }): Promise<boolean>;
    setBounds(payload: EmbeddedBrowserBounds): Promise<boolean>;
    navigate(payload: { id: string; url: string; conversationId: string; transferToken?: string; automaticRestore?: boolean }): Promise<EmbeddedBrowserState>;
    cloneTab(payload: { id: string; conversationId: string; navigation: "back" | "forward"; active: boolean }): Promise<boolean>;
    getNavigationHistory(payload: { id: string; conversationId: string; direction: "back" | "forward" }): Promise<BrowserNavigationItem[]>;
    goToHistoryEntry(payload: { id: string; conversationId: string; entryId: string }): Promise<boolean>;
    openLocalHtml(payload: { id: string; conversationId: string; url: string }): Promise<boolean>;
    runAction(payload: { id: string; conversationId: string; action: "back" | "forward" | "reload" | "stop" | "focus"; ignoreCache?: boolean }): Promise<boolean>;
    inspect(payload: { id: string; conversationId: string; kind: BrowserInspectionKind; annotation?: BrowserAnnotationRequest }): Promise<EmbeddedBrowserInspectionResult>;
    getSettings(payload: { url: string }): Promise<EmbeddedBrowserSettings>;
    setSettings(payload: EmbeddedBrowserSettingsPatch): Promise<EmbeddedBrowserSettings>;
    validateBrowserUseOrigin(origin: string): Promise<string | null>;
    onSettingsChanged(callback: (settings: EmbeddedBrowserSettingsSnapshot) => void): () => void;
    clearSiteData(payload: { id: string; conversationId: string }): Promise<boolean>;
    close(payload: { id: string; conversationId: string }): Promise<boolean>;
    closeConversation(conversationId: string): Promise<number>;
    getPageRestoreResults?(payload: { requests: BrowserPageRestoreRequest[] } | BrowserPageRestoreRequest[]): Promise<BrowserPageRestoreResult[]>;
    acknowledgeTeardown?(payload: {
      id?: string;
      browserTabId?: string;
      conversationId?: string;
      teardownId: string;
      mountGeneration?: number;
    }): Promise<{
      finalized: boolean;
      suspended?: boolean;
      cancelled?: boolean;
      reason?: string;
      browserStorageId?: string;
      snapshot?: BrowserPageRestoredSnapshotSummary;
    }>;
    suspendTab?(payload: { id: string; conversationId: string }): Promise<{
      requested: boolean;
      teardownId?: string;
      mountGeneration?: number;
      browserStorageId?: string;
    } | null>;
    restoreTab?(payload: { id: string; conversationId: string; browserStorageId?: string }): Promise<{
      restored: boolean;
      superseded?: boolean;
      usedNavigationHistory?: boolean;
      alreadyLive?: boolean;
      target?: EmbeddedBrowserState;
    }>;
    // The main process scopes the response to the sender's entire window.
    getLifecycleState?(payload?: { id?: string; conversationId?: string }): Promise<BrowserWindowLifecycleState | null>;
    onTeardownRequest?(callback: (payload: BrowserTeardownRequestPayload) => void): () => void;
    cursorArrived?(payload: { id: string; conversation_id: string; moveSequence: number }): Promise<{ ok: boolean; moveSequence?: number; matchedWaiter?: boolean }>;
    setCursorState?(payload: Partial<BrowserUseCursorState> & { id: string; conversation_id: string }): Promise<{ ok: boolean; cursor?: BrowserUseCursorState }>;
    setViewport?(payload: { id: string; conversation_id: string; locked?: boolean; width?: number; height?: number }): Promise<{ ok: boolean }>;
    releaseAgentControl?(payload: { conversation_id: string; control?: { id?: string; turnId?: string } }): Promise<number>;
    onCursorState?(callback: (payload: BrowserUseCursorState) => void): () => void;
    listExtensions?(): Promise<BrowserExtensionsSnapshot>;
    loadExtension?(payload: { path: string }): Promise<BrowserExtensionsSnapshot & { ok: boolean; extension?: ManagedBrowserExtension; warning?: string }>;
    removeExtension?(payload: { id: string }): Promise<BrowserExtensionsSnapshot & { ok: boolean; id: string }>;
    setExtensionEnabled?(payload: { id: string; enabled: boolean }): Promise<BrowserExtensionsSnapshot & { ok: boolean; id: string; previousId?: string; enabled: boolean }>;
    setExtensionsToolbarVisible?(payload: { visible: boolean } | boolean): Promise<BrowserExtensionsSnapshot & { ok: boolean; toolbarVisible: boolean }>;
    onExtensionsChanged?(callback: (snapshot: BrowserExtensionsSnapshot) => void): () => void;
    onEvent(callback: (payload: EmbeddedBrowserState) => void): (() => void) | void;
  };
}

export type DesktopWindowCloseSource = "button" | "keyboard";
export interface DesktopCloseTabDetail {
  source?: DesktopWindowCloseSource;
  browserTab?: { id: string; conversationId: string };
}

export type DesktopPickedAttachment = { kind: "folder"; name: string; path: string }
  | { kind: "file"; name: string; path: string; bytes: Uint8Array; lastModified: number };

export interface MiniQuickChatDesktop {
  platformInfo: MiniCodeDesktop["platformInfo"];
  preferences: Pick<MiniCodeDesktop["preferences"], "get" | "onChanged">;
  windowControls: Pick<MiniCodeDesktop["windowControls"], "captureUnloadIntent" | "resumeUnload">;
  appshots: AppshotsComposerApi;
  miniQuickChat: {
    hide(): Promise<void>;
    resize(bounds: { width: number; height: number }): Promise<void>;
    markRead?(conversationId: string): Promise<boolean>;
    openInMain?(request: { conversationId: string | null; target: "right-panel" | "tab" }): Promise<boolean>;
    onFocus(callback: () => void): () => void;
    onVisibilityChanged(callback: (visible: boolean) => void): () => void;
    onOverlayAction?(callback: (event: MiniQuickChatOverlayAction) => void): () => void;
  };
}

declare global {
  interface WindowEventMap {
    "close-tab": CustomEvent<DesktopCloseTabDetail | undefined>;
    "minicode:runtime-updated": CustomEvent<RuntimeConfigSnapshot>;
    "focus-tab": CustomEvent<{ index: number } | undefined>;
  }
  interface Window {
    __MINICODE_RUNTIME__?: {
      windowKind?: "mini-quick-chat";
      windowOwnerId?: string;
      windowInstanceId?: string;
      windowBindingToken?: string;
      vscodeWorkbench?: { available: boolean };
      initialNavigation?: { conversationId: string | null; popout?: boolean; detached?: boolean; detachedKind?: string; workspaceRoot?: string; restoreLastConversation?: boolean;
        codeWorkspace?: string; settingsTarget?: InitialSettingsTarget } | null;
      apiBaseUrl?: string;
      wsBaseUrl?: string;
      runtimeToken?: string;
      remoteHost?: { id: string; displayName: string; kind: "ssh" | "wsl"; platform: string; home: string; generation: string };
      desktop?: MiniCodeDesktop;
    };
  }
}

export const runtime = () => {
  if (typeof window === "undefined") return undefined;
  const base = window.__MINICODE_RUNTIME__;
  if (!base) return undefined;
  const live = base.desktop?.getRuntimeConfig?.();
  if (!live || typeof live !== "object") return base;
  return {
    ...base,
    ...(typeof live.apiBaseUrl === "string" ? { apiBaseUrl: live.apiBaseUrl } : {}),
    ...(typeof live.wsBaseUrl === "string" ? { wsBaseUrl: live.wsBaseUrl } : {}),
    ...(typeof live.runtimeToken === "string" ? { runtimeToken: live.runtimeToken } : {}),
    ...(typeof live.windowOwnerId === "string" ? { windowOwnerId: live.windowOwnerId } : {}),
    ...(typeof live.windowInstanceId === "string" ? { windowInstanceId: live.windowInstanceId } : {}),
    ...(typeof live.windowBindingToken === "string" ? { windowBindingToken: live.windowBindingToken } : {}),
    ...(live.vscodeWorkbench ? { vscodeWorkbench: live.vscodeWorkbench } : {}),
    ...(live.remoteHost !== undefined ? { remoteHost: live.remoteHost ?? undefined } : {}),
  };
};

export const desktop = (): MiniCodeDesktop | undefined =>
  typeof window !== "undefined" ? window.__MINICODE_RUNTIME__?.desktop : undefined;

export const subscribeRuntimeUpdates = (
  callback: (snapshot: RuntimeConfigSnapshot) => void,
): (() => void) => {
  let lastDedupKey = "";
  const emit = (raw: unknown) => {
    if (!raw || typeof raw !== "object") return;
    const snapshot = raw as RuntimeConfigSnapshot;
    const dedupKey = typeof snapshot.revision === "number" && Number.isFinite(snapshot.revision)
      ? `rev:${snapshot.revision}`
      : [
          snapshot.apiBaseUrl ?? "",
          snapshot.wsBaseUrl ?? "",
          snapshot.runtimeToken ?? "",
          snapshot.windowBindingToken ?? "",
          snapshot.remoteHost?.id ?? "",
        ].join("\0");
    if (dedupKey && dedupKey === lastDedupKey) return;
    lastDedupKey = dedupKey;
    callback(snapshot);
  };
  const unsubscribeDesktop = desktop()?.onRuntimeUpdated?.((snapshot) => emit(snapshot));
  const onWindowEvent = (event: Event) => {
    emit((event as CustomEvent<RuntimeConfigSnapshot>).detail);
  };
  if (typeof window !== "undefined") {
    window.addEventListener("minicode:runtime-updated", onWindowEvent);
  }
  return () => {
    unsubscribeDesktop?.();
    if (typeof window !== "undefined") {
      window.removeEventListener("minicode:runtime-updated", onWindowEvent);
    }
  };
};
export const miniQuickChatDesktop = (): MiniQuickChatDesktop | undefined =>
  runtime()?.windowKind === "mini-quick-chat" ? runtime()!.desktop as unknown as MiniQuickChatDesktop : undefined;
export const getDesktopPreferences = () => desktop()!.preferences.get();
export const getDesktopPreferenceTargets = () => desktop()!.preferences.getTargets();
export const setDesktopPreferences = (patch: DesktopPreferencesPatch) => desktop()!.preferences.set(patch);

export function desktopNotificationConversationVisible(conversationId: string, activeConversationId: string | null, settingsOpen: boolean, switchingConversationId: string | null): boolean {
  if (document.visibilityState !== "visible" || settingsOpen || switchingConversationId || conversationId !== activeConversationId) return false;
  const pane = document.querySelector<HTMLElement>(".chat-pane");
  for (let node = pane; node; node = node.parentElement) {
    const style = getComputedStyle(node);
    if (node.hidden || style.display === "none" || style.visibility === "hidden") return false;
  }
  return pane !== null;
}
export const onDesktopPreferencesChanged = (callback: (preferences: DesktopPreferences) => void) => desktop()!.preferences.onChanged(callback);
export const browserHistorySearch = async (query: { text?: string; source?: "all" | "agent" | "other" }) => desktop()!.browser.history(query);
export const browserHistoryRemove = async (ids: string[]) => desktop()!.browser.removeHistory(ids);
export const browserBookmarkLibraryGet = async (): Promise<BrowserBookmarkLibrary | null> => {
  const api = desktop()?.browser;
  if (typeof api?.bookmarkLibrary !== "function") return null;
  return (await api.bookmarkLibrary()) ?? null;
};
export const browserBookmarkLibraryAction = async (action: BrowserBookmarkLibraryAction): Promise<BrowserBookmarkActionResult> => {
  const api = desktop()?.browser;
  if (typeof api?.bookmarkAction !== "function") return { ok: false, reason: "storage-unavailable" };
  try { return await api.bookmarkAction(action); }
  catch { return { ok: false, reason: "storage-unavailable" }; }
};
export const onDesktopBrowserBookmarkLibraryChanged = (callback: (library: BrowserBookmarkLibrary | null) => void): (() => void) => {
  const api = desktop()?.browser;
  return typeof api?.onBookmarkLibraryChanged === "function" ? api.onBookmarkLibraryChanged(callback) : () => {};
};
export const browserBookmarksList = async (query?: { text?: string; folder?: string }): Promise<BrowserBookmark[]> => {
  const api = desktop();
  if (typeof api?.browser?.bookmarks === "function") {
    return (await api.browser.bookmarks(query)) ?? [];
  }
  if (typeof api?.browserProfileImport?.listBookmarks === "function") {
    return (await api.browserProfileImport.listBookmarks()) ?? [];
  }
  return [];
};
export const browserBookmarkAdd = async (payload: { title: string; url: string; folder?: string }): Promise<BrowserBookmark | null> => {
  const api = desktop()?.browser;
  if (typeof api?.addBookmark !== "function") return null;
  return (await api.addBookmark(payload)) ?? null;
};
export const browserBookmarkUpdate = async (
  id: string,
  patch: { title?: string; url?: string; folder?: string; source?: string },
): Promise<BrowserBookmark | null> => {
  const api = desktop()?.browser;
  if (typeof api?.updateBookmark !== "function") return null;
  return (await api.updateBookmark(id, patch)) ?? null;
};
export const browserBookmarksRemove = async (ids: string[]): Promise<boolean> => {
  const api = desktop()?.browser;
  if (typeof api?.removeBookmarks !== "function") return false;
  return Boolean(await api.removeBookmarks(ids));
};
export const browserBookmarksImport = async (
  items: Array<{ id?: string; title?: string; url: string; folder?: string; addedAt?: number; createdAt?: number; source?: string }>,
  options?: { source?: string },
): Promise<{ imported: number; skippedExisting: number; skippedInvalid: number; total: number; bookmarks?: BrowserBookmark[] } | null> => {
  const api = desktop()?.browser;
  if (typeof api?.importBookmarks !== "function") return null;
  return (await api.importBookmarks(items, options)) ?? null;
};
export const browserBookmarksClear = async (): Promise<boolean> => {
  const api = desktop()?.browser;
  if (typeof api?.clearBookmarks !== "function") return false;
  return Boolean(await api.clearBookmarks());
};
export const onDesktopBrowserBookmarksChanged = (
  callback: (items: BrowserBookmark[]) => void,
): (() => void) => {
  const api = desktop()?.browser;
  if (typeof api?.onBookmarksChanged !== "function") return () => {};
  return api.onBookmarksChanged(callback);
};
export const embeddedBrowserGetBrowsingDataSummary = (timeRange?: BrowserDataTimeRange) => desktop()?.embeddedBrowser?.getBrowsingDataSummary?.(timeRange);
export const embeddedBrowserClearBrowsingData = (request?: BrowserClearDataRequest) => desktop()!.embeddedBrowser.clearBrowsingData(request);
export const embeddedBrowserCapture = (payload: BrowserCaptureRequest) => desktop()!.embeddedBrowser.capture(payload);

export const isDesktop = (): boolean =>
  Boolean(desktop()?.platformInfo?.isDesktop);

// --- Directory picker ---

export const pickDirectory = async (): Promise<string | null> => {
  if (runtime()?.remoteHost) {
    const { showRemoteDirectoryPicker } = await import("../overlays/RemoteDirectoryPicker");
    return showRemoteDirectoryPicker({ initialDirectoryPath: runtime()!.remoteHost!.home,
      platform: runtime()!.remoteHost!.platform, listDirectory: remoteDirectoryEntries });
  }
  return (await desktop()?.pickDirectory()) ?? null;
};

export const remoteDirectoryEntries = async (directoryPath: string | null, directoriesOnly = true): Promise<RemoteDirectoryEntries> => {
  const result = await desktop()!.workspaceDirectoryEntries(directoryPath, directoriesOnly);
  result.entries.sort((left, right) => left.type !== right.type ? (left.type === "directory" ? -1 : 1)
    : left.name.startsWith(".") !== right.name.startsWith(".") ? (left.name.startsWith(".") ? 1 : -1)
    : left.name.localeCompare(right.name));
  return result;
};

export const pickProjectSourceFolders = async (options?: { allowMultiple?: boolean }): Promise<string[]> =>
  (await desktop()?.projectSources?.pick(options)) ?? [];

export const droppedProjectSourceFolders = async (files: File[]): Promise<string[]> =>
  (await desktop()?.projectSources?.dropped(files)) ?? [];

export const clearProjectSourceFolders = (): void => {
  void desktop()?.projectSources?.clear().catch(() => undefined);
};

export const pickWorkspaceDirectory = async (): Promise<string | null> => {
  if (runtime()?.remoteHost) {
    const path = await pickDirectory();
    return path ? await desktop()!.trustWorkspace(path) : null;
  }
  return (await desktop()?.pickWorkspaceDirectory()) ?? null;
};

export const trustWorkspace = async (path: string, options?: { consent?: boolean }): Promise<string | null> =>
  (await desktop()?.trustWorkspace(path, options)) ?? null;

// --- Filesystem ---

export const fsReadFileInfo = async (path: string, options?: { encoding?: string; autoGuessEncoding?: boolean }): Promise<FsFileResponse | null> => {
  const root = workspaceViewRoot();
  const owner = registeredSettingsEditorOwner(path, root) ?? workspaceRequestOwner();
  if (owner || workspaceHasConversation()) {
    const { readWorkspaceFile } = await import("../protocol/workspace");
    return options?.encoding ? await readWorkspaceFile(workspaceRequestPath(path, root), root, undefined, owner, options.encoding)
      : await readWorkspaceFile(workspaceRequestPath(path, root), root, undefined, owner);
  }
  const fs = desktop()?.fs;
  if (!fs) return null;
  return options ? await fs.readFile(path, options) : await fs.readFile(path);
};

const normalizeFsEntry = (entry: unknown): FsEntry | null => {
  if (!entry || typeof entry !== "object") return null;
  const value = entry as Record<string, unknown>;
  const path = typeof value.path === "string" ? value.path : "";
  const name = typeof value.name === "string"
    ? value.name
    : path.split(/[/\\]/).filter(Boolean).pop() ?? path;
  if (!path && !name) return null;
  return {
    name,
    path,
    isDirectory: Boolean(value.isDirectory ?? value.is_dir),
    ...(typeof (value.hasChildren ?? value.has_children) === "boolean"
      ? { hasChildren: Boolean(value.hasChildren ?? value.has_children) }
      : {}),
    sizeBytes: typeof value.sizeBytes === "number"
      ? value.sizeBytes
      : typeof value.size_bytes === "number"
        ? value.size_bytes
        : typeof value.size === "number"
          ? value.size
          : undefined,
    modifiedAt: typeof value.modifiedAt === "string"
      ? value.modifiedAt
      : typeof value.modified_at === "string"
        ? value.modified_at
        : typeof value.modified === "number"
          ? new Date(value.modified).toISOString()
          : undefined,
  };
};

const normalizeFsListTreeResult = (path: string, payload: unknown): FsListTreeResult => {
  if (Array.isArray(payload)) {
    return {
      workspaceRoot: path,
      requestedPath: path,
      entries: payload.map(normalizeFsEntry).filter((entry): entry is FsEntry => entry != null),
    };
  }
  const value = payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
  const rawEntries = Array.isArray(value.entries) ? value.entries : [];
  return {
    workspaceRoot: typeof value.workspaceRoot === "string"
      ? value.workspaceRoot
      : typeof value.workspace_root === "string"
        ? value.workspace_root
        : path,
    requestedPath: typeof value.requestedPath === "string"
      ? value.requestedPath
      : typeof value.requested_path === "string"
        ? value.requested_path
        : path,
    entries: rawEntries.map(normalizeFsEntry).filter((entry): entry is FsEntry => entry != null),
  };
};

const joinWorkspaceEntryPath = (root: string, relativePath: string, pathUri?: string): string => {
  if (root.startsWith("file:")) {
    if (pathUri && pathUri.startsWith("file:")) return pathUri;
    const base = /^file:\/\/\/?$/.test(root) ? "file:///" : root.replace(/\/+$/, "");
    const sep = base.endsWith("/") ? "" : "/";
    const encodedRelative = relativePath
      .replaceAll("\\", "/")
      .replace(/^\/+/, "")
      .split("/")
      .filter(Boolean)
      .map((segment) => encodeURIComponent(segment))
      .join("/");
    return encodedRelative ? `${base}${sep}${encodedRelative}` : base;
  }
  const cleanRel = relativePath.replace(/^[/\\]+/, "");
  return cleanRel ? `${root.replace(/[/\\]+$/, "")}/${cleanRel}` : root;
};

export const fsListTreeResult = async (path: string): Promise<FsListTreeResult> => {
  // A filesystem permission/missing-root failure must reach FileTree's error
  // state. Returning an empty tree turns "access denied" into a false empty
  // workspace and prevents the user from retrying the real operation.
  const owner = workspaceRequestOwner(), root = workspaceViewRoot();
  if (owner || workspaceHasConversation()) {
    const { listWorkspaceTree } = await import("../protocol/workspace");
    const tree = await listWorkspaceTree(root, workspaceRequestPath(path, root), owner);
    return { workspaceRoot: root, requestedPath: path, entries: (tree?.children ?? []).map(entry => ({
      name: entry.name, path: joinWorkspaceEntryPath(root, entry.path, entry.path_uri),
      isDirectory: entry.is_dir,
      ...(typeof entry.has_children === "boolean" ? { hasChildren: entry.has_children } : {}),
      sizeBytes: entry.size_bytes ?? undefined, modifiedAt: entry.modified_at,
    })) };
  }
  return normalizeFsListTreeResult(path, await desktop()?.fs.listTree(path));
};

export const fsListTree = async (path: string): Promise<FsEntry[]> =>
  (await fsListTreeResult(path)).entries;

export const fsSearchFiles = async (
  rootPath: string,
  query: string,
  limit = 20,
  kind: "file" | "folder" | "all" = "file",
  signal?: AbortSignal,
): Promise<FsSearchResult[]> => {
  const owner = workspaceRequestOwner();
  if (owner || workspaceHasConversation()) {
    const { searchWorkspaceFiles } = await import("../protocol/workspace");
    return await searchWorkspaceFiles(rootPath, query, limit, kind, owner, signal);
  }
  const fs = desktop()?.fs;
  const result = fs?.searchFilesByKind
    ? await fs.searchFilesByKind(rootPath, query, limit, kind)
    : await fs?.searchFiles(rootPath, query, limit);
  return normalizeFsSearchResult(result);
};

const normalizeFsSearchResult = (payload: unknown): FsSearchResult[] => {
  const payloadObj = payload && typeof payload === "object" ? payload as Record<string, unknown> : null;
  const raw = Array.isArray(payload)
    ? payload
    : payloadObj && Array.isArray(payloadObj.results)
      ? payloadObj.results as unknown[]
      : [];
  const normalized = raw
    .map((item): FsSearchResult | null => {
      if (!item || typeof item !== "object") return null;
      const value = item as Record<string, unknown>;
      const path = typeof value.path === "string" ? value.path : "";
      if (!path) return null;
      const name = typeof value.name === "string"
        ? value.name
        : path.split(/[/\\]/).filter(Boolean).pop() ?? path;
      const result: FsSearchResult = {
        path,
        name,
        kind: value.kind === "folder" || value.isDirectory === true || value.is_dir === true ? "folder" as const : "file" as const,
      };
      if (typeof value.score === "number") result.score = value.score;
      return result;
    })
    .filter((item): item is FsSearchResult => item != null);
  if (typeof payloadObj?.empty_reason === "string") setWorkspaceSearchEmptyReason(normalized, payloadObj.empty_reason);
  return normalized;
};

export const fsPrepareDrag = (filePath: string) => desktop()?.fs?.prepareDrag?.(filePath) ?? Promise.resolve(false);
export const fsStartDrag = (filePath: string) => Boolean(desktop()?.fs?.startDrag?.(filePath));
export const fsStartLinkDrag = (payload: { url: string; title?: string; html?: string }) =>
  Boolean(desktop()?.fs?.startLinkDrag?.(payload));
export const fsReadDraggedImage = (url: string) => desktop()?.fs?.readDraggedImage?.(url) ?? null;

// --- PTY ---

const normalizePtySession = (session: unknown, fallbackCwd = ""): PtySession | null => {
  if (!session || typeof session !== "object") return null;
  const value = session as Record<string, unknown>;
  const sessionId = typeof value.sessionId === "string"
    ? value.sessionId
    : typeof value.session_id === "string"
      ? value.session_id
      : "";
  if (!sessionId) return null;
  const output = typeof value.output === "string" ? value.output : undefined;
  const outputChars = typeof value.outputChars === "number"
    ? value.outputChars
    : typeof value.output_chars === "number"
      ? value.output_chars
      : undefined;
  const totalOutputChars = typeof value.totalOutputChars === "number"
    ? value.totalOutputChars
    : typeof value.total_output_chars === "number"
      ? value.total_output_chars
      : undefined;
  const outputStartCursor = typeof value.outputStartCursor === "number"
    ? value.outputStartCursor
    : typeof value.output_start_cursor === "number"
      ? value.output_start_cursor
      : undefined;
  const outputEndCursor = typeof value.outputEndCursor === "number"
    ? value.outputEndCursor
    : typeof value.output_end_cursor === "number"
      ? value.output_end_cursor
      : undefined;
  const isAlive = typeof value.isAlive === "boolean"
    ? value.isAlive
    : typeof value.is_alive === "boolean"
      ? value.is_alive
      : undefined;
  const exitCode = value.exitCode === null || typeof value.exitCode === "number"
    ? value.exitCode
    : value.exit_code === null || typeof value.exit_code === "number"
      ? value.exit_code
      : undefined;
  const exitSignal = value.exitSignal !== undefined ? value.exitSignal : value.exit_signal;
  const exitedAt = typeof value.exitedAt === "number"
    ? value.exitedAt
    : typeof value.exited_at === "number"
      ? value.exited_at
      : undefined;
  const conversationId = typeof value.conversationId === "string"
    ? value.conversationId.trim()
    : typeof value.conversation_id === "string"
      ? value.conversation_id.trim()
      : "";
  if (!conversationId) return null;
  return {
    sessionId,
    conversationId,
    pid: typeof value.pid === "number" ? value.pid : undefined,
    shell: typeof value.shell === "string" ? value.shell : "shell",
    cwd: typeof value.cwd === "string" ? value.cwd : fallbackCwd,
    ...(output !== undefined ? { output } : {}),
    ...(outputChars !== undefined ? { outputChars } : {}),
    ...(totalOutputChars !== undefined ? { totalOutputChars } : {}),
    ...(outputStartCursor !== undefined ? { outputStartCursor } : {}),
    ...(outputEndCursor !== undefined ? { outputEndCursor } : {}),
    ...(typeof value.truncated === "boolean" ? { truncated: value.truncated } : {}),
    ...(isAlive !== undefined ? { isAlive } : {}),
    ...(typeof value.closing === "boolean" ? { closing: value.closing } : {}),
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(typeof exitSignal === "number" || typeof exitSignal === "string" || exitSignal === null ? { exitSignal } : {}),
    ...(exitedAt !== undefined ? { exitedAt } : {}),
    terminalMode: "pty",
  };
};

export interface PtySpawnOptions {
  shellProfile?: string;
  shell?: string;
  hostId?: string;
  conversationTitle?: string;
}

export const ptySpawn = async (
  cwd: string | undefined,
  conversationId: string,
  options?: PtySpawnOptions,
): Promise<PtySession | null> => {
  const owner = conversationId.trim();
  if (!owner) return null;
  const pty = desktop()?.pty;
  if (!pty) return null;
  const raw = options !== undefined
    ? await pty.spawn(cwd, owner, options)
    : await pty.spawn(cwd, owner);
  const session = normalizePtySession(raw, cwd ?? "");
  return session?.conversationId === owner ? session : null;
};
export const ptyWrite = (sessionId: string, data: string, conversationId: string) => desktop()?.pty.write(sessionId, data, conversationId);
export const ptyResize = (sessionId: string, cols: number, rows: number, conversationId: string) => desktop()?.pty.resize(sessionId, cols, rows, conversationId);
export const ptyKill = (sessionId: string, conversationId: string) => desktop()?.pty.kill(sessionId, conversationId);
export const ptyRestart = async (
  sessionId: string,
  conversationId: string,
  options?: { cwd?: string },
): Promise<PtySession | null> => {
  const owner = conversationId.trim();
  if (!owner) return null;
  const pty = desktop()?.pty;
  if (!pty) return null;
  const raw = options !== undefined
    ? await pty.restart(sessionId, owner, options)
    : await pty.restart(sessionId, owner);
  const session = normalizePtySession(raw, options?.cwd ?? "");
  return session?.conversationId === owner ? session : null;
};
export const ptyKillConversation = (conversationId: string, preserveHistory = false) => desktop()?.pty.killConversation(conversationId, preserveHistory);
export const ptyAckExit = (sessionId: string, conversationId: string) => desktop()?.pty.ackExit(sessionId, conversationId);
export const ptyList = async (conversationId: string): Promise<PtySession[]> => {
  const owner = conversationId.trim();
  if (!owner) return [];
  const pty = desktop()?.pty;
  if (!pty) return [];
  const sessions = await pty.list(owner);
  return (sessions ?? [])
    .map((session) => normalizePtySession(session))
    .filter((session): session is PtySession => session?.conversationId === owner);
};
export const ptySnapshot = async (sessionId: string, conversationId: string, maxChars = 80_000): Promise<PtySession | null> => {
  const owner = conversationId.trim();
  if (!owner) return null;
  const session = normalizePtySession(await desktop()?.pty.snapshot(sessionId, maxChars, owner));
  return session?.conversationId === owner ? session : null;
};
export const ptyClear = async (
  sessionId: string,
  conversationId: string,
): Promise<{ cleared: boolean; outputCursor: number }> => {
  const owner = conversationId.trim();
  if (!owner) return { cleared: false, outputCursor: 0 };
  const result = await desktop()?.pty.clear(sessionId, owner);
  return {
    cleared: result?.cleared === true,
    outputCursor: Number.isFinite(result?.outputCursor) ? Number(result?.outputCursor) : 0,
  };
};

// --- Shell / OS ---

/**
 * Browser mode is a supported deployment (`connectionPresentation` renders
 * 浏览器预览模式), and there is no OS shell to hand a path to. Returning
 * `undefined` made every "open with the default app" / "reveal in the file
 * manager" action a dead click: nothing happened and nothing said why. Report it
 * once here so no call site — present or future — can swallow it.
 */
const requireDesktopShell = (action: string): boolean => {
  if (isDesktop()) return true;
  pushToast(`${action}需要桌面版 MiniCode，浏览器预览模式下不可用。`, "warning", 4000);
  return false;
};

export const openExternal = (target: string) => desktop()?.openExternal(target);
export const focusDesktopWindow = async (): Promise<boolean> => {
  try {
    if (!isDesktop()) {
      if (typeof window !== "undefined" && typeof window.focus === "function") window.focus();
      return true;
    }
    return Boolean(await desktop()?.windowControls?.focus?.());
  } catch {
    return false;
  }
};
export const openPath = (target: string) => {
  if (!requireDesktopShell("使用默认应用打开文件")) return undefined;
  return desktop()?.openPath(target);
};
export const revealPath = (target: string) => {
  if (!requireDesktopShell("在文件管理器中显示")) return undefined;
  return desktop()?.revealPath(target);
};

export const revealRegisteredSkill = (request: { path: string; workspaceRoot: string }) => {
  if (!requireDesktopShell("在文件管理器中显示")) return undefined;
  return desktop()!.skills.reveal(request);
};
export const openManagedSettingsTarget = (request: ManagedSettingsTarget) => {
  if (!requireDesktopShell("打开配置和应用数据")) return undefined;
  const owner = request.kind === "config" || request.kind === "hook" ? workspaceViewRoot() : request.workspaceRoot ?? workspaceViewRoot();
  const sameHost = (request.kind !== "config" && request.kind !== "hook")
    || (request.hostId ?? runtime()?.remoteHost?.id ?? "local") === (runtime()?.remoteHost?.id ?? "local");
  return (async () => {
    const { useAppStore } = await import("../stores");
    const { getWebSocket } = await import("../hooks/useWebSocket");
    const sessionId = getWebSocket()?.sessionId;
    const capturedRequest = request.kind === "config"
      ? sameHost ? { ...request, editorWorkspaceRoot: owner, sessionId, conversationId: useAppStore.getState().conversationId ?? "" }
        : { kind: "config" as const, hostId: request.hostId, workspaceRoot: null, scopeId: request.scopeId }
      : request.kind === "hook"
        ? sameHost ? { ...request, editorWorkspaceRoot: owner, sessionId, conversationId: useAppStore.getState().conversationId ?? "" }
          : { kind: "hook" as const, hookKey: request.hookKey, hostId: request.hostId }
        : request.kind === "import-item" ? { ...request, sessionId, conversationId: useAppStore.getState().conversationId ?? "" } : request;
    const result = await desktop()!.settings.openTarget(capturedRequest);
    if (result === true) return true as const;
    const state = useAppStore.getState();
    if (!workspaceRootsEqual(state.workingDirectory, owner)) {
      const { translateApp } = await import("../i18n");
      throw new Error(translateApp("工作区已切换，请返回原工作区后打开配置文件。"));
    }
    const registeredOwner: WorkspaceRequestOwner | undefined = sessionId
      ? { session_id: sessionId, conversation_id: "" }
      : undefined;
    if (registeredOwner) {
      registeredSettingsEditorRoutes.set(registeredSettingsEditorKey(result.path, owner), registeredOwner);
    }
    state.openEditorFile(result.path, undefined, {
      exact: true,
      preview: false,
      retryOnError: true,
      ...(registeredOwner ? { workspaceOwner: registeredOwner } : {}),
    });
    if (useAppStore.getState().settingsOpen) useAppStore.setState({ settingsOpen: false });
    return true as const;
  })();
};
export const exportDiagnostics = () => desktop()?.diagnostics.export();
export const browserDiscover = async (endpoint?: string): Promise<BrowserDiscoveryResult | null> => {
  try {
    return (await desktop()?.browser.discover(endpoint)) ?? null;
  } catch {
    return null;
  }
};
export const browserCaptureScreenshot = async (
  endpoint: string | undefined,
  targetId: string,
): Promise<BrowserScreenshotResult | null> => {
  try {
    return (await desktop()?.browser.captureScreenshot(endpoint, targetId)) ?? null;
  } catch {
    return null;
  }
};

export const browserNavigate = async (
  endpoint: string | undefined,
  targetId: string,
  url: string,
): Promise<BrowserActionResult | null> => {
  try {
    return (await desktop()?.browser.navigate(endpoint, targetId, url)) ?? null;
  } catch {
    return null;
  }
};

export const browserClick = async (
  endpoint: string | undefined,
  targetId: string,
  selector: string,
): Promise<BrowserActionResult | null> => {
  try {
    return (await desktop()?.browser.click(endpoint, targetId, selector)) ?? null;
  } catch {
    return null;
  }
};

export const browserType = async (
  endpoint: string | undefined,
  targetId: string,
  selector: string,
  text: string,
): Promise<BrowserActionResult | null> => {
  try {
    return (await desktop()?.browser.type(endpoint, targetId, selector, text)) ?? null;
  } catch {
    return null;
  }
};

export const embeddedBrowserCreate = (conversationId: string, id: string, url: string) =>
  desktop()?.embeddedBrowser.create({ id, url, conversationId });
export const embeddedBrowserList = (conversationId: string) =>
  desktop()?.embeddedBrowser.list({ conversationId });
export const embeddedBrowserActivate = (conversationId: string, id: string) =>
  desktop()?.embeddedBrowser.activate({ id, conversationId });
export const embeddedBrowserSetBounds = (bounds: EmbeddedBrowserBounds) =>
  desktop()?.embeddedBrowser.setBounds(bounds);
export const embeddedBrowserNavigate = (conversationId: string, id: string, url: string, options?: { automaticRestore: true }) =>
  desktop()?.embeddedBrowser.navigate({ id, url, conversationId, ...options });
export const embeddedBrowserCloneTab = (conversationId: string, id: string, navigation: "back" | "forward", active: boolean) =>
  desktop()?.embeddedBrowser.cloneTab({ id, conversationId, navigation, active }) ?? Promise.resolve(false);
export const embeddedBrowserGetNavigationHistory = (conversationId: string, id: string, direction: "back" | "forward") =>
  desktop()?.embeddedBrowser.getNavigationHistory({ id, conversationId, direction }) ?? Promise.resolve([]);
export const embeddedBrowserGoToHistoryEntry = (conversationId: string, id: string, entryId: string) =>
  desktop()?.embeddedBrowser.goToHistoryEntry({ id, conversationId, entryId }) ?? Promise.resolve(false);
export const embeddedBrowserOpenLocalHtml = (conversationId: string, id: string, url: string): Promise<boolean> =>
  desktop()?.embeddedBrowser.openLocalHtml?.({ id, conversationId, url }) ?? Promise.resolve(false);
export const embeddedBrowserRunAction = (
  conversationId: string,
  id: string,
  action: "back" | "forward" | "reload" | "stop" | "focus",
  ignoreCache = false,
) => desktop()?.embeddedBrowser.runAction({ id, action, conversationId, ...(ignoreCache ? { ignoreCache } : {}) });
export const embeddedBrowserInspect = (conversationId: string, id: string, kind: BrowserInspectionKind, annotation?: BrowserAnnotationRequest) =>
  desktop()?.embeddedBrowser.inspect({ id, kind, conversationId, ...(annotation && { annotation }) });
export const embeddedBrowserGetSettings = (url: string) => desktop()?.embeddedBrowser.getSettings({ url });
export const embeddedBrowserFileUrl = (path: string) => desktop()!.embeddedBrowser.fileUrl(path);
export const onEmbeddedBrowserSettingsChanged = (callback: (settings: EmbeddedBrowserSettingsSnapshot) => void) =>
  desktop()?.embeddedBrowser?.onSettingsChanged?.(callback);
export const embeddedBrowserSetSettings = (payload: EmbeddedBrowserSettingsPatch) => desktop()?.embeddedBrowser.setSettings(payload);
export const embeddedBrowserValidateUseOrigin = (origin: string) => desktop()?.embeddedBrowser.validateBrowserUseOrigin(origin);
export const embeddedBrowserClearSiteData = (conversationId: string, id: string) =>
  desktop()?.embeddedBrowser.clearSiteData({ id, conversationId });
export const embeddedBrowserClose = (conversationId: string, id: string) =>
  desktop()?.embeddedBrowser.close({ id, conversationId });
export const embeddedBrowserCloseConversation = (conversationId: string) =>
  desktop()?.embeddedBrowser.closeConversation(conversationId);
export const onEmbeddedBrowserTeardownRequest = (callback: (payload: BrowserTeardownRequestPayload) => void) =>
  desktop()?.embeddedBrowser?.onTeardownRequest?.(callback);
export const onEmbeddedBrowserEvent = (callback: (payload: EmbeddedBrowserState) => void) =>
  desktop()?.embeddedBrowser.onEvent(callback);

// --- Environment ---

export const envDetect = async (): Promise<DesktopEnvInfo | null> => {
  try {
    const info = await desktop()?.env.detect();
    if (!info) return null;
    return {
      git: Boolean(info.git),
      python: Boolean(info.python),
      node: Boolean(info.node),
      docker: Boolean(info.docker),
      ollama: Boolean(info.ollama),
      home: typeof info.home === "string" ? info.home : "",
    };
  } catch {
    return null;
  }
};
