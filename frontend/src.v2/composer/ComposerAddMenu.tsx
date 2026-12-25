import { useI18n, translateApp } from "../i18n";
import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { useCodeSourceThemeStyle } from "../shell/codeSourceTheme";
import { usePanelVisible } from "../shell/panelVisibility";
import { AppWindow, Folder, Globe, Pencil } from "../lib/icons";
import { PromptSourceIcon } from "../lib/prompt-source-icons";
import { useAppStore } from "../stores";
import { MenuOverlay, type ComposerMenuLeadingItem } from "./MenuOverlay";
import type { InlineComposerReference } from "./composer-references";
import type { ComposerSuggestionSource } from "./RichComposerEditor";
import type { PluginContextRef } from "../stores/types";

const RecordSkillIcon = () => (
  <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="1.4" />
    <circle cx="8" cy="8" r="2.8" fill="currentColor" />
  </svg>
);

// Codex context-action:record-audio uses wavelength-light-20 (hyKV.C).
const RecordAudioIcon = () => (
  <svg width="20" height="20" viewBox="0 0 20 20" fill="none" aria-hidden="true" data-source-icon="wavelength-light-20">
    <path d="M6.67188 2.67188c0.35937 0 0.65625 0.29687 0.65625 0.65625v13.34375c0 0.35937-0.29688 0.65625-0.65625 0.65625-0.375 0-0.67188-0.29688-0.67188-0.65625v-13.34375c0-0.35938 0.29688-0.65625 0.67188-0.65625z" fill="currentColor" />
    <path d="M13.32813 4.32813c0.375 0 0.67187 0.3125 0.67187 0.67187v10c0 0.375-0.29687 0.67188-0.67187 0.67188-0.35938 0-0.65625-0.29688-0.67187-0.67188v-10c0-0.35937 0.29687-0.67187 0.65625-0.67187z" fill="currentColor" />
    <path d="M10 6c0.375 0 0.67188 0.29688 0.67188 0.67188v6.65625c0 0.375-0.29688 0.67187-0.67188 0.67187-0.35937 0-0.67187-0.29688-0.67187-0.67187v-6.65625c0-0.375 0.3125-0.67188 0.67187-0.67188z" fill="currentColor" />
    <path d="M3.32813 7.67188c0.375 0 0.67187 0.3125 0.67187 0.67187v3.3125c0 0.375-0.29687 0.67188-0.67187 0.67188-0.35938 0-0.65625-0.29688-0.65625-0.67187v-3.3125c0-0.35937 0.29687-0.67187 0.65625-0.67187z" fill="currentColor" />
    <path d="M16.67188 7.67188c0.35937 0 0.65625 0.3125 0.65625 0.67187v3.3125c0 0.375-0.29688 0.67188-0.65625 0.67188-0.375 0-0.67188-0.29688-0.67188-0.67188v-3.3125c0-0.35937 0.29688-0.67187 0.67188-0.67187z" fill="currentColor" />
  </svg>
);

function startRecordSkillDraft(workspaceRoot: string, locale: string) {
  const state = useAppStore.getState();
  const prompt = locale === "en-US"
    ? "$skill-creator Help me record and package a reusable skill workflow step by step."
    : "$skill-creator 请帮我逐步录制并封装一个可复用的技能工作流。";
  state.startConversationDraft({
    forceNew: true,
    workspaceRoot: workspaceRoot || undefined,
    bindWorkspace: Boolean(workspaceRoot),
    appMode: state.appMode,
  });
  state.setDraft(prompt);
  useAppStore.setState({
    settingsOpen: false,
    skillsMarketplaceOpen: false,
    skillsMarketplaceReturnTarget: "app",
    skillsMarketplaceReturnSettingsTab: null,
  });
  const chat = state.panelSlots.find((slot) => slot.kind === "chat");
  if (chat) {
    const maximized = state.panelSlots.find((slot) => slot.maximized && slot.id !== chat.id);
    if (maximized) state.togglePanelMaximized(maximized.id);
    state.focusPanel(chat.id);
  } else {
    state.addPanel({ id: "main-chat", kind: "chat", label: translateApp("对话") });
  }
  window.requestAnimationFrame(() => window.dispatchEvent(new Event("composer:focus")));
}

