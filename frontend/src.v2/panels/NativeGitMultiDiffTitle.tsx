/* Copyright (c) Microsoft Corporation. Licensed under the MIT License.
 * Installed Workbench Vbo/zbo/qbo/Gbo/Kbo/Qbo/Jbo/Zbo and EditorTitle,
 * MultiDiffEditorFileListToggle contributions, offset 20029xxx.
 */
import { useEffect, useRef } from "react";
import { StandaloneServices, StandaloneCommandService, StandaloneKeybindingService } from "monaco-editor/editor/standalone/browser/standaloneServices.js";
import { IInstantiationService, createDecorator } from "monaco-editor/platform/instantiation/common/instantiation.js";
import { ServiceCollection } from "monaco-editor/platform/instantiation/common/serviceCollection.js";
import { IContextKeyService, ContextKeyExpr } from "monaco-editor/platform/contextkey/common/contextkey.js";
import { ICommandService } from "monaco-editor/platform/commands/common/commands.js";
import { Action2, registerAction2, MenuId, MenuRegistry, IMenuService } from "monaco-editor/platform/actions/common/actions.js";
import { MenuService } from "monaco-editor/platform/actions/common/menuService.js";
import { ContextMenuService } from "monaco-editor/platform/contextview/browser/contextMenuService.js";
import { IContextMenuService, IContextViewService } from "monaco-editor/platform/contextview/browser/contextView.js";
import { ContextViewService } from "monaco-editor/platform/contextview/browser/contextViewService.js";
import { MenuWorkbenchToolBar } from "monaco-editor/platform/actions/browser/toolbar.js";
import { createActionViewItem } from "monaco-editor/platform/actions/browser/menuEntryActionViewItem.js";
import { Emitter, Event } from "monaco-editor/base/common/event.js";
import { IKeybindingService } from "monaco-editor/platform/keybinding/common/keybinding.js";
import { autorun } from "monaco-editor/base/common/observableInternal/reactions/autorun.js";
import { IConfigurationService } from "monaco-editor/platform/configuration/common/configuration.js";
import type { MultiDiffEditorWidget } from "monaco-editor/editor/browser/widget/multiDiffEditor/multiDiffEditorWidget.js";
import { nativeMultiDiffStorage, nativeMultiDiffStorageKeys, type NativeMultiDiffWithFileList } from "./nativeMultiDiffFileList";
import type { NativeMultiDiffViewModel } from "./nativeMultiDiffViewModel";
import type { NativeGitComparison } from "./nativeGitComparison";
import { useI18n } from "../i18n";
import { useAppStore } from "../stores";
import { openSettings } from "../lib/settings-navigation";
import { nativeCodeEditorsQuickAccess } from "./NativeCodeQuickInput";
import { nativeCodeEditorGroupsServiceId, nativeCodePreferencesServiceId, nativeEditorCommandContext, type NativeCodeEditorGroupsService } from "./nativeCodeEditorGroupsService";
import type * as Monaco from "monaco-editor";
import { bindNativeWorkbenchHoverDelegateFactory } from "./nativeMultiDiffInstantiation";
import { nativeMultiDiffEditorServiceId, bindNativeMultiDiffEditorPane } from "./nativeMultiDiffEditorService";
import { observeNativeMultiDiffConfiguration, nativeMultiDiffConfigurationService, nativeMultiDiffConfigurationKeys, setNativeMultiDiffViewMode } from "./nativeMultiDiffConfiguration";

