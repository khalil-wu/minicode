/* @vitest-environment jsdom */
import { expect, it } from "vitest";
import { hydrateMessages, toToolCallRecord } from "../chat/transcript-hydration";
import { getToolCallsFromMessage } from "../lib/content-blocks";
import { reduceToolCallResult, reduceToolCallStart, type ToolCallRecord } from "../lib/tool-call-reducer";
import { mergeResumeToolCalls } from "../stores/shared-helpers";
import { extractWebSearchSources, parseWebSearchAction } from "../chat/cells/activity-cell-helpers";
import { normalizeInboundServerEvent } from "./server-event-validation";
import type { ToolResultEvent } from "./streaming-types";
import { isNativeWebSearchDetails, type NativeWebSearchDetails } from "./native-web-search";

const details: NativeWebSearchDetails = {
  query: "actual query ...",
  action: { type: "search", query: null, queries: ["actual query site:www.source.test OR site:second.test", "second query"] },
  results: [
    { type: "text_result", url: "https://www.source.test/page", title: " Actual title " },
    { type: "text_result", url: "https://www.source.test/page", title: "duplicate" },
    { type: "text_result", url: "https://second.test:8443/path", title: 42 },
    { type: "text_result", url: "https://user:pass@invalid.test/", title: "credentials" },
    { type: "text_result", url: "javascript:alert(1)" },
    { type: "image_result", url: "https://image.test", title: "not a source chip" },
    { type: "future_result", body: [null, 42, { opaque: "x".repeat(60000) }] },
  ],
};
const pending = { id: "source-call", name: "web__run", args: { search_query: [{ q: "unpublished" }] } };
const start = () => reduceToolCallStart(new Map(), { type: "tool_call", ...pending });
const result: ToolResultEvent = { type: "tool_result", id: pending.id, summary: "Model-only text https://decoy.test", status: "success", native_web_search: details };
const live = () => reduceToolCallResult(start(), result, 1000).get(pending.id)!;

it("retains opaque producer fields through inbound, reducer, cold transcript and reconnect", () => {
  const inbound = normalizeInboundServerEvent(JSON.parse(JSON.stringify(result)));
  expect(inbound).toEqual(result);
  if (!inbound || inbound.type !== "tool_result") throw new Error("Missing actual completion");
  const record = reduceToolCallResult(start(), inbound, 1000).get(pending.id)!;
  expect(record.webSearch).toEqual(details);
  const [message] = hydrateMessages([{ id: "assistant", role: "assistant", content: "", terminal_status: "completed",
    tool_calls: [record], blocks: [{ type: "tool_call", record }] }]);
  expect(getToolCallsFromMessage(message)[0].webSearch).toEqual(details);
  expect(toToolCallRecord({ ...record, webSearch: undefined, native_web_search: details })?.webSearch).toEqual(details);
  expect(mergeResumeToolCalls([], [{ ...pending, native_web_search: details }])[0]).toMatchObject({ record: { webSearch: details } });
  expect(reduceToolCallResult(new Map([[pending.id, record]]), { ...result, status: "failed", native_web_search: { query: "late", action: { type: "other" }, results: null } }).get(pending.id)?.webSearch).toEqual(details);
  expect(mergeResumeToolCalls([{ type: "tool_call", record }], [{ ...pending, status: "running", webSearch: { query: "", action: null, results: null } }])[0]).toMatchObject({ record: { status: "success", webSearch: details } });
});

it("uses source first-query detail and only structured text_result source chips", () => {
  expect(parseWebSearchAction(start().get(pending.id)!)).toMatchObject({ target: "", queries: [] });
  expect(parseWebSearchAction(live())).toMatchObject({ target: "actual query | source.test · second.test ...", queries: details.action?.type === "search" ? details.action.queries : [] });
  expect(extractWebSearchSources([live()])).toEqual([
    { url: "https://www.source.test/page", title: "Actual title", host: "source.test" },
    { url: "https://second.test:8443/path", title: "second.test:8443/path", host: "second.test" },
  ]);
  expect(extractWebSearchSources([{ ...live(), webSearch: { ...details, results: null } }])).toEqual([]);
});

it.each([
  [{ type: "openPage", url: "https://source.test" }, "open_page", "https://source.test"],
  [{ type: "findInPage", url: null, pattern: "needle" }, "find_in_page", "'needle'"],
  [{ type: "other" }, "search", ""],
] as const)("keeps the native action variant %j", (action, kind, target) => {
  expect(parseWebSearchAction({ ...live(), webSearch: { query: "", action, results: null } })).toMatchObject({ kind, target });
});

it("rejects malformed typed metadata without parsing the model's text", () => {
  expect(isNativeWebSearchDetails({ query: "bad", action: { type: "search", query: 42, queries: null }, results: [] })).toBe(false);
  expect(normalizeInboundServerEvent({ ...result, native_web_search: { query: "bad", action: null, results: {} } })).toBeNull();
  expect(toToolCallRecord({ ...pending, summary: JSON.stringify({ native_web_search: details }) })?.webSearch).toBeUndefined();
});
