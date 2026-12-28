import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ChevronDown, ChevronRight, Folder, LoaderCircle, Search, X } from "../../lib/icons";
import { ContextMenu } from "../../components/ContextMenu";
import { uploadComposerFiles } from "../../composer/uploads";
import { useDesktopPreferences } from "../../hooks/useDesktopPreferences";
import { useDesktopPreferenceTargets } from "../../hooks/useDesktopPreferenceTargets";
import { desktop, pickWorkspaceDirectory, type FileOpenTargetId } from "../../desktop/runtime";
import { FileOpenTargetIcon } from "../../components/FileOpenTargetIcon";
import { isNativeExternalFile, preferredFileTargetForWorkspace } from "../../lib/open-preferred-target";
import { useI18n } from "../../i18n";
import { copyText } from "../../lib/clipboard";
import { workspacePathWithin, workspaceRootsEqual } from "../../lib/workspace-path";
import { isTextMediaType } from "../../lib/media-types";
import { saveBlobFile } from "../../lib/save-blob";
import { pushToast } from "../../overlays/ToastContainer";
import {
  type ConversationBrowserEntry,
  type ConversationBrowserTree,
} from "../../protocol/conversation-browser";
import { fileWorkspaceComparisonOwner, readFileWorkspaceBranches, readFileWorkspaceChanges, readFileWorkspaceComparisonOriginal, readFileWorkspaceOriginal, searchFileWorkspace, workspaceFileAbsolutePath, type FileWorkspaceBranches } from "../../protocol/file-workspace";
import { workspaceRequestPath } from "../../protocol/workspace-request-path";
import type { GitChangeFile, GitReviewSelection, WorkspaceFileOwner } from "../../stores/types";
import { openWorkspaceSourceFile } from "../../workspace/open-workspace-folder";
import { useAppStore } from "../../stores";
import { collectVisibleTreeKeys, ConversationFilesTreeBody, resolveTreeTabstopKey, useConversationFilesTree } from "./ConversationFilesTreeBody";
import { useFileBrowserTreeView } from "../../panels/file-browser-state";
import { createFilePathMatcher } from "../../lib/file-path-match";
import { fileSupportsComparison } from "../../lib/file-comparison";
import { AllFileChangesIcon } from "../../panels/file-browser-icons";
import "./ConversationFilesTree.css";

type SearchMatchItem = { path: string; is_dir?: boolean };

const NO_CHANGES: GitChangeFile[] = [];
const NO_MATCHES: SearchMatchItem[] = [];
const NO_LOADING = new Set<string>();
const rootLabel = (path: string) => path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;

function buildFilteredFileTree(results: SearchMatchItem[], owner: WorkspaceFileOwner, basePath: string) {
  const directories: Record<string, ConversationBrowserTree> = {};
  const directoryPaths = new Set<string>();
  const matchedLeafDirs = new Set<string>();
  const childKeys = new Map<string, Set<string>>();
  const prefix = basePath === "." ? "" : `${basePath.replace(/\/$/, "")}/`;

  const ensureDirectory = (dirPath: string) => {
    if (!directories[dirPath]) {
      directories[dirPath] = { workspace_root: owner.browserRoot, requested_path: dirPath, entries: [] };
      childKeys.set(dirPath, new Set());
    }
  };
  const pushEntry = (parentPath: string, entry: ConversationBrowserEntry) => {
    ensureDirectory(parentPath);
    const seen = childKeys.get(parentPath)!;
    const key = `${entry.is_dir ? "d" : "f"}:${entry.path}`;
    if (seen.has(key)) return;
    seen.add(key);
    directories[parentPath].entries.push(entry);
  };

  ensureDirectory(basePath);
  for (const item of results) {
    const normalized = item.path.replaceAll("\\", "/").replace(/\/+$/, "");
    if (!normalized || (prefix && !normalized.startsWith(prefix))) continue;
    const relative = prefix ? normalized.slice(prefix.length) : normalized;
    if (!relative) continue;
    const segments = relative.split("/").filter(Boolean);
    if (segments.length === 0) continue;
    let parent = basePath;
    for (let index = 0; index < segments.length; index++) {
      const isLeaf = index === segments.length - 1;
      const isDir = !isLeaf || Boolean(item.is_dir);
      const entryPath = parent === "." ? segments[index] : `${parent}/${segments[index]}`;
      pushEntry(parent, {
        name: segments[index],
        path: entryPath,
        is_dir: isDir,
        size_bytes: null,
        modified_at: "",
        has_children: isDir,
      });
      if (!isLeaf) {
        directoryPaths.add(entryPath);
        ensureDirectory(entryPath);
        parent = entryPath;
      } else if (isDir) {
        matchedLeafDirs.add(entryPath);
      }
    }
  }
  for (const directory of Object.values(directories)) {
    directory.entries.sort((a, b) => Number(b.is_dir) - Number(a.is_dir) || a.name.localeCompare(b.name));
  }
  return { directories, directoryPaths, matchedLeafDirs };
}

