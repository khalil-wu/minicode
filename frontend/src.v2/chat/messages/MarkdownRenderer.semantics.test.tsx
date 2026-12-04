// @vitest-environment jsdom
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MarkdownRenderer } from "./MarkdownRenderer";
import { readMarkdownClipboard } from "../../lib/markdown-clipboard";
import { useAppStore } from "../../stores";

const writeClipboard = vi.fn().mockResolvedValue(undefined);
const clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard");
let motionPreference: Pick<ReturnType<typeof useAppStore.getState>, "reducedMotionPreference" | "reducedMotion">;
beforeEach(() => {
  writeClipboard.mockClear();
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: writeClipboard } });
  const state = useAppStore.getState();
  motionPreference = { reducedMotionPreference: state.reducedMotionPreference, reducedMotion: state.reducedMotion };
  useAppStore.setState({ reducedMotionPreference: "off", reducedMotion: false });
});
afterEach(() => {
  cleanup();
  useAppStore.setState(motionPreference);
  if (clipboardDescriptor) Object.defineProperty(navigator, "clipboard", clipboardDescriptor);
  else Reflect.deleteProperty(navigator, "clipboard");
});

describe.each([false, true])("Markdown semantics, streaming=%s", (isStreaming) => {
  it("removes only citation markers bound to actual source metadata", () => {
    const view = render(<MarkdownRenderer content="Known [1]. Unbound [2]." isStreaming={isStreaming}
      citations={[{ source: "https://example.test/source", range: [0, 0] }, { source: "", range: [0, 0] }]} />);
    expect(view.container.textContent).not.toContain("[1]");
    expect(view.container.textContent).toContain("[2]");
  });
  it.each([
    { content: "https://example.com", href: "https://example.com" },
    { content: "www.example.com", href: "http://www.example.com" },
    { content: "reader@example.com", href: "mailto:reader@example.com" },
  ])("autolinks $content without needing other Markdown markers", ({ content, href }) => {
    const view = render(<MarkdownRenderer content={content} isStreaming={isStreaming} />);
    expect(view.getByRole("link", { name: content }).getAttribute("href")).toBe(href);
  });

  it("decodes entities and explicit escapes in otherwise plain text", () => {
    const view = render(<MarkdownRenderer content={String.raw`AT&amp;T &#x41; \! \*literal\*`} isStreaming={isStreaming} />);
    expect(view.container.textContent).toBe("AT&T A ! *literal*");
    expect(view.container.querySelector("em")).toBeNull();
  });

  it("preserves explicitly escaped bold markers", () => {
    const view = render(<MarkdownRenderer content={String.raw`\*\*literal\*\* &ast;&ast;entity&ast;&ast;`} isStreaming={isStreaming} />);
    expect(view.container.textContent).toBe("**literal** **entity**");
    expect(view.container.querySelector("strong")).toBeNull();
  });

  it("preserves mixed escaped and entity markers alongside Chinese fallback", () => {
    const content = String.raw`AT&amp;T \! \*\*literal\*\* &ast;&ast;entity&ast;&ast; 前**加粗。**后`;
    const view = render(<MarkdownRenderer content={content} isStreaming={isStreaming} />);
    expect(view.container.textContent).toBe("AT&T ! **literal** **entity** 前加粗。后");
    expect([...view.container.querySelectorAll("strong")].map((node) => node.textContent)).toEqual(["加粗。"]);
  });

  it.each([
    { name: "even opening backslashes", content: String.raw`前\\**加粗。**后`, text: String.raw`前\加粗。后`, strong: ["加粗。"] },
    { name: "escaped closing marker", content: String.raw`前**加粗。\**后`, text: "前**加粗。**后", strong: [] },
    { name: "even closing backslashes", content: String.raw`前**加粗。\\**后`, text: String.raw`前加粗。\后`, strong: ["加粗。\\"] },
    { name: "entity and CRLF prefix", content: "AT&amp;T \\!\r\n前**加粗。**后 &ast;&ast;entity&ast;&ast;", text: "AT&T !\n前加粗。后 **entity**", strong: ["加粗。"] },
  ])("preserves fallback boundary semantics for $name", ({ content, text, strong }) => {
    const view = render(<MarkdownRenderer content={content} isStreaming={isStreaming} />);
    expect(view.container.textContent).toBe(text);
    expect([...view.container.querySelectorAll("strong")].map((node) => node.textContent)).toEqual(strong);
    if (content.includes("\r\n")) expect(view.container.querySelectorAll("p br")).toHaveLength(1);
  });

  it("renders a hard line break in a single paragraph", () => {
    const view = render(<MarkdownRenderer content={"first  \nsecond"} isStreaming={isStreaming} />);
    expect(view.container.querySelector("p br")).not.toBeNull();
  });

  it.each(["+ item", "1) item"])("parses a one-line list: %s", (content) => {
    const view = render(<MarkdownRenderer content={content} isStreaming={isStreaming} />);
    expect(view.getByRole("listitem").textContent).toBe("item");
  });

  it("labels the native read-only task controls and keeps loose paragraphs beside their own checkbox", () => {
    const source = "- [ ] 待完成任务\n- [x] 已完成任务\n\n- [ ] 多段任务第一段\n\n  多段任务第二段";
    const view = render(<MarkdownRenderer content={source} isStreaming={isStreaming} />);
    const tasks = [
      view.getByRole("checkbox", { name: "待完成任务" }),
      view.getByRole("checkbox", { name: "已完成任务" }),
      view.getByRole("checkbox", { name: "多段任务第一段 多段任务第二段" }),
    ];
    expect(tasks.map((task) => task.getAttribute("aria-checked"))).toEqual(["false", "true", "false"]);
    for (const task of tasks) {
      expect(task.tagName).toBe("BUTTON");
      expect(task).toHaveProperty("disabled", true);
      expect(task.parentElement?.parentElement?.tagName).toBe("LI");
      expect(task.closest("p")).toBeNull();
      const before = task.getAttribute("aria-checked");
      fireEvent.click(task);
      fireEvent.keyDown(task, { key: " ", code: "Space" });
      fireEvent.keyUp(task, { key: " ", code: "Space" });
      expect(task.getAttribute("aria-checked")).toBe(before);
    }
    expect(tasks[0].querySelector("svg")).toBeNull();
    expect(tasks[1].querySelector('svg[data-source-icon="checkmark-lg-bold-12"]')).not.toBeNull();
    expect([...tasks[2].closest("li")!.querySelectorAll(":scope > p")].map((paragraph) => paragraph.textContent)).toEqual(["多段任务第一段", "多段任务第二段"]);
    expect(view.container.querySelector('input[type="checkbox"]')).toBeNull();
  });

  it("keeps native Markdown in each task label without borrowing a neighboring item's text", () => {
    const source = "- [ ] **父任务**\n\n  第二段 [链接](https://example.com)\n\n  - [x] 子任务\n- [ ] 相邻任务";
    const view = render(<MarkdownRenderer content={source} isStreaming={isStreaming} />);
    const tasks = view.getAllByRole("checkbox");
    expect(tasks.map((task) => task.getAttribute("aria-label"))).toEqual([
      "**父任务**\n\n第二段 [链接](https://example.com)\n\n- [x] 子任务",
      "子任务",
      "相邻任务",
    ]);
    expect(view.getByRole("checkbox", { name: "**父任务** 第二段 [链接](https://example.com) - [x] 子任务" })).toBe(tasks[0]);
    expect(view.getByRole("checkbox", { name: "子任务" })).toBe(tasks[1]);
    expect(view.getByRole("checkbox", { name: "相邻任务" })).toBe(tasks[2]);
  });

  it("retains task source labels through quoted and ordered list containers", () => {
    const source = "> 7. [ ] **引用任务**\n>\n>    引用第二段\n> 8. [x] 引用相邻项\n\n10. [ ] 外层任务\n    - [x] 内层任务\n11. 普通编号项";
    const view = render(<MarkdownRenderer content={source} isStreaming={isStreaming} />);
    const tasks = view.getAllByRole("checkbox");
    expect(tasks.map((task) => task.getAttribute("aria-label")?.trim())).toEqual([
      "**引用任务**\n\n引用第二段", "引用相邻项", "外层任务\n- [x] 内层任务", "内层任务",
    ]);
    const lists = [...view.container.querySelectorAll("ol")];
    expect(lists.map((list) => list.getAttribute("start"))).toEqual(["7", "10"]);
    expect(lists[0].classList.contains("md-task-list")).toBe(true);
    expect(lists[1].classList.contains("md-ordered-list")).toBe(true);
  });

  it.each([1, 2, 3, 4, 5, 6])("preserves native heading edges in task content for level %s", (level) => {
    const source = `- [ ] ${"#".repeat(level)} 任务标题`;
    const view = render(<MarkdownRenderer content={source} isStreaming={isStreaming} />);
    const item = view.getByRole("listitem");
    const heading = view.getByRole("heading", { name: "任务标题", level });
    const content = item.querySelector("[data-markdown-list-item-content]");
    if (level <= 3) {
      expect(content?.getAttribute("data-starts-with-heading")).toBe("true");
      expect(content?.getAttribute("data-ends-with-heading")).toBe("true");
      expect(heading.parentElement).toBe(content);
    } else {
      expect(content).toBeNull();
      expect(heading.parentElement).toBe(item);
    }
    expect(item.firstElementChild?.className).toBe("md-task-checkbox-wrap");
    expect(view.getByRole("checkbox").getAttribute("aria-label")).toBe(`${"#".repeat(level)} 任务标题`);
  });

  it("keeps native task headings, closing hashes, inline formatting and document-wide references", () => {
    const source = '- [ ] ### **粗体** [参考][ref] `literal ###` ###\n\n[ref]: https://example.com/source "真实标题"';
    const view = render(<MarkdownRenderer content={source} isStreaming={isStreaming} />);
    const heading = view.getByRole("heading", { name: "粗体 参考 literal ###", level: 3 });
    expect(heading.querySelector("strong")?.textContent).toBe("粗体");
    expect(heading.querySelector("code")?.textContent).toBe("literal ###");
    const reference = view.getByRole("link", { name: "参考" });
    expect(reference.getAttribute("href")).toBe("https://example.com/source");
    expect(reference.getAttribute("title")).toBe("真实标题");
    expect(view.getByRole("checkbox").getAttribute("aria-label")).toBe("### **粗体** [参考][ref] `literal ###` ###");
    expect(view.container.textContent).not.toContain("[ref]:");
  });

  it("keeps an escaped reference identifier in a task heading bound to its actual document definition", () => {
    const source = String.raw`- [ ] # [标题][a\]b]` + "\n\n" + String.raw`[a\]b]: https://example.com/escaped "实际标题"`;
    const view = render(<MarkdownRenderer content={source} isStreaming={isStreaming} />);
    const heading = view.getByRole("heading", { name: "标题", level: 1 });
    const reference = view.getByRole("link", { name: "标题" });
    expect(reference.closest("h1")).toBe(heading);
    expect(reference.getAttribute("href")).toBe("https://example.com/escaped");
    expect(reference.getAttribute("title")).toBe("实际标题");
  });

  it("retains quoted CRLF task source positions for Chinese fallback formatting and heading navigation", () => {
    const source = "> - [ ] ## 前**加粗。**后 ##\r\n>   后续 *段落*\r\n\r\n[跳转](#前加粗后)";
    const view = render(<MarkdownRenderer content={source} isStreaming={isStreaming} />);
    const heading = view.getByRole("heading", { name: "前加粗。后", level: 2 });
    expect(heading.querySelector("strong")?.textContent).toBe("加粗。");
    expect(view.container.querySelector("em")?.textContent).toBe("段落");
    const scroll = vi.fn();
    heading.scrollIntoView = scroll;
    fireEvent.click(view.getByRole("link", { name: "跳转" }));
    expect(scroll).toHaveBeenCalledWith({ behavior: "smooth", block: "start" });
    expect(document.activeElement).toBe(heading);
    const itemContent = heading.closest("[data-markdown-list-item-content]");
    expect(itemContent?.getAttribute("data-starts-with-heading")).toBe("true");
    expect(itemContent?.hasAttribute("data-ends-with-heading")).toBe(false);
  });

  it.each([
    { source: "- [ ] # **标题未闭合\n  续段闭合**", title: "**标题未闭合", tail: "续段闭合**" },
    { source: "- [ ] # `literal\n  end`", title: "`literal", tail: "end`" },
  ])("keeps first-line task heading inline syntax from crossing into its following text: $title", ({ source, title, tail }) => {
    const view = render(<MarkdownRenderer content={source} isStreaming={isStreaming} />);
    const heading = view.getByRole("heading", { name: title, level: 1 });
    expect(heading.textContent).toBe(title);
    expect(view.container.textContent).toContain(tail);
    expect(view.container.querySelector("strong, code")).toBeNull();
  });

  it("uses the caller's math parser in a task heading", () => {
    const view = render(<MarkdownRenderer content="- [ ] ## $E=mc^2$" isStreaming={isStreaming} />);
    expect(view.container.querySelector("h2 .katex")).not.toBeNull();
    expect(view.container.querySelector('h2 annotation[encoding="application/x-tex"]')?.textContent).toBe("E=mc^2");
    expect(view.container.querySelector(".katex-error")).toBeNull();
  });

  it("projects the rendered custom task controls back into rich clipboard checkbox semantics", () => {
    const view = render(<MarkdownRenderer content={"- [ ] 待办\n- [x] 完成"} isStreaming={isStreaming} />);
    const before = view.container.innerHTML;
    const copied = readMarkdownClipboard(view.container)!;
    expect(copied["text/plain"]).toBe("- [ ] 待办\n- [x] 完成");
    const html = document.createElement("div");
    html.innerHTML = copied["text/html"];
    const checkboxes = [...html.querySelectorAll('input[type="checkbox"]')];
    expect(checkboxes.map((checkbox) => checkbox.hasAttribute("checked"))).toEqual([false, true]);
    expect(checkboxes.every((checkbox) => checkbox.hasAttribute("disabled"))).toBe(true);
    expect(html.querySelector("button, svg, .md-task-checkbox-wrap")).toBeNull();
    expect(view.container.innerHTML).toBe(before);
  });

  it("renders simple inline math with no other syntax", () => {
    const view = render(<MarkdownRenderer content="$x+y$" isStreaming={isStreaming} />);
    expect(view.container.querySelector(".katex")).not.toBeNull();
    expect(view.container.querySelector(".katex-error")).toBeNull();
  });

  it.each([1, 2, 3, 4, 5, 6])("assigns a navigable anchor to heading level %s", (level) => {
    const view = render(<MarkdownRenderer content={`${"#".repeat(level)} 标题\n\n[跳转](#标题)`} isStreaming={isStreaming} />);
    const heading = view.getByRole("heading", { name: "标题", level });
    const scroll = vi.fn();
    heading.scrollIntoView = scroll;
    fireEvent.click(view.getByRole("link", { name: "跳转" }));
    expect(scroll).toHaveBeenCalledWith({ behavior: "smooth", block: "start" });
    expect(document.activeElement).toBe(heading);
  });

  it("preserves a long inline code span containing backticks and math-looking text", () => {
    const literal = String.raw`code with \[x\] and \(y\) and $$z$$ and ` + "`tick`";
    const view = render(<MarkdownRenderer content={`\`\` ${literal} \`\``} isStreaming={isStreaming} />);
    expect(view.container.querySelector("code")?.textContent).toBe(literal);
    expect(view.container.querySelector(".katex")).toBeNull();
  });

  it("keeps an empty explicit target from becoming a file based on its label", () => {
    const view = render(<MarkdownRenderer content="[README.md]()" isStreaming={isStreaming} knownFilePaths={["README.md"]} />);
    expect(view.container.querySelector(".md-file-chip")).toBeNull();
  });
});

