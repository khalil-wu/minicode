import type { GuardianAssessment, GuardianAssessmentEvent, GuardianWarningEvent } from "../protocol/guardian-types";
import type { ChatMessage, ContentBlock } from "../stores/types";
import { useAppStore } from "../stores";
import { formatSourceMessage, getAppLocale } from "../i18n";
import { updateMessagesForConversation } from "../stores/shared-helpers";

// Mirrors backend/app_server/turn_bridge.py::_guardian_assessment_to_v2
// strict_required: an in-progress review flagged strict or requiring a fresh
// automated review gets the Codex strictReviewStatus notice.
const STRICT_REVIEW_REASONS = new Set([
  "fresh_required",
  "elevated_risk",
  "stale_score",
  "incompatible_compaction",
  "scoring_failure",
  "authorization_changed",
]);

export const requiresStrictReviewNotice = (review: GuardianAssessment): boolean =>
  review.status === "in_progress"
  && (review.strict_auto_review === true
    || (typeof review.review_reason === "string" && STRICT_REVIEW_REASONS.has(review.review_reason)));

function applyStrictReviewNotice(conversationId: string, event: GuardianAssessmentEvent): void {
  const locale = getAppLocale();
  const title = formatSourceMessage(locale, {
    id: "localConversation.strictReviewStatus",
    defaultMessage: "This request requires additional safety checks, which can take extra time.",
  });
  const noticeId = `strict-review-${event.turn_id || event.id}`;
  useAppStore.setState((state) => updateMessagesForConversation(state, conversationId, (messages) => {
    if (messages.some((message) => message.id === noticeId && message.role === "system")) return null;
    return [
      ...messages,
      {
        id: noticeId,
        role: "system",
        content: "",
        systemNoticeTitle: title,
        artifacts: [],
        timestamp: Date.now(),
      },
    ];
  }));
}

export function applyGuardianEvent(messages: ChatMessage[], event: GuardianAssessmentEvent | GuardianWarningEvent): ChatMessage[] | null {
  const index = messages.findIndex(message => message.id === event.message_id && message.role === "assistant" && message.turnId === event.turn_id);
  if (index < 0) return null;
  const message = messages[index];
  const blocks = [...(message.blocks ?? [])];
  if (event.type === "guardian_assessment") {
    const { type: _type, conversation_id: _conversation, message_id: _message, ...review } = event;
    const previousIndex = blocks.findIndex(block => block.type === "guardian_assessment" && block.review.id === review.id);
    const previous = blocks[previousIndex];
    if (previous?.type === "guardian_assessment" && previous.review.status !== "in_progress" && review.status === "in_progress") return null;
    const block: ContentBlock = { type: "guardian_assessment", review };
    if (previousIndex < 0) blocks.push(block); else blocks[previousIndex] = block;
  } else {
    const duplicate = blocks.some(block => block.type === "guardian_warning" && block.message === event.message && block.interruption === event.interruption);
    if (duplicate) return null;
    blocks.push({ type: "guardian_warning", message: event.message, interruption: event.interruption, turnId: event.turn_id });
  }
  const next = messages.slice();
  next[index] = { ...message, blocks };
  return next;
}

export function handleGuardianEvent(event: GuardianAssessmentEvent | GuardianWarningEvent): boolean {
  if (event.type === "guardian_assessment" && event.conversation_id && requiresStrictReviewNotice(event)) {
    applyStrictReviewNotice(event.conversation_id, event);
  }
  useAppStore.setState(state => updateMessagesForConversation(state, event.conversation_id, messages => applyGuardianEvent(messages, event)));
  return true;
}
