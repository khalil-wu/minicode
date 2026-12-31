/* @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ComputerUseMessagesSettings } from "./ComputerUseMessagesSettings";
import { ComputerUseSettings } from "./ComputerUseSettings";
import { useAppStore } from "../stores";
import { defaultWorkbenchPreferences } from "../lib/workbench-preferences";
import type { useComputerUseSettings } from "../hooks/useComputerUseSettings";

const owner = { session_id: "test-session", conversation_id: "quick", workspace_root: "/fixture" };
const requests = vi.fn(async (input: URL, init: RequestInit) => {
  const policy = structuredClone(useAppStore.getState().workbenchPreferences.computerUseMessagesPolicy);
  expect(input.pathname).toBe("/api/settings/computer-use/messages");
  if (init.method === "POST") {
    const body = JSON.parse(String(init.body));
    expect(body).toMatchObject({ ...owner, revision: "server-revision" });
    const { change } = body;
    switch (change.action) {
      case "setReadPolicy": policy.readDefault = change.policy; break;
      case "setSendPolicy": policy.sendDefault = change.policy; break;
      case "setReadDecision":
        policy.rules.push({ id: change.contact, contact: change.contact, read: change.decision, send: "ask" }); break;
      case "removeReadDecision":
      case "removeSendApproval":
        policy.rules = policy.rules.filter(rule => rule.contact !== change.contact); break;
      default: throw new Error("Unexpected mutation");
    }
  }
  return Response.json({ ...policy, revision: "server-revision" });
});
async function renderConnected() {
  render(<ComputerUseMessagesSettings owner={owner} onBack={vi.fn()} />);
  await waitFor(() => expect(screen.getByTestId("computer-use-messages-add").hasAttribute("disabled")).toBe(false));
}
const mocks = vi.hoisted(() => ({ confirm: vi.fn() }));
vi.mock("./DialogService", () => ({ showConfirm: mocks.confirm }));
vi.mock("../hooks/useWebSocket", () => ({ getWebSocket: () => ({ sessionId: "test-session" }) }));

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("fetch", requests);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} unobserve() {} });
  useAppStore.setState({ workbenchPreferences: { ...defaultWorkbenchPreferences, computerUseMessagesPolicy: { readDefault: "ask", sendDefault: "ask", rules: [] } } });
  mocks.confirm.mockResolvedValue(true);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("renders the Codex Messages subpage with read policy, per-chat list and send access", async () => {
  await renderConnected();
  expect(screen.getByRole("heading", { name: "消息" })).toBeTruthy();
  expect(screen.getByText("允许 MiniCode 读取和发送消息")).toBeTruthy();
  expect(screen.getByRole("heading", { name: "读取权限" })).toBeTruthy();
  expect(screen.getByTestId("computer-use-messages-read-policy-description").textContent)
    .toBe("为回应你的请求，MiniCode 会在读取尚未保存选择的聊天前先询问你");
  expect(screen.getByRole("heading", { name: "发送权限" })).toBeTruthy();
  expect(screen.getByTestId("computer-use-messages-send-allow-all").getAttribute("aria-checked")).toBe("false");
  // Both per-chat lists start empty
  expect(screen.getAllByText("暂无").length).toBe(2);
});

it("updates the read default and the send-all switch in workbench preferences", async () => {
  await renderConnected();
  fireEvent.click(screen.getByRole("button", { name: /读取方式，当前/ }));
  fireEvent.click(screen.getByRole("option", { name: /允许读取所有聊天/ }));
  await waitFor(() => expect(useAppStore.getState().workbenchPreferences.computerUseMessagesPolicy.readDefault).toBe("allow_all"));
  expect(screen.getByTestId("computer-use-messages-read-policy-description").textContent)
    .toBe("MiniCode 可以读取所有聊天内容，以回应你的请求");

  const toggle = screen.getByTestId("computer-use-messages-send-allow-all");
  fireEvent.click(toggle);
  await waitFor(() => expect(useAppStore.getState().workbenchPreferences.computerUseMessagesPolicy.sendDefault).toBe("allow_all"));
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  fireEvent.click(toggle);
  await waitFor(() => expect(useAppStore.getState().workbenchPreferences.computerUseMessagesPolicy.sendDefault).toBe("ask"));
});

it("adds a per-chat read permission through the Add a chat dialog", async () => {
  await renderConnected();
  fireEvent.click(screen.getByTestId("computer-use-messages-add"));
  const dialog = screen.getByRole("dialog", { name: "添加聊天" });
  expect(within(dialog).getByText("选择是否允许 MiniCode 使用特定聊天中的消息来回复你的请求")).toBeTruthy();
  fireEvent.change(within(dialog).getByRole("textbox", { name: "聊天" }), { target: { value: "Alice" } });
  fireEvent.click(within(dialog).getByRole("button", { name: "添加" }));
  expect(screen.queryByRole("dialog", { name: "添加聊天" })).toBeNull();
  await screen.findByText("Alice");
  const policy = useAppStore.getState().workbenchPreferences.computerUseMessagesPolicy;
  expect(policy.rules).toHaveLength(1);
  expect(policy.rules[0]).toMatchObject({ contact: "Alice", read: "allow", send: "ask" });
  expect(screen.getByText("Alice")).toBeTruthy();
  expect(screen.getByText("始终允许")).toBeTruthy();
});

it("removes a saved read permission and a saved send approval after confirmation", async () => {
  useAppStore.setState({
    workbenchPreferences: {
      ...defaultWorkbenchPreferences,
      computerUseMessagesPolicy: {
        readDefault: "ask", sendDefault: "ask",
        rules: [
          { id: "r1", contact: "Alice", read: "allow", send: "ask" },
          { id: "r2", contact: "Bob", read: "ask", send: "allow" },
        ],
      },
    },
  });
  await renderConnected();
  fireEvent.click(screen.getByRole("button", { name: "移除 Alice 的读取权限" }));
  await waitFor(() => expect(mocks.confirm).toHaveBeenCalledTimes(1));
  expect(mocks.confirm.mock.calls[0][0]).toMatchObject({
    title: "要移除“Alice”已保存的读取权限吗？",
    message: "MiniCode 使用此聊天中的消息前会先询问",
    confirmLabel: "移除",
    cancelLabel: "取消",
  });
  await waitFor(() => expect(useAppStore.getState().workbenchPreferences.computerUseMessagesPolicy.rules.some(rule => rule.contact === "Alice")).toBe(false));

  fireEvent.click(screen.getByRole("button", { name: "移除 Bob" }));
  await waitFor(() => expect(mocks.confirm).toHaveBeenCalledTimes(2));
  expect(mocks.confirm.mock.calls[1][0]).toMatchObject({
    title: "要移除“Bob”已保存的发送权限吗？",
    message: "MiniCode 会在向此聊天发送消息前询问",
  });
  await waitFor(() => expect(useAppStore.getState().workbenchPreferences.computerUseMessagesPolicy.rules).toEqual([]));
});

it("enters the Messages subpage from the computer-use deep link and clears it on back", () => {
  const onClearDeepLink = vi.fn();
  const onBack = vi.fn();
  render(<ComputerUseSettings
    model={{ data: null, loading: false, error: "", removing: null, pluginPending: null } as unknown as ReturnType<typeof useComputerUseSettings>}
    active
    deepLinkSubpath="messages"
    onClearDeepLink={onClearDeepLink}
  />);
  expect(screen.getByTestId("computer-use-messages-subpage")).toBeTruthy();
  fireEvent.click(screen.getByTestId("computer-use-subpage-back"));
  expect(onClearDeepLink).toHaveBeenCalledTimes(1);
  expect(screen.queryByTestId("computer-use-messages-subpage")).toBeNull();
  expect(onBack).not.toHaveBeenCalled();
});

it("opens the Messages subpage from the computer-use control row when a messages control is present", () => {
  const model = {
    data: {
      owner: { session_id: "s", conversation_id: "A", workspace_root: "/w" },
      provider_id: "minicode-win32", selection_id: "sel", navigation_visible: true, available: true, status: "ready", reason: null,
      capabilities: { persistent_approvals: false, revoke_app_approval: false, persist_modes: ["session"], sound_mode: false, locked_use: false },
      approved_apps: null,
      controls: [{
        kind: "plugin", id: "messages", plugin_id: "messages@minicode-bundled", plugin_name: "messages", marketplace: "minicode-bundled",
        display_name: "Messages", installed: true, enabled: true, can_install: false, can_toggle: true,
        icon_url: null, plugin_path: null, icon_variant: null, icon_variants: [], load_errors: [],
      }],
    },
    loading: false, error: "", removing: null, pluginPending: null,
    removeWithResult: vi.fn(), openPluginDetails: vi.fn(), updatePlugin: vi.fn(),
  } as unknown as ReturnType<typeof useComputerUseSettings>;
  render(<ComputerUseSettings model={model} active />);
  fireEvent.click(screen.getByTestId("computer-use-messages-manage"));
  expect(screen.getByTestId("computer-use-messages-subpage")).toBeTruthy();
  expect(screen.getByRole("heading", { name: "读取权限" })).toBeTruthy();
});

it("describes the default that will apply after removal and preserves the choice on cancel", async () => {
  useAppStore.setState({ workbenchPreferences: { ...defaultWorkbenchPreferences, computerUseMessagesPolicy: {
    readDefault: "allow", sendDefault: "ask", rules: [{ id: "c", contact: "Alice", read: "never", send: "ask" }],
  } } });
  mocks.confirm.mockResolvedValueOnce(false);
  await renderConnected();
  fireEvent.click(screen.getByRole("button", { name: "移除 Alice 的读取权限" }));
  expect(mocks.confirm.mock.calls[0][0].message).toBe("MiniCode 将无需询问即可读取此聊天");
  expect(screen.getByText("Alice")).toBeTruthy();
  expect(requests).toHaveBeenCalledOnce();
});

it("keeps unacknowledged send access disabled on a conflict and reloads the server revision", async () => {
  await renderConnected();
  requests.mockResolvedValueOnce(Response.json({ detail: "stale policy" }, { status: 409 }));
  const toggle = screen.getByTestId("computer-use-messages-send-allow-all");
  fireEvent.click(toggle);
  expect((await screen.findByRole("alert")).textContent).toContain("stale policy");
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  expect(useAppStore.getState().workbenchPreferences.computerUseMessagesPolicy.sendDefault).toBe("ask");
  fireEvent.click(screen.getByRole("button", { name: "重试" }));
  await waitFor(() => expect(toggle.hasAttribute("disabled")).toBe(false));
  expect(requests).toHaveBeenCalledTimes(3);
});
