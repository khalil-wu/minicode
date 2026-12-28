/*---------------------------------------------------------------------------------------------
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License. See NOTICE.source-code-quick-input-styles.
 *--------------------------------------------------------------------------------------------*/
import { StandaloneServices, StandaloneCommandService, StandaloneKeybindingService } from "monaco-editor/editor/standalone/browser/standaloneServices.js";
import { IInstantiationService } from "monaco-editor/platform/instantiation/common/instantiation.js";
import { IContextKeyService } from "monaco-editor/platform/contextkey/common/contextkey.js";
import { IThemeService } from "monaco-editor/platform/theme/common/themeService.js";
import { IConfigurationService } from "monaco-editor/platform/configuration/common/configuration.js";
import { QuickInputService } from "monaco-editor/platform/quickinput/browser/quickInputService.js";
import "monaco-editor/platform/quickinput/browser/quickInputActions.js";
import { CancellationTokenSource } from "monaco-editor/base/common/cancellation.js";
import { Emitter, Event } from "monaco-editor/base/common/event.js";
import { ServiceCollection } from "monaco-editor/platform/instantiation/common/serviceCollection.js";
import { ILayoutService } from "monaco-editor/platform/layout/browser/layoutService.js";
import { IQuickInputService } from "monaco-editor/platform/quickinput/common/quickInput.js";
import { ICommandService } from "monaco-editor/platform/commands/common/commands.js";
import { IKeybindingService } from "monaco-editor/platform/keybinding/common/keybinding.js";
import { ITelemetryService } from "monaco-editor/platform/telemetry/common/telemetry.js";
import { INotificationService } from "monaco-editor/platform/notification/common/notification.js";
import { ILogService } from "monaco-editor/platform/log/common/log.js";
import { DisposableStore } from "monaco-editor/base/common/lifecycle.js";
import type { editor } from "monaco-editor/editor/editor.api.js";
import "./NativeCodeQuickInput.css";

let service: QuickInputService | undefined;
let serviceCollection: ServiceCollection | undefined;
let previousFocus: HTMLElement | null = null;
let instantiation: { createInstance<T>(constructor: new (...args: any[]) => T, ...args: any[]): T };

/** Installed QuickInputService.computeStyles, main.js offset 8533330.
 * Keep the shipped service and restore its newer selection-state mappings.
 * These fields use the same native quickInputList colors as focused rows.
 */
export class NativeCodeQuickInputService extends QuickInputService {
  override computeStyles() {
    const styles = super.computeStyles();
    const list = styles.list;
    return {
      ...styles,
      list: {
        ...list,
        listActiveSelectionBackground: list.listFocusBackground,
        listActiveSelectionForeground: list.listFocusForeground,
        listActiveSelectionIconForeground: list.listInactiveSelectionIconForeground,
        listFocusAndSelectionBackground: list.listFocusBackground,
        listFocusAndSelectionForeground: list.listFocusForeground,
      },
    };
  }
}

async function nativeService() {
  // Register the editor services before resolving native QuickInput dependencies.
  await import("./monaco-runtime");
  // StandaloneCodeEditor replaces the process-wide hover factory with its
  // scoped instantiation service. QuickInput's keybinding rows use the global
  // lazy delegate, so restore the Workbench root owner before creating them.
  // A closed single-file Diff must not leave the picker using a disposed scope.
  const { bindNativeWorkbenchHoverDelegateFactory } = await import("./native-multi-diff-instantiation");
  bindNativeWorkbenchHoverDelegateFactory();
  if (!service) {
    const host = document.createElement("div");
    host.className = "monaco-component monaco-workbench mc-code-quick-input-host";
    document.body.append(host);
    const changed = new Emitter<{ width: number; height: number }>();
    const containerChanged = new Emitter<{ container: HTMLElement; dimension: { width: number; height: number } }>();
    const dimension = () => ({ width: window.innerWidth, height: window.innerHeight });
    const layout = {
      activeContainer: host,
      mainContainer: host,
      get activeContainerDimension() { return dimension(); },
      get mainContainerDimension() { return dimension(); },
      // Workbench Layout.getContainerOffset: commandCenter-enabled titlebar uses 6.
      activeContainerOffset: { top: 36, quickPickTop: 6 },
      mainContainerOffset: { top: 36, quickPickTop: 6 },
      onDidLayoutActiveContainer: changed.event,
      onDidLayoutContainer: containerChanged.event,
      onDidChangeActiveContainer: Event.None,
      getContainer: () => host,
      focus: () => { if (previousFocus?.isConnected) previousFocus.focus(); },
    };
    window.addEventListener("resize", () => {
      const size = dimension(); changed.fire(size); containerChanged.fire({ container: host, dimension: size });
    });
    const collection = new ServiceCollection([ILayoutService, layout]);
    serviceCollection = collection;
    const scoped = StandaloneServices.get<{ createChild(collection: ServiceCollection): unknown }>(IInstantiationService).createChild(collection);
    instantiation = scoped as typeof instantiation;
    service = new NativeCodeQuickInputService(scoped, StandaloneServices.get(IContextKeyService),
      StandaloneServices.get(IThemeService), layout, StandaloneServices.get(IConfigurationService));
    collection.set(IQuickInputService, service);
    const commands = new StandaloneCommandService(scoped);
    collection.set(ICommandService, commands);
    // Use the real standalone native dispatch against this workbench host.
    // Its constructor binds all official QuickInputActions to the host container.
    const editors = { listCodeEditors: () => [{ getContainerDomNode: () => host, getOption: () => false }], listDiffEditors: () => [],
      onCodeEditorAdd: Event.None, onCodeEditorRemove: Event.None, onDiffEditorAdd: Event.None, onDiffEditorRemove: Event.None };
    collection.set(IKeybindingService, new StandaloneKeybindingService(StandaloneServices.get(IContextKeyService), commands,
      StandaloneServices.get(ITelemetryService), StandaloneServices.get(INotificationService), StandaloneServices.get(ILogService), editors));
  }
  return service;
}

