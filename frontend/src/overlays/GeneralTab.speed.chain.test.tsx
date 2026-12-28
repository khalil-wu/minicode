/* @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { getServiceTier, resetServiceTierStateForTests, setProjectedServiceTier } from "../composer/service-tier-state";
import { useAppStore } from "../stores";
import { GeneralTab } from "./GeneralTab";
import { pushToast } from "./ToastContainer";

vi.mock("../hooks/usePluginsFeature", () => ({
  usePluginsFeature: () => ({ enabled: false, locked: false, error: "" }), setPluginsFeatureEnabled: vi.fn(),
}));
vi.mock("./ToastContainer", () => ({ pushToast: vi.fn() }));
const tiers = [{ id: "priority", name: "Fast" }, { id: "ultrafast", name: "Ultrafast" },
  { id: "EnterpriseCapacity", name: "Tenant speed", description: "Tenant description" }];
const initial = useAppStore.getState();
function bindSpeed(catalog = tiers, managed = false) {
  let value = "priority", version = 1;
  const request = vi.fn(async (_host: string, action: string, payload: Record<string, string>) => {
    if (action === "update-config") { value = payload.service_tier; version += 1; }
    return { effective: { service_tier: value }, scopes: [{ id: "user", path: "/user", version: String(version), readonly: false }],
      origins: managed ? { service_tier: { source: { type: "policy" } } } : {} };
  });
  window.__MINICODE_RUNTIME__ = { desktop: { settings: { request } } } as never;
  useAppStore.setState({ currentModel: "model", conversationId: "existing", activeConversationDraftId: null,
    draft: "untouched text", runtimeCapabilities: null, availableModelOptions: [
      { model: "model", serviceTiers: catalog, reasoningEffortLevels: [], defaultReasoningEffort: "off" }] });
  setProjectedServiceTier("existing", "ultrafast");
  return request;
}

afterEach(() => {
  cleanup(); delete window.__MINICODE_RUNTIME__; useAppStore.setState(initial, true);
  resetServiceTierStateForTests(); vi.clearAllMocks();
});

it("omits Speed entirely for a model without a catalog", () => {
  const request = bindSpeed([]);
  render(<GeneralTab />);
  expect(screen.queryByText(/^(响应速度档位|速度|弹性)$/)).toBeNull();
  expect(request).not.toHaveBeenCalled();
});

it("uses the active profile and exact catalog IDs, including explicit Standard, without a thread write", async () => {
  const request = bindSpeed();
  const view = render(<GeneralTab />);
  const trigger = await screen.findByRole("button", { name: /速度.*快速/ });
  expect(trigger.closest(".settings-row")?.id).toBe("general-speed");
  expect(request).toHaveBeenCalledWith("local", "read-config", { workspace_root: null });
  fireEvent.click(trigger);
  const items = screen.getAllByRole("menuitem");
  expect(items.map(item => item.dataset.value)).toEqual(["", "priority", "ultrafast", "EnterpriseCapacity"]);
  expect(items[1].textContent).toContain("速度更快，用量更高");
  expect(items[1].querySelector('[data-visible="true"]')).toBeTruthy();
  fireEvent.click(items[3]);
  await waitFor(() => expect(trigger.textContent).toContain("Tenant speed"));
  expect(request).toHaveBeenCalledWith("local", "update-config", { workspace_root: null, scope_id: "user", expected_version: "1", service_tier: "EnterpriseCapacity" });
  fireEvent.click(trigger); fireEvent.click(screen.getAllByRole("menuitem")[0]);
  await waitFor(() => expect(trigger.textContent).toContain("标准"));
  expect(request).toHaveBeenLastCalledWith("local", "update-config", { workspace_root: null, scope_id: "user", expected_version: "2", service_tier: "default" });
  view.unmount(); render(<GeneralTab />);
  await waitFor(() => expect((screen.getByRole("button", { name: /速度.*标准/ }) as HTMLButtonElement).disabled).toBe(false));
  expect(getServiceTier("existing")).toBe("ultrafast");
  expect(useAppStore.getState().draft).toBe("untouched text");
});

it("leaves managed speed visible and read-only", async () => {
  const request = bindSpeed(tiers, true);
  render(<GeneralTab />);
  const trigger = await screen.findByRole("button", { name: /速度.*快速/ });
  expect((trigger as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(trigger);
  expect(screen.queryByRole("menu")).toBeNull();
  expect(request).toHaveBeenCalledTimes(1);
});

it("recovers the saved selection on a failed update, then retries with a fresh version", async () => {
  const request = bindSpeed();
  render(<GeneralTab />);
  const trigger = await screen.findByRole("button", { name: /速度.*快速/ });
  request.mockRejectedValueOnce(new Error("Config changed"));
  fireEvent.click(trigger); fireEvent.click(screen.getAllByRole("menuitem")[2]);
  await waitFor(() => expect(pushToast).toHaveBeenCalledWith("Config changed", "error"));
  await waitFor(() => expect((trigger as HTMLButtonElement).disabled).toBe(false));
  expect(trigger.textContent).toContain("快速");
  expect(request).toHaveBeenLastCalledWith("local", "read-config", { workspace_root: null });
  fireEvent.click(trigger); fireEvent.click(screen.getAllByRole("menuitem")[2]);
  await waitFor(() => expect(trigger.textContent).toContain("超快"));
});

it("omits unavailable speed options and retries a failed settings read", async () => {
  const request = bindSpeed();
  useAppStore.setState({ runtimeCapabilities: { feature_flags: { ultrafast_mode: { enabled: false } } } });
  request.mockRejectedValueOnce(new Error("Offline"));
  render(<GeneralTab />);
  fireEvent.click(await screen.findByRole("button", { name: "重试" }));
  fireEvent.click(await screen.findByRole("button", { name: /速度.*快速/ }));
  expect(screen.getAllByRole("menuitem").map(item => item.dataset.value)).toEqual(["", "priority", "EnterpriseCapacity"]);
  expect(pushToast).toHaveBeenCalledWith("Offline", "error");
});
