import { afterEach, describe, expect, it, vi } from "vitest";
import { normalizeInboundServerEvent } from "./server-event-validation";

const lifecycle = [
  { type: "terminal.created", session_id: "term-1", pid: 123, shell: "/bin/zsh", cwd: "/workspace" },
  { type: "terminal.list", sessions: [{ session_id: "term-1", conversation_id: "" }] },
  { type: "terminal.snapshot", session_id: "term-1", output: "prompt", output_start_cursor: 0, output_end_cursor: 6 },
  { type: "terminal.resized", session_id: "term-1", cols: 80, rows: 24 },
  { type: "terminal.killed", session_id: "term-1" },
  { type: "terminal.output", session_id: "term-1", data: "ready", start_cursor: 0, end_cursor: 5 },
  { type: "terminal.exit", session_id: "term-1", exit_code: 0 },
] as const;

describe("workspace terminal events at the inbound boundary", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each(lifecycle)("accepts the explicit workspace owner for $type", (event) => {
    const payload = { ...event, conversation_id: "", workspace_root: "/workspace" };
    expect(normalizeInboundServerEvent(payload)).toMatchObject(payload);
  });

  it.each(lifecycle)("preserves conversation ownership for $type", (event) => {
    const payload = { ...event, conversation_id: "conversation-1" };
    expect(normalizeInboundServerEvent(payload)).toMatchObject(payload);
  });

  it.each(lifecycle)("rejects missing or malformed workspace ownership for $type", (event) => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    for (const workspace_root of [undefined, null, "", " ", 123, "a".repeat(32_769)]) {
      expect(normalizeInboundServerEvent({ ...event, conversation_id: "", workspace_root })).toBeNull();
    }
    for (const conversation_id of [undefined, null, " ", 123]) {
      expect(normalizeInboundServerEvent({ ...event, conversation_id, workspace_root: "/workspace" })).toBeNull();
    }
  });

  it("keeps output and snapshot cursor validation for workspace terminals", () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const owner = { conversation_id: "", workspace_root: "/workspace" };
    expect(normalizeInboundServerEvent({ ...lifecycle[5], ...owner, end_cursor: 99 })).toBeNull();
    expect(normalizeInboundServerEvent({ ...lifecycle[2], ...owner, output_end_cursor: 99 })).toBeNull();
  });

  it("keeps unrelated conversation events owned by their conversation", () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(normalizeInboundServerEvent({ type: "thinking_delta", conversation_id: "", workspace_root: "/workspace",
      message_id: "message-1", content: "reasoning" })).toBeNull();
  });
});
