/* @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ChatTurn } from "./ChatTurn";
import { handleChatStreamEvent } from "../chat-stream-events";
import { projectMessagesToTurns } from "../chat-surface-state";
import { hydrateMessages } from "../transcript-hydration";
import { releaseConversationReadingState } from "../transcript-reading-state";
import { useAppStore } from "../../stores";
import type { ServerEvent } from "../../protocol/events";
import type { StreamBuffer } from "../../lib/stream-buffer";

vi.hoisted(() => Object.defineProperty(globalThis, "matchMedia", {
  configurable: true, value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
}));
vi.mock("../../protocol/ws-outbox", () => ({ sendClientCommand: vi.fn() }));
vi.mock("../../overlays/ToastContainer", () => ({ pushToast: vi.fn() }));

const owner = "opening-user-chronology";
const buffer = (): StreamBuffer => ({ push: vi.fn(), flush: vi.fn(), destroy: vi.fn() });
const handlers = { textStreamBuffer: buffer(), thinkingStreamBuffer: buffer() };
const emit = (event: Record<string, unknown>) => handleChatStreamEvent({
  conversation_id: owner, message_id: "assistant", turn_id: "actual-turn", ...event,
} as ServerEvent, owner, handlers);
const input = (id: string, text: string, steered = false) => emit({ type: "item.completed", item: {
  id, type: "user_message", message: { id, role: "user", content: text, timestamp: 1,
    ...(steered ? { steered: true, steer_target_message_id: "assistant" } : {}),
  },
} });
const commentary = (id: string, text: string) => emit({ type: "item.completed", item: {
  id, type: "agent_message", text, source: "commentary", status: "completed",
} });
const turn = () => projectMessagesToTurns(useAppStore.getState().messages, useAppStore.getState().isStreaming)[0];
const initialState = useAppStore.getState();

beforeEach(() => {
  releaseConversationReadingState(owner);
  useAppStore.setState({ conversationId: owner, pendingConversationSwitchId: null, isStreaming: true,
    conversationStreaming: { [owner]: true }, conversationMessages: {}, sideChats: {}, viewMode: "normal",
    draft: "Unsent draft remains", attachments: [], messages: [
      { id: "assistant", role: "assistant", content: "", timestamp: 2, runStartedAt: 2,
        turnId: "actual-turn", isStreaming: true, blocks: [] },
    ],
  });
});
afterEach(() => { cleanup(); releaseConversationReadingState(owner); useAppStore.setState(initialState); });

async function expectOpeningBeforeWork() {
  const work = screen.getByLabelText("Agent 处理进度");
  for (const text of ["Actual opening", "Opening continuation"]) {
    const cell = (await screen.findByText(text)).closest(".agent-loop-user-cell")!;
    expect(cell.closest('[data-zone="work"]')).toBeNull();
    expect(cell.compareDocumentPosition(work) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getAllByText(text)).toHaveLength(1);
  }
}

it("renders committed opening inputs before live work and preserves a steer between its actual process records", async () => {
  input("opening", "Actual opening");
  input("opening-continuation", "Opening continuation", true);
  commentary("first-work", "Before actual steer");
  input("steer", "Actual middle steer", true);
  commentary("second-work", "After actual steer");
  const messages = structuredClone(useAppStore.getState().messages);
  const view = render(<ChatTurn turn={turn()} conversationId={owner} />);
  await expectOpeningBeforeWork();
  const work = screen.getByLabelText("Agent 处理进度");
  const before = screen.getByText("Before actual steer");
  const steer = screen.getByText("Actual middle steer");
  const after = screen.getByText("After actual steer");
  expect(work.contains(steer)).toBe(true);
  expect(before.compareDocumentPosition(steer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(steer.compareDocumentPosition(after) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  emit({ type: "item.completed", item: { id: "final", type: "agent_message", text: "Actual complete answer",
    source: "model_final", status: "completed" }, finish_reason: "stop" });
  view.rerender(<ChatTurn turn={turn()} conversationId={owner} />);
  await expectOpeningBeforeWork();
  expect(work.getAttribute("data-collapsed")).toBe("true");
  expect(screen.queryByText("Before actual steer")).toBeNull();
  expect(screen.getByText("Actual middle steer")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "展开处理步骤" }));
  expect(screen.getByText("Before actual steer")).toBeTruthy();
  expect(screen.getByText("After actual steer")).toBeTruthy();
  emit({ type: "done", status: "completed", usage: {} });
  view.rerender(<ChatTurn turn={turn()} conversationId={owner} />);
  await expectOpeningBeforeWork();
  expect(work.getAttribute("data-collapsed")).toBe("false");
  expect(useAppStore.getState().messages.filter(message => message.role === "user"))
    .toEqual(messages.filter(message => message.role === "user"));
  expect(useAppStore.getState().draft).toBe("Unsent draft remains");
});

it("keeps an input-only canonical turn outside an empty work section", async () => {
  input("opening", "Actual opening");
  input("opening-continuation", "Opening continuation", true);
  const messages = hydrateMessages(useAppStore.getState().messages.map(message => ({
    id: message.id, role: message.role, content: message.content, timestamp: message.timestamp,
    ...(message.steeredIntoMessageId !== undefined ? { steered: true, steer_target_message_id: message.steeredIntoMessageId } : {}),
    blocks: message.blocks, terminal_status: "completed",
  })));
  render(<ChatTurn turn={projectMessagesToTurns(messages, false)[0]} conversationId={owner} />);
  expect((await screen.findByText("Actual opening")).closest('[data-zone="work"]')).toBeNull();
  expect((await screen.findByText("Opening continuation")).closest('[data-zone="work"]')).toBeNull();
  expect(screen.queryByLabelText("Agent 处理进度")).toBeNull();
});

it("preserves the same opening order after complete canonical hydration and hides child dispatch in its work record", async () => {
  input("opening", "Actual opening");
  input("opening-continuation", "Opening continuation", true);
  commentary("work", "Actual retained process");
  emit({ type: "item.completed", item: { id: "final", type: "agent_message", text: "Actual complete answer",
    source: "model_final", status: "completed" }, finish_reason: "stop" });
  emit({ type: "done", status: "completed", usage: {} });
  const messages = hydrateMessages(useAppStore.getState().messages.map(message => ({
    id: message.id, role: message.role, content: message.content, timestamp: message.timestamp,
    ...(message.steeredIntoMessageId !== undefined ? { steered: true, steer_target_message_id: message.steeredIntoMessageId } : {}),
    blocks: message.blocks, terminal_status: message.role === "assistant" ? "completed" : undefined,
  })));
  const restored = projectMessagesToTurns(messages, false)[0];
  const before = structuredClone(messages);
  const view = render(<ChatTurn turn={restored} conversationId={owner} />);
  await expectOpeningBeforeWork();
  expect(screen.getByText("Actual complete answer")).toBeTruthy();
  view.rerender(<ChatTurn turn={restored} conversationId={owner} isTranscriptMode />);
  expect(view.container.querySelector(".agent-loop-user-cell,.user-cell-wrap")).toBeNull();
  expect(screen.queryByText("Actual opening")).toBeNull();
  expect(screen.getByText("Actual complete answer")).toBeTruthy();
  expect(messages).toEqual(before);
  expect(useAppStore.getState().draft).toBe("Unsent draft remains");
});
