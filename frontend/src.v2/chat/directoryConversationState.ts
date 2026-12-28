import { isComposerConversationDeleted } from "../stores/composer-drafts";
import type { AppStore, ConversationMeta, SideChatThread } from "../stores/types";
import { incomingConversationMetaIsStale } from "./activeConversation";

export function canPublishDirectoryConversation(id: string, inventoryRevision: number, removedAt: ReadonlyMap<string, number>): boolean {
  const removalRevision = removedAt.get(id);
  return !isComposerConversationDeleted(id) && (removalRevision === undefined || inventoryRevision > removalRevision);
}

export function mergeDirectoryConversation(incoming: ConversationMeta, existing?: ConversationMeta, sideChat?: SideChatThread): ConversationMeta | undefined {
  if ((existing && incomingConversationMetaIsStale(incoming, existing))
    || (sideChat && incomingConversationMetaIsStale(incoming, sideChat))) return existing;
  return incoming;
}

export function knownDirectoryConversationIds(state: Pick<AppStore, "conversations" | "pendingConversationCreateId" | "sideChats">): string[] {
  const known = new Set(state.conversations.filter(item => !item.ephemeral && !state.sideChats[item.id]?.ephemeral
    && item.id !== state.pendingConversationCreateId && !isComposerConversationDeleted(item.id)).map(item => item.id));
  for (const side of Object.values(state.sideChats)) {
    if (side.ephemeral !== true && (side.ephemeral === false || side.revision !== undefined)
      && !isComposerConversationDeleted(side.id)) known.add(side.id);
  }
  return [...known];
}
