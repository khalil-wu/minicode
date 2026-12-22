/* @vitest-environment jsdom */
import { StrictMode } from "react";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { DesktopPreferences, DesktopPreferenceTargets } from "../desktop/runtime";
import { useDesktopPreferences } from "./useDesktopPreferences";
import { useDesktopPreferenceTargets } from "./useDesktopPreferenceTargets";
import { useDesktopBehaviorPreferences } from "./useDesktopBehaviorPreferences";
import { useAppStore } from "../stores";
import { flushComposerDrafts } from "../stores/composer-drafts";
import { defaultWorkbenchPreferences, useDesktopDictationPreferences } from "../lib/workbench-preferences";
import { NotificationsTab } from "../overlays/NotificationsTab";
import { pushToast } from "../overlays/ToastContainer";

vi.mock("../overlays/ToastContainer", () => ({ pushToast: vi.fn() }));

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (reason: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

function bindNative(platform = "linux") {
  const initial = { ...defaultWorkbenchPreferences, fileOpenTarget: "minicode", fileOpenTargetPerPath: {}, showBottomPanel: true,
    defaultTerminalLocation: "bottom", composerPlainTextMode: false, primaryNumberShortcutTarget: "tabs",
    dockIconPreference: "app-default", useFontSmoothing: true } as DesktopPreferences;
  const listeners = new Set<(value: DesktopPreferences) => void>();
  const stop = vi.fn();
  const onChanged = vi.fn((listener: (value: DesktopPreferences) => void) => {
    listeners.add(listener); return () => { listeners.delete(listener); stop(); };
  });
  const get = vi.fn(async () => initial), set = vi.fn(async () => initial);
  const getTargets = vi.fn(async (): Promise<DesktopPreferenceTargets> => ({ fileOpenTargets: [], terminalShellTargets: [] }));
  window.__MINICODE_RUNTIME__ = { desktop: { preferences: { get, set, getTargets, onChanged }, platformInfo: { isDesktop: true, platform, arch: "arm64" } } } as never;
  return { initial, get, set, getTargets, onChanged, stop, listeners, emit: (value: DesktopPreferences) => listeners.forEach(listener => listener(value)) };
}

afterEach(() => {
  cleanup(); delete window.__MINICODE_RUNTIME__; vi.clearAllMocks(); vi.restoreAllMocks(); vi.unstubAllGlobals();
  for (const element of [document.documentElement, document.body]) element.style.removeProperty("-webkit-font-smoothing");
});

it("shares one native read and subscription across StrictMode consumers and keeps a live change over a late snapshot", async () => {
  const native = bindNative(), initial = deferred<DesktopPreferences>();
  native.get.mockReturnValue(initial.promise);
  const a = renderHook(useDesktopPreferences, { wrapper: StrictMode });
  const b = renderHook(useDesktopPreferences);
  expect(native.get).toHaveBeenCalledTimes(1);
  expect(native.listeners.size).toBe(1);
  const changed = { ...native.initial, showBottomPanel: false };
  act(() => native.emit(changed));
  await act(async () => initial.resolve(native.initial));
  expect(a.result.current.preferences).toBe(changed);
  expect(b.result.current.preferences).toBe(changed);
  a.unmount();
  expect(native.listeners.size).toBe(1);
  b.unmount();
  expect(native.listeners.size).toBe(0);
});

it("shares the live Dot preference without changing ordinary notification settings", async () => {
  const native = bindNative();
  const muted = { ...native.initial, dotNotifications: true, turnCompletionNotifications: "never" as const,
    permissionNotifications: false, questionNotifications: false };
  native.get.mockResolvedValueOnce(muted);
  const view = renderHook(useDesktopPreferences);
  await waitFor(() => expect(view.result.current.preferences?.dotNotifications).toBe(true));
  act(() => native.emit({ ...muted, dotNotifications: false }));
  expect(view.result.current.preferences).toMatchObject({ dotNotifications: false,
    turnCompletionNotifications: "never", permissionNotifications: false, questionNotifications: false });
  expect(native.get).toHaveBeenCalledTimes(1);
  expect(native.set).not.toHaveBeenCalled();
});

it("retains the real committed values when an overlapping write fails", async () => {
  const native = bindNative();
  const view = renderHook(useDesktopPreferences);
  await waitFor(() => expect(view.result.current.preferences).toBe(native.initial));
  const first = deferred<DesktopPreferences>(), second = deferred<DesktopPreferences>();
  native.set.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  let a!: Promise<void>, b!: Promise<void>;
  act(() => { a = view.result.current.update({ showBottomPanel: false }); b = view.result.current.update({ showBottomPanel: true }); });
  const saved = { ...native.initial, showBottomPanel: false };
  await act(async () => { native.emit(saved); first.resolve(saved); await a; });
  await act(async () => { second.reject(new Error("Actual disk error")); await b; });
  expect(view.result.current.preferences).toBe(saved);
  expect(pushToast).toHaveBeenCalledWith("Actual disk error", "error");
});

it("applies committed macOS smoothing to html and body while failed saves retain styles and drafts", async () => {
  const native = bindNative("darwin");
  // jsdom does not store this WebKit declaration. Verify the real browser
  // style commands at their native boundary and retain the committed-save chain.
  const styles = [document.documentElement, document.body].map(element => ({
    set: vi.spyOn(element.style, "setProperty"), remove: vi.spyOn(element.style, "removeProperty"),
  }));
  useAppStore.setState({ draft: "Keep this unsent appearance draft" });
  const view = renderHook(() => { useDesktopBehaviorPreferences(); return useDesktopPreferences(); });
  await waitFor(() => expect(view.result.current.preferences).toBe(native.initial));
  await act(async () => { await flushComposerDrafts(); });
  const authored = useAppStore.getState();
  for (const style of styles) expect(style.set).toHaveBeenCalledExactlyOnceWith("-webkit-font-smoothing", "antialiased");
  const saving = deferred<DesktopPreferences>(); native.set.mockReturnValueOnce(saving.promise);
  let saved!: Promise<void>;
  act(() => { saved = view.result.current.update({ useFontSmoothing: false }); });
  for (const style of styles) {
    expect(style.set).toHaveBeenCalledTimes(1);
    style.remove.mockClear();
  }
  const off = { ...native.initial, useFontSmoothing: false };
  await act(async () => { native.emit(off); saving.resolve(off); await saved; });
  for (const style of styles) {
    expect(style.remove).toHaveBeenCalledExactlyOnceWith("-webkit-font-smoothing");
    style.set.mockClear(); style.remove.mockClear();
  }
  native.set.mockRejectedValueOnce(new Error("Actual font smoothing disk error"));
  await act(async () => { await view.result.current.update({ useFontSmoothing: true }); });
  expect(view.result.current.preferences).toBe(off);
  expect(pushToast).toHaveBeenCalledWith("Actual font smoothing disk error", "error");
  for (const style of styles) {
    expect(style.set).not.toHaveBeenCalled();
    expect(style.remove).not.toHaveBeenCalled();
  }
  expect(useAppStore.getState()).toBe(authored);
  expect(useAppStore.getState().draft).toBe("Keep this unsent appearance draft");
  expect("useFontSmoothing" in authored.workbenchPreferences).toBe(false);
});

it("removes the inline smoothing declaration outside macOS without writing auto", async () => {
  bindNative("linux");
  for (const element of [document.documentElement, document.body]) element.style.setProperty("-webkit-font-smoothing", "antialiased");
  const view = renderHook(() => { useDesktopBehaviorPreferences(); return useDesktopPreferences(); });
  await waitFor(() => expect(view.result.current.preferences?.useFontSmoothing).toBe(true));
  for (const element of [document.documentElement, document.body]) expect(element.style.getPropertyValue("-webkit-font-smoothing")).toBe("");
});

it("clears an initial read error when a real native change arrives", async () => {
  const native = bindNative();
  native.get.mockRejectedValueOnce(new Error("Actual native read error"));
  const view = renderHook(useDesktopPreferences);
  await waitFor(() => expect(view.result.current.error).toContain("Actual native read error"));
  act(() => native.emit(native.initial));
  expect(view.result.current.error).toBe("");
  expect(view.result.current.preferences).toBe(native.initial);
});

it("discovers targets only while visible, refreshes on focus, and ignores a hidden lifetime's response", async () => {
  const native = bindNative(), obsolete = deferred<DesktopPreferenceTargets>();
  const view = renderHook(({ active }) => useDesktopPreferenceTargets(active), { initialProps: { active: false } });
  fireEvent.focus(window);
  expect(native.getTargets).not.toHaveBeenCalled();
  native.getTargets.mockReturnValueOnce(obsolete.promise);
  view.rerender({ active: true });
  expect(native.getTargets).toHaveBeenCalledTimes(1);
  view.rerender({ active: false });
  await act(async () => obsolete.resolve({ fileOpenTargets: [{ id: "cursor", label: "Obsolete", kind: "editor" }], terminalShellTargets: [] }));
  expect(view.result.current.targets).toBeNull();
  view.rerender({ active: true });
  await waitFor(() => expect(view.result.current.targets?.fileOpenTargets).toEqual([]));
  native.getTargets.mockRejectedValueOnce(new Error("Actual discovery error"));
  fireEvent.focus(window);
  await waitFor(() => expect(view.result.current.error).toContain("Actual discovery error"));
  fireEvent.focus(window);
  await waitFor(() => expect(view.result.current.error).toBe(""));
  expect(native.getTargets).toHaveBeenCalledTimes(4);
});

it("does not rewrite workbench state or drafts when an unrelated preference changes", async () => {
  const native = bindNative(), initial = deferred<DesktopPreferences>();
  const preferences: DesktopPreferences = { ...native.initial, defaultTerminalLocation: "right", speechEnabled: true };
  native.get.mockReturnValueOnce(initial.promise);
  useDesktopDictationPreferences();
  useAppStore.setState({ workbenchPreferences: { ...defaultWorkbenchPreferences }, defaultTerminalLocation: "bottom", composerPlainTextMode: false,
    primaryNumberShortcutTarget: "tabs", draft: "Keep this unsent draft", workspaceComposerDrafts: {} });
  const view = renderHook(() => { useDesktopBehaviorPreferences(); return useDesktopPreferences(); });
  expect(native.listeners.size).toBe(1);
  await act(async () => { initial.resolve(preferences); await initial.promise; });
  expect(view.result.current.preferences).toBe(preferences);
  expect(useAppStore.getState().defaultTerminalLocation).toBe("right");
  expect(useAppStore.getState().workbenchPreferences.speechEnabled).toBe(true);
  // Setting the authored draft started a real IndexedDB write. Its completion
  // is separate from the preference change measured below.
  await act(async () => { await flushComposerDrafts(); });
  expect(useAppStore.getState().composerDraftStoragePending).toBe(false);
  const unchanged = useAppStore.getState(), changed = vi.fn(), stop = useAppStore.subscribe(changed);
  try {
    await act(async () => native.emit({ ...preferences, showBottomPanel: false }));
    expect(changed).not.toHaveBeenCalled();
    expect(useAppStore.getState()).toBe(unchanged);
  } finally { stop(); view.unmount(); }
  expect(native.get).toHaveBeenCalledTimes(1);
  expect(native.listeners.size).toBe(0);
  expect(native.stop).toHaveBeenCalledTimes(1);
});

it("retires a pending behavior read before teardown and reads fresh preferences on remount", async () => {
  const native = bindNative(), initial = deferred<DesktopPreferences>(), fresh = deferred<DesktopPreferences>();
  native.get.mockReturnValueOnce(initial.promise).mockReturnValueOnce(fresh.promise);
  const view = renderHook(useDesktopBehaviorPreferences);
  expect(native.listeners.size).toBe(1);
  view.unmount();
  expect(native.listeners.size).toBe(0);
  await act(async () => { await flushComposerDrafts(); });
  const unchanged = useAppStore.getState(), changed = vi.fn(), stop = useAppStore.subscribe(changed);
  try {
    await act(async () => { initial.resolve({ ...native.initial, defaultTerminalLocation: "right", speechEnabled: true }); await initial.promise; });
    const next = renderHook(useDesktopPreferences);
    try {
      expect(next.result.current.preferences).toBeNull();
      expect(native.get).toHaveBeenCalledTimes(2);
      await act(async () => { fresh.resolve(native.initial); await fresh.promise; });
      expect(next.result.current.preferences).toBe(native.initial);
      expect(changed).not.toHaveBeenCalled();
      expect(useAppStore.getState()).toBe(unchanged);
    } finally { next.unmount(); }
  } finally { stop(); }
  expect(native.listeners.size).toBe(0);
  expect(native.stop).toHaveBeenCalledTimes(2);
});


it("retains authored legacy composer behavior until the host commits a shared preference", async () => {
  const native = bindNative();
  useAppStore.getState().setSendShortcut("cmdIfMultiline");
  useAppStore.getState().setFollowUpBehavior("steer");
  useAppStore.setState({ draft: "Unsent composer settings draft" });
  const view = renderHook(() => { useDesktopBehaviorPreferences(); return useDesktopPreferences(); });
  await waitFor(() => expect(view.result.current.preferences).toBe(native.initial));
  expect(useAppStore.getState()).toMatchObject({ sendShortcut: "cmdIfMultiline", followUpBehavior: "steer" });
  expect(native.set).not.toHaveBeenCalled();
  act(() => native.emit({ ...native.initial, showBottomPanel: false }));
  expect(useAppStore.getState()).toMatchObject({ sendShortcut: "cmdIfMultiline", followUpBehavior: "steer" });
  const committed = { ...native.initial, sendShortcut: "mod-enter", followUpBehavior: "queue" } as DesktopPreferences;
  act(() => native.emit(committed));
  expect(useAppStore.getState()).toMatchObject({ sendShortcut: "mod-enter", followUpBehavior: "queue", draft: "Unsent composer settings draft" });
  expect(localStorage.getItem("minicode.composer.sendShortcut")).toBe("mod-enter");
  expect(localStorage.getItem("minicode.composer.followUpBehavior")).toBe("queue");
  native.set.mockRejectedValueOnce(new Error("Composer preference disk error"));
  await act(async () => { await view.result.current.update({ sendShortcut: "enter", followUpBehavior: "steer" }); });
  expect(useAppStore.getState()).toMatchObject({ sendShortcut: "mod-enter", followUpBehavior: "queue", draft: "Unsent composer settings draft" });
  expect(localStorage.getItem("minicode.composer.sendShortcut")).toBe("mod-enter");
  expect(pushToast).toHaveBeenCalledWith("Composer preference disk error", "error");
});

it("hydrates composer behavior from shared host preferences after opening another window", async () => {
  const native = bindNative();
  const saved = { ...native.initial, sendShortcut: "enter", followUpBehavior: "steer" } as DesktopPreferences;
  native.get.mockResolvedValueOnce(saved);
  useAppStore.setState({ sendShortcut: "mod-enter", followUpBehavior: "queue" });
  renderHook(useDesktopBehaviorPreferences);
  await waitFor(() => expect(useAppStore.getState()).toMatchObject({ sendShortcut: "enter", followUpBehavior: "steer" }));
  expect(native.set).not.toHaveBeenCalled();
});

it("suppresses toast notifications and rethrows when update is called with silent and rethrow", async () => {
  const native = bindNative();
  const view = renderHook(useDesktopPreferences);
  await waitFor(() => expect(view.result.current.preferences).toBe(native.initial));
  const diskError = new Error("Raw host IPC error");
  native.set.mockRejectedValueOnce(diskError);
  let caught: unknown;
  await act(async () => {
    try {
      await view.result.current.update({ showBottomPanel: false }, { silent: true, rethrow: true });
    } catch (error) {
      caught = error;
    }
  });
  expect(caught).toBe(diskError);
  expect(pushToast).not.toHaveBeenCalled();
  expect(view.result.current.preferences).toBe(native.initial);
});

it("tracks per-key pendingKeys during in-flight updates and clears them after resolve and reject without blocking unrelated keys", async () => {
  const native = bindNative();
  const view = renderHook(useDesktopPreferences);
  await waitFor(() => expect(view.result.current.preferences).toBe(native.initial));
  expect(view.result.current.pendingKeys.size).toBe(0);

  const confettiSave = deferred<DesktopPreferences>();
  const closeSave = deferred<DesktopPreferences>();
  native.set.mockReturnValueOnce(confettiSave.promise).mockReturnValueOnce(closeSave.promise);

  let p1!: Promise<void>;
  let p2!: Promise<void>;
  act(() => {
    p1 = view.result.current.update({ confettiEnabled: true });
  });
  expect(view.result.current.pendingKeys.has("confettiEnabled")).toBe(true);
  expect(view.result.current.pendingKeys.has("confirmBeforeClose")).toBe(false);

  act(() => {
    p2 = view.result.current.update({ confirmBeforeClose: "always" });
  });
  expect(view.result.current.pendingKeys.has("confettiEnabled")).toBe(true);
  expect(view.result.current.pendingKeys.has("confirmBeforeClose")).toBe(true);

  const committedConfetti = { ...native.initial, confettiEnabled: true } as DesktopPreferences;
  await act(async () => {
    confettiSave.resolve(committedConfetti);
    await p1;
  });
  expect(view.result.current.pendingKeys.has("confettiEnabled")).toBe(false);
  expect(view.result.current.pendingKeys.has("confirmBeforeClose")).toBe(true);

  await act(async () => {
    closeSave.reject(new Error("Confirm close save failed"));
    await p2;
  });
  expect(view.result.current.pendingKeys.size).toBe(0);
  expect(pushToast).toHaveBeenCalledWith("Confirm close save failed", "error");
});

it("FE-NOTIFICATIONS-OPTIMISTIC-PREFERENCE: updates notification controls optimistically, sends true->false on rapid double-clicks, handles failure/interleaved receipts safely, and persists across page hide/reopen", async () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  const listeners = new Set<(value: DesktopPreferences) => void>();
  let current = {
    ...defaultWorkbenchPreferences,
    turnCompletionNotifications: "never" as const,
    permissionNotifications: false,
    questionNotifications: true,
    notificationSound: "default" as const,
  } as DesktopPreferences;
  const setCalls: Array<{ patch: Partial<DesktopPreferences>; d: ReturnType<typeof deferred<DesktopPreferences>> }> = [];
  window.__MINICODE_RUNTIME__ = {
    desktop: {
      platformInfo: { isDesktop: true, platform: "darwin", arch: "arm64" },
      preferences: {
        get: vi.fn(async () => current),
        set: vi.fn((patch: Partial<DesktopPreferences>) => {
          const d = deferred<DesktopPreferences>();
          setCalls.push({ patch, d });
          return d.promise;
        }),
        getTargets: vi.fn(async () => ({ fileOpenTargets: [], terminalShellTargets: [] })),
        onChanged: vi.fn((listener: (value: DesktopPreferences) => void) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        }),
        pickNotificationSound: vi.fn(),
        importNotificationSound: vi.fn(),
        previewNotificationSound: vi.fn(async () => true),
      },
    },
  } as never;
  useAppStore.setState({ draft: "Keep notifications draft" });

  const view = render(<NotificationsTab active />);
  const turnBtn = () => screen.getByRole("button", { name: /^轮次完成通知，当前：/ }) as HTMLButtonElement;
  const permSwitch = () => screen.getByRole("switch", { name: "启用权限通知" }) as HTMLButtonElement;
  const qSwitch = () => screen.getByRole("switch", { name: "启用问题通知" }) as HTMLButtonElement;

  await waitFor(() => expect(turnBtn().textContent).toBe("从不"));
  expect(permSwitch().getAttribute("aria-checked")).toBe("false");
  expect(qSwitch().getAttribute("aria-checked")).toBe("true");

  // 1. Dropdown updates immediately before set resolves and keeps system-gate disabled only by active=false.
  fireEvent.click(turnBtn());
  fireEvent.click(screen.getByRole("menuitem", { name: "始终" }));
  expect(turnBtn().textContent).toBe("始终");
  expect(turnBtn().disabled).toBe(false);
  fireEvent.click(turnBtn());
  expect(screen.getByRole("menuitem", { name: "始终" }).querySelector(".mc-select-check")?.getAttribute("data-visible")).toBe("true");
  fireEvent.keyDown(screen.getByRole("menu", { name: "轮次完成通知" }), { key: "Escape" });

  // 2. Rapid double-click on permission switch sends [true, false] instead of [true, true].
  fireEvent.click(permSwitch());
  expect(permSwitch().getAttribute("aria-checked")).toBe("true");
  expect(permSwitch().disabled).toBe(false);
  fireEvent.click(permSwitch());
  expect(permSwitch().getAttribute("aria-checked")).toBe("false");

  // 3. Question switch concurrent failure rolls back only questionNotifications, never clobbering permission/turn.
  fireEvent.click(qSwitch());
  expect(qSwitch().getAttribute("aria-checked")).toBe("false");
  expect(setCalls.map(item => item.patch)).toEqual([
    { turnCompletionNotifications: "always" },
    { permissionNotifications: true },
    { permissionNotifications: false },
    { questionNotifications: false },
  ]);

  // Hide and reopen tab while pending retains optimistic state & draft.
  view.rerender(<NotificationsTab active={false} />);
  expect(turnBtn().disabled).toBe(true);
  view.rerender(<NotificationsTab active />);
  expect(turnBtn().textContent).toBe("始终");
  expect(permSwitch().getAttribute("aria-checked")).toBe("false");

  // Turn save commits, perm write #2 commits, older perm write #1 rejects AFTER #2 succeeded -> stays false!
  await act(async () => {
    current = { ...current, turnCompletionNotifications: "always" };
    setCalls[0].d.resolve(current);
  });
  await act(async () => {
    current = { ...current, permissionNotifications: false };
    setCalls[2].d.resolve(current);
  });
  await act(async () => {
    setCalls[1].d.reject(new Error("Stale permission failure"));
  });
  expect(permSwitch().getAttribute("aria-checked")).toBe("false");

  // Question save fails -> reverts only questionNotifications to true and allows retry.
  await act(async () => {
    setCalls[3].d.reject(new Error("Question write failed"));
  });
  expect(qSwitch().getAttribute("aria-checked")).toBe("true");
  expect(turnBtn().textContent).toBe("始终");
  expect(pushToast).toHaveBeenCalledTimes(2);
  expect(pushToast).toHaveBeenNthCalledWith(1, "无法保存通知偏好设置", "error");
  expect(pushToast).toHaveBeenNthCalledWith(2, "无法保存通知偏好设置", "error");

  fireEvent.click(qSwitch());
  expect(qSwitch().getAttribute("aria-checked")).toBe("false");
  await act(async () => {
    current = { ...current, questionNotifications: false };
    setCalls[4].d.resolve(current);
  });
  expect(qSwitch().getAttribute("aria-checked")).toBe("false");
  expect(useAppStore.getState().draft).toBe("Keep notifications draft");
});

