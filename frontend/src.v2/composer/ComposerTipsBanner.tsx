import { useMemo, useState } from "react";
import { X } from "../lib/icons";
import { useI18n } from "../i18n";
import { useAppStore } from "../stores";
import { openSettings } from "../lib/settings-navigation";
import { openAutomations } from "../lib/automations-navigation";
import { visitNavigationRoot } from "../lib/page-navigation";
import { capabilityFeatureEnabled } from "../protocol/capabilities";
import type { AgentCapabilitiesPayload } from "../protocol/capabilities";

export type ComposerTipId =
  | "plan_mode"
  | "skills"
  | "scheduled_tasks"
  | "steering"
  | "plugins"
  | "notifications"
  | "browser_use"
  | "computer_use"
  | "voice_chat"
  | "multiple_threads";

export interface ComposerTipDefinition {
  id: ComposerTipId;
  textZh: string;
  textEn: string;
  actionLabelZh: string;
  actionLabelEn: string;
}

export interface ComposerTipContext {
  agentMode: "build" | "plan" | "review" | "explore";
  availableSkillsCount: number;
  conversationsCount: number;
  scheduledTasksCount: number;
  runtimeCapabilities: AgentCapabilitiesPayload | null;
  dismissedIds: ReadonlySet<string>;
  showCoachingTips?: boolean;
}

const DISMISSED_TIPS_STORAGE_KEY = "minicode.composerTips.dismissed.v1";

export function readDismissedComposerTips(): Set<string> {
  try {
    const raw = localStorage.getItem(DISMISSED_TIPS_STORAGE_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return new Set(parsed.filter((item): item is string => typeof item === "string"));
    }
  } catch {}
  return new Set();
}

export function dismissComposerTip(tipId: ComposerTipId): Set<string> {
  const next = readDismissedComposerTips();
  next.add(tipId);
  try {
    localStorage.setItem(DISMISSED_TIPS_STORAGE_KEY, JSON.stringify([...next]));
  } catch {}
  return next;
}

export function selectComposerTip(ctx: ComposerTipContext): ComposerTipDefinition | null {
  if (ctx.showCoachingTips === false) return null;

  const candidates: Array<{ eligible: boolean; tip: ComposerTipDefinition }> = [
    {
      eligible: ctx.agentMode !== "plan",
      tip: {
        id: "plan_mode",
        textZh: "复杂改动前可先切换到计划模式，生成分步实施方案再开始修改代码。",
        textEn: "Switch to Plan mode before complex edits to draft a step-by-step plan first.",
        actionLabelZh: "切换到计划模式",
        actionLabelEn: "Use Plan mode",
      },
    },
    {
      eligible: ctx.availableSkillsCount > 0,
      tip: {
        id: "skills",
        textZh: "输入 /skill 或打开插件目录，可快速挂载可复用的专业技能指令。",
        textEn: "Type /skill or open Plugins to attach reusable specialized skill instructions.",
        actionLabelZh: "插入 /skill",
        actionLabelEn: "Insert /skill",
      },
    },
    {
      eligible: ctx.scheduledTasksCount === 0 && capabilityFeatureEnabled(ctx.runtimeCapabilities, "automations", true),
      tip: {
        id: "scheduled_tasks",
        textZh: "需要周期巡检或每日汇报？可创建本地定时任务自动运行。",
        textEn: "Need recurring checks or daily digests? Schedule a local automation to run automatically.",
        actionLabelZh: "管理定时任务",
        actionLabelEn: "Open Automations",
      },
    },
    {
      eligible: capabilityFeatureEnabled(ctx.runtimeCapabilities, "browser_use", false),
      tip: {
        id: "browser_use",
        textZh: "内置浏览器支持页面批注与元素拾取，可将网页上下文直接带入对话。",
        textEn: "Use the built-in browser to annotate pages and send visual context directly to chat.",
        actionLabelZh: "浏览器设置",
        actionLabelEn: "Browser settings",
      },
    },
    {
      eligible: capabilityFeatureEnabled(ctx.runtimeCapabilities, "computer_use", false),
      tip: {
        id: "computer_use",
        textZh: "开启桌面操控后可在审批保护下协助操作本机应用窗口。",
        textEn: "Computer Use lets the agent assist across native desktop apps under approval controls.",
        actionLabelZh: "查看权限",
        actionLabelEn: "Review permissions",
      },
    },
    {
      eligible: ctx.conversationsCount >= 2,
      tip: {
        id: "multiple_threads",
        textZh: "可将侧栏历史会话直接拖入或引用到当前输入框，跨对话共享上下文。",
        textEn: "Reference other chats in the composer to carry context across parallel threads.",
        actionLabelZh: "引用对话",
        actionLabelEn: "Reference chat",
      },
    },
    {
      eligible: true,
      tip: {
        id: "steering",
        textZh: "AI 回复过程中也可继续输入引导指令，实时修正方向或追加要求。",
        textEn: "Send a follow-up while the agent is streaming to steer direction mid-turn.",
        actionLabelZh: "查看快捷键",
        actionLabelEn: "View shortcuts",
      },
    },
    {
      eligible: true,
      tip: {
        id: "plugins",
        textZh: "在插件目录中可一键安装 MCP 工具与技能包，扩展本地工程能力。",
        textEn: "Browse Plugins to add MCP tools and skills tailored to your workspace.",
        actionLabelZh: "打开插件目录",
        actionLabelEn: "Open Plugins",
      },
    },
    {
      eligible: true,
      tip: {
        id: "notifications",
        textZh: "长任务执行时开启桌面通知，完成后会第一时间提醒你回来验收。",
        textEn: "Enable desktop notifications to get alerted as soon as a long turn finishes.",
        actionLabelZh: "通知设置",
        actionLabelEn: "Notification settings",
      },
    },
    {
      eligible: capabilityFeatureEnabled(ctx.runtimeCapabilities, "voice", true),
      tip: {
        id: "voice_chat",
        textZh: "也可以点击输入框右侧麦克风按钮进行语音听写输入。",
        textEn: "Use the microphone button in the composer footer for hands-free voice dictation.",
        actionLabelZh: "语音设置",
        actionLabelEn: "Voice settings",
      },
    },
  ];

  for (const candidate of candidates) {
    if (candidate.eligible && !ctx.dismissedIds.has(candidate.tip.id)) {
      return candidate.tip;
    }
  }
  return null;
}

