import type * as Monaco from "monaco-editor/editor/editor.api.js";
import { StandaloneServices } from "monaco-editor/editor/standalone/browser/standaloneServices.js";
import { IUndoRedoService } from "monaco-editor/platform/undoRedo/common/undoRedo.js";
import { workspacePathWithin, workspacePathsEqual } from "../lib/workspace-path";
import {
  compareWriteWorkspaceFile,
  deleteWorkspacePath,
  readWorkspaceFile,
  renameWorkspacePath,
  writeWorkspaceFile,
} from "../protocol/workspace";
import { workspaceRequestOwner, workspaceRequestPath } from "../protocol/workspace-owner";
import { ApiError } from "../protocol/api";
import { useAppStore } from "../stores";
import { ensureWorkspaceEditModels, trackWorkspaceEditModel } from "./apply-workspace-buffer-edits";
import { renameMonacoModel } from "./monaco-model-rename";

export type LspPosition = { line: number; character: number };
export type LspRange = { start: LspPosition; end: LspPosition };
export type LspTextEdit = { range: LspRange; newText: string };
export type LspTextDocumentEdit = {
  textDocument?: { uri?: string; version?: number | null };
  edits?: LspTextEdit[];
};
export type LspCreateFileOp = {
  kind: "create";
  uri?: string;
  options?: { overwrite?: boolean; ignoreIfExists?: boolean };
};
export type LspRenameFileOp = {
  kind: "rename";
  oldUri?: string;
  newUri?: string;
  options?: { overwrite?: boolean; ignoreIfExists?: boolean };
};
export type LspDeleteFileOp = {
  kind: "delete";
  uri?: string;
  options?: { recursive?: boolean; ignoreIfNotExists?: boolean };
};
export type LspResourceOperation = LspCreateFileOp | LspRenameFileOp | LspDeleteFileOp | { kind?: string };
export type LspWorkspaceEdit = {
  changes?: Record<string, LspTextEdit[]>;
  documentChanges?: Array<LspTextDocumentEdit | LspResourceOperation>;
};
export type LspCommand = { title?: string; command: string; arguments?: unknown[] };
export type LanguageDocumentVersion = {
  uri: string;
  document_id: string;
  lsp_version: number;
  model_version: number;
};
export type TargetModelSnapshot = { model: Monaco.editor.ITextModel; version: number };

export type WorkspaceEditStep =
  | { kind: "text"; uri: string; edits: LspTextEdit[]; lspVersion?: number | null }
  | { kind: "create"; uri: string; overwrite: boolean; ignoreIfExists: boolean }
  | { kind: "rename"; oldUri: string; newUri: string; overwrite: boolean; ignoreIfExists: boolean }
  | { kind: "delete"; uri: string; recursive: boolean; ignoreIfNotExists: boolean };

export type ValidatedWorkspaceEditPlan = {
  steps: WorkspaceEditStep[];
  existingTextTargets: Monaco.Uri[];
  hasResourceOps: boolean;
  allUris: Monaco.Uri[];
};

export interface WorkspaceEditContext {
  root: string;
  snapshots: Map<string, TargetModelSnapshot>;
  isCurrent: () => boolean;
  onDidLoadModel: (
    target: Monaco.editor.ITextModel,
    info?: { uri: string; contentHash?: string; newlyLoaded: boolean },
  ) => void;
  loadedHashes: Map<string, string | undefined>;
  newlyLoaded: Map<string, TargetModelSnapshot>;
}

export interface ExecuteCommandResponsePayload {
  result: unknown;
  appliedEdits: Array<{ label?: string; edit: LspWorkspaceEdit }>;
  appliedEditsAcknowledged?: boolean;
  documentVersions?: Map<string, LanguageDocumentVersion>;
  targetHashes?: Map<string, string>;
}

export interface LiveApplyEditEvent {
  edit: LspWorkspaceEdit;
  label?: string;
  documentVersions: Map<string, LanguageDocumentVersion>;
  targetHashes: Map<string, string>;
  runSelfEdit?: <R>(fn: () => R) => R;
  isCurrent?: () => boolean;
}

export interface LiveApplyEditAck {
  applied: boolean;
  failureReason?: string;
}

type AppliedJournalEntry =
  | {
      kind: "text";
      uri: Monaco.Uri;
      beforeContent: string;
      afterContent: string;
      afterVersion?: number;
      writeDiskRelPath?: string;
      beforeDiskHash?: string;
      afterDiskHash?: string;
    }
  | {
      kind: "create";
      uri: Monaco.Uri;
      relPath: string;
      existedBefore: boolean;
      existedOnDiskBefore: boolean;
      previousContent: string;
      previousDiskContent: string;
      hadModelBefore: boolean;
      previousLanguage?: string;
      modelMutated: boolean;
      afterDiskHash?: string;
    }
  | {
      kind: "rename";
      oldUri: Monaco.Uri;
      newUri: Monaco.Uri;
      oldPath: string;
      newPath: string;
      overwroteTarget: boolean;
      previousTargetContent: string;
      previousTargetDiskContent: string;
      hadSourceModel: boolean;
      hadTargetModel: boolean;
      previousTargetLanguage?: string;
      movedModel: boolean;
      renamedTab: boolean;
    }
  | {
      kind: "delete";
      uri: Monaco.Uri;
      relPath: string;
      recursive: boolean;
      previousContent: string;
      previousDiskContent: string;
      hadModel: boolean;
      previousLanguage?: string;
      disposedModel: boolean;
      closedTab: boolean;
    };

