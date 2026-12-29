// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SideChatPanel } from "./SideChatPanel";
import { useAppStore } from "../stores";
import { sendClientCommandAwaitResult } from "../protocol/ws-outbox";

// These cases exercise the supported literal-input mode. Rich editing has its own document/IME suite.
beforeEach(() => useAppStore.setState({ composerPlainTextMode: true }));
vi.mock("../composer/RichComposerEditor", async () => ({ RichComposerEditor: (await import("../../tests/support/literal-composer-editor")).LiteralComposerEditor }));
vi.mock("../protocol/api", async (importOriginal) => ({
  ...await importOriginal<typeof import("../protocol/api")>(), fetchWithTimeout: vi.fn(),
}));
vi.mock("../protocol/ws-outbox", async (importOriginal) => ({
  ...await importOriginal<typeof import("../protocol/ws-outbox")>(),
  sendClientCommandAwaitResult: vi.fn(), sendClientCommand: vi.fn(() => true), sendConversationDeleteCommand: vi.fn(async () => true),
}));
vi.mock("../overlays/ToastContainer", () => ({ pushToast: vi.fn() }));
vi.mock("../chat/cells/AssistantMarkdownCell", () => ({ AssistantMarkdownCell: () => null }));

beforeEach(() => {
  vi.clearAllMocks();
  useAppStore.setState({ conversationId: "conv-originA", workingDirectory: "C:/workspace-A", isConnected: true, sideChats: {}, messages: [], isStreaming: false });
});
afterEach(cleanup);

for (const committed of [false, true]) it(`shows side-chat timeout and retries the same id (committed=${committed})`, async () => {
  const created = new Set<string>();
  let attempts = 0;
  vi.mocked(sendClientCommandAwaitResult).mockImplementation(async (command, name) => {
    if (name !== "conversation.create" || command.type !== "conversation.create") throw new Error("unexpected command");
    const id = String(command.conversation_id);
    attempts += 1;
    if (attempts === 1) {
      if (committed) created.add(id);
      throw new Error("创建回执超时");
    }
    created.add(id);
    return { type: "command.result", command: name, level: "success", message: "", data: { conversation_id: id } };
  });
  render(<SideChatPanel />);
  await screen.findByRole("alert");
  expect(screen.getByRole("alert").textContent).toContain("创建回执超时");
  fireEvent.change(screen.getByRole("textbox", { name: "侧边对话消息" }), { target: { value: "continue" } });
  fireEvent.click(screen.getByRole("button", { name: "重试创建" }));
  await waitFor(() => expect((screen.getByRole("button", { name: "发送" }) as HTMLButtonElement).disabled).toBe(false));
  const ids = vi.mocked(sendClientCommandAwaitResult).mock.calls.map(([command]) => command.type === "conversation.create" ? command.conversation_id : "");
  expect(ids).toHaveLength(2);
  expect(ids[0]).toBe(ids[1]);
  expect(created.size).toBe(1);
});
