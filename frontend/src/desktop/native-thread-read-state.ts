import { useAppStore } from "../stores";
import { desktop, runtime } from "./runtime";

let unreadThreadIds: Set<string> | null = null;
export const hasNativeLocalThreadReadState = () => Boolean(desktop()?.threadReadState) && !runtime()?.remoteHost?.id;
export const nativeLocalThreadUnread = (threadId: string) => unreadThreadIds?.has(threadId);
const ownsLocalReadState = (conversation: { ephemeral?: boolean; conversationType?: string; attachedToThreadId?: string }) =>
  !conversation.ephemeral && conversation.conversationType !== "side_chat" && !conversation.attachedToThreadId;

function projectSavedState() {
  useAppStore.setState(state => {
    let changed = false;
    const conversations = state.conversations.map(conversation => {
      if (!ownsLocalReadState(conversation)) return conversation;
      const hasUnreadTurn = unreadThreadIds?.has(conversation.id) ?? false;
      if (Boolean(conversation.hasUnreadTurn) === hasUnreadTurn) return conversation;
      changed = true;
      return { ...conversation, hasUnreadTurn };
    });
    return changed ? { conversations } : state;
  });
}

export function startNativeThreadReadState() {
  const api = desktop()?.threadReadState;
  if (!api || !hasNativeLocalThreadReadState()) return () => {};
  let active = true, eventGeneration = 0;
  const unsubscribe = api.onEvent(event => {
    if (!active) return;
    eventGeneration += 1;
    if (event.type === "ready") unreadThreadIds = new Set(event.unreadThreadIds);
    else if (event.type === "changed") {
      if (event.hasUnreadTurn) unreadThreadIds?.add(event.threadId);
      else unreadThreadIds?.delete(event.threadId);
    } else unreadThreadIds = null;
    projectSavedState();
  });
  const generation = eventGeneration;
  void api.read().then(result => {
    if (!active || generation !== eventGeneration) return;
    unreadThreadIds = result.status === "ready" ? new Set(result.unreadThreadIds) : null;
    projectSavedState();
  }).catch(() => { if (active && generation === eventGeneration) { unreadThreadIds = null; projectSavedState(); } });
  const stopStore = useAppStore.subscribe((state, previous) => { if (state.conversations !== previous.conversations) projectSavedState(); });
  return () => { active = false; unsubscribe(); stopStore(); unreadThreadIds = null; };
}
