/* @vitest-environment jsdom */
import { expect, it } from "vitest";
import fixture from "../../../backend/tests/fixtures/mcp-public-result-chain.json";
import { hydrateMessages, toToolCallRecord } from "../chat/transcript-hydration";
import { getToolCallsFromMessage } from "../lib/content-blocks";
import { reduceToolCallResult, reduceToolCallStart, type ToolCallRecord } from "../lib/tool-call-reducer";
import { mergeResumeToolCalls } from "../stores/shared-helpers";
import type { ToolResultEvent } from "./streaming-types";
import { isMcpToolResult, type McpToolResult } from "./mcp-tool-result";
import { normalizeInboundServerEvent } from "./server-event-validation";

// The backend provenance test consumes this same wire response and verifies
// these public result/source fields through its actual registered MCP proxy.
const resultEvent: ToolResultEvent = {
  type: "tool_result",
  id: fixture.tool_call.id,
  summary: "Actual MCP response",
  status: "success",
  mcp_result: fixture.public_result,
  mcp_source: fixture.mcp_source,
};
const start = () => reduceToolCallStart(new Map(), { type: "tool_call", ...fixture.tool_call });
const publicRecord = (): ToolCallRecord => reduceToolCallResult(start(), resultEvent, 1000).get(fixture.tool_call.id)!;

it("retains the producer's public result through normal inbound, reducer, cold transcript and resume owners", () => {
  const inbound = normalizeInboundServerEvent(JSON.parse(JSON.stringify(resultEvent)));
  expect(inbound).toEqual(resultEvent);
  if (!inbound || inbound.type !== "tool_result") throw new Error("The producer result must be a normal tool_result event");
  const live = reduceToolCallResult(start(), inbound, 1000).get(fixture.tool_call.id)!;
  expect(live.mcpResult).toEqual(fixture.public_result);
  expect(live.mcpSource).toEqual(fixture.mcp_source);
  const [cold] = hydrateMessages([{
    id: "assistant-source",
    role: "assistant",
    content: "Actual MCP response",
    terminal_status: "completed",
    tool_calls: [JSON.parse(JSON.stringify(live))],
    blocks: [{ type: "tool_call", record: JSON.parse(JSON.stringify(live)) }],
  }]);
  expect(getToolCallsFromMessage(cold)).toHaveLength(1);
  expect(getToolCallsFromMessage(cold)[0].mcpResult).toEqual(fixture.public_result);
  expect(getToolCallsFromMessage(cold)[0].mcpSource).toEqual(fixture.mcp_source);
  expect(toToolCallRecord({ ...live, mcpResult: undefined, mcp_result: fixture.public_result })?.mcpResult).toEqual(fixture.public_result);
  expect(mergeResumeToolCalls([], [{ ...fixture.tool_call, mcp_result: fixture.public_result }])[0]).toMatchObject({ record: { mcpResult: fixture.public_result } });
  expect(live.mcpResult).not.toHaveProperty("_meta");
  expect(live.mcpResult?.content[0]).toMatchObject({ _meta: { "block-owner": "retained" } });
  expect(live.mcpResult?.content.slice(-3)).toEqual([null, 42, ["future JSON array", false]]);
});

it.each([undefined, null, "scalar", 42, false, [null, { retained: "array value" }]])(
  "keeps arbitrary structuredContent without filtering public JSON blocks: %j", structuredContent => {
    const result: McpToolResult = { ...fixture.public_result };
    if (structuredContent === undefined) delete result.structuredContent;
    else result.structuredContent = structuredContent;
    const event: ToolResultEvent = { ...resultEvent, mcp_result: result };
    expect(normalizeInboundServerEvent(event)).toEqual(event);
    const live = reduceToolCallResult(start(), event).get(fixture.tool_call.id)!;
    expect(live.mcpResult).toEqual(result);
    expect(toToolCallRecord(live)?.mcpResult).toEqual(result);
  },
);

it.each([undefined, null, false, true])("preserves actual optional isError values without replacing the lifecycle owner: %j", isError => {
  const result: McpToolResult = { ...fixture.public_result };
  if (isError === undefined) delete result.isError;
  else result.isError = isError;
  const status = isError === true ? "failed" : "success";
  const event: ToolResultEvent = { ...resultEvent, mcp_result: result, is_error: isError === true, status };
  expect(normalizeInboundServerEvent(event)).toEqual(event);
  expect(reduceToolCallResult(start(), event).get(fixture.tool_call.id)).toMatchObject({ status, mcpResult: result });
});

