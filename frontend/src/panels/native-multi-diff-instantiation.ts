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
import { Button } from "monaco-editor/base/browser/ui/button/button.js";
import { defaultButtonStyles } from "monaco-editor/platform/theme/browser/defaultStyles.js";
import type * as Monaco from "monaco-editor";
import type { MultiDiffEditorWidget } from "monaco-editor/editor/browser/widget/multiDiffEditor/multiDiffEditorWidget.js";
import type { NativeDocumentDiffItemViewModel } from "./native-multi-diff-view-model";
import { DiffEditorOptions } from "monaco-editor/editor/browser/widget/diffEditor/diffEditorOptions.js";
import { StandaloneServices } from "monaco-editor/editor/standalone/browser/standaloneServices.js";
import { setHoverDelegateFactory } from "monaco-editor/base/browser/ui/hover/hoverDelegateFactory.js";
import { WorkbenchHoverDelegate } from "monaco-editor/platform/hover/browser/hover.js";
import { bindNativeMultiDiffTemplateRatio, type NativeMultiDiffSplitRatio } from "./native-multi-diff-split-ratio";

type Instantiation = {
  createInstance<T>(constructor: new (...args: any[]) => T, ...args: unknown[]): T;
  createChild(collection: ServiceCollection, store?: unknown): Instantiation;
  invokeFunction<T>(callback: (...args: any[]) => T, ...args: unknown[]): T;
  dispose(): void;
};

/** Installed Workbench root factory, offset 24491194.
 * StandaloneCodeEditor installs a global factory using its scoped service.
 * Workbench's global delegate belongs to the root service, so scoped editor
 * disposal must not leave the native toolbar factory pointing at that scope.
 */
export function bindNativeWorkbenchHoverDelegateFactory() {
  const root = StandaloneServices.get<Instantiation>(IInstantiationService);
  setHoverDelegateFactory((placement, instantHover) => root.createInstance(WorkbenchHoverDelegate, placement, { instantHover }, {}));
}

