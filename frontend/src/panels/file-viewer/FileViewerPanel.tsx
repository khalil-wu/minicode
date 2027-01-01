import { lazy, memo, Suspense, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type MutableRefObject, type ReactNode } from "react";
import { ClipboardCopy, Code2, ExternalLink, FileDiff, GitBlameIcon, Github, Table2 } from "../../lib/icons";
import { ChevronDown, ChevronUp, LoaderCircle, RichPreview, Search, Sliders, WordWrap, X } from "../../lib/icons";
import { useAppStore } from "../../stores";
import { useI18n } from "../../i18n";
import { Tip } from "../../components/Tooltip";
import { ContextMenu, type ContextMenuItem } from "../../components/ContextMenu";
import { FileOpenTargetIcon } from "../../components/FileOpenTargetIcon";
import { useDesktopPreferences } from "../../hooks/useDesktopPreferences";
import { useDesktopPreferenceTargets } from "../../hooks/useDesktopPreferenceTargets";
import { useFileChangeRevision } from "../../hooks/useFileChangeRevision";
import { getWebSocket } from "../../hooks/useWebSocket";
import { hasActiveFocusTrap, isImeComposingEvent } from "../../hooks/useFocusTrap";
import { desktop, isDesktop, runtime, type FileOpenTargetId } from "../../desktop/runtime";
import { openPreferredWebLink, preferredFileTargetForWorkspace } from "../../lib/open-preferred-target";
import { workspacePathWithin, workspaceRootsEqual } from "../../lib/workspace-path";
import { guessLanguageFromPath, useColorizedLines } from "../../lib/monaco-colorize";
import { apiBase, authHeaders, fetchWithTimeout } from "../../protocol/api";
import { appendWorkspaceOwner } from "../../protocol/workspace-owner";
import { fileWorkspaceComparisonOwner, fileWorkspaceRequestOwner, readFileWorkspaceBranches, readFileWorkspaceComparisonDiff, readFileWorkspaceComparisonOriginal, readFileWorkspaceComparisonPreview,
  readFileWorkspaceBinarySnapshot, readFileWorkspaceDiff, readFileWorkspaceOriginal, readFileWorkspacePreview, reconcileWorkspaceFileTab, workspaceFileAbsolutePath, type FileWorkspaceBranches } from "../../protocol/file-workspace";
import type { WorkspaceFilePreviewResponse } from "../../protocol/workspace";
import { openWorkspaceSourceFile } from "../../workspace/open-workspace-folder";
import { formatRelativeBlameTime, type GitBlameLineEntry } from "../useGitBlameDecoration";
import { toWorkspaceRelativePath } from "../useGitGutterDecorations";
import { isDelimitedTableFile } from "../../lib/delimited-table";
import { describeUnsupportedBinaryFile } from "./binary-file-message";
import { buildGitHubBlobUrl, resolveGitHubRemoteFromDelivery, type GitDeliveryGitHubPayload } from "./github-links";
import { resolveIdentifierFromMouseEvent } from "./lsp-identifiers";
import { hydrateCrossFileLspPreviews } from "./lsp-locations";
import {
  getLanguageServerMode,
  probeFileViewerLspStatus,
  queryFileViewerLsp,
  type FileViewerLspStatus,
  type LspNavMethod,
  type LspServerStatusProbe,
} from "./lsp-client";
import {
  CODE_NAVIGATION_SETTINGS_CHANGED_EVENT,
  CODE_NAVIGATION_STATUS_REFRESH_EVENT,
} from "../../protocol/code-navigation-settings";
import { FileViewerCsvPreview } from "./FileViewerCsvPreview";
import { FileViewerLspReferences, type LspNavigationPanel } from "./FileViewerLspReferences";
import { saveBlobFile } from "../../lib/save-blob";
import { copyText } from "../../lib/clipboard";
import { pushToast } from "../../overlays/ToastContainer";
import { MarkdownRenderer } from "../../chat/messages/MarkdownRenderer";
import { useDiffViewPreference } from "../../chat/diff/diff-view-preferences";
import { renderedOffsets } from "../../chat/diff/decorated-diff-syntax";
import { ConversationFilesTree } from "../../shell/tabs/ConversationFilesTree";
import { extractFileChangeHunks, fileViewerRows, type FileViewerRow } from "./file-viewer-rows";
import { FileViewerRenderScope } from "./FileViewerRenderScope";
import { FileViewerBreadcrumbs } from "./FileViewerBreadcrumbs";
import { FileViewModeButton } from "../FileViewModeButton";
import { FileBrowserFrame } from "../FileBrowserFrame";
import { useFileBrowserShell } from "../file-browser-state";
import { PanelVisibilityContext, usePanelVisible } from "../../shell/panel-visibility";
import { ImagePreviewWorkspace } from "../../components/image-preview/ImagePreviewWorkspace";
import { openImagePreviewOverlay } from "../../components/image-preview/image-preview-state";
import { SelectedTextOverlay } from "../../chat/SelectedTextOverlay";
import { detectArtifactTypeForPath, openArtifactEditor } from "../../lib/artifact-editor-navigation";
import { bytesToBase64 } from "../../lib/artifact-session-client";
import type { PdfFindCommand, PdfFindState } from "../PdfAttachmentPreview";
import "./FileViewerPanel.css";

const LazyPdfAttachmentPreview = lazy(() =>
  import("../PdfAttachmentPreview").then((module) => ({ default: module.PdfAttachmentPreview })),
);
const LazyHexBinaryViewer = lazy(() =>
  import("../HexBinaryViewer").then((module) => ({ default: module.HexBinaryViewer })),
);

const RICH_PREVIEW_STORAGE_KEY = "fileViewerRichPreview.1";
const RICH_PREVIEW_EVENT = "minicode:file-viewer-rich-preview-change";

// Codex 41015 Vo8S.A uses Lhpx.menu with the Electron menu gutter.
const viewerMenuStyle = {
  minWidth: "min(var(--app-menu-min-width, 220px), calc(100vw - 16px))",
  padding: "var(--app-menu-gutter, 6px)",
};

function readStoredRichPreviewPreference(): boolean | null {
  try {
    const raw = localStorage.getItem(RICH_PREVIEW_STORAGE_KEY);
    if (raw === "true") return true;
    if (raw === "false") return false;
  } catch {
    // Ignore storage read restrictions.
  }
  return null;
}

function writeStoredRichPreviewPreference(enabled: boolean): void {
  try {
    localStorage.setItem(RICH_PREVIEW_STORAGE_KEY, String(enabled));
  } catch {
    // Ignore storage quota errors.
  }
  window.dispatchEvent(new CustomEvent<boolean>(RICH_PREVIEW_EVENT, { detail: enabled }));
}

export interface FileViewerPanelProps { tabId: string; active?: boolean }
const NO_COLORIZED_FILE_ROWS: ReturnType<typeof fileViewerRows> = [];
type FileViewerChange = { kind: "addition" | "modification" | "deletion"; placement: "line" | "before" | "after" };
const NO_FILE_CHANGES: ReadonlyMap<number, FileViewerChange[]> = new Map();
const NO_BLAME_LINES: ReadonlyMap<number, GitBlameLineEntry> = new Map();
const viewerBlameCache = new Map<string, ReadonlyMap<number, GitBlameLineEntry>>();
// Match the native workspace-text query's freshness; revisions still revalidate.
const FILE_PREVIEW_FRESHNESS_MS = 5_000;

function fileViewerSourceChanges(rows: FileViewerRow[]) {
  const changes = new Map<number, FileViewerChange[]>();
  const lastLine = rows.reduce((line, row) => row.newLine ?? line, 1);
  let nextLine = 1, deletions = 0;
  let additions: FileViewerRow[] = [];
  const add = (line: number, change: FileViewerChange) => changes.set(line, [...(changes.get(line) ?? []), change]);
  const finish = () => {
    if (additions.length) {
      for (const row of additions) add(row.newLine!, { kind: deletions ? "modification" : "addition", placement: "line" });
    } else if (deletions) {
      const before = nextLine <= lastLine || nextLine <= 1;
      add(Math.max(before ? nextLine : nextLine - 1, 1), { kind: "deletion", placement: before ? "before" : "after" });
    }
    deletions = 0; additions = [];
  };
  for (const row of rows) {
    if (row.kind === "context") { finish(); nextLine = row.newLine! + 1; }
    else if (row.kind === "del") deletions += 1;
    else { additions.push(row); nextLine = row.newLine! + 1; }
  }
  finish();
  return changes;
}

type FileViewerFindHit = { row: number; start: number; end: number; ordinal: number };
type FileViewerLocation = { id: string; line: number; column?: number };

// Codex 154702.ZfsC collapses the selection inside the mounted line, without focusing the viewer.
function placeSourceCaret(code: HTMLElement, source: string, column: number) {
  const root = code.getRootNode() as ShadowRoot & { getSelection?: () => Selection | null };
  const selection = root.getSelection?.() ?? code.ownerDocument.getSelection();
  if (!selection) return;
  let offset = Math.max(0, Math.min(source.length, column - 1));
  const rendered = code.textContent ?? "";
  if (source.length !== rendered.length && source.includes("\t")) offset = renderedOffsets(source, rendered)[offset];
  const walker = code.ownerDocument.createTreeWalker(code, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const size = (node as Text).length;
    if (offset <= size) {
      selection.collapse(node, offset);
      return;
    }
    offset -= size;
  }
}

