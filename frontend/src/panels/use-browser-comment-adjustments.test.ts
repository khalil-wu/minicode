/* @vitest-environment jsdom */

import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BrowserAdjustmentState, BrowserCommentOverlaySession } from "../desktop/runtime";
import { useBrowserCommentAdjustments } from "./use-browser-comment-adjustments";

const designOverlay = vi.hoisted(() => vi.fn());
vi.mock("../desktop/runtime", () => ({ desktop: () => ({ embeddedBrowser: { designOverlay } }) }));
vi.mock("../i18n", () => ({ useI18n: () => ({ locale: "en-US" }) }));

const initial: BrowserAdjustmentState = {
  elementTagName: "button", text: "Point at this", revision: 0, declarations: [{ property: "opacity", previousValue: "1" }],
};
const open = (sessionId = "first"): BrowserCommentOverlaySession => ({
  sessionId, adjustable: true, url: "https://fixture.test/", text: "",
  primaryAnchor: { id: "target", selector: "#target" }, additionalAnchors: [], createdAt: 0, updatedAt: 0,
});
const target = { tabId: "tab", conversationId: "owner", navigationGeneration: 4, inline: true };
const show = (session = open()) => renderHook(
  ({ current }) => useBrowserCommentAdjustments({ ...target, session: current }), { initialProps: { current: session } },
);

describe("trusted browser selection adjustments", () => {
  beforeEach(() => { designOverlay.mockReset().mockResolvedValue({ adjustments: initial }); });
  afterEach(cleanup);

  it("rejects non-elements and multiple anchors and never submits a selector to designOverlay", async () => {
    const { result, rerender } = show({ ...open(), adjustable: false });
    expect(result.current.toggle).toBeUndefined();
    rerender({ current: { ...open(), additionalAnchors: [open().primaryAnchor] } });
    expect(result.current.toggle).toBeUndefined();
    rerender({ current: open() });
    await act(async () => { await result.current.toggle?.(); });
    expect(designOverlay).toHaveBeenCalledWith({
      action: "inspect-comment", id: "tab", conversationId: "owner", expectedUrl: "https://fixture.test/",
      navigationGeneration: 4, sessionId: "first",
    });
    expect(result.current.expanded).toBe(true);
  });

  it("coalesces scrubbing, ignores a late acknowledgement and blocks saving invalid edits until fixed", async () => {
    const { result } = show();
    await act(async () => { await result.current.toggle?.(); });
    let release!: (response: unknown) => void;
    designOverlay.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    act(() => {
      result.current.change({ opacity: "0.9" });
      result.current.change({ opacity: "0.7" });
    });
    expect(result.current.blocked).toBe(true);
    await waitFor(() => expect(designOverlay).toHaveBeenCalledTimes(2));
    expect(designOverlay.mock.calls[1][0]).toMatchObject({ action: "preview-comment", revision: 2, values: { opacity: "0.7" } });
    designOverlay.mockResolvedValueOnce({ adjustments: { invalid: true } });
    act(() => result.current.change({ color: "invalid" }));
    await waitFor(() => expect(result.current.error).toBe("Invalid CSS value."));
    expect(result.current.blocked).toBe(true);
    const edits = { declarations: [{ property: "opacity", previousValue: "1", value: "0.5" }] };
    designOverlay.mockResolvedValueOnce({ adjustments: { ...initial, revision: 4, edits } });
    act(() => result.current.change({ opacity: "0.5" }));
    await waitFor(() => expect(result.current.changed).toBe(true));
    await act(async () => { release({ adjustments: { ...initial, revision: 2 } }); });
    expect(result.current.blocked).toBe(false);
    expect(result.current.state?.revision).toBe(4);
    expect(result.current.values).toEqual({ opacity: "0.5" });
  });

  it("never imports an outstanding inspection into another document or overwrites a saved adjustment", async () => {
    const { result, rerender } = show();
    let release!: (response: unknown) => void;
    designOverlay.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    act(() => { void result.current.toggle?.(); });
    const edits = { declarations: [], text: { previousValue: "Point at this", value: "Saved" } };
    rerender({ current: { ...open("second"), adjustments: { ...initial, edits, revision: 3 } } });
    await act(async () => { release({ adjustments: initial }); });
    expect(result.current.expanded).toBe(false);
    expect(result.current.values).toEqual({ text: "Saved" });
    expect(result.current.changed).toBe(true);
    expect(result.current.blocked).toBe(false);
    await act(async () => { await result.current.toggle?.(); });
    expect(result.current.expanded).toBe(true);
    expect(designOverlay).toHaveBeenCalledTimes(1);
  });
});
