/* @vitest-environment jsdom */
import { afterEach, describe, expect, it } from "vitest";
import sourceCases from "../../tests/fixtures/codex-markdown-clipboard.json";
import { readMarkdownClipboard, writeMarkdownSelection } from "./markdown-clipboard";

afterEach(() => { document.body.replaceChildren(); document.getSelection()?.removeAllRanges(); });

describe("actual Codex semantic clipboard fixtures", () => {
  for (const { name, html, expected } of sourceCases.fixtures) it(name, () => {
    const root = document.createElement("div"); root.innerHTML = html; document.body.append(root);
    const before = root.innerHTML;
    expect(readMarkdownClipboard(root)).toEqual(expected === null ? null : { "text/plain": expected.plainText, "text/html": expected.htmlText });
    expect(root.innerHTML).toBe(before);
  });

  it("matches 49173 oSqm.W for nested highlighted tokens without leaking styles or controls", () => {
    const root = document.createElement("div");
    root.innerHTML = '<p>Text</p><div data-markdown-copy="code-block" data-markdown-copy-text="const value = 1;&#10;console.log(value);">'
      + '<button data-markdown-copy="exclude">Copy</button><pre><code data-markdown-copy-content><span class="code-line">'
      + '<span style="color:#a22">const </span>value = 1;</span>\n<span>console.log(value);</span></code></pre></div>';
    document.body.append(root);
    expect(readMarkdownClipboard(root)).toEqual({
      "text/plain": "Text\nconst value = 1;\nconsole.log(value);",
      "text/html": '<p>Text</p><pre dir="ltr"><code><span><span>const </span>value = 1;</span>\n<span>console.log(value);</span></code></pre>',
    });
  });

  it("uses a visible source for a cross-block selection and the declared language for the fallback", () => {
    const root = document.createElement("div");
    root.innerHTML = '<p>Before</p><div data-markdown-copy="code-block" data-language="ts" data-source-visible data-markdown-copy-text="UNSELECTED">'
      + '<div data-code-block-source hidden><code>HIDDEN</code></div><div data-code-block-source><code>visible tail</code></div></div>';
    document.body.append(root);
    const range = document.createRange();
    range.setStart(root.querySelector("p")!.firstChild!, 0);
    range.setEnd(root.querySelector("[data-code-block-source]:not([hidden]) code")!.firstChild!, 7);
    expect(selectedClipboard(root, range)).toEqual({ plain: "Before\nvisible", html: '<p>Before</p><pre dir="ltr"><code>visible</code></pre>' });
    root.querySelector("[data-source-visible]")!.removeAttribute("data-source-visible");
    expect(readMarkdownClipboard(root)?.["text/html"]).toBe('<p>Before</p><pre dir="ltr"><code data-language="ts">UNSELECTED</code></pre>');
  });

  it("copies the actual selection and expands a partially selected math expression", () => {
    const root = document.createElement("div");
    root.innerHTML = '<p>Prefix <span class="katex"><annotation encoding="application/x-tex">x^2</annotation><span>rendered</span></span> suffix</p>';
    document.body.append(root);
    const text = root.querySelector(".katex span")!.firstChild!;
    const range = document.createRange(); range.setStart(text, 1); range.setEnd(text, 3);
    document.getSelection()!.addRange(range);
    const result = new Map<string, string>();
    expect(writeMarkdownSelection(root, { setData: (type: string, value: string) => result.set(type, value) } as DataTransfer)).toBe(true);
    expect(result.get("text/plain")).toBe("\\(x^2\\)");
    expect(result.get("text/html")).toContain('data-math-source="x^2"');
    expect(root.textContent).toContain("rendered");
  });

  it("leaves text editing and selections outside the answer to their actual owner", () => {
    const root = document.createElement("div"); root.innerHTML = '<div contenteditable="true">draft</div>';
    document.body.append(root);
    const range = document.createRange(); range.selectNodeContents(root.firstChild!);
    document.getSelection()!.addRange(range);
    const result = new Map<string, string>();
    const data = { setData: (type: string, value: string) => result.set(type, value) } as DataTransfer;
    expect(writeMarkdownSelection(root, data)).toBe(false);
    document.getSelection()!.removeAllRanges();
    const elsewhere = document.createElement("p"); elsewhere.textContent = "other answer"; document.body.append(elsewhere);
    range.selectNodeContents(elsewhere); document.getSelection()!.addRange(range);
    expect(writeMarkdownSelection(root, data)).toBe(false);
    expect(result.size).toBe(0);
  });

  it("preserves rendered pre-wrap newlines as semantic HTML breaks without changing the source DOM", () => {
    const root = document.createElement("div");
    root.style.whiteSpace = "pre-wrap";
    root.textContent = "第一行\nsecond & <literal>\n最后一行";
    document.body.append(root);
    const before = root.outerHTML;
    expect(readMarkdownClipboard(root)).toEqual({ "text/plain": root.textContent,
      "text/html": "第一行<br>second &amp; &lt;literal&gt;<br>最后一行" });
    expect(root.outerHTML).toBe(before);
  });

  it("preserves only the selected soft breaks when the range begins and ends within text nodes", () => {
    const root = document.createElement("div");
    root.style.whiteSpace = "pre-wrap";
    root.innerHTML = "first\nsecond<br>third";
    document.body.append(root);
    const range = document.createRange();
    range.setStart(root.firstChild!, 2);
    range.setEnd(root.lastChild!, 3);
    document.getSelection()!.addRange(range);
    const result = new Map<string, string>();
    expect(writeMarkdownSelection(root, { setData: (type: string, value: string) => result.set(type, value) } as DataTransfer)).toBe(true);
    expect(result.get("text/plain")).toBe("rst\nsecond\nthi");
    expect(result.get("text/html")).toBe("rst<br>second<br>thi");
    expect(root.innerHTML).toBe("first\nsecond<br>third");
  });

  it("keeps code newlines inside code semantics and excludes rendered controls", () => {
    const root = document.createElement("div");
    root.innerHTML = '<p style="white-space: pre-wrap">one\ntwo</p><pre data-markdown-copy="code-block"><code>x\ny</code></pre>'
      + '<code data-markdown-copy="inline-code" style="white-space: pre-wrap">a\nb</code>'
      + '<span data-markdown-copy="exclude" style="white-space: pre-wrap">ignored\ncontrol</span>';
    document.body.append(root);
    const html = document.createElement("div");
    html.innerHTML = readMarkdownClipboard(root)!["text/html"];
    expect(html.querySelector("p")?.innerHTML).toBe("one<br>two");
    expect(html.querySelector("pre > code")?.textContent).toBe("x\ny");
    expect(html.querySelector("pre br")).toBeNull();
    expect(html.querySelector("code[dir=ltr]")?.textContent).toBe("a\nb");
    expect(html.querySelector("code[dir=ltr] br")).toBeNull();
    expect(html.textContent).not.toContain("ignored");
  });
});

