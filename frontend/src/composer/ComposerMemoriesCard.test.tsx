/* @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "../stores";
import { getDraftExtendedOptions } from "../stores/conversation-drafts";
import { handleNoticeEvent } from "../chat/notice-events";
import type { CommandResultEvent, ServerEvent } from "../protocol/events";
import { ComposerSlashInlineCard } from "./ComposerExtendedModals";

const mocks = vi.hoisted(() => {
  Object.defineProperty(globalThis, "matchMedia", {
    configurable: true,
    value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  });
  return {
    sendClientCommand: vi.fn(() => true),
    sendClientCommandAwaitResult: vi.fn(),
    pushToast: vi.fn(),
  };
});

vi.mock("../protocol/ws-outbox", async (load) => ({
  ...await load<typeof import("../protocol/ws-outbox")>(),
  sendClientCommand: mocks.sendClientCommand,
  sendClientCommandAwaitResult: mocks.sendClientCommandAwaitResult,
}));

vi.mock("../overlays/ToastContainer", () => ({
  pushToast: mocks.pushToast,
}));

const STORAGE_KEY = "minicode:composer-memory-settings:v1";

describe("AUDIT261205-FE-033: /memories card authoritative state & rejection rollback", () => {
  beforeEach(() => {
    localStorage.clear();
    mocks.sendClientCommand.mockClear();
    mocks.sendClientCommandAwaitResult.mockReset();
    mocks.pushToast.mockClear();
    useAppStore.setState({
      conversationId: "conv-disabled",
      activeConversationDraftId: null,
      conversationDrafts: {},
      workingDirectory: "/repo/mem",
      messages: [],
      conversations: [
        { id: "conv-disabled", title: "Disabled Session", workspaceRoot: "/repo/mem", memoryMode: "disabled", revision: 2 },
        { id: "conv-enabled", title: "Enabled Session", workspaceRoot: "/repo/mem", memoryMode: "enabled", revision: 1 },
      ],
    });
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it("reads authoritative conversation.memoryMode instead of stale localStorage and reacts live to conversation.summary.updated", () => {
    // Seed conflicting global localStorage that previously polluted /memories display
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ useMemories: true, generateMemories: true }));

    render(<ComposerSlashInlineCard kind="memories" onClose={vi.fn()} />);

    const genCheckbox = screen.getByLabelText(/生成记忆|Generate memories/i) as HTMLInputElement;
    const useCheckbox = screen.getByLabelText(/使用记忆|Use memories/i) as HTMLInputElement;

    // Must reflect authoritative memoryMode="disabled" (false), NOT localStorage (true)
    expect(genCheckbox.checked).toBe(false);
    // Existing conversation locks "Use memories"
    expect(useCheckbox.disabled).toBe(true);

    // Live authoritative update via conversation.summary.updated updates the toggle
    act(() => {
      handleNoticeEvent({
        type: "conversation.summary.updated",
        conversation_id: "conv-disabled",
        revision: 3,
        memory_mode: "enabled",
        memory_polluted: false,
        memory_pollution_sources: [],
      } as ServerEvent);
    });
    expect(genCheckbox.checked).toBe(true);

    // Polluted mode maps generateMemories to false
    act(() => {
      handleNoticeEvent({
        type: "conversation.summary.updated",
        conversation_id: "conv-disabled",
        revision: 4,
        memory_mode: "polluted",
        memory_polluted: true,
        memory_pollution_sources: ["web_search"],
      } as ServerEvent);
    });
    expect(genCheckbox.checked).toBe(false);
  });

  it("rolls back UI on run_active rejection or transport failure without polluting localStorage or sibling conversations", async () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ useMemories: true, generateMemories: false }));
    let resolveCommand!: (result: CommandResultEvent) => void;
    mocks.sendClientCommandAwaitResult.mockImplementationOnce(
      () => new Promise<CommandResultEvent>((resolve) => { resolveCommand = resolve; }),
    );

    render(<ComposerSlashInlineCard kind="memories" onClose={vi.fn()} />);
    const genCheckbox = screen.getByLabelText(/生成记忆|Generate memories/i) as HTMLInputElement;
    expect(genCheckbox.checked).toBe(false);

    // Toggle ON -> enters saving/pending state and disables input while awaiting backend result
    fireEvent.click(genCheckbox);
    expect(genCheckbox.disabled).toBe(true);
    expect(genCheckbox.checked).toBe(true);
    expect(mocks.sendClientCommandAwaitResult).toHaveBeenCalledWith(
      { type: "conversation.memory_mode.set", conversation_id: "conv-disabled", memory_mode: "enabled" },
      "conversation.memory_mode.set",
      { silent: true },
    );

    // Backend rejects due to active run (warning level + applied:false + reason:run_active)
    await act(async () => {
      resolveCommand({
        type: "command.result",
        command: "conversation.memory_mode.set",
        level: "warning",
        message: "Wait until the active run completes before changing memory mode.",
        data: { conversation_id: "conv-disabled", applied: false, reason: "run_active", retryable: true },
      });
    });

    await waitFor(() => expect(genCheckbox.disabled).toBe(false));
    // Must roll back to authoritative disabled (false) and toast warning
    expect(genCheckbox.checked).toBe(false);
    expect(mocks.pushToast).toHaveBeenCalledWith(
      "Wait until the active run completes before changing memory mode.",
      "warning",
    );
    // Must NOT pollute localStorage or sibling conversation
    expect(JSON.parse(localStorage.getItem(STORAGE_KEY)!)).toEqual({ useMemories: true, generateMemories: false });
    expect(useAppStore.getState().conversations.find((c) => c.id === "conv-disabled")?.memoryMode).toBe("disabled");
    expect(useAppStore.getState().conversations.find((c) => c.id === "conv-enabled")?.memoryMode).toBe("enabled");

    // Disconnected / rejected promise must also roll back cleanly
    mocks.sendClientCommandAwaitResult.mockRejectedValueOnce(new Error("WebSocket disconnected"));
    fireEvent.click(genCheckbox);
    await waitFor(() => expect(genCheckbox.disabled).toBe(false));
    expect(genCheckbox.checked).toBe(false);
    expect(mocks.pushToast).toHaveBeenCalledWith("WebSocket disconnected", "error");
    expect(JSON.parse(localStorage.getItem(STORAGE_KEY)!)).toEqual({ useMemories: true, generateMemories: false });
  });

  it("commits authoritative memoryMode on success for only the target conversation and keeps draft-mode options isolated", async () => {
    mocks.sendClientCommandAwaitResult.mockResolvedValueOnce({
      type: "command.result",
      command: "conversation.memory_mode.set",
      level: "success",
      message: "Updated",
      data: {
        conversation_id: "conv-disabled",
        applied: true,
        memory_mode: "enabled",
        memory_polluted: false,
        revision: 5,
      },
    });

    const view = render(<ComposerSlashInlineCard kind="memories" onClose={vi.fn()} />);
    const genCheckbox = screen.getByLabelText(/生成记忆|Generate memories/i) as HTMLInputElement;
    fireEvent.click(genCheckbox);

    await waitFor(() => expect(genCheckbox.disabled).toBe(false));
    expect(genCheckbox.checked).toBe(true);
    expect(useAppStore.getState().conversations.find((c) => c.id === "conv-disabled")).toMatchObject({
      memoryMode: "enabled",
      revision: 5,
    });
    // Must NOT write global localStorage default from existing-conversation toggle
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
    view.unmount();

    // Positive control: new unstarted draft stores per-draft options without sending empty conversation_id
    act(() => {
      useAppStore.setState({ conversationId: null, activeConversationDraftId: null, messages: [] });
    });
    render(<ComposerSlashInlineCard kind="memories" onClose={vi.fn()} />);
    const draftGen = screen.getByLabelText(/生成记忆|Generate memories/i) as HTMLInputElement;
    fireEvent.click(draftGen);
    expect(mocks.sendClientCommandAwaitResult).toHaveBeenCalledTimes(1);
    const draftId = useAppStore.getState().activeConversationDraftId;
    expect(draftId).toBeTruthy();
    expect(getDraftExtendedOptions(draftId)).toMatchObject({ memoryMode: "disabled" });
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
  });
});
