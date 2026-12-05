import { useI18n, type Translate, type TranslationKey } from "../i18n";
import { ArrowUp, Check, ChevronDown, ChevronRight, Folder, GitBranch, Globe, Laptop, ListChecks, RefreshCw, ShieldAlert, SlidersHorizontal, StopFill, TerminalSquare, X, Zap } from "../lib/icons";
import { lazy, memo, Suspense, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { GitBranchSwitcherMode } from "../overlays/GitBranchSwitcherModal";

const GitBranchSwitcherModal = lazy(() =>
  import("../overlays/GitBranchSwitcherModal").then((m) => ({ default: m.GitBranchSwitcherModal })),
);
const WorktreeEnvPopover = lazy(() =>
  import("./ComposerExtendedModals").then((m) => ({ default: m.WorktreeEnvPopover })),
);

const APPSHOT_CONSENT_KEY = "minicode:appshot-consent:v1";
const RECENT_MODEL_CONFIGS_KEY = "minicode:recent-model-configs:v1";
const LEGACY_MODEL_RE = /^(?:gpt-3\.5|gpt-4-0|gpt-4-32k|gpt-4-turbo-preview|claude-2|claude-3-opus|claude-3-sonnet|o1-preview|o1-mini)/i;
const NON_VISION_MODEL_RE = /^(?:deepseek-reasoner|o1-mini|o3-mini|codex-mini|gpt-3\.5)/i;

type RecentModelConfig = { model: string; effort?: EffortLevel };

function readRecentModelConfigs(): RecentModelConfig[] {
  try {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(RECENT_MODEL_CONFIGS_KEY) : null;
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is RecentModelConfig => typeof item?.model === "string" && item.model.trim().length > 0).slice(0, 4);
  } catch {
    return [];
  }
}

function recordRecentModelConfig(model: string, effort?: EffortLevel): void {
  const normalized = model.trim();
  if (!normalized) return;
  try {
    if (typeof localStorage === "undefined") return;
    const prev = readRecentModelConfigs().filter((item) => item.model !== normalized);
    const next = [{ model: normalized, ...(effort ? { effort } : {}) }, ...prev].slice(0, 4);
    localStorage.setItem(RECENT_MODEL_CONFIGS_KEY, JSON.stringify(next));
  } catch {
    // ignore storage errors
  }
}
import { applyServiceTierSetting, useServiceTier, type ServiceTierValue } from "./serviceTierState";
import { animate, AnimatePresence, motion, useMotionValue, useTransform } from "motion/react";
import type { SendButtonState } from "../lib/send-state";
import { useAppStore } from "../stores";
import { RealtimeComposerActions } from "./RealtimeComposerActions";
import { OfficialAccountIcon } from "../components/OfficialAccountIcon";
import { useOfficialAccounts } from "../hooks/useOfficialAccounts";
import { officialAgentUnavailableMessage, useOfficialAgentSelection } from "../hooks/useOfficialAgentSelection";
import { getWebSocket } from "../hooks/useWebSocket";
import { isOfficialAccountReady, type OfficialAgentConnection, type OfficialAgentQuota } from "../protocol/official-agents";
import { formatQuotaInlineChip, quotaWindowLabel, quotaDisplayPercent, useQuotaDisplayMode } from "../lib/official-quota";
import { sendClientCommand } from "../protocol/ws-outbox";
import { addPickedComposerAttachments, uploadComposerFiles, uploadComposerRemoteFiles } from "./uploads";
import type { EffortLevel, PermissionMode } from "../stores/types";
import { formatModelLabel } from "../lib/model-label";
import { reasoningEffortEnabled, reasoningEffortLabel } from "../lib/reasoning-effort-label";
import { UsageRing } from "../shell/UsageRing";
import { openSettings } from "../lib/settings-navigation";
import { selectableModelsForProvider } from "../lib/provider-models";
import { workspaceRootsEqual } from "../lib/workspace-path";
import { pushToast } from "../overlays/ToastContainer";
import { Button } from "../components/Button";
import { ComposerAddMenu } from "./ComposerAddMenu";
import { PromptSourceIcon } from "../lib/prompt-source-icons";
import { desktop, isDesktop, openExternal } from "../desktop/runtime";
import { useDesktopPreferences } from "../hooks/useDesktopPreferences";
import { capabilityFeatureEnabled } from "../protocol/capabilities";
import { Target } from "../lib/icons";
import { enterComposerGoalMode, updateThreadGoal } from "./goal-state";
import { editConversationDraftOfficialAccount, isConversationDraftMaterializing } from "../stores/conversation-drafts";
import { isConversationMessageAwaitingReceipt } from "../chat/sendChatMessage";
import { EffortBurst, EffortMaximumFill, EffortTrackParticles } from "./EffortTrackEffects";
import { CheckmarkLarge } from "../lib/codex-source-icons";
import type { ComposerContextSuggestion, ComposerSuggestionSource } from "./RichComposerEditor";
import type { InlineComposerReference } from "./composer-references";
import "./goal.css";

interface Props {
  sendState: SendButtonState;
  isStopping?: boolean;
  submitting?: boolean;
  onSend: () => void | Promise<void>;
  onStop?: () => void;
  compact?: boolean;
  /**
   * Minimal mode keeps the full-size textarea but hides the secondary control
   * row clutter (context ring and token usage).
   * Used by the Cowork landing page composer.
   */
  minimal?: boolean;
  contextSuggestions?: {
    state: ComposerContextSuggestion | null;
    ownerKey: string;
    toggle(forceOpen?: boolean): void;
    close(restoreFocus?: boolean): void;
    clear(): void;
    select(value: string, reference?: InlineComposerReference): void;
    setSource(source: ComposerSuggestionSource | null): void;
  };
}

const PERMISSION_MODES = [
  { id: "auto", label: "请求批准", icon: <PromptSourceIcon icon="approval-hand" size={18} />, description: "编辑外部文件和使用互联网时始终询问" },
  { id: "bypass", label: "完全访问", icon: <ShieldAlert size={18} />, description: "可不受限制地访问互联网和你电脑上的任何文件" },
] as const;
const PERMISSIONS_HELP_URL = "https://developers.openai.com/codex/concepts/sandboxing#how-you-control-it";
const openPermissionsHelp = () => isDesktop() ? openExternal(PERMISSIONS_HELP_URL) : window.open(PERMISSIONS_HELP_URL, "_blank", "noopener,noreferrer");

type EffortOption = {
  id: EffortLevel;
  label: string;
  description: string;
};
type ModelPickerView = "simple" | "advanced";

const KNOWN_EFFORT_DESCRIPTIONS: Record<string, TranslationKey> = {
  none: "关闭模型推理", off: "关闭模型推理", minimal: "最低推理强度", low: "低推理强度", medium: "中等推理强度",
  high: "高推理强度", xhigh: "极高推理强度", max: "最大推理强度", ultra: "Ultra 推理强度", persistent: "持久推理强度",
};

