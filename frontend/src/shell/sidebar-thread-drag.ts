import { createContext, useContext, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import type { DragMoveEvent, DragStartEvent } from "@dnd-kit/core";
import { MINICODE_THREAD_DRAG_MIME } from "../composer/pasted-text";
import { currentSettingsHost } from "../protocol/settings-host";
import { useAppStore } from "../stores";
import type { ConversationMeta } from "../stores/types";
import { canOpenThreadWindow, threadWindowModifier } from "./thread-window-actions";

const emptySelection: ReadonlySet<string> = new Set();
export const SidebarThreadSelection = createContext(emptySelection);

// CwF3.p captures clicks before the row navigates. The nearest project or
// section owns the ordered range, including when a chat occurs twice.
export function useSidebarThreadSelection(activeId: string | null, byId: ReadonlyMap<string, ConversationMeta>) {
  const anchor = useRef<string | null>(null);
  const [range, setSelection] = useState(emptySelection);
  useEffect(() => { setSelection(emptySelection); }, [activeId]);
  // CwF3.Ry requires a live range containing the current thread. A single
  // active thread still highlights only its current sidebar occurrence.
  const selection = useMemo(() => {
    if (!activeId || range.size < 2 || !range.has(activeId)) return emptySelection;
    const live = new Set([...range].filter(id => byId.has(id) && !byId.get(id)?.archived));
    return live.size > 1 && live.has(activeId) ? live : emptySelection;
  }, [activeId, byId, range]);
  function onClickCapture(event: ReactMouseEvent<HTMLElement>) {
    const target = event.target;
    if (!(target instanceof Element) || !event.currentTarget.contains(target)
      || target.closest("input, button:not([data-interactive-row-button]), a, .mc-session-action-rail")) return;
    const row = target.closest<HTMLElement>("[data-session-thread-id]");
    const id = row?.dataset.sessionThreadId;
    const thread = id && byId.get(id);
    if (!row || !id || !thread || thread.archived || (canOpenThreadWindow(thread) && threadWindowModifier(event))) return;
    const list = row.closest("[data-sidebar-sort-list]");
    const from = activeId || anchor.current;
    if (list && event.shiftKey && from) {
      const ids = [...list.querySelectorAll<HTMLElement>("[data-session-thread-id]")].flatMap(item => {
        const key = item.dataset.sessionThreadId;
        return key && !item.closest('[aria-hidden="true"], [inert]') && item.querySelector(":scope > [data-interactive-row-button]:enabled")
          ? [key] : [];
      });
      const start = ids.indexOf(from), end = ids.indexOf(id);
      if (start >= 0 && end >= 0) {
        event.preventDefault();
        event.stopPropagation();
        setSelection(new Set(ids.slice(Math.min(start, end), Math.max(start, end) + 1)));
        return;
      }
    }
    anchor.current = id;
    setSelection(emptySelection);
  }
  return { selection, onClickCapture };
}

export function writeThreadDragData(transfer: DataTransfer, thread: ConversationMeta, selection?: ConversationMeta[]) {
  transfer.effectAllowed = "copyMove";
  const hostId = currentSettingsHost().id || "local";
  const threads = (selection ?? [thread]).map(item => ({ threadId: item.id, title: item.title || item.id,
    hostId, workspaceRoot: item.executionCwd || item.workspaceRoot }));
  transfer.setData(MINICODE_THREAD_DRAG_MIME, JSON.stringify(selection ? { kind: "thread", threads } : threads[0]));
  transfer.setData("text/plain", threads.map(item => "minicode://threads/" + encodeURIComponent(item.threadId)).join("\n"));
  return hostId;
}

type ThreadDrag = {
  transfer?: DataTransfer;
  host?: string;
  target: Element | null;
  sidebar: Element | null;
  multiple: boolean;
  invalid: boolean;
  unsubscribe?: () => void;
};

function invalidate(active: ThreadDrag) {
  active.invalid = true;
  active.unsubscribe?.();
  active.target?.dispatchEvent(new DragEvent("dragleave", { bubbles: true, dataTransfer: active.transfer }));
  active.target = null;
}

// wJKF → l85e.Sx → ViMj.vR / bb. PointerSensor owns the whole sortable row.
// Deliver its thread to the same composer handlers that accept native drags.
export function useSidebarThreadDrag() {
  const selected = useContext(SidebarThreadSelection);
  const [batch, setBatch] = useState<ConversationMeta[]>();
  const drag = useRef<ThreadDrag | null>(null);

  function start({ activatorEvent }: DragStartEvent) {
    const origin = activatorEvent.target;
    if (!(origin instanceof Element)) return;
    const row = origin.closest<HTMLElement>("[data-session-thread-id]");
    if (!row) return;
    const state = useAppStore.getState();
    const thread = state.conversations.find(item => item.id === row.dataset.sessionThreadId);
    if (!thread || thread.archived) return;
    // CwF3.Cp / CZ snapshot the selection in list order, independent of which
    // selected row starts the drag. Only the overlay shows the pickup first.
    let threads: ConversationMeta[] | undefined;
    if (selected.size > 1 && state.conversationId && selected.has(state.conversationId) && selected.has(thread.id)) {
      const byId = new Map(state.conversations.map(item => [item.id, item]));
      const eligible = [...selected].flatMap(id => {
        const item = byId.get(id);
        return item && !item.archived ? [item] : [];
      });
      if (eligible.length > 1) threads = eligible;
    }
    const transfer = typeof DataTransfer === "undefined" ? undefined : new DataTransfer();
    const host = transfer && writeThreadDragData(transfer, thread, threads);
    if (threads) setBatch([thread, ...threads.filter(item => item !== thread)]);
    const active: ThreadDrag = { transfer, host, target: null, sidebar: row.closest("[data-sidebar-scroll]"),
      multiple: !!threads, invalid: !!state.pendingConversationSwitchId };
    drag.current = active;
    // The pointer can remain still over the composer throughout a switch.
    // Clear its hover immediately and never let a late pointerup reorder a row.
    const owner = state.conversationId || state.activeConversationDraftId;
    const sources = threads ?? [thread];
    active.unsubscribe = useAppStore.subscribe((next, prev) => {
      if (next.pendingConversationSwitchId || owner !== (next.conversationId || next.activeConversationDraftId)) {
        invalidate(active);
      } else if (next.conversations !== prev.conversations) {
        const live = new Set(next.conversations.filter(item => !item.archived).map(item => item.id));
        if (sources.some(item => !live.has(item.id))) invalidate(active);
      }
    });
  }

  function cancel() {
    const active = drag.current;
    drag.current = null;
    if (active?.multiple) setBatch(undefined);
    if (active) invalidate(active);
  }
  useEffect(() => cancel, []);

  function outsideSidebar({ activatorEvent, delta }: DragMoveEvent, drop = false) {
    const active = drag.current;
    if (!active) return false;
    if (active.host && active.host !== (currentSettingsHost().id || "local")) invalidate(active);
    if (active.invalid || !active.transfer || !(activatorEvent instanceof MouseEvent)) {
      const blocked = active.invalid || active.multiple;
      if (drop) cancel();
      return blocked;
    }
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
    // l85e.Sx cancels a multi-selection reorder in Chats. Other MiniCode
    // reorder commands only move one row, so never send a partial move.
    return Boolean(active.multiple || target || (active.sidebar && !active.sidebar.contains(element)));
  }

  return { start, cancel, outsideSidebar, batch };
}
