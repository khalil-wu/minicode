// Monaco ships these native workbench modules without their internal declarations.
declare module "monaco-editor/platform/instantiation/common/instantiation.js" { export const IInstantiationService: unknown; }
declare module "monaco-editor/platform/contextkey/common/contextkey.js" { export const IContextKeyService: unknown; }
declare module "monaco-editor/platform/theme/common/themeService.js" { export const IThemeService: unknown; }
declare module "monaco-editor/platform/configuration/common/configuration.js" { export const IConfigurationService: unknown; }
declare module "monaco-editor/platform/layout/browser/layoutService.js" { export const ILayoutService: unknown; }
declare module "monaco-editor/platform/quickinput/common/quickInput.js" { export const IQuickInputService: unknown; }
declare module "monaco-editor/platform/instantiation/common/serviceCollection.js" { export class ServiceCollection { constructor(...entries: Array<[unknown, unknown]>); set(key: unknown, value: unknown): void; } }
declare module "monaco-editor/platform/telemetry/common/telemetry.js" { export const ITelemetryService: unknown; }
declare module "monaco-editor/platform/notification/common/notification.js" { export const INotificationService: unknown; }
declare module "monaco-editor/platform/log/common/log.js" { export const ILogService: unknown; }
declare module "monaco-editor/platform/keybinding/common/keybinding.js" { export const IKeybindingService: unknown; }
declare module "monaco-editor/editor/standalone/browser/standaloneServices.js" {
  export class StandaloneCommandService { constructor(instantiation: unknown); }
  export class StandaloneKeybindingService { constructor(context: unknown, commands: unknown, telemetry: unknown, notification: unknown, log: unknown, editors: unknown); }
}
declare module "monaco-editor/base/common/event.js" {
  import type { IDisposable } from "monaco-editor";
  export class Emitter<T> { readonly event: (listener: (value: T) => unknown) => IDisposable; fire(value: T): void; dispose(): void; }
  export const Event: { None: (listener: (value: unknown) => unknown) => IDisposable };
}
declare module "monaco-editor/base/common/async.js" {
  export class RunOnceScheduler { constructor(runner: () => void, delay: number); schedule(delay?: number): void; cancel(): void; isScheduled(): boolean; protected doRun(): void; dispose(): void; }
}
declare module "monaco-editor/base/common/lifecycle.js" {
  export class Disposable { protected _register<T extends { dispose(): void }>(disposable: T): T; dispose(): void; }
  export class DisposableStore { add<T extends { dispose(): void }>(disposable: T): T; dispose(): void; }
  export class MutableDisposable<T extends { dispose(): void }> { value: T | undefined; clear(): void; dispose(): void; }
}
declare module "monaco-editor/base/common/cancellation.js" {
  import type { IDisposable } from "monaco-editor";
  export class CancellationTokenSource { token: { isCancellationRequested: boolean; onCancellationRequested: (listener: () => unknown) => IDisposable }; cancel(): void; dispose(): void; }
}
declare module "monaco-editor/platform/quickinput/browser/quickInputService.js" {
  export interface NativeQuickPick<T = any> {
    value: string; valueSelection: [number, number]; placeholder: string; contextKey: string;
    filterValue: (value: string) => string; busy: boolean; sortByLabel: boolean;
    matchOnLabel: boolean; matchOnDescription: boolean; matchOnDetail: boolean;
    items: readonly T[]; activeItems: readonly T[]; selectedItems: readonly T[];
    onDidHide(listener: () => void): { dispose(): void };
    onDidAccept(listener: () => void): { dispose(): void };
    onDidChangeValue(listener: (value: string) => void): { dispose(): void };
    show(): void; hide(): void; dispose(): void;
  }
  export class QuickInputService {
    constructor(instantiation: unknown, contextKey: unknown, theme: unknown, host: unknown, configuration: unknown);
    computeStyles(): { list: Record<string, string | undefined>; [part: string]: unknown };
    input(options: { placeHolder?: string; prompt?: string; value?: string; ignoreFocusLost?: boolean; validateInput?: (value: string) => string | undefined | Promise<string | undefined> }, token?: unknown): Promise<string | undefined>;
    pick<T extends { label: string; description?: string; detail?: string; type?: string }>(items: T[], options: { placeHolder?: string; ignoreFocusLost?: boolean; canPickMany?: false; matchOnDescription?: boolean; activeItem?: T }, token?: unknown): Promise<T | undefined>;
    readonly quickAccess: { show(value?: string, options?: unknown): void };
    createQuickPick<T = any>(options?: { useSeparators?: boolean }): NativeQuickPick<T>;
    dispose(): void;
  }
}
declare module "monaco-editor/platform/quickinput/browser/pickerQuickAccess.js" { export class PickerQuickAccessProvider { constructor(prefix: string, options?: any); provide(picker: any, token: any): { dispose(): void }; _getPicks(filter: string): any; } }
declare module "monaco-editor/platform/quickinput/common/quickAccess.js" { export const Extensions: { Quickaccess: string }; }
declare module "monaco-editor/platform/registry/common/platform.js" { export const Registry: { as(id: string): any }; }
declare module "monaco-editor/editor/common/services/model.js" { export const IModelService: any; }
declare module "monaco-editor/editor/common/languages/language.js" { export const ILanguageService: any; }
declare module "monaco-editor/editor/common/services/getIconClasses.js" { export function getIconClasses(model: any, languages: any, resource?: any, kind?: any, icon?: any): string[]; }
declare module "monaco-editor/base/common/fuzzyScorer.js" { export function prepareQuery(filter: string): any; }
declare module "monaco-editor/editor/browser/widget/multiDiffEditor/multiDiffEditorWidget.js" {
  export class MultiDiffEditorWidget { constructor(element: HTMLElement, factory: unknown, instantiation: unknown); _widgetImpl: any; _dimension: { set(value: { width: number; height: number }, transaction: undefined): void }; _viewModel: { get(): any; read(reader: any): any; set(value: unknown, transaction: undefined): void }; dispose(): void; }
}
declare module "monaco-editor/editor/browser/widget/multiDiffEditor/multiDiffEditorWidgetImpl.js" { export const MultiDiffEditorWidgetImpl: new (...args: any[]) => any; }
declare module "monaco-editor/editor/browser/widget/multiDiffEditor/diffEditorItemTemplate.js" { export const DiffEditorItemTemplate: new (...args: any[]) => any; }
declare module "monaco-editor/base/common/observableInternal/reactions/autorun.js" { export const autorun: (compute: (reader: any) => unknown) => { dispose(): void }; }
declare module "monaco-editor/base/browser/dom.js" {
  export const addDisposableListener: (element: HTMLElement, type: string, callback: () => void) => { dispose(): void };
  export const trackFocus: (element: HTMLElement) => { onDidFocus(callback: () => void): { dispose(): void }; onDidBlur(callback: () => void): { dispose(): void }; dispose(): void };
}
declare module "monaco-editor/editor/browser/widget/diffEditor/diffEditorOptions.js" {
  export class DiffEditorOptions { constructor(options: unknown, accessibility: unknown); dispose?(): void; }
}
declare module "monaco-editor/editor/browser/widget/diffEditor/diffEditorViewModel.js" {
  export class DiffEditorViewModel { constructor(model: unknown, options: unknown, diffProvider: unknown); waitForDiff(): Promise<void>; dispose(): void; }
}
declare module "monaco-editor/editor/browser/widget/diffEditor/utils.js" {
  export const RefCounted: { create(value: unknown, owner?: unknown): { object: unknown; createNewRef(owner?: unknown): unknown; dispose(): void } };
}
declare module "monaco-editor/base/common/observableInternal/observables/observableValue.js" { export const observableValue: (owner: unknown, value: unknown) => any; }
declare module "monaco-editor/base/common/observableInternal/observables/observableSignal.js" { export const observableSignal: (name: string) => any; }
declare module "monaco-editor/base/common/observableInternal/observables/derived.js" { export const derived: (owner: unknown, compute: (reader: any) => unknown) => any; }

