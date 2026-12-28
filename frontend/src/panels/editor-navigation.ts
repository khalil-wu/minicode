import { shortcutPrefixesConflict, type ShortcutBindings } from "../lib/keyboard-shortcuts";
import type { ShortcutKeymap } from "../lib/shortcut-keymap";
import { editorPathComparisonKey, normalizeEditorPath } from "../stores/shared-helpers";

export interface EditorLocation { path: string; line: number; column: number }

// The Windows workbench also owns Alt+Arrow when no custom command claims it.
// On other platforms the app and the editor share the same defaults.
export function editorHistoryShortcuts(platform: string, bindings: ShortcutBindings, keymap: ShortcutKeymap) {
  const keys = (action: "editorNavigateBack" | "editorNavigateForward", windowsKey: string) => {
    const current = bindings[action];
    if (!platform.startsWith("Win") || !current.length || keymap.some(entry => entry.command === action
      || entry.key && shortcutPrefixesConflict(entry.key, windowsKey))) return current;
    return [windowsKey, ...current];
  };
  return { back: keys("editorNavigateBack", "Alt+ArrowLeft"), forward: keys("editorNavigateForward", "Alt+ArrowRight") };
}

export class EditorNavigation {
  entries: EditorLocation[] = [];
  index = -1;
  record(location: EditorLocation, explicitJump = false) {
    const current = this.entries[this.index];
    if (current?.path === location.path && current.line === location.line && current.column === location.column) return;
    if (!explicitJump && current?.path === location.path && Math.abs(current.line - location.line) < 10) this.entries[this.index] = location;
    else { this.entries = [...this.entries.slice(0, this.index + 1), location].slice(-100); this.index = this.entries.length - 1; }
  }
  go(delta: number) {
    const next = this.index + delta;
    if (next < 0 || next >= this.entries.length) return null;
    this.index = next;
    return this.entries[next];
  }
  renamePath(oldPath: string, newPath: string, workspaceRoot: string) {
    const source = normalizeEditorPath(oldPath, workspaceRoot);
    const destination = normalizeEditorPath(newPath, workspaceRoot);
    const sourceKey = editorPathComparisonKey(source, workspaceRoot);
    this.entries = this.entries.map(location => {
      const path = normalizeEditorPath(location.path, workspaceRoot);
      const key = editorPathComparisonKey(path, workspaceRoot);
      return key === sourceKey || key.startsWith(`${sourceKey}/`)
        ? { ...location, path: `${destination}${path.slice(source.length)}` }
        : location;
    });
  }
}
