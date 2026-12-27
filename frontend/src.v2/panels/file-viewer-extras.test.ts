/* @vitest-environment jsdom */
import { describe, expect, it } from "vitest";
import { parseDelimitedRecords, parseDelimitedTable } from "./file-viewer-extras";

describe("parseDelimitedTable / parseDelimitedRecords parity", () => {
  it("preserves intermediate and leading all-empty rows while dropping only trailing all-empty rows", () => {
    const intermediate = "name,score\nBob,10\n\nAlice,25\n\n";
    expect(parseDelimitedRecords(intermediate)).toEqual([
      ["name", "score"],
      ["Bob", "10"],
      ["", ""],
      ["Alice", "25"],
    ]);
    expect(parseDelimitedTable(intermediate)).toEqual({
      headers: ["name", "score"],
      rows: [
        ["Bob", "10"],
        ["", ""],
        ["Alice", "25"],
      ],
    });

    const leading = "\nname,score\nBob,10\n";
    expect(parseDelimitedTable(leading)).toEqual({
      headers: ["Column 1", "Column 2"],
      rows: [
        ["name", "score"],
        ["Bob", "10"],
      ],
    });
  });

  it("preserves non-empty header whitespace verbatim and falls back to Column N only for empty header cells", () => {
    const csv = '"  id  ",,  ,label\n1,a,b,c\n';
    expect(parseDelimitedTable(csv)).toEqual({
      headers: ["  id  ", "Column 2", "  ", "label"],
      rows: [["1", "a", "b", "c"]],
    });
  });

  it("strips UTF-8 BOM, supports TSV, escaped quotes, embedded newlines, and handles empty/blank inputs", () => {
    expect(parseDelimitedTable("")).toEqual({ headers: [], rows: [] });
    expect(parseDelimitedTable("\n\n\r\n")).toEqual({ headers: [], rows: [] });
    expect(parseDelimitedTable('\uFEFFa\tb\n"x\ty"\t"line1\n""line2"""\n', "\t")).toEqual({
      headers: ["a", "b"],
      rows: [["x\ty", 'line1\n"line2"']],
    });
  });
});
