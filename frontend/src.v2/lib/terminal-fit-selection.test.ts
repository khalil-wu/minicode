import { afterEach, describe, expect, it, vi } from "vitest";
import type { IBufferLine, IMarker } from "@xterm/xterm";
import { fitTerminalPreservingSelection, type TerminalForSelectionFit } from "./terminal-fit-selection";
import { decodeFileUri, extractDroppedFilePaths, formatDroppedPathsForShell, quoteShellPath } from "./terminal-drop-paths";

type Cell = { text: string; width: number };
type Line = { cells: Cell[]; wrapped: boolean };
type Range = { start: { x: number; y: number }; end: { x: number; y: number } };
const line = (text: string, wrapped = false): Line => ({ cells: Array.from(text, text => ({ text, width: 1 })), wrapped });

const fixture = (cols: number, lines: Line[], range: Range) => {
  let selection: Range | undefined = range;
  let activeLines = lines;
  let alternateText: string | undefined;
  const markers: Array<IMarker> = [];
  const text = () => {
    if (!selection) return "";
    if (alternateText !== undefined) return alternateText;
    let result = "";
    for (let row = selection.start.y; row <= selection.end.y; row += 1) {
      const current = activeLines[row];
      if (!current) continue;
      const start = row === selection.start.y ? selection.start.x : 0;
      const end = row === selection.end.y ? selection.end.x : term.cols;
      let part = current.cells.slice(start, end).filter(cell => cell.width > 0).map(cell => cell.text || " ").join("");
      if (row < selection.end.y) part = part.trimEnd();
      result += part;
      if (row < selection.end.y && !activeLines[row + 1]?.wrapped) result += "\n";
    }
    return result;
  };
  const clear = vi.fn(() => { selection = undefined; alternateText = undefined; });
  const select = vi.fn((column: number, row: number, length: number) => {
    const end = column + length - 1;
    selection = { start: { x: column, y: row }, end: { x: end % term.cols + 1, y: row + Math.floor(end / term.cols) } };
  });
  const term: TerminalForSelectionFit = {
    cols,
    getSelectionPosition: () => selection,
    getSelection: text,
    select,
    clearSelection: clear,
    registerMarker: offset => {
      const marker = { id: markers.length, line: offset, isDisposed: false, dispose: vi.fn(function (this: IMarker) { this.isDisposed = true; }) } as unknown as IMarker;
      markers.push(marker);
      return marker;
    },
    buffer: { active: {
      baseY: 0, cursorY: 0,
      getLine: row => {
        const source = activeLines[row];
        if (!source) return undefined;
        return { isWrapped: source.wrapped, getCell: column => {
          const cell = source.cells[column] ?? { text: "", width: 1 };
          return { getCode: () => cell.text.codePointAt(0) ?? 0, getWidth: () => cell.width };
        } } as unknown as IBufferLine;
      },
    } },
  };
  return {
    term, markers, select, clear,
    rectangularText: (text: string) => { alternateText = text; },
    resize: (cols: number, lines: Line[], shift = 0) => {
      term.cols = cols;
      activeLines = lines;
      selection = undefined;
      alternateText = undefined;
      for (const marker of markers) marker.line += shift;
    },
  };
};

