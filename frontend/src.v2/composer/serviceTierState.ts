import { useSyncExternalStore } from "react";
import { commandResultSucceeded, sendClientCommandAwaitResult } from "../protocol/ws-outbox";
import { useAppStore } from "../stores";
import type { AgentProviderCapabilities, ModelServiceTier } from "../protocol/capabilities";
import { getDraftExtendedOptions, setDraftExtendedOptions } from "../stores/conversation-drafts";

export type ServiceTierValue = string;

const listeners = new Set<() => void>();
const byConversation = new Map<string, ServiceTierValue>();
const requestSeqByOwner = new Map<string, number>();
let fallbackTier: ServiceTierValue = "";

const notify = () => {
  for (const listener of listeners) listener();
};

const ownerSeqKey = (ownerId: string): string => ownerId || "__draft__";

const bumpOwnerSeq = (ownerId: string): number => {
  const key = ownerSeqKey(ownerId);
  const next = (requestSeqByOwner.get(key) ?? 0) + 1;
  requestSeqByOwner.set(key, next);
  return next;
};

export const normalizeServiceTier = (value: unknown): ServiceTierValue => {
  const raw = String(value ?? "").trim();
  const alias = raw.toLowerCase();
  if (!raw || alias === "default" || alias === "off" || alias === "standard") return "";
  if (raw === "on") return "fast";
  return raw;
};

export const resolveModelServiceTiers = (
  model: string,
  options: readonly { model: string; serviceTiers?: ModelServiceTier[] }[],
  provider?: AgentProviderCapabilities | null,
): readonly ModelServiceTier[] => {
  const option = options.find(item => item.model === model);
  if (option?.serviceTiers !== undefined) return option.serviceTiers;
  return provider?.model === model ? provider.service_tiers ?? [] : [];
};

// eWgO.Pg: presentation follows catalog id/name; selection keeps the original id.
export const serviceTierIconKind = (tier: ModelServiceTier): "fast" | "ultrafast" | null => {
  const name = tier.name?.trim().toLowerCase();
  if (tier.id === "priority" || tier.id === "fast" || name === "fast") return "fast";
  if (tier.id === "ultrafast" || name === "ultrafast") return "ultrafast";
  return null;
};

export const selectedServiceTier = (tiers: readonly ModelServiceTier[], value: ServiceTierValue): ModelServiceTier | undefined => {
  if (!value) return undefined;
  return value === "fast"
    ? tiers.find(tier => serviceTierIconKind(tier) === "fast" || tier.name?.trim().toLowerCase() === "priority")
    : tiers.find(tier => tier.id === value);
};

export const serviceTierDisplayLabel = (tier: ModelServiceTier | undefined, locale: string): string => {
  const en = locale === "en-US";
  const kind = tier ? serviceTierIconKind(tier) : null;
  return kind === "fast" ? en ? "Fast" : "快速"
    : kind === "ultrafast" ? en ? "Ultrafast" : "超快"
      : tier?.name ?? (en ? "Standard" : "标准");
};

export const serviceTierOptions = (tiers: readonly ModelServiceTier[], locale: string) => {
  const en = locale === "en-US";
  const defaultDescription = en ? "Default speed" : "默认速度";
  return [{ value: null as string | null, label: serviceTierDisplayLabel(undefined, locale), description: defaultDescription, iconKind: null },
    ...tiers.map(tier => ({ value: tier.id, label: serviceTierDisplayLabel(tier, locale), iconKind: serviceTierIconKind(tier),
      description: serviceTierIconKind(tier) === "fast" ? en ? "1.5x speed, more usage" : "1.5 倍速度，用量更多"
        : serviceTierIconKind(tier) === "ultrafast" ? tier.description || (en ? "The fastest available responses for latency-sensitive work" : "为时延敏感型任务提供最快响应")
          : tier.description ?? defaultDescription }))];
};

export const setProjectedServiceTier = (conversationId: string | null | undefined, value: unknown): void => {
  const normalized = normalizeServiceTier(value);
  const key = String(conversationId || "").trim();
  if (key) {
    if (byConversation.get(key) === normalized) return;
    byConversation.set(key, normalized);
  } else {
    if (fallbackTier === normalized) return;
    fallbackTier = normalized;
  }
  notify();
};

export const clearProjectedServiceTier = (conversationId: string): void => {
  const key = conversationId.trim();
  requestSeqByOwner.delete(ownerSeqKey(key));
  if (byConversation.delete(key)) notify();
};

export const resetServiceTierStateForTests = (): void => {
  byConversation.clear();
  requestSeqByOwner.clear();
  fallbackTier = "";
  notify();
};

