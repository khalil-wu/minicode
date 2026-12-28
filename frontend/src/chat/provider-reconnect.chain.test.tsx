// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAppStore } from "../stores";
import { LanguageProvider } from "../i18n";
import { projectTurn } from "../lib/turn-projection";
import { normalizeInboundServerEvent } from "../protocol/server-event-validation";
import { handleRuntimeEvent } from "./runtime-events";
import { handleChatStreamEvent } from "./chat-stream-events";
import { hydrateMessages } from "./transcript-hydration";
import { projectMessagesToTurns } from "./chat-surface-state";
import { HistoryCellRenderer } from "./components/ChatTurn";
import type { ChatMessage, ContentBlock } from "../stores/types";

const buffers = {
  textStreamBuffer: { flush: vi.fn(), destroy: vi.fn(), push: vi.fn() },
  thinkingStreamBuffer: { flush: vi.fn(), destroy: vi.fn(), push: vi.fn() },
};

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  useAppStore.setState({ conversationId: "A", draft: "unsent A", messages: [], conversationMessages: {},
    conversationStreaming: {}, pendingProviderProgress: {}, agentProgress: [], conversationAgentProgress: {}, sideChats: {} });
  useAppStore.getState().resumeStreaming("A", [], "answer-A", "turn-A");
});

it.each(["failed", "partial"] as const)("replaces the last reconnect row only on the authoritative %s result, including restored history", status => {
  for (let attempt = 1; attempt <= 5; attempt += 1) handleRuntimeEvent(normalizeInboundServerEvent({
    type: "agent.progress", conversation_id: "A", message_id: "answer-A", turn_id: "turn-A",
    id: `provider:connection:turn-A:iteration-1:error:span-${attempt}:reconnecting`,
    operation_id: "provider:connection:turn-A:iteration-1", stage: "status", phase: "recover", status: "info",
    provider_state: "reconnecting", message: `Reconnecting ${attempt}/5`, retry_attempt: attempt, max_retries: 5,
    error_message: `Request interrupted ${attempt}`, visibility: "timeline",
  })!);
  const cells = () => projectMessagesToTurns(useAppStore.getState().messages, useAppStore.getState().isStreaming)[0].committedCells;
  expect(cells()).toHaveLength(1);
  expect(cells()[0]).toMatchObject({ kind: "activity", progress: { retryAttempt: 5 } });
  const failure = "exceeded retry limit, last status: 429 Too Many Requests";
  handleChatStreamEvent({ type: "error", conversation_id: "A", message_id: "answer-A", turn_id: "turn-A",
    message: failure, error_type: "api", provider_error_type: "rate_limit", recoverable: true }, "A", buffers);
  expect(cells()[0]).toMatchObject({ kind: "activity" });
  handleChatStreamEvent({ type: "done", conversation_id: "A", message_id: "answer-A", turn_id: "turn-A",
    status, reason: status === "partial" ? "partial_stream_error" : "api_error" }, "A", buffers);
  expect(cells()).toHaveLength(1);
  expect(cells()[0]).toMatchObject({ kind: "error", message: failure });
  const messages = useAppStore.getState().messages;
  expect(messages[0].blocks?.filter(block => block.type === "progress")).toHaveLength(5);
  const restored = hydrateMessages(JSON.parse(JSON.stringify(messages)));
  const restoredCells = projectMessagesToTurns(restored, false)[0].committedCells;
  const view = render(<LanguageProvider locale="en-US">{restoredCells.map(cell =>
    <HistoryCellRenderer key={cell.id} cell={cell} conversationId="A" />)}</LanguageProvider>);
  expect(view.container.querySelectorAll(".stream-error-cell")).toHaveLength(0);
  expect(view.container.querySelectorAll(".error-cell-notice")).toHaveLength(1);
  expect(screen.getByRole("alert").textContent).toContain(failure);
  expect(useAppStore.getState().draft).toBe("unsent A");
});

