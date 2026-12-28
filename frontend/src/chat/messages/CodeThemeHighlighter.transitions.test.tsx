/* @vitest-environment jsdom */
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { StrictMode } from "react";
import * as worker from "../../lib/code-highlighting-worker-client";
import CodeThemeHighlighter from "./CodeThemeHighlighter";

afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

const controlHighlights = () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const pending: Array<{ code: string; resolve: (lines: string[]) => void; reject: (error: Error) => void }> = [];
  const highlight = vi.spyOn(worker, "highlightCodeInWorker").mockImplementation(code => new Promise((resolve, reject) => pending.push({ code, resolve, reject })));
  return { pending, highlight };
};
const html = (source: string, category = "keyword") => source.split("\n").map(line => `<span class="hljs-${category}">${line.replaceAll("&", "&amp;").replaceAll("<", "&lt;")}</span>`);

it.each(["light", "dark"] as const)("highlights an open %s fence immediately, then coalesces its latest source at native 120ms intervals", async mode => {
  const { pending, highlight } = controlHighlights();
  const source = 'const greeting = "Hel';
  const view = render(<CodeThemeHighlighter language="javascript" resolvedTheme={mode} isStreaming>{source}</CodeThemeHighlighter>);
  expect(highlight).toHaveBeenCalledTimes(1);
  expect(highlight).toHaveBeenLastCalledWith(source, "javascript", "codex", mode, { scope: "markdown", cache: false });
  await act(async () => pending[0].resolve(html(source)));
  const token = view.container.querySelector(".hljs-keyword");
  const middle = `${source}lo";`;
  view.rerender(<CodeThemeHighlighter language="javascript" resolvedTheme={mode} isStreaming>{middle}</CodeThemeHighlighter>);
  act(() => vi.advanceTimersByTime(40));
  const latest = `${middle}\nfunction sum(a, b) { return a + b; }`;
  view.rerender(<CodeThemeHighlighter language="javascript" resolvedTheme={mode} isStreaming>{latest}</CodeThemeHighlighter>);
  expect(view.container.querySelector(".hljs-keyword")).toBe(token);
  expect(view.container.querySelector("code")!.textContent).toBe(latest);
  act(() => vi.advanceTimersByTime(79));
  expect(highlight).toHaveBeenCalledTimes(1);
  act(() => vi.advanceTimersByTime(1));
  expect(highlight).toHaveBeenCalledTimes(2);
  expect(pending[1].code).toBe(latest);
  await act(async () => pending[1].resolve(html(latest)));
  expect(view.container.querySelectorAll(".hljs-keyword")).toHaveLength(2);
  expect(view.container.querySelector("pre")!.getAttribute("data-markdown-copy-text")).toBe(latest);
});

it("keeps compatible colors while a request runs and ignores a canceled completion arriving after the newest result", async () => {
  const { pending } = controlHighlights();
  const first = "const first = 1;";
  const view = render(<CodeThemeHighlighter language="javascript" resolvedTheme="light" isStreaming>{first}</CodeThemeHighlighter>);
  await act(async () => pending[0].resolve(html(first)));
  const middle = `${first}\nconst middle = 2;`;
  view.rerender(<CodeThemeHighlighter language="javascript" resolvedTheme="light" isStreaming>{middle}</CodeThemeHighlighter>);
  act(() => vi.advanceTimersByTime(120));
  const latest = `${middle}\nconst last = 3;`;
  view.rerender(<CodeThemeHighlighter language="javascript" resolvedTheme="light" isStreaming>{latest}</CodeThemeHighlighter>);
  const original = view.container.querySelector(".hljs-keyword");
  expect(original).not.toBeNull();
  act(() => vi.advanceTimersByTime(120));
  await act(async () => pending[2].resolve(html(latest, "variable")));
  await act(async () => pending[1].resolve(html(middle, "string")));
  expect(view.container.querySelector(".hljs-string")).toBeNull();
  expect(view.container.querySelectorAll(".hljs-variable")).toHaveLength(3);
  expect(view.container.querySelector("code")!.textContent).toBe(latest);
});

it("can display the first delayed result as a prefix after newer streaming text has already arrived", async () => {
  const { pending, highlight } = controlHighlights();
  const first = 'const greeting = "Hel';
  const current = `${first}lo";\nconst next = 2;`;
  const view = render(<CodeThemeHighlighter language="javascript" resolvedTheme="light" isStreaming>{first}</CodeThemeHighlighter>);
  view.rerender(<CodeThemeHighlighter language="javascript" resolvedTheme="light" isStreaming>{current}</CodeThemeHighlighter>);
  expect(highlight).toHaveBeenCalledTimes(1);
  await act(async () => pending[0].resolve(html(first)));
  expect(view.container.querySelector(".hljs-keyword")?.textContent).toBe(first);
  expect(view.container.querySelector("code")!.textContent).toBe(current);
  act(() => vi.advanceTimersByTime(120));
  expect(pending[1].code).toBe(current);
});

