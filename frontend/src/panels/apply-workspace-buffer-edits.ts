import type { EditorTextSurface } from "./editor-text-surface";
import { useAppStore } from "../stores";
import {
  editorWorkspaceKey,
  editorPathComparisonKey,
  editorPathsEqual,
  editorStateForWorkspace,
  normalizeEditorPath,
  registerTrackedEditModelBaselineListener,
  registerTrackedEditModelRenameListener,
} from "../stores/shared-helpers";
import { workspacePathWithin, workspaceRootsEqual } from "../lib/workspace-path";
import { editorModelUri } from "./monaco-language-services";
import { readWorkspaceFile } from "../protocol/workspace";
import type * as Monaco from "monaco-editor/editor/editor.api.js";

export interface WorkspaceOffsetEdit { offset: number; length: number; text: string; }
export interface WorkspaceBufferTransaction { before: string; after: string; edits: WorkspaceOffsetEdit[]; label: string; }
export interface WorkspaceBufferEdit {
  path: string; before: string; original?: string; contentHash?: string; sizeBytes?: number; expectedVersion?: number; readOnly?: boolean;
  edits: WorkspaceOffsetEdit[];
}

const surfaces = new Map<string, EditorTextSurface>();
const surfaceListeners = new Set<() => void>();
const surfaceKey = (workspace: string, path: string) => JSON.stringify([editorWorkspaceKey(workspace), editorPathComparisonKey(path, workspace)]);
type TrackedModelState = {
  workspaceRoot: string;
  path: string;
  key: string;
  original: string;
  contentHash: string;
  sizeBytes?: number;
};

const trackedModels = new WeakMap<Monaco.editor.ITextModel, TrackedModelState>();
const trackedStatesByKey = new Map<string, TrackedModelState>();
const retainedModels = new Set<string>();
export const retainsWorkspaceBufferEditModel = (workspace: string, path: string): boolean => retainedModels.has(surfaceKey(workspace, path));

registerTrackedEditModelBaselineListener(({ workspaceRoot, path, original, contentHash, sizeBytes }) => {
  const state = trackedStatesByKey.get(surfaceKey(workspaceRoot, path));
  if (!state) return;
  state.original = original;
  state.contentHash = contentHash ?? "";
  if (sizeBytes !== undefined) state.sizeBytes = sizeBytes;
});

registerTrackedEditModelRenameListener(({ workspaceRoot, oldPath, newPath }) => {
  const source = normalizeEditorPath(oldPath, workspaceRoot);
  const destination = normalizeEditorPath(newPath, workspaceRoot);
  const sourceKey = editorPathComparisonKey(source, workspaceRoot);
  const workspaceKey = editorWorkspaceKey(workspaceRoot);
  for (const state of [...trackedStatesByKey.values()]) {
    if (editorWorkspaceKey(state.workspaceRoot) !== workspaceKey) continue;
    const normalizedOld = normalizeEditorPath(state.path, workspaceRoot);
    const key = editorPathComparisonKey(normalizedOld, workspaceRoot);
    if (key !== sourceKey && !key.startsWith(`${sourceKey}/`)) continue;
    const nextPath = `${destination}${normalizedOld.slice(source.length)}`;
    const nextKey = surfaceKey(workspaceRoot, nextPath);
    if (trackedStatesByKey.get(state.key) === state) {
      trackedStatesByKey.delete(state.key);
      retainedModels.delete(state.key);
    }
    state.path = nextPath;
    state.key = nextKey;
    trackedStatesByKey.set(nextKey, state);
    retainedModels.add(nextKey);
  }
});

export function registerWorkspaceEditorSurface(workspace: string, path: string, editor: EditorTextSurface): () => void {
  const key = surfaceKey(workspace, path);
  surfaces.set(key, editor);
  surfaceListeners.forEach(listener => listener());
  return () => {
    if (surfaces.get(key) !== editor) return;
    surfaces.delete(key);
    surfaceListeners.forEach(listener => listener());
  };
}

