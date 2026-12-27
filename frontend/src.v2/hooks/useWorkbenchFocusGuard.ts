import { useEffect, useLayoutEffect, useRef } from "react";
import { useAppStore } from "../stores";
import { useSpotlightStore } from "../overlays/spotlight-store";

/**
 * Prevents useFocusTrap's passive cleanup from restoring stale focus into
 * `#workbench-main-chat` when an overlay closes while the native workbench owns
 * input. Call immediately after `useFocusTrap(open)` so the layout cleanup runs
 * before focus restoration and the passive cleanup runs right after it.
 */
export function useWorkbenchFocusGuard(open: boolean): void {
  const inertedWorkbenchChatRef = useRef<HTMLElement | null>(null);

  useLayoutEffect(() => {
    if (!open) return;
    return () => {
      const chat = document.getElementById("workbench-main-chat");
      if (chat && chat.dataset.inputSurface === "workbench" && !chat.inert) {
        chat.inert = true;
        inertedWorkbenchChatRef.current = chat;
      }
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    return () => {
      const chat = inertedWorkbenchChatRef.current;
      inertedWorkbenchChatRef.current = null;
      if (!chat || !chat.isConnected || chat.hidden) return;
      const state = useAppStore.getState();
      const overlayStillOpen = state.commandPaletteOpen || state.quickOpenVisible
        || state.shortcutsHelpOpen || state.liveArtifactsOpen || state.taskRunnerOpen
        || state.testExplorerOpen || state.pullRequestsOpen || useSpotlightStore.getState().open;
      if (!overlayStillOpen) chat.inert = false;
    };
  }, [open]);
}
