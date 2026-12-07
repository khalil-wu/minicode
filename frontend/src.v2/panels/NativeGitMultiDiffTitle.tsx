/* Copyright (c) Microsoft Corporation. Licensed under the MIT License.
 * Installed Workbench Vbo/zbo/qbo/Gbo/Kbo/Qbo/Jbo/Zbo and EditorTitle,
 * MultiDiffEditorFileListToggle contributions, offset 20029xxx.
 */
import { useEffect, useRef } from "react";
import { StandaloneServices, StandaloneCommandService } from "monaco-editor/editor/standalone/browser/standaloneServices.js";
import { IInstantiationService, createDecorator } from "monaco-editor/platform/instantiation/common/instantiation.js";
import { ServiceCollection } from "monaco-editor/platform/instantiation/common/serviceCollection.js";
import { IContextKeyService, ContextKeyExpr } from "monaco-editor/platform/contextkey/common/contextkey.js";
import { ICommandService } from "monaco-editor/platform/commands/common/commands.js";
import { Action2, registerAction2, MenuId, MenuRegistry, IMenuService } from "monaco-editor/platform/actions/common/actions.js";
import { MenuService } from "monaco-editor/platform/actions/common/menuService.js";
import { ContextMenuService } from "monaco-editor/platform/contextview/browser/contextMenuService.js";
import { IContextMenuService } from "monaco-editor/platform/contextview/browser/contextView.js";
import { MenuWorkbenchToolBar } from "monaco-editor/platform/actions/browser/toolbar.js";
import { createActionViewItem } from "monaco-editor/platform/actions/browser/menuEntryActionViewItem.js";
import { Emitter } from "monaco-editor/base/common/event.js";
import { autorun } from "monaco-editor/base/common/observableInternal/reactions/autorun.js";
import type { MultiDiffEditorWidget } from "monaco-editor/editor/browser/widget/multiDiffEditor/multiDiffEditorWidget.js";
import { nativeMultiDiffStorage, nativeMultiDiffStorageKeys, type NativeMultiDiffWithFileList } from "./nativeMultiDiffFileList";
import type { NativeMultiDiffViewModel } from "./nativeMultiDiffViewModel";
import type { NativeGitComparison } from "./nativeGitComparison";
import { useI18n } from "../i18n";
import type * as Monaco from "monaco-editor";
import { bindNativeWorkbenchHoverDelegateFactory } from "./nativeMultiDiffInstantiation";

