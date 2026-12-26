// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DesktopPetState } from "../desktop/runtime";
import { useAppStore } from "../stores";
import { SourcePetsTab } from "./SourcePetsTab";

const holder = vi.hoisted(() => ({ runtime: null as unknown }));
vi.mock("../desktop/runtime", async load => ({ ...await load<Record<string, unknown>>(), desktop: () => holder.runtime }));
let state: DesktopPetState;
let changed: (next: DesktopPetState) => void;
let api: {
  getState: ReturnType<typeof vi.fn>; refresh: ReturnType<typeof vi.fn>; update: ReturnType<typeof vi.fn>;
  setOpenAvatarOverlayShortcut: ReturnType<typeof vi.fn>; updateCustomPet: ReturnType<typeof vi.fn>;
  toggleMini: ReturnType<typeof vi.fn>; openFolder: ReturnType<typeof vi.fn>; getSprite: ReturnType<typeof vi.fn>; onStateChanged: ReturnType<typeof vi.fn>;
};
beforeEach(() => {
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  state = { pets: [{ id: "codex", displayName: "Codex", description: "The original Codex companion.", assetRef: "codex", spriteVersionNumber: 2, updatedAt: 0 },
    { id: "dewey", displayName: "Dewey", description: "A calm companion", assetRef: "dewey", spriteVersionNumber: 2, updatedAt: 0 }],
    selectedPetId: "codex", size: 112, miniOpen: false, petVisible: true, petVisibility: "always-visible",
    openAvatarOverlayShortcut: null, openAvatarOverlayShortcutActive: false, openAvatarOverlayShortcutError: "",
    petDirectory: "C:/private-minicode/pets", reducedMotion: false, mutedConversationIds: [],
    activity: { running: false, waiting: false, failed: false, review: false, tasks: [] }, issues: [] };
  api = {
    getState: vi.fn(async () => state), refresh: vi.fn(async () => state),
    update: vi.fn(async patch => { state = { ...state, ...patch }; return state; }),
    setOpenAvatarOverlayShortcut: vi.fn(async (shortcut: string | null) => {
      state = { ...state, openAvatarOverlayShortcut: shortcut, openAvatarOverlayShortcutActive: Boolean(shortcut), openAvatarOverlayShortcutError: "" };
      return state;
    }),
    updateCustomPet: vi.fn(async ({ id }: { id: string }) => {
      state = { ...state, pets: state.pets.map((p) => (p.id === id ? { ...p, spriteVersionNumber: 2, upgradeDirectoryPath: undefined } : p)) };
      return { upgraded: true, id, state };
    }),
    toggleMini: vi.fn(async () => { state = { ...state, miniOpen: !state.miniOpen }; return state; }),
    openFolder: vi.fn(async () => {}), getSprite: vi.fn(async () => "data:image/webp;base64,fixture"),
    onStateChanged: vi.fn(callback => { changed = callback; return vi.fn(); }),
  };
  holder.runtime = { pets: api };
  useAppStore.setState({ draft: "Keep original workspace draft", workingDirectory: "C:/original-workspace" });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it("connects the preview cards, Show/Hide Mini, Customize and Reset to their actual preferences", async () => {
  const create = vi.fn(async () => {});
  render(<SourcePetsTab onCreatePet={create} />);
  expect((await screen.findByRole("button", { name: "Codex The original Codex companion." })).getAttribute("aria-pressed")).toBe("true");
  fireEvent.click(screen.getByRole("button", { name: "Dewey A calm companion" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Dewey A calm companion" }).getAttribute("aria-pressed")).toBe("true"));
  expect(api.update).toHaveBeenCalledWith({ selectedPetId: "dewey" });
  expect(state.miniOpen).toBe(false);
  expect(screen.queryByRole("slider")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "自定义", exact: true }));
  const dialog = screen.getByRole("dialog", { name: "自定义智能伙伴" });
  expect(screen.getByRole("button", { name: "重置" })).toHaveProperty("disabled", true);
  fireEvent.change(screen.getByRole("slider", { name: "智能伙伴大小" }), { target: { value: "180" } });
  await waitFor(() => expect(api.update).toHaveBeenCalledWith({ size: 180 }));
  await waitFor(() => expect(screen.getByRole("slider", { name: "智能伙伴大小" })).toHaveProperty("value", "180"));
  fireEvent.click(screen.getByRole("button", { name: "重置" }));
  await waitFor(() => expect(screen.getByRole("slider", { name: "智能伙伴大小" })).toHaveProperty("value", "112"));
  fireEvent.keyDown(dialog, { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "显示迷你界面" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "隐藏迷你界面" })).toHaveProperty("disabled", false));
  expect(api.toggleMini).toHaveBeenCalledExactlyOnceWith();
  expect(state).toMatchObject({ selectedPetId: "dewey", size: 112, miniOpen: true });
  fireEvent.click(screen.getByRole("button", { name: "隐藏迷你界面" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "显示迷你界面" })).toHaveProperty("disabled", false));
  expect(api.toggleMini).toHaveBeenCalledTimes(2);
  expect(state).toMatchObject({ selectedPetId: "dewey", size: 112, miniOpen: false });
  expect(api.update).not.toHaveBeenCalledWith({ petVisible: true });
  expect(api.update).not.toHaveBeenCalledWith({ petVisible: false });
  await waitFor(() => expect(screen.getByRole("button", { name: "打开文件夹" })).toHaveProperty("disabled", false));
  fireEvent.click(screen.getByRole("button", { name: "打开文件夹" }));
  await waitFor(() => expect(api.openFolder).toHaveBeenCalledOnce());
  await waitFor(() => expect(screen.getByRole("button", { name: "刷新" })).toHaveProperty("disabled", false));
  fireEvent.click(screen.getByRole("button", { name: "刷新" }));
  await waitFor(() => expect(api.refresh).toHaveBeenCalledOnce());
  await waitFor(() => expect(screen.getByRole("button", { name: "创建智能伙伴" })).toHaveProperty("disabled", false));
  fireEvent.click(screen.getByRole("button", { name: "创建智能伙伴" }));
  await waitFor(() => expect(create).toHaveBeenCalledOnce());
  expect(useAppStore.getState()).toMatchObject({ draft: "Keep original workspace draft", workingDirectory: "C:/original-workspace" });
});

