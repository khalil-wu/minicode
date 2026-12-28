import { fromMarkdown } from "mdast-util-from-markdown";
import type { Nodes } from "mdast";
import type { ChatMessage } from "../stores/types";
import { useAppStore } from "../stores";
import { getContentBlocks } from "../lib/content-blocks";
import { copyText } from "../lib/clipboard";
import { workspaceRootsEqual } from "../lib/workspace-path";
import { pushToast } from "../overlays/ToastContainer";
import { translateApp as tr } from "../i18n";
import type { ConversationMarkdownOwner } from "./conversation-markdown";

let pendingCopy: AbortController | null = null;

export function cancelPendingCodeCopy() {
  pendingCopy?.abort();
}

function lastCompleteCode(markdown: string): string | null {
  const fenced = new WeakSet<object>();
  const closed = new WeakSet<object>();
  const tree = fromMarkdown(markdown, { mdastExtensions: [{ exit: {
    codeFencedFence() {
      // Preserve mdast's buffering while recording a real closing-fence token.
      // Container prefixes are already handled by the Markdown parser.
      if (this.data.flowCodeInside) {
        closed.add(this.stack[this.stack.length - 2]);
        return;
      }
      fenced.add(this.stack[this.stack.length - 1]);
      this.buffer();
      this.data.flowCodeInside = true;
    },
  } }] });
  let content: string | null = null;
  const visit = (node: Nodes) => {
    if (node.type === "code" && (!fenced.has(node) || closed.has(node))) content = node.value;
    if ("children" in node) node.children.forEach(visit);
  };
  visit(tree);
  return content;
}

/** Only assistant text participates; tool logs and unfinished fences are excluded. */
export function findLastCompleteCodeBlock(messages: ChatMessage[]): string | null {
  for (let messageIndex = messages.length - 1; messageIndex >= 0; messageIndex -= 1) {
    const message = messages[messageIndex];
    if (message.role !== "assistant") continue;
    const blocks = getContentBlocks(message);
    for (let blockIndex = blocks.length - 1; blockIndex >= 0; blockIndex -= 1) {
      const block = blocks[blockIndex];
      if (block.type !== "text") continue;
      const content = lastCompleteCode(block.content);
      if (content !== null) return content;
    }
  }
  return null;
}

/** Copy loaded text immediately; missing history belongs to the captured chat. */
export async function copyLastCodeBlock(owner: ConversationMarkdownOwner): Promise<void> {
  if (pendingCopy && !pendingCopy.signal.aborted) return;
  const local = findLastCompleteCodeBlock(owner.messages);
  if (local !== null) {
    await copyText(local, tr("代码块"), tr("已复制代码块到剪贴板"));
    return;
  }
  const incompleteHistory = owner.historyPage?.hasMore
    || !owner.historyPage && (owner.messageCount ?? 0) > owner.messages.length
    || owner.messages.some(message => Boolean(message.toolPage?.remaining));
  if (!incompleteHistory) return;

  const controller = new AbortController();
  pendingCopy = controller;
  const initial = useAppStore.getState();
  const removeContext = useAppStore.subscribe(state => {
    if (state.conversationId !== initial.conversationId
      || state.pendingConversationSwitchId !== initial.pendingConversationSwitchId
      || state.activeConversationDraftId !== initial.activeConversationDraftId
      || state.appMode !== initial.appMode || !workspaceRootsEqual(state.workingDirectory, initial.workingDirectory)
      || state.settingsOpen !== initial.settingsOpen || state.skillsMarketplaceOpen !== initial.skillsMarketplaceOpen
      || state.projectsOpen !== initial.projectsOpen
      || state.shortcutBindings.copyLastCodeBlock !== initial.shortcutBindings.copyLastCodeBlock) controller.abort();
  });
  try {
    const { loadCompleteConversationMessages } = await import("./conversation-history");
    controller.signal.throwIfAborted();
    const messages = await loadCompleteConversationMessages(owner, { signal: controller.signal });
    controller.signal.throwIfAborted();
    const content = findLastCompleteCodeBlock(messages);
    if (content === null) throw new Error(tr("此聊天中没有完整的代码块"));
    const copied = await copyText(content, tr("代码块"));
    if (copied && !controller.signal.aborted) pushToast(tr("已复制代码块到剪贴板"), "success", 2000);
  } catch (error) {
    if (!controller.signal.aborted) throw error;
  } finally {
    removeContext();
    if (pendingCopy === controller) pendingCopy = null;
  }
}
