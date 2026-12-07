import { GitPreferencesSettings } from "./GitPreferencesSettings";
import { GithubConnection } from "./GithubConnection";

export const WorkspaceGitTab = ({ active = true, searchTarget }: { active?: boolean; searchTarget?: string }) => {
  const showGithubConnection = Boolean(searchTarget && /github/i.test(searchTarget));
  return (
    <>
      {showGithubConnection && <GithubConnection active={active} />}
      <GitPreferencesSettings active={active} searchTarget={searchTarget} />
    </>
  );
};
