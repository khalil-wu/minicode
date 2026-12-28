/* @vitest-environment jsdom */
import { beforeEach, expect, it, vi } from "vitest";
import { createStore } from "zustand/vanilla";
import "./index";
import { createWorkspaceSlice } from "./workspace-slice";
import { loadInitialLayout, LS } from "./shared-helpers";
import type { AppStore } from "./types";

const host = vi.hoisted(() => ({ width: undefined as number | undefined, set: vi.fn(),
  initializeSidebarWidth: vi.fn((_legacy?: number): { width: number; error?: string } => ({ width: 340 })) }));
vi.mock("../desktop/runtime", () => ({
  desktop: () => ({ preferences: host }), isDesktop: () => true, openPath: vi.fn(),
}));
vi.mock("../overlays/ToastContainer", () => ({ pushToast: vi.fn() }));

beforeEach(() => {
  localStorage.clear();
  host.width = undefined;
  host.set.mockReset().mockImplementation(async ({ sidebarWidth }: { sidebarWidth: number }) => { host.width = sidebarWidth; return { sidebarWidth }; });
  host.initializeSidebarWidth.mockReset().mockImplementation((legacy?: number) => ({ width: host.width ?? legacy ?? 340 }));
});

const windowStore = () => createStore<AppStore>((...args) => createWorkspaceSlice(...args) as AppStore);

it("initializes the expanded host width before layout, importing a collapsed legacy window's width", () => {
  localStorage.setItem(LS.layout.leftWidth, "0");
  localStorage.setItem(LS.layout.leftExpandedWidth, "373.75");
  expect(loadInitialLayout()).toMatchObject({ leftSidebarWidth: 373.75, leftSidebarExpandedWidth: 373.75 });
  expect(host.initializeSidebarWidth).toHaveBeenLastCalledWith(373.75);
  host.width = 391.25;
  expect(loadInitialLayout()).toMatchObject({ leftSidebarWidth: 391.25, leftSidebarExpandedWidth: 391.25 });
});

it("restores fractional desktop widths and prioritizes the stored ratio after resizing", () => {
  const runtime = window.__MINICODE_RUNTIME__;
  try {
    window.__MINICODE_RUNTIME__ = { desktop: { platformInfo: { platform: "darwin" } } } as never;
    host.width = 290;
    const range = window.innerWidth - 290 - 2 * 320;
    const manual = 320 + range / 4 + 0.25;
    localStorage.setItem(LS.layout.rightWidth, String(manual));
    expect(loadInitialLayout()).toMatchObject({
      rightSidebarWidth: manual,
      rightSidebarWidthRatio: (manual - 320) / range,
    });
    localStorage.setItem(LS.layout.rightWidthRatio, "0.5");
    expect(loadInitialLayout().rightSidebarWidthRatio).toBe(0.5);
  } finally {
    window.__MINICODE_RUNTIME__ = runtime;
  }
});

it("saves only completed width changes while existing windows and their collapse remain independent", async () => {
  const first = windowStore(), second = windowStore();
  first.getState().setLeftSidebarWidth(383.75, { persist: false });
  expect(host.set).not.toHaveBeenCalled();
  first.getState().setLeftSidebarWidth(383.75);
  expect(host.set).toHaveBeenCalledWith({ sidebarWidth: 383.75 });
  expect(second.getState().leftSidebarWidth).toBe(340);
  expect(windowStore().getState().leftSidebarWidth).toBe(383.75);
  second.getState().toggleLeftSidebar();
  second.getState().toggleLeftSidebar();
  expect(host.set).toHaveBeenCalledTimes(1);
  expect(localStorage.getItem(LS.layout.leftWidth)).toBeNull();
  first.getState().setLeftSidebarWidth(399.25, { persist: false });
  first.getState().setLeftSidebarWidth(399.25);
  expect(first.getState()).toMatchObject({ leftSidebarWidth: 399.25, leftSidebarExpandedWidth: 399.25 });
  expect(windowStore().getState().leftSidebarWidth).toBe(399.25);
  expect(host.set).toHaveBeenCalledTimes(2);
});

it("keeps the edited width on a rejected host save and lets the same width be saved again", async () => {
  const store = windowStore();
  host.set.mockRejectedValueOnce(new Error("Actual disk failure"));
  store.getState().setLeftSidebarWidth(384.25);
  await Promise.resolve();
  expect(store.getState().leftSidebarWidth).toBe(384.25);
  expect(windowStore().getState().leftSidebarWidth).toBe(340);
  store.getState().setLeftSidebarWidth(384.25);
  expect(host.set).toHaveBeenCalledTimes(2);
});

it("retries after consecutive rejected writes and persists an explicit reset even at the local initial width", async () => {
  const store = windowStore();
  host.set.mockRejectedValueOnce(new Error("First write failed")).mockRejectedValueOnce(new Error("Second write failed"));
  store.getState().setLeftSidebarWidth(380);
  store.getState().setLeftSidebarWidth(400);
  await Promise.resolve();
  store.getState().setLeftSidebarWidth(380);
  expect(host.set).toHaveBeenCalledTimes(3);
  const other = windowStore();
  host.width = 399.25;
  other.getState().setLeftSidebarWidth(380);
  expect(host.width).toBe(380);
});

it("starts with the authored local width and reports an actual migration failure without losing the legacy value", () => {
  localStorage.setItem(LS.layout.leftWidth, "373.75");
  host.initializeSidebarWidth.mockReturnValueOnce({ width: 373.75, error: "Disk is read-only" });
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  expect(windowStore().getState().leftSidebarWidth).toBe(373.75);
  expect(log).toHaveBeenCalledWith("Sidebar width migration failed", "Disk is read-only");
  expect(localStorage.getItem(LS.layout.leftWidth)).toBe("373.75");
  log.mockRestore();
});