export const FooterRow = memo(({ sendState, isStopping = false, submitting = false, onSend, onStop, compact = false, minimal = false, contextSuggestions }: Props) => {
  const { t: tr, locale } = useI18n();
  const pick = (zh: string, en: string) => (locale === "en-US" ? en : zh);
  const [quotaMode] = useQuotaDisplayMode();
  const { preferences } = useDesktopPreferences();
  const permissionMode = useAppStore((s) => s.permissionMode);
  const agentMode = useAppStore((s) => s.agentMode);
  const goalMode = useAppStore((s) => s.goalMode && capabilityFeatureEnabled(s.runtimeCapabilities, "goals"));
  const setAgentMode = useAppStore((s) => s.setAgentMode);
  const effortLevel = useAppStore((s) => s.effortLevel);
  const conversationId = useAppStore((s) => s.conversationId);
  const serviceTier = useServiceTier(conversationId);
  const activeDraftId = useAppStore(s => s.activeConversationDraftId);
  const composerDraftsReady = useAppStore(s => s.composerDraftsReady);
  const draftContext = useAppStore(s => s.activeConversationDraftId ? s.conversationDrafts[s.activeConversationDraftId] : undefined);
  const materializing = useAppStore(isConversationDraftMaterializing);
  const draftControlsBusy = !composerDraftsReady || Boolean(activeDraftId && !draftContext
    || draftContext?.selectionLoading || draftContext?.preferencesLoading || draftContext?.materializing);
  const pendingConversationSwitchId = useAppStore((s) => s.pendingConversationSwitchId);
  const awaitingInputReceipt = useAppStore(s => Boolean(s.conversationId && isConversationMessageAwaitingReceipt(s.conversationId)));
  const modeControlsBusy = draftControlsBusy || materializing || submitting || awaitingInputReceipt || Boolean(pendingConversationSwitchId);
  const workingDirectory = useAppStore((s) => s.workingDirectory);
  const isConnected = useAppStore((s) => Boolean(s.isConnected));
  const workspaceOverlayHidden = useAppStore((s) => !s.modelsOpen && !s.settingsOpen && !s.skillsMarketplaceOpen && !s.projectsOpen);
  const officialAccounts = useOfficialAccounts(Boolean(isConnected && workspaceOverlayHidden));
  const officialSelection = useOfficialAgentSelection(Boolean(isConnected && workspaceOverlayHidden));
  const readyOfficialAccounts = useMemo(
    () => (officialAccounts.connections ?? []).filter(isOfficialAccountReady),
    [officialAccounts.connections],
  );
  const currentModel = useAppStore((s) => s.currentModel);
  const projectedDefaultModel = useAppStore((s) => s.defaultModelSelection);
  const modelSelectionMode = useAppStore((s) => s.modelSelectionMode);
  const availableModelOptions = useAppStore((s) => s.availableModelOptions);
  const defaultModelSelection = projectedDefaultModel && projectedDefaultModel.conversationId === (conversationId || "")
    && workspaceRootsEqual(projectedDefaultModel.workingDirectory, workingDirectory) ? projectedDefaultModel : null;
  const currentProvider = useAppStore((s) => s.currentProvider);
  const availableModels = useAppStore((s) => s.availableModels);
  const availableModelLabels = useAppStore((s) => s.availableModelLabels);
  const modelsSource = useAppStore((s) => s.modelsSource);
  const runtimeCapabilities = useAppStore((s) => s.runtimeCapabilities);
  const prMonitor = useAppStore((s) => s.prMonitor);
  const prStatusIssue = useAppStore((s) => s.prStatusIssue);
  const setPermissionMode = useAppStore((s) => s.setPermissionMode);
  const setEffortLevel = useAppStore((s) => s.setEffortLevel);
  const setModelSelection = useAppStore((s) => s.setModelSelection);
  const fileInputId = useId();
  const fileRef = useRef<HTMLInputElement>(null);
  const filePickerActive = useRef(false);
  useEffect(() => useAppStore.subscribe((state, previous) => {
    if (state.conversationId !== previous.conversationId || state.activeConversationDraftId !== previous.activeConversationDraftId || state.workingDirectory !== previous.workingDirectory
      || state.pendingConversationSwitchId !== previous.pendingConversationSwitchId
      || state.pendingConversationCreateId !== previous.pendingConversationCreateId) {
      filePickerActive.current = false;
      pickerController.current?.abort();
    }
  }), []);
  const pickerController = useRef<AbortController | null>(null);
  useEffect(() => () => { filePickerActive.current = false; pickerController.current?.abort(); }, []);
  const remoteHost = window.__MINICODE_RUNTIME__?.remoteHost;
  const [modelOpen, setModelOpen] = useState(false);
  const [modelView, setModelView] = useState<ModelPickerView>("simple");
  const [permissionOpen, setPermissionOpen] = useState(false);
  const [localAddOpen, setLocalAddOpen] = useState(false);
  const [branchSwitcherMode, setBranchSwitcherMode] = useState<GitBranchSwitcherMode | null>(null);
  const [worktreeEnvOpen, setWorktreeEnvOpen] = useState(false);
  const workspaceGit = useAppStore((s) => s.workspaceGit);
  const isMultiRootWorkspace = useAppStore((s) => {
    const roots = new Set<string>();
    if (s.workingDirectory) roots.add(s.workingDirectory);
    for (const c of s.conversations) {
      if (c.workspaceRoot) roots.add(c.workspaceRoot);
      if (roots.size > 1) return true;
    }
    return false;
  });
  const contextSuggestionsRef = useRef(contextSuggestions);
  contextSuggestionsRef.current = contextSuggestions;
  const addOpen = contextSuggestions ? Boolean(contextSuggestions.state) : localAddOpen;
  const addOpenRef = useRef(addOpen); addOpenRef.current = addOpen;
  const setAddOpen = (next: boolean | ((open: boolean) => boolean)) => {
    const bridge = contextSuggestionsRef.current;
    if (!bridge) { setLocalAddOpen(next); return; }
    const open = typeof next === "function" ? next(addOpenRef.current) : next;
    if (open) bridge.toggle(true);
    else bridge.close(false);
  };
  const footerRef = useRef<HTMLDivElement>(null);
  useEffect(() => { setAddOpen(false); setModelOpen(false); setModelView("simple"); setPermissionOpen(false); setWorktreeEnvOpen(false); }, [conversationId, activeDraftId, workingDirectory, pendingConversationSwitchId]);
  useEffect(() => {
    if (modelOpen) return;
    const timer = window.setTimeout(() => setModelView("simple"), 350);
    return () => window.clearTimeout(timer);
  }, [modelOpen]);
  useEffect(() => {
    const openAddMenu = () => { window.dispatchEvent(new Event("composer:focus")); setAddOpen(true); setModelOpen(false); setPermissionOpen(false); };
    const onAddFiles = () => { void openFilePicker(); };
    window.addEventListener("composer:open-add-menu", openAddMenu);
    window.addEventListener("composer:add-files", onAddFiles);
    return () => {
      window.removeEventListener("composer:open-add-menu", openAddMenu);
      window.removeEventListener("composer:add-files", onAddFiles);
    };
  }, []);
  const activeOfficialBinding = !conversationId && draftContext?.officialAccount
    ? {
        connection_id: draftContext.officialAccount.connectionId,
        provider: draftContext.officialAccount.provider,
        label: draftContext.officialAccount.label,
        model: draftContext.officialAccount.model,
        reasoning_effort: draftContext.officialAccount.reasoning_effort,
      }
    : officialSelection.selection?.binding ?? null;
  const officialUnavailableReason = conversationId ? officialSelection.selection?.unavailable_reason : null;
  const activeOfficialConnection = activeOfficialBinding
    ? officialAccounts.connections.find(conn => conn.id === activeOfficialBinding.connection_id) ?? null
    : null;
  const officialAvailableModels = activeOfficialBinding
    ? (conversationId ? (officialSelection.selection?.models ?? activeOfficialConnection?.models ?? []) : (activeOfficialConnection?.models ?? []))
    : [];
  const activeOfficialModel = activeOfficialBinding
    ? officialAvailableModels.find(item => item.id === activeOfficialBinding.model) ?? null
    : null;
  const officialDeclaredEffortLevels = normalizeCapabilityEffortLevels(activeOfficialModel?.reasoning_efforts);
  const officialDefaultEffort = normalizeCapabilityEffortLevels(
    activeOfficialModel?.default_reasoning_effort ? [activeOfficialModel.default_reasoning_effort] : [],
  )[0];
  const officialCurrentEffort = (normalizeCapabilityEffortLevels(
    activeOfficialBinding?.reasoning_effort ? [activeOfficialBinding.reasoning_effort] : [],
  )[0] || officialDefaultEffort || officialDeclaredEffortLevels[0] || "off") as EffortLevel;
  const activeModelKey = activeOfficialBinding
    ? `official:${activeOfficialBinding.connection_id}:${activeOfficialBinding.model}`
    : currentModel;
  const authoritativeEffort = activeOfficialBinding ? officialCurrentEffort : effortLevel;
  const [effortDraft, setEffortDraft] = useState<{ level: EffortLevel; model: string; owner: string | null | undefined; accepted: boolean } | null>(null);
  const effortRequest = useRef(0);
  const composerOwnerId = conversationId || activeDraftId;
  const displayedEffort = effortDraft?.model === activeModelKey && effortDraft.owner === composerOwnerId
    ? effortDraft.level : authoritativeEffort;
  useEffect(() => {
    if (effortDraft && (effortDraft.model !== activeModelKey || effortDraft.owner !== composerOwnerId
      || (effortDraft.accepted && effortDraft.level === authoritativeEffort))) setEffortDraft(null);
  }, [activeModelKey, composerOwnerId, authoritativeEffort, effortDraft]);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const permissionRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const close = (e: MouseEvent) => {
      const addOwner = contextSuggestionsRef.current ? footerRef.current?.closest(".composer-container") : footerRef.current;
      if (addOpen && !addOwner?.contains(e.target as Node)) setAddOpen(false);
      if (modelOpen && dropdownRef.current && !dropdownRef.current.contains(e.target as Node)) {
        setModelOpen(false);
      }
      if (permissionOpen && permissionRef.current && !permissionRef.current.contains(e.target as Node)) setPermissionOpen(false);
    };
    document.addEventListener("mousedown", close);
    const closeModelOnFocusOutside = (event: FocusEvent) => {
      if (modelOpen && dropdownRef.current && !dropdownRef.current.contains(event.target as Node)) setModelOpen(false);
    };
    const closeModelOnWindowBlur = () => { if (modelOpen) setModelOpen(false); };
    document.addEventListener("focusin", closeModelOnFocusOutside);
    window.addEventListener("blur", closeModelOnWindowBlur);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("focusin", closeModelOnFocusOutside);
      window.removeEventListener("blur", closeModelOnWindowBlur);
    };
  }, [modelOpen, permissionOpen, addOpen]);

  useEffect(() => {
    const root = permissionOpen ? permissionRef.current : null;
    if (!root) return;
    const trigger = root.querySelector<HTMLButtonElement>(':scope > button[aria-expanded]');
    const options = () => Array.from(root.querySelectorAll<HTMLElement>('[role="option"]:not(:disabled)'));
    queueMicrotask(() => {
      const items = options();
      const selected = items.find((item) => item.getAttribute("aria-selected") === "true") ?? items[0];
      selected?.focus({ preventScroll: true });
    });
    const handleMenuKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setPermissionOpen(false);
        queueMicrotask(() => trigger?.focus({ preventScroll: true }));
        return;
      }
      const items = options();
      if (!items.length) return;
      const current = items.indexOf(document.activeElement as HTMLElement);
      if (event.key === "Tab") {
        event.preventDefault(); event.stopPropagation();
        const step = event.shiftKey ? -1 : 1;
        const next = current < 0 ? (step > 0 ? 0 : items.length - 1) : Math.max(0, Math.min(items.length - 1, current + step));
        items[next].focus();
        return;
      }
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        event.stopPropagation();
        const next = current < 0 ? event.key === "ArrowDown" ? 0 : items.length - 1
          : Math.max(0, Math.min(items.length - 1, current + (event.key === "ArrowDown" ? 1 : -1)));
        items[next].focus();
      } else if (event.key === "Home" || event.key === "End") {
        event.preventDefault();
        event.stopPropagation();
        items[event.key === "Home" ? 0 : items.length - 1].focus();
      }
    };
    root.addEventListener("keydown", handleMenuKeyDown);
    return () => root.removeEventListener("keydown", handleMenuKeyDown);
  }, [permissionOpen]);

  useEffect(() => {
    const openModelMenu = (event: Event) => {
      const requestedView = (event as CustomEvent<{ view?: ModelPickerView }>).detail?.view;
      setAddOpen(false);
      setPermissionOpen(false);
      if (requestedView === "advanced" || requestedView === "simple") {
        setModelView(requestedView);
      }
      setModelOpen(true);
    };
    const openPermissionMenu = () => {
      setModelOpen(false);
      setPermissionOpen(true);
    };
    document.addEventListener("open-model-menu", openModelMenu);
    document.addEventListener("open-permission-menu", openPermissionMenu);
    return () => {
      document.removeEventListener("open-model-menu", openModelMenu);
      document.removeEventListener("open-permission-menu", openPermissionMenu);
    };
  }, []);

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files) return;
    const selected = Array.from(files);
    const accepted = filePickerActive.current;
    filePickerActive.current = false;
    e.target.value = "";
    if (accepted) uploadComposerFiles(selected);
  };

  const openFilePicker = async (event?: React.MouseEvent | React.KeyboardEvent) => {
    event?.preventDefault();
    event?.stopPropagation();
    pickerController.current?.abort();
    pickerController.current = null;
    filePickerActive.current = true;
    if (!isDesktop()) {
      fileRef.current?.click();
      return;
    }
    const controller = new AbortController();
    pickerController.current = controller;
    try {
      const picked = await desktop()!.attachments.pickFiles(tr("文件和文件夹"));
      if (!controller.signal.aborted && filePickerActive.current && picked.length) addPickedComposerAttachments(picked);
    } catch (error) {
      if (!controller.signal.aborted) pushToast(error instanceof Error ? error.message : String(error), "error");
    } finally {
      if (pickerController.current === controller) { pickerController.current = null; filePickerActive.current = false; }
    }
  };

  const openRemoteFilePicker = async () => {
    pickerController.current?.abort();
    const controller = new AbortController();
    pickerController.current = controller;
    filePickerActive.current = true;
    try {
      const [{ showRemoteFilePicker }, { remoteDirectoryEntries }] = await Promise.all([
        import("../overlays/RemoteFilePicker"), import("../desktop/runtime"),
      ]);
      if (controller.signal.aborted) return;
      const paths = await showRemoteFilePicker({ initialDirectoryPath: workingDirectory || remoteHost!.home,
        platform: remoteHost!.platform, listDirectory: path => remoteDirectoryEntries(path, false), signal: controller.signal });
      if (!controller.signal.aborted && filePickerActive.current && paths?.length) uploadComposerRemoteFiles(paths);
    } catch (error) {
      if (!controller.signal.aborted) pushToast(error instanceof Error ? error.message : String(error), "error");
    } finally {
      if (pickerController.current === controller) { pickerController.current = null; filePickerActive.current = false; }
    }
  };

  const editGoal = () => {
    enterComposerGoalMode();
    window.dispatchEvent(new Event("composer:focus"));
  };

  const togglePlanMode = () => {
    const owner = useAppStore.getState();
    if (modeControlsBusy || isConversationDraftMaterializing(owner)
      || (owner.conversationId && isConversationMessageAwaitingReceipt(owner.conversationId))) return;
    if (owner.agentMode === "plan") { void owner.setAgentMode("build"); return; }
    useAppStore.setState({ goalMode: false });
    if (owner.activeGoal && owner.conversationId && capabilityFeatureEnabled(owner.runtimeCapabilities, "goals")) {
      void updateThreadGoal(owner.conversationId, "clear")
        .catch(error => pushToast(error instanceof Error ? error.message : tr("目标操作失败"), "error"));
    }
    void owner.setAgentMode("plan");
    window.dispatchEvent(new Event("composer:focus"));
  };

  const selectServiceTier = async (nextTier: ServiceTierValue) => {
    if (activeOfficialBinding) return;
    const ownerId = useAppStore.getState().conversationId;
    const result = await applyServiceTierSetting(nextTier, ownerId);
    if (!result.ok && result.message) {
      pushToast(result.message, "error");
    }
  };

  const toggleFastMode = () => {
    if (activeOfficialBinding || Boolean(pendingConversationSwitchId) || draftControlsBusy) return;
    const nextTier: ServiceTierValue = serviceTier === "fast" ? "" : "fast";
    void selectServiceTier(nextTier);
  };

  const shortcutHandlersRef = useRef<{
    togglePlanMode: () => void;
    toggleFastMode: () => void;
    stepEffort: (direction: number, wrap: boolean) => void;
  }>({
    togglePlanMode: () => {},
    toggleFastMode: () => {},
    stepEffort: () => {},
  });

  useEffect(() => {
    const onTogglePlan = () => shortcutHandlersRef.current.togglePlanMode();
    const onToggleFast = () => shortcutHandlersRef.current.toggleFastMode();
    const onStepEffort = (event: Event) => {
      const detail = (event as CustomEvent<{ direction?: number; wrap?: boolean }>).detail;
      shortcutHandlersRef.current.stepEffort(detail?.direction === -1 ? -1 : 1, Boolean(detail?.wrap));
    };
    window.addEventListener("composer:toggle-plan-mode", onTogglePlan);
    window.addEventListener("composer:toggle-fast-mode", onToggleFast);
    window.addEventListener("composer:step-reasoning-effort", onStepEffort);
    return () => {
      window.removeEventListener("composer:toggle-plan-mode", onTogglePlan);
      window.removeEventListener("composer:toggle-fast-mode", onToggleFast);
      window.removeEventListener("composer:step-reasoning-effort", onStepEffort);
    };
  }, []);

  const clearGoalMode = () => {
    const owner = useAppStore.getState();
    if (modeControlsBusy || isConversationDraftMaterializing(owner)
      || (owner.conversationId && isConversationMessageAwaitingReceipt(owner.conversationId))) return;
    useAppStore.setState({ goalMode: false });
    if (owner.activeGoal && owner.conversationId) void updateThreadGoal(owner.conversationId, "clear")
      .catch(error => pushToast(error instanceof Error ? error.message : tr("目标操作失败"), "error"));
    window.dispatchEvent(new Event("composer:focus"));
  };

  const confirmUltraWithFullAccess = async (level: EffortLevel | undefined, owner: ReturnType<typeof useAppStore.getState>) => {
    if (level !== "ultra" || owner.effortLevel === "ultra" || owner.permissionMode !== "bypass") return true;
    const fallback = owner.runtimeCapabilities?.permission?.available_modes?.find(mode => mode !== "bypass");
    const { showChoice } = await import("../overlays/DialogService");
    const choice = await showChoice({ title: tr("要将 Ultra 与完全访问搭配使用吗？"), titleIcon: <ShieldAlert size={17} />,
      message: fallback ? tr("开启 Ultra 和完全访问后，MiniCode 可在未经询问的前提下运行命令、联网检索、编辑电脑内任意路径文件，同时启用深度推理。你可切换至管控更严格的权限模式，或使用完全访问。")
        : tr("开启 Ultra 和完全访问后，MiniCode 可在未经询问的前提下运行命令、联网检索、编辑电脑内任意路径文件，同时启用深度推理。目前没有可用的更严格权限模式。"),
      confirmLabel: tr("使用完全访问"), cancelLabel: tr("继续"), cancelDisabled: !fallback, danger: true });
    const current = useAppStore.getState();
    if (choice === null || current.conversationId !== owner.conversationId || current.activeConversationDraftId !== owner.activeConversationDraftId || !workspaceRootsEqual(current.workingDirectory, owner.workingDirectory)) return false;
    if (choice === false && (!fallback || !await setPermissionMode(fallback))) return false;
    const after = useAppStore.getState();
    return after.conversationId === owner.conversationId && after.activeConversationDraftId === owner.activeConversationDraftId && workspaceRootsEqual(after.workingDirectory, owner.workingDirectory);
  };

  const switchModel = async (selection: { mode: "model"; model: string } | { mode: "default" }) => {
    const owner = useAppStore.getState();
    const isCurrentSelection = !activeOfficialBinding && selection.mode === owner.modelSelectionMode
      && (selection.mode === "default" || selection.model === owner.currentModel);
    if (!isCurrentSelection) {
      const targetModelId = selection.mode === "model" ? selection.model : (defaultModelSelection?.model ?? "");
      const hasImageAttachment = owner.attachments.some((item) => item.type.startsWith("image/"));
      if (hasImageAttachment && targetModelId && NON_VISION_MODEL_RE.test(targetModelId)) {
        const { showConfirm } = await import("../overlays/DialogService");
        const ok = await showConfirm({
          title: pick("所选模型不支持图片输入", "Selected model does not support image inputs"),
          message: pick(
            `当前消息已附加图片，但模型「${targetModelId}」不支持视觉输入。继续切换后图片附件可能无法被模型解析，是否仍要切换？`,
            `This draft includes image attachments, but "${targetModelId}" does not support vision inputs. Switch anyway?`,
          ),
          confirmLabel: pick("仍要切换", "Switch anyway"),
          cancelLabel: pick("取消", "Cancel"),
        });
        if (!ok) return;
      }
      const option = selection.mode === "model" ? availableModelOptions.find(option => option.model === selection.model) : null;
      const nextEffort = selection.mode === "default" ? defaultModelSelection?.reasoningEffort
        : option?.reasoningEffortLevels.includes(owner.effortLevel) ? owner.effortLevel : option?.defaultReasoningEffort;
      if (!await confirmUltraWithFullAccess(nextEffort, owner)) return;
      const admitted = useAppStore.getState();
      if (admitted.conversationId !== owner.conversationId || admitted.activeConversationDraftId !== owner.activeConversationDraftId || !workspaceRootsEqual(admitted.workingDirectory, owner.workingDirectory)) return;
      if (activeOfficialBinding) {
        if (!admitted.conversationId && admitted.activeConversationDraftId) {
          editConversationDraftOfficialAccount(null, admitted.activeConversationDraftId);
        } else if (admitted.conversationId) {
          if (!await officialSelection.unbind()) return;
        }
      }
      if (!await setModelSelection(selection)) return;
      if (selection.mode === "model") recordRecentModelConfig(selection.model, nextEffort);
      if (owner.conversationId && owner.messages.length > 0) {
        pushToast(
          pick(
            "已在对话中途切换模型，后续回复将使用新模型并继承当前上下文。",
            "Model switched mid-conversation. Future turns will use the new model with existing context.",
          ),
          "info",
          3500,
        );
      }
    }
    const current = useAppStore.getState();
    if (current.conversationId !== owner.conversationId || current.activeConversationDraftId !== owner.activeConversationDraftId || !workspaceRootsEqual(current.workingDirectory, owner.workingDirectory)) return;
    const capabilities = current.runtimeCapabilities?.provider_capabilities;
    const selectedOption = current.availableModelOptions.find(option => option.model === current.currentModel);
    const selectedLevels = selectedOption
      ? normalizeCapabilityEffortLevels(selectedOption.reasoningEffortLevels)
      : normalizeCapabilityEffortLevels(capabilities?.reasoning_effort_levels);
    const visibleLevels = selectedLevels.filter(level => preferences?.enabledReasoningEfforts === undefined
      || reasoningEffortEnabled(preferences.enabledReasoningEfforts, level));
    const hasEffort = (capabilities?.model === undefined || capabilities.model === current.currentModel)
      && capabilityBool(capabilities?.reasoning_effort_supported ?? capabilities?.reasoning_effort)
      && visibleLevels.length > 1 && visibleLevels.includes(current.effortLevel);
    setModelView(hasEffort ? "simple" : "advanced");
  };

  const switchEffort = async (level: EffortLevel) => {
    if (level === displayedEffort) return;
    const owner = useAppStore.getState();
    const request = ++effortRequest.current;
    const draft = { level, model: activeModelKey, owner: composerOwnerId, accepted: false };
    setEffortDraft(draft);
    if (activeOfficialBinding) {
      if (!owner.conversationId && owner.activeConversationDraftId && owner.conversationDrafts[owner.activeConversationDraftId]?.officialAccount) {
        editConversationDraftOfficialAccount(
          { ...owner.conversationDrafts[owner.activeConversationDraftId]!.officialAccount!, reasoning_effort: level },
          owner.activeConversationDraftId,
        );
        if (request === effortRequest.current) setEffortDraft({ ...draft, accepted: true });
        return;
      }
      await officialSelection.select(activeOfficialBinding.model, level);
      if (request === effortRequest.current) setEffortDraft({ ...draft, accepted: true });
      return;
    }
    if (!await confirmUltraWithFullAccess(level, owner)) {
      if (request === effortRequest.current) setEffortDraft(null);
      return;
    }
    const admitted = useAppStore.getState();
    if (admitted.conversationId !== owner.conversationId || admitted.activeConversationDraftId !== owner.activeConversationDraftId || !workspaceRootsEqual(admitted.workingDirectory, owner.workingDirectory)) {
      if (request === effortRequest.current) setEffortDraft(null);
      return;
    }
    const accepted = await setEffortLevel(level);
    if (request === effortRequest.current) setEffortDraft(accepted ? { ...draft, accepted: true } : null);
  };

  const selectOfficialModel = async (connection: OfficialAgentConnection, modelId: string) => {
    const owner = useAppStore.getState();
    const targetModel = connection.models.find(item => item.id === modelId);
    const levels = normalizeCapabilityEffortLevels(targetModel?.reasoning_efforts);
    const visibleLevels = levels.filter(level => preferences?.enabledReasoningEfforts === undefined
      || reasoningEffortEnabled(preferences.enabledReasoningEfforts, level));
    const preferredEffort = normalizeCapabilityEffortLevels(
      targetModel?.default_reasoning_effort ? [targetModel.default_reasoning_effort] : [],
    )[0];
    const sameModelExisting = activeOfficialBinding?.connection_id === connection.id && activeOfficialBinding.model === modelId
      ? activeOfficialBinding.reasoning_effort
      : undefined;
    const nextEffort = (sameModelExisting && levels.includes(sameModelExisting as EffortLevel) ? sameModelExisting : undefined)
      ?? (preferredEffort && levels.includes(preferredEffort) ? preferredEffort : levels[0]);
    if (!owner.conversationId) {
      editConversationDraftOfficialAccount({
        connectionId: connection.id,
        provider: connection.provider,
        label: connection.name || connection.provider,
        model: modelId,
        ...(nextEffort ? { reasoning_effort: nextEffort } : {}),
      }, owner.activeConversationDraftId ?? undefined);
    } else {
      if (!getWebSocket()?.sessionId) {
        pushToast(tr("无法切换订阅账号：当前未连接到会话"), "warning");
        return;
      }
      const ok = await officialSelection.rebind(connection.id, modelId, nextEffort ?? null);
      if (!ok) {
        if (useAppStore.getState().isStreaming) {
          pushToast(tr("正在生成回复，完成后再切换订阅账号"), "warning");
        }
        return;
      }
      if (owner.messages.length > 0) {
        pushToast(
          pick(
            "已在对话中途切换订阅账号/模型，后续回复将使用新配置。",
            "Switched subscription account/model mid-conversation. Subsequent turns will use the new configuration.",
          ),
          "info",
          3500,
        );
      }
    }
    const current = useAppStore.getState();
    if (current.conversationId !== owner.conversationId || current.activeConversationDraftId !== owner.activeConversationDraftId
      || !workspaceRootsEqual(current.workingDirectory, owner.workingDirectory)) return;
    if (visibleLevels.length > 1) setModelView("simple");
    else setModelOpen(false);
  };

  const switchPermissionMode = async (mode: PermissionMode) => {
    const owner = useAppStore.getState();
    if (mode === "bypass") {
      setPermissionOpen(false);
      const { showConfirm } = await import("../overlays/DialogService");
      const ok = await showConfirm({
        title: tr("要开启完全访问吗？"),
        titleIcon: <ShieldAlert size={17} />,
        message: <FullAccessDetails tr={tr} ultra={owner.effortLevel === "ultra"} isEn={locale === "en-US"} />,
        confirmLabel: tr("确认"),
        cancelLabel: tr("取消"),
        danger: true,
      });
      if (!ok) return;
    }
    const current = useAppStore.getState();
    if (current.conversationId !== owner.conversationId
      || current.activeConversationDraftId !== owner.activeConversationDraftId
      || !workspaceRootsEqual(current.workingDirectory, owner.workingDirectory)) {
      pushToast(tr("会话或工作区已切换，未应用原完全访问确认；请重新选择权限。"), "warning");
      return;
    }
    await setPermissionMode(mode);
    setPermissionOpen(false);
    queueMicrotask(() => permissionRef.current?.querySelector<HTMLButtonElement>(':scope > button')?.focus());
  };

  const togglePRAutomation = async (key: "autoFix" | "autoMerge") => {
    if (!prMonitor) return;
    const owner = useAppStore.getState();
    const next = !prMonitor[key];
    if (next) {
      const label = key === "autoFix" ? tr("自动修复") : tr("自动合并");
      const { showConfirm } = await import("../overlays/DialogService");
      const ok = await showConfirm({
        title: tr("开启{label}？", { label }),
        message: tr("{label}会在当前项目中持续生效；代码写入仍遵循当前权限策略。", { label }),
        confirmLabel: tr("开启"),
      });
      if (!ok) return;
    }
    const current = useAppStore.getState();
    if (current.conversationId !== owner.conversationId
      || !workspaceRootsEqual(current.workingDirectory, owner.workingDirectory)
      || current.prMonitor?.prNumber !== prMonitor.prNumber
      || current.prMonitor?.prUrl !== prMonitor.prUrl) {
      pushToast(tr("会话、工作区或 PR 已变化，原自动化确认已取消；请重新选择。"), "warning");
      return;
    }
    const automationKey = key === "autoFix" ? "auto_fix" : "auto_merge";
    const scope = {
      ...(owner.conversationId ? { conversation_id: owner.conversationId } : {}),
      workspace_root: owner.workingDirectory,
    };
    // git.pr_status is the semantic projection; admission alone does not enable automation.
    sendClientCommand({ type: "git.pr_automation.set", ...scope, [automationKey]: next,
      ...(key === "autoMerge" ? { expected_pr_number: prMonitor.prNumber, expected_branch: owner.workspaceGit?.branch || "" } : {}),
    });
  };

  const modelLabel = activeOfficialBinding
    ? formatModelLabel(activeOfficialModel?.name || activeOfficialBinding.model || activeOfficialBinding.label || tr("默认模型"))
    : formatModelLabel(availableModelLabels[currentModel] || currentModel, tr("选择模型"));
  const activeOfficialSourceLabel = activeOfficialBinding ? (activeOfficialConnection?.name || activeOfficialBinding.label) : "";
  const modelBaseTitle = activeOfficialSourceLabel
    ? `${activeOfficialSourceLabel} · ${activeOfficialModel?.name || activeOfficialBinding?.model || modelLabel}`
    : (currentModel || tr("选择模型"));
  const selectableModels = selectableModelsForProvider(
    availableModels,
    currentModel,
    currentProvider,
    modelsSource,
  );
  const unavailableMessage = officialUnavailableReason ? officialAgentUnavailableMessage(officialUnavailableReason) : "";
  const disabledReason = sendState === "disabled" && !currentModel.trim() && !activeOfficialBinding ? tr("请先选择模型再发送") : undefined;

  const permLabel = permissionLabel(permissionMode, tr);
  const permissionIcon = permissionMode === "bypass" ? <ShieldAlert size={16} /> : <PromptSourceIcon icon="hand-light-16" />;
  const availablePermissionModes = runtimeCapabilities?.permission?.available_modes;
  const defaultPermissionMode = permissionMode !== "bypass" && availablePermissionModes?.includes(permissionMode)
    ? permissionMode : availablePermissionModes?.find(mode => mode !== "bypass");
  const providerCapabilities = runtimeCapabilities?.provider_capabilities;
  const capabilityEffortLevels = normalizeCapabilityEffortLevels(
    providerCapabilities?.reasoning_effort_levels,
  );
  const selectedModelOption = availableModelOptions.find(option => option.model === currentModel);
  // The provider capability ladder can describe the adapter in general. The
  // model catalog is the authoritative per-model contract; when it declares
  // no effort levels, keep the composer focused on model selection instead of
  // presenting a retained level that this model cannot use.
  const modelEffortLevels = activeOfficialBinding
    ? officialDeclaredEffortLevels
    : selectedModelOption
      ? normalizeCapabilityEffortLevels(selectedModelOption.reasoningEffortLevels)
      : capabilityEffortLevels;
  const supportsReasoningEffort = activeOfficialBinding
    ? officialDeclaredEffortLevels.length > 0
    : (providerCapabilities?.model === undefined || providerCapabilities.model === currentModel)
      && capabilityBool(
      providerCapabilities?.reasoning_effort_supported ?? providerCapabilities?.reasoning_effort,
    ) && modelEffortLevels.length > 0;
  const visibleReasoningEfforts = preferences?.enabledReasoningEfforts;
  const composerEffortLevels = modelEffortLevels.filter(level => visibleReasoningEfforts === undefined
    || reasoningEffortEnabled(visibleReasoningEfforts, level));
  const effortOptions = supportsReasoningEffort
    ? composerEffortLevels.map((level) => {
      const option = effortOption(level, tr);
      const wireMap = providerCapabilities?.reasoning_effort_wire_map as Record<string, string> | undefined;
      return level === "ultra" && wireMap?.ultra
        ? { ...option, description: tr("主动多智能体协作；模型请求使用{effort}推理", { effort: effortOption(wireMap.ultra, tr).label }) }
        : option;
    })
    : [];
  // The pill must show the level the user is actually on. Substituting a
  // declared default (the old `?? medium` fallback) reported 中 for a session
  // configured at `minimal`, put the checkmark on the wrong row, and left the
  // real level unreachable from the menu.
  const effortIsDeclared = modelEffortLevels.includes(displayedEffort);
  const showReasoningEffort = supportsReasoningEffort && effortIsDeclared && composerEffortLevels.length > 1;
  const selectedEffort = effortOptions.find((option) => option.id === displayedEffort)
    ?? effortOption(displayedEffort, tr);
  const effortTitle = tr("选择推理强度");
  const effortLabel = selectedEffort.label;
  const canShowEffortPanel = supportsReasoningEffort && effortIsDeclared && modelEffortLevels.length > 1 && effortOptions.length > 0;
  const activeModelView = canShowEffortPanel ? modelView : "advanced";
  shortcutHandlersRef.current = {
    togglePlanMode,
    toggleFastMode,
    stepEffort: (direction: number, wrap: boolean) => {
      if (!supportsReasoningEffort || composerEffortLevels.length < 2) return;
      const index = composerEffortLevels.indexOf(displayedEffort);
      const current = index >= 0 ? index : 0;
      const rawNext = current + direction;
      const nextIndex = wrap
        ? (rawNext + composerEffortLevels.length) % composerEffortLevels.length
        : Math.max(0, Math.min(composerEffortLevels.length - 1, rawNext));
      const nextLevel = composerEffortLevels[nextIndex];
      if (nextLevel && nextLevel !== displayedEffort) {
        void switchEffort(nextLevel);
      }
    },
  };
  const serviceTierLabel = serviceTier === "fast"
    ? pick("快速", "Fast")
    : serviceTier === "flex"
      ? "Flex"
      : "";
  const closeModelMenu = () => {
    setModelOpen(false);
    queueMicrotask(() => dropdownRef.current?.querySelector<HTMLButtonElement>(':scope > button')?.focus({ preventScroll: true }));
  };

  const captureAppshotFromMenu = () => {
    const api = desktop()?.appshots;
    if (!api) {
      pushToast(pick("应用快照仅可在桌面端使用。", "Appshot capture is available in MiniCode Desktop."), "info");
      return;
    }
    void (async () => {
      let consented = false;
      try {
        consented = typeof localStorage !== "undefined" && localStorage.getItem(APPSHOT_CONSENT_KEY) === "accepted";
      } catch {
        consented = false;
      }
      if (!consented) {
        const { showConfirm } = await import("../overlays/DialogService");
        const ok = await showConfirm({
          title: pick("首次使用应用窗口快照 (Appshot)", "Allow App Snapshot (Appshot) capture?"),
          message: pick(
            "Appshot 会截取当前前台应用窗口的画面与可访问上下文，并将其附加到本次消息中。仅在您主动触发时截取，是否继续？",
            "Appshot captures the frontmost application window screenshot and accessibility context to attach to this message. Capture only runs when you trigger it. Continue?",
          ),
          confirmLabel: pick("同意并截取", "Allow & capture"),
          cancelLabel: pick("取消", "Cancel"),
        });
        if (!ok) return;
        try {
          localStorage.setItem(APPSHOT_CONSENT_KEY, "accepted");
        } catch {
          // ignore storage errors
        }
      }
      const { attachFrontmostAppshotWithOutcome } = await import("../desktop/AppshotsBridge");
      const outcome = await attachFrontmostAppshotWithOutcome(api, tr);
      if (outcome === "cancelled") {
        pushToast(pick("未检测到可截取的前台应用窗口，或已被取消。", "No frontmost application window available or capture was cancelled."), "info");
      }
    })().catch((error) => pushToast(error instanceof Error ? error.message : String(error), "error"));
  };
  const appshotMenuAvailable = isDesktop() && typeof desktop()?.appshots?.capture === "function";

  return (
    <div ref={footerRef} className="flex flex-col gap-0" style={{ position: "relative" }}>
      {addOpen && <ComposerAddMenu key={contextSuggestions?.ownerKey} workspaceRoot={workingDirectory} planMode={agentMode === "plan"} planAvailable={!modeControlsBusy}
        showGoal={capabilityFeatureEnabled(runtimeCapabilities, "goals")} goalAvailable={!modeControlsBusy}
        onFiles={openFilePicker}
        onPhotos={() => window.dispatchEvent(new Event("composer:add-photos"))}
        onSketch={() => window.dispatchEvent(new Event("composer:open-sketch"))}
        onRecordAudio={() => window.dispatchEvent(new Event("composer:toggle-audio-record"))}
        onRemoteFiles={remoteHost ? () => void openRemoteFilePicker() : undefined}
        onCaptureAppshot={appshotMenuAvailable ? captureAppshotFromMenu : undefined}
        onReferenceThread={() => window.dispatchEvent(new Event("composer:open-thread-reference-picker"))}
        onGoal={() => void editGoal()} onPlan={togglePlanMode}
        onPlugin={reference => useAppStore.getState().addSelectedMention(reference)}
        query={contextSuggestions?.state?.query} source={contextSuggestions?.state?.source}
        composing={contextSuggestions?.state?.composing} ownerKey={contextSuggestions?.ownerKey}
        placement={minimal ? "below" : "above"}
        onSelectContext={contextSuggestions?.select} onClearSuggestion={contextSuggestions?.clear}
        onSourceChange={contextSuggestions?.setSource}
        onClose={restoreFocus => { setAddOpen(false); if (restoreFocus) window.dispatchEvent(new Event("composer:focus")); }} />}
      {prMonitor && (
        <div style={prMonitorStyle(prMonitor.ciStatus)}>
          <span className={prMonitor.ciStatus === "running" ? "thinking-pulse-dot" : undefined} style={prDotStyle(prMonitor.ciStatus)} />
          <span className="font-semibold" style={{ color: "var(--text-primary)" }}>PR #{prMonitor.prNumber}</span>
          <span style={{ color: "var(--text-muted)" }}>{tr("检查：")}{ciStatusLabel(prMonitor.ciStatus, tr)}</span>
          {prMonitor.failedChecks && prMonitor.failedChecks.length > 0 && (
            <span style={{ color: "var(--state-danger)" }}>{prMonitor.failedChecks.length} {tr("项失败")}</span>
          )}
          <span className="flex-1" />
          <ToggleChip
            label={tr("自动修复")}
            active={prMonitor.autoFix}
            disabled={Boolean(prStatusIssue)}
            onClick={() => togglePRAutomation("autoFix")}
          />
          <ToggleChip
            label={tr("自动合并")}
            active={prMonitor.autoMerge}
            disabled={Boolean(prStatusIssue)}
            onClick={() => togglePRAutomation("autoMerge")}
          />
        </div>
      )}

      <div
        className="composer-footer composer-footer-integrated"
        data-compact={compact ? "true" : "false"}
        data-minimal={minimal ? "true" : "false"}
        data-permission-mode={permissionMode}
        style={footerStyle}
      >
        <input
          id={fileInputId}
          ref={fileRef}
          type="file"
          multiple
          className="absolute w-px h-px p-0 -m-px overflow-hidden whitespace-nowrap border-0"
          style={{ clip: "rect(0 0 0 0)" }}
          tabIndex={-1}
          aria-hidden="true"
          onChange={handleFileChange}
        />
        <div className="composer-footer-primary" style={footerLeftStyle}>
            <button
              type="button"
            title={tr("添加文件等内容")}
            className="composer-attach-btn"
            style={iconBtn}
            aria-label={tr("添加文件等内容")}
            aria-haspopup="menu"
            aria-expanded={addOpen}
            disabled={Boolean(pendingConversationSwitchId)}
            onMouseDown={event => event.preventDefault()}
            onClick={() => { window.dispatchEvent(new Event("composer:focus")); setAddOpen(value => !value); setModelOpen(false); setPermissionOpen(false); }}
          >
            <PromptSourceIcon icon="plus" />
          </button>

          <Picker
            refEl={permissionRef}
            open={permissionOpen}
            setOpen={(open) => {
              if (open) {
                setModelOpen(false);
              }
              setPermissionOpen(open);
            }}
            label={permLabel}
            title={tr("更改权限")}
            icon={permissionIcon}
            disabled={availablePermissionModes === undefined || Boolean(pendingConversationSwitchId) || draftControlsBusy}
            warning={permissionMode === "bypass"}
          >
            <div className="composer-permission-heading"><span>{tr("应如何批准操作？")}</span><button type="button" onClick={openPermissionsHelp}>{tr("了解更多")}</button></div>
            {PERMISSION_MODES.filter(mode => mode.id !== "bypass" || preferences?.showFullAccess !== false).map((mode) => (
              <MenuChoice
                key={mode.id}
                active={mode.id === "bypass" ? permissionMode === "bypass" : permissionMode !== "bypass"}
                label={tr(mode.label)}
                icon={mode.icon}
                description={mode.id === "bypass" && !availablePermissionModes?.includes("bypass") ? tr("被 requirements.toml 禁用") : tr(mode.description)}
                disabled={mode.id === "bypass" ? !availablePermissionModes?.includes("bypass") : !defaultPermissionMode}
                warning={mode.id === "bypass"}
                onClick={() => {
                  void switchPermissionMode(mode.id === "bypass" ? "bypass" : defaultPermissionMode!);
                }}
              />
            ))}
          </Picker>

          {agentMode === "plan" && <button type="button" className="composer-plan-chip" disabled={modeControlsBusy} aria-label={tr("关闭计划模式")} title={tr("计划模式")} onClick={() => setAgentMode("build")}><ListChecks size={15} /><span>{tr("计划")}</span><X size={13} /></button>}
          {goalMode && <button type="button" className="composer-goal-mode" disabled={modeControlsBusy} aria-label={tr("清除目标")} title={tr("清除目标")}
            onClick={clearGoalMode}><Target className="goal-mode-target" size={14} /><X className="goal-mode-clear" size={14} />{tr("目标")}</button>}
          {!activeOfficialBinding && serviceTier && (
            <button
              type="button"
              className="composer-plan-chip"
              data-testid="composer-service-tier-chip"
              data-service-tier={serviceTier}
              disabled={Boolean(pendingConversationSwitchId) || draftControlsBusy}
              aria-label={pick(`关闭 ${serviceTierLabel} 速度档位`, `Clear ${serviceTierLabel} speed tier`)}
              title={pick(`当前速度档位：${serviceTierLabel}（点击恢复默认）`, `Service tier: ${serviceTierLabel} (click to reset)`)}
              onClick={() => void selectServiceTier("")}
            >
              <Zap size={14} />
              <span>{serviceTierLabel}</span>
              <X size={13} />
            </button>
          )}
          {!minimal && Boolean(workingDirectory) && Boolean(workspaceGit?.branch || workspaceGit?.isWorktree) && (
            <>
              <button
                type="button"
                className="composer-plan-chip"
                data-testid="composer-branch-switcher"
                disabled={Boolean(pendingConversationSwitchId)}
                aria-label={workspaceGit?.branch
                  ? pick(`切换 Git 分支（当前 ${workspaceGit.branch}）`, `Switch Git branch (current ${workspaceGit.branch})`)
                  : pick("游离 HEAD：在此创建分支", "Detached HEAD: Work here")}
                title={workspaceGit?.branch
                  ? pick(`当前分支：${workspaceGit.branch}（点击切换或新建）`, `Current branch: ${workspaceGit.branch} (click to switch or create)`)
                  : pick("当前 Worktree 处于游离 HEAD，点击在此创建分支", "Detached HEAD worktree — click to create a branch here")}
                onClick={() => setBranchSwitcherMode(workspaceGit?.branch ? "switch" : "work-here")}
              >
                <GitBranch size={13} />
                <span>{workspaceGit?.branch || pick("在此创建分支", "Work here")}</span>
              </button>
              <button
                type="button"
                className="composer-plan-chip"
                data-testid="composer-worktree-env-trigger"
                disabled={Boolean(pendingConversationSwitchId)}
                aria-expanded={worktreeEnvOpen}
                aria-label={pick("Worktree 起始分支与本地环境", "Worktree start branch and local environment")}
                title={isMultiRootWorkspace
                  ? pick("Worktree 起始分支与本地环境（多根目录项目将针对主 Git 仓库创建）", "Worktree start branch & local environment (multi-root applies to primary Git root)")
                  : pick("配置 Worktree 起始分支与本地环境 (.codex/environments)", "Configure worktree start branch & local environment")}
                onClick={() => { setWorktreeEnvOpen((prev) => !prev); setModelOpen(false); setPermissionOpen(false); setAddOpen(false); }}
              >
                <Laptop size={13} />
                <span>{workspaceGit?.isWorktree ? "Worktree" : pick("环境", "Env")}</span>
              </button>
            </>
          )}

        </div>

        <span className="composer-footer-spacer" aria-hidden="true" />

        {!minimal && (!isDesktop() || preferences?.showContextWindowUsage !== false || Boolean(activeOfficialConnection?.quota?.windows?.length)) && (
          <ContextUsageRing
            officialQuota={activeOfficialConnection?.quota ?? null}
            officialAccountLabel={activeOfficialConnection?.auth.label || activeOfficialConnection?.name}
          />
        )}

        <div ref={dropdownRef} className="composer-model-controls composer-model-picker" role="group" aria-label={tr("模型与推理强度")}>
          <button
            type="button"
            onClick={() => {
              setAddOpen(false);
              setPermissionOpen(false);
              setModelOpen(!modelOpen);
            }}
            className="composer-model-select"
            data-reasoning-supported={showReasoningEffort}
            data-unavailable={unavailableMessage ? "true" : undefined}
            aria-label={showReasoningEffort ? tr("模型与推理强度：{model}，{effort}", { model: modelLabel, effort: effortLabel }) : undefined}
            aria-expanded={modelOpen}
            disabled={Boolean(pendingConversationSwitchId) || draftControlsBusy}
            aria-haspopup="menu"
            title={unavailableMessage ? tr(unavailableMessage) : showReasoningEffort ? effortTitle : modelBaseTitle}
          >
            <span className="composer-model-trigger-stack">
              <span className="composer-model-trigger-copy" aria-hidden={modelOpen && activeModelView === "simple" || undefined}
                data-placeholder={modelOpen && activeModelView === "simple"}>
                {activeOfficialBinding && (
                  <OfficialAccountIcon
                    provider={activeOfficialBinding.provider}
                    agentId={activeOfficialConnection?.registry_agent_id}
                    name={activeOfficialSourceLabel}
                    size={14}
                    className="composer-model-trigger-icon"
                  />
                )}
                <span className="composer-model-trigger-label">{modelLabel}</span>
                {showReasoningEffort && <span className="composer-model-trigger-effort" data-effort={displayedEffort}>{effortLabel}</span>}
              </span>
              {modelOpen && activeModelView === "simple" && <span className="composer-model-open-label">{effortTitle}</span>}
            </span>
            <span className="composer-model-chevron" aria-hidden="true">
              <PromptSourceIcon icon="model-chevron-down" />
            </span>
          </button>
          {modelOpen && <ModelPickerMenu
            view={activeModelView}
            onViewChange={setModelView}
            modelLabel={modelLabel}
            currentModel={currentModel}
            selectionMode={modelSelectionMode}
            activeOfficialBinding={activeOfficialBinding}
            defaultAvailable={Boolean(defaultModelSelection)}
            models={selectableModels}
            labels={availableModelLabels}
            effortOptions={effortOptions}
            selectedEffort={selectedEffort}
            canSlide={canShowEffortPanel}
            effortOwner={`${activeModelKey}:${composerOwnerId}:${composerEffortLevels.join(",")}`}
            officialAccounts={readyOfficialAccounts}
            onOfficialModelSelect={(conn, modelId) => void selectOfficialModel(conn, modelId)}
            onModelSelect={switchModel}
            onEffortSelect={switchEffort}
            serviceTier={serviceTier}
            onServiceTierSelect={(tier) => void selectServiceTier(tier)}
            modelLoadError={officialAccounts.error}
            onRetryModels={() => {
              void officialAccounts.refresh();
              sendClientCommand({ type: "runtime.capabilities.inspect" });
            }}
            onClose={closeModelMenu}
            onConfigure={() => { setModelOpen(false); openSettings("provider"); }}
          />}
        </div>

        {sendState === "queue" && onStop ? (
          <Button
            type="button"
            variant="ghost"
            loading={isStopping}
            aria-disabled={isStopping || undefined}
            onClick={onStop}
             title={tr("停止当前回复")}
             aria-label={tr("停止当前回复")}
            className="composer-stop-current-btn w-7 h-7 border-0 inline-flex items-center justify-center"
            style={{ padding: 0 }}
            icon={<StopFill size={14} className="anim-icon-swap" />}
          />
        ) : null}
         <RealtimeComposerActions sendButton={<SendIconBtn sendState={sendState} isStopping={isStopping} onSend={onSend} disabledReason={disabledReason} />} />
      </div>
      {worktreeEnvOpen && workingDirectory && (
        <Suspense fallback={null}>
          <WorktreeEnvPopover
            workspaceRoot={workingDirectory}
            currentBranch={workspaceGit?.branch || ""}
            isMultiRoot={isMultiRootWorkspace}
            onClose={() => setWorktreeEnvOpen(false)}
          />
        </Suspense>
      )}
      {branchSwitcherMode && workingDirectory && (
        <Suspense fallback={null}>
          <GitBranchSwitcherModal
            workspaceRoot={workingDirectory}
            initialMode={branchSwitcherMode}
            onClose={() => setBranchSwitcherMode(null)}
          />
        </Suspense>
      )}
    </div>
  );
});
FooterRow.displayName = "FooterRow";

