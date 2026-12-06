import { createContext, useContext, useLayoutEffect, useMemo, useSyncExternalStore, type ReactNode } from "react";
import { useDesktopPreferences } from "../hooks/useDesktopPreferences";
import coreEn from "./en.json";
import coreZh from "./zh-CN.json";
import desktopEn from "./desktop.en.json";
import desktopZh from "./desktop.zh-CN.json";
import processEn from "./process.en.json";
import processZh from "./process.zh-CN.json";
import guardianEn from "./guardian.en.json";
import guardianZh from "./guardian.zh-CN.json";
import rootEn from "./root.en.json";
import rootZh from "./root.zh-CN.json";
import connectionsEn from "./connections.en.json";
import connectionsZh from "./connections.zh-CN.json";
import appearanceEn from "./appearance.en.json";
import appearanceZh from "./appearance.zh-CN.json";
import gitEn from "./git.en.json";
import gitZh from "./git.zh-CN.json";
import navigationEn from "./navigation.en.json";
import navigationZh from "./navigation.zh-CN.json";
import projectsEn from "./projects.en.json";
import projectsZh from "./projects.zh-CN.json";
import goalsEn from "./goals.en.json";
import goalsZh from "./goals.zh-CN.json";
import localEnvironmentsEn from "./local-environments.en.json";
import localEnvironmentsZh from "./local-environments.zh-CN.json";
import petsEn from "./pets.en.json";
import petsZh from "./pets.zh-CN.json";
import pluginMarketplacesEn from "./plugin-marketplaces.en.json";
import pluginMarketplacesZh from "./plugin-marketplaces.zh-CN.json";
import generalExtraEn from "./general-extra.en.json";
import generalExtraZh from "./general-extra.zh-CN.json";
import appearanceSourceEn from "./appearance-source.en.json";
import appearanceSourceZh from "./appearance-source.zh-CN.json";
import voiceEn from "./voice.en.json";
import voiceZh from "./voice.zh-CN.json";
import computerUseEn from "./computer-use.en.json";
import computerUseZh from "./computer-use.zh-CN.json";
import configurationEn from "./configuration.en.json";
import configurationZh from "./configuration.zh-CN.json";
import automationsEn from "./automations.en.json";
import automationsZh from "./automations.zh-CN.json";
import filesEn from "./files.en.json";
import filesZh from "./files.zh-CN.json";
import alignmentEn from "./alignment.en.json";
import alignmentZh from "./alignment.zh-CN.json";
import personalizationEn from "./personalization.en.json";
import personalizationZh from "./personalization.zh-CN.json";
import appshotsEn from "./appshots.en.json";
import appshotsZh from "./appshots.zh-CN.json";
import browserUseEn from "./browser-use.en.json";
import browserUseZh from "./browser-use.zh-CN.json";
import shortcutsEn from "./shortcuts.en.json";
import shortcutsZh from "./shortcuts.zh-CN.json";
import { resolveLocale, type Locale } from "./locale";

export interface I18nCatalogModule {
  readonly name: string;
  readonly enFile: string;
  readonly zhFile: string;
  readonly en: Readonly<Record<string, string>>;
  readonly zh: Readonly<Record<string, string>>;
}

