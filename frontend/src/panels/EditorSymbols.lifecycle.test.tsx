/* @vitest-environment jsdom */
import { useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as monaco from "monaco-editor/editor/editor.api.js";
import { LanguageProvider } from "../i18n";
import { EditorSymbols } from "./EditorSymbols";
import { useAppStore } from "../stores";

const root = "/symbols";
const registrations: monaco.IDisposable[] = [];
const source = (index: number) => ({ uri: monaco.Uri.parse(`file://${root}/source${index}.ts`), content: `export const value${index} = ${index};` });
const symbol = (model: monaco.editor.ITextModel): monaco.languages.DocumentSymbol => ({
  name: model.getValue(), detail: "", kind: monaco.languages.SymbolKind.Variable, tags: [],
  range: model.getFullModelRange(), selectionRange: model.getFullModelRange(),
});
beforeAll(() => monaco.languages.register({ id: "typescript" }));
beforeEach(() => useAppStore.setState({ workingDirectory: root, editorTabs: [] }));
afterEach(() => { cleanup(); registrations.splice(0).forEach((item) => item.dispose()); monaco.editor.getModels().forEach((model) => model.dispose()); });

describe("project symbol model ownership", () => {
  it("reads all unopened sources with only one temporary model at a time and preserves an existing draft", async () => {
    const files = Array.from({ length: 300 }, (_, index) => source(index));
    const draft = monaco.editor.createModel("actual unsaved draft", "typescript", files[0].uri);
    let maximumModels = 0;
    registrations.push(monaco.languages.registerDocumentSymbolProvider("typescript", {
      provideDocumentSymbols(model) { maximumModels = Math.max(maximumModels, monaco.editor.getModels().length); return [symbol(model)]; },
    }));
    render(<EditorSymbols monaco={monaco} workspaceRoot={root} path={files[0].uri.toString()} project sourceFiles={() => files} onClose={() => {}} />);
    await screen.findByText(files[299].content);
    expect(maximumModels).toBe(2);
    expect(monaco.editor.getModels()).toEqual([draft]);
    expect(draft.getValue()).toBe("actual unsaved draft");
    expect(screen.getByText("actual unsaved draft")).toBeTruthy();
  });

  it("keeps a temporary source that the user edits while its symbol query is pending", async () => {
    const file = source(0);
    let finish!: (value: monaco.languages.DocumentSymbol[]) => void;
    registrations.push(monaco.languages.registerDocumentSymbolProvider("typescript", {
      provideDocumentSymbols() { return new Promise((resolve) => { finish = resolve; }); },
    }));
    render(<EditorSymbols monaco={monaco} workspaceRoot={root} path={file.uri.toString()} project sourceFiles={() => [file]} onClose={() => {}} />);
    await waitFor(() => expect(monaco.editor.getModel(file.uri)).not.toBeNull());
    const draft = monaco.editor.getModel(file.uri)!;
    draft.pushEditOperations([], [{ range: draft.getFullModelRange(), text: "user edit during query" }], () => []);
    await act(async () => finish([symbol(draft)]));
    expect(monaco.editor.getModel(file.uri)).toBe(draft);
    expect(draft.getValue()).toBe("user edit during query");
  });
});

describe("symbol picker IME composition guard", () => {
  const ownedUri = monaco.Uri.parse(`file://${root}/owned.ts`);
  const modelText = "export const first = 1;\n\nexport const second = 2;";

  beforeEach(() => {
    useAppStore.setState({
      workingDirectory: root,
      editorTabs: [],
      editorOpenRequests: [],
      activeEditorOpenRequestId: null,
      activeTabPath: null,
      activeEditorPath: null,
      draft: "symbols-unsaved-main-draft",
    });
    monaco.editor.createModel(modelText, "typescript", ownedUri);
    registrations.push(monaco.languages.registerDocumentSymbolProvider("typescript", {
      provideDocumentSymbols() {
        return ["alpha symbol", "beta symbol"].map((name, index) => ({
          name,
          detail: "Original symbol detail",
          kind: monaco.languages.SymbolKind.Function,
          tags: [],
          range: new monaco.Range(1 + index * 2, 1, 1 + index * 2, 12),
          selectionRange: new monaco.Range(1 + index * 2, 3 + index * 2, 1 + index * 2, 6 + index * 2),
          children: [],
        }));
      },
    }));
  });

  afterEach(() => {
    render(<LanguageProvider locale="zh-CN"><span /></LanguageProvider>);
    cleanup();
    document.documentElement.lang = "";
  });

  const combinations = [
    { name: "isComposing true", isComposing: true, keyCode: 13 },
    { name: "keyCode 229", isComposing: false, keyCode: 229 },
  ] as const;

  async function mountSymbols(project: boolean) {
    const close = vi.fn();
    const outerKeyDown = vi.fn();
    render(
      <LanguageProvider locale="en-US">
        <div onKeyDown={outerKeyDown}>
          <EditorSymbols
            monaco={monaco}
            workspaceRoot={root}
            path={ownedUri.toString()}
            project={project}
            sourceFiles={() => (project ? [{ uri: ownedUri, content: modelText }] : [])}
            onClose={close}
          />
        </div>
      </LanguageProvider>,
    );
    await screen.findByRole("option", { name: /alpha symbol/ });
    await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
    return {
      close,
      outerKeyDown,
      input: screen.getByRole("textbox", { name: "Search symbols" }) as HTMLInputElement,
    };
  }

  it.each([
    { project: false, mode: "file outline", ...combinations[0] },
    { project: false, mode: "file outline", ...combinations[1] },
    { project: true, mode: "project symbols", ...combinations[0] },
    { project: true, mode: "project symbols", ...combinations[1] },
  ])("ignores composing Enter, ArrowUp/ArrowDown and Escape in $mode ($name)", async ({ project, isComposing, keyCode }) => {
    const { close, outerKeyDown, input } = await mountSymbols(project);
    fireEvent.change(input, { target: { value: "symbol" } });
    input.focus();

    const enterAllowed = fireEvent.keyDown(input, { key: "Enter", isComposing, keyCode });
    expect(enterAllowed).toBe(true);
    expect(close).not.toHaveBeenCalled();
    expect(useAppStore.getState().editorOpenRequests).toEqual([]);
    expect(screen.getByRole("option", { selected: true }).textContent).toContain("alpha symbol");

    const downAllowed = fireEvent.keyDown(input, { key: "ArrowDown", isComposing, keyCode });
    const upAllowed = fireEvent.keyDown(input, { key: "ArrowUp", isComposing, keyCode });
    expect(downAllowed).toBe(true);
    expect(upAllowed).toBe(true);
    expect(screen.getByRole("option", { selected: true }).textContent).toContain("alpha symbol");
    expect(close).not.toHaveBeenCalled();
    expect(useAppStore.getState().editorOpenRequests).toEqual([]);

    outerKeyDown.mockClear();
    const escAllowed = fireEvent.keyDown(input, { key: "Escape", isComposing, keyCode });
    expect(escAllowed).toBe(true);
    expect(close).not.toHaveBeenCalled();
    expect(outerKeyDown).not.toHaveBeenCalled();
    expect(input.value).toBe("symbol");
    expect(document.activeElement).toBe(input);
    expect(useAppStore.getState().draft).toBe("symbols-unsaved-main-draft");
    expect(monaco.editor.getModel(ownedUri)?.getValue()).toBe(modelText);
  });

  it("preserves query filtering, click/keyboard navigation, closing and focus restoration after composition ends", async () => {
    const triggerHarness = vi.fn();
    let setShow!: (open: boolean) => void;
    function Harness() {
      const [open, setOpen] = useState(false);
      setShow = setOpen;
      return (
        <LanguageProvider locale="en-US">
          <button type="button" onClick={() => setOpen(true)}>Outline trigger</button>
          {open && (
            <EditorSymbols
              monaco={monaco}
              workspaceRoot={root}
              path={ownedUri.toString()}
              project={false}
              sourceFiles={() => []}
              onClose={() => {
                triggerHarness();
                setOpen(false);
              }}
            />
          )}
        </LanguageProvider>
      );
    }
    render(<Harness />);
    const trigger = screen.getByRole("button", { name: "Outline trigger" });
    trigger.focus();
    act(() => setShow(true));
    await screen.findByRole("option", { name: /alpha symbol/ });
    await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
    const input = screen.getByRole("textbox", { name: "Search symbols" }) as HTMLInputElement;

    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(screen.getByRole("option", { selected: true }).textContent).toContain("beta symbol");
    fireEvent.change(input, { target: { value: "ALPHA" } });
    expect(screen.getAllByRole("option")).toHaveLength(1);
    expect(screen.getByRole("option", { selected: true }).textContent).toContain("alpha symbol");
    fireEvent.change(input, { target: { value: "unmatched" } });
    expect(screen.queryByRole("option")).toBeNull();
    expect(screen.getByText("No matching symbols.")).toBeTruthy();

    fireEvent.change(input, { target: { value: "" } });
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(triggerHarness).toHaveBeenCalledTimes(1);
    expect(useAppStore.getState().editorOpenRequests[0]).toMatchObject({ path: "owned.ts", line: 3, column: 5, exact: true });
    expect(document.activeElement).toBe(trigger);

    act(() => setShow(true));
    await screen.findByRole("option", { name: /beta symbol/ });
    await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Search symbols" }), { key: "Escape" });
    expect(triggerHarness).toHaveBeenCalledTimes(2);
    expect(document.activeElement).toBe(trigger);

    act(() => setShow(true));
    await screen.findByRole("option", { name: /beta symbol/ });
    await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
    fireEvent.click(screen.getByRole("option", { name: /alpha symbol/ }));
    expect(triggerHarness).toHaveBeenCalledTimes(3);
    expect(useAppStore.getState().editorOpenRequests[1]).toMatchObject({ path: "owned.ts", line: 1, column: 3, exact: true });

    act(() => setShow(true));
    await screen.findByRole("option", { name: /alpha symbol/ });
    await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Close outline" }));
    expect(triggerHarness).toHaveBeenCalledTimes(4);

    act(() => setShow(true));
    await screen.findByRole("option", { name: /alpha symbol/ });
    await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
    fireEvent.mouseDown(document.querySelector(".mc-symbol-backdrop")!);
    expect(triggerHarness).toHaveBeenCalledTimes(5);
  });
});
