import { createContext, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useArchivedPreviewStore } from "../chat/archived-preview-store";
import { hasBlockingComposerPrompt } from "../lib/pending-prompts";
import { useAppStore } from "../stores";
import { browserOwnerId } from "../stores/browser-workbench";

export interface FloatingComposerControl {
  visible: boolean;
  toggle: () => void;
}

export const FloatingComposerContext = createContext<FloatingComposerControl | undefined>(undefined);

// 49173 641584.O → lgOD.z/O/g. This preference belongs to the workspace in
// this window, not to a web page, the account or the editor's persisted draft.
export function useBrowserFloatingComposer(active: boolean) {
  const primary = useRef<HTMLDivElement>(null);
  const pendingFocus = useRef<string | null>(null);
  const [hidden, setHidden] = useState<ReadonlySet<string>>(() => new Set());
  const archived = useArchivedPreviewStore(state => active && Boolean(state.conversation));
  const owner = useAppStore(state => active && !archived && !state.pendingConversationSwitchId
    && !hasBlockingComposerPrompt(state) ? browserOwnerId(state) : null);
  const control = useMemo<FloatingComposerControl | undefined>(() => {
    if (owner == null) return undefined;
    const visible = !hidden.has(owner);
    return { visible, toggle() {
      const state = useAppStore.getState();
      if (state.pendingConversationSwitchId || browserOwnerId(state) !== owner || hasBlockingComposerPrompt(state)) return;
      const next = new Set(hidden);
      if (visible) next.add(owner);
      else next.delete(owner);
      pendingFocus.current = visible ? null : owner;
      setHidden(next);
    } };
  }, [owner, hidden]);

  useLayoutEffect(() => {
    const requested = pendingFocus.current;
    pendingFocus.current = null;
    if (requested == null || requested !== owner || !control?.visible) return;
    // composer:focus reveals the transcript and exits full view. Focus the
    // original editor in place after the menu has returned focus to its trigger.
    primary.current?.querySelector<HTMLElement>(".chat-pane-composer-region [data-composer-input]")?.focus({ preventScroll: true });
  }, [control, owner]);

  return { primary, control };
}