export const I18N_CATALOG_MODULES: readonly I18nCatalogModule[] = [
  { name: "core", enFile: "en.json", zhFile: "zh-CN.json", en: coreEn, zh: coreZh },
  { name: "desktop", enFile: "desktop.en.json", zhFile: "desktop.zh-CN.json", en: desktopEn, zh: desktopZh },
  { name: "process", enFile: "process.en.json", zhFile: "process.zh-CN.json", en: processEn, zh: processZh },
  { name: "root", enFile: "root.en.json", zhFile: "root.zh-CN.json", en: rootEn, zh: rootZh },
  { name: "guardian", enFile: "guardian.en.json", zhFile: "guardian.zh-CN.json", en: guardianEn, zh: guardianZh },
  { name: "connections", enFile: "connections.en.json", zhFile: "connections.zh-CN.json", en: connectionsEn, zh: connectionsZh },
  { name: "appearance", enFile: "appearance.en.json", zhFile: "appearance.zh-CN.json", en: appearanceEn, zh: appearanceZh },
  { name: "git", enFile: "git.en.json", zhFile: "git.zh-CN.json", en: gitEn, zh: gitZh },
  { name: "navigation", enFile: "navigation.en.json", zhFile: "navigation.zh-CN.json", en: navigationEn, zh: navigationZh },
  { name: "projects", enFile: "projects.en.json", zhFile: "projects.zh-CN.json", en: projectsEn, zh: projectsZh },
  { name: "goals", enFile: "goals.en.json", zhFile: "goals.zh-CN.json", en: goalsEn, zh: goalsZh },
  { name: "local-environments", enFile: "local-environments.en.json", zhFile: "local-environments.zh-CN.json", en: localEnvironmentsEn, zh: localEnvironmentsZh },
  { name: "pets", enFile: "pets.en.json", zhFile: "pets.zh-CN.json", en: petsEn, zh: petsZh },
  { name: "plugin-marketplaces", enFile: "plugin-marketplaces.en.json", zhFile: "plugin-marketplaces.zh-CN.json", en: pluginMarketplacesEn, zh: pluginMarketplacesZh },
  { name: "general-extra", enFile: "general-extra.en.json", zhFile: "general-extra.zh-CN.json", en: generalExtraEn, zh: generalExtraZh },
  { name: "appearance-source", enFile: "appearance-source.en.json", zhFile: "appearance-source.zh-CN.json", en: appearanceSourceEn, zh: appearanceSourceZh },
  { name: "voice", enFile: "voice.en.json", zhFile: "voice.zh-CN.json", en: voiceEn, zh: voiceZh },
  { name: "computer-use", enFile: "computer-use.en.json", zhFile: "computer-use.zh-CN.json", en: computerUseEn, zh: computerUseZh },
  { name: "configuration", enFile: "configuration.en.json", zhFile: "configuration.zh-CN.json", en: configurationEn, zh: configurationZh },
  { name: "automations", enFile: "automations.en.json", zhFile: "automations.zh-CN.json", en: automationsEn, zh: automationsZh },
  { name: "files", enFile: "files.en.json", zhFile: "files.zh-CN.json", en: filesEn, zh: filesZh },
  { name: "alignment", enFile: "alignment.en.json", zhFile: "alignment.zh-CN.json", en: alignmentEn, zh: alignmentZh },
  { name: "personalization", enFile: "personalization.en.json", zhFile: "personalization.zh-CN.json", en: personalizationEn, zh: personalizationZh },
  { name: "appshots", enFile: "appshots.en.json", zhFile: "appshots.zh-CN.json", en: appshotsEn, zh: appshotsZh },
  { name: "browser-use", enFile: "browser-use.en.json", zhFile: "browser-use.zh-CN.json", en: browserUseEn, zh: browserUseZh },
  { name: "shortcuts", enFile: "shortcuts.en.json", zhFile: "shortcuts.zh-CN.json", en: shortcutsEn, zh: shortcutsZh },
] as const;

export interface CatalogKeyCollision {
  readonly locale: Locale;
  readonly key: string;
  readonly firstModule: string;
  readonly firstValue: string;
  readonly duplicateModule: string;
  readonly duplicateValue: string;
}

export function findCatalogKeyCollisions(modules: readonly I18nCatalogModule[] = I18N_CATALOG_MODULES): CatalogKeyCollision[] {
  const collisions: CatalogKeyCollision[] = [];
  for (const [locale, field] of [["en-US", "en"], ["zh-CN", "zh"]] as const) {
    const seen = new Map<string, { moduleName: string; value: string }>();
    for (const mod of modules) {
      for (const [key, value] of Object.entries(mod[field])) {
        const previous = seen.get(key);
        if (previous) {
          collisions.push({
            locale,
            key,
            firstModule: previous.moduleName,
            firstValue: previous.value,
            duplicateModule: mod.name,
            duplicateValue: value,
          });
        } else {
          seen.set(key, { moduleName: mod.name, value });
        }
      }
    }
  }
  return collisions;
}

