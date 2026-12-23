"use strict";

// Codex Desktop 26.1218.42203, early-bootstrap-601, sV/sz, mE, mF, mL.
// See NOTICE.source-browser-shortcuts. Key events originate in WebContents,
// where Option can change the printable character and Shift can change a digit.
const aliases = new Map(Object.entries({
  up: "arrowup", down: "arrowdown", left: "arrowleft", right: "arrowright",
  space: " ", plus: "+", esc: "escape", pgup: "pageup", pgdn: "pagedown",
}));
const shifted = new Map([
  ["1", "!"], ["2", "@"], ["3", "#"], ["4", "$"], ["5", "%"], ["6", "^"], ["7", "&"], ["8", "*"], ["9", "("], ["0", ")"],
  ["-", "_"], ["=", "+"], ["[", "{"], ["]", "}"], ["\\", "|"], [";", ":"], ["'", '"'], [",", "<"], [".", ">"], ["/", "?"], ["`", "~"],
]);
const codeKeys = new Map([["BracketLeft", "["], ["BracketRight", "]"], ["Space", " "]]);
const modifiers = new Set(["Meta", "Control", "Alt", "AltGraph", "Shift"]);
const normalize = key => aliases.get(key.toLowerCase()) ?? key.toLowerCase();

function parseAccelerator(accelerator, mac) {
  if (!accelerator || accelerator.includes(" ") || /^(MouseBack|MouseForward)$/.test(accelerator)) return null;
  let key = "", control = false, meta = false, alt = false, shift = false;
  for (const part of accelerator.split("+")) {
    switch (part.toLowerCase()) {
      case "": break;
      case "cmdorctrl": case "commandorcontrol": if (mac) meta = true; else control = true; break;
      case "command": case "cmd": case "super": meta = true; break;
      case "control": case "ctrl": control = true; break;
      case "alt": case "option": alt = true; break;
      case "shift": shift = true; break;
      default: key = part;
    }
  }
  // Leave plain typing and editing keys to the page.
  if (!control && !meta && !alt && (key.length <= 1 || /^(Space|Plus|Tab|Enter|Return|Backspace|Delete|Del|Clear|num[0-9]|numdec|numadd|numsub|nummult|numdiv)$/i.test(key))) return null;
  return { key: normalize(key), control, meta, alt, shift };
}

const macKeys = new Map(), otherKeys = new Map();
function matchesBrowserShortcut(input, accelerators, mac) {
  if (!accelerators?.length || modifiers.has(input.key)) return false;
  const physical = codeKeys.get(input.code) ?? (/^(?:Key[A-Z]|Digit[0-9])$/.test(input.code) ? input.code.slice(-1) : undefined);
  const key = normalize((input.alt ? physical : undefined) ?? (input.key.length === 1 || /^f\d{1,2}$/i.test(input.key) ? input.key : physical ?? input.key));
  const cache = mac ? macKeys : otherKeys;
  return accelerators.some(accelerator => {
    if (!cache.has(accelerator)) {
      if (cache.size >= 256) cache.clear();
      cache.set(accelerator, parseAccelerator(accelerator, mac));
    }
    const binding = cache.get(accelerator);
    return !!binding?.key && binding.control === !!input.control && binding.meta === !!input.meta
      && binding.alt === !!input.alt && binding.shift === !!input.shift
      && (key === binding.key || binding.shift && key === shifted.get(binding.key));
  });
}

function browserNumberShortcut(input, bindings, mac) {
  if (input.isAutoRepeat) return null;
  for (let index = 0; index < 9; index++) {
    if (matchesBrowserShortcut(input, bindings["focusTab" + (index + 1)], mac)) return { target: "tabs", index };
    if (matchesBrowserShortcut(input, bindings["thread" + (index + 1)], mac)) return { target: "sidebar", index };
  }
  return null;
}

module.exports = { browserNumberShortcut, matchesBrowserShortcut };
