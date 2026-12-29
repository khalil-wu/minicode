/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DesktopWindowState } from "../desktop/runtime";
import { LanguageProvider } from "../i18n";
import { useAppStore } from "../stores";
import { DetachedBrowserTitlebar } from "./DetachedBrowserTitlebar";

const state = { isFocused: true, isMaximized: false, isFullScreen: false, zoomFactor: 1, isAlwaysOnTop: false };
function setup(platform = "darwin") {
  const unsubscribe = vi.fn();
  let publish!: (next: DesktopWindowState) => void;
  const controls = {
    setTitle: vi.fn(async (title: string) => title),
    getState: vi.fn(async () => state),
    onStateChanged: (handler: typeof publish) => { publish = handler; return unsubscribe; },
    focusSource: vi.fn(async () => true),
    setAlwaysOnTop: vi.fn(async (next: boolean) => next),
    close: vi.fn(), minimize: vi.fn(), maximize: vi.fn(),
  };
  vi.stubGlobal("__MINICODE_RUNTIME__", {
    initialNavigation: { conversationId: "source", detached: true, detachedKind: "browser" },
    desktop: { platformInfo: { platform, isDesktop: true }, windowControls: controls },
  });
  useAppStore.setState({ conversationId: "other", conversations: [
    { id: "source", title: "New chat", messageCount: 0, updatedAt: "2026-12-27" },
    { id: "other", title: "Other conversation", updatedAt: "2026-12-27" },
  ] });
  const restore = vi.fn(async () => true);
  const mount = () => render(<DetachedBrowserTitlebar title="Permission fixture" restore={restore} />);
  return { controls, restore, mount, publish: (value: DesktopWindowState) => publish(value), unsubscribe };
}
const button = (name: string) => screen.getByRole("button", { name, exact: true }) as HTMLButtonElement;
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("detached browser titlebar", () => {
  it("focuses the source conversation, restores pin state and accepts false on unpin", async () => {
    const { controls, mount, unsubscribe, publish } = setup();
    controls.getState.mockResolvedValueOnce({ ...state, isAlwaysOnTop: true });
    const owner = mount();
    const pin = await screen.findByRole("button", { name: "保持窗口置顶" });
    expect(pin.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getAllByRole("button")).toEqual([button("新聊天"), pin, button("还原到主窗口")]);
    expect(controls.setTitle).toHaveBeenCalledWith("Permission fixture");
    fireEvent.click(pin);
    await waitFor(() => expect(pin.getAttribute("aria-pressed")).toBe("false"));
    expect(controls.setAlwaysOnTop).toHaveBeenCalledExactlyOnceWith(false);
    fireEvent.click(button("新聊天"));
    await waitFor(() => expect(button("新聊天").disabled).toBe(false));
    expect(controls.focusSource).toHaveBeenCalledOnce();
    expect(screen.queryByRole("status")).toBeNull();
    act(() => publish({ ...state, isAlwaysOnTop: true, isFullScreen: true }));
    expect(pin.getAttribute("aria-pressed")).toBe("true");
    expect(document.querySelector("header")?.style.getPropertyValue("--detached-window-inset")).toBe("0px");
    owner.unmount();
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it("isolates failure states and keeps a pending restore from running twice", async () => {
    const { controls, mount, restore } = setup();
    controls.focusSource.mockResolvedValueOnce(false);
    controls.setAlwaysOnTop.mockRejectedValueOnce(new Error("native error"));
    let resolve!: (done: boolean) => void;
    restore.mockImplementationOnce(() => new Promise<boolean>(finish => { resolve = finish; }));
    mount();
    const pin = await screen.findByRole("button", { name: "保持窗口置顶" });
    fireEvent.click(button("新聊天"));
    expect((await screen.findByRole("status")).textContent).toBe("无法显示聊天");
    fireEvent.click(pin);
    await screen.findByText("无法更改窗口置顶状态");
    expect(pin.getAttribute("aria-pressed")).toBe("false");
    const back = button("还原到主窗口");
    fireEvent.click(back);
    expect(button("新聊天").disabled).toBe(true);
    expect(back.disabled).toBe(true);
    fireEvent.click(back);
    expect(restore).toHaveBeenCalledOnce();
    await act(async () => resolve(false));
    expect(screen.getByRole("status").textContent).toBe("无法将此标签页移回主窗口");
    fireEvent.click(back);
    await waitFor(() => expect(back.disabled).toBe(false));
    expect(restore).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("keeps leading actions and native controls on Windows while the tab loads", async () => {
    const { controls } = setup("win32");
    render(<LanguageProvider locale="en-US"><DetachedBrowserTitlebar title="Page" /></LanguageProvider>);
    const pin = await screen.findByRole("button", { name: "Keep window on top" });
    expect(screen.getAllByRole("button")[0]).toBe(pin);
    expect(button("Restore to main window").disabled).toBe(true);
    fireEvent.click(button("Minimize"));
    fireEvent.click(button("Maximize"));
    fireEvent.click(button("Close"));
    expect(controls.minimize).toHaveBeenCalledOnce();
    expect(controls.maximize).toHaveBeenCalledOnce();
    expect(controls.close).toHaveBeenCalledOnce();
  });

  it("reserves the native overlay and avoids duplicate window controls when its geometry changes", async () => {
    const { mount } = setup("win32");
    const previous = Object.getOwnPropertyDescriptor(navigator, "windowControlsOverlay");
    const overlay = Object.assign(new EventTarget(), { visible: true });
    Object.defineProperty(navigator, "windowControlsOverlay", { value: overlay, configurable: true });
    try {
      mount();
      await screen.findByRole("button", { name: "保持窗口置顶" });
      expect(document.querySelector("[data-window-controls-right]")).toBeTruthy();
      expect(document.querySelector(".mc-window-controls")).toBeNull();
      act(() => { overlay.visible = false; overlay.dispatchEvent(new Event("geometrychange")); });
      expect(document.querySelector("[data-window-controls-right]")).toBeNull();
      expect(document.querySelectorAll(".mc-window-controls")).toHaveLength(1);
    } finally {
      if (previous) Object.defineProperty(navigator, "windowControlsOverlay", previous);
      else Reflect.deleteProperty(navigator, "windowControlsOverlay");
    }
  });
});