export function ComposerTipsBanner({ wide = false }: { wide?: boolean }) {
  const { locale } = useI18n();
  const isEn = locale === "en-US";
  const agentMode = useAppStore((s) => s.agentMode);
  const availableSkillsCount = useAppStore((s) => s.availableSkills.length);
  const conversationsCount = useAppStore((s) => s.conversations.length);
  const scheduledTasksCount = useAppStore((s) => s.scheduledTasks.length);
  const runtimeCapabilities = useAppStore((s) => s.runtimeCapabilities);
  const showEducationalTips = useAppStore((s) => s.workbenchPreferences.showEducationalTips);
  const [dismissedIds, setDismissedIds] = useState<Set<string>>(() => readDismissedComposerTips());

  const activeTip = useMemo(() => selectComposerTip({
    agentMode,
    availableSkillsCount,
    conversationsCount,
    scheduledTasksCount,
    runtimeCapabilities,
    dismissedIds,
    showCoachingTips: showEducationalTips,
  }), [agentMode, availableSkillsCount, conversationsCount, dismissedIds, runtimeCapabilities, scheduledTasksCount, showEducationalTips]);

  if (!activeTip) return null;

  const runAction = () => {
    switch (activeTip.id) {
      case "plan_mode":
        useAppStore.getState().setAgentMode("plan");
        break;
      case "skills":
        window.dispatchEvent(new CustomEvent("composer:insert-text", { detail: { text: "/skill " } }));
        break;
      case "scheduled_tasks":
        openAutomations();
        break;
      case "browser_use":
        openSettings("browser");
        break;
      case "computer_use":
        openSettings("computerUse");
        break;
      case "multiple_threads":
        window.dispatchEvent(new CustomEvent("composer:open-thread-reference-picker"));
        break;
      case "steering":
        useAppStore.getState().toggleShortcutsHelp();
        break;
      case "plugins":
        visitNavigationRoot("plugins");
        break;
      case "notifications":
        openSettings("notifications");
        break;
      case "voice_chat":
        openSettings("voice");
        break;
    }
    setDismissedIds(dismissComposerTip(activeTip.id));
  };

  return (
    <div
      className="composer-tip-banner"
      data-testid="composer-tip-banner"
      data-tip-id={activeTip.id}
      role="note"
      style={{
        maxWidth: wide ? "none" : "var(--chat-max-width, 760px)",
        width: "100%",
        margin: "0 auto 6px",
        padding: "6px 10px",
        borderRadius: "var(--radius-md, 8px)",
        border: "1px solid var(--border-subtle)",
        background: "var(--surface-soft)",
        display: "flex",
        alignItems: "center",
        gap: 8,
        fontSize: "var(--text-xs)",
        color: "var(--text-secondary)",
      }}
    >
      <span
        style={{
          padding: "1px 5px",
          borderRadius: 4,
          background: "color-mix(in oklab, var(--accent-primary) 14%, transparent)",
          color: "var(--accent-primary)",
          fontWeight: "var(--fw-semibold)",
          fontSize: 10,
          letterSpacing: "0.04em",
          flexShrink: 0,
        }}
      >
        TIP
      </span>
      <span style={{ flex: 1, minWidth: 0 }}>
        {isEn ? activeTip.textEn : activeTip.textZh}
      </span>
      <button
        type="button"
        className="btn-ghost"
        style={{
          padding: "2px 8px",
          fontSize: "var(--text-xs)",
          color: "var(--text-primary)",
          flexShrink: 0,
        }}
        onClick={runAction}
      >
        {isEn ? activeTip.actionLabelEn : activeTip.actionLabelZh}
      </button>
      <button
        type="button"
        className="btn-ghost mc-icon-button mc-icon-button-compact"
        aria-label={isEn ? "Dismiss tip" : "关闭提示"}
        onClick={() => setDismissedIds(dismissComposerTip(activeTip.id))}
      >
        <X size={12} aria-hidden="true" />
      </button>
    </div>
  );
}
