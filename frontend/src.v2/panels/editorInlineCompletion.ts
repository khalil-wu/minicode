import { appendWorkspaceOwner, workspaceRequestPath } from "../protocol/workspace-owner";
import type * as Monaco from "monaco-editor/editor/editor.api.js";
import { useAppStore } from "../stores";
import { apiBase, authHeaders, errorMessageFromResponseText } from "../protocol/api";
import { workspacePathWithin } from "../lib/workspace-path";
import type { CodeSelectionRange } from "../stores/types";

type EditorSelectionRange = Partial<CodeSelectionRange> & { isEmpty?: () => boolean };

type InlinePredictionTarget = {
  getModel?: () => { isDisposed?: () => boolean } | null;
  getSelections?: () => EditorSelectionRange[] | null;
  getSelection?: () => EditorSelectionRange | null;
  getContribution?: (id: string) => unknown;
  trigger: (source: string | null, handlerId: string, payload: unknown) => void;
};

type InlinePredictionController = {
  model?: {
    get?: () => {
      stop?: (reason?: string) => void;
      triggerExplicitly?: () => Promise<void> | void;
    } | undefined;
  };
};

const activePredictions = new Set<{ model: Monaco.editor.ITextModel; controller: AbortController }>();
const pendingByCapability = { complete: 0, edit: 0, nextEdit: 0 };
const explicitTriggerModels = new WeakSet<object>();
let explicitTriggerFallback = false;

const INLINE_PREFIX_WINDOW = 16000;
const INLINE_SUFFIX_WINDOW = 8000;

function isModelReadOnly(monaco: typeof Monaco, model: Monaco.editor.ITextModel): boolean {
  const editors = monaco.editor.getEditors?.() ?? [];
  const readOnlyOption = (monaco.editor as { EditorOption?: { readOnly?: number } }).EditorOption?.readOnly;
  return editors.some((editor) => {
    if (editor.getModel?.() !== model) return false;
    if (readOnlyOption !== undefined && typeof editor.getOption === "function") {
      return Boolean(editor.getOption(readOnlyOption as never));
    }
    return false;
  });
}

function consumeExplicitTrigger(model: object): boolean {
  if (explicitTriggerModels.has(model)) {
    explicitTriggerModels.delete(model);
    return true;
  }
  if (explicitTriggerFallback) {
    explicitTriggerFallback = false;
    return true;
  }
  return false;
}

function extractBoundedCompletionContext(
  model: Monaco.editor.ITextModel,
  position: Monaco.IPosition,
  suggestion: Monaco.languages.SelectedSuggestionInfo | undefined,
): { prefix: string; suffix: string } {
  const startPos = suggestion
    ? { lineNumber: suggestion.range.startLineNumber, column: suggestion.range.startColumn }
    : { lineNumber: position.lineNumber, column: position.column };
  const endPos = suggestion
    ? { lineNumber: suggestion.range.endLineNumber, column: suggestion.range.endColumn }
    : { lineNumber: position.lineNumber, column: position.column };

  if (typeof model.getPositionAt === "function" && typeof model.getValueInRange === "function") {
    const startOffset = model.getOffsetAt(startPos);
    const endOffset = model.getOffsetAt(endPos);
    const prefixStartPos = model.getPositionAt(Math.max(0, startOffset - INLINE_PREFIX_WINDOW));
    const maxOffset = typeof model.getValueLength === "function"
      ? model.getValueLength()
      : endOffset + INLINE_SUFFIX_WINDOW;
    const suffixEndPos = model.getPositionAt(Math.min(maxOffset, endOffset + INLINE_SUFFIX_WINDOW));
    const prefix = model.getValueInRange({
      startLineNumber: prefixStartPos.lineNumber,
      startColumn: prefixStartPos.column,
      endLineNumber: startPos.lineNumber,
      endColumn: startPos.column,
    }) + (suggestion?.text ?? "");
    const suffix = model.getValueInRange({
      startLineNumber: endPos.lineNumber,
      startColumn: endPos.column,
      endLineNumber: suffixEndPos.lineNumber,
      endColumn: suffixEndPos.column,
    });
    return { prefix, suffix };
  }

  const content = model.getValue();
  const start = model.getOffsetAt(startPos);
  const end = model.getOffsetAt(endPos);
  return {
    prefix: content.slice(Math.max(0, start - INLINE_PREFIX_WINDOW), start) + (suggestion?.text ?? ""),
    suffix: content.slice(end, end + INLINE_SUFFIX_WINDOW),
  };
}

