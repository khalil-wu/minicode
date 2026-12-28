/* @vitest-environment jsdom */
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { emptyAppearanceThemes, defaultThemePreferences } from "../../lib/appearance-themes";
import { useAppStore } from "../../stores";
import CodeThemeHighlighter from "./CodeThemeHighlighter";
import { MarkdownRenderer } from "./MarkdownRenderer";
import { MARKDOWN_CODE_BLOCK_WORD_WRAP_KEY, setMarkdownCodeBlockWordWrap, useMarkdownCodeBlockWordWrap } from "./code-block-presentation";

afterEach(() => { cleanup(); setMarkdownCodeBlockWordWrap(false); localStorage.removeItem(MARKDOWN_CODE_BLOCK_WORD_WRAP_KEY); useAppStore.setState({ appearanceThemes: emptyAppearanceThemes() }); });
it("keeps the fence header and code typography steady without a line-number gutter when streaming settles", async () => {
  const code = "const value = 1;";
  const view = render(<MarkdownRenderer content={`\`\`\`javascript\n${code}\n`} isStreaming />);
  const styles = () => [view.container.querySelector("pre")?.getAttribute("style"),
    view.container.querySelector(".code-theme-line-number")?.getAttribute("class")];
  const header = view.container.querySelector(".code-block-header");
  expect(header).not.toBeNull();
  const before = styles();
  view.rerender(<MarkdownRenderer content={`\`\`\`javascript\n${code}\n\`\`\``} isStreaming={false} />);
  await waitFor(() => expect(view.container.querySelector("pre code")?.textContent).toContain(code));
  expect(styles()).toEqual(before);
  expect(view.container.querySelector(".code-block-header")).toBe(header);
  expect(view.container.querySelectorAll(".code-theme-line-number")).toHaveLength(0);
});

it.each(["\n```\n", "\n```", ""])("retains measured fence nodes when the stream finishes with %j", async closing => {
  const code = Array.from({ length: 130 }, (_, index) => `const value${index} = ${index};`).join("\n");
  const source = `Introduction\n\n\`\`\`typescript\n${code}`;
  const view = render(<MarkdownRenderer content={source} isStreaming />);
  const frame = view.container.querySelector(".code-block-wrapper");
  const pre = view.container.querySelector("pre");
  const groups = [...view.container.querySelectorAll<HTMLElement>(".code-line-group")];
  groups[0].dataset.measured = "true";
  groups[0].style.setProperty("--markdown-block-height", "1408px");
  view.rerender(<MarkdownRenderer content={source + closing} isStreaming={false} />);
  expect(view.container.querySelector(".code-block-wrapper")).toBe(frame);
  expect(view.container.querySelector("pre")).toBe(pre);
  expect([...view.container.querySelectorAll(".code-line-group")]).toEqual(groups);
  await waitFor(() => expect([...view.container.querySelectorAll("code .hljs-keyword")].some(span => span.textContent?.trim() === "const")).toBe(true));
  expect(groups[0].style.getPropertyValue("--markdown-block-height")).toBe("1408px");
  expect(view.container.querySelector(".code-block-wrapper")?.getAttribute("data-markdown-copy-text")).toBe(code);
  expect(view.container.querySelectorAll(".code-theme-line-number")).toHaveLength(0);
  expect(view.container.querySelector("pre code")!.textContent).toBe(code);
  if (closing) {
    view.rerender(<MarkdownRenderer content={`${source}${closing}\n\nMore text follows.`} isStreaming={false} />);
    expect(view.container.querySelector("pre")).toBe(pre);
  }
});

