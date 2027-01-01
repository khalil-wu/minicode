import { useEffect, useState } from "react";
import { desktop } from "../desktop/runtime";
import { readChromiumExtensionStatuses } from "../desktop/chromium-extensions";
import { useI18n } from "../i18n";
import { useAppStore } from "../stores";
import type { AppStore } from "../stores/types";
import { X } from "../lib/icons";
import { openSettings, publishPluginDeepLink } from "../lib/settings-navigation";
import { currentNewConversationOptions } from "../lib/new-conversation";
import { visitNavigationRoot } from "../lib/page-navigation";
import { requestAutomationCreation, subscribeSchedulerChanges } from "../lib/automations-navigation";
import { commandResultSucceeded, sendClientCommandAwaitResult } from "../protocol/ws-outbox";
import { resolveComposerTip, type InConversationBeacon } from "./composer-tips";
import { composerPluginReference, composerSkillReference, type InlineComposerReference } from "./composer-references";
import { useComposerPlugins } from "./useComposerPlugins";
import "./ComposerTip.css";

function selectTip(state: AppStore) {
  if (!state.workbenchPreferences.showEducationalTips || state.isStreaming
    || state.pendingConversationSwitchId || state.activeConversationDraftId) return null;
  const last = state.messages.at(-1);
  if (last?.role !== "assistant" || last.isStreaming || (last.terminalStatus && last.terminalStatus !== "completed")) return null;
  const tip = resolveComposerTip(state.inConversationBeacon, state.conversationId, last.id);
  if (tip?.action === "work-mode" && state.appMode !== "chat") return null;
  if ((tip?.action === "automations" || tip?.pluginId || tip?.skillName || tip?.id === "computer-use")
    && !state.isConnected) return null;
  return tip?.action === "prefill" && !state.composerDraftsReady ? null : tip;
}

// V4Zd / IfzY / xY9C. Never query system permissions or browser profiles
// for an unrelated tip. Results belong to the exact placement that asked.
function useDesktopTipEligibility(id: string | undefined, placement: InConversationBeacon | undefined) {
  const offer = id === "browser-use" || id === "notifications" ? placement : undefined;
  const [eligible, setEligible] = useState<InConversationBeacon>();
  useEffect(() => {
    setEligible(undefined);
    const api = desktop();
    if (!offer || !api) return;
    if (id === "browser-use" && !api.chromiumBrowser) return;
    if (id === "notifications" && (api.notificationPermissionsSupported === false
      || !api.getNotificationPermissionStatus || !api.openNotificationSettings)) return;

    let revision = 0;
    let checkedAt = 0;
    const refresh = async () => {
      if (id === "browser-use" && checkedAt && Date.now() - checkedAt < 5000) return;
      const request = ++revision;
      try {
        const show = id === "notifications"
          ? await api.getNotificationPermissionStatus!() === "disabled"
          : (await readChromiumExtensionStatuses(api.chromiumBrowser))
            .every(([, status]) => status.installedExtensionId == null);
        if (request !== revision) return;
        checkedAt = Date.now();
        setEligible(show ? offer : undefined);
      } catch { /* An unavailable permission service cannot prove notifications are disabled. */ }
    };
    void refresh();
    window.addEventListener("focus", refresh);
    return () => { revision++; window.removeEventListener("focus", refresh); };
  }, [id, offer]);
  return !offer || offer === eligible;
}

// 49173 V4Zd checks hasAutomations === false, including other workspaces.
// Don't infer an empty directory from missing data or from the current thread.
function useFirstTaskEligibility(offer: InConversationBeacon | undefined) {
  const [eligible, setEligible] = useState<InConversationBeacon>();
  useEffect(() => {
    setEligible(undefined);
    if (!offer) return;
    let revision = 0;
    const refresh = async () => {
      const request = ++revision;
      setEligible(undefined);
      try {
        const result = await sendClientCommandAwaitResult(
          { type: "scheduler.list", scheduler_scope: "global" }, "scheduler.list", { silent: true },
        );
        if (request === revision && commandResultSucceeded(result)
          && Array.isArray(result.data?.tasks) && !result.data.tasks.length) setEligible(offer);
      } catch { /* Wait for a scheduler change or reconnect. */ }
    };
    const unsubscribe = subscribeSchedulerChanges(refresh);
    void refresh();
    return () => { revision++; unsubscribe(); };
  }, [offer]);
  return !offer || eligible === offer;
}

