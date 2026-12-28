/* @vitest-environment jsdom */
import { beforeEach, expect, it, vi } from "vitest";
import { useAppStore } from "../stores";
import { handleRuntimeEvent } from "./runtime-events";
import { handleSessionEvent } from "./session-events";
import type { ServerEvent } from "../protocol/events";

vi.mock("../protocol/ws-outbox", () => ({ sendClientCommand: vi.fn(() => true) }));
beforeEach(() => useAppStore.setState({ conversationId: "milestone-owner", subagents: [], messages: [],
  conversationMessages: {}, conversationAgentStates: {}, inspectorEntries: [] }));
const event = (payload: Record<string, unknown>) => handleRuntimeEvent({ conversation_id: "milestone-owner", ...payload } as unknown as ServerEvent);

it("keeps execution milestones through status refresh and clears a previous incarnation's completion", () => {
  event({ type: "subagent.start", subagent_id: "child", role: "explore", record: {
    agent_path: "/root/child", mailbox_epoch: 1, display_name: "Review", accepted_at: 100, started_at: 120,
    completed_at: null, workspace_root: "C:/isolated/child", source_spawn_version: "v2",
  } });
  expect(useAppStore.getState().subagents[0]).toMatchObject({ displayName: "Review", acceptedAt: 100, startedAt: 120, workspaceRoot: "C:/isolated/child", sourceSpawnVersion: "v2" });
  event({ type: "subagent.done", subagent_id: "child", status: "completed", record: {
    agent_path: "/root/child", mailbox_epoch: 1, completed_at: 500, last_assistant_message_at: 200, recency_at: 200,
  }, result: { summary: "Reviewed" } });
  expect(useAppStore.getState().subagents[0]).toMatchObject({ completedAt: 500, lastAssistantMessageAt: 200, recencyAt: 200, sourceSpawnVersion: "v2" });
  event({ type: "subagent.done", subagent_id: "child", status: "completed", record: { agent_path: "/root/child", mailbox_epoch: 1 }, result: { summary: "Reviewed" } });
  expect(useAppStore.getState().subagents[0].completedAt).toBe(500);
  event({ type: "subagent.start", subagent_id: "child", role: "explore", record: {
    agent_path: "/root/child", mailbox_epoch: 2, accepted_at: 600, started_at: 620, completed_at: null,
  } });
  expect(useAppStore.getState().subagents[0]).toMatchObject({ mailboxEpoch: 2, acceptedAt: 600, startedAt: 620 });
  expect(useAppStore.getState().subagents[0].completedAt).toBeUndefined();
});

it.each(["v1", "v2"])("retains %s provenance and chronology through duplicate terminal and session restoration", (sourceSpawnVersion) => {
  event({ type: "subagent.done", subagent_id: "history", status: "completed", result: { summary: "Reviewed" },
    record: { completed_at: 500, last_assistant_message_at: 200, recency_at: 200, source_spawn_version: sourceSpawnVersion } });
  event({ type: "subagent.done", subagent_id: "history", status: "completed", result: { summary: "Reviewed" },
    record: { completed_at: 500, last_assistant_message_at: 250, recency_at: 300 } });
  expect(useAppStore.getState().subagents[0]).toMatchObject({ completedAt: 500, lastAssistantMessageAt: 250, recencyAt: 300, sourceSpawnVersion });
  useAppStore.setState({ subagents: [], conversationAgentStates: {}, isStreaming: false });
  const buffer = { push: vi.fn(), flush: vi.fn(), destroy: vi.fn() };
  expect(handleSessionEvent({ type: "conversation.switched", conversation_id: "milestone-owner",
    conversation: { id: "milestone-owner", title: "Owner", revision: 1, transcript: [],
      context_snapshot: { ui_agent_state: { subagents: [{ id: "history", role: "explore", status: "done", completedAt: 500,
        lastAssistantMessageAt: 250, recencyAt: 300, sourceSpawnVersion }] } } },
    session: { active_conversation_id: "milestone-owner" },
  } as unknown as ServerEvent, { textStreamBuffer: buffer, thinkingStreamBuffer: buffer })).toBe(true);
  expect(useAppStore.getState().subagents[0]).toMatchObject({ completedAt: 500, lastAssistantMessageAt: 250, recencyAt: 300, sourceSpawnVersion });
});
