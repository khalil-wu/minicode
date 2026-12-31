import { isNativeWebSearchDetails } from "../protocol/native-web-search";
import type {
  AppStore,
  ChatMessage,
  ContentBlock,
  EditorTab,
  PanelSlot,
  PendingToolCallResume,
  ThinkingContentBlock,
  UISlice,
  WorkspaceSlice,
  ResolvedTheme,
} from "./types";
import { isMcpToolSource } from "../protocol/mcp-tool-source";
import { isMcpToolResult } from "../protocol/mcp-tool-result";
import { clamp } from "../lib/clamp";
import { isMacDesktop } from "../desktop/platform";
import { desktop } from "../desktop/runtime";
import { applyAppearanceColors, emptyAppearanceColors } from "../lib/appearance-colors";
import { emptyAppearanceThemes } from "../lib/appearance-themes";
import { APPEARANCE_STORAGE_KEYS, readAppearanceStorage } from "../lib/appearance-storage";
import { rightPanelWidthRatio } from "../shell/right-panel-width";
import { clampTextScale } from "../lib/text-scale";
import { safeJsonParse } from "../lib/safe-parse";
import { pushToast } from "../overlays/ToastContainer";
import { cachedEditorDrafts, cachedEditorWorkspaceIndex, loadEditorDrafts, persistEditorDrafts, type EditorWorkspaceIndex } from "./editor-drafts";
import { nativeTextFileWorkingCopies } from "./native-text-file-working-copies";
import { editorTabHasChanges } from "../lib/editor-encoding";
import { canClaimLegacyEditorDrafts, draftWindowOwnerId, windowDraftWorkspaceKey } from "./draft-window-owner";
import { getContentBlocks, getThinkingFromMessage, getToolCallsFromMessage } from "../lib/content-blocks";
import { cacheConversationTranscript } from "./conversation-transcript-cache";
import { promptCacheEffectivePromptTokens, promptCacheOrdinaryInputTokens } from "../chat/cache-usage";
import {
  isTerminalToolCallStatus,
  type ToolCallRecord,
} from "../lib/tool-call-reducer";
import type { ShortcutBindings } from "../lib/keyboard-shortcuts";
import { resolveShortcutKeymap, shortcutKeymapFromSavedBindings, type ShortcutKeymap } from "../lib/shortcut-keymap";
import {
  normalizeWorkspacePath,
  normalizeWorkspaceRoot,
  workspaceFilePathComparisonKey,
  workspacePathWithin,
  workspacePathsEqual,
} from "../lib/workspace-path";

// ── LocalStorage keys ──────────────────────────────────────────────

export const LS = {
  theme: APPEARANCE_STORAGE_KEYS.mode,
  // Retained names identify the authored settings migrated by appearance-storage.
  appearanceColors: APPEARANCE_STORAGE_KEYS.legacyColors,
  appearanceThemes: APPEARANCE_STORAGE_KEYS.legacyThemes,
  appearanceLight: APPEARANCE_STORAGE_KEYS.light,
  appearanceDark: APPEARANCE_STORAGE_KEYS.dark,
  textScale: "minicode.textScale",
  codeTextScale: "minicode.codeTextScale",
  codeFontBase: "minicode.codeFontBase",
  reducedMotion: "minicode.reducedMotion",
  highContrast: "minicode.appearanceHighContrast",
  pointerCursors: "minicode.usePointerCursors",
  diffMarkerStyle: "minicode.appearanceDiffMarkerStyle",
  viewMode: "minicode.activity.viewMode",
  sendShortcut: "minicode.composer.sendShortcut",
  followUpBehavior: "minicode.composer.followUpBehavior",
  shortcutBindings: "minicode.keyboard.bindings",
  layout: {
    leftWidth: "minicode.layout.left-width",
    leftExpandedWidth: "minicode.layout.left-expanded-width",
    rightWidth: "minicode.layout.right-width",
    rightWidthRatio: "minicode.layout.right-width-ratio:v3",
    rightOpen: "minicode.layout.right-open",
    dockHeight: "minicode.layout.dock-height",
    dockCollapsed: "minicode.layout.dock-collapsed",
    dockTab: "minicode.layout.dock-tab",
    panelSlots: "minicode.layout.panel-slots",
    workbench: "minicode.layout.workbench",
  },
  permissionMode: "minicode.composer.permissionMode",
  agentMode: "minicode.composer.agentMode",
  remoteImagePolicy: "minicode.markdown.remoteImagePolicy",
  conversation: {
    get activeId() {
      const owner = window.__MINICODE_RUNTIME__?.windowOwnerId;
      return !owner || owner === "primary" ? "minicode.conversation.active-id" : `minicode.conversation.active-id:${owner}`;
    },
  },
  editorTabs: "minicode.editor.tabs",
  editorDrafts: "minicode.editor.drafts",
  editorLocation: "minicode.editor.location",
  editorView: "minicode.editor.view",
  editorReviewKept: "minicode.editor.review-kept",
};

export const DEFAULT_WORKSPACE_KEY = "__default__";
export const LEFT_SIDEBAR_DEFAULT_WIDTH = 260;
export const LEFT_SIDEBAR_MIN_WIDTH = 240;
export const LEFT_SIDEBAR_RAIL_MIN_WIDTH = 240;
export const LEFT_SIDEBAR_MAX_WIDTH = 520;
export const clampDockHeight = (height: number) => clamp(180, 520, height);
// The desktop shell reserves 240px for content. A collapsed panel keeps its saved width.
export const visibleLeftSidebarWidth = (width: number, shellWidth: number, minimumWidth = LEFT_SIDEBAR_MIN_WIDTH) => width === 0 ? 0
  : Math.max(minimumWidth, Math.min(width, LEFT_SIDEBAR_MAX_WIDTH, shellWidth - 240));
export const RIGHT_SIDEBAR_DEFAULT_WIDTH = 600;
export const COMPACT_WORKBENCH_MAX_WIDTH = 1199;

export const isCompactWorkbenchViewport = () => (
  typeof window !== "undefined" && window.innerWidth <= (isMacDesktop() ? 840 : COMPACT_WORKBENCH_MAX_WIDTH)
);

// ── LocalStorage read/write ────────────────────────────────────────

export const readLS = (key: string): string | null => {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
};

export const tryWriteLS = (key: string, value: string): { ok: true } | { ok: false; error: unknown } => {
  try {
    localStorage.setItem(key, value);
    return { ok: true };
  } catch (error) {
    return { ok: false, error };
  }
};

export const writeLS = (key: string, value: string): boolean => tryWriteLS(key, value).ok;

export const removeLS = (key: string): boolean => {
  try {
    localStorage.removeItem(key);
    return true;
  } catch {
    return false;
  }
};

// ── Theme & text scale ─────────────────────────────────────────────

export const resolveTheme = (mode: UISlice["themeMode"]): ResolvedTheme => {
  let resolved: ResolvedTheme = "dark";
  if (mode === "light") resolved = "light";
  else if (mode === "dark") resolved = "dark";
  else {
    const mediaQuery = typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-color-scheme: light)")
      : null;
    resolved = mediaQuery?.matches ? "light" : "dark";
  }
  return resolved;
};

// Store-only tools run without a renderer. Persistence belongs to the window.
export const initialAppearanceState = () => {
  if (typeof window === "undefined") {
    return { appearanceColors: emptyAppearanceColors(), appearanceThemes: emptyAppearanceThemes() };
  }
  try {
    return readAppearanceStorage();
  } catch {
    return { appearanceColors: emptyAppearanceColors(), appearanceThemes: emptyAppearanceThemes() };
  }
};

