import { describe, expect, it } from "vitest";
import { fileSupportsComparison } from "./file-comparison";

describe("Files comparison format selection", () => {
  it.each(["notes.TXT", "README.md", "notes.mdown", "component.component.ts", "page.blade.php", "Gemfile", "Makefile", "DOCKERFILE", ".env", ".md", "src/style.LESS", "C:\\src\\main.py", "thesis.xtx", "widget.tsrx"])(
    "keeps a comparison for the supported text file %s", path => expect(fileSupportsComparison(path)).toBe(true),
  );
  it.each(["photo.PNG", "report.pdf", "archive.zip", "main.WASM", "unknown.bytes", "README", "GEMFILE", ".txt", ".mdown"])(
    "uses current content for the unsupported format %s", path => expect(fileSupportsComparison(path)).toBe(false),
  );
});
