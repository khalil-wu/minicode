import { useAppStore } from "../stores";
import { workspaceFilePathComparisonKey } from "../lib/workspace-path";
import {
  type GitStatus,
  type FileSearchResult,
  type ContextMenuState,
  GIT_STATUS_COLOR,
  GIT_STATUS_LABEL,
  treeIconStyle,
  gitBadgeStyle,
} from "./file-tree-types";
import {
  isSameTreePath,
  iconColor,
  fileIcon,
  folderIcon,
  workspaceLabel,
} from "./file-tree-helpers";

export const SearchResultRow = ({
  result,
  gitMap,
  activeEditorPath,
  workingDirectory,
  onContextMenu,
  onNavigate,
}: {
  result: FileSearchResult;
  gitMap: Map<string, GitStatus>;
  activeEditorPath: string | null;
  workingDirectory: string;
  onContextMenu: (menu: ContextMenuState) => void;
  onNavigate?: () => void;
}) => {
  const selected = isSameTreePath(activeEditorPath, result.path, workingDirectory);
  const isDir = result.kind === "folder";
  const gitStatus = gitMap.get(workspaceFilePathComparisonKey(result.path, workingDirectory));
  const parent = result.path.replace(/\\/g, "/").split("/").slice(0, -1).join("/");
  const openResult = (preserveFocus = false) => {
    if (isDir) {
      useAppStore.getState().requestFileTreeReveal(result.path, "folder");
      return;
    }
    useAppStore.getState().openEditorFile(result.path, result.name, { exact: true, preview: true, preserveFocus });
    onNavigate?.();
  };
  return (
    <div
      role="treeitem"
      tabIndex={0}
      className="tree-node-hover file-tree-row file-tree-search-row"
      data-selected={selected || undefined}
      data-dir={isDir || undefined}
      aria-selected={selected}
      aria-level={1}
      data-tree-path={result.path}
      title={result.path}
      onClick={() => openResult(true)}
      onDoubleClick={() => {
        if (!isDir) useAppStore.getState().openEditorFile(result.path, result.name, { exact: true, preview: false });
      }}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          openResult();
        }
      }}
      onContextMenu={(event) => {
        event.preventDefault();
        onContextMenu({ x: event.clientX, y: event.clientY, path: result.path, isDir });
      }}
      style={{ height: 22, borderRadius: 4, paddingLeft: 6 }}
    >
      <span style={{ ...treeIconStyle, color: isDir ? "var(--mc-icon-folder, var(--text-secondary))" : iconColor({ name: result.name, path: result.path, is_dir: false }) }} aria-hidden="true">
        {isDir ? folderIcon(false, 15, result.name) : fileIcon(result.name)}
      </span>
      <span className="file-tree-search-copy">
        <span className="file-tree-search-name" style={gitStatus ? { color: GIT_STATUS_COLOR[gitStatus] } : undefined}>{result.name}</span>
        <span className="file-tree-search-path">{parent || workspaceLabel(workingDirectory)}</span>
      </span>
      {gitStatus && (
        <span style={{ ...gitBadgeStyle, color: GIT_STATUS_COLOR[gitStatus] }}>
          {GIT_STATUS_LABEL[gitStatus]}
        </span>
      )}
    </div>
  );
};
