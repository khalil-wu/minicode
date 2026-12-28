import {
  DEFAULT_SHORTCUT_BINDINGS, SHORTCUT_DEFINITIONS, matchesShortcut, shortcutActionsShareBinding, shortcutChords, shortcutDefaultsForTarget,
  shortcutPrefixesConflict, shortcutsEqual,
  type ShortcutActionId, type ShortcutBindings,
} from "./keyboard-shortcuts";
import { numberShortcutGroup, type PrimaryNumberShortcutTarget } from "./shortcut-navigation";

export type ShortcutKeymap = { command: ShortcutActionId; key: string | null; explicit?: boolean }[];
export type ShortcutBindingUpdate =
  | { type: "set" | "append"; accelerator: string }
  | { type: "replace"; previousAccelerator: string; accelerator: string }
  | { type: "remove"; accelerator: string }
  | { type: "clear" | "reset" };

const DEFAULT_ALIAS_ACTIONS = new Set<ShortcutActionId>([
  "leftSidebar", "previousTab", "nextTab", "previousConversation", "nextConversation", "navigateForward",
  "editorNavigateBack", "editorNavigateForward", "composerSubmitInBackground",
]);
const shadowableDefault = (action: ShortcutActionId) =>
  DEFAULT_SHORTCUT_BINDINGS[action].length > 1 || DEFAULT_ALIAS_ACTIONS.has(action) || !!numberShortcutGroup(action);
const deduplicate = (bindings: string[]) => bindings.filter((binding, index) =>
  bindings.findIndex(other => shortcutsEqual(binding, other)) === index);
const entriesFor = (keymap: ShortcutKeymap, action: ShortcutActionId) => keymap.filter(entry => entry.command === action);
const replaceEntries = (
  keymap: ShortcutKeymap,
  action: ShortcutActionId,
  bindings: string[],
  explicitClear = false,
): ShortcutKeymap => [
  ...keymap.filter(entry => entry.command !== action),
  ...bindings.length
    ? deduplicate(bindings).map(key => ({ command: action, key }))
    : [explicitClear ? { command: action, key: null, explicit: true } : { command: action, key: null }],
];

export const shortcutKeymapActions = (keymap: ShortcutKeymap): ShortcutActionId[] =>
  [...new Set(keymap.map(entry => entry.command))];

// Codex n5iL.zV, Zkca.EQ/kP and the ZKoO coding consumer. A disabled
// command still uses the saved coding preset; only Orbit bypasses that preset.
// Source and the unimplemented Orbit owner are recorded in the source NOTICE.
export const composerSubmitDisabled = (keymap: ShortcutKeymap): boolean =>
  keymap.some(entry => entry.command === "composerSubmit" && entry.key === null);

export const composerSubmitUsesShiftEnter = (bindings: readonly string[]): boolean =>
  bindings.some(binding => shortcutsEqual(binding, "Shift+Enter"))
  && !bindings.some(binding => shortcutsEqual(binding, "Enter"));

export function composerSubmitShortcutOverride(event: KeyboardEvent, keymap: ShortcutKeymap, bindings: readonly string[]): boolean | undefined {
  if (!keymap.some(entry => entry.command === "composerSubmit") || bindings.length === 0
    || bindings.length === 1 && bindings[0] === "Enter") return;
  if (matchesShortcut(event, bindings)) return true;
  if (matchesShortcut(event, "Enter") && composerSubmitUsesShiftEnter(bindings)) return false;
}

/** Custom entries retain their provenance; only implicit default aliases yield to custom chords. */
export function resolveShortcutKeymap(keymap: ShortcutKeymap, target: PrimaryNumberShortcutTarget = "tabs"): ShortcutBindings {
  const preset = shortcutDefaultsForTarget(target);
  return Object.fromEntries(SHORTCUT_DEFINITIONS.map(definition => {
    const custom = entriesFor(keymap, definition.id);
    if (custom.length) return [definition.id, custom.some(entry => entry.key === null) ? [] : custom.map(entry => entry.key!)];
    const defaults = preset[definition.id];
    return [definition.id, !shadowableDefault(definition.id) ? [...defaults] : defaults.filter(binding =>
      !keymap.some(entry => entry.command !== definition.id && entry.key !== null
        && !shortcutActionsShareBinding(entry.command, definition.id)
        && shortcutsEqual(shortcutChords(entry.key)[0], shortcutChords(binding)[0])))];
  })) as ShortcutBindings;
}

