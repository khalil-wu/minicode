/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { create } from "zustand";
import * as monaco from "monaco-editor/editor/editor.api.js";
import { StandaloneServices } from "monaco-editor/editor/standalone/browser/standaloneServices.js";
import { ILanguageFeaturesService } from "monaco-editor/editor/common/services/languageFeatures.js";
import { EditorPreferencesSettings } from "./EditorPreferencesSettings";
import { ToastContainer } from "./ToastContainer";
import { LanguageProvider } from "../i18n";
import { useAppStore } from "../stores";
import { createEditorSlice } from "../stores/editor-slice";
import type { AppStore } from "../stores/types";
import { registerEditorSnippets } from "../panels/editor-snippets";
import { defaultWorkbenchPreferences, type CodeSnippet, type WorkbenchPreferences } from "../lib/workbench-preferences";

vi.hoisted(() => Object.defineProperty(window, "matchMedia", { configurable: true,
  value: () => ({ matches: false, media: "", addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }) }));

const key = "minicode.workbench.preferences";
const errorText = "无法保存编辑器设置，请检查存储空间后重试。";
const savedSnippet: CodeSnippet = { id: "saved-template", language: "typescript", prefix: "keptTemplate", body: "const kept = ${1:value};\n$0", description: "原有模板 中文" };
const authored = { prefix: "authoredTemplate", body: "function ${1:名称}(${2:value}) {\n\tconsole.log('$0', value);\n}\n", description: "完整说明 中文📌" };
const disposables: Array<{ dispose(): void }> = [];
let model: monaco.editor.ITextModel;
let savedPreferences: WorkbenchPreferences;
let protectedState: Pick<AppStore, "workingDirectory" | "conversationId" | "editorTabs" | "activeTabPath" | "activeEditorPath" | "editorOpenRequests" | "draft" | "messages">;

beforeEach(() => {
  localStorage.clear();
  savedPreferences = { ...defaultWorkbenchPreferences, tabSize: 8, insertSpaces: false, formatOnSave: true,
    wordWrap: false, minimap: false, lineNumbers: false, stickyScroll: false, previewTabs: false,
    aiModel: "selected-model", aiProvider: "selected-provider", aiMaxTokens: 128,
    speechLanguage: "en", dictationDictionary: ["kept word"], snippets: [{ ...savedSnippet }] };
  localStorage.setItem(key, JSON.stringify(savedPreferences));
  localStorage.setItem("unrelated-user-value", "DO-NOT-CLEAR");
  protectedState = { workingDirectory: "/owned-preferences", conversationId: "preferences-owner", draft: "UNSENT 草稿📌",
    messages: [], editorTabs: [{ id: "dirty-kept", path: "kept.ts", content: "const kept = 2;\n", original: "const kept = 1;\n", loading: false }],
    activeTabPath: "kept.ts", activeEditorPath: "kept.ts", editorOpenRequests: [] };
  useAppStore.setState({ ...protectedState, workbenchPreferences: savedPreferences, availableModels: ["selected-model"] });
  monaco.languages.register({ id: "typescript" });
  monaco.languages.register({ id: "python" });
  model = monaco.editor.createModel("const kept = 1;\n", "typescript", monaco.Uri.parse(`inmemory://preferences/${crypto.randomUUID()}/kept.ts`));
  model.pushStackElement();
  model.pushEditOperations([], [{ range: model.getFullModelRange(), text: "const kept = 2;\n" }], () => null);
  model.pushStackElement();
  disposables.push(model, registerEditorSnippets(monaco));
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  for (const disposable of disposables.splice(0).reverse()) disposable.dispose();
  localStorage.clear();
});

function openSettings(locale: "zh-CN" | "en-US" = "zh-CN") {
  render(<LanguageProvider locale={locale}><EditorPreferencesSettings><span>Existing appearance controls</span></EditorPreferencesSettings><ToastContainer /></LanguageProvider>);
  fireEvent.click(screen.getByRole("button", { name: locale === "zh-CN" ? "高级" : "Advanced", exact: true }));
  const summary = document.querySelector(".settings-detail-block > summary")!;
  fireEvent.click(summary);
}

