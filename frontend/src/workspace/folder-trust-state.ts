import { formatSourceMessage, getAppLocale } from "../i18n";
import { apiBase, authHeaders, fetchWithTimeout } from "../protocol/api";

type TrustState = { path: string; trustLevel: "trusted" | "untrusted" | null; trusted: boolean };

export async function readSourceState(folder: string, signal?: AbortSignal): Promise<TrustState> {
  const url = new URL("/api/workspace/trust-state", apiBase());
  url.searchParams.set("path", folder);
  const response = await fetchWithTimeout(url, { headers: authHeaders(), signal });
  if (!response.ok) throw new Error(response.statusText);
  const state = await response.json() as TrustState;
  if (typeof state?.path !== "string" || !state.path.trim() || typeof state.trusted !== "boolean" || ![null, "trusted", "untrusted"].includes(state.trustLevel)) {
    throw new Error(formatSourceMessage(getAppLocale(), { id: "projectSetup.cloudFolders.readError" }));
  }
  return state;
}
