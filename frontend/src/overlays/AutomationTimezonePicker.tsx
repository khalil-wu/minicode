import { useEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "../i18n";
import { formatTimezoneDisplayLabel } from "../lib/automation-schedule";

/** Codex automations.timeZones.* named-zone map (chunk 29274, module ryPu). */
const NAMED_TIME_ZONES: ReadonlyArray<[iana: string, key: string, english: string]> = [
  ["Etc/GMT+12", "automations.timeZones.bakerIsland", "Baker Island Time"],
  ["Etc/GMT+11", "automations.timeZones.samoa", "Samoa Standard Time"],
  ["Etc/GMT+10", "automations.timeZones.hawaii", "Hawaii Standard Time"],
  ["Etc/GMT+9", "automations.timeZones.alaska", "Alaska Standard Time"],
  ["Etc/GMT+8", "automations.timeZones.pacific", "Pacific Standard Time (PST)"],
  ["Etc/GMT+7", "automations.timeZones.mountain", "Mountain Standard Time (MST)"],
  ["Etc/GMT+6", "automations.timeZones.central", "Central Standard Time (CST)"],
  ["Etc/GMT+5", "automations.timeZones.eastern", "Eastern Standard Time (EST)"],
  ["Etc/GMT+4", "automations.timeZones.atlantic", "Atlantic Standard Time (AST)"],
  ["Etc/GMT+3", "automations.timeZones.argentinaBrazil", "Argentina / Brazil Time"],
  ["Etc/GMT+2", "automations.timeZones.southGeorgia", "South Georgia Time"],
  ["Etc/GMT+1", "automations.timeZones.azores", "Azores Time"],
  ["UTC", "automations.timeZones.greenwich", "Greenwich Mean Time (GMT)"],
  ["Etc/GMT-1", "automations.timeZones.centralEuropean", "Central European Time (CET)"],
  ["Etc/GMT-2", "automations.timeZones.easternEuropean", "Eastern European Time (EET)"],
  ["Etc/GMT-3", "automations.timeZones.moscowEastAfrica", "Moscow / East Africa Time"],
  ["Etc/GMT-4", "automations.timeZones.gulf", "Gulf Standard Time"],
  ["Etc/GMT-5", "automations.timeZones.pakistan", "Pakistan Standard Time"],
  ["Etc/GMT-6", "automations.timeZones.bangladesh", "Bangladesh Standard Time"],
  ["Etc/GMT-7", "automations.timeZones.indochina", "Indochina Time"],
  ["Etc/GMT-8", "automations.timeZones.chinaSingapore", "China / Singapore Standard Time"],
  ["Etc/GMT-9", "automations.timeZones.japanKorea", "Japan / Korea Standard Time"],
  ["Etc/GMT-10", "automations.timeZones.australianEastern", "Australian Eastern Standard Time"],
  ["Etc/GMT-11", "automations.timeZones.solomonIslands", "Solomon Islands Time"],
  ["Etc/GMT-12", "automations.timeZones.newZealand", "New Zealand Standard Time"],
];
const NAMED_BY_IANA = new Map(NAMED_TIME_ZONES.map(([iana, key, english]) => [iana, { key, english }]));
const ALIASES: ReadonlyArray<[string, string]> = [
  ["Africa/Asmara", "Africa/Asmera"], ["America/Atikokan", "America/Coral_Harbour"],
  ["America/Nuuk", "America/Godthab"], ["Asia/Ho_Chi_Minh", "Asia/Saigon"],
  ["Asia/Kathmandu", "Asia/Katmandu"], ["Asia/Kolkata", "Asia/Calcutta"],
  ["Asia/Yangon", "Asia/Rangoon"], ["Atlantic/Faroe", "Atlantic/Faroe"],
  ["Europe/Kyiv", "Europe/Kiev"], ["Pacific/Chuuk", "Pacific/Truk"],
  ["Pacific/Kanton", "Pacific/Enderbury"], ["Pacific/Pohnpei", "Pacific/Ponape"],
];

export const localTimezone = () => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
};

