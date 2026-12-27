import { useEffect, useLayoutEffect, useRef } from "react";
import { useAppStore } from "../stores";
import { useSpotlightStore } from "../overlays/spotlight-store";

const workbenchChatGuardCounts = new WeakMap<HTMLElement, number>();

interface GuardSlot {
  chat: HTMLElement | null;
  acquired: boolean;
}

/**
 * Prevents useFocusTrap's passive cleanup from restoring stale focus into
 * `#workbench-main-chat` when an overlay closes while the native workbench owns
 * input. Call immediately after `useFocusTrap(open)` so the layout cleanup runs
 * before focus restoration and the passive cleanup runs right after it.
 *
 * Uses a module-level WeakMap ref-count per `#workbench-main-chat` element so
 * simultaneous nested-dialog closes/unmounts do not clear `chat.inert = false`
 * while another guarded focus trap's passive cleanup is still pending.
 */
export function useWorkbenchFocusGuard(open: boolean): void {
  const activeSlotsRef = useRef<GuardSlot[]>([]);

  useLayoutEffect(() => {
    if (!open) return;
    return () => {
      const slots = activeSlotsRef.current;
      let slot: GuardSlot | undefined;
      for (let i = slots.length - 1; i >= 0; i -= 1) {
        if (!slots[i].acquired) {
          slot = slots[i];
          break;
        }
      }
      if (!slot) return;
      slot.acquired = true;
      const chat = document.getElementById("workbench-main-chat");
      if (!chat || chat.dataset.inputSurface !== "workbench") return;
      const existingCount = workbenchChatGuardCounts.get(chat) ?? 0;
      if (existingCount === 0 && chat.inert) return;
      if (!chat.inert) chat.inert = true;
      workbenchChatGuardCounts.set(chat, existingCount + 1);
      slot.chat = chat;
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const slot: GuardSlot = { chat: null, acquired: false };
    activeSlotsRef.current.push(slot);
    return () => {
      const slots = activeSlotsRef.current;
      const index = slots.indexOf(slot);
      if (index !== -1) slots.splice(index, 1);
      const chat = slot.chat;
      slot.chat = null;
      if (!chat) return;
      const nextCount = (workbenchChatGuardCounts.get(chat) ?? 1) - 1;
      if (nextCount > 0) {
        workbenchChatGuardCounts.set(chat, nextCount);
        return;
      }
      workbenchChatGuardCounts.delete(chat);
      if (!chat.isConnected || chat.hidden) return;
      const state = useAppStore.getState();
      const overlayStillOpen = state.commandPaletteOpen || state.quickOpenVisible
        || state.shortcutsHelpOpen || state.liveArtifactsOpen || state.taskRunnerOpen
        || state.testExplorerOpen || state.pullRequestsOpen || useSpotlightStore.getState().open;
      if (!overlayStillOpen) chat.inert = false;
    };
  }, [open]);
}