export type NativeMultiDiffVariant = "noCards" | "cards" | "noCardsNonCompact";
export function nativeMultiDiffVariantConfiguration(variant: NativeMultiDiffVariant) {
  return variant === "noCardsNonCompact" ? { classNames: ["multiDiffEditor-standard"], horizontalInsets: { left: 9, right: 9 }, headerHeight: 40, contentBottomPadding: 0, headerClickToCollapse: false }
    : variant === "cards" ? { classNames: ["multiDiffEditor-compact", "multiDiffEditor-card"], horizontalInsets: { left: 9, right: 9 }, headerHeight: 40, contentBottomPadding: 0, headerClickToCollapse: true }
    : { classNames: ["multiDiffEditor-compact"], horizontalInsets: { left: 0, right: 0 }, headerHeight: 32, contentBottomPadding: 8, headerClickToCollapse: true };
}
function addNativeBinaryPlaceholder(template: any, label: string, variant: NativeMultiDiffVariant, openDiffLabel: string) {
  const configuration = nativeMultiDiffVariantConfiguration(variant);
  template._headerHeight = configuration.headerHeight;
  template._outerEditorHeight = configuration.headerHeight + configuration.contentBottomPadding;
  template.contentHeight = derived(template, reader => template._collapsed.read(reader) ? configuration.headerHeight : template._editorContentHeight.read(reader) + template._outerEditorHeight);
  template.render = (range: any, width: number, scroll: number, viewport: any) => {
    const root = template._elements.root;
    root.style.visibility = "visible"; root.style.top = `${range.start}px`;
    root.style.height = `${range.length}px`; root.style.width = `${width}px`; root.style.position = "absolute";
    const maxDelta = range.length - template._headerHeight;
    const delta = Math.max(0, Math.min(viewport.start - range.start, maxDelta));
    template._elements.header.style.transform = `translateY(${delta}px)`;
    template.editor.layout({ width: width - configuration.horizontalInsets.left - configuration.horizontalInsets.right, height: range.length - template._outerEditorHeight });
    try { template._isSettingScrollTop = true; template._lastScrollTop = scroll; template.editor.getOriginalEditor().setScrollTop(scroll); }
    finally { template._isSettingScrollTop = false; }
    template._elements.header.classList.toggle("shadow", delta > 0 || scroll > 0);
    template._elements.header.classList.toggle("collapsed", delta === maxDelta);
  };
  const root = template._container.closest(".multiDiffEditor");
  if (root) root.classList.add(...configuration.classNames);
  template._register(autorun(reader => template._elements.root.classList.toggle("first-diff-entry", Boolean(template._viewModel.read(reader)?.isFirst.read(reader)))));
  for (const [type, active] of [["mouseenter", true], ["mouseleave", false]] as const) template._register(addDisposableListener(template._elements.header, type, () => template._elements.root.classList.toggle("header-hovered", active)));
  const headerFocus = template._register(trackFocus(template._elements.header));
  template._register(headerFocus.onDidFocus(() => { template._elements.root.classList.add("header-focused"); template._viewModel.get()?.setActive(undefined); }));
  template._register(headerFocus.onDidBlur(() => template._elements.root.classList.remove("header-focused")));

  const placeholder = document.createElement("div");
  placeholder.className = "binary-file-placeholder";
  placeholder.setAttribute("role", "group"); placeholder.setAttribute("aria-label", label); placeholder.tabIndex = 0;
  const content = document.createElement("div"); content.className = "binary-file-placeholder-content";
  const text = document.createElement("span"); text.textContent = label; content.append(text);
  const actions = document.createElement("div"); actions.className = "binary-file-placeholder-actions"; content.append(actions); placeholder.append(content);
  const openDiff = template._workbenchUIElementFactory.openDiffEditor;
  const button = openDiff ? template._register(new Button(actions, { ...defaultButtonStyles, secondary: true })) : undefined;
  if (button) {
    button.label = openDiffLabel;
    template._register(button.onDidClick(() => {
      const item = template._viewModel.get();
      if (item?.originalUri && item.modifiedUri) openDiff(item.originalUri, item.modifiedUri);
    }));
  }
  // Installed Button.focus delegates to element.focus; Monaco omits that alias.
  template.focusBinaryFilePlaceholder = () => button ? button.element.focus() : placeholder.focus();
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
    const item = template._viewModel.read(reader), hasAction = Boolean(item?.originalUri && item.modifiedUri && button);
    template._elements.editor.style.display = collapsed || binary ? "none" : "block";
    placeholder.style.display = !collapsed && binary ? "grid" : "none";
    placeholder.tabIndex = hasAction ? -1 : 0; actions.style.display = hasAction ? "" : "none";
    // Installed afn: binary content occupies 100px below the native header.
    if (binary && template._editorContentHeight.read(reader) !== 100) template._editorContentHeight.set(100, undefined);
  }));
}

type NativeMultiDiffOptions = { ratio?: NativeMultiDiffSplitRatio; sideBySide?: any; automatic?: any };
type VariantSource = NativeMultiDiffVariant | { get(): NativeMultiDiffVariant };
function wrapInstantiation(source: Instantiation, binaryLabel: string, variantSource: VariantSource, openDiffLabel: string, options: NativeMultiDiffOptions): Instantiation {
  return {
    createInstance: <T,>(constructor: new (...args: any[]) => T, ...args: unknown[]) => {
      const result = source.createInstance(constructor, ...args);
      bindNativeWorkbenchHoverDelegateFactory();
      if (constructor === DiffEditorItemTemplate) {
        const variant = typeof variantSource === "string" ? variantSource : variantSource.get();
        const template = result as any;
        addNativeBinaryPlaceholder(template, binaryLabel, variant, openDiffLabel);
        if (options.ratio) bindNativeMultiDiffTemplateRatio(template, options.ratio);
        if (options.sideBySide) {
          // Installed template's updateOptions merges _optionsOverride on every
          // data bind; recycling a template must retain the configured view.
          const updateOptions = template.editor.updateOptions.bind(template.editor);
          template.editor.updateOptions = (value: any) => updateOptions({ ...value, renderSideBySide: options.sideBySide.get(), useInlineViewWhenSpaceIsLimited: options.automatic?.get() ?? true, hideOriginalLineNumbers: variant !== "noCardsNonCompact" });
          template._register(autorun(reader => {
            options.sideBySide.read(reader); options.automatic?.read(reader);
            if (template._viewModel.read(reader)) template.editor.updateOptions({});
          }));
        }
      }
      // Installed Lwe's option branch, offset 2277660. Monaco's native layout
      // already reads this observable, but its option owner only exposes compact.
      if (constructor === DiffEditorOptions) {
        const options = result as unknown as { _options: { read(reader: unknown): { hideOriginalLineNumbers?: boolean } }; compactMode: { read(reader: unknown): boolean }; inlineViewHideOriginalLineNumbers: unknown };
        options.inlineViewHideOriginalLineNumbers = derived(options, reader => options._options.read(reader).hideOriginalLineNumbers || options.compactMode.read(reader));
      }
      return result;
    },
    createChild: (collection, store) => {
      const child = source.createChild(collection, store);
      const facade = wrapInstantiation(child, binaryLabel, variantSource, openDiffLabel, options);
      collection.set(IInstantiationService, facade);
      return facade;
    },
    invokeFunction: (callback, ...args) => source.invokeFunction(callback, ...args),
    dispose: () => { bindNativeWorkbenchHoverDelegateFactory(); source.dispose(); },
  };
}

