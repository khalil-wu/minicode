import { GitPreferencesSettings } from "./GitPreferencesSettings";

export const WorkspaceGitTab = ({ active = true }: { active?: boolean }) => (
  <GitPreferencesSettings active={active} />
);
