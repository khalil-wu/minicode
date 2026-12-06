import { translateApp, useI18n, type TranslationKey, type TranslationValues } from "../i18n";
import { forwardRef, useEffect, useImperativeHandle, useRef, useState, type HTMLAttributes } from "react";
import { createPortal } from "react-dom";
import { TerminalTab, type TerminalTabSummary } from "./TerminalTab";
export type { TerminalTabSummary } from "./TerminalTab";
import { formatHex8 } from "culori";
import { ChevronDown, ChevronUp, Columns2, Plus, RotateCcw, X } from "../lib/icons";
import "@xterm/xterm/css/xterm.css";
import { getWebSocket } from "../hooks/useWebSocket";
import { useAppStore } from "../stores";
import { useShallow } from "zustand/react/shallow";
import { desktop, isDesktop, openExternal, ptyAckExit, ptyClear, ptyKill, ptyList, ptyResize, ptyRestart, ptySnapshot, ptySpawn, ptyWrite } from "../desktop/runtime";
import type { TerminalSessionInfo } from "../stores/types";
import { commandResultSucceeded, sendClientCommand, sendClientCommandAwaitResult } from "../protocol/ws-outbox";
import { consumeTerminalLoginCommand, runTerminalLoginCommandEvent } from "../protocol/official-agents";
import { consumeTerminalTask, RUN_TERMINAL_TASK_EVENT, type PendingWorkspaceTaskRequest } from "../lib/workspace-tasks";
import { workspaceRootsEqual } from "../lib/workspace-path";
import { appendOutputLog } from "../lib/output-channels";
import { extractDroppedFilePaths, formatDroppedPathsForShell, hasDroppedFilePayload } from "../lib/terminal-drop-paths";
import { focusSplitPane, resolveVisibleSplitPanes } from "./terminal-split";
import { TerminalCommandTracker, type TerminalShellProfileName } from "../lib/terminal-shell-integration";
import { TerminalShellProfilePicker } from "./TerminalShellProfilePicker";
import { registerTerminalSnapshotReader } from "../composer/workbenchContextSources";
import { terminalFontFamily as themeTerminalFontFamily, prepareThemeFonts } from "../lib/theme-fonts";
import { terminalSessionLabel } from "../lib/terminal-session-title";
import { isTerminalClearShortcut } from "../lib/shortcut-context";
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
  term: XtermWithOptions;
  fit: FitAddonLike;
  host: HTMLDivElement;
  hydrated: boolean;
  output: string;
  cursor?: number;
  requestedSize?: { cols: number; rows: number; pid?: number };
  commandTracker?: TerminalCommandTracker;
};