export function nativeMultiDiffInstantiation(source: Instantiation, binaryLabel: string, variant: VariantSource = "noCards", openDiffLabel = "Open Diff", collection = new ServiceCollection(), options: NativeMultiDiffOptions = {}): Instantiation {
  bindNativeWorkbenchHoverDelegateFactory();
  const child = source.createChild(collection);
  const facade = wrapInstantiation(child, binaryLabel, variant, openDiffLabel, options);
  collection.set(IInstantiationService, facade);
  return facade;
}

interface NativeDiffEditor extends Monaco.editor.IStandaloneDiffEditor {
  getDiffComputationResult(): { changes2: Array<{ modified: { startLineNumber: number } }> } | null;
  revealFirstDiff(): void;
}
interface NativeItemTemplate { editor: NativeDiffEditor; focusBinaryFilePlaceholder(): void }
interface NativeViewItem { viewModel: NativeDocumentDiffItemViewModel; template: { get(): NativeItemTemplate | undefined } }
interface NativeWidgetNavigation {
  _viewItems: { get(): NativeViewItem[] };
  reveal(resource: { original?: Monaco.Uri; modified?: Monaco.Uri }): void;
  _goToFile(index: number, position: "first" | "last", focusEditor?: boolean): void;
}
/** Installed sfn.focus and _goToFile's binding focus owner, offset 13530118. */
export function focusNativeMultiDiffItem(widget: MultiDiffEditorWidget, item: NativeDocumentDiffItemViewModel) {
  const source = widget._widgetImpl.get() as NativeWidgetNavigation;
  const template = source._viewItems.get().find(entry => entry.viewModel === item)?.template.get();
  if (item.isBinary) template?.focusBinaryFilePlaceholder(); else template?.editor.focus();
}
export function bindNativeMultiDiffNavigation(widget: MultiDiffEditorWidget) {
  const source = widget._widgetImpl.get() as NativeWidgetNavigation;
  source._goToFile = (index, position, focusEditor = true) => {
    const item = source._viewItems.get()[index];
    if (item.viewModel.collapsed.get()) item.viewModel.collapsed.set(false, undefined);
    source.reveal({ original: item.viewModel.originalUri, modified: item.viewModel.modifiedUri });
    const editor = item.template.get()?.editor;
    if (editor?.getDiffComputationResult()?.changes2.length) {
      if (position === "first") editor.revealFirstDiff();
      else {
        const last = editor.getDiffComputationResult()!.changes2.at(-1)!;
        const modified = editor.getModifiedEditor(); modified.setPosition({ lineNumber: last.modified.startLineNumber, column: 1 }); modified.revealLineInCenter(last.modified.startLineNumber);
      }
    }
    if (focusEditor) focusNativeMultiDiffItem(widget, item.viewModel);
  };
}
