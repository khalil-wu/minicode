import { consumeMarketplaceReturnFocus, openSettings } from "../lib/settings-navigation";
import { useAppStore } from "../stores";

export function returnFromMarketplace(): boolean {
  const {
    skillsMarketplaceOpen,
    skillsMarketplaceReturnTarget: returnTarget,
    skillsMarketplaceReturnSettingsTab: returnSettingsTab,
    skillsMarketplaceTab: tab,
    toggleSkillsMarketplace,
  } = useAppStore.getState();
  if (!skillsMarketplaceOpen) return false;
  const targetTab = returnSettingsTab ?? tab;
  const captured = consumeMarketplaceReturnFocus();
  const returningToSettings = returnTarget === "settings";
  toggleSkillsMarketplace();
  if (returningToSettings) {
    openSettings(targetTab, {
      returnFocus: captured
        ? {
            tab: captured.tab ?? targetTab,
            element: captured.element,
            selector: captured.selector,
            fallbackSelector: captured.fallbackSelector,
          }
        : {
            tab: targetTab,
            element: null,
            selector:
              targetTab === "computerUse"
                ? '[data-settings-tab="computerUse"] .settings-computer-use-plugin-details:not(:disabled)'
                : undefined,
            fallbackSelector: `[data-settings-tab="${targetTab}"] button:not(:disabled), [data-settings-tab="${targetTab}"] input:not(:disabled), [data-settings-tab="${targetTab}"] select:not(:disabled)`,
          },
    });
  }
  return returningToSettings;
}
