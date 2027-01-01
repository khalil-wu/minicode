import { z } from "zod";
import type { AppearanceVariant } from "./appearance-colors";
import { CODE_THEME_CATALOG, type CodeThemeId } from "./code-themes";
import { themeFontsSchema } from "./theme-fonts";

const hexColor = z.string().regex(/^#[0-9a-fA-F]{6}$/);
export const semanticThemeColorsSchema = z.object({
  diffAdded: hexColor,
  diffRemoved: hexColor,
  skill: hexColor,
});
export const appearanceThemeSelectionSchema = z.object({
  codeThemeId: z.custom<CodeThemeId>(value => CODE_THEME_CATALOG.some(theme => theme.id === value)),
  accentSource: z.enum(["chatgpt", "custom"]).optional(),
  contrast: z.number().int().min(0).max(100),
  opaqueWindows: z.boolean(),
  semanticColors: semanticThemeColorsSchema,
  fonts: themeFontsSchema.optional(),
});
const selectionSchema = appearanceThemeSelectionSchema;
export type AppearanceThemeSelection = z.infer<typeof selectionSchema>;
export type AppearanceThemes = Record<AppearanceVariant, AppearanceThemeSelection | null>;
export const emptyAppearanceThemes = (): AppearanceThemes => ({ light: null, dark: null });
const savedThemes = z.object({ light: selectionSchema.nullable(), dark: selectionSchema.nullable() });
export const parseAppearanceThemes = (raw: string | null): AppearanceThemes => {
  if (raw === null) return emptyAppearanceThemes();
  try {
    const parsed: unknown = JSON.parse(raw);
    const full = savedThemes.safeParse(parsed);
    if (full.success) return full.data;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      const light = selectionSchema.nullable().safeParse(record.light);
      const dark = selectionSchema.nullable().safeParse(record.dark);
      return {
        light: light.success ? light.data : null,
        dark: dark.success ? dark.data : null,
      };
    }
  } catch {
    // Corrupted or drifted theme catalog IDs fall back cleanly to default themes.
  }
  return emptyAppearanceThemes();
};

// Default theme preferences. Colors are captured separately so enabling the
// picker does not replace an existing MiniCode palette on startup.
export const defaultThemePreferences = (variant: AppearanceVariant) => ({
  accentSource: "chatgpt" as const,
  contrast: variant === "light" ? 45 : 60,
  opaqueWindows: false,
  semanticColors: variant === "light"
    ? { diffAdded: "#00a240", diffRemoved: "#ba2623", skill: "#924ff7" }
    : { diffAdded: "#40c977", diffRemoved: "#fa423e", skill: "#ad7bf9" },
});

export function hasAdvancedThemeChanges(variant: AppearanceVariant, theme: AppearanceThemeSelection | null, supportsTranslucency: boolean) {
  if (!theme) return false;
  const defaults = defaultThemePreferences(variant);
  const fonts = theme.fonts;
  // Desktop 49173, 946952.resetAdvancedThemeSettings keeps the palette's
  // numeric contrast independent of font and window preference resets.
  return (supportsTranslucency && theme.opaqueWindows !== defaults.opaqueWindows)
    || Boolean(fonts?.uiFace || fonts?.contentFace || fonts?.codeFace || fonts?.content || fonts?.code);
}
