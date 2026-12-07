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
declare module "monaco-editor/base/common/cancellation.js" {
  import type { IDisposable } from "monaco-editor";
  export class CancellationTokenSource { token: { isCancellationRequested: boolean; onCancellationRequested: (listener: () => unknown) => IDisposable }; cancel(): void; dispose(): void; }
}
declare module "monaco-editor/platform/quickinput/browser/quickInputService.js" {
  export class QuickInputService {
    constructor(instantiation: unknown, contextKey: unknown, theme: unknown, host: unknown, configuration: unknown);
    input(options: { placeHolder?: string; prompt?: string; value?: string; ignoreFocusLost?: boolean; validateInput?: (value: string) => string | undefined | Promise<string | undefined> }, token?: unknown): Promise<string | undefined>;
    pick<T extends { label: string; description?: string; detail?: string; type?: string }>(items: T[], options: { placeHolder?: string; ignoreFocusLost?: boolean; canPickMany?: false; matchOnDescription?: boolean }, token?: unknown): Promise<T | undefined>;
    dispose(): void;
  }
}
declare module "monaco-editor/editor/browser/widget/multiDiffEditor/multiDiffEditorWidget.js" {
  export class MultiDiffEditorWidget { constructor(element: HTMLElement, factory: unknown, instantiation: unknown); _dimension: { set(value: { width: number; height: number }, transaction: undefined): void }; _viewModel: { set(value: unknown, transaction: undefined): void }; dispose(): void; }
}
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
