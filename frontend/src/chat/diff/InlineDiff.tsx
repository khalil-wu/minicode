import { useI18n } from "../../i18n";
import { memo, useContext, useId, useMemo, useRef } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { ChevronRight } from "../../lib/icons";
import { guessLanguageFromPath, useColorizedLines } from "../../lib/monaco-colorize";
import { extractFilePathFromDiff, parseUnifiedDiffLines, type UnifiedDiffLine } from "../../lib/unified-diff";
import { useTranscriptSearch } from "../TranscriptSearchContext";
import { TranscriptReadingContext, useTranscriptReadingPreference } from "../transcript-reading-state";
import { useDiffPalette } from "../../lib/useDiffPalette";
import { diffPaletteStyle } from "../../lib/diff-palette";
import { buildDiffWordDecorations } from "./diff-word-spans";
import { decorateDiffLineHtml } from "./decorated-diff-syntax";
import { useWordDiffsPreference } from "./word-diff-preference";
import "./InlineDiff.css";
import { DiffRenderScope } from "./DiffRenderScope";
import "./diff-word-spans.css";

type DiffLine = {
  text: string;
  oldLine?: number;
  newLine?: number;
  kind: UnifiedDiffLine["kind"];
  index: number;
  hunkIndex?: number;
  collapsedBefore?: number;
  omittedContext?: number;
};

type DiffFile = { path: string; lines: DiffLine[] };
type DiffPart = { kind: "line"; line: DiffLine } | { kind: "context"; lines: DiffLine[] };
type HunkSeparators = "line-info" | "simple";
const NO_COLORIZED_LINES: DiffLine[] = [];
const INLINE_DIFF_VIRTUALIZE_THRESHOLD = 160;
const INLINE_DIFF_ROW_ESTIMATE_PX = 23;
const hasDiffViewportLayout = (element: HTMLElement | null): boolean => (
  typeof document !== "undefined"
  && (document.documentElement.clientHeight > 0 || (element?.clientHeight ?? 0) > 0)
);
const parsedDiffs = new WeakMap<Map<string, unknown>, Map<string, { patch: string; filePath?: string; files: DiffFile[] }>>();

function parseFiles(patch: string, filePath: string | undefined): DiffFile[] {
  const files: UnifiedDiffLine[][] = [];
  for (const line of parseUnifiedDiffLines(patch)) {
    if (files.length === 0 || (line.kind === "meta" && /^(?:diff --git |Index: )/.test(line.text))) files.push([]);
    files.at(-1)!.push(line);
  }
  return files.map((source, fileIndex) => {
    let oldLine: number | undefined;
    let newLine: number | undefined;
    let hunkIndex = 0;
    let previousAdditionEnd = 0;
    const lines = source.map(({ text, kind }, index): DiffLine => {
      const line: DiffLine = {
        text: kind === "add" || kind === "del" || (kind === "context" && text.startsWith(" ")) ? text.slice(1) : text,
        kind,
        index,
      };
      if (kind === "hunk") {
        line.hunkIndex = hunkIndex++;
        const hunk = text.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,(\d+))? @@/)!;
        const nextOld = Number(hunk[1]);
        const nextNew = Number(hunk[2]);
        const additionCount = Number(hunk[3] ?? 1);
        line.collapsedBefore = Math.max(nextNew - (additionCount === 0 ? 0 : 1) - previousAdditionEnd, 0);
        previousAdditionEnd = nextNew + (additionCount === 0 ? 0 : additionCount - 1);
        const oldGap = nextOld - (oldLine ?? 1);
        const newGap = nextNew - (newLine ?? 1);
        // A hunk can prove a coordinate gap, but it does not supply its bytes.
        // Only carried context below gets an expansion control.
        if (oldGap > 0 && oldGap === newGap) line.omittedContext = oldGap;
        oldLine = nextOld;
        newLine = nextNew;
      }
      if (kind === "context" || kind === "del") {
        line.oldLine = oldLine;
        if (oldLine !== undefined) oldLine++;
      }
      if (kind === "context" || kind === "add") {
        line.newLine = newLine;
        if (newLine !== undefined) newLine++;
      }
      return line;
    });
    return { path: extractFilePathFromDiff(source) || (files.length === 1 && fileIndex === 0 ? filePath || "" : ""), lines };
  });
}

