import { useSyncExternalStore } from "react";
import { copyWorkspacePath, renameWorkspacePath } from "../protocol/workspace";
import { workspaceFileOwner } from "../protocol/workspace-owner";
import { isPathInsideTreeRoot, isSameTreePath, joinWorkspacePath } from "./file-tree-helpers";

export interface FileTreeClipboardEntry {
  mode: "cut" | "copy";
  path: string;
  isDir: boolean;
  workspaceRoot: string;
}

export interface FileTreeDragPayload {
  path: string;
  isDir: boolean;
  workspaceRoot: string;
}

export const FILE_TREE_DRAG_MIME = "application/x-minicode-tree-path";

let clipboardEntry: FileTreeClipboardEntry | null = null;
let activeDragPayload: FileTreeDragPayload | null = null;
const clipboardListeners = new Set<() => void>();

function notifyClipboardListeners() {
  for (const listener of clipboardListeners) {
    listener();
  }
}

export function getFileTreeClipboard(): FileTreeClipboardEntry | null {
  return clipboardEntry;
}

export function setFileTreeClipboard(entry: FileTreeClipboardEntry | null): void {
  clipboardEntry = entry;
  notifyClipboardListeners();
}

export function clearFileTreeClipboard(): void {
  if (!clipboardEntry) return;
  clipboardEntry = null;
  notifyClipboardListeners();
}

export function subscribeFileTreeClipboard(listener: () => void): () => void {
  clipboardListeners.add(listener);
  return () => {
    clipboardListeners.delete(listener);
  };
}

export function useFileTreeClipboard(): FileTreeClipboardEntry | null {
  return useSyncExternalStore(subscribeFileTreeClipboard, getFileTreeClipboard, getFileTreeClipboard);
}

export function setActiveTreeDrag(payload: FileTreeDragPayload | null): void {
  activeDragPayload = payload;
}

export function getActiveTreeDrag(): FileTreeDragPayload | null {
  return activeDragPayload;
}

export function clearActiveTreeDrag(): void {
  activeDragPayload = null;
}

export function readTreeDragPayload(
  dataTransfer?: { getData?: (format: string) => string } | null,
): FileTreeDragPayload | null {
  const raw = dataTransfer?.getData?.(FILE_TREE_DRAG_MIME);
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as Partial<FileTreeDragPayload>;
      if (typeof parsed.path === "string" && typeof parsed.isDir === "boolean" && typeof parsed.workspaceRoot === "string") {
        return { path: parsed.path, isDir: parsed.isDir, workspaceRoot: parsed.workspaceRoot };
      }
    } catch {
      // Fallback to module-level drag payload below.
    }
  }
  return getActiveTreeDrag();
}

function isAbsoluteWorkspacePath(path: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(path) || path.startsWith("/") || path.startsWith("\\");
}

function resolveTargetDirJoinRoot(targetDirPath: string, workspaceRoot: string, sourcePath: string): string {
  const cleanDir = targetDirPath.replace(/[\\/]+$/, "");
  if (cleanDir && cleanDir !== ".") {
    return isAbsoluteWorkspacePath(sourcePath) && !isAbsoluteWorkspacePath(cleanDir)
      ? joinWorkspacePath(workspaceRoot, cleanDir)
      : cleanDir;
  }
  return isAbsoluteWorkspacePath(sourcePath) ? workspaceRoot : ".";
}

function buildTargetPathInDir(dirPath: string, fileName: string): string {
  if (!dirPath || dirPath === ".") return fileName;
  return joinWorkspacePath(dirPath, fileName);
}

function splitNameAndExtension(name: string, isDir: boolean): { stem: string; ext: string } {
  if (isDir) return { stem: name, ext: "" };
  const dotIndex = name.lastIndexOf(".");
  if (dotIndex <= 0) return { stem: name, ext: "" };
  return { stem: name.slice(0, dotIndex), ext: name.slice(dotIndex) };
}

export function buildCopyTargetPath(
  desiredPath: string,
  isDir: boolean,
  attempt: number,
): string {
  if (attempt <= 0) return desiredPath;
  const normalized = desiredPath.replace(/\\/g, "/");
  const slashIndex = normalized.lastIndexOf("/");
  const dir = slashIndex >= 0 ? desiredPath.slice(0, slashIndex) : "";
  const fileName = slashIndex >= 0 ? desiredPath.slice(slashIndex + 1) : desiredPath;
  const { stem, ext } = splitNameAndExtension(fileName, isDir);
  const suffix = attempt === 1 ? " copy" : ` copy ${attempt}`;
  const candidateName = `${stem}${suffix}${ext}`;
  return dir ? `${dir}/${candidateName}` : candidateName;
}

