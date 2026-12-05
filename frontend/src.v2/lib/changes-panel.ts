import { useAppStore } from "../stores";
import type { AppStore, GitReviewRequest, WorkspaceFileOwner } from "../stores/types";
import { draftWindowOwnerId } from "../stores/draft-window-owner";
import { normalizeWorkspacePath, workspaceRootsEqual } from "./workspace-path";

export function changesWorkbenchOwner(conversationId: string | null, draftId: string | null, workspaceRoot: string): string {
  return conversationId ?? JSON.stringify([draftWindowOwnerId(), draftId ?? "home", normalizeWorkspacePath(workspaceRoot)]);
}

/** A selected local project already owns Git reads before its first Agent turn. */
export function draftChangesReviewRequest(draftId: string | null, workspaceRoot: string): (GitReviewRequest & { fileOwner: WorkspaceFileOwner }) | null {
  if (!workspaceRoot) return null;
  const owner: WorkspaceFileOwner = { scopeId: `home:${normalizeWorkspacePath(workspaceRoot)}`,
    conversationId: null, executionCwd: workspaceRoot, browserRoot: workspaceRoot };
  return { id: `draft-changes:${changesWorkbenchOwner(null, draftId, workspaceRoot)}`, path: "", section: "working",
    workspaceRoot, conversationId: null, fileOwner: owner };
}

/** The Changes surface and file search resolve the same selected filesystem review. */
export function activeFileWorkspaceChangesRequest(state: Pick<AppStore,
  "conversationId" | "workingDirectory" | "activeConversationDraftId" | "gitReviewRequest">): (GitReviewRequest & { fileOwner: WorkspaceFileOwner }) | null {
  const { conversationId, workingDirectory, activeConversationDraftId, gitReviewRequest: request } = state;
  if (request?.fileOwner && request.conversationId === conversationId) {
    const owner = request.fileOwner;
    if (!owner.conversationId || owner.conversationId !== conversationId || !workspaceRootsEqual(request.workspaceRoot, workingDirectory)) {
      return { ...request, fileOwner: owner };
    }
  }
  const draft = conversationId ? null : draftChangesReviewRequest(activeConversationDraftId, workingDirectory);
  return draft && request?.conversationId === null && !request.fileOwner && workspaceRootsEqual(request.workspaceRoot, workingDirectory)
    ? { ...draft, ...request, fileOwner: draft.fileOwner,
        source: request.source ?? (request.section === "staged" ? "staged" : "unstaged") }
    : draft;
}

export const standaloneChangesRoute = (workbenchOwner: string, owner: WorkspaceFileOwner, comparisonRoot: string): string =>
  `files:${JSON.stringify([workbenchOwner, owner.scopeId, owner.conversationId, owner.environmentId,
    normalizeWorkspacePath(owner.executionCwd), normalizeWorkspacePath(comparisonRoot)])}`;

// Like the existing selection/expansion scopes, explicit open requests survive
// panel remounts. Re-entering a panel must not replay its old file/source request.
const appliedReviewRequests = new Map<string, string>();
export const standaloneChangesRequestPending = (route: string, id: string): boolean => appliedReviewRequests.get(route) !== id;
export function consumeStandaloneChangesRequest(route: string, id: string): boolean {
  if (!standaloneChangesRequestPending(route, id)) return false;
  appliedReviewRequests.delete(route);
  appliedReviewRequests.set(route, id);
  if (appliedReviewRequests.size > 20) appliedReviewRequests.delete(appliedReviewRequests.keys().next().value!);
  return true;
}

export function toggleChangesPanel() {
  const state = useAppStore.getState();
  const maximizedEditor = state.appMode === "code" && state.panelSlots.find(slot => slot.maximized && slot.kind !== "chat");
  if (state.rightPanelOpen && state.rightStackTab === "diff" && !maximizedEditor) {
    state.toggleRightPanel();
    return;
  }
  if (maximizedEditor) state.togglePanelMaximized(maximizedEditor.id);
  state.setRightStackTab("diff");
}

let pendingPullRequestTarget: string | null = null;
let pendingPullRequestCreate = false;
let pendingPullRequestCreateDraft: boolean | null = null;

export const requestPullRequestCreate = (draft?: boolean): void => {
  pendingPullRequestCreate = true;
  pendingPullRequestCreateDraft = typeof draft === "boolean" ? draft : null;
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("pull-requests:open-create", { detail: { draft } }));
  }
};

export const consumePendingPullRequestCreate = (): boolean => {
  const current = pendingPullRequestCreate;
  pendingPullRequestCreate = false;
  return current;
};

export const consumePendingPullRequestCreateDraft = (): boolean | null => {
  const current = pendingPullRequestCreateDraft;
  pendingPullRequestCreateDraft = null;
  return current;
};

export const requestPullRequestSelection = (pullRequest: string): void => {
  const value = pullRequest.trim();
  if (!value) return;
  pendingPullRequestTarget = value;
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("pull-requests:select", { detail: { pullRequest: value } }));
  }
};

export const consumePendingPullRequestSelection = (): string | null => {
  const current = pendingPullRequestTarget;
  pendingPullRequestTarget = null;
  return current;
};

export interface ReviewDeepLinkIntent {
  pullRequest?: string;
  path?: string;
  line?: number;
  side?: "left" | "right";
  diffFilter?: string;
}

let pendingReviewDeepLink: ReviewDeepLinkIntent | null = null;

export const publishReviewDeepLink = (intent: ReviewDeepLinkIntent): void => {
  pendingReviewDeepLink = intent;
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("review:deep-link", { detail: intent }));
  }
};

export const consumePendingReviewDeepLink = (): ReviewDeepLinkIntent | null => {
  const current = pendingReviewDeepLink;
  pendingReviewDeepLink = null;
  return current;
};