export async function withNativeCodeQuickInput<T>(signal: AbortSignal, run: (service: QuickInputService, token: CancellationTokenSource["token"]) => Promise<T | undefined>) {
  const native = await nativeService();
  if (signal.aborted) return undefined;
  previousFocus = document.activeElement as HTMLElement | null;
  const source = new CancellationTokenSource();
  const cancel = () => source.cancel();
  signal.addEventListener("abort", cancel, { once: true });
  try { return await run(native, source.token); }
  finally { signal.removeEventListener("abort", cancel); source.dispose(); }
}

export function nativeCodeInput(options: Parameters<QuickInputService["input"]>[0], signal: AbortSignal) {
  return withNativeCodeQuickInput(signal, (native, token) => native.input({ ...options, ignoreFocusLost: true }, token));
}

export function nativeCodePick<T extends { label: string; description?: string; detail?: string; type?: string }>(items: T[], placeHolder: string, signal: AbortSignal) {
  return withNativeCodeQuickInput(signal, (native, token) => native.pick(items, { placeHolder, matchOnDescription: true }, token));
}

/** QuickAccessController's single-provider lifecycle, hosted by the existing Code
 * QuickInput service. Do not replace Monaco's global standalone `>` registration. */
export async function nativeCodeCommandsQuickAccess(editor: editor.ICodeEditor | undefined, locale: string, query = "") {
  const native = await nativeService();
  const { NativeCodeCommandsQuickAccessProvider } = await import("./native-code-commands-quick-access");
  // Restore the canonical active editor before the picker takes focus. Its scoped
  // commands and cancellation return to this same editor, including split groups.
  editor?.focus();
  previousFocus = document.activeElement as HTMLElement | null;
  const disposables = new DisposableStore();
  const picker = disposables.add(native.createQuickPick({ useSeparators: true }));
  const context = { editor, locale };
  const provider = disposables.add(instantiation.createInstance(NativeCodeCommandsQuickAccessProvider, context));
  const cancellation = disposables.add(new CancellationTokenSource());
  picker.value = `>${query}`;
  picker.valueSelection = [1, picker.value.length];
  picker.placeholder = locale === "en-US" ? "Type the name of a command to run." : "键入要运行的命令名称。";
  picker.contextKey = "inCommandsPicker";
  picker.filterValue = value => value.substring(1);
  disposables.add(provider.provide(picker, cancellation.token));
  disposables.add(picker.onDidHide(() => {
    if (picker.selectedItems.length === 0) cancellation.cancel();
    disposables.dispose();
    context.editor = undefined;
  }));
  if (editor) disposables.add(editor.onDidDispose(() => picker.hide()));
  picker.show();
}

export async function nativeCodeEditorsQuickAccess(groups: import("./native-code-editor-groups-service").NativeCodeEditorGroupsService) {
  const native = await nativeService();
  const [{ nativeCodeEditorGroupsServiceId }, { registerNativeCodeEditorsQuickAccess, ActiveGroupEditorsQuickAccessProvider }] = await Promise.all([import("./native-code-editor-groups-service"), import("./native-code-editors-quick-access")]);
  serviceCollection!.set(nativeCodeEditorGroupsServiceId, groups);
  registerNativeCodeEditorsQuickAccess(groups.owner.locale());
  previousFocus = document.activeElement as HTMLElement | null;
  native.quickAccess.show(ActiveGroupEditorsQuickAccessProvider.PREFIX);
}
