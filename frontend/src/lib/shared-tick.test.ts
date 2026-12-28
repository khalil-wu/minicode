/* @vitest-environment jsdom */
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useSharedSecondTick } from "./shared-tick";

afterEach(() => { cleanup(); vi.useRealTimers(); });

describe("shared second clock", () => {
  it("updates active readers together and stops after the last reader leaves", () => {
    vi.useFakeTimers();
    vi.setSystemTime(1000);
    const a = renderHook(() => useSharedSecondTick(true));
    const b = renderHook(() => useSharedSecondTick(true));
    expect(vi.getTimerCount()).toBe(1);
    act(() => vi.advanceTimersByTime(1000));
    expect(a.result.current).toBe(2000);
    expect(b.result.current).toBe(2000);
    a.unmount();
    act(() => vi.advanceTimersByTime(1000));
    expect(b.result.current).toBe(3000);
    expect(vi.getTimerCount()).toBe(1);
    b.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});

it("suspends the document clock while hidden and refreshes all readers on return", () => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000);
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  const show = (state: DocumentVisibilityState) => act(() => {
    visibility.mockReturnValue(state);
    document.dispatchEvent(new Event("visibilitychange"));
  });
  try {
    const a = renderHook(() => useSharedSecondTick(true));
    const b = renderHook(() => useSharedSecondTick(true));
    expect(vi.getTimerCount()).toBe(0);
    act(() => vi.advanceTimersByTime(5_001));
    expect(a.result.current).toBe(1_000);
    show("visible");
    expect([a.result.current, b.result.current]).toEqual([6_001, 6_001]);
    expect(vi.getTimerCount()).toBe(1);
    act(() => vi.advanceTimersByTime(250));
    show("hidden");
    expect(a.result.current).toBe(6_251);
    expect(vi.getTimerCount()).toBe(0);
    a.unmount();
    b.unmount();
    show("visible");
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    visibility.mockRestore();
  }
});
