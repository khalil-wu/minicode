/* @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LanguageProvider } from "../../i18n";
import { useAppStore } from "../../stores";
import type { ChatTurnState } from "../cells/cell-types";
import { ChatTurn } from "./ChatTurn";

const mocks = vi.hoisted(() => ({
  send: vi.fn(() => true),
  awaitResult: vi.fn(),
}));
vi.mock("../../protocol/ws-outbox", () => ({
  sendClientCommand: mocks.send,
  sendClientCommandAwaitResult: mocks.awaitResult,
}));
vi.mock("../../overlays/ToastContainer", () => ({ pushToast: vi.fn() }));

const owner = "compact-owner";
const turn: ChatTurnState = {
  id: "msg-compact",
  userCell: null,
  committedCells: [{
    kind: "error",
    id: "error-msg-compact",
    title: "请求失败",
    source: "agent",
    message: "context_length_exceeded: prompt is too long",
    recoverable: true,
    createdAt: 2,
  }],
  activeCell: null,
  finalAnswerCell: null,
  status: "failed",
  startedAt: 1,
  durationMs: 1000,
};

const renderTurn = () => render(
  <LanguageProvider locale="zh-CN">
    <ChatTurn turn={turn} conversationId={owner} workspaceRoot="/workspace" isLatestTurn />
  </LanguageProvider>,
);

beforeEach(() => {
  vi.clearAllMocks();
  mocks.send.mockReturnValue(true);
  useAppStore.setState({
    conversationId: owner,
    pendingConversationSwitchId: null,
    activeConversationDraftId: null,
    conversations: [{ id: owner, title: "Compact", updatedAt: "2026-01-01T00:00:00.000Z", workspaceRoot: "/workspace" }],
    workingDirectory: "/workspace",
    messages: [
      { id: "user-compact", role: "user", content: "continue", artifacts: [], timestamp: 1 },
      {
        id: "msg-compact",
        role: "assistant",
        content: "",
        artifacts: [],
        timestamp: 2,
        terminalStatus: "failed",
        failureMessage: "context_length_exceeded: prompt is too long",
        turnId: "turn-compact",
      },
    ],
  });
});

afterEach(() => {
  cleanup();
  useAppStore.setState({ conversationId: null, messages: [], conversations: [] });
});

it("sends typed context.compact for the owning conversation and shows requested state", async () => {
  mocks.awaitResult.mockResolvedValue({ type: "command.result", command: "context.compact", level: "success", message: "", data: { conversation_id: owner } });
  renderTurn();
  expect(screen.getByText("此聊天已达到模型的上下文上限。")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "压缩聊天" }));
  await waitFor(() => expect(mocks.awaitResult).toHaveBeenCalledWith(
    { type: "context.compact", conversation_id: owner },
    "context.compact",
    { timeoutMs: 600_000 },
  ));
  expect(await screen.findByRole("button", { name: "已请求压缩" })).toHaveProperty("disabled", true);
  expect(mocks.send).not.toHaveBeenCalled();
});

it("shows the Codex failed-to-compact copy when the command result is an error", async () => {
  mocks.awaitResult.mockResolvedValue({ type: "command.result", command: "context.compact", level: "error", message: "Compact failed: provider error", data: {} });
  renderTurn();
  fireEvent.click(screen.getByRole("button", { name: "压缩聊天" }));
  expect(await screen.findByText("未能压缩此聊天。请重试，或用更简短的请求开始新聊天。")).toBeTruthy();
  expect(screen.getByRole("button", { name: "压缩聊天" })).toHaveProperty("disabled", false);
});
