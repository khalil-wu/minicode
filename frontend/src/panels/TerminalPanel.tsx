import { translateApp, useI18n, type TranslationKey, type TranslationValues } from "../i18n";
import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef, useState, type HTMLAttributes } from "react";
import { createPortal } from "react-dom";
import { TerminalTab, type TerminalTabSummary } from "./TerminalTab";
export type { TerminalTabSummary } from "./TerminalTab";
import { formatHex8 } from "culori";
import { AlertTriangle, ChevronDown, ChevronUp, ClipboardPaste, Columns2, Copy, MessageSquare, MessageSquarePlus, Plus, RotateCcw, Search, Trash2, X } from "../lib/icons";
import "@xterm/xterm/css/xterm.css";
import { getWebSocket } from "../hooks/useWebSocket";
import { useAppStore } from "../stores";
import { useShallow } from "zustand/react/shallow";
import { desktop, isDesktop, openExternal, ptyAckExit, ptyClear, ptyKill, ptyList, ptyResize, ptyRestart, ptySnapshot, ptySpawn, ptyWrite, type PtySession } from "../desktop/runtime";
import type { TerminalSessionInfo } from "../stores/types";
import { matchesTerminalSessionOwner } from "../stores/terminal-session-owner";
import { commandResultSucceeded, sendClientCommand, sendClientCommandAwaitResult } from "../protocol/ws-outbox";
import { consumeTerminalLoginCommand, runTerminalLoginCommandEvent } from "../protocol/official-agents";
import { consumeTerminalTask, RUN_TERMINAL_TASK_EVENT, type PendingWorkspaceTaskRequest } from "../lib/workspace-tasks";
import { normalizeWorkspacePath, normalizeWorkspaceRoot, workspacePathWithin, workspaceRootsEqual } from "../lib/workspace-path";
import { projectOwnsConversation, projectOwnsWorkspace, projectWorkspaceRoots } from "../lib/project-registry";
import { appendOutputLog } from "../lib/output-channels";
import { extractDroppedFilePaths, formatDroppedPathsForShell, hasDroppedFilePayload } from "../lib/terminal-drop-paths";
import { focusSplitPane, resolveVisibleSplitPanes } from "./terminal-split";
import { TerminalCommandTracker, type TerminalShellProfileName } from "../lib/terminal-shell-integration";
import { TerminalShellProfilePicker } from "./TerminalShellProfilePicker";
import { ContextMenu, type ContextMenuItem } from "../components/ContextMenu";
import { registerTerminalSnapshotReader } from "../composer/workbench-context-sources";
import { terminalFontFamily as themeTerminalFontFamily, prepareThemeFonts } from "../lib/theme-fonts";
import { terminalSessionLabel } from "../lib/terminal-session-title";
import { isTerminalClearShortcut } from "../lib/shortcut-context";
import { isImeComposingEvent } from "../hooks/useFocusTrap";
import { fitTerminalPreservingSelection, type TerminalForSelectionFit } from "../lib/terminal-fit-selection";
import "./TerminalPanel.css";

type TerminalBufferMatch = { line: number; col: number; length: number };

type TerminalLinkDescriptor = {
  range: { start: { x: number; y: number }; end: { x: number; y: number } };
  text: string;
  activate: (event: MouseEvent, text: string) => void;
};

type XtermLike = TerminalForSelectionFit & {
  cols: number;
  rows: number;
  clear: () => void;
  reset: () => void;
  dispose: () => void;
  focus?: () => void;
  getSelection?: () => string;
  getSelectionPosition: () => { start: { x: number; y: number }; end: { x: number; y: number } } | undefined;
  select: (column: number, row: number, length: number) => void;
  scrollToLine: (line: number) => void;
  scrollToBottom: () => void;
  buffer: TerminalForSelectionFit["buffer"] & {
    active: {
      viewportY: number;
      baseY: number;
      cursorY?: number;
      length?: number;
      getLine?: (line: number) => { translateToString: (trimRight?: boolean) => string } | undefined;
    };
  };
  parser?: {
    registerOscHandler?: (
      ident: number,
      callback: (data: string) => boolean | Promise<boolean>,
    ) => { dispose: () => void } | void;
  };
  hasSelection?: () => boolean;
  attachCustomKeyEventHandler?: (handler: (event: KeyboardEvent) => boolean) => void;
  unicode?: { activeVersion: string };
  loadAddon: (addon: unknown) => void;
  onData: (handler: (input: string) => void) => void;
  onTitleChange: (handler: (title: string) => void) => void;
  onSelectionChange?: (handler: () => void) => { dispose: () => void } | void;
  registerLinkProvider?: (provider: {
    provideLinks: (bufferLineNumber: number, callback: (links: TerminalLinkDescriptor[] | undefined) => void) => void;
  }) => { dispose: () => void } | void;
  open: (element: HTMLElement) => void;
  paste: (data: string) => void;
  write: (data: string, onParsed?: () => void) => void;
  writeln: (data: string) => void;
};

type FitAddonLike = {
  fit: () => void;
};

type XtermWithOptions = XtermLike & {
  options: {
    theme?: Record<string, string>;
    fontFamily?: string;
    fontSize?: number;
    convertEol?: boolean;
  };
};

type TerminalView = {
  owner: string;
  sessionId: string | null;
  term: XtermWithOptions;
  fit: FitAddonLike;
  host: HTMLDivElement;
  hydrated: boolean;
  outputBuffer: BoundedTerminalBuffer;
  cursor?: number;
  requestedSize?: { cols: number; rows: number; pid?: number };
  commandTracker?: TerminalCommandTracker;
  pendingWrites: string[];
  pendingWriteChars: number;
  pendingEndCursor?: number;
  inFlightWriteChars: number;
  writeGeneration: number;
  flushScheduled: "none" | "microtask" | "frame";
  flushRafId: number | null;
  flushTimerId: number | null;
  burstWindowStart: number;
  burstFlushesInWindow: number;
};

