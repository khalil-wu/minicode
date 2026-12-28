/* Copyright (c) Microsoft Corporation. Licensed under the MIT License.
 * Installed eAi/DPe/LPe/cfn splitViewRatio owner and transfer, offsets
 * 2269319, 134941xx, 135160xx, 135210xx and 135349xx.
 * Keep Monaco's native SashLayout; expose the omitted public source methods.
 */
import { Emitter } from "monaco-editor/base/common/event.js";
import { observableValue } from "monaco-editor/base/common/observableInternal/observables/observableValue.js";
import { autorun } from "monaco-editor/base/common/observableInternal/reactions/autorun.js";
import { transaction } from "monaco-editor/base/common/observableInternal/transaction.js";
import type { NativeMultiDiffViewModel, NativeDocumentDiffItemViewModel } from "./native-multi-diff-view-model";

export function createNativeMultiDiffSplitRatio(enabled: any) { return { enabled, ratio: observableValue(enabled, undefined) }; }
export type NativeMultiDiffSplitRatio = ReturnType<typeof createNativeMultiDiffSplitRatio>;

export function bindNativeMultiDiffTemplateRatio(template: any, sync: NativeMultiDiffSplitRatio) {
  const editor = template.editor, sash = editor._sashLayout;
  const resize = template._register(new Emitter<void>());
  editor.getSplitViewRatio = () => sash._sashRatio.get();
  editor.setSplitViewRatio = (value: number | undefined, tx: unknown) => sash._sashRatio.set(value, tx);
  editor.onDidResizeSplitView = resize.event;
  // Source SashLayout emits only for a user change/reset, never for ratio sync.
  const setLeft = sash.sashLeft.set.bind(sash.sashLeft), reset = sash.resetSash.bind(sash);
  sash.sashLeft.set = (value: number, tx: unknown) => { setLeft(value, tx); resize.fire(); };
  sash.resetSash = () => { reset(); resize.fire(); };
  template._register(editor.onDidResizeSplitView(() => { if (template._viewModel.get()) sync.ratio.set(editor.getSplitViewRatio(), undefined); }));
  template._register(autorun(reader => {
    if (template._viewModel.read(reader) && sync.enabled.read(reader)) editor.setSplitViewRatio(sync.ratio.read(reader), undefined);
  }));
  const setData = template.setData.bind(template);
  template.setData = (data: any) => transaction(tx => { setData(data); editor.setSplitViewRatio(data?.viewModel.lastTemplateData.get().splitViewRatio, tx); });
}

export function bindNativeMultiDiffWidgetRatio(widget: any, sync: NativeMultiDiffSplitRatio) {
  const source = widget._widgetImpl.get(), adapted = new WeakSet<object>();
  source._register(autorun(reader => {
    for (const item of source._viewItems.read(reader)) {
      if (adapted.has(item)) continue;
      adapted.add(item);
      item._updateTemplateData = (tx: unknown) => {
        const template = item._templateRef.get()?.object;
        if (template) item.viewModel.lastTemplateData.set({ contentHeight: template.contentHeight.get(), selections: template.editor.getSelections() ?? undefined, splitViewRatio: template.editor.getSplitViewRatio() }, tx);
      };
    }
  }));
  let previous = new Set<NativeDocumentDiffItemViewModel>();
  source._register(autorun(reader => {
    const viewModel = widget._viewModel.read(reader) as NativeMultiDiffViewModel | undefined;
    const current = new Set<NativeDocumentDiffItemViewModel>(sync.enabled.read(reader) ? viewModel?.items.read(reader) : undefined);
    const removed = [...previous].filter(item => !current.has(item) && item.isAlive.read(undefined));
    previous = current;
    if (!removed.length) return;
    const ratio = sync.ratio.read(undefined);
    transaction(tx => { for (const item of removed) { const data = item.lastTemplateData.read(undefined); if (data.splitViewRatio !== ratio) item.lastTemplateData.set({ ...data, splitViewRatio: ratio }, tx); } });
  }));
}
