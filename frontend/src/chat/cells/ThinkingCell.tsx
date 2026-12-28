import { ProcessShimmer } from "../../components/ProcessShimmer";
import { memo, useEffect, useState } from "react";
import { useI18n } from "../../i18n";
import { MarkdownRenderer } from "../messages/MarkdownRenderer";
import { formatCellDuration } from "./cell-status";
import type { ThinkingCellState } from "./cell-types";
import {
  isProviderReasoningSummary,
  isTransientProviderReasoning,
} from "../../lib/provider-reasoning";
import "./cells.css";

export const ThinkingCell = memo(function ThinkingCell({
  cell,
  isStreaming = false,
  conversationId,
  workspaceRoot,
  knownFilePaths,
}: {
  cell: ThinkingCellState;
  isStreaming?: boolean;
  conversationId?: string;
  workspaceRoot?: string;
  knownFilePaths?: string[];
}) {
  const { locale } = useI18n();
  const streaming = Boolean(isStreaming || cell.isStreaming);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!streaming || !cell.createdAt) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [streaming, cell.id, cell.createdAt]);
  const content = cell.content.trim();
  if (!content) return null;
  const summary = isProviderReasoningSummary(cell);
  const transient = isTransientProviderReasoning(cell);
  if (transient && !streaming) return null;
  const variant = summary ? "summary" : transient ? "live" : "commentary";
  const elapsedMs = !cell.collapsible
    ? (streaming
      ? (cell.createdAt > 0 && now > cell.createdAt ? now - cell.createdAt : undefined)
      : cell.durationMs ?? (cell.completedAt != null && cell.completedAt >= cell.createdAt ? cell.completedAt - cell.createdAt : undefined))
    : undefined;
  const formattedElapsed = elapsedMs != null && elapsedMs >= 1000
    ? formatCellDuration(elapsedMs)
    : (!streaming && elapsedMs != null && elapsedMs > 0 ? "<1s" : "");
  const elapsedLabel = formattedElapsed
    ? (streaming
      ? (locale === "en-US" ? `Thinking · ${formattedElapsed}` : `正在思考 · ${formattedElapsed}`)
      : (locale === "en-US" ? `Thought for ${formattedElapsed}` : `思考了 ${formattedElapsed}`))
    : "";
  return (
    <div
      className={`thinking-cell md-prose thinking-cell-${variant}`}
      data-source={cell.source}
      data-reasoning-type={cell.providerReasoningType}
      data-streaming={streaming ? "true" : "false"}
      data-processing={streaming && (summary || transient) ? "true" : undefined}
    >
      {elapsedLabel && (
        <div
          className="thinking-cell-elapsed"
          data-thinking-elapsed={formattedElapsed}
          style={{ fontSize: "var(--text-xs)", color: "var(--text-muted)", marginBottom: 4 }}
        >
          {elapsedLabel}
        </div>
      )}
      {transient || summary
        ? <ProcessShimmer active={streaming}>{content}</ProcessShimmer>
        : <MarkdownRenderer content={content} isStreaming={streaming} conversationId={conversationId} workspaceRoot={workspaceRoot} knownFilePaths={knownFilePaths} />}
    </div>
  );
});
