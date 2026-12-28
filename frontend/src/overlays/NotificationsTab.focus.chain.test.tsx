/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NotificationsTab } from "./NotificationsTab";

const native = vi.hoisted(() => ({
  platform: "darwin",
  permission: vi.fn<() => Promise<"enabled" | "disabled" | "not-determined" | null>>(),
  openSettings: vi.fn(async () => true),
  update: vi.fn(async () => true),
}));
vi.mock("../desktop/runtime", () => ({
  isDesktop: () => true,
  MACOS_SYSTEM_NOTIFICATION_SOUNDS: [],
  desktop: () => ({
    platformInfo: { platform: native.platform },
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
  native.platform = "darwin";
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

it.each([
  ["darwin", "disabled", "在“系统设置”中开启通知后，即可使用以下选项", "打开系统设置"],
  ["win32", "not-determined", "在 Windows 设置中开启通知，即可使用下方选项", "打开 Windows 设置"],
] as const)("puts the %s permission offer first within Desktop notifications", async (platform, status, description, action) => {
  native.platform = platform;
  native.permission.mockResolvedValue(status);
  render(<NotificationsTab />);
  const offer = await screen.findByRole("status");
  const group = screen.getByRole("heading", { name: "桌面通知" }).closest("section")!;
  expect(group.querySelector(".settings-card")!.firstElementChild).toBe(offer);
  expect(offer.textContent).toBe("通知已关闭" + description + action);
  expect(offer.nextElementSibling?.id).toBe("notifications-turn-completion-notifications");
  expect(screen.getByText("当对话串需要你批准时显示提醒")).toBeTruthy();
  expect(screen.getByText("当对话串中有人提问时显示提醒")).toBeTruthy();
  for (const toggle of screen.getAllByRole("switch")) expect(toggle).toHaveProperty("disabled", true);
  native.permission.mockResolvedValue("enabled");
  fireEvent.click(screen.getByRole("button", { name: action }));
  await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
  expect(native.openSettings).toHaveBeenCalledOnce();
  expect(native.permission).toHaveBeenCalledTimes(2);
  expect(native.update).not.toHaveBeenCalled();
});

it("does not let a slow refresh undo a newer permission decision after returning from Settings", async () => {
  render(<NotificationsTab />);
  const open = await screen.findByRole("button", { name: "打开系统设置" });
  let finish!: (status: "disabled") => void;
  native.permission.mockImplementationOnce(() => new Promise(done => { finish = done; }));
  fireEvent(window, new Event("focus"));
  native.permission.mockResolvedValue("enabled");
  fireEvent.click(open);
  await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
  await act(async () => { finish("disabled"); });
  expect(screen.queryByRole("status")).toBeNull();
  expect(screen.getByRole("switch", { name: "启用权限通知" })).toHaveProperty("disabled", false);
  expect(native.update).not.toHaveBeenCalled();
});

it("keeps a cached grant interactive while a window-focus refetch is pending", async () => {
  native.permission.mockResolvedValue("enabled");
  render(<NotificationsTab />);
  const toggle = screen.getByRole("switch", { name: "启用权限通知" });
  await waitFor(() => expect(toggle).toHaveProperty("disabled", false));
  let finish!: (status: "disabled") => void;
  native.permission.mockImplementationOnce(() => new Promise(done => { finish = done; }));
  fireEvent(window, new Event("focus"));
  expect(toggle).toHaveProperty("disabled", false);
  await act(async () => { finish("disabled"); });
  expect(toggle).toHaveProperty("disabled", true);
  expect(native.update).not.toHaveBeenCalled();
});
