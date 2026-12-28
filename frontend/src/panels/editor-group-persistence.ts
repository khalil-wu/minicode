import type { EditorTab } from "../stores/types";
import { windowDraftWorkspaceKey } from "../stores/draft-window-owner";
import { editorPathComparisonKey, editorWorkspaceKey, normalizeEditorPath, readLS, writeLS } from "../stores/shared-helpers";
import { createEditorGroups, inputGroupCount, resolveGroupForOpen, selectGroupInput, type EditorGroup, type EditorGroupsState, type GroupLayout } from "./editor-group-model";

const storageKey = (workspace: string) => `minicode.editorGroups:${windowDraftWorkspaceKey(editorWorkspaceKey(workspace))}`;
const record = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === "object" && !Array.isArray(value));

/** Persist input identities and native layout dimensions. Buffer text and undo
 * remain owned by the existing editor draft/model services. */
export function persistEditorGroups(workspace: string, state: EditorGroupsState, tabs: readonly EditorTab[]): void {
  const paths = new Map(tabs.map(tab => [tab.id, normalizeEditorPath(tab.path, workspace)]));
  writeLS(storageKey(workspace), JSON.stringify({ version: 1, activeGroup: state.activeGroup, groupMru: state.groupMru, groupCreation: state.groupCreation, layout: state.layout,
    groups: state.groups.map(group => ({ id: group.id, locked: group.locked || undefined,
      inputs: group.inputs.flatMap(input => paths.has(input.tabId) ? [{ path: paths.get(input.tabId), pinned: input.pinned, sticky: input.sticky }] : []),
      active: group.active ? paths.get(group.active) ?? null : null,
      mru: group.mru.flatMap(id => paths.has(id) ? [paths.get(id)] : []),
    })),
  }));
}

export function loadEditorGroups(workspace: string, tabs: readonly EditorTab[], active: string | null): EditorGroupsState {
  const fallback = () => createEditorGroups(tabs, active);
  let saved: unknown;
  try { saved = JSON.parse(readLS(storageKey(workspace)) ?? "null"); } catch { return fallback(); }
  if (!record(saved) || saved.version !== 1 || !Array.isArray(saved.groups)) return fallback();
  const byPath = new Map(tabs.map(tab => [editorPathComparisonKey(tab.path, workspace), tab]));
  const resolve = (path: unknown) => typeof path === "string" ? byPath.get(editorPathComparisonKey(path, workspace))?.id : undefined;
  const groups: EditorGroup[] = [];
  for (const value of saved.groups) {
    if (!record(value) || typeof value.id !== "string" || !Array.isArray(value.inputs) || groups.some(group => group.id === value.id)) return fallback();
    const inputs: EditorGroup["inputs"] = [];
    for (const input of value.inputs) {
      if (!record(input)) continue;
      const tabId = resolve(input.path);
      if (tabId && !inputs.some(existing => existing.tabId === tabId)) inputs.push({ tabId, pinned: input.pinned === true || input.sticky === true, sticky: input.sticky === true });
    }
    const ids = new Set(inputs.map(input => input.tabId));
    const mru = Array.isArray(value.mru) ? [...new Set(value.mru.map(resolve).filter((id): id is string => Boolean(id && ids.has(id))))] : [];
    const selected = resolve(value.active);
    groups.push({ id: value.id, inputs, active: selected && ids.has(selected) ? selected : mru[0] ?? inputs[0]?.tabId ?? null, mru, ...(value.locked === true ? { locked: true } : {}) });
  }
  if (!groups.length || !groups.some(group => group.id === "primary")) return fallback();
  const placed = new Set<string>();
  const layout = (value: unknown): GroupLayout | null => {
    if (!record(value)) return null;
    if (typeof value.group === "string") {
      if (placed.has(value.group) || !groups.some(group => group.id === value.group)) return null;
      placed.add(value.group); return { group: value.group };
    }
    if (typeof value.id !== "string" || !["horizontal", "vertical"].includes(String(value.orientation)) || !Array.isArray(value.children) || value.children.length < 2) return null;
    const children = value.children.map(layout);
    if (children.some(child => !child)) return null;
    const sizes = Array.isArray(value.sizes) && value.sizes.length === children.length && value.sizes.every(size => typeof size === "number" && Number.isFinite(size) && size > 0) ? value.sizes as number[] : undefined;
    return { id: value.id, orientation: value.orientation as "horizontal" | "vertical", children: children as GroupLayout[], ...(sizes ? { sizes } : {}) };
  };
  const restoredLayout = layout(saved.layout);
  if (!restoredLayout || placed.size !== groups.length) return fallback();
  let state: EditorGroupsState = { groups, layout: restoredLayout,
    ...(Array.isArray(saved.groupMru) ? { groupMru: [...new Set(saved.groupMru.filter((id): id is string => typeof id === "string" && placed.has(id)))] } : {}),
    ...(Array.isArray(saved.groupCreation) ? { groupCreation: [...new Set([...saved.groupCreation.filter((id): id is string => typeof id === "string" && placed.has(id)), ...groups.map(group => group.id)])] } : {}),
    activeGroup: typeof saved.activeGroup === "string" && placed.has(saved.activeGroup) ? saved.activeGroup : "primary" };
  // Files opened during draft recovery still join the active group.
  for (const tab of tabs) if (!inputGroupCount(state, tab.id)) {
    const target = resolveGroupForOpen(state, tab.id);
    const group = target.state.groups.find(group => group.id === target.groupId)!;
    state = selectGroupInput(target.state, target.groupId, tab, tabs, !tab.preview);
    if (tab.id !== active && group.active) state = { ...state, groups: state.groups.map(item => item.id === group.id ? { ...item, active: group.active, mru: group.mru } : item) };
  }
  return state;
}
