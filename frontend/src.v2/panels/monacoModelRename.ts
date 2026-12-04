import type * as Monaco from "monaco-editor/editor/editor.api.js";

interface UndoSnapshot { resource: Monaco.Uri; elements: number[] }
interface ModelUndoActual {
  setModel?: (model: RenameableModel | Monaco.Uri) => void;
  matchesResource?: (resource: Monaco.Uri) => boolean;
}
type RemovedResourcesContainer =
  | Map<string, unknown>
  | { elements: Map<string, unknown> };

interface ModelUndoElement {
  type?: number;
  actual?: ModelUndoActual;
  strResource?: string;
  resourceLabel?: string;
  strResources?: string[];
  resourceLabels?: string[];
  invalidatedResources?: RemovedResourcesContainer | null;
  removedResources?: RemovedResourcesContainer | null;
  setValid?: ((isValid: boolean) => void) | ((resourceLabel: string, strResource: string, isValid: boolean) => void);
}

function rewriteRemovedResourcesKey(
  container: RemovedResourcesContainer | null | undefined,
  oldKey: string,
  newKey: string,
  nextLabel: string,
): void {
  if (!container) return;
  const map = container instanceof Map
    ? container
    : (container.elements instanceof Map ? container.elements : null);
  if (!map || !map.has(oldKey)) return;
  const entry = map.get(oldKey);
  map.delete(oldKey);
  if (entry && typeof entry === "object" && "resourceLabel" in entry) {
    (entry as { resourceLabel: string }).resourceLabel = nextLabel;
  }
  map.set(newKey, entry);
}
interface ModelUndoStack {
  strResource: string;
  resourceLabel: string;
  _past: ModelUndoElement[];
  _future: ModelUndoElement[];
}

function isWorkspaceUndoElement(element: ModelUndoElement): boolean {
  return element.type === 1
    || (Array.isArray(element.strResources) && element.strResources.length > 1)
    || (typeof element.setValid === "function" && element.setValid.length >= 3);
}

function markUndoElementValid(element: ModelUndoElement, resourceLabel: string, strResource: string, isValid: boolean): void {
  if (typeof element.setValid !== "function") return;
  if (isWorkspaceUndoElement(element)) {
    (element.setValid as (label: string, key: string, valid: boolean) => void)(resourceLabel, strResource, isValid);
  } else {
    (element.setValid as (valid: boolean) => void)(isValid);
  }
}

function rewriteUndoElementResource(
  element: ModelUndoElement,
  oldKey: string,
  newKey: string,
  nextUri: Monaco.Uri,
  nextTarget?: RenameableModel | Monaco.Uri,
): void {
  const nextLabel = nextUri.fsPath;
  if (isWorkspaceUndoElement(element)) {
    if (element.strResource === oldKey) {
      element.strResource = newKey;
      element.resourceLabel = nextLabel;
    }
    if (Array.isArray(element.strResources)) {
      const nextResources = [...element.strResources];
      const nextLabels = Array.isArray(element.resourceLabels) ? [...element.resourceLabels] : undefined;
      for (let index = 0; index < nextResources.length; index += 1) {
        if (nextResources[index] === oldKey) {
          nextResources[index] = newKey;
          if (nextLabels && index < nextLabels.length) nextLabels[index] = nextLabel;
        }
      }
      element.strResources = nextResources;
      if (nextLabels) element.resourceLabels = nextLabels;
    }
    rewriteRemovedResourcesKey(element.invalidatedResources, oldKey, newKey, nextLabel);
    rewriteRemovedResourcesKey(element.removedResources, oldKey, newKey, nextLabel);
    if (nextTarget && typeof element.actual?.setModel === "function"
      && (!element.actual.matchesResource || element.actual.matchesResource(nextUri))) {
      element.actual.setModel(nextTarget);
    }
    return;
  }
  element.strResource = newKey;
  element.resourceLabel = nextLabel;
  element.strResources = [newKey];
  element.resourceLabels = [nextLabel];
  if (nextTarget) element.actual?.setModel?.(nextTarget);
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
    rewriteUndoElementResource(element, oldKey, newKey, nextUri, nextUri);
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
    if (element.actual?.setModel && (!element.actual.matchesResource || element.actual.matchesResource(model.uri))) {
      element.actual.setModel(model as RenameableModel);
      rebound = true;
    }
    markUndoElementValid(element, model.uri.fsPath, key, true);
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

  const service = captureMonacoUndoService(original) ?? resolveUndoService(monaco);
  if (service) {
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
        if (!isWorkspaceUndoElement(element) && typeof element.actual?.setModel !== "function") continue;
        rewriteUndoElementResource(element, oldKey, newKey, renamed.uri, renamed);
      }
      service._editStacks.set(newKey, stack);
    }
  }
  renamed._overwriteVersionId(original.getVersionId());
  renamed._overwriteAlternativeVersionId(original.getAlternativeVersionId());
  const initial = original.getInitialUndoRedoSnapshot();
  renamed._overwriteInitialUndoRedoSnapshot(initial ? { resource: renamed.uri, elements: initial.elements } : null);
  return renamed;
}
