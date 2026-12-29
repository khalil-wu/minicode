/* @vitest-environment jsdom */
import { sidebarWidthHost } from "../../tests/support/sidebar-width-host";
import { useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConnectionsTab } from "./ConnectionsTab";
import type { RemoteDesktopConnection } from "../desktop/runtime";
import { hasActiveFocusTrap, useEscapeKey, useFocusTrap } from "../hooks/useFocusTrap";
import { LanguageProvider, translate } from "../i18n";
import { useAppStore } from "../stores";

const api = vi.hoisted(() => ({
  list: vi.fn(),
  discover: vi.fn(),
  save: vi.fn(),
  saveMany: vi.fn(),
  connect: vi.fn(),
  open: vi.fn(),
  remove: vi.fn(),
  disconnect: vi.fn(),
  logout: vi.fn(),
  authStatus: vi.fn(),
  validatePath: vi.fn(),
  onChanged: vi.fn(),
}));
const clipboard = vi.hoisted(() => ({ copyText: vi.fn(), pushToast: vi.fn() }));
vi.mock("../desktop/runtime", () => ({ desktop: () => ({ preferences: sidebarWidthHost, connections: api, platformInfo: { platform: "win32" } }) }));
vi.mock("../lib/clipboard", () => ({ copyText: clipboard.copyText }));
vi.mock("./ToastContainer", () => ({ pushToast: clipboard.pushToast }));

beforeEach(() => {
  vi.clearAllMocks();
  useAppStore.setState({ resolvedTheme: "light" });
  api.list.mockResolvedValue([{ id: "host-one", kind: "ssh", displayName: "Build server", sshHost: "user@build", status: "disconnected" }]);
  api.onChanged.mockReturnValue(() => {});
  api.discover.mockResolvedValue({ sshAliases: ["build"], wslDistributions: ["Ubuntu"] });
  api.save.mockImplementation(async connection => ({ ...connection, status: "disconnected" }));
  api.saveMany.mockImplementation(async connections => connections.map((connection: Record<string, unknown>) => ({ ...connection, status: "disconnected" })));
  api.connect.mockResolvedValue(undefined);
  api.open.mockResolvedValue(undefined);
  clipboard.copyText.mockResolvedValue(true);
});
afterEach(cleanup);

const deferred = <T,>() => {
  let resolve!: (value: T) => void, reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
};

const openLinkedHost = (name: string) => act(() => {
  window.dispatchEvent(new CustomEvent("settings:deep-link", { detail: { section: "connections", subpath: "ssh/add", params: { name } } }));
});

