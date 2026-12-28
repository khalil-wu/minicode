// @vitest-environment jsdom
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "../../stores";
import { MarkdownRenderer } from "./MarkdownRenderer";

const openFile = vi.fn();
const revealFolder = vi.fn();
const originalState = useAppStore.getState();
beforeEach(() => {
  openFile.mockClear();
  revealFolder.mockClear();
  useAppStore.setState({ workingDirectory: "C:/projects/demo", openEditorFile: openFile, requestFileTreeReveal: revealFolder });
});
afterEach(() => {
  cleanup();
  useAppStore.setState({ workingDirectory: originalState.workingDirectory,
    openEditorFile: originalState.openEditorFile, requestFileTreeReveal: originalState.requestFileTreeReveal });
});

describe("inline file icon semantics", () => {
  it("renders CJS and MJS as editable code files rather than folders", () => {
    const view = render(<MarkdownRenderer content="新增 [regression.test.cjs](regression.test.cjs)，检查 [runner.mjs](runner.mjs)。" workspaceRoot="C:/projects/demo" />);
    const cjs = view.getByRole("button", { name: "regression.test.cjs" });
    const mjs = view.getByRole("button", { name: "runner.mjs" });
    expect(cjs.getAttribute("data-ext")).toBe("cjs");
    expect(mjs.getAttribute("data-ext")).toBe("mjs");
    expect(cjs.querySelector('svg[data-source-icon="javascript"]')).not.toBeNull();
    expect(mjs.querySelector('svg[data-source-icon="javascript"]')).not.toBeNull();
    expect(view.container.querySelector('[data-kind="folder"]')).toBeNull();
    fireEvent.click(cjs);
    expect(openFile).toHaveBeenCalledWith("regression.test.cjs", undefined, { line: undefined, column: undefined });
    expect(revealFolder).not.toHaveBeenCalled();
  });

  it("keeps bare known Node module references and line targets", () => {
    const view = render(<MarkdownRenderer content="检查 regression.test.cjs 和 runner.mjs:7。" workspaceRoot="C:/projects/demo" knownFilePaths={["regression.test.cjs", "runner.mjs"]} />);
    expect(view.container.querySelector('[data-ext="cjs"]')).not.toBeNull();
    const mjs = view.container.querySelector('[data-ext="mjs"]')!;
    fireEvent.click(mjs);
    expect(openFile).toHaveBeenCalledWith("runner.mjs", undefined, { line: 7, column: undefined });
  });

  it("marks only document images for content-image layout", () => {
    const view = render(<MarkdownRenderer content={'[目录](src/)\n\n![正文](data:image/png;base64,iVBORw0KGgo=)'} workspaceRoot="C:/projects/demo" />);
    expect(view.container.querySelector("img.md-content-image")).not.toBeNull();
    const folder = view.container.querySelector('.md-folder-chip-icon svg[data-source-icon="folder-light-16"]')!;
    expect(folder).not.toBeNull();
    expect(folder.classList.contains("md-content-image")).toBe(false);
    expect(view.container.querySelector(".md-folder-chip-icon img")).toBeNull();
    fireEvent.click(folder);
    expect(revealFolder).toHaveBeenCalledWith("C:/projects/demo/src", "folder");
    expect(openFile).not.toHaveBeenCalled();
  });

  it("keeps a folder in an unknown workspace unavailable", () => {
    const view = render(<MarkdownRenderer content="[目录](src/)" workspaceRoot="" />);
    const folder = view.getByRole("button", { name: "目录" });
    expect(folder.getAttribute("aria-disabled")).toBe("true");
    expect(folder.tabIndex).toBe(-1);
    fireEvent.click(folder);
    fireEvent.keyDown(folder, { key: "Enter" });
    expect(revealFolder).not.toHaveBeenCalled();
  });

  it.each(["src/", "docs/notes.md/", "archive.zip/"])("uses the explicit directory marker for %s regardless of its suffix", (path) => {
    const view = render(<MarkdownRenderer content={`[目录](${path})`} workspaceRoot="C:/projects/demo" />);
    const folder = view.getByRole("button", { name: "目录" });
    expect(folder.getAttribute("data-kind")).toBe("folder");
    expect(folder.querySelector('svg[data-source-icon="folder-light-16"]')).not.toBeNull();
    fireEvent.click(folder);
    expect(revealFolder).toHaveBeenCalledWith(`C:/projects/demo/${path.slice(0, -1)}`, "folder");
    expect(openFile).not.toHaveBeenCalled();
  });

  it("retains the directory marker when resolving a relative document link", () => {
    const view = render(<MarkdownRenderer content="[版本目录](../releases.v2/)" workspaceRoot="C:/projects/demo" documentDirectory="docs" />);
    const folder = view.getByRole("button", { name: "版本目录" });
    expect(folder.getAttribute("data-kind")).toBe("folder");
    fireEvent.click(folder);
    expect(revealFolder).toHaveBeenCalledWith("C:/projects/demo/releases.v2", "folder");
  });
});