// Painting consumes renderer state; persistence initialization stays with its owner.
export const applyTheme = (mode: UISlice["themeMode"], appearance?: ReturnType<typeof readAppearanceStorage>): ResolvedTheme => {
  const resolved = resolveTheme(mode);
  if (typeof document !== "undefined") {
    document.documentElement.setAttribute("data-theme", resolved);
    if (appearance) applyAppearanceColors(resolved, appearance.appearanceColors, appearance.appearanceThemes);
  }
  return resolved;
};

const UI_TEXT_SIZE_BASE = 14;

/** Codex desktop F1Ti rounded text-token table (px bases at 14px UI default). */
const F1TI_TEXT_SIZE_BASES: ReadonlyArray<readonly [string, number]> = [
  ["--text-4xl", 72],
  ["--text-3xl", 48],
  ["--text-2xl", 36],
  ["--text-xl", 28],
  ["--text-lg", 16],
  ["--text-base", 14],
  ["--text-sm", 13],
  ["--text-xs", 12],
  ["--text-dynamic-isle-row", 14],
  ["--text-heading-lg", 24],
  ["--text-heading-app", 28],
  ["--text-heading-md", 20],
  ["--text-heading-sm", 18],
];

const setStylePropertiesIfChanged = (
  target: HTMLElement | null | undefined,
  entries: ReadonlyArray<readonly [string, string]>,
) => {
  if (!target) return;
  for (const [key, value] of entries) {
    if (target.style.getPropertyValue(key) !== value) {
      target.style.setProperty(key, value);
    }
  }
};

export const applyTextScale = (s: number) => {
  if (typeof document === "undefined") return;
  const scale = Number.isFinite(s) && s > 0 ? s : 1;
  const entries: Array<readonly [string, string]> = [
    ["--app-text-scale", String(scale)],
    // The stored scale can introduce floating-point noise; F1Ti preserves the base size itself.
    ["--font-ui-size", `${Number((UI_TEXT_SIZE_BASE * scale).toFixed(12))}px`],
    ...F1TI_TEXT_SIZE_BASES.map(([token, base]) => [token, `${Math.round(base * scale)}px`] as const),
  ];
  // Match Codex F1Ti: apply UI size & rounded tokens to root and body without altering html font-size (16px rem).
  setStylePropertiesIfChanged(document.documentElement, entries);
  setStylePropertiesIfChanged(document.body, entries);
};

export const applyCodeTextScale = (s: number, base = initialCodeFontBase()) => {
  if (typeof document === "undefined") return;
  const size = `${Number((base * s).toFixed(12))}px`;
  setStylePropertiesIfChanged(document.documentElement, [
    ["--code-text-scale", String(s)],
    ["--code-font-base", `${base}px`],
    ["--font-code-size", size],
    ["--code-font-size", size],
  ]);
};

export const applyReducedMotion = (reduced: boolean) => {
  document.documentElement.setAttribute("data-reduced-motion", reduced ? "true" : "false");
};
/** Codex 26.1218.102019 509236.6d399853fc.js writes `data-contrast=high|normal` on <html>. */
export const applyHighContrast = (enabled: boolean) => {
  document.documentElement.setAttribute("data-contrast", enabled ? "high" : "normal");
};
export const applyPointerCursors = (enabled: boolean) => {
  document.documentElement.setAttribute("data-pointer-cursors", String(enabled));
  for (const element of [document.documentElement, document.body]) {
    if (enabled) element.style.setProperty("--cursor-interaction", "pointer");
    else element.style.removeProperty("--cursor-interaction");
  }
};
export const applyDiffMarkerStyle = (style: "color" | "symbols") => document.documentElement.setAttribute("data-diff-marker-style", style);

export const initialViewMode = (): UISlice["viewMode"] => {
  const stored = readLS(LS.viewMode);
  return stored === "summary" || stored === "verbose" ? stored : "normal";
};

export const initialTheme = (): UISlice["themeMode"] => {
  const v = readLS(LS.theme);
  if (v === "dark" || v === "light" || v === "system") return v;
  return "system";
};

export const initialAppearanceColors = () => initialAppearanceState().appearanceColors;
export const initialAppearanceThemes = () => initialAppearanceState().appearanceThemes;

export const initialTextScale = (): number => {
  const v = parseFloat(readLS(LS.textScale) ?? "");
  return clampTextScale(Number.isFinite(v) ? v : 1.0);
};

// ── Panel helpers ──────────────────────────────────────────────────

export const normalizePanelSlots = (slots: PanelSlot[]): PanelSlot[] => {
  const visibleSlots = slots
    .filter((slot) => slot.kind !== "inspector")
    .map((slot) => slot.kind === "plan" ? { ...slot, kind: "tasks" as const, label: slot.label ?? "上下文" } : slot);
  if (visibleSlots.length === 0) return [{ id: "main-chat", kind: "chat", label: "Chat", size: 1, focused: true }];
  const hasFocused = visibleSlots.some((slot) => slot.focused);
  return visibleSlots.map((slot, index) => ({
    ...slot,
    size: Number.isFinite(slot.size) && slot.size! > 0 ? slot.size : 1,
    focused: hasFocused ? Boolean(slot.focused) : index === 0,
  }));
};

export const defaultPanelSlots = (): PanelSlot[] => [
  { id: "main-chat", kind: "chat", label: "Chat", size: 1, focused: true, maximized: false },
];

export const ensureCodePanelSlots = (slots: PanelSlot[]): PanelSlot[] => {
  const withoutMaximized = slots.map((slot) => ({ ...slot, maximized: false }));
  const codeSlots = withoutMaximized.filter((slot) => slot.kind === "chat" || slot.kind === "editor" || slot.kind === "file");
  const focusedSlotId = codeSlots.find((slot) => slot.focused)?.id;
  const chatSlot: PanelSlot = codeSlots.find((slot) => slot.kind === "chat") ?? {
    id: "main-chat",
    kind: "chat",
    label: "Chat",
    size: 1,
    focused: !focusedSlotId,
  };
  const editorSlot: PanelSlot = codeSlots.find((slot) => slot.kind === "editor") ?? {
    id: "main-editor",
    kind: "editor",
    label: "File",
    size: 1.4,
    focused: false,
  };
  const next: PanelSlot[] = [...codeSlots];
  if (!next.some(slot => slot.kind === "chat")) next.unshift(chatSlot);
  if (!next.some(slot => slot.kind === "editor")) next.push(editorSlot);
  return normalizePanelSlots(next.map((slot) => ({
    ...slot,
    label: slot.kind === "chat" ? (slot.label ?? "Chat") : (slot.label ?? "File"),
    focused: focusedSlotId ? slot.id === focusedSlotId : Boolean(slot.focused),
  })));
};

export const collapseLeftSidebarForCodeEntry = (
  state: Pick<AppStore, "appMode" | "leftSidebarWidth" | "leftSidebarExpandedWidth" | "compactPanel">,
): Partial<Pick<AppStore, "leftSidebarWidth" | "leftSidebarExpandedWidth" | "codeModeAutoCollapsedLeftSidebar" | "compactPanel">> => {
  if (state.appMode === "code") return {};
  const compactPatch: Pick<Partial<AppStore>, "compactPanel"> = state.compactPanel === "left" ? { compactPanel: null } : {};
  if (state.leftSidebarWidth > 0) {
    return {
      leftSidebarWidth: 0,
      leftSidebarExpandedWidth: state.leftSidebarWidth,
      codeModeAutoCollapsedLeftSidebar: true,
      ...compactPatch,
    };
  }
  return {
    codeModeAutoCollapsedLeftSidebar: false,
    ...compactPatch,
  };
};