function selectedClipboard(root: HTMLElement, range: Range): { plain: string; html: string } {
  document.getSelection()!.removeAllRanges();
  document.getSelection()!.addRange(range);
  const result = new Map<string, string>();
  expect(writeMarkdownSelection(root, { setData: (type: string, value: string) => result.set(type, value) } as DataTransfer)).toBe(true);
  return { plain: result.get("text/plain")!, html: result.get("text/html")! };
}

describe("source code selection clipboard", () => {
  it("preserves partial first/last lines and Unicode across highlighted tokens without legacy line numbers", () => {
    const root = document.createElement("div");
    root.innerHTML = '<pre data-markdown-copy="code-block"><code><span class="code-line-group block">'
      + '<span class="block"><span aria-hidden="true" class="code-theme-line-number">1</span><span>// AUDIT_</span><span>CODE</span></span>'
      + '<span class="block"><span aria-hidden="true" class="code-theme-line-number">2</span><span>  const emoji = </span><span>"中国👩‍💻";</span></span>'
      + '</span></code></pre>';
    document.body.append(root);
    const lines = root.querySelectorAll(".code-line-group > .block");
    const range = document.createRange();
    range.setStart(lines[0].children[1].firstChild!, 3);
    range.setEnd(lines[1].children[2].firstChild!, 8);
    const before = root.innerHTML;
    const copied = selectedClipboard(root, range);
    expect(copied.plain).toBe('AUDIT_CODE\n  const emoji = "中国👩‍💻');
    const html = document.createElement("div"); html.innerHTML = copied.html;
    expect(html.querySelector("pre > code")?.textContent).toBe(copied.plain);
    expect(html.querySelector("span, button")).toBeNull();
    expect(root.innerHTML).toBe(before);
  });

  it("preserves blank lines, indentation and the 64/65 group boundary in literal source DOM", () => {
    const source = Array.from({ length: 66 }, (_, index) => index === 63 ? "" : "  中国👩‍💻 line " + (index + 1)).join("\n") + "\n";
    const root = document.createElement("div"), pre = document.createElement("pre"), code = document.createElement("code");
    pre.setAttribute("data-markdown-copy", "code-block");
    pre.setAttribute("data-markdown-copy-text", source);
    const lines = source.split("\n");
    const textNodes: Text[] = [];
    for (let offset = 0; offset < lines.length; offset += 64) {
      const group = document.createElement("span"); group.className = "code-line-group block";
      for (let index = offset; index < Math.min(offset + 64, lines.length); index++) {
        const line = document.createElement("span"); line.className = "code-line block";
        const text = document.createTextNode(lines[index] + (index < lines.length - 1 ? "\n" : ""));
        textNodes.push(text); line.append(text); group.append(line);
      }
      code.append(group);
    }
    pre.append(code); root.append(pre); document.body.append(root);
    const range = document.createRange();
    range.setStart(textNodes[62], 2);
    range.setEnd(textNodes[65], 8);
    const copied = selectedClipboard(root, range);
    expect(copied.plain).toBe(lines[62].slice(2) + "\n\n" + lines[64] + "\n" + lines[65].slice(0, 8));
    expect(code.textContent).toBe(source);
    const html = document.createElement("div"); html.innerHTML = copied.html;
    expect(html.querySelector("pre > code")?.textContent).toBe(copied.plain);
  });

  it("does not trim a selected single line or trailing source newline", () => {
    const root = document.createElement("div");
    root.innerHTML = '<pre data-markdown-copy="code-block"><code>  let value = 1;\n</code><span aria-hidden="true">ignored</span><button data-markdown-copy="exclude">Copy</button></pre>';
    document.body.append(root);
    const text = root.querySelector("code")!.firstChild!;
    const range = document.createRange(); range.selectNodeContents(text);
    expect(selectedClipboard(root, range).plain).toBe("  let value = 1;\n");
    range.setEnd(text, 16);
    expect(selectedClipboard(root, range).plain).toBe("  let value = 1;");
  });

  it("does not copy toolbar or aria-hidden text when an element boundary surrounds source", () => {
    const root = document.createElement("div");
    root.innerHTML = '<pre data-markdown-copy="code-block"><span data-markdown-copy="exclude">Copy</span><code>a\nb</code><span aria-hidden="true">999</span></pre>';
    document.body.append(root);
    const range = document.createRange(); range.selectNodeContents(root.querySelector("pre")!);
    expect(selectedClipboard(root, range).plain).toBe("a\nb");
  });

  it.each(["code to prose", "prose to code"] as const)("keeps clipped source when the selection crosses %s", direction => {
    const root = document.createElement("div");
    const source = "UNSELECTED_HEAD\n  VALUE中国👩‍💻\nUNSELECTED_TAIL";
    root.innerHTML = '<p>PROSE_BEFORE extra</p><div data-markdown-copy="code-block"><button data-markdown-copy="exclude">Copy</button>'
      + '<pre data-markdown-copy="code-block"><code data-markdown-copy-content><span>UNSELECTED_HEAD\n</span>'
      + '<span>  VALUE中国👩‍💻\n</span><span aria-hidden="true">HIDDEN</span><span>UNSELECTED_TAIL</span></code></pre>'
      + '</div><p>PROSE_AFTER suffix</p>';
    root.querySelector("div")!.setAttribute("data-markdown-copy-text", source);
    root.querySelector("pre")!.setAttribute("data-markdown-copy-text", source);
    document.body.append(root);
    const value = root.querySelectorAll("code > span")[1].firstChild!;
    const paragraphs = root.querySelectorAll("p");
    const range = document.createRange();
    if (direction === "code to prose") {
      range.setStart(value, 2);
      range.setEnd(paragraphs[1].firstChild!, 5);
    } else {
      range.setStart(paragraphs[0].firstChild!, 6);
      range.setEnd(value, 5);
    }
    const before = root.innerHTML;
    const copied = selectedClipboard(root, range);
    const expectedCode = direction === "code to prose" ? "VALUE中国👩‍💻\nUNSELECTED_TAIL" : "UNSELECTED_HEAD\n  VAL";
    expect(copied.plain).toBe(direction === "code to prose" ? expectedCode + "\nPROSE" : "BEFORE extra\n" + expectedCode);
    const html = document.createElement("div"); html.innerHTML = copied.html;
    expect(html.querySelectorAll("pre")).toHaveLength(1);
    expect(html.querySelector("pre > code")?.textContent).toBe(expectedCode);
    expect(html.querySelector("button, [data-markdown-copy-text]")).toBeNull();
    expect(html.textContent).not.toContain("HIDDEN");
    expect(root.innerHTML).toBe(before);
  });
});

