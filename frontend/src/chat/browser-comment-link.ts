import { desktop } from "../desktop/runtime";
import { browserOwnerId } from "../stores/browser-workbench";
import { useAppStore } from "../stores";
import type { BrowserAnnotationContextRef } from "../stores/types";

const batchPrefix = (tabId: string) => `browser-comment:batch:${encodeURIComponent(tabId)}:`;
export const browserCommentPath = (tabId: string, commentId: string) => batchPrefix(tabId) + encodeURIComponent(commentId);

// Only explicit chip dismissal removes a marker. A temporary draft clear
// during sending, a conversation switch, or failed admission must not.
export function dismissBrowserComment(ref: BrowserAnnotationContextRef) {
  const state = useAppStore.getState();
  const owner = browserOwnerId(state);
  if (state.selectedMentions.includes(ref)) releaseLinkedBrowserComment(ref, owner);
}

export function releaseLinkedBrowserComment(ref: BrowserAnnotationContextRef, owner: string) {
  const id = ref.targetId;
  if (!owner || !id) return;
  const prefix = batchPrefix(id);
  if (!ref.path.startsWith(prefix)) return;
  let commentId: string;
  try {
    commentId = decodeURIComponent(ref.path.slice(prefix.length));
  } catch {
    return;
  }
  if (!commentId || browserCommentPath(id, commentId) !== ref.path) return;
  // Closed pages leave a valid local attachment. They may no longer
  // have a host to notify, but the chip can still be removed normally.
  void desktop()?.embeddedBrowser?.commentOverlay?.({
    action: "remove-linked", conversationId: owner, id, commentId, expectedUrl: ref.url, text: ref.note,
  }).catch(() => {});
}
