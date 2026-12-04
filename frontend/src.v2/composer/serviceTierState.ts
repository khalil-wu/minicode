import { useSyncExternalStore } from "react";
import { commandResultSucceeded, sendClientCommandAwaitResult } from "../protocol/ws-outbox";
import { useAppStore } from "../stores";

export type ServiceTierValue = "" | "fast" | "flex";

const VALID_TIERS = new Set<string>(["", "fast", "flex"]);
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
  const raw = String(value ?? "").trim().toLowerCase();
  if (!raw || raw === "default" || raw === "off" || raw === "standard") return "";
  // Codex maps ServiceTier::Fast -> OpenAI wire value "priority"; normalize back to "fast".
  if (raw === "on" || raw === "priority") return "fast";
  return VALID_TIERS.has(raw) ? (raw as ServiceTierValue) : "";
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

export const useServiceTier = (conversationId: string | null | undefined): ServiceTierValue =>
  useSyncExternalStore(subscribe, () => getServiceTier(conversationId), () => "");

export const applyServiceTierSetting = async (
  nextTier: ServiceTierValue,
  conversationId?: string | null,
): Promise<{ ok: boolean; serviceTier: ServiceTierValue; message?: string }> => {
  const state = useAppStore.getState();
  const ownerId = String(conversationId ?? state.conversationId ?? "").trim();
  const normalizedNext = normalizeServiceTier(nextTier);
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
        service_tier: normalizedNext || "default",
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
      service_tier: normalizedNext || "default",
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
