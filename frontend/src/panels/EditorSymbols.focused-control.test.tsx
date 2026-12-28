/* @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import * as monaco from "monaco-editor/editor/editor.api.js";
import { LanguageProvider } from "../i18n";
import { useAppStore } from "../stores";
import { EditorSymbols } from "./EditorSymbols";

const root = "/focused-symbols";
const uri = monaco.Uri.file(`${root}/owned.ts`);
let provider: monaco.IDisposable;
beforeAll(() => monaco.languages.register({ id: "typescript" }));
beforeEach(() => {
  useAppStore.setState({ workingDirectory: root, editorTabs: [], editorOpenRequests: [], activeEditorOpenRequestId: null });
  monaco.editor.createModel("first symbol\n\nsecond symbol", "typescript", uri);
  provider = monaco.languages.registerDocumentSymbolProvider("typescript", {
    provideDocumentSymbols: () => ["first", "second"].map((name, index) => ({
      name, detail: "", kind: monaco.languages.SymbolKind.Function, tags: [],
      range: new monaco.Range(1 + index * 2, 1, 1 + index * 2, 8),
      selectionRange: new monaco.Range(1 + index * 2, 3, 1 + index * 2, 8),
    })),
  });
});
afterEach(() => {
  cleanup();
  provider.dispose();
  monaco.editor.getModels().forEach((model) => model.dispose());
});
async function mount(project: boolean) {
  const close = vi.fn();
  render(<LanguageProvider locale="en-US"><EditorSymbols monaco={monaco} workspaceRoot={root}
    path={uri.toString()} project={project} sourceFiles={() => []} onClose={close} /></LanguageProvider>);
  await screen.findByRole("option", { name: /second/ });
  await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
  return close;
}
it.each([false, true])("leaves focused close button activation to the button (project=%s)", async (project) => {
  const close = await mount(project);
  const button = screen.getByRole("button", { name: "Close outline" });
  button.focus();
  expect(document.activeElement).toBe(button);
  expect(fireEvent.keyDown(button, { key: "Enter" })).toBe(true);
  expect(fireEvent.keyDown(button, { key: " " })).toBe(true);
  expect(useAppStore.getState().editorOpenRequests).toEqual([]);
  expect(close).not.toHaveBeenCalled();
  // JSDOM does not synthesize native keyboard clicks; Chromium coverage verifies that activation.
  fireEvent.click(button);
  expect(close).toHaveBeenCalledOnce();
  expect(useAppStore.getState().editorOpenRequests).toEqual([]);
});
it.each([false, true])("leaves a focused result's keys and activation to its own button (project=%s)", async (project) => {
  const close = await mount(project);
  const second = screen.getByRole("option", { name: /second/ });
  second.focus();
  expect(document.activeElement).toBe(second);
  expect(screen.getByRole("option", { selected: true }).textContent).toContain("first");
  expect(fireEvent.keyDown(second, { key: "Enter" })).toBe(true);
  expect(fireEvent.keyDown(second, { key: " " })).toBe(true);
  expect(fireEvent.keyDown(second, { key: "ArrowDown" })).toBe(true);
  expect(useAppStore.getState().editorOpenRequests).toEqual([]);
  expect(close).not.toHaveBeenCalled();
  fireEvent.click(second);
  expect(close).toHaveBeenCalledOnce();
  expect(useAppStore.getState().editorOpenRequests).toHaveLength(1);
  expect(useAppStore.getState().editorOpenRequests[0]).toMatchObject({ path: "owned.ts", line: 3, column: 3, exact: true });
});