function normalizeSearch(value: string): string {
  return value.toLowerCase().replace(/[\s._/()\u2013,-]+/g, " ").trim();
}

function zoneMinutes(timeZone: string, at: Date): number {
  try {
    const parts = new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", minute: "numeric", hourCycle: "h23" }).formatToParts(at);
    const hour = Number(parts.find(part => part.type === "hour")?.value ?? "0");
    const minute = Number(parts.find(part => part.type === "minute")?.value ?? "0");
    return hour * 60 + minute;
  } catch {
    return 0;
  }
}

function supportedTimeZones(): string[] {
  try {
    return typeof Intl.supportedValuesOf === "function" ? Intl.supportedValuesOf("timeZone") : [];
  } catch {
    return [];
  }
}

/** Display label used by both the trigger and picker rows: named Codex zone or generic IANA name. */
export function automationTimezoneLabel(
  locale: string,
  timezone: string,
  formatMessage: (descriptor: { id: string; defaultMessage?: string }) => string,
): string {
  const named = NAMED_BY_IANA.get(timezone);
  if (named) return formatMessage({ id: named.key, defaultMessage: named.english });
  return formatTimezoneDisplayLabel(locale, timezone) || timezone;
}

interface TimezoneOption {
  value: string;
  label: string;
  names: string[];
  minutes: number;
}