const toMonacoRange = (range: LspRange): Monaco.IRange => ({
  startLineNumber: range.start.line + 1,
  startColumn: range.start.character + 1,
  endLineNumber: range.end.line + 1,
  endColumn: range.end.character + 1,
});

export function parseWorkspaceEditSteps(edit?: LspWorkspaceEdit | null): WorkspaceEditStep[] | null {
  if (!edit) return [];
  // LSP gives documentChanges precedence over changes. Any unsupported or
  // malformed entry invalidates the entire WorkspaceEdit to avoid partial edits.
  if (edit.documentChanges !== undefined) {
    if (!Array.isArray(edit.documentChanges)) return null;
    const steps: WorkspaceEditStep[] = [];
    for (const entry of edit.documentChanges) {
      if (!entry || typeof entry !== "object") return null;
      if ("kind" in entry && entry.kind !== undefined) {
        if (entry.kind === "create") {
          const create = entry as LspCreateFileOp;
          if (typeof create.uri !== "string" || !create.uri) return null;
          steps.push({
            kind: "create",
            uri: create.uri,
            overwrite: Boolean(create.options?.overwrite),
            ignoreIfExists: Boolean(create.options?.ignoreIfExists),
          });
        } else if (entry.kind === "rename") {
          const rename = entry as LspRenameFileOp;
          if (typeof rename.oldUri !== "string" || !rename.oldUri || typeof rename.newUri !== "string" || !rename.newUri) {
            return null;
          }
          steps.push({
            kind: "rename",
            oldUri: rename.oldUri,
            newUri: rename.newUri,
            overwrite: Boolean(rename.options?.overwrite),
            ignoreIfExists: Boolean(rename.options?.ignoreIfExists),
          });
        } else if (entry.kind === "delete") {
          const del = entry as LspDeleteFileOp;
          if (typeof del.uri !== "string" || !del.uri) return null;
          steps.push({
            kind: "delete",
            uri: del.uri,
            recursive: Boolean(del.options?.recursive),
            ignoreIfNotExists: Boolean(del.options?.ignoreIfNotExists),
          });
        } else {
          return null;
        }
      } else {
        const doc = entry as LspTextDocumentEdit;
        if (
          typeof doc.textDocument?.uri !== "string"
          || !doc.textDocument.uri
          || !Array.isArray(doc.edits)
        ) {
          return null;
        }
        steps.push({
          kind: "text",
          uri: doc.textDocument.uri,
          edits: doc.edits,
          lspVersion: doc.textDocument.version,
        });
      }
    }
    return steps;
  }
  if (edit.changes !== undefined) {
    if (!edit.changes || typeof edit.changes !== "object") return null;
    const entries = Object.entries(edit.changes);
    if (!entries.every(([, edits]) => Array.isArray(edits))) return null;
    return entries.map(([uri, edits]) => ({ kind: "text", uri, edits }));
  }
  return [];
}

export function validateWorkspaceEditSteps(
  monaco: typeof Monaco,
  steps: readonly WorkspaceEditStep[],
  root: string,
  snapshots: ReadonlyMap<string, TargetModelSnapshot>,
  versions?: ReadonlyMap<string, LanguageDocumentVersion>,
): ValidatedWorkspaceEditPlan | null {
  if (!root) return null;
  const existingTextTargets = new Map<string, Monaco.Uri>();
  const allUris = new Map<string, Monaco.Uri>();
  const virtualCreatedOrRenamed = new Set<string>();
  let hasResourceOps = false;

  const parseInWorkspace = (rawUri: string): Monaco.Uri | null => {
    try {
      const uri = monaco.Uri.parse(rawUri);
      if (uri.scheme !== "file" || !workspacePathWithin(uri.fsPath, root)) return null;
      return uri;
    } catch {
      return null;
    }
  };

  for (const step of steps) {
    if (step.kind === "text") {
      const uri = parseInWorkspace(step.uri);
      if (!uri) return null;
      const key = uri.toString();
      if (step.lspVersion != null) {
        const binding = versions?.get(key);
        if (
          !Number.isInteger(step.lspVersion)
          || binding?.lsp_version !== step.lspVersion
          || binding.model_version !== snapshots.get(key)?.version
        ) {
          return null;
        }
      }
      allUris.set(key, uri);
      if (!virtualCreatedOrRenamed.has(key)) {
        existingTextTargets.set(key, uri);
      }
    } else if (step.kind === "create") {
      hasResourceOps = true;
      const uri = parseInWorkspace(step.uri);
      if (!uri) return null;
      const key = uri.toString();
      allUris.set(key, uri);
      virtualCreatedOrRenamed.add(key);
    } else if (step.kind === "rename") {
      hasResourceOps = true;
      const oldUri = parseInWorkspace(step.oldUri);
      const newUri = parseInWorkspace(step.newUri);
      if (!oldUri || !newUri) return null;
      allUris.set(oldUri.toString(), oldUri);
      allUris.set(newUri.toString(), newUri);
      virtualCreatedOrRenamed.add(newUri.toString());
    } else if (step.kind === "delete") {
      hasResourceOps = true;
      const uri = parseInWorkspace(step.uri);
      if (!uri) return null;
      allUris.set(uri.toString(), uri);
    }
  }

  return {
    steps: [...steps],
    existingTextTargets: [...existingTextTargets.values()],
    hasResourceOps,
    allUris: [...allUris.values()],
  };
}

