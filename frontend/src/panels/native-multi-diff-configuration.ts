/* Copyright (c) Microsoft Corporation. Licensed under the MIT License.
 * Installed Wo(p7r,"noCards") / Wo(jwe,true), editor schema and Diff View
 * commands, offsets 154746xx, 25798xx and 70812xx.
 */
import { StandaloneServices } from "monaco-editor/editor/standalone/browser/standaloneServices.js";
import { IConfigurationService } from "monaco-editor/platform/configuration/common/configuration.js";
import { observableValue } from "monaco-editor/base/common/observableInternal/observables/observableValue.js";
import type { NativeMultiDiffVariant } from "./native-multi-diff-instantiation";

export const nativeMultiDiffConfigurationKeys = {
  variant: "multiDiffEditor.experimental.variant", sync: "multiDiffEditor.syncSplitView",
  sideBySide: "diffEditor.renderSideBySide", automatic: "diffEditor.useInlineViewWhenSpaceIsLimited",
} as const;
type Configuration = {
  getValue<T>(key: string): T | undefined;
  updateValue(key: string, value: unknown): Promise<void>;
  onDidChangeConfiguration(listener: (event: { affectsConfiguration(key: string): boolean }) => void): { dispose(): void };
};
export function nativeMultiDiffConfigurationService() { return StandaloneServices.get<Configuration>(IConfigurationService); }
export function observeNativeMultiDiffConfiguration() {
  const service = nativeMultiDiffConfigurationService(), keys = nativeMultiDiffConfigurationKeys;
  const getVariant = (): NativeMultiDiffVariant => {
    const value = service.getValue<NativeMultiDiffVariant>(keys.variant);
    return value === "cards" || value === "noCardsNonCompact" ? value : "noCards";
  };
  const variant = observableValue(service, getVariant()), enabled = observableValue(service, service.getValue<boolean>(keys.sync) ?? true);
  const sideBySide = observableValue(service, service.getValue<boolean>(keys.sideBySide) ?? true), automatic = observableValue(service, service.getValue<boolean>(keys.automatic) ?? true);
  const listener = service.onDidChangeConfiguration(event => {
    if (event.affectsConfiguration(keys.variant)) variant.set(getVariant(), undefined);
    if (event.affectsConfiguration(keys.sync)) enabled.set(service.getValue<boolean>(keys.sync) ?? true, undefined);
    if (event.affectsConfiguration(keys.sideBySide)) sideBySide.set(service.getValue<boolean>(keys.sideBySide) ?? true, undefined);
    if (event.affectsConfiguration(keys.automatic)) automatic.set(service.getValue<boolean>(keys.automatic) ?? true, undefined);
  });
  return { service, variant, enabled, sideBySide, automatic, dispose: () => listener.dispose() };
}
export async function setNativeMultiDiffViewMode(mode: "inline" | "sideBySide" | "automatic") {
  const service = nativeMultiDiffConfigurationService(), keys = nativeMultiDiffConfigurationKeys;
  await service.updateValue(keys.sideBySide, mode !== "inline");
  if (mode !== "inline") await service.updateValue(keys.automatic, mode === "automatic");
}
