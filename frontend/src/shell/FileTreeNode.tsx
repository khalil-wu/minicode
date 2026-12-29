import { useI18n } from "../i18n";
import { memo, useEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent as ReactMouseEvent } from "react";
import { ChevronRight, LoaderCircle } from "../lib/icons";
import type { WorkspaceTreeNode } from "../protocol/workspace";
import { useAppStore } from "../stores";
import { pushToast } from "../overlays/ToastContainer";
import { hasActiveFocusTrap, isImeComposingEvent } from "../hooks/useFocusTrap";
import { desktop, fsPrepareDrag, isDesktop } from "../desktop/runtime";
import { normalizeWorkspacePath, workspaceFilePathComparisonKey, workspaceRootsEqual } from "../lib/workspace-path";
import {
  clearActiveTreeDrag,
  FILE_TREE_DRAG_MIME,
  readTreeDragPayload,
  resolveDropOrPasteTarget,
  setActiveTreeDrag,
  type FileTreeDragPayload,
} from "./file-tree-clipboard";
import {
  type GitStatus,
  type ExplorerDensity,
  type ContextMenuState,
  ROW_HEIGHT,
  GIT_STATUS_COLOR,
  GIT_STATUS_LABEL,
  treeChevronStyle,
  treeIconStyle,
  gitBadgeStyle,
  folderCountStyle,
  fileMetaStyle,
} from "./file-tree-types";
import {
  compactFolderChain,
  nestSiblingFiles,
  nodeMatchesQuery,
  filteredChildren,
  isSameTreePath,
  renameSelectionEndIndex,
  validateInlineTreeRename,
  formatFileMeta,
  formatBytes,
  iconColor,
  fileIcon,
  folderIcon,
} from "./file-tree-helpers";