async function readExistingWorkspaceContent(
  monaco: typeof Monaco,
  uri: Monaco.Uri,
  relPath: string,
  root: string,
): Promise<{
  exists: boolean;
  existsOnDisk: boolean;
  content: string;
  diskContent: string;
  diskHash: string;
  model: Monaco.editor.ITextModel | null;
}> {
  const existingModel = monaco.editor.getModel(uri);
  const liveModel = existingModel && !existingModel.isDisposed() ? existingModel : null;
  let existsOnDisk = false;
  let diskContent = "";
  let diskHash = "";
  try {
    const file = await readWorkspaceFile(relPath, root);
    existsOnDisk = true;
    diskContent = file.content;
    diskHash = file.content_hash ?? "";
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) {
      existsOnDisk = false;
    } else {
      const message = error instanceof Error ? error.message : String(error);
      if (/404|not found|enoent|不存在/i.test(message)) {
        existsOnDisk = false;
      } else {
        throw error;
      }
    }
  }
  if (liveModel) {
    return {
      exists: true,
      existsOnDisk,
      content: liveModel.getValue(undefined, true),
      diskContent: existsOnDisk ? diskContent : liveModel.getValue(undefined, true),
      diskHash,
      model: liveModel,
    };
  }
  return {
    exists: existsOnDisk,
    existsOnDisk,
    content: diskContent,
    diskContent,
    diskHash,
    model: null,
  };
}

async function updateExistingWorkspaceFile(
  relPath: string,
  content: string,
  root: string,
  expectedHash?: string,
): Promise<string> {
  let hash = expectedHash;
  if (!hash) {
    const current = await readWorkspaceFile(relPath, root);
    hash = current.content_hash ?? "";
  }
  const result = await compareWriteWorkspaceFile(relPath, hash, content, root);
  if (!result.ok) {
    throw new Error(result.message || `Failed to update workspace file: ${relPath}`);
  }
  return result.file?.content_hash ?? "";
}

function replaceModelContentWithoutUndo(model: Monaco.editor.ITextModel, content: string): void {
  if (model.isDisposed()) return;
  model.applyEdits([{ range: model.getFullModelRange(), text: content }]);
}

