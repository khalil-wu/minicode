import { describe, expect, it } from "vitest";
import { modelSelectionPatch, runtimeModelSelectionPatch } from "./model-selection";

describe("resolved model selection projection", () => {
  it("replaces a retained high selection with explicit off without reading raw or wire values", () => {
    const state = { effortLevel: "high" };
    const restored = { ...state, ...modelSelectionPatch({
      model: "declared-model", configured_reasoning_effort: "high",
      effective_reasoning_effort: "off", wire_reasoning_effort: "",
    }) };
    expect(restored.effortLevel).toBe("off");
  });

  it("restores explicit off from the owning conversation snapshot", () => {
    const restored = runtimeModelSelectionPatch({
      active_conversation_id: "owner", workspace_root: "/workspace",
      provider_capabilities: {
        model: "declared-model", effective_reasoning_effort: "off",
        configured_reasoning_effort: "off", wire_reasoning_effort: "",
      },
    }, {
      conversationId: "owner", workingDirectory: "/workspace", runtimeCapabilities: {},
    });
    expect(restored.effortLevel).toBe("off");
    expect(restored.runtimeCapabilities?.provider_capabilities?.wire_reasoning_effort).toBe("");
  });

  it("keeps an unvalidated raw effort out of the selected state", () => {
    const patch = modelSelectionPatch({
      configured_reasoning_effort: "none", effective_reasoning_effort: "",
      wire_reasoning_effort: "",
    });
    expect(patch).not.toHaveProperty("effortLevel");
  });

  it("retains the real catalog ids, descriptions and defaults in the owning model projection", () => {
    const catalog = [{ id: "priority", name: "Fast", description: "Catalog fast" },
      { id: "tenant-speed", name: "Accelerated", description: "Tenant catalog" }, { id: "ultrafast" }];
    const provider = { model: "catalog-model", available_model_options: [{ model: "catalog-model",
      reasoning_effort_levels: ["low", "high"], default_reasoning_effort: "low",
      service_tiers: catalog, default_service_tier: "tenant-speed" }] };
    const direct = modelSelectionPatch(provider);
    expect(direct.availableModelOptions).toEqual([{ model: "catalog-model",
      reasoningEffortLevels: ["low", "high"], defaultReasoningEffort: "low",
      serviceTiers: catalog, defaultServiceTier: "tenant-speed" }]);
    const runtime = runtimeModelSelectionPatch({ active_conversation_id: "owner", workspace_root: "/workspace",
      provider_capabilities: provider }, { conversationId: "owner", workingDirectory: "/workspace", runtimeCapabilities: {} });
    expect(runtime.availableModelOptions).toEqual(direct.availableModelOptions);
    expect(runtimeModelSelectionPatch({ active_conversation_id: "other", workspace_root: "/workspace",
      provider_capabilities: provider }, { conversationId: "owner", workingDirectory: "/workspace", runtimeCapabilities: {} })).toEqual({});
    expect(modelSelectionPatch({ available_model_options: [{ model: "no-catalog",
      reasoning_effort_levels: [], default_reasoning_effort: "off" }] }).availableModelOptions?.[0]).not.toHaveProperty("serviceTiers");
  });
});
