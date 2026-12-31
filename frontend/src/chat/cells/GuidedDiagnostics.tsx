import { useEffect, useId, useMemo, useState } from "react";
import { ChevronDown, ChevronRight, Stethoscope } from "../../lib/icons";
import { ChatBubbleTextIcon, ClipboardIcon } from "../../lib/codex-source-icons";
import { openFeedbackDiagnosticsModal } from "../../lib/feedback-diagnostics-navigation";
import { desktop } from "../../desktop/runtime";
import { copyText } from "../../lib/clipboard";
import { useI18n } from "../../i18n";
import { useAppStore } from "../../stores";
import { capabilityFeatureEnabled } from "../../protocol/capabilities";
import type { StructuredTurnError } from "../turn-error-registry";
import {
  buildGuidedDiagnosis,
  buildGuidedDiagnosticHandoff,
  guidedEvidenceSignal,
  guidedFailureContextFromTurnError,
  guidedStatusMessage,
  guidedSupportItems,
  type GuidedDiagnosis,
} from "../guided-diagnostics";
import "./guided-diagnostics.css";

export interface GuidedDiagnosticsProps {
  /** Error content shown to the user (Codex `errorMessage`). */
  errorMessage: string;
  /** App-provided error details combined with the visible error for classification. */
  additionalDetails?: string;
  conversationId?: string;
  turnId?: string;
  messageId?: string;
  occurredAtMs?: number;
  turnError?: StructuredTurnError | null;
}

/**
 * Codex guided diagnostics entry + result panel (`WGkK.GuidedDiagnosticsContent`).
 *
 * Only expanding the panel requests the public status summary. The error,
 * account context and time stay local.
 */
