/* Copyright (c) Microsoft Corporation. Licensed under the MIT License.
 * Installed NPe constructor/_replaceWidgetImpl/setVariant, offsets
 * 13535090–13537004. MutableDisposable is the sole implementation owner;
 * Monaco's older MultiDiffEditorWidget also owns its initial derived instance.
 * Reuse the native implementation and restore document state on variant changes.
 */
import { Disposable, MutableDisposable } from "monaco-editor/base/common/lifecycle.js";
import { MultiDiffEditorWidgetImpl } from "monaco-editor/editor/browser/widget/multiDiffEditor/multiDiffEditorWidgetImpl.js";
import { observableValue } from "monaco-editor/base/common/observableInternal/observables/observableValue.js";
import { transaction } from "monaco-editor/base/common/observableInternal/transaction.js";
import { bindNativeMultiDiffNavigation, nativeMultiDiffVariantConfiguration, type NativeMultiDiffVariant } from "./native-multi-diff-instantiation";
import { bindNativeMultiDiffWidgetRatio, type NativeMultiDiffSplitRatio } from "./native-multi-diff-split-ratio";

export class NativeConfiguredMultiDiffWidget extends Disposable {
  readonly _dimension = observableValue(this, undefined);
  readonly _viewModel = observableValue(this, undefined);
  readonly _widgetImpl;
  private readonly implementation = this._register(new MutableDisposable<any>());
  private variant: NativeMultiDiffVariant;
  constructor(private element: HTMLElement, private factory: any, private instantiation: any, variant: NativeMultiDiffVariant, private ratio: NativeMultiDiffSplitRatio) {
    super();
    this.variant = variant;
    const current = this.instantiation.createInstance(MultiDiffEditorWidgetImpl, this.element, this._dimension, this._viewModel, this.factory);
    this.implementation.value = current;
    this._widgetImpl = observableValue(this, current);
    bindNativeMultiDiffNavigation(this); bindNativeMultiDiffWidgetRatio(this, ratio);
  }
  setVariant(variant: NativeMultiDiffVariant) {
    if (this.variant === variant) return;
    this.variant = variant;
    const old = this._widgetImpl.get(), model = this._viewModel.get();
    const active = model?.activeDiffItem.get(), control = old.activeControl.get();
    const focus = control?.getOriginalEditor().hasTextFocus() ? "original" : control?.getModifiedEditor().hasTextFocus() ? "modified" : undefined;
    const state = { scroll: { scrollTop: old.scrollTop.get(), scrollLeft: old.scrollLeft.get() }, docStates: Object.fromEntries(old._viewItems.get().map((item: any) => {
      item._updateTemplateData(undefined);
      return [item.getKey(), { collapsed: item.viewModel.collapsed.get(), selections: item.viewModel.lastTemplateData.get().selections }];
    })) };
    this._viewModel.set(undefined, undefined); this.implementation.clear();
    this.factory.headerClickToCollapse = nativeMultiDiffVariantConfiguration(variant).headerClickToCollapse;
    const current = this.instantiation.createInstance(MultiDiffEditorWidgetImpl, this.element, this._dimension, this._viewModel, this.factory);
    this.implementation.value = current;
    current._lastDocStates = state.docStates;
    this._widgetImpl.set(current, undefined);
    bindNativeMultiDiffNavigation(this); bindNativeMultiDiffWidgetRatio(this, this.ratio);
    transaction(tx => { if (active) model?.activeDiffItem.setCache(active, tx); this._viewModel.set(model, tx); });
    current._scrollableElement.setScrollPosition(state.scroll);
    const restored = current.activeControl.get();
    if (focus === "original") restored?.getOriginalEditor().focus(); else if (focus === "modified") restored?.getModifiedEditor().focus();
  }
}