export const persistPanelSlots = (slots: PanelSlot[]) => {
  writeLS(LS.layout.panelSlots, JSON.stringify(normalizePanelSlots(slots)));
};

// ── Layout initialization ──────────────────────────────────────────

export const loadInitialLayout = () => {
  const savedLeft = readLS(LS.layout.leftWidth);
  const legacyLeft = savedLeft === null ? undefined : Number(savedLeft);
  const savedExpanded = readLS(LS.layout.leftExpandedWidth);
  const legacyExpanded = savedExpanded === null ? undefined : Number(savedExpanded);
  const initialSidebar = desktop()?.preferences.initializeSidebarWidth?.(
    legacyLeft && legacyLeft > 0 ? legacyLeft : legacyExpanded,
  );
  if (initialSidebar?.error) console.error("Sidebar width migration failed", initialSidebar.error);
  const left = initialSidebar?.width ?? legacyLeft ?? LEFT_SIDEBAR_DEFAULT_WIDTH;
  const right = Number(readLS(LS.layout.rightWidth));
  const dock = parseInt(readLS(LS.layout.dockHeight) ?? "", 10);
  const rightOpenRaw = readLS(LS.layout.rightOpen);
  const collapsedRaw = readLS(LS.layout.dockCollapsed);
  const rightOpen = rightOpenRaw == null ? false : rightOpenRaw === "1";
  const collapsed = collapsedRaw == null ? true : collapsedRaw === "1";
  const tab = (readLS(LS.layout.dockTab) ?? "terminal") as WorkspaceSlice["activeBottomTab"];
  let slots: PanelSlot[] = defaultPanelSlots();
  try {
    const raw = readLS(LS.layout.panelSlots);
    if (raw) {
      const rawSlots = safeJsonParse<unknown>(raw, []);
      const parsed = (Array.isArray(rawSlots) ? rawSlots : [])
        .filter((slot): slot is Record<string, unknown> => Boolean(slot) && typeof slot === "object")
        .map((slot) =>
          slot.kind === "subagent"
            ? { ...slot, kind: "subagents", label: slot.label ?? "协作" }
            : slot.kind === "plan"
              ? { ...slot, kind: "tasks", label: slot.label ?? "上下文" }
              : slot,
        ) as unknown as PanelSlot[];
      if (Array.isArray(parsed) && parsed.length > 0) slots = parsed;
    }
  } catch {
    /* keep default */
  }
  const leftSidebarWidth = Number.isFinite(left)
    ? left <= 0
      ? 0
      : clamp(LEFT_SIDEBAR_MIN_WIDTH, LEFT_SIDEBAR_MAX_WIDTH, left)
    : LEFT_SIDEBAR_DEFAULT_WIDTH;
  const mainContentWidth = window.innerWidth - leftSidebarWidth;
  const hasStoredRight = Number.isFinite(right) && right > 0;
  const rightSidebarWidth = hasStoredRight ? right : RIGHT_SIDEBAR_DEFAULT_WIDTH;
  const storedRightRatioRaw = readLS(LS.layout.rightWidthRatio);
  const parsedRightRatio = storedRightRatioRaw !== null && storedRightRatioRaw.trim() !== ""
    ? Number(storedRightRatioRaw)
    : NaN;
  const rightSidebarWidthRatio = Number.isFinite(parsedRightRatio)
    ? clamp(0, 1, parsedRightRatio)
    : hasStoredRight
      ? rightPanelWidthRatio(rightSidebarWidth, mainContentWidth, isMacDesktop())
      : null;
  return {
    leftSidebarWidth,
    leftSidebarExpandedWidth: leftSidebarWidth || clamp(LEFT_SIDEBAR_MIN_WIDTH, LEFT_SIDEBAR_MAX_WIDTH,
      Number(readLS(LS.layout.leftExpandedWidth)) || LEFT_SIDEBAR_DEFAULT_WIDTH),
    rightSidebarWidth,
    rightSidebarWidthRatio,
    rightPanelOpen: rightOpen,
    dockHeight: clampDockHeight(Number.isFinite(dock) ? dock : 240),
    dockCollapsed: collapsed,
    activeBottomTab: tab,
    panelSlots: normalizePanelSlots(slots),
  };
};

// ── Right sidebar helpers ──────────────────────────────────────────

export const automaticRightPanelState = (
  state: AppStore,
  tab: UISlice["rightStackTab"],
): Partial<Pick<AppStore, "rightStackTab" | "rightPanelOpen" | "rightSidebarWidth" | "dockCollapsed">> => {
  if (state.rightStackTabLocked) return {};
  if (
    state.rightPanelOpen &&
    state.rightStackTab !== "preview" &&
    state.rightStackTab !== "tasks"
  ) {
    return {};
  }
  writeLS(LS.layout.rightOpen, "1");
  return {
    rightStackTab: tab,
    rightPanelOpen: true,
    dockCollapsed: state.dockCollapsed,
  };
};

// ── Editor tab helpers ─────────────────────────────────────────────

export const editorWorkspaceKey = (workspace: string | null | undefined): string => {
  const value = normalizeWorkspaceRoot(workspace);
  return value || DEFAULT_WORKSPACE_KEY;
};

const editorTabsStorageKey = (workspace: string | null | undefined): string =>
  `${LS.editorTabs}:${windowDraftWorkspaceKey(editorWorkspaceKey(workspace))}`;

const editorDraftsStorageKey = (workspace?: string | null): string => `${LS.editorDrafts}:${windowDraftWorkspaceKey(editorWorkspaceKey(workspace))}`;
const editorLocationStorageKey = (workspace?: string | null): string => `${LS.editorLocation}:${windowDraftWorkspaceKey(editorWorkspaceKey(workspace))}`;
const editorViewStorageKey = (workspace: string, path: string): string =>
  `${LS.editorView}:${JSON.stringify([draftWindowOwnerId(), editorWorkspaceKey(workspace), editorPathComparisonKey(path, workspace)])}`;
const legacyEditorViewStorageKey = (workspace: string, path: string): string =>
  `${LS.editorView}:${JSON.stringify([editorWorkspaceKey(workspace), editorPathComparisonKey(path, workspace)])}`;
const editorViewRecoveryKey = (workspace: string, path: string): string => {
  const owned = editorViewStorageKey(workspace, path);
  const owner = draftWindowOwnerId();
  const inherited = owner === "primary" || cachedEditorWorkspaceIndex(editorWorkspaceKey(workspace))?.legacyClaimOwnerId === owner;
  return readLS(owned) !== null || !inherited ? owned : legacyEditorViewStorageKey(workspace, path);
};

export interface EditorViewSnapshot { kind: "code" | "markdown"; state: unknown; }

export const loadEditorViewState = (workspace: string, path: string): EditorViewSnapshot | null =>
  safeJsonParse<EditorViewSnapshot | null>(readLS(editorViewRecoveryKey(workspace, path)) ?? "null", null);

export const persistEditorViewState = (workspace: string, path: string, viewState: EditorViewSnapshot): void => {
  writeLS(editorViewStorageKey(workspace, path), JSON.stringify(viewState));
};