const en = { ...coreEn, ...desktopEn, ...processEn, ...rootEn, ...guardianEn, ...connectionsEn, ...appearanceEn, ...gitEn, ...navigationEn, ...projectsEn, ...goalsEn, ...localEnvironmentsEn, ...petsEn, ...pluginMarketplacesEn, ...generalExtraEn, ...appearanceSourceEn, ...voiceEn, ...computerUseEn, ...configurationEn, ...automationsEn, ...filesEn, ...alignmentEn, ...personalizationEn, ...appshotsEn, ...browserUseEn, ...shortcutsEn };
const zh = { ...coreZh, ...desktopZh, ...processZh, ...rootZh, ...guardianZh, ...connectionsZh, ...appearanceZh, ...gitZh, ...navigationZh, ...projectsZh, ...goalsZh, ...localEnvironmentsZh, ...petsZh, ...pluginMarketplacesZh, ...generalExtraZh, ...appearanceSourceZh, ...voiceZh, ...computerUseZh, ...configurationZh, ...automationsZh, ...filesZh, ...alignmentZh, ...personalizationZh, ...appshotsZh, ...browserUseZh, ...shortcutsZh };
export type TranslationKey = keyof typeof en;
export type TranslationValues = Record<string, string | number>;
export type Translate = (key: TranslationKey, values?: TranslationValues) => string;
const messages: Record<Locale, Record<TranslationKey, string>> = { "en-US": en, "zh-CN": zh };

export function translate(locale: Locale, key: TranslationKey, values?: TranslationValues | null): string {
  const catalog = messages[locale] ?? messages["en-US"];
  const template = Object.prototype.hasOwnProperty.call(catalog, key)
    ? catalog[key]
    : Object.prototype.hasOwnProperty.call(messages["zh-CN"], key)
      ? messages["zh-CN"][key]
      : typeof key === "string"
        ? key
        : "";
  if (!values || typeof values !== "object") {
    return template.replace(/\{(\w+)\}/g, "");
  }
  return template.replace(/\{(\w+)\}/g, (_, name: string) => {
    if (!Object.prototype.hasOwnProperty.call(values, name)) return "";
    const value = values[name];
    return value === undefined || value === null ? "" : String(value);
  });
}

function localeValue(locale: Locale) {
  return { locale, t: ((key, values) => translate(locale, key, values)) as Translate };
}

// Standalone components retain the project's authored Chinese copy. The app always
// provides the user's explicit preference or the detected desktop/browser locale.
const LanguageContext = createContext(localeValue("zh-CN"));
let applicationLocale: Locale = "zh-CN";
export const getAppLocale = (): Locale => applicationLocale;
export const translateApp = (key: TranslationKey, values?: TranslationValues) => translate(applicationLocale, key, values);
const languageListeners = new Set<() => void>();
export const subscribeAppLocale = (listener: () => void) => { languageListeners.add(listener); return () => { languageListeners.delete(listener); }; };
const subscribeLanguage = subscribeAppLocale;

export function withLocaleHeader(headers?: HeadersInit, locale: Locale = applicationLocale): HeadersInit {
  if (headers instanceof Headers) {
    const next = new Headers(headers);
    next.set("X-MiniCode-Locale", locale);
    return next;
  }
  if (Array.isArray(headers)) {
    return [...headers, ["X-MiniCode-Locale", locale]];
  }
  return { ...(headers ?? {}), "X-MiniCode-Locale": locale };
}

export function LanguageProvider({ locale, children }: { locale: Locale; children: ReactNode }) {
  const value = useMemo(() => localeValue(locale), [locale]);
  useLayoutEffect(() => {
    document.documentElement.lang = locale;
    applicationLocale = locale;
    languageListeners.forEach((listener) => listener());
  }, [locale]);
  return <LanguageContext.Provider value={value}>{children}</LanguageContext.Provider>;
}

/** Imperative dialogs own separate React roots and share the app's selected locale. */
export function AppLanguageBridge({ children }: { children: ReactNode }) {
  const locale = useSyncExternalStore(subscribeLanguage, () => applicationLocale);
  const value = useMemo(() => localeValue(locale), [locale]);
  return <LanguageContext.Provider value={value}>{children}</LanguageContext.Provider>;
}

export function DesktopLanguageProvider({ children }: { children: ReactNode }) {
  const { preferences } = useDesktopPreferences();
  const locale = resolveLocale(preferences?.localeOverride ?? null, preferences?.systemLocale ?? navigator.language);
  return <LanguageProvider locale={locale}>{children}</LanguageProvider>;
}

export const useI18n = () => useContext(LanguageContext);
export { resolveLocale, type Locale, type LocaleOverride } from "./locale";
