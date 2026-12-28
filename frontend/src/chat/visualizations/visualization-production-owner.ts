import { getWebSocket } from "../../hooks/useWebSocket";
import { runtime } from "../../desktop/runtime";
import { useAppStore } from "../../stores";
import { sendChatMessage } from "../send-chat-message";
import { createVisualizationOwnedSenders } from "./visualization-owned-sender";
import type { VisualizationReadOwner } from "./visualization-service";
import type { NativeVisualizationThreadStatusBinding } from "./VisualizationThreadFrames";

/** The transcript owns reads; the display thread owns state and new input. */
export function captureVisualizationOwner(displayThreadId: string, sourceThreadId?: string, turnId?: string) {
  const transport = getWebSocket();
  if (transport === null) return null;
  const owner: VisualizationReadOwner = {
    sessionId: transport.sessionId,
    displayThreadId,
    displayHostId: runtime()?.remoteHost?.id ?? "local",
    ...(sourceThreadId === undefined ? {} : { sourceThreadId }),
    ...(turnId === undefined ? {} : { turnId }),
  };
  return { owner, transport };
}

export function captureVisualizationSenders(captured: NonNullable<ReturnType<typeof captureVisualizationOwner>>,
  active: () => boolean) {
  const { owner, transport } = captured;
  return createVisualizationOwnedSenders({ owner, async send(_owner, options, signal) {
    signal.throwIfAborted();
    if (!active()) throw new DOMException("The visualization is no longer active", "AbortError");
    let rejected: string | undefined;
    const admitted = await sendChatMessage({ ...options, transport, signal, active,
      onRejected: reason => { rejected = reason; },
    });
    // The ordinary confirmation settles only after the existing command owner
    // reports admission, a durable queue entry or native completion.
    if (!admitted) throw Error(rejected ?? "The visualization message was not admitted");
  } });
}

const MAX_RETAINED_INACTIVE_VISUALIZATION_THREADS = 3;
const recentThreadOrder: string[] = [];

function recordThreadVisit(threadId: string | null | undefined) {
  if (!threadId) return;
  const idx = recentThreadOrder.indexOf(threadId);
  if (idx !== -1) recentThreadOrder.splice(idx, 1);
  recentThreadOrder.push(threadId);
  while (recentThreadOrder.length > 32) {
    recentThreadOrder.shift();
  }
}

function buildThreadTopologyKey(state: ReturnType<typeof useAppStore.getState>): string {
  const sideKeys = Object.keys(state.sideChats).sort().join(",");
  const messageKeys = Object.keys(state.conversationMessages).sort().join(",");
  return `${state.conversationId ?? ""}\0${sideKeys}\0${messageKeys}`;
}

/**
 * Bound retained inactive thread visualizations and subscribe only to thread topology changes
 * (active conversationId, open sideChats, loaded conversationMessages keys) rather than every
 * streaming token update.
 */
export const visualizationThreadStatus: NativeVisualizationThreadStatusBinding = {
  getThreadStatus(threadId) {
    const state = useAppStore.getState();
    recordThreadVisit(state.conversationId);
    if (state.conversationId === threadId || state.sideChats[threadId] !== undefined) {
      return "loaded";
    }
    if (!Object.hasOwn(state.conversationMessages, threadId)) {
      return null;
    }
    const recentInactive = recentThreadOrder
      .filter((id) => id !== state.conversationId && state.sideChats[id] === undefined && Object.hasOwn(state.conversationMessages, id))
      .slice(-MAX_RETAINED_INACTIVE_VISUALIZATION_THREADS);
    return recentInactive.includes(threadId) ? "loaded" : "needs_resume";
  },
  subscribe(listener) {
    let previousKey = buildThreadTopologyKey(useAppStore.getState());
    recordThreadVisit(useAppStore.getState().conversationId);
    return useAppStore.subscribe((next) => {
      recordThreadVisit(next.conversationId);
      const nextKey = buildThreadTopologyKey(next);
      if (nextKey === previousKey) return;
      previousKey = nextKey;
      listener();
    });
  },
};
