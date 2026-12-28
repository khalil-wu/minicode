/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { usePageHistory } from "../lib/page-navigation";
import { consumePendingSettingsDeepLink, openSettings } from "../lib/settings-navigation";
import { useAppStore } from "../stores";
import { CommandPalette } from "./CommandPalette";
import { ModelsAccountsPage } from "./ModelsAccountsPage";
import { SettingsCenter } from "./SettingsCenter";

vi.mock("./OfficialAgentsSettings", () => ({ OfficialAgentsSettings: () => null }));
vi.mock("../hooks/useWebSocket", () => ({ getWebSocket: () => null, subscribeWebSocketEvents: () => () => {} }));
vi.mock("../protocol/ws-outbox", () => ({ sendClientCommand: vi.fn(() => true) }));

function NavigationPages() {
  usePageHistory();
  return <><CommandPalette /><SettingsCenter /><ModelsAccountsPage /></>;
}

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({})));
  useAppStore.setState({
    appMode: "cowork", conversationId: "palette-owner", draft: "unsent text", pendingConversationSwitchId: null,
    settingsOpen: false, settingsTab: "appearance", modelsOpen: false, commandPaletteOpen: false,
    pageNavigation: { activeRoot: "home", roots: {}, pending: null },
  });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it.each(["cowork", "code"] as const)("returns directly to %s after opening gateways from the palette", appMode => {
  useAppStore.setState({ appMode, panelSlots: [
    { id: "editor", kind: "editor", focused: appMode === "code" },
    { id: "chat", kind: "chat", focused: appMode === "cowork" },
  ] });
  render(<NavigationPages />);
  const { pageNavigation, panelSlots } = useAppStore.getState();
  const home = pageNavigation.roots.home;
  act(() => useAppStore.getState().openCommandPalette());
  const query = screen.getByRole("combobox");
  fireEvent.change(query, { target: { value: "gateways" } });
  if (appMode === "code") fireEvent.keyDown(query, { key: "Enter" });
  else fireEvent.click(screen.getByRole("option", { name: /模型提供商与网关设置/ }));
  expect(screen.getByRole("main", { name: "模型与账号" })).toBeTruthy();
  expect(consumePendingSettingsDeepLink()).toBeNull();
  const back = screen.getByTestId("models-accounts-back-btn");
  expect(back.textContent).toBe(appMode === "code" ? "返回" : "返回对话");
  fireEvent.click(back);
  expect(useAppStore.getState()).toMatchObject({
    appMode, conversationId: "palette-owner", draft: "unsent text", settingsOpen: false, settingsTab: "appearance",
    modelsOpen: false, commandPaletteOpen: false, pageNavigation: { activeRoot: "home", roots: { home }, pending: null },
  });
  expect(useAppStore.getState().panelSlots).toBe(panelSlots);
});

it("does not open General or queue a redirect while a conversation switch blocks Models", () => {
  useAppStore.setState({ pendingConversationSwitchId: "next-chat" });
  render(<NavigationPages />);
  act(() => useAppStore.getState().openCommandPalette("gateways"));
  fireEvent.click(screen.getByRole("option", { name: /模型提供商与网关设置/ }));
  expect(useAppStore.getState()).toMatchObject({
    pendingConversationSwitchId: "next-chat", settingsOpen: false, settingsTab: "appearance", modelsOpen: false,
  });
  expect(consumePendingSettingsDeepLink()).toBeNull();
});

it("returns to the originating settings search with its query intact", () => {
  render(<NavigationPages />);
  act(() => openSettings("general"));
  fireEvent.change(screen.getByRole("searchbox", { name: "搜索设置" }), { target: { value: "模型与账号" } });
  fireEvent.click(screen.getByRole("button", { name: "模型与账号" }));
  expect(screen.getByRole("main", { name: "模型与账号" })).toBeTruthy();
  fireEvent.click(screen.getByTestId("models-accounts-back-btn"));
  expect(screen.getByRole("searchbox", { name: "搜索设置" })).toHaveProperty("value", "模型与账号");
  expect(useAppStore.getState()).toMatchObject({ settingsOpen: true, settingsTab: "general", modelsOpen: false });
});
