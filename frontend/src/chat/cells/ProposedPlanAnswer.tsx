import { type ComponentProps, useCallback, useEffect, useRef, useState } from "react";
import { useI18n } from "../../i18n";
import { Check, ChevronDown, Copy, Download, FileText, PanelRightClose, PanelRightOpen } from "../../lib/icons";
import { copyText } from "../../lib/clipboard";
import { proposedPlanParts } from "../../lib/proposed-plan";
import {
  closePlanSidePanel,
  downloadPlanMarkdown,
  getPlanSidePanelContent,
  openPlanSidePanel,
  planSidePanelTabId,
  resolvePlanSidePanelKey,
  usePlanSidePanels,
} from "../../lib/plan-side-panel";
import { useAppStore } from "../../stores";
import { MarkdownRenderer } from "../messages/MarkdownRenderer";

export function ProposedPlanAnswer({ failed = false, ...markdown }: ComponentProps<typeof MarkdownRenderer> & { failed?: boolean }) {
  const { t: tr, locale, formatMessage } = useI18n();
  const isEn = locale === "en-US";
  const parts = proposedPlanParts(markdown.content);
  const planEntries = usePlanSidePanels();
  const rightPanelOpen = useAppStore((s) => s.rightPanelOpen);
  const rightStackTab = useAppStore((s) => s.rightStackTab);
  const [copied, setCopied] = useState(false);
  const [collapsed, setCollapsed] = useState(true);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => () => {
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
  }, []);

  const rawPlanText = parts?.plan ?? "";
  const complete = Boolean(parts && parts.complete && !markdown.isStreaming && !failed);
  const hasActions = complete && rawPlanText.trim().length > 0;
  const planKey = hasActions
    ? resolvePlanSidePanelKey({
        conversationId: markdown.conversationId,
        turnId: markdown.turnId,
        content: rawPlanText,
      })
    : "";
  const tabId = planKey ? planSidePanelTabId(planKey) : null;
  const matchedEntry = planKey ? planEntries.find((entry) => entry.key === planKey) : undefined;
  const activeEntry = matchedEntry?.open ? matchedEntry : undefined;
  const planText = matchedEntry?.content ?? (planKey ? getPlanSidePanelContent(planKey) : undefined) ?? rawPlanText;
  const isOpenedInSidePanel = Boolean(hasActions && tabId && activeEntry && rightPanelOpen && rightStackTab === tabId);
  const canOpenPreview = hasActions && !isOpenedInSidePanel;
  const planTitle = formatMessage({ id: "localConversation.planSummary.title" });
  const planWritingTitle = formatMessage({ id: "localConversation.planSummary.titleWriting" });
  const viewPlanLabel = formatMessage({ id: "localConversation.planSummary.viewPlan" });

  // A new plan starts as the clamped Codex thread-preview card; expanding
  // reveals the full markdown, collapsing clamps it to the 320px summary.
  useEffect(() => {
    setCollapsed(true);
  }, [planKey]);

  const handleDownload = useCallback(() => {
    if (!hasActions) return;
    downloadPlanMarkdown(planText, "PLAN.md");
  }, [hasActions, planText]);

  const handleCopy = useCallback(() => {
    if (!hasActions) return;
    void copyText(planText, tr("方案")).then((ok) => {
      if (!ok) return;
      setCopied(true);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setCopied(false), 1600);
    });
  }, [hasActions, planText, tr]);

  const handleOpenSidePanel = useCallback(() => {
    if (!hasActions || !planKey) return;
    openPlanSidePanel({
      key: planKey,
      conversationId: markdown.conversationId,
      planKey: markdown.turnId || planKey,
      title: planTitle,
      content: planText,
      cwd: markdown.workspaceRoot,
    });
  }, [hasActions, markdown.conversationId, markdown.turnId, markdown.workspaceRoot, planKey, planText, planTitle]);

  const handleCloseSidePanel = useCallback(() => {
    if (!planKey) return;
    closePlanSidePanel(planKey);
  }, [planKey]);

  if (!parts) return <MarkdownRenderer {...markdown} />;

  const headingLabel = complete ? planTitle : markdown.isStreaming ? planWritingTitle : tr("方案未完整生成");
  const collapseLabel = collapsed
    ? formatMessage({ id: "localConversation.planSummary.expand" })
    : formatMessage({ id: "localConversation.planSummary.collapse" });
  const collapseTooltip = collapsed
    ? formatMessage({ id: "localConversation.planSummary.expandTooltip" })
    : formatMessage({ id: "localConversation.planSummary.collapseTooltip" });
  const previewCollapsed = canOpenPreview && collapsed;

  return <>
    {parts.before.trim() && <MarkdownRenderer {...markdown} content={parts.before} isStreaming={false} />}
    <section
      className={`assistant-proposed-plan${isOpenedInSidePanel ? " is-opened-in-side-panel" : ""}${canOpenPreview ? " is-previewable" : ""}`}
      aria-label={planTitle}
      data-side-panel-open={isOpenedInSidePanel ? "true" : "false"}
      data-collapsed={previewCollapsed ? "true" : "false"}
    >
      <div className="assistant-proposed-plan-heading" data-markdown-copy="exclude">
        {canOpenPreview ? (
          <button
            type="button"
            className="assistant-proposed-plan-title is-clickable"
            onClick={handleOpenSidePanel}
          >
            <FileText size={14} aria-hidden="true" className="assistant-proposed-plan-title-icon" />
            <span>{headingLabel}</span>
          </button>
        ) : (
          <span className="assistant-proposed-plan-title">
            {complete && <FileText size={14} aria-hidden="true" className="assistant-proposed-plan-title-icon" />}
            <span>{headingLabel}</span>
          </span>
        )}
        {canOpenPreview && (
          <div className="assistant-proposed-plan-actions" data-markdown-copy="exclude">
            <button
              type="button"
              className="proposed-plan-action-btn"
              aria-label={tr("下载方案")}
              title={tr("下载方案")}
              onClick={handleDownload}
            >
              <Download size={14} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="proposed-plan-action-btn"
              aria-label={copied ? tr("已复制") : tr("复制方案")}
              title={copied ? tr("已复制") : tr("复制方案")}
              onClick={handleCopy}
            >
              {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
            </button>
            <button
              type="button"
              className="proposed-plan-action-btn"
              aria-label={tr("在侧栏中打开方案")}
              title={tr("在侧栏中打开方案")}
              onClick={handleOpenSidePanel}
            >
              <PanelRightOpen size={14} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="proposed-plan-action-btn proposed-plan-collapse-toggle"
              data-testid="proposed-plan-collapse-toggle"
              aria-label={collapseLabel}
              title={collapseTooltip}
              aria-expanded={!collapsed}
              onClick={() => setCollapsed((value) => !value)}
            >
              <ChevronDown
                size={14}
                aria-hidden="true"
                className={`proposed-plan-collapse-icon${collapsed ? " is-collapsed" : ""}`}
              />
            </button>
          </div>
        )}
      </div>
      {isOpenedInSidePanel && (
        <button
          type="button"
          className="assistant-proposed-plan-close-overlay"
          aria-label={tr("关闭方案侧栏")}
          title={tr("关闭方案侧栏")}
          onClick={handleCloseSidePanel}
          data-markdown-copy="exclude"
        >
          <span className="assistant-proposed-plan-close-badge">
            <PanelRightClose size={14} aria-hidden="true" />
          </span>
        </button>
      )}
      {planText && (
        <div
          className={`assistant-proposed-plan-preview${previewCollapsed ? " is-previewable is-collapsed" : ""}`}
          data-preview-interactive={canOpenPreview ? "true" : undefined}
          data-collapsed={previewCollapsed ? "true" : "false"}
        >
          {previewCollapsed && (
            <button
              type="button"
              className="assistant-proposed-plan-preview-overlay"
              aria-label={isEn ? "Open plan preview in side panel" : "在侧栏中预览完整方案"}
              title={tr("在侧栏中打开方案")}
              onClick={handleOpenSidePanel}
              data-markdown-copy="exclude"
            />
          )}
          <MarkdownRenderer {...markdown} content={planText} isStreaming={markdown.isStreaming && !parts.complete} />
          {previewCollapsed && (
            <>
              <div className="assistant-proposed-plan-collapse-fade" aria-hidden="true" data-markdown-copy="exclude" />
              <div className="assistant-proposed-plan-expand-wrap" data-markdown-copy="exclude">
                <button
                  type="button"
                  className="assistant-proposed-plan-expand-btn"
                  data-testid="proposed-plan-expand-btn"
                  onClick={() => setCollapsed(false)}
                >
                  {viewPlanLabel}
                </button>
              </div>
            </>
          )}
        </div>
      )}
      {!complete && !markdown.isStreaming && <details className="assistant-proposed-plan-original" data-markdown-copy="exclude"><summary>{tr("原始输出")}</summary><pre>{markdown.content}</pre></details>}
    </section>
    {parts.after.trim() && <MarkdownRenderer {...markdown} content={parts.after} />}
  </>;
}
