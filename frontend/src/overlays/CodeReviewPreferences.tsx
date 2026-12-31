import { useI18n } from "../i18n";
import { useAppStore } from "../stores";
import { SelectMenu } from "../components/SelectMenu";

/**
 * Codex 26.1218.102019 Settings › Code Review › Preferences (settings.codeReview.appPreferences).
 * MiniCode keeps the Code Review choices in workbenchPreferences; this surface is their settings UI.
 */
export function CodeReviewPreferences({ active = true }: { active?: boolean }) {
  const { formatMessage } = useI18n();
  const workbenchPreferences = useAppStore((state) => state.workbenchPreferences);
  const setWorkbenchPreferences = useAppStore((state) => state.setWorkbenchPreferences);
  const {
    codeReviewProvider,
    codeReviewInstance,
    codeReviewOpenLinksIn,
    codeReviewCopyLinksAs,
    codeReviewLocalInstructions,
  } = workbenchPreferences;
  const providerName = formatMessage({
    id: codeReviewProvider === "gitlab" ? "settings.codeReview.provider.gitlab" : "settings.codeReview.provider.github",
    defaultMessage: codeReviewProvider === "gitlab" ? "GitLab" : "GitHub",
  });
  const hostname = codeReviewProvider === "gitlab" ? "gitlab.com" : "github.com";
  const appPreferencesTitle = formatMessage({ id: "settings.codeReview.appPreferences.title", defaultMessage: "App preferences" });
  const providerLabel = formatMessage({ id: "settings.codeReview.provider.label", defaultMessage: "Review provider" });
  const instanceLabel = formatMessage({ id: "settings.codeReview.instance.label", defaultMessage: "{provider} instance" }, { provider: providerName });
  const instanceDescription = formatMessage(
    { id: "settings.codeReview.instance.description", defaultMessage: "Choose {hostname} or a connected instance" },
    { hostname },
  );
  const openLinksLabel = formatMessage({ id: "settings.codeReview.githubLinks.label", defaultMessage: "Open review links in" });
  const copyLinksLabel = formatMessage({ id: "settings.codeReview.copyLinkTarget.label", defaultMessage: "Copy links from Code Review as" });
  const instructionsTitle = formatMessage({ id: "settings.codeReview.localInstructions.title", defaultMessage: "Review instructions" });
  const instructionsDescription = formatMessage({
    id: "settings.codeReview.localInstructions.description",
    defaultMessage: "Added to reviews you start in Code Review, across all repositories",
  });
  const instructionsPlaceholder = formatMessage({
    id: "settings.codeReview.localInstructions.placeholder",
    defaultMessage: "For example: I care most about the data model. Tell me where we might be overcomplicating things.",
  });

  return (
    <section className="settings-group settings-code-review-preferences" aria-label={appPreferencesTitle}>
      <h3 className="settings-group-title">{appPreferencesTitle}</h3>
      <div className="settings-card">
        <div className="settings-row settings-row-compact">
          <div className="settings-row-copy">
            <div className="settings-row-title">{providerLabel}</div>
          </div>
          <div className="settings-row-control">
            <SelectMenu
              ariaLabel={providerLabel}
              className="settings-select settings-select-regular"
              align="end"
              menuWidth={200}
              value={codeReviewProvider}
              disabled={!active}
              onValueChange={(value) => setWorkbenchPreferences({ codeReviewProvider: value === "gitlab" ? "gitlab" : "github" })}
            >
              <option value="github">{formatMessage({ id: "settings.codeReview.provider.github", defaultMessage: "GitHub" })}</option>
              <option value="gitlab">{formatMessage({ id: "settings.codeReview.provider.gitlab", defaultMessage: "GitLab" })}</option>
            </SelectMenu>
          </div>
        </div>
        <div className="settings-row settings-row-compact">
          <div className="settings-row-copy">
            <div className="settings-row-title">{instanceLabel}</div>
            <div className="settings-row-description">{instanceDescription}</div>
          </div>
          <div className="settings-row-control">
            <input
              className="settings-input settings-code-review-instance"
              aria-label={instanceLabel}
              value={codeReviewInstance}
              disabled={!active}
              spellCheck={false}
              onChange={(event) => setWorkbenchPreferences({ codeReviewInstance: event.target.value })}
            />
          </div>
        </div>
        <div className="settings-row settings-row-compact">
          <div className="settings-row-copy">
            <div className="settings-row-title">{openLinksLabel}</div>
          </div>
          <div className="settings-row-control">
            <SelectMenu
              ariaLabel={openLinksLabel}
              className="settings-select settings-select-regular"
              align="end"
              menuWidth={220}
              value={codeReviewOpenLinksIn}
              disabled={!active}
              onValueChange={(value) => setWorkbenchPreferences({
                codeReviewOpenLinksIn: value === "code-review" ? "code-review" : value === "provider" ? "provider" : "browser-settings",
              })}
            >
              <option value="browser-settings">
                {formatMessage({ id: "settings.codeReview.reviewLinks.followBrowserSettings", defaultMessage: "Follow browser settings" })}
              </option>
              <option value="code-review">
                {formatMessage({ id: "settings.codeReview.githubLinks.codeReviewTab", defaultMessage: "Code Review tab" })}
              </option>
              <option value="provider">
                {formatMessage({ id: "settings.codeReview.reviewLinks.providerWebsite", defaultMessage: "Provider website" })}
              </option>
            </SelectMenu>
          </div>
        </div>
        <div className="settings-row settings-row-compact">
          <div className="settings-row-copy">
            <div className="settings-row-title">{copyLinksLabel}</div>
          </div>
          <div className="settings-row-control">
            <SelectMenu
              ariaLabel={copyLinksLabel}
              className="settings-select settings-select-regular"
              align="end"
              menuWidth={220}
              value={codeReviewCopyLinksAs}
              disabled={!active}
              onValueChange={(value) => setWorkbenchPreferences({ codeReviewCopyLinksAs: value === "provider" ? "provider" : "app" })}
            >
              <option value="app">
                {formatMessage({ id: "settings.codeReview.copyLinkTarget.chatgpt", defaultMessage: "ChatGPT link" })}
              </option>
              <option value="provider">
                {formatMessage({ id: "settings.codeReview.copyLinkTarget.provider", defaultMessage: "Provider link" })}
              </option>
            </SelectMenu>
          </div>
        </div>
        <div className="settings-row settings-row-compact">
          <div className="settings-row-copy" style={{ maxWidth: "44%" }}>
            <div className="settings-row-title">{instructionsTitle}</div>
            <div className="settings-row-description">{instructionsDescription}</div>
          </div>
          <div className="settings-row-control" style={{ flex: 1, minWidth: 0 }}>
            <textarea
              className="settings-input settings-code-review-instructions"
              aria-label={instructionsTitle}
              placeholder={instructionsPlaceholder}
              rows={4}
              value={codeReviewLocalInstructions}
              disabled={!active}
              onChange={(event) => setWorkbenchPreferences({ codeReviewLocalInstructions: event.target.value })}
              style={{ width: "100%", resize: "vertical", minHeight: 88 }}
            />
          </div>
        </div>
      </div>
    </section>
  );
}
