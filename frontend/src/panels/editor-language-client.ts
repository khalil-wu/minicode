import { appendWorkspaceOwner, workspaceRequestPath, workspaceRequestOwner } from "../protocol/workspace-owner";
import type * as Monaco from "monaco-editor/editor/editor.api.js";
import { CancellationError, isCancellationError } from "monaco-editor/base/common/errors.js";
import { useAppStore } from "../stores";
import { apiBase, authHeaders, fetchWithTimeout, errorMessageFromResponseText } from "../protocol/api";
import { workspacePathsEqual, workspacePathWithin } from "../lib/workspace-path";
import { pushToast } from "../overlays/ToastContainer";
import { translateApp } from "../i18n";
import { appendOutputLog } from "../lib/output-channels";
import { workspaceModelTextEdit } from "./workspace-bulk-edit-undo";
import { EditorLanguageDisabledError, attachEditorLanguageDisabled, getEditorLanguageDisabled } from "./editor-language-disabled";
import {
  CODE_NAVIGATION_SETTINGS_CHANGED_EVENT,
  emitCodeNavigationStatusRefresh,
  type CodeNavigationServerId,
  type CodeNavigationSettingsChangedDetail,
} from "../protocol/code-navigation-settings";
import {
  executeMixedWorkspaceEditTransaction,
  parseWorkspaceEditSteps,
  validateWorkspaceEditSteps,
  type ExecuteCommandResponsePayload,
  type LanguageDocumentVersion,
  type LiveApplyEditAck,
  type LiveApplyEditEvent,
  type LspCommand,
  type LspWorkspaceEdit,
  type TargetModelSnapshot,
} from "./editor-workspace-edit-executor";

export const EXECUTE_LSP_CODE_ACTION_COMMAND = "minicode.lsp.executeCodeAction";

type Position = { line: number; character: number };
type Range = { start: Position; end: Position };
type TextEdit = { range: Range; newText: string };
type Location = { uri: string; range: Range } | { targetUri: string; targetSelectionRange: Range };
type DocumentSymbol = { name: string; detail?: string; kind: number; range: Range; selectionRange: Range; children?: DocumentSymbol[] };
type SymbolInformation = { name: string; kind: number; containerName?: string; location: { uri: string; range: Range } };
type WorkspaceSymbolItem = { name: string; kind?: number; containerName?: string; location?: { uri?: string; range?: Range } };
type CompletionItem = { label: string; kind?: number; detail?: string; documentation?: string | { value: string }; insertText?: string; insertTextFormat?: number; textEdit?: TextEdit; additionalTextEdits?: TextEdit[]; filterText?: string; sortText?: string };
type Diagnostic = { range: Range; message: string; severity?: number; code?: string | number; source?: string };
type WorkspaceEditPlanEntry = { uri: string; edits: TextEdit[]; lspVersion?: number | null };
type LspCodeAction = {
  title?: string;
  kind?: string;
  diagnostics?: Diagnostic[];
  isPreferred?: boolean;
  disabled?: { reason?: string } | string;
  edit?: LspWorkspaceEdit;
  command?: unknown;
  arguments?: unknown[];
  data?: unknown;
};
const workspaceEditDocumentVersions = new WeakMap<object, Map<string, LanguageDocumentVersion>>();
const workspaceEditTargetHashes = new WeakMap<object, Map<string, string>>();
type LspDocumentHighlight = { range: Range; kind?: number };
type LspInlayHintLabelPart = { value: string; tooltip?: string | { value: string } };
type LspInlayHint = { position: Position; label: string | LspInlayHintLabelPart[]; kind?: number; textEdits?: TextEdit[]; tooltip?: string | { value: string }; paddingLeft?: boolean; paddingRight?: boolean };
type LspSemanticTokensResult = { data?: number[]; resultId?: string };
const SEMANTIC_TOKEN_TYPES = [
  "namespace", "type", "class", "enum", "interface", "struct",
  "typeParameter", "parameter", "variable", "property", "enumMember",
  "event", "function", "method", "macro", "keyword", "modifier",
  "comment", "string", "number", "regexp", "operator", "decorator",
] as const;
const SEMANTIC_TOKEN_MODIFIERS = [
  "declaration", "definition", "readonly", "static", "deprecated",
  "abstract", "async", "modification", "documentation", "defaultLibrary",
] as const;
const serverLanguages = ["python", "yaml", "c", "cpp", "go", "rust"];
const CUSTOM_LSP_LANGUAGE_RE = /^[a-z0-9][a-z0-9._+-]{0,31}$/;
export type CustomEditorLanguageServer = {
  language: string;
  server_id?: string;
  display_name?: string;
};
const registeredLanguagesByMonaco = new WeakMap<typeof Monaco, Set<string>>();
const clientRegistrarsByMonaco = new WeakMap<typeof Monaco, (language: string, displayName?: string) => boolean>();
const discoveredCustomWorkspacesByMonaco = new WeakMap<typeof Monaco, Set<string>>();
const isCpp = (language: string) => language === "c" || language === "cpp";
const isRichNavLanguage = (language: string) =>
  language === "python" || isCpp(language) || language === "go" || language === "rust";
const LSP_DISPLAY_NAMES: Record<string, string> = {
  python: "Pyright",
  typescript: "TypeScript Language Server",
  javascript: "TypeScript Language Server",
  yaml: "YAML",
  c: "clangd",
  cpp: "clangd",
  go: "gopls",
  rust: "rust-analyzer",
  java: "Eclipse JDT.LS",
  kotlin: "Kotlin Language Server",
  swift: "SourceKit-LSP",
  latex: "TexLab",
};
const SERVER_ID_LANGUAGES: Partial<Record<CodeNavigationServerId, readonly string[]>> = {
  pyright: ["python"],
  "typescript-language-server": ["typescript", "javascript"],
  "rust-analyzer": ["rust"],
  gopls: ["go"],
  jdtls: ["java"],
  "kotlin-language-server": ["kotlin"],
  "sourcekit-lsp": ["swift"],
  texlab: ["latex"],
  "yaml-language-server": ["yaml"],
  clangd: ["c", "cpp"],
};

type OwnedModel = {
  model: Monaco.editor.ITextModel;
  documentId: string;
  language: string;
  closed: boolean;
  subscriptions: Monaco.IDisposable[];
};
type LanguageOwner = {
  windowOwnerId: string;
  windowInstanceId: string;
  windowBindingToken: string;
  clientId: string;
  revision: number;
  released: boolean;
  languageStopGenerations: Map<string, number>;
  stoppedLanguages: Set<string>;
  pendingStatusRefreshLanguages: Set<string>;
  models: WeakMap<Monaco.editor.ITextModel, OwnedModel>;
  liveModels: Set<OwnedModel>;
  pending: Set<{
    controller: AbortController;
    models: OwnedModel[];
    selfEditDepth: number;
    selfClosedRecords: Set<OwnedModel>;
  }>;
  closes: Set<string>;
  closeFlight?: Promise<void>;
  unload: () => void;
};
const languageOwners = new WeakMap<typeof Monaco, LanguageOwner>();

function currentLanguageStopGeneration(owner: LanguageOwner, languageId: string): number {
  return owner.languageStopGenerations.get(languageId) ?? 0;
}

function bumpLanguageStopGeneration(owner: LanguageOwner, languageId: string): void {
  owner.languageStopGenerations.set(languageId, currentLanguageStopGeneration(owner, languageId) + 1);
}

async function sendLifecycle(owner: LanguageOwner, action: "close" | "release", documentIds: string[] = []): Promise<void> {
  const response = await fetchWithTimeout(new URL("/api/workspace/language/lifecycle", apiBase()), {
    method: "POST", keepalive: true, headers: authHeaders({ "content-type": "application/json", "x-minicode-window-binding-token": owner.windowBindingToken }),
    body: JSON.stringify({ action, window_owner_id: owner.windowOwnerId, window_instance_id: owner.windowInstanceId,
      client_id: owner.clientId, document_ids: documentIds }),
  });
  if (!response.ok) throw new Error(errorMessageFromResponseText(await response.text(), response.statusText));
}

async function flushClosedModels(owner: LanguageOwner): Promise<void> {
  if (owner.released || owner.closes.size === 0) return;
  if (owner.closeFlight) {
    await owner.closeFlight;
    return flushClosedModels(owner);
  }
  const flight = (async () => {
    while (owner.closes.size > 0 && !owner.released) {
      const closed = [...owner.closes];
      await sendLifecycle(owner, "close", closed);
      closed.forEach((id) => owner.closes.delete(id));
    }
  })();
  owner.closeFlight = flight;
  try { await flight; }
  finally { owner.closeFlight = undefined; }
  await flushClosedModels(owner);
}

async function releaseOwner(owner: LanguageOwner): Promise<void> {
  owner.released = true;
  owner.pending.forEach(({ controller }) => controller.abort(new CancellationError()));
  window.removeEventListener("pagehide", owner.unload);
  owner.liveModels.forEach((record) => record.subscriptions.forEach((subscription) => subscription.dispose()));
  owner.liveModels.clear();
  await sendLifecycle(owner, "release");
}

export async function releaseEditorLanguageClient(monaco: typeof Monaco): Promise<void> {
  const owner = languageOwners.get(monaco);
  if (owner) await releaseOwner(owner);
}

