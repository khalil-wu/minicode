import type { NativeVisualizationTheme } from "./visualization-color-roles.js";
import type { AppearanceVariant } from "../../../lib/appearance-colors";
export function nativeVisualizationSemanticTokens(options: {
  theme: NativeVisualizationTheme;
  preset: NativeVisualizationTheme;
  variant: AppearanceVariant;
  surface: string;
  contentSurface: string;
  defaultAccent?: string;
}): { variables: Record<string, string>; personalized: boolean; editedSurface: boolean };
