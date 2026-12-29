import { orderReasoningEfforts, reasoningEffortEnabled } from "../lib/reasoning-effort-label";
import type { OfficialAgentConnection, OfficialAgentModel } from "../protocol/official-agents";
import type { EffortLevel } from "../stores/types";

type Family = {
  name: string;
  firstId: string;
  models: Map<EffortLevel, OfficialAgentModel>;
};
type Tier = {
  level: EffortLevel;
  family: Family;
  levels: EffortLevel[];
  visible: ReadonlyMap<EffortLevel, OfficialAgentModel>;
};
export type AntigravityTiers = ReadonlyMap<string, Tier>;

// Some Antigravity ACP catalogs encode effort in the model ID instead of
// exposing thought_level. Only the display name has a known suffix. IDs are opaque.
function catalog(models: readonly OfficialAgentModel[], nativeModel?: string) {
  const families = new Map<string, Family | null>();
  const counts = new Map<string, number>();
  for (const { id } of models) counts.set(id, (counts.get(id) ?? 0) + 1);
  for (const model of models) {
    const label = model.name?.trim();
    const name = label?.split("(", 1)[0].trim();
    if (!/^Gemini\s+\S/i.test(name)) continue;
    const key = name.toLowerCase();
    const level = /^\s+\((low|medium|high|xhigh)\)$/i.exec(label.slice(name.length))?.[1].toLowerCase();
    const group = families.get(key);
    // Keep the whole family verbatim if there is a base model, an unknown
    // suffix, an ambiguous ID/tier or an independent native parameter.
    if (!level || !model.id?.trim() || counts.get(model.id) !== 1 || group?.models.has(level)
      || model.id === nativeModel || model.reasoning_efforts?.length || model.default_reasoning_effort
      || model.parameters?.length || model.variants?.length) {
      families.set(key, null);
    } else if (group !== null) {
      const family = group ?? { name, firstId: model.id, models: new Map<EffortLevel, OfficialAgentModel>() };
      family.models.set(level, model);
      families.set(key, family);
    }
  }
  return families;
}

export function antigravityTiers(
  connection: Pick<OfficialAgentConnection, "provider" | "models">,
  boundModels?: readonly OfficialAgentModel[],
  nativeModel?: string,
  enabled?: readonly string[],
): AntigravityTiers {
  const index = new Map<string, Tier>();
  if (connection.provider !== "antigravity") return index;
  const bound = boundModels && boundModels !== connection.models ? catalog(boundModels, nativeModel) : null;
  for (const [key, family] of catalog(connection.models, nativeModel)) {
    if (!family || family.models.size < 2) continue;
    // A conversation can expose newer capabilities than the account list.
    const current = bound?.get(key);
    if (bound && (!current || current.models.size !== family.models.size
      || Array.from(family.models).some(([level, model]) => current.models.get(level)?.id !== model.id))) continue;
    const levels = orderReasoningEfforts(family.models.keys());
    // As in 49173 Rj2o.t, an explicit [] hides every optional level. Never
    // fall back to the unfiltered catalog when only one tier remains.
    const visible = enabled === undefined ? family.models
      : new Map([...family.models].filter(([level]) => reasoningEffortEnabled(enabled, level)));
    for (const [level, model] of family.models) index.set(model.id, { level, family, levels, visible });
  }
  return index;
}

export function pickerModels(models: OfficialAgentModel[], tiers?: AntigravityTiers, selectedId?: string) {
  if (!tiers?.size) return models;
  const selected = selectedId ? tiers.get(selectedId) : undefined;
  return models.flatMap(model => {
    const tier = tiers.get(model.id);
    if (!tier) return [model];
    if (tier.family.firstId !== model.id) return [];
    // A hidden current ID stays selected only in its own family. Other rows
    // prefer a matching visible tier, then ACP's first visible entry.
    const target = selected?.family === tier.family
      ? tier.family.models.get(selected.level)
      : (selected && tier.visible.get(selected.level)) ?? tier.visible.values().next().value;
    return target ? [{ ...target, name: tier.family.name }] : [];
  });
}
