export const VOICE_LANGUAGE_CODES = [
  "auto",
  "en",
  "es",
  "pt",
  "fr",
  "de",
  "ja",
  "id",
  "ru",
  "it",
  "tr",
  "ar",
  "hi",
  "ko",
  "nl",
  "pl",
  "vi",
  "uk",
  "sv",
  "da",
  "nb",
  "no",
  "th",
  "ro",
  "ms",
  "bn",
  "mr",
  "ta",
  "te",
  "gu",
  "ur",
  "ml",
  "kn",
  "sw",
  "zh",
  "af",
  "hy",
  "az",
  "be",
  "bs",
  "bg",
  "ca",
  "hr",
  "cs",
  "et",
  "fi",
  "gl",
  "ka",
  "el",
  "he",
  "hu",
  "is",
  "kk",
  "lv",
  "lt",
  "mk",
  "mi",
  "ne",
  "fa",
  "sr",
  "sk",
  "sl",
  "tl",
  "cy",
  "amh",
  "mya",
  "yue",
  "fil",
  "gle",
  "mon",
  "som",
  "zh-cn",
  "zh-tw",
  "zh-hk",
] as const;

export type VoiceLanguageCode = typeof VOICE_LANGUAGE_CODES[number];

export interface VoiceLanguageOption {
  code: string;
  label: string;
  searchLabels: string[];
}

const SPECIAL_LABELS: Record<string, { zh: string; en: string }> = {
  auto: { zh: "自动检测", en: "Auto-detect" },
  yue: { zh: "粤语", en: "Cantonese" },
  zh: { zh: "中文", en: "Chinese" },
  "zh-cn": { zh: "中文（简体）", en: "Chinese (Simplified)" },
  "zh-hk": { zh: "中文（香港）", en: "Chinese (Hong Kong)" },
  "zh-tw": { zh: "中文（繁体）", en: "Chinese (Traditional)" },
};

const DISPLAY_TAG_ALIASES: Record<string, string> = {
  amh: "am",
  mya: "my",
  gle: "ga",
  mon: "mn",
  som: "so",
  "zh-cn": "zh-Hans",
  "zh-tw": "zh-Hant",
  "zh-hk": "zh-Hant-HK",
};

const normalizeSearch = (text: string): string =>
  text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

export function normalizeVoiceLanguageSelection(value: string | null | undefined): string {
  const trimmed = String(value || "").trim().toLowerCase();
  return !trimmed || trimmed === "auto" ? "auto" : trimmed;
}

export function voiceLanguageToPreferenceValue(selection: string): string {
  const normalized = normalizeVoiceLanguageSelection(selection);
  return normalized === "auto" ? "" : normalized;
}

function safeDisplayName(displayNames: Intl.DisplayNames | null, code: string): string | null {
  if (!displayNames) return null;
  const tag = DISPLAY_TAG_ALIASES[code] ?? code;
  try {
    const resolved = displayNames.of(tag);
    return resolved && resolved.trim() ? resolved.trim() : null;
  } catch {
    return null;
  }
}

export function buildVoiceLanguageOptions(locale: string): VoiceLanguageOption[] {
  const isEnglish = locale === "en-US";
  let localizedNames: Intl.DisplayNames | null = null;
  let englishNames: Intl.DisplayNames | null = null;
  try {
    localizedNames = new Intl.DisplayNames([locale], { type: "language", languageDisplay: "standard" });
  } catch {
    localizedNames = null;
  }
  try {
    englishNames = new Intl.DisplayNames(["en-US"], { type: "language", languageDisplay: "standard" });
  } catch {
    englishNames = null;
  }

  const autoEntry: VoiceLanguageOption = {
    code: "auto",
    label: isEnglish ? SPECIAL_LABELS.auto.en : SPECIAL_LABELS.auto.zh,
    searchLabels: [SPECIAL_LABELS.auto.zh, SPECIAL_LABELS.auto.en, "自动识别", "auto"],
  };

  const seenLabels = new Set<string>([autoEntry.label.toLocaleLowerCase(locale)]);
  const entries: VoiceLanguageOption[] = [];

  for (const code of VOICE_LANGUAGE_CODES) {
    if (code === "auto") continue;
    const special = SPECIAL_LABELS[code];
    const localized = special
      ? (isEnglish ? special.en : special.zh)
      : (safeDisplayName(localizedNames, code) ?? safeDisplayName(englishNames, code) ?? code);
    const dedupKey = localized.toLocaleLowerCase(locale);
    if (seenLabels.has(dedupKey)) continue;
    seenLabels.add(dedupKey);
    const english = special ? special.en : (safeDisplayName(englishNames, code) ?? localized);
    const chinese = special ? special.zh : localized;
    entries.push({
      code,
      label: localized,
      searchLabels: Array.from(new Set([localized, english, chinese, code])),
    });
  }

  const collator = new Intl.Collator(locale, { sensitivity: "base" });
  entries.sort((left, right) => collator.compare(left.label, right.label));
  return [autoEntry, ...entries];
}

export function createVoiceLanguageMatcher(options: readonly VoiceLanguageOption[]) {
  const byCode = new Map(options.map((option) => [option.code, option]));
  return (value: string, query: string): boolean => {
    const normalizedQuery = normalizeSearch(query).trim();
    if (!normalizedQuery) return true;
    const option = byCode.get(value);
    if (!option) return normalizeSearch(value).includes(normalizedQuery);
    return option.searchLabels.some((label) => normalizeSearch(label).includes(normalizedQuery));
  };
}
