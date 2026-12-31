"use strict";

const REALTIME_VOICE_HOTKEY_CHANNEL = "minicode:realtimeVoice:hotkey";

/**
 * Desktop OS-global shortcut that starts voice chat from anywhere
 * (Codex 26.1218.102019 realtimeVoice command, shortcutScope "os-global").
 * The accelerator is registered with Electron globalShortcut; invoking it focuses the
 * focused (or first) main window and notifies its renderer to toggle realtime voice.
 */
class RealtimeVoiceHotkey {
  constructor({
    globalShortcut,
    getMainWindows = () => [],
    getFocusedMainWindow = () => null,
    logger = () => {},
  }) {
    this.globalShortcut = globalShortcut;
    this.getMainWindows = getMainWindows;
    this.getFocusedMainWindow = getFocusedMainWindow;
    this.logger = logger;
    this.registeredAccelerator = null;
    this.conflict = false;
    this.error = "";
    this.disposed = false;
  }

  normalize(accelerator) {
    return typeof accelerator === "string" ? accelerator.trim() : "";
  }

  unregister() {
    const current = this.registeredAccelerator;
    this.registeredAccelerator = null;
    if (!current) return;
    try {
      this.globalShortcut?.unregister?.(current);
    } catch (error) {
      this.logger(`[voice] failed to unregister realtime voice hotkey: ${error?.message || error}`);
    }
  }

  registerGlobalHotkey(accelerator) {
    if (this.disposed) return this.getState();
    const desired = this.normalize(accelerator);
    if (desired === this.registeredAccelerator && !this.error) return this.getState();
    const previous = this.registeredAccelerator;
    this.unregister();
    this.conflict = false;
    this.error = "";
    if (!desired) return this.getState();
    if (typeof this.globalShortcut?.register !== "function") {
      this.error = "unavailable";
      return this.getState();
    }
    try {
      const registered = this.globalShortcut.register(desired, () => this.trigger());
      if (!registered) {
        this.conflict = true;
        this.error = "conflict";
      } else {
        this.registeredAccelerator = desired;
      }
    } catch (error) {
      this.error = error?.message ? String(error.message) : String(error);
    }
    if (this.error && previous) {
      try {
        if (this.globalShortcut.register(previous, () => this.trigger())) {
          this.registeredAccelerator = previous;
        }
      } catch { /* keep previous unregistered */ }
    }
    return this.getState();
  }

  async registerGlobalHotkeyAsync(accelerator) {
    return this.registerGlobalHotkey(accelerator);
  }

  trigger() {
    if (this.disposed) return false;
    const windows = (this.getMainWindows() || []).filter(window => window && !window.isDestroyed?.());
    const focused = this.getFocusedMainWindow?.();
    const target = (focused && !focused.isDestroyed?.() ? focused : null) || windows[0] || null;
    if (!target) return false;
    try {
      if (target.isMinimized?.()) target.restore?.();
      if (target.isVisible && !target.isVisible()) target.show?.();
      target.focus?.();
      target.webContents?.send?.(REALTIME_VOICE_HOTKEY_CHANNEL, {
        accelerator: this.registeredAccelerator,
        timestamp: Date.now(),
      });
      return true;
    } catch (error) {
      this.logger(`[voice] failed to dispatch realtime voice hotkey: ${error?.message || error}`);
      return false;
    }
  }

  getState() {
    return {
      accelerator: this.registeredAccelerator,
      registered: Boolean(this.registeredAccelerator),
      conflict: this.conflict,
      error: this.error,
    };
  }

  dispose() {
    this.disposed = true;
    this.unregister();
  }
}

module.exports = { RealtimeVoiceHotkey, REALTIME_VOICE_HOTKEY_CHANNEL };
