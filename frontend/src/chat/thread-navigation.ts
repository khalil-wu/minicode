import type { ChatMessage } from "../stores/types";
import { messageTopologyKey } from "../lib/message-changes";
import { projectMessagesToTurns } from "./chat-surface-state";

export interface ThreadNavigationOutput {
  type: "file" | "image";
  label: string | null;
}

export interface ThreadNavigationItem {
  id: string;
  turnKey: string;
  getLabel: () => string;
  getPreview: () => { response: string; outputs: ThreadNavigationOutput[] };
  isLoaded: boolean;
  isHeartbeat: boolean;
  isBookmarked?: boolean;
  bookmarkId?: string | null;
  previewState?: "loading" | "unavailable";
}

export interface NavigationGroup {
  key: number;
  startIndex: number;
  itemIds: string[];
}

// oddo.M: retain each 64-item group's identity when earlier history is added.
export function groupNavigationItems(ids: string[], previous: NavigationGroup[] = []): NavigationGroup[] {
  const oldKeys = new Map(previous.flatMap(group => group.itemIds.map(id => [id, group.key] as const)));
  const followingKeys: Array<number | undefined> = Array(ids.length);
  let followingKey: number | undefined;
  for (let index = ids.length - 1; index >= 0; index -= 1) {
    followingKey = oldKeys.get(ids[index]) ?? followingKey;
    followingKeys[index] = followingKey;
  }
  let nextKey = Math.max(-1, ...previous.map(group => group.key)) + 1;
  const usedKeys = new Set<number>();
  const groups: NavigationGroup[] = [];
  for (const [index, id] of ids.entries()) {
    const oldKey = oldKeys.get(id);
    let group = groups.at(-1);
    if (!group || oldKey !== undefined && oldKey !== group.key
      || oldKey === undefined && group.itemIds.length >= 64 && followingKeys[index] !== group.key) {
      const key = oldKey === undefined || usedKeys.has(oldKey) ? nextKey++ : oldKey;
      group = { key, startIndex: index, itemIds: [] };
      groups.push(group);
      usedKeys.add(key);
    }
    group.itemIds.push(id);
  }
  return groups;
}

// Queued and asynchronous inputs have their own surfaces in the transcript.
const isNavigationUser = (message: ChatMessage) =>
  message.role === "user" && !message.queueState && !message.asyncRequestId;

/** Store deltas preserve prompt rows. Full snapshots can also reuse them
 * when only immutable assistant records changed. Keep one snapshot per list. */
export function createNavigationUserSelector() {
  let topology: object | undefined;
  let users: ChatMessage[] = [];
  return (messages: ChatMessage[]) => {
    const key = messageTopologyKey(messages);
    if (topology !== key) {
      const next = messages.filter(isNavigationUser);
      if (users.length !== next.length || next.some((user, index) => user !== users[index])) users = next;
      topology = key;
    }
    return users;
  };
}

/** Project a preview only when it is opened, using the transcript's existing final-answer owner. */
export function threadNavigationItems(
  messages: ChatMessage[],
  workspaceRoot: string,
  getLatestMessages?: () => ChatMessage[],
): ThreadNavigationItem[] {
  const users: { message: ChatMessage; index: number }[] = [];
  for (const [index, message] of messages.entries()) {
    if (isNavigationUser(message)) users.push({ message, index });
  }
  return users.map(({ message, index }) => ({
    id: message.id,
    turnKey: message.turnId ?? message.id,
    isLoaded: true,
    isHeartbeat: message.messageSource?.kind === "scheduled_task",
    getLabel: () => message.content.trim(),
    getPreview: () => {
      const liveMessages = getLatestMessages?.() ?? messages;
      const anchorIndex = liveMessages === messages
        ? index
        : liveMessages.findIndex((item) => item.id === message.id);
      if (anchorIndex < 0) return { response: "", outputs: [] };
      let endIndex = liveMessages.length;
      for (let cursor = anchorIndex + 1; cursor < liveMessages.length; cursor += 1) {
        const candidate = liveMessages[cursor];
        if (isNavigationUser(candidate)) {
          endIndex = cursor;
          break;
        }
      }
      const owned = liveMessages.slice(anchorIndex, endIndex);
      const turns = projectMessagesToTurns(owned, false, workspaceRoot);
      const outputs: ThreadNavigationOutput[] = [];
      for (const turn of turns) {
        for (const cell of turn.committedCells) {
          if (cell.kind === "diff") for (const file of cell.files) outputs.push({ type: "file", label: file.path });
        }
      }
      for (const reply of owned) {
        for (const artifact of reply.artifacts) {
          if (artifact.kind === "image" && artifact.source === "image_generation") outputs.push({ type: "image", label: null });
        }
        for (const attachment of reply.replyAttachments ?? []) {
          if (!outputs.some(output => output.label === attachment.path)) outputs.push({ type: attachment.isImage ? "image" : "file", label: attachment.path });
        }
      }
      return { response: turns.map(turn => turn.finalAnswerCell?.markdownSource ?? "").filter(Boolean).join("\n\n"), outputs };
    },
  }));
}

