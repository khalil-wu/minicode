/* @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { StrictMode } from "react";
import { HistoryCellRenderer } from "../components/ChatTurn";
import type { ErrorCellState } from "./cell-types";
import { useAppStore } from "../../stores";
import { hydrateMessages } from "../transcript-hydration";
import { projectMessagesToTurns } from "../chat-surface-state";
import { clearTurnErrorsForTests } from "../turn-error-registry";

const targets = vi.hoisted(() => ({ preferences: vi.fn(), external: vi.fn(), inApp: vi.fn(), toast: vi.fn(), command: vi.fn(), message: vi.fn() }));
vi.mock("../../desktop/runtime", async load => ({
  ...await load<typeof import("../../desktop/runtime")>(), isDesktop: () => true,
  getDesktopPreferences: targets.preferences, openExternal: targets.external,
}));
vi.mock("../open-web-in-browser", () => ({ openWebInBrowser: targets.inApp }));
vi.mock("../../overlays/ToastContainer", async load => ({
  ...await load<typeof import("../../overlays/ToastContainer")>(), pushToast: targets.toast,
}));
vi.mock("../../protocol/ws-outbox", async load => ({
  ...await load<typeof import("../../protocol/ws-outbox")>(), sendClientCommandAwaitResult: targets.command,
}));
vi.mock("../send-chat-message", () => ({ sendChatMessage: targets.message }));

const cell: ErrorCellState = {
  kind: "error", id: "terminal-error", title: "Request ended", source: "agent",
  message: "401 Unauthorized: the published failure is at https://example.com/request for details.", recoverable: false, createdAt: 1,
};

beforeEach(() => {
  vi.clearAllMocks();
  clearTurnErrorsForTests();
  targets.preferences.mockResolvedValue({
    externalBrowserLinkShortcut: "alt", urlOpenTarget: "in-app-browser", localUrlOpenTarget: "in-app-browser",
  });
  targets.inApp.mockReturnValue(true);
  useAppStore.setState({ conversationId: "owner", pendingConversationSwitchId: null, draft: "Keep authored draft" });
});
afterEach(cleanup);

it.each([false, true])("keeps a generic terminal failure free of invented recovery actions while exposing Codex guided diagnostics in readonly=%s", (readonly) => {
  render(<HistoryCellRenderer cell={{ ...cell, message: "The public request ended." }} conversationId="owner" isTranscriptMode={readonly} />);
  expect(screen.getByRole("alert").textContent).toContain("The public request ended.");
  expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual(["查看诊断信息"]);
});

it("opens the registered composer model picker without changing a model or resubmitting the saved request", () => {
  const open = vi.fn();
  document.addEventListener("open-model-menu", open);
  useAppStore.setState({ availableModels: ["model-A", "model-B"], currentModel: "model-A" });
  try {
    render(<StrictMode><HistoryCellRenderer cell={{ ...cell, message: "Model not found" }} conversationId="owner" /></StrictMode>);
    fireEvent.click(screen.getByRole("button", { name: "选择其他模型" }));
    expect(open).toHaveBeenCalledTimes(1);
    expect((open.mock.calls[0][0] as CustomEvent).detail).toEqual({ view: "advanced" });
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(targets.command).not.toHaveBeenCalled();
    expect(targets.message).not.toHaveBeenCalled();
    expect(useAppStore.getState().currentModel).toBe("model-A");
  } finally {
    document.removeEventListener("open-model-menu", open);
  }
});

it("does not offer model mutation or retry inside a readonly archived failure", () => {
  useAppStore.setState({ conversationId: "active-parent", currentModel: "parent-model", availableModels: ["parent-model", "other-model"] });
  render(<HistoryCellRenderer cell={{ ...cell, message: "Model not found" }} conversationId="archived-owner" isTranscriptMode />);
  // Readonly archives expose guided diagnostics only: no model mutation or retry.
  expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual(["查看诊断信息"]);
  expect(screen.queryByRole("combobox")).toBeNull();
  expect(targets.command).not.toHaveBeenCalled();
  expect(targets.message).not.toHaveBeenCalled();
  expect(useAppStore.getState().currentModel).toBe("parent-model");
});

it("retires an old error action when navigating away and back to its original owner", () => {
  const open = vi.fn();
  document.addEventListener("open-model-menu", open);
  useAppStore.setState({ availableModels: ["model-A", "model-B"], currentModel: "model-A" });
  try {
    render(<HistoryCellRenderer cell={{ ...cell, message: "Model not found" }} conversationId="owner" />);
    const choose = screen.getByRole("button", { name: "选择其他模型" });
    useAppStore.setState({ pendingConversationSwitchId: "other-owner" });
    useAppStore.setState({ pendingConversationSwitchId: null, conversationId: "owner" });
    fireEvent.click(choose);
    expect(open).not.toHaveBeenCalled();
    expect(targets.command).not.toHaveBeenCalled();
    expect(targets.message).not.toHaveBeenCalled();
  } finally {
    document.removeEventListener("open-model-menu", open);
  }
});

it("passes the owning transcript through the error consumer to the saved web destination", async () => {
  render(<HistoryCellRenderer cell={cell} conversationId="owner" />);
  expect(screen.getByRole("alert").textContent).toContain(cell.message);
  fireEvent.click(screen.getByRole("link"));
  await waitFor(() => expect(targets.inApp).toHaveBeenCalledExactlyOnceWith("https://example.com/request"));
  expect(targets.external).not.toHaveBeenCalled();
  expect(targets.toast).not.toHaveBeenCalled();
  expect(useAppStore.getState().draft).toBe("Keep authored draft");
});

it("preserves a readonly child transcript owner instead of opening its link for the active parent", async () => {
  render(<HistoryCellRenderer cell={cell} conversationId="child-owner" isTranscriptMode />);
  expect(screen.getByRole("alert").textContent).toContain(cell.message);
  fireEvent.click(screen.getByRole("link"), { altKey: true });
  await waitFor(() => expect(targets.toast).toHaveBeenCalledExactlyOnceWith("会话已切换，请回到原请求后打开链接。", "error"));
  expect(targets.inApp).not.toHaveBeenCalled();
  expect(targets.external).not.toHaveBeenCalled();
  expect(useAppStore.getState().draft).toBe("Keep authored draft");
});

it.each(["owner", "child-owner"])("retains the original public failure through cold hydration and the %s fallback renderer", (owner) => {
  const failure = "401 Unauthorized: missing project role.\n  Public help: https://example.com/request";
  const restored = hydrateMessages([{ id: `restored-${owner}`, role: "assistant", content: "", timestamp: 1000,
    terminal_status: "failed", failure_message: failure, completed_at: 1200, turn_id: `turn-${owner}`, blocks: [] }]);
  const cells = projectMessagesToTurns(restored, false)[0].committedCells;
  expect(cells).toHaveLength(1);
  expect(cells[0]).toMatchObject({ kind: "error", source: "agent", message: failure });
  render(<HistoryCellRenderer cell={cells[0]} conversationId={owner} isTranscriptMode />);
  expect(screen.getByRole("alert").textContent).toContain(failure);
  expect(screen.getByRole("link").getAttribute("href")).toBe("https://example.com/request");
  expect(useAppStore.getState().draft).toBe("Keep authored draft");
});
