import { MessageSquare } from "../../lib/icons";
import { useI18n } from "../../i18n";
import { useAppStore } from "../../stores";
import "../tool-calls/renderers/CodexAppToolCard.css";

export interface CreatedThreadCardProps {
  threadId?: string;
  clientThreadId?: string;
  title?: string;
  workspace?: string;
  hostId?: string;
}

export function CreatedThreadCard({
  threadId,
  clientThreadId,
  title,
  workspace,
  hostId,
}: CreatedThreadCardProps) {
  const { locale } = useI18n();
  const isEn = locale === "en-US";
  const resolvedId = (threadId || clientThreadId || "").trim();
  const conversation = useAppStore((s) =>
    resolvedId ? s.conversations.find((item) => item.id === resolvedId) : undefined,
  );
  const isStreaming = useAppStore((s) =>
    resolvedId
      ? (s.conversationId === resolvedId ? s.isStreaming : Boolean(s.conversationStreaming[resolvedId]))
      : false,
  );

  const displayTitle = conversation?.title || title?.trim() || resolvedId || (isEn ? "Created chat" : "已创建对话");
  const displayWorkspace = conversation?.workspaceRoot || workspace?.trim() || "";
  const metaParts = [
    displayWorkspace,
    hostId && hostId !== "local" ? hostId : "",
    isStreaming ? (isEn ? "Running" : "运行中") : "",
  ].filter(Boolean);

  return (
    <button
      type="button"
      className="mc-created-thread-card"
      data-testid="created-thread-card"
      data-created-thread-id={resolvedId || undefined}
      disabled={!resolvedId}
      onClick={() => {
        if (resolvedId) {
          useAppStore.getState().requestConversationSwitch(resolvedId);
        }
      }}
    >
      <span className="mc-created-thread-main">
        <MessageSquare size={15} aria-hidden="true" />
        <span className="mc-created-thread-text">
          <span className="mc-created-thread-title">{displayTitle}</span>
          {metaParts.length > 0 && (
            <span className="mc-created-thread-meta">{metaParts.join(" · ")}</span>
          )}
        </span>
      </span>
      <span className="mc-created-thread-cta">
        {isEn ? "Open chat →" : "打开对话 →"}
      </span>
    </button>
  );
}
