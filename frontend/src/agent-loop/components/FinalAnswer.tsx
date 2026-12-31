import type { RenderAgentCell } from "./AgentTurn";
import type { AgentLoopAnswerCell } from "../projection/project-turn";
import type { ReactNode } from "react";
import { useI18n } from "../../i18n";

export function FinalAnswer({
  cell,
  isStreaming,
  isActive,
  renderCell,
  afterContent,
}: {
  cell: AgentLoopAnswerCell;
  isStreaming: boolean;
  isActive: boolean;
  renderCell: RenderAgentCell;
  afterContent?: ReactNode;
}) {
  const { t } = useI18n();
  return (
    <section
      className="chat-turn-answer agent-loop-final-answer"
      data-streaming={isStreaming ? "true" : "false"}
      aria-label={t("助手回复")}
    >
      {renderCell({
        cell,
        isActive,
        className: "chat-turn-answer-cell agent-loop-answer-cell",
        afterContent,
      })}
    </section>
  );
}
