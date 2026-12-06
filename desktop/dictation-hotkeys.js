"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const { createInterface } = require("node:readline");
const { atomicWriteTextSync, readJsonFileWithRecovery } = require("./utils");

const WINDOWS_MODIFIERS = { Alt: 1, Ctrl: 2, Shift: 4, Win: 8 };
const WINDOWS_BARE_MODIFIER_BITS = {
  Alt: 1, LeftAlt: 1, RightAlt: 1,
  Ctrl: 2, LeftControl: 2, LeftCtrl: 2, RightControl: 2, RightCtrl: 2,
  Shift: 4, LeftShift: 4, RightShift: 4,
  Win: 8, LeftWin: 8, RightWin: 8,
};
const WINDOWS_SIDE_SPECIFIC_KEYS = new Set([
  "LeftShift", "RightShift",
  "LeftControl", "LeftCtrl", "RightControl", "RightCtrl",
  "LeftAlt", "RightAlt",
  "LeftWin", "RightWin",
]);
const MAC_MODIFIERS = { Alt: 1, Option: 1, Ctrl: 2, Control: 2, Shift: 4, Cmd: 8, Command: 8, Fn: 16 };
const MAC_BARE_MODIFIER_BITS = {
  Alt: 1, Option: 1, LeftAlt: 1, RightAlt: 1, LeftOption: 1, RightOption: 1,
  Ctrl: 2, Control: 2, LeftCtrl: 2, RightCtrl: 2, LeftControl: 2, RightControl: 2,
  Shift: 4, LeftShift: 4, RightShift: 4,
  Cmd: 8, Command: 8, LeftCmd: 8, RightCmd: 8, LeftCommand: 8, RightCommand: 8,
  Fn: 16,
};
const MAC_SIDE_SPECIFIC_KEYS = new Set([
  "LeftAlt", "RightAlt", "LeftOption", "RightOption",
  "LeftCtrl", "RightCtrl", "LeftControl", "RightControl",
  "LeftShift", "RightShift",
  "LeftCmd", "RightCmd", "LeftCommand", "RightCommand",
]);
const MAC_ELECTRON_KEY_MAP = {
  ArrowLeft: "Left", ArrowRight: "Right", ArrowUp: "Up", ArrowDown: "Down",
  Period: ".", Comma: ",", Slash: "/", Backslash: "\\", Semicolon: ";",
  Quote: "'", Backquote: "`", Minus: "-", Equal: "=", BracketLeft: "[", BracketRight: "]",
  Enter: "Return", Space: "Space", Tab: "Tab", Backspace: "Backspace", Delete: "Delete",
  Home: "Home", End: "End", PageUp: "PageUp", PageDown: "PageDown",
};
const MAC_ELECTRON_MODIFIER_MAP = {
  Cmd: "Command", Command: "Command",
  Ctrl: "Control", Control: "Control",
  Alt: "Alt", Option: "Alt",
  Shift: "Shift",
};
const WINDOWS_KEYS = { Space: 32, Enter: 13, Tab: 9, Backspace: 8, Delete: 46, Insert: 45, Home: 36, End: 35,
  PageUp: 33, PageDown: 34, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40,
  Ctrl: 17, Shift: 16, Alt: 18, Win: 91,
  LeftShift: 160, RightShift: 161, LeftControl: 162, LeftCtrl: 162, RightControl: 163, RightCtrl: 163,
  LeftAlt: 164, RightAlt: 165, LeftWin: 91, RightWin: 92,
  Backquote: 192, Minus: 189, Equal: 187, BracketLeft: 219,
  BracketRight: 221, Backslash: 220, Semicolon: 186, Quote: 222, Comma: 188, Period: 190, Slash: 191 };
const MAC_KEYS = { A: 0, S: 1, D: 2, F: 3, H: 4, G: 5, Z: 6, X: 7, C: 8, V: 9, B: 11,
  Q: 12, W: 13, E: 14, R: 15, Y: 16, T: 17, 1: 18, 2: 19, 3: 20, 4: 21, 6: 22, 5: 23,
  Equal: 24, 9: 25, 7: 26, Minus: 27, 8: 28, 0: 29, BracketRight: 30, O: 31, U: 32,
  BracketLeft: 33, I: 34, P: 35, Enter: 36, L: 37, J: 38, Quote: 39, K: 40, Semicolon: 41,
  Backslash: 42, Comma: 43, Slash: 44, N: 45, M: 46, Period: 47, Tab: 48, Space: 49,
  Backquote: 50, Backspace: 51,
  Cmd: 55, Command: 55, LeftCmd: 55, LeftCommand: 55, RightCmd: 54, RightCommand: 54,
  Shift: 56, LeftShift: 56, RightShift: 60,
  Alt: 58, Option: 58, LeftAlt: 58, LeftOption: 58, RightAlt: 61, RightOption: 61,
  Ctrl: 59, Control: 59, LeftCtrl: 59, LeftControl: 59, RightCtrl: 62, RightControl: 62,
  Fn: 63,
  F17: 64, F18: 79, F19: 80, F20: 90, F5: 96, F6: 97, F7: 98, F3: 99, F8: 100, F9: 101,
  F11: 103, F13: 105, F16: 106, F14: 107, F10: 109, F12: 111, F15: 113, Home: 115,
  PageUp: 116, Delete: 117, F4: 118, End: 119, F2: 120, PageDown: 121, F1: 122,
  ArrowLeft: 123, ArrowRight: 124, ArrowDown: 125, ArrowUp: 126 };