it("loads only the active page and applies real broadcasts from other windows", async () => {
  const view = render(<SourcePetsTab active={false} onCreatePet={vi.fn()} />);
  expect(api.getState).not.toHaveBeenCalled(); expect(api.onStateChanged).not.toHaveBeenCalled();
  view.rerender(<SourcePetsTab onCreatePet={vi.fn()} />);
  await screen.findByRole("button", { name: "Codex The original Codex companion." });
  act(() => changed({ ...state, selectedPetId: "dewey", size: 200, miniOpen: true }));
  expect(screen.getByRole("button", { name: "Dewey A calm companion" }).getAttribute("aria-pressed")).toBe("true");
  expect(screen.getByRole("button", { name: "隐藏迷你界面" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "显示迷你界面" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "自定义", exact: true }));
  expect(screen.getByRole("slider", { name: "智能伙伴大小" })).toHaveProperty("value", "200");
  view.rerender(<SourcePetsTab active={false} onCreatePet={vi.fn()} />);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(api.onStateChanged.mock.results[0].value).toHaveBeenCalledOnce();
});

it("preserves an unsuccessful selection and reports actual preparation or manifest errors", async () => {
  state.issues = ["C:/private-minicode/pets/broken/pet.json: invalid JSON"];
  api.update.mockRejectedValueOnce(new Error("Actual preference write error"));
  render(<SourcePetsTab onCreatePet={vi.fn(async () => { throw new Error("Reference image editing is unavailable"); })} />);
  await screen.findByRole("button", { name: "Codex The original Codex companion." });
  expect(screen.getByText(/broken\/pet.json: invalid JSON/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Dewey A calm companion" }));
  expect(await screen.findByText(/Actual preference write error/)).toBeTruthy();
  expect(screen.getByRole("button", { name: "Codex The original Codex companion." }).getAttribute("aria-pressed")).toBe("true");
  fireEvent.click(screen.getByRole("button", { name: "创建智能伙伴" }));
  expect(await screen.findByText(/Reference image editing is unavailable/)).toBeTruthy();
  expect(screen.queryByText("已创建智能伙伴")).toBeNull();
});

it("uses the native Mini artwork in both previews and skips writes when reselecting the active tile", async () => {
  const view = render(<SourcePetsTab onCreatePet={vi.fn()} />);
  const selected = await screen.findByRole("button", { name: "Codex The original Codex companion." });
  const bars = view.container.querySelectorAll(".settings-pet-mini-bar");
  expect(bars).toHaveLength(2);
  for (const bar of bars) {
    expect(bar.getAttribute("aria-hidden")).toBe("true");
    expect(bar.querySelector("button")).toBeNull();
    expect(Array.from(bar.querySelectorAll("svg"), svg => [svg.dataset.sourceIcon, svg.getAttribute("width")])).toEqual([
      ["square-and-pencil-light-20", "20"],
      ["voice-regular-16", "16"],
      ["chevron-down-md-light-20", "20"],
    ]);
  }
  fireEvent.click(selected);
  expect(api.update).not.toHaveBeenCalled();
  const none = screen.getByRole("button", { name: "无 轻量级 Codex 小伙伴" });
  fireEvent.click(none);
  await waitFor(() => expect(none.getAttribute("aria-pressed")).toBe("true"));
  fireEvent.click(none);
  expect(api.update).toHaveBeenCalledExactlyOnceWith({ selectedPetId: null });
});

it("selects None independently of Mini visibility and keeps the existing size", async () => {
  state.size = 180; state.miniOpen = true;
  const view = render(<SourcePetsTab onCreatePet={vi.fn()} />);
  await screen.findByRole("button", { name: "Codex The original Codex companion." });
  expect(view.container.querySelector(".settings-pet-preview")).toBeTruthy();
  fireEvent.click(await screen.findByRole("button", { name: "无 轻量级 Codex 小伙伴" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "无 轻量级 Codex 小伙伴" }).getAttribute("aria-pressed")).toBe("true"));
  expect(api.update).toHaveBeenCalledExactlyOnceWith({ selectedPetId: null });
  expect(state).toMatchObject({ selectedPetId: null, size: 180, petVisible: true, miniOpen: true });
  expect(view.container.querySelector(".settings-pet-preview")).toBeNull();
  expect(screen.queryByRole("button", { name: "自定义", exact: true })).toBeNull();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(api.toggleMini).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "隐藏迷你界面" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "显示迷你界面" })).toHaveProperty("disabled", false));
  expect(api.toggleMini).toHaveBeenCalledOnce();
  expect(state).toMatchObject({ selectedPetId: null, size: 180, petVisible: true, miniOpen: false });
  fireEvent.click(screen.getByRole("button", { name: "显示迷你界面" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "隐藏迷你界面" })).toHaveProperty("disabled", false));
  expect(api.toggleMini).toHaveBeenCalledTimes(2);
  expect(state).toMatchObject({ selectedPetId: null, size: 180, petVisible: true, miniOpen: true });
  expect(api.update).toHaveBeenCalledExactlyOnceWith({ selectedPetId: null });
  fireEvent.click(screen.getByRole("button", { name: "Dewey A calm companion" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Dewey A calm companion" }).getAttribute("aria-pressed")).toBe("true"));
  expect(view.container.querySelector(".settings-pet-preview")).toBeTruthy();
  expect(screen.getByRole("button", { name: "自定义", exact: true })).toHaveProperty("disabled", false);
  expect(state).toMatchObject({ selectedPetId: "dewey", size: 180, petVisible: true, miniOpen: true });
});

it("keeps the toolbar visibility toggle synchronized with broadcasts before the initial snapshot resolves", async () => {
  const initialState = state;
  let resolveInitial!: (next: DesktopPetState) => void;
  api.getState.mockReturnValueOnce(new Promise<DesktopPetState>(resolve => { resolveInitial = resolve; }));
  const toolbar = render(<div data-testid="pets-toolbar" />);
  const toolbarHost = screen.getByTestId("pets-toolbar");
  const view = render(<SourcePetsTab toolbarHost={toolbarHost} onCreatePet={vi.fn()} />);
  expect(screen.getByRole("button", { name: "显示迷你界面" })).toHaveProperty("disabled", true);
  act(() => { state = { ...state, selectedPetId: "dewey", size: 200, miniOpen: true }; changed(state); });
  expect(toolbarHost.contains(screen.getByRole("button", { name: "隐藏迷你界面" }))).toBe(true);
  await act(async () => { resolveInitial(initialState); });
  expect(screen.getByRole("button", { name: "隐藏迷你界面" })).toHaveProperty("disabled", false);
  expect(screen.queryByRole("button", { name: "显示迷你界面" })).toBeNull();
  expect(screen.getByRole("button", { name: "Dewey A calm companion" }).getAttribute("aria-pressed")).toBe("true");
  fireEvent.click(screen.getByRole("button", { name: "自定义", exact: true }));
  expect(screen.getByRole("slider", { name: "智能伙伴大小" })).toHaveProperty("value", "200");
  act(() => { state = { ...state, miniOpen: false }; changed(state); });
  expect(toolbarHost.contains(screen.getByRole("button", { name: "显示迷你界面" }))).toBe(true);
  act(() => { state = { ...state, miniOpen: true }; changed(state); });
  expect(toolbarHost.contains(screen.getByRole("button", { name: "隐藏迷你界面" }))).toBe(true);
  expect(api.toggleMini).not.toHaveBeenCalled();
  expect(api.update).not.toHaveBeenCalled();
  view.unmount();
  expect(api.onStateChanged.mock.results[0].value).toHaveBeenCalledOnce();
  toolbar.unmount();
});

it("unmounts the customizer on an external None selection and restores a custom pet without reopening it", async () => {
  state = { ...state, size: 180, miniOpen: true, pets: [...state.pets,
    { id: "custom-pet", displayName: "Custom pet", description: "A local companion", spriteVersionNumber: 2, updatedAt: 0 }] };
  const view = render(<SourcePetsTab onCreatePet={vi.fn()} />);
  await screen.findByRole("button", { name: "Codex The original Codex companion." });
  fireEvent.click(screen.getByRole("button", { name: "自定义", exact: true }));
  expect(screen.getByRole("dialog", { name: "自定义智能伙伴" })).toBeTruthy();
  expect(document.body.style.overflow).toBe("hidden");
  act(() => { state = { ...state, selectedPetId: null }; changed(state); });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.queryByRole("slider")).toBeNull();
  expect(screen.queryByRole("button", { name: "自定义", exact: true })).toBeNull();
  expect(view.container.querySelector(".settings-pet-preview")).toBeNull();
  expect(document.body.style.overflow).not.toBe("hidden");
  expect(api.update).not.toHaveBeenCalled();
  expect(api.toggleMini).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Custom pet A local companion" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Custom pet A local companion" }).getAttribute("aria-pressed")).toBe("true"));
  expect(api.update).toHaveBeenCalledExactlyOnceWith({ selectedPetId: "custom-pet" });
  expect(view.container.querySelector(".settings-pet-preview")).toBeTruthy();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.queryByRole("slider")).toBeNull();
  expect(state).toMatchObject({ selectedPetId: "custom-pet", size: 180, petVisible: true, miniOpen: true });
  fireEvent.click(screen.getByRole("button", { name: "自定义", exact: true }));
  expect(screen.getByRole("slider", { name: "智能伙伴大小" })).toHaveProperty("value", "180");
});

