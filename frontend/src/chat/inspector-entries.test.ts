/* @vitest-environment jsdom */
import { beforeEach, describe, expect, it } from "vitest";
import { addInspectorPayload, focusInspectorEntry } from "./inspector-entries";
import { useAppStore } from "../stores";
import type { InspectorEntry } from "../stores/types";
import { hasFocusedInspectorRecord, MAX_INSPECTOR_ENTRIES_GLOBAL, MAX_INSPECTOR_ENTRIES_PER_OWNER } from "../stores/inspector-slice";
import { registerWebSocketSender } from "../protocol/ws-outbox";

describe("inspector entries", () => {
  beforeEach(() => {
    useAppStore.setState({
      rightStackTab: "preview",
      rightPanelOpen: false,
      rightStackTabLocked: false,
      inspectorEntries: [],
      inspectorFocus: null,
      conversationId: "conversation-1",
      conversations: [{
        id: "conversation-1",
        title: "测试会话",
        updatedAt: "2026-08-07T00:00:00Z",
        workspaceRoot: "C:\\workspace",
      }],
      workingDirectory: "C:\\workspace",
    });
    registerWebSocketSender(null);
  });

  it("restores 500 scoped records with one notification and the same retained diagnostics", () => {
    const entries = Array.from({ length: 500 }, (_, index) => ({ targetKind: "provider" as const,
      targetId: `trace-${index % 80}`, conversationId: `owner-${index % 3}`, payload: { index, error: `actual-error-${index}` }, timestamp: index }));
    let notifications = 0;
    const stop = useAppStore.subscribe(state => state.inspectorEntries, () => { notifications += 1; });
    const state = useAppStore.getState();
    const baselineStarted = performance.now();
    entries.forEach(state.addInspectorEntry);
    const baselineMs = performance.now() - baselineStarted;
    const legacyNotifications = notifications;
    const expected = useAppStore.getState().inspectorEntries;
    useAppStore.setState({ inspectorEntries: [] });
    notifications = 0;
    const started = performance.now();
    try {
      state.addInspectorEntries(entries);
      console.info("PERF", JSON.stringify({ scenario: "inspector-history-restore", records: 500, legacyNotifications,
        currentNotifications: notifications, baselineMs, elapsedMs: performance.now() - started }));
      expect(legacyNotifications).toBe(500);
      expect(notifications).toBe(1);
      expect(useAppStore.getState().inspectorEntries).toEqual(expected);
      expect(expected).toHaveLength(240);
      expect(expected.at(-1)?.payload.error).toBe("actual-error-499");
      state.addInspectorEntries([]);
      expect(notifications).toBe(1);
    } finally { stop(); }
  });

  it("restores a long transcript in order without rescanning retained entries for every target", () => {
    const state = useAppStore.getState();
    const existing: InspectorEntry[] = Array.from({ length: 110 }, (_, index) => ({
      targetKind: "provider", targetId: `old:${index}`, timestamp: index, payload: {},
      conversationId: index % 3 === 0 ? "other" : "conversation-1",
    }));
    const entries: InspectorEntry[] = Array.from({ length: 1400 }, (_, index) => ({
      targetKind: index % 2 === 0 ? "provider" : "message", targetId: `trace:${index % 229}`,
      timestamp: index, payload: index % 2 === 0 ? { conversation_id: " conversation-1 " } : { conversationId: "conversation-1" },
    }));
    entries.push({ targetKind: "provider", targetId: "old:109", conversationId: "conversation-1", payload: { updated: true }, timestamp: 1500 });
    useAppStore.setState({ inspectorEntries: existing });
    entries.forEach(state.addInspectorEntry);
    const expected = useAppStore.getState().inspectorEntries;
    let reads = 0;
    const foreign: InspectorEntry = { ...existing[0], get conversationId() { reads++; return "other"; } };
    useAppStore.setState({ inspectorEntries: [foreign, ...existing.slice(1)] });
    state.addInspectorEntries(entries);
    const actual = useAppStore.getState().inspectorEntries;
    expect(reads).toBeLessThan(5);
    expect(actual).toEqual(expected);
    expect(actual[0]).toBe(foreign);
    expect(actual.filter(entry => entry.conversationId === "conversation-1")).toHaveLength(MAX_INSPECTOR_ENTRIES_PER_OWNER);
    expect(actual.at(-1)).toMatchObject({ targetId: "old:109", payload: { updated: true } });
  });

  it("retains another owner even when the newest 500 targets all belong to one conversation", () => {
    const entries: InspectorEntry[] = Array.from({ length: 600 }, (_, index) => ({
      targetKind: "message", targetId: String(index), conversationId: "conversation-1", payload: {}, timestamp: index,
    }));
    const other: InspectorEntry = { ...entries[0], conversationId: "conversation-2" };
    const state = useAppStore.getState();
    state.addInspectorEntries([other, ...entries]);
    expect(useAppStore.getState().inspectorEntries).toEqual([other, ...entries.slice(-MAX_INSPECTOR_ENTRIES_PER_OWNER)]);
  });

  it("evicts the oldest inactive targets when restoring a new owner into a full inspector", () => {
    const existing: InspectorEntry[] = Array.from({ length: MAX_INSPECTOR_ENTRIES_GLOBAL }, (_, index) => ({
      targetKind: "provider", targetId: String(index), timestamp: index, payload: {},
      conversationId: `conversation-${1 + Math.floor(index / MAX_INSPECTOR_ENTRIES_PER_OWNER)}`,
    }));
    const incoming = existing.slice(0, 2).map(entry => ({ ...entry, conversationId: "new-owner" }));
    useAppStore.setState({ inspectorEntries: existing });
    useAppStore.getState().addInspectorEntries(incoming);
    expect(useAppStore.getState().inspectorEntries).toEqual([
      ...existing.slice(0, MAX_INSPECTOR_ENTRIES_PER_OWNER),
      ...existing.slice(MAX_INSPECTOR_ENTRIES_PER_OWNER + incoming.length),
      ...incoming,
    ]);
  });

  it("records inspector payloads without opening or switching a panel", () => {
    addInspectorPayload("provider", "trace-1", { diagnostics_deferred: true });

    expect(useAppStore.getState()).toMatchObject({
      rightStackTab: "preview",
      rightPanelOpen: false,
    });
    expect(useAppStore.getState().inspectorEntries).toHaveLength(1);
  });

  it("requests deferred inspector diagnostics only when focused", () => {
    const commands: unknown[] = [];
    registerWebSocketSender((command) => {
      commands.push(command);
      return true;
    });
    const entry = {
      targetKind: "provider" as const,
      targetId: "trace-1",
      payload: { diagnostics_deferred: true, conversation_id: "conversation-1" },
      timestamp: 1,
    };

    focusInspectorEntry(entry);

    expect(useAppStore.getState().inspectorFocus).toEqual({ kind: "provider", id: "trace-1", conversationId: "conversation-1" });
    expect(commands).toEqual([{
      type: "inspector.focus",
      target_kind: "provider",
      target_id: "trace-1",
      conversation_id: "conversation-1",
      workspace_root: "C:\\workspace",
    }]);
  });

  it("upserts loaded diagnostics instead of retaining the compact duplicate", () => {
    const state = useAppStore.getState();
    state.addInspectorEntry({
      targetKind: "provider",
      targetId: "trace-1",
      payload: { diagnostics_deferred: true },
      timestamp: 1,
    });
    state.addInspectorEntry({
      targetKind: "provider",
      targetId: "trace-1",
      payload: { diagnostics_loaded: true, provider_timeline: [{ event: "done" }] },
      timestamp: 2,
    });

    expect(useAppStore.getState().inspectorEntries).toEqual([{
      targetKind: "provider",
      targetId: "trace-1",
      payload: { diagnostics_loaded: true, provider_timeline: [{ event: "done" }] },
      timestamp: 2,
    }]);
  });

  // Regression: answer text with no live assistant to attach it to used to be
  // discarded by `return null` with no trace anywhere, so a whole final answer
  // could vanish from the transcript unexplained.
  it("traces answer text dropped because no assistant message is streaming", () => {
    useAppStore.setState({ messages: [], isStreaming: false });
    const state = useAppStore.getState();

    state.appendAgentMessageDelta("item-1", "半句", "conversation-1", "assistant-gone");
    state.appendAgentMessageDelta("item-1", "答复", "conversation-1", "assistant-gone");
    state.completeAgentMessage(
      { id: "item-1", text: "完整的最终答复", status: "completed" },
      "conversation-1",
      undefined,
      "assistant-gone",
    );

    const entries = useAppStore.getState().inspectorEntries;
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      targetKind: "message",
      targetId: "dropped-answer:conversation-1:item-1",
      payload: {
        dropped: true,
        reason: "agent_message_completed",
        conversation_id: "conversation-1",
        message_id: "assistant-gone",
        dropped_events: 3,
        text_preview: "完整的最终答复",
      },
    });
    // Two deltas (2 + 2 chars) plus the 7-char final answer.
    expect(entries[0].payload.dropped_characters).toBe(11);
  });

  it("does not trace an empty delta, which loses nothing", () => {
    useAppStore.setState({ messages: [], isStreaming: false, inspectorEntries: [] });
    useAppStore.getState().appendAgentMessageDelta("item-2", "", "conversation-1", "assistant-gone");

    expect(useAppStore.getState().inspectorEntries).toHaveLength(0);
  });

  it("retains the currently focused entry across per-owner cap eviction and scopes focus availability to owner", () => {
    const state = useAppStore.getState();
    state.addInspectorEntry({
      targetKind: "message",
      targetId: "page-note-1",
      conversationId: "conversation-1",
      payload: { kind: "browser_annotation", note: "Original note body" },
      timestamp: 1,
    });
    state.setInspectorFocus({ kind: "message", id: "page-note-1", conversationId: "conversation-1" });

    // Inject beyond MAX_INSPECTOR_ENTRIES_PER_OWNER distinct tool_call entries to trigger per-owner eviction
    const overflowCount = MAX_INSPECTOR_ENTRIES_PER_OWNER + 10;
    for (let i = 1; i <= overflowCount; i += 1) {
      addInspectorPayload("tool_call", `tool-${i}`, { conversation_id: "conversation-1", step: i });
    }
    const entries = useAppStore.getState().inspectorEntries;
    expect(entries).toHaveLength(MAX_INSPECTOR_ENTRIES_PER_OWNER);
    expect(entries.find((e) => e.targetKind === "message" && e.targetId === "page-note-1")?.payload.note).toBe("Original note body");
    expect(entries.some((e) => e.targetId === `tool-${overflowCount}`)).toBe(true);
    expect(hasFocusedInspectorRecord(useAppStore.getState().inspectorFocus, entries, [], "conversation-1")).toBe(true);

    // 50 same-id updates to the focused note update it in place without growing beyond the per-owner cap or losing focus
    for (let j = 1; j <= 50; j += 1) {
      state.addInspectorEntry({
        targetKind: "message",
        targetId: "page-note-1",
        conversationId: "conversation-1",
        payload: { kind: "browser_annotation", note: `Updated note ${j}` },
        timestamp: 1000 + j,
      });
    }
    expect(useAppStore.getState().inspectorEntries).toHaveLength(MAX_INSPECTOR_ENTRIES_PER_OWNER);
    expect(
      useAppStore.getState().inspectorEntries.find((e) => e.targetId === "page-note-1")?.payload.note,
    ).toBe("Updated note 50");

    // Switching owner makes the old conversation's focused record unavailable,
    // while per-owner retention keeps another owner's records from evicting conversation-1.
    expect(hasFocusedInspectorRecord(useAppStore.getState().inspectorFocus, useAppStore.getState().inspectorEntries, [], "conversation-2")).toBe(false);
    useAppStore.setState({ conversationId: "conversation-2" });
    for (let k = 1; k <= 55; k += 1) {
      addInspectorPayload("tool_call", `other-tool-${k}`, { conversation_id: "conversation-2", step: k });
    }
    expect(useAppStore.getState().inspectorEntries.some((e) => e.targetId === "page-note-1")).toBe(true);
    // While conversation-2 is active, conversation-1's stale focus no longer pins page-note-1 against conversation-1's own cap.
    state.addInspectorEntries(Array.from({ length: MAX_INSPECTOR_ENTRIES_PER_OWNER }, (_, idx) => ({
      targetKind: "tool_call" as const,
      targetId: `unfocused-tool-${idx}`,
      conversationId: "conversation-1",
      payload: { conversation_id: "conversation-1", step: idx },
      timestamp: 2000 + idx,
    })));
    expect(useAppStore.getState().inspectorEntries.some((e) => e.targetId === "page-note-1")).toBe(false);
  });
});
