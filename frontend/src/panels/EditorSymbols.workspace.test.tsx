/* @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as Monaco from "monaco-editor/editor/editor.api.js";
import { EditorSymbols } from "./EditorSymbols";
import { registerEditorLanguageServices, releaseEditorLanguageClient } from "./editor-language-client";
import { LanguageProvider } from "../i18n";
import { bindWorkspaceOwnerRuntime } from "../protocol/workspace-owner";
import { useAppStore } from "../stores";

vi.hoisted(() => {
  Object.defineProperty(document, "queryCommandSupported", { configurable: true, value: () => false });
  Object.defineProperty(globalThis, "CSS", { configurable: true, value: { escape: (value: string) => value } });
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }),
  });
});

const root = "/cpp-workspace-symbols";
let registration: Monaco.IDisposable;
let mainModel: Monaco.editor.ITextModel;
const seenWorkspaceQueries: string[] = [];

const coldSymbol = {
  name: "audit_project_only",
  kind: 12,
  containerName: "",
  location: {
    uri: `file://${root}/cold.cpp`,
    range: { start: { line: 0, character: 4 }, end: { line: 0, character: 22 } },
  },
};

const coldDocSymbol = {
  name: "audit_project_only",
  detail: "",
  kind: 12,
  range: { start: { line: 0, character: 0 }, end: { line: 0, character: 39 } },
  selectionRange: { start: { line: 0, character: 4 }, end: { line: 0, character: 22 } },
};

const mainDocSymbol = {
  name: "main",
  detail: "",
  kind: 12,
  range: { start: { line: 0, character: 0 }, end: { line: 0, character: 24 } },
  selectionRange: { start: { line: 0, character: 4 }, end: { line: 0, character: 8 } },
};

beforeEach(async () => {
  await import("monaco-editor/languages/definitions/cpp/register.js");
  seenWorkspaceQueries.length = 0;
  bindWorkspaceOwnerRuntime(() => ({ session_id: "cpp-sym-session", conversation_id: "cpp-sym-chat", workspace_root: root }));
  useAppStore.setState({
    workingDirectory: root,
    conversationId: "cpp-sym-chat",
    editorTabs: [],
    editorOpenRequests: [],
    activeEditorOpenRequestId: null,
  });
  vi.stubGlobal("fetch", vi.fn(async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? "{}"));
    if (body.method === "documentSymbol") {
      const path = body.documents?.[0]?.path;
      return new Response(JSON.stringify({ result: path === "cold.cpp" ? [coldDocSymbol] : [mainDocSymbol] }), { status: 200 });
    }
    if (body.method === "workspaceSymbol") {
      seenWorkspaceQueries.push(String(body.query ?? ""));
      const query = String(body.query ?? "").toLowerCase();
      return new Response(JSON.stringify({ result: query && "audit_project_only".includes(query) ? [coldSymbol] : [] }), { status: 200 });
    }
    return new Response(JSON.stringify({ result: [] }), { status: 200 });
  }));
  registration = registerEditorLanguageServices(Monaco);
  mainModel = Monaco.editor.createModel("int main() { return 0; }\n", "cpp", Monaco.Uri.parse(`file://${root}/main.cpp`));
});

afterEach(async () => {
  cleanup();
  registration.dispose();
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200 })));
  Monaco.editor.getModels().forEach((model) => model.dispose());
  await releaseEditorLanguageClient(Monaco);
  bindWorkspaceOwnerRuntime(() => undefined);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("finds unopened C++ workspace symbols via LSP workspace/symbol and deduplicates once opened", async () => {
  const onClose = vi.fn();
  const view = render(
    <LanguageProvider locale="zh-CN">
      <EditorSymbols
        monaco={Monaco}
        workspaceRoot={root}
        path={mainModel.uri.toString()}
        project
        sourceFiles={() => []}
        onClose={onClose}
      />
    </LanguageProvider>,
  );

  const search = screen.getByRole("textbox", { name: "搜索符号" });
  fireEvent.change(search, { target: { value: "audit_project_only" } });

  const option = await screen.findByRole("option", { name: /audit_project_only/ });
  expect(option.textContent).toContain("cold.cpp");
  expect(option.textContent).toContain("1");
  // W8ED-09: LSP SymbolKind.Function (12) maps to Monaco Function (11) -> semantic 'function' icon group
  expect(option.querySelector(".mc-symbol-kind-icon")?.getAttribute("data-kind-group")).toBe("function");
  expect(seenWorkspaceQueries).toContain("audit_project_only");

  fireEvent.click(option);
  expect(onClose).toHaveBeenCalledOnce();
  expect(useAppStore.getState().editorOpenRequests).toHaveLength(1);
  expect(useAppStore.getState().editorOpenRequests[0]).toMatchObject({
    path: "cold.cpp",
    line: 1,
    column: 5,
    exact: true,
  });

  // Opening cold.cpp should produce the exact same single result (no duplicate row)
  view.unmount();
  Monaco.editor.createModel("int audit_project_only() { return 11; }\n", "cpp", Monaco.Uri.parse(`file://${root}/cold.cpp`));
  render(
    <LanguageProvider locale="zh-CN">
      <EditorSymbols
        monaco={Monaco}
        workspaceRoot={root}
        path={mainModel.uri.toString()}
        project
        initialQuery="audit_project_only"
        sourceFiles={() => []}
        onClose={() => {}}
      />
    </LanguageProvider>,
  );
  await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
  const optionsAfterOpen = screen.getAllByRole("option");
  expect(optionsAfterOpen).toHaveLength(1);
  expect(optionsAfterOpen[0].textContent).toContain("audit_project_only");
  expect(optionsAfterOpen[0].textContent).toContain("cold.cpp");
});
