/* @vitest-environment jsdom */
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAppStore } from "../stores";
import { ProcessShimmer, ProcessShimmerContext } from "./ProcessShimmer";

const previousReducedMotion = useAppStore.getState().reducedMotion;
let intersections: IntersectionObserverCallback;
let observed: Element;
const viewportRect = { x: 12, y: 12, width: 180, height: 20, top: 12, left: 12, bottom: 32, right: 192, toJSON() {} };

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    // The summary text may be clipped during a handoff while its status slot
    // remains on screen. Only that actual slot is visible in this scenario.
    return this.hasAttribute("data-shimmer-visibility-root") ? viewportRect
      : { ...viewportRect, width: 0, right: 12 };
  });
  vi.stubGlobal("IntersectionObserver", class {
    constructor(callback: IntersectionObserverCallback) { intersections = callback; }
    observe(element: Element) { observed = element; }
    disconnect() {}
  });
  useAppStore.setState({ reducedMotion: false });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  useAppStore.setState({ reducedMotion: previousReducedMotion });
});

it("starts the live title immediately in its visible status slot, then stops when that slot leaves the viewport", () => {
  const { container } = render(<span role="status" data-shimmer-visibility-root="">
    <ProcessShimmer startWithSweep>正在运行</ProcessShimmer>
  </span>);
  const slot = container.querySelector('[role="status"]')!;
  const shimmer = slot.querySelector(".process-shimmer")!;
  expect(observed).toBe(slot);
  expect(shimmer.hasAttribute("data-sweeping")).toBe(true);
  act(() => { vi.advanceTimersByTime(1000); });
  expect(shimmer.hasAttribute("data-sweeping")).toBe(false);
  act(() => { vi.advanceTimersByTime(3000); });
  expect(shimmer.hasAttribute("data-sweeping")).toBe(true);
  act(() => { intersections([{ target: slot, isIntersecting: false } as IntersectionObserverEntry], {} as IntersectionObserver); });
  expect(shimmer.hasAttribute("data-sweeping")).toBe(false);
  act(() => { vi.advanceTimersByTime(8000); });
  expect(shimmer.hasAttribute("data-sweeping")).toBe(false);
  act(() => { intersections([{ target: slot, isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver); });
  expect(shimmer.hasAttribute("data-sweeping")).toBe(true);
});

it("stops while the document is hidden and honors a changed application motion preference", () => {
  const { container } = render(<span role="status" data-shimmer-visibility-root="">
    <ProcessShimmer startWithSweep>正在运行</ProcessShimmer>
  </span>);
  const shimmer = container.querySelector(".process-shimmer")!;
  expect(shimmer.hasAttribute("data-sweeping")).toBe(true);
  vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  act(() => { document.dispatchEvent(new Event("visibilitychange")); });
  expect(shimmer.hasAttribute("data-sweeping")).toBe(false);
  vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  act(() => { document.dispatchEvent(new Event("visibilitychange")); });
  expect(shimmer.hasAttribute("data-sweeping")).toBe(true);
  act(() => { useAppStore.setState({ reducedMotion: true }); });
  expect(shimmer.hasAttribute("data-sweeping")).toBe(false);
  act(() => { vi.advanceTimersByTime(8000); });
  expect(shimmer.hasAttribute("data-sweeping")).toBe(false);
  act(() => { useAppStore.setState({ reducedMotion: false }); });
  expect(shimmer.hasAttribute("data-sweeping")).toBe(true);
});

it("keeps the expanded evidence static when the live header owns the animation", () => {
  const { container } = render(<ProcessShimmerContext.Provider value={false}>
    <ProcessShimmer startWithSweep>读取 backend/main.py</ProcessShimmer>
  </ProcessShimmerContext.Provider>);
  expect(container.textContent).toBe("读取 backend/main.py");
  expect(container.querySelector(".process-shimmer-sweep")).toBeNull();
  expect(vi.getTimerCount()).toBe(0);
});