const Picker = ({
  refEl,
  open,
  setOpen,
  label,
  title,
  align = "left",
  className,
  icon,
  children,
  menuRole = "listbox",
  disabled = false,
  warning = false,
}: {
  refEl: React.RefObject<HTMLDivElement>;
  open: boolean;
  setOpen: (open: boolean) => void;
  label: string;
  title: string;
  align?: "left" | "right";
  className?: string;
  icon?: React.ReactNode;
  children: React.ReactNode;
  menuRole?: "listbox" | "dialog";
  disabled?: boolean;
  warning?: boolean;
}) => (
  <div
    ref={refEl}
    className={`${className ?? "composer-permission-picker"} relative`}
    onBlur={(event) => {
      if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
    }}
  >
    <button
      type="button"
      onClick={() => {
        setOpen(!open);
      }}
      className="composer-permission-btn"
      disabled={disabled}
      data-warning={warning || undefined}
      aria-expanded={open}
      aria-haspopup={menuRole}
      aria-label={title}
      title={title}
    >
      {icon}
      <span className="composer-control-label">{label}</span>
    </button>
    {open && <div className="mc-dropdown-menu composer-picker-menu composer-permission-menu" role={menuRole} tabIndex={-1} aria-label={title} style={dropdownStyle(align)}>{children}</div>}
  </div>
);

