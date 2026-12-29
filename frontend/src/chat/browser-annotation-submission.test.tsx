/* @vitest-environment jsdom */
import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "../stores";
import { browserCommentPath } from "./browser-comment-link";
import {
  submitBrowserAnnotations, useBrowserAnnotationAvailability, useBrowserAnnotationSubmission,
} from "./browser-annotation-submission";

const initial = useAppStore.getState();
const selection = {
  kind: "browser_annotation" as const, path: browserCommentPath("tab", "note"), targetId: "tab",
  name: "Element", note: "Existing note", url: "https://fixture.test/annotation",
};

beforeEach(() => useAppStore.setState({
  conversationId: "owner", composerDraftsReady: true, pendingConversationSwitchId: null,
  selectedMentions: [selection], attachments: [], draft: "Keep my text",
}));
afterEach(() => {
  cleanup();
  useAppStore.setState(initial, true);
});

describe("annotation toolbar and active composer", () => {
  it("tracks submission availability and does not fall back to a missing composer", async () => {
    const available = renderHook(() => useBrowserAnnotationAvailability("owner"));
    expect(available.result.current).toBe(false);
    const send = vi.fn().mockResolvedValue(undefined);
    const composer = renderHook(enabled => useBrowserAnnotationSubmission("owner", enabled, send), { initialProps: true });
    expect(available.result.current).toBe(true);
    await submitBrowserAnnotations("owner", "tab", ["note"]);
    expect(send).toHaveBeenCalledOnce();
    composer.rerender(false);
    expect(available.result.current).toBe(false);
    expect(submitBrowserAnnotations("owner", "tab", ["note"])).toBeUndefined();
    composer.rerender(true);
    expect(available.result.current).toBe(true);
    composer.unmount();
    expect(available.result.current).toBe(false);
    expect(submitBrowserAnnotations("owner", "tab", ["note"])).toBeUndefined();
    expect(send).toHaveBeenCalledOnce();
  });

  it("rechecks the active browser, owner, exact comment IDs and pending operations at click time", () => {
    const send = vi.fn().mockResolvedValue(undefined);
    renderHook(() => useBrowserAnnotationSubmission("owner", true, send));
    submitBrowserAnnotations("other", "tab", ["note"]);
    submitBrowserAnnotations("owner", "other-tab", ["note"]);
    submitBrowserAnnotations("owner", "tab", ["note", "unknown"]);
    submitBrowserAnnotations("owner", "tab", []);
    useAppStore.setState({ conversationId: "other" });
    submitBrowserAnnotations("owner", "tab", ["note"]);
    useAppStore.setState({ conversationId: "owner", pendingConversationSwitchId: "other" });
    submitBrowserAnnotations("owner", "tab", ["note"]);
    useAppStore.setState({ pendingConversationSwitchId: null, composerDraftsReady: false });
    submitBrowserAnnotations("owner", "tab", ["note"]);
    for (const status of ["error", "uploading"] as const) {
      useAppStore.setState({ composerDraftsReady: true, attachments: [{ id: "failed", name: "name", type: "text", size: 5, status }] });
      submitBrowserAnnotations("owner", "tab", ["note"]);
    }
    expect(send).not.toHaveBeenCalled();
    expect(useAppStore.getState().draft).toBe("Keep my text");
    expect(useAppStore.getState().selectedMentions).toEqual([selection]);
  });
});