function changedFileTree(files: GitChangeFile[], owner: WorkspaceFileOwner, root: string) {
  const directories: Record<string, { entries: ConversationBrowserEntry[]; workspace_root: string; requested_path: string }> = {};
  const basePath = workspaceRequestPath(root, owner.browserRoot);
  directories[basePath] = { entries: [], workspace_root: owner.browserRoot, requested_path: basePath };
  const changes = new Map<string, GitChangeFile>();
  const directoryPaths = new Set<string>();
  const rootOwner = { ...owner, browserRoot: root };
  for (const file of files) {
    const segments = file.path.replaceAll("\\", "/").split("/");
    let parent = basePath;
    for (let index = 0; index < segments.length; index++) {
      const path = workspaceRequestPath(workspaceFileAbsolutePath(rootOwner, segments.slice(0, index + 1).join("/")), owner.browserRoot);
      const is_dir = index < segments.length - 1;
      if (is_dir && directoryPaths.has(path)) { parent = path; continue; }
      const entry: ConversationBrowserEntry = { name: segments[index], path, is_dir, size_bytes: null, modified_at: "", has_children: is_dir };
      directories[parent].entries.push(entry);
      if (is_dir) {
        directoryPaths.add(path);
        directories[path] = { entries: [], workspace_root: owner.browserRoot, requested_path: path };
        parent = path;
      } else changes.set(path, file);
    }
  }
  for (const directory of Object.values(directories)) directory.entries.sort((a, b) => Number(b.is_dir) - Number(a.is_dir) || a.name.localeCompare(b.name));
  return { basePath, directories, changes, directoryPaths };
}

