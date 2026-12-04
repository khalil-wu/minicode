import { create } from "zustand";
import { useAppStore } from "../stores";

export type CodeSidebarView = "files" | "search" | "git" | "debug" | "testing";

interface CodeSidebarState {
  activeView: CodeSidebarView;
}

export const useCodeSidebarStore = create<CodeSidebarState>(() => ({
  activeView: "files",
}));

export function setCodeSidebarView(view: CodeSidebarView): void {
  const store = useAppStore.getState();
  if (view === "search") {
    useCodeSidebarStore.setState({ activeView: "search" });
    if (!store.workspaceSearchOpen) store.openWorkspaceSearch();
    if (!store.editorExplorerOpen) store.setEditorExplorerOpen(true);
    return;
  }
  if (store.workspaceSearchOpen) store.closeWorkspaceSearch();
  useCodeSidebarStore.setState({ activeView: view });
  if (!store.editorExplorerOpen) store.setEditorExplorerOpen(true);
}

/** Open the canonical Git / Source Control surface without invoking the removed BottomDock "git" tab. */
export function openWorkspaceGitView(): void {
  const store = useAppStore.getState();
  if (store.appMode === "code") {
    setCodeSidebarView("git");
    return;
  }
  store.setRightStackTab("diff");
  store.setRightPanelOpen(true);
}
