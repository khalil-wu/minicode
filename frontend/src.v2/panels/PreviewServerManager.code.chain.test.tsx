/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CommandPalette } from "../overlays/CommandPalette";
import type { ClientCommand, CommandResultEvent } from "../protocol/events";
import { registerWebSocketSender, resetPendingCommandResultsForTests, resolveClientCommandResult } from "../protocol/ws-outbox";
import { WorkbenchShell } from "../shell/WorkbenchShell";
import { useAppStore } from "../stores";

// Keep the real WorkbenchShell page split and CodeWorkspaceFrame occlusion
// observer. Don't supply a BrowserPanel that Code never mounts.
vi.mock("../shell/NativeVSCodeWorkbench", () => ({
  NativeVSCodeWorkbench: ({ visible, occluded }: { visible: boolean; occluded: boolean }) =>
    <main data-source-workbench="vscode" data-visible={visible && !occluded} />,
}));
vi.mock("../shell/NativeVSCodeWorkbenchSash", () => ({ NativeVSCodeWorkbenchSash: () => null }));
vi.mock("../chat/ChatPane", () => ({ ChatPane: () => <textarea aria-label="Code chat" /> }));
vi.mock("../hooks/useDesktopPreferences", () => ({ useDesktopPreferences: () => ({ preferences: null, error: "", update: vi.fn() }) }));
vi.mock("../protocol/conversation-search", async load => ({
  ...await load<typeof import("../protocol/conversation-search")>(),
  searchConversations: async () => ({ results: [], total: 0 }),
}));

const requests: ClientCommand[] = [];
beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  const bounds = HTMLElement.prototype.getBoundingClientRect;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this.matches('[data-source-workbench="vscode"]')) return new DOMRect(0, 0, 900, 760);
    if (this.matches('[role="dialog"]')) return new DOMRect(390, 117, 420, 509);
    return bounds.call(this);
  });
  useAppStore.setState({ appMode: "code", conversationId: "A", workingDirectory: "/workspace/a", isConnected: true,
    commandPaletteOpen: false, rightStackTab: "files", rightPanelOpen: false, previewServiceManagerRequest: null,
    pendingConversationSwitchId: null });
  requests.length = 0;
  registerWebSocketSender(command => {
    if (command.type === "preview.launch.config") {
      requests.push(command);
      queueMicrotask(() => resolveClientCommandResult({ type: "command.result", command: command.type,
        level: "success", message: "", data: { client_command_id: command.client_command_id } } as CommandResultEvent));
    }
    return true;
  });
});
afterEach(() => {
  cleanup(); registerWebSocketSender(null); resetPendingCommandResultsForTests(); vi.restoreAllMocks(); vi.unstubAllGlobals();
});

function CommandHost() {
  const open = useAppStore(state => state.commandPaletteOpen);
  return <><WorkbenchShell />{open && <CommandPalette />}</>;
}

function choosePreview(enter = false) {
  act(() => useAppStore.getState().openCommandPalette());
  const input = screen.getByRole("combobox", { name: "搜索命令或会话" });
  fireEvent.change(input, { target: { value: "管理预览服务" } });
  if (enter) fireEvent.keyDown(input, { key: "Enter" });
  else fireEvent.click(screen.getByRole("option", { name: /管理预览服务/ }));
}

it("opens one scoped manager from Code without a browser panel and restores the same workbench on Escape", async () => {
  render(<CommandHost />);
  const source = screen.getByRole("main");
  const chat = screen.getByRole("textbox", { name: "Code chat" });
  chat.focus();
  choosePreview();
  const menu = await screen.findByRole("dialog", { name: "预览服务管理" });
  expect(menu.getAttribute("aria-modal")).toBe("true");
  await waitFor(() => expect(source.dataset.visible).toBe("false"));
  expect(menu.contains(document.activeElement)).toBe(true);
  expect(useAppStore.getState()).toMatchObject({ appMode: "code", commandPaletteOpen: false,
    previewServiceManagerRequest: null, rightPanelOpen: false, rightStackTab: "files" });
  expect(requests).toEqual([expect.objectContaining({ conversation_id: "A", workspace_root: "/workspace/a" })]);
  fireEvent.keyDown(menu, { key: "Escape" });
  await waitFor(() => expect(source.dataset.visible).toBe("true"));
  expect(screen.queryByRole("dialog", { name: "预览服务管理" })).toBeNull();
  expect(document.activeElement).toBe(chat);
  choosePreview(true);
  await screen.findByRole("dialog", { name: "预览服务管理" });
  expect(requests).toHaveLength(2);
  act(() => useAppStore.setState({ conversationId: "B", workingDirectory: "/workspace/b" }));
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "预览服务管理" })).toBeNull());
  expect(requests).toHaveLength(2);
  expect(useAppStore.getState().previewServiceManagerRequest).toBeNull();
});

it("keeps the manager's offline guidance and never loads configs for a new owner", async () => {
  useAppStore.setState({ isConnected: false });
  render(<CommandHost />);
  choosePreview(true);
  await screen.findByText("后端尚未连接，连接后可读取和管理服务。");
  expect(screen.getByRole("button", { name: "刷新服务" })).toHaveProperty("disabled", true);
  act(() => useAppStore.setState({ workingDirectory: "/workspace/b", isConnected: true }));
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "预览服务管理" })).toBeNull());
  expect(requests).toEqual([]);
});

it("discards a palette selection if the conversation changes before the dialog mounts", async () => {
  render(<CommandHost />);
  choosePreview();
  // The workspace is unchanged. The captured conversation must still own the command.
  await act(async () => { useAppStore.setState({ conversationId: "B" }); });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(requests).toEqual([]);
  expect(useAppStore.getState().previewServiceManagerRequest).toBeNull();
});

it("shows the existing empty-project guidance and yields to a reopened palette without stacking dialogs", async () => {
  useAppStore.setState({ conversationId: null, workingDirectory: "" });
  render(<CommandHost />);
  choosePreview();
  await screen.findByText("选择项目会话后即可管理服务。");
  expect(screen.getByRole("button", { name: "编辑 launch.json" })).toHaveProperty("disabled", true);
  act(() => useAppStore.getState().openCommandPalette());
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "预览服务管理" })).toBeNull());
  expect(screen.getByRole("dialog", { name: "命令面板" })).toBeTruthy();
  expect(requests).toEqual([]);
});
