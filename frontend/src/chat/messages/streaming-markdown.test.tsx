/* @vitest-environment jsdom */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { StreamingMarkdownPartition } from "./streaming-markdown";
import { MarkdownRenderer } from "./MarkdownRenderer";
import { fromMarkdown } from "mdast-util-from-markdown";
import mermaid from "mermaid";
import { useAppStore } from "../../stores";

vi.mock("mdast-util-from-markdown", async load => {
  const actual = await load<typeof import("mdast-util-from-markdown")>();
  return { ...actual, fromMarkdown: vi.fn(actual.fromMarkdown) };
});

vi.mock("mermaid", () => ({
  default: { initialize: vi.fn(), registerLayoutLoaders: vi.fn(), render: vi.fn() },
}));

beforeEach(() => {
  vi.mocked(mermaid.initialize).mockClear();
  vi.mocked(mermaid.render).mockReset().mockImplementation(async id => ({
    svg: `<svg xmlns="http://www.w3.org/2000/svg" id="${id}" viewBox="0 0 100 60"><text>Rendered Mermaid</text></svg>`,
  }));
});

afterEach(() => { cleanup(); vi.mocked(fromMarkdown).mockClear(); });

it("uses identical paragraph styling before and after the streaming partition is remounted", () => {
  const source = "First paragraph\n\nSecond paragraph\n\n## Details\n\nFinal paragraph";
  const streamed = render(<MarkdownRenderer content={source} isStreaming />);
  streamed.rerender(<MarkdownRenderer content={source} isStreaming={false} />);
  const paragraphs = [...streamed.container.querySelectorAll("p")].map(p => [p.textContent, p.className, p.getAttribute("style")]);
  streamed.unmount();
  const restored = render(<MarkdownRenderer content={source} isStreaming={false} />);
  expect([...restored.container.querySelectorAll("p")].map(p => [p.textContent, p.className, p.getAttribute("style")])).toEqual(paragraphs);
  expect(paragraphs).toHaveLength(3);
});

it("scans completed lines once and preserves list/fence/math blocks", () => {
  const value = "# Title\n\n- first\n\n- second\n\nNext\n\n```ts\nconst x = 1;\n\nconst y = 2;\n```\n\n$$\na+b\n\nc+d\n$$\n\nEnd";
  const partition = new StreamingMarkdownPartition();
  let view = partition.push("");
  for (let i = 1; i <= value.length; i++) view = partition.push(value.slice(0, i));
  expect(partition.scannedCharacters).toBeLessThanOrEqual(value.length);
  expect(view.parts.some((part) => part.content.includes("- first") && part.content.includes("- second"))).toBe(true);
  expect(view.parts.some((part) => part.content.includes("const x") && part.content.includes("const y"))).toBe(true);
  expect(view.parts.some((part) => part.content.includes("a+b") && part.content.includes("c+d"))).toBe(true);
});

it("keeps old completed blocks mounted when a new completed paragraph arrives", () => {
  const first = "## Heading\n\nFirst **paragraph**.\n\nSecond";
  const { container, rerender } = render(<MarkdownRenderer content={first} isStreaming />);
  const heading = container.querySelector("h2");
  const paragraph = container.querySelector("p");
  rerender(<MarkdownRenderer content={`${first} completed.\n\nThird paragraph`} isStreaming />);
  expect(container.querySelector("h2")).toBe(heading);
  expect(container.querySelector("p")).toBe(paragraph);
  expect(container.textContent).toContain("Second completed.");
});

it("keeps the mutable paragraph mounted when it becomes a completed block", () => {
  const view = render(<MarkdownRenderer content="First **paragraph**" isStreaming />);
  const paragraph = view.container.querySelector("p");
  view.rerender(<MarkdownRenderer content="First **paragraph**\n\nNext paragraph" isStreaming />);
  expect(view.container.querySelector("p")).toBe(paragraph);
});

