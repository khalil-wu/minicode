import { useLayoutEffect, useRef, useState } from "react";
import { desktop, type BrowserAdjustmentState, type BrowserCommentOverlaySession } from "../desktop/runtime";
import { useI18n } from "../i18n";

type Target = {
  conversationId: string;
  tabId: string;
  navigationGeneration?: number;
  session: BrowserCommentOverlaySession | null;
  inline: boolean;
};

function currentValues(state: BrowserAdjustmentState | undefined) {
  const values: Record<string, string> = {};
  for (const { property, value } of state?.edits?.declarations ?? []) values[property] = value;
  if (state?.edits?.text) values.text = state.edits.text.value;
  return values;
}

// Only the trusted desktop host knows which DOM node the picker selected.
// The UI sends differences for the current comment, never a CSS selector.
export function useBrowserCommentAdjustments({ conversationId, tabId, navigationGeneration, session, inline }: Target) {
  const { locale } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const [state, setState] = useState<BrowserAdjustmentState>();
  const [values, setValues] = useState<Record<string, string>>({});
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const request = useRef(0);
  const revision = useRef(0);
  const frame = useRef<number | undefined>(undefined);
  const design = desktop()?.embeddedBrowser?.designOverlay;
  const sessionId = session?.sessionId;
  const adjustable = inline && session?.adjustable !== false && session?.primaryAnchor.selector
    && !session.additionalAnchors.length && !!design;
  const target = { id: tabId, conversationId, sessionId, expectedUrl: session?.url, navigationGeneration };
  const failed = locale === "en-US" ? "The page changed. Select the target again." : "浏览器页面已经变化，请重新选择批注位置。";

  useLayoutEffect(() => {
    const initial = session?.adjustments;
    setState(initial);
    setValues(currentValues(initial));
    setPending(false);
    setError("");
    setExpanded(false);
    revision.current = initial?.revision ?? 0;
    return () => {
      request.current++;
      if (frame.current !== undefined) cancelAnimationFrame(frame.current);
    };
    // A body update from the same editor must not replace a pending tweak.
  }, [sessionId, conversationId, navigationGeneration, tabId]);

  const toggle = async () => {
    if (!design || !session || !adjustable) return;
    if (state) { setExpanded(value => !value); return; }
    if (pending) return;
    const id = ++request.current;
    setPending(true);
    setError("");
    try {
      const response = await design({ ...target, action: "inspect-comment" });
      if (request.current !== id) return;
      const initial = response.adjustments;
      if (!initial || "invalid" in initial) throw new Error();
      revision.current = initial.revision;
      setValues(currentValues(initial));
      setState(initial);
      setExpanded(true);
    } catch {
      if (request.current === id) setError(failed);
    } finally {
      if (request.current === id) setPending(false);
    }
  };

  const change = (next: Record<string, string>) => {
    if (!design || !state || !adjustable) return;
    const id = ++request.current;
    const version = ++revision.current;
    setValues(next);
    setPending(true);
    setError("");
    if (frame.current !== undefined) cancelAnimationFrame(frame.current);
    // Collapse multiple pointer-scrub events within a frame. A delayed
    // acknowledgement cannot replace a newer edit or a different target.
    frame.current = requestAnimationFrame(async () => {
      frame.current = undefined;
      try {
        const result = await design({ ...target, action: "preview-comment", values: next, revision: version });
        if (request.current !== id) return;
        const updated = result.adjustments;
        if (!updated) throw new Error();
        if ("invalid" in updated) {
          setError(locale === "en-US" ? "Invalid CSS value." : "CSS 值无效。");
          return;
        }
        setState(updated);
      } catch {
        if (request.current === id) setError(failed);
      } finally {
        if (request.current === id) setPending(false);
      }
    });
  };
  return {
    toggle: adjustable ? toggle : undefined,
    state, expanded, values, change, error,
    blocked: pending || !!(error && state),
    changed: !!(state?.edits?.text || state?.edits?.declarations.length),
  };
}
