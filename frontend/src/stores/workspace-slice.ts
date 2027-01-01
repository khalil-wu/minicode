import type { StateCreator } from "zustand";
import { matchesTerminalSessionOwner } from "./terminal-session-owner";
import type { AppStore, ConversationWorkbenchState, PanelKind, PanelSlot, UISlice, WorkspaceSlice } from "./types";
import { clamp } from "../lib/clamp";
import { rightPanelMaximumWidth, rightPanelWidthRatio, usesUnifiedTabSplit } from "../shell/right-panel-width";
import { desktop, isDesktop, openPath } from "../desktop/runtime";
import { pushToast } from "../overlays/ToastContainer";
import {
  LS,
  LEFT_SIDEBAR_DEFAULT_WIDTH,
  LEFT_SIDEBAR_MAX_WIDTH,
  LEFT_SIDEBAR_MIN_WIDTH,
  clampDockHeight,
  RIGHT_SIDEBAR_DEFAULT_WIDTH,
  writeLS,
  readLS,
  collapseLeftSidebarForCodeEntry,
  normalizePanelSlots,
  defaultPanelSlots,
  persistPanelSlots,
  loadInitialLayout,
  normalizeEditorPath,
  uniqueMessageId,
  isCompactWorkbenchViewport,
} from "./shared-helpers";
import { isWindowsLikeWorkspacePath, normalizeWorkspacePath, workspacePathsEqual, workspacePathWithin, workspaceRootsEqual } from "../lib/workspace-path";
import { workspaceRequestPath } from "../protocol/workspace-request-path";
import { safeJsonParse } from "../lib/safe-parse";
import { reconcileWorkspaceFileReference, reconcileWorkspaceFileTab, workspaceFileAbsolutePath } from "../protocol/file-workspace";
import { draftWindowOwnerId } from "./draft-window-owner";
import type { WorkspaceFileTab } from "./types";
import { emptyConversationWorkbenchState } from "./ui-slice";
import { findOwnedSideChatId } from "../chat/open-side-chat";
import { conversationTranscriptMembership } from "./conversation-transcript-cache";

const normalizeEditorOpenPath = (path: string, workingDirectory = ""): string =>
  normalizeEditorPath(path, workingDirectory);

export const MAX_INACTIVE_CONVERSATION_WORKBENCH_LRU = 8;
export const MAX_INACTIVE_TERMINAL_SNAPSHOTS = 16;

let workspaceLruAccessSeq = 0;
const conversationWorkspaceAccess = new Map<string, number>();
let pruningWorkspaceLru = false;
let workspaceLruSubscriberInstalled = false;

const touchConversationWorkspaceAccess = (conversationId: string | null | undefined): void => {
  const id = typeof conversationId === "string" ? conversationId.trim() : "";
  if (!id) return;
  conversationWorkspaceAccess.set(id, ++workspaceLruAccessSeq);
};

const workbenchStateHasDraft = (wb: ConversationWorkbenchState | undefined): boolean => Boolean(
  wb && (
    wb.draft?.trim()
    || (wb.attachments?.length ?? 0) > 0
    || wb.quotedMessage
    || wb.queuedEdit
    || wb.retainedInputEdit
    || (wb.selectedMentions?.length ?? 0) > 0
    || (wb.selectedSkills?.length ?? 0) > 0
  ),
);

const omitRecordBySet = <T,>(
  record: Record<string, T> | undefined,
  evictSet: ReadonlySet<string>,
  shouldKeep?: (key: string, value: T) => boolean,
): Record<string, T> | undefined => {
  if (!record) return record;
  let changed = false;
  const next: Record<string, T> = {};
  for (const [key, value] of Object.entries(record)) {
    if (evictSet.has(key) && !(shouldKeep?.(key, value) ?? false)) {
      changed = true;
      continue;
    }
    next[key] = value;
  }
  return changed ? next : record;
};

const collectTrackedConversationIds = (state: AppStore): Set<string> => {
  const ids = new Set<string>();
  const addKeys = (record: Record<string, unknown> | undefined) => {
    if (!record) return;
    for (const key of Object.keys(record)) {
      if (key) ids.add(key);
    }
  };
  addKeys(state.conversationWorkbenchStates);
  addKeys(state.conversationAgentStates);
  addKeys(state.turnDiffs);
  addKeys(state.terminalRemovalFeedbackByConversation);
  addKeys(state.conversationHydration);
  addKeys(state.conversationRecallTruncations);
  addKeys(state.conversationStreaming);
  addKeys(state.permissionRulesByConversation);
  addKeys(state.checkpointsByConversation);
  addKeys(state.runCheckpointsByConversation);
  addKeys(state.checkpointResumeByConversation);
  addKeys(state.guidelineReloadsByConversation);
  addKeys(state.providerOAuthFlowsByConversation);
  if (state.terminalSnapshots) {
    for (const snapshot of Object.values(state.terminalSnapshots)) {
      if (snapshot?.conversationId) ids.add(snapshot.conversationId);
    }
  }
  if (state.fileBrowserRoots) {
    for (const scopeKey of Object.keys(state.fileBrowserRoots)) {
      if (scopeKey.startsWith("conversation:")) {
        const owner = scopeKey.slice("conversation:".length);
        if (owner) ids.add(owner);
      }
    }
  }
  return ids;
};