function ModelPickerMenu({ view, onViewChange, modelLabel, currentModel, selectionMode, activeOfficialBinding = null, defaultAvailable,
  models, labels, effortOptions, selectedEffort, canSlide, effortOwner, officialAccounts = [], onOfficialModelSelect, onModelSelect, onEffortSelect, serviceTier = "", onServiceTierSelect, modelLoadError, onRetryModels, onClose, onConfigure }: {
  view: ModelPickerView;
  onViewChange: (view: ModelPickerView) => void;
  modelLabel: string;
  currentModel: string;
  selectionMode: "default" | "model" | null;
  activeOfficialBinding?: { connection_id: string; provider: string; label: string; model: string } | null;
  defaultAvailable: boolean;
  models: string[];
  labels: Record<string, string>;
  effortOptions: EffortOption[];
  selectedEffort: EffortOption;
  canSlide: boolean;
  effortOwner: string;
  officialAccounts?: OfficialAgentConnection[];
  onOfficialModelSelect?: (connection: OfficialAgentConnection, modelId: string) => void;
  onModelSelect: (selection: { mode: "model"; model: string } | { mode: "default" }) => void;
  onEffortSelect: (level: EffortLevel) => void;
  serviceTier?: ServiceTierValue;
  onServiceTierSelect?: (tier: ServiceTierValue) => void;
  modelLoadError?: string;
  onRetryModels?: () => void;
  onClose: () => void;
  onConfigure: () => void;
}) {
  const { t: tr, locale } = useI18n();
  const pick = (zh: string, en: string) => (locale === "en-US" ? en : zh);
  const [quotaMode] = useQuotaDisplayMode();
  const [showLegacyModels, setShowLegacyModels] = useState(false);
  const primaryModels = useMemo(() => models.filter((m) => !LEGACY_MODEL_RE.test(m)), [models]);
  const legacyModels = useMemo(() => models.filter((m) => LEGACY_MODEL_RE.test(m)), [models]);
  const recentConfigs = useMemo(() => {
    if (models.length <= 1) return [];
    const available = new Set(models);
    return readRecentModelConfigs().filter((item) => available.has(item.model) && item.model !== currentModel).slice(0, 3);
  }, [models, currentModel]);
  const reducedMotion = useAppStore(state => state.reducedMotion);
  const menuRef = useRef<HTMLDivElement>(null);
  const simpleRef = useRef<HTMLDivElement>(null);
  const advancedRef = useRef<HTMLDivElement>(null);
  const [heights, setHeights] = useState<{ simple: number; advanced: number } | null>(null);
  const [transitionsReady, setTransitionsReady] = useState(false);
  const [windowZoom, setWindowZoom] = useState(1);
  const [placement, setPlacement] = useState<{ side: "top" | "bottom"; availableHeight: number;
    availableWidth: number; horizontalShift: number } | null>(null);
  const advanced = view === "advanced";
  const activeOfficialAgentId = activeOfficialBinding
    ? officialAccounts.find(item => item.id === activeOfficialBinding.connection_id)?.registry_agent_id
    : undefined;
  const placementReady = placement !== null;
  useEffect(() => {
    const host = desktop();
    if (!host) return;
    const update = (state: { zoomFactor: number }) => setWindowZoom(state.zoomFactor);
    const unsubscribe = host.windowControls.onStateChanged(update);
    void host.windowControls.getState().then(update);
    return unsubscribe;
  }, []);
  useLayoutEffect(() => {
    const simple = simpleRef.current;
    const modelList = advancedRef.current;
    if (!simple || !modelList) return;
    const measure = () => {
      const next = { simple: simple.offsetHeight, advanced: modelList.offsetHeight };
      setHeights(previous => previous?.simple === next.simple && previous.advanced === next.advanced ? previous : next);
    };
    measure();
    const frame = window.requestAnimationFrame(() => setTransitionsReady(true));
    const observer = new ResizeObserver(measure);
    observer.observe(simple);
    observer.observe(modelList);
    return () => { window.cancelAnimationFrame(frame); observer.disconnect(); };
  }, [canSlide, effortOwner, models.length, officialAccounts.length, defaultAvailable]);
  useLayoutEffect(() => {
    if (!heights) return;
    const menu = menuRef.current!;
    const trigger = menu.parentElement!.querySelector<HTMLButtonElement>(":scope > button")!;
    const update = () => {
      const bounds = trigger.getBoundingClientRect();
      const scale = bounds.width / trigger.offsetWidth;
      const viewport = window.visualViewport;
      const viewportTop = viewport?.offsetTop ?? 0;
      const viewportLeft = viewport?.offsetLeft ?? 0;
      const viewportHeight = viewport?.height ?? window.innerHeight;
      const viewportWidth = viewport?.width ?? window.innerWidth;
      const offset = (5 - windowZoom) * scale;
      const above = bounds.top - viewportTop - 6 - offset;
      const below = viewportTop + viewportHeight - bounds.bottom - 6 - offset;
      const side = above >= heights[view] * scale || above >= below ? "top" : "bottom";
      const availableHeight = Math.max(0, Math.min((side === "top" ? above : below) / scale - 2, (viewportHeight - 16) / scale));
      const availableWidth = Math.max(0, (viewportWidth - 16) / scale);
      const width = Math.min(254, availableWidth) * scale;
      const left = bounds.right - width - scale;
      const shiftedLeft = Math.max(viewportLeft + 6, Math.min(left, viewportLeft + viewportWidth - 6 - width));
      const horizontalShift = (shiftedLeft - left) / scale;
      setPlacement(previous => previous?.side === side && previous.availableHeight === availableHeight
        && previous.availableWidth === availableWidth && previous.horizontalShift === horizontalShift
        ? previous : { side, availableHeight, availableWidth, horizontalShift });
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(trigger);
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    window.visualViewport?.addEventListener("resize", update);
    window.visualViewport?.addEventListener("scroll", update);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
      window.visualViewport?.removeEventListener("resize", update);
      window.visualViewport?.removeEventListener("scroll", update);
    };
  }, [heights, view, windowZoom]);
  useLayoutEffect(() => {
    if (!placementReady) return;
    const panel = advanced ? advancedRef.current : simpleRef.current;
    const list = advancedRef.current?.querySelector<HTMLDivElement>(".composer-model-options");
    if (list) list.scrollTop = 0;
    const target = advanced
      ? panel?.querySelector<HTMLElement>('[role="menuitemradio"][aria-checked="true"]')
        ?? panel?.querySelector<HTMLElement>('[role^="menuitem"]:not(:disabled)')
      : panel?.querySelector<HTMLElement>('[data-reasoning-slider]');
    target?.focus({ preventScroll: !advanced });
    if (advanced) target?.scrollIntoView({ block: "nearest" });
  }, [advanced, currentModel, selectionMode, placementReady]);
  const handleKeyDown = (event: React.KeyboardEvent) => {
    if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    const target = event.target as HTMLElement;
    if (target.closest('[role="slider"]')) return;
    if (!["Tab", "ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    const panel = advanced ? advancedRef.current : simpleRef.current;
    const items = Array.from(panel?.querySelectorAll<HTMLElement>('[role^="menuitem"]:not(:disabled)') ?? []);
    const current = items.findIndex(item => item === target || item.contains(target));
    if (current < 0 || items.length === 0) return;
    event.preventDefault();
    event.stopPropagation();
    const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1
      : (current + (event.key === "ArrowUp" || event.key === "Tab" && event.shiftKey ? -1 : 1) + items.length) % items.length;
    items[next].focus();
  };
  const menuStyle: React.CSSProperties & { [property: `--${string}`]: string } = {
    "--composer-menu-side-offset": `${5 - windowZoom}px`,
    ...(placement ? { "--composer-menu-available-height": `${placement.availableHeight}px`,
      "--composer-menu-available-width": `${placement.availableWidth}px`,
      "--composer-menu-horizontal-shift": `${placement.horizontalShift}px` } : { visibility: "hidden" }),
  };
  return <div ref={menuRef} className="mc-dropdown-menu composer-picker-menu composer-model-menu" role="menu" tabIndex={-1}
    aria-label={tr("模型与推理强度")} data-side={placement?.side} style={menuStyle}
    onKeyDown={handleKeyDown}>
    <div className="composer-model-views" role="group" data-view={view}
      data-transitions-ready={transitionsReady} data-reduced-motion={reducedMotion}
      style={heights ? { height: heights[view] } : undefined}>
      <div className="composer-model-view-track" data-active={!advanced} aria-hidden={advanced}
        {...(advanced ? { inert: "" } : {})}>
        <div ref={simpleRef} className="composer-model-view-panel">
          <div className="composer-model-title-motion" data-active={!advanced}>
            <div className="composer-effort-heading" data-explicit-model={Boolean(activeOfficialBinding) || selectionMode !== "default"}>
              <button type="button" role="menuitem" aria-label={tr("选择模型")} className="composer-model-view-toggle"
                onClick={() => onViewChange("advanced")}>
                <span className="composer-model-view-toggle-content">
                  {activeOfficialBinding && (
                    <OfficialAccountIcon
                      provider={activeOfficialBinding.provider}
                      agentId={activeOfficialAgentId}
                      name={activeOfficialBinding.label}
                      size={14}
                      className="composer-model-trigger-icon"
                    />
                  )}
                  <span className="composer-model-view-model">{modelLabel}</span>
                  <span className="composer-effort-value" data-effort={selectedEffort.id}>{selectedEffort.label}</span>
                  <svg className="composer-model-view-chevron" width={12} height={12} viewBox="0 0 12 12" fill="none" aria-hidden="true" data-source-icon="chevron-right-md-light-12">
                    <path d="M4.21677 8.71677C4.06056 8.87298 4.06056 9.12696 4.21677 9.28317C4.37298 9.43938 4.62696 9.43938 4.78317 9.28317L7.60642 6.45993C7.86023 6.20609 7.86023 5.79384 7.60642 5.54001L4.78317 2.71677C4.62696 2.56056 4.37298 2.56056 4.21677 2.71677C4.06056 2.87298 4.06056 3.12696 4.21677 3.28317L6.93356 5.99997L4.21677 8.71677Z" fill="currentColor" />
                  </svg>
                </span>
              </button>
              {defaultAvailable && <button type="button" role="menuitem" className="composer-effort-reset" aria-label={tr("恢复默认")}
                title={tr("恢复默认")} onClick={() => onModelSelect({ mode: "default" })}>
                <span className="composer-effort-reset-content">
                  <svg width={16} height={16} viewBox="0 0 16 16" fill="none" aria-hidden="true" data-source-icon="arrow-rotate-counterclockwise-light-16">
                    <path d="M7.99976 1.64111C11.5112 1.64113 14.358 4.48806 14.3582 7.99951C14.3582 11.5111 11.5113 14.3579 7.99976 14.3579C4.97337 14.3578 2.4422 12.244 1.79956 9.4126C1.7354 9.12984 1.91231 8.84785 2.19507 8.78369C2.4778 8.71959 2.75884 8.89745 2.823 9.18018C3.35943 11.5439 5.47433 13.308 7.99976 13.3081C10.9314 13.3081 13.3083 10.9312 13.3083 7.99951C13.3082 5.06796 10.9313 2.69191 7.99976 2.69189C5.96105 2.69201 4.19199 3.84248 3.30249 5.53076H4.75952C5.04939 5.53086 5.28394 5.76626 5.28394 6.05615C5.28376 6.34589 5.04928 6.58047 4.75952 6.58057H2.16675C1.87691 6.58057 1.64153 6.34595 1.64136 6.05615V3.13916C1.64136 2.84921 1.8768 2.61377 2.16675 2.61377C2.4567 2.61377 2.69214 2.84921 2.69214 3.13916V4.50049C3.82929 2.77918 5.78081 1.64122 7.99976 1.64111Z" fill="currentColor" />
                  </svg>
                </span>
              </button>}
            </div>
          </div>
          <div className="composer-effort-motion" data-active={!advanced}>
            {canSlide && <EffortControl key={effortOwner} options={effortOptions} selected={selectedEffort}
              active={!advanced} onSelect={onEffortSelect} onConfirm={onClose} modelLabel={modelLabel} />}
            {!activeOfficialBinding && onServiceTierSelect && (
              <div
                role="group"
                aria-label={pick("速度档位", "Speed tier")}
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 6,
                  padding: "6px 10px 4px",
                  borderTop: "1px solid var(--border-subtle)",
                  marginTop: 4,
                  fontSize: "var(--text-xs)",
                }}
              >
                <span style={{ display: "inline-flex", alignItems: "center", gap: 4, color: "var(--text-secondary)" }}>
                  <Zap size={12} aria-hidden="true" />
                  <span>{pick("速度", "Speed")}</span>
                </span>
                <div style={{ display: "inline-flex", alignItems: "center", gap: 3 }}>
                  {([
                    { id: "" as ServiceTierValue, label: pick("默认", "Default") },
                    { id: "fast" as ServiceTierValue, label: pick("快速", "Fast") },
                    { id: "flex" as ServiceTierValue, label: "Flex" },
                  ]).map((option) => (
                    <button
                      key={option.id || "default"}
                      type="button"
                      aria-pressed={serviceTier === option.id}
                      data-service-tier-option={option.id || "default"}
                      onClick={() => onServiceTierSelect(option.id)}
                      style={{
                        border: "1px solid var(--border-subtle)",
                        borderRadius: "var(--radius-sm, 4px)",
                        padding: "2px 6px",
                        fontSize: "11px",
                        cursor: "pointer",
                        background: serviceTier === option.id ? "var(--surface-active)" : "transparent",
                        color: serviceTier === option.id ? "var(--text-primary)" : "var(--text-muted)",
                      }}
                    >
                      {option.label}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
      <div className="composer-model-view-track" data-active={advanced} aria-hidden={!advanced}
        {...(!advanced ? { inert: "" } : {})}>
        <div ref={advancedRef} className="composer-model-view-panel">
          <div className="composer-model-list-motion" data-active={advanced}>
            <div className="composer-model-options" role="group" aria-label={tr("选择模型")}>
              <div className="composer-model-menu-heading">{tr("选择模型")}</div>
              {modelLoadError && onRetryModels && (
                <div
                  role="alert"
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 6,
                    padding: "4px 8px",
                    marginBottom: 4,
                    borderRadius: "var(--radius-sm, 5px)",
                    background: "var(--surface-page)",
                    fontSize: 11,
                    color: "var(--state-danger)",
                  }}
                >
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{modelLoadError}</span>
                  <button
                    type="button"
                    onClick={onRetryModels}
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 3,
                      border: "1px solid var(--border-subtle)",
                      borderRadius: "var(--radius-sm, 4px)",
                      background: "transparent",
                      color: "var(--text-primary)",
                      fontSize: 11,
                      padding: "1px 6px",
                      cursor: "pointer",
                      flexShrink: 0,
                    }}
                  >
                    <RefreshCw size={11} aria-hidden="true" />
                    <span>{tr("重试")}</span>
                  </button>
                </div>
              )}
              {recentConfigs.length > 0 && (
                <div className="composer-model-group" data-testid="composer-recent-model-configs" style={{ paddingBottom: 4 }}>
                  <div className="composer-model-group-header">
                    <span className="composer-model-group-label">{pick("最近使用配置", "Recent configurations")}</span>
                  </div>
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 4, padding: "2px 8px" }}>
                    {recentConfigs.map((cfg) => (
                      <button
                        key={`recent:${cfg.model}`}
                        type="button"
                        onClick={() => onModelSelect({ mode: "model", model: cfg.model })}
                        style={{
                          border: "1px solid var(--border-subtle)",
                          borderRadius: "var(--radius-sm, 6px)",
                          background: "var(--surface-page)",
                          color: "var(--text-secondary)",
                          fontSize: 11,
                          padding: "2px 7px",
                          cursor: "pointer",
                        }}
                        title={cfg.model}
                      >
                        {formatModelLabel(labels[cfg.model] || cfg.model)}
                        {cfg.effort ? ` · ${cfg.effort}` : ""}
                      </button>
                    ))}
                  </div>
                </div>
              )}
              {officialAccounts.map(conn => {
                const connModels = conn.models.length > 0 ? conn.models : [{ id: "", name: tr("默认模型"), reasoning_efforts: [] }];
                const isConnActive = Boolean(activeOfficialBinding && activeOfficialBinding.connection_id === conn.id);
                const accountIdentity = conn.auth.label && conn.auth.label !== conn.name ? conn.auth.label : "";
                const quotaChip = formatQuotaInlineChip(conn.quota, quotaMode, tr);
                const quotaTitle = conn.quota?.windows.map(win => {
                  const val = quotaDisplayPercent(win.used_percent, quotaMode);
                  return `${quotaWindowLabel(win, tr)}：${quotaMode === "remaining" ? tr("剩 {pct}%", { pct: val }) : tr("已用 {pct}%", { pct: val })}`;
                }).join(" · ");
                const statusLabel = isConnActive
                  ? (quotaChip && quotaChip.tone !== "normal" ? `${tr("当前生效")} · ${quotaChip.text}` : tr("当前生效"))
                  : (quotaChip ? quotaChip.text : "OK");
                return <div key={conn.id} className="composer-model-official-group composer-model-group">
                  <div className="composer-model-group-header">
                    <span className="composer-model-group-label" title={accountIdentity ? `${conn.name} · ${accountIdentity}` : conn.name}>
                      <OfficialAccountIcon provider={conn.provider} agentId={conn.registry_agent_id} name={conn.name} size={14} />
                      <span>{conn.name}</span>
                      {accountIdentity && <span className="composer-model-group-account">· {accountIdentity}</span>}
                    </span>
                    <span className={isConnActive ? "composer-model-group-status is-active" : "composer-model-group-status is-ok"}
                      data-tone={quotaChip?.tone !== "normal" ? quotaChip?.tone : undefined} title={quotaTitle || undefined}>
                      <span className="composer-model-group-dot" aria-hidden="true" />
                      <span>{statusLabel}</span>
                    </span>
                  </div>
                  {connModels.map(item => {
                    const isOfficialSelected = Boolean(
                      isConnActive
                      && activeOfficialBinding!.model === item.id,
                    );
                    return (
                      <button key={`${conn.id}:${item.id}`} type="button" role="menuitemradio" aria-checked={isOfficialSelected}
                        className="composer-model-option" onClick={() => onOfficialModelSelect?.(conn, item.id)}>
                        <span className="composer-model-option-copy">
                          <span className="composer-model-option-label" title={item.id || conn.name}>
                            {item.name || item.id || tr("默认模型")}
                          </span>
                          {Boolean(item.reasoning_efforts?.length) && (
                            <span className="composer-model-default-description">{item.reasoning_efforts!.join(" · ")}</span>
                          )}
                        </span>
                        <CheckmarkLarge size={16} aria-hidden="true" style={{ visibility: isOfficialSelected ? "visible" : "hidden" }} />
                      </button>
                    );
                  })}
                </div>;
              })}
              {(models.length > 0 || defaultAvailable) && (
                <div className={officialAccounts.length > 0 ? "composer-model-group" : undefined}>
                  {officialAccounts.length > 0 && (
                    <div className="composer-model-group-header">
                      <span className="composer-model-group-label">
                        <SlidersHorizontal size={13} aria-hidden="true" />
                        <span>{tr("API 服务模型")}</span>
                      </span>
                      <span className={!activeOfficialBinding ? "composer-model-group-status is-active" : "composer-model-group-status is-ok"}>
                        <span className="composer-model-group-dot" aria-hidden="true" />
                        <span>{!activeOfficialBinding ? tr("当前生效") : "OK"}</span>
                      </span>
                    </div>
                  )}
                  {defaultAvailable && <button type="button" role="menuitemradio" aria-checked={!activeOfficialBinding && selectionMode === "default"}
                    aria-label={tr("默认")} className="composer-model-option" onClick={() => onModelSelect({ mode: "default" })}>
                    <span className="composer-model-option-copy"><span className="composer-model-option-label">{tr("默认")}</span>
                      <span className="composer-model-default-description">{tr("推荐模型集")}</span></span>
                    <CheckmarkLarge size={16} style={{ visibility: !activeOfficialBinding && selectionMode === "default" ? "visible" : "hidden" }} aria-hidden="true" />
                  </button>}
                  {primaryModels.map(model => {
                    const isApiSelected = !activeOfficialBinding && model === currentModel && selectionMode !== "default";
                    return (
                      <button key={model} type="button" role="menuitemradio"
                        aria-checked={isApiSelected} className="composer-model-option"
                        onClick={() => onModelSelect({ mode: "model", model })}>
                        <span className="composer-model-option-label" title={model}>{formatModelLabel(labels[model] || model)}</span>
                        <CheckmarkLarge size={16} aria-hidden="true" style={{ visibility: isApiSelected ? "visible" : "hidden" }} />
                      </button>
                    );
                  })}
                  {legacyModels.length > 0 && (
                    <div data-testid="composer-legacy-models-group">
                      <button
                        type="button"
                        role="menuitem"
                        aria-expanded={showLegacyModels}
                        className="composer-model-option"
                        onClick={() => setShowLegacyModels((prev) => !prev)}
                        style={{ color: "var(--text-muted)", fontSize: "var(--text-xs)" }}
                      >
                        <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                          {showLegacyModels ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
                          <span>{pick(`旧版模型 (${legacyModels.length})`, `Legacy models (${legacyModels.length})`)}</span>
                        </span>
                      </button>
                      {showLegacyModels && legacyModels.map(model => {
                        const isApiSelected = !activeOfficialBinding && model === currentModel && selectionMode !== "default";
                        return (
                          <button key={model} type="button" role="menuitemradio"
                            aria-checked={isApiSelected} className="composer-model-option"
                            onClick={() => onModelSelect({ mode: "model", model })}>
                            <span className="composer-model-option-label" title={model}>{formatModelLabel(labels[model] || model)}</span>
                            <CheckmarkLarge size={16} aria-hidden="true" style={{ visibility: isApiSelected ? "visible" : "hidden" }} />
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
              {models.length === 0 && officialAccounts.length === 0 && <div className="composer-menu-empty">{tr("尚未配置模型")}</div>}
              {!activeOfficialBinding && onServiceTierSelect && !canSlide && models.length > 0 && (
                <div
                  role="group"
                  aria-label={pick("速度档位", "Speed tier")}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 6,
                    padding: "6px 10px 4px",
                    borderTop: "1px solid var(--border-subtle)",
                    marginTop: 4,
                    fontSize: "var(--text-xs)",
                  }}
                >
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 4, color: "var(--text-secondary)" }}>
                    <Zap size={12} aria-hidden="true" />
                    <span>{pick("速度", "Speed")}</span>
                  </span>
                  <div style={{ display: "inline-flex", alignItems: "center", gap: 3 }}>
                    {([
                      { id: "" as ServiceTierValue, label: pick("默认", "Default") },
                      { id: "fast" as ServiceTierValue, label: pick("快速", "Fast") },
                      { id: "flex" as ServiceTierValue, label: "Flex" },
                    ]).map((option) => (
                      <button
                        key={option.id || "default"}
                        type="button"
                        aria-pressed={serviceTier === option.id}
                        data-service-tier-option={option.id || "default"}
                        onClick={() => onServiceTierSelect(option.id)}
                        style={{
                          border: "1px solid var(--border-subtle)",
                          borderRadius: "var(--radius-sm, 4px)",
                          padding: "2px 6px",
                          fontSize: "11px",
                          cursor: "pointer",
                          background: serviceTier === option.id ? "var(--surface-active)" : "transparent",
                          color: serviceTier === option.id ? "var(--text-primary)" : "var(--text-muted)",
                        }}
                      >
                        {option.label}
                      </button>
                    ))}
                  </div>
                </div>
              )}
              {models.length === 0 && <div className="composer-model-menu-footer">
                <button type="button" role="menuitem" className="composer-model-option" onClick={onConfigure}>{tr("配置模型…")}</button>
              </div>}
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>;
}

function EffortControl({ options, selected, active, onSelect, onConfirm, modelLabel }: {
  options: EffortOption[];
  selected: EffortOption;
  active: boolean;
  onSelect: (level: EffortLevel) => void;
  onConfirm: () => void;
  modelLabel: string;
}) {
  const { t: tr } = useI18n();
  const [quotaMode] = useQuotaDisplayMode();
  const reducedMotion = useAppStore((state) => state.reducedMotion);
  const selectedIndex = options.findIndex((option) => option.id === selected.id);
  const lastIndex = options.length - 1;
  const positionDivisor = Math.max(1, lastIndex);
  const hasSelection = selectedIndex >= 0;
  const selectedRef = useRef(selectedIndex);
  const selectRef = useRef(onSelect);
  selectRef.current = onSelect;
  const controlRef = useRef<HTMLDivElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const thumbRef = useRef<HTMLSpanElement>(null);
  const pointer = useRef<{ id: number; element: Element; x: number; y: number; rectLeft: number; rectWidth: number;
    trackStart: number; trackWidth: number; thumbOffset: number; fromThumb: boolean } | null>(null);
  const endpointTimer = useRef<number | null>(null);
  const wheel = useRef({ accumulatedDelta: 0, lastEventTime: 0 });
  const [dragValue, setDragValue] = useState<number | null>(null);
  const [dragging, setDragging] = useState(false);
  const [pointerDown, setPointerDown] = useState(false);
  const [thumbHovered, setThumbHovered] = useState(false);
  const [keyboardFocused, setKeyboardFocused] = useState(false);
  const [endpointLabelsVisible, setEndpointLabelsVisible] = useState(false);
  const [maxBurstKey, setMaxBurstKey] = useState(0);
  const announcementId = useId();
  const instructionsId = useId();
  const thumbActive = pointerDown || thumbHovered;
  const maximum = selected.id === "ultra";
  const progress = useMotionValue(Math.max(0, selectedIndex) / positionDivisor);
  const percent = useTransform(progress, value => 100 * Math.min(1, Math.max(0, value)));
  const thumbLeft = useTransform(percent, effortPosition);
  const fillTransform = useTransform(percent, value => effortRangeTransform(value));
  const effectsTransform = useTransform(percent, value => effortRangeTransform(value, -0.9));
  useEffect(() => {
    selectedRef.current = selectedIndex;
    if (!maximum) setMaxBurstKey(0);
  }, [selectedIndex, maximum]);
  useLayoutEffect(() => {
    const target = Math.max(0, dragValue ?? selectedIndex) / positionDivisor;
    if (!active || reducedMotion) {
      progress.jump(target);
      return;
    }
    if (pointerDown && pointer.current?.fromThumb) {
      if (dragging) progress.jump(target);
      return;
    }
    const animation = animate(progress, target, { type: "spring", stiffness: 300, damping: 27, restDelta: 0.0001, restSpeed: 0.001 });
    return () => animation.stop();
  }, [active, reducedMotion, dragValue, selectedIndex, positionDivisor, pointerDown, dragging, progress]);
  const clearEndpointTimer = () => {
    if (endpointTimer.current !== null) window.clearTimeout(endpointTimer.current);
    endpointTimer.current = null;
  };
  const endPointer = () => {
    clearEndpointTimer();
    const interaction = pointer.current;
    pointer.current = null;
    if (interaction?.element.hasPointerCapture(interaction.id)) interaction.element.releasePointerCapture(interaction.id);
    setDragValue(null);
    setDragging(false);
    setPointerDown(false);
    setThumbHovered(false);
    setEndpointLabelsVisible(false);
  };
  const selectIndex = (value: number, revealMaximum = false) => {
    if (!Number.isFinite(value) || options.length === 0) return;
    const next = Math.max(0, Math.min(Math.round(value), lastIndex));
    const previous = selectedRef.current;
    if (next === previous) return;
    selectedRef.current = next;
    if (options[next].id === "ultra" && options[previous]?.id !== "ultra" && revealMaximum) setMaxBurstKey(key => key + 1);
    selectRef.current(options[next].id);
  };
  useEffect(() => () => {
    if (endpointTimer.current !== null) window.clearTimeout(endpointTimer.current);
    const interaction = pointer.current;
    if (interaction?.element.hasPointerCapture(interaction.id)) interaction.element.releasePointerCapture(interaction.id);
  }, []);
  useEffect(() => {
    const element = controlRef.current;
    if (!element || !active) return;
    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey) return;
      event.preventDefault();
      event.stopPropagation();
      let delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : -event.deltaY;
      if ("webkitDirectionInvertedFromDevice" in event && event.webkitDirectionInvertedFromDevice === true) delta *= -1;
      delta = event.deltaMode === WheelEvent.DOM_DELTA_PIXEL ? delta : 30 * Math.sign(delta);
      if (delta === 0) return;
      const interaction = wheel.current;
      if (event.timeStamp - interaction.lastEventTime > 160 || Math.sign(delta) !== Math.sign(interaction.accumulatedDelta)) interaction.accumulatedDelta = 0;
      interaction.lastEventTime = event.timeStamp;
      interaction.accumulatedDelta += delta;
      if (Math.abs(interaction.accumulatedDelta) < 30) return;
      const direction = Math.sign(interaction.accumulatedDelta);
      interaction.accumulatedDelta -= direction * 30;
      const next = Math.max(0, Math.min(selectedRef.current + direction, lastIndex));
      if (next === selectedRef.current) { interaction.accumulatedDelta = 0; return; }
      selectIndex(next, true);
      endPointer();
    };
    element.addEventListener("wheel", onWheel, { passive: false });
    return () => element.removeEventListener("wheel", onWheel);
  }, [active, lastIndex]);
  const handleThumbKeyDown = (event: React.KeyboardEvent) => {
    if (!active || event.nativeEvent.isComposing || event.keyCode === 229) return;
    const direction = ["ArrowLeft", "ArrowDown", "PageDown"].includes(event.key) ? -1
      : ["ArrowRight", "ArrowUp", "PageUp"].includes(event.key) ? 1 : 0;
    if (event.key !== "Home" && event.key !== "End" && direction === 0) return;
    event.preventDefault();
    event.stopPropagation();
    setKeyboardFocused(true);
    const multiplier = event.key.startsWith("Page") || event.shiftKey ? 10 : 1;
    selectIndex(event.key === "Home" ? 0 : event.key === "End" ? lastIndex : selectedRef.current + direction * multiplier, true);
  };
  return <div className="composer-effort-control">
    <span className="composer-effort-keyboard-announcement" id={announcementId} aria-live="polite" role="status">
      {hasSelection ? tr("{value}，第 {position} 档，共 {total} 档", { value: `${modelLabel} ${selected.label}`, position: selectedIndex + 1, total: options.length }) : `${modelLabel} ${selected.label}`}
    </span>
    <span className="composer-effort-keyboard-announcement" id={instructionsId}>{tr("使用左右箭头调整推理强度")}</span>
    <div ref={controlRef} role="menuitem" tabIndex={active ? 0 : -1} aria-label={tr("推理强度")}
      aria-disabled={!active || undefined} aria-describedby={`${announcementId} ${instructionsId}`}
      aria-keyshortcuts="ArrowLeft ArrowRight" data-reasoning-slider="true" className="composer-effort-keyboard-control"
      onFocus={event => setKeyboardFocused(event.currentTarget.matches(":focus-visible"))}
      onBlur={event => { setKeyboardFocused(false); if (!event.currentTarget.contains(event.relatedTarget)) endPointer(); }}
      onPointerDownCapture={() => setKeyboardFocused(false)}
      onPointerMoveCapture={() => setKeyboardFocused(false)}
      onKeyDown={event => {
        if (!active || event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (event.key === "Enter") { event.preventDefault(); event.stopPropagation(); onConfirm(); return; }
        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
        event.preventDefault(); event.stopPropagation(); setKeyboardFocused(true);
        selectIndex(selectedRef.current + (event.key === "ArrowLeft" ? -1 : 1));
      }}>
      <div className="composer-effort-slider" data-keyboard-focused={keyboardFocused}>
        <div ref={rootRef} className="composer-effort-root" data-dragging={dragging} data-highlighted={maximum}
          data-pointer-down={pointerDown} data-endpoint-labels-visible={endpointLabelsVisible} data-reduced-motion={reducedMotion} dir="ltr"
          onClick={event => event.stopPropagation()}
          onPointerDown={event => {
            if (!active || event.button !== 0) return;
            event.preventDefault();
            const root = event.currentTarget;
            const target = event.target as Element;
            const bounds = root.getBoundingClientRect();
            const fromThumb = target === thumbRef.current;
            const inset = 13 * bounds.width / root.offsetWidth;
            const trackStart = bounds.left + inset;
            const trackWidth = bounds.width - 2 * inset;
            if (fromThumb) progress.stop();
            pointer.current = { id: event.pointerId, element: target, x: event.clientX, y: event.clientY, rectLeft: bounds.left,
              rectWidth: bounds.width, trackStart, trackWidth, fromThumb,
              thumbOffset: fromThumb ? event.clientX - trackStart - Math.min(1, Math.max(0, progress.get())) * trackWidth : 0 };
            target.setPointerCapture(event.pointerId);
            thumbRef.current?.focus({ preventScroll: true });
            setPointerDown(true); setDragging(false); setEndpointLabelsVisible(false);
            clearEndpointTimer();
            endpointTimer.current = window.setTimeout(() => { endpointTimer.current = null; setEndpointLabelsVisible(true); }, 150);
            if (!fromThumb) selectIndex((event.clientX - bounds.left) / bounds.width * lastIndex, true);
          }}
          onPointerMove={event => {
            const interaction = pointer.current;
            if (!active || event.buttons === 0 || !interaction) return;
            event.preventDefault(); event.stopPropagation();
            if (!interaction.element.hasPointerCapture(event.pointerId)) return;
            if ((event.clientX - interaction.x) ** 2 + (event.clientY - interaction.y) ** 2 >= 16) {
              clearEndpointTimer(); setEndpointLabelsVisible(true);
            }
            setDragging(true);
            const value = interaction.fromThumb
              ? Math.max(0, Math.min((event.clientX - interaction.trackStart - interaction.thumbOffset) / interaction.trackWidth * lastIndex, lastIndex))
              : Math.max(0, Math.min((event.clientX - interaction.rectLeft) / interaction.rectWidth * lastIndex, lastIndex));
            if (interaction.fromThumb) setDragValue(value);
            selectIndex(value, true);
          }}
          onPointerUp={endPointer} onPointerCancel={endPointer} onLostPointerCapture={endPointer}>
          <div className="composer-effort-track" aria-hidden="true">
            <motion.span className="composer-effort-fill" style={{ transform: fillTransform, visibility: hasSelection ? undefined : "hidden" }}>
              <AnimatePresence initial={false}>
                {maximum && <motion.span className="composer-effort-max-effects" key="maximum" style={{ transform: effectsTransform }}
                  initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
                  transition={reducedMotion ? { duration: 0 } : { duration: 0.3, ease: [0.23, 1, 0.32, 1] }}>
                  <EffortMaximumFill active={active} reducedMotion={reducedMotion} reveal={!reducedMotion && maxBurstKey > 0} />
                  {!reducedMotion && <motion.span className="composer-effort-particle-transition"
                    initial={{ opacity: 0, x: 0 }} animate={{ opacity: 1, x: 0 }}
                    transition={{ delay: 0.15, duration: 0.35, ease: [0.42, 0, 0.58, 1] }}>
                    <EffortTrackParticles active={active} />
                  </motion.span>}
                </motion.span>}
              </AnimatePresence>
            </motion.span>
            <div className="composer-effort-tick-rail">
              {options.map((option, index) => <span key={option.id} className="composer-effort-dot" data-selected={index <= selectedIndex}
                style={{ left: effortPosition(index / positionDivisor * 100) }} />)}
            </div>
          </div>
          <div className="composer-effort-thumb-rail" aria-hidden="true" style={{ visibility: hasSelection ? undefined : "hidden" }}>
            <motion.span className="composer-effort-thumb" style={{ left: thumbLeft }}>
              {maximum && maxBurstKey > 0 && !reducedMotion && <span className="composer-effort-max-burst"><EffortBurst key={maxBurstKey} /></span>}
              <motion.span className="composer-effort-thumb-spring" initial={false}
                animate={{ scale: !reducedMotion && thumbActive ? 32 / 28 : 1 }}
                transition={reducedMotion ? { duration: 0 } : thumbActive
                  ? { type: "spring", stiffness: 420, damping: 38, mass: 1 }
                  : { type: "spring", stiffness: 220, damping: 26, mass: 1 }}>
                <span className="composer-effort-thumb-surface" />
              </motion.span>
            </motion.span>
          </div>
          <motion.span ref={thumbRef} role="slider" aria-hidden="true" tabIndex={-1} className="composer-effort-thumb-input"
            aria-label={tr("推理强度")} aria-valuemin={0} aria-valuemax={lastIndex} aria-valuenow={hasSelection ? selectedIndex : undefined}
            aria-valuetext={selected.label} style={{ left: thumbLeft }} onKeyDown={handleThumbKeyDown}
            onBlur={endPointer} onPointerMove={() => { if (active) setThumbHovered(true); }} onPointerLeave={() => setThumbHovered(false)} />
        </div>
      </div>
    </div>
  </div>;
}

function effortPosition(percent: number) {
  return `calc(${percent}% + ${13 - percent / 50 * 13}px)`;
}

function effortRangeTransform(percent: number, multiplier = 1) {
  return `translateX(calc(${(percent - 100) * multiplier}% + ${(13 - percent / 50 * 13) * multiplier}px))`;
}

const MenuChoice = ({
  active,
  label,
  onClick,
  icon,
  description,
  warning = false,
  disabled = false,
}: {
  active: boolean;
  label: string;
  onClick: () => void;
  icon?: React.ReactNode;
  description?: string;
  warning?: boolean;
  disabled?: boolean;
}) => (
  <button
    type="button"
    role="option"
    aria-selected={active}
    aria-label={label}
    onClick={onClick}
    onPointerMove={(event) => {
      if (!disabled && document.activeElement !== event.currentTarget) {
        event.currentTarget.focus({ preventScroll: true });
      }
    }}
    onPointerLeave={(event) => {
      if (document.activeElement === event.currentTarget) {
        event.currentTarget.closest<HTMLElement>(".composer-permission-menu")?.focus({ preventScroll: true });
      }
    }}
    disabled={disabled}
    className="composer-menu-choice"
    data-warning={warning ? "true" : undefined}
    style={{
      gridTemplateColumns: icon ? "20px minmax(0, 1fr) 16px" : "18px minmax(0, 1fr)",
    }}
  >
    <span className="composer-menu-choice-icon" aria-hidden="true" style={{ visibility: icon || active ? "visible" : "hidden" }}>
      {icon || <Check size={14} />}
    </span>
    <span className="composer-menu-choice-copy"><span>{label}</span>{description && <small>{description}</small>}</span>
    {icon && <Check size={14} aria-hidden="true" style={{ visibility: active ? "visible" : "hidden" }} />}
  </button>
);

const effortOption = (level: EffortLevel, tr: Translate): EffortOption => {
  const normalized = String(level || "").trim().toLowerCase() as EffortLevel;
  const known = KNOWN_EFFORT_DESCRIPTIONS[normalized];
  if (known) return { id: normalized, label: reasoningEffortLabel(normalized, tr), description: tr(known) };
  return {
    id: normalized,
    label: normalized,
    description: tr("Provider 声明的推理强度：{effort}", { effort: normalized }),
  };
};

const capabilityBool = (value: unknown): boolean =>
  value === true || (typeof value === "string" && value.trim().toLowerCase() === "true");

const normalizeCapabilityEffortLevels = (value: unknown): EffortLevel[] => {
  if (!Array.isArray(value)) return [];
  return Array.from(new Set(
    value
      .map((item) => String(item || "").trim().toLowerCase())
      .filter(Boolean),
  )) as EffortLevel[];
};

const ContextUsageRing = memo(({
  officialQuota,
  officialAccountLabel,
}: {
  officialQuota?: OfficialAgentQuota | null;
  officialAccountLabel?: string;
}) => {
  const contextUsage = useAppStore((s) => s.contextUsage);
  const conversationId = useAppStore((s) => s.conversationId);
  const currentModel = useAppStore((s) => s.currentModel);
  const appMode = useAppStore((s) => s.appMode);
  const isConnected = useAppStore((s) => s.isConnected);
  const pendingConversationSwitchId = useAppStore((s) => s.pendingConversationSwitchId);
  const hydration = useAppStore((s) => conversationId ? s.conversationHydration[conversationId] : undefined);
  const ownerReady = isConnected && !pendingConversationSwitchId && !hydration?.isHydrating;

  useEffect(() => {
    if (!conversationId || !ownerReady) return;
    sendClientCommand({
      type: "session.usage.inspect",
      conversation_id: conversationId,
      source: "usage_ring_auto",
      silent: true,
    });
  }, [appMode, conversationId, currentModel, ownerReady, hydration?.updatedAt]);

  return <UsageRing contextUsage={contextUsage} officialQuota={officialQuota} officialAccountLabel={officialAccountLabel} />;
});
ContextUsageRing.displayName = "ContextUsageRing";

const ToggleChip = ({ label, active, onClick, disabled = false }: { label: string; active: boolean; onClick: () => void; disabled?: boolean }) => (
  <button
    type="button"
    onClick={onClick}
    disabled={disabled}
    className="px-2 py-0.5 border cursor-pointer"
    style={{
      borderRadius: "var(--radius-sm, 4px)",
      borderColor: "var(--border-subtle)",
      background: active ? "var(--surface-active)" : "var(--surface-soft)",
      color: active ? "var(--text-primary)" : "var(--text-muted)",
      fontSize: "var(--mc-font-secondary)",
    }}
  >
    {label}
  </button>
);

const permissionLabel = (mode: PermissionMode, tr: Translate): string => {
  if (mode === "bypass") return tr("完全访问");
  return tr("请求批准");
};

const FullAccessDetails = ({ tr, ultra = false, isEn = false }: { tr: Translate; ultra?: boolean; isEn?: boolean }) => <div className="composer-full-access-details">
  {ultra && (
    <p className="composer-full-access-ultra-note" role="note" data-testid="full-access-ultra-warning">
      {isEn
        ? "High autonomy alert: Ultra reasoning combined with Full Access executes longer autonomous actions without confirmation."
        : "高危组合提醒：Ultra 推理强度叠加完全访问权限后，代理将自主执行更长链路操作且无需人工确认。"}
    </p>
  )}
  <p>{tr("MiniCode 将能够在未经您许可的情况下，在这台计算机上的任何位置运行命令、使用互联网，以及创建和编辑文件。这包括但不限于：")}</p>
  <div className="composer-full-access-capabilities">
    {[
      { Icon: Folder, title: "文件和文件夹", description: "读取、创建、修改、上传或删除此计算机上任意位置的文件" },
      { Icon: TerminalSquare, title: "终端命令", description: "运行命令、安装软件和更改系统设置" },
      { Icon: Globe, title: "互联网和已连接的应用", description: "访问网站、发送数据并使用已启用的插件" },
    ].map(({ Icon, title, description }) => <div key={title}><Icon size={24} /><span><strong>{tr(title as TranslationKey)}</strong><small>{tr(description as TranslationKey)}</small></span></div>)}
  </div>
  <p>{tr("这会带来敏感数据丢失或泄露、提示注入等风险。你可以将其关闭。")}{" "}<button type="button" onClick={openPermissionsHelp}>{tr("了解更多")}</button></p>
</div>;

const ciStatusLabel = (status: string, tr: Translate): string => ({
  running: tr("运行中"),
  passed: tr("已通过"),
  failed: tr("失败"),
}[status] ?? status);

const prMonitorStyle = (status: string): React.CSSProperties => ({
  display: "flex",
  alignItems: "center",
  gap: 8,
  padding: "6px 8px",
  marginBottom: 4,
  background: status === "failed" ? "var(--state-danger-soft)" : status === "passed" ? "var(--state-success-soft)" : "var(--state-info-soft)",
  borderRadius: "var(--radius-sm, 4px)",
  fontSize: "var(--text-xs)",
});

const prDotStyle = (status: string): React.CSSProperties => ({
  width: 6,
  height: 6,
  borderRadius: "50%",
  background: status === "failed" ? "var(--state-danger)" : status === "passed" ? "var(--state-success)" : status === "running" ? "var(--state-info)" : "var(--text-muted)",
});

const footerStyle: React.CSSProperties = {
  fontSize: "var(--text-xs)",
};

const footerLeftStyle: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 4,
  minWidth: 0,
};

const iconBtn: React.CSSProperties = {
  background: "transparent",
  color: "var(--text-secondary)",
  border: "1px solid transparent",
  cursor: "pointer",
  width: 28,
  height: 28,
  padding: 0,
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  borderRadius: "var(--radius-full)",
};

const dropdownStyle = (align: "left" | "right" = "left"): React.CSSProperties => ({
  position: "absolute",
  bottom: "calc(100% + 6px)",
  left: `var(--composer-menu-left, ${align === "left" ? "0px" : "auto"})`,
  right: `var(--composer-menu-right, ${align === "right" ? "0px" : "auto"})`,
  minWidth: "var(--composer-menu-min-width, var(--composer-menu-width, 280px))",
  zIndex: "var(--z-sticky)",
  maxHeight: "min(var(--composer-menu-height, 260px), 55dvh)",
  overflowY: "auto",
});

const SendIconBtn = memo(({ sendState, isStopping, onSend, disabledReason }: { sendState: SendButtonState; isStopping: boolean; onSend: () => void; disabledReason?: string }) => {
  const { t: tr } = useI18n();
  const [quotaMode] = useQuotaDisplayMode();
  const disabled = sendState === "disabled";
  const loading = sendState === "sending" || sendState === "stop" && isStopping;
  const label = sendState === "stop"
    ? tr("停止当前回复")
    : sendState === "queue"
      ? tr("将消息加入队列")
      : sendState === "offline-queue"
         ? tr("连接恢复后发送")
         : tr("发送");
  return (
    <Button variant="ghost" onClick={onSend} disabled={disabled} loading={loading} aria-disabled={disabled || loading || undefined}
      title={disabledReason || label} aria-label={label} className="btn-send composer-send-btn w-7 h-7 border-0 inline-flex items-center justify-center" style={sendIconButtonStyle(sendState, disabled)}
      icon={sendState === "stop" ? <StopFill size={14} className="anim-icon-swap" /> : <ArrowUp size={16} strokeWidth={1.8} className="anim-icon-swap" />} />
  );
});
SendIconBtn.displayName = "SendIconBtn";

const sendIconButtonStyle = (sendState: SendButtonState, disabled: boolean): React.CSSProperties => ({
  padding: 0,
  borderRadius: "var(--radius-full)",
  background: sendState === "stop" ? "var(--text-primary)" : disabled ? "var(--surface-active)" : "var(--accent-primary)",
  color: disabled ? "var(--text-muted)" : "var(--text-on-accent)",
  cursor: disabled ? "not-allowed" : "pointer",
});