const FileViewerCode = memo(function FileViewerCode({ rows, syntax, query, active, activeHit, location, revealed, changes, blameByLine, activeJumpLine, onLineContextMenu }: {
  rows: FileViewerRow[]; syntax: string[] | null; query: string; active: boolean; activeHit: FileViewerFindHit | null;
  location?: FileViewerLocation; revealed: MutableRefObject<string | undefined>;
  changes: ReadonlyMap<number, FileViewerChange[]>;
  blameByLine?: ReadonlyMap<number, GitBlameLineEntry>;
  activeJumpLine?: number | null;
  onLineContextMenu?: (event: ReactMouseEvent<HTMLDivElement>, lineNumber: number, text: string) => void;
}) {
  const codeRoot = useRef<HTMLDivElement>(null);
  const pendingColor = useRef<{ id: string; focus: Element | null }>();
  useLayoutEffect(() => {
    pendingColor.current = undefined;
    if (!active || location && location.id !== revealed.current) return;
    const row = activeHit?.row ?? (activeJumpLine != null ? activeJumpLine - 1 : undefined);
    if (row != null) codeRoot.current?.children[row]?.scrollIntoView({ block: "center" });
  }, [activeHit?.ordinal, query, activeJumpLine]);
  // Like 417083, handle each request once after the active source rows actually mount.
  useLayoutEffect(() => {
    if (!location) { pendingColor.current = undefined; return; }
    const index = Math.min(rows.length, Math.max(1, location.line)) - 1;
    const row = codeRoot.current?.children[index];
    const code = row?.querySelector("code");
    // StrictMode can replay the portal with a detached container before the live shadow tree mounts.
    if (!row?.isConnected || !code) return;
    if (location.id !== revealed.current) {
      row.scrollIntoView({ block: "center" });
      revealed.current = location.id;
      pendingColor.current = !syntax && !query && location.column != null
        ? { id: location.id, focus: code.ownerDocument.activeElement } : undefined;
    } else {
      // Colorization replaces text nodes. Restore the caret only while the user has not moved on.
      if (!syntax || pendingColor.current?.id !== location.id) return;
      const { focus } = pendingColor.current;
      pendingColor.current = undefined;
      if (focus !== code.ownerDocument.activeElement || code.ownerDocument.getSelection()?.isCollapsed === false) return;
    }
    if (location.column != null) placeSourceCaret(code, rows[index].text, location.column);
  }, [location, rows, syntax]);
  const normalizedQuery = query.toLocaleLowerCase();
  const hasBlame = Boolean(blameByLine && blameByLine.size > 0);
  const highlight = (rowIndex: number, text: string) => {
    const normalizedText = text.toLocaleLowerCase();
    const values: ReactNode[] = []; let from = 0, index = normalizedText.indexOf(normalizedQuery);
    while (index >= 0) {
      const end = index + query.length;
      const isCurrent = activeHit?.row === rowIndex && activeHit.start === index;
      values.push(text.slice(from, index), <mark key={index} data-search-match-start={index} data-search-match-end={end} data-search-current={isCurrent ? "true" : undefined}>{text.slice(index, end)}</mark>);
      from = end; index = normalizedText.indexOf(normalizedQuery, from);
    }
    values.push(text.slice(from)); return values;
  };
  return <div ref={codeRoot} className="mc-file-viewer-code" onPointerDownCapture={() => { pendingColor.current = undefined; }}>{rows.map((row, index) => {
    const number = row.newLine!;
    const blame = hasBlame ? blameByLine?.get(number) : undefined;
    const blameTitle = blame
      ? (blame.uncommitted
        ? "Not Committed Yet"
        : `${blame.short_sha} · ${blame.author}${blame.author_time ? ` · ${formatRelativeBlameTime(blame.author_time)}` : ""}${blame.summary ? ` — ${blame.summary}` : ""}`)
      : undefined;
    const blameLabel = blame
      ? (blame.uncommitted
        ? "Uncommitted"
        : `${blame.author} · ${blame.short_sha}${blame.author_time ? ` · ${formatRelativeBlameTime(blame.author_time)}` : ""}`)
      : "";
    return <div key={index} data-file-row={index} data-line-number={number} className="mc-file-viewer-line" data-search-hit={activeHit?.row === index} data-jump-target={activeJumpLine === number ? "true" : undefined} onContextMenu={(event) => onLineContextMenu?.(event, number, row.text)}>
      <span className="mc-file-viewer-number">{changes.get(number)?.map((change, changeIndex) => <span key={changeIndex}
        className="mc-file-viewer-change" aria-hidden="true" data-file-change-kind={change.kind} data-file-change-placement={change.placement}
        data-file-change-run-start={change.placement === "line" && !changes.get(number - 1)?.some(value => value.kind === change.kind && value.placement === "line") ? "" : undefined}
        data-file-change-run-end={change.placement === "line" && !changes.get(number + 1)?.some(value => value.kind === change.kind && value.placement === "line") ? "" : undefined} />)}{number}</span>
      {hasBlame && (
        <span
          className="mc-file-viewer-blame"
          data-file-blame={blame ? "true" : undefined}
          aria-hidden={blame ? undefined : true}
          title={blameTitle}
          style={{
            flexShrink: 0,
            width: 176,
            padding: "0 8px",
            marginRight: 8,
            borderRight: "1px solid var(--border-subtle)",
            color: "var(--text-muted)",
            fontSize: "11px",
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
            userSelect: "none",
          }}
        >
          {blameLabel}
        </span>
      )}
      {query ? <code>{highlight(index, row.text) || " "}</code> : syntax?.[index] ? <code dangerouslySetInnerHTML={{ __html: syntax[index] }} /> : <code>{row.text || " "}</code>}
    </div>;
  })}</div>;
});

export function FileViewerPanel({ tabId, active = true }: FileViewerPanelProps) {
  const tab = useAppStore(state => state.workspaceFileTabs.find(value => value.id === tabId));
  const visible = usePanelVisible() && active;
  return tab ? <PanelVisibilityContext.Provider value={visible}><FileViewer key={tab.id} tabId={tab.id} active={visible} /></PanelVisibilityContext.Provider> : null;
}

