import type { AsyncUserQuestion, ChatMessage, UserInputQuestionDraft } from "../stores/types";

export const ASYNC_QUESTION_REPLY_OPEN = "<send_user_message_question_reply>";
export const ASYNC_QUESTION_REPLY_CLOSE = "</send_user_message_question_reply>";

export interface ParsedAsyncQuestionReply {
  questionItemId: string;
  question: string;
  answer: string;
}

export interface AsyncUserInputDraftWithSkips extends UserInputQuestionDraft {
  skippedQuestionIds?: string[];
}

export interface AsyncQuestionResolutionState {
  answeredByQuestionId: Record<string, string>;
  skippedByQuestionId: Record<string, boolean>;
  sendingQuestionIds: Set<string>;
  hasAnyAcceptedAnswer: boolean;
  allQuestionsAnswered: boolean;
  allQuestionsSkipped: boolean;
  allQuestionsResolved: boolean;
}

export function buildAsyncQuestionItemId(itemId: string, index: number): string {
  return JSON.stringify(["request_user_input_async", itemId, index]);
}

export function parseAsyncQuestionReplyFrames(rawText: string): ParsedAsyncQuestionReply[] {
  if (!rawText) return [];
  const trimmed = rawText.trim();
  // Codex uHDr.Y8 strict full-frame anchoring: only parse messages whose entire
  // payload consists of <send_user_message_question_reply>...</send_user_message_question_reply>
  // frame(s), never arbitrary substrings mentioned inside ordinary chat prose.
  if (!trimmed.startsWith(ASYNC_QUESTION_REPLY_OPEN) || !trimmed.endsWith(ASYNC_QUESTION_REPLY_CLOSE)) {
    return [];
  }

  const results: ParsedAsyncQuestionReply[] = [];
  let cursor = 0;
  while (cursor < trimmed.length) {
    while (cursor < trimmed.length && /\s/.test(trimmed[cursor])) cursor += 1;
    if (cursor >= trimmed.length) break;
    if (!trimmed.startsWith(ASYNC_QUESTION_REPLY_OPEN, cursor)) {
      return [];
    }
    const bodyStart = cursor + ASYNC_QUESTION_REPLY_OPEN.length;
    const closeIndex = trimmed.indexOf(ASYNC_QUESTION_REPLY_CLOSE, bodyStart);
    if (closeIndex < 0) return [];
    const body = trimmed.slice(bodyStart, closeIndex).trim();
    cursor = closeIndex + ASYNC_QUESTION_REPLY_CLOSE.length;
    try {
      const parsed: unknown = JSON.parse(body);
      const entries = Array.isArray(parsed)
        ? parsed
        : (parsed && typeof parsed === "object" ? [parsed] : null);
      if (!entries || entries.length === 0) return [];
      for (const entry of entries) {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
        const record = entry as Record<string, unknown>;
        const questionItemId = typeof record.questionItemId === "string" ? record.questionItemId.trim() : "";
        const answer = typeof record.answer === "string" ? record.answer : "";
        const question = typeof record.question === "string" ? record.question : "";
        if (questionItemId && answer.trim()) {
          results.push({ questionItemId, question, answer });
        }
      }
    } catch {
      return [];
    }
  }
  return results;
}

function collectMessageRawTexts(msg: ChatMessage): string[] {
  const texts: string[] = [];
  if (typeof msg.content === "string" && msg.content) texts.push(msg.content);
  const ext = msg as unknown as Record<string, unknown>;
  if (typeof ext.backendContent === "string" && ext.backendContent) texts.push(ext.backendContent);
  if (typeof ext.rawContent === "string" && ext.rawContent) texts.push(ext.rawContent);
  return texts;
}

function parseLegacyDisplayContent(
  content: string,
  questions: AsyncUserQuestion[],
  questionIds: string[],
): Record<string, string> {
  const matched: Record<string, string> = {};
  const trimmed = content.trim();
  if (!trimmed) return matched;
  const sections = trimmed.split(/\n{2,}/);
  for (const section of sections) {
    const nl = section.indexOf("\n");
    if (nl <= 0) continue;
    const title = section.slice(0, nl).trim();
    const answer = section.slice(nl + 1).trim();
    if (!title || !answer) continue;
    const idx = questions.findIndex((q, i) => q.title.trim() === title && !(questionIds[i] in matched));
    if (idx >= 0) matched[questionIds[idx]] = answer;
  }
  if (Object.keys(matched).length === 0 && questions.length === 1) {
    matched[questionIds[0]] = trimmed;
  }
  return matched;
}

