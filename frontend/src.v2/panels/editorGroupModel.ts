import type { EditorTab } from "../stores/types";
import { editorTabHasChanges } from "../lib/editor-encoding";

/** Portable input identity for the installed EditorGroupModel contract. Text,
 * encoding and undo remain on the existing workspace file model, never here. */
export interface GroupInput { tabId: string; pinned: boolean; sticky: boolean }
export interface EditorGroup { id: string; inputs: GroupInput[]; active: string | null; mru: string[]; locked?: boolean }
export type GroupLayout = { group: string } | { id: string; orientation: "horizontal" | "vertical"; children: GroupLayout[]; sizes?: number[] };
export interface EditorGroupsState { groups: EditorGroup[]; activeGroup: string; layout: GroupLayout; groupMru?: string[]; groupCreation?: string[] }
export const createEditorGroups = (tabs: readonly EditorTab[], active: string | null): EditorGroupsState => ({
  groups: [{ id: "primary", inputs: tabs.map(tab => ({ tabId: tab.id, pinned: !tab.preview, sticky: Boolean(tab.pinned) })), active, mru: active ? [active] : [] }],
  activeGroup: "primary", layout: { group: "primary" }, groupCreation: ["primary"],
});

export function openGroupInput(group: EditorGroup, tab: EditorTab, tabs: readonly EditorTab[], pinned = false): EditorGroup {
  const existing = group.inputs.find(input => input.tabId === tab.id);
  let inputs = group.inputs;
  if (!existing) {
    const preview = inputs.find(input => !input.pinned && !input.sticky);
    const oldTab = preview && tabs.find(item => item.id === preview.tabId);
    if (!pinned && preview && oldTab && !editorTabHasChanges(oldTab)) inputs = inputs.filter(input => input !== preview);
    else if (preview && oldTab && editorTabHasChanges(oldTab)) inputs = inputs.map(input => input === preview ? { ...input, pinned: true } : input);
    const position = Math.max(inputs.findIndex(input => input.tabId === group.active) + 1, inputs.filter(input => input.sticky).length);
    inputs = [...inputs.slice(0, position), { tabId: tab.id, pinned: pinned || Boolean(tab.pinned), sticky: Boolean(tab.pinned) }, ...inputs.slice(position)];
  } else if (pinned && !existing.pinned) inputs = inputs.map(input => input === existing ? { ...input, pinned: true } : input);
  return { ...group, inputs, active: tab.id, mru: [tab.id, ...group.mru.filter(id => id !== tab.id)] };
}

export function selectGroupInput(state: EditorGroupsState, groupId: string, tab: EditorTab, tabs: readonly EditorTab[], pinned = false): EditorGroupsState {
  return { ...activateEditorGroup(state, groupId), groups: state.groups.map(group => group.id === groupId ? openGroupInput(group, tab, tabs, pinned) : group) };
}

export function activateEditorGroup(state: EditorGroupsState, groupId: string): EditorGroupsState {
  if (!state.groups.some(group => group.id === groupId)) return state;
  const groupMru = [groupId, ...(state.groupMru ?? [state.activeGroup]).filter(id => id !== groupId), ...state.groups.map(group => group.id)];
  return { ...state, activeGroup: groupId, groupMru: [...new Set(groupMru)] };
}

export function lockEditorGroup(state: EditorGroupsState, groupId: string, locked: boolean): EditorGroupsState {
  return { ...state, groups: state.groups.map(group => group.id === groupId ? { ...group, locked } : group) };
}

export function pinPreviewGroupInputs(state: EditorGroupsState): EditorGroupsState {
  return { ...state, groups: state.groups.map(group => ({ ...group, inputs: group.inputs.map(input => input.pinned ? input : { ...input, pinned: true }) })) };
}

/** Workbench findGroup: locking only affects an implicit open. A supplied group
 * remains an explicit target, including when the group is locked. */
export function resolveGroupForOpen(state: EditorGroupsState, tabId: string, direction: "right" | "down" = "right"): { state: EditorGroupsState; groupId: string } {
  const allowed = (group: EditorGroup) => !group.locked || group.inputs.some(input => input.tabId === tabId);
  const active = state.groups.find(group => group.id === state.activeGroup) ?? state.groups[0];
  if (allowed(active)) return { state, groupId: active.id };
  const order = [...new Set([...(state.groupMru ?? []), ...state.groups.map(group => group.id)])];
  const target = order.map(id => state.groups.find(group => group.id === id)).find((group): group is EditorGroup => Boolean(group && allowed(group)));
  if (target) return { state, groupId: target.id };
  const id = `group-${Math.max(1, ...state.groups.map(group => Number(/^group-(\d+)$/.exec(group.id)?.[1] ?? 1))) + 1}`;
  const created: EditorGroup = { id, inputs: [], active: null, mru: [] };
  const index = state.groups.indexOf(active);
  const next = { ...state, groups: [...state.groups.slice(0, index + 1), created, ...state.groups.slice(index + 1)], groupCreation: [...(state.groupCreation ?? state.groups.map(group => group.id)), id],
    layout: splitLayout(state.layout, active.id, id, direction === "right" ? "horizontal" : "vertical") };
  return { state: activateEditorGroup(next, id), groupId: id };
}