export function hasNonEmptyEditorSelection(target: {
  getSelections?: () => EditorSelectionRange[] | null;
  getSelection?: () => EditorSelectionRange | null;
}): boolean {
  const nonEmpty = (selection: EditorSelectionRange | null | undefined) => {
    if (!selection) return false;
    if (typeof selection.isEmpty === "function") return !selection.isEmpty();
    const { startLineNumber, startColumn, endLineNumber, endColumn } = selection;
    return [startLineNumber, startColumn, endLineNumber, endColumn].every(value => typeof value === "number" && Number.isSafeInteger(value) && value > 0)
      && (startLineNumber !== endLineNumber || startColumn !== endColumn);
  };
  const selections = target.getSelections?.();
  if (Array.isArray(selections) && selections.length > 0) {
    return selections.some(nonEmpty);
  }
  const selection = target.getSelection?.();
  return nonEmpty(selection);
}

function hasNonEmptySelectionForModel(monaco: typeof Monaco, model: Monaco.editor.ITextModel): boolean {
  const editors = monaco.editor.getEditors?.() ?? [];
  return editors.some((editor) => editor.getModel?.() === model && hasNonEmptyEditorSelection(editor));
}

export function hasPendingInlinePrediction(model?: unknown): boolean {
  for (const entry of activePredictions) {
    if (!entry.controller.signal.aborted && (!model || entry.model === model)) return true;
  }
  return false;
}

export function cancelInlinePrediction(target?: {
  getModel?: () => { isDisposed?: () => boolean } | null | undefined;
  getContribution?: (id: string) => unknown;
  trigger?: (source: string | null, handlerId: string, payload: unknown) => void;
}): boolean {
  const targetModel = target?.getModel?.();
  let cancelled = false;
  for (const entry of [...activePredictions]) {
    if (!targetModel || entry.model === targetModel) {
      if (!entry.controller.signal.aborted) cancelled = true;
      entry.controller.abort();
      activePredictions.delete(entry);
    }
  }
  if (!hasPendingInlinePrediction() && useAppStore.getState().inlineCompletionUsage.pending) {
    useAppStore.setState((current) => ({
      inlineCompletionUsage: { ...current.inlineCompletionUsage, pending: false },
    }));
  }
  if (target && !targetModel?.isDisposed?.()) {
    try {
      const controller = target.getContribution?.("editor.contrib.inlineCompletionsController") as InlinePredictionController | null | undefined;
      const inlineModel = controller?.model?.get?.();
      if (typeof inlineModel?.stop === "function") inlineModel.stop("explicitCancel");
      else target.trigger?.("minicode", "editor.action.inlineSuggest.hide", null);
    } catch {
      // Do not surface widget cleanup errors after model disposal/navigation.
    }
  }
  return cancelled;
}

export function resetInlinePredictionStateForTests(): void {
  for (const entry of activePredictions) entry.controller.abort();
  activePredictions.clear();
  pendingByCapability.complete = 0;
  pendingByCapability.edit = 0;
  pendingByCapability.nextEdit = 0;
  explicitTriggerFallback = false;
  useAppStore.setState((current) => ({
    inlineCompletionUsage: { ...current.inlineCompletionUsage, pending: false },
  }));
}