const MAC_CAPTURE_KEYS = new Map(Object.entries(MAC_KEYS).map(([key, code]) => [code, key]));
for (const [code, key] of [
  [55, "LeftCommand"], [54, "RightCommand"],
  [56, "LeftShift"], [60, "RightShift"],
  [58, "LeftOption"], [61, "RightOption"],
  [59, "LeftControl"], [62, "RightControl"],
]) MAC_CAPTURE_KEYS.set(code, key);

function toElectronMacAccelerator(value) {
  if (!value || typeof value !== "string") return null;
  const shortcut = parseDictationShortcut(value, "darwin");
  if (!shortcut || shortcut.bare || (shortcut.modifiers & MAC_MODIFIERS.Fn)) return null;
  const parts = value.split("+").map(part => part.trim()).filter(Boolean);
  if (parts.length === 0) return null;
  const rawKey = parts.pop();
  const modifiers = [];
  for (const mod of parts) {
    const mapped = MAC_ELECTRON_MODIFIER_MAP[mod];
    if (!mapped) return null;
    modifiers.push(mapped);
  }
  const mappedKey = MAC_ELECTRON_KEY_MAP[rawKey]
    ?? (/^[A-Z0-9]$/.test(rawKey) || /^F(?:[1-9]|1\d|20)$/.test(rawKey) ? rawKey : null);
  if (!mappedKey) return null;
  // Require at least one non-modifier key (or F1..F20); never register bare modifiers with Electron globalShortcut
  if (modifiers.length === 0 && !/^F(?:[1-9]|1\d|20)$/.test(mappedKey)) return null;
  return [...modifiers, mappedKey].join("+");
}

function shortcutError(message, code) { return Object.assign(new Error(message), { code }); }

function parseDictationShortcut(value, platform = process.platform) {
  if (!value) return null;
  const modifierKeys = platform === "darwin" ? MAC_MODIFIERS : WINDOWS_MODIFIERS;
  const parts = value.split("+");
  const key = parts.pop();
  const modifiers = parts.reduce((mask, part) => {
    if (!modifierKeys[part] || mask & modifierKeys[part]) throw new Error("Invalid dictation shortcut modifiers");
    return mask | modifierKeys[part];
  }, 0);
  const bareBit = platform === "darwin" ? (MAC_BARE_MODIFIER_BITS[key] || 0) : (WINDOWS_BARE_MODIFIER_BITS[key] || 0);
  const bare = Boolean(bareBit);
  const code = platform === "darwin" ? MAC_KEYS[key] : WINDOWS_KEYS[key]
    ?? (/^[A-Z0-9]$/.test(key) ? key.charCodeAt(0) : /^F(?:[1-9]|1\d|2[0-4])$/.test(key) ? 111 + Number(key.slice(1)) : null);
  if (code === undefined || code === null || (!bare && !modifiers && !/^F\d+$/.test(key)) || bare && (modifiers & bareBit)) {
    throw new Error("Use a modifier key or function key for dictation");
  }
  if (platform === "darwin") {
    return MAC_SIDE_SPECIFIC_KEYS.has(key)
      ? { keyCode: code, modifiers, bare, sideSpecific: true }
      : { keyCode: code, modifiers, bare };
  }
  return WINDOWS_SIDE_SPECIFIC_KEYS.has(key)
    ? { vk: code, modifiers, bare, sideSpecific: true }
    : { vk: code, modifiers, bare };
}

function capturedMacShortcut(event) {
  if (event.cancelled) return null;
  const key = MAC_CAPTURE_KEYS.get(event.keyCode);
  if (!key) throw new Error("macOS reported an unsupported dictation shortcut key (" + event.keyCode + ")");
  if (!event.modifiers && ["Backspace", "Delete"].includes(key)) return "";
  const canonicalMacModifierNames = [["Alt", 1], ["Ctrl", 2], ["Shift", 4], ["Cmd", 8], ["Fn", 16]];
  const modifiers = canonicalMacModifierNames.filter(([, bit]) => event.modifiers & bit).map(([name]) => name);
  const value = [...modifiers, key].join("+");
  parseDictationShortcut(value, "darwin");
  return value;
}