export const getServiceTier = (conversationId: string | null | undefined): ServiceTierValue => {
  const key = String(conversationId || "").trim();
  if (key) return byConversation.get(key) ?? "";
  return fallbackTier;
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

export const getComposerServiceTier = (conversationId: string | null | undefined, draftId?: string | null): ServiceTierValue =>
  draftId ? getDraftExtendedOptions(draftId)?.serviceTier
    ?? normalizeServiceTier(useAppStore.getState().conversationDrafts[draftId]?.modelProjection?.service_tier)
    : getServiceTier(conversationId);

export const useServiceTier = (conversationId: string | null | undefined, draftId?: string | null): ServiceTierValue => {
  // Draft projections refresh independently of explicit per-draft choices.
  const inherited = useAppStore(state => draftId ? state.conversationDrafts[draftId]?.modelProjection?.service_tier : undefined);
  const explicit = useSyncExternalStore(subscribe,
    () => draftId ? getDraftExtendedOptions(draftId)?.serviceTier : getServiceTier(conversationId), () => "");
  return explicit ?? normalizeServiceTier(inherited);
};

export const applyServiceTierSetting = async (
  nextTier: ServiceTierValue | null,
  conversationId?: string | null,
): Promise<{ ok: boolean; serviceTier: ServiceTierValue; message?: string }> => {
  const state = useAppStore.getState();
  const ownerId = String(conversationId ?? state.conversationId ?? "").trim();
  const normalizedNext = normalizeServiceTier(nextTier);
  const draftId = !ownerId ? state.activeConversationDraftId : null;
  if (draftId) {
    const draft = state.conversationDrafts[draftId];
    if (!draft || draft.materializing || draft.adopted || draft.conversationId) {
      return { ok: false, serviceTier: getDraftExtendedOptions(draftId)?.serviceTier ?? "" };
    }
    setDraftExtendedOptions(draftId, { serviceTier: normalizedNext });
    notify();
    return { ok: true, serviceTier: normalizedNext };
  }
  const requestedId = typeof nextTier === "string" ? nextTier.trim() : "";
  const wireTier = normalizedNext ? requestedId === "on" ? "fast" : requestedId : "default";
  const previous = getServiceTier(ownerId);
  const seqKey = ownerSeqKey(ownerId);
  const seq = bumpOwnerSeq(ownerId);
  const isLatestRequest = () => requestSeqByOwner.get(seqKey) === seq;
  setProjectedServiceTier(ownerId, normalizedNext);
  try {
    const activeTurnId = ownerId && state.isStreaming && state.conversationId === ownerId
      ? [...state.messages].reverse().find(message => message.role === "assistant" && message.turnId)?.turnId ?? ""
      : "";
    if (ownerId && activeTurnId) {
      const turnResult = await sendClientCommandAwaitResult({
        type: "turn.settings.update",
        conversation_id: ownerId,
        turn_id: activeTurnId,
        service_tier: wireTier,
      }, "turn.settings.update");
      const turnStatus = (turnResult.data as { status?: unknown } | undefined)?.status;
      if (commandResultSucceeded(turnResult) && (turnStatus === undefined || turnStatus === "applied")) {
        const applied = normalizeServiceTier(turnResult.data?.service_tier ?? normalizedNext);
        if (isLatestRequest()) setProjectedServiceTier(ownerId, applied);
        return { ok: true, serviceTier: isLatestRequest() ? applied : getServiceTier(ownerId) };
      }
    }
    const result = await sendClientCommandAwaitResult({
      type: "llm.config.set",
      ...(ownerId ? { conversation_id: ownerId } : {}),
      service_tier: wireTier,
    }, "llm.config.set");
    if (!commandResultSucceeded(result)) {
      if (isLatestRequest()) setProjectedServiceTier(ownerId, previous);
      return {
        ok: false,
        serviceTier: isLatestRequest() ? previous : getServiceTier(ownerId),
        message: result.message || "Failed to update service tier.",
      };
    }
    const applied = normalizeServiceTier(result.data?.service_tier ?? normalizedNext);
    if (isLatestRequest()) setProjectedServiceTier(ownerId, applied);
    return { ok: true, serviceTier: isLatestRequest() ? applied : getServiceTier(ownerId) };
  } catch (error) {
    if (isLatestRequest()) setProjectedServiceTier(ownerId, previous);
    return {
      ok: false,
      serviceTier: isLatestRequest() ? previous : getServiceTier(ownerId),
      message: error instanceof Error ? error.message : String(error),
    };
  }
};
