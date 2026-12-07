/* Copyright (c) Microsoft Corporation. Licensed under the MIT License.
 * Installed NPe._replaceWidgetImpl/setVariant, offsets 13535400–13537200. Reuse Monaco's
 * native implementation and restore its document state when changing variant.
 */
import { MultiDiffEditorWidget } from "monaco-editor/editor/browser/widget/multiDiffEditor/multiDiffEditorWidget.js";
import { MultiDiffEditorWidgetImpl } from "monaco-editor/editor/browser/widget/multiDiffEditor/multiDiffEditorWidgetImpl.js";
import { observableValue } from "monaco-editor/base/common/observableInternal/observables/observableValue.js";
import { transaction } from "monaco-editor/base/common/observableInternal/transaction.js";
import { bindNativeMultiDiffNavigation, nativeMultiDiffVariantConfiguration, type NativeMultiDiffVariant } from "./nativeMultiDiffInstantiation";
import { bindNativeMultiDiffWidgetRatio, type NativeMultiDiffSplitRatio } from "./nativeMultiDiffSplitRatio";

export class NativeConfiguredMultiDiffWidget extends MultiDiffEditorWidget {
  private variant: NativeMultiDiffVariant;
  constructor(private element: HTMLElement, private factory: any, private instantiation: any, variant: NativeMultiDiffVariant, private ratio: NativeMultiDiffSplitRatio) {
    super(element, factory, instantiation);
    this.variant = variant;
    this._widgetImpl = observableValue(this, this._widgetImpl.get());
    (this as any)._register({ dispose: () => this._widgetImpl.get().dispose() });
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
    this._viewModel.set(undefined, undefined); old.dispose();
    this.factory.headerClickToCollapse = nativeMultiDiffVariantConfiguration(variant).headerClickToCollapse;
    const current = this.instantiation.createInstance(MultiDiffEditorWidgetImpl, this.element, this._dimension, this._viewModel, this.factory);
    current._lastDocStates = state.docStates;
    this._widgetImpl.set(current, undefined);
    bindNativeMultiDiffNavigation(this); bindNativeMultiDiffWidgetRatio(this, this.ratio);
    transaction(tx => { if (active) model?.activeDiffItem.setCache(active, tx); this._viewModel.set(model, tx); });
    current._scrollableElement.setScrollPosition(state.scroll);
    const restored = current.activeControl.get();
    if (focus === "original") restored?.getOriginalEditor().focus(); else if (focus === "modified") restored?.getModifiedEditor().focus();
  }
}
