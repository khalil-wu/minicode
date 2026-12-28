/**
 * Confirmation dialog for deleting the active default API provider profile.
 *
 * Upstream reference: ChatGPT 26.1218.51550 webview.asar:
 * - 999019.448739ec49.js (WX8l.k): replacement selector starts unselected,
 *   Delete disabled until a valid replacement is chosen, Cancel/Esc blocked
 *   only while in flight, failure keeps dialog open with inline alert before
 *   the selector card for retry.
 * - 182679.127b0c668f.js (R9U2.l form/medium 448px, xqfF body 20px padding &
 *   mt-5/gap-3 footer, krsY.t rounded-[20px] form card, CqHs.i split row).
 * - 184594.1ededd1c05.js (xAQI.I atomic switch+delete, d9AY.j ghostActive menu).
 * - 953835.37b8cf3858.js (mIrB.$ dialogAction min-h-9 px-4 secondary/danger).
 * - Desktop locale keys: settings.gateways.delete.{title,replace,choose,switchTo,button}.
 *
 * MiniCode adaptation: candidates are strictly real persisted custom/openai/anthropic
 * profiles in settingsPayload.provider_profiles with a valid configured model and
 * endpoint (never synthesizes OpenAI, never reads keys, never falls back to
 * available_models or history-only entries).
 */
import { type FormEvent, type KeyboardEvent, useEffect, useId, useMemo, useRef, useState } from "react";
import { useI18n } from "../i18n";
import { isImeComposingEvent, useFocusTrap } from "../hooks/useFocusTrap";
import { useWorkbenchFocusGuard } from "../hooks/useWorkbenchFocusGuard";
import { SelectMenu } from "../components/SelectMenu";
import { ModelBrandIcon } from "../components/ModelBrandIcon";
import { mountDialog } from "./DialogService";
import type { LLMSettingsPayload, ProviderHistoryEntry, ProviderSection } from "./settings-shared";
import "./DialogService.css";
import "./DefaultProviderDeleteDialog.css";

export interface ReplacementProviderOption {
  profileId: string;
  label: string;
  description?: string;
  provider?: string;
  websiteUrl?: string;
}

export interface DefaultProviderDeleteTarget {
  profileId: string;
  label: string;
  section?: ProviderSection;
}

export interface DefaultProviderDeleteCardSource {
  profileId?: string;
  provider: string;
  title: string;
  subtitle?: string;
  model?: string;
  section: ProviderSection;
  entry?: ProviderHistoryEntry;
}

export interface DefaultProviderDeleteDialogProps {
  target: DefaultProviderDeleteTarget;
  candidates: readonly ReplacementProviderOption[];
  /** Performs the single atomic DELETE request with replacement_profile_id. Throw or return an error string to retain the dialog for retry. */
  onConfirm: (replacementProfileId: string) => Promise<string | void> | string | void;
  onClose: () => void;
}

const DRAFT_MODEL_PREFIX = "__draft_model_";
const RESERVED_PROVIDER_IDS = new Set([
  "openai",
  "anthropic",
  "custom",
  "custom_anthropic",
  "gcp",
  "bedrock",
  "ollama",
  "lmstudio",
  "default",
]);
const PROVIDER_PROFILE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const ANTHROPIC_WIRE_ALIASES = new Set(["anthropic", "anthropic_messages", "messages", "claude"]);
const VALID_WIRE_APIS = new Set(["responses", "chat", ...ANTHROPIC_WIRE_ALIASES]);

const normalizeId = (value?: string): string => String(value || "").trim().toLowerCase();

export const isValidProviderProfileId = (value?: string): boolean => {
  const normalized = normalizeId(value);
  return Boolean(normalized && PROVIDER_PROFILE_ID_RE.test(normalized) && !RESERVED_PROVIDER_IDS.has(normalized));
};

