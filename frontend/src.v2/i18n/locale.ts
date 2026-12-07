import sourceLocales from "./source-locales.json";

export type Locale = string;
export type LocaleOverride = string | null;
export type LocaleCatalogEntry = (typeof sourceLocales)[number];

const entries = sourceLocales.map(entry => ({ ...entry, normalized: normalizeLocale(entry.locale)!, language: entry.locale.split("-")[0] }));
const displayTags: Record<string, string> = {
  "es-419": "es-419", "es-ES": "es-ES", "fr-CA": "fr-CA", "fr-FR": "fr-FR",
  "pt-BR": "pt-BR", "pt-PT": "pt-PT", "zh-CN": "zh-Hans", "zh-HK": "zh-Hant-HK", "zh-TW": "zh-Hant-TW",
};
const nativeNames: Record<string, string> = {
  "ms-MY": "Bahasa Melayu", "zh-CN": "简体中文", "zh-HK": "繁體中文（香港）", "zh-TW": "繁體中文（台灣）",
};

export function normalizeLocale(locale: string | null | undefined): string | null {
  if (!locale) return null;
  const value = locale.trim();
  return value ? value.replace(/_/g, "-").toLowerCase() : null;
}

export function isEnglishLocale(locale: string | null | undefined): boolean {
  const value = normalizeLocale(locale);
  return value !== null && (value === "en" || value.startsWith("en-"));
}

export function localesEqual(left: string | null | undefined, right: string | null | undefined): boolean {
  return isEnglishLocale(left) ? isEnglishLocale(right) : normalizeLocale(left) === normalizeLocale(right);
}

export function localeFallbacks(locale: string): string[] {
  const [language, script, region] = locale.toLowerCase().split("-");
  if (language === "zh" && script === "hant") return region === "hk" ? ["zh-HK", "zh-TW"] : ["zh-TW", "zh-HK"];
  const fallback: Record<string, string> = { es: "es-419", fr: "fr-FR", pt: "pt-BR", zh: "zh-CN" };
  return fallback[language] ? [fallback[language]] : [];
}

export function getLocaleCatalogs(): readonly LocaleCatalogEntry[] {
  return [...entries];
}

export function findLocaleCatalog(locale: string | null | undefined): LocaleCatalogEntry | undefined {
  const normalized = normalizeLocale(locale);
  if (!normalized) return undefined;
  const exact = entries.find(entry => entry.normalized === normalized);
  if (exact) return exact;
  const [language, regionPart] = normalized.split("-");
  const candidates = entries.filter(entry => entry.language === language);
  if (!candidates.length) return undefined;
  const region = regionPart ?? new Intl.Locale(language).maximize().region;
  for (const candidate of [`${language}-${region}`, ...localeFallbacks(normalized)]) {
    const match = candidates.find(entry => entry.normalized === candidate.toLowerCase());
    if (match) return match;
  }
  return candidates[0];
}

export function canonicalLocale(locale: string): string {
  try { return Intl.getCanonicalLocales(locale)[0] ?? locale; }
  catch { return locale; }
}

export function resolveLocaleSelection(override: LocaleOverride, detectedLocale: string): { locale: Locale; catalogEntry?: LocaleCatalogEntry } {
  const preferred = override || detectedLocale;
  const normalized = canonicalLocale(normalizeLocale(preferred) ?? "en-US");
  let catalogEntry: LocaleCatalogEntry | undefined;
  try { catalogEntry = isEnglishLocale(override) ? undefined : findLocaleCatalog(preferred); }
  catch { catalogEntry = undefined; }
  return { locale: canonicalLocale(catalogEntry?.locale ?? normalized), catalogEntry };
}

export function resolveLocale(override: LocaleOverride, detectedLocale: string): Locale {
  return resolveLocaleSelection(override, detectedLocale).locale;
}

export function localeDisplayName(locale: string, displayLocale: string): string {
  try {
    const names = new Intl.DisplayNames([displayLocale], { type: "language", languageDisplay: "standard" });
    return (locale === displayLocale ? nativeNames[locale] : undefined)
      ?? names.of(displayTags[locale] ?? locale.split("-")[0]) ?? locale;
  } catch { return locale; }
}

export function localeDirection(locale: string): "rtl" | "ltr" {
  const value = new Intl.Locale(locale) as Intl.Locale & { getTextInfo?: () => { direction: string }; textInfo?: { direction: string } };
  return (value.getTextInfo?.().direction ?? value.textInfo?.direction) === "rtl" ? "rtl" : "ltr";
}

export function getLanguageChoices(displayLocale: string) {
  return ["en-US", ...entries.map(entry => entry.locale)].map(locale => ({
    locale, label: localeDisplayName(locale, locale), englishLabel: localeDisplayName(locale, "en-US"), localizedLabel: localeDisplayName(locale, displayLocale),
  })).sort((left, right) => left.label.localeCompare(right.label));
}

export function languageMatches(choice: ReturnType<typeof getLanguageChoices>[number], query: string): boolean {
  const normalize = (value: string) => value.normalize("NFD").replace(/\p{M}/gu, "").trim().toLowerCase();
  const normalized = normalize(query);
  return !normalized || [choice.label, choice.localizedLabel, choice.englishLabel].some(label => normalize(label).includes(normalized));
}
