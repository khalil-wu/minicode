import { useEffect, useMemo, useRef, useState } from "react";
import { getWebSocket } from "./useWebSocket";
import { useAppStore } from "../stores";
import { conversationWorkspacePath } from "../stores/shared-helpers";
import { sendClientCommand } from "../protocol/ws-outbox";
import { useI18n } from "../i18n";
import { captureMarketplaceReturnFocus } from "../lib/settings-navigation";
import { readComputerUseSettings, removeComputerUseAppApproval, updateComputerUsePlugin, type ComputerUseApprovedApp,
  type ComputerUsePluginAction, type ComputerUsePluginControl, type ComputerUseSettingsOwner,
  type ComputerUseSettingsSnapshot } from "../protocol/computer-use-settings";

type Scope = {
  owner: ComputerUseSettingsOwner;
  lifetime: AbortController;
  request: number;
  busy: boolean;
  data: ComputerUseSettingsSnapshot | null;
};
type State = { scope: Scope | null; data: ComputerUseSettingsSnapshot | null; loading: boolean; error: string;
  removing: string | null; pluginPending: string | null };
type Mutation = { kind: "remove"; app: ComputerUseApprovedApp; surfaceError?: boolean }
  | { kind: "plugin"; control: ComputerUsePluginControl; action: ComputerUsePluginAction };
export type ComputerUseMutationResult = { ok: boolean; error: string; retired?: boolean };

