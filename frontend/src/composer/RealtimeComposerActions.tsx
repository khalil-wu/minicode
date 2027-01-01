import { lazy, Suspense, useCallback, useEffect, useImperativeHandle, useState, type Ref, useSyncExternalStore, type ReactNode } from "react";
import { AudioLines, LoaderCircle, Mic, MicOff, Sparkles, Volume2, VolumeX, X } from "../lib/icons";
import { useAppStore } from "../stores";
import { useI18n } from "../i18n";
import { dictationController } from "./dictation-controller";
import { realtimeController } from "./realtime-controller";
import { VoiceInput } from "./VoiceInput";
import { getDraftExtendedOptions } from "../stores/conversation-drafts";
import { desktop } from "../desktop/runtime";
import { openSettings } from "../lib/settings-navigation";
import { getDiffCommentScope, readComposerDiffCommentState, subscribeDiffComments } from "../lib/diff-comment-storage";
import "./realtime.css";

const RealtimeVoiceOnboardingModal = lazy(() => import("./RealtimeVoiceOnboardingModal"));

function hasCompletedRealtimeOnboarding(): boolean {
  try {
    return localStorage.getItem("minicode.realtime.onboardingCompleted") === "true";
  } catch {
    return true;
  }
}

function isRemoteWorkspaceContext(
  conversationId: string | null,
  activeDraftId: string | null,
  conversations: Array<{ id: string; environment?: string; workspaceRoot?: string }>,
): boolean {
  if (typeof window !== "undefined" && window.__MINICODE_RUNTIME__?.remoteHost) return true;
  if (activeDraftId) {
    const ext = getDraftExtendedOptions(activeDraftId);
    if (ext?.remoteHostId) return true;
  }
  if (conversationId) {
    const conv = conversations.find((item) => item.id === conversationId);
    const env = String(conv?.environment || "").trim().toLowerCase();
    if (env && env !== "local" && env !== "worktree") return true;
  }
  return false;
}

