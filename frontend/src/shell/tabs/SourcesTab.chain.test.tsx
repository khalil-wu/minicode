/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolCallRecord } from "../../lib/tool-call-reducer";
import type { McpToolResult } from "../../protocol/mcp-tool-result";
import { useAppStore } from "../../stores";
import type { ChatMessage } from "../../stores/types";
import * as clipboard from "../../lib/clipboard";
import * as preview from "../../chat/open-attachment-preview";
import { ConversationResourceRow } from "../../chat/ConversationResourceRow";
import { ConversationResourcesSection } from "../../chat/ConversationResourcesSection";
import { collectConversationResourceProvenance, type ConversationResourceItem } from "../../chat/conversation-sources";
import { applyTextScale, applyTheme } from "../../stores/shared-helpers";
import { SourcesTab } from "./SourcesTab";
import { McpSourceCallDetails } from "./sources/McpSourceCallDetails";
import { __resetOpenWebInBrowserForTests, projectBrowserRequestEvent, subscribeBrowserRequests } from "../../chat/open-web-in-browser";
import { readBrowserWorkbench } from "../../stores/browser-workbench";
import * as toastModule from "../../overlays/ToastContainer";

const wave = "UklGRjQAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YRAAAAAAAOgDGPz0AQz++gAG/wAA";
const call = (id: string, result?: McpToolResult, tool = "read"): ToolCallRecord => ({ id, name: `mcp__actual__${tool}`, args: { actual: id }, status: "success", startedAt: 1, durationMs: 1275,
  mcpSource: { server: "actual", tool, result_meta: {} }, mcpResult: result, output: "Flattened output must not be reconstructed", summary: "Flattened summary" });
const message = (id: string, records: ToolCallRecord[]): ChatMessage => ({ id, role: "assistant", content: "", timestamp: 1, terminalStatus: "completed",
  blocks: records.map(record => ({ type: "tool_call", record })) });
const setSources = (messages: ChatMessage[]) => useAppStore.setState({ conversationMessages: { owner: messages } });

beforeEach(() => {
  localStorage.clear();
  delete (window as { __MINICODE_RUNTIME__?: unknown }).__MINICODE_RUNTIME__;
  __resetOpenWebInBrowserForTests();
  useAppStore.setState({ conversationId: "different-active-owner", conversations: [{ id: "owner", title: "Owner", updatedAt: "", executionCwd: "/captured" }],
    messages: [], conversationMessages: {}, sideChats: {}, conversationHistoryPages: {}, isConnected: false, reducedMotion: true, resolvedTheme: "light", draft: "Unsaved draft",
    pendingConversationSwitchId: null, rightStackTab: "sources:owner", toasts: [] });
});
afterEach(() => { localStorage.clear(); delete (window as { __MINICODE_RUNTIME__?: unknown }).__MINICODE_RUNTIME__; __resetOpenWebInBrowserForTests(); cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); document.body.style.overflow = ""; });

