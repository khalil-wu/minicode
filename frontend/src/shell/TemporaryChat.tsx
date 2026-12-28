import { Tip } from "../components/Tooltip";
import { useI18n } from "../i18n";
import { useAppStore } from "../stores";
import { isEphemeralConversation } from "../stores/composer-drafts";
import { closeTemporaryChatDraft } from "../lib/page-navigation";
import { pushToast } from "../overlays/ToastContainer";
import "./TemporaryChat.css";

// Codex 26.1218.42203 webview.asar, PuRd (322447) and NeuC.k / BaM2.X (261664).
// A requested owner takes precedence, even before its conversation receipt arrives.
export function useTemporaryChatTitle() {
  const { formatMessage } = useI18n();
  const temporary = useAppStore(state => isEphemeralConversation(state, state.pendingConversationSwitchId || state.conversationId));
  return temporary ? formatMessage({ id: "chatgptConversations.temporaryChat.headerIndicator" }) : null;
}

export function TemporaryChatIndicator({ title }: { title: string }) {
  const { formatMessage } = useI18n();
  return (
    <Tip content={<span className="mc-temporary-chat-hint">
      <span>{title}</span>
      <span>{formatMessage({ id: "chatgptConversations.temporaryChat.headerIndicator.tooltip" })}</span>
    </span>}>
      <span className="mc-temporary-chat-indicator">
        <svg aria-hidden="false" height="20" viewBox="0 0 20 20" width="20" xmlns="http://www.w3.org/2000/svg">
          <path d="M16.85938 7.0625c0.34375-0.125 0.71875 0.04688 0.84375 0.39063 0.29687 0.79687 0.46875 1.65625 0.46875 2.54687 0 3.65625-2.67188 6.6875-6.20313 7.51563-0.35937 0.07812-0.71875-0.14063-0.79687-0.5-0.09375-0.35938 0.14062-0.71875 0.5-0.79688 2.98437-0.70312 5.15625-3.23437 5.15625-6.21875 0-0.73437-0.125-1.4375-0.375-2.07812-0.125-0.34375 0.0625-0.73438 0.40625-0.85938z" fill="currentColor"></path>
          <path d="M2.29688 7.45313c0.125-0.34375 0.5-0.51563 0.84375-0.39063 0.34375 0.125 0.53125 0.51563 0.39062 0.85938-0.23437 0.64062-0.35937 1.34375-0.35937 2.07812 0 1.42188 0.5625 2.34375 1.28125 3.76563 0.07812 0.17187 0.10937 0.35937 0.0625 0.54687l-0.32813 1.46875 1.59375-0.40625 0.14063-0.01562c0.09375-0.01563 0.20312 0 0.29687 0.01562l0.125 0.0625 0.51563 0.23438c0.5 0.21875 1 0.39062 1.48437 0.51562 0.35938 0.09375 0.57813 0.45313 0.48438 0.8125-0.07813 0.35938-0.45313 0.57813-0.79688 0.48438-0.73437-0.1875-1.42187-0.46875-2.09375-0.78125l-2.20312 0.57812c-0.59375 0.15625-1.15625-0.375-1.01563-0.98437l0.45313-2.09375c-0.64063-1.25-1.34375-2.46875-1.34375-4.20313 0-0.89062 0.17187-1.75 0.46875-2.54687z" fill="currentColor"></path>
          <path d="M10 2.25c1.875 0 3.60938 0.625 4.95313 1.6875 0.14062 0.09375 0.28125 0.20313 0.42187 0.3125 0.29688 0.21875 0.34375 0.64063 0.10938 0.9375-0.23438 0.28125-0.65625 0.32813-0.9375 0.09375-0.10938-0.09375-0.23438-0.17187-0.35938-0.26562l-0.01562-0.01563-0.01563-0.01562c-1.125-0.875-2.57812-1.40625-4.15625-1.40625-1.76562 0-3.34375 0.64062-4.53125 1.6875-0.26562 0.23437-0.6875 0.21875-0.9375-0.0625-0.23437-0.26563-0.21875-0.6875 0.0625-0.9375 1.42188-1.25 3.3125-2.01563 5.40625-2.01563z" fill="currentColor"></path>
        </svg>
        {title}
      </span>
    </Tip>
  );
}

// 628488.d0167acc00.js D / q. The invisible heading reserves one line above the composer.
export function TemporaryChatHero() {
  const { formatMessage } = useI18n();
  const title = formatMessage({ id: "chatgptConversations.home.temporaryHero" });
  return (
    <div className="workbench-empty-state">
      <div className="mc-temporary-chat-hero">
        <h1 aria-hidden="true"><span>{title}</span></h1>
        <div>
          <h1><span>{title}</span></h1>
          <p>{formatMessage({ id: "chatgptConversations.home.temporaryDescription" })}</p>
        </div>
      </div>
    </div>
  );
}

// BaM2.q (incognito-fill-light-16) and CiK3.eC (509236) guard the switch when files are attached.
export function TurnOffTemporaryChatButton() {
  const { formatMessage } = useI18n();
  const label = formatMessage({ id: "chatgptConversations.temporaryChat.toggle.turnOff" });
  const id = useAppStore(state => state.activeConversationDraftId);
  const busy = useAppStore(state => Boolean(id && state.conversationDrafts[id]?.materializing));
  const close = () => {
    const state = useAppStore.getState();
    if (!id || state.activeConversationDraftId !== id) return;
    if (state.attachments.length) {
      pushToast(formatMessage({ id: "composer.unifiedModelPicker.switchWithAttachments" }), "warning");
      return;
    }
    closeTemporaryChatDraft(id);
  };
  return (
    <Tip content={label}>
      <button type="button" className="mc-temporary-chat-off" aria-label={label} disabled={busy} onClick={close}>
        <svg aria-hidden="true" height="16" viewBox="0 0 16 16" width="16" xmlns="http://www.w3.org/2000/svg">
          <path d="M11.3375 8.8125c1.3875 0 2.525 1.125 2.525 2.525 0 1.3875-1.1375 2.525-2.525 2.525-1.3125 0-2.3875-1-2.5125-2.275-0.175-0.1125-0.45-0.225-0.825-0.225-0.375 0-0.65 0.1125-0.825 0.225-0.125 1.275-1.2 2.275-2.5125 2.275-1.3875 0-2.525-1.1375-2.525-2.525 0-1.4 1.1375-2.525 2.525-2.525 1.1 0 2.025 0.7 2.375 1.675 0.275-0.1125 0.5875-0.175 0.9625-0.175 0.375 0 0.6875 0.0625 0.9625 0.175 0.3375-0.975 1.275-1.675 2.375-1.675z" fill="currentColor"></path>
          <path d="M12.5 6.8125c0.625 0.1875 1.2125 0.4375 1.75 0.725 0.175 0.1 0.275 0.275 0.275 0.4625 0 0.2875-0.2375 0.525-0.525 0.525-0.0875 0-0.175-0.025-0.25-0.0625-1.5625-0.8375-3.6375-1.275-5.75-1.275-2.1125 0-4.1875 0.4375-5.75 1.275-0.075 0.0375-0.1625 0.0625-0.25 0.0625-0.2875 0-0.525-0.2375-0.525-0.525 0-0.1875 0.1-0.3625 0.275-0.4625 0.5375-0.2875 1.125-0.5375 1.75-0.725l0.475-3.1c0.1375-0.9 0.9125-1.575 1.8375-1.575h4.375c0.925 0 1.7 0.675 1.8375 1.575l0.475 3.1z" fill="currentColor"></path>
        </svg>
      </button>
    </Tip>
  );
}