export function ConversationFilesTree({ owner, browserRoot, connected, version, onRootChange, comparison, comparisonBase, comparisonTarget, rootSelected = false, activeFilePath,
  renderFrame, navigationPosition = "tree" }: {
  owner: WorkspaceFileOwner; browserRoot: string; connected: boolean; version: number; onRootChange?: (path: string) => void;
  comparison?: FileWorkspaceBranches | null; comparisonBase?: string; comparisonTarget?: GitReviewSelection; rootSelected?: boolean; activeFilePath?: string;
  renderFrame?: (tree: ReactNode, rootNavigation: ReactNode) => ReactNode; navigationPosition?: "header" | "tree";
}) {
  const { t } = useI18n();
  const { preferences } = useDesktopPreferences();
  const view = useFileBrowserTreeView(owner, browserRoot);
  const tree = useConversationFilesTree({ owner, browserRoot, connected, version, activeFilePath, view });
  const { basePath, fileRevision, directories, loading, error, setError, loadDirectory, controller, toggle } = tree;
  const [menu, setMenu] = useState<{ entry: ConversationBrowserEntry; section: "changed" | "all"; x: number; y: number } | null>(null);
  const { targets: openTargets } = useDesktopPreferenceTargets(Boolean(menu));
  const filter = view.query;
  const setFilter = view.setQuery;
  const isFiltering = filter.trim().length > 0;
  const filterInputRef = useRef<HTMLInputElement>(null);
  const [matches, setMatches] = useState<SearchMatchItem[]>(NO_MATCHES);
  const [filtering, setFiltering] = useState(false);
  const [filterCollapsed, setFilterCollapsed] = useState<Set<string>>(() => new Set());
  const [filterExpandedMatchedDirs, setFilterExpandedMatchedDirs] = useState<Set<string>>(() => new Set());
  const [rootMenu, setRootMenu] = useState<{ x: number; y: number } | null>(null);
  const gitOwnerKey = JSON.stringify([owner.scopeId, owner.conversationId, owner.environmentId, owner.executionCwd, owner.browserRoot, browserRoot]);
  const [ownComparison, setOwnComparison] = useState<{ key: string; value: FileWorkspaceBranches }>();
  const git = comparison === undefined ? ownComparison?.key === gitOwnerKey ? ownComparison.value : null : comparison;
  const comparisonOwner = useMemo(() => fileWorkspaceComparisonOwner(owner, browserRoot), [owner, browserRoot]);
  const [gitRefresh, setGitRefresh] = useState(0);
  const [gitFailure, setGitFailure] = useState<{ key: string; message: string }>();
  const [changeFailure, setChangeFailure] = useState<{ key: string; message: string }>();
  const [changeState, setChanges] = useState<{ key: string; files: GitChangeFile[] }>();
  const baseBranch = comparisonBase || git?.default_base_branch || undefined;
  const selection: GitReviewSelection = useMemo(() => comparisonTarget ?? (baseBranch && baseBranch !== "HEAD"
    ? { source: "branch", baseBranch } : { source: "unstaged" }), [comparisonTarget, baseBranch]);
  const changesKey = JSON.stringify([gitOwnerKey, selection, version, fileRevision, gitRefresh]);
  const changes = changeState?.key === changesKey ? changeState.files : NO_CHANGES;
  const matchFilePath = useMemo(() => createFilePathMatcher(filter), [filter]);
  const changesTree = useMemo(() => changedFileTree(isFiltering ? changes.filter(file => matchFilePath(file.path) > 0) : changes, owner, browserRoot), [changes, isFiltering, matchFilePath, owner, browserRoot]);
  const filteredTree = useMemo(() => buildFilteredFileTree(matches, owner, basePath), [matches, owner, basePath]);
  const treeScroll = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (treeScroll.current) treeScroll.current.scrollTop = view.scrollTop;
  }, [gitOwnerKey]);
  const projects = useAppStore(state => state.conversations);
  const conversation = projects.find(value => value.id === owner.conversationId);
  const browsesTaskCollection = Boolean(!rootSelected && conversation?.projectlessBrowserRoot
    && workspaceRootsEqual(owner.browserRoot, conversation.projectlessBrowserRoot)
    && workspaceRootsEqual(browserRoot, owner.browserRoot)
    && !workspaceRootsEqual(browserRoot, owner.executionCwd) && workspacePathWithin(owner.executionCwd, browserRoot));
  const projectRoots = [...new Set(projects.map(value => value.executionCwd || value.worktreePath || value.workspaceRoot).filter((value): value is string => Boolean(value)))];

  useEffect(() => { setMenu(null); }, [connected, gitOwnerKey]);
  useEffect(() => {
    if (menu?.section === "changed" && !changesTree.changes.has(menu.entry.path)) {
      setMenu(null);
    }
  }, [menu, changesTree.changes]);
  useEffect(() => {
    setFilterCollapsed(new Set());
    setFilterExpandedMatchedDirs(new Set());
  }, [filter, gitOwnerKey]);

  useEffect(() => {
    if (!isFiltering || !connected || !owner.browserRoot) { setMatches(NO_MATCHES); setFiltering(false); return; }
    const operation = new AbortController();
    setFiltering(true);
    setError(null);
    const trimmed = filter.trim();
    const timer = window.setTimeout(() => {
      void searchFileWorkspace(owner, trimmed, operation.signal).then(page => {
        if (operation.signal.aborted) return;
        setMatches(page.results);
      }).catch(reason => { if (!operation.signal.aborted) setError({ path: basePath, message: reason instanceof Error ? reason.message : String(reason) }); })
        .finally(() => { if (!operation.signal.aborted) setFiltering(false); });
    }, 150);
    return () => {
      window.clearTimeout(timer);
      operation.abort();
    };
  }, [filter, isFiltering, connected, owner.conversationId, owner.executionCwd, owner.browserRoot, basePath, version, fileRevision]);
  useEffect(() => {
    if (!connected || !owner.browserRoot || comparison !== undefined) return;
    // The shared task browser root is a filesystem namespace, not this
    // conversation's execution/Git workspace. Explicit repository roots
    // continue through their own comparison owner below.
    if (browsesTaskCollection) return;
    const operation = new AbortController();
    void readFileWorkspaceBranches(comparisonOwner, operation.signal, undefined, browserRoot).then(value => { if (!operation.signal.aborted) { setOwnComparison({ key: gitOwnerKey, value }); setGitFailure(undefined); } })
      .catch(reason => { if (!operation.signal.aborted) setGitFailure({ key: gitOwnerKey, message: reason instanceof Error ? reason.message : String(reason) }); });
    return () => operation.abort();
  }, [comparisonOwner, browserRoot, browsesTaskCollection, connected, version, fileRevision, comparison, gitRefresh]);
  useEffect(() => {
    if (!connected || !git?.is_git_repo || browsesTaskCollection) return;
    const operation = new AbortController();
    void readFileWorkspaceChanges(comparisonOwner, selection, false, operation.signal, browserRoot).then(value => {
      if (operation.signal.aborted) return;
      setChanges({ key: changesKey, files: value.files });
      setChangeFailure(value.reason ? { key: changesKey, message: value.reason } : undefined);
    }).catch(reason => { if (!operation.signal.aborted) setChangeFailure({ key: changesKey, message: reason instanceof Error ? reason.message : String(reason) }); });
    return () => operation.abort();
  }, [comparisonOwner, browserRoot, connected, Boolean(git?.is_git_repo), browsesTaskCollection, changesKey]);

  const switchedBrowserRoot = Boolean(rootSelected) || (Boolean(browserRoot) && !workspaceRootsEqual(browserRoot, owner.browserRoot));
  const effectiveWorkspaceRoot = switchedBrowserRoot ? browserRoot : owner.executionCwd;
  const preferredTarget = preferences ? preferredFileTargetForWorkspace(preferences, effectiveWorkspaceRoot) : "minicode";
  const fileTarget = (entry: ConversationBrowserEntry) => preferredTarget !== "minicode" && isNativeExternalFile(entry.path) ? "system" : preferredTarget;
  const absolutePath = (entry: ConversationBrowserEntry) => workspaceFileAbsolutePath(owner, entry.path);
  const ownerIsCurrent = () => {
    const state = useAppStore.getState();
    const conversation = state.conversations.find((item) => item.id === owner.conversationId);
    return !state.pendingConversationSwitchId && (!owner.conversationId || state.conversationId === owner.conversationId
      && workspaceRootsEqual(conversation?.executionCwd || conversation?.worktreePath || conversation?.workspaceRoot, owner.executionCwd));
  };
  // Single click browses in the scope's transient tab; double click keeps the file as its own tab.
  const openFile = (entry: ConversationBrowserEntry, keep = false) =>
    useAppStore.getState().openWorkspaceFileTab(owner, entry.path, entry.name.split("/").at(-1), undefined, { transient: !keep, workspaceRoot: browserRoot });
  const openChangedFile = (entry: ConversationBrowserEntry, keep = false) => {
    const change = changesTree.changes.get(entry.path);
    if (!change) {
      openFile(entry, keep);
      return;
    }
    const isDeleted = change.status === "D";
    useAppStore.getState().openWorkspaceFileTab(owner, entry.path, entry.name, undefined, {
      transient: !keep, workspaceRoot: browserRoot, comparisonTarget: isDeleted || fileSupportsComparison(entry.path) ? selection : undefined, isDeleted,
    });
  };
  const runFileAction = async (entry: ConversationBrowserEntry, section: "changed" | "all", action: "open-in" | "save" | "attach", targetId?: FileOpenTargetId) => {
    const signal = controller.current?.signal ?? new AbortController().signal;
    try {
      if (action === "open-in") {
        const fullPath = absolutePath(entry);
        const openInApp = () => {
          if (!ownerIsCurrent()) return;
          if (section === "changed") { openChangedFile(entry); return; }
          const state = useAppStore.getState();
          if (workspaceRootsEqual(state.workingDirectory, effectiveWorkspaceRoot) && workspacePathWithin(fullPath, effectiveWorkspaceRoot) && isTextMediaType("", entry.name)) {
            openWorkspaceSourceFile(fullPath, effectiveWorkspaceRoot);
          } else openFile(entry);
        };
        if (!ownerIsCurrent()) return;
        if (!desktop() || (targetId ?? fileTarget(entry)) === "minicode") openInApp();
        else {
          const result = await desktop()!.openPreferredPath(fullPath, undefined, { workspaceRoot: effectiveWorkspaceRoot, ...(targetId ? { targetId } : {}) });
          if (result.openInEditor) openInApp();
        }
        return;
      }
      const changeEntry = section === "changed" ? changesTree.changes.get(entry.path) : undefined;
      const isDeleted = changeEntry?.status === "D";
      const blob = section === "changed" && changeEntry && (isDeleted || fileSupportsComparison(entry.path))
        ? await readFileWorkspaceComparisonOriginal(owner, entry.path, selection, isDeleted ? "old" : "new", signal, browserRoot)
        : await readFileWorkspaceOriginal(owner, entry.path, signal);
      if (!ownerIsCurrent()) return;
      const fileName = entry.name.split(/[\\/]/).at(-1) || entry.name;
      if (action === "attach") {
        uploadComposerFiles([new File([blob], fileName, { type: blob.type })]);
        return;
      }
      await saveBlobFile(blob, fileName);
    } catch (reason) {
      if (!signal.aborted) pushToast(reason instanceof Error ? reason.message : String(reason), "error");
    }
  };

  const rootOptions = [...new Set([owner.browserRoot, browserRoot, ...projectRoots, ...(directories["."]?.entries ?? []).filter(entry => entry.is_dir).map(absolutePath)])].filter(Boolean);
  const rootNavigation = <button type="button" className={navigationPosition === "header" ? "mc-file-tree-root mc-file-browser-root" : "mc-file-tree-root"}
    title={browserRoot} aria-label={t("选择文件树根目录")} aria-haspopup="menu" aria-expanded={Boolean(rootMenu)} onClick={event => {
      const rect = event.currentTarget.getBoundingClientRect(); setRootMenu({ x: rect.left, y: rect.bottom + 4 });
    }}>{navigationPosition === "tree" && <Folder size={16} aria-hidden="true" />}<span>{browserRoot ? rootLabel(browserRoot) : t("选择文件夹")}</span>{navigationPosition === "tree" && <ChevronDown size={14} />}</button>;
  const sectioned = changes.length > 0;
  const changedTree = { ...tree, directories: changesTree.directories, loading: NO_LOADING,
    expanded: new Set([...changesTree.directoryPaths].filter(path => !view.collapsedChangedPaths.has(path))),
    selected: view.selectedSection === "changed" ? tree.selected : null,
    setSelected: (next: Parameters<typeof tree.setSelected>[0]) => { view.setSelectedSection("changed"); tree.setSelected(next); },
    toggle: (entry: ConversationBrowserEntry) => view.setCollapsedChangedPaths(current => { const next = new Set(current); next.has(entry.path) ? next.delete(entry.path) : next.add(entry.path); return next; }),
  };
  const mergedFilteredDirectories = useMemo(
    () => (isFiltering ? { ...directories, ...filteredTree.directories } : directories),
    [isFiltering, directories, filteredTree.directories],
  );
  const allTree = isFiltering
    ? {
        ...tree,
        directories: mergedFilteredDirectories,
        expanded: new Set([
          ...[...filteredTree.directoryPaths].filter(path => !filterCollapsed.has(path)),
          ...filterExpandedMatchedDirs,
        ]),
        selected: !sectioned || view.selectedSection === "all" || !changesTree.changes.has(tree.selected ?? "") ? tree.selected : null,
        setSelected: (next: Parameters<typeof tree.setSelected>[0]) => { view.setSelectedSection("all"); tree.setSelected(next); },
        toggle: (entry: ConversationBrowserEntry) => {
          if (filteredTree.directoryPaths.has(entry.path)) {
            setFilterCollapsed(current => { const next = new Set(current); next.has(entry.path) ? next.delete(entry.path) : next.add(entry.path); return next; });
            return;
          }
          const opening = !filterExpandedMatchedDirs.has(entry.path);
          setFilterExpandedMatchedDirs(current => {
            const next = new Set(current);
            opening ? next.add(entry.path) : next.delete(entry.path);
            return next;
          });
          if (opening && !directories[entry.path]) {
            void loadDirectory(entry.path, controller.current?.signal);
          }
        },
      }
    : { ...tree, selected: !sectioned || view.selectedSection === "all" || !changesTree.changes.has(tree.selected ?? "") ? tree.selected : null,
        setSelected: (next: Parameters<typeof tree.setSelected>[0]) => { view.setSelectedSection("all"); tree.setSelected(next); },
      };
  const allFilesStatus = filtering
    ? { text: t("搜索中…"), title: t("正在加载文件…") }
    : error
      ? { text: t("不可用"), title: error.message }
      : loading.has(basePath) && !directories[basePath]
        ? { text: t("正在加载…"), title: t("正在加载文件…") }
        : loading.size > 0 && directories[basePath]
          ? { text: `${t("刷新")}…` }
          : null;
  const allEntries = isFiltering ? filteredTree.directories[basePath].entries : directories[basePath]?.entries;
  const [focusedItemKey, setFocusedItemKey] = useState<string | null>(null);
  const visibleTreeKeys = useMemo(() => {
    const keys: string[] = [];
    if (sectioned) {
      keys.push("section:changed");
      if (!view.changedCollapsed) {
        keys.push(...collectVisibleTreeKeys(changesTree.directories[basePath].entries, changedTree.directories, changedTree.expanded, "changed"));
      }
      keys.push("section:all");
      if (!view.allCollapsed) {
        keys.push(...collectVisibleTreeKeys(allEntries ?? [], allTree.directories, allTree.expanded, "all"));
      }
    } else {
      keys.push(...collectVisibleTreeKeys(allEntries ?? [], allTree.directories, allTree.expanded, "all"));
    }
    return keys;
  }, [sectioned, view.changedCollapsed, view.allCollapsed, changesTree.directories, basePath, changedTree.directories, changedTree.expanded, allEntries, allTree.directories, allTree.expanded]);
  const activeTabstopKey = connected ? resolveTreeTabstopKey(visibleTreeKeys, focusedItemKey) : null;
  const sectionHeader = (
    sectionKey: string,
    label: string,
    collapsed: boolean,
    setCollapsed: (value: boolean) => void,
    changed = false,
    statusNote: { text: string; title?: string } | null = null,
  ) =>
    <button type="button" role="treeitem" tabIndex={connected && activeTabstopKey === sectionKey ? 0 : -1} aria-level={1} aria-expanded={!collapsed} aria-selected={false} className="mc-file-tree-section"
      onFocus={() => setFocusedItemKey(sectionKey)}
      onClick={() => setCollapsed(!collapsed)}
      onKeyDown={event => {
        if (!connected) return;
        if (["Enter", " "].includes(event.key)) {
          event.preventDefault(); setCollapsed(!collapsed);
        } else if (event.key === "ArrowLeft") {
          event.preventDefault();
          if (!collapsed) setCollapsed(true);
        } else if (event.key === "ArrowRight") {
          event.preventDefault();
          if (collapsed) setCollapsed(false);
          else {
            const treeEl = event.currentTarget.closest('[role="tree"]');
            if (!treeEl) return;
            const rows = Array.from(treeEl.querySelectorAll<HTMLElement>('[role="treeitem"]'));
            const index = rows.indexOf(event.currentTarget);
            rows[index + 1]?.focus();
          }
        } else if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
          event.preventDefault();
          const treeEl = event.currentTarget.closest('[role="tree"]');
          if (!treeEl) return;
          const rows = Array.from(treeEl.querySelectorAll<HTMLElement>('[role="treeitem"]'));
          const index = rows.indexOf(event.currentTarget);
          const next = event.key === "Home" ? 0 : event.key === "End" ? rows.length - 1 : Math.max(0, Math.min(rows.length - 1, index + (event.key === "ArrowDown" ? 1 : -1)));
          rows[next]?.focus();
        }
      }}><ChevronRight size={16} aria-hidden="true" style={{ transform: !collapsed ? "rotate(90deg)" : undefined }} /><span>{label}</span>
      {statusNote && <span className="mc-file-tree-section-status" title={statusNote.title}>{statusNote.text}</span>}
      {changed && <span className="mc-file-tree-change-dot" aria-hidden="true" />}
    </button>;
  const status = (entry: ConversationBrowserEntry) => {
    if (entry.is_dir) return;
    const value = changesTree.changes.get(entry.path)?.status;
    return value === "D" ? "deleted" : value === "A" || value === "C" || value === "U" ? "added" : value ? "modified" : undefined;
  };
  const failure = changeFailure?.key === changesKey ? changeFailure.message : gitFailure?.key === gitOwnerKey ? gitFailure.message : null;
  const body = <section className="mc-file-tree" data-sectioned={sectioned ? "true" : undefined}>
    {renderFrame && navigationPosition === "tree" && rootOptions.length > 1 && rootNavigation}
    <div className="mc-file-tree-filter">
      <Search size={16} aria-hidden="true" />
      <input ref={filterInputRef} aria-label={t("筛选文件")} placeholder={t("筛选文件…")} value={filter} onChange={event => setFilter(event.target.value)} />
      {filter.length > 0 && <button type="button" className="mc-file-tree-filter-clear" aria-label={t("清除筛选")} onClick={() => { setFilter(""); filterInputRef.current?.focus(); }}><X size={14} /></button>}
    </div>
    {git?.is_git_repo && <button type="button" className="mc-file-tree-all-changes" onClick={() => {
      const state = useAppStore.getState();
      state.openGitReview({ path: "", section: "working", workspaceRoot: browserRoot, conversationId: state.conversationId,
        ...selection, fileOwner: comparisonOwner });
    }}><AllFileChangesIcon size={16} />{t("所有更改")}</button>}
    <div ref={treeScroll} className="mc-file-tree-scroll" onScroll={event => view.setScrollTop(event.currentTarget.scrollTop)}>
    {(filtering || loading.has(basePath) && !directories[basePath]) && <div className="mc-file-tree-loading" role="status" aria-label={t("正在加载文件…")}><LoaderCircle size={16} className="animate-spin" /></div>}
    {sectioned && <div role="tree" aria-label={t("文件")}>
      {sectionHeader("section:changed", t("已更改的文件"), view.changedCollapsed, view.setChangedCollapsed, Array.from(changesTree.changes.values()).some(file => Boolean(file.status)))}
      {!view.changedCollapsed && <ConversationFilesTreeBody owner={owner} connected={connected} tree={changedTree} entries={changesTree.directories[basePath].entries}
        asGroup depthOffset={1} consumeNavigation preserveFolderSelection={false} focusScope="changed" focusedKey={activeTabstopKey} onFocusItem={setFocusedItemKey}
        getChangeStatus={status} containsChange={entry => entry.is_dir && changesTree.directoryPaths.has(entry.path)}
        onSelectFile={entry => openChangedFile(entry)} onKeepFile={entry => openChangedFile(entry, true)}
        onContextMenu={(entry, event) => setMenu({ entry, section: "changed", x: event.clientX, y: event.clientY })} />}
      <div className="mc-file-tree-all-section">{sectionHeader("section:all", t("所有文件"), view.allCollapsed, view.setAllCollapsed, false, allFilesStatus)}
        {!view.allCollapsed && <ConversationFilesTreeBody owner={owner} connected={connected} tree={allTree} entries={allEntries}
          asGroup depthOffset={1} consumeNavigation focusScope="all" focusedKey={activeTabstopKey} onFocusItem={setFocusedItemKey}
          getChangeStatus={status} containsChange={entry => entry.is_dir && changesTree.directoryPaths.has(entry.path)}
          onSelectFile={entry => openFile(entry)} onKeepFile={entry => openFile(entry, true)}
          onContextMenu={(entry, event) => setMenu({ entry, section: "all", x: event.clientX, y: event.clientY })} />}
      </div>
    </div>}
    {!sectioned && <ConversationFilesTreeBody owner={owner} connected={connected} tree={allTree} entries={allEntries}
      consumeNavigation focusScope="all" focusedKey={activeTabstopKey} onFocusItem={setFocusedItemKey}
      getChangeStatus={status} containsChange={entry => entry.is_dir && changesTree.directoryPaths.has(entry.path)}
      onSelectFile={entry => openFile(entry)} onKeepFile={entry => openFile(entry, true)}
      onContextMenu={(entry, event) => setMenu({ entry, section: "all", x: event.clientX, y: event.clientY })} />}
    {!filtering && !error && (isFiltering ? filteredTree.directories[basePath].entries.length === 0 && (!sectioned || changesTree.directories[basePath].entries.length === 0) : directories[basePath]?.entries.length === 0) && <p style={{ margin: "4px 14px", color: "var(--text-muted)", fontSize: "var(--text-xs)" }}>{t("未找到文件。")}</p>}
    {error && <div role="alert" className="mc-file-tree-error">{error.message}
      <button type="button" className="btn-ghost" disabled={!connected} onClick={() => void loadDirectory(error.path, controller.current?.signal)}>{t("重试")}</button></div>}
    {failure && <div role="alert" className="mc-file-tree-error">{failure}
      <button type="button" className="btn-ghost" disabled={!connected} onClick={() => setGitRefresh(value => value + 1)}>{t("重试")}</button></div>}
    </div>
  </section>;
  return <>
    {renderFrame ? renderFrame(body, rootNavigation) : <section className="mc-file-tree-standalone" aria-label={t("文件资源管理器")}>{rootNavigation}{body}</section>}
    {rootMenu && <ContextMenu ariaLabel={t("选择文件树根目录")} position={rootMenu} onClose={() => setRootMenu(null)} items={[
      ...rootOptions.map(path => ({
        label: rootLabel(path), checked: workspaceRootsEqual(path, browserRoot), checkType: "radio" as const, onClick: () => onRootChange?.(path),
      })),
      { label: t("选择文件夹…"), onClick: () => { void pickWorkspaceDirectory().then(path => { if (path) onRootChange?.(path); }); } },
    ]} />}
    {menu && <ContextMenu position={{ x: menu.x, y: menu.y }} onClose={() => setMenu(null)} items={[
      { label: t("打开"), onClick: () => { menu.entry.is_dir ? menu.section === "changed" ? changedTree.toggle(menu.entry) : isFiltering ? allTree.toggle(menu.entry) : toggle(menu.entry)
        : menu.section === "changed" ? openChangedFile(menu.entry) : openFile(menu.entry); } },
      ...(!menu.entry.is_dir ? [{ label: t("在 {v0} 中打开", { v0: fileTarget(menu.entry) === "system" ? t("默认应用") : openTargets?.fileOpenTargets.find(target => target.id === fileTarget(menu.entry))?.label ?? "MiniCode" }), onClick: () => void runFileAction(menu.entry, menu.section, "open-in") },
        ...(openTargets?.fileOpenTargets.some(target => !target.hidden) ? [{ label: t("文件打开方式"), submenu: openTargets.fileOpenTargets.filter(target => isNativeExternalFile(menu.entry.path) ? target.id === "system" || target.kind === "fileManager" : !target.hidden).map(target => ({
          label: target.label, icon: <FileOpenTargetIcon target={target} />, onClick: () => void runFileAction(menu.entry, menu.section, "open-in", target.id),
        })) }] : []),
        { separator: true, label: "" },
        { label: t("另存为…"), onClick: () => void runFileAction(menu.entry, menu.section, "save") }] : []),
      { label: t("复制路径"), onClick: () => void copyText(absolutePath(menu.entry), t("路径")) },
      ...(!menu.entry.is_dir ? [{ label: t("添加到聊天"), onClick: () => void runFileAction(menu.entry, menu.section, "attach") }] : []),
    ]} />}
  </>;
}
