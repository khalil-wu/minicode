import type * as Monaco from "monaco-editor/editor/editor.api.js";
import { IBulkEditService, ResourceEdit, ResourceTextEdit, type BulkEditService, type SnippetTextEdit } from "monaco-editor/editor/browser/services/bulkEditService.js";
import { SnippetParser } from "monaco-editor/editor/contrib/snippet/browser/snippetParser.js";
import { StandaloneServices } from "monaco-editor/editor/standalone/browser/standaloneServices.js";
import { withNativeModelUndoGroup } from "./nativeModelUndoGroup";

const snippetWrappedServices = new WeakSet<BulkEditService>();

function normalizeSnippetEdit<T>(edit: T): { edit: T | ResourceTextEdit; changed: boolean } {
  if (!ResourceTextEdit.is(edit)) return { edit, changed: false };
  const textEdit = edit.textEdit as SnippetTextEdit;
  if (textEdit.insertAsSnippet !== true) return { edit, changed: false };
  const plainText = new SnippetParser().parse(textEdit.text, true).toString();
  const normalized = new ResourceTextEdit(
    edit.resource,
    { ...textEdit, text: plainText, insertAsSnippet: false },
    edit.versionId,
    (edit as { metadata?: unknown }).metadata,
  );
  return { edit: normalized, changed: true };
}

function normalizeSnippetBulkEdits(
  editsIn: ResourceEdit[] | Monaco.languages.WorkspaceEdit,
): ResourceEdit[] | Monaco.languages.WorkspaceEdit {
  const edits = Array.isArray(editsIn) ? editsIn : editsIn.edits;
  let anyChanged = false;
  const nextEdits = edits.map((entry) => {
    const result = normalizeSnippetEdit(entry);
    if (result.changed) anyChanged = true;
    return result.edit;
  });
  if (!anyChanged) return editsIn;
  return Array.isArray(editsIn)
    ? (nextEdits as ResourceEdit[])
    : ({ ...editsIn, edits: nextEdits } as Monaco.languages.WorkspaceEdit);
}

/**
 * Monaco 0.56's StandaloneBulkEditService drops `insertAsSnippet` semantics and
 * writes raw snippet markup like the trailing `$0` directly into the buffer.
 * Decode snippet edits idempotently before delegating while preserving plain text edits.
 */
export function installStandaloneBulkEditSnippetSupport(): void {
  const service = StandaloneServices.get<BulkEditService>(IBulkEditService);
  if (snippetWrappedServices.has(service)) return;
  const baseApply = service.apply;
  service.apply = function (editsIn, options) {
    return baseApply.call(this, normalizeSnippetBulkEdits(editsIn), options);
  };
  snippetWrappedServices.add(service);
}

type UndoRegistration = {
  monaco: typeof Monaco;
  ownsResource: (uri: Monaco.Uri) => boolean;
};

type ServiceUndoDispatch = {
  baseApply: BulkEditService["apply"];
  wrappedApply: BulkEditService["apply"];
  registrations: Set<UndoRegistration>;
};

const serviceUndoDispatches = new WeakMap<BulkEditService, ServiceUndoDispatch>();

function ensureServiceUndoDispatch(service: BulkEditService): ServiceUndoDispatch {
  const existing = serviceUndoDispatches.get(service);
  if (existing) return existing;

  const baseApply = service.apply;
  const registrations = new Set<UndoRegistration>();
  const wrappedApply: BulkEditService["apply"] = function (this: BulkEditService, editsIn, options) {
    const normalizedEditsIn = normalizeSnippetBulkEdits(editsIn);
    if (registrations.size === 0) {
      return baseApply.call(this, normalizedEditsIn, options);
    }
    const edits = Array.isArray(normalizedEditsIn) ? normalizedEditsIn : normalizedEditsIn.edits;
    const resourceEdits = edits.filter(ResourceTextEdit.is);
    if (resourceEdits.length !== edits.length || resourceEdits.length === 0) {
      return baseApply.call(this, normalizedEditsIn, options);
    }

    // Prefer the most recently registered active workspace session that owns all edited resources.
    const activeRegistrations = Array.from(registrations).reverse();
    const owner = activeRegistrations.find((entry) =>
      resourceEdits.every((edit) => entry.ownsResource(edit.resource)),
    );
    if (!owner) {
      return baseApply.call(this, normalizedEditsIn, options);
    }

    const models = [...new Set(resourceEdits.map((edit) => owner.monaco.editor.getModel(edit.resource)))];
    if (models.length < 2 || models.includes(null)) {
      return baseApply.call(this, normalizedEditsIn, options);
    }

    // apply has no await in 0.56.0: the binding ends before Promise users
    // can make a separate edit with its own history.
    return withNativeModelUndoGroup(
      models as Monaco.editor.ITextModel[],
      () => baseApply.call(this, normalizedEditsIn, options),
    );
  };

  service.apply = wrappedApply;
  const dispatch: ServiceUndoDispatch = { baseApply, wrappedApply, registrations };
  serviceUndoDispatches.set(service, dispatch);
  return dispatch;
}

/**
 * Monaco 0.56.0 validates and applies standalone bulk edits synchronously, but
 * omits TextModel's UndoRedoGroup argument. Bind one group for the duration of
 * that native call so a workspace rename is one Undo/Redo across its sources.
 * Native version checks, text-only checks and stack boundaries stay intact.
 * The ownership callback selects the workspace's editable source resources.
 */
export function installWorkspaceBulkEditUndo(monaco: typeof Monaco, ownsResource: (uri: Monaco.Uri) => boolean): Monaco.IDisposable {
  const service = StandaloneServices.get<BulkEditService>(IBulkEditService);
  const dispatch = ensureServiceUndoDispatch(service);
  const registration: UndoRegistration = { monaco, ownsResource };
  dispatch.registrations.add(registration);
  let disposed = false;
  return {
    dispose: () => {
      if (disposed) return;
      disposed = true;
      dispatch.registrations.delete(registration);
      if (dispatch.registrations.size === 0 && service.apply === dispatch.wrappedApply) {
        service.apply = dispatch.baseApply;
        serviceUndoDispatches.delete(service);
      }
    },
  };
}
