import type { Translate, TranslationKey } from "../i18n";

export const CANONICAL_REASONING_EFFORT_ORDER = [
  "none", "off", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent",
] as const;

const labels: Record<string, TranslationKey> = {
  none: "无", off: "无", minimal: "最低", low: "轻度", medium: "中", high: "高", xhigh: "极高",
};

export const normalizeReasoningEffortKey = (level: string): string =>
  String(level || "").trim().toLowerCase();

export const reasoningEffortEnabled = (enabled: readonly string[], level: string): boolean => {
  const key = normalizeReasoningEffortKey(level);
  if (!key) return false;
  if (enabled.includes(key)) return true;
  if (key === "none") return enabled.includes("off");
  if (key === "off") return enabled.includes("none");
  return false;
};

export const orderReasoningEfforts = (levels: Iterable<string>): string[] => {
  const supported = new Set(Array.from(levels, normalizeReasoningEffortKey).filter(Boolean));
  const ordered: string[] = [];
  for (const known of CANONICAL_REASONING_EFFORT_ORDER) {
    if (supported.has(known)) ordered.push(known);
  }
  for (const extra of supported) {
    if (!ordered.includes(extra)) ordered.push(extra);
  }
  return ordered;
};

export const reasoningEffortLabel = (level: string, tr: Translate): string => {
  const key = normalizeReasoningEffortKey(level);
  if (key === "persistent") return "Persistent";
  return key === "max" ? "Max" : key === "ultra" ? "Ultra" : labels[key] ? tr(labels[key]) : level;
};
