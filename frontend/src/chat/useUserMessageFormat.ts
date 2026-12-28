import { useSyncExternalStore } from "react";
import { useAppStore } from "../stores";
import { useLocalUserMessageFormat, type LocalUserMessageFormat } from "./local-user-message-formats";

const withoutDefault = () => () => {};
const noDefault = () => null;
const composerPlainTextMode = () => useAppStore.getState().composerPlainTextMode;

// y5H2.en waits for the message record. Only a settled missing record reads
// the global composer preference; a saved format owns the message thereafter.
export function useUserMessageFormat(hostId: string, clientUserMessageId: string | null | undefined,
  localComposerFormat?: LocalUserMessageFormat | null): {
  format: LocalUserMessageFormat | undefined;
  isPending: boolean;
} {
  const local = useLocalUserMessageFormat(hostId, localComposerFormat == null ? clientUserMessageId : null);
  const format = localComposerFormat ?? local.data;
  const needsDefault = !local.isPending && format == null;
  const plainText = useSyncExternalStore(needsDefault ? useAppStore.subscribe : withoutDefault,
    needsDefault ? composerPlainTextMode : noDefault, needsDefault ? composerPlainTextMode : noDefault);
  return { format: format ?? (needsDefault ? plainText ? "plain" : "markdown" : undefined),
    isPending: local.isPending };
}
