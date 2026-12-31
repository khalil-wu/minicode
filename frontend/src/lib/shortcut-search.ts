import { formatShortcutForDisplay, shortcutChords } from "./keyboard-shortcuts";

// ChatGPT desktop 26.1218.102019 (49173), 305503.svoa, aQKn.j and I78V.h.
// Normalize the displayed keys so MiniCode's Mod, DigitN and Slash tokens are
// interpreted on the current platform before comparing accelerator sequences.
const glyphs: Record<string, string> = {
  "⌘": "cmd", "⌥": "alt", "⌃": "ctrl", "⇧": "shift",
  "→": "right", "←": "left", "↑": "up", "↓": "down", "⏎": "enter",
};
const aliases = new Map([
  ["command", "cmd"], ["super", "cmd"], ["control", "ctrl"], ["option", "alt"],
  ["esc", "escape"], ["pgup", "pageup"], ["pgdn", "pagedown"],
  ["arrowleft", "left"], ["arrowright", "right"], ["arrowup", "up"], ["arrowdown", "down"],
]);
const modifiers = new Set(["cmd", "alt", "shift", "ctrl"]);
const fold = (text: string) => text.toLowerCase().normalize().replaceAll(" + ", "+");
const labelMatches = (label: string, query: string) => label === query || label.startsWith(query + " ");

function parseSequence(text: string, mac: boolean) {
  const sequence = text.replace(/\b(?:win(?:dows)?|meta)(?=\s*\+)/gu, "super")
    .replace(/([⌃⌥⇧⌘])\+?(?=\S)/gu, "$1+")
    .replace(/[⌃⌥⇧⌘→←↑↓⏎]/gu, symbol => glyphs[symbol])
    .replace(/\+\s*\+(?=\s|$)/gu, "+plus")
    .replace(/\s*\+\s*/gu, "+");
  const chords: string[] = [];
  for (const chord of shortcutChords(mac ? sequence.replace(/(^|[+\s])\?(?=[+\s]|$)/gu, "$1shift+/") : sequence)) {
    const keys = chord.split("+").map(token => token === "cmdorctrl" || token === "commandorcontrol"
      ? (mac ? "cmd" : "ctrl") : aliases.get(token) ?? token);
    if (keys.includes("") || new Set(keys).size !== keys.length || keys.filter(key => !modifiers.has(key)).length !== 1) return [];
    chords.push(keys.sort().join("+"));
  }
  return chords;
}

export function shortcutSearchMatcher(query: string, byKeystrokes: boolean) {
  if (byKeystrokes) return (binding: string) => labelMatches(formatShortcutForDisplay(binding), query);
  const mac = navigator.platform.startsWith("Mac");
  const folded = fold(query);
  const normalized = folded.replace(/[\u207a\u208a\ufb29\ufe62\u3000\uff01-\uff5e]/gu, c => c.normalize("NFKC"))
    .replace(/([⌃⌥⇧⌘])\s*\+\s*/gu, "$1+");
  const prefix = parseSequence(normalized, mac);
  return (binding: string) => {
    const label = fold(formatShortcutForDisplay(binding));
    if (labelMatches(label, folded) || labelMatches(label, normalized)) return true;
    if (!prefix.length) return false;
    const chords = parseSequence(label, mac);
    return prefix.every((chord, i) => chord === chords[i]);
  };
}
