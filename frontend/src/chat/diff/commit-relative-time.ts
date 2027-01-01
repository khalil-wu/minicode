import { compactAge } from "../../lib/compact-age";

export function compactCommitTime(dateString: string, now: Date, locale: string): string {
  const age = compactAge(dateString, now);
  if (!age) return "";
  const { value, unit } = age;
  if (!value) return locale === "zh-CN" ? "刚刚" : "just now";
  return locale === "zh-CN" ? `${value} ${["分", "小时", "天", "周", "个月", "年"][unit]}`
    : `${value}${["m", "h", "d", "w", "mo", "y"][unit]}`;
}
