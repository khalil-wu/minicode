import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { submitBrowserAnnotations, useBrowserAnnotationAvailability } from "../chat/browser-annotation-submission";
import { submitBrowserComment } from "../chat/browser-comment-submit";
import { desktop, onEmbeddedBrowserEvent, type BrowserSavedComment } from "../desktop/runtime";
import { useI18n } from "../i18n";
import { pushToast } from "../overlays/ToastContainer";
import { useAppStore } from "../stores";
import { browserOwnerId } from "../stores/browser-workbench";
import { readLS, writeLS } from "../stores/shared-helpers";

const MARKERS = "minicode.browser.annotationMarkersVisible";
export const markersHidden = () => readLS(MARKERS) === "false";

// Codex 49173 JbtR.g receives only the strings and state needed to draw the
// toolbar. The native sibling never receives the URL, comments or draft.
export function useBrowserToolbarLabels() {
  const { locale, formatMessage } = useI18n();
  return useMemo(() => {
    const text = (name: string, count?: string | number) =>
      formatMessage({ id: "thread.browser.tweaks." + name }, count == null ? undefined : { count });
    return {
      language: locale, bar: text("toolbarLabel"), move: text("moveToolbar"), description: text("moveToolbarDescription"),
      space: text("spaceHeld"), paused: text("spaceHeldTooltip"), status: text("annotatingStatus"),
      count: text("annotatingCount", "{count}"), capture: formatMessage({ id: "thread.browser.captureScreenshot" }),
      original: text("holdToViewOriginal"), hide: text("hideMarkers"), show: text("showMarkers"),
      discard: text("discardAnnotations"), exit: text("exitAnnotations"), send: text("send"),
      one: text("sendPendingAnnotationCount", 1).replace("1", "#"),
      many: text("sendPendingAnnotationCount", 2).replace("2", "#"),
    };
  }, [locale, formatMessage]);
}

interface ToolbarProps {
  active: boolean;
  owner: string;
  id: string;
  url: string;
  navigationGeneration?: number;
  markerRequest: RefObject<string | null>;
  exit: () => void;
}

export function useBrowserAnnotationToolbar({
  active, owner, id, url, navigationGeneration, markerRequest, exit,
}: ToolbarProps) {
  const { formatMessage, locale } = useI18n();
  const theme = useAppStore(state => state.resolvedTheme);
  const available = useBrowserAnnotationAvailability(active ? owner : "");
  const [hidden, setHidden] = useState(markersHidden);
  const [busy, setBusy] = useState(false);
  const pending = useRef<string | null>(null);

  useEffect(() => {
    if (!active) return;
    const update = (event: StorageEvent) => {
      if (event.key === MARKERS) setHidden(markersHidden());
    };
    setHidden(markersHidden());
    window.addEventListener("storage", update);
    return () => window.removeEventListener("storage", update);
  }, [active]);

  useEffect(() => {
    const requestId = markerRequest.current;
    if (!active || !requestId) return;
    void desktop()?.embeddedBrowser?.commentOverlay?.({
      id, conversationId: owner, expectedUrl: url, navigationGeneration, requestId,
      action: "update-toolbar", hidden, canSubmit: available, busy,
    }).catch(() => {});
  }, [active, owner, id, url, navigationGeneration, markerRequest, hidden, available, busy, formatMessage, theme]);

  useEffect(() => {
    const api = desktop()?.embeddedBrowser;
    const requestId = markerRequest.current;
    if (!active || !api?.commentOverlay || !requestId) return;
    const current = () => {
      const state = useAppStore.getState();
      return requestId === markerRequest.current && browserOwnerId(state) === owner && !state.pendingConversationSwitchId;
    };
    const discard = async (ids: string[]) => {
      const { showConfirm } = await import("../overlays/DialogService");
      if (!current()) return;
      const confirmed = await showConfirm({
        title: formatMessage({ id: "artifactAnnotations.exit.title" }),
        message: formatMessage({ id: "thread.browser.tweaks.cancelConfirmSubtitle" }),
        cancelLabel: formatMessage({ id: "artifactAnnotations.exit.stay" }),
        confirmLabel: formatMessage({ id: "artifactAnnotations.exit.leave" }),
        initialFocus: "cancel", danger: true,
      });
      if (!confirmed) return;
      for (const commentId of ids) {
        if (!current()) return;
        const result = await api.commentOverlay!({
          id, conversationId: owner, expectedUrl: url, navigationGeneration, requestId, commentId, action: "delete-comment",
        });
        if (result.ok === false) throw new Error();
        if (result.deleted && !result.routedToSource && result.comment) {
          await submitBrowserComment({ owner, tabId: id, comment: result.comment as BrowserSavedComment, mode: "remove" });
        }
      }
    };
    return onEmbeddedBrowserEvent(event => {
      if (event.type !== "annotation-toolbar" || event.markerRequestId !== requestId || event.id !== id
        || event.conversationId !== owner || event.url !== url || event.navigationGeneration !== navigationGeneration
        || pending.current === requestId || !current()) return;
      const ids = event.toolbarCommentIds;
      if (!ids?.length) return;
      switch (event.toolbarAction) {
        case "toggle":
          if (!writeLS(MARKERS, String(hidden))) {
            pushToast(formatMessage({ id: "thread.browser.tweaks.markerVisibilitySaveError" }), "error");
          }
          setHidden(!hidden);
          return;
        case "exit":
        case "add":
          exit();
          return;
        case "capture":
          void api.pageCommand({ id, conversationId: owner, action: "copy-screenshot" })
            .catch(() => pushToast(formatMessage({ id: "thread.browser.screenshot.copyFailed" }), "error"));
          return;
        case "send":
        case "discard": {
          const action = event.toolbarAction === "send" ? submitBrowserAnnotations(owner, id, ids) : discard(ids);
          if (!action) return;
          pending.current = requestId;
          setBusy(true);
          void action.catch(() => {
            if (current()) pushToast(locale === "en-US" ? "Could not update annotations." : "未能更新批注。", "error");
          }).finally(() => {
            if (pending.current === requestId) {
              pending.current = null;
              setBusy(false);
            }
          });
        }
      }
    });
  }, [active, owner, id, url, navigationGeneration, markerRequest, exit, formatMessage, hidden, locale, theme]);
}
