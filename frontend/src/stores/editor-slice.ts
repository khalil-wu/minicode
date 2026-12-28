import type { StateCreator } from "zustand";
import type { AppStore, EditorSlice, EditorTab } from "./types";
import {
  editorPathsEqual,
  editorPathComparisonKey,
  editorWorkspaceKey,
  cacheClosedEditorTabsForWorkspace,
  cacheEditorStateForWorkspace,
  collapseLeftSidebarForCodeEntry,
  editorStateForWorkspace,
  ensureCodePanelSlots,
  normalizeEditorPath,
  normalizePanelSlots,
  notifyTrackedEditModelBaseline,
  notifyTrackedEditModelRename,
  persistPanelSlots,
  persistEditorTabs,
  renameEditorViewState,
  readLS,
  writeLS,
  LS,
  uniqueMessageId,
} from "./shared-helpers";
import { isPreviewableMediaPath } from "../lib/media-types";
import { workspaceRootsEqual } from "../lib/workspace-path";
import { safeJsonParse } from "../lib/safe-parse";
import { renameWorkspaceOwner, workspaceRequestPath } from "../protocol/workspace-owner";
import { cachedEditorDrafts } from "./editor-drafts";
import { applyWorkbenchPreferences, migrateWorkbenchPreferences, persistedWorkbenchPreferences, type WorkbenchPreferences } from "../lib/workbench-preferences";
import { translateApp } from "../i18n";
import { dismissToast, pushToast } from "../overlays/ToastContainer";
import { editorEncodingId, editorTabHasChanges } from "../lib/editor-encoding";
import { nativeTextFileWorkingCopies } from "./native-text-file-working-copies";
import { getPreviouslyFocusedElement } from "../hooks/useFocusTrap";
import { isValidSpotlightReturnFocus } from "../overlays/spotlight-store";
import {
  acknowledgeOverlayReturnFocus,
  clearOverlayReturnFocus,
  consumePendingOrClearOverlayReturnFocus,
  getOverlayReturnFocus,
  handoffOverlayReturnFocus,
} from "../overlays/CommandPaletteHandoff";

const MAX_CLOSED_EDITOR_TABS = 20;

const pushClosedEditorTabs = (existing: string[], paths: string[], workspaceRoot: string): string[] => {
  let next = [...existing];
  for (const rawPath of paths) {
    const normalized = normalizeEditorPath(rawPath, workspaceRoot);
    if (!normalized) continue;
    next = next.filter((entry) => !editorPathsEqual(entry, normalized, workspaceRoot));
    next.push(normalized);
  }
  return next.length > MAX_CLOSED_EDITOR_TABS ? next.slice(next.length - MAX_CLOSED_EDITOR_TABS) : next;
};

const removeClosedEditorTab = (existing: string[], path: string, workspaceRoot: string): string[] => {
  const normalized = normalizeEditorPath(path, workspaceRoot);
  if (!normalized) return existing;
  const filtered = existing.filter((entry) => !editorPathsEqual(entry, normalized, workspaceRoot));
  return filtered.length === existing.length ? existing : filtered;
};

const panelSlotsAfterClosingLastEditor = (state: AppStore) => {
  if (state.appMode !== "code") {
    return normalizePanelSlots(state.panelSlots.filter((slot) => slot.kind !== "editor"));
  }
  const hasEditor = state.panelSlots.some((slot) => slot.kind === "editor");
  const base = hasEditor ? state.panelSlots : ensureCodePanelSlots(state.panelSlots);
  return normalizePanelSlots(
    base.map((slot) => ({
      ...slot,
      label: slot.kind === "editor" ? "File" : slot.label,
      focused: slot.kind === "editor",
    })),
  );
};