function languageOwner(monaco: typeof Monaco): LanguageOwner {
  let owner = languageOwners.get(monaco);
  if (!owner || owner.released) {
    const clientId = crypto.randomUUID();
    const created: LanguageOwner = {
      windowOwnerId: window.__MINICODE_RUNTIME__?.windowOwnerId ?? "primary",
      windowInstanceId: window.__MINICODE_RUNTIME__?.windowInstanceId ?? clientId, clientId,
      windowBindingToken: window.__MINICODE_RUNTIME__?.windowBindingToken ?? crypto.randomUUID(),
      revision: 0,
      released: false,
      languageStopGenerations: new Map(),
      stoppedLanguages: new Set(),
      pendingStatusRefreshLanguages: new Set(),
      models: new WeakMap(),
      liveModels: new Set(),
      pending: new Set(),
      closes: new Set(),
      unload: () => { void releaseOwner(created).catch((error) => pushToast(String(error), "error")); },
    };
    window.addEventListener("pagehide", created.unload);
    languageOwners.set(monaco, created);
    owner = created;
  }
  return owner;
}

async function sendApplyEditResult(
  owner: LanguageOwner,
  applyEditId: string,
  ack: LiveApplyEditAck,
  documents: Array<{
    document_id: string;
    model_version: number;
    path: string;
    content: string;
    language: string;
  }>,
): Promise<void> {
  const response = await fetchWithTimeout(new URL("/api/workspace/language/apply-edit-result", apiBase()), {
    method: "POST",
    headers: authHeaders({
      "content-type": "application/json",
      "x-minicode-window-binding-token": owner.windowBindingToken,
    }),
    body: JSON.stringify({
      window_owner_id: owner.windowOwnerId,
      window_instance_id: owner.windowInstanceId,
      client_id: owner.clientId,
      apply_edit_id: applyEditId,
      applied: ack.applied,
      failure_reason: ack.failureReason,
      documents,
    }),
  });
  if (!response.ok) {
    throw new Error(errorMessageFromResponseText(await response.text(), response.statusText));
  }
}

function retireModel(owner: LanguageOwner, record: OwnedModel): void {
  record.closed = true;
  record.subscriptions.forEach((subscription) => subscription.dispose());
  owner.liveModels.delete(record);
  let hasActiveSelfEdit = false;
  owner.pending.forEach((entry) => {
    if (entry.selfEditDepth > 0) {
      hasActiveSelfEdit = true;
      if (entry.models.includes(record)) entry.selfClosedRecords.add(record);
      return;
    }
    if (entry.models.includes(record)) entry.controller.abort(new CancellationError());
  });
  owner.closes.add(record.documentId);
  if (!hasActiveSelfEdit) {
    void flushClosedModels(owner).catch((error) => pushToast(String(error), "error"));
  }
}

function ownedModel(owner: LanguageOwner, model: Monaco.editor.ITextModel): OwnedModel {
  if (model.isDisposed()) throw new CancellationError();
  let record = owner.models.get(model);
  if (record && record.language !== model.getLanguageId()) {
    retireModel(owner, record);
    owner.models.delete(model);
    record = undefined;
  }
  if (record?.closed) throw new CancellationError();
  if (!record) {
    const created: OwnedModel = { model, documentId: crypto.randomUUID(), language: model.getLanguageId(), closed: false, subscriptions: [] };
    created.subscriptions.push(model.onDidChangeContent(() => {
      owner.pending.forEach((entry) => {
        if (entry.selfEditDepth > 0) return;
        if (entry.models.includes(created)) entry.controller.abort(new CancellationError());
      });
    }), model.onWillDispose(() => retireModel(owner, created)));
    owner.models.set(model, created);
    owner.liveModels.add(created);
    record = created;
  }
  return record;
}

export const fromLspRange = (range: Range): Monaco.IRange => ({
  startLineNumber: range.start.line + 1, startColumn: range.start.character + 1,
  endLineNumber: range.end.line + 1, endColumn: range.end.character + 1,
});

function isWorkspaceLanguageModel(model: Monaco.editor.ITextModel, root: string): boolean {
  return model.uri.scheme === "file" && !model.uri.fragment && Boolean(root) && workspacePathWithin(model.uri.fsPath, root);
}

interface EditorLanguageDetailedResponse<T> {
  result: T;
  capabilities: Record<string, unknown>;
  appliedEdits: Array<{ label?: string; edit: LspWorkspaceEdit }>;
  appliedEditsAcknowledged?: boolean;
  documentVersions: Map<string, LanguageDocumentVersion>;
  targetHashes: Map<string, string>;
}