it("updates only each task's source label while streaming and preserves its control on settlement", () => {
  const view = render(<MarkdownRenderer content="- [ ] **第一项" isStreaming />);
  const first = view.getByRole("checkbox");
  const source = "- [ ] **第一项**\n- [x] 第二项\n\n  第二项补充段落";
  view.rerender(<MarkdownRenderer content={source} isStreaming />);
  expect(view.getByRole("checkbox", { name: "**第一项**" })).toBe(first);
  const second = view.getByRole("checkbox", { name: "第二项 第二项补充段落" });
  expect(second.getAttribute("aria-checked")).toBe("true");
  view.rerender(<MarkdownRenderer content={source} isStreaming={false} />);
  expect(view.getByRole("checkbox", { name: "**第一项**" })).toBe(first);
  expect(view.getByRole("checkbox", { name: "第二项 第二项补充段落" })).toBe(second);
  expect(view.getAllByRole("checkbox").every((task) => (task as HTMLButtonElement).disabled)).toBe(true);
});

describe("literal code source", () => {
  const literal = String.raw`[文件](C:\projects\demo\app.ts)
$$x$$
\[y\]
\(z\)`;
  const examples = [
    { name: "backtick fence", content: `\`\`\`text\n${literal}\n\`\`\`` },
    { name: "tilde fence", content: `~~~text\n${literal}\n~~~` },
    { name: "long fence containing a short fence", content: `\`\`\`\`text\n${literal}\n\`\`\`\n\`\`\`\`` },
    { name: "quoted fence", content: `> ~~~text\n${literal.split("\n").map((line) => `> ${line}`).join("\n")}\n> ~~~` },
    { name: "indented block", content: literal.split("\n").map((line) => `    ${line}`).join("\n") },
  ];
  it.each(examples)("keeps the original displayed/copied source in a $name", async ({ content, name }) => {
    const view = render(<MarkdownRenderer content={content} />);
    expect(view.container.querySelector("pre code")).not.toBeNull();
    expect(view.container.querySelector(".code-block-title")?.textContent).toBe(name === "indented block" ? "" : "纯文本");
    expect(view.container.querySelector(".katex")).toBeNull();
    expect(view.container.textContent).toContain(String.raw`C:\projects\demo\app.ts`);
    expect(view.container.textContent).not.toContain("minicode-local-file:");
    fireEvent.click(view.getByRole("button", { name: "复制代码" }));
    const expected = name === "long fence containing a short fence" ? `${literal}\n\`\`\`` : literal;
    await waitFor(() => expect(writeClipboard).toHaveBeenCalledWith(expected));
  });
});

