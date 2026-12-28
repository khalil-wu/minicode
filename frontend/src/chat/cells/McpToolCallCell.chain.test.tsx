/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "../../stores";
import type { ToolCallRecord } from "../../lib/tool-call-reducer";
import type { ActivityCellState } from "./cell-types";
import { ActivityCell } from "./ActivityCell";
import { McpToolCallCell } from "./McpToolCallCell";
import { McpSourceCallDetails } from "../../shell/tabs/sources/McpSourceCallDetails";
import { ProcessDetailReadingContext, TranscriptReadingContext } from "../transcript-reading-state";
import { CodexMcpCallIcon } from "./CodexMcpCallIcon";

const call = (id = "actual-call", overrides: Partial<ToolCallRecord> = {}): ToolCallRecord => ({ id, name: "transport_alias", args: { title: "Inspecting the actual window", code: "await tab.click(); await tab.evaluate();" },
  status: "success", startedAt: 1000, durationMs: 1267, mcpSource: { server: "cua_repl", tool: "js", result_meta: {} },
  mcpResult: { content: [{ type: "text", text: "Actual returned text" }] }, ...overrides });
const cell = (records: ToolCallRecord[]): ActivityCellState => ({ kind: "activity", id: "group", activityKind: "mcpToolCall", title: "Transport wrapper",
  collapsed: true, status: "done", startedAt: 1000, toolCallRecords: records });
