import { useSyncExternalStore } from "react";
import { toggleChangesPanel } from "../lib/changes-panel";
import { openCodeReview } from "../lib/code-review-navigation";
import { openAutomations } from "../lib/automations-navigation";
import { useAppStore } from "../stores";
import type { AppStore } from "../stores/types";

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
  /** Optional raw reference IDs so WorkspaceTabsOverview can enrich the exact same ordered list. */
  editorTabPath?: string;
  workspaceFileTabId?: string;
  conversationId?: string;
  prNumber?: number;
  changedFilesCount?: number;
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

/**
 * Codex 49173 toggleSidePanel command (displayed as codex.command.toggleWorkspaceTabs):
 * "Switch between Chat and tabs in full view, or show or hide tabs in split view".
 * MiniCode's layout model: full view = rightPanelOpen + rightPanelExpanded;
 * split view = rightPanelOpen without expanded; hidden tabs / Chat full view = panel closed.
 */
export function toggleWorkspaceTabsLayout(): void {
  const state = useAppStore.getState();
  if (!state.rightPanelOpen) {
    // Chat-only view -> show tabs beside Chat in split view.
    useAppStore.setState({ rightPanelExpanded: false, rightPanelOpen: true });
  } else if (state.rightPanelExpanded) {
    // Full view on tabs -> switch to Chat full view.
    useAppStore.setState({ rightPanelExpanded: false, rightPanelOpen: false });
  } else {
    // Split view -> hide tabs beside Chat.
    useAppStore.setState({ rightPanelOpen: false });
  }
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

export function countWorkspaceChangedFiles(
  state: Pick<AppStore, "conversationId" | "turnDiffs" | "gitChanges">,
): number {
  const paths = new Set<string>();
  const activeTurnDiff = state.conversationId ? state.turnDiffs[state.conversationId] : undefined;
  for (const file of activeTurnDiff?.files ?? []) {
    if (file?.path) paths.add(file.path);
  }
  const gitChanges = state.gitChanges;
  if (gitChanges) {
    for (const file of gitChanges.workingTree ?? []) {
      if (file?.path) paths.add(file.path);
    }
    for (const file of gitChanges.staged ?? []) {
      if (file?.path) paths.add(file.path);
    }
    for (const untrackedPath of gitChanges.untracked ?? []) {
      if (untrackedPath) paths.add(untrackedPath);
    }
  }
  return paths.size;
}

/**
 * Single authoritative ordered workspace tab list shared by both
 * `WorkspaceTabsOverview` (1..9 badges) and `focusWorkspaceTabByIndex(1..9)`.
 */
export function buildWorkspaceTabDescriptors(
  state: Pick<
    AppStore,
    | "editorTabs"
    | "workspaceFileTabs"
    | "activeTabPath"
    | "rightPanelOpen"
    | "rightStackTab"
    | "workingDirectory"
    | "conversationId"
    | "conversations"
    | "messages"
    | "turnDiffs"
    | "gitChanges"
  >,
): WorkspaceTabDescriptor[] {
  const items: WorkspaceTabDescriptor[] = [];
  const seenPaths = new Set<string>();

  // 1. Editor & workspace file tabs
  for (const editorTab of state.editorTabs) {
    seenPaths.add(editorTab.path);
    items.push({
      id: `file:${editorTab.path}`,
      index: items.length + 1,
      kind: "file",
      title: editorTab.path.split(/[/\\]/).pop() || editorTab.path,
      subtitle: editorTab.path,
      active: state.activeTabPath === editorTab.path,
      editorTabPath: editorTab.path,
      activate: () => {
        const s = useAppStore.getState();
        s.setActiveTab(editorTab.path);
        if (s.appMode !== "code") s.setAppMode("code");
      },
    });
  }
  for (const fileTab of state.workspaceFileTabs) {
    if (seenPaths.has(fileTab.path)) continue;
    seenPaths.add(fileTab.path);
    items.push({
      id: `file:${fileTab.id}`,
      index: items.length + 1,
      kind: "file",
      title: fileTab.title || fileTab.path.split(/[/\\]/).pop() || fileTab.path,
      subtitle: fileTab.path,
      active: state.rightPanelOpen && state.rightStackTab === fileTab.id,
      workspaceFileTabId: fileTab.id,
      activate: () => {
        useAppStore.getState().activateWorkspaceFileTab(fileTab.id);
      },
    });
  }

  // 2. Review tab
  const changedFilesCount = countWorkspaceChangedFiles(state);
  items.push({
    id: "review:workspace",
    index: items.length + 1,
    kind: "review",
    title: "Workspace Review",
    subtitle: state.workingDirectory || "Changes",
    active: state.rightPanelOpen && state.rightStackTab === "diff",
    changedFilesCount,
    activate: () => openWorkspaceReviewTab(),
  });

  // 3. Pull Request tab
  const activeConv = state.conversations.find((c) => c.id === state.conversationId);
  const prNumber = typeof (activeConv as unknown as { prNumber?: number } | undefined)?.prNumber === "number"
    ? (activeConv as unknown as { prNumber: number }).prNumber
    : 0;
  items.push({
    id: "pull-request:workspace",
    index: items.length + 1,
    kind: "pullRequest",
    title: prNumber > 0 ? `Pull Request #${prNumber}` : "Pull Requests & Code Review",
    subtitle: activeConv?.gitBranch || "",
    active: false,
    prNumber,
    activate: () => openCodeReview(prNumber > 0 ? { initialNumber: prNumber } : undefined),
  });

  // 4. Conversations (up to 4 unarchived, or active draft fallback)
  const visibleConversations = state.conversations.filter((c) => !c.ephemeral && !c.archived).slice(0, 4);
  if (visibleConversations.length > 0) {
    for (const conv of visibleConversations) {
      items.push({
        id: `conversation:${conv.id}`,
        index: items.length + 1,
        kind: "conversation",
        title: conv.title || "Untitled chat",
        subtitle: conv.workspaceRoot || state.workingDirectory || "",
        active: conv.id === state.conversationId,
        conversationId: conv.id,
        activate: () => {
          useAppStore.getState().requestConversationSwitch(conv.id);
        },
      });
    }
  } else if (!activeConv?.ephemeral) {
    items.push({
      id: "conversation:active",
      index: items.length + 1,
      kind: "conversation",
      title: "Active Conversation",
      subtitle: state.workingDirectory || "",
      active: true,
      conversationId: state.conversationId || "",
      activate: () => {},
    });
  }

  // 5. Local Sources tab
  items.push({
    id: "local-sources:active",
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

  // 6. Automation tab
  items.push({
    id: "automation:workspace",
    index: items.length + 1,
    kind: "automation",
    title: "Workspace Automations",
    subtitle: state.workingDirectory || "",
    active: false,
    activate: () => {
      openAutomations();
    },
  });

  return items;
}

export function listFocusableWorkspaceTabs(): WorkspaceTabDescriptor[] {
  return buildWorkspaceTabDescriptors(useAppStore.getState());
}

export function focusWorkspaceTabByIndex(indexOneBased: number): boolean {
  if (!Number.isInteger(indexOneBased) || indexOneBased < 1 || indexOneBased > 9) {
    return false;
  }
  const target = listFocusableWorkspaceTabs()[indexOneBased - 1];
  if (!target) return false;
  target.activate();
  closeWorkspaceTabsOverview();
  return true;
}

// The renderer relay addresses listFocusableWorkspaceTabs by exact index.
// Menu commands belong to the visible tab strip, whose ninth slot means last.
export function selectNumberedTab(indexOneBased: number): void {
  if (!Number.isInteger(indexOneBased) || indexOneBased < 1 || indexOneBased > 9) return;
  window.dispatchEvent(new CustomEvent("select-numbered-tab", {
    detail: { index: indexOneBased - 1, conversationId: useAppStore.getState().conversationId },
  }));
  closeWorkspaceTabsOverview();
}

const FOCUS_TAB_DEDUP_WINDOW_MS = 50;

export function attachWorkspaceTabsBridge(): () => void {
  if (typeof window === "undefined") return () => {};

  let lastFocusIndex = -1;
  let lastFocusTime = 0;

  const focusTabDeduplicated = (idx: number) => {
    if (!Number.isInteger(idx) || idx < 1 || idx > 9) return;
    const now = Date.now();
    if (idx === lastFocusIndex && now - lastFocusTime < FOCUS_TAB_DEDUP_WINDOW_MS) {
      return;
    }
    lastFocusIndex = idx;
    lastFocusTime = now;
    selectNumberedTab(idx);
  };

  const onOpenReviewTab = () => {
    openWorkspaceReviewTab();
  };
  const onToggleReviewTab = () => {
    toggleWorkspaceReviewTab();
  };
  const onToggleWorkspaceTabs = () => {
    toggleWorkspaceTabsLayout();
  };
  const onToggleWorkspaceTabsOverview = () => {
    toggleWorkspaceTabsOverview();
  };
  const onFocusTab = (event: Event) => {
    const detail = (event as CustomEvent<{ index?: number } | undefined>).detail;
    const idx = Number(detail?.index);
    focusTabDeduplicated(idx);
  };

  window.addEventListener("open-review-tab", onOpenReviewTab);
  window.addEventListener("toggle-review-tab", onToggleReviewTab);
  window.addEventListener("toggle-workspace-tabs", onToggleWorkspaceTabs);
  window.addEventListener("toggle-workspace-tabs-overview", onToggleWorkspaceTabsOverview);
  window.addEventListener("focus-tab", onFocusTab);

  const numberedHandlers: Array<[string, () => void]> = [];
  for (let i = 1; i <= 9; i += 1) {
    const name = `focus-tab-${i}`;
    const handler = () => {
      focusTabDeduplicated(i);
    };
    numberedHandlers.push([name, handler]);
    window.addEventListener(name, handler);
  }

  return () => {
    window.removeEventListener("open-review-tab", onOpenReviewTab);
    window.removeEventListener("toggle-review-tab", onToggleReviewTab);
    window.removeEventListener("toggle-workspace-tabs", onToggleWorkspaceTabs);
    window.removeEventListener("toggle-workspace-tabs-overview", onToggleWorkspaceTabsOverview);
    window.removeEventListener("focus-tab", onFocusTab);
    for (const [name, handler] of numberedHandlers) {
      window.removeEventListener(name, handler);
    }
  };
}
