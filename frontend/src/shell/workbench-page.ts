import { useAppStore } from "../stores";
import { getAutomationsPageState, useAutomationsPageState } from "../lib/automations-navigation";

interface WorkbenchPageState {
  appMode: string;
  settingsOpen: boolean;
  modelsOpen?: boolean;
  projectsOpen: boolean;
  skillsMarketplaceOpen: boolean;
}

export const isCodeWorkbenchPage = (state: WorkbenchPageState, automationsOpen = getAutomationsPageState().open) =>
  state.appMode === "code" && !state.settingsOpen && !state.modelsOpen
  && !state.projectsOpen && !state.skillsMarketplaceOpen && !automationsOpen;

export const useCodeWorkbenchPage = () => {
  const codePage = useAppStore(state => isCodeWorkbenchPage(state, false));
  const { open } = useAutomationsPageState();
  return codePage && !open;
};