class DictationGestures {
  constructor(callbacks, timers, now) { this.callbacks = callbacks; this.timers = timers; this.now = now; this.generation = 0; }
  async press(kind, target) {
    if (kind === "toggle") {
      if (this.togglePressed) return;
      this.togglePressed = true; this.toggleStartsSession = false; this.lastTapAt = undefined;
      const current = this.callbacks.getSession();
      if (current) this.callbacks.stop(current.generation);
      else if (this.pendingGeneration !== undefined) this.cancel();
      else { this.toggleStartsSession = true; await this.start("toggle", target); }
      return;
    }
    if (this.pressedAt !== undefined) return;
    this.pressedAt = this.now();
    if (this.pendingGeneration !== undefined) { this.cancel(); return; }
    const current = this.callbacks.getSession();
    if (current) { if (current.mode === "toggle") this.callbacks.stop(current.generation); return; }
    const previousTap = this.lastTapAt; this.lastTapAt = undefined;
    this.primaryStartsToggle = previousTap !== undefined && this.now() - previousTap <= 400;
    await this.start(this.primaryStartsToggle ? "toggle" : "hold", target);
  }
  release(kind) {
    if (kind === "toggle") { this.togglePressed = false; this.toggleStartsSession = false; return; }
    const pressedAt = this.pressedAt;
    if (pressedAt === undefined) return;
    this.pressedAt = undefined;
    if (this.primaryStartsToggle) { this.primaryStartsToggle = false; return; }
    const pending = this.pendingGeneration !== undefined;
    this.invalidate();
    if (pending) {
      this.cancel(); const releasedAt = this.now();
      this.lastTapAt = releasedAt - pressedAt < 100 ? releasedAt : undefined;
    } else {
      const current = this.callbacks.getSession();
      if (current?.mode === "hold") this.callbacks.stop(current.generation);
    }
  }
  cancelPress(kind) {
    if (kind === "toggle") {
      if (this.toggleStartsSession) this.cancel();
      this.togglePressed = false; this.toggleStartsSession = false; this.lastTapAt = undefined; return;
    }
    if (this.primaryStartsToggle) { this.primaryStartsToggle = false; this.cancel(); }
    const generation = this.generation;
    this.invalidate(); this.pressedAt = undefined; this.lastTapAt = undefined;
    const current = this.callbacks.getSession();
    if (current?.mode === "hold" && current.generation === generation) this.callbacks.cancel();
  }
  invalidate() { this.generation += 1; this.pendingGeneration = undefined; }
  cancel() { this.invalidate(); this.lastTapAt = undefined; this.callbacks.cancel(); }
  reset() { this.invalidate(); this.pressedAt = undefined; this.primaryStartsToggle = false; this.togglePressed = false; this.toggleStartsSession = false; this.lastTapAt = undefined; }
  sessionEnded() { this.lastTapAt = undefined; }
  async start(mode, target) {
    const generation = ++this.generation;
    this.pendingGeneration = generation;
    try {
      const started = this.callbacks.start({ mode, generation, target });
      if (mode === "hold") {
        await Promise.all([new Promise(resolve => this.timers.setTimeout(resolve, 100)), started]);
        const current = this.callbacks.getSession();
        if (this.generation === generation && current?.generation === generation && current.recording) this.callbacks.confirm(generation);
      } else await started;
    } finally { if (this.pendingGeneration === generation) this.pendingGeneration = undefined; }
  }
}