describe("ordinary MCP Sources content and raw output", () => {
  it("owns a single result under one disclosure and displays genuine structured and nontext content", () => {
    setSources([message("answer", [call("one", { content: [{ type: "text", text: "Duplicated text" },
      { type: "resource_link", uri: "resource://actual", title: "Actual resource" }, { type: "unknown-native-block", actual: true }], structuredContent: { total: 3 } })])]);
    const { container } = render(<SourcesTab conversationId="owner" />);
    expect(screen.queryByRole("button", { name: "actual" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "read 1 次" }));
    expect(screen.queryByText("Duplicated text")).toBeNull();
    expect(screen.getByText("读取 Actual resource")).toBeTruthy();
    expect(container.textContent).toContain('"total": 3');
    expect(container.textContent).toContain('"unknown-native-block"');
    expect(container.textContent).not.toContain("Flattened");
    expect(container.querySelectorAll(".mc-conversation-source-call-disclosure")).toHaveLength(1);
    expect(screen.getAllByRole("button", { name: "显示原始工具调用输出" })).toHaveLength(1);
  });

  it("groups repeated calls with individual genuine results and excludes failed requests", () => {
    setSources([message("first", [call("one", { content: [{ type: "text", text: "First real body" }] })]),
      message("second", [call("two", { content: [{ type: "text", text: "Second real body" }] }), { ...call("failed", { content: [{ type: "text", text: "Failed body" }] }), status: "failed" }])]);
    const { container } = render(<SourcesTab conversationId="owner" />);
    fireEvent.click(screen.getByRole("button", { name: "read 2 次" }));
    expect(container.querySelectorAll(".mc-conversation-source-call-disclosure")).toHaveLength(1);
    expect(container.querySelectorAll(".mc-conversation-source-mcp")).toHaveLength(2);
    expect(screen.getByText("First real body")).toBeTruthy();
    expect(screen.getByText("Second real body")).toBeTruthy();
    expect(screen.queryByText("Failed body")).toBeNull();
    expect(screen.getAllByRole("button", { name: "显示原始工具调用输出" })).toHaveLength(2);
  });

  it("keeps old calls without a native result empty and never substitutes their flattened logs", () => {
    const { container } = render(<McpSourceCallDetails record={call("legacy")} conversationId="owner" />);
    expect(screen.getByText("工具未返回内容")).toBeTruthy();
    expect(container.textContent).not.toContain("Flattened");
  });

  it("copies the actual raw result once, handles copy failure truthfully, and restores focus on Escape", async () => {
    const result = { content: [{ type: "text", text: "Actual returned body", _meta: { retained: true } }], structuredContent: { total: 3 }, extension: { retained: true } };
    const copy = vi.spyOn(clipboard, "copyText");
    let finishCopy!: (success: boolean) => void;
    copy.mockImplementationOnce(() => new Promise(resolve => { finishCopy = resolve; }));
    render(<McpSourceCallDetails record={call("actual-call", result)} conversationId="owner" />);
    document.body.style.overflow = "clip";
    const trigger = screen.getByRole("button", { name: "显示原始工具调用输出" });
    fireEvent.click(trigger);
    const dialog = screen.getByRole("dialog", { name: "原始 actual.read 工具调用输出" });
    const close = within(dialog).getByRole("button", { name: "关闭对话框" });
    await waitFor(() => expect(document.activeElement).toBe(close));
    expect(document.body.style.overflow).toBe("hidden");
    vi.useFakeTimers();
    const copyButton = within(dialog).getByRole("button", { name: "复制代码" });
    fireEvent.click(copyButton);
    fireEvent.click(copyButton);
    expect(copy).toHaveBeenCalledTimes(1);
    expect(copyButton.getAttribute("aria-busy")).toBe("true");
    expect(JSON.parse(copy.mock.calls[0][0]).result).toEqual(result);
    expect(copy.mock.calls[0][0]).not.toContain("Flattened");
    await act(async () => finishCopy(true));
    fireEvent.click(within(dialog).getByRole("button", { name: "已复制" }));
    expect(copy).toHaveBeenCalledTimes(1);
    act(() => vi.advanceTimersByTime(2000));
    copy.mockResolvedValueOnce(false);
    fireEvent.click(within(dialog).getByRole("button", { name: "复制代码" }));
    await act(async () => {});
    expect(within(dialog).queryByRole("button", { name: "已复制" })).toBeNull();
    expect(within(dialog).getByRole("button", { name: "复制代码" }).getAttribute("aria-busy")).toBeNull();
    expect(copy).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
    fireEvent.keyDown(close, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(document.body.style.overflow).toBe("clip");
    expect(useAppStore.getState().draft).toBe("Unsaved draft");
  });

  it("opens a returned image through the shared image menu with the actual owner", async () => {
    const open = vi.spyOn(preview, "openLocalFilePreview").mockReturnValue(true);
    render(<McpSourceCallDetails conversationId="owner" record={call("image-call", { content: [{ type: "image", mimeType: "image/png", data: "actual-base64" }] })} />);
    const image = screen.getByRole("img", { name: "工具返回的图像" });
    fireEvent.contextMenu(image, { clientX: 40, clientY: 40 });
    fireEvent.click(await screen.findByRole("menuitem", { name: "在新标签页中打开图像" }));
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ id: "image-call:0", conversationId: "owner", mediaType: "image/png", kind: "image", url: "data:image/png;base64,actual-base64" }));
  });
});

