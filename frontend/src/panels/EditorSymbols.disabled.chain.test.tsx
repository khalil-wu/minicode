/* @vitest-environment jsdom */
import { useState } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as Monaco from "monaco-editor/editor/editor.api.js";
import { isCancellationError } from "monaco-editor/base/common/errors.js";
import { StandaloneServices } from "monaco-editor/editor/standalone/browser/standaloneServices.js";
import { ILanguageFeaturesService } from "monaco-editor/editor/common/services/languageFeatures.js";
import { EditorSymbols } from "./EditorSymbols";
import { registerEditorLanguageServices, releaseEditorLanguageClient, requestEditorLanguage } from "./editor-language-client";
import { documentSymbols, formatEditorModel } from "./editor-native-services";
import { getEditorLanguageDisabled } from "./editor-language-disabled";
import { LanguageProvider } from "../i18n";
import { ToastContainer } from "../overlays/ToastContainer";
import { bindWorkspaceOwnerRuntime } from "../protocol/workspace-owner";
import { useAppStore } from "../stores";

vi.hoisted(() => {
  Object.defineProperty(document, "queryCommandSupported", { configurable: true, value: () => false });
  Object.defineProperty(globalThis, "CSS", { configurable: true, value: { escape: (value: string) => value } });
  Object.defineProperty(window, "matchMedia", { configurable: true,
    value: () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }) });
});
const root = "/disabled-outline";
let registration: Monaco.IDisposable;
let model: Monaco.editor.ITextModel;
let response: { result: unknown; disabled?: boolean; disabled_reason?: string };
const sourceFiles = () => [];
let owner = { session_id: "outline-session", conversation_id: "outline-chat", workspace_root: root };
const symbol = { name: "hello", kind: 12, range: { start: { line: 0, character: 0 }, end: { line: 1, character: 14 } },
  selectionRange: { start: { line: 0, character: 4 }, end: { line: 0, character: 9 } } };

function OutlineEntry() {
  const [open, setOpen] = useState(false);
  return <><button onClick={() => setOpen(true)}>文件大纲</button>{open && <EditorSymbols monaco={Monaco} workspaceRoot={root}
    path={model.uri.toString()} project={false} sourceFiles={sourceFiles} onClose={() => setOpen(false)} />}</>;
}
beforeEach(async () => {
  await import("monaco-editor/languages/definitions/python/register.js");
  owner = { session_id: "outline-session", conversation_id: "outline-chat", workspace_root: root };
  bindWorkspaceOwnerRuntime(() => owner);
  useAppStore.setState({ workingDirectory: root, conversationId: owner.conversation_id, draft: "UNSENT-DRAFT", editorTabs: [], settingsOpen: false });
  response = { result: [symbol] };
  vi.stubGlobal("fetch", vi.fn(async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? "{}"));
    return new Response(JSON.stringify(body.method === "documentSymbol" || body.method === "formatting" ? response : { result: [] }), { status: 200 });
  }));
  registration = registerEditorLanguageServices(Monaco);
  model = Monaco.editor.createModel("def hello():\n    return 42\n", "python", Monaco.Uri.parse(`file://${root}/hello.py`));
});
afterEach(async () => {
  cleanup();
  registration.dispose();
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200 })));
  Monaco.editor.getModels().forEach(m => m.dispose());
  await releaseEditorLanguageClient(Monaco);
  bindWorkspaceOwnerRuntime(() => undefined);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each([
  ["global_disabled", "代码导航已全局关闭。请在代码导航设置中重新启用。"],
  ["project_disabled", "当前项目的代码导航已关闭。请在代码导航设置中重新启用。"],
  ["language_disabled", "该语言服务已关闭。请在代码导航设置中重新启用。"],
])("shows %s through the actual symbol registry and offers code navigation settings", async (reason, message) => {
  render(<LanguageProvider locale="zh-CN"><OutlineEntry /></LanguageProvider>);
  fireEvent.click(screen.getByRole("button", { name: "文件大纲" }));
  expect(await screen.findByRole("option", { name: /hello/ })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "关闭大纲" }));
  response = { result: [], disabled: true, disabled_reason: reason };
  const content = model.getValue(), version = model.getVersionId();
  fireEvent.click(screen.getByRole("button", { name: "文件大纲" }));
  expect(await screen.findByText(message)).toBeTruthy();
  expect(screen.queryByText("没有匹配的符号。")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "代码导航" }));
  expect(useAppStore.getState()).toMatchObject({ settingsOpen: true, settingsTab: "codeReview", draft: "UNSENT-DRAFT" });
  expect(model.getValue()).toBe(content);
  expect(model.getVersionId()).toBe(version);
});

it("recovers on reopen after enabling, and distinguishes genuinely empty symbol results", async () => {
  response = { result: [], disabled: true, disabled_reason: "language_disabled" };
  render(<OutlineEntry />);
  fireEvent.click(screen.getByRole("button", { name: "文件大纲" }));
  await screen.findByText("该语言服务已关闭。请在代码导航设置中重新启用。");
  fireEvent.click(screen.getByRole("button", { name: "关闭大纲" }));
  response = { result: [symbol] };
  fireEvent.click(screen.getByRole("button", { name: "文件大纲" }));
  expect(await screen.findByRole("option", { name: /hello/ })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "关闭大纲" }));
  response = { result: [] };
  fireEvent.click(screen.getByRole("button", { name: "文件大纲" }));
  expect(await screen.findByText("没有匹配的符号。")).toBeTruthy();
  expect(screen.queryByText("该语言服务已关闭。请在代码导航设置中重新启用。")).toBeNull();
});