export const buildInactiveConversationPrunePatch = (
  state: AppStore,
  options?: {
    maxInactive?: number;
    preserveDrafts?: boolean;
    evictedIds?: readonly string[];
  },
): { patch: Partial<AppStore>; evicted: string[] } => {
  const maxInactive = Math.max(0, options?.maxInactive ?? MAX_INACTIVE_CONVERSATION_WORKBENCH_LRU);
  const preserveDrafts = options?.preserveDrafts ?? true;
  const activeConversationId = state.conversationId || null;
  if (activeConversationId && !conversationWorkspaceAccess.has(activeConversationId)) {
    touchConversationWorkspaceAccess(activeConversationId);
  }

  const terminatingOwners = new Set<string>();
  for (const entry of Object.values(state.terminatingTerminalSessions ?? {})) {
    if (entry?.conversationId) terminatingOwners.add(entry.conversationId);
  }

  const isPinned = (id: string): boolean => (
    !id
    || id === activeConversationId
    || Boolean(state.conversationStreaming?.[id])
    || Boolean(state.sideChats?.[id])
    || terminatingOwners.has(id)
  );

  const trackedIds = collectTrackedConversationIds(state);
  const inactiveCandidates = Array.from(trackedIds).filter((id) => !isPinned(id));

  const conversationUpdatedAt = new Map(
    (state.conversations ?? []).map((conversation) => [
      conversation.id,
      Date.parse(conversation.updatedAt || "") || 0,
    ]),
  );

  const evictSet = new Set<string>();
  if (options?.evictedIds?.length) {
    for (const rawId of options.evictedIds) {
      const id = rawId.trim();
      if (id && !isPinned(id)) evictSet.add(id);
    }
  }

  const remainingInactive = inactiveCandidates.filter((id) => !evictSet.has(id));
  if (remainingInactive.length > maxInactive) {
    remainingInactive.sort((left, right) => {
      const leftAccess = conversationWorkspaceAccess.get(left) ?? 0;
      const rightAccess = conversationWorkspaceAccess.get(right) ?? 0;
      if (leftAccess !== rightAccess) return leftAccess - rightAccess;
      const leftUpdated = conversationUpdatedAt.get(left) ?? 0;
      const rightUpdated = conversationUpdatedAt.get(right) ?? 0;
      if (leftUpdated !== rightUpdated) return leftUpdated - rightUpdated;
      return left.localeCompare(right);
    });
    const overflowCount = remainingInactive.length - maxInactive;
    for (let i = 0; i < overflowCount; i += 1) {
      evictSet.add(remainingInactive[i]);
    }
  }

  const patch: Partial<AppStore> = {};

  if (evictSet.size > 0) {
    const prevWorkbench = state.conversationWorkbenchStates ?? {};
    let wbChanged = false;
    const nextWorkbench: Record<string, ConversationWorkbenchState> = {};
    for (const [id, wb] of Object.entries(prevWorkbench)) {
      if (!evictSet.has(id)) {
        nextWorkbench[id] = wb;
        continue;
      }
      if (preserveDrafts && workbenchStateHasDraft(wb)) {
        const hasHeavyNonDraftCache = (wb.terminalSessions?.length ?? 0) > 0
          || wb.activeTerminalSessionId !== null
          || wb.diffReview !== null;
        if (hasHeavyNonDraftCache) {
          wbChanged = true;
          nextWorkbench[id] = {
            ...wb,
            terminalSessions: [],
            activeTerminalSessionId: null,
            diffReview: null,
          };
        } else {
          nextWorkbench[id] = wb;
        }
      } else {
        wbChanged = true;
      }
    }
    if (wbChanged) patch.conversationWorkbenchStates = nextWorkbench;

    const nextAgentStates = omitRecordBySet(state.conversationAgentStates, evictSet);
    if (nextAgentStates && nextAgentStates !== state.conversationAgentStates) {
      patch.conversationAgentStates = nextAgentStates;
    }

    const nextTurnDiffs = omitRecordBySet(state.turnDiffs, evictSet, (id) => Boolean(state.sideChats?.[id]));
    if (nextTurnDiffs && nextTurnDiffs !== state.turnDiffs) {
      patch.turnDiffs = nextTurnDiffs;
    }

    const nextRemovalFeedback = omitRecordBySet(state.terminalRemovalFeedbackByConversation, evictSet);
    if (nextRemovalFeedback && nextRemovalFeedback !== state.terminalRemovalFeedbackByConversation) {
      patch.terminalRemovalFeedbackByConversation = nextRemovalFeedback;
    }

    const prevBrowserRoots = state.fileBrowserRoots ?? {};
    let rootsChanged = false;
    const nextBrowserRoots: Record<string, string> = {};
    for (const [scopeKey, rootPath] of Object.entries(prevBrowserRoots)) {
      if (scopeKey.startsWith("conversation:") && evictSet.has(scopeKey.slice("conversation:".length))) {
        rootsChanged = true;
        continue;
      }
      nextBrowserRoots[scopeKey] = rootPath;
    }
    if (rootsChanged) patch.fileBrowserRoots = nextBrowserRoots;

    const nextMessages = omitRecordBySet(state.conversationMessages, evictSet);
    if (nextMessages && nextMessages !== state.conversationMessages) patch.conversationMessages = nextMessages;

    const nextHistoryPages = omitRecordBySet(state.conversationHistoryPages, evictSet);
    if (nextHistoryPages && nextHistoryPages !== state.conversationHistoryPages) patch.conversationHistoryPages = nextHistoryPages;

    const nextStreaming = omitRecordBySet(state.conversationStreaming, evictSet, (_id, running) => Boolean(running));
    if (nextStreaming && nextStreaming !== state.conversationStreaming) patch.conversationStreaming = nextStreaming;

    const nextHydration = omitRecordBySet(state.conversationHydration, evictSet);
    if (nextHydration && nextHydration !== state.conversationHydration) patch.conversationHydration = nextHydration;

    const nextRecallTruncations = omitRecordBySet(state.conversationRecallTruncations, evictSet);
    if (nextRecallTruncations && nextRecallTruncations !== state.conversationRecallTruncations) {
      patch.conversationRecallTruncations = nextRecallTruncations;
    }

    const nextPermissionRules = omitRecordBySet(state.permissionRulesByConversation, evictSet);
    if (nextPermissionRules && nextPermissionRules !== state.permissionRulesByConversation) {
      patch.permissionRulesByConversation = nextPermissionRules;
    }

    const nextCheckpoints = omitRecordBySet(state.checkpointsByConversation, evictSet);
    if (nextCheckpoints && nextCheckpoints !== state.checkpointsByConversation) {
      patch.checkpointsByConversation = nextCheckpoints;
    }

    const nextRunCheckpoints = omitRecordBySet(state.runCheckpointsByConversation, evictSet);
    if (nextRunCheckpoints && nextRunCheckpoints !== state.runCheckpointsByConversation) {
      patch.runCheckpointsByConversation = nextRunCheckpoints;
    }

    const nextCheckpointResume = omitRecordBySet(state.checkpointResumeByConversation, evictSet);
    if (nextCheckpointResume && nextCheckpointResume !== state.checkpointResumeByConversation) {
      patch.checkpointResumeByConversation = nextCheckpointResume;
    }

    const nextGuidelineReloads = omitRecordBySet(state.guidelineReloadsByConversation, evictSet);
    if (nextGuidelineReloads && nextGuidelineReloads !== state.guidelineReloadsByConversation) {
      patch.guidelineReloadsByConversation = nextGuidelineReloads;
    }

    const nextOAuthFlows = omitRecordBySet(state.providerOAuthFlowsByConversation, evictSet);
    if (nextOAuthFlows && nextOAuthFlows !== state.providerOAuthFlowsByConversation) {
      patch.providerOAuthFlowsByConversation = nextOAuthFlows;
    }
  }

  // Always prune evicted or excess inactive terminalSnapshots so large terminal
  // output buffers never accumulate unboundedly across conversation switches.
  const prevSnapshots = state.terminalSnapshots ?? {};
  const snapshotEntries = Object.entries(prevSnapshots);
  if (snapshotEntries.length > 0) {
    let snapshotsChanged = false;
    const retainedEntries: Array<[string, AppStore["terminalSnapshots"][string]]> = [];
    const inactiveEntries: Array<[string, AppStore["terminalSnapshots"][string]]> = [];
    for (const [sessionId, snapshot] of snapshotEntries) {
      const owner = snapshot?.conversationId || "";
      const isTerminating = Boolean(state.terminatingTerminalSessions?.[sessionId]);
      const isPinnedSnapshot = !owner
        || owner === activeConversationId
        || Boolean(state.conversationStreaming?.[owner])
        || isTerminating;
      if (!isPinnedSnapshot && evictSet.has(owner)) {
        snapshotsChanged = true;
        continue;
      }
      if (isPinnedSnapshot) retainedEntries.push([sessionId, snapshot]);
      else inactiveEntries.push([sessionId, snapshot]);
    }
    if (inactiveEntries.length > MAX_INACTIVE_TERMINAL_SNAPSHOTS) {
      inactiveEntries.sort((left, right) => (left[1]?.capturedAt ?? 0) - (right[1]?.capturedAt ?? 0));
      const dropCount = inactiveEntries.length - MAX_INACTIVE_TERMINAL_SNAPSHOTS;
      inactiveEntries.splice(0, dropCount);
      snapshotsChanged = true;
    }
    if (snapshotsChanged) {
      patch.terminalSnapshots = Object.fromEntries([...retainedEntries, ...inactiveEntries]);
    }
  }

  const evicted = Array.from(evictSet);
  for (const id of evicted) {
    conversationWorkspaceAccess.delete(id);
  }
  return { patch, evicted };
};

