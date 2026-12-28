// @vitest-environment jsdom
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "../../stores";
import { MarkdownRenderer } from "./MarkdownRenderer";

const { previewFile } = vi.hoisted(() => ({ previewFile: vi.fn() }));
vi.mock("../open-attachment-preview", () => ({
  openWorkspaceFilePreview: previewFile,
  openLocalFilePreview: vi.fn(),
}));

const originalState = useAppStore.getState();
const openFile = vi.fn();
const root = "C:/projects/demo";
const path = "pelican-bicycle-3d.html";

beforeEach(() => {
  openFile.mockClear();
  previewFile.mockClear();
  useAppStore.setState({ workingDirectory: root, openEditorFile: openFile });
});
afterEach(() => {
  window.getSelection()?.removeAllRanges();
  cleanup();
  useAppStore.setState({ workingDirectory: originalState.workingDirectory, openEditorFile: originalState.openEditorFile });
});

describe("Markdown file reference projection", () => {
  it("keeps unknown child-workspace references readable without borrowing the active parent workspace", () => {
    const view = render(<MarkdownRenderer content="查看 [源文件](src/app.ts) 和 [记录](report.pdf)。" workspaceRoot="" conversationId="parent-owner" />);
    for (const label of ["源文件", "记录"]) {
      const chip = view.getByRole("button", { name: label });
      expect(chip.getAttribute("aria-disabled")).toBe("true");
      expect(chip.tabIndex).toBe(-1);
      expect(chip.hasAttribute("disabled")).toBe(false);
      fireEvent.click(chip);
      fireEvent.keyDown(chip, { key: "Enter" });
      fireEvent.keyDown(chip, { key: " " });
      fireEvent.keyUp(chip, { key: " " });
    }
    expect(openFile).not.toHaveBeenCalled();
    expect(previewFile).not.toHaveBeenCalled();
  });
  const locations = [
    { suffix: ":13", line: 13, column: undefined },
    { suffix: ":13:4", line: 13, column: 4 },
    { suffix: ":13-14", line: 13, column: undefined, endLine: 14 },
    { suffix: ":13–14", line: 13, column: undefined, endLine: 14 },
    { suffix: ":13—14", line: 13, column: undefined },
    { suffix: "#L13-L14", line: 13, column: undefined, endLine: 14 },
    { suffix: "#L13-14", line: 13, column: undefined },
  ];

  describe.each(["link", "code", "bare"] as const)("%s references", (format) => {
    it.each(locations)("preserves the reference presentation and opens the start location for $suffix", ({ suffix, line, column, endLine }) => {
      const label = `${path}${suffix}`;
      const content = format === "link" ? `[${label}](${label})` : format === "code" ? `\`${label}\`` : `检查 ${label}。`;
      const view = render(<MarkdownRenderer content={content} workspaceRoot={root} knownFilePaths={[path]} />);
      const chip = view.getByRole("button", { name: label });
      expect(chip.getAttribute("data-presentation")).toBe(format === "code" ? "code" : "link");
      expect(chip.querySelector(format === "code"
        ? 'svg.md-file-link-icon[data-file-kind="code"]'
        : 'svg.md-file-link-icon[data-source-icon="html"]')).not.toBeNull();
      expect(chip.getAttribute("data-ext")).toBe("html");
      expect(chip.querySelector(".md-file-chip-name")?.textContent).toBe(path);
      expect(chip.querySelector(".md-file-chip-meta")?.textContent).toBe(suffix);
      if (format !== "code") expect(chip.querySelector(".md-file-chip-label")?.textContent).toBe(label);
      expect(view.container.querySelector('[data-kind="folder"]')).toBeNull();
      fireEvent.click(chip);
      // Linked and code references keep the parsed range so the editor can select it.
      expect(openFile).toHaveBeenCalledWith(path, undefined, { line, column, endLine: format === "bare" ? undefined : endLine });
    });
  });

  it.each(locations)("retains a basename href ending in $suffix when its label is descriptive", ({ suffix, line, column, endLine }) => {
    const view = render(<MarkdownRenderer content={`[检查控制条](${path}${suffix})`} workspaceRoot={root} />);
    fireEvent.click(view.getByRole("button", { name: "检查控制条" }));
    expect(openFile).toHaveBeenCalledWith(path, undefined, { line, column, endLine });
  });

  it("renders every file location in the reported table with the same chip semantics", () => {
    const view = render(<MarkdownRenderer content={[
      "| 问题 | 位置 |",
      "| --- | --- |",
      "| 旧监听 API | `pelican-bicycle.html:311`、`qinshihuang-polarbear.html:286` |",
      "| 控制条 | [pelican-bicycle-3d.html:13–14](pelican-bicycle-3d.html:13–14) |",
      "| 滚轮单位 | `pelican-bicycle-3d.html:108` |",
      "| 项目说明 | `项目内容概览.md:117` |",
    ].join("\n")} workspaceRoot={root} knownFilePaths={[
      "pelican-bicycle.html", "qinshihuang-polarbear.html", path, "项目内容概览.md",
    ]} />);
    expect(view.container.querySelectorAll("td .md-file-chip")).toHaveLength(5);
    expect(view.container.querySelectorAll("td svg.md-file-link-icon")).toHaveLength(5);
    expect(view.container.querySelectorAll('td .md-file-link-icon[data-file-kind="code"]')).toHaveLength(3);
    expect(view.container.querySelectorAll('td .md-file-link-icon[data-source-icon="html"]')).toHaveLength(1);
    expect(view.container.querySelectorAll('td .md-file-link-icon[data-file-kind="document"]')).toHaveLength(1);
    expect(view.container.querySelectorAll("td .md-file-code-reference")).toHaveLength(4);
    expect(view.container.querySelector("td a.md-text-link")).toBeNull();
  });

  it.each([
    ["report.pdf", "pdf"], ["report.docx", "artifactDocument"], ["metrics.csv", "spreadsheet"], ["diagram.svg", "image"],
  ])("gives a known bare %s the same preview as a Markdown link", (file, kind) => {
    const view = render(<MarkdownRenderer content={`查看 ${file}.`} workspaceRoot={root} conversationId="owner" knownFilePaths={[file]} />);
    const chip = view.getByRole("button", { name: file });
    expect(chip.querySelector(`svg.md-file-link-icon[data-source-icon="${kind}"]`)).not.toBeNull();
    fireEvent.click(chip);
    expect(previewFile).toHaveBeenCalledWith({ path: file, name: file, workspaceRoot: root, conversationId: "owner" });
    expect(openFile).not.toHaveBeenCalled();
  });

  it("uses the HTML type icon and editor action for HTM files", () => {
    const view = render(<MarkdownRenderer content="[页面](index.htm:9–10)" workspaceRoot={root} />);
    const chip = view.getByRole("button", { name: "页面" });
    expect(chip.getAttribute("data-ext")).toBe("htm");
    expect(chip.querySelector('svg.md-file-link-icon[data-source-icon="html"]')).not.toBeNull();
    fireEvent.click(chip);
    expect(openFile).toHaveBeenCalledWith("index.htm", undefined, { line: 9, column: undefined, endLine: 10 });
  });

  it.each(["`页面`", "**页面**"])("keeps a Windows destination containing spaces behind the formatted label %s", (label) => {
    const view = render(<MarkdownRenderer content={`[${label}](C:\\projects\\demo\\my page.html:13–14)`} workspaceRoot={root} />);
    const chip = view.getByRole("button", { name: "页面" });
    expect(chip.querySelector('svg.md-file-link-icon[data-source-icon="html"]')).not.toBeNull();
    fireEvent.click(chip);
    expect(openFile).toHaveBeenCalledWith("C:/projects/demo/my page.html", undefined, { line: 13, column: undefined });
  });

  it("keeps the filename and parenthesized line label in one continuous reference", () => {
    const label = "output/native-TwSq.js (line 23790)";
    const view = render(<MarkdownRenderer content={`[${label}](output/native-TwSq.js:23790)`} workspaceRoot={root} />);
    const chip = view.getByRole("button", { name: label });
    expect(chip.querySelector(".md-file-chip-label")?.textContent).toBe(label);
    expect(chip.querySelector(".md-file-chip-meta")?.textContent).toBe("(line 23790)");
    expect(chip.querySelector('svg[data-source-icon="javascript"]')).not.toBeNull();
    expect(chip.getAttribute("data-markdown-copy-text")).toBe(label);
    fireEvent.click(chip.querySelector(".md-file-chip-meta")!);
    expect(openFile).toHaveBeenCalledWith("output/native-TwSq.js", undefined, { line: 23790, column: undefined });
  });

  it.each([
    ["reference-index.json", "json"],
    ["current-source-baseline.json", "json"],
    ["native-TwSq.js", "javascript"],
    ["project-turn-runtime-driver.mjs", "javascript"],
    ["production.patch", "file"],
    ["README.md", "document"],
    ["参考索引.json", "json"],
  ])("renders the native file type artwork for %s without altering the label", (file, kind) => {
    const view = render(<MarkdownRenderer content={`[${file}](${file})`} workspaceRoot={root} />);
    const chip = view.getByRole("button", { name: file });
    expect(chip.querySelector(`svg[data-source-icon="${kind}"]`)).not.toBeNull();
    expect(chip.querySelector(".md-file-chip-label")?.textContent).toBe(file);
  });

  it.each(["production.patch", "state.custom-extension", "LICENSE"])("opens an explicit %s as a file without inventing a directory", (file) => {
    const view = render(<MarkdownRenderer content={`[${file}](${file})`} workspaceRoot={root} conversationId="owner" />);
    const chip = view.getByRole("button", { name: file });
    expect(chip.getAttribute("data-kind")).not.toBe("folder");
    expect(chip.querySelector('svg[data-source-icon="folder-light-16"]')).toBeNull();
    fireEvent.click(chip);
    expect(previewFile).toHaveBeenCalledWith({ path: file, name: file, workspaceRoot: root, conversationId: "owner" });
    expect(openFile).not.toHaveBeenCalled();
  });

  it("keeps a known inline-code patch reference on the existing code presentation", () => {
    const view = render(<MarkdownRenderer content="`production.patch`" workspaceRoot={root} conversationId="owner" knownFilePaths={["production.patch"]} />);
    const chip = view.getByRole("button", { name: "production.patch" });
    expect(chip.getAttribute("data-presentation")).toBe("code");
    expect(chip.classList.contains("md-file-code-reference")).toBe(true);
    fireEvent.click(chip);
    expect(previewFile).toHaveBeenCalledWith({ path: "production.patch", name: "production.patch", workspaceRoot: root, conversationId: "owner" });
  });

  it("resolves an action-style patch link to its file target", () => {
    const view = render(<MarkdownRenderer content="[打开补丁](下载/打开《production.patch》)" workspaceRoot={root} conversationId="owner" knownFilePaths={["production.patch"]} />);
    fireEvent.click(view.getByRole("button", { name: "打开补丁" }));
    expect(previewFile).toHaveBeenCalledWith({ path: "production.patch", name: "打开补丁", workspaceRoot: root, conversationId: "owner" });
  });

  it("opens Enter on keydown and Space once on keyup", () => {
    const view = render(<MarkdownRenderer content={`[${path}](${path}:13)`} workspaceRoot={root} />);
    const chip = view.getByRole("button", { name: path });
    fireEvent.keyDown(chip, { key: "Enter" });
    expect(openFile).toHaveBeenCalledTimes(1);
    fireEvent.keyUp(chip, { key: "Enter" });
    expect(openFile).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(chip, { key: " " });
    fireEvent.keyDown(chip, { key: " ", repeat: true });
    expect(openFile).toHaveBeenCalledTimes(1);
    fireEvent.keyUp(chip, { key: " " });
    fireEvent.keyUp(chip, { key: " " });
    expect(openFile).toHaveBeenCalledTimes(2);
    expect(openFile).toHaveBeenLastCalledWith(path, undefined, { line: 13, column: undefined });
  });

  it("cancels a pending Space on blur and ignores orphan or repeated keyups", () => {
    const view = render(<MarkdownRenderer content={`[${path}](${path})`} workspaceRoot={root} />);
    const chip = view.getByRole("button", { name: path });
    fireEvent.keyUp(chip, { key: " " });
    fireEvent.keyDown(chip, { key: " ", repeat: true });
    fireEvent.keyUp(chip, { key: " " });
    fireEvent.keyDown(chip, { key: " " });
    fireEvent.blur(chip);
    fireEvent.keyUp(chip, { key: " " });
    expect(openFile).not.toHaveBeenCalled();
  });

  it("keeps selected reference text selectable without opening on a mouse click", () => {
    const view = render(<MarkdownRenderer content={`[${path}](${path})`} workspaceRoot={root} />);
    const chip = view.getByRole("button", { name: path });
    const range = document.createRange();
    range.selectNodeContents(chip.querySelector(".md-file-chip-name")!);
    window.getSelection()!.addRange(range);
    fireEvent.click(chip, { detail: 1 });
    expect(openFile).not.toHaveBeenCalled();
    fireEvent.click(chip, { detail: 0 });
    expect(openFile).toHaveBeenCalledTimes(1);
    window.getSelection()!.removeAllRanges();
    fireEvent.click(chip, { detail: 1 });
    expect(openFile).toHaveBeenCalledTimes(2);
  });

  it("retains middle-click opening without treating right-click as activation", () => {
    const view = render(<MarkdownRenderer content={`[${path}](${path})`} workspaceRoot={root} />);
    const chip = view.getByRole("button", { name: path });
    fireEvent(chip, new MouseEvent("auxclick", { bubbles: true, button: 2 }));
    expect(openFile).not.toHaveBeenCalled();
    fireEvent(chip, new MouseEvent("auxclick", { bubbles: true, button: 1 }));
    expect(openFile).toHaveBeenCalledTimes(1);
  });

  it("keeps external web targets even when their label is a local file range", () => {
    const url = "https://example.com/review";
    const view = render(<MarkdownRenderer content={`[${path}:13–14](${url})`} workspaceRoot={root} knownFilePaths={[path]} />);
    expect(view.getByRole("link", { name: `${path}:13–14` }).getAttribute("href")).toBe(url);
    expect(view.container.querySelector(".md-file-chip")).toBeNull();
    expect(view.container.querySelector(".md-file-link-icon")).toBeNull();
  });

  it("keeps unverified or ambiguous ranges as source text", () => {
    const view = render(<MarkdownRenderer content={`检查 ${path}:13–14 和 \`${path}#L13-L14\`。`} workspaceRoot={root} knownFilePaths={[`one/${path}`, `two/${path}`]} />);
    expect(view.container.querySelector(".md-file-chip")).toBeNull();
    expect(view.container.querySelector(".md-file-link-icon")).toBeNull();
    expect(view.container.textContent).toContain(`${path}:13–14`);
    expect(view.container.querySelector("code")?.textContent).toBe(`${path}#L13-L14`);
  });

  it("retains file icons and line targets as streaming content settles", () => {
    const content = `检查 \`${path}:13–14\`。\n\n`;
    const view = render(<MarkdownRenderer content={content} isStreaming workspaceRoot={root} knownFilePaths={[path]} />);
    const chip = view.getByRole("button", { name: `${path}:13–14` });
    expect(chip.querySelector('svg.md-file-link-icon[data-file-kind="code"]')).not.toBeNull();
    view.rerender(<MarkdownRenderer content={`${content}已完成。`} isStreaming={false} workspaceRoot={root} knownFilePaths={[path]} />);
    expect(view.getByRole("button", { name: `${path}:13–14` })).toBe(chip);
    fireEvent.click(chip);
    expect(openFile).toHaveBeenCalledWith(path, undefined, { line: 13, column: undefined, endLine: 14 });
  });
});