export function RealtimeComposerActions({ sendButton, startActionRef, registerShortcut = true }: {
  sendButton: ReactNode;
  startActionRef?: Ref<{ start: () => void }>;
  registerShortcut?: boolean;
}) {
  const { t, locale } = useI18n();
  const isEn = locale === "en-US";
  const pick = (zh: string, en: string) => (isEn ? en : zh);
  const call = useSyncExternalStore(realtimeController.subscribe, realtimeController.getSnapshot);
  const dictation = useSyncExternalStore(dictationController.subscribe, dictationController.getSnapshot);
  const conversationId = useAppStore(state => state.conversationId);
  const activeDraftId = useAppStore(state => state.activeConversationDraftId);
  const workingDirectory = useAppStore(state => state.workingDirectory);
  const conversations = useAppStore(state => state.conversations);
  const commentScope = getDiffCommentScope(conversationId || activeDraftId, workingDirectory);
  const hasDiffComments = useSyncExternalStore(subscribeDiffComments, () => readComposerDiffCommentState(commentScope).comments.length > 0);
  const isStreaming = useAppStore(state => state.isStreaming);
  const effortLevel = useAppStore(state => state.effortLevel);
  const setEffortLevel = useAppStore(state => state.setEffortLevel);
  const requestConversationSwitch = useAppStore(state => state.requestConversationSwitch);
  const capability = useAppStore(state => state.runtimeCapabilities?.realtime);
  const hasMessage = useAppStore(state => !!state.draft.trim() || !!state.attachments.length
    || !!state.quotedMessage || !!state.selectedMentions.length || !!state.selectedSkills.length) || hasDiffComments;
  const blocked = useAppStore(state => !state.isConnected || !!state.pendingConversationSwitchId
    || !!state.pendingConversationCreateId || state.isStreaming || !!state.draft.trim() || !!state.attachments.length
    || !!state.quotedMessage || !!state.selectedMentions.length || !!state.selectedSkills.length || state.goalMode) || hasDiffComments;

  const [onboarding, setOnboarding] = useState<{ conversationId: string | null; activeDraftId: string | null } | null>(null);
  const [latencyBannerDismissed, setLatencyBannerDismissed] = useState(false);

  const isRemoteProject = isRemoteWorkspaceContext(conversationId, activeDraftId, conversations);
  const ownsCall = call.phase !== "inactive" && (!call.conversationId || call.conversationId === conversationId);
  const callActiveInOtherThread = call.phase !== "inactive" && Boolean(call.conversationId) && call.conversationId !== conversationId;

  const capable = Boolean(
    capability?.enabled
    && capability.configured
    && capability.transports.includes("websocket")
    && typeof navigator.mediaDevices?.getUserMedia === "function"
    && typeof AudioContext !== "undefined"
    && typeof AudioWorkletNode !== "undefined",
  );
  const guardReason = call.otherWindowCallActive
    ? { testId: "realtime-guard-other-window", message: pick("其他窗口正在进行实时语音通话", "A realtime voice call is active in another window") }
    : isRemoteProject
      ? { testId: "realtime-guard-remote", message: pick("实时语音暂不支持远程主机工作区", "Realtime voice is not supported in remote workspaces") }
      : null;

  const ready = call.phase === "inactive"
    && dictation.phase === "idle"
    && !blocked;
  const available = capable && ready;
  const label = conversationId ? t("开始语音聊天") : t("开始新的语音聊天");

  const canStart = available && !guardReason;
  const onboardingOpen = canStart && !!onboarding && onboarding.conversationId === conversationId
    && onboarding.activeDraftId === activeDraftId;
  useEffect(() => {
    if (onboarding && !onboardingOpen) setOnboarding(null);
  }, [onboarding, onboardingOpen]);

  const startCallWithOnboardingCheck = useCallback(() => {
    if (!capability || !canStart || onboardingOpen) return;
    if (!hasCompletedRealtimeOnboarding()) {
      setOnboarding({ conversationId, activeDraftId });
      return;
    }
    void realtimeController.start(capability);
  }, [capability, canStart, onboardingOpen, conversationId, activeDraftId]);

  // Codex 49173 444252.L exposes the actual start action to the composer.
  // It must disappear with the voice control, including during onboarding.
  useImperativeHandle(canStart && !onboardingOpen ? startActionRef : null,
    () => ({ start: startCallWithOnboardingCheck }), [startCallWithOnboardingCheck]);

  // The app shortcut toggles voice chat (946952). Inline dictation has a
  // separate shortcut and should never receive a voice-chat command.
  useEffect(() => {
    if (!registerShortcut) return;
    const toggle = () => {
      const { phase } = realtimeController.getSnapshot();
      if (phase === "active") void realtimeController.stop();
      else if (phase === "inactive" && ready && !guardReason && !onboardingOpen) {
        if (capable) startCallWithOnboardingCheck();
        else openSettings("voice");
      }
    };
    window.addEventListener("composer:start-voice-mode", toggle);
    window.addEventListener("start-voice", toggle);
    return () => {
      window.removeEventListener("composer:start-voice-mode", toggle);
      window.removeEventListener("start-voice", toggle);
    };
  }, [registerShortcut, ready, guardReason, onboardingOpen, capable, startCallWithOnboardingCheck]);

  if (ownsCall) {
    const micLabel = call.microphoneMuted ? t("取消麦克风静音") : t("麦克风静音");
    const outputLabel = call.outputMuted ? t("取消扬声器静音") : t("扬声器静音");
    const highReasoning = effortLevel === "high" || effortLevel === "xhigh";
    const showReasoningSuggestion = call.phase === "active" && highReasoning && !latencyBannerDismissed;

    return (
      <div className="composer-realtime-controls" data-phase={call.phase} style={{ display: "inline-flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
        {showReasoningSuggestion && (
          <div
            data-testid="realtime-reasoning-banner"
            role="status"
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 6,
              padding: "2px 8px",
              borderRadius: 999,
              border: "1px solid var(--border-subtle)",
              background: "var(--surface-soft)",
              fontSize: 11,
              color: "var(--text-secondary)",
            }}
          >
            <Sparkles size={12} aria-hidden="true" />
            <span>{pick("当前高强度推理可能增加语音延迟", "High reasoning may increase voice latency")}</span>
            <button
              type="button"
              className="btn-ghost"
              data-testid="realtime-switch-light-reasoning"
              style={{ fontSize: 11, padding: "0 4px", fontWeight: 600, color: "var(--accent-primary)" }}
              onClick={() => {
                setEffortLevel("low");
                setLatencyBannerDismissed(true);
              }}
            >
              {pick("切换轻量推理", "Switch to Light reasoning")}
            </button>
            <button
              type="button"
              className="btn-ghost"
              aria-label={pick("忽略延迟建议", "Dismiss latency suggestion")}
              onClick={() => setLatencyBannerDismissed(true)}
            >
              <X size={11} />
            </button>
          </div>
        )}
        {call.phase === "active" && isStreaming && (
          <div
            data-testid="realtime-delegated-task-card"
            role="status"
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 6,
              padding: "2px 8px",
              borderRadius: 999,
              border: "1px solid var(--border-subtle)",
              background: "var(--surface-soft)",
              fontSize: 11,
              color: "var(--text-secondary)",
            }}
          >
            <LoaderCircle size={12} className="animate-spin" aria-hidden="true" />
            <span>{pick("后台委派编码任务执行中", "Delegated coding task running")}</span>
          </div>
        )}
        <button
          type="button"
          className="composer-voice-btn"
          aria-label={micLabel}
          title={micLabel}
          aria-pressed={call.microphoneMuted}
          disabled={call.phase !== "active"}
          onClick={realtimeController.toggleMicrophone}
        >
          {call.microphoneMuted ? <MicOff size={16} /> : <Mic size={16} />}
        </button>
        <button
          type="button"
          className="composer-voice-btn"
          aria-label={outputLabel}
          title={outputLabel}
          aria-pressed={call.outputMuted}
          disabled={call.phase !== "active"}
          onClick={realtimeController.toggleOutput}
        >
          {call.outputMuted ? <VolumeX size={16} /> : <Volume2 size={16} />}
        </button>
        <button
          type="button"
          className="composer-realtime-end"
          aria-label={t("结束语音聊天")}
          title={t("结束语音聊天")}
          onClick={() => { void realtimeController.stop(); }}
        >
          {call.phase === "active" ? <AudioLines size={18} style={{ opacity: .5 + Math.min(1, call.level * 4) / 2 }} /> : <LoaderCircle size={16} className="animate-spin" />}
          <span>{call.phase === "starting" ? t("取消") : t("结束")}</span>
        </button>
        {call.phase === "active" && hasMessage ? sendButton : null}
      </div>
    );
  }

  return (
    <>
      {callActiveInOtherThread && call.conversationId && (
        <button
          type="button"
          className="btn-ghost"
          data-testid="realtime-return-to-call"
          onClick={() => void requestConversationSwitch?.(call.conversationId!)}
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 4,
            padding: "2px 8px",
            borderRadius: 999,
            border: "1px solid var(--accent-primary)",
            fontSize: 11,
            color: "var(--accent-primary)",
          }}
        >
          <AudioLines size={13} aria-hidden="true" />
          <span>{pick("返回进行中的语音对话", "Return to active voice call")}</span>
        </button>
      )}
      <VoiceInput />
      {ready ? (
        guardReason ? (
          <button
            type="button"
            className="composer-voice-btn composer-realtime-start"
            data-testid={guardReason.testId}
            aria-label={guardReason.message}
            title={guardReason.message}
            disabled
          >
            <AudioLines size={16} style={{ opacity: 0.45 }} />
          </button>
        ) : (
          <button
            type="button"
            className="composer-voice-btn composer-realtime-start"
            data-setup-needed={available ? undefined : "true"}
            aria-label={label}
            title={label}
            onClick={available ? startCallWithOnboardingCheck : () => openSettings("voice")}
          >
            <AudioLines size={16} />
          </button>
        )
      ) : sendButton}
      {onboardingOpen && capability && (
        <Suspense fallback={null}>
          <RealtimeVoiceOnboardingModal
            open={onboardingOpen}
            onClose={() => setOnboarding(null)}
            onComplete={({ voice, appshotsConsent }) => {
              setOnboarding(null);
              if (appshotsConsent) {
                void desktop()?.appshots?.acceptIntro?.().catch(() => {});
              }
              void realtimeController.start(capability, { voice });
            }}
          />
        </Suspense>
      )}
    </>
  );
}