export function AutomationTimezonePicker({ timezone, onSelect, onClose }: {
  timezone: string;
  onSelect: (timezone: string) => void;
  onClose?: () => void;
}) {
  const { locale, formatMessage } = useI18n();
  const [query, setQuery] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const local = localTimezone();
  useEffect(() => { inputRef.current?.focus(); }, []);
  const options = useMemo<TimezoneOption[]>(() => {
    const now = new Date();
    const search = normalizeSearch(query);
    const zones = new Set<string>([timezone, local, ...NAMED_TIME_ZONES.map(([iana]) => iana)]);
    if (search) for (const zone of supportedTimeZones()) zones.add(zone);
    const localMinutes = zoneMinutes(local, now);
    const result: TimezoneOption[] = [];
    for (const zone of zones) {
      const minutes = zoneMinutes(zone, now);
      // Whole-hour zones unless the user searches for a specific region.
      if (!search && minutes % 60 !== now.getUTCMinutes() % 60 && zone !== timezone && zone !== local) continue;
      const label = automationTimezoneLabel(locale, zone, formatMessage);
      const city = zone.includes("/") ? zone.slice(zone.lastIndexOf("/") + 1) : zone;
      const names = [label, zone, city, ...(ALIASES.find(([canonical]) => canonical === zone)?.[1] ? [ALIASES.find(([canonical]) => canonical === zone)![1]] : [])]
        .map(normalizeSearch);
      if (search && !names.some(name => name.includes(search))) continue;
      result.push({ value: zone, label, names, minutes });
    }
    result.sort((left, right) => {
      if (search) {
        const leftExact = Number(left.names.includes(search));
        const rightExact = Number(right.names.includes(search));
        if (leftExact !== rightExact) return rightExact - leftExact;
      }
      return ((left.minutes - localMinutes + 1440) % 1440) - ((right.minutes - localMinutes + 1440) % 1440)
        || left.label.localeCompare(right.label);
    });
    return result;
  }, [formatMessage, local, locale, query, timezone]);
  const displayTime = (zone: string) => {
    try {
      return new Intl.DateTimeFormat(locale, { timeZone: zone, hour: "numeric", minute: "2-digit" }).format(new Date());
    } catch {
      return "";
    }
  };
  return <div
    className="mc-dropdown-menu automation-timezone-menu"
    role="dialog"
    aria-label={formatMessage({ id: "automations.configuration.timeZone", defaultMessage: "Time zone" })}
    onKeyDown={event => {
      if (event.key === "Escape" && !event.defaultPrevented) {
        event.preventDefault();
        event.stopPropagation();
        onClose?.();
      }
    }}
  >
    <label className="automation-chat-search">
      <input
        ref={inputRef}
        value={query}
        onChange={event => setQuery(event.target.value)}
        aria-label={formatMessage({ id: "automations.configuration.searchTimeZones", defaultMessage: "Search time zones…" })}
        placeholder={formatMessage({ id: "automations.configuration.searchTimeZones", defaultMessage: "Search time zones…" })}
      />
    </label>
    <div className="automation-chat-options" role="listbox" aria-label={formatMessage({ id: "automations.configuration.timeZone", defaultMessage: "Time zone" })}>
      {options.map(option => <button
        key={option.value}
        type="button"
        role="option"
        aria-selected={option.value === timezone}
        data-timezone={option.value}
        onClick={() => { onSelect(option.value); onClose?.(); }}
      >
        <span>{option.label}</span>
        <span className="automation-timezone-time">
          <span>{displayTime(option.value)}</span>
          {option.value === timezone && <svg width={14} height={14} viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M11.5624 4.0338C11.7255 3.79403 12.0522 3.73111 12.2919 3.89415C12.5314 4.05717 12.5933 4.38398 12.4306 4.62364L7.539 11.818C7.30083 12.1681 6.80219 12.215 6.50286 11.9156L3.62786 9.03478C3.4231 8.82953 3.42363 8.4964 3.62884 8.29161C3.8341 8.08683 4.16722 8.08733 4.372 8.29259L6.92474 10.8512L11.5624 4.0338Z" fill="currentColor" /></svg>}
        </span>
      </button>)}
      {options.length === 0 && <p role="status">{formatMessage({ id: "automations.configuration.noTimeZones", defaultMessage: "No time zones found" })}</p>}
    </div>
  </div>;
}

/** Editor row: Time zone label + current value; opens the searchable Codex timezone menu. */
export function AutomationTimezoneRow({ timezone, onTimezoneChange }: {
  timezone: string;
  onTimezoneChange: (timezone: string) => void;
}) {
  const { locale, formatMessage } = useI18n();
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const outside = (event: MouseEvent) => { if (!root.current?.contains(event.target as Node)) setOpen(false); };
    document.addEventListener("mousedown", outside);
    return () => document.removeEventListener("mousedown", outside);
  }, [open]);
  const close = () => {
    setOpen(false);
    if (trigger.current?.isConnected) trigger.current.focus({ preventScroll: true });
  };
  const label = automationTimezoneLabel(locale, timezone, formatMessage);
  return <div className="automation-detail-row automation-timezone-row" data-testid="automation-timezone-row">
    <span>{formatMessage({ id: "automations.configuration.timeZone", defaultMessage: "Time zone" })}</span>
    <div className="automation-timezone-control" ref={root}>
      <button
        ref={trigger}
        type="button"
        className="automation-timezone-trigger"
        aria-label={formatMessage({ id: "automations.configuration.timeZone", defaultMessage: "Time zone" })}
        title={label}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen(current => !current)}
      >
        <span>{label}</span>
        <svg width={12} height={12} viewBox="0 0 12 12" fill="none" aria-hidden="true"><path d="M8.71677 4.71677C8.87298 4.56056 9.12696 4.56056 9.28317 4.71677C9.43938 4.87298 9.43938 5.12696 9.28317 5.28317L6.45993 8.10642C6.20609 8.36023 5.79384 8.36023 5.54001 8.10642L2.71677 5.28317C2.56056 5.12696 2.56056 4.87298 2.71677 4.71677C2.87298 4.56056 3.12696 4.56056 3.28317 4.71677L5.99997 7.43356L8.71677 4.71677Z" fill="currentColor" /></svg>
      </button>
      {open && <AutomationTimezonePicker timezone={timezone} onSelect={onTimezoneChange} onClose={close} />}
    </div>
  </div>;
}
