"use strict";

function createPopoutWindow({ globalShortcut, preferences, createNewWindow, getFocusedMainWindow,
  getWindowRecord, getWindowMenuState, focusMainWindow, onError }) {
  let window = null;
  let creating = null;
  let registeredShortcut = null;
  let lastWindow = null;
  const toggle = async () => {
    const focused = getFocusedMainWindow();
    const source = focused?.isFocused() ? focused : lastWindow && !lastWindow.isDestroyed() ? lastWindow : focused;
    if (source && getWindowMenuState(source)?.shortcutRecording) return;
    if (window && !window.isDestroyed()) {
      if (window.isVisible() && window.isFocused()) window.hide();
      else focusMainWindow(window);
      return;
    }
    if (creating) return creating;
    const owner = source ? getWindowRecord(source) : null;
    const workspaceRoot = preferences.getPreferences().popoutWindowProjectlessDefault
      ? "" : source && getWindowMenuState(source)?.workspaceRoot || "";
    creating = createNewWindow({ windowOwnerId: "popout", popout: true, initialWorkspaceRoot: workspaceRoot,
      restoreLastConversation: true, ...(owner?.remoteHostId ? { remoteHostId: owner.remoteHostId, runtime: owner.runtime } : {}) })
      .then(value => { window = value; window.once("closed", () => { window = null; }); focusMainWindow(window); return window; })
      .finally(() => { creating = null; });
    return creating;
  };
  const callback = () => { void toggle().catch(onError); };
  const isPopoutWindow = (candidate) => Boolean(candidate && window && candidate === window && !window.isDestroyed?.());
  const setAlwaysOnTop = (flag, level = "floating") => {
    if (!window || window.isDestroyed?.()) return false;
    const pinned = Boolean(flag);
    if (typeof window.setAlwaysOnTop === "function") {
      if (pinned) window.setAlwaysOnTop(true, level);
      else window.setAlwaysOnTop(false);
    }
    return typeof window.isAlwaysOnTop === "function" ? Boolean(window.isAlwaysOnTop()) : pinned;
  };
  const returnToMain = async ({ sourceWindow = null, conversationId = null, dispatchToMain = null } = {}) => {
    const popoutWin = sourceWindow && isPopoutWindow(sourceWindow) ? sourceWindow : (window && !window.isDestroyed?.() ? window : null);
    let targetMain = lastWindow && !lastWindow.isDestroyed?.() && lastWindow !== popoutWin ? lastWindow : null;
    if (!targetMain) {
      const focused = getFocusedMainWindow?.();
      if (focused && !focused.isDestroyed?.() && focused !== popoutWin) {
        targetMain = focused;
      }
    }
    if (!targetMain) {
      targetMain = await createNewWindow({
        restoreLastConversation: !conversationId,
        ...(conversationId ? { conversationId } : {}),
      });
    } else if (conversationId && typeof dispatchToMain === "function") {
      dispatchToMain(targetMain, { kind: "conversation", conversationId });
    }
    focusMainWindow(targetMain);
    if (popoutWin && !popoutWin.isDestroyed?.()) {
      popoutWin.hide?.();
    }
    return true;
  };
  return {
    toggle,
    isPopoutWindow,
    setAlwaysOnTop,
    returnToMain,
    noteFocusedWindow(value) {
      if (value && value !== window) lastWindow = value;
    },
    initialize() {
      const shortcut = preferences.getPreferences().popoutWindowShortcut;
      if (shortcut === registeredShortcut) return;
      if (shortcut && !globalShortcut.register(shortcut, callback)) throw new Error(`Popout shortcut is already in use: ${shortcut}`);
      registeredShortcut = shortcut;
    },
    update(patch) {
      const next = patch.popoutWindowShortcut;
      if (next === registeredShortcut) return preferences.setPreferences(patch);
      if (next && !globalShortcut.register(next, callback)) throw new Error(`Popout shortcut is already in use: ${next}`);
      let result;
      try { result = preferences.setPreferences(patch); }
      catch (error) { if (next) globalShortcut.unregister(next); throw error; }
      if (registeredShortcut) globalShortcut.unregister(registeredShortcut);
      registeredShortcut = next;
      return result;
    },
    dispose() { if (registeredShortcut) globalShortcut.unregister(registeredShortcut); registeredShortcut = null; },
  };
}

module.exports = { createPopoutWindow };
