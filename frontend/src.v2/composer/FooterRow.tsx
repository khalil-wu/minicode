import { useI18n, type Translate, type TranslationKey } from "../i18n";
import { ArrowUp, Check, Folder, GitBranch, Globe, Laptop, ListChecks, ShieldAlert, SlidersHorizontal, StopFill, TerminalSquare, X, Zap } from "../lib/icons";
import { lazy, memo, Suspense, useEffect, useId, useMemo, useRef, useState, type ComponentProps, type ComponentType } from "react";
import type { GitBranchSwitcherMode } from "../overlays/GitBranchSwitcherModal";
import type { EffortOption, ModelPickerMenuProps, ModelPickerView } from "./ModelPickerMenu";

const GitBranchSwitcherModal = lazy(() =>
  import("../overlays/GitBranchSwitcherModal").then((m) => ({ default: m.GitBranchSwitcherModal })),
);
const WorktreeEnvPopover = lazy(() =>
  import("./ComposerExtendedModals").then((m) => ({ default: m.WorktreeEnvPopover })),
);

type ModelPickerMenuComponent = ComponentType<ModelPickerMenuProps>;
type ComposerAddMenuProps = ComponentProps<typeof import("./ComposerAddMenu").ComposerAddMenu>;
type ComposerAddMenuComponent = ComponentType<ComposerAddMenuProps>;

let modelPickerSurface: ModelPickerMenuComponent | undefined;
let modelPickerPromise: Promise<ModelPickerMenuComponent> | undefined;
export function loadModelPickerMenu(): Promise<ModelPickerMenuComponent> {
  return modelPickerPromise ??= import("./ModelPickerMenu").then((m) => {
    modelPickerSurface = m.ModelPickerMenu;
    return modelPickerSurface;
  }, (error) => { modelPickerPromise = undefined; throw error; });
}

let addMenuSurface: ComposerAddMenuComponent | undefined;
let addMenuPromise: Promise<ComposerAddMenuComponent> | undefined;
export function loadComposerAddMenu(): Promise<ComposerAddMenuComponent> {
  return addMenuPromise ??= import("./ComposerAddMenu").then((m) => {
    addMenuSurface = m.ComposerAddMenu;
    return addMenuSurface;
  }, (error) => { addMenuPromise = undefined; throw error; });
}

function LazyModelPickerMenu(props: ModelPickerMenuProps) {
  const [Surface, setSurface] = useState<ModelPickerMenuComponent | undefined>(() => modelPickerSurface);
  useEffect(() => {
    if (Surface) return;
    let active = true;
    void loadModelPickerMenu().then((loaded) => { if (active) setSurface(() => loaded); });
    return () => { active = false; };
  }, [Surface]);
  return Surface ? <Surface {...props} /> : null;
}

function LazyComposerAddMenu(props: ComposerAddMenuProps) {
  const [Surface, setSurface] = useState<ComposerAddMenuComponent | undefined>(() => addMenuSurface);
  useEffect(() => {
    if (Surface) return;
    let active = true;
    void loadComposerAddMenu().then((loaded) => { if (active) setSurface(() => loaded); });
    return () => { active = false; };
  }, [Surface]);
  return Surface ? <Surface {...props} /> : null;
}

const APPSHOT_CONSENT_KEY = "minicode:appshot-consent:v1";
const NON_VISION_MODEL_RE = /^(?:deepseek-reasoner|o1-mini|o3-mini|codex-mini|gpt-3\.5)/i;

import { applyServiceTierSetting, resolveModelServiceTiers, selectedServiceTier, serviceTierDisplayLabel, serviceTierIconKind, useServiceTier, type ServiceTierValue } from "./serviceTierState";
import type { SendButtonState } from "../lib/send-state";
import { useAppStore } from "../stores";
import { RealtimeComposerActions } from "./RealtimeComposerActions";
import { OfficialAccountIcon } from "../components/OfficialAccountIcon";
import { useOfficialAccounts } from "../hooks/useOfficialAccounts";
import { officialAgentUnavailableMessage, useOfficialAgentSelection } from "../hooks/useOfficialAgentSelection";
import { getWebSocket } from "../hooks/useWebSocket";
import { isOfficialAccountReady, type OfficialAgentConnection, type OfficialAgentQuota } from "../protocol/official-agents";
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
import { PromptSourceIcon } from "../lib/prompt-source-icons";
import { desktop, isDesktop, openExternal } from "../desktop/runtime";
import { useDesktopPreferences } from "../hooks/useDesktopPreferences";
import { capabilityFeatureEnabled } from "../protocol/capabilities";
import { Target } from "../lib/icons";
import { enterComposerGoalMode, updateThreadGoal } from "./goal-state";
import { editConversationDraftOfficialAccount, isConversationDraftMaterializing } from "../stores/conversation-drafts";
import { isConversationMessageAwaitingReceipt } from "../chat/sendChatMessage";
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

