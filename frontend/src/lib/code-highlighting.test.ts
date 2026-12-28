/* @vitest-environment jsdom */
import { expect, it } from "vitest";
import { highlightCode, prepareCodeHighlighting } from "./code-highlighting";

it.each(["html", "javascript", "unknown"])("preserves literal source and blank lines in %s highlight HTML", async language => {
  const source = '<img src=x onerror="alert(1)">\n\n<script>alert("&amp; 中文")</script>\n';
  const lines = await highlightCode(source, language, "codex", "light");
  const code = document.createElement("code");
  code.innerHTML = lines.join("\n");
  expect(code.textContent).toBe(source);
  expect(lines).toHaveLength(4);
  expect(code.querySelector("img, script, [onerror]")).toBeNull();
  expect([...code.querySelectorAll("*")].every(element => element.tagName === "SPAN")).toBe(true);
});

it.each([
  ["typescript", 'const value = 1 + 2;\nconsole.log("<value>");\n'],
  ["python", 'def add(a, b):\n    return a + b  # 注释\n'],
  ["html", '<div class="value">&amp; 中文</div>\n'],
] as const)("retains exact text and per-character colors when consolidating %s token runs", async (language, source) => {
  const { highlighter, loaded, lang } = await prepareCodeHighlighting("codex", "light", language);
  const tokens = highlighter.codeToTokensBase(source, { lang, theme: loaded.registrationName });
  const lines = await highlightCode(source, language, "codex", "light");
  let spans = 0;
  lines.forEach((html, index) => {
    const code = document.createElement("code");
    code.innerHTML = html;
    const expected = tokens[index].flatMap(token => {
      const element = document.createElement("span");element.style.color = token.color ?? "";
      return [...token.content].map(character => [character, character.trim() ? element.style.color : ""]);
    });
    const rendered = [...code.children].flatMap(element => [...element.textContent!].map(character => [character, character.trim() ? (element as HTMLElement).style.color : ""]));
    expect(rendered).toEqual(expected);
    spans += code.children.length;
  });
  expect(spans).toBeLessThan(tokens.flat().length);
});

// Golden output from the actual UFQA/dev5 classifier in round53 NATIVE-TOKENS.
it.each(["javascript", "js", "threejs", " JSX "])("matches native semantic classes for the %s Markdown alias", async language => {
  const source = 'const greeting = "Hel';
  const expected = '<span class="hljs-keyword">const </span><span class="hljs-variable">greeting </span><span class="hljs-operator">= </span><span class="hljs-string">&quot;Hel</span>';
  expect((await highlightCode(source, language, "dracula", "dark", { scope: "markdown", cache: false })).join("\n")).toBe(expected);
});

it("separates native function names, keyword operators, strings, numbers and comments independently of editor palettes", async () => {
  const source = '// sample\nconst greeting = "Hello";\nfunction sum(a, b) { return a + b; }\nconst n = 42;';
  const expected = [
    '<span class="hljs-comment">// sample</span>',
    '<span class="hljs-keyword">const </span><span class="hljs-variable">greeting </span><span class="hljs-operator">= </span><span class="hljs-string">&quot;Hello&quot;</span>;',
    '<span class="hljs-keyword">function </span><span class="hljs-title">sum</span>(<span class="hljs-variable">a</span>, <span class="hljs-variable">b</span>) { <span class="hljs-keyword">return </span><span class="hljs-variable">a </span><span class="hljs-operator">+ </span><span class="hljs-variable">b</span>; }',
    '<span class="hljs-keyword">const </span><span class="hljs-variable">n </span><span class="hljs-operator">= </span><span class="hljs-number">42</span>;',
  ];
  expect(await highlightCode(source, "javascript", "codex", "light", { scope: "markdown" })).toEqual(expected);
  expect(await highlightCode(source, "javascript", "dracula", "dark", { scope: "markdown" })).toEqual(expected);
});

it("matches native Python and Diff scopes, including their semantic decorations", async () => {
  const python = '# sample\ndef sum(a, b):\n    return a + b\nprint("Hello", 42)';
  const pythonLines = await highlightCode(python, "python", "codex", "light", { scope: "markdown" });
  expect(pythonLines).toEqual([
    '<span class="hljs-comment"># sample</span>',
    '<span class="hljs-keyword">def </span><span class="hljs-title">sum</span>(<span class="hljs-variable">a</span>, <span class="hljs-variable">b</span>):',
    '    <span class="hljs-keyword">return </span><span class="hljs-variable">a </span><span class="hljs-operator">+ </span><span class="hljs-variable">b</span>',
    '<span class="hljs-title">print</span>(<span class="hljs-string">&quot;Hello&quot;</span>, <span class="hljs-number">42</span>)',
  ]);
  expect(await highlightCode('--- before.txt\n+++ after.txt\n@@ -1 +1 @@\n-old\n+new', "diff", "codex", "dark", { scope: "markdown" })).toEqual([
    '---<span class="hljs-deletion"> before.txt</span>',
    '+++<span class="hljs-addition"> after.txt</span>',
    '<span class="hljs-attr">@@ -1 +1 @@</span>',
    '-<span class="hljs-deletion">old</span>',
    '+<span class="hljs-addition">new</span>',
  ]);
});

