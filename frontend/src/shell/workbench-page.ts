import { useAppStore } from "../stores";
import { getAutomationsPageState, useAutomationsPageState } from "../lib/automations-navigation";
import { getCodeReviewRoute, useCodeReviewRoute } from "../lib/code-review-navigation";

interface WorkbenchPageState {
  appMode: string;
  settingsOpen: boolean;
  modelsOpen?: boolean;
  projectsOpen: boolean;
  skillsMarketplaceOpen: boolean;
}

export const isCodeWorkbenchPage = (
  state: WorkbenchPageState,
  automationsOpen = getAutomationsPageState().open,
  codeReviewOpen = getCodeReviewRoute().open,
) =>
  state.appMode === "code" && !state.settingsOpen && !state.modelsOpen
  && !state.projectsOpen && !state.skillsMarketplaceOpen && !automationsOpen && !codeReviewOpen;

export const useCodeWorkbenchPage = () => {
  const codePage = useAppStore(state => isCodeWorkbenchPage(state, false, false));
  const { open: automationsOpen } = useAutomationsPageState();
  const { open: codeReviewOpen } = useCodeReviewRoute();
  return codePage && !automationsOpen && !codeReviewOpen;
};