/** Migrate the two formats actually saved by earlier MiniCode builds. */
export function shortcutKeymapFromSavedBindings(saved: Record<string, unknown>): ShortcutKeymap {
  let keymap: ShortcutKeymap = [];
  for (const definition of SHORTCUT_DEFINITIONS) {
    const value = saved[definition.id];
    const bindings = typeof value === "string"
      ? value === definition.defaultBinding ? DEFAULT_SHORTCUT_BINDINGS[definition.id] : value ? [value] : []
      : Array.isArray(value) && value.every(binding => typeof binding === "string") ? value : undefined;
    if (bindings !== undefined && JSON.stringify(bindings) !== JSON.stringify(DEFAULT_SHORTCUT_BINDINGS[definition.id])) {
      keymap = replaceEntries(keymap, definition.id, bindings);
    }
  }
  // Earlier hydration gave saved custom commands priority over newly introduced defaults.
  // Preserve that result as explicit removals for defaults that are not native aliases.
  const actions = shortcutKeymapActions(keymap);
  for (const definition of SHORTCUT_DEFINITIONS) {
    if (actions.includes(definition.id) || shadowableDefault(definition.id)) continue;
    if (DEFAULT_SHORTCUT_BINDINGS[definition.id].some(binding => keymap.some(entry => entry.key !== null
      && !shortcutActionsShareBinding(entry.command, definition.id) && shortcutsEqual(entry.key, binding)))) {
      keymap = replaceEntries(keymap, definition.id, []);
    }
  }
  return keymap;
}

/** Set/replace/append/remove/reset update the target and displaced owners in one saved keymap. */
export function updateShortcutKeymap(keymap: ShortcutKeymap, action: ShortcutActionId, update: ShortcutBindingUpdate,
  target: PrimaryNumberShortcutTarget = "tabs"): ShortcutKeymap {
  const bindings = resolveShortcutKeymap(keymap, target);
  const preset = shortcutDefaultsForTarget(target);
  const current = bindings[action];
  let next = keymap;
  let released = current;
  let assigned: string | null = null;
  switch (update.type) {
    case "set":
      assigned = update.accelerator;
      next = replaceEntries(next, action, [assigned, ...current.slice(1)]);
      break;
    case "replace":
      assigned = update.accelerator;
      released = [update.previousAccelerator];
      next = replaceEntries(next, action, current.map(binding => binding === update.previousAccelerator ? assigned! : binding));
      break;
    case "append":
      assigned = update.accelerator;
      released = [];
      next = replaceEntries(next, action, [...current, assigned]);
      break;
    case "remove": {
      released = [update.accelerator];
      const remaining = current.filter(binding => binding !== update.accelerator);
      next = replaceEntries(next, action, remaining, remaining.length === 0);
      break;
    }
    case "clear":
      next = replaceEntries(next, action, [], true);
      break;
    case "reset":
      next = next.filter(entry => entry.command !== action);
      break;
  }
  if (assigned !== null) {
    for (const definition of SHORTCUT_DEFINITIONS) {
      if (shortcutActionsShareBinding(action, definition.id)
        || !bindings[definition.id].some(binding => shortcutPrefixesConflict(binding, assigned!))) continue;
      const custom = entriesFor(keymap, definition.id);
      if (!custom.length && shadowableDefault(definition.id)) continue;
      const remaining = bindings[definition.id].filter(binding => !shortcutPrefixesConflict(binding, assigned!));
      next = remaining.length > 0 || preset[definition.id].some(binding => shortcutPrefixesConflict(binding, assigned!))
        ? replaceEntries(next, definition.id, remaining) : next.filter(entry => entry.command !== definition.id);
    }
  }
  for (const binding of released) {
    if (assigned !== null && shortcutPrefixesConflict(binding, assigned)
      || preset[action].some(defaultBinding => shortcutPrefixesConflict(binding, defaultBinding))) continue;
    for (const definition of SHORTCUT_DEFINITIONS) {
      const custom = entriesFor(next, definition.id);
      if (definition.id !== action && custom.length === 1 && custom[0].key === null && custom[0].explicit !== true
        && preset[definition.id].some(defaultBinding => shortcutPrefixesConflict(binding, defaultBinding))) {
        next = next.filter(entry => entry.command !== definition.id);
      }
    }
  }
  return next.sort((left, right) => left.command.localeCompare(right.command));
}