describe("Markdown table clipboard alignment", () => {
  it("preserves cell alignment in whole-response and clipped-selection HTML without copying presentation styles", () => {
    const root = document.createElement("div");
    root.innerHTML = '<table><thead><tr><th align="left" style="color:red">LEFT</th><th align="center">CENTER</th><th align="right">RIGHT</th></tr></thead>'
      + '<tbody><tr><td align="left">one</td><td align="center">two</td><td align="right" style="color:blue">three</td></tr></tbody></table>';
    document.body.append(root);
    const whole = readMarkdownClipboard(root)!;
    expect(whole["text/plain"]).toBe("LEFT\tCENTER\tRIGHT\none\ttwo\tthree");
    const paragraph = document.createElement("p"); paragraph.textContent = "AFTER suffix"; root.append(paragraph);
    const range = document.createRange(); range.setStart(root.querySelector("th")!.firstChild!, 1); range.setEnd(paragraph.firstChild!, 5);
    const before = root.innerHTML;
    for (const value of [whole["text/html"], selectedClipboard(root, range).html]) {
      const html = document.createElement("div"); html.innerHTML = value;
      expect(Array.from(html.querySelectorAll("th, td"), cell => cell.getAttribute("align")))
        .toEqual(["left", "center", "right", "left", "center", "right"]);
      expect(html.querySelector("[style]")).toBeNull();
    }
    expect(root.innerHTML).toBe(before);
  });
});

