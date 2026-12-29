import { useLayoutEffect, useMemo, useRef, useState, type MutableRefObject } from "react";
import { desktop, onEmbeddedBrowserEvent, type BrowserCommentOverlaySession, type BrowserSavedComment } from "../desktop/runtime";
import { useI18n } from "../i18n";
import sourceDefaults from "../i18n/source-message-defaults.json";
import { useAppStore } from "../stores";
import { browserOwnerId } from "../stores/browser-workbench";
import type { BrowserCommentControl, BrowserCommentView, CommentOffset } from "./browser-comment-view";
import type { useBrowserCommentAdjustments } from "./use-browser-comment-adjustments";

const names = Object.keys(sourceDefaults).filter(key => /^browserSidebar(?:CommentOverlay|DesignEditor)\./.test(key));
const slots = { label: "{label}", tag: "{tag}", number: "{number}", property: "{property}" };
const styleTokens = [
  "--codex-background-control", "--codex-background-neutral-soft-alpha", "--codex-background-primary-solid-hover",
  "--codex-background-secondary-ghost-active", "--codex-background-secondary-ghost-hover", "--codex-border-default",
  "--codex-border-strong", "--codex-border-subtle", "--codex-ring-secondary", "--codex-shadow-md",
  "--codex-surface-elevated-secondary", "--codex-text-foreground-tertiary", "--comment-selection",
  "--cursor-interaction", "--menu-box-shadow", "--shadow-popover", "--text-primary", "--text-secondary",
];

interface Options {
  conversationId: string;
  tabId: string;
  navigationGeneration?: number;
  session: BrowserCommentOverlaySession | null;
  saved?: BrowserSavedComment;
  tweaks: ReturnType<typeof useBrowserCommentAdjustments>;
  offset: MutableRefObject<CommentOffset>;
  text: string;
  busy: boolean;
  error: string;
  canSend: boolean;
  onText: (text: string) => void;
  onSubmit: (action: "save" | "submit-direct", text: string) => void;
  onDelete: (id: string) => void;
  onCancel: () => void;
}

// Codex 49173 zaJQ.K uses a transparent portal over the live viewport. The
// restricted editor is a presentation of this owner, never another session.
export function useBrowserCommentView(options: Options) {
  const { conversationId, tabId, session, navigationGeneration, tweaks, saved, offset } = options;
  const { locale, formatMessage } = useI18n();
  const dark = useAppStore(state => state.resolvedTheme === "dark");
  const active = !!tweaks.toggle && tweaks.expanded && !!tweaks.state && !!session;
  const labels = useMemo(() => active
    ? Object.fromEntries(names.map(id => [id, formatMessage({ id }, slots)]))
    : {}, [active, formatMessage]);
  const request = useRef<string | null>(null);
  const [hosted, setHosted] = useState<string>();
  const [acknowledged, setAcknowledged] = useState(0);
  const callbacks = useRef(options);
  useLayoutEffect(() => { callbacks.current = options; });
  const sessionId = session?.sessionId;
  const expectedUrl = session?.url;
  useLayoutEffect(() => {
    const api = desktop()?.embeddedBrowser;
    setHosted(undefined);
    setAcknowledged(0);
    if (!active || !api?.commentOverlay || !sessionId || !expectedUrl) return;
    const requestId = crypto.randomUUID();
    request.current = requestId;
    const dispatch = (message: BrowserCommentControl) => {
      const current = callbacks.current;
      if (message.action === "unavailable") {
        request.current = null;
        setHosted(undefined);
        return;
      }
      if (message.action === "mounted") { setHosted(sessionId); return; }
      if (current.busy) return;
      switch (message.action) {
        case "move": current.offset.current = message.offset; break;
        case "toggle": void current.tweaks.toggle?.(); break;
        case "update-text": current.onText(message.text); break;
        case "preview-comment":
          setAcknowledged(message.revision);
          current.tweaks.change(message.values);
          break;
        case "save":
        case "submit-direct":
          if (message.revision === current.tweaks.state?.revision && !current.tweaks.blocked
            && (message.action !== "submit-direct" || current.canSend)) current.onSubmit(message.action, message.text);
          break;
        case "cancel": current.onCancel(); break;
        case "delete-comment":
          if (current.session?.editCommentId) current.onDelete(current.session.editCommentId);
          break;
      }
    };
    const unsubscribe = onEmbeddedBrowserEvent(event => {
      if (event.type !== "annotation-toolbar" || event.requestId !== requestId || !event.editorControl
        || event.sessionId !== sessionId || request.current !== requestId || event.id !== tabId
        || event.conversationId !== conversationId || event.navigationGeneration !== navigationGeneration
        || event.url !== expectedUrl) return;
      const state = useAppStore.getState();
      if (browserOwnerId(state) !== conversationId || state.pendingConversationSwitchId) return;
      dispatch(event.editorControl);
    });
    return () => {
      request.current = null;
      unsubscribe?.();
      void api.commentOverlay?.({ id: tabId, conversationId, expectedUrl, navigationGeneration, sessionId,
        requestId, action: "update-editor", visible: false })?.catch(() => {});
    };
  }, [active, sessionId, tabId, conversationId, expectedUrl, navigationGeneration]);

  useLayoutEffect(() => {
    const requestId = request.current;
    if (!requestId || !active || !session || !tweaks.state) return;
    const { rect, viewportPoint, viewportSize } = session.primaryAnchor;
    const style = getComputedStyle(document.documentElement);
    const variables = Object.fromEntries(styleTokens.map(name => [name, style.getPropertyValue(name)]));
    const change = saved?.designChange;
    const editor: BrowserCommentView = {
      anchor: { rect, viewportPoint, viewportSize }, adjusting: tweaks.state, offset: offset.current,
      editing: !!session.editCommentId, body: options.text, values: tweaks.values,
      saved: saved && { text: saved.text, designChange: change && {
        comment: change.comment, declarations: change.declarations, text: change.text,
      } },
      language: locale, dark, labels, variables, antialias: document.documentElement.hasAttribute("data-font-smoothing"),
      busy: options.busy, canSend: options.canSend, blocked: tweaks.blocked,
      error: options.error, acknowledged,
    };
    const fallback = () => {
      if (request.current !== requestId) return;
      request.current = null;
      setHosted(undefined);
    };
    void desktop()?.embeddedBrowser?.commentOverlay?.({
      id: tabId, conversationId, expectedUrl, navigationGeneration, sessionId, requestId,
      action: "update-editor", visible: true, editor,
    })?.then(result => { if (!result?.ok) fallback(); }, fallback);
  }, [active, session, sessionId, tabId, conversationId, expectedUrl, navigationGeneration, tweaks.state,
    tweaks.values, tweaks.blocked, offset, saved, options.busy, options.canSend, options.error, options.text,
    locale, dark, labels, acknowledged]);
  return active && hosted === sessionId;
}
