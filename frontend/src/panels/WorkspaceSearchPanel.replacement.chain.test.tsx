// @vitest-environment jsdom
import { useEffect } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as monaco from "monaco-editor/editor/editor.api.js";
import { LanguageProvider } from "../i18n";
import { useAppStore, waitComposerDraftRecovery } from "../stores";
import { clearEditorWorkspaceBufferCacheForTests } from "../stores/shared-helpers";
import { replacementText, selectedReplacementFiles, type WorkspaceSearchFile, type WorkspaceSearchMatch } from "../protocol/workspace-search";
import { editorModelUri } from "./monaco-language-services";
import { WorkspaceSearchPanel } from "./WorkspaceSearchPanel";

const leaves = vi.hoisted(() => {
  Object.defineProperty(globalThis, "matchMedia", { configurable: true, value: () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }) });
  return { fetch: vi.fn(), root: "", files: [] as WorkspaceSearchFile[], preview: null as null | { original: monaco.editor.ITextModel; modified: monaco.editor.ITextModel } };
});
vi.mock("../protocol/api", async load => ({ ...await load<typeof import("../protocol/api")>(), fetchWithTimeout: leaves.fetch,
  fetchDraftModelSelection: async (root: string) => ({ provider: "custom", current_model: "fixture", model: "fixture", available_models: ["fixture"], models_source: "configured",
    available_model_options: [{ model: "fixture", reasoning_effort_levels: ["medium"], default_reasoning_effort: "medium" }], effective_reasoning_effort: "medium", model_selection_mode: "default",
    default_model_selection: { provider: "custom", model: "fixture", reasoning_effort: "medium", conversation_id: "", working_directory: root }, available_permission_modes: ["confirm"], feature_flags: {}, composer_commands: [], config_version: "fixture", config_cwd: root }),
}));
vi.mock("./monaco-language-services", async load => ({ ...await load<typeof import("./monaco-language-services")>(), configureMiniCodeMonacoWorkers: () => {} }));
vi.mock("./monaco-editor-features", () => ({ loadMiniCodeEditorFeatures: async () => {} }));
vi.mock("@monaco-editor/react", () => ({ loader: { config() {} }, DiffEditor: ({ original, modified }: { original: string; modified: string }) => {
  // JSDOM cannot lay out the native diff widget. Preserve real text models and
  // the production preview props; the native browser checks the actual widget.
  useEffect(() => {
    const pair = { original: monaco.editor.createModel(original), modified: monaco.editor.createModel(modified) };
    leaves.preview = pair;
    return () => { pair.original.dispose(); pair.modified.dispose(); if (leaves.preview === pair) leaves.preview = null; };
  }, [original, modified]);
  return <div aria-label="Actual preview props"><del>{original}</del><ins>{modified}</ins></div>;
} }));
const codes = (text: string) => [...text].map(char => char.charCodeAt(0));
it("provides the registered Preserve Case glyph before opening any diff editor", () => {
  render(<WorkspaceSearchPanel />);
  const icon = screen.getByRole("button", { name: "保留大小写" }).querySelector<HTMLElement>(".codicon-preserve-case")!;
  expect(icon.style.getPropertyValue("--vscode-icon-preserve-case-content").replace(/^(['"])([\s\S]*)\1$/, "$2")).toBe("\\eb2e");
  expect(leaves.preview).toBeNull();
});
function match(text: string, offset = 0, id = "m", content = text): WorkspaceSearchMatch {
  return { id, offset, length: text.length, line: 1, column: offset + 1, end_line: 1, end_column: offset + text.length + 1,
    snippet: content, groups: [], named_groups: {} };
}
function file(content: string, path = "sample.txt", readOnly = false): WorkspaceSearchFile {
  return { path, content, original: content, content_hash: "original-hash", size_bytes: new TextEncoder().encode(content).length,
    read_only: readOnly, from_buffer: false, matches: [match(content)] };
}
let sequence = 0;
beforeEach(async () => {
  await waitComposerDraftRecovery(); cleanup(); vi.clearAllMocks(); clearEditorWorkspaceBufferCacheForTests(); localStorage.clear();
  leaves.root = `/replacement-chain-${++sequence}`; leaves.files = []; leaves.preview = null;
  useAppStore.setState({ workingDirectory: leaves.root, appMode: "code", editorTabs: [], activeTabPath: null, activeEditorPath: null,
    editorOpenRequests: [], editorNavigationHistory: [], editorNavigationIndex: -1, draft: "KEEP_REPLACEMENT_DRAFT", sideChatOpen: false });
  leaves.fetch.mockImplementation(async (input: string | URL, init: RequestInit) => {
    const url = new URL(String(input));
    if (!url.pathname.endsWith("/search-content") || init.method !== "POST") throw Error("Unowned replacement I/O");
    return new Response(JSON.stringify({ workspace_root: leaves.root, files: leaves.files, match_count: leaves.files.reduce((sum, file) => sum + file.matches.length, 0), issues: [], truncated: false }), { headers: { "content-type": "application/json" } });
  });
});
afterEach(() => { cleanup(); for (const model of monaco.editor.getModels()) model.dispose(); });

describe("reference replacement parsing", () => {
  it.each([
    { input: [92, 92], expected: [92] }, { input: [92, 92, 110], expected: [92, 110] }, { input: [92, 92, 116], expected: [92, 116] },
    { input: [92, 110], expected: [10] }, { input: [92, 116], expected: [9] }, { input: [92, 114], expected: [13] },
    { input: [92, 92, 92, 110], expected: [92, 10] }, { input: [92, 92, 92, 92, 110], expected: [92, 92, 110] },
    { input: [92, 92, 92, 92, 92, 116], expected: [92, 92, 9] }, { input: [92, 113], expected: [92, 113] },
  ])("consumes escape sequence $input as $expected", ({ input, expected }) => {
    expect(codes(replacementText(String.fromCharCode(...input), match("TOKEN"), true, "TOKEN"))).toEqual(expected);
  });
  it("keeps nonregex escapes and dollars literal", () => {
    const input = String.fromCharCode(92, 92, 110) + "$1-$$-$<word>";
    expect(replacementText(input, match("TOKEN"), false, "TOKEN")).toBe(input);
  });
  it("keeps capture identity, literal dollars, missing groups and captured escapes", () => {
    const text = "FOO-\\n";
    const m = { ...match(text), groups: [{ offset: 4, length: 2 }], named_groups: { word: { offset: 4, length: 2 } } };
    const template = "$1|$&|$0|$<word>|$$|$2|$<missing>";
    expect(replacementText(template, m, true, text)).toBe("\\n|FOO-\\n|FOO-\\n|\\n|$|$2|");
    expect(replacementText("literal-$<word>-$1", m, true, text, true)).toBe("Literal-\\n-\\n");
    const upper = { ...match("FOO-BAR"), groups: [{ offset: 4, length: 3 }], named_groups: { word: { offset: 4, length: 3 } } };
    expect(replacementText("literal-$<word>-$1", upper, true, "FOO-BAR", true)).toBe("LITERAL-BAR-BAR");
  });
  it.each([
    ["foo", "BarBaz", "barbaz"], ["FOO", "barBaz", "BARBAZ"], ["Foo", "barBaz", "BarBaz"], ["fOo", "BarBaz", "barBaz"],
    ["foo-FOO", "bar-baz", "bar-BAZ"], ["foo_FOO", "bar_baz", "bar_BAZ"], ["foo-FOO_x", "bar-baz_y", "bar-baz_y"],
    ["", "BarBaz", "BarBaz"], ["123", "barBaz", "BARBAZ"], ["École", "bonjour", "Bonjour"],
  ])("preserves reference case for %s using %s", (text, pattern, expected) => {
    expect(replacementText(pattern, match(text), false, text, true)).toBe(expected);
    expect(replacementText(pattern, match(text), true, text, true)).toBe(expected);
  });
  it("keeps LF/CRLF normalization, multi-file scope and readonly filtering", () => {
    const lf = file("TOKEN\nTAIL", "a.txt"), crlf = file("TOKEN\r\nTAIL", "b.txt"), readonly = file("TOKEN", "readonly.txt", true);
    for (const f of [lf, crlf, readonly]) f.matches = [match("TOKEN", 0, f.path, f.content)];
    const result = selectedReplacementFiles([lf, crlf, readonly], new Set(["a.txt", "b.txt", "readonly.txt"]), String.fromCharCode(92, 92, 110, 92, 110), true);
    expect(result.map(f => f.after)).toEqual(["\\n\n\nTAIL", "\\n\r\n\r\nTAIL"]);
    expect(result.map(f => f.path)).toEqual(["a.txt", "b.txt"]);
  });
});

async function mountSearch(content: string, options: { regex?: boolean; locale?: "zh-CN" | "en-US"; matches?: WorkspaceSearchMatch[] } = {}) {
  leaves.files = [file(content)]; if (options.matches) leaves.files[0].matches = options.matches;
  const locale = options.locale ?? "zh-CN";
  const view = render(<LanguageProvider locale={locale}><WorkspaceSearchPanel /></LanguageProvider>);
  const text = locale === "zh-CN" ? { query: "搜索项目内容", search: "搜索", regex: "正则表达式", replacement: "替换", value: "替换为", preview: /预览选中替换/, apply: "应用到编辑缓冲区", preserve: "保留大小写", close: "关闭替换预览" }
    : { query: "Search project content", search: "Search", regex: "Regular expression", replacement: "Replace", value: "Replace with", preview: /Preview selected replacements/, apply: "Apply to editor buffers", preserve: "Preserve Case", close: "Close replacement preview" };
  fireEvent.change(screen.getByRole("textbox", { name: text.query }), { target: { value: content === "TOKEN" ? "TOKEN" : "foo" } });
  if (options.regex) fireEvent.click(screen.getByRole("button", { name: text.regex }));
  fireEvent.click(screen.getByRole("button", { name: text.search, exact: true }));
  await waitFor(() => expect(leaves.fetch).toHaveBeenCalledOnce());
  expect(screen.queryAllByRole("checkbox")).toHaveLength(0);
  fireEvent.click(screen.getByText(text.replacement, { selector: "summary" }));
  await screen.findByRole("checkbox", { name: "选择 sample.txt 的匹配" });
  return { view, text };
}
async function preview(text: Awaited<ReturnType<typeof mountSearch>>["text"], expected: string) {
  fireEvent.click(screen.getByRole("button", { name: text.preview }));
  await screen.findByRole("dialog");
  await waitFor(() => expect(leaves.preview?.modified.getValue()).toBe(expected));
}
const fooMatches = () => [match("foo", 0, "first", "foo Foo FOO"), match("Foo", 4, "second", "foo Foo FOO"), match("FOO", 8, "third", "foo Foo FOO")];

describe("real panel to replacement edits, Monaco bulk model and store", () => {
  it.each([false, true])("keeps selected matches while toggling Preserve Case, previews and undoes real edits (regex=%s)", async regex => {
    const { text } = await mountSearch("foo Foo FOO", { regex, matches: fooMatches() });
    fireEvent.change(screen.getByRole("textbox", { name: text.value }), { target: { value: "bar" } });
    const toggle = screen.getByRole("button", { name: text.preserve });
    expect(toggle.getAttribute("aria-pressed")).toBe("false"); expect(toggle.querySelector(".codicon-preserve-case")?.getAttribute("aria-hidden")).toBe("true");
    await preview(text, "bar bar bar"); fireEvent.click(screen.getByRole("button", { name: text.close }));
    fireEvent.click(toggle); expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("checkbox", { name: "选择 sample.txt 第1行第5列" })).toHaveProperty("checked", true);
    await preview(text, "bar Bar BAR"); fireEvent.click(screen.getByRole("button", { name: text.close }));
    fireEvent.click(toggle); await preview(text, "bar bar bar"); fireEvent.click(screen.getByRole("button", { name: text.close }));
    fireEvent.click(toggle); fireEvent.click(screen.getByRole("checkbox", { name: "选择 sample.txt 第1行第5列" }));
    await preview(text, "bar Foo BAR");
    fireEvent.click(screen.getByRole("button", { name: text.apply }));
    await waitFor(() => expect(useAppStore.getState().editorTabs.find(tab => tab.path === "sample.txt")?.content).toBe("bar Foo BAR"));
    const model = monaco.editor.getModel(monaco.Uri.parse(editorModelUri("sample.txt", leaves.root)))!;
    expect(model.getValue()).toBe("bar Foo BAR");
    await act(async () => { await model.undo(); }); expect(model.getValue()).toBe("foo Foo FOO");
    await act(async () => { await model.redo(); }); expect(model.getValue()).toBe("bar Foo BAR");
    expect(useAppStore.getState().editorTabs.find(tab => tab.path === "sample.txt")?.original).toBe("foo Foo FOO");
    expect(useAppStore.getState()).toMatchObject({ draft: "KEEP_REPLACEMENT_DRAFT", workingDirectory: leaves.root, sideChatOpen: false });
    expect(leaves.fetch).toHaveBeenCalledTimes(1);
  });
  it.each([
    { raw: [92, 92, 110], expected: [92, 110] }, { raw: [92, 92, 116], expected: [92, 116] }, { raw: [92, 92], expected: [92] },
    { raw: [92, 110], expected: [10] }, { raw: [92, 92, 92, 110], expected: [92, 10] },
  ])("previews and applies actual escaped characters $raw without reparsing the resulting model", async ({ raw, expected }) => {
    const { text } = await mountSearch("TOKEN", { regex: true });
    fireEvent.change(screen.getByRole("textbox", { name: text.value }), { target: { value: String.fromCharCode(...raw) } });
    await preview(text, String.fromCharCode(...expected));
    fireEvent.click(screen.getByRole("button", { name: text.apply }));
    await waitFor(() => expect(codes(useAppStore.getState().editorTabs.find(tab => tab.path === "sample.txt")?.content ?? "MISSING")).toEqual(expected));
    const model = monaco.editor.getModel(monaco.Uri.parse(editorModelUri("sample.txt", leaves.root)))!;
    expect(codes(model.getValue())).toEqual(expected); await act(async () => { await model.undo(); }); expect(model.getValue()).toBe("TOKEN");
  });
  it("localizes the toggle and retains its session state after closing and reopening the search panel", async () => {
    const { view, text } = await mountSearch("foo Foo FOO", { matches: fooMatches() });
    fireEvent.click(screen.getByRole("button", { name: text.preserve }));
    view.rerender(<LanguageProvider locale="en-US"><WorkspaceSearchPanel /></LanguageProvider>);
    expect(screen.getByRole("button", { name: "Preserve Case" }).getAttribute("aria-pressed")).toBe("true");
    view.unmount(); render(<LanguageProvider locale="zh-CN"><WorkspaceSearchPanel /></LanguageProvider>);
    fireEvent.click(screen.getByText("替换", { selector: "summary" }));
    expect(screen.getByRole("button", { name: "保留大小写" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("checkbox", { name: "选择 sample.txt 第1行第5列" })).toHaveProperty("checked", true);
  });
});
