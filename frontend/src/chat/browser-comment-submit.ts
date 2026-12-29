import { desktop, type BrowserSavedComment, type EmbeddedBrowserState } from "../desktop/runtime";
import { translateApp } from "../i18n";
import { captureSteerTurnId } from "../lib/steer-command";
import { useAppStore } from "../stores";
import { isComposerConversationDeleted } from "../stores/composer-drafts";
import type { BrowserAnnotationContextRef } from "../stores/types";
import { emptyConversationWorkbenchState } from "../stores/ui-slice";
import { sendChatMessage } from "./send-chat-message";

export async function claimBrowserComment(event: EmbeddedBrowserState) {
  const transferId = event.commentTransferId;
  if (!transferId || event.type !== "comment-overlay-direct-submit") return;
  const owner = event.conversationId;
  const result = await desktop()?.embeddedBrowser?.commentOverlay?.({
    action: "claim-submission", transferId, id: event.id, conversationId: owner, expectedUrl: event.url,
    decline: isComposerConversationDeleted(owner),
  }).catch(() => null);
  if (!result?.ok || !result.comment || (result.mode !== "attach" && result.mode !== "send")) return;
  const comment = result.comment as BrowserSavedComment;
  if (comment.url !== event.url) return;
  await submitBrowserComment({ owner, comment, mode: result.mode });
}

interface BrowserCommentSubmission {
  owner: string;
  comment: BrowserSavedComment;
  mode: "attach" | "send";
  tabId?: string;
  busyBehavior?: "queue" | "steer";
  pageActive?: () => boolean;
}

// Codex 49173, 444252 direct-comment listener and kH63.q. If admission
// fails, an annotation belongs in the source draft without a live tab target.
export async function submitBrowserComment({
  owner, comment, mode, tabId, busyBehavior = "queue", pageActive,
}: BrowserCommentSubmission) {
  if (!owner || !comment.id || !comment.text.trim() || isComposerConversationDeleted(owner)) return;
  const anchors = comment.anchors?.length ? comment.anchors : [comment.primaryAnchor, ...(comment.additionalAnchors ?? [])].filter(Boolean);
  const selectors = anchors.map(anchor => anchor.selector).filter(Boolean).join(", ");
  const content = selectors ? `[${selectors}] ${comment.text}` : comment.text;
  const refs: BrowserAnnotationContextRef[] = anchors.map((anchor, index) => ({
    kind: "browser_annotation", path: `browser-comment:${comment.id}:${index}`,
    name: anchor.text || anchor.selector || translateApp("页面评论"),
    url: comment.url, selector: anchor.selector, note: comment.text,
  }));
  const contextRefs = tabId ? refs.map(item => ({ ...item, targetId: tabId })) : refs;
  const active = () => {
    const state = useAppStore.getState();
    return state.conversationId === owner && !state.pendingConversationSwitchId
      && !isComposerConversationDeleted(owner) && (pageActive?.() ?? true);
  };
  let restored: BrowserAnnotationContextRef[] = [];
  const updateDraft = (action: "attach" | "restore" | "admitted") => {
    if (isComposerConversationDeleted(owner)) return;
    useAppStore.setState(state => {
      const current = state.conversationId === owner;
      const draft = current ? state : state.conversationWorkbenchStates[owner] ?? emptyConversationWorkbenchState();
      const existing = draft.selectedMentions;
      const additions = (action === "attach" ? contextRefs : refs).filter(ref =>
        !existing.some(item => item.kind === ref.kind && item.path === ref.path));
      if (action === "restore") restored = additions;
      const selectedMentions = action === "admitted"
        ? existing.filter(item => !restored.some(ref => item.kind === ref.kind && item.path === ref.path
          && item.note === ref.note && item.url === ref.url && item.selector === ref.selector && !item.targetId))
        : [...existing, ...additions];
      if (existing.length === selectedMentions.length) return state;
      const patch = {
        selectedMentions,
        ...(action === "attach" ? { draft: draft.draft ? `${draft.draft.trimEnd()}\n\n${content}` : content } : {}),
      };
      return current ? patch : { conversationWorkbenchStates: {
        ...state.conversationWorkbenchStates, [owner]: { ...draft, ...patch },
      } };
    });
  };
  if (mode === "attach") {
    updateDraft("attach");
    if (active()) window.dispatchEvent(new Event("composer:focus"));
    return;
  }

  // A local admission timeout can be followed by a late model receipt. Only
  // retract what this attempt restored, leaving other draft edits intact.
  let admitted = false;
  const accept = () => {
    if (admitted) return;
    admitted = true;
    if (restored.length) updateDraft("admitted");
  };
  try {
    if (active() && await sendChatMessage({
      displayContent: content, backendContent: content, conversationId: owner,
      contextRefs, allowWhileStreaming: true, busyBehavior, awaitAdmission: true, active,
      expectedTurnId: busyBehavior === "steer" ? captureSteerTurnId(useAppStore.getState(), owner) : undefined,
      onAdmission: accept, onModelAccepted: accept,
    })) accept();
  } catch {
    // A transport that failed before admission has no receipt to await.
  }
  if (!admitted) updateDraft("restore");
}