export function getWorkspaceEditorSurface(workspace: string, path: string): EditorTextSurface | undefined {
  return surfaces.get(surfaceKey(workspace, path));
}

export function subscribeWorkspaceEditorSurfaces(listener: () => void): () => void {
  surfaceListeners.add(listener);
  return () => { surfaceListeners.delete(listener); };
}

export function applyOffsetEdits(before: string, edits: WorkspaceOffsetEdit[]): string {
  let cursor = 0;
  const parts: string[] = [];
  for (const edit of [...edits].sort((a, b) => a.offset - b.offset)) {
    parts.push(before.slice(cursor, edit.offset), edit.text);
    cursor = edit.offset + edit.length;
  }
  return parts.join("") + before.slice(cursor);
}

export function offsetRange(before: string, edit: WorkspaceOffsetEdit) {
  const position = (offset: number) => {
    const lines = before.slice(0, offset).split(/\r\n|\r|\n/);
    return { line: lines.length, column: lines.at(-1)!.length + 1 };
  };
  const start = position(edit.offset);
  const end = position(edit.offset + edit.length);
  return { startLineNumber: start.line, startColumn: start.column, endLineNumber: end.line, endColumn: end.column };
}

type EditModelHost = { editor: Pick<typeof Monaco.editor, "createModel" | "getModel"> };
type EditModelFile = { path: string; resource: Monaco.Uri; before: string; original?: string; contentHash?: string; sizeBytes?: number };

/** A model edited outside an open tab keeps the store's tab in step, so the
 * change shows up as a dirty buffer the user can review and save. */
export function trackWorkspaceEditModel(monaco: EditModelHost, workspaceRoot: string, file: EditModelFile, existing?: Monaco.editor.ITextModel | null): Monaco.editor.ITextModel {
  const model = existing ?? monaco.editor.createModel(file.before, undefined, file.resource);
  const key = surfaceKey(workspaceRoot, file.path);
  const nextOriginal = file.original ?? file.before;
  const existingState = trackedModels.get(model);
  if (existingState) {
    const current = useAppStore.getState();
    const owner = workspaceRootsEqual(current.workingDirectory, workspaceRoot) ? current : editorStateForWorkspace(workspaceRoot);
    const tab = owner.editorTabs.find((entry) => editorPathsEqual(entry.path, file.path, workspaceRoot));
    const isTabDirty = Boolean(tab && tab.content !== tab.original);
    if (!tab || (!isTabDirty && tab.original === nextOriginal)) {
      if (existingState.key !== key) {
        if (trackedStatesByKey.get(existingState.key) === existingState) {
          trackedStatesByKey.delete(existingState.key);
          retainedModels.delete(existingState.key);
        }
        existingState.key = key;
      }
      existingState.workspaceRoot = workspaceRoot;
      existingState.path = file.path;
      existingState.original = nextOriginal;
      existingState.contentHash = file.contentHash ?? "";
      existingState.sizeBytes = file.sizeBytes;
      trackedStatesByKey.set(key, existingState);
      retainedModels.add(key);
    }
    return model;
  }

  const state: TrackedModelState = {
    workspaceRoot,
    path: file.path,
    key,
    original: nextOriginal,
    contentHash: file.contentHash ?? "",
    sizeBytes: file.sizeBytes,
  };
  trackedModels.set(model, state);
  trackedStatesByKey.set(key, state);
  retainedModels.add(key);
  const changed = model.onDidChangeContent(() => {
    const current = useAppStore.getState();
    const owner = workspaceRootsEqual(current.workingDirectory, state.workspaceRoot) ? current : editorStateForWorkspace(state.workspaceRoot);
    const tab = owner.editorTabs.find((entry) => editorPathsEqual(entry.path, state.path, state.workspaceRoot));
    current.adoptEditorModelChanges([{
      path: state.path,
      content: model.getValue(undefined, true),
      original: tab?.original ?? state.original,
      contentHash: tab?.contentHash ?? state.contentHash,
      sizeBytes: tab?.sizeBytes ?? state.sizeBytes,
    }], state.workspaceRoot);
  });
  model.onWillDispose(() => {
    changed.dispose();
    trackedModels.delete(model);
    if (trackedStatesByKey.get(state.key) === state) {
      trackedStatesByKey.delete(state.key);
      retainedModels.delete(state.key);
    }
  });
  return model;
}

