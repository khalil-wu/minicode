import { useEffect } from "react";
import type { NativeDictationEvent } from "../desktop/runtime";
import { dictationHost } from "../desktop/dictation-runtime";
import { composerDictationTarget, dictationController, type DictationConfirmation, type DictationTarget } from "../composer/dictation-controller";
import { pushToast } from "../overlays/ToastContainer";
import { ensureDesktopDictationPreferences } from "../lib/dictation-preferences";

export function useNativeDictation(trialTarget?: (event: NativeDictationEvent) => DictationTarget | undefined, onError?: (error: unknown) => void) {
  useEffect(() => {
    const native = dictationHost();
    if (!native) return;
    type Session = { token: string; confirm: (value: boolean) => void; completed: boolean };
    let session: Session | undefined;
    const report = onError ?? ((error: unknown) => { pushToast(error instanceof Error ? error.message : String(error), "error"); });
    const complete = (current: Session) => {
      if (current.completed) return;
      current.completed = true; current.confirm(false);
      if (session === current) session = undefined;
      void native.complete(current.token).catch(report);
    };
    const unsubscribe = dictationController.subscribe(() => { if (session && dictationController.getSnapshot().phase === "idle") complete(session); });
    const stop = native.onEvent(event => {
      if (event.action === "start") {
        if (dictationController.getSnapshot().phase !== "idle") { void native.complete(event.token).catch(report); return; }
        const element = document.activeElement;
        const inComposer = event.targetKind === "composer" && element?.closest(".composer-container");
        const appEditable = element?.matches("input, textarea, [contenteditable='true'], [role='textbox']") || element?.closest("[contenteditable='true']");
        const target = event.targetKind === "trial" ? trialTarget?.(event) : inComposer ? composerDictationTarget() : { kind: "external" as const, token: event.token, insert: (text: string) => {
          if (event.targetKind === "composer" && (!appEditable || !element?.isConnected || document.activeElement !== element)) return Promise.resolve(false);
          return native.insert(event.token, text);
        } };
        if (!target) { void native.complete(event.token).catch(report); return; }
        let resolve!: (value: boolean) => void;
        let settled = false;
        const confirmation: DictationConfirmation = { confirmed: false, result: new Promise<boolean>(value => { resolve = value; }) };
        const current = session = { token: event.token, completed: false, confirm: (value: boolean) => {
          if (settled) return;
          settled = true; confirmation.confirmed = value; resolve(value);
        } };
        if (!event.pendingConfirmation) current.confirm(true);
        const starting = dictationController.start(target, confirmation);
        void native.started(current.token).then(accepted => {
          if (!accepted && session === current) { current.confirm(false); dictationController.stop("cancelled"); complete(current); }
        }).catch(reason => {
          if (session === current) { current.confirm(false); dictationController.stop("cancelled"); complete(current); }
          report(reason);
        });
        void starting.then(() => { if (session === current && dictationController.getSnapshot().phase === "idle") complete(current); });
      } else if (session?.token === event.token) {
        if (event.action === "confirm") session.confirm(true);
        else { session.confirm(false); dictationController.stop(event.action === "cancel" ? "cancelled" : "saved"); }
      }
    });
    void native.get().catch(report);
    void ensureDesktopDictationPreferences().catch(report);
    return () => {
      stop(); unsubscribe(); session?.confirm(false); dictationController.stop("interrupted");
      if (session) complete(session);
    };
  }, [trialTarget, onError]);
}