export const createEditorSlice: StateCreator<AppStore, [], [], EditorSlice> = (set, get) => {
  const initialEditorState = editorStateForWorkspace("");
  const rawPreferences = safeJsonParse<unknown>(readLS("minicode.workbench.preferences") ?? "{}", {});
  const storedPreferences = rawPreferences && typeof rawPreferences === "object" && !Array.isArray(rawPreferences)
    ? rawPreferences as Partial<WorkbenchPreferences> & { speechVocabulary?: string }
    : {};
  const workbenchPreferences = migrateWorkbenchPreferences(storedPreferences);
  if ("speechVocabulary" in storedPreferences) writeLS("minicode.workbench.preferences", JSON.stringify(workbenchPreferences));
  let preferenceErrorToast: string | null = null;
  type WorkspaceEditorState = Pick<AppStore, "editorTabs" | "closedEditorTabs" | "activeTabPath" | "activeEditorPath" | "editorOpenRequests">;
  const updateWorkspace = (workspaceRoot: string, update: (state: WorkspaceEditorState) => Partial<WorkspaceEditorState>) => {
    set((state) => {
      if (workspaceRootsEqual(workspaceRoot, state.workingDirectory)) return update(state);
      const cached = editorStateForWorkspace(workspaceRoot);
      const next = { ...cached, ...update(cached) };
      persistEditorTabs(next.editorTabs, workspaceRoot, next);
      cacheEditorStateForWorkspace(workspaceRoot, next.editorTabs, next.activeTabPath, next.activeEditorPath);
      cacheClosedEditorTabsForWorkspace(workspaceRoot, next.closedEditorTabs);
      return {};
    });
  };
  return {
    inlineCompletionUsage: { requests: 0, inputTokens: 0, outputTokens: 0, lastError: "", pending: false },
    workbenchPreferences,
    setWorkbenchPreferences: (patch) => {
      const workbenchPreferences = { ...get().workbenchPreferences, ...patch };
      if (!writeLS("minicode.workbench.preferences", JSON.stringify(persistedWorkbenchPreferences(workbenchPreferences)))) {
        const message = Object.keys(patch).length === 1 && "composerSpellCheck" in patch
          ? "未能保存拼写检查偏好设置"
          : "无法保存编辑器设置，请检查存储空间后重试。";
        preferenceErrorToast = pushToast(translateApp(message), "error", undefined, undefined, { id: "editor-preferences-persist-failure" });
        return false;
      }
      if (preferenceErrorToast) {
        dismissToast(preferenceErrorToast);
        preferenceErrorToast = null;
      }
      applyWorkbenchPreferences(workbenchPreferences);
      set({ workbenchPreferences });
      return true;
    },
    pinEditorTab: (path, pinned) => set((state) => ({
      editorTabs: state.editorTabs.map((tab) => editorPathsEqual(tab.path, path, state.workingDirectory) ? { ...tab, pinned, preview: false } : tab)
        .sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned))),
    })),
    keepEditorTab: (path) => set((state) => ({
      editorTabs: state.editorTabs.map((tab) => editorPathsEqual(tab.path, path, state.workingDirectory) ? { ...tab, preview: false } : tab),
    })),
    moveEditorTab: (tabId, targetIndex, workspaceRoot = get().workingDirectory) => set((state) => {
      if (!workspaceRootsEqual(workspaceRoot, state.workingDirectory) || !Number.isFinite(targetIndex)) return {};
      const fromIndex = state.editorTabs.findIndex((tab) => tab.id === tabId);
      if (fromIndex < 0) return {};
      const tab = state.editorTabs[fromIndex];
      const pinnedCount = state.editorTabs.filter((entry) => entry.pinned).length;
      const firstIndex = tab.pinned ? 0 : pinnedCount;
      const lastIndex = tab.pinned ? pinnedCount - 1 : state.editorTabs.length - 1;
      const toIndex = Math.max(firstIndex, Math.min(lastIndex, Math.trunc(targetIndex)));
      if (fromIndex === toIndex) return {};
      const editorTabs = [...state.editorTabs];
      editorTabs.splice(fromIndex, 1);
      editorTabs.splice(toIndex, 0, tab.preview ? { ...tab, preview: false } : tab);
      return { editorTabs };
    }),
    setEditorTabLanguage: (path, language) => set((state) => ({
      editorTabs: state.editorTabs.map((tab) => editorPathsEqual(tab.path, path, state.workingDirectory) ? { ...tab, language } : tab),
    })),
    setEditorTabEncoding: (path, requestedEncoding) => {
      const encoding = editorEncodingId(requestedEncoding);
      if (!encoding) return;
      set((state) => {
        const editorTabs = state.editorTabs.map((tab) => editorPathsEqual(tab.path, path, state.workingDirectory)
          && !tab.readOnly && !tab.loading && !tab.error && !tab.largeFile
          ? { ...tab, encoding, encodingDirty: true, nativeDirty: undefined, encodingVersion: (tab.encodingVersion ?? 0) + 1, preview: false }
          : tab);
        persistEditorTabs(editorTabs, state.workingDirectory);
        return { editorTabs };
      });
    },
    ...initialEditorState,
    editorExplorerOpen: true,
    setEditorExplorerOpen: (open) => set({ editorExplorerOpen: open }),
    workspaceSearchOpen: false,
    workspaceSearchTarget: null,
    openWorkspaceSearch: (target) => set((state) => {
      if (target) {
        if (state.commandPaletteOpen && !state.workspaceSearchTarget) {
          const handedOff = isValidSpotlightReturnFocus(getOverlayReturnFocus("commandPalette"))
            ?? isValidSpotlightReturnFocus(getPreviouslyFocusedElement());
          handoffOverlayReturnFocus("fileContentSearch", handedOff);
          acknowledgeOverlayReturnFocus("fileContentSearch");
        } else if (state.commandPaletteOpen && state.workspaceSearchTarget) {
          const existing = isValidSpotlightReturnFocus(getOverlayReturnFocus("fileContentSearch"));
          if (existing) {
            handoffOverlayReturnFocus("fileContentSearch", existing);
            acknowledgeOverlayReturnFocus("fileContentSearch");
          } else {
            clearOverlayReturnFocus("fileContentSearch", true);
          }
        } else {
          consumePendingOrClearOverlayReturnFocus("fileContentSearch");
        }
        clearOverlayReturnFocus("commandPalette", true);
        return { workspaceSearchTarget: target, commandPaletteOpen: true, settingsOpen: false, modelsOpen: false, skillsMarketplaceOpen: false };
      }
      const panelSlots = ensureCodePanelSlots(state.panelSlots).map((slot) => ({ ...slot, focused: slot.kind === "editor" }));
      persistPanelSlots(panelSlots);
      return {
        appMode: "code",
        panelSlots,
        ...collapseLeftSidebarForCodeEntry(state),
        editorExplorerOpen: true,
        workspaceSearchOpen: true,
        workspaceSearchTarget: null,
        rightPanelExpanded: false,
        settingsOpen: false, modelsOpen: false,
        skillsMarketplaceOpen: false,
      };
    }),
    closeWorkspaceSearch: () => set((state) => {
      if (state.workspaceSearchTarget) clearOverlayReturnFocus("fileContentSearch", true);
      return {
        workspaceSearchOpen: false,
        workspaceSearchTarget: null,
        ...(state.workspaceSearchTarget ? { commandPaletteOpen: false } : {}),
      };
    }),
    queueEditorBufferTransaction: (path, transaction, original, contentHash, workspaceRoot) => updateWorkspace(workspaceRoot, (state) => {
      const existing = state.editorTabs.find((tab) => editorPathsEqual(tab.path, path, workspaceRoot));
      const tab = existing ?? { id: uniqueMessageId("editor"), path, content: transaction.before, original, contentHash, loading: false, error: null };
      const updated = { ...tab, content: transaction.after, nativeDirty: transaction.after !== tab.content ? undefined : tab.nativeDirty, recoveryPending: false, preview: false, pendingBufferTransactions: [...(tab.pendingBufferTransactions ?? []), transaction] };
      return { editorTabs: existing ? state.editorTabs.map((entry) => entry === existing ? updated : entry) : [...state.editorTabs, updated] };
    }),
    consumeEditorBufferTransactions: (path, workspaceRoot) => updateWorkspace(workspaceRoot, (state) => ({
      editorTabs: state.editorTabs.map((tab) => editorPathsEqual(tab.path, path, workspaceRoot) ? { ...tab, pendingBufferTransactions: undefined } : tab),
    })),
    agentEditReviewKept: (() => {
      const raw = safeJsonParse<unknown>(readLS(LS.editorReviewKept) ?? "{}", {});
      return raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, string[]> : {};
    })(),
    keepAgentEditBlocks: (scope, keys) => set((state) => {
      const agentEditReviewKept = { ...state.agentEditReviewKept, [scope]: [...new Set([...(state.agentEditReviewKept[scope] ?? []), ...keys])] };
      writeLS(LS.editorReviewKept, JSON.stringify(agentEditReviewKept));
      return { agentEditReviewKept };
    }),
    openEditorTab: (path, { activate = true, preview = false, workspaceOwner, retryOnError = false } = {}) =>
      set((s) => {
        const normalizedPath = normalizeEditorPath(path, s.workingDirectory);
        if (!normalizedPath) return {};
        const closedEditorTabs = removeClosedEditorTab(s.closedEditorTabs, normalizedPath, s.workingDirectory);
        if (closedEditorTabs !== s.closedEditorTabs) {
          cacheClosedEditorTabsForWorkspace(s.workingDirectory, closedEditorTabs);
        }
        const existing = s.editorTabs.find((t) => editorPathsEqual(t.path, normalizedPath, s.workingDirectory));
        const selection = activate ? {
          activeTabPath: existing?.path ?? normalizedPath,
          activeEditorPath: existing?.path ?? normalizedPath,
          activeEditorOpenRequestId: null,
        } : {};
        const retained = !existing && nativeTextFileWorkingCopies.get(s.workingDirectory, normalizedPath);
        if (retained) {
          const tab = { ...retained.tab, ...(workspaceOwner ? { workspaceOwner } : {}), preview: false, lastActivated: activate ? Date.now() : retained.tab.lastActivated };
          retained.isOpen = true; retained.update(tab);
          const editorTabs = [...s.editorTabs, tab]; persistEditorTabs(editorTabs, s.workingDirectory);
          return { editorTabs, closedEditorTabs, ...selection };
        }
        if (existing) {
          const hasUnsavedEdits = editorTabHasChanges(existing)
            || Boolean(existing.draftRestored)
            || Boolean(existing.draftRestorePending);
          if (retryOnError && !existing.loading && Boolean(existing.error) && !hasUnsavedEdits) {
            return {
              ...selection,
              closedEditorTabs,
              editorTabs: s.editorTabs.map((tab) => (
                tab === existing
                  ? {
                      ...tab,
                      loading: true,
                      error: null,
                      recoveryPending: false,
                      workspaceOwner: workspaceOwner ?? tab.workspaceOwner,
                      lastActivated: activate ? Date.now() : tab.lastActivated,
                      preview: preview && tab.preview,
                    }
                  : tab
              )),
            };
          }
          if (!existing.externalChanged || !isPreviewableMediaPath(normalizedPath)) {
            return {
              ...selection,
              closedEditorTabs,
              editorTabs: s.editorTabs.map((tab) => (
                tab === existing
                  ? {
                      ...tab,
                      ...(workspaceOwner ? { workspaceOwner } : {}),
                      lastActivated: activate ? Date.now() : tab.lastActivated,
                      preview: preview && tab.preview,
                    }
                  : tab
              )),
            };
          }
          return {
            ...selection,
            closedEditorTabs,
            editorTabs: s.editorTabs.map((tab) => (
              editorPathsEqual(tab.path, existing.path, s.workingDirectory)
                ? { ...tab, ...(workspaceOwner ? { workspaceOwner } : {}), externalChanged: false }
                : tab
            )),
          };
        }
        const tab: EditorTab = {
          id: uniqueMessageId("editor"),
          path: normalizedPath,
          content: "",
          original: "",
          loading: true,
          recoveryPending: cachedEditorDrafts(editorWorkspaceKey(s.workingDirectory)) === undefined,
          error: null,
          largeFile: false,
          loadWarning: null,
          sizeBytes: undefined,
          readOnly: false,
          ...(workspaceOwner ? { workspaceOwner } : {}),
          preview: preview && s.workbenchPreferences.previewTabs,
          lastActivated: activate ? Date.now() : 0,
        };
        const next = [...s.editorTabs.filter((entry) => !tab.preview || !entry.preview || entry.pinned || editorTabHasChanges(entry)), tab];
        persistEditorTabs(next, s.workingDirectory);
        return { editorTabs: next, closedEditorTabs, ...selection };
      }),
    closeEditorTab: (path) =>
      set((s) => {
        const normalizedPath = normalizeEditorPath(path, s.workingDirectory);
        const idx = s.editorTabs.findIndex((t) => editorPathsEqual(t.path, normalizedPath, s.workingDirectory));
        if (idx === -1) return {};
        const targetPath = s.editorTabs[idx].path;
        const closing = s.editorTabs[idx];
        if (nativeTextFileWorkingCopies.get(s.workingDirectory, closing.path)?.tab.id === closing.id) nativeTextFileWorkingCopies.detach(s.workingDirectory, closing);
        const closedEditorTabs = pushClosedEditorTabs(s.closedEditorTabs, [targetPath], s.workingDirectory);
        cacheClosedEditorTabsForWorkspace(s.workingDirectory, closedEditorTabs);
        const editorOpenRequests = s.editorOpenRequests.filter((request) => !editorPathsEqual(request.path, targetPath, s.workingDirectory));
        const activeEditorOpenRequestId = editorOpenRequests.some((request) => request.id === s.activeEditorOpenRequestId)
          ? s.activeEditorOpenRequestId : null;
        const next = s.editorTabs.filter((t) => !editorPathsEqual(t.path, targetPath, s.workingDirectory));
        persistEditorTabs(next, s.workingDirectory);
        let activeTabPath = s.activeTabPath;
        if (editorPathsEqual(activeTabPath, targetPath, s.workingDirectory)) {
          activeTabPath = [...next].sort((a, b) => (b.lastActivated ?? 0) - (a.lastActivated ?? 0))[0]?.path ?? null;
        }
        const activeEditorPath = editorPathsEqual(s.activeEditorPath, targetPath, s.workingDirectory) ? activeTabPath : s.activeEditorPath;
        if (next.length > 0) return { editorTabs: next, closedEditorTabs, activeTabPath, activeEditorPath, editorOpenRequests, activeEditorOpenRequestId };
        const panelSlots = panelSlotsAfterClosingLastEditor(s);
        persistPanelSlots(panelSlots);
        return {
          editorTabs: next,
          closedEditorTabs,
          activeTabPath,
          activeEditorPath,
          editorOpenRequests,
          activeEditorOpenRequestId,
          panelSlots,
        };
      }),
    closeOtherEditorTabs: (path) =>
      set((s) => {
        const normalizedPath = normalizeEditorPath(path, s.workingDirectory);
        const selected = s.editorTabs.find((t) => editorPathsEqual(t.path, normalizedPath, s.workingDirectory));
        if (!selected) return {};
        const closedPaths = s.editorTabs.filter((tab) => tab !== selected && !tab.pinned).map((tab) => tab.path);
        const closedEditorTabs = pushClosedEditorTabs(s.closedEditorTabs, closedPaths, s.workingDirectory);
        cacheClosedEditorTabsForWorkspace(s.workingDirectory, closedEditorTabs);
        const next = s.editorTabs.filter((tab) => tab === selected || tab.pinned)
          .map((tab) => tab === selected && tab.preview ? { ...tab, preview: false } : tab);
        persistEditorTabs(next, s.workingDirectory);
        return {
          editorTabs: next,
          closedEditorTabs,
          activeTabPath: selected.path,
          editorOpenRequests: [],
          activeEditorOpenRequestId: null,
          activeEditorPath: selected.path,
        };
      }),
    closeAllEditorTabs: () =>
      set((s) => {
        const closedPaths = s.editorTabs.filter((tab) => !tab.pinned).map((tab) => tab.path);
        const closedEditorTabs = pushClosedEditorTabs(s.closedEditorTabs, closedPaths, s.workingDirectory);
        cacheClosedEditorTabsForWorkspace(s.workingDirectory, closedEditorTabs);
        const next = s.editorTabs.filter((tab) => tab.pinned);
        persistEditorTabs(next, s.workingDirectory);
        if (next.length) {
          const activeTabPath = next.some((tab) => editorPathsEqual(tab.path, s.activeTabPath, s.workingDirectory))
            ? s.activeTabPath : [...next].sort((a, b) => (b.lastActivated ?? 0) - (a.lastActivated ?? 0))[0].path;
          const activeEditorPath = next.some((tab) => editorPathsEqual(tab.path, s.activeEditorPath, s.workingDirectory))
            ? s.activeEditorPath : activeTabPath;
          const editorOpenRequests = s.editorOpenRequests.filter((request) => next.some((tab) => editorPathsEqual(tab.path, request.path, s.workingDirectory)));
          const activeEditorOpenRequestId = editorOpenRequests.some((request) => request.id === s.activeEditorOpenRequestId)
            ? s.activeEditorOpenRequestId : null;
          return { editorTabs: next, closedEditorTabs, activeTabPath, activeEditorPath, editorOpenRequests, activeEditorOpenRequestId };
        }
        const panelSlots = panelSlotsAfterClosingLastEditor(s);
        persistPanelSlots(panelSlots);
        return {
          editorTabs: [],
          closedEditorTabs,
          activeTabPath: null,
          activeEditorPath: null,
          editorOpenRequests: [],
          activeEditorOpenRequestId: null,
          panelSlots,
        };
      }),
    reopenClosedEditorTab: () => {
      const state = get();
      if (!state.closedEditorTabs.length) return null;
      const remaining = [...state.closedEditorTabs];
      let target: string | null = null;
      while (remaining.length > 0) {
        const candidate = remaining.pop()!;
        if (!state.editorTabs.some((tab) => editorPathsEqual(tab.path, candidate, state.workingDirectory))) {
          target = candidate;
          break;
        }
      }
      set({ closedEditorTabs: remaining });
      cacheClosedEditorTabsForWorkspace(state.workingDirectory, remaining);
      if (!target) return null;
      state.openEditorFile(target, undefined, { exact: true });
      return target;
    },
    renameEditorPath: (path, newPath, workspaceRoot, renamedOwner) => {
      const source = normalizeEditorPath(path, workspaceRoot);
      const destination = normalizeEditorPath(newPath, workspaceRoot);
      const sourceKey = editorPathComparisonKey(source, workspaceRoot);
      const renamedPath = (value: string): string => {
        const normalized = normalizeEditorPath(value, workspaceRoot);
        const key = editorPathComparisonKey(normalized, workspaceRoot);
        return key === sourceKey || key.startsWith(`${sourceKey}/`)
          ? `${destination}${normalized.slice(source.length)}`
          : value;
      };
      updateWorkspace(workspaceRoot, (state) => {
        const renamedTab = (tab: EditorTab): EditorTab => {
          const normalizedOld = normalizeEditorPath(tab.path, workspaceRoot);
          const nextPath = renamedPath(tab.path);
          if (nextPath === tab.path) return tab;
          renameEditorViewState(workspaceRoot, tab.path, nextPath);
          const renamedSuffix = normalizedOld.slice(source.length);
          const workspaceOwner = renameWorkspaceOwner(
            tab.workspaceOwner,
            workspaceRequestPath(normalizedOld, workspaceRoot),
            workspaceRequestPath(nextPath, workspaceRoot),
            renamedSuffix,
            renamedOwner,
          );
          return {
            ...tab,
            path: nextPath,
            workspaceOwner,
            recoveryPath: tab.recoveryPending ? tab.recoveryPath ?? tab.path : undefined,
          };
        };
        const editorTabs = state.editorTabs.map(renamedTab);
        for (const copy of nativeTextFileWorkingCopies.workingCopies(workspaceRoot)) {
          const renamed = editorTabs.find(tab => tab.id === copy.tab.id) ?? renamedTab(copy.tab);
          if (renamed !== copy.tab) nativeTextFileWorkingCopies.moveResource(copy, renamed);
        }
        const closedEditorTabs = state.closedEditorTabs.map(renamedPath);
        if (workspaceRootsEqual(workspaceRoot, get().workingDirectory)) {
          cacheClosedEditorTabsForWorkspace(workspaceRoot, closedEditorTabs);
        }
        persistEditorTabs(editorTabs, workspaceRoot);
        return {
          editorTabs,
          closedEditorTabs,
          activeTabPath: state.activeTabPath && renamedPath(state.activeTabPath),
          activeEditorPath: state.activeEditorPath && renamedPath(state.activeEditorPath),
          editorOpenRequests: state.editorOpenRequests.map((request) => {
            const path = renamedPath(request.path);
            return path === request.path ? request : { ...request, path };
          }),
        };
      });
      set((state) => {
        const workspaceKey = editorWorkspaceKey(workspaceRoot);
        const agentEditReviewKept = Object.fromEntries(Object.entries(state.agentEditReviewKept).map(([scope, keys]) => {
          const owner = JSON.parse(scope) as string[];
          if (owner[0] === workspaceKey) owner[3] = editorPathComparisonKey(renamedPath(owner[3]), workspaceRoot);
          return [JSON.stringify(owner), keys];
        }));
        writeLS(LS.editorReviewKept, JSON.stringify(agentEditReviewKept));
        return { agentEditReviewKept };
      });
      set((state) => {
        if (!workspaceRootsEqual(workspaceRoot, state.workingDirectory) || !state.activeTabPath) return {};
        const label = state.activeTabPath.split("/").at(-1)!;
        const panelSlots = state.panelSlots.map((slot) => slot.kind === "editor" ? { ...slot, label } : slot);
        persistPanelSlots(panelSlots);
        return { panelSlots };
      });
      notifyTrackedEditModelRename({ workspaceRoot, oldPath: source, newPath: destination });
    },
    setActiveTab: (path) => set((s) => {
      const normalizedPath = normalizeEditorPath(path, s.workingDirectory);
      const existing = s.editorTabs.find((tab) => editorPathsEqual(tab.path, normalizedPath, s.workingDirectory));
      const activePath = existing?.path ?? normalizedPath;
      return { activeTabPath: activePath, activeEditorPath: activePath, activeEditorOpenRequestId: null,
        editorTabs: s.editorTabs.map((tab) => tab === existing ? { ...tab, lastActivated: Date.now() } : tab) };
    }),
    updateTabContent: (path, content) =>
      set((s) => {
        const normalizedPath = normalizeEditorPath(path, s.workingDirectory);
        return {
          editorTabs: s.editorTabs.map((t) =>
            editorPathsEqual(t.path, normalizedPath, s.workingDirectory) && !t.readOnly ? { ...t, content, nativeDirty: content !== t.content ? undefined : t.nativeDirty, recoveryPending: false, preview: content !== t.original ? false : t.preview, draftRestored: t.draftRestored && content !== t.original } : t
          ),
        };
      }),
    adoptEditorModelChanges: (changes, workspaceRoot) => {
      updateWorkspace(workspaceRoot, (state) => {
        let editorTabs = state.editorTabs;
        for (const change of changes) {
          const path = normalizeEditorPath(change.path, workspaceRoot);
          const existing = editorTabs.find((tab) => editorPathsEqual(tab.path, path, workspaceRoot));
          if (existing) {
            editorTabs = editorTabs.map((tab) => tab === existing ? { ...tab, content: change.content, nativeDirty: change.content !== tab.content ? undefined : tab.nativeDirty, recoveryPending: false, preview: change.content !== tab.original ? false : tab.preview, draftRestored: tab.draftRestored && change.content !== tab.original } : tab);
          } else if (nativeTextFileWorkingCopies.get(workspaceRoot, path)) {
            const copy = nativeTextFileWorkingCopies.get(workspaceRoot, path)!;
            copy.update({ ...copy.tab, content: change.content, recoveryPending: false });
          } else if (change.content !== change.original) {
            editorTabs = [...editorTabs, {
              id: uniqueMessageId("editor"), path, content: change.content, original: change.original,
              contentHash: change.contentHash, sizeBytes: change.sizeBytes,
              loading: false, error: null, externalChanged: false, readOnly: false, largeFile: false,
            }];
          }
        }
        persistEditorTabs(editorTabs, workspaceRoot);
        return { editorTabs };
      });
    },
    markTabLoaded: (path, content, error, contentHash, meta) => {
      let syncedUpdate: { workspaceRoot: string; path: string; original: string; contentHash?: string; sizeBytes?: number } | null = null;
      set((s) => {
        const normalizedPath = normalizeEditorPath(path, s.workingDirectory);
        const loadedRecord = (t: EditorTab): EditorTab => {
          if (!editorPathsEqual(t.path, normalizedPath, s.workingDirectory)) return t;
          const diskChanged = t.byteHash && meta?.byteHash
            ? t.byteHash !== meta.byteHash
            : content !== (t.diskContent ?? t.original);
          const preserveBuffer = t.draftRestorePending || (meta?.preserveEdits && editorTabHasChanges(t));
          const hasBaseline = t.draftRestorePending || t.contentHash !== undefined || t.byteHash !== undefined || t.diskContent !== undefined;
          const preserveBaseline = Boolean(preserveBuffer && (error || meta?.largeFile || meta?.readOnly || (hasBaseline && diskChanged)));
          return {
                ...t,
                recoveryPending: false,
                content: preserveBuffer ? t.content : content,
                original: preserveBuffer && (hasBaseline || preserveBaseline) ? t.original : content,
                contentHash: preserveBaseline ? t.contentHash : contentHash,
                encoding: preserveBuffer ? t.encoding ?? meta?.encoding : meta?.encoding ?? t.encoding,
                diskEncoding: preserveBaseline ? t.diskEncoding : meta?.encoding ?? t.diskEncoding,
                byteHash: preserveBaseline ? t.byteHash : meta?.byteHash,
                diskContent: preserveBaseline ? t.diskContent : content,
                encodingDirty: preserveBuffer ? t.encodingDirty : false,
                nativeDirty: preserveBuffer ? t.nativeDirty : undefined,
                externalChanged: preserveBaseline,
                loading: false,
                error: preserveBuffer ? null : error ?? null,
                largeFile: preserveBuffer ? false : Boolean(meta?.largeFile),
                loadWarning: preserveBuffer && error ? error : meta?.loadWarning ?? null,
                sizeBytes: preserveBaseline ? t.sizeBytes : meta?.sizeBytes,
                readOnly: preserveBuffer ? t.readOnly : Boolean(meta?.readOnly),
                workspaceOwner: meta?.workspaceOwner ?? t.workspaceOwner,
                draftRestorePending: false,
                draftRestored: Boolean(t.draftRestorePending || (preserveBuffer && t.draftRestored)),
              };
        };
        const copy = nativeTextFileWorkingCopies.get(s.workingDirectory, normalizedPath);
        if (copy) copy.update(loadedRecord(copy.tab));
        const loadedTabs = s.editorTabs.map(loadedRecord);
        const updatedTab = loadedTabs.find((t) => editorPathsEqual(t.path, normalizedPath, s.workingDirectory));
        if (updatedTab && !error && !meta?.largeFile && !meta?.readOnly && !updatedTab.readOnly) {
          syncedUpdate = {
            workspaceRoot: s.workingDirectory,
            path: normalizedPath,
            original: updatedTab.diskContent ?? updatedTab.original,
            contentHash: updatedTab.contentHash,
            sizeBytes: updatedTab.sizeBytes,
          };
        }
        persistEditorTabs(loadedTabs, s.workingDirectory);
        return { editorTabs: loadedTabs };
      });
      if (syncedUpdate) notifyTrackedEditModelBaseline(syncedUpdate);
    },
    markTabSaved: (path, savedContent, contentHash, sizeBytes, workspaceRoot = get().workingDirectory, workspaceOwner, encodingMeta) => {
      const normalizedPath = normalizeEditorPath(path, workspaceRoot);
      const encodedTail = normalizedPath.split("/").map((segment) => encodeURIComponent(segment)).join("/");
      const savedRecord = (tab: EditorTab): EditorTab => {
          if (!editorPathsEqual(tab.path, normalizedPath, workspaceRoot)) return tab;
          const prevOwner = tab.workspaceOwner;
          const keepPrevOwner = Boolean(
            workspaceOwner?.path_uri
            && prevOwner?.path_uri
            && workspaceOwner.path_uri !== prevOwner.path_uri
            && prevOwner.path_uri.endsWith(`/${encodedTail}`)
            && !workspaceOwner.path_uri.endsWith(`/${encodedTail}`),
          );
          const nextOwner = keepPrevOwner ? prevOwner : (workspaceOwner ?? prevOwner);
          return {
            ...tab,
            original: savedContent,
            nativeDirty: undefined,
            contentHash,
            sizeBytes,
            ...(encodingMeta ? {
              encoding: (tab.encodingVersion ?? 0) === (encodingMeta.encodingVersion ?? 0) ? encodingMeta.encoding : tab.encoding,
              diskEncoding: encodingMeta.encoding,
              byteHash: encodingMeta.byteHash,
              diskContent: encodingMeta.diskContent ?? savedContent,
              encodingDirty: (tab.encodingVersion ?? 0) === (encodingMeta.encodingVersion ?? 0) ? false : tab.encodingDirty,
            } : {}),
            externalChanged: false,
            error: null,
            draftRestored: false,
            ...(nextOwner ? { workspaceOwner: nextOwner } : {}),
          };
      };
      const copy = nativeTextFileWorkingCopies.get(workspaceRoot, normalizedPath);
      if (copy) copy.update(savedRecord(copy.tab));
      updateWorkspace(workspaceRoot, (s) => ({ editorTabs: s.editorTabs.map(savedRecord) }));
      notifyTrackedEditModelBaseline({
        workspaceRoot,
        path: normalizedPath,
        original: encodingMeta?.diskContent ?? savedContent,
        contentHash,
        sizeBytes,
      });
    },
    markTabExternalChanged: (path, { workspaceRoot = get().workingDirectory, changed = true } = {}) =>
      updateWorkspace(workspaceRoot, (s) => {
        const normalized = path.replace(/\\/g, "/");
        return {
          editorTabs: s.editorTabs.map((t) => {
            return editorPathsEqual(t.path, normalized, workspaceRoot)
              ? { ...t, externalChanged: changed }
              : t;
          }),
        };
      }),
    rebindEditorTabOwners: (workspaceRoot, owner) => {
      if (!owner.session_id || !owner.conversation_id) return;
      updateWorkspace(workspaceRoot, (s) => {
        let changed = false;
        const nextTabs = s.editorTabs.map((tab) => {
          if (tab.loading || !tab.workspaceOwner || tab.workspaceOwner.conversation_id === "") {
            return tab;
          }
          if (
            tab.workspaceOwner.session_id === owner.session_id
            && tab.workspaceOwner.conversation_id === owner.conversation_id
          ) {
            return tab;
          }
          changed = true;
          return {
            ...tab,
            workspaceOwner: {
              ...tab.workspaceOwner,
              session_id: owner.session_id,
              conversation_id: owner.conversation_id,
            },
          };
        });
        return changed ? { editorTabs: nextTabs } : {};
      });
    },
  };
};