declare module "monaco-editor/platform/list/browser/listService.js" { export const WorkbenchCompressibleObjectTree: new (...args: any[]) => any; export const ListService: new (...args: any[]) => any; export const IListService: unknown; }
declare module "monaco-editor/platform/actions/common/actions.js" { export const IMenuService: unknown; export const Action2: new (...args: any[]) => any; export const registerAction2: (constructor: new (...args: any[]) => any) => { dispose(): void }; export const MenuRegistry: any; export const MenuId: any; }
declare module "monaco-editor/platform/actions/common/actions.js" { export function isIMenuItem(item: unknown): boolean; }
declare module "monaco-editor/base/common/iconLabels.js" { export function stripIcons(value: string): string; }
declare module "monaco-editor/platform/dialogs/common/dialogs.js" { export const IDialogService: unknown; }
declare module "monaco-editor/editor/contrib/quickAccess/browser/commandsQuickAccess.js" {
  import { Disposable } from "monaco-editor/base/common/lifecycle.js";
  export class AbstractEditorCommandsQuickAccessProvider extends Disposable {
    constructor(options: unknown, instantiation: unknown, keybindings: unknown, commands: unknown, telemetry: unknown, dialogs: unknown);
    provide(picker: unknown, token: unknown): { dispose(): void };
    getCodeEditorCommandPicks(): any[];
  }
}
declare module "monaco-editor/platform/commands/common/commands.js" {
  export namespace CommandsRegistry { function registerCommand(id: string, handler: (...args: any[]) => unknown): { dispose(): void }; }
}
declare module "monaco-editor/platform/actions/common/menuService.js" { export class MenuService { constructor(commands: unknown, keybindings: unknown, storage: unknown); dispose(): void; } }
declare module "monaco-editor/platform/contextview/browser/contextView.js" { export const IContextMenuService: unknown; export const IContextViewService: unknown; }
declare module "monaco-editor/platform/contextview/browser/contextViewService.js" { export class ContextViewService { constructor(layout: unknown); dispose(): void; } }
declare module "monaco-editor/platform/contextview/browser/contextMenuService.js" {
  export class ContextMenuService {
    constructor(telemetry: unknown, notification: unknown, contextView: unknown, keybindings: unknown, menus: unknown, contextKeys: unknown);
    showContextMenu(delegate: { getMenuClassName?: () => string; [key: string]: unknown }): void;
    dispose(): void;
  }
}
declare module "monaco-editor/platform/actions/browser/toolbar.js" { export const MenuWorkbenchToolBar: new (...args: any[]) => any; }
declare module "monaco-editor/platform/actions/browser/menuEntryActionViewItem.js" { export const createActionViewItem: (instantiation: any, action: any, options: any) => any; }
declare module "monaco-editor/platform/instantiation/common/instantiation.js" { export const createDecorator: (name: string) => (target: unknown, key: unknown, index: number) => void; }
declare module "monaco-editor/platform/instantiation/common/extensions.js" { export const registerSingleton: (id: unknown, constructor: new (...args: any[]) => any, type: number) => void; }
declare module "monaco-editor/base/common/observableInternal/transaction.js" { export const transaction: (callback: (tx: any) => void) => void; }
declare module "monaco-editor/platform/contextkey/common/contextkey.js" { export const ContextKeyExpr: any; }
declare module "monaco-editor/base/common/color.js" { export const Color: any; }

