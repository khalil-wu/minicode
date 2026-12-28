/**
 * Cross-line Next-Edit prediction state, Monaco decorations, and jump-apply flow.
 *
 * Supports multi-line edits or deletions away from the cursor, Tab acceptance
 * via atomic Monaco executeEdits (undo-safe), and continuous chained predictions.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { pushToast } from "../overlays/ToastContainer";
import { useI18n } from "../i18n";
import { requestNextEditPrediction, type NextEditPrediction } from "./editor-inline-completion";

interface NextEditEditorLike {
  getModel?: () => {
    getValue?: () => string;
    getVersionId?: () => number;
    getLineCount: () => number;
    getLineMaxColumn: (line: number) => number;
    isDisposed?: () => boolean;
  } | null;
  getPosition?: () => { lineNumber: number; column: number } | null;
  revealLineInCenter?: (line: number) => void;
  setPosition?: (pos: { lineNumber: number; column: number }) => void;
  focus?: () => void;
  pushUndoStop?: () => unknown;
  executeEdits?: (
    source: string,
    edits: Array<{
      range: { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number };
      text: string;
      forceMoveMarkers?: boolean;
    }>,
  ) => boolean | void;
  createDecorationsCollection?: (decorations: unknown[]) => { set: (d: unknown[]) => void; clear: () => void };
}

interface PredictionOrigin {
  path: string;
  workingDirectory: string;
  versionId: number | null;
  sourceText: string;
}

function isModelAtOrigin(
  model: NonNullable<ReturnType<NonNullable<NextEditEditorLike["getModel"]>>>,
  origin: PredictionOrigin,
  fallbackContent: string | undefined,
): boolean {
  if (model.isDisposed?.()) return false;
  if (origin.versionId !== null && typeof model.getVersionId === "function") {
    return model.getVersionId() === origin.versionId;
  }
  if (typeof model.getValue === "function") {
    return model.getValue() === origin.sourceText;
  }
  return fallbackContent === undefined || fallbackContent === origin.sourceText;
}

export function buildNextEditAtomRange(
  model: NonNullable<ReturnType<NonNullable<NextEditEditorLike["getModel"]>>>,
  prediction: NextEditPrediction,
): {
  range: { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number };
  text: string;
} {
  const lineCount = Math.max(1, model.getLineCount());
  const startLine = Math.max(1, Math.min(lineCount, prediction.startLine));
  const endLine = Math.max(startLine, Math.min(lineCount, prediction.endLine));
  if (prediction.replacement === "") {
    if (endLine < lineCount) {
      return {
        range: { startLineNumber: startLine, startColumn: 1, endLineNumber: endLine + 1, endColumn: 1 },
        text: "",
      };
    }
    if (startLine > 1) {
      return {
        range: {
          startLineNumber: startLine - 1,
          startColumn: model.getLineMaxColumn(startLine - 1),
          endLineNumber: endLine,
          endColumn: model.getLineMaxColumn(endLine),
        },
        text: "",
      };
    }
  }
  return {
    range: {
      startLineNumber: startLine,
      startColumn: 1,
      endLineNumber: endLine,
      endColumn: model.getLineMaxColumn(endLine),
    },
    text: prediction.replacement,
  };
}

export function useNextEditPrediction({
  editorRef,
  path,
  content,
  readOnly,
  workingDirectory,
  editorEpoch,
  enabled,
}: {
  editorRef: { current: NextEditEditorLike | null };
  path: string | undefined;
  content: string | undefined;
  readOnly: boolean;
  workingDirectory: string;
  editorEpoch: number;
  enabled: boolean;
}) {
  const { t: tr } = useI18n();
  const [prediction, setPrediction] = useState<(NextEditPrediction & { originalText: string }) | null>(null);
  const [loading, setLoading] = useState(false);
  const controllerRef = useRef<AbortController | null>(null);
  const chainTimerRef = useRef<number | null>(null);
  const requestSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const recentEditsRef = useRef<string[]>([]);
  const suppressClearOnApplyRef = useRef(false);
  const appliedTextRef = useRef<string | null>(null);
  const prevContentRef = useRef<string | undefined>(content);
  const predictionPathRef = useRef<string | undefined>(undefined);
  const predictionOriginRef = useRef<PredictionOrigin | null>(null);

  const clearChainTimer = useCallback(() => {
    if (chainTimerRef.current !== null) {
      window.clearTimeout(chainTimerRef.current);
      chainTimerRef.current = null;
    }
  }, []);

  const dismiss = useCallback(() => {
    requestSeqRef.current += 1;
    clearChainTimer();
    controllerRef.current?.abort();
    controllerRef.current = null;
    suppressClearOnApplyRef.current = false;
    appliedTextRef.current = null;
    predictionPathRef.current = undefined;
    predictionOriginRef.current = null;
    if (mountedRef.current) {
      setLoading(false);
      setPrediction(null);
    }
  }, [clearChainTimer]);

  const hasPending = useCallback(
    () => Boolean(controllerRef.current || chainTimerRef.current !== null),
    [],
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestSeqRef.current += 1;
      clearChainTimer();
      controllerRef.current?.abort();
      controllerRef.current = null;
      predictionPathRef.current = undefined;
      predictionOriginRef.current = null;
    };
  }, [clearChainTimer]);

  useEffect(() => {
    recentEditsRef.current = [];
    prevContentRef.current = content;
    dismiss();
    // Only reset history/state on path or workspace transitions, not on content edits.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, workingDirectory, dismiss]);

  useEffect(() => {
    if (!enabled || readOnly) {
      dismiss();
    }
  }, [enabled, readOnly, dismiss]);

  useEffect(() => {
    if (prevContentRef.current === content) return;
    prevContentRef.current = content;
    if (suppressClearOnApplyRef.current) {
      suppressClearOnApplyRef.current = false;
      const expected = appliedTextRef.current;
      appliedTextRef.current = null;
      if (expected === null || content === expected) {
        return;
      }
    }
    dismiss();
  }, [content, dismiss]);

  const trigger = useCallback(async () => {
    if (!enabled || readOnly || !path || !workingDirectory) return;
    const editor = editorRef.current;
    const model = editor?.getModel?.();
    if (!editor || !model || model.isDisposed?.()) return;

    clearChainTimer();
    controllerRef.current?.abort();
    const reqSeq = ++requestSeqRef.current;
    const controller = new AbortController();
    controllerRef.current = controller;
    predictionPathRef.current = path;
    predictionOriginRef.current = null;
    setPrediction(null);
    setLoading(true);
    const pos = editor.getPosition?.() ?? { lineNumber: 1, column: 1 };
    try {
      const sourceText = model.getValue?.() ?? content ?? "";
      const origin: PredictionOrigin = {
        path,
        workingDirectory,
        versionId: typeof model.getVersionId === "function" ? model.getVersionId() : null,
        sourceText,
      };
      const res = await requestNextEditPrediction(
        workingDirectory,
        {
          path,
          content: sourceText,
          cursorLine: pos.lineNumber,
          cursorColumn: pos.column,
          recentEdits: recentEditsRef.current,
        },
        controller.signal,
      );
      if (
        !mountedRef.current
        || controller.signal.aborted
        || requestSeqRef.current !== reqSeq
        || predictionPathRef.current !== path
      ) {
        return;
      }
      const liveEditor = editorRef.current;
      const liveModel = liveEditor?.getModel?.();
      if (!liveEditor || !liveModel || !isModelAtOrigin(liveModel, origin, content)) {
        predictionOriginRef.current = null;
        setPrediction(null);
        return;
      }
      if (res.prediction) {
        const lines = sourceText.split(/\r?\n/);
        const originalText = lines
          .slice(Math.max(0, res.prediction.startLine - 1), res.prediction.endLine)
          .join("\n");
        predictionOriginRef.current = origin;
        setPrediction({ ...res.prediction, originalText });
        liveEditor.revealLineInCenter?.(res.prediction.startLine);
      } else {
        predictionOriginRef.current = null;
        setPrediction(null);
        pushToast(tr("暂无下一步编辑预测"), "info");
      }
    } catch (error) {
      if (mountedRef.current && !controller.signal.aborted && requestSeqRef.current === reqSeq) {
        pushToast(error instanceof Error ? error.message : String(error), "error");
      }
    } finally {
      if (controllerRef.current === controller) {
        controllerRef.current = null;
        if (mountedRef.current) setLoading(false);
      }
    }
  }, [enabled, readOnly, path, content, workingDirectory, editorRef, tr, clearChainTimer]);

  const accept = useCallback(() => {
    if (!prediction || readOnly || !path || !workingDirectory) return;
    const editor = editorRef.current;
    const model = editor?.getModel?.();
    if (!editor || !model || model.isDisposed?.() || !editor.executeEdits) return;

    const origin = predictionOriginRef.current;
    if (
      !origin
      || origin.path !== path
      || origin.workingDirectory !== workingDirectory
      || !isModelAtOrigin(model, origin, content)
    ) {
      dismiss();
      return;
    }

    const editSpec = buildNextEditAtomRange(model, prediction);
    suppressClearOnApplyRef.current = true;
    editor.revealLineInCenter?.(editSpec.range.startLineNumber);
    editor.pushUndoStop?.();
    const applied = editor.executeEdits("minicode-next-edit", [{ ...editSpec, forceMoveMarkers: true }]);
    editor.pushUndoStop?.();
    if (applied === false) {
      dismiss();
      return;
    }
    appliedTextRef.current = typeof model.getValue === "function" ? model.getValue() : null;
    editor.setPosition?.({ lineNumber: editSpec.range.startLineNumber, column: 1 });
    editor.focus?.();

    const summary = `L${prediction.startLine}-L${prediction.endLine}: ${prediction.reason || (prediction.replacement === "" ? "delete" : "edit")}`;
    recentEditsRef.current = [...recentEditsRef.current.slice(-2), summary];
    predictionOriginRef.current = null;
    setPrediction(null);

    clearChainTimer();
    const chainSeq = ++requestSeqRef.current;
    predictionPathRef.current = path;
    chainTimerRef.current = window.setTimeout(() => {
      chainTimerRef.current = null;
      if (
        !mountedRef.current
        || requestSeqRef.current !== chainSeq
        || predictionPathRef.current !== path
      ) {
        return;
      }
      void trigger();
    }, 350);
  }, [prediction, readOnly, editorRef, path, workingDirectory, content, trigger, dismiss, clearChainTimer]);

  useEffect(() => {
    const editor = editorRef.current;
    const create = editor?.createDecorationsCollection?.bind(editor);
    if (!editor || !create || !prediction) return;
    const isDelete = prediction.replacement === "";
    const collection = create([
      {
        range: {
          startLineNumber: prediction.startLine,
          startColumn: 1,
          endLineNumber: prediction.endLine,
          endColumn: 1,
        },
        options: {
          isWholeLine: true,
          className: isDelete ? "mc-next-edit-delete" : "mc-next-edit-replace",
          overviewRuler: {
            color: isDelete ? "var(--diff-del-text)" : "var(--accent-primary)",
            position: 4,
          },
          hoverMessage: {
            value: `${tr("下一步编辑预测")} (Tab): ${prediction.reason || (isDelete ? tr("删除行") : tr("跨行改写"))}`,
          },
        },
      },
    ]);
    return () => {
      collection.clear();
    };
  }, [editorRef, prediction, editorEpoch, tr]);

  return {
    prediction,
    loading,
    hasPending,
    trigger,
    accept,
    dismiss,
  };
}