async function rollbackJournal(
  monaco: typeof Monaco,
  root: string,
  journal: readonly AppliedJournalEntry[],
  options?: {
    preserveConcurrentEdits?: boolean;
    runSelfEdit?: <R>(fn: () => R) => R;
    createdFileHashes?: Map<string, string>;
  },
): Promise<boolean> {
  const runSelfEdit = options?.runSelfEdit ?? (<R,>(fn: () => R) => fn());
  const preserveConcurrentEdits = options?.preserveConcurrentEdits ?? false;
  const rollbackHashes = new Map<string, string>();
  let hadFileMutation = false;
  for (let index = journal.length - 1; index >= 0; index -= 1) {
    const entry = journal[index];
    if (entry.kind === "text") {
      const key = entry.uri.toString();
      const model = monaco.editor.getModel(entry.uri);
      const userModifiedConcurrently =
        preserveConcurrentEdits
        && model !== null
        && !model.isDisposed()
        && entry.afterVersion !== undefined
        && model.getVersionId() !== entry.afterVersion;
      if (model && !model.isDisposed() && !userModifiedConcurrently) {
        runSelfEdit(() => {
          replaceModelContentWithoutUndo(model, entry.beforeContent);
        });
      }
      if (entry.writeDiskRelPath) {
        hadFileMutation = true;
        const expectedHash = rollbackHashes.get(key) ?? entry.afterDiskHash;
        const restoredHash = await updateExistingWorkspaceFile(
          entry.writeDiskRelPath,
          entry.beforeContent,
          root,
          expectedHash,
        ).catch(() => undefined);
        if (restoredHash !== undefined) {
          rollbackHashes.set(key, restoredHash);
          options?.createdFileHashes?.set(key, restoredHash);
        }
      }
    } else if (entry.kind === "create") {
      const key = entry.uri.toString();
      hadFileMutation = true;
      if (entry.existedOnDiskBefore) {
        const expectedHash = rollbackHashes.get(key) ?? entry.afterDiskHash;
        await updateExistingWorkspaceFile(entry.relPath, entry.previousDiskContent, root, expectedHash);
        rollbackHashes.delete(key);
        options?.createdFileHashes?.delete(key);
      } else {
        await deleteWorkspacePath(entry.relPath, root, false).catch(() => undefined);
        rollbackHashes.delete(key);
        options?.createdFileHashes?.delete(key);
      }
      if (entry.modelMutated) {
        const model = monaco.editor.getModel(entry.uri);
        if (entry.existedBefore) {
          if (entry.hadModelBefore) {
            runSelfEdit(() => {
              if (model && !model.isDisposed()) {
                replaceModelContentWithoutUndo(model, entry.previousContent);
              } else {
                const restored = monaco.editor.createModel(entry.previousContent, entry.previousLanguage, entry.uri);
                trackWorkspaceEditModel(monaco, root, {
                  path: entry.relPath,
                  resource: entry.uri,
                  before: entry.previousContent,
                  original: entry.previousContent,
                }, restored);
              }
            });
          } else if (model && !model.isDisposed()) {
            runSelfEdit(() => {
              model.dispose();
            });
          }
        } else {
          if (model && !model.isDisposed()) {
            runSelfEdit(() => {
              model.dispose();
            });
          }
          useAppStore.getState().closeEditorTab(entry.relPath);
        }
      }
    } else if (entry.kind === "rename") {
      hadFileMutation = true;
      await renameWorkspacePath(entry.newPath, entry.oldPath, root);
      if (entry.movedModel) {
        const renamedModel = monaco.editor.getModel(entry.newUri);
        if (renamedModel && !renamedModel.isDisposed()) {
          runSelfEdit(() => {
            const content = renamedModel.getValue(undefined, true);
            const languageId = renamedModel.getLanguageId();
            renamedModel.dispose();
            const existingOld = monaco.editor.getModel(entry.oldUri);
            const restored =
              existingOld && !existingOld.isDisposed()
                ? (replaceModelContentWithoutUndo(existingOld, content), existingOld)
                : monaco.editor.createModel(content, languageId, entry.oldUri);
            trackWorkspaceEditModel(monaco, root, {
              path: entry.oldPath,
              resource: entry.oldUri,
              before: content,
            }, restored);
          });
        }
      }
      if (entry.renamedTab) {
        useAppStore.getState().renameEditorPath(entry.newPath, entry.oldPath, root);
      }
      if (entry.overwroteTarget) {
        await writeWorkspaceFile(entry.newPath, entry.previousTargetDiskContent, root);
        if (entry.movedModel && entry.hadTargetModel && !monaco.editor.getModel(entry.newUri)) {
          runSelfEdit(() => {
            const recreated = monaco.editor.createModel(
              entry.previousTargetContent,
              entry.previousTargetLanguage,
              entry.newUri,
            );
            trackWorkspaceEditModel(monaco, root, {
              path: entry.newPath,
              resource: entry.newUri,
              before: entry.previousTargetContent,
              original: entry.previousTargetContent,
            }, recreated);
          });
        }
      }
    } else if (entry.kind === "delete") {
      hadFileMutation = true;
      await writeWorkspaceFile(entry.relPath, entry.previousDiskContent, root);
      if (entry.disposedModel && entry.hadModel && !monaco.editor.getModel(entry.uri)) {
        runSelfEdit(() => {
          const restored = monaco.editor.createModel(entry.previousContent, entry.previousLanguage, entry.uri);
          trackWorkspaceEditModel(monaco, root, {
            path: entry.relPath,
            resource: entry.uri,
            before: entry.previousContent,
            original: entry.previousContent,
          }, restored);
        });
      }
    }
  }
  return hadFileMutation;
}

async function redoJournal(
  monaco: typeof Monaco,
  root: string,
  journal: readonly AppliedJournalEntry[],
): Promise<boolean> {
  const redoDiskHashes = new Map<string, string>();
  let hadFileMutation = false;
  for (const entry of journal) {
    if (entry.kind === "text") {
      const key = entry.uri.toString();
      const model = monaco.editor.getModel(entry.uri);
      if (model && !model.isDisposed()) {
        replaceModelContentWithoutUndo(model, entry.afterContent);
      }
      if (entry.writeDiskRelPath) {
        hadFileMutation = true;
        const nextHash = await updateExistingWorkspaceFile(
          entry.writeDiskRelPath,
          entry.afterContent,
          root,
          redoDiskHashes.get(key),
        );
        redoDiskHashes.set(key, nextHash);
      }
    } else if (entry.kind === "create") {
      const key = entry.uri.toString();
      hadFileMutation = true;
      if (entry.existedOnDiskBefore) {
        const nextHash = await updateExistingWorkspaceFile(entry.relPath, "", root);
        redoDiskHashes.set(key, nextHash);
      } else {
        const created = await writeWorkspaceFile(entry.relPath, "", root);
        redoDiskHashes.set(key, created?.content_hash ?? "");
      }
      const existing = monaco.editor.getModel(entry.uri);
      if (existing && !existing.isDisposed()) {
        replaceModelContentWithoutUndo(existing, "");
      } else {
        trackWorkspaceEditModel(monaco, root, {
          path: entry.relPath,
          resource: entry.uri,
          before: "",
          original: "",
        });
      }
    } else if (entry.kind === "rename") {
      hadFileMutation = true;
      if (entry.overwroteTarget) {
        const destModel = monaco.editor.getModel(entry.newUri);
        if (destModel && !destModel.isDisposed()) destModel.dispose();
        await deleteWorkspacePath(entry.newPath, root, false).catch(() => undefined);
      }
      await renameWorkspacePath(entry.oldPath, entry.newPath, root);
      const sourceModel = monaco.editor.getModel(entry.oldUri);
      if (sourceModel && !sourceModel.isDisposed()) {
        const content = sourceModel.getValue(undefined, true);
        const languageId = sourceModel.getLanguageId();
        sourceModel.dispose();
        const existingNew = monaco.editor.getModel(entry.newUri);
        const moved =
          existingNew && !existingNew.isDisposed()
            ? (replaceModelContentWithoutUndo(existingNew, content), existingNew)
            : monaco.editor.createModel(content, languageId, entry.newUri);
        trackWorkspaceEditModel(monaco, root, {
          path: entry.newPath,
          resource: entry.newUri,
          before: content,
        }, moved);
      }
      useAppStore.getState().renameEditorPath(entry.oldPath, entry.newPath, root);
    } else if (entry.kind === "delete") {
      hadFileMutation = true;
      await deleteWorkspacePath(entry.relPath, root, entry.recursive);
      const existing = monaco.editor.getModel(entry.uri);
      if (existing && !existing.isDisposed()) {
        existing.dispose();
      }
      useAppStore.getState().closeEditorTab(entry.relPath);
    }
  }
  return hadFileMutation;
}