it.each(["active", "background", "side-chat", "newer-turn"] as const)("retains the provider failure when a zero-token DONE follows runtime completion in the %s owner", owner => {
  const scope = { conversation_id: "A", message_id: "answer-A", turn_id: "turn-A" };
  const failure = "HTTP 429: Controlled provider remained rate-limited";
  handleRuntimeEvent(normalizeInboundServerEvent({ type: "agent.progress", ...scope,
    id: "provider:connection:turn-A:failed", operation_id: "provider:connection:turn-A:iteration-1",
    stage: "status", phase: "recover", status: "failed", provider_state: "failed",
    message: "Request failed", error_message: "Controlled provider remained rate-limited", visibility: "timeline" })!);
  handleChatStreamEvent({ type: "error", ...scope, message: failure, error_type: "api",
    provider_error_type: "rate_limit", recoverable: true }, "A", buffers);
  // Production sends this durable event before the transport DONE. Its reason
  // is a category; the already received provider error carries the actual text.
  handleRuntimeEvent(normalizeInboundServerEvent({ type: "agent.run.completed", ...scope,
    run_id: "turn-A", role: "main", status: "failed", error: "api_error" })!);
  expect(useAppStore.getState().messages[0]).toMatchObject({ terminalStatus: "failed", failureMessage: "api_error" });
  const sealed = useAppStore.getState().messages;
  const newer: ChatMessage = { id: "answer-newer", turnId: "turn-newer", role: "assistant", content: "",
    artifacts: [], blocks: [], timestamp: 10, isStreaming: true };
  if (owner === "background") useAppStore.setState({ conversationId: "B", draft: "unsent B", messages: [newer],
    isStreaming: true, conversationMessages: { A: sealed }, conversationStreaming: { A: false, B: true } });
  if (owner === "side-chat") useAppStore.setState({ conversationId: "B", draft: "unsent B", messages: [newer],
    isStreaming: true, sideChats: { A: { id: "A", messages: sealed, isStreaming: false } }, conversationStreaming: { A: false, B: true } });
  if (owner === "newer-turn") useAppStore.setState({ messages: [...sealed, newer], isStreaming: true, conversationStreaming: { A: true } });
  const messages = () => owner === "background" ? useAppStore.getState().conversationMessages.A
    : owner === "side-chat" ? useAppStore.getState().sideChats.A.messages : useAppStore.getState().messages;
  const done = { type: "done" as const, ...scope, status: "failed" as const, reason: "api_error",
    failure_recoverable: true, duration_ms: 196,
    usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } };
  handleChatStreamEvent({ ...done, turn_id: "unrelated-turn" }, "A", buffers);
  expect(messages()[0]).toBe(sealed[0]);
  handleChatStreamEvent(done, "A", buffers);
  const terminal = messages()[0];
  expect(terminal).toMatchObject({ terminalStatus: "failed", failureMessage: failure, failureRecoverable: true,
    terminationReason: "api_error", durationMs: 196 });
  expect(terminal.completedAt).toBe(sealed[0].completedAt);
  expect(terminal.blocks).toBe(sealed[0].blocks);
  expect(terminal.usage).toBeUndefined();
  expect(useAppStore.getState().draft).toBe(owner === "background" || owner === "side-chat" ? "unsent B" : "unsent A");
  expect(useAppStore.getState().isStreaming).toBe(owner !== "active");
  if (owner !== "active") expect(useAppStore.getState().messages.at(-1)).toBe(newer);

  // A later metadata delivery can report usage; an empty replay must retain it
  // together with the already committed failure, duration and terminal blocks.
  handleChatStreamEvent({ ...done, usage: { input_tokens: 8, output_tokens: 1 } }, "A", buffers);
  const usage = messages()[0].usage;
  expect(usage).toMatchObject({ input: 8, output: 1 });
  handleChatStreamEvent({ ...done, duration_ms: undefined, reason: undefined }, "A", buffers);
  expect(messages()[0]).toMatchObject({ failureMessage: failure, durationMs: 196, terminationReason: "api_error" });
  expect(messages()[0].usage).toBe(usage);
  const restored = hydrateMessages(JSON.parse(JSON.stringify([messages()[0]])));
  const cells = projectMessagesToTurns(restored, false)[0].committedCells;
  expect(cells.filter(cell => cell.kind === "error")).toHaveLength(1);
  expect(cells.find(cell => cell.kind === "error")).toMatchObject({ message: failure, recoverable: true });
  render(<LanguageProvider locale="en-US">{cells.map(cell =>
    <HistoryCellRenderer key={cell.id} cell={cell} conversationId="A" />)}</LanguageProvider>);
  expect(screen.getAllByRole("alert")).toHaveLength(1);
  expect(screen.getByRole("alert").textContent).toContain(failure);
  expect(screen.getByRole("alert").textContent).not.toContain("api_error");
});