export type LoadedWorkspaceEditModelInfo = {
  uri: string;
  contentHash?: string;
  newlyLoaded: boolean;
};

/** Monaco's bulk edit service rejects a target without a model. A closed
 * workspace document is loaded into a tracked buffer first, so a language
 * service rename lands in a visible, saveable tab instead of a bad edit. */
export async function ensureWorkspaceEditModels(monaco: EditModelHost, workspaceRoot: string, resources: Monaco.Uri[], options: {
  isCurrent?: () => boolean;
  onDidLoadModel?: (model: Monaco.editor.ITextModel, info?: LoadedWorkspaceEditModelInfo) => void;
} = {}): Promise<void> {
  if (options.isCurrent?.() === false) return;
  const missing = new Map<string, Monaco.Uri>();
  const existingModels = new Map<string, { resource: Monaco.Uri; model: Monaco.editor.ITextModel }>();
  for (const resource of resources) {
    if (resource.scheme !== "file" || !workspacePathWithin(resource.fsPath, workspaceRoot)) continue;
    const existing = monaco.editor.getModel(resource);
    if (existing) {
      existingModels.set(resource.toString(), { resource, model: existing });
      continue;
    }
    missing.set(resource.toString(), resource);
  }
  const trackExisting = (resource: Monaco.Uri, model: Monaco.editor.ITextModel) => {
    const path = normalizeEditorPath(resource.fsPath, workspaceRoot);
    const current = useAppStore.getState();
    const owner = workspaceRootsEqual(current.workingDirectory, workspaceRoot) ? current : editorStateForWorkspace(workspaceRoot);
    const tab = owner.editorTabs.find((entry) => editorPathsEqual(entry.path, path, workspaceRoot));
    if (tab?.readOnly) return;
    const before = model.getValue(undefined, true);
    trackWorkspaceEditModel(monaco, workspaceRoot, {
      path,
      resource,
      before,
      original: tab?.original ?? before,
      contentHash: tab?.contentHash,
      sizeBytes: tab?.sizeBytes,
    }, model);
  };
  for (const { resource, model } of existingModels.values()) {
    trackExisting(resource, model);
  }
  await Promise.all([...missing.values()].map(async (resource) => {
    const path = normalizeEditorPath(resource.fsPath, workspaceRoot);
    const file = await readWorkspaceFile(path, workspaceRoot);
    if (options.isCurrent?.() === false) return;
    const existing = monaco.editor.getModel(resource);
    if (existing) {
      trackExisting(resource, existing);
      return;
    }
    const model = trackWorkspaceEditModel(monaco, workspaceRoot, { path, resource, before: file.content, contentHash: file.content_hash, sizeBytes: file.size_bytes ?? file.size });
    options.onDidLoadModel?.(model, { uri: resource.toString(), contentHash: file.content_hash, newlyLoaded: true });
  }));
}

