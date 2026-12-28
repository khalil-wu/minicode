/* @vitest-environment jsdom */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { waitFor } from "@testing-library/react";
import * as monaco from "monaco-editor/editor/editor.api.js";
import { InlineCompletionItem } from "monaco-editor/editor/contrib/inlineCompletions/browser/model/inlineSuggestionItem.js";
import { TextModelValueReference } from "monaco-editor/editor/contrib/inlineCompletions/browser/model/textModelValueReference.js";
import { computeGhostText } from "monaco-editor/editor/contrib/inlineCompletions/browser/model/computeGhostText.js";
import { StandaloneServices } from "monaco-editor/editor/standalone/browser/standaloneServices.js";
import { IAccessibilitySignalService } from "monaco-editor/platform/accessibilitySignal/browser/accessibilitySignalService.js";
import { useAppStore } from "../stores";
import { loadMiniCodeEditorFeatures, miniCodeCodeEditingOptions } from "./monaco-editor-features";
import { hasNonEmptyEditorSelection, registerInlinePrediction, registerInlinePredictionTabAcceptance, resetInlinePredictionStateForTests, triggerInlinePrediction } from "./editor-inline-completion";

vi.hoisted(() => {
  Object.defineProperty(document, "queryCommandSupported", { configurable: true, value: () => false });
  vi.stubGlobal("CSS", { escape: (value: string) => value });
  Object.defineProperty(window, "matchMedia", { configurable: true,
    value: () => ({ matches: false, media: "", addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }),
  });
  HTMLCanvasElement.prototype.getContext = (() => ({
    font: "", measureText: (text: string) => ({ width: text.length * 8 }),
    clearRect() {}, fillRect() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {},
  })) as unknown as typeof HTMLCanvasElement.prototype.getContext;
  Range.prototype.getBoundingClientRect = () => new DOMRect();
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
});

const workspace = "/prediction-line-start-test";
const originalFetch = globalThis.fetch;
const rawPrediction = "    int owned_prediction = 2;  \n\n";
const source = "KEEP_SPACE_TOP\nvoid f() {\n}\nKEEP_SPACE_BOTTOM\n";
const disposables: Array<{ dispose(): void }> = [];
let provider: monaco.languages.InlineCompletionsProvider;
let previous: ReturnType<typeof useAppStore.getState>;

beforeAll(async () => { await loadMiniCodeEditorFeatures(); });
beforeEach(() => {
  previous = useAppStore.getState();
  resetInlinePredictionStateForTests();
  useAppStore.setState({ workingDirectory: workspace,
    workbenchPreferences: { ...previous.workbenchPreferences, aiEnabled: true },
    inlineCompletionUsage: { requests: 0, inputTokens: 0, outputTokens: 0, pending: false, lastError: "" },
  });
  const originalRegister = monaco.languages.registerInlineCompletionsProvider;
  const capture = vi.spyOn(monaco.languages, "registerInlineCompletionsProvider").mockImplementation((selector, entry) => {
    provider = entry;
    return originalRegister(selector, entry);
  });
  disposables.push(registerInlinePrediction(monaco));
  capture.mockRestore();
});
afterEach(() => {
  resetInlinePredictionStateForTests();
  for (const disposable of disposables.splice(0).reverse()) disposable.dispose();
  for (const model of monaco.editor.getModels()) model.dispose();
  document.body.replaceChildren();
  globalThis.fetch = originalFetch;
  useAppStore.setState(previous, true);
  vi.restoreAllMocks();
});

function respond(text: string) {
  globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({
    text, usage: { input_tokens: 20, output_tokens: 7 }, model: "owned-test" },
  ), { status: 200 }));
}
function createModel(text: string) {
  return monaco.editor.createModel(text, "plaintext", monaco.Uri.file(workspace + "/sample.txt"));
}

