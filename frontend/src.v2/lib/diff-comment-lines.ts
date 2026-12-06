import { parseUnifiedDiffLines } from "./unified-diff";
import type { DiffCommentPosition, DiffSide } from "./diff-comments";

export interface DiffLine {
  kind: "context" | "add" | "del" | "hunk" | "meta";
  text: string;
  oldLine?: number;
  newLine?: number;
  lineIndex?: number;
  unifiedIndex?: number;
  oldGap?: number;
  newGap?: number;
  hunkIndex?: number;
}

export interface DiffLineLocation { side: DiffSide; line: number }
export interface DiffLineSelection { start: DiffLineLocation; end: DiffLineLocation }

export function parsePositionedDiff(raw: string): DiffLine[] {
  let oldLine: number | undefined;
  let newLine: number | undefined;
  let lineIndex = 0;
  let hunkIndex = -1;
  return parseUnifiedDiffLines(raw).map(({ kind, text }) => {
    let oldGap: number | undefined;
    let newGap: number | undefined;
    if (kind === "meta") {
      oldLine = undefined;
      newLine = undefined;
    } else if (kind === "hunk") {
      const range = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text);
      oldGap = range ? Number(range[1]) - (oldLine ?? 1) : undefined;
      newGap = range ? Number(range[2]) - (newLine ?? 1) : undefined;
      oldLine = range ? Number(range[1]) : undefined;
      newLine = range ? Number(range[2]) : undefined;
      hunkIndex++;
    }
    const line: DiffLine = {
      kind: kind === "marker" ? "meta" : kind,
      text: kind === "add" || kind === "del" || (kind === "context" && text.startsWith(" ")) ? text.slice(1) : text,
      hunkIndex: hunkIndex >= 0 ? hunkIndex : undefined,
    };
    if (kind === "hunk") Object.assign(line, { oldLine, newLine, oldGap, newGap });
    if (kind === "context" || kind === "add" || kind === "del") line.lineIndex = lineIndex++;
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
}

function diffLineDocumentIndex(lines: readonly DiffLine[], location: DiffLineLocation): number | undefined {
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if ((line.unifiedIndex === undefined && line.lineIndex === undefined)) continue;
    if ((location.side === "left" ? line.oldLine : line.newLine) === location.line) {
      return line.unifiedIndex ?? line.lineIndex ?? i;
    }
  }
  return undefined;
}

export function diffCommentPosition(
  path: string,
  selection: DiffLineSelection,
  lines?: readonly DiffLine[],
): DiffCommentPosition {
  let { start, end } = selection;
  const sameSide = start.side === end.side;
  if (!sameSide && lines && lines.length > 0) {
    const startIdx = diffLineDocumentIndex(lines, start);
    const endIdx = diffLineDocumentIndex(lines, end);
    if (startIdx !== undefined && endIdx !== undefined && startIdx > endIdx) {
      [start, end] = [end, start];
    }
  }
  const first = sameSide ? Math.min(start.line, end.line) : start.line;
  const last = sameSide ? Math.max(start.line, end.line) : end.line;
  return { path, side: end.side, line: last,
    ...(first !== last || !sameSide ? { start_line: first } : {}),
    ...(!sameSide ? { start_side: start.side } : {}),
  };
}

export function diffLineAtPosition(lines: DiffLine[], location: DiffLineLocation): DiffLine | undefined {
  return lines.find(line => (line.unifiedIndex !== undefined || line.lineIndex !== undefined)
    && (location.side === "left" ? line.oldLine : line.newLine) === location.line);
}

/** A saved patch is partial: keep its original selected hunks without inventing omitted context. */
export function diffCommentHunk(raw: string, position: DiffCommentPosition): string | undefined {
  const lines = parsePositionedDiff(raw);
  const first = diffLineAtPosition(lines, { side: position.start_side ?? position.side, line: position.start_line ?? position.line });
  const last = diffLineAtPosition(lines, position);
  if (first?.hunkIndex === undefined || last?.hunkIndex === undefined) return undefined;
  const start = Math.min(first.hunkIndex, last.hunkIndex), end = Math.max(first.hunkIndex, last.hunkIndex);
  let hunk = -1;
  return parseUnifiedDiffLines(raw).flatMap(line => {
    if (line.kind === "hunk") hunk++;
    if (hunk < start || hunk > end || line.kind === "meta") return [];
    return [line.text];
  }).join("\r\n");
}

export function createDiffSelectionMatcher(lines: readonly DiffLine[]) {
  const positions = new Map<string, number>();
  const key = (location: DiffLineLocation) => `${location.side}:${location.line}`;
  for (const line of lines) {
    const index = line.unifiedIndex ?? line.lineIndex;
    if (index === undefined) continue;
    for (const [side, number] of [["left", line.oldLine], ["right", line.newLine]] as const) {
      if (number === undefined) continue;
      const position = `${side}:${number}`;
      if (!positions.has(position)) positions.set(position, index);
    }
  }
  return (selection: DiffLineSelection | null, location: DiffLineLocation): boolean => {
    if (!selection) return false;
    const first = positions.get(key(selection.start));
    const last = positions.get(key(selection.end));
    const current = positions.get(key(location));
    if (first === undefined || last === undefined || current === undefined) return false;
    if (selection.start.side === selection.end.side) return location.side === selection.end.side && location.line >= Math.min(selection.start.line, selection.end.line) && location.line <= Math.max(selection.start.line, selection.end.line);
    return current >= Math.min(first, last) && current <= Math.max(first, last);
  };
}
