/* @vitest-environment jsdom */
import { describe, expect, it } from "vitest";
import type { ChatMessage } from "../stores/types";
import type { ToolCallRecord } from "../lib/tool-call-reducer";
import { reduceToolCallResult, reduceToolCallStart } from "../lib/tool-call-reducer";
import { normalizeInboundServerEvent } from "../protocol/server-event-validation";
import { hydrateMessages, toToolCallRecord } from "./transcript-hydration";
import { mergeResumeToolCalls } from "../stores/shared-helpers";
import { collectConversationResourceProvenance, chatContextInputsKey } from "./conversation-sources";
import { parseMcpResourceActivities, parseMcpToolSource, type McpToolSource } from "../protocol/mcp-tool-source";
const message = (id: string, fields: Partial<ChatMessage> = {}): ChatMessage => ({ id, role: "assistant", content: "", timestamp: 1, artifacts: [], terminalStatus: "completed", ...fields });
const source = (resources: unknown, providers?: unknown): McpToolSource => ({ server: "actual", tool: "native", plugin_id: "actual@local",
  result_meta: { "openai/resourceActivities": resources, ...(providers === undefined ? {} : { "openai/toolSource": providers }) } });
const toolMessage = (id: string, record: Partial<ToolCallRecord>, fields: Partial<ChatMessage> = {}): ChatMessage => message(id, {
  turnId: id, blocks: [{ type: "tool_call", record: { id: `call-${id}`, name: "mcp__actual__native", args: {}, status: "success", startedAt: 1, ...record } }], ...fields });
const owner = { conversationId: "actual-conversation", workspaceRoot: "/workspace" };

