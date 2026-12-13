/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { DesktopPreferences, DesktopPreferencesPatch } from "../desktop/runtime";
import { useDesktopBehaviorPreferences } from "../hooks/useDesktopBehaviorPreferences";
import { DesktopLanguageProvider } from "../i18n";
import { defaultWorkbenchPreferences } from "../lib/workbench-preferences";
import { useAppStore } from "../stores";
import { GeneralTab } from "./GeneralTab";
import { pushToast } from "./ToastContainer";

vi.mock("../hooks/usePluginsFeature", () => ({
  usePluginsFeature: () => ({ enabled: false, locked: false, error: "" }), setPluginsFeatureEnabled: vi.fn(),
}));
vi.mock("./ToastContainer", () => ({ pushToast: vi.fn() }));

function Settings() {
  useDesktopBehaviorPreferences();
  return <GeneralTab />;
}

const draft = "Unsent $skill @file draft";

// Delay only the native preference write. Keep the shared preference owner,
// the desktop behavior mirror and the mounted controls active during rollback.
async function mount(locale: "zh-CN" | "en-US") {
  let current = { ...defaultWorkbenchPreferences, defaultTaskDirectory: "/tasks", fileOpenTarget: "minicode",
    fileOpenTargetPerPath: {}, defaultTerminalLocation: "bottom", primaryNumberShortcutTarget: "tabs",
    localeOverride: locale, systemLocale: locale, showContextWindowUsage: true, composerPlainTextMode: true,
    sendShortcut: "enter", followUpBehavior: "queue", enabledReasoningEfforts: ["medium"] } as DesktopPreferences;
  const set = vi.fn(async (patch: DesktopPreferencesPatch) => {
    current = { ...current, ...patch } as DesktopPreferences;
    return current;
  });
  const stop = vi.fn();
  window.__MINICODE_RUNTIME__ = { desktop: {
    platformInfo: { isDesktop: true, platform: "linux" },
    preferences: { get: async () => current, set, onChanged: () => stop, getStartupStatus: async () => false,
      getTargets: async () => ({ fileOpenTargets: [], terminalShellTargets: [] }) },
  } } as never;
  useAppStore.setState({ draft, followUpBehavior: "queue", composerPlainTextMode: true, sendShortcut: "enter" });
  const view = render(<DesktopLanguageProvider><Settings /></DesktopLanguageProvider>);
  await screen.findByRole("switch", { name: locale === "en-US" ? "Show context usage in the composer" : "在输入框中显示上下文使用情况" });
  const failNext = () => {
    let fail!: (error: Error) => void;
    set.mockReturnValueOnce(new Promise<DesktopPreferences>((_, reject) => { fail = reject; }));
    return () => act(async () => fail(new Error("native write failed")));
  };
  return { set, failNext, stop, unmount: view.unmount };
}

afterEach(() => { cleanup(); delete window.__MINICODE_RUNTIME__; vi.clearAllMocks(); });

it.each([
  ["en-US", "Queue", "Steer", "Plain text composer", "Could not save follow-up behavior", "Could not save plain text preference"],
  ["zh-CN", "排队", "引导", "纯文本编辑器", "无法保存后续消息的处理方式", "无法保存纯文本偏好设置"],
] as const)("rolls back only the failed composer setting and supports retry in %s", async (locale, queueLabel, steerLabel, plainLabel, followError, plainError) => {
  const native = await mount(locale);
  const queue = screen.getByRole("button", { name: queueLabel, pressed: true });
  const steer = screen.getByRole("button", { name: steerLabel, pressed: false });
  const plain = screen.getByRole("switch", { name: plainLabel, checked: true });
  const failFollow = native.failNext();
  steer.focus();
  fireEvent.click(steer);
  expect(native.set).toHaveBeenCalledExactlyOnceWith({ followUpBehavior: "steer" });
  expect(steer.getAttribute("aria-pressed")).toBe("true");
  expect(useAppStore.getState()).toMatchObject({ draft, followUpBehavior: "steer" });
  expect(pushToast).not.toHaveBeenCalled();
  await failFollow();
  expect(document.activeElement).toBe(steer);
  expect(queue.getAttribute("aria-pressed")).toBe("true");
  expect(useAppStore.getState()).toMatchObject({ draft, followUpBehavior: "queue" });
  expect(pushToast).toHaveBeenCalledExactlyOnceWith(followError, "error");
  await act(async () => { fireEvent.click(steer); });
  expect(steer.getAttribute("aria-pressed")).toBe("true");
  const failPlain = native.failNext();
  fireEvent.click(plain);
  expect(plain.getAttribute("aria-checked")).toBe("false");
  expect(plain).toHaveProperty("disabled", false);
  expect(useAppStore.getState()).toMatchObject({ draft, composerPlainTextMode: false, followUpBehavior: "steer" });
  await failPlain();
  expect(plain.getAttribute("aria-checked")).toBe("true");
  expect(pushToast).toHaveBeenLastCalledWith(plainError, "error");
  expect(useAppStore.getState()).toMatchObject({ draft, composerPlainTextMode: true, followUpBehavior: "steer" });
  await act(async () => { fireEvent.click(plain); });
  expect(native.set.mock.calls).toEqual([[{ followUpBehavior: "steer" }], [{ followUpBehavior: "steer" }],
    [{ composerPlainTextMode: false }], [{ composerPlainTextMode: false }]]);
  expect(useAppStore.getState()).toMatchObject({ draft, sendShortcut: "enter", followUpBehavior: "steer", composerPlainTextMode: false });
  expect(pushToast).toHaveBeenCalledTimes(2);
  native.unmount();
  expect(native.stop).toHaveBeenCalledTimes(1);
});

it("keeps a newer selection and a separate context write when an older write fails", async () => {
  const native = await mount("en-US");
  const failOld = native.failNext();
  fireEvent.click(screen.getByRole("button", { name: "Steer" }));
  const context = screen.getByRole("switch", { name: "Show context usage in the composer" });
  fireEvent.click(context);
  expect(context.getAttribute("aria-checked")).toBe("false");
  fireEvent.click(screen.getByRole("button", { name: "Queue" }));
  fireEvent.click(screen.getByRole("button", { name: "Steer" }));
  await waitFor(() => expect(native.set).toHaveBeenCalledTimes(4));
  await failOld();
  expect(screen.getByRole("button", { name: "Steer", pressed: true })).toBeTruthy();
  expect(context.getAttribute("aria-checked")).toBe("false");
  expect(useAppStore.getState()).toMatchObject({ draft, followUpBehavior: "steer", composerPlainTextMode: true });
  expect(pushToast).toHaveBeenCalledExactlyOnceWith("Could not save follow-up behavior", "error");
});
