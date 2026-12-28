import type { IBufferLine, IMarker } from "@xterm/xterm";

type Position = { x: number; y: number };
type SelectionBuffer = {
  baseY: number;
  cursorY?: number;
  getLine?: (line: number) => IBufferLine | undefined;
};

export type TerminalForSelectionFit = {
  cols: number;
  getSelectionPosition: () => { start: Position; end: Position } | undefined;
  getSelection?: () => string;
  select: (column: number, row: number, length: number) => void;
  clearSelection?: () => void;
  registerMarker?: (cursorYOffset: number) => IMarker | undefined;
  buffer: { active: SelectionBuffer };
};

// Match xterm's reflow treatment of the empty cell before a wide character.
// It is padding at a wrap boundary, rather than a selected character.
const wrappedLength = (buffer: SelectionBuffer, row: number, cols: number) => {
  const last = buffer.getLine?.(row)?.getCell(cols - 1);
  const first = buffer.getLine?.(row + 1)?.getCell(0);
  return last?.getCode() === 0 && last.getWidth() === 1 && first?.getWidth() === 2 ? cols - 1 : cols;
};

const anchorPosition = (term: TerminalForSelectionFit, position: Position) => {
  const buffer = term.buffer.active;
  if (!buffer.getLine || buffer.cursorY === undefined || !term.registerMarker) return undefined;
  let row = position.y;
  let offset = position.x;
  while (row > 0 && buffer.getLine(row)?.isWrapped) {
    offset += wrappedLength(buffer, row - 1, term.cols);
    row -= 1;
  }
  const marker = term.registerMarker(row - buffer.baseY - buffer.cursorY);
  return marker ? { marker, offset } : undefined;
};

const resolvePosition = (
  term: TerminalForSelectionFit,
  anchor: ReturnType<typeof anchorPosition>,
  fallback: Position,
): Position | undefined => {
  if (!anchor) return fallback;
  if (anchor.marker.isDisposed) return undefined;
  const buffer = term.buffer.active;
  let row = anchor.marker.line;
  let offset = anchor.offset;
  while (buffer.getLine?.(row)) {
    const wrapped = buffer.getLine(row + 1)?.isWrapped;
    const length = wrapped ? wrappedLength(buffer, row, term.cols) : term.cols;
    if (offset <= length) return { x: offset, y: row };
    if (!wrapped) return undefined;
    offset -= length;
    row += 1;
  }
  return undefined;
};

export const fitTerminalPreservingSelection = (term: TerminalForSelectionFit, fit: { fit: () => void }) => {
  const selection = term.getSelectionPosition();
  const text = selection ? term.getSelection?.() : undefined;
  if (!selection || !text) {
    fit.fit();
    return;
  }
  const start = { ...selection.start };
  const end = { ...selection.end };
  const startAnchor = anchorPosition(term, start);
  const endAnchor = anchorPosition(term, end);
  try {
    fit.fit();
    if (term.getSelection?.() === text) return;
    // xterm 6 clears selections on vertical resize. Its public markers follow
    // buffer trim/reflow, so restore the existing range after fitting the grid.
    const nextStart = resolvePosition(term, startAnchor, start);
    const nextEnd = resolvePosition(term, endAnchor, end);
    if (!nextStart || !nextEnd) return;
    const length = (nextEnd.y - nextStart.y) * term.cols + nextEnd.x - nextStart.x;
    if (!Number.isSafeInteger(length) || length <= 0) return;
    term.select(nextStart.x, nextStart.y, length);
    // Public select represents a normal range. Never turn a rectangular or
    // trimmed selection into a different piece of terminal output.
    if (term.getSelection?.() !== text) term.clearSelection?.();
  } finally {
    startAnchor?.marker.dispose();
    endAnchor?.marker.dispose();
  }
};
