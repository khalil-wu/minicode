import { useI18n } from "../i18n";
import { captureWorkspaceGitRefreshOwner, isWorkspaceGitRefreshCurrent } from "../lib/refresh-workspace-git-snapshot";
import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useState, useCallback, useRef } from "react";
import {
  Bug,
  ChevronRight,
  Crosshair,
  FilePlus2,
  Files,
  FlaskConical,
  FoldVertical,
  FolderOpen,
  FolderPlus,
  GitBranch,
  ListFilter,
  MoreHorizontal,
  RefreshCw,
  Search,
  Settings,
  Trash2,
  X,
} from "../lib/icons";
import "./FileTree.css";
import {
  listWorkspaceTree,
  writeWorkspaceFile,
  createWorkspaceDirectory,
  deleteWorkspacePath,
  searchWorkspaceFiles,
  fetchWorkspaceGitStatus,
  type WorkspaceGitStatusResponse,
  type WorkspaceTreeNode,
} from "../protocol/workspace";
import { SymbolKindIcon } from "../panels/EditorBreadcrumbs";
import { useAppStore } from "../stores";
import { useWorkbenchStatusStore } from "./workbench-status-store";
import { apiBase, authHeaders, fetchWithTimeout } from "../protocol/api";
import { appendWorkspaceOwner, workspaceHasConversation, workspaceRequestOwner, workspaceRequestPath } from "../protocol/workspace-owner";
import { formatBytes } from "../lib/format-bytes";
import { hasActiveFocusTrap, isImeComposingEvent } from "../hooks/useFocusTrap";
import { formatShortcutForDisplay } from "../lib/keyboard-shortcuts";
import { capabilityFeatureEnabled } from "../protocol/capabilities";
import { WorkspaceSearchPanel } from "../panels/WorkspaceSearchPanel";
import type { FileTreeRevealRequest } from "../stores/types";
import { desktop, isDesktop, fsListTree, fsSearchFiles, trustWorkspace } from "../desktop/runtime";
import { openWorkspaceFolder } from "../workspace/open-workspace-folder";
import { requestCloseEditorTab } from "../lib/editor-tab-close";
import { ContextMenu, type ContextMenuItem } from "../components/ContextMenu";
import {
  type GitStatus,
  type ContextMenuState,
  GIT_STATUS_PRIORITY,
  fileTreeRootStyle,
  fileTreeListStyle,
  toolbarMenuWrapStyle,
  fileTreeEmptyStyle,
  openWorkspaceButtonStyle,
  refreshBtn,
} from "./file-tree-types";
import {
  isMissingWorkspaceError,
  isHiddenSearchResult,
  visibleChildren,
  filteredChildren,
  collectVisibleTreeOrder,
  dedupePathsForBatchDelete,
  findTreeNode,
  nestSiblingFiles,
  readExpandedPaths,
  writeExpandedPaths,
  sortNodes,
  nodesFromEntries,
  entriesToTree,
  replaceNodeChildren,
  workspaceLabel,
  joinWorkspacePath,
  isPathInsideTreeRoot,
  isSameTreePath,
  normalizeDesktopExpandedPaths,
  normalizeChangePath,
  parentTreePath,
  buildRenamedTreePath,
  type InlineCreateKind,
  validateInlineTreeCreate,
  resolveInlineCreateTargetPath,
  countVisibleNodes,
  shouldOpenCreatedFileInEditor,
  iconColor,
  fileIcon,
} from "./file-tree-helpers";
import { TreeNode } from "./FileTreeNode";
import { FileContextMenu } from "./FileTreeContextMenu";
import {
  clearActiveTreeDrag,
  clearFileTreeClipboard,
  markDeletedPathsInEditor,
  moveWorkspaceTreePath,
  readTreeDragPayload,
  resolveDropOrPasteTarget,
  useFileTreeClipboard,
} from "./file-tree-clipboard";
import { WorkspaceContextMenu } from "../workspace/WorkspaceContextMenu";
import { pushToast } from "../overlays/ToastContainer";
import { SearchResultRow } from "./FileTreeSearchResult";
import {
  normalizeWorkspaceRoot,
  workspaceFilePathComparisonKey,
  workspaceRootsEqual,
} from "../lib/workspace-path";
import { useCodeSidebarStore, setCodeSidebarView } from "./code-sidebar-store";
import { CodeActivityBar } from "./CodeActivityBar";
import { PanelSkeleton } from "./PanelSkeleton";
import { isUntrustedWorkspaceError, WorkspaceTrustCard } from "./WorkspaceTrustCard";
import * as workspaceProblemsModule from "../panels/workspace-problems";

type DiagnosticCountEntry = { errors: number; warnings: number };
const EMPTY_DIAGNOSTIC_MAP: ReadonlyMap<string, DiagnosticCountEntry> = new Map();
const useOptionalWorkspaceDiagnosticCounts: (workspaceRoot: string) => ReadonlyMap<string, DiagnosticCountEntry> = (
  (workspaceProblemsModule as unknown as {
    useWorkspaceDiagnosticCounts?: (workspaceRoot: string) => ReadonlyMap<string, DiagnosticCountEntry>;
  }).useWorkspaceDiagnosticCounts
  ?? (() => EMPTY_DIAGNOSTIC_MAP)
);

const LazyGitPanel = lazy(() =>
  import("../panels/GitPanel").then((module) => ({ default: module.GitPanel })),
);
const LazyDapDebugPanel = lazy(() =>
  import("../panels/DapDebugPanel").then((module) => ({ default: module.DapDebugPanel })),
);
const LazyTestExplorerPanel = lazy(() =>
  import("../overlays/TestExplorerModal").then((module) => ({ default: module.TestExplorerPanel })),
);

const CODE_EXPLORER_WIDTH_KEY = "minicode.code.explorerWidth";
const CODE_EXPLORER_WIDTH_DEFAULT = 264;
const CODE_EXPLORER_WIDTH_MIN = 214;
const CODE_EXPLORER_WIDTH_MAX = 480;

function clampExplorerWidth(width: number): number {
  if (!Number.isFinite(width)) return CODE_EXPLORER_WIDTH_DEFAULT;
  return Math.max(CODE_EXPLORER_WIDTH_MIN, Math.min(CODE_EXPLORER_WIDTH_MAX, Math.round(width)));
}

function readExplorerWidth(): number {
  try {
    if (typeof localStorage === "undefined") return CODE_EXPLORER_WIDTH_DEFAULT;
    const raw = localStorage.getItem(CODE_EXPLORER_WIDTH_KEY);
    if (!raw) return CODE_EXPLORER_WIDTH_DEFAULT;
    return clampExplorerWidth(Number(raw));
  } catch {
    return CODE_EXPLORER_WIDTH_DEFAULT;
  }
}

function writeExplorerWidth(width: number): void {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(CODE_EXPLORER_WIDTH_KEY, String(clampExplorerWidth(width)));
    }
  } catch {
    // Ignore storage quota errors.
  }
}

function readTreeBoolPreference(key: string): boolean {
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem(key) === "true";
  } catch {
    return false;
  }
}

function writeTreeBoolPreference(key: string, value: boolean): void {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(key, String(value));
    }
  } catch {
    // Ignore storage quota errors.
  }
}