function splitLayout(layout: GroupLayout, groupId: string, newId: string, orientation: "horizontal" | "vertical"): GroupLayout {
  if ("group" in layout) return layout.group === groupId ? { id: `split-${newId}`, orientation, children: [layout, { group: newId }] } : layout;
  const index = layout.children.findIndex(child => "group" in child && child.group === groupId);
  if (index >= 0 && layout.orientation === orientation) return { ...layout, sizes: undefined, children: [...layout.children.slice(0, index + 1), { group: newId }, ...layout.children.slice(index + 1)] };
  return { ...layout, children: layout.children.map(child => splitLayout(child, groupId, newId, orientation)) };
}

export function splitEditorGroup(state: EditorGroupsState, groupId: string, newId: string, direction: "right" | "down" = "right"): EditorGroupsState {
  const source = state.groups.find(group => group.id === groupId);
  if (!source || !source.active || state.groups.some(group => group.id === newId)) return state;
  const input = source.inputs.find(input => input.tabId === source.active)!;
  const created: EditorGroup = { id: newId, inputs: [{ ...input, pinned: true }], active: source.active, mru: [source.active] };
  const index = state.groups.indexOf(source);
  return activateEditorGroup({ ...state, groups: [...state.groups.slice(0, index + 1), created, ...state.groups.slice(index + 1)], activeGroup: newId, groupCreation: [...(state.groupCreation ?? state.groups.map(group => group.id)), newId],
    layout: splitLayout(state.layout, groupId, newId, direction === "right" ? "horizontal" : "vertical") }, newId);
}

function removeLayout(layout: GroupLayout, id: string): GroupLayout | null {
  if ("group" in layout) return layout.group === id ? null : layout;
  const children = layout.children.map(child => removeLayout(child, id)).filter((child): child is GroupLayout => child !== null);
  return children.length === 1 ? children[0] : children.length ? { ...layout, children, sizes: undefined } : null;
}
export function removeEditorGroup(state: EditorGroupsState, id: string): EditorGroupsState {
  if (state.groups.length === 1) return state;
  const index = state.groups.findIndex(group => group.id === id);
  if (index < 0) return state;
  const groups = state.groups.filter(group => group.id !== id);
  const next = { ...state, groups, groupMru: state.groupMru?.filter(group => group !== id), groupCreation: state.groupCreation?.filter(group => group !== id), layout: removeLayout(state.layout, id)!, activeGroup: state.activeGroup === id ? groups[Math.max(0, index - 1)].id : state.activeGroup };
  if (id !== "primary") return state.activeGroup === id ? activateEditorGroup(next, next.activeGroup) : next;
  // Promote the surviving group without replacing its canonical file models.
  const promoted = groups[0].id;
  const rename = (layout: GroupLayout): GroupLayout => "group" in layout
    ? { group: layout.group === promoted ? "primary" : layout.group }
    : { ...layout, children: layout.children.map(rename) };
  const renamed = { ...next, groups: groups.map(group => group.id === promoted ? { ...group, id: "primary" } : group),
    activeGroup: next.activeGroup === promoted ? "primary" : next.activeGroup, groupMru: next.groupMru?.map(id => id === promoted ? "primary" : id), groupCreation: next.groupCreation?.map(id => id === promoted ? "primary" : id), layout: rename(next.layout) };
  return state.activeGroup === id ? activateEditorGroup(renamed, renamed.activeGroup) : renamed;
}
export function closeGroupInput(state: EditorGroupsState, groupId: string, tabId: string): EditorGroupsState {
  const groups = state.groups.map(group => {
    if (group.id !== groupId) return group;
    const inputs = group.inputs.filter(input => input.tabId !== tabId);
    const mru = group.mru.filter(id => id !== tabId);
    return { ...group, inputs, mru, active: group.active === tabId ? mru.find(id => inputs.some(input => input.tabId === id)) ?? inputs[0]?.tabId ?? null : group.active };
  });
  const next = { ...state, groups };
  return groups.find(group => group.id === groupId)?.inputs.length ? next : removeEditorGroup(next, groupId);
}
export function inputGroupCount(state: EditorGroupsState, tabId: string): number {
  return state.groups.filter(group => group.inputs.some(input => input.tabId === tabId)).length;
}