beforeEach(() => useAppStore.setState({ conversationId: "another-owner", draft: "Unsaved user draft", reducedMotion: true, isConnected: false, resolvedTheme: "light" }));
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("actual MCP invocation transcript", () => {
  it("owns one row per actual call and preserves mixed record order without splitting script statements", () => {
    const first = call("first");
    const legacy: ToolCallRecord = { id: "legacy", name: "read_file", args: { path: "notes.txt" }, status: "success", startedAt: 1100, outputPreview: "Actual file bytes" };
    const last = call("last", { args: { title: "Checking the result", code: "await app.click(); await app.getState();" } });
    const { container } = render(<ActivityCell cell={cell([first, legacy, last])} conversationId="owner" />);
    const rows = [...container.querySelectorAll(".activity-cell")];
    expect(rows).toHaveLength(3);
    expect(rows[0].getAttribute("data-mcp-call-id")).toBe("first");
    expect(rows[1].textContent).toContain("notes.txt");
    expect(rows[2].getAttribute("data-mcp-call-id")).toBe("last");
    expect(container.querySelectorAll(".mc-mcp-call")).toHaveLength(2);
    expect(container.textContent).not.toContain("Transport wrapper");
    expect(container.textContent).not.toContain("await tab");
    expect(container.textContent).not.toContain("Actual returned text");
    expect(container.querySelector('[data-source-icon="desktop-light-16"]')).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Inspecting the actual window" }));
    expect(screen.getByText("Actual returned text")).toBeTruthy();
  });

  it("renders genuine failed text, structured and unknown results in the same invocation and preserves raw JSON and focus", async () => {
    const result = { content: [{ type: "text", text: "Actual execution error" }, { type: "future-content", actual: false },
      { type: "resource_link", uri: "resource://actual", title: "Actual resource" }, { type: "image", mimeType: "image/png", data: "actual-base64", _meta: { retained: true } }],
      isError: true, structuredContent: { actual: 42 }, extension: { retained: true } };
    const failed = call("failure", { status: "failed", mcpResult: result, outputPreview: "Flattened summary is not the typed result" });
    const { container } = render(<McpToolCallCell record={failed} conversationId="owner" />);
    const trigger = screen.getByRole("button", { name: "Inspecting the actual window" });
    fireEvent.click(trigger);
    expect(screen.getByText("Actual execution error")).toBeTruthy();
    expect(container.textContent).toContain('"future-content"');
    expect(container.textContent).toContain('"actual": 42');
    expect(screen.getByText("读取 Actual resource")).toBeTruthy();
    expect(screen.getByRole("img", { name: "工具返回的图像" }).getAttribute("src")).toBe("data:image/png;base64,actual-base64");
    expect(container.textContent).not.toContain("Flattened");
    expect(container.querySelector(".activity-cell-failed, [role=alert]")).toBeNull();
    expect(container.querySelectorAll(".mc-mcp-call")).toHaveLength(1);
    const raw = screen.getByRole("button", { name: "显示原始工具调用输出" });
    fireEvent.click(raw);
    const dialog = screen.getByRole("dialog", { name: "原始 cua_repl.js 工具调用输出" });
    expect(JSON.parse(dialog.querySelector("code")!.textContent!).result).toEqual(result);
    const close = within(dialog).getByRole("button", { name: "关闭对话框" });
    await waitFor(() => expect(document.activeElement).toBe(close));
    fireEvent.keyDown(close, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(raw);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(useAppStore.getState().draft).toBe("Unsaved user draft");
  });

  it("shows protocol errors as actual detail evidence and keeps pending invocations free of empty-result messages", () => {
    const pending = call("pending", { status: "running", transition: "prepared", mcpResult: undefined });
    const view = render(<McpToolCallCell record={pending} conversationId="owner" />);
    expect(screen.queryByText("工具未返回内容")).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
    expect(view.container.querySelector("[data-processing=true]")).toBeNull();
    view.rerender(<McpToolCallCell record={{ ...pending, status: "failed", developerDetail: "MCP transport closed: actual receiving error" }} conversationId="owner" />);
    fireEvent.click(screen.getByRole("button", { name: "Inspecting the actual window" }));
    expect(screen.getByText("MCP transport closed: actual receiving error")).toBeTruthy();
    expect(screen.queryByText("工具未返回内容")).toBeNull();
  });

  it("keeps the user's reading choice across completion, regrouping and virtualization using the real conversation/call identity", () => {
    const preferences = new Map<string, unknown>();
    const markReading = vi.fn();
    const frame = (record: ToolCallRecord, groupId = "group") => <TranscriptReadingContext.Provider value={preferences}>
      <ProcessDetailReadingContext.Provider value={markReading}><ActivityCell cell={{ ...cell([record]), id: groupId }} conversationId="owner" /></ProcessDetailReadingContext.Provider>
    </TranscriptReadingContext.Provider>;
    const pending = call("stable", { status: "running", transition: "running" });
    const first = render(frame(pending));
    fireEvent.click(screen.getByRole("button", { name: "Inspecting the actual window" }));
    expect(markReading).toHaveBeenCalled();
    expect(screen.getByText("Actual returned text")).toBeTruthy();
    first.rerender(frame({ ...pending, status: "success" }, "regrouped"));
    expect(screen.getByRole("button", { name: "Inspecting the actual window" }).getAttribute("aria-expanded")).toBe("true");
    first.unmount();
    render(frame({ ...pending, status: "success" }, "remounted"));
    expect(screen.getByRole("button", { name: "Inspecting the actual window" }).getAttribute("aria-expanded")).toBe("true");
  });

  it("keeps Sources' default structured-content behavior while main transcript preserves adjacent text", () => {
    const record = call("structured", { mcpResult: { content: [{ type: "text", text: "Adjacent actual text" }], structuredContent: { count: 3 } } });
    const sources = render(<McpSourceCallDetails record={record} conversationId="owner" />);
    expect(screen.queryByText("Adjacent actual text")).toBeNull();
    expect(sources.container.textContent).toContain('"count": 3');
    sources.unmount();
    render(<McpToolCallCell record={record} conversationId="owner" />);
    fireEvent.click(screen.getByRole("button", { name: "Inspecting the actual window" }));
    expect(screen.getByText("Adjacent actual text")).toBeTruthy();
  });

  it("does not project a partially announced call as a started MCP invocation", () => {
    const { container } = render(<ActivityCell cell={cell([call("announcement", { streamingAnnouncement: true, status: "pending", mcpResult: undefined })])} conversationId="owner" />);
    expect(container.querySelector(".mc-mcp-call")).toBeNull();
    expect(container.querySelector(".mc-mcp-call-sprite")).toBeNull();
  });
});

describe("native MCP running artwork", () => {
  it("waits for the actual native sprite decode, uses the computer animation during execution, and returns to static artwork with reduced motion", async () => {
    let finishDecode!: () => void;
    const decode = vi.fn(() => new Promise<void>(resolve => { finishDecode = resolve; }));
    vi.stubGlobal("Image", class { crossOrigin = ""; src = ""; decode = decode; });
    useAppStore.setState({ reducedMotion: false });
    const record = call("browser", { status: "running", mcpResult: undefined,
      mcpSource: { server: "cua_repl", tool: "js", result_meta: { "codex/toolSurface": { kind: "browserUse", backend: "iab" } } } });
    const view = render(<CodexMcpCallIcon record={record} active />);
    expect(view.container.querySelector('[data-source-icon="web-browser-cursor-light-16"]')).toBeTruthy();
    expect(view.container.querySelector(".computer-ughQ3P")).toBeNull();
    await act(async () => finishDecode());
    expect(view.container.querySelector(".computer-ughQ3P")).toBeTruthy();
    expect(view.container.querySelector(".frames-EwrXvD")?.getAttribute("style")).toContain("computer.a9bac71475.webp");
    expect(view.container.querySelector(".mc-mcp-call-original")?.getAttribute("data-hidden")).toBe("true");
    act(() => useAppStore.setState({ reducedMotion: true }));
    expect(view.container.querySelector(".mc-mcp-call-original")?.getAttribute("data-hidden")).not.toBe("true");
  });
});
