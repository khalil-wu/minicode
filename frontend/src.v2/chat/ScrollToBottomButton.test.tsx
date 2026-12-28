// @vitest-environment jsdom
import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { isPastScrollBottomThreshold, useComposerOverlayHeight } from "./ScrollToBottomButton";

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it("only reads tail geometry when the reserved reply space can change visibility", () => {
  const scroll = document.createElement("div");
  Object.defineProperties(scroll, { scrollHeight: { value: 2400 }, clientHeight: { value: 400 } });
  const tail = document.createElement("div");
  const content = document.createElement("div");
  const measure = vi.spyOn(tail, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 300, 400));
  content.getBoundingClientRect = () => new DOMRect(0, 0, 300, 170);
  const visible = (gap: number) => {
    scroll.scrollTop = 2000 - gap;
    return isPastScrollBottomThreshold(scroll, 400, tail, content);
  };
  expect(visible(112)).toBe(false);
  expect(visible(513)).toBe(true);
  expect(measure).not.toHaveBeenCalled();
  expect(visible(342)).toBe(false);
  expect(visible(342.5)).toBe(true);
  expect(measure).toHaveBeenCalledTimes(2);
});

it("tracks only mounted overlays, coalesces measurements and clears the last pending frame", async () => {
  const region = document.createElement("div");
  const target = document.createElement("div");
  const input = document.createElement("textarea");
  region.append(input);
  const measure = vi.spyOn(region, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 200, 300, 50));
  const scan = vi.spyOn(region, "querySelectorAll");
  const observe = vi.fn();
  const unobserve = vi.fn();
  const disconnect = vi.fn();
  let resize!: () => void;
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: () => void) { resize = callback; }
    observe = observe;
    unobserve = unobserve;
    disconnect = disconnect;
  });
  const frames = new Map<number, FrameRequestCallback>();
  let id = 0;
  vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => { frames.set(id, fn); return id++; });
  vi.stubGlobal("cancelAnimationFrame", (key: number) => frames.delete(key));
  const flush = async () => {
    await Promise.resolve();
    expect(frames.size).toBe(1);
    for (const frame of frames.values()) frame(0);
    frames.clear();
    return target.style.getPropertyValue("--thread-composer-overlay-height");
  };
  const view = renderHook(() => useComposerOverlayHeight(region, target));
  input.className = "typing";
  input.style.height = "80px";
  await Promise.resolve();
  expect(frames.size).toBe(0);
  expect(measure).not.toHaveBeenCalled();
  expect(observe).not.toHaveBeenCalled();

  const wrapper = document.createElement("div");
  const menu = document.createElement("div");
  menu.className = "composer-add-menu";
  menu.getBoundingClientRect = () => menu.hidden ? new DOMRect() : new DOMRect(0, 98.5, 40, 10);
  wrapper.append(menu);
  region.append(wrapper);
  expect(await flush()).toBe("102px");
  expect(observe.mock.calls).toEqual([[region], [menu]]);
  const secondary = document.createElement("div");
  secondary.getBoundingClientRect = () => new DOMRect(0, 150, 40, 10);
  region.append(secondary);
  await Promise.resolve();
  secondary.dataset.composerOverlay = "true";
  menu.hidden = true;
  resize();
  resize();
  expect(await flush()).toBe("50px");
  expect(measure).toHaveBeenCalledTimes(2);
  expect(observe).toHaveBeenCalledTimes(3);
  delete secondary.dataset.composerOverlay;
  expect(await flush()).toBe("");
  expect(unobserve).toHaveBeenCalledWith(secondary);
  menu.hidden = false;
  expect(await flush()).toBe("102px");
  wrapper.remove();
  expect(await flush()).toBe("");
  expect(unobserve).toHaveBeenCalledWith(menu);
  expect(disconnect).toHaveBeenCalledOnce();
  expect(scan).toHaveBeenCalledOnce();
  secondary.className = "composer-menu-list";
  expect(await flush()).toBe("50px");
  resize();
  view.unmount();
  expect(frames.size).toBe(0);
  expect(target.style.getPropertyValue("--thread-composer-overlay-height")).toBe("");
});
