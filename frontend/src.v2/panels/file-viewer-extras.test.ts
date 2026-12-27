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
      headers: ["", ""],
      rows: [
        ["name", "score"],
        ["Bob", "10"],
      ],
    });
  });

  it("preserves non-empty header whitespace verbatim and returns empty string for empty header cells", () => {
    const csv = '"  id  ",,  ,label\n1,a,b,c\n';
    expect(parseDelimitedTable(csv)).toEqual({
      headers: ["  id  ", "", "  ", "label"],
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

  it("keeps preview permissive on unterminated quoted fields while rejecting them for layout or strict import mode", () => {
    const damagedCsv = 'a,b\n"unterminated';
    expect(parseDelimitedRecords(damagedCsv)).toEqual([
      ["a", "b"],
      ["unterminated", ""],
    ]);
    expect(parseDelimitedTable(damagedCsv)).toEqual({
      headers: ["a", "b"],
      rows: [["unterminated", ""]],
    });
    expect(parseDelimitedRecords('a,b\n"')).toEqual([["a", "b"]]);
    expect(parseDelimitedRecords('a,"')).toEqual([["a", ""]]);
    expect(parseDelimitedRecords('a\tb\n"unterminated', "\t")).toEqual([
      ["a", "b"],
      ["unterminated", ""],
    ]);

    expect(() => parseDelimitedRecords(damagedCsv, ",", { bom: false, rows: [] })).toThrow("Unterminated quoted field.");
    expect(() => parseDelimitedRecords(damagedCsv, ",", undefined, { strict: true })).toThrow("Unterminated quoted field.");
    expect(() => parseDelimitedRecords('a\tb\n"unterminated', "\t", undefined, { strict: true })).toThrow("Unterminated quoted field.");
  });
});
