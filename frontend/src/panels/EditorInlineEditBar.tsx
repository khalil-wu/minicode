import { useEffect, useRef, useState, type CSSProperties } from "react";
import { Sparkles, X } from "../lib/icons";
import { useI18n } from "../i18n";
import { useAppStore } from "../stores";

export interface InlineEditRange {
  startLineNumber: number;
  startColumn: number;
  endLineNumber: number;
  endColumn: number;
}

export interface InlineEditContext {
  prefix: string;
  selected: string;
  suffix: string;
  range: InlineEditRange;
}

function lineStartOffsets(lines: string[]): number[] {
  const offsets: number[] = [0];
  let cursor = 0;
  for (let i = 0; i < lines.length - 1; i++) {
    cursor += lines[i].length + 1;
    offsets.push(cursor);
  }
  return offsets;
}

function positionToOffset(lines: string[], offsets: number[], lineNumber: number, column: number): number {
  const safeLine = Math.max(1, Math.min(lines.length, lineNumber));
  const lineText = lines[safeLine - 1] ?? "";
  const rawLineLen = lineText.endsWith("\r") ? lineText.length - 1 : lineText.length;
  const safeCol = Math.max(1, Math.min(rawLineLen + 1, column));
  return offsets[safeLine - 1] + (safeCol - 1);
}

export function extractInlineEditContext(
  content: string,
  selection?: InlineEditRange | null,
): InlineEditContext {
  const lines = content.split("\n");
  const offsets = lineStartOffsets(lines);
  let range: InlineEditRange;

  if (!selection) {
    const firstLen = lines[0]?.endsWith("\r") ? lines[0].length - 1 : (lines[0]?.length ?? 0);
    range = { startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: firstLen + 1 };
  } else {
    const startLine = Math.max(1, Math.min(lines.length, selection.startLineNumber));
    const endLine = Math.max(1, Math.min(lines.length, selection.endLineNumber));
    const isBackward = endLine < startLine || (endLine === startLine && selection.endColumn < selection.startColumn);
    const sLine = isBackward ? endLine : startLine;
    const sCol = isBackward ? selection.endColumn : selection.startColumn;
    const eLine = isBackward ? startLine : endLine;
    const eCol = isBackward ? selection.startColumn : selection.endColumn;

    if (sLine === eLine && sCol === eCol) {
      const targetLine = lines[sLine - 1] ?? "";
      const targetLen = targetLine.endsWith("\r") ? targetLine.length - 1 : targetLine.length;
      range = { startLineNumber: sLine, startColumn: 1, endLineNumber: sLine, endColumn: targetLen + 1 };
    } else {
      range = { startLineNumber: sLine, startColumn: sCol, endLineNumber: eLine, endColumn: eCol };
    }
  }

  const startOffset = positionToOffset(lines, offsets, range.startLineNumber, range.startColumn);
  const endOffset = positionToOffset(lines, offsets, range.endLineNumber, range.endColumn);
  return {
    prefix: content.slice(0, startOffset),
    selected: content.slice(startOffset, endOffset),
    suffix: content.slice(endOffset),
    range,
  };
}

export function applyInlineEditReplacement(
  content: string,
  range: InlineEditRange,
  replacement: string,
): string {
  const lines = content.split("\n");
  const offsets = lineStartOffsets(lines);
  const startOffset = positionToOffset(lines, offsets, range.startLineNumber, range.startColumn);
  const endOffset = positionToOffset(lines, offsets, range.endLineNumber, range.endColumn);
  return content.slice(0, startOffset) + replacement + content.slice(endOffset);
}