export function GuidedDiagnostics({
  errorMessage,
  additionalDetails = "",
  conversationId,
  turnId,
  messageId,
  occurredAtMs,
  turnError,
}: GuidedDiagnosticsProps) {
  const { formatMessage } = useI18n();
  const runtimeCapabilities = useAppStore((state) => state.runtimeCapabilities);
  const [expanded, setExpanded] = useState(false);
  const [technicalExpanded, setTechnicalExpanded] = useState(false);
  const panelId = useId();
  const detailsId = useId();
  const privacyId = useId();
  const feedbackHintId = useId();

  const trimmedMessage = errorMessage.trim();
  const enabled = capabilityFeatureEnabled(runtimeCapabilities, "guided_diagnostics", true);

  const request = useMemo(() => {
    if (!enabled || !expanded || !trimmedMessage) return null;
    const state = useAppStore.getState();
    const permission = state.runtimeCapabilities?.permission;
    const failureContext = guidedFailureContextFromTurnError({
      turnError,
      requestedModel: state.currentModel,
      sandboxMode: permission?.sandbox_mode,
      approvalMode: permission?.approval_policy,
    });
    const occurredAt = occurredAtMs == null ? null : new Date(occurredAtMs);
    return {
      readStatus: desktop()?.readGuidedDiagnosticsStatus,
      errorMessage: trimmedMessage,
      additionalDetails,
      failureContext,
      context: {
        conversationId: conversationId ?? null,
        messageId: messageId ?? null,
        occurredAt: occurredAt && Number.isFinite(occurredAt.getTime()) ? occurredAt : null,
        requestId: null,
        surface: "codex" as const,
        turnId: turnId ?? null,
      },
    };
  }, [enabled, expanded, trimmedMessage, additionalDetails, turnError, conversationId, turnId, messageId, occurredAtMs]);

  const [result, setResult] = useState<{ request: typeof request; diagnosis: GuidedDiagnosis } | null>(null);
  useEffect(() => {
    if (!request) return;
    let current = true;
    void buildGuidedDiagnosis(request).then((diagnosis) => {
      if (current) setResult({ request, diagnosis });
    });
    return () => { current = false; };
  }, [request]);
  const diagnosis = result?.request === request ? result.diagnosis : null;
  const status = diagnosis && guidedStatusMessage(diagnosis.statusSignal, "result");

  if (!trimmedMessage || !enabled) return null;

  const handleCopy = () => {
    if (!diagnosis) return;
    const handoff = buildGuidedDiagnosticHandoff(diagnosis, (descriptor, values) => formatMessage(descriptor, values));
    const copyLabel = formatMessage({ id: "localConversation.guidedDiagnostics.result.copyHandoff" });
    void copyText(handoff, copyLabel, formatMessage({ id: "guidedDiagnostics.copySuccess" }));
  };

  return (
    <div className="guided-diagnostics" data-guided-diagnostics="true">
      <button
        type="button"
        className="guided-diagnostics-toggle"
        aria-expanded={expanded}
        aria-controls={expanded ? panelId : undefined}
        onClick={() => {
          setExpanded((value) => !value);
          if (expanded) setTechnicalExpanded(false);
        }}
      >
        {expanded
          ? formatMessage({ id: "localConversation.guidedDiagnostics.inline.hideDiagnostics" })
          : formatMessage({ id: "localConversation.guidedDiagnostics.inline.viewDiagnostics" })}
      </button>
      {request && !diagnosis && (
        <div id={panelId} role="status">{formatMessage({ id: "localConversation.guidedDiagnostics.inline.running" })}</div>
      )}
      {diagnosis && status && (
        <section id={panelId} className="guided-diagnostics-result" data-testid="guided-diagnostics-panel">
          <div className="guided-diagnostics-summary">
            <div className="guided-diagnostics-category">
              <Stethoscope size={16} aria-hidden="true" />
              <span>{formatMessage({ id: "localConversation.guidedDiagnostics.category" }, { category: diagnosis.category })}</span>
            </div>
            <p className="guided-diagnostics-summary-text">
              {formatMessage({ id: "localConversation.guidedDiagnostics.summary" }, { category: diagnosis.category })}
            </p>
          </div>

          <dl className="guided-diagnostics-facts">
            <div className="guided-diagnostics-fact">
              <dt>{formatMessage({ id: "localConversation.guidedDiagnostics.result.nextStep" })}</dt>
              <dd>{formatMessage({ id: "localConversation.guidedDiagnostics.recommendedStep" }, { category: diagnosis.category })}</dd>
            </div>
            <div className="guided-diagnostics-fact">
              <dt>{formatMessage({ id: "localConversation.guidedDiagnostics.result.status" })}</dt>
              <dd>{formatMessage(status, status.values)}</dd>
            </div>
          </dl>

          <button
            type="button"
            className="guided-diagnostics-technical-toggle"
            aria-controls={detailsId}
            aria-expanded={technicalExpanded}
            onClick={() => setTechnicalExpanded((value) => !value)}
          >
            {technicalExpanded ? <ChevronDown size={16} aria-hidden="true" /> : <ChevronRight size={16} aria-hidden="true" />}
            <span>{formatMessage({ id: "guidedDiagnostics.technicalDetails" })}</span>
          </button>

          <div id={detailsId} className="guided-diagnostics-technical" hidden={!technicalExpanded}>
            <dl className="guided-diagnostics-facts">
              {diagnosis.context.occurredAt && (
                <div className="guided-diagnostics-fact">
                  <dt>{formatMessage({ id: "localConversation.guidedDiagnostics.result.occurredAtUtc" })}</dt>
                  <dd>{diagnosis.context.occurredAt.toISOString()}</dd>
                </div>
              )}
              {diagnosis.context.conversationId && (
                <div className="guided-diagnostics-fact">
                  <dt>{formatMessage({ id: "localConversation.guidedDiagnostics.result.threadId" })}</dt>
                  <dd>{diagnosis.context.conversationId}</dd>
                </div>
              )}
              {diagnosis.context.surface === "codex" && diagnosis.context.turnId && (
                <div className="guided-diagnostics-fact">
                  <dt>{formatMessage({ id: "localConversation.guidedDiagnostics.result.turnId" })}</dt>
                  <dd>{diagnosis.context.turnId}</dd>
                </div>
              )}
              <div className="guided-diagnostics-fact">
                <dt>{formatMessage({ id: "localConversation.guidedDiagnostics.result.evidence" })}</dt>
                <dd>
                  {formatMessage(
                    { id: "localConversation.guidedDiagnostics.evidence" },
                    {
                      errorMessage: diagnosis.sanitizedEvidence,
                      signal: guidedEvidenceSignal(diagnosis),
                    },
                  )}
                </dd>
              </div>
              <div className="guided-diagnostics-fact">
                <dt>{formatMessage({ id: "guidedDiagnostics.support.contextLabel" })}</dt>
                <dd>
                  {guidedSupportItems(diagnosis)
                    .filter((item) => item.isAvailable)
                    .map((item) => (
                      <p key={item.id} className="guided-diagnostics-support-line">
                        {formatMessage({ id: item.id }, item.values)}
                      </p>
                    ))}
                </dd>
              </div>
            </dl>
            <p className="guided-diagnostics-scope">{formatMessage({ id: "localConversation.guidedDiagnostics.result.scope" })}</p>
          </div>

          <footer className="guided-diagnostics-footer">
            <p id={privacyId} className="guided-diagnostics-privacy">
              {formatMessage({ id: "guidedDiagnostics.copyPrivacyNotice" })}
            </p>
            <div className="guided-diagnostics-footer-actions">
              <button
                type="button"
                className="guided-diagnostics-copy"
                aria-describedby={privacyId}
                onClick={handleCopy}
              >
                <ClipboardIcon size={16} aria-hidden="true" />
                <span>{formatMessage({ id: "localConversation.guidedDiagnostics.result.copyHandoff" })}</span>
              </button>
              <button
                type="button"
                className="guided-diagnostics-feedback"
                aria-describedby={`${privacyId} ${feedbackHintId}`}
                aria-haspopup="dialog"
                onClick={() => openFeedbackDiagnosticsModal({ category: "bug", summary: diagnosis.sanitizedEvidence })}
              >
                <ChatBubbleTextIcon size={16} aria-hidden="true" />
                <span>{formatMessage({ id: "guidedDiagnostics.openFeedbackForm" })}</span>
              </button>
              <p className="guided-diagnostics-feedback-hint" id={feedbackHintId}>
                {formatMessage({ id: "guidedDiagnostics.feedbackDraftHint" })}
              </p>
            </div>
          </footer>
        </section>
      )}
    </div>
  );
}
