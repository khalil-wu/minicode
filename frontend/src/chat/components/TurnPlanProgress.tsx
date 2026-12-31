import { Check, Circle, LoaderCircle } from "../../lib/icons";
import { useEffect, useId, useRef, useState } from "react";
import { hasActiveFocusTrap, isImeComposingEvent } from "../../hooks/useFocusTrap";
import { useAppStore } from "../../stores";
import { useI18n } from "../../i18n";
import type { TurnPlanStep } from "../../protocol/events";
import type { ChatMessage, PlanState } from "../../stores/types";
import "./turn-plan-progress.css";

interface TurnPlanProgressProps {
  wide?: boolean;
}

/**
 * MiniCode-shaped current-turn plan surface.
 *
 * The pill is intentionally owned by the canonical update_plan snapshot. It
 * never falls back to todos, subagents, background conversations, or generic
 * progress records. Child agents have their own transcript/detail surface.
 */
export function TurnPlanProgress({ wide = false }: TurnPlanProgressProps = {}) {
  const { t } = useI18n();
  const plan = useAppStore((state) => state.plan);
  const currentTurnId = useAppStore((state) => state.isStreaming && state.plan?.threadId === state.conversationId
    ? streamingTurnId(state.messages) : undefined);
  const isStreaming = useAppStore((state) => state.isStreaming);
  const conversationId = useAppStore((state) => state.conversationId);
  const [expanded, setExpanded] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const listId = useId();

  const livePlan = isStreaming && planBelongsToCurrentTurn(plan, conversationId, currentTurnId)
    ? plan
    : null;
  const steps = livePlan?.plan ?? [];
  const explanation = livePlan?.explanation?.trim() ?? "";
  const progress = steps.length > 0 ? planProgress(steps) : null;
  const visible = Boolean(progress);

  useEffect(() => {
    setExpanded(false);
  }, [visible, livePlan?.threadId, livePlan?.turnId]);

  useEffect(() => {
    if (!expanded) return;
    const closeOnOutside = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setExpanded(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || isImeComposingEvent(event) || hasActiveFocusTrap()) return;
      const root = rootRef.current;
      const target = event.target instanceof Element ? event.target : null;
      const active = document.activeElement instanceof Element ? document.activeElement : null;
      const inRoot = (el: Element | null) => Boolean(el && root?.contains(el));
      if (target && !inRoot(target) && target.closest(".mc-select-menu, [role='listbox'], [role='menu'], [role='dialog'], [role='alertdialog']")) return;
      const inExternalEditable = (el: Element | null) => Boolean(
        el && !inRoot(el)
        && el.closest(".monaco-editor, .ProseMirror, .xterm, [data-composer-input], input, textarea, select, [contenteditable='true']"),
      );
      if (!inRoot(target) && (inExternalEditable(target) || inExternalEditable(active))) return;
      const hadFocus = inRoot(active);
      event.preventDefault();
      event.stopPropagation();
      setExpanded(false);
      if (hadFocus && triggerRef.current?.isConnected) {
        queueMicrotask(() => triggerRef.current?.focus({ preventScroll: true }));
      }
    };
    document.addEventListener("pointerdown", closeOnOutside);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("pointerdown", closeOnOutside);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [expanded]);

  if (!visible) return null;

  const progressLabel = progress ? t("已完成 {completed} / {total} 项", { completed: progress.completed, total: progress.total }) : "";
  const ariaLabel = [
    progressLabel,
    progress?.activeStep,
  ].filter(Boolean).join(" · ");

  return (
    <div
      ref={rootRef}
      className="turn-plan-progress"
      data-status={progress?.status ?? "running"}
      style={{ maxWidth: wide ? "min(560px, calc(100% - 32px))" : "min(480px, calc(100% - 32px))" }}
    >
      <span className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {ariaLabel}
      </span>
      <button
        ref={triggerRef}
        type="button"
        className="turn-plan-pill"
        aria-label={ariaLabel}
        aria-controls={expanded ? listId : undefined}
        aria-expanded={expanded}
        onClick={() => setExpanded((current) => !current)}
      >
        <span className="turn-plan-pill-icon" aria-hidden="true">
          {progress?.status === "completed"
            ? <Check size={14} />
            : progress?.status === "running"
              ? <LoaderCircle size={14} className="turn-plan-spinner" />
              : <Circle size={14} />}
        </span>
        {progress && (
          <span className="turn-plan-pill-count">
            {progressLabel}
          </span>
        )}
        {progress?.activeStep && <span className="turn-plan-pill-current">{progress.activeStep}</span>}
      </button>
      {expanded && steps.length > 0 && (
        <div
          id={listId}
          className="turn-plan-popover"
          data-composer-overlay="true"
          role="dialog"
          aria-label={t("当前计划")}
        >
          {explanation && (
            <div className="turn-plan-popover-explanation">{explanation}</div>
          )}
          <div className="turn-plan-popover-list">
            {steps.map((step, index) => (
              <PlanStepRow
                key={`${index}-${step.step}`}
                step={step}
              />
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

function PlanStepRow({ step }: { step: TurnPlanStep }) {
  const status = step.status;
  const isActive = status === "in_progress";
  const Icon = status === "completed"
    ? Check
    : isActive
        ? LoaderCircle
        : Circle;
  return (
    <div
      className="turn-plan-step"
      data-status={status}
      data-active={isActive ? "true" : "false"}
    >
      <Icon
        size={16}
        aria-hidden="true"
        className={isActive ? "turn-plan-step-spinner" : undefined}
      />
      <span>{step.step}</span>
    </div>
  );
}

function streamingTurnId(messages: ChatMessage[]): string | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role === "assistant" && message.isStreaming && message.turnId?.trim()) {
      return message.turnId.trim();
    }
  }
  return undefined;
}

function planBelongsToCurrentTurn(
  plan: PlanState | null | undefined,
  conversationId: string | null,
  currentTurnId?: string,
): plan is PlanState {
  if (!plan || !conversationId || !currentTurnId) return false;
  return plan.threadId === conversationId && plan.turnId === currentTurnId;
}

function planProgress(steps: TurnPlanStep[]): {
  total: number;
  completed: number;
  activeStep?: string;
  status: "pending" | "running" | "completed";
} {
  const active = steps.findIndex((step) => step.status === "in_progress");
  const completed = steps.filter((step) => step.status === "completed").length;
  const allCompleted = completed === steps.length;
  return {
    total: steps.length,
    completed,
    activeStep: active >= 0 ? steps[active].step : undefined,
    status: allCompleted ? "completed" : active >= 0 ? "running" : "pending",
  };
}

export type { TurnPlanProgressProps };