it.each([
  ["  ~~~~typescript metadata", "  const indented = 1;\n   const next = 2;", "  ~~~~"],
  ["````javascript", "const literal = '```';\n```", "````"],
  ["```text", "<tag> literal &amp; \\(value\\)\n", "```"],
])("uses the canonical parser for a completed standalone fence %s", (opening, code, closing) => {
  const source = `${opening}\n${code}\n${closing}\n`;
  const streamed = render(<MarkdownRenderer content={`${opening}\n${code}`} isStreaming />);
  streamed.rerender(<MarkdownRenderer content={source} isStreaming={false} />);
  const projected = streamed.container.querySelector(".code-block-wrapper")?.getAttribute("data-markdown-copy-text");
  streamed.unmount();
  const restored = render(<MarkdownRenderer content={source} />);
  expect(restored.container.querySelector(".code-block-wrapper")?.getAttribute("data-markdown-copy-text")).toBe(projected);
});

it("resolves later reference definitions across completed chunks", () => {
  const { rerender } = render(<MarkdownRenderer content={"Earlier [reference][ref].\n\nAnother paragraph"} isStreaming />);
  rerender(<MarkdownRenderer content={"Earlier [reference][ref].\n\nAnother paragraph\n\n[ref]: https://example.com\n"} isStreaming />);
  expect(screen.getByRole("link", { name: "reference" }).getAttribute("href")).toBe("https://example.com");
});

it("resets partition ownership when the source is replaced", () => {
  const partition = new StreamingMarkdownPartition();
  partition.push("Old paragraph\n\nOld tail");
  const view = partition.push("Replacement\n\nNew tail");
  expect(view.parts.map((part) => part.content).join("") + view.tail.content).toBe("Replacement\n\nNew tail");
});

it("preserves a multi-paragraph list as one list during streaming", () => {
  const { container } = render(<MarkdownRenderer content={"- first\n\n- second\n\nOutside list\n\n"} isStreaming />);
  expect(container.querySelectorAll("ul")).toHaveLength(1);
  expect(container.querySelectorAll("li")).toHaveLength(2);
});

it.each(["closed", "settled"] as const)("keeps an open code fence literal without parsing it until %s", outcome => {
  const code = [String.raw`const path = "C:\work\file.ts";`,
    String.raw`const literal = "$$price$$ [1] \(raw\)";`, "```"].join("\n");
  const source = "````typescript\n" + code;
  const view = render(<MarkdownRenderer content={source} isStreaming />);
  expect(fromMarkdown).not.toHaveBeenCalled();
  expect(view.container.querySelector("pre")?.getAttribute("data-markdown-copy-text")).toBe(code);
  const continued = code + "\nconst tail = '$literal';";
  view.rerender(<MarkdownRenderer content={"````typescript\n" + continued} isStreaming />);
  expect(fromMarkdown).not.toHaveBeenCalled();
  expect(view.container.querySelector("pre")?.getAttribute("data-markdown-copy-text")).toBe(continued);

  view.rerender(<MarkdownRenderer content={"````typescript\n" + continued + (outcome === "closed" ? "\n````\n\nOutside \\(x+y\\)" : "")}
    isStreaming={outcome === "closed"} />);
  expect(fromMarkdown).toHaveBeenCalled();
  expect(view.container.querySelector("[data-markdown-copy-text]")?.getAttribute("data-markdown-copy-text")).toBe(continued);
  if (outcome === "closed") expect(view.container.querySelector(".katex")).not.toBeNull();
});

