import { desktop, type BrowserSavedComment, type EmbeddedBrowserState } from "../desktop/runtime";
import { translateApp } from "../i18n";
import { captureSteerTurnId } from "../lib/steer-command";
import { useAppStore } from "../stores";
import { emptyComposerDraft, isComposerConversationDeleted } from "../stores/composer-drafts";
import { browserOwnerId, currentBrowserOwnerId, draftBrowserOwnerId } from "../stores/browser-workbench";
import type { BrowserAnnotationContextRef } from "../stores/types";
import { emptyConversationWorkbenchState } from "../stores/ui-slice";
import { browserCommentPath } from "./browser-comment-link";
import { sendChatMessage } from "./send-chat-message";
import { browserSelections, browserSnapshot, rememberBrowserScreenshot } from "./browser-comment-preview";
import { getWebSocket } from "../hooks/useWebSocket";

export async function claimBrowserComment(event: EmbeddedBrowserState) {
  const transferId = event.commentTransferId;
  if (!transferId || event.type !== "comment-overlay-direct-submit") return;
  const owner = event.conversationId;
  const result = await desktop()?.embeddedBrowser?.commentOverlay?.({
    action: "claim-submission", transferId, id: event.id, conversationId: owner, expectedUrl: event.url,
    decline: isComposerConversationDeleted(owner),
  }).catch(() => null);
  if (!result?.ok || !result.comment ||
    (result.mode !== "attach" && result.mode !== "send" && result.mode !== "sync" && result.mode !== "remove")) return;
  const comment = result.comment as BrowserSavedComment;
  if (comment.url !== event.url) return;
  const batch = result.mode === "sync" || result.mode === "remove";
  await submitBrowserComment({ owner, comment, mode: result.mode, tabId: batch ? event.id : undefined });
}

// 49173 webview 88952 ep8H.F / 446058 zi5V.Pi: the draft owns one
// reference per saved comment, linked to its tab. Editing the reference
// cannot replace typed text, rich editor history or pending uploads.
export type BrowserCommentDelivery = "attach" | "send" | "sync" | "remove";

function anchorLocation({ rect, viewportSize }: BrowserSavedComment["primaryAnchor"]) {
  if (!rect || !viewportSize || viewportSize.width <= 0 || viewportSize.height <= 0) return {};
  return {
    xPercent: (rect.x + rect.width / 2) / viewportSize.width, yPercent: (rect.y + rect.height / 2) / viewportSize.height,
    widthPercent: rect.width / viewportSize.width, heightPercent: rect.height / viewportSize.height,
    viewportWidth: viewportSize.width, viewportHeight: viewportSize.height,
  };
}

function syncBrowserComment(owner: string, tabId: string, comment: BrowserSavedComment, remove: boolean, includeElementScreenshot: boolean) {
  if (comment.annotationFlow !== "batch" || !tabId || !comment.id) return;
  owner = currentBrowserOwnerId(owner);
  const path = browserCommentPath(tabId, comment.id);
  const anchor = comment.primaryAnchor;
  const selector = [anchor, ...comment.additionalAnchors].map(item => item.selector).filter(Boolean).join(", ");
  const ref: BrowserAnnotationContextRef = {
    kind: "browser_annotation", path, targetId: tabId, url: comment.url, note: comment.text,
    name: anchor.text || selector || translateApp("页面评论"), selector: selector || undefined,
    browserSelections: browserSelections([anchor, ...comment.additionalAnchors]),
    ...anchorLocation(anchor),
  };
  if (!owner || isComposerConversationDeleted(owner)) return;
  if (!remove) rememberBrowserScreenshot(ref, comment, () => currentBrowserOwnerId(owner), includeElementScreenshot);
  useAppStore.setState(state => {
    const current = browserOwnerId(state) === owner;
    const local = !current && owner.startsWith("client-draft:");
    const draftId = local ? Object.keys(state.conversationDrafts).find(id => draftBrowserOwnerId(id) === owner) : undefined;
    if (local && !draftId) return state;
    const draft = current ? state : draftId ? state.workspaceComposerDrafts[draftId] : state.conversationWorkbenchStates[owner];
    const mentions = draft?.selectedMentions ?? [];
    const matches = (item: typeof mentions[number]) => item.kind === ref.kind && item.path === path && item.url === ref.url;
    const present = mentions.some(matches);
    if (remove && !present) return state;
    const selectedMentions = remove ? mentions.filter(item => !matches(item))
      : present ? mentions.map(item => matches(item) ? ref : item) : [...mentions, ref];
    if (current) return { selectedMentions };
    if (draftId) return { workspaceComposerDrafts: {
      ...state.workspaceComposerDrafts,
      [draftId]: { ...(state.workspaceComposerDrafts[draftId] ?? emptyComposerDraft()), selectedMentions },
    } };
    return { conversationWorkbenchStates: {
      ...state.conversationWorkbenchStates,
      [owner]: { ...(state.conversationWorkbenchStates[owner] ?? emptyConversationWorkbenchState()), selectedMentions },
    } };
  });
}

