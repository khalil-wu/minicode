// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { SHORTCUT_DEFINITIONS } from "../lib/keyboard-shortcuts";
import { SETTINGS_OPTIONS } from "../overlays/settings-search";
import { translate, type TranslationKey } from "./index";
import shortcutsEn from "./shortcuts.en.json";
import shortcutsZh from "./shortcuts.zh-CN.json";

describe("settings search and shortcut dynamic translations", () => {
  it.each(["en-US", "zh-CN"] as const)("resolves every dynamic shortcut and settings-search key through the actual %s dictionary", locale => {
    const keys = new Set<TranslationKey>([
      ...SHORTCUT_DEFINITIONS.flatMap(shortcut => [shortcut.label, shortcut.description]),
      ...SETTINGS_OPTIONS.flatMap(option => [option.title, option.description, ...(option.keywordsId ? [option.keywordsId] : [])]),
      ...(Object.keys(shortcutsEn) as TranslationKey[]),
    ]);
    for (const key of keys) {
      expect(() => translate(locale, key, { v0: "Recorded shortcut" }), `${locale}: ${key}`).not.toThrow();
      expect(translate(locale, key, { v0: "Recorded shortcut" }), `${locale}: ${key}`).toBeTypeOf("string");
    }
  });

  it("keeps matching explicit keys and placeholder slots in the new shortcut catalogs", () => {
    expect(Object.keys(shortcutsZh).sort()).toEqual(Object.keys(shortcutsEn).sort());
    for (const key of Object.keys(shortcutsEn) as (keyof typeof shortcutsEn)[]) {
      expect(shortcutsZh[key].match(/\{\w+\}/g)).toEqual(shortcutsEn[key].match(/\{\w+\}/g));
    }
  });
});
