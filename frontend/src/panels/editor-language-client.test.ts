/* @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Monaco from "monaco-editor/editor/editor.api.js";
import { EXECUTE_LSP_CODE_ACTION_COMMAND, registerEditorLanguageServices, requestEditorLanguage, requestWorkspaceSymbols, releaseEditorLanguageClient } from "./editor-language-client";
import { stopCodeNavigationServer, updateCodeNavigationSettings } from "../protocol/code-navigation-settings";
import { useAppStore } from "../stores";
import { editorModelUri } from "./monaco-language-services";
import { isCancellationError } from "monaco-editor/base/common/errors.js";
import { IBulkEditService, type BulkEditService } from "monaco-editor/editor/browser/services/bulkEditService.js";
import { ICommandService, type CommandService } from "monaco-editor/platform/commands/common/commands.js";
import { StandaloneServices } from "monaco-editor/editor/standalone/browser/standaloneServices.js";
import { installStandaloneBulkEditSnippetSupport } from "./workspace-bulk-edit-undo";
import { bindWorkspaceOwnerRuntime } from "../protocol/workspace-owner";

vi.hoisted(() => {
  Object.defineProperty(document, "queryCommandSupported", { configurable: true, value: () => false });
  Object.defineProperty(globalThis, "CSS", { configurable: true, value: { escape: (value: string) => value } });
  Object.defineProperty(window, "matchMedia", { configurable: true,
    value: () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }) });
});

const captured = new Map<string, Monaco.languages.CompletionItemProvider>();
const symbols = new Map<string, Monaco.languages.DocumentSymbolProvider>();
const codeActions = new Map<string, Monaco.languages.CodeActionProvider>();
const renames = new Map<string, Monaco.languages.RenameProvider>();
let registration: Monaco.IDisposable;
beforeEach(() => {
  window.__MINICODE_RUNTIME__ = { windowOwnerId: "secondary-1", windowInstanceId: "native-language-window", windowBindingToken: "native-language-proof" };
  useAppStore.setState({ workingDirectory: "/cpp-editor-test" });
  const real = Monaco.languages.registerCompletionItemProvider;
  vi.spyOn(Monaco.languages, "registerCompletionItemProvider").mockImplementation((selector, provider) => {
    if (typeof selector === "string") captured.set(selector, provider);
    return real(selector, provider);
  });
  const realSymbols = Monaco.languages.registerDocumentSymbolProvider;
  vi.spyOn(Monaco.languages, "registerDocumentSymbolProvider").mockImplementation((selector, provider) => {
    if (typeof selector === "string") symbols.set(selector, provider);
    return realSymbols(selector, provider);
  });
  const realCodeActions = Monaco.languages.registerCodeActionProvider;
  vi.spyOn(Monaco.languages, "registerCodeActionProvider").mockImplementation((selector, provider) => {
    if (typeof selector === "string") codeActions.set(selector, provider);
    return realCodeActions(selector, provider);
  });
  const realRenames = Monaco.languages.registerRenameProvider;
  vi.spyOn(Monaco.languages, "registerRenameProvider").mockImplementation((selector, provider) => {
    if (typeof selector === "string") renames.set(selector, provider);
    return realRenames(selector, provider);
  });
  installStandaloneBulkEditSnippetSupport();
  registration = registerEditorLanguageServices(Monaco);
});
afterEach(async () => {
  registration.dispose();
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200 })));
  Monaco.editor.getModels().forEach((model) => model.dispose());
  await releaseEditorLanguageClient(Monaco);
  captured.clear();
  symbols.clear();
  codeActions.clear();
  renames.clear();
  bindWorkspaceOwnerRuntime(() => undefined);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete window.__MINICODE_RUNTIME__;
});

describe("native C/C++ Monaco provider bridge", () => {
  it("proves the captured native instance on query, explicit model close and renderer release", async () => {
    const model = Monaco.editor.createModel("value = 1", "python", Monaco.Uri.parse(editorModelUri("bound.py", "/cpp-editor-test")));
    const bodies: Array<Record<string, unknown>> = [];
    const proofs: Array<string | null> = [];
    vi.stubGlobal("fetch", vi.fn(async (_url, init) => {
      bodies.push(JSON.parse(init.body));
      proofs.push(new Headers(init.headers).get("x-minicode-window-binding-token"));
      return new Response(JSON.stringify({ result: [] }), { status: 200 });
    }));
    await requestEditorLanguage(Monaco, model, "hover");
    model.dispose();
    await vi.waitFor(() => expect(bodies.some(body => body.action === "close")).toBe(true));
    await releaseEditorLanguageClient(Monaco);
    expect(bodies.map(body => body.action ?? body.method)).toEqual(["hover", "close", "release"]);
    for (const body of bodies) {
      expect(body).toMatchObject({ window_owner_id: "secondary-1", window_instance_id: "native-language-window" });
      expect(body).not.toHaveProperty("window_binding_token");
    }
    expect(proofs).toEqual(["native-language-proof", "native-language-proof", "native-language-proof"]);
  });
  it("maps both LSP document-symbol result variants without inventing ranges", async () => {
    const model = Monaco.editor.createModel("class Ledger:\n    def total(self):\n        return 42\n", "python", Monaco.Uri.parse(editorModelUri("ledger.py", "/cpp-editor-test")));
    const range = { start: { line: 0, character: 0 }, end: { line: 2, character: 17 } };
    const selection = { start: { line: 0, character: 6 }, end: { line: 0, character: 12 } };
    const childRange = { start: { line: 1, character: 4 }, end: { line: 2, character: 17 } };
    const provider = symbols.get("python")!;
    const token = new Monaco.CancellationTokenSource();
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ result: [{ name: "Ledger", kind: 5, range, selectionRange: selection,
      children: [{ name: "total", kind: 6, range: childRange, selectionRange: childRange }] }] }), { status: 200 })));
    const hierarchical = await provider.provideDocumentSymbols(model, token.token);
    expect(hierarchical![0]).toMatchObject({ name: "Ledger", kind: Monaco.languages.SymbolKind.Class,
      range: { startLineNumber: 1, startColumn: 1, endLineNumber: 3, endColumn: 18 },
      selectionRange: { startLineNumber: 1, startColumn: 7, endLineNumber: 1, endColumn: 13 },
      children: [{ name: "total", kind: Monaco.languages.SymbolKind.Method }] });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ result: [{ name: "total", kind: 6, containerName: "Ledger",
      location: { uri: model.uri.toString(), range: childRange } }] }), { status: 200 })));
    const flat = await provider.provideDocumentSymbols(model, token.token);
    expect(flat![0]).toMatchObject({ name: "total", detail: "Ledger", kind: Monaco.languages.SymbolKind.Method,
      range: { startLineNumber: 2, startColumn: 5, endLineNumber: 3, endColumn: 18 },
      selectionRange: { startLineNumber: 2, startColumn: 5, endLineNumber: 3, endColumn: 18 } });
    token.dispose();
  });

  it("does not launch an already-cancelled Monaco request", async () => {
    const model = Monaco.editor.createModel("value = 1", "python", Monaco.Uri.parse(editorModelUri("cancelled.py", "/cpp-editor-test")));
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const token = new Monaco.CancellationTokenSource();
    token.cancel();
    await expect(symbols.get("python")!.provideDocumentSymbols(model, token.token)).rejects.toSatisfy(isCancellationError);
    expect(fetch).not.toHaveBeenCalled();
    token.dispose();
  });

  it("preserves Monaco cancellation through the pending response body", async () => {
    const model = Monaco.editor.createModel("value = 1", "python", Monaco.Uri.parse(editorModelUri("body.py", "/cpp-editor-test")));
    let signal!: AbortSignal;
    let body!: ReadableStreamDefaultController<Uint8Array>;
    vi.stubGlobal("fetch", vi.fn(async (_url, init) => {
      signal = init.signal;
      const stream = new ReadableStream<Uint8Array>({ start(controller) { body = controller; } });
      signal.addEventListener("abort", () => body.error(new DOMException("fetch body aborted", "AbortError")), { once: true });
      return new Response(stream, { status: 200 });
    }));
    const token = new Monaco.CancellationTokenSource();
    const request = symbols.get("python")!.provideDocumentSymbols(model, token.token);
    const cancelled = expect(request).rejects.toSatisfy(isCancellationError);
    await vi.waitFor(() => expect(signal).toBeDefined());
    token.cancel();
    await cancelled;
    expect(isCancellationError(signal.reason)).toBe(true);
    token.dispose();
  });

  it("propagates server failures instead of treating them as cancelled or empty outlines", async () => {
    const model = Monaco.editor.createModel("value = 1", "python", Monaco.Uri.parse(editorModelUri("failure.py", "/cpp-editor-test")));
    vi.stubGlobal("fetch", vi.fn(async () => new Response('{"detail":"language server failed"}', { status: 500 })));
    const token = new Monaco.CancellationTokenSource();
    await expect(symbols.get("python")!.provideDocumentSymbols(model, token.token)).rejects.toThrow("language server failed");
    token.dispose();
  });

  it("triggers at # and maps native include edits and snippets while sending unsaved C++ and header buffers", async () => {
    await import("monaco-editor/languages/definitions/cpp/register.js");
    const model = Monaco.editor.createModel("#", "cpp", Monaco.Uri.parse(editorModelUri("main.cpp", "/cpp-editor-test")));
    const header = Monaco.editor.createModel("int unsaved_header_function();", "c", Monaco.Uri.parse(editorModelUri("local.h", "/cpp-editor-test")));
    const fetch = vi.fn(async (_url, init) => {
      expect(JSON.parse(init.body)).toMatchObject({ method: "completion", line: 0, character: 1,
        documents: [{ path: "main.cpp", content: "#", language: "cpp" },
          { path: "local.h", content: "int unsaved_header_function();", language: "c" }] });
      return new Response(JSON.stringify({ result: { isIncomplete: false, items: [{
        label: " include <header>", kind: 15, insertTextFormat: 2, filterText: "include",
        textEdit: { range: { start: { line: 0, character: 1 }, end: { line: 0, character: 1 } }, newText: "include <$0>" },
      }] } }), { status: 200, headers: { "content-type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetch);
    const provider = captured.get("cpp")!;
    expect(provider.triggerCharacters).toEqual(expect.arrayContaining(["#", "<", '"', "/", ">", ":"]));
    const token = new Monaco.CancellationTokenSource();
    const result = await provider.provideCompletionItems(model, { lineNumber: 1, column: 2 }, { triggerKind: Monaco.languages.CompletionTriggerKind.TriggerCharacter, triggerCharacter: "#" }, token.token);
    token.dispose();
    expect(result!.suggestions[0]).toMatchObject({ insertText: "include <$0>", insertTextRules: Monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet,
      range: { startLineNumber: 1, endLineNumber: 1, startColumn: 2, endColumn: 2 } });
    model.pushEditOperations([], [{ range: result!.suggestions[0].range as Monaco.IRange, text: "include <iostream>" }], () => null);
    expect(model.getValue()).toBe("#include <iostream>");
    expect(header.getValue()).toBe("int unsaved_header_function();");
  });

  it("sends explicit close for a disposed model while retaining hidden owned buffers", async () => {
    const discarded = Monaco.editor.createModel('value = "discarded"', "python", Monaco.Uri.parse(editorModelUri("a.py", "/cpp-editor-test")));
    const reader = Monaco.editor.createModel("from a import value\nvalue", "python", Monaco.Uri.parse(editorModelUri("b.py", "/cpp-editor-test")));
    const hidden = Monaco.editor.createModel('kept = "unsaved"', "python", Monaco.Uri.parse(editorModelUri("hidden.py", "/cpp-editor-test")));
    const bodies: Array<Record<string, any>> = [];
    vi.stubGlobal("fetch", vi.fn(async (_url, init) => {
      bodies.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ result: [] }), { status: 200 });
    }));
    await requestEditorLanguage(Monaco, reader, "hover");
    const first = bodies.find((body) => body.method === "hover")!;
    const discardedId = first.documents.find((document: any) => document.path === "a.py").document_id;
    const hiddenSnapshot = first.documents.find((document: any) => document.path === "hidden.py");
    expect(hiddenSnapshot.content).toBe('kept = "unsaved"');
    discarded.dispose();
    await vi.waitFor(() => expect(bodies.some((body) => body.action === "close" && body.document_ids.includes(discardedId))).toBe(true));
    await requestEditorLanguage(Monaco, reader, "hover");
    const last = bodies.filter((body) => body.method === "hover").at(-1)!;
    expect(last.client_id).toBe(first.client_id);
    expect(last.snapshot_revision).toBeGreaterThan(first.snapshot_revision);
    // The backend keeps owned documents until explicit close; unchanged peers need not be resent.
    expect(last.documents.map((document: any) => document.path)).toContain("b.py");
    const retainedSnapshot = last.documents.find((document: any) => document.path === "hidden.py");
    if (retainedSnapshot) expect(retainedSnapshot).toMatchObject({ document_id: hiddenSnapshot.document_id, content: hiddenSnapshot.content });
    expect(bodies.filter((body) => body.action === "close").flatMap((body) => body.document_ids)).not.toContain(hiddenSnapshot.document_id);
    expect(last.documents.some((document: any) => document.document_id === discardedId)).toBe(false);
    expect(hidden.getValue()).toBe('kept = "unsaved"');
    hidden.setValue('kept = "updated while hidden"');
    await requestEditorLanguage(Monaco, reader, "hover");
    const updated = bodies.filter((body) => body.method === "hover").at(-1)!;
    expect(updated.documents).toEqual(expect.arrayContaining([expect.objectContaining({
      path: "hidden.py", document_id: hiddenSnapshot.document_id, content: 'kept = "updated while hidden"',
      model_version: hidden.getVersionId(),
    })]));
  });

  it("cancels an in-flight query when one of its context models is discarded", async () => {
    const dependency = Monaco.editor.createModel('value = "old"', "python", Monaco.Uri.parse(editorModelUri("dependency.py", "/cpp-editor-test")));
    const model = Monaco.editor.createModel("from dependency import value", "python", Monaco.Uri.parse(editorModelUri("dependent.py", "/cpp-editor-test")));
    let querySignal: AbortSignal | undefined;
    vi.stubGlobal("fetch", vi.fn(async (_url, init) => {
      if (JSON.parse(init.body).action) return new Response("{}", { status: 200 });
      querySignal = init.signal;
      return await new Promise<Response>((_resolve, reject) => querySignal!.addEventListener("abort", () => reject(querySignal!.reason), { once: true }));
    }));
    const query = requestEditorLanguage(Monaco, model, "hover");
    const cancelled = expect(query).rejects.toSatisfy(isCancellationError);
    await vi.waitFor(() => expect(querySignal).toBeDefined());
    dependency.dispose();
    await cancelled;
    expect(querySignal!.aborted).toBe(true);
    expect(model.isDisposed()).toBe(false);
  });

  it("uses a new renderer client after release even when the same model remains owned", async () => {
    const model = Monaco.editor.createModel("value = 1", "python", Monaco.Uri.parse(editorModelUri("retained.py", "/cpp-editor-test")));
    const bodies: Array<Record<string, any>> = [];
    vi.stubGlobal("fetch", vi.fn(async (_url, init) => {
      bodies.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ result: [] }), { status: 200 });
    }));
    await requestEditorLanguage(Monaco, model, "hover");
    await releaseEditorLanguageClient(Monaco);
    await requestEditorLanguage(Monaco, model, "hover");
    const requests = bodies.filter((body) => body.method === "hover");
    expect(requests[1].client_id).not.toBe(requests[0].client_id);
    expect(requests[1].documents[0].document_id).not.toBe(requests[0].documents[0].document_id);
    expect(model.getValue()).toBe("value = 1");
  });

  it("clears diagnostics markers when code navigation is disabled and reports disabled rename", async () => {
    await import("monaco-editor/languages/definitions/python/register.js");
    vi.useFakeTimers();
    try {
      const model = Monaco.editor.createModel("x = 1", "python", Monaco.Uri.parse(editorModelUri("nav.py", "/cpp-editor-test")));
      Monaco.editor.setModelMarkers(model, "minicode-language", [{
        startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 2,
        message: "Old diagnostic", severity: Monaco.MarkerSeverity.Error,
      }]);
      expect(Monaco.editor.getModelMarkers({ resource: model.uri })).toHaveLength(1);

      vi.stubGlobal("fetch", vi.fn(async (_url, init) => {
        const body = JSON.parse(String(init.body));
        if (body.method === "diagnostics") {
          return new Response(JSON.stringify({ result: [], disabled: true, disabled_reason: "project_disabled" }), { status: 200 });
        }
        return new Response(JSON.stringify({ result: {}, disabled: true }), { status: 200 });
      }));

      window.dispatchEvent(new CustomEvent("code-navigation:settings-changed"));
      await vi.advanceTimersByTimeAsync(550);
      await vi.waitFor(() => expect(Monaco.editor.getModelMarkers({ resource: model.uri })).toHaveLength(0));

      const renameResult = requestEditorLanguage<{ changes?: Record<string, unknown[]>; documentChanges?: unknown[] }>(
        Monaco,
        model,
        "rename",
        { lineNumber: 1, column: 1 },
        { new_name: "y" },
      );
      await expect(renameResult).rejects.toMatchObject({ name: "EditorLanguageDisabledError", reason: "language_disabled" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("FE-CODE-NAV-STOP-SELF-RESTART: stops matching diagnostics without self-restarting on idle, ignores unrelated language updates, and restarts on demand on real edits", async () => {
    await import("monaco-editor/languages/definitions/python/register.js");
    await import("monaco-editor/languages/definitions/yaml/register.js");
    vi.useFakeTimers();
    const statusRefreshes: number[] = [];
    const onStatusRefresh = () => statusRefreshes.push(Date.now());
    window.addEventListener("code-navigation:status-refresh", onStatusRefresh);
    try {
      const pyModel = Monaco.editor.createModel("x: int = 'bad'", "python", Monaco.Uri.parse(editorModelUri("code.py", "/cpp-editor-test")));
      const yamlModel = Monaco.editor.createModel("key: [", "yaml", Monaco.Uri.parse(editorModelUri("config.yaml", "/cpp-editor-test")));
      const languageCalls: Array<{ path: string; method: string }> = [];
      let yamlEnabled = true;
      let pyEnabled = true;

      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const pathname = new URL(String(input), "http://localhost").pathname;
        if (pathname === "/api/settings/code-navigation/servers/stop") {
          return new Response(JSON.stringify({
            host_id: "local",
            enabled: true,
            projects: [],
            languages: [
              { id: "python", label: "Python", server_id: "pyright", server_name: "Pyright", enabled: pyEnabled },
              { id: "yaml", label: "YAML", server_id: "yaml-language-server", server_name: "YAML Language Server", enabled: yamlEnabled },
            ],
            servers: [
              { id: "pyright", name: "Pyright", languages: ["Python"], version: "1.1.414", installed: true, status: "installed", running_count: 0, path: null, can_remove: false },
            ],
          }), { status: 200 });
        }
        if (pathname === "/api/settings/code-navigation") {
          const body = JSON.parse(String(init?.body ?? "{}")) as { language?: { id: string; enabled: boolean } };
          if (body.language?.id === "yaml") yamlEnabled = body.language.enabled;
          if (body.language?.id === "python") pyEnabled = body.language.enabled;
          return new Response(JSON.stringify({
            host_id: "local",
            enabled: true,
            projects: [],
            languages: [
              { id: "python", label: "Python", server_id: "pyright", server_name: "Pyright", enabled: pyEnabled },
              { id: "yaml", label: "YAML", server_id: "yaml-language-server", server_name: "YAML Language Server", enabled: yamlEnabled },
            ],
            servers: [],
          }), { status: 200 });
        }
        const body = JSON.parse(String(init?.body ?? "{}")) as { method: string; documents: Array<{ path: string; language: string }> };
        const primary = body.documents[0];
        languageCalls.push({ path: primary.path, method: body.method });
        const enabled = primary.language === "python" ? pyEnabled : yamlEnabled;
        if (!enabled) return new Response(JSON.stringify({ result: [], disabled: true }), { status: 200 });
        return new Response(JSON.stringify({
          result: [{
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } },
            message: `${primary.language} diagnostic`,
            severity: 1,
          }],
        }), { status: 200 });
      }));

      await vi.advanceTimersByTimeAsync(550);
      await vi.waitFor(() => {
        expect(Monaco.editor.getModelMarkers({ resource: pyModel.uri })).toHaveLength(1);
        expect(Monaco.editor.getModelMarkers({ resource: yamlModel.uri })).toHaveLength(1);
      });

      // Trigger a pending scan timer on code.py, then click Stop Pyright.
      pyModel.pushEditOperations([], [{ range: new Monaco.Range(1, 1, 1, 1), text: " " }], () => null);
      languageCalls.length = 0;

      await stopCodeNavigationServer("pyright", "local", "/cpp-editor-test");
      expect(Monaco.editor.getModelMarkers({ resource: pyModel.uri })).toHaveLength(0);
      expect(Monaco.editor.getModelMarkers({ resource: yamlModel.uri })).toHaveLength(1);

      // Idle wait >2s must trigger 0 Python/YAML diagnostics calls (no self-restart).
      await vi.advanceTimersByTimeAsync(2500);
      expect(languageCalls).toHaveLength(0);
      expect(statusRefreshes).toHaveLength(0);

      // Toggling an unrelated language (YAML) scans YAML without waking stopped Pyright.
      await updateCodeNavigationSettings({ host_id: "local", workspace_root: "/cpp-editor-test", language: { id: "yaml", enabled: false } });
      await vi.advanceTimersByTimeAsync(550);
      await vi.waitFor(() => expect(Monaco.editor.getModelMarkers({ resource: yamlModel.uri })).toHaveLength(0));
      expect(languageCalls.every((entry) => entry.path === "config.yaml")).toBe(true);
      expect(languageCalls.some((entry) => entry.path === "code.py")).toBe(false);

      // Real edit in code.py restarts Python diagnostics on demand and notifies status refresh.
      languageCalls.length = 0;
      pyModel.pushEditOperations([], [{ range: new Monaco.Range(1, 1, 1, 1), text: "# edited\n" }], () => null);
      await vi.advanceTimersByTimeAsync(550);
      await vi.waitFor(() => expect(Monaco.editor.getModelMarkers({ resource: pyModel.uri })).toHaveLength(1));
      expect(languageCalls.some((entry) => entry.path === "code.py" && entry.method === "diagnostics")).toBe(true);
      expect(statusRefreshes).toHaveLength(1);

      // Disabling and re-enabling Python via settings continues to clear and restore diagnostics.
      await updateCodeNavigationSettings({ host_id: "local", workspace_root: "/cpp-editor-test", language: { id: "python", enabled: false } });
      await vi.advanceTimersByTimeAsync(550);
      await vi.waitFor(() => expect(Monaco.editor.getModelMarkers({ resource: pyModel.uri })).toHaveLength(0));

      await updateCodeNavigationSettings({ host_id: "local", workspace_root: "/cpp-editor-test", language: { id: "python", enabled: true } });
      await vi.advanceTimersByTimeAsync(550);
      await vi.waitFor(() => expect(Monaco.editor.getModelMarkers({ resource: pyModel.uri })).toHaveLength(1));
    } finally {
      window.removeEventListener("code-navigation:status-refresh", onStatusRefresh);
      vi.useRealTimers();
    }
  });

  it("FE-CODE-NAV-REENABLE-STALE-RUNNING-STATUS: refreshes running status only after diagnostics succeed on language/global/project re-enable, ignores unrelated projects and disabled responses, and isolates stop generations per language", async () => {
    await import("monaco-editor/languages/definitions/python/register.js");
    await import("monaco-editor/languages/definitions/yaml/register.js");
    vi.useFakeTimers();
    const statusRefreshes: number[] = [];
    const onStatusRefresh = () => statusRefreshes.push(Date.now());
    window.addEventListener("code-navigation:status-refresh", onStatusRefresh);
    try {
      const pyModel = Monaco.editor.createModel("x: int = 'bad'", "python", Monaco.Uri.parse(editorModelUri("code.py", "/cpp-editor-test")));
      const yamlModel = Monaco.editor.createModel("key: [", "yaml", Monaco.Uri.parse(editorModelUri("config.yaml", "/cpp-editor-test")));

      let globalEnabled = true;
      let currentProjectEnabled = true;
      let otherProjectEnabled = true;
      let pyEnabled = true;
      let yamlEnabled = true;
      let serverReturnsDisabled = false;
      let holdNextYaml: ((response: Response) => void) | null = null;
      const languageCalls: Array<{ path: string; method: string }> = [];

      const buildSettingsResponse = () => ({
        host_id: "local",
        enabled: globalEnabled,
        projects: [
          { key: "/cpp-editor-test", label: "Current", path: "/cpp-editor-test", enabled: currentProjectEnabled, is_current: true },
          { key: "/other-workspace", label: "Other", path: "/other-workspace", enabled: otherProjectEnabled, is_current: false },
        ],
        languages: [
          { id: "python", label: "Python", server_id: "pyright", server_name: "Pyright", enabled: pyEnabled },
          { id: "yaml", label: "YAML", server_id: "yaml-language-server", server_name: "YAML Language Server", enabled: yamlEnabled },
        ],
        servers: [
          {
            id: "pyright",
            name: "Pyright",
            languages: ["Python"],
            version: "1.1.414",
            installed: true,
            status: pyEnabled && globalEnabled && currentProjectEnabled ? "running" : "installed",
            running_count: pyEnabled && globalEnabled && currentProjectEnabled ? 1 : 0,
            path: null,
            can_remove: false,
          },
        ],
      });

      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const pathname = new URL(String(input), "http://localhost").pathname;
        if (pathname === "/api/settings/code-navigation/servers/stop") {
          pyEnabled = false;
          const resp = buildSettingsResponse();
          pyEnabled = true;
          return new Response(JSON.stringify({
            ...resp,
            servers: [{ ...resp.servers[0], status: "installed", running_count: 0 }],
          }), { status: 200 });
        }
        if (pathname === "/api/settings/code-navigation") {
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            enabled?: boolean;
            project?: { key: string; enabled: boolean };
            language?: { id: string; enabled: boolean };
          };
          if (body.enabled !== undefined) globalEnabled = body.enabled;
          if (body.project?.key === "/cpp-editor-test") currentProjectEnabled = body.project.enabled;
          if (body.project?.key === "/other-workspace") otherProjectEnabled = body.project.enabled;
          if (body.language?.id === "python") pyEnabled = body.language.enabled;
          if (body.language?.id === "yaml") yamlEnabled = body.language.enabled;
          return new Response(JSON.stringify(buildSettingsResponse()), { status: 200 });
        }
        const body = JSON.parse(String(init?.body ?? "{}")) as { method: string; documents: Array<{ path: string; language: string }> };
        const primary = body.documents[0];
        languageCalls.push({ path: primary.path, method: body.method });
        if (primary.language === "yaml" && holdNextYaml) {
          const release = holdNextYaml;
          holdNextYaml = null;
          return await new Promise<Response>((resolve) => {
            release(new Response(JSON.stringify({
              result: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, message: "yaml concurrent diag", severity: 1 }],
            }), { status: 200 }));
            void resolve;
          });
        }
        const enabled = !serverReturnsDisabled && globalEnabled && currentProjectEnabled && (primary.language === "python" ? pyEnabled : yamlEnabled);
        if (!enabled) return new Response(JSON.stringify({ result: [], disabled: true }), { status: 200 });
        return new Response(JSON.stringify({
          result: [{
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } },
            message: `${primary.language} diagnostic`,
            severity: 1,
          }],
        }), { status: 200 });
      }));

      await vi.advanceTimersByTimeAsync(550);
      await vi.waitFor(() => {
        expect(Monaco.editor.getModelMarkers({ resource: pyModel.uri })).toHaveLength(1);
        expect(Monaco.editor.getModelMarkers({ resource: yamlModel.uri })).toHaveLength(1);
      });
      statusRefreshes.length = 0;

      // 1) Disable Python -> immediate marker clear, YAML untouched; re-enable -> no premature refresh before diagnostics succeed.
      await updateCodeNavigationSettings({ host_id: "local", workspace_root: "/cpp-editor-test", language: { id: "python", enabled: false } });
      expect(Monaco.editor.getModelMarkers({ resource: pyModel.uri })).toHaveLength(0);
      expect(Monaco.editor.getModelMarkers({ resource: yamlModel.uri })).toHaveLength(1);
      expect(statusRefreshes).toHaveLength(0);

      await updateCodeNavigationSettings({ host_id: "local", workspace_root: "/cpp-editor-test", language: { id: "python", enabled: true } });
      expect(statusRefreshes).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(550);
      await vi.waitFor(() => expect(Monaco.editor.getModelMarkers({ resource: pyModel.uri })).toHaveLength(1));
      expect(statusRefreshes).toHaveLength(1);

      // 2) Server response with disabled=true must NOT emit status refresh; subsequent enabled scan DOES emit refresh.
      await updateCodeNavigationSettings({ host_id: "local", workspace_root: "/cpp-editor-test", language: { id: "python", enabled: false } });
      serverReturnsDisabled = true;
      await updateCodeNavigationSettings({ host_id: "local", workspace_root: "/cpp-editor-test", language: { id: "python", enabled: true } });
      await vi.advanceTimersByTimeAsync(550);
      await vi.waitFor(() => expect(languageCalls.some((c) => c.path === "code.py")).toBe(true));
      expect(statusRefreshes).toHaveLength(1);
      serverReturnsDisabled = false;
      pyModel.pushEditOperations([], [{ range: new Monaco.Range(1, 1, 1, 1), text: "# trigger after disabled\n" }], () => null);
      await vi.advanceTimersByTimeAsync(550);
      await vi.waitFor(() => expect(statusRefreshes).toHaveLength(2));

      // 3) Global disable -> re-enable skips individually disabled YAML while scanning & refreshing Python.
      await updateCodeNavigationSettings({ host_id: "local", workspace_root: "/cpp-editor-test", language: { id: "yaml", enabled: false } });
      await updateCodeNavigationSettings({ host_id: "local", workspace_root: "/cpp-editor-test", enabled: false });
      expect(Monaco.editor.getModelMarkers({ resource: pyModel.uri })).toHaveLength(0);
      languageCalls.length = 0;
      await updateCodeNavigationSettings({ host_id: "local", workspace_root: "/cpp-editor-test", enabled: true });
      await vi.advanceTimersByTimeAsync(550);
      await vi.waitFor(() => expect(statusRefreshes).toHaveLength(3));
      expect(languageCalls.some((c) => c.path === "code.py")).toBe(true);
      expect(languageCalls.some((c) => c.path === "config.yaml")).toBe(false);

      // 4) Unrelated project toggle must NOT wake manually stopped Pyright; current project disable/re-enable DOES refresh.
      await stopCodeNavigationServer("pyright", "local", "/cpp-editor-test");
      languageCalls.length = 0;
      await updateCodeNavigationSettings({ host_id: "local", workspace_root: "/cpp-editor-test", project: { key: "/other-workspace", enabled: false } });
      await vi.advanceTimersByTimeAsync(700);
      expect(languageCalls).toHaveLength(0);
      expect(statusRefreshes).toHaveLength(3);

      await updateCodeNavigationSettings({ host_id: "local", workspace_root: "/cpp-editor-test", language: { id: "yaml", enabled: true } });
      await vi.advanceTimersByTimeAsync(550);
      await vi.waitFor(() => expect(statusRefreshes).toHaveLength(4));
      statusRefreshes.length = 0;
      await updateCodeNavigationSettings({ host_id: "local", workspace_root: "/cpp-editor-test", project: { key: "/cpp-editor-test", enabled: false } });
      await updateCodeNavigationSettings({ host_id: "local", workspace_root: "/cpp-editor-test", project: { key: "/cpp-editor-test", enabled: true } });
      await vi.advanceTimersByTimeAsync(550);
      await vi.waitFor(() => expect(statusRefreshes).toHaveLength(2));

      // 5) Stopping Python must not invalidate an already in-flight YAML diagnostics completion.
      statusRefreshes.length = 0;
      let releaseYaml!: (res: Response) => void;
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const pathname = new URL(String(input), "http://localhost").pathname;
        if (pathname === "/api/settings/code-navigation/servers/stop") {
          return new Response(JSON.stringify({ ...buildSettingsResponse(), servers: [{ ...buildSettingsResponse().servers[0], status: "installed", running_count: 0 }] }), { status: 200 });
        }
        const body = JSON.parse(String(init?.body ?? "{}")) as { documents: Array<{ language: string }> };
        if (body.documents[0].language === "yaml") {
          return await new Promise<Response>((resolve) => { releaseYaml = resolve; });
        }
        return new Response(JSON.stringify({ result: [] }), { status: 200 });
      }));
      await stopCodeNavigationServer("yaml-language-server", "local", "/cpp-editor-test");
      yamlModel.pushEditOperations([], [{ range: new Monaco.Range(1, 1, 1, 1), text: "a: 1\n" }], () => null);
      await vi.advanceTimersByTimeAsync(550);
      await vi.waitFor(() => expect(releaseYaml).toBeDefined());
      await stopCodeNavigationServer("pyright", "local", "/cpp-editor-test");
      releaseYaml(new Response(JSON.stringify({ result: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, message: "yaml ok", severity: 1 }] }), { status: 200 }));
      await vi.waitFor(() => expect(statusRefreshes).toHaveLength(1));
    } finally {
      window.removeEventListener("code-navigation:status-refresh", onStatusRefresh);
      vi.useRealTimers();
    }
  });

  it("FE-EDITOR-DIFF-VIRTUAL-MODEL-LSP: skips /api/workspace/language and lifecycle calls for minicode-diff:// and outside-workspace models while keeping real workspace models working", async () => {
    useAppStore.setState({ outputLogs: [] });
    const diffOriginal = Monaco.editor.createModel(
      "int main() { return 0; }\n",
      "cpp",
      Monaco.Uri.parse("minicode-diff://preview/1/src/main.cpp/original"),
    );
    const diffModified = Monaco.editor.createModel(
      "int main() { return 1; }\n",
      "cpp",
      Monaco.Uri.parse("minicode-diff://preview/1/src/main.cpp/modified"),
    );
    const outsideModel = Monaco.editor.createModel(
      "int external() { return 2; }\n",
      "cpp",
      Monaco.Uri.parse("file:///outside-workspace/other.cpp"),
    );

    const fetched: Array<{ pathname: string; body: Record<string, unknown> }> = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const pathname = new URL(String(input), "http://localhost").pathname;
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
      fetched.push({ pathname, body });
      return new Response(JSON.stringify({ result: [{ label: "main", kind: 3 }] }), { status: 200 });
    }));

    const token = new Monaco.CancellationTokenSource();
    const pos = { lineNumber: 1, column: 5 };
    const range = new Monaco.Range(1, 1, 1, 10);

    for (const virtualModel of [diffOriginal, diffModified, outsideModel]) {
      expect(await requestEditorLanguage(Monaco, virtualModel, "hover", pos)).toBeNull();
      expect(await requestWorkspaceSymbols(Monaco, virtualModel, "main", token.token)).toEqual([]);
      expect(await symbols.get("cpp")!.provideDocumentSymbols(virtualModel, token.token)).toEqual([]);
      expect(await captured.get("cpp")!.provideCompletionItems(virtualModel, pos, { triggerKind: 0 }, token.token))
        .toMatchObject({ suggestions: [] });
      expect(await codeActions.get("cpp")!.provideCodeActions(virtualModel, range, { markers: [], trigger: 1 }, token.token))
        .toMatchObject({ actions: [] });
      expect(await renames.get("cpp")!.provideRenameEdits(virtualModel, pos, "renamed", token.token))
        .toEqual({ edits: [] });
    }

    // Disposing virtual models must NOT enqueue /api/workspace/language/lifecycle close calls.
    diffOriginal.dispose();
    diffModified.dispose();
    outsideModel.dispose();
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(fetched).toHaveLength(0);
    expect(useAppStore.getState().outputLogs.filter((entry) => entry.channel === "LSP" && entry.level === "error")).toHaveLength(0);

    // Real workspace C++ file model still talks to /api/workspace/language and excludes virtual sibling models.
    const liveDiff = Monaco.editor.createModel(
      "int diffOnly() { return 0; }\n",
      "cpp",
      Monaco.Uri.parse("minicode-diff://preview/2/src/main.cpp/modified"),
    );
    const realCpp = Monaco.editor.createModel(
      "int main() { return 0; }\n",
      "cpp",
      Monaco.Uri.parse(editorModelUri("src/main.cpp", "/cpp-editor-test")),
    );
    const completions = await captured.get("cpp")!.provideCompletionItems(realCpp, pos, { triggerKind: 0 }, token.token);
    expect(completions?.suggestions.map((s) => s.label)).toEqual(["main"]);
    expect(fetched).toHaveLength(1);
    expect(fetched[0].pathname).toBe("/api/workspace/language");
    const sentPaths = (fetched[0].body.documents as Array<{ path: string }>).map((doc) => doc.path);
    expect(sentPaths).toEqual(["src/main.cpp"]);
    liveDiff.dispose();
    realCpp.dispose();
  });
});

describe("inline prediction timeout error, retry cache clearing, and whitespace fidelity", () => {
  it("guards against empty error strings or missing usage without mutating tokens, then clears on retry", async () => {
    const { generateEditorCode, registerInlinePrediction, triggerInlinePrediction } = await import("./editor-inline-completion");
    useAppStore.setState({
      workingDirectory: "/cpp-editor-test",
      workbenchPreferences: { ...useAppStore.getState().workbenchPreferences, aiEnabled: true },
      inlineCompletionUsage: { requests: 0, inputTokens: 0, outputTokens: 0, pending: false, lastError: "" },
    });

    // 1. 200 {"error": ""} must fail with a non-empty message rather than dereferencing missing usage.
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "" }), { status: 200 })));
    await expect(
      generateEditorCode("/cpp-editor-test", { path: "/cpp-editor-test/a.c", prefix: "int x =", suffix: "" }, new AbortController().signal),
    ).rejects.toThrow(/重试|失败/);
    expect(useAppStore.getState().inlineCompletionUsage).toMatchObject({ pending: false, inputTokens: 0, outputTokens: 0 });

    // 2. Malformed 200 payload missing text/usage must fail cleanly without TypeError.
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({}), { status: 200 })));
    await expect(
      generateEditorCode("/cpp-editor-test", { path: "/cpp-editor-test/a.c", prefix: "int x =", suffix: "" }, new AbortController().signal),
    ).rejects.toThrow(/无效响应/);
    expect(useAppStore.getState().inlineCompletionUsage).toMatchObject({ pending: false, inputTokens: 0, outputTokens: 0 });

    // 3. Preserves leading indent and trailing newline inside Monaco inline prediction insertText.
    const rawPrediction = "    int owned_prediction = 2;\n";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ text: rawPrediction, usage: { input_tokens: 15, output_tokens: 5 }, model: "gpt-test" }), { status: 200 })),
    );
    let capturedProvider!: Monaco.languages.InlineCompletionsProvider;
    const origRegister = Monaco.languages.registerInlineCompletionsProvider;
    vi.spyOn(Monaco.languages, "registerInlineCompletionsProvider").mockImplementation((selector, provider) => {
      capturedProvider = provider;
      return origRegister(selector, provider);
    });
    const disposable = registerInlinePrediction(Monaco);
    try {
      const model = Monaco.editor.createModel("void f() {\n\n}\n", "c", Monaco.Uri.parse("file:///cpp-editor-test/main.c"));
      const cts = new Monaco.CancellationTokenSource();
      const result = await capturedProvider.provideInlineCompletions(
        model,
        new Monaco.Position(2, 1),
        { triggerKind: Monaco.languages.InlineCompletionTriggerKind.Explicit, selectedSuggestionInfo: undefined },
        cts.token,
      );
      cts.dispose();
      const item = result?.items?.[0]!;
      expect(typeof item.insertText).toBe("string");
      expect((item.insertText as string).endsWith(rawPrediction)).toBe(true);
      const original = model.getValue();
      const offset = model.getOffsetAt(new Monaco.Position(2, 1));
      const range = item.range!;
      const start = model.getOffsetAt({ lineNumber: range.startLineNumber, column: range.startColumn });
      const end = model.getOffsetAt({ lineNumber: range.endLineNumber, column: range.endColumn });
      expect(original.slice(0, start) + item.insertText + original.slice(end))
        .toBe(original.slice(0, offset) + rawPrediction + original.slice(offset));
      expect(useAppStore.getState().inlineCompletionUsage).toMatchObject({
        pending: false,
        inputTokens: 15,
        outputTokens: 5,
        lastError: "",
      });
    } finally {
      disposable.dispose();
    }

    // 4. Retry clears cached empty inline completions via model.stop("automatic") before triggering again, and no-ops while pending.
    const calls: string[] = [];
    const target = {
      getModel: () => ({ isDisposed: () => false }),
      getContribution: (id: string) =>
        id === "editor.contrib.inlineCompletionsController"
          ? { model: { get: () => ({ stop: (reason?: string) => calls.push(`stop:${reason}`) }) } }
          : null,
      trigger: (_source: string | null, handlerId: string) => calls.push(`trigger:${handlerId}`),
    };
    const origRaf = window.requestAnimationFrame;
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => { cb(0); return 1; });
    try {
      triggerInlinePrediction(target);
      expect(calls).toEqual([
        "trigger:hideSuggestWidget",
        "stop:automatic",
        "trigger:editor.action.inlineSuggest.trigger",
      ]);

      calls.length = 0;
      useAppStore.setState({ inlineCompletionUsage: { ...useAppStore.getState().inlineCompletionUsage, pending: true } });
      triggerInlinePrediction(target);
      expect(calls).toEqual([]);
    } finally {
      vi.stubGlobal("requestAnimationFrame", origRaf);
    }
  });
});

describe("native Code Action workspace edits", () => {
  const lspEdit = { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } }, newText: "fixed" };
  const token = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) };
  const context = { markers: [], trigger: Monaco.languages.CodeActionTriggerType.Invoke };
  const bulk = () => StandaloneServices.get<BulkEditService>(IBulkEditService);
  const provide = (model: Monaco.editor.ITextModel) => codeActions.get("python")!.provideCodeActions(model,
    new Monaco.Range(1, 1, 1, 6), context, token);
  const reply = (result: unknown, document_versions?: Array<{ uri: string; lsp_version: number; model_version: number }>) => vi.stubGlobal("fetch", vi.fn(async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? "{}"));
    return new Response(JSON.stringify({ result, document_versions: document_versions?.map(version => ({ ...version,
      document_id: body.documents?.find((doc: { path: string }) => version.uri.endsWith('/' + doc.path))?.document_id,
    })) }), { status: 200 });
  }));
  const fixtures = async () => {
    await import("monaco-editor/languages/definitions/python/register.js");
    const primary = Monaco.editor.createModel("value = 1", "python", Monaco.Uri.file("/cpp-editor-test/action.py"));
    const other = Monaco.editor.createModel("value = 2", "python", Monaco.Uri.file("/cpp-editor-test/other.py"));
    return { primary, other, edit: { changes: { [primary.uri.toString()]: [lspEdit], [other.uri.toString()]: [lspEdit] } } };
  };

  it("applies a real two-file action with native model versions and preserves prior dirty input", async () => {
    const { primary, other, edit } = await fixtures();
    other.applyEdits([{ range: new Monaco.Range(1, 10, 1, 10), text: " # unsaved" }]);
    reply([{ title: "Fix both", kind: "quickfix", edit }]);
    const result = await provide(primary);
    expect(result!.actions).toHaveLength(1);
    expect(result!.actions[0].edit!.edits.map(item => (item as Monaco.languages.IWorkspaceTextEdit).versionId))
      .toEqual([primary.getVersionId(), other.getVersionId()]);
    await bulk().apply(result!.actions[0].edit!);
    expect(primary.getValue()).toBe("fixed = 1");
    expect(other.getValue()).toBe("fixed = 2 # unsaved");
    await other.undo();
    expect(other.getValue()).toBe("value = 2 # unsaved");
  });

  it("rejects the entire action if another target is edited after the quick-fix list opens", async () => {
    const { primary, other, edit } = await fixtures();
    reply([{ title: "Fix both", edit }]);
    const result = await provide(primary);
    other.applyEdits([{ range: new Monaco.Range(1, 1, 1, 1), text: "user_" }]);
    await expect(bulk().apply(result!.actions[0].edit!)).rejects.toThrow("model changed");
    expect(primary.getValue()).toBe("value = 1");
    expect(other.getValue()).toBe("user_value = 2");
  });

  it.each(["codeAction", "rename"])("rejects %s when the target reopens at the same URI and model version before apply", async method => {
    const { primary, other, edit } = await fixtures();
    reply(method === "rename" ? edit : [{ title: "Fix both", edit }]);
    const pending = method === "rename"
      ? await renames.get("python")!.provideRenameEdits(primary, new Monaco.Position(1, 1), "fixed", token)
      : (await provide(primary))!.actions[0].edit;
    expect(pending!.edits).toHaveLength(2);
    const uri = other.uri;
    const version = other.getVersionId();
    other.dispose();
    const replacement = Monaco.editor.createModel("fresh user text", "python", uri);
    expect(replacement.getVersionId()).toBe(version);
    await expect(bulk().apply(pending!)).rejects.toThrow("model changed");
    expect(primary.getValue()).toBe("value = 1");
    expect(replacement.getValue()).toBe("fresh user text");
  });

  it("executes mixed create, rename, delete + text actions atomically with native Undo/Redo", async () => {
    const commandService = StandaloneServices.get<CommandService>(ICommandService);
    const fsFiles = new Map<string, string>([
      ["action.py", "value = 1"],
      ["other.py", "value = 2"],
    ]);
    const hashOf = (text: string) => `hash:${text.length}:${text}`;
    const installWorkspaceFetch = (codeActionPayload: unknown) => {
      vi.stubGlobal("fetch", vi.fn(async (input, init) => {
        const url = new URL(String(input));
        const method = (init?.method ?? "GET").toUpperCase();
        if (url.pathname.endsWith("/api/workspace/language")) {
          return new Response(JSON.stringify({ result: codeActionPayload }), { status: 200 });
        }
        if (url.pathname.endsWith("/api/workspace/file") && method === "GET") {
          const rel = url.searchParams.get("path") ?? "";
          if (!fsFiles.has(rel)) return new Response("Not found", { status: 404 });
          const content = fsFiles.get(rel)!;
          return new Response(JSON.stringify({ path: rel, content, content_hash: hashOf(content) }), { status: 200 });
        }
        if (url.pathname.endsWith("/api/workspace/file") && method === "PUT") {
          const body = JSON.parse(String(init?.body ?? "{}"));
          if (fsFiles.has(body.path)) {
            return new Response(
              JSON.stringify({ detail: "File already exists. Use compare-write with the latest content hash." }),
              { status: 409 },
            );
          }
          fsFiles.set(body.path, body.content);
          return new Response(JSON.stringify({ path: body.path, content: body.content, content_hash: hashOf(body.content) }), { status: 200 });
        }
        if (url.pathname.endsWith("/api/workspace/file/compare-write") && method === "PUT") {
          const body = JSON.parse(String(init?.body ?? "{}"));
          const existing = fsFiles.get(body.path);
          const actualHash = existing === undefined ? "" : hashOf(existing);
          if (actualHash !== body.expected_hash) {
            return new Response(
              JSON.stringify({ detail: { message: "File changed on disk.", actual_hash: actualHash } }),
              { status: 409 },
            );
          }
          fsFiles.set(body.path, body.content);
          return new Response(JSON.stringify({ path: body.path, content: body.content, content_hash: hashOf(body.content) }), { status: 200 });
        }
        if (url.pathname.endsWith("/api/workspace/rename") && method === "POST") {
          const body = JSON.parse(String(init?.body ?? "{}"));
          const content = fsFiles.get(body.path);
          if (content === undefined) return new Response("Missing", { status: 404 });
          fsFiles.delete(body.path);
          fsFiles.set(body.new_path, content);
          return new Response(JSON.stringify({ path: body.path, new_path: body.new_path }), { status: 200 });
        }
        if (url.pathname.endsWith("/api/workspace/path") && method === "DELETE") {
          const rel = url.searchParams.get("path") ?? "";
          fsFiles.delete(rel);
          return new Response(JSON.stringify({ path: rel, deleted: true }), { status: 200 });
        }
        return new Response("{}", { status: 200 });
      }));
    };

    // 1. Mixed create + text edit -> Undo -> Redo
    {
      const { primary } = await fixtures();
      const createdUri = Monaco.Uri.file("/cpp-editor-test/created.py");
      installWorkspaceFetch([{
        title: "Create and edit",
        kind: "refactor",
        edit: {
          documentChanges: [
            { kind: "create", uri: createdUri.toString() },
            { textDocument: { uri: createdUri.toString(), version: null }, edits: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: "generated = 1" }] },
            { textDocument: { uri: primary.uri.toString(), version: null }, edits: [lspEdit] },
          ],
        },
      }]);
      const list = await provide(primary);
      expect(list!.actions).toHaveLength(1);
      expect(list!.actions[0].command?.id).toBe(EXECUTE_LSP_CODE_ACTION_COMMAND);
      await commandService.executeCommand(list!.actions[0].command!.id, ...(list!.actions[0].command!.arguments ?? []));
      expect(fsFiles.has("created.py")).toBe(true);
      expect(Monaco.editor.getModel(createdUri)?.getValue()).toBe("generated = 1");
      expect(primary.getValue()).toBe("fixed = 1");

      await primary.undo();
      expect(fsFiles.has("created.py")).toBe(false);
      expect(Monaco.editor.getModel(createdUri)).toBeNull();
      expect(primary.getValue()).toBe("value = 1");

      await primary.redo();
      expect(fsFiles.has("created.py")).toBe(true);
      expect(Monaco.editor.getModel(createdUri)?.getValue()).toBe("generated = 1");
      expect(primary.getValue()).toBe("fixed = 1");
      Monaco.editor.getModels().forEach((m) => m.dispose());
    }

    // 2. Mixed rename + text edit -> Undo -> Redo
    {
      fsFiles.clear();
      fsFiles.set("action.py", "value = 1");
      fsFiles.set("other.py", "value = 2");
      const { primary, other } = await fixtures();
      const renamedUri = Monaco.Uri.file("/cpp-editor-test/renamed.py");
      installWorkspaceFetch([{
        title: "Rename and edit",
        kind: "refactor",
        edit: {
          documentChanges: [
            { kind: "rename", oldUri: other.uri.toString(), newUri: renamedUri.toString() },
            { textDocument: { uri: primary.uri.toString(), version: null }, edits: [lspEdit] },
          ],
        },
      }]);
      const list = await provide(primary);
      await commandService.executeCommand(list!.actions[0].command!.id, ...(list!.actions[0].command!.arguments ?? []));
      expect(fsFiles.has("other.py")).toBe(false);
      expect(fsFiles.has("renamed.py")).toBe(true);
      expect(Monaco.editor.getModel(renamedUri)?.getValue()).toBe("value = 2");
      expect(primary.getValue()).toBe("fixed = 1");

      await primary.undo();
      expect(fsFiles.has("other.py")).toBe(true);
      expect(fsFiles.has("renamed.py")).toBe(false);
      expect(Monaco.editor.getModel(other.uri)?.getValue()).toBe("value = 2");
      expect(primary.getValue()).toBe("value = 1");

      await primary.redo();
      expect(fsFiles.has("renamed.py")).toBe(true);
      expect(primary.getValue()).toBe("fixed = 1");
      Monaco.editor.getModels().forEach((m) => m.dispose());
    }

    // 3. Mixed delete + text edit -> Undo restores deleted file and model
    {
      fsFiles.clear();
      fsFiles.set("action.py", "value = 1");
      fsFiles.set("other.py", "value = 2");
      const { primary, other } = await fixtures();
      installWorkspaceFetch([{
        title: "Delete and edit",
        kind: "quickfix",
        edit: {
          documentChanges: [
            { kind: "delete", uri: other.uri.toString() },
            { textDocument: { uri: primary.uri.toString(), version: null }, edits: [lspEdit] },
          ],
        },
      }]);
      const list = await provide(primary);
      await commandService.executeCommand(list!.actions[0].command!.id, ...(list!.actions[0].command!.arguments ?? []));
      expect(fsFiles.has("other.py")).toBe(false);
      expect(Monaco.editor.getModel(other.uri)).toBeNull();
      expect(primary.getValue()).toBe("fixed = 1");

      await primary.undo();
      expect(fsFiles.get("other.py")).toBe("value = 2");
      expect(Monaco.editor.getModel(other.uri)?.getValue()).toBe("value = 2");
      expect(primary.getValue()).toBe("value = 1");
    }
  });

  it("supports codeAction/resolve, executeCommand + server workspace/applyEdit, and rolls back atomically on failure", async () => {
    const commandService = StandaloneServices.get<CommandService>(ICommandService);
    const { primary, other } = await fixtures();
    const fsFiles = new Map<string, string>([
      ["action.py", "value = 1"],
      ["other.py", "value = 2"],
    ]);
    let failCommand = false;
    const seenMethods: string[] = [];

    vi.stubGlobal("fetch", vi.fn(async (input, init) => {
      const url = new URL(String(input));
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.pathname.endsWith("/api/workspace/language")) {
        const body = JSON.parse(String(init?.body ?? "{}"));
        seenMethods.push(body.method);
        if (body.method === "codeAction") {
          return new Response(JSON.stringify({
            capabilities: { codeActionProvider: { resolveProvider: true } },
            result: [{ title: "Lazy refactor", kind: "refactor", data: { id: 1 } }],
          }), { status: 200 });
        }
        if (body.method === "codeActionResolve") {
          return new Response(JSON.stringify({
            result: {
              ...body.code_action,
              edit: {
                documentChanges: [
                  { textDocument: { uri: primary.uri.toString(), version: null }, edits: [lspEdit] },
                ],
              },
              command: { title: "Server finish", command: "server.finishFix", arguments: ["arg1"] },
            },
          }), { status: 200 });
        }
        if (body.method === "executeCommand") {
          if (failCommand) {
            return new Response(JSON.stringify({ detail: "Command execution failed" }), { status: 503 });
          }
          return new Response(JSON.stringify({
            result: { ok: true },
            applied_edits: [{
              label: "Server follow-up",
              edit: {
                changes: {
                  [other.uri.toString()]: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } }, newText: "server" }],
                },
              },
            }],
          }), { status: 200 });
        }
      }
      if (url.pathname.endsWith("/api/workspace/rename") && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}"));
        fsFiles.set(body.new_path, fsFiles.get(body.path) ?? "");
        fsFiles.delete(body.path);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response("{}", { status: 200 });
    }));

    // 1. Lazy resolve -> initial edit -> executeCommand -> server workspace/applyEdit -> single Undo reverts all
    const listed = await provide(primary);
    expect(listed!.actions).toHaveLength(1);
    expect(listed!.actions[0].edit).toBeUndefined();
    expect(listed!.actions[0].command).toBeUndefined();
    const resolved = await codeActions.get("python")!.resolveCodeAction!(listed!.actions[0], token);
    expect(resolved?.command?.id).toBe(EXECUTE_LSP_CODE_ACTION_COMMAND);
    await commandService.executeCommand(resolved!.command!.id, ...(resolved!.command!.arguments ?? []));
    expect(seenMethods).toEqual(["codeAction", "codeActionResolve", "executeCommand"]);
    expect(primary.getValue()).toBe("fixed = 1");
    expect(other.getValue()).toBe("server = 2");

    await primary.undo();
    expect(primary.getValue()).toBe("value = 1");
    expect(other.getValue()).toBe("value = 2");

    // 2. If executeCommand fails after initialEdit ran, initialEdit is rolled back atomically
    failCommand = true;
    const listedFail = await provide(primary);
    const resolvedFail = await codeActions.get("python")!.resolveCodeAction!(listedFail!.actions[0], token);
    await expect(
      commandService.executeCommand(resolvedFail!.command!.id, ...(resolvedFail!.command!.arguments ?? [])),
    ).rejects.toThrow("Command execution failed");
    expect(primary.getValue()).toBe("value = 1");
    expect(other.getValue()).toBe("value = 2");
  });

  it("streams live workspace/applyEdit ACK during executeCommand, persists created files, syncs open docs, and rolls back failures", async () => {
    const commandService = StandaloneServices.get<CommandService>(ICommandService);
    const { primary, other } = await fixtures();
    const requiredUri = Monaco.Uri.file("/cpp-editor-test/required.py");
    const fsFiles = new Map<string, string>([
      ["action.py", "disk original"],
      ["other.py", "value = 2"],
    ]);
    const acks: Array<{
      apply_edit_id: string;
      applied: boolean;
      failure_reason?: string;
      documents: Array<{ path: string; content: string; model_version: number }>;
    }> = [];
    let requiredContentSeenByServerAfterAck: string | undefined;
    let streamScenario: "create-and-edit" | "reject-then-fail" = "create-and-edit";
    let pendingAckResolver: ((ack: typeof acks[number]) => void) | null = null;

    const encoder = new TextEncoder();

    const hashOf = (text: string) => `hash:${text.length}:${text}`;
    vi.stubGlobal("fetch", vi.fn(async (input, init) => {
      const url = new URL(String(input));
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.pathname.endsWith("/api/workspace/file") && method === "GET") {
        const rel = url.searchParams.get("path") ?? "";
        if (!fsFiles.has(rel)) {
          return new Response(JSON.stringify({ detail: "Not found" }), { status: 404 });
        }
        const content = fsFiles.get(rel)!;
        return new Response(JSON.stringify({ path: rel, content, content_hash: hashOf(content) }), { status: 200 });
      }
      if (url.pathname.endsWith("/api/workspace/file") && method === "PUT") {
        const body = JSON.parse(String(init?.body ?? "{}"));
        if (fsFiles.has(body.path)) {
          return new Response(
            JSON.stringify({ detail: "File already exists. Use compare-write with the latest content hash." }),
            { status: 409 },
          );
        }
        fsFiles.set(body.path, body.content);
        return new Response(JSON.stringify({ path: body.path, content: body.content, content_hash: hashOf(body.content) }), { status: 200 });
      }
      if (url.pathname.endsWith("/api/workspace/file/compare-write") && method === "PUT") {
        const body = JSON.parse(String(init?.body ?? "{}"));
        const existing = fsFiles.get(body.path);
        const actualHash = existing === undefined ? "" : hashOf(existing);
        if (actualHash !== body.expected_hash) {
          return new Response(
            JSON.stringify({ detail: { message: "File changed on disk.", actual_hash: actualHash } }),
            { status: 409 },
          );
        }
        fsFiles.set(body.path, body.content);
        return new Response(JSON.stringify({ path: body.path, content: body.content, content_hash: hashOf(body.content) }), { status: 200 });
      }
      if (url.pathname.endsWith("/api/workspace/path") && method === "DELETE") {
        const rel = url.searchParams.get("path") ?? "";
        fsFiles.delete(rel);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.pathname.endsWith("/api/workspace/language/apply-edit-result") && method === "POST") {
        const ack = JSON.parse(String(init?.body ?? "{}"));
        acks.push(ack);
        const resolve = pendingAckResolver;
        pendingAckResolver = null;
        resolve?.(ack);
        return new Response(JSON.stringify({ ok: true, apply_edit_id: ack.apply_edit_id }), { status: 200 });
      }
      if (url.pathname.endsWith("/api/workspace/language")) {
        const body = JSON.parse(String(init?.body ?? "{}"));
        if (body.method === "codeAction") {
          return new Response(JSON.stringify({
            capabilities: { executeCommandProvider: { commands: ["server.liveRefactor"] } },
            result: [{
              title: "Live server refactor",
              kind: "refactor",
              command: { title: "Live server refactor", command: "server.liveRefactor", arguments: [] },
            }],
          }), { status: 200 });
        }
        if (body.method === "executeCommand") {
          expect(body.interactive_apply_edit).toBe(true);
          const stream = new ReadableStream<Uint8Array>({
            async start(controller) {
              const push = (obj: unknown) => controller.enqueue(encoder.encode(`${JSON.stringify(obj)}\n`));
              const waitAck = () => new Promise<typeof acks[number]>((resolve) => {
                pendingAckResolver = resolve;
              });
              if (streamScenario === "create-and-edit") {
                const ackPromise = waitAck();
                push({
                  type: "apply_edit",
                  apply_edit_id: "edit-live-1",
                  label: "Create required.py and update primary",
                  edit: {
                    documentChanges: [
                      { kind: "create", uri: requiredUri.toString() },
                      {
                        textDocument: { uri: requiredUri.toString(), version: null },
                        edits: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: "READY = 1\n" }],
                      },
                      {
                        textDocument: { uri: primary.uri.toString(), version: null },
                        edits: [lspEdit],
                      },
                    ],
                  },
                  document_versions: [],
                  target_file_hashes: {},
                });
                const ack = await ackPromise;
                expect(ack.applied).toBe(true);
                // Server immediately observes created file content on disk right after ACK!
                requiredContentSeenByServerAfterAck = fsFiles.get("required.py");
                push({
                  type: "result",
                  payload: {
                    result: { ok: true },
                    capabilities: {},
                    applied_edits: [],
                    applied_edits_acknowledged: true,
                    document_versions: [],
                  },
                });
              } else {
                const ack1Promise = waitAck();
                push({
                  type: "apply_edit",
                  apply_edit_id: "edit-ok-before-fail",
                  label: "Edit primary first",
                  edit: {
                    documentChanges: [
                      { textDocument: { uri: primary.uri.toString(), version: null }, edits: [lspEdit] },
                    ],
                  },
                  document_versions: [],
                  target_file_hashes: {},
                });
                const ack1 = await ack1Promise;
                expect(ack1.applied).toBe(true);

                const ack2Promise = waitAck();
                push({
                  type: "apply_edit",
                  apply_edit_id: "edit-conflict-2",
                  label: "Conflicting create without overwrite",
                  edit: {
                    documentChanges: [
                      { kind: "create", uri: other.uri.toString(), options: { overwrite: false } },
                    ],
                  },
                  document_versions: [],
                  target_file_hashes: {},
                });
                const ack2 = await ack2Promise;
                expect(ack2.applied).toBe(false);
                expect(ack2.failure_reason).toContain("already exists");

                push({
                  type: "error",
                  status_code: 503,
                  detail: "Server aborted after edit failure",
                });
              }
              controller.close();
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { "content-type": "application/x-ndjson" },
          });
        }
      }
      return new Response("{}", { status: 200 });
    }));

    // 1. Live NDJSON apply_edit -> created file written to disk before ACK, unsaved primary NOT overwritten on disk,
    // updated open primary sent in ACK documents, single Undo/Redo reverts & restores everything cleanly.
    const list1 = await provide(primary);
    await commandService.executeCommand(list1!.actions[0].command!.id, ...(list1!.actions[0].command!.arguments ?? []));
    expect(requiredContentSeenByServerAfterAck).toBe("READY = 1\n");
    expect(fsFiles.get("required.py")).toBe("READY = 1\n");
    // Unsaved primary buffer must stay in memory and NOT be auto-saved over disk!
    expect(primary.getValue()).toBe("fixed = 1");
    expect(fsFiles.get("action.py")).toBe("disk original");
    expect(acks[0].documents.some((doc) => doc.path === "action.py" && doc.content === "fixed = 1")).toBe(true);

    await primary.undo();
    expect(fsFiles.has("required.py")).toBe(false);
    expect(primary.getValue()).toBe("value = 1");

    await primary.redo();
    expect(fsFiles.get("required.py")).toBe("READY = 1\n");
    expect(primary.getValue()).toBe("fixed = 1");

    await primary.undo();
    expect(primary.getValue()).toBe("value = 1");

    // 2. When a live apply_edit fails and server subsequently errors, renderer sends {applied: false}
    // AND rolls back earlier accepted live edits atomically.
    streamScenario = "reject-then-fail";
    const list2 = await provide(primary);
    await expect(
      commandService.executeCommand(list2!.actions[0].command!.id, ...(list2!.actions[0].command!.arguments ?? [])),
    ).rejects.toThrow("Server aborted after edit failure");
    expect(primary.getValue()).toBe("value = 1");
    expect(other.getValue()).toBe("value = 2");
  });

  it("rejects in-flight live workspace/applyEdit when user edits concurrently or switches workspace, rolling back without clobbering user edits", async () => {
    const commandService = StandaloneServices.get<CommandService>(ICommandService);
    const encoder = new TextEncoder();
    const hashOf = (text: string) => `hash:${text.length}:${text}`;

    for (const mode of ["concurrent-edit", "workspace-switch"] as const) {
      Monaco.editor.getModels().forEach((model) => model.dispose());
      useAppStore.setState({ workingDirectory: "/cpp-editor-test" });
      const { primary } = await fixtures();
      const createdUri = Monaco.Uri.file("/cpp-editor-test/inflight.py");
      const fsFiles = new Map<string, string>([
        ["action.py", "disk original"],
        ["other.py", "value = 2"],
      ]);
      const acks: Array<{ apply_edit_id: string; applied: boolean; failure_reason?: string; documents: unknown[] }> = [];
      let releaseCreateWrite!: () => void;
      const createWriteStarted = new Promise<void>((resolve) => {
        releaseCreateWrite = resolve;
      });
      let resumeCreateWrite!: () => void;
      const createWriteGate = new Promise<void>((resolve) => {
        resumeCreateWrite = resolve;
      });
      let ackResolver: ((ack: typeof acks[number]) => void) | null = null;

      vi.stubGlobal("fetch", vi.fn(async (input, init) => {
        const url = new URL(String(input));
        const method = (init?.method ?? "GET").toUpperCase();
        if (url.pathname.endsWith("/api/workspace/file") && method === "GET") {
          const rel = url.searchParams.get("path") ?? "";
          if (!fsFiles.has(rel)) return new Response(JSON.stringify({ detail: "Not found" }), { status: 404 });
          const content = fsFiles.get(rel)!;
          return new Response(JSON.stringify({ path: rel, content, content_hash: hashOf(content) }), { status: 200 });
        }
        if (url.pathname.endsWith("/api/workspace/file") && method === "PUT") {
          const body = JSON.parse(String(init?.body ?? "{}"));
          if (fsFiles.has(body.path)) {
            return new Response(JSON.stringify({ detail: "File already exists." }), { status: 409 });
          }
          releaseCreateWrite();
          await createWriteGate;
          fsFiles.set(body.path, body.content);
          return new Response(JSON.stringify({ path: body.path, content: body.content, content_hash: hashOf(body.content) }), { status: 200 });
        }
        if (url.pathname.endsWith("/api/workspace/file/compare-write") && method === "PUT") {
          const body = JSON.parse(String(init?.body ?? "{}"));
          const existing = fsFiles.get(body.path);
          const actualHash = existing === undefined ? "" : hashOf(existing);
          if (actualHash !== body.expected_hash) {
            return new Response(JSON.stringify({ detail: { message: "Conflict", actual_hash: actualHash } }), { status: 409 });
          }
          fsFiles.set(body.path, body.content);
          return new Response(JSON.stringify({ path: body.path, content: body.content, content_hash: hashOf(body.content) }), { status: 200 });
        }
        if (url.pathname.endsWith("/api/workspace/path") && method === "DELETE") {
          const rel = url.searchParams.get("path") ?? "";
          fsFiles.delete(rel);
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        if (url.pathname.endsWith("/api/workspace/language/apply-edit-result") && method === "POST") {
          const ack = JSON.parse(String(init?.body ?? "{}"));
          acks.push(ack);
          const resolve = ackResolver;
          ackResolver = null;
          resolve?.(ack);
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        if (url.pathname.endsWith("/api/workspace/language")) {
          const body = JSON.parse(String(init?.body ?? "{}"));
          if (body.method === "codeAction") {
            return new Response(JSON.stringify({
              capabilities: { executeCommandProvider: { commands: ["server.inflightRace"] } },
              result: [{
                title: "Inflight live refactor",
                kind: "refactor",
                command: { title: "Inflight live refactor", command: "server.inflightRace", arguments: [] },
              }],
            }), { status: 200 });
          }
          if (body.method === "executeCommand") {
            const stream = new ReadableStream<Uint8Array>({
              async start(controller) {
                const push = (obj: unknown) => controller.enqueue(encoder.encode(`${JSON.stringify(obj)}\n`));
                const ackPromise = new Promise<typeof acks[number]>((resolve) => { ackResolver = resolve; });
                push({
                  type: "apply_edit",
                  apply_edit_id: `edit-race-${mode}`,
                  edit: {
                    documentChanges: [
                      { kind: "create", uri: createdUri.toString() },
                      {
                        textDocument: { uri: createdUri.toString(), version: null },
                        edits: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: "SHOULD_ROLL_BACK\n" }],
                      },
                      {
                        textDocument: { uri: primary.uri.toString(), version: null },
                        edits: [lspEdit],
                      },
                    ],
                  },
                  document_versions: [],
                  target_file_hashes: {},
                });
                await ackPromise;
                push({
                  type: "result",
                  payload: { result: { ok: true }, capabilities: {}, applied_edits: [], applied_edits_acknowledged: true },
                });
                controller.close();
              },
            });
            return new Response(stream, { status: 200, headers: { "content-type": "application/x-ndjson" } });
          }
        }
        return new Response("{}", { status: 200 });
      }));

      const list = await provide(primary);
      const execPromise = commandService.executeCommand(
        list!.actions[0].command!.id,
        ...(list!.actions[0].command!.arguments ?? []),
      );
      await createWriteStarted;

      if (mode === "concurrent-edit") {
        // User types into primary while the async create file write is in flight.
        primary.applyEdits([{ range: primary.getFullModelRange(), text: "user_concurrent_edit = 99" }]);
      } else {
        // User switches workspace while the async create file write is in flight.
        useAppStore.setState({ workingDirectory: "/other-workspace" });
      }
      resumeCreateWrite();

      await expect(execPromise).rejects.toThrow();
      expect(acks).toHaveLength(1);
      expect(acks[0].applied).toBe(false);
      expect(acks[0].documents).toEqual([]);
      // Newly created file must have been rolled back from disk and Monaco!
      expect(fsFiles.has("inflight.py")).toBe(false);
      expect(Monaco.editor.getModel(createdUri)).toBeNull();
      if (mode === "concurrent-edit") {
        // User's concurrent edit must remain intact and never be overwritten by the stale edit or rollback!
        expect(primary.getValue()).toBe("user_concurrent_edit = 99");
      } else {
        expect(primary.getValue()).toBe("value = 1");
      }
    }
  });

  it("still rejects malformed resource ops, out-of-workspace URIs, malformed commands, and empty unresolvable actions", async () => {
    const { primary } = await fixtures();
    reply([
      { title: "Bad op", edit: { documentChanges: [{ kind: "chmod", uri: primary.uri.toString() }] } },
      { title: "Escape workspace", edit: { documentChanges: [{ kind: "delete", uri: Monaco.Uri.file("/etc/passwd").toString() }] } },
      { title: "Bad command", command: { command: "" } },
      { title: "Empty without resolveProvider" },
    ]);
    expect((await provide(primary))!.actions).toEqual([]);
    expect(primary.getValue()).toBe("value = 1");
  });

  it.each(["stale-server", "stale-model", "missing-map"])("rejects versioned document changes with %s ownership", async mismatch => {
    const { primary, other } = await fixtures();
    const versions = [{ uri: other.uri.toString(), lsp_version: 42, model_version: other.getVersionId() }];
    reply([{ title: "Versioned edit", edit: { documentChanges: [{
      textDocument: { uri: other.uri.toString(), version: mismatch === "stale-server" ? 41 : 42 }, edits: [lspEdit],
    }] } }], mismatch === "missing-map" ? undefined : versions.map(item => mismatch === "stale-model" ? { ...item, model_version: item.model_version + 1 } : item));
    expect((await provide(primary))!.actions).toEqual([]);
    expect(other.getValue()).toBe("value = 2");
  });

  it("maps a current LSP version to the distinct Monaco version before native application", async () => {
    const { primary, other } = await fixtures();
    const version = other.getVersionId();
    reply([{ title: "Versioned edit", edit: { documentChanges: [{
      textDocument: { uri: other.uri.toString(), version: 42 }, edits: [lspEdit],
    }] } }], [{ uri: other.uri.toString(), lsp_version: 42, model_version: version }]);
    const result = await provide(primary);
    expect(result!.actions[0].edit!.edits[0]).toMatchObject({ versionId: version });
    await bulk().apply(result!.actions[0].edit!);
    expect(other.getValue()).toBe("fixed = 2");
  });

  it("uses documentChanges when both workspace-edit representations are returned", async () => {
    const { primary, edit } = await fixtures();
    reply([{ title: "Fix", edit: { ...edit, documentChanges: [{ textDocument: { uri: primary.uri.toString(), version: null }, edits: [lspEdit] }] } }]);
    const result = await provide(primary);
    expect(result!.actions[0].edit!.edits).toHaveLength(1);
    await bulk().apply(result!.actions[0].edit!);
    expect(primary.getValue()).toBe("fixed = 1");
  });

  it("maps a versioned rename to its Monaco snapshot and rejects a later target edit atomically", async () => {
    const { primary, other } = await fixtures();
    const documentChanges = [primary, other].map((model, index) => ({
      textDocument: { uri: model.uri.toString(), version: 42 + index }, edits: [lspEdit],
    }));
    reply({ documentChanges }, [primary, other].map((model, index) => ({
      uri: model.uri.toString(), lsp_version: 42 + index, model_version: model.getVersionId(),
    })));
    const result = await renames.get("python")!.provideRenameEdits(primary, new Monaco.Position(1, 1), "fixed", token);
    expect(result!.edits).toHaveLength(2);
    expect(result!.edits.map(edit => (edit as Monaco.languages.IWorkspaceTextEdit).versionId))
      .toEqual([primary.getVersionId(), other.getVersionId()]);
    other.applyEdits([{ range: new Monaco.Range(1, 1, 1, 1), text: "user_" }]);
    await expect(bulk().apply(result!)).rejects.toThrow("model changed");
    expect(primary.getValue()).toBe("value = 1");
    expect(other.getValue()).toBe("user_value = 2");
  });

  it.each(["codeAction", "rename"])("discards %s if an owner or existing target changes while a closed file loads", async method => {
    await import("./apply-workspace-buffer-edits");
    for (const change of ["workspace", "conversation", "target-content", "target-replaced", "closed-opened"] as const) {
      useAppStore.setState({ workingDirectory: "/cpp-editor-test" });
      let conversation = "original";
      bindWorkspaceOwnerRuntime(() => ({ session_id: "editor-session", conversation_id: conversation, workspace_root: "/cpp-editor-test" }));
      const primary = Monaco.editor.createModel("value = 1", "python", Monaco.Uri.file(`/cpp-editor-test/${change}.py`));
      // Different-language targets are not part of the primary LSP request;
      // they still must retain the provider's original model identity/version.
      const other = Monaco.editor.createModel("value = 2", "plaintext", Monaco.Uri.file(`/cpp-editor-test/${change}.txt`));
      const closed = Monaco.Uri.file(`/cpp-editor-test/${change}-closed.txt`);
      const edit = { changes: { [primary.uri.toString()]: [lspEdit], [other.uri.toString()]: [lspEdit], [closed.toString()]: [lspEdit] } };
      let release!: (response: Response) => void;
      vi.stubGlobal("fetch", vi.fn(async (url, init) => {
        if (new URL(String(url)).pathname.endsWith("/file")) return await new Promise<Response>(resolve => { release = resolve; });
        const body = JSON.parse(String(init?.body ?? "{}"));
        return new Response(JSON.stringify({ result: body.method === method ? (method === "rename" ? edit : [{ title: "Fix all", edit }]) : [] }), { status: 200 });
      }));
      const pending = method === "rename"
        ? renames.get("python")!.provideRenameEdits(primary, new Monaco.Position(1, 1), "fixed", token)
        : provide(primary).then((listed) => codeActions.get("python")!.resolveCodeAction!(listed!.actions[0], token));
      await vi.waitFor(() => expect(release).toBeDefined());
      if (change === "workspace") useAppStore.setState({ workingDirectory: "/other-workspace" });
      if (change === "conversation") conversation = "new-owner";
      if (change === "target-content") other.applyEdits([{ range: new Monaco.Range(1, 1, 1, 1), text: "user_" }]);
      if (change === "target-replaced") {
        const uri = other.uri;
        other.dispose();
        Monaco.editor.createModel("other user content", "plaintext", uri);
      }
      if (change === "closed-opened") Monaco.editor.createModel("new user buffer", "plaintext", closed);
      release(new Response(JSON.stringify({ content: "value = 3" }), { status: 200 }));
      const result = await pending;
      if (method === "rename") expect((result as Monaco.languages.WorkspaceEdit).edits).toEqual([]);
      else expect((result as Monaco.languages.CodeAction).edit).toBeUndefined();
      expect(primary.getValue()).toBe("value = 1");
      expect(Monaco.editor.getModel(other.uri)!.getValue()).toBe(change === "target-replaced" ? "other user content" : change === "target-content" ? "user_value = 2" : "value = 2");
      if (change === "workspace" || change === "conversation") expect(Monaco.editor.getModel(closed)).toBeNull();
      if (change === "closed-opened") expect(Monaco.editor.getModel(closed)!.getValue()).toBe("new user buffer");
      Monaco.editor.getModels().forEach(model => model.dispose());
    }
  });

  it("rejects edits to a newly loaded file if the user types before the remaining file finishes loading", async () => {
    const { primary } = await fixtures();
    const first = Monaco.Uri.file("/cpp-editor-test/first-closed.txt");
    const last = Monaco.Uri.file("/cpp-editor-test/last-closed.txt");
    const edit = { changes: { [primary.uri.toString()]: [lspEdit], [first.toString()]: [lspEdit], [last.toString()]: [lspEdit] } };
    let releaseLast!: (response: Response) => void;
    vi.stubGlobal("fetch", vi.fn(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/file")) {
        if (url.searchParams.get("path") === "last-closed.txt") return await new Promise<Response>(resolve => { releaseLast = resolve; });
        return new Response(JSON.stringify({ content: "value = 3" }), { status: 200 });
      }
      const body = JSON.parse(String(init?.body ?? "{}"));
      return new Response(JSON.stringify({ result: body.method === "codeAction" ? [{ title: "Fix all", edit }] : [] }), { status: 200 });
    }));
    const listed = await provide(primary);
    expect(listed!.actions).toHaveLength(1);
    const pending = codeActions.get("python")!.resolveCodeAction!(listed!.actions[0], token);
    await vi.waitFor(() => expect(Monaco.editor.getModel(first)).not.toBeNull());
    const loaded = Monaco.editor.getModel(first)!;
    loaded.applyEdits([{ range: new Monaco.Range(1, 1, 1, 1), text: "user_" }]);
    releaseLast(new Response(JSON.stringify({ content: "value = 4" }), { status: 200 }));
    expect((await pending).edit).toBeUndefined();
    expect(loaded.getValue()).toBe("user_value = 3");
    expect(primary.getValue()).toBe("value = 1");
  });
});
