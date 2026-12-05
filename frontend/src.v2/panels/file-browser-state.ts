import type { SetStateAction } from "react";
import { create, useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import {
  notifyDiffViewPreferenceChanged,
  readDiffViewPreference,
  subscribeDiffViewPreference,
} from "../chat/diff/diff-view-preferences";
import { readLS, writeLS } from "../stores/shared-helpers";
import type { WorkspaceFileOwner } from "../stores/types";

const FILE_TREE_OPEN_KEY = "app-shell-file-tree-open";
const FILE_TREE_WIDTH_KEY = "app-shell-file-tree-width";
const DEFAULT_FILE_TREE_WIDTH = 250;
const MIN_FILE_TREE_WIDTH = 200;
export const MAX_FILE_BROWSER_TREE_VIEWS = 32;

export function hasPersistedTreePreference(): boolean {
  const raw = readLS(FILE_TREE_OPEN_KEY);
  return raw === "true" || raw === "false";
}

function readTreeWidth() {
  const raw = readLS(FILE_TREE_WIDTH_KEY);
  if (raw == null) return DEFAULT_FILE_TREE_WIDTH;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= MIN_FILE_TREE_WIDTH ? parsed : DEFAULT_FILE_TREE_WIDTH;
}

interface FileBrowserShell {
  treeVisible: boolean;
  treeWidth: number;
  animateTree: boolean;
  setTreeVisible: (visible: boolean, options?: { animate?: boolean; persist?: boolean }) => void;
  setTreeWidth: (width: number) => void;
}

// Native gbrq owns this preference at the shell boundary, across file tabs.
export const useFileBrowserShell = create<FileBrowserShell>((set) => ({
  treeVisible: readDiffViewPreference("filesVisible"),
  treeWidth: readTreeWidth(),
  animateTree: false,
  setTreeVisible: (treeVisible, options = {}) => {
    const normalized = Boolean(treeVisible);
    const shouldPersist = options.persist !== false;
    if (shouldPersist) {
      writeLS(FILE_TREE_OPEN_KEY, String(normalized));
    }
    set({ treeVisible: normalized, animateTree: options.animate !== false });
    if (shouldPersist) {
      notifyDiffViewPreferenceChanged("filesVisible", normalized);
    }
  },
  setTreeWidth: (treeWidth) => {
    if (!Number.isFinite(treeWidth)) return;
    writeLS(FILE_TREE_WIDTH_KEY, String(treeWidth));
    set({ treeWidth });
  },
}));

// Keep Files/FileViewer shell state synchronized in-memory with DiffPanel's
// shared "app-shell-file-tree-open" preference (both same-window and cross-window).
if (typeof window !== "undefined") {
  subscribeDiffViewPreference(() => {
    const nextVisible = readDiffViewPreference("filesVisible");
    if (useFileBrowserShell.getState().treeVisible !== nextVisible) {
      useFileBrowserShell.setState({ treeVisible: nextVisible, animateTree: false });
    }
  });
}

export interface FileBrowserTreeView {
  query: string;
  expanded: Set<string>;
  selected: string | null;
  selectedSection: "changed" | "all";
  changedCollapsed: boolean;
  allCollapsed: boolean;
  collapsedChangedPaths: Set<string>;
  scrollTop: number;
  setQuery: (query: string) => void;
  setExpanded: (next: SetStateAction<Set<string>>) => void;
  setSelected: (next: SetStateAction<string | null>) => void;
  setSelectedSection: (selectedSection: "changed" | "all") => void;
  setChangedCollapsed: (changedCollapsed: boolean) => void;
  setAllCollapsed: (allCollapsed: boolean) => void;
  setCollapsedChangedPaths: (next: SetStateAction<Set<string>>) => void;
  setScrollTop: (scrollTop: number) => void;
}

function createTreeView() {
  return createStore<FileBrowserTreeView>((set) => ({
    query: "", expanded: new Set(), selected: null, selectedSection: "changed",
    changedCollapsed: false, allCollapsed: false, collapsedChangedPaths: new Set(), scrollTop: 0,
    setQuery: query => set({ query }),
    setExpanded: next => set(state => ({ expanded: typeof next === "function" ? next(state.expanded) : next })),
    setSelected: next => set(state => ({ selected: typeof next === "function" ? next(state.selected) : next })),
    setSelectedSection: selectedSection => set({ selectedSection }),
    setChangedCollapsed: changedCollapsed => set({ changedCollapsed }),
    setAllCollapsed: allCollapsed => set({ allCollapsed }),
    setCollapsedChangedPaths: next => set(state => ({ collapsedChangedPaths: typeof next === "function" ? next(state.collapsedChangedPaths) : next })),
    setScrollTop: scrollTop => set({ scrollTop }),
  }));
}

// Native VPAs/yQ1y retain browsing state per real file owner and root, bounded by LRU.
const treeViews = new Map<string, ReturnType<typeof createTreeView>>();

export function getOrCreateFileBrowserTreeViewStore(owner: WorkspaceFileOwner, browserRoot: string) {
  const key = JSON.stringify([owner.scopeId, owner.conversationId, owner.environmentId, owner.executionCwd, owner.browserRoot, browserRoot]);
  let view = treeViews.get(key);
  if (view) {
    // Refresh recency for LRU ordering.
    treeViews.delete(key);
    treeViews.set(key, view);
    return view;
  }
  view = createTreeView();
  treeViews.set(key, view);
  while (treeViews.size > MAX_FILE_BROWSER_TREE_VIEWS) {
    const oldestKey = treeViews.keys().next().value;
    if (oldestKey === undefined) break;
    treeViews.delete(oldestKey);
  }
  return view;
}

export function getFileBrowserTreeViewCacheSize(): number {
  return treeViews.size;
}

export function clearFileBrowserTreeViewCache(): void {
  treeViews.clear();
}

export function useFileBrowserTreeView(owner: WorkspaceFileOwner, browserRoot: string) {
  const view = getOrCreateFileBrowserTreeViewStore(owner, browserRoot);
  return useStore(view);
}
