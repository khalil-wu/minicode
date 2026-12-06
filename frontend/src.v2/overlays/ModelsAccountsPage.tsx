import { lazy, memo, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { useI18n } from "../i18n";
import { useAppStore } from "../stores";
import { fetchLLMSettings } from "../protocol/api";
import { sendClientCommand } from "../protocol/ws-outbox";
import { visitNavigationRoot } from "../lib/page-navigation";
import { ArrowLeft, ServerOff } from "../lib/icons";
import { useEscapeKey } from "../hooks/useFocusTrap";
import { officialAgentUnavailableMessage, useOfficialAgentSelection } from "../hooks/useOfficialAgentSelection";
import { type LLMSettingsPayload, type ProviderId, providerDisplayName, toUiProvider } from "./settingsShared";
import { formatSettingsLoadError } from "./settingsLoad";
import "./SettingsCenter.css";
import "./ModelsAccountsPage.css";

const ProviderTab = lazy(() => import("./ProviderTab").then(module => ({ default: memo(module.ProviderTab) })));
const OfficialAgentsSettings = lazy(() => import("./OfficialAgentsSettings").then(module => ({ default: module.OfficialAgentsSettings })));

/** Retained separately from settings so closing either page preserves its edits. */
export const ModelsAccountsPage = memo(function ModelsAccountsPage() {
  const { t, locale } = useI18n();
  const isEn = locale === "en-US";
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
  const [loadState, setLoadState] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [loadError, setLoadError] = useState("");
  const exit = useCallback(() => visitNavigationRoot("home"), []);
  useEscapeKey(exit, active, pageRef);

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
    if (!active || !searchTarget) return;
    let highlight: HTMLElement | undefined;
    let timer: number;
    const locate = () => {
      const target = Array.from(pageRef.current?.querySelectorAll<HTMLElement>("h3, .settings-row-title, [aria-label]") ?? [])
        .find(element => element.textContent?.trim() === searchTarget || element.getAttribute("aria-label") === searchTarget);
      if (!target) return;
      for (let disclosure = target.closest("details"); disclosure; disclosure = disclosure.parentElement?.closest("details") ?? null) disclosure.open = true;
      highlight = target.closest<HTMLElement>(".settings-row, section") ?? target;
      highlight.classList.add("settings-search-highlight"); highlight.scrollIntoView?.({ block: "center" });
      (target.matches("input, textarea, select, button") ? target : highlight.querySelector<HTMLElement>("input, textarea, select, button"))?.focus({ preventScroll: true });
      timer = window.setTimeout(() => highlight?.classList.remove("settings-search-highlight"), 2200); observer.disconnect();
    };
    const observer = new MutationObserver(locate);
    observer.observe(pageRef.current!, { childList: true, subtree: true }); locate();
    return () => { observer.disconnect(); window.clearTimeout(timer); highlight?.classList.remove("settings-search-highlight"); };
  }, [active, searchTarget, payload]);

  return <main ref={pageRef} className="settings-workspace settings-center models-accounts-workspace" hidden={!active} aria-label={t("模型与账号")} tabIndex={-1}>
    <section className="settings-center-main" data-settings-panel="" aria-labelledby="models-accounts-title">
      <div className="settings-page-header"><header className="settings-page-heading" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}><div className="settings-page-heading-copy" style={{ display: "flex", alignItems: "center", gap: 10 }}>
        <button
          type="button"
          className="settings-action-button"
          data-testid="models-accounts-back-btn"
          aria-label={conversationId ? t("返回对话") : (isEn ? "Back" : "返回")}
          onClick={exit}
          style={{ display: "inline-flex", alignItems: "center", gap: 6 }}
        >
          <ArrowLeft size={15} aria-hidden="true" />
          <span>{conversationId ? t("返回对话") : (isEn ? "Back" : "返回")}</span>
        </button>
        <h1 ref={headingRef} id="models-accounts-title" tabIndex={-1}>{t("模型与账号")}</h1>
      </div></header></div>
      <div className="settings-center-content"><div className="settings-page-body models-accounts-body">
        {conversationId && <div className="settings-row models-current-conversation" role="status">
          <div className="settings-row-copy"><div className="settings-row-title">{t("当前对话")}</div>
            <div className="settings-row-description">{official.error ? t("当前对话账号读取失败") : binding
              ? `${binding.label} · ${official.selection?.models.find(model => model.id === binding.model)?.name || binding.model || t("默认模型")}`
              : official.selection ? `${t("API 服务")} · ${providerDisplayName(payload?.provider_profiles?.[currentProvider]) || currentProvider} · ${currentModel || t("默认模型")}`
              : t(official.error ? "当前对话账号读取失败" : "正在读取当前对话账号…")}</div>
            {unavailable && <div className="settings-row-description">{t(unavailable)}</div>}
          </div>
          {official.error ? <button type="button" className="settings-action-button" onClick={official.read}>{t("重试")}</button>
            : <button type="button" className="settings-action-button" onClick={exit}>{t("返回对话")}</button>}
        </div>}
        <section className="settings-group" aria-label={t("官方智能体")}><h2 className="settings-group-title">{t("官方智能体")}</h2>
          <Suspense fallback={<div className="settings-load-state" role="status">{t("正在加载页面")}</div>}><OfficialAgentsSettings active={active} currentConnectionId={binding?.connection_id} /></Suspense>
        </section>
        <section className="settings-group" aria-label={t("API 服务")}><h2 className="settings-group-title">{t("API 服务")}</h2>
        <p className="settings-section-description">{t(binding
          ? "保存配置仅更新 API 服务；已登录订阅账号与 API 模型可在输入框模型栏随时切换。"
          : conversationId && (!official.selection || official.error) ? "当前对话账号尚未确认，保存仅更新 API 配置；已登录账号可在输入框模型栏切换。"
          : "设为默认 API 服务；保存配置会应用到当前 API 对话，授权的订阅模型可直接从输入框切换。")}</p>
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
            applyToConversation={!conversationId || Boolean(official.selection && !official.error && !binding)} />
        </Suspense>}
        </section>
      </div></div>
    </section>
  </main>;
});
