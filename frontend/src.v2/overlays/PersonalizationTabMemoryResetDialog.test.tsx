/* @vitest-environment jsdom */
import { sidebarWidthHost } from "../../tests/support/sidebar-width-host";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  request: vi.fn(),
  toast: vi.fn(),
  list: vi.fn(),
  onChanged: vi.fn(),
}));

vi.mock("./ToastContainer", () => ({ pushToast: mocks.toast }));
vi.mock("../protocol/settings-host", () => ({
  currentSettingsHost: () => ({ id: "local", displayName: "Local", kind: "local" }),
  listSettingsHosts: mocks.list,
  settingsRequest: mocks.request,
}));
vi.mock("../desktop/runtime", async (load) => ({
  ...(await load<typeof import("../desktop/runtime")>()),
  desktop: () => ({ preferences: sidebarWidthHost, connections: { onChanged: mocks.onChanged } }),
}));

import { PersonalizationTab } from "./PersonalizationTab";
import { useAppStore } from "../stores";
import { useSettingsHostStore } from "../hooks/useSettingsHost";

const memory = () => ({
  feature_enabled: true,
  memories: { generate_memories: true, use_memories: true, disable_on_external_context: false },
  path: "/config/settings.json",
  feature_locked: false,
  locked_fields: [],
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  useSettingsHostStore.setState({
    selectedHostId: "local",
    hosts: [{ id: "local", displayName: "Local", kind: "local" }],
    error: "",
  });
  mocks.toast.mockReset();
  mocks.onChanged.mockReset().mockReturnValue(vi.fn());
  mocks.list.mockReset().mockResolvedValue([
    { id: "local", displayName: "Local", kind: "local" },
    { id: "ssh-lab", displayName: "Lab host", kind: "ssh" },
  ]);
  mocks.request.mockReset().mockImplementation(async (_host, action) =>
    action === "read-memory" ? memory() : {},
  );
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  useAppStore.setState({
    conversationId: null,
    conversations: [],
    workingDirectory: "C:/home",
    draft: "",
    settingsOpen: true,
  });
});

afterEach(() => {
  cleanup();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

it("keeps memory reset confirmation dialog open during pending and failure, supports in-place retry and cancel", async () => {
  const firstAttempt = deferred<Record<string, unknown>>();
  const secondAttempt = deferred<Record<string, unknown>>();
  let resetCalls = 0;

  mocks.request.mockImplementation(async (_host, action) => {
    if (action === "read-memory") return memory();
    if (action === "reset-memory") {
      resetCalls += 1;
      return resetCalls === 1 ? firstAttempt.promise : secondAttempt.promise;
    }
    return {};
  });

  render(<PersonalizationTab />);
  fireEvent.click(screen.getByRole("button", { name: /^选择记忆主机/ }));
  fireEvent.click(await screen.findByRole("option", { name: "Lab host" }));
  await screen.findByRole("switch", { name: "启用 MiniCode 记忆" });

  // Open confirmation dialog
  fireEvent.click(screen.getByRole("button", { name: "删除", exact: true }));
  const dialog = await screen.findByRole("dialog");
  expect(dialog.textContent).toContain("这会删除 Lab host 上的全部 MiniCode 记忆。");

  // Confirm -> stays open while pending and disables confirm/cancel buttons
  const confirmBtn = within(dialog).getByRole("button", { name: "删除", exact: true });
  const cancelBtn = within(dialog).getByRole("button", { name: "取消", exact: true });
  fireEvent.click(confirmBtn);

  await waitFor(() => expect(resetCalls).toBe(1));
  expect(screen.getByRole("dialog")).toBe(dialog);
  expect(confirmBtn).toHaveProperty("disabled", true);
  expect(cancelBtn).toHaveProperty("disabled", true);

  // Duplicate click while pending must not issue a second request
  fireEvent.click(confirmBtn);
  expect(resetCalls).toBe(1);

  // Backend fails (e.g., lock timeout / 503 / 500) -> dialog stays open with user-facing error
  firstAttempt.reject(new Error("Internal Server Error"));

  const alert = await within(dialog).findByRole("alert");
  expect(alert.textContent).toBe("无法删除 MiniCode 记忆");
  expect(screen.getByRole("dialog")).toBe(dialog);
  expect(confirmBtn).toHaveProperty("disabled", false);
  expect(cancelBtn).toHaveProperty("disabled", false);
  // Raw server error must not leak onto page outside the dialog
  expect(document.body.textContent).not.toContain("Internal Server Error");

  // Retry in place on the same dialog -> targets captured host and closes on success
  fireEvent.click(confirmBtn);
  await waitFor(() => expect(resetCalls).toBe(2));
  expect(mocks.request).toHaveBeenLastCalledWith("ssh-lab", "reset-memory", { confirmed: true });

  secondAttempt.resolve({});
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(mocks.toast).toHaveBeenCalledWith("MiniCode 记忆已删除", "success");
});

it("closes confirmation dialog on cancel without sending a reset request", async () => {
  render(<PersonalizationTab />);
  await screen.findByRole("switch", { name: "启用 MiniCode 记忆" });

  fireEvent.click(screen.getByRole("button", { name: "删除", exact: true }));
  const dialog = await screen.findByRole("dialog");
  fireEvent.click(within(dialog).getByRole("button", { name: "取消", exact: true }));

  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(mocks.request.mock.calls.some(([, action]) => action === "reset-memory")).toBe(false);
});

it("keeps text through Escape and Keep editing, then discards only the confirmed instruction draft", async () => {
  mocks.request.mockImplementation(async (_host, action) => action === "read-memory" ? memory()
    : { instructions: "original", path: "/fixture/AGENTS.md", exists: true });
  useAppStore.setState({ draft: "unsent chat" });
  render(<PersonalizationTab />);
  const edit = () => screen.getByRole("button", { name: "编辑 MiniCode 自定义指令" });
  fireEvent.click(edit());
  const editor = await screen.findByRole("textbox", { name: "自定义指令" });
  fireEvent.change(editor, { target: { value: "work in progress" } });
  const back = screen.getByRole("button", { name: "返回" });
  for (const action of ["Escape", "继续编辑", "放弃更改"]) {
    back.focus();
    fireEvent.click(back);
    const dialog = await screen.findByRole("dialog", { name: "放弃更改？" });
    expect(dialog.textContent).toContain("你有未保存的更改。如果现在退出，更改将会丢失。");
    const keep = within(dialog).getByRole("button", { name: "继续编辑" });
    expect(document.activeElement).toBe(keep);
    if (action === "Escape") fireEvent.keyDown(keep, { key: "Escape" });
    else fireEvent.click(within(dialog).getByRole("button", { name: action }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    if (action !== "放弃更改") {
      expect(editor).toHaveProperty("value", "work in progress");
      expect(document.activeElement).toBe(back);
    }
  }
  await waitFor(() => expect(document.activeElement).toBe(edit()));
  fireEvent.click(edit());
  expect(await screen.findByRole("textbox", { name: "自定义指令" })).toHaveProperty("value", "original");
  expect(mocks.request.mock.calls.some(([, action]) => action === "update-instructions")).toBe(false);
  expect(useAppStore.getState().draft).toBe("unsent chat");
});