async function requestEditorLanguageDetailed<T>(
  monaco: typeof Monaco,
  model: Monaco.editor.ITextModel,
  method: string,
  position?: Monaco.IPosition,
  extra = {},
  signal?: AbortSignal,
  reportDisabled = true,
  onApplyEdit?: (event: LiveApplyEditEvent) => Promise<LiveApplyEditAck>,
): Promise<EditorLanguageDetailedResponse<T>> {
  const root = useAppStore.getState().workingDirectory;
  if (!isWorkspaceLanguageModel(model, root)) {
    return {
      result: null as T,
      capabilities: {},
      appliedEdits: [],
      documentVersions: new Map(),
      targetHashes: new Map(),
    };
  }
  const owner = languageOwner(monaco);
  const requestOwner = workspaceRequestOwner();
  const seenPaths = new Set<string>([workspaceRequestPath(model.uri.fsPath, root)]);
  const peerModels: Monaco.editor.ITextModel[] = [];
  for (const candidate of monaco.editor.getModels()) {
    if (candidate === model) continue;
    if (candidate.getLanguageId() !== model.getLanguageId() && !(isCpp(model.getLanguageId()) && isCpp(candidate.getLanguageId()))) continue;
    if (!isWorkspaceLanguageModel(candidate, root)) continue;
    const reqPath = workspaceRequestPath(candidate.uri.fsPath, root);
    if (seenPaths.has(reqPath)) continue;
    seenPaths.add(reqPath);
    peerModels.push(candidate);
  }
  const documents = [model, ...peerModels];
  const records = documents.map((doc) => ownedModel(owner, doc));
  const snapshot = documents.map((doc, index) => ({ document_id: records[index].documentId, model_version: doc.getVersionId(),
    path: workspaceRequestPath(doc.uri.fsPath, root), content: doc.getValue(), language: doc.getLanguageId() }));
  const revision = ++owner.revision;
  const controller = new AbortController();
  const abort = () => controller.abort(signal?.reason ?? new CancellationError());
  if (signal?.aborted) abort();
  else signal?.addEventListener("abort", abort, { once: true });
  const selfClosedRecords = new Set<OwnedModel>();
  const pending: {
    controller: AbortController;
    models: OwnedModel[];
    selfEditDepth: number;
    selfClosedRecords: Set<OwnedModel>;
  } = { controller, models: records, selfEditDepth: 0, selfClosedRecords };
  owner.pending.add(pending);
  try {
    // Disposal has its own message. It must reach didClose before another
    // snapshot can use the discarded document's old language-server state.
    await flushClosedModels(owner);
    if (controller.signal.aborted || owner.released || records.some((record) => record.closed)) throw new CancellationError();
    const primaryLanguage = model.getLanguageId();
    const requestStopGeneration = currentLanguageStopGeneration(owner, primaryLanguage);
    const url = new URL("/api/workspace/language", apiBase());
    url.searchParams.set("workspace_root", root);
    appendWorkspaceOwner(url, requestOwner);
    const interactiveApplyEdit = method === "executeCommand" && Boolean(onApplyEdit);
    const requestHeaders: Record<string, string> = {
      "content-type": "application/json",
      "x-minicode-window-binding-token": owner.windowBindingToken,
    };
    if (interactiveApplyEdit) {
      requestHeaders.accept = "application/x-ndjson, application/json";
    }
    const response = await fetchWithTimeout(url, { method: "POST", signal: controller.signal,
      headers: authHeaders(requestHeaders),
      body: JSON.stringify({ method, window_owner_id: owner.windowOwnerId, window_instance_id: owner.windowInstanceId,
        client_id: owner.clientId, snapshot_revision: revision, documents: snapshot,
        line: (position?.lineNumber ?? 1) - 1, character: (position?.column ?? 1) - 1,
        ...(interactiveApplyEdit ? { interactive_apply_edit: true } : {}),
        ...extra }),
    });
    if (!response.ok) {
      const body = await response.text();
      if (response.status === 409 && JSON.parse(body).detail?.code === "editor.document_stale") throw new CancellationError();
      throw new Error(errorMessageFromResponseText(body, response.statusText));
    }
    type LanguageResponsePayload = {
      result: T;
      capabilities?: Record<string, unknown>;
      applied_edits?: Array<{ label?: string; edit: LspWorkspaceEdit }>;
      applied_edits_acknowledged?: boolean;
      disabled?: boolean;
      disabled_reason?: string;
      document_versions?: LanguageDocumentVersion[];
      target_file_hashes?: Record<string, string>;
    };
    const buildVersionAndHashMaps = (
      rawVersions: LanguageDocumentVersion[] | undefined,
      rawHashes: Record<string, string> | undefined,
    ) => {
      const mappedVersions = new Map<string, LanguageDocumentVersion>();
      const mappedHashes = new Map<string, string>();
      for (const version of rawVersions ?? []) {
        const index = snapshot.findIndex(
          (doc) => doc.document_id === version.document_id && doc.model_version === version.model_version,
        );
        if (
          index >= 0
          && !selfClosedRecords.has(records[index])
          && Number.isInteger(version.lsp_version)
          && monaco.Uri.parse(version.uri).toString() === documents[index].uri.toString()
        ) {
          mappedVersions.set(documents[index].uri.toString(), version);
        }
      }
      for (const [rawUri, hash] of Object.entries(rawHashes ?? {})) {
        if (typeof hash === "string" && hash) {
          mappedHashes.set(monaco.Uri.parse(rawUri).toString(), hash);
        }
      }
      return { mappedVersions, mappedHashes };
    };

    const isLiveContextCurrent = () =>
      !controller.signal.aborted
      && !owner.released
      && workspacePathsEqual(root, useAppStore.getState().workingDirectory)
      && requestOwner?.session_id === workspaceRequestOwner()?.session_id
      && requestOwner?.conversation_id === workspaceRequestOwner()?.conversation_id;
    const areRecordsUnchanged = () =>
      records.every(
        (record, index) =>
          selfClosedRecords.has(record)
          || (!record.closed && !record.model.isDisposed() && record.model.getVersionId() === snapshot[index].model_version),
      );
    const runSelfEdit = <R>(fn: () => R): R => {
      pending.selfEditDepth += 1;
      try {
        return fn();
      } finally {
        pending.selfEditDepth -= 1;
      }
    };

    let payload: LanguageResponsePayload | undefined;
    const responseContentType = (response.headers.get("content-type") ?? "").toLowerCase();
    if (responseContentType.includes("application/x-ndjson") && response.body) {
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let streamCompleted = false;
      const processLine = async (line: string) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        const event = JSON.parse(trimmed) as
          | {
              type: "apply_edit";
              apply_edit_id: string;
              edit: LspWorkspaceEdit;
              label?: string;
              document_versions?: LanguageDocumentVersion[];
              target_file_hashes?: Record<string, string>;
            }
          | { type: "result"; payload: LanguageResponsePayload }
          | { type: "error"; status_code?: number; detail?: unknown };
        if (event.type === "apply_edit") {
          if (!isLiveContextCurrent() || !areRecordsUnchanged()) {
            const staleAck: LiveApplyEditAck = {
              applied: false,
              failureReason: "Workspace context or document changed before edit could be applied.",
            };
            await sendApplyEditResult(owner, event.apply_edit_id, staleAck, []).catch(() => undefined);
            throw new CancellationError();
          }
          const { mappedVersions, mappedHashes } = buildVersionAndHashMaps(
            event.document_versions,
            event.target_file_hashes,
          );
          let ack: LiveApplyEditAck;
          if (!onApplyEdit) {
            ack = { applied: false, failureReason: "Client cannot handle workspace/applyEdit." };
          } else {
            try {
              ack = await onApplyEdit({
                edit: event.edit,
                label: event.label,
                documentVersions: mappedVersions,
                targetHashes: mappedHashes,
                runSelfEdit,
                isCurrent: isLiveContextCurrent,
              });
            } catch (error) {
              ack = {
                applied: false,
                failureReason: error instanceof Error ? error.message : String(error),
              };
            }
          }
          if (!ack.applied || !isLiveContextCurrent()) {
            const rejectedAck: LiveApplyEditAck = ack.applied
              ? { applied: false, failureReason: "Workspace context changed while applying edit." }
              : ack;
            await sendApplyEditResult(owner, event.apply_edit_id, rejectedAck, []).catch((err) => {
              if (isLiveContextCurrent()) throw err;
            });
            if (!isLiveContextCurrent()) {
              throw new CancellationError();
            }
            return;
          }
          const updatedDocs: Array<{
            document_id: string;
            model_version: number;
            path: string;
            content: string;
            language: string;
          }> = [];
          records.forEach((record, index) => {
            if (record.closed || record.model.isDisposed()) {
              selfClosedRecords.add(record);
              return;
            }
            const currentVersion = record.model.getVersionId();
            if (currentVersion !== snapshot[index].model_version) {
              snapshot[index].model_version = currentVersion;
              snapshot[index].content = record.model.getValue();
              updatedDocs.push({
                document_id: record.documentId,
                model_version: currentVersion,
                path: snapshot[index].path,
                content: snapshot[index].content,
                language: record.model.getLanguageId(),
              });
            }
          });
          await sendApplyEditResult(owner, event.apply_edit_id, ack, updatedDocs);
        } else if (event.type === "error") {
          const detail = event.detail;
          if (
            event.status_code === 409
            && typeof detail === "object"
            && detail !== null
            && (detail as { code?: unknown }).code === "editor.document_stale"
          ) {
            throw new CancellationError();
          }
          throw new Error(
            typeof detail === "string"
              ? detail
              : errorMessageFromResponseText(JSON.stringify({ detail }), "Language command failed"),
          );
        } else if (event.type === "result") {
          payload = event.payload;
        }
      };
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) {
            streamCompleted = true;
            break;
          }
          buffer += decoder.decode(value, { stream: true });
          let newlineIndex = buffer.indexOf("\n");
          while (newlineIndex >= 0) {
            const line = buffer.slice(0, newlineIndex);
            buffer = buffer.slice(newlineIndex + 1);
            await processLine(line);
            newlineIndex = buffer.indexOf("\n");
          }
        }
        buffer += decoder.decode();
        if (buffer.trim()) {
          await processLine(buffer);
        }
      } finally {
        if (!streamCompleted) {
          await reader.cancel().catch(() => undefined);
        }
        reader.releaseLock();
      }
      if (!payload) {
        throw new Error("Language server stream closed before returning a result.");
      }
    } else {
      payload = (await response.json()) as LanguageResponsePayload;
    }

    if (controller.signal.aborted || owner.released || !workspacePathsEqual(root, useAppStore.getState().workingDirectory)
      || requestOwner?.session_id !== workspaceRequestOwner()?.session_id || requestOwner?.conversation_id !== workspaceRequestOwner()?.conversation_id
      || records.some((record, index) => !selfClosedRecords.has(record) && (record.closed || record.model.getVersionId() !== snapshot[index].model_version))) throw new CancellationError();
    let versions = new Map<string, LanguageDocumentVersion>();
    let targetHashes = new Map<string, string>();
    if (["codeAction", "codeActionResolve", "executeCommand", "rename"].includes(method)) {
      const mapped = buildVersionAndHashMaps(payload.document_versions, payload.target_file_hashes);
      versions = mapped.mappedVersions;
      targetHashes = mapped.mappedHashes;
      if (payload.result !== null && typeof payload.result === "object") {
        workspaceEditDocumentVersions.set(payload.result, versions);
        if (targetHashes.size > 0) {
          workspaceEditTargetHashes.set(payload.result, targetHashes);
        }
      }
    }
    if (payload.disabled === true && ["documentSymbol", "workspaceSymbol", "formatting", "definition", "references", "rename"].includes(method)) {
      appendOutputLog("LSP", "info", `${primaryLanguage} ${method}: ${payload.disabled_reason ?? "language_disabled"}`);
      const error = new EditorLanguageDisabledError(payload.disabled_reason ?? "language_disabled", primaryLanguage, root);
      if (reportDisabled) throw error;
      return {
        result: attachEditorLanguageDisabled([], error) as T,
        capabilities: payload.capabilities ?? {},
        appliedEdits: [],
        documentVersions: versions,
        targetHashes,
      };
    }
    if (
      payload.disabled !== true
      && currentLanguageStopGeneration(owner, primaryLanguage) === requestStopGeneration
    ) {
      const wasStopped = owner.stoppedLanguages.delete(primaryLanguage);
      const wasPendingRefresh = owner.pendingStatusRefreshLanguages.delete(primaryLanguage);
      if (wasStopped || wasPendingRefresh) {
        emitCodeNavigationStatusRefresh();
      }
    }
    const appliedEdits = Array.isArray(payload.applied_edits)
      ? payload.applied_edits.filter(
        (entry): entry is { label?: string; edit: LspWorkspaceEdit } =>
          Boolean(entry && typeof entry === "object" && entry.edit && typeof entry.edit === "object"),
      )
      : [];
    return {
      result: payload.result,
      capabilities: payload.capabilities && typeof payload.capabilities === "object" ? payload.capabilities : {},
      appliedEdits,
      appliedEditsAcknowledged: payload.applied_edits_acknowledged === true,
      documentVersions: versions,
      targetHashes,
    };
  } finally {
    owner.pending.delete(pending);
    signal?.removeEventListener("abort", abort);
    if (owner.closes.size > 0 && ![...owner.pending].some((entry) => entry.selfEditDepth > 0)) {
      void flushClosedModels(owner).catch((error) => pushToast(String(error), "error"));
    }
  }
}

export async function requestEditorLanguage<T>(monaco: typeof Monaco, model: Monaco.editor.ITextModel, method: string, position?: Monaco.IPosition, extra = {}, signal?: AbortSignal, reportDisabled = true): Promise<T> {
  const response = await requestEditorLanguageDetailed<T>(monaco, model, method, position, extra, signal, reportDisabled);
  return response.result;
}

export function isEditorLanguageServerSupported(monaco: typeof Monaco, language: string): boolean {
  const registered = registeredLanguagesByMonaco.get(monaco);
  return Boolean(registered?.has(language.trim().toLowerCase()));
}

export function editorLanguageServerFamily(language: string): string {
  const normalized = language.trim().toLowerCase();
  return isCpp(normalized) ? "clangd" : normalized;
}