describe("terminal fit selection", () => {
  it("restores the same text across native wrapped-line reflow", () => {
    const value = fixture(8, [line("abcdefgh"), line("ijk", true)], { start: { x: 2, y: 0 }, end: { x: 2, y: 1 } });
    expect(value.term.getSelection?.()).toBe("cdefghij");
    fitTerminalPreservingSelection(value.term, { fit: () => value.resize(5, [line("abcde"), line("fghij", true), line("k", true)]) });
    expect(value.term.getSelection?.()).toBe("cdefghij");
    expect(value.term.getSelectionPosition()).toEqual({ start: { x: 2, y: 0 }, end: { x: 5, y: 1 } });
    expect(value.markers).toHaveLength(2);
    expect(value.markers.every(marker => marker.isDisposed)).toBe(true);
  });

  it("does not count the empty wrap padding before a wide character", () => {
    const before = [line("abcd"), { cells: [{ text: "界", width: 2 }, { text: "", width: 0 }, ...line("efg").cells], wrapped: true }];
    const after = [{ cells: [...line("abcd").cells, { text: "界", width: 2 }, { text: "", width: 0 }], wrapped: false }, line("efg", true)];
    const value = fixture(5, before, { start: { x: 1, y: 0 }, end: { x: 4, y: 1 } });
    expect(value.term.getSelection?.()).toBe("bcd界ef");
    fitTerminalPreservingSelection(value.term, { fit: () => value.resize(6, after) });
    expect(value.term.getSelection?.()).toBe("bcd界ef");
    expect(value.select).toHaveBeenCalledWith(1, 0, 7);
  });

  it("follows public marker positions when buffer rows before the selection are trimmed", () => {
    const value = fixture(8, [line("old"), line("KEEP")], { start: { x: 1, y: 1 }, end: { x: 4, y: 1 } });
    fitTerminalPreservingSelection(value.term, { fit: () => value.resize(8, [line("KEEP")], -1) });
    expect(value.select).toHaveBeenCalledWith(1, 0, 3);
    expect(value.term.getSelection?.()).toBe("EEP");
  });

  it("does not replace a rectangular selection with different normal-range text", () => {
    const lines = [line("abcd"), line("efgh")];
    const value = fixture(4, lines, { start: { x: 1, y: 0 }, end: { x: 3, y: 1 } });
    value.rectangularText("bc\nfg");
    fitTerminalPreservingSelection(value.term, { fit: () => value.resize(4, lines) });
    expect(value.clear).toHaveBeenCalledOnce();
    expect(value.term.getSelection?.()).toBe("");
  });

  it("keeps intact selections and always disposes temporary markers after a failed fit", () => {
    const value = fixture(8, [line("KEEP")], { start: { x: 0, y: 0 }, end: { x: 4, y: 0 } });
    fitTerminalPreservingSelection(value.term, { fit: () => {} });
    expect(value.select).not.toHaveBeenCalled();
    expect(value.term.getSelection?.()).toBe("KEEP");
    expect(() => fitTerminalPreservingSelection(value.term, { fit: () => { throw new Error("native fit failed"); } })).toThrow("native fit failed");
    expect(value.markers.every(marker => marker.isDisposed)).toBe(true);
  });
});

describe("W7FE4-02: terminal-drop-paths Electron webUtils, UNC URI, tilde & Windows quoting", () => {
  afterEach(() => {
    delete (globalThis as { window?: { __MINICODE_RUNTIME__?: unknown } }).window;
  });

  it("prioritizes Electron webUtils.getPathForFile over removed File.path", () => {
    const file = new File(["abc"], "report.txt", { type: "text/plain" });
    const getPathForFile = vi.fn(() => "/Users/dev/project/report.txt");
    (globalThis as unknown as { window: { __MINICODE_RUNTIME__: unknown } }).window = {
      __MINICODE_RUNTIME__: {
        desktop: { webUtils: { getPathForFile }, platformInfo: { isDesktop: true, platform: "darwin", arch: "arm64" } },
      },
    };
    const paths = extractDroppedFilePaths({ files: [file] });
    expect(getPathForFile).toHaveBeenCalledWith(file);
    expect(paths).toEqual(["/Users/dev/project/report.txt"]);
  });

  it("decodes UNC file:// URIs and Windows drive URIs accurately", () => {
    expect(decodeFileUri("file://fileserver/team%20share/specs/a%20b.md")).toBe("\\\\fileserver\\team share\\specs\\a b.md");
    expect(decodeFileUri("file:///C:/Users/dev/my%20file.txt")).toBe("C:/Users/dev/my file.txt");
    expect(decodeFileUri("file://localhost/tmp/test.txt")).toBe("/tmp/test.txt");
  });

  it("quotes leading tilde paths in POSIX and handles PowerShell/cmd quoting on Windows", () => {
    expect(quoteShellPath("~/secret.env", { platform: "darwin" })).toBe("'~/secret.env'");
    expect(quoteShellPath("~alice/notes.md", { platform: "linux" })).toBe("'~alice/notes.md'");
    expect(quoteShellPath("dir/a'b.txt", { platform: "darwin" })).toBe("'dir/a'\\''b.txt'");
    expect(quoteShellPath("C:\\My Docs\\it's.txt", { platform: "win32", shell: "powershell" })).toBe("'C:\\My Docs\\it''s.txt'");
    expect(quoteShellPath("C:\\My Docs\\a\"b.txt", { platform: "win32", shell: "cmd" })).toBe('"C:\\My Docs\\a""b.txt"');
    expect(formatDroppedPathsForShell(["/repo/src/app.ts", "/repo/~tilde"], "/repo", { platform: "darwin" })).toBe("src/app.ts '~tilde'");
  });
});