export const renameEditorViewState = (workspace: string, path: string, newPath: string): void => {
  const oldKey = editorViewRecoveryKey(workspace, path);
  const view = readLS(oldKey);
  if (view !== null) {
    writeLS(editorViewStorageKey(workspace, newPath), view);
    if (oldKey !== editorViewStorageKey(workspace, newPath)) removeLS(oldKey);
  }
};

export const agentEditReviewScope = (workspace: string, conversationId: string, turnId: string, path: string): string =>
  JSON.stringify([editorWorkspaceKey(workspace), conversationId, turnId, editorPathComparisonKey(path, workspace)]);

const legacyEditorTabsStorageKey = (workspace: string | null | undefined): string => {
  const value = (workspace || "").trim() || DEFAULT_WORKSPACE_KEY;
  return `${LS.editorTabs}:${value}`;
};

export const normalizeEditorPath = (path: string, workingDirectory = ""): string => {
  const raw = normalizeWorkspacePath(path);
  if (!raw) return raw;
  const root = normalizeWorkspacePath(workingDirectory);
  if (root && workspacePathWithin(raw, root)) {
    if (workspacePathsEqual(raw, root)) return ".";
    return raw.slice(root.length).replace(/^\/+/, "") || ".";
  }
  return raw.replace(/\/+/g, "/").replace(/^\.\/+/, "");
};

export const editorPathComparisonKey = (path: string, workingDirectory = ""): string => {
  const normalized = normalizeEditorPath(path, workingDirectory);
  // Tabs are stored workspace-relative, so the workspace supplies Windows
  // case-insensitivity that cannot be inferred from the relative spelling.
  return workspaceFilePathComparisonKey(normalized, workingDirectory);
};

export const editorPathsEqual = (
  left: string | null | undefined,
  right: string | null | undefined,
  workingDirectory = "",
): boolean => {
  if (!left || !right) return false;
  return editorPathComparisonKey(left, workingDirectory) === editorPathComparisonKey(right, workingDirectory);
};

const blankEditorTab = (path: string): EditorTab => ({
  id: uniqueMessageId("editor"),
  path,
  content: "",
  original: "",
  loading: true,
  error: null,
  externalChanged: false,
  largeFile: false,
  loadWarning: null,
  sizeBytes: undefined,
  readOnly: false,
});

type CachedEditorWorkspace = {
  ownerId: string;
  workspace: string;
  tabs: EditorTab[];
  activeTabPath: string | null;
  activeEditorPath: string | null;
};

// The live cache preserves buffers during workspace switches. Dirty text and
// disk baselines are also persisted, separately from the open-file path index.
const editorWorkspaceBuffers = new Map<string, CachedEditorWorkspace>();
const editorWorkspaceClosedTabs = new Map<string, string[]>();
const editorWorkspaceBufferKey = (workspace: string | null | undefined) => windowDraftWorkspaceKey(editorWorkspaceKey(workspace));

/** Dirty buffers include workspaces that are currently hidden from the editor. */
export const dirtyEditorFiles = (
  state: Pick<AppStore, "workingDirectory" | "editorTabs">,
  workspaceRoot?: string,
): string[] => {
  const ownerId = draftWindowOwnerId();
  const activeKey = editorWorkspaceBufferKey(state.workingDirectory);
  const selectedKey = workspaceRoot === undefined ? undefined : editorWorkspaceKey(workspaceRoot);
  const workspaces = new Map([...editorWorkspaceBuffers].filter(([, cache]) => cache.ownerId === ownerId));
  workspaces.set(activeKey, { ownerId, workspace: editorWorkspaceKey(state.workingDirectory), tabs: state.editorTabs, activeTabPath: null, activeEditorPath: null });
  for (const copy of nativeTextFileWorkingCopies.workingCopies(undefined, ownerId)) {
    if (copy.isOpen || !copy.isDirty()) continue;
    const key = editorWorkspaceBufferKey(copy.workspace), existing = workspaces.get(key);
    if (existing?.tabs.some(tab => editorPathsEqual(tab.path, copy.tab.path, copy.workspace))) continue;
    workspaces.set(key, { ownerId, workspace: editorWorkspaceKey(copy.workspace), tabs: [...existing?.tabs ?? [], copy.tab], activeTabPath: existing?.activeTabPath ?? null, activeEditorPath: existing?.activeEditorPath ?? null });
  }
  return [...workspaces.values()].flatMap((workspace) => {
    const root = workspace.workspace;
    if (selectedKey !== undefined && root !== selectedKey) return [];
    return workspace.tabs.filter((tab) => !tab.readOnly && editorTabHasChanges(tab)).map((tab) => {
      const path = normalizeWorkspacePath(tab.path);
      return root === DEFAULT_WORKSPACE_KEY || path.startsWith("/") || /^[A-Za-z]:\//.test(path)
        ? path
        : `${root}${root.endsWith("/") ? "" : "/"}${path}`;
    });
  });

};

export const cacheEditorStateForWorkspace = (
  workspace: string | null | undefined,
  tabs: EditorTab[],
  activeTabPath: string | null,
  activeEditorPath: string | null,
) => {
  editorWorkspaceBuffers.set(editorWorkspaceBufferKey(workspace), {
    ownerId: draftWindowOwnerId(), workspace: editorWorkspaceKey(workspace),
    tabs: tabs.map((tab) => ({ ...tab })),
    activeTabPath,
    activeEditorPath,
  });
};

export const cacheClosedEditorTabsForWorkspace = (
  workspace: string | null | undefined,
  closedEditorTabs: string[],
) => {
  editorWorkspaceClosedTabs.set(editorWorkspaceBufferKey(workspace), [...closedEditorTabs]);
};

export const clearEditorWorkspaceBufferCacheForTests = () => {
  editorWorkspaceBuffers.clear();
  editorWorkspaceClosedTabs.clear();
  nativeTextFileWorkingCopies.resetForTests();
};

