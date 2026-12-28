/* @vitest-environment jsdom */
import { describe, expect, it } from "vitest";
import { hydrateMessages, toToolCallRecord } from "../chat/transcript-hydration";
import { getToolCallsFromMessage } from "../lib/content-blocks";
import { reduceToolCallResult, reduceToolCallStart, type ToolCallRecord } from "../lib/tool-call-reducer";
import { activityKindFromToolRecord, projectTurn } from "../lib/turn-projection";
import { mergeResumeToolCalls } from "../stores/shared-helpers";
import { normalizeInboundServerEvent } from "./server-event-validation";
import { getWebMcpCallsForSummaryPanel, mcpBrowserPageUrl, mcpInvocationTitle, mcpToolSurface, mcpWebMcpCalls, type McpToolSource } from "./mcp-tool-source";
import { mcpCallFaviconPage, mcpCallIconKind, mcpCallLabel, mcpCallWebMcpCalls } from "../chat/cells/mcp-call-presentation";
import { isBrowserRecord, readableRecordLabel, recordInputTarget } from "../chat/cells/activity-cell-helpers";

const browserMeta = { "codex/toolSurface": { kind: "browserUse", backend: "chrome", browserFamily: "edge", screenshot: { pageUrl: "https://captured.example/page" } },
  browser_use: { url: "https://captured.example/current" } };
const pendingSource: McpToolSource = { server: "cua_repl", tool: "js", plugin_id: "computer-use@local", result_meta: {} };
const completedSource: McpToolSource = { ...pendingSource, result_meta: browserMeta };
const record = (source = pendingSource): ToolCallRecord => ({ id: "actual-call", name: "transport_alias", args: { title: "  Checking\n  the   browser " },
  status: "success", startedAt: 10, mcpSource: source, mcpResult: { content: [{ type: "text", text: "Actual result" }] } });

