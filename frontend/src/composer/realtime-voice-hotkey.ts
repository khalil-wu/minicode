import { useEffect } from "react";
import { desktop } from "../desktop/runtime";
import { matchesShortcut } from "../lib/keyboard-shortcuts";
import { openSettings } from "../lib/settings-navigation";
import { useAppStore } from "../stores";
import { realtimeController } from "./realtime-controller";

/**
 * Start (or end) realtime voice chat from the desktop-global "Voice chat hotkey"
 * (Codex 26.1218.102019 realtimeVoice command, shortcutScope "os-global").
 */
export function triggerRealtimeVoiceHotkey(): void {
  const call = realtimeController.getSnapshot();
  if (call.phase === "starting") return;
  if (call.phase === "active") {
    void realtimeController.stop();
    return;
  }
  const state = useAppStore.getState();
  const capability = state.runtimeCapabilities?.realtime;
  const capable = Boolean(
    capability?.enabled
    && capability.configured
    && capability.transports.includes("websocket")
    && typeof navigator.mediaDevices?.getUserMedia === "function"
    && typeof AudioContext !== "undefined"
    && typeof AudioWorkletNode !== "undefined",
  );
  if (!capability || !capable) {
    openSettings("voice");
    return;
  }
  if (state.pendingConversationSwitchId) return;
  void realtimeController.start(capability);
}

export function useRealtimeVoiceHotkey(enabled = true): void {
  useEffect(() => {
    if (!enabled) return undefined;
    const api = desktop()?.realtimeVoice;
    const stopDesktopListener = api?.onHotkey?.(() => {
      triggerRealtimeVoiceHotkey();
    });
    // Web fallback (no desktop globalShortcut): listen for the recorded chord inside the page.
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      const binding = useAppStore.getState().workbenchPreferences.voiceRealtimeHotkey;
      if (!binding || !matchesShortcut(event, binding)) return;
      event.preventDefault();
      triggerRealtimeVoiceHotkey();
    };
    if (!api?.onHotkey) window.addEventListener("keydown", onKeyDown, true);
    return () => {
      stopDesktopListener?.();
      if (!api?.onHotkey) window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [enabled]);
}
