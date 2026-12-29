import { describe, expect, it } from "vitest";
import type { OfficialAgentModel } from "../protocol/official-agents";
import { antigravityTiers, pickerModels } from "./antigravity-models";

const neon = [
  { id: "alpha", name: "Gemini Neon (High)" },
  { id: "bravo", name: "Gemini Neon (XHigh)" },
  { id: "charlie", name: "Gemini Neon (Medium)" },
  { id: "delta", name: "Gemini Neon (Low)" },
];
const carbon = [
  { id: "echo", name: "Gemini Carbon (Medium)" },
  { id: "foxtrot", name: "Gemini Carbon (High)" },
  { id: "golf", name: "Gemini Carbon (Low)" },
];
const helium = [
  { id: "hotel", name: "Gemini Helium (High)" },
  { id: "india", name: "Gemini Helium (XHigh)" },
];
const models = [...neon, ...carbon, ...helium];
const connection = { provider: "antigravity", models };

describe("Antigravity Gemini model IDs as effort tiers", () => {
  it("keeps catalog and row order intact, but orders the slider from low to high", () => {
    const snapshot = structuredClone(models);
    const tiers = antigravityTiers(connection);
    expect(pickerModels(models, tiers)).toEqual([
      { name: "Gemini Neon", id: "alpha" }, { name: "Gemini Carbon", id: "echo" }, { name: "Gemini Helium", id: "hotel" },
    ]);
    expect(tiers.get("alpha")?.levels).toEqual(["low", "medium", "high", "xhigh"]);
    expect(tiers.get("echo")?.levels).toEqual(["low", "medium", "high"]);
    expect(tiers.get("india")?.levels).toEqual(["high", "xhigh"]);
    for (const model of models) {
      const row = tiers.get(model.id)!;
      expect(row.family.models.get(row.level)).toBe(model);
      expect(pickerModels(models, tiers, model.id).some(item => item.id === model.id)).toBe(true);
    }
    expect(models).toEqual(snapshot);
  });

  it("chooses the matching effort if present and the first actual ID when missing", () => {
    const tiers = antigravityTiers(connection);
    const ids = (selected: string) => pickerModels(models, tiers, selected).map(model => model.id);
    expect(ids("bravo")).toEqual(["bravo", "echo", "india"]);
    expect(ids("foxtrot")).toEqual(["alpha", "foxtrot", "hotel"]);
    expect(ids("golf")).toEqual(["delta", "golf", "hotel"]);
    expect(ids("missing")).toEqual(["alpha", "echo", "hotel"]);
  });

  it.each([
    { id: "base", name: "Gemini Neon" },
    { id: "other", name: "Gemini Neon (Auto)" },
    { id: "extra", name: "Gemini Neon (Low) Experimental" },
    { id: "collision", name: "Gemini Neon (HIGH)" },
    { id: "alpha", name: "Something else" },
    { id: "", name: "Gemini Neon (Low)" },
  ])("keeps ambiguous families separate with $name", extra => {
    const input = [...neon, ...helium, extra];
    const tiers = antigravityTiers({ ...connection, models: input });
    expect([...tiers.keys()]).toEqual(["hotel", "india"]);
    expect(pickerModels(input, tiers)).toEqual([...neon, { id: "hotel", name: "Gemini Helium" }, extra]);
  });

  it.each([
    { reasoning_efforts: ["low", "high"] },
    { default_reasoning_effort: "medium" },
    { parameters: [{ id: "thought_level", values: [] }] },
    { variants: [{ displayName: "Auto", params: [], isDefault: true }] },
  ] satisfies Partial<OfficialAgentModel>[])("prefers native capabilities present in either catalog (%o)", fields => {
    const native = [{ ...neon[0], ...fields }, ...neon.slice(1)];
    const account = { ...connection, models: neon };
    expect(antigravityTiers({ ...account, models: native }).size).toBe(0);
    expect(antigravityTiers(account, native).size).toBe(0);
  });

  it("does not combine providers, singletons, non-Gemini labels or inconsistent session snapshots", () => {
    expect(antigravityTiers({ ...connection, provider: "gemini" }).size).toBe(0);
    const input = [neon[0], ...helium.map(row => ({ ...row, name: row.name.replace("Gemini", "Other") }))];
    expect(pickerModels(input, antigravityTiers({ ...connection, models: input }))).toBe(input);
    expect(antigravityTiers(connection, []).size).toBe(0);
    expect(antigravityTiers(connection, models.slice(1)).has("bravo")).toBe(false);
    expect(antigravityTiers(connection, models, "alpha").has("delta")).toBe(false);
  });

  it("limits other families to visible IDs while preserving a hidden current tier", () => {
    const rows = (enabled: string[], selected?: string) =>
      pickerModels(models, antigravityTiers(connection, models, undefined, enabled), selected).map(model => model.id);
    expect(rows(["low", "medium"])).toEqual(["charlie", "echo"]);
    expect(rows(["low", "medium"], "alpha")).toEqual(["alpha", "echo"]);
    expect(rows(["low", "medium"], "delta")).toEqual(["delta", "golf"]);
    expect(rows(["low"], "india")).toEqual(["delta", "golf", "india"]);
    expect(rows(["xhigh"], "echo")).toEqual(["bravo", "echo", "india"]);
    expect(rows([])).toEqual([]);
    expect(rows([], "delta")).toEqual(["delta"]);
  });
});
