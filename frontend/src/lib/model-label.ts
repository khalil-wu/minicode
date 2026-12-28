export type FormatModelLabelOptions = {
  stripGptPrefix?: boolean;
};

// Matches Codex desktop O5Ra.K: preserve the "GPT-" prefix for full labels
// (e.g. Subagents detail header -> "GPT-6.1 Sol") while allowing compact
// selectors to strip it via stripGptPrefix (default true for existing callers).
export const formatModelLabel = (
  model: string | null | undefined,
  fallback = "--",
  options: FormatModelLabelOptions = {},
): string => {
  const { stripGptPrefix = true } = options;
  const raw = String(model || "").trim();
  if (!raw) return fallback;
  const value = /^gpt_/iu.test(raw) ? raw.replace(/_/g, "-") : raw;
  if (!value.trimStart().toLowerCase().startsWith("gpt")) return value;

  const joiner = /^gpt-\d/iu.test(value.trimStart()) ? " " : "-";
  const formatted = value
    .split(/(\s+)/)
    .map((segment) => {
      if (!segment || /^\s+$/.test(segment)) return segment;
      return segment
        .split("-")
        .map((part, index) => {
          const lower = part.toLowerCase();
          if (lower === "gpt") return "GPT";
          if (lower === "oai") return "OAI";
          if (index > 0 && part.length > 0) return `${part[0].toUpperCase()}${part.slice(1)}`;
          return part;
        })
        .join(joiner);
    })
    .join("")
    .replace(/^GPT (?=\d)/u, "GPT-");

  return stripGptPrefix ? formatted.replace(/^GPT-/iu, "") : formatted;
};

export const resolveModelDisplayLabel = (
  modelId: string | null | undefined,
  catalogLabels?: Readonly<Record<string, string>> | null,
  fallback = "--",
  options: FormatModelLabelOptions = {},
): string => {
  const key = String(modelId || "").trim();
  if (!key) return fallback;
  const catalogName = catalogLabels?.[key]?.trim();
  if (catalogName) {
    return formatModelLabel(catalogName, fallback, options);
  }
  return formatModelLabel(key, fallback, options);
};