it("keeps the native Markdown syntax classes independent of editor theme changes while retaining typography and source", async () => {
  const themes = { ...emptyAppearanceThemes(), dark: { codeThemeId: "github" as const, ...defaultThemePreferences("dark") } };
  useAppStore.setState({ appearanceThemes: themes });
  const code = '// 注释\nconst answer = "<Hello>";';
  const view = render(<CodeThemeHighlighter language="javascript" resolvedTheme="dark">{code}</CodeThemeHighlighter>);
  const token = () => Array.from(view.container.querySelectorAll('code .hljs-keyword')).find(span => span.textContent?.trim() === "const") as HTMLElement;
  await waitFor(() => expect(token()?.textContent).toBe("const "));
  const original = token();
  const markup = view.container.querySelector("code")!.innerHTML;
  act(() => useAppStore.setState({ appearanceThemes: { ...themes, dark: { ...themes.dark, codeThemeId: "dracula" } } }));
  expect(token()).toBe(original);
  expect(view.container.querySelector("code")!.innerHTML).toBe(markup);
  expect(view.container.querySelector("code span[style]")).toBeNull();
  expect(view.container.querySelector("pre")?.getAttribute("data-code-highlight")).toBe("markdown");
  expect(view.container.querySelector("pre")?.getAttribute("data-code-highlight-theme")).toBe("dark");
  expect(view.container.querySelector("pre")!.style.fontFamily).toBe("var(--font-mono)");
  expect(view.container.querySelector("pre")!.style.fontSize).toBe("var(--font-code-size, var(--code-font-size, 12px))");
  expect(view.container.querySelector<HTMLElement>("pre code")!.style.font).toBe("inherit");
  expect(view.container.querySelector("pre code")!.hasAttribute("data-markdown-copy-content")).toBe(true);
  expect(view.container.querySelectorAll(".code-theme-line-number")).toHaveLength(0);
  expect(view.container.textContent).toContain('const answer = "<Hello>";');
  expect(view.container.querySelector("Hello")).toBeNull();
});

it("shares the native word-wrap preference between code blocks and preserves it across remounts", () => {
  const source = `const longLine = \"${"中文👩‍💻".repeat(50)}\";\n  const nextLine = 2;`;
  const Controls = () => {
    const [wrapped, setWrapped] = useMarkdownCodeBlockWordWrap();
    return <button aria-pressed={wrapped} onClick={() => setWrapped(!wrapped)}>Toggle wrap</button>;
  };
  const content = <><Controls /><CodeThemeHighlighter language="text" resolvedTheme="dark" isStreaming>{source}</CodeThemeHighlighter>
    <CodeThemeHighlighter language="text" resolvedTheme="dark" isStreaming>{source}</CodeThemeHighlighter></>;
  const view = render(content);
  const pre = () => [...view.container.querySelectorAll("pre")];
  expect(pre().map(el => el.style.whiteSpace)).toEqual(["pre", "pre"]);
  act(() => view.getByRole("button", { name: "Toggle wrap" }).click());
  expect(pre().map(el => el.style.whiteSpace)).toEqual(["pre-wrap", "pre-wrap"]);
  expect(view.getByRole("button").getAttribute("aria-pressed")).toBe("true");
  expect(localStorage.getItem("codex:persisted-atom:markdownCodeBlockWordWrap")).toBe("true");
  expect(pre().map(el => el.textContent)).toEqual([source, source]);
  expect(pre().map(el => el.getAttribute("data-markdown-copy-text"))).toEqual([source, source]);
  view.unmount();
  const reopened = render(content);
  expect([...reopened.container.querySelectorAll("pre")].map(el => el.style.whiteSpace)).toEqual(["pre-wrap", "pre-wrap"]);
  act(() => reopened.getByRole("button").click());
  expect([...reopened.container.querySelectorAll("pre")].map(el => el.style.whiteSpace)).toEqual(["pre", "pre"]);
  expect(localStorage.getItem(MARKDOWN_CODE_BLOCK_WORD_WRAP_KEY)).toBe("false");
});