function createDictationHotkeys({ app, globalShortcut, systemPreferences, shell, getMainWindows, getFocusedMainWindow, getFocusedWebContents,
  openSetupWindow, onDictationActiveChanged = null, preferences = null, spawnWorker = spawn, platform = process.platform, timers = globalThis, now = Date.now, ownerProcessId = process.pid, helperPath,
  recoveryBaseDelayMs = 500, recoveryMaxDelayMs = 15_000, maxRecoveryAttempts = 6 }) {
  const file = () => path.join(app.getPath("userData"), "dictation-hotkeys.json");
  const parse = value => parseDictationShortcut(value, platform);
  const readKeymapHotkeys = () => {
    const keymap = preferences?.getShortcutKeymap?.() || preferences?.getPreferences?.()?.shortcutKeymap;
    if (!keymap || typeof keymap !== "object") return null;
    const pick = (key) => {
      const raw = keymap[key];
      if (typeof raw === "string") return raw.trim();
      if (Array.isArray(raw) && typeof raw[0] === "string") return raw[0].trim();
      return "";
    };
    const hasHold = Object.hasOwn(keymap, "globalDictationHold");
    const hasToggle = Object.hasOwn(keymap, "globalDictationSingleTap");
    if (!hasHold && !hasToggle) return null;
    return {
      holdHotkey: hasHold ? pick("globalDictationHold") : "",
      toggleHotkey: hasToggle ? pick("globalDictationSingleTap") : "",
    };
  };
  const syncKeymapHotkeys = (values) => {
    if (!preferences || typeof preferences.updateShortcutKeymap !== "function") return;
    try {
      preferences.updateShortcutKeymap({
        globalDictationHold: values.holdHotkey || null,
        globalDictationSingleTap: values.toggleHotkey || null,
      });
    } catch { /* ignore secondary preference sync errors */ }
  };
  const deduplicateDictationPair = (values) => {
    const next = {
      holdHotkey: typeof values.holdHotkey === "string" ? values.holdHotkey.trim() : "",
      toggleHotkey: typeof values.toggleHotkey === "string" ? values.toggleHotkey.trim() : "",
    };
    if (next.holdHotkey && next.toggleHotkey) {
      try {
        const hold = parse(next.holdHotkey);
        const toggle = parse(next.toggleHotkey);
        const key = platform === "darwin" ? "keyCode" : "vk";
        if (hold && toggle && hold[key] === toggle[key] && hold.modifiers === toggle.modifiers) {
          // Deduplicate colliding legacy hold/single-tap bindings so initialization never deadlocks.
          next.toggleHotkey = "";
        }
      } catch { /* keep as-is; validation will report malformed entries */ }
    }
    return next;
  };
  let configuration = { holdHotkey: "", toggleHotkey: "" };
  let configurationLoaded = false;
  let activationListenersAttached = false;
  let onMacActivation = null;
  let processHandle;
  let initialization;
  let recovery;
  let available = false;
  let listenerStatus = "disabled";
  let error = "";
  let lastWindow;
  let setupWindow;
  let setupFocused = false;
  let capturingOwner;
  let session;
  let dictationActiveNotified = false;
  let sequence = 0;
  const notifyDictationActive = active => {
    const next = Boolean(active);
    if (dictationActiveNotified === next) return;
    dictationActiveNotified = next;
    try { onDictationActiveChanged?.(next); } catch { /* ignore voice mute callback errors */ }
  };
  let disposed = false;
  let disposal;
  let registrationInProgress = false;
  let sessionCleanup = Promise.resolve();
  let nativeTransitions = Promise.resolve();
  const requests = new Map();
  const suspendedOwners = new Set();
  const macRegistrations = new Map();
  const snapshot = () => ({ available, ...configuration, listenerStatus, error });
  const publish = () => {
    const windows = [...getMainWindows()];
    if (setupWindow && !setupWindow.isDestroyed() && !windows.includes(setupWindow)) windows.push(setupWindow);
    windows.forEach(window => window.webContents.send("minicode:dictation:state", snapshot()));
  };
  const transition = operation => {
    const result = nativeTransitions.then(operation);
    nativeTransitions = result.catch(reportOperation);
    return result;
  };
  const command = (op, payload = {}, timeoutMs = 5000) => new Promise((resolve, reject) => {
    if (disposed && op !== "shutdown" && !(op === "active" && payload.value === false)) { reject(new Error("The dictation native runtime is shutting down.")); return; }
    const worker = processHandle;
    if (!worker) { reject(new Error(error || "The dictation native worker is stopped.")); return; }
    const id = String(++sequence);
    const timer = timers.setTimeout(() => {
      const reason = new Error("Dictation native " + op + " timed out after " + timeoutMs + "ms");
      fail(reason, worker);
    }, timeoutMs);
    requests.set(id, { resolve, reject, timer });
    worker.stdin.write(JSON.stringify({ id, op, ...payload }) + "\n");
  });
  const send = (action, current = session) => {
    if (current && !current.window.isDestroyed()) current.window.webContents.send("minicode:dictation:event", {
      action, token: current.token, targetKind: current.targetKind, ...(action === "start" ? { pendingConfirmation: current.mode === "hold" } : {}),
    });
  };
  const pauseMacRegistrations = () => {
    for (const accelerator of macRegistrations.keys()) globalShortcut.unregister(accelerator);
    macRegistrations.clear();
  };
  const registerMac = values => {
    if (suspendedOwners.size || setupFocused) { pauseMacRegistrations(); return; }
    const desired = new Map();
    for (const [mode, value] of [["hold", values.holdHotkey], ["toggle", values.toggleHotkey]]) {
      if (!value) continue;
      // NAT-12: Translate DOM key names (ArrowLeft/Period/Slash/BracketLeft/etc.) into valid
      // Electron accelerators and skip bare modifiers / Fn chords (handled by native CGEventTap).
      const accelerator = toElectronMacAccelerator(value);
      if (!accelerator) continue;
      desired.set(accelerator, mode);
    }
    const added = [];
    try {
      for (const accelerator of desired.keys()) {
        if (macRegistrations.has(accelerator)) continue;
        if (!globalShortcut.register(accelerator, () => {
          const mode = macRegistrations.get(accelerator);
          if (mode && !registrationInProgress) void command("press", { hotkey: mode }).catch(reportOperation);
        })) throw shortcutError("The dictation shortcut is already registered by another application: " + accelerator, "shortcut-conflict");
        added.push(accelerator);
      }
    } catch (reason) { for (const accelerator of added) globalShortcut.unregister(accelerator); throw reason; }
    for (const accelerator of macRegistrations.keys()) if (!desired.has(accelerator)) globalShortcut.unregister(accelerator);
    macRegistrations.clear();
    for (const [accelerator, mode] of desired) {
      macRegistrations.set(accelerator, mode);
    }
  };
  const clearSession = current => {
    if (session !== current) return sessionCleanup;
    current.acknowledge?.(false);
    session = undefined; gestures.sessionEnded();
    notifyDictationActive(false);
    sessionCleanup = available && current.targetKind !== "trial" ? command("active", { value: false, target: current.target }) : Promise.resolve();
    void sessionCleanup.catch(reportOperation);
    return sessionCleanup;
  };
  const finish = cancelled => {
    const current = session;
    if (!current) return;
    if (!current.recording) { if (cancelled) { send("cancel", current); clearSession(current); } return; }
    current.recording = false; current.acknowledge?.(false);
    notifyDictationActive(false);
    if (cancelled) { send("cancel", current); clearSession(current); }
    else if (platform === "darwin" && current.targetKind !== "trial") {
      void command("stopped", { target: current.target }).then(() => { if (session === current) send("stop", current); }).catch(reportOperation);
    } else send("stop", current);
  };
  const start = async ({ mode, generation, target }) => {
    await sessionCleanup;
    const discardTarget = () => platform === "darwin" && !target.setup ? command("discard", { target }) : Promise.resolve();
    if (session || gestures.generation !== generation) { await discardTarget(); return false; }
    const windows = getMainWindows();
    const own = platform === "darwin" ? (target.pid === ownerProcessId ? getFocusedMainWindow() : undefined) : windows.find(window => {
      const handle = window.getNativeWindowHandle();
      return (handle.length === 8 ? handle.readBigUInt64LE(0) : BigInt(handle.readUInt32LE(0))).toString() === target.foreground;
    });
    const window = target.setup ? setupWindow : own ?? (windows.includes(lastWindow) ? lastWindow : undefined) ?? getFocusedMainWindow() ?? windows[0];
    if (!window || window.isDestroyed()) { await discardTarget(); return false; }
    const mainRendererFocused = own && getFocusedWebContents()?.id === own.webContents.id;
    const current = session = { token: randomUUID(), window, senderId: window.webContents.id, mode, generation, target,
      targetKind: target.setup ? "trial" : mainRendererFocused ? "composer" : "external", recording: true };
    try { if (current.targetKind !== "trial") await command("active", { value: true, target }); }
    catch (reason) { clearSession(current); throw reason; }
    if (session !== current || !current.recording) return false;
    const accepted = await new Promise(resolve => {
      const timer = timers.setTimeout(() => {
        error = "The dictation renderer did not acknowledge its initiating session within 150ms.";
        current.acknowledge(false); if (session === current) finish(true); publish();
      }, 150);
      current.acknowledge = value => { timers.clearTimeout(timer); current.acknowledge = undefined; resolve(value); };
      send("start", current);
    });
    if (accepted && session === current && current.targetKind !== "trial") {
      notifyDictationActive(true);
    }
    return accepted && session === current;
  };
  const gestures = new DictationGestures({ getSession: () => session, start, confirm: generation => {
    if (session?.generation === generation && session.recording) send("confirm");
  }, stop: generation => { if (session?.generation === generation) finish(false); }, cancel: () => finish(true) }, timers, now);
  let recoveryTimer = null;
  let recoveryAttempts = 0;
  const resetAutoRecovery = () => {
    recoveryAttempts = 0;
    if (recoveryTimer) {
      timers.clearTimeout(recoveryTimer);
      recoveryTimer = null;
    }
  };
  const onInput = event => {
    if (event.kind === "listener") {
      listenerStatus = event.status;
      error = event.error || "";
      if (event.status === "ready") {
        resetAutoRecovery();
      } else {
        gestures.cancel();
      }
      publish();
      // NAT-12 / W10DW4-06: If macOS stopped the listener unexpectedly (not permission revoked),
      // schedule bounded exponential-backoff recheck() recovery (500ms -> 1s -> 2s -> 4s -> 8s -> 15s,
      // capped at maxRecoveryAttempts) so Secure Event Input never spins at 2x/sec forever.
      if (event.status === "stopped" && platform === "darwin" && !disposed
        && (configuration.holdHotkey || configuration.toggleHotkey)
        && !recoveryTimer && recoveryAttempts < maxRecoveryAttempts) {
        const delay = Math.min(recoveryMaxDelayMs, Math.max(10, recoveryBaseDelayMs) * (2 ** recoveryAttempts));
        recoveryAttempts += 1;
        recoveryTimer = timers.setTimeout(() => {
          recoveryTimer = null;
          if (!disposed) void api.recheck({ fromAutoRecovery: true }).catch(() => {});
        }, delay);
        recoveryTimer?.unref?.();
      }
      return;
    }
    if (event.kind === "input-error") { reportOperation(new Error(event.error)); return; }
    if (event.kind === "capture") {
      const window = getMainWindows().find(window => window.webContents.id === capturingOwner);
      if (!window) return;
      try { window.webContents.send("minicode:dictation:capture", { value: capturedMacShortcut(event) }); }
      catch (reason) { window.webContents.send("minicode:dictation:capture", { error: reason.message }); }
      return;
    }
    if (event.kind === "setup-key") {
      if (!setupFocused || !setupWindow?.isFocused()) return;
      if (event.phase === "down") void gestures.press("hold", { setup: true }).catch(reportOperation);
      else if (event.phase === "up") gestures.release("hold"); else gestures.cancelPress("hold");
      return;
    }
    if (event.kind === "escape") { gestures.cancel(); return; }
    if (event.kind !== "key" || suspendedOwners.size || setupFocused) return;
    if (event.phase === "down") {
      const press = async () => {
        try { await gestures.press(event.hotkey, event.target); }
        finally { if (platform === "darwin" && available) await command("discard", { target: event.target }); }
      };
      void press().catch(reportOperation);
    }
    else if (event.phase === "up") gestures.release(event.hotkey); else gestures.cancelPress(event.hotkey);
  };
  function reportOperation(reason) { error = reason.message; gestures.cancel(); publish(); }
  function fail(reason, worker = processHandle) {
    if (worker !== processHandle) return;
    processHandle = undefined; initialization = undefined;
    available = false; listenerStatus = "stopped"; error = reason.message;
    gestures.cancel(); gestures.reset();
    if (platform === "darwin") pauseMacRegistrations();
    for (const request of requests.values()) { timers.clearTimeout(request.timer); request.reject(reason); }
    requests.clear(); publish();
    worker?.kill();
  }
  const nativeRegistration = async values => {
    const result = await command("configure", { hold: parse(values.holdHotkey), toggle: parse(values.toggleHotkey) });
    listenerStatus = platform === "darwin" ? result.listenerStatus : "ready";
    if (platform === "darwin" && (values.holdHotkey || values.toggleHotkey) && listenerStatus !== "ready") {
      throw shortcutError("The dictation shortcut monitor did not become ready.", "shortcut-not-ready");
    }
  };
  async function applyRegistration(values) {
    if (platform === "darwin") {
      registrationInProgress = true;
      try {
        listenerStatus = "starting"; publish();
        await nativeRegistration(values);
        if (disposed) throw new Error("The dictation native runtime is shutting down.");
        registerMac(values);
      } catch (reason) {
        if (available && !disposed && (values.holdHotkey !== configuration.holdHotkey || values.toggleHotkey !== configuration.toggleHotkey)) {
          try { await nativeRegistration(configuration); }
          catch (rollback) { reason.message += " Restoring the previous dictation registration also failed: " + rollback.message; }
        }
        if (listenerStatus !== "ready") pauseMacRegistrations();
        error = reason.message; publish();
        throw reason;
      } finally { registrationInProgress = false; }
    } else await nativeRegistration(values);
  }
  async function initialize() {
    if (!["win32", "darwin"].includes(platform) || disposed) return snapshot();
    if (initialization) return initialization;
    initialization = (async () => {
      if (!configurationLoaded) {
        let loadedFromFile = null;
        if (fs.existsSync(file())) {
          const { value: loaded } = readJsonFileWithRecovery(file(), {
            fallback: () => ({ holdHotkey: "", toggleHotkey: "" }),
            validate: parsed => Boolean(parsed && typeof parsed === "object" && !Array.isArray(parsed)),
          });
          loadedFromFile = {
            holdHotkey: typeof loaded.holdHotkey === "string" ? loaded.holdHotkey : "",
            toggleHotkey: typeof loaded.toggleHotkey === "string" ? loaded.toggleHotkey : "",
          };
        }
        const fromKeymap = readKeymapHotkeys();
        if (fromKeymap) {
          configuration = deduplicateDictationPair(fromKeymap);
        } else if (loadedFromFile) {
          configuration = deduplicateDictationPair(loadedFromFile);
          if (configuration.holdHotkey || configuration.toggleHotkey) {
            syncKeymapHotkeys(configuration);
          }
        }
        configurationLoaded = true;
      }
      if (platform === "darwin" && !activationListenersAttached && typeof app?.on === "function") {
        activationListenersAttached = true;
        onMacActivation = () => {
          if (!disposed && (configuration.holdHotkey || configuration.toggleHotkey)) {
            void api.recheck().catch(() => {});
          }
        };
        app.on("activate", onMacActivation);
        app.on("browser-window-focus", onMacActivation);
      }
      const executable = platform === "darwin" ? helperPath ?? (app.isPackaged ? path.join(process.resourcesPath, "dictation", "dictation-macos") : path.join(__dirname, "dictation-runtime", "dictation-macos")) : "powershell.exe";
      const script = app.isPackaged ? path.join(process.resourcesPath, "dictation", "dictation-keyboard.ps1") : path.join(__dirname, "scripts", "dictation-keyboard.ps1");
      await new Promise((resolve, reject) => {
        let workerError = "";
        const worker = processHandle = spawnWorker(executable, platform === "darwin" ? [] : ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
        sessionCleanup = Promise.resolve();
        const readyTimer = timers.setTimeout(() => { const reason = new Error("The dictation native worker did not become ready within 5000ms."); reject(reason); fail(reason, worker); }, 5000);
        worker.stdin.on("error", reason => { timers.clearTimeout(readyTimer); reject(reason); fail(reason, worker); });
        worker.once("error", reason => { timers.clearTimeout(readyTimer); reject(reason); fail(reason, worker); });
        worker.once("exit", code => {
          timers.clearTimeout(readyTimer);
          const reason = new Error(workerError.trim() || "Dictation keyboard worker stopped (" + code + ")");
          reject(reason);
          if (!disposed) fail(reason, worker);
          else if (processHandle === worker) {
            for (const request of requests.values()) { timers.clearTimeout(request.timer); request.reject(reason); }
            requests.clear();
          }
          if (processHandle === worker) { processHandle = undefined; initialization = undefined; }
        });
        worker.stderr.on("data", chunk => { workerError += String(chunk); error = workerError.trim(); });
        createInterface({ input: worker.stdout }).on("line", line => {
          if (worker !== processHandle) return;
          let event;
          try { event = JSON.parse(line.replace(/^\uFEFF/, "")); }
          catch (reason) { timers.clearTimeout(readyTimer); reject(reason); fail(reason, worker); return; }
          if (event.kind === "ready") { timers.clearTimeout(readyTimer); listenerStatus = platform === "darwin" ? event.listenerStatus : "ready"; resolve(); }
          else if (event.id) {
            const request = requests.get(event.id); requests.delete(event.id); timers.clearTimeout(request?.timer);
            if (platform === "darwin" && event.listenerStatus) listenerStatus = event.listenerStatus;
            if (event.ok) request?.resolve(event.value); else request?.reject(Object.assign(new Error(event.error), { code: event.code }));
          } else onInput(event);
        });
      });
      if (disposed) return snapshot();
      available = true;
      try { await transition(() => applyRegistration(configuration)); error = ""; }
      catch (reason) { error = reason.message; }
      publish(); return snapshot();
    })().catch(reason => { error = reason.message; publish(); return snapshot(); });
    return initialization;
  }
  const api = {
    async get() { await initialize(); return snapshot(); },
    noteFocusedWindow(window) { if (getMainWindows().includes(window)) lastWindow = window; },
    async getSetup() {
      await initialize();
      if (platform !== "darwin" || !available) return { supported: false, holdHotkey: configuration.holdHotkey || "Fn", microphone: "unknown", inputMonitoring: "unavailable", accessibility: false };
      const native = await command("permissions", {}, 3000);
      return { supported: true, holdHotkey: configuration.holdHotkey || "Fn", microphone: systemPreferences.getMediaAccessStatus("microphone"), ...native };
    },
    async requestPermission(permission) {
      const before = await api.getSetup();
      if (!before.supported) throw new Error(error || "Global dictation setup is unavailable");
      if (permission === "microphone") {
        if (before.microphone !== "granted") await systemPreferences.askForMediaAccess("microphone");
        if (systemPreferences.getMediaAccessStatus("microphone") !== "granted") await shell.openExternal("x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone");
      } else if (permission === "inputMonitoring") {
        if (before.inputMonitoring !== "granted") await command("requestPermission", { permission });
        if ((await api.getSetup()).inputMonitoring !== "granted") await shell.openExternal("x-apple.systempreferences:com.apple.preference.security?Privacy_ListenEvent");
      } else if (permission === "accessibility") {
        if (!before.accessibility) await command("requestPermission", { permission });
        if (!(await api.getSetup()).accessibility) await shell.openExternal("x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility");
      } else throw new Error("Unsupported dictation permission: " + permission);
      return api.getSetup();
    },
    async openSetup(senderId) { const state = await api.getSetup(); if (!state.supported) throw new Error(error || "Global dictation setup is unavailable"); await openSetupWindow(senderId); },
    async enable() {
      const state = await api.getSetup();
      if (state.microphone !== "granted" || state.inputMonitoring !== "granted" || !state.accessibility) return { success: false, reason: "permissions-required" };
      try { await api.configure({ holdHotkey: state.holdHotkey }); return { success: true }; }
      catch (reason) { if (["shortcut-conflict", "shortcut-not-ready"].includes(reason.code)) return { success: false, reason: reason.code, error: reason.message }; throw reason; }
    },
    async configure(patch) {
      await initialize();
      if (!available) throw new Error(error || "Native dictation shortcuts are unavailable");
      return transition(async () => {
        if (disposed) throw new Error("The dictation native runtime is shutting down.");
        const next = { ...configuration, ...patch };
        const hold = parse(next.holdHotkey), toggle = parse(next.toggleHotkey);
        const key = platform === "darwin" ? "keyCode" : "vk";
        if (hold && toggle && hold[key] === toggle[key] && hold.modifiers === toggle.modifiers) throw shortcutError("The hold and single-tap shortcuts must be different", "shortcut-conflict");
        if (platform === "darwin" && (hold || toggle)) {
          const permissions = await api.getSetup();
          if (permissions.microphone !== "granted" || permissions.inputMonitoring !== "granted" || !permissions.accessibility) throw shortcutError("Allow Microphone, Input Monitoring, and Accessibility in dictation setup before enabling the shortcut.", "permissions-required");
        }
        gestures.cancel(); gestures.reset();
        await applyRegistration(next);
        try { atomicWriteTextSync(file(), JSON.stringify(next, null, 2)); }
        catch (reason) {
          try { if (!disposed) await applyRegistration(configuration); }
          catch (rollback) { reason.message += " Restoring the previous dictation registration also failed: " + rollback.message; }
          error = reason.message; publish(); throw reason;
        }
        configuration = next;
        syncKeymapHotkeys(next);
        error = ""; resetAutoRecovery(); publish(); return snapshot();
      });
    },
    async syncFromKeymap(keymap = {}, { replaceAll = true } = {}) {
      if (!keymap || typeof keymap !== "object") return snapshot();
      const hasHold = Object.hasOwn(keymap, "globalDictationHold");
      const hasToggle = Object.hasOwn(keymap, "globalDictationSingleTap");
      if (!replaceAll && !hasHold && !hasToggle) return snapshot();
      const normalizeEntry = (raw) => {
        if (typeof raw === "string") return raw.trim();
        if (Array.isArray(raw) && typeof raw[0] === "string") return raw[0].trim();
        return "";
      };
      const nextHold = hasHold
        ? normalizeEntry(keymap.globalDictationHold)
        : (replaceAll ? "" : configuration.holdHotkey);
      const nextToggle = hasToggle
        ? normalizeEntry(keymap.globalDictationSingleTap)
        : (replaceAll ? "" : configuration.toggleHotkey);
      if (["win32", "darwin"].includes(platform) && !configurationLoaded && (fs.existsSync(file()) || nextHold || nextToggle)) {
        await initialize();
      }
      if (nextHold === configuration.holdHotkey && nextToggle === configuration.toggleHotkey) {
        return snapshot();
      }
      return api.configure({ holdHotkey: nextHold, toggleHotkey: nextToggle });
    },
    async recheck(options = {}) {
      if (platform !== "darwin" || disposed || !configuration.holdHotkey && !configuration.toggleHotkey) return snapshot();
      if (!options?.fromAutoRecovery) {
        // Explicit user/window activation resets backoff budget for a fresh recovery attempt.
        resetAutoRecovery();
      }
      if (recovery) return recovery;
      recovery = (async () => {
        await initialize(); if (!available) return snapshot();
        return transition(async () => {
          if (disposed) return snapshot();
          const native = await command("permissions"); listenerStatus = native.listenerStatus;
          if (listenerStatus !== "ready") await applyRegistration(configuration);
          if (listenerStatus === "ready") resetAutoRecovery();
          error = ""; publish(); return snapshot();
        });
      })()
        .catch(reason => { error = reason.message; publish(); throw reason; }).finally(() => { recovery = undefined; });
      return recovery;
    },
    async suspend(senderId, value, source = "dictation") {
      const owner = senderId + ":" + source;
      if (value) suspendedOwners.add(owner); else suspendedOwners.delete(owner);
      if (value) { gestures.cancel(); gestures.reset(); }
      return transition(async () => {
        if (available && !disposed) {
          try {
            if (platform === "darwin") { if (suspendedOwners.size || setupFocused) pauseMacRegistrations(); else registerMac(configuration); }
            await command("suspend", { value: suspendedOwners.size > 0 || setupFocused });
          } catch (reason) { error = reason.message; publish(); throw reason; }
        }
      });
    },
    async captureShortcut(senderId, value) {
      if (platform !== "darwin") return;
      if (value) {
        if (capturingOwner !== undefined && capturingOwner !== senderId) throw new Error("Another MiniCode window is recording a dictation shortcut.");
        capturingOwner = senderId;
        try { await transition(() => command("capture", { value: true })); } catch (reason) { if (capturingOwner === senderId) capturingOwner = undefined; throw reason; }
      } else if (capturingOwner === senderId) { await transition(() => command("capture", { value: false })); if (capturingOwner === senderId) capturingOwner = undefined; }
    },
    async trialPress(senderId, value) {
      if (!setupWindow || setupWindow.webContents.id !== senderId || !setupFocused || !setupWindow.isFocused()) {
        throw new Error("The dictation trial no longer owns the focused setup window.");
      }
      if (value) await gestures.press("hold", { setup: true }); else gestures.release("hold");
    },
    trialCancel(senderId) {
      if (setupWindow?.webContents.id === senderId) { gestures.cancel(); gestures.reset(); }
    },
    setSetupWindow(window) { setupWindow = window; },
    async setSetupFocused(value) {
      setupFocused = value; gestures.cancel(); gestures.reset();
      return transition(async () => {
        if (!available || disposed) return;
        if (setupFocused) pauseMacRegistrations(); else registerMac(configuration);
        await command("suspend", { value: suspendedOwners.size > 0 || setupFocused });
        await command("setup", { value: setupFocused });
      });
    },
    started(senderId, token) {
      if (!session || session.token !== token || session.senderId !== senderId || !session.recording || !session.acknowledge) return false;
      session.acknowledge(true); return true;
    },
    async insert(senderId, token, text) {
      if (!session || session.token !== token || session.senderId !== senderId || session.recording || session.targetKind === "trial") return false;
      return command("insert", { target: session.target, text });
    },
    async complete(senderId, token) {
      if (!session || session.token !== token || session.senderId !== senderId) return;
      await clearSession(session);
    },
    releaseWindow(senderId) {
      for (const owner of suspendedOwners) if (owner.startsWith(senderId + ":")) suspendedOwners.delete(owner);
      const capturing = capturingOwner === senderId;
      if (capturing) capturingOwner = undefined;
      if (session?.senderId === senderId) { gestures.cancel(); gestures.reset(); }
      void transition(async () => {
        if (available && !disposed) {
          if (capturing) await command("capture", { value: false });
          try { if (platform === "darwin") { if (suspendedOwners.size || setupFocused) pauseMacRegistrations(); else registerMac(configuration); } }
          finally { await command("suspend", { value: suspendedOwners.size > 0 || setupFocused }); }
        }
      });
    },
    dispose() {
      if (disposal) return disposal;
      disposed = true;
      if (activationListenersAttached && onMacActivation && typeof app?.removeListener === "function") {
        app.removeListener("activate", onMacActivation);
        app.removeListener("browser-window-focus", onMacActivation);
      }
      activationListenersAttached = false;
      onMacActivation = null;
      if (recoveryTimer) { timers.clearTimeout(recoveryTimer); recoveryTimer = null; }
      notifyDictationActive(false);
      gestures.cancel(); gestures.reset();
      if (platform === "darwin") pauseMacRegistrations();
      setupWindow?.destroy();
      disposal = (async () => {
        const worker = processHandle;
        if (!worker) return;
        const closed = new Promise(resolve => worker.once("exit", resolve));
        try { await initialization; await nativeTransitions; await sessionCleanup; }
        finally {
          if (worker === processHandle) {
            try { await command("shutdown"); }
            finally { worker.stdin.end(); await closed; }
          } else await closed;
        }
      })().finally(() => { available = false; listenerStatus = "stopped"; publish(); });
      return disposal;
    },
  };
  return api;
}

module.exports = { createDictationHotkeys, parseDictationShortcut, capturedMacShortcut, toElectronMacAccelerator, DictationGestures };
