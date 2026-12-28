import { useMemo, useState } from "react";
import { Check, Copy, FileDiff, ListChecks, X } from "../lib/icons";
import { useI18n } from "../i18n";
import { copyText } from "../lib/clipboard";
import { publishReviewDeepLink } from "../lib/changes-panel";
import { useStandaloneRouteStore } from "../lib/standalone-routes";
import { useAppStore } from "../stores";

export function StandaloneDiffPage({
  initialPath,
  initialFilter,
  conversationId,
  onClose,
}: {
  initialPath?: string;
  initialFilter?: string;
  conversationId?: string;
  onClose?: () => void;
}) {
  const { locale } = useI18n();
  const isEn = locale === "en-US";
  const closeStandaloneRoute = useStandaloneRouteStore((s) => s.closeStandaloneRoute);
  const workingDirectory = useAppStore((s) => s.workingDirectory);
  const activeStoreConversationId = useAppStore((s) => s.conversationId);
  const turnDiffs = useAppStore((s) => s.turnDiffs);
  const diffReview = useAppStore((s) => s.diffReview);
  const [filterText, setFilterText] = useState(initialFilter || initialPath || "");

  const filteredFiles = useMemo(() => {
    const needle = filterText.trim().toLowerCase();
    const targetId = conversationId || activeStoreConversationId || "";
    const turnFiles = (targetId ? turnDiffs[targetId]?.files : undefined) ?? [];
    const reviewFiles = diffReview?.files ?? [];
    const list = turnFiles.length > 0 ? turnFiles : reviewFiles;
    if (!needle) return list;
    return list.filter((item) => item.path.toLowerCase().includes(needle));
  }, [activeStoreConversationId, conversationId, diffReview, filterText, turnDiffs]);

  const handleClose = () => {
    if (onClose) onClose();
    else closeStandaloneRoute();
  };

  const handleOpenInWorkbench = (path?: string) => {
    const state = useAppStore.getState();
    if (conversationId && conversationId !== state.conversationId) {
      state.requestConversationSwitch(conversationId);
    }
    if (path) publishReviewDeepLink({ path });
    state.setRightStackTab("diff");
    if (!state.rightPanelOpen) state.toggleRightPanel();
    handleClose();
  };

  return (
    <div
      data-testid="standalone-diff-page"
      style={{
        position: "fixed",
        inset: 0,
        display: "grid",
        gridTemplateRows: "auto 1fr",
        background: "var(--bg-primary)",
        zIndex: 9060,
      }}
    >
      <header
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 12,
          padding: "12px 18px",
          borderBottom: "1px solid var(--border-subtle)",
          background: "var(--surface-elevated, var(--bg-secondary))",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <FileDiff size={18} />
          <div>
            <div style={{ fontWeight: 600, fontSize: 14 }}>{isEn ? "Standalone Diff Review" : "独立差异审阅视图"}</div>
            <div style={{ fontSize: 12, color: "var(--text-muted)" }}>{workingDirectory || (isEn ? "Current workspace" : "当前工作区")}</div>
          </div>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <input
            type="search"
            aria-label={isEn ? "Filter diff files" : "筛选差异文件"}
            placeholder={isEn ? "Filter path…" : "按路径筛选…"}
            value={filterText}
            onChange={(event) => setFilterText(event.target.value)}
          />
          <button type="button" className="settings-action-button" onClick={() => handleOpenInWorkbench(initialPath)}>
            {isEn ? "Open in workbench" : "在工作台审阅"}
          </button>
          <button type="button" className="settings-icon-button" aria-label={isEn ? "Close" : "关闭"} onClick={handleClose}>
            <X size={16} />
          </button>
        </div>
      </header>
      <main style={{ padding: 20, overflow: "auto", display: "grid", gap: 12, alignContent: "start" }}>
        {filteredFiles.length === 0 ? (
          <div className="settings-card" style={{ padding: 20, fontSize: 13, color: "var(--text-secondary)" }}>
            {isEn ? "No matching diff files in the current workspace." : "当前工作区暂无匹配的变更差异文件。"}
          </div>
        ) : (
          filteredFiles.map((file) => (
            <article key={file.path} className="settings-card" style={{ padding: 14, display: "grid", gap: 8 }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                <strong style={{ fontSize: 13 }}>{file.path}</strong>
                <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12 }}>
                  <span>+{file.additions ?? 0} / -{file.deletions ?? 0}</span>
                  <button
                    type="button"
                    className="settings-action-button"
                    onClick={() => handleOpenInWorkbench(file.path)}
                  >
                    {isEn ? "Inspect" : "定位查看"}
                  </button>
                </div>
              </div>
              {file.patch && (
                <pre style={{ margin: 0, overflow: "auto", fontSize: 12, lineHeight: 1.45, maxHeight: 280 }}>
                  {file.patch}
                </pre>
              )}
            </article>
          ))
        )}
      </main>
    </div>
  );
}