export function resolveAsyncQuestionState(
  questions: AsyncUserQuestion[],
  itemId: string,
  visibleMessages: ChatMessage[],
  savedDraft?: UserInputQuestionDraft,
): AsyncQuestionResolutionState {
  const questionIds = questions.map((_, index) => buildAsyncQuestionItemId(itemId, index));
  const questionIdSet = new Set(questionIds);
  const answeredByQuestionId: Record<string, string> = {};
  const sendingQuestionIds = new Set<string>();

  for (const msg of visibleMessages) {
    if (msg.role !== "user") continue;
    // Failed replies never count as accepted or sending
    if (msg.deliveryStatus === "failed") continue;
    const isSending = msg.deliveryStatus === "sending";
    const isAccepted = msg.deliveryStatus === "sent" || msg.deliveryStatus === undefined;
    if (!isSending && !isAccepted) continue;

    const rawTexts = collectMessageRawTexts(msg);
    let foundStructuredFrame = false;
    for (const raw of rawTexts) {
      const parsedFrames = parseAsyncQuestionReplyFrames(raw);
      if (parsedFrames.length > 0) {
        foundStructuredFrame = true;
        for (const frame of parsedFrames) {
          if (!questionIdSet.has(frame.questionItemId)) continue;
          if (isSending) sendingQuestionIds.add(frame.questionItemId);
          else if (isAccepted) answeredByQuestionId[frame.questionItemId] = frame.answer;
        }
      }
    }

    if (!foundStructuredFrame && msg.asyncRequestId && msg.asyncRequestId === itemId) {
      const legacyMatches = parseLegacyDisplayContent(msg.content || "", questions, questionIds);
      const matchedIds = Object.keys(legacyMatches);
      if (matchedIds.length > 0) {
        for (const qId of matchedIds) {
          if (isSending) sendingQuestionIds.add(qId);
          else if (isAccepted) answeredByQuestionId[qId] = legacyMatches[qId];
        }
      } else if (questions.length === 1 && (msg.content || "").trim()) {
        if (isSending) sendingQuestionIds.add(questionIds[0]);
        else if (isAccepted) answeredByQuestionId[questionIds[0]] = (msg.content || "").trim();
      } else if (isSending) {
        for (const qId of questionIds) sendingQuestionIds.add(qId);
      }
    }
  }

  const skippedIds = (savedDraft as AsyncUserInputDraftWithSkips | undefined)?.skippedQuestionIds ?? [];
  const skippedByQuestionId: Record<string, boolean> = {};
  for (const qId of skippedIds) {
    if (questionIdSet.has(qId) && !(qId in answeredByQuestionId)) {
      skippedByQuestionId[qId] = true;
    }
  }

  const hasAnyAcceptedAnswer = questionIds.some((qId) => qId in answeredByQuestionId);
  const allQuestionsAnswered = questions.length > 0 && questionIds.every((qId) => qId in answeredByQuestionId);
  const allQuestionsSkipped = questions.length > 0 && questionIds.every((qId) => Boolean(skippedByQuestionId[qId]));
  const allQuestionsResolved = questions.length > 0 && questionIds.every(
    (qId) => qId in answeredByQuestionId || Boolean(skippedByQuestionId[qId]),
  );

  return {
    answeredByQuestionId,
    skippedByQuestionId,
    sendingQuestionIds,
    hasAnyAcceptedAnswer,
    allQuestionsAnswered,
    allQuestionsSkipped,
    allQuestionsResolved,
  };
}

export function hydrateQuestionDraftFromAnswer(
  question: AsyncUserQuestion,
  acceptedAnswer: string,
): UserInputQuestionDraft["answers"][string] {
  const matchedOption = question.options?.find((opt) => opt === acceptedAnswer);
  if (matchedOption !== undefined) {
    return { selectedOptionId: matchedOption, freeformText: "" };
  }
  return { selectedOptionId: null, freeformText: acceptedAnswer };
}
