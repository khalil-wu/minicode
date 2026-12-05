import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, KeyboardEvent, PointerEvent as ReactPointerEvent } from "react";
import { createPortal } from "react-dom";
import { animate, motion, useMotionValue, useTransform } from "motion/react";
import { ChevronRight, ListFilter, MessageCircle, Search } from "../../lib/icons";
import { chatFileIcon } from "../../lib/chat-file-icons";
import { useI18n } from "../../i18n";
import { useAppStore } from "../../stores";
import { listWorkspaceTree, type WorkspaceTreeNode } from "../../protocol/workspace";
import { rankChangedFilePaths } from "./changes-file-matcher";
import { buildChangedFilesTree, type ChangesFileEntry, type TreeNode } from "./changed-files-tree";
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
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") {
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

function flattenWorkspaceTreeFiles(nodes: WorkspaceTreeNode[], acc: string[] = []): string[] {
  for (const node of nodes) {
    if (node.is_dir) {
      if (node.children?.length) flattenWorkspaceTreeFiles(node.children, acc);
    } else if (node.path) {
      acc.push(node.path.replaceAll("\\", "/"));
    }
  }
  return acc;
}

export function ChangedFilesTree({
  open,
  entries,
  activePath,
  parentWidth,
  onSelect,
  onClose,
  workspaceRoot,
  onOpenWorkspaceFile,
  filterGeneratedFiles,
  onToggleFilterGeneratedFiles,
  generatedHiddenCount = 0,
}: ChangedFilesTreeProps) {
  const { t, locale } = useI18n();
  const isEn = locale === "en-US";
  const pane = useRef<HTMLElement>(null);
  const tree = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState("");
  const [treeMode, setTreeMode] = useState<"changed" | "all">("changed");
  const [allFilesState, setAllFilesState] = useState<{ root: string; paths: string[]; loading: boolean; error: string }>({
    root: "",
    paths: [],
    loading: false,
    error: "",
  });
  const [width, setWidth] = useState(DEFAULT_TREE_WIDTH);
  const [resizing, setResizing] = useState(false);
  const [mounted, setMounted] = useState(open);
  const reducedMotion = useAppStore(state => state.reducedMotion);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const [focusedKey, setFocusedKey] = useState<string | null>(null);
  const resize = useRef<{ x: number; width: number; stop: () => void } | null>(null);
  const renderTree = mounted || open;
  const effectiveTreeMode = workspaceRoot ? treeMode : "changed";

  useEffect(() => {
    if (!open || effectiveTreeMode !== "all" || !workspaceRoot) return;
    if (allFilesState.root === workspaceRoot && allFilesState.paths.length > 0 && !allFilesState.error) return;
    let cancelled = false;
    setAllFilesState({ root: workspaceRoot, paths: [], loading: true, error: "" });
    void listWorkspaceTree(workspaceRoot, ".")
      .then((node) => {
        if (cancelled) return;
        const paths = node ? flattenWorkspaceTreeFiles(node.is_dir && node.children ? node.children : [node]) : [];
        setAllFilesState({ root: workspaceRoot, paths, loading: false, error: "" });
      })
      .catch((error) => {
        if (cancelled) return;
        setAllFilesState({
          root: workspaceRoot,
          paths: [],
          loading: false,
          error: error instanceof Error ? error.message : (isEn ? "Failed to load workspace files" : "无法加载工作区文件"),
        });
      });
    return () => { cancelled = true; };
  }, [open, effectiveTreeMode, workspaceRoot, isEn]);

  const entryByPath = useMemo(() => {
    const map = new Map<string, ChangesFileEntry>();
    if (!renderTree) return map;
    for (const entry of entries) map.set(entry.path.replaceAll("\\", "/"), entry);
    return map;
  }, [renderTree, entries]);

  const effectiveEntries = useMemo<readonly ChangesFileEntry[]>(() => {
    if (effectiveTreeMode !== "all") return entries;
    const seen = new Set<string>();
    const combined: ChangesFileEntry[] = [];
    for (const path of allFilesState.paths) {
      if (seen.has(path)) continue;
      seen.add(path);
      combined.push(entryByPath.get(path) ?? { path });
    }
    for (const entry of entries) {
      const normalized = entry.path.replaceAll("\\", "/");
      if (!seen.has(normalized)) {
        seen.add(normalized);
        combined.push(entry);
      }
    }
    return combined;
  }, [effectiveTreeMode, entries, allFilesState.paths, entryByPath]);

  const isFiltering = query.trim().length > 0;
  const effectiveCollapsed = useMemo<ReadonlySet<string>>(
    () => (isFiltering ? new Set<string>() : collapsed),
    [isFiltering, collapsed],
  );
  const rankedPaths = useMemo(() => renderTree ? rankChangedFilePaths(effectiveEntries.map(entry => entry.path), query) : [], [renderTree, effectiveEntries, query]);
  const matchingPaths = useMemo(() => new Set(rankedPaths), [rankedPaths]);
  const nodes = useMemo(() => renderTree ? buildChangedFilesTree(effectiveEntries, rankedPaths) : [], [renderTree, effectiveEntries, rankedPaths]);
  const rows = useMemo(() => visibleTreeRows(nodes, effectiveCollapsed), [nodes, effectiveCollapsed]);
  const selectedPath = !renderTree ? undefined : matchingPaths.has(activePath ?? "") ? activePath : effectiveEntries.find(entry => matchingPaths.has(entry.path))?.path;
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

  const toggle = (key: string, close?: boolean) => setCollapsed(current => {
    const next = new Set(current);
    if (close ?? !next.has(key)) next.add(key); else next.delete(key);
    return next;
  });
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
      if (effectiveCollapsed.has(row.node.key)) toggle(row.node.key, false);
      else if (rows[index + 1]?.parent === row.node.key) focusRow(rows[index + 1].node.key);
    } else if (event.key === "ArrowLeft") {
      event.preventDefault();
      if (row.node.kind === "directory" && !effectiveCollapsed.has(row.node.key)) toggle(row.node.key, true);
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
        {onToggleFilterGeneratedFiles && (
          <button
            type="button"
            className={`mc-changes-tree-filter-btn${filterGeneratedFiles ? " is-active" : ""}`}
            aria-label={isEn ? "Filter generated files" : "过滤自动生成文件"}
            aria-pressed={Boolean(filterGeneratedFiles)}
            title={
              filterGeneratedFiles && generatedHiddenCount > 0
                ? (isEn ? `Filter generated files (${generatedHiddenCount} hidden)` : `过滤自动生成文件（已隐藏 ${generatedHiddenCount} 个）`)
                : (isEn ? "Filter generated files" : "过滤自动生成文件")
            }
            onClick={onToggleFilterGeneratedFiles}
          >
            <ListFilter size={13} aria-hidden="true" />
          </button>
        )}
      </div>
      <div ref={tree} className="mc-changed-files-tree-rows" role="tree" aria-label={effectiveTreeMode === "all" ? (isEn ? "All files" : "全部文件") : t("已更改文件")}>
        {effectiveTreeMode === "all" && allFilesState.loading ? (
          <div className="mc-changes-file-empty">{isEn ? "Loading files…" : "正在加载文件…"}</div>
        ) : effectiveTreeMode === "all" && allFilesState.error ? (
          <div className="mc-changes-file-empty" role="alert">{allFilesState.error}</div>
        ) : rows.length === 0 ? <div className="mc-changes-file-empty">{t("无匹配文件")}</div>
          : rows.map(row => <button type="button" key={row.node.key} data-key={row.node.key} role="treeitem"
            aria-label={row.node.kind === "file" ? row.node.entry.path : row.node.name}
            aria-level={row.depth} aria-expanded={row.node.kind === "directory" ? !effectiveCollapsed.has(row.node.key) : undefined}
            aria-selected={row.node.kind === "file" && row.node.entry.path === selectedPath}
            tabIndex={row.node.key === focusKey ? 0 : -1} style={{ paddingInlineStart: (row.depth - 1) * 14 + 4 }}
            onFocus={() => setFocusedKey(row.node.key)} onKeyDown={event => rowKeyDown(event, row)}
            onClick={() => {
              if (row.node.kind === "directory") {
                toggle(row.node.key);
                return;
              }
              if (effectiveTreeMode === "all" && !entryByPath.has(row.node.entry.path.replaceAll("\\", "/")) && onOpenWorkspaceFile) {
                onOpenWorkspaceFile(row.node.entry.path);
              } else {
                onSelect(row.node.entry.path);
              }
            }}>
            {row.node.kind === "directory"
              ? <ChevronRight size={12} className="mc-changes-directory-chevron" data-expanded={!effectiveCollapsed.has(row.node.key)} aria-hidden="true" />
              : <><span className="mc-changes-file-indent" />{chatFileIcon(row.node.name, { size: 16 })}</>}
            <span className="mc-changes-tree-name">{row.node.name}</span>
            {row.node.kind === "file" && <FileCounts entry={row.node.entry} />}
          </button>)}
      </div>
    </div>
  </motion.aside>;
}
