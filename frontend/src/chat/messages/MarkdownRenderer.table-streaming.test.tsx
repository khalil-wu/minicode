/* @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AssistantMarkdownCell } from "../cells/AssistantMarkdownCell";
import type { AssistantMarkdownCellState } from "../cells/cell-types";

vi.mock("mermaid", () => ({
  default: { initialize: vi.fn(), registerLayoutLoaders: vi.fn(), render: vi.fn() },
}));

afterEach(cleanup);

const tableA = "|Alpha|Link|\n|---|---|\n|A1|[A-one](https://example.invalid/a1)|\n|A2|[A-two](https://example.invalid/a2)|\n";
const tableB = "|Bravo|Link|\n|---|---|\n|B1|[B-one](https://example.invalid/b1)|\n|B2|[B-two](https://example.invalid/b2)|\n";
const initial = tableA + "\n" + tableB;
const row = "|B3|[B-three](https://example.invalid/b3)|\n";
const definition = "\n[unused]: https://example.invalid/unused\n";

const cell = (markdownSource: string, streaming = true): AssistantMarkdownCellState => ({
  kind: "assistant_markdown", id: "table-answer", messageId: "table-message", phase: "final",
  markdownSource, isStreaming: streaming, terminalStatus: streaming ? undefined : "completed",
  copyable: true, createdAt: 0,
});
const assistant = (source: string, streaming = true, owner = "table-owner") =>
  <AssistantMarkdownCell isTranscriptMode cell={cell(source, streaming)} conversationId={owner} turnId="table-turn" />;
const preview = () => screen.getByRole("dialog", { name: "表格预览" });

describe("FE-MARKDOWN-REFERENCE-APPEND-CLOSES-TABLE-PREVIEW", () => {
  it.each([
    { name: "second partitioned table", source: initial, tableIndex: 1, header: "Bravo" },
    { name: "first partitioned table", source: initial, tableIndex: 0, header: "Alpha" },
    { name: "second table initially parsed as a document", source: "[seed]: https://example.invalid/seed\n\n" + initial,
      tableIndex: 1, header: "Bravo" },
  ])("retains the $name through row append, reference append and settlement", async ({ source, tableIndex, header }) => {
    const view = render(assistant(source));
    expect(view.container.querySelector(".assistant-cell-wrap")?.getAttribute("data-streaming")).toBe("true");
    const root = view.container.querySelector(".md-body");
    const table = view.container.querySelectorAll(".md-table-content > table")[tableIndex];
    const trigger = screen.getAllByRole("button", { name: "展开表格" })[tableIndex];
    trigger.focus();
    fireEvent.click(trigger);
    const dialog = preview();
    const previewTable = dialog.querySelector("table");
    const region = within(dialog).getByRole("region", { name: "可横向滚动的表格" });
    const close = within(dialog).getByRole("button", { name: "关闭表格预览" });
    await waitFor(() => expect(document.activeElement).toBe(close));
    region.scrollTop = 23;
    region.scrollLeft = 17;

    for (const [content, streaming] of [[source + row, true], [source + row + definition, true],
      [source + row + definition, false]] as const) {
      view.rerender(assistant(content, streaming));
      expect(preview()).toBe(dialog);
      expect(dialog.querySelector("table")).toBe(previewTable);
      expect(dialog.querySelector("th")?.textContent).toBe(header);
      expect(view.container.querySelector(".md-body")).toBe(root);
      expect(view.container.querySelectorAll(".md-table-content > table")[tableIndex]).toBe(table);
      expect(screen.getAllByRole("button", { name: "展开表格" })[tableIndex]).toBe(trigger);
      expect(within(view.container).getByText("B3")).toBeTruthy();
      if (tableIndex === 1) expect(within(dialog).getByText("B3")).toBeTruthy();
      else expect(within(dialog).queryByText("B3")).toBeNull();
      expect(document.activeElement).toBe(close);
      expect(region.scrollTop).toBe(23);
      expect(region.scrollLeft).toBe(17);
    }
    fireEvent.keyDown(close, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "表格预览" })).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("resolves late shared references in the body and open preview while retaining first-definition precedence", () => {
    const source = initial.replace("[A-one](https://example.invalid/a1)", "[A-one][target]")
      .replace("[B-one](https://example.invalid/b1)", "[B-one][target]");
    const view = render(assistant(source));
    fireEvent.click(screen.getAllByRole("button", { name: "展开表格" })[1]);
    const dialog = preview();
    const table = dialog.querySelector("table");
    const resolved = source + "\n[target]: https://example.invalid/shared\n  \"Shared title\"\n";
    for (const content of [resolved, resolved + "\n[target]: https://example.invalid/duplicate\n"]) {
      view.rerender(assistant(content));
      expect(preview()).toBe(dialog);
      expect(dialog.querySelector("table")).toBe(table);
      for (const [scope, name] of [[view.container, "A-one"], [view.container, "B-one"], [dialog, "B-one"]] as const) {
        const link = within(scope).getByRole("link", { name });
        expect(link.getAttribute("href")).toBe("https://example.invalid/shared");
        expect(link.getAttribute("title")).toBe("Shared title");
      }
    }
  });

  it("keeps document-wide footnote numbering and return links while appending a definition to an open table", () => {
    const source = initial.replace("A1|", "A1[^note]|").replace("B1|", "B1[^note]|");
    const view = render(assistant(source));
    fireEvent.click(screen.getAllByRole("button", { name: "展开表格" })[1]);
    const dialog = preview();
    view.rerender(assistant(source + "\n[^note]: Shared footnote.\n"));
    expect(preview()).toBe(dialog);
    const root = view.container.querySelector<HTMLElement>(".md-body")!;
    const refs = root.querySelectorAll<HTMLAnchorElement>("a[data-footnote-ref]");
    const backs = root.querySelectorAll<HTMLAnchorElement>("a[data-footnote-backref]");
    expect(refs).toHaveLength(2);
    expect(backs).toHaveLength(2);
    expect(root.querySelectorAll("section[data-footnotes]")).toHaveLength(1);
    for (const link of [...refs, ...backs]) expect(root.contains(document.getElementById(link.hash.slice(1)))).toBe(true);
    expect(within(dialog).getByRole("link", { name: "1" }).hasAttribute("data-footnote-ref")).toBe(true);
  });

  it("keeps close-button and backdrop focus return after reference parsing, and closes for a different owner", async () => {
    const view = render(assistant(initial));
    const trigger = screen.getAllByRole("button", { name: "展开表格" })[1];
    trigger.focus();
    fireEvent.click(trigger);
    view.rerender(assistant(initial + definition));
    for (const close of ["button", "backdrop"] as const) {
      const dialog = preview();
      await waitFor(() => expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "关闭表格预览" })));
      if (close === "button") fireEvent.click(within(dialog).getByRole("button", { name: "关闭表格预览" }));
      else fireEvent.pointerDown(dialog.querySelector(".mc-image-view-dialog-frame")!);
      expect(screen.queryByRole("dialog", { name: "表格预览" })).toBeNull();
      expect(document.activeElement).toBe(trigger);
      fireEvent.click(trigger);
    }
    view.rerender(assistant(initial + definition, true, "other-owner"));
    expect(screen.queryByRole("dialog", { name: "表格预览" })).toBeNull();
    expect(trigger.isConnected).toBe(false);
  });

  it("keeps the second table attached to its authored piece after details and Windows-link normalization", () => {
    const prefix = "[Source](C:\\workspace\\prefix.ts:4:2)\n\n<details>\n<summary>A long summary that changes source offsets</summary>\n\nDetails body.\n\n</details>\n\n";
    const source = prefix + initial;
    const view = render(assistant(source));
    const details = view.container.querySelector("details");
    expect(details).not.toBeNull();
    const tables = view.container.querySelectorAll(".md-table-content > table");
    expect([...tables].map(table => table.querySelector("th")?.textContent)).toEqual(["Alpha", "Bravo"]);
    fireEvent.click(screen.getAllByRole("button", { name: "展开表格" })[1]);
    const dialog = preview();
    view.rerender(assistant(source + row + definition));
    expect(preview()).toBe(dialog);
    expect(dialog.querySelector("th")?.textContent).toBe("Bravo");
    expect(within(dialog).getByText("B3")).toBeTruthy();
    expect(view.container.querySelector("details")).toBe(details);
    expect(view.container.querySelectorAll(".md-table-content > table")[1]).toBe(tables[1]);
    expect(view.container.querySelectorAll("details")).toHaveLength(1);
  });

  it("renders one document footnote footer when the last authored piece is a standalone fence", () => {
    const source = "[^note]: Shared footnote.\n\n" + initial.replace("A1|", "A1[^note]|")
      + "\n```text\nLiteral code\n```\n";
    const view = render(assistant(source));
    expect(view.container.querySelectorAll("section[data-footnotes]")).toHaveLength(1);
    expect(within(view.container).getByText("Shared footnote.")).toBeTruthy();
    expect(view.container.querySelector("pre")?.textContent).toBe("Literal code");
    view.rerender(assistant(source + definition, false));
    expect(view.container.querySelectorAll("section[data-footnotes]")).toHaveLength(1);
    expect(view.container.querySelector("pre")?.textContent).toBe("Literal code");
  });
});
