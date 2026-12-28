import { describe, expect, it } from "vitest";
import { appearanceColorTokens, defaultAppearanceColors } from "./appearance-colors";

describe("native classic image-view surfaces", () => {
  it("uses the light elevated-tertiary and translucent elevated-primary roles", () => {
    const colors = appearanceColorTokens(defaultAppearanceColors.light, "light");
    expect(colors["--codex-surface-tertiary"]).toBe("rgb(244, 244, 244)");
    expect(colors["--codex-surface-elevated"]).toBe("rgba(255, 255, 255, 0.96)");
  });

  it("uses the dark editor background for tertiary and the real elevated foreground mix on hover", () => {
    const colors = appearanceColorTokens(defaultAppearanceColors.dark, "dark");
    expect(colors["--codex-surface-tertiary"]).toBe("rgb(40, 40, 40)");
    expect(colors["--codex-surface-elevated"]).toBe("rgba(54, 54, 54, 0.96)");
  });

  it("keeps the neutral control roles independent of a custom accent while recomputing the actual text role", () => {
    const original = appearanceColorTokens(defaultAppearanceColors.dark, "dark");
    const custom = appearanceColorTokens({ ...defaultAppearanceColors.dark, accent: "#fa423e" }, "dark");
    expect(custom["--codex-surface-tertiary"]).toBe(original["--codex-surface-tertiary"]);
    expect(custom["--codex-surface-elevated"]).toBe(original["--codex-surface-elevated"]);
    expect(original["--text-primary"]).toBe("#dfdfdf");
    expect(custom["--text-primary"]).toBe("#ffffff");
  });
});
