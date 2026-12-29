import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { AsyncUserQuestion, ChatMessage, TextContentBlock, UserInputQuestionDraft } from "../../stores/types";
import { useAppStore } from "../../stores";
import { promptDraftKey } from "../../stores/prompt-drafts";
import { isImeComposingEvent } from "../../hooks/useFocusTrap";
import { sendChatMessage } from "../send-chat-message";
import { useI18n } from "../../i18n";
import { messageCollectionUpdate } from "../../lib/message-changes";
import { File, Folder, LoaderCircle, Mic, StopFill } from "../../lib/icons";
import { fsSearchFiles, isDesktop } from "../../desktop/runtime";
import { searchWorkspaceFiles } from "../../protocol/workspace";
import { dictationController } from "../../composer/dictation-controller";
import {
  ASYNC_QUESTION_REPLY_CLOSE,
  ASYNC_QUESTION_REPLY_OPEN,
  buildAsyncQuestionItemId,
  hydrateQuestionDraftFromAnswer,
  resolveAsyncQuestionState,
  type AsyncUserInputDraftWithSkips,
} from "../async-question-replies";
import "./AsyncUserMessage.css";

interface MentionCandidate {
  path: string;
  isDir?: boolean;
}

function detectAtMention(value: string, caret: number): { start: number; end: number; query: string } | null {
  const safeCaret = Math.max(0, Math.min(value.length, caret));
  const prefix = value.slice(0, safeCaret);
  const match = prefix.match(/(^|\s)@([^\s@]*)$/);
  if (!match) return null;
  const start = safeCaret - match[2].length - 1;
  return { start, end: safeCaret, query: match[2] };
}

const EMPTY_MESSAGES: ChatMessage[] = [];

const CHOICE_CONFIRM_DELAY_MS = 180;
const MAX_ASYNC_QUESTION_BYTES = 512;
const utf8Encoder = new TextEncoder();

export interface AsyncQuestionReplyEntry {
  questionItemId: string;
  question: string;
  answer: string;
}

function utf8ByteLength(value: string): number {
  return utf8Encoder.encode(value).length;
}

function truncateUtf8Bytes(value: string, maxBytes: number): string {
  if (utf8ByteLength(value) <= maxBytes) return value;
  let bytes = 0;
  let result = "";
  for (const ch of value) {
    const chBytes = utf8Encoder.encode(ch).length;
    if (bytes + chBytes > maxBytes) break;
    result += ch;
    bytes += chBytes;
  }
  return result;
}

/** Match Codex desktop/Rust async reply framing (`AnsweredQuestion`) while preserving per-question IDs. */
export function formatAsyncQuestionReply(replies: AsyncQuestionReplyEntry[]): string {
  const normalized = replies.map(item => ({
    answer: item.answer,
    question: truncateUtf8Bytes(item.question, MAX_ASYNC_QUESTION_BYTES).replace(/[\r\n]/g, " "),
    questionItemId: item.questionItemId,
  }));
  const hasInvalidId = normalized.some(
    item => !item.questionItemId || utf8ByteLength(item.questionItemId) > MAX_ASYNC_QUESTION_BYTES,
  );
  if (hasInvalidId) {
    return normalized.map(item => `> ${item.question}\n\n${item.answer}`).join("\n\n");
  }
  return `${ASYNC_QUESTION_REPLY_OPEN}\n${JSON.stringify(normalized)}\n${ASYNC_QUESTION_REPLY_CLOSE}`;
}

type QuestionAnswerEntry = UserInputQuestionDraft["answers"][string];

function defaultQuestionDraft(question: AsyncUserQuestion): QuestionAnswerEntry {
  return {
    selectedOptionId: question.options?.length ? "" : null,
    freeformText: "",
  };
}

function questionAnswerValue(draft: QuestionAnswerEntry): string {
  return (draft.selectedOptionId === null ? draft.freeformText : draft.selectedOptionId).trim();
}

