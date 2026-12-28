/* Copyright (c) Microsoft Corporation. Licensed under the MIT License.
 * Workbench EditorGroup service contracts projected onto the existing group
 * model. File text, undo, saving and close confirmation keep their owners. */
import { URI as Uri } from "monaco-editor/base/common/uri.js";
import { createDecorator } from "monaco-editor/platform/instantiation/common/instantiation.js";
import { Emitter } from "monaco-editor/base/common/event.js";
import { registerSingleton } from "monaco-editor/platform/instantiation/common/extensions.js";
import { basename } from "../lib/workspace-display";
import { editorTabHasChanges } from "../lib/editor-encoding";
import type { EditorTab } from "../stores/types";
import type { EditorGroupsState } from "./editor-group-model";

export const nativeCodeEditorGroupsServiceId = createDecorator("editorGroupsService");
export const nativeCodePreferencesServiceId = createDecorator("preferencesService");
export interface NativeEditorCloseOptions { preserveFocus?: boolean }
export interface NativeEditorCloseFilter { savedOnly?: boolean; excludeSticky?: boolean }
export interface NativeCodeEditorGroupOwner {
  state(): EditorGroupsState;
  tabs(): readonly EditorTab[];
  workspace(): string;
  locale(): string;
  isSaving(tabId: string): boolean;
  activate(groupId: string): void;
  open(groupId: string, tabId: string, options?: NativeEditorCloseOptions): void;
  close(groupId: string, tabId: string, options?: NativeEditorCloseOptions): Promise<boolean>;
  closeEditors(groupId: string, filter: NativeEditorCloseFilter, options?: NativeEditorCloseOptions): Promise<boolean>;
  lock(groupId: string, value: boolean): void;
}

export class NativeCodeEditorInput {
  constructor(readonly tabId: string, private readonly groups: NativeCodeEditorGroupsService) {}
  get tab() { return this.groups.owner.tabs().find(tab => tab.id === this.tabId); }
  get resource() {
    const tab = this.tab;
    if (!tab) return undefined;
    if (tab.scmMultiDiffInput) return Uri.parse(tab.scmMultiDiffInput.sourceUri);
    if (tab.gitGraphComparison) return Uri.parse(`multi-diff-source:${encodeURIComponent(tab.id)}`);
    if (tab.gitResourceInput) {
      const input = tab.gitResourceInput, source = input.comparison;
      const side = input.kind === "diff" ? "old" : input.side ?? "new";
      const path = side === "old" ? input.file.old_path ?? input.file.path : input.file.path;
      return Uri.from({ scheme: "git", path: `/${path}`, query: JSON.stringify([source.source, source.baseRef, source.commitHash, side]) });
    }
    if (/^[a-zA-Z][\w+.-]*:/.test(tab.path)) return Uri.parse(tab.path);
    return Uri.file(tab.path.startsWith("/") ? tab.path : `${this.groups.owner.workspace()}/${tab.path}`);
  }
  getName() { const tab = this.tab; return tab?.scmMultiDiffInput?.title ?? tab?.gitGraphComparison?.title ?? tab?.gitResourceInput?.title ?? basename(tab?.path ?? ""); }
  getDescription() {
    const tab = this.tab;
    if (!tab || tab.gitGraphComparison || tab.scmMultiDiffInput) return undefined;
    const path = tab.gitResourceInput?.file.path ?? tab.path;
    const parent = path.slice(0, Math.max(0, path.lastIndexOf("/")));
    const root = this.groups.owner.workspace();
    return parent.startsWith(`${root}/`) ? parent.slice(root.length + 1) : parent || undefined;
  }
  getIcon() { return this.tab?.gitGraphComparison || this.tab?.scmMultiDiffInput ? { id: "diff-multiple" } : undefined; }
  getLabelExtraClasses() { return []; }
  isDirty() { const tab = this.tab; return Boolean(tab && editorTabHasChanges(tab)); }
  isSaving() { return this.groups.owner.isSaving(this.tabId); }
  matches(input: NativeCodeEditorInput) { return input.tabId === this.tabId; }
}

