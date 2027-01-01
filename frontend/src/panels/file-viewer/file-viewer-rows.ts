import { parsePatch } from "diff";

export interface FileViewerRow { text: string; kind: "context" | "add" | "del"; oldLine?: number; newLine?: number }

/** Expand the selected file's patch against its complete current contents. */
export function fileViewerRows(content: string, patch: string, showChanges: boolean): FileViewerRow[] {
  // Codex 49173 QdZY.r counts every line separator, including a final one.
  const lines = content.split(/\r\n|[\r\n]/);
  if (!showChanges || !patch) return lines.map((text, index) => ({ text, kind: "context", oldLine: index + 1, newLine: index + 1 }));
  // Unified patches describe physical lines. A final newline adds no Git row.
  if (lines.at(-1) === "") lines.pop();
  let hunks;
  try {
    hunks = parsePatch(patch)[0]?.hunks ?? [];
  } catch {
    return lines.map((text, index) => ({ text, kind: "context", oldLine: index + 1, newLine: index + 1 }));
  }
  const rows: FileViewerRow[] = [];
  let current = 1, previous = 1;
  for (const hunk of hunks) {
    const clampedStart = Math.max(1, Math.min(hunk.newStart, lines.length + 1));
    while (current < clampedStart && current <= lines.length) {
      rows.push({ text: lines[current++ - 1] ?? "", kind: "context", oldLine: previous++, newLine: current - 1 });
    }
    if (hunk.newStart > lines.length + 1) {
      // Stale patch starts beyond the shortened current file: avoid fabricating
      // out-of-bounds context rows or attaching markers to non-existent lines.
      break;
    }
    previous = hunk.oldStart;
    current = Math.max(1, hunk.newStart);
    for (const line of hunk.lines) {
      if (line[0] === "-") rows.push({ text: line.slice(1), kind: "del", oldLine: previous++ });
      else if (line[0] === "+") rows.push({ text: line.slice(1), kind: "add", newLine: current++ });
      else if (line[0] === " ") rows.push({ text: line.slice(1), kind: "context", oldLine: previous++, newLine: current++ });
    }
  }
  while (current <= lines.length) {
    rows.push({ text: lines[current++ - 1] ?? "", kind: "context", oldLine: previous++, newLine: current - 1 });
  }
  return rows;
}

export interface FileChangeMarker {
  kind: "addition" | "modification" | "deletion";
  placement: "line" | "before" | "after";
}

export interface FileChangeHunk {
  index: number;
  startLine: number;
  endLine: number;
  kind: FileChangeMarker["kind"];
}

export function extractFileChangeHunks(changes: ReadonlyMap<number, FileChangeMarker[]>): FileChangeHunk[] {
  const lines = Array.from(changes.keys()).sort((a, b) => a - b);
  if (lines.length === 0) return [];
  const hunks: FileChangeHunk[] = [];
  let start = lines[0];
  let end = lines[0];
  let kind = changes.get(lines[0])?.[0]?.kind ?? "modification";

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    const lineKind = changes.get(line)?.[0]?.kind ?? "modification";
    if (line <= end + 1 && lineKind === kind) {
      end = line;
    } else {
      hunks.push({ index: hunks.length, startLine: start, endLine: end, kind });
      start = line;
      end = line;
      kind = lineKind;
    }
  }
  hunks.push({ index: hunks.length, startLine: start, endLine: end, kind });
  return hunks;
}
