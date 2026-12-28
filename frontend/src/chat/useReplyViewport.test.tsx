/* @vitest-environment jsdom */
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useRef } from "react";
import { useReplyViewport } from "./useReplyViewport";

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it("measures only actual viewport heights and retains the last visible height while a pane is hidden", () => {
  let resized: ResizeObserverCallback;
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: ResizeObserverCallback) { resized = callback; }
    observe() {} disconnect() {}
  });
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);
  function View() {
    const scroll = useRef<HTMLDivElement>(null);
    const viewportHeight = useReplyViewport(scroll);
    return <div ref={scroll} style={{ padding: 0 }}><div style={{ minHeight: viewportHeight }} /></div>;
  }
  const view = render(<View />);
  const scroll = view.container.firstChild as HTMLElement;
  const reply = scroll.firstChild as HTMLElement;
  expect(reply.style.minHeight).toBe("600px");
  for (const width of [900, 850, 800, 750]) act(() => resized([
    { contentRect: { width, height: 600 } } as ResizeObserverEntry,
  ], {} as ResizeObserver));
  expect(reply.style.minHeight).toBe("600px");
  act(() => resized([{ contentRect: { width: 750, height: 450 } } as ResizeObserverEntry], {} as ResizeObserver));
  expect(reply.style.minHeight).toBe("450px");
  act(() => resized([{ contentRect: { width: 750, height: 0 } } as ResizeObserverEntry], {} as ResizeObserver));
  expect(reply.style.minHeight).toBe("450px");
  expect(scroll.style.getPropertyValue("--reply-viewport-height")).toBe("");
});
