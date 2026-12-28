/* @vitest-environment jsdom */
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "../stores";
import {
  SIDEBAR_SECTIONS_EVENT,
  normalizeSidebarSections,
  useSidebarSections,
  type SidebarSection,
} from "./thread-metadata";

const pushToastMock = vi.hoisted(() => vi.fn());
vi.mock("../overlays/ToastContainer", () => ({ pushToast: pushToastMock }));
vi.mock("../hooks/useWebSocket", () => ({
  getWebSocket: () => ({ sessionId: "session-test" }),
}));

describe("normalizeSidebarSections", () => {
  it("returns empty array for non-array values", () => {
    expect(normalizeSidebarSections(undefined)).toEqual([]);
    expect(normalizeSidebarSections(null)).toEqual([]);
    expect(normalizeSidebarSections({})).toEqual([]);
    expect(normalizeSidebarSections("sections")).toEqual([]);
    expect(normalizeSidebarSections(42)).toEqual([]);
  });

  it("drops non-object entries and sanitizes non-array or mixed item_keys while preserving valid references", () => {
    const valid: SidebarSection = { id: "s1", name: "Valid", appearance: null, item_keys: ["thread:1"] };
    const result = normalizeSidebarSections([
      null,
      undefined,
      "bad",
      123,
      ["nested"],
      { id: "s2", name: "Missing keys", appearance: null },
      { id: "s3", name: "Bad keys", appearance: null, item_keys: {} },
      { id: "s4", name: "Mixed keys", appearance: null, item_keys: ["thread:2", 99, null, "thread:3"] },
      valid,
    ]);
    expect(result).toEqual([
      { id: "s2", name: "Missing keys", appearance: null, item_keys: [] },
      { id: "s3", name: "Bad keys", appearance: null, item_keys: [] },
      { id: "s4", name: "Mixed keys", appearance: null, item_keys: ["thread:2", "thread:3"] },
      valid,
    ]);
    expect(result[3]).toBe(valid);
  });
});

describe("useSidebarSections", () => {
  beforeEach(() => {
    pushToastMock.mockReset();
    useAppStore.setState({ isConnected: true });
  });

  afterEach(() => {
    useAppStore.setState({ isConnected: false });
    vi.unstubAllGlobals();
  });

  it("sanitizes malformed /sections responses at the hook boundary", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      sections: [
        null,
        "bad",
        { id: "missing", name: "Missing keys", appearance: null },
        { id: "non-array", name: "Bad keys", appearance: null, item_keys: { a: 1 } },
      ],
    })));

    const { result } = renderHook(() => useSidebarSections());
    await waitFor(() => expect(result.current.sections).toHaveLength(2));
    expect(result.current.sections).toEqual([
      { id: "missing", name: "Missing keys", appearance: null, item_keys: [] },
      { id: "non-array", name: "Bad keys", appearance: null, item_keys: [] },
    ]);
    expect(pushToastMock).not.toHaveBeenCalled();
  });

  it("falls back to [] when /sections returns non-array or null payload", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ sections: "invalid" })));
    const { result } = renderHook(() => useSidebarSections());
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    expect(result.current.sections).toEqual([]);

    vi.stubGlobal("fetch", vi.fn(async () => Response.json(null)));
    const second = renderHook(() => useSidebarSections());
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    expect(second.result.current.sections).toEqual([]);
  });

  it("sanitizes malformed SIDEBAR_SECTIONS_EVENT details at the hook boundary", async () => {
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
    const { result } = renderHook(() => useSidebarSections());

    act(() => {
      window.dispatchEvent(new CustomEvent(SIDEBAR_SECTIONS_EVENT, { detail: undefined }));
    });
    expect(result.current.sections).toEqual([]);

    act(() => {
      window.dispatchEvent(new CustomEvent(SIDEBAR_SECTIONS_EVENT, { detail: { not: "array" } }));
    });
    expect(result.current.sections).toEqual([]);

    act(() => {
      window.dispatchEvent(new CustomEvent(SIDEBAR_SECTIONS_EVENT, {
        detail: [
          null,
          ["bad"],
          { id: "e1", name: "Missing", appearance: null },
          { id: "e2", name: "Mixed", appearance: null, item_keys: ["thread:a", 123] },
        ],
      }));
    });
    expect(result.current.sections).toEqual([
      { id: "e1", name: "Missing", appearance: null, item_keys: [] },
      { id: "e2", name: "Mixed", appearance: null, item_keys: ["thread:a"] },
    ]);
  });
});
