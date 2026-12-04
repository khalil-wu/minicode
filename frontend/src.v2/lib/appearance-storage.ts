import { z } from "zod";
import { appearanceColorValuesSchema, parseAppearanceColors, type AppearanceVariant } from "./appearance-colors";
import { appearanceThemeSelectionSchema, parseAppearanceThemes } from "./appearance-themes";

export const APPEARANCE_STORAGE_KEYS = {
  mode: "minicode.theme",
  light: "minicode.appearance.light",
  dark: "minicode.appearance.dark",
  legacyColors: "minicode.appearance.colors",
  legacyThemes: "minicode.appearance.themes",
} as const;
const snapshotSchema = z.object({
  colors: appearanceColorValuesSchema.nullable(),
  theme: appearanceThemeSelectionSchema.nullable(),
});
export type SavedAppearanceVariant = z.infer<typeof snapshotSchema>;
const variants = ["light", "dark"] as const;

function safeGetItem(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeRemoveItem(key: string): void {
  try {
    localStorage.removeItem(key);
  } catch {
    // Ignore restricted/read-only storage cleanup errors.
  }
}

/** Preserve authored pre-variant settings before retiring the two old maps. */
function migrateAppearanceStorage(options?: { throwOnQuotaExceeded?: boolean }) {
  const oldColors = safeGetItem(APPEARANCE_STORAGE_KEYS.legacyColors);
  const oldThemes = safeGetItem(APPEARANCE_STORAGE_KEYS.legacyThemes);
  if (oldColors === null && oldThemes === null) return;
  const colors = parseAppearanceColors(oldColors);
  const themes = parseAppearanceThemes(oldThemes);
  for (const variant of variants) {
    if (safeGetItem(APPEARANCE_STORAGE_KEYS[variant]) === null) {
      try {
        localStorage.setItem(APPEARANCE_STORAGE_KEYS[variant], JSON.stringify({ colors: colors[variant], theme: themes[variant] }));
      } catch (error) {
        if (options?.throwOnQuotaExceeded && error instanceof DOMException && error.name === "QuotaExceededError") {
          throw error;
        }
        return;
      }
    }
  }
  safeRemoveItem(APPEARANCE_STORAGE_KEYS.legacyColors);
  safeRemoveItem(APPEARANCE_STORAGE_KEYS.legacyThemes);
}

function readVariant(variant: AppearanceVariant): SavedAppearanceVariant {
  const raw = safeGetItem(APPEARANCE_STORAGE_KEYS[variant]);
  if (raw === null) return { colors: null, theme: null };
  try {
    const parsed: unknown = JSON.parse(raw);
    const full = snapshotSchema.safeParse(parsed);
    if (full.success) return full.data;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      const colors = appearanceColorValuesSchema.nullable().safeParse(record.colors);
      const theme = appearanceThemeSelectionSchema.nullable().safeParse(record.theme);
      return {
        colors: colors.success ? colors.data : null,
        theme: theme.success ? theme.data : null,
      };
    }
  } catch {
    // Corrupted JSON falls back to default variant snapshot.
  }
  return { colors: null, theme: null };
}

export function readAppearanceStorage() {
  migrateAppearanceStorage();
  const light = readVariant("light"), dark = readVariant("dark");
  return {
    appearanceColors: { light: light.colors, dark: dark.colors },
    appearanceThemes: { light: light.theme, dark: dark.theme },
  };
}

export function readAppearanceVariant(variant: AppearanceVariant) {
  migrateAppearanceStorage();
  return readVariant(variant);
}

/** One atomic KV write owns one variant; another window cannot erase its peer. */
export function writeAppearanceVariant(
  variant: AppearanceVariant,
  snapshot: SavedAppearanceVariant,
  options?: { suppressWriteError?: boolean },
) {
  migrateAppearanceStorage({ throwOnQuotaExceeded: !options?.suppressWriteError });
  try {
    localStorage.setItem(APPEARANCE_STORAGE_KEYS[variant], JSON.stringify(snapshot));
  } catch (error) {
    if (!options?.suppressWriteError) throw error;
    const current = readAppearanceStorage();
    return {
      appearanceColors: { ...current.appearanceColors, [variant]: snapshot.colors },
      appearanceThemes: { ...current.appearanceThemes, [variant]: snapshot.theme },
    };
  }
  return readAppearanceStorage();
}

export const isAppearanceStorageKey = (key: string | null) =>
  key === null || Object.values<string>(APPEARANCE_STORAGE_KEYS).includes(key);