function fillTemplate(language = "typescript") {
  if (language !== "typescript") {
    fireEvent.click(screen.getByRole("button", { name: /^模板语言/ }));
    fireEvent.click(screen.getByRole("option", { name: language }));
  }
  fireEvent.change(screen.getByRole("textbox", { name: "模板前缀" }), { target: { value: authored.prefix } });
  fireEvent.change(screen.getByRole("textbox", { name: "模板说明" }), { target: { value: authored.description } });
  fireEvent.change(screen.getByRole("textbox", { name: "模板正文" }), { target: { value: authored.body } });
}

function assertTemplateKept(language = "typescript") {
  expect(screen.getByRole("textbox", { name: "模板前缀" })).toHaveProperty("value", authored.prefix);
  expect(screen.getByRole("textbox", { name: "模板说明" })).toHaveProperty("value", authored.description);
  expect(screen.getByRole("textbox", { name: "模板正文" })).toHaveProperty("value", authored.body);
  expect(screen.getByRole("button", { name: /^模板语言/ }).textContent).toContain(language);
}

function rejectPreferenceWrite(name = "QuotaExceededError") {
  const setItem = Storage.prototype.setItem;
  let failed = true;
  const writes: string[] = [];
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, targetKey, value) {
    if (targetKey === key) {
      writes.push(value);
      if (failed) throw new DOMException("Controlled persistence boundary failure", name);
    }
    return setItem.call(this, targetKey, value);
  });
  return { writes, release: () => { failed = false; } };
}

function coldPreferences() {
  const cold = create<AppStore>()((...args) => ({ ...useAppStore.getState(), ...createEditorSlice(...args) }));
  return cold.getState().workbenchPreferences;
}

async function suggestions(language = "typescript") {
  const completionModel = language === "typescript" ? model
    : monaco.editor.createModel("", language, monaco.Uri.parse(`inmemory://preferences/${crypto.randomUUID()}/template.py`));
  if (completionModel !== model) disposables.push(completionModel);
  const providers = StandaloneServices.get(ILanguageFeaturesService).completionProvider.all(completionModel);
  const result = await Promise.all(providers.map(provider => provider.provideCompletionItems(completionModel, { lineNumber: 1, column: 1 },
    { triggerKind: monaco.languages.CompletionTriggerKind.Invoke }, new monaco.CancellationTokenSource().token)));
  return result.flatMap(value => value?.suggestions ?? []);
}

function assertProtectedState() {
  for (const field of Object.keys(protectedState) as Array<keyof typeof protectedState>) {
    expect(useAppStore.getState()[field]).toEqual(protectedState[field]);
  }
  expect(model.getValue()).toBe("const kept = 2;\n");
  expect(model.canUndo()).toBe(true);
  expect(localStorage.getItem("unrelated-user-value")).toBe("DO-NOT-CLEAR");
}

function assertFailedAndUnchanged(beforeVersion = model.getVersionId()) {
  expect(document.querySelector(".settings-appearance-advanced-body .settings-inline-error")?.textContent).toBe(errorText);
  expect(document.querySelectorAll(".toast-card[data-type=error]")).toHaveLength(1);
  expect(useAppStore.getState().workbenchPreferences).toBe(savedPreferences);
  expect(JSON.parse(localStorage.getItem(key)!)).toEqual(savedPreferences);
  expect(coldPreferences()).toEqual(savedPreferences);
  expect(model.getVersionId()).toBe(beforeVersion);
  assertProtectedState();
}

