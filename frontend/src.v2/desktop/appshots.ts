import { useEffect, useState, useSyncExternalStore } from "react";
import { apiBase } from "../protocol/api";
import { readAgentConfigSettings } from "../protocol/agent-config-settings";
import { useAppStore } from "../stores";
import type { ComposerAttachment } from "../stores/types";
import { desktop, type AppshotContext, type AppshotState, type MiniCodeDesktop } from "./runtime";

const escapeAttribute = (value: string) => value.replaceAll("&", "&amp;").replaceAll('"', "&quot;")
  .replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/** Codex evsE.my: app identity, image attachment name, and escaped native AX content. */
export function formatAppshotContext(context: AppshotContext): string {
  const attributes = [`app="${escapeAttribute(context.appName)}"`, `bundle-identifier="${escapeAttribute(context.bundleIdentifier)}"`];
  if (context.windowTitle?.trim()) attributes.push(`window-title="${escapeAttribute(context.windowTitle.trim())}"`);
  if (context.imageName?.trim()) attributes.push(`image="${escapeAttribute(context.imageName)}"`);
  const tree = context.axTree.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  return [`<appshot ${attributes.join(" ")}>`, tree, "</appshot>"].join("\n");
}

export function formatComposerAppshots(attachments: readonly ComposerAttachment[]): string {
  const contexts = attachments.flatMap(attachment => attachment.status === "ready" && attachment.appshotContext
    ? [attachment.appshotContext] : []);
  return contexts.length ? `# Applications mentioned by the user:\n${contexts.map(formatAppshotContext).join("\n\n")}` : "";
}

type AppshotsApi = NonNullable<MiniCodeDesktop["appshots"]>;
type AppshotsSnapshot = { state: AppshotState | null; error: string };
const emptySnapshot: AppshotsSnapshot = { state: null, error: "" };
function createStateOwner(api: AppshotsApi) {
  let snapshot: AppshotsSnapshot = emptySnapshot;
  let revision = 0;
  let stop: (() => void) | undefined;
  const listeners = new Set<() => void>();
  const receive = (state: AppshotState) => { revision++; snapshot = { state, error: "" }; for (const listener of listeners) listener(); };
  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      if (listeners.size === 1) {
        stop = api.onStateChanged(receive);
        const requested = revision;
        void api.get().then(state => { if (revision === requested) receive(state); }).catch(reason => {
          if (revision !== requested) return;
          revision++;
          snapshot = { state: snapshot.state, error: reason instanceof Error ? reason.message : String(reason) };
          for (const listener of listeners) listener();
        });
      }
      return () => { listeners.delete(listener); if (!listeners.size) { revision++; stop!(); stop = undefined; } };
    },
  };
}
const stateOwners = new WeakMap<AppshotsApi, ReturnType<typeof createStateOwner>>();
const absentOwner = { getSnapshot: () => emptySnapshot, subscribe: () => () => {} };

export function useAppshotsState(): AppshotsSnapshot {
  const api = desktop()?.appshots;
  if (api && !stateOwners.has(api)) stateOwners.set(api, createStateOwner(api));
  const owner = api ? stateOwners.get(api)! : absentOwner;
  return useSyncExternalStore(owner.subscribe, owner.getSnapshot);
}

export function useAppshotsAvailability(active = true) {
  const workspaceRoot = useAppStore(state => state.workingDirectory);
  const connected = useAppStore(state => state.isConnected);
  const endpoint = apiBase();
  const api = desktop()?.appshots;
  const [snapshot, setSnapshot] = useState<{ owner: string; allowed: boolean | null; error: string }>({ owner: "", allowed: null, error: "" });
  const owner = JSON.stringify([endpoint, workspaceRoot]);
  useEffect(() => {
    if (!active || !connected || !api) { setSnapshot({ owner, allowed: null, error: "" }); return; }
    let controller: AbortController | undefined;
    const read = () => {
      controller?.abort(); controller = new AbortController();
      const signal = controller.signal;
      void readAgentConfigSettings(workspaceRoot, signal).then(config => {
        if (!signal.aborted) setSnapshot({ owner, allowed: config.requirements.allow_appshots !== false, error: "" });
      }).catch(reason => {
        if (!signal.aborted) setSnapshot({ owner, allowed: null, error: reason instanceof Error ? reason.message : String(reason) });
      });
    };
    read(); window.addEventListener("focus", read);
    return () => { controller?.abort(); window.removeEventListener("focus", read); };
  }, [active, api, connected, endpoint, owner, workspaceRoot]);
  return snapshot.owner === owner ? snapshot : { owner, allowed: null, error: "" };
}

const composers = new Map<object, boolean>();
const composerListeners = new Set<() => void>();
export const appshotComposerAvailable = () => [...composers.values()].some(Boolean);
export const subscribeAppshotComposer = (listener: () => void) => { composerListeners.add(listener); return () => { composerListeners.delete(listener); }; };
export function useAppshotComposer(acceptsAppshots: boolean) {
  useEffect(() => {
    const owner = {}; composers.set(owner, acceptsAppshots);
    for (const listener of composerListeners) listener();
    return () => { composers.delete(owner); for (const listener of composerListeners) listener(); };
  }, [acceptsAppshots]);
}