export interface WorkspaceSymbolMatch {
  name: string;
  detail: string;
  path: string;
  line: number;
  column: number;
  kind?: number;
}

export async function requestWorkspaceSymbols(
  monaco: typeof Monaco,
  model: Monaco.editor.ITextModel,
  query: string,
  token: Monaco.CancellationToken,
): Promise<WorkspaceSymbolMatch[]> {
  if (token.isCancellationRequested) throw new CancellationError();
  const root = useAppStore.getState().workingDirectory;
  if (!isWorkspaceLanguageModel(model, root)) return [];
  const controller = new AbortController();
  const subscription = token.onCancellationRequested(() => controller.abort(new CancellationError()));
  try {
    const result = await requestEditorLanguage<Array<SymbolInformation | WorkspaceSymbolItem> | null>(
      monaco,
      model,
      "workspaceSymbol",
      undefined,
      { query },
      controller.signal,
      false,
    );
    const disabled = getEditorLanguageDisabled(result);
    if (disabled) throw disabled;
    const rows: WorkspaceSymbolMatch[] = [];
    for (const item of result ?? []) {
      const rawUri = item?.location?.uri;
      if (typeof rawUri !== "string" || !rawUri || typeof item.name !== "string" || !item.name) continue;
      const uri = monaco.Uri.parse(rawUri);
      if (uri.scheme !== "file") continue;
      const range = item.location?.range ? fromLspRange(item.location.range) : null;
      rows.push({
        name: item.name,
        detail: typeof item.containerName === "string" ? item.containerName : "",
        path: uri.fsPath,
        line: range?.startLineNumber ?? 1,
        column: range?.startColumn ?? 1,
        ...(typeof item.kind === "number" ? { kind: Math.max(0, item.kind - 1) } : {}),
      });
    }
    return rows;
  } finally {
    subscription.dispose();
  }
}