export async function generateEditorCode(workspaceRoot: string, data: { path: string; prefix: string; suffix: string; selected?: string; instruction?: string; mode?: "complete" | "edit" }, signal: AbortSignal) {
  const state = useAppStore.getState();
  const preferences = state.workbenchPreferences;
  const capability = data.mode === "edit" ? "edit" : "complete";
  const url = new URL("/api/workspace/inline-completion", apiBase());
  url.searchParams.set("workspace_root", workspaceRoot);
  appendWorkspaceOwner(url);
  pendingByCapability[capability] += 1;
  useAppStore.setState((current) => ({ inlineCompletionUsage: { ...current.inlineCompletionUsage,
    requests: current.inlineCompletionUsage.requests + 1,
    pending: capability === "complete" ? true : current.inlineCompletionUsage.pending,
    lastError: capability === "complete" ? "" : current.inlineCompletionUsage.lastError } }));
  try {
    const response = await fetch(url, { method: "POST", signal, headers: authHeaders({ "content-type": "application/json" }),
      body: JSON.stringify({ ...data, path: workspaceRequestPath(data.path, workspaceRoot), prefix: data.prefix.slice(-INLINE_PREFIX_WINDOW), suffix: data.suffix.slice(0, INLINE_SUFFIX_WINDOW), max_tokens: data.mode === "edit" ? 4096 : preferences.aiMaxTokens,
        model: preferences.aiModel || state.currentModel, provider: preferences.aiProvider || state.currentProviderId || state.currentProvider }) });
    if (!response.ok) throw new Error(errorMessageFromResponseText(await response.text(), response.statusText));
    const result = await response.json() as { text?: unknown; error?: unknown; usage?: { input_tokens?: unknown; output_tokens?: unknown } | null; model?: unknown } | null;
    if (result && typeof result === "object" && "error" in result && result.error !== undefined && result.error !== null) {
      const message = typeof result.error === "string" && result.error.trim() ? result.error.trim() : "代码预测请求失败，请重试。";
      throw new Error(message);
    }
    if (!result || typeof result !== "object" || typeof result.text !== "string") {
      throw new Error("代码预测返回了无效响应，请重试。");
    }
    const rawUsage = result.usage && typeof result.usage === "object" ? result.usage : null;
    const inputTokens = typeof rawUsage?.input_tokens === "number" && Number.isFinite(rawUsage.input_tokens) ? rawUsage.input_tokens : 0;
    const outputTokens = typeof rawUsage?.output_tokens === "number" && Number.isFinite(rawUsage.output_tokens) ? rawUsage.output_tokens : 0;
    useAppStore.setState((current) => ({ inlineCompletionUsage: { ...current.inlineCompletionUsage,
      inputTokens: current.inlineCompletionUsage.inputTokens + inputTokens,
      outputTokens: current.inlineCompletionUsage.outputTokens + outputTokens, lastError: "" } }));
    return { text: result.text, usage: { input_tokens: inputTokens, output_tokens: outputTokens }, model: typeof result.model === "string" ? result.model : "" };
  } finally {
    pendingByCapability[capability] = Math.max(0, pendingByCapability[capability] - 1);
    if (capability === "complete") {
      const hasLiveCompletion = pendingByCapability.complete > 0 && (activePredictions.size === 0 || hasPendingInlinePrediction());
      if (!hasLiveCompletion) {
        useAppStore.setState((current) => ({ inlineCompletionUsage: { ...current.inlineCompletionUsage, pending: false } }));
      }
    }
  }
}

export interface NextEditPrediction {
  startLine: number;
  endLine: number;
  replacement: string;
  reason: string;
}

