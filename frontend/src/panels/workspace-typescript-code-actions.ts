import type * as Monaco from "monaco-editor/editor/editor.api.js";
import { useAppStore } from "../stores";
import { workspacePathsEqual, workspacePathWithin } from "../lib/workspace-path";
import { workspaceRequestOwner } from "../protocol/workspace-owner";
import { workspaceModelTextEdit } from "./workspace-bulk-edit-undo";
import type { WorkspaceTypeScriptCodeFixResult } from "./workspace-typescript-contract";

interface CodeFixWorker {
  getWorkspaceCodeFixesAtPosition(fileName: string, start: number, end: number, codes: number[], options: object): Promise<WorkspaceTypeScriptCodeFixResult>;
}
type WorkerFactory = (...resources: Monaco.Uri[]) => Promise<CodeFixWorker>;
type ModelSnapshot = { model: Monaco.editor.ITextModel; version: number };

/** The standalone TS adapter maps every FileTextChanges to the source model.
 * Preserve the worker's actual target and snapshot before native bulk apply. */
export function workspaceTypeScriptCodeActionProvider(monaco: typeof Monaco, getWorker: () => Promise<WorkerFactory>): Monaco.languages.CodeActionProvider {
  return {
    async provideCodeActions(model, range, context, token) {
      const empty = () => ({ actions: [], dispose() {} });
      if (context.only && context.only !== "quickfix" && !"quickfix".startsWith(context.only + ".")) return empty();
      const root = useAppStore.getState().workingDirectory;
      if (model.uri.scheme !== "file" || !workspacePathWithin(model.uri.fsPath, root)) return empty();
      const owner = workspaceRequestOwner();
      const snapshots = new Map<string, ModelSnapshot>(monaco.editor.getModels()
        .filter(target => target.uri.scheme === "file" && workspacePathWithin(target.uri.fsPath, root))
        .map(target => [target.uri.toString(), { model: target, version: target.getVersionId() }]));
      const current = () => !token.isCancellationRequested && !model.isDisposed()
        && model.getVersionId() === snapshots.get(model.uri.toString())?.version
        && workspacePathsEqual(root, useAppStore.getState().workingDirectory)
        && owner?.session_id === workspaceRequestOwner()?.session_id
        && owner?.conversation_id === workspaceRequestOwner()?.conversation_id;
      if (!current()) return empty();
      const start = model.getOffsetAt({ lineNumber: range.startLineNumber, column: range.startColumn });
      const end = model.getOffsetAt({ lineNumber: range.endLineNumber, column: range.endColumn });
      const [{ FormatHelper }, factory] = await Promise.all([
        import("monaco-editor/languages/features/typescript/tsMode.js"), getWorker(),
      ]);
      if (!current()) return empty();
      const worker = await factory(...[...snapshots.values()].map(snapshot => snapshot.model.uri));
      if (!current()) return empty();
      // Monaco's helper still emits deprecated PascalCase FormatCodeOptions;
      // the current TS code-fix API reads the equivalent FormatCodeSettings.
      const formatOptions = Object.fromEntries(Object.entries(FormatHelper._convertOptions(model.getOptions()))
        .map(([key, value]) => [key[0].toLowerCase() + key.slice(1), value]));
      formatOptions.newLineCharacter = model.getEOL();
      const result = await worker.getWorkspaceCodeFixesAtPosition(model.uri.toString(), start, end,
        context.markers.flatMap(marker => {
          const code = Number(typeof marker.code === "object" ? marker.code.value : marker.code);
          return marker.code !== undefined && Number.isInteger(code) ? [code] : [];
        }), formatOptions);
      if (!current() || !workspacePathsEqual(monaco.Uri.parse(result.workspaceRoot).fsPath, root)) return empty();
      const documents = new Map(result.documents.map(document => [monaco.Uri.parse(document.fileName).toString(), document]));
      const plans = result.fixes.flatMap(fix => {
        // A fix's command/new-file members are part of one operation. Never
        // offer just its supported text changes as a misleading partial fix.
        if (fix.commands?.length || !fix.changes.length || fix.changes.some(change => change.isNewFile)) return [];
        const changes = fix.changes.map(change => ({ ...change, resource: monaco.Uri.parse(change.fileName) }));
        if (changes.some(change => {
          const document = documents.get(change.resource.toString()), snapshot = snapshots.get(change.resource.toString());
          return change.resource.scheme !== "file" || !workspacePathWithin(change.resource.fsPath, root)
            || !document || document.readOnly
            || snapshot && (document.modelVersion !== snapshot.version || snapshot.model.isDisposed()
              || snapshot.model.getVersionId() !== snapshot.version || snapshot.model.getValue() !== document.content)
            || !snapshot && document.modelVersion !== undefined;
        })) return [];
        return [{ fix, changes }];
      });
      if (!plans.length) return empty();
      const { ensureWorkspaceEditModels } = await import("./apply-workspace-buffer-edits");
      if (!current()) return empty();
      await ensureWorkspaceEditModels(monaco, root, plans.flatMap(plan => plan.changes.map(change => change.resource)), {
        isCurrent: current,
        onDidLoadModel(target) {
          const key = target.uri.toString();
          if (!snapshots.has(key)) snapshots.set(key, { model: target, version: target.getVersionId() });
        },
      });
      if (!current()) return empty();
      const actions: Monaco.languages.CodeAction[] = [];
      for (const { fix, changes } of plans) {
        const edits: Monaco.languages.IWorkspaceTextEdit[] = [];
        let valid = true;
        for (const change of changes) {
          const key = change.resource.toString(), target = monaco.editor.getModel(change.resource), snapshot = snapshots.get(key);
          if (!target || target.isDisposed() || target !== snapshot?.model || target.getVersionId() !== snapshot.version
            || target.getValue() !== documents.get(key)?.content) { valid = false; break; }
          for (const edit of change.textChanges) {
            if (!Number.isInteger(edit.span.start) || !Number.isInteger(edit.span.length) || edit.span.start < 0 || edit.span.length < 0
              || edit.span.start + edit.span.length > target.getValueLength()) { valid = false; break; }
            const begin = target.getPositionAt(edit.span.start), finish = target.getPositionAt(edit.span.start + edit.span.length);
            edits.push(workspaceModelTextEdit(target, {
              text: edit.newText,
              range: { startLineNumber: begin.lineNumber, startColumn: begin.column, endLineNumber: finish.lineNumber, endColumn: finish.column },
            }));
          }
          if (!valid) break;
        }
        if (valid && edits.length) actions.push({ title: fix.description, kind: "quickfix", diagnostics: context.markers, edit: { edits } });
      }
      return { actions, dispose() {} };
    },
  };
}

export function registerWorkspaceTypeScriptCodeActions(monaco: typeof Monaco, typescript: typeof import("monaco-editor/languages/features/typescript/register.js")): Monaco.IDisposable {
  const registrations = [
    monaco.languages.registerCodeActionProvider("typescript", workspaceTypeScriptCodeActionProvider(monaco, typescript.getTypeScriptWorker as unknown as () => Promise<WorkerFactory>)),
    monaco.languages.registerCodeActionProvider("javascript", workspaceTypeScriptCodeActionProvider(monaco, typescript.getJavaScriptWorker as unknown as () => Promise<WorkerFactory>)),
  ];
  return { dispose: () => registrations.forEach(registration => registration.dispose()) };
}