it.each([{ size: 80, progress: "0%" }, { size: 224, progress: "100%" }])("keeps the accent-backed size range and reset at $size", async ({ size, progress }) => {
  render(<SourcePetsTab onCreatePet={vi.fn()} />);
  await screen.findByRole("button", { name: "Codex The original Codex companion." });
  fireEvent.click(screen.getByRole("button", { name: "自定义", exact: true }));
  const slider = screen.getByRole("slider", { name: "智能伙伴大小" }) as HTMLInputElement;
  expect({ min: slider.min, max: slider.max, step: slider.step }).toEqual({ min: "80", max: "224", step: "1" });
  fireEvent.change(slider, { target: { value: String(size) } });
  await waitFor(() => expect(slider).toHaveProperty("value", String(size)));
  expect(api.update).toHaveBeenCalledExactlyOnceWith({ size });
  expect(slider.style.background).toContain(`var(--accent-primary) ${progress}`);
  expect(slider.style.background).toContain(`var(--border-subtle) ${progress}`);
  await waitFor(() => expect(screen.getByRole("button", { name: "重置" })).toHaveProperty("disabled", false));
  fireEvent.click(screen.getByRole("button", { name: "重置" }));
  await waitFor(() => expect(slider).toHaveProperty("value", "112"));
  expect(api.update).toHaveBeenLastCalledWith({ size: 112 });
  expect(screen.getByRole("button", { name: "重置" })).toHaveProperty("disabled", true);
  expect(state).toMatchObject({ selectedPetId: "codex", size: 112, miniOpen: false });
});

