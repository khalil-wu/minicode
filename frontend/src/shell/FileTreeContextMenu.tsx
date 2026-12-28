import { useI18n } from "../i18n";
import { workspaceFileOwner, workspaceHasConversation, workspaceRequestOwner } from "../protocol/workspace-owner";
import { ContextMenu } from "../components/ContextMenu";
import {
  ClipboardPaste,
  Copy,
  Eye,
  FilePenLine,
  FilePlus2,
  FolderOpen,
  FolderPlus,
  Pencil,
  Scissors,
  Trash2,
} from "../lib/icons";
import type { WorkspaceTreeNode } from "../protocol/workspace";
import { useAppStore } from "../stores";
import {
  clearFileTreeClipboard,
  copyWorkspaceTreePathWithFallback,
  markDeletedPathsInEditor,
  moveWorkspaceTreePath,
  resolveDropOrPasteTarget,
  setFileTreeClipboard,
  useFileTreeClipboard,
} from "./file-tree-clipboard";
import { isDesktop, desktop, revealPath } from "../desktop/runtime";
import { normalizeWorkspacePath, workspacePathWithin, workspaceRootsEqual } from "../lib/workspace-path";
import { isTextMediaType } from "../lib/media-types";
import { pushToast } from "../overlays/ToastContainer";
import { copyText } from "../lib/clipboard";
import { openWorkspaceFilePreview } from "../chat/open-attachment-preview";
import {
  createWorkspaceDirectory,
  deleteWorkspacePath,
  writeWorkspaceFile,
} from "../protocol/workspace";
import {
  type ContextMenuState,
} from "./file-tree-types";
import {
  mediaTypeForPath,
  isPreviewableFile,
  joinWorkspacePath,
  parentTreePath,
  normalizeChangePath,
  shouldOpenCreatedFileInEditor,
} from "./file-tree-helpers";