function isOwningTurnStillStreaming(
  state: ReturnType<typeof useAppStore.getState>,
  conversationId: string,
  turnId?: string,
): boolean {
  const normalizedTurnId = turnId?.trim() || "";
  if (!normalizedTurnId) return false;
  const messages = state.getVisibleMessages(conversationId);
  // The open assistant is usually at the tail. A turn may own several messages.
  for (let index = messages.length - 1; index >= 0; index--) {
    const item = messages[index];
    if (item.role === "assistant" && item.turnId === normalizedTurnId && item.isStreaming) return true;
  }
  return false;
}

export function AsyncUserMessage({
  message,
  conversationId,
  turnId,
  readOnly,
  turnActive = true,
}: {
  message: TextContentBlock;
  conversationId: string;
  turnId?: string;
  readOnly: boolean;
  turnActive?: boolean;
}) {
  const { t, locale } = useI18n();
  const isEn = locale === "en-US";
  const questions = message.questions ?? [];
  const itemId = message.itemId ?? "";
  const draftRequest = {
    requestId: itemId,
    conversationId,
    inputOwner: { turnId, messageId: itemId },
  };
  const ownerKey = promptDraftKey(draftRequest);
  const savedDraft = useAppStore(state => state.promptDrafts[ownerKey]?.userInputDraft) as AsyncUserInputDraftWithSkips | undefined;
  const workingDirectory = useAppStore(state => state.workingDirectory);
  const canAnswer = useAppStore(state => turnActive && !readOnly && isOwningTurnStillStreaming(state, conversationId, turnId));
  const replyHistory = useAppStore(state => {
    const messages = state.conversationId === conversationId
      ? state.messages
      : state.conversationMessages[conversationId] ?? EMPTY_MESSAGES;
    // Only user rows can answer questions. Assistant deltas retain those rows
    // in their base snapshot. Admission, edits and delivery changes replace it.
    return messageCollectionUpdate(messages)?.base ?? messages;
  });

  const resolution = useMemo(
    () => resolveAsyncQuestionState(questions, itemId, replyHistory, savedDraft),
    [questions, itemId, replyHistory, savedDraft],
  );
  const questionIds = useMemo(
    () => questions.map((_, index) => buildAsyncQuestionItemId(itemId, index)),
    [questions, itemId],
  );

  const [submittingOwner, setSubmittingOwner] = useState<string | null>(null);
  const [advancingChoice, setAdvancingChoice] = useState<string | null>(null);
  const [mentionToken, setMentionToken] = useState<{ start: number; end: number; query: string } | null>(null);
  const [mentionItems, setMentionItems] = useState<MentionCandidate[]>([]);
  const [mentionActiveIdx, setMentionActiveIdx] = useState(0);
  const dictationSnapshot = useSyncExternalStore(dictationController.subscribe, dictationController.getSnapshot);
  const timerRef = useRef<number | null>(null);
  const freeformInputRef = useRef<HTMLTextAreaElement>(null);
  const mountedRef = useRef(true);
  const ownerKeyRef = useRef(ownerKey);
  const turnActiveRef = useRef(turnActive);
  const readOnlyRef = useRef(readOnly);
  const submittingOwnerRef = useRef<string | null>(null);

  ownerKeyRef.current = ownerKey;
  turnActiveRef.current = turnActive;
  readOnlyRef.current = readOnly;

  const activeIndex = Math.max(0, Math.min(Math.max(0, questions.length - 1), savedDraft?.questionIndex ?? 0));
  const activeQuestionId = questionIds[activeIndex] ?? "";
  const activeQuestionAnswered = Boolean(activeQuestionId && activeQuestionId in resolution.answeredByQuestionId);
  const activeQuestionSending = Boolean(activeQuestionId && resolution.sendingQuestionIds.has(activeQuestionId));
  const activeQuestionSkipped = Boolean(activeQuestionId && resolution.skippedByQuestionId[activeQuestionId]);

  const sending = submittingOwner === ownerKey || activeQuestionSending || resolution.sendingQuestionIds.size > 0;
  const busy = sending || advancingChoice !== null;
  // W10UX-12: Unlock answered controls while the owning turn is still active so users can edit and Send update.
  const activeControlsDisabled = readOnly || busy || !canAnswer;
  const dictationToken = `async-question:${ownerKey}:${activeQuestionId}`;
  const activeDictationTarget = dictationController.getTarget();
  const isDictatingThis = dictationSnapshot.phase !== "idle"
    && activeDictationTarget?.kind === "external"
    && activeDictationTarget.token === dictationToken;

  useEffect(() => {
    setMentionToken(null);
    setMentionItems([]);
    setMentionActiveIdx(0);
  }, [ownerKey, activeQuestionId]);

  useEffect(() => {
    if (!mentionToken || !workingDirectory.trim() || !canAnswer || readOnly) {
      setMentionItems([]);
      return;
    }
    let cancelled = false;
    const query = mentionToken.query;
    const run = async () => {
      try {
        const results = isDesktop()
          ? await fsSearchFiles(workingDirectory, query, 6, "all")
          : await searchWorkspaceFiles(workingDirectory, query, 6, "all");
        if (cancelled) return;
        const normalized: MentionCandidate[] = (results ?? [])
          .map((item) => {
            const path = "rel_path" in item ? String(item.rel_path || item.path || "") : String(item.path || "");
            const isDir = "is_dir" in item ? Boolean(item.is_dir) : Boolean((item as { isDir?: boolean }).isDir);
            return { path, isDir };
          })
          .filter((item) => Boolean(item.path));
        setMentionItems(normalized);
        setMentionActiveIdx(0);
      } catch {
        if (!cancelled) setMentionItems([]);
      }
    };
    const timer = window.setTimeout(() => { void run(); }, 60);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [mentionToken?.query, workingDirectory, canAnswer, readOnly]);

  const cancelPendingAdvance = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    setAdvancingChoice(null);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      cancelPendingAdvance();
    };
  }, [cancelPendingAdvance]);

  useEffect(() => {
    cancelPendingAdvance();
  }, [ownerKey, cancelPendingAdvance]);

  useEffect(() => {
    if (!canAnswer || activeQuestionAnswered || readOnly) {
      cancelPendingAdvance();
    }
  }, [canAnswer, activeQuestionAnswered, readOnly, cancelPendingAdvance]);

  const canContinueSubmission = useCallback((
    expectedOwnerKey = ownerKeyRef.current,
    targetQuestionIds?: string[],
    options?: { allowUpdates?: boolean },
  ) => {
    if (!mountedRef.current || ownerKeyRef.current !== expectedOwnerKey) return false;
    if (!turnActiveRef.current || readOnlyRef.current) return false;
    const state = useAppStore.getState();
    if (!isOwningTurnStillStreaming(state, conversationId, turnId)) return false;
    if (options?.allowUpdates) return true;
    const latestDraft = state.promptDrafts[expectedOwnerKey]?.userInputDraft;
    const latest = resolveAsyncQuestionState(questions, itemId, state.getVisibleMessages(conversationId), latestDraft);
    if (targetQuestionIds && targetQuestionIds.length > 0) {
      return targetQuestionIds.some(qId => !(qId in latest.answeredByQuestionId));
    }
    return !latest.allQuestionsAnswered;
  }, [conversationId, itemId, questions, turnId]);

  if (!questions.length) return <div className="async-user-message">{message.content}</div>;
  // ASYNC-01: Hide card when every question was explicitly skipped (no accepted answer).
  if (resolution.allQuestionsSkipped && !resolution.hasAnyAcceptedAnswer) return null;

  const questionDrafts = questions.map((question, index) => {
    const qId = questionIds[index];
    const saved = savedDraft?.answers[qId];
    if (saved) return saved;
    // ASYNC-03: Cold-hydrate per-question answer from accepted history frames without clobbering local unsent drafts.
    const accepted = resolution.answeredByQuestionId[qId];
    if (accepted !== undefined) return hydrateQuestionDraftFromAnswer(question, accepted);
    return defaultQuestionDraft(question);
  });

  const activeQuestion = questions[activeIndex];
  const currentDraft = questionDrafts[activeIndex];
  const hasOptions = Boolean(activeQuestion.options && activeQuestion.options.length > 0);
  const isLastQuestion = activeIndex === questions.length - 1;
  const hasLaterUnresolvedQuestion = questions.some((_, index) => {
    if (index <= activeIndex) return false;
    const qId = questionIds[index];
    return !(qId in resolution.answeredByQuestionId) && !resolution.skippedByQuestionId[qId];
  });
  const isFinalSubmitStep = !hasLaterUnresolvedQuestion;
  const currentAnswer = questionAnswerValue(currentDraft);
  const acceptedActiveAnswer = activeQuestionAnswered
    ? (resolution.answeredByQuestionId[activeQuestionId] ?? "").trim()
    : "";
  const activeQuestionDirty = canAnswer
    && activeQuestionAnswered
    && currentAnswer.length > 0
    && currentAnswer !== acceptedActiveAnswer;

  const unansweredIndices = questions
    .map((_, idx) => idx)
    .filter(idx => !(questionIds[idx] in resolution.answeredByQuestionId) && !resolution.skippedByQuestionId[questionIds[idx]]);
  const hasPendingUnansweredWithValue = unansweredIndices.some(idx => questionAnswerValue(questionDrafts[idx]).length > 0);

  const saveDraft = (
    nextQuestionIndex: number,
    nextAnswers: UserInputQuestionDraft["answers"],
    nextSkippedQuestionIds?: string[],
  ) => {
    const resolvedSkips = nextSkippedQuestionIds ?? savedDraft?.skippedQuestionIds;
    const nextDraft: AsyncUserInputDraftWithSkips = {
      questionIndex: nextQuestionIndex,
      answers: nextAnswers,
      ...(resolvedSkips && resolvedSkips.length > 0 ? { skippedQuestionIds: resolvedSkips } : {}),
    };
    useAppStore.getState().updatePromptDraft(draftRequest, {
      userInputDraft: nextDraft,
    });
  };

  const updateCurrentQuestion = (patch: Partial<QuestionAnswerEntry>) => {
    const nextAnswers: UserInputQuestionDraft["answers"] = {
      ...savedDraft?.answers,
      [activeQuestionId]: { ...currentDraft, ...patch },
    };
    const nextSkips = savedDraft?.skippedQuestionIds?.filter(id => id !== activeQuestionId);
    saveDraft(activeIndex, nextAnswers, nextSkips);
    return nextAnswers;
  };

  const goToQuestion = (nextIndex: number) => {
    cancelPendingAdvance();
    const clampedIndex = Math.max(0, Math.min(questions.length - 1, nextIndex));
    saveDraft(clampedIndex, savedDraft?.answers ?? {});
  };

  const findNextUnresolvedIndex = (fromIndex: number, skippedSet: Set<string>): number => {
    for (let i = fromIndex + 1; i < questions.length; i += 1) {
      const qId = questionIds[i];
      if (!(qId in resolution.answeredByQuestionId) && !skippedSet.has(qId)) return i;
    }
    for (let i = 0; i < fromIndex; i += 1) {
      const qId = questionIds[i];
      if (!(qId in resolution.answeredByQuestionId) && !skippedSet.has(qId)) return i;
    }
    return -1;
  };

  const skipCurrentQuestion = () => {
    if (activeControlsDisabled || activeQuestionSkipped) return;
    cancelPendingAdvance();
    const existingSkips = new Set(savedDraft?.skippedQuestionIds ?? []);
    existingSkips.add(activeQuestionId);
    const nextSkips = Array.from(existingSkips);
    const nextIdx = findNextUnresolvedIndex(activeIndex, existingSkips);
    saveDraft(nextIdx >= 0 ? nextIdx : activeIndex, savedDraft?.answers ?? {}, nextSkips);
  };

  const submitAnswers = async (
    answersToSubmit: UserInputQuestionDraft["answers"],
    capturedOwnerKey = ownerKey,
    options?: { updateQuestionIds?: string[] },
  ) => {
    const updateIdSet = new Set(options?.updateQuestionIds ?? []);
    const state = useAppStore.getState();
    const latestDraft = state.promptDrafts[capturedOwnerKey]?.userInputDraft as AsyncUserInputDraftWithSkips | undefined;
    const latestResolution = resolveAsyncQuestionState(
      questions,
      itemId,
      state.getVisibleMessages(conversationId),
      latestDraft,
    );
    const answeredEntries = questions.flatMap((question, index) => {
      const qId = questionIds[index];
      const isExplicitUpdate = updateIdSet.has(qId);
      // ASYNC-01 / ASYNC-02: Never re-submit already-accepted or skipped questions unless explicitly sending an updated answer.
      if (!isExplicitUpdate && (qId in latestResolution.answeredByQuestionId || latestResolution.skippedByQuestionId[qId])) return [];
      const entry = answersToSubmit[qId] ?? questionDrafts[index] ?? defaultQuestionDraft(question);
      const answer = questionAnswerValue(entry);
      if (isExplicitUpdate && answer === (latestResolution.answeredByQuestionId[qId] ?? "").trim()) return [];
      return answer ? [{
        questionItemId: qId,
        question: question.title,
        answer,
      }] : [];
    });
    if (!answeredEntries.length) return;
    const targetIds = answeredEntries.map(entry => entry.questionItemId);
    const anyTargetSending = targetIds.some(qId => latestResolution.sendingQuestionIds.has(qId));
    const allowUpdates = updateIdSet.size > 0;
    if (!canContinueSubmission(capturedOwnerKey, targetIds, { allowUpdates }) || submittingOwnerRef.current !== null || anyTargetSending) return;

    const displayContent = answeredEntries.map(entry => `${entry.question}\n${entry.answer}`).join("\n\n");
    const backendContent = formatAsyncQuestionReply(answeredEntries);

    submittingOwnerRef.current = capturedOwnerKey;
    setSubmittingOwner(capturedOwnerKey);
    try {
      await sendChatMessage({
        conversationId,
        displayContent,
        backendContent,
        asyncRequestId: itemId,
        allowWhileStreaming: true,
        busyBehavior: "steer",
        expectedTurnId: turnId ?? null,
        awaitAdmission: true,
        active: () => canContinueSubmission(capturedOwnerKey, targetIds, { allowUpdates }),
      });
    } finally {
      if (submittingOwnerRef.current === capturedOwnerKey) submittingOwnerRef.current = null;
      setSubmittingOwner(current => current === capturedOwnerKey ? null : current);
    }
  };

  const advanceOrSubmit = (
    answersMap: UserInputQuestionDraft["answers"] = savedDraft?.answers ?? {},
    capturedIndex = activeIndex,
    capturedOwnerKey = ownerKey,
  ) => {
    if (!canContinueSubmission(capturedOwnerKey)) return;
    const skippedSet = new Set(savedDraft?.skippedQuestionIds ?? []);
    // Find next remaining unanswered/unskipped question after capturedIndex
    let nextUnresolved = -1;
    for (let i = capturedIndex + 1; i < questions.length; i += 1) {
      const qId = questionIds[i];
      if (!(qId in resolution.answeredByQuestionId) && !skippedSet.has(qId)) {
        nextUnresolved = i;
        break;
      }
    }
    if (nextUnresolved >= 0) {
      saveDraft(nextUnresolved, answersMap);
      return;
    }
    void submitAnswers(answersMap, capturedOwnerKey);
  };

  const selectOption = (option: string) => {
    if (timerRef.current !== null || activeControlsDisabled) return;
    const nextAnswers = updateCurrentQuestion({ selectedOptionId: option });
    // When editing an already-answered question, keep explicit Send update confirmation instead of auto-advancing.
    if (activeQuestionAnswered) return;
    const capturedOwnerKey = ownerKey;
    const capturedIndex = activeIndex;
    setAdvancingChoice(option);
    // Keep the clicked option highlighted for 180 ms before advancing or sending.
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      setAdvancingChoice(null);
      const latestAnswers = useAppStore.getState().promptDrafts[capturedOwnerKey]?.userInputDraft?.answers ?? nextAnswers;
      advanceOrSubmit(latestAnswers, capturedIndex, capturedOwnerKey);
    }, CHOICE_CONFIRM_DELAY_MS);
  };

  const selectOther = () => {
    if (activeControlsDisabled) return;
    cancelPendingAdvance();
    updateCurrentQuestion({ selectedOptionId: null });
    queueMicrotask(() => {
      freeformInputRef.current?.focus({ preventScroll: true });
    });
  };

  const insertMentionCandidate = (candidate: MentionCandidate) => {
    if (!mentionToken) return;
    const currentText = currentDraft.freeformText;
    const inserted = `@${candidate.path} `;
    const nextText = `${currentText.slice(0, mentionToken.start)}${inserted}${currentText.slice(mentionToken.end)}`;
    updateCurrentQuestion({ selectedOptionId: null, freeformText: nextText });
    setMentionToken(null);
    setMentionItems([]);
    setMentionActiveIdx(0);
    const nextCaret = mentionToken.start + inserted.length;
    queueMicrotask(() => {
      const el = freeformInputRef.current;
      if (el) {
        el.focus({ preventScroll: true });
        el.setSelectionRange?.(nextCaret, nextCaret);
      }
    });
  };

  const toggleDictation = () => {
    if (!canAnswer || readOnly) return;
    if (isDictatingThis) {
      if (dictationSnapshot.phase === "recording") dictationController.stop();
      else dictationController.stop("cancelled");
      return;
    }
    const targetQuestionId = activeQuestionId;
    const targetDraftRequest = draftRequest;
    const targetIndex = activeIndex;
    void dictationController.start({
      kind: "external",
      token: dictationToken,
      insert: async (text: string) => {
        if (!mountedRef.current || !turnActiveRef.current || readOnlyRef.current) return false;
        const latestDraft = useAppStore.getState().promptDrafts[ownerKeyRef.current]?.userInputDraft as AsyncUserInputDraftWithSkips | undefined;
        const existingEntry = latestDraft?.answers[targetQuestionId];
        const prevText = existingEntry?.freeformText ?? "";
        const separator = prevText && !prevText.endsWith(" ") && !prevText.endsWith("\n") ? " " : "";
        const nextAnswers: UserInputQuestionDraft["answers"] = {
          ...latestDraft?.answers,
          [targetQuestionId]: { selectedOptionId: null, freeformText: `${prevText}${separator}${text}` },
        };
        const nextSkips = latestDraft?.skippedQuestionIds?.filter((id) => id !== targetQuestionId);
        useAppStore.getState().updatePromptDraft(targetDraftRequest, {
          userInputDraft: {
            questionIndex: latestDraft?.questionIndex ?? targetIndex,
            answers: nextAnswers,
            ...(nextSkips && nextSkips.length > 0 ? { skippedQuestionIds: nextSkips } : {}),
          },
        });
        return true;
      },
    });
  };

  const handleConfirmStep = () => {
    if (activeControlsDisabled) return;
    if (activeQuestionAnswered) {
      if (!activeQuestionDirty) return;
      void submitAnswers(savedDraft?.answers ?? {}, ownerKey, { updateQuestionIds: [activeQuestionId] });
      return;
    }
    if (isFinalSubmitStep) {
      if (!hasPendingUnansweredWithValue) return;
      void submitAnswers(savedDraft?.answers ?? {}, ownerKey);
      return;
    }
    if (!currentAnswer) return;
    advanceOrSubmit(savedDraft?.answers ?? {}, activeIndex, ownerKey);
  };

  return (
    <form
      className="async-user-message"
      onSubmit={(event) => {
        event.preventDefault();
        handleConfirmStep();
      }}
    >
      <div className="async-user-header">
        <div className="async-user-title">{activeQuestion.title}</div>
        {questions.length > 1 && (
          <div className="async-user-navigation">
            <button
              type="button"
              aria-label={t("上一题")}
              title={t("上一题")}
              disabled={busy || activeIndex === 0}
              onClick={() => goToQuestion(activeIndex - 1)}
            >
              ‹
            </button>
            <span className="async-user-progress">
              {t("第 {v0} 题，共 {v1} 题", { v0: activeIndex + 1, v1: questions.length })}
            </span>
            <button
              type="button"
              aria-label={t("下一题")}
              title={t("下一题")}
              disabled={busy || isLastQuestion}
              onClick={() => goToQuestion(activeIndex + 1)}
            >
              ›
            </button>
          </div>
        )}
      </div>
      <fieldset disabled={readOnly || sending || !canAnswer}>
        {activeQuestionSkipped && !activeQuestionAnswered && (
          <div className="async-user-skipped-badge" role="status">{t("已跳过")}</div>
        )}
        {!canAnswer && !activeQuestionAnswered && !activeQuestionSkipped && (
          <div className="async-user-skipped-badge" role="status">{isEn ? "Unanswered" : "未回答"}</div>
        )}
        {hasOptions && (
          <div className="async-user-options" role="radiogroup" aria-label={activeQuestion.title}>
            {activeQuestion.options?.map((option, optionIndex) => {
              const checked = currentDraft.selectedOptionId === option;
              const advancing = advancingChoice === option;
              return (
                <button
                  key={optionIndex}
                  type="button"
                  role="radio"
                  aria-checked={checked}
                  data-advancing={advancing || undefined}
                  disabled={activeControlsDisabled}
                  className="async-user-option"
                  onClick={() => selectOption(option)}
                >
                  <span className="async-user-option-indicator" aria-hidden="true" />
                  <span>{option}</span>
                </button>
              );
            })}
            <button
              type="button"
              role="radio"
              aria-checked={currentDraft.selectedOptionId === null}
              disabled={activeControlsDisabled}
              className="async-user-option"
              onClick={selectOther}
            >
              <span className="async-user-option-indicator" aria-hidden="true" />
              <span>{t("其他")}</span>
            </button>
          </div>
        )}
        {currentDraft.selectedOptionId === null && (
          <div className="async-user-freeform-wrap">
            <div className="async-user-freeform-row">
              <textarea
                ref={freeformInputRef}
                aria-label={activeQuestion.title}
                value={currentDraft.freeformText}
                rows={2}
                disabled={readOnly || sending || !canAnswer}
                onChange={(event) => {
                  const nextValue = event.target.value;
                  updateCurrentQuestion({ selectedOptionId: null, freeformText: nextValue });
                  const caret = event.target.selectionStart ?? nextValue.length;
                  setMentionToken(detectAtMention(nextValue, caret));
                }}
                onKeyDown={(event) => {
                  if (isImeComposingEvent(event) || event.defaultPrevented) return;
                  if (mentionToken && mentionItems.length > 0) {
                    if (event.key === "ArrowDown") {
                      event.preventDefault();
                      setMentionActiveIdx((idx) => (idx + 1) % mentionItems.length);
                      return;
                    }
                    if (event.key === "ArrowUp") {
                      event.preventDefault();
                      setMentionActiveIdx((idx) => (idx - 1 + mentionItems.length) % mentionItems.length);
                      return;
                    }
                    if (event.key === "Enter" || event.key === "Tab") {
                      event.preventDefault();
                      insertMentionCandidate(mentionItems[mentionActiveIdx] ?? mentionItems[0]);
                      return;
                    }
                    if (event.key === "Escape") {
                      event.preventDefault();
                      setMentionToken(null);
                      setMentionItems([]);
                      return;
                    }
                  }
                  if (event.key === "Enter" && !event.shiftKey) {
                    event.preventDefault();
                    handleConfirmStep();
                  }
                }}
              />
              {canAnswer && !readOnly && (
                <button
                  type="button"
                  className="async-user-dictation-btn"
                  data-testid="async-user-dictation-btn"
                  data-recording={isDictatingThis && dictationSnapshot.phase === "recording" ? "true" : undefined}
                  aria-label={
                    isDictatingThis && dictationSnapshot.phase === "recording"
                      ? (isEn ? "Stop dictation" : "停止听写")
                      : (isEn ? "Dictate answer" : "语音听写")
                  }
                  title={
                    isDictatingThis && dictationSnapshot.phase === "recording"
                      ? (isEn ? "Stop dictation" : "停止听写")
                      : (isEn ? "Dictate answer" : "语音听写")
                  }
                  disabled={sending || (!isDictatingThis && dictationSnapshot.phase !== "idle")}
                  onClick={toggleDictation}
                >
                  {isDictatingThis && dictationSnapshot.phase === "recording" ? (
                    <StopFill size={13} aria-hidden="true" />
                  ) : isDictatingThis && (dictationSnapshot.phase === "checking" || dictationSnapshot.phase === "transcribing") ? (
                    <LoaderCircle size={13} className="animate-spin" aria-hidden="true" />
                  ) : (
                    <Mic size={14} aria-hidden="true" />
                  )}
                </button>
              )}
            </div>
            {mentionToken && mentionItems.length > 0 && (
              <div
                className="async-user-mention-menu"
                data-testid="async-user-mention-menu"
                role="listbox"
                aria-label={isEn ? "Mention workspace file" : "提及工作区文件"}
              >
                {mentionItems.map((item, idx) => (
                  <button
                    key={item.path}
                    type="button"
                    role="option"
                    aria-selected={idx === mentionActiveIdx}
                    className="async-user-mention-option"
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => insertMentionCandidate(item)}
                  >
                    {item.isDir ? <Folder size={13} aria-hidden="true" /> : <File size={13} aria-hidden="true" />}
                    <span>{item.path}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
      </fieldset>
      {!readOnly && (canAnswer || resolution.hasAnyAcceptedAnswer) && (
        <div className="async-user-actions">
          {!activeQuestionAnswered && canAnswer && (
            <button
              type="button"
              className="async-user-skip"
              disabled={activeControlsDisabled || activeQuestionSkipped}
              onClick={skipCurrentQuestion}
            >
              {t("跳过")}
            </button>
          )}
          <button
            type="submit"
            className="async-user-submit"
            disabled={
              activeQuestionAnswered
                ? (!activeQuestionDirty || busy || !canAnswer)
                : (busy || !canAnswer || (isFinalSubmitStep ? !hasPendingUnansweredWithValue : !currentAnswer))
            }
          >
            {activeQuestionAnswered
              ? (activeQuestionDirty
                ? (sending ? t("发送中…") : (isEn ? "Send update" : "发送更新"))
                : t("已回答"))
              : sending
                ? t("发送中…")
                : isFinalSubmitStep
                  ? t("发送回答")
                  : t("下一步")}
          </button>
        </div>
      )}
    </form>
  );
}