it("keeps a newer visibility broadcast after an older toggle reply arrives", async () => {
  let resolveToggle!: (next: DesktopPetState) => void;
  api.toggleMini.mockReturnValueOnce(new Promise<DesktopPetState>(resolve => { resolveToggle = resolve; }));
  render(<SourcePetsTab onCreatePet={vi.fn()} />);
  await waitFor(() => expect(screen.getByRole("button", { name: "显示迷你界面" })).toHaveProperty("disabled", false));
  fireEvent.click(screen.getByRole("button", { name: "显示迷你界面" }));
  const earlierReply = { ...state, miniOpen: true };
  act(() => { state = earlierReply; changed(state); });
  expect(screen.getByRole("button", { name: "隐藏迷你界面" })).toHaveProperty("disabled", true);
  act(() => { state = { ...state, miniOpen: false, selectedPetId: "dewey", size: 200 }; changed(state); });
  expect(screen.getByRole("button", { name: "显示迷你界面" })).toHaveProperty("disabled", true);
  await act(async () => { resolveToggle(earlierReply); });
  expect(screen.getByRole("button", { name: "显示迷你界面" })).toHaveProperty("disabled", false);
  expect(screen.queryByRole("button", { name: "隐藏迷你界面" })).toBeNull();
  expect(screen.getByRole("button", { name: "Dewey A calm companion" }).getAttribute("aria-pressed")).toBe("true");
  fireEvent.click(screen.getByRole("button", { name: "自定义", exact: true }));
  expect(screen.getByRole("slider", { name: "智能伙伴大小" })).toHaveProperty("value", "200");
  expect(api.update).not.toHaveBeenCalled();
});

