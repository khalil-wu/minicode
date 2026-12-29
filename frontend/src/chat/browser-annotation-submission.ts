import { useEffect, useRef, useSyncExternalStore } from "react";
import { useAppStore } from "../stores";
import { browserOwnerId } from "../stores/browser-workbench";
import { browserCommentPath } from "./browser-comment-link";

// Codex 49173 V7fh.c/d/p/s. Submit through the owning composer so pending
// approvals, upload validation, admission and retry use the normal path.
const EVENT = "codex-browser-sidebar-tweaks-submit-request";
interface Request {
  conversationId: string;
  availabilityChanged?: boolean;
  onSubmitAvailability?: (available: boolean) => void;
  onSubmitStarted?: (result: Promise<void>) => void;
  tabId?: string;
  commentIds?: string[];
}
const dispatch = (detail: Request) => window.dispatchEvent(new CustomEvent(EVENT, { detail }));

function matches(selection: ReturnType<typeof useAppStore.getState>["selectedMentions"], request: Request) {
  const { commentIds, tabId } = request;
  return Boolean(tabId && commentIds?.length && commentIds.every(id => selection.some(ref =>
    ref.kind === "browser_annotation" && ref.targetId === tabId && ref.path === browserCommentPath(tabId, id))));
}

export function useBrowserAnnotationSubmission(owner: string, enabled: boolean, submit: () => void | Promise<void>) {
  const latest = useRef(submit);
  latest.current = submit;
  useEffect(() => {
    if (!owner) return;
    const listener = (event: Event) => {
      const request: Request = (event as CustomEvent).detail;
      if (!request || request.availabilityChanged || request.conversationId !== owner) return;
      const state = useAppStore.getState();
      const available = enabled && browserOwnerId(state) === owner && !state.pendingConversationSwitchId
        && state.composerDraftsReady && !state.attachments.some(item => item.status !== "ready");
      if (request.onSubmitAvailability) return request.onSubmitAvailability(available);
      if (!available || !request.onSubmitStarted || !matches(state.selectedMentions, request)) return;
      const result = latest.current();
      if (result) request.onSubmitStarted(result);
    };
    window.addEventListener(EVENT, listener);
    dispatch({ availabilityChanged: true, conversationId: owner });
    return () => {
      window.removeEventListener(EVENT, listener);
      dispatch({ availabilityChanged: true, conversationId: owner });
    };
  }, [owner, enabled]);
}

function subscribe(change: () => void) {
  const listener = (event: Event) => {
    if ((event as CustomEvent<Request>).detail?.availabilityChanged) change();
  };
  window.addEventListener(EVENT, listener);
  return () => window.removeEventListener(EVENT, listener);
}

export function useBrowserAnnotationAvailability(conversationId: string) {
  return useSyncExternalStore(subscribe, () => {
    if (!conversationId) return false;
    let available: boolean | undefined;
    dispatch({ conversationId, onSubmitAvailability: next => { available = (available ?? true) && next; } });
    return available === true;
  }, () => false);
}

export function submitBrowserAnnotations(conversationId: string, tabId: string, commentIds: string[]) {
  let submission: Promise<void> | undefined;
  dispatch({ conversationId, tabId, commentIds, onSubmitStarted: result => { submission = result; } });
  return submission;
}
