/* @vitest-environment jsdom */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it, vi } from "vitest";
import * as monaco from "./monaco-runtime";
import "monaco-editor/languages/definitions/typescript/register.js";
import { loadMiniCodeEditorFeatures } from "./monaco-editor-features";
import { installStandaloneBulkEditSnippetSupport } from "./workspace-bulk-edit-undo";
import { IBulkEditService, type BulkEditService } from "monaco-editor/editor/browser/services/bulkEditService.js";
import { createCombinedWorkspaceEdit } from "monaco-editor/editor/contrib/dropOrPasteInto/browser/edit.js";
import { StandaloneServices } from "monaco-editor/editor/standalone/browser/standaloneServices.js";

vi.hoisted(() => {
  Object.defineProperty(document, "queryCommandSupported", { configurable: true, value: () => false });
  vi.stubGlobal("CSS", { escape: (value: string) => value });
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: () => ({ matches: false, media: "", addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }),
  });
  HTMLCanvasElement.prototype.getContext = (() => ({
    font: "", measureText: (text: string) => ({ width: text.length * 8 }),
    clearRect() {}, fillRect() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {},
  })) as unknown as typeof HTMLCanvasElement.prototype.getContext;
  Range.prototype.getBoundingClientRect = () => new DOMRect();
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
});

// Keep Vite's cold module transformation in suite loading, while preserving
// production order: the actual preview initializes services before TS mode.
monaco.editor.setTheme("vs-dark");
const colorized = await monaco.editor.colorize("const proof = 1;", "typescript", {});
const { EditorExtensionsRegistry } = await import("monaco-editor/editor/browser/editorExtensions.js");
const dropRegisteredBeforeEditor = EditorExtensionsRegistry.getEditorContributions().some(entry => entry.id === "editor.contrib.dropIntoEditorController");
// Monaco 0.56's real TS worker manager imports internal/common/workers.js,
// which registers additional contributions after the preview was rendered.
await import("monaco-editor/languages/features/typescript/tsMode.js");

it("opens the real editor after a diff has already initialized Monaco colorization", async () => {
  expect(colorized).toContain("proof");
  expect(dropRegisteredBeforeEditor).toBe(false);
  const host = document.createElement("div");
  document.body.append(host);
  const model = monaco.editor.createModel("const proof = 1;", "plaintext");
  const editor = monaco.editor.create(host, { model, dimension: { width: 800, height: 420 }, minimap: { enabled: false } });
  try {
    for (const id of ["editor.contrib.dropIntoEditorController", "editor.contrib.copyPasteActionController", "css.editor.codeLens", "editor.contrib.InlayHints"])
      expect(editor.getContribution(id), id).not.toBeNull();
    editor.setSelection(new monaco.Range(1, 15, 1, 16));
    editor.trigger("keyboard", "type", { text: "2" });
    expect(model.getValue()).toBe("const proof = 2;");
    await model.undo();
    expect(model.getValue()).toBe("const proof = 1;");
  } finally {
    editor.dispose();
    model.dispose();
    host.remove();
  }
});

it("FE-SEARCH-DIFF-FIRST-DROP-SERVICE-MISSING: shares monaco-runtime across diff previews and editor panels so dropIntoEditorController and snippet-clean drop edits work in plain-diff-first order", async () => {
  for (const relPath of ["./WorkspaceSearchPanel.tsx", "./EditorPanel.tsx", "../components/MonacoDiffView.tsx"]) {
    const source = readFileSync(resolve(__dirname, relPath), "utf8");
    expect(source).not.toMatch(/import\(["']monaco-editor\/editor\/editor\.api\.js["']\)/);
    expect(source).toContain("/monaco-runtime");
  }

  await loadMiniCodeEditorFeatures();
  installStandaloneBulkEditSnippetSupport();

  const diffHost = document.createElement("div");
  const editorHost = document.createElement("div");
  document.body.append(diffHost, editorHost);

  const original = monaco.editor.createModel("alpha\n", "plaintext");
  const modified = monaco.editor.createModel("omega\n", "plaintext");
  const diffEditor = monaco.editor.createDiffEditor(diffHost, { readOnly: true, originalEditable: false });
  diffEditor.setModel({ original, modified });

  const editableModel = monaco.editor.createModel("first\n", "plaintext", monaco.Uri.parse("file:///plain-diff-first/a.txt"));
  const editor = monaco.editor.create(editorHost, {
    model: editableModel,
    dimension: { width: 800, height: 420 },
    minimap: { enabled: false },
  });

  try {
    expect(editor.getContribution("editor.contrib.dropIntoEditorController")).not.toBeNull();
    expect(diffEditor.getModifiedEditor().getOption(monaco.editor.EditorOption.readOnly)).toBe(true);

    const bulkEditService = StandaloneServices.get<BulkEditService>(IBulkEditService);
    const dropEdit = createCombinedWorkspaceEdit(
      editableModel.uri,
      [new monaco.Range(2, 1, 2, 1)],
      { insertText: "OWNED_DROP_TEXT" },
    );
    await expect(bulkEditService.apply(dropEdit, { editor })).resolves.toMatchObject({ isApplied: true });
    expect(editableModel.getValue()).toBe("first\nOWNED_DROP_TEXT");

    await editableModel.undo();
    expect(editableModel.getValue()).toBe("first\n");
  } finally {
    editor.dispose();
    diffEditor.dispose();
    editableModel.dispose();
    original.dispose();
    modified.dispose();
    diffHost.remove();
    editorHost.remove();
  }
});