function moveInputInsideGroup(group: EditorGroup, tabId: string, index: number): EditorGroup {
  const from = group.inputs.findIndex(input => input.tabId === tabId);
  const to = Math.max(0, Math.min(group.inputs.length - 1, index));
  if (from < 0 || from === to) return group;
  let stickyCount = group.inputs.filter(input => input.sticky).length;
  if (from < stickyCount && to >= stickyCount) stickyCount -= 1;
  else if (from >= stickyCount && to < stickyCount) stickyCount += 1;
  const inputs = [...group.inputs];
  const [input] = inputs.splice(from, 1);
  inputs.splice(to, 0, { ...input, pinned: true, sticky: to < stickyCount });
  return { ...group, inputs };
}

/** EditorGroupView.moveEditor: move an input reference, retaining its file model.
 * Crossing the sticky boundary changes stickiness just as EditorGroupModel does. */
export function moveGroupInput(state: EditorGroupsState, sourceId: string, targetId: string, tabId: string, index: number): EditorGroupsState {
  const source = state.groups.find(group => group.id === sourceId);
  const target = state.groups.find(group => group.id === targetId);
  const input = source?.inputs.find(input => input.tabId === tabId);
  if (!source || !target || !input || !Number.isFinite(index)) return state;
  if (source === target) {
    const moved = moveInputInsideGroup(source, tabId, index);
    return moved === source ? state : { ...state, groups: state.groups.map(group => group === source ? moved : group) };
  }
  const stickyCount = target.inputs.filter(input => input.sticky).length;
  const sticky = input.sticky || index < stickyCount;
  const existing = target.inputs.find(item => item.tabId === tabId);
  let opened: EditorGroup;
  if (existing) {
    opened = moveInputInsideGroup(target, tabId, index);
    if (sticky && !opened.inputs.find(item => item.tabId === tabId)!.sticky) {
      const inputs = opened.inputs.filter(item => item.tabId !== tabId);
      const position = inputs.filter(item => item.sticky).length;
      opened = { ...opened, inputs: [...inputs.slice(0, position), { ...existing, pinned: true, sticky: true }, ...inputs.slice(position)] };
    } else opened = { ...opened, inputs: opened.inputs.map(item => item.tabId === tabId ? { ...item, pinned: true } : item) };
  } else {
    const position = Math.max(0, Math.min(sticky ? stickyCount : target.inputs.length, index));
    opened = { ...target, inputs: [...target.inputs.slice(0, position), { ...input, pinned: true, sticky }, ...target.inputs.slice(position)] };
  }
  opened = { ...opened, active: tabId, mru: [tabId, ...opened.mru.filter(id => id !== tabId)] };
  return closeGroupInput(activateEditorGroup({ ...state, groups: state.groups.map(group => group === target ? opened : group) }, targetId), sourceId, tabId);
}

export function resizeEditorGroupLayout(state: EditorGroupsState, branch: string, sizes: number[]): EditorGroupsState {
  const resize = (layout: GroupLayout): GroupLayout => {
    if ("group" in layout) return layout;
    if (layout.id === branch) return sizes.length === layout.children.length && sizes.every(size => Number.isFinite(size) && size > 0)
      ? { ...layout, sizes } : layout;
    const children = layout.children.map(resize);
    return children.some((child, index) => child !== layout.children[index]) ? { ...layout, children } : layout;
  };
  const layout = resize(state.layout);
  return layout === state.layout ? state : { ...state, layout };
}
export function pinGroupInput(state: EditorGroupsState, groupId: string, tabId: string, sticky = false): EditorGroupsState {
  return { ...state, groups: state.groups.map(group => {
    if (group.id !== groupId) return group;
    const target = group.inputs.find(input => input.tabId === tabId); if (!target) return group;
    const input = { ...target, pinned: true, sticky };
    const inputs = group.inputs.filter(item => item !== target);
    const position = sticky ? inputs.filter(item => item.sticky).length : Math.max(group.inputs.indexOf(target), inputs.filter(item => item.sticky).length);
    return { ...group, inputs: [...inputs.slice(0, position), input, ...inputs.slice(position)] };
  }) };
}

export function reconcileEditorGroups(state: EditorGroupsState, tabs: readonly EditorTab[]): EditorGroupsState {
  const ids = new Set(tabs.map(tab => tab.id));
  let changed = false;
  const groups = state.groups.map(group => {
    const inputs = group.inputs.filter(input => ids.has(input.tabId));
    if (inputs.length === group.inputs.length) return group;
    changed = true;
    const mru = group.mru.filter(id => ids.has(id));
    return { ...group, inputs, mru, active: group.active && ids.has(group.active) ? group.active : mru[0] ?? inputs[0]?.tabId ?? null };
  });
  if (!changed) return state;
  let next = { ...state, groups };
  while (next.groups.length > 1) {
    const empty = next.groups.find(group => !group.inputs.length);
    if (!empty) break;
    next = removeEditorGroup(next, empty.id);
  }
  return next;
}