/** One explicit edit command for search replacements and language-service fixes. */
export async function applyWorkspaceBufferEdits(workspaceRoot: string, files: WorkspaceBufferEdit[], label: string): Promise<void> {
  const [monaco, { StandaloneServices }, { IBulkEditService }, { withNativeModelUndoGroup }] = await Promise.all([
    import("./monaco-runtime"),
    import("monaco-editor/editor/standalone/browser/standaloneServices.js"),
    import("monaco-editor/editor/browser/services/bulkEditService.js"),
    import("./native-model-undo-group"),
  ]);
  const state = useAppStore.getState();
  if (!workspaceRootsEqual(state.workingDirectory, workspaceRoot)) throw new Error("工作区已切换，请回到原工作区后重新预览。");
  const resolved = files.map((file) => {
    const eol = file.before.match(/\r\n|\r|\n/)?.[0] ?? "\n";
    const edits = file.edits.map((edit) => ({ ...edit, text: edit.text.replace(/\r\n|\r|\n/g, eol) }));
    const path = normalizeEditorPath(file.path.startsWith("file:") ? monaco.Uri.parse(file.path).fsPath : file.path, workspaceRoot);
    const resource = monaco.Uri.parse(editorModelUri(path, workspaceRoot));
    if (!workspacePathWithin(resource.fsPath, workspaceRoot)) throw new Error(`文件不属于当前工作区：${path}`);
    const tab = state.editorTabs.find((entry) => editorPathsEqual(entry.path, path, workspaceRoot));
    const markdown = /\.mdx?$/i.test(path);
    const surface = markdown ? surfaces.get(surfaceKey(workspaceRoot, path)) : undefined;
    const surfaceModel = surface?.getModel();
    const surfaceText = surfaceModel?.getValueInRange({ startLineNumber: 1, startColumn: 1,
      endLineNumber: surfaceModel.getLineCount(), endColumn: surfaceModel.getLineMaxColumn(surfaceModel.getLineCount()) });
    const model = markdown ? null : monaco.editor.getModel(resource);
    const current = tab?.content ?? model?.getValue(undefined, true) ?? file.before;
    if (file.readOnly || tab?.readOnly) throw new Error(`文件仅供只读：${path}`);
    if (current !== file.before || (surfaceText !== undefined && surfaceText !== file.before) || (model && model.getValue(undefined, true) !== file.before)
      || (model && file.expectedVersion !== undefined && model.getVersionId() !== file.expectedVersion)) throw new Error(`${path} 已改变，请重新计算并预览修改。`);
    return { ...file, edits, path, resource, tab, markdown, model, after: applyOffsetEdits(file.before, edits) };
  });
  const native = resolved.filter((file) => !file.markdown).map((file) => ({ ...file, model: trackWorkspaceEditModel(monaco, workspaceRoot, file, file.model) }));
  const bulk = StandaloneServices.get<import("monaco-editor/editor/browser/services/bulkEditService.js").BulkEditService>(IBulkEditService);
  const edits = native.flatMap((file) => file.edits.map((edit) => ({ resource: file.resource, versionId: file.model.getVersionId(), textEdit: { range: offsetRange(file.before, edit), text: edit.text } })));
  if (edits.length) await withNativeModelUndoGroup(native.map((file) => file.model), () => bulk.apply({ edits }, { label }));
  for (const file of resolved.filter((entry) => entry.markdown)) {
    const surface = surfaces.get(surfaceKey(workspaceRoot, file.path));
    if (surface) {
      surface.pushUndoStop?.();
      surface.executeEdits(label, file.edits.map((edit) => ({ range: offsetRange(file.before, edit), text: edit.text, forceMoveMarkers: true })));
      surface.pushUndoStop?.();
    } else {
      useAppStore.getState().queueEditorBufferTransaction(file.path, { before: file.before, after: file.after, edits: file.edits, label }, file.original ?? file.before, file.contentHash ?? "", workspaceRoot);
    }
  }
  useAppStore.getState().adoptEditorModelChanges(resolved.map((file) => ({ path: file.path, content: file.after, original: file.original ?? file.before,
    contentHash: file.contentHash ?? "", sizeBytes: file.sizeBytes })), workspaceRoot);
  if (resolved[0]) useAppStore.getState().openEditorFile(resolved[0].path, undefined, { exact: true });
}
