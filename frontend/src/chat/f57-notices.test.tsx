/* @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "../stores";
import type { ServerEvent } from "../protocol/events";
import type { GuardianAssessmentEvent } from "../protocol/guardian-types";
import type { StreamBuffer } from "../lib/stream-buffer";
import { normalizeInboundServerEvent } from "../protocol/server-event-validation";
import { handleSessionEvent } from "./session-events";
import { handleGuardianEvent } from "./guardian-events";
import { ForkedFromConversationNotice } from "./ForkedFromConversationNotice";

vi.mock("../overlays/ToastContainer", () => ({ pushToast: vi.fn() }));
vi.mock("../protocol/ws-outbox", () => ({ sendClientCommand: vi.fn(() => true) }));

const makeBuffer = (): StreamBuffer => ({ push: vi.fn(), flush: vi.fn(), destroy: vi.fn() });
const buffers = () => ({ textStreamBuffer: makeBuffer(), thinkingStreamBuffer: makeBuffer() });

beforeEach(() => {
  useAppStore.setState({
    conversationId: "conv-f57",
    currentModel: "gpt-5.5",
    effortLevel: "low",
    settingsOpen: false,
    pendingConversationSwitchId: null,
    messages: [{ id: "m-user", role: "user", content: "Hello", artifacts: [], timestamp: 1 }],
    conversationMessages: { "conv-f57": [{ id: "m-user", role: "user", content: "Hello", artifacts: [], timestamp: 1 }] },
  });
});

afterEach(() => {
  cleanup();
});

describe("F57 turn notices", () => {
  it("adds a reasoning-effort-changed notice when the explicit in-conversation effort changes", () => {
    handleSessionEvent({
      type: "llm.model.updated",
      conversation_id: "conv-f57",
      current_model: "gpt-5.5",
      effective_reasoning_effort: "high",
      client_command_type: "turn.settings.update",
    } as unknown as ServerEvent, buffers());
    const messages = useAppStore.getState().messages;
    expect(messages).toHaveLength(2);
    expect(messages[1]).toMatchObject({
      role: "system",
      systemNoticeTitle: "推理强度已从 轻度 调整为 高",
    });
    expect(useAppStore.getState().effortLevel).toBe("high");
  });

  it("consumes model_rerouted events with the Codex copy and high-risk warning", () => {
    const normalized = normalizeInboundServerEvent({
      type: "model_rerouted",
      conversation_id: "conv-f57",
      from_model: "gpt-5.5",
      to_model: "gpt-5.5-safe",
      reason: "highRiskCyberActivity",
    });
    expect(normalized).not.toBeNull();
    handleSessionEvent(normalized!, buffers());
    const messages = useAppStore.getState().messages;
    expect(messages).toHaveLength(2);
    expect(messages[1]).toMatchObject({
      role: "system",
      systemNoticeTitle: "你的请求已转发至 gpt-5.5-safe。",
    });
    expect(messages[1].content).toContain("降低网络滥用风险");
    expect(messages[1].content).toContain("chatgpt.com/cyber");
    expect(messages[1].content).not.toContain("<link>");
  });

  it("adds the strictReviewStatus notice once for strict in-progress guardian reviews", () => {
    const review: GuardianAssessmentEvent = {
      type: "guardian_assessment",
      conversation_id: "conv-f57",
      message_id: "assistant-1",
      turn_id: "turn-1",
      id: "review-1",
      started_at_ms: 1000,
      status: "in_progress",
      action: { type: "command", source: "unified_exec", command: "ls", cwd: "/repo" },
      review_reason: "policy",
      strict_auto_review: true,
    };
    handleGuardianEvent(review);
    handleGuardianEvent(review);
    const strict = useAppStore.getState().messages.filter((message) => message.id === "strict-review-turn-1");
    expect(strict).toHaveLength(1);
    expect(strict[0]).toMatchObject({
      role: "system",
      systemNoticeTitle: "此请求需要额外的安全检查，可能需要更多时间。",
    });

    // Non-strict in-progress reviews do not show the notice.
    useAppStore.setState({ messages: [] });
    handleGuardianEvent({ ...review, id: "review-2", strict_auto_review: undefined, review_reason: "policy" });
    expect(useAppStore.getState().messages).toHaveLength(0);
  });

  it("shows a clickable Continued from chat link for context forks", () => {
    useAppStore.setState({
      conversationId: "fork-1",
      conversations: [
        { id: "fork-1", title: "Fork", updatedAt: "2026-01-01T00:00:00Z", parentConversationId: "parent-1", branchKind: "context_fork" },
        { id: "parent-1", title: "Parent", updatedAt: "2026-01-01T00:00:00Z" },
      ],
    });
    const switchSpy = vi.spyOn(useAppStore.getState(), "requestConversationSwitch").mockImplementation(() => {});
    try {
      render(<ForkedFromConversationNotice />);
      const link = screen.getByRole("button", { name: "从聊天中继续" });
      fireEvent.click(link);
      expect(switchSpy).toHaveBeenCalledWith("parent-1");

      useAppStore.setState({
        conversationId: "plain-1",
        conversations: [{ id: "plain-1", title: "Plain", updatedAt: "2026-01-01T00:00:00Z" }],
      });
      const { container } = render(<ForkedFromConversationNotice />);
      expect(container.textContent).toBe("");
    } finally {
      switchSpy.mockRestore();
    }
  });
});
