// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { SHORTCUT_DEFINITIONS } from "../lib/keyboard-shortcuts";
import { SETTINGS_OPTIONS } from "../overlays/settings-search";
import { SETTINGS_SHORTCUT_DEFINITIONS } from "../lib/shortcut-sections";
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

  it("F150: exposes approval, editor, window, settings and composer commands under their Codex ids", () => {
    const byId = Object.fromEntries(SETTINGS_SHORTCUT_DEFINITIONS.map(shortcut => [shortcut.id, shortcut]));
    expect(byId["approval.approve"]).toMatchObject({ commandId: "approval.approve", section: "thread", settingId: "keyboard-shortcut-approval.approve" });
    expect(byId["approval.decline"]).toMatchObject({ commandId: "approval.decline", section: "thread" });
    expect(byId["file.goToDefinition"]).toMatchObject({ commandId: "file.goToDefinition", section: "coding" });
    expect(byId["file.findReferences"]).toMatchObject({ commandId: "file.findReferences", section: "coding" });
    expect(byId.closeWindow).toMatchObject({ commandId: "closeWindow", section: "navigation" });
    expect(byId.keyboardShortcuts).toMatchObject({ commandId: "keyboardShortcuts", section: "other" });
    expect(byId["composer.queue"]).toMatchObject({ commandId: "composer.queue", section: "thread" });
    expect(byId["composer.steer"]).toMatchObject({ commandId: "composer.steer", section: "thread" });
    expect(byId.copyConversationMarkdown).toMatchObject({ commandId: "copyConversationMarkdown", section: "thread" });
    expect(byId.clearComposer.commandId).toBe("composer.clear");
    expect(byId.toggleFastMode.commandId).toBe("composer.toggleFastMode");
    expect(byId.toggleWorktreeMode.commandId).toBe("composer.toggleWorktreeMode");
  });

  it("keeps matching explicit keys and placeholder slots in the new shortcut catalogs", () => {
    expect(Object.keys(shortcutsZh).sort()).toEqual(Object.keys(shortcutsEn).sort());
    for (const key of Object.keys(shortcutsEn) as (keyof typeof shortcutsEn)[]) {
      expect(shortcutsZh[key].match(/\{\w+\}/g)).toEqual(shortcutsEn[key].match(/\{\w+\}/g));
    }
  });
});