export function resolveDropOrPasteTarget(
  sourcePath: string,
  sourceIsDir: boolean,
  targetDirPath: string,
  workspaceRoot: string,
  mode: "move" | "copy",
): string | null {
  if (!sourcePath) return null;
  const cleanRoot = workspaceRoot || ".";
  const baseName = sourcePath.split(/[/\\]/).filter(Boolean).pop();
  if (!baseName) return null;
  if (isSameTreePath(sourcePath, cleanRoot, cleanRoot)) return null;

  const resolvedDir = resolveTargetDirJoinRoot(targetDirPath, cleanRoot, sourcePath);
  const desiredPath = buildTargetPathInDir(resolvedDir, baseName);

  const normalizedSource = isAbsoluteWorkspacePath(sourcePath)
    ? sourcePath
    : joinWorkspacePath(cleanRoot, sourcePath);
  const normalizedDir = isAbsoluteWorkspacePath(resolvedDir)
    ? resolvedDir
    : joinWorkspacePath(cleanRoot, resolvedDir === "." ? "" : resolvedDir);

  if (sourceIsDir && isPathInsideTreeRoot(normalizedSource, normalizedDir)) {
    return null;
  }

  if (mode === "move" && isSameTreePath(sourcePath, desiredPath, cleanRoot)) {
    return null;
  }

  if (mode === "copy" && isSameTreePath(sourcePath, desiredPath, cleanRoot)) {
    return buildCopyTargetPath(desiredPath, sourceIsDir, 1);
  }

  return desiredPath;
}

export async function moveWorkspaceTreePath({
  sourcePath,
  newPath,
  workingDirectory,
  shouldContinue,
}: {
  sourcePath: string;
  newPath: string;
  workingDirectory: string;
  shouldContinue?: () => boolean;
}): Promise<boolean> {
  const [{ useAppStore }, { reconcileRestoredEditorTabs, restoreWorkspaceEditorDrafts }] = await Promise.all([
    import("../stores"),
    import("../stores/shared-helpers"),
  ]);
  const restored = await restoreWorkspaceEditorDrafts(workingDirectory);
  if (shouldContinue && !shouldContinue()) return false;
  useAppStore.setState((state) => ({
    editorTabs: reconcileRestoredEditorTabs(state.editorTabs, restored, workingDirectory),
  }));
  const renamed = await renameWorkspacePath(sourcePath, newPath, workingDirectory);
  useAppStore.getState().renameEditorPath(
    sourcePath,
    newPath,
    workingDirectory,
    renamed ? workspaceFileOwner(renamed) : undefined,
  );
  return true;
}

export async function markDeletedPathsInEditor(
  targets: ReadonlyArray<{ path: string; isDir: boolean }>,
  workspaceRoot: string,
): Promise<void> {
  if (!targets.length || !workspaceRoot) return;
  const [{ useAppStore }, { editorPathComparisonKey, editorStateForWorkspace }, { workspaceRootsEqual }] = await Promise.all([
    import("../stores"),
    import("../stores/shared-helpers"),
    import("../lib/workspace-path"),
  ]);
  const state = useAppStore.getState();
  const tabs = workspaceRootsEqual(state.workingDirectory, workspaceRoot)
    ? state.editorTabs
    : editorStateForWorkspace(workspaceRoot).editorTabs;
  if (!tabs.length) return;
  const targetMatches = targets
    .map((target) => ({
      key: editorPathComparisonKey(target.path, workspaceRoot),
      isDir: target.isDir,
    }))
    .filter((entry) => Boolean(entry.key));
  if (!targetMatches.length) return;
  for (const tab of tabs) {
    const tabKey = editorPathComparisonKey(tab.path, workspaceRoot);
    if (!tabKey) continue;
    const affected = targetMatches.some((target) => (
      tabKey === target.key || (target.isDir && tabKey.startsWith(`${target.key}/`))
    ));
    if (affected) {
      state.markTabExternalChanged(tab.path, { workspaceRoot });
    }
  }
}

export async function copyWorkspaceTreePathWithFallback({
  sourcePath,
  targetPath,
  isDir,
  workingDirectory,
}: {
  sourcePath: string;
  targetPath: string;
  isDir: boolean;
  workingDirectory: string;
}): Promise<string> {
  const maxAttempts = 12;
  let candidate = targetPath;
  for (let attempt = 0; attempt <= maxAttempts; attempt++) {
    candidate = buildCopyTargetPath(targetPath, isDir, attempt);
    try {
      await copyWorkspacePath(sourcePath, candidate, workingDirectory);
      return candidate;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const isConflict = /\b409\b|already exists|Target already exists|已存在/i.test(msg);
      if (!isConflict || attempt === maxAttempts) {
        throw error;
      }
    }
  }
  return candidate;
}
