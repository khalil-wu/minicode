import { memo, useContext, useId } from "react";
import { useProcessDisclosure } from "../../agent-loop/components/useProcessDisclosure";
import { ProcessDisclosureChevron } from "../../components/ProcessDisclosureChevron";
import { ProcessShimmer } from "../../components/ProcessShimmer";
import { isTerminalToolCallStatus, isToolCallExecuting, type ToolCallRecord } from "../../lib/tool-call-reducer";
import type { GuardianAssessment } from "../../protocol/guardian-types";
import { McpSourceCallDetails } from "../../shell/tabs/sources/McpSourceCallDetails";
import { useTranscriptSearch } from "../TranscriptSearchContext";
import { ProcessDetailReadingContext, useTranscriptReadingPreference } from "../transcript-reading-state";
import { GuardianReviewGlyph, GuardianToolReviews } from "./GuardianReviewCell";
import { CodexMcpCallIcon } from "./CodexMcpCallIcon";
import { mcpCallLabel } from "./mcp-call-presentation";
import "./mcp-tool-call.css";

/** One actual invocation owns its summary, result and raw-output disclosure. */
export const McpToolCallCell = memo(function McpToolCallCell({ record, conversationId, reviews, guardianDeclined }: {
  record: ToolCallRecord; conversationId: string; reviews?: GuardianAssessment[]; guardianDeclined?: boolean;
}) {
  const active = isToolCallExecuting(record);
  const label = mcpCallLabel(record);
  const [preference, setExpanded, userToggled] = useTranscriptReadingPreference(`mcp-call:${conversationId}\0${record.id}`, false);
  const expanded = useTranscriptSearch() || preference;
  const protectReading = useContext(ProcessDetailReadingContext);
  const disclosure = useProcessDisclosure(expanded);
  const detailsId = useId();
  const canExpand = isTerminalToolCallStatus(record.status) || record.mcpResult !== undefined || Boolean(reviews?.length);
  const toggle = () => {
    userToggled.current = true;
    if (!expanded) protectReading?.();
    setExpanded(value => !value);
  };
  const summary = <>
    <CodexMcpCallIcon record={record} active={active} />
    <span className="mc-mcp-call-summary-text"><ProcessShimmer active={active} className="mc-mcp-call-label">{label}</ProcessShimmer></span>
    {Boolean(reviews?.length) && <GuardianReviewGlyph warning={guardianDeclined} />}
    {canExpand && <ProcessDisclosureChevron expanded={expanded} />}
  </>;
  return <div className="activity-cell mc-mcp-call" data-status={record.status} data-activity-kind="mcpToolCall"
    data-mcp-call-id={record.id} data-mcp-server={record.mcpSource!.server} data-processing={active || undefined}>
    {canExpand ? <button type="button" className="mc-mcp-call-summary" aria-label={label} aria-expanded={expanded}
      aria-controls={detailsId} onClick={toggle}>{summary}</button>
      : <div className="mc-mcp-call-summary">{summary}</div>}
    {canExpand && disclosure.mounted && <div ref={disclosure.element} id={detailsId} className="mc-mcp-call-details"
      aria-hidden={!expanded} style={{ pointerEvents: expanded ? "auto" : "none" }}
      onPointerDownCapture={() => protectReading?.()} onFocusCapture={() => protectReading?.()}>
      <div className="mc-mcp-call-detail-content">
        <GuardianToolReviews reviews={reviews} declined={guardianDeclined} />
        <McpSourceCallDetails record={record} conversationId={conversationId} variant="transcript" />
      </div>
    </div>}
  </div>;
});