export { nativeMultiDiffEditorServiceId } from "./nativeMultiDiffEditorService";
const IEditorService = nativeMultiDiffEditorServiceId, IStorageService = createDecorator("storageService");
class NativeMultiDiffContextMenuService extends ContextMenuService {
  override showContextMenu(delegate: Parameters<ContextMenuService["showContextMenu"]>[0]) {
    super.showContextMenu({ ...delegate, getMenuClassName: () => `${delegate.getMenuClassName?.() ?? ""} monaco-component mc-native-code-context-menu` });
  }
}
export type NativeMultiDiffController = { host: HTMLElement; widget: MultiDiffEditorWidget; layout: NativeMultiDiffWithFileList; viewModel: () => NativeMultiDiffViewModel | undefined; openFile: (resource: Monaco.Uri) => void; splitEditor?: (direction: "right" | "down") => void };
type Controller = NativeMultiDiffController;
const controllers = new WeakMap<NativeGitComparison, Set<Controller>>();
const changed = new Emitter<NativeGitComparison>();
export function bindNativeMultiDiffController(comparison: NativeGitComparison, controller: Controller) {
  const panes = controllers.get(comparison) ?? new Set<Controller>(); panes.add(controller); controllers.set(comparison, panes);
  const binding = bindNativeMultiDiffEditorPane(controller.host, controller); changed.fire(comparison);
  return { dispose() { binding.dispose(); if (panes.delete(controller)) { if (!panes.size) controllers.delete(comparison); changed.fire(comparison); } } };
}
let FilesToggleMenu: InstanceType<typeof MenuId> | undefined;
let DiffViewMenu: InstanceType<typeof MenuId> | undefined;
let actionLocale = "";
let actionDisposables: Array<{ dispose(): void }> = [];
let groupCloseLocale = "";
let groupCloseDisposables: Array<{ dispose(): void }> = [];
// Editor-group close commands are common workbench contributions. Register
// them before any editor opens a MultiDiff title.
export function registerNativeEditorGroupCloseActions(locale: string) {
  if (groupCloseLocale === locale) return;
  groupCloseDisposables.forEach(disposable => disposable.dispose()); groupCloseDisposables = []; groupCloseLocale = locale;
  const en = locale === "en-US", title = (english: string, chinese: string) => ({ value: en ? english : chinese, original: english });
  const active = ContextKeyExpr.equals("activeEditor", "multiDiffEditor");
  groupCloseDisposables.push(registerAction2(class extends Action2 {
    constructor() { super({ id: "workbench.action.closeEditorsInGroup", title: title("Close All", "全部关闭"), menu: { id: MenuId.EditorTitle, group: "5_close", order: 10, when: active }, keybinding: { primary: 2089 | (53 << 16), weight: 200 } }); }
    run(accessor: any, ...args: unknown[]) { const context = nativeEditorCommandContext(args, accessor.get(nativeCodeEditorGroupsServiceId)); return Promise.all(context.groupedEditors.map(({ group }) => group.closeAllEditors({ excludeSticky: true }))); }
  }));
  groupCloseDisposables.push(registerAction2(class extends Action2 {
    constructor() { super({ id: "workbench.action.closeUnmodifiedEditors", title: title("Close Saved", "关闭已保存的编辑器"), menu: { id: MenuId.EditorTitle, group: "5_close", order: 20, when: active }, keybinding: { primary: 2089 | (51 << 16), weight: 200 } }); }
    run(accessor: any, ...args: unknown[]) { const context = nativeEditorCommandContext(args, accessor.get(nativeCodeEditorGroupsServiceId)); return Promise.all(context.groupedEditors.map(({ group }) => group.closeEditors({ savedOnly: true, excludeSticky: true }, { preserveFocus: context.preserveFocus }))); }
  }));
  StandaloneServices.get<{ updateResolver(): void }>(IKeybindingService).updateResolver();
}
export function registerNativeMultiDiffActions(locale: string) {
  registerNativeEditorGroupCloseActions(locale);
  if (actionLocale === locale) return;
  actionDisposables.forEach(disposable => disposable.dispose()); actionDisposables = []; actionLocale = locale;
  FilesToggleMenu ??= new MenuId("MultiDiffEditorFileListToggle");
  DiffViewMenu ??= MenuId.DiffEditorViewSubmenu ?? new MenuId("DiffEditorViewSubmenu");
  const en = locale === "en-US", title = (english: string, chinese: string) => ({ value: en ? english : chinese, original: english });
  const active = ContextKeyExpr.equals("activeEditor", "multiDiffEditor"), available = ContextKeyExpr.has("multiDiffEditorFileListAvailable"), enabled = ContextKeyExpr.has("multiDiffEditorFileListEnabled");
  const add = (descriptor: any, run: (pane: Controller, ...args: unknown[]) => void) => actionDisposables.push(registerAction2(class extends Action2 {
    constructor() { super(descriptor); }
    run(accessor: any, ...args: unknown[]) { const pane = accessor.get(IEditorService).activeEditorPane as Controller | undefined; if (pane) run(pane, ...args); }
  }));
  for (const [direction, english, chinese, icon, order] of [["Previous", "Go to Previous Change", "转到上一个更改", "arrow-up", 1], ["Next", "Go to Next Change", "转到下一个更改", "arrow-down", 2]] as const) {
    add({ id: `multiDiffEditor.goTo${direction}Change`, title: title(english, chinese), icon: { id: icon }, precondition: active, menu: { id: MenuId.EditorTitle, when: active, group: "navigation", order }, keybinding: { primary: direction === "Next" ? 575 : 1599, weight: 100, when: active }, f1: true }, pane => pane.widget._widgetImpl.get()._navigateToChange(direction === "Next" ? "next" : "previous"));
  }
  add({ id: "workbench.action.splitEditor", title: title("Split Editor", "拆分编辑器"), keybinding: { primary: 2141, weight: 200 }, f1: true }, pane => pane.splitEditor?.("right"));
  add({ id: "workbench.action.splitEditorDown", title: title("Split Editor Down", "向下拆分编辑器"), f1: true }, pane => pane.splitEditor?.("down"));
  actionDisposables.push(registerAction2(class extends Action2 {
    constructor() { super({ id: "workbench.action.showEditorsInGroup", title: title("Show Opened Editors", "显示已打开的编辑器"), menu: { id: MenuId.EditorTitle, group: "3_open", order: 10, when: active } }); }
    async run(accessor: any, ...args: unknown[]) { const groups = accessor.get(nativeCodeEditorGroupsServiceId) as NativeCodeEditorGroupsService; const group = nativeEditorCommandContext(args, groups).groupedEditors[0]?.group; if (group) groups.activateGroup(group); await nativeCodeEditorsQuickAccess(groups); }
  }));
  actionDisposables.push(registerAction2(class extends Action2 {
    constructor() { super({ id: "workbench.action.toggleKeepEditors", title: title("Enable Preview Editors", "启用预览编辑器"), toggled: ContextKeyExpr.has("config.workbench.editor.enablePreview"), menu: { id: MenuId.EditorTitle, group: "7_settings", order: 10, when: active } }); }
    run(accessor: any) { const configuration = accessor.get(IConfigurationService); return configuration.updateValue("workbench.editor.enablePreview", configuration.getValue("workbench.editor.enablePreview") !== true); }
  }));
  actionDisposables.push(registerAction2(class extends Action2 {
    constructor() { super({ id: "workbench.action.toggleEditorGroupLock", title: title("Toggle Editor Group Lock", "切换编辑器组锁定"), toggled: ContextKeyExpr.has("groupLocked"), menu: { id: MenuId.EditorTitle, command: { id: "workbench.action.toggleEditorGroupLock", title: title("Lock Group", "锁定组"), toggled: ContextKeyExpr.has("groupLocked") }, group: "8_group_operations", order: 10, when: active }, f1: true }); }
    run(accessor: any, ...args: unknown[]) { const group = nativeEditorCommandContext(args, accessor.get(nativeCodeEditorGroupsServiceId)).groupedEditors[0]?.group; group?.lock(!group.isLocked); }
  }));
  actionDisposables.push(registerAction2(class extends Action2 {
    constructor() { super({ id: "workbench.action.configureEditor", title: title("Configure Editors", "配置编辑器"), menu: { id: MenuId.EditorTitle, group: "9_configure", order: 10, when: active } }); }
    run(accessor: any) { return accessor.get(nativeCodePreferencesServiceId).openSettings({ jsonEditor: false, query: "workbench.editor" }); }
  }));
  actionDisposables.push(MenuRegistry.appendMenuItem(MenuId.EditorTitle, { command: { id: "workbench.action.splitEditor", title: en ? "Split Editor Right" : "向右拆分编辑器", icon: { id: "split-horizontal" } }, alt: { id: "workbench.action.splitEditorDown", title: en ? "Split Editor Down" : "向下拆分编辑器", icon: { id: "split-vertical" } }, group: "navigation", order: 100000, when: active }));
  actionDisposables.push(MenuRegistry.appendMenuItem(MenuId.EditorTitle, { submenu: DiffViewMenu, title: en ? "Diff View" : "差异视图", group: "1_diff", order: 10, when: active }));
  const keys = nativeMultiDiffConfigurationKeys, inline = ContextKeyExpr.equals(`config.${keys.sideBySide}`, false);
  add({ id: "multiDiffEditor.toggleSyncSplitView", title: title("Resize All Diffs Together", "同时调整所有差异的大小"), toggled: ContextKeyExpr.equals(`config.${keys.sync}`, true), menu: { id: MenuId.EditorTitle, group: "1_diff", order: 20, when: ContextKeyExpr.and(active, inline.negate()) } }, () => { const service = nativeMultiDiffConfigurationService(); void service.updateValue(keys.sync, !(service.getValue<boolean>(keys.sync) ?? true)); });
  for (const [mode, english, chinese, order] of [["inline", "Inline", "内联", 1], ["sideBySide", "Side by Side", "并排", 2], ["automatic", "Automatic", "自动", 3]] as const) {
    const toggled = mode === "inline" ? inline : ContextKeyExpr.and(inline.negate(), ContextKeyExpr.equals(`config.${keys.automatic}`, mode === "automatic"));
    add({ id: `diffEditor.setViewMode.${mode}`, title: title(english, chinese), toggled, menu: mode === "automatic" ? undefined : { id: DiffViewMenu, group: "1_view", order } }, () => { void setNativeMultiDiffViewMode(mode); });
    if (mode === "automatic") for (const [value, english, chinese] of [[true, "Automatic (Currently Side by Side)", "自动(当前为并排)"], [false, "Automatic (Currently Inline)", "自动(当前为内联)"]] as const) {
      actionDisposables.push(MenuRegistry.appendMenuItem(DiffViewMenu, { command: { id: "diffEditor.setViewMode.automatic", title: en ? english : chinese, toggled }, group: "1_view", order, when: ContextKeyExpr.equals("diffEditorAutomaticRenderSideBySide", value) }));
    }
  }
  const collapsed = ContextKeyExpr.has("multiDiffEditorAllCollapsed");
  add({ id: "multiDiffEditor.goToFile", title: title("Open File", "打开文件"), icon: { id: "go-to-file" }, precondition: active, menu: { id: MenuId.MultiDiffEditorFileToolbar, when: active, group: "navigation", order: 22 } }, (pane, resource) => { if (resource && typeof resource === "object" && "path" in resource) pane.openFile(resource as Monaco.Uri); });
  add({ id: "multiDiffEditor.collapseAll", title: title("Collapse All Diffs", "折叠所有差异"), icon: { id: "collapse-all" }, precondition: ContextKeyExpr.and(active, collapsed.negate()), menu: { id: MenuId.EditorTitle, when: ContextKeyExpr.and(active, collapsed.negate()), group: "navigation", order: 100 }, f1: true }, pane => pane.viewModel()?.collapseAll());
  add({ id: "multiDiffEditor.expandAll", title: title("Expand All Diffs", "展开所有差异"), icon: { id: "expand-all" }, precondition: ContextKeyExpr.and(active, collapsed), menu: { id: MenuId.EditorTitle, when: ContextKeyExpr.and(active, collapsed), group: "navigation", order: 100 }, f1: true }, pane => pane.viewModel()?.expandAll());
  add({ id: "multiDiffEditor.focusFileList", title: title("Focus File List", "聚焦文件列表"), precondition: available, f1: true }, pane => pane.layout.focusFileList());
  add({ id: "multiDiffEditor.toggleFileList", title: title("Toggle Files", "切换文件"), icon: { id: "list-flat" }, toggled: enabled, precondition: ContextKeyExpr.and(active, available), menu: { id: FilesToggleMenu, group: "navigation", order: 1 }, f1: true }, () => nativeMultiDiffStorage.getBoolean(nativeMultiDiffStorageKeys.hidden) ? nativeMultiDiffStorage.remove(nativeMultiDiffStorageKeys.hidden) : nativeMultiDiffStorage.store(nativeMultiDiffStorageKeys.hidden, true));
  for (const [value, english, chinese, order] of [["list", "View as List", "以列表形式查看", 1], ["tree", "View as Tree", "以树形式查看", 2]] as const) {
    add({ id: `multiDiffEditor.viewFileListAs${value === "list" ? "List" : "Tree"}`, title: title(english, chinese), toggled: ContextKeyExpr.equals("multiDiffEditorFileListViewMode", value), precondition: ContextKeyExpr.and(active, available), menu: { id: FilesToggleMenu, group: "1_view", order } }, () => value === "tree" ? nativeMultiDiffStorage.store(nativeMultiDiffStorageKeys.viewMode, value) : nativeMultiDiffStorage.remove(nativeMultiDiffStorageKeys.viewMode));
  }
  for (const [value, english, chinese, order] of [["left", "Left", "左侧", 1], ["right", "Right", "右侧", 2]] as const) {
    add({ id: `multiDiffEditor.positionFileList${value === "left" ? "Left" : "Right"}`, title: title(english, chinese), toggled: ContextKeyExpr.equals("multiDiffEditorFileListPosition", value), precondition: ContextKeyExpr.and(active, available), menu: { id: FilesToggleMenu, group: "2_position", order } }, () => value === "left" ? nativeMultiDiffStorage.store(nativeMultiDiffStorageKeys.position, value) : nativeMultiDiffStorage.remove(nativeMultiDiffStorageKeys.position));
  }
  actionDisposables.push(MenuRegistry.appendMenuItem(MenuId.EditorTitle, { submenu: FilesToggleMenu, title: en ? "Files View & Position" : "文件视图和位置", icon: { id: "list-flat" }, isSplitButton: { excludePrimaryActionFromDropdown: true }, isAlwaysShown: true, group: "navigation", order: 100001, when: ContextKeyExpr.and(active, available) }));
  StandaloneServices.get<{ updateResolver(): void }>(IKeybindingService).updateResolver();
}

