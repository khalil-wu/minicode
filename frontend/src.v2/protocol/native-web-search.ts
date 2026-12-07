/** ext/items/src/web_search.rs: opaque results stay outside model text. */
export type NativeWebSearchAction =
  | { type: "search"; query: string | null; queries: string[] | null }
  | { type: "openPage"; url: string | null }
  | { type: "findInPage"; url: string | null; pattern: string | null }
  | { type: "other" };

export interface NativeWebSearchDetails {
  query: string;
  action: NativeWebSearchAction | null;
  results: unknown[] | null;
}

const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const nullableString = (value: unknown) => value === null || typeof value === "string";

export function isNativeWebSearchDetails(value: unknown): value is NativeWebSearchDetails {
  if (!object(value) || typeof value.query !== "string" || !(value.results === null || Array.isArray(value.results))) return false;
  const action = value.action;
  if (action === null) return true;
  if (!object(action)) return false;
  switch (action.type) {
    case "search": return nullableString(action.query) && (action.queries === null
      || Array.isArray(action.queries) && action.queries.every(query => typeof query === "string"));
    case "openPage": return nullableString(action.url);
    case "findInPage": return nullableString(action.url) && nullableString(action.pattern);
    case "other": return true;
    default: return false;
  }
}

/** Original FkWE text_result schema and VmSA URL converter. */
export function nativeWebSearchSources(results: unknown[] | null) {
  const seen = new Set<string>();
  return (results ?? []).flatMap(result => {
    if (!object(result) || result.type !== "text_result" || typeof result.url !== "string") return [];
    try {
      const url = new URL(result.url);
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || seen.has(url.href)) return [];
      seen.add(url.href);
      const label = `${url.host.replace(/^www\./u, "")}${url.pathname}`;
      const title = typeof result.title === "string" ? result.title.trim() : "";
      return [{ url: url.href, title: title || label, host: url.hostname.replace(/^www\./u, "") }];
    } catch { return []; }
  });
}
