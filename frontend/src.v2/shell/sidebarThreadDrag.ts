import { useEffect, useRef } from "react";
import type { DragMoveEvent, DragStartEvent } from "@dnd-kit/core";
import { MINICODE_THREAD_DRAG_MIME } from "../composer/pastedText";
import { currentSettingsHost } from "../protocol/settings-host";
import { useAppStore } from "../stores";
import type { ConversationMeta } from "../stores/types";

export function writeThreadDragData(transfer: DataTransfer, thread: ConversationMeta) {
  transfer.effectAllowed = "copyMove";
  transfer.setData(MINICODE_THREAD_DRAG_MIME, JSON.stringify({
    threadId: thread.id,
    title: thread.title || thread.id,
    hostId: currentSettingsHost().id || "local",
    workspaceRoot: thread.executionCwd || thread.workspaceRoot,
  }));
  transfer.setData("text/plain", "minicode://threads/" + encodeURIComponent(thread.id));
}

// wJKF → l85e.Sx → ViMj.vR / bb. PointerSensor owns the whole sortable row.
// Deliver its thread to the same composer handlers that accept native drags.
export function useSidebarThreadDrag() {
  const drag = useRef<{ transfer: DataTransfer; target: Element | null; sidebar: Element | null } | null>(null);

  function start({ activatorEvent }: DragStartEvent) {
    const origin = activatorEvent.target;
    if (!(origin instanceof Element) || typeof DataTransfer === "undefined") return;
    const row = origin.closest<HTMLElement>("[data-session-thread-id]");
    if (!row) return;
    const thread = useAppStore.getState().conversations.find(item => item.id === row.dataset.sessionThreadId);
    if (!thread) return;
    const transfer = new DataTransfer();
    writeThreadDragData(transfer, thread);
    drag.current = { transfer, target: null, sidebar: row.closest("[data-sidebar-scroll]") };
  }

  function cancel() {
    const active = drag.current;
    drag.current = null;
    active?.target?.dispatchEvent(new DragEvent("dragleave", { bubbles: true, dataTransfer: active.transfer }));
  }
  useEffect(() => cancel, []);

  function outsideSidebar({ activatorEvent, delta }: DragMoveEvent, drop = false) {
    const active = drag.current;
    if (!active || !(activatorEvent instanceof MouseEvent)) return false;
    const clientX = activatorEvent.clientX + delta.x;
    const clientY = activatorEvent.clientY + delta.y;
    const element = document.elementFromPoint(clientX, clientY);
    const target = element?.closest(".composer-container") ?? null;
    const init = { bubbles: true, cancelable: true, clientX, clientY, dataTransfer: active.transfer };
    if (target !== active.target) {
      active.target?.dispatchEvent(new DragEvent("dragleave", init));
      active.target = target;
    }
    if (target && !target.dispatchEvent(new DragEvent("dragover", init)) && drop) {
      target.dispatchEvent(new DragEvent("drop", init));
    }
    if (drop) cancel();
    // closestCenter would otherwise reorder the sidebar on an unrelated drop.
    return Boolean(target || (active.sidebar && !active.sidebar.contains(element)));
  }

  return { start, cancel, outsideSidebar };
}