it("FE-NOTIFICATION-SOUND-PENDING-CONTROL & FE-NOTIFICATION-SOUND-PREVIEW-BLOCKS-CONTROL: locks with loading spinner during sound save/import, unlocks before playback finishes, and cancels stale preview cleanly", async () => {
  const { readFileSync } = await import("node:fs");
  const { resolve } = await import("node:path");
  const selectCss = readFileSync(resolve(process.cwd(), "src.v2/components/select-menu.css"), "utf8");
  expect(selectCss).toMatch(/\.mc-select-trigger-loading\b/);
  expect(selectCss).toMatch(/@media\s*\(\s*prefers-reduced-motion:\s*no-preference\s*\)[\s\S]*\.mc-select-trigger-loading[\s\S]*animation:\s*spin/);
  expect(selectCss).toMatch(/@media\s*\(\s*prefers-reduced-motion:\s*reduce\s*\)[\s\S]*\.mc-select-trigger-loading[\s\S]*animation:\s*none/);

  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("OfflineAudioContext", class {
    decodeAudioData = async () => ({
      numberOfChannels: 1,
      length: 4,
      duration: 0.001,
      getChannelData: () => new Float32Array([0, 0, 0, 0]),
    });
  });

  const listeners = new Set<(value: DesktopPreferences) => void>();
  let current = {
    ...defaultWorkbenchPreferences,
    turnCompletionNotifications: "onlyWhenUnfocused" as const,
    permissionNotifications: true,
    questionNotifications: true,
    notificationSound: "default" as const,
  } as DesktopPreferences;
  const emit = (next: DesktopPreferences) => {
    current = next;
    listeners.forEach(listener => listener(next));
  };

  let setDeferred!: ReturnType<typeof deferred<DesktopPreferences>>;
  let pickDeferred!: ReturnType<typeof deferred<{ name: string; bytes: number[]; nativeExtension?: ".aiff" } | null>>;
  let importDeferred!: ReturnType<typeof deferred<DesktopPreferences["notificationSound"]>>;
  const previewCalls: Array<{ sound: DesktopPreferences["notificationSound"]; d: ReturnType<typeof deferred<boolean>> }> = [];

  const setSpy = vi.fn(() => {
    setDeferred = deferred<DesktopPreferences>();
    return setDeferred.promise;
  });
  const pickSpy = vi.fn(() => {
    pickDeferred = deferred<{ name: string; bytes: number[]; nativeExtension?: ".aiff" } | null>();
    return pickDeferred.promise;
  });
  const importSpy = vi.fn(() => {
    importDeferred = deferred<DesktopPreferences["notificationSound"]>();
    return importDeferred.promise;
  });
  const previewSpy = vi.fn((sound: DesktopPreferences["notificationSound"]) => {
    const d = deferred<boolean>();
    previewCalls.push({ sound, d });
    return d.promise;
  });

  window.__MINICODE_RUNTIME__ = {
    desktop: {
      platformInfo: { isDesktop: true, platform: "darwin", arch: "arm64" },
      preferences: {
        get: vi.fn(async () => current),
        set: setSpy,
        getTargets: vi.fn(async () => ({ fileOpenTargets: [], terminalShellTargets: [] })),
        onChanged: vi.fn((listener: (value: DesktopPreferences) => void) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        }),
        pickNotificationSound: pickSpy,
        importNotificationSound: importSpy,
        previewNotificationSound: previewSpy,
      },
    },
  } as never;
  useAppStore.setState({ draft: "Preserve sound draft" });

  render(<NotificationsTab active />);
  const soundBtn = () => screen.getByRole("button", { name: /^通知提示音，当前：/ }) as HTMLButtonElement;
  await waitFor(() => expect(soundBtn().textContent).toBe("默认"));

  // 1. Standard save locks trigger + shows loading spinner before label; non-blocking preview doesn't keep lock after set commits.
  fireEvent.click(soundBtn());
  fireEvent.click(screen.getByRole("menuitem", { name: "经典" }));
  expect(soundBtn().disabled).toBe(true);
  expect(soundBtn().getAttribute("aria-busy")).toBe("true");
  const indicator = soundBtn().querySelector("[data-loading-indicator]");
  expect(indicator?.querySelector("svg")).toBeTruthy();
  expect(indicator?.nextElementSibling?.textContent).toBe("默认");
  fireEvent.click(soundBtn());
  expect(screen.queryByRole("menu", { name: "通知提示音" })).toBeNull();
  expect(setSpy).toHaveBeenCalledTimes(1);
  expect(previewCalls.map(call => call.sound)).toEqual(["classic"]);

  await act(async () => {
    emit({ ...current, notificationSound: "classic" });
    setDeferred.resolve(current);
  });
  expect(soundBtn().disabled).toBe(false);
  expect(soundBtn().textContent).toBe("经典");
  expect(soundBtn().querySelector("[data-loading-indicator]")).toBeNull();

  // 2. Native custom import previews its selected file, then the shared save owner
  // keeps the spinner locked until persistence commits (not until playback ends).
  fireEvent.click(soundBtn());
  fireEvent.click(screen.getByRole("menuitem", { name: "选择自定义提示音…" }));
  expect(soundBtn().disabled).toBe(true);
  expect(soundBtn().querySelector("[data-loading-indicator] svg")).toBeTruthy();
  // Starting custom picker while classic preview was pending stops active preview cleanly.
  expect(previewCalls.at(-1)?.sound).toBe("none");

  await act(async () => {
    pickDeferred.resolve({ name: "audit-silence.aiff", bytes: [1, 2, 3, 4], nativeExtension: ".aiff" });
  });
  await waitFor(() => expect(importSpy).toHaveBeenCalledOnce());
  expect(soundBtn().disabled).toBe(true);
  expect(soundBtn().querySelector("[data-loading-indicator] svg")).toBeTruthy();

  const customSound = { fileName: "codex-custom-0000000000000000000000000000000000000000000000000000000000000001.aiff", name: "audit-silence.aiff" };
  await act(async () => {
    importDeferred.resolve(customSound);
  });
  expect(soundBtn().disabled).toBe(true);
  expect(setSpy).toHaveBeenLastCalledWith({ notificationSound: customSound });
  await act(async () => {
    emit({ ...current, notificationSound: customSound });
    setDeferred.resolve(current);
  });
  // Unlocked immediately once saved, even though customSound preview is still pending!
  expect(soundBtn().textContent).toBe("audit-silence.aiff");
  expect(soundBtn().disabled).toBe(false);
  expect(soundBtn().querySelector("[data-loading-indicator]")).toBeNull();
  const customPreview = previewCalls.at(-1)!;
  expect(customPreview.sound).toEqual(customSound);

  // 3. Switch to "无" immediately while custom preview is still running -> stops playback via "none" & saves "none".
  fireEvent.click(soundBtn());
  fireEvent.click(screen.getByRole("menuitem", { name: "无" }));
  expect(previewCalls.at(-1)?.sound).toBe("none");
  await act(async () => {
    emit({ ...current, notificationSound: "none" });
    setDeferred.resolve(current);
  });
  expect(soundBtn().disabled).toBe(false);
  expect(soundBtn().textContent).toBe("无");

  // 4. Late failure from aborted custom preview does NOT toast or revert "无"; active preview failure toasts without rollback.
  await act(async () => {
    customPreview.d.reject(new Error("Stale preview failure"));
  });
  expect(pushToast).not.toHaveBeenCalled();
  expect(soundBtn().textContent).toBe("无");

  fireEvent.click(soundBtn());
  fireEvent.click(screen.getByRole("menuitem", { name: "默认" }));
  const defaultPreview = previewCalls.at(-1)!;
  await act(async () => {
    emit({ ...current, notificationSound: "default" });
    setDeferred.resolve(current);
  });
  await act(async () => {
    defaultPreview.d.reject(new Error("Audio device error"));
  });
  expect(pushToast).toHaveBeenCalledExactlyOnceWith("无法试听提示音", "error");
  expect(soundBtn().textContent).toBe("默认");
  expect(soundBtn().disabled).toBe(false);
  expect(useAppStore.getState().draft).toBe("Preserve sound draft");
});
