export type MergeConflictChoice = "current" | "incoming" | "both";

export interface MergeConflictBlock {
  startLine: number;
  baseMarkerLine?: number;
  separatorLine: number;
  endLine: number;
  currentLabel: string;
  incomingLabel: string;
  currentText: string;
  incomingText: string;
  baseText?: string;
}

const CURRENT_START_RE = /^<<<<<<<(?:\s+(.*))?$/;
const BASE_MARKER_RE = /^\|\|\|\|\|\|\|(?:\s+(.*))?$/;
const SEPARATOR_RE = /^=======$/;
const INCOMING_END_RE = /^>>>>>>>(?:\s+(.*))?$/;

function stripTrailingCr(line: string): string {
  return line.endsWith("\r") ? line.slice(0, -1) : line;
}

export function parseMergeConflicts(content: string): MergeConflictBlock[] {
  if (!content.includes("<<<<<<<")) return [];
  const rawLines = content.split("\n");
  const blocks: MergeConflictBlock[] = [];

  let startLine = -1;
  let currentLabel = "";
  let baseMarkerLine: number | undefined;
  let separatorLine = -1;

  for (let i = 0; i < rawLines.length; i++) {
    const lineNo = i + 1;
    const clean = stripTrailingCr(rawLines[i]);

    const startMatch = CURRENT_START_RE.exec(clean);
    if (startMatch) {
      startLine = lineNo;
      currentLabel = (startMatch[1] ?? "").trim();
      baseMarkerLine = undefined;
      separatorLine = -1;
      continue;
    }

    if (startLine < 0) continue;

    if (separatorLine < 0 && baseMarkerLine === undefined && BASE_MARKER_RE.test(clean)) {
      baseMarkerLine = lineNo;
      continue;
    }

    if (separatorLine < 0 && SEPARATOR_RE.test(clean)) {
      separatorLine = lineNo;
      continue;
    }

    const endMatch = INCOMING_END_RE.exec(clean);
    if (endMatch && separatorLine > 0) {
      const incomingLabel = (endMatch[1] ?? "").trim();
      const currentEnd = baseMarkerLine !== undefined ? baseMarkerLine - 1 : separatorLine - 1;
      const currentText = rawLines
        .slice(startLine, currentEnd)
        .map(stripTrailingCr)
        .join("\n");
      const baseText = baseMarkerLine !== undefined
        ? rawLines.slice(baseMarkerLine, separatorLine - 1).map(stripTrailingCr).join("\n")
        : undefined;
      const incomingText = rawLines
        .slice(separatorLine, lineNo - 1)
        .map(stripTrailingCr)
        .join("\n");

      blocks.push({
        startLine,
        ...(baseMarkerLine !== undefined ? { baseMarkerLine } : {}),
        separatorLine,
        endLine: lineNo,
        currentLabel,
        incomingLabel,
        currentText,
        incomingText,
        ...(baseText !== undefined ? { baseText } : {}),
      });

      startLine = -1;
      currentLabel = "";
      baseMarkerLine = undefined;
      separatorLine = -1;
    }
  }

  return blocks;
}

export function resolveMergeConflictText(
  block: MergeConflictBlock,
  choice: MergeConflictChoice,
): string {
  if (choice === "current") return block.currentText;
  if (choice === "incoming") return block.incomingText;
  if (block.currentText && block.incomingText) {
    return `${block.currentText}\n${block.incomingText}`;
  }
  return block.currentText || block.incomingText;
}

export function applyConflictResolution(
  content: string,
  block: MergeConflictBlock,
  choice: MergeConflictChoice,
): string {
  const lines = content.split("\n");
  const eol = lines[block.startLine - 1]?.endsWith("\r") ? "\r\n" : "\n";
  const resolved = resolveMergeConflictText(block, choice);
  const replacementLines = resolved.length === 0
    ? []
    : resolved.split(/\r?\n/).map((line, index, arr) => {
      if (eol === "\r\n" && (index < arr.length - 1 || lines[block.endLine - 1]?.endsWith("\r"))) {
        return `${line}\r`;
      }
      return line;
    });
  lines.splice(block.startLine - 1, block.endLine - block.startLine + 1, ...replacementLines);
  return lines.join("\n");
}

export function resolveAllMergeConflicts(
  content: string,
  choice: MergeConflictChoice,
): string {
  const blocks = parseMergeConflicts(content);
  let next = content;
  for (let i = blocks.length - 1; i >= 0; i--) {
    next = applyConflictResolution(next, blocks[i], choice);
  }
  return next;
}

export function mergeConflictMonacoEdit(
  content: string,
  block: MergeConflictBlock,
  choice: MergeConflictChoice,
): {
  range: { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number };
  text: string;
} {
  const lines = content.split("\n");
  const resolved = resolveMergeConflictText(block, choice);
  if (resolved.length === 0 && block.endLine < lines.length) {
    return {
      range: {
        startLineNumber: block.startLine,
        startColumn: 1,
        endLineNumber: block.endLine + 1,
        endColumn: 1,
      },
      text: "",
    };
  }
  const endRaw = stripTrailingCr(lines[block.endLine - 1] ?? "");
  return {
    range: {
      startLineNumber: block.startLine,
      startColumn: 1,
      endLineNumber: block.endLine,
      endColumn: endRaw.length + 1,
    },
    text: resolved,
  };
}