it("settles a mixed streamed document to the same structures as a complete document", () => {
  const content = [
    "#### 文档标题", "", "正文 **粗体**、*斜体*、~~删除~~、$x+y$。", "",
    "| 名称 | 文件 |", "| --- | --- |", "| 控制条 | [第 13–14 行](page.html:13–14) |", "",
    "- [ ] 待办", "- [x] 完成", "", "> 引用段落", "",
    "```text", String.raw`$$literal$$ [例子](C:\demo\page.html)`, "```", "",
    "访问 https://example.com 或 [参考][ref]。", "", "[ref]: https://example.com/reference", "",
  ].join("\n");
  const shape = (element: HTMLElement) => Object.fromEntries([
    "h4", "strong", "em", "del", ".katex", "table", "thead", "tbody tr", "button[role=checkbox]",
    "blockquote", "pre", "a", ".md-file-chip", ".md-file-link-icon",
  ].map((selector) => [selector, element.querySelectorAll(selector).length]));
  const complete = render(<MarkdownRenderer content={content} />);
  const expected = shape(complete.container);
  complete.unmount();
  const streamed = render(<MarkdownRenderer content="" isStreaming />);
  for (let step = 1; step <= 8; step++) {
    streamed.rerender(<MarkdownRenderer content={content.slice(0, Math.ceil(content.length * step / 8))} isStreaming />);
  }
  streamed.rerender(<MarkdownRenderer content={content} isStreaming={false} />);
  expect(shape(streamed.container)).toEqual(expected);
  expect(streamed.getByRole("link", { name: "参考" }).getAttribute("href")).toBe("https://example.com/reference");
  expect(streamed.container.querySelector(".katex-error")).toBeNull();
});

