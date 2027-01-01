import { isDesktop, openExternal } from "../desktop/runtime";
import { useI18n } from "../i18n";
import "./WorktreeOnboardingBanner.css";

// Codex desktop 49173, QsCr.k, jpg7.w and zC6l.u. Artwork from uUez and HXYy.
const helpUrl = "https://developers.openai.com/codex/app/worktrees";

function openWorktreeHelp() {
  if (isDesktop()) void openExternal(helpUrl);
  else window.open(helpUrl, "_blank", "noopener,noreferrer");
}

export function WorktreeOnboardingBanner({ wideMode, onNewWorktree, onDismiss }: {
  wideMode: boolean;
  onNewWorktree: () => void;
  onDismiss: () => void;
}) {
  const { formatMessage } = useI18n();
  return (
    <div className="worktree-onboarding" style={{ width: wideMode ? "var(--chat-wide-axis-width)" : "var(--chat-composer-axis-width)" }}>
      <aside role="status" data-testid="composer-worktree-suggestion-banner">
        <div className="worktree-onboarding-body">
          <div className="worktree-onboarding-visual">
            <svg aria-hidden="true" width="18" height="18" viewBox="0 0 20 20" fill="currentColor">
              <path d="M15.8 11.535c.367 0 .665.298.665.665v5a.665.665 0 0 1-.665.665h-5a.665.665 0 1 1 0-1.33h3.394l-3.565-3.564a.666.666 0 0 1 .942-.942l3.564 3.565V12.2c0-.367.298-.665.665-.665Zm0-9.4c.367 0 .665.298.665.665v5a.665.665 0 0 1-1.33 0V4.405l-5.128 5.128c-.323.324-.558.565-.842.74a2.668 2.668 0 0 1-.771.319c-.324.078-.662.073-1.12.073H1.93a.665.665 0 1 1 0-1.33h5.345c.52 0 .673-.005.809-.037.136-.033.266-.086.385-.16.12-.072.23-.177.598-.545l5.128-5.128H10.8a.665.665 0 0 1 0-1.33h5Z" />
            </svg>
          </div>
          <div className="worktree-onboarding-copy">
            <div className="worktree-onboarding-title">
              {formatMessage({ id: "composer.worktreeOnboardingBanner.title", defaultMessage: "Start another chat without disturbing your work" })}
            </div>
            <div>{formatMessage({ id: "composer.worktreeOnboardingBanner.description", defaultMessage: "A Git worktree gives your chat its own workspace" })}</div>
          </div>
        </div>
        <div className="worktree-onboarding-ctas">
          <div className="worktree-onboarding-actions">
            <button type="button" onClick={openWorktreeHelp}>
              {formatMessage({ id: "composer.worktreeOnboardingBanner.help", defaultMessage: "Learn more" })}
            </button>
            <button type="button" className="worktree-onboarding-primary" onClick={onNewWorktree}>
              {formatMessage({ id: "composer.worktreeOnboardingBanner.newWorktree", defaultMessage: "New worktree" })}
            </button>
            <button type="button" className="worktree-onboarding-dismiss" onClick={onDismiss}
              aria-label={formatMessage({ id: "composer.worktreeOnboardingBanner.dismissLabel", defaultMessage: "Dismiss worktree suggestion" })}>
              <svg aria-hidden="true" width="16" height="16" viewBox="0 0 21 21" fill="currentColor">
                <path d="M14.6549 5.57307C14.9283 5.2997 15.3718 5.2997 15.6451 5.57307C15.9185 5.84643 15.9185 6.28993 15.6451 6.5633L11.3903 10.8182L15.6451 15.0731L15.735 15.1834C15.9141 15.4551 15.8842 15.8242 15.6451 16.0633C15.4061 16.3024 15.0369 16.3322 14.7653 16.1531L14.6549 16.0633L10.4 11.8084L6.14515 16.0633C5.87178 16.3367 5.42828 16.3367 5.15492 16.0633C4.88155 15.7899 4.88155 15.3464 5.15492 15.0731L9.4098 10.8182L5.15492 6.5633L5.06507 6.45295C4.88597 6.18128 4.91584 5.81214 5.15492 5.57307C5.39399 5.33399 5.76313 5.30413 6.0348 5.48322L6.14515 5.57307L10.4 9.82795L14.6549 5.57307Z" />
              </svg>
            </button>
          </div>
        </div>
      </aside>
    </div>
  );
}
