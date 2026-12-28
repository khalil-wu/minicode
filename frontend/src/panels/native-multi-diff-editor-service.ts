/* Copyright (c) Microsoft Corporation. Licensed under the MIT License.
 * Workbench commands resolve the current pane through IEditorService. Monaco
 * omits that Workbench singleton; retain the same service and real group owner.
 */
import { createDecorator } from "monaco-editor/platform/instantiation/common/instantiation.js";
import { registerSingleton } from "monaco-editor/platform/instantiation/common/extensions.js";

export const nativeMultiDiffEditorServiceId = createDecorator("editorService");
const panes = new Map<HTMLElement, unknown>();
export function bindNativeMultiDiffEditorPane(host: HTMLElement, pane: unknown) {
  panes.set(host, pane);
  return { dispose() { if (panes.get(host) === pane) panes.delete(host); } };
}
class NativeMultiDiffEditorService {
  get activeEditorPane() {
    const focused = document.activeElement?.closest("[data-editor-group]");
    const active = focused ?? [...document.querySelectorAll('[data-active-group="true"]')].map(marker => marker.closest("[data-editor-group]")).find(Boolean);
    if (!active) return undefined;
    for (const [host, pane] of panes) if (host.isConnected && host.closest("[data-editor-group]") === active) return pane;
    return undefined;
  }
}
registerSingleton(nativeMultiDiffEditorServiceId, NativeMultiDiffEditorService, 0);