function FileViewer({ tabId, active }: Required<FileViewerPanelProps>) {
  const { t, locale, formatMessage } = useI18n();
  const isEn = locale === "en-US";
  const storedTab = useAppStore(state => state.workspaceFileTabs.find(value => value.id === tabId)!);
  const conversation = useAppStore(state => state.conversations.find(value => value.id === storedTab.owner.conversationId));
  const tab = useMemo(() => reconcileWorkspaceFileTab(storedTab, useAppStore.getState()), [storedTab, conversation]);
  const connected = useAppStore(state => state.isConnected);
  const treeVersion = useAppStore(state => state.fileTreeVersion);
  const absolutePath = workspaceFileAbsolutePath(tab.owner, tab.path);
  const showChanges = tab.showChanges ?? true;
  const setShowChanges = (value: boolean) => useAppStore.getState().setWorkspaceFileTabShowChanges(tabId, value);
  const selectedVersion = showChanges ? tab.comparisonTarget : undefined;
  const comparisonRoot = tab.comparisonRoot ?? tab.workspaceRoot ?? tab.owner.executionCwd;
  const comparisonOwner = useMemo(() => fileWorkspaceComparisonOwner(tab.owner, comparisonRoot), [tab.owner, comparisonRoot]);
  const fileRevision = useFileChangeRevision(tab.owner.executionCwd, absolutePath);
  const version = `${treeVersion}:${fileRevision}`;
  const { preferences } = useDesktopPreferences();
  const { targets: openTargets } = useDesktopPreferenceTargets(active);
  const ownerKey = JSON.stringify([tab.owner.scopeId, tab.owner.conversationId, tab.owner.executionCwd, tab.owner.browserRoot, tab.owner.environmentId]);
  const gitOwnerKey = JSON.stringify([comparisonOwner.scopeId, comparisonOwner.conversationId,
    comparisonOwner.environmentId, comparisonOwner.executionCwd, comparisonRoot]);
  const comparisonKey = JSON.stringify([ownerKey, tab.path, comparisonRoot, tab.comparisonTarget, tab.isDeleted]);
  const fileKey = selectedVersion ? comparisonKey : JSON.stringify([ownerKey, tab.path]);
  const refreshKey = JSON.stringify([fileKey, version]);
  const [previewState, setPreview] = useState<{ key: string; version: string; loadedAt: number; value: WorkspaceFilePreviewResponse }>();
  const previewCheckedAfterConnection = useRef(false);
  const preview = previewState?.key === fileKey ? previewState.value : null;
  const previewCurrent = previewState?.key === fileKey && previewState.version === version;
  const [loading, setLoading] = useState(true);
  const [errorState, setError] = useState<{ key: string; message: string }>();
  const error = errorState?.key === refreshKey ? errorState.message : "";
  const [branchState, setBranches] = useState<{ key: string; value?: FileWorkspaceBranches; error?: string }>();
  const [baseSelection, setBaseSelection] = useState<{ key: string; value: string }>();
  const base = baseSelection?.key === gitOwnerKey ? baseSelection.value : "";
  const [patchState, setPatch] = useState<{ key: string; base: string; value: string }>();
  const patch = patchState?.key === comparisonKey && patchState.base === base ? patchState.value : "";
  const [comparisonLoading, setComparisonLoading] = useState(false);
  const [comparisonFailure, setComparisonError] = useState<{ key: string; base: string; message: string }>();
  const [wordWrap, setWordWrap] = useDiffViewPreference("wrap");
  const treeVisible = useFileBrowserShell(state => state.treeVisible);
  const [treeRoot, setTreeRoot] = useState(tab.workspaceRoot ?? tab.owner.browserRoot);
  const [treeRootSelected, setTreeRootSelected] = useState(Boolean(tab.workspaceRoot));
  const changeTreeRoot = (path: string) => { setTreeRootSelected(true); setTreeRoot(path); };
  useEffect(() => { setTreeRoot(tab.workspaceRoot ?? tab.owner.browserRoot); setTreeRootSelected(Boolean(tab.workspaceRoot)); }, [tab.workspaceRoot, tab.owner.browserRoot]);
  const [find, setFind] = useState(false);
  const [externalFindActive, setExternalFindActive] = useState(false);
  const [findFocusNonce, setFindFocusNonce] = useState(0);
  const [query, setQuery] = useState("");
  const [hit, setHit] = useState(0);
  const [pdfFindState, setPdfFindState] = useState<PdfFindState>({ current: 0, total: 0, pending: false, query: "" });
  const [pdfFindCommand, setPdfFindCommand] = useState<PdfFindCommand | null>(null);
  const pdfFindNonceRef = useRef(0);
  const isPdfFileRef = useRef(false);
  const [openingRichEditor, setOpeningRichEditor] = useState(false);
  const dispatchPdfFindCommand = (action: PdfFindCommand["action"], nextQuery?: string) => {
    pdfFindNonceRef.current += 1;
    setPdfFindCommand({ nonce: pdfFindNonceRef.current, action, query: nextQuery });
  };
  const queryRef = useRef(query);
  queryRef.current = query;
  const hitsLenRef = useRef(0);
  const findReturnFocusRef = useRef<HTMLElement | null>(null);
  const captureFindReturnFocus = () => {
    const activeEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (!activeEl?.closest(".mc-file-viewer-find")) {
      findReturnFocusRef.current =
        activeEl && activeEl !== document.body && activeEl !== document.documentElement
          ? activeEl
          : panelRootRef.current;
    }
  };
  const closeFind = (restoreFocus = true) => {
    setFind(false);
    setQuery("");
    if (isPdfFileRef.current) dispatchPdfFindCommand("close");
    if (restoreFocus) {
      const target = findReturnFocusRef.current;
      findReturnFocusRef.current = null;
      const restoreTarget =
        target && target.isConnected && target !== document.body && target !== document.documentElement
          ? target
          : panelRootRef.current?.isConnected
            ? panelRootRef.current
            : null;
      if (restoreTarget) {
        queueMicrotask(() => {
          if (hasActiveFocusTrap()) return;
          if (restoreTarget.isConnected) restoreTarget.focus({ preventScroll: true });
        });
      }
    }
  };
  const openOrFocusFind = () => {
    captureFindReturnFocus();
    setExternalFindActive(false);
    setFind(true);
    setFindFocusNonce(value => value + 1);
  };
  const [menu, setMenu] = useState<{ kind: "viewer" | "open"; anchor: HTMLButtonElement; focusFirst: boolean } | null>(null);
  const [lineContextMenu, setLineContextMenu] = useState<{
    x: number;
    y: number;
    lineNumber: number;
    character: number;
    symbolName: string;
  } | null>(null);
  const [activeHunkIndex, setActiveHunkIndex] = useState(0);
  const [goToLineOpen, setGoToLineOpen] = useState(false);
  const [goToLineInput, setGoToLineInput] = useState("");
  const [goToLineInvalid, setGoToLineInvalid] = useState(false);
  const goToLineRangeId = useId();
  const goToLineErrorId = useId();
  const [richLocation, setRichLocation] = useState<string>();
  const [jump, setJump] = useState<{ key: string; request?: string; line: number }>();
  const jumpLine = jump?.key === fileKey && jump.request === tab.locationRequestId ? jump.line : null;
  const setJumpLine = (line: number) => {
    setRichLocation(undefined);
    setJump({ key: fileKey, request: tab.locationRequestId, line });
  };
  const panelRootRef = useRef<HTMLElement>(null);
  const goToLineInputRef = useRef<HTMLInputElement>(null);
  const goToLineReturnFocusRef = useRef<HTMLElement | null>(null);
  const openGoToLine = useCallback(() => {
    if (goToLineInputRef.current) {
      goToLineInputRef.current.focus({ preventScroll: true });
      goToLineInputRef.current.select();
      return;
    }
    const activeEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (!activeEl?.closest(".mc-file-viewer-goto")) {
      goToLineReturnFocusRef.current =
        activeEl && activeEl !== document.body && activeEl !== document.documentElement
          ? activeEl
          : panelRootRef.current;
    }
    if (find) {
      setFind(false);
      setQuery("");
    }
    setGoToLineInput("");
    setGoToLineInvalid(false);
    setGoToLineOpen(true);
  }, [find]);
  const closeGoToLine = useCallback((restoreFocus = true) => {
    setGoToLineOpen(false);
    if (restoreFocus) {
      const target = goToLineReturnFocusRef.current;
      goToLineReturnFocusRef.current = null;
      const restoreTarget =
        target && target.isConnected && target !== document.body && target !== document.documentElement
          ? target
          : panelRootRef.current?.isConnected
            ? panelRootRef.current
            : null;
      if (restoreTarget) {
        queueMicrotask(() => {
          if (hasActiveFocusTrap()) return;
          if (restoreTarget.isConnected) restoreTarget.focus({ preventScroll: true });
        });
      }
    }
  }, []);
  const activeRef = useRef(active);
  activeRef.current = active;
  useEffect(() => {
    const onExternalFind = (event: Event) => {
      const detail = (event as CustomEvent<{
        tabId?: string;
        query?: string;
        focus?: boolean;
        direction?: "next" | "prev";
        close?: boolean;
        externalHost?: boolean;
      }>).detail;
      if (!detail || typeof detail !== "object") return;
      if (detail.tabId ? detail.tabId !== tabId : !activeRef.current) return;
      if (detail.close) {
        setExternalFindActive(false);
        setFind(false);
        setQuery("");
        setHit(0);
        if (isPdfFileRef.current) dispatchPdfFindCommand("close");
        return;
      }
      if (detail.externalHost) {
        setFind(false);
        setExternalFindActive(true);
        if (typeof detail.query === "string" && detail.query !== queryRef.current) {
          setQuery(detail.query);
          setHit(0);
          if (isPdfFileRef.current) dispatchPdfFindCommand("search", detail.query);
        }
        if (detail.direction) {
          if (isPdfFileRef.current) {
            dispatchPdfFindCommand(detail.direction, detail.query ?? queryRef.current);
          } else {
            const total = hitsLenRef.current;
            if (total > 0) {
              setHit((value) => (value + (detail.direction === "prev" ? -1 : 1) + total) % total);
            }
          }
        }
        return;
      }
      setExternalFindActive(false);
      if (detail.focus !== false) captureFindReturnFocus();
      if (typeof detail.query === "string") {
        setQuery(detail.query);
        if (isPdfFileRef.current) dispatchPdfFindCommand("search", detail.query);
      }
      setFind(true);
      if (detail.focus !== false) setFindFocusNonce((value) => value + 1);
    };
    window.addEventListener("file-viewer:find", onExternalFind);
    return () => window.removeEventListener("file-viewer:find", onExternalFind);
  }, [tabId]);
  useEffect(() => {
    if (!active) return;
    const onGoToLine = () => {
      openGoToLine();
      queueMicrotask(() => {
        if (hasActiveFocusTrap()) return;
        goToLineInputRef.current?.focus();
      });
    };
    window.addEventListener("file-viewer:goto-line", onGoToLine);
    return () => {
      window.removeEventListener("file-viewer:goto-line", onGoToLine);
    };
  }, [active, openGoToLine]);
  const delimitedType = useMemo(() => isDelimitedTableFile(tab.path), [tab.path]);
  const [renderCsvTable, setRenderCsvTable] = useState(Boolean(isDelimitedTableFile(tab.path)));
  const [lspPanel, setLspPanel] = useState<LspNavigationPanel | null>(null);
  const [lspServerProbeState, setLspServerProbeState] = useState<{
    key: string;
    probe: LspServerStatusProbe;
  } | null>(null);
  const [lspProbeNonce, setLspProbeNonce] = useState(0);
  const lspRequestRef = useRef<{ token: symbol; controller: AbortController } | null>(null);
  const invalidateLspNavigation = (clearPanel = true) => {
    const current = lspRequestRef.current;
    lspRequestRef.current = null;
    if (current) current.controller.abort();
    if (clearPanel) setLspPanel(null);
  };
  useEffect(() => {
    setJump(undefined);
    setActiveHunkIndex(0);
  }, [comparisonKey, tab.locationRequestId]);
  useEffect(() => {
    setMenu(null);
    setLineContextMenu(null);
    setGoToLineOpen(false);
    invalidateLspNavigation(true);
    setPdfFindState({ current: 0, total: 0, pending: false, query: "" });
    setPdfFindCommand(null);
    return () => {
      invalidateLspNavigation(true);
    };
  }, [fileKey, tab.path]);
  useEffect(() => {
    const onSettingsChanged = () => setLspProbeNonce((value) => value + 1);
    window.addEventListener(CODE_NAVIGATION_SETTINGS_CHANGED_EVENT, onSettingsChanged);
    window.addEventListener(CODE_NAVIGATION_STATUS_REFRESH_EVENT, onSettingsChanged);
    return () => {
      window.removeEventListener(CODE_NAVIGATION_SETTINGS_CHANGED_EVENT, onSettingsChanged);
      window.removeEventListener(CODE_NAVIGATION_STATUS_REFRESH_EVENT, onSettingsChanged);
    };
  }, []);
  const [mediaSource, setMediaUrl] = useState<{ key: string; url: string }>();
  const mediaUrl = mediaSource?.key === refreshKey ? mediaSource.url : "";
  const [mediaLoading, setMediaLoading] = useState(false);
  const [richPreference, setRenderRichState] = useState<boolean>(() => readStoredRichPreviewPreference() ?? Boolean(tab.isPreview));
  const renderRich = richPreference && ((tab.line == null && jumpLine == null) || richLocation === (tab.locationRequestId ?? tab.id));
  useEffect(() => {
    setRenderCsvTable(Boolean(delimitedType) && tab.line == null);
  }, [tab.path, tab.locationRequestId, tab.line, delimitedType]);
  // Codex xKfU.ReviewFileSourceItem keeps only the path explicitly switched to source in this tab.
  const [htmlSourceFile, setHtmlSourceFile] = useState<string | null>(null);
  const setRenderRich = (next: boolean) => {
    setRichLocation(tab.locationRequestId ?? tab.id);
    setRenderRichState(next);
    writeStoredRichPreviewPreference(next);
  };
  useEffect(() => {
    const syncPreference = (event: Event) => {
      const detail = (event as CustomEvent<boolean>).detail;
      if (typeof detail === "boolean") setRenderRichState(detail);
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key !== RICH_PREVIEW_STORAGE_KEY) return;
      const stored = readStoredRichPreviewPreference();
      if (stored !== null) setRenderRichState(stored);
    };
    window.addEventListener(RICH_PREVIEW_EVENT, syncPreference);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener(RICH_PREVIEW_EVENT, syncPreference);
      window.removeEventListener("storage", onStorage);
    };
  }, []);
  const [showGitBlame, setShowGitBlame] = useDiffViewPreference("fileSourceGitBlame");
  const [blameState, setBlameState] = useState<{ key: string; lines: ReadonlyMap<number, GitBlameLineEntry> }>();
  const [showHexBinary, setShowHexBinary] = useState(false);
  useEffect(() => {
    setShowHexBinary(false);
  }, [fileKey]);
  const findInput = useRef<HTMLInputElement>(null);
  const viewerContentRef = useRef<HTMLDivElement>(null);
  const withinComparisonRoot = workspacePathWithin(absolutePath, comparisonRoot);
  const branches = withinComparisonRoot && branchState?.key === gitOwnerKey ? branchState.value : undefined;
  const isGitRepo = Boolean(branches?.is_git_repo);
  const comparisonError = (withinComparisonRoot && branchState?.key === gitOwnerKey ? branchState.error : undefined)
    || (comparisonFailure?.key === comparisonKey && comparisonFailure.base === base ? comparisonFailure.message : "");
  const treeOwner = useMemo(() => fileWorkspaceComparisonOwner(tab.owner, treeRoot), [tab.owner, treeRoot]);
  const readOriginal = useCallback((signal?: AbortSignal) => selectedVersion
    ? readFileWorkspaceComparisonOriginal(tab.owner, tab.path, selectedVersion, tab.isDeleted ? "old" : "new", signal, comparisonRoot)
    : readFileWorkspaceOriginal(tab.owner, tab.path, signal),
    [tab.owner, tab.path, selectedVersion, tab.isDeleted, comparisonRoot]);
  const readBinarySnapshot = useCallback((signal: AbortSignal) => readFileWorkspaceBinarySnapshot(tab.owner, tab.path, signal),
    [tab.owner, tab.path]);

  useEffect(() => { useAppStore.getState().reconcileWorkspaceFileTabs(); }, [storedTab, conversation]);

  useEffect(() => {
    if (!connected) { previewCheckedAfterConnection.current = false; return; }
    if (!active || previewCurrent && previewCheckedAfterConnection.current
      && performance.now() - previewState.loadedAt < FILE_PREVIEW_FRESHNESS_MS) return;
    const operation = new AbortController();
    setLoading(true); setError({ key: refreshKey, message: "" });
    // StrictMode replaces the initial effect before the first microtask. A
    // retired lease must not send a workspace read before its cleanup runs.
    const pending = Promise.resolve().then(() => {
      if (operation.signal.aborted) return;
      return selectedVersion
        ? readFileWorkspaceComparisonPreview(tab.owner, tab.path, selectedVersion, tab.isDeleted ? "old" : "new", operation.signal, comparisonRoot)
        : readFileWorkspacePreview(tab.owner, tab.path, operation.signal);
    });
    void pending.then(value => {
      if (!operation.signal.aborted && value !== undefined) {
        previewCheckedAfterConnection.current = true;
        setPreview({ key: fileKey, version, loadedAt: performance.now(), value });
      }
    }).catch(reason => { if (!operation.signal.aborted) setError({ key: refreshKey, message: reason instanceof Error ? reason.message : String(reason) }); })
      .finally(() => { if (!operation.signal.aborted) setLoading(false); });
    return () => operation.abort();
  }, [fileKey, active, connected, version]);

  useEffect(() => {
    if (!active || !connected || !withinComparisonRoot) return;
    const operation = new AbortController();
    void readFileWorkspaceBranches(comparisonOwner, operation.signal, undefined, comparisonRoot).then(value => {
      if (operation.signal.aborted) return;
      setBranches({ key: gitOwnerKey, value });
      setBaseSelection(current => current?.key === gitOwnerKey ? current : { key: gitOwnerKey, value: value.default_base_branch || "HEAD" });
    }).catch(reason => {
      if (!operation.signal.aborted) setBranches(current => ({ key: gitOwnerKey,
        value: current?.key === gitOwnerKey ? current.value : undefined, error: reason instanceof Error ? reason.message : String(reason) }));
    });
    return () => operation.abort();
  }, [gitOwnerKey, withinComparisonRoot, active, connected, version]);

  useEffect(() => {
    if (!active || !connected || !isGitRepo || !base && !tab.comparisonTarget) return;
    const operation = new AbortController();
    setComparisonError({ key: comparisonKey, base, message: "" }); setPatch(undefined); setComparisonLoading(true);
    const pending = tab.comparisonTarget
      ? readFileWorkspaceComparisonDiff(tab.owner, tab.path, tab.comparisonTarget, operation.signal, comparisonRoot)
      : readFileWorkspaceDiff(comparisonOwner, absolutePath, base, operation.signal, comparisonRoot).then(value => value.diff);
    void pending.then(value => {
      if (!operation.signal.aborted) setPatch({ key: comparisonKey, base, value });
    }).catch(reason => { if (!operation.signal.aborted) setComparisonError({ key: comparisonKey, base, message: reason instanceof Error ? reason.message : String(reason) }); })
      .finally(() => { if (!operation.signal.aborted) setComparisonLoading(false); });
    return () => { operation.abort(); setComparisonLoading(false); };
  }, [comparisonKey, active, connected, isGitRepo, base, version]);

  const media = preview?.media_type ?? "";
  const isPdfFile = media === "application/pdf";
  isPdfFileRef.current = isPdfFile;
  const nativeMedia = /^(image\/|audio\/|video\/|application\/pdf)/.test(media);
  useEffect(() => {
    if (!active || !connected || !previewCurrent || !nativeMedia) return;
    const operation = new AbortController();
    let url = "";
    setMediaLoading(true);
    void readOriginal(operation.signal).then(blob => {
      if (operation.signal.aborted) return;
      url = URL.createObjectURL(blob); setMediaUrl({ key: refreshKey, url });
    }).catch(reason => { if (!operation.signal.aborted) setError({ key: refreshKey, message: reason instanceof Error ? reason.message : String(reason) }); })
      .finally(() => { if (!operation.signal.aborted) setMediaLoading(false); });
    return () => { operation.abort(); if (url) URL.revokeObjectURL(url); setMediaUrl(undefined); setMediaLoading(false); };
  }, [fileKey, active, connected, media, nativeMedia, version, previewCurrent]);

  const isHtmlFile = media === "text/html" || /\.html?$/i.test(tab.path);
  const findActive = find || externalFindActive;
  const previewingMarkdown = renderRich && media === "text/markdown" && !findActive;
  const canToggleHtml = isHtmlFile && preview !== null && !nativeMedia && preview.kind !== "binary"
    && tab.line == null && tab.column == null && tab.endLine == null;
  const renderHtml = htmlSourceFile !== fileKey;
  const previewingHtml = canToggleHtml && renderHtml && !findActive;
  const previewingCsv = Boolean(delimitedType) && renderCsvTable && !findActive && !goToLineOpen && !nativeMedia && preview?.kind !== "binary";
  const rows = useMemo(() => {
    const source = fileViewerRows(preview?.content ?? "", "", false);
    return source.length ? source : [{ text: "", kind: "context" as const, oldLine: 1, newLine: 1 }];
  }, [preview?.content]);
  const sourceChanges = useMemo(() => !patch || !isGitRepo || comparisonError || comparisonLoading ? NO_FILE_CHANGES
    : fileViewerSourceChanges(fileViewerRows(preview?.content ?? "", patch, true)), [preview?.content, patch, comparisonError, comparisonLoading, isGitRepo]);
  const changeHunks = useMemo(() => extractFileChangeHunks(sourceChanges), [sourceChanges]);
  const visibleChanges = showChanges ? sourceChanges : NO_FILE_CHANGES;
  const showSource = preview !== null && !nativeMedia && preview.kind !== "binary" && !previewingMarkdown && !previewingHtml && !previewingCsv;
  const blameRequestKey = `${comparisonRoot}\0${absolutePath}\0${version}`;
  useEffect(() => {
    if (!showGitBlame || !active || !connected || !isGitRepo || !showSource) return;
    const relativePath = toWorkspaceRelativePath(absolutePath, comparisonRoot) || tab.path;
    if (!relativePath || !comparisonRoot) return;
    const cached = viewerBlameCache.get(blameRequestKey);
    if (cached) {
      setBlameState({ key: blameRequestKey, lines: cached });
      return;
    }
    const controller = new AbortController();
    const url = new URL("/api/workspace/git/blame", apiBase());
    url.searchParams.set("file", relativePath);
    url.searchParams.set("workspace_root", comparisonRoot);
    if (isDesktop()) url.searchParams.set("path", comparisonRoot);
    const sessionId = getWebSocket()?.sessionId?.trim() || "";
    const ownerConversationId = tab.owner.conversationId?.trim() || "";
    if (sessionId && ownerConversationId) {
      appendWorkspaceOwner(url, {
        session_id: sessionId,
        conversation_id: ownerConversationId,
        ...(tab.owner.environmentId ? { environment_id: tab.owner.environmentId } : {}),
      });
    }
    void fetchWithTimeout(url, {
      method: "GET",
      signal: controller.signal,
      headers: authHeaders(),
    }).then(async (response) => {
      if (!response.ok || controller.signal.aborted) return;
      const payload = (await response.json()) as { available?: boolean; lines?: GitBlameLineEntry[] };
      if (controller.signal.aborted || !payload.available || !Array.isArray(payload.lines)) return;
      const map = new Map<number, GitBlameLineEntry>();
      for (const entry of payload.lines) map.set(entry.line, entry);
      if (viewerBlameCache.size >= 32) {
        const oldest = viewerBlameCache.keys().next().value;
        if (oldest !== undefined) viewerBlameCache.delete(oldest);
      }
      viewerBlameCache.set(blameRequestKey, map);
      setBlameState({ key: blameRequestKey, lines: map });
    }).catch(() => {
      // Blame is best-effort enrichment; keep source view usable on error.
    });
    return () => controller.abort();
  }, [showGitBlame, active, connected, isGitRepo, showSource, absolutePath, comparisonRoot, tab.path, tab.owner.conversationId, tab.owner.environmentId, blameRequestKey]);
  const visibleBlame = showGitBlame && blameState?.key === blameRequestKey ? blameState.lines : NO_BLAME_LINES;
  const language = guessLanguageFromPath(tab.path);
  const monacoTokens = useAppStore(state => language !== "plaintext" && !state.appearanceThemes[state.resolvedTheme]);
  const syntax = useColorizedLines(active && showSource ? rows : NO_COLORIZED_FILE_ROWS, language);
  const retainedSyntax = useRef<{ rows: FileViewerRow[]; value: string[] | null; monacoTokens: boolean }>();
  if (active && showSource) retainedSyntax.current = { rows, value: syntax, monacoTokens };
  const sourceSyntax = active ? syntax : retainedSyntax.current?.rows === rows ? retainedSyntax.current.value : null;
  const sourceMonacoTokens = active ? monacoTokens : retainedSyntax.current?.rows === rows ? retainedSyntax.current.monacoTokens : false;
  const normalizedQuery = query.toLocaleLowerCase();
  const hits = useMemo<FileViewerFindHit[]>(() => {
    if (!normalizedQuery) return [];
    const results: FileViewerFindHit[] = [];
    rows.forEach((row, rowIndex) => {
      const normalizedText = row.text.toLocaleLowerCase();
      let from = 0;
      let index = normalizedText.indexOf(normalizedQuery, from);
      while (index >= 0) {
        const end = index + query.length;
        results.push({ row: rowIndex, start: index, end, ordinal: results.length });
        from = end;
        index = normalizedText.indexOf(normalizedQuery, from);
      }
    });
    return results;
  }, [rows, normalizedQuery, query.length]);
  hitsLenRef.current = isPdfFile ? pdfFindState.total : hits.length;
  useEffect(() => { setHit(0); }, [query]);
  const effectiveFindTotal = isPdfFile ? pdfFindState.total : hits.length;
  const effectiveFindCurrent = isPdfFile
    ? pdfFindState.current
    : (hits.length > 0 ? (hit % hits.length) + 1 : 0);
  useEffect(() => {
    if (!active || (!externalFindActive && !find)) return;
    window.dispatchEvent(new CustomEvent("file-viewer:find-state", {
      detail: { tabId, current: effectiveFindCurrent, total: effectiveFindTotal },
    }));
  }, [active, externalFindActive, find, effectiveFindCurrent, effectiveFindTotal, query, tabId]);
  const activeHit = hits.length ? hits[hit % hits.length] : null;
  const revealed = useRef<string>();
  const location = useMemo(() => tab.line == null ? undefined
    : { id: tab.locationRequestId ?? tab.id, line: tab.line, column: tab.column }, [tab.id, tab.locationRequestId, tab.line, tab.column]);
  useEffect(() => {
    if (!goToLineOpen) return;
    goToLineInputRef.current?.focus({ preventScroll: true });
    goToLineInputRef.current?.select();
  }, [goToLineOpen]);
  useEffect(() => {
    if (!find) return;
    const input = findInput.current;
    if (!input) return;
    input.focus({ preventScroll: true });
    input.select();
  }, [find, findFocusNonce]);

  const visibleTargets = desktop() && !runtime()?.remoteHost ? (openTargets?.fileOpenTargets ?? []).filter(target => !target.hidden && target.id !== "minicode") : [];
  const preferred = preferences ? preferredFileTargetForWorkspace(preferences, tab.owner.executionCwd) : undefined;
  const primary = visibleTargets.find(target => target.id === preferred && target.kind !== "fileManager");
  const external = async (targetId: FileOpenTargetId) => {
    try { await desktop()!.openPreferredPath(absolutePath, undefined, { targetId, workspaceRoot: tab.owner.executionCwd,
      persistPreferredTargetPath: tab.owner.executionCwd }); }
    catch (reason) { pushToast(reason instanceof Error ? reason.message : String(reason), "error"); }
  };
  const save = async () => {
    try { await saveBlobFile(await readOriginal(), tab.title); }
    catch (reason) { pushToast(reason instanceof Error ? reason.message : String(reason), "error"); }
  };
  const copy = async () => {
    try { await copyText(await (await readOriginal()).text(), t("文件内容"), t("文件内容已复制。")); }
    catch (reason) { pushToast(reason instanceof Error ? reason.message : String(reason), "error"); }
  };
  const openItems: ContextMenuItem[] = [
    ...visibleTargets.filter(target => target.kind !== "fileManager").map(target => ({ label: target.label,
      icon: <FileOpenTargetIcon target={target} />, onClick: () => { void external(target.id); } })),
    ...visibleTargets.filter(target => target.kind === "fileManager").map(target => ({ label: t("打开所在文件夹"), icon: <FileOpenTargetIcon target={target} />, onClick: () => { void external(target.id); } })),
    { label: t("另存为…"), onClick: () => { void save(); } },
  ];
  const copyPath = (relative = false) => copyText(relative ? tab.path : absolutePath, t("文件路径"), t("文件路径已复制。"));
  const openOnGitHub = async (lineNumber?: number) => {
    try {
      let remoteUrl = "";
      let branch = branches?.current_branch || "";
      let repoRoot = comparisonRoot;
      const deliveryUrl = new URL("/api/workspace/git/delivery", apiBase());
      deliveryUrl.searchParams.set("workspace_root", comparisonRoot);
      const deliveryRes = await fetchWithTimeout(deliveryUrl, { headers: authHeaders() }).catch(() => null);
      if (deliveryRes && deliveryRes.ok) {
        const delivery = (await deliveryRes.json()) as GitDeliveryGitHubPayload;
        if (delivery.branch || delivery.github?.branch) {
          branch = delivery.branch || delivery.github?.branch || branch;
        }
        if (delivery.repo_root) repoRoot = delivery.repo_root;
        remoteUrl = resolveGitHubRemoteFromDelivery(delivery);
      }
      const relativeToRepo = workspacePathWithin(absolutePath, repoRoot)
        ? absolutePath.slice(repoRoot.replace(/[\\/]+$/, "").length).replace(/^[/\\]+/, "")
        : tab.path;
      const blobUrl = buildGitHubBlobUrl({
        remoteUrl,
        branch: branch || "main",
        relativePath: relativeToRepo,
        line: lineNumber ?? jumpLine ?? tab.line,
      });
      if (!blobUrl) {
        pushToast(isEn ? "No GitHub remote URL found for this repository." : "未检测到当前仓库的 GitHub 远程地址。", "error");
        return;
      }
      await openPreferredWebLink(blobUrl);
    } catch (reason) {
      pushToast(reason instanceof Error ? reason.message : String(reason), "error");
    }
  };
  const stepChangeHunk = (direction: 1 | -1) => {
    if (changeHunks.length === 0) return;
    setShowChanges(true);
    const nextIndex = (activeHunkIndex + direction + changeHunks.length) % changeHunks.length;
    setActiveHunkIndex(nextIndex);
    setJumpLine(changeHunks[nextIndex].startLine);
  };
  const submitGoToLine = () => {
    // Codex 49173 QdZY.M accepts signed whole lines and counts negatives from EOF.
    const input = goToLineInput.trim();
    const line = Number(input);
    if (!/^-?\d+$/.test(input) || !Number.isSafeInteger(line) || line === 0) {
      setGoToLineInvalid(true);
      return;
    }
    const requested = Math.max(1, Math.min(line < 0 ? rows.length + 1 + line : line, rows.length));
    if (canToggleHtml) setHtmlSourceFile(fileKey);
    if (delimitedType) setRenderCsvTable(false);
    setJumpLine(requested);
    closeGoToLine(true);
  };
  const lspProbeKey = `${comparisonRoot || tab.owner.executionCwd}\0${language}`;
  useEffect(() => {
    if (!active || !connected || !showSource || language === "plaintext") return;
    if (getLanguageServerMode(language) === "unsupported") return;
    const targetRoot = comparisonRoot || tab.owner.executionCwd;
    if (!targetRoot) return;
    const controller = new AbortController();
    void probeFileViewerLspStatus({
      workspaceRoot: targetRoot,
      language,
      signal: controller.signal,
    }).then((probe) => {
      if (controller.signal.aborted) return;
      if (probe.status !== null || probe.capabilities !== undefined) {
        setLspServerProbeState({ key: lspProbeKey, probe });
      }
    });
    return () => controller.abort();
  }, [active, connected, showSource, language, comparisonRoot, tab.owner.executionCwd, lspProbeKey, lspProbeNonce]);

  const runLspNavigation = async (
    method: LspNavMethod,
    lineNumber: number,
    character: number,
    symbolName: string,
  ) => {
    const content = preview?.content;
    if (!content) return;
    const targetRoot = comparisonRoot || tab.owner.executionCwd;
    const targetPath = absolutePath;
    const targetOwner = comparisonOwner;
    const targetLanguage = language;

    invalidateLspNavigation(false);
    const token = Symbol("file-viewer-lsp");
    const controller = new AbortController();
    lspRequestRef.current = { token, controller };
    const isActive = () => lspRequestRef.current?.token === token && !controller.signal.aborted;

    setLspPanel({ method, symbolName, loading: true, error: "", locations: [] });
    const outcome = await queryFileViewerLsp({
      workspaceRoot: targetRoot,
      filePath: targetPath,
      content,
      language: targetLanguage,
      method,
      line: lineNumber,
      character,
      symbolName,
      signal: controller.signal,
    });
    if (!isActive()) return;
    if (outcome.status === "cancelled") {
      if (lspRequestRef.current?.token === token) lspRequestRef.current = null;
      return;
    }

    if (outcome.capabilities || outcome.status === "paused" || outcome.status === "unavailable" || outcome.status === "unsupported") {
      setLspServerProbeState((prev) => ({
        key: lspProbeKey,
        probe: {
          status:
            outcome.status === "paused"
              ? "paused"
              : outcome.status === "unavailable"
                ? "unavailable"
                : outcome.status === "unsupported"
                  ? (prev?.key === lspProbeKey && prev.probe.status === "ready" ? "ready" : "unsupported")
                  : "ready",
          capabilities: outcome.capabilities ?? (prev?.key === lspProbeKey ? prev.probe.capabilities : null),
        },
      }));
    }

    if (!outcome.ok) {
      if (!isActive()) return;
      if (lspRequestRef.current?.token === token) lspRequestRef.current = null;
      setLspPanel({
        method,
        symbolName,
        loading: false,
        status: outcome.status,
        error: outcome.error || (isEn ? "Language server unavailable." : "语言服务器不可用。"),
        locations: [],
      });
      return;
    }
    if (method !== "references" && outcome.locations.length === 1) {
      if (!isActive()) return;
      if (lspRequestRef.current?.token === token) lspRequestRef.current = null;
      const target = outcome.locations[0];
      if (target.path.toLowerCase() === targetPath.toLowerCase()) {
        setJumpLine(target.line);
        setLspPanel(null);
      } else {
        openWorkspaceSourceFile(target.path, targetRoot, target.line);
        setLspPanel(null);
      }
      return;
    }
    setLspPanel({
      method,
      symbolName,
      loading: false,
      error: "",
      status: outcome.status,
      warning: outcome.warning,
      capabilities: outcome.capabilities,
      locations: outcome.locations,
    });

    if (outcome.locations.some((entry) => entry.previewStatus === "loading")) {
      await hydrateCrossFileLspPreviews({
        locations: outcome.locations,
        owner: targetOwner,
        symbolName,
        signal: controller.signal,
        onProgress: (updated) => {
          if (!isActive()) return;
          setLspPanel((prev) => (prev ? { ...prev, locations: updated } : null));
        },
      });
    }
    if (lspRequestRef.current?.token === token) {
      lspRequestRef.current = null;
    }
  };
  const fixLspInChat = () => {
    const prompt = isEn
      ? `Language server (${language}) navigation failed in \`${tab.path}\`: ${lspPanel?.error || "unavailable"}. Please inspect and fix the LSP setup for this workspace.`
      : `文件 \`${tab.path}\` 的 ${language} 语言服务器代码导航异常：${lspPanel?.error || "服务不可用"}。请帮我排查并修复当前工作区的 LSP 环境配置。`;
    useAppStore.getState().setDraft(prompt);
    pushToast(isEn ? "Diagnostic prompt added to chat composer." : "已将 LSP 修复提示词填入对话框。", "info", 2600);
  };
  const handleLineContextMenu = (event: ReactMouseEvent<HTMLDivElement>, lineNumber: number, lineText: string) => {
    event.preventDefault();
    const identified = resolveIdentifierFromMouseEvent(event, lineText);
    setLineContextMenu({
      x: event.clientX,
      y: event.clientY,
      lineNumber,
      character: identified?.character ?? 0,
      symbolName: identified?.name ?? "",
    });
  };
  const lspMode = getLanguageServerMode(language);
  const activeServerProbe = lspServerProbeState?.key === lspProbeKey ? lspServerProbeState.probe : null;
  const activeServerCapabilities = activeServerProbe?.capabilities ?? null;
  const lspStatus: FileViewerLspStatus = lspPanel?.loading
    ? "indexing"
    : lspPanel?.status === "paused"
      ? "paused"
      : lspPanel?.status === "unsupported"
        ? "unsupported"
        : lspPanel?.error
          ? "unavailable"
          : lspMode === "unsupported"
            ? "unsupported"
            : activeServerProbe?.status ?? "ready";
  const lspStatusLabel =
    lspStatus === "indexing"
      ? (isEn ? "Indexing…" : "索引中…")
      : lspStatus === "ready"
        ? (isEn ? "LSP Ready" : "LSP 就绪")
        : lspStatus === "paused"
          ? (isEn ? "LSP Paused" : "LSP 已暂停")
          : lspStatus === "unsupported"
            ? (isEn ? "LSP Unsupported" : "LSP 不支持")
            : (isEn ? "LSP Unavailable" : "LSP 不可用");
  const isNavActionExplicitlyUnsupported = (capKey: string) =>
    lspMode === "unsupported"
    || (activeServerCapabilities !== null && Object.prototype.hasOwnProperty.call(activeServerCapabilities, capKey) && !activeServerCapabilities[capKey]);
  const showHtmlMode = canToggleHtml && !findActive && !error;
  const viewerItems: ContextMenuItem[] = [
    { label: t("复制路径"), icon: <ClipboardCopy size={16} />, onClick: () => { void copyPath(); } },
    { label: t("复制相对路径"), icon: <ClipboardCopy size={16} />, onClick: () => { void copyPath(true); } },
    ...(isGitRepo ? [{ label: isEn ? "Open on GitHub" : "在 GitHub 上打开", icon: <Github size={16} />, onClick: () => { void openOnGitHub(); } }] : []),
    ...(!nativeMedia && preview?.kind !== "binary" ? [{ label: t("复制文件内容"), icon: <ClipboardCopy size={16} />, onClick: () => { void copy(); } }] : []),
    ...(delimitedType ? [{ label: renderCsvTable ? (isEn ? "View raw text" : "查看源码原文") : (isEn ? "View structured table" : "启用表格预览"), icon: <Table2 size={16} />, onClick: () => setRenderCsvTable(value => !value) }] : []),
  ];
  // 417083.ty renders persistent checkbox labels. The rendered document
  // has no source lines to wrap, so its wrap control returns in source mode.
  if (media === "text/markdown" && !isHtmlFile) viewerItems.push({
    label: t("渲染预览"), icon: <RichPreview aria-hidden="true" />,
    checkType: "checkbox", checked: renderRich, onClick: () => setRenderRich(!renderRich),
  });
  if (showSource) viewerItems.push({
    label: t("自动换行"), icon: <WordWrap aria-hidden="true" />,
    checkType: "checkbox", checked: wordWrap, onClick: () => setWordWrap(!wordWrap),
  });
  if (showSource && isGitRepo) viewerItems.push({
    label: formatMessage({ id: "review.fileSource.gitBlame.label" }), icon: <GitBlameIcon aria-hidden="true" />,
    checkType: "checkbox", checked: showGitBlame, onClick: () => setShowGitBlame(!showGitBlame),
  });
  const toggleMenu = (kind: "viewer" | "open", button: HTMLButtonElement, focusFirst = false) => {
    setMenu(value => (value?.kind === kind ? null : { kind, anchor: button, focusFirst }));
  };
  const viewerOptions = <button type="button" data-viewer-action-menu-trigger="true"
    className={showHtmlMode ? undefined : "mc-file-view-mode"}
    aria-label={t("文件查看选项")} aria-haspopup="menu" aria-expanded={menu?.kind === "viewer"}
    // Native Enter/Space button activation emits detail 0; pointer clicks do not.
    onClick={event => toggleMenu("viewer", event.currentTarget, event.detail === 0)}>
    <Sliders aria-hidden="true" focusable="false" />
  </button>;
  const action = (label: string, icon: ReactNode, onClick: () => void, pressed?: boolean) => <Tip content={label}><button type="button" aria-label={label} aria-pressed={pressed} onClick={onClick}>{icon}</button></Tip>;
  const artifactKind = detectArtifactTypeForPath(tab.path);
  // Only a current local workspace preview can write back to absolutePath.
  const canEditOriginal = previewCurrent && !selectedVersion && !(showChanges && tab.isDeleted)
    && !runtime()?.remoteHost && (!tab.owner.environmentId || tab.owner.environmentId === "local");
  const editorRead = useRef<AbortController | null>(null);
  useEffect(() => {
    setOpeningRichEditor(false);
    return () => {
      editorRead.current?.abort();
      editorRead.current = null;
    };
  }, [refreshKey, active, canEditOriginal]);
  const openFromOriginal = async (format: "xlsx" | "pptx" | "csv" | "tsv") => {
    if (!active || !canEditOriginal || editorRead.current) return;
    const operation = new AbortController();
    editorRead.current = operation;
    setOpeningRichEditor(true);
    try {
      const workspaceOwner = (format === "csv" || format === "tsv")
        && (tab.owner.conversationId || workspaceRootsEqual(tab.owner.browserRoot, tab.owner.executionCwd))
        ? fileWorkspaceRequestOwner(tab.owner) : undefined;
      const blob = await readOriginal(operation.signal);
      // Import and conflict detection must use the same bytes, even for a complete text preview.
      const sourceBytesBase64 = bytesToBase64(new Uint8Array(await blob.arrayBuffer()));
      if (operation.signal.aborted) return;
      openArtifactEditor({
        artifactType: format === "pptx" ? "presentation" : "spreadsheet",
        filePath: absolutePath,
        workspaceRoot: tab.owner.executionCwd,
        workspaceOwner,
        title: tab.title,
        sourceFormat: format,
        sourceBytesBase64,
        delimiter: delimitedType || undefined,
      });
    } catch (reason) {
      if (!operation.signal.aborted) pushToast(reason instanceof Error ? reason.message : String(reason), "error");
    } finally {
      if (editorRead.current === operation) {
        editorRead.current = null;
        setOpeningRichEditor(false);
      }
    }
  };
  const richEditorButton = canEditOriginal && artifactKind && (
    <button
      type="button"
      data-testid="file-viewer-open-rich-editor"
      disabled={openingRichEditor}
      onClick={() => void openFromOriginal(artifactKind === "presentation" ? "pptx" : "xlsx")}
      style={{
        height: 30,
        padding: "0 12px",
        borderRadius: 8,
        border: "1px solid var(--border-subtle)",
        background: "var(--surface-base)",
        color: "var(--text-primary)",
        fontSize: 12,
        cursor: openingRichEditor ? "wait" : "pointer",
      }}
    >
      {artifactKind === "spreadsheet"
        ? (isEn ? "Open in Workbook Editor" : "在电子表格编辑器中打开")
        : (isEn ? "Open in Presentation Editor" : "在演示文稿编辑器中打开")}
    </button>

  );
  const compactMarkdown = Boolean(tab.isPreview) && media === "text/markdown" && !treeVisible;

  return <section ref={panelRootRef} className="mc-file-viewer" tabIndex={-1} data-compact-markdown={compactMarkdown || undefined} data-word-wrap={wordWrap || undefined} aria-label={t("文件查看器：{v0}", { v0: tab.title })} onKeyDown={event => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "f") { event.preventDefault(); event.stopPropagation(); openOrFocusFind(); }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "g" && !nativeMedia && preview?.kind !== "binary") {
      event.preventDefault();
      event.stopPropagation();
      openGoToLine();
    }
  }}>
    <ConversationFilesTree key={`${treeOwner.executionCwd}:${treeRoot}`} owner={treeOwner} browserRoot={treeRoot} rootSelected={treeRootSelected} activeFilePath={absolutePath} connected={active && connected && treeVisible} version={treeVersion} onRootChange={changeTreeRoot}
      comparison={workspaceRootsEqual(treeRoot, comparisonRoot) ? branches ?? null : undefined}
      comparisonBase={workspaceRootsEqual(treeRoot, comparisonRoot) ? base : undefined}
      comparisonTarget={workspaceRootsEqual(treeRoot, comparisonRoot) ? tab.comparisonTarget : undefined}
      renderFrame={tree => <FileBrowserFrame density="compact" tree={tree}
        navigation={<FileViewerBreadcrumbs owner={tab.owner} path={tab.path} connected={active && connected} version={treeVersion} />}
        actions={<div className="mc-file-viewer-toolbar">
      {showSource && language !== "plaintext" && (
        <span
          className="mc-file-viewer-lsp-status"
          data-lsp-status={lspStatus}
          data-testid="file-viewer-lsp-status"
          title={`${language} · ${lspStatusLabel}`}
        >
          <span className="mc-file-viewer-lsp-dot" aria-hidden="true" />
          <span>{`${language} · ${lspStatusLabel}`}</span>
        </span>
      )}
      {(changeHunks.length > 0 || tab.comparisonTarget) && (
        <div className="mc-file-viewer-change-nav" data-testid="file-viewer-change-stepper">
          <Tip content={showChanges ? (isEn ? "Hide changes" : "隐藏变更") : (isEn ? "Show changes" : "显示变更")}>
            <button
              type="button"
              aria-label={showChanges ? (isEn ? "Hide changes" : "隐藏变更") : (isEn ? "Show changes" : "显示变更")}
              aria-pressed={showChanges}
              onClick={() => setShowChanges(!showChanges)}
            >
              <FileDiff size={15} aria-hidden="true" />
            </button>
          </Tip>
          {changeHunks.length > 0 && <>
            <span className="mc-file-viewer-change-count">{`${Math.min(activeHunkIndex + 1, changeHunks.length)}/${changeHunks.length}`}</span>
            <Tip content={isEn ? "Previous change" : "上一处变更"}>
              <button type="button" aria-label={isEn ? "Previous change" : "上一处变更"} onClick={() => stepChangeHunk(-1)}>
                <ChevronUp size={14} aria-hidden="true" />
              </button>
            </Tip>
            <Tip content={isEn ? "Next change" : "下一处变更"}>
              <button type="button" aria-label={isEn ? "Next change" : "下一处变更"} onClick={() => stepChangeHunk(1)}>
                <ChevronDown size={14} aria-hidden="true" />
              </button>
            </Tip>
          </>}
        </div>
      )}
      {!nativeMedia && preview?.kind !== "binary" && action(isEn ? "Go to line (Ctrl+G)" : "转到行 (Ctrl+G)", <Code2 size={15} />, () => { if (goToLineOpen) closeGoToLine(true); else openGoToLine(); }, goToLineOpen)}
      {action(t("复制路径"), <ClipboardCopy size={16} />, () => { void copyPath(); })}
      {showHtmlMode ? <div className="mc-file-view-mode-group" role="group" aria-label={isEn ? "Preview controls" : "预览控件"}>
        <FileViewModeButton mode={renderHtml ? "preview" : "source"}
          onModeChange={mode => setHtmlSourceFile(mode === "source" ? fileKey : null)} />
        {viewerOptions}
      </div> : viewerOptions}
      <div className="mc-file-viewer-open">
        {primary && <Tip content={t("在 {v0} 中打开", { v0: primary.label })}><button type="button" aria-label={t("在 {v0} 中打开", { v0: primary.label })} onClick={() => { void external(primary.id); }}><FileOpenTargetIcon target={primary} />{t("打开")}</button></Tip>}
        <Tip content={t("打开选项菜单")}><button type="button" aria-label={t("打开选项菜单")} aria-haspopup="menu" aria-expanded={menu?.kind === "open"} onClick={event => toggleMenu("open", event.currentTarget)}>{!primary && t("打开")}<ChevronDown size={14} /></button></Tip>
      </div>
    </div>}
    beforeContent={<>
      {find && <div className="mc-file-viewer-find" onKeyDown={event => {
        if (isImeComposingEvent(event)) {
          if (event.key === "Escape") event.stopPropagation();
          return;
        }
        if (event.key === "Escape" && !event.defaultPrevented) {
          event.preventDefault();
          event.stopPropagation();
          closeFind(true);
        }
      }}><Search size={14} /><input ref={findInput} aria-label={t("在文件中搜索")} value={query} onChange={event => {
        const nextQuery = event.target.value;
        setQuery(nextQuery);
        if (isPdfFile) dispatchPdfFindCommand("search", nextQuery);
      }} onKeyDown={event => {
      if (isImeComposingEvent(event)) {
        if (event.key === "Escape" || event.key === "Enter") event.stopPropagation();
        return;
      }
      if (event.defaultPrevented) return;
      if (event.key === "Enter" && effectiveFindTotal) {
        event.preventDefault();
        if (isPdfFile) {
          dispatchPdfFindCommand(event.shiftKey ? "prev" : "next", query);
        } else {
          setHit(value => (value + (event.shiftKey ? -1 : 1) + hits.length) % hits.length);
        }
      }
    }} /><span>{isPdfFile && pdfFindState.pending ? "…" : effectiveFindTotal ? `${effectiveFindCurrent}/${effectiveFindTotal}` : "0/0"}</span><button type="button" aria-label={t("上一个匹配项")} disabled={!effectiveFindTotal} onClick={() => {
      if (isPdfFile) dispatchPdfFindCommand("prev", query);
      else setHit(value => (value - 1 + hits.length) % hits.length);
    }}><ChevronUp size={14} /></button><button type="button" aria-label={t("下一个匹配项")} disabled={!effectiveFindTotal} onClick={() => {
      if (isPdfFile) dispatchPdfFindCommand("next", query);
      else setHit(value => (value + 1) % hits.length);
    }}><ChevronDown size={14} /></button><button type="button" aria-label={t("关闭搜索")} onClick={() => closeFind(true)}><X size={14} /></button></div>}
      {goToLineOpen && (
        <form
          className="mc-file-viewer-goto"
          role="dialog"
          aria-label={isEn ? "Go to line" : "转到行"}
          onKeyDown={(event) => {
            if (isImeComposingEvent(event)) {
              if (event.key === "Escape") event.stopPropagation();
              return;
            }
            if (event.key === "Escape" && !event.defaultPrevented) {
              event.preventDefault();
              event.stopPropagation();
              closeGoToLine(true);
            }
          }}
          onSubmit={(event) => {
            event.preventDefault();
            submitGoToLine();
          }}
        >
          <span id={goToLineRangeId}>{isEn ? `Go to line (1–${rows.length})` : `转到行号 (1–${rows.length})`}</span>
          {goToLineInvalid && <span id={goToLineErrorId} className="sr-only">{isEn ? "Enter a valid whole line number" : "请输入有效的整数行号"}</span>}
          <input
            ref={goToLineInputRef}
            type="text"
            inputMode="numeric"
            autoComplete="off"
            aria-describedby={goToLineRangeId}
            aria-invalid={goToLineInvalid || undefined}
            aria-errormessage={goToLineInvalid ? goToLineErrorId : undefined}
            aria-label={isEn ? "Line number" : "行号"}
            placeholder={`1–${rows.length}`}
            value={goToLineInput}
            onChange={(event) => {
              setGoToLineInvalid(false);
              setGoToLineInput(event.target.value);
            }}
          />
          <button type="submit">{isEn ? "Go" : "跳转"}</button>
          <button type="button" aria-label={isEn ? "Close go to line" : "关闭跳转行"} onClick={() => closeGoToLine(true)}>
            <X size={14} aria-hidden="true" />
          </button>
        </form>
      )}
    </>}
    ><div ref={viewerContentRef} className="mc-file-viewer-content" aria-busy={comparisonLoading || loading} onMouseDownCapture={event => {
      if (event.button === 0) event.currentTarget.closest<HTMLElement>(".mc-file-viewer")!.focus({ preventScroll: true });
    }}>
      {loading && !preview || mediaLoading || nativeMedia && !previewCurrent && !error ? <div className="mc-file-viewer-message" role="status"><LoaderCircle size={18} className="animate-spin" aria-label={t("正在加载文件…")} /></div> : error ? <div className="mc-file-viewer-message" role="alert">{error}</div> : <>
        {comparisonError && <div className="mc-file-viewer-message" role="status">{comparisonError}</div>}
        {preview?.parse_warning && <div className="mc-file-viewer-message">{preview.parse_warning}</div>}
        {preview?.parse_error && <div className="mc-file-viewer-message" role="status">{preview.parse_error}</div>}
        {preview?.truncated && <div className="mc-file-viewer-message">{t("文件较大，仅显示可预览的内容。")}</div>}
        {richEditorButton && showSource && /\.(xlsx|pptx)$/i.test(tab.path) && (
          <div style={{ display: "flex", justifyContent: "flex-end", padding: "6px 12px", borderBottom: "1px solid var(--border-subtle)" }}>
            {richEditorButton}
          </div>
        )}
        {mediaUrl && media.startsWith("image/") ? (
          <div className="mc-file-viewer-media" style={{ display: "flex", flexDirection: "column" }}>
            <ImagePreviewWorkspace
              presentation="panel"
              hideHostOpenActions
              item={{
                id: tab.id,
                src: mediaUrl,
                alt: tab.title,
                title: tab.title,
                mediaType: media,
                filePath: absolutePath,
                workspaceRoot: tab.owner.executionCwd,
                conversationId: tab.owner.conversationId ?? undefined,
                source: "workspace",
              }}
              onOpenOverlay={() =>
                openImagePreviewOverlay({
                  ownerId: `file-viewer:${tab.id}`,
                  conversationId: tab.owner.conversationId ?? undefined,
                  initialIndex: 0,
                  items: [
                    {
                      id: tab.id,
                      src: mediaUrl,
                      alt: tab.title,
                      title: tab.title,
                      mediaType: media,
                      filePath: absolutePath,
                      workspaceRoot: tab.owner.executionCwd,
                      conversationId: tab.owner.conversationId ?? undefined,
                      source: "workspace",
                    },
                  ],
                })
              }
            />
          </div>
        )
          : mediaUrl && media === "application/pdf" ? (
            <Suspense fallback={<div className="mc-file-viewer-message" role="status"><LoaderCircle size={18} className="animate-spin" aria-label={t("正在加载文件…")} /></div>}>
              <LazyPdfAttachmentPreview
                url={mediaUrl}
                name={tab.title}
                filePath={absolutePath}
                conversationId={tab.owner.conversationId ?? undefined}
                externalFindControlled
                findCommand={pdfFindCommand}
                onFindStateChange={setPdfFindState}
              />
            </Suspense>
          )
          : mediaUrl && media.startsWith("audio/") ? <audio className="mc-file-viewer-media" controls src={mediaUrl} />
          : mediaUrl && media.startsWith("video/") ? <video className="mc-file-viewer-media" controls src={mediaUrl} />
          : preview?.kind === "binary" ? (() => {
            const sessionId = getWebSocket()?.sessionId?.trim() || "";
            const ownerConversationId = tab.owner.conversationId?.trim() || "";
            const needsBrowserRead = !workspacePathWithin(absolutePath, tab.owner.executionCwd)
              || Boolean(tab.owner.environmentId && tab.owner.environmentId !== "local")
              || Boolean(ownerConversationId && !sessionId);
            const binaryOwner = sessionId && ownerConversationId
              ? {
                  session_id: sessionId,
                  conversation_id: ownerConversationId,
                  ...(tab.owner.environmentId ? { environment_id: tab.owner.environmentId } : {}),
                }
              : undefined;
            const showHex = !artifactKind || showHexBinary;
            return showHex ? (
              <div style={{ display: "flex", flexDirection: "column", height: "100%", minHeight: 0 }}>
                {artifactKind && (
                  <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, padding: "6px 12px", borderBottom: "1px solid var(--border-subtle)" }}>
                    <button
                      type="button"
                      className="btn-ghost"
                      onClick={() => setShowHexBinary(false)}
                    >
                      {t("返回文件摘要")}
                    </button>
                  </div>
                )}
                <Suspense fallback={<div className="mc-file-viewer-message" role="status"><LoaderCircle size={18} className="animate-spin" aria-label={t("正在加载文件…")} /></div>}>
                  <LazyHexBinaryViewer key={refreshKey} path={absolutePath} workingDirectory={tab.owner.executionCwd}
                    owner={binaryOwner} readSnapshot={selectedVersion ? readOriginal : needsBrowserRead ? readBinarySnapshot : undefined} />
                </Suspense>
              </div>
            ) : (
              <div className="mc-file-viewer-message" style={{ flexDirection: "column", gap: 10 }}>
                <div>{describeUnsupportedBinaryFile(tab.path, media, isEn)}</div>
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap", justifyContent: "center" }}>
                  {richEditorButton}
                  <button
                    type="button"
                    className="btn-ghost"
                    onClick={() => setShowHexBinary(true)}
                  >
                    {t("以十六进制查看")}
                  </button>
                </div>
              </div>
            );
          })()
          : previewingCsv && delimitedType ? (
            <div style={{ display: "flex", flexDirection: "column", height: "100%" }}>
              {canEditOriginal && <div style={{ display: "flex", justifyContent: "flex-end", padding: "6px 12px", borderBottom: "1px solid var(--border-subtle)" }}>
                <button
                  type="button"
                  data-testid="file-viewer-open-rich-editor"
                  disabled={openingRichEditor}
                  onClick={() => void openFromOriginal(delimitedType === "	" ? "tsv" : "csv")}
                  style={{
                    height: 26,
                    padding: "0 10px",
                    borderRadius: 6,
                    border: "1px solid var(--border-subtle)",
                    background: "var(--surface-base)",
                    color: "var(--text-primary)",
                    fontSize: 12,
                    cursor: openingRichEditor ? "wait" : "pointer",
                  }}
                >
                  {isEn ? "Edit in Workbook Editor" : "在电子表格编辑器中编辑"}
                </button>
              </div>}
              <FileViewerCsvPreview content={preview?.content ?? ""} delimiter={delimitedType} onShowRaw={() => setRenderCsvTable(false)} />
            </div>
          )
          : previewingHtml ? (
            <iframe
              className="mc-file-viewer-html-preview"
              data-testid="file-viewer-html-preview"
              title={t("HTML 预览")}
              sandbox=""
              srcDoc={preview?.content ?? ""}
              style={{ width: "100%", height: "100%", minHeight: 320, border: 0, background: "#ffffff" }}
            />
          )
          : previewingMarkdown ? <div className="md-prose mc-file-viewer-markdown"><MarkdownRenderer content={preview?.content ?? ""} workspaceRoot={tab.owner.browserRoot} documentDirectory={absolutePath.replace(/[\\/][^\\/]*$/, "")} conversationId={tab.owner.conversationId ?? undefined} fileOwner={tab.owner} /></div>
          : <FileViewerRenderScope wordWrap={wordWrap} monacoTokens={sourceMonacoTokens}><FileViewerCode rows={rows} syntax={sourceSyntax} query={query}
            active={active} activeHit={activeHit} location={active && previewCurrent ? location : undefined} revealed={revealed}
            changes={visibleChanges} blameByLine={visibleBlame} activeJumpLine={jumpLine} onLineContextMenu={handleLineContextMenu} /></FileViewerRenderScope>}
      </>}
      {!loading && !error && !mediaUrl && preview?.kind !== "binary" && (
        <SelectedTextOverlay
          containerRef={viewerContentRef}
          mode="file"
          conversationId={tab.owner.conversationId ?? undefined}
          disabled={!active}
          resolveAnchor={(range) => {
            const startEl = range.startContainer instanceof Element ? range.startContainer : range.startContainer.parentElement;
            const endEl = range.endContainer instanceof Element ? range.endContainer : range.endContainer.parentElement;
            const startLine = Number(startEl?.closest<HTMLElement>("[data-line-number]")?.dataset.lineNumber) || undefined;
            const endLine = Number(endEl?.closest<HTMLElement>("[data-line-number]")?.dataset.lineNumber) || startLine;
            const lineSuffix = startLine ? `:L${startLine}${endLine && endLine !== startLine ? `-L${endLine}` : ""}` : "";
            return {
              sourceLabel: `${tab.path}${lineSuffix}`,
              filePath: tab.path,
              startLine,
              endLine,
              editable: !tab.isDeleted,
            };
          }}
        />
      )}
    </div></FileBrowserFrame>} />
    {lspPanel && (
      <FileViewerLspReferences
        {...lspPanel}
        language={language}
        onSelectLocation={(entry) => {
          if (entry.path.toLowerCase() === absolutePath.toLowerCase()) {
            setJumpLine(entry.line);
          } else {
            openWorkspaceSourceFile(entry.path, comparisonRoot || tab.owner.executionCwd, entry.line);
          }
        }}
        onFixInChat={fixLspInChat}
        onClose={() => invalidateLspNavigation(true)}
      />
    )}
    {lineContextMenu && (
      <ContextMenu
        position={{ x: lineContextMenu.x, y: lineContextMenu.y }}
        onClose={() => setLineContextMenu(null)}
        ariaLabel={isEn ? "Code navigation actions" : "代码导航菜单"}
        items={[
          {
            label: isEn ? "Go to Definition" : "转到定义",
            icon: <Code2 size={15} />,
            disabled: isNavActionExplicitlyUnsupported("definitionProvider"),
            onClick: () => { void runLspNavigation("definition", lineContextMenu.lineNumber, lineContextMenu.character, lineContextMenu.symbolName); },
          },
          {
            label: isEn ? "Go to Type Definition" : "转到类型定义",
            icon: <Code2 size={15} />,
            disabled: isNavActionExplicitlyUnsupported("typeDefinitionProvider"),
            onClick: () => { void runLspNavigation("typeDefinition", lineContextMenu.lineNumber, lineContextMenu.character, lineContextMenu.symbolName); },
          },
          {
            label: isEn ? "Go to Implementation" : "转到实现",
            icon: <Code2 size={15} />,
            disabled: isNavActionExplicitlyUnsupported("implementationProvider"),
            onClick: () => { void runLspNavigation("implementation", lineContextMenu.lineNumber, lineContextMenu.character, lineContextMenu.symbolName); },
          },
          {
            label: isEn ? "Find References" : "查找所有引用",
            icon: <Search size={15} />,
            disabled: isNavActionExplicitlyUnsupported("referencesProvider"),
            onClick: () => { void runLspNavigation("references", lineContextMenu.lineNumber, lineContextMenu.character, lineContextMenu.symbolName); },
          },
          { label: "", separator: true },
          {
            label: t("复制相对路径"),
            icon: <ClipboardCopy size={15} />,
            onClick: () => { void copyPath(true); },
          },
          ...(isGitRepo ? [{
            label: isEn ? "Open line on GitHub" : "在 GitHub 上打开此行",
            icon: <ExternalLink size={15} />,
            onClick: () => { void openOnGitHub(lineContextMenu.lineNumber); },
          }] : []),
        ]}
      />
    )}
    {menu && (
      <ContextMenu
        key={menu.kind}
        position={{ x: 0, y: 0 }}
        anchor={menu.anchor}
        returnFocusTo={menu.anchor}
        side="bottom"
        align="end"
        focusFirst={menu.kind === "viewer" && menu.focusFirst}
        style={menu.kind === "viewer" ? viewerMenuStyle : undefined}
        onClose={() => setMenu(null)}
        ariaLabel={t(menu.kind === "open" ? "打开选项菜单" : "文件查看选项")}
        items={menu.kind === "open" ? openItems : viewerItems}
      />
    )}
  </section>;
}
