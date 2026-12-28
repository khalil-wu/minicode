import type { AppearanceColorValues, AppearanceVariant } from "../../../lib/appearance-colors";
import type { AppearanceThemeSelection } from "../../../lib/appearance-themes";
import type { ThemeFonts } from "../../../lib/theme-fonts";

export interface NativeVisualizationTheme extends AppearanceColorValues {
  accentSource?: "chatgpt" | "custom";
  contrast: number;
  opaqueWindows: boolean;
  fonts: ThemeFonts;
  semanticColors: AppearanceThemeSelection["semanticColors"];
  presetId?: string;
  palette?: Partial<Record<"blue" | "green" | "orange" | "purple" | "red" | "yellow", string>>;
}
export function nativeVisualizationColorTokens(theme: NativeVisualizationTheme, variant: AppearanceVariant): {
  variables: Record<string, string>;
  surfaceUnder: string;
  accentBackground: string;
  accentBackgroundActive: string;
  onAccentForeground: string;
};
export function nativeColorLuminance(color: { red: number; green: number; blue: number }): number;