export function EditorInlineEditBar({
  workingDirectory,
  filePath,
  selectedText,
  prefix,
  suffix,
  lineLabel,
  anchorTop,
  onApply,
  onClose,
}: {
  workingDirectory: string;
  filePath: string;
  selectedText: string;
  prefix: string;
  suffix: string;
  lineLabel: string;
  anchorTop?: number;
  onApply: (replacement: string) => void;
  onClose: () => void;
}) {
  const { t: tr } = useI18n();
  const currentModel = useAppStore((s) => s.currentModel);
  const [instruction, setInstruction] = useState("");
  const [generating, setGenerating] = useState(false);
  const [error, setError] = useState("");
  const [proposal, setProposal] = useState<string | null>(null);
  const controllerRef = useRef<AbortController | null>(null);

  const abortInFlight = () => {
    controllerRef.current?.abort();
    controllerRef.current = null;
  };

  useEffect(() => () => abortInFlight(), []);
  useEffect(() => {
    abortInFlight();
    setInstruction("");
    setGenerating(false);
    setError("");
    setProposal(null);
  }, [filePath, selectedText, lineLabel]);

  const handleClose = () => {
    abortInFlight();
    onClose();
  };

  const handleGenerate = async () => {
    const trimmed = instruction.trim();
    if (!trimmed || generating) return;
    abortInFlight();
    const controller = new AbortController();
    controllerRef.current = controller;
    setGenerating(true);
    setError("");
    setProposal(null);
    try {
      const { generateEditorCode } = await import("./editor-inline-completion");
      const result = await generateEditorCode(
        workingDirectory,
        {
          path: filePath,
          prefix,
          suffix,
          selected: selectedText,
          instruction: trimmed,
          mode: "edit",
        },
        controller.signal,
      );
      if (controller.signal.aborted || controllerRef.current !== controller) return;
      setProposal(result.text);
    } catch (err) {
      if (controller.signal.aborted || controllerRef.current !== controller) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (controllerRef.current === controller) {
        controllerRef.current = null;
        setGenerating(false);
      }
    }
  };

  const safeAnchorTop = typeof anchorTop === "number" && Number.isFinite(anchorTop)
    ? Math.max(8, Math.round(anchorTop))
    : undefined;

  return (
    <div
      role="region"
      aria-label={tr("行内 AI 编辑")}
      className="mc-inline-edit-bar"
      style={safeAnchorTop !== undefined ? ({ "--mc-inline-edit-top": `${safeAnchorTop}px` } as CSSProperties) : undefined}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          handleClose();
        } else if ((event.metaKey || event.ctrlKey) && event.key === "Backspace" && proposal !== null && !generating) {
          event.preventDefault();
          event.stopPropagation();
          handleClose();
        } else if ((event.metaKey || event.ctrlKey) && event.key === "Enter" && proposal !== null && !generating) {
          event.preventDefault();
          event.stopPropagation();
          onApply(proposal);
        }
      }}
    >
      <div className="mc-inline-edit-row">
        <span className="mc-inline-edit-tag">
          <Sparkles size={13} />
          <span>{tr("行内 AI 编辑")}</span>
          <span className="mc-inline-edit-lines">{lineLabel}</span>
          {currentModel && <span className="mc-inline-edit-lines" title={currentModel}>{currentModel}</span>}
        </span>
        <input
          type="text"
          autoFocus
          value={instruction}
          onChange={(event) => setInstruction(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229 || event.key === "Process") {
              return;
            }
            if (event.key === "Enter" && !event.metaKey && !event.ctrlKey) {
              event.preventDefault();
              event.stopPropagation();
              void handleGenerate();
            }
          }}
          placeholder={tr("输入改写指令（Enter 生成，Esc 关闭）...")}
          aria-label={tr("行内 AI 编辑")}
          className="mc-inline-edit-input"
        />
        {generating ? (
          <button
            type="button"
            className="mc-inline-edit-btn"
            onClick={() => {
              abortInFlight();
              setGenerating(false);
            }}
          >
            {tr("停止")}
          </button>
        ) : (
          <button
            type="button"
            disabled={!instruction.trim()}
            className="mc-inline-edit-btn mc-inline-edit-btn-primary"
            onClick={() => void handleGenerate()}
          >
            <span>{tr("生成")}</span>
            <span className="mc-inline-edit-kbd" aria-hidden="true">⏎</span>
          </button>
        )}
        <button
          type="button"
          aria-label={tr("放弃")}
          title={`${tr("放弃")} (Esc)`}
          className="mc-icon-button mc-icon-button-compact shrink-0"
          onClick={handleClose}
        >
          <X size={14} />
        </button>
      </div>
      {generating && (
        <div role="status" style={{ color: "var(--text-muted)" }}>{tr("正在生成改写...")}</div>
      )}
      {error && (
        <div role="alert" style={{ color: "var(--state-danger)" }}>{error}</div>
      )}
      {proposal !== null && (
        <div className="flex flex-col gap-2">
          <div className="mc-inline-edit-diff">
            <div className="mc-inline-edit-diff-block mc-inline-edit-diff-del">
              <div className="mc-inline-edit-diff-heading">{tr("改写前")}</div>
              <pre style={{ margin: 0, whiteSpace: "pre-wrap", wordBreak: "break-word", font: "inherit" }}>
                {selectedText}
              </pre>
            </div>
            <div className="mc-inline-edit-diff-block mc-inline-edit-diff-add">
              <div className="mc-inline-edit-diff-heading">{tr("改写后")}</div>
              <pre style={{ margin: 0, whiteSpace: "pre-wrap", wordBreak: "break-word", font: "inherit" }}>
                {proposal}
              </pre>
            </div>
          </div>
          <div className="mc-inline-edit-actions">
            <button
              type="button"
              className="mc-inline-edit-btn"
              onClick={handleClose}
            >
              <span>{tr("放弃")}</span>
              <span className="mc-inline-edit-kbd" aria-hidden="true">⌘⌫</span>
            </button>
            <button
              type="button"
              className="mc-inline-edit-btn"
              onClick={() => void handleGenerate()}
            >
              {tr("重新生成")}
            </button>
            <button
              type="button"
              className="mc-inline-edit-btn mc-inline-edit-btn-primary"
              onClick={() => onApply(proposal)}
            >
              <span>{tr("接受改写")}</span>
              <span className="mc-inline-edit-kbd" aria-hidden="true">⌘⏎</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