const DEV_SERVER_URL_RE = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0):\d+(?:[/?#][^\s'"<>]*)?/gi;
const TERMINAL_OUTPUT_BUFFER_CHARS = 80_000;
const TERMINAL_OUTPUT_COMPACT_CHARS = TERMINAL_OUTPUT_BUFFER_CHARS + 48_000;
const TERMINAL_OUTPUT_COMPACT_CHUNKS = 64;
const XTERM_WRITE_HIGH_WATER_CHARS = 128 * 1024;
const XTERM_FRAME_CHUNK_CHARS = 64 * 1024;
const XTERM_FRAME_FALLBACK_MS = 16;
const XTERM_IMMEDIATE_FLUSH_WINDOW_MS = 16;
const XTERM_IMMEDIATE_FLUSH_BUDGET = 2;

const sharedTextEncoder = typeof TextEncoder !== "undefined" ? new TextEncoder() : null;
const sharedTextDecoder = typeof TextDecoder !== "undefined" ? new TextDecoder() : null;

/**
 * Detach a V8 SlicedString from a larger parent buffer on infrequent compaction
 * so retained scrollback slices cannot pin multi-megabyte chunks in heap.
 */
const detachStringSlice = (text: string): string => {
  if (!text) return "";
  if (sharedTextEncoder && sharedTextDecoder) {
    try {
      return sharedTextDecoder.decode(sharedTextEncoder.encode(text));
    } catch {
      return text;
    }
  }
  return text;
};

/**
 * Amortized bounded chunk ring buffer modeled after Codex Desktop's `eRa`
 * scrollback buffer: avoids O(N) full-string slicing on every PTY data chunk.
 */
export class BoundedTerminalBuffer {
  private chunks: string[] = [];
  private totalChars = 0;

  constructor(
    private readonly maxChars = TERMINAL_OUTPUT_BUFFER_CHARS,
    private readonly compactChars = TERMINAL_OUTPUT_COMPACT_CHARS,
    private readonly compactChunks = TERMINAL_OUTPUT_COMPACT_CHUNKS,
  ) {}

  get length(): number {
    return Math.min(this.totalChars, this.maxChars);
  }

  get chunkCount(): number {
    return this.chunks.length;
  }

  get isEmpty(): boolean {
    return this.totalChars === 0;
  }

  clear(): void {
    this.chunks.length = 0;
    this.totalChars = 0;
  }

  replace(text: string): void {
    this.chunks.length = 0;
    this.totalChars = 0;
    if (!text) return;
    const bounded = text.length > this.maxChars
      ? detachStringSlice(text.slice(text.length - this.maxChars))
      : text;
    this.chunks.push(bounded);
    this.totalChars = bounded.length;
  }

  append(chunk: string): void {
    if (!chunk) return;
    if (chunk.length >= this.maxChars) {
      const bounded = detachStringSlice(chunk.slice(chunk.length - this.maxChars));
      this.chunks = [bounded];
      this.totalChars = bounded.length;
      return;
    }
    this.chunks.push(chunk);
    this.totalChars += chunk.length;
    if (this.totalChars >= this.compactChars || this.chunks.length >= this.compactChunks) {
      this.compact();
    }
  }

  read(): string {
    if (this.chunks.length === 0) return "";
    if (this.chunks.length === 1 && this.totalChars <= this.maxChars) {
      return this.chunks[0];
    }
    return this.compact();
  }

  private compact(): string {
    let excess = this.totalChars - this.maxChars;
    if (excess > 0) {
      let dropCount = 0;
      while (dropCount < this.chunks.length && excess >= this.chunks[dropCount].length) {
        excess -= this.chunks[dropCount].length;
        dropCount += 1;
      }
      if (dropCount > 0) this.chunks.splice(0, dropCount);
      if (excess > 0 && this.chunks.length > 0) {
        this.chunks[0] = detachStringSlice(this.chunks[0].slice(excess));
      }
    }
    const joined = this.chunks.length === 1 ? this.chunks[0] : this.chunks.join("");
    const detached = joined.length > 0 ? detachStringSlice(joined) : "";
    this.chunks = detached ? [detached] : [];
    this.totalChars = detached.length;
    return detached;
  }
}

const mightContainLocalDevUrl = (text: string): boolean => {
  if (!text || text.length < 14 || !text.includes("://")) return false;
  const lower = text.toLowerCase();
  return lower.includes("localhost:") || lower.includes("127.0.0.1:") || lower.includes("0.0.0.0:");
};

export const formatShellChangeDirectoryCommand = (
  shell: string | undefined,
  targetDir: string,
  platform?: string,
): string => {
  const executable = (shell ?? "").split(/[/\\]/).pop()?.toLowerCase() ?? "";
  if (executable === "pwsh" || executable === "pwsh.exe" || executable === "powershell" || executable === "powershell.exe") {
    return `Set-Location -LiteralPath '${targetDir.replace(/'/g, "''")}'`;
  }
  if (executable === "cmd" || executable === "cmd.exe" || (platform === "win32" && !executable)) {
    return `cd /d "${targetDir.replace(/"/g, '""')}"`;
  }
  return `cd ${JSON.stringify(targetDir)}`;
};

const parseOsc7Cwd = (data: string): string | null => {
  const trimmed = data.trim();
  if (!trimmed) return null;
  if (/^file:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      let pathname = decodeURIComponent(parsed.pathname);
      if (/^\/[A-Za-z]:(?:\/|$)/.test(pathname)) pathname = pathname.slice(1);
      return normalizeWorkspacePath(pathname) || null;
    } catch {
      return null;
    }
  }
  return normalizeWorkspacePath(trimmed) || null;
};

const parseOsc633Cwd = (data: string): string | null => {
  const trimmed = data.trim();
  if (!trimmed.startsWith("P;")) return null;
  const body = trimmed.slice(2);
  const eqIndex = body.indexOf("=");
  if (eqIndex <= 0) return null;
  const key = body.slice(0, eqIndex).trim().toLowerCase();
  if (key !== "cwd") return null;
  const rawValue = body.slice(eqIndex + 1).trim();
  if (!rawValue) return null;
  return parseOsc7Cwd(rawValue) ?? (normalizeWorkspacePath(rawValue) || null);
};

const workspaceRootDisplayName = (root: string): string => {
  const normalized = normalizeWorkspacePath(root);
  if (!normalized) return root;
  const parts = normalized.split("/").filter(Boolean);
  return parts[parts.length - 1] || normalized;
};

const ackDesktopPtyOutput = (
  sessionId: string,
  ack: { endCursor?: number; chars: number },
  ownerConversationId: string,
): void => {
  if (!isDesktop() || !sessionId || !ownerConversationId || ack.chars <= 0) return;
  const d = desktop() as (ReturnType<typeof desktop> & {
    pty?: {
      ackOutput?: (sessionId: string, payload: { endCursor?: number; chars: number }, conversationId: string) => Promise<unknown> | void;
    };
    terminal?: {
      ackOutput?: (sessionId: string, payload: { endCursor?: number; chars: number }, conversationId: string) => Promise<unknown> | void;
    };
  }) | null;
  const ackFn = d?.pty?.ackOutput ?? d?.terminal?.ackOutput;
  if (typeof ackFn !== "function") return;
  try {
    void Promise.resolve(ackFn(sessionId, ack, ownerConversationId)).catch(() => {});
  } catch {
    // Backpressure ack is best-effort and must never throw on output hot path.
  }
};

export const mergeTerminalOutputByCursor = (
  snapshot: string,
  snapshotStartCursor: number | undefined,
  snapshotEndCursor: number | undefined,
  live: string,
  liveEndCursor: number | undefined,
): { output: string; endCursor?: number } => {
  if (snapshotStartCursor == null || snapshotEndCursor == null) {
    return { output: snapshot.slice(-TERMINAL_OUTPUT_BUFFER_CHARS) };
  }
  // A cleared buffer retains its cursor; an older snapshot must not bring
  // cleared output back. Chunks received after the clear remain in `live`.
  if (liveEndCursor != null && snapshotEndCursor <= liveEndCursor && !live) {
    return { output: live, endCursor: liveEndCursor };
  }
  if (liveEndCursor == null || liveEndCursor <= snapshotEndCursor) {
    return { output: snapshot.slice(-TERMINAL_OUTPUT_BUFFER_CHARS), endCursor: snapshotEndCursor };
  }
  const liveStartCursor = liveEndCursor - live.length;
  const liveSuffixOffset = Math.max(0, snapshotEndCursor - liveStartCursor);
  return {
    output: `${snapshot}${live.slice(liveSuffixOffset)}`.slice(-TERMINAL_OUTPUT_BUFFER_CHARS),
    endCursor: liveEndCursor,
  };
};

const normalizeDetectedUrl = (url: string): string =>
  url.replace(/^https?:\/\/0\.0\.0\.0/i, (prefix) => prefix.replace("0.0.0.0", "localhost"));

const portFromUrl = (url: string): number | null => {
  try {
    const parsed = new URL(url);
    const port = Number.parseInt(parsed.port, 10);
    return Number.isFinite(port) ? port : null;
  } catch {
    return null;
  }
};

type TerminalNotice =
  | { kind: "raw"; text: string }
  | { kind: "key"; key: TranslationKey; values?: TranslationValues };

const keyNotice = (key: TranslationKey, values?: TranslationValues): TerminalNotice => ({ kind: "key", key, values });
const rawOrKeyNotice = (raw: string | undefined, fallbackKey: TranslationKey): TerminalNotice =>
  raw ? { kind: "raw", text: raw } : { kind: "key", key: fallbackKey };

export const terminalExitCodeLabel = (exitCode: unknown): string =>
  typeof exitCode === "number" && Number.isSafeInteger(exitCode)
    ? String(exitCode)
    : "unknown";

export const resolveTerminalOwnerId = (state: {
  conversationId: string | null;
  workingDirectory: string;
}): string | null => {
  const activeConversationId = String(state.conversationId ?? "").trim();
  if (activeConversationId) return activeConversationId;
  const normalized = normalizeWorkspacePath(state.workingDirectory || "").trim();
  // Workspace-scoped terminal without an active conversation uses empty string ""
  // as conversation_id (never a fabricated "workspace:/path" ID) so backend
  // command_scope & terminal handlers authorize via cwd / workspace_root.
  return normalized ? "" : null;
};

const usesDesktopPtyForOwner = (owner: string | null | undefined): boolean =>
  isDesktop() && typeof owner === "string" && owner.trim().length > 0;

const terminalFeedbackBucketKey = (owner: string | null | undefined, workingDirectory: string): string => {
  const trimmed = typeof owner === "string" ? owner.trim() : "";
  if (trimmed) return trimmed;
  if (owner === "") {
    const normalized = normalizeWorkspaceRoot(workingDirectory);
    return normalized ? `ws-feedback:${normalized}` : "ws-feedback";
  }
  return "";
};

const terminalFontFamily = (): string => {
  const state = useAppStore.getState();
  return themeTerminalFontFamily(state.appearanceThemes[state.resolvedTheme]?.fonts);
};

const terminalFontSize = (): number => {
  const { codeFontBase, codeTextScale } = useAppStore.getState();
  return codeFontBase * codeTextScale;
};

const terminalTheme = (): Record<string, string> => {
  const style = getComputedStyle(document.documentElement);
  const resolver = document.createElement("div");
  resolver.hidden = true;
  document.body.appendChild(resolver);
  const color = (token: string) => {
    resolver.style.color = style.getPropertyValue(token).trim();
    return formatHex8(getComputedStyle(resolver).color)!;
  };
  const background = color("--surface-base"), foreground = color("--text-primary");
  const selection = color("--app-color-simple-scrim");
  const black = color("--text-muted"), brightBlack = color("--text-secondary");
  const red = color("--app-color-accent-red"), green = color("--app-color-accent-green");
  const yellow = color("--app-color-accent-yellow"), magenta = color("--app-color-accent-purple");
  const accent = color("--accent-primary");
  resolver.remove();
  return {
    background, foreground, cursor: foreground,
    selectionBackground: selection, selectionInactiveBackground: selection,
    black, brightBlack, white: foreground, brightWhite: foreground,
    red, brightRed: red, green, brightGreen: green, yellow, brightYellow: yellow,
    blue: accent, brightBlue: accent, cyan: accent, brightCyan: accent,
    magenta, brightMagenta: magenta,
  };
};

const MAX_TERMINAL_SEARCH_MATCHES = 2000;
const TERMINAL_URL_PATTERN = /https?:\/\/[^\s<>"')\]}]+/g;
const TERMINAL_FILE_LINK_PATTERN = /(?:[A-Za-z]:[\\/]|[/.]|\b[\w.-]+[\\/])[\w./\\-]+\.[A-Za-z0-9_-]+(?::(\d+)(?::(\d+))?)?/g;

function findTerminalBufferMatches(term: XtermLike | null, query: string): TerminalBufferMatch[] {
  const needle = query.trim().toLowerCase();
  const active = term?.buffer?.active;
  if (!needle || !active || typeof active.length !== "number" || typeof active.getLine !== "function") {
    return [];
  }
  const matches: TerminalBufferMatch[] = [];
  for (let line = 0; line < active.length; line++) {
    const text = active.getLine(line)?.translateToString(true);
    if (!text) continue;
    const lower = text.toLowerCase();
    let from = 0;
    while (from <= lower.length - needle.length) {
      const col = lower.indexOf(needle, from);
      if (col < 0) break;
      matches.push({ line, col, length: needle.length });
      if (matches.length >= MAX_TERMINAL_SEARCH_MATCHES) return matches;
      from = col + needle.length;
    }
  }
  return matches;
}

function resolveTerminalTargetPath(rawPath: string, workingDirectory: string): string {
  const cleaned = rawPath.trim();
  const isAbsolute = cleaned.startsWith("/") || /^[A-Za-z]:[\\/]/.test(cleaned);
  if (isAbsolute || !workingDirectory) return cleaned;
  const base = workingDirectory.replace(/[\\/]+$/, "");
  const rel = cleaned.replace(/^\.\//, "").replace(/^\.\\/, "");
  return `${base}/${rel}`;
}

function extractTerminalLineLinks(
  lineText: string,
  bufferLineNumber: number,
  workingDirectory: string,
): TerminalLinkDescriptor[] {
  if (!lineText) return [];
  const links: TerminalLinkDescriptor[] = [];
  const covered: Array<[number, number]> = [];

  TERMINAL_URL_PATTERN.lastIndex = 0;
  let urlMatch: RegExpExecArray | null;
  while ((urlMatch = TERMINAL_URL_PATTERN.exec(lineText)) !== null) {
    const raw = urlMatch[0].replace(/[.,;:!?]+$/, "");
    if (!raw) continue;
    const startIdx = urlMatch.index;
    const endIdx = startIdx + raw.length;
    covered.push([startIdx, endIdx]);
    links.push({
      range: {
        start: { x: startIdx + 1, y: bufferLineNumber },
        end: { x: endIdx, y: bufferLineNumber },
      },
      text: raw,
      activate: () => { void openExternal(raw); },
    });
  }

  TERMINAL_FILE_LINK_PATTERN.lastIndex = 0;
  let fileMatch: RegExpExecArray | null;
  while ((fileMatch = TERMINAL_FILE_LINK_PATTERN.exec(lineText)) !== null) {
    const full = fileMatch[0];
    const startIdx = fileMatch.index;
    const endIdx = startIdx + full.length;
    if (covered.some(([cStart, cEnd]) => startIdx < cEnd && endIdx > cStart)) continue;
    const suffixMatch = /:(\d+)(?::(\d+))?$/.exec(full);
    const rawPath = suffixMatch ? full.slice(0, full.length - suffixMatch[0].length) : full;
    const line = suffixMatch ? Number(suffixMatch[1]) : undefined;
    const column = suffixMatch?.[2] ? Number(suffixMatch[2]) : undefined;
    links.push({
      range: {
        start: { x: startIdx + 1, y: bufferLineNumber },
        end: { x: endIdx, y: bufferLineNumber },
      },
      text: full,
      activate: () => {
        const targetPath = resolveTerminalTargetPath(rawPath, workingDirectory);
        const label = targetPath.split(/[/\\]/).filter(Boolean).pop() ?? targetPath;
        useAppStore.getState().openEditorFile(targetPath, label, {
          ...(line ? { line } : {}),
          ...(column ? { column } : {}),
          exact: true,
        });
      },
    });
  }
  return links;
}


export interface TerminalPanelHandle {
  create: (shellProfile?: TerminalShellProfileName) => Promise<void>;
  close: (id: string) => Promise<boolean>;
  refresh: () => Promise<void>;
  clear: () => Promise<void>;
  split: () => Promise<void>;
  closeSplit: () => void;
  hasSplit: () => boolean;
}

export interface TerminalPanelProps {
  visible?: boolean;
  hostLocation?: "bottom" | "right";
  externalTabs?: boolean;
  tabHosts?: Record<string, HTMLElement>;
  tabInteractions?: (id: string) => HTMLAttributes<HTMLDivElement>;
  onTabsChanged?: (tabs: TerminalTabSummary[]) => void;
  onSplitChanged?: (isSplit: boolean) => void;
  onTabClosed?: (id: string, wasActive: boolean) => void;
  onLastTabClosed?: () => void;
  onActivateTab?: () => void;
  tabIdPrefix?: string;
  panelId?: string;
}

export const TerminalPanel = forwardRef<TerminalPanelHandle, TerminalPanelProps>(function TerminalPanel({
  visible = true, hostLocation, externalTabs = false, tabHosts, tabInteractions, onTabsChanged, onSplitChanged, onTabClosed, onLastTabClosed,
  onActivateTab, tabIdPrefix = "terminal-tab", panelId = "terminal-panel",
}, ref) {
  const { locale, t: tr, formatMessage } = useI18n();
  const trRef = useRef(tr);
  trRef.current = tr;
  const prevLocaleRef = useRef(locale);
  const fallbackIntroOnlyRef = useRef(false);
  const panelRef = useRef<HTMLDivElement>(null);
  const tabListRef = useRef<HTMLDivElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<XtermLike | null>(null);
  const fitRef = useRef<FitAddonLike | null>(null);
  const activeRef = useRef<string | null>(null);
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const clearActiveTerminalRef = useRef<() => Promise<void>>(async () => {});
  const searchInputRef = useRef<HTMLInputElement>(null);
  const openTerminalSearchRef = useRef<() => void>(() => {});
  const [searchOpen, setSearchOpen] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [dragOverSessionId, setDragOverSessionId] = useState<string | null>(null);
  const [splitSessionId, setSplitSessionId] = useState<string | null>(null);
  const splitSessionRef = useRef<string | null>(null);
  splitSessionRef.current = splitSessionId;
  const [awaitingSplitSession, setAwaitingSplitSession] = useState(false);
  const pendingSplitCreationRef = useRef<{
    sourceSessionId: string;
    ownerConversationId: string;
    knownIds: Set<string>;
    timerId: number | null;
  } | null>(null);
  const splitActiveTerminalRef = useRef<() => Promise<void>>(async () => {});
  const [liveCwdBySession, setLiveCwdBySession] = useState<Record<string, string>>({});
  const [dismissedWorkspaceWarningKey, setDismissedWorkspaceWarningKey] = useState<string | null>(null);
  const [userInteractedSessionIds, setUserInteractedSessionIds] = useState<ReadonlySet<string>>(() => new Set());
  const userInteractedSessionIdsRef = useRef(userInteractedSessionIds);
  userInteractedSessionIdsRef.current = userInteractedSessionIds;
  const markUserInteraction = (sessionId?: string | null) => {
    if (!sessionId || userInteractedSessionIdsRef.current.has(sessionId)) return;
    const next = new Set(userInteractedSessionIdsRef.current);
    next.add(sessionId);
    userInteractedSessionIdsRef.current = next;
    setUserInteractedSessionIds(next);
  };
  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
    sessionId: string | null;
    viewKey: string;
    selectedText: string;
  } | null>(null);
  const contextMenuOpenRef = useRef(false);
  contextMenuOpenRef.current = Boolean(contextMenu);
  const focusTerminalIfIdle = () => {
    if (!visibleRef.current || contextMenuOpenRef.current) return;
    const active = document.activeElement;
    if (active instanceof Element && active.closest('[role="menu"], [role="dialog"], [role="listbox"]')) return;
    termRef.current?.focus?.();
  };
  const sessionShellProfileRef = useRef<Record<string, TerminalShellProfileName>>({});
  const [searchQuery, setSearchQuery] = useState("");
  const [searchMatches, setSearchMatches] = useState<TerminalBufferMatch[]>([]);
  const [searchIndex, setSearchIndex] = useState(0);
  const terminalViewsRef = useRef(new Map<string, TerminalView>());
  const terminalModulesRef = useRef<{
    Terminal: typeof import("@xterm/xterm").Terminal;
    FitAddon: typeof import("@xterm/addon-fit").FitAddon;
    Unicode11Addon?: typeof import("@xterm/addon-unicode11").Unicode11Addon;
    WebglAddon?: typeof import("@xterm/addon-webgl").WebglAddon;
  } | null>(null);
  const outputBuffersRef = useRef<Map<string, BoundedTerminalBuffer>>(new Map());
  const outputCursorRef = useRef<Record<string, number>>({});
  const getOrCreateOutputBuffer = (id: string): BoundedTerminalBuffer => {
    let buffer = outputBuffersRef.current.get(id);
    if (!buffer) {
      buffer = new BoundedTerminalBuffer();
      outputBuffersRef.current.set(id, buffer);
    }
    return buffer;
  };
  const readOutputBuffer = (id: string): string => outputBuffersRef.current.get(id)?.read() ?? "";
  const setOutputBufferText = (id: string, text: string): void => {
    getOrCreateOutputBuffer(id).replace(text);
  };
  const appendOutputBufferText = (id: string, chunk: string): void => {
    getOrCreateOutputBuffer(id).append(chunk);
  };
  const deleteOutputBuffer = (id: string): void => {
    outputBuffersRef.current.delete(id);
  };
  const hasOutputBuffer = (id: string): boolean => outputBuffersRef.current.has(id);
  const clearPendingSplitCreation = () => {
    const pending = pendingSplitCreationRef.current;
    if (pending?.timerId !== null && pending?.timerId !== undefined) {
      window.clearTimeout(pending.timerId);
    }
    pendingSplitCreationRef.current = null;
    if (mountedRef.current) setAwaitingSplitSession(false);
  };
  const refreshEpochRef = useRef(0);
  const inputQueueRef = useRef<Record<string, string[]>>({});
  const webLineRef = useRef("");
  const mountedRef = useRef(true);
  const refreshSessionsRef = useRef<(options?: { preserveStatus?: boolean }) => Promise<void>>(async () => {});
  const terminalSessions = useAppStore(useShallow((s) => {
    const ownerId = resolveTerminalOwnerId(s);
    if (ownerId === null) return [];
    return s.terminalSessions.filter((session) => matchesTerminalSessionOwner(session, s));
  }));
  const activeTerminalSessionId = useAppStore((s) => s.activeTerminalSessionId);
  const conversationId = useAppStore((s) => resolveTerminalOwnerId(s));
  const workingDirectory = useAppStore((s) => s.workingDirectory);
  const backendConnected = useAppStore((s) => s.isConnected);
  const terminalTransportReady = Boolean(isDesktop() && conversationId) || backendConnected;
  const resolvedTheme = useAppStore((s) => s.resolvedTheme);
  const terminalSnapshots = useAppStore(useShallow((s) => {
    const ownerId = resolveTerminalOwnerId(s);
    if (ownerId === null) return [];
    return Object.values(s.terminalSnapshots).filter((snapshot) => matchesTerminalSessionOwner(snapshot, s));
  }));
  // The terminal only needs conversation identity for retiring orphaned
  // xterm views. Subscribing to the full conversation objects makes every
  // streamed message re-render this panel, even while it is hidden.
  const conversationIdsKey = useAppStore((s) => s.conversations.map((conversation) => conversation.id).join("\0"));
  const activeConversationMeta = useAppStore(useShallow((s) => {
    const conv = s.conversations.find((item) => item.id === s.conversationId);
    if (!conv) return null;
    return {
      id: conv.id,
      projectId: conv.projectId ?? null,
      workspaceRoot: conv.workspaceRoot ?? "",
      executionCwd: conv.executionCwd ?? "",
      worktreePath: conv.worktreePath ?? "",
      gitIsolated: Boolean(conv.gitIsolated),
    };
  }));
  const recentWorkspaces = useAppStore((s) => s.recentWorkspaces);
  const activeTerminalIdRef = useRef<string | null>(activeTerminalSessionId);
  activeTerminalIdRef.current = activeTerminalSessionId;
  const conversationIdSnapshotRef = useRef<string | null>(conversationId);
  conversationIdSnapshotRef.current = conversationId;
  useEffect(() => registerTerminalSnapshotReader(() => {
    const activeId = activeTerminalIdRef.current;
    const ownerId = conversationIdSnapshotRef.current || "";
    const view = (activeId ? terminalViewsRef.current.get(activeId) : undefined)
      ?? terminalViewsRef.current.get(`fallback:${ownerId}`);
    if (!view) return "";
    const buffer = view.term.buffer?.active;
    if (buffer && typeof buffer.length === "number" && typeof buffer.getLine === "function" && buffer.length > 0) {
      const start = Math.max(0, buffer.length - 120);
      const lines: string[] = [];
      for (let i = start; i < buffer.length; i += 1) {
        lines.push(buffer.getLine(i)?.translateToString(true) ?? "");
      }
      while (lines.length > 0 && !lines[lines.length - 1].trim()) lines.pop();
      const text = lines.join("\n").trim();
      if (text) return text;
    }
    return view.outputBuffer.read().trim();
  }), []);
  const [booting, setBooting] = useState(true);
  const [loadedConversationId, setLoadedConversationId] = useState<string | null>(null);
  const [autoCreating, setAutoCreating] = useState(false);
  const creatingRef = useRef(false);
  const [terminalReady, setTerminalReady] = useState(false);
  const [statusNotice, setStatusNotice] = useState<TerminalNotice | null>(null);
  const statusMessage = statusNotice
    ? (statusNotice.kind === "raw" ? statusNotice.text : tr(statusNotice.key, statusNotice.values))
    : "";
  const removalFeedback = useAppStore((s) => {
    const ownerId = resolveTerminalOwnerId(s);
    const bucket = terminalFeedbackBucketKey(ownerId, s.workingDirectory);
    return bucket ? s.terminalRemovalFeedbackByConversation[bucket] ?? null : null;
  });
  const removalMessage = removalFeedback
    ? (removalFeedback.messageKey ? tr(removalFeedback.messageKey, removalFeedback.messageValues) : removalFeedback.message)
    : "";
  const terminatingTerminalSessions = useAppStore((s) => s.terminatingTerminalSessions);
  const autoCreateAttemptedRef = useRef(false);
  const pendingLoginCommandRef = useRef<string | null>(null);
  const pendingLoginTimerRef = useRef<number | null>(null);
  const pendingTaskRequestRef = useRef<PendingWorkspaceTaskRequest | null>(null);
  const awaitingTaskSessionRef = useRef<{ request: PendingWorkspaceTaskRequest; knownIds: Set<string> } | null>(null);
  const pendingTaskTimerRef = useRef<number | null>(null);

  const activeSession = conversationId === null ? null : (
    terminalSessions.find((session) => (
      session.id === activeTerminalSessionId && (session.conversationId ?? "") === conversationId
    )) ?? null
  );
  const visibleSplit = resolveVisibleSplitPanes(
    activeTerminalSessionId,
    splitSessionId,
    terminalSessions.map((session) => session.id),
  );
  const hasSplit = Boolean(visibleSplit.secondaryId);
  const isCurrentConversation = (owner: string, workspaceRoot = workingDirectory) => {
    const state = useAppStore.getState();
    return mountedRef.current
      && resolveTerminalOwnerId(state) === owner
      && workspaceRootsEqual(state.workingDirectory, workspaceRoot);
  };

  const removeMirroredTerminal = (sessionId: string, conversationOwner: string) => {
    if (!usesDesktopPtyForOwner(conversationOwner)) return;
    // The Electron process owns and kills the real PTY. The backend only owns
    // its reconnectable mirror, so delete that mirror through the existing
    // terminal.kill lifecycle after the local PTY has been removed. Without
    // this, deleted/restarted PowerShell tabs remain visible to agent tools as
    // stale external terminal sessions.
    sendClientCommand(
      {
        type: "terminal.kill",
        session_id: sessionId,
        conversation_id: conversationOwner,
      },
      { silent: true },
    );
  };

  useEffect(() => {
    activeRef.current = activeTerminalSessionId;
  }, [activeTerminalSessionId]);

  useEffect(() => {
    mountedRef.current = true;
    let disposed = false;
    Promise.all([
      import("@xterm/xterm"),
      import("@xterm/addon-fit"),
      import("@xterm/addon-unicode11").catch(() => null),
      import("@xterm/addon-webgl").catch(() => null),
    ])
      .then(async ([{ Terminal }, { FitAddon }, unicodeMod, webglMod]) => {
        if (disposed || !containerRef.current) return;
        terminalModulesRef.current = {
          Terminal,
          FitAddon,
          Unicode11Addon: unicodeMod?.Unicode11Addon,
          WebglAddon: webglMod?.WebglAddon,
        };
        await redrawActiveSession();
        if (disposed || !containerRef.current) return;
        setTerminalReady(true);
        requestAnimationFrame(() => {
          safeFit();
          focusTerminalIfIdle();
        });
      })
      .catch((error) => {
        setStatusNotice(keyNotice("terminal.status.uiLoadFailed", { error: String(error) }));
      });

    return () => {
      disposed = true;
      mountedRef.current = false;
      refreshEpochRef.current += 1;
      clearPendingSplitCreation();
      for (const view of terminalViewsRef.current.values()) {
        cancelPendingViewWrites(view);
        view.term.dispose();
      }
      terminalViewsRef.current.clear();
      terminalModulesRef.current = null;
      setTerminalReady(false);
    };
  }, []);

  const appearanceColors = useAppStore((s) => s.appearanceColors);
  const appearanceThemes = useAppStore((s) => s.appearanceThemes);
  useEffect(() => {
    let current = true;
    const apply = () => {
      if (!current) return;
      const theme = terminalTheme();
      for (const view of terminalViewsRef.current.values()) { view.term.options.theme = theme; view.term.options.fontFamily = terminalFontFamily(); }
      void redrawActiveSession(); safeFit();
    };
    void prepareThemeFonts(appearanceThemes[resolvedTheme]?.fonts).then(apply);
    return () => { current = false; };
  }, [resolvedTheme, appearanceColors, appearanceThemes]);

  // Follow the Appearance-tab code zoom: xterm needs a numeric px, so re-read
  // the scaled token and re-fit the grid.
  const codeTextScale = useAppStore((s) => s.codeTextScale);
  const codeFontBase = useAppStore((s) => s.codeFontBase);
  useEffect(() => {
    for (const view of terminalViewsRef.current.values()) view.term.options.fontSize = terminalFontSize();
    safeFit();
  }, [codeTextScale, codeFontBase]);

  useEffect(() => {
    const resizeObserver = new ResizeObserver(() => {
      safeFit();
    });
    if (containerRef.current) resizeObserver.observe(containerRef.current);
    return () => resizeObserver.disconnect();
  }, []);

  useEffect(() => {
    if (!visible || !terminalReady) return;
    safeFit();
  }, [visible, terminalReady]);

  useEffect(() => {
    const ws = getWebSocket();
    const unsub = ws?.subscribe((msg) => {
      const e = msg as {
        type?: string;
        session_id?: string;
        pid?: number;
        shell?: string;
        cwd?: string;
        is_alive?: boolean;
        started_at?: number;
        terminal_mode?: string;
        data?: string;
        start_cursor?: number;
        end_cursor?: number;
        output?: string;
        output_chars?: number;
        total_output_chars?: number;
        output_start_cursor?: number;
        output_end_cursor?: number;
        truncated?: boolean;
        error?: string;
        command?: string;
        exit_code?: number | null;
        exit_signal?: number | string | null;
        exited_at?: number;
        cleanup_pending?: boolean;
        cleanup_reason?: string;
        name?: string;
        args?: { command?: string };
        result_kind?: string;
        status?: string;
        summary?: string;
        conversation_id?: string;
        workspace_root?: string;
        sessions?: Array<{
          session_id?: string;
          pid?: number;
          shell?: string;
          cwd?: string;
          is_alive?: boolean;
          started_at?: number;
          exit_code?: number | null;
          exit_signal?: number | string | null;
          exited_at?: number;
          cleanup_pending?: boolean;
          cleanup_reason?: string;
          terminal_mode?: string;
          conversation_id?: string;
        }>;
      };
      const storeState = useAppStore.getState();
      const eventOwner = e.conversation_id?.trim() || "";
      const activeOwner = resolveTerminalOwnerId(storeState);
      if (e.type?.startsWith("terminal.")) {
        if (activeOwner === null || eventOwner !== activeOwner) return;
        if (eventOwner === "" && (
          typeof e.workspace_root !== "string"
          || !e.workspace_root.trim()
          || !workspaceRootsEqual(e.workspace_root, storeState.workingDirectory)
        )) return;
      }
      if (e.type === "terminal.output" && e.session_id && e.data) {
        if (storeState.terminatingTerminalSessions[e.session_id]) return;
        appendOutput(e.session_id, e.data, e.start_cursor, e.end_cursor, eventOwner);
      } else if (e.type === "terminal.output" && e.output != null) {
        fallbackIntroOnlyRef.current = false;
        appendOutput("web-fallback", `${e.output}\r\n[exit ${terminalExitCodeLabel(e.exit_code)}]\r\n$ `, undefined, undefined, eventOwner);
      } else if (e.type === "terminal.created" && e.session_id && eventOwner === "") {
        storeState.upsertTerminalSession({
          id: e.session_id,
          conversationId: "",
          workspaceRoot: e.workspace_root,
          pid: e.pid,
          shell: e.shell ?? "",
          cwd: e.cwd ?? storeState.workingDirectory ?? "",
          status: "running",
          createdAt: Date.now(),
          terminalMode: e.terminal_mode === "pty" ? "pty" : "pipe",
        });
        storeState.setActiveTerminalSession(e.session_id);
      } else if (e.type === "terminal.exit" && e.session_id) {
        if (storeState.terminatingTerminalSessions[e.session_id]) return;
        if (eventOwner === "") {
          const current = storeState.terminalSessions.find((session) => session.id === e.session_id);
          if (current && current.status !== "exited") {
            storeState.upsertTerminalSession({
              ...current,
              status: "exited",
              exitCode: e.exit_code,
              exitSignal: e.exit_signal,
              exitedAt: e.exited_at ?? Date.now(),
            });
          }
        }
        appendOutput(e.session_id, `\r\n[Process exited with code ${terminalExitCodeLabel(e.exit_code)}]\r\n`, undefined, undefined, eventOwner);
      } else if (e.type === "terminal.killed" && e.session_id) {
        if (eventOwner === "") storeState.removeTerminalSession(e.session_id);
        deleteOutputBuffer(e.session_id);
        delete outputCursorRef.current[e.session_id];
        delete sessionShellProfileRef.current[e.session_id];
        disposeTerminalView(e.session_id);
      } else if (e.type === "terminal.list") {
        if (eventOwner === "" && Array.isArray(e.sessions)) {
          const sessions: TerminalSessionInfo[] = e.sessions
            .filter((session) => (
              typeof session.session_id === "string"
              && session.session_id.length > 0
              && (session.conversation_id ?? "").trim() === ""
            ))
            .map((session) => ({
              id: session.session_id!,
              conversationId: "",
              workspaceRoot: e.workspace_root,
              pid: session.pid,
              shell: session.shell ?? "",
              cwd: session.cwd ?? "",
              status: session.is_alive === false ? "exited" : "running",
              createdAt: session.started_at ? session.started_at * 1000 : undefined,
              exitCode: session.exit_code,
              exitSignal: session.exit_signal,
              exitedAt: session.exited_at,
              cleanupPending: session.cleanup_pending,
              cleanupReason: session.cleanup_reason,
              terminalMode: session.terminal_mode === "pty" ? "pty" : "pipe",
            }));
          storeState.setTerminalSessions(sessions);
          for (const terminal of sessions) {
            sendClientCommand({
              type: "terminal.snapshot.request",
              session_id: terminal.id,
              conversation_id: "",
              workspace_root: storeState.workingDirectory || undefined,
            });
          }
        }
        if (mountedRef.current) setBooting(false);
      } else if (e.type === "terminal.snapshot" && e.session_id && eventOwner === "") {
        storeState.upsertTerminalSnapshot({
          id: e.session_id,
          conversationId: "",
          workspaceRoot: e.workspace_root,
          pid: e.pid,
          shell: e.shell ?? "",
          cwd: e.cwd ?? "",
          status: e.is_alive === false ? "exited" : "running",
          exitCode: e.exit_code,
          exitSignal: e.exit_signal,
          exitedAt: e.exited_at,
          cleanupPending: e.cleanup_pending,
          cleanupReason: e.cleanup_reason,
          terminalMode: e.terminal_mode === "pty" ? "pty" : "pipe",
          output: e.output ?? "",
          outputChars: e.output_chars,
          totalOutputChars: e.total_output_chars,
          outputStartCursor: e.output_start_cursor,
          outputEndCursor: e.output_end_cursor,
          truncated: e.truncated,
          capturedAt: Date.now(),
          error: e.error,
        });
      }
    });

    let desktopDataCleanup: (() => void) | undefined;
    if (isDesktop()) {
      const d = desktop();
      desktopDataCleanup = d?.pty.onData(({ sessionId, conversationId: owner, data, startCursor, endCursor }) => {
        if (!owner || useAppStore.getState().terminatingTerminalSessions[sessionId]) return;
        const acceptedCursor = outputCursorRef.current[sessionId];
        if (endCursor != null && acceptedCursor != null && endCursor <= acceptedCursor) return;
        appendOutput(sessionId, data, startCursor, endCursor, owner);
      }) as (() => void) | undefined;
    }

    return () => {
      unsub?.();
      desktopDataCleanup?.();
    };
  }, []);

  useEffect(() => {
    autoCreateAttemptedRef.current = false;
    webLineRef.current = "";
    fallbackIntroOnlyRef.current = false;
    clearPendingSplitCreation();
    setSplitSessionId(null);
    setContextMenu(null);
    setDragOverSessionId(null);
    deleteOutputBuffer("web-fallback");
    disposeTerminalView(`fallback:${conversationId || ""}`);
    // restoreWorkbenchState has already projected the target conversation's
    // cached sessions and preferred terminal. Keep them visible until the
    // authoritative list for this owner arrives and reconciles the cache.
  }, [conversationId, workingDirectory]);

  useEffect(() => {
    if (!terminalTransportReady) {
      refreshEpochRef.current += 1;
      setBooting(true);
      setLoadedConversationId(null);
      return;
    }
    void refreshSessionsRef.current();
  }, [conversationId, workingDirectory, terminalTransportReady]);

  useEffect(() => {
    onSplitChanged?.(hasSplit);
  }, [hasSplit, onSplitChanged]);

  useEffect(() => {
    const pending = pendingSplitCreationRef.current;
    if (!pending) return;
    if (conversationId === null || conversationId !== pending.ownerConversationId) {
      clearPendingSplitCreation();
      return;
    }
    const arrived = terminalSessions.find(
      (session) => (session.conversationId ?? "") === pending.ownerConversationId
        && !pending.knownIds.has(session.id)
        && session.id !== pending.sourceSessionId,
    );
    if (arrived) {
      clearPendingSplitCreation();
      splitSessionRef.current = pending.sourceSessionId;
      setSplitSessionId(pending.sourceSessionId);
      if (useAppStore.getState().activeTerminalSessionId !== arrived.id) {
        useAppStore.getState().setActiveTerminalSession(arrived.id);
      }
    }
  }, [terminalSessions, conversationId]);

  useEffect(() => {
    if (!creatingRef.current && !autoCreating && !awaitingSplitSession && splitSessionId && !visibleSplit.secondaryId) {
      setSplitSessionId(null);
    }
  }, [autoCreating, awaitingSplitSession, splitSessionId, visibleSplit.secondaryId]);

  useEffect(() => {
    if (!activeTerminalSessionId && terminalSessions.length > 0) {
      useAppStore.getState().setActiveTerminalSession(terminalSessions[0].id);
    }
  }, [activeTerminalSessionId, terminalSessions]);

  useEffect(() => {
    redrawActiveSession();
    const frame = requestAnimationFrame(() => {
      safeFit();
      focusTerminalIfIdle();
    });
    return () => cancelAnimationFrame(frame);
  }, [activeTerminalSessionId, splitSessionId, activeSession?.terminalMode, workingDirectory, conversationId]);

  useEffect(() => {
    if (activeSession && statusNotice?.kind === "key" && statusNotice.key === "terminal.status.startingBackendShell") {
      setStatusNotice(null);
    }
  }, [activeSession, statusNotice]);

  useEffect(() => {
    if (prevLocaleRef.current === locale) return;
    prevLocaleRef.current = locale;
    if (!terminalReady || activeRef.current) return;
    const state = useAppStore.getState();
    const owner = resolveTerminalOwnerId(state);
    const view = terminalViewsRef.current.get(`fallback:${owner ?? ""}`);
    if (!view) return;
    if (fallbackIntroOnlyRef.current && hasOutputBuffer("web-fallback") && !webLineRef.current) {
      const nextIntro = `${tr("terminal.runner.intro")}\r\n$ `;
      setOutputBufferText("web-fallback", nextIntro);
      cancelPendingViewWrites(view);
      view.term.reset();
      view.outputBuffer.clear();
      writeViewOutputImmediate(view, nextIntro);
      return;
    }
    if (!hasOutputBuffer("web-fallback") && owner !== null && state.workingDirectory) {
      cancelPendingViewWrites(view);
      view.term.reset();
      view.term.writeln(
        booting || autoCreating
          ? tr("terminal.placeholder.starting")
          : tr("terminal.placeholder.empty"),
      );
    }
  }, [locale, terminalReady, booting, autoCreating, tr]);

  useEffect(() => {
    const onVisibilityFit = () => {
      requestAnimationFrame(() => {
        safeFit();
        focusTerminalIfIdle();
      });
    };
    window.addEventListener("focus", onVisibilityFit);
    document.addEventListener("visibilitychange", onVisibilityFit);
    return () => {
      window.removeEventListener("focus", onVisibilityFit);
      document.removeEventListener("visibilitychange", onVisibilityFit);
    };
  }, []);

  useEffect(() => {
    const queueFromGlobal = () => {
      const cmd = consumeTerminalLoginCommand();
      if (cmd) pendingLoginCommandRef.current = cmd;
      setLoginTrigger(value => value + 1);
    };
    const initial = consumeTerminalLoginCommand();
    if (initial) pendingLoginCommandRef.current = initial;
    window.addEventListener(runTerminalLoginCommandEvent, queueFromGlobal);
    return () => {
      window.removeEventListener(runTerminalLoginCommandEvent, queueFromGlobal);
      if (pendingLoginTimerRef.current !== null) {
        window.clearTimeout(pendingLoginTimerRef.current);
        pendingLoginTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    const queueTask = () => {
      const req = consumeTerminalTask();
      if (req) pendingTaskRequestRef.current = req;
      setTaskTrigger(value => value + 1);
    };
    const initialTask = consumeTerminalTask();
    if (initialTask) pendingTaskRequestRef.current = initialTask;
    window.addEventListener(RUN_TERMINAL_TASK_EVENT, queueTask);
    return () => {
      window.removeEventListener(RUN_TERMINAL_TASK_EVENT, queueTask);
      if (pendingTaskTimerRef.current !== null) {
        window.clearTimeout(pendingTaskTimerRef.current);
        pendingTaskTimerRef.current = null;
      }
    };
  }, []);

  const [loginTrigger, setLoginTrigger] = useState(0);
  const [taskTrigger, setTaskTrigger] = useState(0);

  useEffect(() => {
    const state = useAppStore.getState();
    const resolveTaskOwner = (req: PendingWorkspaceTaskRequest) =>
      req.conversationId || resolveTerminalOwnerId({ conversationId: null, workingDirectory: req.workspaceRoot }) || "";
    const isTaskOwnerCurrent = (req: PendingWorkspaceTaskRequest) => (
      isCurrentConversation(resolveTaskOwner(req))
      && Boolean(state.workingDirectory)
      && workspaceRootsEqual(state.workingDirectory, req.workspaceRoot)
    );
    const dispatchTaskToSession = (sessionId: string, req: PendingWorkspaceTaskRequest) => {
      const taskOwner = resolveTaskOwner(req);
      const liveState = useAppStore.getState();
      if (liveState.activeTerminalSessionId !== sessionId) {
        liveState.setActiveTerminalSession(sessionId);
      }
      if (pendingTaskTimerRef.current !== null) {
        window.clearTimeout(pendingTaskTimerRef.current);
      }
      pendingTaskTimerRef.current = window.setTimeout(() => {
        pendingTaskTimerRef.current = null;
        const latest = useAppStore.getState();
        if (
          !isCurrentConversation(taskOwner)
          || !latest.workingDirectory
          || !workspaceRootsEqual(latest.workingDirectory, req.workspaceRoot)
        ) {
          appendOutputLog("Runtime", "info", `Cancelled stale task "${req.label}" after workspace/conversation switch.`);
          return;
        }
        const target = latest.terminalSessions.find(
          (s) => s.id === sessionId && s.status === "running" && (s.conversationId ?? "") === taskOwner,
        );
        if (!target) return;
        markUserInteraction(sessionId);
        writeToSession(sessionId, `${req.executionCommand}\r`);
        termRef.current?.focus?.();
      }, 120);
    };

    const awaiting = awaitingTaskSessionRef.current;
    if (awaiting) {
      const awaitingOwner = resolveTaskOwner(awaiting.request);
      const currentOwner = resolveTerminalOwnerId(state);
      if (
        (currentOwner !== null && currentOwner !== awaitingOwner)
        || (state.workingDirectory && !workspaceRootsEqual(state.workingDirectory, awaiting.request.workspaceRoot))
      ) {
        appendOutputLog("Runtime", "info", `Cancelled stale task "${awaiting.request.label}" after workspace/conversation switch.`);
        awaitingTaskSessionRef.current = null;
      } else {
        const created = state.terminalSessions.find(
          (s) => s.status === "running"
            && (s.conversationId ?? "") === awaitingOwner
            && !awaiting.knownIds.has(s.id),
        );
        if (created) {
          awaitingTaskSessionRef.current = null;
          state.upsertTerminalSession({
            ...created,
            sessionKind: "task",
            taskLabel: awaiting.request.label,
          });
          dispatchTaskToSession(created.id, awaiting.request);
          return;
        }
      }
    }

    const req = pendingTaskRequestRef.current;
    if (!req) return;
    const reqOwner = resolveTaskOwner(req);
    const activeOwner = resolveTerminalOwnerId(state);
    if (
      (activeOwner !== null && activeOwner !== reqOwner)
      || (state.workingDirectory && !workspaceRootsEqual(state.workingDirectory, req.workspaceRoot))
    ) {
      appendOutputLog("Runtime", "info", `Cancelled stale task "${req.label}" after workspace/conversation switch.`);
      pendingTaskRequestRef.current = null;
      return;
    }
    if (!isTaskOwnerCurrent(req)) return;
    if (!visible || !terminalReady || booting || loadedConversationId !== conversationId) return;
    if (creatingRef.current) return;

    // Never inject workspace tasks into a user's interactive shell (which may be running
    // a REPL, pager, or have cd'd away from the workspace). Always spawn a dedicated
    // task-owned terminal session at the task's declared cwd/workspace root.
    pendingTaskRequestRef.current = null;
    const knownIds = new Set(state.terminalSessions.map((s) => s.id));
    if (!usesDesktopPtyForOwner(reqOwner)) {
      awaitingTaskSessionRef.current = { request: req, knownIds };
    }
    autoCreateAttemptedRef.current = true;
    void createSession(undefined, {
      cwd: req.cwd || req.workspaceRoot,
      sessionKind: "task",
      taskLabel: req.label,
    }).then((createdId) => {
      if (!createdId) return;
      const latest = useAppStore.getState();
      if (
        !isCurrentConversation(reqOwner)
        || !latest.workingDirectory
        || !workspaceRootsEqual(latest.workingDirectory, req.workspaceRoot)
      ) {
        appendOutputLog("Runtime", "info", `Cancelled stale task "${req.label}" after workspace/conversation switch.`);
        return;
      }
      dispatchTaskToSession(createdId, req);
    });
  }, [visible, terminalReady, booting, autoCreating, loadedConversationId, conversationId, workingDirectory, terminalSessions, activeTerminalSessionId, taskTrigger]);

  useEffect(() => {
    const cmd = pendingLoginCommandRef.current;
    if (!cmd) return;
    const state = useAppStore.getState();
    const owner = resolveTerminalOwnerId(state);
    if (!isDesktop() || owner === null || !state.workingDirectory) return;
    if (!visible || !terminalReady || booting || loadedConversationId !== conversationId) return;
    const runningSession = (state.activeTerminalSessionId
      ? state.terminalSessions.find(s => s.id === state.activeTerminalSessionId && s.status === "running" && (s.conversationId ?? "") === owner)
      : undefined)
      ?? state.terminalSessions.find(s => s.status === "running" && (s.conversationId ?? "") === owner);
    if (!runningSession) {
      if (!creatingRef.current && termRef.current) {
        autoCreateAttemptedRef.current = true;
        void createSession();
      }
      return;
    }
    pendingLoginCommandRef.current = null;
    if (state.activeTerminalSessionId !== runningSession.id) {
      state.setActiveTerminalSession(runningSession.id);
    }
    if (pendingLoginTimerRef.current !== null) {
      window.clearTimeout(pendingLoginTimerRef.current);
    }
    pendingLoginTimerRef.current = window.setTimeout(() => {
      pendingLoginTimerRef.current = null;
      if (!isCurrentConversation(owner)) return;
      writeToSession(runningSession.id, `${cmd}\r`);
      termRef.current?.focus?.();
    }, 200);
  }, [visible, terminalReady, booting, autoCreating, loadedConversationId, conversationId, terminalSessions, activeTerminalSessionId, loginTrigger]);

  useEffect(() => {
    if (terminalSessions.length > 0) {
      autoCreateAttemptedRef.current = true;
      return;
    }
    if (!visible) {
      autoCreateAttemptedRef.current = false;
      return;
    }
    if (!terminalReady || booting || autoCreating || loadedConversationId !== conversationId
      || autoCreateAttemptedRef.current) return;
    if (!termRef.current) return;
    autoCreateAttemptedRef.current = true;
    void createSession();
  }, [visible, terminalReady, booting, autoCreating, loadedConversationId, conversationId, terminalSessions.length]);

  const refreshSessions = async (options?: { preserveStatus?: boolean }) => {
    const refreshEpoch = ++refreshEpochRef.current;
    const initialState = useAppStore.getState();
    const ownerConversationId = resolveTerminalOwnerId(initialState);
    const ownerWorkspaceRoot = initialState.workingDirectory;
    const isCurrent = () => ownerConversationId !== null && isCurrentConversation(ownerConversationId, ownerWorkspaceRoot) && refreshEpoch === refreshEpochRef.current;
    setBooting(true);
    setLoadedConversationId(null);
    if (!options?.preserveStatus) setStatusNotice(null);
    try {
      if (ownerConversationId === null) {
        useAppStore.getState().setTerminalSessions([]);
        setStatusNotice(keyNotice("terminal.status.selectConversationToOpen"));
        return;
      }
      if (usesDesktopPtyForOwner(ownerConversationId)) {
        const listedSessions = await ptyList(ownerConversationId);
        const sessions = (await Promise.all(listedSessions.map((session) => (
          ptySnapshot(session.sessionId, ownerConversationId, TERMINAL_OUTPUT_BUFFER_CHARS)
        )))).filter((session) => session !== null);
        if (!isCurrent()) return;
        const terminating = useAppStore.getState().terminatingTerminalSessions;
        const visibleSessions = sessions.filter((session) => (
          session.conversationId === ownerConversationId
          && !session.closing
          && !terminating[session.sessionId]
        ));
        for (const session of visibleSessions) {
          if (session.output === undefined) continue;
          const merged = mergeTerminalOutputByCursor(
            session.output,
            session.outputStartCursor,
            session.outputEndCursor,
            readOutputBuffer(session.sessionId),
            outputCursorRef.current[session.sessionId],
          );
          setOutputBufferText(session.sessionId, merged.output);
          if (merged.endCursor != null) outputCursorRef.current[session.sessionId] = merged.endCursor;
          applySnapshotToView(session.sessionId, merged.output, merged.endCursor);
        }
        const normalized: TerminalSessionInfo[] = visibleSessions.map((session) => ({
          id: session.sessionId,
          conversationId: session.conversationId,
          pid: session.pid,
          shell: session.shell,
          cwd: session.cwd,
          status: session.isAlive === false ? "exited" : "running",
          exitCode: session.exitCode,
          exitSignal: session.exitSignal,
          exitedAt: session.exitedAt,
          terminalMode: "pty",
        }));
        useAppStore.getState().setTerminalSessions(normalized);
        const feedbackKey = terminalFeedbackBucketKey(ownerConversationId, useAppStore.getState().workingDirectory);
        const existingFeedback = feedbackKey ? useAppStore.getState().terminalRemovalFeedbackByConversation[feedbackKey] : undefined;
        if (existingFeedback
          && !terminating[existingFeedback.sessionId]
          && !visibleSessions.some((session) => session.sessionId === existingFeedback.sessionId)) {
          useAppStore.getState().setTerminalRemovalFeedback(feedbackKey, null);
        }
        redrawActiveSession();
      } else {
        const result = await sendClientCommandAwaitResult(
          {
            type: "terminal.list",
            conversation_id: ownerConversationId,
            workspace_root: ownerWorkspaceRoot || undefined,
          },
          "terminal.list",
        );
        if (!isCurrent()) return;
        if (!commandResultSucceeded(result)) {
          setStatusNotice(rawOrKeyNotice(result.message, "terminal.status.refreshFailed"));
          return;
        }
      }
      setLoadedConversationId(ownerConversationId);
    } catch (error) {
      if (isCurrent()) setStatusNotice(keyNotice("terminal.status.refreshFailedWithError", { error: String(error) }));
    } finally {
      if (mountedRef.current && refreshEpoch === refreshEpochRef.current) setBooting(false);
    }
  };
  refreshSessionsRef.current = refreshSessions;

  const createSession = async (
    shellProfile?: TerminalShellProfileName,
    options?: { cwd?: string; sessionKind?: "user" | "task"; taskLabel?: string },
  ): Promise<string | null> => {
    if (creatingRef.current) return null;
    const initialState = useAppStore.getState();
    const ownerConversationId = resolveTerminalOwnerId(initialState);
    if (ownerConversationId === null) {
      setStatusNotice(keyNotice("terminal.status.selectConversationToOpen"));
      return null;
    }
    const workspaceRoot = initialState.workingDirectory;
    if (!workspaceRoot) {
      setStatusNotice(keyNotice("terminal.status.openWorkspaceFirst"));
      return null;
    }
    const cwd = options?.cwd || workspaceRoot;
    const isCurrent = () => isCurrentConversation(ownerConversationId, workspaceRoot)
      && workspaceRootsEqual(useAppStore.getState().workingDirectory, workspaceRoot);
    creatingRef.current = true;
    setAutoCreating(true);
    setStatusNotice(null);
    try {
      if (usesDesktopPtyForOwner(ownerConversationId)) {
        const requestedProfile = shellProfile?.trim() || "";
        const session: PtySession | null = requestedProfile
          ? await ptySpawn(cwd, ownerConversationId, { shellProfile: requestedProfile })
          : await ptySpawn(cwd, ownerConversationId);
        if (!session) {
          if (!isCurrent()) return null;
          setStatusNotice(keyNotice("terminal.status.runnerReady"));
          if (!hasOutputBuffer("web-fallback")) {
            setOutputBufferText("web-fallback", `${trRef.current("terminal.runner.intro")}\r\n$ `);
            fallbackIntroOnlyRef.current = true;
          }
          useAppStore.getState().setActiveTerminalSession(null);
          redrawActiveSession();
          requestAnimationFrame(() => { focusTerminalIfIdle(); });
          return null;
        }
        if (shellProfile) {
          sessionShellProfileRef.current[session.sessionId] = shellProfile;
        }
        const terminalSession: TerminalSessionInfo = {
          id: session.sessionId,
          conversationId: session.conversationId,
          pid: session.pid,
          shell: session.shell,
          cwd: session.cwd,
          status: "running",
          createdAt: Date.now(),
          terminalMode: "pty",
          sessionKind: options?.sessionKind ?? "user",
          taskLabel: options?.taskLabel,
        };
        if (!isCurrent()) return null;
        useAppStore.getState().upsertTerminalSession(terminalSession);
        useAppStore.getState().setActiveTerminalSession(session.sessionId);
        requestAnimationFrame(() => {
          safeFit();
          focusTerminalIfIdle();
        });
        return session.sessionId;
      } else {
        const result = await sendClientCommandAwaitResult(
          {
            type: "terminal.create",
            cwd,
            shell: shellProfile || "system",
            conversation_id: ownerConversationId,
            workspace_root: workspaceRoot || undefined,
          },
          "terminal.create",
        );
        if (!isCurrent()) return null;
        if (commandResultSucceeded(result)) {
          setStatusNotice(keyNotice("terminal.status.startingBackendShell"));
        } else {
          clearPendingSplitCreation();
          setStatusNotice(rawOrKeyNotice(result.message, "terminal.status.runnerReady"));
          useAppStore.getState().setActiveTerminalSession(null);
          if (!hasOutputBuffer("web-fallback")) {
            setOutputBufferText("web-fallback", `${trRef.current("terminal.runner.intro")}\r\n$ `);
            fallbackIntroOnlyRef.current = true;
          }
          redrawActiveSession();
        }
        requestAnimationFrame(() => {
          safeFit();
          focusTerminalIfIdle();
        });
        return null;
      }
    } catch (error) {
      clearPendingSplitCreation();
      if (!isCurrent()) return null;
      setStatusNotice(keyNotice("terminal.status.startFailedWithError", { error: String(error) }));
      useAppStore.getState().setActiveTerminalSession(null);
      redrawActiveSession();
      return null;
    } finally {
      creatingRef.current = false;
      if (mountedRef.current) setAutoCreating(false);
    }
  };

  const killSession = async (sessionId: string): Promise<boolean> => {
    const storeState = useAppStore.getState();
    if (storeState.terminatingTerminalSessions[sessionId]) return false;
    const owner = resolveTerminalOwnerId(storeState);
    const feedbackKey = terminalFeedbackBucketKey(owner, storeState.workingDirectory);
    const translateLive = () => (mountedRef.current ? trRef.current : translateApp);
    if (feedbackKey) storeState.setTerminalRemovalFeedback(feedbackKey, null);
    const session = storeState.terminalSessions.find((item) => item.id === sessionId);
    if (!session || !matchesTerminalSessionOwner(session, storeState)) return false;
    const workspaceRoot = session.workspaceRoot || storeState.workingDirectory;
    if (session && usesDesktopPtyForOwner(session.conversationId)) {
      storeState.markTerminalSessionTerminating(sessionId, session.conversationId);
      setStatusNotice(null);
      // Remove the tab immediately on the UI thread; keep xterm disposal and
      // backend mirror cleanup pending until the background process-group kill settles.
      if (resolveTerminalOwnerId(useAppStore.getState()) === owner) {
        useAppStore.getState().removeTerminalSession(sessionId);
      }
      void (async () => {
        try {
          const removed = session.status === "exited"
            ? await ptyAckExit(sessionId, session.conversationId)
            : await ptyKill(sessionId, session.conversationId);
          const currentStore = useAppStore.getState();
          currentStore.releaseTerminalSessionTerminating(sessionId);
          if (!removed) {
            currentStore.restoreFailedTerminalSession(session.conversationId, session, {
              sessionId,
              message: translateLive()("未能确认终端已删除，请重试。"),
              messageKey: "未能确认终端已删除，请重试。",
              hostLocation,
            });
            if (mountedRef.current && resolveTerminalOwnerId(useAppStore.getState()) === session.conversationId) {
              await refreshSessionsRef.current();
            }
            return;
          }
          deleteOutputBuffer(sessionId);
          delete outputCursorRef.current[sessionId];
          delete sessionShellProfileRef.current[sessionId];
          disposeTerminalView(sessionId);
          removeMirroredTerminal(sessionId, session.conversationId);
        } catch (error) {
          const currentStore = useAppStore.getState();
          currentStore.releaseTerminalSessionTerminating(sessionId);
          const values = { error: String(error) };
          currentStore.restoreFailedTerminalSession(session.conversationId, session, {
            sessionId,
            message: translateLive()("terminal.status.stopFailedWithError", values),
            messageKey: "terminal.status.stopFailedWithError",
            messageValues: values,
            hostLocation,
          });
        }
      })();
      return true;
    }
    const targetOwner = session?.conversationId ?? owner ?? "";
    const terminatingBucket = terminalFeedbackBucketKey(targetOwner, storeState.workingDirectory);
    if (terminatingBucket) storeState.markTerminalSessionTerminating(sessionId, terminatingBucket);
    try {
      const state = useAppStore.getState();
      try {
        const result = await sendClientCommandAwaitResult(
          {
            type: "terminal.kill",
            session_id: sessionId,
            conversation_id: targetOwner,
            workspace_root: workspaceRoot || undefined,
          },
          "terminal.kill",
        );
        if (!commandResultSucceeded(result)) {
          if (feedbackKey) {
            useAppStore.getState().setTerminalRemovalFeedback(feedbackKey, result.message
              ? {
                sessionId,
                message: result.message,
                hostLocation,
              }
              : {
                sessionId,
                message: translateLive()("terminal.status.stopFailed"),
                messageKey: "terminal.status.stopFailed",
                hostLocation,
              });
          }
          return false;
        }
        return true;
      } catch (error) {
        const values = { error: String(error) };
        if (feedbackKey) {
          useAppStore.getState().setTerminalRemovalFeedback(feedbackKey, {
            sessionId,
            message: translateLive()("terminal.status.stopFailedWithError", values),
            messageKey: "terminal.status.stopFailedWithError",
            messageValues: values,
            hostLocation,
          });
        }
        return false;
      }
    } finally {
      useAppStore.getState().releaseTerminalSessionTerminating(sessionId);
    }
  };

  const restartSession = async (sessionId: string) => {
    const state = useAppStore.getState();
    const session = state.terminalSessions.find((item) => item.id === sessionId);
    if (!session || !matchesTerminalSessionOwner(session, state)) return;
    const workspaceRoot = session.workspaceRoot || state.workingDirectory;
    const owner = session.conversationId;
    setStatusNotice(null);
    try {
      if (!usesDesktopPtyForOwner(owner)) {
        const result = await sendClientCommandAwaitResult(
          {
            type: "terminal.restart",
            session_id: sessionId,
            conversation_id: owner,
            workspace_root: workspaceRoot || undefined,
          },
          "terminal.restart",
        );
        if (!commandResultSucceeded(result)) {
          if (isCurrentConversation(owner, workspaceRoot)) setStatusNotice(rawOrKeyNotice(result.message, "terminal.status.restartFailed"));
          return;
        }
        deleteOutputBuffer(sessionId);
        delete outputCursorRef.current[sessionId];
        delete sessionShellProfileRef.current[sessionId];
        disposeTerminalView(sessionId);
        return;
      }
      const rememberedProfile = sessionShellProfileRef.current[sessionId];
      const replacement = rememberedProfile
        ? await (ptyRestart as (
            id: string,
            ownerId: string,
            opts?: { cwd?: string; shellProfile?: string },
          ) => Promise<PtySession | null>)(sessionId, owner, { shellProfile: rememberedProfile })
        : await ptyRestart(sessionId, owner);
      if (!replacement) {
        if (isCurrentConversation(owner, workspaceRoot)) setStatusNotice(keyNotice("terminal.status.restartFailedCreateNew"));
        return;
      }
      deleteOutputBuffer(sessionId);
      delete outputCursorRef.current[sessionId];
      delete sessionShellProfileRef.current[sessionId];
      if (rememberedProfile) sessionShellProfileRef.current[replacement.sessionId] = rememberedProfile;
      disposeTerminalView(sessionId);
      removeMirroredTerminal(sessionId, owner);
      const terminalSession: TerminalSessionInfo = {
        id: replacement.sessionId,
        conversationId: replacement.conversationId,
        pid: replacement.pid,
        shell: replacement.shell,
        cwd: replacement.cwd,
        status: "running",
        createdAt: Date.now(),
        terminalMode: "pty",
      };
      if (!isCurrentConversation(owner, workspaceRoot)) return;
      const store = useAppStore.getState();
      store.removeTerminalSession(sessionId);
      store.upsertTerminalSession(terminalSession);
      store.setActiveTerminalSession(terminalSession.id);
    } catch (error) {
      if (isCurrentConversation(owner, workspaceRoot)) setStatusNotice(keyNotice("terminal.status.restartFailedWithError", { error: String(error) }));
    }
  };

  const scanBatchForDevServers = (batch: string, owner: string) => {
    if (!isCurrentConversation(owner) || !mightContainLocalDevUrl(batch)) return;
    const found = Array.from(batch.matchAll(DEV_SERVER_URL_RE), (match) => normalizeDetectedUrl(match[0]));
    if (found.length > 0) {
      const store = useAppStore.getState();
      for (const url of found) {
        const port = portFromUrl(url);
        if (port != null) {
          store.addPreviewServer({ port, url, name: `:${port}`, framework: "terminal" });
        }
      }
    }
  };

  const cancelPendingViewWrites = (view: TerminalView) => {
    view.writeGeneration += 1;
    if (view.flushRafId !== null) {
      cancelAnimationFrame(view.flushRafId);
      view.flushRafId = null;
    }
    if (view.flushTimerId !== null) {
      window.clearTimeout(view.flushTimerId);
      view.flushTimerId = null;
    }
    view.flushScheduled = "none";
    view.pendingWrites.length = 0;
    view.pendingWriteChars = 0;
    view.pendingEndCursor = undefined;
    view.inFlightWriteChars = 0;
  };

  const dequeueViewWriteBatch = (view: TerminalView, maxChars: number | null): string => {
    if (view.pendingWrites.length === 0) return "";
    if (maxChars == null || view.pendingWriteChars <= maxChars) {
      const joined = view.pendingWrites.length === 1
        ? view.pendingWrites[0]
        : view.pendingWrites.join("");
      view.pendingWrites.length = 0;
      view.pendingWriteChars = 0;
      return joined;
    }
    const parts: string[] = [];
    let remaining = maxChars;
    let taken = 0;
    while (remaining > 0 && view.pendingWrites.length > 0) {
      const head = view.pendingWrites[0];
      if (head.length <= remaining) {
        parts.push(view.pendingWrites.shift()!);
        remaining -= head.length;
        taken += head.length;
      } else {
        parts.push(head.slice(0, remaining));
        view.pendingWrites[0] = head.slice(remaining);
        taken += remaining;
        remaining = 0;
      }
    }
    view.pendingWriteChars = Math.max(0, view.pendingWriteChars - taken);
    return parts.length === 1 ? parts[0] : parts.join("");
  };

  const scheduleViewFlush = (view: TerminalView, mode: "microtask" | "frame") => {
    if (view.pendingWriteChars === 0) return;
    if (view.flushScheduled === "frame" || (view.flushScheduled === "microtask" && mode === "microtask")) return;
    view.flushScheduled = mode;
    const generation = view.writeGeneration;
    const run = () => {
      if (view.flushRafId !== null) {
        cancelAnimationFrame(view.flushRafId);
        view.flushRafId = null;
      }
      if (view.flushTimerId !== null) {
        window.clearTimeout(view.flushTimerId);
        view.flushTimerId = null;
      }
      if (view.writeGeneration !== generation) return;
      view.flushScheduled = "none";
      flushViewWrites(view, mode === "frame");
    };
    if (mode === "microtask") {
      queueMicrotask(run);
      return;
    }
    if (typeof requestAnimationFrame === "function") {
      view.flushRafId = requestAnimationFrame(run);
    }
    // Fallback timer guarantees background tabs (where rAF is throttled/paused) still drain & ack PTY output.
    view.flushTimerId = window.setTimeout(run, XTERM_FRAME_FALLBACK_MS);
  };

  const flushViewWrites = (view: TerminalView, enforceChunkCap: boolean) => {
    if (view.pendingWriteChars === 0) return;
    if (view.inFlightWriteChars >= XTERM_WRITE_HIGH_WATER_CHARS) {
      return;
    }
    const maxChars = enforceChunkCap || view.inFlightWriteChars > 0
      ? Math.max(1024, Math.min(XTERM_FRAME_CHUNK_CHARS, XTERM_WRITE_HIGH_WATER_CHARS - view.inFlightWriteChars))
      : null;
    const batch = dequeueViewWriteBatch(view, maxChars);
    if (!batch) return;
    const endCursor = view.pendingWriteChars === 0 ? view.pendingEndCursor : undefined;
    if (view.pendingWriteChars === 0) view.pendingEndCursor = undefined;
    const now = performance.now();
    if (now - view.burstWindowStart >= XTERM_IMMEDIATE_FLUSH_WINDOW_MS) {
      view.burstWindowStart = now;
      view.burstFlushesInWindow = 1;
    } else {
      view.burstFlushesInWindow += 1;
    }
    view.outputBuffer.append(batch);
    if (endCursor !== undefined) view.cursor = endCursor;
    view.inFlightWriteChars += batch.length;
    const generation = view.writeGeneration;
    const batchLen = batch.length;
    const targetSessionId = view.sessionId;
    const targetOwner = view.owner;
    let settled = false;
    const onParsed = () => {
      if (settled) return;
      settled = true;
      if (view.writeGeneration !== generation) return;
      view.inFlightWriteChars = Math.max(0, view.inFlightWriteChars - batchLen);
      if (targetSessionId) {
        ackDesktopPtyOutput(targetSessionId, { ...(endCursor !== undefined ? { endCursor } : {}), chars: batchLen }, targetOwner);
      }
      if (view.pendingWriteChars > 0) {
        scheduleViewFlush(view, "frame");
      }
    };
    scanBatchForDevServers(batch, targetOwner);
    view.term.write(batch, onParsed);
    if (view.pendingWriteChars > 0 && view.inFlightWriteChars < XTERM_WRITE_HIGH_WATER_CHARS) {
      scheduleViewFlush(view, "frame");
    }
  };

  const writeViewOutputImmediate = (view: TerminalView, data: string, cursor?: number) => {
    if (!data) {
      if (cursor !== undefined) view.cursor = cursor;
      return;
    }
    view.outputBuffer.append(data);
    if (cursor !== undefined) view.cursor = cursor;
    view.term.write(data);
  };

  const enqueueViewWrite = (view: TerminalView, data: string, cursor?: number) => {
    if (!data) {
      if (cursor !== undefined) view.cursor = cursor;
      return;
    }
    view.pendingWrites.push(data);
    view.pendingWriteChars += data.length;
    if (cursor !== undefined) view.pendingEndCursor = cursor;
    const now = performance.now();
    if (now - view.burstWindowStart >= XTERM_IMMEDIATE_FLUSH_WINDOW_MS) {
      view.burstWindowStart = now;
      view.burstFlushesInWindow = 0;
    }
    const canFlushImmediately = view.flushScheduled === "none"
      && view.inFlightWriteChars === 0
      && view.burstFlushesInWindow < XTERM_IMMEDIATE_FLUSH_BUDGET
      && view.pendingWrites.length === 1;
    if (canFlushImmediately) {
      flushViewWrites(view, false);
      return;
    }
    scheduleViewFlush(view, "frame");
  };

  const appendOutput = (
    sessionId: string, data: string, startCursor?: number, endCursor?: number,
    owner = resolveTerminalOwnerId(useAppStore.getState()) || "",
  ) => {
    let appendedData = data;
    let missingOutput = false;
    const currentCursor = outputCursorRef.current[sessionId];
    if (startCursor != null && endCursor != null) {
      if (currentCursor != null && endCursor <= currentCursor) return;
      if (currentCursor != null && startCursor < currentCursor) {
        appendedData = data.slice(Math.max(0, currentCursor - startCursor));
      }
      if (currentCursor != null && startCursor > currentCursor) {
        // Keep a contiguous suffix until the reconnect snapshot fills the gap.
        setOutputBufferText(sessionId, "");
        missingOutput = true;
      }
      outputCursorRef.current[sessionId] = endCursor;
      appendOutputBufferText(sessionId, appendedData);
    } else {
      appendOutputBufferText(sessionId, appendedData);
    }
    const key = sessionId === "web-fallback" ? `fallback:${owner}` : sessionId;
    const view = terminalViewsRef.current.get(key);
    if (view?.owner === owner) {
      if (missingOutput) {
        cancelPendingViewWrites(view);
        view.term.reset();
        view.outputBuffer.clear();
        view.term.writeln(trRef.current("terminal.output.gapNotice"));
      }
      enqueueViewWrite(view, appendedData, endCursor);
    } else {
      if (sessionId !== "web-fallback" && appendedData.length > 0) {
        ackDesktopPtyOutput(sessionId, { ...(endCursor !== undefined ? { endCursor } : {}), chars: appendedData.length }, owner);
      }
      scanBatchForDevServers(appendedData, owner);
    }
  };

  const runWebFallbackCommand = (command: string) => {
    const state = useAppStore.getState();
    const fallbackOwner = resolveTerminalOwnerId(state);
    if (fallbackOwner === null) {
      setStatusNotice(keyNotice("terminal.status.selectConversationToRun"));
      return;
    }
    if (!state.workingDirectory) {
      setStatusNotice(keyNotice("terminal.status.openWorkspaceFirst"));
      return;
    }
    fallbackIntroOnlyRef.current = false;
    const trimmed = command.trim();
    if (!trimmed) {
      appendOutput("web-fallback", "\r\n$ ", undefined, undefined, fallbackOwner);
      return;
    }
    appendOutput("web-fallback", "\r\n", undefined, undefined, fallbackOwner);
    sendClientCommand({
      type: "terminal.exec",
      command: trimmed,
      cwd: state.workingDirectory || undefined,
      conversation_id: fallbackOwner,
      workspace_root: state.workingDirectory || undefined,
    });
  };

  const writeWebFallbackInput = (input: string) => {
    const term = termRef.current;
    if (!term) return;
    for (const char of input) {
      if (char === "\r" || char === "\n") {
        fallbackIntroOnlyRef.current = false;
        const command = webLineRef.current;
        webLineRef.current = "";
        runWebFallbackCommand(command);
        continue;
      }
      if (char === "\u007f" || char === "\b") {
        fallbackIntroOnlyRef.current = false;
        if (webLineRef.current.length > 0) {
          webLineRef.current = webLineRef.current.slice(0, -1);
          term.write("\b \b");
        }
        continue;
      }
      if (char >= " ") {
        fallbackIntroOnlyRef.current = false;
        webLineRef.current += char;
        term.write(char);
      }
    }
  };

  const disposeTerminalView = (key: string) => {
    const view = terminalViewsRef.current.get(key);
    if (!view) return;
    cancelPendingViewWrites(view);
    if (termRef.current === view.term) { termRef.current = null; fitRef.current = null; }
    view.term.dispose();
    view.host.remove();
    terminalViewsRef.current.delete(key);
  };

  const applySnapshotToView = (sessionId: string, output: string, endCursor?: number) => {
    const view = terminalViewsRef.current.get(sessionId);
    if (!view || !view.hydrated) return;
    if (endCursor !== undefined && view.cursor !== undefined) {
      const startCursor = endCursor - output.length;
      if (endCursor <= view.cursor) {
        // A late snapshot can fill the prefix of an already displayed live
        // suffix without advancing its end cursor. Repaint that recovered
        // contiguous range once; repeated snapshots retain the same bounds.
        if (endCursor === view.cursor && startCursor < view.cursor - view.outputBuffer.length) {
          cancelPendingViewWrites(view);
          view.term.reset();
          view.outputBuffer.clear();
          writeViewOutputImmediate(view, output, endCursor);
        }
        return;
      }
      const skipped = startCursor > view.cursor;
      const gapPrefix = skipped ? `\r\n${trRef.current("terminal.output.gapNotice")}\r\n` : "";
      writeViewOutputImmediate(view, `${gapPrefix}${output.slice(Math.max(0, view.cursor - startCursor))}`, endCursor);
    } else {
      const existing = view.outputBuffer.read();
      if (output.startsWith(existing)) {
        writeViewOutputImmediate(view, output.slice(existing.length), endCursor);
      }
    }
  };

  const ensureSessionView = (
    owner: string,
    sessionId: string | null,
    modules: {
      Terminal: typeof import("@xterm/xterm").Terminal;
      FitAddon: typeof import("@xterm/addon-fit").FitAddon;
      Unicode11Addon?: typeof import("@xterm/addon-unicode11").Unicode11Addon;
      WebglAddon?: typeof import("@xterm/addon-webgl").WebglAddon;
    },
    state: ReturnType<typeof useAppStore.getState>,
    isPrimary: boolean,
  ): TerminalView => {
    const key = sessionId || `fallback:${owner}`;
    const session = state.terminalSessions.find((item) => item.id === sessionId);
    let view = terminalViewsRef.current.get(key);
    if (!view) {
      const host = document.createElement("div");
      host.className = "mc-terminal-session-surface";
      host.dataset.terminalSession = key;
      containerRef.current!.appendChild(host);
      if (sessionId) {
        host.addEventListener("mousedown", () => {
          const curState = useAppStore.getState();
          const next = focusSplitPane(sessionId, curState.activeTerminalSessionId, splitSessionRef.current);
          const clickedView = terminalViewsRef.current.get(sessionId);
          if (clickedView) {
            termRef.current = clickedView.term;
            fitRef.current = clickedView.fit;
          }
          if (next.nextActiveId !== curState.activeTerminalSessionId) {
            const previousPrimary = curState.activeTerminalSessionId
              ? terminalViewsRef.current.get(curState.activeTerminalSessionId)
              : undefined;
            if (clickedView && next.nextSplitId) {
              clickedView.host.dataset.splitPane = "primary";
            }
            if (previousPrimary && next.nextSplitId === curState.activeTerminalSessionId) {
              previousPrimary.host.dataset.splitPane = "secondary";
            }
            activeRef.current = next.nextActiveId;
            splitSessionRef.current = next.nextSplitId;
            setSplitSessionId(next.nextSplitId);
            curState.setActiveTerminalSession(next.nextActiveId);
          }
        });
      }
      const term = new modules.Terminal({
        fontSize: terminalFontSize(), fontFamily: terminalFontFamily(), lineHeight: 1.2, cursorStyle: "bar",
        letterSpacing: 0, cursorBlink: true, convertEol: !sessionId || session?.terminalMode === "pipe",
        allowTransparency: true, scrollback: 8000, theme: terminalTheme(),
      }) as unknown as XtermWithOptions;
      const fit = new modules.FitAddon() as FitAddonLike;
      term.loadAddon(fit);
      if (modules.Unicode11Addon) {
        try {
          const unicode11 = new modules.Unicode11Addon();
          term.loadAddon(unicode11);
          if (term.unicode) term.unicode.activeVersion = "11";
        } catch {
          // Safe fallback to default unicode width tables.
        }
      }
      term.open(host);
      if (modules.WebglAddon && typeof WebGL2RenderingContext !== "undefined") {
        try {
          const webgl = new modules.WebglAddon();
          webgl.onContextLoss?.(() => {
            try {
              webgl.dispose();
            } catch {
              // Ignore teardown races on context loss.
            }
          });
          term.loadAddon(webgl);
        } catch {
          // Safe fallback to default DOM/canvas renderer.
        }
      }
      const writeInput = (input: string) => {
        if (!isCurrentConversation(owner)) return;
        markUserInteraction(sessionId);
        if (sessionId) writeToSession(sessionId, input);
        else if (hasOutputBuffer("web-fallback")) writeWebFallbackInput(input);
      };
      const commandTracker = new TerminalCommandTracker();
      term.parser?.registerOscHandler?.(633, (data: string) => {
        if (sessionId) {
          const oscCwd = parseOsc633Cwd(data);
          if (oscCwd) {
            setLiveCwdBySession((prev) => (prev[sessionId] === oscCwd ? prev : { ...prev, [sessionId]: oscCwd }));
          }
        }
        const line = (term.buffer?.active?.baseY ?? 0) + (term.buffer?.active?.cursorY ?? 0);
        return commandTracker.handleOsc633(data, line);
      });
      term.parser?.registerOscHandler?.(7, (data: string) => {
        if (sessionId) {
          const oscCwd = parseOsc7Cwd(data);
          if (oscCwd) {
            setLiveCwdBySession((prev) => (prev[sessionId] === oscCwd ? prev : { ...prev, [sessionId]: oscCwd }));
          }
        }
        return true;
      });
      const desktopPlatform = isDesktop() ? desktop()!.platformInfo.platform : null;
      const isMacOS = desktopPlatform !== null ? desktopPlatform === "darwin" : navigator.platform.startsWith("Mac");
      const pasteOnCtrlV = desktopPlatform !== null ? desktopPlatform === "win32" : navigator.platform.startsWith("Win");
      term.attachCustomKeyEventHandler?.((event: KeyboardEvent) => {
        if (event.type !== "keydown") return true;
        if (handleWorkspaceRootShortcutRef.current(event, sessionId)) {
          return false;
        }
        const jumpPressed = (isMacOS ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey)
          && event.shiftKey && !event.altKey && (event.key === "ArrowUp" || event.key === "ArrowDown");
        if (jumpPressed) {
          const base = term.buffer?.active?.baseY ?? 0;
          const curLine = base + (term.buffer?.active?.cursorY ?? 0);
          const targetLine = commandTracker.jumpTargetLine(curLine, event.key === "ArrowUp" ? "prev" : "next");
          if (targetLine !== null) {
            event.preventDefault(); event.stopPropagation();
            term.scrollToLine?.(targetLine);
            return false;
          }
        }
        if (isTerminalClearShortcut(event, isMacOS)) {
          if (visibleRef.current && panelRef.current?.contains(document.activeElement)) {
            event.preventDefault(); event.stopPropagation();
            void clearActiveTerminalRef.current();
            return false;
          }
          return true;
        }
        const commandKey = event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey;
        if (commandKey && event.key === "t") {
          event.preventDefault(); event.stopPropagation(); void createSession(); return false;
        }
        const splitPressed = (isMacOS ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey)
          && !event.altKey && !event.shiftKey && event.key === "\\";
        if (splitPressed) {
          event.preventDefault(); event.stopPropagation();
          void splitActiveTerminalRef.current();
          return false;
        }
        const findPressed = (isMacOS ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey)
          && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "f";
        if (findPressed) {
          event.preventDefault(); event.stopPropagation();
          openTerminalSearchRef.current();
          return false;
        }
        if (!isMacOS) {
          const key = event.key.toLowerCase();
          const controlKey = event.ctrlKey && !event.shiftKey && !event.altKey && !event.metaKey;
          const controlShiftKey = event.ctrlKey && event.shiftKey && !event.altKey && !event.metaKey;
          const copy = controlKey && key === "c" && term.hasSelection?.()
            || controlShiftKey && key === "c" || controlKey && key === "insert";
          if (copy) {
            event.preventDefault(); event.stopPropagation(); void copyTerminalSelection(term); return false;
          }
          const paste = pasteOnCtrlV && controlKey && key === "v"
            || controlShiftKey && key === "v"
            || !event.ctrlKey && event.shiftKey && !event.altKey && !event.metaKey && key === "insert";
          if (paste) {
            event.preventDefault(); event.stopPropagation();
            void navigator.clipboard.readText().then((text) => {
              if (!isCurrentConversation(owner)) return;
              if (text.length > 0) term.paste(text);
            }).catch((error) => {
              if (isCurrentConversation(owner)) {
                setStatusNotice(keyNotice("terminal.status.pasteFailedWithError", { error: String(error) }));
              }
            });
            return false;
          }
        }
        const input = !commandKey ? null
          : event.key === "ArrowLeft" || event.key === "ArrowUp" ? "\x01"
          : event.key === "ArrowRight" || event.key === "ArrowDown" ? "\x05"
          : event.key === "Backspace" ? "\x15"
          : event.key === "Delete" ? "\x0b" : null;
        if (input !== null) {
          event.preventDefault(); event.stopPropagation(); writeInput(input); return false;
        }
        return true;
      });
      term.onData(writeInput);
      term.onSelectionChange?.(() => {
        if (useAppStore.getState().workbenchPreferences.terminalCopyOnSelect && term.hasSelection?.()) {
          void copyTerminalSelection(term);
        }
      });
      term.registerLinkProvider?.({
        provideLinks(bufferLineNumber, callback) {
          const line = term.buffer?.active?.getLine?.(bufferLineNumber - 1);
          const lineText = line?.translateToString(true) ?? "";
          const root = useAppStore.getState().workingDirectory;
          const links = extractTerminalLineLinks(lineText, bufferLineNumber, root);
          callback(links.length ? links : undefined);
        },
      });
      view = {
        owner,
        sessionId,
        term,
        fit,
        host,
        hydrated: false,
        outputBuffer: new BoundedTerminalBuffer(),
        commandTracker,
        pendingWrites: [],
        pendingWriteChars: 0,
        inFlightWriteChars: 0,
        writeGeneration: 0,
        flushScheduled: "none",
        flushRafId: null,
        flushTimerId: null,
        burstWindowStart: 0,
        burstFlushesInWindow: 0,
      };
      terminalViewsRef.current.set(key, view);
      if (sessionId) term.onTitleChange((title) => {
        if (terminalViewsRef.current.get(key)?.term === term) {
          useAppStore.getState().setTerminalShellTitle(owner, sessionId, title);
        }
      });
    }
    if (isPrimary) {
      termRef.current = view.term;
      fitRef.current = view.fit;
    }
    view.term.options.convertEol = !sessionId || session?.terminalMode === "pipe";
    if (!sessionId) {
      const runnerOutput = readOutputBuffer("web-fallback");
      if (runnerOutput) {
        if (view.outputBuffer.isEmpty) {
          cancelPendingViewWrites(view);
          view.term.reset();
          writeViewOutputImmediate(view, runnerOutput);
        } else {
          applySnapshotToView(key, runnerOutput);
        }
      } else if (resolveTerminalOwnerId(state) === null || !state.workingDirectory) {
        cancelPendingViewWrites(view);
        view.term.reset();
      } else {
        cancelPendingViewWrites(view);
        view.term.reset();
        view.term.writeln(statusMessage || trRef.current(booting || autoCreating ? "terminal.placeholder.starting" : "terminal.placeholder.empty"));
      }
      view.hydrated = true;
      return view;
    }
    if (!view.hydrated) {
      writeViewOutputImmediate(view, readOutputBuffer(sessionId), outputCursorRef.current[sessionId]);
      view.hydrated = true;
    }
    if (isPrimary) {
      const queued = inputQueueRef.current[sessionId] ?? [];
      if (queued.length > 0) {
        inputQueueRef.current[sessionId] = [];
        for (const chunk of queued) writeToSession(sessionId, chunk);
      }
    }
    return view;
  };

  const redrawActiveSession = async () => {
    const modules = terminalModulesRef.current;
    if (!modules || !containerRef.current) return;
    const requested = useAppStore.getState();
    const fonts = requested.appearanceThemes[requested.resolvedTheme]?.fonts;
    await prepareThemeFonts(fonts);
    if (!containerRef.current) return;
    const state = useAppStore.getState();
    if (fonts !== state.appearanceThemes[state.resolvedTheme]?.fonts) return;
    const owner = resolveTerminalOwnerId(state) || "";
    const sessionId = activeRef.current;
    const key = sessionId || `fallback:${owner}`;
    const ownerSessionIds = state.terminalSessions.filter((item) => matchesTerminalSessionOwner(item, state)).map((item) => item.id);
    const { secondaryId } = resolveVisibleSplitPanes(sessionId, splitSessionRef.current, ownerSessionIds);

    ensureSessionView(owner, sessionId, modules, state, true);
    if (secondaryId) {
      ensureSessionView(owner, secondaryId, modules, state, false);
    }

    for (const [viewKey, existing] of terminalViewsRef.current) {
      if (viewKey === key) {
        existing.host.hidden = false;
        if (secondaryId) existing.host.dataset.splitPane = "primary";
        else delete existing.host.dataset.splitPane;
      } else if (secondaryId && viewKey === secondaryId) {
        existing.host.hidden = false;
        existing.host.dataset.splitPane = "secondary";
      } else {
        existing.host.hidden = true;
        delete existing.host.dataset.splitPane;
      }
    }
    safeFit();
  };

  useEffect(() => {
    if (!terminalReady) return;
    let activeSnapshotWasApplied = false;
    for (const snapshot of terminalSnapshots) {
      // Electron snapshots own PTY hydration; the backend mirror has a
      // separate lifetime and must not replace its authoritative scrollback.
      if (usesDesktopPtyForOwner(snapshot.conversationId) && snapshot.terminalMode === "pty") continue;
      if (snapshot.error) continue;
      const current = readOutputBuffer(snapshot.id);
      const merged = mergeTerminalOutputByCursor(
        snapshot.output, snapshot.outputStartCursor, snapshot.outputEndCursor,
        current, outputCursorRef.current[snapshot.id],
      );
      setOutputBufferText(snapshot.id, merged.output);
      if (merged.endCursor != null) outputCursorRef.current[snapshot.id] = merged.endCursor;
      applySnapshotToView(snapshot.id, merged.output, merged.endCursor);
      if (activeRef.current === snapshot.id) activeSnapshotWasApplied = true;
    }
    if (activeSnapshotWasApplied) redrawActiveSession();
  }, [terminalSnapshots, terminalReady, conversationId]);

  useEffect(() => {
    if (booting || loadedConversationId !== conversationId) return;
    const retained = new Set(terminalSessions.map((session) => session.id));
    for (const [key, view] of terminalViewsRef.current) {
      if (view.owner === conversationId && !key.startsWith("fallback:") && !retained.has(key) && !terminatingTerminalSessions[key]) {
        disposeTerminalView(key);
      }
    }
  }, [terminalSessions, terminatingTerminalSessions, booting, loadedConversationId, conversationId]);

  useEffect(() => {
    const owners = new Set(conversationIdsKey ? conversationIdsKey.split("\0") : []);
    owners.add("");
    for (const [key, view] of terminalViewsRef.current) {
      if (view.owner !== conversationId && !owners.has(view.owner)) {
        disposeTerminalView(key);
        deleteOutputBuffer(key);
        delete outputCursorRef.current[key];
        delete sessionShellProfileRef.current[key];
      }
    }
  }, [conversationIdsKey, conversationId]);

  const writeToSession = (sessionId: string, data: string) => {
    const state = useAppStore.getState();
    const session = state.terminalSessions.find((item) => item.id === sessionId && matchesTerminalSessionOwner(item, state));
    if (!session || session.status === "exited") {
      setStatusNotice(keyNotice("terminal.status.sessionStopped"));
      return;
    }
    if (usesDesktopPtyForOwner(session.conversationId)) {
      void Promise.resolve(ptyWrite(sessionId, data, session.conversationId)).then((written) => {
        if (written === false && isCurrentConversation(session.conversationId)) {
          setStatusNotice(keyNotice("terminal.status.inputNotWritten"));
        }
      }).catch((error) => {
        if (isCurrentConversation(session.conversationId)) {
          setStatusNotice(keyNotice("terminal.status.inputFailedWithError", { error: String(error) }));
        }
      });
    }
    else sendClientCommand({
      type: "terminal.input",
      session_id: sessionId,
      data,
      conversation_id: session.conversationId,
      workspace_root: session.workspaceRoot || state.workingDirectory || undefined,
    });
  };

  const safeFit = () => {
    const container = containerRef.current;
    if (!mountedRef.current || !visibleRef.current || !container || container.clientWidth <= 0 || container.clientHeight <= 0) return;
    const state = useAppStore.getState();
    const sessionId = activeRef.current;
    if (sessionId !== state.activeTerminalSessionId) return;
    const owner = resolveTerminalOwnerId(state) || "";
    const fallbackKey = `fallback:${owner}`;
    for (const [viewKey, view] of terminalViewsRef.current) {
      if (view.owner !== owner || view.host.hidden) continue;
      if (viewKey === fallbackKey) {
        if (sessionId || view.term !== termRef.current || view.fit !== fitRef.current) continue;
        fitTerminalPreservingSelection(view.term, view.fit);
        continue;
      }
      const session = state.terminalSessions.find(item => item.id === viewKey && matchesTerminalSessionOwner(item, state));
      if (!session || state.terminatingTerminalSessions[viewKey]) continue;
      fitTerminalPreservingSelection(view.term, view.fit);
      if (session.status === "running") resizeSession(session, view);
    }
  };

  const resizeSession = (session: TerminalSessionInfo, view: TerminalView) => {
    const initialState = useAppStore.getState();
    if (!matchesTerminalSessionOwner(session, initialState)) return;
    const workspaceRoot = session.workspaceRoot || initialState.workingDirectory;
    const { cols, rows } = view.term;
    if (!Number.isSafeInteger(cols) || !Number.isSafeInteger(rows) || cols <= 0 || rows <= 0) return;
    const previous = view.requestedSize;
    if (previous?.cols === cols && previous.rows === rows && previous.pid === session.pid) return;
    // Cache requests, not acknowledgements: the native resize API returns void.
    // A later grid supersedes an in-flight request, including its error handler.
    const requested = { cols, rows, pid: session.pid };
    view.requestedSize = requested;
    const failed = (error: unknown) => {
      if (terminalViewsRef.current.get(session.id) !== view || view.requestedSize !== requested) return;
      view.requestedSize = undefined;
      const state = useAppStore.getState();
      const current = state.terminalSessions.find(item => item.id === session.id && item.conversationId === session.conversationId);
      if (isCurrentConversation(session.conversationId, workspaceRoot) && visibleRef.current && state.activeTerminalSessionId === session.id
        && activeRef.current === session.id && termRef.current === view.term && current?.pid === session.pid
        && current?.status === "running" && !state.terminatingTerminalSessions[session.id]) {
        setStatusNotice(keyNotice("terminal.status.resizeFailedWithError", { error: String(error) }));
      }
    };
    try {
      if (usesDesktopPtyForOwner(session.conversationId)) {
        void Promise.resolve(ptyResize(session.id, cols, rows, session.conversationId)).catch(failed);
      } else if (!sendClientCommand({
        type: "terminal.resize",
        session_id: session.id,
        cols,
        rows,
        conversation_id: session.conversationId,
        workspace_root: workspaceRoot || undefined,
      })) view.requestedSize = undefined;
    } catch (error) {
      failed(error);
    }
  };

  const copyTerminalSelection = async (term = termRef.current, overrideText?: string) => {
    const text = overrideText ?? term?.getSelection?.() ?? "";
    if (!text) return;
    const owner = resolveTerminalOwnerId(useAppStore.getState()) || "";
    try {
      await navigator.clipboard.writeText(text);
    } catch (error) {
      if (isCurrentConversation(owner)) {
        setStatusNotice(keyNotice("terminal.status.copyFailedWithError", { error: String(error) }));
      }
    }
  };

  const clearTerminalSession = async (targetSessionId?: string | null) => {
    const state = useAppStore.getState();
    const sessionId = targetSessionId ?? state.activeTerminalSessionId;
    const session = state.terminalSessions.find((item) => item.id === sessionId);
    if (session && !matchesTerminalSessionOwner(session, state)) return;
    if (!sessionId || !session) {
      webLineRef.current = "";
      fallbackIntroOnlyRef.current = false;
      termRef.current?.clear();
      if (hasOutputBuffer("web-fallback")) {
        setOutputBufferText("web-fallback", "$ ");
        termRef.current?.write("$ ");
        const fallback = terminalViewsRef.current.get(`fallback:${resolveTerminalOwnerId(state) || ""}`);
        if (fallback) {
          cancelPendingViewWrites(fallback);
          fallback.outputBuffer.replace("$ ");
        }
      }
      termRef.current?.focus?.();
      return;
    }

    const workspaceRoot = session.workspaceRoot || state.workingDirectory;
    setStatusNotice(null);
    try {
      let clearCursor: number;
      if (usesDesktopPtyForOwner(session.conversationId)) {
        const result = await ptyClear(session.id, session.conversationId);
        if (!result.cleared) {
          if (isCurrentConversation(session.conversationId, workspaceRoot)) {
            setStatusNotice(keyNotice("terminal.status.clearNotOwned"));
            await refreshSessionsRef.current({ preserveStatus: true });
          }
          return;
        }
        clearCursor = result.outputCursor;
        // Keep the backend's reconnectable mirror consistent with the Electron
        // PTY. A disconnected backend does not invalidate the local clear.
        sendClientCommand(
          {
            type: "terminal.clear",
            session_id: session.id,
            conversation_id: session.conversationId,
            workspace_root: workspaceRoot || undefined,
          },
          { silent: true },
        );
      } else {
        const result = await sendClientCommandAwaitResult(
          {
            type: "terminal.clear",
            session_id: session.id,
            conversation_id: session.conversationId,
            workspace_root: workspaceRoot || undefined,
          },
          "terminal.clear",
        );
        if (!commandResultSucceeded(result)) {
          if (isCurrentConversation(session.conversationId, workspaceRoot)) {
            setStatusNotice(rawOrKeyNotice(result.message, "terminal.status.clearFailed"));
          }
          return;
        }
        clearCursor = result.data?.output_cursor as number;
      }

      const merged = mergeTerminalOutputByCursor(
        "", clearCursor, clearCursor,
        readOutputBuffer(session.id), outputCursorRef.current[session.id],
      );
      setOutputBufferText(session.id, merged.output);
      outputCursorRef.current[session.id] = merged.endCursor ?? clearCursor;
      if (!isCurrentConversation(session.conversationId, workspaceRoot)) return;
      const view = terminalViewsRef.current.get(session.id);
      if (view) {
        cancelPendingViewWrites(view);
        view.term.reset();
        view.outputBuffer.clear();
        view.cursor = clearCursor;
        view.commandTracker?.reset();
        writeViewOutputImmediate(view, merged.output, merged.endCursor);
      }
      state.upsertTerminalSnapshot({
        id: session.id,
        conversationId: session.conversationId,
        workspaceRoot: session.workspaceRoot,
        pid: session.pid,
        shell: session.shell,
        cwd: session.cwd,
        status: session.status,
        terminalMode: session.terminalMode,
        exitCode: session.exitCode,
        exitSignal: session.exitSignal,
        exitedAt: session.exitedAt,
        cleanupPending: session.cleanupPending,
        cleanupReason: session.cleanupReason,
        output: merged.output,
        outputChars: merged.output.length,
        totalOutputChars: outputCursorRef.current[session.id],
        outputStartCursor: outputCursorRef.current[session.id] - merged.output.length,
        outputEndCursor: outputCursorRef.current[session.id],
        truncated: false,
        capturedAt: Date.now(),
      });
      if (activeRef.current === session.id) {
        redrawActiveSession();
        if (visibleRef.current) termRef.current?.focus?.();
      } else if (view && visibleRef.current) {
        view.term.focus?.();
      }
    } catch (error) {
      if (isCurrentConversation(session.conversationId, workspaceRoot)) {
        setStatusNotice(keyNotice("terminal.status.clearFailedWithError", { error: String(error) }));
      }
    }
  };
  const clearActiveTerminal = () => clearTerminalSession(null);
  clearActiveTerminalRef.current = clearActiveTerminal;

  const focusMatch = (matches: TerminalBufferMatch[], index: number) => {
    if (!matches.length) {
      setSearchIndex(0);
      return;
    }
    const normalized = ((index % matches.length) + matches.length) % matches.length;
    setSearchIndex(normalized);
    const hit = matches[normalized];
    termRef.current?.scrollToLine?.(Math.max(0, hit.line - 2));
    termRef.current?.select?.(hit.col, hit.line, hit.length);
  };

  const openTerminalSearch = () => {
    setSearchOpen(true);
    requestAnimationFrame(() => {
      searchInputRef.current?.focus();
      searchInputRef.current?.select();
    });
  };
  openTerminalSearchRef.current = openTerminalSearch;

  const closeTerminalSearch = () => {
    setSearchOpen(false);
    termRef.current?.focus?.();
  };

  useEffect(() => {
    setSearchOpen(false);
  }, [visible, conversationId, activeTerminalSessionId]);

  useEffect(() => {
    if (!searchOpen) return;
    const matches = findTerminalBufferMatches(termRef.current, searchQuery);
    setSearchMatches(matches);
    if (matches.length > 0) {
      setSearchIndex(0);
      termRef.current?.scrollToLine?.(Math.max(0, matches[0].line - 2));
      termRef.current?.select?.(matches[0].col, matches[0].line, matches[0].length);
    } else {
      setSearchIndex(0);
    }
  }, [searchOpen, searchQuery, activeTerminalSessionId]);

  const closeSession = async (id: string): Promise<boolean> => {
    const state = useAppStore.getState();
    const owner = resolveTerminalOwnerId(state);
    const wasActive = state.activeTerminalSessionId === id;
    autoCreateAttemptedRef.current = true;
    const removed = await killSession(id);
    if (!removed || owner === null || !isCurrentConversation(owner)) return removed;
    onTabClosed?.(id, wasActive);
    if (!useAppStore.getState().terminalSessions.some(session => (session.conversationId ?? "") === owner && session.id !== id)) onLastTabClosed?.();
    return true;
  };

  const closeSplitPane = () => {
    clearPendingSplitCreation();
    splitSessionRef.current = null;
    setSplitSessionId(null);
  };

  const splitActiveTerminal = async () => {
    const state = useAppStore.getState();
    const owner = resolveTerminalOwnerId(state);
    const curActive = state.activeTerminalSessionId;
    if (curActive) {
      splitSessionRef.current = curActive;
      setSplitSessionId(curActive);
      if (!usesDesktopPtyForOwner(owner) && owner !== null) {
        clearPendingSplitCreation();
        const knownIds = new Set(
          state.terminalSessions
            .filter((item) => (item.conversationId ?? "") === owner)
            .map((item) => item.id),
        );
        const timerId = window.setTimeout(() => {
          if (pendingSplitCreationRef.current?.sourceSessionId === curActive) {
            clearPendingSplitCreation();
          }
        }, 8000);
        pendingSplitCreationRef.current = {
          sourceSessionId: curActive,
          ownerConversationId: owner,
          knownIds,
          timerId,
        };
        setAwaitingSplitSession(true);
      }
    }
    await createSession();
  };
  splitActiveTerminalRef.current = splitActiveTerminal;

  useImperativeHandle(ref, () => ({
    create: async (shellProfile) => {
      await createSession(shellProfile);
    },
    close: closeSession,
    refresh: () => refreshSessions(),
    clear: clearActiveTerminal,
    split: splitActiveTerminal,
    closeSplit: closeSplitPane,
    hasSplit: () => Boolean(resolveVisibleSplitPanes(
      useAppStore.getState().activeTerminalSessionId,
      splitSessionRef.current,
      useAppStore.getState().terminalSessions
        .filter((item) => item.conversationId === resolveTerminalOwnerId(useAppStore.getState()))
        .map((item) => item.id),
    ).secondaryId),
  }));

  useEffect(() => {
    onTabsChanged?.(terminalSessions.map((session, index) => ({
      id: session.id, title: terminalSessionLabel(tr, session, index, terminalSessions.length),
      active: session.id === activeTerminalSessionId, status: session.status, closing: Boolean(terminatingTerminalSessions[session.id]),
    })));
  }, [terminalSessions, activeTerminalSessionId, terminatingTerminalSessions, onTabsChanged, tr]);

  useEffect(() => {
    const clear = () => {
      if (visibleRef.current && panelRef.current?.contains(document.activeElement)) void clearActiveTerminal();
    };
    window.addEventListener("clear-active-terminal", clear);
    return () => window.removeEventListener("clear-active-terminal", clear);
  }, [clearActiveTerminal]);

  const navigateTabs = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    const buttons = Array.from(tabListRef.current!.querySelectorAll<HTMLButtonElement>('button[role="tab"]'));
    const current = buttons.indexOf((event.target as HTMLElement).closest<HTMLButtonElement>('button[role="tab"]')!);
    if (current < 0) return;
    event.preventDefault(); event.stopPropagation();
    const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1
      : (current + (event.key === "ArrowRight" ? 1 : -1) + buttons.length) % buttons.length;
    buttons[next].click(); buttons[next].focus();
  };

  const renderTab = (session: TerminalSessionInfo, index: number) => {
    const selected = visible && session.id === activeTerminalSessionId;
    const label = terminalSessionLabel(tr, session, index, terminalSessions.length);
    return <TerminalTab key={session.id} tab={{ id: session.id, title: label, active: session.id === activeTerminalSessionId,
      status: session.status, closing: Boolean(terminatingTerminalSessions[session.id]) }} selected={selected} tabIdPrefix={tabIdPrefix} panelId={panelId}
      interactions={tabInteractions?.(session.id)} onActivate={() => { onActivateTab?.(); useAppStore.getState().setActiveTerminalSession(session.id); }}
      onClose={() => void closeSession(session.id)} />;
  };

  const desktopPlatform = isDesktop() ? desktop()?.platformInfo?.platform : undefined;
  const isMacPlatform = desktopPlatform !== undefined
    ? desktopPlatform === "darwin"
    : typeof navigator !== "undefined" && navigator.platform.startsWith("Mac");

  const workspaceRoots = useMemo(() => {
    const matchedProject = recentWorkspaces.find((project) => (
      (activeConversationMeta && projectOwnsConversation(project, activeConversationMeta))
      || (workingDirectory && projectOwnsWorkspace(project, workingDirectory))
      || (Boolean(activeConversationMeta?.workspaceRoot) && workspaceRootsEqual(project.path, activeConversationMeta?.workspaceRoot))
      || (Boolean(workingDirectory) && (workspaceRootsEqual(project.path, workingDirectory) || workspacePathWithin(workingDirectory, project.path)))
    ));
    const rawRoots = matchedProject ? projectWorkspaceRoots(matchedProject) : [];
    const seen = new Set<string>();
    const result: string[] = [];
    for (const root of rawRoots) {
      const key = normalizeWorkspaceRoot(root);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      result.push(root);
    }
    if (result.length === 0 && workingDirectory) {
      result.push(workingDirectory);
    }
    return result;
  }, [recentWorkspaces, activeConversationMeta, workingDirectory]);

  const expectedTerminalCwd = useMemo(() => (
    activeConversationMeta?.executionCwd
    || activeConversationMeta?.worktreePath
    || workingDirectory
    || activeConversationMeta?.workspaceRoot
    || ""
  ), [activeConversationMeta, workingDirectory]);

  const allowedWorkspaceRoots = useMemo(() => {
    const hasIsolatedExecutionTarget = Boolean(
      activeConversationMeta?.worktreePath
      || activeConversationMeta?.executionCwd
      || activeConversationMeta?.gitIsolated,
    );
    const candidates = hasIsolatedExecutionTarget
      ? [
          activeConversationMeta?.executionCwd || "",
          activeConversationMeta?.worktreePath || "",
          ...(workspaceRoots.length >= 2 ? workspaceRoots : []),
        ]
      : [
          workingDirectory,
          activeConversationMeta?.workspaceRoot || "",
          ...workspaceRoots,
        ];
    const seen = new Set<string>();
    const list: string[] = [];
    for (const candidate of candidates) {
      const key = normalizeWorkspaceRoot(candidate);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      list.push(candidate);
    }
    return list;
  }, [activeConversationMeta, workingDirectory, workspaceRoots]);

  const activeTerminalCwd = activeSession
    ? (liveCwdBySession[activeSession.id] || activeSession.cwd || "")
    : "";

  const isTerminalOutsideWorkspace = Boolean(
    activeSession
    && activeTerminalCwd
    && allowedWorkspaceRoots.length > 0
    && !allowedWorkspaceRoots.some((root) => workspacePathWithin(activeTerminalCwd, root)),
  );

  const workspaceWarningKey = isTerminalOutsideWorkspace && activeSession
    ? `${activeSession.id}::${normalizeWorkspaceRoot(expectedTerminalCwd)}::${normalizeWorkspaceRoot(activeTerminalCwd)}`
    : null;
  const showWorkspaceWarning = Boolean(
    workspaceWarningKey && dismissedWorkspaceWarningKey !== workspaceWarningKey,
  );

  const changeDirectoryToWorkspaceRoot = (targetRoot: string, targetSessionId?: string | null) => {
    const state = useAppStore.getState();
    const resolvedId = targetSessionId ?? state.activeTerminalSessionId;
    const session = resolvedId
      ? state.terminalSessions.find((item) => item.id === resolvedId && item.conversationId === resolveTerminalOwnerId(state))
      : null;
    if (!session || session.status !== "running") return;
    const cmd = formatShellChangeDirectoryCommand(session.shell, targetRoot, desktopPlatform);
    markUserInteraction(session.id);
    writeToSession(session.id, `${cmd}\r`);
    setLiveCwdBySession((prev) => (prev[session.id] === targetRoot ? prev : { ...prev, [session.id]: targetRoot }));
    const view = terminalViewsRef.current.get(session.id);
    (view?.term ?? termRef.current)?.focus?.();
  };

  const handleWorkspaceRootShortcut = (event: KeyboardEvent, targetSessionId?: string | null): boolean => {
    if (workspaceRoots.length < 2) return false;
    if (targetSessionId && userInteractedSessionIdsRef.current.has(targetSessionId)) return false;
    if (event.type !== "keydown" || !event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return false;
    if (isImeComposingEvent(event)) return false;
    const match = /^Digit([1-9])$/.exec(event.code ?? "");
    if (!match) return false;
    const digit = Number(match[1]);
    if (digit < 1 || digit > Math.min(9, workspaceRoots.length)) return false;
    const targetRoot = workspaceRoots[digit - 1];
    if (!targetRoot) return false;
    event.preventDefault();
    event.stopPropagation();
    changeDirectoryToWorkspaceRoot(targetRoot, targetSessionId);
    return true;
  };
  const handleWorkspaceRootShortcutRef = useRef<(event: KeyboardEvent, targetSessionId?: string | null) => boolean>(() => false);
  handleWorkspaceRootShortcutRef.current = handleWorkspaceRootShortcut;

  const resolvePaneFromTarget = (target: EventTarget | null): {
    viewKey: string;
    sessionId: string | null;
    view: TerminalView | undefined;
    session: TerminalSessionInfo | null;
  } => {
    const state = useAppStore.getState();
    const owner = resolveTerminalOwnerId(state) || "";
    const hostEl = target instanceof Element
      ? target.closest<HTMLElement>("[data-terminal-session]")
      : null;
    const key = hostEl?.dataset.terminalSession || activeRef.current || `fallback:${owner}`;
    const view = terminalViewsRef.current.get(key);
    const resolvedSessionId = key.startsWith("fallback:") ? null : key;
    const session = resolvedSessionId
      ? state.terminalSessions.find((item) => item.id === resolvedSessionId && matchesTerminalSessionOwner(item, state)) ?? null
      : null;
    return { viewKey: key, sessionId: resolvedSessionId, view, session };
  };

  useEffect(() => {
    for (const [viewKey, existing] of terminalViewsRef.current) {
      existing.host.classList.toggle("is-drag-over", Boolean(dragOverSessionId && viewKey === dragOverSessionId));
    }
  }, [dragOverSessionId]);

  const pasteIntoTerminal = (targetTerm: XtermLike | null, owner: string) => {
    if (!targetTerm) return;
    void navigator.clipboard.readText().then((text) => {
      if (!isCurrentConversation(owner)) return;
      if (text.length > 0) targetTerm.paste(text);
    }).catch((error) => {
      if (isCurrentConversation(owner)) {
        setStatusNotice(keyNotice("terminal.status.pasteFailedWithError", { error: String(error) }));
      }
    });
  };

  const quoteSelectionToChat = (selectedText: string, targetSessionId: string | null) => {
    const trimmed = selectedText.trim();
    if (!trimmed) return;
    const store = useAppStore.getState();
    store.setQuotedMessage({
      id: `terminal-${targetSessionId || "output"}-${Date.now()}`,
      role: "user",
      content: trimmed,
    });
    window.dispatchEvent(new Event("composer:focus"));
  };

  const quoteSelectionToSideChat = (selectedText: string, targetSession: TerminalSessionInfo | null) => {
    const trimmed = selectedText.trim();
    if (!trimmed) return;
    const store = useAppStore.getState();
    const sourceLabel = targetSession
      ? terminalSessionLabel(tr, targetSession, Math.max(0, terminalSessions.findIndex((s) => s.id === targetSession.id)), terminalSessions.length)
      : (locale === "en-US" ? "Terminal" : "终端");
    store.openSideChatWithSelection(trimmed, sourceLabel, {
      workspaceRoot: targetSession?.cwd || workingDirectory,
    });
  };

  const contextMenuItems = useMemo<ContextMenuItem[]>(() => {
    if (!contextMenu) return [];
    const owner = resolveTerminalOwnerId(useAppStore.getState()) || "";
    const targetView = terminalViewsRef.current.get(contextMenu.viewKey);
    const targetTerm = targetView?.term ?? termRef.current;
    const targetSession = contextMenu.sessionId
      ? terminalSessions.find((item) => item.id === contextMenu.sessionId) ?? null
      : activeSession;
    const hasSelection = contextMenu.selectedText.length > 0;
    const isEn = locale === "en-US";
    const items: ContextMenuItem[] = [
      {
        id: "terminal-copy",
        label: isEn ? "Copy" : tr("复制"),
        icon: <Copy size={14} />,
        shortcut: isMacPlatform ? "⌘C" : "Ctrl+Shift+C",
        disabled: !hasSelection,
        onClick: () => { void copyTerminalSelection(targetTerm, contextMenu.selectedText); },
      },
      {
        id: "terminal-paste",
        label: isEn ? "Paste" : tr("粘贴"),
        icon: <ClipboardPaste size={14} />,
        shortcut: isMacPlatform ? "⌘V" : "Ctrl+Shift+V",
        onClick: () => { pasteIntoTerminal(targetTerm, owner); },
      },
      { id: "terminal-sep-quote", label: "", separator: true },
      {
        id: "terminal-quote-chat",
        label: isEn ? "Quote to chat" : "引用到聊天",
        icon: <MessageSquare size={14} />,
        disabled: !hasSelection,
        onClick: () => { quoteSelectionToChat(contextMenu.selectedText, contextMenu.sessionId); },
      },
      {
        id: "terminal-quote-sidechat",
        label: isEn ? "Ask in side chat" : "在侧聊中提问",
        icon: <MessageSquarePlus size={14} />,
        disabled: !hasSelection,
        onClick: () => { quoteSelectionToSideChat(contextMenu.selectedText, targetSession); },
      },
      { id: "terminal-sep-actions", label: "", separator: true },
      {
        id: "terminal-clear",
        label: isEn ? "Clear terminal" : "清空终端",
        icon: <Trash2 size={14} />,
        shortcut: isMacPlatform ? "⌘K" : "Ctrl+L",
        onClick: () => { void clearTerminalSession(contextMenu.sessionId); },
      },
      {
        id: "terminal-find",
        label: isEn ? "Find in terminal" : "在终端中查找",
        icon: <Search size={14} />,
        shortcut: isMacPlatform ? "⌘F" : "Ctrl+F",
        onClick: () => { openTerminalSearch(); },
      },
      {
        id: "terminal-split",
        label: hasSplit ? tr("关闭分屏") : tr("分屏终端"),
        icon: <Columns2 size={14} />,
        onClick: () => {
          if (hasSplit) closeSplitPane();
          else void splitActiveTerminal();
        },
      },
    ];
    return items;
  }, [contextMenu, locale, isMacPlatform, hasSplit, terminalSessions, activeSession, tr, workingDirectory]);

  const activeWorkspaceRootIndex = workspaceRoots.length >= 2
    ? workspaceRoots.findIndex((root) => workspacePathWithin(activeTerminalCwd || workingDirectory, root))
    : -1;
  const showWorkspaceRootsHint = workspaceRoots.length >= 2 && !(activeSession && userInteractedSessionIds.has(activeSession.id));

  return <div ref={panelRef} className="mc-terminal-panel" data-terminal-visible={visible ? "true" : "false"}
    onKeyDown={(event) => {
      handleWorkspaceRootShortcut(event.nativeEvent, activeRef.current);
    }}
    onMouseDown={event => {
      if (!containerRef.current?.contains(event.target as Node)) return;
      const pane = resolvePaneFromTarget(event.target);
      if (pane.view) pane.view.term.focus?.();
      else termRef.current?.focus?.();
    }}
    onContextMenu={event => {
      if (!containerRef.current?.contains(event.target as Node)) return;
      event.preventDefault();
      const pane = resolvePaneFromTarget(event.target);
      const selectedText = (pane.view?.term.getSelection?.() ?? termRef.current?.getSelection?.() ?? "").trim();
      setContextMenu({
        x: event.clientX,
        y: event.clientY,
        sessionId: pane.sessionId,
        viewKey: pane.viewKey,
        selectedText,
      });
    }}>
    {externalTabs ? null : tabHosts ? terminalSessions.map((session, index) => tabHosts[session.id]
      ? createPortal(renderTab(session, index), tabHosts[session.id], session.id) : null)
      : <div ref={tabListRef} className="mc-terminal-tabs" role="tablist" aria-label={tr("终端会话")} onKeyDown={navigateTabs}>
        {terminalSessions.map(renderTab)}
        <button type="button" className="mc-icon-button" title={tr("新建终端")} aria-label={tr("新建终端")} onClick={() => void createSession()}><Plus size={16} /></button>
        <TerminalShellProfilePicker
          platform={isDesktop() ? desktop()?.platformInfo.platform : undefined}
          onSelectProfile={(shell) => { void createSession(shell); }}
        />
        <button
          type="button"
          className="mc-icon-button"
          title={hasSplit ? tr("关闭分屏") : tr("分屏终端")}
          aria-label={hasSplit ? tr("关闭分屏") : tr("分屏终端")}
          aria-pressed={hasSplit}
          onClick={() => { if (hasSplit) closeSplitPane(); else void splitActiveTerminal(); }}
        ><Columns2 size={15} /></button>
      </div>}
    {showWorkspaceWarning && (
      <div className="mc-terminal-workspace-warning" role="status" data-testid="terminal-workspace-warning">
        <span className="mc-terminal-workspace-warning-copy" title={activeTerminalCwd}>
          <AlertTriangle size={14} aria-hidden="true" />
          <span>{formatMessage({ id: "terminal.workspaceWarning.message" })}</span>
        </span>
        <span className="mc-terminal-workspace-warning-actions">
          <button
            type="button"
            className="mc-terminal-workspace-warning-btn"
            onClick={() => setDismissedWorkspaceWarningKey(workspaceWarningKey)}
          >
            {formatMessage({ id: "terminal.workspaceWarning.dismiss" })}
          </button>
          <button
            type="button"
            className="mc-terminal-workspace-warning-btn"
            data-primary="true"
            onClick={() => {
              setDismissedWorkspaceWarningKey(workspaceWarningKey);
              void createSession(undefined, { cwd: expectedTerminalCwd || workingDirectory });
            }}
          >
            {formatMessage({ id: "terminal.workspaceWarning.openNewTerminal" })}
          </button>
        </span>
      </div>
    )}
    {showWorkspaceRootsHint && (
      <div
        className="mc-terminal-workspace-roots"
        role="group"
        data-testid="terminal-workspace-roots-hint"
        aria-label={formatMessage({ id: "codex.terminal.workspaceRootPromptHint.label" })}
      >
        <span className="mc-terminal-workspace-roots-title">
          {formatMessage({ id: "codex.terminal.workspaceRootPromptHint.title" })}
        </span>
        <div className="mc-terminal-workspace-roots-list">
          {workspaceRoots.slice(0, 9).map((root, index) => {
            const folderName = workspaceRootDisplayName(root);
            const isCurrent = index === activeWorkspaceRootIndex;
            return (
              <button
                key={root}
                type="button"
                className="mc-terminal-workspace-root-item"
                title={root}
                aria-label={formatMessage({ id: "codex.terminal.workspaceRootPromptHint.folderLabel" }, { number: index + 1, folderName })}
                aria-current={isCurrent ? "location" : undefined}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => changeDirectoryToWorkspaceRoot(root)}
              >
                <span className="mc-terminal-workspace-root-index">{index + 1}</span>
                <span className="mc-terminal-workspace-root-name">{folderName}</span>
              </button>
            );
          })}
        </div>
        <span className="mc-terminal-workspace-roots-hint">
          {isMacPlatform
            ? formatMessage({ id: "codex.terminal.workspaceRootPromptHint.instructions.macOS" })
            : formatMessage({ id: "codex.terminal.workspaceRootPromptHint.instructions.otherPlatforms" })}
        </span>
      </div>
    )}
    {(statusMessage || removalMessage || activeSession?.status === "exited") && <div className="mc-terminal-status" role="status">
      {removalMessage && <span>{removalMessage}</span>}{removalMessage && statusMessage ? " " : null}{statusMessage}
      {removalFeedback && terminalSessions.some((session) => session.id === removalFeedback.sessionId) && (
        <button
          type="button"
          disabled={Boolean(terminatingTerminalSessions[removalFeedback.sessionId])}
          onClick={() => void closeSession(removalFeedback.sessionId)}
        >
          {tr("重试删除")}
        </button>
      )}
      {(removalMessage || statusMessage && !booting && loadedConversationId !== conversationId) &&
        <button type="button" aria-label={tr("刷新终端列表")} onClick={() => {
          const feedbackKey = terminalFeedbackBucketKey(conversationId, workingDirectory);
          if (feedbackKey) useAppStore.getState().setTerminalRemovalFeedback(feedbackKey, null);
          void refreshSessions();
        }}>{tr("重新加载")}</button>}
      {activeSession?.status === "exited" && <button type="button" aria-label={tr("重新启动终端")} onClick={() => void restartSession(activeSession.id)}><RotateCcw size={14} />{tr("重新启动终端")}</button>}
    </div>}
    <div className="mc-terminal-output">
      {searchOpen && (
        <div className="mc-terminal-search" role="search" aria-label={tr("搜索终端输出")}>
          <input
            ref={searchInputRef}
            type="search"
            aria-label={tr("搜索终端输出")}
            placeholder={tr("搜索终端输出…")}
            value={searchQuery}
            onChange={(event) => setSearchQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                closeTerminalSearch();
              } else if (event.key === "Enter") {
                event.preventDefault();
                event.stopPropagation();
                focusMatch(searchMatches, searchIndex + (event.shiftKey ? -1 : 1));
              }
            }}
          />
          <span className="mc-terminal-search-count">
            {searchMatches.length ? `${searchIndex + 1}/${searchMatches.length}` : "0/0"}
          </span>
          <button
            type="button"
            className="mc-icon-button mc-icon-button-compact"
            aria-label={tr("上一个匹配")}
            title={tr("上一个匹配")}
            disabled={searchMatches.length === 0}
            onClick={() => focusMatch(searchMatches, searchIndex - 1)}
          >
            <ChevronUp size={14} />
          </button>
          <button
            type="button"
            className="mc-icon-button mc-icon-button-compact"
            aria-label={tr("下一个匹配")}
            title={tr("下一个匹配")}
            disabled={searchMatches.length === 0}
            onClick={() => focusMatch(searchMatches, searchIndex + 1)}
          >
            <ChevronDown size={14} />
          </button>
          <button
            type="button"
            className="mc-icon-button mc-icon-button-compact"
            aria-label={tr("关闭搜索")}
            title={tr("关闭搜索")}
            onClick={closeTerminalSearch}
          >
            <X size={14} />
          </button>
        </div>
      )}
      <div
        ref={containerRef}
        className={`mc-terminal-canvas${dragOver && !dragOverSessionId ? " is-drag-over" : ""}${hasSplit ? " is-split" : ""}`}
        onDragOver={(event) => {
          if (!hasDroppedFilePayload(event.dataTransfer)) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = "copy";
          setDragOver(true);
          const pane = resolvePaneFromTarget(event.target);
          setDragOverSessionId(pane.sessionId);
        }}
        onDragLeave={(event) => {
          if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
          setDragOver(false);
          setDragOverSessionId(null);
        }}
        onDrop={(event) => {
          setDragOver(false);
          setDragOverSessionId(null);
          const dropped = extractDroppedFilePaths(event.dataTransfer);
          if (!dropped.length) return;
          const pane = resolvePaneFromTarget(event.target);
          const targetSession = pane.session ?? activeSession;
          const baseDir = targetSession?.cwd || workingDirectory;
          const formatted = formatDroppedPathsForShell(dropped, baseDir);
          if (!formatted) return;
          event.preventDefault();
          event.stopPropagation();
          if (targetSession?.status === "running") {
            markUserInteraction(targetSession.id);
            writeToSession(targetSession.id, `${formatted} `);
            const targetView = terminalViewsRef.current.get(targetSession.id);
            (targetView?.term ?? termRef.current)?.focus?.();
          }
        }}
      />
    </div>
    {contextMenu && (
      <ContextMenu
        ariaLabel={locale === "en-US" ? "Terminal actions" : "终端操作"}
        position={{ x: contextMenu.x, y: contextMenu.y }}
        items={contextMenuItems}
        onClose={() => setContextMenu(null)}
      />
    )}
  </div>;
});