export function registerEditorLanguageServices(monaco: typeof Monaco): Monaco.IDisposable {
  const disposables: Monaco.IDisposable[] = [];
  const pendingCodeActionExecutions = new Map<string, () => Promise<void>>();
  const registerCodeActionExecution = (run: () => Promise<void>): string => {
    if (pendingCodeActionExecutions.size >= 64) {
      const oldestKey = pendingCodeActionExecutions.keys().next().value;
      if (oldestKey !== undefined) pendingCodeActionExecutions.delete(oldestKey);
    }
    const id = crypto.randomUUID();
    pendingCodeActionExecutions.set(id, run);
    return id;
  };
  if (typeof monaco.editor.registerCommand === "function") {
    disposables.push(
      monaco.editor.registerCommand(EXECUTE_LSP_CODE_ACTION_COMMAND, async (_accessor, executionId?: unknown) => {
        if (typeof executionId !== "string") return;
        const run = pendingCodeActionExecutions.get(executionId);
        pendingCodeActionExecutions.delete(executionId);
        if (!run) return;
        await run();
      }),
    );
  }
  const requestDetailed = async <T>(model: Monaco.editor.ITextModel, method: string, token: Monaco.CancellationToken, position?: Monaco.IPosition, extra = {}) => {
    if (token.isCancellationRequested) throw new CancellationError();
    const controller = new AbortController();
    const subscription = token.onCancellationRequested(() => controller.abort(new CancellationError()));
    try { return await requestEditorLanguageDetailed<T>(monaco, model, method, position, extra, controller.signal, !["documentSymbol", "formatting", "codeAction", "codeActionResolve", "documentHighlight", "inlayHint", "semanticTokens"].includes(method)); }
    catch (error) {
      if (error instanceof EditorLanguageDisabledError) {
        pushToast(error.message, "info");
        throw new CancellationError();
      }
      if (!isCancellationError(error)) {
        appendOutputLog("LSP", "error", `${model.getLanguageId()} ${method}: ${error instanceof Error ? error.message : String(error)}`);
      }
      throw error;
    }
    finally { subscription.dispose(); }
  };
  const request = async <T>(model: Monaco.editor.ITextModel, method: string, token: Monaco.CancellationToken, position?: Monaco.IPosition, extra = {}) =>
    (await requestDetailed<T>(model, method, token, position, extra)).result;
  const asLocations = (value: Location | Location[] | null): Monaco.languages.Location[] => (value == null ? [] : Array.isArray(value) ? value : [value])
    .map((location) => "targetUri" in location
      ? { uri: monaco.Uri.parse(location.targetUri), range: fromLspRange(location.targetSelectionRange) }
      : { uri: monaco.Uri.parse(location.uri), range: fromLspRange(location.range) });
  const symbol = (item: DocumentSymbol): Monaco.languages.DocumentSymbol => ({
    name: item.name, detail: item.detail ?? "", kind: item.kind - 1, tags: [],
    range: fromLspRange(item.range), selectionRange: fromLspRange(item.selectionRange), children: item.children?.map(symbol),
  });
  const documentSymbol = (item: DocumentSymbol | SymbolInformation): Monaco.languages.DocumentSymbol => "location" in item
    ? { name: item.name, detail: item.containerName ?? "", kind: item.kind - 1, tags: [],
        range: fromLspRange(item.location.range), selectionRange: fromLspRange(item.location.range) }
    : symbol(item);
  const markdown = (value: string | { value: string } | undefined): Monaco.IMarkdownString => ({ value: typeof value === "string" ? value : value?.value ?? "", isTrusted: false });
  const toLspRange = (range: Monaco.IRange): Range => ({
    start: { line: range.startLineNumber - 1, character: range.startColumn - 1 },
    end: { line: range.endLineNumber - 1, character: range.endColumn - 1 },
  });
  const toLspSeverity = (severity: Monaco.MarkerSeverity): number => (
    severity === monaco.MarkerSeverity.Error ? 1
      : severity === monaco.MarkerSeverity.Warning ? 2
        : severity === monaco.MarkerSeverity.Info ? 3
          : 4
  );
  const fromLspSeverity = (severity?: number): Monaco.MarkerSeverity => (
    [monaco.MarkerSeverity.Error, monaco.MarkerSeverity.Warning, monaco.MarkerSeverity.Info, monaco.MarkerSeverity.Hint][(severity ?? 1) - 1]
    ?? monaco.MarkerSeverity.Info
  );
  const extractWorkspaceEditPlan = (edit?: LspWorkspaceEdit): WorkspaceEditPlanEntry[] | null => {
    if (!edit) return [];
    // LSP gives documentChanges precedence. Unsupported members invalidate the
    // entire operation: applying only its text part can leave a broken fix.
    if (edit.documentChanges !== undefined) {
      if (!Array.isArray(edit.documentChanges)) return null;
      const entries: WorkspaceEditPlanEntry[] = [];
      for (const doc of edit.documentChanges) {
        if (!doc || "kind" in doc || !("textDocument" in doc)
          || typeof doc.textDocument?.uri !== "string" || !doc.textDocument.uri
          || !Array.isArray(doc.edits)) return null;
        entries.push({ uri: doc.textDocument.uri, edits: doc.edits, lspVersion: doc.textDocument.version });
      }
      return entries;
    }
    const entries = Object.entries(edit.changes ?? {});
    return entries.every(([, edits]) => Array.isArray(edits))
      ? entries.map(([uri, edits]) => ({ uri, edits })) : null;
  };
  const captureWorkspaceEditContext = (model: Monaco.editor.ITextModel, token: Monaco.CancellationToken) => {
    const root = useAppStore.getState().workingDirectory;
    const owner = workspaceRequestOwner();
    const snapshots = new Map<string, TargetModelSnapshot>(monaco.editor.getModels().map(target =>
      [target.uri.toString(), { model: target, version: target.getVersionId() }]));
    const isCurrent = () => !token.isCancellationRequested && !model.isDisposed()
      && snapshots.get(model.uri.toString())?.version === model.getVersionId()
      && workspacePathsEqual(root, useAppStore.getState().workingDirectory)
      && owner?.session_id === workspaceRequestOwner()?.session_id
      && owner?.conversation_id === workspaceRequestOwner()?.conversation_id;
    const loadedHashes = new Map<string, string | undefined>();
    const newlyLoaded = new Map<string, TargetModelSnapshot>();
    const onDidLoadModel = (target: Monaco.editor.ITextModel, info?: { uri: string; contentHash?: string; newlyLoaded: boolean }) => {
      const key = target.uri.toString();
      // Only the loader may establish a snapshot for a previously closed
      // document. A model concurrently opened by the user is not our target.
      if (!snapshots.has(key)) {
        const snapshot = { model: target, version: target.getVersionId() };
        snapshots.set(key, snapshot);
        if (info?.newlyLoaded !== false) {
          newlyLoaded.set(key, snapshot);
          loadedHashes.set(key, info?.contentHash);
        }
      }
    };
    return { root, snapshots, isCurrent, onDidLoadModel, loadedHashes, newlyLoaded };
  };
  const workspaceEditTargets = (
    entries: readonly WorkspaceEditPlanEntry[], root: string,
    snapshots: ReadonlyMap<string, TargetModelSnapshot>, versions?: ReadonlyMap<string, LanguageDocumentVersion>,
  ): Monaco.Uri[] | null => {
    const resources = new Map<string, Monaco.Uri>();
    for (const entry of entries) {
      const uri = monaco.Uri.parse(entry.uri), key = uri.toString();
      if (uri.scheme !== "file" || !workspacePathWithin(uri.fsPath, root)) return null;
      if (entry.lspVersion != null) {
        const binding = versions?.get(key);
        // An LSP connection can increment its own versions while refreshing a
        // dependency. Its number must map to this exact Monaco snapshot.
        if (!Number.isInteger(entry.lspVersion) || binding?.lsp_version !== entry.lspVersion
          || binding.model_version !== snapshots.get(key)?.version) return null;
      }
      resources.set(key, uri);
    }
    return [...resources.values()];
  };
  const materializeWorkspaceTextEdits = (
    entries: readonly WorkspaceEditPlanEntry[], snapshots: ReadonlyMap<string, TargetModelSnapshot>,
  ): Monaco.languages.IWorkspaceTextEdit[] | null => {
    const edits: Monaco.languages.IWorkspaceTextEdit[] = [];
    for (const entry of entries) {
      const resource = monaco.Uri.parse(entry.uri), key = resource.toString();
      const target = monaco.editor.getModel(resource), snapshot = snapshots.get(key);
      if (!target || target.isDisposed() || !snapshot
        || target !== snapshot.model || target.getVersionId() !== snapshot.version) return null;
      for (const edit of entry.edits) {
        edits.push(workspaceModelTextEdit(target, { range: fromLspRange(edit.range), text: edit.newText }));
      }
    }
    return edits.length > 0 ? edits : null;
  };
  const kinds = monaco.languages.CompletionItemKind;
  const kindMap = [kinds.Text, kinds.Method, kinds.Function, kinds.Constructor, kinds.Field, kinds.Variable, kinds.Class,
    kinds.Interface, kinds.Module, kinds.Property, kinds.Unit, kinds.Value, kinds.Enum, kinds.Keyword, kinds.Snippet,
    kinds.Color, kinds.File, kinds.Reference, kinds.Folder, kinds.EnumMember, kinds.Constant, kinds.Struct, kinds.Event, kinds.Operator, kinds.TypeParameter];
  const registeredLanguages = registeredLanguagesByMonaco.get(monaco) ?? new Set<string>();
  registeredLanguagesByMonaco.set(monaco, registeredLanguages);
  const registerLanguageProviders = (rawLanguage: string, displayName?: string): boolean => {
    const language = rawLanguage.trim().toLowerCase();
    if (!CUSTOM_LSP_LANGUAGE_RE.test(language)) return false;
    if (displayName?.trim() && !LSP_DISPLAY_NAMES[language]) {
      LSP_DISPLAY_NAMES[language] = displayName.trim();
    }
    if (registeredLanguages.has(language)) return false;
    registeredLanguages.add(language);
    disposables.push(
      monaco.languages.registerCompletionItemProvider(language, {
        triggerCharacters: isCpp(language) ? [".", ":", " ", '"', "'", "#", "<", "/", ">"] : [".", ":", " ", '"', "'"],
        async provideCompletionItems(model, position, _context, token) {
          const result = await request<CompletionItem[] | { items: CompletionItem[]; isIncomplete?: boolean } | null>(model, "completion", token, position);
          const word = model.getWordUntilPosition(position);
          const range = { startLineNumber: position.lineNumber, endLineNumber: position.lineNumber, startColumn: word.startColumn, endColumn: word.endColumn };
          return { incomplete: result != null && !Array.isArray(result) && result.isIncomplete,
            suggestions: (Array.isArray(result) ? result : result?.items ?? []).map((item) => ({
              label: item.label, kind: kindMap[(item.kind ?? 1) - 1], detail: item.detail, documentation: markdown(item.documentation),
              insertText: item.textEdit?.newText ?? item.insertText ?? item.label, range: item.textEdit ? fromLspRange(item.textEdit.range) : range,
              insertTextRules: item.insertTextFormat === 2 ? monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet : undefined,
              additionalTextEdits: item.additionalTextEdits?.map((edit) => ({ range: fromLspRange(edit.range), text: edit.newText })),
              filterText: item.filterText, sortText: item.sortText,
            })) };
        },
      }),
      monaco.languages.registerHoverProvider(language, {
        async provideHover(model, position, token) {
          const result = await request<{ contents: string | { value: string } | Array<string | { value: string }>; range?: Range } | null>(model, "hover", token, position);
          return result ? { contents: (Array.isArray(result.contents) ? result.contents : [result.contents]).map(markdown), range: result.range && fromLspRange(result.range) } : null;
        },
      }),
      monaco.languages.registerDocumentSymbolProvider(language, {
        displayName: LSP_DISPLAY_NAMES[language] ?? language,
        async provideDocumentSymbols(model, token) {
          const result = await request<Array<DocumentSymbol | SymbolInformation> | null>(model, "documentSymbol", token);
          const symbols = (result ?? []).map(documentSymbol);
          const disabled = getEditorLanguageDisabled(result);
          return disabled ? attachEditorLanguageDisabled(symbols, disabled) : symbols;
        },
      }),
      monaco.languages.registerDocumentFormattingEditProvider(language, {
        async provideDocumentFormattingEdits(model, options, token) {
          const result = await request<TextEdit[] | { text: string } | null>(model, "formatting", token, undefined, { tab_size: options.tabSize, insert_spaces: options.insertSpaces });
          const disabled = getEditorLanguageDisabled(result);
          if (disabled) {
            pushToast(disabled.message, "info");
            return [];
          }
          return result == null ? [] : Array.isArray(result) ? result.map((edit) => ({ range: fromLspRange(edit.range), text: edit.newText }))
            : [{ range: model.getFullModelRange(), text: result.text }];
        },
      }),
      monaco.languages.registerCodeActionProvider(language, (() => {
        type DeferredCodeActionPlan =
          | {
              kind: "text";
              entries: WorkspaceEditPlanEntry[];
              uris: Monaco.Uri[];
              targetHashes?: Map<string, string>;
              workspace: ReturnType<typeof captureWorkspaceEditContext>;
            }
          | {
              kind: "server-resolve";
              model: Monaco.editor.ITextModel;
              rawItem: LspCodeAction;
              workspace: ReturnType<typeof captureWorkspaceEditContext>;
            };
        const deferredPlans = new WeakMap<Monaco.languages.CodeAction, DeferredCodeActionPlan>();

        const extractLspCommand = (item: LspCodeAction): LspCommand | null | "invalid" => {
          if (item.command === undefined || item.command === null) return null;
          if (typeof item.command === "string") {
            if (!item.command.trim()) return "invalid";
            if (item.arguments !== undefined && !Array.isArray(item.arguments)) return "invalid";
            return { title: item.title, command: item.command, arguments: item.arguments };
          }
          if (typeof item.command === "object") {
            const candidate = item.command as Record<string, unknown>;
            if (typeof candidate.command !== "string" || !candidate.command.trim()) return "invalid";
            if (candidate.arguments !== undefined && !Array.isArray(candidate.arguments)) return "invalid";
            return {
              title: typeof candidate.title === "string" ? candidate.title : item.title,
              command: candidate.command,
              arguments: candidate.arguments as unknown[] | undefined,
            };
          }
          return "invalid";
        };

        const supportsCodeActionResolve = (capabilities: Record<string, unknown>): boolean => {
          const cap = capabilities.codeActionProvider;
          return Boolean(cap && typeof cap === "object" && (cap as { resolveProvider?: unknown }).resolveProvider === true);
        };

        const buildBaseAction = (item: LspCodeAction): Monaco.languages.CodeAction => ({
          title: item.title!,
          kind: item.kind,
          isPreferred: item.isPreferred,
          disabled: typeof item.disabled === "string" ? item.disabled : item.disabled?.reason,
          diagnostics: item.diagnostics?.map((diag) => ({
            ...fromLspRange(diag.range), message: diag.message, severity: fromLspSeverity(diag.severity),
            source: diag.source, code: diag.code?.toString(),
          })),
        });

        const buildTransactionalCommandAction = (
          baseAction: Monaco.languages.CodeAction,
          model: Monaco.editor.ITextModel,
          workspace: ReturnType<typeof captureWorkspaceEditContext>,
          initialEdit: LspWorkspaceEdit | undefined,
          versions: Map<string, LanguageDocumentVersion> | undefined,
          targetHashes: Map<string, string> | undefined,
          command: LspCommand | undefined,
        ): Monaco.languages.CodeAction => {
          if (baseAction.disabled) {
            return baseAction;
          }
          const runLspCommand = async (
            lspCommand: LspCommand,
            activeModel: Monaco.editor.ITextModel,
            onApplyEdit?: (event: LiveApplyEditEvent) => Promise<LiveApplyEditAck>,
          ): Promise<ExecuteCommandResponsePayload> => {
            const detailed = await requestEditorLanguageDetailed<unknown>(
              monaco,
              activeModel,
              "executeCommand",
              undefined,
              { command: lspCommand.command, arguments: lspCommand.arguments ?? [] },
              undefined,
              true,
              onApplyEdit,
            );
            return {
              result: detailed.result,
              appliedEdits: detailed.appliedEdits,
              appliedEditsAcknowledged: detailed.appliedEditsAcknowledged,
              documentVersions: detailed.documentVersions,
              targetHashes: detailed.targetHashes,
            };
          };
          const executionId = registerCodeActionExecution(async () => {
            await executeMixedWorkspaceEditTransaction({
              monaco,
              primaryModel: model,
              workspace,
              label: baseAction.title,
              initialEdit,
              initialVersions: versions,
              initialTargetHashes: targetHashes,
              command,
              runLspCommand,
            });
          });
          return {
            ...baseAction,
            command: {
              id: EXECUTE_LSP_CODE_ACTION_COMMAND,
              title: baseAction.title,
              arguments: [executionId],
            },
          };
        };

        return {
          async provideCodeActions(model, range, context, token) {
            const workspace = captureWorkspaceEditContext(model, token);
            const diagnostics = context.markers.map((marker) => ({
              range: toLspRange(marker),
              message: marker.message,
              severity: toLspSeverity(marker.severity),
              ...(marker.source ? { source: marker.source } : {}),
              ...(marker.code !== undefined
                ? { code: typeof marker.code === "object" ? marker.code.value : marker.code }
                : {}),
            }));
            const detailed = await requestDetailed<LspCodeAction[] | null>(
              model,
              "codeAction",
              token,
              { lineNumber: range.startLineNumber, column: range.startColumn },
              {
                end_line: range.endLineNumber - 1,
                end_character: range.endColumn - 1,
                diagnostics,
                ...(context.only ? { only: [context.only] } : {}),
                trigger_kind: context.trigger,
              },
            );
            const result = detailed.result;
            if (!workspace.isCurrent() || !Array.isArray(result) || result.length === 0) {
              return { actions: [], dispose() {} };
            }
            const versions = detailed.documentVersions.size > 0
              ? detailed.documentVersions
              : workspaceEditDocumentVersions.get(result);
            const targetHashes = detailed.targetHashes.size > 0
              ? detailed.targetHashes
              : workspaceEditTargetHashes.get(result);
            const canResolve = supportsCodeActionResolve(detailed.capabilities);
            const actions: Monaco.languages.CodeAction[] = [];

            for (const item of result) {
              if (!item || typeof item.title !== "string" || !item.title) continue;
              const lspCommand = extractLspCommand(item);
              if (lspCommand === "invalid") continue;
              const baseAction = buildBaseAction(item);
              const hasEdit = item.edit !== undefined && item.edit !== null;

              if (!hasEdit && !lspCommand) {
                if (!canResolve) continue;
                deferredPlans.set(baseAction, { kind: "server-resolve", model, rawItem: item, workspace });
                actions.push(baseAction);
                continue;
              }

              if (!hasEdit && lspCommand) {
                actions.push(
                  buildTransactionalCommandAction(
                    baseAction,
                    model,
                    workspace,
                    undefined,
                    versions,
                    targetHashes,
                    lspCommand,
                  ),
                );
                continue;
              }

              const steps = parseWorkspaceEditSteps(item.edit);
              if (!steps) continue;
              const validated = validateWorkspaceEditSteps(monaco, steps, workspace.root, workspace.snapshots, versions);
              if (!validated) continue;

              if (validated.steps.length === 0) {
                if (lspCommand) {
                  actions.push(
                    buildTransactionalCommandAction(
                      baseAction,
                      model,
                      workspace,
                      undefined,
                      versions,
                      targetHashes,
                      lspCommand,
                    ),
                  );
                } else if (canResolve) {
                  deferredPlans.set(baseAction, { kind: "server-resolve", model, rawItem: item, workspace });
                  actions.push(baseAction);
                }
                continue;
              }

              if (!validated.hasResourceOps && !lspCommand) {
                const entries = extractWorkspaceEditPlan(item.edit);
                if (!entries?.length) continue;
                const uris = workspaceEditTargets(entries, workspace.root, workspace.snapshots, versions);
                if (!uris) continue;
                const hasUnloadedTargets = uris.some(
                  (uri) => uri.scheme === "file" && !monaco.editor.getModel(uri),
                );
                if (!hasUnloadedTargets) {
                  const edits = materializeWorkspaceTextEdits(entries, workspace.snapshots);
                  if (!edits) continue;
                  actions.push({ ...baseAction, edit: { edits } });
                } else {
                  deferredPlans.set(baseAction, { kind: "text", entries, uris, targetHashes, workspace });
                  actions.push(baseAction);
                }
                continue;
              }

              actions.push(
                buildTransactionalCommandAction(
                  baseAction,
                  model,
                  workspace,
                  item.edit,
                  versions,
                  targetHashes,
                  lspCommand ?? undefined,
                ),
              );
            }
            return { actions, dispose() {} };
          },
          async resolveCodeAction(codeAction, token) {
            const deferred = deferredPlans.get(codeAction);
            if (!deferred) return codeAction;
            if (token.isCancellationRequested || !deferred.workspace.isCurrent()) {
              return codeAction;
            }
            if (deferred.kind === "text") {
              const { ensureWorkspaceEditModels } = await import("./apply-workspace-buffer-edits");
              if (token.isCancellationRequested || !deferred.workspace.isCurrent()) {
                return codeAction;
              }
              await ensureWorkspaceEditModels(
                monaco,
                deferred.workspace.root,
                deferred.uris,
                deferred.workspace,
              );
              if (token.isCancellationRequested || !deferred.workspace.isCurrent()) {
                return codeAction;
              }
              const staleClosedTarget = [...deferred.workspace.newlyLoaded.keys()].some((key) => {
                const expectedHash = deferred.targetHashes?.get(key);
                if (!expectedHash) return false;
                const actualHash = deferred.workspace.loadedHashes.get(key);
                return !actualHash || actualHash !== expectedHash;
              });
              if (staleClosedTarget) {
                return codeAction;
              }
              const edits = materializeWorkspaceTextEdits(
                deferred.entries,
                deferred.workspace.snapshots,
              );
              if (!edits) return codeAction;
              return { ...codeAction, edit: { edits } };
            }

            const resolvedResponse = await requestDetailed<LspCodeAction | null>(
              deferred.model,
              "codeActionResolve",
              token,
              undefined,
              { code_action: deferred.rawItem },
            );
            const resolved = resolvedResponse.result;
            if (
              token.isCancellationRequested
              || !deferred.workspace.isCurrent()
              || !resolved
              || typeof resolved !== "object"
            ) {
              return codeAction;
            }
            const lspCommand = extractLspCommand(resolved);
            if (lspCommand === "invalid") return codeAction;
            const resolvedVersions = resolvedResponse.documentVersions;
            const resolvedTargetHashes = resolvedResponse.targetHashes;
            const hasEdit = resolved.edit !== undefined && resolved.edit !== null;
            if (!hasEdit && !lspCommand) return codeAction;

            if (!hasEdit && lspCommand) {
              return buildTransactionalCommandAction(
                codeAction,
                deferred.model,
                deferred.workspace,
                undefined,
                resolvedVersions,
                resolvedTargetHashes,
                lspCommand,
              );
            }

            const steps = parseWorkspaceEditSteps(resolved.edit);
            if (!steps) return codeAction;
            const validated = validateWorkspaceEditSteps(
              monaco,
              steps,
              deferred.workspace.root,
              deferred.workspace.snapshots,
              resolvedVersions,
            );
            if (!validated) return codeAction;

            if (!validated.hasResourceOps && !lspCommand) {
              const entries = extractWorkspaceEditPlan(resolved.edit);
              if (!entries?.length) return codeAction;
              const uris = workspaceEditTargets(
                entries,
                deferred.workspace.root,
                deferred.workspace.snapshots,
                resolvedVersions,
              );
              if (!uris) return codeAction;
              const hasUnloadedTargets = uris.some(
                (uri) => uri.scheme === "file" && !monaco.editor.getModel(uri),
              );
              if (hasUnloadedTargets) {
                const { ensureWorkspaceEditModels } = await import("./apply-workspace-buffer-edits");
                if (token.isCancellationRequested || !deferred.workspace.isCurrent()) {
                  return codeAction;
                }
                await ensureWorkspaceEditModels(
                  monaco,
                  deferred.workspace.root,
                  uris,
                  deferred.workspace,
                );
                if (token.isCancellationRequested || !deferred.workspace.isCurrent()) {
                  return codeAction;
                }
                const staleClosedTarget = [...deferred.workspace.newlyLoaded.keys()].some((key) => {
                  const expectedHash = resolvedTargetHashes.get(key);
                  if (!expectedHash) return false;
                  const actualHash = deferred.workspace.loadedHashes.get(key);
                  return !actualHash || actualHash !== expectedHash;
                });
                if (staleClosedTarget) {
                  return codeAction;
                }
              }
              const edits = materializeWorkspaceTextEdits(entries, deferred.workspace.snapshots);
              if (!edits) return codeAction;
              return { ...codeAction, edit: { edits } };
            }

            return buildTransactionalCommandAction(
              codeAction,
              deferred.model,
              deferred.workspace,
              resolved.edit,
              resolvedVersions,
              resolvedTargetHashes,
              lspCommand ?? undefined,
            );
          },
        };
      })()),
      monaco.languages.registerDocumentHighlightProvider(language, {
        async provideDocumentHighlights(model, position, token) {
          const result = await request<LspDocumentHighlight[] | null>(model, "documentHighlight", token, position);
          if (!Array.isArray(result)) return [];
          const highlightKinds = [
            monaco.languages.DocumentHighlightKind.Text,
            monaco.languages.DocumentHighlightKind.Read,
            monaco.languages.DocumentHighlightKind.Write,
          ];
          return result.map((item) => ({
            range: fromLspRange(item.range),
            kind: highlightKinds[(item.kind ?? 1) - 1] ?? monaco.languages.DocumentHighlightKind.Text,
          }));
        },
      }),
      monaco.languages.registerInlayHintsProvider(language, {
        async provideInlayHints(model, range, token) {
          const result = await request<LspInlayHint[] | null>(
            model,
            "inlayHint",
            token,
            { lineNumber: range.startLineNumber, column: range.startColumn },
            { end_line: range.endLineNumber - 1, end_character: range.endColumn - 1 },
          );
          if (!Array.isArray(result) || result.length === 0) return { hints: [], dispose() {} };
          const hints: Monaco.languages.InlayHint[] = result.map((hint) => ({
            position: { lineNumber: hint.position.line + 1, column: hint.position.character + 1 },
            label: typeof hint.label === "string"
              ? hint.label
              : hint.label.map((part) => ({
                label: part.value,
                ...(part.tooltip ? { tooltip: markdown(part.tooltip) } : {}),
              })),
            ...(hint.kind !== undefined ? { kind: hint.kind } : {}),
            ...(hint.tooltip ? { tooltip: markdown(hint.tooltip) } : {}),
            ...(hint.paddingLeft !== undefined ? { paddingLeft: hint.paddingLeft } : {}),
            ...(hint.paddingRight !== undefined ? { paddingRight: hint.paddingRight } : {}),
            ...(hint.textEdits?.length
              ? { textEdits: hint.textEdits.map((edit) => ({ range: fromLspRange(edit.range), text: edit.newText })) }
              : {}),
          }));
          return { hints, dispose() {} };
        },
      }),
      ...(typeof monaco.languages.registerDocumentSemanticTokensProvider === "function"
        ? [monaco.languages.registerDocumentSemanticTokensProvider(language, {
          getLegend: () => ({
            tokenTypes: [...SEMANTIC_TOKEN_TYPES],
            tokenModifiers: [...SEMANTIC_TOKEN_MODIFIERS],
          }),
          async provideDocumentSemanticTokens(model, _lastResultId, token) {
            const result = await request<LspSemanticTokensResult | null>(model, "semanticTokens", token);
            if (!result || !Array.isArray(result.data) || result.data.length === 0) return null;
            return {
              data: new Uint32Array(result.data),
              ...(result.resultId ? { resultId: result.resultId } : {}),
            };
          },
          releaseDocumentSemanticTokens() {},
        })]
        : []),
    );
    if (isRichNavLanguage(language) || !serverLanguages.includes(language)) disposables.push(
      monaco.languages.registerDefinitionProvider(language, { async provideDefinition(model, position, token) { return asLocations(await request<Location[] | Location | null>(model, "definition", token, position)); } }),
      monaco.languages.registerTypeDefinitionProvider(language, { async provideTypeDefinition(model, position, token) { return asLocations(await request<Location[] | Location | null>(model, "typeDefinition", token, position)); } }),
      monaco.languages.registerImplementationProvider(language, { async provideImplementation(model, position, token) { return asLocations(await request<Location[] | Location | null>(model, "implementation", token, position)); } }),
      monaco.languages.registerReferenceProvider(language, { async provideReferences(model, position, _context, token) { return asLocations(await request<Location[] | null>(model, "references", token, position)); } }),
      monaco.languages.registerRenameProvider(language, {
        async provideRenameEdits(model, position, newName, token) {
          const sessionLoaded = new Map<string, TargetModelSnapshot>();
          const disposeSessionLoaded = (keepKeys?: ReadonlySet<string>) => {
            for (const [key, snapshot] of sessionLoaded.entries()) {
              if (keepKeys?.has(key)) continue;
              if (!snapshot.model.isDisposed() && snapshot.model.getVersionId() === snapshot.version) {
                snapshot.model.dispose();
              }
            }
          };
          const attemptRename = async (allowRetry: boolean): Promise<Monaco.languages.WorkspaceEdit> => {
            const workspace = captureWorkspaceEditContext(model, token);
            const result = await request<LspWorkspaceEdit | null>(model, "rename", token, position, { new_name: newName });
            const entries = extractWorkspaceEditPlan(result ?? undefined);
            if (!workspace.isCurrent() || !entries?.length) {
              disposeSessionLoaded();
              return { edits: [] };
            }
            const uris = workspaceEditTargets(entries, workspace.root, workspace.snapshots,
              result ? workspaceEditDocumentVersions.get(result) : undefined);
            if (!uris) {
              disposeSessionLoaded();
              return { edits: [] };
            }
            const targetHashes = result ? workspaceEditTargetHashes.get(result) : undefined;
            // Closed documents become tracked buffers; open dirty documents keep
            // their captured model identity and version throughout this await.
            const { ensureWorkspaceEditModels } = await import("./apply-workspace-buffer-edits");
            if (!workspace.isCurrent()) {
              disposeSessionLoaded();
              return { edits: [] };
            }
            await ensureWorkspaceEditModels(monaco, workspace.root, uris, workspace);
            for (const [key, snapshot] of workspace.newlyLoaded.entries()) {
              sessionLoaded.set(key, snapshot);
            }
            if (!workspace.isCurrent()) {
              disposeSessionLoaded();
              return { edits: [] };
            }
            const staleClosedTarget = [...workspace.newlyLoaded.keys()].some((key) => {
              const expectedHash = targetHashes?.get(key);
              if (!expectedHash) return false;
              const actualHash = workspace.loadedHashes.get(key);
              return !actualHash || actualHash !== expectedHash;
            });
            if (staleClosedTarget) {
              if (allowRetry) {
                // Retain the freshly read up-to-date models so the retried rename
                // request synchronizes them to the LSP server and recomputes coordinates.
                return attemptRename(false);
              }
              disposeSessionLoaded();
              pushToast(translateApp("重命名期间磁盘上的目标文件已变化，请重试。"), "info");
              return { edits: [] };
            }
            const edits = materializeWorkspaceTextEdits(entries, workspace.snapshots);
            if (!edits) {
              disposeSessionLoaded();
              return { edits: [] };
            }
            disposeSessionLoaded(new Set(edits.map((edit) => edit.resource.toString())));
            return { edits };
          };
          return attemptRename(true);
        },
      }),
      monaco.languages.registerSignatureHelpProvider(language, {
        signatureHelpTriggerCharacters: ["(", ","],
        async provideSignatureHelp(model, position, token) {
          const result = await request<Monaco.languages.SignatureHelp | null>(model, "signatureHelp", token, position);
          return result ? { value: { ...result, activeSignature: result.activeSignature ?? 0, activeParameter: result.activeParameter ?? 0 }, dispose() {} } : null;
        },
      }),
    );
    return true;
  };
  for (const language of serverLanguages) {
    registerLanguageProviders(language);
  }
  const modelSubscriptions = new Map<Monaco.editor.ITextModel, () => void>();
  const modelControllers = new Map<Monaco.editor.ITextModel, { scan: () => void; stop: (clearMarkers?: boolean) => void }>();
  const observe = (model: Monaco.editor.ITextModel) => {
    const langId = model.getLanguageId();
    if (!registeredLanguages.has(langId)) {
      const root = useAppStore.getState().workingDirectory;
      if (model.uri.scheme === "file" && root && langId && langId !== "plaintext") {
        const seenRoots = discoveredCustomWorkspacesByMonaco.get(monaco) ?? new Set<string>();
        if (!seenRoots.has(root)) {
          seenRoots.add(root);
          discoveredCustomWorkspacesByMonaco.set(monaco, seenRoots);
          void discoverCustomEditorLanguageServers(monaco, root);
        }
      }
      return;
    }
    if (model.uri.scheme !== "file" || modelSubscriptions.has(model)) return;
    let timer: ReturnType<typeof setTimeout>;
    let controller: AbortController | undefined;
    const stop = (clearMarkers = false) => {
      clearTimeout(timer);
      controller?.abort(new CancellationError());
      controller = undefined;
      if (clearMarkers && !model.isDisposed()) {
        monaco.editor.setModelMarkers(model, "minicode-language", []);
      }
    };
    const scan = () => {
      stop(false);
      timer = setTimeout(async () => {
        const root = useAppStore.getState().workingDirectory;
        if (!root || !workspacePathWithin(model.uri.fsPath, root)) return;
        const current = controller = new AbortController();
        const version = model.getVersionId();
        try {
          const diagnostics = await requestEditorLanguage<Diagnostic[] | null>(monaco, model, "diagnostics", undefined, {}, current.signal);
          if (!model.isDisposed() && version === model.getVersionId() && !current.signal.aborted) monaco.editor.setModelMarkers(model, "minicode-language", (diagnostics ?? []).map((item) => ({
            ...fromLspRange(item.range), message: item.message, code: item.code?.toString(), source: item.source ?? model.getLanguageId(),
            severity: [monaco.MarkerSeverity.Error, monaco.MarkerSeverity.Warning, monaco.MarkerSeverity.Info, monaco.MarkerSeverity.Hint][(item.severity ?? 1) - 1],
          })));
        } catch (error) {
          if (!current.signal.aborted && !model.isDisposed() && !isCancellationError(error)) monaco.editor.setModelMarkers(model, "minicode-language", [{
            startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 1, severity: monaco.MarkerSeverity.Warning,
            source: "语言服务", message: error instanceof Error ? error.message : String(error),
          }]);
        }
      }, 500);
    };
    const change = model.onDidChangeContent(scan);
    const dispose = () => { stop(false); change.dispose(); modelSubscriptions.delete(model); modelControllers.delete(model); };
    modelSubscriptions.set(model, dispose);
    modelControllers.set(model, { scan, stop });
    model.onWillDispose(dispose);
    scan();
  };
  const onCodeNavigationChanged = (event: Event) => {
    const owner = languageOwners.get(monaco);
    const effectiveOwner = owner ?? (modelControllers.size > 0 ? languageOwner(monaco) : undefined);
    const detail = event instanceof CustomEvent ? (event.detail as CodeNavigationSettingsChangedDetail | null | undefined) : null;
    if (detail?.reason === "stop") {
      const targets = new Set(
        detail.stopped_server_id ? SERVER_ID_LANGUAGES[detail.stopped_server_id] : [...registeredLanguages],
      );
      if (effectiveOwner) {
        targets.forEach((lang) => {
          bumpLanguageStopGeneration(effectiveOwner, lang);
          effectiveOwner.stoppedLanguages.add(lang);
          effectiveOwner.pendingStatusRefreshLanguages.add(lang);
        });
      }
      modelControllers.forEach((ctrl, model) => {
        if (targets.has(model.getLanguageId())) ctrl.stop(true);
      });
      return;
    }
    if (detail?.reason === "update") {
      const changed = detail.changed;
      const detailGlobalEnabled = detail.enabled !== undefined ? detail.enabled : (changed?.enabled ?? true);
      const root = useAppStore.getState().workingDirectory;
      const disabledLanguages = new Set<string>(
        (detail.languages ?? []).filter((item) => !item.enabled).map((item) => item.id),
      );
      const languageEnabled = (langId: string) => detailGlobalEnabled && !disabledLanguages.has(langId);
      const currentProject = detail.projects?.find((item) => item.is_current)
        ?? (root
          ? detail.projects?.find((item) => workspacePathsEqual(item.path, root))
            ?? detail.projects?.find((item) => workspacePathWithin(root, item.path))
          : undefined);
      const currentProjectEnabled = currentProject ? currentProject.enabled : true;

      if (changed?.language_id) {
        const langId = changed.language_id;
        const entry = detail.languages?.find((item) => item.id === langId);
        const enabledNow = entry ? entry.enabled : detailGlobalEnabled;
        if (!enabledNow) {
          if (effectiveOwner) {
            bumpLanguageStopGeneration(effectiveOwner, langId);
            effectiveOwner.stoppedLanguages.add(langId);
            effectiveOwner.pendingStatusRefreshLanguages.add(langId);
          }
          modelControllers.forEach((ctrl, model) => {
            if (model.getLanguageId() === langId) ctrl.stop(true);
          });
          return;
        }
        effectiveOwner?.pendingStatusRefreshLanguages.add(langId);
        if (detailGlobalEnabled && currentProjectEnabled) {
          effectiveOwner?.stoppedLanguages.delete(langId);
          modelControllers.forEach((ctrl, model) => {
            if (model.getLanguageId() === langId) ctrl.scan();
          });
        }
        return;
      }

      if (changed?.enabled !== undefined) {
        if (!detailGlobalEnabled) {
          if (effectiveOwner) {
            registeredLanguages.forEach((lang) => {
              bumpLanguageStopGeneration(effectiveOwner, lang);
              effectiveOwner.pendingStatusRefreshLanguages.add(lang);
            });
          }
          modelControllers.forEach((ctrl) => ctrl.stop(true));
          return;
        }
        if (effectiveOwner) {
          registeredLanguages.forEach((lang) => {
            if (languageEnabled(lang)) {
              effectiveOwner.pendingStatusRefreshLanguages.add(lang);
              if (currentProjectEnabled) effectiveOwner.stoppedLanguages.delete(lang);
            } else {
              bumpLanguageStopGeneration(effectiveOwner, lang);
              effectiveOwner.stoppedLanguages.add(lang);
              effectiveOwner.pendingStatusRefreshLanguages.add(lang);
            }
          });
        }
        modelControllers.forEach((ctrl, model) => {
          if (!languageEnabled(model.getLanguageId())) {
            ctrl.stop(true);
            return;
          }
          if (currentProjectEnabled) ctrl.scan();
        });
        return;
      }

      if (changed?.project) {
        const toggledProject = changed.project_key
          ? detail.projects?.find((item) => item.key === changed.project_key)
          : undefined;
        const affectsCurrentWorkspace = !toggledProject
          || Boolean(toggledProject.is_current)
          || Boolean(root && (workspacePathsEqual(toggledProject.path, root) || workspacePathWithin(root, toggledProject.path)));
        if (!affectsCurrentWorkspace) return;
        const effectiveProjectEnabled = currentProject ? currentProject.enabled : changed.project_enabled !== false;
        if (!detailGlobalEnabled || !effectiveProjectEnabled) {
          if (effectiveOwner) {
            registeredLanguages.forEach((lang) => {
              bumpLanguageStopGeneration(effectiveOwner, lang);
              effectiveOwner.pendingStatusRefreshLanguages.add(lang);
            });
          }
          modelControllers.forEach((ctrl, model) => {
            if (!root || workspacePathWithin(model.uri.fsPath, root)) ctrl.stop(true);
          });
          return;
        }
        if (effectiveOwner) {
          registeredLanguages.forEach((lang) => {
            if (languageEnabled(lang)) {
              effectiveOwner.stoppedLanguages.delete(lang);
              effectiveOwner.pendingStatusRefreshLanguages.add(lang);
            }
          });
        }
        modelControllers.forEach((ctrl, model) => {
          if (root && !workspacePathWithin(model.uri.fsPath, root)) return;
          if (!languageEnabled(model.getLanguageId())) {
            ctrl.stop(true);
            return;
          }
          ctrl.scan();
        });
        return;
      }

      if (effectiveOwner) {
        (detail.servers ?? []).forEach((server) => {
          if (server.status === "running") return;
          SERVER_ID_LANGUAGES[server.id]?.forEach((lang) => {
            if (languageEnabled(lang)) effectiveOwner.pendingStatusRefreshLanguages.add(lang);
          });
        });
      }
      modelControllers.forEach((ctrl, model) => {
        if (effectiveOwner?.stoppedLanguages.has(model.getLanguageId())) return;
        ctrl.scan();
      });
      return;
    }
    modelControllers.forEach((ctrl, model) => {
      if (effectiveOwner?.stoppedLanguages.has(model.getLanguageId())) return;
      ctrl.scan();
    });
  };
  if (typeof window !== "undefined") {
    window.addEventListener(CODE_NAVIGATION_SETTINGS_CHANGED_EVENT, onCodeNavigationChanged);
  }
  clientRegistrarsByMonaco.set(monaco, (language, displayName) => {
    if (!registerLanguageProviders(language, displayName)) return false;
    monaco.editor.getModels().forEach(observe);
    return true;
  });
  monaco.editor.getModels().forEach(observe);
  disposables.push(monaco.editor.onDidCreateModel(observe), monaco.editor.onDidChangeModelLanguage(({ model }) => {
    const owner = languageOwners.get(monaco);
    const record = owner?.models.get(model);
    if (owner && record) { retireModel(owner, record); owner.models.delete(model); }
    modelSubscriptions.get(model)?.();
    monaco.editor.setModelMarkers(model, "minicode-language", []);
    observe(model);
  }));
  return {
    dispose() {
      clientRegistrarsByMonaco.delete(monaco);
      registeredLanguagesByMonaco.delete(monaco);
      discoveredCustomWorkspacesByMonaco.delete(monaco);
      if (typeof window !== "undefined") {
        window.removeEventListener(CODE_NAVIGATION_SETTINGS_CHANGED_EVENT, onCodeNavigationChanged);
      }
      disposables.forEach((item) => item.dispose());
      pendingCodeActionExecutions.clear();
      modelSubscriptions.forEach((dispose) => dispose());
      modelControllers.clear();
    },
  };
}

