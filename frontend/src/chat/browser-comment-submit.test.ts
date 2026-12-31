/* @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BrowserSavedComment } from "../desktop/runtime";
import { useAppStore } from "../stores";
import { draftBrowserOwnerId } from "../stores/browser-workbench";
import { emptyComposerDraft } from "../stores/composer-drafts";
import type { ConversationDraftContext } from "../stores/types";
import { emptyConversationWorkbenchState } from "../stores/ui-slice";
import { dismissBrowserComment } from "./browser-comment-link";
import { browserSnapshot } from "./browser-comment-preview";
import { submitBrowserComment } from "./browser-comment-submit";
import { sendChatMessage } from "./send-chat-message";

vi.mock("./send-chat-message", () => ({ sendChatMessage: vi.fn() }));
vi.mock("../stores/composer-drafts", async importOriginal => ({
  ...await importOriginal<typeof import("../stores/composer-drafts")>(),
  isComposerConversationDeleted: (id: string) => id === "deleted-owner",
}));

const state = useAppStore.getState;
const initial = state();
const richDraft = { markdown: "**preserve**", document: { type: "doc" } };
const attachments = [{ id: "failed", name: "note", type: "text/plain", size: 33, status: "error" as const }];
const anchor = {
  id: "a", selector: "#target", text: "Point at this", rect: { x: 10, y: 20, width: 80, height: 40 },
  viewportSize: { width: 200, height: 100 },
};
const comment: BrowserSavedComment = {
  id: "comment:1", annotationFlow: "batch", text: "Change this", url: "https://fixture.test/annotation",
  primaryAnchor: anchor, additionalAnchors: [], anchors: [anchor], createdAt: 1, updatedAt: 2,
};
const deliver = (owner: string, tabId: string, text = comment.text, mode: "sync" | "remove" = "sync") =>
  submitBrowserComment({ owner, tabId, mode, comment: { ...comment, text } });

beforeEach(() => useAppStore.setState({
  conversationId: "live", activeConversationDraftId: null, conversationWorkbenchStates: {},
  selectedMentions: [], attachments, richDraft, draft: richDraft.markdown,
}));
afterEach(() => {
  expect(sendChatMessage).not.toHaveBeenCalled();
  useAppStore.setState(initial, true);
});

describe("linked browser annotations", () => {
  it("replaces only the matching tab's comment, preserving authored content and uploads", async () => {
    await deliver("live", "tab:a");
    await deliver("live", "tab:b");
    await deliver("live", "tab:a", "Updated");
    await deliver("live", "tab:a", "Updated");
    expect(state().selectedMentions).toMatchObject([
      { kind: "browser_annotation", name: "Point at this", targetId: "tab:a", note: "Updated",
        xPercent: .25, yPercent: .4, widthPercent: .4, heightPercent: .4, viewportWidth: 200, viewportHeight: 100 },
      { targetId: "tab:b", note: "Change this" },
    ]);
    await deliver("live", "tab:a", "Updated", "remove");
    await deliver("live", "tab:a", "Updated", "remove");
    expect(state().selectedMentions).toMatchObject([{ targetId: "tab:b", note: "Change this" }]);
    expect(state().attachments).toBe(attachments);
    expect(state().richDraft).toBe(richDraft);
    expect(state().draft).toBe(richDraft.markdown);
  });

  it("updates the inactive conversation, never a deleted conversation or the foreground draft", async () => {
    useAppStore.setState({ conversationWorkbenchStates: {
      other: { ...emptyConversationWorkbenchState(), draft: "Keep me", attachments },
    } });
    await deliver("other", "tab");
    await deliver("deleted-owner", "tab");
    expect(state().conversationWorkbenchStates.other).toMatchObject({
      draft: "Keep me", attachments, selectedMentions: [{ targetId: "tab" }],
    });
    await deliver("other", "tab", "Change this", "remove");
    expect(state().conversationWorkbenchStates.other.selectedMentions).toEqual([]);
    expect(state().conversationWorkbenchStates["deleted-owner"]).toBeUndefined();
    expect(state().selectedMentions).toEqual([]);
  });

  it("routes pre-conversation drafts to their own active or inactive slot", async () => {
    const owner = draftBrowserOwnerId("home");
    useAppStore.setState({
      conversationDrafts: { home: { id: "home" } as ConversationDraftContext },
      workspaceComposerDrafts: { home: { ...emptyComposerDraft(), draft: "Home" } },
    });
    await deliver(owner, "tab");
    await deliver(draftBrowserOwnerId("gone"), "tab");
    expect(state().workspaceComposerDrafts.home).toMatchObject({ draft: "Home", selectedMentions: [{ targetId: "tab" }] });
    expect(state().workspaceComposerDrafts.gone).toBeUndefined();
    expect(state().selectedMentions).toEqual([]);
    useAppStore.setState({ conversationId: null, activeConversationDraftId: "home" });
    await deliver(owner, "tab");
    expect(state().selectedMentions).toMatchObject([{ targetId: "tab" }]);
  });

  it("dismisses the exact current chip only, never a stale or unrelated reference", async () => {
    const overlay = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal("__MINICODE_RUNTIME__", { desktop: { embeddedBrowser: { commentOverlay: overlay } } });
    try {
      await deliver("live", "tab:a");
      const ref = state().selectedMentions[0];
      if (ref.kind !== "browser_annotation") throw new Error("Annotation expected");
      dismissBrowserComment(ref);
      expect(overlay).toHaveBeenCalledWith({
        action: "remove-linked", conversationId: "live", id: "tab:a", commentId: comment.id,
        expectedUrl: comment.url, text: comment.text,
      });
      await deliver("live", "tab:a", "New revision");
      dismissBrowserComment(ref);
      for (const item of [
        { ...ref, targetId: "different" }, { ...ref, path: ref.path + "%" }, { ...ref, path: "browser-comment:old:1" },
      ]) {
        useAppStore.setState({ selectedMentions: [item] });
        dismissBrowserComment(item);
      }
      expect(overlay).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("preserves selection order and the local crop without uploading it on add, edit, or discard", async () => {
    const region = { ...anchor, selector: "", text: "Selected area" };
    const button = { ...anchor, tagName: "BUTTON", id: "b" };
    const previewDataUrl = "data:image/png;base64,cG5n";
    const saved = { ...comment, primaryAnchor: region, additionalAnchors: [button], anchors: [region, button], previewDataUrl };
    const request = { owner: "live", tabId: "tab", comment: saved };
    await submitBrowserComment({ ...request, mode: "sync" });
    const ref = state().selectedMentions[0];
    if (ref.kind !== "browser_annotation") throw new Error("Annotation expected");
    expect(ref.browserSelections).toMatchObject([{ kind: "region" }, { kind: "element", elementType: "button", immediateText: anchor.text }]);
    expect(browserSnapshot(ref)?.dataUrl).toBe(previewDataUrl);
    expect(JSON.stringify(ref)).not.toContain(previewDataUrl);
    await submitBrowserComment({ ...request, mode: "sync", comment: { ...saved, text: "Revised" } });
    expect(state().selectedMentions).toMatchObject([{ note: "Revised" }]);
    await submitBrowserComment({ ...request, mode: "remove", comment: { ...saved, text: "Revised" } });
    expect(state().selectedMentions).toEqual([]);
    expect(sendChatMessage).not.toHaveBeenCalled();
  });

  it("does not include element crops by default or recover pixels removed by a detached owner", async () => {
    const request = { owner: "live", tabId: "tab", mode: "sync" as const,
      comment: { ...comment, previewDataUrl: "data:image/png;base64,cG5n" } };
    await submitBrowserComment(request);
    expect(state().selectedMentions[0]).not.toHaveProperty("browserScreenshotId");
    await submitBrowserComment({ ...request, includeElementScreenshot: true });
    expect(state().selectedMentions[0]).toHaveProperty("browserScreenshotId");
    await submitBrowserComment({ ...request, includeElementScreenshot: true, comment: { ...request.comment, previewDataUrl: null } });
    expect(state().selectedMentions[0]).not.toHaveProperty("browserScreenshotId");
  });

  it("ignores non-batch and unlinked input to the passive delivery path", async () => {
    await submitBrowserComment({ owner: "live", tabId: "tab", mode: "sync", comment: { ...comment, annotationFlow: undefined } });
    await deliver("live", "");
    expect(state().selectedMentions).toEqual([]);
  });
});