it("keeps escaped and entity bold markers literal through streamed settlement", () => {
  const content = ["开始", "", String.raw`\*\*literal\*\* &ast;&ast;entity&ast;&ast;`, "", "前**加粗。**后", "", "结束"].join("\n");
  const streamed = render(<MarkdownRenderer content="" isStreaming />);
  for (let step = 1; step <= 8; step++) {
    streamed.rerender(<MarkdownRenderer content={content.slice(0, Math.ceil(content.length * step / 8))} isStreaming />);
  }
  streamed.rerender(<MarkdownRenderer content={content} isStreaming={false} />);
  expect([...streamed.container.querySelectorAll("p")].map((node) => node.textContent)).toEqual(["开始", "**literal** **entity**", "前加粗。后", "结束"]);
  expect([...streamed.container.querySelectorAll("strong")].map((node) => node.textContent)).toEqual(["加粗。"]);
});

// The ordinary and standalone streaming paths share the native LaTeX CodeSnippet.
describe.each([false, true])("LaTeX fenced previews, streaming=%s", (isStreaming) => {
  it.each(["math", "latex", "tex"])("previews a closed %s fence before settlement and retains source controls", (language) => {
    const source = String.raw`\begin{aligned}a&=\frac{1}{2}\\b&=\sum_{i=1}^3 i\end{aligned}`;
    const view = render(<MarkdownRenderer content={`\`\`\`${language}\n${source}\n\`\`\``} isStreaming={isStreaming} />);
    const root = view.container.querySelector<HTMLElement>("[data-code-block]")!;
    const original = root.querySelector<HTMLElement>(":scope > [data-code-block-source]")!;
    const preview = root.querySelector<HTMLElement>("[data-code-block-preview]")!;
    expect(root.getAttribute("data-source-visible")).toBe("false");
    expect(original.hidden).toBe(true);
    expect(original.hasAttribute("inert")).toBe(true);
    expect(preview.hidden).toBe(false);
    expect(preview.querySelector(".katex-display")).not.toBeNull();
    expect(preview.querySelector(".katex-error")).toBeNull();
    expect(preview.querySelector("[data-math-source]")?.getAttribute("data-math-source")).toBe(source);
    expect(view.getByRole("button", { name: "显示源码" }).querySelector('[data-source-icon="code-light-16"]')).not.toBeNull();
    expect(view.getByRole("button", { name: /自动换行/ })).not.toBeNull();
    fireEvent.click(view.getByRole("button", { name: "显示源码" }));
    expect(original.hidden).toBe(false);
    expect(original.hasAttribute("inert")).toBe(false);
    expect(original.textContent).toBe(source);
    expect(preview.hidden).toBe(true);
    expect(preview.hasAttribute("inert")).toBe(true);
    expect(view.getByRole("button", { name: "显示预览" }).querySelector('[data-source-icon="eye-light-16"]')).not.toBeNull();
    fireEvent.click(view.getByRole("button", { name: "显示预览" }));
    expect(preview.hidden).toBe(false);
  });

  it.each([String.raw`\frac{1`, String.raw`\begin{noSuchEnvironment}x\end{noSuchEnvironment}`])("falls back to readable source for invalid LaTeX without losing controls: %s", (source) => {
    const view = render(<MarkdownRenderer content={`\`\`\`latex\n${source}\n\`\`\`\n\n\`\`\`math\nE=mc^2\n\`\`\``} isStreaming={isStreaming} />);
    const roots = view.container.querySelectorAll<HTMLElement>("[data-code-block]");
    const fallback = roots[0].querySelector<HTMLElement>("[data-code-block-preview] [data-code-block-source]")!;
    expect(fallback.textContent).toBe(source);
    expect(fallback.getAttribute("dir")).toBe("ltr");
    expect(fallback.getAttribute("data-markdown-copy")).toBe("code-block");
    expect(roots[0].querySelector(".katex-error")).toBeNull();
    expect(roots[1].querySelector(".katex-display")).not.toBeNull();
    expect(roots[0].querySelector(":scope > [data-code-block-source]")?.hasAttribute("hidden")).toBe(true);
    fireEvent.click(view.getAllByRole("button", { name: "显示源码" })[0]);
    expect(roots[0].getAttribute("data-source-visible")).toBe("true");
  });

  it.each(["", String.raw`\documentclass{article}\begin{document}Hello\end{document}`, String.raw`\begin {document}x\end{document}`])("keeps empty or document LaTeX as ordinary source: %s", (source) => {
    const view = render(<MarkdownRenderer content={`\`\`\`latex\n${source}\n\`\`\``} isStreaming={isStreaming} />);
    expect(view.container.querySelector("[data-code-block-preview]")).toBeNull();
    expect(view.queryByRole("button", { name: "显示源码" })).toBeNull();
    expect(view.container.querySelector("pre code")?.textContent).toBe(source);
  });

  it("keeps macros local and blocks untrusted HTML in previews", () => {
    const sources = [String.raw`\gdef\LocalMacro{A}\LocalMacro`, String.raw`\LocalMacro`, String.raw`\htmlClass{injectedFromLatex}{x}+\href{javascript:alert(1)}{y}`];
    const view = render(<MarkdownRenderer content={sources.map(source => `\`\`\`latex\n${source}\n\`\`\``).join("\n\n")} isStreaming={isStreaming} />);
    const roots = view.container.querySelectorAll<HTMLElement>("[data-code-block]");
    expect(roots[0].querySelector("[data-code-block-preview] .katex")).not.toBeNull();
    expect(roots[1].querySelector("[data-code-block-preview] [data-code-block-source]")?.textContent).toBe(sources[1]);
    expect(roots[2].querySelector(".injectedFromLatex")).toBeNull();
    expect(roots[2].querySelector('a[href^="javascript:"]')).toBeNull();
  });

  it("copies the complete authored source while a delimited formula is previewed", async () => {
    const source = "\\[\n  E=mc^2\n\\]";
    const view = render(<MarkdownRenderer content={`\`\`\`latex\n${source}\n\`\`\``} isStreaming={isStreaming} />);
    expect(view.container.querySelector("[data-code-block-preview] [data-math-source]")?.getAttribute("data-math-source")).toBe("E=mc^2");
    fireEvent.click(view.getByRole("button", { name: "复制代码" }));
    await waitFor(() => expect(writeClipboard).toHaveBeenCalledWith(source));
    expect(view.getByRole("button", { name: "已复制" })).not.toBeNull();
  });
});

