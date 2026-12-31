import { useCallback, useState } from "react";
import { useI18n } from "../i18n";
import { useAppStore } from "../stores";
import { X } from "../lib/icons";
import { openSettings } from "../lib/settings-navigation";
import { visitNavigationRoot } from "../lib/page-navigation";
import {
  resolveComposerTip,
  readDismissedComposerTips,
  writeDismissedComposerTips,
} from "./composer-tips";
import "./ComposerTip.css";

/**
 * Codex 26.1218.102019 composer tip row (`aside[role=status]` with TIP badge, content,
 * dotted-underline action and hover-revealed dismiss button). Controlled by the
 * General › "Show educational tips" preference (`showEducationalTips`).
 */
export function ComposerTip({
  wideMode,
  onPrefill,
}: {
  wideMode: boolean;
  onPrefill: (prompt: string) => void;
}) {
  const { formatMessage } = useI18n();
  const showEducationalTips = useAppStore((state) => state.workbenchPreferences.showEducationalTips);
  const [dismissed, setDismissed] = useState<string[]>(() => readDismissedComposerTips());
  const tip = useAppStore((state) => {
    if (state.isStreaming || state.pendingConversationSwitchId || state.activeConversationDraftId) return null;
    const last = state.messages.at(-1);
    if (last?.role !== "assistant" || last.isStreaming || (last.terminalStatus && last.terminalStatus !== "completed")) return null;
    return resolveComposerTip(state.inConversationBeacon, state.conversationId, last.id);
  });
  const dismiss = useCallback((tipId: string) => {
    setDismissed((previous) => {
      const next = previous.includes(tipId) ? previous : [...previous, tipId];
      writeDismissedComposerTips(next);
      return next;
    });
  }, []);
  if (!showEducationalTips || !tip || dismissed.includes(tip.id)) return null;

  const openMarketplaceTab = (tab: "skills" | "plugins") => {
    const state = useAppStore.getState();
    if (state.skillsMarketplaceOpen) {
      useAppStore.setState({
        skillsMarketplaceTab: tab,
        skillsMarketplaceSelectedPluginId: null,
        skillsMarketplaceSelectedCategoryId: null,
      });
    } else {
      state.toggleSkillsMarketplace("app", tab);
    }
  };

  const runAction = () => {
    dismiss(tip.id);
    switch (tip.action) {
      case "prefill":
        onPrefill(formatMessage({ id: tip.promptId!, defaultMessage: tip.promptDefault ?? "" }));
        break;
      case "skills":
        openMarketplaceTab("skills");
        break;
      case "plugins":
        openMarketplaceTab("plugins");
        break;
      case "computerUse":
        openSettings("computerUse");
        break;
      case "automations":
        visitNavigationRoot("automations");
        break;
    }
  };

  const badge = formatMessage({ id: "composerTips.badge", defaultMessage: "TIP" });
  const content = formatMessage({ id: tip.contentId, defaultMessage: tip.contentDefault });
  const actionLabel = formatMessage({ id: tip.actionLabelId, defaultMessage: tip.actionLabelDefault });
  const dismissLabel = formatMessage({ id: "composerTips.dismiss", defaultMessage: "Dismiss tip" });

  return (
    <aside
      className="composer-tip"
      role="status"
      aria-live="polite"
      data-testid="composer-tip"
      data-tip-id={tip.id}
      style={{ width: wideMode ? "var(--chat-wide-axis-width)" : "var(--chat-composer-axis-width)" }}
    >
      <div className="composer-tip-row">
        <span className="composer-tip-badge">{badge}</span>
        <span className="composer-tip-copy">
          <span className="composer-tip-content">{content}</span>
          <button type="button" className="composer-tip-action" data-testid="composer-tip-action" onClick={runAction}>
            {actionLabel}
          </button>
        </span>
        <button
          type="button"
          className="composer-tip-dismiss"
          data-testid="composer-tip-dismiss"
          aria-label={dismissLabel}
          onClick={() => dismiss(tip.id)}
        >
          <X size={16} aria-hidden="true" />
        </button>
      </div>
    </aside>
  );
}