it("isolates toggle replies from a departed subscription and accepts the current reply without a broadcast", async () => {
  let resolveOld!: (next: DesktopPetState) => void;
  let resolveCurrent!: (next: DesktopPetState) => void;
  api.toggleMini.mockReturnValueOnce(new Promise<DesktopPetState>(resolve => { resolveOld = resolve; }))
    .mockReturnValueOnce(new Promise<DesktopPetState>(resolve => { resolveCurrent = resolve; }));
  const view = render(<SourcePetsTab onCreatePet={vi.fn()} />);
  await waitFor(() => expect(screen.getByRole("button", { name: "显示迷你界面" })).toHaveProperty("disabled", false));
  const oldBroadcast = changed;
  const earlierReply = { ...state, miniOpen: true };
  fireEvent.click(screen.getByRole("button", { name: "显示迷你界面" }));
  view.rerender(<SourcePetsTab active={false} onCreatePet={vi.fn()} />);
  expect(api.onStateChanged.mock.results[0].value).toHaveBeenCalledOnce();
  state = { ...state, selectedPetId: "dewey", size: 200 };
  view.rerender(<SourcePetsTab onCreatePet={vi.fn()} />);
  await waitFor(() => expect(screen.getByRole("button", { name: "显示迷你界面" })).toHaveProperty("disabled", false));
  expect(screen.getByRole("button", { name: "Dewey A calm companion" }).getAttribute("aria-pressed")).toBe("true");
  fireEvent.click(screen.getByRole("button", { name: "显示迷你界面" }));
  act(() => oldBroadcast(earlierReply));
  await act(async () => { resolveOld(earlierReply); });
  expect(screen.getByRole("button", { name: "显示迷你界面" })).toHaveProperty("disabled", true);
  expect(screen.getByRole("button", { name: "Dewey A calm companion" }).getAttribute("aria-pressed")).toBe("true");
  await act(async () => { state = { ...state, miniOpen: true }; resolveCurrent(state); });
  expect(screen.getByRole("button", { name: "隐藏迷你界面" })).toHaveProperty("disabled", false);
  expect(screen.getByRole("button", { name: "Dewey A calm companion" }).getAttribute("aria-pressed")).toBe("true");
  fireEvent.click(screen.getByRole("button", { name: "自定义", exact: true }));
  expect(screen.getByRole("slider", { name: "智能伙伴大小" })).toHaveProperty("value", "200");
  expect(api.toggleMini).toHaveBeenCalledTimes(2);
});