export function StandalonePlanSummaryPage({
  conversationId,
  onClose,
}: {
  conversationId?: string;
  onClose?: () => void;
}) {
  const { locale } = useI18n();
  const isEn = locale === "en-US";
  const closeStandaloneRoute = useStandaloneRouteStore((s) => s.closeStandaloneRoute);
  const plan = useAppStore((s) => s.plan);
  const conversationAgentStates = useAppStore((s) => s.conversationAgentStates);
  const conversations = useAppStore((s) => s.conversations);
  const activeConversationId = conversationId || useAppStore((s) => s.conversationId);
  const [copied, setCopied] = useState(false);

  const activeTitle = useMemo(
    () => conversations.find((c) => c.id === activeConversationId)?.title || (isEn ? "Current Plan Summary" : "当前计划摘要"),
    [conversations, activeConversationId, isEn],
  );

  const activePlan = (activeConversationId ? conversationAgentStates[activeConversationId]?.plan : null) ?? plan;
  const steps = activePlan?.plan ?? [];

  const handleClose = () => {
    if (onClose) onClose();
    else closeStandaloneRoute();
  };

  const handleCopyPlan = async () => {
    const markdown = [
      `# ${activeTitle}`,
      ...(activePlan?.explanation ? [activePlan.explanation] : []),
      ...steps.map((step, idx) => `${idx + 1}. [${step.status === "completed" ? "x" : " "}] ${step.step}`),
    ].join("\n");
    await copyText(markdown, isEn ? "Plan summary" : "计划摘要", isEn ? "Copied plan summary" : "已复制计划摘要");
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1800);
  };

  return (
    <div
      data-testid="standalone-plan-summary-page"
      style={{
        position: "fixed",
        inset: 0,
        display: "grid",
        gridTemplateRows: "auto 1fr",
        background: "var(--bg-primary)",
        zIndex: 9060,
      }}
    >
      <header
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 12,
          padding: "12px 18px",
          borderBottom: "1px solid var(--border-subtle)",
          background: "var(--surface-elevated, var(--bg-secondary))",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <ListChecks size={18} />
          <div>
            <div style={{ fontWeight: 600, fontSize: 14 }}>{isEn ? "Plan Summary" : "计划摘要窗口"}</div>
            <div style={{ fontSize: 12, color: "var(--text-muted)" }}>{activeTitle}</div>
          </div>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <button type="button" className="settings-action-button" onClick={() => void handleCopyPlan()}>
            {copied ? <Check size={14} /> : <Copy size={14} />} {isEn ? "Copy plan" : "复制计划"}
          </button>
          <button type="button" className="settings-icon-button" aria-label={isEn ? "Close" : "关闭"} onClick={handleClose}>
            <X size={16} />
          </button>
        </div>
      </header>
      <main style={{ padding: 20, overflow: "auto" }}>
        <div className="settings-card" style={{ maxWidth: 760, margin: "0 auto", padding: 20, display: "grid", gap: 12 }}>
          {activePlan?.explanation && (
            <p style={{ margin: 0, fontSize: 13, color: "var(--text-secondary)" }}>{activePlan.explanation}</p>
          )}
          {steps.length === 0 ? (
            <p style={{ margin: 0, fontSize: 13, color: "var(--text-muted)" }}>
              {isEn ? "No active plan steps for this conversation yet." : "当前会话尚无活动计划步骤。"}
            </p>
          ) : (
            <ol style={{ margin: 0, paddingLeft: 20, display: "grid", gap: 8 }}>
              {steps.map((step, index) => (
                <li key={`${step.step}-${index}`} style={{ fontSize: 13 }}>
                  <span style={{ fontWeight: step.status === "in_progress" ? 600 : 400 }}>{step.step}</span>{" "}
                  <span style={{ fontSize: 11, color: "var(--text-muted)" }}>({step.status})</span>
                </li>
              ))}
            </ol>
          )}
        </div>
      </main>
    </div>
  );
}
