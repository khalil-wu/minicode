/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { defaultUrlTransform } from "react-markdown";
import { EditorView } from "@codemirror/view";
import { getSearchQuery } from "@codemirror/search";
import { LiveMarkdownEditor, type MarkdownEditorSession } from "./LiveMarkdownEditor";
import type { EditorTextSurface } from "./editor-text-surface";
import { LanguageProvider } from "../i18n";

beforeAll(() => {
  const rect = new DOMRect(0, 0, 800, 24);
  Range.prototype.getBoundingClientRect = () => rect;
  Range.prototype.getClientRects = () => ({ 0: rect, length: 1, item: () => rect, [Symbol.iterator]: function* () { yield rect; } }) as DOMRectList;
  HTMLElement.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(cleanup);

function fixture(source = "needle one\nneedle two\nneedle three") {
  let editor: EditorTextSurface;
  let value = source;
  const onChange = vi.fn((next: string) => { value = next; });
  const props = {
    documentId: "find-audit", sessions: new Map<string, MarkdownEditorSession>(), value: source, readOnly: false, textScale: 1,
    components: {}, urlTransform: defaultUrlTransform, resolveUrl: (url: string) => url, scopeId: "find-audit", onChange,
    onMount: (handle: EditorTextSurface) => { editor = handle; },
  };
  return { props, onChange, editor: () => editor, value: () => value };
}
function native(container: HTMLElement) { return EditorView.findFromDOM(container.querySelector<HTMLElement>(".cm-editor")!)!; }
function input(container: HTMLElement, name: string) { return container.querySelector<HTMLInputElement>(`.cm-search input[name="${name}"]`)!; }
function run(editor: EditorTextSurface, id: string) {
  const action = editor.getAction!(id);
  expect(action, `real Markdown adapter action ${id}`).toBeTruthy();
  act(() => { void action!.run(); });
}
function query(container: HTMLElement, value: string) { fireEvent.change(input(container, "search"), { target: { value } }); }
async function count(container: HTMLElement, text: string) {
  await waitFor(() => expect(container.querySelector<HTMLElement>(".live-md-find-results")?.textContent).toBe(text));
}
const selection = (line: number) => ({ startLineNumber: line, startColumn: 1, endLineNumber: line, endColumn: 7 });

describe("real Markdown find adapter and default CodeMirror search panel", () => {
  it("navigates application action IDs through the current unsaved buffer, including wrap and reverse", () => {
    const state = fixture("disk");
    const { container } = render(<LiveMarkdownEditor {...state.props} />);
    const editor = state.editor();
    act(() => editor.executeEdits("unsaved", [{ range: { startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 5 }, text: "needle one\nneedle two\nneedle three" }]));
    const draft = native(container).state.sliceDoc();
    run(editor, "actions.find"); query(container, "needle");
    for (const line of [1, 2, 3, 1]) {
      run(editor, "editor.action.nextMatchFindAction"); expect(editor.getSelection()).toEqual(selection(line));
    }
    run(editor, "editor.action.previousMatchFindAction"); expect(editor.getSelection()).toEqual(selection(3));
    run(editor, "editor.action.previousMatchFindAction"); expect(editor.getSelection()).toEqual(selection(2));
    run(editor, "editor.action.nextMatchFindAction"); expect(editor.getSelection()).toEqual(selection(3));
    expect(native(container).state.sliceDoc()).toBe(draft);
    expect(state.onChange).toHaveBeenCalledExactlyOnceWith(draft);
  });

  it.each(["editor.action.nextMatchFindAction", "editor.action.previousMatchFindAction"])("opens the existing query input for %s when there is no valid query", (id) => {
    const state = fixture(); const { container } = render(<LiveMarkdownEditor {...state.props} />);
    run(state.editor(), id);
    expect(input(container, "search")).toBeTruthy();
    expect(getSearchQuery(native(container).state).search).toBe("");
    expect(state.onChange).not.toHaveBeenCalled();
  });

  it("keeps the visible current/total feedback in sync with real panel buttons and application navigation", async () => {
    const state = fixture(); const { container } = render(<LiveMarkdownEditor {...state.props} />);
    run(state.editor(), "actions.find"); query(container, "needle");
    await count(container, "?/3");
    fireEvent.click(container.querySelector<HTMLButtonElement>('.cm-search button[name="next"]')!);
    expect(state.editor().getSelection()).toEqual(selection(1)); await count(container, "1/3");
    run(state.editor(), "editor.action.nextMatchFindAction"); await count(container, "2/3");
    run(state.editor(), "editor.action.previousMatchFindAction"); await count(container, "1/3");
    fireEvent.click(container.querySelector<HTMLButtonElement>('.cm-search button[name="prev"]')!);
    expect(state.editor().getSelection()).toEqual(selection(3)); await count(container, "3/3");
    expect(state.onChange).not.toHaveBeenCalled();
  });

  it("announces a nonempty zero-match query and disables navigation without moving the selection", async () => {
    const state = fixture(); const { container } = render(<LiveMarkdownEditor {...state.props} />);
    run(state.editor(), "actions.find"); query(container, "needle");
    fireEvent.click(container.querySelector<HTMLButtonElement>('.cm-search button[name="next"]')!);
    const before = state.editor().getSelection();
    query(container, "missing-audit-token"); await count(container, "没有匹配项。");
    const feedback = container.querySelector<HTMLElement>(".live-md-find-results")!;
    expect(feedback.getAttribute("role")).toBe("status"); expect(feedback.getAttribute("aria-live")).toBe("polite");
    expect(input(container, "search").getAttribute("aria-describedby")?.split(/\s+/)).toContain(feedback.id);
    for (const name of ["next", "prev"]) {
      const button = container.querySelector<HTMLButtonElement>(`.cm-search button[name="${name}"]`)!;
      expect(button.disabled).toBe(true); fireEvent.click(button);
    }
    fireEvent.keyDown(input(container, "search"), { key: "Enter", code: "Enter", keyCode: 13 });
    fireEvent.keyDown(input(container, "search"), { key: "F3", code: "F3", keyCode: 114 });
    run(state.editor(), "editor.action.nextMatchFindAction");
    expect(state.editor().getSelection()).toEqual(before); expect(state.onChange).not.toHaveBeenCalled();
  });

  it("clears stale counts and match feedback when the query is emptied", async () => {
    const state = fixture(); const { container } = render(<LiveMarkdownEditor {...state.props} />);
    run(state.editor(), "actions.find"); query(container, "needle");
    fireEvent.click(container.querySelector<HTMLButtonElement>('.cm-search button[name="next"]')!); await count(container, "1/3");
    query(container, "missing-audit-token"); await count(container, "没有匹配项。");
    query(container, ""); await count(container, "");
    expect(container.querySelector(".live-md-search-no-results")).toBeNull();
    expect(container.querySelector(".cm-searchMatch")).toBeNull();
    expect(getSearchQuery(native(container).state).search).toBe("");
    expect(state.onChange).not.toHaveBeenCalled();
  });

  it("updates counts after deleting the final match from the unsaved document", async () => {
    const state = fixture("needle"); const { container } = render(<LiveMarkdownEditor {...state.props} />);
    run(state.editor(), "actions.find"); query(container, "needle"); await count(container, "?/1");
    act(() => state.editor().executeEdits("typing", [{ range: selection(1), text: "" }]));
    await count(container, "没有匹配项。");
    expect(native(container).state.sliceDoc()).toBe(""); expect(state.onChange).toHaveBeenCalledExactlyOnceWith("");
  });

  it("uses the library query semantics for case sensitivity, whole words and regular expressions", async () => {
    const state = fixture("needle NEEDLE needlefish\nneedle"); const { container } = render(<LiveMarkdownEditor {...state.props} />);
    run(state.editor(), "actions.find"); query(container, "needle"); await count(container, "?/4");
    fireEvent.click(input(container, "case")); await count(container, "?/3");
    fireEvent.click(input(container, "word")); await count(container, "?/2");
    fireEvent.click(input(container, "re")); query(container, "^needle$"); await count(container, "?/1");
    run(state.editor(), "editor.action.nextMatchFindAction"); expect(state.editor().getSelection()).toEqual(selection(2)); await count(container, "1/1");
    expect(getSearchQuery(native(container).state)).toMatchObject({ search: "^needle$", caseSensitive: true, wholeWord: true, regexp: true });
    query(container, "("); await count(container, "");
    expect(getSearchQuery(native(container).state).valid).toBe(false);
    expect(container.querySelector<HTMLButtonElement>('.cm-search button[name="next"]')!.disabled).toBe(true);
    expect(state.onChange).not.toHaveBeenCalled();
  });

  it("supports read-only find navigation while withholding the replace action and inputs", async () => {
    const state = fixture(); const { container } = render(<LiveMarkdownEditor {...state.props} readOnly />);
    run(state.editor(), "actions.find"); query(container, "needle"); await count(container, "?/3");
    run(state.editor(), "editor.action.nextMatchFindAction"); expect(state.editor().getSelection()).toEqual(selection(1)); await count(container, "1/3");
    expect(state.editor().getAction!("editor.action.startFindReplaceAction")).toBeNull();
    expect(input(container, "replace")).toBeNull(); expect(state.onChange).not.toHaveBeenCalled();
  });

  it("seeds Find from a selected single line and directs replacement typing only to Replace", () => {
    const state = fixture(); const { container } = render(<LiveMarkdownEditor {...state.props} />);
    act(() => state.editor().setSelection!(selection(1)));
    run(state.editor(), "editor.action.startFindReplaceAction");
    expect(input(container, "search").value).toBe("needle");
    expect(document.activeElement).toBe(input(container, "replace"));
    fireEvent.change(input(container, "replace"), { target: { value: "replacement" } });
    expect(input(container, "search").value).toBe("needle");
    expect(getSearchQuery(native(container).state).replace).toBe("replacement");
    expect(native(container).state.sliceDoc()).toBe(state.props.value); expect(state.onChange).not.toHaveBeenCalled();
  });

  it("keeps ordinary Find and empty-query Replace focused on the query field", () => {
    const state = fixture(); const { container } = render(<LiveMarkdownEditor {...state.props} />);
    run(state.editor(), "actions.find");
    run(state.editor(), "actions.find");
    expect(document.activeElement).toBe(input(container, "search"));
    run(state.editor(), "editor.action.startFindReplaceAction");
    expect(input(container, "search").value).toBe(""); expect(document.activeElement).toBe(input(container, "search"));
    expect(state.onChange).not.toHaveBeenCalled();
  });

  it("focuses Replace for an existing query without replacing text on opening", () => {
    const state = fixture(); const { container } = render(<LiveMarkdownEditor {...state.props} />);
    run(state.editor(), "actions.find"); query(container, "needle");
    act(() => state.editor().focus!());
    run(state.editor(), "editor.action.startFindReplaceAction");
    expect(input(container, "search").value).toBe("needle"); expect(document.activeElement).toBe(input(container, "replace"));
    expect(native(container).state.sliceDoc()).toBe(state.props.value); expect(state.onChange).not.toHaveBeenCalled();
  });

  it("keeps query and selection within their own cached Markdown document", async () => {
    const first = fixture("needle one\nneedle two");
    const rendered = render(<LiveMarkdownEditor {...first.props} />);
    run(first.editor(), "actions.find"); query(rendered.container, "needle");
    fireEvent.click(rendered.container.querySelector<HTMLButtonElement>('.cm-search button[name="next"]')!);
    await count(rendered.container, "1/2");
    const savedSelection = first.editor().getSelection(); rendered.unmount();
    const second = fixture("other buffer");
    const next = render(<LiveMarkdownEditor {...second.props} documentId="second" sessions={first.props.sessions} />);
    run(second.editor(), "actions.find");
    expect(input(next.container, "search").value).toBe(""); await count(next.container, "");
    expect(native(next.container).state.sliceDoc()).toBe("other buffer"); next.unmount();
    const restored = render(<LiveMarkdownEditor {...first.props} />);
    expect(input(restored.container, "search").value).toBe("needle"); await count(restored.container, "1/2");
    expect(first.editor().getSelection()).toEqual(savedSelection);
    expect(first.onChange).not.toHaveBeenCalled(); expect(second.onChange).not.toHaveBeenCalled();
  });

  it("uses the current locale for feedback when a cached search session is reopened", async () => {
    const state = fixture();
    const first = render(<LanguageProvider locale="zh-CN"><LiveMarkdownEditor {...state.props} /></LanguageProvider>);
    run(state.editor(), "actions.find"); query(first.container, "missing-audit-token");
    await count(first.container, "没有匹配项。"); first.unmount();
    const restored = render(<LanguageProvider locale="en-US"><LiveMarkdownEditor {...state.props} /></LanguageProvider>);
    await count(restored.container, "No matches.");
    expect(input(restored.container, "search").value).toBe("missing-audit-token");
    expect(restored.container.querySelector(".cm-content")!.getAttribute("aria-label")).toBe("Live Markdown editor");
    expect(native(restored.container).state.sliceDoc()).toBe(state.props.value);
    expect(state.onChange).not.toHaveBeenCalled();
  });

  it("W5FE2-15: caps match counting at 999+, disables replace buttons when total is 0, and exposes replace shortcut hint", async () => {
    const shortcuts: Array<Partial<Record<string, string>> | null> = [];
    const huge = Array.from({ length: 1200 }, () => "needle").join(" ");
    const state = fixture(huge);
    const { container } = render(
      <LiveMarkdownEditor
        {...state.props}
        onActionShortcuts={(value) => { shortcuts.push(value); }}
      />,
    );
    expect(shortcuts.some((entry) => Boolean(entry?.replace))).toBe(true);

    run(state.editor(), "editor.action.startFindReplaceAction");
    query(container, "needle");
    await count(container, "?/999+");

    const replaceBtn = container.querySelector<HTMLButtonElement>('.cm-search button[name="replace"]')!;
    const replaceAllBtn = container.querySelector<HTMLButtonElement>('.cm-search button[name="replaceAll"]')!;
    expect(replaceBtn.disabled).toBe(false);
    expect(replaceAllBtn.disabled).toBe(false);

    query(container, "no-such-match-xyz");
    await count(container, "没有匹配项。");
    expect(replaceBtn.disabled).toBe(true);
    expect(replaceAllBtn.disabled).toBe(true);
  });
});