it("keeps the disabled reason localized when language changes with the outline open", async () => {
  response = { result: [], disabled: true, disabled_reason: "project_disabled" };
  const view = render(<LanguageProvider locale="zh-CN"><OutlineEntry /></LanguageProvider>);
  fireEvent.click(screen.getByRole("button", { name: "文件大纲" }));
  await screen.findByText("当前项目的代码导航已关闭。请在代码导航设置中重新启用。");
  view.rerender(<LanguageProvider locale="en-US"><OutlineEntry /></LanguageProvider>);
  expect(await screen.findByText("Code navigation is disabled for this project. Enable it in Code navigation settings.")).toBeTruthy();
});

it.each(["workspace", "conversation"])("retires a late disabled response when %s ownership changes", async kind => {
  let finish!: (response: Response) => void;
  vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(resolve => { finish = resolve; })));
  const pending = requestEditorLanguage(Monaco, model, "documentSymbol");
  const rejected = expect(pending).rejects.toSatisfy(isCancellationError);
  await vi.waitFor(() => expect(finish).toBeDefined());
  if (kind === "workspace") useAppStore.setState({ workingDirectory: "/another-workspace" });
  else owner = { ...owner, conversation_id: "another-chat" };
  finish(new Response(JSON.stringify({ result: [], disabled: true, disabled_reason: "project_disabled" }), { status: 200 }));
  await rejected;
});

it("reports disabled formatting without touching text or Undo", async () => {
  response = { result: [], disabled: true, disabled_reason: "language_disabled" };
  render(<LanguageProvider locale="zh-CN"><ToastContainer /></LanguageProvider>);
  model.pushStackElement();
  model.pushEditOperations([], [{ range: new Monaco.Range(1, 1, 1, 1), text: "# dirty\n" }], () => null);
  model.pushStackElement();
  const content = model.getValue(), version = model.getVersionId();
  await expect(formatEditorModel(Monaco, model)).resolves.toBeUndefined();
  expect(await screen.findByText("该语言服务已关闭。请在代码导航设置中重新启用。")).toBeTruthy();
  expect(model.getValue()).toBe(content);
  expect(model.getVersionId()).toBe(version);
  await model.undo();
  expect(model.getValue()).toBe("def hello():\n    return 42\n");
});

it.each(["global_disabled", "project_disabled", "language_disabled"])("keeps background symbols silent while the active consumer reports %s", async reason => {
  render(<ToastContainer />);
  const features = StandaloneServices.get(ILanguageFeaturesService) as unknown as {
    documentSymbolProvider: { ordered(model: Monaco.editor.ITextModel): Monaco.languages.DocumentSymbolProvider[] };
  };
  const provider = features.documentSymbolProvider.ordered(model)[0];
  const cancellation = new Monaco.CancellationTokenSource();
  try {
    for (const result of [[], null]) {
      response = { result, disabled: true, disabled_reason: reason };
      const background = await provider.provideDocumentSymbols(model, cancellation.token);
      expect(background).toEqual([]);
      expect(getEditorLanguageDisabled(background)).toMatchObject({ reason, language: "python", workspaceRoot: root });
      await expect(documentSymbols(model, cancellation.token)).rejects.toMatchObject({ name: "EditorLanguageDisabledError", reason });
    }
    await act(async () => {});
    expect(screen.queryByText(/已关闭|disabled/)).toBeNull();
  } finally { cancellation.dispose(); }
});

it.each(["definition", "references", "rename"])("reports active %s as cancellation to Monaco after showing the reason", async method => {
  render(<LanguageProvider locale="zh-CN"><ToastContainer /></LanguageProvider>);
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ result: null, disabled: true, disabled_reason: "project_disabled" }), { status: 200 })));
  const features = StandaloneServices.get(ILanguageFeaturesService) as unknown as {
    definitionProvider: { ordered(model: Monaco.editor.ITextModel): Monaco.languages.DefinitionProvider[] };
    referenceProvider: { ordered(model: Monaco.editor.ITextModel): Monaco.languages.ReferenceProvider[] };
    renameProvider: { ordered(model: Monaco.editor.ITextModel): Monaco.languages.RenameProvider[] };
  };
  const token = new Monaco.CancellationTokenSource();
  const position = { lineNumber: 1, column: 5 };
  try {
    await expect(requestEditorLanguage(Monaco, model, method)).rejects.toMatchObject({ name: "EditorLanguageDisabledError" });
    const pending = method === "definition" ? features.definitionProvider.ordered(model)[0].provideDefinition(model, position, token.token)
      : method === "references" ? features.referenceProvider.ordered(model)[0].provideReferences(model, position, { includeDeclaration: true }, token.token)
      : features.renameProvider.ordered(model)[0].provideRenameEdits(model, position, "renamed", token.token);
    await expect(Promise.resolve(pending)).rejects.toSatisfy(isCancellationError);
    expect(await screen.findByText("当前项目的代码导航已关闭。请在代码导航设置中重新启用。")).toBeTruthy();
  } finally { token.dispose(); }
});

it("keeps disabled diagnostics, completion, hover and signature requests silent", async () => {
  render(<ToastContainer />);
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ result: [], disabled: true, disabled_reason: "global_disabled" }), { status: 200 })));
  for (const method of ["diagnostics", "completion", "hover", "signatureHelp"]) {
    expect(await requestEditorLanguage(Monaco, model, method)).toEqual([]);
  }
  await act(async () => {});
  expect(screen.queryByText(/已关闭|disabled/)).toBeNull();
});