it("preserves a large actual native-result shape through normal tool receipt and hydration", () => {
  const result: McpToolResult = {
    ...fixture.public_result,
    content: [{ type: "text", text: "x".repeat(90000), _meta: { "block-owner": "retained" } }, ...fixture.public_result.content.slice(1)],
    structuredContent: { rows: Array.from({ length: 5000 }, (_, id) => ({ id })) },
  };
  const event: ToolResultEvent = { ...resultEvent, mcp_result: result };
  expect(normalizeInboundServerEvent(event)).toEqual(event);
  const live = reduceToolCallResult(start(), event).get(fixture.tool_call.id)!;
  expect(toToolCallRecord(JSON.parse(JSON.stringify(live)))?.mcpResult).toEqual(result);
  const restored = {
    type: "session.restored",
    conversation: {
      id: "actual-source-conversation",
      transcript: [{ id: "assistant-source", role: "assistant", tool_calls: [live], blocks: [{ type: "tool_call", record: live }] }],
    },
  };
  expect(normalizeInboundServerEvent(JSON.parse(JSON.stringify(restored)))).toEqual(restored);
});

it("keeps the first committed result across delayed terminal and resume receipts", () => {
  const first = publicRecord();
  const later: McpToolResult = { content: [{ type: "text", text: "Delayed replacement" }] };
  const delayed = reduceToolCallResult(new Map([[first.id, first]]), { ...resultEvent, mcp_result: later, status: "failed" });
  expect(delayed.get(first.id)?.mcpResult).toEqual(fixture.public_result);
  expect(mergeResumeToolCalls([{ type: "tool_call", record: first }], [{ ...fixture.tool_call, mcpResult: later, status: "running" }])[0])
    .toMatchObject({ record: { status: "success", mcpResult: fixture.public_result } });
  const stale = reduceToolCallResult(new Map([[first.id, { ...first, seq: 3 }]]), { ...resultEvent, seq: 2, mcp_result: later });
  expect(stale.get(first.id)?.mcpResult).toEqual(fixture.public_result);
});

it("does not invent a native result from display previews or logs", () => {
  const preview = JSON.stringify(fixture.public_result);
  expect(toToolCallRecord({ ...fixture.tool_call, status: "success", startedAt: 1000, summary: preview, outputPreview: preview })?.mcpResult).toBeUndefined();
  const event: ToolResultEvent = { ...resultEvent, mcp_result: undefined, summary: preview };
  expect(reduceToolCallResult(start(), event).get(fixture.tool_call.id)?.mcpResult).toBeUndefined();
});

it("validates the result envelope while retaining unknown JSON content", () => {
  expect(isMcpToolResult(fixture.public_result)).toBe(true);
  expect(isMcpToolResult({ content: [null, 42, ["future"], { type: "unknown", value: false }], structuredContent: [] })).toBe(true);
  expect(isMcpToolResult({ content: {} })).toBe(false);
  expect(isMcpToolResult({ content: [], isError: "false" })).toBe(false);
  expect(isMcpToolResult(null)).toBe(false);
});

it("keeps the recovery envelope budget and validates the native body on its accepted source owner", () => {
  const restored = (record: Record<string, unknown>) => JSON.parse(JSON.stringify({
    type: "session.restored",
    conversation: { id: "actual-source-conversation", transcript: [{ id: "assistant-source", role: "assistant", tool_calls: [record] }] },
  }));
  const record = publicRecord();
  expect(normalizeInboundServerEvent(restored({ ...record, mcpResult: { content: {} } }))).toBeNull();
  const oversizedEnvelope = { ...record, args: { rows: Array.from({ length: 20000 }, (_, id) => ({ id })) } };
  expect(normalizeInboundServerEvent(restored(oversizedEnvelope))).toBeNull();
  expect(normalizeInboundServerEvent(restored({ ...record, args: { mcpResult: { userValue: "ordinary argument" } } })))
    .toEqual(restored({ ...record, args: { mcpResult: { userValue: "ordinary argument" } } }));
});