export const FileTree = ({ onNavigate }: { onNavigate?: () => void }) => {
  const { t: tr, locale } = useI18n();
  const appMode = useAppStore((s) => s.appMode);
  const codeSidebarView = useCodeSidebarStore((s) => s.activeView);
  const globalSearchEnabled = useAppStore(s => capabilityFeatureEnabled(s.runtimeCapabilities, "global_search", true));
  const workspaceSearchBindings = useAppStore(s => s.shortcutBindings.workspaceSearch);
  const workspaceSearchShortcut = formatShortcutForDisplay(workspaceSearchBindings.filter(Boolean));
  const workspaceSearchOpen = useAppStore((state) => state.workspaceSearchOpen);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [resizingExplorer, setResizingExplorer] = useState(false);
  const [tree, setTree] = useState<WorkspaceTreeNode | null>(null);
  const treeRef = useRef<WorkspaceTreeNode | null>(null);
  treeRef.current = tree;
  const [isListScrolling, setIsListScrolling] = useState(false);
  const scrollFadeTimerRef = useRef<number | null>(null);
  const scrollPersistTimerRef = useRef<number | null>(null);
  const scrollPersistValueRef = useRef(0);
  const scrollPersistKeyRef = useRef("");

  const [loading, setLoading] = useState(false);
  const [slowLoading, setSlowLoading] = useState(false);
  const [loadingPaths, setLoadingPaths] = useState<Set<string>>(new Set());
  const [error, setError] = useState("");
  const [query, setQuery] = useState("");
  const [findOpen, setFindOpen] = useState(false);
  const [rootSectionExpanded, setRootSectionExpanded] = useState(true);
  const findInputRef = useRef<HTMLInputElement | null>(null);
  const [searchResults, setSearchResults] = useState<{ path: string; name: string; score?: number; kind?: "file" | "folder" }[]>([]);
  const [searchLoading, setSearchLoading] = useState(false);
  const [searchError, setSearchError] = useState("");
  const [searchVersion, setSearchVersion] = useState(0);
  const [contextMenu, setContextMenu] = useState<(ContextMenuState & { workspaceRoot: string }) | null>(null);
  const [workspaceMenu, setWorkspaceMenu] = useState<{ x: number; y: number; path: string } | null>(null);
  const [toolbarMenuOpen, setToolbarMenuOpen] = useState(false);
  const toolbarTriggerRef = useRef<HTMLButtonElement | null>(null);
  const density = "compact" as const;
  const workingDirectory = useAppStore((s) => s.workingDirectory);
  const isConnected = useAppStore((s) => s.isConnected);
  const rawDiagnosticCounts = useOptionalWorkspaceDiagnosticCounts(workingDirectory);
  const diagnosticCounts = useMemo(() => {
    if (!workingDirectory || rawDiagnosticCounts.size === 0) return rawDiagnosticCounts;
    const rootKey = workspaceFilePathComparisonKey(workingDirectory, workingDirectory);
    const rootHasLeadingSlash = rootKey.startsWith("/");
    const normalized = new Map<string, DiagnosticCountEntry>();
    const mergeEntry = (key: string, entry: DiagnosticCountEntry) => {
      if (!key) return;
      const existing = normalized.get(key);
      if (!existing) {
        normalized.set(key, { errors: entry.errors, warnings: entry.warnings });
        return;
      }
      normalized.set(key, {
        errors: Math.max(existing.errors, entry.errors),
        warnings: Math.max(existing.warnings, entry.warnings),
      });
    };
    for (const [rawKey, entry] of rawDiagnosticCounts.entries()) {
      if (entry.errors <= 0 && entry.warnings <= 0) continue;
      const slashNorm = rawKey.replace(/\\/g, "/");
      let canonicalKey: string;
      if (rootHasLeadingSlash && !slashNorm.startsWith("/") && !/^[A-Za-z]:\//.test(slashNorm)) {
        const withLeadingSlash = `/${slashNorm}`;
        canonicalKey = withLeadingSlash === rootKey || withLeadingSlash.startsWith(`${rootKey}/`)
          ? workspaceFilePathComparisonKey(withLeadingSlash, workingDirectory)
          : workspaceFilePathComparisonKey(slashNorm, workingDirectory);
      } else {
        canonicalKey = workspaceFilePathComparisonKey(slashNorm, workingDirectory);
      }
      mergeEntry(canonicalKey, entry);
      if (rawKey !== canonicalKey) {
        mergeEntry(rawKey, entry);
      }
    }
    return normalized;
  }, [rawDiagnosticCounts, workingDirectory]);
  const conversationId = useAppStore((s) => s.conversationId);
  const pendingConversationSwitchId = useAppStore((s) => s.pendingConversationSwitchId);
  const pendingConversationCreateId = useAppStore((s) => s.pendingConversationCreateId);
  const fileTreeVersion = useAppStore((s) => s.fileTreeVersion);
  const fileTreeRevealRequests = useAppStore((s) => s.fileTreeRevealRequests);
  const consumeFileTreeRevealRequest = useAppStore((s) => s.consumeFileTreeRevealRequest);
  const activeEditorPath = useAppStore((s) => s.activeEditorPath);
  const editorTabs = useAppStore((s) => s.editorTabs);
  const [openEditorsExpanded, setOpenEditorsExpanded] = useState(false);
  const [compactFolders, setCompactFolders] = useState<boolean>(() => readTreeBoolPreference("minicode.files.compactFolders"));
  const [fileNesting, setFileNesting] = useState<boolean>(() => readTreeBoolPreference("minicode.files.fileNesting"));
  const [selectedPaths, setSelectedPaths] = useState<Set<string>>(() => new Set());
  const [renamingPath, setRenamingPath] = useState<string | null>(null);
  const renameCommitSeqRef = useRef(0);
  const pendingScrollTimerRef = useRef<number | null>(null);
  const [inlineCreate, setInlineCreate] = useState<{ kind: InlineCreateKind; parentDir: string } | null>(null);
  const [inlineCreateDraft, setInlineCreateDraft] = useState("");
  const inlineCreateInputRef = useRef<HTMLInputElement | null>(null);
  const inlineCreateReturnFocusPathRef = useRef<string | null>(null);
  const submittingCreateRef = useRef(false);
  const selectionAnchorRef = useRef<string | null>(null);
  const clearPendingScrollTimer = useCallback(() => {
    if (pendingScrollTimerRef.current !== null) {
      window.clearTimeout(pendingScrollTimerRef.current);
      pendingScrollTimerRef.current = null;
    }
  }, []);
  const startInlineRename = useCallback((path: string) => {
    renameCommitSeqRef.current += 1;
    clearPendingScrollTimer();
    inlineCreateReturnFocusPathRef.current = null;
    setInlineCreate(null);
    setRenamingPath(path);
  }, [clearPendingScrollTimer]);
  const cancelInlineRename = useCallback((path?: string) => {
    setRenamingPath((current) => {
      if (!current) return null;
      if (!path || isSameTreePath(current, path, workingDirectory)) return null;
      return current;
    });
  }, [workingDirectory]);
  const openContextMenu = useCallback((menu: ContextMenuState) => {
    if (selectedPaths.size > 1 && selectedPaths.has(menu.path)) {
      setContextMenu({
        ...menu,
        selectedPaths: Array.from(selectedPaths),
        workspaceRoot: workingDirectory,
      });
      return;
    }
    if (selectedPaths.size > 0) {
      setSelectedPaths(new Set());
    }
    selectionAnchorRef.current = menu.path;
    setContextMenu({ ...menu, selectedPaths: undefined, workspaceRoot: workingDirectory });
  }, [selectedPaths, workingDirectory]);
  useEffect(() => {
    renameCommitSeqRef.current += 1;
    clearPendingScrollTimer();
    setSelectedPaths(new Set());
    setRenamingPath(null);
    inlineCreateReturnFocusPathRef.current = null;
    setInlineCreate(null);
    selectionAnchorRef.current = null;
  }, [clearPendingScrollTimer, workingDirectory, query]);
  useEffect(() => clearPendingScrollTimer, [clearPendingScrollTimer]);
  useEffect(() => {
    if (!inlineCreate) return;
    setInlineCreateDraft("");
    submittingCreateRef.current = false;
    const raf = window.requestAnimationFrame(() => {
      if (hasActiveFocusTrap()) return;
      inlineCreateInputRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(raf);
  }, [inlineCreate]);
  const clipboard = useFileTreeClipboard();
  const cutPath = clipboard && clipboard.mode === "cut" && workspaceRootsEqual(clipboard.workspaceRoot, workingDirectory)
    ? clipboard.path
    : null;
  const listRef = useRef<HTMLDivElement | null>(null);
  const focusedTreePathRef = useRef<string | null>(null);
  const restoredScrollKeyRef = useRef<string | null>(null);
  const scrollWorkspaceKey = normalizeWorkspaceRoot(workingDirectory) || ".";
  const scrollKey = `minicode.file-tree.scroll:${scrollWorkspaceKey}`;
  const legacyScrollKey = `minicode.file-tree.scroll:${workingDirectory || "."}`;
  useEffect(() => () => {
    if (scrollFadeTimerRef.current !== null) window.clearTimeout(scrollFadeTimerRef.current);
    // Flush the previous workspace before the same list receives scroll events
    // for another root, or before the component unmounts.
    if (scrollPersistTimerRef.current !== null) {
      window.clearTimeout(scrollPersistTimerRef.current);
      scrollPersistTimerRef.current = null;
      try {
        localStorage.setItem(scrollPersistKeyRef.current, String(scrollPersistValueRef.current));
      } catch { /* noop */ }
    }
  }, [scrollKey]);
  const [expandedPaths, setExpandedPaths] = useState<Set<string>>(() => {
    const stored = readExpandedPaths(workingDirectory || ".");
    return isDesktop() && workingDirectory ? normalizeDesktopExpandedPaths(workingDirectory, stored) : stored;
  });
  const fileChanges = useAppStore((s) => s.fileChanges);
  const gitChanges = useAppStore((s) => s.gitChanges);
  const gitOverviewVersion = useAppStore((s) => (
    workspaceRootsEqual(s.gitOverviewInvalidation.workspaceRoot, workingDirectory)
      ? s.gitOverviewInvalidation.version
      : 0
  ));
  const requestGitChanges = useAppStore((s) => s.requestGitChanges);
  const lastChangeSequence = useRef(0);
  const pendingChangesRef = useRef<{ path: string; event: string; timestamp: number }[]>([]);
  const refreshEpochRef = useRef(0);
  const directoryRequests = useRef(new Map<string, number>());
  const searchEpochRef = useRef(0);
  const [workspaceGitStatus, setWorkspaceGitStatus] = useState<WorkspaceGitStatusResponse | null>(null);
  const [gitRefreshEpoch, setGitRefreshEpoch] = useState(0);
  const pendingFindInFolderRef = useRef<string | null>(null);
  const [findInFolderEpoch, setFindInFolderEpoch] = useState(0);

  useEffect(() => {
    setWorkspaceGitStatus(null);
  }, [workingDirectory]);

  useEffect(() => {
    const onFocus = () => {
      if (useAppStore.getState().workingDirectory) {
        setGitRefreshEpoch((epoch) => epoch + 1);
      }
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, []);

  useEffect(() => {
    const onFindInFolder = (event: Event) => {
      const detail = (event as CustomEvent<{ folderGlob?: string; workspaceRoot?: string }>).detail;
      if (!detail || typeof detail.folderGlob !== "string") return;
      if (detail.workspaceRoot && !workspaceRootsEqual(detail.workspaceRoot, workingDirectory)) return;
      pendingFindInFolderRef.current = detail.folderGlob;
      setCodeSidebarView("search");
      setFindInFolderEpoch((epoch) => epoch + 1);
    };
    window.addEventListener("filetree:find-in-folder", onFindInFolder);
    return () => window.removeEventListener("filetree:find-in-folder", onFindInFolder);
  }, [workingDirectory]);

  useEffect(() => {
    if (!workingDirectory) {
      setWorkspaceGitStatus(null);
      return;
    }
    let cancelled = false;
    let retryTimer: number | null = null;
    const directory = workingDirectory;
    const captured = captureWorkspaceGitRefreshOwner(directory);
    const loadGitStatus = (allowRetry: boolean) => {
      if (!isWorkspaceGitRefreshCurrent(captured)) return;
      void fetchWorkspaceGitStatus(directory, "", captured.owner)
        .then((result) => {
          if (cancelled || !isWorkspaceGitRefreshCurrent(captured)) return;
          if (result && !result.error) {
            setWorkspaceGitStatus(result);
          } else if (result?.is_git_repo === false) {
            setWorkspaceGitStatus(null);
          } else if (allowRetry) {
            retryTimer = window.setTimeout(() => loadGitStatus(false), 1200);
          }
        })
        .catch(() => {
          if (cancelled || !isWorkspaceGitRefreshCurrent(captured)) return;
          if (allowRetry) {
            retryTimer = window.setTimeout(() => loadGitStatus(false), 1200);
          }
        });
    };
    const timer = window.setTimeout(() => loadGitStatus(true), 120);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      if (retryTimer !== null) window.clearTimeout(retryTimer);
    };
  }, [workingDirectory, conversationId, isConnected, appMode, fileTreeVersion, gitOverviewVersion, gitRefreshEpoch, gitChanges.workingTree.length, gitChanges.staged.length, gitChanges.untracked.length, fileChanges.length]);

  const gitMap = useMemo(() => {
    const next = new Map<string, GitStatus>();
    const treePath = (rawPath: string) => {
      const cleaned = String(rawPath || "").replace(/^\.\/+/, "").replace(/\/+$/, "");
      if (!cleaned) return "";
      return workspaceFilePathComparisonKey(
        isDesktop() ? joinWorkspacePath(workingDirectory, cleaned) : cleaned,
        workingDirectory,
      );
    };
    if (workspaceGitStatus && workspaceGitStatus.is_git_repo !== false) {
      const deletedList = (workspaceGitStatus as WorkspaceGitStatusResponse & { deleted?: string[] }).deleted ?? [];
      for (const path of workspaceGitStatus.untracked ?? []) {
        const key = treePath(path);
        if (key) next.set(key, "untracked");
      }
      for (const path of workspaceGitStatus.staged ?? []) {
        const key = treePath(path);
        if (key) next.set(key, "added");
      }
      for (const path of workspaceGitStatus.modified ?? []) {
        const key = treePath(path);
        if (key) next.set(key, "modified");
      }
      for (const path of deletedList) {
        const key = treePath(path);
        if (key) next.set(key, "deleted");
      }
    }
    for (const file of gitChanges.workingTree) {
      const patch = file.patch ?? "";
      const rawStatus = String((file as { status?: string }).status ?? "").trim().toUpperCase();
      const status: GitStatus = patch.includes("deleted file mode") || rawStatus.startsWith("D")
        ? "deleted"
        : patch.includes("rename from ") || rawStatus.startsWith("R")
          ? "renamed"
          : patch.includes("new file mode") || rawStatus.startsWith("A")
            ? "added"
            : "modified";
      const key = treePath(file.path);
      if (key) next.set(key, status);
    }
    for (const path of gitChanges.untracked) {
      const key = treePath(path);
      if (key) next.set(key, "untracked");
    }
    for (const file of gitChanges.staged) {
      const patch = file.patch ?? "";
      const rawStatus = String((file as { status?: string }).status ?? "").trim().toUpperCase();
      const status: GitStatus = patch.includes("deleted file mode") || rawStatus.startsWith("D")
        ? "deleted"
        : patch.includes("rename from ") || rawStatus.startsWith("R")
          ? "renamed"
          : patch.includes("new file mode") || rawStatus.startsWith("A")
            ? "added"
            : "modified";
      const key = treePath(file.path);
      if (key) next.set(key, status);
    }
    return next;
  }, [gitChanges, workspaceGitStatus, workingDirectory]);

  const folderGitMap = useMemo(() => {
    const next = new Map<string, GitStatus>();
    const rootKey = workingDirectory ? workspaceFilePathComparisonKey(workingDirectory, workingDirectory) : "";
    for (const [key, status] of gitMap.entries()) {
      const normalized = key.replace(/\\/g, "/");
      let slash = normalized.lastIndexOf("/");
      while (slash > 0) {
        const parent = normalized.slice(0, slash);
        if (!parent || parent === "." || parent === rootKey) break;
        const current = next.get(parent);
        if (!current || GIT_STATUS_PRIORITY[status] > GIT_STATUS_PRIORITY[current]) {
          next.set(parent, status);
        }
        slash = parent.lastIndexOf("/");
      }
    }
    return next;
  }, [gitMap, workingDirectory]);

  const activeAncestors = useMemo(() => {
    const next = new Set<string>();
    if (!activeEditorPath) return next;
    const rootKey = workingDirectory ? workspaceFilePathComparisonKey(workingDirectory, workingDirectory) : "";
    const activeKey = workspaceFilePathComparisonKey(activeEditorPath, workingDirectory).replace(/\\/g, "/");
    let slash = activeKey.lastIndexOf("/");
    while (slash > 0) {
      const parent = activeKey.slice(0, slash);
      if (!parent || parent === "." || parent === rootKey) break;
      next.add(parent);
      slash = parent.lastIndexOf("/");
    }
    return next;
  }, [activeEditorPath, workingDirectory]);

  const gitChangeCount = Math.max(
    gitChanges.workingTree.length + gitChanges.staged.length + gitChanges.untracked.length,
    gitMap.size,
  );

  useLayoutEffect(() => {
    if (appMode !== "code") return;
    const explorer = rootRef.current?.closest<HTMLElement>(".mc-editor-explorer");
    if (!explorer) return;
    explorer.style.setProperty("--mc-code-explorer-width", `${readExplorerWidth()}px`);
  }, [appMode, workspaceSearchOpen, Boolean(tree)]);

  const startResizeExplorer = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    const explorer = rootRef.current?.closest<HTMLElement>(".mc-editor-explorer");
    if (!explorer) return;
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = explorer.getBoundingClientRect().width || readExplorerWidth();
    let latestWidth = clampExplorerWidth(startWidth);
    setResizingExplorer(true);
    const onMove = (moveEvent: PointerEvent) => {
      latestWidth = clampExplorerWidth(startWidth + (moveEvent.clientX - startX));
      explorer.style.setProperty("--mc-code-explorer-width", `${latestWidth}px`);
    };
    const onEnd = () => {
      setResizingExplorer(false);
      writeExplorerWidth(latestWidth);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onEnd);
      window.removeEventListener("pointercancel", onEnd);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onEnd);
    window.addEventListener("pointercancel", onEnd);
  }, []);

  const resetExplorerWidth = useCallback(() => {
    const explorer = rootRef.current?.closest<HTMLElement>(".mc-editor-explorer");
    writeExplorerWidth(CODE_EXPLORER_WIDTH_DEFAULT);
    explorer?.style.setProperty("--mc-code-explorer-width", `${CODE_EXPLORER_WIDTH_DEFAULT}px`);
  }, []);

  const refresh = useCallback(async () => {
    const directory = workingDirectory;
    if (!workspaceRootsEqual(directory, useAppStore.getState().workingDirectory)) return;
    const epoch = ++refreshEpochRef.current;
    directoryRequests.current.clear();
    const isCurrent = () =>
      epoch === refreshEpochRef.current
      && workspaceRootsEqual(directory, useAppStore.getState().workingDirectory);
    setLoadingPaths(new Set());
    if (!workingDirectory) {
      setTree(null);
      setError("");
      setLoading(false);
      return;
    }
    setLoading(true);
    setSlowLoading(false);
    setError("");
    try {
      if (isDesktop()) {
        const rootPath = workingDirectory;
        // Codex asks for consent through ProjectFolderConsentDialog (or the
        // inline WorkspaceTrustCard) instead of trusting on directory read.
        const entries = await fsListTree(rootPath);
        let nextTree = entriesToTree(entries, rootPath, workspaceLabel(rootPath));
        const persistedExpanded = Array.from(normalizeDesktopExpandedPaths(rootPath, readExpandedPaths(rootPath)))
          .filter((path) => !isSameTreePath(path, rootPath, rootPath))
          .sort((a, b) => a.split(/[/\\]/).length - b.split(/[/\\]/).length);
        const retainedExpanded = new Set(persistedExpanded);
        let directoryError = "";
        // Fetch persisted directories concurrently, then merge by depth so an
        // ancestor exists in the tree before its descendant is replaced.
        const settled = await Promise.allSettled(persistedExpanded.map((path) => fsListTree(path)));
        for (const [index, result] of settled.entries()) {
          const path = persistedExpanded[index];
          if (result.status === "fulfilled") {
            nextTree = replaceNodeChildren(nextTree, path, nodesFromEntries(result.value));
          } else if (isMissingWorkspaceError(result.reason)) {
            retainedExpanded.delete(path);
          } else {
            directoryError ||= tr("无法加载 {v0}：{v1}", { v0: path, v1: result.reason instanceof Error ? result.reason.message : String(result.reason) });
          }
        }
        if (isCurrent()) {
          setTree(nextTree);
          setError(directoryError);
          if (retainedExpanded.size !== persistedExpanded.length) {
            writeExpandedPaths(rootPath, retainedExpanded);
            setExpandedPaths(retainedExpanded);
          }
        }
      } else {
        const result = await listWorkspaceTree(workingDirectory, ".");
        if (result) {
          let nextTree: WorkspaceTreeNode = { ...result, children: sortNodes(result.children ?? []) };
          const persistedExpanded = Array.from(readExpandedPaths(workingDirectory || "."))
            .filter((path) => path !== "." && !isSameTreePath(path, workingDirectory, workingDirectory))
            .sort((a, b) => a.split(/[/\\]/).length - b.split(/[/\\]/).length);
          const retainedExpanded = new Set(persistedExpanded);
          let directoryError = "";
          const settled = await Promise.allSettled(persistedExpanded.map((path) => listWorkspaceTree(workingDirectory, path)));
          for (const [index, loaded] of settled.entries()) {
            const path = persistedExpanded[index];
            if (loaded.status === "fulfilled" && loaded.value) {
              nextTree = replaceNodeChildren(nextTree, path, sortNodes(loaded.value.children ?? []));
            } else if (loaded.status === "rejected") {
              if (isMissingWorkspaceError(loaded.reason)) retainedExpanded.delete(path);
              else directoryError ||= tr("无法加载 {v0}：{v1}", { v0: path, v1: loaded.reason instanceof Error ? loaded.reason.message : String(loaded.reason) });
            }
          }
          if (isCurrent()) {
            setTree(nextTree);
            setError(directoryError);
            if (retainedExpanded.size !== persistedExpanded.length) {
              writeExpandedPaths(workingDirectory, retainedExpanded);
              setExpandedPaths(retainedExpanded);
            }
          }
        } else {
          if (isCurrent()) setError(tr("无法加载文件列表"));
        }
      }
    } catch (err) {
      if (!isCurrent()) return;
      if (workingDirectory && isMissingWorkspaceError(err)) {
        setTree(null);
        setError(tr("工作区文件夹不存在：{v0}", { v0: workingDirectory }));
      } else {
        setError(err instanceof Error ? err.message : tr("无法加载文件列表"));
      }
    } finally {
      if (isCurrent()) setLoading(false);
    }
  }, [workingDirectory, tr]);

  useEffect(() => {
    if (!loading) {
      setSlowLoading(false);
      return;
    }
    const id = window.setTimeout(() => setSlowLoading(true), 3500);
    return () => window.clearTimeout(id);
  }, [loading]);

  const loadDirectory = useCallback(async (path: string): Promise<boolean> => {
    const directory = workingDirectory;
    const epoch = refreshEpochRef.current;
    // Two requests for the same directory share the epoch; only the latest one
    // may replace the children, so a slow older response cannot win.
    const sequence = (directoryRequests.current.get(path) ?? 0) + 1;
    directoryRequests.current.set(path, sequence);
    const isCurrent = () =>
      epoch === refreshEpochRef.current
      && directoryRequests.current.get(path) === sequence
      && workspaceRootsEqual(directory, useAppStore.getState().workingDirectory);
    if (!directory || !isCurrent()) return false;
    setLoadingPaths((current) => new Set(current).add(path));
    try {
      const children = isDesktop()
        ? nodesFromEntries(await fsListTree(path))
        : visibleChildren(await listWorkspaceTree(directory, path) ?? { name: path, path, is_dir: true, children: [] });
      setTree((current) => (
        isCurrent() && current
          ? replaceNodeChildren(current, path, sortNodes(children))
          : current
      ));
      return isCurrent();
    } catch (err) {
      if (isCurrent() && !isMissingWorkspaceError(err)) setError(err instanceof Error ? err.message : tr("无法加载文件列表"));
      return false;
    } finally {
      setLoadingPaths((current) => {
        if (!isCurrent()) return current;
        const next = new Set(current);
        next.delete(path);
        return next;
      });
    }
  }, [workingDirectory, tr]);

  const refreshChangedPaths = useCallback(async (changes: { path: string; event: string; timestamp: number }[]) => {
    const parents = Array.from(new Set(changes.map((change) => parentTreePath(
      isDesktop() ? joinWorkspacePath(workingDirectory, change.path) : change.path,
      workingDirectory,
    ))));
    if (!parents.length) return;
    await Promise.all(parents.map((parent) => (
      parent === "." || parent === normalizeChangePath(workingDirectory || ".")
        ? refresh()
        : loadDirectory(parent)
    )));
  }, [loadDirectory, refresh, workingDirectory]);

  useEffect(() => { refresh(); }, [refresh, workingDirectory, fileTreeVersion]);
  useEffect(() => {
    pendingChangesRef.current = [];
    restoredScrollKeyRef.current = null;
    setContextMenu(null);
    setWorkspaceMenu(null);
    setToolbarMenuOpen(false);
    setTree(null);
    setError("");
    setQuery("");
    setSearchResults([]);
    const stored = readExpandedPaths(workingDirectory || ".");
    setExpandedPaths(isDesktop() && workingDirectory ? normalizeDesktopExpandedPaths(workingDirectory, stored) : stored);
  }, [workingDirectory]);

  useEffect(() => {
    if (!tree || loading || !listRef.current || restoredScrollKeyRef.current === scrollKey) return;
    restoredScrollKeyRef.current = scrollKey;
    let savedScrollTop = 0;
    try {
      const canonicalValue = localStorage.getItem(scrollKey);
      const savedValue = canonicalValue
        ?? (legacyScrollKey !== scrollKey ? localStorage.getItem(legacyScrollKey) : null);
      savedScrollTop = Number(savedValue || 0);
      if (canonicalValue == null && savedValue != null) {
        localStorage.setItem(scrollKey, savedValue);
      }
    } catch { /* noop */ }
    const frame = window.requestAnimationFrame(() => {
      if (listRef.current) listRef.current.scrollTop = Number.isFinite(savedScrollTop) ? savedScrollTop : 0;
    });
    return () => window.cancelAnimationFrame(frame);
  }, [legacyScrollKey, loading, scrollKey, tree]);

  const toggleExpanded = useCallback((path: string, shouldLoad = false, chainPaths?: readonly string[]) => {
    const paths = chainPaths && chainPaths.length > 1 ? chainPaths : [path];
    setExpandedPaths((current) => {
      const next = new Set(current);
      const anyExpanded = paths.some((entry) => next.has(entry));
      if (anyExpanded) {
        for (const entry of paths) next.delete(entry);
      } else {
        for (const entry of paths) next.add(entry);
      }
      writeExpandedPaths(workingDirectory || ".", next);
      return next;
    });
    if (shouldLoad) void loadDirectory(path);
  }, [loadDirectory, workingDirectory]);

  const normalizeRevealFolderPath = useCallback((rawPath: string): string | null => {
    const normalized = normalizeChangePath(rawPath).replace(/^\.\/+/, "");
    if (!normalized || !workingDirectory) return null;
    if (isDesktop()) {
      const target = joinWorkspacePath(workingDirectory, normalized);
      return isPathInsideTreeRoot(workingDirectory, target) ? target : null;
    }
    if (/^[A-Za-z]:\//.test(normalized) || normalized.startsWith("/")) return null;
    return normalized;
  }, [workingDirectory]);

  const folderRevealChain = useCallback((target: string): string[] => {
    if (isDesktop()) {
      const root = normalizeChangePath(workingDirectory);
      const normalizedTarget = normalizeChangePath(target);
      if (!root || !isPathInsideTreeRoot(root, normalizedTarget) || isSameTreePath(root, normalizedTarget, workingDirectory)) return [];
      const relative = normalizedTarget.slice(root.length).replace(/^\/+/, "");
      const parts = relative.split("/").filter(Boolean);
      const chain: string[] = [];
      let current = root;
      for (const part of parts) {
        current = `${current.replace(/\/+$/, "")}/${part}`;
        chain.push(current);
      }
      return chain;
    }
    const parts = normalizeChangePath(target).replace(/^\.\/+/, "").split("/").filter(Boolean);
    const chain: string[] = [];
    let current = "";
    for (const part of parts) {
      current = current ? `${current}/${part}` : part;
      chain.push(current);
    }
    return chain;
  }, [workingDirectory]);

  const scrollToTreePath = useCallback((path: string, options?: { preserveFocus?: boolean }) => {
    const rows = Array.from(listRef.current?.querySelectorAll<HTMLElement>("[data-tree-path]") ?? []);
    const row = rows.find((item) => isSameTreePath(item.dataset.treePath, path, workingDirectory))
      ?? (isSameTreePath(path, workingDirectory, workingDirectory)
        ? rows.find(item => item.tabIndex === 0) ?? rows[0] : undefined);
    if (!row) return;
    row.scrollIntoView({ block: "center" });
    if (!options?.preserveFocus && !hasActiveFocusTrap()) row.focus({ preventScroll: true });
  }, [workingDirectory]);

  const shouldPreserveFocusOnReveal = useCallback(() => {
    const active = document.activeElement;
    if (!active || active === document.body || active === document.documentElement) return false;
    if (
      active instanceof HTMLElement
      && (active.tagName === "INPUT" || active.tagName === "TEXTAREA" || active.isContentEditable)
    ) {
      return true;
    }
    return !listRef.current?.contains(active);
  }, []);

  const scheduleScrollToTreePath = useCallback((path: string, targetRoot: string, isStillCurrent?: () => boolean) => {
    clearPendingScrollTimer();
    pendingScrollTimerRef.current = window.setTimeout(() => {
      pendingScrollTimerRef.current = null;
      if (!workspaceRootsEqual(targetRoot, useAppStore.getState().workingDirectory)) return;
      if (isStillCurrent && !isStillCurrent()) return;
      scrollToTreePath(path, { preserveFocus: shouldPreserveFocusOnReveal() });
    }, 80);
  }, [clearPendingScrollTimer, scrollToTreePath, shouldPreserveFocusOnReveal]);

  const expandFolderChainAndScroll = useCallback(async (
    rawFolderPath: string,
    scrollTarget: string,
    isCurrent: () => boolean,
  ): Promise<boolean> => {
    const target = normalizeRevealFolderPath(rawFolderPath);
    if (!target) return true;
    setQuery("");
    const chain = folderRevealChain(target);
    const foldersToExpand = chain.length ? chain : [target];
    const loadedFolders: string[] = [];
    for (const folder of foldersToExpand) {
      if (!isSameTreePath(folder, workingDirectory, workingDirectory)) {
        if (!await loadDirectory(folder)) break;
        if (!isCurrent()) return false;
        loadedFolders.push(folder);
      }
    }
    if (!isCurrent()) return false;
    if (loadedFolders.length > 0) {
      setExpandedPaths((current) => {
        const next = new Set(current);
        for (const folder of loadedFolders) next.add(folder);
        writeExpandedPaths(workingDirectory || ".", next);
        return next;
      });
    }
    scheduleScrollToTreePath(scrollTarget, workingDirectory);
    return true;
  }, [folderRevealChain, loadDirectory, normalizeRevealFolderPath, scheduleScrollToTreePath, workingDirectory]);

  const revealFolderRequest = useCallback(async (request: FileTreeRevealRequest): Promise<boolean> => {
    if (!workspaceRootsEqual(request.workspaceRoot, workingDirectory)) return true;
    const isCurrent = () => workspaceRootsEqual(workingDirectory, useAppStore.getState().workingDirectory)
      && useAppStore.getState().fileTreeRevealRequests.includes(request);
    const normalized = normalizeRevealFolderPath(request.path);
    if (!normalized) return true;
    const currentTree = treeRef.current;
    const existingNode = currentTree ? findTreeNode(currentTree, normalized) : null;
    const looksLikeFile = existingNode ? !existingNode.is_dir : /\.[^/\\]+$/.test(normalized.split(/[\\/]/).pop() ?? "");
    if (looksLikeFile) {
      const parent = parentTreePath(normalized, workingDirectory);
      if (!parent || parent === ".") {
        setQuery("");
        scrollToTreePath(request.path, { preserveFocus: shouldPreserveFocusOnReveal() });
        return true;
      }
      return expandFolderChainAndScroll(parent, request.path, isCurrent);
    }
    return expandFolderChainAndScroll(request.path, request.path, isCurrent);
  }, [expandFolderChainAndScroll, normalizeRevealFolderPath, scrollToTreePath, shouldPreserveFocusOnReveal, workingDirectory]);

  const treeReady = Boolean(tree);

  useEffect(() => {
    if (!treeReady || loading || fileTreeRevealRequests.length === 0) return;
    let cancelled = false;
    const run = async () => {
      for (const request of fileTreeRevealRequests) {
        const consumed = await revealFolderRequest(request);
        if (!cancelled && consumed) consumeFileTreeRevealRequest(request.id);
      }
    };
    void run();
    return () => { cancelled = true; };
  }, [
    consumeFileTreeRevealRequest,
    fileTreeRevealRequests,
    loading,
    revealFolderRequest,
    treeReady,
  ]);

  useEffect(() => {
    const latestSequence = fileChanges.at(-1)?.sequence ?? 0;
    if (latestSequence < lastChangeSequence.current) {
      lastChangeSequence.current = latestSequence;
      return;
    }
    if (latestSequence > lastChangeSequence.current) {
      const changes = fileChanges.filter((change) => change.sequence > lastChangeSequence.current
        && workspaceRootsEqual(change.workspaceRoot, workingDirectory));
      lastChangeSequence.current = latestSequence;
      pendingChangesRef.current = [...pendingChangesRef.current, ...changes];
      const timer = window.setTimeout(() => {
        const batch = pendingChangesRef.current;
        pendingChangesRef.current = [];
        void refreshChangedPaths(batch);
      }, 300);
      return () => clearTimeout(timer);
    }
  }, [fileChanges, refreshChangedPaths]);

  useEffect(() => {
    if (workingDirectory && !pendingConversationSwitchId && !pendingConversationCreateId) requestGitChanges();
  }, [requestGitChanges, workingDirectory, conversationId, pendingConversationSwitchId, pendingConversationCreateId]);

  useEffect(() => {
    const trimmed = query.trim();
    const epoch = ++searchEpochRef.current;
    const directory = workingDirectory;
    setSearchError("");
    setSearchResults([]);
    if (!trimmed) { setSearchResults([]); setSearchLoading(false); return; }
    setSearchLoading(true);
    const timer = window.setTimeout(() => {
      const search = isDesktop()
        ? fsSearchFiles(workingDirectory || "", trimmed, 60, "all")
        : searchWorkspaceFiles(workingDirectory, trimmed, 60, "all");
      search
        .then((results) => {
          if (
            epoch === searchEpochRef.current
            && workspaceRootsEqual(directory, useAppStore.getState().workingDirectory)
          ) {
            setSearchResults(results.filter((result) => !isHiddenSearchResult(result)));
          }
        })
        .catch((error: unknown) => {
          if (epoch !== searchEpochRef.current || !workspaceRootsEqual(directory, useAppStore.getState().workingDirectory)) return;
          setSearchResults([]);
          setSearchError(error instanceof Error ? error.message : tr("文件搜索失败，请重试。"));
        })
        .finally(() => {
          if (epoch === searchEpochRef.current) setSearchLoading(false);
        });
    }, 160);
    return () => { searchEpochRef.current += 1; window.clearTimeout(timer); };
  }, [query, workingDirectory, searchVersion]);

  const createFile = async () => {
    const { showPrompt, showAlert } = await import("../overlays/DialogService");
    const path = await showPrompt({ title: tr("新建文件"), message: tr("输入相对工作区的文件路径"), placeholder: "src/example.ts" });
    if (!path) return;
    if (!workspaceRootsEqual(workingDirectory, useAppStore.getState().workingDirectory)) {
      pushToast(tr("工作区已切换，新建文件已取消；请在当前工作区重新选择。"), "warning");
      return;
    }
    const createConversationId = useAppStore.getState().conversationId;
    const createOwner = workspaceRequestOwner();
    const targetPath = isDesktop() ? joinWorkspacePath(workingDirectory, path) : path;
    try {
      await writeWorkspaceFile(targetPath, "", workingDirectory);
      void refresh();
      const current = useAppStore.getState();
      const currentOwner = workspaceRequestOwner();
      if (
        shouldOpenCreatedFileInEditor(targetPath)
        && workspaceRootsEqual(workingDirectory, current.workingDirectory)
        && current.conversationId === createConversationId
        && currentOwner?.session_id === createOwner?.session_id
        && currentOwner?.conversation_id === createOwner?.conversation_id
      ) {
        const label = targetPath.split(/[/\\]/).filter(Boolean).pop() ?? targetPath;
        current.openEditorFile(targetPath, label, {
          exact: true,
          preview: false,
          ...(createOwner ? { workspaceOwner: createOwner } : {}),
        });
        onNavigate?.();
      }
    } catch (error) {
      await showAlert({ title: tr("创建失败"), message: error instanceof Error ? error.message : String(error) });
    }
  };

  const createFolder = async () => {
    const { showPrompt, showAlert } = await import("../overlays/DialogService");
    const path = await showPrompt({ title: tr("新建文件夹"), message: tr("输入相对工作区的文件夹路径"), placeholder: "src/components" });
    if (!path) return;
    if (!workspaceRootsEqual(workingDirectory, useAppStore.getState().workingDirectory)) {
      pushToast(tr("工作区已切换，新建文件夹已取消；请在当前工作区重新选择。"), "warning");
      return;
    }
    const targetPath = isDesktop() ? joinWorkspacePath(workingDirectory, path) : path;
    try {
      await createWorkspaceDirectory(targetPath, workingDirectory);
      void refresh();
    } catch (error) {
      await showAlert({ title: tr("创建失败"), message: error instanceof Error ? error.message : String(error) });
    }
  };

  const syncTreeTabStops = useCallback(() => {
    const rows = Array.from(listRef.current?.querySelectorAll<HTMLElement>('[role="treeitem"]') ?? []);
    const active = rows.find((row) => row === document.activeElement)
      ?? rows.find((row) => row.dataset.treePath === focusedTreePathRef.current)
      ?? rows.find((row) => row.getAttribute("aria-selected") === "true")
      ?? rows[0];
    for (const row of rows) row.tabIndex = row === active ? 0 : -1;
    focusedTreePathRef.current = active?.dataset.treePath ?? null;
  }, []);
  useLayoutEffect(syncTreeTabStops, [syncTreeTabStops, tree, expandedPaths, searchResults, query, activeEditorPath, loading]);

  const navigateTree = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (isImeComposingEvent(event)) {
      if (event.key === "Escape") event.stopPropagation();
      return;
    }
    if (event.defaultPrevented) return;
    if (event.target instanceof HTMLElement && (event.target.tagName === "INPUT" || event.target.tagName === "TEXTAREA")) return;
    const current = (event.target as HTMLElement).closest<HTMLElement>('[role="treeitem"]');
    if (event.altKey && !event.ctrlKey && !event.metaKey && event.key.toLowerCase() === "n" && query.trim().length === 0 && workingDirectory) {
      event.preventDefault();
      event.stopPropagation();
      const rowPath = current?.dataset.treePath;
      const targetNode = rowPath ? findTreeNode(tree, rowPath) : null;
      const parentDir = !rowPath || !targetNode
        ? "."
        : targetNode.is_dir
          ? targetNode.path
          : parentTreePath(targetNode.path, workingDirectory);
      setRenamingPath(null);
      inlineCreateReturnFocusPathRef.current = rowPath ?? focusedTreePathRef.current;
      setInlineCreate({ kind: event.shiftKey ? "folder" : "file", parentDir });
      return;
    }
    if (
      (((event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "f")
        || (!event.metaKey && !event.ctrlKey && !event.altKey && event.key === "/"))
      && workingDirectory
    ) {
      event.preventDefault();
      event.stopPropagation();
      setFindOpen(true);
      window.requestAnimationFrame(() => {
        if (hasActiveFocusTrap()) return;
        findInputRef.current?.focus();
        findInputRef.current?.select();
      });
      return;
    }
    if (event.key === "Escape" && selectedPaths.size > 0) {
      event.preventDefault();
      event.stopPropagation();
      setSelectedPaths(new Set());
      return;
    }
    if (!current) return;
    const rows = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('[role="treeitem"]'));
    const index = rows.indexOf(current);
    const depth = Number(current.getAttribute("aria-level"));
    let next: HTMLElement | undefined;
    if (event.key === "ArrowDown") next = rows[index + 1];
    else if (event.key === "ArrowUp") next = rows[index - 1];
    else if (event.key === "Home") next = rows[0];
    else if (event.key === "End") next = rows.at(-1);
    else if (event.key === "ArrowRight" && current.getAttribute("aria-expanded") === "true") {
      const child = rows[index + 1];
      if (child && Number(child.getAttribute("aria-level")) > depth) next = child;
    } else if (event.key === "ArrowLeft") {
      next = rows.slice(0, index).reverse().find((row) => Number(row.getAttribute("aria-level")) < depth);
    } else return;
    event.preventDefault();
    if (next) {
      if (event.shiftKey && (event.key === "ArrowDown" || event.key === "ArrowUp") && query.trim().length === 0) {
        const nextPath = next.dataset.treePath;
        const currentPath = current.dataset.treePath;
        if (nextPath) {
          if (!selectionAnchorRef.current && currentPath) {
            selectionAnchorRef.current = currentPath;
          }
          handleMultiSelect(nextPath, { metaKey: false, ctrlKey: false, shiftKey: true });
        }
      }
      if (!hasActiveFocusTrap()) next.focus();
      next.scrollIntoView({ block: "nearest" });
    }
  };

  const effectiveCodeView = appMode === "code"
    ? (workspaceSearchOpen ? "search" : codeSidebarView)
    : "files";

  useEffect(() => {
    if (effectiveCodeView !== "search" && !workspaceSearchOpen) return;
    const folderGlob = pendingFindInFolderRef.current;
    if (folderGlob === null) return;
    pendingFindInFolderRef.current = null;
    let cancelled = false;
    let rafId: number | null = null;
    const scheduleAttempt = (attempt: number) => {
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        if (cancelled) return;
        applyInclude(attempt);
      });
    };
    const applyInclude = (attempt: number) => {
      if (cancelled) return;
      const root = rootRef.current;
      if (!root) return;
      const includeSelector = `.workspace-search-details input:first-of-type`;
      let includeInput = root.querySelector<HTMLInputElement>(includeSelector);
      if (!includeInput) {
        const toggleBtn = root.querySelector<HTMLButtonElement>('.workspace-search-details-toggle[aria-expanded="false"]');
        if (toggleBtn) {
          toggleBtn.click();
          if (attempt < 4) {
            scheduleAttempt(attempt + 1);
          }
          return;
        }
        if (attempt < 4) {
          scheduleAttempt(attempt + 1);
        }
        return;
      }
      const valueSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
      if (valueSetter) {
        valueSetter.call(includeInput, folderGlob);
      } else {
        includeInput.value = folderGlob;
      }
      includeInput.dispatchEvent(new Event("input", { bubbles: true }));
      const queryEl = root.querySelector<HTMLInputElement>(".workspace-search-input input");
      if (!hasActiveFocusTrap()) queryEl?.focus();
    };
    scheduleAttempt(0);
    return () => {
      cancelled = true;
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
    };
  }, [effectiveCodeView, workspaceSearchOpen, findInFolderEpoch]);

  const renderCodeResizeSash = () => (
    appMode === "code" ? (
      <div
        className="file-tree-resize-sash"
        role="separator"
        aria-orientation="vertical"
        aria-label={locale === "en-US" ? "Resize explorer sidebar" : "调整资源管理器宽度"}
        data-resizing={resizingExplorer || undefined}
        onPointerDown={startResizeExplorer}
        onDoubleClick={resetExplorerWidth}
      />
    ) : null
  );

  const renderExplorerShell = (body: React.ReactNode, testId?: string) => {
    if (appMode !== "code") {
      return (
        <div ref={rootRef} style={fileTreeRootStyle} data-testid={testId}>
          {body}
        </div>
      );
    }
    return (
      <div
        ref={rootRef}
        className="file-tree-code-root"
        data-testid={testId}
        style={{ ...fileTreeRootStyle, flexDirection: "row", minWidth: 0 }}
      >
        <CodeActivityBar />
        <div className="file-tree-code-pane">
          {body}
        </div>
        {renderCodeResizeSash()}
      </div>
    );
  };

  if (effectiveCodeView === "search" || workspaceSearchOpen) {
    return renderExplorerShell(<WorkspaceSearchPanel onNavigate={onNavigate} />);
  }

  if (effectiveCodeView === "git") {
    return renderExplorerShell(
      <div className="file-tree-embedded-view">
        <Suspense fallback={<PanelSkeleton kind="inspector" />}>
          <LazyGitPanel active />
        </Suspense>
      </div>,
      "code-source-control-sidebar",
    );
  }

  if (effectiveCodeView === "debug") {
    return renderExplorerShell(
      <div className="file-tree-embedded-view">
        <Suspense fallback={<PanelSkeleton kind="inspector" />}>
          <LazyDapDebugPanel />
        </Suspense>
      </div>,
      "code-debug-sidebar",
    );
  }

  if (effectiveCodeView === "testing") {
    return renderExplorerShell(
      <div className="file-tree-embedded-view">
        <Suspense fallback={<PanelSkeleton kind="inspector" />}>
          <LazyTestExplorerPanel active embedded />
        </Suspense>
      </div>,
    );
  }

  if (loading && !tree) {
    const loadingBody = (
      <div style={{ padding: 12, color: "var(--text-muted)", fontSize: "var(--text-sm)", display: "grid", gap: 8 }}>
        <div>{slowLoading ? tr("文件较多，仍在加载…") : tr("正在加载文件…")}</div>
        {slowLoading && (
          <>
            <div style={{ fontSize: "var(--text-xs)", lineHeight: 1.45 }}>
              {tr("大型工作区首次扫描会稍慢。你可以继续等待、重试，或切换到较小的文件夹。")}</div>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              <button type="button" onClick={refresh} style={refreshBtn}>{tr("重试")}</button>
              {isDesktop() && <button type="button" onClick={() => void openWorkspaceFolder()} style={refreshBtn}>{tr("切换文件夹")}</button>}
            </div>
          </>
        )}
      </div>
    );
    if (appMode === "code") {
      return renderExplorerShell(<div style={{ flex: 1, minHeight: 0, overflow: "auto" }}>{loadingBody}</div>);
    }
    return loadingBody;
  }

  if (error && !tree) {
    const isMissingWorkspace = /workspace folder is missing|工作区文件夹不存在/i.test(error);
    const errorBody = isUntrustedWorkspaceError(error) ? (
      <WorkspaceTrustCard compact workspacePath={workingDirectory} onTrusted={() => void refresh()} />
    ) : (
      <div style={{ padding: 12, fontSize: "var(--text-sm)" }}>
        <div role="alert" style={{ color: "var(--text-muted)", marginBottom: 8 }}>{error}</div>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          {isDesktop() && <button type="button" onClick={() => void openWorkspaceFolder()} style={refreshBtn}>{tr("打开文件夹")}</button>}
          {!isMissingWorkspace && <button type="button" onClick={refresh} style={refreshBtn}>{tr("重试")}</button>}
        </div>
      </div>
    );
    if (appMode === "code") {
      return renderExplorerShell(<div style={{ flex: 1, minHeight: 0, overflow: "auto" }}>{errorBody}</div>);
    }
    return errorBody;
  }

  if (!tree) {
    if (appMode === "code") {
      return renderExplorerShell(
        <div style={{ flex: 1, minHeight: 0, overflow: "auto" }}>
          <div style={fileTreeEmptyStyle}>
            {workingDirectory ? tr("工作区为空") : tr("打开一个工作区文件夹以浏览文件。")}
            {!workingDirectory && isDesktop() && (
              <button type="button" onClick={() => void openWorkspaceFolder()} style={openWorkspaceButtonStyle}>{tr("打开文件夹")}</button>
            )}
          </div>
        </div>,
      );
    }
    return null;
  }

  const hasQuery = query.trim().length > 0;
  const children = hasQuery ? [] : filteredChildren(tree, query);
  const topEntries = fileNesting && !hasQuery
    ? nestSiblingFiles(children)
    : children.map((node) => ({ node, nestedChildren: [] }));
  const visibleCount = hasQuery ? searchResults.length : countVisibleNodes(children, expandedPaths, query);

  const collapseAllFolders = () => {
    setExpandedPaths(new Set());
    writeExpandedPaths(workingDirectory || ".", new Set());
  };

  const toggleCompactFolders = () => {
    setCompactFolders((prev) => {
      const next = !prev;
      writeTreeBoolPreference("minicode.files.compactFolders", next);
      return next;
    });
  };

  const toggleFileNesting = () => {
    setFileNesting((prev) => {
      const next = !prev;
      writeTreeBoolPreference("minicode.files.fileNesting", next);
      return next;
    });
  };

  const handleMultiSelect = (path: string, mods: { metaKey: boolean; ctrlKey: boolean; shiftKey: boolean }) => {
    if (!mods.metaKey && !mods.ctrlKey && !mods.shiftKey) {
      setSelectedPaths((prev) => (prev.size > 0 ? new Set() : prev));
      selectionAnchorRef.current = path;
      return;
    }
    const order = collectVisibleTreeOrder(children, expandedPaths, query, compactFolders, fileNesting);
    const activeTreePath = activeEditorPath
      ? order.find((item) => isSameTreePath(item, activeEditorPath, workingDirectory)) ?? null
      : null;
    const validAnchor = selectionAnchorRef.current && order.includes(selectionAnchorRef.current)
      ? selectionAnchorRef.current
      : activeTreePath;
    if (mods.shiftKey) {
      const anchor = validAnchor ?? path;
      selectionAnchorRef.current = anchor;
      const startIndex = order.indexOf(anchor);
      const endIndex = order.indexOf(path);
      if (startIndex >= 0 && endIndex >= 0) {
        const low = Math.min(startIndex, endIndex);
        const high = Math.max(startIndex, endIndex);
        const next = new Set(order.slice(low, high + 1));
        setSelectedPaths(next);
        return;
      }
      setSelectedPaths((prev) => {
        const next = new Set(prev);
        next.add(path);
        return next;
      });
      return;
    }
    selectionAnchorRef.current = path;
    setSelectedPaths((prev) => {
      const next = new Set(prev);
      if (next.size === 0 && validAnchor && validAnchor !== path) {
        next.add(validAnchor);
      }
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  const handleDeleteSelected = async () => {
    const targets = dedupePathsForBatchDelete(selectedPaths);
    if (!targets.length || !workingDirectory) return;
    const targetRoot = workingDirectory;
    const { showConfirm, showAlert } = await import("../overlays/DialogService");
    const confirmed = await showConfirm({
      title: tr("删除"),
      message: tr("确认删除选中的 {count} 个项目？", { count: targets.length }),
      confirmLabel: tr("删除"),
      danger: true,
    });
    if (!confirmed) return;
    if (!workspaceRootsEqual(targetRoot, useAppStore.getState().workingDirectory)) return;
    const deletedTargets: Array<{ path: string; isDir: boolean }> = [];
    try {
      for (const target of targets) {
        const isDir = Boolean(findTreeNode(tree, target)?.is_dir);
        if (isDesktop() && !workspaceHasConversation()) {
          const fullTarget = joinWorkspacePath(targetRoot, target);
          let result = await desktop()?.fs.deletePath(fullTarget, isDir, false);
          if (result && "needsConfirmation" in result && result.needsConfirmation) {
            const confirmLarge = await showConfirm({
              title: tr("确认删除大型目录"),
              message: tr("{v0} 包含 {v1}+ 个项目。将其移到回收站？", { v0: target, v1: result.entryCount }),
              confirmLabel: tr("移到回收站"),
              danger: true,
            });
            if (!confirmLarge) continue;
            result = await desktop()?.fs.deletePath(fullTarget, isDir, true);
          }
          if (!result || !("deleted" in result) || !result.deleted) {
            throw new Error(tr("无法删除：{v0}", { v0: target }));
          }
        } else {
          await deleteWorkspacePath(target, targetRoot, isDir);
        }
        deletedTargets.push({ path: target, isDir });
      }
      setSelectedPaths(new Set());
      selectionAnchorRef.current = null;
      void refresh();
    } catch (err) {
      await showAlert({
        title: tr("删除失败"),
        message: err instanceof Error ? err.message : String(err),
      });
    } finally {
      if (deletedTargets.length > 0) {
        await markDeletedPathsInEditor(deletedTargets, targetRoot);
      }
    }
  };

  const handleMovePath = (sourcePath: string, sourceIsDir: boolean, targetDirPath: string) => {
    const targetRoot = workingDirectory;
    if (!targetRoot) return;
    const nextPath = resolveDropOrPasteTarget(sourcePath, sourceIsDir, targetDirPath, targetRoot, "move");
    if (!nextPath) return;
    void moveWorkspaceTreePath({
      sourcePath,
      newPath: nextPath,
      workingDirectory: targetRoot,
      shouldContinue: () => workspaceRootsEqual(targetRoot, useAppStore.getState().workingDirectory),
    })
      .then((moved) => {
        if (!moved) return;
        if (clipboard && clipboard.mode === "cut" && isSameTreePath(clipboard.path, sourcePath, targetRoot)) {
          clearFileTreeClipboard();
        }
        void refresh();
      })
      .catch((err) => {
        pushToast(tr("移动失败：{v0}", { v0: err instanceof Error ? err.message : String(err) }), "error", 4000);
      });
  };

  const handleCommitInlineRename = async (sourcePath: string, newName: string): Promise<boolean> => {
    const targetRoot = workingDirectory;
    if (!targetRoot) return false;
    const newPath = buildRenamedTreePath(sourcePath, newName, targetRoot);
    if (!newPath) return false;
    const commitSeq = ++renameCommitSeqRef.current;
    try {
      const moved = await moveWorkspaceTreePath({
        sourcePath,
        newPath,
        workingDirectory: targetRoot,
        shouldContinue: () => workspaceRootsEqual(targetRoot, useAppStore.getState().workingDirectory),
      });
      if (!moved || !workspaceRootsEqual(targetRoot, useAppStore.getState().workingDirectory)) return false;
      setRenamingPath((current) => (
        current && isSameTreePath(current, sourcePath, targetRoot) ? null : current
      ));
      if (clipboard && clipboard.mode === "cut" && isSameTreePath(clipboard.path, sourcePath, targetRoot)) {
        clearFileTreeClipboard();
      }
      await refresh();
      if (
        renameCommitSeqRef.current === commitSeq
        && workspaceRootsEqual(targetRoot, useAppStore.getState().workingDirectory)
      ) {
        scheduleScrollToTreePath(newPath, targetRoot, () => renameCommitSeqRef.current === commitSeq);
      }
      return true;
    } catch (err) {
      pushToast(tr("重命名失败：{v0}", { v0: err instanceof Error ? err.message : String(err) }), "error", 4000);
      return false;
    }
  };

  const handleCommitInlineCreate = async () => {
    if (!inlineCreate || submittingCreateRef.current) return;
    const validation = validateInlineTreeCreate(inlineCreateDraft);
    if (!validation.ok) {
      if (validation.reason === "invalid") {
        pushToast(tr("文件名不能包含路径分隔符或遍历模式。"), "warning", 3000);
        return;
      }
      inlineCreateReturnFocusPathRef.current = null;
      setInlineCreate(null);
      return;
    }
    const targetRoot = workingDirectory;
    if (!workspaceRootsEqual(targetRoot, useAppStore.getState().workingDirectory)) {
      pushToast(
        inlineCreate.kind === "file"
          ? tr("工作区已切换，新建文件已取消；请在当前工作区重新选择。")
          : tr("工作区已切换，新建文件夹已取消；请在当前工作区重新选择。"),
        "warning",
      );
      inlineCreateReturnFocusPathRef.current = null;
      setInlineCreate(null);
      return;
    }
    const createConversationId = useAppStore.getState().conversationId;
    const createOwner = workspaceRequestOwner();
    const targetPath = resolveInlineCreateTargetPath(inlineCreate.parentDir, validation.relativePath, targetRoot, isDesktop());
    submittingCreateRef.current = true;
    try {
      if (inlineCreate.kind === "file") {
        await writeWorkspaceFile(targetPath, "", targetRoot);
      } else {
        await createWorkspaceDirectory(targetPath, targetRoot);
      }
      inlineCreateReturnFocusPathRef.current = null;
      setInlineCreate(null);
      await refresh();
      const current = useAppStore.getState();
      const currentOwner = workspaceRequestOwner();
      if (
        inlineCreate.kind === "file"
        && shouldOpenCreatedFileInEditor(targetPath)
        && workspaceRootsEqual(targetRoot, current.workingDirectory)
        && current.conversationId === createConversationId
        && currentOwner?.session_id === createOwner?.session_id
        && currentOwner?.conversation_id === createOwner?.conversation_id
      ) {
        const label = targetPath.split(/[/\\]/).filter(Boolean).pop() ?? targetPath;
        current.openEditorFile(targetPath, label, {
          exact: true,
          preview: false,
          ...(createOwner ? { workspaceOwner: createOwner } : {}),
        });
        onNavigate?.();
      } else {
        scheduleScrollToTreePath(targetPath, targetRoot);
      }
    } catch (err) {
      pushToast(`${tr("创建失败")}: ${err instanceof Error ? err.message : String(err)}`, "error", 4000);
      if (!hasActiveFocusTrap()) inlineCreateInputRef.current?.focus();
    } finally {
      submittingCreateRef.current = false;
    }
  };

  const revealActiveFileInTree = async () => {
    const activePath = activeEditorPath;
    if (!activePath) return;
    const normalized = normalizeRevealFolderPath(activePath);
    if (!normalized) return;
    const parent = parentTreePath(normalized, workingDirectory);
    if (!parent || parent === ".") {
      setQuery("");
      scrollToTreePath(activePath);
      return;
    }
    await expandFolderChainAndScroll(
      parent,
      activePath,
      () => workspaceRootsEqual(workingDirectory, useAppStore.getState().workingDirectory)
        && useAppStore.getState().activeEditorPath === activePath,
    );
  };

  const toolbarMenuItems: ContextMenuItem[] = [
    ...(isDesktop() ? [{
      id: "open-folder",
      label: tr("打开文件夹"),
      icon: <FolderOpen size={14} />,
      onClick: () => { void openWorkspaceFolder(); },
    }] : []),
    {
      id: "new-file",
      label: tr("新建文件"),
      icon: <FilePlus2 size={14} />,
      onClick: () => { void createFile(); },
    },
    {
      id: "new-folder",
      label: tr("新建文件夹"),
      icon: <FolderPlus size={14} />,
      onClick: () => { void createFolder(); },
    },
    { id: "sep-find", label: "", separator: true },
    {
      id: "find-in-tree",
      label: tr("在树中查找文件"),
      icon: <ListFilter size={14} />,
      onClick: () => {
        if (treeFindVisible) closeTreeFind(true);
        else openTreeFind();
      },
    },
    {
      id: "workspace-search",
      label: tr("搜索项目内容"),
      icon: <Search size={14} />,
      disabled: !globalSearchEnabled,
      onClick: () => useAppStore.getState().openWorkspaceSearch(),
    },
    { id: "sep-nav", label: "", separator: true },
    {
      id: "reveal-active",
      label: tr("定位当前文件"),
      icon: <Crosshair size={14} />,
      disabled: !activeEditorPath,
      onClick: () => { void revealActiveFileInTree(); },
    },
    {
      id: "collapse-all",
      label: tr("全部折叠"),
      icon: <FoldVertical size={14} />,
      disabled: expandedPaths.size === 0,
      onClick: collapseAllFolders,
    },
    { id: "sep-view", label: "", separator: true },
    {
      id: "compact-folders",
      label: tr("折叠单子目录"),
      checkType: "checkbox",
      checked: compactFolders,
      onClick: toggleCompactFolders,
    },
    {
      id: "file-nesting",
      label: tr("文件嵌套"),
      checkType: "checkbox",
      checked: fileNesting,
      onClick: toggleFileNesting,
    },
  ];

  const renderToolbarMenu = () => (
    <div style={toolbarMenuWrapStyle}>
      <button type="button" title={tr("更多文件操作")} aria-label={tr("更多文件操作")}
        ref={toolbarTriggerRef}
        aria-controls="file-tree-actions-menu" aria-expanded={toolbarMenuOpen} aria-haspopup="menu"
        onClick={(event) => { event.stopPropagation(); setToolbarMenuOpen((open) => !open); }}
        className="mc-icon-button mc-icon-button-compact file-tree-action">
        <MoreHorizontal size={14} />
      </button>
      {toolbarMenuOpen && toolbarTriggerRef.current && (
        <ContextMenu
          id="file-tree-actions-menu"
          ariaLabel={tr("更多文件操作")}
          className="mc-dropdown-menu mc-editor-menu-surface"
          anchor={toolbarTriggerRef.current}
          returnFocusTo={toolbarTriggerRef.current}
          position={{ x: 0, y: 0 }}
          side="bottom"
          align="end"
          focusFirst
          onClose={() => setToolbarMenuOpen(false)}
          items={toolbarMenuItems}
        />
      )}
    </div>
  );

  const openTreeFind = () => {
    setFindOpen(true);
    window.requestAnimationFrame(() => {
      if (hasActiveFocusTrap()) return;
      findInputRef.current?.focus();
      findInputRef.current?.select();
    });
  };

  const closeTreeFind = (returnFocusToTree = true) => {
    setQuery("");
    setFindOpen(false);
    if (returnFocusToTree) {
      window.requestAnimationFrame(() => {
        if (hasActiveFocusTrap()) return;
        const target = listRef.current?.querySelector<HTMLElement>('[role="treeitem"][tabindex="0"]')
          ?? listRef.current?.querySelector<HTMLElement>('[role="treeitem"]');
        target?.focus();
      });
    }
  };

  const treeFindVisible = findOpen || hasQuery;

  const openEditorLabelCounts = new Map<string, number>();
  for (const tab of editorTabs) {
    const label = tab.path.split(/[/\\]/).filter(Boolean).pop() || tab.path;
    openEditorLabelCounts.set(label, (openEditorLabelCounts.get(label) ?? 0) + 1);
  }

  return renderExplorerShell(
    <>
      <div className="file-tree-part-header">
        <span className="file-tree-part-title">{tr("资源管理器")}</span>
        <div className="file-tree-part-actions">
          <button
            type="button"
            className="mc-icon-button mc-icon-button-compact file-tree-action file-tree-part-extra-action"
            aria-label={tr("在树中查找文件")}
            title={tr("在树中查找文件")}
            aria-expanded={treeFindVisible}
            onClick={() => {
              if (treeFindVisible) closeTreeFind(true);
              else openTreeFind();
            }}
          >
            <ListFilter size={14} />
          </button>
          <button
            type="button"
            className="mc-icon-button mc-icon-button-compact file-tree-action file-tree-part-extra-action"
            aria-label={tr("搜索项目内容")}
            title={workspaceSearchShortcut ? `${tr("搜索项目内容")} · ${workspaceSearchShortcut}` : tr("搜索项目内容")}
            disabled={!globalSearchEnabled}
            onClick={() => useAppStore.getState().openWorkspaceSearch()}
          >
            <Search size={14} />
          </button>
          <button
            type="button"
            title={tr("刷新文件")}
            aria-label={tr("刷新文件")}
            onClick={() => { void refresh(); setSearchVersion((version) => version + 1); setGitRefreshEpoch((epoch) => epoch + 1); }}
            disabled={loading}
            className="mc-icon-button mc-icon-button-compact file-tree-action file-tree-part-extra-action"
          >
            <RefreshCw size={14} className={loading ? "animate-spin" : undefined} />
          </button>
          {renderToolbarMenu()}
        </div>
      </div>
      {treeFindVisible && (
        <div className="file-tree-find-widget">
          <div className="file-tree-find-box">
            <ListFilter size={13} aria-hidden="true" />
            <input
              ref={findInputRef}
              className="file-tree-find-input"
              aria-label={tr("搜索工作区文件")}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (isImeComposingEvent(event)) {
                  if (event.key === "Escape") event.stopPropagation();
                  return;
                }
                if (event.defaultPrevented) return;
                if (event.key === "Escape") {
                  event.preventDefault();
                  event.stopPropagation();
                  closeTreeFind(true);
                } else if (event.key === "ArrowDown") {
                  event.preventDefault();
                  if (!hasActiveFocusTrap()) {
                    listRef.current?.querySelector<HTMLElement>('[role="treeitem"]')?.focus();
                  }
                }
              }}
              placeholder={tr("筛选文件…")}
            />
            <button
              type="button"
              className="file-tree-find-close"
              aria-label={tr("关闭文件查找")}
              title={tr("关闭文件查找")}
              onClick={() => closeTreeFind(true)}
            >
              <X size={12} />
            </button>
          </div>
        </div>
      )}
      {workspaceMenu && workspaceRootsEqual(workspaceMenu.path, workingDirectory) && <WorkspaceContextMenu path={workspaceMenu.path} position={workspaceMenu} className="mc-editor-menu-surface" onClose={() => setWorkspaceMenu(null)} />}
      {!hasQuery && editorTabs.length > 0 && (
        <details
          className="file-tree-open-editors"
          open={openEditorsExpanded}
          onToggle={(event) => setOpenEditorsExpanded(event.currentTarget.open)}
        >
          <summary>
            <span className="file-tree-section-chevron" data-expanded={openEditorsExpanded || undefined} aria-hidden="true">
              <ChevronRight size={12} />
            </span>
            <span className="file-tree-section-label">
              {tr("已打开的编辑器（{count}）", { count: editorTabs.length })}
            </span>
          </summary>
          {openEditorsExpanded && (
            <div className="file-tree-open-editors-list">
              {editorTabs.map((tab) => {
                const isDirty = !tab.readOnly && !tab.loading && !tab.error && !tab.largeFile && tab.content !== tab.original;
                const isActive = Boolean(activeEditorPath && isSameTreePath(tab.path, activeEditorPath, workingDirectory));
                const normalizedParts = tab.path.split(/[/\\]/).filter(Boolean);
                const label = normalizedParts.pop() || tab.path;
                const showParentDir = (openEditorLabelCounts.get(label) ?? 0) > 1 && normalizedParts.length > 0;
                const parentDir = showParentDir ? normalizedParts.slice(-2).join("/") : "";
                return (
                  <div
                    key={tab.path}
                    className="file-tree-open-editor-row"
                    data-active={isActive || undefined}
                    data-dirty={isDirty ? "true" : "false"}
                  >
                    <button
                      type="button"
                      className="file-tree-open-editor-main"
                      aria-current={isActive ? "page" : undefined}
                      onClick={() => {
                        useAppStore.getState().openEditorFile(tab.path, label, { exact: true });
                        onNavigate?.();
                      }}
                      title={tab.path}
                    >
                      <span
                        className="file-tree-open-editor-icon"
                        style={{ color: iconColor({ name: label, path: tab.path, is_dir: false }) }}
                        aria-hidden="true"
                      >
                        {fileIcon(label, { code: appMode === "code" })}
                      </span>
                      <span className="file-tree-open-editor-name">{label}</span>
                      {parentDir && <span className="file-tree-open-editor-dir">{parentDir}</span>}
                    </button>
                    <span className="file-tree-open-editor-slot">
                      {isDirty && <span className="file-tree-open-editor-dirty" aria-hidden="true" />}
                      <button
                        type="button"
                        className="file-tree-open-editor-close"
                        aria-label={tr("从已打开列表关闭 {name}", { name: label })}
                        title={tr("从已打开列表关闭 {name}", { name: label })}
                        onClick={() => {
                          void requestCloseEditorTab(tab.path, {
                            workingDirectory,
                            allowPinned: true,
                            expectedId: tab.id,
                            tr,
                          });
                        }}
                      >
                        <X size={12} />
                      </button>
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </details>
      )}
      <div className="file-tree-section-row">
        <button
          type="button"
          className="file-tree-section-header"
          aria-expanded={rootSectionExpanded}
          onClick={() => setRootSectionExpanded((open) => !open)}
          onContextMenu={(event) => {
            if (!workingDirectory) return;
            event.preventDefault();
            setWorkspaceMenu({ x: event.clientX, y: event.clientY, path: workingDirectory });
          }}
        >
          <span className="file-tree-section-chevron" data-expanded={rootSectionExpanded || undefined} aria-hidden="true">
            <ChevronRight size={12} />
          </span>
          <span className="file-tree-section-label" title={workingDirectory || tree.path}>
            {workspaceLabel(workingDirectory || tree.path)}
          </span>
        </button>
        <div className="file-tree-section-actions">
          <button
            type="button"
            className="file-tree-section-action"
            aria-label={locale === "en-US" ? "New file in workspace" : "在根目录新建文件"}
            title={tr("新建文件")}
            onClick={(event) => {
              event.stopPropagation();
              setRootSectionExpanded(true);
              if (hasQuery) {
                void createFile();
              } else {
                setRenamingPath(null);
                inlineCreateReturnFocusPathRef.current = focusedTreePathRef.current;
                setInlineCreate({ kind: "file", parentDir: "." });
              }
            }}
          >
            <FilePlus2 size={13} />
          </button>
          <button
            type="button"
            className="file-tree-section-action"
            aria-label={locale === "en-US" ? "New folder in workspace" : "在根目录新建文件夹"}
            title={tr("新建文件夹")}
            onClick={(event) => {
              event.stopPropagation();
              setRootSectionExpanded(true);
              if (hasQuery) {
                void createFolder();
              } else {
                setRenamingPath(null);
                inlineCreateReturnFocusPathRef.current = focusedTreePathRef.current;
                setInlineCreate({ kind: "folder", parentDir: "." });
              }
            }}
          >
            <FolderPlus size={13} />
          </button>
          <button
            type="button"
            className="file-tree-section-action"
            aria-label={locale === "en-US" ? "Refresh workspace tree" : "刷新工作区树"}
            title={tr("刷新文件")}
            disabled={loading}
            onClick={(event) => {
              event.stopPropagation();
              void refresh();
              setSearchVersion((version) => version + 1);
            }}
          >
            <RefreshCw size={12} className={loading ? "animate-spin" : undefined} />
          </button>
          <button
            type="button"
            className="file-tree-section-action"
            aria-label={locale === "en-US" ? "Collapse all folders" : "折叠全部目录"}
            title={tr("全部折叠")}
            disabled={expandedPaths.size === 0}
            onClick={(event) => {
              event.stopPropagation();
              collapseAllFolders();
            }}
          >
            <FoldVertical size={13} />
          </button>
        </div>
      </div>
      {!hasQuery && selectedPaths.size > 1 && (
        <div
          className="file-tree-batch-bar"
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 6,
            padding: "4px 8px",
            borderBottom: "1px solid var(--border-subtle)",
            background: "var(--surface-soft)",
            fontSize: "var(--text-xs)",
          }}
        >
          <span style={{ color: "var(--text-secondary)", fontWeight: 500 }}>
            {tr("已选择 {count} 项", { count: selectedPaths.size })}
          </span>
          <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
            <button
              type="button"
              className="btn-ghost"
              onClick={() => void handleDeleteSelected()}
              style={{ display: "inline-flex", alignItems: "center", gap: 4, padding: "2px 6px", fontSize: "var(--text-xs)", color: "var(--state-danger)" }}
            >
              <Trash2 size={12} /><span>{tr("删除所选")}</span>
            </button>
            <button
              type="button"
              className="btn-ghost"
              onClick={() => { setSelectedPaths(new Set()); selectionAnchorRef.current = null; }}
              style={{ padding: "2px 6px", fontSize: "var(--text-xs)" }}
            >
              {tr("取消选择")}
            </button>
          </div>
        </div>
      )}
      {error && (isUntrustedWorkspaceError(error) ? (
        <WorkspaceTrustCard compact workspacePath={workingDirectory} onTrusted={() => void refresh()} />
      ) : (
        <div role="alert" style={{ padding: "8px 12px", fontSize: "var(--text-xs)", color: "var(--state-danger)", overflowWrap: "anywhere" }}>
          <div>{error}</div>
          <button type="button" onClick={() => void refresh()} disabled={loading} style={refreshBtn}>{tr("重试")}</button>
        </div>
      ))}
      <div
        ref={listRef}
        role="tree"
        onKeyDown={navigateTree}
        onFocusCapture={(event) => {
          const row = (event.target as HTMLElement).closest<HTMLElement>('[role="treeitem"]');
          if (row) { focusedTreePathRef.current = row.dataset.treePath!; syncTreeTabStops(); }
        }}
        aria-label={tr("文件资源管理器")}
        className={`file-tree-scroll${isListScrolling ? " is-scrolling" : ""}`}
        style={fileTreeListStyle}
        onDragOver={(event) => {
          const payload = readTreeDragPayload(event.dataTransfer);
          if (!payload || !workspaceRootsEqual(payload.workspaceRoot, workingDirectory)) return;
          if (!resolveDropOrPasteTarget(payload.path, payload.isDir, ".", workingDirectory, "move")) return;
          event.preventDefault();
          if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
        }}
        onDrop={(event) => {
          const payload = readTreeDragPayload(event.dataTransfer);
          clearActiveTreeDrag();
          if (!payload || !workspaceRootsEqual(payload.workspaceRoot, workingDirectory)) return;
          if (!resolveDropOrPasteTarget(payload.path, payload.isDir, ".", workingDirectory, "move")) return;
          event.preventDefault();
          handleMovePath(payload.path, payload.isDir, ".");
        }}
        onScroll={(event) => {
          setIsListScrolling(true);
          if (scrollFadeTimerRef.current !== null) window.clearTimeout(scrollFadeTimerRef.current);
          scrollFadeTimerRef.current = window.setTimeout(() => setIsListScrolling(false), 650);
          // localStorage writes are synchronous; persist at most once per
          // 200ms instead of on every scroll tick.
          scrollPersistValueRef.current = event.currentTarget.scrollTop;
          scrollPersistKeyRef.current = scrollKey;
          if (scrollPersistTimerRef.current === null) {
            scrollPersistTimerRef.current = window.setTimeout(() => {
              scrollPersistTimerRef.current = null;
              try {
                localStorage.setItem(scrollPersistKeyRef.current, String(scrollPersistValueRef.current));
              } catch { /* noop */ }
            }, 200);
          }
        }}
      >
      {!hasQuery && inlineCreate && (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 6,
            padding: "4px 10px",
            margin: "2px 7px",
            borderRadius: 6,
            background: "var(--surface-soft)",
            border: "1px solid var(--border-subtle)",
          }}
        >
          {inlineCreate.kind === "file" ? <FilePlus2 size={14} /> : <FolderPlus size={14} />}
          <input
            ref={inlineCreateInputRef}
            type="text"
            value={inlineCreateDraft}
            data-inline-create-input="true"
            aria-label={inlineCreate.kind === "file" ? tr("新建文件") : tr("新建文件夹")}
            placeholder={inlineCreate.kind === "file" ? "example.ts" : "new-folder"}
            onChange={(e) => setInlineCreateDraft(e.target.value)}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (isImeComposingEvent(e) || e.defaultPrevented) return;
              if (e.key === "Escape") {
                e.preventDefault();
                const returnPath = inlineCreateReturnFocusPathRef.current ?? focusedTreePathRef.current;
                inlineCreateReturnFocusPathRef.current = null;
                setInlineCreate(null);
                if (!hasActiveFocusTrap() && returnPath) {
                  const rows = Array.from(listRef.current?.querySelectorAll<HTMLElement>('[role="treeitem"]') ?? []);
                  const target = rows.find((row) => row.dataset.treePath === returnPath)
                    ?? rows.find((row) => isSameTreePath(row.dataset.treePath, returnPath, workingDirectory));
                  target?.focus();
                }
              } else if (e.key === "Enter") {
                e.preventDefault();
                void handleCommitInlineCreate();
              }
            }}
            onBlur={() => {
              if (!submittingCreateRef.current) setInlineCreate(null);
            }}
            style={{
              flex: 1,
              minWidth: 0,
              height: 22,
              padding: "0 6px",
              fontSize: "var(--text-sm)",
              lineHeight: "20px",
              fontFamily: "var(--font-ui)",
              color: "var(--text-primary)",
              background: "var(--surface-input)",
              border: "1px solid var(--accent-primary)",
              borderRadius: 4,
              outline: "none",
            }}
          />
        </div>
      )}
      {hasQuery ? (
        searchLoading ? (
          <div style={fileTreeEmptyStyle}>{tr("正在搜索工作区…")}</div>
        ) : searchError ? (
          isUntrustedWorkspaceError(searchError) ? (
            <WorkspaceTrustCard compact workspacePath={workingDirectory} onTrusted={() => setSearchVersion((version) => version + 1)} />
          ) : (
            <div role="alert" style={{ ...fileTreeEmptyStyle, color: "var(--state-danger)" }}>
              <div>{searchError}</div>
              <button type="button" onClick={() => setSearchVersion((version) => version + 1)} style={refreshBtn}>{tr("重试搜索")}</button>
            </div>
          )
        ) : searchResults.length > 0 ? (
          searchResults.map((result) => (
            <SearchResultRow
              key={result.path}
              result={result}
              gitMap={gitMap}
              activeEditorPath={activeEditorPath}
              workingDirectory={workingDirectory}
              onContextMenu={openContextMenu}
              onNavigate={onNavigate}
            />
          ))
        ) : (
          <div style={fileTreeEmptyStyle}>{tr("没有与“")}{query.trim()}{tr("”匹配的文件。")}</div>
        )
      ) : !rootSectionExpanded ? null : topEntries.length > 0 ? (
        topEntries.map(({ node, nestedChildren }) => (
          <TreeNode
            key={node.path}
            node={node}
            depth={0}
            gitMap={gitMap}
            folderGitMap={folderGitMap}
            diagnosticCounts={diagnosticCounts}
            activeAncestors={activeAncestors}
            loadingPaths={loadingPaths}
            expandedPaths={expandedPaths}
            query={query}
            workingDirectory={workingDirectory}
            activeEditorPath={activeEditorPath}
            density={density}
            onToggleExpanded={toggleExpanded}
            onContextMenu={openContextMenu}
            onNavigate={onNavigate}
            onMovePath={handleMovePath}
            cutPath={cutPath}
            compactFolders={compactFolders}
            fileNesting={fileNesting}
            nestedChildren={nestedChildren}
            selectedPaths={selectedPaths}
            onMultiSelect={handleMultiSelect}
            renamingPath={renamingPath}
            onStartInlineRename={startInlineRename}
            onCancelInlineRename={cancelInlineRename}
            onCommitInlineRename={handleCommitInlineRename}
          />
        ))
      ) : !hasQuery ? (
        <div style={fileTreeEmptyStyle}>
          {workingDirectory ? tr("工作区为空") : tr("打开一个工作区文件夹以浏览文件。")}
          {!workingDirectory && isDesktop() && (
            <button type="button" onClick={() => void openWorkspaceFolder()} style={openWorkspaceButtonStyle}>{tr("打开文件夹")}</button>
          )}
        </div>
      ) : null}
      {contextMenu && workspaceRootsEqual(contextMenu.workspaceRoot, workingDirectory) && (
        <FileContextMenu
          menu={contextMenu}
          workingDirectory={contextMenu.workspaceRoot}
          onRefresh={() => void refresh()}
          onNavigate={onNavigate}
          onDeleteSelected={() => void handleDeleteSelected()}
          isDirPath={(path) => Boolean(findTreeNode(tree, path)?.is_dir)}
          onClose={() => setContextMenu(null)}
        />
      )}
      </div>
      {appMode === "code" && (
        <ExplorerBottomViewPanes
          workingDirectory={workingDirectory}
          activeEditorPath={activeEditorPath}
          onNavigate={onNavigate}
        />
      )}
    </>,
  );
};

