import { useI18n, type Translate, type TranslationKey } from "../i18n";
import { lazy, Suspense, useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { CSSProperties } from "react";
import { ChevronDown, Check, ExternalLink, Eye, EyeOff, LoaderCircle, LogIn, LogOut, Play, PlugZap, Plus, RefreshCw, Trash2 } from "../lib/icons";
import { dismissToast, pushToast } from "./ToastContainer";
import { apiBase, authHeaders, errorMessageFromResponseText, fetchWithTimeout } from "../protocol/api";
import { commandResultSucceeded, sendClientCommandAwaitResult } from "../protocol/ws-outbox";
import type { ProviderOAuthCommand } from "../protocol/events";
import { ModelBrandIcon } from "../components/ModelBrandIcon";
import { SelectMenu } from "../components/SelectMenu";
import type { BedrockGuidance, BedrockSignIn } from "./BedrockSetup";
import { showConfirm } from "./DialogService";
import { ProviderRowActions, ProviderRowFailure, type ProviderRowTestState } from "./ProviderRowActions";
import {
  collectReplacementProviderCandidates,
  openDefaultProviderDeleteDialog,
  resolveSavedActiveDefaultTarget,
} from "./DefaultProviderDeleteDialog";
import { isImeComposingEvent } from "../hooks/useFocusTrap";
import type { EffortLevel } from "../stores/types";
import { useAppStore } from "../stores";
import { selectableModelsForProvider } from "../lib/provider-models";
import { isDesktop, openExternal, runtime } from "../desktop/runtime";
import { saveDictationPreferences } from "../lib/dictation-preferences";
import { workspaceRootsEqual } from "../lib/workspace-path";
import {
  type ProviderId,
  type CustomWireApi,
  type LLMSettingsPayload,
  type LLMModelsRefreshResult,
  type ProviderHistoryEntry,
  type ProviderModelMetadata,
  type ProviderProxyMode,
  type ProviderSection,
  PROVIDERS,
  Section,
  backendProvider,
  defaultSectionForProvider,
  savedOrHistorySectionForUiProvider,
  sectionFromHistoryEntry,
  buildModelChoices,
  effectiveCustomWireApi,
  canChooseApiFormat,
  defaultPromptCacheRetention,
  promptCacheRetentionAfterWireChange,
  providerDisplayName,
  formatProviderError,
  inputStyle,
  statusStyle,
} from "./settings-shared";
import "./ProviderTab.css";

const credentialEndpointIdentity = (value: string): string => {
  const raw = String(value || "").trim();
  if (!raw) return "";
  try {
    const parsed = new URL(raw);
    const path = parsed.pathname.replace(/\/+$/, "");
    const scopedPath = path.toLowerCase() === "/v1" ? "" : path;
    return `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${scopedPath}`;
  } catch {
    return raw.replace(/[?#].*$/, "").replace(/\/+$/, "").replace(/\/v1$/i, "").toLowerCase();
  }
};

type ProviderUrlValidationMode = "create" | "edit";

const validateProviderBaseUrl = (
  value: string,
  tr: Translate,
  mode: ProviderUrlValidationMode = "create",
): string => {
  const trimmed = value.trim();
  if (!trimmed) return "";
  if (/[\s\u0000-\u001f]/.test(trimmed) || !/^https?:\/\/[^/?#]/i.test(trimmed)) {
    return tr("接口地址必须是以 http:// 或 https:// 开头的有效 URL。");
  }
  try {
    const parsed = new URL(trimmed);
    if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) {
      return tr("接口地址必须是以 http:// 或 https:// 开头的有效 URL。");
    }
    if (parsed.username || parsed.password || /^https?:\/\/[^/?#]*@/i.test(trimmed)) {
      return tr("接口地址不能包含用户名或密码，请使用独立的 API 密钥或请求头。");
    }
    if (mode === "create" && /^[^#]*\?/u.test(parsed.href)) {
      return tr("新建提供商的接口地址不能包含查询参数（?）。");
    }
    if (parsed.hash || (mode === "create" && parsed.href.includes("#"))) {
      return tr("接口地址不能包含片段标识（#）。");
    }
    return "";
  } catch {
    return tr("接口地址必须是以 http:// 或 https:// 开头的有效 URL。");
  }
};

const MANUAL_BEHAVIOR_METADATA_KEYS = [
  "supports_custom_tools",
  "supports_hosted_web_search",
  "model_instructions",
  "responses_websocket",
  "native_compaction",
  "tool_mode",
] as const;

const isDedicatedImageModel = (value: string): boolean =>
  String(value || "").trim().toLowerCase().split("/").pop()?.startsWith("gpt-image-") === true;

const DRAFT_MODEL_PREFIX = "__draft_model_";
const BedrockSetup = lazy(() => import("./BedrockSetup").then(module => ({ default: module.BedrockSetup })));

const isDraftModelId = (value: string): boolean =>
  String(value || "").startsWith(DRAFT_MODEL_PREFIX);

const cardIdentityForDraft = (
  provider: ProviderId,
  section: Pick<ProviderSection, "profile_id" | "base_url" | "wire_api">,
): string => {
  const profileId = String(section.profile_id || "").trim().toLowerCase();
  // The history API also uses "openai" and "anthropic" as built-in
  // profile IDs. Those slots are identified by endpoint, not a saved profile.
  if (profileId && !(profileId === provider && (provider === "openai" || provider === "anthropic"))) {
    return `profile::${profileId}`;
  }
  const endpoint = credentialEndpointIdentity(String(section.base_url || ""));
  return endpoint
    ? `${provider}::${endpoint}`
    : `provider::${provider}`;
};

const normalizeEffortLevels = (value: unknown): EffortLevel[] => {
  if (!Array.isArray(value)) return [];
  return Array.from(new Set(value
    .map((item) => String(item || "").trim().toLowerCase())
    .filter((item): item is EffortLevel => Boolean(item))));
};

type ProviderDraft = {
  profileId: string;
  aws: ProviderSection["aws"];
  awsEndpoint: string;
  provider: ProviderId;
  displayName: string;
  apiKey: string;
  authHeader: boolean;
  baseUrl: string;
  modelName: string;
  smallFastModel: string;
  availableModelList: string[];
  modelsSource: string;
  modelMetadata: Record<string, ProviderModelMetadata>;
  modelLabels: Record<string, string>;
  configuredReasoningEffort: string;
  reasoningEffortLevels: EffortLevel[];
  customWireApi: CustomWireApi;
  proxyMode: ProviderProxyMode;
  thinkingBudget: number;
  responsesReasoningSummary: string;
  promptCacheRetention: string;
  maxTokens: number;
  imageModel: string;
  imageSize: string;
  imageQuality: string;
  dictationModel: string;
};

type ProviderCard = {
  key: string;
  identity: string;
  profileId?: string;
  provider: ProviderId;
  title: string;
  subtitle: string;
  model: string;
  wireApi: string;
  section: ProviderSection;
  entry?: ProviderHistoryEntry;
  historyIndex?: number;
  source: "saved" | "history" | "preset";
};

const HIDDEN_MODELS_STORAGE_PREFIX = "minicode.provider.hiddenModels:";

type HiddenModelsStoreRecord = {
  ids: string[];
  metadata?: Record<string, ProviderModelMetadata>;
};

const hiddenModelsStorageKey = (profileKey: string): string =>
  `${HIDDEN_MODELS_STORAGE_PREFIX}${profileKey || "default"}`;

const readHiddenModelsRecord = (profileKey: string): HiddenModelsStoreRecord => {
  try {
    const raw = window.localStorage.getItem(hiddenModelsStorageKey(profileKey));
    if (!raw) return { ids: [] };
    const parsed = JSON.parse(raw) as HiddenModelsStoreRecord;
    return {
      ids: Array.isArray(parsed?.ids) ? parsed.ids.filter((id): id is string => typeof id === "string" && id.trim().length > 0) : [],
      metadata: parsed?.metadata && typeof parsed.metadata === "object" ? parsed.metadata : undefined,
    };
  } catch {
    return { ids: [] };
  }
};

const writeHiddenModelsRecord = (profileKey: string, ids: string[], metadata: Record<string, ProviderModelMetadata>) => {
  try {
    const key = hiddenModelsStorageKey(profileKey);
    const cleaned = [...new Set(ids.map((id) => id.trim()).filter(Boolean))];
    if (cleaned.length === 0) {
      window.localStorage.removeItem(key);
      return;
    }
    const keptMetadata: Record<string, ProviderModelMetadata> = {};
    for (const id of cleaned) {
      if (metadata[id]) keptMetadata[id] = metadata[id];
    }
    window.localStorage.setItem(key, JSON.stringify({ ids: cleaned, metadata: keptMetadata }));
  } catch {
    // Ignore storage quota / private mode errors.
  }
};

const DEFAULT_EFFORT_LEVELS: readonly EffortLevel[] = ["none", "minimal", "low", "medium", "high", "xhigh"];

type ProviderOperation = "" | "save" | "models" | "test" | "delete" | "oauth" | "bedrock" | "discard";

export const ProviderTab = ({
  selectedProvider,
  applyToConversation = true,
  settingsPayload,
  settingsPayloadRef,
  onProviderChange,
  onSettingsPayloadChange,
  searchTarget,
  isActive = true,
  headerActionsContainer,
}: {
  selectedProvider: ProviderId;
  applyToConversation?: boolean;
  settingsPayload: LLMSettingsPayload | null;
  settingsPayloadRef: React.MutableRefObject<LLMSettingsPayload | null>;
  onProviderChange: (id: ProviderId) => void;
  onSettingsPayloadChange?: (payload: LLMSettingsPayload) => void;
  searchTarget?: string;
  isActive?: boolean;
  headerActionsContainer?: HTMLElement | null;
}) => {
  const { t: tr, locale } = useI18n();
  const isEn = locale === "en-US";
  const localDictationProvider = !runtime()?.remoteHost;
  const dictationRevision = useAppStore(state => JSON.stringify([state.workbenchPreferences.speechProvider, state.workbenchPreferences.speechModel]));
  const [provider, setProvider] = useState<ProviderId>(selectedProvider);
  const [editingProfileId, setEditingProfileId] = useState("");
  const activeConversationId = useAppStore((state) => state.conversationId);
  const oauthFlow = useAppStore((state) => {
    const owner = state.conversationId?.trim();
    if (!owner) return undefined;
    return state.providerOAuthFlowsByConversation[owner]?.[backendProvider(provider)];
  });
  const [displayName, setDisplayName] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [providerAws, setProviderAws] = useState<ProviderSection["aws"]>(null);
  const [awsEndpoint, setAwsEndpoint] = useState("");
  const [providerAuthHeader, setProviderAuthHeader] = useState(false);
  const [oauthSupported, setOauthSupported] = useState(false);
  const [oauthConfigured, setOauthConfigured] = useState(false);
  const [baseUrl, setBaseUrl] = useState("");
  const [modelName, setModelName] = useState("");
  const [smallFastModel, setSmallFastModel] = useState("");
  const [availableModelList, setAvailableModelList] = useState<string[]>([]);
  const [discoveredModelList, setDiscoveredModelList] = useState<string[]>([]);
  const [modelMetadata, setModelMetadata] = useState<Record<string, ProviderModelMetadata>>({});
  const [modelLabels, setModelLabels] = useState<Record<string, string>>({});
  const [configuredReasoningEffort, setConfiguredReasoningEffort] = useState("");
  const [reasoningEffortLevels, setReasoningEffortLevels] = useState<EffortLevel[]>([]);
  const [customWireApi, setCustomWireApi] = useState<CustomWireApi>("chat");
  const [proxyMode, setProxyMode] = useState<ProviderProxyMode>("inherit");
  const [thinkingBudget, setThinkingBudget] = useState(0);
  const [responsesReasoningSummary, setResponsesReasoningSummary] = useState("off");
  const [promptCacheRetention, setPromptCacheRetention] = useState("24h");
  const [maxTokens, setMaxTokens] = useState(0);
  const [imageModel, setImageModel] = useState("");
  const [imageSize, setImageSize] = useState("1024x1024");
  const [imageQuality, setImageQuality] = useState("");
  const [dictationModel, setDictationModel] = useState("");
  const [saving, setSaving] = useState(false);
  const [modelsStatus, setModelsStatus] = useState<"idle" | "loading" | "success" | "error">("idle");
  const [modelsResult, setModelsResult] = useState<LLMModelsRefreshResult | null>(null);
  const [modelsSource, setModelsSource] = useState("");
  const [hiddenModelIds, setHiddenModelIds] = useState<string[]>([]);
  const [connectionTest, setConnectionTest] = useState<{
    status: "idle" | "testing" | "ok" | "error";
    latencyMs?: number;
    message?: string;
    hint?: string;
    statusCode?: number | null;
  }>({ status: "idle" });
  const mountedRef = useRef(true);
  const didMountConnectionWatchRef = useRef(false);
  const connectionVersionRef = useRef(0);
  const modelsRefreshSeqRef = useRef(0);
  const connectionToastIdRef = useRef<string | null>(null);
  const [rowTestState, setRowTestState] = useState<ProviderRowTestState>({ status: "untested" });
  const [rowSaveRevision, setRowSaveRevision] = useState(0);
  const rowTestVersionRef = useRef(0);
  const activeRowTestRunRef = useRef(0);
  const rowTestToastIdRef = useRef<string | null>(null);
  const activeRowIdentityRef = useRef("");
  const didMountRowConfigWatchRef = useRef(false);
  const [deletingHistoryKey, setDeletingHistoryKey] = useState("");
  const deleteDialogOpenRef = useRef(false);
  const [activeOperation, setActiveOperation] = useState<ProviderOperation>("");
  const [providerView, setProviderView] = useState<"list" | "detail" | "bedrock">("list");
  const detailId = useId();
  const detailTrigger = useRef<HTMLButtonElement | null>(null);
  const initialDrafts = useRef(new Map<string, string>());
  const captureInitialDraft = useRef(false);
  const [saveError, setSaveError] = useState("");
  const saveErrorRef = useRef<HTMLDivElement>(null);
  const cancelButtonRef = useRef<HTMLButtonElement>(null);
  const bedrockEntryRef = useRef<HTMLButtonElement>(null);
  const bedrockReturnFocus = useRef(false);
  const [activeIdentityOverride, setActiveIdentityOverride] = useState("");
  const detailDraftPinnedRef = useRef(false);
  const draftModelCounterRef = useRef(0);
  const modelRowKeyCounterRef = useRef(0);
  const modelRowKeysRef = useRef(new Map<string, string>());
  const pendingModelIdEditsRef = useRef(new Map<string, string>());
  const detailViewOpenRef = useRef(false);
  detailViewOpenRef.current = providerView === "detail";
  const activeRef = useRef(isActive);
  activeRef.current = isActive;
  const activeConnectionRunRef = useRef(0);
  const modelRowKey = (modelId: string): string => {
    let key = modelRowKeysRef.current.get(modelId);
    if (!key) {
      modelRowKeyCounterRef.current += 1;
      key = `model-row-${modelRowKeyCounterRef.current}`;
      modelRowKeysRef.current.set(modelId, key);
    }
    return key;
  };
  const operationRef = useRef<ProviderOperation>("");
  const [oauthNow, setOauthNow] = useState(() => Date.now());
  const detailDrafts = useRef(new Map<string, ProviderDraft>());
  const detailManualEditsRef = useRef(new Map<string, Set<string>>());
  const detailKey = useRef("");
  const baseUrlErrorId = useId();
  const loadedEndpointRef = useRef("");
  const manualMetadataEditsRef = useRef<Set<string>>(new Set());
  const latestModelMetadataRef = useRef(modelMetadata);
  latestModelMetadataRef.current = modelMetadata;

  const beginOperation = (operation: Exclude<ProviderOperation, "">): boolean => {
    if (operationRef.current) return false;
    operationRef.current = operation;
    setActiveOperation(operation);
    return true;
  };

  const endOperation = (operation: Exclude<ProviderOperation, "">) => {
    if (operationRef.current !== operation) return;
    operationRef.current = "";
    setActiveOperation("");
  };

  const busy = Boolean(activeOperation);

  const providerConfig = PROVIDERS.find((p) => p.id === provider)!;
  const effectiveWireApi = effectiveCustomWireApi(provider, baseUrl, customWireApi);
  // Invalidate connection results via an opaque in-memory revision whenever
  // connection-relevant inputs change, without serializing or copying secrets.
  const awsForEndpoint = providerAws && awsEndpoint === credentialEndpointIdentity(baseUrl) ? providerAws : null;
  const detailScope = detailKey.current === "new" ? "new" : (editingProfileId.trim().toLowerCase() || "edit");
  const dismissConnectionToast = () => {
    const toastId = connectionToastIdRef.current;
    if (!toastId) return;
    connectionToastIdRef.current = null;
    dismissToast(toastId);
  };
  const showConnectionToast = (message: string, type: "success" | "warning" | "error") => {
    dismissConnectionToast();
    connectionToastIdRef.current = pushToast(message, type);
  };
  const dismissRowTestToast = () => {
    const toastId = rowTestToastIdRef.current;
    if (!toastId) return;
    rowTestToastIdRef.current = null;
    dismissToast(toastId);
  };
  const showRowTestToast = (message: string, type: "success" | "warning" | "error") => {
    dismissRowTestToast();
    rowTestToastIdRef.current = pushToast(message, type);
  };
  const invalidateConnectionTest = () => {
    connectionVersionRef.current += 1;
    modelsRefreshSeqRef.current += 1;
    dismissConnectionToast();
    setConnectionTest((current) => (current.status === "idle" ? current : { status: "idle" }));
  };
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      connectionVersionRef.current += 1;
      activeConnectionRunRef.current = 0;
      rowTestVersionRef.current += 1;
      activeRowTestRunRef.current = 0;
      modelsRefreshSeqRef.current += 1;
      dismissConnectionToast();
      dismissRowTestToast();
    };
  }, []);
  useEffect(() => {
    if (!isActive || providerView !== "detail") {
      dismissConnectionToast();
      if (activeConnectionRunRef.current !== 0) {
        connectionVersionRef.current += 1;
        activeConnectionRunRef.current = 0;
        endOperation("test");
        setConnectionTest((current) => (current.status === "testing" ? { status: "idle" } : current));
      }
    }
  }, [isActive, providerView]);
  useEffect(() => {
    if (!isActive) {
      dismissRowTestToast();
      rowTestVersionRef.current += 1;
      if (activeRowTestRunRef.current !== 0) {
        activeRowTestRunRef.current = 0;
        endOperation("test");
      }
      setRowTestState((current) => (current.status === "untested" ? current : { status: "untested" }));
    }
  }, [isActive]);
  useEffect(() => {
    if (!didMountConnectionWatchRef.current) {
      didMountConnectionWatchRef.current = true;
      return;
    }
    invalidateConnectionTest();
  }, [provider, detailScope, baseUrl, effectiveWireApi, apiKey, providerAuthHeader, proxyMode, awsForEndpoint]);
  const isBedrockProvider = provider === "custom" && !!providerAws && credentialEndpointIdentity(baseUrl) === awsEndpoint;

  const responsesCachingEnabled = effectiveWireApi === "responses";
  const showApiFormat = !isBedrockProvider && canChooseApiFormat(provider, baseUrl);
  const showFixedAnthropicFormat = backendProvider(provider) === "anthropic";
  const configuredModelList = availableModelList.filter((item) => item.trim() && !isDraftModelId(item));
  const hiddenModelSet = new Set(hiddenModelIds);
  const visibleConfiguredModels = configuredModelList.filter((id) => !hiddenModelSet.has(id));
  const hasIncompleteModelMapping = availableModelList.some(isDraftModelId);
  const providerUrlValidationMode: ProviderUrlValidationMode = providerView === "detail" && detailKey.current === "new" ? "create" : "edit";
  const baseUrlError = !isBedrockProvider && providerConfig.hasBaseUrl
    ? validateProviderBaseUrl(baseUrl, tr, providerUrlValidationMode)
    : "";
  const hasValidBaseUrl = !baseUrlError;
  const hasRequiredBaseUrl = provider !== "custom" || Boolean(baseUrl.trim());
  const hasRequiredModel = visibleConfiguredModels.length > 0;
  const canDiscoverModels = !busy && hasRequiredBaseUrl && hasValidBaseUrl;
  const canSaveProvider = !busy && hasRequiredBaseUrl && hasValidBaseUrl && hasRequiredModel && !hasIncompleteModelMapping;
  const hiddenStorageProfileKey = editingProfileId || detailKey.current || `${provider}:${credentialEndpointIdentity(baseUrl)}`;

  const draftFromState = (): ProviderDraft => ({
    profileId: editingProfileId,
    aws: providerAws, awsEndpoint,
    provider,
    displayName,
    apiKey,
    authHeader: providerAuthHeader,
    baseUrl,
    modelName,
    smallFastModel,
    availableModelList,
    modelsSource,
    modelMetadata,
    modelLabels,
    configuredReasoningEffort,
    reasoningEffortLevels,
    customWireApi,
    proxyMode,
    thinkingBudget,
    responsesReasoningSummary,
    promptCacheRetention,
    maxTokens,
    imageModel,
    imageSize,
    imageQuality,
    dictationModel,
  });

  const restoreDetailDraft = (draft: ProviderDraft, manualEdits?: Iterable<string>) => {
    modelRowKeysRef.current.clear();
    pendingModelIdEditsRef.current.clear();
    manualMetadataEditsRef.current = new Set(manualEdits ?? []);
    latestModelMetadataRef.current = draft.modelMetadata;
    setEditingProfileId(draft.profileId || "");
    setProviderAws(draft.aws); setAwsEndpoint(draft.awsEndpoint);
    setProvider(draft.provider); setDisplayName(draft.displayName); setApiKey(draft.apiKey);
    setProviderAuthHeader(draft.authHeader);
    setBaseUrl(draft.baseUrl); setModelName(draft.modelName); setSmallFastModel(draft.smallFastModel);
    setAvailableModelList(draft.availableModelList); setModelsSource(draft.modelsSource);
    setModelMetadata(draft.modelMetadata); setModelLabels(draft.modelLabels);
    setConfiguredReasoningEffort(draft.configuredReasoningEffort); setReasoningEffortLevels(draft.reasoningEffortLevels);
    setCustomWireApi(draft.customWireApi); setProxyMode(draft.proxyMode); setThinkingBudget(draft.thinkingBudget);
    setResponsesReasoningSummary(draft.responsesReasoningSummary); setPromptCacheRetention(draft.promptCacheRetention);
    setMaxTokens(draft.maxTokens); setImageModel(draft.imageModel); setImageSize(draft.imageSize); setImageQuality(draft.imageQuality);
    setDictationModel(draft.dictationModel);
  };
  const flushPendingModelIdEdits = (draft: ProviderDraft): ProviderDraft => {
    if (pendingModelIdEditsRef.current.size === 0) return draft;
    const nextModels = [...draft.availableModelList];
    const nextMetadata = { ...draft.modelMetadata };
    const nextLabels = { ...draft.modelLabels };
    let nextModelName = draft.modelName;
    for (const [previousId, rawNextId] of pendingModelIdEditsRef.current.entries()) {
      const idx = nextModels.indexOf(previousId);
      if (idx === -1) continue;
      const nextId = String(rawNextId || "").trim();
      if (!nextId || isDraftModelId(nextId) || nextId === previousId) continue;
      if (nextModels.some((item, i) => i !== idx && item === nextId)) continue;
      nextModels[idx] = nextId;
      const preserveDraft = isDraftModelId(previousId);
      const previousEntry = nextMetadata[previousId];
      const wasManualEdit = manualMetadataEditsRef.current.delete(previousId);
      const carryManualContext = !preserveDraft
        && wasManualEdit
        && Boolean(previousEntry?.context_window_manual && (previousEntry.context_window ?? 0) > 0);
      if (!nextMetadata[nextId]) {
        if (preserveDraft && previousEntry) {
          nextMetadata[nextId] = previousEntry;
        } else if (carryManualContext) {
          nextMetadata[nextId] = {
            context_window: previousEntry.context_window,
            context_window_manual: true,
          };
        } else {
          nextMetadata[nextId] = {};
        }
      }
      delete nextMetadata[previousId];
      if (preserveDraft ? wasManualEdit : carryManualContext) {
        manualMetadataEditsRef.current.add(nextId);
      }
      nextLabels[nextId] = String(nextLabels[previousId] || nextLabels[nextId] || nextId).trim() || nextId;
      delete nextLabels[previousId];
      if (!nextModelName.trim() || isDraftModelId(nextModelName) || nextModelName === previousId) {
        nextModelName = nextId;
      }
    }
    pendingModelIdEditsRef.current.clear();
    return {
      ...draft,
      availableModelList: nextModels,
      modelMetadata: nextMetadata,
      modelLabels: nextLabels,
      modelName: nextModelName,
    };
  };
  const rememberDetail = () => {
    if (providerView === "detail" && detailKey.current) {
      detailDrafts.current.set(detailKey.current, flushPendingModelIdEdits(draftFromState()));
      detailManualEditsRef.current.set(detailKey.current, new Set(manualMetadataEditsRef.current));
    }
  };

  const applyCapabilitySection = (
    nextProvider: ProviderId,
    section: ProviderSection | undefined,
    selectedModel: string,
  ) => {
    const metadata = section?.model_metadata ?? {};
    const declared = metadata[selectedModel];
    const levels = normalizeEffortLevels(
      declared?.reasoning_effort_levels ?? section?.reasoning_effort_levels,
    );
    const configured = String(
      section?.configured_reasoning_effort ?? section?.reasoning_effort ?? "",
    ).trim().toLowerCase();
    const wireApi = effectiveCustomWireApi(
      nextProvider,
      section?.base_url ?? "",
      (section?.wire_api === "responses" || section?.wire_api === "anthropic"
        ? section.wire_api
        : "chat") as CustomWireApi,
    );
    setModelMetadata(metadata);
    setModelLabels(section?.model_labels ?? {});
    setConfiguredReasoningEffort(wireApi === "anthropic" ? "" : configured);
    setReasoningEffortLevels(wireApi === "anthropic" ? [] : levels);
  };

  const selectModel = (nextModel: string) => {
    setModelName(nextModel);
    const declared = modelMetadata[nextModel];
    const levels = normalizeEffortLevels(declared?.reasoning_effort_levels);
    setReasoningEffortLevels(effectiveWireApi === "anthropic" ? [] : levels);
    setConfiguredReasoningEffort(previous => effectiveWireApi === "anthropic" ? ""
      : levels.includes(previous) ? previous
      : levels.includes(declared?.default_reasoning_effort ?? "") ? declared!.default_reasoning_effort! : "");
  };

  const applyProviderSection = (nextProvider: ProviderId, section?: ProviderSection) => {
    const fallback = defaultSectionForProvider(nextProvider);
    loadedEndpointRef.current = credentialEndpointIdentity(section?.base_url ?? fallback.base_url ?? "");
    manualMetadataEditsRef.current.clear();
    modelRowKeysRef.current.clear();
    pendingModelIdEditsRef.current.clear();
    setEditingProfileId(String(section?.profile_id || "").trim().toLowerCase());
    setDisplayName(providerDisplayName(section));
    setApiKey("");
    setProviderAws(section?.aws ?? null);
    setAwsEndpoint(credentialEndpointIdentity(section?.base_url || ""));
    setProviderAuthHeader(Boolean(section?.auth_header));
    setBaseUrl(section?.base_url ?? fallback.base_url ?? "");
    const selectedModel = section?.model ?? fallback.model ?? "";
    setModelName(selectedModel);
    setSmallFastModel(section?.small_fast_model ?? fallback.small_fast_model ?? "");
    const savedModels = section?.available_models ?? fallback.available_models ?? [];
    const models = buildModelChoices(savedModels, section?.model ?? fallback.model ?? "");
    setAvailableModelList(models);
    setDiscoveredModelList([]);
    setModelsSource(section?.models_source ?? "");
    if (backendProvider(nextProvider) === "anthropic") {
      setCustomWireApi("anthropic");
    } else {
      const wire = section?.wire_api === "anthropic" || section?.wire_api === "responses" ? section.wire_api : "chat";
      setCustomWireApi(effectiveCustomWireApi(nextProvider, section?.base_url ?? fallback.base_url ?? "", wire as CustomWireApi));
    }
    setProxyMode(section?.proxy_mode ?? fallback.proxy_mode ?? "inherit");
    setThinkingBudget(Number(section?.thinking_budget ?? fallback.thinking_budget ?? 0) || 0);
    setMaxTokens(Math.max(0, Number(section?.max_tokens ?? fallback.max_tokens ?? 0) || 0));
    setResponsesReasoningSummary(section?.responses_reasoning_summary ?? fallback.responses_reasoning_summary ?? "off");
    const rawWire = section?.wire_api === "anthropic" || section?.wire_api === "responses" ? section.wire_api : "chat";
    const effectiveWire = effectiveCustomWireApi(nextProvider, section?.base_url ?? fallback.base_url ?? "", rawWire as CustomWireApi);
    setPromptCacheRetention(section?.prompt_cache_retention ?? defaultPromptCacheRetention(effectiveWire));
    setImageModel(section?.image_model ?? fallback.image_model ?? "");
    setImageSize(section?.image_size ?? fallback.image_size ?? "1024x1024");
    setImageQuality(section?.image_quality ?? fallback.image_quality ?? "");
    const speech = useAppStore.getState().workbenchPreferences;
    const speechProvider = speech.speechProvider || settingsPayloadRef.current?.provider;
    setDictationModel(localDictationProvider && speechProvider === backendProvider(nextProvider) ? speech.speechModel : "");
    applyCapabilitySection(nextProvider, section ?? fallback, selectedModel);
    clearTransientStatus();
  };

  const pinDetailDraft = () => {
    detailDraftPinnedRef.current = true;
  };

  const clearDetailDraftPin = () => {
    detailDraftPinnedRef.current = false;
  };

  const openProviderList = () => {
    if (operationRef.current) return;
    rememberDetail();
    dismissConnectionToast();
    detailViewOpenRef.current = false;
    setProviderView("list");
    requestAnimationFrame(() => detailTrigger.current?.focus({ preventScroll: true }));
  };
  const clearTransientStatus = () => {
    connectionVersionRef.current += 1;
    modelsRefreshSeqRef.current += 1;
    dismissConnectionToast();
    setModelsStatus("idle");
    setModelsResult(null);
    setConnectionTest({ status: "idle" });
    setDiscoveredModelList([]);
  };

  const cancelDetail = async () => {
    if (!beginOperation("discard")) return;
    const initial = initialDrafts.current.get(detailKey.current);
    if (initial && initial !== JSON.stringify(draftFromState()) && !await showConfirm({
      title: tr("放弃更改"), message: tr("确定放弃对 {v0} 的更改吗？", { v0: displayName.trim() || providerConfig.label }),
      confirmLabel: tr("放弃"), cancelLabel: tr("取消"), danger: true,
    })) {
      endOperation("discard");
      requestAnimationFrame(() => cancelButtonRef.current?.focus({ preventScroll: true }));
      return;
    }
    if (initial) restoreDetailDraft(JSON.parse(initial) as ProviderDraft);
    detailDrafts.current.delete(detailKey.current);
    detailManualEditsRef.current.delete(detailKey.current);
    detailKey.current = "";
    clearDetailDraftPin();
    setSaveError("");
    clearTransientStatus();
    setProviderView("list");
    endOperation("discard");
    requestAnimationFrame(() => detailTrigger.current?.focus({ preventScroll: true }));
  };
  useEffect(() => {
    if (captureInitialDraft.current && providerView === "detail") {
      initialDrafts.current.set(detailKey.current, JSON.stringify(draftFromState()));
      captureInitialDraft.current = false;
    }
  });
  useEffect(() => {
    if (providerView === "detail" && bedrockReturnFocus.current) {
      bedrockReturnFocus.current = false;
      bedrockEntryRef.current?.focus();
    }
  }, [providerView]);
  const openBedrockSetup = () => {
    if (operationRef.current) return;
    rememberDetail(); pinDetailDraft(); setProviderView("bedrock");
  };
  const checkBedrockGovCloud = async (): Promise<BedrockGuidance> => {
    try {
      const response = await fetchWithTimeout(`${apiBase()}/api/llm/bedrock/gov-cloud-check`, { headers: authHeaders() });
      if (!response.ok) return "unverified";
      const result = await response.json() as { isGovCloud: boolean; shouldWarn: boolean };
      return result.shouldWarn ? "warning" : null;
    } catch { return "unverified"; }
  };
  const configureBedrock = async (input: BedrockSignIn): Promise<BedrockGuidance> => {
    if (!beginOperation("bedrock")) throw new Error(tr("正在保存…"));
    const owner = useAppStore.getState();
    const conversationId = owner.conversationId || "";
    const workspaceRoot = owner.workingDirectory;
    const isCurrentOwner = () => {
      const current = useAppStore.getState();
      return (current.conversationId || "") === conversationId && workspaceRootsEqual(current.workingDirectory, workspaceRoot);
    };
    let profileSaved = false;
    try {
      const { method, ...credentials } = input;
      const type = { profile: "profile", environment: "environment", accessKeys: "amazonBedrockAccessKeys", apiKey: "amazonBedrock" }[method];
      const response = await fetchWithTimeout(`${apiBase()}/api/llm/bedrock/setup`, {
        method: "POST", headers: authHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({ type, ...credentials, confirm_sensitive_change: true,
          ...(isBedrockProvider && providerAws?.endpoint ? { endpoint: providerAws.endpoint } : {}) }),
      }, { timeoutMessage: tr("保存提供商配置超时，请重试。") });
      if (!response.ok) throw new Error(errorMessageFromResponseText(await response.text(), response.statusText));
      const savedPayload = await response.json() as LLMSettingsPayload;
      profileSaved = true;
      // The list stays visible while setup applies to its initiating session.
      // Keep the prior active row until that separate operation succeeds.
      setActiveIdentityOverride(activeCardIdentity || "__unapplied__");
      settingsPayloadRef.current = savedPayload;
      onSettingsPayloadChange?.(savedPayload);
      const savedProfileId = String(savedPayload.saved_profile_id || "").trim().toLowerCase();
      const hasSavedProfile = Boolean(savedProfileId && savedPayload.provider_profiles?.[savedProfileId]);
      const section = (hasSavedProfile ? savedPayload.provider_profiles![savedProfileId] : undefined) ?? savedPayload.custom!;
      const appliedProviderId = hasSavedProfile ? savedProfileId : "custom";
      const active = section.model!;
      // A blank composer draft has no durable conversation owner yet. The
      // HTTP save above updates the global provider profile; applying an
      // empty owner through the websocket would race the session's last
      // durable conversation and is rejected by the backend as a stale blank
      // conversation. Apply the per-conversation override only once an
      // actual conversation id exists.
      if (conversationId && applyToConversation) {
        const result = await sendClientCommandAwaitResult({ type: "llm.config.set", provider: appliedProviderId, model: active,
          conversation_id: conversationId, workspace_root: workspaceRoot, source: "settings.provider.bedrock" }, "llm.config.set", { silent: true });
        if (!commandResultSucceeded(result)) throw new Error(result.message || tr("无法应用到发起会话"));
      }
      const nextSectionWithId = hasSavedProfile ? { ...section, profile_id: savedProfileId } : section;
      setProvider("custom"); onProviderChange("custom"); applyProviderSection("custom", nextSectionWithId);
      setActiveIdentityOverride(cardIdentityForDraft("custom", nextSectionWithId));
      if (applyToConversation && isCurrentOwner()) useAppStore.setState({ currentProvider: appliedProviderId, currentProviderId: appliedProviderId, currentModel: active,
        currentProviderBaseUrl: section.base_url ?? "", currentWireApi: "responses",
        availableModels: selectableModelsForProvider(section.available_models ?? [], active, appliedProviderId, section.models_source),
        availableModelLabels: section.model_labels ?? {}, modelsSource: section.models_source ?? "" });
      return await checkBedrockGovCloud();
    } catch (failure) {
      if (profileSaved) throw new Error(`${tr("提供商已保存，但应用失败")}：${formatProviderError(failure)}`);
      throw failure;
    } finally { endOperation("bedrock"); }
  };

  const handledSearchTargetRef = useRef("");
  useEffect(() => {
    if (!searchTarget) {
      handledSearchTargetRef.current = "";
      return;
    }
    if (handledSearchTargetRef.current === searchTarget) return;
    if (!detailKey.current) {
      const activePayload = settingsPayloadRef.current ?? settingsPayload;
      if (!activePayload) return;
      const section = savedOrHistorySectionForUiProvider(activePayload, selectedProvider);
      const key = cardIdentityForDraft(selectedProvider, section ?? {});
      detailKey.current = key;
      const savedDraft = detailDrafts.current.get(key);
      setProvider(selectedProvider);
      if (savedDraft) {
        loadedEndpointRef.current = credentialEndpointIdentity(section?.base_url || "");
        restoreDetailDraft(savedDraft, detailManualEditsRef.current.get(key));
      } else {
        captureInitialDraft.current = true;
        applyProviderSection(selectedProvider, section);
      }
      const profileKey = String(section?.profile_id || "").trim().toLowerCase() || key;
      const storedHidden = readHiddenModelsRecord(profileKey);
      setHiddenModelIds(storedHidden.ids);
      if (storedHidden.ids.length > 0) {
        setAvailableModelList((current) => [...new Set([...current, ...storedHidden.ids])]);
        if (storedHidden.metadata) {
          setModelMetadata((current) => ({ ...storedHidden.metadata, ...current }));
        }
      }
    }
    handledSearchTargetRef.current = searchTarget;
    pinDetailDraft();
    setProviderView("detail");
  }, [searchTarget, settingsPayload, selectedProvider]);

  useEffect(() => {
    if (detailDraftPinnedRef.current) return;
    setProvider(selectedProvider);
    applyProviderSection(selectedProvider, savedOrHistorySectionForUiProvider(settingsPayload, selectedProvider));
  }, [selectedProvider, settingsPayload, dictationRevision]);

  useEffect(() => {
    if (!isActive) return;
    if (!oauthFlow?.expiresAt) return undefined;
    setOauthNow(Date.now());
    const timer = window.setInterval(() => setOauthNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [oauthFlow?.expiresAt, isActive]);

  useEffect(() => {
    if (!isActive) return;
    let active = true;
    setOauthSupported(false);
    setOauthConfigured(false);
    const owner = activeConversationId?.trim();
    if (!owner) return () => { active = false; };
    void sendClientCommandAwaitResult(
      {
        type: "llm.provider.oauth.status",
        provider: backendProvider(provider),
        conversation_id: owner,
      } as ProviderOAuthCommand,
      "llm.provider.oauth.status",
      { timeoutMs: 10_000, silent: true },
    ).then((result) => {
      if (!active || !commandResultSucceeded(result)) return;
      const data = (result as { data?: Record<string, unknown> }).data ?? {};
      setOauthSupported(Boolean(data.oauth_supported));
      setOauthConfigured(Boolean(data.configured));
    }).catch(() => undefined);
    return () => { active = false; };
  }, [provider, activeConversationId, isActive]);

  const oauthAction = async (action: "login" | "logout") => {
    const owner = activeConversationId?.trim();
    if (!owner) {
      pushToast(tr("请先打开一个会话，再进行提供商 OAuth 登录。"), "warning");
      return;
    }
    if (!beginOperation("oauth")) return;
    const providerId = backendProvider(provider);
    try {
      const command: ProviderOAuthCommand = {
        type: `llm.provider.oauth.${action}`,
        provider: providerId,
        conversation_id: owner,
      };
      const result = await sendClientCommandAwaitResult(command, command.type, { timeoutMs: 300_000 });
      if (!commandResultSucceeded(result)) throw new Error(String((result as { message?: string }).message || tr("OAuth 操作失败")));
      setOauthConfigured(action === "login");
      useAppStore.getState().clearProviderOAuthFlow(owner, providerId);
      pushToast(action === "login" ? tr("提供商已登录") : tr("已退出提供商登录"), "success");
    } catch (error) {
      const message = formatProviderError(error);
      const state = useAppStore.getState();
      const existing = state.providerOAuthFlowsByConversation[owner]?.[providerId];
      state.setProviderOAuthFlow({
        ...existing,
        conversationId: owner,
        provider: providerId,
        phase: "error",
        message,
        updatedAt: Date.now(),
      });
      pushToast(tr("OAuth 操作失败：{v0}", { v0: message }), "error");
    } finally {
      endOperation("oauth");
    }
  };

  const openOAuthTarget = async (target: string) => {
    if (!isSafeOAuthUrl(target)) {
      pushToast(tr("OAuth 链接不是安全的 HTTP(S) 地址，已拒绝打开。"), "error");
      return;
    }
    try {
      let opened = false;
      if (isDesktop()) {
        opened = (await openExternal(target)) === true;
      } else if (typeof window !== "undefined" && typeof window.open === "function") {
        const popup = window.open(target, "_blank", "noopener,noreferrer");
        if (popup) popup.opener = null;
        opened = Boolean(popup);
      }
      if (!opened) pushToast(tr("浏览器未能打开授权链接，请检查弹窗设置后重试。"), "warning");
    } catch (error) {
      pushToast(tr("打开授权链接失败：{v0}", { v0: formatProviderError(error) }), "error");
    }
  };

  const selectProviderPreset = (id: ProviderId) => {
    if (operationRef.current) return;
    const retainedProfileId = detailKey.current === "new" ? "" : editingProfileId;
    pinDetailDraft();
    setProvider(id);
    applyProviderSection(id, defaultSectionForProvider(id));
    setEditingProfileId(retainedProfileId);
    setDisplayName("");
    setApiKey("");
    clearTransientStatus();
    setModelsSource("");
    onProviderChange(id);
  };

  const clearDiscoveredModels = () => {
    modelsRefreshSeqRef.current += 1;
    setDiscoveredModelList([]);
    setModelsStatus("idle");
    setModelsResult(null);
    setModelsSource("");
  };

  const addProvider = () => {
    if (operationRef.current) return;
    if (providerView === "detail" && detailKey.current === "new") { openProviderList(); return; }
    rememberDetail();
    setSaveError("");
    clearTransientStatus();
    detailKey.current = "new";
    const existingDraft = detailDrafts.current.get("new");
    if (existingDraft) {
      loadedEndpointRef.current = "";
      restoreDetailDraft(existingDraft, detailManualEditsRef.current.get("new")); pinDetailDraft(); setProviderView("detail"); onProviderChange(existingDraft.provider);
      return;
    }
    captureInitialDraft.current = true;
    setProvider("custom");
    applyProviderSection("custom", {
      display_name: "",
      base_url: "",
      model: "",
      available_models: [],
      wire_api: "chat",
      proxy_mode: "inherit",
      thinking_budget: 0,
      responses_reasoning_summary: "off",
      prompt_cache_retention: "",
    });
    setEditingProfileId("");
    setDisplayName("");
    setApiKey("");
    setModelsSource("");
    pinDetailDraft();
    setProviderView("detail");
    onProviderChange("custom");
  };

  const providerForHistoryEntry = (entry: ProviderHistoryEntry): ProviderId => {
    const rawProvider = String(entry.provider || "").trim().toLowerCase();
    const providerId = String(entry.provider_id || "").trim().toLowerCase();
    if (rawProvider === "anthropic" || providerId === "anthropic") return "anthropic";
    if (rawProvider === "openai" || providerId === "openai") return "openai";
    return "custom";
  };

  const historyEntryKey = (entry: ProviderHistoryEntry, index = 0) =>
    [
      entry.profile_id || "",
      entry.provider || backendProvider(provider),
      entry.provider_id || "",
      entry.base_url || "",
      entry.wire_api || "",
      entry.model || "",
      index,
    ].join("::");

  const deleteHistoryEntry = async (entry: ProviderHistoryEntry, index: number, targetCard?: ProviderCard) => {
    const key = historyEntryKey(entry, index);
    if (operationRef.current || deleteDialogOpenRef.current) return;
    const currentPayload = settingsPayloadRef.current ?? settingsPayload;
    const savedActiveDefault = resolveSavedActiveDefaultTarget({
      entry,
      targetCard,
      settingsPayload: currentPayload,
      fallbackLabel: historyLabel(entry),
    });

    const executeDeleteRequest = async (replacementProfileId?: string) => {
      if (!beginOperation("delete")) {
        throw new Error(isEn ? "Another operation is in progress. Try again." : "正在执行其他操作，请稍后重试。");
      }
      setDeletingHistoryKey(key);
      try {
        const persistedTarget = replacementProfileId ? savedActiveDefault?.section : undefined;
        const persistedProfileId = replacementProfileId
          ? savedActiveDefault?.profileId
          : entry.profile_id;
        const requestProvider = persistedTarget?.provider || entry.provider || backendProvider(provider);
        const res = await fetchWithTimeout(`${apiBase()}/api/llm/provider-history`, {
          method: "DELETE",
          headers: authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({
            confirm_sensitive_change: true,
            ...(persistedProfileId ? { profile_id: persistedProfileId } : {}),
            ...(replacementProfileId ? { replacement_profile_id: replacementProfileId } : {}),
            provider: requestProvider,
            provider_id: persistedTarget ? requestProvider : (entry.provider_id || ""),
            base_url: persistedTarget?.base_url ?? entry.base_url ?? "",
            model: persistedTarget?.model ?? entry.model ?? "",
            wire_api: persistedTarget?.wire_api ?? entry.wire_api ?? "",
            clear_api_key: true,
          }),
        }, { timeoutMessage: tr("删除提供商配置超时，请重试。") });
        if (!res.ok) {
          const text = await res.text().catch(() => "");
          throw new Error(errorMessageFromResponseText(text, res.statusText));
        }
        const savedPayload = await res.json() as LLMSettingsPayload;
        settingsPayloadRef.current = savedPayload;
        onSettingsPayloadChange?.(savedPayload);
        const deletedIdentity = targetCard?.identity
          || cardIdentityForDraft(providerForHistoryEntry(entry), sectionFromHistoryEntry(entry) ?? {});
        detailDrafts.current.delete(deletedIdentity);
        initialDrafts.current.delete(deletedIdentity);
        setActiveIdentityOverride((current) => (replacementProfileId || current === deletedIdentity ? "" : current));
        if (detailKey.current === deletedIdentity) {
          detailKey.current = "";
          setEditingProfileId("");
          clearDetailDraftPin();
          setProviderView("list");
          setSaveError("");
        }
        if (!detailDraftPinnedRef.current) {
          const nextProvider = (replacementProfileId ? toActiveUiProvider(savedPayload) : "") || provider;
          if (replacementProfileId && nextProvider !== provider) {
            setProvider(nextProvider);
            onProviderChange(nextProvider);
          }
          applyProviderSection(nextProvider, savedOrHistorySectionForUiProvider(savedPayload, nextProvider));
        }
        if (localDictationProvider) window.dispatchEvent(new CustomEvent("dictation:service-changed", { detail: { provider: entry.provider || backendProvider(provider) } }));
        pushToast(tr("提供商配置已删除"), "success");
      } finally {
        setDeletingHistoryKey("");
        endOperation("delete");
      }
    };

    if (savedActiveDefault) {
      const candidates = collectReplacementProviderCandidates(
        savedActiveDefault.profileId,
        providerCards,
        currentPayload,
      );
      deleteDialogOpenRef.current = true;
      try {
        await openDefaultProviderDeleteDialog({
          target: savedActiveDefault,
          candidates,
          onConfirm: async (replacementProfileId) => {
            await executeDeleteRequest(replacementProfileId);
          },
        });
      } finally {
        deleteDialogOpenRef.current = false;
      }
      return;
    }

    deleteDialogOpenRef.current = true;
    let confirmed = false;
    try {
      confirmed = await showConfirm({
        title: tr("删除提供商配置"),
        message: tr("确定删除“{v0}”吗？保存的配置和凭据将被移除。", { v0: historyLabel(entry) }),
        confirmLabel: tr("删除"),
        cancelLabel: tr("取消"),
        danger: true,
      });
    } finally {
      deleteDialogOpenRef.current = false;
    }
    if (!confirmed) return;
    try {
      await executeDeleteRequest();
    } catch (error) {
      pushToast(tr("提供商删除失败：{v0}", { v0: formatProviderError(error) }), "error");
    }
  };

  const payload = (
    draft = draftFromState(),
    options: { activate?: boolean; includeProvider?: boolean; metadataIdsFilter?: Set<string>; validationMode?: ProviderUrlValidationMode; profileMode?: "create" | "edit" | "activate"; hiddenIds?: ReadonlySet<string> } = {},
  ) => {
    const bp = backendProvider(draft.provider);
    const wireApi = effectiveCustomWireApi(draft.provider, draft.baseUrl, draft.customWireApi);
    const allConfiguredModels = draft.availableModelList
      .map((item) => item.trim())
      .filter((item) => item && !isDraftModelId(item));
    const activeHiddenIds = options.hiddenIds ?? hiddenModelSet;
    const configuredModels = allConfiguredModels.filter((id) => !activeHiddenIds.has(id));
    const effectiveConfigured = configuredModels.length > 0 ? configuredModels : allConfiguredModels;
    const activeModel = effectiveConfigured.includes(draft.modelName.trim())
      ? draft.modelName.trim()
      : effectiveConfigured[0] || "";
    const configuredModelMetadata = Object.fromEntries(
      effectiveConfigured
        .filter((id) => draft.modelMetadata[id] && (!options.metadataIdsFilter || options.metadataIdsFilter.has(id)))
        .map((id) => {
          const { discovered_context_window: _ignored, ...persisted } = draft.modelMetadata[id];
          return [id, persisted];
        }),
    );
    const configuredModelLabels = Object.fromEntries(
      effectiveConfigured.map((id) => [id, id]),
    );
    const includeProfileId = options.profileMode !== "create" && Boolean(draft.profileId.trim());
    const normalizedProfileId = includeProfileId ? draft.profileId.trim().toLowerCase() : "";
    const section = {
      ...(normalizedProfileId ? { profile_id: normalizedProfileId } : {}),
      display_name: draft.displayName.trim(),
      // Only the dedicated Bedrock setup flow replaces login details.
      // Omission keeps the original host configuration on an ordinary edit.
      ...(draft.aws && draft.awsEndpoint === credentialEndpointIdentity(draft.baseUrl) ? {} : { aws: null }),
      // This form edits the key only. The backend resolves stored credentials
      // and headers against the selected profile and its exact endpoint.
      ...(draft.apiKey.trim() ? { api_key: draft.apiKey.trim() } : {}),
      auth_header: draft.authHeader,
      base_url: draft.baseUrl.trim(),
      model: activeModel,
      small_fast_model: draft.smallFastModel.trim(),
      available_models: effectiveConfigured,
      models_source: draft.modelsSource || undefined,
      model_metadata: configuredModelMetadata,
      model_labels: configuredModelLabels,
      reasoning_effort: wireApi !== "anthropic" && (bp === "openai" || bp === "custom") ? draft.configuredReasoningEffort : undefined,
      reasoning_effort_levels: wireApi !== "anthropic" && (bp === "openai" || bp === "custom") ? draft.reasoningEffortLevels : undefined,
      thinking_budget: backendProvider(draft.provider) === "anthropic" || wireApi === "anthropic" ? draft.thinkingBudget : undefined,
      wire_api: bp === "openai" || bp === "custom" ? wireApi : undefined,
      proxy_mode: draft.proxyMode,
      responses_reasoning_summary: bp === "openai" || wireApi === "responses" ? draft.responsesReasoningSummary : undefined,
      prompt_cache_retention: wireApi === "responses" ? draft.promptCacheRetention : undefined,
      max_tokens: Math.max(0, Math.trunc(draft.maxTokens || 0)),
      // Images are a capability of this Provider profile. New saves never
      // create a second endpoint/key; old image_* fields remain readable by
      // the backend for migration compatibility.
      image_mode: "inherit",
      image_base_url: "",
      image_model: draft.imageModel.trim()
        || (isDedicatedImageModel(activeModel)
          ? activeModel
          : configuredModels.find(isDedicatedImageModel) || ""),
      image_size: draft.imageSize || "1024x1024",
      image_quality: draft.imageQuality,
    };
    return {
      confirm_sensitive_change: true,
      ...(options.validationMode ? { validation_mode: options.validationMode } : {}),
      ...(options.profileMode ? { profile_mode: options.profileMode } : {}),
      ...(normalizedProfileId ? { profile_id: normalizedProfileId } : {}),
      ...(options.activate || options.includeProvider ? { provider: bp } : {}),
      [bp]: section,
    };
  };

  const saveProvider = async (
    draft = draftFromState(),
    options: { activate?: boolean; quiet?: boolean; activatePersistedProfileOnly?: boolean } = {},
  ) => {
    const draftIsBedrock = draft.provider === "custom" && !!draft.aws && credentialEndpointIdentity(draft.baseUrl) === draft.awsEndpoint;
    const draftHasBaseUrl = PROVIDERS.find((item) => item.id === draft.provider)?.hasBaseUrl ?? false;
    const profileMode: "create" | "edit" | "activate" = options.activate
      ? "activate"
      : (detailKey.current === "new" ? "create" : "edit");
    const validationMode: ProviderUrlValidationMode = options.activate
      ? "edit"
      : (detailKey.current === "new" ? "create" : "edit");
    const draftBaseUrlError = !draftIsBedrock && draftHasBaseUrl ? validateProviderBaseUrl(draft.baseUrl, tr, validationMode) : "";
    if (draftBaseUrlError) {
      if (!options.activate) {
        setSaveError(draftBaseUrlError);
        requestAnimationFrame(() => saveErrorRef.current?.focus());
      } else {
        pushToast(draftBaseUrlError, "error");
      }
      return;
    }
    if (!beginOperation("save")) return;
    const ownerAtSave = useAppStore.getState();
    const conversationId = ownerAtSave.conversationId || "";
    const workspaceRoot = ownerAtSave.workingDirectory;
    const isCurrentOwner = () => {
      const current = useAppStore.getState();
      return (current.conversationId || "") === conversationId
        && workspaceRootsEqual(current.workingDirectory, workspaceRoot);
    };
    let profileSaved = false;
    setSaving(true);
    setSaveError("");
    try {
      const requestBody = options.activatePersistedProfileOnly
        ? {
            confirm_sensitive_change: true,
            validation_mode: validationMode,
            profile_mode: "activate" as const,
            profile_id: draft.profileId.trim().toLowerCase(),
            provider: backendProvider(draft.provider),
          }
        : payload(draft, {
            activate: options.activate,
            validationMode,
            profileMode,
            ...(options.activate ? { hiddenIds: new Set<string>() } : {}),
          });
      const res = await fetchWithTimeout(`${apiBase()}/api/llm/settings`, {
        method: "PUT",
        headers: authHeaders({ "content-type": "application/json" }),
        body: JSON.stringify(requestBody),
      }, { timeoutMessage: tr("保存提供商配置超时，请重试。") });
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(errorMessageFromResponseText(text, res.statusText));
      }
      const saved = await res.json();
      profileSaved = true;
      const savedPayload = saved as LLMSettingsPayload;
      settingsPayloadRef.current = savedPayload;
      onSettingsPayloadChange?.(savedPayload);
      const bp = backendProvider(draft.provider);
      const speech = useAppStore.getState().workbenchPreferences;
      if (localDictationProvider && !options.activate && effectiveCustomWireApi(draft.provider, draft.baseUrl, draft.customWireApi) !== "anthropic"
        && (draft.dictationModel.trim() || (speech.speechProvider || savedPayload.provider) === bp)) {
        await saveDictationPreferences({ speechProvider: bp, speechModel: draft.dictationModel.trim(), speechEnabled: Boolean(draft.dictationModel.trim()) });
      }
      if (localDictationProvider) window.dispatchEvent(new CustomEvent("dictation:service-changed", { detail: { provider: bp } }));
      const savedProfileId = String(
        savedPayload.saved_profile_id
        || (!options.activate && profileMode === "edit" ? draft.profileId : "")
        || (options.activate ? (draft.profileId || savedPayload.active_provider_id || "") : ""),
      ).trim().toLowerCase();
      const hasSavedProfile = Boolean(savedProfileId && savedPayload.provider_profiles?.[savedProfileId]);
      const section = (
        hasSavedProfile ? savedPayload.provider_profiles![savedProfileId] : undefined
      ) ?? (savedPayload[bp] as ProviderSection | undefined);
      const appliedProviderId = hasSavedProfile ? savedProfileId : bp;
      setEditingProfileId(hasSavedProfile ? savedProfileId : (options.activate ? "" : draft.profileId));
      setProvider(draft.provider);
      onProviderChange(draft.provider);
      setDisplayName(providerDisplayName(section) || draft.displayName);
      setApiKey("");
      setBaseUrl(section?.base_url ?? draft.baseUrl);
      setSmallFastModel(section?.small_fast_model ?? draft.smallFastModel);
      const active = String(section?.model || draft.modelName || saved.active_model || "");
      if (active) {
        setModelName(active);
      }
      if (section?.available_models) {
        setAvailableModelList(section.available_models);
      }
      const savedModels = section?.available_models ?? draft.availableModelList.filter((id) => !isDraftModelId(id));
      const identityModelLabels = Object.fromEntries(savedModels.map((id) => [id, id]));
      setModelLabels(identityModelLabels);
      setModelsSource(section?.models_source ?? "");
      setProxyMode(section?.proxy_mode ?? draft.proxyMode);
      setThinkingBudget(Number(section?.thinking_budget ?? draft.thinkingBudget) || 0);
      setMaxTokens(Math.max(0, Number(section?.max_tokens ?? draft.maxTokens) || 0));
      setImageModel(section?.image_model ?? draft.imageModel);
      setImageSize(section?.image_size ?? draft.imageSize);
      setImageQuality(section?.image_quality ?? draft.imageQuality);
      setResponsesReasoningSummary(section?.responses_reasoning_summary ?? draft.responsesReasoningSummary);
      setPromptCacheRetention(section?.prompt_cache_retention ?? draft.promptCacheRetention);
      loadedEndpointRef.current = credentialEndpointIdentity(section?.base_url || draft.baseUrl);
      manualMetadataEditsRef.current.clear();
      applyCapabilitySection(draft.provider, section, active || draft.modelName);
      // Persisting a global profile and applying it to this conversation are
      // separate operations. The latter retains the initiating owner across IO.
      if (conversationId && applyToConversation) {
        const result = await sendClientCommandAwaitResult({
          type: "llm.config.set", provider: appliedProviderId, model: active || draft.modelName,
          conversation_id: conversationId, workspace_root: workspaceRoot,
          source: options.activate ? "settings.provider.activate" : "settings.provider.save",
        }, "llm.config.set", { silent: true });
        if (!commandResultSucceeded(result)) throw new Error(result.message || tr("无法应用到发起会话"));
      }
      const composerModels = selectableModelsForProvider(
        section?.available_models ?? draft.availableModelList,
        active || draft.modelName,
        appliedProviderId,
        section?.models_source ?? draft.modelsSource,
      );
      if (applyToConversation && isCurrentOwner()) useAppStore.setState({
        currentProvider: appliedProviderId,
        currentModel: active || draft.modelName,
        availableModels: composerModels,
        availableModelLabels: identityModelLabels,
        modelsSource: section?.models_source ?? draft.modelsSource ?? "",
        currentProviderId: appliedProviderId,
        currentProviderBaseUrl: section?.base_url ?? draft.baseUrl,
        currentWireApi: section?.wire_api ?? effectiveCustomWireApi(
          draft.provider,
          section?.base_url ?? draft.baseUrl,
          draft.customWireApi,
        ),
      });
      const appliedWireApi = bp === "openai" || bp === "custom"
        ? effectiveCustomWireApi(draft.provider, section?.base_url || draft.baseUrl, ((section?.wire_api as CustomWireApi | undefined) || effectiveCustomWireApi(draft.provider, draft.baseUrl, draft.customWireApi)))
        : undefined;
      if (appliedWireApi) setCustomWireApi(appliedWireApi);
      const savedIdentity = cardIdentityForDraft(draft.provider, {
        profile_id: hasSavedProfile ? savedProfileId : undefined,
        base_url: section?.base_url || draft.baseUrl,
        wire_api: section?.wire_api || effectiveCustomWireApi(
          draft.provider,
          section?.base_url || draft.baseUrl,
          draft.customWireApi,
        ),
      });
      if (options.activate) {
        setActiveIdentityOverride(savedIdentity);
      }
      if (options.activate || savedIdentity === activeRowIdentityRef.current) {
        setRowSaveRevision((current) => current + 1);
      }
      if (!options.quiet) {
        pushToast(
          options.activate
            ? tr("已设为 API 默认 · 模型：{v0}", { v0: active || draft.modelName })
            : tr("提供商已保存 · 模型：{v0}", { v0: active || draft.modelName }),
          "success",
        );
      }
      setProviderView("list");
      if (!options.activate) {
        detailDrafts.current.delete(detailKey.current);
        initialDrafts.current.delete(detailKey.current);
        detailKey.current = "";
        setEditingProfileId("");
        requestAnimationFrame(() => detailTrigger.current?.focus({ preventScroll: true }));
      }
      clearDetailDraftPin();
    } catch (error) {
      const message = `${profileSaved ? tr("提供商已保存，但应用失败") : tr("提供商保存失败")}：${formatProviderError(error)}`;
      pushToast(message, "error");
      if (!options.activate) {
        setSaveError(message);
        requestAnimationFrame(() => saveErrorRef.current?.focus());
      }
    } finally {
      setSaving(false);
      endOperation("save");
    }
  };

  const draftFromSection = (nextProvider: ProviderId, section?: ProviderSection): ProviderDraft => {
    const fallback = defaultSectionForProvider(nextProvider);
    const nextBaseUrl = section?.base_url ?? fallback.base_url ?? "";
    const nextModel = section?.model ?? fallback.model ?? "";
    const savedModels = section?.available_models ?? fallback.available_models ?? [];
    const nextModels = buildModelChoices(savedModels, nextModel);
    const wire = backendProvider(nextProvider) === "anthropic"
      ? "anthropic"
      : effectiveCustomWireApi(
        nextProvider,
        nextBaseUrl,
        (section?.wire_api === "anthropic" || section?.wire_api === "responses" ? section.wire_api : "chat") as CustomWireApi,
      );
    return {
      profileId: String(section?.profile_id || "").trim().toLowerCase(),
      provider: nextProvider,
      aws: section?.aws ?? null,
      awsEndpoint: credentialEndpointIdentity(nextBaseUrl),
      displayName: providerDisplayName(section),
      apiKey: "",
      authHeader: section?.auth_header === true,
      baseUrl: nextBaseUrl,
      modelName: nextModel,
      smallFastModel: section?.small_fast_model ?? fallback.small_fast_model ?? "",
      availableModelList: nextModels,
      modelsSource: section?.models_source ?? "",
      modelMetadata: section?.model_metadata ?? {},
      modelLabels: section?.model_labels ?? {},
      configuredReasoningEffort: String(
        section?.configured_reasoning_effort ?? section?.reasoning_effort ?? "",
      ).trim().toLowerCase(),
      reasoningEffortLevels: normalizeEffortLevels(section?.reasoning_effort_levels),
      customWireApi: wire,
      proxyMode: section?.proxy_mode ?? fallback.proxy_mode ?? "inherit",
      thinkingBudget: Number(section?.thinking_budget ?? fallback.thinking_budget ?? 0) || 0,
      responsesReasoningSummary: section?.responses_reasoning_summary ?? fallback.responses_reasoning_summary ?? "off",
      promptCacheRetention: section?.prompt_cache_retention ?? defaultPromptCacheRetention(wire),
      maxTokens: Math.max(0, Number(section?.max_tokens ?? fallback.max_tokens ?? 0) || 0),
      imageModel: section?.image_model ?? fallback.image_model ?? "",
      imageSize: section?.image_size ?? fallback.image_size ?? "1024x1024",
      imageQuality: section?.image_quality ?? fallback.image_quality ?? "",
      dictationModel: (useAppStore.getState().workbenchPreferences.speechProvider || settingsPayloadRef.current?.provider) === backendProvider(nextProvider)
        ? useAppStore.getState().workbenchPreferences.speechModel : "",
    };
  };

  const editProviderCard = (card: ProviderCard) => {
    if (operationRef.current) return;
    const key = card.identity;
    if (providerView === "detail" && detailKey.current === key) { openProviderList(); return; }
    rememberDetail();
    setSaveError("");
    detailKey.current = key;
    pinDetailDraft();
    setProvider(card.provider);
    const savedDraft = detailDrafts.current.get(key);
    if (savedDraft) {
      loadedEndpointRef.current = credentialEndpointIdentity(card.section.base_url || "");
      restoreDetailDraft(savedDraft, detailManualEditsRef.current.get(key));
    } else { captureInitialDraft.current = true; applyProviderSection(card.provider, card.section); }
    clearTransientStatus();
    const storedHidden = readHiddenModelsRecord(card.profileId || key);
    setHiddenModelIds(storedHidden.ids);
    if (storedHidden.ids.length > 0) {
      setAvailableModelList((current) => [...new Set([...current, ...storedHidden.ids])]);
      if (storedHidden.metadata) {
        setModelMetadata((current) => ({ ...storedHidden.metadata, ...current }));
      }
    }
    setProviderView("detail");
    onProviderChange(card.provider);
  };

  const useProviderCard = async (card: ProviderCard) => {
    if (operationRef.current) return;
    rememberDetail();
    setProviderView("list");
    clearDetailDraftPin();
    const savedPayload = settingsPayloadRef.current ?? settingsPayload;
    const profileId = String(card.profileId || card.section.profile_id || "").trim().toLowerCase();
    const persistedProfiles = savedPayload?.provider_profiles;
    const isPersistedProfile = Boolean(
      profileId
      && persistedProfiles
      && Object.prototype.hasOwnProperty.call(persistedProfiles, profileId),
    );
    if (!isPersistedProfile) {
      setProvider(card.provider);
      applyProviderSection(card.provider, card.section);
    }
    await saveProvider(draftFromSection(card.provider, card.section), {
      activate: true,
      activatePersistedProfileOnly: isPersistedProfile,
    });
  };

  const addModelMapping = () => {
    draftModelCounterRef.current += 1;
    const draftId = `${DRAFT_MODEL_PREFIX}${draftModelCounterRef.current}`;
    setAvailableModelList((current) => [...current, draftId]);
    setModelMetadata((current) => ({ ...current, [draftId]: {} }));
    setModelLabels((current) => ({ ...current, [draftId]: "" }));
  };

  const updateModelMappingId = (previousId: string, rawNextId: string) => {
    const nextId = String(rawNextId || "").trim();
    if (!nextId || isDraftModelId(nextId)) return isDraftModelId(previousId) ? "" : previousId;
    if (nextId === previousId) return previousId;
    if (availableModelList.some((item) => item === nextId && item !== previousId)) {
      pushToast(tr("这个模型已经添加。"), "warning");
      return isDraftModelId(previousId) ? "" : previousId;
    }

    const existingRowKey = modelRowKeysRef.current.get(previousId);
    if (existingRowKey) {
      modelRowKeysRef.current.delete(previousId);
      modelRowKeysRef.current.set(nextId, existingRowKey);
    }
    setAvailableModelList((current) => current.map((item) => item === previousId ? nextId : item));
    const preserveDraft = isDraftModelId(previousId);
    const wasManualEdit = manualMetadataEditsRef.current.delete(previousId);
    const previousSnapshot = latestModelMetadataRef.current[previousId];
    const carryManualContext = !preserveDraft
      && wasManualEdit
      && Boolean(previousSnapshot?.context_window_manual && (previousSnapshot.context_window ?? 0) > 0);
    setModelMetadata((current) => {
      const next = { ...current };
      const previousEntry = next[previousId];
      if (!next[nextId]) {
        if (preserveDraft && previousEntry) {
          next[nextId] = previousEntry;
        } else if (wasManualEdit && previousEntry?.context_window_manual && (previousEntry.context_window ?? 0) > 0) {
          // Carry only a context window manually edited during this session;
          // never inherit loaded/probed capabilities or metadata onto a new ID.
          next[nextId] = {
            context_window: previousEntry.context_window,
            context_window_manual: true,
          };
        } else {
          next[nextId] = {};
        }
      }
      delete next[previousId];
      return next;
    });
    if (preserveDraft ? wasManualEdit : carryManualContext) {
      manualMetadataEditsRef.current.add(nextId);
    }
    setModelLabels((current) => {
      const next = { ...current };
      next[nextId] = String(next[previousId] || next[nextId] || nextId).trim() || nextId;
      delete next[previousId];
      return next;
    });
    if (!modelName.trim() || isDraftModelId(modelName) || modelName === previousId) {
      selectModel(nextId);
    }
    return nextId;
  };

  const removeModelMapping = (modelId: string) => {
    modelRowKeysRef.current.delete(modelId);
    pendingModelIdEditsRef.current.delete(modelId);
    manualMetadataEditsRef.current.delete(modelId);
    const next = availableModelList.filter((item) => item !== modelId);
    setAvailableModelList(next);
    setModelMetadata((current) => {
      const copy = { ...current };
      delete copy[modelId];
      return copy;
    });
    setModelLabels((current) => {
      const copy = { ...current };
      delete copy[modelId];
      return copy;
    });
    if (modelName === modelId) {
      selectModel(next.find((item) => !isDraftModelId(item)) || "");
    }
  };

  const updateModelContext = (modelId: string, rawValue: string) => {
    const value = Math.max(0, Math.trunc(Number(rawValue) || 0));
    manualMetadataEditsRef.current.add(modelId);
    const existing = { ...(latestModelMetadataRef.current[modelId] ?? {}) };
    if (value > 0) {
      existing.context_window = value;
      existing.context_window_manual = true;
    } else {
      delete existing.context_window;
      delete existing.context_window_manual;
    }
    delete existing.discovered_context_window;
    latestModelMetadataRef.current = { ...latestModelMetadataRef.current, [modelId]: existing };
    setModelMetadata((current) => ({ ...current, [modelId]: existing }));
  };

  const useDiscoveredModelContext = (modelId: string, value: number) => {
    manualMetadataEditsRef.current.add(modelId);
    setModelMetadata((current) => {
      const existing = { ...(current[modelId] ?? {}) };
      if (value > 0) existing.context_window = value;
      delete existing.context_window_manual;
      delete existing.discovered_context_window;
      return { ...current, [modelId]: existing };
    });
  };

  const updateModelBehaviorField = <K extends keyof ProviderModelMetadata>(
    modelId: string,
    key: K,
    value: ProviderModelMetadata[K],
  ) => {
    manualMetadataEditsRef.current.add(modelId);
    setModelMetadata((previous) => ({
      ...previous,
      [modelId]: { ...previous[modelId], [key]: value },
    }));
  };

  const toggleModelVisibility = (modelId: string) => {
    if (!modelId || isDraftModelId(modelId)) return;
    const isCurrentlyHidden = hiddenModelIds.includes(modelId);
    if (!isCurrentlyHidden && visibleConfiguredModels.length <= 1) {
      pushToast(isEn ? "Keep at least one visible model in this provider." : "请至少保留一个可见模型。", "warning");
      return;
    }
    const nextHidden = isCurrentlyHidden
      ? hiddenModelIds.filter((id) => id !== modelId)
      : [...hiddenModelIds, modelId];
    setHiddenModelIds(nextHidden);
    writeHiddenModelsRecord(hiddenStorageProfileKey, nextHidden, modelMetadata);
    if (!isCurrentlyHidden && modelName === modelId) {
      const fallback = configuredModelList.find((id) => id !== modelId && !nextHidden.includes(id)) || "";
      if (fallback) selectModel(fallback);
    }
  };

  const executeConnectionProbe = async (
    requestBody: Record<string, unknown>,
    isStale: () => boolean,
  ): Promise<
    | { ok: true; latencyMs: number; statusCode: number; detailMessage: string; rowMessage: string }
    | {
        ok: false;
        latencyMs: number;
        statusCode: number | null;
        detailMessage: string;
        rowMessage: string;
        hint?: string;
        toastType: "warning" | "error";
        detailToastMessage: string;
        rowToastMessage: string;
      }
    | null
  > => {
    const startedAt = typeof performance !== "undefined" ? performance.now() : Date.now();
    const elapsed = () => Math.max(1, Math.round((typeof performance !== "undefined" ? performance.now() : Date.now()) - startedAt));
    try {
      const res = await fetchWithTimeout(`${apiBase()}/api/llm/models/refresh`, {
        method: "POST",
        headers: authHeaders({ "content-type": "application/json" }),
        body: JSON.stringify(requestBody),
      }, { timeoutMessage: isEn ? "Connection test timed out." : "连接测试超时，请检查接口地址与网络代理。" });
      const latencyMs = elapsed();
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        if (isStale()) return null;
        const rawMessage = errorMessageFromResponseText(text, res.statusText || `HTTP ${res.status}`);
        const rowMessage = safeHttpFailureSummary(tr, isEn, res.status);
        return {
          ok: false,
          latencyMs,
          statusCode: res.status,
          detailMessage: rawMessage,
          rowMessage,
          toastType: "error",
          detailToastMessage: isEn ? `Connection test failed: ${rawMessage}` : `连接测试失败：${rawMessage}`,
          rowToastMessage: isEn ? `Connection test failed: ${rowMessage}` : `连接测试失败：${rowMessage}`,
        };
      }
      const data = await res.json() as LLMModelsRefreshResult & { cache_status?: string };
      if (isStale()) return null;
      const isCached = data.cache_status === "in_memory_hit" || data.cache_status === "disk_hit";
      if (data.source === "live" && !isCached) {
        // The backend merges manually entered models into data.models (llm_provider_service.py:2442+),
        // so report model-list endpoint reachability without claiming an available model count or inference check.
        const rowMessage = isEn
          ? `Connected (${latencyMs} ms) · Model list endpoint reachable`
          : `连接成功（${latencyMs} ms）· 模型列表接口可访问`;
        const detailMessage = isEn
          ? `Connected (${latencyMs} ms) · Model list endpoint reachable (no inference turn run)`
          : `连接成功（${latencyMs} ms）· 模型列表接口可访问，未执行推理回合`;
        return { ok: true, latencyMs, statusCode: data.status_code ?? 200, detailMessage, rowMessage };
      }
      if (isCached) {
        const message = isEn
          ? "Only cached model data was returned; live connection is not verified. Retry to check connectivity."
          : "仅返回了缓存的模型列表，尚未完成实时连接验证，请重试。";
        return {
          ok: false,
          latencyMs,
          statusCode: data.status_code ?? null,
          detailMessage: message,
          rowMessage: message,
          toastType: "warning",
          detailToastMessage: message,
          rowToastMessage: message,
        };
      }
      const summary = modelDiscoveryFailureSummary(tr, data);
      const rowMessage = safeDiscoveryFailureSummary(tr, data);
      return {
        ok: false,
        latencyMs,
        statusCode: data.status_code ?? null,
        detailMessage: summary,
        rowMessage,
        hint: data.hint,
        toastType: data.retryable ? "warning" : "error",
        detailToastMessage: summary,
        rowToastMessage: isEn ? `Connection test failed: ${rowMessage}` : `连接测试失败：${rowMessage}`,
      };
    } catch (error) {
      if (isStale()) return null;
      const latencyMs = elapsed();
      const rawMessage = formatProviderError(error);
      const rowMessage = safeCaughtFailureSummary(tr, isEn, error);
      return {
        ok: false,
        latencyMs,
        statusCode: null,
        detailMessage: rawMessage,
        rowMessage,
        toastType: "error",
        detailToastMessage: isEn ? `Connection test failed: ${rawMessage}` : `连接测试失败：${rawMessage}`,
        rowToastMessage: isEn ? `Connection test failed: ${rowMessage}` : `连接测试失败：${rowMessage}`,
      };
    }
  };

  const testProviderConnection = async () => {
    if (baseUrlError) {
      setConnectionTest({ status: "error", message: baseUrlError });
      showConnectionToast(baseUrlError, "error");
      return;
    }
    if (!beginOperation("test")) return;
    const requestVersion = ++connectionVersionRef.current;
    activeConnectionRunRef.current = requestVersion;
    const isStale = () => (
      !mountedRef.current
      || !activeRef.current
      || !detailViewOpenRef.current
      || requestVersion !== connectionVersionRef.current
    );
    dismissConnectionToast();
    setConnectionTest({ status: "testing" });
    try {
      const outcome = await executeConnectionProbe(
        payload(undefined, {
          includeProvider: true,
          validationMode: providerUrlValidationMode,
          profileMode: detailKey.current === "new" ? "create" : (editingProfileId ? "edit" : undefined),
        }),
        isStale,
      );
      if (!outcome || isStale()) return;
      if (outcome.ok) {
        setConnectionTest({ status: "ok", latencyMs: outcome.latencyMs, statusCode: outcome.statusCode, message: outcome.detailMessage });
        showConnectionToast(outcome.detailMessage, "success");
      } else {
        setConnectionTest({
          status: "error",
          latencyMs: outcome.latencyMs,
          statusCode: outcome.statusCode,
          message: outcome.detailMessage,
          ...(outcome.hint ? { hint: outcome.hint } : {}),
        });
        showConnectionToast(outcome.detailToastMessage, outcome.toastType);
      }
    } finally {
      if (activeConnectionRunRef.current === requestVersion) {
        activeConnectionRunRef.current = 0;
        endOperation("test");
      }
    }
  };

  const testRowConnection = async (card: ProviderCard) => {
    const savedDraft = draftFromSection(card.provider, card.section);
    const draftIsBedrock = savedDraft.provider === "custom"
      && !!savedDraft.aws
      && credentialEndpointIdentity(savedDraft.baseUrl) === savedDraft.awsEndpoint;
    const draftHasBaseUrl = PROVIDERS.find((item) => item.id === savedDraft.provider)?.hasBaseUrl ?? false;
    const savedBaseUrlError = !draftIsBedrock && draftHasBaseUrl
      ? (!savedDraft.baseUrl.trim() ? tr("请先填写接口地址") : validateProviderBaseUrl(savedDraft.baseUrl, tr, "edit"))
      : "";
    if (savedBaseUrlError) {
      setRowTestState({ status: "failed", message: savedBaseUrlError });
      showRowTestToast(savedBaseUrlError, "error");
      return;
    }
    if (!beginOperation("test")) return;
    const targetIdentity = card.identity;
    const requestVersion = ++rowTestVersionRef.current;
    activeRowTestRunRef.current = requestVersion;
    const isStale = () => (
      !mountedRef.current
      || !activeRef.current
      || targetIdentity !== activeRowIdentityRef.current
      || requestVersion !== rowTestVersionRef.current
    );
    dismissRowTestToast();
    setRowTestState({ status: "testing" });
    try {
      const outcome = await executeConnectionProbe(
        payload(savedDraft, {
          includeProvider: true,
          validationMode: "edit",
          profileMode: savedDraft.profileId ? "edit" : undefined,
          hiddenIds: new Set(),
        }),
        isStale,
      );
      if (!outcome || isStale()) return;
      if (outcome.ok) {
        setRowTestState({ status: "passed", latencyMs: outcome.latencyMs, statusCode: outcome.statusCode, message: outcome.rowMessage });
        showRowTestToast(outcome.rowMessage, "success");
      } else {
        setRowTestState({ status: "failed", latencyMs: outcome.latencyMs, statusCode: outcome.statusCode, message: outcome.rowMessage });
        showRowTestToast(outcome.rowToastMessage, outcome.toastType);
      }
    } finally {
      if (activeRowTestRunRef.current === requestVersion) {
        activeRowTestRunRef.current = 0;
        endOperation("test");
      }
    }
  };

  const discoverModels = async () => {
    if (baseUrlError) {
      setModelsStatus("error");
      pushToast(baseUrlError, "error");
      return;
    }
    if (!beginOperation("models")) return;
    const requestSeq = ++modelsRefreshSeqRef.current;
    const isStale = () => !mountedRef.current || requestSeq !== modelsRefreshSeqRef.current;
    setModelsStatus("loading");
    setModelsResult(null);
    const currentEndpoint = credentialEndpointIdentity(baseUrl);
    const endpointChangedFromSaved = Boolean(
      loadedEndpointRef.current && currentEndpoint && loadedEndpointRef.current !== currentEndpoint,
    );
    const previousMetadataSnapshot = { ...modelMetadata };
    const manualEditsSnapshot = new Set(manualMetadataEditsRef.current);
    try {
      const res = await fetchWithTimeout(`${apiBase()}/api/llm/models/refresh`, {
        method: "POST",
        headers: authHeaders({ "content-type": "application/json" }),
        body: JSON.stringify(
          payload(undefined, {
            includeProvider: true,
            validationMode: providerUrlValidationMode,
            profileMode: detailKey.current === "new" ? "create" : (editingProfileId ? "edit" : undefined),
            ...(endpointChangedFromSaved ? { metadataIdsFilter: manualEditsSnapshot } : {}),
          }),
        ),
      }, { timeoutMessage: tr("发现模型超时，请检查接口后重试。") });
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        if (isStale()) return;
        throw new Error(errorMessageFromResponseText(text, res.statusText));
      }
      const data = await res.json() as LLMModelsRefreshResult;
      if (isStale()) return;
      setModelsResult(data);
      setProxyMode(data.proxy_mode ?? proxyMode);
      if (data.source === "live") {
        const discovered = buildModelChoices(data.models ?? [], "");
        const models = availableModelList.filter((item) => !isDraftModelId(item));
        const nextModel = models.includes(modelName) ? modelName : models[0] || "";
        const mergedMetadata: Record<string, ProviderModelMetadata> = { ...(data.model_metadata ?? {}) };
        for (const id of models) {
          if (endpointChangedFromSaved && !manualEditsSnapshot.has(id)) continue;
          const prev = previousMetadataSnapshot[id];
          if (!prev) continue;
          const returned = mergedMetadata[id];
          const nextEntry: ProviderModelMetadata = { ...(returned ?? {}) };
          if (manualEditsSnapshot.has(id)) {
            const retainField = <K extends (typeof MANUAL_BEHAVIOR_METADATA_KEYS)[number]>(key: K) => {
              if (prev[key] !== undefined && nextEntry[key] === undefined) {
                nextEntry[key] = prev[key];
              }
            };
            for (const key of MANUAL_BEHAVIOR_METADATA_KEYS) retainField(key);
          }
          if (prev.context_window_manual === true && (prev.context_window ?? 0) > 0) {
            const serverReported = returned?.discovered_context_window
              ?? (!returned?.context_window_manual ? returned?.context_window : undefined);
            nextEntry.context_window = prev.context_window;
            nextEntry.context_window_manual = true;
            if (serverReported && serverReported > 0 && serverReported !== prev.context_window) {
              nextEntry.discovered_context_window = serverReported;
            }
          }
          if (Object.keys(nextEntry).length > 0) {
            mergedMetadata[id] = nextEntry;
          }
        }
        setDiscoveredModelList(discovered);
        setModelsSource("live");
        const nextSection: ProviderSection = {
          base_url: baseUrl,
          wire_api: effectiveWireApi,
          proxy_mode: data.proxy_mode ?? proxyMode,
          available_models: models,
          model: nextModel,
          models_source: "live",
          model_metadata: mergedMetadata,
          model_labels: Object.fromEntries(models.map((id) => [id, id])),
          configured_reasoning_effort: configuredReasoningEffort,
          effective_reasoning_effort: data.effective_reasoning_effort || "",
          reasoning_effort_supported: Boolean(data.reasoning_effort_supported),
          reasoning_effort_levels: normalizeEffortLevels(data.reasoning_effort_levels),
          context_window: Number(data.context_window || 0),
          context_window_source: data.context_window_source || "",
          context_window_verified: Boolean(data.context_window_verified),
          max_context_window: Number(data.max_context_window || 0),
          max_context_window_source: data.max_context_window_source || "",
          max_context_window_verified: Boolean(data.max_context_window_verified),
          max_output_tokens: Number(data.max_output_tokens || 0),
          max_output_tokens_source: data.max_output_tokens_source || "",
          max_output_tokens_verified: Boolean(data.max_output_tokens_verified),
          default_reasoning_effort: data.default_reasoning_effort || "",
          default_reasoning_summary: data.default_reasoning_summary || "",
        };
        setModelsStatus("success");
        applyCapabilitySection(provider, nextSection, nextModel);
        pushToast(tr("已获取 {v0} 个模型，可在新增映射中选择。", { v0: discovered.length }), "success");
      } else {
        setModelsStatus("error");
        setModelsSource("");
        pushToast(modelDiscoveryFailureSummary(tr, data), data.retryable ? "warning" : "error");
      }
    } catch (error) {
      if (isStale()) return;
      setModelsStatus("error");
      pushToast(tr("模型发现失败：{v0}", { v0: formatProviderError(error) }), "error");
    } finally {
      endOperation("models");
    }
  };

  const historyLabel = (entry: ProviderHistoryEntry) => {
    const name = providerDisplayName(entry);
    if (name) return name;
    try {
      const url = new URL(String(entry.base_url || ""));
      return url.host || entry.base_url || entry.model || tr("已保存配置");
    } catch {
      return entry.base_url || entry.model || tr("已保存配置");
    }
  };

  const hostLabel = (value: string) => {
    try {
      const url = new URL(value);
      return url.host || value;
    } catch {
      return value || tr("未配置接口");
    }
  };

  const providerTypeLabel = (nextProvider: ProviderId) =>
    nextProvider === "custom"
      ? tr("自定义网关")
      : PROVIDERS.find((item) => item.id === nextProvider)?.label ?? tr("提供商");

  const wireApiLabel = (wireApi: string) => {
    const normalized = wireApi.trim().toLowerCase();
    if (normalized === "responses") return "Responses";
    if (normalized === "anthropic") return "Anthropic Messages";
    return "Chat Completions";
  };

  const updateWireApi = (next: CustomWireApi) => {
    const effectiveNext = effectiveCustomWireApi(provider, baseUrl, next);
    setCustomWireApi(effectiveNext);
    setPromptCacheRetention((current) =>
      promptCacheRetentionAfterWireChange(current, effectiveNext));
    invalidateConnectionTest();
    clearDiscoveredModels();
  };

  const fallbackCardTitle = (nextProvider: ProviderId, section: ProviderSection) => {
    if (nextProvider === "custom") {
      const host = section.base_url ? hostLabel(section.base_url) : "";
      return host && host !== tr("未配置接口") ? host : tr("自定义网关");
    }
    return providerTypeLabel(nextProvider);
  };

  const cardTitle = (nextProvider: ProviderId, section: ProviderSection, entry?: ProviderHistoryEntry) =>
    providerDisplayName(section) || providerDisplayName(entry) || fallbackCardTitle(nextProvider, section);

  const draftTitle = displayName.trim() || fallbackCardTitle(provider, { base_url: baseUrl });
  const cardKeyFor = (nextProvider: ProviderId, section: ProviderSection, suffix: string) =>
    `${cardIdentityForDraft(nextProvider, section)}::${suffix}`;

  const providerCards = (() => {
    const cards: ProviderCard[] = [];
    const seen = new Set<string>();
    const seenProfiles = new Set<string>();
    const profiles = settingsPayload?.provider_profiles ?? {};
    const history = settingsPayload?.provider_history ?? [];
    const activeProvider = toActiveUiProvider(settingsPayload);
    const activeSection = activeProvider ? settingsPayload?.[backendProvider(activeProvider)] : undefined;
    const activeProfileId = String(
      settingsPayload?.active_provider_id
      || (activeProvider === "custom" ? settingsPayload?.active_custom_provider_id : "")
      || "",
    ).trim().toLowerCase();
    history.forEach((entry, index) => {
      const entryProvider = providerForHistoryEntry(entry);
      const entryProfileId = String(entry.profile_id || "").trim().toLowerCase();
      const profileSection = entryProfileId ? profiles[entryProfileId] : undefined;
      const baseSection = sectionFromHistoryEntry(entry) ?? defaultSectionForProvider(entryProvider);
      let section: ProviderSection = profileSection
        ? { ...baseSection, ...profileSection, profile_id: entryProfileId }
        : { ...baseSection, ...(entryProfileId ? { profile_id: entryProfileId } : {}) };
      const identity = cardIdentityForDraft(entryProvider, section);
      if (seen.has(identity)) return;
      seen.add(identity);
      if (profileSection) seenProfiles.add(entryProfileId);
      if (activeProvider === entryProvider && entryProvider !== "custom"
        && activeSection?.model !== undefined && !profiles[activeProfileId]
        && identity === cardIdentityForDraft(entryProvider, activeSection)) {
        // Keep the history action and title, but edit and test the same model
        // and connection that the active endpoint currently uses.
        section = {
          ...activeSection,
          profile_id: entryProfileId || undefined,
          display_name: providerDisplayName(baseSection) || providerDisplayName(activeSection),
        };
      }
      const cardEntry = entryProfileId && !entry.profile_id ? { ...entry, profile_id: entryProfileId } : entry;
      cards.push({
        key: cardKeyFor(entryProvider, section, `history-${index}`),
        identity,
        profileId: entryProfileId || undefined,
        provider: entryProvider,
        title: cardTitle(entryProvider, section, cardEntry),
        subtitle: section.aws ? "Amazon Bedrock" : providerTypeLabel(entryProvider),
        model: section.model || tr("选择模型"),
        wireApi: effectiveCustomWireApi(
          entryProvider,
          section.base_url || "",
          (section.wire_api === "responses" || section.wire_api === "anthropic" ? section.wire_api : "chat") as CustomWireApi,
        ),
        section,
        entry: cardEntry,
        historyIndex: index,
        source: "history",
      });
    });
    Object.entries(profiles).forEach(([rawProfileId, rawProfileSection], profileIndex) => {
      const profileId = String(rawProfileId || "").trim().toLowerCase();
      if (!profileId || seenProfiles.has(profileId)) return;
      const entryProvider: ProviderId = rawProfileSection?.provider === "anthropic"
        ? "anthropic"
        : rawProfileSection?.provider === "openai"
          ? "openai"
          : "custom";
      const section: ProviderSection = { ...rawProfileSection, profile_id: profileId };
      const identity = cardIdentityForDraft(entryProvider, section);
      if (seen.has(identity)) return;
      seen.add(identity);
      seenProfiles.add(profileId);
      const syntheticEntry: ProviderHistoryEntry = {
        ...section,
        provider: backendProvider(entryProvider),
        provider_id: backendProvider(entryProvider),
        profile_id: profileId,
      };
      cards.push({
        key: `${identity}::profile-${profileIndex}`,
        identity,
        profileId,
        provider: entryProvider,
        title: cardTitle(entryProvider, section, syntheticEntry),
        subtitle: section.aws ? "Amazon Bedrock" : providerTypeLabel(entryProvider),
        model: section.model || tr("选择模型"),
        wireApi: effectiveCustomWireApi(
          entryProvider,
          section.base_url || "",
          (section.wire_api === "responses" || section.wire_api === "anthropic" ? section.wire_api : "chat") as CustomWireApi,
        ),
        section,
        entry: syntheticEntry,
        historyIndex: cards.length,
        source: "saved",
      });
    });
    if (activeProvider && activeSection?.model?.trim()) {
      const matchedActive = activeProfileId && profiles[activeProfileId]
        ? { ...activeSection, profile_id: activeProfileId }
        : activeSection;
      const identity = cardIdentityForDraft(activeProvider, matchedActive);
      if (!seen.has(identity) && !(activeProfileId && seenProfiles.has(activeProfileId))) {
        cards.unshift({
          key: cardKeyFor(activeProvider, matchedActive, "saved"),
          identity,
          profileId: activeProfileId && profiles[activeProfileId] ? activeProfileId : undefined,
          provider: activeProvider,
          title: cardTitle(activeProvider, matchedActive),
          subtitle: matchedActive.aws ? "Amazon Bedrock" : providerTypeLabel(activeProvider),
          model: matchedActive.model || tr("选择模型"),
          wireApi: effectiveCustomWireApi(activeProvider, matchedActive.base_url || "",
            matchedActive.wire_api === "responses" || matchedActive.wire_api === "anthropic" ? matchedActive.wire_api : "chat"),
          section: matchedActive,
          source: "saved",
        });
      }
    }
    return cards;
  })();

  const activeCardIdentity = (() => {
    if (activeIdentityOverride) return activeIdentityOverride;
    const activeProvider = toActiveUiProvider(settingsPayload);
    const activeProfileId = String(
      settingsPayload?.active_provider_id
      || (activeProvider === "custom" ? settingsPayload?.active_custom_provider_id : "")
      || "",
    ).trim().toLowerCase();
    if (activeProfileId && settingsPayload?.provider_profiles?.[activeProfileId]) {
      return cardIdentityForDraft(activeProvider || "custom", {
        profile_id: activeProfileId,
        base_url: settingsPayload.provider_profiles[activeProfileId].base_url,
        wire_api: settingsPayload.provider_profiles[activeProfileId].wire_api,
      });
    }
    const activeSection = activeProvider ? savedOrHistorySectionForUiProvider(settingsPayload, activeProvider) : undefined;
    if (
      activeProvider === "custom"
      && !activeSection?.model?.trim()
      && !activeSection?.base_url?.trim()
      && !activeSection?.profile_id
    ) {
      return "";
    }
    return activeProvider && activeSection ? cardIdentityForDraft(activeProvider, activeSection) : "";
  })();
  activeRowIdentityRef.current = activeCardIdentity;
  const activeCard = providerCards.find((card) => card.identity === activeCardIdentity) ?? null;
  const activePersistedSectionRef = activeCard
    ? (activeCard.profileId
      ? settingsPayload?.provider_profiles?.[activeCard.profileId]
      : settingsPayload?.[backendProvider(activeCard.provider)])
    : undefined;
  // Reset active-row test state via real payload/section references rather than serializing URLs or credentials.
  useEffect(() => {
    if (!didMountRowConfigWatchRef.current) {
      didMountRowConfigWatchRef.current = true;
      return;
    }
    rowTestVersionRef.current += 1;
    dismissRowTestToast();
    if (activeRowTestRunRef.current !== 0) {
      activeRowTestRunRef.current = 0;
      endOperation("test");
    }
    setRowTestState((current) => (current.status === "untested" ? current : { status: "untested" }));
  }, [activeCardIdentity, settingsPayload, activePersistedSectionRef, rowSaveRevision]);
  const draftCardIdentity = cardIdentityForDraft(provider, {
    profile_id: editingProfileId || undefined,
    base_url: baseUrl,
    wire_api: effectiveWireApi,
  });
  const oauthRemainingSeconds = oauthFlow?.expiresAt
    ? Math.max(0, Math.ceil((oauthFlow.expiresAt - oauthNow) / 1_000))
    : undefined;
  const oauthTargets: Array<{ url: string; label: string }> = [];
  const addOAuthTarget = (url: string | undefined, label: string) => {
    if (!url || oauthTargets.some((target) => target.url === url)) return;
    oauthTargets.push({ url, label });
  };
  addOAuthTarget(oauthFlow?.url, tr("授权页面"));
  addOAuthTarget(oauthFlow?.verificationUri, tr("设备验证页面"));
  for (const link of oauthFlow?.links ?? []) addOAuthTarget(link.url, link.label || tr("相关页面"));

  const editedCard = providerCards.find(card => card.identity === detailKey.current);
  const inlineExpanded = providerView !== "list" && Boolean(editedCard);
  const hasSavedApiKey = editedCard?.provider === provider && editedCard.section.has_api_key
    && credentialEndpointIdentity(editedCard.section.base_url ?? "") === credentialEndpointIdentity(baseUrl);

  const addButton = (
    <button type="button" onClick={(event) => { detailTrigger.current = event.currentTarget; addProvider(); }} disabled={busy} className="settings-action-button provider-add-button" aria-expanded={providerView !== "list" && detailKey.current === "new"} aria-controls={detailId}>
      <Plus size={14} />
      <span>{tr("添加提供商")}</span>
    </button>
  );

  const providerList = () => (
    <div className="provider-settings" onKeyDown={(event) => {
      if (isImeComposingEvent(event)) return;
      if (event.key === "Escape" && !event.defaultPrevented && providerView === "detail") {
        event.preventDefault(); event.stopPropagation(); openProviderList();
      }
    }}>
      {headerActionsContainer ? (
        <>
          <div className="provider-settings-heading">
            <h3>{tr("模型提供商")}</h3>
          </div>
          {createPortal(addButton, headerActionsContainer)}
        </>
      ) : (
        <div className="provider-settings-header">
          <div className="provider-settings-heading">
            <h3>{tr("模型提供商")}</h3>
          </div>
          {addButton}
        </div>
      )}

      {providerCards.length > 0 ? (
        <div className="provider-card-list">
        {providerCards.map((card) => {
          const cardIdentity = card.identity;
          const active = activeCardIdentity === cardIdentity;
          const editing = draftCardIdentity === cardIdentity;
          const expanded = providerView !== "list" && detailKey.current === cardIdentity;
          return (
            <div key={card.key} className="provider-entry">
            <div className="provider-card" data-active={active ? "true" : "false"} data-editing={editing ? "true" : "false"}>
              <button
                type="button"
                onClick={(event) => { detailTrigger.current = event.currentTarget; editProviderCard(card); }}
                disabled={busy}
                className="provider-card-main"
                aria-label={tr("编辑 {v0}", { v0: card.title })}
                aria-expanded={expanded}
                aria-controls={detailId}
                title={[card.subtitle, card.section.base_url, card.model, wireApiLabel(card.wireApi)].filter(Boolean).join(" · ")}
              >
                <ModelBrandIcon
                  entity="provider"
                  provider={`${card.provider} ${card.title} ${card.section.base_url || ""}`}
                  websiteUrl={card.section.base_url}
                  size={16}
                />
                <span className="provider-card-copy">
                  <span className="provider-card-title">{card.title}</span>
                  <span className="provider-card-meta">
                    <span>{card.model}</span>
                  </span>
                </span>
                <ChevronDown size={16} className="provider-row-chevron" aria-hidden="true" />
              </button>
              <ProviderRowActions
                title={card.title}
                isCustom={card.provider === "custom"}
                active={active}
                isPageActive={isActive}
                busy={busy}
                canDelete={Boolean(card.entry && card.historyIndex != null)}
                deleting={Boolean(card.entry && card.historyIndex != null && deletingHistoryKey === historyEntryKey(card.entry, card.historyIndex))}
                testState={active ? rowTestState : { status: "untested" }}
                onTest={() => void testRowConnection(card)}
                onSwitch={() => void useProviderCard(card)}
                onEdit={(menuTrigger) => { detailTrigger.current = menuTrigger; editProviderCard(card); }}
                onDelete={() => {
                  if (card.entry && card.historyIndex != null) {
                    void deleteHistoryEntry(card.entry, card.historyIndex, card);
                  }
                }}
              />
            </div>
            {active && rowTestState.status === "failed" && rowTestState.message && (
              <ProviderRowFailure
                message={rowTestState.message}
                hint={rowTestState.hint}
                busy={busy}
                onRetry={() => void testRowConnection(card)}
              />
            )}
            {expanded && expandedDetails}
            </div>
          );
        })}
        </div>
      ) : (
        <div className="provider-empty-list">
          <div className="provider-empty-title">{tr("尚未配置提供商")}</div>
          <div>{tr("添加提供商，填写接口地址、API 密钥和模型即可开始使用。")}</div>
        </div>
      )}
      {providerView !== "list" && !inlineExpanded && expandedDetails}
    </div>
  );

  const saveBlockedHint = !busy && !baseUrlError
    ? (!hasRequiredBaseUrl
      ? tr("请先填写接口地址")
      : hasIncompleteModelMapping
        ? tr("请完成或删除空模型行")
        : !hasRequiredModel
          ? tr("请先添加模型")
          : "")
    : "";

  const providerDetails = (
    <div id={detailId} role="region" aria-label={draftTitle} className="provider-settings-detail">
      <div className="provider-detail-header" data-inline={inlineExpanded ? "true" : undefined}>
        {(!inlineExpanded || detailKey.current === "new") && (
          <span className="provider-detail-title">{detailKey.current === "new" ? tr("添加提供商") : draftTitle}</span>
        )}
        <button type="button" onClick={openProviderList} disabled={busy} className="settings-action-button provider-detail-collapse" aria-label={tr("返回提供商列表")} title={tr("编辑草稿会保留")}>{tr("收起")}<ChevronDown size={16} /></button>
      </div>

      {searchTarget && ((searchTarget.startsWith("Responses") && effectiveWireApi !== "responses")
        || (searchTarget === tr("扩展思考 Token 预算") && effectiveWireApi !== "anthropic")
        || (searchTarget === tr("OAuth 登录") && !oauthSupported)) && <Section title={searchTarget} showDivider={false}>
          <p className="settings-page-note">{searchTarget === tr("OAuth 登录") ? tr("当前提供商未提供 OAuth 登录；可使用下方 API 密钥配置认证。") : tr("此选项仅适用于 {v0}。请在提供商列表选择对应接口后配置。", { v0: searchTarget.startsWith("Responses") ? "Responses API" : "Anthropic Messages" })}</p>
        </Section>}

      <div className="provider-form-pair provider-form-pair-provider">
      <Section title={tr("显示名称")} showDivider={false}>
        <input
          type="text"
          aria-label={tr("提供商显示名称")}
          value={displayName}
          disabled={busy}
          onChange={(e) => setDisplayName(e.target.value)}
          placeholder={provider === "custom" && baseUrl ? hostLabel(baseUrl) : tr("{v0} 配置", { v0: providerConfig.label })}
          spellCheck={false}
          className="provider-input"
        />
      </Section>

      <Section title={tr("提供商类型")} showDivider={false}>
        <div className="provider-type-controls">
          <SelectMenu ariaLabel={tr("提供商类型")} className="settings-select settings-select-regular" value={isBedrockProvider ? "bedrock" : provider} disabled={busy}
            onValueChange={(value) => value === "bedrock" ? openBedrockSetup() : selectProviderPreset(value as ProviderId)}
            renderOptionIcon={(value) => <ModelBrandIcon entity="provider" provider={value === "bedrock" ? "Amazon Bedrock" : value} size={16} />}>
            {PROVIDERS.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
            <option value="bedrock">Amazon Bedrock</option>
          </SelectMenu>
          <button ref={bedrockEntryRef} type="button" onClick={openBedrockSetup} disabled={busy} className="settings-action-button provider-bedrock-action">
            {tr("使用 Amazon Bedrock")}
          </button>
        </div>
      </Section>
      </div>

      {providerConfig.hasBaseUrl && !isBedrockProvider && (
        <Section title={tr("接口地址")} showDivider={false}>
          <input
            type="text"
            aria-label={tr("接口地址")}
            aria-invalid={Boolean(baseUrlError) || undefined}
            aria-describedby={baseUrlError ? baseUrlErrorId : undefined}
            value={baseUrl}
            disabled={busy}
            required
            onChange={(event) => {
              const nextBaseUrl = event.target.value;
              if (credentialEndpointIdentity(nextBaseUrl) !== credentialEndpointIdentity(baseUrl)) {
                manualMetadataEditsRef.current.clear();
                setModelMetadata((current) => {
                  let mutated = false;
                  const next: Record<string, ProviderModelMetadata> = {};
                  for (const [id, entry] of Object.entries(current)) {
                    if (entry && "discovered_context_window" in entry) {
                      mutated = true;
                      const { discovered_context_window: _ignored, ...rest } = entry;
                      next[id] = rest;
                    } else {
                      next[id] = entry;
                    }
                  }
                  return mutated ? next : current;
                });
              }
              setBaseUrl(nextBaseUrl);
              invalidateConnectionTest();
              clearDiscoveredModels();
            }}
            placeholder="https://api.example.com/v1"
            className="provider-input"
          />
          {baseUrlError && <p id={baseUrlErrorId} role="alert" className="provider-field-error">{baseUrlError}</p>}
        </Section>
      )}

      {(!isBedrockProvider || showApiFormat || showFixedAnthropicFormat) && (
        <div className="provider-form-pair provider-form-pair-auth">
      {!isBedrockProvider && <Section title={tr("API 密钥")} showDivider={false}>
        <input
          type="password"
          aria-label={tr("API 密钥")}
          aria-description={hasSavedApiKey
            ? (isEn ? "A key is saved. Leave blank to keep it." : "已保存密钥，留空保持不变。")
            : undefined}
          value={apiKey}
          disabled={busy}
          onChange={(event) => {
            setApiKey(event.target.value);
            invalidateConnectionTest();
            clearDiscoveredModels();
          }}
          placeholder={hasSavedApiKey ? "••••••••" : providerConfig.placeholder}
          autoComplete="off"
          spellCheck={false}
          className="provider-input"
        />
      </Section>}

      {showApiFormat && (
        <Section title={tr("API 格式")} showDivider={false}>
          <SelectMenu
            ariaLabel={tr("API 格式")}
            className="settings-select settings-select-regular"
            align="end"
            value={customWireApi}
            disabled={busy}
            onValueChange={(value) => updateWireApi(value as CustomWireApi)}
          >
            <option value="chat">OpenAI Chat Completions</option>
            <option value="responses">OpenAI Responses</option>
            {backendProvider(provider) === "custom" && <option value="anthropic">Anthropic Messages</option>}
          </SelectMenu>
        </Section>
      )}

      {showFixedAnthropicFormat && (
        <Section title={tr("API 格式")} showDivider={false}>
          <div className="provider-input provider-readonly">Anthropic Messages</div>
        </Section>
      )}
        </div>
      )}

      <Section title={tr("模型")} description={tr("只显示你添加的模型；模型 ID 会原样出现在 Composer 中。")} showDivider={false}>
        <div className="provider-models">
          <div className="provider-model-toolbar">
            <button type="button" onClick={discoverModels} disabled={!canDiscoverModels} title={baseUrlError || (hasRequiredBaseUrl ? tr("从接口获取模型列表") : tr("请先填写接口地址"))} className="settings-action-button provider-action">
              <RefreshCw size={14} />{modelsStatus === "loading" ? tr("正在获取…") : tr("获取模型列表")}
            </button>
            <button
              type="button"
              data-testid="provider-test-connection-btn"
              onClick={() => void testProviderConnection()}
              disabled={!canDiscoverModels}
              title={baseUrlError || (hasRequiredBaseUrl ? (isEn ? "Test endpoint connectivity & API key" : "测试接口连通性与认证凭据") : tr("请先填写接口地址"))}
              className="settings-action-button provider-action"
            >
              <PlugZap size={14} />
              {connectionTest.status === "testing" ? (isEn ? "Testing…" : "正在测试…") : (isEn ? "Test connection" : "测试连接")}
            </button>
            <button type="button" onClick={addModelMapping} disabled={busy} title={tr("添加一个模型映射")} className="settings-action-button provider-action">
              <Plus size={14} />{tr("添加模型")}</button>
          </div>
          {connectionTest.status !== "idle" && (
            <div
              data-testid="provider-connection-test-status"
              role={connectionTest.status === "error" ? "alert" : "status"}
              style={statusStyle(connectionTest.status === "error" ? "error" : connectionTest.status === "testing" ? "testing" : "success")}
            >
              {connectionTest.status === "testing" && (isEn ? "Testing provider connection…" : "正在测试提供商连接…")}
              {connectionTest.status === "ok" && <span>{connectionTest.message}</span>}
              {connectionTest.status === "error" && (
                <span>
                  {connectionTest.statusCode ? `[HTTP ${connectionTest.statusCode}] ` : ""}
                  {connectionTest.message}
                  {connectionTest.hint ? ` · ${connectionTest.hint}` : ""}
                </span>
              )}
            </div>
          )}
          {modelsStatus !== "idle" && (
            <div style={statusStyle(modelsStatus === "error" ? "error" : modelsStatus === "loading" ? "testing" : "success")}>
              {modelsStatus === "loading" && tr("正在获取模型列表…")}
              {modelsStatus === "success" && modelsResult && (
                <span>
                  {tr("已获取 {count} 个候选模型", { count: discoveredModelList.length })}{modelsResult.source_message ? ` · ${modelsResult.source_message}` : ""}
                </span>
              )}
              {modelsStatus === "error" && (
                <span>{modelsResult ? modelDiscoveryFailureSummary(tr, modelsResult) : tr("模型列表获取失败；仍可手动填写模型 ID。")}</span>
              )}
            </div>
          )}
          {availableModelList.length === 0 && (
            <div className="provider-model-empty">
              {tr("尚未添加模型")}</div>
          )}
          {availableModelList.length > 0 && <div className="provider-model-labels" aria-hidden="true">
            <span>{tr("实际请求模型 ID")}</span><span>{tr("{v0} 上下文窗口", { v0: "" }).trim()}</span>
          </div>}
          {availableModelList.map((modelId) => {
            const metadata = modelMetadata[modelId] ?? {};
            const isDraft = isDraftModelId(modelId);
            const selectableCandidates = !isDraft && !discoveredModelList.includes(modelId)
              ? [modelId, ...discoveredModelList]
              : discoveredModelList;
            const isHidden = !isDraft && hiddenModelSet.has(modelId);
            return (
              <div key={modelRowKey(modelId)} className="provider-model-mapping" data-hidden-model={isHidden ? "true" : undefined} style={isHidden ? { opacity: 0.65 } : undefined}>
                {discoveredModelList.length > 0 ? (
                  <SelectMenu
                    ariaLabel={tr("{v0} 实际请求模型", { v0: modelId })}
                    value={isDraft ? "" : modelId}
                    disabled={busy}
                    onValueChange={(value) => updateModelMappingId(modelId, value)}
                    className="settings-select settings-select-regular mc-select-menu-mono"
                    align="end"
                  >
                    <option value="">{tr("选择实际请求模型")}</option>
                    {selectableCandidates.map((candidate) => (
                      <option
                        key={candidate}
                        value={candidate}
                        disabled={availableModelList.some((item) => item === candidate && item !== modelId)}
                      >
                        {candidate}
                      </option>
                    ))}
                  </SelectMenu>
                ) : (
                  <input
                    aria-label={tr("{v0} 实际请求模型", { v0: modelId })}
                    defaultValue={isDraft ? "" : modelId}
                    disabled={busy}
                    onChange={(event) => {
                      pendingModelIdEditsRef.current.set(modelId, event.target.value);
                    }}
                    onBlur={(event) => {
                      if (!detailViewOpenRef.current) return;
                      pendingModelIdEditsRef.current.delete(modelId);
                      event.target.value = updateModelMappingId(modelId, event.target.value);
                    }}
                    placeholder={tr("实际请求模型 ID")}
                    spellCheck={false}
                    className="provider-input provider-input-mono"
                  />
                )}
                <input
                  type="number"
                  min={0}
                  step={1024}
                  aria-label={tr("{v0} 上下文窗口", { v0: modelId })}
                  value={metadata.context_window || ""}
                  disabled={busy}
                  onChange={(event) => updateModelContext(modelId, event.target.value)}
                  placeholder={tr("例如 128000")}
                  className="provider-input"
                />
                {!isDraft && (
                  <button
                    type="button"
                    role="switch"
                    aria-checked={!isHidden}
                    data-testid={`provider-model-visibility-${modelId}`}
                    aria-label={isHidden
                      ? (isEn ? `Show model ${modelId}` : `显示模型 ${modelId}`)
                      : (isEn ? `Hide model ${modelId}` : `隐藏模型 ${modelId}`)}
                    title={isHidden
                      ? (isEn ? "Hidden from composer — click to show" : "已在输入框中隐藏，点击重新显示")
                      : (isEn ? "Visible in composer — click to hide" : "在输入框中显示，点击隐藏")}
                    disabled={busy}
                    onClick={() => toggleModelVisibility(modelId)}
                    className="settings-action-button provider-action"
                  >
                    {isHidden ? <EyeOff size={14} /> : <Eye size={14} />}
                  </button>
                )}
                <button type="button" onClick={() => removeModelMapping(modelId)} disabled={busy} title={tr("移除模型映射")} className="settings-action-button provider-action provider-model-remove" aria-label={tr("移除 {v0}", { v0: modelId })}><Trash2 size={14} /></button>
                {metadata.context_window_manual
                  && metadata.discovered_context_window
                  && metadata.discovered_context_window > 0
                  && metadata.discovered_context_window !== metadata.context_window && (
                    <div className="provider-context-conflict" role="status">
                      <span>{tr("服务端报告 {v0}，已保留手动值", { v0: String(metadata.discovered_context_window) })}</span>
                      <button
                        type="button"
                        disabled={busy}
                        className="settings-action-button provider-context-conflict-apply"
                        onClick={() => useDiscoveredModelContext(modelId, metadata.discovered_context_window!)}
                      >
                        {tr("采用 {v0}", { v0: String(metadata.discovered_context_window) })}
                      </button>
                    </div>
                  )}
              </div>
            );
          })}
        </div>
      </Section>

      {(oauthSupported || oauthFlow) && (
        <Section title={tr("OAuth 登录")} showDivider={false}>
          <div style={{ display: "grid", gap: 10 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <span style={capabilityValueStyle}>{oauthConfigured ? tr("已登录") : oauthFlow ? oauthPhaseLabel(tr, oauthFlow.phase) : tr("未登录")}</span>
            {oauthConfigured ? (
              <button type="button" onClick={() => void oauthAction("logout")} disabled={busy} title={tr("退出 OAuth 登录")} className="settings-action-button provider-action">
                <LogOut size={14} />{activeOperation === "oauth" ? tr("正在退出…") : tr("退出登录")}
              </button>
            ) : (
              <button type="button" onClick={() => void oauthAction("login")} disabled={busy} title={tr("登录 OAuth 提供商")} className="settings-action-button provider-action">
                <LogIn size={14} />{activeOperation === "oauth" ? tr("正在登录…") : tr("登录")}
              </button>
            )}
            </div>

            {oauthFlow && (
              <div style={oauthFlowPanelStyle} aria-live="polite">
                <div style={oauthFlowHeaderStyle}>
                  <strong>{oauthPhaseLabel(tr, oauthFlow.phase)}</strong>
                  <span>{oauthFlow.provider}</span>
                </div>
                {oauthFlow.instructions && <p style={oauthFlowMessageStyle}>{oauthFlow.instructions}</p>}
                {oauthFlow.message && <p style={oauthFlowMessageStyle}>{oauthFlow.message}</p>}
                {oauthFlow.userCode && (
                  <div style={oauthDeviceCodeRowStyle}>
                    <span>{tr("设备码")}</span>
                    <code style={oauthDeviceCodeStyle}>{oauthFlow.userCode}</code>
                  </div>
                )}
                {(oauthFlow.intervalSeconds || oauthFlow.expiresInSeconds) && (
                  <div style={oauthMetaStyle}>
                    {oauthFlow.intervalSeconds && <span>{tr("轮询间隔：")}{oauthFlow.intervalSeconds} {tr("秒")}</span>}
                    {oauthFlow.expiresInSeconds && (
                      <span>
                        {tr("有效期：")}{oauthFlow.expiresInSeconds} {tr("秒")}{oauthRemainingSeconds !== undefined ? tr(" · 剩余 {v0}", { v0: formatOAuthDuration(oauthRemainingSeconds) }) : ""}
                      </span>
                    )}
                  </div>
                )}
                {oauthTargets.map((target) => (
                  <div key={target.url} style={oauthLinkRowStyle}>
                    <div style={{ minWidth: 0 }}>
                      <div style={oauthLinkLabelStyle}>{target.label}</div>
                      <div style={oauthUrlStyle}>{target.url}</div>
                    </div>
                    <button
                      type="button"
                      onClick={() => void openOAuthTarget(target.url)}
                      className="settings-action-button provider-action"
                      title={tr("在系统浏览器中打开{v0}", { v0: target.label })}
                    >
                      <ExternalLink size={14} />{tr("打开")}</button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </Section>
      )}

      <details className="provider-advanced">
        <summary>
          {tr("高级设置")}</summary>
        <div style={{ display: "grid", gap: 10 }}>
      {localDictationProvider && effectiveWireApi !== "anthropic" && <Section title={tr("听写模型")} description={tr("使用此服务的音频转录接口，留空以停用。随提供商配置保存。")} showDivider={false}>
        <input aria-label={tr("转录模型")} value={dictationModel} disabled={busy} autoComplete="off"
          placeholder={tr("填写服务商支持的转录模型")} onChange={(event) => setDictationModel(event.target.value)} className="provider-input" />
      </Section>}
      <Section
        title={tr("网络连接")}
        showDivider={false}
        description={proxyMode === "direct"
          ? tr("该 Provider 将忽略 MiniCode 与系统进程代理，直接连接上方接口地址。")
          : tr("遵循 MiniCode 的 LLM 代理、系统进程代理与 NO_PROXY 绕过规则。")}
      >
        <SelectMenu
          ariaLabel={tr("网络连接")}
          className="settings-select settings-select-regular"
          align="end"
          value={proxyMode}
          disabled={busy}
          onValueChange={(value) => {
            setProxyMode(value as ProviderProxyMode);
            invalidateConnectionTest();
            clearDiscoveredModels();
          }}
        >
          <option value="inherit">{tr("跟随全局代理")}</option>
          <option value="direct">{tr("直连（忽略代理）")}</option>
        </SelectMenu>
      </Section>

      {modelName && !isDraftModelId(modelName) && (
        <Section title={tr("当前模型行为")} description={tr("选择默认模型；下方行为设置仅应用于 {v0}，随提供商配置保存。", { v0: modelName })} showDivider={false}>
          <SelectMenu ariaLabel={tr("默认模型")} className="settings-select settings-select-regular" align="end" value={modelName} onValueChange={selectModel} disabled={busy}>
            {visibleConfiguredModels.map((id) => <option key={id} value={id}>{id}</option>)}
          </SelectMenu>
          {effectiveWireApi !== "anthropic" && (backendProvider(provider) === "openai" || backendProvider(provider) === "custom") && (
            <label style={{ display: "grid", gap: 6, marginBottom: 12 }}>
              <span>{isEn ? "Default reasoning effort" : "默认推理强度"}</span>
              <SelectMenu
                ariaLabel={isEn ? "Default reasoning effort" : "默认推理强度"}
                className="settings-select settings-select-regular"
                align="end"
                disabled={busy}
                value={configuredReasoningEffort}
                onValueChange={(value) => setConfiguredReasoningEffort(value)}
              >
                <option value="">{isEn ? "Auto (model default)" : "自动（跟随模型默认）"}</option>
                {(reasoningEffortLevels.length > 0 ? reasoningEffortLevels : DEFAULT_EFFORT_LEVELS).map((level) => (
                  <option key={level} value={level}>
                    {level === "none"
                      ? (isEn ? "None" : "关闭（none）")
                      : level === "minimal"
                        ? (isEn ? "Minimal" : "极低（minimal）")
                        : level === "low"
                          ? (isEn ? "Low" : "低（low）")
                          : level === "medium"
                            ? (isEn ? "Medium" : "中（medium）")
                            : level === "high"
                              ? (isEn ? "High" : "高（high）")
                              : (isEn ? "Extra high (xhigh)" : "极高（xhigh）")}
                  </option>
                ))}
              </SelectMenu>
              <small>
                {isEn
                  ? "Default reasoning effort sent with OpenAI / compatible requests unless overridden in Composer."
                  : "配置 OpenAI / 兼容接口的默认推理强度（未在输入框单独调整时生效）。"}
              </small>
            </label>
          )}
          <label style={{ display: "grid", gap: 6, marginBottom: 12 }}>
            <span>{tr("工具调用模式")}</span>
            <SelectMenu ariaLabel={tr("工具调用模式")} className="settings-select settings-select-regular" align="end" disabled={busy}
              value={modelMetadata[modelName]?.tool_mode ?? "default"}
              onValueChange={(value) => updateModelBehaviorField(
                modelName,
                "tool_mode",
                value === "default" ? undefined : value as ProviderModelMetadata["tool_mode"],
              )}>
              <option value="default">{tr("跟随 MiniCode 默认")}</option>
              <option value="direct">{tr("直接工具")}</option>
              <option value="code_mode">{tr("直接工具与代码编排")}</option>
              <option value="code_mode_only">{tr("仅代码编排")}</option>
            </SelectMenu>
          </label>
          {(effectiveWireApi === "responses" || effectiveWireApi === "anthropic") && (
            <label style={{ display: "grid", gap: 6, marginBottom: 12 }}>
              <span>{tr("提供商联网搜索")}</span>
              <SelectMenu ariaLabel={tr("提供商联网搜索")} className="settings-select settings-select-regular" align="end" disabled={busy}
                value={modelMetadata[modelName]?.supports_hosted_web_search == null ? "auto" : modelMetadata[modelName]?.supports_hosted_web_search ? "supported" : "disabled"}
                onValueChange={(value) => updateModelBehaviorField(
                  modelName,
                  "supports_hosted_web_search",
                  value === "auto" ? null : value === "supported",
                )}>
                <option value="auto">{tr("自动识别官方接口")}</option>
                <option value="supported">{tr("该接口支持联网搜索")}</option>
                <option value="disabled">{tr("禁用")}</option>
              </SelectMenu>
              <small>{tr("兼容接口需确认支持联网搜索；未启用时可使用已配置的 Tavily 或 MCP 搜索工具。")}</small>
            </label>
          )}
          {effectiveWireApi === "responses" && (
            <label style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 12 }}>
              <input
                type="checkbox"
                disabled={busy}
                checked={modelMetadata[modelName]?.supports_custom_tools === true}
                onChange={(event) => updateModelBehaviorField(modelName, "supports_custom_tools", event.target.checked)}
              />
              <span>{tr("原生补丁输入（需要模型及接口支持 custom tools）")}</span>
            </label>
          )}
          {effectiveWireApi === "responses" && (
            <label style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 12 }}>
              <input
                type="checkbox"
                disabled={busy}
                checked={modelMetadata[modelName]?.responses_websocket === true}
                onChange={(event) => updateModelBehaviorField(modelName, "responses_websocket", event.target.checked)}
              />
              <span>{tr("WebSocket 增量传输（接口支持时启用）")}</span>
            </label>
          )}
          {effectiveWireApi === "responses" && (
            <label style={{ display: "grid", gap: 6, marginBottom: 12 }}>
              <span>{tr("上下文压缩方式")}</span>
              <SelectMenu ariaLabel={tr("上下文压缩方式")} className="settings-select settings-select-regular" align="end" disabled={busy}
                value={modelMetadata[modelName]?.native_compaction == null ? "auto" : modelMetadata[modelName]?.native_compaction ? "native" : "local"}
                onValueChange={(value) => updateModelBehaviorField(
                  modelName,
                  "native_compaction",
                  value === "auto" ? null : value === "native",
                )}>
                <option value="auto">{tr("自动选择")}</option>
                <option value="native">{tr("提供商原生压缩")}</option>
                <option value="local">{tr("文本摘要")}</option>
              </SelectMenu>
              <small>{tr("原生压缩需要接口支持；生成的加密上下文需继续使用同一提供商的 Responses 接口。")}</small>
            </label>
          )}
          <label style={{ display: "grid", gap: 6 }}>
            <span>{tr("模型附加指令")}</span>
            <textarea
              rows={4}
              disabled={busy}
              value={modelMetadata[modelName]?.model_instructions ?? ""}
              onChange={(event) => updateModelBehaviorField(modelName, "model_instructions", event.target.value)}
              placeholder={tr("留空使用 MiniCode 默认指令；填写该模型需要的补充指导。")}
              style={{ ...inputStyle, width: "100%", resize: "vertical" }}
            />
          </label>
        </Section>
      )}

      {responsesCachingEnabled && (
        <Section title={tr("Responses 提示词缓存")} description={tr("仅 Responses API 使用；Chat Completions 与 Anthropic Messages 不发送这个字段。")} showDivider={false}>
          <SettingSelect
            label={tr("提示词缓存")}
            value={promptCacheRetention || "off"}
            disabled={busy}
            onChange={(value) => setPromptCacheRetention(value === "off" ? "" : value)}
            options={[
              { value: "24h", label: tr("保留 24 小时") },
              { value: "in_memory", label: tr("仅内存") },
              { value: "off", label: tr("关闭") },
            ]}
          />
        </Section>
      )}

      {effectiveWireApi === "responses" && (
        <Section title={tr("Responses 推理摘要")} description={tr("控制是否请求 Provider 返回可见的推理摘要。")} showDivider={false}>
          <div style={{ display: "grid", gap: 10 }}>
            <SettingSelect
              label={tr("推理摘要")}
              value={responsesReasoningSummary || "off"}
              disabled={busy}
              onChange={setResponsesReasoningSummary}
              options={[
                { value: "off", label: tr("关闭") },
                { value: "auto", label: tr("自动") },
                { value: "detailed", label: tr("详细") },
              ]}
            />
          </div>
        </Section>
      )}

      {(backendProvider(provider) === "anthropic" || effectiveWireApi === "anthropic") && (
        <Section title={tr("扩展思考 Token 预算")} description={tr("仅 Anthropic Messages 使用；0 表示关闭扩展思考，不是上下文窗口。")} showDivider={false}>
          <input
            type="number"
            min={0}
            step={512}
            aria-label={tr("思考预算")}
            value={thinkingBudget}
            disabled={busy}
            onChange={(e) => setThinkingBudget(Math.max(0, Number(e.target.value) || 0))}
            placeholder="0"
            className="provider-input"
          />
        </Section>
      )}

      <Section title={tr("请求最大输出 Token")} description={tr("0 表示自动/未设置，MiniCode 会从请求中省略该字段；正数才会作为本次输出上限发送。")} showDivider={false}>
        <input
          type="number"
          min={0}
          step={256}
          aria-label={tr("请求最大输出 Token")}
          value={maxTokens}
          disabled={busy}
          onChange={(event) => setMaxTokens(Math.max(0, Math.trunc(Number(event.target.value) || 0)))}
          placeholder={tr("0（自动）")}
          className="provider-input"
        />
      </Section>

      <Section title={tr("辅助模型")} showDivider={false}>
        <input
          type="text"
          aria-label={tr("辅助模型")}
          value={smallFastModel}
          disabled={busy}
          onChange={(e) => setSmallFastModel(e.target.value)}
          placeholder={modelName || tr("默认使用主模型")}
          className="provider-input"
        />
      </Section>
        </div>
      </details>

      {saveError && <div ref={saveErrorRef} className="provider-save-error" role="alert" tabIndex={-1}>{saveError}</div>}
      {!saveError && saveBlockedHint && <p className="provider-save-hint" role="status">{saveBlockedHint}</p>}
      <div className="provider-detail-actions">
        <button ref={cancelButtonRef} type="button" onClick={() => void cancelDetail()} disabled={busy} className="settings-action-button">{tr("取消")}</button>
        <button type="button" onClick={() => void saveProvider()} disabled={!canSaveProvider} title={baseUrlError || (!hasRequiredBaseUrl ? tr("请先填写接口地址") : hasIncompleteModelMapping ? tr("请完成或删除空模型行") : !hasRequiredModel ? tr("请先添加模型") : tr("保存提供商"))} className="settings-action-button provider-save-button">{saving ? tr("正在保存…") : tr("保存")}</button>
      </div>
    </div>
  );

  const expandedDetails = providerView === "bedrock" ? <div id={detailId} className="provider-settings-detail"><Suspense fallback={<p role="status">{tr("正在加载…")}</p>}><BedrockSetup onSubmit={configureBedrock} onCheckGovCloud={checkBedrockGovCloud}
    onBack={() => { bedrockReturnFocus.current = true; setProviderView("detail"); }}
    onComplete={() => { detailKey.current = ""; clearDetailDraftPin(); setProviderView("list"); }} /></Suspense></div>
    : providerDetails;
  return providerList();
};

const toActiveUiProvider = (payload: LLMSettingsPayload | null): ProviderId | "" => {
  if (!payload) return "";
  const active = String(payload.provider || "").trim().toLowerCase();
  if (active === "anthropic") return "anthropic";
  if (active === "openai") return "openai";
  if (active === "custom") return "custom";
  return "";
};

const isSafeOAuthUrl = (value: string): boolean => {
  try {
    const parsed = new URL(value);
    return (parsed.protocol === "http:" || parsed.protocol === "https:")
      && !parsed.username
      && !parsed.password;
  } catch {
    return false;
  }
};

const oauthPhaseLabel = (tr: Translate, phase: string): string => ({
  auth_url: tr("等待浏览器授权"),
  device_code: tr("等待设备码验证"),
  info: tr("授权提示"),
  progress: tr("正在授权"),
  error: tr("授权失败"),
}[phase] || tr("OAuth 授权"));

const formatOAuthDuration = (seconds: number): string => {
  const remaining = Math.max(0, Math.floor(seconds));
  const minutes = Math.floor(remaining / 60);
  const tail = String(remaining % 60).padStart(2, "0");
  return `${minutes}:${tail}`;
};

const MODEL_DISCOVERY_FAILURE_LABELS: Record<string, TranslationKey> = {
  configuration_error: "配置不完整",
  authentication_failed: "鉴权失败",
  models_endpoint_not_found: "模型列表接口不存在",
  rate_limited: "请求频率受限",
  provider_unavailable: "Provider 暂时不可用",
  network_error: "网络连接失败",
  model_list_empty: "Provider 返回了空模型列表",
  model_discovery_failed: "模型发现失败",
};

const modelDiscoveryFailureSummary = (tr: Translate, result: LLMModelsRefreshResult): string => {
  const kind = String(result.failure_kind || "model_discovery_failed").trim();
  const label = tr(MODEL_DISCOVERY_FAILURE_LABELS[kind] || "模型发现失败");
  const details = [
    result.status_code ? `HTTP ${result.status_code}` : "",
    String(result.message || result.source_message || "").trim(),
    String(result.hint || "").trim(),
    result.retryable ? tr("可以重试") : "",
    tr("已保留手动输入的模型"),
  ].filter(Boolean);
  return [label, ...Array.from(new Set(details))].join(" · ");
};

const safeHttpFailureSummary = (tr: Translate, isEn: boolean, statusCode: number): string => {
  const category = statusCode === 401 || statusCode === 403
    ? tr("鉴权失败")
    : statusCode === 404
      ? tr("模型列表接口不存在")
      : statusCode === 429
        ? tr("请求频率受限")
        : statusCode >= 500
          ? tr("Provider 暂时不可用")
          : isEn
            ? "Request failed"
            : tr("模型发现失败");
  return `${category} · HTTP ${statusCode}`;
};

const safeDiscoveryFailureSummary = (tr: Translate, result: LLMModelsRefreshResult): string => {
  const kind = String(result.failure_kind || "model_discovery_failed").trim();
  const label = tr(MODEL_DISCOVERY_FAILURE_LABELS[kind] || "模型发现失败");
  const details = [
    result.status_code ? `HTTP ${result.status_code}` : "",
    result.retryable ? tr("可以重试") : "",
  ].filter(Boolean);
  return [label, ...Array.from(new Set(details))].join(" · ");
};

const safeCaughtFailureSummary = (tr: Translate, isEn: boolean, error: unknown): string => {
  const name = error instanceof Error ? error.name : "";
  const msg = error instanceof Error ? error.message.toLowerCase() : "";
  if (name === "AbortError" || msg.includes("timed out") || msg.includes("timeout") || msg.includes("超时")) {
    return isEn ? "Connection test timed out." : "连接测试超时，请检查接口地址与网络代理。";
  }
  return tr("网络连接失败");
};

const SettingSelect = ({
  label,
  value,
  disabled = false,
  onChange,
  options,
}: {
  label: string;
  value: string;
  disabled?: boolean;
  onChange: (value: string) => void;
  options: { value: string; label: string }[];
}) => (
  <div style={settingSelectRowStyle}>
    <span style={settingSelectLabelStyle}>{label}</span>
    <SelectMenu ariaLabel={label} className="settings-select settings-select-regular" align="end" value={value} disabled={disabled} onValueChange={onChange}>
      {options.map((option) => (
        <option key={option.value} value={option.value}>{option.label}</option>
      ))}
    </SelectMenu>
  </div>
);

const settingSelectRowStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "96px minmax(0, 1fr)",
  alignItems: "center",
  gap: 10,
};

const settingSelectLabelStyle: CSSProperties = {
  color: "var(--text-secondary)",
  fontSize: "var(--mc-font-body)",
};

const capabilityValueStyle: CSSProperties = {
  color: "var(--text-primary)",
  fontSize: "var(--mc-font-body)",
  fontWeight: "var(--fw-semibold)",
};

const oauthFlowPanelStyle: CSSProperties = {
  display: "grid",
  gap: 9,
  padding: 10,
  border: "1px solid var(--border-subtle)",
  borderRadius: "var(--radius-sm, 8px)",
  background: "var(--surface-soft)",
};

const oauthFlowHeaderStyle: CSSProperties = {
  display: "flex",
  justifyContent: "space-between",
  gap: 10,
  color: "var(--text-primary)",
  fontSize: "var(--mc-font-body)",
};

const oauthFlowMessageStyle: CSSProperties = {
  margin: 0,
  color: "var(--text-secondary)",
  fontSize: "var(--mc-font-body)",
  lineHeight: 1.5,
  whiteSpace: "pre-wrap",
};

const oauthDeviceCodeRowStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: 12,
  color: "var(--text-secondary)",
  fontSize: "var(--mc-font-body)",
};

const oauthDeviceCodeStyle: CSSProperties = {
  padding: "5px 9px",
  borderRadius: 6,
  background: "var(--surface-page)",
  border: "1px solid var(--border-subtle)",
  color: "var(--text-primary)",
  fontSize: "var(--mc-font-body)",
  fontWeight: "var(--fw-bold)",
  letterSpacing: "0.08em",
  userSelect: "all",
};

const oauthMetaStyle: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  gap: "5px 12px",
  color: "var(--text-tertiary)",
  fontSize: "var(--mc-font-caption)",
};

const oauthLinkRowStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "minmax(0, 1fr) auto",
  alignItems: "center",
  gap: 10,
};

const oauthLinkLabelStyle: CSSProperties = {
  color: "var(--text-secondary)",
  fontSize: "var(--mc-font-caption)",
  fontWeight: "var(--fw-semibold)",
};

const oauthUrlStyle: CSSProperties = {
  marginTop: 2,
  color: "var(--text-tertiary)",
  fontFamily: "var(--font-mono)",
  fontSize: "var(--mc-font-caption)",
  overflowWrap: "anywhere",
};