describe("Markdown adapter selection", () => {
  it.each([
    { name: "collapsed cursor", range: { startLineNumber: 3, startColumn: 1, endLineNumber: 3, endColumn: 1 }, expected: false },
    { name: "same-line text", range: { startLineNumber: 3, startColumn: 1, endLineNumber: 3, endColumn: 21 }, expected: true },
    { name: "multiline text", range: { startLineNumber: 2, startColumn: 5, endLineNumber: 3, endColumn: 1 }, expected: true },
  ])("checks a plain $name range without requiring a Monaco method", ({ range, expected }) => {
    expect(hasNonEmptyEditorSelection({ getSelection: () => range })).toBe(expected);
  });

  it("detects nonempty secondary ranges from the actual adapter shape", () => {
    expect(hasNonEmptyEditorSelection({ getSelections: () => [
      { startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 1 },
      { startLineNumber: 3, startColumn: 1, endLineNumber: 3, endColumn: 21 },
    ] })).toBe(true);
  });

  it("uses a plain primary range when the adapter does not expose multiple selections", () => {
    expect(hasNonEmptyEditorSelection({ getSelections: () => [], getSelection: () => ({ startLineNumber: 1, startColumn: 2, endLineNumber: 1, endColumn: 3 }) })).toBe(true);
  });

  it("retains native Monaco Selection behavior and the empty-adapter control", () => {
    expect(hasNonEmptyEditorSelection({ getSelections: () => [new monaco.Selection(1, 1, 1, 1)] })).toBe(false);
    expect(hasNonEmptyEditorSelection({ getSelections: () => [new monaco.Selection(1, 1, 1, 2)] })).toBe(true);
    expect(hasNonEmptyEditorSelection({ getSelection: () => null })).toBe(false);
  });
});
async function completion(model: monaco.editor.ITextModel, position: monaco.Position, text: string) {
  respond(text);
  const cancellation = new monaco.CancellationTokenSource();
  try {
    return await provider.provideInlineCompletions(model, position, {
      triggerKind: monaco.languages.InlineCompletionTriggerKind.Explicit,
      selectedSuggestionInfo: undefined,
    }, cancellation.token);
  } finally { cancellation.dispose(); }
}

