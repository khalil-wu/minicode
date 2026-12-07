/* Copyright (c) Microsoft Corporation. Licensed under the MIT License.
 * Installed SplitView removeView/moveView/isViewVisible/setViewVisible,
 * offset 2816074. Monaco 0.56 omits these public workbench methods.
 * Layout, sashes, sizing, scrolling and ViewItems remain the shipped implementation.
 */
import { SplitView, Sizing } from "monaco-editor/base/browser/ui/splitview/splitview.js";
interface NativeViewItem {
  visible: boolean; size: number; _cachedVisibleSize?: number;
  view: Parameters<SplitView["addView"]>[0];
  setVisible(visible: boolean): void; dispose(): void;
}
interface SplitViewInternals {
  state: number; viewItems: NativeViewItem[]; sashItems: Array<{ disposable: { dispose(): void } }>;
  distributeEmptySpace(index?: number): void; layoutViews(): void; saveProportions(): void;
  relayout(): void;
}
export class NativeMultiDiffSplitView extends SplitView {
  private get native() { return this as unknown as SplitViewInternals; }
  isViewVisible(index: number) {
    if (index < 0 || index >= this.native.viewItems.length) throw new Error("Index out of bounds");
    return this.native.viewItems[index].visible;
  }
  setViewVisible(index: number, visible: boolean) {
    if (index < 0 || index >= this.native.viewItems.length) throw new Error("Index out of bounds");
    this.native.viewItems[index].setVisible(visible);
    this.native.distributeEmptySpace(index); this.native.layoutViews(); this.native.saveProportions();
  }
  getViewCachedVisibleSize(index: number) {
    if (index < 0 || index >= this.native.viewItems.length) throw new Error("Index out of bounds");
    return this.native.viewItems[index]._cachedVisibleSize;
  }
  private removeNativeView(index: number) {
    const source = this.native;
    if (index < 0 || index >= source.viewItems.length) throw new Error("Index out of bounds");
    if (source.state !== 0) throw new Error("Cant modify splitview");
    source.state = 1;
    try {
      const item = source.viewItems.splice(index, 1)[0];
      if (source.viewItems.length >= 1) source.sashItems.splice(Math.max(index - 1, 0), 1)[0].disposable.dispose();
      source.relayout(); const view = item.view; item.dispose(); return view;
    } finally { source.state = 0; }
  }
  moveView(from: number, to: number) {
    if (this.native.state !== 0) throw new Error("Cant modify splitview");
    const cached = this.getViewCachedVisibleSize(from);
    const size = cached === undefined ? this.getViewSize(from) : Sizing.Invisible(cached);
    const view = this.removeNativeView(from); this.addView(view, size, to);
  }
}
