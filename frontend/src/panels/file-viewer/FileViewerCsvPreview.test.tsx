/* @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../i18n", () => ({
  useI18n: () => ({ locale: "en-US" }),
}));

import { FileViewerCsvPreview } from "./FileViewerCsvPreview";

function readColumnValues(colIndex: number): string[] {
  const table = screen.getByRole("table");
  const rows = within(table).getAllByRole("row").slice(1);
  return rows.map((row) => within(row).getAllByRole("cell")[colIndex]?.textContent ?? "");
}

describe("FileViewerCsvPreview", () => {
  afterEach(() => {
    cleanup();
  });

  it("sorts exact decimal and scientific strings numerically across asc/desc/reset", () => {
    const csv = ["label,value", "a,10", "b,2", "c,-3.5", "d,1e2", "e,.5", "f,0", "g,+42"].join("\n");
    render(<FileViewerCsvPreview content={csv} delimiter="," onShowRaw={vi.fn()} />);

    const sortBtn = screen.getByRole("button", { name: "Sort by value" });
    expect(readColumnValues(2)).toEqual(["10", "2", "-3.5", "1e2", ".5", "0", "+42"]);

    fireEvent.click(sortBtn);
    expect(readColumnValues(2)).toEqual(["-3.5", "0", ".5", "2", "10", "+42", "1e2"]);

    fireEvent.click(sortBtn);
    expect(readColumnValues(2)).toEqual(["1e2", "+42", "10", "2", ".5", "0", "-3.5"]);

    fireEvent.click(sortBtn);
    expect(readColumnValues(2)).toEqual(["10", "2", "-3.5", "1e2", ".5", "0", "+42"]);
  });

  it("keeps JS non-decimal radixes, whitespace-only, padded numbers, and Infinity as text when sorting", () => {
    const csv = [
      "kind,raw",
      "dec10,10",
      "hex,0x10",
      "bin,0b10",
      "oct,0o10",
      "dec1,1",
      "pad,\" 10 \"",
      "ws,\"   \"",
      "negInf,-Infinity",
      "neg10,-10",
    ].join("\n");
    render(<FileViewerCsvPreview content={csv} delimiter="," onShowRaw={vi.fn()} />);

    // Whitespace is preserved verbatim in rendered cell text and title attribute.
    expect(readColumnValues(2)).toEqual(["10", "0x10", "0b10", "0o10", "1", " 10 ", "   ", "-Infinity", "-10"]);
    const padCell = screen.getByText(" 10 ", { normalizer: (text) => text });
    expect(padCell.getAttribute("title")).toBe(" 10 ");
    expect(padCell.textContent).toBe(" 10 ");

    const sortBtn = screen.getByRole("button", { name: "Sort by raw" });
    fireEvent.click(sortBtn);
    const asc = readColumnValues(2);
    // "0x10" (hex), "0b10" (bin), "0o10" (oct) must NOT be treated as 16, 2, 8.
    expect(asc.indexOf("0x10")).toBeLessThan(asc.indexOf("1"));
    expect(asc.indexOf("0b10")).toBeLessThan(asc.indexOf("1"));
    expect(asc.indexOf("0o10")).toBeLessThan(asc.indexOf("1"));
    // " 10 " and "   " stay text (not coerced to 10 or 0 between -10 and 1).
    expect(asc.indexOf(" 10 ")).toBeLessThan(asc.indexOf("-10"));
    expect(asc.indexOf("   ")).toBeLessThan(asc.indexOf("-10"));
    // "-Infinity" stays text (not coerced to -Infinity before -10).
    expect(asc.indexOf("-10")).toBeLessThan(asc.indexOf("-Infinity"));
    // True decimal numbers still sort numerically.
    expect(asc.indexOf("-10")).toBeLessThan(asc.indexOf("1"));
    expect(asc.indexOf("1")).toBeLessThan(asc.indexOf("10"));
  });

  it("supports TSV delimiter, filtering, clear button, empty state, and raw toggle", () => {
    const tsv = ["item\tqty", "Apple\t10", "banana\t2", "Cherry\t0x10"].join("\n");
    const onShowRaw = vi.fn();
    render(<FileViewerCsvPreview content={tsv} delimiter={"\t"} onShowRaw={onShowRaw} />);

    expect(screen.getByText("3 / 3 rows · 2 columns")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Sort by qty" }));
    expect(readColumnValues(2)).toEqual(["0x10", "2", "10"]);

    const filterInput = screen.getByRole("textbox", { name: "Filter table rows" });
    fireEvent.change(filterInput, { target: { value: "  ban  " } });
    expect(screen.getByText("1 / 3 rows · 2 columns")).toBeTruthy();
    expect(readColumnValues(1)).toEqual(["banana"]);

    fireEvent.change(filterInput, { target: { value: "zzz" } });
    expect(screen.getByText("No matching rows.")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Clear filter" }));
    expect(screen.getByText("3 / 3 rows · 2 columns")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Raw text" }));
    expect(onShowRaw).toHaveBeenCalledTimes(1);
  });

  it("preserves intermediate all-empty rows, untrimmed headers, and Column N fallback for empty headers", () => {
    const csv = ['"  item  ",,qty', "Apple,a,1", "", "Banana,b,2", ""].join("\n");
    render(<FileViewerCsvPreview content={csv} delimiter="," onShowRaw={vi.fn()} />);

    expect(screen.getByText("3 / 3 rows · 3 columns")).toBeTruthy();
    const itemBtn = screen.getByRole("button", { name: "Sort by item" });
    expect(itemBtn.getAttribute("aria-label")).toBe("Sort by   item  ");
    expect(itemBtn.textContent).toBe("  item  ");
    expect(screen.getByRole("button", { name: "Sort by Column 2" })).toBeTruthy();
    expect(readColumnValues(1)).toEqual(["Apple", "", "Banana"]);
    expect(readColumnValues(3)).toEqual(["1", "", "2"]);
  });

  it("falls back to Column N in the view layer for leading all-empty header rows and keeps whitespace headers verbatim", () => {
    const csv = ["", "name,score", "Bob,10"].join("\n");
    render(<FileViewerCsvPreview content={csv} delimiter="," onShowRaw={vi.fn()} />);

    expect(screen.getByRole("button", { name: "Sort by Column 1" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Sort by Column 2" })).toBeTruthy();
    expect(readColumnValues(1)).toEqual(["name", "Bob"]);
    expect(readColumnValues(2)).toEqual(["score", "10"]);
  });

  it("sorts text using invariant en-US accent-sensitive collation", () => {
    const csv = ["word", "z", "café", "cafe", "f", "ä", "é"].join("\n");
    render(<FileViewerCsvPreview content={csv} delimiter="," onShowRaw={vi.fn()} />);

    fireEvent.click(screen.getByRole("button", { name: "Sort by word" }));
    expect(readColumnValues(1)).toEqual(["ä", "cafe", "café", "é", "f", "z"]);

    fireEvent.click(screen.getByRole("button", { name: "Sort by word" }));
    expect(readColumnValues(1)).toEqual(["z", "f", "é", "café", "cafe", "ä"]);
  });
});