declare module "monaco-editor/base/common/comparers.js" { export const compareFileNames: (one: string, other: string, caseSensitive?: boolean) => number; }
// Shipped native IconLabel and getPathLabel dependencies used by MultiDiff labels.
declare module "monaco-editor/base/browser/ui/iconLabel/iconLabel.js" {
  export class IconLabel { constructor(container: HTMLElement); readonly element: HTMLElement; setLabel(label: string, description?: string, options?: { title?: string; strikethrough?: boolean }): void; dispose(): void; }
}
declare module "monaco-editor/base/common/resources.js" {
  import type { Uri } from "monaco-editor";
  export class ExtUri { constructor(ignorePathCasing: (uri: Uri) => boolean); isEqual(one: Uri, other: Uri, ignoreFragment?: boolean): boolean; isEqualOrParent(base: Uri, parentCandidate: Uri, ignoreFragment?: boolean): boolean; relativePath(from: Uri, to: Uri): string | undefined; }
  export const extUri: ExtUri;
  export function basenameOrAuthority(resource: Uri): string;
  export function dirname(resource: Uri): Uri;
}
declare module "monaco-editor/base/common/path.js" { export const posix: { sep: string; normalize(path: string): string }; export const win32: { sep: string; normalize(path: string): string }; }
declare module "monaco-editor/base/common/labels.js" { export function normalizeDriveLetter(path: string, isWindowsOS?: boolean): string; }
declare module "monaco-editor/base/common/platform.js" { export const OS: 1 | 2 | 3; export const isWindows: boolean; }
declare module "monaco-editor/platform/theme/browser/defaultStyles.js" { export const defaultButtonStyles: Record<string, string>; }
declare module "monaco-editor/base/browser/ui/scrollbar/scrollableElement.js" {
  export class DomScrollableElement { constructor(element: HTMLElement, options: { horizontal: number; vertical: number }); getDomNode(): HTMLElement; scanDomNode(): void; dispose(): void; }
}
declare module "monaco-editor/base/browser/ui/hover/hoverDelegateFactory.js" {
  import { WorkbenchHoverDelegate } from "monaco-editor/platform/hover/browser/hover.js";
  export function setHoverDelegateFactory(factory: (placement: "mouse" | "element", instantHover: boolean) => WorkbenchHoverDelegate): void;
}
declare module "monaco-editor/platform/hover/browser/hover.js" {
  export class WorkbenchHoverDelegate { constructor(placement: "mouse" | "element", options: { instantHover: boolean }, overrides: Record<string, unknown>, configuration: unknown, hover: unknown); dispose(): void; }
}
declare module "monaco-editor/platform/theme/common/colorUtils.js" {
  export function registerColor(id: string, defaults: string | { light: string | null; dark: string | null; hcDark: string | null; hcLight: string | null }, description: string): string;
}
declare module "monaco-editor/platform/theme/common/colors/baseColors.js" { export const contrastBorder: string; }