export class NativeCodeEditorGroup {
  constructor(readonly id: string, private readonly groups: NativeCodeEditorGroupsService) {}
  get model() { return this.groups.owner.state().groups.find(group => group.id === this.id); }
  get label() { const index = this.groups.owner.state().groups.findIndex(group => group.id === this.id) + 1; return `${this.groups.owner.locale() === "en-US" ? "Group" : "组"} ${index}`; }
  get ariaLabel() { return this.label; }
  get isLocked() { return Boolean(this.model?.locked); }
  get activeEditor() { return this.model?.active ? this.groups.input(this.model.active) : undefined; }
  get selectedEditors() { return this.activeEditor ? [this.activeEditor] : []; }
  get count() { return this.model?.inputs.length ?? 0; }
  getEditors(order: number, options?: NativeEditorCloseFilter) {
    const model = this.model;
    if (!model) return [];
    const inputIds = model.inputs.filter(input => !options?.excludeSticky || !input.sticky).map(input => input.tabId);
    const ids = order === 0 ? [...new Set([...model.mru.filter(id => inputIds.includes(id)), ...inputIds])] : inputIds;
    return ids.map(id => this.groups.input(id));
  }
  getEditorByIndex(index: number) { return this.getEditors(1)[index]; }
  getIndexOfEditor(input: NativeCodeEditorInput) { return this.model?.inputs.findIndex(item => item.tabId === input.tabId) ?? -1; }
  contains(input: NativeCodeEditorInput) { return this.getIndexOfEditor(input) >= 0; }
  isPinned(input: NativeCodeEditorInput) { return Boolean(this.model?.inputs.find(item => item.tabId === input.tabId)?.pinned); }
  isSelected(input: NativeCodeEditorInput) { return this.model?.active === input.tabId; }
  openEditor(input: NativeCodeEditorInput, options?: NativeEditorCloseOptions) { this.groups.owner.open(this.id, input.tabId, options); }
  closeEditor(input: NativeCodeEditorInput, options?: NativeEditorCloseOptions) { return this.groups.owner.close(this.id, input.tabId, options); }
  closeAllEditors(options?: NativeEditorCloseFilter) { return this.groups.owner.closeEditors(this.id, options ?? {}); }
  closeEditors(filter: NativeEditorCloseFilter, options?: NativeEditorCloseOptions) { return this.groups.owner.closeEditors(this.id, filter, options); }
  lock(value: boolean) { this.groups.owner.lock(this.id, value); this.groups.fireDidChange(); }
}

export class NativeCodeEditorGroupsService {
  private readonly changed = new Emitter<void>();
  readonly onDidChange = this.changed.event;
  fireDidChange() { this.changed.fire(); }
  private readonly inputs = new Map<string, NativeCodeEditorInput>();
  private readonly groups = new Map<string, NativeCodeEditorGroup>();
  constructor(public owner: NativeCodeEditorGroupOwner) {}
  input(id: string) { let input = this.inputs.get(id); if (!input) { input = new NativeCodeEditorInput(id, this); this.inputs.set(id, input); } return input; }
  getGroup(id: string) {
    if (!this.owner.state().groups.some(group => group.id === id)) return undefined;
    let group = this.groups.get(id); if (!group) { group = new NativeCodeEditorGroup(id, this); this.groups.set(id, group); } return group;
  }
  get count() { return this.owner.state().groups.length; }
  get activeGroup() { return this.getGroup(this.owner.state().activeGroup)!; }
  getGroups(order = 0) {
    const state = this.owner.state();
    const ids = order === 2 ? state.groups.map(group => group.id) : [...new Set([...(order === 1 ? state.groupMru ?? [state.activeGroup] : state.groupCreation ?? []), ...state.groups.map(group => group.id)])];
    return ids.map(id => this.getGroup(id)).filter((group): group is NativeCodeEditorGroup => Boolean(group));
  }
  activateGroup(group: NativeCodeEditorGroup) { this.owner.activate(group.id); return group; }
}

// Nested native DiffEditors dispatch through the standalone root service.
// Bind that service to the same canonical owner used by the title service.
const workbenchGroups = new Map<HTMLElement, NativeCodeEditorGroupsService>();
export function bindNativeCodeEditorGroupsService(host: HTMLElement, groups: NativeCodeEditorGroupsService) {
  workbenchGroups.set(host, groups);
  return { dispose() { if (workbenchGroups.get(host) === groups) workbenchGroups.delete(host); } };
}
class NativeCodeWorkbenchEditorGroupsService {
  private get service() {
    const focused = document.activeElement?.closest('.mc-editor-panel[data-workbench="code"]');
    if (focused) return workbenchGroups.get(focused as HTMLElement);
    return [...workbenchGroups].find(([host]) => host.isConnected)?.[1];
  }
  get activeGroup() { return this.service?.activeGroup; }
  get count() { return this.service?.count ?? 0; }
  get owner() { return this.service!.owner; }
  getGroup(id: string) { return this.service?.getGroup(id); }
  getGroups(order = 0) { return this.service?.getGroups(order) ?? []; }
  activateGroup(group: NativeCodeEditorGroup) { return this.service?.activateGroup(group); }
}
registerSingleton(nativeCodeEditorGroupsServiceId, NativeCodeWorkbenchEditorGroupsService, 0);

/** Installed resolveCommandsContext: title context wins over the active group.
 * The current UI has single selection; retain grouped editors and focus shape. */
export function nativeEditorCommandContext(args: unknown[], groups: NativeCodeEditorGroupsService) {
  const contexts = args.filter((arg): arg is { groupId: string; editorIndex?: number; preserveFocus?: boolean } => Boolean(arg && typeof arg === "object" && "groupId" in arg && typeof arg.groupId === "string"));
  if (!contexts.length && groups.activeGroup) contexts.push({ groupId: groups.activeGroup.id });
  const groupedEditors = contexts.flatMap(context => { const group = groups.getGroup(context.groupId); return group ? [{ group, editors: context.editorIndex === undefined ? [] : [group.getEditorByIndex(context.editorIndex)].filter(Boolean) }] : []; });
  return { groupedEditors, preserveFocus: Boolean(contexts[0]?.preserveFocus) };
}