it.each([
  { name: "quote", opening: "> ```latex\n> E=mc^2", closing: "\n> ```", selector: "blockquote" },
  { name: "list", opening: "- task\n\n  ```latex\n  E=mc^2", closing: "\n  ```", selector: "li" },
  { name: "nested quote/list", opening: "> - task\n>\n>   ~~~math\n>   E=mc^2", closing: "\n>   ~~~", selector: "blockquote li" },
])("previews a closed $name fence in its original container while the turn continues", ({ opening, closing, selector }) => {
  const view = render(<MarkdownRenderer content={opening} isStreaming />);
  expect(view.container.querySelector(`${selector} .katex`)).toBeNull();
  expect(view.container.querySelector(`${selector} pre code`)?.textContent).toBe("E=mc^2");
  expect(view.queryByRole("button", { name: "复制代码" })).toBeNull();
  view.rerender(<MarkdownRenderer content={opening + closing} isStreaming />);
  expect(view.container.querySelector(`${selector} [data-code-block-preview] .katex-display`)).not.toBeNull();
  expect(view.getByRole("button", { name: "复制代码" })).not.toBeNull();
  expect(view.container.querySelectorAll(selector)).toHaveLength(1);
  view.rerender(<MarkdownRenderer content={opening + closing} isStreaming={false} />);
  expect(view.container.querySelector(`${selector} [data-code-block-preview] .katex-display`)).not.toBeNull();
});