export async function requestNextEditPrediction(
  workspaceRoot: string,
  data: { path: string; content: string; cursorLine: number; cursorColumn: number; recentEdits?: string[] },
  signal: AbortSignal,
): Promise<{ prediction: NextEditPrediction | null; usage: { input_tokens: number; output_tokens: number }; model: string }> {
  const state = useAppStore.getState();
  const preferences = state.workbenchPreferences;
  const url = new URL("/api/workspace/next-edit", apiBase());
  url.searchParams.set("workspace_root", workspaceRoot);
  appendWorkspaceOwner(url);
  pendingByCapability.nextEdit += 1;
  useAppStore.setState((current) => ({
    inlineCompletionUsage: {
      ...current.inlineCompletionUsage,
      requests: current.inlineCompletionUsage.requests + 1,
    },
  }));
  try {
    const response = await fetch(url, {
      method: "POST",
      signal,
      headers: authHeaders({ "content-type": "application/json" }),
      body: JSON.stringify({
        path: workspaceRequestPath(data.path, workspaceRoot),
        content: data.content.slice(0, 32000),
        cursor_line: Math.max(1, data.cursorLine),
        cursor_column: Math.max(1, data.cursorColumn),
        recent_edits: (data.recentEdits ?? []).slice(-6),
        model: preferences.aiModel || state.currentModel,
        provider: preferences.aiProvider || state.currentProviderId || state.currentProvider,
      }),
    });
    if (!response.ok) {
      throw new Error(errorMessageFromResponseText(await response.text(), response.statusText));
    }
    const result = (await response.json()) as {
      prediction?: { start_line?: unknown; end_line?: unknown; replacement?: unknown; reason?: unknown } | null;
      error?: unknown;
      usage?: { input_tokens?: unknown; output_tokens?: unknown } | null;
      model?: unknown;
    } | null;
    if (result && typeof result === "object" && "error" in result && result.error !== undefined && result.error !== null) {
      const message = typeof result.error === "string" && result.error.trim() ? result.error.trim() : "Next-Edit 预测失败，请重试。";
      throw new Error(message);
    }
    const rawUsage = result?.usage && typeof result.usage === "object" ? result.usage : null;
    const inputTokens = typeof rawUsage?.input_tokens === "number" && Number.isFinite(rawUsage.input_tokens) ? rawUsage.input_tokens : 0;
    const outputTokens = typeof rawUsage?.output_tokens === "number" && Number.isFinite(rawUsage.output_tokens) ? rawUsage.output_tokens : 0;
    useAppStore.setState((current) => ({
      inlineCompletionUsage: {
        ...current.inlineCompletionUsage,
        inputTokens: current.inlineCompletionUsage.inputTokens + inputTokens,
        outputTokens: current.inlineCompletionUsage.outputTokens + outputTokens,
        lastError: "",
      },
    }));
    const rawPred = result?.prediction;
    const prediction: NextEditPrediction | null = rawPred
      && typeof rawPred === "object"
      && typeof rawPred.start_line === "number"
      && typeof rawPred.end_line === "number"
      && typeof rawPred.replacement === "string"
      ? {
          startLine: rawPred.start_line,
          endLine: rawPred.end_line,
          replacement: rawPred.replacement,
          reason: typeof rawPred.reason === "string" ? rawPred.reason : "",
        }
      : null;
    return {
      prediction,
      usage: { input_tokens: inputTokens, output_tokens: outputTokens },
      model: typeof result?.model === "string" ? result.model : "",
    };
  } finally {
    pendingByCapability.nextEdit = Math.max(0, pendingByCapability.nextEdit - 1);
  }
}

export function triggerInlinePrediction(target: InlinePredictionTarget) {
  if (hasNonEmptyEditorSelection(target)) {
    cancelInlinePrediction(target);
    return;
  }
  const store = useAppStore.getState();
  const targetModel = target.getModel?.();
  if (store.inlineCompletionUsage.pending || hasPendingInlinePrediction(targetModel)) return;
  if (!store.workbenchPreferences.aiEnabled) {
    if (targetModel && typeof targetModel === "object") explicitTriggerModels.add(targetModel);
    else explicitTriggerFallback = true;
  }
  requestAnimationFrame(() => {
    const liveModel = target.getModel?.();
    if (useAppStore.getState().inlineCompletionUsage.pending || hasPendingInlinePrediction(liveModel)) return;
    if (liveModel?.isDisposed?.()) return;
    if (hasNonEmptyEditorSelection(target)) {
      cancelInlinePrediction(target);
      return;
    }
    target.trigger("minicode", "hideSuggestWidget", null);
    const controller = target.getContribution?.("editor.contrib.inlineCompletionsController") as InlinePredictionController | null | undefined;
    const inlineModel = controller?.model?.get?.();
    if (typeof inlineModel?.stop === "function") inlineModel.stop("automatic");
    else target.trigger("minicode", "editor.action.inlineSuggest.hide", null);
    if (typeof inlineModel?.triggerExplicitly === "function") {
      Promise.resolve(inlineModel.triggerExplicitly()).catch(() => {});
    } else {
      target.trigger("minicode", "editor.action.inlineSuggest.trigger", null);
    }
  });
}

