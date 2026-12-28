// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MarkdownRenderer } from "./MarkdownRenderer";
import { useAppStore } from "../../stores";

const runtime = vi.hoisted(() => {
  Object.defineProperty(window, "matchMedia", { configurable: true, value: () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }) });
  return { clipboard: vi.fn(), toast: vi.fn() };
});
vi.mock("../../overlays/ToastContainer", () => ({ pushToast: runtime.toast }));
vi.mock("mermaid", () => ({
  default: {
    initialize: vi.fn(),
    registerLayoutLoaders: vi.fn(),
    render: vi.fn(async (id: string) => ({ svg: `<svg id="${id}" viewBox="0 0 100 60"><text>Surface diagram</text></svg>` })),
  },
}));
const markdown = (code: string) => `\`\`\`ts\n${code}\n\`\`\``;

const mountApplicationStyles = async (hover = false) => {
  const { readFileSync } = await import("node:fs");
  const { resolve } = await import("node:path");
  const sourceRoot = resolve(process.cwd(), "src");
  const main = readFileSync(resolve(sourceRoot, "main.tsx"), "utf8");
  const imports = Array.from(main.matchAll(/^import\s+["']([^"']+\.css)["'];/gm), (match) => match[1]);
  const files = [...imports, "./chat/cells/cells.css", "./components/image-preview/image-view-dialog.css"];
  const style = document.createElement("style");
  // JSDOM cannot hit-test hover. Keep the real stylesheet order, declarations
  // and selector specificity while projecting hover into an explicit state.
  style.textContent = files.map((file) => readFileSync(resolve(sourceRoot, file), "utf8")
    .replace(/@media\s*\(hover:\s*hover\)/g, hover ? "@media all" : "@media not all")
    .replace(/:hover\b/g, "[data-css-hover]")).join("\n");
  document.head.appendChild(style);
  return style;
};
beforeEach(() => {
  runtime.clipboard.mockReset().mockResolvedValue(undefined);
  runtime.toast.mockClear();
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: runtime.clipboard } });
  useAppStore.setState({ appMode: "code", workingDirectory: "/project", editorTabs: [{ id: "editable", path: "src/main.ts", content: "original", original: "original", loading: false }], activeTabPath: "src/main.ts" });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe("actual Markdown code action consumers", () => {
  it("reports a clipboard denial and retries the exact code without line numbers or blank-line padding", async () => {
    const code = "const value = 1;\n\nconsole.log(value);";
    runtime.clipboard.mockRejectedValueOnce(new Error("Clipboard denied"));
    render(<MarkdownRenderer content={markdown(code)} />);
    fireEvent.click(screen.getByRole("button", { name: "复制代码" }));
    await waitFor(() => expect(runtime.toast).toHaveBeenCalledWith("复制代码失败：Clipboard denied", "error", 3000));
    expect(screen.getByRole("button", { name: "复制代码" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "复制代码" }));
    await screen.findByRole("button", { name: "已复制" });
    expect(runtime.clipboard.mock.calls).toEqual([[code], [code]]);
  });
  it("does not label new code as copied when an earlier clipboard action completes late", async () => {
    let finish!: () => void;
    runtime.clipboard.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
    const view = render(<MarkdownRenderer content={markdown("const OLD = 1;")} />);
    fireEvent.click(screen.getByRole("button", { name: "复制代码" }));
    view.rerender(<MarkdownRenderer content={markdown("const NEW = 2;")} />);
    await act(async () => finish());
    expect(screen.getByRole("button", { name: "复制代码" })).toBeTruthy();
    expect(runtime.clipboard).toHaveBeenCalledWith("const OLD = 1;");
  });
  it("offers only icon copy and wrapping without insertion when an editor listener is mounted", async () => {
    const code = "const value = 1;\n\nconsole.log(value);";
    const delivered: string[] = [];
    const handler = (event: Event) => { const detail = (event as CustomEvent<{ text: string; handled: boolean }>).detail; delivered.push(detail.text); detail.handled = true; };
    window.addEventListener("editor:insert-text", handler);
    try {
      const view = render(<MarkdownRenderer content={markdown(code)} />);
      const copy = screen.getByRole("button", { name: "复制代码" });
      const wrap = screen.getByRole("button", { name: /^(启用|禁用)自动换行$/ });
      expect(screen.queryByRole("button", { name: "插入" })).toBeNull();
      expect(view.container.querySelectorAll(".code-block-controls button")).toHaveLength(2);
      expect(view.container.querySelector(".code-block-title")?.textContent).toBe("TypeScript");
      expect(copy.textContent).toBe("");
      expect(wrap.textContent).toBe("");
      expect(wrap.hasAttribute("aria-pressed")).toBe(true);
      fireEvent.click(copy);
      await screen.findByRole("button", { name: "已复制" });
      expect(runtime.clipboard).toHaveBeenCalledWith(code);
      expect(delivered).toEqual([]);
      expect(useAppStore.getState().editorTabs[0].content).toBe("original");
      expect(runtime.toast).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("editor:insert-text", handler);
    }
  });
  it("does not expose insertion, dispatch editor events, or warn before an editor mounts", () => {
    const dispatch = vi.spyOn(window, "dispatchEvent");
    render(<MarkdownRenderer content={markdown("const value = 1;")} />);
    expect(screen.queryByRole("button", { name: "插入" })).toBeNull();
    expect(dispatch.mock.calls.some(([event]) => event.type === "editor:insert-text")).toBe(false);
    expect(useAppStore.getState().editorTabs[0].content).toBe("original");
    expect(runtime.toast).not.toHaveBeenCalled();
  });
  it.each(["image.png", "file.pdf", "loading.ts", "readonly.ts"])("does not expose an insert action for %s", (path) => {
    useAppStore.setState({ editorTabs: [{ id: "uneditable", path, content: "", original: "", loading: path === "loading.ts", readOnly: path === "readonly.ts" }], activeTabPath: path });
    render(<MarkdownRenderer content={markdown("const value = 1;")} />);
    expect(screen.queryByRole("button", { name: "插入" })).toBeNull();
  });
  it("preserves ordinary memory citation markup and fenced samples beside valid citation metadata", () => {
    const literal = "<minicode-memory-citation>literal</minicode-memory-citation>";
    const fenced = "<minicode-memory-citation>[1] code sample</minicode-memory-citation>";
    const view = render(<MarkdownRenderer content={`Known [1].\n\n${literal}\n\n\`\`\`text\n${fenced}\n\`\`\``} citations={[{ source: "https://source.test", range: [0, 0] }]} />);
    expect(view.container.textContent).toContain("Known .");
    expect(view.container.textContent).toContain(literal);
    expect(view.container.querySelector("pre")?.textContent).toContain(fenced);
  });
});

