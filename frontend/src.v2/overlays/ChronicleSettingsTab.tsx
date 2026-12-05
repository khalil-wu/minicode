import { useMemo, useState } from "react";
import {
  AlertTriangle,
  ChevronLeft,
  ChevronRight,
  Clock,
  FolderOpen,
  Pause,
  Play,
  Plus,
  Sparkles,
  Trash2,
} from "../lib/icons";
import { useI18n } from "../i18n";
import { desktop, isDesktop, revealPath } from "../desktop/runtime";
import { openAutomations } from "../lib/automations-navigation";
import {
  defaultChronicleConfig,
  type ChronicleActivityEntry,
  type ChroniclePreferences,
} from "../lib/workbench-preferences";
import { useAppStore } from "../stores";
import { showConfirm } from "./DialogService";
import { pushToast } from "./ToastContainer";

type TimeBucket = "morning" | "afternoon" | "evening" | "overnight";
type ClearWindow = "10m" | "1h" | "1d" | "all";

const CAROUSEL_EXAMPLES = [
  {
    enTitle: "Morning standup & PR recap",
    zhTitle: "晨会与 PR 进展速览",
    enPrompt: "Summarize what I worked on yesterday afternoon across GitHub, Linear, and MiniCode.",
    zhPrompt: "总结我昨天下午在 GitHub、Linear 和 MiniCode 中推进的关键任务。",
  },
  {
    enTitle: "Find that tab or doc you saw earlier",
    zhTitle: "快速找回刚看过的网页或文档",
    enPrompt: "Which API benchmark doc did I read around 11 AM in Chrome?",
    zhPrompt: "我上午 11 点左右在 Chrome 看过的接口压测文档是哪一篇？",
  },
  {
    enTitle: "Turn repeated workflows into Skills",
    zhTitle: "把高频操作沉淀为技能",
    enPrompt: "Spot repetitive release-checklist steps from this week and draft a reusable Skill.",
    zhPrompt: "从我本周的重复发布排查流程中提炼一个可复用的 Skill。",
  },
  {
    enTitle: "Automate daily wrap-ups",
    zhTitle: "自动生成每日工作总结",
    enPrompt: "Create an evening automation that compiles my completed diffs and notes.",
    zhPrompt: "创建一个晚间定时任务，自动汇总当天完成的变更与记录。",
  },
] as const;

function getTimeBucket(timestamp: number): TimeBucket {
  const hour = new Date(timestamp).getHours();
  if (hour >= 5 && hour < 12) return "morning";
  if (hour >= 12 && hour < 17) return "afternoon";
  if (hour >= 17 && hour < 22) return "evening";
  return "overnight";
}

function getDayLabel(timestamp: number, isEn: boolean): string {
  const date = new Date(timestamp);
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfTarget = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const diffDays = Math.round((startOfToday - startOfTarget) / 86_400_000);
  if (diffDays === 0) return isEn ? "Today" : "今天";
  if (diffDays === 1) return isEn ? "Yesterday" : "昨天";
  return date.toLocaleDateString(isEn ? "en-US" : "zh-CN", { month: "short", day: "numeric" });
}

const BUCKET_LABELS: Record<TimeBucket, { en: string; zh: string }> = {
  morning: { en: "Morning", zh: "上午" },
  afternoon: { en: "Afternoon", zh: "下午" },
  evening: { en: "Evening", zh: "傍晚" },
  overnight: { en: "Overnight", zh: "夜间" },
};