export function registerInlinePredictionTabAcceptance(
  monaco: typeof Monaco,
  target: Pick<Monaco.editor.IStandaloneCodeEditor, "addAction">,
  label: string,
) {
  // Monaco's default Tab binding inserts indentation when a visible prediction
  // starts with a full tab stop. Accept that prediction through its native
  // command so the promised Tab action preserves the model's original bytes.
  return target.addAction({
    id: "minicode.acceptInlinePrediction", label,
    keybindings: [monaco.KeyCode.Tab],
    precondition: "editorTextFocus && !editorReadonly && inlineSuggestionVisible && !editorTabMovesFocus && !suggestWidgetVisible && !editorHoverFocused && !editor.hasSelection",
    run: (editor) => editor.trigger("keyboard", "editor.action.inlineSuggest.commit", null),
  });
}

export function registerInlinePrediction(monaco: typeof Monaco) {
  return monaco.languages.registerInlineCompletionsProvider({ pattern: "**" }, {
    displayName: "MiniCode", debounceDelayMs: 650,
    async provideInlineCompletions(model, position, context, token) {
      const state = useAppStore.getState();
      const manualOverride = consumeExplicitTrigger(model);
      if ((!state.workbenchPreferences.aiEnabled && !manualOverride) || model.isDisposed() || model.uri.scheme !== "file"
        || !workspacePathWithin(model.uri.fsPath, state.workingDirectory) || hasNonEmptySelectionForModel(monaco, model)
        || isModelReadOnly(monaco, model)) {
        return { items: [] };
      }
      const version = model.getVersionId();
      const controller = new AbortController();
      const entry = { model, controller };
      activePredictions.add(entry);
      const cancellation = token.onCancellationRequested(() => {
        activePredictions.delete(entry);
        controller.abort();
      });
      const modelDispose = model.onWillDispose?.(() => {
        activePredictions.delete(entry);
        controller.abort();
        if (!hasPendingInlinePrediction()) {
          useAppStore.setState((current) => ({
            inlineCompletionUsage: { ...current.inlineCompletionUsage, pending: false },
          }));
        }
      });
      const unsubscribe = useAppStore.subscribe((next) => {
        if (next.workingDirectory !== state.workingDirectory || (!manualOverride && !next.workbenchPreferences.aiEnabled)) {
          activePredictions.delete(entry);
          controller.abort();
          if (!hasPendingInlinePrediction()) {
            useAppStore.setState((current) => ({
              inlineCompletionUsage: { ...current.inlineCompletionUsage, pending: false },
            }));
          }
        }
      });
      try {
        const suggestion = context.selectedSuggestionInfo;
        const { prefix, suffix } = extractBoundedCompletionContext(model, position, suggestion);
        const result = await generateEditorCode(state.workingDirectory, { path: model.uri.fsPath,
          prefix, suffix, mode: "complete" }, controller.signal);
        if (controller.signal.aborted || token.isCancellationRequested || model.isDisposed()
          || model.getVersionId() !== version || hasNonEmptySelectionForModel(monaco, model)) {
          return { items: [] };
        }
        let text = (suggestion?.text ?? "") + result.text;
        let range = suggestion?.range ?? new monaco.Range(position.lineNumber, position.column, position.lineNumber, position.column);
        if (!suggestion && position.lineNumber > 1 && position.column === 1
          && /[\r\n]$/.test(text) && !/^[\r\n]/.test(text)) {
          // Monaco reshapes a zero-width trailing-EOL insertion onto the previous
          // line, hiding it at this cursor. Preserve the existing EOL as a common
          // prefix; native ghost computation removes it before rendering.
          range = new monaco.Range(position.lineNumber - 1, model.getLineMaxColumn(position.lineNumber - 1), position.lineNumber, 1);
          text = model.getEOL() + text;
        }
        return { items: result.text ? [{ insertText: suggestion?.isSnippetText ? { snippet: text } : text,
          range }] : [] };
      } catch (error) {
        if (!controller.signal.aborted) useAppStore.setState((current) => ({ inlineCompletionUsage: { ...current.inlineCompletionUsage, lastError: error instanceof Error ? error.message : String(error) } }));
        return { items: [] };
      } finally {
        activePredictions.delete(entry);
        cancellation.dispose();
        modelDispose?.dispose();
        unsubscribe();
      }
    },
    disposeInlineCompletions() {},
  });
}
