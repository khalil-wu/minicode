import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, KeyboardEvent, PointerEvent as ReactPointerEvent } from "react";
import { createPortal } from "react-dom";
import { animate, motion, useMotionValue, useTransform } from "motion/react";
import { ChevronRight, ListFilter, MessageCircle, Search } from "../../lib/icons";
import { chatFileIcon } from "../../lib/chat-file-icons";
import { useI18n } from "../../i18n";
import { useAppStore } from "../../stores";
import type { WorkspaceFileOwner } from "../../stores/types";
import { workspaceRootsEqual } from "../../lib/workspace-path";
import { listWorkspaceTree, searchWorkspaceFiles, type WorkspaceTreeNode } from "../../protocol/workspace";
import { fileWorkspaceRequestOwner, readFileWorkspaceOriginal, readFileWorkspaceTree, searchFileWorkspace, workspaceFileAbsolutePath } from "../../protocol/file-workspace";
import { workspaceRequestOwner } from "../../protocol/workspace-owner";
import { rankChangedFilePaths } from "./changes-file-matcher";
import { buildChangedFilesTree, type ChangesFileEntry, type TreeNode } from "./changed-files-tree";
import { isImeComposingEvent } from "../../hooks/useFocusTrap";
import { ContextMenu, type ContextMenuItem } from "../../components/ContextMenu";
import { FileOpenTargetIcon } from "../../components/FileOpenTargetIcon";
import { useDesktopPreferences } from "../../hooks/useDesktopPreferences";
import { useDesktopPreferenceTargets } from "../../hooks/useDesktopPreferenceTargets";
import { desktop, type FileOpenTargetId } from "../../desktop/runtime";
import { isNativeExternalFile, preferredFileTargetForWorkspace } from "../../lib/open-preferred-target";
import { copyText } from "../../lib/clipboard";
import { saveBlobFile } from "../../lib/save-blob";
import { uploadComposerFiles } from "../../composer/uploads";
import { pushToast } from "../../overlays/ToastContainer";
import { openWorkspaceSourceFile } from "../../workspace/open-workspace-folder";
import "./ChangesFileNavigation.css";

export { buildChangedFilesTree } from "./changed-files-tree";
export type { ChangesFileEntry } from "./changed-files-tree";

export interface ChangesFileJumpProps {
  anchor: HTMLElement;
  entries: readonly ChangesFileEntry[];
  activePath?: string | null;
  onSelect: (path: string) => void;
  onClose: () => void;
}

export interface ChangedFilesTreeProps {
  open: boolean;
  entries: readonly ChangesFileEntry[];
  activePath?: string | null;
  parentWidth: number;
  onSelect: (path: string) => void;
  onClose: () => void;
  workspaceRoot?: string;
  fileOwner?: WorkspaceFileOwner;
  refreshVersion?: number | string;
  onOpenWorkspaceFile?: (path: string) => void;
  filterGeneratedFiles?: boolean;
  onToggleFilterGeneratedFiles?: () => void;
  generatedHiddenCount?: number;
}

const pathParts = (path: string) => {
  const normalized = path.replaceAll("\\", "/");
  const index = normalized.lastIndexOf("/");
  return { fileName: normalized.slice(index + 1), parent: index < 0 ? "" : normalized.slice(0, index) };
};