export function ComposerAddMenu({ workspaceRoot, planMode, planAvailable, showGoal, goalAvailable, onFiles, onRecordAudio, onSketch, onRemoteFiles, onCaptureAppshot, onRecordSkill, onWorkInProject, onGoal, onPlan, onPlugin, onClose,
  query = "", source, composing = false, ownerKey, placement = "above", onSelectContext, onClearSuggestion, onSourceChange, triggerRef, surfaceRef }: {
  triggerRef?: React.RefObject<HTMLButtonElement>;
  surfaceRef?: React.RefObject<HTMLDivElement>;
  workspaceRoot: string;
  planMode: boolean;
  planAvailable: boolean;
  showGoal: boolean;
  goalAvailable: boolean;
  onFiles: () => void;
  onRecordAudio?: () => void;
  onSketch?: () => void;
  onRemoteFiles?: () => void;
  onCaptureAppshot?: () => void;
  onRecordSkill?: () => void;
  onWorkInProject?: () => void;
  onGoal: () => void;
  onPlan: () => void;
  onPlugin: (reference: PluginContextRef) => void;
  onClose: (restoreFocus: boolean) => void;
  query?: string;
  source?: ComposerSuggestionSource | null;
  composing?: boolean;
  ownerKey?: string;
  placement?: "above" | "below";
  onSelectContext?: (value: string, reference?: InlineComposerReference) => void;
  onClearSuggestion?: () => void;
  onSourceChange?: (source: ComposerSuggestionSource | null) => void;
}) {
  const { t: tr, locale } = useI18n();
  const isEn = locale === "en-US";
  const panelVisible = usePanelVisible();
  const theme = useCodeSourceThemeStyle();
  const codeTrigger = triggerRef?.current?.closest('[data-source-code-chat="true"]') ? triggerRef : undefined;
  const inlineMenu = useRef<HTMLDivElement>(null);
  const menu = codeTrigger && surfaceRef ? surfaceRef : inlineMenu;
  const focusOwner = useRef(document.activeElement);
  const closing = useRef(false);
  const close = (restoreFocus: boolean) => {
    if (closing.current) return false;
    closing.current = true;
    onClose(false);
    if (restoreFocus) window.dispatchEvent(new Event("composer:focus"));
    return true;
  };
  useEffect(() => {
    if (codeTrigger && !panelVisible) { close(false); return; }
    const handleFocus = (event: FocusEvent) => {
      if (event.target !== focusOwner.current && !menu.current?.contains(event.target as Node)) close(false);
    };
    document.addEventListener("focusin", handleFocus);
    return () => document.removeEventListener("focusin", handleFocus);
  }, [onClose, codeTrigger, panelVisible, menu]);
  const choose = (action: () => void) => {
    if (closing.current) return;
    // L03S/eFVb clearReplacementRange before executing an action.
    onClearSuggestion?.();
    if (close(true)) action();
  };
  const hasQuery = Boolean(query.trim());
  const leadingItems: ComposerMenuLeadingItem[] = source ? [] : [
    { type: "action", key: "context-action:pick-local-files", id: "files", label: tr("文件和文件夹"),
      searchTerms: ["files", "folders", "文件", "文件夹"], icon: <PromptSourceIcon icon="paperclip" />, action: onFiles },
    ...onRecordAudio ? [{ type: "action" as const, key: "context-action:record-audio", id: "audio", label: isEn ? "Audio" : "音频",
      detail: isEn ? "Record and send audio" : "录制并发送音频",
      searchTerms: ["audio", "record", "dictate", "音频", "录制", "录音"], icon: <RecordAudioIcon />, action: onRecordAudio }] : [],
    ...onRemoteFiles ? [{ type: "action" as const, key: "context-action:pick-remote-files", id: "remote-files", label: tr("添加远程文件"),
      searchTerms: ["remote files", "远程文件"], icon: <Globe size={15} />, action: onRemoteFiles }] : [],
    { type: "action", key: "context-action:capture-appshot", id: "appshot",
      label: isEn ? "Attach app snapshot" : "附加应用快照",
      detail: hasQuery ? (isEn ? "Attach frontmost window screenshot" : "截取前台应用窗口上下文与截图") : undefined,
      searchTerms: ["appshot", "screenshot", "window", "capture", "应用快照", "附加应用快照", "截屏"],
      icon: <AppWindow size={15} />,
      disabled: !onCaptureAppshot,
      action: () => { onCaptureAppshot?.(); } },
    { type: "action", key: "composer.workInProject", id: "work-in-project",
      label: isEn ? "Work in a project" : "在项目中使用 Work",
      detail: isEn ? "Choose a project for a new chat" : "为新聊天选择项目",
      searchTerms: ["project", "work", "workspace", "项目", "选择项目", "在项目中使用"],
      icon: <Folder size={15} />,
      action: onWorkInProject ?? (() => { window.dispatchEvent(new CustomEvent("composer:open-project-picker")); }) },
    ...showGoal ? [{ type: "action" as const, key: "command:goal", id: "goal", label: tr("目标"),
      detail: isEn ? "Set an ongoing goal" : "设置要持续追求的目标",
      searchTerms: ["goal", "目标"], icon: <PromptSourceIcon icon="target" />, disabled: !goalAvailable, action: onGoal }] : [],
    { type: "action", key: "command:plan", id: "plan", label: tr("计划模式"),
      detail: planMode ? tr("关闭计划模式") : tr("开启计划模式"),
      searchTerms: ["plan", "计划", "计划模式"], icon: <PromptSourceIcon icon="lightbulb" />, disabled: !planAvailable, action: onPlan },
    { type: "action", key: "composer.recordSkill", id: "record-skill",
      label: isEn ? "Record skill" : "录制技能",
      detail: hasQuery ? (isEn ? "Record and package a reusable skill workflow" : "录制并封装可复用的技能工作流") : undefined,
      searchTerms: ["record", "skill", "workflow", "录制", "技能", "录制技能"],
      icon: <RecordSkillIcon />,
      action: onRecordSkill ?? (() => startRecordSkillDraft(workspaceRoot, locale)) },
    ...onSketch ? [{ type: "action" as const, key: "command:sketch", id: "sketch",
      label: isEn ? "Sketch" : "绘图",
      detail: isEn ? "Draw a sketch" : "绘制草图",
      searchTerms: ["draw", "drawing", "sketch", "绘图", "绘制草图"],
      icon: <Pencil size={15} />, action: onSketch }] : [],
  ];
  const selectContext = (value: string, reference?: InlineComposerReference) => {
    if (!value) { close(true); return; }
    if (closing.current) return;
    if (onSelectContext) {
      // insertMention consumes the replacement range, including a typed trigger.
      onSelectContext(value, reference);
      close(true);
    } else if (reference?.kind === "plugin") choose(() => onPlugin(reference));
    else if (reference && reference.kind !== "skill") choose(() => useAppStore.getState().addSelectedMention(reference));
  };
  if (codeTrigger && !panelVisible) return null;
  const content = <div ref={menu} data-source-code-add-menu={codeTrigger ? "true" : undefined}
    data-source-code-theme={codeTrigger && theme ? "true" : undefined} style={codeTrigger ? theme : undefined}>
    <MenuOverlay open kind="mention" variant="add" filter={query} source={source} ownerKey={ownerKey}
      codeAddTrigger={codeTrigger}
      workspaceRoot={workspaceRoot} placement={placement} composing={composing} leadingItems={leadingItems}
      onSelect={selectContext} onLeadingItemSelect={item => {
        if (item.type === "submenu") onSourceChange?.(item.source);
        else choose(item.action);
      }} />
  </div>;
  return codeTrigger ? createPortal(content, document.body) : content;
}
