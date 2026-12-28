import type { DesktopPetState } from "../desktop/runtime";
import { formatShortcutForDisplay } from "../lib/keyboard-shortcuts";

// PehK.t8 and PR6w.e3 read the same openAvatarOverlay binding. An older
// bridge omits the binding entirely. An explicit null means it was cleared.
export function companionShortcut(state: DesktopPetState | undefined): string | undefined {
  if (!state || state.openAvatarOverlayShortcutActive === false) return;
  if (state.openAvatarOverlayShortcutError && !state.openAvatarOverlayShortcutActive) return;
  const binding = state.openAvatarOverlayShortcut;
  if (binding === undefined) {
    return formatShortcutForDisplay(/Win|Linux/i.test(navigator.platform) ? "Super+Alt+P" : "Alt+Space");
  }
  if (binding) return formatShortcutForDisplay(binding.replaceAll("CommandOrControl", "Mod"));
}
