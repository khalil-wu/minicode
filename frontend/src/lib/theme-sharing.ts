import { z } from "zod";
import type { AppearanceVariant } from "./appearance-colors";
import { CODE_THEME_CATALOG, isCodeThemeIdForVariant, type CodeThemeId } from "./code-themes";
import { normalizeThemeFonts, themeFontsSchema } from "./theme-fonts";

const sharePrefix = "codex-theme-v1:";
class ThemeShareError extends Error {}
const hexColor = z.string().regex(/^#[0-9a-fA-F]{6}$/).transform(value => value.toLowerCase());
const codeThemeId = z.custom<CodeThemeId>(value => typeof value === "string" && CODE_THEME_CATALOG.some(theme => theme.id === value));

// Theme snapshots include the typography stored for their appearance variant.
export const chromeThemeColorsSchema = z.object({
  accent: hexColor,
  accentSource: z.enum(["chatgpt", "custom"]).optional(),
  contrast: z.number().int().min(0).max(100),
  ink: hexColor,
  opaqueWindows: z.boolean(),
  semanticColors: z.object({ diffAdded: hexColor, diffRemoved: hexColor, skill: hexColor }),
  surface: hexColor,
  fonts: themeFontsSchema.optional(),
});
export type ChromeThemeColors = z.infer<typeof chromeThemeColorsSchema>;

export const codeThemeAppearanceSchema = z.object({ codeThemeId, theme: chromeThemeColorsSchema });
export type CodeThemeAppearance = z.infer<typeof codeThemeAppearanceSchema>;

const sharedThemeSchema = z.object({
  codeThemeId,
  theme: chromeThemeColorsSchema.extend({
    fonts: themeFontsSchema,
  }),
  variant: z.enum(["light", "dark"]),
});

/** Raw or URI-encoded JSON, then variant/registration checks. */
export function parseThemeString(value: string, variant: AppearanceVariant): CodeThemeAppearance {
  const text = value.trim();
  if (!text.startsWith(sharePrefix)) throw new ThemeShareError("Theme share string mismatch");
  const body = text.slice(sharePrefix.length);
  const shared = sharedThemeSchema.parse(JSON.parse(body.startsWith("{") ? body : decodeURIComponent(body)));
  if (shared.variant !== variant) throw new ThemeShareError("Theme variant mismatch");
  if (!isCodeThemeIdForVariant(shared.codeThemeId, variant)) throw new ThemeShareError("Theme code theme mismatch");
  return { codeThemeId: shared.codeThemeId,
    theme: { ...shared.theme, fonts: normalizeThemeFonts(shared.theme.fonts) } };
}

/** ssgU exports the complete normalized theme, including selected local faces. */
export function exportThemeString(snapshot: CodeThemeAppearance, variant: AppearanceVariant): string {
  return `${sharePrefix}${JSON.stringify({ codeThemeId: snapshot.codeThemeId,
    theme: { ...snapshot.theme, fonts: normalizeThemeFonts(snapshot.theme.fonts) }, variant })}`;
}

/** Invalid pasted text is normal input state; it disables the submit action. */
export function canImportThemeString(value: string, variant: AppearanceVariant): boolean {
  try {
    parseThemeString(value, variant);
    return true;
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof URIError || error instanceof z.ZodError || error instanceof ThemeShareError) return false;
    throw error;
  }
}