it("ignores errors from a departed toggle and retires its current toggle on unmount", async () => {
  let rejectOld!: (reason: Error) => void;
  let resolveCurrent!: (next: DesktopPetState) => void;
  api.toggleMini.mockReturnValueOnce(new Promise<DesktopPetState>((_resolve, reject) => { rejectOld = reject; }))
    .mockReturnValueOnce(new Promise<DesktopPetState>(resolve => { resolveCurrent = resolve; }));
  const view = render(<SourcePetsTab onCreatePet={vi.fn()} />);
  await waitFor(() => expect(screen.getByRole("button", { name: "显示迷你界面" })).toHaveProperty("disabled", false));
  fireEvent.click(screen.getByRole("button", { name: "显示迷你界面" }));
  view.rerender(<SourcePetsTab active={false} onCreatePet={vi.fn()} />);
  state = { ...state, miniOpen: true, selectedPetId: "dewey", size: 200 };
  view.rerender(<SourcePetsTab onCreatePet={vi.fn()} />);
  await waitFor(() => expect(screen.getByRole("button", { name: "隐藏迷你界面" })).toHaveProperty("disabled", false));
  await act(async () => { rejectOld(new Error("Previous page toggle failed")); });
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByRole("button", { name: "隐藏迷你界面" })).toHaveProperty("disabled", false);
  expect(screen.getByRole("button", { name: "Dewey A calm companion" }).getAttribute("aria-pressed")).toBe("true");
  fireEvent.click(screen.getByRole("button", { name: "隐藏迷你界面" }));
  const currentBroadcast = changed;
  view.unmount();
  expect(api.onStateChanged.mock.results[1].value).toHaveBeenCalledOnce();
  await act(async () => { currentBroadcast(state); resolveCurrent({ ...state, miniOpen: false }); });
  expect(screen.queryByRole("button", { name: "显示迷你界面" })).toBeNull();
  expect(screen.queryByRole("button", { name: "隐藏迷你界面" })).toBeNull();
  expect(screen.queryByRole("alert")).toBeNull();
});

it("SKL-07: plays waving animation on wake and tracks pointer gaze across Row 9-10 look frames", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const view = render(<SourcePetsTab onCreatePet={vi.fn()} />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(screen.getByRole("button", { name: "Codex The original Codex companion." })).toBeTruthy();
    const preview = view.container.querySelector<HTMLElement>(".settings-pet-preview")!;
    const previewSprite = preview.querySelector<HTMLElement>(".mc-pet-sprite")!;
    expect(previewSprite.getAttribute("data-pet-state")).toBe("waving");
    expect(previewSprite.getAttribute("data-pet-row")).toBe("3");

    await act(async () => { await vi.advanceTimersByTimeAsync(1850); });
    expect(previewSprite.getAttribute("data-pet-state")).toBe("idle");

    const host = previewSprite.parentElement!;
    vi.spyOn(host, "getBoundingClientRect").mockReturnValue(new DOMRect(100, 100, 100, 100));
    fireEvent.pointerMove(preview, { clientX: 150, clientY: 250 });
    expect(previewSprite.getAttribute("data-pet-row")).toBe("10");
    expect(previewSprite.getAttribute("data-pet-column")).toBe("0");

    fireEvent.pointerMove(preview, { clientX: 150, clientY: 20 });
    expect(previewSprite.getAttribute("data-pet-row")).toBe("9");
    expect(previewSprite.getAttribute("data-pet-column")).toBe("0");
  } finally {
    vi.useRealTimers();
  }
});

