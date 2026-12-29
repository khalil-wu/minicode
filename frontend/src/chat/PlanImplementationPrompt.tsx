import { useState } from "react";
import { useI18n } from "../i18n";
import { proposedPlanParts } from "../lib/proposed-plan";
import { pushToast } from "../overlays/ToastContainer";
import { useAppStore } from "../stores";
import { promptDraftKey } from "../stores/prompt-drafts";
import type { AgentMode, ChatMessage, UserInputQuestionDraft } from "../stores/types";
import { sendChatMessage } from "./send-chat-message";
import { RequestInputPanel } from "./RequestInputPanel";

export const PLAN_IMPLEMENTATION_PREFIX = "PLEASE IMPLEMENT THIS PLAN:";
export const PLAN_IMPLEMENTATION_SHORT_PHRASE = "Please implement the plan.";

/** Codex ycOY.yd: recognize both the short phrase and prefixed implementation prompts. */
export function isPlanImplementationMessage(text: string | null | undefined): boolean {
  const trimmed = String(text || "").trim();
  return trimmed === PLAN_IMPLEMENTATION_SHORT_PHRASE
    || trimmed.startsWith(PLAN_IMPLEMENTATION_PREFIX);
}

export function pendingPlanImplementation(messages: ChatMessage[], mode: AgentMode, streaming: boolean) {
  if (mode !== "plan" || streaming) return null;
  const message = messages.filter(item => item.role === "user" || item.role === "assistant").at(-1);
  if (!message || message.role !== "assistant" || message.isStreaming || message.isThinkingStreaming
    || message.terminalStatus !== "completed") return null;
  const parts = proposedPlanParts(message.content);
  return parts?.complete ? { messageId: message.id, turnId: message.turnId, plan: parts.plan } : null;
}

export function PlanImplementationPrompt({ owner, plan }: { owner: string; plan: NonNullable<ReturnType<typeof pendingPlanImplementation>> }) {
  const { t, formatMessage } = useI18n();
  const request = { conversationId: owner, requestId: `implement-plan:${plan.turnId || plan.messageId}` };
  const saved = useAppStore(state => state.promptDrafts[promptDraftKey(request)]);
  const [responding, setResponding] = useState(false);
  const [error, setError] = useState("");
  if (saved?.planImplementationSettled) return null;
  const settle = () => useAppStore.getState().updatePromptDraft(request, { planImplementationSettled: true });
  const answer = async (answers: UserInputQuestionDraft["answers"]) => {
    const choice = answers.implementation;
    const implement = choice?.selectedOptionId === "implement-plan";
    const feedback = choice?.freeformText.trim();
    if (!implement && !feedback) { settle(); return; }
    const before = useAppStore.getState();
    const ownerMode = owner === before.conversationId ? before.agentMode : before.conversationWorkbenchStates[owner]?.agentMode;
    const modeCommandId = before.latestAgentModeCommandIds[owner];
    setResponding(true);
    setError("");
    try {
      // The implementation request uses this exact prefix and the plan once.
      const content = implement ? `${PLAN_IMPLEMENTATION_PREFIX}\n${plan.plan}` : feedback!;
      const accepted = await sendChatMessage({ conversationId: owner, agentMode: implement ? "build" : "plan",
        displayContent: content, backendContent: content, quotedMessage: null, awaitAdmission: true });
      if (!accepted) {
        setError(formatMessage({ id: "implementPlanRequest.submitError" }));
        return;
      }
      settle();
      const current = useAppStore.getState();
      const currentMode = owner === current.conversationId ? current.agentMode : current.conversationWorkbenchStates[owner]?.agentMode;
      if (implement && currentMode === ownerMode && current.latestAgentModeCommandIds[owner] === modeCommandId) {
        const switched = await current.setAgentMode("build", owner);
        if (!switched) {
          pushToast(t("planImplementation.modeSwitchFailed"), "warning");
        }
      }
    } catch (reason) {
      const message = reason instanceof Error && reason.message ? reason.message : formatMessage({ id: "implementPlanRequest.submitError" });
      setError(message);
      pushToast(message, "error");
    } finally {
      setResponding(false);
    }
  };
  const dismiss = async () => {
    setResponding(true);
    setError("");
    try {
      const switched = await useAppStore.getState().setAgentMode("build", owner);
      if (switched) {
        settle();
      } else {
        const message = formatMessage({ id: "implementPlanRequest.dismissError" });
        setError(message);
        pushToast(message, "error");
      }
    } catch (reason) {
      const message = reason instanceof Error && reason.message ? reason.message : formatMessage({ id: "implementPlanRequest.dismissError" });
      setError(message);
      pushToast(message, "error");
    } finally {
      setResponding(false);
    }
  };
  return <RequestInputPanel questions={[{ id: "implementation", question: formatMessage({ id: "implementPlanRequest.prompt" }), isOther: true,
    otherPlaceholder: formatMessage({ id: "implementPlanRequest.revise" }),
    options: [{ id: "implement-plan", label: formatMessage({ id: "implementPlanRequest.option.implement" }) }] }]}
    initialDraft={saved?.userInputDraft} responding={responding} error={error}
    onDraftChange={userInputDraft => useAppStore.getState().updatePromptDraft(request, { userInputDraft })}
    onSubmit={answers => void answer(answers)} onCancel={() => void dismiss()} />;
}
