import { useI18n } from "../i18n";
import { useEffect, useRef } from "react";
import { Pencil } from "../lib/icons";
import { PromptSourceIcon } from "../lib/prompt-source-icons";
import { useAppStore } from "../stores";
import { MenuOverlay, type ComposerMenuLeadingItem } from "./MenuOverlay";
import type { InlineComposerReference } from "./composer-references";
import type { ComposerSuggestionSource } from "./RichComposerEditor";
import type { PluginContextRef } from "../stores/types";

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


export function ComposerAddMenu({ workspaceRoot, planMode, planAvailable, showGoal, goalAvailable, onFiles, onSketch, onRecordAudio, onRemoteFiles, onCaptureAppshot, onReferenceThread, onGoal, onPlan, onPlugin, onClose,
  query = "", source, composing = false, ownerKey, placement = "above", onSelectContext, onClearSuggestion, onSourceChange }: {
  workspaceRoot: string;
  planMode: boolean;
  planAvailable: boolean;
  showGoal: boolean;
  goalAvailable: boolean;
  onFiles: () => void;
  onSketch?: () => void;
  onRecordAudio?: () => void;
  onRemoteFiles?: () => void;
  onCaptureAppshot?: () => void;
  onReferenceThread?: () => void;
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
  const menu = useRef<HTMLDivElement>(null);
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
    const handleFocus = (event: FocusEvent) => {
      if (event.target !== focusOwner.current && !menu.current?.contains(event.target as Node)) close(false);
    };
    document.addEventListener("focusin", handleFocus);
    return () => document.removeEventListener("focusin", handleFocus);
  }, [onClose]);
  const choose = (action: () => void) => {
    if (closing.current) return;
    // L03S/eFVb clearReplacementRange before executing an action.
    onClearSuggestion?.();
    if (close(true)) action();
  };
  const leadingItems: ComposerMenuLeadingItem[] = source ? [] : [
    { type: "action", key: "context-action:pick-local-files", id: "files", label: tr("文件和文件夹"),
      searchTerms: ["files", "folders"], icon: <PromptSourceIcon icon="paperclip" />, action: onFiles },
    ...onRecordAudio ? [{ type: "action" as const, key: "context-action:record-audio", id: "audio", label: isEn ? "Audio" : "音频",
      detail: isEn ? "Record and send audio" : "录制并发送音频",
      searchTerms: ["audio", "record", "dictate", "音频", "录制", "录音"], icon: <RecordAudioIcon />, action: onRecordAudio }] : [],
    ...onRemoteFiles ? [{ type: "action" as const, key: "context-action:pick-remote-files", id: "remote-files", label: tr("添加远程文件"),
      searchTerms: ["remote files"], icon: <PromptSourceIcon icon="paperclip" />, action: onRemoteFiles }] : [],
    ...onCaptureAppshot ? [{ type: "action" as const, key: "context-action:capture-appshot", id: "appshot",
      label: isEn ? "Capture App Snapshot (Appshot)" : "截取应用窗口快照 (Appshot)",
      detail: isEn ? "Attach frontmost window context and screenshot" : "截取前台应用窗口上下文与截图",
      searchTerms: ["appshot", "screenshot", "window", "capture", "应用快照", "截屏"],
      icon: <PromptSourceIcon icon="paperclip" />, action: onCaptureAppshot }] : [],
    ...onReferenceThread ? [{ type: "action" as const, key: "composer.referenceThread", id: "reference-thread",
      label: isEn ? "Reference another chat" : "引用其他对话",
      detail: isEn ? "Attach another thread as cross-chat context" : "将其他对话作为跨对话上下文引用",
      searchTerms: ["thread", "chat", "reference", "conversation", "引用", "对话"],
      icon: <PromptSourceIcon icon="paperclip" />, action: onReferenceThread }] : [],
    ...showGoal ? [{ type: "action" as const, key: "command:goal", id: "goal", label: tr("目标"), detail: tr("设置持续追求的目标"),
      searchTerms: ["goal"], icon: <PromptSourceIcon icon="target" />, disabled: !goalAvailable, action: onGoal }] : [],
    { type: "action", key: "command:plan", id: "plan", label: tr("计划模式"), detail: planMode ? tr("关闭计划模式") : tr("开启计划模式"),
      searchTerms: ["plan"], icon: <PromptSourceIcon icon="lightbulb" />, disabled: !planAvailable, action: onPlan },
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
  return <div ref={menu}>
    <MenuOverlay open kind="mention" variant="add" filter={query} source={source} ownerKey={ownerKey}
      workspaceRoot={workspaceRoot} placement={placement} composing={composing} leadingItems={leadingItems}
      onSelect={selectContext} onLeadingItemSelect={item => {
        if (item.type === "submenu") onSourceChange?.(item.source);
        else choose(item.action);
      }} />
  </div>;
}