describe("native MCP invocation source owners", () => {
  it("keeps pending identity and completion metadata through inbound, live, cold and resume without reclassifying the leaf", () => {
    const start = { type: "tool_call" as const, id: "actual-call", name: "transport_alias", args: { title: "Inspecting a page", code: "await tab.click(); await tab.evaluate()" },
      started_at: 1000, activity_kind: "browser", mcp_source: pendingSource };
    const inbound = normalizeInboundServerEvent(start);
    expect(inbound).toEqual(start);
    if (inbound?.type !== "tool_call") throw new Error("The actual pending call must enter normal tool_call ingress");
    const started = reduceToolCallStart(new Map(), inbound, 1000);
    expect(started.get(start.id)?.mcpSource).toEqual(pendingSource);
    expect(activityKindFromToolRecord(started.get(start.id)!)).toBe("mcpToolCall");
    const result = { type: "tool_result" as const, id: start.id, summary: "Actual result", status: "success" as const,
      mcp_source: completedSource, mcp_result: record().mcpResult, duration_ms: 1267 };
    const completed = normalizeInboundServerEvent(result);
    if (completed?.type !== "tool_result") throw new Error("The result must enter normal tool_result ingress");
    const liveMap = reduceToolCallResult(started, completed, 2267);
    const live = liveMap.get(start.id)!;
    expect(live.mcpSource).toEqual(completedSource);
    expect(mcpCallIconKind(live)).toBe("browser");
    const lateStart = reduceToolCallStart(liveMap, start, 3000).get(start.id)!;
    expect(lateStart).toMatchObject({ status: "success", mcpSource: completedSource, mcpResult: live.mcpResult });
    const [coldMessage] = hydrateMessages([{ id: "answer", role: "assistant", terminal_status: "completed", tool_calls: [live], blocks: [{ type: "tool_call", record: live }] }]);
    const cold = getToolCallsFromMessage(coldMessage)[0];
    expect(cold.mcpSource).toEqual(completedSource);
    expect(mcpCallFaviconPage(cold)).toBe("https://captured.example/current");
    expect(toToolCallRecord({ ...live, mcpSource: undefined, mcp_source: completedSource })?.mcpSource).toEqual(completedSource);
    expect(mergeResumeToolCalls([], [live])[0]).toMatchObject({ record: { mcpSource: completedSource, mcpResult: live.mcpResult } });
    expect(projectTurn([{ type: "tool_call", record: cold }]).activityItems[0]).toMatchObject({ kind: "mcpToolCall", records: [cold] });
    expect(activityKindFromToolRecord({ ...cold, streamingAnnouncement: true })).toBe("genericTool");
  });

  it("does not infer browser use from names, arguments, copied output or an untrusted server", () => {
    expect(mcpToolSurface({ ...completedSource, server: "arbitrary_mcp" })).toBeNull();
    expect(isBrowserRecord({ ...record(), name: "browser_control", args: { url: "https://copied.example" }, resultKind: "browser" })).toBe(false);
    expect(mcpCallIconKind(record())).toBe("computer");
    expect(mcpCallIconKind(record({ ...pendingSource, server: "node_repl" }))).toBe("command");
    expect(mcpCallIconKind(record({ ...pendingSource, server: "unknown" }))).toBe("mcp");
    expect(recordInputTarget(record(completedSource))).toBe("");
    expect(readableRecordLabel({ ...record(completedSource), displayHint: "cua_repl.js" })).toBe("Checking the browser");
  });

  it.each([
    { kind: "browserUse", backend: "unknown" },
    { kind: "browserUse", backend: "iab", browserFamily: "unknown" },
    { kind: "computerUse" },
    { kind: "computerUse", app: { kind: "appId", appId: "" } },
  ])("retains malformed metadata as raw evidence without declaring a surface: %j", surface => {
    const source = { ...pendingSource, result_meta: { "codex/toolSurface": surface } };
    expect(mcpToolSurface(source)).toBeNull();
    expect(source.result_meta["codex/toolSurface"]).toEqual(surface);
  });

  it("accepts actual computer identities and the native browser URL schema and priority", () => {
    expect(mcpToolSurface({ ...pendingSource, result_meta: { "codex/toolSurface": { kind: "computerUse", app: null } } })).toEqual({ kind: "computerUse", app: null });
    expect(mcpToolSurface({ ...pendingSource, result_meta: { "codex/toolSurface": { kind: "computerUse", app: { kind: "displayName", displayName: "Finder" } } } }))
      .toEqual({ kind: "computerUse", app: { kind: "displayName", displayName: "Finder" } });
    expect(mcpBrowserPageUrl(completedSource)).toBe("https://captured.example/current");
    expect(mcpBrowserPageUrl({ ...completedSource, result_meta: { "codex/toolSurface": browserMeta["codex/toolSurface"] } })).toBe("https://captured.example/page");
    expect(mcpBrowserPageUrl({ ...completedSource, result_meta: { ...browserMeta, browser_use: { url: "file:///captured" } } })).toBeNull();
    expect(mcpCallFaviconPage({ ...record(completedSource), status: "failed" })).toBeNull();
    expect(mcpCallFaviconPage({ ...record(completedSource), mcpResult: { content: [], isError: true } })).toBeNull();
    expect(mcpCallFaviconPage({ ...record(completedSource), mcpResult: undefined })).toBeNull();
  });

  it("uses native title normalization and source fallback without inventing a computer activity label", () => {
    expect(mcpInvocationTitle({ ...pendingSource, tool: "__JS__" }, { title: " \t Present\n file   " })).toBe("Present file");
    const title = mcpInvocationTitle(pendingSource, { title: "A".repeat(79) + " rest" });
    expect(title).toBe("A".repeat(79) + "…");
    expect(mcpInvocationTitle(pendingSource, { title: "  \n " })).toBeUndefined();
    expect(mcpInvocationTitle({ ...pendingSource, tool: "not_js" }, { title: "Ignored" })).toBeUndefined();
    expect(mcpCallLabel({ ...record(), args: {} })).toBe("Js");
    expect(mcpCallLabel({ ...record(completedSource), args: {} })).toBe("Used Chrome");
    expect(mcpCallLabel({ ...record({ ...completedSource, result_meta: { "codex/toolSurface": { kind: "browserUse", backend: "iab" } } }), args: {} })).toBe("Used the browser");
    expect(mcpCallLabel(record({ ...pendingSource, tool: "read_GitHub_PRs" }))).toBe("Read GitHub PRs");
  });

  it("W6FE2-14: parses browser_use screenshot.pageUrl and webMcpCalls traces from codex/toolSurface", () => {
    const webMcpSource: McpToolSource = {
      server: "cua_repl",
      tool: "js",
      result_meta: {
        browser_use: { url: "https://docs.example.com/guide" },
        "codex/toolSurface": {
          kind: "browserUse",
          backend: "iab",
          screenshot: { pageUrl: "https://docs.example.com/guide" },
          webMcpCalls: [
            { kind: "listTools", sourceHostname: "docs.example.com", outputJson: '["search"]', outputTruncated: false },
            {
              kind: "invokeTool",
              name: "search_docs",
              title: "Search docs",
              readOnlyHint: true,
              sourceHostname: "docs.example.com",
              inputJson: '{"q":"webmcp"}',
              inputTruncated: false,
              outputJson: '{"hits":2}',
              outputTruncated: false,
            },
          ],
        },
      },
    };
    expect(mcpBrowserPageUrl(webMcpSource)).toBe("https://docs.example.com/guide");
    expect(mcpWebMcpCalls(webMcpSource)).toHaveLength(2);
    expect(getWebMcpCallsForSummaryPanel(webMcpSource)[1]).toMatchObject({
      kind: "invokeTool",
      name: "search_docs",
      readOnlyHint: true,
      sourceHostname: "docs.example.com",
    });
    expect(mcpCallWebMcpCalls(record(webMcpSource))).toHaveLength(2);
  });
});