it.each(["typescript", "ts", "recharts"])("uses the native TSX classifier for %s rather than the editor grammar", async language => {
  const source = 'const item: string = "Hello";\nconst element = <div title={item}>{item}</div>;';
  const lines = await highlightCode(source, language, "github", "dark", { scope: "markdown" });
  expect(lines).toEqual(await highlightCode(source, "tsx", "codex", "light", { scope: "markdown" }));
  const code = document.createElement("code"); code.innerHTML = lines.join("\n");
  expect(code.textContent).toBe(source);
  expect(code.querySelector(".hljs-type")?.textContent?.trim()).toBe("string");
  expect(code.querySelector(".hljs-name")?.textContent?.trim()).toBe("div");
});

it.each([undefined, "", "  "])("auto-detects an absent Markdown language (%j) before applying native syntax scopes", async language => {
  const source = '{"greeting":"Hello","enabled":true,"count":42}';
  const lines = await highlightCode(source, language, "codex", "light", { scope: "markdown" });
  const code = document.createElement("code"); code.innerHTML = lines.join("\n");
  expect(code.textContent).toBe(source);
  expect(code.querySelector(".hljs-attr")?.textContent).toBe('"greeting"');
  expect(code.querySelector(".hljs-literal")?.textContent).toBe("true");
});

it.each(["text", "txt", "plaintext", "not-a-code-language"])("keeps explicit %s fences as literal plaintext", async language => {
  const source = '<img src=x onerror="evil()">\r\n\nconst 中文 = "👩‍💻 &amp;";\r\n';
  const lines = await highlightCode(source, language, "codex", "light", { scope: "markdown" });
  const code = document.createElement("code"); code.innerHTML = lines.join("\n");
  expect(code.textContent).toBe(source);
  expect(code.querySelector("*")).toBeNull();
});

it.each(["javascript", "html", "tsrx"])("preserves HTML escapes, CRLF, blank lines and final newlines when highlighting Markdown %s", async language => {
  const source = '<img src=x onerror="alert(1)">\r\n\nconst 中文 = "👩‍💻 &amp;";\r\n';
  const lines = await highlightCode(source, language, "codex", "light", { scope: "markdown", cache: false });
  const code = document.createElement("code"); code.innerHTML = lines.join("\n");
  expect(code.textContent).toBe(source);
  expect(lines).toHaveLength(4);
  expect(code.querySelector("img, script, [onerror]")).toBeNull();
  expect([...code.querySelectorAll("*")].every(element => element.tagName === "SPAN" && !element.hasAttribute("style"))).toBe(true);
});

it.each([
  ["javascript", '/* first comment\nsecond comment\nlast comment */\nconst value = 1;', "hljs-comment", "second comment", "last comment */"],
  ["python", 'message = """first string\nsecond string\nlast string"""', "hljs-string", "second string", 'last string"""'],
  ["tsrx", 'const message = `first string\nsecond string\nlast string`;', "hljs-string", "second string", "last string`"],
] as const)("keeps %s multiline syntax scopes when its HTML lines are inserted independently", async (language, source, scope, middle, end) => {
  const lines = await highlightCode(source, language, "codex", "light", { scope: "markdown", cache: false });
  const fragments = lines.map(html => { const line = document.createElement("code"); line.innerHTML = html; return line; });
  expect(fragments.map(line => line.textContent).join("\n")).toBe(source);
  expect(fragments[1].querySelector(`.${scope}`)?.textContent).toBe(middle);
  expect(fragments[2].querySelector(`.${scope}`)?.textContent).toBe(end);
});

it("retains nested fallback tag and string scopes across an attribute line break", async () => {
  const source = 'const element = <div title="first\nsecond" />;';
  const lines = await highlightCode(source, "tsrx", "codex", "dark", { scope: "markdown", cache: false });
  const fragments = lines.map(html => { const line = document.createElement("code"); line.innerHTML = html; return line; });
  expect(fragments.map(line => line.textContent).join("\n")).toBe(source);
  expect(fragments[1].querySelector(".hljs-tag .hljs-string")?.textContent).toBe('second"');
});