const DEV_SERVER_URL_RE = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0):\d+(?:[/?#][^\s'"<>]*)?/gi;
const TERMINAL_OUTPUT_BUFFER_CHARS = 80_000;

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
  const { locale, t: tr } = useI18n();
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
  const [splitSessionId, setSplitSessionId] = useState<string | null>(null);
  const splitSessionRef = useRef<string | null>(null);
  splitSessionRef.current = splitSessionId;
  const splitActiveTerminalRef = useRef<() => Promise<void>>(async () => {});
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
  const outputBufferRef = useRef<Record<string, string>>({});
  const outputCursorRef = useRef<Record<string, number>>({});
  const refreshEpochRef = useRef(0);
  const inputQueueRef = useRef<Record<string, string[]>>({});
  const webLineRef = useRef("");
  const mountedRef = useRef(true);
  const refreshSessionsRef = useRef<(options?: { preserveStatus?: boolean }) => Promise<void>>(async () => {});
  const terminalSessions = useAppStore(useShallow((s) => s.terminalSessions
    .filter((session) => session.conversationId === s.conversationId)));
  const activeTerminalSessionId = useAppStore((s) => s.activeTerminalSessionId);
  const conversationId = useAppStore((s) => s.conversationId);
  const workingDirectory = useAppStore((s) => s.workingDirectory);
  const resolvedTheme = useAppStore((s) => s.resolvedTheme);
  const terminalSnapshots = useAppStore(useShallow((s) => Object.values(s.terminalSnapshots)
    .filter((snapshot) => snapshot.conversationId === s.conversationId)));
  // The terminal only needs conversation identity for retiring orphaned
  // xterm views. Subscribing to the full conversation objects makes every
  // streamed message re-render this panel, even while it is hidden.
  const conversationIdsKey = useAppStore((s) => s.conversations.map((conversation) => conversation.id).join("\0"));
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
    return (view.output || "").trim();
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
  const removalFeedback = useAppStore((s) => (s.conversationId ? s.terminalRemovalFeedbackByConversation[s.conversationId] ?? null : null));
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

  const activeSession = terminalSessions.find((session) => (
    session.id === activeTerminalSessionId && session.conversationId === conversationId
  )) ?? null;
  const visibleSplit = resolveVisibleSplitPanes(
    activeTerminalSessionId,
    splitSessionId,
    terminalSessions.map((session) => session.id),
  );
  const hasSplit = Boolean(visibleSplit.secondaryId);
  const isCurrentConversation = (owner: string) => mountedRef.current
    && useAppStore.getState().conversationId === owner;

  const removeMirroredTerminal = (sessionId: string, conversationOwner: string) => {
    if (!isDesktop() || !conversationOwner) return;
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
          if (visibleRef.current) termRef.current?.focus?.();
        });
      })
      .catch((error) => {
        setStatusNotice(keyNotice("terminal.status.uiLoadFailed", { error: String(error) }));
      });

    return () => {
      disposed = true;
      mountedRef.current = false;
      refreshEpochRef.current += 1;
      for (const view of terminalViewsRef.current.values()) view.term.dispose();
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
        data?: string;
        start_cursor?: number;
        end_cursor?: number;
        output?: string;
        command?: string;
        exit_code?: number;
        name?: string;
        args?: { command?: string };
        result_kind?: string;
        status?: string;
        summary?: string;
        conversation_id?: string;
      };
      const eventOwner = e.conversation_id?.trim() || "";
      const activeOwner = useAppStore.getState().conversationId || "";
      if (
        e.type?.startsWith("terminal.")
        && (!eventOwner || !activeOwner || eventOwner !== activeOwner)
      ) return;
      if (e.type === "terminal.output" && e.session_id && e.data) {
        if (useAppStore.getState().terminatingTerminalSessions[e.session_id]) return;
        appendOutput(e.session_id, e.data, e.start_cursor, e.end_cursor, eventOwner);
      } else if (e.type === "terminal.output" && e.output != null) {
        fallbackIntroOnlyRef.current = false;
        appendOutput("web-fallback", `${e.output}\r\n[exit ${terminalExitCodeLabel(e.exit_code)}]\r\n$ `);
      } else if (e.type === "terminal.exit" && e.session_id) {
        if (useAppStore.getState().terminatingTerminalSessions[e.session_id]) return;
        appendOutput(e.session_id, `\r\n[Process exited with code ${terminalExitCodeLabel(e.exit_code)}]\r\n`);
      } else if (e.type === "terminal.killed" && e.session_id) {
        delete outputBufferRef.current[e.session_id];
        delete outputCursorRef.current[e.session_id];
        disposeTerminalView(e.session_id);
      } else if (e.type === "terminal.list") {
        if (mountedRef.current) setBooting(false);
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
    setSplitSessionId(null);
    delete outputBufferRef.current["web-fallback"];
    disposeTerminalView(`fallback:${conversationId || ""}`);
    // restoreWorkbenchState has already projected the target conversation's
    // cached sessions and preferred terminal. Keep them visible until the
    // authoritative list for this owner arrives and reconciles the cache.
    void refreshSessionsRef.current();
  }, [conversationId, workingDirectory]);

  useEffect(() => {
    onSplitChanged?.(hasSplit);
  }, [hasSplit, onSplitChanged]);

  useEffect(() => {
    if (!creatingRef.current && !autoCreating && splitSessionId && !visibleSplit.secondaryId) {
      setSplitSessionId(null);
    }
  }, [autoCreating, splitSessionId, visibleSplit.secondaryId]);

  useEffect(() => {
    if (!activeTerminalSessionId && terminalSessions.length > 0) {
      useAppStore.getState().setActiveTerminalSession(terminalSessions[0].id);
    }
  }, [activeTerminalSessionId, terminalSessions]);

  useEffect(() => {
    redrawActiveSession();
    requestAnimationFrame(() => {
      safeFit();
      if (visibleRef.current) termRef.current?.focus?.();
    });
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
    const owner = state.conversationId || "";
    const view = terminalViewsRef.current.get(`fallback:${owner}`);
    if (!view) return;
    if (fallbackIntroOnlyRef.current && outputBufferRef.current["web-fallback"] !== undefined && !webLineRef.current) {
      const nextIntro = `${tr("terminal.runner.intro")}\r\n$ `;
      outputBufferRef.current["web-fallback"] = nextIntro;
      view.term.reset();
      view.output = "";
      writeViewOutput(view, nextIntro);
      return;
    }
    if (outputBufferRef.current["web-fallback"] === undefined && state.conversationId && state.workingDirectory) {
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
        if (visibleRef.current) termRef.current?.focus?.();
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
    const isTaskOwnerCurrent = (req: PendingWorkspaceTaskRequest) => (
      isCurrentConversation(req.conversationId)
      && Boolean(state.workingDirectory)
      && workspaceRootsEqual(state.workingDirectory, req.workspaceRoot)
    );
    const dispatchTaskToSession = (sessionId: string, req: PendingWorkspaceTaskRequest) => {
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
          !isCurrentConversation(req.conversationId)
          || !latest.workingDirectory
          || !workspaceRootsEqual(latest.workingDirectory, req.workspaceRoot)
        ) {
          appendOutputLog("Runtime", "info", `Cancelled stale task "${req.label}" after workspace/conversation switch.`);
          return;
        }
        const target = latest.terminalSessions.find(
          (s) => s.id === sessionId && s.status === "running" && s.conversationId === req.conversationId,
        );
        if (!target) return;
        writeToSession(sessionId, `${req.executionCommand}\r`);
        termRef.current?.focus?.();
      }, 120);
    };

    const awaiting = awaitingTaskSessionRef.current;
    if (awaiting) {
      if (
        (state.conversationId && state.conversationId !== awaiting.request.conversationId)
        || (state.workingDirectory && !workspaceRootsEqual(state.workingDirectory, awaiting.request.workspaceRoot))
      ) {
        appendOutputLog("Runtime", "info", `Cancelled stale task "${awaiting.request.label}" after workspace/conversation switch.`);
        awaitingTaskSessionRef.current = null;
      } else {
        const created = state.terminalSessions.find(
          (s) => s.status === "running"
            && s.conversationId === awaiting.request.conversationId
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
    if (
      (state.conversationId && state.conversationId !== req.conversationId)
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
    if (!isDesktop()) {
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
        !isCurrentConversation(req.conversationId)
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
    const owner = state.conversationId || "";
    if (!isDesktop() || !owner || !state.workingDirectory) return;
    if (!visible || !terminalReady || booting || loadedConversationId !== conversationId) return;
    const runningSession = (state.activeTerminalSessionId
      ? state.terminalSessions.find(s => s.id === state.activeTerminalSessionId && s.status === "running" && s.conversationId === owner)
      : undefined)
      ?? state.terminalSessions.find(s => s.status === "running" && s.conversationId === owner);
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
    const ownerConversationId = useAppStore.getState().conversationId || "";
    const isCurrent = () => isCurrentConversation(ownerConversationId) && refreshEpoch === refreshEpochRef.current;
    setBooting(true);
    setLoadedConversationId(null);
    if (!options?.preserveStatus) setStatusNotice(null);
    try {
      if (!ownerConversationId) {
        useAppStore.getState().setTerminalSessions([]);
        setStatusNotice(keyNotice("terminal.status.selectConversationToOpen"));
        return;
      }
      if (isDesktop()) {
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
            outputBufferRef.current[session.sessionId] ?? "",
            outputCursorRef.current[session.sessionId],
          );
          outputBufferRef.current[session.sessionId] = merged.output;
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
        const existingFeedback = useAppStore.getState().terminalRemovalFeedbackByConversation[ownerConversationId];
        if (existingFeedback
          && !terminating[existingFeedback.sessionId]
          && !visibleSessions.some((session) => session.sessionId === existingFeedback.sessionId)) {
          useAppStore.getState().setTerminalRemovalFeedback(ownerConversationId, null);
        }
        redrawActiveSession();
      } else {
        const result = await sendClientCommandAwaitResult(
          {
            type: "terminal.list",
            conversation_id: ownerConversationId,
            workspace_root: useAppStore.getState().workingDirectory || undefined,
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
    const ownerConversationId = useAppStore.getState().conversationId || "";
    if (!ownerConversationId) {
      setStatusNotice(keyNotice("terminal.status.selectConversationToOpen"));
      return null;
    }
    const workspaceRoot = useAppStore.getState().workingDirectory;
    if (!workspaceRoot) {
      setStatusNotice(keyNotice("terminal.status.openWorkspaceFirst"));
      return null;
    }
    const cwd = options?.cwd || workspaceRoot;
    const isCurrent = () => isCurrentConversation(ownerConversationId)
      && workspaceRootsEqual(useAppStore.getState().workingDirectory, workspaceRoot);
    creatingRef.current = true;
    setAutoCreating(true);
    setStatusNotice(null);
    try {
      if (isDesktop()) {
        const session = await ptySpawn(cwd, ownerConversationId);
        if (!session) {
          if (!isCurrent()) return null;
          setStatusNotice(keyNotice("terminal.status.runnerReady"));
          if (!outputBufferRef.current["web-fallback"]) {
            outputBufferRef.current["web-fallback"] = `${trRef.current("terminal.runner.intro")}\r\n$ `;
            fallbackIntroOnlyRef.current = true;
          }
          useAppStore.getState().setActiveTerminalSession(null);
          redrawActiveSession();
          requestAnimationFrame(() => { if (visibleRef.current) termRef.current?.focus?.(); });
          return null;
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
          const term = termRef.current;
          if (visibleRef.current) term?.focus?.();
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
          setStatusNotice(rawOrKeyNotice(result.message, "terminal.status.runnerReady"));
          useAppStore.getState().setActiveTerminalSession(null);
          if (!outputBufferRef.current["web-fallback"]) {
            outputBufferRef.current["web-fallback"] = `${trRef.current("terminal.runner.intro")}\r\n$ `;
            fallbackIntroOnlyRef.current = true;
          }
          redrawActiveSession();
        }
        requestAnimationFrame(() => {
          safeFit();
          if (visibleRef.current) termRef.current?.focus?.();
        });
        return null;
      }
    } catch (error) {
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
    const owner = storeState.conversationId || "";
    const translateLive = () => (mountedRef.current ? trRef.current : translateApp);
    storeState.setTerminalRemovalFeedback(owner, null);
    if (isDesktop()) {
      const session = storeState.terminalSessions.find((item) => item.id === sessionId);
      if (!session?.conversationId) return false;
      storeState.markTerminalSessionTerminating(sessionId, session.conversationId);
      setStatusNotice(null);
      // Remove the tab immediately on the UI thread; keep xterm disposal and
      // backend mirror cleanup pending until the background process-group kill settles.
      if (useAppStore.getState().conversationId === owner) {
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
            if (mountedRef.current && useAppStore.getState().conversationId === session.conversationId) {
              await refreshSessionsRef.current();
            }
            return;
          }
          delete outputBufferRef.current[sessionId];
          delete outputCursorRef.current[sessionId];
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
    const targetOwner = owner || storeState.terminalSessions.find((item) => item.id === sessionId)?.conversationId || "";
    if (targetOwner) storeState.markTerminalSessionTerminating(sessionId, targetOwner);
    try {
      const state = useAppStore.getState();
      try {
        const result = await sendClientCommandAwaitResult(
          {
            type: "terminal.kill",
            session_id: sessionId,
            conversation_id: state.conversationId || undefined,
            workspace_root: state.workingDirectory || undefined,
          },
          "terminal.kill",
        );
        if (!commandResultSucceeded(result)) {
          useAppStore.getState().setTerminalRemovalFeedback(owner, result.message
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
          return false;
        }
        return true;
      } catch (error) {
        const values = { error: String(error) };
        useAppStore.getState().setTerminalRemovalFeedback(owner, {
          sessionId,
          message: translateLive()("terminal.status.stopFailedWithError", values),
          messageKey: "terminal.status.stopFailedWithError",
          messageValues: values,
          hostLocation,
        });
        return false;
      }
    } finally {
      useAppStore.getState().releaseTerminalSessionTerminating(sessionId);
    }
  };

  const restartSession = async (sessionId: string) => {
    const state = useAppStore.getState();
    const session = state.terminalSessions.find((item) => item.id === sessionId);
    if (!session?.conversationId) return;
    const owner = session.conversationId;
    setStatusNotice(null);
    try {
      if (!isDesktop()) {
        const result = await sendClientCommandAwaitResult(
          {
            type: "terminal.restart",
            session_id: sessionId,
            conversation_id: owner,
            workspace_root: state.workingDirectory || undefined,
          },
          "terminal.restart",
        );
        if (!commandResultSucceeded(result)) {
          if (isCurrentConversation(owner)) setStatusNotice(rawOrKeyNotice(result.message, "terminal.status.restartFailed"));
          return;
        }
        delete outputBufferRef.current[sessionId];
        delete outputCursorRef.current[sessionId];
      disposeTerminalView(sessionId);
        return;
      }
      const replacement = await ptyRestart(sessionId, owner);
      if (!replacement) {
        if (isCurrentConversation(owner)) setStatusNotice(keyNotice("terminal.status.restartFailedCreateNew"));
        return;
      }
      delete outputBufferRef.current[sessionId];
      delete outputCursorRef.current[sessionId];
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
      if (!isCurrentConversation(owner)) return;
      const store = useAppStore.getState();
      store.removeTerminalSession(sessionId);
      store.upsertTerminalSession(terminalSession);
      store.setActiveTerminalSession(terminalSession.id);
    } catch (error) {
      if (isCurrentConversation(owner)) setStatusNotice(keyNotice("terminal.status.restartFailedWithError", { error: String(error) }));
    }
  };

  const appendOutput = (
    sessionId: string, data: string, startCursor?: number, endCursor?: number,
    owner = useAppStore.getState().conversationId || "",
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
        outputBufferRef.current[sessionId] = "";
        missingOutput = true;
      }
      outputCursorRef.current[sessionId] = endCursor;
      outputBufferRef.current[sessionId] = `${outputBufferRef.current[sessionId] ?? ""}${appendedData}`.slice(-TERMINAL_OUTPUT_BUFFER_CHARS);
    } else {
      outputBufferRef.current[sessionId] = `${outputBufferRef.current[sessionId] ?? ""}${appendedData}`.slice(-TERMINAL_OUTPUT_BUFFER_CHARS);
    }
    const key = sessionId === "web-fallback" ? `fallback:${owner}` : sessionId;
    const view = terminalViewsRef.current.get(key);
    if (view?.owner === owner) {
      if (missingOutput) {
        view.term.reset();
        view.output = "";
        view.term.writeln(trRef.current("terminal.output.gapNotice"));
      }
      writeViewOutput(view, appendedData, endCursor);
    }
    if (!isCurrentConversation(owner)) return;
    const found = Array.from(appendedData.matchAll(DEV_SERVER_URL_RE), (match) => normalizeDetectedUrl(match[0]));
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

  const runWebFallbackCommand = (command: string) => {
    const state = useAppStore.getState();
    if (!state.conversationId) {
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
      appendOutput("web-fallback", "\r\n$ ");
      return;
    }
    appendOutput("web-fallback", "\r\n");
    sendClientCommand({
      type: "terminal.exec",
      command: trimmed,
      cwd: state.workingDirectory || undefined,
      conversation_id: state.conversationId,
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
    if (termRef.current === view.term) { termRef.current = null; fitRef.current = null; }
    view.term.dispose();
    view.host.remove();
    terminalViewsRef.current.delete(key);
  };

  const writeViewOutput = (view: TerminalView, data: string, cursor?: number) => {
    view.term.write(data);
    view.output = `${view.output}${data}`.slice(-TERMINAL_OUTPUT_BUFFER_CHARS);
    if (cursor !== undefined) view.cursor = cursor;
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
        if (endCursor === view.cursor && startCursor < view.cursor - view.output.length) {
          view.term.reset();
          view.output = "";
          writeViewOutput(view, output, endCursor);
        }
        return;
      }
      const skipped = startCursor > view.cursor;
      const gapPrefix = skipped ? `\r\n${trRef.current("terminal.output.gapNotice")}\r\n` : "";
      writeViewOutput(view, `${gapPrefix}${output.slice(Math.max(0, view.cursor - startCursor))}`, endCursor);
    } else if (output.startsWith(view.output)) {
      writeViewOutput(view, output.slice(view.output.length), endCursor);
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
          if (next.nextActiveId !== curState.activeTerminalSessionId) {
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
        if (sessionId) writeToSession(sessionId, input);
        else if (outputBufferRef.current["web-fallback"] !== undefined) writeWebFallbackInput(input);
      };
      const commandTracker = new TerminalCommandTracker();
      term.parser?.registerOscHandler?.(633, (data: string) => {
        const line = (term.buffer?.active?.baseY ?? 0) + (term.buffer?.active?.cursorY ?? 0);
        return commandTracker.handleOsc633(data, line);
      });
      const desktopPlatform = isDesktop() ? desktop()!.platformInfo.platform : null;
      const isMacOS = desktopPlatform !== null ? desktopPlatform === "darwin" : navigator.platform.startsWith("Mac");
      const pasteOnCtrlV = desktopPlatform !== null ? desktopPlatform === "win32" : navigator.platform.startsWith("Win");
      term.attachCustomKeyEventHandler?.((event: KeyboardEvent) => {
        if (event.type !== "keydown") return true;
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
      view = { owner, term, fit, host, hydrated: false, output: "", commandTracker };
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
      const runnerOutput = outputBufferRef.current["web-fallback"];
      if (runnerOutput) {
        if (!view.output) { view.term.reset(); writeViewOutput(view, runnerOutput); }
        else applySnapshotToView(key, runnerOutput);
      } else if (!state.conversationId || !state.workingDirectory) {
        view.term.reset();
      } else {
        view.term.reset();
        view.term.writeln(statusMessage || trRef.current(booting || autoCreating ? "terminal.placeholder.starting" : "terminal.placeholder.empty"));
      }
      view.hydrated = true;
      return view;
    }
    if (!view.hydrated) {
      writeViewOutput(view, outputBufferRef.current[sessionId] ?? "", outputCursorRef.current[sessionId]);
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
    const owner = state.conversationId || "";
    const sessionId = activeRef.current;
    const key = sessionId || `fallback:${owner}`;
    const ownerSessionIds = state.terminalSessions.filter((item) => item.conversationId === owner).map((item) => item.id);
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
      if (isDesktop() && snapshot.terminalMode === "pty") continue;
      if (snapshot.error) continue;
      const current = outputBufferRef.current[snapshot.id] ?? "";
      const merged = mergeTerminalOutputByCursor(
        snapshot.output, snapshot.outputStartCursor, snapshot.outputEndCursor,
        current, outputCursorRef.current[snapshot.id],
      );
      outputBufferRef.current[snapshot.id] = merged.output;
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
    for (const [key, view] of terminalViewsRef.current) {
      if (view.owner !== conversationId && !owners.has(view.owner)) {
        disposeTerminalView(key);
        delete outputBufferRef.current[key];
        delete outputCursorRef.current[key];
      }
    }
  }, [conversationIdsKey, conversationId]);

  const writeToSession = (sessionId: string, data: string) => {
    const session = useAppStore.getState().terminalSessions.find((item) => item.id === sessionId);
    if (!session || session.status === "exited") {
      setStatusNotice(keyNotice("terminal.status.sessionStopped"));
      return;
    }
    if (isDesktop()) {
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
      workspace_root: useAppStore.getState().workingDirectory || undefined,
    });
  };

  const safeFit = () => {
    const container = containerRef.current;
    if (!mountedRef.current || !visibleRef.current || !container || container.clientWidth <= 0 || container.clientHeight <= 0) return;
    const state = useAppStore.getState();
    const sessionId = activeRef.current;
    if (sessionId !== state.activeTerminalSessionId) return;
    const owner = state.conversationId || "";
    const fallbackKey = `fallback:${owner}`;
    for (const [viewKey, view] of terminalViewsRef.current) {
      if (view.owner !== owner || view.host.hidden) continue;
      if (viewKey === fallbackKey) {
        if (sessionId || view.term !== termRef.current || view.fit !== fitRef.current) continue;
        fitTerminalPreservingSelection(view.term, view.fit);
        continue;
      }
      const session = state.terminalSessions.find(item => item.id === viewKey && item.conversationId === owner);
      if (!session || state.terminatingTerminalSessions[viewKey]) continue;
      fitTerminalPreservingSelection(view.term, view.fit);
      if (session.status === "running") resizeSession(session, view);
    }
  };

  const resizeSession = (session: TerminalSessionInfo, view: TerminalView) => {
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
      if (isCurrentConversation(session.conversationId) && visibleRef.current && state.activeTerminalSessionId === session.id
        && activeRef.current === session.id && termRef.current === view.term && current?.pid === session.pid
        && current?.status === "running" && !state.terminatingTerminalSessions[session.id]) {
        setStatusNotice(keyNotice("terminal.status.resizeFailedWithError", { error: String(error) }));
      }
    };
    try {
      if (isDesktop()) {
        void Promise.resolve(ptyResize(session.id, cols, rows, session.conversationId)).catch(failed);
      } else if (!sendClientCommand({
        type: "terminal.resize",
        session_id: session.id,
        cols,
        rows,
        conversation_id: session.conversationId,
        workspace_root: useAppStore.getState().workingDirectory || undefined,
      })) view.requestedSize = undefined;
    } catch (error) {
      failed(error);
    }
  };

  const copyTerminalSelection = async (term = termRef.current) => {
    const text = term?.getSelection?.() ?? "";
    if (!text) return;
    const owner = useAppStore.getState().conversationId || "";
    try {
      await navigator.clipboard.writeText(text);
    } catch (error) {
      if (isCurrentConversation(owner)) {
        setStatusNotice(keyNotice("terminal.status.copyFailedWithError", { error: String(error) }));
      }
    }
  };

  const clearActiveTerminal = async () => {
    const state = useAppStore.getState();
    const sessionId = state.activeTerminalSessionId;
    const session = state.terminalSessions.find((item) => item.id === sessionId);
    if (!sessionId || !session) {
      webLineRef.current = "";
      fallbackIntroOnlyRef.current = false;
      termRef.current?.clear();
      if (outputBufferRef.current["web-fallback"] !== undefined) {
        outputBufferRef.current["web-fallback"] = "$ ";
        termRef.current?.write("$ ");
        const fallback = terminalViewsRef.current.get(`fallback:${state.conversationId || ""}`);
        if (fallback) fallback.output = "$ ";
      }
      termRef.current?.focus?.();
      return;
    }

    setStatusNotice(null);
    try {
      let clearCursor: number;
      if (isDesktop()) {
        const result = await ptyClear(session.id, session.conversationId);
        if (!result.cleared) {
          if (isCurrentConversation(session.conversationId)) {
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
            workspace_root: state.workingDirectory || undefined,
          },
          { silent: true },
        );
      } else {
        const result = await sendClientCommandAwaitResult(
          {
            type: "terminal.clear",
            session_id: session.id,
            conversation_id: session.conversationId,
            workspace_root: state.workingDirectory || undefined,
          },
          "terminal.clear",
        );
        if (!commandResultSucceeded(result)) {
          if (isCurrentConversation(session.conversationId)) {
            setStatusNotice(rawOrKeyNotice(result.message, "terminal.status.clearFailed"));
          }
          return;
        }
        clearCursor = result.data?.output_cursor as number;
      }

      const merged = mergeTerminalOutputByCursor(
        "", clearCursor, clearCursor,
        outputBufferRef.current[session.id] ?? "", outputCursorRef.current[session.id],
      );
      outputBufferRef.current[session.id] = merged.output;
      outputCursorRef.current[session.id] = merged.endCursor ?? clearCursor;
      if (!isCurrentConversation(session.conversationId)) return;
      const view = terminalViewsRef.current.get(session.id);
      if (view) {
        view.term.reset();
        view.output = "";
        view.cursor = clearCursor;
        view.commandTracker?.reset();
        writeViewOutput(view, merged.output, merged.endCursor);
      }
      state.upsertTerminalSnapshot({
        id: session.id,
        conversationId: session.conversationId,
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
      }
    } catch (error) {
      if (isCurrentConversation(session.conversationId)) {
        setStatusNotice(keyNotice("terminal.status.clearFailedWithError", { error: String(error) }));
      }
    }
  };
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
    const owner = state.conversationId || "";
    const wasActive = state.activeTerminalSessionId === id;
    autoCreateAttemptedRef.current = true;
    const removed = await killSession(id);
    if (!removed || !isCurrentConversation(owner)) return removed;
    onTabClosed?.(id, wasActive);
    if (!useAppStore.getState().terminalSessions.some(session => session.conversationId === owner && session.id !== id)) onLastTabClosed?.();
    return true;
  };

  const closeSplitPane = () => {
    splitSessionRef.current = null;
    setSplitSessionId(null);
  };

  const splitActiveTerminal = async () => {
    const state = useAppStore.getState();
    const curActive = state.activeTerminalSessionId;
    if (curActive) {
      splitSessionRef.current = curActive;
      setSplitSessionId(curActive);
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
        .filter((item) => item.conversationId === useAppStore.getState().conversationId)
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

  return <div ref={panelRef} className="mc-terminal-panel" data-terminal-visible={visible ? "true" : "false"}
    onMouseDown={event => { if (containerRef.current?.contains(event.target as Node)) termRef.current?.focus?.(); }}
    onContextMenu={event => {
      if (termRef.current?.hasSelection?.()) { event.preventDefault(); void copyTerminalSelection(); }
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
          if (conversationId) useAppStore.getState().setTerminalRemovalFeedback(conversationId, null);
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
        className={`mc-terminal-canvas${dragOver ? " is-drag-over" : ""}${hasSplit ? " is-split" : ""}`}
        onDragOver={(event) => {
          if (!hasDroppedFilePayload(event.dataTransfer)) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = "copy";
          setDragOver(true);
        }}
        onDragLeave={() => setDragOver(false)}
        onDrop={(event) => {
          setDragOver(false);
          const dropped = extractDroppedFilePaths(event.dataTransfer);
          if (!dropped.length) return;
          const formatted = formatDroppedPathsForShell(dropped, workingDirectory);
          if (!formatted) return;
          event.preventDefault();
          event.stopPropagation();
          if (activeSession?.status === "running") {
            writeToSession(activeSession.id, `${formatted} `);
            termRef.current?.focus?.();
          }
        }}
      />
    </div>
  </div>;
});
