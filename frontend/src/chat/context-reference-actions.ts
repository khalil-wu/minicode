import type { MessageContextRef } from "../stores/types";
import { useAppStore } from "../stores";
import { workspaceRootsEqual } from "../lib/workspace-path";
import { pushToast } from "../overlays/ToastContainer";
import { returnToBrowserPage } from "./open-web-in-browser";
import { revealPath } from "../desktop/runtime";
import {
  openPreferredWebLink,
  openWebLinkFromClick,
  type WebLinkClickEvent,
} from "../lib/open-preferred-target";
import { resolveWebLinkClickDisposition } from "../lib/shortcut-navigation";
import { conversationIdFromReference } from "../composer/composer-references";
import { parseThreadDeepLink } from "../lib/thread-references";

export function contextReferenceLabel(ref: MessageContextRef): string {
  if (ref.kind === "skill") return ref.displayName || ref.name;
  if (ref.kind !== "file" || !ref.range) return ref.name;
  const { startLineNumber, endLineNumber, endColumn } = ref.range;
  const last = endLineNumber > startLineNumber && endColumn === 1 ? endLineNumber - 1 : endLineNumber;
  return `${ref.name}:${startLineNumber}${last === startLineNumber ? "" : `–${last}`}`;
}

export function openContextReference(ref: MessageContextRef, conversationId?: string, event?: WebLinkClickEvent): void {
  const state = useAppStore.getState();
  const targetConversationOwner = conversationId || state.conversationId || undefined;
  if (ref.kind === "browser_annotation") {
    if (event && resolveWebLinkClickDisposition(event)) {
      openWebLinkFromClick(ref.url, event, targetConversationOwner);
    } else if (ref.targetId) {
      returnToBrowserPage({ conversationId: targetConversationOwner || "", targetId: ref.targetId, url: ref.url });
    } else if (event) {
      openWebLinkFromClick(ref.url, event, targetConversationOwner);
    } else {
      void openPreferredWebLink(ref.url, targetConversationOwner);
    }
  } else if (ref.kind === "url") {
    const targetConversationId = conversationIdFromReference(ref.path)
      ?? parseThreadDeepLink(ref.path)?.threadId
      ?? null;
    if (targetConversationId) {
      state.requestConversationSwitch(targetConversationId);
      return;
    }
    if (event) openWebLinkFromClick(ref.path, event, targetConversationOwner);
    else void openPreferredWebLink(ref.path, targetConversationOwner);
  } else if (ref.kind === "folder") {
    void revealPath(ref.path)?.then(revealed => {
      if (!revealed) pushToast(`无法在文件管理器中显示 ${ref.name}。`, "error");
    }).catch(error => pushToast(error instanceof Error ? error.message : String(error), "error"));
  } else if (ref.kind === "file") {
    if (ref.workspaceRoot && !workspaceRootsEqual(ref.workspaceRoot, state.workingDirectory)) {
      pushToast(`这段引用属于 ${ref.workspaceRoot}，切回该工作区后可定位原代码。`, "info", 5000);
      return;
    }
    const anchor = ref.path.match(/#L?(\d+)(?:-L?(\d+))?$/i);
    state.openEditorFile(anchor ? ref.path.slice(0, anchor.index) : ref.path, ref.name, {
      exact: true,
      line: ref.range?.startLineNumber ?? (anchor ? Number(anchor[1]) : undefined),
      column: ref.range?.startColumn,
      endLine: ref.range?.endLineNumber ?? (anchor?.[2] ? Number(anchor[2]) : undefined),
      endColumn: ref.range?.endColumn,
    });
  }
}