export function ChangesFileJump({ anchor, entries, onSelect, onClose }: ChangesFileJumpProps) {
  const { t } = useI18n();
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const closing = useRef(false);
  const [query, setQuery] = useState("");
  const [highlightedPath, setHighlightedPath] = useState<string | null>(null);
  const [placement, setPlacement] = useState<CSSProperties>({});
  const paths = useMemo(() => rankChangedFilePaths(entries.map(entry => entry.path), query), [entries, query]);
  const selected = paths.includes(highlightedPath ?? "") ? highlightedPath : paths[0];
  const label = t("跳转到文件");
  const dismiss = (restoreFocus = false) => {
    if (closing.current) return;
    closing.current = true;
    onClose();
    if (restoreFocus) anchor.focus({ preventScroll: true });
  };

  useLayoutEffect(() => {
    const place = () => {
      const rect = anchor.getBoundingClientRect();
      const menu = popup.current!;
      const width = Math.min(menu.getBoundingClientRect().width, window.innerWidth - 16);
      const below = window.innerHeight - rect.bottom - 7;
      const above = rect.top - 7;
      const flip = below < menu.scrollHeight && above > below;
      const next = { left: Math.max(6, Math.min(rect.right - width, window.innerWidth - width - 6)),
        top: flip ? undefined : rect.bottom + 1,
        bottom: flip ? window.innerHeight - rect.top + 1 : undefined,
        maxHeight: Math.max(0, Math.min(250, flip ? above : below, window.innerHeight - 16)) };
      setPlacement(previous => previous.left === next.left && previous.top === next.top
        && previous.bottom === next.bottom && previous.maxHeight === next.maxHeight ? previous : next);
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(anchor);
    observer.observe(popup.current!);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => { observer.disconnect(); window.removeEventListener("resize", place); window.removeEventListener("scroll", place, true); };
  }, [anchor]);

  useEffect(() => {
    input.current!.focus({ preventScroll: true });
    const closeOutside = (event: PointerEvent) => {
      const path = event.composedPath();
      if (!path.includes(popup.current!) && !path.includes(anchor)) dismiss();
    };
    document.addEventListener("pointerdown", closeOutside);
    return () => {
      document.removeEventListener("pointerdown", closeOutside);
    };
  }, [anchor, onClose]);

  useEffect(() => {
    if (selected) popup.current?.querySelector<HTMLElement>(`[data-selected="true"]`)?.scrollIntoView({ block: "nearest" });
  }, [selected]);

  const choose = (path: string) => {
    onSelect(path);
    dismiss(true);
  };
  const keyDown = (event: KeyboardEvent) => {
    if (isImeComposingEvent(event)) {
      if (event.key === "Escape") event.stopPropagation();
      return;
    }
    if (event.key === "Escape" && !event.defaultPrevented) {
      event.preventDefault(); event.stopPropagation(); dismiss(true); return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      if (selected) choose(selected);
      return;
    }
    const down = event.key === "ArrowDown" || event.ctrlKey && ["j", "n"].includes(event.key);
    const up = event.key === "ArrowUp" || event.ctrlKey && ["k", "p"].includes(event.key);
    if (!(down || up || event.key === "Home" || event.key === "End") || paths.length === 0) return;
    event.preventDefault();
    const index = paths.indexOf(selected!);
    const next = event.key === "Home" || event.metaKey && up ? 0 : event.key === "End" || event.metaKey && down ? paths.length - 1
      : Math.max(0, Math.min(paths.length - 1, index + (down ? 1 : -1)));
    setHighlightedPath(paths[next]);
  };

  return createPortal(
    <div ref={popup} className="mc-changes-file-jump" role="dialog" aria-label={label} style={placement} onKeyDown={keyDown}
      onBlur={event => {
        const next = event.relatedTarget as Node | null;
        if (!event.currentTarget.contains(next) && next !== anchor && !anchor.contains(next)) dismiss();
      }}>
      <div className="mc-changes-file-search">
        <Search size={12} aria-hidden="true" />
        <input ref={input} aria-label={label} placeholder={label} role="combobox" aria-expanded="true"
          aria-autocomplete="list"
          aria-controls={id} aria-activedescendant={selected ? `${id}-${encodeURIComponent(selected)}` : undefined}
          autoComplete="off" spellCheck={false} value={query} onChange={event => {
            setQuery(event.target.value); setHighlightedPath(null);
          }} />
      </div>
      <div id={id} className="mc-changes-file-jump-list" role="listbox" aria-label={label}>
        {paths.length === 0 ? <div className="mc-changes-file-empty">{t("无匹配文件")}</div>
          : paths.map(path => {
            const { fileName, parent } = pathParts(path);
            return <button key={path} id={`${id}-${encodeURIComponent(path)}`} type="button" role="option" tabIndex={-1}
              aria-label={path} aria-selected={selected === path} data-selected={selected === path}
              onMouseMove={() => setHighlightedPath(path)} onMouseDown={event => event.preventDefault()} onClick={() => choose(path)}>
              <span className="mc-changes-file-jump-name">{fileName}</span>
              {parent && <span className="mc-changes-file-jump-parent">{parent}</span>}
            </button>;
          })}
      </div>
    </div>, document.body,
  );
}

type VisibleRow = { node: TreeNode; depth: number; parent?: string };

function visibleTreeRows(nodes: TreeNode[], collapsed: ReadonlySet<string>, depth = 1, parent?: string): VisibleRow[] {
  return nodes.flatMap(node => [{ node, depth, parent }, ...(node.kind === "directory" && !collapsed.has(node.key)
    ? visibleTreeRows(node.children, collapsed, depth + 1, node.key) : [])]);
}

function FileCounts({ entry }: { entry: ChangesFileEntry }) {
  const { locale } = useI18n();
  const commentLabel = locale === "en-US"
    ? `${entry.commentCount} ${entry.commentCount === 1 ? "comment" : "comments"}`
    : `${entry.commentCount} 条评论`;
  return <span className="mc-changes-file-counts">
    {entry.commentCount !== undefined && entry.commentCount > 0 && <span className="mc-changes-file-comments"
      aria-label={commentLabel}><MessageCircle size={12} aria-hidden="true" /><span>{entry.commentCount}</span></span>}
    {entry.additions != null && entry.additions > 0 && <span className="mc-changes-file-added">+{entry.additions}</span>}
    {entry.deletions != null && entry.deletions > 0 && <span className="mc-changes-file-deleted">-{entry.deletions}</span>}
  </span>;
}

const MIN_TREE_WIDTH = 200;
const DEFAULT_TREE_WIDTH = 250;
const MAX_TREE_RATIO = .6;
const TREE_CLOSE_THRESHOLD = MIN_TREE_WIDTH * .5;
const TREE_TRANSITION = { type: "spring" as const, duration: .5, bounce: .1 };

interface WorkspaceDirEntry {
  name: string;
  path: string;
  isDir: boolean;
  hasChildren?: boolean;
}

interface DirectoryCacheEntry {
  entries: WorkspaceDirEntry[];
  loading: boolean;
  error: string;
  loaded: boolean;
}

type RenderTreeRow =
  | { kind: "treeitem"; row: VisibleRow; expanded?: boolean }
  | { kind: "status"; key: string; dirPath: string; depth: number; status: "loading" | "error"; message: string };

const normalizeWorkspaceRelPath = (raw: string): string => {
  const normalized = raw.replaceAll("\\", "/").trim().replace(/^\.\//, "").replace(/^\/+|\/+$/g, "");
  return normalized === "." ? "" : normalized;
};

const dirRowKey = (dirPath: string): string => (dirPath ? `${dirPath}/` : "");
const dirPathFromRowKey = (key: string): string => normalizeWorkspaceRelPath(key);

const isAbortFailure = (error: unknown): boolean => (
  Boolean(error && typeof error === "object" && (error as { name?: string }).name === "AbortError")
);

function normalizeDirectoryChildNodes(nodes: readonly WorkspaceTreeNode[], parentDir: string): {
  direct: WorkspaceDirEntry[];
  preloaded: Record<string, WorkspaceDirEntry[]>;
} {
  const direct: WorkspaceDirEntry[] = [];
  const preloaded: Record<string, WorkspaceDirEntry[]> = {};
  const seen = new Set<string>();
  for (const node of nodes) {
    const rawPath = node.path ? normalizeWorkspaceRelPath(node.path) : "";
    const resolvedPath = rawPath || (parentDir ? `${parentDir}/${node.name}` : node.name);
    if (!resolvedPath || seen.has(resolvedPath)) continue;
    seen.add(resolvedPath);
    const name = node.name || resolvedPath.split("/").pop() || resolvedPath;
    direct.push({
      name,
      path: resolvedPath,
      isDir: Boolean(node.is_dir),
      hasChildren: node.is_dir ? (node.has_children ?? Boolean(node.children?.length)) : false,
    });
    if (node.is_dir && Array.isArray(node.children) && node.children.length > 0) {
      const nested = normalizeDirectoryChildNodes(node.children, resolvedPath);
      preloaded[resolvedPath] = nested.direct;
      Object.assign(preloaded, nested.preloaded);
    }
  }
  return { direct, preloaded };
}

function collectLoadedFilePaths(cache: Record<string, DirectoryCacheEntry>): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const entry of Object.values(cache)) {
    for (const item of entry.entries) {
      if (!item.isDir && item.path && !seen.has(item.path)) {
        seen.add(item.path);
        result.push(item.path);
      }
    }
  }
  return result;
}

