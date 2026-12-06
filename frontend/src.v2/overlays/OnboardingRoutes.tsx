import { useCallback, useEffect, useState } from "react";
import { Check, ChevronRight, FolderOpen, RefreshCw, Sparkles, X } from "../lib/icons";
import { useI18n } from "../i18n";
import { isDesktop, pickDirectory, pickWorkspaceDirectory, setDesktopPreferences, trustWorkspace } from "../desktop/runtime";
import { apiBase, authHeaders, fetchWithTimeout, LONG_HTTP_TIMEOUT_MS } from "../protocol/api";
import { useStandaloneRouteStore, type OnboardingStep } from "../lib/standalone-routes";
import { useAppStore } from "../stores";
import type { PermissionMode } from "../stores/types";
import { pushToast } from "./ToastContainer";

type AutonomyLevel = PermissionMode;

interface DetectedImportItem {
  id: string;
  provider_id: string;
  item_type: string;
  title: string;
  supported?: boolean;
}

interface OnboardingRoutesProps {
  initialStep: OnboardingStep;
  onComplete?: () => void;
}

const STEPS: readonly OnboardingStep[] = ["welcome", "select-workspace", "first-run"];

export function OnboardingRoutes({ initialStep, onComplete }: OnboardingRoutesProps) {
  const { locale } = useI18n();
  const isEn = locale === "en-US";
  const closeStandaloneRoute = useStandaloneRouteStore((s) => s.closeStandaloneRoute);
  const workingDirectory = useAppStore((s) => s.workingDirectory);
  const permissionMode = useAppStore((s) => s.permissionMode);

  const [step, setStep] = useState<OnboardingStep>(initialStep);
  const [detecting, setDetecting] = useState(false);
  const [detectedItems, setDetectedItems] = useState<DetectedImportItem[]>([]);
  const [detectionId, setDetectionId] = useState("");
  const [detectError, setDetectError] = useState("");
  const [importing, setImporting] = useState(false);
  const [importedCount, setImportedCount] = useState<number | null>(null);

  const [selectedFolder, setSelectedFolder] = useState(workingDirectory || "");
  const [pickingFolder, setPickingFolder] = useState(false);

  const [autonomy, setAutonomy] = useState<AutonomyLevel>(() => {
    if (permissionMode === "plan" || permissionMode === "confirm" || permissionMode === "auto" || permissionMode === "bypass") {
      return permissionMode;
    }
    return "confirm";
  });
  const [savingAutonomy, setSavingAutonomy] = useState(false);

  useEffect(() => {
    setStep(initialStep);
  }, [initialStep]);

  const navigateStep = useCallback((nextStep: OnboardingStep) => {
    setStep(nextStep);
    if (typeof window !== "undefined") {
      try {
        window.history.replaceState(window.history.state, "", `/${nextStep}`);
      } catch {
        // Ignore sandboxed history errors
      }
    }
  }, []);

  const detectImports = useCallback(async () => {
    setDetecting(true);
    setDetectError("");
    try {
      const response = await fetchWithTimeout(
        new URL("/api/settings/import/detect", apiBase()),
        {
          method: "POST",
          headers: authHeaders({ "Content-Type": "application/json" }),
          body: JSON.stringify({ workspace_roots: selectedFolder ? [selectedFolder] : [] }),
        },
        { timeoutMs: LONG_HTTP_TIMEOUT_MS },
      );
      if (!response.ok) {
        throw new Error(await response.text() || response.statusText);
      }
      const data = await response.json() as { detection_id?: string; items?: DetectedImportItem[] };
      setDetectionId(typeof data.detection_id === "string" ? data.detection_id : "");
      setDetectedItems(Array.isArray(data.items) ? data.items.filter((item) => item.supported !== false) : []);
    } catch (reason) {
      setDetectError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setDetecting(false);
    }
  }, [selectedFolder]);

  useEffect(() => {
    if (step === "welcome") {
      void detectImports();
    }
  }, [step, detectImports]);

  const handleApplyImport = async () => {
    if (!detectedItems.length) {
      navigateStep("select-workspace");
      return;
    }
    setImporting(true);
    setDetectError("");
    try {
      const response = await fetchWithTimeout(
        new URL("/api/settings/import/apply", apiBase()),
        {
          method: "POST",
          headers: authHeaders({ "Content-Type": "application/json" }),
          body: JSON.stringify({
            detection_id: detectionId || undefined,
            item_ids: detectedItems.map((item) => item.id),
          }),
        },
        { timeoutMs: LONG_HTTP_TIMEOUT_MS },
      );
      if (!response.ok) {
        throw new Error(await response.text() || response.statusText);
      }
      setImportedCount(detectedItems.length);
      pushToast(
        isEn
          ? `Imported ${detectedItems.length} item(s) from external AI apps.`
          : `已导入 ${detectedItems.length} 项外部智能体配置。`,
        "success",
      );
      navigateStep("select-workspace");
    } catch (reason) {
      setDetectError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setImporting(false);
    }
  };

  const handlePickExistingFolder = async () => {
    setPickingFolder(true);
    try {
      const picked = isDesktop()
        ? (await pickWorkspaceDirectory()) ?? (await pickDirectory())
        : null;
      if (picked) {
        setSelectedFolder(picked);
        if (isDesktop()) {
          await trustWorkspace(picked).catch(() => null);
        }
        useAppStore.getState().setWorkingDirectory(picked);
        navigateStep("first-run");
      }
    } finally {
      setPickingFolder(false);
    }
  };

  const handleStartFromScratch = async () => {
    const cleanPath = selectedFolder.trim();
    if (cleanPath) {
      if (isDesktop()) {
        await trustWorkspace(cleanPath).catch(() => null);
      }
      useAppStore.getState().setWorkingDirectory(cleanPath);
    }
    navigateStep("first-run");
  };

  const handleFinish = async () => {
    setSavingAutonomy(true);
    try {
      await useAppStore.getState().setPermissionMode(autonomy);
      if (isDesktop()) {
        await setDesktopPreferences({ defaultPermissionMode: autonomy }).catch(() => {});
      }
      pushToast(
        isEn ? "Workspace onboarding complete." : "初始设置已完成，欢迎使用 MiniCode。",
        "success",
        2200,
      );
      if (onComplete) onComplete();
      else closeStandaloneRoute();
    } finally {
      setSavingAutonomy(false);
    }
  };

  const stepIndex = STEPS.indexOf(step);

  return (
    <div
      data-testid="onboarding-route-page"
      data-onboarding-step={step}
      style={{
        position: "fixed",
        inset: 0,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: 24,
        background: "var(--bg-primary)",
        zIndex: 9100,
      }}
    >
      <section
        aria-label={isEn ? "MiniCode first-run onboarding" : "MiniCode 首次启动引导"}
        style={{
          width: "min(620px, 100%)",
          borderRadius: 18,
          background: "var(--surface-elevated, var(--bg-secondary))",
          border: "1px solid var(--border-subtle)",
          padding: 24,
          display: "grid",
          gap: 18,
          boxShadow: "var(--shadow-lg)",
        }}
      >
        <header style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <Sparkles size={18} />
            <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
              {isEn ? `Step ${stepIndex + 1} of ${STEPS.length}` : `第 ${stepIndex + 1} / ${STEPS.length} 步`}
            </span>
          </div>
          <button
            type="button"
            className="settings-icon-button"
            aria-label={isEn ? "Skip onboarding" : "跳过引导"}
            onClick={() => (onComplete ? onComplete() : closeStandaloneRoute())}
          >
            <X size={16} />
          </button>
        </header>

        {step === "welcome" && (
          <div data-testid="onboarding-step-welcome" style={{ display: "grid", gap: 14 }}>
            <h1 style={{ margin: 0, fontSize: 22 }}>
              {isEn ? "Welcome to MiniCode" : "欢迎使用 MiniCode"}
            </h1>
            <p style={{ margin: 0, color: "var(--text-secondary)", fontSize: 13 }}>
              {isEn
                ? "Import existing projects, MCP tools, skills, and recent chats from other AI apps like Claude Code or Cursor."
                : "可一键导入你在 Claude Code、Cursor 等其他 AI 工具中的项目、MCP、技能与近期对话。"}
            </p>
            <div className="settings-card" style={{ padding: 14, display: "grid", gap: 10 }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                <strong>
                  {detecting
                    ? (isEn ? "Scanning for compatible setups…" : "正在检测可导入的外部配置…")
                    : detectedItems.length > 0
                      ? (isEn ? `Found ${detectedItems.length} importable item(s)` : `检测到 ${detectedItems.length} 项可导入内容`)
                      : (isEn ? "No external agent configs detected" : "暂未检测到外部智能体配置")}
                </strong>
                <button
                  type="button"
                  className="settings-action-button"
                  disabled={detecting}
                  onClick={() => void detectImports()}
                >
                  <RefreshCw size={13} /> {isEn ? "Re-scan" : "重新检测"}
                </button>
              </div>
              {detectError && <p role="alert" style={{ margin: 0, fontSize: 12, color: "var(--text-danger, var(--text-secondary))" }}>{detectError}</p>}
              {detectedItems.slice(0, 6).map((item) => (
                <div key={item.id} style={{ display: "flex", justifyContent: "space-between", fontSize: 12 }}>
                  <span>{item.title}</span>
                  <span style={{ color: "var(--text-muted)" }}>{item.provider_id} · {item.item_type}</span>
                </div>
              ))}
              {importedCount !== null && (
                <div style={{ fontSize: 12, color: "var(--text-success, var(--text-primary))" }}>
                  <Check size={13} /> {isEn ? `Imported ${importedCount} item(s).` : `已导入 ${importedCount} 项。`}
                </div>
              )}
            </div>
            <footer style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
              <button type="button" className="settings-text-button" onClick={() => navigateStep("select-workspace")}>
                {isEn ? "Skip for now" : "暂时跳过"}
              </button>
              <button
                type="button"
                className="settings-action-button"
                data-testid="onboarding-import-continue"
                disabled={importing}
                onClick={() => void handleApplyImport()}
              >
                {detectedItems.length > 0
                  ? (importing ? (isEn ? "Importing…" : "正在导入…") : (isEn ? "Import & Continue" : "导入并继续"))
                  : (isEn ? "Continue" : "继续")}
                <ChevronRight size={14} />
              </button>
            </footer>
          </div>
        )}

        {step === "select-workspace" && (
          <div data-testid="onboarding-step-select-workspace" style={{ display: "grid", gap: 14 }}>
            <h1 style={{ margin: 0, fontSize: 22 }}>
              {isEn ? "Choose your workspace" : "选择你的工作区"}
            </h1>
            <p style={{ margin: 0, color: "var(--text-secondary)", fontSize: 13 }}>
              {isEn
                ? "Pick an existing project folder or start from scratch with a clean workspace."
                : "选择一个本地项目文件夹，或从零开始直接进入空白工作区。"}
            </p>
            <div className="settings-card" style={{ padding: 14, display: "grid", gap: 10 }}>
              <label style={{ display: "grid", gap: 6, fontSize: 12 }}>
                <span>{isEn ? "Project folder path" : "本地项目路径"}</span>
                <input
                  type="text"
                  aria-label={isEn ? "Project folder path" : "本地项目路径"}
                  value={selectedFolder}
                  placeholder={isEn ? "/path/to/your/project" : "/path/to/your/project"}
                  onChange={(event) => setSelectedFolder(event.target.value)}
                />
              </label>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                <button
                  type="button"
                  className="settings-action-button"
                  data-testid="onboarding-pick-folder"
                  disabled={pickingFolder}
                  onClick={() => void handlePickExistingFolder()}
                >
                  <FolderOpen size={14} /> {isEn ? "Use an existing folder" : "选择已有文件夹"}
                </button>
                <button
                  type="button"
                  className="settings-action-button"
                  data-testid="onboarding-start-scratch"
                  onClick={handleStartFromScratch}
                >
                  {isEn ? "Start from scratch" : "从零开始"}
                </button>
              </div>
            </div>
            <footer style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
              <button type="button" className="settings-text-button" onClick={() => navigateStep("welcome")}>
                {isEn ? "Back" : "上一步"}
              </button>
              <button type="button" className="settings-action-button" onClick={handleStartFromScratch}>
                {isEn ? "Continue" : "下一步"} <ChevronRight size={14} />
              </button>
            </footer>
          </div>
        )}

        {step === "first-run" && (
          <div data-testid="onboarding-step-first-run" style={{ display: "grid", gap: 14 }}>
            <h1 style={{ margin: 0, fontSize: 22 }}>
              {isEn ? "Set default agent autonomy" : "配置默认权限自主度"}
            </h1>
            <p style={{ margin: 0, color: "var(--text-secondary)", fontSize: 13 }}>
              {isEn
                ? "Control how much approval MiniCode asks for before editing files or running shell commands."
                : "决定 MiniCode 在修改代码或执行终端命令前的审批严格程度，可随时在设置中更改。"}
            </p>
            <div role="radiogroup" aria-label={isEn ? "Default agent autonomy" : "默认权限自主度"} className="settings-card" style={{ padding: 8, display: "grid", gap: 6 }}>
              {([
                {
                  id: "plan",
                  title: isEn ? "Plan only" : "仅规划（Plan）",
                  desc: isEn ? "Read-only exploration and plan drafting before any write." : "只读分析并先起草方案，不执行写入。",
                },
                {
                  id: "confirm",
                  title: isEn ? "Ask before actions (Recommended)" : "执行前询问（推荐）",
                  desc: isEn ? "Prompt for confirmation on edits and shell commands." : "编辑文件与运行命令前请求确认。",
                },
                {
                  id: "auto",
                  title: isEn ? "Auto-edit files" : "自动编辑文件",
                  desc: isEn ? "Apply workspace edits automatically; ask for risky commands." : "自动应用文件修改，仅对高风险命令询问。",
                },
                {
                  id: "bypass",
                  title: isEn ? "Full access" : "完全自动授权",
                  desc: isEn ? "Run tools without interruption in trusted workspaces." : "在受信任工作区中自动放行工具调用。",
                },
              ] as const).map((option) => {
                const selected = autonomy === option.id;
                return (
                  <button
                    key={option.id}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    data-autonomy-option={option.id}
                    onClick={() => setAutonomy(option.id)}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      textAlign: "left",
                      padding: "10px 12px",
                      borderRadius: 10,
                      border: `1px solid ${selected ? "var(--accent-primary)" : "var(--border-subtle)"}`,
                      background: selected ? "var(--surface-selected)" : "transparent",
                    }}
                  >
                    <div>
                      <div style={{ fontWeight: 600, fontSize: 13 }}>{option.title}</div>
                      <div style={{ fontSize: 12, color: "var(--text-muted)" }}>{option.desc}</div>
                    </div>
                    {selected && <Check size={15} />}
                  </button>
                );
              })}
            </div>
            <footer style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
              <button type="button" className="settings-text-button" onClick={() => navigateStep("select-workspace")}>
                {isEn ? "Back" : "上一步"}
              </button>
              <button
                type="button"
                className="settings-action-button"
                data-testid="onboarding-finish"
                disabled={savingAutonomy}
                onClick={() => void handleFinish()}
              >
                {isEn ? "Start using MiniCode" : "开始使用 MiniCode"}
              </button>
            </footer>
          </div>
        )}
      </section>
    </div>
  );
}