it.each(["typescript", "python"])("FE-EDITOR-PREFERENCES-PERSIST-FAILURE-DROPS-SNIPPET: preserves failed %s form input and retries through persistence, native snippet consumer and cold initialization", async language => {
  openSettings();
  fillTemplate(language);
  const fault = rejectPreferenceWrite();
  const beforeVersion = model.getVersionId();
  fireEvent.click(screen.getByRole("button", { name: "添加模板" }));
  assertFailedAndUnchanged(beforeVersion);
  assertTemplateKept(language);
  expect(fault.writes).toHaveLength(1);
  expect((await suggestions(language)).some(value => value.label === authored.prefix)).toBe(false);
  expect((await suggestions()).filter(value => value.label === savedSnippet.prefix)).toHaveLength(1);
  fault.release();
  fireEvent.click(screen.getByRole("button", { name: "添加模板" }));
  expect(fault.writes).toHaveLength(2);
  const preferences = useAppStore.getState().workbenchPreferences;
  const added = preferences.snippets.filter(value => value.prefix === authored.prefix);
  expect(added).toHaveLength(1);
  expect(added[0]).toMatchObject({ ...authored, language });
  expect(added[0].id).toBeTruthy();
  expect(preferences.snippets[0]).toEqual(savedSnippet);
  expect(JSON.parse(localStorage.getItem(key)!)).toEqual(preferences);
  expect(coldPreferences()).toEqual(preferences);
  const completion = (await suggestions(language)).filter(value => value.label === authored.prefix);
  expect(completion).toHaveLength(1);
  expect(completion[0]).toMatchObject({ insertText: authored.body, detail: authored.description,
    kind: monaco.languages.CompletionItemKind.Snippet, insertTextRules: monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet });
  expect(screen.getByRole("textbox", { name: "模板前缀" })).toHaveProperty("value", "");
  expect(screen.getByRole("textbox", { name: "模板说明" })).toHaveProperty("value", "");
  expect(screen.getByRole("textbox", { name: "模板正文" })).toHaveProperty("value", "");
  expect(document.querySelector(".settings-appearance-advanced-body .settings-inline-error")).toBeNull();
  await waitFor(() => expect(document.querySelectorAll(".toast-card[data-type=error]")).toHaveLength(0));
  expect(model.getVersionId()).toBe(beforeVersion);
  assertProtectedState();
  await model.undo();
  expect(model.getValue()).toBe("const kept = 1;\n");
  await model.redo();
  expect(model.getValue()).toBe("const kept = 2;\n");
});

it("keeps a failed deletion in the list, persisted bytes and real completion consumer, then retries without touching a pending template", async () => {
  openSettings(); fillTemplate("python");
  const fault = rejectPreferenceWrite();
  fireEvent.click(screen.getByRole("button", { name: `删除模板 ${savedSnippet.prefix}` }));
  assertFailedAndUnchanged(); assertTemplateKept("python");
  expect(screen.getByRole("button", { name: `删除模板 ${savedSnippet.prefix}` })).toBeTruthy();
  expect((await suggestions()).filter(value => value.label === savedSnippet.prefix)).toHaveLength(1);
  fault.release();
  fireEvent.click(screen.getByRole("button", { name: `删除模板 ${savedSnippet.prefix}` }));
  expect(useAppStore.getState().workbenchPreferences.snippets).toEqual([]);
  expect(coldPreferences().snippets).toEqual([]);
  expect((await suggestions()).some(value => value.label === savedSnippet.prefix)).toBe(false);
  expect(screen.queryByRole("button", { name: `删除模板 ${savedSnippet.prefix}` })).toBeNull();
  assertTemplateKept("python"); assertProtectedState();
});

it("keeps a failed boolean preference at its persisted value and applies the same control after storage recovers", () => {
  openSettings(); fillTemplate();
  const fault = rejectPreferenceWrite();
  const toggle = screen.getByRole("switch", { name: "保存时格式化" });
  fireEvent.click(toggle);
  assertFailedAndUnchanged(); assertTemplateKept();
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  fault.release();
  fireEvent.click(toggle);
  expect(useAppStore.getState().workbenchPreferences.formatOnSave).toBe(false);
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  expect(coldPreferences()).toEqual({ ...savedPreferences, formatOnSave: false });
  assertTemplateKept(); assertProtectedState();
});

