import { GitPreferencesSettings } from "./GitPreferencesSettings";
import { GithubConnection } from "./GithubConnection";

export const WorkspaceGitTab = ({ active = true }: { active?: boolean }) => {
  return (
    <>
      <GithubConnection active={active} />
      <GitPreferencesSettings active={active} />
    </>
  );
};
