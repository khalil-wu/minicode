/* @vitest-environment jsdom */
import { sidebarWidthHost } from "../../tests/support/sidebar-width-host";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ confirm: vi.fn(), request: vi.fn(), toast: vi.fn(), list: vi.fn(), onChanged: vi.fn() }));
vi.mock("./DialogService", () => ({ showConfirm: mocks.confirm }));
vi.mock("./ToastContainer", () => ({ pushToast: mocks.toast }));
vi.mock("../protocol/settings-host", () => ({ currentSettingsHost: () => ({ id: "local", displayName: "Local", kind: "local" }),
  listSettingsHosts: mocks.list, settingsRequest: mocks.request }));
vi.mock("../desktop/runtime", async load => ({ ...await load<typeof import("../desktop/runtime")>(),
  desktop: () => ({ preferences: sidebarWidthHost, connections: { onChanged: mocks.onChanged } }) }));
import { PersonalizationTab, type InstructionsNavigation } from "./PersonalizationTab";
import { useAppStore } from "../stores";
import { useSettingsHostStore } from "../hooks/useSettingsHost";
import { useRef } from "react";
import { useEscapeKey } from "../hooks/useFocusTrap";

const memory = (enabled = true, disable = false) => ({ feature_enabled: enabled, memories: { generate_memories: enabled, use_memories: enabled, disable_on_external_context: disable }, path: "/config/settings.json", feature_locked: false, locked_fields: [] });
const instructions = (contents: string) => ({ instructions: contents, path: "C:/owned-config/INSTRUCTIONS.md", exists: true });
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; }
const selectRemote = async () => { fireEvent.click(screen.getByRole("button", { name: /^选择记忆主机/ })); fireEvent.click(await screen.findByRole("option", { name: "Lab host" })); };

