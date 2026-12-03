/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LanguageProvider } from "../i18n";
import { useAppStore } from "../stores";
import { useComputerUseSettings } from "../hooks/useComputerUseSettings";
import { ComputerUseSettings } from "./ComputerUseSettings";
import type { ComputerUseSettingsSnapshot } from "../protocol/computer-use-settings";

const mocks = vi.hoisted(() => ({ fetch: vi.fn(), toast: vi.fn(), command: vi.fn() }));
vi.mock("../protocol/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../protocol/api")>();
  return {
    apiBase: () => "http://owner-backend.test",
    authHeaders: (headers?: HeadersInit) => ({ ...headers, Authorization: "Bearer revoke-test" }),
    fetchWithTimeout: mocks.fetch,
    errorMessageFromResponseText: (text: string) => text,
    LONG_HTTP_TIMEOUT_MS: 300_000,
    pluginAssetResourceUrlWithToken: (path: string, variant: "composer" | "logo" | "logo-dark") =>
      actual.pluginAssetResourceUrlWithToken(path, variant, window.location.origin),
  };
});
vi.mock("../hooks/useWebSocket", () => ({ getWebSocket: () => ({ sessionId: "revoke-session" }) }));
vi.mock("../hooks/useDesktopPreferences", () => ({ useDesktopPreferences: () => ({ preferences: null }) }));
vi.mock("./ToastContainer", () => ({ pushToast: mocks.toast }));
vi.mock("../protocol/ws-outbox", () => ({ sendClientCommand: mocks.command }));

const editorApp = { app_id: "owned-editor", display_name: "Owned Editor", icon_data_url: null };
const notesApp = { app_id: "owned-notes", display_name: "Owned Notes", icon_data_url: null };

const snapshot = (approved = [editorApp, notesApp]): ComputerUseSettingsSnapshot => ({
  owner: { session_id: "revoke-session", conversation_id: "conv-1", workspace_root: "/owned/ws" },
  provider_id: "minicode-native",
  selection_id: "sel-1",
  navigation_visible: true,
  available: true,
  status: "ready",
  reason: null,
  capabilities: {
    persistent_approvals: true,
    revoke_app_approval: true,
    persist_modes: ["session", "always"],
    sound_mode: false,
    locked_use: false,
  },
  approved_apps: approved,
  controls: [],
});

const jsonResponse = (data: ComputerUseSettingsSnapshot) =>
  new Response(JSON.stringify(data), { status: 200 });

function Harness() {
  const model = useComputerUseSettings(true);
  return (
    <LanguageProvider locale="zh-CN">
      <ComputerUseSettings model={model} />
    </LanguageProvider>
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.fetch.mockReset();
  useAppStore.setState({
    conversationId: "conv-1",
    workingDirectory: "/owned/ws",
    isConnected: true,
    resolvedTheme: "light",
    runtimeCapabilities: { mcp_registry_version: 1 },
  });
});

afterEach(cleanup);

it("FE-COMPUTER-USE-REVOKE-CLOSES-BEFORE-SAVE: keeps dialog open while pending and on failure, allows in-place retry, and closes only on success", async () => {
  let resolveFirstPost!: (value: Response) => void;
  let postAttempt = 0;
  mocks.fetch.mockImplementation((_url: URL, init?: RequestInit) => {
    if (init?.method === "POST") {
      postAttempt += 1;
      if (postAttempt === 1) {
        return new Promise<Response>((resolve) => {
          resolveFirstPost = resolve;
        });
      }
      return Promise.resolve(jsonResponse(snapshot([notesApp])));
    }
    return Promise.resolve(jsonResponse(snapshot()));
  });

  render(<Harness />);
  fireEvent.click(await screen.findByRole("button", { name: "移除 Owned Editor" }));

  const dialog = await screen.findByRole("dialog");
  expect(dialog.textContent).toContain("Owned Editor");
  const confirmButton = within(dialog).getByRole("button", { name: "移除" }) as HTMLButtonElement;
  const cancelButton = within(dialog).getByRole("button", { name: "取消" }) as HTMLButtonElement;
  expect(confirmButton.querySelector("[data-loading-indicator]")).toBeNull();

  // Pending state: dialog stays open, Cancel & Confirm disabled, Confirm marked aria-busy with visible spinner, Escape ignored.
  fireEvent.click(confirmButton);
  await waitFor(() => expect(postAttempt).toBe(1));
  expect(screen.getByRole("dialog")).toBe(dialog);
  expect(confirmButton.disabled).toBe(true);
  expect(cancelButton.disabled).toBe(true);
  expect(confirmButton.getAttribute("aria-busy")).toBe("true");
  const loadingIndicator = confirmButton.querySelector("[data-loading-indicator]");
  expect(loadingIndicator).toBeTruthy();
  expect(loadingIndicator?.className).toContain("animate-spin");
  expect(loadingIndicator?.querySelector("svg")).toBeTruthy();
  fireEvent.keyDown(window, { key: "Escape" });
  expect(screen.getByRole("dialog")).toBe(dialog);

  // Failure state: dialog stays open with alert error, spinner removed, both apps remain, no toast, buttons re-enabled for retry.
  await act(async () => {
    resolveFirstPost(new Response("Permission denied writing approval store", { status: 500 }));
  });
  expect(screen.getByRole("dialog")).toBe(dialog);
  expect(within(dialog).getByRole("alert").textContent).toBe("Permission denied writing approval store");
  expect(confirmButton.disabled).toBe(false);
  expect(cancelButton.disabled).toBe(false);
  expect(confirmButton.querySelector("[data-loading-indicator]")).toBeNull();
  expect(screen.getByText("Owned Editor")).toBeTruthy();
  expect(screen.getByText("Owned Notes")).toBeTruthy();
  expect(mocks.toast).not.toHaveBeenCalled();

  // Direct retry inside the same open dialog succeeds, closes dialog, removes only Owned Editor.
  fireEvent.click(confirmButton);
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(postAttempt).toBe(2);
  expect(screen.queryByText("Owned Editor")).toBeNull();
  expect(screen.getByText("Owned Notes")).toBeTruthy();
  expect(mocks.toast).toHaveBeenCalledWith("已移除允许的应用", "success");
});

it("closes cleanly on cancel after a failed revoke without sending extra requests or removing any app", async () => {
  let postCount = 0;
  mocks.fetch.mockImplementation((_url: URL, init?: RequestInit) => {
    if (init?.method === "POST") {
      postCount += 1;
      return Promise.resolve(new Response("Store read-only", { status: 500 }));
    }
    return Promise.resolve(jsonResponse(snapshot()));
  });

  render(<Harness />);
  fireEvent.click(await screen.findByRole("button", { name: "移除 Owned Editor" }));
  const dialog = await screen.findByRole("dialog");
  fireEvent.click(within(dialog).getByRole("button", { name: "移除" }));
  await waitFor(() => expect(within(dialog).getByRole("alert").textContent).toBe("Store read-only"));

  fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(postCount).toBe(1);
  expect(screen.getByText("Owned Editor")).toBeTruthy();
  expect(screen.getByText("Owned Notes")).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(mocks.toast).not.toHaveBeenCalled();
});
