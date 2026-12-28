// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { observableValue } from "monaco-editor/base/common/observableInternal/observables/observableValue.js";
import { NativeConfiguredMultiDiffWidget } from "./native-configured-multi-diff-widget";

const fixture = vi.hoisted(() => ({ implementations: [] as any[] }));
vi.mock("./native-multi-diff-instantiation", () => ({
  bindNativeMultiDiffNavigation: vi.fn(),
  nativeMultiDiffVariantConfiguration: (variant: string) => ({ headerClickToCollapse: variant !== "noCardsNonCompact" }),
}));
vi.mock("./native-multi-diff-split-ratio", () => ({ bindNativeMultiDiffWidgetRatio: vi.fn() }));
vi.mock("monaco-editor/editor/browser/widget/multiDiffEditor/multiDiffEditorWidgetImpl.js", () => ({
  MultiDiffEditorWidgetImpl: class {
    dispose = vi.fn();
    original = { hasTextFocus: () => true, focus: vi.fn() };
    modified = { hasTextFocus: () => false, focus: vi.fn() };
    activeControl = { get: () => ({ getOriginalEditor: () => this.original, getModifiedEditor: () => this.modified }) };
    scrollTop = { get: () => 180 };
    scrollLeft = { get: () => 12 };
    _scrollableElement = { setScrollPosition: vi.fn() };
    _viewItems = { get: () => [{
      _updateTemplateData: vi.fn(), getKey: () => "tracked.ts",
      viewModel: { collapsed: { get: () => false }, lastTemplateData: { get: () => ({ selections: [{ lineNumber: 3, column: 7 }] }) } },
    }] };
    _lastDocStates: unknown;
    constructor() { fixture.implementations.push(this); }
  },
}));

const widgets: NativeConfiguredMultiDiffWidget[] = [];
function createWidget() {
  const factory = { headerClickToCollapse: true };
  const instantiation = { createInstance: (Constructor: new (...args: any[]) => any, ...args: any[]) => new Constructor(...args) };
  const ratio = { enabled: observableValue("enabled", true), ratio: observableValue("ratio", undefined) };
  const widget = new NativeConfiguredMultiDiffWidget(document.createElement("div"), factory, instantiation, "noCards", ratio);
  widgets.push(widget);
  return { widget, factory };
}
afterEach(() => { widgets.splice(0).forEach(widget => widget.dispose()); fixture.implementations.length = 0; });

describe("native MultiDiff implementation lifetime", () => {
  it("disposes the initial implementation once when its owner closes", () => {
    const { widget } = createWidget();
    expect(fixture.implementations).toHaveLength(1);
    const initial = fixture.implementations[0];
    widget.dispose(); widget.dispose();
    expect(initial.dispose).toHaveBeenCalledOnce();
  });

  it("retires each replaced implementation once and transfers document state and focus", () => {
    const { widget, factory } = createWidget();
    const active = {}, model = { activeDiffItem: { get: () => active, setCache: vi.fn() } };
    widget._viewModel.set(model, undefined);
    widget.setVariant("cards");
    expect(fixture.implementations).toHaveLength(2);
    const [initial, cards] = fixture.implementations;
    expect(initial.dispose).toHaveBeenCalledOnce();
    expect(cards._lastDocStates).toEqual({ "tracked.ts": { collapsed: false, selections: [{ lineNumber: 3, column: 7 }] } });
    expect(cards._scrollableElement.setScrollPosition).toHaveBeenCalledWith({ scrollTop: 180, scrollLeft: 12 });
    expect(cards.original.focus).toHaveBeenCalledOnce();
    expect(widget._viewModel.get()).toBe(model);
    expect(model.activeDiffItem.setCache).toHaveBeenCalledWith(active, expect.anything());
    widget.setVariant("noCardsNonCompact");
    expect(factory.headerClickToCollapse).toBe(false);
    expect(cards.dispose).toHaveBeenCalledOnce();
    const last = fixture.implementations[2];
    widget.dispose();
    expect(initial.dispose).toHaveBeenCalledOnce();
    expect(cards.dispose).toHaveBeenCalledOnce();
    expect(last.dispose).toHaveBeenCalledOnce();
  });
});
