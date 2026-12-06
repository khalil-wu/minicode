import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { MouseEvent } from "react";
import { ChevronRight, LoaderCircle } from "../../lib/icons";
import { useI18n } from "../../i18n";
import { useFileChangeRevision } from "../../hooks/useFileChangeRevision";
import { FileTreeIcon } from "../../lib/file-tree-icons";
import { workspacePathWithin } from "../../lib/workspace-path";
import { readFileWorkspaceTree, workspaceFileAbsolutePath } from "../../protocol/file-workspace";
import { workspaceRequestPath } from "../../protocol/workspace-request-path";
import type { ConversationBrowserEntry, ConversationBrowserTree } from "../../protocol/conversation-browser";
import type { WorkspaceFileOwner } from "../../stores/types";
import type { FileBrowserTreeView } from "../../panels/file-browser-state";
import { FileAddedIcon, FileDeletedIcon, FileModifiedIcon } from "../../panels/file-browser-icons";
import "./ConversationFilesTree.css";

const NO_ENTRIES: ConversationBrowserEntry[] = [];

export function treeItemKey(entry: Pick<ConversationBrowserEntry, "is_dir" | "path">, scope = "all"): string {
  return `${scope}:${entry.is_dir ? "d" : "f"}:${entry.path}`;
}

export function collectVisibleTreeKeys(
  entries: ConversationBrowserEntry[],
  directories: Record<string, ConversationBrowserTree | undefined>,
  expanded: ReadonlySet<string>,
  scope = "all",
): string[] {
  const keys: string[] = [];
  const visit = (values: ConversationBrowserEntry[]) => {
    for (const entry of values) {
      keys.push(treeItemKey(entry, scope));
      if (entry.is_dir && expanded.has(entry.path)) {
        visit(directories[entry.path]?.entries ?? NO_ENTRIES);
      }
    }
  };
  visit(entries);
  return keys;
}

export function resolveTreeTabstopKey(visibleKeys: readonly string[], focusedKey: string | null | undefined): string | null {
  if (visibleKeys.length === 0) return null;
  if (focusedKey && visibleKeys.includes(focusedKey)) return focusedKey;
  if (focusedKey) {
    const firstColon = focusedKey.indexOf(":");
    const secondColon = firstColon >= 0 ? focusedKey.indexOf(":", firstColon + 1) : -1;
    if (firstColon >= 0 && secondColon > firstColon) {
      const scope = focusedKey.slice(0, firstColon);
      const path = focusedKey.slice(secondColon + 1).replaceAll("\\", "/");
      const segments = path.split("/");
      for (let length = segments.length - 1; length >= 1; length -= 1) {
        const ancestorKey = `${scope}:d:${segments.slice(0, length).join("/")}`;
        if (visibleKeys.includes(ancestorKey)) return ancestorKey;
      }
      const sectionKey = `section:${scope}`;
      if (visibleKeys.includes(sectionKey)) return sectionKey;
    }
  }
  return visibleKeys[0];
}

