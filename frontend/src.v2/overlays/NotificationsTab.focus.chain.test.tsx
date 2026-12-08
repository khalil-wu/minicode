/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NotificationsTab } from "./NotificationsTab";

const native = vi.hoisted(() => ({
  permission: vi.fn<() => Promise<"enabled" | "disabled" | "not-determined" | null>>(),
  openSettings: vi.fn(async () => true),
  update: vi.fn(async () => true),
}));
vi.mock("../desktop/runtime", () => ({
  isDesktop: () => true,
  MACOS_SYSTEM_NOTIFICATION_SOUNDS: [],
  desktop: () => ({
    platformInfo: { platform: "darwin" },
    notificationPermissionsSupported: true,
    getNotificationPermissionStatus: native.permission,
    openNotificationSettings: native.openSettings,
  }),
}));
vi.mock("../hooks/useDesktopPreferences", () => ({
  useDesktopPreferences: () => ({
    preferences: {
      turnCompletionNotifications: "onlyWhenUnfocused",
      permissionNotifications: true,
      questionNotifications: true,
      dotNotifications: true,
      notificationSound: "none",
    },
    error: "",
    loading: false,
    pendingKeys: new Set(),
    update: native.update,
  }),
}));
vi.mock("./ToastContainer", () => ({ pushToast: vi.fn() }));

beforeEach(() => {
  vi.clearAllMocks();
  native.permission.mockResolvedValue("disabled");
});
afterEach(cleanup);

it("hands keyboard focus from the retiring permission-settings action to the now enabled turn-mode trigger", async () => {
  render(<NotificationsTab />);
  const open = await screen.findByRole("button", { name: "打开系统设置", exact: true });
  open.focus();
  const turn = screen.getByRole("button", { name: /^轮次完成通知，当前：/ });
  expect(turn).toHaveProperty("disabled", true);
  native.permission.mockResolvedValue("enabled");
  fireEvent(window, new Event("focus"));
  await waitFor(() => expect(screen.queryByRole("button", { name: "打开系统设置", exact: true })).toBeNull());
  expect(turn).toHaveProperty("disabled", false);
  expect(document.activeElement).toBe(turn);
});

it("waits for the current host permission refresh before handing focus to an enabled control", async () => {
  render(<NotificationsTab />);
  const open = await screen.findByRole("button", { name: "打开系统设置", exact: true });
  const turn = screen.getByRole("button", { name: /^轮次完成通知，当前：/ });
  open.focus();
  let resolve!: (status: "enabled") => void;
  native.permission.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  fireEvent(window, new Event("focus"));
  expect(document.activeElement).toBe(open);
  expect(turn).toHaveProperty("disabled", true);
  await act(async () => { resolve("enabled"); });
  expect(turn).toHaveProperty("disabled", false);
  expect(document.activeElement).toBe(turn);
});

it("preserves another control's focus when the permission banner retires", async () => {
  render(<><NotificationsTab /><button>另一个页面入口</button></>);
  const open = await screen.findByRole("button", { name: "打开系统设置", exact: true });
  open.focus();
  const other = screen.getByRole("button", { name: "另一个页面入口", exact: true });
  other.focus();
  native.permission.mockResolvedValue("enabled");
  fireEvent(window, new Event("focus"));
  await waitFor(() => expect(screen.queryByRole("button", { name: "打开系统设置", exact: true })).toBeNull());
  expect(document.activeElement).toBe(other);
});

it("does not move focus into an inactive settings page or replay its expired focus handoff when reopened", async () => {
  const view = render(<NotificationsTab />);
  const open = await screen.findByRole("button", { name: "打开系统设置", exact: true });
  open.focus();
  view.rerender(<NotificationsTab active={false} />);
  native.permission.mockResolvedValue("enabled");
  fireEvent(window, new Event("focus"));
  await waitFor(() => expect(screen.queryByRole("button", { name: "打开系统设置", exact: true })).toBeNull());
  const turn = screen.getByRole("button", { name: /^轮次完成通知，当前：/ });
  expect(document.activeElement).not.toBe(turn);
  view.rerender(<NotificationsTab />);
  expect(document.activeElement).not.toBe(turn);
});

it("keeps the last denied permission and its focused action when a host refresh fails", async () => {
  render(<NotificationsTab />);
  const open = await screen.findByRole("button", { name: "打开系统设置", exact: true });
  const turn = screen.getByRole("button", { name: /^轮次完成通知，当前：/ });
  open.focus();
  native.permission.mockRejectedValueOnce(new Error("Host permission query failed"));
  await act(async () => { fireEvent(window, new Event("focus")); });
  expect(screen.getByRole("button", { name: "打开系统设置", exact: true })).toBe(open);
  expect(turn).toHaveProperty("disabled", true);
  expect(document.activeElement).toBe(open);
  expect(native.update).not.toHaveBeenCalled();
});

it("finishes the loading gate when an initial permission query fails without a cached denied state", async () => {
  native.permission.mockRejectedValueOnce(new Error("Host permission query failed"));
  render(<NotificationsTab />);
  const turn = screen.getByRole("button", { name: /^轮次完成通知，当前：/ });
  expect(turn).toHaveProperty("disabled", true);
  await waitFor(() => expect(turn).toHaveProperty("disabled", false));
  expect(screen.queryByRole("button", { name: "打开系统设置", exact: true })).toBeNull();
  expect(native.update).not.toHaveBeenCalled();
});
