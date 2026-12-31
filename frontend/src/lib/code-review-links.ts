import { formatSourceMessage, getAppLocale } from "../i18n";
import { useAppStore } from "../stores";
import { desktop, isDesktop, openExternal } from "../desktop/runtime";
import { copyText } from "./clipboard";
import { isSafeHttpUrl, openCodeReview, parsePullRequestUrl } from "./code-review-navigation";
import { openPreferredWebLink } from "./open-preferred-target";

/** Codex 26.1218.102019 settings.codeReview.reviewLinks / copyLinkTarget behavior. */
export type CodeReviewOpenLinksIn = "browser-settings" | "code-review" | "provider";
export type CodeReviewCopyLinksAs = "app" | "provider";

/** Deep link understood by desktop/deep-link.js host "review" with a PR URL. */
export function codeReviewAppLink(providerUrl: string): string {
  return `minicode://review?pr=${encodeURIComponent(providerUrl)}`;
}

export function codeReviewLinkForCopy(providerUrl: string): string {
  const preference = useAppStore.getState().workbenchPreferences.codeReviewCopyLinksAs;
  return preference === "provider" ? providerUrl : codeReviewAppLink(providerUrl);
}

/**
 * Follow the "Open review links in" preference:
 * - browser-settings: follow the user's normal browser link target (in-app browser / external browser)
 * - provider: open the provider website in the system browser
 * - code-review: open the pull request inside the Code Review view (PR links only; other links follow browser settings)
 */
export async function openCodeReviewLink(url: string): Promise<boolean> {
  if (!url || !isSafeHttpUrl(url)) return false;
  const preference = useAppStore.getState().workbenchPreferences.codeReviewOpenLinksIn;
  if (preference === "code-review") {
    const prRef = parsePullRequestUrl(url);
    if (prRef) {
      openCodeReview({ prRef, initialNumber: prRef.number });
      return true;
    }
  }
  if (preference === "provider") {
    if (isDesktop() && desktop()?.openExternal) {
      await openExternal(url);
      return true;
    }
    window.open(url, "_blank", "noopener");
    return true;
  }
  return openPreferredWebLink(url);
}

/** Follow the "Copy links from Code Review as" preference and copy the link. */
export async function copyCodeReviewLink(providerUrl: string): Promise<boolean> {
  if (!providerUrl || !isSafeHttpUrl(providerUrl)) return false;
  const preference = useAppStore.getState().workbenchPreferences.codeReviewCopyLinksAs;
  const locale = getAppLocale();
  const link = preference === "provider" ? providerUrl : codeReviewAppLink(providerUrl);
  const successMessage = preference === "provider"
    ? formatSourceMessage(locale, { id: "codeReview.originalLinkCopied", defaultMessage: "Original link copied" })
    : formatSourceMessage(locale, { id: "codeReview.siteLinkCopied", defaultMessage: "{site} link copied" }, { site: "MiniCode" });
  return copyText(link, preference === "provider" ? "Pull Request URL" : "MiniCode review link", successMessage);
}