// The reading owner already survives disclosure and virtual-row remounts.
// Replacing a patch replaces its derived lines; releasing the owner releases them.
function ownerDiffFiles(owner: Map<string, unknown>, readingKey: string, patch: string, filePath: string | undefined): DiffFile[] {
  let entries = parsedDiffs.get(owner);
  if (!entries) {
    entries = new Map();
    parsedDiffs.set(owner, entries);
  }
  const previous = entries.get(readingKey);
  if (previous?.patch === patch && previous.filePath === filePath) return previous.files;
  const files = parseFiles(patch, filePath);
  entries.set(readingKey, { patch, filePath, files });
  return files;
}

function foldContext(lines: DiffLine[], contextLines: number | undefined): DiffPart[] {
  if (contextLines == null || contextLines < 0 || !lines.some(line => line.kind === "add" || line.kind === "del")) {
    return lines.map(line => ({ kind: "line", line }));
  }
  const parts: DiffPart[] = [];
  for (let index = 0; index < lines.length;) {
    const line = lines[index];
    if (line.kind !== "context") {
      parts.push({ kind: "line", line });
      index++;
      continue;
    }
    const start = index;
    while (index < lines.length && lines[index].kind === "context") index++;
    const run = lines.slice(start, index);
    const previous = lines[start - 1];
    const next = lines[index];
    const visibleStart = previous && (previous.kind === "add" || previous.kind === "del") ? contextLines : 0;
    const visibleEnd = next && (next.kind === "add" || next.kind === "del") ? contextLines : 0;
    if (run.length <= visibleStart + visibleEnd) {
      parts.push(...run.map((line): DiffPart => ({ kind: "line", line })));
    } else {
      parts.push(...run.slice(0, visibleStart).map((line): DiffPart => ({ kind: "line", line })));
      parts.push({ kind: "context", lines: run.slice(visibleStart, run.length - visibleEnd) });
      parts.push(...run.slice(run.length - visibleEnd).map((line): DiffPart => ({ kind: "line", line })));
    }
  }
  return parts;
}

const DiffRow = memo(function DiffRow({ line, html }: { line: DiffLine; html?: string }) {
  const kind = line.kind === "add" ? "added" : line.kind === "del" ? "removed" : line.kind;
  return <div className={`inline-diff-line inline-diff-line-${kind}`}>
    <span className="inline-diff-number">{line.kind === "del" ? line.oldLine ?? "" : line.newLine ?? line.oldLine ?? ""}</span>
    <span className="inline-diff-marker" aria-hidden="true">{line.kind === "add" ? "+" : line.kind === "del" ? "-" : " "}</span>
    {html ? <span className="inline-diff-text" dangerouslySetInnerHTML={{ __html: html }} /> : <span className="inline-diff-text">{line.text}</span>}
  </div>;
});

