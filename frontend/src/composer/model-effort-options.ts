import type { Translate, TranslationKey } from "../i18n";
import type { EffortLevel } from "../stores/types";
import type { EffortOption } from "./ModelPickerMenu";
import { reasoningEffortLabel } from "../lib/reasoning-effort-label";

const KNOWN_EFFORT_DESCRIPTIONS: Record<string, TranslationKey> = {
  none: "关闭模型推理", off: "关闭模型推理", minimal: "最低推理强度", low: "低推理强度", medium: "中等推理强度",
  high: "高推理强度", xhigh: "极高推理强度", max: "最大推理强度", ultra: "Ultra 推理强度", persistent: "持久推理强度",
};

export const effortOption = (level: EffortLevel, tr: Translate): EffortOption => {
  const normalized = String(level || "").trim().toLowerCase() as EffortLevel;
  const known = KNOWN_EFFORT_DESCRIPTIONS[normalized];
  if (known) return { id: normalized, label: reasoningEffortLabel(normalized, tr), description: tr(known) };
  return {
    id: normalized,
    label: normalized,
    description: tr("Provider 声明的推理强度：{effort}", { effort: normalized }),
  };
};
