/* @vitest-environment jsdom */
import { useRef } from "react";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useNativeDiffLayout } from "./useNativeDiffLayout";

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
it("keeps a widened diff inline until its input changes, while ignoring zero-size hidden layouts", () => {
  let width = 1100; let resize!: () => void;
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(() => width);
  vi.stubGlobal("ResizeObserver", class { constructor(callback: () => void) { resize = callback; } observe() {} disconnect() {} });
  function Surface({ identity, accessible = false }: { identity: string; accessible?: boolean }) {
    const host = useRef<HTMLDivElement>(null); const sideBySide = useNativeDiffLayout(host, identity, () => accessible);
    return <div ref={host} data-testid="layout" data-side-by-side={sideBySide} />;
  }
  const view = render(<Surface identity="first.ts" />);
  expect(screen.getByTestId("layout").dataset.sideBySide).toBe("true");
  act(() => { width = 500; resize(); }); // Monaco itself handles narrow automatic mode.
  act(() => { width = 1100; resize(); });
  expect(screen.getByTestId("layout").dataset.sideBySide).toBe("false");
  act(() => { width = 0; resize(); }); act(() => { width = 1100; resize(); });
  expect(screen.getByTestId("layout").dataset.sideBySide).toBe("false");
  view.rerender(<Surface identity="second.ts" />);
  expect(screen.getByTestId("layout").dataset.sideBySide).toBe("true");
  view.rerender(<Surface identity="second.ts" accessible />);
  act(() => { width = 500; resize(); }); act(() => { width = 1100; resize(); });
  expect(screen.getByTestId("layout").dataset.sideBySide).toBe("true");
});