it.each(["failed", "partial"] as const)("clears a sealed %s failure on an authoritative zero-token successful DONE without erasing existing usage", status => {
  const scope = { conversation_id: "A", message_id: "answer-A", turn_id: "turn-A" };
  handleChatStreamEvent({ type: "error", ...scope, message: "Temporary provider failure", error_type: "api",
    provider_error_type: "network", recoverable: true }, "A", buffers);
  handleRuntimeEvent(normalizeInboundServerEvent({ type: "agent.run.completed", ...scope,
    run_id: "turn-A", role: "main", status, error: "api_error" })!);
  handleChatStreamEvent({ type: "done", ...scope, status, reason: "api_error", duration_ms: 250,
    usage: { input_tokens: 8, output_tokens: 1 } }, "A", buffers);
  const previous = useAppStore.getState().messages[0];
  expect(previous).toMatchObject({ terminalStatus: status, failureMessage: "Temporary provider failure" });
  handleChatStreamEvent({ type: "done", ...scope, status: "completed", reason: "completed",
    usage: { input_tokens: 0, output_tokens: 0 } }, "A", buffers);
  const current = useAppStore.getState().messages[0];
  expect(current).toMatchObject({ terminalStatus: "completed", terminationReason: "completed", durationMs: 250 });
  expect(current.failureMessage).toBeUndefined();
  expect(current.failureRecoverable).toBeUndefined();
  expect(current.usage).toBe(previous.usage);
  expect(current.completedAt).toBe(previous.completedAt);
  expect(current.blocks).toBe(previous.blocks);
  expect(useAppStore.getState().isStreaming).toBe(false);
  expect(projectMessagesToTurns(hydrateMessages(JSON.parse(JSON.stringify([current]))), false)[0].committedCells
    .filter(cell => cell.kind === "error")).toEqual([]);
});