describe("remote host catalog and overlapping operations", () => {
  it.each(["success", "error"])("uses a full catalog event even if the initial list later returns %s", async outcome => {
    const request = deferred<unknown[]>();
    api.list.mockReturnValueOnce(request.promise);
    const view = render(<ConnectionsTab active />);
    const update = api.onChanged.mock.calls[0][0];
    const host = { id: "live", kind: "ssh", displayName: "Live server", sshHost: "live.invalid", status: "connected" };
    act(() => update([host]));
    expect(screen.queryByText("Live server")).toBeTruthy();
    await act(async () => {
      if (outcome === "success") request.resolve([]);
      else request.reject(new Error("Outdated catalog read"));
    });
    expect(screen.getByText("Live server")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    act(() => update([{ ...host, displayName: "Renamed" }]));
    expect(screen.getByText("Renamed")).toBeTruthy();
    view.rerender(<ConnectionsTab active={false} />);
    view.rerender(<ConnectionsTab active />);
    await screen.findByText("Build server");
    act(() => update([host]));
    expect(screen.queryByText("Live server")).toBeNull();
  });

  it.each(["saved", "rejected", "connect failed"])("keeps a newer SSH draft intact after an older request is %s", async outcome => {
    const old = deferred<unknown>(), current = deferred<unknown>();
    api.save.mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);
    if (outcome === "connect failed") api.connect.mockRejectedValueOnce(new Error("Unreachable"));
    render(<ConnectionsTab active />);
    await screen.findByText("Build server");
    openLinkedHost("first.invalid");
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    openLinkedHost("second.invalid");
    fireEvent.change(screen.getByLabelText("显示名称"), { target: { value: "Second draft" } });
    fireEvent.change(screen.getByLabelText("SSH 端口"), { target: { value: "2201" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(api.save).toHaveBeenCalledTimes(2);
    await act(async () => {
      if (outcome === "rejected") old.reject(new Error("old disk failure"));
      else old.resolve({ ...api.save.mock.calls[0][0], id: "actual-first" });
    });
    expect(api.connect.mock.calls).toEqual(outcome === "rejected" ? [] : [["actual-first"]]);
    expect((screen.queryByLabelText("显示名称") as HTMLInputElement | null)?.value).toBe("Second draft");
    expect((screen.getByLabelText("SSH 端口") as HTMLInputElement).value).toBe("2201");
    expect(screen.queryByRole("alert")).toBeNull();
    expect((screen.getByLabelText("主机名") as HTMLInputElement).disabled).toBe(true);
    await act(async () => current.reject(new Error("current disk failure")));
    expect(screen.getByRole("alert").textContent).toBe("无法保存远程连接");
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(api.save.mock.calls[2][0]).toEqual(api.save.mock.calls[1][0]);
    expect(api.connect).toHaveBeenLastCalledWith(api.save.mock.calls[1][0].id);
  });

  it.each(["success", "error"])("does not overlay a linked draft with a late SSH discovery %s", async outcome => {
    const old = deferred<unknown>();
    api.discover.mockReturnValueOnce(old.promise);
    render(<ConnectionsTab active />);
    await screen.findByText("Build server");
    fireEvent.click(screen.getByRole("button", { name: "添加" }));
    openLinkedHost("new.invalid");
    await act(async () => {
      if (outcome === "success") old.resolve({ sshAliases: ["old-server"], wslDistributions: [] });
      else old.reject(new Error("Expired discovery"));
    });
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect((screen.getByLabelText("显示名称") as HTMLInputElement).value).toBe("new.invalid");
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect((screen.getByRole("button", { name: "添加" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("keeps pending actions independent for different host IDs", async () => {
    const a = deferred<void>(), b = deferred<void>();
    api.list.mockResolvedValueOnce(["one", "two"].map(id => ({ id, kind: "ssh", displayName: id, sshHost: id + ".invalid", status: "disconnected" })));
    api.open.mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise);
    render(<ConnectionsTab active />);
    const buttons = await screen.findAllByRole("button", { name: "连接" }) as HTMLButtonElement[];
    fireEvent.click(buttons[0]); fireEvent.click(buttons[1]);
    expect(buttons.map(button => button.disabled)).toEqual([true, true]);
    await act(async () => a.resolve());
    expect(buttons.map(button => button.disabled)).toEqual([false, true]);
    await act(async () => b.resolve());
    expect(buttons.map(button => button.disabled)).toEqual([false, false]);
  });

  it("attributes a failed post-save connection to the affected alias, independently of completion order", async () => {
    const first = deferred<void>(), second = deferred<void>();
    api.discover.mockResolvedValueOnce({ sshAliases: ["beta", "alpha"], wslDistributions: [] });
    api.connect.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    render(<ConnectionsTab active />);
    await screen.findByText("Build server");
    fireEvent.click(screen.getByRole("button", { name: "添加" }));
    const dialog = within(await screen.findByRole("dialog"));
    fireEvent.click(dialog.getByRole("checkbox", { name: "选择 alpha" }));
    fireEvent.click(dialog.getByRole("checkbox", { name: "选择 beta" }));
    fireEvent.click(dialog.getByRole("button", { name: "添加" }));
    await waitFor(() => expect(api.connect).toHaveBeenCalledTimes(2));
    await act(async () => second.reject(new Error("unreachable")));
    expect(screen.getByRole("alert").textContent).toBe("已保存 beta，但无法通过 SSH 连接");
    await act(async () => first.resolve());
    expect(screen.getByRole("alert").textContent).toBe("已保存 beta，但无法通过 SSH 连接");
  });
});

describe("desktop remote connection controls", () => {
  it("offers the eight Source colors and keeps palette changes staged until manual Save", async () => {
    render(<ConnectionsTab active />);
    await screen.findByText("Build server");
    fireEvent.click(screen.getByRole("button", { name: "添加" }));
    fireEvent.click(await screen.findByRole("button", { name: "手动添加" }));
    fireEvent.click(screen.getByRole("button", { name: "更改连接颜色", exact: true }));
    const choices = within(screen.getByRole("group", { name: "连接颜色" })).getAllByRole("button");
    expect(choices.map(button => button.getAttribute("aria-label"))).toEqual([
      "将连接颜色重置为默认颜色", "使用红色", "使用橙色", "使用黄色", "使用绿色", "使用蓝色", "使用紫色", "使用粉色",
    ]);
    expect(choices.filter(button => button.getAttribute("aria-pressed") === "true")).toEqual([choices[0]]);
    expect(screen.getByRole("button", { name: "将连接颜色重置为默认颜色", exact: true }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "使用粉色", exact: true }));
    expect(screen.queryByRole("dialog", { name: "连接颜色" })).toBeNull();
    expect(api.save).not.toHaveBeenCalled(); expect(api.saveMany).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "取消", exact: true }));
    fireEvent.click(screen.getByRole("button", { name: "添加" }));
    fireEvent.click(await screen.findByRole("button", { name: "手动添加" }));
    fireEvent.click(screen.getByRole("button", { name: "更改连接颜色", exact: true }));
    expect(screen.getByRole("button", { name: "将连接颜色重置为默认颜色", exact: true }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "使用蓝色", exact: true }));
    fireEvent.change(screen.getByLabelText("显示名称"), { target: { value: "Blue server" } });
    fireEvent.change(screen.getByLabelText("主机名"), { target: { value: "alice@blue" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(api.save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ color: "blue", displayName: "Blue server", sshHost: "alice@blue" })));
    await waitFor(() => expect(api.connect).toHaveBeenCalledOnce());
  });

  it("keeps the SSH editor and its draft when Escape arrives before the first picker frame", async () => {
    render(<ConnectionsTab active />);
    await screen.findByText("Build server");
    fireEvent.click(screen.getByRole("button", { name: "添加" }));
    fireEvent.click(await screen.findByRole("button", { name: "手动添加" }));
    const input = screen.getByLabelText("显示名称") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "保留焦点" } });
    const trigger = screen.getByRole("button", { name: "更改连接颜色" });
    act(() => trigger.focus());
    fireEvent.click(trigger);
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "连接颜色" })).toBeNull();
    expect(screen.getByLabelText("显示名称")).toBe(input);
    expect(input.value).toBe("保留焦点");
    expect(document.activeElement).toBe(trigger);
  });

  it("loops the modal picker, restores its trigger and dismisses only the top layer", async () => {
    const view = render(<ConnectionsTab active />);
    await screen.findByText("Build server");
    fireEvent.click(screen.getByRole("button", { name: "添加" }));
    fireEvent.click(await screen.findByRole("button", { name: "手动添加" }));
    const trigger = screen.getByRole("button", { name: "更改连接颜色" });
    expect(trigger.getAttribute("aria-haspopup")).toBe("dialog");
    act(() => trigger.focus());
    fireEvent.click(trigger);
    const picker = screen.getByRole("dialog", { name: "连接颜色" });
    expect(trigger.getAttribute("aria-controls")).toBe(picker.id);
    const buttons = within(picker).getAllByRole("button");
    await waitFor(() => expect(document.activeElement).toBe(buttons[0]));
    fireEvent.keyDown(buttons[0], { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(buttons[7]);
    fireEvent.keyDown(buttons[7], { key: "Tab" });
    expect(document.activeElement).toBe(buttons[0]);
    fireEvent.keyDown(buttons[0], { key: "Escape", isComposing: true });
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    fireEvent.keyDown(buttons[0], { key: "Escape" });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(trigger);
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("button", { name: "使用蓝色" }));
    expect(document.activeElement).toBe(trigger);
    fireEvent.click(trigger);
    expect(screen.getByRole("button", { name: "使用蓝色" }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "将连接颜色重置为默认颜色" }));
    fireEvent.click(trigger);
    expect(screen.getByRole("button", { name: "将连接颜色重置为默认颜色" }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.mouseDown(screen.getByRole("dialog", { name: "连接颜色" }).parentElement!);
    expect(screen.queryByRole("dialog", { name: "连接颜色" })).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(screen.getByRole("dialog", { name: "添加 SSH 连接" })).toBeTruthy();
    fireEvent.click(trigger);
    view.rerender(<ConnectionsTab active={false} />);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(hasActiveFocusTrap()).toBe(false);
    expect(api.save).not.toHaveBeenCalled();
    expect(api.connect).not.toHaveBeenCalled();
  });

  it("previews the assigned host color and clears overrides without persisting the generated hex value", async () => {
    api.list.mockResolvedValueOnce([]);
    const view = render(<ConnectionsTab active />);
    fireEvent.click(await screen.findByRole("button", { name: "添加" }));
    fireEvent.click(await screen.findByRole("button", { name: "手动添加" }));
    const picker = screen.getByRole("button", { name: "更改连接颜色" });
    const trigger = picker.querySelector("svg");
    expect(trigger).toHaveProperty("style.color", "rgb(18, 189, 232)");
    fireEvent.click(picker);
    const reset = screen.getByRole("button", { name: "将连接颜色重置为默认颜色" });
    expect(reset.querySelector("span")).toHaveProperty("style.backgroundColor", "rgb(18, 189, 232)");
    fireEvent.click(screen.getByRole("button", { name: "使用黄色" }));
    expect(trigger).toHaveProperty("style.color", "rgb(255, 195, 0)");
    fireEvent.click(picker);
    fireEvent.click(screen.getByRole("button", { name: "将连接颜色重置为默认颜色" }));
    expect(trigger).toHaveProperty("style.color", "rgb(18, 189, 232)");
    fireEvent.change(screen.getByLabelText("显示名称"), { target: { value: "Assigned" } });
    fireEvent.change(screen.getByLabelText("主机名"), { target: { value: "example.invalid" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(api.save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ color: null })));
    const saved = api.save.mock.calls[0][0];
    act(() => api.onChanged.mock.calls[0][0]([saved]));
    expect(view.container.querySelector(".remote-connection-row > svg")).toHaveProperty("style.color", "rgb(18, 189, 232)");
  });

  it("displays a persisted color in the row and details, and changes only the alias color on Save", async () => {
    const connection = { id: "colored-alias", kind: "ssh", source: "discovered", alias: "prod", sshHost: "actual.internal", displayName: "Production", status: "disconnected", color: "purple" };
    api.list.mockResolvedValue([connection]);
    const { container } = render(<ConnectionsTab active />);
    await screen.findByText("Production");
    expect(container.querySelector(".remote-connection-row > svg")).toHaveProperty("style.color", "rgb(146, 79, 247)");
    fireEvent.click(screen.getByRole("button", { name: "Production的连接操作" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "详情" }));
    expect(screen.getByRole("dialog", { name: "Production" }).querySelector(".remote-connection-details-marker > svg")).toHaveProperty("style.color", "rgb(146, 79, 247)");
    fireEvent.click(screen.getByRole("button", { name: "编辑连接" }));
    fireEvent.click(screen.getByRole("button", { name: "更改连接颜色", exact: true }));
    expect(screen.getByRole("button", { name: "使用紫色", exact: true }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "使用绿色", exact: true }));
    expect(api.save).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(api.save).toHaveBeenCalledExactlyOnceWith({ ...connection, color: "green" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    act(() => api.onChanged.mock.calls[0][0]([{ ...connection, color: "green" }]));
    expect(container.querySelector(".remote-connection-row > svg")).toHaveProperty("style.color", "rgb(4, 184, 76)");
    act(() => useAppStore.setState({ resolvedTheme: "dark" }));
    expect(container.querySelector(".remote-connection-row > svg")).toHaveProperty("style.color", "rgb(64, 201, 119)");
  });

  it("sorts saved hosts by current display name for both SSH and WSL without reordering the producer catalog", async () => {
    const connections = [
      { id: "z-ssh", kind: "ssh" as const, displayName: "Zulu SSH", sshHost: "zulu", status: "disconnected" as const },
      { id: "a-ssh", kind: "ssh" as const, displayName: "Alpha SSH", sshHost: "alpha", status: "disconnected" as const },
      { id: "z-wsl", kind: "wsl" as const, displayName: "Zulu WSL", distribution: "Zulu", status: "disconnected" as const },
      { id: "a-wsl", kind: "wsl" as const, displayName: "Alpha WSL", distribution: "Alpha", status: "disconnected" as const },
    ];
    let changed!: (items: typeof connections) => void;
    api.list.mockResolvedValue(connections);
    api.discover.mockResolvedValue({ sshAliases: [], wslDistributions: ["Zulu", "Aardvark distro", "Alpha"] });
    api.onChanged.mockImplementationOnce(handler => { changed = handler; return () => {}; });
    const { container } = render(<ConnectionsTab active />);
    await screen.findByText("Zulu SSH");
    const names = () => screen.getAllByRole("button", { name: /的连接操作$/ }).map(button => button.getAttribute("aria-label"));
    expect(names()).toEqual(["Alpha SSH的连接操作", "Zulu SSH的连接操作"]);
    act(() => changed(connections.map(connection => connection.id === "z-ssh" ? { ...connection, displayName: "Aardvark SSH" } : connection)));
    expect(names()).toEqual(["Aardvark SSH的连接操作", "Alpha SSH的连接操作"]);
    fireEvent.click(screen.getByRole("button", { name: "WSL", exact: true }));
    await screen.findByText("Aardvark distro");
    expect(names()).toEqual(["Alpha WSL的连接操作", "Zulu WSL的连接操作"]);
    expect([...container.querySelectorAll(".remote-connection-row .settings-row-title")].map(row => row.textContent))
      .toEqual(["Aardvark distro", "Alpha WSL", "Zulu WSL"]);
    const discovered = screen.getByText("Aardvark distro").closest(".remote-connection-row") as HTMLElement;
    fireEvent.click(within(discovered).getByRole("button", { name: "连接", exact: true }));
    await waitFor(() => expect(api.open).toHaveBeenCalledOnce());
    expect(api.save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: "wsl", distribution: "Aardvark distro" }));
    expect(api.open).toHaveBeenCalledExactlyOnceWith(api.save.mock.calls[0][0].id);
    fireEvent.click(screen.getByRole("button", { name: "SSH", exact: true }));
    expect(screen.queryByText("Aardvark distro")).toBeNull();
    expect(names()).toEqual(["Aardvark SSH的连接操作", "Alpha SSH的连接操作"]);
    expect(connections.map(connection => connection.displayName)).toEqual(["Zulu SSH", "Alpha SSH", "Zulu WSL", "Alpha WSL"]);
  });

  it("keeps discovered WSL rows out of an empty SSH tab after switching connection types", async () => {
    api.list.mockResolvedValue([{ id: "saved-wsl", kind: "wsl", displayName: "Saved WSL", distribution: "Ubuntu", status: "disconnected" }]);
    api.discover.mockResolvedValue({ sshAliases: [], wslDistributions: ["Ubuntu", "Discovered WSL"] });
    render(<ConnectionsTab active />);
    await screen.findByText("通过 SSH 连接到远程设备");
    fireEvent.click(screen.getByRole("button", { name: "WSL", exact: true }));
    await screen.findByText("Discovered WSL");
    fireEvent.click(screen.getByRole("button", { name: "SSH", exact: true }));
    expect(screen.getByText("通过 SSH 连接到远程设备")).toBeTruthy();
    expect(screen.queryByText("Saved WSL")).toBeNull();
    expect(screen.queryByText("Discovered WSL")).toBeNull();
  });

  it("opens the selected real host without projecting a connection before the producer confirms it", async () => {
    let finish!: () => void;
    api.open.mockReturnValue(new Promise<void>(resolve => { finish = resolve; }));
    render(<ConnectionsTab active />);
    expect(await screen.findByText("Build server")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "连接" }));
    expect(api.open).toHaveBeenCalledExactlyOnceWith("host-one");
    expect(screen.getByText("未连接")).toBeTruthy();
    expect(screen.queryByText("已连接")).toBeNull();
    finish();
    await waitFor(() => expect((screen.getByRole("button", { name: "连接" }) as HTMLButtonElement).disabled).toBe(false));
  });

  it("retains the complete SSH draft when saving the configuration fails", async () => {
    api.save.mockRejectedValue(new Error("Configuration cannot be written"));
    render(<ConnectionsTab active />);
    await screen.findByText("Build server");
    fireEvent.click(screen.getByRole("button", { name: "添加" }));
    fireEvent.click(await screen.findByRole("button", { name: "手动添加" }));
    fireEvent.change(screen.getByLabelText("显示名称"), { target: { value: "My server" } });
    fireEvent.change(screen.getByLabelText("主机名"), { target: { value: "alice@server" } });
    fireEvent.change(screen.getByLabelText("SSH 端口"), { target: { value: "2222" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(api.save).toHaveBeenCalled());
    expect(api.save).toHaveBeenCalledWith(expect.objectContaining({ source: "manual", sshHost: "alice@server", sshPort: 2222 }));
    expect(api.connect).not.toHaveBeenCalled();
    await waitFor(() => expect((screen.getByLabelText("主机名") as HTMLInputElement).value).toBe("alice@server"));
    expect((screen.getByLabelText("显示名称") as HTMLInputElement).value).toBe("My server");
    expect((screen.getByLabelText("SSH 端口") as HTMLInputElement).value).toBe("2222");
    await waitFor(() => expect(screen.getByRole("dialog", { name: "添加 SSH 连接" }).textContent).toContain("无法保存远程连接"));
    expect(screen.getByRole("dialog", { name: "添加 SSH 连接" }).textContent).not.toContain("Configuration cannot be written");
  });

  it("opens discovery only after success, sorts aliases and excludes already saved alias identities", async () => {
    let discover!: (value: { sshAliases: string[]; wslDistributions: string[] }) => void;
    api.list.mockResolvedValue([{ id: "saved", kind: "ssh", source: "discovered", alias: "saved-alias", sshHost: "saved-alias", displayName: "Existing", status: "disconnected" }]);
    api.discover.mockReturnValue(new Promise(resolve => { discover = resolve; }));
    render(<ConnectionsTab active />);
    await screen.findByText("Existing");
    fireEvent.click(screen.getByRole("button", { name: "添加" }));
    expect(api.discover).toHaveBeenCalledExactlyOnceWith("ssh");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect((screen.getByRole("button", { name: "添加" }) as HTMLButtonElement).disabled).toBe(true);
    discover({ sshAliases: ["zulu", "saved-alias", "alpha"], wslDistributions: [] });
    const dialog = await screen.findByRole("dialog", { name: "添加 SSH 连接" });
    expect(within(dialog).getAllByRole("checkbox").map(input => input.getAttribute("aria-label"))).toEqual(["选择 alpha", "选择 zulu"]);
    expect((within(dialog).getByRole("button", { name: "添加" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("shows the real initial discovery error without opening an editor or an empty discovery dialog", async () => {
    api.discover.mockRejectedValue(new Error("SSH configuration cannot be read"));
    render(<ConnectionsTab active />);
    await screen.findByText("Build server");
    fireEvent.click(screen.getByRole("button", { name: "添加" }));
    expect((await screen.findByRole("alert")).textContent).toBe("SSH configuration cannot be read");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(api.save).not.toHaveBeenCalled();
    expect(api.saveMany).not.toHaveBeenCalled();
  });

  it("focuses the first alias, toggles its row once and ignores Enter on the checkbox", async () => {
    render(<ConnectionsTab active />);
    await screen.findByText("Build server");
    fireEvent.click(screen.getByRole("button", { name: "添加" }));
    const dialog = await screen.findByRole("dialog", { name: "添加 SSH 连接" });
    const control = within(dialog).getByRole("checkbox", { name: "选择 build" });
    const add = within(dialog).getByRole("button", { name: "添加" }) as HTMLButtonElement;
    await waitFor(() => expect(document.activeElement).toBe(control));
    expect(control.getAttribute("aria-checked")).toBe("false");
    expect(add.disabled).toBe(true);
    fireEvent.click(within(dialog).getByText("build"));
    expect(control.getAttribute("aria-checked")).toBe("true");
    expect(add.disabled).toBe(false);
    expect(fireEvent.keyDown(control, { key: "Enter" })).toBe(false);
    expect(control.getAttribute("aria-checked")).toBe("true");
    expect(api.saveMany).not.toHaveBeenCalled();
    fireEvent.click(control);
    expect(control.getAttribute("aria-checked")).toBe("false");
    expect(add.disabled).toBe(true);
  });

  it("starts on Refresh for an empty list and keeps focus in the dialog while discovering", async () => {
    const refresh = deferred<{ sshAliases: string[]; wslDistributions: string[] }>();
    api.discover.mockResolvedValueOnce({ sshAliases: [], wslDistributions: [] }).mockReturnValueOnce(refresh.promise);
    render(<ConnectionsTab active />);
    await screen.findByText("Build server");
    fireEvent.click(screen.getByRole("button", { name: "添加" }));
    const dialog = await screen.findByRole("dialog", { name: "添加 SSH 连接" });
    const button = within(dialog).getByRole("button", { name: "刷新" }) as HTMLButtonElement;
    await waitFor(() => expect(document.activeElement).toBe(button));
    fireEvent.click(button);
    expect(button.disabled).toBe(true);
    expect(button.getAttribute("aria-busy")).toBe("true");
    expect(document.activeElement).toBe(dialog);
    refresh.resolve({ sshAliases: ["work"], wslDistributions: [] });
    await within(dialog).findByRole("checkbox", { name: "选择 work" });
    expect(button.disabled).toBe(false);
    expect(document.activeElement).toBe(dialog);
  });

  it("refreshes without clearing checked aliases and never saves a staged alias that is no longer available", async () => {
    api.discover.mockResolvedValueOnce({ sshAliases: ["build", "old"], wslDistributions: [] })
      .mockResolvedValueOnce({ sshAliases: ["new", "old"], wslDistributions: [] });
    render(<ConnectionsTab active />);
    await screen.findByText("Build server");
    fireEvent.click(screen.getByRole("button", { name: "添加" }));
    const dialog = await screen.findByRole("dialog", { name: "添加 SSH 连接" });
    fireEvent.click(within(dialog).getByRole("checkbox", { name: "选择 build" }));
    fireEvent.click(within(dialog).getByRole("checkbox", { name: "选择 old" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "刷新" }));
    await within(dialog).findByRole("checkbox", { name: "选择 new" });
    expect(api.discover.mock.calls).toEqual([["ssh"], ["ssh"]]);
    expect(within(dialog).getByRole("checkbox", { name: "选择 old" }).getAttribute("aria-checked")).toBe("true");
    expect(within(dialog).queryByRole("checkbox", { name: "选择 build" })).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "添加" }));
    await waitFor(() => expect(api.connect).toHaveBeenCalledOnce());
    expect(api.saveMany).toHaveBeenCalledExactlyOnceWith([expect.objectContaining({ alias: "old", source: "discovered", sshHost: "old" })]);
  });

  it("retains selected aliases and the real error when refreshing fails", async () => {
    api.discover.mockResolvedValueOnce({ sshAliases: ["build"], wslDistributions: [] }).mockRejectedValueOnce(new Error("Include file is unavailable"));
    render(<ConnectionsTab active />);
    await screen.findByText("Build server");
    fireEvent.click(screen.getByRole("button", { name: "添加" }));
    const dialog = await screen.findByRole("dialog", { name: "添加 SSH 连接" });
    fireEvent.click(within(dialog).getByRole("checkbox", { name: "选择 build" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "刷新" }));
    expect((await within(dialog).findByRole("alert")).textContent).toBe("Include file is unavailable");
    expect(within(dialog).getByRole("checkbox", { name: "选择 build" }).getAttribute("aria-checked")).toBe("true");
  });

  it("keeps a pending save disabled when an overlapping refresh finishes", async () => {
    let finishRefresh!: (value: { sshAliases: string[]; wslDistributions: string[] }) => void;
    let finishSave!: (value: unknown) => void;
    api.discover.mockResolvedValueOnce({ sshAliases: ["build"], wslDistributions: [] })
      .mockReturnValueOnce(new Promise(resolve => { finishRefresh = resolve; }));
    api.saveMany.mockReturnValue(new Promise(resolve => { finishSave = resolve; }));
    render(<ConnectionsTab active />);
    await screen.findByText("Build server");
    fireEvent.click(screen.getByRole("button", { name: "添加" }));
    const dialog = await screen.findByRole("dialog", { name: "添加 SSH 连接" });
    fireEvent.click(within(dialog).getByRole("checkbox", { name: "选择 build" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "刷新" }));
    const add = within(dialog).getByRole("button", { name: "添加" }) as HTMLButtonElement;
    expect(add.disabled).toBe(false);
    fireEvent.click(add);
    finishRefresh({ sshAliases: ["build", "new"], wslDistributions: [] });
    await within(dialog).findByRole("checkbox", { name: "选择 new" });
    expect(add.disabled).toBe(true);
    expect((within(dialog).getByRole("checkbox", { name: "选择 build" }) as HTMLButtonElement).disabled).toBe(true);
    expect(api.connect).not.toHaveBeenCalled();
    finishSave([{ id: "saved-build", kind: "ssh", source: "discovered", alias: "build", sshHost: "build", displayName: "build" }]);
    await waitFor(() => expect(api.connect).toHaveBeenCalledExactlyOnceWith("saved-build"));
  });

  it("atomically saves selected discovered aliases before connecting each returned real identity", async () => {
    api.discover.mockResolvedValue({ sshAliases: ["zulu", "alpha"], wslDistributions: [] });
    let finish!: (value: unknown) => void;
    api.saveMany.mockReturnValue(new Promise(resolve => { finish = resolve; }));
    render(<ConnectionsTab active />);
    await screen.findByText("Build server");
    fireEvent.click(screen.getByRole("button", { name: "添加" }));
    const dialog = await screen.findByRole("dialog", { name: "添加 SSH 连接" });
    fireEvent.click(within(dialog).getByRole("checkbox", { name: "选择 alpha" }));
    fireEvent.click(within(dialog).getByRole("checkbox", { name: "选择 zulu" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "添加" }));
    expect(api.saveMany).toHaveBeenCalledOnce();
    expect(api.save).not.toHaveBeenCalled();
    expect(api.connect).not.toHaveBeenCalled();
    finish([{ id: "actual-alpha", displayName: "alpha", kind: "ssh", source: "discovered", alias: "alpha", sshHost: "actual-alpha.internal" },
      { id: "actual-zulu", displayName: "zulu", kind: "ssh", source: "discovered", alias: "zulu", sshHost: "actual-zulu.internal" }]);
    await waitFor(() => expect(api.connect.mock.calls).toEqual([["actual-alpha"], ["actual-zulu"]]));
    expect(api.open).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByText("已连接")).toBeNull();
    expect(api.saveMany.mock.calls[0][0].map((connection: Record<string, unknown>) => ({ source: connection.source, alias: connection.alias, sshHost: connection.sshHost, sshPort: connection.sshPort, identity: connection.identity }))).toEqual([
      { source: "discovered", alias: "alpha", sshHost: "alpha", sshPort: null, identity: null },
      { source: "discovered", alias: "zulu", sshHost: "zulu", sshPort: null, identity: null },
    ]);
  });

  it("connects only batch results that remain available after Source catalog resolution", async () => {
    api.discover.mockResolvedValue({ sshAliases: ["available", "filtered"], wslDistributions: [] });
    api.saveMany.mockResolvedValue([{ id: "resolved-available", kind: "ssh", source: "discovered", alias: "available", sshHost: "actual.internal", displayName: "available" }]);
    render(<ConnectionsTab active />);
    await screen.findByText("Build server");
    fireEvent.click(screen.getByRole("button", { name: "添加" }));
    const dialog = await screen.findByRole("dialog", { name: "添加 SSH 连接" });
    fireEvent.click(within(dialog).getByRole("checkbox", { name: "选择 available" }));
    fireEvent.click(within(dialog).getByRole("checkbox", { name: "选择 filtered" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "添加" }));
    await waitFor(() => expect(api.connect).toHaveBeenCalledExactlyOnceWith("resolved-available"));
    expect(api.saveMany.mock.calls[0][0]).toHaveLength(2);
    expect(api.save).not.toHaveBeenCalled();
  });

  it("does not create a connection when every saved alias is filtered from the catalog", async () => {
    api.saveMany.mockResolvedValue([]);
    render(<ConnectionsTab active />);
    await screen.findByText("Build server");
    fireEvent.click(screen.getByRole("button", { name: "添加" }));
    const dialog = await screen.findByRole("dialog", { name: "添加 SSH 连接" });
    fireEvent.click(within(dialog).getByRole("checkbox", { name: "选择 build" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "添加" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(api.saveMany).toHaveBeenCalledOnce();
    expect(api.connect).not.toHaveBeenCalled();
    expect(screen.queryByText("已连接")).toBeNull();
  });

  it("keeps failed discovered saves selected and does not start a fabricated connection", async () => {
    api.saveMany.mockRejectedValue(new Error("Cannot save SSH connection"));
    render(<ConnectionsTab active />);
    await screen.findByText("Build server");
    fireEvent.click(screen.getByRole("button", { name: "添加" }));
    const dialog = await screen.findByRole("dialog", { name: "添加 SSH 连接" });
    fireEvent.click(within(dialog).getByRole("checkbox", { name: "选择 build" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "添加" }));
    expect((await within(dialog).findByRole("alert")).textContent).toBe("无法保存远程连接");
    expect(within(dialog).getByRole("checkbox", { name: "选择 build" }).getAttribute("aria-checked")).toBe("true");
    expect(api.connect).not.toHaveBeenCalled();
    expect(api.save).not.toHaveBeenCalled();
    expect(screen.queryByText("已连接")).toBeNull();
  });

  it("does not connect a manual save that is filtered from the resolved catalog", async () => {
    api.save.mockResolvedValue(null);
    render(<ConnectionsTab active />);
    await screen.findByText("Build server");
    fireEvent.click(screen.getByRole("button", { name: "添加" }));
    fireEvent.click(await screen.findByRole("button", { name: "手动添加" }));
    fireEvent.change(screen.getByLabelText("显示名称"), { target: { value: "Filtered host" } });
    fireEvent.change(screen.getByLabelText("主机名"), { target: { value: "git@github.com" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(api.save).toHaveBeenCalledOnce();
    expect(api.connect).not.toHaveBeenCalled();
  });

  it("offers manual entry from the empty discovery state and connects only the saved identity", async () => {
    api.discover.mockResolvedValue({ sshAliases: [], wslDistributions: [] });
    api.save.mockResolvedValue({ id: "actual-manual", kind: "ssh", displayName: "Manual host", source: "manual", sshHost: "alice@manual" });
    render(<ConnectionsTab active />);
    await screen.findByText("Build server");
    fireEvent.click(screen.getByRole("button", { name: "添加" }));
    const dialog = await screen.findByRole("dialog", { name: "添加 SSH 连接" });
    expect(within(dialog).getByText("未发现 SSH 连接")).toBeTruthy();
    expect((within(dialog).getByRole("button", { name: "添加" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(dialog).getByRole("button", { name: "手动添加" }));
    fireEvent.change(screen.getByLabelText("显示名称"), { target: { value: "Manual host" } });
    fireEvent.change(screen.getByLabelText("主机名"), { target: { value: "alice@manual" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(api.connect).toHaveBeenCalledExactlyOnceWith("actual-manual"));
    expect(api.save).toHaveBeenCalledWith(expect.objectContaining({ source: "manual", sshHost: "alice@manual" }));
  });

  it("starts each successful Add discovery with an empty selection", async () => {
    render(<ConnectionsTab active />);
    await screen.findByText("Build server");
    fireEvent.click(screen.getByRole("button", { name: "添加" }));
    const dialog = await screen.findByRole("dialog", { name: "添加 SSH 连接" });
    fireEvent.click(within(dialog).getByRole("checkbox", { name: "选择 build" }));
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "添加" }));
    const reopened = await screen.findByRole("dialog", { name: "添加 SSH 连接" });
    expect(within(reopened).getByRole("checkbox", { name: "选择 build" }).getAttribute("aria-checked")).toBe("false");
  });

  it("edits discovered display names without converting or rewriting alias provenance", async () => {
    api.list.mockResolvedValue([{ id: "alias-owner", kind: "ssh", source: "discovered", alias: "prod", sshHost: "alice@prod.internal", sshPort: 2222, identity: "/keys/prod", displayName: "Production", status: "disconnected" }]);
    render(<ConnectionsTab active />);
    await screen.findByText("Production");
    fireEvent.click(screen.getByRole("button", { name: "Production的连接操作" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "详情" }));
    fireEvent.click(screen.getByRole("button", { name: "编辑连接" }));
    expect((screen.getByLabelText("别名") as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByLabelText("别名") as HTMLInputElement).value).toBe("prod");
    expect(screen.queryByLabelText("SSH 端口")).toBeNull();
    expect(screen.queryByRole("group")).toBeNull();
    fireEvent.change(screen.getByLabelText("显示名称"), { target: { value: "Production renamed" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(api.save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: "alias-owner", source: "discovered", alias: "prod", sshHost: "alice@prod.internal", sshPort: 2222, identity: "/keys/prod", displayName: "Production renamed" }));
    expect(api.connect).not.toHaveBeenCalled();
  });

  it("keeps existing manual connection identity, port and authentication on an ordinary edit", async () => {
    api.list.mockResolvedValue([{ id: "legacy-owner", kind: "ssh", sshHost: "alice@legacy", sshPort: 2222, identity: "/keys/legacy", displayName: "Legacy", status: "disconnected" }]);
    render(<ConnectionsTab active />);
    await screen.findByText("Legacy");
    fireEvent.click(screen.getByRole("button", { name: "Legacy的连接操作" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "详情" }));
    fireEvent.click(screen.getByRole("button", { name: "编辑连接" }));
    fireEvent.change(screen.getByLabelText("显示名称"), { target: { value: "Legacy renamed" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(api.save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: "legacy-owner", source: "manual", sshHost: "alice@legacy", sshPort: 2222, identity: "/keys/legacy", displayName: "Legacy renamed" }));
    expect(api.connect).not.toHaveBeenCalled();
  });

  it("shows resolved SSH details only from the menu and copies the actual field value", async () => {
    api.list.mockResolvedValue([{ id: "alias-owner", kind: "ssh", source: "discovered", alias: "prod", sshHost: "alice@prod.internal", sshPort: 2222, identity: "/keys/prod", appServerVersion: "0.2.0", displayName: "Production", status: "connected" }]);
    render(<ConnectionsTab active />);
    await screen.findByText("Production");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByText("/keys/prod")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Production的连接操作" }));
    expect(screen.queryByRole("menuitem", { name: "编辑连接" })).toBeNull();
    fireEvent.click(await screen.findByRole("menuitem", { name: "详情" }));
    const dialog = screen.getByRole("dialog", { name: "Production" });
    expect(within(dialog).getByText("prod")).toBeTruthy();
    expect(within(dialog).getByText("alice@prod.internal")).toBeTruthy();
    expect(within(dialog).getByText("2222")).toBeTruthy();
    expect(within(dialog).getByText("/keys/prod")).toBeTruthy();
    expect(within(dialog).getByText("0.2.0")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "复制 主机" }));
    await waitFor(() => expect(clipboard.copyText).toHaveBeenCalledExactlyOnceWith("alice@prod.internal", "主机"));
    await waitFor(() => expect(clipboard.pushToast).toHaveBeenCalledWith("已复制到剪贴板", "info"));
    fireEvent.click(within(dialog).getByRole("button", { name: "关闭" }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("keeps absent details neutral and omits stale disconnected versions and manual aliases", async () => {
    api.list.mockResolvedValue([{ id: "manual-owner", kind: "ssh", source: "manual", sshHost: "alice@manual", sshPort: null, identity: null, appServerVersion: "stale-version", displayName: "Manual", status: "disconnected" }]);
    render(<ConnectionsTab active />);
    await screen.findByText("Manual");
    fireEvent.click(screen.getByRole("button", { name: "Manual的连接操作" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "详情" }));
    const dialog = screen.getByRole("dialog", { name: "Manual" });
    expect(within(dialog).getAllByText("—")).toHaveLength(2);
    expect(within(dialog).queryByRole("button", { name: "复制 端口" })).toBeNull();
    expect(within(dialog).queryByRole("button", { name: "复制 身份" })).toBeNull();
    expect(within(dialog).queryByText("别名")).toBeNull();
    expect(within(dialog).queryByText("版本")).toBeNull();
    expect(within(dialog).queryByText("stale-version")).toBeNull();
  });

  it.each(["success", "error"])("invalidates an outstanding path check on edit and ignores late %s", async outcome => {
    const older = deferred<{ valid: boolean; normalizedPath: string }>();
    const newer = deferred<{ valid: boolean; normalizedPath: string }>();
    api.validatePath.mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);
    render(<ConnectionsTab active />);
    fireEvent.click(await screen.findByRole("button", { name: "Build server的连接操作" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "详情" }));
    const detail = within(screen.getByRole("dialog", { name: "Build server" }));
    const input = detail.getByLabelText("远程项目路径校验");
    const check = detail.getByRole("button", { name: "校验路径" }) as HTMLButtonElement;
    fireEvent.change(input, { target: { value: "/before" } });
    fireEvent.click(check);
    expect(check.disabled).toBe(true);
    fireEvent.change(input, { target: { value: "/after" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(api.validatePath.mock.calls).toEqual([["host-one", "/before"], ["host-one", "/after"]]);
    await act(async () => {
      if (outcome === "success") older.resolve({ valid: true, normalizedPath: "/before" });
      else older.reject(new Error("Old path error"));
    });
    expect(check.disabled).toBe(true);
    expect(detail.queryByRole("status")).toBeNull();
    expect(detail.queryByRole("alert")).toBeNull();
    await act(async () => newer.resolve({ valid: true, normalizedPath: "/after" }));
    expect(check.disabled).toBe(false);
    expect(detail.getByRole("status").textContent).toContain("/after");
  });

  it("keeps path input but drops stale validation on a live connection transition", async () => {
    const host = { id: "path-owner", kind: "ssh", displayName: "Remote", sshHost: "box", status: "connected" };
    api.list.mockResolvedValueOnce([host]);
    const pending = deferred<{ valid: boolean }>();
    api.validatePath.mockReturnValueOnce(pending.promise).mockResolvedValueOnce({ valid: false, code: "connect_first" });
    render(<ConnectionsTab active />);
    fireEvent.click(await screen.findByRole("button", { name: "Remote的连接操作" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "详情" }));
    const update = api.onChanged.mock.calls[0][0];
    const detail = within(screen.getByRole("dialog", { name: "Remote" }));
    const input = detail.getByLabelText("远程项目路径校验") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "~/workspace" } });
    fireEvent.keyDown(input, { key: "Enter" });
    act(() => update([{ ...host, status: "disconnected" }]));
    await act(async () => pending.resolve({ valid: true }));
    expect(input.value).toBe("~/workspace");
    expect(detail.queryByRole("status")).toBeNull();
    fireEvent.keyDown(input, { key: "Enter" });
    expect((await detail.findByRole("alert")).textContent).toContain("请先连接");
    act(() => update([host]));
    expect(detail.queryByRole("alert")).toBeNull();
    expect(input.value).toBe("~/workspace");
  });

  it("updates an open details dialog from real producer status and version events", async () => {
    const connection = { id: "live-owner", kind: "ssh", source: "manual", sshHost: "alice@live", displayName: "Live", status: "disconnected" };
    api.list.mockResolvedValue([connection]);
    render(<ConnectionsTab active />);
    await screen.findByText("Live");
    fireEvent.click(screen.getByRole("button", { name: "Live的连接操作" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "详情" }));
    const dialog = screen.getByRole("dialog", { name: "Live" });
    expect(within(dialog).queryByText("版本")).toBeNull();
    act(() => api.onChanged.mock.calls[0][0]([{ ...connection, status: "connected", appServerVersion: "0.2.1" }]));
    expect(within(dialog).getByText("0.2.1")).toBeTruthy();
    act(() => api.onChanged.mock.calls[0][0]([{ ...connection, status: "disconnected", appServerVersion: "0.2.1" }]));
    expect(within(dialog).queryByText("版本")).toBeNull();
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("shows WSL distribution and only the actual connected app-server version", async () => {
    api.list.mockResolvedValue([{ id: "wsl-owner", kind: "wsl", distribution: "Ubuntu", displayName: "Work Linux", status: "connected", appServerVersion: "0.2.0" }]);
    render(<ConnectionsTab active />);
    fireEvent.click(screen.getByRole("button", { name: "WSL" }));
    await screen.findByText("Work Linux");
    fireEvent.click(screen.getByRole("button", { name: "Work Linux的连接操作" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "详情" }));
    const dialog = screen.getByRole("dialog", { name: "Work Linux" });
    expect(within(dialog).getByText("发行版")).toBeTruthy();
    expect(within(dialog).getByText("Ubuntu")).toBeTruthy();
    expect(within(dialog).getByText("0.2.0")).toBeTruthy();
    expect(within(dialog).queryByText("主机")).toBeNull();
    expect(within(dialog).queryByRole("button", { name: "编辑连接" })).toBeNull();
  });

  it("opens edit from the details header while a connection is connected", async () => {
    api.list.mockResolvedValue([{ id: "connected-owner", kind: "ssh", source: "discovered", alias: "prod", sshHost: "actual.internal", displayName: "Connected", status: "connected", appServerVersion: "0.2.0" }]);
    render(<ConnectionsTab active />);
    await screen.findByText("Connected");
    fireEvent.click(screen.getByRole("button", { name: "Connected的连接操作" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "详情" }));
    const edit = screen.getByRole("button", { name: "编辑连接" }) as HTMLButtonElement;
    expect(edit.disabled).toBe(false);
    fireEvent.click(edit);
    expect(screen.queryByRole("dialog", { name: "Connected" })).toBeNull();
    expect(screen.getByRole("dialog", { name: "编辑连接" })).toBeTruthy();
    expect((screen.getByLabelText("别名") as HTMLInputElement).value).toBe("prod");
  });

  it("disables the details edit action only while an actual operation is pending", async () => {
    let finish!: () => void;
    api.open.mockReturnValue(new Promise<void>(resolve => { finish = resolve; }));
    render(<ConnectionsTab active />);
    await screen.findByText("Build server");
    fireEvent.click(screen.getByRole("button", { name: "连接" }));
    fireEvent.click(screen.getByRole("button", { name: "Build server的连接操作" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "详情" }));
    const edit = screen.getByRole("button", { name: "编辑连接" }) as HTMLButtonElement;
    expect(edit.disabled).toBe(true);
    finish();
    await waitFor(() => expect(edit.disabled).toBe(false));
  });

  it("discovers WSL on selection, saves the selected distro and opens its returned host identity", async () => {
    api.save.mockResolvedValue({ id: "actual-wsl-owner", displayName: "Ubuntu", distribution: "Ubuntu", kind: "wsl" });
    render(<ConnectionsTab active />);
    await screen.findByText("Build server");
    expect(api.discover).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "WSL" }));
    await screen.findByText("Ubuntu");
    expect(api.discover).toHaveBeenCalledExactlyOnceWith("wsl");
    fireEvent.click(screen.getByRole("button", { name: "连接" }));
    await waitFor(() => expect(api.open).toHaveBeenCalledExactlyOnceWith("actual-wsl-owner"));
    expect(api.save).toHaveBeenCalledWith(expect.objectContaining({ kind: "wsl", distribution: "Ubuntu" }));
  });

  it("does not read connections while its visited settings page is hidden", () => {
    render(<ConnectionsTab active={false} />);
    expect(api.list).not.toHaveBeenCalled();
    expect(api.onChanged).not.toHaveBeenCalled();
  });

  it("suppresses late SSH discovery dialogs while hidden, blocks stale discovery errors, and preserves editor drafts across tab hides", async () => {
    let resolveStale!: (value: { sshAliases: string[]; wslDistributions: string[] }) => void;
    let rejectStale!: (reason: Error) => void;
    api.discover
      .mockImplementationOnce(() => new Promise((resolve) => { resolveStale = resolve; }))
      .mockImplementationOnce(() => new Promise((_, reject) => { rejectStale = reject; }))
      .mockResolvedValueOnce({ sshAliases: ["fresh-box"], wslDistributions: [] });

    const view = render(<ConnectionsTab active />);
    await screen.findByText("Build server");

    // Start slow SSH discovery, leave tab before response arrives
    fireEvent.click(screen.getByRole("button", { name: "添加" }));
    view.rerender(<ConnectionsTab active={false} />);
    await act(async () => { resolveStale({ sshAliases: ["late-host"], wslDistributions: [] }); });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(hasActiveFocusTrap()).toBe(false);

    // Return to tab: must stay closed, Add button usable, and next discovery rejection after leaving is ignored
    view.rerender(<ConnectionsTab active />);
    expect(screen.queryByRole("dialog")).toBeNull();
    const addBtn = screen.getByRole("button", { name: "添加" }) as HTMLButtonElement;
    expect(addBtn.disabled).toBe(false);
    fireEvent.click(addBtn);
    view.rerender(<ConnectionsTab active={false} />);
    view.rerender(<ConnectionsTab active />);
    fireEvent.click(screen.getByRole("button", { name: "添加" }));
    expect(await screen.findByRole("dialog", { name: "添加 SSH 连接" })).toBeTruthy();
    expect(screen.getByText("fresh-box")).toBeTruthy();
    await act(async () => { rejectStale(new Error("stale SSH error")); });
    expect(screen.queryByText("stale SSH error")).toBeNull();

    // Switch to manual editor, type draft, hide tab, and return: portal/trap release while hidden and draft persists on return
    fireEvent.click(screen.getByRole("button", { name: "手动添加" }));
    fireEvent.change(screen.getByLabelText("显示名称"), { target: { value: "Unsaved Host" } });
    expect(hasActiveFocusTrap()).toBe(true);
    view.rerender(<ConnectionsTab active={false} />);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(hasActiveFocusTrap()).toBe(false);

    view.rerender(<ConnectionsTab active />);
    const reopened = await screen.findByRole("dialog", { name: "添加 SSH 连接" });
    expect((within(reopened).getByLabelText("显示名称") as HTMLInputElement).value).toBe("Unsaved Host");
    expect(hasActiveFocusTrap()).toBe(true);
  });

  it("ignores IME composing Escape in add and edit ConnectionEditor dialogs, handles nested color menu Escape first, and leaves underlying settings open", async () => {
    const onSettingsClose = vi.fn();
    function WrappedConnections({ initialConnections }: { initialConnections: Array<Record<string, unknown>> }) {
      const [settingsOpen, setSettingsOpen] = useState(true);
      const ref = useFocusTrap(settingsOpen);
      useEscapeKey(() => { onSettingsClose(); setSettingsOpen(false); }, settingsOpen, ref);
      void initialConnections;
      return settingsOpen ? <main ref={ref} tabIndex={-1} aria-label="设置容器"><ConnectionsTab active /></main> : null;
    }

    api.list.mockResolvedValue([]);
    api.discover.mockResolvedValue({ sshAliases: [], wslDistributions: [] });
    const view = render(<WrappedConnections initialConnections={[]} />);

    const addButton = await screen.findByRole("button", { name: "添加" });
    addButton.focus();
    fireEvent.click(addButton);
    await screen.findByRole("dialog", { name: "添加 SSH 连接" });
    // Move focus into discovery before its controls are replaced by the editor.
    const manual = screen.getByRole("button", { name: "手动添加" });
    manual.focus();
    fireEvent.click(manual);
    const editor = await screen.findByRole("dialog", { name: "添加 SSH 连接" });

    fireEvent.change(within(editor).getByLabelText("显示名称"), { target: { value: "中文主机名" } });
    fireEvent.change(within(editor).getByLabelText("主机名"), { target: { value: "alice@audit.invalid" } });
    fireEvent.change(within(editor).getByLabelText("SSH 端口"), { target: { value: "2222" } });
    fireEvent.click(within(editor).getByRole("button", { name: "身份文件" }));
    fireEvent.change(within(editor).getByLabelText("身份文件路径"), { target: { value: "/audit/中文密钥" } });

    for (const label of ["显示名称", "主机名", "身份文件路径"] as const) {
      const input = within(editor).getByLabelText(label) as HTMLInputElement;
      input.focus();
      for (const flags of [{ isComposing: true }, { keyCode: 229 }]) {
        fireEvent.keyDown(input, { key: "Escape", ...flags });
        expect(screen.getByRole("dialog", { name: "添加 SSH 连接" })).toBeTruthy();
        expect(onSettingsClose).not.toHaveBeenCalled();
        expect(screen.getByRole("main", { name: "设置容器" })).toBeTruthy();
      }
    }
    expect((within(editor).getByLabelText("显示名称") as HTMLInputElement).value).toBe("中文主机名");
    expect((within(editor).getByLabelText("主机名") as HTMLInputElement).value).toBe("alice@audit.invalid");
    expect((within(editor).getByLabelText("SSH 端口") as HTMLInputElement).value).toBe("2222");
    expect((within(editor).getByLabelText("身份文件路径") as HTMLInputElement).value).toBe("/audit/中文密钥");
    expect(api.save).not.toHaveBeenCalled();
    expect(api.saveMany).not.toHaveBeenCalled();
    expect(api.connect).not.toHaveBeenCalled();

    // Opening nested color menu and pressing Escape closes only the color menu, leaving ConnectionEditor intact.
    fireEvent.click(within(editor).getByRole("button", { name: "更改连接颜色" }));
    const colorMenu = await screen.findByRole("dialog", { name: "连接颜色" });
    fireEvent.keyDown(colorMenu, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "连接颜色" })).toBeNull();
    expect(screen.getByRole("dialog", { name: "添加 SSH 连接" })).toBeTruthy();
    expect(onSettingsClose).not.toHaveBeenCalled();

    // Ordinary Escape closes only the editor, preserves underlying settings, and restores trigger focus.
    fireEvent.keyDown(within(editor).getByLabelText("显示名称"), { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "添加 SSH 连接" })).toBeNull();
    expect(onSettingsClose).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(addButton);

    view.unmount();

    // mode="edit" with discovered SSH alias preserves readonly host and draft on composing Escape.
    api.list.mockResolvedValue([{
      id: "discovered-box",
      kind: "ssh",
      source: "discovered",
      alias: "team-alias",
      sshHost: "team.internal",
      displayName: "Team Box",
      status: "disconnected",
    }]);
    render(<WrappedConnections initialConnections={[]} />);
    await screen.findByText("Team Box");
    fireEvent.click(screen.getByRole("button", { name: "Team Box的连接操作" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "详情" }));
    const details = await screen.findByRole("dialog", { name: "Team Box" });
    fireEvent.keyDown(details, { key: "Escape", isComposing: true });
    expect(screen.getByRole("dialog", { name: "Team Box" })).toBeTruthy();

    fireEvent.click(within(details).getByRole("button", { name: "编辑连接" }));
    const editDialog = await screen.findByRole("dialog", { name: "编辑连接" });
    const colorTrigger = within(editDialog).getByRole("button", { name: "更改连接颜色" });
    await waitFor(() => expect(document.activeElement).toBe(colorTrigger));
    expect(colorTrigger.querySelector("svg")?.getAttribute("data-source-icon")).toBe("globe-light-16");
    const hostInput = within(editDialog).getByLabelText("别名") as HTMLInputElement;
    expect(hostInput.disabled).toBe(true);
    const editName = within(editDialog).getByLabelText("显示名称") as HTMLInputElement;
    fireEvent.change(editName, { target: { value: "编辑中文草稿" } });
    editName.focus();
    fireEvent.keyDown(editName, { key: "Escape", isComposing: true });
    fireEvent.keyDown(editName, { key: "Escape", keyCode: 229 });
    expect(screen.getByRole("dialog", { name: "编辑连接" })).toBeTruthy();
    expect(editName.value).toBe("编辑中文草稿");
    expect(hostInput.disabled).toBe(true);
    expect(onSettingsClose).not.toHaveBeenCalled();
  });

  it("FE-CONNECTION-IDENTITY-WHITESPACE-FALLBACK rejects whitespace-only identity path in add and edit modes without falling back to default auth", async () => {
    const addView = render(<ConnectionsTab active />);
    await screen.findByText("Build server");

    // 1. Add mode: select "身份文件" and enter spaces only -> blocked client-side, stays in identity mode
    fireEvent.click(screen.getByRole("button", { name: "添加" }));
    fireEvent.click(await screen.findByRole("button", { name: "手动添加" }));
    const addDialog = await screen.findByRole("dialog", { name: "添加 SSH 连接" });
    fireEvent.change(within(addDialog).getByLabelText("显示名称"), { target: { value: "Audit Space Box" } });
    fireEvent.change(within(addDialog).getByLabelText("主机名"), { target: { value: "owned-audit@127.0.0.1" } });
    fireEvent.change(within(addDialog).getByLabelText("SSH 端口"), { target: { value: "65099" } });
    fireEvent.click(within(addDialog).getByRole("button", { name: "身份文件" }));
    fireEvent.change(within(addDialog).getByLabelText("身份文件路径"), { target: { value: "   " } });
    fireEvent.click(within(addDialog).getByRole("button", { name: "保存" }));

    expect((await within(addDialog).findByRole("alert")).textContent).toBe("必须填写身份文件路径");
    expect(within(addDialog).getByRole("button", { name: "身份文件" }).getAttribute("aria-pressed")).toBe("true");
    expect((within(addDialog).getByLabelText("身份文件路径") as HTMLInputElement).value).toBe("   ");
    expect(api.save).not.toHaveBeenCalled();
    expect(api.connect).not.toHaveBeenCalled();

    // Fill valid path with padding -> saves trimmed identity cleanly
    fireEvent.change(within(addDialog).getByLabelText("身份文件路径"), { target: { value: "  /keys/owned_id  " } });
    fireEvent.click(within(addDialog).getByRole("button", { name: "保存" }));
    await waitFor(() => expect(api.save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      displayName: "Audit Space Box", sshHost: "owned-audit@127.0.0.1", sshPort: 65099, identity: "/keys/owned_id",
    })));
    await waitFor(() => expect(api.connect).toHaveBeenCalledOnce());
    addView.unmount();

    // 2. Edit mode: existing entry with identity file keeps auth=identity if cleared to whitespace
    vi.clearAllMocks();
    api.list.mockResolvedValue([{ id: "edit-owned", kind: "ssh", source: "manual", sshHost: "owned@127.0.0.1", sshPort: 2222, identity: "/keys/existing_id", displayName: "Editable Box", status: "disconnected" }]);
    render(<ConnectionsTab active />);
    await screen.findByText("Editable Box");
    fireEvent.click(screen.getByRole("button", { name: "Editable Box的连接操作" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "详情" }));
    fireEvent.click(screen.getByRole("button", { name: "编辑连接" }));
    const editDialog = await screen.findByRole("dialog", { name: "编辑连接" });
    fireEvent.change(within(editDialog).getByLabelText("身份文件路径"), { target: { value: "  " } });
    fireEvent.click(within(editDialog).getByRole("button", { name: "保存" }));
    expect((await within(editDialog).findByRole("alert")).textContent).toBe("必须填写身份文件路径");
    expect(within(editDialog).getByRole("button", { name: "身份文件" }).getAttribute("aria-pressed")).toBe("true");
    expect(api.save).not.toHaveBeenCalled();
  });

  it("validates the full manual SSH draft after submit and retains nonnumeric port text until corrected", async () => {
    render(<ConnectionsTab active />);
    await screen.findByText("Build server");
    fireEvent.click(screen.getByRole("button", { name: "添加" }));
    fireEvent.click(await screen.findByRole("button", { name: "手动添加" }));
    const dialog = await screen.findByRole("dialog", { name: "添加 SSH 连接" });
    const form = within(dialog);
    const change = (label: string, value: string) => fireEvent.change(form.getByLabelText(label), { target: { value } });
    const save = () => fireEvent.click(form.getByRole("button", { name: "保存" }));
    const errors = () => [...form.getByRole("alert").children].map(row => row.textContent);
    change("SSH 端口", "4.2");
    fireEvent.click(form.getByRole("button", { name: "身份文件" }));
    expect(form.queryByRole("alert")).toBeNull();
    save();
    expect(errors()).toEqual(["显示名称为必填项", "必须填写主机名", "SSH 端口必须是整数", "必须填写身份文件路径"]);
    expect(form.getByRole("alert").nextElementSibling?.classList.contains("remote-connection-editor-fields")).toBe(true);
    change("显示名称", "  Build server  ");
    change("主机名", "offline.invalid");
    expect(errors()).toEqual(["SSH 端口必须是整数", "必须填写身份文件路径", "使用此显示名称的连接已存在"]);
    fireEvent.click(form.getByRole("button", { name: "无身份验证" }));
    for (const value of ["1e2", "not-a-port", "1.0", "-1", "+22"]) {
      change("SSH 端口", value);
      expect(form.getByLabelText("SSH 端口")).toHaveProperty("value", value);
      expect(errors()[0]).toBe("SSH 端口必须是整数");
    }
    for (const value of ["0", "65536", "9007199254740992"]) {
      change("SSH 端口", value);
      expect(errors()[0]).toBe("SSH 端口必须在 1 到 65535 之间");
    }
    change("SSH 端口", " 0022 ");
    expect(errors()).toEqual(["使用此显示名称的连接已存在"]);
    save();
    expect(api.save).not.toHaveBeenCalled();
    expect(api.connect).not.toHaveBeenCalled();
    change("显示名称", " build server ");
    expect(form.queryByRole("alert")).toBeNull();
    save();
    await waitFor(() => expect(api.save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      displayName: "build server", sshHost: "offline.invalid", sshPort: 22, identity: null,
    })));
  });

  it("excludes the edited host from the name check and revalidates after a conflicting entry arrives", async () => {
    render(<ConnectionsTab active />);
    await screen.findByText("Build server");
    fireEvent.click(screen.getByRole("button", { name: /Build server.*操作/ }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "详情" }));
    fireEvent.click(await screen.findByRole("button", { name: "编辑连接" }));
    const form = within(await screen.findByRole("dialog", { name: "编辑连接" }));
    const save = () => fireEvent.click(form.getByRole("button", { name: "保存" }));
    fireEvent.change(form.getByLabelText("SSH 端口"), { target: { value: "22.5" } });
    save();
    expect(form.getByRole("alert").textContent).toBe("SSH 端口必须是整数");
    fireEvent.change(form.getByLabelText("显示名称"), { target: { value: "Spare" } });
    act(() => api.onChanged.mock.calls[0][0]([
      { id: "host-one", kind: "ssh", displayName: "Build server", sshHost: "user@build", status: "disconnected" },
      { id: "host-two", kind: "ssh", displayName: " Spare ", sshHost: "user@other", status: "disconnected" },
    ]));
    fireEvent.change(form.getByLabelText("SSH 端口"), { target: { value: "65535" } });
    expect(form.getByRole("alert").textContent).toBe("使用此显示名称的连接已存在");
    save();
    expect(api.save).not.toHaveBeenCalled();
    fireEvent.change(form.getByLabelText("显示名称"), { target: { value: "Build server" } });
    expect(form.queryByRole("alert")).toBeNull();
    save();
    await waitFor(() => expect(api.save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: "host-one", sshPort: 65535 })));
    expect(api.connect).not.toHaveBeenCalled();
  });

  it("FE-CONNECTION-ERROR-PRESENTATION localizes validation/disk save failures and separates saved-but-connect-failed state", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      // 1. A duplicate created in another window before the list update is rejected by IPC.
      api.save.mockRejectedValueOnce(new Error("Error invoking remote method 'minicode:connections:save': Error: A connection with this display name already exists"));
      render(<ConnectionsTab active />);
      await screen.findByText("Build server");
      fireEvent.click(screen.getByRole("button", { name: "添加" }));
      fireEvent.click(await screen.findByRole("button", { name: "手动添加" }));
      const addDialog = await screen.findByRole("dialog", { name: "添加 SSH 连接" });
      fireEvent.change(within(addDialog).getByLabelText("显示名称"), { target: { value: "Concurrent host" } });
      fireEvent.change(within(addDialog).getByLabelText("主机名"), { target: { value: "dup@host" } });
      fireEvent.click(within(addDialog).getByRole("button", { name: "保存" }));
      expect((await within(addDialog).findByRole("alert")).textContent).toBe("已存在同名的连接");
      expect(api.save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ displayName: "Concurrent host" }));
      expect((within(addDialog).getByLabelText("主机名") as HTMLInputElement).value).toBe("dup@host");
      expect(api.connect).not.toHaveBeenCalled();

      // 2. Filesystem atomic rename EISDIR error does not leak EISDIR / paths into the form
      api.save.mockRejectedValueOnce(new Error("Error invoking remote method 'minicode:connections:save': Error: EISDIR: illegal operation on a directory, rename '/audit/profile/remote-hosts.json.tmp' -> '/audit/profile/remote-hosts.json'"));
      fireEvent.change(within(addDialog).getByLabelText("显示名称"), { target: { value: "Saved Box" } });
      fireEvent.click(within(addDialog).getByRole("button", { name: "保存" }));
      const diskAlert = await within(addDialog).findByRole("alert");
      expect(diskAlert.textContent).toBe("无法保存远程连接");
      expect(diskAlert.textContent).not.toMatch(/EISDIR|rename|remote-hosts\.json|Error invoking remote method/);
      expect(api.connect).not.toHaveBeenCalled();
      expect(errSpy).toHaveBeenCalled();

      // 3. Save succeeds but post-save connect fails -> closes editor cleanly and shows "Saved {name}, but couldn't connect over SSH"
      api.save.mockResolvedValueOnce({ id: "saved-box", kind: "ssh", source: "manual", displayName: "Saved Box", sshHost: "dup@host", sshPort: null, identity: null, status: "disconnected" });
      api.connect.mockRejectedValueOnce(new Error("ssh: connect to host dup@host port 22: Connection refused"));
      fireEvent.click(within(addDialog).getByRole("button", { name: "保存" }));
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "添加 SSH 连接" })).toBeNull());
      const pageAlert = await screen.findByRole("alert");
      expect(pageAlert.textContent).toBe("已保存 Saved Box，但无法通过 SSH 连接");
      expect(pageAlert.textContent).not.toContain("Connection refused");
    } finally {
      errSpy.mockRestore();
    }
  });

  it("aligns SSH add/edit Save primary surface and hover tokens across themes without altering sibling primary consumers", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const sharedCss = readFileSync(resolve(process.cwd(), "src/styles/shared-controls.css"), "utf8");
    const connectionsCss = readFileSync(resolve(process.cwd(), "src/overlays/ConnectionsTab.css"), "utf8");
    const projectCss = readFileSync(resolve(process.cwd(), "src/overlays/ProjectDialog.css"), "utf8");
    const tokensCss = readFileSync(resolve(process.cwd(), "src/styles/tokens.css"), "utf8");

    expect(sharedCss).not.toMatch(/^\.settings-action-button:hover:not\(:disabled\)\s*\{/m);
    expect(sharedCss).not.toMatch(/^:where\(\.settings-action-button\[data-primary="true"\]\)\s*\{/m);
    expect(sharedCss).toMatch(/\.settings-action-button:not\(\[data-primary="true"\]\):not\(\[data-danger="true"\]\):hover:not\(:disabled\)\s*\{/);
    expect(sharedCss).toMatch(/\.settings-action-button:where\(\[data-primary="true"\]\)\s*\{[^}]*border-color:\s*var\(--codex-border-default\);[^}]*background:\s*var\(--text-primary\);[^}]*color:\s*var\(--surface-page\);/s);
    expect(sharedCss).toMatch(/:where\(\.settings-action-button\[data-primary="true"\]\):hover:not\(:disabled\)\s*\{[^}]*border-color:\s*var\(--codex-border-default\);[^}]*background:\s*var\(--codex-background-primary-solid-hover\);[^}]*color:\s*var\(--surface-page\);/s);

    expect(connectionsCss).toMatch(/\.remote-connection-dialog \.settings-action-button\[data-primary="true"\]\s*\{[^}]*border-color:\s*var\(--codex-border-default\);[^}]*background:\s*var\(--text-primary\);[^}]*color:\s*var\(--surface-page\);/s);
    expect(connectionsCss).toMatch(/\.remote-connection-dialog \.settings-action-button\[data-primary="true"\]:hover:not\(:disabled\)\s*\{[^}]*border-color:\s*var\(--codex-border-default\);[^}]*background:\s*var\(--codex-background-primary-solid-hover\);[^}]*color:\s*var\(--surface-page\);/s);

    expect(connectionsCss).toContain('#root .remote-connections-empty .settings-action-button[data-primary="true"]');
    expect(projectCss).toContain('.mc-project-dialog footer button[data-primary="true"] { border-color: var(--text-primary); background: var(--text-primary); color: var(--surface-raised); }');
    expect(tokensCss).toMatch(/:root\s*\{[^}]*--codex-background-primary-solid-hover:\s*#ededed;/s);
    expect(tokensCss).toMatch(/\[data-theme="light"\]\s*\{[^}]*--codex-background-primary-solid-hover:\s*#303030;/s);

    let resolveSave!: (value: unknown) => void;
    api.save.mockImplementationOnce(() => new Promise(resolveSaveFn => { resolveSave = resolveSaveFn; }));

    render(<ConnectionsTab active />);
    await screen.findByText("Build server");

    // Manual Add dialog primary Save button & saving disabled state
    fireEvent.click(screen.getByRole("button", { name: "添加" }));
    fireEvent.click(await screen.findByRole("button", { name: "手动添加" }));
    const addDialog = await screen.findByRole("dialog", { name: "添加 SSH 连接" });
    const addSave = within(addDialog).getByRole("button", { name: "保存" });
    expect(addSave.className).toContain("settings-action-button");
    expect(addSave.getAttribute("data-primary")).toBe("true");
    expect(addSave.hasAttribute("disabled")).toBe(false);

    fireEvent.change(within(addDialog).getByLabelText("显示名称"), { target: { value: "Primary Host" } });
    fireEvent.change(within(addDialog).getByLabelText("主机名"), { target: { value: "ops@primary.internal" } });
    fireEvent.click(addSave);
    const savingButton = within(addDialog).getByRole("button", { name: "正在保存…" });
    expect(savingButton.getAttribute("data-primary")).toBe("true");
    expect(savingButton.hasAttribute("disabled")).toBe(true);

    resolveSave({ id: "primary-host", kind: "ssh", source: "manual", displayName: "Primary Host", sshHost: "ops@primary.internal", sshPort: null, identity: null, status: "disconnected" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "添加 SSH 连接" })).toBeNull());

    // Edit dialog primary Save button & Cancel contract preserved
    fireEvent.click(screen.getByRole("button", { name: "Build server的连接操作" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "详情" }));
    fireEvent.click(screen.getByRole("button", { name: "编辑连接" }));
    const editDialog = await screen.findByRole("dialog", { name: "编辑连接" });
    const editSave = within(editDialog).getByRole("button", { name: "保存" });
    expect(editSave.className).toContain("settings-action-button");
    expect(editSave.getAttribute("data-primary")).toBe("true");
    fireEvent.change(within(editDialog).getByLabelText("显示名称"), { target: { value: "Edited unsaved" } });
    fireEvent.click(within(editDialog).getByRole("button", { name: "取消", exact: true }));
    expect(screen.queryByRole("dialog", { name: "编辑连接" })).toBeNull();
    expect(api.save).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Build server")).toBeTruthy();
  });

  it("FE-CONNECTION-ACTION-LABEL-NOUN: renders imperative Connect in en-US while keeping Connections for navigation headings", async () => {
    api.discover.mockResolvedValue({ sshAliases: [], wslDistributions: ["Ubuntu"] });
    const view = render(<LanguageProvider locale="en-US"><ConnectionsTab active /></LanguageProvider>);
    await screen.findByText("Build server");

    expect(screen.getByRole("button", { name: "Connect" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Connections" })).toBeNull();
    expect(translate("en-US", "连接")).toBe("Connections");

    fireEvent.click(screen.getByRole("button", { name: "WSL" }));
    await screen.findByText("Ubuntu");
    expect(screen.getByRole("button", { name: "Connect" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Connections" })).toBeNull();

    view.rerender(<LanguageProvider locale="zh-CN"><ConnectionsTab active /></LanguageProvider>);
    expect(screen.getByRole("button", { name: "连接" })).toBeTruthy();
  });

  it("FE-CONNECTION-SSH-DELETE-CONFIRMATION & FE-CONNECTION-ERROR-PRESENTATION (delete): removes disconnected SSH directly without modal and localizes delete I/O failures", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      let resolveRemove!: () => void;
      api.remove.mockImplementationOnce(() => new Promise<void>(resolve => { resolveRemove = resolve; }));

      const view = render(<LanguageProvider locale="zh-CN"><ConnectionsTab active /></LanguageProvider>);
      await screen.findByText("Build server");

      // Direct removal: no secondary confirm modal, immediate api.remove call.
      fireEvent.click(screen.getByRole("button", { name: "Build server的连接操作" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "移除连接" }));
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(api.remove).toHaveBeenCalledExactlyOnceWith("host-one");

      // While removal is in flight, opening the menu keeps "移除连接" disabled.
      fireEvent.click(screen.getByRole("button", { name: "Build server的连接操作" }));
      expect((await screen.findByRole("menuitem", { name: "移除连接" }) as HTMLButtonElement).disabled).toBe(true);
      await act(async () => { resolveRemove(); });

      // Delete failure with raw EISDIR + path -> concise localized zh-CN error without leaking raw details.
      api.remove.mockRejectedValueOnce(new Error("Error invoking remote method 'minicode:connections:remove': Error: EISDIR: illegal operation on a directory, open '/Users/demo/.minicode/connections.json'"));
      fireEvent.click(screen.getByRole("button", { name: "Build server的连接操作" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "移除连接" }));
      const zhAlert = await screen.findByRole("alert");
      expect(zhAlert.textContent).toBe("无法保存远程连接");
      expect(zhAlert.textContent).not.toMatch(/EISDIR|connections\.json|Error invoking remote method/);
      expect(screen.getByText("Build server")).toBeTruthy();
      expect(errSpy).toHaveBeenCalled();

      // Same delete failure in en-US -> localized Codex English error and clean retry succeeds.
      view.rerender(<LanguageProvider locale="en-US"><ConnectionsTab active /></LanguageProvider>);
      api.remove.mockRejectedValueOnce(new Error("EISDIR: illegal operation on a directory, rename '/tmp/connections.json'"));
      fireEvent.click(screen.getByRole("button", { name: "Build server actions" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Remove connection" }));
      const enAlert = await screen.findByRole("alert");
      expect(enAlert.classList.contains("remote-connection-error-banner")).toBe(true);
      expect(enAlert.textContent).toBe("Failed to save remote connections");
      expect(enAlert.textContent).not.toMatch(/EISDIR|connections\.json/);

      api.remove.mockResolvedValueOnce(undefined);
      fireEvent.click(screen.getByRole("button", { name: "Build server actions" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Remove connection" }));
      await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
      expect(api.remove).toHaveBeenCalledTimes(4);
    } finally {
      errSpy.mockRestore();
    }
  });

  it("shows SSH authentication paused status and allows removing auth-paused connections across status/disconnectReason/authPaused", async () => {
    api.list.mockResolvedValue([
      { id: "paused-status", displayName: "Paused Status Box", kind: "ssh", source: "manual", sshHost: "a.example.com", status: "ssh_authentication_paused" },
      { id: "paused-reason", displayName: "Paused Reason Box", kind: "ssh", source: "manual", sshHost: "b.example.com", status: "disconnected", disconnectReason: "ssh_authentication_paused" },
      { id: "paused-flag", displayName: "Paused Flag Box", kind: "ssh", source: "manual", sshHost: "c.example.com", status: "disconnected", authPaused: true },
    ]);
    api.remove.mockResolvedValue(undefined);

    render(<ConnectionsTab active />);
    await screen.findByText("Paused Status Box");

    const pausedBadges = screen.getAllByText("SSH 鉴权已暂停");
    expect(pausedBadges).toHaveLength(3);

    fireEvent.click(screen.getByRole("button", { name: "Paused Status Box的连接操作" }));
    const removeItem = await screen.findByRole("menuitem", { name: "移除连接" }) as HTMLButtonElement;
    expect(removeItem.disabled).toBe(false);
    fireEvent.click(removeItem);
    await waitFor(() => expect(api.remove).toHaveBeenCalledWith("paused-status"));
  });

  it("W10FW3-02: consumes devices/remoteControl deep-link intent with pairingCode and projectPath", async () => {
    const onHandled = vi.fn();
    const { container } = render(
      <ConnectionsTab
        active
        deepLinkIntent={{
          section: "connections",
          subpath: "devices/remoteControl/add",
          params: { pairingCode: "PAIR-999", projectPath: "/repo/demo", activate: "true" },
        }}
        onDeepLinkHandled={onHandled}
      />,
    );
    await screen.findByText("Build server");
    const banner = container.querySelector('[data-connections-devices-deeplink="true"]');
    expect(banner).toBeTruthy();
    expect(banner?.textContent).toContain("PAIR-999");
    expect(banner?.textContent).toContain("/repo/demo");
    expect(onHandled).toHaveBeenCalled();
  });

  it("AUDIT261204-W11SET-08: renders inline CLI upgrade & WSL guidance, Login required dialog, Logout flow, validatePath feedback, and busy/failed states", async () => {
    api.list.mockResolvedValue([
      {
        id: "ssh-outdated",
        displayName: "Outdated SSH",
        kind: "ssh",
        source: "manual",
        sshHost: "old.example.com",
        status: "disconnected",
        updateRequired: true,
        upgradeGuidance: {
          currentVersion: "0.1.0",
          minRequiredVersion: "0.2.4",
          upgradeCommand: "minicode-host upgrade",
          versionTooltip: "Remote app-server version 0.1.0 is below minimum required 0.2.4.",
        },
      },
      {
        id: "ssh-connected",
        displayName: "Active SSH",
        kind: "ssh",
        source: "manual",
        sshHost: "active.example.com",
        status: "connected",
        appServerVersion: "0.2.4",
      },
      {
        id: "ssh-failed",
        displayName: "Broken SSH",
        kind: "ssh",
        source: "manual",
        sshHost: "broken.example.com",
        status: "disconnected",
        connectionFailed: true,
        error: "Connection refused on port 22",
      },
      {
        id: "ssh-busy",
        displayName: "Busy SSH",
        kind: "ssh",
        source: "manual",
        sshHost: "busy.example.com",
        status: "disconnected",
        busy: true,
        busyOperation: "disconnect",
      },
      {
        id: "wsl-outdated",
        displayName: "Ubuntu-24.04",
        kind: "wsl",
        distribution: "Ubuntu-24.04",
        status: "disconnected",
        updateRequired: true,
        upgradeGuidance: {
          currentVersion: "0.1.5",
          minRequiredVersion: "0.2.4",
          upgradeCommand: "wsl.exe -d Ubuntu-24.04 -- minicode-host upgrade",
          wslTooltip: "Open the Ubuntu-24.04 distribution and upgrade MiniCode CLI to 0.2.4 or newer.",
        },
      },
    ]);
    api.logout.mockResolvedValue({ id: "ssh-connected", loggedOut: true, authStatus: "login_required" });
    api.authStatus.mockResolvedValueOnce({ id: "ssh-connected", connected: true, loginRequired: true, message: "Still not logged in on remote host." });
    api.validatePath
      .mockResolvedValueOnce({ valid: false, code: "connect_first", error: "Connect first" })
      .mockResolvedValueOnce({ valid: true, normalizedPath: "/home/dev/repo" });

    render(<ConnectionsTab active />);
    await screen.findByText("Outdated SSH");

    // 1. Outdated SSH shows update required status + upgrade command
    expect(screen.getByText("需要升级")).toBeTruthy();
    expect(screen.getByText("minicode-host upgrade")).toBeTruthy();

    // 2. Connection failed & busy states rendered distinctly
    expect(screen.getByText("连接失败")).toBeTruthy();
    expect(screen.getByText("Connection refused on port 22")).toBeTruthy();
    expect(screen.getByText("正在断开…")).toBeTruthy();

    // 3. Connected SSH exposes Logout action -> transitions to Login required without fake success
    fireEvent.click(screen.getByRole("button", { name: "Active SSH的连接操作" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "登出" }));
    await waitFor(() => expect(api.logout).toHaveBeenCalledWith("ssh-connected"));
    const loginTriggers = await screen.findAllByRole("button", { name: "需要登录" });
    fireEvent.click(loginTriggers[0]);
    const loginDialog = await screen.findByRole("dialog", { name: "需要登录" });
    expect(loginDialog.querySelector("code")?.textContent).toMatch(/^ssh (?:-- )?active\.example\.com (["'])minicode-host login\1$/);

    // Retry while still unauthenticated stays in dialog with honest error
    fireEvent.click(within(loginDialog).getByRole("button", { name: "验证并连接" }));
    expect(await within(loginDialog).findByRole("alert")).toHaveProperty("textContent", "Still not logged in on remote host.");
    expect(api.open).not.toHaveBeenCalled();
    fireEvent.click(within(loginDialog).getByRole("button", { name: "取消" }));

    // 4. ConnectionDetails validates remote project path with connect_first and valid feedback
    fireEvent.click(screen.getByRole("button", { name: "Broken SSH的连接操作" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "详情" }));
    const detailsDialog = await screen.findByRole("dialog", { name: "Broken SSH" });
    const pathInput = within(detailsDialog).getByLabelText("远程项目路径校验");
    fireEvent.change(pathInput, { target: { value: "/home/dev/repo" } });
    fireEvent.click(within(detailsDialog).getByRole("button", { name: "校验路径" }));
    expect(await within(detailsDialog).findByRole("alert")).toHaveProperty("textContent", "请先连接到此远程主机，再选择远程项目路径。");
    fireEvent.click(within(detailsDialog).getByRole("button", { name: "校验路径" }));
    await waitFor(() => expect(detailsDialog.querySelector('[data-path-validation="valid"]')?.textContent).toContain("/home/dev/repo"));
    fireEvent.click(within(detailsDialog).getByRole("button", { name: "关闭" }));

    // 5. WSL tab renders WSL-specific upgrade tooltip guidance
    fireEvent.click(screen.getByRole("button", { name: "WSL", exact: true }));
    expect(await screen.findByText(/Open the Ubuntu-24\.04 distribution/)).toBeTruthy();
  });

  it("renders authentic 49173 remoteConnections copy in en-US for empty, loading, status dot, and editor labels", async () => {
    let resolveList!: (value: RemoteDesktopConnection[]) => void;
    api.list.mockImplementationOnce(() => new Promise(resolve => { resolveList = resolve; }));
    const view = render(<LanguageProvider locale="en-US"><ConnectionsTab active /></LanguageProvider>);
    expect(screen.getByRole("status").textContent).toBe("Loading SSH connections…");
    await act(async () => { resolveList([]); });
    expect(await screen.findByText("Connect to a remote device through SSH connection")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Add" })).toBeTruthy();

    api.list.mockResolvedValueOnce([{
      id: "en-box",
      displayName: "Staging",
      kind: "ssh",
      source: "manual",
      sshHost: "staging.example.com",
      status: "connected",
      appServerVersion: "0.2.4",
    }]);
    view.rerender(<LanguageProvider locale="en-US"><ConnectionsTab active={false} /></LanguageProvider>);
    view.rerender(<LanguageProvider locale="en-US"><ConnectionsTab active /></LanguageProvider>);
    await screen.findByText("Staging");
    expect(view.container.querySelector('.remote-connection-status-dot[data-connected="true"]')).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Staging actions" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Details" }));
    const detailsDialog = await screen.findByRole("dialog", { name: "Staging" });
    expect(within(detailsDialog).getByText("Host")).toBeTruthy();
    expect(within(detailsDialog).getByText("Version")).toBeTruthy();
    fireEvent.click(within(detailsDialog).getByRole("button", { name: "Edit connection" }));
    const editDialog = await screen.findByRole("dialog", { name: "Edit connection" });
    expect(within(editDialog).getByRole("button", { name: "Identity" })).toBeTruthy();
    expect(within(editDialog).getByRole("button", { name: "Save" })).toBeTruthy();
    expect(within(editDialog).getByRole("button", { name: "Cancel" })).toBeTruthy();
  });

  it("renders the SettingsSection.Header divider directly under the remote connections heading in empty and populated states", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const connectionsCss = readFileSync(resolve(process.cwd(), "src/overlays/ConnectionsTab.css"), "utf8");
    // yPHX (SettingsSection.Header): min-h-toolbar (46px), pb-1.5 (6px), border-b border-default
    expect(connectionsCss).toMatch(
      /\.settings-center-main\[data-settings-panel="connections"\] \.remote-connections-heading\s*\{[^}]*box-sizing:\s*border-box;[^}]*min-height:\s*46px;[^}]*padding-bottom:\s*6px;[^}]*border-bottom:\s*1px solid var\(--codex-border-default\);/s,
    );
    expect(connectionsCss).toMatch(
      /\.settings-center-main\[data-settings-panel="connections"\] \.remote-connections-heading \.settings-group-title\s*\{[^}]*min-height:\s*0;[^}]*padding-bottom:\s*0;/s,
    );
    // EUXP (EmptyState spacing="compact"): py-6 px-3 (24px 12px), gap-3 (12px), borderless transparent
    expect(connectionsCss).toMatch(
      /\.settings-center-main\[data-settings-panel="connections"\] \.remote-connections-empty\s*\{[^}]*padding:\s*24px 12px;[^}]*gap:\s*12px;[^}]*border:\s*0;[^}]*border-radius:\s*0;[^}]*background:\s*transparent;/s,
    );

    api.list.mockResolvedValueOnce([]);
    const view = render(<div className="settings-center-main" data-settings-panel="connections"><ConnectionsTab active /></div>);
    await screen.findByText("通过 SSH 连接到远程设备");
    const emptyHeader = view.container.querySelector(".remote-connections-heading");
    expect(emptyHeader).toBeTruthy();
    expect(emptyHeader?.querySelector("h3.settings-group-title")).toBeTruthy();
    expect(view.container.querySelector(".remote-connections-empty")).toBeTruthy();

    view.rerender(<div className="settings-center-main" data-settings-panel="connections"><ConnectionsTab active={false} /></div>);
    view.rerender(<div className="settings-center-main" data-settings-panel="connections"><ConnectionsTab active /></div>);
    await screen.findByText("Build server");
    const populatedHeader = view.container.querySelector(".remote-connections-heading");
    expect(populatedHeader).toBeTruthy();
    expect(within(populatedHeader as HTMLElement).getByRole("button", { name: "添加" })).toBeTruthy();
    expect(view.container.querySelector(".remote-connection-row")).toBeTruthy();
  });

  it("inherits --color-border from tokens.css and :root custom contrast while keeping nested light -> dark scoped", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const tokensCss = readFileSync(resolve(process.cwd(), "src/styles/tokens.css"), "utf8");
    const connectionsCss = readFileSync(resolve(process.cwd(), "src/overlays/ConnectionsTab.css"), "utf8");
    const styleEl = document.createElement("style");
    styleEl.textContent = `${tokensCss}\n${connectionsCss}`;
    document.head.appendChild(styleEl);

    const prevTheme = document.documentElement.getAttribute("data-theme");
    const prevColorBorder = document.documentElement.style.getPropertyValue("--color-border");
    const colorMenu = document.createElement("div");
    colorMenu.className = "remote-connection-color-menu";
    const discovery = document.createElement("div");
    discovery.className = "remote-connection-discovery";
    const editor = document.createElement("div");
    editor.className = "remote-connection-editor";
    document.body.append(colorMenu, discovery, editor);
    const lightHost = document.createElement("div");
    lightHost.setAttribute("data-theme", "light");
    const nestedDark = document.createElement("div");
    nestedDark.setAttribute("data-theme", "dark");
    const nestedEditor = document.createElement("div");
    nestedEditor.className = "remote-connection-editor";
    nestedDark.appendChild(nestedEditor);
    lightHost.appendChild(nestedDark);
    document.body.appendChild(lightHost);
    try {
      document.documentElement.style.removeProperty("--color-border");
      document.documentElement.setAttribute("data-theme", "dark");
      for (const el of [colorMenu, discovery, editor]) {
        expect(getComputedStyle(el).getPropertyValue("--color-border").trim().replace(/\s*,\s*/g, ", ")).toBe(
          "rgba(255, 255, 255, 0.084)",
        );
      }

      document.documentElement.style.setProperty("--color-border", "rgba(208, 208, 208, 0.068)");
      for (const el of [colorMenu, discovery, editor]) {
        expect(getComputedStyle(el).getPropertyValue("--color-border").trim().replace(/\s*,\s*/g, ", ")).toBe(
          "rgba(208, 208, 208, 0.068)",
        );
      }

      document.documentElement.style.removeProperty("--color-border");
      document.documentElement.setAttribute("data-theme", "light");
      for (const el of [colorMenu, discovery, editor]) {
        expect(getComputedStyle(el).getPropertyValue("--color-border").trim().replace(/\s*,\s*/g, ", ")).toBe(
          "rgba(26, 28, 31, 0.078)",
        );
      }

      document.documentElement.style.setProperty("--color-border", "rgba(32, 33, 34, 0.099)");
      expect(getComputedStyle(nestedEditor).getPropertyValue("--color-border").trim().replace(/\s*,\s*/g, ", ")).toBe(
        "rgba(255, 255, 255, 0.084)",
      );
    } finally {
      if (prevColorBorder) document.documentElement.style.setProperty("--color-border", prevColorBorder);
      else document.documentElement.style.removeProperty("--color-border");
      if (prevTheme === null) document.documentElement.removeAttribute("data-theme");
      else document.documentElement.setAttribute("data-theme", prevTheme);
      colorMenu.remove();
      discovery.remove();
      editor.remove();
      lightHost.remove();
      styleEl.remove();
    }
  });

  it("aligns discovery list scrollbar-color to upstream overflow-y-auto (--color-border / hover --codex-border-strong)", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const postcss = (await import("postcss")).default;
    const tokensCss = readFileSync(resolve(process.cwd(), "src/styles/tokens.css"), "utf8");
    const connectionsCss = readFileSync(resolve(process.cwd(), "src/overlays/ConnectionsTab.css"), "utf8");
    const root = postcss.parse(connectionsCss);
    const scrollbarColors = new Map<string, string>();
    root.walkRules((rule) => {
      rule.walkDecls("scrollbar-color", (decl) => {
        scrollbarColors.set(rule.selector.replace(/\s+/g, " ").trim(), decl.value.trim());
      });
    });
    expect(scrollbarColors.get(".remote-connection-discovery-list")).toBe("var(--color-border) transparent");
    expect(scrollbarColors.get(".remote-connection-discovery-list:is(:hover, :active)")).toBe(
      "var(--codex-border-strong) transparent",
    );
    // Avoid ancestor-selector leakage in nested light/dark containers
    expect(connectionsCss).not.toMatch(/\[data-theme="light"\]\s+\.remote-connection-(?:color-menu|discovery|editor)/);
    expect(connectionsCss).not.toMatch(/\[data-theme="dark"\]\s+\.remote-connection-validation\s*>\s*div/);
    expect(connectionsCss).toContain("--connection-tertiary: light-dark(");
    expect(connectionsCss).toContain("--connection-outline: light-dark(");
    expect(connectionsCss).toContain(".remote-connection-validation > div { color: light-dark(inherit, var(--text-primary)); }");

    const styleEl = document.createElement("style");
    styleEl.textContent = `${tokensCss}\n${connectionsCss}`;
    document.head.appendChild(styleEl);

    const prevTheme = document.documentElement.getAttribute("data-theme");
    const prevBorderStrong = document.documentElement.style.getPropertyValue("--codex-border-strong");
    const prevColorBorder = document.documentElement.style.getPropertyValue("--color-border");
    const discovery = document.createElement("div");
    discovery.className = "remote-connection-discovery";
    const list = document.createElement("div");
    list.className = "remote-connection-discovery-list";
    discovery.appendChild(list);
    document.body.appendChild(discovery);
    try {
      // Clear any inline border tokens applied by appearance boot so tokens.css theme blocks govern resolution.
      document.documentElement.style.removeProperty("--codex-border-strong");
      document.documentElement.style.removeProperty("--color-border");
      document.documentElement.setAttribute("data-theme", "dark");
      expect(getComputedStyle(list).getPropertyValue("scrollbar-color").trim()).toBe(
        "var(--color-border) transparent",
      );
      expect(getComputedStyle(list).getPropertyValue("--color-border").trim().replace(/\s*,\s*/g, ", ")).toBe(
        "rgba(255, 255, 255, 0.084)",
      );
      expect(getComputedStyle(list).getPropertyValue("--codex-border-strong").trim().replace(/\s*,\s*/g, ", ")).toBe(
        "rgba(255, 255, 255, 0.156)",
      );

      document.documentElement.setAttribute("data-theme", "light");
      expect(getComputedStyle(list).getPropertyValue("--color-border").trim().replace(/\s*,\s*/g, ", ")).toBe(
        "rgba(26, 28, 31, 0.078)",
      );
      expect(getComputedStyle(list).getPropertyValue("--codex-border-strong").trim().replace(/\s*,\s*/g, ", ")).toBe(
        "rgba(26, 28, 31, 0.117)",
      );
    } finally {
      if (prevColorBorder) document.documentElement.style.setProperty("--color-border", prevColorBorder);
      else document.documentElement.style.removeProperty("--color-border");
      if (prevBorderStrong) document.documentElement.style.setProperty("--codex-border-strong", prevBorderStrong);
      else document.documentElement.style.removeProperty("--codex-border-strong");
      if (prevTheme === null) document.documentElement.removeAttribute("data-theme");
      else document.documentElement.setAttribute("data-theme", prevTheme);
      discovery.remove();
      styleEl.remove();
    }
  });
});
