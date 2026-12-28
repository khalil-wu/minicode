/* @vitest-environment jsdom */
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it } from "vitest";
import { clearReviewExpansion, useReviewExpansion } from "./review-expansion-state";
beforeEach(() => { clearReviewExpansion("expansion-a"); clearReviewExpansion("expansion-b"); });
afterEach(cleanup);

it("starts expanded, retains actual per-file overrides in its original route, and never stores them globally", () => {
  const stored = { ...localStorage };
  const hook = renderHook(({ owner }) => useReviewExpansion(owner), { initialProps: { owner: "expansion-a" } });
  expect(hook.result.current.state.expanded).toBe(true);
  act(() => hook.result.current.setFileOpen("same.ts", false));
  act(() => hook.result.current.setActivePath("same.ts"));
  hook.rerender({ owner: "expansion-b" });
  expect(hook.result.current.state.overrides.size).toBe(0);
  hook.rerender({ owner: "expansion-a" });
  expect(hook.result.current.state.overrides.get("same.ts")).toBe(false);
  expect(hook.result.current.state.activePath).toBe("same.ts");
  expect({ ...localStorage }).toEqual(stored);
});

it("clears per-file overrides on the real expand-all action, and focus opens only the requested file", () => {
  const hook = renderHook(() => useReviewExpansion("expansion-a"));
  act(() => hook.result.current.setFileOpen("a.ts", false));
  act(() => hook.result.current.setExpanded(false));
  expect(hook.result.current.state).toMatchObject({ expanded: false, overrides: new Map() });
  act(() => hook.result.current.focusFile("b.ts"));
  expect(hook.result.current.state).toEqual({ expanded: false, overrides: new Map([["b.ts", true]]), activePath: "b.ts" });
  act(() => hook.result.current.setExpanded(true));
  expect(hook.result.current.state).toEqual({ expanded: true, overrides: new Map(), activePath: "b.ts" });
});

it("W7FE2-02: keeps pure read snapshots during render and evicts least-recently-used routes past 20 entries", () => {
  const activeRoute = "lru-hot-route";
  const hot = renderHook(() => useReviewExpansion(activeRoute));
  act(() => hot.result.current.setFileOpen("hot.ts", false));

  // Populate 19 other routes (total 20)
  for (let i = 0; i < 19; i += 1) {
    const h = renderHook(() => useReviewExpansion(`lru-other-${i}`));
    act(() => h.result.current.setFileOpen(`f${i}.ts`, false));
    h.unmount();
  }

  // Touch activeRoute so it moves to MRU before adding route #21
  act(() => hot.result.current.setActivePath("hot.ts"));

  const overflow = renderHook(() => useReviewExpansion("lru-overflow-21"));
  act(() => overflow.result.current.setFileOpen("new.ts", false));
  overflow.unmount();

  // activeRoute must survive true LRU eviction, while oldest untouched route (lru-other-0) is evicted
  expect(hot.result.current.state.overrides.get("hot.ts")).toBe(false);
  expect(hot.result.current.state.activePath).toBe("hot.ts");
  const evicted = renderHook(() => useReviewExpansion("lru-other-0"));
  expect(evicted.result.current.state.overrides.size).toBe(0);

  // Reading an unknown route does not evict existing active routes during render
  const passive = renderHook(() => useReviewExpansion("lru-passive-read-only"));
  expect(passive.result.current.state.expanded).toBe(true);
  expect(hot.result.current.state.overrides.get("hot.ts")).toBe(false);

  clearReviewExpansion(activeRoute);
  clearReviewExpansion("lru-overflow-21");
  for (let i = 0; i < 19; i += 1) clearReviewExpansion(`lru-other-${i}`);
});
