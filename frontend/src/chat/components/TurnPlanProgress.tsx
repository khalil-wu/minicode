import { Check, Circle, LoaderCircle } from "../../lib/icons";
import { useCallback, useEffect, useId, useRef, useState } from "react";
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
 * Codex todoPlan pill (`iZSZ`): a circular completion ring plus
 * "Step {stepNumber} / {stepCount}" that opens the step list in an
 * interactive hover/focus tooltip.
 *
 * The pill is intentionally owned by the canonical update_plan snapshot. It
 * never falls back to todos, subagents, background conversations, or generic
 * progress records. Child agents have their own transcript/detail surface.
 */
export function TurnPlanProgress({ wide = false }: TurnPlanProgressProps = {}) {
  const { t, formatMessage } = useI18n();
  const plan = useAppStore((state) => state.plan);
  const currentTurnId = useAppStore((state) => state.isStreaming && state.plan?.threadId === state.conversationId
    ? streamingTurnId(state.messages) : undefined);
  const isStreaming = useAppStore((state) => state.isStreaming);
  const conversationId = useAppStore((state) => state.conversationId);
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const closeTimerRef = useRef<number | null>(null);
  const listId = useId();

  const livePlan = isStreaming && planBelongsToCurrentTurn(plan, conversationId, currentTurnId)
    ? plan
    : null;
  const steps = livePlan?.plan ?? [];
  const explanation = livePlan?.explanation?.trim() ?? "";
  const progress = steps.length > 0 ? planProgress(steps) : null;
  const visible = Boolean(progress);

  const clearCloseTimer = useCallback(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const openTooltip = useCallback(() => {
    clearCloseTimer();
    setOpen(true);
  }, [clearCloseTimer]);

  const scheduleClose = useCallback(() => {
    clearCloseTimer();
    // Moving from the pill into the interactive tooltip crosses the gap; keep
    // it open briefly so the pointer can arrive (Codex tooltip is interactive).
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      setOpen(false);
    }, 150);
  }, [clearCloseTimer]);

  useEffect(() => () => clearCloseTimer(), [clearCloseTimer]);

  useEffect(() => {
    setOpen(false);
  }, [visible, livePlan?.threadId, livePlan?.turnId]);

  useEffect(() => {
    if (!open) return;
    const closeOnOutside = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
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
      setOpen(false);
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
  }, [open]);

  if (!visible || !progress) return null;

  const progressLabel = formatMessage(
    { id: "codex.todoPlan.pillProgress" },
    { stepNumber: progress.stepNumber, stepCount: progress.total },
  );
  const ariaLabel = [
    progressLabel,
    progress.activeStep,
  ].filter(Boolean).join(" · ");

  return (
    <div
      ref={rootRef}
      className="turn-plan-progress"
      data-status={progress.status}
      style={{ maxWidth: wide ? "min(560px, calc(100% - 32px))" : "min(480px, calc(100% - 32px))" }}
      onPointerEnter={openTooltip}
      onPointerLeave={scheduleClose}
    >
      <span className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {ariaLabel}
      </span>
      <button
        ref={triggerRef}
        type="button"
        className="turn-plan-pill"
        aria-label={progressLabel}
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        onClick={openTooltip}
        onFocus={openTooltip}
        onBlur={(event) => {
          if (!rootRef.current?.contains(event.relatedTarget as Node | null)) scheduleClose();
        }}
      >
        <span className="turn-plan-pill-icon" aria-hidden="true">
          <PlanProgressRing percent={progress.percent} />
        </span>
        <span className="turn-plan-pill-count">{progressLabel}</span>
      </button>
      {open && steps.length > 0 && (
        <div
          id={listId}
          className="turn-plan-popover"
          data-composer-overlay="true"
          role="tooltip"
          aria-label={t("当前计划")}
          onPointerEnter={openTooltip}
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

/** Codex `g.G` donut: a 16px circular ring filled by completed percent. */
function PlanProgressRing({ percent }: { percent: number }) {
  const radius = 6;
  const circumference = 2 * Math.PI * radius;
  const clamped = Math.max(0, Math.min(100, percent));
  return (
    <svg
      className="turn-plan-ring"
      viewBox="0 0 16 16"
      width="16"
      height="16"
      aria-hidden="true"
      data-percent={Math.round(clamped)}
    >
      <circle className="turn-plan-ring-track" cx="8" cy="8" r={radius} fill="none" strokeWidth="1.8" />
      <circle
        className="turn-plan-ring-fill"
        cx="8"
        cy="8"
        r={radius}
        fill="none"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeDasharray={circumference}
        strokeDashoffset={circumference * (1 - clamped / 100)}
        transform="rotate(-90 8 8)"
      />
    </svg>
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
  percent: number;
  stepNumber: number;
  activeStep?: string;
  status: "pending" | "running" | "completed";
} {
  const activeIndex = steps.findIndex((step) => step.status === "in_progress");
  const nextIncompleteIndex = steps.findIndex((step) => step.status !== "completed");
  const focusIndex = activeIndex >= 0 ? activeIndex : nextIncompleteIndex;
  const completed = steps.filter((step) => step.status === "completed").length;
  const allCompleted = completed === steps.length;
  return {
    total: steps.length,
    completed,
    percent: steps.length > 0 ? (completed / steps.length) * 100 : 0,
    // Codex: in-progress index + 1; otherwise the first incomplete step; when
    // everything is complete the pill shows Step N / N.
    stepNumber: focusIndex < 0 ? steps.length : focusIndex + 1,
    activeStep: activeIndex >= 0 ? steps[activeIndex].step : undefined,
    status: allCompleted ? "completed" : activeIndex >= 0 ? "running" : "pending",
  };
}

export type { TurnPlanProgressProps };