it("retires only the failed operation while preserving earlier recovery and interrupted evidence", () => {
  const progress = (operationId: string, providerState: "reconnecting" | "failed", attempt: number): ContentBlock => ({
    type: "progress", id: `${operationId}:${providerState}:${attempt}`, operationId, stage: "status", phase: "recover",
    status: providerState === "failed" ? "failed" : "info", providerState, retryAttempt: attempt, maxRetries: 5,
    message: providerState, errorMessage: `${operationId} reason`, visibility: "timeline", timestamp: attempt,
  });
  const blocks: ContentBlock[] = [progress("recovered", "reconnecting", 1),
    { type: "text", content: "Recovered and reading the next file.", source: "commentary", timestamp: 2 },
    progress("failed-request", "reconnecting", 1), progress("failed-request", "failed", 1)];
  const message: ChatMessage = { id: "multi-request", role: "assistant", content: "", artifacts: [], timestamp: 1,
    blocks, isStreaming: true };
  const cells = projectMessagesToTurns([message], true)[0].committedCells;
  expect(cells.filter(cell => cell.kind === "activity").map(cell => cell.progress?.errorMessage)).toEqual(["recovered reason"]);
  expect(cells.filter(cell => cell.kind === "error")).toHaveLength(1);
  const interrupted = projectMessagesToTurns([{ ...message, blocks: blocks.slice(0, -1), isStreaming: false,
    terminalStatus: "interrupted" }], false)[0].committedCells;
  expect(interrupted.filter(cell => cell.kind === "activity")).toHaveLength(2);
  expect(message.blocks).toHaveLength(4);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it("keeps actual debug context rebuilding out of the user-facing reconnect projection", () => {
  const projection = projectTurn([{ type: "progress", id: "provider:connection:turn-A:iteration-1", stage: "status",
    phase: "recover", status: "running", message: "正在调整请求上下文后重试", providerState: "reconnecting",
    retryAttempt: 1, maxRetries: 5, errorMessage: "context rebuild required", visibility: "debug", timestamp: 100 }], { isStreaming: true });
  expect(projection.activityItems).toEqual([]);
});

it("projects real retry wire fields into one stable Wi-Fi disclosure through live delivery and restored history", () => {
  const retry = (attempt: number) => normalizeInboundServerEvent({ type: "agent.progress", conversation_id: "A",
    message_id: "answer-A", turn_id: "turn-A", id: `provider:connection:turn-A:iteration-1:error:span-${attempt}:reconnecting`,
    operation_id: "provider:connection:turn-A:iteration-1", stage: "status", phase: "recover", status: "info",
    message: `连接中断，正在重连（第 ${attempt}/5 次）`, provider_state: "reconnecting", retry_attempt: attempt,
    max_retries: 5, retry_after_ms: 200, error_message: `stream closed ${attempt}`,
    detail: `stream closed ${attempt} · 0.2 秒后重试`, visibility: "timeline" })!;
  handleRuntimeEvent(retry(1));
  const first = projectMessagesToTurns(useAppStore.getState().messages, true)[0].committedCells[0];
  handleRuntimeEvent(retry(2));
  const state = useAppStore.getState();
  const cells = projectMessagesToTurns(state.messages, true)[0].committedCells;
  expect(cells).toHaveLength(1);
  expect(cells[0].id).toBe(first.id);
  expect(cells[0]).toMatchObject({ kind: "activity", status: "done", progress: { retryAttempt: 2, maxRetries: 5 } });
  const view = render(<LanguageProvider locale="en-US"><HistoryCellRenderer cell={cells[0]} conversationId="A" /></LanguageProvider>);
  expect(view.container.querySelector('[data-source-icon="wifi-light-16"]')).toBeTruthy();
  const summary = screen.getByRole("button", { name: "Reconnecting 2/5" });
  const counter = summary.querySelector(".stream-error-counter");
  expect(counter?.querySelector(".rolling-number")?.getAttribute("aria-label")).toBe("2");
  expect((counter?.querySelector(".rolling-number-stack") as HTMLElement | null)?.style.transform).toBe("translateY(-2lh)");
  expect(counter?.textContent).toContain("/5");
  expect(view.container.textContent).not.toContain("stream closed");
  fireEvent.click(screen.getByRole("button", { name: "Reconnecting 2/5" }));
  // Keep the reason the user opened while every attempt stays in the raw transcript.
  const details = () => Array.from(view.container.querySelectorAll(".stream-error-details"))
    .flatMap(node => Array.from(node.childNodes, child => child.textContent));
  expect(details()).toEqual(["stream closed 2"]);
  expect(view.container.textContent).not.toContain("秒后重试");
  expect(state.messages[0].blocks?.filter(block => block.type === "progress").map(block => block.errorMessage))
    .toEqual(["stream closed 1", "stream closed 2"]);
  expect(state.isStreaming).toBe(true);
  expect(state.draft).toBe("unsent A");

  const restored = hydrateMessages([{ ...state.messages[0], blocks: JSON.parse(JSON.stringify(state.messages[0].blocks)) }]);
  const restoredCells = projectMessagesToTurns(restored, true)[0].committedCells;
  expect(restoredCells).toHaveLength(1);
  expect(restoredCells[0]).toMatchObject({ id: first.id, progress: { retryAttempt: 2, errorMessage: "stream closed 2" } });
  view.rerender(<LanguageProvider locale="en-US"><HistoryCellRenderer cell={restoredCells[0]} conversationId="A" /></LanguageProvider>);
  expect(screen.getByRole("button", { name: "Reconnecting 2/5" }).getAttribute("aria-expanded")).toBe("true");
  expect(details()).toEqual(["stream closed 2"]);
  handleRuntimeEvent(retry(3));
  const latestCells = projectMessagesToTurns(useAppStore.getState().messages, true)[0].committedCells;
  view.rerender(<LanguageProvider locale="en-US"><HistoryCellRenderer cell={latestCells[0]} conversationId="A" /></LanguageProvider>);
  const summaryLatest = screen.getByRole("button", { name: "Reconnecting 3/5" });
  expect(summaryLatest.getAttribute("aria-expanded")).toBe("true");
  expect(details()).toEqual(["stream closed 3"]);
  fireEvent.click(summaryLatest);
  expect(summaryLatest.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(summaryLatest);
  expect(summaryLatest.getAttribute("aria-expanded")).toBe("true");
  expect(details()).toEqual(["stream closed 3"]);
});
