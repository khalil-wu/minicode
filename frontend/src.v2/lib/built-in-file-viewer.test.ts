import { expect, it } from "vitest";
import { hasBuiltInFileViewer } from "./built-in-file-viewer";

it.each(["report.XLSM", "clip.mp4a", "code.py", "model.ipynb", "a.zip", "Dockerfile", "a.tex", "a.txt", "a.svg", "a.csv"])("retains built-in support for %s", name => {
  expect(hasBuiltInFileViewer("/work/" + name)).toBe(true);
});

it.each(["report.mctest", "clip.mov", "a.heic", "file.tiff", "binary.wasm"])("permits viewer selection for %s", name => {
  expect(hasBuiltInFileViewer("/work/" + name)).toBe(false);
});