describe("returned audio lifetime", () => {
  it("releases validated audio after a genuine playback error and rejects a mismatched replacement", async () => {
    const OriginalUrl = URL;
    const create = vi.fn((_blob: Blob) => "blob:actual-audio");
    const revoke = vi.fn();
    vi.stubGlobal("URL", class extends OriginalUrl { static createObjectURL = create; static revokeObjectURL = revoke; });
    const load = vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
    const view = render(<McpSourceCallDetails record={call("audio-call", { content: [{ type: "audio", mimeType: "audio/wav", data: wave }] })} conversationId="owner" />);
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    const audio = view.container.querySelector("audio")!;
    expect(audio.getAttribute("src")).toBe("blob:actual-audio");
    expect(create.mock.calls[0][0]).toMatchObject({ type: "audio/wav", size: 60 });
    fireEvent.error(audio);
    expect(screen.getByText("音频不可用")).toBeTruthy();
    expect(revoke).toHaveBeenCalledWith("blob:actual-audio");
    expect(load).toHaveBeenCalledTimes(1);
    view.rerender(<McpSourceCallDetails record={call("audio-call", { content: [{ type: "audio", mimeType: "audio/mpeg", data: wave }] })} conversationId="owner" />);
    await waitFor(() => expect(screen.getByText("音频不可用")).toBeTruthy());
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("releases the previous source on replacement and the current source on unmount", async () => {
    const OriginalUrl = URL;
    let sequence = 0;
    const create = vi.fn((_blob: Blob) => `blob:validated-${++sequence}`);
    const revoke = vi.fn();
    vi.stubGlobal("URL", class extends OriginalUrl { static createObjectURL = create; static revokeObjectURL = revoke; });
    const load = vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
    const record = (mimeType: string) => call("audio-call", { content: [{ type: "audio", mimeType, data: wave }] });
    const view = render(<McpSourceCallDetails record={record("audio/wav")} conversationId="owner" />);
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    const audio = view.container.querySelector("audio")!;
    expect(audio.getAttribute("src")).toBe("blob:validated-1");

    view.rerender(<McpSourceCallDetails record={record("audio/x-wav")} conversationId="owner" />);
    expect(audio.getAttribute("src")).toBeNull();
    expect(load).toHaveBeenCalledTimes(1);
    expect(revoke).toHaveBeenCalledWith("blob:validated-1");
    await waitFor(() => expect(create).toHaveBeenCalledTimes(2));
    expect(audio.getAttribute("src")).toBe("blob:validated-2");

    view.unmount();
    expect(audio.getAttribute("src")).toBeNull();
    expect(load).toHaveBeenCalledTimes(2);
    expect(revoke.mock.calls).toEqual([["blob:validated-1"], ["blob:validated-2"]]);
  });
});

const mountSourcesApplicationStyles = async () => {
  const { readFileSync } = await import("node:fs");
  const { resolve } = await import("node:path");
  const sourceRoot = resolve(process.cwd(), "src");
  const main = readFileSync(resolve(sourceRoot, "main.tsx"), "utf8");
  const imports = Array.from(main.matchAll(/^import\s+["']([^"']+\.css)["'];/gm), match => match[1]);
  const owners = ["chat/ChatContextCard.css", "shell/tabs/SourcesTab.css", "components/ProcessDisclosureChevron.css"];
  const style = document.createElement("style");
  // Use the owner sheets with the real application import chain. JSDOM has
  // no pointer hit testing or layout; project the declared hover/focus states
  // here and leave physical hit areas and keyboard defaults to Chromium.
  style.textContent = [...owners, ...imports].map(file => readFileSync(resolve(sourceRoot, file), "utf8")).join("\n")
    .replace(/@media\s*\(hover:\s*hover\)/g, "@media all")
    .replace(/:hover\b/g, "[data-source-css-hover]")
    .replace(/:focus-visible\b/g, "[data-source-css-focus]");
  document.head.appendChild(style);
  return style;
};

const sourceComputedValue = (element: Element, property: string): string => {
  const lookup = (name: string): string => {
    for (let current: Element | null = element; current; current = current.parentElement) {
      const value = getComputedStyle(current).getPropertyValue(name).trim();
      if (value) return value;
    }
    return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  };
  const substitute = (source: string, seen = new Set<string>()): string => {
    let result = source;
    for (let start = result.indexOf("var("); start >= 0; start = result.indexOf("var(")) {
      let depth = 1, end = start + 4, comma = -1;
      for (; end < result.length && depth; end++) {
        if (result[end] === "(") depth++;
        else if (result[end] === ")") depth--;
        else if (result[end] === "," && depth === 1 && comma < 0) comma = end;
      }
      const name = result.slice(start + 4, comma < 0 ? end - 1 : comma).trim();
      const fallback = comma < 0 ? "" : result.slice(comma + 1, end - 1).trim();
      const value = seen.has(name) ? fallback : lookup(name) || fallback;
      result = result.slice(0, start) + substitute(value, new Set([...seen, name])) + result.slice(end);
    }
    return result;
  };
  let value = "";
  for (let current: Element | null = element; current && !value; current = current.parentElement) {
    const candidate = getComputedStyle(current).getPropertyValue(property).trim();
    if (candidate !== "inherit" && candidate !== "unset") value = candidate;
  }
  return substitute(value).trim();
};

type SourceTheme = "light" | "dark" | "custom";
const paintSourceTheme = (theme: SourceTheme) => {
  applyTheme(theme === "dark" ? "dark" : "light", {
    appearanceColors: { light: null, dark: null }, appearanceThemes: { light: null, dark: null },
  });
  if (theme === "custom") {
    document.documentElement.style.setProperty("--text-primary", "#314159");
    document.documentElement.style.setProperty("--text-secondary", "#719181");
    document.documentElement.style.setProperty("--text-muted", "#cabcde");
    document.documentElement.style.setProperty("--border-focus", "#dfa100");
  }
};

describe("Sources presentation through the production stylesheet chain", () => {
  let styles: HTMLStyleElement;
  let savedHtmlStyle = "";
  let savedBodyStyle = "";
  let savedTheme: string | null = null;
  let savedWindowType: string | null = null;
  beforeAll(async () => { styles = await mountSourcesApplicationStyles(); });
  afterAll(() => styles.remove());
  beforeEach(() => {
    savedHtmlStyle = document.documentElement.style.cssText;
    savedBodyStyle = document.body.style.cssText;
    savedTheme = document.documentElement.getAttribute("data-theme");
    savedWindowType = document.documentElement.getAttribute("data-minicode-window-type");
    document.documentElement.style.fontSize = "16px";
    document.documentElement.setAttribute("data-minicode-window-type", "electron");
    applyTextScale(1);
    localStorage.removeItem("minicode.thread-summary-panel-section-expanded-sources");
  });
  afterEach(() => {
    document.documentElement.style.cssText = savedHtmlStyle;
    document.body.style.cssText = savedBodyStyle;
    for (const [key, value] of [["data-theme", savedTheme], ["data-minicode-window-type", savedWindowType]]) {
      if (value === null) document.documentElement.removeAttribute(key!);
      else document.documentElement.setAttribute(key!, value!);
    }
  });

  it.each(["light", "dark", "custom"] as const)("inherits only provided URL artwork from its owning %s summary/details row", theme => {
    paintSourceTheme(theme);
    const input: ChatMessage = { id: "provided", role: "user", timestamp: 1, content: "[Provided URL](https://provided.test/docs)",
      contextRefs: [{ kind: "file", name: "target.ts", path: "src/target.ts", workspaceRoot: "/captured" }] };
    const messages = [input, message("answer", [call("one", { content: [{ type: "text", text: "Actual result" }] })])];
    const { sources } = collectConversationResourceProvenance(messages, { conversationId: "owner", workspaceRoot: "/captured" });
    setSources(messages);
    const ordinaryUrl: ConversationResourceItem = { id: "read-url", label: "Read URL", url: "https://read.test/docs", detail: "Read URL",
      kind: "url", source: "url", messageId: "answer", references: [], activities: ["read"] };
    const { container } = render(<div id="root">
      <ConversationResourcesSection section="sources" items={sources} conversationId="owner" />
      <SourcesTab conversationId="owner" />
      <ConversationResourceRow item={ordinaryUrl} />
      <ConversationResourceRow item={ordinaryUrl} details />
    </div>);
    const summary = container.querySelector('.mc-chat-context-source[title="https://provided.test/docs"]')!;
    const details = container.querySelector('.mc-conversation-source-detail-heading[title="https://provided.test/docs"]')!;
    for (const [row, token] of [[summary, "--text-secondary"], [details, "--text-primary"]] as const) {
      const leading = row.querySelector(".mc-conversation-resource-leading")!;
      const svg = leading.querySelector("svg")!;
      expect(leading.getAttribute("data-provided-url")).toBe("true");
      expect(svg.getAttribute("width")).toBe("18");
      expect(svg.querySelector("path")?.getAttribute("fill")).toBe("currentColor");
      expect(sourceComputedValue(row, "color")).toBe(sourceComputedValue(row, token));
      for (const state of [null, "data-source-css-hover", "data-source-css-focus"]) {
        if (state) row.setAttribute(state, "");
        expect(sourceComputedValue(leading, "color")).toBe(sourceComputedValue(row, "color"));
        if (state) row.removeAttribute(state);
      }
    }
    const untouched = [...container.querySelectorAll(".mc-conversation-resource-leading")]
      .filter(leading => leading.getAttribute("data-provided-url") !== "true");
    expect(untouched.length).toBeGreaterThanOrEqual(4);
    for (const leading of untouched) expect(sourceComputedValue(leading, "color")).toBe(sourceComputedValue(leading, "--text-muted"));
    expect(sourceComputedValue(details.querySelector(".mc-conversation-source-detail-label > span")!, "font-weight")).toBe("500");
    expect(sourceComputedValue(details.querySelector(".mc-conversation-source-detail-label > span")!, "font-size")).toBe("13px");
  });

  it.each([1, 2])("keeps %i genuine MCP results under an intrinsic header with 12px body padding and no collapsed residue", count => {
    paintSourceTheme("light");
    const messages = Array.from({ length: count }, (_, i) => message(`answer-${i}`, [call(`call-${i}`, { content: [{ type: "text", text: `Genuine result ${i}` }] })]));
    setSources(messages);
    const { container } = render(<div id="root"><SourcesTab conversationId="owner" /></div>);
    const header = screen.getByRole("button", { name: `read ${count} 次` });
    expect(header.getAttribute("type")).toBe("button");
    expect(header.getAttribute("aria-expanded")).toBe("false");
    expect(getComputedStyle(header).display).toBe("inline-flex");
    expect(getComputedStyle(header).width).toBe("auto");
    expect(getComputedStyle(header).maxWidth).toBe("100%");
    expect(getComputedStyle(header).gap).toBe("4px");
    fireEvent.click(header);
    const body = container.querySelector(".mc-conversation-source-call-body")!;
    expect(getComputedStyle(body).paddingTop).toBe("12px");
    expect(getComputedStyle(body.closest(".mc-conversation-source-detail-content")!).paddingInlineStart).toBe("24px");
    expect(body.getAttribute("aria-hidden")).toBe("false");
    expect([...body.querySelectorAll("[data-call-id]")].map(node => node.getAttribute("data-call-id"))).toEqual(Array.from({ length: count }, (_, i) => `call-${count - 1 - i}`));
    expect(screen.getAllByRole("button", { name: "显示原始工具调用输出" })).toHaveLength(count);
    expect(useAppStore.getState().draft).toBe("Unsaved draft");
    fireEvent.click(header);
    expect(header.getAttribute("aria-expanded")).toBe("false");
    expect(container.querySelector(".mc-conversation-source-call-body")).toBeNull();
    expect(container.querySelector("[data-call-id]")).toBeNull();
    fireEvent.click(header);
    for (let i = 0; i < count; i++) expect(screen.getByText(`Genuine result ${i}`)).toBeTruthy();
  });

  it.each(["light", "dark", "custom"] as const)("uses tertiary-to-default hover and arrow-only keyboard focus for %s single/repeated MCP summaries", theme => {
    paintSourceTheme(theme);
    setSources([message("one", [call("read", { content: [{ type: "text", text: "Read body" }] })]),
      message("two", [call("write-one", { content: [{ type: "text", text: "First write" }] }, "write"),
        call("write-two", { content: [{ type: "text", text: "Second write" }] }, "write")])]);
    render(<div id="root"><SourcesTab conversationId="owner" /></div>);
    for (const name of ["read 1 次", "write 2 次"]) {
      const header = screen.getByRole("button", { name });
      const summary = header.querySelector("span")!;
      const arrow = header.querySelector("svg")!;
      expect(sourceComputedValue(summary, "font-size")).toBe("13px");
      expect(sourceComputedValue(summary, "line-height")).toBe("20px");
      expect(sourceComputedValue(summary, "color")).toBe(sourceComputedValue(summary, "--text-muted"));
      expect(arrow.getAttribute("width")).toBe("14");
      expect(arrow.getAttribute("height")).toBe("14");
      expect(getComputedStyle(arrow).opacity).toBe("0");
      header.setAttribute("data-source-css-hover", "");
      expect(sourceComputedValue(summary, "color")).toBe(sourceComputedValue(summary, "--text-primary"));
      expect(getComputedStyle(arrow).opacity).toBe("1");
      expect(sourceComputedValue(arrow, "color")).toBe(sourceComputedValue(arrow, "--text-muted"));
      header.removeAttribute("data-source-css-hover");
      header.focus();
      header.setAttribute("data-source-css-focus", "");
      expect(document.activeElement).toBe(header);
      expect(sourceComputedValue(summary, "color")).toBe(sourceComputedValue(summary, "--text-muted"));
      expect(sourceComputedValue(arrow, "color")).toBe(sourceComputedValue(arrow, "--text-primary"));
      expect(getComputedStyle(arrow).opacity).toBe("1");
      expect(getComputedStyle(header).outline).toBe("none");
      expect(sourceComputedValue(header, "box-shadow")).toBe(`inset 0 0 0 2px ${sourceComputedValue(header, "--border-focus")}`);
      header.removeAttribute("data-source-css-focus");
      fireEvent.click(header);
      expect(getComputedStyle(arrow).transform).toBe("rotate(90deg)");
      expect(getComputedStyle(arrow).opacity).toBe("1");
      expect(sourceComputedValue(summary, "color")).toBe(sourceComputedValue(summary, "--text-muted"));
      fireEvent.click(header);
      expect(getComputedStyle(arrow).transform).toBe("rotate(0deg)");
    }
  });

  it.each([1, 2])("truncates a long %i-call MCP tool summary inside its available width without shrinking the arrow", count => {
    paintSourceTheme("light");
    const tool = "long_actual_tool_".repeat(12);
    setSources([message("long", Array.from({ length: count }, (_, i) => call(`long-${i}`, { content: [{ type: "text", text: `Result ${i}` }] }, tool)))]);
    render(<div id="root" style={{ width: 240 }}><SourcesTab conversationId="owner" /></div>);
    const header = screen.getByRole("button", { name: `${tool} ${count} 次` });
    const summary = header.querySelector("span")!;
    expect(summary.textContent).toBe(`${tool} ${count} 次`);
    expect(getComputedStyle(header).width).toBe("auto");
    expect(getComputedStyle(header).maxWidth).toBe("100%");
    expect(Number.parseFloat(getComputedStyle(summary).minWidth)).toBe(0);
    expect(getComputedStyle(summary).flexGrow).toBe("1");
    expect(getComputedStyle(summary).overflow).toBe("hidden");
    expect(getComputedStyle(summary).whiteSpace).toBe("nowrap");
    expect(getComputedStyle(summary).textOverflow).toBe("ellipsis");
    expect(getComputedStyle(header.querySelector("svg")!).flexShrink).toBe("0");
  });

  it("leaves real Web search count/link disclosures on their existing surface and preserves their returned targets", () => {
    paintSourceTheme("light");
    const records: ToolCallRecord[] = [{ id: "search", name: "search_web", args: { query: "Actual query" }, status: "success", startedAt: 1,
      resultKind: "search", activityKind: "webSearch" },
      { id: "fetch", name: "fetch_web", args: {}, status: "success", startedAt: 1, resultKind: "web", evidenceType: "fetched", sourceUrl: "https://actual.test/report" }];
    setSources([message("web", records)]);
    const { container } = render(<div id="root"><SourcesTab conversationId="owner" /></div>);
    for (const name of ["搜索了 1 次", "打开了 1 个网页"]) {
      const header = screen.getByRole("button", { name });
      expect(header.parentElement!.hasAttribute("data-source-kind")).toBe(false);
      expect(getComputedStyle(header).width).toBe("100%");
      expect(sourceComputedValue(header.querySelector("span")!, "color")).toBe(sourceComputedValue(header, "--text-secondary"));
      header.setAttribute("data-source-css-hover", "");
      expect(sourceComputedValue(header.querySelector("span")!, "color")).toBe(sourceComputedValue(header, "--text-secondary"));
      fireEvent.click(header);
      expect(getComputedStyle(header.parentElement!.querySelector(".mc-conversation-source-call-body")!).paddingTop).toBe("8px");
    }
    expect(screen.getByText("Actual query")).toBeTruthy();
    expect(container.querySelector('.mc-conversation-source-web-link[title="https://actual.test/report"]')).toBeTruthy();
  });

  it("FE-SOURCES-LINK-PRIMARY-DISPOSITION: preserves primary-modifier background and Shift+primary foreground disposition in SourcesTab details and web-search opened links", async () => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    const browserNavigate = vi.fn(async (conversationId: string, targetId: string, url: string) => ({
      id: targetId, conversationId, type: "page" as const, url, title: "Background", active: false, loading: false, canGoBack: false, canGoForward: false,
    }));
    const openExternal = vi.fn(async () => true);
    (window as unknown as { __MINICODE_RUNTIME__: unknown }).__MINICODE_RUNTIME__ = {
      desktop: {
        platformInfo: { isDesktop: true, platform: "darwin", arch: "arm64" },
        openExternal,
        preferences: {
          get: async () => ({ urlOpenTarget: "in-app-browser", localUrlOpenTarget: "in-app-browser", externalBrowserLinkShortcut: "unassigned" }),
          set: async () => ({}),
          onChanged: () => () => {},
        },
        embeddedBrowser: {
          navigate: ({ id, url, conversationId }: { id: string; url: string; conversationId: string }) => browserNavigate(conversationId, id, url),
          close: async () => true,
        },
      },
    };

    const events: string[] = [];
    const unsubscribe = subscribeBrowserRequests((req) => {
      events.push(req.kind === "background" ? `${req.kind}:${req.phase}` : req.kind);
    });

    try {
      useAppStore.setState({
        conversationId: "owner",
        conversations: [{ id: "owner", title: "Owner", updatedAt: "", executionCwd: "/captured" }],
        rightStackTab: "sources:owner",
        pendingConversationSwitchId: null,
        toasts: [],
      });
      projectBrowserRequestEvent({
        id: "existing-tab", conversationId: "owner", type: "page", url: "https://existing.example/",
        title: "Existing", active: true, loading: false, canGoBack: false, canGoForward: false,
      });

      const records: ToolCallRecord[] = [
        { id: "search", name: "search_web", args: { query: "Actual query" }, status: "success", startedAt: 1, resultKind: "search", activityKind: "webSearch" },
        { id: "fetch", name: "fetch_web", args: {}, status: "success", startedAt: 1, resultKind: "web", evidenceType: "fetched", sourceUrl: "https://actual.test/report" },
      ];
      const sourceMessages: ChatMessage[] = [
        {
          id: "provided-url",
          role: "user",
          content: "",
          timestamp: 1,
          contextRefs: [{ kind: "url", name: "provided.test/doc", path: "https://provided.test/doc" }],
        },
        message("web", records),
      ];
      useAppStore.setState({ messages: sourceMessages });
      setSources(sourceMessages);
      const { container } = render(<div id="root"><SourcesTab conversationId="owner" /></div>);

      // 1. All-sources URL row (`ConversationResourceRow` with details) opens background tab without leaving sources:owner.
      const sourceRowButton = container.querySelector<HTMLButtonElement>("button.mc-conversation-source-detail-heading")!;
      expect(sourceRowButton.title).toBe("https://provided.test/doc");
      fireEvent.click(sourceRowButton, { metaKey: true });
      await waitFor(() => expect(browserNavigate).toHaveBeenCalledTimes(1));
      expect(browserNavigate.mock.calls[0][0]).toBe("owner");
      expect(browserNavigate.mock.calls[0][2]).toBe("https://provided.test/doc");
      expect(useAppStore.getState().rightStackTab).toBe("sources:owner");
      expect(readBrowserWorkbench("owner")?.activeId).toBe("existing-tab");

      // 2. WebSearchDetails "打开了 1 个网页" opened-page link button also honors Cmd-click background vs Shift+Cmd-click foreground.
      fireEvent.click(screen.getByRole("button", { name: "打开了 1 个网页" }));
      const webLinkBtn = container.querySelector<HTMLButtonElement>(".mc-conversation-source-web-link")!;
      fireEvent.click(webLinkBtn, { metaKey: true });
      await waitFor(() => expect(browserNavigate).toHaveBeenCalledTimes(2));
      expect(browserNavigate.mock.calls[1][2]).toBe("https://actual.test/report");
      expect(readBrowserWorkbench("owner")?.tabs).toHaveLength(3);
      expect(readBrowserWorkbench("owner")?.activeId).toBe("existing-tab");
      expect(useAppStore.getState().rightStackTab).toBe("sources:owner");

      fireEvent.click(webLinkBtn, { metaKey: true, shiftKey: true });
      await waitFor(() => expect(events).toContain("open"));
      expect(useAppStore.getState().rightStackTab).toBe("browser");
      expect(openExternal).not.toHaveBeenCalled();

      // 3. Switching active owner away rejects click on stale owner's SourcesTab item without mutating new owner.
      const pushToastSpy = vi.spyOn(toastModule, "pushToast");
      useAppStore.setState({ conversationId: "other-owner" });
      fireEvent.click(webLinkBtn, { metaKey: true });
      await waitFor(() => expect(pushToastSpy).toHaveBeenCalledWith(expect.stringContaining("会话已切换"), "error"));
      expect(browserNavigate).toHaveBeenCalledTimes(2);
    } finally {
      unsubscribe();
    }
  });
});
