/* @vitest-environment jsdom */
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { diffPreviewKind, GitDiffMediaPreview } from "./GitDiffMediaPreview";
import type { GitDiffContentResult } from "../../protocol/workspace-types";

const rendererState = vi.hoisted(() => ({ mocked: true }));
vi.mock("../messages/MarkdownRenderer", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../messages/MarkdownRenderer")>();
  return {
    ...actual,
    MarkdownRenderer: (props: ComponentProps<typeof actual.MarkdownRenderer>) =>
      rendererState.mocked ? <article>{props.content}</article> : <actual.MarkdownRenderer {...props} />,
  };
});
afterEach(() => { rendererState.mocked = true; cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it("uses Source's actual kind gates in all five comparison scopes", () => {
  for (const source of ["branch", "commit", "uncommitted", "unstaged", "staged"] as const) {
    expect(diffPreviewKind("image.PNG", false, false, source)).toBe("image");
    expect(diffPreviewKind("report.pdf", true, false, source)).toBe("pdf");
    expect(diffPreviewKind("diagram.svg", false, false, source)).toBe("diff");
    expect(diffPreviewKind("diagram.svg", false, true, source)).toBe("image");
    expect(diffPreviewKind("README.md", false, true, source)).toBe(source === "staged" ? "diff" : "markdown");
    expect(diffPreviewKind("README.md", true, true, source)).toBe("diff");
    expect(diffPreviewKind("README.md", false, false, source)).toBe("diff");
  }
});

it("renders independently fetched binary sides and retires their exact blob URLs", async () => {
  const create = vi.fn((blob: Blob) => `blob:owned-${blob.size}-${create.mock.calls.length}`);
  const revoke = vi.fn();
  vi.stubGlobal("URL", class extends URL { static createObjectURL = create; static revokeObjectURL = revoke; });
  const rows: GitDiffContentResult[] = [
    { type: "success", path: "image.png", side: "old", source_kind: "object", data_base64: btoa("old"), media_type: "image/png" },
    { type: "success", path: "image.png", side: "new", source_kind: "disk", data_base64: btoa("current"), media_type: "image/png" },
  ];
  const view = render(<GitDiffMediaPreview path="image.png" kind="image" loading={false} results={rows} status="changed" workspaceRoot="C:/owned" conversationId="original" />);
  await waitFor(() => expect(view.container.querySelectorAll("img")).toHaveLength(2));
  expect(create.mock.calls.map(([blob]) => blob.size)).toEqual([3, 7]);
  const urls = [...view.container.querySelectorAll("img")].map(image => image.src);
  view.unmount();
  expect(revoke.mock.calls.map(([url]) => url).sort()).toEqual(urls.sort());
});

it("uses the supplied current-path Markdown text without inventing a historical object version", () => {
  render(<GitDiffMediaPreview path="README.md" kind="markdown" loading={false} status="changed" workspaceRoot="C:/owned" conversationId="original"
    results={[{ type: "success", path: "README.md", side: "new", source_kind: "disk", lines: ["current path\r\n", "text"] }]} />);
  expect(screen.getByRole("article").textContent).toBe("current path\r\ntext");
});

it("FE-DIFF-MARKDOWN-PROSE-SCOPE: scopes real Git Markdown preview with .md-prose and bundles cells.css prose rules", async () => {
  const { readFileSync } = await import("node:fs");
  const { resolve } = await import("node:path");
  const sourceRoot = resolve(process.cwd(), "src");

  // Cold-start entry check: MarkdownRenderer itself must import cells.css so Diff preview gets .md-prose styles before any chat turn mounts.
  const rendererSource = readFileSync(resolve(sourceRoot, "chat/messages/MarkdownRenderer.tsx"), "utf8");
  expect(rendererSource).toContain('import "../cells/cells.css";');

  // Mount the real Markdown prose section of cells.css + DiffPanel.css without scanning unrelated chat rules in JSDOM.
  const cellsCss = readFileSync(resolve(sourceRoot, "chat/cells/cells.css"), "utf8");
  const proseStart = cellsCss.indexOf(".md-prose {");
  expect(proseStart).toBeGreaterThan(-1);
  const proseCss = cellsCss.slice(proseStart);
  const style = document.createElement("style");
  // Normalize :hover and strip JSDOM-slow CSS4 `:nth-child(... of ...)` rules (which stall JSDOM selector matching ~18s)
  // while keeping all real .md-prose heading/list/table/code rules intact.
  style.textContent = `${proseCss}\n${readFileSync(resolve(sourceRoot, "panels/DiffPanel.css"), "utf8")}`
    .replace(/@media\s*\(hover:\s*hover\)/g, "@media not all")
    .replace(/:hover\b/g, "[data-css-hover]")
    .replace(/[^\n]*:nth-(?:last-)?child\([^)]*\)[^\n]*\{[^}]*\}/g, "");
  document.head.appendChild(style);
  try {
    rendererState.mocked = false;
    const fixture = [
      "# MD_DIFF_TITLE",
      "",
      "## Section Heading",
      "",
      "Intro paragraph with `inlineCode`.",
      "",
      "- bullet one",
      "- bullet two",
      "",
      "1. ordered one",
      "2. ordered two",
      "",
      "> Quoted diff note",
      "",
      "| Column | Count |",
      "| --- | ---: |",
      "| alpha | 42 |",
      "",
      "```js",
      "const diffPreview = 1;",
      "```",
    ].join("\n");

    const view = render(
      <GitDiffMediaPreview
        path="README.md"
        kind="markdown"
        loading={false}
        status="changed"
        workspaceRoot="/project"
        conversationId="conv-1"
        results={[{ type: "success", path: "README.md", side: "new", source_kind: "disk", lines: [fixture] }]}
      />,
    );

    const preview = view.container.querySelector(".mc-diff-version-preview");
    expect(preview).toBeTruthy();
    expect(preview!.classList.contains("md-prose")).toBe(true);

    const h1 = preview!.querySelector("h1");
    const h2 = preview!.querySelector("h2");
    const ul = preview!.querySelector("ul.md-unordered-list");
    const ol = preview!.querySelector("ol.md-ordered-list");
    const quote = preview!.querySelector("blockquote");
    const th = preview!.querySelector("th.md-table-header-cell");
    const td = preview!.querySelector("td.md-table-cell");
    const inlineCode = preview!.querySelector("p code");
    const codeShell = preview!.querySelector(".code-block-wrapper");

    expect(h1?.textContent).toBe("MD_DIFF_TITLE");
    expect(h2?.textContent).toBe("Section Heading");
    expect(ul).toBeTruthy();
    expect(ol).toBeTruthy();
    expect(quote?.textContent).toContain("Quoted diff note");
    expect(th).toBeTruthy();
    expect(td).toBeTruthy();
    expect(inlineCode?.textContent).toBe("inlineCode");
    expect(codeShell).toBeTruthy();

    // Verify CSS rules scoped to .md-prose actually match the real Diff preview DOM.
    expect(view.container.querySelectorAll(".md-prose h1")).toHaveLength(1);
    expect(view.container.querySelectorAll(".md-prose h2")).toHaveLength(1);
    expect(view.container.querySelectorAll(".md-prose .md-unordered-list")).toHaveLength(1);
    expect(view.container.querySelectorAll(".md-prose .md-table-header-cell")).toHaveLength(2);
    expect(proseCss).toContain(".md-prose .md-table-header-cell {\n  padding-block: calc(var(--markdown-space) * 2);\n  border-bottom: 1px solid var(--border-medium);");

    const h1Style = getComputedStyle(h1!);
    const h2Style = getComputedStyle(h2!);
    const ulStyle = getComputedStyle(ul!);
    const thStyle = getComputedStyle(th!);
    expect(h1Style.fontWeight).toBe("var(--fw-semibold)");
    expect(h2Style.fontWeight).toBe("var(--fw-semibold)");
    expect(ulStyle.listStyleType).toBe("disc");
    expect(thStyle.fontWeight).toBe("var(--fw-semibold)");
    expect(thStyle.color).toBe("var(--text-primary)");
    expect(thStyle.textAlign).toBe("start");
    expect(thStyle.lineHeight).toBe("calc(var(--markdown-space) * 4)");
  } finally {
    style.remove();
  }
});

