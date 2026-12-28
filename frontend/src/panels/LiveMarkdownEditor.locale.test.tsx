/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { defaultUrlTransform } from "react-markdown";
import { EditorView } from "@codemirror/view";
import { redoDepth, undoDepth } from "@codemirror/commands";
import { getSearchQuery } from "@codemirror/search";
import { LiveMarkdownEditor, type MarkdownEditorSession } from "./LiveMarkdownEditor";
import type { EditorTextSurface } from "./editor-text-surface";
import { LanguageProvider, type Locale } from "../i18n";

beforeAll(() => {
  const rect = new DOMRect(0, 0, 800, 24);
  Range.prototype.getBoundingClientRect = () => rect;
  Range.prototype.getClientRects = () => ({ 0: rect, length: 1, item: () => rect, [Symbol.iterator]: function* () { yield rect; } }) as DOMRectList;
  HTMLElement.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(cleanup);

function fixture(source = "needle one\nneedle two") {
  let editor: EditorTextSurface;
  let value = source;
  const onChange = vi.fn((next: string) => { value = next; });
  const props = {
    documentId: "locale-audit", sessions: new Map<string, MarkdownEditorSession>(), value: source, readOnly: false, textScale: 1,
    components: {}, urlTransform: defaultUrlTransform, resolveUrl: (url: string) => url, scopeId: "locale-audit", onChange,
    onMount: (handle: EditorTextSurface) => { editor = handle; },
  };
  return { props, onChange, editor: () => editor, value: () => value };
}
function native(container: HTMLElement) { return EditorView.findFromDOM(container.querySelector<HTMLElement>(".cm-editor")!)!; }
function input(container: HTMLElement, name: string) { return container.querySelector<HTMLInputElement>(`.cm-search input[name="${name}"]`)!; }
function find(editor: EditorTextSurface) { act(() => { void editor.getAction!("actions.find")!.run(); void editor.getAction!("editor.action.startFindReplaceAction")?.run(); }); }
const labels = {
  "zh-CN": { search: "查找", replace: "替换", next: "下一个匹配项", prev: "上一个匹配项", select: "选择所有匹配项", case: "区分大小写", re: "正则表达式", word: "全词匹配", replaceAll: "全部替换", close: "关闭搜索" },
  "en-US": { search: "Find", replace: "Replace", next: "Next match", prev: "Previous match", select: "Select all matches", case: "Match case", re: "Regular expression", word: "Match whole word", replaceAll: "Replace all", close: "Close search" },
};
function expectLabels(container: HTMLElement, locale: Locale, readOnly = false) {
  const panel = container.querySelector<HTMLElement>(".cm-search")!, text = labels[locale];
  expect(panel).toBeTruthy();
  const view = native(container);
  expect(view.state.phrase("current match")).toBe(locale === "zh-CN" ? "当前匹配项" : "current match");
  expect(view.state.phrase("on line")).toBe(locale === "zh-CN" ? "所在行" : "on line");
  expect(view.state.phrase("replaced $ matches", 3)).toBe(locale === "zh-CN" ? "已替换 3 个匹配项" : "replaced 3 matches");
  const controls = within(panel);
  expect(controls.getByRole("textbox", { name: text.search })).toBe(input(container, "search"));
  expect(input(container, "search").placeholder).toBe(text.search);
  for (const name of ["next", "prev", "select", "close"] as const) {
    expect(controls.getByRole("button", { name: text[name] })).toBe(panel.querySelector(`button[name="${name}"]`));
  }
  for (const name of ["case", "re", "word"] as const) {
    expect(controls.getByRole("checkbox", { name: text[name] })).toBe(input(container, name));
  }
  if (readOnly) {
    expect(input(container, "replace")).toBeNull();
    expect(panel.querySelector('button[name="replace"],button[name="replaceAll"]')).toBeNull();
  } else {
    expect(controls.getByRole("textbox", { name: text.replace })).toBe(input(container, "replace"));
    expect(input(container, "replace").placeholder).toBe(text.replace);
    expect(controls.getByRole("button", { name: text.replace })).toBe(panel.querySelector('button[name="replace"]'));
    expect(controls.getByRole("button", { name: text.replaceAll })).toBe(panel.querySelector('button[name="replaceAll"]'));
  }
}

describe("application locale in the real CodeMirror search panel", () => {
  it.each(["zh-CN", "en-US"] as const)("localizes every default search control in %s", async (locale) => {
    const state = fixture();
    const { container } = render(<LanguageProvider locale={locale}><LiveMarkdownEditor {...state.props} /></LanguageProvider>);
    find(state.editor());
    await waitFor(() => expectLabels(container, locale));
    expect(native(container).state.sliceDoc()).toBe(state.props.value);
    expect(state.onChange).not.toHaveBeenCalled();
  });

  it("updates an open panel both ways while keeping its actual inputs, query flags, focus, dirty source, selection and Undo", async () => {
    const state = fixture(), mounted = vi.fn(state.props.onMount);
    const rendered = render(<LanguageProvider locale="en-US"><LiveMarkdownEditor {...state.props} onMount={mounted} /></LanguageProvider>);
    const view = native(rendered.container), editor = state.editor();
    act(() => editor.executeEdits("draft", [{ range: { startLineNumber: 2, startColumn: 11, endLineNumber: 2, endColumn: 11 }, text: " draft" }]));
    find(editor);
    fireEvent.change(input(rendered.container, "search"), { target: { value: "(needle)" } });
    fireEvent.change(input(rendered.container, "replace"), { target: { value: "$1 replacement" } });
    for (const name of ["case", "re", "word"]) fireEvent.click(input(rendered.container, name));
    const selection = { startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 7 };
    act(() => editor.setSelection!(selection));
    const fields = ["search", "replace", "case", "re", "word"].map(name => input(rendered.container, name));
    fields[1].focus(); fields[1].setSelectionRange(2, 6, "forward");
    const panel = rendered.container.querySelector(".cm-search"), query = getSearchQuery(view.state), sourceDoc = view.state.doc;
    const history = [undoDepth(view.state), redoDepth(view.state)], draft = state.value();
    for (const locale of ["zh-CN", "en-US"] as const) {
      rendered.rerender(<LanguageProvider locale={locale}><LiveMarkdownEditor {...state.props} value={draft} onMount={mounted} /></LanguageProvider>);
      await waitFor(() => expectLabels(rendered.container, locale));
      expect(native(rendered.container)).toBe(view); expect(state.editor()).toBe(editor); expect(mounted).toHaveBeenCalledOnce();
      expect(rendered.container.querySelector(".cm-search")).toBe(panel);
      expect(["search", "replace", "case", "re", "word"].map(name => input(rendered.container, name))).toEqual(fields);
      expect(getSearchQuery(view.state).eq(query)).toBe(true);
      expect(getSearchQuery(view.state)).toMatchObject({ search: "(needle)", replace: "$1 replacement", caseSensitive: true, regexp: true, wholeWord: true });
      expect(document.activeElement).toBe(fields[1]);
      expect([fields[1].selectionStart, fields[1].selectionEnd, fields[1].selectionDirection]).toEqual([2, 6, "forward"]);
      expect(view.state.doc).toBe(sourceDoc); expect(view.state.sliceDoc()).toBe(draft); expect(editor.getSelection()).toEqual(selection);
      expect([undoDepth(view.state), redoDepth(view.state)]).toEqual(history);
      expect(state.onChange).toHaveBeenCalledExactlyOnceWith(draft);
    }
    act(() => { void editor.getAction!("undo")!.run(); }); expect(state.value()).toBe(state.props.value);
    act(() => { void editor.getAction!("redo")!.run(); }); expect(state.value()).toBe(draft);
  });

  it("preserves text being typed before the panel commits it when the language changes", async () => {
    const state = fixture();
    const rendered = render(<LanguageProvider locale="en-US"><LiveMarkdownEditor {...state.props} /></LanguageProvider>);
    find(state.editor());
    fireEvent.change(input(rendered.container, "search"), { target: { value: "needle" } });
    const search = input(rendered.container, "search"), replace = input(rendered.container, "replace"), query = getSearchQuery(native(rendered.container).state);
    fireEvent.input(search, { target: { value: "needle pending" } });
    fireEvent.input(replace, { target: { value: "replacement pending" } });
    search.focus(); search.setSelectionRange(3, 7);
    rendered.rerender(<LanguageProvider locale="zh-CN"><LiveMarkdownEditor {...state.props} /></LanguageProvider>);
    await waitFor(() => expectLabels(rendered.container, "zh-CN"));
    expect(input(rendered.container, "search")).toBe(search); expect(input(rendered.container, "replace")).toBe(replace);
    expect([search.value, replace.value]).toEqual(["needle pending", "replacement pending"]);
    expect(getSearchQuery(native(rendered.container).state).eq(query)).toBe(true);
    expect(document.activeElement).toBe(search); expect([search.selectionStart, search.selectionEnd]).toEqual([3, 7]);
    expect(state.onChange).not.toHaveBeenCalled();
  });

  it("refreshes a cached panel to the current locale and preferences without crossing document state or callbacks", async () => {
    const first = fixture();
    const a = render(<LanguageProvider locale="zh-CN"><LiveMarkdownEditor {...first.props} tabSize={2} insertSpaces /></LanguageProvider>);
    act(() => first.editor().executeEdits("draft", [{ range: { startLineNumber: 2, startColumn: 11, endLineNumber: 2, endColumn: 11 }, text: " draft" }]));
    find(first.editor());
    fireEvent.change(input(a.container, "search"), { target: { value: "(needle)" } });
    fireEvent.change(input(a.container, "replace"), { target: { value: "$1 replacement" } });
    for (const name of ["case", "re", "word"]) fireEvent.click(input(a.container, name));
    const selection = { startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 7 };
    act(() => first.editor().setSelection!(selection));
    const draft = first.value(), query = getSearchQuery(native(a.container).state), history = undoDepth(native(a.container).state);
    a.unmount();
    const second = fixture("other buffer");
    const b = render(<LanguageProvider locale="en-US"><LiveMarkdownEditor {...second.props} documentId="locale-second" sessions={first.props.sessions} tabSize={8} insertSpaces={false} /></LanguageProvider>);
    find(second.editor()); await waitFor(() => expectLabels(b.container, "en-US"));
    expect(input(b.container, "search").value).toBe(""); expect(native(b.container).state.sliceDoc()).toBe("other buffer"); b.unmount();
    const restored = render(<LanguageProvider locale="en-US"><LiveMarkdownEditor {...first.props} value={draft} tabSize={8} insertSpaces={false} /></LanguageProvider>);
    await waitFor(() => expectLabels(restored.container, "en-US"));
    const view = native(restored.container);
    expect(getSearchQuery(view.state).eq(query)).toBe(true); expect(input(restored.container, "replace").value).toBe("$1 replacement");
    expect(["case", "re", "word"].map(name => input(restored.container, name).checked)).toEqual([true, true, true]);
    expect(view.state.sliceDoc()).toBe(draft); expect(first.editor().getSelection()).toEqual(selection);
    expect(undoDepth(view.state)).toBe(history); expect(view.contentDOM.style.tabSize).toBe("8");
    expect(first.onChange).toHaveBeenCalledExactlyOnceWith(draft); expect(second.onChange).not.toHaveBeenCalled();
    act(() => { void first.editor().getAction!("undo")!.run(); }); expect(first.value()).toBe(first.props.value);
    act(() => { void first.editor().getAction!("redo")!.run(); }); expect(first.value()).toBe(draft);
  });

  it("localizes the read-only find controls while keeping replacement unavailable", async () => {
    const state = fixture();
    const rendered = render(<LanguageProvider locale="zh-CN"><LiveMarkdownEditor {...state.props} readOnly /></LanguageProvider>);
    find(state.editor()); await waitFor(() => expectLabels(rendered.container, "zh-CN", true));
    rendered.rerender(<LanguageProvider locale="en-US"><LiveMarkdownEditor {...state.props} readOnly /></LanguageProvider>);
    await waitFor(() => expectLabels(rendered.container, "en-US", true));
    expect(state.editor().getAction!("editor.action.startFindReplaceAction")).toBeNull();
    expect(native(rendered.container).state.sliceDoc()).toBe(state.props.value); expect(state.onChange).not.toHaveBeenCalled();
  });
});