describe("line-start prediction through Monaco's real reshape, visibility and ghost computation", () => {
  it.each([
    { name: "original third-line 33-byte prediction", content: source, line: 3, column: 1, text: rawPrediction },
    { name: "second line after an empty first line", content: "\n}\nKEEP_BOTTOM\n", line: 2, column: 1, text: rawPrediction },
    { name: "empty interior line", content: "KEEP_TOP\n\n}\nKEEP_BOTTOM\n", line: 2, column: 1, text: rawPrediction },
    { name: "empty EOF line", content: "KEEP_TOP\n", line: 2, column: 1, text: rawPrediction },
    { name: "CRLF model normalizes the prediction's LF with its native policy", content: source.replaceAll("\n", "\r\n"), line: 3, column: 1, text: rawPrediction },
    { name: "first line", content: "}\nKEEP_BOTTOM\n", line: 1, column: 1, text: rawPrediction },
    { name: "ordinary line end", content: "KEEP_TOP\nlet answer = \nKEEP_BOTTOM\n", line: 2, column: 14, text: "42;\n" },
    { name: "line start without a trailing LF", content: source, line: 3, column: 1, text: "    int owned_prediction = 2;  " },
    { name: "line start with a leading LF", content: source, line: 3, column: 1, text: "\n    int owned_prediction = 2;  \n" },
  ])("preserves insertion location and exact native result for $name", async ({ content, line, column, text }) => {
    const model = createModel(content);
    const position = new monaco.Position(line, column);
    const result = await completion(model, position, text);
    const item = result?.items[0];
    expect(item).toBeDefined();
    expect(typeof item!.insertText).toBe("string");
    const range = monaco.Range.lift(item!.range!);
    // These are the installed Monaco 0.56.0 classes, not a reimplementation.
    const native = InlineCompletionItem.create({ hint: undefined, additionalTextEdits: [] }, TextModelValueReference.snapshot(model), {
      kind: "edit", insertText: item!.insertText as string, range, snippetInfo: undefined,
    });
    expect(native.isVisible(model, position)).toBe(true);
    const ghost = computeGhostText(native.getSingleTextEdit(), model, "subwordSmart", position);
    expect(ghost).toBeDefined();
    expect(ghost!.lineNumber).toBe(line);
    expect(model.getValue()).toBe(content);
    const offset = model.getOffsetAt(position);
    const normalizedPrediction = text.replace(/\r\n|\r|\n/g, model.getEOL());
    expect(native.action.stringEdit.apply(content)).toBe(content.slice(0, offset) + normalizedPrediction + content.slice(offset));
    expect(useAppStore.getState().inlineCompletionUsage).toEqual({
      requests: 1, inputTokens: 20, outputTokens: 7, pending: false, lastError: "",
    });
  });

  it("leaves an empty response unavailable without editing the buffer", async () => {
    const model = createModel(source);
    const result = await completion(model, new monaco.Position(3, 1), "");
    expect(result?.items).toEqual([]);
    expect(model.getValue()).toBe(source);
    expect(useAppStore.getState().inlineCompletionUsage).toMatchObject({ pending: false, lastError: "" });
  });

  it("shows the original prediction in the native editor and accepts with native Undo/Redo", async () => {
    respond(rawPrediction);
    const model = createModel(source);
    const host = document.createElement("div");
    document.body.append(host);
    const editor = monaco.editor.create(host, { ...miniCodeCodeEditingOptions,
      inlineSuggest: { enabled: true }, model, dimension: { width: 800, height: 420 },
      automaticLayout: false, minimap: { enabled: false }, wordBasedSuggestions: "off",
    });
    disposables.push(editor);
    editor.getContribution("editor.contrib.inlineCompletionsController");
    disposables.push(registerInlinePredictionTabAcceptance(monaco, editor, "Accept Inline Prediction"));
    const signalService = StandaloneServices.get<{ playSignal(signal: unknown): Promise<void> }>(IAccessibilitySignalService);
    const shownSignal = vi.spyOn(signalService, "playSignal");
    editor.setPosition({ lineNumber: 3, column: 1 });
    editor.focus();
    triggerInlinePrediction(editor);
    await waitFor(() => expect([...document.querySelectorAll(".ghost-text-decoration,.ghost-text")]
      .map(node => node.textContent).join("").replaceAll("\u00a0", " ")).toContain("owned_prediction"), { timeout: 4000 });
    // Finish Monaco's actual 50ms shown-feedback reaction before accepting.
    await waitFor(() => expect(shownSignal).toHaveBeenCalled());
    expect(editor.getPosition()).toEqual(new monaco.Position(3, 1));
    expect(model.getValue()).toBe(source);
    const offset = model.getOffsetAt(editor.getPosition()!);
    const expected = source.slice(0, offset) + rawPrediction + source.slice(offset);
    // Dispatch Tab through the editor's keybinding resolver and native commit.
    editor.getDomNode()!.dispatchEvent(new KeyboardEvent("keydown", {
      key: "Tab", code: "Tab", keyCode: 9, which: 9, bubbles: true, cancelable: true,
    }));
    await waitFor(() => expect(model.getValue()).toBe(expected));
    useAppStore.setState({ workbenchPreferences: { ...useAppStore.getState().workbenchPreferences, aiEnabled: false } });
    await model.undo();
    expect(model.getValue()).toBe(source);
    await model.redo();
    expect(model.getValue()).toBe(expected);
  });

  it("W4FE1-04: decouples mode=edit / next-edit from inlineCompletionUsage.pending and extracts bounded ranges without full getValue()", async () => {
    const { generateEditorCode, requestNextEditPrediction } = await import("./editor-inline-completion");
    let releaseEdit!: (resp: Response) => void;
    let releaseNextEdit!: (resp: Response) => void;
    globalThis.fetch = vi.fn((url: RequestInfo | URL) => {
      const href = String(url);
      if (href.includes("next-edit")) {
        return new Promise<Response>((resolve) => { releaseNextEdit = resolve; });
      }
      return new Promise<Response>((resolve) => { releaseEdit = resolve; });
    }) as typeof fetch;

    const editPromise = generateEditorCode(workspace, { path: `${workspace}/a.ts`, prefix: "a", suffix: "b", instruction: "fix", mode: "edit" }, new AbortController().signal);
    const nextEditPromise = requestNextEditPrediction(workspace, { path: `${workspace}/a.ts`, content: "a", cursorLine: 1, cursorColumn: 1 }, new AbortController().signal);
    expect(useAppStore.getState().inlineCompletionUsage.pending).toBe(false);

    releaseEdit(new Response(JSON.stringify({ text: "fixed" }), { status: 200 }));
    releaseNextEdit(new Response(JSON.stringify({ prediction: null }), { status: 200 }));
    await Promise.all([editPromise, nextEditPromise]);

    const largeModel = createModel(`${"a".repeat(20000)}\ncursor\n${"b".repeat(12000)}`);
    const getValueSpy = vi.spyOn(largeModel, "getValue");
    const res = await completion(largeModel, new monaco.Position(2, 7), "()");
    expect(res?.items).toHaveLength(1);
    expect(getValueSpy).not.toHaveBeenCalled();
  });
});