export function registerCustomEditorLanguages(
  monaco: typeof Monaco,
  servers: ReadonlyArray<CustomEditorLanguageServer>,
): string[] {
  const register = clientRegistrarsByMonaco.get(monaco);
  if (!register) return [];
  const added: string[] = [];
  for (const spec of servers) {
    const language = typeof spec?.language === "string" ? spec.language.trim().toLowerCase() : "";
    if (!language || !CUSTOM_LSP_LANGUAGE_RE.test(language)) continue;
    const displayName = spec.display_name || spec.server_id || language;
    if (register(language, displayName)) added.push(language);
  }
  return added;
}

export async function discoverCustomEditorLanguageServers(
  monaco: typeof Monaco,
  workspaceRoot = useAppStore.getState().workingDirectory,
): Promise<string[]> {
  if (!workspaceRoot || !clientRegistrarsByMonaco.get(monaco)) return [];
  try {
    const url = new URL("/api/workspace/language/servers", apiBase());
    url.searchParams.set("workspace_root", workspaceRoot);
    appendWorkspaceOwner(url, workspaceRequestOwner());
    const response = await fetchWithTimeout(url, { headers: authHeaders() });
    if (!response.ok) return [];
    const body = await response.json() as { custom?: unknown };
    if (!Array.isArray(body?.custom)) return [];
    return registerCustomEditorLanguages(monaco, body.custom as CustomEditorLanguageServer[]);
  } catch {
    return [];
  }
}
