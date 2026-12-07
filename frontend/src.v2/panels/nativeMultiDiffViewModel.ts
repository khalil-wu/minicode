/* Copyright (c) Microsoft Corporation. Licensed under the MIT License.
 * Adapted from installed Workbench Q_e/E3t (offset 5264360) and UVt (241895).
 * Resolved text documents enter Monaco's shipped MultiDiff widget directly.
 * Monaco 0.56 names the stored height contentHeight instead of expandedContentHeight.
 */
import type * as Monaco from "monaco-editor";
import { observableValue } from "monaco-editor/base/common/observableInternal/observables/observableValue.js";
import { observableSignal } from "monaco-editor/base/common/observableInternal/observables/observableSignal.js";
import { derived } from "monaco-editor/base/common/observableInternal/observables/derived.js";
import { DiffEditorOptions } from "monaco-editor/editor/browser/widget/diffEditor/diffEditorOptions.js";
import { DiffEditorViewModel } from "monaco-editor/editor/browser/widget/diffEditor/diffEditorViewModel.js";
import { RefCounted } from "monaco-editor/editor/browser/widget/diffEditor/utils.js";

export interface NativeDiffDocument {
  original?: { uri: Monaco.Uri; textModel?: Monaco.editor.ITextModel };
  modified?: { uri: Monaco.Uri; textModel?: Monaco.editor.ITextModel };
  originalModel: Monaco.editor.ITextModel;
  modifiedModel: Monaco.editor.ITextModel;
  options: Monaco.editor.IStandaloneDiffEditorConstructionOptions & { hideOriginalLineNumbers?: boolean };
}
type Instantiation = { createInstance<T>(constructor: new (...args: any[]) => T, ...args: unknown[]): T };

function derivedWithWritableCache(owner: unknown, compute: (reader: any, previous: any) => unknown) {
  let value: unknown;
  const signal = observableSignal("derivedObservableWithWritableCache");
  const observable = derived(owner, reader => { signal.read(reader); value = compute(reader, value); return value; });
  return Object.assign(observable, { clearCache: (transaction: unknown) => { value = undefined; signal.trigger(transaction); },
    setCache: (next: unknown, transaction: unknown) => { value = next; signal.trigger(transaction); } });
}

export class NativeMultiDiffViewModel {
  readonly items = observableValue(this, []);
  readonly focusedDiffItem = derived(this, reader => this.items.read(reader).find((item: NativeDocumentDiffItemViewModel) => item.isFocused.read(reader)));
  readonly activeDiffItem = derivedWithWritableCache(this, (reader, previous) => this.focusedDiffItem.read(reader) ?? (previous && this.items.read(reader).includes(previous) ? previous : undefined));
  readonly isLoading = observableValue(this, false);
  readonly contextKeys = {};
  constructor(documents: NativeDiffDocument[], instantiation: Instantiation) {
    this.items.set(documents.map(document => new NativeDocumentDiffItemViewModel(document, this, instantiation)), undefined);
  }
  collapseAll() { for (const item of this.items.get() as NativeDocumentDiffItemViewModel[]) item.collapsed.set(true, undefined); }
  expandAll() { for (const item of this.items.get() as NativeDocumentDiffItemViewModel[]) item.collapsed.set(false, undefined); }
  dispose() { for (const item of this.items.get() as NativeDocumentDiffItemViewModel[]) item.dispose(); }
}

export class NativeDocumentDiffItemViewModel {
  readonly collapsed = observableValue(this, false);
  readonly lastTemplateData = observableValue(this, { contentHeight: 500, selections: undefined, splitViewRatio: undefined });
  readonly isActive = derived(this, reader => this.editor.activeDiffItem.read(reader) === this);
  readonly isFirst = derived(this, reader => this.editor.items.read(reader)[0] === this);
  private readonly focusedSource = observableValue(this, observableValue(this, false));
  readonly isFocused = derived(this, reader => this.focusedSource.read(reader).read(reader));
  readonly isAlive = observableValue(this, true);
  readonly diffEditorViewModelRef;
  constructor(readonly documentDiffItem: NativeDiffDocument, private editor: NativeMultiDiffViewModel, instantiation: Instantiation) {
    const options = instantiation.createInstance(DiffEditorOptions, { ...documentDiffItem.options, hideUnchangedRegions: { enabled: true } });
    const viewModel = instantiation.createInstance(DiffEditorViewModel, { original: documentDiffItem.originalModel, modified: documentDiffItem.modifiedModel }, options);
    this.diffEditorViewModelRef = RefCounted.create(viewModel, this);
  }
  get originalUri() { return this.documentDiffItem.original?.uri; }
  get modifiedUri() { return this.documentDiffItem.modified?.uri; }
  get isBinary() { return this.documentDiffItem.original !== undefined && this.documentDiffItem.original.textModel === undefined || this.documentDiffItem.modified !== undefined && this.documentDiffItem.modified.textModel === undefined; }
  setActive(transaction: unknown) { this.editor.activeDiffItem.setCache(this, transaction); }
  setIsFocused(source: unknown, transaction: unknown) { this.focusedSource.set(source, transaction); }
  getKey() { return JSON.stringify([this.originalUri?.toString(), this.modifiedUri?.toString()]); }
  dispose() { this.isAlive.set(false, undefined); this.diffEditorViewModelRef.dispose(); }
}