export const TreeNode = memo(({
  node,
  depth,
  gitMap,
  folderGitMap,
  diagnosticCounts,
  activeAncestors,
  loadingPaths,
  expandedPaths,
  query,
  workingDirectory,
  activeEditorPath,
  density,
  onToggleExpanded,
  onContextMenu,
  onNavigate,
  onMovePath,
  cutPath,
  compactFolders = false,
  fileNesting = false,
  nestedChildren,
  selectedPaths,
  onMultiSelect,
  renamingPath,
  onStartInlineRename,
  onCancelInlineRename,
  onCommitInlineRename,
}: {
  node: WorkspaceTreeNode;
  depth: number;
  gitMap: Map<string, GitStatus>;
  folderGitMap?: Map<string, GitStatus>;
  diagnosticCounts?: ReadonlyMap<string, { errors: number; warnings: number }>;
  activeAncestors?: ReadonlySet<string>;
  loadingPaths: Set<string>;
  expandedPaths: Set<string>;
  query: string;
  workingDirectory: string;
  activeEditorPath: string | null;
  density: ExplorerDensity;
  onToggleExpanded: (path: string, shouldLoad?: boolean, chainPaths?: readonly string[]) => void;
  onContextMenu: (menu: ContextMenuState) => void;
  onNavigate?: () => void;
  onMovePath?: (sourcePath: string, sourceIsDir: boolean, targetDirPath: string) => void;
  cutPath?: string | null;
  compactFolders?: boolean;
  fileNesting?: boolean;
  nestedChildren?: WorkspaceTreeNode[];
  selectedPaths?: ReadonlySet<string>;
  onMultiSelect?: (path: string, mods: { metaKey: boolean; ctrlKey: boolean; shiftKey: boolean }) => void;
  renamingPath?: string | null;
  onStartInlineRename?: (path: string) => void;
  onCancelInlineRename?: (path?: string) => void;
  onCommitInlineRename?: (sourcePath: string, newName: string) => Promise<boolean>;
}) => {
  const { t: tr, locale } = useI18n();
  const isCode = useAppStore(state => state.appMode === "code");
  const [isDropTarget, setIsDropTarget] = useState(false);
  const [draftName, setDraftName] = useState("");
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const submittingRenameRef = useRef(false);
  const suppressBlurRef = useRef(false);
  const blurredAttemptRef = useRef<number | null>(null);
  const renameAttemptRef = useRef(0);
  const renameSelectionStateRef = useRef<"prefix" | "all" | "suffix">("prefix");
  const renameFocusRafRef = useRef<number | null>(null);
  const cancelPendingRenameFocus = () => {
    if (renameFocusRafRef.current !== null) {
      cancelAnimationFrame(renameFocusRafRef.current);
      renameFocusRafRef.current = null;
    }
  };
  const hasQuery = query.trim().length > 0;
  const compacted = useMemo(
    () => (compactFolders && node.is_dir && !hasQuery
      ? compactFolderChain(node, query)
      : { displayName: node.name, leafNode: node, chainPaths: [node.path] }),
    [compactFolders, node, hasQuery, query],
  );
  const targetNode = compacted.leafNode;
  const displayName = compacted.displayName;
  const isRenaming = Boolean(renamingPath && isSameTreePath(renamingPath, targetNode.path, workingDirectory));
  useEffect(() => {
    if (!isRenaming) return;
    setDraftName(targetNode.name);
    submittingRenameRef.current = false;
    suppressBlurRef.current = false;
    blurredAttemptRef.current = null;
    renameSelectionStateRef.current = "prefix";
    const mountAttempt = renameAttemptRef.current;
    cancelPendingRenameFocus();
    renameFocusRafRef.current = requestAnimationFrame(() => {
      renameFocusRafRef.current = null;
      const input = renameInputRef.current;
      if (
        !input
        || !input.isConnected
        || renameAttemptRef.current !== mountAttempt
        || blurredAttemptRef.current !== null
        || hasActiveFocusTrap()
      ) {
        return;
      }
      input.focus();
      input.setSelectionRange(0, renameSelectionEndIndex(targetNode.name, targetNode.is_dir));
    });
    return () => {
      cancelPendingRenameFocus();
      renameAttemptRef.current += 1;
      suppressBlurRef.current = false;
      blurredAttemptRef.current = null;
      renameSelectionStateRef.current = "prefix";
    };
  }, [isRenaming, targetNode.is_dir, targetNode.name, targetNode.path]);
  const expanded = compacted.chainPaths.some((p) => expandedPaths.has(p))
    || (hasQuery && nodeMatchesQuery(targetNode, query));
  const hasNestedChildren = Boolean(!targetNode.is_dir && nestedChildren && nestedChildren.length > 0);
  const nestedExpanded = hasNestedChildren && (hasQuery || expandedPaths.has(targetNode.path));
  const loading = compacted.chainPaths.some((p) => loadingPaths.has(p));
  const selected = !targetNode.is_dir && isSameTreePath(activeEditorPath, targetNode.path, workingDirectory);
  const multiSelected = Boolean(selectedPaths && selectedPaths.has(targetNode.path));
  const isHighlighted = selected || multiSelected;
  const isCut = Boolean(cutPath && isSameTreePath(cutPath, targetNode.path, workingDirectory));
  const draggable = targetNode.path !== "." && !isSameTreePath(targetNode.path, workingDirectory, workingDirectory);
  // filteredChildren walks + sorts the child list; compute it once per render
  // instead of twice (childCount badge + the recursive map below).
  const visibleChildren = useMemo(() => filteredChildren(targetNode, query), [targetNode, query]);
  const visibleNestedEntries = useMemo(
    () => (fileNesting && !hasQuery
      ? nestSiblingFiles(visibleChildren)
      : visibleChildren.map((child) => ({ node: child, nestedChildren: [] }))),
    [fileNesting, hasQuery, visibleChildren],
  );
  const childCount = targetNode.is_dir ? visibleChildren.length : 0;
  const nodePathKey = workspaceFilePathComparisonKey(targetNode.path, workingDirectory);
  const gitStatus = gitMap.get(nodePathKey);
  const folderGitStatus = targetNode.is_dir ? folderGitMap?.get(nodePathKey) : undefined;
  const diagnostic = diagnosticCounts?.get(nodePathKey);
  const diagnosticErrors = diagnostic?.errors ?? 0;
  const diagnosticWarnings = diagnostic?.warnings ?? 0;
  const diagnosticToneColor = diagnosticErrors > 0
    ? "var(--state-danger)"
    : diagnosticWarnings > 0
      ? "var(--state-warning)"
      : undefined;
  const isActiveAncestor = targetNode.is_dir && Boolean(activeAncestors?.has(nodePathKey));
  const toggleChainPaths = compacted.chainPaths.length > 1 ? compacted.chainPaths : undefined;
  const toggle = () => {
    if (targetNode.is_dir) {
      if (toggleChainPaths) {
        onToggleExpanded(targetNode.path, !expanded && (targetNode.children?.length ?? 0) === 0, toggleChainPaths);
      } else {
        onToggleExpanded(targetNode.path, !expanded && (targetNode.children?.length ?? 0) === 0);
      }
    }
  };

  const openFile = (preserveFocus = false) => {
    if (!targetNode.is_dir) {
      useAppStore.getState().openEditorFile(targetNode.path, targetNode.name, { exact: true, preview: true, preserveFocus });
      onNavigate?.();
    }
  };

  const handleContextMenu = (e: ReactMouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    onContextMenu({ x: e.clientX, y: e.clientY, path: targetNode.path, isDir: targetNode.is_dir });
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (isRenaming) return;
    if (isImeComposingEvent(e)) {
      if (e.key === "Escape") e.stopPropagation();
      return;
    }
    if (e.defaultPrevented) return;
    if (
      e.key === "F2"
      && onStartInlineRename
      && targetNode.path !== "."
      && !isSameTreePath(targetNode.path, workingDirectory, workingDirectory)
    ) {
      e.preventDefault();
      e.stopPropagation();
      onStartInlineRename(targetNode.path);
    } else if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      targetNode.is_dir ? toggle() : openFile();
    } else if (e.key === "ArrowRight" && targetNode.is_dir && !expanded) {
      e.preventDefault();
      if (toggleChainPaths) {
        onToggleExpanded(targetNode.path, (targetNode.children?.length ?? 0) === 0, toggleChainPaths);
      } else {
        onToggleExpanded(targetNode.path, (targetNode.children?.length ?? 0) === 0);
      }
    } else if (e.key === "ArrowLeft" && targetNode.is_dir && expanded) {
      e.preventDefault();
      if (toggleChainPaths) {
        onToggleExpanded(targetNode.path, false, toggleChainPaths);
      } else {
        onToggleExpanded(targetNode.path, false);
      }
    } else if (e.key === "ArrowRight" && hasNestedChildren && !nestedExpanded) {
      e.preventDefault();
      onToggleExpanded(targetNode.path, false);
    } else if (e.key === "ArrowLeft" && hasNestedChildren && nestedExpanded) {
      e.preventDefault();
      onToggleExpanded(targetNode.path, false);
    }
  };

  const canDropHere = (payload: FileTreeDragPayload | null): payload is FileTreeDragPayload => {
    if (!targetNode.is_dir || !onMovePath || !payload) return false;
    if (!workspaceRootsEqual(payload.workspaceRoot, workingDirectory)) return false;
    return resolveDropOrPasteTarget(payload.path, payload.isDir, targetNode.path, workingDirectory, "move") !== null;
  };

  return (
    <div>
      <div
        role="treeitem"
        tabIndex={0}
        className="tree-node-hover file-tree-row"
        draggable={draggable}
        data-density={density}
        data-dir={targetNode.is_dir || undefined}
        data-selected={selected || undefined}
        data-multi-selected={multiSelected || undefined}
        data-cut={isCut || undefined}
        data-drop-target={isDropTarget || undefined}
        aria-expanded={targetNode.is_dir ? expanded : hasNestedChildren ? nestedExpanded : undefined}
        aria-selected={isHighlighted}
        aria-level={depth + 1}
        data-tree-path={targetNode.path}
        onClick={(e) => {
          if ((e.metaKey || e.ctrlKey || e.shiftKey) && onMultiSelect) {
            e.preventDefault();
            e.stopPropagation();
            onMultiSelect(targetNode.path, {
              metaKey: e.metaKey,
              ctrlKey: e.ctrlKey,
              shiftKey: e.shiftKey,
            });
            return;
          }
          if (onMultiSelect) {
            onMultiSelect(targetNode.path, { metaKey: false, ctrlKey: false, shiftKey: false });
          }
          targetNode.is_dir ? toggle() : openFile(true);
        }}
        onDoubleClick={() => { if (!targetNode.is_dir) useAppStore.getState().openEditorFile(targetNode.path, targetNode.name, { exact: true, preview: false }); }}
        onKeyDown={handleKeyDown}
        onContextMenu={handleContextMenu}
        onPointerDown={() => {
          if (!draggable || targetNode.is_dir || !isDesktop()) return;
          const rawPath = targetNode.path;
          const isAbs = rawPath.startsWith("/") || /^[A-Za-z]:[\\/]/.test(rawPath);
          const normalizedRoot = normalizeWorkspacePath(workingDirectory);
          const absolutePath = isAbs
            ? rawPath
            : normalizedRoot
              ? `${normalizedRoot.replace(/\/+$/, "")}/${rawPath.replace(/^[./\\]+/, "")}`
              : rawPath;
          void fsPrepareDrag(absolutePath);
        }}
        onDragStart={(e) => {
          if (!draggable) return;
          if (e.altKey && !targetNode.is_dir && desktop()?.fs?.startDrag) {
            const rawPath = targetNode.path;
            const isAbs = rawPath.startsWith("/") || /^[A-Za-z]:[\\/]/.test(rawPath);
            const normalizedRoot = normalizeWorkspacePath(workingDirectory);
            const absolutePath = isAbs
              ? rawPath
              : normalizedRoot
                ? `${normalizedRoot.replace(/\/+$/, "")}/${rawPath.replace(/^[./\\]+/, "")}`
                : rawPath;
            const started = desktop()?.fs?.startDrag?.(absolutePath);
            if (started !== false) {
              e.preventDefault();
              clearActiveTreeDrag();
              return;
            }
          }
          const payload: FileTreeDragPayload = {
            path: targetNode.path,
            isDir: targetNode.is_dir,
            workspaceRoot: workingDirectory,
          };
          setActiveTreeDrag(payload);
          if (e.dataTransfer) {
            e.dataTransfer.effectAllowed = "move";
            e.dataTransfer.setData(FILE_TREE_DRAG_MIME, JSON.stringify(payload));
          }
        }}
        onDragEnd={() => {
          clearActiveTreeDrag();
          setIsDropTarget(false);
        }}
        onDragOver={(e) => {
          const payload = readTreeDragPayload(e.dataTransfer);
          if (!canDropHere(payload)) return;
          e.preventDefault();
          e.stopPropagation();
          if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
          if (!isDropTarget) setIsDropTarget(true);
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
            setIsDropTarget(false);
          }
        }}
        onDrop={(e) => {
          const payload = readTreeDragPayload(e.dataTransfer);
          setIsDropTarget(false);
          if (!canDropHere(payload)) return;
          e.preventDefault();
          e.stopPropagation();
          clearActiveTreeDrag();
          onMovePath?.(payload.path, payload.isDir, targetNode.path);
        }}
        title={formatFileMeta(targetNode)}
        style={{
          "--tree-depth": depth,
          height: ROW_HEIGHT[density],
          borderRadius: 4,
          paddingLeft: 6 + depth * 8,
        } as CSSProperties}
      >
        <span className="file-tree-chevron" style={treeChevronStyle} aria-hidden={!hasNestedChildren || undefined}>
          {targetNode.is_dir ? (
            <ChevronRight size={13} style={{ transform: expanded ? "rotate(90deg)" : "rotate(0deg)", transition: "transform var(--transition-fast)" }} />
          ) : hasNestedChildren ? (
            <span
              role="button"
              tabIndex={-1}
              aria-label={nestedExpanded ? tr("折叠嵌套文件") : tr("展开嵌套文件")}
              aria-expanded={nestedExpanded}
              onClick={(e) => {
                e.stopPropagation();
                onToggleExpanded(targetNode.path, false);
              }}
              style={{ display: "inline-flex", alignItems: "center", justifyContent: "center" }}
            >
              <ChevronRight size={13} style={{ transform: nestedExpanded ? "rotate(90deg)" : "rotate(0deg)", transition: "transform var(--transition-fast)" }} />
            </span>
          ) : (
            <span style={{ width: 13 }} />
          )}
        </span>
        <span style={{ ...treeIconStyle, color: iconColor(targetNode) }} aria-hidden="true">
          {targetNode.is_dir
            ? expanded
              ? folderIcon(true, 16, targetNode.name)
              : folderIcon(false, 16, targetNode.name)
            : fileIcon(targetNode.name, { size: 16, code: isCode })}
        </span>
        {isRenaming ? (
          <input
            ref={renameInputRef}
            type="text"
            value={draftName}
            aria-label={tr("重命名")}
            data-inline-rename-input="true"
            onChange={(e) => setDraftName(e.target.value)}
            onClick={(e) => e.stopPropagation()}
            onDoubleClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (isImeComposingEvent(e) || e.defaultPrevented) return;
              if (e.key === "F2" && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
                const value = e.currentTarget.value;
                const dotIndex = value.lastIndexOf(".");
                if (targetNode.is_dir || dotIndex === -1) return;
                e.preventDefault();
                if (renameSelectionStateRef.current === "prefix") {
                  renameSelectionStateRef.current = "all";
                  e.currentTarget.setSelectionRange(0, value.length);
                } else if (renameSelectionStateRef.current === "all") {
                  renameSelectionStateRef.current = "suffix";
                  e.currentTarget.setSelectionRange(dotIndex + 1, value.length);
                } else {
                  renameSelectionStateRef.current = "prefix";
                  e.currentTarget.setSelectionRange(0, dotIndex);
                }
              } else if (e.key === "Escape") {
                e.preventDefault();
                cancelPendingRenameFocus();
                renameAttemptRef.current += 1;
                blurredAttemptRef.current = null;
                submittingRenameRef.current = false;
                const treeRow = e.currentTarget.closest<HTMLElement>('[role="treeitem"]');
                onCancelInlineRename?.(targetNode.path);
                if (!hasActiveFocusTrap()) {
                  suppressBlurRef.current = true;
                  try {
                    treeRow?.focus();
                  } finally {
                    suppressBlurRef.current = false;
                  }
                }
              } else if (e.key === "Enter") {
                e.preventDefault();
                cancelPendingRenameFocus();
                if (submittingRenameRef.current) return;
                const result = validateInlineTreeRename(draftName, targetNode.name);
                if (!result.ok) {
                  if (result.reason === "invalid") {
                    pushToast(tr("文件名不能包含路径分隔符或遍历模式。"), "warning", 3000);
                    return;
                  }
                  renameAttemptRef.current += 1;
                  blurredAttemptRef.current = null;
                  const treeRow = e.currentTarget.closest<HTMLElement>('[role="treeitem"]');
                  onCancelInlineRename?.(targetNode.path);
                  if (!hasActiveFocusTrap()) {
                    suppressBlurRef.current = true;
                    try {
                      treeRow?.focus();
                    } finally {
                      suppressBlurRef.current = false;
                    }
                  }
                  return;
                }
                const attemptId = ++renameAttemptRef.current;
                const input = e.currentTarget;
                submittingRenameRef.current = true;
                blurredAttemptRef.current = null;
                void (async () => {
                  try {
                    let renamed: boolean | undefined;
                    try {
                      renamed = await onCommitInlineRename?.(targetNode.path, result.name);
                    } catch {
                      renamed = false;
                    }
                    if (renamed === false && renameAttemptRef.current === attemptId) {
                      if (blurredAttemptRef.current === attemptId) {
                        onCancelInlineRename?.(targetNode.path);
                      } else if (
                        renameInputRef.current === input
                        && input.isConnected
                        && !hasActiveFocusTrap()
                      ) {
                        input.focus();
                      }
                    }
                  } finally {
                    if (renameAttemptRef.current === attemptId) {
                      submittingRenameRef.current = false;
                      blurredAttemptRef.current = null;
                    }
                  }
                })();
              }
            }}
            onBlur={(e) => {
              if (suppressBlurRef.current) return;
              cancelPendingRenameFocus();
              if (submittingRenameRef.current) {
                if (e.relatedTarget !== null || document.activeElement !== e.currentTarget) {
                  blurredAttemptRef.current = renameAttemptRef.current;
                }
                return;
              }
              onCancelInlineRename?.(targetNode.path);
            }}
            style={{
              flex: 1,
              minWidth: 0,
              height: 20,
              padding: "0 4px",
              fontSize: "var(--text-xs)",
              lineHeight: "18px",
              fontFamily: "var(--font-ui)",
              color: "var(--text-primary)",
              background: "var(--surface-input)",
              border: "1px solid var(--accent-primary)",
              borderRadius: 3,
              outline: "none",
            }}
          />
        ) : (
          <span style={{
            flex: 1,
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
            fontSize: "13px",
            lineHeight: "20px",
            fontFamily: "var(--font-ui)",
            color: diagnosticToneColor ?? (gitStatus ? GIT_STATUS_COLOR[gitStatus] : undefined),
            fontWeight: isHighlighted ? 600 : 400,
          }}>
            {displayName}
          </span>
        )}
        {targetNode.is_dir && childCount > 0 && density === "comfortable" && (
          <span style={folderCountStyle}>{childCount}</span>
        )}
        {typeof targetNode.size_bytes === "number" && !targetNode.is_dir && density === "comfortable" && !gitStatus && !diagnosticToneColor && (
          <span style={fileMetaStyle}>{formatBytes(targetNode.size_bytes)}</span>
        )}
        {(diagnosticErrors > 0 || diagnosticWarnings > 0) && (!targetNode.is_dir || !expanded) && (
          <span
            className="file-tree-diagnostic-badge"
            data-severity={diagnosticErrors > 0 ? "error" : "warning"}
            aria-label={
              diagnosticErrors > 0
                ? (locale === "en-US" ? `${diagnosticErrors} error(s)` : `${diagnosticErrors} 个错误`)
                : (locale === "en-US" ? `${diagnosticWarnings} warning(s)` : `${diagnosticWarnings} 个警告`)
            }
            title={
              diagnosticErrors > 0
                ? (locale === "en-US" ? `${diagnosticErrors} error(s)` : `${diagnosticErrors} 个错误`)
                : (locale === "en-US" ? `${diagnosticWarnings} warning(s)` : `${diagnosticWarnings} 个警告`)
            }
          >
            {(diagnosticErrors > 0 ? diagnosticErrors : diagnosticWarnings) > 9
              ? "9+"
              : (diagnosticErrors > 0 ? diagnosticErrors : diagnosticWarnings)}
          </span>
        )}
        {gitStatus && (
          <span style={{ ...gitBadgeStyle, color: GIT_STATUS_COLOR[gitStatus] }}>
            {GIT_STATUS_LABEL[gitStatus]}
          </span>
        )}
        {!gitStatus && !expanded && folderGitStatus && (
          <span
            className="file-tree-folder-git-dot"
            style={{ background: GIT_STATUS_COLOR[folderGitStatus] }}
            aria-label={locale === "en-US" ? "Contains uncommitted changes" : "包含未提交变更"}
            title={locale === "en-US" ? "Contains uncommitted changes" : "包含未提交变更"}
          />
        )}
        {loading && (
          <span role="status" aria-label={tr("正在加载 {v0}", { v0: targetNode.name })} style={{ color: "var(--text-muted)", flexShrink: 0, display: "inline-flex" }}>
            <LoaderCircle size={14} className="animate-spin" aria-hidden="true" />
          </span>
        )}
      </div>
      {expanded && targetNode.children && (
        <div style={{ position: "relative" }}>
          {depth >= 0 && (
            <span
              className="file-tree-indent-guide"
              data-active={isActiveAncestor || undefined}
              style={{
                position: "absolute",
                left: 16 + depth * 8,
                top: 0,
                bottom: 0,
                width: 1,
                pointerEvents: "none",
              }}
            />
          )}
          {visibleNestedEntries.map(({ node: child, nestedChildren: childNested }) => (
            <TreeNode
              key={child.path}
              node={child}
              depth={depth + 1}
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
              onToggleExpanded={onToggleExpanded}
              onContextMenu={onContextMenu}
              onNavigate={onNavigate}
              onMovePath={onMovePath}
              cutPath={cutPath}
              compactFolders={compactFolders}
              fileNesting={fileNesting}
              nestedChildren={childNested}
              selectedPaths={selectedPaths}
              onMultiSelect={onMultiSelect}
              renamingPath={renamingPath}
              onStartInlineRename={onStartInlineRename}
              onCancelInlineRename={onCancelInlineRename}
              onCommitInlineRename={onCommitInlineRename}
            />
          ))}
        </div>
      )}
      {!targetNode.is_dir && nestedExpanded && nestedChildren && (
        <div style={{ position: "relative" }}>
          <span
            className="file-tree-indent-guide"
            style={{
              position: "absolute",
              left: 16 + depth * 8,
              top: 0,
              bottom: 0,
              width: 1,
              pointerEvents: "none",
            }}
          />
          {nestedChildren.map((child) => (
            <TreeNode
              key={child.path}
              node={child}
              depth={depth + 1}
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
              onToggleExpanded={onToggleExpanded}
              onContextMenu={onContextMenu}
              onNavigate={onNavigate}
              onMovePath={onMovePath}
              cutPath={cutPath}
              compactFolders={compactFolders}
              fileNesting={fileNesting}
              selectedPaths={selectedPaths}
              onMultiSelect={onMultiSelect}
              renamingPath={renamingPath}
              onStartInlineRename={onStartInlineRename}
              onCancelInlineRename={onCancelInlineRename}
              onCommitInlineRename={onCommitInlineRename}
            />
          ))}
        </div>
      )}
    </div>
  );
});