export async function executeMixedWorkspaceEditTransaction(options: {
  monaco: typeof Monaco;
  primaryModel: Monaco.editor.ITextModel;
  workspace: WorkspaceEditContext;
  label: string;
  initialEdit?: LspWorkspaceEdit;
  initialVersions?: ReadonlyMap<string, LanguageDocumentVersion>;
  initialTargetHashes?: ReadonlyMap<string, string>;
  command?: LspCommand;
  runLspCommand: (
    command: LspCommand,
    activeModel: Monaco.editor.ITextModel,
    onApplyEdit?: (event: LiveApplyEditEvent) => Promise<LiveApplyEditAck>,
  ) => Promise<ExecuteCommandResponsePayload>;
}): Promise<{ applied: boolean; result?: unknown }> {
  const {
    monaco,
    primaryModel,
    workspace,
    label,
    initialEdit,
    initialVersions,
    initialTargetHashes,
    command,
    runLspCommand,
  } = options;
  const capturedOwner = workspaceRequestOwner();
  const isOwnerStillCurrent = () =>
    workspacePathsEqual(workspace.root, useAppStore.getState().workingDirectory)
    && capturedOwner?.session_id === workspaceRequestOwner()?.session_id
    && capturedOwner?.conversation_id === workspaceRequestOwner()?.conversation_id;

  if (!workspace.isCurrent()) {
    return { applied: false };
  }

  const journal: AppliedJournalEntry[] = [];
  const touchedUris = new Map<string, Monaco.Uri>([[primaryModel.uri.toString(), primaryModel.uri]]);
  const mutatedModelKeys = new Set<string>();
  const createdFileKeys = new Set<string>();
  const createdFileHashes = new Map<string, string>();
  let currentPrimaryUri = primaryModel.uri;
  let hadFileMutation = false;

  const applyOneEdit = async (
    edit: LspWorkspaceEdit,
    versions: ReadonlyMap<string, LanguageDocumentVersion> | undefined,
    targetHashes: ReadonlyMap<string, string> | undefined,
    snapshots: Map<string, TargetModelSnapshot>,
    strictPrimaryUnchanged: boolean,
    liveHooks?: {
      runSelfEdit?: <R>(fn: () => R) => R;
      isCurrent?: () => boolean;
    },
  ): Promise<void> => {
    const runSelfEdit = liveHooks?.runSelfEdit ?? (<R,>(fn: () => R) => fn());
    const isOwnerAndLiveCurrent = () =>
      isOwnerStillCurrent() && (liveHooks?.isCurrent ? liveHooks.isCurrent() : true);
    const isBeforeMutationCurrent = () =>
      (strictPrimaryUnchanged ? workspace.isCurrent() : isOwnerStillCurrent())
      && (liveHooks?.isCurrent ? liveHooks.isCurrent() : true);

    if (!isBeforeMutationCurrent()) {
      throw new Error("Workspace context changed before edit could be applied.");
    }

    const steps = parseWorkspaceEditSteps(edit);
    if (!steps) {
      throw new Error("Invalid WorkspaceEdit payload.");
    }
    const validated = validateWorkspaceEditSteps(monaco, steps, workspace.root, snapshots, versions);
    if (!validated) {
      throw new Error("WorkspaceEdit failed target or version validation.");
    }
    if (validated.steps.length === 0) return;

    const expectedModelVersions = new Map<string, TargetModelSnapshot>();
    for (const [key, snapshot] of snapshots) {
      if (!mutatedModelKeys.has(key) || !strictPrimaryUnchanged) {
        expectedModelVersions.set(key, snapshot);
      }
    }

    let hasMutatedInEdit = false;
    const assertEditStillValid = (reason = "Workspace context changed before edit could be applied.") => {
      const contextValid = hasMutatedInEdit ? isOwnerAndLiveCurrent() : isBeforeMutationCurrent();
      if (!contextValid) {
        throw new Error(reason);
      }
      for (const expected of expectedModelVersions.values()) {
        const live = monaco.editor.getModel(expected.model.uri);
        if (
          !live
          || live.isDisposed()
          || live !== expected.model
          || live.getVersionId() !== expected.version
        ) {
          throw new Error("Target model changed in the meantime.");
        }
      }
    };

    const stepNewlyLoaded = new Map<string, TargetModelSnapshot>();
    const stepLoadedHashes = new Map<string, string | undefined>();
    if (validated.existingTextTargets.length > 0) {
      await ensureWorkspaceEditModels(monaco, workspace.root, validated.existingTextTargets, {
        isCurrent: isBeforeMutationCurrent,
        onDidLoadModel: (target, info) => {
          const key = target.uri.toString();
          if (!snapshots.has(key)) {
            const snapshot = { model: target, version: target.getVersionId() };
            snapshots.set(key, snapshot);
            expectedModelVersions.set(key, snapshot);
            if (info?.newlyLoaded !== false) {
              stepNewlyLoaded.set(key, snapshot);
              stepLoadedHashes.set(key, info?.contentHash);
            }
          }
        },
      });
    }

    assertEditStillValid();

    // Verify closed-target hashes match the snapshot taken when the LSP computed edits.
    for (const key of stepNewlyLoaded.keys()) {
      const expectedHash = targetHashes?.get(key);
      if (expectedHash) {
        const actualHash = stepLoadedHashes.get(key);
        if (!actualHash || actualHash !== expectedHash) {
          throw new Error("Target file changed on disk while preparing workspace edit.");
        }
      }
    }

    // Verify all existing target models remained at their captured snapshot version before mutating.
    for (const uri of validated.existingTextTargets) {
      const key = uri.toString();
      if (mutatedModelKeys.has(key) && strictPrimaryUnchanged) continue;
      const model = monaco.editor.getModel(uri);
      const snapshot = snapshots.get(key);
      if (!model || model.isDisposed() || !snapshot || model !== snapshot.model || model.getVersionId() !== snapshot.version) {
        throw new Error("Target model changed in the meantime.");
      }
    }

    const subJournal: AppliedJournalEntry[] = [];
    const subCreatedKeys: string[] = [];
    const subCreatedHashes = new Map<string, string>();
    const subMutatedKeys: string[] = [];
    const subTouchedUris: Array<[string, Monaco.Uri]> = [];
    let subHadFileMutation = false;
    const previousPrimaryUri = currentPrimaryUri;

    try {
      for (const step of validated.steps) {
        assertEditStillValid();
        if (step.kind === "text") {
          const resource = monaco.Uri.parse(step.uri);
          const key = resource.toString();
          let model = monaco.editor.getModel(resource);
          if ((!model || model.isDisposed()) && (mutatedModelKeys.has(key) || subMutatedKeys.includes(key))) {
            await ensureWorkspaceEditModels(monaco, workspace.root, [resource], {
              isCurrent: isOwnerAndLiveCurrent,
              onDidLoadModel: (target) => {
                expectedModelVersions.set(target.uri.toString(), {
                  model: target,
                  version: target.getVersionId(),
                });
              },
            });
            assertEditStillValid();
            model = monaco.editor.getModel(resource);
          }
          if (!model || model.isDisposed()) {
            throw new Error(`Target model not available for ${step.uri}`);
          }
          const beforeContent = model.getValue(undefined, true);
          const ops: Monaco.editor.ISingleEditOperation[] = step.edits.map((item) => ({
            range: toMonacoRange(item.range),
            text: item.newText,
            forceMoveMarkers: true,
          }));
          let afterContent = beforeContent;
          let afterVersion = model.getVersionId();
          hasMutatedInEdit = true;
          runSelfEdit(() => {
            model!.applyEdits(ops);
            afterContent = model!.getValue(undefined, true);
            afterVersion = model!.getVersionId();
          });
          expectedModelVersions.set(key, { model, version: afterVersion });
          const textJournalEntry: AppliedJournalEntry & { kind: "text" } = {
            kind: "text",
            uri: resource,
            beforeContent,
            afterContent,
            afterVersion,
          };
          subJournal.push(textJournalEntry);
          if (createdFileKeys.has(key) || subCreatedKeys.includes(key)) {
            const writeDiskRelPath = workspaceRequestPath(resource.fsPath, workspace.root);
            const expectedDiskHash = subCreatedHashes.get(key) ?? createdFileHashes.get(key);
            const nextDiskHash = await updateExistingWorkspaceFile(
              writeDiskRelPath,
              afterContent,
              workspace.root,
              expectedDiskHash,
            );
            textJournalEntry.writeDiskRelPath = writeDiskRelPath;
            textJournalEntry.beforeDiskHash = expectedDiskHash;
            textJournalEntry.afterDiskHash = nextDiskHash;
            subCreatedHashes.set(key, nextDiskHash);
            subHadFileMutation = true;
            assertEditStillValid();
          }
          subMutatedKeys.push(key);
          subTouchedUris.push([key, resource]);
        } else if (step.kind === "create") {
          const resource = monaco.Uri.parse(step.uri);
          const relPath = workspaceRequestPath(resource.fsPath, workspace.root);
          const existing = await readExistingWorkspaceContent(monaco, resource, relPath, workspace.root);
          assertEditStillValid();
          if (existing.exists) {
            if (step.ignoreIfExists && !step.overwrite) {
              continue;
            }
            if (!step.overwrite) {
              throw new Error(`File already exists: ${relPath}`);
            }
          }
          const nextDiskHash = existing.existsOnDisk
            ? await updateExistingWorkspaceFile(relPath, "", workspace.root, existing.diskHash)
            : (await writeWorkspaceFile(relPath, "", workspace.root))?.content_hash ?? "";
          const createJournalEntry: AppliedJournalEntry & { kind: "create" } = {
            kind: "create",
            uri: resource,
            relPath,
            existedBefore: existing.exists,
            existedOnDiskBefore: existing.existsOnDisk,
            previousContent: existing.content,
            previousDiskContent: existing.diskContent,
            hadModelBefore: Boolean(existing.model),
            previousLanguage: existing.model?.getLanguageId(),
            modelMutated: false,
            afterDiskHash: nextDiskHash,
          };
          subJournal.push(createJournalEntry);
          subHadFileMutation = true;
          assertEditStillValid();
          const key = resource.toString();
          hasMutatedInEdit = true;
          runSelfEdit(() => {
            if (existing.model && !existing.model.isDisposed()) {
              replaceModelContentWithoutUndo(existing.model, "");
              expectedModelVersions.set(key, {
                model: existing.model,
                version: existing.model.getVersionId(),
              });
            } else {
              trackWorkspaceEditModel(monaco, workspace.root, {
                path: relPath,
                resource,
                before: "",
                original: "",
              });
              const createdModel = monaco.editor.getModel(resource);
              if (createdModel && !createdModel.isDisposed()) {
                expectedModelVersions.set(key, {
                  model: createdModel,
                  version: createdModel.getVersionId(),
                });
              }
            }
          });
          createJournalEntry.modelMutated = true;
          subCreatedKeys.push(key);
          subCreatedHashes.set(key, nextDiskHash);
          subMutatedKeys.push(key);
          subTouchedUris.push([key, resource]);
        } else if (step.kind === "rename") {
          const oldUri = monaco.Uri.parse(step.oldUri);
          const newUri = monaco.Uri.parse(step.newUri);
          const oldPath = workspaceRequestPath(oldUri.fsPath, workspace.root);
          const newPath = workspaceRequestPath(newUri.fsPath, workspace.root);
          const dest = await readExistingWorkspaceContent(monaco, newUri, newPath, workspace.root);
          assertEditStillValid();
          let overwroteTarget = false;
          if (dest.exists) {
            if (step.ignoreIfExists && !step.overwrite) {
              continue;
            }
            if (!step.overwrite) {
              throw new Error(`Rename destination already exists: ${newPath}`);
            }
            overwroteTarget = dest.existsOnDisk;
            if (dest.existsOnDisk) {
              await deleteWorkspacePath(newPath, workspace.root, false);
            }
          }
          try {
            assertEditStillValid();
            await renameWorkspacePath(oldPath, newPath, workspace.root);
          } catch (renameError) {
            if (overwroteTarget) {
              await writeWorkspaceFile(newPath, dest.diskContent, workspace.root).catch(() => undefined);
            }
            throw renameError;
          }
          const sourceModel = monaco.editor.getModel(oldUri);
          const hadSourceModel = Boolean(sourceModel && !sourceModel.isDisposed());
          const renameJournalEntry: AppliedJournalEntry & { kind: "rename" } = {
            kind: "rename",
            oldUri,
            newUri,
            oldPath,
            newPath,
            overwroteTarget,
            previousTargetContent: dest.content,
            previousTargetDiskContent: dest.diskContent,
            hadSourceModel,
            hadTargetModel: Boolean(dest.model),
            previousTargetLanguage: dest.model?.getLanguageId(),
            movedModel: false,
            renamedTab: false,
          };
          subJournal.push(renameJournalEntry);
          subHadFileMutation = true;
          assertEditStillValid();
          hasMutatedInEdit = true;
          runSelfEdit(() => {
            if (dest.exists && dest.model && !dest.model.isDisposed()) {
              dest.model.dispose();
            }
            expectedModelVersions.delete(newUri.toString());
            expectedModelVersions.delete(oldUri.toString());
            if (sourceModel && !sourceModel.isDisposed()) {
              const renamed = renameMonacoModel(monaco, sourceModel, newUri);
              sourceModel.dispose();
              trackWorkspaceEditModel(monaco, workspace.root, {
                path: newPath,
                resource: newUri,
                before: renamed.getValue(undefined, true),
              }, renamed);
              expectedModelVersions.set(newUri.toString(), {
                model: renamed,
                version: renamed.getVersionId(),
              });
            }
          });
          renameJournalEntry.movedModel = true;
          useAppStore.getState().renameEditorPath(oldPath, newPath, workspace.root);
          renameJournalEntry.renamedTab = true;
          if (currentPrimaryUri.toString() === oldUri.toString()) {
            currentPrimaryUri = newUri;
          }
          subMutatedKeys.push(oldUri.toString(), newUri.toString());
          subTouchedUris.push([oldUri.toString(), oldUri], [newUri.toString(), newUri]);
        } else if (step.kind === "delete") {
          const resource = monaco.Uri.parse(step.uri);
          const relPath = workspaceRequestPath(resource.fsPath, workspace.root);
          const existing = await readExistingWorkspaceContent(monaco, resource, relPath, workspace.root);
          assertEditStillValid();
          if (!existing.exists) {
            if (step.ignoreIfNotExists) {
              continue;
            }
            throw new Error(`File to delete does not exist: ${relPath}`);
          }
          const previousLanguage = existing.model?.getLanguageId();
          await deleteWorkspacePath(relPath, workspace.root, step.recursive);
          const deleteJournalEntry: AppliedJournalEntry & { kind: "delete" } = {
            kind: "delete",
            uri: resource,
            relPath,
            recursive: step.recursive,
            previousContent: existing.content,
            previousDiskContent: existing.diskContent,
            hadModel: Boolean(existing.model),
            previousLanguage,
            disposedModel: false,
            closedTab: false,
          };
          subJournal.push(deleteJournalEntry);
          subHadFileMutation = true;
          assertEditStillValid();
          hasMutatedInEdit = true;
          if (existing.model && !existing.model.isDisposed()) {
            runSelfEdit(() => {
              existing.model!.dispose();
            });
            deleteJournalEntry.disposedModel = true;
          }
          expectedModelVersions.delete(resource.toString());
          useAppStore.getState().closeEditorTab(relPath);
          deleteJournalEntry.closedTab = true;
          subMutatedKeys.push(resource.toString());
          subTouchedUris.push([resource.toString(), resource]);
        }
      }
      assertEditStillValid();
    } catch (error) {
      currentPrimaryUri = previousPrimaryUri;
      if (subJournal.length > 0) {
        const rolledBackFiles = await rollbackJournal(monaco, workspace.root, subJournal, {
          preserveConcurrentEdits: true,
          runSelfEdit,
          createdFileHashes,
        });
        if (rolledBackFiles) {
          useAppStore.getState().bumpFileTreeVersion?.();
        }
      }
      throw error;
    }

    journal.push(...subJournal);
    for (const key of subCreatedKeys) createdFileKeys.add(key);
    for (const [key, hash] of subCreatedHashes) createdFileHashes.set(key, hash);
    for (const key of subMutatedKeys) mutatedModelKeys.add(key);
    for (const [key, uri] of subTouchedUris) touchedUris.set(key, uri);
    if (subHadFileMutation) hadFileMutation = true;
  };

  let commandResult: unknown;
  try {
    if (initialEdit) {
      await applyOneEdit(initialEdit, initialVersions, initialTargetHashes, workspace.snapshots, true);
    }
    if (command) {
      const livePrimary =
        (!primaryModel.isDisposed() ? primaryModel : null)
        ?? monaco.editor.getModel(currentPrimaryUri)
        ?? monaco.editor.getModels().find(
          (candidate) =>
            !candidate.isDisposed()
            && candidate.uri.scheme === "file"
            && workspacePathWithin(candidate.uri.fsPath, workspace.root),
        );
      if (!livePrimary || livePrimary.isDisposed()) {
        throw new Error("No active workspace model available to execute language command.");
      }
      const handleLiveApplyEdit = async (event: LiveApplyEditEvent): Promise<LiveApplyEditAck> => {
        try {
          const freshSnapshots = new Map<string, TargetModelSnapshot>(
            monaco.editor.getModels().map((target) => [
              target.uri.toString(),
              { model: target, version: target.getVersionId() },
            ]),
          );
          await applyOneEdit(
            event.edit,
            event.documentVersions,
            event.targetHashes,
            freshSnapshots,
            false,
            {
              runSelfEdit: event.runSelfEdit,
              isCurrent: event.isCurrent,
            },
          );
          return { applied: true };
        } catch (error) {
          return {
            applied: false,
            failureReason: error instanceof Error ? error.message : String(error),
          };
        }
      };
      const cmdResponse = await runLspCommand(command, livePrimary, handleLiveApplyEdit);
      commandResult = cmdResponse.result;
      if (!cmdResponse.appliedEditsAcknowledged) {
        for (const applied of cmdResponse.appliedEdits) {
          const freshSnapshots = new Map<string, TargetModelSnapshot>(
            monaco.editor.getModels().map((target) => [
              target.uri.toString(),
              { model: target, version: target.getVersionId() },
            ]),
          );
          await applyOneEdit(
            applied.edit,
            cmdResponse.documentVersions,
            cmdResponse.targetHashes,
            freshSnapshots,
            false,
          );
        }
      }
    }
    if (!isOwnerStillCurrent()) {
      throw new Error("Workspace context changed before command completed.");
    }
  } catch (error) {
    if (journal.length > 0) {
      const rolledBackFiles = await rollbackJournal(monaco, workspace.root, journal, {
        preserveConcurrentEdits: true,
        createdFileHashes,
      });
      if (rolledBackFiles) {
        useAppStore.getState().bumpFileTreeVersion?.();
      }
    }
    throw error;
  }

  if (hadFileMutation) {
    useAppStore.getState().bumpFileTreeVersion?.();
  }

  if (journal.length > 0) {
    const undoRedoService = StandaloneServices.get(IUndoRedoService) as {
      pushElement: (element: unknown) => void;
    };
    const resources = [...touchedUris.values()];
    const committedJournal = [...journal];
    const root = workspace.root;
    undoRedoService.pushElement({
      type: 1, // UndoRedoElementType.Workspace
      resources,
      label,
      code: "undoredo.codeAction",
      confirmBeforeUndo: false,
      undo: async () => {
        const mutatedFiles = await rollbackJournal(monaco, root, committedJournal);
        if (mutatedFiles) {
          useAppStore.getState().bumpFileTreeVersion?.();
        }
      },
      redo: async () => {
        const mutatedFiles = await redoJournal(monaco, root, committedJournal);
        if (mutatedFiles) {
          useAppStore.getState().bumpFileTreeVersion?.();
        }
      },
    });
  }

  return { applied: true, result: commandResult };
}