describe("Codex rich selection ancestors", () => {
  for (const tag of ["strong", "em", "del", "b", "i", "kbd", "s", "sub", "sup", "u"]) it("restores a partially selected " + tag + " ancestor", () => {
    const root = document.createElement("div"); root.innerHTML = "<p>before <" + tag + ">unselected selected tail</" + tag + "> after</p>";
    document.body.append(root);
    const node = root.querySelector(tag)!.firstChild!;
    const range = document.createRange(); range.setStart(node, 11); range.setEnd(node, 19);
    const before = root.innerHTML;
    expect(selectedClipboard(root, range)).toEqual({ plain: "selected", html: "<" + tag + ">selected</" + tag + ">" });
    expect(root.innerHTML).toBe(before);
  });

  it("restores nested safe link/code/em wrappers without attributes or unselected siblings", () => {
    const root = document.createElement("div");
    root.innerHTML = '<p><a href="https://example.test/docs" title="Docs" onclick="invalid"><strong><em><code data-markdown-copy="inline-code">before value() after</code></em></strong></a></p>';
    document.body.append(root);
    const text = root.querySelector("code")!.firstChild!;
    const range = document.createRange(); range.setStart(text, 7); range.setEnd(text, 14);
    expect(selectedClipboard(root, range)).toEqual({ plain: "value()", html: '<a href="https://example.test/docs" title="Docs"><strong><em><code dir="ltr">value()</code></em></strong></a>' });
  });

  it("restores a selected ordered-list slice and its first selected number without changing plain numbering", () => {
    const root = document.createElement("div");
    root.innerHTML = '<ol start="3"><li>THREE</li><li value="7">SEVEN</li><li>EIGHT</li></ol>';
    document.body.append(root);
    const items = root.querySelectorAll("li");
    const range = document.createRange(); range.setStart(items[1].firstChild!, 1); range.setEnd(items[2].firstChild!, 3);
    expect(selectedClipboard(root, range)).toEqual({ plain: "EVEN\nEIG", html: '<ol start="7"><li value="7">EVEN</li><li>EIG</li></ol>' });
  });

  it("retains reversed-list numbering and explicit item values in the selected HTML", () => {
    const root = document.createElement("div");
    root.innerHTML = '<ol reversed><li>THREE</li><li>TWO</li><li value="8">EIGHT</li></ol>';
    document.body.append(root);
    const items = root.querySelectorAll("li");
    const range = document.createRange(); range.setStart(items[1].firstChild!, 0); range.setEnd(items[2].firstChild!, 5);
    expect(selectedClipboard(root, range).html).toBe('<ol start="2" reversed=""><li>TWO</li><li value="8">EIGHT</li></ol>');
  });

  it("restores a whole selected single list item but keeps a partial word selection inline", () => {
    const root = document.createElement("div"); root.innerHTML = '<ol start="3"><li><strong>THREE</strong></li><li>FOUR</li></ol>';
    document.body.append(root);
    const text = root.querySelector("strong")!.firstChild!;
    const range = document.createRange(); range.selectNodeContents(text);
    expect(selectedClipboard(root, range)).toEqual({ plain: "THREE", html: '<ol start="3"><li><strong>THREE</strong></li></ol>' });
    range.setStart(text, 1); range.setEnd(text, 4);
    expect(selectedClipboard(root, range)).toEqual({ plain: "HRE", html: "<strong>HRE</strong>" });
  });

  it("preserves selected nested list structure and starting offsets at each selected level", () => {
    const root = document.createElement("div");
    root.innerHTML = '<ol start="3"><li><p>THREE</p><ul><li>CHILD A</li><li>CHILD B</li></ul></li><li>FOUR</li></ol>';
    document.body.append(root);
    const first = root.querySelector("p")!.firstChild!, last = root.querySelectorAll("ul li")[1].firstChild!;
    const range = document.createRange(); range.setStart(first, 2); range.setEnd(last, 5);
    expect(selectedClipboard(root, range).html).toBe('<ol start="3"><li><p>REE</p><ul><li>CHILD A</li><li>CHILD</li></ul></li></ol>');
  });

  it("W4FE1-07: preserves paragraph blank lines, leading/trailing table tabs, native checkboxes, code data-language and escaped [", () => {
    const paragraphs = document.createElement("div");
    paragraphs.innerHTML = "<p>First</p><p>Second</p>";
    document.body.append(paragraphs);
    expect(readMarkdownClipboard(paragraphs)?.["text/plain"]).toBe("First\n\nSecond");

    const table = document.createElement("div");
    table.innerHTML = "<table><tr><td></td><td>B</td></tr><tr><td>A</td><td></td></tr></table>";
    document.body.append(table);
    expect(readMarkdownClipboard(table)?.["text/plain"]).toBe("\tB\nA\t");

    const tasks = document.createElement("div");
    tasks.innerHTML = '<ul><li><input type="checkbox" checked>Done</li><li><input type="checkbox">Todo</li></ul>';
    document.body.append(tasks);
    expect(readMarkdownClipboard(tasks)?.["text/plain"]).toBe("- [x] Done\n- [ ] Todo");

    const code = document.createElement("div");
    code.innerHTML = '<pre data-markdown-copy="code-block"><code data-language="typescript" data-markdown-copy-text="const x = 1;">const x = 1;</code></pre>';
    document.body.append(code);
    const copiedCode = readMarkdownClipboard(code)!;
    expect(copiedCode["text/html"]).toContain('data-language="typescript"');
    expect(copiedCode["text/html"]).not.toContain("data-markdown-copy-text");

    const prompt = document.createElement("div");
    prompt.innerHTML = '<p><span data-prompt-link-label="a[b]" data-prompt-link-href="path.ts">a[b]</span></p>';
    document.body.append(prompt);
    expect(readMarkdownClipboard(prompt)?.["text/plain"]).toBe("[a\\[b\\]](path.ts)");
  });
});