it("treats an unterminated settled or historical LaTeX fence as complete content", () => {
  const content = "```latex\nE=mc^2";
  const view = render(<MarkdownRenderer content={content} isStreaming />);
  expect(view.container.querySelector(".katex")).toBeNull();
  expect(view.queryByRole("button", { name: "复制代码" })).toBeNull();
  view.rerender(<MarkdownRenderer content={content} isStreaming={false} />);
  expect(view.container.querySelector("[data-code-block-preview] .katex-display")).not.toBeNull();
  expect(view.getByRole("button", { name: "复制代码" })).not.toBeNull();
  view.unmount();
  const cold = render(<MarkdownRenderer content={content} />);
  expect(cold.container.querySelector("[data-code-block-preview] .katex-display")).not.toBeNull();
});

it("does not keep an earlier unterminated quote fence open after outside prose arrives", () => {
  const content = "> ```latex\n> E=mc^2\n\nOutside the quote.";
  const view = render(<MarkdownRenderer content={content} isStreaming />);
  expect(view.container.querySelector("blockquote [data-code-block-preview] .katex-display")).not.toBeNull();
  expect(view.getByText("Outside the quote.")).not.toBeNull();
});

it("FE-MARKDOWN-BLOCK-AUTO-DIRECTION: applies dir=\"auto\" to Markdown root and ordinary blocks while keeping li inheriting and code blocks ltr", () => {
  const mixed = `## العنوان المختلط

English introduction with \`rtl_code\`.

- العربية: بند أول.

  3. עברית: שלב ראשון.
     - العربية: بند متداخل.

> العربية: اقتباس أول.
>
> English quote continuation.

- [x] العربية: مهمة مكتملة.
- [ ] עברית: משימה פתוחה.

\`\`\`ts
const keep = "ltr";
\`\`\`

English ending.`;

  const view = render(<MarkdownRenderer content={mixed} allowWideBlocks />);
  const root = view.container.querySelector(".md-body") as HTMLElement;
  expect(root.getAttribute("dir")).toBe("auto");

  const headings = [...view.container.querySelectorAll("h2")];
  const paragraphs = [...view.container.querySelectorAll("p")];
  const uls = [...view.container.querySelectorAll("ul")];
  const ols = [...view.container.querySelectorAll("ol")];
  const blockquotes = [...view.container.querySelectorAll("blockquote")];
  const lis = [...view.container.querySelectorAll("li")];

  expect(headings.length).toBe(1);
  expect(paragraphs.length).toBeGreaterThanOrEqual(4);
  expect(uls.length).toBe(3);
  expect(ols.length).toBe(1);
  expect(blockquotes.length).toBe(1);
  expect(lis.length).toBe(5);

  for (const el of [...headings, ...paragraphs, ...uls, ...ols, ...blockquotes]) {
    expect(el.getAttribute("dir")).toBe("auto");
  }
  for (const li of lis) {
    expect(li.getAttribute("dir")).toBeNull();
  }

  expect(ols[0].getAttribute("start")).toBe("3");
  expect(ols[0].className).toContain("md-ordered-list");
  expect(uls[0].className).toContain("md-unordered-list");
  expect(uls[1].className).toContain("md-unordered-list");
  expect(uls[2].className).toContain("md-task-list");

  const checkboxes = [...view.container.querySelectorAll<HTMLButtonElement>('[role="checkbox"]')];
  expect(checkboxes).toHaveLength(2);
  expect(checkboxes.map((cb) => [cb.disabled, cb.getAttribute("aria-checked")])).toEqual([
    [true, "true"],
    [true, "false"],
  ]);

  expect(view.container.querySelector(".md-inline-code")?.getAttribute("dir")).toBe("ltr");
  expect(view.container.querySelector("[data-code-block-source] pre")?.getAttribute("dir")).toBe("ltr");

  // Explicit direction prop overrides root and block defaults consistently
  view.rerender(<MarkdownRenderer content={mixed} direction="ltr" allowWideBlocks />);
  expect((view.container.querySelector(".md-body") as HTMLElement).getAttribute("dir")).toBe("ltr");
  expect((view.container.querySelector("p") as HTMLElement).getAttribute("dir")).toBe("ltr");
  expect((view.container.querySelector("ol") as HTMLElement).getAttribute("dir")).toBe("ltr");
});