const installWorkspaceLruSubscriber = (): void => {
  if (workspaceLruSubscriberInstalled) return;
  workspaceLruSubscriberInstalled = true;
  queueMicrotask(() => {
    void import("./index").then(({ useAppStore }) => {
      const initial = useAppStore.getState();
      if (initial.conversationId) touchConversationWorkspaceAccess(initial.conversationId);
      useAppStore.subscribe((state, previous) => {
        if (pruningWorkspaceLru) return;
        if (state.conversationId && state.conversationId !== previous.conversationId) {
          touchConversationWorkspaceAccess(state.conversationId);
        }
        if (previous.conversationId && state.conversationId !== previous.conversationId) {
          touchConversationWorkspaceAccess(previous.conversationId);
        }
        const removedMessageOwners: string[] = [];
        if (
          state.conversationMessages !== previous.conversationMessages
          && conversationTranscriptMembership(state.conversationMessages) !== conversationTranscriptMembership(previous.conversationMessages)
        ) {
          for (const prevId of Object.keys(previous.conversationMessages ?? {})) {
            if (!(prevId in (state.conversationMessages ?? {}))
              && prevId !== state.conversationId
              && !state.conversationStreaming?.[prevId]) {
              removedMessageOwners.push(prevId);
            }
          }
        }
        const mapsChanged = state.conversationId !== previous.conversationId
          || state.conversationWorkbenchStates !== previous.conversationWorkbenchStates
          || state.conversationAgentStates !== previous.conversationAgentStates
          || state.turnDiffs !== previous.turnDiffs
          || state.terminalSnapshots !== previous.terminalSnapshots
          || state.terminalRemovalFeedbackByConversation !== previous.terminalRemovalFeedbackByConversation
          || state.fileBrowserRoots !== previous.fileBrowserRoots
          || removedMessageOwners.length > 0;
        if (!mapsChanged) return;
        const trackedCount = Object.keys(state.conversationWorkbenchStates ?? {}).length
          + Object.keys(state.conversationAgentStates ?? {}).length
          + Object.keys(state.turnDiffs ?? {}).length
          + Object.keys(state.terminalSnapshots ?? {}).length
          + Object.keys(state.terminalRemovalFeedbackByConversation ?? {}).length;
        if (removedMessageOwners.length === 0 && trackedCount <= MAX_INACTIVE_CONVERSATION_WORKBENCH_LRU) return;
        const { patch } = buildInactiveConversationPrunePatch(state, {
          preserveDrafts: true,
          ...(removedMessageOwners.length > 0 ? { evictedIds: removedMessageOwners } : {}),
        });
        if (Object.keys(patch).length === 0) return;
        pruningWorkspaceLru = true;
        try {
          useAppStore.setState(patch);
        } finally {
          pruningWorkspaceLru = false;
        }
      });
    }).catch(() => {
      workspaceLruSubscriberInstalled = false;
    });
  });
};

const DEFAULT_APP_EXTENSIONS = new Set(["doc", "docx", "xls", "xlsx", "ppt", "pptx", "odt", "ods", "odp"]);

const shouldOpenWithDefaultApp = (path: string): boolean => {
  const extension = path.split(".").pop()?.toLowerCase() ?? "";
  return DEFAULT_APP_EXTENSIONS.has(extension);
};

const resolveLocalOpenPath = (path: string, workingDirectory: string): string => {
  const normalized = normalizeWorkspacePath(path);
  const root = normalizeWorkspacePath(workingDirectory);
  if (
    /^[a-zA-Z]:\//.test(normalized)
    || normalized.startsWith("/")
    || !root
  ) {
    return normalized;
  }
  const separator = isWindowsLikeWorkspacePath(root) ? "\\" : "/";
  return `${root.replace(/[\\/]+$/, "")}${separator}${normalized.replace(/^[\\/]+/, "")}`;
};

// Like EditorGroupModel.deserialize in vendor/vscode/src/vs/workbench/common/editor/editorGroupModel.ts,
// restore each usable tab independently. Leave the saved data untouched during startup.
function isStoredWorkspaceFileTab(item: unknown): item is WorkspaceFileTab {
  if (!item || typeof item !== "object") return false;
  const tab = item as Partial<WorkspaceFileTab>;
  const owner = tab.owner;
  return typeof tab.id === "string" && tab.id.length > 0
    && typeof tab.path === "string" && typeof tab.title === "string"
    && typeof tab.open === "boolean" && typeof tab.pinned === "boolean"
    && (tab.pane === "left" || tab.pane === "right")
    && typeof owner?.scopeId === "string"
    && (owner.conversationId === null || typeof owner.conversationId === "string")
    && typeof owner.executionCwd === "string" && typeof owner.browserRoot === "string"
    && (owner.environmentId === undefined || typeof owner.environmentId === "string");
}