const isValidProviderEndpoint = (rawUrl?: string): boolean => {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed || /[\s\u0000-\u001f]/.test(trimmed) || !/^https?:\/\/[^/?#]/i.test(trimmed)) {
    return false;
  }
  try {
    const parsed = new URL(trimmed);
    if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) return false;
    if (parsed.username || parsed.password || /^https?:\/\/[^/?#]*@/i.test(trimmed)) return false;
    return !parsed.hash;
  } catch {
    return false;
  }
};

const safeWebsiteOrigin = (rawUrl?: string): string | undefined => {
  if (!isValidProviderEndpoint(rawUrl)) return undefined;
  try {
    const parsed = new URL(String(rawUrl).trim());
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return undefined;
  }
};

export const sanitizeDeleteError = (error: unknown): string => {
  const raw = error instanceof Error && error.message
    ? error.message
    : typeof error === "string"
      ? error
      : String(error || "");
  return raw
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{4,}/gi, "$1 [redacted]")
    .replace(/\b(sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{8,})\b/g, "[redacted]")
    .replace(/(["']?(?:api[_-]?key|x-api-key|authorization|secret[_-]?access[_-]?key|session[_-]?token)["']?\s*[:=]\s*["']?)([^\s"',;]+)/gi, "$1[redacted]")
    .replace(/(https?:\/\/)([^/\s@:]+):([^/\s@]+)@/gi, "$1[redacted]@")
    .trim();
};

const EMPTY_DELETE_ERROR_SENTINEL = "__default_provider_delete_failed__";

const ZH_REPLACEMENT_DELETE_ERRORS: Readonly<Record<string, string>> = {
  "choose another saved provider profile as the replacement.": "所选替代提供商已失效，请重新选择或刷新设置后重试。",
  "deleting the default provider requires its saved profile id.": "当前默认提供商状态已变更，请刷新设置后重试。",
  "the saved provider profile is not available for this switch.": "所选提供商暂不可切换，请重新选择或刷新设置后重试。",
  "the default provider changed. refresh settings before deleting it.": "当前默认提供商已变更，请刷新设置后再删除。",
  "the selected provider changed. refresh settings before deleting it.": "当前提供商配置已变更，请刷新设置后再删除。",
  "choose a replacement provider with a configured model.": "所选替代提供商缺少有效模型，请重新选择或刷新设置后重试。",
  "invalid anthropic replacement transport.": "所选 Anthropic 替代提供商协议无效，请重新选择或刷新设置后重试。",
  "invalid saved provider configuration.": "已保存的提供商配置无效，请重新选择或刷新设置后重试。",
  "saved provider configuration was not found.": "未找到该提供商配置，请刷新设置后重试。",
};

const ZH_BASE_URL_REPLACEMENT_ERRORS = new Set([
  "base url is required.",
  "base url must be a valid http:// or https:// url with a host.",
  "base url must not contain embedded credentials (username or password).",
  "base url has an invalid port.",
  "base url must not contain a url fragment (#).",
]);

/**
 * Redact secrets and map known backend `_history_replacement` / delete
 * validation errors to concise, actionable Chinese in `zh-CN`, while preserving
 * redacted messages for other locales and unknown errors.
 */
export const formatDefaultProviderDeleteError = (error: unknown, locale: string): string => {
  const isZh = locale === "zh-CN";
  const cleaned = error === EMPTY_DELETE_ERROR_SENTINEL ? "" : sanitizeDeleteError(error);
  if (!cleaned) {
    return isZh ? "删除失败，请重试。" : "Couldn't delete this provider. Try again.";
  }
  if (isZh) {
    const normalized = cleaned.toLowerCase();
    const mapped = ZH_REPLACEMENT_DELETE_ERRORS[normalized];
    if (mapped) return mapped;
    if (ZH_BASE_URL_REPLACEMENT_ERRORS.has(normalized)) {
      return "所选替代提供商接口地址无效，请重新选择或刷新设置后重试。";
    }
  }
  return cleaned;
};

const getPersistedProviderProfiles = (
  settingsPayload: LLMSettingsPayload | null,
): Map<string, ProviderSection> => {
  const persisted = new Map<string, ProviderSection>();
  const rawProfiles = settingsPayload?.provider_profiles;
  if (!rawProfiles || typeof rawProfiles !== "object") return persisted;
  for (const [rawId, section] of Object.entries(rawProfiles)) {
    const id = normalizeId(rawId);
    if (isValidProviderProfileId(id) && section && typeof section === "object") {
      persisted.set(id, section);
    }
  }
  return persisted;
};

/**
 * Matches backend e2ad4dca1 `_history_replacement`:
 * - replacement.model must be a non-empty non-draft string (never falls back to available_models)
 * - provider must be custom / openai / anthropic
 * - custom non-AWS requires a valid HTTP(S) base_url; optional base_url must be valid if present
 * - anthropic rejects non-anthropic transport; others reject unknown wire_api values
 * - never inspects API keys or secret credentials
 */
const resolveConfiguredModel = (section?: ProviderSection): string => {
  if (!section || typeof section.model !== "string") return "";
  const trimmed = section.model.trim();
  return trimmed && !trimmed.startsWith(DRAFT_MODEL_PREFIX) ? trimmed : "";
};

const isValidReplacementTransport = (
  providerKind: "custom" | "openai" | "anthropic",
  rawWireApi?: string,
): boolean => {
  const normalized = normalizeId(rawWireApi);
  if (!normalized) return true;
  return providerKind === "anthropic"
    ? ANTHROPIC_WIRE_ALIASES.has(normalized)
    : VALID_WIRE_APIS.has(normalized);
};

const isEligibleReplacementSection = (
  providerKind: "custom" | "openai" | "anthropic",
  section?: ProviderSection,
): boolean => {
  if (!section || !resolveConfiguredModel(section)) return false;
  if (!isValidReplacementTransport(providerKind, section.wire_api)) return false;
  const rawBaseUrl = String(section.base_url || "").trim();
  if (providerKind === "custom" && !section.aws) {
    return isValidProviderEndpoint(rawBaseUrl);
  }
  return !rawBaseUrl || isValidProviderEndpoint(rawBaseUrl);
};

/**
 * Returns the persisted active default target iff the entry maps to the active
 * key in settingsPayload.provider_profiles. Synthetic/history-only entries
 * return null so they stay on the legacy delete path.
 */
export function resolveSavedActiveDefaultTarget(options: {
  entry: ProviderHistoryEntry;
  targetCard?: DefaultProviderDeleteCardSource;
  settingsPayload: LLMSettingsPayload | null;
  fallbackLabel?: string;
}): DefaultProviderDeleteTarget | null {
  const { entry, targetCard, settingsPayload, fallbackLabel } = options;
  const persistedProfiles = getPersistedProviderProfiles(settingsPayload);
  if (persistedProfiles.size === 0) return null;

  const targetProfileId = normalizeId(targetCard?.profileId || entry.profile_id);
  const persistedTarget = persistedProfiles.get(targetProfileId);
  if (!targetProfileId || !persistedTarget) return null;

  const rawActiveProvider = normalizeId(settingsPayload?.provider);
  const persistedActiveProfileId = normalizeId(
    settingsPayload?.active_provider_id
    || (persistedProfiles.has(rawActiveProvider) ? rawActiveProvider : "")
    || (rawActiveProvider === "custom" ? settingsPayload?.active_custom_provider_id : ""),
  );
  if (!persistedActiveProfileId || persistedActiveProfileId !== targetProfileId) return null;

  const label = sanitizeDeleteError(
    targetCard?.title
    || persistedTarget.display_name
    || entry.display_name
    || fallbackLabel
    || targetProfileId,
  );
  return {
    profileId: targetProfileId,
    label: label || targetProfileId,
    section: persistedTarget,
  };
}

/**
 * Collect living, configured replacement candidates strictly from real
 * persisted settingsPayload.provider_profiles. Never fabricates an OpenAI
 * option, never uses synthetic/history-only items, and never copies secrets.
 */
export function collectReplacementProviderCandidates(
  targetProfileId: string,
  cards: readonly DefaultProviderDeleteCardSource[],
  settingsPayload: LLMSettingsPayload | null,
): ReplacementProviderOption[] {
  const normalizedTarget = normalizeId(targetProfileId);
  const persistedProfiles = getPersistedProviderProfiles(settingsPayload);
  if (persistedProfiles.size === 0) return [];

  const hasAuthoritativeIds = Array.isArray(settingsPayload?.replacement_profile_ids);
  const allowedIds = hasAuthoritativeIds
    ? new Set(
      settingsPayload!.replacement_profile_ids!
        .map((id) => normalizeId(id))
        .filter((id) => isValidProviderProfileId(id)),
    )
    : null;
  if (allowedIds && allowedIds.size === 0) return [];

  const seen = new Set<string>();
  const options: ReplacementProviderOption[] = [];

  for (const card of cards) {
    const profileId = normalizeId(card.profileId || card.entry?.profile_id);
    if (!profileId || profileId === normalizedTarget || seen.has(profileId)) continue;
    if (allowedIds && !allowedIds.has(profileId)) continue;
    const persistedSection = persistedProfiles.get(profileId);
    if (!persistedSection) continue;

    const rawProvider = normalizeId(persistedSection.provider || card.provider || "custom");
    if (rawProvider !== "custom" && rawProvider !== "openai" && rawProvider !== "anthropic") continue;
    if (!isEligibleReplacementSection(rawProvider, persistedSection)) continue;

    seen.add(profileId);
    const modelLabel = resolveConfiguredModel(persistedSection);
    const safeTitle = sanitizeDeleteError(card.title || persistedSection.display_name || profileId);
    const descriptionParts = [String(card.subtitle || "").trim(), modelLabel].filter(Boolean);

    options.push({
      profileId,
      label: safeTitle || profileId,
      description: descriptionParts.length > 0 ? sanitizeDeleteError(descriptionParts.join(" · ")) : undefined,
      provider: rawProvider,
      websiteUrl: safeWebsiteOrigin(persistedSection.base_url),
    });
  }

  const labelCounts = new Map<string, number>();
  for (const option of options) {
    const key = option.label.trim().toLowerCase();
    labelCounts.set(key, (labelCounts.get(key) ?? 0) + 1);
  }
  return options.map((option) => {
    const key = option.label.trim().toLowerCase();
    if ((labelCounts.get(key) ?? 0) <= 1 || option.label === option.profileId) {
      return option;
    }
    return {
      ...option,
      label: `${option.label} (${option.profileId})`,
    };
  });
}

export const DefaultProviderDeleteDialog = ({
  target,
  candidates,
  onConfirm,
  onClose,
}: DefaultProviderDeleteDialogProps) => {
  const { locale, t, formatMessage } = useI18n();
  const isZh = locale === "zh-CN";
  const dialogRef = useFocusTrap(true);
  useWorkbenchFocusGuard(true);
  const titleId = useId();
  const descId = useId();
  const selectId = useId();

  const normalizedTargetId = normalizeId(target.profileId);
  const validCandidates = useMemo(() => {
    const seen = new Set<string>();
    const filtered: ReplacementProviderOption[] = [];
    for (const option of candidates) {
      const id = normalizeId(option.profileId);
      if (!id || id === normalizedTargetId || seen.has(id)) continue;
      seen.add(id);
      filtered.push({ ...option, profileId: id });
    }
    return filtered;
  }, [candidates, normalizedTargetId]);

  const hasCandidates = validCandidates.length > 0;
  const [replacementId, setReplacementId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const busyRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const selectedOption = validCandidates.find((option) => option.profileId === replacementId);
  const canDelete = !busy && hasCandidates && Boolean(selectedOption);

  const optionDescriptions = useMemo(
    () => Object.fromEntries(
      validCandidates
        .filter((option) => option.description)
        .map((option) => [option.profileId, option.description!]),
    ),
    [validCandidates],
  );

  const gatewayMessage = (
    id: string,
    defaultMessage: string,
    zhFallback: string,
    values?: Record<string, string>,
  ): string => {
    const formatted = formatMessage({ id, defaultMessage }, values);
    if (isZh && formatted === formatMessage({ id: "__default__", defaultMessage }, values)) {
      return values
        ? zhFallback.replace(/\{(\w+)\}/g, (_, key: string) => values[key] ?? "")
        : zhFallback;
    }
    return formatted;
  };

  const safeTargetLabel = sanitizeDeleteError(target.label || target.profileId);
  const dialogTitle = gatewayMessage(
    "settings.gateways.delete.title",
    "Delete {name}?",
    "删除 {name}？",
    { name: safeTargetLabel },
  );
  const replaceMessage = gatewayMessage(
    "settings.gateways.delete.replace",
    "Choose a replacement for your current provider before deleting it",
    "删除当前提供商前，请先选择替代提供商",
  );
  const switchToLabel = gatewayMessage(
    "settings.gateways.delete.switchTo",
    "Switch to",
    "切换到",
  );
  const chooseLabel = gatewayMessage(
    "settings.gateways.delete.choose",
    "Choose provider",
    "选择提供商",
  );
  const deleteButtonLabel = gatewayMessage(
    "settings.gateways.delete.button",
    "Delete",
    "删除",
  );

  const joinSentences = (first: string, second: string): string => {
    const lead = first.trim();
    const tail = second.trim();
    if (!lead) return tail;
    if (!tail) return lead;
    if (isZh) {
      return /[。！？.!?]$/.test(lead) ? `${lead}${tail}` : `${lead}。${tail}`;
    }
    return /[.!?。！？]$/.test(lead) ? `${lead} ${tail}` : `${lead}. ${tail}`;
  };

  const replaceDescription = joinSentences(
    replaceMessage,
    isZh
      ? "保存的配置和凭据将被移除。"
      : "Saved configuration and credentials will be removed.",
  );

  const handleDismiss = () => {
    if (busyRef.current) return;
    onClose();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Escape") return;
    if (isImeComposingEvent(event)) {
      event.stopPropagation();
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    handleDismiss();
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busyRef.current || !canDelete || !selectedOption) return;
    busyRef.current = true;
    setBusy(true);
    setError("");
    let pending: Promise<string | void> | string | void;
    try {
      pending = onConfirm(selectedOption.profileId);
    } catch (cause) {
      pending = Promise.reject(cause);
    }
    void Promise.resolve(pending).then(
      (failure) => {
        busyRef.current = false;
        if (!mountedRef.current) return;
        setBusy(false);
        if (typeof failure === "string" && failure.trim()) {
          setError(sanitizeDeleteError(failure));
          return;
        }
        onClose();
      },
      (cause) => {
        busyRef.current = false;
        if (!mountedRef.current) return;
        setBusy(false);
        setError(sanitizeDeleteError(cause) || EMPTY_DELETE_ERROR_SENTINEL);
      },
    );
  };

  const errorMessage = error ? formatDefaultProviderDeleteError(error, locale) : "";

  return (
    <div
      role="presentation"
      className="mc-dialog-backdrop mc-service-dialog-backdrop"
      onClick={handleDismiss}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descId}
        tabIndex={-1}
        className="mc-dialog-panel mc-service-dialog-panel mc-default-provider-delete-panel"
        data-testid="default-provider-delete-dialog"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={handleKeyDown}
      >
        {hasCandidates ? (
          <form className="mc-default-provider-delete-form" onSubmit={handleSubmit}>
            <div className="mc-default-provider-delete-header">
              <div id={titleId} className="mc-default-provider-delete-title">{dialogTitle}</div>
              <p id={descId} className="mc-default-provider-delete-description">
                {replaceDescription}
              </p>
            </div>

            {errorMessage && (
              <div className="mc-default-provider-delete-error" role="alert">
                {errorMessage}
              </div>
            )}

            <div className="mc-default-provider-delete-section">
              <div className="mc-default-provider-delete-card">
                <div className="mc-default-provider-delete-row">
                  <label htmlFor={selectId} className="mc-default-provider-delete-label">
                    {switchToLabel}
                  </label>
                  <div className="mc-default-provider-delete-control">
                    <SelectMenu
                      id={selectId}
                      ariaLabel={switchToLabel}
                      className="settings-select settings-select-regular mc-default-provider-delete-select"
                      popoverClassName="mc-default-provider-delete-popover"
                      align="end"
                      value={replacementId}
                      selectedLabel={selectedOption?.label ?? chooseLabel}
                      disabled={busy}
                      optionDescriptions={optionDescriptions}
                      renderOptionIcon={(value) => {
                        const matched = validCandidates.find((option) => option.profileId === value);
                        return matched ? (
                          <ModelBrandIcon
                            entity="provider"
                            provider={`${matched.provider || "custom"} ${matched.label} ${matched.websiteUrl || ""}`}
                            websiteUrl={matched.websiteUrl}
                            size={16}
                          />
                        ) : null;
                      }}
                      onValueChange={(nextValue) => {
                        setReplacementId(nextValue);
                        setError("");
                      }}
                    >
                      {validCandidates.map((option) => (
                        <option key={option.profileId} value={option.profileId}>
                          {option.label}
                        </option>
                      ))}
                    </SelectMenu>
                  </div>
                </div>
              </div>
            </div>

            <div className="mc-service-dialog-actions mc-default-provider-delete-actions">
              <button
                type="button"
                className="mc-dialog-btn"
                data-variant="secondary"
                disabled={busy}
                onClick={handleDismiss}
              >
                {t("取消")}
              </button>
              <button
                type="submit"
                className="mc-dialog-btn"
                data-variant="danger"
                disabled={!canDelete}
                aria-busy={busy || undefined}
              >
                {busy ? (isZh ? "正在删除…" : "Deleting…") : deleteButtonLabel}
              </button>
            </div>
          </form>
        ) : (
          <div className="mc-default-provider-delete-form">
            <div className="mc-default-provider-delete-header">
              <div id={titleId} className="mc-default-provider-delete-title">{dialogTitle}</div>
              <p id={descId} className="mc-default-provider-delete-description" role="status">
                {isZh
                  ? "请先添加并保存另一个 API 提供商。"
                  : "Add and save another API provider first."}
              </p>
            </div>
            <div className="mc-service-dialog-actions mc-default-provider-delete-actions">
              <button
                type="button"
                className="mc-dialog-btn"
                data-variant="secondary"
                autoFocus
                onClick={handleDismiss}
              >
                {t("关闭")}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

export function openDefaultProviderDeleteDialog(options: {
  target: DefaultProviderDeleteTarget;
  candidates: readonly ReplacementProviderOption[];
  onConfirm: (replacementProfileId: string) => Promise<string | void> | string | void;
}): Promise<boolean> {
  return mountDialog<boolean>((finish) => {
    let completed = false;
    return (
      <DefaultProviderDeleteDialog
        target={options.target}
        candidates={options.candidates}
        onConfirm={async (replacementProfileId) => {
          const failure = await options.onConfirm(replacementProfileId);
          if (typeof failure === "string" && failure.trim()) return failure;
          completed = true;
        }}
        onClose={() => finish(completed)}
      />
    );
  });
}