export const FileContextMenu = ({
  menu,
  workingDirectory,
  onRefresh,
  onNavigate,
  onDeleteSelected,
  isDirPath,
  onClose,
}: {
  menu: ContextMenuState;
  workingDirectory: string;
  onRefresh: () => void;
  onNavigate?: () => void;
  onDeleteSelected?: () => void;
  isDirPath?: (path: string) => boolean;
  onClose: () => void;
}) => {
  const { t: tr } = useI18n();
  const clipboard = useFileTreeClipboard();
  // Dialogs can outlive the menu. Check the captured scope once at the UI action
  // boundary, before dispatching a mutation; workspace helpers keep that root.
  const continueMenuAction = () => {
    if (workspaceRootsEqual(workingDirectory, useAppStore.getState().workingDirectory)) return true;
    pushToast(tr("工作区已切换，原文件操作已取消；请在当前工作区重新选择。"), "warning");
    return false;
  };
  const resolveAbsolutePath = (path: string) => normalizeWorkspacePath(joinWorkspacePath(workingDirectory, path));
  const resolveRelativePath = (path: string) => {
    const normalized = normalizeWorkspacePath(path);
    const isAbsolute = normalized.startsWith("/") || /^[A-Za-z]:\//.test(normalized);
    let relative = normalizeChangePath(path);
    if (isAbsolute && workingDirectory && workspacePathWithin(normalized, workingDirectory)) {
      const rootNorm = normalizeWorkspacePath(workingDirectory).replace(/\/+$/, "");
      relative = normalized.length === rootNorm.length ? "." : normalized.slice(rootNorm.length + 1);
    }
    return relative;
  };
  const copyPath = () => {
    void copyText(resolveAbsolutePath(menu.path), tr("路径"), tr("已复制路径"));
  };

  const copyRelativePath = () => {
    void copyText(resolveRelativePath(menu.path), tr("相对路径"), tr("已复制相对路径"));
  };

  const selectedBatch = menu.selectedPaths && menu.selectedPaths.length > 1 ? menu.selectedPaths : null;
  if (selectedBatch) {
    const editableBatch = selectedBatch.filter((path) => !(isDirPath?.(path) ?? false) && isTextMediaType("", path));
    const openSelectedInEditor = () => {
      if (!continueMenuAction()) return;
      const store = useAppStore.getState();
      for (const path of editableBatch) {
        store.openEditorFile(path, path.split(/[/\\]/).pop() ?? path, { exact: true, preview: false });
      }
      onNavigate?.();
    };
    const copyBatchPaths = () => {
      void copyText(selectedBatch.map(resolveAbsolutePath).join("\n"), tr("路径"), tr("已复制路径"));
    };
    const copyBatchRelativePaths = () => {
      void copyText(selectedBatch.map(resolveRelativePath).join("\n"), tr("相对路径"), tr("已复制相对路径"));
    };
    const batchItems = [
      ...(editableBatch.length > 0
        ? [{ label: tr("在编辑器中打开 ({count})", { count: editableBatch.length }), action: openSelectedInEditor, icon: <FilePenLine size={14} /> }]
        : []),
      { label: tr("复制路径 ({count})", { count: selectedBatch.length }), action: copyBatchPaths, icon: <Copy size={14} /> },
      { label: tr("复制相对路径 ({count})", { count: selectedBatch.length }), action: copyBatchRelativePaths, icon: <Copy size={14} /> },
      ...(onDeleteSelected
        ? [{ label: tr("删除 ({count})", { count: selectedBatch.length }), action: onDeleteSelected, icon: <Trash2 size={14} />, danger: true }]
        : []),
    ];
    return (
      <ContextMenu
        className="mc-editor-menu-surface"
        position={{ x: menu.x, y: menu.y }}
        items={batchItems.map(({ action, ...item }) => ({ ...item, onClick: action }))}
        onClose={onClose}
      />
    );
  }

  const openInEditor = () => {
    useAppStore.getState().openEditorFile(menu.path, menu.path.split(/[/\\]/).pop() ?? menu.path, { exact: true });
  };

  const openPreview = () => {
    const name = menu.path.split(/[/\\]/).pop() ?? menu.path;
    openWorkspaceFilePreview({
      path: menu.path,
      name,
      mediaType: mediaTypeForPath(menu.path),
      workspaceRoot: workingDirectory,
    });
  };

  const createChildFile = async () => {
    const { showPrompt, showAlert } = await import("../overlays/DialogService");
    const name = await showPrompt({ title: tr("新建文件"), message: tr("文件名："), placeholder: "example.ts" });
    if (!name) return;
    if (!continueMenuAction()) return;
    const createConversationId = useAppStore.getState().conversationId;
    const createOwner = workspaceRequestOwner();
    const base = menu.path === "." ? "" : menu.path.replace(/[\\/]+$/, "");
    const path = base ? `${base}/${name}` : name;
    const targetPath = isDesktop() ? joinWorkspacePath(workingDirectory, path) : path;
    try {
      await writeWorkspaceFile(targetPath, "", workingDirectory);
      onRefresh();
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

  const createChildFolder = async () => {
    const { showPrompt, showAlert } = await import("../overlays/DialogService");
    const name = await showPrompt({ title: tr("新建文件夹"), message: tr("文件夹名："), placeholder: "components" });
    if (!name) return;
    if (!continueMenuAction()) return;
    const base = menu.path === "." ? "" : menu.path.replace(/[\\/]+$/, "");
    const path = base ? `${base}/${name}` : name;
    const targetPath = isDesktop() ? joinWorkspacePath(workingDirectory, path) : path;
    try {
      await createWorkspaceDirectory(targetPath, workingDirectory);
      onRefresh();
    } catch (error) {
      await showAlert({ title: tr("创建失败"), message: error instanceof Error ? error.message : String(error) });
    }
  };

  const deleteFile = async () => {
    const { showConfirm, showAlert } = await import("../overlays/DialogService");
    const ok = await showConfirm({
      title: tr("删除"),
      message: tr("删除 {v0}？", { v0: menu.path }),
      confirmLabel: tr("删除"),
      danger: true,
    });
    if (!ok) return;
    if (!continueMenuAction()) return;
    try {
      if (isDesktop() && !workspaceHasConversation()) {
        const targetPath = joinWorkspacePath(workingDirectory, menu.path);
        let result = await desktop()?.fs.deletePath(targetPath, menu.isDir, false);
        if (result && "needsConfirmation" in result && result.needsConfirmation) {
          const confirmed = await showConfirm({
            title: tr("确认删除大型目录"),
            message: tr("{v0} 包含 {v1}+ 个项目。将其移到回收站？", { v0: menu.path, v1: result.entryCount }),
            confirmLabel: tr("移到回收站"),
            danger: true,
          });
          if (!confirmed) return;
          if (!continueMenuAction()) return;
          result = await desktop()?.fs.deletePath(targetPath, menu.isDir, true);
        }
        if (!result || !("deleted" in result) || !result.deleted) throw new Error(tr("无法删除：{v0}", { v0: menu.path }));
      } else {
        await deleteWorkspacePath(menu.path, workingDirectory, menu.isDir);
      }
      await markDeletedPathsInEditor([{ path: menu.path, isDir: menu.isDir }], workingDirectory);
      onRefresh();
    } catch (error) {
      await showAlert({ title: tr("删除失败"), message: error instanceof Error ? error.message : tr("无法删除：{v0}", { v0: menu.path }) });
    }
  };

  const renameFile = async () => {
    const { showPrompt, showAlert } = await import("../overlays/DialogService");
    const newName = await showPrompt({
      title: tr("重命名"),
      message: tr("新名称："),
      defaultValue: menu.path.split(/[/\\]/).pop() ?? "",
    });
    if (!newName) return;
    if (!continueMenuAction()) return;
    if (/[/\\]/.test(newName) || newName === ".." || newName.startsWith("../") || newName.startsWith("..\\")) {
      await showAlert({ title: tr("名称无效"), message: tr("文件名不能包含路径分隔符或遍历模式。") });
        return;
    }
    // Renaming the workspace root itself keeps the root path (web mode
    // resolves relative paths against the workspace); use the shared
    // parentTreePath helper instead of a bare regex that mangles it.
    const parent = parentTreePath(menu.path, workingDirectory);
    const isRoot = normalizeChangePath(menu.path) === normalizeChangePath(workingDirectory || ".");
    const newPath = isRoot
      ? menu.path
      : `${parent && parent !== "." ? `${parent}/` : ""}${newName}`;
    try {
      const moved = await moveWorkspaceTreePath({
        sourcePath: menu.path,
        newPath,
        workingDirectory,
        shouldContinue: continueMenuAction,
      });
      if (!moved) return;
      onRefresh();
    } catch (error) {
      await showAlert({ title: tr("重命名失败"), message: error instanceof Error ? error.message : String(error) });
    }
  };

  const pasteTargetDir = menu.isDir ? menu.path : parentTreePath(menu.path, workingDirectory);
  const pasteTargetPath = clipboard && workspaceRootsEqual(clipboard.workspaceRoot, workingDirectory)
    ? resolveDropOrPasteTarget(
      clipboard.path,
      clipboard.isDir,
      pasteTargetDir,
      workingDirectory,
      clipboard.mode === "cut" ? "move" : "copy",
    )
    : null;

  const cutToClipboard = () => {
    setFileTreeClipboard({ mode: "cut", path: menu.path, isDir: menu.isDir, workspaceRoot: workingDirectory });
    pushToast(tr("已剪切"), "info", 1800);
  };

  const copyToClipboard = () => {
    setFileTreeClipboard({ mode: "copy", path: menu.path, isDir: menu.isDir, workspaceRoot: workingDirectory });
    pushToast(tr("已复制"), "info", 1800);
  };

  const pasteFromClipboard = async () => {
    if (!clipboard || !pasteTargetPath) return;
    if (!continueMenuAction()) return;
    const { showAlert } = await import("../overlays/DialogService");
    try {
      if (clipboard.mode === "cut") {
        const moved = await moveWorkspaceTreePath({
          sourcePath: clipboard.path,
          newPath: pasteTargetPath,
          workingDirectory,
          shouldContinue: continueMenuAction,
        });
        if (!moved) return;
        clearFileTreeClipboard();
      } else {
        await copyWorkspaceTreePathWithFallback({
          sourcePath: clipboard.path,
          targetPath: pasteTargetPath,
          isDir: clipboard.isDir,
          workingDirectory,
        });
      }
      onRefresh();
    } catch (error) {
      await showAlert({ title: tr("粘贴失败"), message: error instanceof Error ? error.message : String(error) });
    }
  };

  const revealInExplorer = () => {
    revealPath(menu.path);
  };

  const items = [
    ...(!menu.isDir && isTextMediaType("", menu.path)
      ? [{ label: tr("在编辑器中打开"), action: openInEditor, icon: <FilePenLine size={14} /> }]
      : []),
    ...(!menu.isDir && isPreviewableFile(menu.path) ? [{ label: tr("在预览面板中打开"), action: openPreview, icon: <Eye size={14} /> }] : []),
    ...(menu.isDir ? [
      { label: tr("新建文件…"), action: createChildFile, icon: <FilePlus2 size={14} /> },
      { label: tr("新建文件夹…"), action: createChildFolder, icon: <FolderPlus size={14} /> },
    ] : []),
    ...(isDesktop() ? [{ label: tr("在文件资源管理器中显示"), action: revealInExplorer, icon: <FolderOpen size={14} /> }] : []),
    { label: tr("剪切"), action: cutToClipboard, icon: <Scissors size={14} /> },
    { label: tr("复制"), action: copyToClipboard, icon: <Copy size={14} /> },
    ...(pasteTargetPath ? [{ label: tr("粘贴"), action: pasteFromClipboard, icon: <ClipboardPaste size={14} /> }] : []),
    { label: tr("复制路径"), action: copyPath, icon: <Copy size={14} /> },
    { label: tr("复制相对路径"), action: copyRelativePath, icon: <Copy size={14} /> },
    { label: tr("重命名…"), action: renameFile, icon: <Pencil size={14} /> },
    { label: tr("删除"), action: deleteFile, icon: <Trash2 size={14} />, danger: true },
  ];

  return (
    <ContextMenu
      className="mc-editor-menu-surface"
      position={{ x: menu.x, y: menu.y }}
      items={items.map(({ action, ...item }) => ({ ...item, onClick: action }))}
      onClose={onClose}
    />
  );
};