export function NativeGitMultiDiffTitle({ comparison, onSplit, editorGroups }: { comparison: NativeGitComparison; onSplit: (direction: "right" | "down") => void; editorGroups: NativeCodeEditorGroupsService }) {
  const element = useRef<HTMLDivElement>(null); const { locale } = useI18n();
  const split = useRef(onSplit); split.current = onSplit;
  useEffect(() => {
    let cancelled = false; let listener: { dispose(): void } | undefined;
    let installed: Array<{ dispose(): void }> = [];
    const mount = () => {
      installed.forEach(disposable => disposable.dispose()); installed = [];
      const group = element.current?.closest("[data-editor-group]");
      const pane = [...controllers.get(comparison) ?? []].find(pane => pane.host.isConnected && pane.host.closest("[data-editor-group]") === group); if (!pane || !element.current) return;
      pane.splitEditor = direction => split.current(direction);
      bindNativeWorkbenchHoverDelegateFactory();
      const context = StandaloneServices.get<any>(IContextKeyService).createScoped(element.current);
      context.createKey("activeEditor", "multiDiffEditor"); context.createKey("multiDiffEditorFileListAvailable", true);
      const visible = context.createKey("multiDiffEditorFileListEnabled", true), mode = context.createKey("multiDiffEditorFileListViewMode", "list"), position = context.createKey("multiDiffEditorFileListPosition", "right"), collapsed = context.createKey("multiDiffEditorAllCollapsed", false);
      // Standalone keybindings normally bind editor containers. Workbench binds
      // the whole group, including the native file list and title action bar.
      const keyboardHost = group as HTMLElement;
      const keyboardEditor = { getContainerDomNode: () => keyboardHost }, removedKeyboardHost = new Emitter<typeof keyboardEditor>();
      const keyboardEditors = { onCodeEditorAdd: Event.None, onCodeEditorRemove: Event.None, onDiffEditorAdd: Event.None, onDiffEditorRemove: removedKeyboardHost.event, listCodeEditors: () => [], listDiffEditors: () => [keyboardEditor] };
      const nativeConfiguration = nativeMultiDiffConfigurationService();
      const configurationBridge = new Proxy(nativeConfiguration, { get(target: any, key) {
        if (key === "getValue") return (section: string, ...args: unknown[]) => section === "workbench.editor.enablePreview" ? useAppStore.getState().workbenchPreferences.previewTabs : target.getValue(section, ...args);
        if (key === "updateValue") return (section: string, value: unknown, ...args: unknown[]) => section === "workbench.editor.enablePreview" ? Promise.resolve(useAppStore.getState().setWorkbenchPreferences({ previewTabs: value === true })) : target.updateValue(section, value, ...args);
        const value = Reflect.get(target, key); return typeof value === "function" ? value.bind(target) : value;
      } });
      const collection = new ServiceCollection([IContextKeyService, context], [IEditorService, { activeEditorPane: pane }], [nativeCodeEditorGroupsServiceId, editorGroups], [nativeCodePreferencesServiceId, { openSettings: (options: { query: string }) => openSettings("appearance", { query: options.query }) }], [IConfigurationService, configurationBridge], [IStorageService, nativeMultiDiffStorage], [createDecorator("codeEditorService"), keyboardEditors]);
      const instantiation = StandaloneServices.get<any>(IInstantiationService).createChild(collection);
      // Workbench menus belong to its root container. Standalone's override
      // otherwise reparents this menu into the last active code/SCM editor.
      const workbench = keyboardHost.ownerDocument.body;
      const contextViews = new ContextViewService({ mainContainer: workbench, activeContainer: workbench, getContainer: () => workbench, onDidLayoutContainer: Event.None });
      collection.set(IContextViewService, contextViews);
      collection.set(ICommandService, new StandaloneCommandService(instantiation));
      const keybindings = instantiation.createInstance(StandaloneKeybindingService);
      collection.set(IKeybindingService, keybindings);
      const keyboardOwner = { dispose() { removedKeyboardHost.fire(keyboardEditor); removedKeyboardHost.dispose(); keybindings.dispose(); } };
      const menus = instantiation.createInstance(MenuService);
      collection.set(IMenuService, menus);
      const contextMenus = instantiation.createInstance(NativeMultiDiffContextMenuService);
      collection.set(IContextMenuService, contextMenus);
      const toolbar = instantiation.createInstance(MenuWorkbenchToolBar, element.current, MenuId.EditorTitle, { hiddenItemStrategy: -1, anchorAlignmentProvider: () => 1, menuOptions: { shouldForwardArgs: true }, toolbarOptions: { primaryGroup: (group: string) => group.startsWith("navigation") }, actionViewItemProvider: (action: any, options: any) => { const item = createActionViewItem(instantiation, action, options); if (action.item?.isSplitButton?.excludePrimaryActionFromDropdown && item?._dropdown) item._dropdown.menuActionsOrProvider = action.actions.slice(1); return item; } });
      toolbar.context = { groupId: group?.getAttribute("data-editor-group") };
      const preview = context.createKey("config.workbench.editor.enablePreview", useAppStore.getState().workbenchPreferences.previewTabs), locked = context.createKey("groupLocked", editorGroups.getGroup(group?.getAttribute("data-editor-group") ?? "")?.isLocked ?? false);
      const updateGroupContexts = () => { preview.set(useAppStore.getState().workbenchPreferences.previewTabs); locked.set(editorGroups.getGroup(group?.getAttribute("data-editor-group") ?? "")?.isLocked ?? false); };
      const unsubscribe = useAppStore.subscribe(updateGroupContexts);
      installed.push({ dispose: unsubscribe }, editorGroups.onDidChange(updateGroupContexts));
      const configuration = observeNativeMultiDiffConfiguration();
      const sync = context.createKey(`config.${nativeMultiDiffConfigurationKeys.sync}`, true), sideBySide = context.createKey(`config.${nativeMultiDiffConfigurationKeys.sideBySide}`, true), automatic = context.createKey(`config.${nativeMultiDiffConfigurationKeys.automatic}`, true), automaticLayout = context.createKey("diffEditorAutomaticRenderSideBySide", true);
      installed.push(toolbar, contextMenus, contextViews, menus, keyboardOwner, configuration, instantiation, context, autorun(reader => {
        sync.set(configuration.enabled.read(reader)); sideBySide.set(configuration.sideBySide.read(reader)); automatic.set(configuration.automatic.read(reader));
        const control = pane.widget._widgetImpl.read(reader).activeControl.read(reader);
        automaticLayout.set(control?._options.renderSideBySide.read(reader) ?? true);
        visible.set(pane.layout.visible.read(reader)); mode.set(pane.layout.viewMode.read(reader)); position.set(pane.layout.position.read(reader));
        const items = pane.widget._viewModel.get() as NativeMultiDiffViewModel | undefined;
        collapsed.set(Boolean(items && items.items.read(reader).length && items.items.read(reader).every((item: any) => item.collapsed.read(reader))));
      }));
    };
    void import("./monacoRuntime").then(() => { if (cancelled) return; registerNativeMultiDiffActions(locale); listener = changed.event(value => { if (value === comparison) mount(); }); mount(); });
    return () => { cancelled = true; listener?.dispose(); installed.forEach(disposable => disposable.dispose()); };
  }, [comparison, locale, editorGroups]);
  return <div ref={element} className="monaco-component mc-native-multidiff-title-actions" />;
}
