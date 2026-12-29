import { useEffect } from "react";
import { flushSync } from "react-dom";
import { useI18n, type Translate } from "../i18n";
import { useAppStore } from "../stores";
import { showConfirm } from "../overlays/DialogService";
import { pushToast } from "../overlays/ToastContainer";
import { readAgentConfigSettings } from "../protocol/agent-config-settings";
import { applyComposerAppshotEvent, captureComposerOwner, completeComposerAppshot, failComposerAppshot,
  reserveComposerAppshot } from "../composer/uploads";
import { closeAutomations, getAutomationsPageState, subscribeAutomationsPage } from "../lib/automations-navigation";
import { hasOpenModalDialogInDom, OPEN_MODAL_DIALOG_SELECTOR } from "../lib/shortcut-context";
import { appshotComposerAvailable, subscribeAppshotComposer, useAppshotsAvailability } from "./appshots";
import { desktop, type AppshotRoute, type AppshotTarget, type MiniCodeDesktop } from "./runtime";

type AppshotsApi = NonNullable<MiniCodeDesktop["appshots"]>;
const captureError = (reason: unknown) => reason instanceof Error ? reason.message : String(reason);

export const CAPTURE_APPSHOT_EVENT = "minicode:capture-appshot";

export interface CaptureAppshotEventDetail {
  destination?: "current" | "new";
  target?: AppshotTarget;
}

type RouteState = ReturnType<typeof useAppStore.getState>;
const fullPageSelector = '[data-testid="plugin-editor-page"], [data-testid="code-review-page"]';
const surfaceSelector = OPEN_MODAL_DIALOG_SELECTOR + ", " + fullPageSelector;

function hasObscuringPage(state: RouteState): boolean {
  return Boolean(
    state.settingsOpen
    || state.modelsOpen
    || state.projectsOpen
    || state.skillsMarketplaceOpen
    || state.commandPaletteOpen
    || state.quickOpenVisible
    || state.shortcutsHelpOpen
    || state.liveArtifactsOpen
    || state.taskRunnerOpen
    || state.testExplorerOpen
    || state.pullRequestsOpen
    || state.projectEditTarget
    || state.agentEditorOpen,
  );
}

function isComposerObscuredBySurface(state: RouteState): boolean {
  return hasObscuringPage(state) || getAutomationsPageState().open
    || hasOpenModalDialogInDom()
    || (typeof document !== "undefined" && Boolean(document.querySelector(fullPageSelector)));
}

function routeChanged(next: RouteState, previous: RouteState): boolean {
  return next.conversationId !== previous.conversationId || next.activeConversationDraftId !== previous.activeConversationDraftId
    || next.workingDirectory !== previous.workingDirectory || next.appMode !== previous.appMode
    || next.pendingConversationSwitchId !== previous.pendingConversationSwitchId || next.composerDraftsReady !== previous.composerDraftsReady
    || hasObscuringPage(next) !== hasObscuringPage(previous);
}

function containsSurface(node: Node): boolean {
  return node instanceof Element && (node.matches(surfaceSelector) || (node.childElementCount > 0 && !!node.querySelector(surfaceSelector)));
}

// DOM-only pages and portalled dialogs can open or close without a store update.
// Inspect changed subtrees only. Text deltas and ordinary class changes are common.
function surfaceChanged(record: MutationRecord): boolean {
  const { target, attributeName, oldValue } = record;
  if (attributeName && target instanceof Element) {
    if (attributeName === "class") {
      return target.classList.contains("modal-backdrop") || target.classList.contains("overlay-backdrop")
        || /(?:^|\s)(?:modal|overlay)-backdrop(?:\s|$)/.test(oldValue ?? "");
    }
    if (attributeName === "role") return target.getAttribute("aria-modal") === "true";
    if (attributeName === "aria-modal") return oldValue === "true" || target.matches('[role="dialog"], [role="alertdialog"]');
    if (attributeName === "data-testid") return target.matches(fullPageSelector) || oldValue === "plugin-editor-page" || oldValue === "code-review-page";
    return containsSurface(target);
  }
  for (const node of record.addedNodes) if (containsSurface(node)) return true;
  for (const node of record.removedNodes) if (containsSurface(node)) return true;
  return false;
}

function dismissObscuringSurfacesForAppshot(): void {
  if (getAutomationsPageState().open) closeAutomations();
  if (hasObscuringPage(useAppStore.getState())) {
    useAppStore.setState({
      settingsOpen: false,
      modelsOpen: false,
      projectsOpen: false,
      skillsMarketplaceOpen: false,
      commandPaletteOpen: false,
      quickOpenVisible: false,
      shortcutsHelpOpen: false,
      liveArtifactsOpen: false,
      taskRunnerOpen: false,
      testExplorerOpen: false,
      pullRequestsOpen: false,
      projectEditTarget: null,
      agentEditorOpen: false,
    });
  }
}

function currentRoute(allowed: boolean): AppshotRoute {
  const state = useAppStore.getState();
  return {
    allowed,
    canAccept: appshotComposerAvailable()
      && !isComposerObscuredBySurface(state)
      && !state.pendingConversationSwitchId
      && state.composerDraftsReady,
    isNewChatRoute: !state.conversationId && Boolean(state.activeConversationDraftId),
    conversationId: state.conversationId,
    draftId: state.activeConversationDraftId,
    workspaceRoot: state.workingDirectory,
    appMode: state.appMode,
  };
}