export const nativeMultiDiffEditorServiceId = createDecorator("editorService");
const IEditorService = nativeMultiDiffEditorServiceId, IStorageService = createDecorator("storageService");
class NativeMultiDiffContextMenuService extends ContextMenuService {
  override showContextMenu(delegate: Parameters<ContextMenuService["showContextMenu"]>[0]) {
    super.showContextMenu({ ...delegate, getMenuClassName: () => `${delegate.getMenuClassName?.() ?? ""} monaco-component mc-native-code-context-menu` });
  }
}
export type NativeMultiDiffController = { widget: MultiDiffEditorWidget; layout: NativeMultiDiffWithFileList; viewModel: () => NativeMultiDiffViewModel | undefined; openFile: (resource: Monaco.Uri) => void };
type Controller = NativeMultiDiffController;
const controllers = new WeakMap<NativeGitComparison, Controller>();
const changed = new Emitter<NativeGitComparison>();
export function bindNativeMultiDiffController(comparison: NativeGitComparison, controller: Controller) {
  controllers.set(comparison, controller); changed.fire(comparison);
  return { dispose() { if (controllers.get(comparison) === controller) { controllers.delete(comparison); changed.fire(comparison); } } };
}
let FilesToggleMenu: InstanceType<typeof MenuId> | undefined;
let actionLocale = "";
let actionDisposables: Array<{ dispose(): void }> = [];
export function registerNativeMultiDiffActions(locale: string) {
  if (actionLocale === locale) return;
  actionDisposables.forEach(disposable => disposable.dispose()); actionDisposables = []; actionLocale = locale;
  FilesToggleMenu ??= new MenuId("MultiDiffEditorFileListToggle");
  const en = locale === "en-US", title = (english: string, chinese: string) => ({ value: en ? english : chinese, original: english });
  const active = ContextKeyExpr.equals("activeEditor", "multiDiffEditor"), available = ContextKeyExpr.has("multiDiffEditorFileListAvailable"), enabled = ContextKeyExpr.has("multiDiffEditorFileListEnabled");
  const add = (descriptor: any, run: (pane: Controller, ...args: unknown[]) => void) => actionDisposables.push(registerAction2(class extends Action2 {
    constructor() { super(descriptor); }
    run(accessor: any, ...args: unknown[]) { const pane = accessor.get(IEditorService).activeEditorPane as Controller | undefined; if (pane) run(pane, ...args); }
  }));
  for (const [direction, english, chinese, icon, order] of [["Previous", "Go to Previous Change", "转到上一个更改", "arrow-up", 1], ["Next", "Go to Next Change", "转到下一个更改", "arrow-down", 2]] as const) {
    add({ id: `multiDiffEditor.goTo${direction}Change`, title: title(english, chinese), icon: { id: icon }, precondition: active, menu: { id: MenuId.EditorTitle, when: active, group: "navigation", order }, f1: true }, pane => pane.widget._widgetImpl.get()._navigateToChange(direction === "Next" ? "next" : "previous"));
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
}

export function NativeGitMultiDiffTitle({ comparison }: { comparison: NativeGitComparison }) {
  const element = useRef<HTMLDivElement>(null); const { locale } = useI18n();
  useEffect(() => {
    let cancelled = false; let listener: { dispose(): void } | undefined;
    let installed: Array<{ dispose(): void }> = [];
    const mount = () => {
      installed.forEach(disposable => disposable.dispose()); installed = [];
      const pane = controllers.get(comparison); if (!pane || !element.current) return;
      bindNativeWorkbenchHoverDelegateFactory();
      const context = StandaloneServices.get<any>(IContextKeyService).createScoped(element.current);
      context.createKey("activeEditor", "multiDiffEditor"); context.createKey("multiDiffEditorFileListAvailable", true);
      const visible = context.createKey("multiDiffEditorFileListEnabled", true), mode = context.createKey("multiDiffEditorFileListViewMode", "list"), position = context.createKey("multiDiffEditorFileListPosition", "right"), collapsed = context.createKey("multiDiffEditorAllCollapsed", false);
      const collection = new ServiceCollection([IContextKeyService, context], [IEditorService, { activeEditorPane: pane }], [IStorageService, nativeMultiDiffStorage]);
      const instantiation = StandaloneServices.get<any>(IInstantiationService).createChild(collection);
      collection.set(ICommandService, new StandaloneCommandService(instantiation));
      const menus = instantiation.createInstance(MenuService);
      collection.set(IMenuService, menus);
      const contextMenus = instantiation.createInstance(NativeMultiDiffContextMenuService);
      collection.set(IContextMenuService, contextMenus);
      const toolbar = instantiation.createInstance(MenuWorkbenchToolBar, element.current, MenuId.EditorTitle, { hiddenItemStrategy: -1, menuOptions: { shouldForwardArgs: true }, toolbarOptions: { primaryGroup: (group: string) => group.startsWith("navigation") }, actionViewItemProvider: (action: any, options: any) => { const item = createActionViewItem(instantiation, action, options); if (action.item?.isSplitButton?.excludePrimaryActionFromDropdown && item?._dropdown) item._dropdown.menuActionsOrProvider = action.actions.slice(1); return item; } });
      installed.push(toolbar, contextMenus, menus, instantiation, context, autorun(reader => {
        visible.set(pane.layout.visible.read(reader)); mode.set(pane.layout.viewMode.read(reader)); position.set(pane.layout.position.read(reader));
        const items = pane.widget._viewModel.get() as NativeMultiDiffViewModel | undefined;
        collapsed.set(Boolean(items && items.items.read(reader).length && items.items.read(reader).every((item: any) => item.collapsed.read(reader))));
      }));
    };
    void import("./monacoRuntime").then(() => { if (cancelled) return; registerNativeMultiDiffActions(locale); listener = changed.event(value => { if (value === comparison) mount(); }); mount(); });
    return () => { cancelled = true; listener?.dispose(); installed.forEach(disposable => disposable.dispose()); };
  }, [comparison, locale]);
  return <div ref={element} className="monaco-component mc-native-multidiff-title-actions" />;
}
