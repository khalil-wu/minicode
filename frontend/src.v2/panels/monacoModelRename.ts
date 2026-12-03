import type * as Monaco from "monaco-editor/editor/editor.api.js";

interface UndoSnapshot { resource: Monaco.Uri; elements: number[] }
interface ModelUndoElement {
  actual: { setModel: (model: RenameableModel | Monaco.Uri) => void; matchesResource?: (resource: Monaco.Uri) => boolean };
  strResource: string;
  resourceLabel: string;
  strResources: string[];
  resourceLabels: string[];
  setValid?: (isValid: boolean) => void;
}
interface ModelUndoStack {
  strResource: string;
  resourceLabel: string;
  _past: ModelUndoElement[];
  _future: ModelUndoElement[];
}
export interface MonacoUndoService {
  getUriComparisonKey: (resource: Monaco.Uri) => string;
  removeElements: (resource: Monaco.Uri) => void;
  setElementsValidFlag?: (resource: Monaco.Uri, isValid: boolean, filter: (element: unknown) => boolean) => void;
  _editStacks: Map<string, ModelUndoStack>;
}
interface RenameableModel extends Monaco.editor.ITextModel {
  _undoRedoService: MonacoUndoService;
  getInitialUndoRedoSnapshot: () => UndoSnapshot | null;
  _overwriteVersionId: (version: number) => void;
  _overwriteAlternativeVersionId: (version: number) => void;
  _overwriteInitialUndoRedoSnapshot: (snapshot: UndoSnapshot | null) => void;
}

export function captureMonacoUndoService(target: unknown): MonacoUndoService | null {
  if (!target || typeof target !== "object") return null;
  const obj = target as {
    _undoRedoService?: MonacoUndoService;
    _commandManager?: { _undoRedoService?: MonacoUndoService };
    getModel?: () => unknown;
  };
  if (obj._undoRedoService?._editStacks instanceof Map) return obj._undoRedoService;
  if (obj._commandManager?._undoRedoService?._editStacks instanceof Map) return obj._commandManager._undoRedoService;
  if (typeof obj.getModel === "function") {
    const model = obj.getModel() as {
      _undoRedoService?: MonacoUndoService;
      _commandManager?: { _undoRedoService?: MonacoUndoService };
    } | null;
    if (model?._undoRedoService?._editStacks instanceof Map) return model._undoRedoService;
    if (model?._commandManager?._undoRedoService?._editStacks instanceof Map) return model._commandManager._undoRedoService;
  }
  return null;
}

function resolveUndoService(monaco: typeof Monaco, fallback?: MonacoUndoService | null): MonacoUndoService | null {
  if (fallback?._editStacks instanceof Map) return fallback;
  const models = monaco.editor?.getModels?.() ?? [];
  for (const model of models) {
    const captured = captureMonacoUndoService(model);
    if (captured) return captured;
  }
  return null;
}

export function renameDisposedMonacoModelHistory(
  monaco: typeof Monaco,
  previousUri: Monaco.Uri,
  nextUri: Monaco.Uri,
  undoService?: MonacoUndoService | null,
): boolean {
  const service = resolveUndoService(monaco, undoService);
  if (!service) return false;
  const oldKey = service.getUriComparisonKey(previousUri);
  const newKey = service.getUriComparisonKey(nextUri);
  if (oldKey === newKey) return false;
  service.removeElements(nextUri);
  const stack = service._editStacks.get(oldKey);
  if (!stack) return false;
  service._editStacks.delete(oldKey);
  stack.strResource = newKey;
  stack.resourceLabel = nextUri.fsPath;
  for (const element of [...stack._past, ...stack._future]) {
    element.strResource = newKey;
    element.resourceLabel = nextUri.fsPath;
    element.strResources = [newKey];
    element.resourceLabels = [nextUri.fsPath];
    element.actual?.setModel?.(nextUri);
  }
  service._editStacks.set(newKey, stack);
  return true;
}

export function rebindMonacoModelUndoStack(
  model: Monaco.editor.ITextModel | null | undefined,
  undoService?: MonacoUndoService | null,
): boolean {
  if (!model) return false;
  const service = captureMonacoUndoService(model) ?? undoService ?? null;
  if (!service) return false;
  const key = service.getUriComparisonKey(model.uri);
  const stack = service._editStacks.get(key);
  if (!stack) return false;
  let rebound = false;
  for (const element of [...stack._past, ...stack._future]) {
    if (element.actual && (!element.actual.matchesResource || element.actual.matchesResource(model.uri))) {
      element.actual.setModel(model as RenameableModel);
      rebound = true;
    }
    element.setValid?.(true);
  }
  if (typeof service.setElementsValidFlag === "function") {
    service.setElementsValidFlag(model.uri, true, (actual) => {
      const candidate = actual as { matchesResource?: (uri: Monaco.Uri) => boolean } | null;
      return !candidate?.matchesResource || candidate.matchesResource(model.uri);
    });
  }
  return rebound;
}

/**
 * Monaco 0.56.0 has no public model-URI rename API. Its standalone editor keeps
 * per-model SingleModelEditStackElements, including bulk text edits. Moving
 * that exact resource stack preserves undo groups, redo and saved-version IDs
 * while language services receive the new real file URI. Keep this contract
 * aligned when upgrading the project's pinned Monaco version.
 *
 * The caller detaches and disposes the old model after restoring its view.
 */
export function renameMonacoModel(monaco: typeof Monaco, source: Monaco.editor.ITextModel, target: Monaco.Uri): Monaco.editor.ITextModel {
  const original = source as RenameableModel;
  const indexedTarget = monaco.editor.getModel(target);
  const renamed = (indexedTarget ?? monaco.editor.createModel(original.getValue(undefined, true), original.getLanguageId(), target)) as RenameableModel;
  if (indexedTarget) {
    renamed.setValue(original.getValue(undefined, true));
  }
  renamed.updateOptions(original.getOptions());
  renamed.setEOL(original.getEOL() === "\r\n" ? monaco.editor.EndOfLineSequence.CRLF : monaco.editor.EndOfLineSequence.LF);

  const service = original._undoRedoService;
  const oldKey = service.getUriComparisonKey(original.uri);
  const newKey = service.getUriComparisonKey(renamed.uri);
  // A previously closed file can leave history under the destination URI.
  // The renamed buffer owns its source history, including an empty history.
  service.removeElements(renamed.uri);
  const stack = service._editStacks.get(oldKey);
  if (stack) {
    service._editStacks.delete(oldKey);
    stack.strResource = newKey;
    stack.resourceLabel = renamed.uri.fsPath;
    for (const element of [...stack._past, ...stack._future]) {
      if (typeof element.actual?.setModel !== "function") continue;
      element.strResource = newKey;
      element.resourceLabel = renamed.uri.fsPath;
      element.strResources = [newKey];
      element.resourceLabels = [renamed.uri.fsPath];
      element.actual.setModel(renamed);
    }
    service._editStacks.set(newKey, stack);
  }
  renamed._overwriteVersionId(original.getVersionId());
  renamed._overwriteAlternativeVersionId(original.getAlternativeVersionId());
  const initial = original.getInitialUndoRedoSnapshot();
  renamed._overwriteInitialUndoRedoSnapshot(initial ? { resource: renamed.uri, elements: initial.elements } : null);
  return renamed;
}