const legacyEditorWorkspaceIndex = (workspace?: string | null, includeBrowserLegacy = false): EditorWorkspaceIndex | undefined => {
    let storageKey = editorTabsStorageKey(workspace);
    const ownedRaw = readLS(storageKey);
    const inherited = draftWindowOwnerId() === "primary" || includeBrowserLegacy && canClaimLegacyEditorDrafts();
    if (ownedRaw === null && inherited) storageKey = `${LS.editorTabs}:${editorWorkspaceKey(workspace)}`;
    const legacyStorageKey = legacyEditorTabsStorageKey(workspace);
    const canonicalRaw = readLS(storageKey);
    const scopedRaw = canonicalRaw
      ?? (inherited && legacyStorageKey !== storageKey ? readLS(legacyStorageKey) : null);
    const raw = scopedRaw ?? (inherited && editorWorkspaceKey(workspace) === DEFAULT_WORKSPACE_KEY ? readLS(LS.editorTabs) : null);
    if (!raw) return undefined;
    const parsed = safeJsonParse<unknown>(raw, []);
    if (!Array.isArray(parsed)) return undefined;
    const paths = parsed.filter((path): path is string => typeof path === "string");
    const seen = new Set<string>();
    const normalizedPaths = paths
      .map((path) => normalizeEditorPath(path, workspace ?? ""))
      .filter((path) => {
        if (!path) return false;
        const key = editorPathComparisonKey(path, workspace ?? "");
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    const rawTabMeta = safeJsonParse<unknown>(readLS(storageKey + ":meta") ?? "{}", {});
    const tabMeta: EditorWorkspaceIndex["metadata"] = rawTabMeta && typeof rawTabMeta === "object" && !Array.isArray(rawTabMeta)
      ? rawTabMeta as EditorWorkspaceIndex["metadata"]
      : {};
    const locationKey = ownedRaw !== null || !inherited ? editorLocationStorageKey(workspace) : `${LS.editorLocation}:${editorWorkspaceKey(workspace)}`;
    const rawLocation = safeJsonParse<unknown>(readLS(locationKey) ?? "{}", {});
    const location: { activeTabPath?: string | null; activeEditorPath?: string | null } = rawLocation && typeof rawLocation === "object" && !Array.isArray(rawLocation)
      ? rawLocation as { activeTabPath?: string | null; activeEditorPath?: string | null }
      : {};
    return { workspace: editorWorkspaceKey(workspace), ...(ownedRaw !== null ? { windowOwnerId: draftWindowOwnerId() } : {}), paths: normalizedPaths,
      metadata: Object.fromEntries(normalizedPaths.map(path => [path, tabMeta[editorPathComparisonKey(path, workspace ?? "")] ?? {}])),
      activeTabPath: location.activeTabPath ?? null, activeEditorPath: location.activeEditorPath ?? null };
};

export const loadPersistedEditorTabs = (workspace?: string | null): EditorTab[] => {
    const index = cachedEditorWorkspaceIndex(editorWorkspaceKey(workspace)) ?? legacyEditorWorkspaceIndex(workspace);
    if (!index) return [];
    const savedDrafts = cachedEditorDrafts(editorWorkspaceKey(workspace));
    const drafts = savedDrafts ? [...savedDrafts.values()] : legacyEditorDrafts(workspace);
    const paths = [...new Set([...index.paths, ...(index.workingCopyPaths ?? []).filter(path => !nativeTextFileWorkingCopies.get(workspace ?? "", path))])];
    return paths.map((path) => {
      const metadata = index.metadata[path];
      const draft = drafts.find((entry) => editorPathsEqual(entry.path, metadata?.recoveryPath ?? path, workspace ?? ""));
      return { ...(draft ? { ...draft, path, loading: true, error: null, draftRestorePending: true, draftRestored: true } : blankEditorTab(path)),
        recoveryPending: savedDrafts === undefined,
        ...metadata, language: metadata?.language };
    });
};

export const persistEditorTabs = (tabs: EditorTab[], workspace?: string | null, location?: Pick<AppStore, "activeTabPath" | "activeEditorPath">) => {
  const seen = new Set<string>();
  const paths = tabs.flatMap((tab) => {
    const path = normalizeEditorPath(tab.path, workspace ?? "");
    const key = editorPathComparisonKey(path, workspace ?? "");
    if (!path || seen.has(key)) return [];
    seen.add(key);
    return [path];
  });
  const legacyIndex = legacyEditorWorkspaceIndex(workspace, true);
  const previous = cachedEditorWorkspaceIndex(editorWorkspaceKey(workspace)) ?? legacyIndex;
  const retained = nativeTextFileWorkingCopies.workingCopies(workspace ?? "").filter(copy => !copy.isOpen && (copy.isDirty() || copy.pendingResolve))
    .map(copy => copy.tab).filter(copy => !tabs.some(tab => editorPathsEqual(tab.path, copy.path, workspace ?? "")));
  const index: EditorWorkspaceIndex = { workspace: editorWorkspaceKey(workspace), paths,
    workingCopyPaths: retained.filter(editorTabHasChanges).map(tab => normalizeEditorPath(tab.path, workspace ?? "")),
    metadata: Object.fromEntries(tabs.map(tab => [normalizeEditorPath(tab.path, workspace ?? ""), {
      pinned: tab.pinned, preview: tab.preview, lastActivated: tab.lastActivated, language: tab.language, recoveryPath: tab.recoveryPath,
    }])), activeTabPath: location ? location.activeTabPath : previous?.activeTabPath ?? null,
    activeEditorPath: location ? location.activeEditorPath : previous?.activeEditorPath ?? null };
  persistEditorDrafts(editorWorkspaceKey(workspace), [...tabs, ...retained].map(tab => ({ ...tab, path: normalizeEditorPath(tab.path, workspace ?? "") })),
    legacyEditorDrafts(workspace, true), editorDraftsRecoveryKey(workspace, true), index, legacyIndex);
};

const editorDraftsRecoveryKey = (workspace?: string | null, includeBrowserLegacy = false) => {
  const owned = editorDraftsStorageKey(workspace);
  const inherited = draftWindowOwnerId() === "primary" || includeBrowserLegacy && canClaimLegacyEditorDrafts();
  return readLS(owned) !== null || !inherited ? owned : `${LS.editorDrafts}:${editorWorkspaceKey(workspace)}`;
};

const legacyEditorDrafts = (workspace?: string | null, includeBrowserLegacy = false): EditorTab[] => {
  const parsed = safeJsonParse<unknown>(readLS(editorDraftsRecoveryKey(workspace, includeBrowserLegacy)) ?? "[]", []);
  if (!Array.isArray(parsed)) return [];
  return parsed
    .filter((tab): tab is EditorTab => Boolean(tab && typeof tab === "object" && !Array.isArray(tab) && typeof (tab as { path?: unknown }).path === "string"))
    .map(tab => ({ ...tab, path: normalizeEditorPath(tab.path, workspace ?? "") }));
};

export function mergeRestoredEditorTabs(tabs: EditorTab[], restored: EditorTab[], workspace: string) {
  return tabs.flatMap(tab => {
    if (!tab.recoveryPending) return tab;
    const saved = restored.find(entry => editorPathsEqual(entry.path, tab.path, workspace)
      || editorPathsEqual(entry.recoveryPath ?? entry.path, tab.recoveryPath ?? tab.path, workspace));
    return saved ? [{ ...tab, ...saved, id: tab.id, path: tab.path,
      recoveryPending: false, recoveryPath: undefined }] : [];
  });
}

export function reconcileRestoredEditorTabs(tabs: EditorTab[], restored: EditorTab[], workspace: string) {
  const merged = mergeRestoredEditorTabs(tabs, restored, workspace);
  return [...merged, ...restored.filter(tab => !merged.some(current => editorPathsEqual(current.path, tab.path, workspace)))];
}

export const editorWorkspaceRecoveryLocation = (workspace: string | null | undefined) =>
  cachedEditorWorkspaceIndex(editorWorkspaceKey(workspace)) ?? legacyEditorWorkspaceIndex(workspace);

export async function restoreWorkspaceEditorDrafts(workspace: string, initialLocation?: Pick<AppStore, "activeTabPath" | "activeEditorPath">) {
  const initialCache = editorWorkspaceBuffers.get(editorWorkspaceBufferKey(workspace));
  const initial = initialLocation ?? { activeTabPath: initialCache?.activeTabPath ?? null, activeEditorPath: initialCache?.activeEditorPath ?? null };
  await loadEditorDrafts(editorWorkspaceKey(workspace), legacyEditorDrafts(workspace, true), editorDraftsRecoveryKey(workspace, true), legacyEditorWorkspaceIndex(workspace, true));
  const restored = loadPersistedEditorTabs(workspace);
  const cached = editorWorkspaceBuffers.get(editorWorkspaceBufferKey(workspace));
  if (cached) {
    const location = editorWorkspaceRecoveryLocation(workspace);
    cached.tabs = reconcileRestoredEditorTabs(cached.tabs, restored, workspace);
    if (cached.activeTabPath === initial.activeTabPath) cached.activeTabPath = location?.activeTabPath ?? restored[0]?.path ?? null;
    if (cached.activeEditorPath === initial.activeEditorPath) cached.activeEditorPath = location?.activeEditorPath ?? null;
  }
  return restored;
}

export const editorStateForWorkspace = (workspace: string | null | undefined) => {
  const closedEditorTabs = [...(editorWorkspaceClosedTabs.get(editorWorkspaceBufferKey(workspace)) ?? [])];
  const cached = editorWorkspaceBuffers.get(editorWorkspaceBufferKey(workspace));
  if (cached) {
    const editorTabs = cached.tabs.map((tab) => ({ ...tab }));
    return {
      editorTabs,
      closedEditorTabs,
      activeTabPath: cached.activeTabPath && editorTabs.some((tab) => editorPathsEqual(tab.path, cached.activeTabPath, workspace ?? ""))
        ? cached.activeTabPath
        : editorTabs[0]?.path ?? null,
      activeEditorPath: cached.activeEditorPath,
      editorOpenRequests: [],
      activeEditorOpenRequestId: null,
    };
  }
  const editorTabs = loadPersistedEditorTabs(workspace);
  const location = editorWorkspaceRecoveryLocation(workspace);
  return {
    editorTabs,
    closedEditorTabs,
    activeTabPath: editorTabs.find((tab) => location?.activeTabPath && editorPathsEqual(tab.path, location.activeTabPath, workspace ?? ""))?.path ?? editorTabs[0]?.path ?? null,
    activeEditorPath: editorTabs.find((tab) => location?.activeEditorPath && editorPathsEqual(tab.path, location.activeEditorPath, workspace ?? ""))?.path ?? null,
    editorOpenRequests: [],
    activeEditorOpenRequestId: null,
  };
};

// ── Message ID helpers ─────────────────────────────────────────────

let _msgIdCounter = 0;
export const uniqueMessageId = (suffix = ""): string => {
  const base = typeof crypto !== "undefined" && crypto.randomUUID
    ? crypto.randomUUID().replace(/-/g, "").slice(0, 12)
    : `${Date.now().toString(36)}${(++_msgIdCounter).toString(36)}`;
  return suffix ? `m-${base}-${suffix}` : `m-${base}`;
};

export const newConversationId = (): string =>
  `conv_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

// ── Message helpers ────────────────────────────────────────────────

const hasVisibleContentBlocks = (message: ChatMessage): boolean =>
  getContentBlocks(message).some((block) => {
    if (block.type === "text" || block.type === "thinking" || block.type === "process") {
      return Boolean(block.content?.trim());
    }
    if (block.type === "progress") {
      return Boolean((block.label || block.summary || block.message || "").trim());
    }
    return block.type === "tool_call" || block.type === "guardian_assessment" || block.type === "guardian_warning";
  });

export const isStructurallyEmptyAssistantMessage = (message: ChatMessage) =>
  message.role === "assistant"
  && message.isStreaming
  && !message.content
  && !getThinkingFromMessage(message)
  && getToolCallsFromMessage(message).length === 0
  && !hasVisibleContentBlocks(message)
  && message.artifacts.length === 0;

/**
 * The backend persists a running turn periodically as "partial" with reason
 * "run_in_progress". That snapshot is not a terminal state: while the backend
 * stream slot owns the turn, the message is still streaming.
 */
export const isInFlightProjection = (message: Pick<ChatMessage, "terminationReason">): boolean =>
  message.terminationReason === "run_in_progress";

/** Hand an in-flight projection back to its live stream. */
export const resumedFromInFlightProjection = <T extends ChatMessage>(message: T): T =>
  isInFlightProjection(message)
    ? { ...message, terminalStatus: undefined, terminationReason: undefined }
    : message;

export const cacheMessagesForConversation = (
  state: AppStore,
  id: string | null,
  messages: AppStore["messages"] = state.messages,
  isStreaming: boolean = state.isStreaming,
) => {
  if (!id) {
    return {
      conversationMessages: state.conversationMessages,
      conversationStreaming: state.conversationStreaming,
    };
  }
  return {
    conversationMessages: cacheConversationTranscript(state.conversationMessages, id, messages),
    conversationStreaming: state.conversationStreaming[id] === isStreaming
      ? state.conversationStreaming
      : { ...state.conversationStreaming, [id]: isStreaming },
  };
};

export const updateMessagesForConversation = (
  state: AppStore,
  id: string | undefined,
  updater: (messages: AppStore["messages"]) => AppStore["messages"] | null,
  streaming?: boolean,
) => {
  const targetId = id || state.conversationId || undefined;
  if (!targetId) {
    const nextMessages = updater(state.messages);
    if (!nextMessages) return state;
    return {
      messages: nextMessages,
      isStreaming: streaming ?? state.isStreaming,
    };
  }

  if (state.sideChats[targetId]) {
    const thread = state.sideChats[targetId];
    const nextMessages = updater(thread.messages);
    if (!nextMessages) return state;
    return {
      sideChats: {
        ...state.sideChats,
        [targetId]: {
          ...thread,
          messages: nextMessages,
          isStreaming: streaming ?? thread.isStreaming,
        },
      },
    };
  }

  const isActive = targetId === state.conversationId;
  const sourceMessages = isActive
    ? state.messages
    : state.conversationMessages[targetId] ?? [];
  const nextMessages = updater(sourceMessages);
  if (!nextMessages) return state;
  const nextStreaming = streaming ?? (isActive ? state.isStreaming : state.conversationStreaming[targetId] ?? false);

  return {
    ...(isActive ? { messages: nextMessages, isStreaming: streaming ?? state.isStreaming } : {}),
    conversationMessages: cacheConversationTranscript(state.conversationMessages, targetId, nextMessages),
    conversationStreaming: state.conversationStreaming[targetId] === nextStreaming
      ? state.conversationStreaming
      : { ...state.conversationStreaming, [targetId]: nextStreaming },
  };
};

export const findLastStreamingIndex = (messages: AppStore["messages"]): number => {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.isStreaming) return i;
  }
  return -1;
};

export const computeToolCallCount = (messages: ChatMessage[]): number =>
  messages.reduce((sum, m) => sum + getToolCallsFromMessage(m).length, 0);

export const progressConversationKey = (conversationId?: string): string => conversationId?.trim() || "__unowned__";

export const conversationWorkspacePath = (conversation?: AppStore["conversations"][number] | null): string =>
  conversation?.executionCwd || conversation?.worktreePath || conversation?.workspaceRoot || "";

// ── Thinking metadata helpers ──────────────────────────────────────

const THINKING_METADATA_KEYS = [
  "source",
  "visibility",
  "phase",
  "providerReasoningType",
  "item_id",
  "content_index",
  "lifecycle",
] as const;

export const normalizeThinkingMetadata = (
  metadata?: Partial<Omit<ThinkingContentBlock, "type" | "content">>,
): Partial<Omit<ThinkingContentBlock, "type" | "content">> => {
  if (!metadata) return {};
  const normalized: Partial<Omit<ThinkingContentBlock, "type" | "content">> = {};
  if (metadata.source !== undefined) normalized.source = metadata.source;
  if (metadata.visibility !== undefined) normalized.visibility = metadata.visibility;
  if (metadata.phase !== undefined) normalized.phase = metadata.phase;
  if (metadata.providerReasoningType !== undefined) {
    normalized.providerReasoningType = metadata.providerReasoningType;
  }
  if (metadata.item_id !== undefined) normalized.item_id = metadata.item_id;
  if (metadata.content_index !== undefined) normalized.content_index = metadata.content_index;
  if (metadata.lifecycle !== undefined) normalized.lifecycle = metadata.lifecycle;
  return normalized;
};

export const thinkingMetadataMatches = (
  block: ThinkingContentBlock,
  metadata: Partial<Omit<ThinkingContentBlock, "type" | "content">>,
): boolean =>
  THINKING_METADATA_KEYS.every((key) => block[key] === metadata[key]);

// ── Tool call resume helpers ───────────────────────────────────────

const resumeToolStatus = (status: PendingToolCallResume["status"]): ToolCallRecord["status"] => {
  const normalized = String(status || "running").toLowerCase();
  if (normalized === "completed") return "success";
  if (normalized === "error") return "failed";
  if (normalized === "waiting_approval") return "pending";
  if (["pending", "running", "success", "failed", "blocked", "partial", "timeout", "cancelled"].includes(normalized)) {
    return normalized as ToolCallRecord["status"];
  }
  return "running";
};

export const initialResolvedTheme = (): ResolvedTheme => resolveTheme(initialTheme());

export const initialCodeTextScale = (): number => {
  const value = parseFloat(readLS(LS.codeTextScale) ?? "");
  const base = initialCodeFontBase();
  return clamp(8 / base, 24 / base, Number.isFinite(value) ? value : 1);
};

export const initialCodeFontBase = (): 12 | 14 => {
  const base = readLS(LS.codeFontBase);
  return base === "14" || (base === null && readLS(LS.codeTextScale) !== null) ? 14 : 12;
};
export const initialReducedMotionPreference = (): UISlice["reducedMotionPreference"] => {
  const stored = readLS(LS.reducedMotion);
  return stored === "1" || stored === "on" ? "on" : stored === "0" || stored === "off" ? "off" : "system";
};
export const reducedMotionFor = (preference: UISlice["reducedMotionPreference"]): boolean => preference === "on"
  || preference === "system" && typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
/** Resolves scroll behavior from the effective app motion preference and OS setting. */
export const programmaticScrollBehavior = (
  state: Pick<UISlice, "reducedMotionPreference" | "reducedMotion">,
): ScrollBehavior => {
  if (state.reducedMotionPreference === "on") return "instant";
  if (state.reducedMotionPreference === "off") return "smooth";
  return reducedMotionFor("system") ? "instant" : "smooth";
};
export const initialReducedMotion = (): boolean => reducedMotionFor(initialReducedMotionPreference());
export const initialHighContrastPreference = (): UISlice["highContrastPreference"] => {
  const stored = readLS(LS.highContrast);
  return stored === "1" || stored === "on" ? "on" : stored === "0" || stored === "off" ? "off" : "system";
};
export const highContrastFor = (preference: UISlice["highContrastPreference"]): boolean => preference === "on"
  || preference === "system" && typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-contrast: more)").matches;
export const initialHighContrast = (): boolean => highContrastFor(initialHighContrastPreference());
export const initialPointerCursors = (): boolean => !desktop()?.preferences && readLS(LS.pointerCursors) === "1";
export const readAppearancePreferences = () => ({
  textScale: initialTextScale(), codeTextScale: initialCodeTextScale(), codeFontBase: initialCodeFontBase(),
  reducedMotionPreference: initialReducedMotionPreference(), reducedMotion: initialReducedMotion(),
  highContrastPreference: initialHighContrastPreference(), highContrast: initialHighContrast(),
  pointerCursors: initialPointerCursors(), diffMarkerStyle: readLS(LS.diffMarkerStyle) === "symbols" ? "symbols" as const : "color" as const,
});

export const initialSendShortcut = (): UISlice["sendShortcut"] => {
  const shortcut = readLS(LS.sendShortcut);
  return shortcut === "mod-enter" || shortcut === "cmdIfMultiline" ? shortcut : "enter";
};

export const initialFollowUpBehavior = (): UISlice["followUpBehavior"] => (
  readLS(LS.followUpBehavior) === "steer" ? "steer" : "queue"
);

export const initialShortcutKeymap = (): ShortcutKeymap => {
  const raw = safeJsonParse<unknown>(readLS(LS.shortcutBindings) ?? "{}", {});
  if (Array.isArray(raw)) {
    return raw.filter((entry): entry is ShortcutKeymap[number] => (
      Boolean(entry && typeof entry === "object" && !Array.isArray(entry))
      && typeof (entry as { command?: unknown }).command === "string"
      && ((entry as { key?: unknown }).key === null || typeof (entry as { key?: unknown }).key === "string")
    ));
  }
  const parsed = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  return shortcutKeymapFromSavedBindings(parsed);
};

export const initialShortcutBindings = (): ShortcutBindings => resolveShortcutKeymap(initialShortcutKeymap());

const pendingToolCallToRecord = (
  tc: PendingToolCallResume,
  fallbackStartedAt?: number,
): ToolCallRecord => ({
  id: tc.id,
  name: tc.name,
  args: tc.args ?? {},
  webSearch: isNativeWebSearchDetails(tc.webSearch ?? tc.native_web_search) ? tc.webSearch ?? tc.native_web_search : undefined,
  mcpSource: isMcpToolSource(tc.mcpSource ?? tc.mcp_source) ? tc.mcpSource ?? tc.mcp_source : undefined,
  mcpResult: isMcpToolResult(tc.mcpResult ?? tc.mcp_result) ? tc.mcpResult ?? tc.mcp_result : undefined,
  outputFiles: tc.outputFiles ?? tc.output_files?.map(file => ({
    path: file.path, size: file.size, name: file.name, mimeType: file.mime_type, isImage: file.is_image,
    ...(file.purpose === "output" ? { purpose: "output" as const } : {}),
  })),
  mcpApp: tc.mcpApp ?? tc.mcp_app,
  mcpAppResourceUri: tc.mcpAppResourceUri ?? tc.mcp_app_resource_uri,
  mcpAppUi: tc.mcpAppUi ?? tc.mcp_app_ui,
  status: resumeToolStatus(tc.status),
  transition: tc.transition,
  startedAt: tc.startedAt ?? tc.started_at ?? fallbackStartedAt ?? Date.now(),
  finishedAt: tc.finishedAt ?? tc.finished_at,
  durationMs: tc.durationMs ?? tc.duration_ms,
  displayHint: tc.displayHint ?? tc.display_hint,
  inputSummary: tc.inputSummary ?? tc.input_summary,
  commandActions: tc.commandActions ?? tc.command_actions,
  turnId: tc.turnId ?? tc.turn_id,
  iterationId: tc.iterationId ?? tc.iteration_id,
  phase: tc.phase,
  waitingOn: tc.waitingOn ?? tc.waiting_on,
  blockingReason: tc.blockingReason ?? tc.blocking_reason,
  outputPreview: tc.outputPreview,
  stdoutPreview: tc.stdoutPreview,
  stderrPreview: tc.stderrPreview,
  exitCode: tc.exitCode,
  recipientId: tc.recipientId,
  recipientIds: tc.recipientIds,
});

export const mergeResumeToolCalls = (
  blocks: ContentBlock[],
  pendingToolCalls?: PendingToolCallResume[],
  preserveText = false,
): ContentBlock[] => {
  const next = preserveText
    ? blocks.slice()
    : blocks.filter((block) => block.type !== "text" && block.type !== "thinking");
  for (const pending of pendingToolCalls ?? []) {
    const candidate = pendingToolCallToRecord(pending);
    const existingIndex = next.findIndex((block) =>
      block.type === "tool_call" && sameToolCallRecord(block.record, candidate)
    );
    if (existingIndex >= 0) {
      const existing = next[existingIndex];
      if (existing.type === "tool_call") {
        const record = pendingToolCallToRecord(pending, existing.record.startedAt);
        const definedRecord = Object.fromEntries(
          Object.entries(record).filter(([, value]) => value !== undefined),
        ) as Partial<ToolCallRecord>;
        next[existingIndex] = {
          type: "tool_call",
          record: {
            ...existing.record,
            ...definedRecord,
            // Reconnect data may enrich a completed item, but cannot move it
            // back into the active lifecycle.
            status: isTerminalToolCallStatus(existing.record.status)
              ? existing.record.status
              : record.status,
            webSearch: isTerminalToolCallStatus(existing.record.status)
              ? existing.record.webSearch ?? record.webSearch : record.webSearch ?? existing.record.webSearch,
            mcpSource: isTerminalToolCallStatus(existing.record.status)
              ? existing.record.mcpSource ?? record.mcpSource : record.mcpSource ?? existing.record.mcpSource,
            mcpResult: isTerminalToolCallStatus(existing.record.status)
              ? existing.record.mcpResult ?? record.mcpResult : record.mcpResult ?? existing.record.mcpResult,
            outputFiles: isTerminalToolCallStatus(existing.record.status)
              ? existing.record.outputFiles ?? record.outputFiles : record.outputFiles ?? existing.record.outputFiles,
            args: pending.args ?? existing.record.args,
            name: pending.name || existing.record.name,
          },
        };
      }
      continue;
    }
    next.push({ type: "tool_call", record: candidate });
  }
  return next;
};

/** Rebuild the session usage headline from a restored transcript's messages. */
export function usageTotalsFromMessages(messages: ChatMessage[]) {
  const totals = { input: 0, ordinaryInput: 0, output: 0, cacheRead: 0, cacheWrite: 0, promptCacheTotal: 0, reasoning: 0, turns: 0 };
  for (const message of messages) {
    const usage = message.usage;
    if (!usage) continue;
    totals.input += Math.max(0, usage.input || 0);
    totals.ordinaryInput += promptCacheOrdinaryInputTokens(usage);
    totals.output += Math.max(0, usage.output || 0);
    totals.cacheRead += Math.max(0, usage.cacheRead || 0);
    totals.cacheWrite += Math.max(0, usage.cacheWrite || 0);
    totals.promptCacheTotal += promptCacheEffectivePromptTokens(usage);
    totals.reasoning += Math.max(0, usage.reasoning || 0);
    totals.turns += 1;
  }
  return totals;
}

/** Single source of truth for resetting conversation-scoped state on switch/create. */
export function conversationResetPayload(): Record<string, unknown> {
  return {
    diffReview: null,
    gitChanges: { workingTree: [], staged: [], untracked: [], loading: false },
    previewArtifact: null,
    livePreviewUrl: null,
    previewServers: [],
    previewLaunchConfigs: [],
    previewLaunchProcesses: [],
    previewVerification: null,
    previewOwnerConversationId: null,
    terminalSessions: [],
    mcpServers: [],
    activeTerminalSessionId: null,
    rightStackTab: "tasks",
    rightPanelOpen: false,
    rightStackTabLocked: false,
    allowedRemoteImageDomains: [],
    plan: null,
    todos: [],
    subagents: [],
    agentProgress: [],
    activeGoal: null,
    budgetBuckets: [],
    totalBudgetPercent: 0,
    contextUsage: null,
    lastUsage: null,
    usageTotals: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, turns: 0 },
    inspectorEntries: [],
    inspectorFocus: null,
    prStatus: null,
    ciChecks: [],
    browserAnnotations: [],
    gitReviewRequest: null,
  };
}

export const promptTargetsConversation = (
  prompt: { conversationId?: string } | null | undefined,
  conversationId: string | null | undefined,
): boolean => {
  const owner = prompt?.conversationId?.trim();
  const target = conversationId?.trim();
  if (!target) return false;
  return !owner || owner === target;
};

export const visibleDiffReviewForConversation = (
  conversationId: string | null | undefined,
  pending: AppStore["pendingDiffReview"],
  queue: AppStore["diffReviewQueue"],
) => [pending, ...queue].find((item) =>
  promptTargetsConversation(item, conversationId),
)?.reviewState ?? null;

export const removeConversationOwnedPrompts = <T extends { conversationId?: string }>(
  pending: T | null,
  queue: T[],
  conversationId: string,
): { pending: T | null; queue: T[] } => {
  const retained = [pending, ...queue].filter((item): item is T => (
    Boolean(item) && item?.conversationId?.trim() !== conversationId
  ));
  const [next, ...rest] = retained;
  return { pending: next ?? null, queue: rest };
};

const sameToolCallRecord = (
  left: ToolCallRecord,
  right: ToolCallRecord,
): boolean => {
  if (left.id !== right.id) return false;
  if (left.turnId && right.turnId) return left.turnId === right.turnId;
  if (left.iterationId && right.iterationId) return left.iterationId === right.iterationId;
  if (left.stepId && right.stepId) return left.stepId === right.stepId;
  return true;
};

export const requestWorkspaceTrust = (targetWorkspace: string): void => {
  if (!targetWorkspace.trim()) return;
  const target = targetWorkspace;
  const rt = desktop();
  if (!rt?.trustWorkspace) return;
  void rt.trustWorkspace(target).then((trusted) => {
    if (typeof trusted === "string" && !trusted.trim()) {
      pushToast(`无法信任工作区 ${target}：目标目录尚未通过桌面端授权`, "error");
    }
  }).catch((error) => {
    pushToast(`无法信任工作区 ${target}：${error instanceof Error ? error.message : String(error)}`, "error");
  });
};

export interface TrackedEditModelBaselineUpdate {
  workspaceRoot: string;
  path: string;
  original: string;
  contentHash?: string;
  sizeBytes?: number;
}

export interface TrackedEditModelRenameUpdate {
  workspaceRoot: string;
  oldPath: string;
  newPath: string;
}

const trackedEditModelBaselineListeners = new Set<(update: TrackedEditModelBaselineUpdate) => void>();
const trackedEditModelRenameListeners = new Set<(update: TrackedEditModelRenameUpdate) => void>();

export const registerTrackedEditModelBaselineListener = (
  listener: (update: TrackedEditModelBaselineUpdate) => void,
): (() => void) => {
  trackedEditModelBaselineListeners.add(listener);
  return () => {
    trackedEditModelBaselineListeners.delete(listener);
  };
};

export const notifyTrackedEditModelBaseline = (update: TrackedEditModelBaselineUpdate): void => {
  trackedEditModelBaselineListeners.forEach((listener) => listener(update));
};

export const registerTrackedEditModelRenameListener = (
  listener: (update: TrackedEditModelRenameUpdate) => void,
): (() => void) => {
  trackedEditModelRenameListeners.add(listener);
  return () => {
    trackedEditModelRenameListeners.delete(listener);
  };
};

export const notifyTrackedEditModelRename = (update: TrackedEditModelRenameUpdate): void => {
  trackedEditModelRenameListeners.forEach((listener) => listener(update));
};