export function ChronicleSettingsTab({ active = true }: { active?: boolean }) {
  const { locale } = useI18n();
  const isEn = locale === "en-US";
  const workingDirectory = useAppStore((s) => s.workingDirectory);
  const chronicle = useAppStore((s) => s.workbenchPreferences.chronicleConfig ?? defaultChronicleConfig);
  const setWorkbenchPreferences = useAppStore((s) => s.setWorkbenchPreferences);

  const [exampleIndex, setExampleIndex] = useState(0);
  const [consentWizardOpen, setConsentWizardOpen] = useState(false);
  const [consentMode, setConsentMode] = useState<"all" | "custom">(chronicle.consentMode);
  const [newAppRule, setNewAppRule] = useState("");
  const [newDomainRule, setNewDomainRule] = useState("");
  const [prereqHintOpen, setPrereqHintOpen] = useState(false);

  const updateChronicle = (patch: Partial<ChroniclePreferences>) => {
    setWorkbenchPreferences({
      chronicleConfig: {
        ...chronicle,
        ...patch,
      },
    });
  };

  const handleEnableWithConsent = (mode: "all" | "custom") => {
    const now = Date.now();
    const initialEntries: ChronicleActivityEntry[] = chronicle.entries.length > 0
      ? chronicle.entries
      : [
        {
          id: `chr:${now}`,
          app: "MiniCode",
          title: workingDirectory ? workingDirectory.split(/[/\\]/).filter(Boolean).pop() || "Workspace" : "MiniCode Workbench",
          summary: isEn ? "Chronicle local activity timeline initialized." : "已开启本地活动时间线（Chronicle）。",
          timestamp: now,
        },
      ];
    updateChronicle({
      enabled: true,
      paused: false,
      consentMode: mode,
      filterMode: mode === "custom" ? "include" : "exclude",
      entries: initialEntries,
    });
    setConsentWizardOpen(false);
    pushToast(isEn ? "Chronicle enabled" : "已开启活动时间线（Chronicle）", "success", 2000);
  };

  const handleRecordCurrentActivity = () => {
    const now = Date.now();
    const projectName = workingDirectory.split(/[/\\]/).filter(Boolean).pop() || "MiniCode";
    const entry: ChronicleActivityEntry = {
      id: `chr:${now}:${Math.random().toString(36).slice(2, 6)}`,
      app: "MiniCode",
      title: projectName,
      summary: isEn ? `Active work in ${projectName}` : `正在处理工作区 ${projectName}`,
      timestamp: now,
    };
    updateChronicle({ entries: [entry, ...chronicle.entries].slice(0, 200) });
  };

  const handleDeleteEntry = (id: string) => {
    updateChronicle({ entries: chronicle.entries.filter((entry) => entry.id !== id) });
  };

  const handleClearWindow = async (windowKey: ClearWindow) => {
    const labelMap: Record<ClearWindow, string> = {
      "10m": isEn ? "last 10 minutes" : "最近 10 分钟",
      "1h": isEn ? "last 1 hour" : "最近 1 小时",
      "1d": isEn ? "last 24 hours" : "最近 1 天",
      all: isEn ? "all local Chronicle history" : "全部本地活动历史",
    };
    const confirmed = await showConfirm({
      title: isEn ? `Clear ${labelMap[windowKey]}?` : `清理${labelMap[windowKey]}？`,
      message: isEn
        ? "Cleared local Chronicle entries cannot be recovered."
        : "被清理的本地时间线记录无法恢复。",
      confirmLabel: isEn ? "Clear" : "确认清理",
      danger: true,
    });
    if (!confirmed) return;
    if (windowKey === "all") {
      updateChronicle({ entries: [] });
      pushToast(isEn ? "Cleared all Chronicle entries" : "已清空全部活动记录", "success", 2000);
      return;
    }
    const cutoffMs = windowKey === "10m" ? 10 * 60_000 : windowKey === "1h" ? 3_600_000 : 86_400_000;
    const threshold = Date.now() - cutoffMs;
    const remaining = chronicle.entries.filter((entry) => entry.timestamp < threshold);
    updateChronicle({ entries: remaining });
    pushToast(isEn ? `Cleared entries from ${labelMap[windowKey]}` : `已清理${labelMap[windowKey]}的活动记录`, "success", 2000);
  };

  const handleToggleAppRule = (appName: string) => {
    const trimmed = appName.trim();
    if (!trimmed) return;
    const exists = chronicle.apps.includes(trimmed);
    updateChronicle({
      apps: exists ? chronicle.apps.filter((item) => item !== trimmed) : [...chronicle.apps, trimmed],
    });
  };

  const handleAddDomainRule = () => {
    const trimmed = newDomainRule.trim().toLowerCase();
    if (!trimmed || chronicle.domains.includes(trimmed)) return;
    updateChronicle({ domains: [...chronicle.domains, trimmed] });
    setNewDomainRule("");
  };

  const handleRevealInFinder = async () => {
    const target = workingDirectory || ".";
    if (isDesktop()) {
      try {
        await revealPath(target);
        return;
      } catch {
        // Fallback toast below
      }
    }
    pushToast(
      isEn ? `Local Chronicle storage directory: ${target}` : `本地时间线存储目录：${target}`,
      "info",
      2400,
    );
  };

  const handleAskAboutHistory = () => {
    const state = useAppStore.getState();
    const recentTitles = chronicle.entries.slice(0, 5).map((item) => `- [${item.app}] ${item.title}: ${item.summary}`).join("\n");
    const prompt = isEn
      ? `Based on my recent Chronicle activity, summarize what I worked on and suggest next steps:\n${recentTitles}`
      : `请根据我最近的 Chronicle 活动记录，总结已完成事项并建议下一步：\n${recentTitles}`;
    state.setDraft(prompt);
    if (state.settingsOpen) state.toggleSettings();
    window.dispatchEvent(new Event("composer:focus"));
  };

  const handleCreateSkillFromHistory = () => {
    const state = useAppStore.getState();
    if (state.settingsOpen) state.toggleSettings();
    state.toggleSkillsMarketplace("app", "skills");
  };

  const handleCreateAutomationFromHistory = () => {
    const state = useAppStore.getState();
    if (state.settingsOpen) state.toggleSettings();
    openAutomations();
  };

  const groupedTimeline = useMemo(() => {
    const groups = new Map<string, Map<TimeBucket, ChronicleActivityEntry[]>>();
    for (const entry of chronicle.entries) {
      const day = getDayLabel(entry.timestamp, isEn);
      const bucket = getTimeBucket(entry.timestamp);
      if (!groups.has(day)) groups.set(day, new Map());
      const dayMap = groups.get(day)!;
      if (!dayMap.has(bucket)) dayMap.set(bucket, []);
      dayMap.get(bucket)!.push(entry);
    }
    return Array.from(groups.entries()).map(([day, bucketMap]) => ({
      day,
      buckets: (["morning", "afternoon", "evening", "overnight"] as const)
        .filter((bucket) => bucketMap.has(bucket))
        .map((bucket) => ({ bucket, items: bucketMap.get(bucket)! })),
    }));
  }, [chronicle.entries, isEn]);

  const currentExample = CAROUSEL_EXAMPLES[exampleIndex];

  return (
    <div data-testid="chronicle-settings-tab" data-active={active ? "true" : "false"}>
      {!chronicle.enabled ? (
        <section className="settings-group" data-testid="chronicle-disabled-view">
          <div className="settings-card" style={{ padding: 18, display: "grid", gap: 14 }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              <div>
                <h3 style={{ margin: 0, fontSize: 16 }}>
                  {isEn ? "Chronicle — Local Activity Timeline" : "Chronicle — 本地活动时间线"}
                </h3>
                <p style={{ margin: "4px 0 0", fontSize: 13, color: "var(--text-secondary)" }}>
                  {isEn
                    ? "Privately index your on-device workflow by Morning, Afternoon, Evening, and Overnight so MiniCode can recall context."
                    : "在本地按上午/下午/傍晚/夜间整理活动上下文，所有数据仅保存在本机并随时可按时间段清除。"}
                </p>
              </div>
              <button
                type="button"
                className="settings-action-button"
                data-testid="chronicle-enable-trigger"
                onClick={() => setConsentWizardOpen(true)}
              >
                <Sparkles size={14} /> {isEn ? "Turn on Chronicle" : "开启 Chronicle"}
              </button>
            </div>

            <div
              className="settings-card"
              data-testid="chronicle-example-carousel"
              style={{ padding: 14, display: "grid", gap: 10, background: "var(--surface-soft, var(--bg-primary))" }}
            >
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                <span style={{ fontSize: 12, color: "var(--text-muted)" }} data-testid="chronicle-example-counter">
                  {isEn
                    ? `Example ${exampleIndex + 1} of ${CAROUSEL_EXAMPLES.length}`
                    : `示例 ${exampleIndex + 1} / ${CAROUSEL_EXAMPLES.length}`}
                </span>
                <div style={{ display: "inline-flex", gap: 6 }}>
                  <button
                    type="button"
                    className="settings-icon-button"
                    data-testid="chronicle-example-prev"
                    aria-label={isEn ? "Previous example" : "上一个示例"}
                    onClick={() => setExampleIndex((idx) => (idx - 1 + CAROUSEL_EXAMPLES.length) % CAROUSEL_EXAMPLES.length)}
                  >
                    <ChevronLeft size={14} />
                  </button>
                  <button
                    type="button"
                    className="settings-icon-button"
                    data-testid="chronicle-example-next"
                    aria-label={isEn ? "Next example" : "下一个示例"}
                    onClick={() => setExampleIndex((idx) => (idx + 1) % CAROUSEL_EXAMPLES.length)}
                  >
                    <ChevronRight size={14} />
                  </button>
                </div>
              </div>
              <strong style={{ fontSize: 14 }}>{isEn ? currentExample.enTitle : currentExample.zhTitle}</strong>
              <p style={{ margin: 0, fontSize: 13, color: "var(--text-secondary)" }}>
                “{isEn ? currentExample.enPrompt : currentExample.zhPrompt}”
              </p>
            </div>

            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, fontSize: 12 }}>
              <button
                type="button"
                className="settings-text-button"
                onClick={() => setPrereqHintOpen((open) => !open)}
              >
                <AlertTriangle size={13} /> {isEn ? "Permission prerequisites" : "权限前置条件说明"}
              </button>
              {isDesktop() && (
                <button
                  type="button"
                  className="settings-text-button"
                  onClick={() => void desktop()?.dictation?.openSetup?.()}
                >
                  {isEn ? "Open System Settings" : "打开系统权限设置"}
                </button>
              )}
            </div>
            {prereqHintOpen && (
              <div className="settings-row-description" style={{ fontSize: 12 }}>
                {isEn
                  ? "On macOS, Screen Recording and Accessibility permissions are checked before capturing active window summaries."
                  : "在 macOS 上捕获前台窗口摘要前，需要授予屏幕录制与辅助功能权限；所有摘要均仅存于本地。"}
              </div>
            )}
          </div>

          {consentWizardOpen && (
            <div
              role="dialog"
              aria-modal="true"
              aria-label={isEn ? "Chronicle privacy consent" : "Chronicle 隐私授权向导"}
              data-testid="chronicle-consent-wizard"
              className="settings-card"
              style={{ marginTop: 12, padding: 16, display: "grid", gap: 12 }}
            >
              <h4 style={{ margin: 0, fontSize: 15 }}>
                {isEn ? "Choose which apps Chronicle can summarize" : "选择允许 Chronicle 记录的应用范围"}
              </h4>
              <div style={{ display: "grid", gap: 8 }}>
                <label style={{ display: "flex", gap: 8, alignItems: "flex-start", cursor: "pointer" }}>
                  <input
                    type="radio"
                    name="chronicle-consent"
                    checked={consentMode === "all"}
                    onChange={() => setConsentMode("all")}
                  />
                  <span>
                    <strong>{isEn ? "Allow all apps" : "允许全部应用"}</strong>
                    <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                      {isEn ? "Record all apps by default; exclude sensitive apps or domains anytime." : "默认记录所有应用，可随时将敏感应用或域名加入排除列表。"}
                    </div>
                  </span>
                </label>
                <label style={{ display: "flex", gap: 8, alignItems: "flex-start", cursor: "pointer" }}>
                  <input
                    type="radio"
                    name="chronicle-consent"
                    checked={consentMode === "custom"}
                    onChange={() => setConsentMode("custom")}
                  />
                  <span>
                    <strong>{isEn ? "Customize apps (Allowlist)" : "自定义应用（白名单模式）"}</strong>
                    <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                      {isEn ? "Only record apps and websites you explicitly approve." : "仅记录你明确加入白名单的应用与域名。"}
                    </div>
                  </span>
                </label>
              </div>
              <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
                <button type="button" className="settings-text-button" onClick={() => setConsentWizardOpen(false)}>
                  {isEn ? "Cancel" : "取消"}
                </button>
                <button
                  type="button"
                  className="settings-action-button"
                  data-testid="chronicle-consent-confirm"
                  onClick={() => handleEnableWithConsent(consentMode)}
                >
                  {consentMode === "all"
                    ? (isEn ? "Enable for all apps" : "允许全部应用并开启")
                    : (isEn ? "Enable with custom list" : "以自定义白名单开启")}
                </button>
              </div>
            </div>
          )}
        </section>
      ) : (
        <>
          <section className="settings-group" data-testid="chronicle-enabled-controls">
            <div className="settings-card">
              <div className="settings-row">
                <div className="settings-row-copy">
                  <div className="settings-row-title">
                    {chronicle.paused
                      ? (isEn ? "Chronicle is paused" : "Chronicle 已暂停录制")
                      : (isEn ? "Chronicle is recording locally" : "Chronicle 正在本地记录")}
                  </div>
                  <div className="settings-row-description">
                    {isEn ? "All timeline summaries stay on this device." : "所有时间线摘要仅保存在本机。"}
                  </div>
                </div>
                <div className="settings-row-control" style={{ display: "inline-flex", gap: 6, flexWrap: "wrap" }}>
                  <button
                    type="button"
                    className="settings-action-button"
                    data-testid="chronicle-pause-toggle"
                    onClick={() => updateChronicle({ paused: !chronicle.paused })}
                  >
                    {chronicle.paused ? <Play size={13} /> : <Pause size={13} />}
                    {chronicle.paused ? (isEn ? "Resume" : "恢复") : (isEn ? "Pause" : "暂停")}
                  </button>
                  <button type="button" className="settings-action-button" onClick={handleRecordCurrentActivity}>
                    <Plus size={13} /> {isEn ? "Snapshot now" : "记录当前活动"}
                  </button>
                  <button
                    type="button"
                    className="settings-text-button"
                    onClick={() => updateChronicle({ enabled: false })}
                  >
                    {isEn ? "Turn off" : "关闭"}
                  </button>
                </div>
              </div>

              <div className="settings-row">
                <div className="settings-row-copy">
                  <div className="settings-row-title">{isEn ? "Menu bar recording indicator" : "菜单栏录制状态图标"}</div>
                  <div className="settings-row-description">
                    {isEn ? "Show recording/paused indicator and quick pause toggle in the system menu bar." : "在系统菜单栏显示录制/暂停状态及快捷开关。"}
                  </div>
                </div>
                <div className="settings-row-control">
                  <button
                    type="button"
                    role="switch"
                    className="settings-toggle"
                    aria-label={isEn ? "Menu bar recording indicator" : "菜单栏录制状态图标"}
                    aria-checked={chronicle.showMenuBarIndicator}
                    data-active={chronicle.showMenuBarIndicator}
                    onClick={() => updateChronicle({ showMenuBarIndicator: !chronicle.showMenuBarIndicator })}
                  >
                    <span />
                  </button>
                </div>
              </div>

              <div className="settings-row">
                <div className="settings-row-copy">
                  <div className="settings-row-title">{isEn ? "Use your history" : "历史记录联动动作"}</div>
                  <div className="settings-row-description">
                    {isEn ? "Ask MiniCode about recent activity, inspect local files, or turn patterns into Skills/Automations." : "向对话提问历史进展、在访达打开本地目录，或沉淀为技能与定时任务。"}
                  </div>
                </div>
                <div className="settings-row-control" style={{ display: "inline-flex", gap: 6, flexWrap: "wrap" }}>
                  <button type="button" className="settings-action-button" data-testid="chronicle-ask-history" onClick={handleAskAboutHistory}>
                    <Sparkles size={13} /> {isEn ? "Ask about your history" : "询问历史记录"}
                  </button>
                  <button type="button" className="settings-action-button" onClick={handleCreateSkillFromHistory}>
                    {isEn ? "Create Skill" : "创建技能"}
                  </button>
                  <button type="button" className="settings-action-button" onClick={handleCreateAutomationFromHistory}>
                    {isEn ? "Create Automation" : "创建定时任务"}
                  </button>
                  <button type="button" className="settings-action-button" data-testid="chronicle-reveal-finder" onClick={() => void handleRevealInFinder()}>
                    <FolderOpen size={13} /> {isEn ? "Reveal in Finder" : "在访达中显示"}
                  </button>
                </div>
              </div>
            </div>
          </section>

          <section className="settings-group" data-testid="chronicle-timeline-section">
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, marginBottom: 8, flexWrap: "wrap" }}>
              <h3 className="settings-group-title" style={{ margin: 0, display: "inline-flex", alignItems: "center", gap: 6 }}>
                <Clock size={15} /> {isEn ? "Activity timeline" : "分段聚合时间线"}
              </h3>
              <div style={{ display: "inline-flex", gap: 6, flexWrap: "wrap" }} data-testid="chronicle-clear-windows">
                {([
                  { id: "10m", en: "Clear 10m", zh: "清理 10 分钟" },
                  { id: "1h", en: "Clear 1h", zh: "清理 1 小时" },
                  { id: "1d", en: "Clear 1d", zh: "清理 1 天" },
                  { id: "all", en: "Clear all", zh: "清空全部" },
                ] as const).map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className="settings-action-button"
                    data-testid={`chronicle-clear-${item.id}`}
                    onClick={() => void handleClearWindow(item.id)}
                  >
                    {isEn ? item.en : item.zh}
                  </button>
                ))}
              </div>
            </div>

            <div className="settings-card">
              {groupedTimeline.length === 0 ? (
                <div className="settings-row">
                  <div className="settings-row-description">
                    {isEn ? "No Chronicle activity recorded in this timeline yet." : "当前时间线尚无活动记录。"}
                  </div>
                </div>
              ) : (
                groupedTimeline.map((dayGroup) => (
                  <div key={dayGroup.day} style={{ padding: "10px 14px", borderBottom: "1px solid var(--border-subtle)" }}>
                    <div style={{ fontWeight: 600, fontSize: 13, marginBottom: 8 }}>{dayGroup.day}</div>
                    {dayGroup.buckets.map(({ bucket, items }) => (
                      <div key={bucket} data-chronicle-bucket={bucket} style={{ marginBottom: 8 }}>
                        <div style={{ fontSize: 12, color: "var(--text-muted)", marginBottom: 4 }}>
                          {isEn ? BUCKET_LABELS[bucket].en : BUCKET_LABELS[bucket].zh} ({items.length})
                        </div>
                        {items.map((entry) => (
                          <div
                            key={entry.id}
                            style={{
                              display: "flex",
                              alignItems: "center",
                              justifyContent: "space-between",
                              gap: 8,
                              padding: "6px 0",
                            }}
                          >
                            <div>
                              <div style={{ fontSize: 13, fontWeight: 500 }}>
                                {entry.app} · {entry.title}
                              </div>
                              <div style={{ fontSize: 12, color: "var(--text-secondary)" }}>{entry.summary}</div>
                            </div>
                            <div style={{ display: "inline-flex", gap: 6 }}>
                              <button
                                type="button"
                                className="settings-text-button"
                                onClick={() => handleToggleAppRule(entry.app)}
                              >
                                {chronicle.apps.includes(entry.app)
                                  ? (isEn ? "Remove rule" : "移出名单")
                                  : (chronicle.filterMode === "exclude" ? (isEn ? "Exclude app" : "排除应用") : (isEn ? "Include app" : "加入白名单"))}
                              </button>
                              <button
                                type="button"
                                className="settings-icon-button"
                                aria-label={isEn ? "Delete timeline entry" : "删除该条记录"}
                                onClick={() => handleDeleteEntry(entry.id)}
                              >
                                <Trash2 size={14} />
                              </button>
                            </div>
                          </div>
                        ))}
                      </div>
                    ))}
                  </div>
                ))
              )}
            </div>
          </section>

          <section className="settings-group" data-testid="chronicle-rules-section">
            <h3 className="settings-group-title">{isEn ? "App & domain allowlist / blocklist" : "应用与域名白/黑名单"}</h3>
            <div className="settings-card">
              <div className="settings-row">
                <div className="settings-row-copy">
                  <div className="settings-row-title">{isEn ? "Filter mode" : "过滤模式"}</div>
                  <div className="settings-row-description">
                    {chronicle.filterMode === "exclude"
                      ? (isEn ? "Record all apps except those listed below." : "记录除下方名单外的所有应用与网站。")
                      : (isEn ? "Only record apps and domains listed below." : "仅记录下方白名单中的应用与网站。")}
                  </div>
                </div>
                <div className="settings-row-control">
                  <select
                    aria-label={isEn ? "Chronicle filter mode" : "过滤模式"}
                    className="settings-select"
                    value={chronicle.filterMode}
                    onChange={(event) => updateChronicle({ filterMode: event.target.value as "exclude" | "include" })}
                  >
                    <option value="exclude">{isEn ? "Blocklist (Exclude)" : "黑名单（排除）"}</option>
                    <option value="include">{isEn ? "Allowlist (Include only)" : "白名单（仅允许）"}</option>
                  </select>
                </div>
              </div>

              <div className="settings-row">
                <div className="settings-row-copy" style={{ width: "100%" }}>
                  <div className="settings-row-title">{isEn ? "Apps" : "应用规则"}</div>
                  <div style={{ display: "flex", gap: 6, marginTop: 6 }}>
                    <input
                      type="text"
                      aria-label={isEn ? "Add app name" : "添加应用名称"}
                      placeholder={isEn ? "e.g. 1Password, Slack" : "例如：1Password、Slack"}
                      value={newAppRule}
                      onChange={(event) => setNewAppRule(event.target.value)}
                    />
                    <button
                      type="button"
                      className="settings-action-button"
                      onClick={() => {
                        handleToggleAppRule(newAppRule);
                        setNewAppRule("");
                      }}
                    >
                      <Plus size={13} /> {isEn ? "Add" : "添加"}
                    </button>
                  </div>
                  {chronicle.apps.length > 0 && (
                    <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginTop: 8 }}>
                      {chronicle.apps.map((app) => (
                        <button
                          key={app}
                          type="button"
                          className="settings-action-button"
                          onClick={() => handleToggleAppRule(app)}
                        >
                          {app} ×
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              </div>

              <div className="settings-row">
                <div className="settings-row-copy" style={{ width: "100%" }}>
                  <div className="settings-row-title">{isEn ? "Domains" : "域名规则"}</div>
                  <div style={{ display: "flex", gap: 6, marginTop: 6 }}>
                    <input
                      type="text"
                      aria-label={isEn ? "Add domain" : "添加域名"}
                      placeholder="e.g. bank.example.com"
                      value={newDomainRule}
                      onChange={(event) => setNewDomainRule(event.target.value)}
                    />
                    <button type="button" className="settings-action-button" onClick={handleAddDomainRule}>
                      <Plus size={13} /> {isEn ? "Add" : "添加"}
                    </button>
                  </div>
                  {chronicle.domains.length > 0 && (
                    <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginTop: 8 }}>
                      {chronicle.domains.map((domain) => (
                        <button
                          key={domain}
                          type="button"
                          className="settings-action-button"
                          onClick={() => updateChronicle({ domains: chronicle.domains.filter((item) => item !== domain) })}
                        >
                          {domain} ×
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </div>
          </section>
        </>
      )}
    </div>
  );
}