interface BrowserCommentSubmission {
  owner: string;
  comment: BrowserSavedComment;
  mode: BrowserCommentDelivery;
  tabId?: string;
  busyBehavior?: "queue" | "steer";
  pageActive?: () => boolean;
  includeElementScreenshot?: boolean;
}

// Codex 49173, 444252 direct-comment listener and kH63.q. If admission
// fails, an annotation belongs in the source draft without a live tab target.
export async function submitBrowserComment({
  owner, comment, mode, tabId, busyBehavior = "queue", pageActive, includeElementScreenshot = false,
}: BrowserCommentSubmission) {
  if (!owner || !comment.id || !comment.text.trim() || isComposerConversationDeleted(owner)) return;
  if (mode === "sync" || mode === "remove") return syncBrowserComment(owner, tabId ?? "", comment, mode === "remove", includeElementScreenshot);
  const anchors = comment.anchors?.length ? comment.anchors : [comment.primaryAnchor, ...(comment.additionalAnchors ?? [])].filter(Boolean);
  const selectors = anchors.map(anchor => anchor.selector).filter(Boolean).join(", ");
  const content = selectors ? `[${selectors}] ${comment.text}` : comment.text;
  const refs: BrowserAnnotationContextRef[] = anchors.map((anchor, index) => ({
    kind: "browser_annotation", path: `browser-comment:${comment.id}:${index}`,
    name: anchor.text || anchor.selector || translateApp("页面评论"),
    url: comment.url, selector: anchor.selector, note: comment.text,
    browserSelections: browserSelections([anchor]), ...anchorLocation(anchor),
  }));
  if (refs[0]) rememberBrowserScreenshot(refs[0], comment, () => currentBrowserOwnerId(owner), includeElementScreenshot);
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
    if (!active()) return updateDraft("restore");
    const state = useAppStore.getState();
    const expectedTurnId = busyBehavior === "steer" ? captureSteerTurnId(state, owner) : undefined;
    const capture = refs[0] && browserSnapshot(refs[0]);
    const session = capture ? getWebSocket()?.sessionId : undefined;
    // 49173 app 601:2365262 sends body and comment separately. context_refs
    // are presentation metadata, so assemble the same prompt as the composer
    // even for a text-only model or when the page did not supply a screenshot.
    const context = await import("../composer/context-payload");
    const backendContent = await context.buildContextPayload(contextRefs);
    const prepared = capture && active() && session === getWebSocket()?.sessionId
      ? await context.buildContextNativeAttachments(
        contextRefs, session, owner, state.workingDirectory, { browserScreenshotModel: {
          model: state.currentModel, providerCapabilities: state.runtimeCapabilities?.provider_capabilities,
          availableModelOptions: state.availableModelOptions,
        } })
      : undefined;
    if (active() && (!capture || (prepared && getWebSocket()?.sessionId === session)) && await sendChatMessage({
      ...(prepared && { attachments: prepared.attachments, attachmentRefs: prepared.attachmentRefs }),
      displayContent: comment.text, backendContent: backendContent || comment.text, conversationId: owner,
      contextRefs, allowWhileStreaming: true, busyBehavior, awaitAdmission: true, active,
      expectedTurnId, onAdmission: accept, onModelAccepted: accept,
    })) accept();
  } catch {
    // A transport that failed before admission has no receipt to await.
  }
  if (!admitted) updateDraft("restore");
}