export type AppshotCaptureOutcome = "attached" | "cancelled" | "error";

export async function attachFrontmostAppshotWithOutcome(
  api: AppshotsApi,
  t: Translate,
  suppliedTarget?: AppshotTarget,
): Promise<AppshotCaptureOutcome> {
  const owner = captureComposerOwner();
  const config = await readAgentConfigSettings(owner.workspaceRoot);
  if (config.requirements.allow_appshots === false) { console.info("Appshot capture skipped: administrator requirements disallow Appshots."); return "cancelled"; }
  const target = suppliedTarget ?? await api.frontmostWindow();
  if (!target) { console.info("Appshot capture skipped: no frontmost application window."); return "cancelled"; }
  const state = await api.get();
  if (!state.hasAcceptedIntro) {
    const enabled = await showConfirm({ title: t("启用应用快照"),
      titleIcon: <img src={`${import.meta.env.BASE_URL}appshots/appshot-logo.png`} width="32" height="32" alt="" />,
      message: t("应用快照让你将当前窗口附加到消息中，其中包含窗口中的所有文本，包括滚动到屏幕外的内容。"),
      confirmLabel: t("启用"), cancelLabel: t("取消") });
    if (!enabled) return "cancelled";
    await api.acceptIntro();
  }
  const id = `appshot-${crypto.randomUUID()}`;
  if (!reserveComposerAppshot(id, target, owner, () => { void api.cancelCapture(id).catch(reason => console.error("Appshot cancellation failed", reason)); })) {
    console.info("Appshot capture skipped: its composer owner is no longer available."); return "cancelled";
  }
  window.dispatchEvent(new Event("composer:focus"));
  try {
    const context = await api.capture({ id, target, workspaceRoot: owner.workspaceRoot });
    return (await completeComposerAppshot(id, context, owner)) ? "attached" : "cancelled";
  } catch (reason) {
    if (reason instanceof Error && reason.name === "AbortError") { failComposerAppshot(id, t("应用快照已取消。")); return "cancelled"; }
    const message = captureError(reason);
    failComposerAppshot(id, message);
    console.error("Failed to attach appshot", reason);
    pushToast(message, "error");
    return "error";
  }
}

export async function attachFrontmostAppshot(api: AppshotsApi, t: Translate, suppliedTarget?: AppshotTarget): Promise<boolean> {
  return (await attachFrontmostAppshotWithOutcome(api, t, suppliedTarget)) === "attached";
}

export function AppshotsBridge() {
  const { t } = useI18n();
  const availability = useAppshotsAvailability();
  const api = desktop()?.appshots;
  useEffect(() => {
    if (!api) return;
    let published = "";
    const publish = () => {
      const route = currentRoute(availability.allowed === true);
      const signature = JSON.stringify(route);
      if (published === signature) return;
      published = signature;
      void api.publishRoute(route).catch(reason => console.error("Appshot composer routing could not be published", reason));
    };
    publish();
    const stopState = useAppStore.subscribe((next, previous) => { if (routeChanged(next, previous)) publish(); });
    const surfaces = new MutationObserver(records => { if (records.some(surfaceChanged)) publish(); });
    surfaces.observe(document.documentElement, {
      subtree: true, childList: true, attributeOldValue: true,
      attributeFilter: ["class", "role", "aria-modal", "data-testid", "hidden", "inert", "aria-hidden"],
    });
    const stopComposer = subscribeAppshotComposer(publish);
    const stopAutomations = subscribeAutomationsPage(publish);
    return () => {
      stopState();
      surfaces.disconnect();
      stopComposer();
      stopAutomations();
      void api.publishRoute({ ...currentRoute(false), canAccept: false }).catch(reason => console.error("Appshot composer routing could not be released", reason));
    };
  }, [api, availability.allowed]);
  useEffect(() => {
    if (!api) return;
    const triggerCapture = ({ destination = "current", target }: CaptureAppshotEventDetail = {}) => {
      if (destination === "new") {
        const state = useAppStore.getState();
        flushSync(() => {
          dismissObscuringSurfacesForAppshot();
          state.startConversationDraft({ forceNew: true, bindWorkspace: Boolean(state.workingDirectory), appMode: "cowork" });
        });
      }
      if (!currentRoute(true).canAccept) { console.info("Appshot shortcut skipped: no active composer accepts it."); return; }
      void attachFrontmostAppshot(api, t, target).catch(reason => {
        console.error("Failed to attach appshot", reason); pushToast(captureError(reason), "error");
      });
    };
    const stopEvents = api.onCaptureEvent(applyComposerAppshotEvent);
    const stopShortcut = api.onShortcut(({ destination, target }) => triggerCapture({ destination, target }));
    const onCaptureEvent = (event: Event) => {
      const detail = (event as CustomEvent<CaptureAppshotEventDetail | undefined>).detail ?? {};
      const state = useAppStore.getState();
      const effectiveDestination = detail.destination
        ?? (isComposerObscuredBySurface(state) ? "new" : "current");
      triggerCapture({ destination: effectiveDestination, target: detail.target });
    };
    window.addEventListener(CAPTURE_APPSHOT_EVENT, onCaptureEvent);
    return () => {
      stopEvents();
      stopShortcut();
      window.removeEventListener(CAPTURE_APPSHOT_EVENT, onCaptureEvent);
    };
  }, [api, t]);
  return null;
}
