// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ProviderTab } from "./ProviderTab";
import { useAppStore } from "../stores";
import { fetchWithTimeout } from "../protocol/api";
import { sendClientCommandAwaitResult } from "../protocol/ws-outbox";
import type { LLMSettingsPayload } from "./settings-shared";

vi.mock("../protocol/api", async (importOriginal) => ({
  ...await importOriginal<typeof import("../protocol/api")>(), fetchWithTimeout: vi.fn(),
}));
vi.mock("../protocol/ws-outbox", async (importOriginal) => ({
  ...await importOriginal<typeof import("../protocol/ws-outbox")>(),
  sendClientCommandAwaitResult: vi.fn(), sendClientCommand: vi.fn(() => true), sendConversationDeleteCommand: vi.fn(async () => true),
}));
vi.mock("./ToastContainer", () => ({ pushToast: vi.fn() }));

const profile = { provider: "openai", display_name: "Audit provider", base_url: "https://example.invalid/v1", model: "model-A", available_models: ["model-A"], wire_api: "responses" as const };
const payload = { provider: "openai", active_model: "model-A", openai: profile, provider_history: [profile] } as LLMSettingsPayload;
beforeEach(() => {
  vi.clearAllMocks();
  useAppStore.setState({ conversationId: "conv-originA", workingDirectory: "C:/workspace-A", currentProvider: "openai", currentModel: "old-A", isConnected: true, sideChats: {}, messages: [], isStreaming: false });
  vi.mocked(sendClientCommandAwaitResult).mockImplementation(async (command, name) => ({
    type: "command.result", command: name, level: "success", message: "", data: { conversation_id: "conversation_id" in command ? command.conversation_id : "" },
  }));
});
afterEach(cleanup);

for (const switchOwner of [false, true]) it(`keeps provider save bound to its origin (switch=${switchOwner})`, async () => {
  let finish!: (response: Response) => void;
  vi.mocked(fetchWithTimeout).mockReturnValue(new Promise((resolve) => { finish = resolve; }));
  render(<ProviderTab selectedProvider="openai" settingsPayload={payload} settingsPayloadRef={{ current: payload }} onProviderChange={() => {}} />);
  fireEvent.click(screen.getByRole("button", { name: "编辑 Audit provider" }));
  fireEvent.click(screen.getByRole("button", { name: "保存" }));
  await waitFor(() => expect(fetchWithTimeout).toHaveBeenCalledTimes(1));
  if (switchOwner) act(() => useAppStore.setState({ conversationId: "conv-targetB", workingDirectory: "C:/workspace-B", currentProvider: "custom", currentModel: "pinned-B" }));
  await act(async () => finish({ ok: true, json: async () => payload } as Response));
  await waitFor(() => expect(sendClientCommandAwaitResult).toHaveBeenCalledWith(expect.objectContaining({
    type: "llm.config.set", conversation_id: "conv-originA", workspace_root: "C:/workspace-A", provider: "openai", model: "model-A",
  }), "llm.config.set", { silent: true }));
  expect(useAppStore.getState().currentModel).toBe(switchOwner ? "pinned-B" : "model-A");
  expect(useAppStore.getState().currentProvider).toBe(switchOwner ? "custom" : "openai");
});
