import { ComposerHookReview } from "./ComposerHookReview";
import { useI18n, type Translate, type TranslationKey } from "../i18n";
import { ArrowUp, ListChecks, ShieldAlert, StopFill, X, Zap } from "../lib/icons";
import { memo, useEffect, useId, useMemo, useRef, useState, type ComponentProps, type ComponentType } from "react";
import type { EffortOption, ModelPickerMenuProps, ModelPickerView } from "./ModelPickerMenu";
import { effortOption } from "./model-effort-options";
import { antigravityTiers, type AntigravityTiers } from "./antigravity-models";
import { ComposerPermissionPicker, FullAccessDetails } from "./ComposerPermissionPicker";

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

import { applyServiceTierSetting, resolveModelServiceTiers, selectedServiceTier, serviceTierDisplayLabel, serviceTierIconKind, useServiceTier, type ServiceTierValue } from "./service-tier-state";
import type { SendButtonState } from "../lib/send-state";
import { modelSupportsImageInputs } from "./image-input-support";
import { useAppStore } from "../stores";
import { RealtimeComposerActions } from "./RealtimeComposerActions";
import { OfficialAccountIcon } from "../components/OfficialAccountIcon";
import { useOfficialAccounts } from "../hooks/useOfficialAccounts";
import { officialAgentUnavailableMessage, useOfficialAgentSelection } from "../hooks/useOfficialAgentSelection";
import { getWebSocket } from "../hooks/useWebSocket";
import { isOfficialAccountReady, type OfficialAgentConnection, type OfficialAgentQuota } from "../protocol/official-agents";
import { sendClientCommand } from "../protocol/ws-outbox";
import { addPickedComposerAttachments, uploadComposerFiles, uploadComposerRemoteFiles } from "./uploads";
import type { EffortLevel, FollowUpBehavior, PermissionMode } from "../stores/types";
import { formatModelLabel, resolveModelDisplayLabel } from "../lib/model-label";
import { orderReasoningEfforts, reasoningEffortEnabled, reasoningEffortLabel } from "../lib/reasoning-effort-label";
import { ContextUsageGlyph, UsageRing } from "../shell/UsageRing";
import { openSettings } from "../lib/settings-navigation";
import { selectableModelsForProvider } from "../lib/provider-models";
import { workspaceRootsEqual } from "../lib/workspace-path";
import { pushToast } from "../overlays/ToastContainer";
import { useBackgroundHandoffTask } from "../lib/thread-handoff-state";
import { Button } from "../components/Button";
import { PromptSourceIcon } from "../lib/prompt-source-icons";
import { desktop, isDesktop } from "../desktop/runtime";
import { useDesktopPreferences } from "../hooks/useDesktopPreferences";
import { capabilityFeatureEnabled } from "../protocol/capabilities";
import { Target } from "../lib/icons";
import { enterComposerGoalMode, updateThreadGoal } from "./goal-state";
import { editConversationDraftOfficialAccount, isConversationDraftMaterializing } from "../stores/conversation-drafts";
import { isConversationMessageAwaitingReceipt } from "../chat/send-chat-message";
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
  voiceStartRef?: ComponentProps<typeof RealtimeComposerActions>["startActionRef"];
  contextSuggestions?: {
    state: ComposerContextSuggestion | null;
    surfaceRef?: React.RefObject<HTMLDivElement>;
    ownerKey: string;
    toggle(forceOpen?: boolean): void;
    close(restoreFocus?: boolean): void;
    clear(): void;
    select(value: string, reference?: InlineComposerReference): void;
    setSource(source: ComposerSuggestionSource | null): void;
  };
}