function ContextSection({ lines, colorized, readingKey }: { lines: DiffLine[]; colorized: string[] | null; readingKey: string }) {
  const { t: tr } = useI18n();
  const [preference, setExpanded, userToggled] = useTranscriptReadingPreference(readingKey, false);
  const searchActive = useTranscriptSearch();
  const expanded = searchActive || preference;
  const count = lines.length;
  const scrollRef = useRef<HTMLDivElement>(null);
  const virtualize = expanded && !searchActive && lines.length > INLINE_DIFF_VIRTUALIZE_THRESHOLD && hasDiffViewportLayout(scrollRef.current);
  const virtualizer = useVirtualizer({
    count: virtualize ? lines.length : 0,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => INLINE_DIFF_ROW_ESTIMATE_PX,
    overscan: 16,
    initialRect: { width: 800, height: 480 },
  });
  const virtualItems = virtualize ? virtualizer.getVirtualItems() : [];
  return <div className="inline-diff-context-section">
    <button type="button" className="inline-diff-line-marker inline-diff-context-toggle" aria-expanded={expanded}
      aria-label={tr("{v0} {v1} 行未修改内容", { v0: expanded ? tr("收起") : tr("展开"), v1: count })} onClick={() => {
        userToggled.current = true;
        setExpanded(value => !value);
      }}>
      <ChevronRight size={14} className="mc-process-disclosure" data-expanded={expanded} aria-hidden="true" />
      <span>{count.toLocaleString()} {tr("行未修改")}</span>
    </button>
    {expanded && (virtualize ? (
      <div ref={scrollRef} className="inline-diff-virtual-scroller" data-virtualized="true" style={{ maxHeight: "55vh", overflowY: "auto" }}>
        <div style={{ height: virtualizer.getTotalSize(), position: "relative", width: "100%" }}>
          {virtualItems.map(virtualRow => {
            const line = lines[virtualRow.index];
            return (
              <div key={line.index} data-index={virtualRow.index} ref={virtualizer.measureElement}
                style={{ position: "absolute", top: 0, left: 0, width: "100%", transform: `translateY(${virtualRow.start}px)` }}>
                <DiffRow line={line} html={colorized?.[line.index]} />
              </div>
            );
          })}
        </div>
      </div>
    ) : lines.map(line => <DiffRow key={line.index} line={line} html={colorized?.[line.index]} />))}
  </div>;
}

function FileDiff({ file, contextLines, hunkSeparators, readingKey }: { file: DiffFile; contextLines?: number; hunkSeparators: HunkSeparators; readingKey: string }) {
  const { t: tr } = useI18n();
  const searchActive = useTranscriptSearch();
  const [wordDiffsEnabled] = useWordDiffsPreference();
  const changedLineCount = useMemo(() => file.lines.filter(line => line.kind === "add" || line.kind === "del").length, [file.lines]);
  const language = guessLanguageFromPath(file.path);
  const colorized = useColorizedLines(changedLineCount > 2000 ? NO_COLORIZED_LINES : file.lines, language);
  const decorated = useMemo(() => {
    const { spansByLine } = buildDiffWordDecorations(file.lines, { wordDiffsEnabled, changedLineCount, forcePlainText: colorized === null && language !== "plaintext" });
    return file.lines.map((line, index) => decorateDiffLineHtml(line.text, colorized?.[index], spansByLine[index]));
  }, [file.lines, changedLineCount, colorized, language, wordDiffsEnabled]);
  const parts = useMemo(() => foldContext(file.lines, hunkSeparators === "simple" ? undefined : contextLines), [file.lines, contextLines, hunkSeparators]);
  const renderableParts = useMemo(() => parts.filter(part => {
    if (part.kind === "context") return true;
    const line = part.line;
    if (line.kind === "meta") return false;
    if (line.kind === "hunk") {
      return hunkSeparators === "simple"
        ? Boolean(line.hunkIndex! > 0 && line.collapsedBefore! > 0)
        : Boolean(line.omittedContext);
    }
    return true;
  }), [parts, hunkSeparators]);
  const renderPart = (part: DiffPart) => {
    if (part.kind === "context") {
      const first = part.lines[0];
      return <ContextSection key={`context:${first.index}`} lines={part.lines} colorized={decorated}
        readingKey={`${readingKey}:context:${first.oldLine ?? first.index}:${first.newLine ?? first.index}:${part.lines.length}`} />;
    }
    const line = part.line;
    if (line.kind === "hunk") {
      if (hunkSeparators === "simple") return line.hunkIndex! > 0 && line.collapsedBefore! > 0
        ? <div key={line.index} className="inline-diff-hunk-separator" aria-hidden="true" /> : null;
      return line.omittedContext ? <div key={line.index} className="inline-diff-context-gap">{line.omittedContext.toLocaleString()} {tr("行未修改")}</div> : null;
    }
    return <DiffRow key={line.index} line={line} html={decorated[line.index]} />;
  };
  const scrollRef = useRef<HTMLDivElement>(null);
  const virtualize = !searchActive && renderableParts.length > INLINE_DIFF_VIRTUALIZE_THRESHOLD && hasDiffViewportLayout(scrollRef.current);
  const virtualizer = useVirtualizer({
    count: virtualize ? renderableParts.length : 0,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => INLINE_DIFF_ROW_ESTIMATE_PX,
    overscan: 20,
    initialRect: { width: 800, height: 600 },
  });
  const virtualItems = virtualize ? virtualizer.getVirtualItems() : [];
  return <div className="inline-diff-file" data-file-path={file.path} data-hunk-separators={hunkSeparators} data-virtualized={virtualize ? "true" : undefined}>
    {virtualize ? (
      <div ref={scrollRef} className="inline-diff-virtual-scroller" style={{ maxHeight: "65vh", overflowY: "auto" }}>
        <div style={{ height: virtualizer.getTotalSize(), position: "relative", width: "100%" }}>
          {virtualItems.map(virtualRow => (
            <div key={virtualRow.key} data-index={virtualRow.index} ref={virtualizer.measureElement}
              style={{ position: "absolute", top: 0, left: 0, width: "100%", transform: `translateY(${virtualRow.start}px)` }}>
              {renderPart(renderableParts[virtualRow.index])}
            </div>
          ))}
        </div>
      </div>
    ) : renderableParts.map(renderPart)}
  </div>;
}

