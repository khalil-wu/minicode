import { editorPathsEqual, normalizeEditorPath } from "../stores/shared-helpers";
import type { EditorTab } from "../stores/types";

export type EditorGroupId = "primary" | "secondary";

export interface EditorSplitState {
  secondaryPath: string | null;
  activeGroup: EditorGroupId;
}

export const INITIAL_EDITOR_SPLIT_STATE: EditorSplitState = {
  secondaryPath: null,
  activeGroup: "primary",
};

export function openInSecondaryGroup(
  _state: EditorSplitState,
  targetPath: string,
  workspaceRoot: string,
): EditorSplitState {
  const normalized = normalizeEditorPath(targetPath, workspaceRoot) || targetPath;
  if (!normalized) return INITIAL_EDITOR_SPLIT_STATE;
  return {
    secondaryPath: normalized,
    activeGroup: "secondary",
  };
}

export function closeSecondaryGroup(): EditorSplitState {
  return INITIAL_EDITOR_SPLIT_STATE;
}

export function focusEditorGroup(
  state: EditorSplitState,
  group: EditorGroupId,
): EditorSplitState {
  if (group === "secondary" && !state.secondaryPath) {
    return state.activeGroup === "primary" ? state : { ...state, activeGroup: "primary" };
  }
  return state.activeGroup === group ? state : { ...state, activeGroup: group };
}

export function swapSplitGroups(
  state: EditorSplitState,
  primaryPath: string | null,
  workspaceRoot: string,
): { split: EditorSplitState; nextPrimaryPath: string | null } {
  if (!state.secondaryPath || !primaryPath) {
    return { split: state, nextPrimaryPath: primaryPath };
  }
  const normalizedPrimary = normalizeEditorPath(primaryPath, workspaceRoot) || primaryPath;
  const normalizedSecondary = normalizeEditorPath(state.secondaryPath, workspaceRoot) || state.secondaryPath;
  return {
    split: {
      secondaryPath: normalizedPrimary,
      activeGroup: state.activeGroup === "primary" ? "secondary" : "primary",
    },
    nextPrimaryPath: normalizedSecondary,
  };
}

export function syncSplitStateWithTabs(
  state: EditorSplitState,
  tabs: readonly EditorTab[],
  primaryPath: string | null,
  workspaceRoot: string,
): EditorSplitState {
  if (!state.secondaryPath) return state;
  if (tabs.length === 0) return INITIAL_EDITOR_SPLIT_STATE;
  const existing = tabs.find((tab) => editorPathsEqual(tab.path, state.secondaryPath, workspaceRoot));
  if (existing) {
    return existing.path === state.secondaryPath
      ? state
      : { ...state, secondaryPath: existing.path };
  }
  const fallback = tabs.find((tab) => !primaryPath || !editorPathsEqual(tab.path, primaryPath, workspaceRoot));
  if (!fallback) return INITIAL_EDITOR_SPLIT_STATE;
  return {
    secondaryPath: fallback.path,
    activeGroup: state.activeGroup,
  };
}

export function renameSplitGroupPath(
  state: EditorSplitState,
  oldPath: string,
  newPath: string,
  workspaceRoot: string,
): EditorSplitState {
  if (!state.secondaryPath || !editorPathsEqual(state.secondaryPath, oldPath, workspaceRoot)) {
    return state;
  }
  const normalized = normalizeEditorPath(newPath, workspaceRoot) || newPath;
  return { ...state, secondaryPath: normalized };
}
