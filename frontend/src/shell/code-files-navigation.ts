import { useAppStore } from "../stores";
import type { AppStore } from "../stores/types";
import { pickWorkspaceDirectory } from "../desktop/runtime";
import { currentFileWorkspaceOwner, fileWorkspaceScope } from "../protocol/file-workspace";
import { parseLocalFileUrl } from "../lib/network-target";
import { workspaceRootsEqual } from "../lib/workspace-path";

const filesystemRoot = (path: string) => {
  const url = parseLocalFileUrl(path);
  if (!url) return path;
  try { return decodeURIComponent(url.pathname).replace(/^\/([a-z]:\/)/i, "$1"); }
  catch { return path; }
};
const sameFilesystemRoot = (left: string, right: string) => workspaceRootsEqual(filesystemRoot(left), filesystemRoot(right));

export function shouldReuseCodeExplorerForFiles(state: AppStore): boolean {
  if (state.appMode !== "code" || state.pendingConversationSwitchId || !state.workingDirectory
    || !state.panelSlots.some(slot => slot.kind === "editor")) return false;
  const owner = currentFileWorkspaceOwner(state);
  const root = state.fileBrowserRoots[fileWorkspaceScope(state)] ?? owner.browserRoot;
  return sameFilesystemRoot(root, state.workingDirectory) && sameFilesystemRoot(owner.executionCwd, state.workingDirectory);
}

export function reuseCodeExplorerForFiles() {
  const state = useAppStore.getState();
  if (!shouldReuseCodeExplorerForFiles(state)) return;
  state.setRightPanelOpen(false);
  state.requestFileTreeReveal(state.workingDirectory, "folder");
}

/** Choosing a browser root never moves the conversation's execution owner. */
export async function pickFilesBrowserDirectory(): Promise<boolean> {
  const owner = currentFileWorkspaceOwner(useAppStore.getState());
  const path = await pickWorkspaceDirectory();
  if (!path) return false;
  const state = useAppStore.getState();
  const current = currentFileWorkspaceOwner(state);
  if (state.pendingConversationSwitchId || current.scopeId !== owner.scopeId
    || current.environmentId !== owner.environmentId || !workspaceRootsEqual(current.executionCwd, owner.executionCwd)) return false;
  state.setFileBrowserRoot(owner.scopeId, path);
  return true;
}
