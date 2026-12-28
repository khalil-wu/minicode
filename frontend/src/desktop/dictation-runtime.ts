import { desktop, type MiniCodeDesktop } from "./runtime";

type DictationService = NonNullable<MiniCodeDesktop["dictation"]>;
export interface DictationSetupRuntime extends Pick<DictationService,
  "get" | "getSetup" | "getPreferences" | "getLocalRuntime" | "openProviderSettings" | "requestPermission" | "enable" | "started" | "insert" | "complete" | "onEvent" | "onState"> {
  locale: string;
  trialPress(value: boolean): Promise<void>;
  trialCancel(): Promise<void>;
  close(): Promise<void>;
  onError(callback: (message: string) => void): () => void;
  onLocale?(callback: (locale: string) => void): () => void;
}

declare global { interface Window { __MINICODE_DICTATION_SETUP__?: DictationSetupRuntime } }

export const dictationSetupRuntime = () => typeof window === "undefined" ? undefined : window.__MINICODE_DICTATION_SETUP__;
export const dictationHost = () => dictationSetupRuntime() ?? desktop()?.dictation;