export function useComputerUseSettings(active: boolean, visible = active) {
  const { t } = useI18n();
  const connected = useAppStore(state => state.isConnected);
  const conversationId = useAppStore(state => state.conversationId);
  const workingDirectory = useAppStore(state => state.workingDirectory);
  // The server resolves its workspace from the active conversation summary.
  // A selected Home project belongs to the draft until its first turn.
  const sessionRoot = useAppStore(state => {
    if (!state.conversationId) return null;
    const conversation = state.conversations.find(item => item.id === state.conversationId);
    const path = conversation ? conversationWorkspacePath(conversation) : state.workingDirectory;
    return path && !path.startsWith("file:") ? path : null;
  });
  const registryVersion = useAppStore(state => state.runtimeCapabilities?.mcp_registry_version);
  const sessionId = connected ? getWebSocket()?.sessionId : undefined;
  // A project switch must still retire reads and open confirmations on Home.
  const owner = useMemo<ComputerUseSettingsOwner | null>(() => active && sessionId ? {
    session_id: sessionId, conversation_id: conversationId, workspace_root: sessionRoot,
  } : null, [active, sessionId, conversationId, sessionRoot, workingDirectory]);
  const current = useRef<Scope | null>(null);
  const lastRegistryVersionRef = useRef<number | undefined>(registryVersion);
  const [state, setState] = useState<State>({ scope: null, data: null, loading: false, error: "", removing: null, pluginPending: null });
  const view: State = state.scope?.owner === owner && state.scope === current.current ? state
    : { scope: null, data: null, loading: owner !== null, error: "", removing: null, pluginPending: null };

  const readScope = (scope: Scope, options: { silent?: boolean } = {}) => {
    if (scope.busy) {
      return;
    }
    const request = ++scope.request;
    if (!options.silent || !scope.data) {
      setState({ scope, data: scope.data, loading: true, error: "", removing: null, pluginPending: null });
    }
    void readComputerUseSettings(scope.owner, scope.lifetime.signal).then(data => {
      if (current.current !== scope || scope.lifetime.signal.aborted || request !== scope.request) return;
      scope.data = data;
      setState({ scope, data, loading: false, error: "", removing: null, pluginPending: null });
    }, error => {
      if (current.current !== scope || scope.lifetime.signal.aborted || request !== scope.request) return;
      setState({ scope, data: scope.data, loading: false, error: error instanceof Error ? error.message : String(error), removing: null, pluginPending: null });
    });
  };

  useEffect(() => {
    if (!owner) { current.current = null; setState({ scope: null, data: null, loading: false, error: "", removing: null, pluginPending: null }); return; }
    const scope: Scope = { owner, lifetime: new AbortController(), request: 0, busy: false, data: null };
    current.current = scope;
    lastRegistryVersionRef.current = useAppStore.getState().runtimeCapabilities?.mcp_registry_version;
    const read = () => readScope(scope, { silent: Boolean(scope.data) });
    readScope(scope, { silent: false });
    window.addEventListener("focus", read);
    return () => { scope.lifetime.abort(); if (current.current === scope) current.current = null; window.removeEventListener("focus", read); };
  }, [owner]);

  useEffect(() => {
    if (registryVersion === lastRegistryVersionRef.current) return;
    lastRegistryVersionRef.current = registryVersion;
    const scope = current.current;
    if (!scope || scope.lifetime.signal.aborted) return;
    readScope(scope, { silent: true });
  }, [registryVersion]);

  // Desktop wcWY.so refreshes the approvals query on entry. The sidebar
  // prefetch can be older than approvals written by another window.
  useEffect(() => {
    const scope = current.current;
    if (visible && scope && scope === state.scope && !state.loading) {
      readScope(scope, { silent: Boolean(scope.data) });
    }
  }, [visible]);

  const originalScope = () => {
    const scope = view.scope;
    const snapshot = view.data;
    if (!scope || !snapshot || current.current !== scope || scope.lifetime.signal.aborted
      || !scope.data || scope.data.provider_id !== snapshot.provider_id || scope.data.selection_id !== snapshot.selection_id) return null;
    return scope;
  };
  const mutateResult = async (change: Mutation): Promise<ComputerUseMutationResult> => {
    const scope = originalScope();
    const snapshot = scope?.data;
    if (!scope || !snapshot || scope.busy) return { ok: false, error: "", retired: true };
    const surfaceError = change.kind !== "remove" || change.surfaceError !== false;
    scope.busy = true;
    ++scope.request;
    setState({ scope, data: scope.data, loading: false, error: "",
      removing: change.kind === "remove" ? change.app.app_id : null,
      pluginPending: change.kind === "plugin" ? change.control.id : null });
    try {
      const data = change.kind === "remove"
        ? await removeComputerUseAppApproval(scope.owner, snapshot, change.app, scope.lifetime.signal)
        : await updateComputerUsePlugin(scope.owner, snapshot, change.control, change.action, scope.lifetime.signal);
      if (current.current !== scope || scope.lifetime.signal.aborted) return { ok: false, error: "", retired: true };
      scope.data = data;
      if (change.kind === "plugin") {
        sendClientCommand({ type: "skills.list" }, { silent: true });
        sendClientCommand({ type: "mcp.list" }, { silent: true });
        sendClientCommand({ type: "runtime.capabilities.inspect", source: "settings.computer-use" }, { silent: true });
      }
      const error = data.runtime_refresh?.ok === false
        ? [...data.runtime_refresh.errors ?? [], ...data.runtime_refresh.warnings ?? []].join("；") || t("插件配置已保存，但运行时尚未完成加载。") : "";
      setState({ scope, data, loading: false, error: surfaceError ? error : "", removing: null, pluginPending: null });
      return { ok: error === "", error };
    } catch (error) {
      if (current.current !== scope || scope.lifetime.signal.aborted) return { ok: false, error: "", retired: true };
      const message = error instanceof Error ? error.message : String(error);
      setState({ scope, data: scope.data, loading: false, error: surfaceError ? message : "", removing: null, pluginPending: null });
      return { ok: false, error: message };
    } finally {
      scope.busy = false;
    }
  };
  const mutate = async (change: Mutation): Promise<boolean> => (await mutateResult(change)).ok;
  const openPluginDetails = (control: ComputerUsePluginControl) => {
    if (!originalScope()) return;
    const trigger = typeof document !== "undefined" ? (document.activeElement as HTMLElement | null) : null;
    const store = useAppStore.getState();
    if (!store.skillsMarketplaceOpen) {
      store.toggleSkillsMarketplace("settings", "plugins", "computerUse");
    } else {
      useAppStore.setState({
        skillsMarketplaceTab: "plugins",
        skillsMarketplaceReturnTarget: "settings",
        skillsMarketplaceReturnSettingsTab: "computerUse",
        skillsMarketplaceSelectedCategoryId: null,
      });
    }
    useAppStore.setState({ skillsMarketplaceSelectedPluginId: control.plugin_id });
    captureMarketplaceReturnFocus({
      tab: "computerUse",
      element: trigger?.closest<HTMLElement>("button.settings-computer-use-plugin-details") ?? trigger,
      selector: `[data-settings-tab="computerUse"] button[data-plugin-id=${JSON.stringify(control.plugin_id)}]:not(:disabled)`,
      fallbackSelector: `[data-settings-tab="computerUse"] button:not(:disabled), [data-settings-tab="computerUse"] [tabindex]:not([tabindex="-1"])`,
    });
  };
  return { ...view, remove: (app: ComputerUseApprovedApp) => mutate({ kind: "remove", app }),
    removeWithResult: (app: ComputerUseApprovedApp, options?: { surfaceError?: boolean }) => mutateResult({ kind: "remove", app, ...options }),
    updatePlugin: (control: ComputerUsePluginControl, action: ComputerUsePluginAction) => mutate({ kind: "plugin", control, action }), openPluginDetails };
}