describe("conversation resource provenance", () => {
  it("collects actual user and steering inputs without assistant links, logs or diffs", () => {
    const input = message("user", { role: "user", content: "Read https://example.test/input and `[Fake](https://fake.test)`", terminalStatus: undefined,
      steeredIntoMessageId: "answer", contextRefs: [{ kind: "file", name: "a.ts", path: "src/a.ts", workspaceRoot: "/workspace" }],
      attachmentRefs: [{ id: "upload", name: "reference.png", kind: "image", mediaType: "image/png", sizeBytes: 5, artifactId: "uploaded" }] });
    const answer = toolMessage("answer", { name: "read_file", artifactId: "read-log", artifactKind: "image", artifactMediaType: "image/png",
      diff: { plus: 1, minus: 1, patch: "actual edit" } }, { content: "[Answer](https://example.test/answer)",
      artifacts: [{ artifactId: "agent-log", kind: "text", summary: "Stored large result from list_agents as artifact", source: "tool" }] });
    const groups = collectConversationResourceProvenance([input, answer], owner);
    expect(groups.sources.map(item => item.kind).sort()).toEqual(["file", "image", "url"]);
    expect(groups.sources.find(item => item.kind === "url")?.url).toBe("https://example.test/input");
    expect(groups.outputs).toEqual([]);
    expect(input.attachmentRefs).toHaveLength(1);
  });
  it("keeps unsent or cancelled inputs outside the resource inventory", () => {
    expect(collectConversationResourceProvenance([
      message("queued", { role: "user", queueState: "queued", content: "https://example.test/q" }),
      message("failed", { role: "user", deliveryStatus: "failed", content: "https://example.test/f" }),
    ]).sources).toEqual([]);
  });
  it("uses successful fetched pages and actual accepted MCP owners", () => {
    const fetched = toolMessage("fetched", { evidenceType: "fetched", sourceUrl: "https://example.test/page", extractionStatus: "partial", status: "partial" }, { content: "[Article](https://example.test/page)" });
    const accepted = toolMessage("accepted", { mcpSource: { server: "raw server", tool: "raw/tool", result_meta: {} } });
    const failed = toolMessage("failed", { status: "failed", mcpSource: source({ version: 1, resources: [{ id: "bad", url: "https://example.test/bad", activities: ["created"] }] }) });
    const groups = collectConversationResourceProvenance([fetched, accepted, failed]);
    expect(groups.sources.map(item => item.label)).toEqual(["raw server", "Article"]);
    expect(groups.sources.find(item => item.kind === "url")?.detail).toContain("内容不完整");
    expect(groups.outputs).toEqual([]);
  });
  it("preserves same-turn created/read and cross-turn source/output semantics", () => {
    const create = toolMessage("created-turn", { mcpSource: source({ version: 1, resources: [{ id: "actual-id", url: "https://example.test/report#one", title: "Actual report", activities: ["created", "read"] }] }) });
    let groups = collectConversationResourceProvenance([create]);
    expect(groups.sources.filter(item => item.kind === "url")).toEqual([]);
    expect(groups.outputs.map(item => item.label)).toEqual(["Actual report"]);
    const read = toolMessage("read-turn", { mcpSource: source({ version: 1, resources: [{ id: "actual-id", url: "https://example.test/alias", activities: ["read", "updated"] }] }) });
    groups = collectConversationResourceProvenance([create, read]);
    expect(groups.sources.filter(item => item.kind === "url")).toHaveLength(1);
    expect(groups.outputs).toHaveLength(1);
    expect(groups.outputs[0].references).toHaveLength(2);
    expect(groups.outputs[0].label).toBe("Actual report");
    expect(groups.outputs[0].activities).toEqual(expect.arrayContaining(["read", "created", "updated"]));
  });
  it("does not infer external creation from invalid or valid-empty native metadata", () => {
    for (const resources of [null, { version: 2, resources: [] }, { version: 1, resources: [] }]) {
      const groups = collectConversationResourceProvenance([toolMessage("native", { mcpSource: source(resources),
        artifactId: "claimed-created", artifactKind: "image", artifactMediaType: "image/png", summary: "Created document" })]);
      expect(groups.outputs).toEqual([]);
      expect(groups.sources.map(item => item.kind)).toEqual(["mcp"]);
    }
  });
  it("uses validated providers, valid empty suppression and optional invalid icons", () => {
    const groups = collectConversationResourceProvenance([
      toolMessage("fallback", { mcpSource: { server: "actual", tool: "native", plugin_id: "actual@local", result_meta: {} } }),
      toolMessage("provider", { mcpSource: source({ version: 1, resources: [] }, { version: 1, providers: [{ id: "provider", title: " Actual Provider ", icons: [{ src: "http://not-https.test/icon" }] }] }) }),
    ]);
    expect(groups.sources.map(item => item.label)).toEqual(["Actual Provider"]);
    expect(groups.sources[0].provider?.icons).toBeUndefined();
    expect(collectConversationResourceProvenance([toolMessage("empty", { mcpSource: source({ version: 1, resources: [] }, { version: 1, providers: [] }) })]).sources).toEqual([]);
  });
  it("uses explicit output purpose across live, cold and resumed records", () => {
    const call = { type: "tool_call" as const, id: "actual-file", name: "present_file", args: {} };
    const event = { type: "tool_result" as const, id: call.id, summary: "Actual receipt", output_files: [{ path: "reports/final.png", size: 2, is_image: true, purpose: "output" as const }] };
    expect(normalizeInboundServerEvent(event)).not.toBeNull();
    const record = reduceToolCallResult(reduceToolCallStart(new Map(), call), event).get(call.id)!;
    expect(toToolCallRecord({ ...record, outputFiles: undefined, output_files: event.output_files })?.outputFiles?.[0].purpose).toBe("output");
    expect(mergeResumeToolCalls([], [{ ...record }])[0]).toMatchObject({ record: { outputFiles: [{ purpose: "output" }] } });
    const completed = toolMessage("completed", record, { replyAttachments: [{ path: "/workspace/reports/final.png", size: 2, isImage: true, purpose: "output" }] });
    const groups = collectConversationResourceProvenance([completed], owner);
    expect(groups.sources).toEqual([]); expect(groups.outputs).toHaveLength(1);
    expect(collectConversationResourceProvenance([{ ...completed, terminalStatus: "partial" }], owner).outputs).toEqual([]);
  });
  it("keeps real image generation and final delivery, but leaves image observations in process", () => {
    const read = toolMessage("observed", { name: "view_image", outputFiles: [{ path: "observed.png", size: 2, isImage: true }] }, {
      replyAttachments: [{ path: "observed.png", size: 2, isImage: true, purpose: "tool_result" }],
      artifacts: [{ artifactId: "observed", kind: "image", summary: "Observed image", source: "tool" }] });
    const generated = message("generated", { isStreaming: true, terminalStatus: undefined, artifacts: [{ artifactId: "real-generation", kind: "image", source: "image_generation", summary: "Actual image" }] });
    const delivered = message("delivered", { replyAttachments: [{ path: "final.docx", size: 2, isImage: false }],
      artifacts: [{ artifactId: "shared", kind: "file", source: "tool", operation: "share_artifact", summary: "Actual shared artifact" }] });
    const groups = collectConversationResourceProvenance([read, generated, delivered], owner);
    expect(groups.outputs.map(item => item.label)).toEqual(["final.docx", "Actual shared artifact", "Actual image"]);
    const cold = hydrateMessages([{ id: "cold-read", role: "assistant", content: "", terminal_status: "completed", reply_attachments: [{ path: "observed.png", size: 2, is_image: true, purpose: "tool_result" }] }]);
    expect(collectConversationResourceProvenance(cold, owner).outputs).toEqual([]);
    expect(read.blocks).toHaveLength(1);
  });
  it("retains complete inventory and file ranges with workspace case semantics", () => {
    const input = message("input", { role: "user", contextRefs: [1, 2].map(line => ({ kind: "file" as const, name: "A.ts", path: "src/A.ts", workspaceRoot: "C:\\repo",
      range: { startLineNumber: line, endLineNumber: line, startColumn: 1, endColumn: 2 } })) });
    const output = toolMessage("files", { outputFiles: Array.from({ length: 12 }, (_, index) => ({ path: `reports/${index}.png`, name: `Image ${index}`, size: 1, purpose: "output" as const, isImage: true })) }, {
      replyAttachments: [{ path: "c:/REPO/reports/0.png", size: 1, isImage: true, purpose: "output" }] });
    const groups = collectConversationResourceProvenance([input, output], { ...owner, workspaceRoot: "C:\\repo" });
    expect(groups.sources).toHaveLength(2); expect(groups.outputs).toHaveLength(12);
  });
  it("tracks context-reference and terminal changes in the same summary key", () => {
    const original = message("key");
    expect(chatContextInputsKey([original])).not.toBe(chatContextInputsKey([{ ...original, contextRefs: [{ kind: "url", path: "https://example.test", name: "Actual link" }] }]));
    expect(chatContextInputsKey([original])).not.toBe(chatContextInputsKey([{ ...original, terminalStatus: "partial" }]));
  });
  it("invalidates a bare user URL edit while leaving inline code outside source inventory", () => {
    const original = message("url-edit", { role: "user", content: "Read https://actual.test/first and `https://code.test/ignored`" });
    const edited = { ...original, content: "Read https://actual.test/second and `https://code.test/ignored`" };
    expect(chatContextInputsKey([original])).not.toBe(chatContextInputsKey([edited]));
    expect(collectConversationResourceProvenance([edited]).sources.map(item => item.url)).toEqual(["https://actual.test/second"]);
  });
});

it("keeps native absent/invalid/valid-empty parsing distinct and rejects credential URLs", () => {
  expect(parseMcpResourceActivities({})).toEqual({ status: "absent" });
  expect(parseMcpResourceActivities({ "openai/resourceActivities": null })).toEqual({ status: "invalid" });
  expect(parseMcpResourceActivities({ "openai/resourceActivities": { version: 1, resources: [] } })).toEqual({ status: "valid", value: [] });
  expect(parseMcpResourceActivities({ "openai/resourceActivities": { version: 1, resources: [{ id: "x", url: "https://user:secret@example.test", activities: ["created"] }] } })).toEqual({ status: "invalid" });
  expect(parseMcpToolSource({ "openai/toolSource": { version: 1, providers: [{ id: "bad", title: "Actual\nprovider" }] } })).toEqual({ status: "invalid" });
});