export function useConversationFilesTree({ owner, browserRoot, connected, version, activeFilePath, expandSelectedDirectory = false, view }: {
  owner: WorkspaceFileOwner; browserRoot: string; connected: boolean; version: number; activeFilePath?: string;
  expandSelectedDirectory?: boolean;
  view?: Pick<FileBrowserTreeView, "expanded" | "selected" | "setExpanded" | "setSelected">;
}) {
  const basePath = workspaceRequestPath(browserRoot, owner.browserRoot);
  const activeRelativePath = activeFilePath && workspacePathWithin(activeFilePath, browserRoot)
    ? workspaceRequestPath(activeFilePath, browserRoot).replaceAll("\\", "/") : null;
  const activePath = activeRelativePath === null ? null : basePath === "." ? activeRelativePath : `${basePath}/${activeRelativePath}`;
  const activeAncestors = useMemo(() => {
    if (!activeRelativePath) return [];
    const segments = activeRelativePath.split("/");
    return segments.slice(0, expandSelectedDirectory ? segments.length : -1).map((_, index) => {
      const path = segments.slice(0, index + 1).join("/");
      return basePath === "." ? path : `${basePath}/${path}`;
    });
  }, [activeRelativePath, basePath, expandSelectedDirectory]);
  const fileRevision = useFileChangeRevision(owner.executionCwd);
  const [directories, setDirectories] = useState<Record<string, ConversationBrowserTree>>({});
  const [localExpanded, setLocalExpanded] = useState(() => new Set(activeAncestors));
  const expanded = view?.expanded ?? localExpanded;
  const setExpanded = view?.setExpanded ?? setLocalExpanded;
  const expandedRef = useRef(expanded);
  expandedRef.current = expanded;
  const [loading, setLoading] = useState(new Set<string>());
  const [error, setError] = useState<{ path: string; message: string } | null>(null);
  const [localSelected, setLocalSelected] = useState<string | null>(activePath);
  const selected = view ? view.selected : localSelected;
  const setSelected = view?.setSelected ?? setLocalSelected;
  const controller = useRef<AbortController | null>(null);
  const ownerScopeKey = JSON.stringify([
    owner.scopeId,
    owner.conversationId,
    owner.executionCwd,
    owner.browserRoot,
    owner.environmentId,
    basePath,
  ]);
  const prevOwnerScopeRef = useRef(ownerScopeKey);

  const ensureSignal = (): AbortSignal | null => {
    if (!connected || !owner.browserRoot) return null;
    if (!controller.current || controller.current.signal.aborted) {
      controller.current = new AbortController();
    }
    return controller.current.signal;
  };

  const loadDirectory = async (path: string, signal?: AbortSignal | null) => {
    const activeSignal = signal ?? ensureSignal();
    if (!activeSignal) return;
    setLoading((current) => new Set(current).add(path));
    setError(null);
    try {
      const page = await readFileWorkspaceTree(owner, path, activeSignal);
      if (!activeSignal.aborted) setDirectories((current) => ({ ...current, [path]: page }));
    } catch (reason) {
      if (!activeSignal.aborted) setError({ path, message: reason instanceof Error ? reason.message : String(reason) });
    } finally {
      if (!activeSignal.aborted) setLoading((current) => { const next = new Set(current); next.delete(path); return next; });
    }
  };

  useEffect(() => {
    if (prevOwnerScopeRef.current !== ownerScopeKey) {
      prevOwnerScopeRef.current = ownerScopeKey;
      setDirectories({});
      setError(null);
    }
    if (!connected || !owner.browserRoot) {
      controller.current?.abort();
      controller.current = null;
      return;
    }
    const operation = new AbortController();
    controller.current = operation;
    void Promise.all([...new Set([basePath, ...expandedRef.current])].map((path) => loadDirectory(path, operation.signal)));
    return () => { operation.abort(); controller.current = null; setLoading(new Set()); };
  }, [ownerScopeKey, connected, version, fileRevision]);

  useEffect(() => {
    if (!connected || !activePath) return;
    setSelected(activePath);
    const opening = activeAncestors.filter((path) => !expandedRef.current.has(path));
    if (opening.length) {
      setExpanded((current) => new Set([...current, ...opening]));
      const signal = ensureSignal();
      if (signal) for (const path of opening) if (!directories[path]) void loadDirectory(path, signal);
    }
  }, [activePath, activeAncestors, connected]);

  const toggle = (entry: ConversationBrowserEntry) => {
    const opening = !expanded.has(entry.path);
    setExpanded((current) => { const next = new Set(current); opening ? next.add(entry.path) : next.delete(entry.path); return next; });
    if (opening && !directories[entry.path]) {
      const signal = ensureSignal();
      if (signal) void loadDirectory(entry.path, signal);
    }
  };

  return { basePath, activePath, fileRevision, directories, expanded, loading, error, setError, selected, setSelected, controller, loadDirectory, toggle };
}