// PBD1 → mHeg.i: measure the real content gutter in CSS pixels, including zoom.
export function hasNavigationGutter(scroll: HTMLElement, content: HTMLElement): boolean {
  const bounds = scroll.getBoundingClientRect();
  const scale = scroll.offsetWidth > 0 ? bounds.width / scroll.offsetWidth : 1;
  return (content.getBoundingClientRect().left - bounds.left) / (scale > 0 ? scale : 1) >= 48;
}

// Xytc.w: distant jumps are immediate; short jumps retain native smooth scrolling.
export function navigationScrollBehavior(scroll: HTMLElement, target: HTMLElement, behavior: ScrollBehavior, reducedMotion: boolean): ScrollBehavior {
  if (behavior !== "smooth") return behavior;
  if (reducedMotion) return "instant";
  const bounds = scroll.getBoundingClientRect();
  return bounds.height > 0 && Math.abs(target.getBoundingClientRect().top - bounds.top) > bounds.height ? "instant" : "smooth";
}

export function findNavigationMessage(scroll: HTMLElement, id: string): HTMLElement | null {
  return [...scroll.querySelectorAll<HTMLElement>("[data-message-id]")].find(element => element.dataset.messageId === id) ?? null;
}

export async function waitForNavigationMessage(
  scroll: HTMLElement,
  itemId: string,
  signal: AbortSignal,
  paintFrames = 0,
): Promise<HTMLElement | null> {
  const immediate = findNavigationMessage(scroll, itemId);
  if (signal.aborted || !scroll.isConnected || typeof requestAnimationFrame !== "function") return null;
  if (immediate && !paintFrames) return immediate;
  const deadline = performance.now() + 1500;
  let mounted = immediate;
  let frames = 0;
  return new Promise<HTMLElement | null>(resolve => {
    let frameId: number | null = null;
    const finish = (node: HTMLElement | null) => {
      if (frameId !== null) {
        cancelAnimationFrame(frameId);
        frameId = null;
      }
      signal.removeEventListener("abort", onAbort);
      resolve(node);
    };
    const onAbort = () => finish(null);
    signal.addEventListener("abort", onAbort, { once: true });
    const tick = () => {
      frameId = null;
      if (signal.aborted || !scroll.isConnected) {
        finish(null);
        return;
      }
      const found = findNavigationMessage(scroll, itemId);
      if (found !== mounted) {
        mounted = found;
        frames = 0;
      } else if (found) {
        frames++;
      }
      if (found && frames >= paintFrames) {
        finish(found);
        return;
      }
      if (performance.now() >= deadline) {
        finish(null);
        return;
      }
      frameId = requestAnimationFrame(tick);
    };
    frameId = requestAnimationFrame(tick);
  });
}

// eHCS.nY/nJ: choose the adjacent prompt by its bubble or attachment's actual
// viewport position, including loaded rows separated by virtualized history.
export function keyboardNavigationTarget(row: HTMLElement): { measureElement: HTMLElement; scrollElement: HTMLElement } {
  const bubble = row.querySelector<HTMLElement>("[data-user-message-bubble]");
  if (bubble) return { measureElement: bubble, scrollElement: row };
  const attachment = row.querySelector<HTMLElement>(".user-cell-attachment-image");
  return { measureElement: attachment ?? row, scrollElement: attachment ?? row };
}

export function adjacentNavigationItem(items: ThreadNavigationItem[], scroll: HTMLElement, direction: "previous" | "next"): ThreadNavigationItem | null {
  const rows = new Map<string, HTMLElement>();
  for (const row of scroll.querySelectorAll<HTMLElement>("[data-message-id]")) {
    const id = row.dataset.messageId;
    if (id && !rows.has(id)) rows.set(id, row);
  }
  const mounted = items.flatMap((item, index) => {
    const row = rows.get(item.id);
    return row ? [{ item, index, element: keyboardNavigationTarget(row).measureElement }] : [];
  });
  if (!mounted.length) return (direction === "next" ? items[0] : items.at(-1)) ?? null;
  const top = scroll.getBoundingClientRect().top;
  if (direction === "next") {
    const next = mounted.findIndex(({ element }) => element.getBoundingClientRect().top > top + 24);
    return items[(next >= 0 ? mounted[next - 1]?.index ?? -1 : mounted.at(-1)!.index) + 1] ?? null;
  }
  for (let index = mounted.length - 1; index >= 0; index -= 1) {
    const row = mounted[index];
    const bounds = row.element.getBoundingClientRect();
    if (Math.abs(bounds.top - top) <= 24) return items[row.index - 1] ?? null;
    if (bounds.top < top) return row.item;
  }
  return mounted[0].item;
}

// mHeg.I: keep the first currently visible message marker inside the rail viewport.
export function keepNavigationMarkerVisible(list: HTMLElement, marker: HTMLElement): void {
  let top = marker.offsetTop;
  for (let parent = marker.offsetParent; parent instanceof HTMLElement && parent !== list && parent !== list.offsetParent; parent = parent.offsetParent) top += parent.offsetTop;
  if (top < list.scrollTop) list.scrollTop = top;
  else if (top + marker.offsetHeight > list.scrollTop + list.clientHeight) list.scrollTop = top + marker.offsetHeight - list.clientHeight + 1;
}