it("SETTINGS-04: toggles Mini visibility mode, records/clears openAvatarOverlay shortcut, and upgrades custom v1 pets", async () => {
  state = {
    ...state,
    pets: [
      ...state.pets,
      { id: "custom:pixel-cat", displayName: "Pixel Cat", description: "Legacy v1 custom pet", spriteVersionNumber: 1, updatedAt: 1, upgradeDirectoryPath: "C:/pets/pixel-cat" },
    ],
  };
  render(<SourcePetsTab onCreatePet={vi.fn()} />);
  await screen.findByRole("button", { name: "Codex The original Codex companion." });
  fireEvent.click(screen.getByRole("button", { name: "自定义", exact: true }));
  const dialog = screen.getByRole("dialog", { name: "自定义智能伙伴" });
  const visibility = await screen.findByTestId("pet-visibility-control");
  expect(dialog.contains(visibility)).toBe(false);
  fireEvent.keyDown(dialog, { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();

  // 1. Visibility mode: always-visible -> on-demand
  fireEvent.click(screen.getByRole("button", { name: /可见性.*始终可见/ }));
  expect(screen.getByRole("menuitemradio", { name: /始终可见/ }).getAttribute("aria-checked")).toBe("true");
  fireEvent.click(screen.getByRole("menuitemradio", { name: /按需显示/ }));
  await waitFor(() => expect(api.update).toHaveBeenCalledWith({ petVisibility: "on-demand" }));
  expect(await screen.findByRole("button", { name: /可见性.*按需显示/ })).toBeTruthy();

  // 2. Inline openAvatarOverlay shortcut recorder + active badge + clear
  const recordBtn = screen.getByTestId("pet-overlay-shortcut-record");
  expect(recordBtn.textContent).toBe("未分配");
  fireEvent.click(recordBtn);
  fireEvent.keyDown(recordBtn, { code: "KeyM", key: "m", ctrlKey: true, shiftKey: true });
  await waitFor(() => expect(api.setOpenAvatarOverlayShortcut).toHaveBeenCalledWith(expect.stringMatching(/Shift\+M$/)));
  expect(await screen.findByText(/已生效/)).toBeTruthy();
  fireEvent.click(screen.getByTestId("pet-overlay-shortcut-clear"));
  await waitFor(() => expect(api.setOpenAvatarOverlayShortcut).toHaveBeenCalledWith(null));

  await waitFor(() => expect(recordBtn.textContent).toBe("未分配"));

  // 3. Custom pet v1 upgrade button invokes updateCustomPet and updates feedback
  const upgradeBtn = screen.getByTestId("pet-upgrade-custom:pixel-cat");
  fireEvent.click(upgradeBtn);
  await waitFor(() => expect(api.updateCustomPet).toHaveBeenCalledWith({ id: "custom:pixel-cat" }));
  expect(await screen.findByTestId("pet-upgrade-notice")).toBeTruthy();
});

it("W10FW9A-01: does not fake success when updateCustomPet returns requiresSpritesheetRegeneration and guides v2 spritesheet upload", async () => {
  state = {
    ...state,
    pets: [
      ...state.pets,
      { id: "custom:legacy-cat", displayName: "Legacy Cat", description: "v1 pet", spriteVersionNumber: 1, updatedAt: 1, upgradeDirectoryPath: "/pets/legacy-cat" },
    ],
  };
  api.updateCustomPet
    .mockResolvedValueOnce({
      upgraded: false,
      requiresSpritesheetRegeneration: true,
      id: "custom:legacy-cat",
      upgradeDirectoryPath: "/pets/legacy-cat",
      currentVersion: 1,
      targetVersion: 2,
      expectedDimensions: { width: 1536, height: 2288 },
      actualDimensions: { width: 1536, height: 1872 },
    })
    .mockResolvedValueOnce({
      upgraded: true,
      id: "custom:legacy-cat",
      state: { ...state, pets: state.pets.map((p) => (p.id === "custom:legacy-cat" ? { ...p, spriteVersionNumber: 2 } : p)) },
    });

  render(<SourcePetsTab onCreatePet={vi.fn()} />);
  const upgradeBtn = await screen.findByTestId("pet-upgrade-custom:legacy-cat");
  fireEvent.click(upgradeBtn);

  const guide = await screen.findByTestId("pet-upgrade-regeneration-guide");
  expect(guide).toBeTruthy();
  const notice = screen.getByTestId("pet-upgrade-notice");
  expect(notice.textContent).toContain("1536×1872");
  expect(notice.textContent).toContain("1536×2288");
  expect(notice.textContent).not.toContain("已将 Legacy Cat 升级至 v2");

  // Uploading a PNG spritesheet converts to dataUrl and retries updateCustomPet
  const fileInput = screen.getByTestId("pet-upgrade-spritesheet-input") as HTMLInputElement;
  const fakePng = new File([new Uint8Array([137, 80, 78, 71])], "v2.png", { type: "image/png" });
  fireEvent.change(fileInput, { target: { files: [fakePng] } });
  await waitFor(() =>
    expect(api.updateCustomPet).toHaveBeenCalledWith(expect.objectContaining({
      id: "custom:legacy-cat",
      spritesheetDataUrl: expect.stringMatching(/^data:image\/png;base64,/),
    })),
  );
  await waitFor(() => expect(screen.queryByTestId("pet-upgrade-regeneration-guide")).toBeNull());
  expect(screen.getByTestId("pet-upgrade-notice").textContent).toContain("已将 Legacy Cat 升级至 v2");
});

it("keeps visibility available without a pet and accepts a retry after a failed change", async () => {
  state = { ...state, selectedPetId: null };
  api.update.mockRejectedValueOnce(new Error("disk write failed"));
  render(<SourcePetsTab onCreatePet={vi.fn()} />);
  const trigger = await screen.findByRole("button", { name: /可见性.*始终可见/ });
  expect(screen.queryByRole("button", { name: "自定义" })).toBeNull();
  fireEvent.click(trigger);
  const onDemand = () => screen.getByRole("menuitemradio", { name: /按需显示/ });
  expect(onDemand().textContent).toContain("通过菜单显示");
  fireEvent.keyDown(onDemand(), { key: "Escape" });
  expect(screen.queryByRole("menu")).toBeNull();
  expect(api.update).not.toHaveBeenCalled();
  fireEvent.click(trigger);
  fireEvent.click(onDemand());
  expect((await screen.findByRole("alert")).textContent).toContain("未能保存 Mini 的可见性设置");
  expect(trigger.textContent).toContain("始终可见");
  fireEvent.click(trigger);
  fireEvent.click(onDemand());
  await waitFor(() => expect(trigger.textContent).toContain("按需显示"));
  expect(screen.queryByRole("alert")).toBeNull();
  expect(state.selectedPetId).toBeNull();
  expect(api.toggleMini).not.toHaveBeenCalled();
});

it("advertises only a working shortcut in the menu and the inline guidance", async () => {
  render(<SourcePetsTab onCreatePet={vi.fn()} />);
  const trigger = await screen.findByRole("button", { name: /可见性/ });
  const editor = screen.getByTestId("pet-overlay-shortcut-record");
  expect(editor.textContent).toBe("未分配");
  act(() => changed({ ...state, openAvatarOverlayShortcut: "CommandOrControl+Shift+K", openAvatarOverlayShortcutActive: true }));
  expect(editor.textContent).toMatch(/K$/);
  fireEvent.click(trigger);
  expect(screen.getByRole("menuitemradio", { name: /按需显示/ }).textContent).toContain(editor.textContent);
  fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
  act(() => changed({ ...state, openAvatarOverlayShortcut: "Alt+U", openAvatarOverlayShortcutError: "occupied" }));
  expect(screen.getByRole("alert").textContent).toContain("occupied");
  expect(screen.queryByText(/按下.*即可显示/)).toBeNull();
  fireEvent.click(trigger);
  expect(screen.getByRole("menuitemradio", { name: /按需显示/ }).textContent).toContain("通过菜单显示");
});
