import { useEffect, useState } from "react";
import { Check, ChevronDown, ChevronRight, Sparkles, X } from "../lib/icons";
import { useI18n } from "../i18n";
import { useAppStore } from "../stores";
import { openSettings } from "../lib/settings-navigation";
import { openAutomations } from "../lib/automations-navigation";
import { openWorkspaceFolder } from "../workspace/openWorkspaceFolder";
import { useDesktopPreferences } from "../hooks/useDesktopPreferences";
import {
  dismissPostUpgradeBanner,
  getLatestChangelogEntry,
  shouldShowPostUpgradeBanner,
  subscribeWhatsNew,
} from "../lib/whats-new";

const HIDDEN_STORAGE_KEY = "minicode.sidebarOnboarding.hidden.v1";
const COLLAPSED_STORAGE_KEY = "minicode.sidebarOnboarding.collapsed.v1";
const COMPLETED_STORAGE_KEY = "minicode.sidebarOnboarding.completed.v1";

export type OnboardingStepId =
  | "create_project"
  | "import_config"
  | "enable_notifications"
  | "create_automation"
  | "start_chat";

function readBooleanFlag(key: string, fallback: boolean): boolean {
  try {
    const raw = localStorage.getItem(key);
    if (raw === "true") return true;
    if (raw === "false") return false;
  } catch {}
  return fallback;
}

function readCompletedOverrides(): Set<OnboardingStepId> {
  try {
    const raw = localStorage.getItem(COMPLETED_STORAGE_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return new Set(parsed.filter((item): item is OnboardingStepId => typeof item === "string"));
    }
  } catch {}
  return new Set();
}

function saveCompletedOverride(stepId: OnboardingStepId): Set<OnboardingStepId> {
  const next = readCompletedOverrides();
  next.add(stepId);
  try {
    localStorage.setItem(COMPLETED_STORAGE_KEY, JSON.stringify([...next]));
  } catch {}
  return next;
}

