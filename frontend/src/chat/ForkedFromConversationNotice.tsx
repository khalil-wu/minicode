import { GitBranch } from "../lib/icons";
import { useI18n } from "../i18n";
import { useAppStore } from "../stores";
import "./ForkedFromConversationNotice.css";

/**
 * Codex renders a "Continued from chat" status item for conversations created
 * by branching context out of another chat; activating it navigates to the
 * parent thread. MiniCode stores the parent on context_fork conversations
 * (parent_conversation_id + branch_kind "context_fork").
 */
export function ForkedFromConversationNotice() {
  const { formatMessage } = useI18n();
  const conversation = useAppStore((state) => (
    state.conversationId ? state.conversations.find((item) => item.id === state.conversationId) : undefined
  ));
  const parentId = conversation?.parentConversationId?.trim();
  if (!parentId || conversation?.branchKind !== "context_fork") return null;
  return (
    <div className="mc-forked-from-notice" data-testid="forked-from-conversation-notice">
      <GitBranch size={14} aria-hidden="true" />
      <button
        type="button"
        className="mc-forked-from-link"
        onClick={() => useAppStore.getState().requestConversationSwitch(parentId)}
      >
        {formatMessage({
          id: "localConversation.forkedFromConversation",
          defaultMessage: "Continued from chat",
        })}
      </button>
    </div>
  );
}
