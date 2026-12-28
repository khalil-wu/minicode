/* @vitest-environment jsdom */
import { expect, it } from "vitest";
import { reduceToolCallResult, reduceToolCallStart } from "../lib/tool-call-reducer";
import { toToolCallRecord } from "../chat/transcript-hydration";
import { mergeResumeToolCalls } from "../stores/shared-helpers";
import { normalizeInboundServerEvent } from "./server-event-validation";
import { isMcpToolSource, type McpToolSource } from "./mcp-tool-source";

it.each([
  {},
  { "openai/resourceActivities": { version: 9, resources: [] } },
  { "openai/resourceActivities": { version: 1, resources: [] }, "openai/toolSource": { version: 1, providers: [] } },
  { "openai/resourceActivities": { version: 1, resources: [{ id: "actual", url: "https://source.example/report", activities: ["read", "updated"] }] } },
])("keeps absent, invalid and valid metadata through live, cold and resume owners: %j", result_meta => {
  const source: McpToolSource = { server: "actual-server", tool: "actual-tool", plugin_id: "actual@local", result_meta };
  const event = { type: "tool_result" as const, id: "actual-call", summary: "Actual result", mcp_source: source };
  expect(normalizeInboundServerEvent(event)).not.toBeNull();
  const started = reduceToolCallStart(new Map(), { type: "tool_call", id: "actual-call", name: "mcp__actual__tool", args: {} });
  const live = reduceToolCallResult(started, event).get("actual-call")!;
  expect(live.mcpSource).toEqual(source);
  expect(toToolCallRecord({ ...live, mcpSource: undefined, mcp_source: source })?.mcpSource).toEqual(source);
  expect(mergeResumeToolCalls([], [{ id: "actual-call", name: live.name, args: {}, mcp_source: source }])[0]).toMatchObject({ record: { mcpSource: source } });
  expect(toToolCallRecord({ ...live, mcpSource: undefined, summary: JSON.stringify({ mcp_source: source }) })?.mcpSource).toBeUndefined();
});

it("keeps the first committed source across a delayed terminal result", () => {
  const first: McpToolSource = { server: "first", tool: "read", result_meta: {} };
  const later: McpToolSource = { server: "later", tool: "write", result_meta: {} };
  const started = reduceToolCallStart(new Map(), { type: "tool_call", id: "actual-call", name: "mcp__actual__tool", args: {} });
  const committed = reduceToolCallResult(started, { type: "tool_result", id: "actual-call", summary: "Actual", mcp_source: first });
  const delayed = reduceToolCallResult(committed, { type: "tool_result", id: "actual-call", summary: "Delayed", status: "failed", mcp_source: later });
  expect(delayed.get("actual-call")?.mcpSource).toEqual(first);
});

it("requires an actual transport identity and metadata object", () => {
  expect(isMcpToolSource({ server: "", tool: "read", result_meta: {} })).toBe(false);
  expect(isMcpToolSource({ server: "actual", tool: "read", result_meta: [] })).toBe(false);
  expect(isMcpToolSource({ server: "actual", tool: "read", result_meta: { "openai/resourceActivities": null } })).toBe(true);
});