function CollapsibleFileDiff({ file, contextLines, hunkSeparators, readingKey }: { file: DiffFile; contextLines?: number; hunkSeparators: HunkSeparators; readingKey: string }) {
  const { t: tr } = useI18n();
  const bodyId = useId();
  const [preference, setExpanded, userToggled] = useTranscriptReadingPreference(`${readingKey}:expanded`, true);
  const expanded = useTranscriptSearch() || preference;
  return <div className="inline-diff-file-section">
    <button type="button" className="inline-diff-file-title" aria-expanded={expanded} aria-controls={bodyId}
      onClick={() => { userToggled.current = true; setExpanded(value => !value); }}>
      <ChevronRight size={14} className="mc-process-disclosure" data-expanded={expanded} aria-hidden="true" />
      <span>{tr("文件：")}{file.path}</span>
    </button>
    {expanded && <div id={bodyId}><FileDiff file={file} contextLines={contextLines} hunkSeparators={hunkSeparators} readingKey={readingKey} /></div>}
  </div>;
}

export function InlineDiff({ patch, contextLines, hunkSeparators = "line-info", filePath, readingKey = "inline-diff" }: { patch: string; contextLines?: number; hunkSeparators?: HunkSeparators; filePath?: string; readingKey?: string }) {
  const { t: tr } = useI18n();
  const transcriptReading = useContext(TranscriptReadingContext);
  const localReading = useMemo(() => new Map<string, unknown>(), [readingKey]);
  const readingOwner = transcriptReading ?? localReading;
  const { palette, variant } = useDiffPalette();
  const files = useMemo(() => ownerDiffFiles(readingOwner, readingKey, patch, filePath), [readingOwner, readingKey, patch, filePath]);
  return <TranscriptReadingContext.Provider value={readingOwner}>
  <div className="inline-diff" data-diff-palette={palette ? "textmate" : "native"} style={diffPaletteStyle(palette, variant)} role="region" aria-label={tr("文件修改差异")}>
    <DiffRenderScope>
    {files.map((file, index) => {
      const fileReadingKey = `${readingKey}:file:${index}:${file.path}`;
      return files.length > 1 && file.path
        ? <CollapsibleFileDiff key={fileReadingKey} file={file} contextLines={contextLines} hunkSeparators={hunkSeparators} readingKey={fileReadingKey} />
        : <FileDiff key={fileReadingKey} file={file} contextLines={contextLines} hunkSeparators={hunkSeparators} readingKey={fileReadingKey} />;
    })}
    </DiffRenderScope>
  </div></TranscriptReadingContext.Provider>;
}