export function ConversationFilesTreeBody({ owner, connected, tree, entries = tree.directories[tree.basePath]?.entries ?? NO_ENTRIES,
  onSelectFile, onKeepFile, onContextMenu, revealBlock = "nearest", consumeNavigation = false, autoFocus = false, preserveFolderSelection = true,
  getChangeStatus, containsChange, depthOffset = 0, asGroup = false, focusScope = "all", focusedKey, onFocusItem }: {
  owner: WorkspaceFileOwner; connected: boolean; tree: ReturnType<typeof useConversationFilesTree>; entries?: ConversationBrowserEntry[];
  onSelectFile: (entry: ConversationBrowserEntry) => void; onKeepFile?: (entry: ConversationBrowserEntry) => void;
  onContextMenu?: (entry: ConversationBrowserEntry, event: MouseEvent<HTMLElement>) => void;
  revealBlock?: ScrollLogicalPosition; consumeNavigation?: boolean; autoFocus?: boolean; preserveFolderSelection?: boolean;
  getChangeStatus?: (entry: ConversationBrowserEntry) => "added" | "deleted" | "modified" | undefined;
  containsChange?: (entry: ConversationBrowserEntry) => boolean;
  depthOffset?: number;
  asGroup?: boolean;
  focusScope?: string;
  focusedKey?: string | null;
  onFocusItem?: (key: string) => void;
}) {
  const { t } = useI18n();
  const treeRef = useRef<HTMLDivElement>(null);
  const revealedPathRef = useRef<string | null>(null);
  const focused = useRef(false);
  const [localFocusedKey, setLocalFocusedKey] = useState<string | null>(null);
  const localVisibleKeys = useMemo(
    () => (focusedKey === undefined ? collectVisibleTreeKeys(entries, tree.directories, tree.expanded, focusScope) : []),
    [focusedKey, entries, tree.directories, tree.expanded, focusScope],
  );
  const activeTabstopKey = connected
    ? (focusedKey === undefined ? resolveTreeTabstopKey(localVisibleKeys, localFocusedKey) : focusedKey)
    : null;
  const handleFocusItem = (rowKey: string) => {
    if (onFocusItem) onFocusItem(rowKey);
    else setLocalFocusedKey(rowKey);
  };
  useEffect(() => { revealedPathRef.current = null; }, [tree.activePath]);
  useLayoutEffect(() => {
    if (!connected || !tree.activePath || revealedPathRef.current === tree.activePath) return;
    const row = treeRef.current?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (row?.dataset.browserPath !== tree.activePath) return;
    row.scrollIntoView({ block: revealBlock, inline: "nearest" });
    revealedPathRef.current = tree.activePath;
  }, [tree.activePath, connected, tree.directories, entries, tree.selected, revealBlock]);
  useEffect(() => {
    if (!autoFocus || !connected || focused.current) return;
    const rootEl = treeRef.current;
    if (!rootEl) return;
    const row = rootEl.querySelector<HTMLElement>('[aria-selected="true"]') ?? rootEl.querySelector<HTMLElement>('[role="treeitem"]');
    if (row) { row.focus({ preventScroll: true }); focused.current = true; }
  }, [autoFocus, connected, tree.directories, entries]);

  const renderEntries = (values: ConversationBrowserEntry[], depth = depthOffset): React.ReactNode => values.map((entry) => {
    const open = tree.expanded.has(entry.path);
    const status = getChangeStatus?.(entry);
    const selected = tree.selected === entry.path;
    const rowKey = treeItemKey(entry, focusScope);
    const select = () => { if (!entry.is_dir || preserveFolderSelection) tree.setSelected(entry.path); entry.is_dir ? tree.toggle(entry) : onSelectFile(entry); };
    return <div key={`${entry.is_dir ? "directory" : "file"}:${entry.path}`}>
      <div role="treeitem" tabIndex={connected && activeTabstopKey === rowKey ? 0 : -1} aria-level={depth + 1} aria-expanded={entry.is_dir ? open : undefined}
        aria-selected={selected} aria-disabled={!connected} className="mc-file-tree-row" data-browser-path={entry.path}
        data-change-status={status} data-contains-change={containsChange?.(entry) || undefined}
        title={workspaceFileAbsolutePath(owner, entry.path)} onFocus={() => handleFocusItem(rowKey)} onClick={() => { if (connected) select(); }}
        onDoubleClick={onKeepFile ? () => { if (connected && !entry.is_dir) onKeepFile(entry); } : undefined}
        onKeyDown={(event) => {
          if (!connected) return;
          if (["Enter", " "].includes(event.key)) { event.preventDefault(); if (consumeNavigation) event.stopPropagation(); select(); return; }
          if (!consumeNavigation) {
            if (entry.is_dir && (event.key === "ArrowRight" && !open || event.key === "ArrowLeft" && open)) { event.preventDefault(); tree.toggle(entry); }
            return;
          }
          if (!["ArrowDown", "ArrowUp", "ArrowRight", "ArrowLeft", "Home", "End"].includes(event.key)) return;
          event.preventDefault(); event.stopPropagation();
          const navigationRoot = asGroup ? treeRef.current?.closest('[role="tree"]') : treeRef.current;
          if (!navigationRoot) return;
          const rows = Array.from(navigationRoot.querySelectorAll<HTMLElement>('[role="treeitem"]'));
          const index = rows.indexOf(event.currentTarget);
          if (event.key === "ArrowRight") {
            if (entry.is_dir) {
              if (!open) {
                tree.toggle(entry);
              } else if ((tree.directories[entry.path]?.entries?.length ?? 0) > 0) {
                const nextRow = rows[index + 1];
                if (nextRow && nextRow.getAttribute("aria-level") === String(depth + 2)) {
                  nextRow.focus();
                }
              }
            }
          } else if (event.key === "ArrowLeft") {
            if (entry.is_dir && open) tree.toggle(entry);
            else rows.slice(0, index).reverse().find(row => row.getAttribute("aria-level") === String(depth))?.focus();
          } else {
            const next = event.key === "Home" ? 0 : event.key === "End" ? rows.length - 1
              : Math.max(0, Math.min(rows.length - 1, index + (event.key === "ArrowDown" ? 1 : -1)));
            rows[next]?.focus();
          }
        }}
        onContextMenu={onContextMenu ? event => { event.preventDefault(); if (connected) onContextMenu(entry, event); } : undefined}
        // Codex trees: 8px level gap.
        style={{ paddingLeft: 4 + depth * 8 }}>
        {depth > 0 && <span className="mc-file-tree-guides" aria-hidden="true">
          {Array.from({ length: depth }, (_, level) => <span key={level} className="mc-file-tree-guide" style={{ left: 4 + level * 8 + 8 }} />)}
        </span>}
        {entry.is_dir
          ? <ChevronRight size={16} aria-hidden="true" style={{ transform: open ? "rotate(90deg)" : undefined, transition: "transform var(--transition-fast)" }} />
          : <span className="mc-file-tree-file-icon" aria-hidden="true"><FileTreeIcon name={entry.name} /></span>}
        <span className="mc-file-tree-label">{entry.name}</span>
        {tree.loading.has(entry.path) && <LoaderCircle size={14} className="animate-spin" aria-label={t("正在加载 {v0}", { v0: entry.name })} />}
        {status && <span className="mc-file-tree-change" aria-label={t(status === "added" ? "已添加" : status === "deleted" ? "已删除" : "已修改")}>
          {status === "added" ? <FileAddedIcon size={20} /> : status === "deleted" ? <FileDeletedIcon size={20} /> : <FileModifiedIcon size={20} />}
        </span>}
        {entry.is_dir && containsChange?.(entry) && <span className="mc-file-tree-change-dot" aria-hidden="true" />}
      </div>
      {entry.is_dir && open && <div role="group">{renderEntries(tree.directories[entry.path]?.entries ?? NO_ENTRIES, depth + 1)}</div>}
    </div>;
  });
  return <div ref={treeRef} role={asGroup ? "group" : "tree"} aria-label={asGroup ? undefined : t("文件")} tabIndex={consumeNavigation ? -1 : undefined}>{renderEntries(entries)}</div>;
}
