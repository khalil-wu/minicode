/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { defaultUrlTransform } from "react-markdown";
import { EditorView } from "@codemirror/view";
import { redoDepth, undoDepth } from "@codemirror/commands";
import { LiveMarkdownEditor, type MarkdownEditorSession } from "./LiveMarkdownEditor";
import type { EditorTextSurface } from "./editor-text-surface";

beforeAll(() => {
  const rect = new DOMRect(0, 0, 800, 24);
  Range.prototype.getBoundingClientRect = () => rect;
  Range.prototype.getClientRects = () => ({ 0: rect, length: 1, item: () => rect, [Symbol.iterator]: function* () { yield rect; } }) as DOMRectList;
  HTMLElement.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(cleanup);

function fixture(source = "alpha") {
  let editor: EditorTextSurface;
  let value = source;
  const onChange = vi.fn((next: string) => { value = next; });
  const props = {
    documentId: "indent-audit", sessions: new Map<string, MarkdownEditorSession>(), value: source, readOnly: false, textScale: 1,
    components: {}, urlTransform: defaultUrlTransform, resolveUrl: (url: string) => url, scopeId: "indent-audit", onChange,
    onMount: (handle: EditorTextSurface) => { editor = handle; },
  };
  return { props, onChange, editor: () => editor, value: () => value };
}
function native(container: HTMLElement) { return EditorView.findFromDOM(container.querySelector<HTMLElement>(".cm-editor")!)!; }
function tab(view: EditorView, shiftKey = false) {
  act(() => view.focus());
  fireEvent.keyDown(view.contentDOM, { key: "Tab", code: "Tab", keyCode: 9, shiftKey });
}
function command(editor: EditorTextSurface, id: "undo" | "redo") {
  act(() => { void editor.getAction!(id)!.run(); });
}

describe("real Markdown indentation preferences", () => {
  it.each([2, 4, 8])("inserts %i spaces with the existing Tab command and reverses them with Shift+Tab and Undo", (tabSize) => {
    const state = fixture();
    const { container } = render(<LiveMarkdownEditor {...state.props} tabSize={tabSize} insertSpaces />);
    const view = native(container);
    tab(view);
    const indented = `${" ".repeat(tabSize)}alpha`;
    expect(state.value()).toBe(indented);
    expect(view.contentDOM.style.tabSize).toBe(String(tabSize));
    command(state.editor(), "undo"); expect(state.value()).toBe("alpha");
    command(state.editor(), "redo"); expect(state.value()).toBe(indented);
    tab(view, true); expect(state.value()).toBe("alpha");
  });

  it.each([2, 4, 8])("inserts a real U+0009 tab and displays it at the configured %i columns", (tabSize) => {
    const state = fixture();
    const { container } = render(<LiveMarkdownEditor {...state.props} tabSize={tabSize} insertSpaces={false} />);
    const view = native(container);
    tab(view);
    expect(state.value()).toBe("\talpha");
    expect(view.state.sliceDoc().charCodeAt(0)).toBe(9);
    expect(view.contentDOM.style.tabSize).toBe(String(tabSize));
    command(state.editor(), "undo"); expect(state.value()).toBe("alpha");
    command(state.editor(), "redo"); expect(state.value()).toBe("\talpha");
    tab(view, true); expect(state.value()).toBe("alpha");
    command(state.editor(), "undo"); expect(state.value()).toBe("\talpha");
  });

  it("uses the application default of four spaces when preferences are omitted", () => {
    const state = fixture();
    const { container } = render(<LiveMarkdownEditor {...state.props} />);
    tab(native(container));
    expect(state.value()).toBe("    alpha");
  });

  it("updates an open view without changing its dirty document, selection or native history", () => {
    const source = "\talpha\nbeta";
    const state = fixture(source);
    const mounted = vi.fn(state.props.onMount);
    const rendered = render(<LiveMarkdownEditor {...state.props} onMount={mounted} tabSize={2} insertSpaces />);
    const view = native(rendered.container), editor = state.editor(), input = view.contentDOM;
    act(() => editor.executeEdits("draft", [{ range: { startLineNumber: 2, startColumn: 5, endLineNumber: 2, endColumn: 5 }, text: " draft" }]));
    const selection = { startLineNumber: 1, startColumn: 2, endLineNumber: 2, endColumn: 2 };
    act(() => editor.setSelection!(selection));
    const draft = state.value(), document = view.state.doc, history = [undoDepth(view.state), redoDepth(view.state)];
    rendered.rerender(<LiveMarkdownEditor {...state.props} value={draft} onMount={mounted} tabSize={8} insertSpaces={false} />);
    expect(native(rendered.container)).toBe(view);
    expect(state.editor()).toBe(editor); expect(view.contentDOM).toBe(input); expect(mounted).toHaveBeenCalledOnce();
    expect(view.state.doc).toBe(document); expect(view.state.sliceDoc()).toBe(draft);
    expect(view.contentDOM.style.tabSize).toBe("8");
    expect(editor.getSelection()).toEqual(selection);
    expect([undoDepth(view.state), redoDepth(view.state)]).toEqual(history);
    expect(state.onChange).toHaveBeenCalledExactlyOnceWith(draft);
    act(() => editor.setPosition!({ lineNumber: 2, column: 1 }));
    tab(view); expect(state.value()).toBe("\talpha\n\tbeta draft");
    command(editor, "undo"); expect(state.value()).toBe(draft);
    command(editor, "undo"); expect(state.value()).toBe(source);
  });

  it("restores each cached document's history and callbacks with the current indentation preferences", () => {
    const first = fixture();
    const a = render(<LiveMarkdownEditor {...first.props} tabSize={2} insertSpaces />);
    act(() => first.editor().executeEdits("draft", [{ range: { startLineNumber: 1, startColumn: 6, endLineNumber: 1, endColumn: 6 }, text: " draft" }]));
    const selection = { startLineNumber: 1, startColumn: 2, endLineNumber: 1, endColumn: 5 };
    act(() => first.editor().setSelection!(selection));
    native(a.container).scrollDOM.scrollTop = 123;
    const draft = first.value(), history = undoDepth(native(a.container).state);
    a.unmount();
    const second = fixture("beta");
    const b = render(<LiveMarkdownEditor {...second.props} documentId="indent-second" sessions={first.props.sessions} tabSize={8} insertSpaces={false} />);
    tab(native(b.container)); expect(second.value()).toBe("\tbeta"); b.unmount();
    const restored = render(<LiveMarkdownEditor {...first.props} value={draft} tabSize={8} insertSpaces={false} />);
    const view = native(restored.container);
    expect(view.state.sliceDoc()).toBe(draft); expect(first.editor().getSelection()).toEqual(selection);
    expect(view.scrollDOM.scrollTop).toBe(123); expect(undoDepth(view.state)).toBe(history);
    expect(view.contentDOM.style.tabSize).toBe("8"); expect(first.onChange).toHaveBeenCalledOnce();
    act(() => first.editor().setPosition!({ lineNumber: 1, column: 1 }));
    tab(view); expect(first.value()).toBe(`\t${draft}`);
    command(first.editor(), "undo"); expect(first.value()).toBe(draft);
    command(first.editor(), "undo"); expect(first.value()).toBe("alpha");
    expect(second.onChange).toHaveBeenCalledExactlyOnceWith("\tbeta");
  });

  it.each([
    { name: "nested list", source: "- outer\n  - inner", indented: "- outer\n      - inner" },
    { name: "fenced code", source: "```js\nconst value = 1;\n```", indented: "```js\n    const value = 1;\n```" },
  ])("keeps $name source intact while indenting and dedenting its selected line", ({ source, indented }) => {
    const state = fixture(source);
    const { container } = render(<LiveMarkdownEditor {...state.props} tabSize={4} insertSpaces />);
    act(() => state.editor().setPosition!({ lineNumber: 2, column: 1 }));
    const view = native(container);
    tab(view); expect(state.value()).toBe(indented);
    command(state.editor(), "undo"); expect(state.value()).toBe(source);
    command(state.editor(), "redo"); expect(state.value()).toBe(indented);
    tab(view, true); expect(state.value()).toBe(source);
  });

  it("keeps the read-only gate during preference updates", () => {
    const source = "\talpha\nbeta";
    const state = fixture(source);
    const rendered = render(<LiveMarkdownEditor {...state.props} readOnly tabSize={8} insertSpaces={false} />);
    const view = native(rendered.container);
    tab(view); tab(view, true);
    rendered.rerender(<LiveMarkdownEditor {...state.props} readOnly tabSize={2} insertSpaces />);
    expect(native(rendered.container)).toBe(view); expect(view.contentDOM.style.tabSize).toBe("2");
    tab(view); tab(view, true);
    expect(view.state.sliceDoc()).toBe(source); expect(state.onChange).not.toHaveBeenCalled();
    expect(view.contentDOM.getAttribute("aria-readonly")).toBe("true");
  });
});