beforeEach(() => {
  useSettingsHostStore.setState({ selectedHostId: "local", hosts: [{ id: "local", displayName: "Local", kind: "local" }], error: "" });
  mocks.confirm.mockReset(); mocks.toast.mockReset();
  mocks.onChanged.mockReset().mockReturnValue(vi.fn());
  mocks.list.mockReset().mockResolvedValue([{ id: "local", displayName: "Local", kind: "local" }, { id: "ssh-lab", displayName: "Lab host", kind: "ssh" }]);
  mocks.request.mockReset().mockImplementation(async (_host, action, payload) => action === "read-memory" ? memory()
    : action === "update-memory" ? memory(payload.enabled ?? true, payload.disable_on_external_context ?? false)
    : action === "read-instructions" ? instructions("original instruction") : action === "update-instructions" ? instructions(payload.instructions) : {});
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  useAppStore.setState({ conversationId: null, conversations: [], workingDirectory: "C:/home", draft: "unsent chat draft", settingsOpen: true });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it("keeps host-menu Escape inside settings and restores the actual trigger and chat draft", async () => {
  const settingsKey = vi.fn();
  const closeSettings = vi.fn(() => useAppStore.setState({ settingsOpen: false }));
  function SettingsBoundary() {
    const page = useRef<HTMLElement>(null);
    useEscapeKey(closeSettings, true, page);
    return <section ref={page} aria-label="Settings contents" onKeyDown={settingsKey}><PersonalizationTab /></section>;
  }
  render(<SettingsBoundary />);
  await screen.findByRole("switch", { name: "启用 MiniCode 记忆" });
  const trigger = screen.getByRole("button", { name: /^选择记忆主机/ });
  fireEvent.click(trigger);
  const menu = screen.getByRole("listbox");
  await waitFor(() => expect(document.activeElement).toBe(menu));
  fireEvent.keyDown(menu, { key: "Escape" });
  expect(screen.queryByRole("listbox")).toBeNull();
  expect(document.activeElement).toBe(trigger);
  expect(settingsKey).not.toHaveBeenCalled();
  expect(closeSettings).not.toHaveBeenCalled();
  expect(screen.getByRole("region", { name: "Settings contents" })).toBeTruthy();
  expect(useAppStore.getState()).toMatchObject({ settingsOpen: true, draft: "unsent chat draft" });
  fireEvent.keyDown(trigger, { key: "Escape" });
  expect(closeSettings).toHaveBeenCalledOnce();
});

it("loads selected-host memory search availability while its settings page is hidden", async () => {
  const onMemorySearchAvailability = vi.fn();
  render(<PersonalizationTab active={false} searchAvailabilityEnabled onMemorySearchAvailability={onMemorySearchAvailability} />);
  await waitFor(() => expect(mocks.request).toHaveBeenCalledWith("local", "read-memory"));
  await waitFor(() => expect(onMemorySearchAvailability).toHaveBeenLastCalledWith("local", true));
});

it("registers memory settings for search only after the selected-host read succeeds", async () => {
  const pending = deferred<ReturnType<typeof memory>>();
  mocks.request.mockImplementation(async (_host, action) => action === "read-memory" ? pending.promise : instructions("original instruction"));
  const onMemorySearchAvailability = vi.fn();
  render(<PersonalizationTab onMemorySearchAvailability={onMemorySearchAvailability} />);
  await waitFor(() => expect(onMemorySearchAvailability).toHaveBeenLastCalledWith("local", false));
  expect(screen.queryByRole("switch", { name: "启用 MiniCode 记忆" })).toBeNull();
  await act(async () => { pending.resolve(memory()); await pending.promise; });
  await screen.findByRole("switch", { name: "启用 MiniCode 记忆" });
  await waitFor(() => expect(onMemorySearchAvailability).toHaveBeenLastCalledWith("local", true));
});

it("refreshes actual connected hosts and releases the subscription while hidden", async () => {
  const unsubscribe = vi.fn();
  mocks.onChanged.mockReturnValue(unsubscribe);
  mocks.request.mockImplementation(async (host, action) => action === "read-memory" ? memory(host === "ssh-lab") : instructions("original instruction"));
  const view = render(<PersonalizationTab />);
  await selectRemote();
  await waitFor(() => expect(mocks.request).toHaveBeenCalledWith("ssh-lab", "read-memory"));
  mocks.list.mockResolvedValue([{ id: "local", displayName: "Local", kind: "local" }]);
  act(() => mocks.onChanged.mock.calls[0][0]([]));
  await screen.findByRole("button", { name: "选择记忆主机，当前：本地主机" });
  await waitFor(() => expect(screen.getByRole("switch", { name: "启用 MiniCode 记忆" }).getAttribute("aria-checked")).toBe("false"));
  fireEvent.click(screen.getByRole("button", { name: /^选择记忆主机/ }));
  expect(screen.queryByRole("option", { name: "Lab host" })).toBeNull();
  expect(mocks.request.mock.calls.every(([, action]) => action.startsWith("read-"))).toBe(true);
  expect(useAppStore.getState().draft).toBe("unsent chat draft");
  view.rerender(<PersonalizationTab active={false} />);
  expect(unsubscribe).toHaveBeenCalledOnce();
  expect(screen.queryByRole("listbox")).toBeNull();
});

it("saves local UTF-8 instructions beyond the cloud limit and retains the captured draft while pending", async () => {
  const authored = "真实本地指令需要完整保存。\n".repeat(2500) + "末尾继续适用";
  expect(new TextEncoder().encode(authored).byteLength).toBeGreaterThan(65536);
  const saved = deferred<ReturnType<typeof instructions>>();
  mocks.request.mockImplementation(async (_host, action) => action === "read-memory" ? memory() : action === "update-instructions" ? saved.promise : instructions("original instruction"));
  const view = render(<PersonalizationTab />);
  fireEvent.click(screen.getByRole("button", { name: "编辑 MiniCode 自定义指令" }));
  const editor = await screen.findByRole("textbox", { name: "自定义指令" });
  fireEvent.change(editor, { target: { value: authored } });
  expect(screen.getByRole("button", { name: "保存", exact: true })).toHaveProperty("disabled", false);
  fireEvent.click(screen.getByRole("button", { name: "保存", exact: true }));
  expect(mocks.request).toHaveBeenCalledWith("local", "update-instructions", { instructions: authored });
  view.rerender(<PersonalizationTab active={false} />);
  act(() => useAppStore.setState({ conversationId: "other-task", draft: "another chat draft" }));
  view.rerender(<PersonalizationTab active />);
  expect(screen.getByRole("textbox", { name: "自定义指令" })).toHaveProperty("value", authored);
  expect(screen.getByRole("button", { name: "保存中" })).toHaveProperty("disabled", true);
  await act(async () => saved.resolve(instructions(authored)));
  expect(await screen.findByRole("button", { name: "编辑 MiniCode 自定义指令" })).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(useAppStore.getState()).toMatchObject({ conversationId: "other-task", draft: "another chat draft" });
});

it("closes the selected-host menu with its page without resetting the host or authored instructions", async () => {
  const view = render(<PersonalizationTab />);
  await selectRemote();
  fireEvent.click(screen.getByRole("button", { name: /^选择记忆主机/ }));
  expect(screen.getByRole("listbox")).toBeTruthy();
  view.rerender(<PersonalizationTab active={false} />);
  expect(screen.queryByRole("listbox")).toBeNull();
  view.rerender(<PersonalizationTab active />);
  expect(screen.queryByRole("listbox")).toBeNull();
  expect(screen.getByRole("button", { name: /^选择记忆主机/ }).textContent).toContain("Lab host");
  fireEvent.click(screen.getByRole("button", { name: "编辑 MiniCode 自定义指令" }));
  const editor = await screen.findByRole("textbox", { name: "自定义指令" });
  fireEvent.change(editor, { target: { value: "keep this host's unsaved instructions" } });
  view.rerender(<PersonalizationTab active={false} />);
  view.rerender(<PersonalizationTab active />);
  expect(screen.getByRole("textbox", { name: "自定义指令" })).toHaveProperty("value", "keep this host's unsaved instructions");
  expect(mocks.request.mock.calls.filter(([, action]) => action === "update-instructions")).toHaveLength(0);
  expect(useAppStore.getState().draft).toBe("unsent chat draft");
});

it("saves selected-host memory preferences without rewriting the current task mode", async () => {
  useAppStore.setState({ conversationId: "task", conversations: [{ id: "task", title: "Task", updatedAt: "", memoryMode: "polluted", memoryPolluted: true }] });
  render(<PersonalizationTab />);
  const toggle = await screen.findByRole("switch", { name: "启用 MiniCode 记忆" });
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  fireEvent.click(toggle);
  await waitFor(() => expect(mocks.request).toHaveBeenCalledWith("local", "update-memory", { enabled: false }));
  expect(useAppStore.getState().conversations[0]).toMatchObject({ memoryMode: "polluted", memoryPolluted: true });
  expect(screen.queryByText("外部上下文已隔离")).toBeNull();
  expect(screen.queryByRole("button", { name: "重新启用" })).toBeNull();
});

it("uses the inverse external-context setting and keeps it disabled while the feature is off", async () => {
  mocks.request.mockImplementation(async (_host, action, payload) => action === "read-memory" ? memory(true, true) : memory(true, payload.disable_on_external_context));
  render(<PersonalizationTab />);
  const external = await screen.findByRole("switch", { name: "允许从使用工具的聊天中生成记忆" });
  expect(external.getAttribute("aria-checked")).toBe("false"); fireEvent.click(external);
  await waitFor(() => expect(mocks.request).toHaveBeenCalledWith("local", "update-memory", { disable_on_external_context: false }));
});

it("binds pending writes to the selected host across host and conversation changes", async () => {
  const saved = deferred<ReturnType<typeof memory>>();
  mocks.request.mockImplementation(async (_host, action) => action === "update-memory" ? saved.promise : memory());
  render(<PersonalizationTab />);
  fireEvent.click(await screen.findByRole("switch", { name: "启用 MiniCode 记忆" }));
  await selectRemote();
  await waitFor(() => expect(mocks.request).toHaveBeenCalledWith("ssh-lab", "read-memory"));
  act(() => useAppStore.setState({ conversationId: "other-task", workingDirectory: "C:/other", draft: "other authored draft" }));
  await act(async () => saved.resolve(memory(false)));
  expect(screen.getByRole("switch", { name: "启用 MiniCode 记忆" }).getAttribute("aria-checked")).toBe("true");
  expect(mocks.request.mock.calls.filter(call => call[1] === "update-memory")).toEqual([["local", "update-memory", { enabled: false }]]);
  expect(useAppStore.getState()).toMatchObject({ conversationId: "other-task", workingDirectory: "C:/other", draft: "other authored draft" });
});

it("keeps the saved memory value when a read started during the write returns after revisiting settings", async () => {
  const saved = deferred<ReturnType<typeof memory>>();
  const stale = deferred<ReturnType<typeof memory>>();
  let reads = 0;
  mocks.request.mockImplementation(async (_host, action) => action === "update-memory" ? saved.promise
    : action === "read-memory" && ++reads > 1 ? stale.promise : memory());
  const view = render(<PersonalizationTab />);
  fireEvent.click(await screen.findByRole("switch", { name: "启用 MiniCode 记忆" }));
  view.rerender(<PersonalizationTab active={false} />);
  view.rerender(<PersonalizationTab active />);
  await waitFor(() => expect(reads).toBe(2));
  await act(async () => saved.resolve(memory(false)));
  await act(async () => stale.resolve(memory(true)));
  expect(screen.getByRole("switch", { name: "启用 MiniCode 记忆" }).getAttribute("aria-checked")).toBe("false");
  expect(screen.getByRole("switch", { name: "启用 MiniCode 记忆" })).toHaveProperty("disabled", false);
  expect(mocks.request.mock.calls.filter(([, action]) => action === "update-memory")).toEqual([["local", "update-memory", { enabled: false }]]);
});

it("keeps feature and generate/use values separate in the displayed master switch", async () => {
  const payload = memory(false); payload.memories.generate_memories = true; payload.memories.use_memories = true;
  mocks.request.mockResolvedValue(payload);
  render(<PersonalizationTab />);
  expect((await screen.findByRole("switch", { name: "启用 MiniCode 记忆" })).getAttribute("aria-checked")).toBe("false");
  expect(screen.getByRole("switch", { name: "允许从使用工具的聊天中生成记忆" })).toHaveProperty("disabled", true);
});

it("opens selected-host instructions as a detail page and returns only after save succeeds", async () => {
  const saved = deferred<ReturnType<typeof instructions>>();
  mocks.request.mockImplementation(async (_host, action) => action === "read-memory" ? memory() : action === "update-instructions" ? saved.promise : instructions("original instruction"));
  render(<PersonalizationTab />);
  fireEvent.click(screen.getByRole("button", { name: "编辑 MiniCode 自定义指令" }));
  const editor = await screen.findByRole("textbox", { name: "自定义指令" });
  fireEvent.change(editor, { target: { value: "edited instruction" } }); fireEvent.keyDown(editor, { key: "s", ctrlKey: true });
  expect(screen.getByRole("button", { name: "保存中" })).toHaveProperty("disabled", true);
  expect(screen.getByRole("button", { name: "返回" })).toHaveProperty("disabled", true);
  expect(mocks.request).toHaveBeenCalledWith("local", "update-instructions", { instructions: "edited instruction" });
  await act(async () => saved.resolve(instructions("edited instruction")));
  expect(await screen.findByRole("button", { name: "编辑 MiniCode 自定义指令" })).toBeTruthy();
});

it("keeps a failed instruction draft across hidden settings and task changes until explicit cancel", async () => {
  mocks.request.mockImplementation(async (_host, action) => { if (action === "update-instructions") throw new Error("read-only config"); return action === "read-memory" ? memory() : instructions("original instruction"); });
  const view = render(<PersonalizationTab />);
  fireEvent.click(screen.getByRole("button", { name: "编辑 MiniCode 自定义指令" }));
  fireEvent.change(await screen.findByRole("textbox", { name: "自定义指令" }), { target: { value: "keep unsaved instruction" } });
  fireEvent.click(screen.getByRole("button", { name: "保存", exact: true }));
  expect(await screen.findByRole("alert")).toHaveProperty("textContent", "无法保存自定义指令");
  view.rerender(<PersonalizationTab active={false} />); act(() => useAppStore.setState({ conversationId: "another-task" })); view.rerender(<PersonalizationTab active />);
  expect(screen.getByRole("textbox", { name: "自定义指令" })).toHaveProperty("value", "keep unsaved instruction");
  mocks.confirm.mockResolvedValueOnce(false);
  fireEvent.click(screen.getByRole("button", { name: "取消" }));
  await waitFor(() => expect(mocks.confirm).toHaveBeenCalledTimes(1));
  expect(screen.getByRole("textbox", { name: "自定义指令" })).toHaveProperty("value", "keep unsaved instruction");
  mocks.confirm.mockResolvedValueOnce(true);
  fireEvent.click(screen.getByRole("button", { name: "取消" }));
  expect(await screen.findByRole("button", { name: "编辑 MiniCode 自定义指令" })).toBeTruthy();
  expect(mocks.confirm).toHaveBeenCalledTimes(2);
});

it("confirms deletion for the captured host without sending conversation memory-mode commands", async () => {
  mocks.confirm.mockImplementation(async (opts?: { onConfirm?: () => Promise<string | void> | string | void }) => {
    const failure = await opts?.onConfirm?.();
    return !failure;
  });
  render(<PersonalizationTab />); await selectRemote();
  fireEvent.click(await screen.findByRole("button", { name: "删除", exact: true }));
  await waitFor(() => expect(mocks.request).toHaveBeenCalledWith("ssh-lab", "reset-memory", { confirmed: true }));
  expect(mocks.confirm).toHaveBeenCalledWith(expect.objectContaining({ message: "这会删除 Lab host 上的全部 MiniCode 记忆。" }));
  expect(mocks.request.mock.calls.some(call => String(call[1]).includes("memory_mode"))).toBe(false);
  expect(mocks.toast).toHaveBeenCalledWith("MiniCode 记忆已删除", "success");
});

it("replaces stale controls with the actual host read error and retries the same owner", async () => {
  const view = render(<PersonalizationTab />);
  await screen.findByRole("switch", { name: "启用 MiniCode 记忆" });
  mocks.request.mockRejectedValueOnce(new Error("Selected host disconnected"));
  view.rerender(<PersonalizationTab active={false} />); view.rerender(<PersonalizationTab active />);
  expect(await screen.findByRole("alert")).toHaveProperty("textContent", expect.stringContaining("Selected host disconnected"));
  expect(screen.queryByRole("switch", { name: "启用 MiniCode 记忆" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "重试" }));
  await screen.findByRole("switch", { name: "启用 MiniCode 记忆" });
  expect(mocks.request.mock.calls.at(-1)).toEqual(["local", "read-memory"]);
});

it("loads a new shared host while the instruction page was hidden and keeps each host's authored draft", async () => {
  mocks.request.mockImplementation(async (host, action) => action === "read-memory" ? memory() : instructions(`${host} original instructions`));
  const view = render(<PersonalizationTab />);
  fireEvent.click(screen.getByRole("button", { name: "编辑 MiniCode 自定义指令" }));
  const localEditor = await screen.findByRole("textbox", { name: "自定义指令" });
  await waitFor(() => expect(localEditor).toHaveProperty("value", "local original instructions"));
  fireEvent.change(localEditor, { target: { value: "local authored draft" } });
  view.rerender(<PersonalizationTab active={false} />);
  act(() => useSettingsHostStore.getState().selectHost("ssh-lab"));
  view.rerender(<PersonalizationTab active />);
  await waitFor(() => expect(screen.getByRole("textbox", { name: "自定义指令" })).toHaveProperty("value", "ssh-lab original instructions"));
  expect(mocks.request).toHaveBeenCalledWith("ssh-lab", "read-instructions");
  fireEvent.change(screen.getByRole("textbox", { name: "自定义指令" }), { target: { value: "remote authored draft" } });
  view.rerender(<PersonalizationTab active={false} />);
  act(() => useSettingsHostStore.getState().selectHost("local"));
  view.rerender(<PersonalizationTab active />);
  await waitFor(() => expect(screen.getByRole("textbox", { name: "自定义指令" })).toHaveProperty("value", "local authored draft"));
  view.rerender(<PersonalizationTab active={false} />);
  act(() => useSettingsHostStore.getState().selectHost("ssh-lab"));
  view.rerender(<PersonalizationTab active />);
  await waitFor(() => expect(screen.getByRole("textbox", { name: "自定义指令" })).toHaveProperty("value", "remote authored draft"));
  expect(mocks.request.mock.calls.filter(([, action]) => action === "update-instructions")).toEqual([]);
  expect(useAppStore.getState().draft).toBe("unsent chat draft");
});

it("protects host changes with the current draft and ignores an obsolete discard response", async () => {
  const guard = { current: null as InstructionsNavigation | null };
  const first = deferred<boolean>();
  mocks.confirm.mockReturnValueOnce(first.promise).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  mocks.request.mockImplementation(async (host, action) => action === "read-memory" ? memory() : instructions(host + " original"));
  const changeHost = (host: string) => guard.current!.request(() => useSettingsHostStore.getState().selectHost(host), "host");
  render(<PersonalizationTab instructionsNavigation={guard} />);
  expect(guard.current).toBeNull();
  fireEvent.click(await screen.findByRole("button", { name: "编辑 MiniCode 自定义指令" }));
  const editor = await screen.findByRole("textbox", { name: "自定义指令" });
  fireEvent.change(editor, { target: { value: "unsaved" } });
  act(() => { changeHost("ssh-lab"); changeHost("ssh-lab"); });
  expect(mocks.confirm).toHaveBeenCalledOnce();
  fireEvent.change(editor, { target: { value: "newer draft" } });
  await act(async () => { first.resolve(true); await first.promise; });
  expect(useSettingsHostStore.getState().selectedHostId).toBe("local");
  expect(editor).toHaveProperty("value", "newer draft");
  await act(async () => { changeHost("ssh-lab"); });
  expect(useSettingsHostStore.getState().selectedHostId).toBe("local");
  expect(editor).toHaveProperty("value", "newer draft");
  await act(async () => { changeHost("ssh-lab"); });
  await waitFor(() => expect(screen.getByRole("textbox", { name: "自定义指令" })).toHaveProperty("value", "ssh-lab original"));
  await act(async () => { changeHost("local"); });
  await waitFor(() => expect(screen.getByRole("textbox", { name: "自定义指令" })).toHaveProperty("value", "local original"));
  expect(mocks.confirm).toHaveBeenCalledTimes(3);
  expect(mocks.request.mock.calls.some(([, action]) => action === "update-instructions")).toBe(false);
});

it("uses an explicit Edit button that keeps row copy non-interactive and restores focus on return", async () => {
  render(<PersonalizationTab />);
  const editButton = await screen.findByRole("button", { name: "编辑 MiniCode 自定义指令" });
  expect(editButton.textContent).toBe("编辑");
  expect(editButton.classList.contains("settings-action-button")).toBe(true);
  expect(document.querySelector(".personalization-instructions-open")).toBeNull();

  fireEvent.click(screen.getByText("MiniCode 指令"));
  expect(screen.queryByRole("textbox", { name: "自定义指令" })).toBeNull();

  const entry = screen.getByText("MiniCode 指令").closest<HTMLElement>(".personalization-instructions-entry")!;
  const learnMore = entry.querySelector<HTMLAnchorElement>("a.personalization-learn-more")!;
  expect(learnMore.textContent).toBe("了解更多");
  expect(learnMore.getAttribute("href")).toBe("https://developers.openai.com/codex/guides/agents-md/#create-global-guidance");
  fireEvent.click(learnMore);
  expect(screen.queryByRole("textbox", { name: "自定义指令" })).toBeNull();

  fireEvent.click(editButton);
  expect(await screen.findByRole("textbox", { name: "自定义指令" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "返回" }));
  const restored = await screen.findByRole("button", { name: "编辑 MiniCode 自定义指令" });
  expect(document.activeElement).toBe(restored);
});

it("ignores IME Ctrl+Enter and Meta+S composition events without saving or closing the instructions editor", async () => {
  const draft = "尚在组合输入的完整中文自定义指令\n第二行应保留";
  render(<PersonalizationTab />);
  fireEvent.click(await screen.findByRole("button", { name: "编辑 MiniCode 自定义指令" }));
  const editor = await screen.findByRole("textbox", { name: "自定义指令" }) as HTMLTextAreaElement;
  await waitFor(() => expect(editor.value).toBe("original instruction"));
  fireEvent.change(editor, { target: { value: draft } });
  editor.focus();

  for (const composition of [{ isComposing: true }, { isComposing: false, keyCode: 229 }] as const) {
    for (const keyInit of [{ key: "Enter", ctrlKey: true }, { key: "s", metaKey: true }] as const) {
      expect(fireEvent.keyDown(editor, { ...keyInit, ...composition })).toBe(true);
      expect(screen.getByRole("textbox", { name: "自定义指令" })).toBe(editor);
      expect(editor.value).toBe(draft);
      expect(document.activeElement).toBe(editor);
      expect(mocks.request.mock.calls.filter(([, action]) => action === "update-instructions")).toEqual([]);
      expect(mocks.toast).not.toHaveBeenCalled();
    }
  }

  expect(fireEvent.keyDown(editor, { key: "Enter", ctrlKey: true, isComposing: false })).toBe(false);
  await waitFor(() => expect(mocks.request).toHaveBeenCalledWith("local", "update-instructions", { instructions: draft }));
  expect(mocks.request.mock.calls.filter(([, action]) => action === "update-instructions")).toHaveLength(1);
});

it("FE-PERSONALIZATION-SAVE-ERROR-PRESENTATION hides raw IPC and path details from alerts/toasts while preserving draft and retry", async () => {
  const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  const authored = "保持自定义指令内容\n恢复文件障碍后直接重试";
  try {
    mocks.request.mockImplementation(async (_host, action, payload) => {
      if (action === "read-memory") return memory();
      if (action === "read-instructions") return instructions("original instruction");
      if (action === "update-instructions") {
        throw new Error("Error invoking remote method 'minicode:settings:request': Error: 无法保存自定义指令：[Errno 21] Is a directory: '/audit/profile/config/AGENTS.md'");
      }
      return payload;
    });

    const view = render(<PersonalizationTab />);
    fireEvent.click(await screen.findByRole("button", { name: "编辑 MiniCode 自定义指令" }));
    const editor = await screen.findByRole("textbox", { name: "自定义指令" }) as HTMLTextAreaElement;
    await waitFor(() => expect(editor.value).toBe("original instruction"));
    fireEvent.change(editor, { target: { value: authored } });
    fireEvent.click(screen.getByRole("button", { name: "保存", exact: true }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("无法保存自定义指令");
    expect(alert.textContent).not.toMatch(/Error invoking remote method|Errno|AGENTS\.md|Is a directory/);
    expect(mocks.toast).toHaveBeenCalledWith("无法保存自定义指令", "error");
    expect(mocks.toast.mock.calls[0][0]).not.toMatch(/Error invoking remote method|Errno|AGENTS\.md/);
    expect(errSpy).toHaveBeenCalled();

    // Hiding and returning retains draft and localized error
    view.rerender(<PersonalizationTab active={false} />);
    view.rerender(<PersonalizationTab active />);
    expect((screen.getByRole("textbox", { name: "自定义指令" }) as HTMLTextAreaElement).value).toBe(authored);
    expect(screen.getByRole("alert").textContent).toBe("无法保存自定义指令");

    // Remove filesystem obstacle and retry directly: succeeds, writes authored instructions, restores edit button focus
    mocks.request.mockImplementation(async (_host, action, payload) =>
      action === "read-memory" ? memory()
        : action === "read-instructions" ? instructions("original instruction")
        : action === "update-instructions" ? instructions(payload.instructions) : {});
    fireEvent.click(screen.getByRole("button", { name: "保存", exact: true }));
    const editBtn = await screen.findByRole("button", { name: "编辑 MiniCode 自定义指令" });
    expect(mocks.toast).toHaveBeenCalledWith("说明更新成功", "success");
    expect(document.activeElement).toBe(editBtn);
  } finally {
    errSpy.mockRestore();
  }
});

it("FE-SETTINGS-PRIMARY-WHERE-DEFAULT-REGRESSION renders non-zero specificity primary Save defaults in shared-controls.css", async () => {
  const { readFileSync } = await import("node:fs");
  const { resolve } = await import("node:path");
  const sharedCss = readFileSync(resolve(process.cwd(), "src/styles/shared-controls.css"), "utf8");
  const baseIdx = sharedCss.search(/\.settings-action-button\s*\{/);
  const primaryMatch = /\.settings-action-button:where\(\[data-primary="true"\]\)\s*\{[^}]*border-color:\s*var\(--codex-border-default\);[^}]*background:\s*var\(--text-primary\);[^}]*color:\s*var\(--surface-page\);/s.exec(sharedCss);
  expect(baseIdx).toBeGreaterThanOrEqual(0);
  expect(primaryMatch).not.toBeNull();
  expect(primaryMatch!.index).toBeGreaterThan(baseIdx);

  render(<PersonalizationTab />);
  fireEvent.click(await screen.findByRole("button", { name: "编辑 MiniCode 自定义指令" }));
  const editor = await screen.findByRole("textbox", { name: "自定义指令" }) as HTMLTextAreaElement;
  await waitFor(() => expect(editor.value).toBe("original instruction"));
  fireEvent.change(editor, { target: { value: "updated authored instruction" } });

  const saveBtn = screen.getByRole("button", { name: "保存", exact: true });
  expect(saveBtn.className).toContain("settings-action-button");
  expect(saveBtn.getAttribute("data-primary")).toBe("true");
  expect(saveBtn.hasAttribute("disabled")).toBe(false);
});

// Wxn8.eY/eV: instructions=codex with localInstructionsOnly uses the local
// textarea. Source/preview is a separate, gated instructions=agents-md editor.
it("SETTINGS-05: reads only on Edit and shows the override next to the unmodified Markdown source", async () => {
  mocks.request.mockImplementation(async (_host, action) =>
    action === "read-memory"
      ? memory()
      : action === "read-instructions"
        ? {
            instructions: "# Coding Rules\n\n- Always run `vitest`",
            path: "/Users/me/.minicode/AGENTS.md",
            exists: true,
            hasOverride: true,
            overridePath: "/Users/me/.minicode/AGENTS.override.md",
          }
        : {},
  );
  render(<PersonalizationTab active />);
  const edit = await screen.findByRole("button", { name: "编辑 MiniCode 自定义指令" });
  const reads = () => mocks.request.mock.calls.filter(([, action]) => action === "read-instructions");
  expect(reads()).toHaveLength(0);
  expect(screen.queryByTestId("personalization-override-warning")).toBeNull();
  fireEvent.click(edit);
  const banner = await screen.findByTestId("personalization-override-warning");
  expect(banner.textContent).toBe("这些说明已被 AGENTS.override.md 覆盖");
  expect(banner.querySelector("svg")).toBeTruthy();
  expect(banner.classList.contains("personalization-editor-error")).toBe(false);
  const editor = screen.getByRole("textbox", { name: "自定义指令" }) as HTMLTextAreaElement;
  expect(editor.value).toBe("# Coding Rules\n\n- Always run `vitest`");
  expect(editor.rows).toBe(13);
  expect(editor.closest(".personalization-editor-fields")?.firstElementChild).toBe(banner);
  expect(screen.queryByRole("tab")).toBeNull();
  expect(screen.queryByRole("button", { name: /查看源代码|查看预览/ })).toBeNull();
  expect(screen.getByRole("link", { name: "了解更多" }).getAttribute("href"))
    .toBe("https://developers.openai.com/codex/guides/agents-md/#create-global-guidance");
  expect(screen.getByRole("button", { name: "保存" })).toHaveProperty("disabled", true);
  fireEvent.click(screen.getByRole("button", { name: "返回" }));
  await screen.findByRole("button", { name: "编辑 MiniCode 自定义指令" });
  expect(mocks.confirm).not.toHaveBeenCalled();
  expect(reads()).toHaveLength(1);
  expect(screen.queryByTestId("personalization-override-warning")).toBeNull();
});

it("keeps the instruction text and disabled actions during a write without re-reading on success", async () => {
  const saved = deferred<ReturnType<typeof instructions>>();
  mocks.request.mockImplementation(async (_host, action) => action === "read-memory" ? memory()
    : action === "update-instructions" ? saved.promise : instructions("before"));
  render(<PersonalizationTab />);
  fireEvent.click(await screen.findByRole("button", { name: "编辑 MiniCode 自定义指令" }));
  const editor = await screen.findByRole("textbox", { name: "自定义指令" });
  fireEvent.change(editor, { target: { value: "after" } });
  fireEvent.click(screen.getByRole("button", { name: "保存" }));
  const saving = screen.getByRole("button", { name: "保存中" });
  expect(saving.textContent).toBe("保存");
  expect(saving.hasAttribute("disabled")).toBe(true);
  expect(screen.getByRole("button", { name: "取消" })).toHaveProperty("disabled", true);
  expect(editor).toHaveProperty("disabled", true);
  expect(editor).toHaveProperty("value", "after");
  await act(async () => saved.resolve(instructions("after")));
  await screen.findByRole("button", { name: "编辑 MiniCode 自定义指令" });
  expect(mocks.request.mock.calls.filter(([, action]) => action.endsWith("-instructions"))).toEqual([
    ["local", "read-instructions"], ["local", "update-instructions", { instructions: "after" }],
  ]);
});

it("offers a localized retry when the first read fails, without displaying host or path details", async () => {
  let attempts = 0;
  mocks.request.mockImplementation(async (_host, action) => {
    if (action === "read-memory") return memory();
    if (!attempts++) throw new Error("IPC failure: /private/profile/AGENTS.md");
    return instructions("recovered");
  });
  render(<PersonalizationTab />);
  fireEvent.click(screen.getByRole("button", { name: "编辑 MiniCode 自定义指令" }));
  const error = await screen.findByRole("alert");
  expect(error.textContent).toContain("说明加载失败");
  expect(error.textContent).not.toMatch(/IPC failure|private|AGENTS\.md/);
  expect(screen.getByRole("button", { name: "保存" })).toHaveProperty("disabled", true);
  fireEvent.click(screen.getByRole("button", { name: "重试" }));
  expect(await screen.findByRole("textbox", { name: "自定义指令" })).toHaveProperty("value", "recovered");
  expect(screen.queryByRole("alert")).toBeNull();
  expect(attempts).toBe(2);
});