it("keeps all failed reset values and retries only the editor defaults while retaining other preferences, snippets and pending form", async () => {
  openSettings(); fillTemplate();
  const fault = rejectPreferenceWrite();
  fireEvent.click(screen.getByRole("button", { name: "恢复编辑器默认设置" }));
  assertFailedAndUnchanged(); assertTemplateKept();
  fault.release();
  fireEvent.click(screen.getByRole("button", { name: "恢复编辑器默认设置" }));
  const keys = ["wordWrap", "minimap", "tabSize", "insertSpaces", "formatOnSave", "lineNumbers", "stickyScroll", "previewTabs"] as const;
  const expected = { ...savedPreferences, ...Object.fromEntries(keys.map(field => [field, defaultWorkbenchPreferences[field]])) };
  expect(useAppStore.getState().workbenchPreferences).toEqual(expected);
  expect(coldPreferences()).toEqual(expected);
  expect(JSON.parse(localStorage.getItem(key)!)).toEqual(expected);
  expect((await suggestions()).filter(value => value.label === savedSnippet.prefix)).toHaveLength(1);
  assertTemplateKept(); assertProtectedState();
});

it("returns failure for ignored-result callers, deduplicates repeated storage errors, and clears the notification on success", async () => {
  openSettings();
  const fault = rejectPreferenceWrite("SecurityError");
  let first: unknown; let second: unknown;
  act(() => {
    first = useAppStore.getState().setWorkbenchPreferences({ aiEnabled: true });
    second = useAppStore.getState().setWorkbenchPreferences({ aiEnabled: true });
  });
  expect(first).toBe(false); expect(second).toBe(false);
  expect(document.querySelectorAll(".toast-card[data-type=error]")).toHaveLength(1);
  expect(document.querySelector(".toast-message")?.textContent).toBe(errorText);
  expect(useAppStore.getState().workbenchPreferences).toBe(savedPreferences);
  expect(coldPreferences()).toEqual(savedPreferences);
  fault.release();
  let result: unknown;
  act(() => { result = useAppStore.getState().setWorkbenchPreferences({ aiEnabled: true }); });
  expect(result).toBe(true);
  expect(coldPreferences().aiEnabled).toBe(true);
  await waitFor(() => expect(document.querySelectorAll(".toast-card[data-type=error]")).toHaveLength(0));
  assertProtectedState();
});

it("shows localized retry feedback when the real persistence boundary fails", () => {
  openSettings("en-US");
  rejectPreferenceWrite();
  fireEvent.click(screen.getByRole("switch", { name: "Format on save" }));
  const message = "Could not save editor settings. Check storage space and try again.";
  expect(document.querySelector(".settings-appearance-advanced-body .settings-inline-error")?.textContent).toBe(message);
  expect(document.querySelector(".toast-message")?.textContent).toBe(message);
  expect(useAppStore.getState().workbenchPreferences).toBe(savedPreferences);
  assertProtectedState();
});

it("W7FE3-07: exposes 33+ snippet languages including wildcard (*) and trims snippet prefix on submit", async () => {
  openSettings("en-US");
  const details = document.querySelector(".settings-detail-block") as HTMLDetailsElement;
  details.open = true;
  const langBtn = within(details).getByRole("button", { name: /Snippet language|模板语言/ });
  fireEvent.click(langBtn);
  const options = await screen.findAllByRole("option");
  expect(options.length).toBeGreaterThanOrEqual(33);
  expect(options.some((opt) => /All languages \(\*\)/.test(opt.textContent || ""))).toBe(true);
  expect(options.some((opt) => /rust/i.test(opt.textContent || ""))).toBe(true);
  fireEvent.click(options.find((opt) => /All languages \(\*\)/.test(opt.textContent || ""))!);

  fireEvent.change(within(details).getByRole("textbox", { name: /Snippet prefix|模板前缀/ }), { target: { value: "   mylog   " } });
  fireEvent.change(within(details).getByRole("textbox", { name: /Snippet description|模板说明/ }), { target: { value: "  Debug log  " } });
  fireEvent.change(within(details).getByRole("textbox", { name: /Snippet body|模板正文/ }), { target: { value: "console.log($1);" } });
  fireEvent.click(within(details).getByRole("button", { name: /Add snippet|添加模板/ }));
  const snippets = useAppStore.getState().workbenchPreferences.snippets;
  expect(snippets.some((s) => s.prefix === "mylog" && s.description === "Debug log" && s.language === "*")).toBe(true);
});