it.each(["closed", "settled"] as const)("renders an open Mermaid fence only after it is %s, including a closing line without LF", async outcome => {
  const code = "flowchart TD\nMERMAID_OPEN[Open] --> MERMAID_LATER[Done]";
  const view = render(<MarkdownRenderer content={`\`\`\`mermaid\n${code}`} isStreaming />);
  expect(screen.getByRole("status").textContent).toBe("正在加载图表");
  expect(mermaid.render).not.toHaveBeenCalled();
  expect(view.container.querySelector(".md-mermaid-block")?.getAttribute("data-markdown-copy")).toBe("exclude");
  view.rerender(<MarkdownRenderer content={`\`\`\`mermaid\n${code}${outcome === "closed" ? "\n```" : ""}`}
    isStreaming={outcome === "closed"} />);
  await screen.findByRole("img", { name: "Mermaid 图表" });
  expect(mermaid.render).toHaveBeenCalledTimes(1);
  expect(vi.mocked(mermaid.render).mock.calls[0][1]).toBe(code);
  expect(screen.queryByRole("status")).toBeNull();
  expect(view.container.querySelector(".md-mermaid-block")?.getAttribute("data-markdown-copy-text")).toBe(`\`\`\`mermaid\n${code}\n\`\`\``);
});

it.each([
  { name: "quote", open: "> ```mermaid\n> flowchart TD\n> QUOTE_A[Quote] --> QUOTE_B[Done]", close: "\n> ```", parent: "blockquote", after: "\n>\n> Quote after" },
  { name: "list", open: "1. List before\n\n   ```mermaid\n   flowchart TD\n   LIST_A[List] --> LIST_B[Done]", close: "\n   ```", parent: "li", after: "\n\n   List after\n\n2. Second item" },
])("renders a closed Mermaid fence in a streaming $name without moving it out of its container", async fixture => {
  const view = render(<MarkdownRenderer content={fixture.open} isStreaming />);
  expect(screen.getByRole("status")).toBeTruthy();
  expect(mermaid.render).not.toHaveBeenCalled();
  view.rerender(<MarkdownRenderer content={fixture.open + fixture.close} isStreaming />);
  const diagram = await screen.findByRole("img", { name: "Mermaid 图表" });
  expect(diagram.closest(fixture.parent)).not.toBeNull();
  expect(mermaid.render).toHaveBeenCalledTimes(1);
  view.rerender(<MarkdownRenderer content={fixture.open + fixture.close + fixture.after} isStreaming />);
  await waitFor(() => expect(view.container.querySelector(".md-mermaid-svg > svg")).not.toBeNull());
  const container = view.container.querySelector(".md-mermaid-svg")?.closest(fixture.parent);
  expect(container?.textContent).toContain(fixture.name === "quote" ? "Quote after" : "List after");
  if (fixture.name === "list") expect(view.container.querySelectorAll("ol > li")).toHaveLength(2);
});

function pendingMermaidSvg() {
  let resolve!: (value: { svg: string }) => void;
  const promise = new Promise<{ svg: string }>(done => { resolve = done; });
  return { promise, resolve: (label: string) => resolve({ svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 60"><text>${label}</text></svg>` }) };
}

it("discards a pending Mermaid result when a different owner replaces the message", async () => {
  const old = pendingMermaidSvg(), current = pendingMermaidSvg();
  vi.mocked(mermaid.render).mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);
  const source = (node: string) => `\`\`\`mermaid\nflowchart TD\n${node}[Message] --> END[Done]\n\`\`\``;
  const view = render(<MarkdownRenderer key="owner-old" conversationId="owner-old" content={source("OLD")} />);
  try {
    await waitFor(() => expect(mermaid.render).toHaveBeenCalledTimes(1));
    view.rerender(<MarkdownRenderer key="owner-new" conversationId="owner-new" content={source("CURRENT")} />);
    await act(async () => { old.resolve("Previous owner's diagram"); });
    await waitFor(() => expect(mermaid.render).toHaveBeenCalledTimes(2));
    expect(screen.queryByText("Previous owner's diagram")).toBeNull();
    expect(view.container.querySelector(".md-mermaid-svg")).toBeNull();
    await act(async () => { current.resolve("Current owner's diagram"); });
    await screen.findByText("Current owner's diagram");
    expect(screen.queryByText("Previous owner's diagram")).toBeNull();
    expect(document.querySelector("[data-mermaid-render-staging]")).toBeNull();
  } finally {
    await act(async () => { old.resolve("Previous owner's diagram"); current.resolve("Current owner's diagram"); });
  }
});

it("discards a pending Mermaid result after unmount and cleans its staging DOM", async () => {
  const pending = pendingMermaidSvg();
  vi.mocked(mermaid.render).mockReturnValueOnce(pending.promise);
  const view = render(<MarkdownRenderer content={"```mermaid\nflowchart TD\nUNMOUNT_A --> UNMOUNT_B\n```"} />);
  try {
    await waitFor(() => expect(mermaid.render).toHaveBeenCalledTimes(1));
    view.unmount();
    await act(async () => { pending.resolve("Unmounted diagram"); });
    await waitFor(() => expect(document.querySelector("[data-mermaid-render-staging]")).toBeNull());
    expect(screen.queryByText("Unmounted diagram")).toBeNull();
  } finally {
    await act(async () => { pending.resolve("Unmounted diagram"); });
  }
});

it("cancels the previous Mermaid theme result while the replacement render is pending", async () => {
  const previousTheme = useAppStore.getState().resolvedTheme;
  const nextTheme = previousTheme === "dark" ? "light" : "dark";
  const old = pendingMermaidSvg(), current = pendingMermaidSvg();
  vi.mocked(mermaid.render).mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);
  const view = render(<MarkdownRenderer content={"```mermaid\nflowchart TD\nTHEME_A --> THEME_B\n```"} />);
  try {
    await waitFor(() => expect(mermaid.render).toHaveBeenCalledTimes(1));
    act(() => { useAppStore.setState({ resolvedTheme: nextTheme }); });
    await act(async () => { old.resolve("Previous theme diagram"); });
    await waitFor(() => expect(mermaid.render).toHaveBeenCalledTimes(2));
    expect(screen.queryByText("Previous theme diagram")).toBeNull();
    expect(view.container.querySelector(".md-mermaid-svg")).toBeNull();
    expect(vi.mocked(mermaid.initialize).mock.calls.at(-1)?.[0]).toMatchObject({ darkMode: nextTheme === "dark" });
    await act(async () => { current.resolve("Current theme diagram"); });
    await screen.findByText("Current theme diagram");
    expect(document.querySelector("[data-mermaid-render-staging]")).toBeNull();
  } finally {
    view.unmount();
    await act(async () => { old.resolve("Previous theme diagram"); current.resolve("Current theme diagram"); });
    act(() => { useAppStore.setState({ resolvedTheme: previousTheme }); });
  }
});

it("PERF-03: keeps incremental chunking across closed HTML blocks without locking wholeDocument and preserves committed DOM nodes after reference definitions", () => {
  const partition = new StreamingMarkdownPartition();
  const withHtml = "Intro paragraph.\n\n<details>\n<summary>More</summary>\n\nInner text\n</details>\n\nFollowing paragraph.\n\nTail";
  const htmlView = partition.push(withHtml);
  expect(htmlView.wholeDocument).toBe(false);
  expect(htmlView.parts.some((p) => p.content.includes("<details>") && p.content.includes("</details>"))).toBe(true);
  expect(htmlView.tail.content).toBe("Tail");

  // Even when a reference definition triggers wholeDocument, unaffected committed blocks keep exact DOM identity across subsequent tail deltas.
  const base = "Alpha [link][ref].\n\nStable unaffected paragraph.\n\n[ref]: https://example.com\n\nTail one";
  const view = render(<MarkdownRenderer content={base} isStreaming />);
  const stableParagraph = [...view.container.querySelectorAll("p")].find((p) => p.textContent === "Stable unaffected paragraph.");
  expect(stableParagraph).toBeTruthy();
  view.rerender(<MarkdownRenderer content={`${base} growing tail delta`} isStreaming />);
  const afterParagraph = [...view.container.querySelectorAll("p")].find((p) => p.textContent === "Stable unaffected paragraph.");
  expect(afterParagraph).toBe(stableParagraph);
});