it("resolves heading links accurately across suffix-collision orders and scopes per message", () => {
  const scrollCalls: HTMLElement[] = [];
  const origScroll = HTMLElement.prototype.scrollIntoView;
  HTMLElement.prototype.scrollIntoView = function () { scrollCalls.push(this); };
  try {
    // 1. Alpha -> Alpha-2 -> Alpha: 3rd heading receives alpha-3 and #alpha-3 must hit it.
    const orderA = `[Go 1](#alpha) · [Go 2](#alpha-2) · [Go 3](#alpha-3)\n\n## Alpha\n\nFirst\n\n## Alpha-2\n\nSecond\n\n## Alpha\n\nThird`;
    // 2. Alpha -> Alpha -> Alpha-2: 2nd hits alpha-2, 3rd receives alpha-2-2 and #alpha-2-2 must hit it.
    const orderB = `[Go B1](#alpha) · [Go B2](#alpha-2) · [Go B3](#alpha-2-2)\n\n## Alpha\n\nB First\n\n## Alpha\n\nB Second\n\n## Alpha-2\n\nB Third`;

    const view = render(
      <>
        <div data-testid="msg-a"><MarkdownRenderer content={orderA} /></div>
        <div data-testid="msg-b"><MarkdownRenderer content={orderB} /></div>
      </>,
    );

    const msgA = view.getByTestId("msg-a");
    const headingsA = [...msgA.querySelectorAll<HTMLElement>("h2")];
    expect(headingsA.map((h) => h.id.replace(/^md-[^-]+-p\d+-/, ""))).toEqual(["alpha", "alpha-2", "alpha-3"]);

    for (const [label, target] of [["Go 1", headingsA[0]], ["Go 2", headingsA[1]], ["Go 3", headingsA[2]]] as const) {
      fireEvent.click(view.getByRole("link", { name: label }));
      expect(document.activeElement).toBe(target);
      expect(scrollCalls.at(-1)).toBe(target);
    }

    const msgB = view.getByTestId("msg-b");
    const headingsB = [...msgB.querySelectorAll<HTMLElement>("h2")];
    expect(headingsB.map((h) => h.id.replace(/^md-[^-]+-p\d+-/, ""))).toEqual(["alpha", "alpha-2", "alpha-2-2"]);

    for (const [label, target] of [["Go B1", headingsB[0]], ["Go B2", headingsB[1]], ["Go B3", headingsB[2]]] as const) {
      fireEvent.click(view.getByRole("link", { name: label }));
      expect(document.activeElement).toBe(target);
      expect(scrollCalls.at(-1)).toBe(target);
    }
  } finally {
    HTMLElement.prototype.scrollIntoView = origScroll;
  }
});

it("wires content font variables into markdown tables and ordinary web links", () => {
  const { readFileSync } = require("node:fs") as typeof import("node:fs");
  const { resolve } = require("node:path") as typeof import("node:path");
  const cellsCss = readFileSync(resolve(__dirname, "../cells/cells.css"), "utf-8");
  const utilitiesCss = readFileSync(resolve(__dirname, "../../styles/utilities.css"), "utf-8");
  expect(cellsCss).toMatch(/\.md-prose \.md-table\s*\{[^}]*font-family:\s*var\(--font-prose,\s*var\(--font-content,\s*var\(--font-ui\)\)\)/s);
  expect(utilitiesCss).toMatch(/\.md-body \.md-web-link,\s*\.md-body a\.md-text-link\s*\{[^}]*font-family:\s*var\(--font-prose,\s*var\(--font-content,\s*var\(--font-ui\)\)\)/s);
});

