import { type CSSProperties, lazy, memo, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { useI18n } from "../i18n";
import { useAppStore } from "../stores";
import { fetchLLMSettings } from "../protocol/api";
import { sendClientCommand } from "../protocol/ws-outbox";
import { closeModelsPage, modelsReturnToChat } from "../lib/page-navigation";
import { ServerOff } from "../lib/icons";
import { maskEmailForPrivacy } from "../lib/official-quota";
import { getMacTitlebarInset, isMacDesktop } from "../desktop/platform";
import { desktop, type DesktopWindowState } from "../desktop/runtime";
import { SettingsSourceIcon } from "./SettingsSourceIcon";
import { isImeComposingEvent, useEscapeKey } from "../hooks/useFocusTrap";
import { officialAgentUnavailableMessage, useOfficialAgentSelection } from "../hooks/useOfficialAgentSelection";
import { type LLMSettingsPayload, type ProviderId, providerDisplayName, toUiProvider } from "./settings-shared";
import { formatSettingsLoadError } from "./settings-load";
import "./SettingsCenter.css";
import "./ModelsAccountsPage.css";

const ProviderTab = lazy(() => import("./ProviderTab").then(module => ({ default: memo(module.ProviderTab) })));
const OfficialAgentsSettings = lazy(() => import("./OfficialAgentsSettings").then(module => ({ default: module.OfficialAgentsSettings })));

// The models page has no settings sidebar between the global rail and the
// toolbar. Reserve the same unzoomed window controls as HeaderBar on macOS.
function ModelsToolbar({ active, label, onBack }: { active: boolean; label: string; onBack: () => void }) {
  const [inset, setInset] = useState(() => isMacDesktop()
    ? getMacTitlebarInset(navigator.userAgent, window.matchMedia("(display-mode: fullscreen)").matches) + 6 : 0);
  useEffect(() => {
    if (!active || !isMacDesktop()) return;
    const controls = desktop()?.windowControls;
    if (!controls) return;
    let changed = false;
    const update = ({ zoomFactor, isFullScreen }: DesktopWindowState) => {
      const zoom = Number.isFinite(zoomFactor) && zoomFactor > 0 ? zoomFactor : 1;
      setInset(getMacTitlebarInset(navigator.userAgent, isFullScreen) / zoom + 6);
    };
    const unsubscribe = controls.onStateChanged(state => { changed = true; update(state); });
    void controls.getState().then(state => { if (!changed) update(state); }).catch(() => {});
    return () => { changed = true; unsubscribe(); };
  }, [active]);

  return <div className="settings-panel-toolbar models-accounts-toolbar"
    style={{ "--spacing-token-safe-header-left": `${inset}px` } as CSSProperties}>
    <button type="button" className="settings-action-button models-accounts-back" data-testid="models-accounts-back-btn" onClick={onBack}>
      <SettingsSourceIcon icon="instructionsBack" />
      <span>{label}</span>
    </button>
  </div>;
}

/** Retained separately from settings so closing either page preserves its edits. */
export const ModelsAccountsPage = memo(function ModelsAccountsPage() {
  const { t } = useI18n();
  const active = useAppStore(state => state.modelsOpen);
  const searchTarget = useAppStore(state => state.modelsSearchTarget);
  const conversationId = useAppStore(state => state.conversationId);
  const workingDirectory = useAppStore(state => state.workingDirectory);
  const currentProvider = useAppStore(state => state.currentProvider);
  const currentModel = useAppStore(state => state.currentModel);
  const official = useOfficialAgentSelection(active);
  const binding = official.selection?.binding;
  const unavailable = officialAgentUnavailableMessage(official.selection?.unavailable_reason);
  const pageRef = useRef<HTMLElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const [provider, setProvider] = useState<ProviderId>("custom");
  const [payload, setPayload] = useState<LLMSettingsPayload | null>(null);
  const payloadRef = useRef<LLMSettingsPayload | null>(null);
  const epoch = useRef(0);
  const request = useRef<AbortController | null>(null);
  const searchVisitRef = useRef<{ target: string | null; status: "pending" | "consumed" | "aborted" }>({
    target: null,
    status: "pending",
  });
  const [loadState, setLoadState] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [loadError, setLoadError] = useState("");
  const [apiHeaderActions, setApiHeaderActions] = useState<HTMLDivElement | null>(null);
  const returnsToChat = useAppStore(modelsReturnToChat);
  useEscapeKey(closeModelsPage, active, pageRef);

  const load = useCallback(() => {
    request.current?.abort();
    const controller = request.current = new AbortController();
    const owner = ++epoch.current;
    setLoadState("loading"); setLoadError("");
    void fetchLLMSettings(controller.signal).then(result => {
      if (owner !== epoch.current) return;
      const next = result as LLMSettingsPayload;
      payloadRef.current = next; setPayload(next); setProvider(toUiProvider(next)); setLoadState("ready");
    }).catch((error: unknown) => {
      if (owner !== epoch.current) return;
      setLoadError(formatSettingsLoadError(error)); setLoadState("error");
    });
  }, []);

  useEffect(() => {
    if (!active) return;
    const previous = document.activeElement;
    const frame = requestAnimationFrame(() => { if (document.activeElement === previous) headingRef.current?.focus(); });
    const timer = window.setTimeout(load, 0);
    return () => {
      cancelAnimationFrame(frame); window.clearTimeout(timer);
      epoch.current += 1; request.current?.abort(); request.current = null;
    };
  }, [active, load]);

  useEffect(() => {
    if (active) sendClientCommand({ type: "runtime.capabilities.inspect", source: "settings.provider" }, { silent: true });
  }, [active, conversationId, workingDirectory]);

  const receiveSaved = useCallback((next: LLMSettingsPayload) => {
    request.current?.abort(); request.current = null; epoch.current += 1;
    payloadRef.current = next; setPayload(next); setLoadState("ready"); setLoadError("");
  }, []);

  useEffect(() => {
    if (!searchTarget) {
      searchVisitRef.current = { target: null, status: "pending" };
      return;
    }
    if (!active) {
      searchVisitRef.current = { target: null, status: "pending" };
      // ProviderTab stays mounted to retain drafts. End this visit's search so
      // the same field can open again without replaying it on a direct visit.
      const state = useAppStore.getState();
      if (!state.modelsOpen) state.setModelsSearchTarget(null);
      return;
    }
    const page = pageRef.current;
    if (!page) return;
    if (searchVisitRef.current.target !== searchTarget) {
      searchVisitRef.current = { target: searchTarget, status: "pending" };
    }
    if (searchVisitRef.current.status !== "pending") return;

    let highlight: HTMLElement | undefined;
    let timer: number | undefined;
    let stopped = false;

    const stopPending = () => {
      if (stopped) return;
      stopped = true;
      observer.disconnect();
      document.removeEventListener("focusin", handleFocusIn, true);
      document.removeEventListener("keydown", handleKeyDown, true);
    };

    const abortPending = () => {
      if (searchVisitRef.current.status === "pending") {
        searchVisitRef.current.status = "aborted";
      }
      stopPending();
    };

    const handleFocusIn = (event: FocusEvent) => {
      if (searchVisitRef.current.status !== "pending") return;
      const focused = event.target;
      if (!(focused instanceof HTMLElement)) return;
      if (focused === document.body || focused === page || focused === headingRef.current) return;
      abortPending();
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (searchVisitRef.current.status !== "pending") return;
      if (isImeComposingEvent(event)) return;
      if (event.key === "Tab" || event.key === "Escape") {
        abortPending();
      }
    };

    const locate = () => {
      if (stopped || searchVisitRef.current.status !== "pending") return;
      const target = Array.from(page.querySelectorAll<HTMLElement>("h3, .settings-section-title, .settings-row-title, [aria-label]"))
        .find(element => element.textContent?.trim() === searchTarget || element.getAttribute("aria-label") === searchTarget);
      if (!target) return;
      searchVisitRef.current.status = "consumed";
      for (let disclosure = target.closest("details"); disclosure; disclosure = disclosure.parentElement?.closest("details") ?? null) disclosure.open = true;
      highlight = target.closest<HTMLElement>(".settings-row, section") ?? target;
      highlight.classList.add("settings-search-highlight"); highlight.scrollIntoView?.({ block: "center" });
      // SelectMenu renders a hidden native select before its visible trigger.
      const control = ':is(input, textarea, select, button):not([aria-hidden="true"], [type="hidden"], :disabled)';
      (target.matches(control) ? target : highlight.querySelector<HTMLElement>(control))?.focus({ preventScroll: true });
      timer = window.setTimeout(() => highlight?.classList.remove("settings-search-highlight"), 2200);
      stopPending();
    };

    const observer = new MutationObserver(locate);
    observer.observe(page, { childList: true, subtree: true });
    document.addEventListener("focusin", handleFocusIn, true);
    document.addEventListener("keydown", handleKeyDown, true);
    locate();
    return () => {
      stopPending();
      if (timer !== undefined) window.clearTimeout(timer);
      highlight?.classList.remove("settings-search-highlight");
    };
  }, [active, searchTarget]);

  const accountSummary = official.error ? t("当前对话账号读取失败")
    : binding ? `${maskEmailForPrivacy(binding.label || binding.provider || "")} · ${official.selection?.models.find(model => model.id === binding.model)?.name || binding.model || t("默认模型")}`
    : official.selection ? `${t("API 服务")} · ${providerDisplayName(payload?.provider_profiles?.[currentProvider]) || currentProvider} · ${currentModel || t("默认模型")}`
    : t("正在读取当前对话账号…");

  return <main ref={pageRef} className="settings-workspace settings-center models-accounts-workspace" hidden={!active} aria-label={t("模型与账号")} tabIndex={-1}>
    <div className="settings-panel-frame">
      <ModelsToolbar active={active} label={t(returnsToChat ? "返回对话" : "返回")} onBack={closeModelsPage} />
      <section className="settings-center-main" data-settings-panel="" aria-labelledby="models-accounts-title">
        <div className="settings-page-header">
          <header className="settings-page-heading">
            <div className="settings-page-heading-copy">
              <h1 ref={headingRef} id="models-accounts-title" tabIndex={-1}>{t("模型与账号")}</h1>
              {conversationId && <p className="models-current-conversation" role="status">
                <span>{t("当前对话")}</span>
                <span>{accountSummary}</span>
                {unavailable && <span>{t(unavailable)}</span>}
              </p>}
            </div>
            {conversationId && official.error && <div className="settings-page-heading-actions">
              <button type="button" className="settings-action-button" onClick={official.read}>{t("重试")}</button>
            </div>}
          </header>
        </div>
        <div className="settings-center-content">
          <div className="settings-page-body models-accounts-body">
            <section className="settings-group" aria-label={t("官方智能体")}>
              <h2 className="settings-group-title" data-divider="false">{t("官方智能体")}</h2>
              <Suspense fallback={<div className="settings-load-state" role="status">{t("正在加载页面")}</div>}>
                <OfficialAgentsSettings active={active} currentConnectionId={binding?.connection_id} />
              </Suspense>
            </section>
            <section className="settings-group" aria-label={t("API 服务")}>
              <header className="settings-section-heading models-api-header">
                <h2 className="settings-group-title">{t("API 服务")}</h2>
                <p className="settings-section-description">{t(binding
                  ? "保存配置仅更新 API 服务；已登录订阅账号与 API 模型可在输入框模型栏随时切换。"
                  : conversationId && (!official.selection || official.error) ? "当前对话账号尚未确认，保存仅更新 API 配置；已登录账号可在输入框模型栏切换。"
                  : "设为默认 API 服务；保存配置会应用到当前 API 对话，授权的订阅模型可直接从输入框切换。")}</p>
                <div ref={setApiHeaderActions} className="models-api-header-actions" />
              </header>
              {loadState === "error" && <div className="settings-load-state" data-tone="danger" role="alert">
                {!payload && <span className="settings-load-state-icon" aria-hidden="true"><ServerOff /></span>}
                <div className="settings-load-state-copy"><strong>{t(payload ? "模型设置刷新失败，编辑草稿已保留" : "模型设置暂时不可用")}</strong>
                  {!payload && <span>{t("检查后端连接后重试。")}</span>}<code>{loadError}</code></div>
                <button type="button" className="settings-action-button" onClick={load}>{t("重试")}</button>
              </div>}
              {!payload && loadState !== "error" && <div className="settings-load-state" role="status" aria-live="polite">
                <span className="settings-load-state-spinner" aria-hidden="true" /><div className="settings-load-state-copy"><strong>{t("正在加载模型设置")}</strong><span>{t("正在读取提供商与模型配置。")}</span></div>
              </div>}
              {payload && <Suspense fallback={<div className="settings-load-state" role="status">{t("正在加载模型设置")}</div>}>
                <ProviderTab selectedProvider={provider} settingsPayload={payload} settingsPayloadRef={payloadRef}
                  onProviderChange={setProvider} onSettingsPayloadChange={receiveSaved} searchTarget={searchTarget ?? undefined} isActive={active}
                  applyToConversation={!conversationId || Boolean(official.selection && !official.error && !binding)}
                  headerActionsContainer={apiHeaderActions} />
              </Suspense>}
            </section>
          </div>
        </div>
      </section>
    </div>
  </main>;
});
