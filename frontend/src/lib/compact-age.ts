// Codex desktop 49173, 509236 mc8E. After 24 elapsed hours use calendar
// days (including short/long daylight-saving days) for the larger units.
export function compactAge(dateString: string, now: Date) {
  const date = new Date(dateString);
  const elapsed = now.getTime() - date.getTime();
  if (!Number.isFinite(elapsed)) return null;
  if (elapsed < 60_000) return { value: 0, unit: 0 };
  const minutes = Math.floor(elapsed / 60_000);
  if (minutes < 60) return { value: minutes, unit: 0 };
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return { value: hours, unit: 1 };
  const day = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const previousDay = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  const days = Math.max(1, Math.round((day.getTime() - previousDay.getTime()) / 86_400_000));
  if (days < 7) return { value: days, unit: 2 };
  if (days < 30) return { value: Math.floor(days / 7), unit: 3 };
  if (days < 365) return { value: Math.floor(days / 30), unit: 4 };
  return { value: Math.floor(days / 365), unit: 5 };
}
