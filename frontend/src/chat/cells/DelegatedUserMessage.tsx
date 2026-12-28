import { forwardRef } from "react";
import { useI18n } from "../../i18n";
import { useAppStore } from "../../stores";
import { MarkdownRenderer } from "../messages/MarkdownRenderer";
import { UserMessageText, type UserMessageTextHandle } from "./UserMessageText";
import "./user-message-source.css";

export function DelegatedUserMessageSource({ sourceThreadId }: { sourceThreadId: string }) {
  const { t } = useI18n();
  return <button type="button" className="user-cell-delegation-source" data-message-source="codex_delegation"
    data-source-thread-id={sourceThreadId}
    onClick={() => useAppStore.getState().requestConversationSwitch(sourceThreadId)}>
    <img src={`${import.meta.env.BASE_URL}favicon.svg`} className="user-cell-delegation-logo" alt="" aria-hidden="true" />
    <span>{t("由 {appName} 从另一个聊天发送", { appName: "MiniCode" })}</span>
  </button>;
}

// nZSc.ee explicitly selects two lines while retaining the receiver's
// conversation and workspace for links and other rendered resources.
interface DelegatedUserMessageContentProps {
  text: string;
  forceExpanded: boolean;
  conversationId?: string;
  workspaceRoot?: string;
}

export const DelegatedUserMessageContent = forwardRef<UserMessageTextHandle, DelegatedUserMessageContentProps>(function DelegatedUserMessageContent(
  { text, forceExpanded, conversationId, workspaceRoot }, ref,
) {
  return <UserMessageText ref={ref} text={text} forceExpanded={forceExpanded} collapsedLineCount={2}
    className="user-cell-delegation-content md-prose">
    {visibleText => <MarkdownRenderer content={visibleText} conversationId={conversationId} workspaceRoot={workspaceRoot} />}
  </UserMessageText>;
});
