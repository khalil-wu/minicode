import { useCallback, useEffect, useMemo, useState } from "react";
import { useI18n } from "../i18n";
import { useAppStore } from "../stores";
import { SelectMenu } from "../components/SelectMenu";
import {
  codeReviewInstanceOptions,
  defaultCodeReviewInstance,
  fetchCodeReviewInstances,
  normalizeCodeReviewInstance,
  type CodeReviewInstance,
} from "../lib/code-review-instances";
import { pushToast } from "./ToastContainer";

/**
 * Codex 26.1218.102019 Settings › Code Review › Preferences (settings.codeReview.appPreferences).
 * MiniCode keeps the Code Review choices in workbenchPreferences; this surface is their settings UI.
 * The instance selector lists the provider's public hostname plus connected instances reported by
 * `/api/code-review/instances`, and stores the chosen hostname in `codeReviewInstance`, which the
 * Code Review page uses as the workspace-prs target host.
 */
export function CodeReviewPreferences({ active = true }: { active?: boolean }) {
  const { t, formatMessage } = useI18n();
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
  const defaultHostname = defaultCodeReviewInstance(codeReviewProvider);
  const [instances, setInstances] = useState<CodeReviewInstance[]>([]);
  const [instancesLoading, setInstancesLoading] = useState(true);
  const [instancesError, setInstancesError] = useState(false);
  const [instancesReloadKey, setInstancesReloadKey] = useState(0);
  const [savingInstance, setSavingInstance] = useState(false);

  useEffect(() => {
    if (!active) return undefined;
    const controller = new AbortController();
    let current = true;
    setInstancesLoading(true);
    setInstancesError(false);
    fetchCodeReviewInstances(codeReviewProvider, controller.signal)
      .then((list) => {
        if (!current) return;
        setInstances(list);
      })
      .catch(() => {
        if (!current || controller.signal.aborted) return;
        setInstances([]);
        setInstancesError(true);
      })
      .finally(() => {
        if (current) setInstancesLoading(false);
      });
    return () => {
      current = false;
      controller.abort();
    };
  }, [active, codeReviewProvider, instancesReloadKey]);

  const instanceOptions = useMemo(
    () => codeReviewInstanceOptions(codeReviewProvider, instances),
    [codeReviewProvider, instances],
  );
  const selectedInstance = normalizeCodeReviewInstance(codeReviewInstance) || defaultHostname;
  const selectedOption = instanceOptions.find((option) => option.value === selectedInstance);

  const instanceLabel = formatMessage({ id: "settings.codeReview.instance.label", defaultMessage: "{provider} instance" }, { provider: providerName });
  const instanceDescription = instancesError
    ? formatMessage(
        { id: "settings.codeReview.instance.loadError", defaultMessage: "Unable to load connected {provider} instances" },
        { provider: providerName },
      )
    : formatMessage(
        { id: "settings.codeReview.instance.description", defaultMessage: "Choose {hostname} or a connected instance" },
        { hostname: defaultHostname },
      );
  const unavailableLabel = formatMessage({
    id: "settings.codeReview.instance.unavailable",
    defaultMessage: "Selected connection unavailable",
  });
  const retryLabel = formatMessage({ id: "settings.codeReview.retry", defaultMessage: "Retry" });
  const appPreferencesTitle = formatMessage({ id: "settings.codeReview.appPreferences.title", defaultMessage: "App preferences" });
  const providerLabel = formatMessage({ id: "settings.codeReview.provider.label", defaultMessage: "Review provider" });
  const openLinksLabel = formatMessage({ id: "settings.codeReview.githubLinks.label", defaultMessage: "Open review links in" });
  const copyLinksLabel = formatMessage({ id: "settings.codeReview.copyLinkTarget.label", defaultMessage: "Copy links from Code Review as" });
  const collapseTestFilesLabel = formatMessage({ id: "codeReview.collapseTestFilesByDefault", defaultMessage: "Collapse test files by default" });
  const collapseTestFilesDescription = formatMessage({
    id: "settings.codeReview.collapseTestFiles.description",
    defaultMessage: "Turn off to see test diffs expanded when you open a review",
  });
  const instructionsTitle = formatMessage({ id: "settings.codeReview.localInstructions.title", defaultMessage: "Review instructions" });
  const instructionsDescription = formatMessage({
    id: "settings.codeReview.localInstructions.description",
    defaultMessage: "Added to reviews you start in Code Review, across all repositories",
  });
  const instructionsPlaceholder = formatMessage({
    id: "settings.codeReview.localInstructions.placeholder",
    defaultMessage: "For example: I care most about the data model. Tell me where we might be overcomplicating things.",
  });

  const handleProviderChange = useCallback((value: string) => {
    const nextProvider = value === "gitlab" ? "gitlab" : "github";
    if (nextProvider === codeReviewProvider) return;
    const saved = setWorkbenchPreferences({
      codeReviewProvider: nextProvider,
      codeReviewInstance: defaultCodeReviewInstance(nextProvider),
    });
    if (!saved) {
      pushToast(formatMessage({
        id: "settings.codeReview.provider.saveError",
        defaultMessage: "Unable to save review provider",
      }), "error", 5000);
    }
  }, [codeReviewProvider, formatMessage, setWorkbenchPreferences]);

  const handleInstanceSelect = useCallback((value: string) => {
    const next = normalizeCodeReviewInstance(value);
    if (!next || next === selectedInstance) return;
    setSavingInstance(true);
    try {
      const saved = setWorkbenchPreferences({ codeReviewInstance: next });
      if (!saved) {
        pushToast(formatMessage({
          id: "settings.codeReview.instance.saveError",
          defaultMessage: "Unable to save {provider} instance",
        }, { provider: providerName }), "error", 5000);
      }
    } finally {
      setSavingInstance(false);
    }
  }, [formatMessage, providerName, selectedInstance, setWorkbenchPreferences]);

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
              onValueChange={handleProviderChange}
            >
              <option value="github">{formatMessage({ id: "settings.codeReview.provider.github", defaultMessage: "GitHub" })}</option>
              <option value="gitlab">{formatMessage({ id: "settings.codeReview.provider.gitlab", defaultMessage: "GitLab" })}</option>
            </SelectMenu>
          </div>
        </div>
        <div className="settings-row settings-row-compact">
          <div className="settings-row-copy">
            <div className="settings-row-title">{instanceLabel}</div>
            <div className="settings-row-description" data-testid="cr-instance-description">{instanceDescription}</div>
            {instancesError && (
              <button
                type="button"
                className="settings-text-button"
                data-testid="cr-instance-retry"
                disabled={!active}
                onClick={() => setInstancesReloadKey((key) => key + 1)}
              >
                {retryLabel}
              </button>
            )}
          </div>
          <div className="settings-row-control">
            <SelectMenu
              ariaLabel={instanceLabel}
              className="settings-select settings-select-regular settings-code-review-instance"
              align="end"
              menuWidth={280}
              value={selectedInstance}
              selectedLabel={selectedOption ? undefined : unavailableLabel}
              loading={instancesLoading}
              disabled={!active || instancesLoading || savingInstance}
              onValueChange={handleInstanceSelect}
            >
              {instanceOptions.map((option) => (
                <option key={option.key} value={option.value}>
                  {option.name
                    ? formatMessage(
                        { id: "settings.codeReview.instance.option", defaultMessage: "{hostname} — {name}" },
                        { hostname: option.hostname, name: option.name },
                      )
                    : option.hostname}
                </option>
              ))}
            </SelectMenu>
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
        <div className="settings-row settings-row-compact" id="code-review-collapse-test-files" data-settings-search-entry="code-review-collapse-test-files" tabIndex={-1}>
          <div className="settings-row-copy">
            <div className="settings-row-title">{collapseTestFilesLabel}</div>
            <div className="settings-row-description">{collapseTestFilesDescription}</div>
          </div>
          <div className="settings-row-control">
            <button
              type="button"
              className="settings-toggle"
              role="switch"
              aria-label={collapseTestFilesLabel}
              aria-checked={workbenchPreferences.codeReviewCollapseTestFiles}
              data-active={workbenchPreferences.codeReviewCollapseTestFiles}
              data-testid="cr-collapse-test-files-toggle"
              disabled={!active}
              onClick={() => {
                const saved = setWorkbenchPreferences({
                  codeReviewCollapseTestFiles: !workbenchPreferences.codeReviewCollapseTestFiles,
                });
                if (!saved) pushToast(t("保存失败"), "error", 5000);
              }}
            >
              <span />
            </button>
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