it("W10APP-03: renders ::created-thread card navigation, cross-thread picker/blocker, deep-link parser, and SideChat inheritance", async () => {
  const { screen: tlScreen } = await import("@testing-library/react");
  const { ThreadReferencePicker, ThreadReferenceStrip } = await import("../../composer/ThreadReferencePicker");
  const {
    addThreadReference,
    formatThreadReferencesPromptBlock,
    getSideChatParentBoundary,
    getThreadReferences,
    parseThreadDeepLinks,
    resetThreadReferencesForTests,
    validateThreadReferencesAvailability,
  } = await import("../../lib/thread-references");
  const { openNewSideChat } = await import("../openSideChat");
  const { useAppStore } = await import("../../stores");

  resetThreadReferencesForTests();
  const requestSwitch = vi.fn();
  const originalSwitch = useAppStore.getState().requestConversationSwitch;
  useAppStore.setState({
    conversationId: "conv-main",
    workingDirectory: "/repo",
    conversations: [
      { id: "conv-main", title: "Current Thread", workspaceRoot: "/repo", updatedAt: 300 } as never,
      { id: "conv-pinned", title: "Pinned Architecture", workspaceRoot: "/repo", pinned: true, updatedAt: 200 } as never,
      { id: "conv-other", title: "Other Bugfix", workspaceRoot: "/repo", updatedAt: 100 } as never,
      { id: "conv-child-9", title: "Child Investigation", workspaceRoot: "/repo", updatedAt: 250 } as never,
    ],
    runtimeCapabilities: null,
    requestConversationSwitch: requestSwitch,
  });

  try {
    // 1. ::created-thread directive renders clickable card that switches thread
    const md = render(
      <MarkdownRenderer content='::created-thread{threadId="conv-child-9" title="Child Investigation" workspace="/repo"}' />,
    );
    const createdCard = tlScreen.getByTestId("created-thread-card");
    expect(createdCard.textContent).toContain("Child Investigation");
    fireEvent.click(createdCard);
    expect(requestSwitch).toHaveBeenCalledWith("conv-child-9");
    md.unmount();

    // 2. Deep-link parser handles codex://threads & minicode://threads & dedupes / excludes self
    const links = parseThreadDeepLinks("See codex://threads/conv-pinned and minicode://threads/conv-other?hostId=ssh-1");
    expect(links).toHaveLength(2);
    expect(links[0]).toMatchObject({ scheme: "codex", threadId: "conv-pinned" });
    expect(links[1]).toMatchObject({ scheme: "minicode", threadId: "conv-other", hostId: "ssh-1" });
    expect(addThreadReference("conv-main", { threadId: "conv-main", hostId: "local", title: "Self", source: "paste" }, "conv-main")).toBe(false);

    // 3. ThreadReferencePicker shows Pinned + Other sections and adds reference; Strip shows honest toolUnavailable blocker
    const pickerView = render(
      <div>
        <ThreadReferencePicker open ownerKey="conv-main" currentConversationId="conv-main" onClose={vi.fn()} />
        <ThreadReferenceStrip ownerKey="conv-main" isEphemeral />
      </div>,
    );
    expect(tlScreen.getByTestId("thread-picker-pinned-chats").textContent).toContain("Pinned Architecture");
    expect(tlScreen.getByTestId("thread-picker-other-chats").textContent).toContain("Other Bugfix");
    fireEvent.click(tlScreen.getByText("Pinned Architecture"));
    expect(getThreadReferences("conv-main")).toHaveLength(1);
    expect(tlScreen.getByTestId("thread-reference-unavailable-blocker").getAttribute("data-error-code")).toBe("composer.threadReferences.toolUnavailable");
    expect(formatThreadReferencesPromptBlock(getThreadReferences("conv-main"))).toContain("<referenced_threads>");
    // W10FW9A-08: Fail-Closed when capabilities inventory lacks read_thread, allow when present or when refs empty
    expect(validateThreadReferencesAvailability(getThreadReferences("conv-main"), {
      tools: [{ name: "read_file" }, { name: "web_search" }],
    })).toMatchObject({
      allowed: false,
      code: "composer.threadReferences.toolUnavailable",
    });
    expect(validateThreadReferencesAvailability(getThreadReferences("conv-main"), {
      feature_flags: { read_thread: { enabled: false } },
    })).toMatchObject({
      allowed: false,
      code: "composer.threadReferences.toolUnavailable",
    });
    expect(validateThreadReferencesAvailability(getThreadReferences("conv-main"), {
      tools: [{ name: "mcp__codex_app__read_thread" }],
    })).toEqual({ allowed: true });
    expect(validateThreadReferencesAvailability([], {
      tools: [{ name: "read_file" }],
    })).toEqual({ allowed: true });
    pickerView.unmount();

    // 4. SideChat inherits parent threadReferences & formats Codex-canonical Parent chat boundary instruction (W10FW9A-09)
    const { buildParentChatBoundaryInstruction } = await import("../../lib/thread-references");
    const { isCodexAppToolRecord } = await import("../tool-calls/renderers/CodexAppToolCard");
    const sideId = openNewSideChat({
      conversationId: "conv-main",
      workspaceRoot: "/repo",
      permissionMode: "confirm",
    });
    expect(getThreadReferences(sideId).map((r) => r.threadId)).toEqual(["conv-pinned"]);
    const boundary = getSideChatParentBoundary(sideId)!;
    expect(boundary).toMatchObject({ parentThreadId: "conv-main" });
    const instruction = buildParentChatBoundaryInstruction(boundary);
    expect(instruction).toContain('Parent chat: {"threadId":"conv-main","hostId":"local"}');
    expect(instruction).toContain("Sending a message requires explicit user authorization in this side conversation.");
    for (const toolName of [
      "wait_threads", "send_message_to_thread", "fork_thread", "handoff_thread",
      "get_handoff_status", "set_thread_archived", "set_thread_title", "set_thread_pinned",
      "create_project", "move_thread_to_project", "read_thread_terminal", "read_settings", "write_settings",
    ]) {
      expect(isCodexAppToolRecord({ name: toolName, args: {} })).toBe(true);
    }
  } finally {
    resetThreadReferencesForTests();
    useAppStore.setState({ requestConversationSwitch: originalSwitch });
  }
});
