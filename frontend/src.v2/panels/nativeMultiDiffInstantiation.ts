/* Copyright (c) Microsoft Corporation. Licensed under the MIT License.
 * Binary placeholder behavior from installed Workbench DPe, offset 13487540.
 * Monaco 0.56's shipped template predates this branch; keep its native widget,
 * virtualization, labels and header actions and add the current template branch.
 */
import { DiffEditorItemTemplate } from "monaco-editor/editor/browser/widget/multiDiffEditor/diffEditorItemTemplate.js";
import { IInstantiationService } from "monaco-editor/platform/instantiation/common/instantiation.js";
import { ServiceCollection } from "monaco-editor/platform/instantiation/common/serviceCollection.js";
import { observableValue } from "monaco-editor/base/common/observableInternal/observables/observableValue.js";
import { derived } from "monaco-editor/base/common/observableInternal/observables/derived.js";
import { autorun } from "monaco-editor/base/common/observableInternal/reactions/autorun.js";
import { addDisposableListener, trackFocus } from "monaco-editor/base/browser/dom.js";

type Instantiation = {
  createInstance<T>(constructor: new (...args: any[]) => T, ...args: unknown[]): T;
  createChild(collection: ServiceCollection, store?: unknown): Instantiation;
  invokeFunction<T>(callback: (...args: any[]) => T, ...args: unknown[]): T;
  dispose(): void;
};

function addNativeBinaryPlaceholder(template: any, label: string) {
  const placeholder = document.createElement("div");
  placeholder.className = "binary-file-placeholder";
  placeholder.setAttribute("role", "group"); placeholder.setAttribute("aria-label", label); placeholder.tabIndex = 0;
  const content = document.createElement("div"); content.className = "binary-file-placeholder-content";
  const text = document.createElement("span"); text.textContent = label; content.append(text); placeholder.append(content);
  template._elements.editor.parentElement.append(placeholder);
  const focused = observableValue(template, false);
  const tracker = template._register(trackFocus(placeholder));
  template._register(tracker.onDidFocus(() => focused.set(true, undefined)));
  template._register(tracker.onDidBlur(() => focused.set(false, undefined)));
  const editorFocused = template.isFocused;
  template.isFocused = derived(template, reader => editorFocused.read(reader) || focused.read(reader));
  template._register(addDisposableListener(placeholder, "focus", () => template._viewModel.get()?.setActive(undefined)));
  template._register(autorun(reader => {
    const collapsed = template._collapsed.read(reader);
    const binary = template._viewModel.read(reader)?.isBinary === true;
    template._elements.editor.style.display = collapsed || binary ? "none" : "block";
    placeholder.style.display = !collapsed && binary ? "grid" : "none";
    // Installed afn: binary content occupies 100px below the native header.
    if (binary && template._editorContentHeight.read(reader) !== 100) template._editorContentHeight.set(100, undefined);
  }));
}

function wrapInstantiation(source: Instantiation, binaryLabel: string): Instantiation {
  return {
    createInstance: <T,>(constructor: new (...args: any[]) => T, ...args: unknown[]) => {
      const result = source.createInstance(constructor, ...args);
      if (constructor === DiffEditorItemTemplate) addNativeBinaryPlaceholder(result, binaryLabel);
      return result;
    },
    createChild: (collection, store) => {
      const child = source.createChild(collection, store);
      const facade = wrapInstantiation(child, binaryLabel);
      collection.set(IInstantiationService, facade);
      return facade;
    },
    invokeFunction: (callback, ...args) => source.invokeFunction(callback, ...args),
    dispose: () => source.dispose(),
  };
}

export function nativeMultiDiffInstantiation(source: Instantiation, binaryLabel: string): Instantiation {
  const collection = new ServiceCollection();
  const child = source.createChild(collection);
  const facade = wrapInstantiation(child, binaryLabel);
  collection.set(IInstantiationService, facade);
  return facade;
}