describe("actual Markdown rendering surface contracts", () => {
  it("keeps valid formula previews transparent after the full application and lazy cell styles, and restores the source shell", async () => {
    const style = await mountApplicationStyles();
    try {
      const text = "\\frac{a}{b}";
      const view = render(<div id="root" className="md-prose"><MarkdownRenderer content={`\`\`\`latex\n${text}\n\`\`\`\n\n${markdown("const source = 1;")}`} /></div>);
      const preview = view.container.querySelector<HTMLElement>(".code-block-with-preview")!;
      const ordinary = view.container.querySelector<HTMLElement>(".code-block-wrapper:not(.code-block-with-preview)")!;
      const checkSourceShell = (element: HTMLElement) => {
        expect(getComputedStyle(element).borderRadius).toBe("20px");
        expect(getComputedStyle(element).overflow).toBe("clip");
        expect(getComputedStyle(element).backgroundImage).toContain("linear-gradient");
      };
      expect(preview.getAttribute("data-source-visible")).toBe("false");
      expect(preview.querySelector("[data-code-block-preview] .katex")).toBeTruthy();
      expect(getComputedStyle(preview).backgroundColor).toBe("rgba(0, 0, 0, 0)");
      expect(getComputedStyle(preview).backgroundImage).toBe("none");
      expect(getComputedStyle(preview).borderRadius).toBe("0px");
      expect(getComputedStyle(preview).borderTopWidth).toBe("0px");
      expect(getComputedStyle(preview).overflow).toBe("visible");
      checkSourceShell(ordinary);
      fireEvent.click(screen.getByRole("button", { name: "显示源码" }));
      expect(preview.getAttribute("data-source-visible")).toBe("true");
      expect(preview.querySelector("[data-code-block-source]")?.textContent).toBe(text);
      checkSourceShell(preview);
      fireEvent.click(screen.getByRole("button", { name: "显示预览" }));
      expect(getComputedStyle(preview).backgroundImage).toBe("none");
      expect(getComputedStyle(preview).overflow).toBe("visible");
    } finally { style.remove(); }
  });

  it("shares long-token wrapping in the original and expanded table while retaining numeric alignment, scrolling and raw copy", async () => {
    const style = await mountApplicationStyles();
    const long = `COLUMN_1_LONG_VALUE_${"ABCD".repeat(12)}`;
    const url = `https://example.com/${"longpath".repeat(10)}`;
    const source = `| Identifier | URL | Value |\n| :--- | :---: | ---: |\n| ${long} | ${url} | 1234567 |`;
    try {
      const view = render(<div id="root" className="md-prose"><MarkdownRenderer content={source} allowWideBlocks /></div>);
      const table = view.container.querySelector("table")!;
      const cells = table.querySelectorAll<HTMLElement>("td");
      expect(cells).toHaveLength(3);
      expect(cells[0].textContent).toBe(long);
      expect(cells[1].textContent).toBe(url);
      for (const cell of cells) {
        expect(getComputedStyle(cell).overflowWrap).toBe("break-word");
        expect(getComputedStyle(cell).wordBreak).toBe("normal");
      }
      expect(getComputedStyle(cells[0]).textAlign).toBe("left");
      expect(getComputedStyle(cells[1]).textAlign).toBe("center");
      expect(getComputedStyle(cells[2]).textAlign).toBe("right");
      expect(getComputedStyle(cells[2]).whiteSpace).toBe("nowrap");
      expect(getComputedStyle(view.container.querySelector(".md-table-scroller")!).overflowX).toBe("auto");
      fireEvent.click(screen.getByRole("button", { name: "复制表格" }));
      await screen.findByRole("button", { name: "已复制" });
      expect(runtime.clipboard).toHaveBeenCalledWith(source);
      fireEvent.click(screen.getByRole("button", { name: "展开表格" }));
      const dialog = await screen.findByRole("dialog", { name: "表格预览" });
      const expanded = dialog.querySelectorAll<HTMLElement>("td");
      expect(Array.from(expanded, (cell) => cell.textContent)).toEqual([long, url, "1234567"]);
      for (const cell of expanded) expect(getComputedStyle(cell).overflowWrap).toBe("break-word");
      expect(getComputedStyle(expanded[2]).whiteSpace).toBe("nowrap");
      fireEvent.click(screen.getByRole("button", { name: "关闭表格预览" }));
      expect(screen.queryByRole("dialog", { name: "表格预览" })).toBeNull();
      expect(view.container.querySelector("table")).toBe(table);
    } finally { style.remove(); }
  });

  it("adds the native fine dashed underline only during webpage-label hover and removes it after leaving", async () => {
    const style = await mountApplicationStyles(true);
    try {
      const view = render(<div id="root"><MarkdownRenderer content="[Inline](https://example.com/inline), [Reference][target], and <https://example.com/automatic>.\n\n[target]: https://example.com/reference" /></div>);
      const links = view.container.querySelectorAll<HTMLElement>(".md-web-link");
      expect(links).toHaveLength(3);
      for (const link of links) {
        const label = link.querySelector<HTMLElement>(".md-web-link-label")!;
        label.style.color = "rgb(1, 105, 204)";
        expect(["", "none"]).toContain(getComputedStyle(label).textDecorationLine);
        link.setAttribute("data-css-hover", "");
        const hovered = getComputedStyle(label);
        expect(hovered.textDecorationLine).toBe("underline");
        expect(hovered.textDecorationStyle).toBe("dashed");
        expect(hovered.textDecorationColor).toBe(hovered.color);
        expect(Number.parseFloat(hovered.textDecorationThickness)).toBe(.5);
        expect(hovered.textUnderlineOffset).toBe("2px");
        link.removeAttribute("data-css-hover");
        expect(["", "none"]).toContain(getComputedStyle(label).textDecorationLine);
      }
    } finally { style.remove(); }
  });

  it("uses the native 12px UI token only for the actual expanded Mermaid percentage without changing shared image controls", async () => {
    const style = await mountApplicationStyles();
    const outside = document.createElement("div");
    outside.className = "mc-image-view-dialog-zoom-value";
    document.body.appendChild(outside);
    try {
      render(<div id="root"><MarkdownRenderer content={"```mermaid\nflowchart TD\nSURFACE_A-->SURFACE_B\n```"} /></div>);
      await screen.findByRole("img", { name: "Mermaid 图表" });
      fireEvent.click(screen.getByRole("button", { name: "展开图表" }));
      const dialog = await screen.findByRole("dialog", { name: "图表预览" });
      const value = dialog.querySelector<HTMLElement>(".mc-image-view-dialog-zoom-value")!;
      expect(getComputedStyle(value).fontSize).toBe("var(--text-xs, 12px)");
      expect(getComputedStyle(value).lineHeight).toBe("1.428571");
      expect(getComputedStyle(value).minWidth).toBe("64px");
      expect(getComputedStyle(value).fontVariantNumeric).toBe("tabular-nums");
      expect(getComputedStyle(outside).fontSize).toBe("var(--text-sm)");
      fireEvent.click(screen.getByRole("button", { name: "关闭图表预览" }));
      expect(screen.queryByRole("dialog", { name: "图表预览" })).toBeNull();
    } finally { outside.remove(); style.remove(); }
  });

  it("keeps the unverified-image prompt compact and opens the native desktop confirmation surface before mounting an image", async () => {
    const style = await mountApplicationStyles(true);
    const previous = useAppStore.getState();
    useAppStore.setState({ remoteImagePolicy: "ask", allowedRemoteImageDomains: [] });
    const url = "https://consent.example/image.png?resource=U6&complete-url=shown";
    try {
      const view = render(<div id="root" className="md-prose"><MarkdownRenderer content={`![Consent surface](${url})`} /></div>);
      const placeholder = view.container.querySelector<HTMLElement>(".md-remote-image-placeholder")!;
      const prompt = placeholder.querySelector<HTMLElement>(".md-image-consent-prompt")!;
      const load = screen.getByRole("button", { name: "加载图片" });
      expect(getComputedStyle(placeholder).minWidth).toBe("96px");
      expect(getComputedStyle(placeholder).minHeight).toBe("96px");
      expect(getComputedStyle(placeholder).borderRadius).toBe("8px");
      expect(getComputedStyle(prompt).gap).toBe("8px");
      expect(getComputedStyle(prompt).padding).toBe("12px");
      expect(getComputedStyle(prompt).fontSize).toBe("var(--text-sm, 13px)");
      expect(getComputedStyle(load).height).toBe("24px");
      expect(getComputedStyle(load).padding).toBe("0px 8px");
      expect(getComputedStyle(load).fontSize).toBe("var(--text-xs, 12px)");
      expect(load.getAttribute("aria-haspopup")).toBe("dialog");
      expect(view.container.querySelector("img")).toBeNull();
      fireEvent.click(load);
      const dialog = await screen.findByRole("dialog", { name: "从 consent.example 加载图片？" });
      expect(getComputedStyle(dialog).width).toBe("420px");
      expect(getComputedStyle(dialog).maxWidth).toBe("92vw");
      expect(getComputedStyle(dialog).borderRadius).toBe("20px");
      expect(getComputedStyle(dialog).backdropFilter).toBe("blur(24px)");
      const close = dialog.querySelector<HTMLElement>(".md-image-consent-close")!;
      expect(getComputedStyle(close).width).toBe("24px");
      expect(getComputedStyle(close).height).toBe("24px");
      expect(getComputedStyle(close).insetBlockStart).toBe("16px");
      expect(getComputedStyle(close).insetInlineEnd).toBe("16px");
      expect(getComputedStyle(close.querySelector("svg")!).width).toBe("16px");
      const form = dialog.querySelector("form")!;
      expect(getComputedStyle(form).padding).toBe("20px");
      expect(getComputedStyle(form).gap).toBe("12px");
      expect(getComputedStyle(dialog.querySelector("h2")!).fontWeight).toBe("600");
      expect(getComputedStyle(dialog.querySelector("h2")!).lineHeight).toBe("28px");
      const fullUrl = dialog.querySelector<HTMLElement>(".md-image-consent-url")!;
      expect(fullUrl.textContent).toBe(url);
      expect(getComputedStyle(fullUrl).fontSize).toBe("var(--text-sm, 13px)");
      expect(getComputedStyle(fullUrl).wordBreak).toBe("break-all");
      expect(getComputedStyle(fullUrl).padding).toBe("12px");
      expect(getComputedStyle(fullUrl).borderRadius).toBe("8px");
      const actions = dialog.querySelector("footer")!;
      expect(getComputedStyle(actions).gap).toBe("12px");
      expect(getComputedStyle(actions).justifyContent).toBe("flex-end");
      for (const button of actions.querySelectorAll("button")) {
        expect(getComputedStyle(button).padding).toBe("6px 16px");
        expect(getComputedStyle(button).lineHeight).toBe("18px");
        expect(getComputedStyle(button).borderRadius).toBe("10px");
      }
      expect(view.container.querySelector("img")).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "取消" }));
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(view.container.querySelector("img")).toBeNull();
      expect(screen.getByRole("button", { name: "加载图片" })).toBe(load);
    } finally {
      act(() => useAppStore.setState({ remoteImagePolicy: previous.remoteImagePolicy, allowedRemoteImageDomains: previous.allowedRemoteImageDomains }));
      style.remove();
    }
  });

  it("styles actual disclosures with the native summary, content spacing and open-chevron transition", async () => {
    const style = await mountApplicationStyles();
    try {
      const view = render(<div id="root" className="md-prose"><MarkdownRenderer content={"Before\n\n<details><summary>Disclosure surface</summary>\n\n**Expanded content**\n\n</details>\n\nAfter"} /></div>);
      const details = view.container.querySelector("details")!;
      const summary = details.querySelector("summary")!;
      const chevron = summary.querySelector("svg")!;
      expect(details.open).toBe(false);
      expect(getComputedStyle(details).marginBlock).toBe("12px");
      expect(getComputedStyle(details).padding).toBe("12px 16px");
      expect(getComputedStyle(details).borderRadius).toBe("12px");
      expect(getComputedStyle(summary).display).toBe("flex");
      expect(getComputedStyle(summary).gap).toBe("6px");
      expect(getComputedStyle(summary).fontWeight).toBe("500");
      expect(getComputedStyle(chevron).width).toBe("14px");
      expect(getComputedStyle(chevron).height).toBe("14px");
      // JSDOM leaves custom properties unresolved in transition shorthands.
      const transition = getComputedStyle(chevron).transition.replace(/var\((--[\w-]+)\)/g,
        (_match, token: string) => getComputedStyle(document.documentElement).getPropertyValue(token).trim());
      expect(transition.replace(/,\s*/g, ",")).toBe("transform 150ms cubic-bezier(.4,0,.2,1)");
      const content = details.querySelector(".md-details-content")!;
      expect(getComputedStyle(content).paddingTop).toBe("8px");
      expect(content.querySelector("strong")?.textContent).toBe("Expanded content");
      fireEvent.click(summary);
      await waitFor(() => expect(details.open).toBe(true));
      expect(getComputedStyle(chevron).transform).toBe("rotate(90deg)");
      fireEvent.click(summary);
      await waitFor(() => expect(details.open).toBe(false));
      expect(["", "none"]).toContain(getComputedStyle(chevron).transform);
    } finally { style.remove(); }
  });

  it("binds actual main-chat semantic tokens to the native light and dark palette while leaving unrelated code untouched", async () => {
    const style = await mountApplicationStyles();
    const previousTheme = useAppStore.getState().resolvedTheme;
    useAppStore.setState({ resolvedTheme: "light" });
    const outside = document.createElement("pre");
    outside.innerHTML = '<code><span class="hljs-keyword" style="color: rgb(9, 10, 11)">outside</span></code>';
    document.body.appendChild(outside);
    const source = [
      '```typescript\n// Palette comment\nconst total = 42;\nfunction greet(value: string) { return "hello" + value; }\n```',
      '```html\n<div class="greeting">hello</div>\n```',
      '```diff\n-old\n+new\n```',
    ].join("\n\n");
    const colors = [
      [".hljs-comment", "comment", "#4f4f4f", "#b9b9b9"],
      [".hljs-keyword", "keyword", "#ab4f7a", "#f8a6c8"],
      [".hljs-number", "literal", "#ac4f23", "#f1a275"],
      [".hljs-string", "string", "#3a843f", "#83d197"],
      [".hljs-title", "variable", "#643cae", "#b897f4"],
      [".hljs-attr", "attribute", "#b8802b", "#f9dc78"],
      [".hljs-name", "name", "#1f4e94", "#63a8f8"],
      [".hljs-deletion", "error", "#ba2623", "#ff8583"],
    ] as const;
    try {
      const view = render(<div id="root" className="md-prose"><MarkdownRenderer content={source} /></div>);
      await waitFor(() => {
        for (const [selector] of colors) expect(view.container.querySelector(selector)).not.toBeNull();
      });
      const checkTheme = (theme: "light" | "dark") => {
        for (const [selector, category, light, dark] of colors) {
          const token = view.container.querySelector<HTMLElement>(selector)!;
          const pre = token.closest("pre")!;
          expect(pre.getAttribute("data-code-highlight")).toBe("markdown");
          expect(pre.getAttribute("data-code-highlight-theme")).toBe(theme);
          expect(getComputedStyle(pre).getPropertyValue(`--color-codex-syntax-${category}`).trim()).toBe(theme === "light" ? light : dark);
          expect(getComputedStyle(token).color).toBe(`var(--color-codex-syntax-${category})`);
          expect(token.style.color).toBe("");
        }
        expect(getComputedStyle(view.container.querySelector(".hljs-comment")!).fontStyle).toBe("italic");
        expect(getComputedStyle(outside.querySelector(".hljs-keyword")!).color).toBe("rgb(9, 10, 11)");
      };
      checkTheme("light");
      act(() => useAppStore.setState({ resolvedTheme: "dark" }));
      checkTheme("dark");
    } finally {
      act(() => useAppStore.setState({ resolvedTheme: previousTheme }));
      outside.remove();
      style.remove();
    }
  });
});
