import { openSettings } from "../lib/settings-navigation";
import { useAppStore } from "../stores";
import type { UISlice } from "../stores/types";

export function browserSettings(section: UISlice["browserSettingsSection"] = "general") {
  useAppStore.getState().setBrowserSettingsSection(section);
  openSettings("browser");
}
