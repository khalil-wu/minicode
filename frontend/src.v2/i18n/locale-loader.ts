import { canonicalLocale, findLocaleCatalog, getLocaleCatalogs, type LocaleCatalogEntry } from "./locale";

export type LocaleMessages = Readonly<Record<string, string>>;
const completed = new WeakMap<LocaleCatalogEntry, LocaleMessages>();
const pending = new WeakMap<LocaleCatalogEntry, Promise<LocaleMessages>>();

async function readCatalog(file: string): Promise<string[]> {
  const response = await fetch(`${import.meta.env.BASE_URL}locales/${file}`);
  if (!response.ok) throw new Error(`Could not load locale catalog: ${response.status}`);
  if (!response.body) throw new Error("Could not load locale catalog: empty response body");
  return new Response(response.body.pipeThrough(new DecompressionStream("gzip"))).json() as Promise<string[]>;
}

export function getCachedLocaleMessages(locale: string): LocaleMessages | undefined {
  // The native owner keeps the matched entry while canonicalizing its rendered
  // locale (for example tl -> fil). Reuse that loaded entry for plain helpers.
  const entry = findLocaleCatalog(locale) ?? getLocaleCatalogs().find(entry => canonicalLocale(entry.locale) === locale);
  return entry ? completed.get(entry) : undefined;
}

export function loadLocaleMessages(entry: LocaleCatalogEntry): Promise<LocaleMessages> {
  const cached = completed.get(entry);
  if (cached) return Promise.resolve(cached);
  const existing = pending.get(entry);
  if (existing) return existing;
  const request = Promise.all([readCatalog(entry.keys), readCatalog(entry.values)]).then(([keys, values]) => {
    const messages = Object.fromEntries(keys.map((key, index) => [key, values[index]]));
    if (entry.locale === "de-DE") messages["settings.consumerBilling.cancelPlanButton"] = "Verträge hier kündigen";
    completed.set(entry, messages);
    return messages;
  }).finally(() => pending.delete(entry));
  pending.set(entry, request);
  return request;
}
