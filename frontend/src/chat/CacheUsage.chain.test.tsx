/* @vitest-environment jsdom */
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
vi.hoisted(() => Object.defineProperty(globalThis, "matchMedia", { configurable: true, value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) }));
import { useAppStore } from "../stores";
import { BottomDock } from "../shell/BottomDock";
import { handleChatStreamEvent } from "./chat-stream-events";
import { hydrateMessages } from "./transcript-hydration";
import type { StreamBuffer } from "../lib/stream-buffer";
import type { ServerEvent } from "../protocol/events";

const immediateBuffer = (
  apply: (chunk: string, conversationId?: string, itemId?: string, metadata?: Record<string, unknown>, messageId?: string) => void,
): StreamBuffer => ({
  push: apply,
  flush: vi.fn(),
  destroy: vi.fn(),
});

beforeEach(() => useAppStore.setState({ appMode: "code", dockCollapsed: false, activeBottomTab: "budget", settingsOpen: false,
  skillsMarketplaceOpen: false, rightPanelExpanded: false, budgetBuckets: [], lastUsage: null,
  conversationId: "conv-usage", messages: [], conversationMessages: {}, conversationStreaming: {},
  inspectorEntries: [], inspectorFocus: null,
  usageTotals: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, turns: 0 } }));
afterEach(cleanup);

it("aggregates ordinary input from real inclusion semantics and displays consistent cache totals", () => {
  const store = useAppStore.getState();
  store.setLastUsage({ input: 100, output: 10, cacheRead: 40, cacheWrite: 0 });
  store.setLastUsage({ input: 20, inputIncludesCacheRead: false, inputIncludesCacheWrite: false,
    output: 5, cacheRead: 50, cacheWrite: 30 });
  expect(useAppStore.getState().usageTotals).toMatchObject({ ordinaryInput: 80, promptCacheTotal: 200, turns: 2 });
  render(<BottomDock />);
  const display = screen.getByText(/普通输入 20/).textContent;
  expect(display).toContain("提示词总量 100");
  expect(display).toContain("会话提示词 200 / 命中 45% / 2 轮");
});

it("retains ordinary input from a prior aggregate lacking the optional ordinary field", () => {
  useAppStore.setState({ usageTotals: { input: 100, output: 10, cacheRead: 40, cacheWrite: 0, promptCacheTotal: 100, turns: 1 } });
  useAppStore.getState().setLastUsage({ input: 20, inputIncludesCacheRead: false, inputIncludesCacheWrite: false,
    output: 5, cacheRead: 50, cacheWrite: 30 });
  expect(useAppStore.getState().usageTotals).toMatchObject({ ordinaryInput: 80, promptCacheTotal: 200, turns: 2 });
});