it("FE-DIFF-MARKDOWN-LINK-DIRECTORY: resolves relative links from the diff file directory without escaping the workspace root", async () => {
  const { fireEvent, within } = await import("@testing-library/react");
  const { useAppStore } = await import("../../stores");

  const openEditorFile = vi.fn();
  const originalOpenEditorFile = useAppStore.getState().openEditorFile;
  useAppStore.setState({
    workingDirectory: "/repo",
    openEditorFile,
  });

  rendererState.mocked = false;
  try {
    render(
      <GitDiffMediaPreview
        path="docs/README.md"
        kind="markdown"
        loading={false}
        status="changed"
        workspaceRoot="/repo"
        conversationId="conv-rel"
        results={[{
          type: "success",
          path: "docs/README.md",
          side: "new",
          source_kind: "disk",
          lines: [[
            "# Docs Preview",
            "",
            "[LOCAL_TARGET](./target.ts)",
            "",
            "[PARENT_TARGET](../root.ts)",
            "",
            "[LINE_TARGET](./target.ts#L12)",
            "",
            "[ESCAPE_TARGET](../../outside.ts)",
          ].join("\n")],
        }]}
      />,
    );

    const openViaContextMenu = (linkText: string) => {
      const target = screen.getByText(linkText).closest('[role="button"], button, a') as HTMLElement;
      expect(target).toBeTruthy();
      fireEvent.contextMenu(target);
      const menu = screen.getByRole("menu");
      fireEvent.click(within(menu).getByRole("menuitem", { name: "在编辑器中打开" }));
    };

    openViaContextMenu("LOCAL_TARGET");
    expect(openEditorFile).toHaveBeenLastCalledWith("/repo/docs/target.ts", undefined, expect.objectContaining({ line: undefined }));

    openViaContextMenu("PARENT_TARGET");
    expect(openEditorFile).toHaveBeenLastCalledWith("/repo/root.ts", undefined, expect.objectContaining({ line: undefined }));

    openViaContextMenu("LINE_TARGET");
    expect(openEditorFile).toHaveBeenLastCalledWith("/repo/docs/target.ts", undefined, expect.objectContaining({ line: 12 }));

    // Workspace escape target (../../outside.ts) must NOT open an out-of-root file.
    const callsBeforeEscape = openEditorFile.mock.calls.length;
    const escapeNode = screen.getByText("ESCAPE_TARGET").closest('[role="button"], button, a');
    if (escapeNode) {
      fireEvent.contextMenu(escapeNode);
      expect(screen.queryByRole("menu")).toBeNull();
    }
    expect(openEditorFile).toHaveBeenCalledTimes(callsBeforeEscape);
  } finally {
    useAppStore.setState({ openEditorFile: originalOpenEditorFile });
  }
});
