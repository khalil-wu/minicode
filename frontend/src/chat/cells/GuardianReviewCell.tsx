import { ChevronRight } from "../../lib/icons";
import type { GuardianAction, GuardianAssessment } from "../../protocol/guardian-types";
import type { GuardianReviewCellState, GuardianWarningCellState } from "./cell-types";
import { guardianReviewIcon } from "../../lib/guardian-review-icon";
import { useI18n, type Translate } from "../../i18n";
import { useTranscriptReadingPreference } from "../transcript-reading-state";
import { useTranscriptSearch } from "../TranscriptSearchContext";
import { useProcessDisclosure } from "../../agent-loop/components/useProcessDisclosure";
import { mcpToolSentence } from "./mcp-call-presentation";
import "./guardian-review.css";

export function GuardianReviewGlyph({ warning = false, size = 15 }: { warning?: boolean; size?: number }) {
  return <svg width={size} height={size} viewBox={guardianReviewIcon.viewBox} aria-hidden="true" className={`guardian-review-glyph${warning ? " guardian-review-glyph-warning" : ""}`}>
    {guardianReviewIcon.paths.map((path, index) => <path key={index} d={path} fill="currentColor" fillRule="evenodd" clipRule="evenodd" />)}
  </svg>;
}

function isHighRiskReview(review: GuardianAssessment): boolean {
  return review.risk_level === "high" || review.risk_level === "critical";
}

export function guardianActionSummary(review: GuardianAssessment, t: Translate): string {
  const action = review.action;
  if (!action) return t("请求");
  switch (action.type) {
    case "command": return action.command;
    case "execve": {
      const parts = action.argv.filter(Boolean);
      const command = (parts.length > 0 ? parts : [action.program]).filter(Boolean).join(" ").trim();
      return command || t("请求");
    }
    case "write_stdin": return t("向进程 {processId} 发送输入：{stdin}", { processId: action.process_id, stdin: action.stdin });
    case "apply_patch": return action.files.length === 1 ? t("正在编辑 {file}", { file: action.files[0] })
      : t("正在编辑 {fileCount} 个文件", { fileCount: action.files.length });
    case "mcp_tool_call": return t("{connector} 上的 MCP {toolName}", { connector: action.connector_name ?? action.server, toolName: action.tool_name });
    case "network_access": return t("通过网络访问 {target}", { target: action.target });
    case "request_permissions": return action.reason == null ? t("权限请求") : t("权限请求：{reason}", { reason: action.reason });
    default: return t("请求");
  }
}

function reviewTitle(review: GuardianAssessment, t: Translate): string {
  switch (review.status) {
    case "in_progress": return t("自动审核中");
    case "approved": return t("自动审核已批准");
    case "denied": return t(isHighRiskReview(review) ? "自动审核已拒绝高风险操作" : "自动审核已拒绝");
    case "timed_out": return t("自动审核超时");
    case "aborted": return t("自动审核已停止");
  }
}

function reviewSummary(review: GuardianAssessment, t: Translate): string {
  if (review.rationale?.trim()) return review.rationale;
  switch (review.status) {
    case "in_progress": return t("正在检查此操作是否可以继续");
    case "aborted": return t("自动审核未得出结论即已结束");
    case "timed_out": return t("自动审核未能在时限内得出结论");
    case "approved": return t("此操作已获批准");
    case "denied": return t(isHighRiskReview(review) ? "此操作因被评估为高风险而未获批准" : "此操作未获批准");
  }
}

/** Review details start folded so a scan reads only the title. */
export function GuardianReviewDetails({ review }: { review: GuardianAssessment }) {
  const { t } = useI18n();
  const [preference, setExpanded, userToggled] = useTranscriptReadingPreference(`guardian-detail:${review.id}`, false);
  const expanded = useTranscriptSearch() || preference;
  const disclosure = useProcessDisclosure(expanded);
  return <div className="guardian-review-details" data-high-risk={review.status === "denied" && isHighRiskReview(review)}>
    <button type="button" className="guardian-review-detail-button" aria-expanded={expanded} onClick={() => { userToggled.current = true; setExpanded(value => !value); }}>
      <span className={review.status === "in_progress" ? "agent-loop-timeline-group-live-title" : undefined}>{reviewTitle(review, t)}</span>
      <ChevronRight size={12} className="mc-process-disclosure guardian-review-chevron" data-expanded={expanded} />
    </button>
    {disclosure.mounted && <div ref={disclosure.element} aria-hidden={!expanded} style={{ overflow: "hidden", pointerEvents: expanded ? "auto" : "none" }}>
      <p className="guardian-review-rationale">{reviewSummary(review, t)}</p>
    </div>}
  </div>;
}