const KNOWN_EFFORT_DESCRIPTIONS: Record<string, TranslationKey> = {
  none: "关闭模型推理", off: "关闭模型推理", minimal: "最低推理强度", low: "低推理强度", medium: "中等推理强度",
  high: "高推理强度", xhigh: "极高推理强度", max: "最大推理强度", ultra: "Ultra 推理强度", persistent: "持久推理强度",
};

export const FooterRow = memo(({ sendState, isStopping = false, submitting = false, onSend, onStop, compact = false, minimal = false, contextSuggestions }: Props) => {
  const { t: tr, locale } = useI18n();
  const pick = (zh: string, en: string) => (locale === "en-US" ? en : zh);
  const { preferences } = useDesktopPreferences();
  const showCustomPermissions = useAppStore((s) => s.workbenchPreferences.showCustomPermissions);
  const permissionMode = useAppStore((s) => s.permissionMode);
  const agentMode = useAppStore((s) => s.agentMode);
  const goalMode = useAppStore((s) => s.goalMode && capabilityFeatureEnabled(s.runtimeCapabilities, "goals"));
  const setAgentMode = useAppStore((s) => s.setAgentMode);
  const effortLevel = useAppStore((s) => s.effortLevel);
  const conversationId = useAppStore((s) => s.conversationId);
  const activeDraftId = useAppStore(s => s.activeConversationDraftId);
  const serviceTier = useServiceTier(conversationId, activeDraftId);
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
  const currentProviderId = useAppStore((s) => s.currentProviderId);
  const availableModels = useAppStore((s) => s.availableModels);
  const availableModelLabels = useAppStore((s) => s.availableModelLabels);
  const modelsSource = useAppStore((s) => s.modelsSource);
  const runtimeCapabilities = useAppStore((s) => s.runtimeCapabilities);
  const modelServiceTiers = useMemo(() => resolveModelServiceTiers(currentModel, availableModelOptions,
    runtimeCapabilities?.provider_capabilities), [currentModel, availableModelOptions, runtimeCapabilities?.provider_capabilities]);
  const selectedModelServiceTier = selectedServiceTier(modelServiceTiers, serviceTier);
  const prMonitor = useAppStore((s) => s.prMonitor);
  const prStatusIssue = useAppStore((s) => s.prStatusIssue);
  const setPermissionMode = useAppStore((s) => s.setPermissionMode);
  const setEffortLevel = useAppStore((s) => s.setEffortLevel);
  const setModelSelection = useAppStore((s) => s.setModelSelection);
  const fileInputId = useId();
  const modelSpeedMenuId = useId();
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
  const modelPickerEpoch = useRef(0);
  const serviceTierRequest = useRef(0);
  const serviceTierPendingRef = useRef(false);
  const [serviceTierPending, setServiceTierPending] = useState(false);
  const renderedModelPickerEpoch = modelPickerEpoch.current;
  useEffect(() => useAppStore.subscribe((state, previous) => {
    if (state.conversationId === previous.conversationId && state.activeConversationDraftId === previous.activeConversationDraftId
      && workspaceRootsEqual(state.workingDirectory, previous.workingDirectory)
      && state.pendingConversationSwitchId === previous.pendingConversationSwitchId
      && state.pendingConversationCreateId === previous.pendingConversationCreateId) return;
    modelPickerEpoch.current += 1;
    serviceTierRequest.current += 1;
    serviceTierPendingRef.current = false;
    setServiceTierPending(false);
    setModelOpen(false);
  }), []);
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
    const onCreateBranch = (event: Event) => {
      if (minimal || event.defaultPrevented) return;
      if (useAppStore.getState().workingDirectory) {
        event.preventDefault();
        setBranchSwitcherMode("create");
      }
    };
    window.addEventListener("composer:open-add-menu", openAddMenu);
    window.addEventListener("composer:add-files", onAddFiles);
    window.addEventListener("git:create-branch", onCreateBranch);
    return () => {
      window.removeEventListener("composer:open-add-menu", openAddMenu);
      window.removeEventListener("composer:add-files", onAddFiles);
      window.removeEventListener("git:create-branch", onCreateBranch);
    };
  }, [minimal]);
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
    const insideModelPicker = (target: EventTarget | null) => target instanceof Node && (
      dropdownRef.current?.contains(target) || document.getElementById(modelSpeedMenuId)?.contains(target));
    const close = (e: MouseEvent) => {
      const addOwner = contextSuggestionsRef.current ? footerRef.current?.closest(".composer-container") : footerRef.current;
      if (addOpen && !addOwner?.contains(e.target as Node)) setAddOpen(false);
      if (modelOpen && dropdownRef.current && !insideModelPicker(e.target)) {
        setModelOpen(false);
      }
      if (permissionOpen && permissionRef.current && !permissionRef.current.contains(e.target as Node)) setPermissionOpen(false);
    };
    document.addEventListener("mousedown", close);
    const closeModelOnFocusOutside = (event: FocusEvent) => {
      if (modelOpen && dropdownRef.current && !insideModelPicker(event.target)) setModelOpen(false);
    };
    const closeModelOnWindowBlur = () => { if (modelOpen) setModelOpen(false); };
    document.addEventListener("focusin", closeModelOnFocusOutside);
    window.addEventListener("blur", closeModelOnWindowBlur);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("focusin", closeModelOnFocusOutside);
      window.removeEventListener("blur", closeModelOnWindowBlur);
    };
  }, [modelOpen, permissionOpen, addOpen, modelSpeedMenuId]);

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

  const selectServiceTier = async (nextTier: ServiceTierValue | null) => {
    const owner = useAppStore.getState();
    const activeDraft = owner.activeConversationDraftId ? owner.conversationDrafts[owner.activeConversationDraftId] : undefined;
    if (activeOfficialBinding || modeControlsBusy || serviceTierPendingRef.current
      || renderedModelPickerEpoch !== modelPickerEpoch.current
      || owner.conversationId !== conversationId || owner.activeConversationDraftId !== activeDraftId
      || !workspaceRootsEqual(owner.workingDirectory, workingDirectory)
      || owner.currentModel !== currentModel || owner.currentProviderId !== currentProviderId
      || owner.pendingConversationSwitchId || owner.pendingConversationCreateId || !owner.composerDraftsReady
      || isConversationDraftMaterializing(owner) || activeDraft?.selectionLoading || activeDraft?.preferencesLoading
      || (owner.conversationId && isConversationMessageAwaitingReceipt(owner.conversationId))) return;
    const catalog = resolveModelServiceTiers(owner.currentModel, owner.availableModelOptions, owner.runtimeCapabilities?.provider_capabilities);
    if (nextTier !== null && !catalog.some(tier => tier.id === nextTier)) return;
    const request = ++serviceTierRequest.current;
    serviceTierPendingRef.current = true;
    setServiceTierPending(true);
    try {
      const result = await applyServiceTierSetting(nextTier, owner.conversationId);
      if (request === serviceTierRequest.current && !result.ok && result.message) pushToast(result.message, "error");
    } finally {
      if (request === serviceTierRequest.current) { serviceTierPendingRef.current = false; setServiceTierPending(false); }
    }
  };

  const toggleFastMode = () => {
    if (activeOfficialBinding || Boolean(pendingConversationSwitchId) || draftControlsBusy) return;
    const fastTier = modelServiceTiers.find(tier => serviceTierIconKind(tier) === "fast");
    if (!fastTier) return;
    void selectServiceTier(selectedModelServiceTier && serviceTierIconKind(selectedModelServiceTier) === "fast" ? null : fastTier.id);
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
    if (activeOfficialBinding && owner.conversationId) {
      if (officialSelection.busy) return;
      if (officialSelection.blocked || officialUnavailableReason) {
        if (owner.isStreaming) {
          pushToast(
            pick("正在生成回复，完成后再调整推理强度", "Finish the active response before changing reasoning effort"),
            "warning",
          );
        }
        return;
      }
    }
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
      let accepted = false;
      try {
        accepted = Boolean(await officialSelection.select(activeOfficialBinding.model, level));
      } catch {
        accepted = false;
      }
      const after = useAppStore.getState();
      const sameOwner = after.conversationId === owner.conversationId
        && after.activeConversationDraftId === owner.activeConversationDraftId
        && workspaceRootsEqual(after.workingDirectory, owner.workingDirectory);
      if (request === effortRequest.current) {
        setEffortDraft(accepted && sameOwner ? { ...draft, accepted: true } : null);
      }
      if (!accepted && sameOwner && after.isStreaming) {
        pushToast(
          pick("正在生成回复，完成后再调整推理强度", "Finish the active response before changing reasoning effort"),
          "warning",
        );
      }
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
  const officialEffortDisabled = Boolean(
    activeOfficialBinding
    && conversationId
    && (officialSelection.blocked || officialSelection.busy || officialUnavailableReason),
  );
  const activeModelView = canShowEffortPanel || (!activeOfficialBinding && modelServiceTiers.length > 0) ? modelView : "advanced";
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
  const serviceTierLabel = serviceTierDisplayLabel(selectedModelServiceTier, locale);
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
  const audioRecordingAvailable = !minimal && typeof navigator !== "undefined"
    && typeof navigator.mediaDevices?.getUserMedia === "function" && typeof MediaRecorder !== "undefined";
  const appshotMenuAvailable = isDesktop() && typeof desktop()?.appshots?.capture === "function";

  return (
    <div ref={footerRef} className="flex flex-col gap-0" style={{ position: "relative" }}>
      {addOpen && <LazyComposerAddMenu key={contextSuggestions?.ownerKey} workspaceRoot={workingDirectory} planMode={agentMode === "plan"} planAvailable={!modeControlsBusy}
        showGoal={capabilityFeatureEnabled(runtimeCapabilities, "goals")} goalAvailable={!modeControlsBusy}
        onFiles={openFilePicker}
        onSketch={() => window.dispatchEvent(new Event("composer:open-sketch"))}
        onRecordAudio={audioRecordingAvailable ? () => window.dispatchEvent(new Event("composer:toggle-audio-record")) : undefined}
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
            onPointerEnter={() => { void loadComposerAddMenu(); }}
            onFocus={() => { void loadComposerAddMenu(); }}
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
            {showCustomPermissions && (
              <MenuChoice
                key="custom"
                active={false}
                label={pick("自定义权限…", "Custom permissions…")}
                icon={<SlidersHorizontal size={18} />}
                description={pick("在智能体配置（config.toml）中自定义审批策略与沙箱规则", "Configure granular approval policy and sandbox rules in config.toml")}
                onClick={() => {
                  setPermissionOpen(false);
                  openSettings("config");
                }}
              />
            )}
          </Picker>

          {agentMode === "plan" && <button type="button" className="composer-plan-chip" disabled={modeControlsBusy} aria-label={tr("关闭计划模式")} title={tr("计划模式")} onClick={() => setAgentMode("build")}><ListChecks size={15} /><span>{tr("计划")}</span><X size={13} /></button>}
          {goalMode && <button type="button" className="composer-goal-mode" disabled={modeControlsBusy} aria-label={tr("清除目标")} title={tr("清除目标")}
            onClick={clearGoalMode}><Target className="goal-mode-target" size={14} /><X className="goal-mode-clear" size={14} />{tr("目标")}</button>}
          {!activeOfficialBinding && selectedModelServiceTier && (
            <button
              type="button"
              className="composer-plan-chip"
              data-testid="composer-service-tier-chip"
              data-service-tier={serviceTier}
              aria-label={pick(`关闭 ${serviceTierLabel} 速度档位`, `Clear ${serviceTierLabel} speed tier`)}
              title={pick(`当前速度档位：${serviceTierLabel}（点击恢复默认）`, `Service tier: ${serviceTierLabel} (click to reset)`)}
              disabled={modeControlsBusy || serviceTierPending}
              onClick={() => void selectServiceTier(null)}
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
            onPointerEnter={() => { void loadModelPickerMenu(); }}
            onFocus={() => { void loadModelPickerMenu(); }}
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
          {modelOpen && <LazyModelPickerMenu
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
            effortDisabled={officialEffortDisabled}
            effortOwner={`${activeModelKey}:${composerOwnerId}:${composerEffortLevels.join(",")}`}
            officialAccounts={readyOfficialAccounts}
            onOfficialModelSelect={(conn, modelId) => void selectOfficialModel(conn, modelId)}
            onModelSelect={switchModel}
            onEffortSelect={switchEffort}
            serviceTier={serviceTier}
            serviceTiers={modelServiceTiers}
            serviceTierDisabled={modeControlsBusy || serviceTierPending}
            speedMenuId={modelSpeedMenuId}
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
