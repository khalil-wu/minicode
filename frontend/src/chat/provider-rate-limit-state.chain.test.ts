// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { useAppStore } from "../stores";
import { handleRuntimeEvent } from "./runtime-events";
import { forgetProviderRateLimits, readProviderRateLimits } from "./provider-rate-limit-state";
import type { ProviderRateLimitSnapshot, ServerEvent, TokenCountEvent, TokenUsageInfoPayload } from "../protocol/events";

const snapshot = (limit_id = "codex"): ProviderRateLimitSnapshot => ({
  limit_id, limit_name: null, normal_model_slug: null, primary: null, secondary: null,
  credits: null, individual_limit: null, spend_control_reached: null, plan_type: null, rate_limit_reached_type: null,
});
const tokenInfo = (model_context_window: number | null): TokenUsageInfoPayload => ({
  total_token_usage: { input_tokens: 5000, cached_input_tokens: 10, cache_write_input_tokens: 20,
    output_tokens: 50, reasoning_output_tokens: 30, total_tokens: 5050 },
  last_token_usage: { input_tokens: 100, cached_input_tokens: 10, cache_write_input_tokens: 20,
    output_tokens: 23, reasoning_output_tokens: 3, total_tokens: 123 },
  last_usage_includes_reasoning: true, model_context_window,
});

describe("source provider rate-limit event owner", () => {
  it("consumes background counts without replacing foreground context or drafts", () => {
    const rates = { limit_id: "codex", primary: { used_percent: 12.5, window_minutes: 60, resets_at: null }, credits: null };
    useAppStore.setState({ conversationId: "rate-front", contextUsage: { used: 30, limit: 1000 }, draft: "KEEP UNSAVED" });
    expect(handleRuntimeEvent({ type: "token_count", conversation_id: "rate-back", info: {
      last_token_usage: { total_tokens: 123 }, model_context_window: 2000 }, rate_limits: rates } as unknown as ServerEvent)).toBe(true);
    expect(readProviderRateLimits("rate-back")).toEqual(rates);
    expect(readProviderRateLimits("rate-front")).toBeNull();
    expect(useAppStore.getState()).toMatchObject({ contextUsage: { used: 30, limit: 1000 }, draft: "KEEP UNSAVED" });
    rates.primary.used_percent = 99;
    expect(readProviderRateLimits("rate-back")?.primary?.used_percent).toBe(12.5);
    forgetProviderRateLimits("rate-back");
  });

  it("updates foreground context from a native TokenCount and retains compaction state", () => {
    useAppStore.setState({ conversationId: "rate-current", contextUsage: { used: 30, limit: 1000,
      compactSummary: "retained", compactedAt: 42 }, draft: "KEEP CURRENT" });
    handleRuntimeEvent({ type: "token_count", conversation_id: "rate-current", info: {
      last_token_usage: { total_tokens: 123 }, model_context_window: 2000 },
      rate_limits: { limit_id: "codex_other", primary: null, credits: { has_credits: true, unlimited: false, balance: "2.5" } } } as unknown as ServerEvent);
    expect(useAppStore.getState()).toMatchObject({ contextUsage: { used: 123, limit: 2000, compactSummary: "retained", compactedAt: 42 }, draft: "KEEP CURRENT" });
    expect(readProviderRateLimits("rate-current")?.limit_id).toBe("codex_other");
    forgetProviderRateLimits("rate-current");
  });

  it("keeps ordinary context_usage compatible and consumes its merged provider snapshot", () => {
    useAppStore.setState({ conversationId: "rate-compatible", contextUsage: { used: 30, limit: 1000 } });
    handleRuntimeEvent({ type: "context_usage", conversation_id: "rate-compatible", used: 45, limit: 1500,
      rate_limits: { limit_id: "codex", primary: null, secondary: null } } as unknown as ServerEvent);
    expect(useAppStore.getState().contextUsage).toMatchObject({ used: 45, limit: 1500 });
    expect(readProviderRateLimits("rate-compatible")?.limit_id).toBe("codex");
    forgetProviderRateLimits("rate-compatible");
  });

  it("accepts Completed without usage and updates only that owner's rate snapshot", () => {
    useAppStore.setState({ conversationId: "rate-without-usage", contextUsage: { used: 30, limit: 1000 }, draft: "KEEP NO USAGE" });
    const event: TokenCountEvent = { type: "token_count", conversation_id: "rate-without-usage", info: null, rate_limits: snapshot() };
    expect(handleRuntimeEvent(event)).toBe(true);
    expect(readProviderRateLimits(event.conversation_id)).toEqual(event.rate_limits);
    expect(useAppStore.getState()).toMatchObject({ contextUsage: { used: 30, limit: 1000 }, draft: "KEEP NO USAGE" });
    forgetProviderRateLimits(event.conversation_id);
  });

  it("retains known foreground context when TokenCount has no model window", () => {
    useAppStore.setState({ conversationId: "rate-without-window", contextUsage: { used: 30, limit: 1000,
      compactedAt: 42, compactSummary: "KEEP SUMMARY" }, draft: "KEEP NO WINDOW" });
    const event: TokenCountEvent = { type: "token_count", conversation_id: "rate-without-window", info: tokenInfo(null), rate_limits: snapshot() };
    handleRuntimeEvent(event);
    expect(useAppStore.getState()).toMatchObject({ contextUsage: { used: 30, limit: 1000,
      compactedAt: 42, compactSummary: "KEEP SUMMARY" }, draft: "KEEP NO WINDOW" });
    forgetProviderRateLimits(event.conversation_id);
  });

  it("uses the last sample for context and retains an earlier rate snapshot on a count-only update", () => {
    const owner = "rate-count-only";
    useAppStore.setState({ conversationId: owner, contextUsage: { used: 30, limit: 1000, compactedAt: 42 }, draft: "KEEP COUNT ONLY" });
    const rates = snapshot();
    handleRuntimeEvent({ type: "token_count", conversation_id: owner, info: null, rate_limits: rates } satisfies TokenCountEvent);
    handleRuntimeEvent({ type: "token_count", conversation_id: owner, info: tokenInfo(2000), rate_limits: null } satisfies TokenCountEvent);
    expect(useAppStore.getState()).toMatchObject({ contextUsage: { used: 123, limit: 2000, compactedAt: 42 }, draft: "KEEP COUNT ONLY" });
    expect(readProviderRateLimits(owner)).toEqual(rates);
    forgetProviderRateLimits(owner);
  });
});