/**
 * Codex 26.1218.102019 composer tip row (`aside[role=status]` with TIP badge, content,
 * dotted-underline action and hover-revealed dismiss button). Controlled by the
 * General › "Show educational tips" preference (`showEducationalTips`).
 */
export function ComposerTip({
  wideMode,
  onPrefill,
  onStartVoice,
}: {
  wideMode: boolean;
  onStartVoice?: () => void;
  onPrefill: (prompt: string, reference?: InlineComposerReference) => void;
}) {
  const { formatMessage, locale, t } = useI18n();
  const placement = useAppStore(state => state.inConversationBeacon);
  const tip = useAppStore(selectTip);
  const eligible = useFirstTaskEligibility(tip?.id === "scheduled-tasks" ? placement : undefined);
  const desktopEligible = useDesktopTipEligibility(tip?.id, placement);
  const needsPlugins = Boolean(tip?.pluginId || tip?.id === "computer-use");
  const workspace = useAppStore(state => needsPlugins || tip?.skillName ? state.workingDirectory : "");
  const inventory = useComposerPlugins(needsPlugins, workspace);
  const selectSkill = (state: AppStore) => tip?.skillName ? state.availableSkills.find(skill =>
    skill.name.toLowerCase() === tip.skillName && skill.user_invocable !== false && skill.plugin_enabled !== false) : undefined;
  const skill = useAppStore(selectSkill);
  if (!tip || !placement || !eligible || !desktopEligible || (tip.skillName && !skill)) return null;
  if (tip.action === "voice-chat" && !onStartVoice) return null;
  if (needsPlugins && (inventory.loading || inventory.error)) return null;
  if (tip.id === "computer-use" && inventory.plugins.some(entry => entry.enabled && entry.name === "computer-use")) return null;
  const plugin = tip.pluginId ? inventory.plugins.find(entry => entry.enabled && entry.id === tip.pluginId) : undefined;
  if (tip.pluginId && !plugin) return null;

  // Codex 49173 RfBd.g / RfBd.q consume the offered instance. A newer
  // placement may have the same tip id, even in the same conversation.
  const consume = () => {
    const state = useAppStore.getState();
    if (state.inConversationBeacon !== placement || selectTip(state) !== tip) return false;
    if ((needsPlugins || skill) && state.workingDirectory !== workspace) return false;
    if (skill && selectSkill(state) !== skill) return false;
    useAppStore.setState({ inConversationBeacon: undefined });
    return true;
  };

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
    if (!consume()) return;
    switch (tip.action) {
      case "prefill": {
        const text = formatMessage({ id: tip.promptId!, defaultMessage: tip.promptDefault ?? "" });
        if (skill) onPrefill(text, composerSkillReference(skill));
        else if (plugin) onPrefill(text, composerPluginReference(plugin, { computerUse: t("电脑"), isEn: locale === "en-US" }));
        else onPrefill(text);
        break;
      }
      case "skills":
        openMarketplaceTab("skills");
        break;
      case "plugins":
        openMarketplaceTab("plugins");
        publishPluginDeepLink({ action: "open", search: tip.search ?? "" });
        break;
      case "new-chat":
      case "work-mode": {
        const state = useAppStore.getState();
        const appMode = tip.action === "work-mode" ? "cowork" : state.appMode;
        if (state.appMode !== appMode) state.setAppMode(appMode);
        state.startConversationDraft({ ...currentNewConversationOptions(state), appMode });
        break;
      }
      case "voice-chat":
        onStartVoice?.();
        break;
      case "notifications":
        void desktop()?.openNotificationSettings?.().catch(() => {});
        break;
      case "computerUse":
        openSettings("computerUse");
        break;
      case "automations":
        visitNavigationRoot("automations");
        requestAutomationCreation();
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
          onClick={consume}
        >
          <X size={16} aria-hidden="true" />
        </button>
      </div>
    </aside>
  );
}