it("B-CANCELLED-TURN-USAGE-DISPLAY-ZERO: retains settled usage across sync Post cancel, ignores unreported/zero/duplicate done, and restores across hydration in BottomDock", () => {
  const handlers = {
    textStreamBuffer: immediateBuffer((chunk, convId, itemId, _metadata, messageId) =>
      useAppStore.getState().appendAgentMessageDelta(itemId || "agent-message", chunk, convId, messageId)),
    thinkingStreamBuffer: immediateBuffer((chunk, convId, _source, metadata, messageId) =>
      useAppStore.getState().appendThinkingChunk(chunk, convId, metadata, messageId)),
  };
  const send = (event: Record<string, unknown>) => handleChatStreamEvent(
    event as ServerEvent,
    "conv-usage",
    handlers,
  );

  const seedAssistant = (conversationId: string, messageId: string, turnId: string) => {
    useAppStore.setState((s) => ({
      conversationId,
      isStreaming: true,
      messages: [
        ...s.messages,
        {
          id: messageId,
          turnId,
          role: "assistant",
          content: "",
          blocks: [],
          artifacts: [],
          timestamp: Date.now(),
          isStreaming: true,
        },
      ],
    }));
  };

  // Turn 1: normal 42/3 turn
  seedAssistant("conv-usage", "assistant-1", "turn-1");
  send({
    type: "done",
    conversation_id: "conv-usage",
    message_id: "assistant-1",
    turn_id: "turn-1",
    status: "completed",
    usage: { input_tokens: 42, output_tokens: 3, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, ordinary_input_tokens: 42, prompt_cache_total_tokens: 42 },
  });

  // Turn 2: cancelled during sync Post after 42/3 settled usage arrived
  seedAssistant("conv-usage", "assistant-2", "turn-2");
  send({
    type: "done",
    conversation_id: "conv-usage",
    message_id: "assistant-2",
    turn_id: "turn-2",
    status: "cancelled",
    reason: "user_interrupted",
    usage: { input_tokens: 42, output_tokens: 3, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, ordinary_input_tokens: 42, prompt_cache_total_tokens: 42 },
  });

  expect(useAppStore.getState().usageTotals).toMatchObject({ input: 84, output: 6, turns: 2, promptCacheTotal: 84 });

  const view = render(<BottomDock />);
  expect(screen.getByText(/普通输入 42/).textContent).toContain("提示词总量 42");
  expect(screen.getByText(/会话提示词 84 \/ 命中 n\/a \/ 2 轮/)).toBeTruthy();

  // Turn 3a: unreported usage ({}) and legacy all-zero usage cancel must NOT overwrite lastUsage or bump turns
  seedAssistant("conv-usage", "assistant-unreported", "turn-3a");
  send({
    type: "done",
    conversation_id: "conv-usage",
    message_id: "assistant-unreported",
    turn_id: "turn-3a",
    status: "cancelled",
    reason: "user_interrupted",
    usage: {},
  });
  seedAssistant("conv-usage", "assistant-legacy-zero", "turn-3b");
  send({
    type: "done",
    conversation_id: "conv-usage",
    message_id: "assistant-legacy-zero",
    turn_id: "turn-3b",
    status: "cancelled",
    reason: "user_interrupted",
    usage: { input_tokens: 0, output_tokens: 0, ordinary_input_tokens: 0, prompt_cache_total_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  });
  expect(useAppStore.getState().usageTotals).toMatchObject({ input: 84, output: 6, turns: 2 });

  // Duplicate/replayed done events must not double-count
  send({
    type: "done",
    conversation_id: "conv-usage",
    message_id: "assistant-2",
    turn_id: "turn-2",
    status: "cancelled",
    usage: { input_tokens: 42, output_tokens: 3, ordinary_input_tokens: 42, prompt_cache_total_tokens: 42 },
  });
  send({
    type: "done",
    conversation_id: "conv-usage",
    message_id: "assistant-2",
    turn_id: "turn-2",
    status: "cancelled",
    replayed: true,
    usage: { input_tokens: 42, output_tokens: 3, ordinary_input_tokens: 42, prompt_cache_total_tokens: 42 },
  });
  expect(useAppStore.getState().usageTotals).toMatchObject({ input: 84, output: 6, turns: 2 });

  // Switch away, clear/rehydrate transcript including legacy zero row -> restores 84/6 (2 turns) & lastUsage 42/3
  useAppStore.getState().hydrateConversationMessages("conv-other", []);
  const rehydrated = hydrateMessages([
    { id: "u1", role: "user", content: "hi" },
    { id: "a1", role: "assistant", content: "ok", terminal_status: "completed", usage: { input_tokens: 42, output_tokens: 3, ordinary_input_tokens: 42, prompt_cache_total_tokens: 42 } },
    { id: "u2", role: "user", content: "stop post" },
    { id: "a2", role: "assistant", content: "", terminal_status: "cancelled", usage: { input_tokens: 42, output_tokens: 3, ordinary_input_tokens: 42, prompt_cache_total_tokens: 42 } },
    { id: "u0", role: "user", content: "stop early" },
    { id: "a0", role: "assistant", content: "", terminal_status: "cancelled", usage: { input_tokens: 0, output_tokens: 0, ordinary_input_tokens: 0, prompt_cache_total_tokens: 0 } },
  ]);
  useAppStore.getState().hydrateConversationMessages("conv-usage", rehydrated);
  expect(useAppStore.getState().usageTotals).toMatchObject({ input: 84, output: 6, turns: 2 });
  expect(useAppStore.getState().lastUsage).toMatchObject({ input: 42, output: 3 });

  // Next normal 42/3 turn advances cumulative totals to 126/9 and 3 turns
  act(() => {
    seedAssistant("conv-usage", "assistant-3", "turn-4");
    send({
      type: "done",
      conversation_id: "conv-usage",
      message_id: "assistant-3",
      turn_id: "turn-4",
      status: "completed",
      usage: { input_tokens: 42, output_tokens: 3, ordinary_input_tokens: 42, prompt_cache_total_tokens: 42 },
    });
  });
  expect(useAppStore.getState().usageTotals).toMatchObject({ input: 126, output: 9, turns: 3, promptCacheTotal: 126 });
  expect(screen.getByText(/会话提示词 126 \/ 命中 n\/a \/ 3 轮/)).toBeTruthy();
  view.unmount();
});