interface ExplorerTimelineSnapshot {
  id: string;
  timestamp: string;
  size_bytes: number;
  source: string;
}

const ExplorerBottomViewPanes = ({
  workingDirectory,
  activeEditorPath,
  onNavigate,
}: {
  workingDirectory: string;
  activeEditorPath: string | null;
  onNavigate?: () => void;
}) => {
  const { locale, t: tr } = useI18n();
  const isEn = locale === "en-US";
  const editorSnapshot = useWorkbenchStatusStore((s) => s.editorSnapshot);
  const [outlineOpen, setOutlineOpen] = useState(false);
  const [timelineOpen, setTimelineOpen] = useState(false);
  const [timelineLoading, setTimelineLoading] = useState(false);
  const [timelineSnapshots, setTimelineSnapshots] = useState<ExplorerTimelineSnapshot[]>([]);
  const [timelineError, setTimelineError] = useState("");

  const symbols = useMemo(
    () => (activeEditorPath && editorSnapshot?.outlineSymbols ? editorSnapshot.outlineSymbols : []),
    [activeEditorPath, editorSnapshot?.outlineSymbols],
  );

  useEffect(() => {
    if (!timelineOpen || !workingDirectory || !activeEditorPath) {
      if (!activeEditorPath) {
        setTimelineSnapshots([]);
        setTimelineError("");
      }
      return;
    }
    const controller = new AbortController();
    setTimelineLoading(true);
    setTimelineError("");
    const relPath = workspaceRequestPath(activeEditorPath, workingDirectory);
    const url = new URL("/api/workspace/timeline", apiBase());
    url.searchParams.set("workspace_root", workingDirectory);
    url.searchParams.set("path", relPath);
    appendWorkspaceOwner(url, workspaceRequestOwner());
    void fetchWithTimeout(url, { signal: controller.signal, headers: authHeaders() })
      .then(async (response) => {
        if (!response.ok) throw new Error(response.statusText || "Failed");
        return response.json() as Promise<{ snapshots?: ExplorerTimelineSnapshot[] }>;
      })
      .then((payload) => {
        if (!controller.signal.aborted) {
          setTimelineSnapshots(Array.isArray(payload.snapshots) ? payload.snapshots : []);
        }
      })
      .catch((reason) => {
        if (!controller.signal.aborted) {
          setTimelineSnapshots([]);
          setTimelineError(reason instanceof Error ? reason.message : String(reason));
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setTimelineLoading(false);
      });
    return () => controller.abort();
  }, [timelineOpen, workingDirectory, activeEditorPath]);

  const formatTimelineDate = (ts: string) => {
    const parsed = Date.parse(ts);
    if (Number.isNaN(parsed)) return ts;
    return new Date(parsed).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  };

  return (
    <div className="file-tree-bottom-panes" data-testid="explorer-bottom-viewpanes">
      <section className="file-tree-viewpane" aria-label={isEn ? "Outline" : "大纲"}>
        <button
          type="button"
          className="file-tree-viewpane-header"
          aria-expanded={outlineOpen}
          onClick={() => setOutlineOpen((prev) => !prev)}
        >
          <span className="file-tree-section-chevron" data-expanded={outlineOpen ? "true" : "false"} aria-hidden="true">
            <ChevronRight size={12} />
          </span>
          <span>{isEn ? "Outline" : "大纲"}</span>
          {symbols.length > 0 && <span className="file-tree-viewpane-count">{symbols.length}</span>}
        </button>
        {outlineOpen && (
          <div className="file-tree-viewpane-body" role="list">
            {!activeEditorPath ? (
              <div className="file-tree-viewpane-empty">{isEn ? "No active editor" : "未打开活动编辑器"}</div>
            ) : symbols.length === 0 ? (
              <div className="file-tree-viewpane-empty">{isEn ? "No symbols found" : "当前文件没有符号大纲"}</div>
            ) : (
              symbols.map((symbol, index) => (
                <button
                  key={`${symbol.name}:${symbol.line}:${index}`}
                  type="button"
                  role="listitem"
                  className="file-tree-viewpane-row"
                  style={{ paddingLeft: 10 + symbol.depth * 10 }}
                  title={symbol.detail ? `${symbol.name} — ${symbol.detail} (:${symbol.line})` : `${symbol.name} (:${symbol.line})`}
                  onClick={() => {
                    useAppStore.getState().openEditorFile(activeEditorPath, undefined, {
                      line: symbol.line,
                      column: symbol.column,
                      exact: true,
                    });
                    onNavigate?.();
                  }}
                >
                  <span className="file-tree-viewpane-symbol-icon" aria-hidden="true">
                    <SymbolKindIcon kind={symbol.kind} size={13} />
                  </span>
                  <span className="file-tree-viewpane-name">{symbol.name}</span>
                  {symbol.detail && (
                    <span className="file-tree-viewpane-container">{symbol.detail}</span>
                  )}
                  <span className="file-tree-viewpane-meta">:{symbol.line}</span>
                </button>
              ))
            )}
          </div>
        )}
      </section>

      <section className="file-tree-viewpane" aria-label={isEn ? "Timeline" : "时间线"}>
        <button
          type="button"
          className="file-tree-viewpane-header"
          aria-expanded={timelineOpen}
          onClick={() => setTimelineOpen((prev) => !prev)}
        >
          <span className="file-tree-section-chevron" data-expanded={timelineOpen ? "true" : "false"} aria-hidden="true">
            <ChevronRight size={12} />
          </span>
          <span>{isEn ? "Timeline" : "时间线"}</span>
          {timelineSnapshots.length > 0 && <span className="file-tree-viewpane-count">{timelineSnapshots.length}</span>}
        </button>
        {timelineOpen && (
          <div className="file-tree-viewpane-body" role="list">
            {!activeEditorPath ? (
              <div className="file-tree-viewpane-empty">{isEn ? "No active editor" : "未打开活动编辑器"}</div>
            ) : timelineLoading ? (
              <div className="file-tree-viewpane-empty">{tr("正在加载…")}</div>
            ) : timelineError ? (
              <div className="file-tree-viewpane-empty">{timelineError}</div>
            ) : timelineSnapshots.length === 0 ? (
              <div className="file-tree-viewpane-empty">
                {isEn ? "No local history snapshots yet" : "暂无本地历史快照"}
              </div>
            ) : (
              timelineSnapshots.map((snap) => (
                <button
                  key={snap.id}
                  type="button"
                  role="listitem"
                  className="file-tree-viewpane-row"
                  title={`${snap.timestamp} · ${formatBytes(snap.size_bytes)}`}
                  onClick={() => {
                    editorSnapshot?.onOpenTimeline?.();
                    onNavigate?.();
                  }}
                >
                  <span className="file-tree-viewpane-name">
                    {snap.source === "before_save" ? tr("保存前") : tr("保存")} · {formatTimelineDate(snap.timestamp)}
                  </span>
                  <span className="file-tree-viewpane-meta">{formatBytes(snap.size_bytes)}</span>
                </button>
              ))
            )}
          </div>
        )}
      </section>
    </div>
  );
};
