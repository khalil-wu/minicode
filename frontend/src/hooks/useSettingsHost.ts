import { useEffect } from "react";
import { create } from "zustand";
import { desktop, type SettingsHost } from "../desktop/runtime";
import { currentSettingsHost, listSettingsHosts } from "../protocol/settings-host";

type SettingsHostState = {
  selectedHostId: string;
  hosts: SettingsHost[];
  error: string;
  selectHost(hostId: string): void;
  loadHosts(): Promise<void>;
};

const initialHost = currentSettingsHost();
export const useSettingsHostStore = create<SettingsHostState>(set => ({
  selectedHostId: initialHost.id,
  hosts: [initialHost],
  error: "",
  selectHost: selectedHostId => set({ selectedHostId }),
  loadHosts: async () => {
    try { set({ hosts: await listSettingsHosts(), error: "" }); }
    catch (error) { set({ error: error instanceof Error ? error.message : String(error) }); }
  },
}));

export function useSettingsHost(active: boolean) {
  const state = useSettingsHostStore();
  const selectedHost = state.hosts.find(host => host.id === state.selectedHostId)
    ?? state.hosts.find(host => host.kind === "local")!;
  useEffect(() => {
    if (!active) return;
    void state.loadHosts();
    return desktop()?.connections?.onChanged(() => { void state.loadHosts(); });
  }, [active, state.loadHosts]);
  return { ...state, selectedHost, hostId: selectedHost.id };
}
