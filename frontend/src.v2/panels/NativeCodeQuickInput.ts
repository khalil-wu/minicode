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
import "./NativeCodeQuickInput.css";

let service: QuickInputService | undefined;
let serviceCollection: ServiceCollection | undefined;
let previousFocus: HTMLElement | null = null;

async function nativeService() {
  // Register the editor services before resolving native QuickInput dependencies.
  await import("./monacoRuntime");
  if (!service) {
    const host = document.createElement("div");
    host.className = "monaco-component mc-code-quick-input-host";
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
    service = new QuickInputService(scoped, StandaloneServices.get(IContextKeyService),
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

async function withCancellation<T>(signal: AbortSignal, run: (service: QuickInputService, token: unknown) => Promise<T | undefined>) {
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
  return withCancellation(signal, (native, token) => native.input({ ...options, ignoreFocusLost: true }, token));
}

export function nativeCodePick<T extends { label: string; description?: string; detail?: string; type?: string }>(items: T[], placeHolder: string, signal: AbortSignal) {
  return withCancellation(signal, (native, token) => native.pick(items, { placeHolder, matchOnDescription: true }, token));
}

export async function nativeCodeEditorsQuickAccess(groups: import("./nativeCodeEditorGroupsService").NativeCodeEditorGroupsService) {
  const native = await nativeService();
  const [{ nativeCodeEditorGroupsServiceId }, { registerNativeCodeEditorsQuickAccess, ActiveGroupEditorsQuickAccessProvider }] = await Promise.all([import("./nativeCodeEditorGroupsService"), import("./nativeCodeEditorsQuickAccess")]);
  serviceCollection!.set(nativeCodeEditorGroupsServiceId, groups);
  registerNativeCodeEditorsQuickAccess(groups.owner.locale());
  previousFocus = document.activeElement as HTMLElement | null;
  native.quickAccess.show(ActiveGroupEditorsQuickAccessProvider.PREFIX);
}