export const createWorkspaceSlice: StateCreator<AppStore, [], [], WorkspaceSlice> = (set, get) => {
  const layout = loadInitialLayout();
  const filesStorageKey = `minicode.workspaceFiles.${draftWindowOwnerId()}`;
  const saveFiles = (tabs: WorkspaceFileTab[]) => { writeLS(filesStorageKey, JSON.stringify(tabs)); return tabs; };
  const storedFileTabs = safeJsonParse<unknown>(readLS(filesStorageKey) ?? "[]", []);
  let bottomDockWasOpenBeforeHide = false;
  installWorkspaceLruSubscriber();
  return {
    ...layout,
    showBottomPanel: true,
    initializeWorkspaceView: (conversationId, fullView) => {
      touchConversationWorkspaceAccess(conversationId);
      set(state => {
        if (state.conversationWorkbenchStates[conversationId]) return state;
        const nextWorkbenchStates = {
          ...state.conversationWorkbenchStates,
          [conversationId]: { ...emptyConversationWorkbenchState(), rightPanelExpanded: fullView },
        };
        const { patch } = buildInactiveConversationPrunePatch(
          { ...state, conversationWorkbenchStates: nextWorkbenchStates },
          { preserveDrafts: true },
        );
        return {
          conversationWorkbenchStates: nextWorkbenchStates,
          ...patch,
        };
      });
    },
    workspaceFileTabs: Array.isArray(storedFileTabs) ? storedFileTabs.filter(isStoredWorkspaceFileTab) : [],
    fileBrowserRoots: {},
    pendingWorkspaceFileTabId: null,
    reconcileWorkspaceFileTabs: () => set(state => {
      const tabs = state.workspaceFileTabs.map(tab => reconcileWorkspaceFileTab(tab, state));
      return tabs.every((tab, index) => tab === state.workspaceFileTabs[index]) ? state : { workspaceFileTabs: saveFiles(tabs) };
    }),
    openWorkspaceFileTab: (owner, path, title, line, options) => {
      get().reconcileWorkspaceFileTabs();
      const reference = reconcileWorkspaceFileReference(owner, path, get());
      owner = reference.owner;
      path = reference.path;
      const relativePath = workspaceRequestPath(path, owner.browserRoot).replaceAll("\\", "/");
      const absolutePath = workspaceFileAbsolutePath(owner, path);
      const sameExecutionOwner = (tab: WorkspaceFileTab) => tab.owner.scopeId === owner.scopeId
        && tab.owner.conversationId === owner.conversationId && tab.owner.environmentId === owner.environmentId
        && workspaceRootsEqual(tab.owner.executionCwd, owner.executionCwd);
      const current = get().workspaceFileTabs.find(tab => sameExecutionOwner(tab)
        && workspacePathsEqual(workspaceFileAbsolutePath(tab.owner, tab.path), absolutePath));
      const adoptBrowserRoot = current && !workspacePathWithin(absolutePath, current.owner.browserRoot)
        && workspacePathWithin(absolutePath, owner.browserRoot);
      // A single click while browsing reuses the scope's open transient tab in
      // place: the id is kept, so the right stack switches the viewer's file
      // instead of mounting a new viewer and tree for every file.
      const transientHost = !current && options?.transient
        ? get().workspaceFileTabs.find(tab => tab.open && tab.transient && !tab.pinned && tab.pane === "right"
          && sameExecutionOwner(tab))
        : undefined;
      const id = current?.id ?? transientHost?.id ?? uniqueMessageId("file");
      const resolvedTitle = title ?? relativePath.split("/").at(-1)!;
      const location = line !== undefined ? { line, column: options?.column, endLine: options?.endLine,
        endColumn: options?.endColumn, locationRequestId: uniqueMessageId("file-location") } : {};
      const previewMode = options?.isPreview === undefined ? {} : { isPreview: current?.isPreview === false || current?.pinned ? false : options.isPreview };
      const transientMode = options?.transient === undefined ? {} : { transient: current ? current.transient === true && options.transient : options.transient };
      const workspaceRoot = options?.workspaceRoot ?? current?.workspaceRoot;
      const comparisonTarget = options?.comparisonTarget ?? current?.comparisonTarget;
      const priorComparisonRoot = current?.comparisonRoot
        ?? (current?.comparisonTarget ? current.workspaceRoot ?? current.owner.executionCwd : undefined);
      // Opening a search hit can move the file tree without changing the repository of an existing comparison.
      const comparisonRoot = options?.comparisonTarget ? options.workspaceRoot ?? priorComparisonRoot ?? workspaceRoot ?? owner.executionCwd : priorComparisonRoot;
      const navigation = { workspaceRoot, comparisonRoot, comparisonTarget,
        isDeleted: options?.comparisonTarget ? options.isDeleted : options?.isDeleted ?? current?.isDeleted,
        // Codex 509236.es retains the comparison when a line is opened from the working tree.
        showChanges: options?.comparisonTarget ? true : line !== undefined ? false : current?.showChanges };
      set(state => ({ workspaceFileTabs: saveFiles(current
        ? state.workspaceFileTabs.map(tab => tab.id === id
          ? { ...tab, ...(adoptBrowserRoot ? { owner, path: relativePath } : {}), open: true, ...location, ...previewMode, ...transientMode, ...navigation }
          : tab)
        : transientHost
          ? state.workspaceFileTabs.map(tab => tab.id === id ? { ...tab, owner, path: relativePath, title: resolvedTitle, open: true,
            line: undefined, column: undefined, endLine: undefined, endColumn: undefined, locationRequestId: undefined, ...location, ...previewMode, ...navigation, transient: true } : tab)
          : [...state.workspaceFileTabs, { id, owner, path: relativePath, title: resolvedTitle, open: true, pinned: false, pane: "right", ...location, ...previewMode, ...transientMode, ...navigation }]) }));
      get().activateWorkspaceFileTab(id);
      return id;
    },
    activateWorkspaceFileTab: id => {
      get().reconcileWorkspaceFileTabs();
      const tab = get().workspaceFileTabs.find(tab => tab.id === id)!;
      set(state => ({ workspaceFileTabs: saveFiles(state.workspaceFileTabs.map(value => value.id === id ? { ...value, open: true } : value)) }));
      const layoutConversationId = tab.owner.scopeId.startsWith("conversation:") ? tab.owner.scopeId.slice(13) : tab.owner.conversationId;
      if (layoutConversationId && layoutConversationId !== get().conversationId) {
        set({ pendingWorkspaceFileTabId: id });
        get().requestConversationSwitch(layoutConversationId);
      } else if (tab.pane === "left") {
        get().addPanel({ id: `workspace-file:${id}`, kind: "file", fileTabId: id, label: tab.title });
        get().movePanel(`workspace-file:${id}`, -1);
      }
      else get().setRightStackTab(`file:${id}`);
    },
    reopenWorkspaceFileTab: id => set(state => {
      if (!state.workspaceFileTabs.some(tab => tab.id === id && !tab.open)) return state;
      return { workspaceFileTabs: saveFiles(state.workspaceFileTabs.map(tab => tab.id === id ? { ...tab, open: true } : tab)) };
    }),
    closeWorkspaceFileTab: id => {
      const tab = get().workspaceFileTabs.find(value => value.id === id)!;
      const next = get().workspaceFileTabs.find(value => value.id !== id && value.open && value.pane === "left" && value.owner.scopeId === tab.owner.scopeId);
      const wasFocused = get().panelSlots.some(slot => slot.fileTabId === id && slot.focused);
      get().removePanel(`workspace-file:${id}`);
      set(state => ({ workspaceFileTabs: saveFiles(state.workspaceFileTabs.flatMap(tab => tab.id !== id ? [tab] : tab.pinned ? [{ ...tab, open: false }] : [])),
        ...(state.pendingWorkspaceFileTabId === id ? { pendingWorkspaceFileTabId: null } : {}) }));
      if (wasFocused && next) get().activateWorkspaceFileTab(next.id);
    },
    pinWorkspaceFileTab: (id, pinned) => set(state => ({ workspaceFileTabs: saveFiles(state.workspaceFileTabs.map(tab => tab.id === id ? { ...tab, pinned, ...(pinned ? { isPreview: false, ...(tab.transient ? { transient: false } : {}) } : {}) } : tab)) })),
    setWorkspaceFileTabShowChanges: (id, showChanges) => set(state => ({ workspaceFileTabs: saveFiles(
      state.workspaceFileTabs.map(tab => tab.id === id ? { ...tab, showChanges } : tab)) })),
    moveWorkspaceFileTab: (id, pane) => {
      const tab = get().workspaceFileTabs.find(tab => tab.id === id)!;
      set(state => ({ workspaceFileTabs: saveFiles(state.workspaceFileTabs.map(value => value.id === id ? { ...value, pane, open: true } : value)) }));
      if (pane === "left") {
        get().addPanel({ id: `workspace-file:${id}`, kind: "file", fileTabId: id, label: tab.title });
        get().movePanel(`workspace-file:${id}`, -1);
      } else {
        get().removePanel(`workspace-file:${id}`);
        get().setRightStackTab(`file:${id}`);
      }
    },
    setFileBrowserRoot: (scopeId, path) => set(state => ({ fileBrowserRoots: { ...state.fileBrowserRoots, [scopeId]: path } })),
    rightPanelExpanded: false,
    gitReviewRequest: null,
    sideChatOpen: false,
    activeSideChatId: null,
    sideChatPendingContext: null,
    terminalSessions: [],
    terminalSnapshots: {},
    terminatingTerminalSessions: {},
    terminalRemovalFeedbackByConversation: {},
    backgroundTasks: [],
    browserAnnotations: [],
    activeTerminalSessionId: null,
    editorOpenRequests: [],
    activeEditorOpenRequestId: null,
    activeEditorPath: null,
    toggleLeftSidebar: () => {
      const state = get();
      state.setLeftSidebarWidth(state.leftSidebarWidth > 0 ? 0 : state.leftSidebarExpandedWidth, { persist: !desktop() });
    },
    setLeftSidebarWidth: (w, options) => {
      const v = w <= 0 ? 0 : clamp(LEFT_SIDEBAR_MIN_WIDTH, LEFT_SIDEBAR_MAX_WIDTH, w);
      const persist = options?.persist !== false;
      const preserveCollapsed = options?.preserveCollapsed === true && get().leftSidebarWidth === 0;
      const leftSidebarWidth = preserveCollapsed ? 0 : v;
      if (persist) {
        const host = desktop();
        if (host) {
          if (v > 0) void host.preferences.set({ sidebarWidth: v }).catch(error => pushToast(String(error), "error"));
        } else {
          writeLS(LS.layout.leftWidth, String(leftSidebarWidth));
          if (v > 0) writeLS(LS.layout.leftExpandedWidth, String(v));
        }
      }
      const current = get();
      const leftSidebarExpandedWidth = (persist || preserveCollapsed) && v > 0 ? v : current.leftSidebarExpandedWidth;
      if (leftSidebarWidth !== current.leftSidebarWidth || leftSidebarExpandedWidth !== current.leftSidebarExpandedWidth || current.codeModeAutoCollapsedLeftSidebar) {
        set({ leftSidebarWidth, leftSidebarExpandedWidth, codeModeAutoCollapsedLeftSidebar: false });
      }
    },
    setRightSidebarWidth: (w, options) => {
      const mainContentWidth = options?.mainContentWidth ?? window.innerWidth - get().leftSidebarWidth;
      const unified = usesUnifiedTabSplit(get().appMode);
      const v = clamp(320, rightPanelMaximumWidth(mainContentWidth, unified), w);
      const ratio = rightPanelWidthRatio(v, mainContentWidth, unified);
      if (options?.persist !== false) {
        writeLS(LS.layout.rightWidth, String(v));
        writeLS(LS.layout.rightWidthRatio, String(ratio));
      }
      if (v !== get().rightSidebarWidth || ratio !== get().rightSidebarWidthRatio) {
        set({ rightSidebarWidth: v, rightSidebarWidthRatio: ratio });
      }
    },
    setRightPanelOpen: (rightPanelOpen) =>
      set(() => {
        const compact = isCompactWorkbenchViewport();
        writeLS(LS.layout.rightOpen, rightPanelOpen ? "1" : "0");
        return { rightPanelOpen, rightPanelExpanded: false,
          ...(compact ? { compactPanel: rightPanelOpen ? "right" as const : null } : {}),
          ...(!rightPanelOpen ? { rightStackTabLocked: true } : {}) };
      }),
    toggleRightPanel: () => {
      const state = get();
      const open = isCompactWorkbenchViewport() && !state.rightPanelExpanded ? state.compactPanel !== "right" : !state.rightPanelOpen;
      state.setRightPanelOpen(open);
    },
    setRightPanelExpanded: (expanded) => set({ rightPanelExpanded: expanded }),
    openGitReview: (request) => {
      if (get().appMode === "chat") get().setAppMode("code");
      set((state) => {
        const panelSlots = state.appMode === "code" && state.panelSlots.some((slot) => slot.maximized)
          ? state.panelSlots.map((slot) => ({ ...slot, maximized: false }))
          : state.panelSlots;
        if (panelSlots !== state.panelSlots) persistPanelSlots(panelSlots);
        return {
          gitReviewRequest: { ...request, id: uniqueMessageId("git-review") },
          settingsOpen: false, modelsOpen: false,
          skillsMarketplaceOpen: false,
          panelSlots,
        };
      });
      get().setRightStackTab("diff");
    },
    setDockHeight: (h) => {
      const v = clampDockHeight(h);
      writeLS(LS.layout.dockHeight, String(v));
      set({ dockHeight: v });
    },
    setShowBottomPanel: (show) =>
      set((s) => {
        if (s.showBottomPanel === show) {
          return !show && !s.dockCollapsed ? { dockCollapsed: true } : s;
        }
        if (!show) {
          bottomDockWasOpenBeforeHide = !s.dockCollapsed;
          return { showBottomPanel: false, dockCollapsed: true };
        }
        const shouldRestoreOpen = bottomDockWasOpenBeforeHide;
        bottomDockWasOpenBeforeHide = false;
        return {
          showBottomPanel: true,
          ...(shouldRestoreOpen ? { dockCollapsed: false } : {}),
        };
      }),
    toggleDock: () =>
      set((s) => {
        if (!s.showBottomPanel) {
          bottomDockWasOpenBeforeHide = false;
          if (!s.dockCollapsed) writeLS(LS.layout.dockCollapsed, "1");
          return s.dockCollapsed ? s : { dockCollapsed: true };
        }
        const next = !s.dockCollapsed;
        writeLS(LS.layout.dockCollapsed, next ? "1" : "0");
        return { dockCollapsed: next };
      }),
    openBottomTab: (t) => {
      const current = get();
      if (!current.showBottomPanel) {
        if (t === "terminal") {
          current.setRightStackTab("terminal");
        }
        if (!current.dockCollapsed) set({ dockCollapsed: true });
        return;
      }
      writeLS(LS.layout.dockTab, t);
      writeLS(LS.layout.dockCollapsed, "0");
      set((state) => {
        const panelSlots = state.panelSlots.some((slot) => slot.maximized)
          ? state.panelSlots.map((slot) => ({ ...slot, maximized: false }))
          : state.panelSlots;
        if (panelSlots !== state.panelSlots) persistPanelSlots(panelSlots);
        const enteringCode = t !== "terminal" && state.appMode === "chat";
        return {
          activeBottomTab: t, dockCollapsed: false, rightPanelExpanded: false, panelSlots,
          ...(enteringCode ? { appMode: "code" as const, ...collapseLeftSidebarForCodeEntry(state) } : {}),
        };
      });
    },
    openTerminal: () => {
      const state = get();
      const effectiveLocation = state.showBottomPanel ? state.defaultTerminalLocation : "right";
      if (effectiveLocation === "right") {
        const maximized = state.appMode === "code" ? state.panelSlots.find(slot => slot.maximized) : undefined;
        if (maximized) {
          state.togglePanelMaximized(maximized.id);
          set({ rightPanelExpanded: false });
        }
        if (state.activeBottomTab === "terminal" && !state.dockCollapsed) state.closeBottomDock();
        state.setRightStackTab("terminal");
      } else {
        if (state.rightPanelOpen && state.rightStackTab === "terminal") {
          writeLS(LS.layout.rightOpen, "0");
          set({ rightPanelOpen: false, compactPanel: null });
        }
        state.openBottomTab("terminal");
      }
    },
    toggleTerminal: () => {
      const state = get();
      const effectiveLocation = state.showBottomPanel ? state.defaultTerminalLocation : "right";
      if (effectiveLocation === "right" && state.rightPanelOpen && state.rightStackTab === "terminal"
        && !(state.appMode === "code" && state.panelSlots.some(slot => slot.maximized))) state.toggleRightPanel();
      else if (effectiveLocation === "bottom" && !state.rightPanelExpanded
        && !(state.appMode === "code" && state.panelSlots.some(slot => slot.maximized)) && !state.dockCollapsed && state.activeBottomTab === "terminal") state.closeBottomDock();
      else state.openTerminal();
    },
    closeBottomDock: () => {
      bottomDockWasOpenBeforeHide = false;
      writeLS(LS.layout.dockCollapsed, "1");
      set({ dockCollapsed: true });
    },
    setActiveBottomTab: (t) => {
      writeLS(LS.layout.dockTab, t);
      set({ activeBottomTab: t });
    },
    addPanel: (slot) => {
        const canonicalSlot: PanelSlot =
          slot.kind === "subagent"
            ? { ...slot, kind: "subagents", label: slot.label ?? "协作" }
            : slot.kind === "plan"
              ? { ...slot, kind: "tasks", label: slot.label ?? "上下文" }
              : slot;
        const rightStackByKind: Partial<Record<PanelKind, UISlice["rightStackTab"]>> = {
          preview: "preview",
          diff: "diff",
          tasks: "tasks",
          subagents: "subagents",
          artifacts: "artifacts",
          inspector: "inspector",
        };
        if (canonicalSlot.kind === "terminal") {
          get().openBottomTab("terminal");
          return;
        }
        const rightTab = rightStackByKind[canonicalSlot.kind];
        if (rightTab) {
          get().setRightStackTab(rightTab);
          return;
        }
      set((s) => {
        if (s.panelSlots.some((p) => (canonicalSlot.kind === "file" ? p.id === canonicalSlot.id : p.kind === canonicalSlot.kind && canonicalSlot.kind !== "chat"))) {
          const next = normalizePanelSlots(s.panelSlots.map((p) => p.kind === canonicalSlot.kind
            && (canonicalSlot.kind !== "file" || p.id === canonicalSlot.id) ? { ...p, ...canonicalSlot, focused: true } : { ...p, focused: false }));
          persistPanelSlots(next);
          return { panelSlots: next };
        }
        let next: PanelSlot[] = [
          ...s.panelSlots.map((p) => ({ ...p, focused: false, maximized: false })),
          { ...canonicalSlot, size: canonicalSlot.size ?? 1, focused: true, maximized: false },
        ];
        if (canonicalSlot.kind !== "file" && next.filter(p => p.kind !== "file").length > 2) {
          const firstNonChat = next.findIndex((p) => p.kind !== "chat" && p.kind !== "file");
          if (firstNonChat >= 0) next.splice(firstNonChat, 1);
          else next = next.slice(-2);
        }
        next = normalizePanelSlots(next);
        persistPanelSlots(next);
        return { panelSlots: next };
      });
    },
    removePanel: (id) =>
      set((s) => {
        const next = s.panelSlots.filter((p) => p.id !== id);
        if (next.length === 0)
          next.push({ id: "main-chat", kind: "chat", label: "Chat", size: 1, focused: true });
        const normalized = normalizePanelSlots(next);
        persistPanelSlots(normalized);
        return { panelSlots: normalized };
      }),
    focusPanel: (id, options) =>
      set((s) => {
        const moveMaximization = !options?.preserveMaximizedSlot && s.panelSlots.some((panel) => panel.maximized);
        const next = normalizePanelSlots(s.panelSlots.map((p) => ({
          ...p,
          focused: p.id === id,
          ...(moveMaximization ? { maximized: p.id === id } : {}),
        })));
        persistPanelSlots(next);
        return { panelSlots: next, rightPanelExpanded: options?.preserveRightPanelExpanded ? s.rightPanelExpanded : false };
      }),
    movePanel: (id, direction) =>
      set((s) => {
        const index = s.panelSlots.findIndex((p) => p.id === id);
        const target = index + direction;
        if (index < 0 || target < 0 || target >= s.panelSlots.length) return s;
        const next = s.panelSlots.slice();
        const [slot] = next.splice(index, 1);
        next.splice(target, 0, slot);
        const normalized = normalizePanelSlots(next);
        persistPanelSlots(normalized);
        return { panelSlots: normalized };
      }),
    reorderPanels: (fromIndex, toIndex) =>
      set((s) => {
        if (
          fromIndex === toIndex ||
          fromIndex < 0 ||
          toIndex < 0 ||
          fromIndex >= s.panelSlots.length ||
          toIndex >= s.panelSlots.length
        ) {
          return s;
        }
        const next = s.panelSlots.slice();
        const [moved] = next.splice(fromIndex, 1);
        next.splice(toIndex, 0, moved);
        const normalized = normalizePanelSlots(next);
        persistPanelSlots(normalized);
        return { panelSlots: normalized };
      }),
    resizePanel: (id, delta, neighborId, pairPixelWidth) =>
      set((s) => {
        const index = s.panelSlots.findIndex((p) => p.id === id);
        // The visible neighbour may not be the next slot: hidden file slots sit
        // between them in the full list.
        const neighborIndex = neighborId ? s.panelSlots.findIndex((p) => p.id === neighborId) : index + 1;
        if (index < 0 || neighborIndex < 0 || neighborIndex === index || neighborIndex >= s.panelSlots.length) return s;
        const next = s.panelSlots.slice();
        const current = next[index];
        const neighbor = next[neighborIndex];
        const currentWeight = Math.max(0.45, current.size ?? 1);
        const neighborWeight = Math.max(0.45, neighbor.size ?? 1);
        const pairWeight = currentWeight + neighborWeight;
        const rawStep = pairPixelWidth && Number.isFinite(pairPixelWidth) && pairPixelWidth > 0
          ? (delta / pairPixelWidth) * pairWeight
          : delta / 360;
        const step = clamp(0.45 - currentWeight, neighborWeight - 0.45, rawStep);
        const currentSize = currentWeight + step;
        const neighborSize = neighborWeight - step;
        next[index] = { ...current, size: currentSize };
        next[neighborIndex] = { ...neighbor, size: neighborSize };
        const normalized = normalizePanelSlots(next);
        persistPanelSlots(normalized);
        return { panelSlots: normalized };
      }),
    togglePanelMaximized: (id) =>
      set((s) => {
        const target = s.panelSlots.find((p) => p.id === id);
        const shouldMaximize = !target?.maximized;
        const next = normalizePanelSlots(s.panelSlots.map((p) => ({
          ...p,
          maximized: p.id === id ? shouldMaximize : false,
          focused: p.id === id,
        })));
        persistPanelSlots(next);
        return { panelSlots: next };
      }),
    resetPanelLayout: () => {
      const next = normalizePanelSlots(defaultPanelSlots());
      persistPanelSlots(next);
      set({
        panelSlots: next,
        leftSidebarWidth: LEFT_SIDEBAR_DEFAULT_WIDTH,
        codeModeAutoCollapsedLeftSidebar: false,
        rightSidebarWidth: RIGHT_SIDEBAR_DEFAULT_WIDTH,
        rightSidebarWidthRatio: null,
        rightPanelOpen: false,
        rightPanelExpanded: false,
        dockHeight: 240,
        dockCollapsed: true,
        activeBottomTab: "terminal",
      });
      writeLS(LS.layout.leftWidth, String(LEFT_SIDEBAR_DEFAULT_WIDTH));
      localStorage.removeItem(LS.layout.rightWidth);
      localStorage.removeItem(LS.layout.rightWidthRatio);
      writeLS(LS.layout.rightOpen, "0");
      writeLS(LS.layout.dockHeight, "240");
      writeLS(LS.layout.dockCollapsed, "1");
      writeLS(LS.layout.dockTab, "terminal");
    },
    setTerminalSessions: (sessions) =>
      set((s) => {
        const currentConversationId = s.conversationId || "";
        const ownedSessions = sessions.filter((session) => matchesTerminalSessionOwner(session, s)).map((session) => {
            const existing = s.terminalSessions.find((item) =>
              item.id === session.id && item.conversationId === session.conversationId);
            return {
              ...session,
              rawShellTitle: session.rawShellTitle ?? existing?.rawShellTitle,
              sessionKind: session.sessionKind ?? existing?.sessionKind,
              taskLabel: session.taskLabel ?? existing?.taskLabel,
            };
          });
        const savedActiveTerminalSessionId = currentConversationId
          ? s.conversationWorkbenchStates?.[currentConversationId]?.activeTerminalSessionId ?? null
          : null;
        const activeTerminalSessionId = [s.activeTerminalSessionId, savedActiveTerminalSessionId]
          .find((sessionId) => sessionId && ownedSessions.some((session) => session.id === sessionId))
          ?? ownedSessions[0]?.id
          ?? null;
        return {
          terminalSessions: ownedSessions,
          activeTerminalSessionId,
        };
      }),
    upsertTerminalSession: (session) =>
      set((s) => {
        if (!matchesTerminalSessionOwner(session, s)) return s;
        const exists = s.terminalSessions.some((item) => item.id === session.id);
        const terminalSessions = exists
          ? s.terminalSessions.map((item) => (item.id === session.id ? { ...item, ...session } : item))
          : [...s.terminalSessions, session];
        return {
          terminalSessions,
          activeTerminalSessionId: s.activeTerminalSessionId ?? session.id,
        };
      }),
    setTerminalShellTitle: (conversationId, sessionId, rawShellTitle) =>
      set((s) => {
        const live = conversationId === (s.conversationId ?? "");
        const workbench = s.conversationWorkbenchStates[conversationId];
        const sessions = live ? s.terminalSessions : workbench?.terminalSessions;
        const session = sessions?.find((item) => item.id === sessionId && item.conversationId === conversationId);
        if (!session || (live && !matchesTerminalSessionOwner(session, s)) || session.rawShellTitle === rawShellTitle) return s;
        const terminalSessions = sessions!.map((item) => item === session ? { ...item, rawShellTitle } : item);
        return live ? { terminalSessions } : {
          conversationWorkbenchStates: {
            ...s.conversationWorkbenchStates,
            [conversationId]: { ...workbench!, terminalSessions },
          },
        };
      }),
    upsertTerminalSnapshot: (snapshot) =>
      set((s) => {
        touchConversationWorkspaceAccess(snapshot.conversationId);
        const nextSnapshots = {
          ...s.terminalSnapshots,
          [snapshot.id]: snapshot,
        };
        const { patch } = buildInactiveConversationPrunePatch(
          { ...s, terminalSnapshots: nextSnapshots },
          { preserveDrafts: true },
        );
        return {
          terminalSnapshots: nextSnapshots,
          ...patch,
        };
      }),
    removeTerminalSession: (id) =>
      set((s) => {
        const terminalSessions = s.terminalSessions.filter((session) => session.id !== id);
        const { [id]: _removed, ...terminalSnapshots } = s.terminalSnapshots;
        return {
          terminalSessions,
          terminalSnapshots,
          activeTerminalSessionId:
            s.activeTerminalSessionId === id
              ? terminalSessions[0]?.id ?? null
              : s.activeTerminalSessionId,
        };
      }),
    setActiveTerminalSession: (id) => set({ activeTerminalSessionId: id }),
    markTerminalSessionTerminating: (sessionId, conversationId) =>
      set((s) => ({
        terminatingTerminalSessions: {
          ...s.terminatingTerminalSessions,
          [sessionId]: { conversationId },
        },
      })),
    releaseTerminalSessionTerminating: (sessionId) =>
      set((s) => {
        if (!(sessionId in s.terminatingTerminalSessions)) return s;
        const next = { ...s.terminatingTerminalSessions };
        delete next[sessionId];
        return { terminatingTerminalSessions: next };
      }),
    setTerminalRemovalFeedback: (conversationId, feedback) =>
      set((s) => {
        const owner = conversationId.trim();
        if (!owner) return s;
        if (!feedback) {
          if (!(owner in s.terminalRemovalFeedbackByConversation)) return s;
          const next = { ...s.terminalRemovalFeedbackByConversation };
          delete next[owner];
          return { terminalRemovalFeedbackByConversation: next };
        }
        return {
          terminalRemovalFeedbackByConversation: {
            ...s.terminalRemovalFeedbackByConversation,
            [owner]: feedback,
          },
        };
      }),
    restoreFailedTerminalSession: (owner, session, feedback) => {
      const targetOwner = owner.trim();
      if (!targetOwner) return;
      set((s) => {
        const terminalRemovalFeedbackByConversation = {
          ...s.terminalRemovalFeedbackByConversation,
          [targetOwner]: feedback,
        };
        if (s.conversationId === targetOwner) {
          const exists = s.terminalSessions.some((item) => item.id === session.id);
          const terminalSessions = exists
            ? s.terminalSessions.map((item) => (item.id === session.id ? { ...item, ...session } : item))
            : [...s.terminalSessions, session];
          return {
            terminalRemovalFeedbackByConversation,
            terminalSessions,
            activeTerminalSessionId: s.activeTerminalSessionId ?? session.id,
          };
        }
        const existingWorkbench = s.conversationWorkbenchStates[targetOwner];
        if (!existingWorkbench) {
          return { terminalRemovalFeedbackByConversation };
        }
        const prevSessions = existingWorkbench.terminalSessions ?? [];
        const existsInWorkbench = prevSessions.some((item) => item.id === session.id);
        const nextWorkbenchSessions = existsInWorkbench
          ? prevSessions.map((item) => (item.id === session.id ? { ...item, ...session } : item))
          : [...prevSessions, session];
        return {
          terminalRemovalFeedbackByConversation,
          conversationWorkbenchStates: {
            ...s.conversationWorkbenchStates,
            [targetOwner]: {
              ...existingWorkbench,
              terminalSessions: nextWorkbenchSessions,
              activeTerminalSessionId: existingWorkbench.activeTerminalSessionId ?? session.id,
              ...(feedback.hostLocation === "right"
                ? { rightPanelOpen: true, rightStackTab: "terminal" as const }
                : {}),
            },
          },
        };
      });
      const current = get();
      if (current.conversationId !== targetOwner) return;
      if (feedback.hostLocation === "bottom" && !current.showBottomPanel) {
        if (!current.rightPanelOpen || current.rightStackTab !== "terminal") {
          current.setRightStackTab("terminal");
        }
      } else if (feedback.hostLocation === "bottom" && (current.dockCollapsed || current.activeBottomTab !== "terminal")) {
        current.openBottomTab("terminal");
      } else if (feedback.hostLocation === "right" && (!current.rightPanelOpen || current.rightStackTab !== "terminal")) {
        current.setRightStackTab("terminal");
      }
    },
    openEditorFile: (path, label, target) => {
      if (typeof path !== "string" || !path.trim()) return;
      const current = get();
      if (isDesktop() && shouldOpenWithDefaultApp(path)) {
        void openPath(resolveLocalOpenPath(path, current.workingDirectory));
        return;
      }
      set((s) => {
        const normalizedPath = normalizeEditorOpenPath(path, s.workingDirectory);
        if (!normalizedPath) return {};
        const requestId = uniqueMessageId("open");
        const editorLabel = label ?? normalizedPath.split(/[/\\]/).pop() ?? normalizedPath;
        const editorSlot = s.panelSlots.find((p) => p.kind === "editor");
        const baseSlots = s.panelSlots.filter((p) => p.kind === "chat" || p.kind === "editor" || p.kind === "file");
        const line = Number.isFinite(target?.line) && Number(target?.line) > 0
          ? Math.floor(Number(target?.line))
          : undefined;
        const column = Number.isFinite(target?.column) && Number(target?.column) > 0
          ? Math.floor(Number(target?.column))
          : undefined;
        const nextSlots = editorSlot
          ? baseSlots.map((p) => p.kind === "editor" ? { ...p, label: editorLabel } : p)
          : [
              ...baseSlots,
              { id: `editor-${Date.now().toString(36)}`, kind: "editor" as const, label: editorLabel, size: 1.4 },
            ];
        const normalizedSlots = normalizePanelSlots(nextSlots.map((p) => ({ ...p, focused: p.kind === "editor", maximized: false })));
        persistPanelSlots(normalizedSlots);
        return {
          panelSlots: normalizedSlots,
          ...collapseLeftSidebarForCodeEntry(s),
          editorOpenRequests: [
            ...s.editorOpenRequests,
            {
              id: requestId,
              path: normalizedPath,
              preview: target?.preview,
              preserveFocus: target?.preserveFocus,
              ...(target?.exact || /[/\\]/.test(path) ? { exact: true } : {}),
              ...(target?.workspaceOwner ? { workspaceOwner: target.workspaceOwner }
                : { task: { conversationId: s.conversationId, draftId: s.activeConversationDraftId } }),
              ...(target?.retryOnError ? { retryOnError: true } : {}),
              ...(line ? { line } : {}),
              ...(column ? { column } : {}),
              ...(target?.endLine ? { endLine: target.endLine, endColumn: target.endColumn } : {}),
            },
          ],
          activeEditorOpenRequestId: requestId,
          activeEditorPath: normalizedPath,
          appMode: "code",
          rightPanelExpanded: false,
        };
      });
    },
    consumeEditorOpenRequest: (id) =>
      set((s) => ({
        editorOpenRequests: s.editorOpenRequests.filter((request) => request.id !== id),
        activeEditorPath: s.activeEditorOpenRequestId === id ? s.activeTabPath : s.activeEditorPath,
        activeEditorOpenRequestId: s.activeEditorOpenRequestId === id ? null : s.activeEditorOpenRequestId,
      })),
    toggleSideChat: () => {
      const state = get();
      if (state.sideChatOpen && state.rightPanelOpen && state.rightStackTab === "sidechat") {
        set({ sideChatOpen: false });
      } else {
        state.setRightStackTab("sidechat");
      }
    },
    closeSideChat: () => set({ sideChatOpen: false }),
    openSideChatWithSelection: (text, source, location) => {
      if (!text.trim()) return;
      const context = { text, ...(source ? { source } : {}), workspaceRoot: get().workingDirectory, ...location };
      set((state) => {
        const activeThreadId = findOwnedSideChatId(state, context.workspaceRoot, state.conversationId);
        if (activeThreadId && state.sideChats[activeThreadId]) {
          return {
            sideChatOpen: true,
            activeSideChatId: activeThreadId,
            sideChats: {
              ...state.sideChats,
              [activeThreadId]: { ...state.sideChats[activeThreadId], selectedContext: context },
            },
          };
        }
        return { sideChatOpen: true, sideChatPendingContext: context };
      });
      get().setRightStackTab("sidechat");
    },
    addBackgroundTask: (task) =>
      set((s) => {
        const sameOwner = (item: typeof task) => (
          item.id === task.id && item.conversationId === task.conversationId
        );
        const isActiveStatus = (status: typeof task.status) => (
          status === "running" || status === "stalled"
        );
        const existing = s.backgroundTasks.find(sameOwner);
        const settledStatus = existing && !isActiveStatus(existing.status)
          ? existing.status
          : undefined;
        const nextTasks = [
          {
            ...existing,
            ...task,
            // Background command ids are one-shot. Replayed start events may
            // enrich the record but cannot reopen a completed command.
            status: settledStatus && isActiveStatus(task.status)
              ? settledStatus
              : existing?.status === "stalled" && task.status === "running"
                ? "stalled"
              : task.status,
            timestamp: existing?.timestamp ?? task.timestamp,
          },
          ...s.backgroundTasks.filter((item) => !sameOwner(item)),
        ];
        const retainedSettledIds = new Set(
          nextTasks
            .filter((item) => !isActiveStatus(item.status) && !item.cleanupPending)
            .slice(0, 30)
            .map((item) => `${item.conversationId}\u0000${item.id}`),
        );
        return {
          backgroundTasks: nextTasks.filter(
            (item) => isActiveStatus(item.status) || item.cleanupPending
              || retainedSettledIds.has(`${item.conversationId}\u0000${item.id}`),
          ),
        };
      }),
    addBrowserAnnotation: (annotation) =>
      set((s) => ({
        browserAnnotations: [annotation, ...s.browserAnnotations.filter((item) => item.id !== annotation.id)].slice(0, 80),
      })),
    removeBrowserAnnotation: (id) =>
      set((s) => ({
        browserAnnotations: s.browserAnnotations.filter((item) => item.id !== id),
      })),
    clearBrowserAnnotations: (target) =>
      set((s) => ({
        browserAnnotations: target
          ? s.browserAnnotations.filter((item) =>
              target.targetId && item.targetId === target.targetId
                ? false
                : target.url && item.url === target.url
                  ? false
                  : true,
            )
          : [],
      })),
    prStatus: null,
    ciChecks: [],
    setPrStatus: (pr, checks) => set({ prStatus: pr, ciChecks: checks }),
    scheduledTasks: [],
    setScheduledTasks: (tasks) => set({ scheduledTasks: tasks }),
    scheduledTaskRuns: [],
    setScheduledTaskRuns: (runs) => set({ scheduledTaskRuns: runs }),
    pruneInactiveConversationState: (options) => {
      const current = get();
      const { patch, evicted } = buildInactiveConversationPrunePatch(current, options);
      if (Object.keys(patch).length > 0) {
        pruningWorkspaceLru = true;
        try {
          set(patch);
        } finally {
          pruningWorkspaceLru = false;
        }
      }
      return evicted;
    },
  };
};