export const FooterRow = memo(({ sendState, isStopping = false, submitting = false, onSend, onStop, compact = false, minimal = false, voiceStartRef, contextSuggestions }: Props) => {
  const { t: tr, locale, formatMessage } = useI18n();
  const pick = (zh: string, en: string) => (locale === "en-US" ? en : zh);
  const { preferences } = useDesktopPreferences();
  const permissionMode = useAppStore((s) => s.permissionMode);
  const followUpBehavior = useAppStore((s) => s.followUpBehavior);
  const agentMode = useAppStore((s) => s.agentMode);
  const goalMode = useAppStore((s) => s.goalMode && capabilityFeatureEnabled(s.runtimeCapabilities, "goals"));
  const setAgentMode = useAppStore((s) => s.setAgentMode);
  const effortLevel = useAppStore((s) => s.effortLevel);
  const conversationId = useAppStore((s) => s.conversationId);
  const backgroundHandoff = useBackgroundHandoffTask(conversationId);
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
  const addTriggerRef = useRef<HTMLButtonElement>(null);
  const addMenuRef = useRef<HTMLDivElement>(null);
  useEffect(() => { setAddOpen(false); setModelOpen(false); setModelView("simple"); setPermissionOpen(false); }, [conversationId, activeDraftId, workingDirectory, pendingConversationSwitchId]);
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
  const officialBindingEffort = normalizeCapabilityEffortLevels(
    activeOfficialBinding?.reasoning_effort ? [activeOfficialBinding.reasoning_effort] : [],
  )[0];
  const activeConnectionId = activeOfficialBinding?.connection_id;
  const nativeModel = officialBindingEffort ? activeOfficialBinding?.model : undefined;
  const boundModels = conversationId ? officialSelection.selection?.models : undefined;
  const visibleReasoningEfforts = preferences?.enabledReasoningEfforts;
  const tiersByConnection = useMemo(() => {
    const result = new Map<string, AntigravityTiers>();
    for (const connection of readyOfficialAccounts) {
      if (connection.provider !== "antigravity") continue;
      const active = connection.id === activeConnectionId;
      const tiers = antigravityTiers(connection, active ? boundModels : undefined, active ? nativeModel : undefined, visibleReasoningEfforts);
      if (tiers.size) result.set(connection.id, tiers);
    }
    return result;
  }, [readyOfficialAccounts, activeConnectionId, boundModels, nativeModel, visibleReasoningEfforts]);
  const activeTier = activeOfficialBinding
    ? tiersByConnection.get(activeOfficialBinding.connection_id)?.get(activeOfficialBinding.model)
    : undefined;
  const officialDeclaredEffortLevels = activeTier
    ? activeTier.levels.filter(level => level === activeTier.level || activeTier.visible.has(level))
    : orderReasoningEfforts(normalizeCapabilityEffortLevels(activeOfficialModel?.reasoning_efforts)) as EffortLevel[];
  const officialDefaultEffort = normalizeCapabilityEffortLevels(
    activeOfficialModel?.default_reasoning_effort ? [activeOfficialModel.default_reasoning_effort] : [],
  )[0];
  const officialCurrentEffort = (officialBindingEffort || officialDefaultEffort || activeTier?.level || officialDeclaredEffortLevels[0] || "off") as EffortLevel;
  const activeModelKey = activeOfficialBinding
    ? `official:${activeOfficialBinding.connection_id}:${activeTier?.family.firstId ?? activeOfficialBinding.model}`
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
  const modelTriggerRef = useRef<HTMLButtonElement>(null);
  const modelMenuRef = useRef<HTMLDivElement | null>(null);
  const permissionRef = useRef<HTMLDivElement>(null);
  const permissionMenuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const insideModelPicker = (target: EventTarget | null) => target instanceof Node && (
      dropdownRef.current?.contains(target) || modelMenuRef.current?.contains(target)
      || document.getElementById(modelSpeedMenuId)?.contains(target));
    const close = (e: MouseEvent) => {
      const addOwner = contextSuggestionsRef.current ? footerRef.current?.closest(".composer-container") : footerRef.current;
      const addSurface = contextSuggestionsRef.current?.surfaceRef ?? addMenuRef;
      if (addOpen && !addOwner?.contains(e.target as Node) && !addSurface.current?.contains(e.target as Node)) setAddOpen(false);
      if (modelOpen && dropdownRef.current && !insideModelPicker(e.target)) {
        setModelOpen(false);
      }
      if (permissionOpen && permissionRef.current && !permissionRef.current.contains(e.target as Node)
        && !permissionMenuRef.current?.contains(e.target as Node)) setPermissionOpen(false);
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
    const choice = await showChoice({ title: formatMessage({ id: "composer.mode.agentMode.ultraFullAccessConfirm.title.withNames" }, { ultraName: "Ultra" }), titleIcon: <ShieldAlert size={17} />,
      message: formatMessage({
        id: fallback
          ? "composer.mode.agentMode.ultraFullAccessConfirm.description.codeMode.withNames"
          : "composer.mode.agentMode.ultraFullAccessConfirm.noFallbackDescription.codeMode.withNames",
      }, { ultraName: "Ultra" }),
      confirmLabel: formatMessage({ id: "composer.mode.agentMode.ultraFullAccessConfirm.continueWithFullAccess" }),
      cancelLabel: formatMessage({ id: "composer.mode.agentMode.ultraFullAccessConfirm.continueWithRestrictedPermissions" }),
      cancelDisabled: !fallback, danger: true });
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
      const targetSupportsImages = !targetModelId || modelSupportsImageInputs(targetModelId, {
        providerCapabilities: owner.runtimeCapabilities?.provider_capabilities,
        availableModelOptions: owner.availableModelOptions,
      });
      if (hasImageAttachment && targetModelId && !targetSupportsImages) {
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
      || (selectedOption && level === "persistent")
      || reasoningEffortEnabled(preferences.enabledReasoningEfforts, level));
    const effortMatchesVisible = visibleLevels.includes(current.effortLevel)
      || (current.effortLevel === "off" && visibleLevels.includes("none"))
      || (current.effortLevel === "none" && visibleLevels.includes("off"));
    const hasEffort = (capabilities?.model === undefined || capabilities.model === current.currentModel)
      && capabilityBool(capabilities?.reasoning_effort_supported ?? capabilities?.reasoning_effort)
      && visibleLevels.length > 1 && effortMatchesVisible;
    setModelView(hasEffort ? "simple" : "advanced");
  };

  const switchEffort = async (level: EffortLevel) => {
    if (level === displayedEffort) return;
    const owner = useAppStore.getState();
    const tierModel = activeTier?.visible.get(level);
    if (activeTier && (!tierModel || owner.conversationId !== conversationId
      || owner.activeConversationDraftId !== activeDraftId || !workspaceRootsEqual(owner.workingDirectory, workingDirectory))) return;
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
        const account = owner.conversationDrafts[owner.activeConversationDraftId]!.officialAccount!;
        if (tierModel && (account.connectionId !== activeOfficialBinding.connection_id || account.model !== activeOfficialBinding.model)) {
          setEffortDraft(null);
          return;
        }
        const accepted = editConversationDraftOfficialAccount(
          tierModel
            ? { connectionId: account.connectionId, provider: account.provider, label: account.label, model: tierModel.id }
            : { ...account, reasoning_effort: level },
          owner.activeConversationDraftId,
        );
        if (request === effortRequest.current) setEffortDraft(accepted && !tierModel ? { ...draft, accepted: true } : null);
        return;
      }
      let accepted = false;
      try {
        accepted = tierModel
          ? await officialSelection.select(tierModel.id, null)
          : await officialSelection.select(activeOfficialBinding.model, level);
      } catch {
        accepted = false;
      }
      const after = useAppStore.getState();
      const sameOwner = after.conversationId === owner.conversationId
        && after.activeConversationDraftId === owner.activeConversationDraftId
        && workspaceRootsEqual(after.workingDirectory, owner.workingDirectory);
      if (request === effortRequest.current) {
        setEffortDraft(accepted && sameOwner && !tierModel ? { ...draft, accepted: true } : null);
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
    const tier = tiersByConnection.get(connection.id)?.get(modelId);
    if (tier && tier === activeTier) {
      if (officialDeclaredEffortLevels.length > 1) setModelView("simple");
      return;
    }
    const targetModel = connection.models.find(item => item.id === modelId);
    const levels = orderReasoningEfforts(normalizeCapabilityEffortLevels(targetModel?.reasoning_efforts)) as EffortLevel[];
    const visibleLevelCount = tier?.visible.size ?? levels.filter(level => visibleReasoningEfforts === undefined
      || reasoningEffortEnabled(visibleReasoningEfforts, level)).length;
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
    if (visibleLevelCount > 1) setModelView("simple");
    else setModelOpen(false);
  };

  const switchPermissionMode = async (mode: PermissionMode) => {
    const owner = useAppStore.getState();
    if (!owner.runtimeCapabilities?.permission?.available_modes?.includes(mode)) return;
    if (mode === "bypass") {
      setPermissionOpen(false);
      const { showConfirm } = await import("../overlays/DialogService");
      const ok = await showConfirm({
        title: tr("要开启完全访问吗？"),
        titleIcon: <ShieldAlert size={17} />,
        message: <FullAccessDetails tr={tr} />,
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
    if (!current.runtimeCapabilities?.permission?.available_modes?.includes(mode)) return;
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

  const selectedCatalogOption = availableModelOptions.find((option) => option.model === currentModel) as
    | (typeof availableModelOptions[number] & { displayName?: string; label?: string })
    | undefined;
  const effectiveModelLabels = useMemo(() => {
    const extraName = selectedCatalogOption?.displayName?.trim() || selectedCatalogOption?.label?.trim();
    if (!extraName || !currentModel || availableModelLabels[currentModel]) return availableModelLabels;
    return { ...availableModelLabels, [currentModel]: extraName };
  }, [availableModelLabels, currentModel, selectedCatalogOption?.displayName, selectedCatalogOption?.label]);
  const activeOfficialName = activeTier?.family.name || activeOfficialModel?.name;
  const modelLabel = activeOfficialBinding
    ? formatModelLabel(activeOfficialName || activeOfficialBinding.model || activeOfficialBinding.label || tr("默认模型"))
    : resolveModelDisplayLabel(currentModel, effectiveModelLabels, tr("选择模型"));
  const activeOfficialSourceLabel = activeOfficialBinding ? (activeOfficialConnection?.name || activeOfficialBinding.label) : "";
  const modelBaseTitle = activeOfficialSourceLabel
    ? `${activeOfficialSourceLabel} · ${activeOfficialName || activeOfficialBinding?.model || modelLabel}`
    : (currentModel || tr("选择模型"));
  // draftSelectionView projects every official account onto currentModel.
  // Preserve a real API model of the same name, but never inject the draft ID.
  const projectedOfficial = activeOfficialBinding && (!conversationId || activeOfficialBinding.provider === "antigravity")
    && currentProvider === activeOfficialBinding.provider && activeOfficialBinding.model === currentModel;
  const apiProjection = projectedOfficial && !conversationId ? draftContext?.modelProjection : undefined;
  const selectableModels = selectableModelsForProvider(
    availableModels,
    projectedOfficial ? apiProjection?.current_model ?? "" : currentModel,
    typeof apiProjection?.provider === "string" ? apiProjection.provider : currentProvider,
    modelsSource,
  );
  const unavailableMessage = officialUnavailableReason ? officialAgentUnavailableMessage(officialUnavailableReason) : "";
  const disabledReason = backgroundHandoff?.status === "running"
    ? formatMessage({ id: "composer.submit.threadHandoff", defaultMessage: "Sending messages is disabled during chat handoff" })
    : sendState === "disabled" && !currentModel.trim() && !activeOfficialBinding ? tr("请先选择模型再发送") : undefined;

  const availablePermissionModes = runtimeCapabilities?.permission?.available_modes;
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
  const providerExplicitlyDisablesEffort = providerCapabilities?.model === currentModel
    && (providerCapabilities?.reasoning_effort_supported === false || providerCapabilities?.reasoning_effort === false);
  const catalogDeclaresEffort = Boolean(selectedModelOption && modelEffortLevels.length > 0 && !providerExplicitlyDisablesEffort);
  const supportsReasoningEffort = activeOfficialBinding
    ? (officialDeclaredEffortLevels.length > 0 || Boolean(officialBindingEffort))
    : (
        catalogDeclaresEffort
        || (
          (providerCapabilities?.model === undefined || providerCapabilities.model === currentModel)
          && capabilityBool(
            providerCapabilities?.reasoning_effort_supported ?? providerCapabilities?.reasoning_effort,
          )
        )
      ) && modelEffortLevels.length > 0;
  const composerEffortLevels = activeTier ? modelEffortLevels : modelEffortLevels.filter(level => visibleReasoningEfforts === undefined
    || (Boolean(activeOfficialBinding) && level === officialCurrentEffort)
    || (!activeOfficialBinding && selectedModelOption && level === "persistent")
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
  // The pill must show the level the user is actually on, while resolving initial
  // home draft "off" state to the model/provider default effort so Home displays
  // e.g. "6.1 Sol 高" immediately without waiting for a turn.
  const resolvedDisplayedEffort: EffortLevel = (() => {
    if (activeOfficialBinding && !modelEffortLevels.length && officialBindingEffort) {
      return officialBindingEffort;
    }
    if (modelEffortLevels.includes(displayedEffort)) return displayedEffort;
    if (displayedEffort === "off" && modelEffortLevels.includes("none")) return "none";
    if (displayedEffort === "none" && modelEffortLevels.includes("off")) return "off";
    if (
      displayedEffort === "off"
      && !conversationId
      && !draftContext?.modelSelection.effort
      && modelEffortLevels.length > 0
    ) {
      const capabilityEffective = normalizeCapabilityEffortLevels(
        providerCapabilities?.effective_reasoning_effort
          ? [providerCapabilities.effective_reasoning_effort]
          : providerCapabilities?.configured_reasoning_effort
            ? [providerCapabilities.configured_reasoning_effort]
            : [],
      )[0];
      const fallback = (capabilityEffective && modelEffortLevels.includes(capabilityEffective) ? capabilityEffective : undefined)
        ?? selectedModelOption?.defaultReasoningEffort
        ?? defaultModelSelection?.reasoningEffort
        ?? (modelEffortLevels.includes("high") ? "high" : modelEffortLevels.includes("medium") ? "medium" : modelEffortLevels[0]);
      if (fallback && modelEffortLevels.includes(fallback)) return fallback;
    }
    return displayedEffort;
  })();
  const effortIsDeclared = modelEffortLevels.includes(resolvedDisplayedEffort)
    || Boolean(activeOfficialBinding && !modelEffortLevels.length && officialBindingEffort && resolvedDisplayedEffort === officialBindingEffort);
  const showReasoningEffort = supportsReasoningEffort && effortIsDeclared
    && (Boolean(activeTier) || composerEffortLevels.length > 1 || Boolean(activeOfficialBinding && !modelEffortLevels.length && officialBindingEffort));
  const selectedEffort = effortOptions.find((option) => option.id === resolvedDisplayedEffort)
    ?? effortOption(resolvedDisplayedEffort, tr);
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
      const index = composerEffortLevels.indexOf(resolvedDisplayedEffort);
      const current = index >= 0 ? index : 0;
      const rawNext = current + direction;
      const nextIndex = wrap
        ? (rawNext + composerEffortLevels.length) % composerEffortLevels.length
        : Math.max(0, Math.min(composerEffortLevels.length - 1, rawNext));
      const nextLevel = composerEffortLevels[nextIndex];
      if (nextLevel && nextLevel !== resolvedDisplayedEffort) {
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
  const appshotMenuAvailable = isDesktop() && typeof desktop()?.appshots?.capture === "function";
  const audioRecordingAvailable = !minimal && typeof navigator !== "undefined"
    && typeof navigator.mediaDevices?.getUserMedia === "function" && typeof MediaRecorder !== "undefined";

  return (
    <div ref={footerRef} className="flex flex-col gap-0" style={{ position: "relative" }}>
      {addOpen && <LazyComposerAddMenu key={contextSuggestions?.ownerKey} workspaceRoot={workingDirectory} planMode={agentMode === "plan"} planAvailable={!modeControlsBusy}
        triggerRef={addTriggerRef} surfaceRef={contextSuggestions?.surfaceRef ?? addMenuRef}
        showGoal={capabilityFeatureEnabled(runtimeCapabilities, "goals")} goalAvailable={!modeControlsBusy}
        onFiles={openFilePicker}
        onRecordAudio={audioRecordingAvailable ? () => window.dispatchEvent(new Event("composer:toggle-audio-record")) : undefined}
        onSketch={() => window.dispatchEvent(new Event("composer:open-sketch"))}
        onRemoteFiles={remoteHost ? () => void openRemoteFilePicker() : undefined}
        onCaptureAppshot={appshotMenuAvailable ? captureAppshotFromMenu : undefined}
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
            ref={addTriggerRef}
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

          <ComposerPermissionPicker
            refEl={permissionRef}
            surfaceRef={permissionMenuRef}
            open={permissionOpen}
            setOpen={(open) => {
              if (open) setModelOpen(false);
              setPermissionOpen(open);
            }}
            mode={permissionMode}
            availableModes={availablePermissionModes}
            disabledReasons={runtimeCapabilities?.permission?.disabled_reasons}
            showFullAccess={preferences?.showFullAccess === true}
            disabled={Boolean(pendingConversationSwitchId) || draftControlsBusy}
            onSelect={(mode) => { void switchPermissionMode(mode); }}
          />

          {!minimal && <ComposerHookReview />}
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
            ref={modelTriggerRef}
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
              <span className="composer-model-trigger-copy" data-placeholder={modelOpen && activeModelView === "simple"}>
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
                {showReasoningEffort && <span className="composer-model-trigger-effort" data-effort={resolvedDisplayedEffort}>{effortLabel}</span>}
              </span>
              {modelOpen && activeModelView === "simple" && <span className="composer-model-open-label" aria-hidden="true">{effortTitle}</span>}
            </span>
          </button>
          {modelOpen && <LazyModelPickerMenu
            triggerRef={modelTriggerRef}
            surfaceRef={modelMenuRef}
            view={activeModelView}
            onViewChange={setModelView}
            modelLabel={modelLabel}
            currentModel={currentModel}
            selectionMode={modelSelectionMode}
            activeOfficialBinding={activeOfficialBinding}
            defaultAvailable={Boolean(defaultModelSelection)}
            models={selectableModels}
            labels={effectiveModelLabels}
            effortOptions={effortOptions}
            selectedEffort={selectedEffort}
            canSlide={canShowEffortPanel}
            effortDisabled={officialEffortDisabled}
            effortOwner={`${activeModelKey}:${composerOwnerId}:${(activeTier?.levels ?? composerEffortLevels).join(",")}`}
            officialAccounts={readyOfficialAccounts}
            tiersByConnection={tiersByConnection}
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
            title={`${formatMessage({ id: "composer.submitButtonTooltip.stop", defaultMessage: "Stop" })} (Esc)`}
            aria-label={formatMessage({ id: "composer.submitButtonTooltip.stop", defaultMessage: "Stop" })}
            className="composer-stop-current-btn w-7 h-7 border-0 inline-flex items-center justify-center"
            style={{ padding: 0 }}
            icon={<StopFill size={14} className="anim-icon-swap" />}
          />
        ) : null}
        <RealtimeComposerActions startActionRef={voiceStartRef} registerShortcut={!minimal}
          sendButton={<SendIconBtn sendState={sendState} followUpBehavior={followUpBehavior} isStopping={isStopping} onSend={onSend} disabledReason={disabledReason} />} />
      </div>
    </div>
  );
});
FooterRow.displayName = "FooterRow";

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

  const hasAuthoritativeUsage = Boolean(
    (contextUsage && contextUsage.limit > 0 && contextUsage.used >= 0)
    || (officialQuota?.windows && officialQuota.windows.length > 0),
  );
  if (!hasAuthoritativeUsage) {
    if (!conversationId || hydration?.isHydrating) return null;
    return (
      <span aria-hidden="true" className="mc-usage-ring-indicator mc-usage-ring-idle">
        <ContextUsageGlyph percent={10} size={16} strokeWidth={1.75} />
      </span>
    );
  }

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
  gap: "var(--composer-footer-controls-gap, 4px)",
  minWidth: 0,
};

const iconBtn: React.CSSProperties = {
  background: "transparent",
  color: "var(--composer-action-color, var(--text-secondary))",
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

const SendIconBtn = memo(({ sendState, followUpBehavior, isStopping, onSend, disabledReason }: { sendState: SendButtonState; followUpBehavior: FollowUpBehavior; isStopping: boolean; onSend: () => void; disabledReason?: string }) => {
  const { t: tr, formatMessage } = useI18n();
  const disabled = sendState === "disabled";
  const loading = sendState === "sending" || sendState === "stop" && isStopping;
  const label = sendState === "stop"
    ? formatMessage({ id: "composer.submitButtonTooltip.stop", defaultMessage: "Stop" })
    : sendState === "queue"
      ? followUpBehavior === "steer"
        ? formatMessage({ id: "composer.submitButtonTooltip.steer", defaultMessage: "Steer" })
        : formatMessage({ id: "composer.submitButtonTooltip.queue", defaultMessage: "Queue" })
      : sendState === "offline-queue"
         ? tr("连接恢复后发送")
         : sendState === "dictation"
           ? formatMessage({ id: "composer.dictation.submitInput", defaultMessage: "Finish dictation and submit" })
           : formatMessage({ id: "composer.submitButtonTooltip.send", defaultMessage: "Send" });
  const title = disabledReason || (sendState === "stop" ? `${label} (Esc)` : label);
  return (
    <Button variant="ghost" onClick={onSend} disabled={disabled} loading={loading} aria-disabled={disabled || loading || undefined}
      title={title} aria-label={label} className="btn-send composer-send-btn border-0 inline-flex items-center justify-center" style={sendIconButtonStyle(sendState, disabled)}
      icon={sendState === "stop" ? <StopFill size={13} className="anim-icon-swap" /> : <ArrowUp size={15} strokeWidth={2} className="anim-icon-swap" />} />
  );
});
SendIconBtn.displayName = "SendIconBtn";

const sendIconButtonStyle = (_sendState: SendButtonState, disabled: boolean): React.CSSProperties => ({
  width: 26,
  height: 26,
  minWidth: 26,
  minHeight: 26,
  padding: 0,
  borderRadius: "var(--radius-full)",
  background: disabled ? "light-dark(#8e8e93, rgba(255, 255, 255, 0.24))" : "light-dark(#1a1c1f, #ffffff)",
  color: disabled ? "#ffffff" : "light-dark(#ffffff, #1a1c1f)",
  cursor: disabled ? "not-allowed" : "pointer",
});
