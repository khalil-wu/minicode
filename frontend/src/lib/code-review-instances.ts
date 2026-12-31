import { apiBase, authHeaders, errorMessageFromResponseText, fetchWithTimeout } from "../protocol/api";
import type { CodeReviewProvider } from "./code-review-navigation";

/**
 * Connected code-hosting instances offered by the Settings › Code Review instance selector.
 * Mirrors Codex 26.1218.102019 Settings › Code Review › App preferences (settings.codeReview.instance.*):
 * the active provider always offers its public hostname plus any connected instance reported by the
 * backend (`gh auth status` / `glab auth status`).
 */
export interface CodeReviewInstance {
  hostname: string;
  name: string;
}

export interface CodeReviewInstanceOption {
  key: string;
  hostname: string;
  name: string;
  value: string;
}

export const defaultCodeReviewInstance = (provider: CodeReviewProvider): string =>
  provider === "gitlab" ? "gitlab.com" : "github.com";

/** Preference values store the bare lowercase hostname used by workspace-prs target_host. */
export const normalizeCodeReviewInstance = (value: unknown): string =>
  String(value ?? "")
    .trim()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//i, "")
    .replace(/\/.*$/, "")
    .trim()
    .toLowerCase();

export const codeReviewInstanceOptions = (
  provider: CodeReviewProvider,
  instances: readonly CodeReviewInstance[],
): CodeReviewInstanceOption[] => {
  const defaultHostname = defaultCodeReviewInstance(provider);
  const out: CodeReviewInstanceOption[] = [{ key: defaultHostname, hostname: defaultHostname, name: "", value: defaultHostname }];
  const seen = new Set<string>([defaultHostname]);
  for (const instance of instances) {
    const hostname = normalizeCodeReviewInstance(instance?.hostname);
    if (!hostname || seen.has(hostname)) continue;
    seen.add(hostname);
    const name = String(instance?.name ?? "").trim();
    out.push({ key: hostname, hostname, name, value: hostname });
  }
  return out;
};

export async function fetchCodeReviewInstances(
  provider: CodeReviewProvider,
  signal?: AbortSignal,
): Promise<CodeReviewInstance[]> {
  const url = new URL("/api/code-review/instances", apiBase());
  url.searchParams.set("provider", provider === "gitlab" ? "gitlab" : "github");
  const response = await fetchWithTimeout(url, { headers: authHeaders(), signal });
  if (!response.ok) {
    throw new Error(errorMessageFromResponseText(await response.text(), response.statusText));
  }
  const data = (await response.json()) as { instances?: unknown };
  const raw = Array.isArray(data?.instances) ? data.instances : [];
  return raw
    .filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === "object")
    .map((entry) => ({
      hostname: normalizeCodeReviewInstance(entry.hostname),
      name: typeof entry.name === "string" ? entry.name.trim() : "",
    }))
    .filter((entry) => entry.hostname.length > 0);
}