export function SidebarOnboardingChecklist({
  onOpenChangelog,
}: {
  onOpenChangelog?: () => void;
}) {
  const { locale } = useI18n();
  const isEn = locale === "en-US";
  const workingDirectory = useAppStore((s) => s.workingDirectory);
  const recentWorkspacesCount = useAppStore((s) => s.recentWorkspaces.length);
  const conversationsCount = useAppStore((s) => s.conversations.length);
  const scheduledTasksCount = useAppStore((s) => s.scheduledTasks.length);
  const { preferences } = useDesktopPreferences();

  const [hidden, setHidden] = useState<boolean>(() => readBooleanFlag(HIDDEN_STORAGE_KEY, false));
  const [collapsed, setCollapsed] = useState<boolean>(() => readBooleanFlag(COLLAPSED_STORAGE_KEY, true));
  const [manualCompleted, setManualCompleted] = useState<Set<OnboardingStepId>>(() => readCompletedOverrides());
  const [showUpgradeBanner, setShowUpgradeBanner] = useState<boolean>(() => shouldShowPostUpgradeBanner());

  useEffect(() => subscribeWhatsNew(() => {
    setShowUpgradeBanner(shouldShowPostUpgradeBanner());
  }), []);

  const notificationsEnabled = Boolean(
    (preferences?.turnCompletionNotifications && preferences.turnCompletionNotifications !== "never")
    || (typeof Notification !== "undefined" && Notification.permission === "granted"),
  );

  const steps: Array<{
    id: OnboardingStepId;
    label: string;
    done: boolean;
    onRun: () => void;
  }> = [
    {
      id: "create_project",
      label: isEn ? "Open a project folder" : "打开或创建项目",
      done: Boolean(workingDirectory.trim()) || recentWorkspacesCount > 0 || manualCompleted.has("create_project"),
      onRun: () => {
        setManualCompleted(saveCompletedOverride("create_project"));
        void openWorkspaceFolder();
      },
    },
    {
      id: "import_config",
      label: isEn ? "Import agent configuration" : "导入外部智能体配置",
      done: manualCompleted.has("import_config"),
      onRun: () => {
        setManualCompleted(saveCompletedOverride("import_config"));
        openSettings("import");
      },
    },
    {
      id: "enable_notifications",
      label: isEn ? "Enable desktop notifications" : "开启桌面通知",
      done: notificationsEnabled || manualCompleted.has("enable_notifications"),
      onRun: () => {
        setManualCompleted(saveCompletedOverride("enable_notifications"));
        openSettings("notifications");
      },
    },
    {
      id: "create_automation",
      label: isEn ? "Create a scheduled automation" : "创建定时任务",
      done: scheduledTasksCount > 0 || manualCompleted.has("create_automation"),
      onRun: () => {
        setManualCompleted(saveCompletedOverride("create_automation"));
        openAutomations();
      },
    },
    {
      id: "start_chat",
      label: isEn ? "Start your first chat" : "发起首条对话",
      done: conversationsCount > 0 || manualCompleted.has("start_chat"),
      onRun: () => {
        setManualCompleted(saveCompletedOverride("start_chat"));
        window.dispatchEvent(new Event("composer:focus"));
      },
    },
  ];

  const completedCount = steps.filter((step) => step.done).length;
  const totalCount = steps.length;
  const allDone = completedCount >= totalCount;
  const latest = getLatestChangelogEntry();

  const toggleCollapsed = () => {
    setCollapsed((current) => {
      const next = !current;
      try {
        localStorage.setItem(COLLAPSED_STORAGE_KEY, String(next));
      } catch {}
      return next;
    });
  };

  const hideChecklist = () => {
    setHidden(true);
    try {
      localStorage.setItem(HIDDEN_STORAGE_KEY, "true");
    } catch {}
  };

  if (hidden && !showUpgradeBanner) return null;

  return (
    <div style={{ display: "grid", gap: 6, padding: "6px 8px 4px" }}>
      {showUpgradeBanner && (
        <section
          className="mc-sidebar-upgrade-card"
          data-testid="sidebar-whats-new-banner"
          aria-label={isEn ? "Release announcement" : "版本更新公告"}
          style={{
            borderRadius: "var(--radius-md, 8px)",
            border: "1px solid var(--border-subtle)",
            background: "var(--surface-soft)",
            padding: "8px 10px",
            display: "grid",
            gap: 4,
            fontSize: "var(--text-xs)",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 5, fontWeight: "var(--fw-semibold)", color: "var(--text-primary)" }}>
              <Sparkles size={13} aria-hidden="true" />
              <span>{isEn ? `Updated to v${latest.version}` : `已更新至 v${latest.version}`}</span>
            </span>
            <button
              type="button"
              className="btn-ghost mc-icon-button mc-icon-button-compact"
              aria-label={isEn ? "Dismiss update banner" : "关闭更新公告"}
              onClick={() => {
                dismissPostUpgradeBanner(latest.version);
                setShowUpgradeBanner(false);
              }}
            >
              <X size={12} aria-hidden="true" />
            </button>
          </div>
          <p style={{ margin: 0, color: "var(--text-secondary)", lineHeight: 1.4 }}>
            {isEn ? latest.titleEn : latest.titleZh}
          </p>
          {onOpenChangelog && (
            <button
              type="button"
              className="btn-ghost"
              style={{
                justifySelf: "start",
                padding: "2px 6px",
                fontSize: "var(--text-xs)",
                color: "var(--accent-primary)",
              }}
              onClick={() => {
                dismissPostUpgradeBanner(latest.version);
                setShowUpgradeBanner(false);
                onOpenChangelog();
              }}
            >
              {isEn ? "See what's new" : "查看更新详情"}
            </button>
          )}
        </section>
      )}
      {!hidden && !allDone && (
        <section
          className="mc-sidebar-onboarding-checklist"
          data-testid="sidebar-onboarding-checklist"
          aria-label={isEn ? "Getting started" : "快速开始"}
          style={{
            borderRadius: "var(--radius-md, 8px)",
            border: "1px solid var(--border-subtle)",
            background: "var(--surface-soft)",
            padding: "6px 8px",
            display: "grid",
            gap: 6,
            fontSize: "var(--text-xs)",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <button
              type="button"
              aria-expanded={!collapsed}
              onClick={toggleCollapsed}
              style={{
                flex: 1,
                minWidth: 0,
                display: "inline-flex",
                alignItems: "center",
                gap: 5,
                border: 0,
                background: "transparent",
                padding: 0,
                color: "var(--text-primary)",
                fontSize: "var(--text-xs)",
                fontWeight: "var(--fw-semibold)",
                cursor: "pointer",
                textAlign: "left",
              }}
            >
              {collapsed ? <ChevronRight size={13} aria-hidden="true" /> : <ChevronDown size={13} aria-hidden="true" />}
              <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                {isEn ? "Getting started" : "快速开始"}
              </span>
              <span
                data-testid="sidebar-onboarding-progress"
                style={{
                  marginInlineStart: "auto",
                  color: "var(--text-muted)",
                  fontWeight: "var(--fw-regular)",
                }}
              >
                {`${completedCount} / ${totalCount}`}
              </span>
            </button>
            <button
              type="button"
              className="btn-ghost mc-icon-button mc-icon-button-compact"
              aria-label={isEn ? "Hide setup" : "隐藏引导"}
              title={isEn ? "Hide setup" : "隐藏引导"}
              onClick={hideChecklist}
            >
              <X size={12} aria-hidden="true" />
            </button>
          </div>
          {!collapsed && (
            <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "grid", gap: 3 }}>
              {steps.map((step) => (
                <li key={step.id}>
                  <button
                    type="button"
                    data-step-id={step.id}
                    data-completed={step.done ? "true" : "false"}
                    onClick={step.onRun}
                    style={{
                      width: "100%",
                      display: "flex",
                      alignItems: "center",
                      gap: 6,
                      padding: "4px 6px",
                      border: 0,
                      borderRadius: "var(--radius-sm, 6px)",
                      background: "transparent",
                      color: step.done ? "var(--text-muted)" : "var(--text-secondary)",
                      textDecoration: step.done ? "line-through" : "none",
                      fontSize: "var(--text-xs)",
                      cursor: "pointer",
                      textAlign: "left",
                    }}
                  >
                    <span
                      aria-hidden="true"
                      style={{
                        width: 14,
                        height: 14,
                        borderRadius: 9999,
                        display: "inline-flex",
                        alignItems: "center",
                        justifyContent: "center",
                        flexShrink: 0,
                        border: step.done ? "1px solid var(--state-success)" : "1px solid var(--border-subtle)",
                        background: step.done ? "color-mix(in oklab, var(--state-success) 16%, transparent)" : "transparent",
                        color: "var(--state-success)",
                      }}
                    >
                      {step.done && <Check size={10} />}
                    </span>
                    <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {step.label}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
    </div>
  );
}
