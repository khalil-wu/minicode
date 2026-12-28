/* @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as monaco from "./monaco-runtime";
import { StandaloneServices } from "monaco-editor/editor/standalone/browser/standaloneServices.js";
import { IBulkEditService, type BulkEditService } from "monaco-editor/editor/browser/services/bulkEditService.js";
import { typescript as ts } from "monaco-editor/languages/features/typescript/lib/typescriptServices.js";
import { WorkspaceTypeScriptService } from "./workspace-typescript-service";
import { WORKSPACE_TYPESCRIPT_METADATA_URI } from "./workspace-typescript-contract";
import { workspaceTypeScriptCodeActionProvider } from "./workspace-typescript-code-actions";
import { installStandaloneBulkEditSnippetSupport, installWorkspaceBulkEditUndo } from "./workspace-bulk-edit-undo";
import { useAppStore } from "../stores";
import { bindWorkspaceOwnerRuntime } from "../protocol/workspace-owner";

vi.hoisted(() => {
  Object.defineProperty(document, "queryCommandSupported", { configurable: true, value: () => false });
  Object.defineProperty(window, "matchMedia", { configurable: true, value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) });
});
const root = "/ts-fix-audit";
const uri = (name: string) => monaco.Uri.file(`${root}/${name}`);
const mainText = 'import { Counter } from "./model";\nconst counter = new Counter();\ncounter.increment();\n';
const targetText = "export class Counter {}\n";
const token = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) };
const marker = { startLineNumber: 3, startColumn: 9, endLineNumber: 3, endColumn: 18, message: "Missing increment", severity: monaco.MarkerSeverity.Error, code: "2339" };
const range = new monaco.Range(3, 9, 3, 18);
const context = { markers: [marker], trigger: monaco.languages.CodeActionTriggerType.Invoke };
const bulk = () => StandaloneServices.get<BulkEditService>(IBulkEditService);
beforeEach(installStandaloneBulkEditSnippetSupport);
beforeEach(() => useAppStore.setState({ workingDirectory: root, editorTabs: [], activeTabPath: null, activeEditorPath: null, editorOpenRequests: [] }));
afterEach(() => {
  monaco.editor.getModels().forEach(model => model.dispose());
  bindWorkspaceOwnerRuntime(() => undefined);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const fixture = (openTarget = true, readOnly = false) => {
  const primary = monaco.editor.createModel(mainText, "typescript", uri("consumer.ts"));
  const target = openTarget ? monaco.editor.createModel(targetText, "typescript", uri("model.ts")) : undefined;
  const service = new WorkspaceTypeScriptService({ getMirrorModels: () => monaco.editor.getModels().map(model => ({ uri: model.uri, version: model.getVersionId(), getValue: () => model.getValue() })) }, {
    compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.NodeJs },
    extraLibs: {
      [primary.uri.toString()]: { version: 1, content: mainText }, [uri("model.ts").toString()]: { version: 1, content: targetText },
      [WORKSPACE_TYPESCRIPT_METADATA_URI]: { version: 1, content: JSON.stringify({ workspaceRoot: uri("").toString(), caseSensitive: true,
        sourceFileNames: [primary.uri.toString(), uri("model.ts").toString()], readOnlyFileNames: readOnly ? [uri("model.ts").toString()] : [] }) },
    },
  });
  const provider = workspaceTypeScriptCodeActionProvider(monaco, async () => async () => service);
  const provide = () => provider.provideCodeActions(primary, range, context, token);
  return { primary, target, service, provide };
};
const methodFix = (result: monaco.languages.CodeActionList | null | undefined) => result!.actions.find(action => action.title === "Declare method 'increment'")!;

describe("workspace TypeScript code actions through real native models", () => {
  it("applies a real cross-file method declaration to the dirty target and preserves its undo history", async () => {
    const { primary, target, provide } = fixture();
    target!.applyEdits([{ range: new monaco.Range(1, 1, 1, 1), text: "// unsaved target\n" }]);
    const before = target!.getValue(), version = target!.getVersionId();
    const action = methodFix(await provide());
    expect(action.edit!.edits).toEqual(expect.arrayContaining([expect.objectContaining({ resource: target!.uri, versionId: version })]));
    await bulk().apply(action.edit!);
    expect(primary.getValue()).toBe(mainText);
    expect(target!.getValue()).toContain("\n    increment() {\n        throw new Error");
    expect(target!.getValue()).toContain("// unsaved target");
    await target!.undo();
    expect(target!.getValue()).toBe(before);
    await target!.redo();
    expect(target!.getValue()).toContain("increment()");
  });

  it("loads a closed target into a saveable dirty buffer and converts offsets using that target", async () => {
    const { primary, provide } = fixture(false);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ content: targetText, content_hash: "target-hash" }), { status: 200 })));
    const action = methodFix(await provide());
    await bulk().apply(action.edit!);
    expect(primary.getValue()).toBe(mainText);
    expect(useAppStore.getState().editorTabs).toContainEqual(expect.objectContaining({ path: "model.ts", original: targetText, content: expect.stringContaining("increment()"), contentHash: "target-hash" }));
  });

  it("rejects stale target versions before native application", async () => {
    const { primary, target, provide } = fixture();
    const action = methodFix(await provide());
    target!.applyEdits([{ range: new monaco.Range(1, 1, 1, 1), text: "// later user edit\n" }]);
    await expect(bulk().apply(action.edit!)).rejects.toThrow("model changed");
    expect(primary.getValue()).toBe(mainText);
    expect(target!.getValue()).not.toContain("increment()");
  });

  it("rejects a pending fix for a reopened model and applies a fresh fix with native undo", async () => {
    const { primary, target, provide } = fixture();
    const stale = methodFix(await provide());
    const version = target!.getVersionId();
    target!.dispose();
    const text = "// reopened file\n" + targetText;
    const reopened = monaco.editor.createModel(text, "typescript", uri("model.ts"));
    expect(reopened.getVersionId()).toBe(version);
    await expect(bulk().apply(stale.edit!)).rejects.toThrow("model changed");
    expect(reopened.getValue()).toBe(text);
    expect(primary.getValue()).toBe(mainText);
    const fresh = methodFix(await provide());
    await bulk().apply(fresh.edit!);
    expect(reopened.getValue()).toContain("increment()");
    await reopened.undo();
    expect(reopened.getValue()).toBe(text);
  });

  it.each(["command", "new-file", "readonly", "outside"])("rejects the entire mixed %s fix before loading or editing targets", async kind => {
    const { primary, target, service, provide } = fixture(true, kind === "readonly");
    if (kind !== "readonly") {
      const native = service.getWorkspaceCodeFixesAtPosition.bind(service);
      vi.spyOn(service, "getWorkspaceCodeFixesAtPosition").mockImplementation(async (...args) => {
        const result = await native(...args);
        return { ...result, fixes: result.fixes.map(fix => ({ ...fix,
          ...(kind === "command" ? { commands: [{ type: "install package" } as never] } : {}),
          changes: [...fix.changes, ...(kind === "new-file" ? [{ fileName: uri("new.ts").toString(), isNewFile: true, textChanges: [] }]
            : kind === "outside" ? [{ fileName: "file:///other/secret.ts", textChanges: [] }] : [])],
        })) };
      });
    }
    expect((await provide())!.actions).toEqual([]);
    expect(primary.getValue()).toBe(mainText);
    expect(target!.getValue()).toBe(targetText);
  });

  it.each(["workspace", "conversation", "opened", "disk-changed"])("discards a closed-target fix when %s changes during loading", async change => {
    const { primary, provide } = fixture(false);
    let conversation = "original";
    bindWorkspaceOwnerRuntime(() => ({ session_id: "session", conversation_id: conversation, workspace_root: root }));
    let release!: (value: Response) => void;
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(resolve => { release = resolve; })));
    const pending = provide();
    await vi.waitFor(() => expect(release).toBeDefined());
    if (change === "workspace") useAppStore.setState({ workingDirectory: "/other" });
    if (change === "conversation") conversation = "new";
    if (change === "opened") monaco.editor.createModel("// user opened\n" + targetText, "typescript", uri("model.ts"));
    release(new Response(JSON.stringify({ content: change === "disk-changed" ? "// external edit\n" + targetText : targetText }), { status: 200 }));
    expect((await pending)!.actions).toEqual([]);
    expect(primary.getValue()).toBe(mainText);
    if (change === "workspace" || change === "conversation") expect(monaco.editor.getModel(uri("model.ts"))).toBeNull();
  });

  it("preflights all files atomically and uses one native undo group for a multi-file fix", async () => {
    const { primary, target, service, provide } = fixture();
    const native = service.getWorkspaceCodeFixesAtPosition.bind(service);
    vi.spyOn(service, "getWorkspaceCodeFixesAtPosition").mockImplementation(async (...args) => {
      const result = await native(...args);
      return { ...result, documents: [...result.documents, { fileName: primary.uri.toString(), content: mainText, modelVersion: primary.getVersionId(), readOnly: false }],
        fixes: result.fixes.map(fix => ({ ...fix, changes: [...fix.changes, { fileName: primary.uri.toString(), textChanges: [{ span: { start: 0, length: 0 }, newText: "// complete fix\n" }] }] })) };
    });
    const undo = installWorkspaceBulkEditUndo(monaco, resource => resource.fsPath.startsWith(root + "/"));
    try {
      const action = methodFix(await provide());
      await bulk().apply(action.edit!);
      expect(primary.getValue()).toContain("// complete fix");
      expect(target!.getValue()).toContain("increment()");
      await target!.undo();
      expect(primary.getValue()).toBe(mainText);
      expect(target!.getValue()).toBe(targetText);
      const stale = methodFix(await provide());
      primary.applyEdits([{ range: new monaco.Range(1, 1, 1, 1), text: "// user\n" }]);
      await expect(bulk().apply(stale.edit!)).rejects.toThrow("model changed");
      expect(target!.getValue()).toBe(targetText);
    } finally { undo.dispose(); }
  });
});