it("synchronizes storage changes from another renderer and keeps explicit wrap modes independent", () => {
  const source = "source\n  second line";
  const view = render(<><CodeThemeHighlighter language="text" resolvedTheme="dark" isStreaming>{source}</CodeThemeHighlighter>
    <CodeThemeHighlighter language="text" resolvedTheme="dark" isStreaming shouldWrapCode={false}>{source}</CodeThemeHighlighter></>);
  const styles = () => [...view.container.querySelectorAll("pre")].map(el => el.style.whiteSpace);
  act(() => {
    localStorage.setItem(MARKDOWN_CODE_BLOCK_WORD_WRAP_KEY, "true");
    window.dispatchEvent(new StorageEvent("storage", { key: MARKDOWN_CODE_BLOCK_WORD_WRAP_KEY, newValue: "true" }));
  });
  expect(styles()).toEqual(["pre-wrap", "pre"]);
  act(() => {
    localStorage.removeItem(MARKDOWN_CODE_BLOCK_WORD_WRAP_KEY);
    window.dispatchEvent(new StorageEvent("storage", { key: null }));
  });
  expect(styles()).toEqual(["pre", "pre"]);
  expect(view.container.querySelectorAll("code")[0].textContent).toBe(source);
});

it.each([
  ["javascript", "/* first\nsecond\nlast */", "hljs-comment"],
  ["python", 'value = """first\nsecond\nlast"""', "hljs-string"],
  ["tsrx", 'const value = `first\nsecond\nlast`;', "hljs-string"],
] as const)("retains %s multiline classification in the rendered source and its exact copy text", async (language, source, scope) => {
  const view = render(<CodeThemeHighlighter language={language} resolvedTheme="light" isStreaming>{source}</CodeThemeHighlighter>);
  await waitFor(() => expect(view.container.querySelectorAll(".code-line")[1].querySelector(`.${scope}`)?.textContent).toBe("second"));
  expect(view.container.querySelector("code")!.textContent).toBe(source);
  expect(view.container.querySelector("pre")!.getAttribute("data-markdown-copy-text")).toBe(source);
});

it("marks word-wrap state on code-block-source so unwrapped line groups expand horizontally without containment clipping", () => {
  const { readFileSync } = require("node:fs") as typeof import("node:fs");
  const { resolve } = require("node:path") as typeof import("node:path");
  const cellsCss = readFileSync(resolve(__dirname, "../cells/cells.css"), "utf-8");
  expect(cellsCss).toMatch(/\.code-block-source\[data-word-wrap="false"\]\s*>\s*code,\s*\.code-block-source\[data-word-wrap="false"\]\s*\.code-line-group\s*\{[^}]*width:\s*max-content;\s*min-width:\s*100%/s);

  const longLine = "const payload = '" + "x".repeat(300) + "';";
  localStorage.removeItem(MARKDOWN_CODE_BLOCK_WORD_WRAP_KEY);
  window.dispatchEvent(new StorageEvent("storage", { key: null }));

  const view = render(<CodeThemeHighlighter language="typescript" resolvedTheme="light">{longLine}</CodeThemeHighlighter>);
  const pre = view.container.querySelector("pre")!;
  expect(pre.className).toContain("code-block-source");
  expect(pre.getAttribute("data-word-wrap")).toBe("false");
  expect(pre.getAttribute("data-markdown-copy-text")).toBe(longLine);

  act(() => {
    localStorage.setItem(MARKDOWN_CODE_BLOCK_WORD_WRAP_KEY, "true");
    window.dispatchEvent(new StorageEvent("storage", { key: MARKDOWN_CODE_BLOCK_WORD_WRAP_KEY, newValue: "true" }));
  });
  expect(pre.getAttribute("data-word-wrap")).toBe("true");
  act(() => {
    localStorage.removeItem(MARKDOWN_CODE_BLOCK_WORD_WRAP_KEY);
    window.dispatchEvent(new StorageEvent("storage", { key: null }));
  });
  expect(pre.getAttribute("data-word-wrap")).toBe("false");
});
