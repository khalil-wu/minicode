/* @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { LanguageProvider } from "../../i18n";
import { ActivityCell } from "./ActivityCell";
import type { ActivityCellState } from "./cell-types";
import type { ToolCallRecord } from "../../lib/tool-call-reducer";

const open = vi.hoisted(() => vi.fn());
vi.mock("../open-web-target", () => ({ openWebTarget: open }));
afterEach(() => { cleanup(); open.mockClear(); });
const record = (overrides: Partial<ToolCallRecord> = {}): ToolCallRecord => ({ id: "source-call", name: "web__run", args: {},
  status: "success", startedAt: 1000, summary: "Model-only text https://decoy.test", activityKind: "webSearch",
  webSearch: { query: "source query", action: { type: "search", query: "source query", queries: null }, results: [
    { type: "text_result", url: "https://source.test/page", title: "Source title" },
    { type: "image_result", url: "https://image.test" } ] }, ...overrides });
const cell = (tool: ToolCallRecord): ActivityCellState => ({ kind: "activity", id: "web-cell", activityKind: "webSearch", title: "ignored",
  status: tool.status === "running" ? "running" : tool.status === "failed" ? "failed" : "done", toolCallRecords: [tool], collapsed: true });
const view = (tool: ToolCallRecord) => <LanguageProvider locale="en-US"><ActivityCell cell={cell(tool)} conversationId="actual-owner" /></LanguageProvider>;

it("renders the source summary, structured-source disclosure, favicon and actual owner link action", () => {
  const result = render(view(record()));
  expect(screen.getByText("Searched the web")).toBeTruthy();
  expect(screen.getByText("for source query")).toBeTruthy();
  expect(screen.queryByText(/Model-only/)).toBeNull();
  const header = screen.getByRole("button", { name: "Searched the web for source query" });
  expect(header.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(header);
  expect(header.getAttribute("aria-expanded")).toBe("true");
  const link = screen.getByRole("link", { name: "Source title" });
  expect(link.getAttribute("href")).toBe("https://source.test/page");
  fireEvent.click(link);
  expect(open).toHaveBeenCalledWith("https://source.test/page", { conversationId: "actual-owner" });
  const image = result.container.querySelector("img")!;
  expect(image.getAttribute("src")).toBe("https://t0.gstatic.com/faviconV2?client=SOCIAL&type=FAVICON&fallback_opts=TYPE,SIZE,URL&url=https%3A%2F%2Fsource.test&size=32&drop_404_icon=true");
  expect(image.getAttribute("referrerpolicy")).toBe("no-referrer");
  expect(image.style.opacity).toBe("0");
  fireEvent.load(image);
  expect(image.style.opacity).toBe("1");
  expect(screen.queryByText("image.test")).toBeNull();
});

it("completed HTTP failure remains the native completed web summary with no invented error disclosure", () => {
  const result = render(view(record({ status: "failed", summary: "HTTP provider error", webSearch: {
    query: "", action: { type: "other" }, results: null } })));
  expect(screen.getByText("Searched the web")).toBeTruthy();
  expect(screen.queryByRole("button")).toBeNull();
  expect(screen.queryByText(/HTTP provider error/)).toBeNull();
  expect(result.container.querySelector("[data-status=done]")).toBeTruthy();
});

it("planned argument announcements wait for the accepted native begin and show empty active detail", () => {
  const result = render(view(record({ status: "pending", webSearch: undefined })));
  expect(result.container.textContent).toBe("");
  result.rerender(view(record({ status: "running", webSearch: undefined })));
  expect(screen.getAllByText("Searching the web").length).toBeGreaterThan(0);
  expect(screen.queryByRole("button")).toBeNull();
});