export function GuardianToolReviews({ reviews, declined = false }: { reviews?: GuardianAssessment[]; declined?: boolean }) {
  const { t } = useI18n();
  const visible = reviews ?? [];
  if (!visible.length) return null;
  if (declined) return <p className="guardian-review-rationale">{t(visible.some(review => review.status === "denied" && isHighRiskReview(review))
    ? "此操作被视为高风险，需要明确授权" : "需要明确授权")}</p>;
  return <>{visible.map(review => <GuardianReviewDetails key={review.id} review={review} />)}</>;
}

export function GuardianCommandDenial({ reviews }: { reviews?: GuardianAssessment[] }) {
  const { t } = useI18n();
  const review = reviews?.find(item => item.status === "denied");
  if (!review) return null;
  return <div className="guardian-command-denial"><p>{t("被拒绝的原因")}</p>
    <p className="guardian-review-rationale">{review.rationale?.trim() || t("未提供拒绝原因")}</p></div>;
}

/** The action summary opens review details. */
export function GuardianReviewCell({ cell }: { cell: GuardianReviewCellState }) {
  const { t } = useI18n();
  const [preference, setExpanded, userToggled] = useTranscriptReadingPreference(`guardian:${cell.id}`, false);
  const expanded = useTranscriptSearch() || preference;
  const disclosure = useProcessDisclosure(expanded);
  const review = cell.review;
  return <div className="guardian-review-cell" data-guardian-status={review.status}>
    <button type="button" className="guardian-review-action" aria-expanded={expanded} onClick={() => { userToggled.current = true; setExpanded(value => !value); }}>
      <GuardianReviewGlyph warning={review.status === "denied"} />
      <span className={review.status === "in_progress" ? "agent-loop-timeline-group-live-title" : undefined}>{guardianActionSummary(review, t)}</span>
      <ChevronRight size={14} className="mc-process-disclosure guardian-review-chevron" data-expanded={expanded} />
    </button>
    {disclosure.mounted && <div ref={disclosure.element} aria-hidden={!expanded} style={{ overflow: "hidden", pointerEvents: expanded ? "auto" : "none" }}>
      <GuardianToolReviews reviews={[review]} />
    </div>}
  </div>;
}

function GuardianBlockedAction({ action }: { action: GuardianAction }) {
  const { formatMessage } = useI18n();
  if (action.type === "mcp_tool_call") {
    return formatMessage({ id: "localConversation.autoReviewInterruptionWarning.tool" }, {
      tool: action.tool_title?.trim() || mcpToolSentence(action.tool_name),
    });
  }
  if (action.type === "network_access") {
    return formatMessage({ id: "localConversation.autoReviewInterruptionWarning.network" }, { host: action.host });
  }
  const type = {
    apply_patch: "applyPatch",
    request_permissions: "requestPermissions",
    write_stdin: "writeStdin",
    command: "command",
    execve: "execve",
  }[action.type];
  return formatMessage({ id: "localConversation.autoReviewInterruptionWarning.action" }, { type });
}

export function GuardianWarningCell({ cell }: { cell: GuardianWarningCellState }) {
  const { formatMessage } = useI18n();
  const action = cell.latestDenial?.action;
  const rationale = cell.latestDenial?.rationale?.trim();
  return <div className="guardian-warning-cell">
    <div className="guardian-warning-title">
      <div className="guardian-warning-divider" aria-hidden="true" />
      <span className="guardian-warning-label">
        <span className="guardian-warning-icon"><GuardianReviewGlyph size={16} /></span>
        {formatMessage({ id: "localConversation.autoReviewInterruptionWarning" })}
      </span>
      <div className="guardian-warning-divider" aria-hidden="true" />
    </div>
    <div className="guardian-warning-body">
      {action && <p className="guardian-warning-action"><GuardianBlockedAction action={action} /></p>}
      {rationale && <p>{rationale}</p>}
      <p>{formatMessage({ id: "localConversation.autoReviewInterruptionWarning.recovery" })}</p>
    </div>
  </div>;
}
