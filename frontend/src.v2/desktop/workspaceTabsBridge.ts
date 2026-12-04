import { useSyncExternalStore } from "react";
import { toggleChangesPanel } from "../lib/changes-panel";
import { useAppStore } from "../stores";

export type WorkspaceTabKind =
  | "file"
  | "review"
  | "pullRequest"
  | "conversation"
  | "localSources"
  | "automation";

export interface WorkspaceTabDescriptor {
  id: string;
  index: number;
  kind: WorkspaceTabKind;
  title: string;
  subtitle?: string;
  active: boolean;
  activate: () => void;
}

interface WorkspaceTabsOverlayState {
  open: boolean;
  filterKind: WorkspaceTabKind | "all";
}

let overlayState: WorkspaceTabsOverlayState = {
  open: false,
  filterKind: "all",
};

const listeners = new Set<() => void>();
const notify = () => {
  for (const listener of listeners) listener();
};

export function subscribeWorkspaceTabsOverview(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getWorkspaceTabsOverviewState(): WorkspaceTabsOverlayState {
  return overlayState;
}

export function useWorkspaceTabsOverviewOpen(): boolean {
  return useSyncExternalStore(
    subscribeWorkspaceTabsOverview,
    () => overlayState.open,
    () => false,
  );
}

export function openWorkspaceTabsOverview(filterKind: WorkspaceTabKind | "all" = "all"): void {
  overlayState = { open: true, filterKind };
  notify();
}

export function closeWorkspaceTabsOverview(): void {
  if (!overlayState.open) return;
  overlayState = { ...overlayState, open: false };
  notify();
}

export function toggleWorkspaceTabsOverview(): boolean {
  const next = !overlayState.open;
  overlayState = { ...overlayState, open: next };
  notify();
  return next;
}

export function openWorkspaceReviewTab(): void {
  const state = useAppStore.getState();
  const maximizedEditor = state.appMode === "code"
    ? state.panelSlots.find((slot) => slot.maximized && slot.kind !== "chat")
    : undefined;
  if (maximizedEditor) {
    state.togglePanelMaximized(maximizedEditor.id);
  }
  state.setRightStackTab("diff");
  if (!useAppStore.getState().rightPanelOpen) {
    useAppStore.setState({ rightPanelOpen: true });
  }
}

export function toggleWorkspaceReviewTab(): void {
  toggleChangesPanel();
}

export function listFocusableWorkspaceTabs(): WorkspaceTabDescriptor[] {
  const state = useAppStore.getState();
  const items: WorkspaceTabDescriptor[] = [];

  for (const tab of state.workspaceFileTabs) {
    items.push({
      id: `file:${tab.id}`,
      index: items.length + 1,
      kind: "file",
      title: tab.title || tab.path.split(/[/\\]/).pop() || tab.path,
      subtitle: tab.path,
      active: state.rightPanelOpen && state.rightStackTab === tab.id,
      activate: () => {
        useAppStore.getState().activateWorkspaceFileTab(tab.id);
      },
    });
  }

  for (const editorTab of state.editorTabs) {
    const alreadyCovered = state.workspaceFileTabs.some(
      (fileTab) => fileTab.path === editorTab.path,
    );
    if (alreadyCovered) continue;
    items.push({
      id: `editor:${editorTab.path}`,
      index: items.length + 1,
      kind: "file",
      title: editorTab.path.split(/[/\\]/).pop() || editorTab.path,
      subtitle: editorTab.path,
      active: state.activeTabPath === editorTab.path,
      activate: () => {
        const s = useAppStore.getState();
        s.setActiveTab(editorTab.path);
        if (s.appMode !== "code") s.setAppMode("code");
      },
    });
  }

  items.push({
    id: "review:diff",
    index: items.length + 1,
    kind: "review",
    title: "Review",
    subtitle: state.workingDirectory || "Changes",
    active: state.rightPanelOpen && state.rightStackTab === "diff",
    activate: () => openWorkspaceReviewTab(),
  });

  items.push({
    id: "sources:local",
    index: items.length + 1,
    kind: "localSources",
    title: "Local Sources",
    subtitle: `${state.messages.length} messages`,
    active: state.rightPanelOpen && state.rightStackTab === "tasks",
    activate: () => {
      const s = useAppStore.getState();
      s.setRightStackTab("tasks");
      if (!useAppStore.getState().rightPanelOpen) {
        useAppStore.setState({ rightPanelOpen: true });
      }
    },
  });

  return items;
}

export function focusWorkspaceTabByIndex(indexOneBased: number): boolean {
  if (!Number.isInteger(indexOneBased) || indexOneBased < 1 || indexOneBased > 9) {
    return false;
  }
  const state = useAppStore.getState();
  const tabs = listFocusableWorkspaceTabs();
  const target = tabs[indexOneBased - 1];
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("select-numbered-tab", {
      detail: {
        index: indexOneBased - 1,
        conversationId: state.conversationId,
      },
    }));
  }
  if (!target) return false;
  target.activate();
  closeWorkspaceTabsOverview();
  return true;
}

export function attachWorkspaceTabsBridge(): () => void {
  if (typeof window === "undefined") return () => {};

  const onOpenReviewTab = () => {
    openWorkspaceReviewTab();
  };
  const onToggleReviewTab = () => {
    toggleWorkspaceReviewTab();
  };
  const onToggleWorkspaceTabs = () => {
    toggleWorkspaceTabsOverview();
  };
  const onFocusTab = (event: Event) => {
    const detail = (event as CustomEvent<{ index?: number } | undefined>).detail;
    const idx = Number(detail?.index);
    if (Number.isInteger(idx) && idx >= 1 && idx <= 9) {
      focusWorkspaceTabByIndex(idx);
    }
  };

  window.addEventListener("open-review-tab", onOpenReviewTab);
  window.addEventListener("toggle-review-tab", onToggleReviewTab);
  window.addEventListener("toggle-workspace-tabs", onToggleWorkspaceTabs);
  window.addEventListener("focus-tab", onFocusTab);

  const numberedHandlers: Array<[string, () => void]> = [];
  for (let i = 1; i <= 9; i += 1) {
    const name = `focus-tab-${i}`;
    const handler = () => {
      focusWorkspaceTabByIndex(i);
    };
    numberedHandlers.push([name, handler]);
    window.addEventListener(name, handler);
  }

  return () => {
    window.removeEventListener("open-review-tab", onOpenReviewTab);
    window.removeEventListener("toggle-review-tab", onToggleReviewTab);
    window.removeEventListener("toggle-workspace-tabs", onToggleWorkspaceTabs);
    window.removeEventListener("focus-tab", onFocusTab);
    for (const [name, handler] of numberedHandlers) {
      window.removeEventListener(name, handler);
    }
  };
}