it("restarts its canceled effect under StrictMode and never applies the disposed first callback", async () => {
  const { pending, highlight } = controlHighlights();
  const source = "const strict = 1;";
  const view = render(<StrictMode><CodeThemeHighlighter language="javascript" resolvedTheme="light" isStreaming>{source}</CodeThemeHighlighter></StrictMode>);
  expect(highlight).toHaveBeenCalledTimes(1);
  await act(async () => pending[0].resolve(html(source, "string")));
  expect(view.container.querySelector(".hljs-string")).toBeNull();
  act(() => vi.advanceTimersByTime(120));
  expect(highlight).toHaveBeenCalledTimes(2);
  await act(async () => pending[1].resolve(html(source)));
  expect(view.container.querySelector(".hljs-keyword")?.textContent).toBe(source);
  expect(view.container.querySelector("code")!.textContent).toBe(source);
});

it("rejects a late result from the previous language even before the replacement request starts", async () => {
  const { pending, highlight } = controlHighlights();
  const source = "const plain = 1;";
  const view = render(<CodeThemeHighlighter language="javascript" resolvedTheme="light" isStreaming>{source}</CodeThemeHighlighter>);
  view.rerender(<CodeThemeHighlighter language="text" resolvedTheme="light" isStreaming>{source}</CodeThemeHighlighter>);
  await act(async () => pending[0].resolve(html(source)));
  expect(view.container.querySelector(".hljs-keyword")).toBeNull();
  expect(view.container.querySelector("code")!.textContent).toBe(source);
  act(() => vi.advanceTimersByTime(120));
  expect(highlight.mock.calls[1][1]).toBe("text");
});

it.each(["source", "language"])("discards incompatible coloring when %s changes while preserving current source", async change => {
  const { pending } = controlHighlights();
  const view = render(<CodeThemeHighlighter language="javascript" resolvedTheme="dark">const old = 1;</CodeThemeHighlighter>);
  await act(async () => pending[0].resolve(html("const old = 1;")));
  const source = change === "source" ? "const current = 2;" : "const old = 1;";
  view.rerender(<CodeThemeHighlighter language={change === "language" ? "text" : "javascript"} resolvedTheme="dark">{source}</CodeThemeHighlighter>);
  expect(view.container.querySelector(".hljs-keyword")).toBeNull();
  expect(view.container.querySelector("pre")?.getAttribute("data-markdown-copy-text")).toBe(source);
  expect(view.container.textContent).toContain(source);
});

it("retains matching token nodes across appearance changes and fence closure while updating the cache contract", async () => {
  const { pending, highlight } = controlHighlights();
  const code = "const value = 1;";
  const view = render(<CodeThemeHighlighter language="javascript" resolvedTheme="dark" isStreaming>{code}</CodeThemeHighlighter>);
  await act(async () => pending[0].resolve(html(code)));
  const original = view.container.querySelector(".hljs-keyword");
  view.rerender(<CodeThemeHighlighter language="javascript" resolvedTheme="light" isStreaming>{code}</CodeThemeHighlighter>);
  expect(highlight).toHaveBeenCalledTimes(1);
  expect(view.container.querySelector(".hljs-keyword")).toBe(original);
  expect(view.container.querySelector("pre")?.getAttribute("data-code-highlight-theme")).toBe("light");
  view.rerender(<CodeThemeHighlighter language="javascript" resolvedTheme="light">{code}</CodeThemeHighlighter>);
  expect(view.container.querySelector(".hljs-keyword")).toBe(original);
  act(() => vi.advanceTimersByTime(120));
  expect(highlight).toHaveBeenLastCalledWith(code, "javascript", "codex", "light", { scope: "markdown", cache: true });
  await act(async () => pending[1].resolve(html(code)));
  expect(view.container.querySelector(".hljs-keyword")).toBe(original);
});

it("cancels the scheduled update and in-flight callback on unmount", async () => {
  const { pending, highlight } = controlHighlights();
  const view = render(<CodeThemeHighlighter resolvedTheme="light" isStreaming>first source</CodeThemeHighlighter>);
  view.rerender(<CodeThemeHighlighter resolvedTheme="light" isStreaming>first source grows</CodeThemeHighlighter>);
  view.unmount();
  act(() => vi.advanceTimersByTime(1000));
  await act(async () => pending[0].resolve(html("first source")));
  expect(highlight).toHaveBeenCalledTimes(1);
  expect(view.container.textContent).toBe("");
});

it("preserves readable literal source if both highlighting paths fail", async () => {
  const { pending } = controlHighlights();
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const source = '<unrecognized code>\n  with blank lines\n\n';
  const view = render(<CodeThemeHighlighter language="unknown" resolvedTheme="light" isStreaming>{source}</CodeThemeHighlighter>);
  await act(async () => pending[0].reject(new Error("tokenizer unavailable")));
  expect(view.container.querySelector("code")!.textContent).toBe(source);
  expect(view.container.querySelector(".hljs-keyword")).toBeNull();
  expect(view.container.querySelector("unrecognized")).toBeNull();
  expect(error).toHaveBeenCalledTimes(1);
});