export function ChangedFilesTree({
  open,
  entries,
  activePath,
  parentWidth,
  onSelect,
  onClose,
  workspaceRoot,
  fileOwner,
  refreshVersion,
  onOpenWorkspaceFile,
  filterGeneratedFiles,
  onToggleFilterGeneratedFiles,
  generatedHiddenCount = 0,
}: ChangedFilesTreeProps) {
  const { t, locale, formatMessage } = useI18n();
  const isEn = locale === "en-US";
  const { preferences } = useDesktopPreferences();
  const [menu, setMenu] = useState<{ x: number; y: number; path: string; isDir: boolean } | null>(null);
  const { targets: openTargets } = useDesktopPreferenceTargets(Boolean(menu));
  const pane = useRef<HTMLElement>(null);
  const tree = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState("");
  const [treeMode, setTreeMode] = useState<"changed" | "all">("changed");
  const fileTreeVersion = useAppStore(state => state.fileTreeVersion);
  const [dirCache, setDirCache] = useState<Record<string, DirectoryCacheEntry>>({});
  const [expandedAllDirs, setExpandedAllDirs] = useState<ReadonlySet<string>>(new Set());
  const [searchResultPaths, setSearchResultPaths] = useState<string[]>([]);
  const dirCacheRef = useRef(dirCache);
  dirCacheRef.current = dirCache;
  const expandedAllDirsRef = useRef(expandedAllDirs);
  expandedAllDirsRef.current = expandedAllDirs;
  const dirControllersRef = useRef<Map<string, AbortController>>(new Map());
  const loadGenerationRef = useRef(0);
  const lastScopeKeyRef = useRef("");
  const lastRefreshKeyRef = useRef("");
  const [width, setWidth] = useState(DEFAULT_TREE_WIDTH);
  const [resizing, setResizing] = useState(false);
  const [mounted, setMounted] = useState(open);
  const reducedMotion = useAppStore(state => state.reducedMotion);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const [focusedKey, setFocusedKey] = useState<string | null>(null);
  const resize = useRef<{ x: number; width: number; stop: () => void } | null>(null);
  const renderTree = mounted || open;
  const effectiveTreeMode = workspaceRoot ? treeMode : "changed";

  const scopeIdentityKey = useMemo(
    () => JSON.stringify([
      workspaceRoot ?? "",
      fileOwner?.scopeId ?? "",
      fileOwner?.conversationId ?? "",
      fileOwner?.environmentId ?? "",
      fileOwner?.executionCwd ?? "",
      fileOwner?.browserRoot ?? "",
    ]),
    [
      workspaceRoot,
      fileOwner?.scopeId,
      fileOwner?.conversationId,
      fileOwner?.environmentId,
      fileOwner?.executionCwd,
      fileOwner?.browserRoot,
    ],
  );
  const effectiveRefreshKey = `${refreshVersion ?? ""}:${fileTreeVersion}`;

  useEffect(() => { setMenu(null); }, [scopeIdentityKey]);

  const abortAllDirectoryLoads = useCallback(() => {
    for (const controller of dirControllersRef.current.values()) {
      controller.abort();
    }
    dirControllersRef.current.clear();
  }, []);

  const abortDirectorySubtreeLoads = useCallback((dirPath: string) => {
    const prefix = dirPath ? `${dirPath}/` : "";
    for (const [key, controller] of dirControllersRef.current.entries()) {
      if (key === dirPath || (prefix && key.startsWith(prefix))) {
        controller.abort();
        dirControllersRef.current.delete(key);
      }
    }
  }, []);

  const resolveRequestOwner = useCallback(() => {
    if (fileOwner?.conversationId) {
      try {
        return fileWorkspaceRequestOwner(fileOwner) ?? undefined;
      } catch {
        return workspaceRequestOwner();
      }
    }
    return workspaceRequestOwner();
  }, [fileOwner]);

  const useBrowserTreeEndpoint = Boolean(
    fileOwner?.conversationId
    && fileOwner.browserRoot
    && fileOwner.executionCwd
    && !workspaceRootsEqual(fileOwner.browserRoot, fileOwner.executionCwd),
  );

  const loadDirectory = useCallback((rawDirPath: string, options?: { force?: boolean }) => {
    if (!workspaceRoot) return;
    const dirPath = normalizeWorkspaceRelPath(rawDirPath);
    const existing = dirCacheRef.current[dirPath];
    if (!options?.force && existing?.loaded && !existing.error) return;
    if (!options?.force && existing?.loading && dirControllersRef.current.has(dirPath)) return;

    dirControllersRef.current.get(dirPath)?.abort();
    const controller = new AbortController();
    dirControllersRef.current.set(dirPath, controller);
    const generation = loadGenerationRef.current;
    const requestPath = dirPath || ".";

    setDirCache((previous) => {
      const current = previous[dirPath];
      return {
        ...previous,
        [dirPath]: {
          entries: current?.entries ?? [],
          loaded: current?.loaded ?? false,
          loading: true,
          error: "",
        },
      };
    });

    const fetchPromise = useBrowserTreeEndpoint && fileOwner
      ? readFileWorkspaceTree(fileOwner, requestPath, controller.signal).then((payload) => {
        const rawEntries = Array.isArray(payload.entries) ? payload.entries : [];
        const nodes: WorkspaceTreeNode[] = rawEntries.map((entry) => ({
          name: entry.name,
          path: entry.path,
          is_dir: Boolean(entry.is_dir),
          has_children: Boolean(entry.has_children),
        }));
        return { name: dirPath || ".", path: requestPath, is_dir: true, children: nodes } as WorkspaceTreeNode;
      })
      : listWorkspaceTree(workspaceRoot, requestPath, resolveRequestOwner(), controller.signal);

    void fetchPromise
      .then((node) => {
        if (controller.signal.aborted || generation !== loadGenerationRef.current) return;
        const childNodes = node
          ? (node.is_dir && Array.isArray(node.children) ? node.children : [node])
          : [];
        const { direct, preloaded } = normalizeDirectoryChildNodes(childNodes, dirPath);
        setDirCache((previous) => {
          const next: Record<string, DirectoryCacheEntry> = {
            ...previous,
            [dirPath]: {
              entries: direct,
              loaded: true,
              loading: false,
              error: "",
            },
          };
          for (const [subPath, subEntries] of Object.entries(preloaded)) {
            next[subPath] = {
              entries: subEntries,
              loaded: true,
              loading: false,
              error: "",
            };
          }
          return next;
        });
      })
      .catch((error) => {
        if (controller.signal.aborted || generation !== loadGenerationRef.current || isAbortFailure(error)) return;
        const message = error instanceof Error
          ? error.message
          : (isEn ? "Failed to load workspace files" : "无法加载工作区文件");
        const isNotFound = dirPath !== "" && /\b404\b|not found/i.test(message);
        if (isNotFound) {
          setExpandedAllDirs((previous) => {
            if (!previous.has(dirPath)) return previous;
            const next = new Set(previous);
            next.delete(dirPath);
            return next;
          });
          setDirCache((previous) => {
            const next = { ...previous };
            delete next[dirPath];
            return next;
          });
          return;
        }
        setDirCache((previous) => ({
          ...previous,
          [dirPath]: {
            entries: previous[dirPath]?.entries ?? [],
            loaded: false,
            loading: false,
            error: message,
          },
        }));
      })
      .finally(() => {
        if (dirControllersRef.current.get(dirPath) === controller) {
          dirControllersRef.current.delete(dirPath);
        }
      });
  }, [workspaceRoot, fileOwner, useBrowserTreeEndpoint, resolveRequestOwner, isEn]);

  useEffect(() => {
    if (!open || effectiveTreeMode !== "all" || !workspaceRoot) {
      loadGenerationRef.current += 1;
      abortAllDirectoryLoads();
      return;
    }
    const scopeChanged = lastScopeKeyRef.current !== scopeIdentityKey;
    const refreshChanged = lastRefreshKeyRef.current !== effectiveRefreshKey;
    if (scopeChanged) {
      loadGenerationRef.current += 1;
      abortAllDirectoryLoads();
      lastScopeKeyRef.current = scopeIdentityKey;
      lastRefreshKeyRef.current = effectiveRefreshKey;
      dirCacheRef.current = {};
      expandedAllDirsRef.current = new Set();
      setDirCache({});
      setExpandedAllDirs(new Set());
      setSearchResultPaths([]);
      loadDirectory("", { force: true });
      return;
    }
    if (refreshChanged) {
      loadGenerationRef.current += 1;
      abortAllDirectoryLoads();
      lastRefreshKeyRef.current = effectiveRefreshKey;
      loadDirectory("", { force: true });
      for (const expandedDir of expandedAllDirsRef.current) {
        loadDirectory(expandedDir, { force: true });
      }
      return;
    }
    if (!dirCacheRef.current[""]?.loaded && !dirCacheRef.current[""]?.loading) {
      loadDirectory("");
    }
  }, [open, effectiveTreeMode, workspaceRoot, scopeIdentityKey, effectiveRefreshKey, abortAllDirectoryLoads, loadDirectory]);

  useEffect(() => () => {
    loadGenerationRef.current += 1;
    abortAllDirectoryLoads();
  }, [abortAllDirectoryLoads]);

  const isFiltering = query.trim().length > 0;

  useEffect(() => {
    if (!open || effectiveTreeMode !== "all" || !workspaceRoot || !isFiltering) {
      setSearchResultPaths([]);
      return;
    }
    const trimmed = query.trim();
    const controller = new AbortController();
    const request = useBrowserTreeEndpoint && fileOwner
      ? searchFileWorkspace(fileOwner, trimmed, controller.signal).then((payload) =>
        (Array.isArray(payload.results) ? payload.results : [])
          .filter((item) => !item.is_dir)
          .map((item) => normalizeWorkspaceRelPath(item.path))
          .filter(Boolean))
      : searchWorkspaceFiles(workspaceRoot, trimmed, 100, "file", resolveRequestOwner(), controller.signal).then((results) =>
        (Array.isArray(results) ? results : [])
          .filter((item) => item.kind !== "folder")
          .map((item) => normalizeWorkspaceRelPath(item.path))
          .filter(Boolean));
    void request
      .then((paths) => {
        if (!controller.signal.aborted) setSearchResultPaths(paths);
      })
      .catch(() => {
        if (!controller.signal.aborted) setSearchResultPaths([]);
      });
    return () => { controller.abort(); };
  }, [open, effectiveTreeMode, workspaceRoot, isFiltering, query, useBrowserTreeEndpoint, fileOwner, resolveRequestOwner]);

  const entryByPath = useMemo(() => {
    const map = new Map<string, ChangesFileEntry>();
    if (!renderTree) return map;
    for (const entry of entries) map.set(normalizeWorkspaceRelPath(entry.path), entry);
    return map;
  }, [renderTree, entries]);

  const effectiveEntries = useMemo<readonly ChangesFileEntry[]>(() => {
    if (effectiveTreeMode !== "all") return entries;
    const seen = new Set<string>();
    const combined: ChangesFileEntry[] = [];
    const loadedPaths = collectLoadedFilePaths(dirCache);
    for (const path of [...loadedPaths, ...searchResultPaths]) {
      const normalized = normalizeWorkspaceRelPath(path);
      if (!normalized || seen.has(normalized)) continue;
      seen.add(normalized);
      combined.push(entryByPath.get(normalized) ?? { path: normalized });
    }
    for (const entry of entries) {
      const normalized = normalizeWorkspaceRelPath(entry.path);
      if (normalized && !seen.has(normalized)) {
        seen.add(normalized);
        combined.push(entry);
      }
    }
    return combined;
  }, [effectiveTreeMode, entries, dirCache, searchResultPaths, entryByPath]);

  const effectiveCollapsed = useMemo<ReadonlySet<string>>(
    () => (isFiltering ? new Set<string>() : collapsed),
    [isFiltering, collapsed],
  );
  const useLazyWorkspaceHierarchy = effectiveTreeMode === "all" && !isFiltering;
  const rankedPaths = useMemo(
    () => (renderTree && !useLazyWorkspaceHierarchy ? rankChangedFilePaths(effectiveEntries.map(entry => entry.path), query) : []),
    [renderTree, useLazyWorkspaceHierarchy, effectiveEntries, query],
  );
  const matchingPaths = useMemo(() => new Set(rankedPaths), [rankedPaths]);
  const nodes = useMemo(
    () => (renderTree && !useLazyWorkspaceHierarchy ? buildChangedFilesTree(effectiveEntries, rankedPaths) : []),
    [renderTree, useLazyWorkspaceHierarchy, effectiveEntries, rankedPaths],
  );

  const renderRows = useMemo<RenderTreeRow[]>(() => {
    if (!renderTree) return [];
    if (!useLazyWorkspaceHierarchy) {
      return visibleTreeRows(nodes, effectiveCollapsed).map((row) => ({
        kind: "treeitem" as const,
        row,
        expanded: row.node.kind === "directory" ? !effectiveCollapsed.has(row.node.key) : undefined,
      }));
    }

    const changedRelPaths = entries.map((entry) => ({
      normalized: normalizeWorkspaceRelPath(entry.path),
      entry,
    })).filter((item) => Boolean(item.normalized));

    const buildLevel = (dirPath: string, depth: number, parentKey?: string): RenderTreeRow[] => {
      const cached = dirCache[dirPath];
      const byPath = new Map<string, WorkspaceDirEntry>();
      for (const item of cached?.entries ?? []) {
        byPath.set(item.path, item);
      }
      const prefix = dirPath ? `${dirPath}/` : "";
      for (const { normalized } of changedRelPaths) {
        if (prefix && !normalized.startsWith(prefix)) continue;
        const rest = prefix ? normalized.slice(prefix.length) : normalized;
        if (!rest) continue;
        const slash = rest.indexOf("/");
        if (slash < 0) {
          if (!byPath.has(normalized)) {
            byPath.set(normalized, { name: rest, path: normalized, isDir: false });
          }
        } else {
          const dirSegment = rest.slice(0, slash);
          const childDirPath = prefix ? `${prefix}${dirSegment}` : dirSegment;
          if (!byPath.has(childDirPath)) {
            byPath.set(childDirPath, { name: dirSegment, path: childDirPath, isDir: true, hasChildren: true });
          }
        }
      }

      const sorted = Array.from(byPath.values()).sort((left, right) => {
        if (left.isDir !== right.isDir) return left.isDir ? -1 : 1;
        return left.name.localeCompare(right.name, undefined, { sensitivity: "base" });
      });

      const out: RenderTreeRow[] = [];
      for (const item of sorted) {
        if (item.isDir) {
          const key = dirRowKey(item.path);
          const isExpanded = expandedAllDirs.has(item.path);
          out.push({
            kind: "treeitem",
            row: {
              node: { kind: "directory", key, name: item.name, children: [] },
              depth,
              parent: parentKey,
            },
            expanded: isExpanded,
          });
          if (isExpanded) {
            const childState = dirCache[item.path];
            if (childState?.loading && !childState.loaded) {
              out.push({
                kind: "status",
                key: `${key}__loading`,
                dirPath: item.path,
                depth: depth + 1,
                status: "loading",
                message: isEn ? "Loading…" : "正在加载…",
              });
            } else if (childState?.error) {
              out.push({
                kind: "status",
                key: `${key}__error`,
                dirPath: item.path,
                depth: depth + 1,
                status: "error",
                message: childState.error,
              });
            } else {
              out.push(...buildLevel(item.path, depth + 1, key));
            }
          }
        } else {
          const changed = entryByPath.get(item.path);
          out.push({
            kind: "treeitem",
            row: {
              node: { kind: "file", key: item.path, name: item.name, entry: changed ?? { path: item.path } },
              depth,
              parent: parentKey,
            },
          });
        }
      }
      return out;
    };

    return buildLevel("", 1, undefined);
  }, [renderTree, useLazyWorkspaceHierarchy, nodes, effectiveCollapsed, dirCache, expandedAllDirs, entries, entryByPath, isEn]);

  const rows = useMemo(
    () => renderRows
      .filter((item): item is Extract<RenderTreeRow, { kind: "treeitem" }> => item.kind === "treeitem")
      .map((item) => item.row),
    [renderRows],
  );
  const selectedPath = useMemo(() => {
    if (!renderTree) return undefined;
    if (useLazyWorkspaceHierarchy) {
      const normalizedActive = activePath ? normalizeWorkspaceRelPath(activePath) : "";
      if (normalizedActive && rows.some((row) => row.node.kind === "file" && row.node.key === normalizedActive)) {
        return normalizedActive;
      }
      return rows.find((row) => row.node.kind === "file")?.node.key;
    }
    return matchingPaths.has(activePath ?? "")
      ? activePath
      : effectiveEntries.find(entry => matchingPaths.has(entry.path))?.path;
  }, [renderTree, useLazyWorkspaceHierarchy, activePath, rows, matchingPaths, effectiveEntries]);
  const focusKey = rows.some(row => row.node.key === focusedKey) ? focusedKey
    : rows.some(row => row.node.key === selectedPath) ? selectedPath : rows[0]?.node.key;
  const boundedWidth = Math.min(Math.max(width, MIN_TREE_WIDTH), Math.max(MIN_TREE_WIDTH, parentWidth * MAX_TREE_RATIO));
  const progress = useMotionValue(open ? 1 : 0);
  const size = useMotionValue(boundedWidth);
  const animatedWidth = useTransform([progress, size], ([amount, pixels]) => Math.max(0, Math.min(1, amount as number)) * (pixels as number));

  useLayoutEffect(() => { size.set(boundedWidth); }, [boundedWidth, size]);
  useLayoutEffect(() => { if (mounted || open) pane.current!.inert = !open; }, [mounted, open]);
  useEffect(() => {
    if (reducedMotion) { progress.set(open ? 1 : 0); setMounted(open); return; }
    if (open) setMounted(true);
    const animation = animate(progress, open ? 1 : 0, { ...TREE_TRANSITION,
      onComplete: () => { if (progress.get() === 0) setMounted(false); } });
    return () => animation.stop();
  }, [open, progress, reducedMotion]);
  useEffect(() => () => resize.current?.stop(), []);
  useEffect(() => { if (!open) resize.current?.stop(); }, [open]);

  const isDirectoryExpanded = (key: string): boolean => (
    useLazyWorkspaceHierarchy
      ? expandedAllDirs.has(dirPathFromRowKey(key))
      : !effectiveCollapsed.has(key)
  );

  const toggle = (key: string, close?: boolean) => {
    if (useLazyWorkspaceHierarchy) {
      const dirPath = dirPathFromRowKey(key);
      const currentlyExpanded = expandedAllDirsRef.current.has(dirPath);
      const shouldClose = close ?? currentlyExpanded;
      if (shouldClose) {
        abortDirectorySubtreeLoads(dirPath);
        setDirCache((previous) => {
          const existing = previous[dirPath];
          if (!existing?.loading) return previous;
          return { ...previous, [dirPath]: { ...existing, loading: false } };
        });
        setExpandedAllDirs((current) => {
          if (!current.has(dirPath)) return current;
          const next = new Set(current);
          next.delete(dirPath);
          return next;
        });
      } else {
        setExpandedAllDirs((current) => {
          if (current.has(dirPath)) return current;
          const next = new Set(current);
          next.add(dirPath);
          return next;
        });
        loadDirectory(dirPath);
      }
      return;
    }
    setCollapsed(current => {
      const next = new Set(current);
      if (close ?? !next.has(key)) next.add(key); else next.delete(key);
      return next;
    });
  };
  const focusRow = (key: string) => {
    setFocusedKey(key);
    Array.from(tree.current!.querySelectorAll<HTMLButtonElement>("[role=treeitem]"))
      .find(row => row.dataset.key === key)?.focus({ preventScroll: true });
  };
  const rowKeyDown = (event: KeyboardEvent<HTMLButtonElement>, row: VisibleRow) => {
    const index = rows.indexOf(row);
    if (event.key === "ArrowDown" || event.key === "ArrowUp" || event.key === "Home" || event.key === "End") {
      event.preventDefault();
      const next = event.key === "Home" ? 0 : event.key === "End" ? rows.length - 1
        : Math.max(0, Math.min(rows.length - 1, index + (event.key === "ArrowDown" ? 1 : -1)));
      focusRow(rows[next].node.key);
    } else if (event.key === "ArrowRight" && row.node.kind === "directory") {
      event.preventDefault();
      if (!isDirectoryExpanded(row.node.key)) toggle(row.node.key, false);
      else if (rows[index + 1]?.parent === row.node.key) focusRow(rows[index + 1].node.key);
    } else if (event.key === "ArrowLeft") {
      event.preventDefault();
      if (row.node.kind === "directory" && isDirectoryExpanded(row.node.key)) toggle(row.node.key, true);
      else if (row.parent) focusRow(row.parent);
    }
  };
  const startResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    resize.current?.stop();
    const cursor = document.body.style.cursor, userSelect = document.body.style.userSelect;
    document.body.style.cursor = "col-resize"; document.body.style.userSelect = "none";
    setResizing(true);
    const stop = () => {
      window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", stop);
      window.removeEventListener("pointercancel", stop);
      document.body.style.cursor = cursor; document.body.style.userSelect = userSelect;
      resize.current = null; setResizing(false);
    };
    const move = (next: PointerEvent) => {
      const desired = boundedWidth + event.clientX - next.clientX;
      if (desired < TREE_CLOSE_THRESHOLD) {
        stop();
        onClose();
        return;
      }
      setWidth(Math.min(Math.max(desired, MIN_TREE_WIDTH), Math.max(MIN_TREE_WIDTH, parentWidth * MAX_TREE_RATIO)));
    };
    resize.current = { x: event.clientX, width: boundedWidth, stop };
    window.addEventListener("pointermove", move); window.addEventListener("pointerup", stop);
    window.addEventListener("pointercancel", stop);
  };
  const maxWidth = Math.max(MIN_TREE_WIDTH, parentWidth * MAX_TREE_RATIO);
  const separatorKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = event.shiftKey ? 40 : 16;
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      setWidth((current) => Math.min(maxWidth, Math.max(MIN_TREE_WIDTH, current + step)));
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      setWidth((current) => Math.min(maxWidth, Math.max(MIN_TREE_WIDTH, current - step)));
    } else if (event.key === "Home") {
      event.preventDefault();
      setWidth(MIN_TREE_WIDTH);
    } else if (event.key === "End") {
      event.preventDefault();
      setWidth(maxWidth);
    }
  };

  const menuRoot = fileOwner?.browserRoot ?? workspaceRoot ?? "";
  const menuOwner = fileOwner ?? { browserRoot: workspaceRoot ?? "" };
  const menuAbsolutePath = (path: string) => menuRoot ? workspaceFileAbsolutePath(menuOwner, path) : path;
  const openMenuInApp = (path: string) => {
    if (onOpenWorkspaceFile) onOpenWorkspaceFile(path);
    else if (menuRoot) openWorkspaceSourceFile(menuAbsolutePath(path), menuRoot);
    else onSelect(path);
  };
  const openMenuWithTarget = (path: string, targetId?: FileOpenTargetId) => {
    const preferred = preferences ? preferredFileTargetForWorkspace(preferences, menuRoot) : "minicode";
    const resolved = targetId ?? (preferred !== "minicode" && isNativeExternalFile(path) ? "system" : preferred);
    const api = desktop();
    if (!api || resolved === "minicode") {
      openMenuInApp(path);
      return;
    }
    void api.openPreferredPath(menuAbsolutePath(path), undefined, { workspaceRoot: menuRoot, ...(targetId ? { targetId } : {}) })
      .then(result => { if (result?.openInEditor) openMenuInApp(path); })
      .catch(reason => pushToast(reason instanceof Error ? reason.message : String(reason), "error"));
  };
  const runMenuBlobAction = async (path: string, action: "save" | "attach") => {
    if (!fileOwner) return;
    try {
      const blob = await readFileWorkspaceOriginal(fileOwner, path);
      const fileName = path.split(/[\\/]/).at(-1) || path;
      if (action === "attach") {
        uploadComposerFiles([new File([blob], fileName, { type: blob.type })]);
        return;
      }
      await saveBlobFile(blob, fileName);
    } catch (reason) {
      pushToast(reason instanceof Error ? reason.message : String(reason), "error");
    }
  };
  const buildMenuItems = (target: { path: string; isDir: boolean }): ContextMenuItem[] => {
    const items: ContextMenuItem[] = [];
    if (!target.isDir) {
      const targets = openTargets?.fileOpenTargets ?? [];
      const preferred = preferences ? preferredFileTargetForWorkspace(preferences, menuRoot) : "minicode";
      const effectiveTarget = preferred !== "minicode" && isNativeExternalFile(target.path) ? "system" : preferred;
      const primaryLabel = effectiveTarget === "system"
        ? t("默认应用")
        : targets.find(candidate => candidate.id === effectiveTarget)?.label ?? "MiniCode";
      const visibleTargets = targets.filter(candidate => isNativeExternalFile(target.path)
        ? candidate.id === "system" || candidate.kind === "fileManager" : !candidate.hidden);
      if (targets.length > 0) {
        items.push({
          id: "open-in-primary",
          label: formatMessage({ id: "codex.review.fileTree.contextMenu.openInTarget" }, { target: primaryLabel }),
          onClick: () => openMenuWithTarget(target.path),
        });
        if (visibleTargets.length > 0) {
          items.push({
            id: "open-with",
            label: formatMessage({ id: "codex.review.fileTree.contextMenu.openWith" }),
            submenu: visibleTargets.map(candidate => ({
              label: formatMessage({ id: "codex.review.fileTree.contextMenu.openWithTarget" }, { target: candidate.label }),
              icon: <FileOpenTargetIcon target={candidate} />,
              onClick: () => openMenuWithTarget(target.path, candidate.id),
            })),
          });
        }
        items.push({ label: "", separator: true });
      }
      if (fileOwner) {
        items.push({
          id: "save-as",
          label: formatMessage({ id: "markdown.fileReference.saveAs" }),
          onClick: () => void runMenuBlobAction(target.path, "save"),
        });
      }
    }
    items.push({
      id: "copy-path",
      label: formatMessage({ id: "codex.review.fileTree.contextMenu.copyPath" }),
      onClick: () => void copyText(menuAbsolutePath(target.path), t("路径")),
    });
    if (!target.isDir && fileOwner) {
      items.push({
        id: "add-to-chat",
        label: formatMessage({ id: "threadSidePanel.workspaceBrowser.addToChat" }),
        onClick: () => void runMenuBlobAction(target.path, "attach"),
      });
    }
    return items;
  };

  if (!mounted && !open) return null;
  return <motion.aside ref={pane} className="mc-changed-files-tree" aria-label={t("已更改文件")}
    aria-hidden={!open} data-open={open} data-resizing={resizing}
    style={{ width: animatedWidth, opacity: progress }}>
    <div className="mc-changed-files-tree-resize" role="separator" tabIndex={0} aria-label={t("调整文件树宽度")}
      aria-orientation="vertical" aria-valuemin={MIN_TREE_WIDTH} aria-valuemax={maxWidth}
      aria-valuenow={boundedWidth} onPointerDown={startResize} onKeyDown={separatorKeyDown} />
    <div className="mc-changed-files-tree-content">
      {workspaceRoot && (
        <div className="mc-changes-tree-mode-bar" role="tablist" aria-label={isEn ? "File tree mode" : "文件树模式"}>
          <button
            type="button"
            role="tab"
            aria-selected={effectiveTreeMode === "changed"}
            className="mc-changes-tree-mode-tab"
            data-active={effectiveTreeMode === "changed" ? "true" : undefined}
            onClick={() => setTreeMode("changed")}
          >
            {isEn ? "Changed files" : "已更改文件"}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={effectiveTreeMode === "all"}
            className="mc-changes-tree-mode-tab"
            data-active={effectiveTreeMode === "all" ? "true" : undefined}
            onClick={() => setTreeMode("all")}
          >
            {isEn ? "All files" : "全部文件"}
          </button>
        </div>
      )}
      <div className="mc-changes-file-search-row">
        <div className="mc-changes-file-search">
          <Search size={14} aria-hidden="true" />
          <input aria-label={t("筛选文件")} placeholder={t("筛选文件")}
            autoComplete="off" spellCheck={false} value={query} onChange={event => setQuery(event.target.value)} />
        </div>
        {onToggleFilterGeneratedFiles && (() => {
          const filterLabel = formatMessage({ id: "codex.review.fileTree.filterGeneratedFiles" });
          return (
            <button
              type="button"
              className={`mc-changes-tree-filter-btn${filterGeneratedFiles ? " is-active" : ""}`}
              aria-label={formatMessage({ id: "codex.review.fileTree.filters" })}
              aria-pressed={Boolean(filterGeneratedFiles)}
              title={filterGeneratedFiles && generatedHiddenCount > 0 ? `${filterLabel} (${generatedHiddenCount})` : filterLabel}
              onClick={onToggleFilterGeneratedFiles}
            >
              <ListFilter size={13} aria-hidden="true" />
            </button>
          );
        })()}
      </div>
      <div ref={tree} className="mc-changed-files-tree-rows" role="tree" aria-label={effectiveTreeMode === "all" ? (isEn ? "All files" : "全部文件") : t("已更改文件")}>
        {effectiveTreeMode === "all" && !isFiltering && dirCache[""]?.error && (
          <div className="mc-changes-file-empty" role="alert" data-dir-status="error" data-dir-path="">
            <span>{dirCache[""].error}</span>{" "}
            <button type="button" onClick={() => loadDirectory("", { force: true })}>{t("重试")}</button>
          </div>
        )}
        {effectiveTreeMode === "all" && !isFiltering && dirCache[""]?.loading && !dirCache[""]?.loaded ? (
          <div className="mc-changes-file-empty" role="status">{isEn ? "Loading files…" : "正在加载文件…"}</div>
        ) : renderRows.length === 0 ? (effectiveTreeMode === "all" && !isFiltering && dirCache[""]?.error ? null : <div className="mc-changes-file-empty">{t("无匹配文件")}</div>)
          : renderRows.map(item => {
            if (item.kind === "status") {
              return (
                <div
                  key={item.key}
                  className="mc-changes-file-empty"
                  role={item.status === "error" ? "alert" : "status"}
                  data-dir-status={item.status}
                  data-dir-path={item.dirPath}
                  style={{ paddingInlineStart: (item.depth - 1) * 14 + 16, paddingBlock: 4 }}
                >
                  <span>{item.message}</span>
                  {item.status === "error" && (
                    <>
                      {" "}
                      <button type="button" onClick={() => loadDirectory(item.dirPath, { force: true })}>
                        {t("重试")}
                      </button>
                    </>
                  )}
                </div>
              );
            }
            const { row } = item;
            const expanded = row.node.kind === "directory" ? Boolean(item.expanded) : undefined;
            return <button type="button" key={row.node.key} data-key={row.node.key} role="treeitem"
              aria-label={row.node.kind === "file" ? row.node.entry.path : row.node.name}
              aria-level={row.depth} aria-expanded={expanded}
              aria-selected={row.node.kind === "file" && row.node.entry.path === selectedPath}
              tabIndex={row.node.key === focusKey ? 0 : -1} style={{ paddingInlineStart: (row.depth - 1) * 14 + 4 }}
              onFocus={() => setFocusedKey(row.node.key)} onKeyDown={event => rowKeyDown(event, row)}
              onContextMenu={event => {
                event.preventDefault();
                event.stopPropagation();
                const menuPath = row.node.kind === "file" ? row.node.entry.path : row.node.key.replace(/\/+$/, "");
                if (!menuPath) return;
                setMenu({ x: event.clientX, y: event.clientY, path: menuPath, isDir: row.node.kind === "directory" });
              }}
              onClick={() => {
                if (row.node.kind === "directory") {
                  toggle(row.node.key);
                  return;
                }
                if (effectiveTreeMode === "all" && !entryByPath.has(normalizeWorkspaceRelPath(row.node.entry.path)) && onOpenWorkspaceFile) {
                  onOpenWorkspaceFile(row.node.entry.path);
                } else {
                  onSelect(row.node.entry.path);
                }
              }}>
              {row.node.kind === "directory"
                ? <ChevronRight size={12} className="mc-changes-directory-chevron" data-expanded={expanded} aria-hidden="true" />
                : <><span className="mc-changes-file-indent" />{chatFileIcon(row.node.name, { size: 16 })}</>}
              <span className="mc-changes-tree-name">{row.node.name}</span>
              {row.node.kind === "file" && <FileCounts entry={row.node.entry} />}
            </button>;
          })}
      </div>
    </div>
    {menu && <ContextMenu position={{ x: menu.x, y: menu.y }} onClose={() => setMenu(null)} items={buildMenuItems(menu)} />}
  </motion.aside>;
}
