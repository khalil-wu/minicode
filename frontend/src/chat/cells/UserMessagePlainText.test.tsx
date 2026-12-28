/* @vitest-environment jsdom */
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { UserMessagePlainText, type PlainUserMessageLink } from "./UserMessagePlainText";

function mountPlain(text: string, source: { sourceText?: string; sourceStartIndex?: number } = {}) {
  const renderLink = vi.fn((link: PlainUserMessageLink) => <a key={link.elementKey} href={link.href}>{link.label}</a>);
  return { ...render(<UserMessagePlainText text={text} {...source} renderLink={renderLink} />), renderLink };
}

afterEach(() => cleanup());

// Human-authored default-branch contracts from QlrJ.I, drbS.Uw,
// EULo.C4/gh and MX6A.Nb. No native module is evaluated here.
describe("ordinary plain user-message parsing contracts", () => {
  it.each([
    { name: "single-backtick code", text: "before `literal [doc](/inside)` after",
      displayed: "before literal [doc](/inside) after", code: ["literal [doc](/inside)"] },
    { name: "escaped opening delimiter", text: "before \\`literal` after",
      displayed: "before \\`literal` after", code: [] },
    { name: "escaped closing delimiter", text: "before `literal\\` after",
      displayed: "before `literal\\` after", code: [] },
    { name: "unclosed span", text: "`literal [doc](/inside)", displayed: "`literal [doc](/inside)", code: [] },
    { name: "adjacent backticks", text: "``literal``", displayed: "``literal``", code: [] },
    { name: "even opening backslashes", text: "before \\\\`literal` after",
      displayed: "before \\\\literal after", code: ["literal"] },
  ])("keeps the original boundary semantics for $name", ({ text, displayed, code }) => {
    const mounted = mountPlain(text);
    expect(mounted.container.textContent).toBe(displayed);
    expect([...mounted.container.querySelectorAll("code")].map(element => element.textContent)).toEqual(code);
    expect(mounted.container.querySelector("pre")).toBeNull();
    expect(mounted.renderLink).not.toHaveBeenCalled();
  });

  it.each([
    { name: "zero spaces", text: "```ts\nconst value = 1;\n```", content: "const value = 1;", language: "ts" },
    { name: "one space and closing whitespace", text: " ```text\n[file](/inside)\n ``` \t",
      content: "[file](/inside)", language: "text" },
    { name: "two spaces and CRLF", text: "  ```js extra\r\nfirst\r\nsecond\r\n  ``` \t\r\n",
      content: "first\r\nsecond", language: "js" },
    { name: "three spaces with no language", text: "   ```\n中文 code\n   ```", content: "中文 code", language: null },
  ])("renders a complete fenced block with $name", ({ text, content, language }) => {
    const mounted = mountPlain(text);
    expect(mounted.container.querySelectorAll("pre")).toHaveLength(1);
    const pre = mounted.container.querySelector("pre")!, code = pre.querySelector("code")!;
    expect(code.textContent).toBe(content);
    expect(code.getAttribute("data-language")).toBe(language);
    expect(code.getAttribute("data-markdown-copy-content")).toBe("true");
    expect(pre.getAttribute("data-markdown-copy")).toBe("code-block");
    expect(pre.getAttribute("dir")).toBe("ltr");
    expect(mounted.renderLink).not.toHaveBeenCalled();
  });

  it.each([
    { name: "four-space indentation", text: "    ```ts\ncontent\n    ```" },
    { name: "opening after prose", text: "prefix ```ts\ncontent\n```" },
    { name: "unclosed fence", text: "```ts\n[file](/inside)" },
    { name: "adjacent fourth backticks", text: "````ts\ncontent\n````" },
    { name: "escaped closing fence", text: "```ts\ncontent\n\\```" },
  ])("preserves the complete authored text for $name", ({ text }) => {
    const mounted = mountPlain(text);
    expect(mounted.container.textContent).toBe(text);
    expect(mounted.container.querySelector("code, pre")).toBeNull();
    expect(mounted.renderLink).not.toHaveBeenCalled();
  });

  it.each([
    { name: "adjacent backticks outside the visible slice", text: "`literal`", sourceText: "``literal``", sourceStartIndex: 1 },
    { name: "non-whitespace after the closing fence outside the slice", text: "```ts\nliteral\n```",
      sourceText: "```ts\nliteral\n``` remainder", sourceStartIndex: 0 },
  ])("uses the actual original source for $name", ({ text, sourceText, sourceStartIndex }) => {
    const mounted = mountPlain(text, { sourceText, sourceStartIndex });
    expect(mounted.container.textContent).toBe(text);
    expect(mounted.container.querySelector("code, pre")).toBeNull();
    expect(mounted.renderLink).not.toHaveBeenCalled();
  });

  it("retains an escaped link and a callback-null link without consuming the later supported link", () => {
    const text = String.raw`before \[escaped](/skip) [keep](/unsupported) and [open](/accepted) after`;
    const renderLink = vi.fn((link: PlainUserMessageLink) => link.href === "/accepted"
      ? <a key={link.elementKey} href={link.href}>{link.label}</a> : null);
    const mounted = render(<UserMessagePlainText text={text} renderLink={renderLink} />);
    expect(mounted.container.textContent).toBe(String.raw`before \[escaped](/skip) [keep](/unsupported) and open after`);
    expect(renderLink.mock.calls.map(([link]) => ({ href: link.href, label: link.label }))).toEqual([
      { href: "/unsupported", label: "keep" }, { href: "/accepted", label: "open" },
    ]);
    expect(mounted.container.querySelectorAll("a")).toHaveLength(1);
    expect(mounted.getByRole("link", { name: "open" }).getAttribute("href")).toBe("/accepted");
  });

  it.each([
    { name: "punctuation escapes and untouched letter escapes", text: String.raw`[file\[part\]\(name\)\q](folder/\[part\]\(name\)\!\+\q)`,
      label: String.raw`file[part](name)\q`, href: String.raw`folder/[part](name)!+\q` },
    { name: "escaped backslashes", text: String.raw`[name\\part](folder\\part)`,
      label: String.raw`name\part`, href: String.raw`folder\part` },
  ])("passes the actual label and path unescape contract for $name", ({ text, label, href }) => {
    const mounted = mountPlain(text);
    expect(mounted.renderLink).toHaveBeenCalledOnce();
    expect(mounted.renderLink.mock.calls[0][0]).toMatchObject({ label, href });
    expect(mounted.container.textContent).toBe(label);
    expect(mounted.getByRole("link", { name: label }).getAttribute("href")).toBe(href);
  });

  it("W7FE1-04: preserves literal backticks and fenced code delimiters when preserveCodeDelimiters is true while still preventing links inside code", () => {
    const renderLink = vi.fn((link: PlainUserMessageLink) => <a key={link.elementKey} href={link.href}>{link.label}</a>);
    const text = "See [app](src/app.ts), inline `code [skip](src/skip.ts)` and:\n```ts\nconst x = 1;\n```";
    const mounted = render(<UserMessagePlainText text={text} preserveCodeDelimiters renderLink={renderLink} />);
    expect(mounted.container.querySelector("code")).toBeNull();
    expect(mounted.container.querySelector("pre")).toBeNull();
    expect(mounted.container.textContent).toBe("See app, inline `code [skip](src/skip.ts)` and:\n```ts\nconst x = 1;\n```");
    expect(renderLink).toHaveBeenCalledTimes(1);
    expect(mounted.getByRole("link", { name: "app" }).getAttribute("href")).toBe("src/app.ts");
  });
});
